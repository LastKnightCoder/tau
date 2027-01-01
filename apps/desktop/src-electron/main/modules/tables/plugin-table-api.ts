import { invalidateTableContents } from "../data-table-events";
import { basename } from "node:path";
import type {
  PluginTableRead,
  PluginTableWrite,
  PluginTableReceipt,
  PluginTablePermission,
} from "@tau/plugins";
import type { CommandContext } from "@tau/rpc";
import { canonicalJson } from "@tau/db-schema/replication";
import { afterDatabaseCommit } from "../database-replication/driver";
import { writeAsPlugin } from "../domain-event-origin";
import { PLUGIN_OPERATION_RETENTION_MS } from "./plugin-operations";
import { tableAccess, type TableScope } from "./plugin-table-access";
import { readTable, writeTable, restoreTable } from "./plugin-tables";
import {
  conflict,
  entryOf,
  liveTable,
  resolveTableId,
  revision,
  viewKey,
  type Db,
} from "./plugin-tables/model";
import DataTableViewTable from "./data-table-view";
import type { TableAccess, TableDeletion } from "./plugin-tables/types";

export { tableChanges } from "./plugin-table-changes";

export type TableRequest = TableScope & {
  request: PluginTableWrite | PluginTableRead;
  requestId?: string;
};
function tableNotifications(db: Db, ctx?: CommandContext) {
  const ids = new Map<number, number | undefined>();
  const changed: TableAccess["changed"] = (id, deletedItemId) =>
    ids.set(id, deletedItemId ?? ids.get(id));
  function publish(pluginId?: string) {
    if (!ids.size || !ctx) return;
    const databaseName = basename(db.name);
    const origin = pluginId ? { kind: "plugin", pluginId } : { kind: "app" };
    afterDatabaseCommit(db, () => {
      invalidateTableContents(db);
      ctx.broadcastAll("plugin-tables:changed", { databaseName, origin });
      for (const [tableId, deletedItemId] of ids)
        ctx.broadcastAll("query-database:changed", { databaseName, tableId, deletedItemId });
    });
  }
  return { changed, publish };
}

function recordDeletion(db: Db, pluginId: string, snapshot: TableDeletion) {
  const now = Date.now();
  db.prepare("DELETE FROM plugin_table_deletions WHERE create_time < ?").run(
    now - PLUGIN_OPERATION_RETENTION_MS
  );
  db.prepare(
    "INSERT INTO plugin_table_deletions(plugin_id,title,payload,create_time) VALUES(?,?,?,?)"
  ).run(pluginId, snapshot.title, JSON.stringify(snapshot), now);
}

function isRead(request: TableRequest["request"]): request is PluginTableRead {
  return ["get", "query", "rows.get", "rows.query", "views.get"].includes(request.action);
}

// 回执保留当时的版本，不能用它悄悄覆盖后续编辑或重新创建已删除的结果。
function checkReplay(db: Db, request: PluginTableWrite, receipt: PluginTableReceipt) {
  if (request.action === "entries.delete") return;
  if (receipt.entryId && !entryOf(db, receipt.entryId)) conflict("原数据库条目已经删除");
  const table = liveTable(db, resolveTableId(db, receipt.tableId));
  const rows = new Set(table.rows.map(row => row.id));
  if (receipt.rows.some(row => !rows.has(row.id))) conflict("原记录已经删除");
  const fields = new Set(table.columns.map(column => column.id));
  if (Object.values(receipt.fieldIds).some(id => !fields.has(id))) conflict("原字段已经删除");
  if (
    request.action === "fields.apply" &&
    request.input.changes.some(
      change => (change.op === "update" || change.op === "convert") && !fields.has(change.fieldId)
    )
  )
    conflict("原字段已经删除");
  if (receipt.views?.length) {
    const views = new Set(
      DataTableViewTable.listByTableId(db, table.id).map(view => viewKey(db, view))
    );
    if (receipt.views.some(view => !views.has(view.id))) conflict("原视图已经删除");
  }
}

export function runTableRequest(db: Db, s: TableRequest, ctx?: CommandContext) {
  const { request, pluginId, requestId } = s;
  const { changed, publish } = tableNotifications(db, ctx);

  const result = db.transaction(() => {
    const current = tableAccess(db, s);
    const access: TableAccess = {
      ...current,
      changed,
      deleted(snapshot) {
        recordDeletion(db, pluginId, snapshot);
      },
    };
    if (isRead(request)) {
      if (!current.can("tables:read")) throw new Error("PLUGIN_TABLE_PERMISSION:tables:read");
      return readTable(db, access, request);
    }
    if (typeof requestId !== "string" || !requestId.trim() || requestId.length > 128)
      throw new Error("无效的写入请求编号");
    const inputHash = revision(canonicalJson(request));
    const requestKey = revision(current.scope, pluginId, requestId);
    const previous = db
      .prepare(
        "SELECT input_hash,result FROM plugin_table_receipts WHERE scope=? AND plugin_id=? AND request_id=?"
      )
      .get(current.scope, pluginId, requestKey) as
      | { input_hash: string; result: string }
      | undefined;
    if (previous) {
      if (!previous.result) conflict("原请求已随插件数据清除，不能重新执行");
      if (previous.input_hash !== inputHash)
        throw new Error("PLUGIN_CONFLICT:同一请求不能更换参数");
      const { receipt, checks } = JSON.parse(previous.result) as {
        receipt: PluginTableReceipt;
        checks: PluginTablePermission[];
      };
      if (request.action === "create" && !access.canCreate)
        throw new Error("PLUGIN_TABLE_PERMISSION:tables:write");
      for (const permission of checks)
        if (!current.can(permission)) throw new Error("PLUGIN_TABLE_PERMISSION:" + permission);
      checkReplay(db, request, receipt);
      return receipt;
    }
    const checks = new Set<PluginTablePermission>();
    access.can = permission => {
      if (!current.can(permission)) return false;
      checks.add(permission);
      return true;
    };
    const receipt = writeAsPlugin(pluginId, () => writeTable(db, access, request));

    db.prepare(
      "INSERT INTO plugin_table_receipts(scope,plugin_id,request_id,input_hash,result) VALUES(?,?,?,?,?)"
    ).run(
      current.scope,
      pluginId,
      requestKey,
      inputHash,
      JSON.stringify({ receipt, checks: [...checks.values()] })
    );
    return receipt;
  })();

  publish(pluginId);
  return result;
}

export function restoreTableOperation(db: Db, id: number, ctx?: CommandContext) {
  const { changed, publish } = tableNotifications(db, ctx);
  const result = db.transaction(() => {
    const row = db
      .prepare("SELECT payload,create_time,restored_time FROM plugin_table_deletions WHERE id=?")
      .get(id) as
      | { payload: string; create_time: number; restored_time: number | null }
      | undefined;
    if (!row || row.restored_time !== null) throw new Error("恢复记录不存在或已恢复");
    if (row.create_time < Date.now() - PLUGIN_OPERATION_RETENTION_MS)
      throw new Error("已超过 7 天，无法恢复");
    const tableId = writeAsPlugin("table-restore", () =>
      restoreTable(db, JSON.parse(row.payload), changed)
    );
    db.prepare("UPDATE plugin_table_deletions SET restored_time=? WHERE id=?").run(Date.now(), id);
    return tableId;
  })();
  publish();
  return result;
}
