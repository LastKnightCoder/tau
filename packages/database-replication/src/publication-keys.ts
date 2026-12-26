import type Database from "better-sqlite3";
import {
  referenceKey,
  replicationTable,
  type FieldValue,
  type ReplicationProfile,
  type ReplicationTable,
  type RowReference,
  type SqlValue,
} from "@tau/db-schema/replication";
import { canonicalSql, canonicalTableSql } from "@tau/db-schema/src/replication/schema-shape";
import { physicalStatement } from "./physical-statement";

export interface PublicationKeyRow {
  readonly ref: RowReference;
  readonly deleted: boolean;
  readonly fields: Readonly<Record<string, { readonly value: FieldValue }>>;
}

type ColumnValue = SqlValue | Extract<FieldValue, { kind: "reference" }>;
type ReadColumn = (row: PublicationKeyRow) => ColumnValue | undefined;
type Predicate = (row: PublicationKeyRow) => boolean | undefined;
type ReadKeys = (row: PublicationKeyRow, onUnknown?: () => void) => readonly string[];

const fold = (value: string) => value.replace(/[A-Z]/g, letter => letter.toLowerCase());
const textAffinity = (type: string) => !/INT/i.test(type) && /CHAR|CLOB|TEXT/i.test(type);

// 输入是捕获时经 SQLite 亲和性转换后的存储值。整数不能先转成 JS number。
function component(value: ColumnValue, collation: string): string | null | undefined {
  switch (value.kind) {
    case "null":
      return null;
    case "integer":
      return "n" + value.value;
    case "real":
      return "n" + (Number.isInteger(value.value) ? BigInt(value.value) : value.value);
    case "blob":
      return "b" + value.value;
    case "reference":
      return "r" + referenceKey(value.target);
    case "text":
      if (collation === "binary") return "t" + value.value;
      if (collation === "rtrim") return "t" + value.value.replace(/ +$/, "");
      if (collation === "nocase" && !value.value.includes("\0")) return "t" + fold(value.value);
      return undefined;
  }
}

function columnReader(
  profile: ReplicationProfile,
  table: ReplicationTable,
  column: string,
  columns: readonly string[],
  inputs: Set<string>
): ReadColumn {
  const field = table.fields.find(item => item.columns.includes(column));
  if (table.identity !== "natural" && column === table.primaryKey[0])
    return row => ({ kind: "reference", target: row.ref });
  inputs.add(field?.id ?? column);
  const reference = field?.reference;
  if (
    !field ||
    field.codec ||
    field.jsonReferences ||
    (reference?.discriminator && !columns.includes(reference.discriminator)) ||
    table.unorderedReferences?.some(
      pair => pair.includes(column) && !pair.every(name => columns.includes(name))
    )
  ) {
    return () => undefined;
  }
  const position = field.columns.indexOf(column);
  const allocated = (name: string) => {
    const target = replicationTable(profile, name);
    return target.identity !== "natural" && reference?.columns[position] === target.primaryKey[0];
  };
  return row => {
    const value = row.fields[field.id]?.value;
    if (!value) return;
    if (value.kind === "values") return value.values[position];
    // 只有分配的地址与逻辑身份一一对应。可变的非主键目标不能用行身份代替。
    if (allocated(value.target.table)) return value;
  };
}

// SQLite 内建大小写函数只转换 ASCII。扩展覆盖函数时不能再从文本本身证明等价。
function textExpression(
  db: Database.Database,
  table: ReplicationTable,
  name: string,
  tokens: readonly string[],
  read: (column: string) => ReadColumn
): ReadColumn | undefined {
  const operation = tokens[7];
  if (operation !== "lower" && operation !== "upper") return;
  const column = table.columns.find(item => fold(item.name) === tokens[9]);
  if (!column || !textAffinity(column.type)) return;
  const field = table.fields.find(
    item => item.columns.length === 1 && item.columns[0] === column.name
  );
  if (!field || field.reference || field.codec || field.jsonReferences) return;
  const expected = [
    "create",
    "unique",
    "index",
    fold(name),
    "on",
    fold(table.name),
    "(",
    operation,
    "(",
    fold(column.name),
    ")",
    ")",
  ];
  if (tokens.length !== expected.length || expected.some((token, i) => token !== tokens[i])) return;
  const builtin = physicalStatement(
    db,
    "SELECT count(*)=1 AND min(builtin)=1 FROM pragma_function_list WHERE name=? COLLATE NOCASE AND narg IN (1,-1)",
    "value"
  ).get(operation);
  if (!builtin) return;
  const get = read(column.name);
  return row => {
    const value = get(row);
    if (value?.kind === "null") return value;
    if (value?.kind !== "text") return;
    const text =
      operation === "lower"
        ? fold(value.value)
        : value.value.replace(/[a-z]/g, letter => letter.toUpperCase());
    return { kind: "text", value: text };
  };
}

// 只解释可证明的单列谓词，不在重放连接执行历史目录里的 SQL。
function predicate(
  tokens: readonly string[],
  table: ReplicationTable,
  read: (column: string) => ReadColumn,
  collation: (column: string) => string
): Predicate | undefined {
  const where = tokens.findIndex((token, index) => token === "where" && tokens[index - 1] === ")");
  if (where < 0) return;
  let terms = tokens.slice(where + 1);
  while (terms[0] === "(" && terms.at(-1) === ")") terms = terms.slice(1, -1);
  const column = table.columns.find(item => fold(item.name) === terms[0]);
  if (!column) return;
  const get = read(column.name);
  const operator = terms.slice(1).join(" ");
  if (operator === "is null" || operator === "is not null")
    return row => {
      const value = get(row);
      return value && (value.kind === "null") === (operator === "is null");
    };
  const literal = terms.at(-1) ?? "";
  const comparison = terms.slice(1, -1).join("");
  if (/^\d+$/.test(literal) && ["=", "==", ">", ">=", "<", "<="].includes(comparison)) {
    const expected = BigInt(literal);
    if (expected > 9223372036854775807n) return;
    return row => {
      const value = get(row);
      if (value?.kind === "null") return false;
      if (value?.kind !== "integer" && value?.kind !== "real") return;
      const actual = value.kind === "integer" ? BigInt(value.value) : value.value;
      switch (comparison) {
        case ">":
          return actual > expected;
        case ">=":
          return actual >= expected;
        case "<":
          return actual < expected;
        case "<=":
          return actual <= expected;
        default:
          return !(actual < expected || actual > expected);
      }
    };
  }
  if (comparison === "=" && literal.startsWith("'") && textAffinity(column.type)) {
    const coll = collation(column.name);
    const expected = component(
      { kind: "text", value: literal.slice(1, -1).replaceAll("''", "'") },
      coll
    );
    if (expected === undefined) return;
    return row => {
      const value = get(row);
      if (value?.kind === "reference") return;
      const actual = value && component(value, coll);
      return actual === undefined ? undefined : actual === expected;
    };
  }
}

interface IndexColumn {
  name: string | null;
  origin: string;
  partial: number | bigint;
  cid: number | bigint;
  column_name: string | null;
  coll: string | null;
}

function tableKeys(db: Database.Database, profile: ReplicationProfile, table: ReplicationTable) {
  const inputs = new Set<string>();
  const reader = (column: string, columns: readonly string[]) =>
    columnReader(profile, table, column, columns, inputs);
  const single = (column: string) => reader(column, [column]);
  const readers = (names: readonly string[]) => names.map(name => reader(name, names));
  const indexes = new Map<string, IndexColumn[]>();
  const rows = physicalStatement(
    db,
    `SELECT i.name,i.origin,i.partial,x.cid,x.name AS column_name,x.coll
     FROM pragma_table_info(?,'main') t LEFT JOIN pragma_index_list(?,'main') i ON i."unique"=1
     LEFT JOIN pragma_index_xinfo(i.name,'main') x ON x."key"=1
     WHERE t.cid=0 ORDER BY i.name,x.seqno`
  ).all(table.name, table.name) as IndexColumn[];
  let unknown = !rows.length;
  for (const row of rows) {
    if (row.name === null) continue;
    const group = indexes.get(row.name) ?? [];
    group.push(row);
    indexes.set(row.name, group);
  }
  const definitions = new Map<string, readonly string[]>();
  for (const index of table.indexes) {
    const tokens = canonicalSql(index.sql, [
      table.name,
      index.name,
      ...table.columns.map(column => column.name),
    ]);
    if (tokens[1] !== "unique") continue;
    // 旧布局隔离副本可能只保留了外键依赖的索引。
    if (!indexes.has(index.name)) unknown = true;
    definitions.set(index.name, tokens);
  }
  let declarations: readonly (readonly string[])[];
  const collation = (column: string) => {
    if (!/\bcollate\b/i.test(table.sql)) return "binary";
    declarations ??= (
      canonicalTableSql(table.sql, table.columns, []) as {
        declarations: readonly (readonly string[])[];
      }
    ).declarations;
    const definition = declarations.find(item => item[0] === fold(column));
    if (!definition) return "";
    const position = definition.indexOf("collate");
    if (position < 0) return "binary";
    let depth = 0;
    for (const token of definition.slice(0, position)) {
      if (token === "(") depth++;
      if (token === ")") depth--;
    }
    if (depth) return "";
    return definition.lastIndexOf("collate") === position ? definition[position + 1] : "";
  };
  const rules: ((row: PublicationKeyRow) => string | null | undefined)[] = [];
  const add = (
    id: readonly string[],
    columns: readonly ReadColumn[],
    collations: readonly string[],
    when?: Predicate
  ) => {
    rules.push(row => {
      const included = when ? when(row) : true;
      if (included === false) return null;
      const parts = columns.map((read, index) => {
        const value = read(row);
        return value && component(value, collations[index]);
      });
      if (parts.includes(null)) return null;
      if (included === undefined || parts.includes(undefined)) return;
      return JSON.stringify([table.name, id, parts]);
    });
  };
  indexesLoop: for (const [name, group] of indexes) {
    const { origin, partial } = group[0];
    if (origin === "pk" && table.identity !== "natural") continue;
    const tokens = definitions.get(name) ?? [];
    if (
      group.length === 1 &&
      Number(group[0].cid) === -2 &&
      !partial &&
      group[0].coll === "BINARY"
    ) {
      const read = textExpression(db, table, name, tokens, single);
      if (read) add(["index", name], [read], ["binary"]);
      else unknown = true;
      continue;
    }
    const names: string[] = [],
      collations: string[] = [];
    for (const column of group) {
      if (!column.column_name || !column.coll) {
        unknown = true;
        continue indexesLoop;
      }
      names.push(column.column_name);
      collations.push(fold(column.coll));
    }
    const when = partial ? predicate(tokens, table, single, collation) : undefined;
    if (partial && !when) {
      unknown = true;
      continue;
    }
    // 自动索引编号取决于建表声明顺序，不能跨端充当约束身份。
    add(
      origin === "c" ? ["index", name] : [origin, ...names, ...collations],
      readers(names),
      collations,
      when
    );
  }
  for (const names of table.unique ?? [])
    add(["unique", ...names], readers(names), names.map(collation));
  if (table.slotKey)
    add(["slot", table.slotKey], [single(table.slotKey)], [collation(table.slotKey)]);
  const read: ReadKeys = (row, onUnknown) => {
    const keys: string[] = [];
    let uncertain = unknown;
    for (const rule of rules) {
      const key = rule(row);
      if (key === undefined) uncertain = true;
      else if (key !== null) keys.push(key);
    }
    if (uncertain) onUnknown?.();
    return keys;
  };
  return {
    read,
    reads: (field: string) => unknown || inputs.has(field),
  };
}

/** 只在同一份已核验的规则和 SQLite 快照中复用，未能判定时由调用方保留约束范围。 */
export function publicationKeys(db: Database.Database, profile: ReplicationProfile) {
  const readers = new Map<string, ReturnType<typeof tableKeys>>();
  const lookup = (name: string) => {
    let reader = readers.get(name);
    if (!reader) {
      reader = tableKeys(db, profile, replicationTable(profile, name));
      readers.set(name, reader);
    }
    return reader;
  };
  const read: ReadKeys = (row, onUnknown) =>
    row.deleted ? [] : lookup(row.ref.table).read(row, onUnknown);
  return Object.assign(read, {
    reads: (table: ReplicationTable, field: string) => lookup(table.name).reads(field),
  });
}
