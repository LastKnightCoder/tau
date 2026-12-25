import Database from "better-sqlite3";
import { parentPort, workerData } from "node:worker_threads";
import type { BackupJob } from "../modules/database-replication/rollup-snapshot";
import { matchesImageFile } from "../modules/database-replication/verified-image";

const job: BackupJob = workerData;
function check() {
  if (Atomics.load(job.cancel, 0)) throw new Error("REPLICA_PLAN_CANCELLED");
}

async function backup() {
  check();
  const reader = new Database(job.source, { readonly: true, fileMustExist: true, timeout: 0 });
  try {
    if (!matchesImageFile(reader, job)) throw new Error("REPLICA_PLAN_STALE");
    if (job.pin) {
      reader.exec("BEGIN");
      reader.prepare("SELECT 1 FROM replica_state WHERE id='main'").get();
    }
    let last = performance.now();
    let longestMs = 0;
    const observe = () => {
      check();
      const now = performance.now();
      longestMs = Math.max(longestMs, now - last);
      last = now;
    };
    const result = await reader.backup(job.destination, {
      progress() {
        observe();
        return 64;
      },
    });
    observe();
    if (!matchesImageFile(reader, job)) throw new Error("REPLICA_PLAN_STALE");
    return { pages: result.totalPages, longestMs };
  } finally {
    reader.close();
  }
}

void backup().then(
  result => parentPort?.postMessage(result),
  error => {
    // Electron 与 Node 对未处理的拒绝策略不同，统一由父线程接收失败。
    setImmediate(() => {
      throw error;
    });
  }
);
