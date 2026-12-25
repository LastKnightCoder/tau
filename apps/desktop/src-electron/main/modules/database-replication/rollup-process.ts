import { join } from "node:path";
import { utilityProcess } from "electron";
import { frameIndexUnavailable } from "@tau/database-replication/rollup-transfer";
import { libraryObjectRoot } from "@tau/database-replication/transport";
import type { TablePolicy } from "@tau/db-schema/replication";
import type {
  ReplicaRollupProcess,
  RollupObjectRead,
  RollupVerification,
} from "@tau/database-replication/rollup-maintenance";
import type { ReplicaStore } from "@tau/database-replication/store";
import type {
  ReplicaMaintenanceContext,
  ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import type { RollupCommand, RollupJob, RollupMessage } from "./rollup-protocol";
import { replicaMemoryAvailable, replicaPlanningBusy } from "./planning-load";
import { backupDesktopRollup } from "./rollup-snapshot";

let reserved = false;

async function execute(
  job: RollupJob,
  provider: ReplicaObjectProvider,
  context: ReplicaMaintenanceContext,
  diagnostics: ReplicaStore["diagnostics"],
  verification: RollupVerification,
  read: RollupObjectRead
) {
  context.check();
  const shouldYield = () => replicaPlanningBusy() || context.shouldYield?.();
  if (shouldYield()) return;
  const { source, epoch } = job.configuration;
  const prefix = libraryObjectRoot(source, epoch) + "data/epoch-" + job.protocolEpoch + "/";
  const child = utilityProcess.fork(join(__dirname, "replica-rollup-worker.js"), [], {
    serviceName: "Tau Replica Rollup",
    stdio: "ignore",
  });
  let ended = false;
  const exited = new Promise<void>(resolve =>
    child.once("exit", () => {
      ended = true;
      resolve();
    })
  );
  let phase: "rollup-replay" | "rollup-publish" = job.existing ? "rollup-replay" : "rollup-publish";
  let started = Date.now();
  const io = { readMs: 0, publicationMs: 0, uploadBytes: 0, downloadBytes: 0 };
  const report = () => {
    diagnostics.emit("transport", "summary", {
      step: phase,
      durationMs: Date.now() - started,
      ...io,
    });
    started = Date.now();
    io.readMs = io.publicationMs = io.uploadBytes = io.downloadBytes = 0;
  };
  const requests = new Set<Promise<void>>();
  let active = true;
  let timer: NodeJS.Timeout | undefined;
  let yieldTimer: NodeJS.Timeout | undefined;
  const send = (command: RollupCommand) => {
    context.check();
    if (active && !ended) child.postMessage(command);
  };
  try {
    return await new Promise<string | undefined>((resolve, reject) => {
      child.once("exit", () => reject(new Error("REPLICA_ROLLUP_PROCESS_EXIT")));
      child.once("error", () => reject(new Error("REPLICA_ROLLUP_PROCESS_ERROR")));
      child.once("spawn", () => {
        if (!active) return void child.kill();
        try {
          send({ kind: "start", job });
        } catch (error) {
          reject(error);
        }
      });
      const monitor = async () => {
        context.check();
        if (!(await replicaMemoryAvailable())) throw new Error("REPLICA_ROLLUP_MEMORY_PRESSURE");
      };
      timer = setInterval(() => void monitor().catch(reject), 3000);
      // 子进程重放期间可能很久没有消息。开始写入后，自己的上传也会触发推送。
      let publishing = false;
      const defer = () => {
        if (!active || publishing || !shouldYield()) return false;
        active = false;
        resolve(undefined);
        return true;
      };
      yieldTimer = setInterval(() => {
        try {
          defer();
        } catch (error) {
          reject(error);
        }
      }, 100);
      const handle = async (message: RollupMessage) => {
        if (!active) return;
        context.check();
        if (message.kind === "progress") {
          if (message.progress.stage === "verifying-rollup" && phase === "rollup-publish") {
            report();
            phase = "rollup-replay";
          }
          return context.onProgress?.(message.progress);
        }
        if (message.kind === "failed") return reject(new Error(message.code));
        if (message.kind === "done") {
          verification.restoredId = message.verification.restoredId;
          verification.confirmed = message.verification.confirmed;
          verification.replayed = message.verification.replayed;
          verification.reused = message.verification.reused;
          verification.reusedPages = message.verification.reusedPages;
          return resolve(message.digest);
        }
        if (message.kind === "prepare") {
          if (
            !job.batchProofs ||
            !read.prepareRollup ||
            !Array.isArray(message.names) ||
            message.names.length < 2 ||
            message.names.length > 16 ||
            new Set(message.names).size !== message.names.length ||
            message.names.some(
              name =>
                typeof name !== "string" ||
                !name.startsWith(prefix) ||
                !/^rollups\/parts\/[a-f0-9]{64}\.bin$/.test(name.slice(prefix.length))
            )
          )
            throw new Error("REPLICA_ROLLUP_INVALID");
          const requested = Date.now();
          await read.prepareRollup(message.names);
          io.readMs += Date.now() - requested;
          send({ kind: "reply", id: message.id });
          return;
        }
        if (
          !message.name.startsWith(prefix) ||
          !/^(?:(?:rollups\/(?:parts|frame-index)|fields\/(?:chunks|pages|roots))\/[a-f0-9]{64}\.bin|rollups\/manifests\/[a-f0-9]{64}\.json)$/.test(
            message.name.slice(prefix.length)
          )
        )
          throw new Error("REPLICA_ROLLUP_INVALID");
        const requested = Date.now();
        const unavailable = (error: unknown) => {
          if (!message.name.startsWith(prefix + "rollups/frame-index/")) throw error;
          frameIndexUnavailable(error);
          context.check();
          send({ kind: "reply", id: message.id, indexUnavailable: true });
        };
        if (message.kind === "put") {
          if (defer()) return;
          publishing = true;
          clearInterval(yieldTimer);
          try {
            await provider.putImmutable(message.name, message.bytes);
          } catch (error) {
            return unavailable(error);
          }
          io.publicationMs += Date.now() - requested;
          io.uploadBytes += message.bytes.byteLength;
          if (active) context.onRollupUpload?.(message.bytes.byteLength);
          send({ kind: "reply", id: message.id });
        } else {
          let local = 0;
          let bytes: Uint8Array | undefined;
          try {
            bytes = await read(message.name, size => {
              local = size;
            });
          } catch (error) {
            return unavailable(error);
          }
          io.readMs += Date.now() - requested;
          io.downloadBytes += (bytes?.byteLength ?? 0) - local;
          send({ kind: "reply", id: message.id, bytes });
        }
      };
      child.on("message", (message: RollupMessage) => {
        const request = handle(message);
        requests.add(request);
        void request.catch(reject).finally(() => requests.delete(request));
      });
    });
  } finally {
    if (active) report();
    active = false;
    clearInterval(timer);
    clearInterval(yieldTimer);
    if (!ended) child.kill();
    await Promise.allSettled([exited, ...requests]);
  }
}

/** 全应用只为一个资料库分配整理副本，未取得名额时等待下轮普通同步。 */
export async function reserveDesktopRollup(
  source: ReplicaStore,
  provider: ReplicaObjectProvider,
  policies: Readonly<Record<string, TablePolicy>>,
  schemaRevision: number,
  check: () => void,
  hasMemory = replicaMemoryAvailable,
  backupWorker?: string
): Promise<ReplicaRollupProcess | undefined> {
  if (reserved || replicaPlanningBusy()) return;
  reserved = true;
  const defer = new Error("REPLICA_ROLLUP_DEFERRED");
  const available = () => {
    check();
    if (replicaPlanningBusy()) throw defer;
  };
  try {
    if (!(await hasMemory())) {
      reserved = false;
      return;
    }
    available();
    const history = await source.schemaHistory();
    const snapshot = await backupDesktopRollup(source, available, false, backupWorker);
    return {
      execute(
        existing,
        context,
        verification,
        read: RollupObjectRead = provider.get.bind(provider)
      ) {
        return execute(
          {
            existing,
            batchProofs: !existing && !!read.prepareRollup,
            previous: verification.previous,
            file: snapshot.file,
            schemaRevision,
            protocolEpoch: source.protocolEpoch,
            policies,
            history,
            configuration: source.configuration,
            previousProfiles: source.previousProfiles,
            limits: source.limits,
            profileHash: source.profile.hash,
          },
          provider,
          context,
          source.diagnostics,
          verification,
          read
        );
      },
      async close() {
        try {
          await snapshot.close();
        } finally {
          reserved = false;
        }
      },
    };
  } catch (error) {
    reserved = false;
    if (error === defer) return;
    throw error;
  }
}
