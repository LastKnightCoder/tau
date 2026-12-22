import type Database from "better-sqlite3";
import { physicalStatement } from "./physical-statement";
import {
  nativeValue,
  type ReplicationProfile,
  type ReplicationTable,
  type SqlValue,
} from "@tau/db-schema/replication";
import { quoteIdentifier } from "./catalog";

export type ConstraintRows = ReadonlyMap<string, readonly (readonly SqlValue[])[]>;

export function hasReplicaDuplicate(
  db: Database.Database,
  table: ReplicationTable,
  columns: readonly string[],
  selected?: readonly (readonly SqlValue[])[]
): boolean {
  const name = quoteIdentifier(table.name);
  const names = columns.map(quoteIdentifier);
  if (!selected)
    return !!db
      .prepare(
        `SELECT 1 FROM ${name} WHERE ${names.map(name => `${name} IS NOT NULL`).join(" AND ")} GROUP BY ${names.join(",")} HAVING count(*)>1 LIMIT 1`
      )
      .get();
  const match = names.map(column => `peer.${column}=item.${column}`).join(" AND ");
  const where = table.primaryKey
    .map(column => `item.${quoteIdentifier(column)} IS ?`)
    .join(" AND ");
  // 已验证的原库中只有新键可能冲突，第二个匹配项即足以拒绝。
  const read = physicalStatement(
    db,
    `SELECT 1 FROM ${name} AS item WHERE ${where} AND EXISTS (
      SELECT 1 FROM ${name} AS peer WHERE ${match} LIMIT 1 OFFSET 1)`
  );
  return selected.some(key => read.get(...key.map(nativeValue)));
}

/** 在事务最终状态核验逻辑唯一性，不要求改写含未决旧材料的物理表。 */
export function validateReplicaUniqueKeys(
  db: Database.Database,
  profile: ReplicationProfile,
  tables?: ReadonlySet<string>,
  changedRows?: ConstraintRows
): void {
  for (const table of profile.tables) {
    if (tables && !tables.has(table.name)) continue;
    for (const columns of table.unique ?? []) {
      if (hasReplicaDuplicate(db, table, columns, changedRows?.get(table.name)))
        throw Object.assign(new Error(`复制唯一约束失败: ${table.name}(${columns.join(",")})`), {
          code: "declared-unique-constraint",
          table: table.name,
        });
    }
  }
}
