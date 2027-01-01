// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");

import type Database from "better-sqlite3";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import replicaSchema from "@tau/db-schema/schema/main-replica.sql?raw";
import { NativeReplicaEndpoint } from "../../main/modules/database-replication/native-endpoint";
import { openRustReplicaPeer } from "./rust-peer-fixture";
import { resourceValueReference, referenceKey } from "@tau/db-schema/replication";
import { replicaResourceFactSql } from "@tau/database-replication/resource-facts";
import { ReplicaResourceFiles } from "../../main/modules/database-replication/resource-files";
import { ReplicaStore } from "@tau/database-replication/store";
import { mainReplicaStoreOptions } from "@tau/database-replication/main/storage";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import pluginDeclarations from "@tau/db-schema/schema/main/60_plugin.replication";
import type {
  PluginPermission,
  PluginTable,
  PluginTableReceipt,
  PluginTableRowsPage,
  PluginTableWrite,
} from "@tau/plugins";
import { mobileReplicaCodecs } from "../../../../mobile/src/services/replica-codecs";
import { mobileContentReplicaProjection } from "../../../../mobile/src/services/replica-content-projection";
import { must } from "../../main/test-support";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import DataTableTable from "../../main/modules/tables/data-table";
import DatabaseItemTable from "../../main/modules/tables/database-item";
import {
  restoreTableOperation,
  runTableRequest,
  tableChanges,
} from "../../main/modules/tables/plugin-table-api";
import { binding, exchange } from "./fixture";
import {
  assertHealthy,
  bodyText,
  closeTableReferencePeers,
  createBody,
  ordinary,
  prepareHistory,
  namespace,
  peer,
  policies,
} from "./table-reference-fixture";

afterEach(closeTableReferencePeers);

const scope = {
  databaseName: ":memory:",
  pluginId: "catalog",
  permissions: ["tables:read", "tables:write", "tables:delete"] as PluginPermission[],
};
const extra = { plugin_table_deletions: pluginDeclarations.plugin_table_deletions.policy };
const collection: PluginTableWrite = {
  action: "create",
  input: {
    title: "馆藏",
    fields: [{ key: "book", title: "书名", type: "text", primary: true }],
    rows: [{ cells: { book: "原文" } }, { cells: { book: "未编辑" } }],
    views: [{ key: "cards", type: "gallery", name: "封面" }],
  },
};

function write(db: Database.Database, requestId: string, request: PluginTableWrite) {
  return runTableRequest(db, { ...scope, requestId, request }) as PluginTableReceipt;
}

function rows(db: Database.Database, tableId: string) {
  return runTableRequest(db, {
    ...scope,
    request: { action: "rows.query", tableId, query: {} },
  }) as PluginTableRowsPage;
}

function localTable(db: Database.Database) {
  return must(DatabaseItemTable.list(db).find(item => item.title === "馆藏")).dataTableId;
}

function deletion(db: Database.Database) {
  return Number(
    must(
      db
        .prepare(
          "SELECT id FROM plugin_table_deletions WHERE restored_time IS NULL ORDER BY id DESC LIMIT 1"
        )
        .pluck()
        .get()
    )
  );
}

function assertPrivateStateAbsent(db: Database.Database) {
  for (const table of ["plugin_table_receipts", "plugin_table_changes"]) {
    expect(Number(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get()), table).toBe(0);
  }
}

it("两台离线设备在本机编号碰撞后保留各自的改行，恢复同一行时正文和视图依旧指向原表", async () => {
  const left = await peer("author", undefined, ":memory:", { fail: false }, false, extra);
  const right = await peer("other", left.checkpoint(), ":memory:", { fail: false }, false, extra);
  const a = ordinary(managedReplicaDatabase(left));
  const b = ordinary(managedReplicaDatabase(right));
  const other = DatabaseItemTable.create(b, { title: "接收端自有表" });
  const occupied = await createBody(right, "接收端原正文");
  const detail = await createBody(left, "原始行详情");
  prepareHistory(a, detail);
  prepareHistory(b, occupied);
  const created = write(a, "import", collection);
  const {
    tableId,
    fieldIds,
    rows: [first, second],
  } = created;
  expect(localTable(a)).toBe(other.dataTableId);
  expect(detail).toBe(occupied);
  DataTableTable.applyChanges(a, {
    id: localTable(a),
    rows: { upsert: [{ id: first.id, detailContentId: detail }], remove: [] },
  });
  await exchange(left, right, true);
  expect(localTable(b)).not.toBe(other.dataTableId);
  assertPrivateStateAbsent(b);
  expect(() =>
    runTableRequest(b, { ...scope, permissions: [], request: { action: "get", tableId } })
  ).toThrow();
  const before = rows(b, tableId);
  expect(before.items.map(item => item.id).sort()).toEqual([first.id, second.id].sort());
  const remote = runTableRequest(b, {
    ...scope,
    request: { action: "get", tableId },
  }) as PluginTable;
  const gallery = must(remote.views.find(view => view.type === "gallery" && view.name === "封面"));
  expect(gallery.config.rowOrder).toEqual([first.id, second.id]);
  const edit = (db: Database.Database, rowId: string, value: string) => {
    const snapshot = rows(db, tableId);
    const row = must(snapshot.items.find(item => item.id === rowId));
    write(db, "edit", {
      action: "rows.apply",
      tableId,
      input: {
        expectedSchemaRevision: snapshot.schemaRevision,
        changes: [
          {
            op: "update",
            rowId,
            expectedRevision: row.revision,
            cells: { [fieldIds.book]: value },
          },
        ],
      },
    });
  };
  edit(a, first.id, "左端修改");
  edit(b, second.id, "右端修改");
  await exchange(left, right, true);
  await exchange(right, left, true);
  for (const db of [a, b])
    expect(
      rows(db, tableId)
        .items.map(row => row.cells[fieldIds.book])
        .sort()
    ).toEqual(["左端修改", "右端修改"].sort());

  const merged = rows(a, tableId);
  const old = must(merged.items.find(item => item.id === first.id));
  write(a, "delete", {
    action: "rows.apply",
    tableId,
    input: {
      expectedSchemaRevision: merged.schemaRevision,
      changes: [{ op: "delete", rowId: first.id, expectedRevision: old.revision }],
    },
  });
  await exchange(left, right, true);
  const count = right.frames().length;
  await exchange(left, right, true);
  expect(right.frames().length).toBe(count);
  expect(rows(b, tableId).items.map(item => item.id)).toEqual([second.id]);
  expect(b.prepare("SELECT count(*) FROM plugin_table_deletions").pluck().get()).toBe(1);
  restoreTableOperation(b, deletion(b));
  await exchange(right, left, true);
  await exchange(left, right, true);
  for (const db of [a, b]) {
    const table = must(DataTableTable.getById(db, localTable(db)));
    const recovered = table.rows.filter(row => row.id === first.id);
    expect(recovered).toHaveLength(1);
    expect(recovered[0][fieldIds.book]).toBe("左端修改");
    expect(bodyText(db, must(recovered[0].detailContentId))).toContain("原始行详情");
    const restored = runTableRequest(db, {
      ...scope,
      request: { action: "get", tableId },
    }) as PluginTable;
    const viewId = db === a ? created.viewIds.cards : gallery.id;
    expect(must(restored.views.find(view => view.id === viewId)).config.rowOrder).toEqual([
      first.id,
      second.id,
    ]);
    expect(
      db
        .prepare("SELECT count(*) FROM plugin_table_deletions WHERE restored_time IS NULL")
        .pluck()
        .get()
    ).toBe(0);
  }
  // 只写导入者依赖建表回执，单纯改行和同步不能让其失去追加能力。
  expect(merged.schemaRevision).toBe(created.schemaRevision);
  expect(bodyText(b, occupied)).toContain("接收端原正文");
  expect(DatabaseItemTable.getById(b, other.id)?.dataTableId).toBe(other.dataTableId);
  assertHealthy(left);
  assertHealthy(right);
}, 60000);

it("捕获事务投影失败时表、持有和回执一同回滚，原请求可安全重试", async () => {
  const control = { fail: false };
  const source = await peer("source", undefined, ":memory:", control, false, extra);
  const db = ordinary(managedReplicaDatabase(source));
  const before = source.frames();
  control.fail = true;
  expect(() => write(db, "create", collection)).toThrow("projection interrupted");
  control.fail = false;
  expect(source.frames()).toEqual(before);
  for (const table of [
    "database_item",
    "data_tables",
    "data_table_views",
    "plugin_table_receipts",
  ]) {
    expect(db.prepare(`SELECT * FROM ${table}`).all(), table).toEqual([]);
  }
  const created = write(db, "create", collection);
  expect(write(db, "create", collection).tableId).toBe(created.tableId);
  expect(DatabaseItemTable.list(db).map(item => item.rowCount)).toEqual([2]);
  assertHealthy(source);
}, 60000);

it("桌面删除最后一个独立入口后，移动端重开仍保有恢复事实，同步恢复不携带本机回执", async () => {
  const left = await peer("desktop", undefined, ":memory:", { fail: false }, false, extra);
  const seed = await peer("phone", left.checkpoint(), ":memory:", { fail: false }, false, extra);
  const runtime = await WasmReplicaRuntime.create();
  const openMobile = (image: Uint8Array) => {
    const driver = runtime.open(image);
    const declaration = policies(driver.db, extra);
    return ReplicaStore.open(
      driver,
      seed.configuration,
      declaration,
      undefined,
      undefined,
      mobileReplicaCodecs,
      mainReplicaStoreOptions(declaration, { content: mobileContentReplicaProjection })
    );
  };
  let phone = await openMobile(seed.driver.db.serialize());
  try {
    const db = ordinary(managedReplicaDatabase(left));
    const { entryId, entryRevision, tableId } = write(db, "create", collection);
    const checkpoint = tableChanges(db, { ...scope, request: { domains: ["table"] } }).checkpoint;
    write(db, "delete-entry", {
      action: "entries.delete",
      entryId: must(entryId),
      expectedRevision: must(entryRevision),
    });
    const changes = tableChanges(db, {
      ...scope,
      request: { domains: ["table"], cursor: must(checkpoint) },
    });
    expect(changes.items).toContainEqual(
      expect.objectContaining({ operation: "delete", id: tableId })
    );
    await exchange(left, phone, true);
    const saved = phone.driver.db.serialize();
    phone.close();
    phone = await openMobile(saved);
    phone.reconcile();
    const mobile = phone.driver.db;
    assertPrivateStateAbsent(mobile);
    expect(mobile.prepare("SELECT title FROM database_item").all()).toEqual([]);
    expect(
      mobile
        .prepare("SELECT count(*) FROM plugin_table_deletions WHERE restored_time IS NULL")
        .pluck()
        .get()
    ).toBe(1n);
    restoreTableOperation(db, deletion(db));
    await exchange(left, phone, true);
    await exchange(left, phone);
    expect(
      mobile
        .prepare(
          "SELECT title,json_array_length(rows) AS total FROM database_item i JOIN data_tables t ON t.id=i.data_table_id"
        )
        .all()
    ).toEqual([{ title: "馆藏", total: 2n }]);
    expect(
      mobile
        .prepare("SELECT count(*) FROM plugin_table_deletions WHERE restored_time IS NULL")
        .pluck()
        .get()
    ).toBe(0n);
    assertPrivateStateAbsent(mobile);
    expect(phone.outcomes().filter(outcome => outcome.status !== "applied")).toEqual([]);
    assertHealthy(left);
  } finally {
    phone.close();
  }
}, 60000);

it("Rust 持久端先收到删除视图的帧，补齐来源后只恢复一次且保留原视图对应表", async () => {
  const source = await peer("author", undefined, ":memory:", { fail: false }, false, extra);
  const baseline = source.checkpoint();
  const declaration = policies(source.driver.db, extra);
  const db = ordinary(managedReplicaDatabase(source));
  const { tableId, viewIds } = write(db, "create", collection);
  const table = runTableRequest(db, {
    ...scope,
    request: { action: "get", tableId },
  }) as PluginTable;
  const gallery = must(table.views.find(view => view.id === viewIds.cards));
  write(db, "remove", {
    action: "views.apply",
    tableId,
    input: {
      expectedSchemaRevision: table.schemaRevision,
      changes: [{ op: "delete", viewId: gallery.id, expectedRevision: gallery.revision }],
    },
  });
  const directory = mkdtempSync(join(tmpdir(), "tau-table-mobile-"));
  const native = await openRustReplicaPeer(directory, replicaSchema);
  let phone: NativeReplicaEndpoint | undefined;
  try {
    phone = await NativeReplicaEndpoint.open(
      native.connection,
      { nativeBinding: binding },
      { ...namespace, actor: "phone" },
      declaration,
      baseline,
      mobileReplicaCodecs,
      mainReplicaStoreOptions(declaration, { content: mobileContentReplicaProjection })
    );
    for (const frame of source.frames().reverse()) await phone.receive(frame);
    await phone.reconcile();
    const query =
      "SELECT i.title,v.name FROM data_table_views v JOIN database_item i ON i.data_table_id=v.table_id WHERE v.type='gallery'";
    expect(await phone.rows(query)).toEqual([]);
    expect(
      await phone.rows("SELECT plugin_id FROM plugin_table_deletions WHERE restored_time IS NULL")
    ).toEqual([{ plugin_id: scope.pluginId }]);
    restoreTableOperation(db, deletion(db));
    for (const frame of source.frames().reverse()) await phone.receive(frame);
    await phone.reconcile();
    expect(await phone.rows(query)).toEqual([{ title: "馆藏", name: "封面" }]);
    expect(await phone.rows("SELECT plugin_id FROM plugin_table_receipts")).toEqual([]);
    expect(
      await phone.rows("SELECT plugin_id FROM plugin_table_deletions WHERE restored_time IS NULL")
    ).toEqual([]);
  } finally {
    await phone?.close();
    await native.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 90000);

it("含本机附件的行删除后快照仍持有原件，接收端在表地址重映射后可恢复并回传", async () => {
  const source = await peer("author", undefined, ":memory:", { fail: false }, false, extra);
  const receiver = await peer(
    "other",
    source.checkpoint(),
    ":memory:",
    { fail: false },
    false,
    extra
  );
  const a = ordinary(managedReplicaDatabase(source));
  const b = ordinary(managedReplicaDatabase(receiver));
  DatabaseItemTable.create(b, { title: "接收端占号" });
  const directory = mkdtempSync(join(tmpdir(), "tau-table-file-"));
  try {
    const file = join(directory, "memo.txt");
    writeFileSync(file, "需要保留的读书笔记");
    const url = await new ReplicaResourceFiles(source, directory).importFile(file);
    const target = resourceValueReference(url).target;
    const receipt = write(a, "import", {
      action: "create",
      input: {
        title: "馆藏",
        fields: [
          { key: "book", type: "text", primary: true, title: "书名" },
          { key: "file", type: "attachment", title: "附件" },
        ],
        rows: [{ cells: { book: "边城" } }],
      },
    });
    const fileId = receipt.fieldIds.file;
    const tableId = receipt.tableId;
    const id = receipt.rows[0].id;
    const attachment = { id: "linked", fileName: "memo.txt", filePath: url, isLocal: true };
    DataTableTable.applyChanges(a, {
      id: localTable(a),
      rows: { upsert: [{ id, [fileId]: [attachment] }], remove: [] },
    });
    const row = must(rows(a, tableId).items.find(item => item.id === id));
    expect(JSON.stringify(row.cells)).not.toContain(url);
    write(a, "remove", {
      action: "rows.apply",
      tableId,
      input: {
        expectedSchemaRevision: receipt.schemaRevision,
        changes: [{ op: "delete", rowId: id, expectedRevision: row.revision }],
      },
    });
    await exchange(source, receiver, true);
    expect(localTable(a)).not.toBe(localTable(b));
    for (const store of [source, receiver]) {
      const db = ordinary(store.driver.db);
      expect(rows(db, tableId).items).toEqual([]);
      await store.prepareReferenceTarget("resource_blobs");
      const owners = db
        .prepare(
          "SELECT json_extract(owner_key,'$[0]') FROM replica_reference_index WHERE target_key=?"
        )
        .pluck()
        .all(referenceKey(target));
      expect(owners).toContain("plugin_table_deletions");
      const retained = store.retentionRoots("resource_blobs", {
        read: () => ({ complete: true, roots: [] }),
      });
      expect(retained.complete).toBe(true);
      expect(retained.roots).toContainEqual(target);
      const manifest = db
        .prepare(
          "SELECT manifest FROM resource_blobs WHERE id=? AND " +
            replicaResourceFactSql(db, "id", { requireReference: true })
        )
        .pluck()
        .get(url.slice("tau-resource:".length));
      expect(JSON.parse(String(manifest)).rootHash).toBe(url.slice("tau-resource:".length));
    }
    restoreTableOperation(b, deletion(b));
    await exchange(receiver, source, true);
    for (const db of [a, b]) {
      const table = must(DataTableTable.getById(db, localTable(db)));
      expect(table.rows.find(row => row.id === id)?.[fileId]).toEqual([attachment]);
    }
    assertHealthy(source);
    assertHealthy(receiver);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 60000);
