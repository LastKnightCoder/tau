import { randomUUID } from "node:crypto";
import {
  compileFormulaColumn,
  createModelFormulaContext,
  isDerivedFieldType,
  orderFormulaColumns,
  referencedColumns,
  storedFieldModels,
  validateFormula,
  isContentLinkKind,
} from "@tau/database/model";
import type {
  ColumnDef,
  DataTable,
  FormulaColumnConfig,
  LookupColumnConfig,
  RowData,
} from "@tau/shared/database-types";
import type {
  PluginTableFieldInput,
  PluginTableFieldChange,
  PluginTableReceipt,
  PluginTableFieldPatch,
} from "@tau/plugins";
import TableViews from "../data-table-view";
import { fieldModels, options, relation } from "./cells";
import {
  check,
  object,
  text,
  expectVersion,
  resolveTableId,
  requireGrant,
  fieldRevision,
  liveTable,
  publicTableId,
  type Db,
} from "./model";
import type { TableAccess } from "./types";
import { viewReferences } from "./views";

function selectOptions(
  input: PluginTableFieldInput["options"],
  receipt: PluginTableReceipt,
  key: string
) {
  check(Array.isArray(input));
  const map: Record<string, string> = Object.create(null);
  const result = input.map(option => {
    const optionKey = text(option.key);
    check(!Object.hasOwn(map, optionKey), "选项键重复");
    const optionId = randomUUID();
    map[optionKey] = optionId;
    return { id: optionId, name: text(option.name), color: text(option.color ?? "blue") };
  });
  receipt.optionIds[key] = map;
  return result;
}

function writableConfig(
  db: Db,
  access: TableAccess,
  type: string,
  input: unknown
): Record<string, unknown> {
  const config = object(input ?? {});
  switch (type) {
    case "date":
      check(
        ["showTime", "isRange"].every(
          k => config[k] === undefined || typeof config[k] === "boolean"
        )
      );
      return { showTime: config.showTime === true, isRange: config.isRange === true };
    case "star":
      check(
        (config.max === undefined ||
          (Number.isSafeInteger(config.max) && Number(config.max) > 0)) &&
          [undefined, 0.5, 1].includes(config.step as number)
      );
      return { max: config.max ?? 5, step: config.step ?? 0.5 };
    case "number": {
      check(["number", "percent", "currency", undefined].includes(config.format as string));
      if (config.precision !== undefined)
        check(
          Number.isInteger(config.precision) &&
            Number(config.precision) >= 0 &&
            Number(config.precision) <= 20
        );
      for (const key of ["currency", "prefix", "suffix"])
        if (config[key] !== undefined) check(typeof config[key] === "string");
      return Object.fromEntries(
        Object.entries(config).filter(([name]) =>
          ["format", "precision", "currency", "prefix", "suffix", "thousandSeparator"].includes(
            name
          )
        )
      );
    }
    case "relation": {
      const targetId = text(config.targetTableId);
      requireGrant(access, "tables:read", targetId);
      const targetTableId = resolveTableId(db, targetId);
      liveTable(db, targetTableId);
      check(config.limit === undefined || config.limit === "one" || config.limit === "many");
      check(config.reverseColumnId === undefined, "反向关联由宿主管理");
      if (config.reverseTitle !== undefined) requireGrant(access, "tables:write", targetId);
      return {
        targetTableId,
        limit: config.limit ?? "many",
        ...(config.reverseTitle !== undefined ? { reverseTitle: text(config.reverseTitle) } : {}),
      };
    }
    case "content-link": {
      const kinds = config.allowedKinds ?? [];
      check(Array.isArray(kinds) && kinds.every(isContentLinkKind));
      check(config.limit === undefined || config.limit === "one" || config.limit === "many");
      return { allowedKinds: kinds, limit: config.limit ?? "many" };
    }
    case "formula":
      return { source: text(config.source) };
    case "lookup": {
      const op = config.op ?? "show";
      check(
        [
          "show",
          "sum",
          "avg",
          "min",
          "max",
          "median",
          "countAll",
          "countNonEmpty",
          "countEmpty",
          "unique",
        ].includes(String(op))
      );
      return {
        relationColumnId: text(config.relationColumnId),
        targetColumnId: text(config.targetColumnId),
        op,
      };
    }
    default:
      return {};
  }
}

export function createField(
  db: Db,
  access: TableAccess,
  receipt: PluginTableReceipt,
  field: PluginTableFieldInput
) {
  const { key, type, title } = field;
  text(key);
  check(!Object.hasOwn(receipt.fieldIds, key) && fieldModels.has(type), "字段键重复或类型不可用");
  check(field.primary === undefined || typeof field.primary === "boolean");
  const id = randomUUID();
  receipt.fieldIds[key] = id;
  const config =
    type === "select" || type === "multiSelect"
      ? { options: selectOptions(field.options ?? [], receipt, key) }
      : writableConfig(db, access, type, field.config);
  return {
    id,
    title: text(title),
    type,
    width: 180,
    config,
    isPrimary: field.primary === true,
  } satisfies ColumnDef;
}

function updateField(
  column: ColumnDef,
  patch: PluginTableFieldPatch,
  rows: RowData[],
  db: Db,
  access: TableAccess
) {
  check(fieldModels.has(column.type) && !column.readonly, "不支持修改此字段");
  if (patch.title !== undefined) column.title = text(patch.title);
  if (patch.primary !== undefined) {
    check(typeof patch.primary === "boolean");
    column.isPrimary = patch.primary;
  }
  if (patch.options !== undefined) {
    check(["select", "multiSelect"].includes(column.type) && Array.isArray(patch.options));
    const ids = new Set<string>();
    const updated = patch.options.map(item => {
      const id = text(item.id);
      check(!ids.has(id), "选项重复");
      ids.add(id);
      return { id, name: text(item.name), color: text(item.color ?? "blue") };
    });
    const removed = new Set(
      options(column)
        .map(o => o.id)
        .filter(id => !ids.has(id))
    );
    check(
      !rows.some(row => [row[column.id]].flat().some(value => removed.has(value))),
      "仍在使用的选项无法移除"
    );
    column.config = { options: updated };
  }
  if (patch.config !== undefined) {
    check(
      !["select", "multiSelect", "relation"].includes(column.type),
      "请通过选项操作修改选项，关联目标不能变更"
    );
    const previous = object(column.config ?? {});
    const next = writableConfig(db, access, column.type, { ...previous, ...object(patch.config) });
    if (column.type === "date" || column.type === "star" || column.type === "content-link") {
      check(
        rows.every(row => row[column.id] == null) ||
          JSON.stringify(next) === JSON.stringify(previous),
        "已有数据的字段配置不可有损改变"
      );
    }
    column.config = next;
  }
}

function convert(column: ColumnDef, rows: RowData[], type: string) {
  check(fieldModels.has(type) && fieldModels.has(column.type) && !column.readonly);
  if (column.type === type) return;
  check(
    !isDerivedFieldType(column.type) &&
      ![
        "relation",
        "lookup",
        "formula",
        "content-link",
        "rich-text",
        "image",
        "attachment",
      ].includes(type),
    "不支持此类型转换"
  );
  for (const row of rows) {
    const value: unknown = row[column.id];
    if (value == null) continue;
    if (
      column.type === "text" &&
      type === "number" &&
      typeof value === "string" &&
      Number.isFinite(Number(value)) &&
      String(Number(value)) === value
    ) {
      row[column.id] = Number(value);
    } else if (
      column.type === "number" &&
      type === "text" &&
      typeof value === "number" &&
      Number.isFinite(value) &&
      !Object.is(value, -0)
    ) {
      row[column.id] = String(value);
    } else throw new Error("无法无损转换字段");
  }
  column.type = type;
  column.config = type === "select" || type === "multiSelect" ? { options: [] } : {};
}

export function assertStructure(
  db: Db,
  columns: ColumnDef[],
  tableId: number,
  keys: Record<string, string>,
  access?: TableAccess
) {
  check(columns.filter(c => c.isPrimary).length === 1, "必须保留一个主列");
  const byId = new Map(columns.map(c => [c.id, c]));
  for (const col of columns) {
    if (col.type === "formula") {
      const config = object(col.config);
      if (typeof config.source === "string") {
        const compiled = compileFormulaColumn(config.source, columns, storedFieldModels, col.id);
        if (!compiled.ok) throw new Error(compiled.message);
        col.config = { expr: compiled.expr, output: compiled.output };
      }
    }
    if (col.type === "lookup") {
      const config = col.config as LookupColumnConfig;
      if (Object.hasOwn(keys, config.relationColumnId))
        config.relationColumnId = keys[config.relationColumnId];
      const ref = byId.get(config.relationColumnId);
      check(ref?.type === "relation", "引用的关联字段不存在");
      const targetId = relation(ref).targetTableId;
      if (access) requireGrant(access, "tables:read", publicTableId(db, targetId));
      const target = targetId === tableId ? columns : liveTable(db, targetId).columns;
      const field = target.find(c => c.id === config.targetColumnId);
      check(field && field.type !== "lookup", "引用目标字段不可用");
      if (["sum", "avg", "min", "max", "median"].includes(config.op))
        check(
          ["number", "progress", "star"].includes(field.type) ||
            (field.type === "formula" && object(field.config).output === "number"),
          "汇总需要数值字段"
        );
    }
  }
  const context = createModelFormulaContext(columns, fieldModels);
  for (const column of columns.filter(c => c.type === "formula")) {
    const { expr, output } = column.config as FormulaColumnConfig;
    const result = validateFormula(expr, context);
    check(result.ok && result.value === output, "公式依赖已失效");
  }
  check(!orderFormulaColumns(columns).cyclic.size, "公式不能循环依赖");
}

function assertIndependent(db: Db, table: DataTable, id: string) {
  const dependencies = table.columns.some(
    c =>
      (c.type === "formula" &&
        referencedColumns((c.config as FormulaColumnConfig).expr).includes(id)) ||
      (c.type === "lookup" && (c.config as LookupColumnConfig).relationColumnId === id)
  );
  check(!dependencies, "请先调整引用该字段的公式或引用列");
  check(
    !TableViews.listByTableId(db, table.id).some(view => viewReferences(view).has(id)),
    "请先调整引用该字段的视图"
  );
  const linked = db
    .prepare(`SELECT 1 FROM data_tables t,json_each(t.columns) r,json_each(t.columns) l
    WHERE t.ref_count>0 AND json_extract(r.value,'$.type')='relation'
    AND json_extract(r.value,'$.config.targetTableId')=? AND json_extract(l.value,'$.type')='lookup'
    AND json_extract(l.value,'$.config.relationColumnId')=json_extract(r.value,'$.id')
    AND json_extract(l.value,'$.config.targetColumnId')=? LIMIT 1`)
    .get(table.id, id);
  check(!linked, "请先调整其他表中依赖此字段的引用列");
}

export function changeFields(
  db: Db,
  access: TableAccess,
  table: DataTable,
  receipt: PluginTableReceipt,
  changes: PluginTableFieldChange[]
) {
  const next = structuredClone(table);
  const touched = new Set<string>();
  for (const change of changes) {
    requireGrant(
      access,
      change.op === "delete" ? "tables:delete" : "tables:write",
      receipt.tableId
    );
    if (change.op === "create") {
      next.columns.push(createField(db, access, receipt, change.field));
      continue;
    }
    if (change.op === "reorder") {
      const byId = new Map(next.columns.map(c => [c.id, c]));
      check(
        Array.isArray(change.ids) &&
          change.ids.length === byId.size &&
          new Set(change.ids).size === byId.size
      );
      next.columns = change.ids.map(id => {
        const field = byId.get(Object.hasOwn(receipt.fieldIds, id) ? receipt.fieldIds[id] : id);
        check(field);
        return field;
      });
      check(new Set(next.columns.map(c => c.id)).size === byId.size);
      continue;
    }
    const column = next.columns.find(c => c.id === change.fieldId);
    check(
      column && !touched.has(column.id) && fieldModels.has(column.type),
      "字段不存在、重复或不支持修改"
    );
    touched.add(column.id);
    if (change.op === "update") {
      updateField(column, change.patch, next.rows, db, access);
    } else {
      check(change.op === "convert" || change.op === "delete");
      expectVersion(change.expectedDataRevision, fieldRevision(table, column));
      assertIndependent(db, table, column.id);
      if (change.op === "delete") {
        next.columns = next.columns.filter(c => c !== column);
        for (const row of next.rows) delete row[column.id];
      } else convert(column, next.rows, change.type);
    }
  }
  assertStructure(db, next.columns, table.id, receipt.fieldIds, access);
  return next;
}
