import type Database from "better-sqlite3";
import {
  checkId,
  coordinate,
  decodeInk,
  decodeMask,
  decodeTransform,
  validRevision,
} from "@tau/db-schema/pdf-ink";
import {
  nativeValue,
  type ReplicaEvent,
  type ReplicationProfile,
} from "@tau/db-schema/replication";
import { quoteIdentifier } from "../catalog";
import type { CapturedRow, NativeScalar } from "../driver";

function positiveInteger(value: NativeScalar, lower: number) {
  return (
    (typeof value === "bigint" || typeof value === "number") &&
    Number.isSafeInteger(Number(value)) &&
    Number(value) >= lower
  );
}

function validateField(name: string, value: NativeScalar) {
  switch (name) {
    case "stroke_id":
    case "placement":
    case "erasure_id":
      if (typeof value !== "string") return false;
      checkId(value);
      return true;
    case "source_hash":
      return typeof value === "string" && validRevision(value);
    case "pdf_id":
      return positiveInteger(value, 1);
    case "page_num":
    case "create_time":
      return positiveInteger(value, 0);
    case "dx":
    case "dy":
      return (typeof value === "number" || typeof value === "bigint") && coordinate(Number(value));
    case "ink":
      if (typeof value !== "string") return false;
      decodeInk(value);
      return true;
    case "transform":
      if (value === null) return true;
      if (typeof value !== "string") return false;
      decodeTransform(value);
      return true;
    case "mask":
      if (value === null) return true;
      if (typeof value !== "string") return false;
      decodeMask(value);
      return true;
    default:
      return true;
  }
}

/** 声明已核对完整原子组和稳定引用。这里只核对笔迹自己的普通字段。 */
export function validateIncomingPdfInk(event: ReplicaEvent) {
  try {
    for (const mutation of event.mutations) {
      const { table } = mutation.row;
      if (
        mutation.kind === "delete" ||
        (table !== "pdf_ink_strokes" && table !== "pdf_ink_erasures")
      )
        continue;
      for (const [name, field] of Object.entries(mutation.fields)) {
        if (field.kind === "reference") continue;
        if (field.values.length !== 1 || !validateField(name, nativeValue(field.values[0]))) {
          throw new Error();
        }
      }
    }
  } catch {
    throw new Error("PDF_INK_INVALID");
  }
}

/** 校验和安装共用事务。增量只检查改写的列，位移不重新解码原笔。 */
export function pdfInkValidator(database: Database.Database, profile: ReplicationProfile) {
  const tables = profile.tables.filter(
    t => t.name === "pdf_ink_strokes" || t.name === "pdf_ink_erasures"
  );
  if (!tables.length) return;
  const checks = new Map(
    tables.map(table => {
      const check = (values: CapturedRow["newValues"], partial: boolean) => {
        try {
          for (let i = 0; i < table.columns.length; i++) {
            const value = values[i];
            if (partial && value === undefined) continue;
            if (value === undefined || !validateField(table.columns[i].name, value))
              throw new Error();
          }
        } catch {
          // JSON 解析异常可能含私人笔迹片段，不能写入同步诊断。
          throw new Error("PDF_INK_INVALID");
        }
      };
      return [table.name, check] as const;
    })
  );
  return (changes?: readonly CapturedRow[]) => {
    if (changes) {
      for (const row of changes)
        if (row.operation !== "delete")
          checks.get(row.table)?.(row.newValues, row.operation === "update");
      return;
    }
    for (const table of tables) {
      const columns = table.columns.map(col => quoteIdentifier(col.name)).join(",");
      const read = database.prepare(`SELECT ${columns} FROM ${quoteIdentifier(table.name)}`).raw();
      const check = checks.get(table.name);
      if (!check) throw new Error("PDF_INK_INVALID");
      for (const row of read.iterate()) check(row as NativeScalar[], false);
    }
  };
}
