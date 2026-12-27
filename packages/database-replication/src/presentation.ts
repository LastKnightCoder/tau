import {
  describeReplicaProgress,
  replicaSyncState,
  type ReplicaSyncProgress,
  type ReplicaSyncRoundSummary,
  type ReplicaSyncTrigger,
} from "./progress";
import type { ReplicationStatus } from "./transport";

export function visibleReplicaDevices(runtime?: ReplicationStatus, removingActor?: string) {
  return (runtime?.peers?.devices ?? [])
    .filter(
      (device): device is typeof device & { state: "active" | "unconfirmed" } =>
        device.state !== "retired" && device.actor !== removingActor
    )
    .sort((left, right) => Number(right.current) - Number(left.current));
}

export const REPLICA_PRESENTATION_TIMING = {
  quietEnterDelayMs: 400,
  slowCheckThresholdMs: 3000,
  stageMinDwellMs: 500,
  doneSettleMs: 1500,
  reconnectGraceMs: 8000,
} as const;

export type ReplicaMacroStep = "prepare" | "check" | "transfer" | "resources";

export type ReplicaHealthMode = "healthy" | "preparing" | "paused" | "error";

export type ReplicaRealtimeStatus = "connected" | "reconnecting-grace" | "degraded" | "off";

export type ReplicaActivityMode =
  | "idle"
  | "waiting"
  | "quiet-check"
  | "slow-check"
  | "active"
  | "settled"
  | "reconnecting"
  | "paused"
  | "error";

export type ReplicaTrackMode = "none" | "glide" | "determinate" | "error";

export interface ReplicaPipelineStep {
  readonly step: ReplicaMacroStep;
  readonly index: 1 | 2 | 3 | 4;
  readonly status: "done" | "active" | "pending" | "skipped" | "error";
}

export interface ReplicaPresentationInput {
  readonly enabled: boolean;
  readonly registrationPhase?: "requested" | "active";
  readonly autoSyncEnabled?: boolean;
  readonly syncingNow?: boolean;
  readonly busy?: boolean;
  readonly hasError?: boolean;
  readonly runtime?: ReplicationStatus;
}

export interface ReplicaPresentationState {
  readonly shownStep?: ReplicaMacroStep;
  readonly shownProgress?: ReplicaSyncProgress;
  readonly stepShownAt?: number;
  readonly roundKey?: string | number;
  readonly activeStartedAt?: number;
  readonly substantive?: boolean;
  readonly wasRealtimeConnected: boolean;
  readonly reconnectingSince?: number;
}

export interface ReplicaPresentationView {
  readonly retrySeconds?: number;
  readonly waitingFor?: "local" | "attachments" | "failed" | "confirmation";
  readonly healthMode: ReplicaHealthMode;
  readonly realtimeStatus: ReplicaRealtimeStatus;
  readonly activityMode: ReplicaActivityMode;
  readonly macroStep?: ReplicaMacroStep;
  readonly stepIndex?: 1 | 2 | 3 | 4;
  readonly progress?: ReplicaSyncProgress;
  readonly trigger?: ReplicaSyncTrigger;
  readonly elapsedSeconds?: number;
  readonly archivePreparation?: ReplicationStatus["archivePreparation"];
  readonly trackMode: ReplicaTrackMode;
  readonly trackPercent: number;
  readonly pipeline: readonly ReplicaPipelineStep[];
  readonly recentRounds: readonly ReplicaSyncRoundSummary[];
  readonly latestRound?: ReplicaSyncRoundSummary;
  readonly nextWakeAt?: number;
}

const MACRO_ORDER: readonly ReplicaMacroStep[] = ["prepare", "check", "transfer", "resources"];

export function toReplicaMacroStep(stage: ReplicaSyncProgress["stage"]): ReplicaMacroStep {
  switch (stage) {
    case "preparing":
    case "backing-up":
    case "preparing-local":
    case "preparing-content":
    case "scanning":
    case "building":
    case "reading-manifest":
    case "registering":
      return "prepare";
    case "checking-remote":
      return "check";
    case "syncing-resources":
      return "resources";
    default:
      return "transfer";
  }
}

export function replicaMacroStepIndex(step: ReplicaMacroStep): 1 | 2 | 3 | 4 {
  switch (step) {
    case "prepare":
      return 1;
    case "check":
      return 2;
    case "transfer":
      return 3;
    case "resources":
      return 4;
  }
}

export function initialReplicaPresentationState(): ReplicaPresentationState {
  return { wasRealtimeConnected: false };
}

function sameProgress(a?: ReplicaSyncProgress, b?: ReplicaSyncProgress) {
  if (a === b) return true;
  if (!a || !b) return false;
  const keys = Object.keys(a) as (keyof ReplicaSyncProgress)[];
  return keys.length === Object.keys(b).length && keys.every(key => Object.is(a[key], b[key]));
}

export function sameReplicaPresentationState(
  a: ReplicaPresentationState,
  b: ReplicaPresentationState
): boolean {
  return (
    a.shownStep === b.shownStep &&
    a.stepShownAt === b.stepShownAt &&
    a.roundKey === b.roundKey &&
    a.substantive === b.substantive &&
    a.activeStartedAt === b.activeStartedAt &&
    a.wasRealtimeConnected === b.wasRealtimeConnected &&
    a.reconnectingSince === b.reconnectingSince &&
    sameProgress(a.shownProgress, b.shownProgress)
  );
}

function progressPercent(progress?: ReplicaSyncProgress): number | undefined {
  if (!progress) return undefined;
  if (progress.checkedTotal && progress.checked !== undefined && progress.checkedTotal > 0) {
    return Math.max(0, Math.min(100, (progress.checked / progress.checkedTotal) * 100));
  }
  const { value } = describeReplicaProgress(progress, "");
  if (value === undefined) return undefined;
  return Math.max(0, Math.min(100, value));
}

function earliest(current: number | undefined, candidate: number | undefined): number | undefined {
  if (candidate === undefined) return current;
  if (current === undefined) return candidate;
  return Math.min(current, candidate);
}

function buildPipeline(
  mode: ReplicaActivityMode,
  active: ReplicaMacroStep | undefined,
  latest: ReplicaSyncRoundSummary | undefined,
  stages?: readonly ReplicaSyncProgress["stage"][]
): ReplicaPipelineStep[] {
  const finished = mode === "settled" || mode === "idle" || mode === "error";
  const observed = (
    mode === "error" && latest?.outcome !== "error" ? undefined : finished ? latest?.stages : stages
  )?.map(toReplicaMacroStep);
  return MACRO_ORDER.map(step => {
    const index = replicaMacroStepIndex(step);
    if (step === active) return { step, index, status: mode === "error" ? "error" : "active" };
    if (mode === "paused" || mode === "waiting" || mode === "reconnecting")
      return { step, index, status: "pending" };
    if (observed?.includes(step) && (!active || index < replicaMacroStepIndex(active)))
      return { step, index, status: "done" };
    return {
      step,
      index,
      status: finished && mode !== "error" && observed ? "skipped" : "pending",
    };
  });
}

export function stepReplicaPresentation(
  prev: ReplicaPresentationState,
  input: ReplicaPresentationInput,
  now: number
): { state: ReplicaPresentationState; view: ReplicaPresentationView } {
  const runtime = input.runtime;
  const recentRounds = runtime?.recentRounds ?? [];
  const latestRound = recentRounds[0];
  let nextWakeAt: number | undefined;

  // 1. 实时通道状态 + 8 秒瞬断宽限期（避免重连抖动触发表单行挂卸）
  const watchState = runtime?.watchState;
  const realtimeCandidate = Boolean(input.enabled && input.autoSyncEnabled);
  const rawConnected = realtimeCandidate && watchState === "connected";
  const rawDegraded =
    realtimeCandidate && (watchState === "reconnecting" || watchState === "disconnected");

  let wasRealtimeConnected = prev.wasRealtimeConnected;
  let reconnectingSince = prev.reconnectingSince;
  let realtimeStatus: ReplicaRealtimeStatus = "off";

  if (!realtimeCandidate || !watchState || watchState === "unsupported") {
    wasRealtimeConnected = false;
    reconnectingSince = undefined;
    realtimeStatus = "off";
  } else if (rawConnected) {
    wasRealtimeConnected = true;
    reconnectingSince = undefined;
    realtimeStatus = "connected";
  } else if (rawDegraded) {
    if (wasRealtimeConnected) {
      reconnectingSince ??= now;
      const elapsed = now - reconnectingSince;
      if (elapsed < REPLICA_PRESENTATION_TIMING.reconnectGraceMs) {
        realtimeStatus = "reconnecting-grace";
        nextWakeAt = earliest(
          nextWakeAt,
          reconnectingSince + REPLICA_PRESENTATION_TIMING.reconnectGraceMs
        );
      } else {
        realtimeStatus = "degraded";
      }
    } else {
      realtimeStatus = "degraded";
    }
  }

  // 2. 宏观健康态（严格“一处动，其余皆静”：日常检查/传输/瞬断不翻转主头）
  const isError = Boolean(
    input.enabled &&
    (runtime?.phase === "error" ||
      (input.registrationPhase === "requested" && input.hasError && !input.busy) ||
      (!runtime && input.hasError))
  );
  const healthMode: ReplicaHealthMode = !input.enabled
    ? "paused"
    : isError
      ? "error"
      : input.registrationPhase === "requested"
        ? "preparing"
        : "healthy";

  const base = { wasRealtimeConnected, reconnectingSince };
  function result(
    activityMode: ReplicaActivityMode,
    state: ReplicaPresentationState,
    trackMode: ReplicaTrackMode,
    extra: Partial<ReplicaPresentationView> = {}
  ) {
    const view: ReplicaPresentationView = {
      healthMode,
      realtimeStatus,
      activityMode,
      trackMode,
      trackPercent: 0,
      recentRounds,
      latestRound,
      nextWakeAt,
      pipeline: buildPipeline(activityMode, extra.macroStep, latestRound, runtime?.roundStages),
      ...extra,
    };
    return { state, view };
  }

  if (healthMode === "paused") {
    return result("paused", initialReplicaPresentationState(), "none", {
      realtimeStatus: "off",
      nextWakeAt: undefined,
    });
  }
  if (healthMode === "error") {
    const retryMs = (runtime?.retryAt ?? 0) - now;
    const retrySeconds = retryMs > 0 ? Math.ceil(retryMs / 1000) : undefined;
    if (retrySeconds) nextWakeAt = earliest(nextWakeAt, now + retryMs - (retrySeconds - 1) * 1000);
    const failedStage = latestRound?.outcome === "error" ? latestRound.failedStage : undefined;
    const macroStep = failedStage && toReplicaMacroStep(failedStage);
    return result("error", base, "error", {
      retrySeconds,
      macroStep,
      stepIndex: macroStep && replicaMacroStepIndex(macroStep),
    });
  }

  const { syncing, confirmed, attachments } = replicaSyncState(runtime);
  const progress =
    runtime?.progress ?? (runtime?.quietCheck ? runtime.checkObservation : undefined);
  const trigger =
    progress?.trigger ?? runtime?.activeTrigger ?? (input.syncingNow ? "manual" : undefined);
  const roundKey = runtime?.roundId ?? runtime?.roundStartedAt ?? progress?.startedAt;
  const prior = prev.roundKey === roundKey ? prev : undefined;
  const startedAt = runtime?.roundStartedAt ?? progress?.startedAt ?? prior?.activeStartedAt ?? now;
  const elapsed = Math.max(0, now - startedAt);
  const timing = REPLICA_PRESENTATION_TIMING;
  // 手动命令的 Promise 会晚于最终状态返回，不能据此重新启动检查。
  const running =
    syncing || (runtime?.phase === "syncing" && runtime.quietCheck) || healthMode === "preparing";
  const substantive = Boolean(
    prior?.substantive ||
    healthMode === "preparing" ||
    input.syncingNow ||
    trigger === "manual" ||
    trigger === "retry" ||
    (progress && progress.stage !== "checking-remote" && progress.stage !== "preparing")
  );
  const active = { ...base, roundKey, activeStartedAt: startedAt, substantive };
  const delayed = running && !substantive && elapsed < timing.quietEnterDelayMs;
  if (delayed) nextWakeAt = earliest(nextWakeAt, startedAt + timing.quietEnterDelayMs);
  if (running && !delayed) {
    const fallback =
      healthMode === "preparing" || (!runtime?.quietCheck && !runtime?.roundId)
        ? "preparing"
        : "checking-remote";
    const desired =
      substantive || (!progress && fallback === "preparing")
        ? toReplicaMacroStep(progress?.stage ?? fallback)
        : "check";
    const until = (prior?.stepShownAt ?? now) + timing.stageMinDwellMs;
    const hold = prior?.shownStep && prior.shownStep !== desired && now < until;
    if (hold) nextWakeAt = earliest(nextWakeAt, until);
    const shownStep = hold ? (prior.shownStep ?? desired) : desired;
    const shownProgress = hold ? prior.shownProgress : progress;
    const stepShownAt = prior?.shownStep === shownStep ? prior.stepShownAt : now;
    const elapsedSeconds =
      elapsed >= timing.slowCheckThresholdMs ? Math.floor(elapsed / 1000) : undefined;
    nextWakeAt = earliest(
      nextWakeAt,
      startedAt +
        (elapsedSeconds === undefined ? timing.slowCheckThresholdMs : (elapsedSeconds + 1) * 1000)
    );
    const pct = progressPercent(shownProgress);
    const mode =
      shownStep === "check" && elapsedSeconds !== undefined
        ? "slow-check"
        : substantive || shownStep !== "check"
          ? "active"
          : "quiet-check";
    return result(
      mode,
      { ...active, shownStep, shownProgress, stepShownAt },
      pct === undefined ? "glide" : "determinate",
      {
        macroStep: shownStep,
        stepIndex: replicaMacroStepIndex(shownStep),
        progress: shownProgress ?? { stage: fallback },
        trigger,
        elapsedSeconds,
        trackPercent: pct ?? 0,
      }
    );
  }

  const state = delayed ? active : base;
  if (confirmed && latestRound?.outcome === "ok") {
    const until = latestRound.finishedAt + timing.doneSettleMs;
    if (now < until && now >= latestRound.finishedAt) {
      nextWakeAt = earliest(nextWakeAt, until);
      return result("settled", state, "determinate", {
        trigger: latestRound.trigger,
        trackPercent: 100,
      });
    }
  }
  if (!confirmed) {
    return result("waiting", state, "none", {
      waitingFor:
        attachments === "failed"
          ? "failed"
          : attachments === "pending"
            ? "attachments"
            : runtime?.pendingLocal
              ? "local"
              : "confirmation",
    });
  }
  if (realtimeStatus === "reconnecting-grace") return result("reconnecting", state, "glide");
  const preparation = runtime?.phase === "idle" && runtime.archivePreparation;
  if (preparation) {
    const elapsed = Math.max(0, now - preparation.startedAt);
    if (elapsed < timing.quietEnterDelayMs)
      nextWakeAt = earliest(nextWakeAt, preparation.startedAt + timing.quietEnterDelayMs);
    else {
      const elapsedSeconds = Math.floor(elapsed / 1000);
      nextWakeAt = earliest(nextWakeAt, preparation.startedAt + (elapsedSeconds + 1) * 1000);
      return result("idle", state, "none", {
        archivePreparation: preparation,
        elapsedSeconds,
      });
    }
  }
  return result("idle", state, "none");
}

export const replicaPresentation = {
  initial: initialReplicaPresentationState,
  step: stepReplicaPresentation,
  same: sameReplicaPresentationState,
};
