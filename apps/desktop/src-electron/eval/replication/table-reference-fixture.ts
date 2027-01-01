import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { must } from "../../main/test-support";
import { HistoryResourceSets } from "../../main/modules/content-runtime/history-resources";
import { captureLibraryHistory } from "../../main/modules/content-runtime/library-history";
import { CollaborationLocalStore } from "../../main/modules/collaboration/local-store";
import { mainReplicaStoreOptions } from "@tau/database-replication/main/storage";
import { expect } from "vitest";
import Database from "better-sqlite3";
import { createInitialNodeDocument } from "@tau/collaboration";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import type { ReplicaCheckpoint, TablePolicy } from "@tau/db-schema/replication";
import type { ICreateContent } from "@/types/content";
import contentRules, {
  dataTableReplicationPolicy,
} from "@tau/db-schema/schema/main/20_content.replication";
import { ensureMainSchema, initializeReplicaMainSchema } from "../../main/modules/main-schema";
import ContentTable from "../../main/modules/tables/content";
import DatabaseItemTable from "../../main/modules/tables/database-item";
import { databaseItemReplicationPolicy } from "@tau/db-schema/schema/main/31_module_split.replication";
import DataTableTable from "../../main/modules/tables/data-table";
import { ContentDocumentTable } from "../../main/modules/tables/content-document";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import { LocalContentSource } from "../../main/modules/content-runtime/local-content-source";
import { ContentDocumentStateTable } from "../../main/modules/tables/content-document-state";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { noteValidationPolicies } from "../../main/modules/database-replication/content-validation";
import { contentReplicaProjection } from "../../main/modules/database-replication/content-projection";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { ReplicaStore } from "@tau/database-replication/store";
import { ReplicaRows } from "@tau/database-replication/rows";
import { ReplicaPhysicalRows } from "@tau/database-replication/physical-rows";
import {
  bindReplicaRowWitnesses,
  ReplicaRowWitnesses,
} from "@tau/database-replication/row-witness";
import { completeProjectReferences } from "./content-resource-fixture";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
const cleanup: (() => void | Promise<void>)[] = [];
export const namespace = { source: "table-references", epoch: "epoch" };
export const columns = [
  { id: "name", title: "名称", type: "text" },
  { id: "body", title: "正文", type: "rich-text" },
  { id: "number", title: "数值", type: "number" },
];

export function ordinary(db: Database.Database) {
  return new Proxy(db, {
    get(target, key) {
      if (key === "prepare") return (sql: string) => target.prepare(sql).safeIntegers(false);
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function nativeLogicalRows(
  db: Database.Database,
  store: ReplicaStore,
  policies: Record<string, TablePolicy>
) {
  return nativeRowReader(db, store.profile, policies).all("current");
}

export function nativeRowReader(
  db: Database.Database,
  profile: ReplicaStore["profile"],
  policies: Record<string, TablePolicy>,
  previous: readonly ReplicaStore["profile"][] = []
) {
  const connection = new Proxy(db, {
    get(target, key) {
      if (key === "prepare") return (sql: string) => target.prepare(sql).safeIntegers(true);
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const rows = new ReplicaRows(connection, profile);
  // 不可变行的见证可能来自升级前的声明，必须用对应版本的字段规则重建并验证。
  const physical = new Map<string, ReplicaPhysicalRows>();
  const reader = (hash: string) => {
    const cached = physical.get(hash);
    if (cached) return cached;
    const version = hash === profile.hash ? profile : previous.find(item => item.hash === hash);
    if (!version) throw new Error("Native audit encountered a different profile");
    const codecs = Object.fromEntries(
      Object.entries(desktopReplicaCodecs).map(([name, codec]) => [
        name,
        codec.forProfile?.(version, desktopReplicaCodecs) ?? codec,
      ])
    );
    const result = new ReplicaPhysicalRows(connection, version, codecs, policies, rows);
    physical.set(hash, result);
    return result;
  };
  bindReplicaRowWitnesses(
    connection,
    new ReplicaRowWitnesses(
      connection,
      [],
      () => ({ hash: profile.hash, rows: reader(profile.hash) }),
      reader,
      () => {
        throw new Error("Native audit must not retain or rewrite facts");
      }
    )
  );
  return rows;
}
export function policies(
  db: Database.Database,
  extra: Record<string, TablePolicy> = {}
): Record<string, TablePolicy> {
  const full = Object.keys(extra).length > 0;
  const result = full
    ? { ...auditMainReplicationCatalog(readReplicationCatalog(db)).policies }
    : noteValidationPolicies(readReplicationCatalog(db));
  // 精简正文声明也需接收普通表首次创建时绑定的实体身份。
  if (!full) {
    const identities = result.entity_identities;
    result.entity_identities = {
      ...identities,
      references: identities.references?.map(reference => ({
        ...reference,
        variants: { ...reference.variants, "data-table": "data_tables" },
      })),
    };
  }
  result.data_tables = dataTableReplicationPolicy;
  result.data_table_views = contentRules.data_table_views.policy;
  result.data_table_queries = contentRules.data_table_queries.policy;
  result.database_item = databaseItemReplicationPolicy;
  Object.assign(result, extra);
  completeProjectReferences(result, readReplicationCatalog(db), [
    "data_tables",
    ...Object.keys(extra),
  ]);
  return result;
}
export function createOwnedTable(
  db: Database.Database,
  value: Parameters<typeof DataTableTable.create>[1]
) {
  const connection = ordinary(db);
  const owner = DatabaseItemTable.create(connection, { title: "持久列表拥有者" });
  const initial = DataTableTable.getById(connection, owner.dataTableId)!;
  const result = DataTableTable.update(connection, {
    ...value,
    id: owner.dataTableId,
    expected: initial,
  });
  if (!result) throw new Error("列表表格创建失败");
  return result;
}
export async function peer(
  actor: string,
  checkpoint?: ReplicaCheckpoint,
  filename = ":memory:",
  control = { fail: false },
  fullReplay = false,
  extra: Record<string, TablePolicy> = {},
  source = namespace,
  initialize?: (db: Database.Database) => void | Promise<void>
) {
  const db = new Database(filename);
  if (
    checkpoint &&
    Object.keys(extra).length &&
    !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' LIMIT 1").get()
  )
    initializeReplicaMainSchema(db, `fixture-${actor}`);
  else ensureMainSchema(db);
  if (!checkpoint && !db.prepare("SELECT 1 FROM replica_state").get())
    ContentIdentityTable.establishBaseline(db);
  await initialize?.(db);
  const store = await ReplicaStore.open(
    new ReplicaDriver({}, db),
    { ...source, actor },
    policies(db, extra),
    checkpoint,
    undefined,
    desktopReplicaCodecs,
    {
      eventWindow: fullReplay ? false : undefined,
      ...mainReplicaStoreOptions(policies(db, extra), {
        content(database, profile, scope) {
          const projection = contentReplicaProjection(database, profile, scope);
          return {
            tables: projection.tables,
            apply(changes, source, logicalTables) {
              const tables = projection.apply(changes, source, logicalTables);
              if (control.fail) throw new Error("table-reference projection interrupted");
              return tables;
            },
          };
        },
      }),
    }
  );
  cleanup.push(() => {
    if (db.open) store.close();
  });
  store.reconcile();
  return store;
}
export async function createBody(
  store: ReplicaStore,
  text: string | Pick<ICreateContent, "content" | "contracts">
) {
  const paragraph = await prepareContentContract("host.paragraph", {
    type: "paragraph",
    dataVersion: 1,
    kind: "block",
    isVoid: false,
  });
  const db = ordinary(managedReplicaDatabase(store));
  const node = {
    type: "paragraph" as const,
    tauContract: paragraph.id,
    children: [{ type: "formatted" as const, text: typeof text === "string" ? text : "" }],
  };
  const id = ContentTable.createPendingContent(
    db,
    typeof text === "string"
      ? {
          content: [node],
          contracts: { [paragraph.id]: paragraph.contract },
        }
      : text
  );
  await establishCreatedBody(store, id);
  return id;
}

export async function establishCreatedBody(
  store: ReplicaStore,
  id: number,
  options?: { allowLocalResources?: boolean }
) {
  return establishBodyCheckpoint(ordinary(managedReplicaDatabase(store)), id, options);
}

export async function establishBodyCheckpoint(
  db: Database.Database,
  id: number,
  options?: { allowLocalResources?: boolean }
) {
  const repository = new LocalContentSource(db, "library", id);
  // 只为本次新建且未建立检查点的正文确认空缓存，存量材料沿正式保全入口处理。
  expect(
    db.prepare("SELECT state_established FROM content_documents WHERE content_id=?").pluck().get(id)
  ).toBe(0);
  const head = repository.head(),
    stored = repository.snapshot();
  if (!head?.librarySourceId || !stored || repository.checkpoint())
    throw new Error("新正文来源或初始状态不一致");
  const doc = await createInitialNodeDocument(
    { sourceId: head.librarySourceId, documentId: stored.documentId, revision: stored.revision },
    { title: "", content: stored.content, bannerBg: "", bannerPosition: "center" },
    stored.contracts,
    options
  );
  try {
    repository.commitCheckpoint({
      documentId: stored.documentId,
      librarySourceId: head.librarySourceId,
      revision: stored.revision,
      checkpoint: ContentDocumentStateTable.capture(doc),
      expectedTitle: "",
    });
  } finally {
    doc.destroy();
  }
}
export function table(db: Database.Database, marker = "row") {
  const id = Number(
    db
      .prepare(
        "SELECT id FROM data_tables WHERE EXISTS(SELECT 1 FROM json_each(rows) WHERE json_extract(value,'$.id')=?)"
      )
      .pluck()
      .get(marker)
  );
  const value = DataTableTable.getById(ordinary(db), id);
  if (!value) throw new Error("missing referenced table");
  return value;
}
export function bodyText(db: Database.Database, id: number) {
  const stored = ContentDocumentTable.read(ordinary(db), id);
  if (!stored) throw new Error("missing referenced body");
  return JSON.stringify(stored.content);
}
export function assertHealthy(store: ReplicaStore) {
  expect(store.outcomes().every(outcome => outcome.status === "applied")).toBe(true);
  expect(store.driver.db.pragma("integrity_check", { simple: true })).toBe("ok");
  expect(store.driver.db.pragma("foreign_key_check")).toEqual([]);
}

export async function closeTableReferencePeers() {
  for (const close of cleanup.splice(0).reverse()) await close();
}

// 完整复制声明要求正文检查点配套历史凭据就绪后才能发布其依赖表。
export function prepareHistory(db: Database.Database, contentId: number) {
  const directory = mkdtempSync(join(tmpdir(), "tau-table-history-"));
  const cache = new CollaborationLocalStore(directory);
  try {
    const row = must(
      db
        .prepare<[number], { document_id: string; state_hash: string }>(
          "SELECT document_id,state_hash FROM content_documents JOIN content_document_states USING(content_id) WHERE content_id=?"
        )
        .get(contentId)
    );
    captureLibraryHistory(db, cache, row.document_id, false, undefined, {
      contentId,
      stateHash: row.state_hash,
    });
    expect(new HistoryResourceSets(db).prepare(row.document_id)).toBe(true);
  } finally {
    cache.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
}
