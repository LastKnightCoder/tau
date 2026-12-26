import type Database from "better-sqlite3";
import {
  compileReplicationProfile,
  type ColumnDefinition,
  type ReplicationProfile,
  type TableDefinition,
  type TablePolicy,
} from "@tau/db-schema/replication";
import { createHash } from "./crypto";
export const quoteIdentifier = (value: string) => `"${value.replaceAll('"', '""')}"`;

const compiled = new WeakMap<object, { input: string; profile: ReplicationProfile }>();

// 捕获逆放前后与接收端都重读完整目录，只有编译器实际输入逐字相同时复用结果。
export async function databaseProfile(
  db: Database.Database,
  policies: Readonly<Record<string, TablePolicy>>,
  session?: object,
  witness?: (bytes: Uint8Array) => void
) {
  const catalog = readReplicationCatalog(db);
  const input = session ? JSON.stringify({ version: 1, catalog, policies }) : undefined;
  if (session && input && !witness) {
    const known = compiled.get(session);
    if (known?.input === input) return structuredClone(known.profile);
  }
  const profile = await compileReplicationProfile(catalog, policies, async bytes => {
    witness?.(bytes);
    return createHash("sha256").update(bytes).digest("hex");
  });
  if (
    session &&
    input &&
    input.length <= 2 * 1024 * 1024 &&
    JSON.stringify(profile.definition) === input
  )
    compiled.set(session, { input, profile: structuredClone(profile) });
  return profile;
}

// 只绑定到已经逆放的私有副本。旧触发器和索引只参与规则编译，不执行留底里的 SQL。
const projected = new WeakMap<Database.Database, { cookie: unknown; tables: TableDefinition[] }>();

export function bindCaptureCatalog(db: Database.Database, tables: TableDefinition[]) {
  projected.set(db, { cookie: db.pragma("schema_version", { simple: true }), tables });
}

export function readReplicationCatalog(db: Database.Database): TableDefinition[] {
  const saved = projected.get(db);
  if (saved) {
    if (saved.cookie !== db.pragma("schema_version", { simple: true }))
      throw new Error("REPLICA_UPGRADE_STALE");
    return structuredClone(saved.tables);
  }
  return resolveReplicationCatalog(readReplicationCatalogTables(db));
}

export function readReplicationCatalogTables(db: Database.Database): ReplicationCatalogTable[] {
  const tables = db
    .prepare(
      "SELECT name,sql FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    )
    .all() as { name: string; sql: string }[];
  // 一次读取索引与触发器，避免按表反复扫描整个 sqlite_schema。
  const objects = db
    .prepare<[], { type: "index" | "trigger"; owner: string; name: string; sql: string }>(
      "SELECT type,tbl_name AS owner,name,sql FROM sqlite_schema WHERE type IN ('index','trigger') AND sql IS NOT NULL ORDER BY tbl_name,name"
    )
    .all();
  const byTable = new Map<string, Pick<ReplicationCatalogTable, "indexes" | "triggers">>();
  for (const { type, owner, name, sql } of objects) {
    let group = byTable.get(owner);
    if (!group) {
      group = { indexes: [], triggers: [] };
      byTable.set(owner, group);
    }
    (type === "index" ? group.indexes : group.triggers).push({ name, sql });
  }
  const columns = db.prepare(
    'SELECT name,type,"notnull",pk,dflt_value FROM pragma_table_info(?) ORDER BY cid'
  );
  const indexOrigins = db.prepare("SELECT origin FROM pragma_index_list(?)");
  const foreign = db.prepare('SELECT id,seq,"table","from","to" FROM pragma_foreign_key_list(?)');
  return tables.map(table => ({
    ...table,
    columns: columns.safeIntegers(false).all(table.name),
    indexOrigins: indexOrigins.all(table.name),
    foreign: foreign.safeIntegers(false).all(table.name),
    ...(byTable.get(table.name) ?? { indexes: [], triggers: [] }),
  })) as ReplicationCatalogTable[];
}

/** 原生宿主只读取SQL元数据，列与隐式外键的解释由共同逻辑完成。 */
export interface ReplicationCatalogTable {
  readonly name: string;
  readonly sql: string;
  readonly columns: readonly {
    name: string;
    type: string;
    notnull: bigint | number;
    pk: bigint | number;
    dflt_value: string | null;
  }[];
  readonly indexOrigins: readonly { origin: string }[];
  readonly foreign: readonly {
    id: bigint | number;
    seq: bigint | number;
    table: string;
    from: string;
    to: string | null;
  }[];
  readonly indexes: { name: string; sql: string }[];
  readonly triggers: { name: string; sql: string }[];
}

export function resolveReplicationCatalog(
  tables: readonly ReplicationCatalogTable[]
): TableDefinition[] {
  const columns = new Map(
    tables.map(table => {
      const raw = table.columns;
      const primary = raw.filter(column => Number(column.pk) > 0);
      const indexes = table.indexOrigins;
      const rowidKey =
        primary.length === 1 &&
        primary[0]?.type.trim().toUpperCase() === "INTEGER" &&
        !indexes.some(index => index.origin === "pk") &&
        !/\bWITHOUT\s+ROWID\b/i.test(table.sql)
          ? primary[0]?.name
          : undefined;
      return [
        table.name,
        raw.map(
          column =>
            ({
              name: column.name,
              type: column.type,
              notNull: Number(column.notnull) !== 0 || column.name === rowidKey,
              primaryKey: Number(column.pk),
              defaultValue: column.dflt_value,
            }) satisfies ColumnDefinition
        ),
      ] as const;
    })
  );
  return tables.map(table => {
    const own = columns.get(table.name);
    if (!own) throw new Error(`同步 schema 列缺失: ${table.name}`);
    const foreign = table.foreign;
    const ids = [...new Set(foreign.map(row => String(row.id)))].sort();
    const foreignKeys = ids.map(id => {
      const rows = foreign
        .filter(row => String(row.id) === id)
        .sort((a, b) => Number(a.seq) - Number(b.seq));
      const target = rows[0]?.table;
      if (!target) throw new Error("同步外键目标缺失");
      const targetPrimary = (columns.get(target) ?? [])
        .filter(column => column.primaryKey)
        .sort((a, b) => a.primaryKey - b.primaryKey);
      return {
        columns: rows.map(row => row.from),
        targetTable: target,
        targetColumns: rows.map((row, index) => row.to ?? targetPrimary[index]?.name ?? ""),
      };
    });
    return {
      name: table.name,
      sql: table.sql,
      columns: own,
      foreignKeys,
      indexes: table.indexes,
      triggers: table.triggers,
    };
  });
}
