import { beginReplicaPlanning, retainReplicaChanges, releaseReplicaChanges } from "./planning-load";
import { recordMemory, type ReplicaMemoryMessage } from "../../services/replica-memory";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { setImmediate as yieldTask } from "node:timers/promises";
import type { TablePolicy } from "@tau/db-schema/replication";
import type { PublicationPlan } from "@tau/database-replication/publication-queue";
import type { CapturedSourceHeader } from "@tau/database-replication/captured-source";
import type { CapturedRow } from "@tau/database-replication/driver";
import type { ReplicaDiagnosticEvent } from "@tau/database-replication/diagnostics";
import type {
  ReplicaBatchPlan,
  ReplicaIncrementalPlan,
  ReplicaIsolatedReplay,
  ReplicaIncrementalPlanner,
  ReplicaPlanningInput,
  ReplicaQueuedPlan,
  ReplicaStore,
} from "@tau/database-replication/store";

// 原始 SQL 变化可以大于分块后的事件包。跨库串行移交大批次，避免主线程一次结构化克隆整批。
let largeBatch = Promise.resolve();
const partBytes = 1024 * 1024;

export interface PlanningReader {
  file: string;
  configuration: ReplicaStore["configuration"];
  profileHash: string;
  policies: Readonly<Record<string, TablePolicy>>;
  previousProfiles: ReplicaStore["previousProfiles"];
}
type PlanningResult =
  | ReplicaQueuedPlan
  | ReplicaIncrementalPlan
  | ReplicaIsolatedReplay
  | ReplicaBatchPlan
  | PublicationPlan
  | ReturnType<ReplicaStore["planPeerHorizon"]>
  | undefined;
export interface PlanningRequest {
  input:
    | ReplicaPlanningInput
    | { batch: Uint8Array; revision: bigint }
    | { batches: readonly CapturedSourceHeader[]; revision: bigint }
    | Parameters<ReplicaStore["planPeerHorizon"]>[0]
    | Parameters<NonNullable<ReplicaIncrementalPlanner["publication"]>>[2];
  changes: { bytes: Uint8Array; projections: readonly CapturedRow[] }[];
  round: string;
}
export type PlanningReply =
  | ReplicaMemoryMessage
  | { diagnostic: ReplicaDiagnosticEvent }
  | { unconsumed: true }
  | { result: PlanningResult }
  | { error: string };

// 每个受管连接独享读线程。只缓存已提交的变化，镜像更换或积压过大时从新快照重建。
export function desktopIncrementalPlanner(
  policies: PlanningReader["policies"],
  signal: AbortSignal,
  entry = join(__dirname, "replica-incremental-worker.js")
): ReplicaIncrementalPlanner & { drain(): Promise<void> } {
  const stopping = new Set<Promise<number>>();
  let current:
    | { worker: Worker; mirror: object; actor: string; diagnostics: ReplicaStore["diagnostics"] }
    | undefined;
  let changes: PlanningRequest["changes"] = [];
  let pendingBytes = 0;
  let queuedAt = 0;
  let generation = 0;
  let drained = 0;
  let busy: Promise<PlanningResult> | undefined;
  const discard = (incoming?: number) => {
    generation++;
    const previous = current;
    current = undefined;
    if (previous && (pendingBytes || incoming !== undefined))
      previous.diagnostics.emit("plan", "stale", {
        role: "source",
        step: "reconcile",
        reason: incoming === undefined ? "planner-reset" : "planner-queue-budget",
        cancelledBytes: pendingBytes + (incoming ?? 0),
        pending: changes.length,
      });
    changes = [];
    releaseReplicaChanges(pendingBytes);
    pendingBytes = 0;
    if (previous) {
      const finish = beginReplicaPlanning();
      const stopped = previous.worker.terminate().finally(finish);
      stopping.add(stopped);
      void stopped.then(
        () => stopping.delete(stopped),
        () => stopping.delete(stopped)
      );
    }
  };
  const reset = () => discard();
  signal.addEventListener("abort", reset, { once: true });
  const request = async (source: ReplicaStore, mirror: object, input: PlanningRequest["input"]) => {
    signal.throwIfAborted();
    if (current?.mirror !== mirror || current.actor !== source.configuration.actor) reset();
    if (!current) {
      // 旧镜像真正退出以后再建下一代，避免压力下连续启动大副本。
      const starting = generation;
      if (stopping.size) await Promise.allSettled(stopping);
      signal.throwIfAborted();
      if (generation !== starting) throw new Error("REPLICA_PLAN_STALE");
      const job: PlanningReader = {
        file: source.driver.db.name,
        policies,
        configuration: source.configuration,
        profileHash: source.profile.hash,
        previousProfiles: source.previousProfiles,
      };
      const worker = new Worker(entry, {
        workerData: job,
        resourceLimits:
          "batches" in input
            ? { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 4 }
            : undefined,
      });
      current = { worker, mirror, actor: job.configuration.actor, diagnostics: source.diagnostics };
      worker.on("error", () => {
        if (current?.worker === worker) reset();
      });
      worker.once("exit", () => {
        if (current?.worker === worker) reset();
      });
    }
    const { worker } = current;
    const message: PlanningRequest = {
      input,
      changes:
        "batches" in input || "batch" in input || "publication" in input || "horizon" in input
          ? []
          : changes,
      round: source.diagnostics.context().syncRound,
    };
    if (message.changes.length) {
      source.diagnostics.emit("plan", "summary", {
        role: "candidate",
        step: "reconcile",
        pending: changes.length,
        bytes: pendingBytes,
        queueMs: performance.now() - queuedAt,
      });
    }
    // 读事务开始前可能有新提交。收到成功回执后才移除已消费前缀，在途追加仍计入预算。
    const sent = message.changes.length;
    const sentBytes = sent ? pendingBytes : 0;
    return new Promise<PlanningResult>((resolve, reject) => {
      const cleanup = () => {
        worker.off("message", receive);
        worker.off("error", fail);
        worker.off("exit", closed);
      };
      const fail = (error: Error) => {
        cleanup();
        if (current?.worker === worker) reset();
        reject(signal.aborted ? signal.reason : error);
      };
      const closed = () => fail(new Error("REPLICA_PLAN_CANCELLED"));
      const receive = (reply: PlanningReply) => {
        if (current?.worker !== worker) return closed();
        if ("memory" in reply) return recordMemory(reply.memory);
        if ("diagnostic" in reply)
          return source.diagnostics.forward({ ...reply.diagnostic, threadId: worker.threadId });
        if ("error" in reply) return fail(new Error(reply.error));
        cleanup();
        if ("unconsumed" in reply) return reject(new Error("REPLICA_PLAN_STALE"));
        if (sent) {
          changes.splice(0, sent);
          pendingBytes -= sentBytes;
          releaseReplicaChanges(sentBytes);
        }
        resolve(reply.result);
      };
      worker.on("message", receive);
      worker.once("error", fail);
      worker.once("exit", closed);
      try {
        worker.postMessage(message);
      } catch (error) {
        fail(error instanceof Error ? error : new Error("REPLICA_PLAN_INVALID"));
      }
    });
  };
  const dispatch = async (
    source: ReplicaStore,
    mirror: object,
    input: PlanningRequest["input"]
  ) => {
    // 预热期间可能已有新提交。上次失败已交还调用方，本轮按最新水位重新取快照。
    const round = drained;
    while (busy) await busy.catch(() => undefined);
    if (round !== drained) throw new Error("REPLICA_PLAN_CANCELLED");
    const finish = beginReplicaPlanning();
    const pending = request(source, mirror, input);
    busy = pending;
    try {
      return await pending;
    } finally {
      busy = undefined;
      finish();
    }
  };
  return {
    reset,
    async drain() {
      drained++;
      reset();
      await Promise.all(stopping);
    },
    advance(mirror, bytes, projections) {
      if (current?.mirror !== mirror || (!bytes.length && !projections.length)) return;
      if (!changes.length) queuedAt = performance.now();
      if (changes.length >= 128 || projections.length > 512) return discard(bytes.byteLength);
      let size = bytes.byteLength;
      for (const row of projections)
        for (const values of [row.oldValues, row.newValues])
          for (const value of values)
            size +=
              typeof value === "string"
                ? value.length * 2
                : value instanceof Uint8Array
                  ? value.byteLength
                  : 8;
      if (pendingBytes + size > 8 * 1024 * 1024 || !retainReplicaChanges(size))
        return discard(size);
      pendingBytes += size;
      changes.push({ bytes, projections });
    },
    async plan(source, mirror, input) {
      const result = await dispatch(source, mirror, input);
      if (
        result &&
        !("prepared" in result) &&
        !("appendRevision" in result) &&
        !("windowRevision" in result)
      )
        throw new Error("REPLICA_PLAN_INVALID");
      return result;
    },
    async horizon(source, mirror, input) {
      const result = await dispatch(source, mirror, input);
      if (
        !result ||
        !("position" in result) ||
        !!result.position !== input.horizon ||
        !!result.records !== input.records
      )
        throw new Error("REPLICA_PLAN_INVALID");
      return result;
    },
    async publication(source, mirror, input) {
      const result = await dispatch(source, mirror, input);
      if (!result || !("ready" in result)) throw new Error("REPLICA_PLAN_INVALID");
      return result;
    },
    async queue(source, mirror, revision, batches) {
      const result = await dispatch(source, mirror, { revision, batches });
      if (result && !("deltas" in result)) throw new Error("REPLICA_PLAN_INVALID");
      return result;
    },
    async batch(source, mirror, revision, batch) {
      const round = drained;
      const plan = async () => {
        if (batch.byteLength <= partBytes) return dispatch(source, mirror, { revision, batch });
        signal.throwIfAborted();
        if (drained !== round) throw new Error("REPLICA_PLAN_CANCELLED");
        const finish = beginReplicaPlanning();
        try {
          const input = new Uint8Array(new SharedArrayBuffer(batch.byteLength));
          for (let start = 0; start < batch.byteLength; start += partBytes) {
            if (start) await yieldTask();
            signal.throwIfAborted();
            if (drained !== round) throw new Error("REPLICA_PLAN_CANCELLED");
            input.set(batch.subarray(start, start + partBytes), start);
          }
          return await dispatch(source, mirror, { revision, batch: input });
        } finally {
          finish();
        }
      };
      const pending = batch.byteLength <= partBytes ? plan() : largeBatch.then(plan);
      if (batch.byteLength > partBytes)
        largeBatch = pending.then(
          () => undefined,
          () => undefined
        );
      const result = await pending;
      if (result && !("delta" in result)) throw new Error("REPLICA_PLAN_INVALID");
      return result;
    },
  };
}
