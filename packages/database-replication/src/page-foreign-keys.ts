import type Database from "better-sqlite3";
import type { ReplicationProfile, ReplicationTable } from "@tau/db-schema/replication";
import { quoteIdentifier as quote } from "./catalog";
import type { ReplicaRowAddress } from "./codec-admissions";
import { physicalStatement } from "./physical-statement";
import { bindValue } from "./physical";

// 复合外键任意一列为 NULL 即不要求父行。比较时由父列提供亲和性和排序规则。
function rowChecks(table: ReplicationTable, profile: ReplicationProfile, incremental = false) {
  const checks: string[] = [];
  for (const key of table.foreignKeys) {
    const target = profile.tables.find(item => item.name === key.targetTable);
    if (!target || !key.columns.length || key.columns.length !== key.targetColumns.length) return;
    const absent: string[] = [];
    const match: string[] = [];
    for (const [index, name] of key.targetColumns.entries()) {
      const column = target.columns.find(item => item.name === name);
      const type = column?.type.toLowerCase();
      if (!column || !key.columns[index]) return;
      if (
        !incremental &&
        !(type === "integer" && target.primaryKey.length === 1 && column.primaryKey)
      )
        return;
      const child = "c." + quote(key.columns[index]);
      const parent = "p." + quote(name);
      absent.push(child + " IS NULL");
      match.push(parent + "=+" + child);
      if (!incremental) match.push(`typeof(${child})='integer' AND typeof(${parent})='integer'`);
    }
    checks.push(`(${absent.join(" OR ")} OR EXISTS (
      SELECT 1 FROM ${quote(target.name)} AS p WHERE ${match.join(" AND ")}))`);
  }
  return `SELECT ${checks.join(" AND ")} FROM ${quote(table.name)} AS c`;
}

export function* checkPageForeignKeys(db: Database.Database, profile: ReplicationProfile) {
  let count = 0;
  for (const table of profile.tables) {
    if (!table.foreignKeys.length) continue;
    const sql = rowChecks(table, profile);
    let native = !sql;
    if (sql) {
      for (const valid of db.prepare(sql).pluck().iterate()) {
        if (valid !== 1n) {
          native = true;
          break;
        }
        if (++count % 16 === 0) yield 0;
      }
    }
    if (native && (db.pragma(`foreign_key_check(${quote(table.name)})`) as unknown[]).length)
      throw new Error("事实镜像外键核验失败");
  }
}

function checkReferencedColumn(
  db: Database.Database,
  target: ReplicationTable,
  name: string,
  changes: readonly ReplicaRowAddress[]
): (() => boolean) | undefined {
  if (!target.primaryKey.length) return;
  const column = target.columns.find(item => item.name === name);
  const type = column?.type.toUpperCase();
  if (type !== "TEXT" && type !== "INTEGER") return;
  const checks: (() => boolean)[] = [];
  const read = physicalStatement(
    db,
    `SELECT typeof(${quote(name)}) || ':' || hex(${quote(name)}) FROM ${quote(target.name)} WHERE ${target.primaryKey.map(pk => quote(pk) + " IS ?").join(" AND ")}`,
    "value"
  );
  for (const address of changes) {
    if (address.table !== target.name) continue;
    const values = address.key.map(bindValue);
    const before = read.get(...values);
    if (typeof before !== "string" || !before.startsWith(type.toLowerCase() + ":")) return;
    checks.push(() => read.get(...values) === before);
  }
  return () => checks.every(check => check());
}

/** 对同一主键逐列比对整组目标值。新行也会改变依赖方观测到的存在性。 */
export function preparePageReferenceTargets(
  db: Database.Database,
  profile: ReplicationProfile,
  changes: readonly ReplicaRowAddress[],
  targets: ReadonlyMap<string, ReadonlySet<string> | undefined>
) {
  const proofs = new Map<string, () => boolean>();
  for (const name of new Set(changes.map(change => change.table))) {
    const columns = targets.get(name);
    const table = profile.tables.find(item => item.name === name);
    if (!columns?.size || !table || !table.primaryKey.length) continue;
    const checks = [...new Set([...table.primaryKey, ...columns])].map(column =>
      checkReferencedColumn(db, table, column, changes)
    );
    if (checks.every(check => check !== undefined))
      proofs.set(name, () => checks.every(check => check()));
  }
  return () => {
    const preserved = new Map<string, ReadonlySet<string>>();
    for (const [name, check] of proofs) if (check()) preserved.set(name, targets.get(name)!);
    return preserved;
  };
}

/** 在候选写入前固定被引用键。父键消失或变化时不能仅凭改动子行证明约束。 */
export function preparePageForeignKeys(
  db: Database.Database,
  profile: ReplicationProfile,
  changes: readonly ReplicaRowAddress[]
): (() => boolean) | undefined {
  if (!changes.length) return () => true;
  const changed = new Set(changes.map(address => address.table));
  const references = new Map<
    string,
    {
      target: ReplicationTable;
      names: readonly string[];
      children: { table: ReplicationTable; columns: readonly string[] }[];
    }
  >();
  const checks: (() => boolean)[] = [];
  for (const table of profile.tables) {
    if (!table.foreignKeys.length) continue;
    for (const key of table.foreignKeys) {
      if (!changed.has(key.targetTable)) continue;
      const target = profile.tables.find(item => item.name === key.targetTable);
      const names = key.targetColumns;
      if (!target?.primaryKey.length || !names.length || names.length !== key.columns.length)
        return;
      const id = JSON.stringify([target.name, names]);
      const reference = references.get(id) ?? { target, names, children: [] };
      reference.children.push({ table, columns: key.columns });
      references.set(id, reference);
    }
    if (!changed.has(table.name)) continue;
    const sql = rowChecks(table, profile, true);
    if (!sql) return;
    const check = physicalStatement(
      db,
      `${sql} WHERE ${table.primaryKey.map(column => "c." + quote(column) + " IS ?").join(" AND ")}`,
      "value"
    );
    for (const address of changes) {
      if (address.table !== table.name) continue;
      checks.push(() => {
        const valid = check.get(...address.key.map(bindValue));
        return valid === undefined || valid === 1n;
      });
    }
  }
  for (const { target, names, children } of references.values()) {
    const types = names.map(name =>
      target.columns.find(column => column.name === name)?.type.toLowerCase()
    );
    if (types.some(type => type !== "integer" && type !== "text")) return;
    const exact =
      !/\bCOLLATE\b/i.test(target.sql) &&
      children.every(
        ({ table, columns }) =>
          !/\bCOLLATE\b/i.test(table.sql) &&
          columns.every(
            (name, i) =>
              table.columns.find(column => column.name === name)?.type.toLowerCase() === types[i]
          )
      );
    // 旧键可能是非主键，文本以原字节往返，避免 JS 字符串转换改变键。
    const read = physicalStatement(
      db,
      `SELECT ${names.map(name => `typeof(${quote(name)}),CAST(${quote(name)} AS BLOB)`).join(",")}
      FROM ${quote(target.name)} WHERE ${target.primaryKey.map(pk => quote(pk) + " IS ?").join(" AND ")}`,
      "array"
    );
    const lookup = (table: ReplicationTable, columns: readonly string[]) =>
      physicalStatement(
        db,
        `SELECT 1 FROM ${quote(table.name)} WHERE ${columns.map((column, i) => `${quote(column)}=CAST(? AS ${types[i]})`).join(" AND ")} LIMIT 1`
      );
    const exists = lookup(target, names);
    let reverse: Database.Statement[] | undefined;
    for (const address of changes) {
      if (address.table !== target.name) continue;
      const before = read.get(...address.key.map(bindValue)) as unknown[] | undefined;
      if (!before || types.some((_, i) => before[2 * i] === "null")) continue;
      if (types.some((type, i) => before[2 * i] !== type)) return;
      const values = types.map((_, i) => before[2 * i + 1] as Uint8Array);
      checks.push(() => {
        if (exists.get(...values)) return true;
        if (!exact) return false;
        reverse ??= children.map(({ table, columns }) => lookup(table, columns));
        return !reverse.some(check => check.get(...values));
      });
    }
  }
  return () => checks.every(check => check());
}
