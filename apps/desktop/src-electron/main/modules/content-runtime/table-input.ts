import { setImmediate } from "node:timers/promises";
import type Database from "better-sqlite3";
import {
  mapTableResources,
  storedFieldModels,
  type ColumnDef,
  type RowData,
} from "@tau/database/model";
import databaseModule from "../database";
import { hasReplicaResources } from "./resource-input-guard";
import { prepareReplicaFileForDatabase } from "./file-source-input";
import { canKeepTableResource } from "@tau/collaboration";
import { RecoveryRowStore } from "@tau/database-replication/recovery-rows";

export async function prepareReplicaTableResources(
  db: Database.Database,
  columns: ColumnDef[],
  rows: RowData[],
  options: { force?: boolean; check?: () => void } = {}
): Promise<RowData[]> {
  if (!options.force && !hasReplicaResources(db)) return rows;
  if (db.inTransaction) throw new Error("表格资源准备不能持有业务写锁");
  const name = [...databaseModule.databases].find(([, connection]) => connection === db)?.[0];
  if (!name) throw new Error("表格资源所属资料库未连接");
  const context = databaseModule.replicaResourceContext(name);
  const check = () => {
    options.check?.();
    const current = databaseModule.replicaResourceContext(name);
    if (
      !db.open ||
      databaseModule.getDatabase(name) !== db ||
      current.locationId !== context.locationId ||
      current.directory !== context.directory
    )
      throw new Error("表格资源准备期间资料库已变化，原行保留");
  };
  check();
  const result = await mapTableResources(
    columns,
    rows,
    storedFieldModels,
    (reference, field, local) => {
      if (canKeepTableResource(reference, field, local)) return Promise.resolve(reference);
      return prepareReplicaFileForDatabase(db, reference, check);
    }
  );
  check();
  return result;
}

export async function prepareLegacyTableResources(
  db: Database.Database,
  source: string,
  check: () => void
) {
  const archive = new RecoveryRowStore(db, source, new Set(["data_tables"]));
  const next = db
    .prepare<[bigint | null, bigint | null], { id: bigint; columns: string; rows: string }>(
      "SELECT id,columns,rows FROM data_tables WHERE (? IS NULL OR id>?) ORDER BY id LIMIT 1"
    )
    .safeIntegers(true);
  let after: bigint | null = null;
  while (true) {
    await setImmediate();
    check();
    const record = next.get(after, after);
    if (!record) return;
    after = record.id;
    const rows = await prepareReplicaTableResources(
      db,
      JSON.parse(record.columns),
      JSON.parse(record.rows),
      { force: true, check }
    );
    const saved = JSON.stringify(rows);
    const original = JSON.stringify(JSON.parse(record.rows));
    if (saved === original) continue;
    db.transaction(() => {
      check();
      const current = db
        .prepare("SELECT columns,rows FROM data_tables WHERE id=?")
        .get(record.id) as typeof record | undefined;
      if (current?.columns !== record.columns || current.rows !== record.rows)
        throw new Error("旧表格准备期间已修改，原行保留");
      // 资源准备先于正文核验，不能在这里吞掉重复键或舍入其他单元格。
      if (
        !db
          .prepare("SELECT 1 FROM data_tables WHERE id=? AND json(rows)=? AND json(columns)=?")
          .get(record.id, original, JSON.stringify(JSON.parse(record.columns)))
      )
        throw new Error("旧表格 JSON 无法无损改写，原行保留");
      archive.capture(
        { table: "data_tables", key: [record.id] },
        "legacy-table-resources",
        `data_tables:${record.id}`
      );
      db.prepare("UPDATE data_tables SET rows=? WHERE id=?").run(saved, record.id);
    })();
  }
}

export function tableInputFence(db: Database.Database, id: number) {
  const original = db
    .prepare("SELECT columns,rows,create_time FROM data_tables WHERE id=?")
    .get(id);
  return () => {
    const current = db
      .prepare("SELECT columns,rows,create_time FROM data_tables WHERE id=?")
      .get(id);
    if (JSON.stringify(current) !== JSON.stringify(original))
      throw new Error("表格资源准备期间已修改，请重试");
  };
}
