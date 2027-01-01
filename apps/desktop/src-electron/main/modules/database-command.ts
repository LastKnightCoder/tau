import type Database from "better-sqlite3";
import { readDatabaseTables } from "./database-replication/driver";
import type { DatabaseReadResponse } from "../../../shared/database-reads";
import type { DatabaseConnection } from "@/types/database-connection";
import {
  replicaDatabasePhysicalConnection,
  replicaDatabaseBatch,
  prepareReplicaWrite,
  withReplicaCommand,
} from "./database-replication/managed";

const snapshotHandlers = new WeakSet<object>();

/** 多条只读查询共享已提交快照，不触发复制写入前的合并。 */
export function snapshotQueryCommand<A extends unknown[], R>(handler: (...args: A) => R) {
  snapshotHandlers.add(handler);
  return handler;
}

const singleQueryHandlers = new WeakSet<object>();

/** 单条 SELECT 自带一致快照，保留读取跟踪，避免进入复制写事务。 */
export function singleQueryCommand<A extends unknown[], R>(handler: (...args: A) => R) {
  singleQueryHandlers.add(handler);
  return handler;
}

const asynchronousHandlers = new WeakSet<object>();
const asyncReadOnlyHandlers = new WeakSet<object>();

/** 异步编排自行在最终写入处开启同步事务，不能跨 IPC 或网络等待持有事务。 */
export function asynchronousDatabaseCommand<A extends unknown[], R>(
  handler: (...args: A) => Promise<R>,
  options?: { readOnly: boolean }
): (...args: A) => Promise<R> {
  asynchronousHandlers.add(handler);
  // 只读取主库的外部操作需立即登记取消句柄，不等待写前合并。
  if (options?.readOnly) asyncReadOnlyHandlers.add(handler);
  return handler;
}

/** 仅注册可在回滚事务中试写的命令。外部通知必须在最终提交后执行。 */
export function batchDatabaseCommand<A, R>(
  size: (input: A) => number,
  write: (db: Database.Database, input: A, now: number, preview?: boolean) => R,
  committed?: (db: Database.Database, result: R) => void
) {
  return asynchronousDatabaseCommand(async (db: Database.Database, input: A) => {
    const now = Date.now();
    const result = await replicaDatabaseBatch(db, size(input), preview =>
      write(db, input, now, preview)
    );
    committed?.(db, result);
    return result;
  });
}

export function runDatabaseCommand<T>(
  db: Database.Database,
  handler: object,
  check: () => void,
  run: () => T
) {
  return asynchronousHandlers.has(handler) ? withReplicaCommand(db, check, run) : run();
}

export function prepareDatabaseCommand(database: Database.Database, handler: object) {
  if (
    !singleQueryHandlers.has(handler) &&
    !snapshotHandlers.has(handler) &&
    !asyncReadOnlyHandlers.has(handler)
  )
    return prepareReplicaWrite(database);
}

export function executeDatabaseCommand<A extends unknown[], R>(
  database: Database.Database,
  handler: (...args: A) => R,
  ...args: A
): R {
  if (asynchronousHandlers.has(handler) || singleQueryHandlers.has(handler))
    return handler(...args);
  if (snapshotHandlers.has(handler)) {
    const connection = replicaDatabasePhysicalConnection(database);
    return connection.transaction(() => handler(...args)).deferred();
  }
  return database.transaction(() => handler(...args))();
}

function executeTrackedDatabaseCommand<A extends unknown[], R>(
  database: Database.Database,
  handler: (...args: A) => R,
  ...args: A
): { value: R; tables: readonly string[] | null } {
  if (asynchronousHandlers.has(handler)) return { value: handler(...args), tables: null };
  return readDatabaseTables(database, () => executeDatabaseCommand(database, handler, ...args));
}

export async function executeDatabaseCommandWithReads<A extends unknown[], R>(
  database: Database.Database,
  connection: DatabaseConnection,
  handler: (...args: A) => R,
  ...args: A
): Promise<DatabaseReadResponse<Awaited<R>>> {
  const tracked = executeTrackedDatabaseCommand(database, handler, ...args);
  return {
    databaseReadTracking: 1,
    receipt: { ...connection, tables: tracked.tables },
    value: await tracked.value,
  };
}
