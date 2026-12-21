import { statSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import { nativeCommand } from "../modules/database-replication/native-connection";

const { file, dev, ino, pending, limit } = workerData as {
  file: string;
  dev: bigint;
  ino: bigint;
  pending: Int32Array;
  limit: number;
};

function current() {
  const stat = statSync(file, { bigint: true });
  return stat.dev === dev && stat.ino === ino && Atomics.load(pending, 0) !== -1;
}

function checkpoint() {
  // 每次检查结束即释放文件句柄，关库或替换资料库时不持有旧连接。
  if (!current()) return;
  const db = new Database(file, { fileMustExist: true, timeout: 0 });
  try {
    if (!current() || nativeCommand(db, "sameFile") !== true) return;
    if (db.pragma("journal_mode", { simple: true }) !== "wal") return;
    const [state] = db.pragma("main.wal_checkpoint(NOOP)") as {
      busy: number;
      log: number;
      checkpointed: number;
    }[];
    // 为后续连续保存留出余量。被读事务占用时不等待，也不截断 WAL。
    if (state && !state.busy && state.log - state.checkpointed >= limit / 3 && current())
      db.pragma("main.wal_checkpoint(PASSIVE)");
  } finally {
    db.close();
  }
}

parentPort?.on("message", (active: boolean) => {
  if (!active || Atomics.compareExchange(pending, 0, 1, 0) !== 1) {
    parentPort?.close();
    return;
  }
  try {
    checkpoint();
  } catch (error) {
    if (!(error instanceof Database.SqliteError && error.code.startsWith("SQLITE_BUSY")))
      throw error;
  }
});
