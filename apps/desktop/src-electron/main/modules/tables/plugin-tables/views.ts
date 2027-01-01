import { randomUUID } from "node:crypto";
import type {
  ColumnDef,
  DataTable,
  DataTableView,
  FilterNode,
  TableViewConfig,
} from "@tau/shared/database-types";
import type {
  PluginTableReceipt,
  PluginTableViewInput,
  PluginTableViewChange,
  PluginTableView,
  JsonValue,
} from "@tau/plugins";
import TableViews from "../data-table-view";
import DataTableTable from "../data-table";
import type { TableAccess } from "./types";
import {
  check,
  conflict,
  expectVersion,
  object,
  orderRevision,
  requireGrant,
  text,
  viewKey,
  viewRevision,
  type Db,
} from "./model";

const builtins = new Set(["table", "gallery", "kanban", "calendar", "timeline", "chart"]);
const fieldsInOption = /^(?:fieldId|columnId|[a-zA-Z]+ColumnId|visibleFieldIds)$/;
function visitFields(value: unknown, visit: (id: string) => string): unknown {
  if (Array.isArray(value)) return value.map(v => visitFields(v, visit));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      if (fieldsInOption.test(key)) {
        if (Array.isArray(item)) return [key, item.map(id => visit(text(id)))];
        if (typeof item === "string") return [key, visit(item)];
      }
      return [key, visitFields(item, visit)];
    })
  );
}

export function viewReferences(view: DataTableView) {
  const config = view.config;
  const ids = new Set<string>(Object.keys(config.footer ?? {}));
  visitFields(
    [config.viewOptions, config.groupBy, config.filters, config.sorts, config.footer],
    id => {
      ids.add(id);
      return id;
    }
  );
  return ids;
}

export function publicView(db: Db, view: DataTableView, denied: Set<string>): PluginTableView {
  const restricted =
    !builtins.has(view.type) || [...viewReferences(view)].some(id => denied.has(id));
  return {
    id: viewKey(db, view),
    name: view.name,
    type: view.type,
    revision: viewRevision(db, view),
    ...(restricted ? { restricted: true } : {}),
    config: restricted ? {} : JSON.parse(JSON.stringify(view.config)),
  };
}

function validateFilter(filter: FilterNode) {
  const node = object(filter);
  if (node.type === "group") {
    check(Array.isArray(node.children) && ["and", "or"].includes(String(node.logic)));
    node.children.forEach(validateFilter);
  } else {
    check(node.type === "condition" && text(node.fieldId) && text(node.operator));
  }
}

export function validateView(view: Pick<DataTableView, "config" | "type">, columns: ColumnDef[]) {
  const { config, type } = view;
  check(builtins.has(type), "不支持的视图类型");
  const byId = new Map(columns.map(c => [c.id, c]));
  const field = (id: unknown, types?: string[]) => {
    const c = byId.get(text(id));
    check(c && (!types || types.includes(c.type)), "视图字段不存在或类型不匹配");
    return c.id;
  };
  for (const id of [
    ...config.columnOrder,
    ...(config.hiddenColumnIds ?? []),
    ...Object.keys(config.footer ?? {}),
  ])
    field(id);
  visitFields(
    [config.groupBy, config.filters, config.sorts, config.viewOptions, config.footer],
    id => field(id)
  );
  if (config.filters) validateFilter(config.filters);
  for (const sort of config.sorts)
    check(field(sort.fieldId) && (sort.direction === "asc" || sort.direction === "desc"));
  const options = object(config.viewOptions?.[type] ?? {});
  if (config.groupBy) field(config.groupBy.fieldId);
  if (type === "kanban")
    field(options.groupColumnId, ["select", "multiSelect", "checkbox", "date"]);
  if (type === "gallery" && options.coverImageColumnId !== undefined)
    field(options.coverImageColumnId, ["image"]);
  if (type === "calendar") field(options.dateColumnId, ["date"]);
  if (type === "timeline") {
    field(options.startDateColumnId, ["date"]);
    if (options.endDateColumnId !== undefined) field(options.endDateColumnId, ["date"]);
  }
  if (type === "chart") {
    const numeric = ["number", "star", "progress", "formula", "lookup"];
    check(
      ["count", "avg", "min", "max", "median", "sum"].includes(String(options.agg ?? "count")),
      "图表聚合方式无效"
    );
    if (options.kind === "heatmap") field(options.heatmapDateColumnId, ["date"]);
    else if (options.kind === "scatter") {
      field(options.scatterXColumnId, numeric);
      field(options.scatterYColumnId, numeric);
    } else if (options.kind !== "kpi") field(options.dimensionColumnId);
    if (options.agg !== undefined && options.agg !== "count") field(options.valueColumnId, numeric);
  }
}

function buildConfig(
  table: DataTable,
  type: string,
  config: Record<string, JsonValue> | undefined,
  receipt: PluginTableReceipt,
  groupBy?: string,
  existing?: TableViewConfig
) {
  const resolve = (s: string) => (Object.hasOwn(receipt.fieldIds, s) ? receipt.fieldIds[s] : s);
  const patch = visitFields(object(config ?? {}), resolve) as Partial<TableViewConfig>;
  for (const prop of ["columnOrder", "hiddenColumnIds", "rowOrder", "sorts"] as const)
    if (patch[prop] !== undefined) check(Array.isArray(patch[prop]));
  if (patch.columnOrder) patch.columnOrder = patch.columnOrder.map(resolve);
  if (patch.hiddenColumnIds) patch.hiddenColumnIds = patch.hiddenColumnIds.map(resolve);
  if (patch.viewOptions) check(Object.keys(object(patch.viewOptions)).every(key => key === type));
  const options = {
    ...object(existing?.viewOptions?.[type] ?? {}),
    ...object(patch.viewOptions?.[type] ?? {}),
  };
  if (groupBy) {
    if (type === "kanban") options.groupColumnId = resolve(groupBy);
    else patch.groupBy = { id: randomUUID(), fieldId: resolve(groupBy) };
  }
  const viewOptions = { ...existing?.viewOptions, [type]: options };
  const next = TableViews.normalizeConfig({ ...existing, ...patch, viewOptions });
  validateView({ type, config: next }, table.columns);
  const ids = new Set(table.rows.map(row => row.id));
  check(
    next.rowOrder.every(id => ids.has(id)) && new Set(next.rowOrder).size === next.rowOrder.length
  );
  const columns = new Set(next.columnOrder);
  check(columns.size === next.columnOrder.length);
  return TableViews.ensureViewConfigIncludesColumnsAndRows(next, table.columns, table.rows);
}

export function createView(
  db: Db,
  table: DataTable,
  receipt: PluginTableReceipt,
  view: PluginTableViewInput
) {
  const config = buildConfig(table, view.type, view.config, receipt, view.groupBy);
  const created = TableViews.create(db, {
    tableId: table.id,
    order: Date.now(),
    name: text(view.name),
    type: view.type,
    config,
  });
  if (view.key !== undefined) {
    check(!Object.hasOwn(receipt.viewIds, text(view.key)), "视图键重复");
    receipt.viewIds[view.key] = viewKey(db, created);
  }
  return created;
}

export function changeViews(
  db: Db,
  access: TableAccess,
  table: DataTable,
  receipt: PluginTableReceipt,
  changes: PluginTableViewChange[]
) {
  const original = TableViews.listByTableId(db, table.id);
  const affected = new Set<string>();
  for (const change of changes) {
    requireGrant(
      access,
      change.op === "delete" ? "tables:delete" : "tables:write",
      receipt.tableId
    );
    if (change.op === "create") {
      affected.add(viewKey(db, createView(db, table, receipt, change.view)));
    } else if (change.op === "reorder") {
      expectVersion(change.expectedOrderRevision, orderRevision(db, original));
      const views = TableViews.listByTableId(db, table.id);
      const ids = new Map(views.map(v => [viewKey(db, v), v.id]));
      check(Array.isArray(change.ids) && change.ids.length === views.length);
      const orderedIds = change.ids.map(key => {
        const id = ids.get(Object.hasOwn(receipt.viewIds, key) ? receipt.viewIds[key] : key);
        check(id, "视图不属于该表");
        return id;
      });
      check(new Set(orderedIds).size === views.length, "视图顺序须为完整排列");
      TableViews.reorder(db, { tableId: table.id, orderedIds });
    } else {
      const view = original.find(v => viewKey(db, v) === change.viewId);
      if (!view || affected.has(change.viewId)) conflict("视图不存在或在同一批次中重复修改");
      affected.add(change.viewId);
      expectVersion(change.expectedRevision, viewRevision(db, view));
      check(builtins.has(view.type), "不支持修改扩展视图");
      if (change.op === "delete") {
        check(TableViews.remove(db, { tableId: table.id, id: view.id }) === 1);
      } else {
        check(
          change.op === "update" &&
            Object.keys(object(change.patch)).some(k => k === "name" || k === "config")
        );
        const name = change.patch.name !== undefined ? text(change.patch.name) : view.name;
        const config =
          change.patch.config === undefined
            ? view.config
            : buildConfig(table, view.type, change.patch.config, receipt, undefined, view.config);
        const current = TableViews.getById(db, view.id);
        if (!current) conflict("视图不存在");
        check(TableViews.update(db, { ...current, name, config }));
      }
    }
  }
  const next = TableViews.listByTableId(db, table.id);
  check(
    next.some(view => builtins.has(view.type)),
    "至少保留一个可用视图"
  );
  if (table.activeViewId !== null && !next.some(v => v.id === table.activeViewId)) {
    DataTableTable.setActiveView(db, { tableId: table.id, viewId: next[0].id });
  }
  receipt.views = next
    .filter(v => affected.has(viewKey(db, v)))
    .map(view => ({ id: viewKey(db, view), revision: viewRevision(db, view) }));
  receipt.viewOrderRevision = orderRevision(db, next);
}
