import { canonicalJson } from "@tau/db-schema/replication";
import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import { collectContentRefs, storedFieldModels } from "@tau/database/model";
import type { DataTable, DataTableView, RowData, ColumnDef } from "@tau/shared/database-types";
import type { DatabaseItem } from "@/types";
import DatabaseItemTable from "../database-item";
import DataTableTable from "../data-table";
import type { TableAccess } from "./types";

export type Db = Database.Database;

export function check(value: unknown, message = "数据库参数无效"): asserts value {
  if (!value) throw new Error(message);
}

export function expectVersion(expected: unknown, actual: string) {
  if (typeof expected !== "string" || expected !== actual) conflict();
}

export function conflict(reason = "数据已发生变化，请重新读取后再试"): never {
  throw new Error("PLUGIN_CONFLICT:" + reason);
}

export function object(value: unknown): Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

export function text(value: unknown): string {
  check(typeof value === "string" && value.trim());
  return value;
}

export function revision(...values: unknown[]): string {
  // 同步物化会重排列属性，先与持久化 JSON 一致地去除 undefined，再按键序比较。
  const businessValue = JSON.parse(JSON.stringify(values));
  return createHash("sha256").update(canonicalJson(businessValue)).digest("base64url");
}

export function publicTableId(db: Db, id: number): string {
  const row = db
    .prepare(`SELECT t.create_time, e.entity_id, l.source_id FROM data_tables t
    LEFT JOIN library_identity l ON l.id=1
    LEFT JOIN entity_identities e ON e.entity_kind='data-table' AND e.local_id=t.id
      AND e.created_at=t.create_time AND e.retired_at IS NULL
    WHERE t.id=? ORDER BY e.entity_id LIMIT 1`)
    .get(id) as
    | { create_time: number; entity_id: string | null; source_id: string | null }
    | undefined;
  check(row, "数据表不存在");
  if (!row.source_id) return "local:" + id + ":" + row.create_time;
  // 旧库在建立基线后新建的独立表可能直到首次嵌入正文才分配身份。
  const entityId =
    row.entity_id ?? ContentIdentityTable.bind(db, "data-table", id, row.create_time).entityId;
  return "table:" + JSON.stringify([row.source_id, entityId]);
}

export function resolveTableId(db: Db, key: string): number {
  text(key);
  let id: number | null = null;
  if (key.startsWith("table:")) {
    const [sourceId, entityId] = JSON.parse(key.slice(6));
    if (key !== "table:" + JSON.stringify([sourceId, entityId])) conflict("表身份无效");
    id = ContentIdentityTable.resolve(db, { kind: "data-table", sourceId, entityId });
  } else if (/^local:\d+:\d+$/.test(key)) {
    id = Number(key.split(":")[1]);
  }
  if (
    !id ||
    !Number.isSafeInteger(id) ||
    id < 1 ||
    (key.startsWith("local:") && publicTableId(db, id) !== key)
  )
    conflict("表身份无效或已过期");
  return id;
}

export function requireGrant(
  access: TableAccess,
  permission: Parameters<TableAccess["can"]>[0],
  id: string
) {
  if (!access.can(permission, id)) throw new Error("PLUGIN_TABLE_PERMISSION:" + permission);
}

export function liveTable(db: Db, id: number): DataTable {
  const table = DataTableTable.getById(db, id);
  if (!table || (table.refCount ?? 0) <= 0 || table.query) conflict("普通数据表不可用");
  return table;
}

export function assertTableContent(db: Db, tableId: string, contentId: number, createdAt: number) {
  const table = liveTable(db, resolveTableId(db, tableId));
  const refs = collectContentRefs(table.columns, table.rows, storedFieldModels);
  check(
    (refs.has(contentId) || table.rows.some(row => row.detailContentId === contentId)) &&
      db.prepare("SELECT 1 FROM contents WHERE id=? AND create_time=?").get(contentId, createdAt),
    "正文已不属于该表"
  );
}

// 条目与视图使用本机分配的编号，防止另一台设备上的同号同毫秒对象接收旧命令。
function localOwner(db: Db) {
  return db.prepare("SELECT actor_id FROM replica_state WHERE id='main'").pluck().get() ?? db.name;
}

export function entryKey(db: Db, entry: DatabaseItem, tableId: string) {
  return "entry:" + entry.id + ":" + revision(localOwner(db), tableId, entry.createTime);
}

export function entryOf(db: Db, key: string) {
  if (!/^entry:[1-9]\d*:[A-Za-z0-9_-]+$/.test(key)) return null;
  const item = DatabaseItemTable.getById(db, Number(key.split(":")[1]));
  return item && item.dataTableId && entryKey(db, item, publicTableId(db, item.dataTableId)) === key
    ? item
    : null;
}

export function entryRevision(entry: DatabaseItem) {
  return revision(
    entry.id,
    entry.createTime,
    entry.dataTableId,
    entry.title,
    entry.archived,
    entry.pinned,
    entry.desc,
    entry.descContracts
  );
}

export function viewKey(db: Db, view: DataTableView) {
  return "view:" + revision(localOwner(db), view.tableId, view.id, view.createTime);
}

export function viewRevision(db: Db, view: DataTableView) {
  return revision(viewKey(db, view), view.name, view.type, view.config);
}

export function orderRevision(db: Db, views: DataTableView[]) {
  return revision(views.map(view => viewKey(db, view)));
}

export function schemaRevision(tableId: string, columns: ColumnDef[]) {
  return revision(tableId, columns);
}

export function fieldRevision(table: DataTable, field: ColumnDef) {
  return revision(
    field,
    table.rows.map(row => [row.id, row[field.id]])
  );
}

/** 正文编辑可能不改表行，游标和变化检查点必须覆盖详情与富文本的实际修订。 */
export function tableContentVersion(db: Db, table: Pick<DataTable, "columns" | "rows">): string {
  const refs = collectContentRefs(table.columns, table.rows, storedFieldModels);
  for (const row of table.rows) if (row.detailContentId) refs.set(row.detailContentId, 1);
  if (!refs.size) return "";
  const values = db
    .prepare(`SELECT c.id, c.create_time, d.revision,
      CASE WHEN d.revision IS NULL THEN c.content END AS legacy
    FROM json_each(?) ref JOIN content_snapshots c ON c.id = ref.value
    LEFT JOIN content_documents d ON d.content_id=c.id
    ORDER BY c.id`)
    .iterate(JSON.stringify([...refs.keys()]));
  const hash = createHash("sha256");
  for (const value of values) hash.update(canonicalJson(value));
  return hash.digest("base64url");
}

export function rowRevision(db: Db, tableId: string, row: RowData, columns: ColumnDef[]) {
  return revision(tableId, row, tableContentVersion(db, { columns, rows: [row] }));
}

export function listTableTargets(db: Db): { id: string; title: string }[] {
  const list = db
    .prepare(`SELECT t.id,coalesce(
    (SELECT i.title FROM database_item i WHERE i.data_table_id=t.id ORDER BY i.id LIMIT 1),
    json_extract(t.columns,'$[0].title'),'未命名表') AS title
    FROM data_tables t WHERE t.ref_count>0 AND NOT EXISTS(
      SELECT 1 FROM data_table_queries q WHERE q.table_id=t.id
    ) ORDER BY t.id`)
    .all() as { id: number; title: string }[];
  return list.map(row => ({ id: publicTableId(db, row.id), title: row.title }));
}
