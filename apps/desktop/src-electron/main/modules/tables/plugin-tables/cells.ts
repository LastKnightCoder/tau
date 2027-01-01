import { randomUUID } from "node:crypto";
import { canKeepTableResource } from "@tau/collaboration";
import {
  allowedKindsOf,
  isContentLinkKind,
  isDerivedFieldType,
  parseIsoDateToLocalMs,
  storedFieldModels,
  toFieldModelMap,
} from "@tau/database/model";
import type { ColumnDef, DataTable, RowData } from "@tau/shared/database-types";
import type { JsonValue, PluginTableReceipt } from "@tau/plugins";
import type { TableAccess } from "./types";
import {
  check,
  object,
  revision,
  liveTable,
  requireGrant,
  publicTableId,
  text,
  type Db,
} from "./model";

export const fieldModels = toFieldModelMap(storedFieldModels);

export function options(column: ColumnDef) {
  const config = column.config as
    | { options?: { id: string; name: string; color?: string }[] }
    | undefined;
  return config?.options ?? [];
}

export function relation(column: ColumnDef) {
  return column.config as {
    targetTableId: number;
    reverseColumnId?: string;
    limit?: "one" | "many";
  };
}

function calendarDate(input: unknown, withTime: boolean) {
  if (input === null) return null;
  const value = withTime ? input : parseIsoDateToLocalMs(text(input));
  check(
    typeof value === "number" &&
      Number.isSafeInteger(value) &&
      Number.isFinite(new Date(value).getTime()),
    "日期无效"
  );
  return value;
}

function displayDate(input: number | null, withTime: boolean) {
  if (input === null || withTime) return input;
  const d = new Date(input);
  return [
    String(d.getFullYear()).padStart(4, "0"),
    String(d.getMonth() + 1).padStart(2, "0"),
    String(d.getDate()).padStart(2, "0"),
  ].join("-");
}

export function contentRef(db: Db, tableId: string, id: number) {
  const meta = db.prepare("SELECT create_time FROM contents WHERE id=?").get(id) as
    | { create_time: number }
    | undefined;
  check(meta, "正文不存在");
  return "table:" + JSON.stringify([tableId, id, meta.create_time]);
}

function resourceHandle(tableId: string, kind: string, item: unknown) {
  return "resource:" + revision(tableId, kind, item);
}

function externalResource(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^https?:\/\//i.test(value) &&
    canKeepTableResource(value, "url", false)
  );
}

export function resourceLabel(value: unknown) {
  if (typeof value !== "string" || /^tau-(?:resource|collab|asset)[^:]*:/i.test(value)) return "";
  return value.split(/[/\\]/).at(-1) ?? "";
}

export function readableValue(
  db: Db,
  tableId: string,
  column: ColumnDef,
  value: JsonValue
): JsonValue {
  if (value == null) return null;
  switch (column.type) {
    case "image":
    case "attachment": {
      check(Array.isArray(value));
      return value.map(raw => {
        const file = object(raw);
        const ref = file.url ?? file.filePath;
        const label = column.type === "image" ? file.alt : file.fileName;
        return {
          handle: resourceHandle(tableId, column.type, file),
          name: resourceLabel(label),
          ...(externalResource(ref) ? { url: ref } : {}),
        };
      });
    }
    case "rich-text": {
      check(Array.isArray(value));
      return value.map(raw => {
        const item = object(raw);
        return {
          contentRef: contentRef(db, tableId, Number(item.contentId)),
          title: typeof item.title === "string" ? item.title : "",
        };
      });
    }
    case "content-link": {
      check(Array.isArray(value));
      return value.map(raw => {
        const item = object(raw);
        return { kind: String(item.kind), id: String(item.id) };
      });
    }
    case "date": {
      const config = column.config as { showTime?: boolean; isRange?: boolean } | undefined;
      const date = fieldModels.get("date")?.afterLoad?.(value, column.config) as {
        start: number | null;
        end: number | null;
      };
      return {
        start: displayDate(date.start, !!config?.showTime),
        end: config?.isRange ? displayDate(date.end, !!config?.showTime) : null,
      };
    }
    case "progress":
      return fieldModels.get("progress")?.afterLoad?.(value, column.config) ?? null;
    default:
      return value;
  }
}

function convertAttachment(
  tableId: string,
  source: DataTable | undefined,
  column: ColumnDef,
  value: unknown,
  access: TableAccess
) {
  const item = object(value);
  if (typeof item.handle === "string") {
    requireGrant(access, "tables:read", tableId);
    check(source);
    for (const current of source.columns.filter(col => col.type === column.type)) {
      for (const row of source.rows) {
        const stored: unknown = row[current.id];
        if (!Array.isArray(stored)) continue;
        const found = stored.find(
          candidate => resourceHandle(tableId, column.type, candidate) === item.handle
        );
        if (found) return { ...found, id: randomUUID() };
      }
    }
    throw new Error("资源句柄已失效");
  }
  check(externalResource(item.url), "请使用持久的远程资源地址或当前表的资源句柄");
  const name = typeof item.name === "string" ? item.name : "";
  check(!/[/\\]/.test(name), "文件名称无效");
  return column.type === "image"
    ? { id: randomUUID(), url: item.url, alt: name }
    : { id: randomUUID(), filePath: item.url, fileName: name || "附件", isLocal: false };
}

function writeCell(
  db: Db,
  access: TableAccess,
  receipt: PluginTableReceipt,
  source: DataTable | undefined,
  key: string,
  col: ColumnDef,
  value: JsonValue
) {
  check(!col.readonly && fieldModels.has(col.type) && !isDerivedFieldType(col.type), "字段不可写");
  const config = object(col.config ?? {});
  if (value === null) {
    check(!col.validation?.required, "必填字段不可清空");
    if (col.type === "rich-text") requireGrant(access, "tables:read", receipt.tableId);
    if (col.type !== "relation" && col.type !== "content-link") return null;
    value = [];
  }
  const mapOption = (option: unknown) => {
    const id = text(option);
    const mapping = receipt.optionIds[key];
    const target = mapping && Object.hasOwn(mapping, id) ? mapping[id] : id;
    check(
      options(col).some(o => o.id === target),
      "选项不存在"
    );
    return target;
  };
  switch (col.type) {
    case "text":
    case "link":
      check(typeof value === "string");
      if (col.type === "link" && value)
        check(/^https?:\/\//i.test(value), "链接必须使用 HTTP 或 HTTPS");
      return value;
    case "checkbox":
      check(typeof value === "boolean");
      return value;
    case "number":
    case "star":
      check(typeof value === "number" && Number.isFinite(value));
      if (col.type === "star")
        check(
          value >= 0 &&
            value <= Number(config.max ?? 5) &&
            value % Number(config.step ?? 0.5) === 0,
          "评分超出范围"
        );
      if (col.validation?.min !== undefined) check(value >= col.validation.min);
      if (col.validation?.max !== undefined) check(value <= col.validation.max);
      return value;
    case "select":
      return mapOption(value);
    case "multiSelect": {
      check(Array.isArray(value));
      const ids = value.map(mapOption);
      check(ids.length === new Set(ids).size);
      return ids;
    }
    case "progress": {
      const { current, target } = object(value);
      check(
        typeof current === "number" &&
          Number.isFinite(current) &&
          current >= 0 &&
          typeof target === "number" &&
          Number.isFinite(target) &&
          target > 0
      );
      return { current, target };
    }
    case "date": {
      const range = typeof value === "object" ? object(value) : { start: value, end: null };
      const start = calendarDate(range.start, !!config.showTime);
      const end = calendarDate(range.end ?? null, !!config.showTime);
      check(start !== null && (end === null || (config.isRange && end >= start)), "日期范围无效");
      return { start, end };
    }
    case "relation": {
      const target = relation(col);
      const targetId = publicTableId(db, target.targetTableId);
      requireGrant(access, "tables:read", targetId);
      if (target.reverseColumnId || config.reverseTitle !== undefined)
        requireGrant(access, "tables:write", targetId);
      check(Array.isArray(value) && (target.limit !== "one" || value.length <= 1));
      const rows = new Set(liveTable(db, target.targetTableId).rows.map(row => row.id));
      check(
        new Set(value).size === value.length &&
          value.every(id => typeof id === "string" && rows.has(id)),
        "关联记录无效"
      );
      return value;
    }
    case "content-link": {
      check(Array.isArray(value) && (config.limit !== "one" || value.length <= 1));
      const allowed = allowedKindsOf(config);
      return value.map(raw => {
        const { kind, id } = object(raw);
        check(
          isContentLinkKind(kind) &&
            allowed.includes(kind) &&
            typeof id === "string" &&
            /^\d+$/.test(id) &&
            Number.isSafeInteger(Number(id)) &&
            access.canDescribe?.(kind, Number(id)),
          "关联内容不可用"
        );
        return { kind, id: Number(id) };
      });
    }
    case "image":
    case "attachment":
      check(Array.isArray(value));
      return value.map(item => convertAttachment(receipt.tableId, source, col, item, access));
    case "rich-text": {
      requireGrant(access, "tables:read", receipt.tableId);
      check(source && Array.isArray(value));
      const existing = new Map<string, unknown>();
      for (const c of source.columns.filter(c => c.type === "rich-text"))
        for (const row of source.rows) {
          const contents: unknown = row[c.id];
          if (Array.isArray(contents))
            for (const item of contents)
              existing.set(contentRef(db, receipt.tableId, object(item).contentId as number), item);
        }
      return value.map(raw => {
        const ref = text(object(raw).contentRef);
        check(existing.has(ref), "正文句柄无效");
        return existing.get(ref);
      });
    }
    default:
      throw new Error("字段类型不支持写入");
  }
}

export function cellPatch(
  db: Db,
  access: TableAccess,
  receipt: PluginTableReceipt,
  table: DataTable | undefined,
  columns: Map<string, ColumnDef>,
  input: unknown
): Partial<RowData> {
  const patch: Record<string, unknown> = Object.create(null);
  for (const [key, value] of Object.entries(object(input))) {
    const fieldId = Object.hasOwn(receipt.fieldIds, key) ? receipt.fieldIds[key] : key;
    const col = columns.get(fieldId);
    check(
      col && col.id !== "id" && col.id !== "detailContentId" && !Object.hasOwn(patch, col.id),
      "未知或重复字段"
    );
    patch[col.id] = writeCell(db, access, receipt, table, key, col, value as JsonValue);
  }
  return patch;
}
