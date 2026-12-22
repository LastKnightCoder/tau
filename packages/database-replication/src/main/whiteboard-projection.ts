import { Buffer } from "../bytes";
import { isReplicaBytes } from "../bytes";
import {
  entityRetentionProjection,
  type EntityProjectionScope,
  isBoardMetadata,
  preservesContentOwners,
} from "./retained-references";
import type Database from "better-sqlite3";
import * as Y from "yjs";
import { WhiteboardModel } from "@tau/collaboration";
import { validateContentContractsSync } from "./content-contracts";
import type { ReplicationProfile } from "@tau/db-schema/replication";
import { WhiteboardDocumentRepository } from "./whiteboard-repository";
import type { ReplicaProjector } from "../projections";

export function whiteboardReplicaProjection(
  database: Database.Database,
  profile: ReplicationProfile,
  scope?: EntityProjectionScope,
  local?: { id: string; state: Uint8Array; model: WhiteboardModel }
): ReplicaProjector {
  const db = new Proxy(database, {
    get(target, key) {
      if (key === "prepare") return (sql: string) => target.prepare(sql).safeIntegers(false);
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const entities = scope?.entities ?? entityRetentionProjection(db, profile, scope);
  const repository = new WhiteboardDocumentRepository(db, ""),
    table = profile.tables.find(table => table.name === "whiteboard_documents");
  const documentIndex = table?.columns.findIndex(column => column.name === "document_id") ?? -1;
  const pages = profile.tables.find(table => table.name === "white_board_contents");
  const directories = profile.tables.find(table => table.name === "white_boards");
  const owners = new Map(
    [
      { table: pages, column: "page_key", page: true },
      { table: directories, column: "document_id", page: false },
    ].flatMap(({ table, column, page }) =>
      table
        ? [
            [
              table.name,
              {
                index: table.columns.findIndex(item => item.name === column),
                idIndex: table.columns.findIndex(item => item.name === "id"),
                lookup: db.prepare(`SELECT ${column} FROM ${table.name} WHERE id=?`).pluck(),
                page,
              },
            ] as const,
          ]
        : []
    )
  );
  const tables = [
    ...entities.tables,
    "whiteboard_documents",
    "white_boards",
    "whiteboard_document_pages",
    "whiteboard_entity_relations",
  ];
  return {
    localInputs: [],
    tables,
    apply(changes, source, logicalTables) {
      if (!scope?.entities) entities.begin();
      const ids = new Set<string>();
      if (changes === undefined)
        for (const id of db
          .prepare("SELECT document_id FROM whiteboard_documents")
          .pluck()
          .all() as string[])
          ids.add(id);
      else
        for (const row of changes) {
          if (row.table === table?.name)
            for (const value of [row.oldValues[documentIndex], row.newValues[documentIndex]])
              if (typeof value === "string") ids.add(value);
          if (source === "capture" && isBoardMetadata(row, profile)) continue;
          const owner = owners.get(row.table);
          if (owner) {
            const values: unknown[] = [row.oldValues[owner.index], row.newValues[owner.index]];
            if (values[0] === undefined && values[1] === undefined) {
              const id = row.newValues[owner.idIndex] ?? row.oldValues[owner.idIndex];
              if (typeof id === "number" || typeof id === "bigint")
                values.push(owner.lookup.get(id));
            }
            for (const value of values)
              if (typeof value === "string") {
                if (!owner.page) {
                  ids.add(value);
                  continue;
                }
                const key: unknown = JSON.parse(value);
                if (
                  !Array.isArray(key) ||
                  key.length !== 2 ||
                  key.some(item => typeof item !== "string")
                )
                  throw new Error("白板页稳定槽位无效");
                ids.add(key[0]);
              }
          }
        }
      if (
        changes &&
        source === "materialization" &&
        !changes.some(row => row.operation === "delete" || row.retained)
      )
        scope?.onDocuments?.("whiteboard_documents", ids);
      let changed = false;
      for (const id of ids) {
        if (scope?.isLocal("whiteboard_documents", [id])) continue;
        const state = db
          .prepare("SELECT state FROM whiteboard_documents WHERE document_id=?")
          .pluck()
          .get(id);
        if (state === undefined) continue;
        if (!isReplicaBytes(state)) throw new Error("白板协同状态缺失");
        const accepted =
          source === "capture" &&
          local?.id === id &&
          Buffer.from(state.buffer, state.byteOffset, state.byteLength).equals(local.state);
        const model = accepted ? local.model : new WhiteboardModel(new Y.Doc({ gc: false }));
        try {
          if (!accepted) {
            Y.applyUpdate(model.doc, state);
            model.validateWithContracts(validateContentContractsSync(model.contracts.toJSON()));
          }
          if (changes) entities.board(id);
          changed = repository.replicate(id, model, accepted ? local.state : undefined) || changed;
          if (changes) entities.board(id);
        } finally {
          if (!accepted) {
            model.dispose();
            model.doc.destroy();
          }
        }
      }
      if (
        !scope?.entities &&
        (ids.size || !preservesContentOwners(changes, logicalTables, profile))
      )
        changed = entities.apply(changes, source, logicalTables) || changed;
      return changed ? tables : [];
    },
  };
}
