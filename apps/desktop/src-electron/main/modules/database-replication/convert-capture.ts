import { ReplayFields } from "./replay-fields";
import { dirname } from "node:path";
import type Database from "better-sqlite3";
import { CapturedSourcePlanner } from "@tau/database-replication/captured-source";
import { drainCapturedChanges } from "@tau/database-replication/capture-registration";
import type { DesktopCaptureJob, DesktopCaptureCommit } from "./local-capture";
import { desktopReplicaCodecs } from "./codecs";
import { ReplicaDriver } from "./driver";
import { desktopMainReplicaStoreOptions } from "./main-storage";
import { createReplicaChangesetFile } from "./changeset-file";

// 私有副本会反复改写同一批页面，使用事务结束即释放的回滚日志，保留失败回滚能力。
export function prepareCaptureSnapshot(db: Database.Database) {
  if (!db.memory && db.pragma("journal_mode=DELETE", { simple: true }) !== "delete")
    throw new Error("REPLICA_SNAPSHOT_INVALID: 无法切换工作副本日志模式");
  db.pragma("synchronous=OFF");
  db.pragma("cache_size=-8192");
  db.pragma("temp_store=FILE");
}

// 只在私有文件中逆放原件。主库逐批确认后才允许此观察向前推进。
export async function convertCaptureSnapshot(
  db: Database.Database,
  job: DesktopCaptureJob,
  check: () => void,
  confirm: (input: DesktopCaptureCommit) => Promise<void>,
  confirmUpgrade?: () => Promise<void>,
  checkpoint?: import("@tau/database-replication/store").ReplicaStoreOptions["upgradeCheckpoint"]
) {
  prepareCaptureSnapshot(db);
  const driver = new ReplicaDriver({}, db);
  let stamp = "snapshot";
  const commit = async (input: DesktopCaptureCommit) => {
    check();
    await confirm(input);
    check();
    stamp = input.receipts[input.receipts.length - 1].transactionId;
    return stamp;
  };
  const unavailable = (): never => {
    throw new Error("REPLICA_PLAN_INVALID: 仅支持私有文件观察");
  };
  const fields = new ReplayFields(job.file + ".fields");
  const planner = new CapturedSourcePlanner(
    {
      check,
      localInverse: true,
      observe: async () => ({ stamp, pending: true }),
      openSnapshot: async () => ({ stamp, driver }),
      snapshot: unavailable,
      inverse: unavailable,
      tail: async () => ({ status: "snapshot-required" }),
      commit: input => commit({ bytes: input.bytes, receipts: input.receipts }),
      stream: {
        async create() {
          const spool = createReplicaChangesetFile(dirname(job.file), job.file + ".changes");
          return { spool, release: async () => spool.close() };
        },
        commit({ receipts, changes }) {
          return commit({
            receipts,
            stream: { byteLength: changes.byteLength, sha256: changes.sha256 },
          });
        },
      },
    },
    {
      confirmUpgrade:
        confirmUpgrade &&
        (async stamp => {
          await confirmUpgrade();
          return stamp;
        }),
      configuration: job.capture,
      policies: job.policies,
      codecs: desktopReplicaCodecs,
      storeOptions: {
        ...desktopMainReplicaStoreOptions(job.policies),
        previousProfiles: job.previousProfiles,
        initialization: "resume",
        onBootstrapProgress: check,
        fileCapture: checkpoint ? { yieldToHost: async () => check(), checkpoint } : undefined,
      },
      createDriver: unavailable,
      stageCaptureRow: row => fields.stageRow(row),
      createCaptureSpool: () => createReplicaChangesetFile(dirname(job.file)),
      maxBatches: 24,
    }
  );
  try {
    await drainCapturedChanges(planner, check);
  } finally {
    fields.close();
    await planner.close();
  }
}
