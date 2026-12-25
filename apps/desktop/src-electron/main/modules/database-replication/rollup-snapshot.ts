import { Worker } from "node:worker_threads";
import { matchesImageFile } from "./verified-image";
import { measureMainPerfStage, recordStage } from "../perf-record";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReplicaStore, type ReplicaStoreOptions } from "@tau/database-replication/store";
import type { ReplicaRollupSnapshot } from "@tau/database-replication/rollup-maintenance";
import type { TablePolicy } from "@tau/db-schema/replication";

export interface BackupJob {
  source: string;
  destination: string;
  device: bigint;
  inode: bigint;
  pin: boolean;
  cancel: Int32Array;
}

async function copySnapshot(entry: string, job: BackupJob, check: () => void) {
  const worker = new Worker(entry, { workerData: job });
  // 取消后仍等只读连接关闭，避免清理临时目录时工作线程还在写入。
  await new Promise<void>((resolve, reject) => {
    let failure: unknown;
    let copied = false;
    const timer = setInterval(() => {
      try {
        check();
      } catch (error) {
        failure = error;
        clearInterval(timer);
        Atomics.store(job.cancel, 0, 1);
      }
    }, 100);
    worker.once("message", ({ pages, longestMs }: { pages: number; longestMs: number }) => {
      copied = true;
      recordStage("replica:backup-longest-batch", longestMs, pages);
    });
    worker.once("error", error => {
      failure ??= error;
    });
    worker.once("exit", code => {
      clearInterval(timer);
      if (failure !== undefined) reject(failure);
      else if (code !== 0 || !copied) reject(new Error("REPLICA_BACKUP_FAILED"));
      else resolve();
    });
  });
}

/** 升级在独立只读连接上固定快照，允许受管编辑继续追加。普通整理仍拒绝任何并发提交。 */
export async function backupDesktopRollup(
  source: Pick<ReplicaStore, "driver"> & { workspace?: string },
  check: () => void,
  pin = false,
  workerEntry = join(__dirname, "replica-backup-worker.js")
) {
  check();
  const directory = await mkdtemp(
    source.workspace
      ? join(source.workspace, `planning-${process.pid}-`)
      : join(tmpdir(), "tau-replica-rollup-")
  );
  const close = () => rm(directory, { recursive: true, force: true });
  try {
    check();
    const stamp = source.driver.stamp(),
      file = join(directory, "snapshot.db");
    const db = source.driver.db;
    const validate = () => {
      check();
      if (!db.open) throw new Error("REPLICA_PLAN_STALE");
      if (!pin && source.driver.stamp() !== stamp)
        throw new Error("REPLICA_ROLLUP_SOURCE_CHANGED: 原库已变化，保留输入并延后整理");
    };
    if (db.memory || !db.name) {
      // 无独立文件的连接只能从原句柄读取。
      await db.backup(file, {
        progress: () => {
          validate();
          return 64;
        },
      });
    } else {
      if (db.inTransaction) throw new Error("REPLICA_TRANSACTION_ACTIVE");
      const { dev, ino } = await stat(db.name, { bigint: true });
      const job: BackupJob = {
        source: db.name,
        destination: file,
        device: dev,
        inode: ino,
        pin,
        cancel: new Int32Array(new SharedArrayBuffer(4)),
      };
      validate();
      if (!matchesImageFile(db, job)) throw new Error("REPLICA_PLAN_STALE");
      await measureMainPerfStage("replica:backup", () => copySnapshot(workerEntry, job, validate));
      check();
      if (!db.open || !matchesImageFile(db, job)) throw new Error("REPLICA_PLAN_STALE");
    }
    validate();
    return { file, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function openDesktopReplicaRollupSnapshot(
  source: ReplicaStore,
  policies: Readonly<Record<string, TablePolicy>>,
  options: ReplicaStoreOptions,
  check: () => void,
  backupWorker?: string
): Promise<ReplicaRollupSnapshot> {
  const { file, close } = await backupDesktopRollup(source, check, false, backupWorker);
  let driver: ReturnType<typeof source.driver.fork> | undefined;
  let candidate: ReplicaStore | undefined;
  try {
    driver = source.driver.fork(file);
    candidate = await ReplicaStore.open(
      driver,
      source.configuration,
      policies,
      undefined,
      source.limits,
      source.codecs,
      {
        ...options,
        initialization: "resume",
        diagnosticRole: "candidate",
        previousProfiles: source.previousProfiles,
        resolvePreviousProfiles: undefined,
      }
    );
    check();
    const store = candidate;
    let closed = false;
    return {
      store,
      close: async () => {
        if (closed) return;
        closed = true;
        try {
          store.close();
        } finally {
          await close();
        }
      },
    };
  } catch (error) {
    try {
      if (candidate) candidate.close();
      else if (driver?.db.open) driver.close();
    } finally {
      await close();
    }
    throw error;
  }
}
