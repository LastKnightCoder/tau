// @vitest-environment node
import { it, expect, vi } from "vitest";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");

import { NodeTree, storeDocumentState } from "@tau/collaboration";
import { ReplicaStore } from "@tau/database-replication/store";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { mainReplicaStoreOptions } from "@tau/database-replication/main/storage";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import schemaRevision from "@tau/db-schema/schema/main-version.json";
import Database from "better-sqlite3";
import { standaloneImage } from "@tau/database-replication/physical";
import { ensureMainSchema } from "../../main/modules/main-schema";
import type { PluginTableReceipt, PluginTableRowsPage } from "@tau/plugins";
import { mobileContentReplicaProjection } from "../../../../mobile/src/services/replica-content-projection";
import { mobileReplicaCodecs } from "../../../../mobile/src/services/replica-codecs";
import { must } from "../../main/test-support";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import { ContentDocumentStateTable } from "../../main/modules/tables/content-document-state";
import {
  runTableRequest,
  tableChanges,
  restoreTableOperation,
} from "../../main/modules/tables/plugin-table-api";
import {
  previousDesktop,
  previousSchemaDb,
  previousPolicies,
  previousCodecs,
  upgradeDesktop,
} from "./plugin-tables-compat-fixture";
import { createBody, ordinary, prepareHistory, assertHealthy } from "./table-reference-fixture";
import { exchange } from "./fixture";

const scope = {
  databaseName: ":memory:",
  pluginId: "reading",
  permissions: ["tables:read", "tables:write", "tables:delete"],
} as const;

function editNote(store: ReplicaStore, text: string) {
  const db = store.driver.db;
  const contentId = Number(db.prepare("SELECT content_id FROM articles").pluck().get());
  const saved = must(ContentDocumentStateTable.read(db, contentId));
  const doc = ContentDocumentStateTable.restore(saved);
  const tree = new NodeTree(doc);
  try {
    tree.insertText(String(tree.snapshot()[0].collabId), 0, text, "edit");
    const { state } = ContentDocumentStateTable.capture(doc);
    store.write(connection => {
      connection
        .prepare("UPDATE content_document_states SET state=? WHERE content_id=?")
        .run(Buffer.from(storeDocumentState(state)), contentId);
    });
    return contentId;
  } finally {
    tree.dispose();
    doc.destroy();
  }
}

function note(store: ReplicaStore) {
  return store.driver.db
    .prepare(
      "SELECT json_extract(c.content,'$[0].children[0].text') FROM content_snapshots c JOIN articles ON articles.content_id=c.id"
    )
    .pluck()
    .get();
}

function events(store: ReplicaStore) {
  return store.driver.db
    .prepare("SELECT id,hex(payload) AS payload FROM replica_events ORDER BY id")
    .all();
}

function unknown(store: ReplicaStore) {
  return store.driver.db
    .prepare(
      "SELECT event_id,profile_hash,hex(payload) AS payload FROM replica_unknown_state WHERE table_name='plugin_table_deletions'"
    )
    .all();
}

function archivedBook(store: ReplicaStore, item: PluginTableReceipt) {
  const snapshot = store.driver.db
    .prepare(`
    SELECT json_extract(d.payload,'$.before.data_tables[0].rows') AS rows
    FROM plugin_table_deletions d JOIN data_tables t ON t.id=json_extract(d.payload,'$.tableId')
    WHERE d.restored_time IS NULL AND json_extract(d.payload,'$.kind')='rows'
      AND t.id=json_extract(d.payload,'$.before.data_tables[0].id')`)
    .all() as { rows: string }[];
  expect(snapshot).toHaveLength(1);
  const saved = JSON.parse(snapshot[0].rows) as Record<string, string>[];
  return must(saved.find(row => row.id === item.rows[0].id))[item.fieldIds.name];
}

function visibleBooks(store: ReplicaStore, item: PluginTableReceipt) {
  const rows = store.driver.db.prepare("SELECT rows FROM data_tables").pluck().get();
  return (JSON.parse(String(rows)) as Record<string, string>[]).map(row => [
    row.id,
    row[item.fieldIds.name],
  ]);
}

it.each([60, 61, 62] as const)(
  "已配对的 %i 版手机可跨版本收取删除、编辑正文和原地恢复",
  async version => {
    let desktop = await previousDesktop(version);
    const runtime = await WasmReplicaRuntime.create();
    const previous = desktop.profile;
    const configuration = { ...desktop.configuration, actor: "phone" };
    const rules = previousPolicies(version);
    const openPrevious = (image: Uint8Array, fresh = false) =>
      ReplicaStore.open(
        runtime.open(image),
        configuration,
        rules,
        fresh ? desktop.checkpoint() : undefined,
        undefined,
        previousCodecs,
        {
          ...mainReplicaStoreOptions(rules, { content: mobileContentReplicaProjection }),
          ...(!fresh ? { initialization: "resume" as const } : {}),
        }
      );
    const seed = previousSchemaDb(version, true);
    let phone = await openPrevious(seed.serialize(), true);
    seed.close();
    try {
      expect(phone.profile.hash).toBe(previous.hash);
      expect(Object.hasOwn(previousCodecs, "plugin-table-deletion@1")).toBe(false);
      const before = ordinary(managedReplicaDatabase(desktop));
      const id = await createBody(desktop, "原稿");
      prepareHistory(before, id);
      desktop.write(db =>
        db
          .prepare(
            "INSERT INTO articles(create_time,update_time,title,tags,content_id) VALUES(1,1,'旧笔记','[]',?)"
          )
          .run(id)
      );
      await exchange(desktop, phone);
      expect(note(phone)).toBe("原稿");
      desktop = await upgradeDesktop(desktop);
      phone.acceptSchema({
        protocolEpoch: 1,
        schemaRevision,
        profileHash: desktop.profile.hash,
        material: await desktop.schemaMaterial(),
      });
      const db = ordinary(managedReplicaDatabase(desktop));
      const item = runTableRequest(db, {
        ...scope,
        requestId: "create",
        request: {
          action: "create",
          input: {
            title: "馆藏",
            fields: [{ key: "name", title: "书名", type: "text", primary: true }],
            rows: [{ cells: { name: "边城" } }, { cells: { name: "围城" } }],
            views: [{ key: "cards", name: "书架", type: "gallery" }],
          },
        },
      }) as PluginTableReceipt;
      const checkpoint = must(
        tableChanges(db, { ...scope, request: { domains: ["table"] } }).checkpoint
      );
      const first = item.rows[0];
      runTableRequest(db, {
        ...scope,
        requestId: "remove",
        request: {
          action: "rows.apply",
          tableId: item.tableId,
          input: {
            expectedSchemaRevision: item.schemaRevision,
            changes: [{ op: "delete", rowId: first.id, expectedRevision: first.revision }],
          },
        },
      });
      const original = events(desktop);
      expect(archivedBook(desktop, item)).toBe("边城");
      for (const frame of desktop.frames()) {
        const tables = desktop.readStoredFrame(frame).event.mutations.map(m => m.row.table);
        expect(tables).not.toContain("plugin_table_receipts");
        expect(tables).not.toContain("plugin_table_changes");
      }
      const deletion = must(
        desktop
          .frames()
          .map(frame => desktop.readStoredFrame(frame).event)
          .find(event => event.mutations.some(m => m.row.table === "plugin_table_deletions"))
      );
      await exchange(desktop, phone, true);
      const retained = unknown(phone);
      expect(retained).toEqual([
        expect.objectContaining({ event_id: deletion.id, profile_hash: desktop.profile.hash }),
      ]);
      expect(
        phone.driver.db
          .prepare("SELECT name FROM sqlite_master WHERE name LIKE 'plugin_table_%'")
          .all()
      ).toEqual([]);
      expect(visibleBooks(phone, item)).toEqual([[item.rows[1].id, "围城"]]);
      const image = phone.driver.db.serialize();
      phone.close();
      phone = await openPrevious(image);
      expect(unknown(phone)).toEqual(retained);
      expect(events(phone)).toEqual(original);
      expect(visibleBooks(phone, item)).toEqual([[item.rows[1].id, "围城"]]);
      expect(note(phone)).toBe("原稿");
      await exchange(desktop, phone);
      expect(unknown(phone)).toEqual(retained);
      expect(events(phone)).toEqual(original);
      const mobileId = editNote(phone, "手机-");
      // WASM 的文件系统不可直接挂接桌面历史库，通过同一 SQLite 镜像运行历史归档并继续发布。
      const snapshot = new Database(standaloneImage(phone.driver.db.serialize()));
      phone.close();
      try {
        prepareHistory(snapshot, mobileId);
        phone = await openPrevious(snapshot.serialize());
      } finally {
        snapshot.close();
      }
      expect(phone.flushPublications().pending).toBe(false);
      await exchange(phone, desktop, true);
      expect(note(desktop)).toBe("手机-原稿");
      prepareHistory(db, editNote(desktop, "电脑-"));
      expect(desktop.flushPublications().pending).toBe(false);
      await exchange(desktop, phone, true);
      expect(note(phone)).toBe("电脑-手机-原稿");
      expect(unknown(phone)).toEqual(retained);
      const packed = events(phone);
      const persisted = phone.driver.db.serialize();
      phone.close();
      const candidate = new Database(standaloneImage(persisted));
      const migrated = (() => {
        try {
          ensureMainSchema(candidate);
          return candidate.serialize();
        } finally {
          candidate.close();
        }
      })();
      const openCurrent = async (image: Uint8Array) => {
        const driver = (await WasmReplicaRuntime.create()).open(image);
        const policies = auditMainReplicationCatalog(readReplicationCatalog(driver.db)).policies;
        return ReplicaStore.open(
          driver,
          configuration,
          policies,
          undefined,
          undefined,
          mobileReplicaCodecs,
          {
            ...mainReplicaStoreOptions(policies, { content: mobileContentReplicaProjection }),
            initialization: "resume",
            previousProfiles: [previous],
          }
        );
      };
      phone = await openCurrent(migrated);
      phone.reconcile();
      expect(phone.profile.hash).toBe(desktop.profile.hash);
      expect(note(phone)).toBe("电脑-手机-原稿");
      expect(events(phone)).toEqual(packed);
      expect(unknown(phone)).toEqual([]);
      expect(archivedBook(phone, item)).toBe("边城");
      expect(visibleBooks(phone, item)).toEqual([[item.rows[1].id, "围城"]]);
      for (const name of ["plugin_table_changes", "plugin_table_receipts"]) {
        expect(phone.driver.db.prepare("SELECT * FROM " + name).all()).toEqual([]);
      }
      const restoreId = Number(db.prepare("SELECT id FROM plugin_table_deletions").pluck().get());
      restoreTableOperation(db, restoreId);
      expect(() => restoreTableOperation(db, restoreId)).toThrow();
      await exchange(desktop, phone, true);
      await exchange(desktop, phone);
      await exchange(phone, desktop);
      expect(events(phone)).toEqual(events(desktop));
      const restored = phone.driver.db.serialize();
      phone.close();
      phone = await openCurrent(restored);
      expect(events(phone)).toEqual(events(desktop));
      expect(
        phone.driver.db
          .prepare("SELECT restored_time IS NOT NULL AS restored FROM plugin_table_deletions")
          .all()
      ).toEqual([{ restored: 1n }]);
      const rows = runTableRequest(db, {
        ...scope,
        request: { action: "rows.query", tableId: item.tableId, query: {} },
      }) as PluginTableRowsPage;
      const expectedBooks = [
        [first.id, "边城"],
        [item.rows[1].id, "围城"],
      ];
      expect(rows.items.map(row => [row.id, row.cells[item.fieldIds.name]])).toEqual(expectedBooks);
      expect(visibleBooks(phone, item)).toEqual(expectedBooks);
      expect(note(phone)).toBe("电脑-手机-原稿");
      expect(
        tableChanges(db, { ...scope, request: { domains: ["table"], cursor: checkpoint } }).items
      ).toEqual([]);
      assertHealthy(desktop);
      assertHealthy(phone);
    } finally {
      if (phone.driver.db.open) phone.close();
      if (desktop.driver.db.open) desktop.close();
    }
  },
  60000
);
