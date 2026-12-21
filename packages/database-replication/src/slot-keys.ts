import type Database from "better-sqlite3";
import { physicalStatement } from "./physical-statement";
import { nativeValue, type ReplicationProfile } from "@tau/db-schema/replication";
import { hasReplicaDuplicate, type ConstraintRows } from "./unique-keys";
import { quoteIdentifier } from "./catalog";

export function validateReplicaSlotKeys(
  db: Database.Database,
  profile: ReplicationProfile,
  tables?: ReadonlySet<string>,
  changedRows?: ConstraintRows
): void {
  for (const table of profile.tables) {
    if (tables && !tables.has(table.name)) continue;
    if (!table.slotKey) continue;
    const name = quoteIdentifier(table.name),
      column = quoteIdentifier(table.slotKey);
    const selected = changedRows?.get(table.name);
    const where = selected
      ? " AND " + table.primaryKey.map(key => `${quoteIdentifier(key)} IS ?`).join(" AND ")
      : "";
    const invalid = physicalStatement(
      db,
      `SELECT 1 FROM ${name} WHERE ${column} IS NOT NULL AND (typeof(${column})<>'text' OR length(${column})=0)${where} LIMIT 1`
    );
    if (selected ? selected.some(key => invalid.get(...key.map(nativeValue))) : invalid.get())
      throw new Error(`复制逻辑槽位无效: ${table.name}`);
    if (hasReplicaDuplicate(db, table, [table.slotKey], selected))
      throw Object.assign(new Error(`复制逻辑槽位重复，原资料保留: ${table.name}`), {
        code: "declared-unique-constraint",
        table: table.name,
      });
  }
}
