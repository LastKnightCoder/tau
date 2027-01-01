import { randomUUID } from "node:crypto";
import { syncSelfRelationRows } from "@tau/database/model";
import type { CommandContext } from "@tau/rpc";
import type { DataTable, RowData } from "@tau/shared/database-types";
import type {
  PluginTableReceipt,
  PluginTableWrite,
  PluginTableRowChange,
  PluginTableCreateInput,
} from "@tau/plugins";
import TableViews from "../data-table-view";
import DataTables from "../data-table";
import DatabaseItems from "../database-item";
import { collectRowReferenceChanges } from "../data-table-relations";
import {
  check,
  conflict,
  entryKey,
  entryOf,
  entryRevision,
  expectVersion,
  liveTable,
  object,
  orderRevision,
  publicTableId,
  requireGrant,
  resolveTableId,
  rowRevision,
  schemaRevision,
  text,
  viewKey,
  viewRevision,
  type Db,
} from "./model";
import { cellPatch, relation } from "./cells";
import { assertStructure, changeFields, createField } from "./fields";
import { changeViews, createView } from "./views";
import { deletionSnapshot } from "./snapshot";
import type { TableAccess } from "./types";

function initialReceipt(db: Db, table: DataTable): PluginTableReceipt {
  const tableId = publicTableId(db, table.id);
  return {
    tableId,
    schemaRevision: schemaRevision(tableId, table.columns),
    rows: [],
    fieldIds: Object.create(null),
    optionIds: Object.create(null),
    viewIds: Object.create(null),
  };
}

function deferredNotifications(db: Db, id: number, access: TableAccess): CommandContext {
  return {
    broadcastAll(_channel, payload) {
      const target = object(payload).tableId;
      check(typeof target === "number");
      if (target !== id) requireGrant(access, "tables:write", publicTableId(db, target));
      access.changed(target);
    },
    broadcastOthers() {
      throw new Error("数据表写入不支持未登记的通知");
    },
  };
}

function finishRows(
  db: Db,
  receipt: PluginTableReceipt,
  table: DataTable | null,
  changed: Set<string>
) {
  if (!table) conflict();
  receipt.schemaRevision = schemaRevision(receipt.tableId, table.columns);
  const byId = new Map(table.rows.map(row => [row.id, row]));
  for (const id of changed) {
    const row = byId.get(id);
    if (!row) conflict();
    receipt.rows.push({ id, revision: rowRevision(db, receipt.tableId, row, table.columns) });
  }
  return receipt;
}

function createTable(db: Db, access: TableAccess, input: PluginTableCreateInput) {
  check(access.canCreate, "PLUGIN_TABLE_PERMISSION:tables:write");
  check(Array.isArray(input.fields) && input.fields.length > 0);
  check(input.rows === undefined || Array.isArray(input.rows));
  check(input.views === undefined || Array.isArray(input.views));
  const entry = DatabaseItems.create(db, { title: text(input.title) });
  const initial = liveTable(db, entry.dataTableId);
  const receipt = initialReceipt(db, initial);
  const columns = input.fields.map(field => createField(db, access, receipt, field));
  if (!columns.some(column => column.isPrimary)) columns[0].isPrimary = true;
  assertStructure(db, columns, initial.id, receipt.fieldIds, access);
  const byId = new Map(columns.map(column => [column.id, column]));
  const rows = (input.rows ?? []).map(row => ({
    ...cellPatch(db, access, receipt, undefined, byId, row.cells),
    id: randomUUID(),
  }));
  const table = DataTables.update(
    db,
    {
      id: initial.id,
      columns,
      rows,
      activeViewId: initial.activeViewId,
      expected: { columns: initial.columns, rows: initial.rows },
    },
    deferredNotifications(db, initial.id, access)
  );
  if (!table) conflict();
  for (const view of input.views ?? []) createView(db, table, receipt, view);
  const views = TableViews.listByTableId(db, table.id);
  receipt.views = views.map(view => ({ id: viewKey(db, view), revision: viewRevision(db, view) }));
  receipt.viewOrderRevision = orderRevision(db, views);
  receipt.entryId = entryKey(db, entry, receipt.tableId);
  receipt.entryRevision = entryRevision(entry);
  return finishRows(db, receipt, table, new Set(rows.map(row => row.id)));
}

function changeRows(
  db: Db,
  access: TableAccess,
  table: DataTable,
  receipt: PluginTableReceipt,
  changes: PluginTableRowChange[]
) {
  const byId = new Map(table.rows.map(row => [row.id, row]));
  const columns = new Map(table.columns.map(col => [col.id, col]));
  const inserted: string[] = [],
    remove: string[] = [],
    upsert: RowData[] = [],
    expected: RowData[] = [];
  const seen = new Set<string>();
  for (const change of changes) {
    const creating = change.op === "create";
    const id = creating ? randomUUID() : text(change.rowId);
    check(!seen.has(id), "同一行不能重复提交");
    seen.add(id);
    if (!creating) {
      const previous = byId.get(id);
      if (!previous) conflict("行不存在");
      expectVersion(
        change.expectedRevision,
        rowRevision(db, receipt.tableId, previous, table.columns)
      );
      // 旧行缺键代表空格，关联差量仍须传出显式原值。
      const original = { ...previous };
      if (change.op === "update") {
        for (const key of Object.keys(object(change.cells)))
          if (columns.get(key)?.type === "relation" && !Object.hasOwn(previous, key))
            original[key] = null;
      }
      expected.push(original);
    }
    if (change.op === "delete") remove.push(id);
    else {
      check(creating || change.op === "update");
      const patch = cellPatch(db, access, receipt, table, columns, change.cells);
      check(creating || Object.keys(patch).length, "未提供修改值");
      if (creating) inserted.push(id);
      upsert.push({ ...patch, id });
    }
  }
  const requiredTargets = new Map<number, Set<string>>();
  for (const row of upsert) {
    for (const [key, targets] of Object.entries(row)) {
      const column = columns.get(key);
      if (column?.type !== "relation" || !Array.isArray(targets)) continue;
      const { targetTableId } = relation(column);
      const ids = requiredTargets.get(targetTableId) ?? new Set<string>();
      for (const id of targets) ids.add(id);
      requiredTargets.set(targetTableId, ids);
    }
  }
  const inbound = collectRowReferenceChanges(db, table.id, remove, true);
  for (const change of inbound) {
    requireGrant(access, "tables:write", publicTableId(db, change.sourceId));
    const source = change.sourceId === table.id ? table : liveTable(db, change.sourceId);
    const column = source.columns.find(c => c.id === change.columnId);
    if (column && relation(column).reverseColumnId)
      requireGrant(access, "tables:write", receipt.tableId);
  }
  // 删除恢复只反转删除效果，保留同批显式修改的关联和相应的反向关系。
  let beforeRemoval = table;
  if (remove.length && requiredTargets.has(table.id)) {
    const patches = new Map(upsert.map(row => [row.id, row]));
    const updated = table.rows.map(row => ({ ...row, ...patches.get(row.id) }));
    beforeRemoval = {
      ...table,
      rows: syncSelfRelationRows(table.rows, updated, table.columns, table.id),
    };
  }
  const capture = remove.length
    ? deletionSnapshot(
        db,
        beforeRemoval,
        "rows",
        remove,
        inbound.map(change => change.sourceId)
      )
    : undefined;
  const saved = DataTables.applyChanges(
    db,
    {
      id: table.id,
      rows: { inserted, remove, upsert, expected },
      expectedColumns: table.columns,
      requiredRelationTargets: Array.from(requiredTargets, ([tableId, ids]) => ({
        tableId,
        rowIds: [...ids],
      })),
    },
    deferredNotifications(db, table.id, access)
  );
  if (capture) access.deleted(capture());
  return finishRows(db, receipt, saved, new Set(upsert.map(row => row.id)));
}

function changeEntry(
  db: Db,
  access: TableAccess,
  request: Extract<PluginTableWrite, { entryId: string }>
) {
  const entry = entryOf(db, request.entryId);
  if (!entry) conflict("条目不存在");
  const table = liveTable(db, entry.dataTableId);
  const receipt = initialReceipt(db, table);
  requireGrant(
    access,
    request.action === "entries.update" ? "tables:write" : "tables:delete",
    receipt.tableId
  );
  expectVersion(request.expectedRevision, entryRevision(entry));
  receipt.entryId = request.entryId;
  if (request.action === "entries.delete") {
    const capture = deletionSnapshot(db, table, "entry", [String(entry.id)]);
    if (DatabaseItems.remove(db, entry.id) !== 1) conflict();
    access.deleted(capture());
    access.changed(table.id, entry.id);
  } else {
    const { title, pinned, archived } = object(request.patch);
    check(title !== undefined || pinned !== undefined || archived !== undefined);
    check(
      (pinned === undefined || typeof pinned === "boolean") &&
        (archived === undefined || typeof archived === "boolean")
    );
    const updated = DatabaseItems.update(db, {
      id: entry.id,
      title: title === undefined ? entry.title : text(title),
      pinned,
      archived,
    });
    if (!updated) conflict();
    receipt.entryRevision = entryRevision(updated);
    access.changed(table.id);
  }
  return receipt;
}

export function writeTable(
  db: Db,
  access: TableAccess,
  request: PluginTableWrite
): PluginTableReceipt {
  check(db.inTransaction, "写入必须在资料库事务内执行");
  if (request.action === "create") return createTable(db, access, request.input);
  if (request.action === "entries.update" || request.action === "entries.delete")
    return changeEntry(db, access, request);
  check(["rows.apply", "fields.apply", "views.apply"].includes(request.action));
  const { tableId, input } = request;
  check(Array.isArray(input.changes) && input.changes.length);
  for (const change of input.changes)
    requireGrant(access, change.op === "delete" ? "tables:delete" : "tables:write", tableId);
  const table = liveTable(db, resolveTableId(db, tableId));
  const receipt = initialReceipt(db, table);
  expectVersion(input.expectedSchemaRevision, receipt.schemaRevision);
  if (request.action === "rows.apply")
    return changeRows(db, access, table, receipt, request.input.changes);
  if (request.action === "views.apply") {
    const removed = request.input.changes.flatMap(change =>
      change.op === "delete" ? [change.viewId] : []
    );
    const capture = removed.length ? deletionSnapshot(db, table, "views", removed) : undefined;
    changeViews(db, access, table, receipt, request.input.changes);
    if (capture) access.deleted(capture());
    access.changed(table.id);
    return receipt;
  }
  const removed = request.input.changes.flatMap(change =>
    change.op === "delete" ? [change.fieldId] : []
  );
  const affected = table.columns.filter(
    c => removed.includes(c.id) && c.type === "relation" && relation(c).reverseColumnId
  );
  if (affected.length) requireGrant(access, "tables:write", tableId);
  const capture = removed.length
    ? deletionSnapshot(
        db,
        table,
        "fields",
        removed,
        affected.map(c => relation(c).targetTableId)
      )
    : undefined;
  const next = changeFields(db, access, table, receipt, request.input.changes);
  const saved = DataTables.update(
    db,
    {
      id: table.id,
      columns: next.columns,
      rows: next.rows,
      activeViewId: table.activeViewId,
      expected: { columns: table.columns, rows: table.rows },
    },
    deferredNotifications(db, table.id, access)
  );
  if (capture) access.deleted(capture());
  return finishRows(db, receipt, saved, new Set());
}
