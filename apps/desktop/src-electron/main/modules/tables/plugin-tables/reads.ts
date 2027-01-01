import { isFormulaCell, isLookupCell, relationTitlesOf } from "@tau/database/model";
import type {
  JsonValue,
  PluginTableRead,
  PluginTableRow,
  PluginTableRowsQuery,
  PluginTableSummary,
  PluginTableQuery,
} from "@tau/plugins";
import type { DataTable, DataTableView, RowData } from "@tau/shared/database-types";
import DatabaseItems from "../database-item";
import TableViews from "../data-table-view";
import {
  check,
  conflict,
  entryKey,
  entryRevision,
  listTableTargets,
  liveTable,
  orderRevision,
  publicTableId,
  requireGrant,
  resolveTableId,
  revision,
  rowRevision,
  schemaRevision,
  viewKey,
  type Db,
} from "./model";
import { contentRef, readableValue } from "./cells";
import { publicView } from "./views";
import { compare, predicate, scalar } from "./filters";
import { projectTable } from "./projection";
import type { TableAccess } from "./types";

function paging(query: PluginTableQuery | PluginTableRowsQuery, binding: string) {
  const { cursor, limit = 50, ...criteria } = query;
  check(Number.isInteger(limit) && limit > 0 && limit <= 200, "每页可读取 1 至 200 条");
  const state =
    cursor === undefined
      ? { offset: 0, at: Date.now(), version: "" }
      : (JSON.parse(Buffer.from(cursor, "base64url").toString()) as {
          offset: number;
          at: number;
          version: string;
        });
  check(
    Number.isSafeInteger(state.offset) && state.offset >= 0 && Number.isSafeInteger(state.at),
    "分页参数无效"
  );
  const version = revision(binding, criteria, state.at);
  if (cursor !== undefined && state.version !== version) conflict("分页期间数据或权限已变化");
  return {
    now: new Date(state.at),
    page<T>(items: T[]) {
      const end = state.offset + limit;
      return {
        items: items.slice(state.offset, end),
        ...(end < items.length
          ? {
              cursor: Buffer.from(JSON.stringify({ offset: end, at: state.at, version })).toString(
                "base64url"
              ),
            }
          : {}),
      };
    },
  };
}

function summary(db: Db, tableId: string, id: number, fallback: string): PluginTableSummary {
  const stored = db
    .prepare("SELECT * FROM database_item WHERE data_table_id=? ORDER BY id LIMIT 1")
    .get(id) as Record<string, unknown> | undefined;
  if (!stored) return { id: tableId, title: fallback };
  const item = DatabaseItems.parse(stored);
  return {
    id: tableId,
    title: item.title,
    entry: {
      id: entryKey(db, item, tableId),
      title: item.title,
      revision: entryRevision(item),
      archived: item.archived,
      pinned: item.pinned,
    },
  };
}

function list(db: Db, access: TableAccess, query: PluginTableQuery) {
  const rows = listTableTargets(db)
    .filter(target => access.can("tables:read", target.id))
    .map(target => summary(db, target.id, resolveTableId(db, target.id), target.title))
    .filter(
      item =>
        (query.archived === undefined || Boolean(item.entry?.archived) === query.archived) &&
        (!query.text || item.title.toLocaleLowerCase().includes(query.text.toLocaleLowerCase()))
    );
  return paging(query, revision(access.binding, rows)).page(rows);
}

function matchingRows(
  table: DataTable,
  rows: RowData[],
  denied: Set<string>,
  query: PluginTableRowsQuery,
  view: DataTableView | undefined,
  now: Date
) {
  const byId = new Map(table.columns.filter(c => !denied.has(c.id)).map(c => [c.id, c]));
  const match = predicate(query.filter, byId, now);
  const inView = predicate(view?.config.filters, byId, now);
  const savedSorts = [...(view?.config.sorts ?? [])].sort((a, b) => a.priority - b.priority);
  const sorts = [...(query.sort ?? []), ...savedSorts];
  check(
    sorts.every(s => byId.has(s.fieldId) && (s.direction === "asc" || s.direction === "desc")),
    "不能按受限或未知字段排序"
  );
  const positions = new Map(view?.config.rowOrder?.map((id, pos) => [id, pos]));
  const matching = rows.filter(row => match(row) && inView(row));
  if (!sorts.length && !view) return matching;
  return matching.sort((a, b) => {
    for (const sort of sorts) {
      if (byId.get(sort.fieldId)?.type === "relation") {
        const left = relationTitlesOf(a, sort.fieldId).join("、");
        const right = relationTitlesOf(b, sort.fieldId).join("、");
        if (!left !== !right) return left ? -1 : 1;
        const order = left.localeCompare(right, "zh-CN");
        if (order) return sort.direction === "asc" ? order : -order;
        continue;
      }
      const result = compare(scalar(a[sort.fieldId]), scalar(b[sort.fieldId]));
      if (result) return sort.direction === "asc" ? result : -result;
    }
    return (
      (positions.get(a.id) ?? Infinity) - (positions.get(b.id) ?? Infinity) ||
      a.id.localeCompare(b.id)
    );
  });
}

function queryTable(db: Db, access: TableAccess, request: PluginTableRead) {
  if (request.action === "query") return list(db, access, request.query ?? {});
  requireGrant(access, "tables:read", request.tableId);
  const id = resolveTableId(db, request.tableId);
  // 旧表离线首次绑定可能产生多个有效引用。读写版本都以当前规范身份计算。
  const tableId = publicTableId(db, id);
  const table = liveTable(db, id);
  const projection = projectTable(db, access, table);
  const schema = schemaRevision(tableId, table.columns);
  const views = TableViews.listByTableId(db, id);
  if (request.action === "get") {
    return {
      ...summary(db, tableId, id, table.columns[0]?.title ?? "未命名表"),
      schemaRevision: schema,
      fields: projection.fields(),
      views: views.map(view => publicView(db, view, projection.denied)),
      viewOrderRevision: orderRevision(db, views),
    };
  }
  if (request.action === "views.get") {
    const view = views.find(v => viewKey(db, v) === request.viewId);
    return view ? publicView(db, view, projection.denied) : null;
  }
  const query: PluginTableRowsQuery = request.action === "rows.query" ? (request.query ?? {}) : {};
  const view =
    query.viewId === undefined ? undefined : views.find(v => viewKey(db, v) === query.viewId);
  if (query.viewId !== undefined)
    check(view && !publicView(db, view, projection.denied).restricted, "无法读取该视图");
  check(query.fields === undefined || Array.isArray(query.fields));
  const requested = query.fields && new Set(query.fields);
  const fields = table.columns.filter(c => !requested || requested.has(c.id));
  check(!requested || requested.size === fields.length, "未知字段");
  const raw = new Map(table.rows.map(row => [row.id, row]));
  const projectRow = (row: RowData) => {
    const original = raw.get(row.id);
    check(original);
    const result: PluginTableRow = {
      id: row.id,
      revision: rowRevision(db, tableId, original, table.columns),
      cells: Object.create(null),
    };
    if (row.detailContentId) result.detail = contentRef(db, tableId, row.detailContentId);
    for (const column of fields) {
      const key = column.id;
      if (projection.denied.has(key)) {
        (result.restricted ??= []).push(key);
        continue;
      }
      const value: unknown = row[key];
      if ((column.type === "lookup" || column.type === "formula") && isFormulaCell(value)) {
        if (value.error)
          (result.errors ??= {})[key] = isLookupCell(value)
            ? value.error
            : (value.diagnostic?.code ?? "calculation");
        result.cells[key] = value.error
          ? null
          : isLookupCell(value) && value.displayValues
            ? value.displayValues
            : value.value;
      } else
        result.cells[key] = readableValue(
          db,
          tableId,
          column,
          (original[key] ?? null) as JsonValue
        );
    }
    return result;
  };
  const page = paging(query, revision(access.binding, tableId, projection.version(), view));
  const rows = projection.projectedRows(page.now);
  if (request.action === "rows.get") {
    const row = rows.find(row => row.id === request.rowId);
    return row ? projectRow(row) : null;
  }
  const result = page.page(matchingRows(table, rows, projection.denied, query, view, page.now));
  return { ...result, items: result.items.map(projectRow), schemaRevision: schema };
}

export function readTable(db: Db, access: TableAccess, request: PluginTableRead) {
  const result = queryTable(db, access, request);
  check(
    Buffer.byteLength(JSON.stringify(result)) <= 16 * 1024 * 1024,
    "数据库返回结果过大，请缩小读取范围"
  );
  return result;
}
