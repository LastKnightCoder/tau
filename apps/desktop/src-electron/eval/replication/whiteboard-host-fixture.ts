import Database from "better-sqlite3";
import * as Y from "yjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WhiteboardModel } from "@tau/collaboration";
import { prepareWhiteboardContract } from "@tau/db-schema/content-contracts";
import type { ReplicaCheckpoint } from "@tau/db-schema/replication";
import schema from "@tau/db-schema/schema/main.sql?raw";
import { WhiteboardDocumentRepository } from "@tau/database-replication/main/whiteboard-repository";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { stateHash } from "../../main/modules/whiteboard-documents/journal";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { whiteboardValidationPolicies } from "../../main/modules/database-replication/whiteboard-validation";
import { mainReplicaStoreOptions } from "@tau/database-replication/main/storage";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { ReplicaStore, type ReplicaStoreOptions } from "@tau/database-replication/store";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import { desktopMainReplicaStoreOptions } from "../../main/modules/database-replication/main-storage";
import { ensureMainSchema, initializeReplicaMainSchema } from "../../main/modules/main-schema";
import { namespace } from "./fixture";

export const cleanup: (() => void)[] = [];
export const fullLibrary = process.env.TAU_WHITEBOARD_FULL_LIBRARY === "1";
export function closeWhiteboardHosts() {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
}
export function directory() {
  const path = mkdtempSync(join(tmpdir(), "tau-board-host-"));
  cleanup.push(() => rmSync(path, { recursive: true, force: true }));
  return path;
}
export const policies = (database: Database.Database) =>
  fullLibrary
    ? auditMainReplicationCatalog(readReplicationCatalog(database)).policies
    : whiteboardValidationPolicies(readReplicationCatalog(database));
export async function peer(
  actor: string,
  checkpoint?: ReplicaCheckpoint,
  path = ":memory:",
  control: {
    fail: boolean;
    corruptLegacy?: boolean;
    maxTransactions?: number;
    publicationPolicy?: ReplicaStoreOptions["publicationPolicy"];
  } = { fail: false },
  fullReplay = false
) {
  const database = new Database(path);
  if (fullLibrary) {
    if (checkpoint) initializeReplicaMainSchema(database, `fixture-${actor}`);
    else ensureMainSchema(database);
  } else database.exec(schema);
  if (!checkpoint && !database.prepare("SELECT 1 FROM replica_state").get())
    ContentIdentityTable.establishBaseline(database);
  const declaration = policies(database),
    storage = fullLibrary
      ? desktopMainReplicaStoreOptions(declaration)
      : mainReplicaStoreOptions(declaration, {}),
    store = await ReplicaStore.open(
      new ReplicaDriver({}, database),
      { ...namespace, actor },
      declaration,
      checkpoint,
      undefined,
      desktopReplicaCodecs,
      {
        publicationPolicy: control.publicationPolicy,
        eventWindow: fullReplay ? false : { maxTransactions: control.maxTransactions },
        lateEventPolicy: storage.lateEventPolicy,
        replayByRow: storage.replayByRow,
        replayDisjoint: storage.replayDisjoint,
        projector(db, profile, scope) {
          if (!storage.projector) throw new Error("白板投影未接入");
          const projection = storage.projector(db, profile, scope);
          return {
            localInputs: projection.localInputs,
            tables: projection.tables,
            apply(changes, source, tablesChanged) {
              const tables = projection.apply(changes, source, tablesChanged);
              if (control.fail) throw new Error("board projection interrupted");
              if (control.corruptLegacy) {
                db.exec(
                  "UPDATE white_board_contents SET data='must rollback' WHERE page_key IS NULL"
                );
                return [...new Set([...tables, "white_board_contents"])];
              }
              return tables;
            },
          };
        },
      }
    );
  cleanup.push(() => {
    if (database.open) store.close();
  });
  store.reconcile();
  return { store, db: managedReplicaDatabase(store), declaration };
}
export function board(state?: Uint8Array) {
  const doc = new Y.Doc({ gc: false });
  if (state) Y.applyUpdate(doc, state);
  const model = new WhiteboardModel(doc);
  cleanup.push(() => {
    model.dispose();
    doc.destroy();
  });
  return model;
}
export function repository(db: Database.Database) {
  const ordinary = new Proxy(db, {
    get(target, key) {
      if (key === "prepare") return (sql: string) => target.prepare(sql).safeIntegers(false);
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return new WhiteboardDocumentRepository(ordinary, "library");
}
export function update(db: Database.Database, model: WhiteboardModel, documentId = "document") {
  const repo = repository(db),
    stored = repo.read(documentId);
  if (!stored) throw new Error("missing board");
  repo.project(
    {
      ...stored,
      revision: stored.revision + 1,
      hash: stateHash(Y.encodeStateAsUpdate(model.doc)),
      projectedRevision: stored.revision,
      projectedHash: stored.hash,
    },
    model
  );
}
export async function create(db: Database.Database, documentId = "document") {
  const model = board(),
    shape = await prepareWhiteboardContract("host-test", {
      type: "test.shape",
      dataVersion: 1,
      structure: { text: "plain" },
    });
  await model.installContracts({ [shape.id]: shape.contract });
  const [page, second] = model.submit(
    [
      { type: "create_page", title: "一" },
      { type: "create_page", title: "二" },
    ],
    "seed"
  ).createdIds;
  const id = model.submit(
    [
      {
        type: "create",
        contractId: shape.id,
        parent: { kind: "page", id: page },
        data: {},
        body: "真实白板",
        geometry: { x: 0, y: 0, width: 100, height: 80, rotation: 0 },
      },
    ],
    "seed"
  ).createdIds[0];
  const document = repository(db).create(documentId, model, "board");
  return { model, shape: shape.id, page, second, id, document };
}
