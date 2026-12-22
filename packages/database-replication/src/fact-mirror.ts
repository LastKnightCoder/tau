import type Database from "better-sqlite3";
import { isReplicaBytes, Buffer } from "./bytes";
import type { ReplicationProfile, ReplicationTable } from "@tau/db-schema/replication";
import type { ReplicaDriver, NativeScalar, CapturedRow } from "./driver";
import { quoteIdentifier } from "./catalog";
import type { ReplicaRowAddress } from "./codec-admissions";
import { bindValue } from "./physical";
import { createHash } from "./crypto";

// 历史重放会先清空基线再逐步还原。只在私有镜像上核对首尾，避免 session 常驻全部删除前像。
export function factMirrorDigest(db: Database.Database, profile: ReplicationProfile) {
  const hash = createHash("sha256");
  for (const table of profile.tables) {
    const columns = table.columns.map(({ name }) => {
      const column = quoteIdentifier(name);
      // 文本按原始字节核对，保留 SQLite 存储类型，避免 UTF-8 替换字符或数字转换掩盖差异。
      return `typeof(${column}),CASE typeof(${column}) WHEN 'text' THEN CAST(${column} AS BLOB) ELSE ${column} END`;
    });
    const order = table.primaryKey.map(quoteIdentifier).join(",");
    const rows = db
      .prepare(
        `SELECT ${columns.join(",")} FROM main.${quoteIdentifier(table.name)} ORDER BY ${order}`
      )
      .safeIntegers(true)
      .raw();
    hash.update("[");
    for (const row of rows.iterate() as Iterable<NativeScalar[]>) {
      for (let i = 0; i < row.length; i += 2) {
        const value = row[i + 1];
        hash.update(String(row[i]));
        if (isReplicaBytes(value)) hash.update(String(value.length) + ":").update(value);
        else hash.update(Object.is(value, -0) ? "-0;" : String(value) + ";");
      }
    }
    hash.update("]");
  }
  return hash.digest("hex");
}

/** 仅修改私有分叉的目录，隐藏非事实表和触发器，避免 DROP TABLE 遍历并释放整棵树。 */
export function forkFactMirror(
  source: ReplicaDriver,
  profile: ReplicationProfile,
  excluded: Iterable<ReplicaRowAddress>
): ReplicaDriver {
  if (!source.pages) throw new Error("REPLICA_PAGES_REQUIRED");
  const mirror = source.pages.fork();
  const db = mirror.db;
  try {
    const names = profile.tables.map(table => table.name);
    const allowed = names.map(() => "?").join(",");
    db.pragma("foreign_keys=OFF");
    db.pragma("secure_delete=OFF");
    db.pragma("writable_schema=ON");
    db.prepare(`DELETE FROM sqlite_schema WHERE type NOT IN ('table','index')
      OR (tbl_name<>'sqlite_sequence' AND tbl_name NOT IN (${allowed}))`).run(...names);
    db.pragma("writable_schema=RESET");
    if (
      db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type IN ('trigger','view') OR name='replica_state'"
        )
        .get()
    )
      throw new Error("REPLICA_FACT_SCOPE_INVALID");
    db.transaction(() => {
      const removals = new Map<string, Database.Statement>();
      for (const address of excluded) {
        const table = profile.tables.find(item => item.name === address.table);
        if (!table) throw new Error("本机范围地址缺少声明");
        let remove = removals.get(table.name);
        if (!remove) {
          remove = db.prepare(
            `DELETE FROM ${quoteIdentifier(table.name)} WHERE ${table.primaryKey.map(column => quoteIdentifier(column) + " IS ?").join(" AND ")}`
          );
          removals.set(table.name, remove);
        }
        if (Number(remove.run(...address.key.map(bindValue)).changes) !== 1)
          throw new Error("本机私有行地址已失效");
      }
      syncFactSequences(source, mirror, profile);
    })();
    db.pragma("foreign_keys=ON");
    return mirror;
  } catch (error) {
    mirror.close();
    throw error;
  }
}

/** 只缓存事实表；复制元数据和历史版本不进入每轮规划的 SQLite 快照。 */
export function createFactMirror(
  source: ReplicaDriver,
  profile: ReplicationProfile,
  filter?: (table: ReplicationTable) => ((values: readonly NativeScalar[]) => boolean) | undefined
): ReplicaDriver {
  // 使用宿主的私有临时库，避免主线程与规划线程各自常驻整份事实。
  const mirror = source.scratch();
  try {
    for (const table of profile.tables) mirror.db.exec(table.sql);
    // 外键可能依赖唯一索引，普通索引在装载后一次构建。
    const deferred: string[] = [];
    for (const table of profile.tables)
      for (const index of table.indexes) {
        if (/^CREATE\s+INDEX\s/i.test(index.sql)) deferred.push(index.sql);
        else mirror.db.exec(index.sql);
      }
    mirror.db.transaction(() => {
      mirror.db.pragma("defer_foreign_keys=ON");
      for (const table of profile.tables) {
        const local = filter?.(table);
        if (!local && source.copyFactTable && source.db.inTransaction) {
          source.copyFactTable(mirror.db, table.name);
          continue;
        }
        const columns = table.columns.map(column => quoteIdentifier(column.name)).join(",");
        const write = mirror.db.prepare(
          `INSERT INTO ${quoteIdentifier(table.name)}(${columns}) VALUES(${table.columns.map(() => "?").join(",")})`
        );
        const read = source.db
          .prepare(`SELECT ${columns} FROM ${quoteIdentifier(table.name)}`)
          .raw() as Database.Statement & { copyRowsTo?(write: Database.Statement): void };
        if (!local && read.copyRowsTo) {
          read.copyRowsTo(write);
          continue;
        }
        const rows = read.iterate() as Iterable<NativeScalar[]>;
        for (const values of rows) {
          if (local?.(values)) continue;
          write.run(...values.map(value => (isReplicaBytes(value) ? Buffer.from(value) : value)));
        }
      }
      for (const sql of deferred) mirror.db.exec(sql);
      syncFactSequences(source, mirror, profile);
    })();
    return mirror;
  } catch (error) {
    mirror.close();
    throw error;
  }
}

export function syncFactSequences(
  source: ReplicaDriver,
  mirror: ReplicaDriver,
  profile: ReplicationProfile
): void {
  if (!mirror.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='sqlite_sequence'").get()) return;
  const facts = new Set(profile.tables.flatMap(table => [table.name, table.allocator]));
  const sequences = source.db.prepare("SELECT name,seq FROM sqlite_sequence").all() as {
    name: string;
    seq: bigint;
  }[];
  const wanted = sequences.filter(sequence => facts.has(sequence.name));
  const current = mirror.db
    .prepare("SELECT name,seq FROM sqlite_sequence")
    .all() as typeof sequences;
  if (
    current.length === wanted.length &&
    current.every((row, i) => row.name === wanted[i]?.name && row.seq === wanted[i]?.seq)
  )
    return;
  mirror.db.exec("DELETE FROM sqlite_sequence");
  const insert = mirror.db.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES(?,?)");
  for (const sequence of wanted) insert.run(sequence.name, sequence.seq);
}

export function syncFactProjections(
  mirror: ReplicaDriver,
  profile: ReplicationProfile,
  changes: readonly CapturedRow[]
): void {
  const bind = (value: NativeScalar | undefined) => {
    if (value === undefined) throw new Error("投影观察更新缺少准确列值");
    return isReplicaBytes(value) ? Buffer.from(value) : value;
  };
  for (const row of changes) {
    const table = profile.tables.find(table => table.name === row.table);
    if (!table || row.operation !== "update") throw new Error("投影观察更新超出事实镜像范围");
    const columns = table.columns.flatMap((column, index) =>
      !row.primaryKey[index] && row.newValues[index] !== undefined ? [{ column, index }] : []
    );
    if (!columns.length) continue;
    const keys = table.primaryKey.map(column => {
      const index = table.columns.findIndex(item => item.name === column);
      return row.newValues[index] === undefined ? row.oldValues[index] : row.newValues[index];
    });
    if (keys.some(value => value === undefined)) throw new Error("投影观察更新缺少准确主键");
    const result = mirror.db
      .prepare(
        `UPDATE ${quoteIdentifier(table.name)} SET ${columns.map(({ column }) => `${quoteIdentifier(column.name)}=?`).join(",")} WHERE ${table.primaryKey.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`
      )
      .run(...columns.map(({ index }) => bind(row.newValues[index])), ...keys.map(bind));
    if (Number(result.changes) !== 1) throw new Error("投影观察更新未命中事实镜像原行");
  }
}
