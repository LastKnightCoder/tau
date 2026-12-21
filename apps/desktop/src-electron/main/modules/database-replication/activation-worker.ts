import type { FactRepair } from "./fact-repair";
import { beginReplicaPlanning } from "./planning-load";
import { recordMemory, type ReplicaMemoryMessage } from "../../services/replica-memory";
import type { UpgradeStep, UpgradeJob } from "./upgrade";
import type { activationFailure } from "./activation-failure";
import { activationDiagnostics } from "./activation-diagnostics";
import type { ReplicaDiagnosticState } from "@tau/database-replication/diagnostics";
import type { HistoricalBoard } from "../whiteboard-documents/resource-references";
import { Worker } from "node:worker_threads";
import { libraryObjectRoot, type ReplicaObjectProvider } from "@tau/database-replication/transport";
import type { ProfileAnchor } from "@tau/database-replication/main/profile-material";
import { join } from "node:path";
import type { TablePolicy } from "@tau/db-schema/replication";
import type {
  ReplicaBackgroundPlan,
  ReplicaCommitted,
  ReplicaConfiguration,
  ReplicaStore,
} from "@tau/database-replication/store";
import type {
  ReplicaProgressListener,
  ReplicaSyncProgress,
} from "@tau/database-replication/progress";

export interface JoinJob {
  kind: "join";
  file: string;
  device: bigint;
  inode: bigint;
  configuration: ReplicaConfiguration;
  anchor: ProfileAnchor;
  profileHash: string;
  schemaRevision: number;
  policies: Readonly<Record<string, TablePolicy>>;
}
export type JoinRequest = { id: number; op: "get" | "list"; name: string; after?: string };
export type JoinReply =
  | {
      id: number;
      value: Uint8Array | Awaited<ReturnType<ReplicaObjectProvider["list"]>> | undefined;
    }
  | { cancelled: true };

export interface InstallationTarget {
  file: string;
  device: bigint;
  inode: bigint;
  eventSchema: string;
}
export type InstallationStep =
  | { phase: "before" }
  | { phase: "events"; rows: string[] }
  | {
      phase: "committed";
      notice: ReplicaCommitted;
      events: number;
      mode: ReplicaBackgroundPlan["mode"];
    };

export type ActivationJob =
  | { kind: "repair-preview"; file: string; registration: UpgradeJob["registration"] }
  | {
      kind: "repair-install";
      backup: string;
      file: string;
      device: bigint;
      inode: bigint;
      repair: FactRepair;
    }
  | JoinJob
  | UpgradeJob
  | { kind: "verify"; file: string }
  | { kind: "whiteboards"; file: string }
  | { kind: "diagnostics"; file: string }
  | {
      kind: "image";
      device: bigint;
      inode: bigint;
      read: boolean;
      file: string;
      image: Parameters<typeof import("./verified-image").replicaImageDigest>[0];
    }
  | {
      kind: "prepare";
      file: string;
      source: string;
      schemaVersion: number;
      policies: Readonly<Record<string, TablePolicy>>;
    }
  | ((
      | {
          kind: "baseline";
          target?: { file: string; device: bigint; inode: bigint };
          mirrorFile?: string;
        }
      | { kind: "audit" }
      | { kind: "admissions"; owners: readonly string[]; device: bigint; inode: bigint }
      | { kind: "references"; targetIndex: string | boolean; device: bigint; inode: bigint }
      | {
          kind: "plan";
          verified: boolean;
          appendRevision?: bigint;
          mirrorFile?: string;
          maintenance?: unknown;
          target?: InstallationTarget;
        }
    ) & {
      file: string;
      configuration: ReplicaConfiguration;
      profileHash: string;
      policies: Readonly<Record<string, TablePolicy>>;
      previousProfiles: ReplicaStore["previousProfiles"];
    });
export type ActivationMessage =
  | ReplicaMemoryMessage
  | { confirm: UpgradeStep }
  | { installBaseline: "before" | "committed" }
  | { installation: InstallationStep }
  | { references: true }
  | { ranges: ReturnType<ReplicaStore["collectAdmissionRanges"]> }
  | { join: JoinRequest }
  | { board: HistoricalBoard }
  | { beforeRepair: true }
  | { repair: FactRepair }
  | { state: ReplicaDiagnosticState }
  | { progress: ReplicaSyncProgress }
  | { result: ReplicaBackgroundPlan }
  | { digest: string }
  | { diagnostic: import("@tau/database-replication/diagnostics").ReplicaDiagnosticEvent }
  | { done: true }
  | { error: string; causes: ReturnType<typeof activationFailure> };

/** 原窗口只接收已关闭独立连接的工作线程结果。 */
export function runActivationWorker(
  job: ActivationJob,
  signal?: AbortSignal,
  progress?: ReplicaProgressListener,
  diagnostics?: Pick<ReplicaStore["diagnostics"], "forward">,
  confirm?: (step: UpgradeStep) => Promise<void>,
  handlers?: {
    join?: Pick<ReplicaObjectProvider, "get" | "list">;
    installation?: (step: InstallationStep) => void;
    references?: () => void;
    admissions?: (ranges: ReturnType<ReplicaStore["collectAdmissionRanges"]>) => void;
    installBaseline?: (step: "before" | "committed") => void;
    imageDigest?: (digest: string, threadId: number) => void;
    board?: (board: HistoricalBoard) => Promise<void>;
    beforeRepair?: () => Promise<void>;
    repair?: (repair: FactRepair) => void;
    state?: (state: ReplicaDiagnosticState) => void;
  }
) {
  signal?.throwIfAborted();
  const trace = activationDiagnostics();
  trace?.at(job.kind);
  const cancel = new Int32Array(new SharedArrayBuffer(4));
  return new Promise<ReplicaBackgroundPlan | undefined>((resolve, reject) => {
    const worker = new Worker(join(__dirname, "replica-activation-worker.js"), {
      workerData: { job, cancel },
    });
    worker.once("exit", beginReplicaPlanning());
    const { threadId } = worker;
    const root =
      job.kind === "join"
        ? libraryObjectRoot(job.configuration.source, job.configuration.epoch)
        : undefined;
    const stop = () => {
      Atomics.store(cancel, 0, 1);
      if (root) worker.postMessage({ cancelled: true } satisfies JoinReply);
    };
    signal?.addEventListener("abort", stop, { once: true });
    let result: ReplicaBackgroundPlan | undefined;
    let done = false,
      failure: Error | undefined;
    worker.on("message", (message: ActivationMessage) => {
      if ("memory" in message) return recordMemory(message.memory);
      if ("join" in message) {
        void (async () => {
          try {
            signal?.throwIfAborted();
            const { id, op, name, after } = message.join;
            if (
              !root ||
              !handlers?.join ||
              !name.startsWith(root) ||
              name.split("/").includes("..")
            )
              throw new Error("REPLICA_JOIN_INVALID: 读取超出配对范围");
            const value =
              op === "list" ? await handlers.join.list(name, after) : await handlers.join.get(name);
            signal?.throwIfAborted();
            worker.postMessage({ id, value } satisfies JoinReply);
          } catch (error) {
            failure ??= error instanceof Error ? error : new Error(String(error));
            stop();
          }
        })();
      } else if (
        "beforeRepair" in message ||
        "confirm" in message ||
        "board" in message ||
        "installBaseline" in message ||
        "installation" in message ||
        "references" in message
      ) {
        void (async () => {
          try {
            signal?.throwIfAborted();
            if (
              "installBaseline" in message &&
              job.kind === "baseline" &&
              job.target &&
              handlers?.installBaseline
            )
              handlers.installBaseline(message.installBaseline);
            else if (
              "installation" in message &&
              job.kind === "plan" &&
              job.target &&
              handlers?.installation
            )
              handlers.installation(message.installation);
            else if (
              "beforeRepair" in message &&
              job.kind === "repair-install" &&
              handlers?.beforeRepair
            )
              await handlers.beforeRepair();
            else if ("references" in message && job.kind === "references" && handlers?.references)
              handlers.references();
            else if ("board" in message && job.kind === "whiteboards" && handlers?.board)
              await handlers.board(message.board);
            else if ("confirm" in message && job.kind === "upgrade" && confirm)
              await confirm(message.confirm);
            else throw new Error("REPLICA_PLAN_INVALID");
            signal?.throwIfAborted();
          } catch (error) {
            failure = error instanceof Error ? error : new Error(String(error));
            stop();
          } finally {
            worker.postMessage("checked");
          }
        })();
      } else if ("progress" in message) {
        trace?.worker(message.progress);
        progress?.(message.progress);
      } else if ("result" in message) result = message.result;
      else if ("ranges" in message) handlers?.admissions?.(message.ranges);
      else if ("repair" in message) handlers?.repair?.(message.repair);
      else if ("state" in message) handlers?.state?.(message.state);
      else if ("digest" in message) handlers?.imageDigest?.(message.digest, threadId);
      else if ("diagnostic" in message) diagnostics?.forward({ ...message.diagnostic, threadId });
      else if ("error" in message) {
        if (trace) trace.workerFailure = message.causes;
        failure ??= new Error(message.error);
        if (message.causes[0]?.code === "REPLICA_REFERENCE_MISSING")
          Object.assign(failure, { code: message.causes[0].code });
      } else done = true;
    });
    worker.on("error", error => {
      failure = error;
    });
    worker.once("exit", code => {
      signal?.removeEventListener("abort", stop);
      if (failure || code !== 0 || !done)
        reject(failure ?? new Error("REPLICA_ACTIVATION_WORKER_CLOSED"));
      else if (job.kind === "upgrade" && signal?.aborted) reject(signal.reason);
      else resolve(result);
    });
  });
}
