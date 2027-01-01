import {
  matchDateTimestamp,
  matchDateRange,
  type DateCompareOp,
  isFormulaCell,
  isLookupCell,
  relationTitlesOf,
  relationIdsOf,
  parseIsoDateToLocalMs,
} from "@tau/database/model";
import type { ColumnDef, FilterNode, RowData } from "@tau/shared/database-types";
import type { PluginTableFilter } from "@tau/plugins";
import { check, text } from "./model";

const sdkDateOps = new Map<string, DateCompareOp>([
  ["equals", "is"],
  ["notEquals", "is"],
  ["lt", "before"],
  ["gt", "after"],
  ["gte", "onOrAfter"],
  ["lte", "onOrBefore"],
]);

const comparisons = new Map<string, DateCompareOp>([
  ["是", "is"],
  ["早于", "before"],
  ["晚于", "after"],
  ["不早于", "onOrAfter"],
  ["不晚于", "onOrBefore"],
]);

export function scalar(value: unknown): unknown {
  if (isLookupCell(value)) return value.displayValues?.length ? value.displayValues : value.value;
  if (isFormulaCell(value)) return value.value;
  if (value && typeof value === "object") {
    if ("start" in value) return value.start;
    if ("target" in value && "current" in value)
      return Number(value.current) / Number(value.target);
  }
  return value;
}

export function compare(a: unknown, b: unknown) {
  if (a === b) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b));
}

type Predicate = (row: RowData) => boolean;
export function predicate(
  node: PluginTableFilter | FilterNode | undefined | null,
  byId: Map<string, ColumnDef>,
  now: Date,
  depth = 0
): Predicate {
  if (!node) return () => true;
  check(depth <= 32, "筛选嵌套过深");
  if ("logic" in node) {
    const items = "conditions" in node ? node.conditions : node.children;
    check(Array.isArray(items) && (node.logic === "and" || node.logic === "or"));
    if (!items.length) return () => true;
    const tests = items.map(child => predicate(child, byId, now, depth + 1));
    return node.logic === "and"
      ? row => tests.every(test => test(row))
      : row => tests.some(test => test(row));
  }
  if ("type" in node && (!node.fieldId || !node.operator)) return () => true;
  const id = text(node.fieldId);
  const field = byId.get(id);
  check(field, "不能按受限或未知字段筛选");
  const op = text("op" in node ? node.op : node.operator);
  let value = node.value;
  if (field.type === "date" && "op" in node && value != null) {
    const config = field.config as { showTime?: boolean; isRange?: boolean } | undefined;
    if (config?.showTime) {
      check(
        typeof value === "number" && Number.isFinite(new Date(value).getTime()),
        "请传入毫秒时间戳"
      );
    } else {
      const date = parseIsoDateToLocalMs(text(value));
      check(date !== null, "请传入有效日历日期");
      value = date;
      const dateOp = sdkDateOps.get(op);
      if (dateOp)
        return row => {
          const raw = row[id];
          const start = typeof raw === "number" ? raw : raw?.start;
          const matches = config?.isRange
            ? matchDateRange(start, raw?.end, dateOp, date, now)
            : matchDateTimestamp(start, dateOp, date, now);
          return op === "notEquals" ? !matches : matches;
        };
    }
  }
  if (field.type === "relation") {
    if (op === "empty" || op === "为空") return row => relationTitlesOf(row, id).length === 0;
    if (op === "notEmpty" || op === "不为空") return row => relationTitlesOf(row, id).length > 0;
    if (op === "containsAny" || op === "包含任一") {
      const targets = relationIdsOf(Array.isArray(value) ? value : [value]);
      return row => targets.some(target => relationIdsOf(row[id]).includes(target));
    }
  }
  if (field.type === "date" && "operator" in node) {
    const dateOp = comparisons.get(op.replace(/^(开始|结束)日期/, ""));
    if (dateOp)
      return row => {
        const raw = row[id];
        const start = typeof raw === "number" ? raw : raw?.start,
          end = raw?.end;
        if (op.startsWith("开始")) return matchDateTimestamp(start, dateOp, value, now);
        if (op.startsWith("结束")) return matchDateTimestamp(end, dateOp, value, now);
        return (field.config as { isRange?: boolean })?.isRange
          ? matchDateRange(start, end, dateOp, value, now)
          : matchDateTimestamp(start, dateOp, value, now);
      };
  }
  const empty = (v: unknown) => v == null || v === "" || (Array.isArray(v) && !v.length);
  const matches = (v: unknown) => {
    const values = Array.isArray(value) ? value : [value];
    const contains = Array.isArray(v)
      ? values.every(key => v.includes(key))
      : typeof v === "string" && typeof value === "string" && v.includes(value);
    switch (op) {
      case "equals":
      case "是":
      case "等于":
        return v === value;
      case "notEquals":
      case "不是":
      case "不等于":
        return v !== value;
      case "contains":
      case "包含":
        return contains;
      case "notContains":
      case "不包含":
        return !contains;
      case "containsAny":
      case "包含任一":
        return Array.isArray(v) && values.some(key => v.includes(key));
      case "empty":
      case "为空":
        return empty(v);
      case "notEmpty":
      case "不为空":
        return !empty(v);
      case "已选":
        return v === true;
      case "未选":
        return !v;
      case "gt":
      case "大于":
        return v != null && compare(v, value) > 0;
      case "gte":
      case "大于等于":
        return v != null && compare(v, value) >= 0;
      case "lt":
      case "小于":
        return v != null && compare(v, value) < 0;
      case "lte":
      case "小于等于":
        return v != null && compare(v, value) <= 0;
      default:
        throw new Error("不支持的筛选操作");
    }
  };
  matches(null);
  return row => matches(scalar(row[id]));
}
