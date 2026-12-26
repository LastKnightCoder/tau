import {
  REPLICA_ARCHIVE_COLLECTION_TABLES,
  collectReplicaArchive,
} from "@tau/database-replication/archive-collection";
import {
  REPLICA_ARCHIVE_INSTALL_TABLES,
  resumeReplicaArchive,
} from "@tau/database-replication/archive-resume";
import { dirname } from "node:path";
import { createReplicaChangesetFile } from "../modules/database-replication/changeset-file";
import { buildReplicaArchive } from "@tau/database-replication/archive-baseline";
import Database from "better-sqlite3";
import { constants, setPriority } from "node:os";
import { replicaDiagnosticError } from "@tau/database-replication/diagnostics";
import {
  buildVerifiedReplicaRollup,
  type RollupVerification,
} from "@tau/database-replication/rollup-maintenance";
import { readReplicaRollup } from "@tau/database-replication/rollup-transfer";
import { ReplicaStore } from "@tau/database-replication/store";
import type { ReplicaObjectProvider } from "@tau/database-replication/transport";
import { desktopReplicaCodecs } from "../modules/database-replication/codecs";
import { ReplicaDriver } from "../modules/database-replication/driver";
import { desktopMainReplicaStoreOptions } from "../modules/database-replication/main-storage";
import type {
  RollupCommand,
  RollupJob,
  RollupMessage,
} from "../modules/database-replication/rollup-protocol";

const port = process.parentPort;
if (!port) throw new Error("REPLICA_ROLLUP_PROCESS_REQUIRED");
const send = (message: RollupMessage) => port.postMessage(message);
const pending = new Map<number, (reply: Extract<RollupCommand, { kind: "reply" }>) => void>();
let sequence = 0;
function request(name: string | readonly string[], bytes?: Uint8Array) {
  return new Promise<Uint8Array | undefined>((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, reply => {
      if (reply.indexUnavailable) reject(new Error("REPLICA_ROLLUP_INDEX_UNAVAILABLE"));
      else resolve(reply.bytes);
    });
    if (typeof name !== "string") send({ kind: "prepare", id, names: name });
    else send(bytes ? { kind: "put", id, name, bytes } : { kind: "get", id, name });
  });
}

// 存储凭据和删除权限留在主进程，子进程只处理当前快照的不可变对象。
const provider: ReplicaObjectProvider = {
  get: name => request(name),
  async putImmutable(name, bytes) {
    await request(name, bytes);
  },
  async list() {
    throw new Error("REPLICA_ROLLUP_INVALID");
  },
};

async function run(job: RollupJob) {
  if (job.batchProofs && !job.existing)
    provider.prepareRollup = async names => {
      await request(names);
    };
  try {
    setPriority(0, constants.priority.PRIORITY_LOW);
  } catch {
    // 宿主系统可能不允许调整调度优先级。
  }
  const options = desktopMainReplicaStoreOptions(job.policies);
  const driver = new ReplicaDriver({}, new Database(job.file, { fileMustExist: true }));
  let store: ReplicaStore | undefined;
  try {
    store = await ReplicaStore.open(
      driver,
      job.configuration,
      job.policies,
      undefined,
      job.limits,
      desktopReplicaCodecs,
      {
        ...options,
        initialization: "resume",
        diagnosticRole: "candidate",
        previousProfiles: job.previousProfiles,
        schemaHistory: async () => job.history,
      }
    );
    if (store.profile.hash !== job.profileHash || store.protocolEpoch !== job.protocolEpoch)
      throw new Error("REPLICA_PROFILE_CHANGED");
    if (job.resume) {
      driver.startDelta(
        job.collect ? REPLICA_ARCHIVE_COLLECTION_TABLES : REPLICA_ARCHIVE_INSTALL_TABLES
      );
      try {
        const plan = { store, state: job.resume, check: () => undefined };
        const changed = job.collect
          ? await collectReplicaArchive(plan)
          : await resumeReplicaArchive({ ...plan, provider });
        if (!changed) return { verification: {} };
        const spool = createReplicaChangesetFile(dirname(job.file), job.file + ".changes", true);
        try {
          driver.writeDelta(bytes => spool.write(bytes));
          const { byteLength, sha256 } = spool.seal();
          return { digest: job.resume.parent, verification: {}, stream: { byteLength, sha256 } };
        } finally {
          spool.close();
        }
      } finally {
        driver.stopDelta();
      }
    }
    if (job.archive) {
      const digest = await buildReplicaArchive({
        store,
        provider,
        task: job.archive,
        schemaRevision: job.schemaRevision,
        policies: job.policies,
        options,
        check: () => undefined,
      });
      return { digest, verification: {} };
    }
    const existing = job.existing
      ? await readReplicaRollup(provider, {
          ...job.configuration,
          protocolEpoch: store.protocolEpoch,
          id: job.existing,
        })
      : undefined;
    const verification: RollupVerification = { previous: job.previous };
    const result = await buildVerifiedReplicaRollup(
      store,
      provider,
      job.schemaRevision,
      job.policies,
      options,
      existing,
      progress => send({ kind: "progress", progress }),
      verification
    );
    delete verification.previous;
    // 本机加速失败不影响已经独立恢复核验的兼容快照。
    const localReplay = job.buildLocalReplay
      ? await store.buildLocalReplayBaseline().catch(() => undefined)
      : undefined;
    return { digest: result.id, verification, localReplay };
  } finally {
    if (store) store.close();
    else if (driver.db.open) driver.close();
  }
}

port.on("message", ({ data }: { data: RollupCommand }) => {
  if (data.kind === "reply") {
    const complete = pending.get(data.id);
    pending.delete(data.id);
    complete?.(data);
    return;
  }
  void run(data.job).then(
    result => send({ kind: "done", ...result }),
    error => send({ kind: "failed", code: replicaDiagnosticError(error) })
  );
});
