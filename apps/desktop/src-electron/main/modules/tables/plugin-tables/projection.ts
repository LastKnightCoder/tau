import {
  createFormulaBudget,
  deriveTableRows,
  storedFieldModels,
  formulaConfigOf,
  lookupConfigOf,
  referencedColumns,
  primaryColumnOf,
  type RelatedTable,
} from "@tau/database/model";
import type { ColumnDef, DataTable } from "@tau/shared/database-types";
import type { PluginTableField } from "@tau/plugins";
import DataTables from "../data-table";
import { fieldModels, options, relation, resourceLabel } from "./cells";
import {
  check,
  fieldRevision,
  object,
  publicTableId,
  revision,
  tableContentVersion,
  type Db,
} from "./model";
import type { TableAccess } from "./types";

/** 文件名缺失时，通用渲染器会回退到内部路径；插件投影只允许显式展示名参与求值。 */
function evaluationRows(table: DataTable) {
  const files = table.columns.filter(c => c.type === "image" || c.type === "attachment");
  if (!files.length) return table.rows;
  return table.rows.map(row => {
    const safe = { ...row };
    for (const column of files) {
      const list: unknown = row[column.id];
      if (!Array.isArray(list)) continue;
      const label = column.type === "image" ? "alt" : "fileName";
      safe[column.id] = list.map(item => ({ [label]: resourceLabel(object(item)[label]) }));
    }
    return safe;
  });
}

/** 受限依赖先从求值模型移除，防止经关联标题、引用、公式和视图条件读回。 */
export function projectTable(db: Db, access: TableAccess, root: DataTable) {
  const tables = new Map<number, DataTable>([[root.id, root]]);
  const missing = new Set<number>();
  const memo = new Map<ColumnDef, boolean>();
  const budget = createFormulaBudget(1_000_000, 16 * 1024 * 1024);
  let rowCount = root.rows.length;
  const target = (id: number) => {
    budget.consume();
    if (tables.has(id)) return tables.get(id);
    if (missing.has(id)) return;
    const table = DataTables.getById(db, id);
    if (
      !table ||
      table.query ||
      !table.refCount ||
      !access.can("tables:read", publicTableId(db, id))
    ) {
      missing.add(id);
      return;
    }
    rowCount += table.rows.length;
    check(tables.size < 1000 && rowCount <= 50000, "关联表超出查询预算");
    tables.set(id, table);
    return table;
  };
  function readable(table: DataTable, col: ColumnDef | undefined, depth = 0): boolean {
    budget.consume();
    if (!col || !fieldModels.has(col.type) || depth > 128) return false;
    if (memo.has(col)) return memo.get(col) === true;
    memo.set(col, false);
    const local = (id: string | undefined) => table.columns.find(c => c.id === id);
    let allowed = true;
    if (col.type === "relation") {
      const other = target(relation(col).targetTableId);
      allowed = !!other && readable(other, primaryColumnOf(other.columns), depth + 1);
    } else if (col.type === "formula") {
      const expr = formulaConfigOf(col).expr;
      allowed =
        !!expr &&
        referencedColumns(expr, budget).every(id => readable(table, local(id), depth + 1));
    } else if (col.type === "lookup") {
      const config = lookupConfigOf(col);
      const ref = local(config.relationColumnId);
      const other = ref?.type === "relation" ? target(relation(ref).targetTableId) : undefined;
      allowed =
        !!other &&
        readable(table, ref, depth + 1) &&
        readable(
          other,
          other.columns.find(c => c.id === config.targetColumnId),
          depth + 1
        );
    } else if (col.type === "content-link") {
      allowed = table.rows.every(row => {
        const value: unknown = row[col.id];
        return (
          value == null ||
          (Array.isArray(value) &&
            value.every(item => {
              budget.consume();
              const ref = object(item);
              return access.canDescribe?.(String(ref.kind), Number(ref.id));
            }))
        );
      });
    }
    memo.set(col, allowed);
    return allowed;
  }
  const denied = new Set(root.columns.filter(c => !readable(root, c)).map(c => c.id));
  const filtered = (table: DataTable) => table.columns.filter(c => memo.get(c) === true);
  function projectedRows(now: Date) {
    const related = new Map<number, RelatedTable>();
    const sourceRows = evaluationRows(root);
    for (const table of tables.values()) {
      related.set(table.id, {
        id: table.id,
        title: "",
        columns: filtered(table),
        rows: table === root ? sourceRows : evaluationRows(table),
      });
    }
    return deriveTableRows(
      sourceRows,
      filtered(root),
      { selfId: root.id, tables: related, missing, budget, now },
      storedFieldModels
    );
  }
  const fields = (): PluginTableField[] =>
    root.columns.map(column => {
      const { id, title, type, isPrimary } = column;
      const field = {
        id,
        title,
        type,
        primary: !!isPrimary,
        dataRevision: fieldRevision(root, column),
      };
      if (denied.has(id)) return { ...field, writable: false, restricted: true };
      const config = { ...object(column.config ?? {}) };
      if (type === "relation")
        config.targetTableId = publicTableId(db, relation(column).targetTableId);
      const select = ["select", "multiSelect"].includes(type);
      delete config.options;
      return {
        ...field,
        writable: !column.readonly && type !== "lookup" && type !== "formula",
        ...(select
          ? {
              options: options(column).map(({ id, name, color }) => ({
                id,
                name,
                ...(color ? { color } : {}),
              })),
            }
          : {}),
        ...(Object.keys(config).length ? { config: JSON.parse(JSON.stringify(config)) } : {}),
      };
    });
  return {
    denied,
    projectedRows,
    fields,
    version: () =>
      revision(
        [...tables.values()].map(t => [t.id, t.columns, t.rows, tableContentVersion(db, t)]),
        [...denied]
      ),
  };
}
