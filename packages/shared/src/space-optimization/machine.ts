/**
 * 本地数据库空间优化 —— 纯函数状态机。
 *
 * 核心契约：
 * 1. 未获底层 `receipt` 确认前，绝不进入 `completed` 或宣称数据安全、同步已恢复。
 * 2. 阶段 5/6（核验凭证更新与读写恢复临界区）拒绝停止请求；阶段 1-4 停止请求必须经 `stopping` 等待底层清理回执。
 * 3. 无可靠 `total` 时 `percent` 恒为 `null`，严禁伪造递增百分比。
 * 4. 同一阶段计数连续 >= 8 秒无变化时标记 `isStalled = true`，供 UI 主动解释底层正在执行的扫描任务。
 */

import { formatOptimizationPercent } from "./format";
import {
  isCriticalUnstoppableStage,
  stageIndexOf,
  UNCONFIRMED_RECEIPT,
  type DatabaseSpaceSummary,
  type SpaceOptimizationExceptionKind,
  type SpaceOptimizationPrecheckOutcome,
  type SpaceOptimizationProgressEvent,
  type SpaceOptimizationReceipt,
  type SpaceOptimizationStageIndex,
  type SpaceOptimizationStageKey,
  type SpaceOptimizationTerminalEvent,
  type SpaceOptimizationUnit,
} from "./types";

export const STALL_THRESHOLD_MS = 8_000;

export type SpaceOptimizationPhase =
  | "idle"
  | "prechecking"
  | "ready"
  | "running"
  | "stopping"
  | "completed"
  | "exception";

export interface SpaceOptimizationRunningView {
  stage: SpaceOptimizationStageKey;
  stageIndex: SpaceOptimizationStageIndex;
  taskCode: SpaceOptimizationProgressEvent["taskCode"];
  completed?: number;
  total?: number;
  unit?: SpaceOptimizationUnit;
  /** 仅在有真实 completed/total 时为 0..100，否则为 null */
  percent: number | null;
  elapsedSec: number;
  /** 仅在底层给出可靠估算时存在 */
  estimatedRemainingSec?: number;
  stoppable: boolean;
  confirmingStop: boolean;
  isStalled: boolean;
  stalledSec: number;
}

export interface SpaceOptimizationCompletedView {
  beforeBytes: number;
  afterBytes: number;
  reclaimedBytes: number;
  durationSec: number;
  verifiedTables: number;
  receipt: SpaceOptimizationReceipt;
}

export interface SpaceOptimizationExceptionView {
  reason: SpaceOptimizationExceptionKind;
  beforeBytes: number;
  afterBytes?: number;
  reclaimedBytes?: number;
  reclaimableBytes?: number;
  pendingSyncCount?: number;
  requiredTempBytes?: number;
  availableDiskBytes?: number;
  diagnosticCode?: string;
  receipt: SpaceOptimizationReceipt;
  result?: SpaceOptimizationCompletedView;
}

export interface SpaceOptimizationState {
  databaseName: string;
  dialogOpen: boolean;
  stopFailed?: boolean;
  phase: SpaceOptimizationPhase;
  summary: DatabaseSpaceSummary | null;
  precheck: Extract<SpaceOptimizationPrecheckOutcome, { kind: "ready" }> | null;
  running: SpaceOptimizationRunningView | null;
  completed: SpaceOptimizationCompletedView | null;
  exception: SpaceOptimizationExceptionView | null;
  startedAtMs: number | null;
  lastProgressSignalAtMs: number | null;
}

export function createInitialOptimizationState(databaseName: string): SpaceOptimizationState {
  return {
    databaseName,
    dialogOpen: false,
    phase: "idle",
    summary: null,
    precheck: null,
    running: null,
    completed: null,
    exception: null,
    startedAtMs: null,
    lastProgressSignalAtMs: null,
  };
}

export function isOptimizationBusy(state: SpaceOptimizationState): boolean {
  return state.phase === "running" || state.phase === "stopping";
}

export function applyPrecheckStart(state: SpaceOptimizationState): SpaceOptimizationState {
  if (isOptimizationBusy(state)) {
    return { ...state, dialogOpen: true };
  }
  return {
    ...state,
    dialogOpen: true,
    phase: "prechecking",
    stopFailed: false,
    precheck: null,
    completed: null,
    exception: null,
  };
}

export function applyPrecheckOutcome(
  state: SpaceOptimizationState,
  outcome: SpaceOptimizationPrecheckOutcome
): SpaceOptimizationState {
  if (state.phase !== "prechecking") return state;
  if (outcome.kind === "ready") {
    return {
      ...state,
      phase: "ready",
      precheck: outcome,
      exception: null,
    };
  }
  return {
    ...state,
    phase: "exception",
    precheck: null,
    exception: {
      reason: outcome.reason,
      beforeBytes: outcome.currentBytes,
      reclaimableBytes: outcome.reclaimableBytes,
      pendingSyncCount: outcome.pendingSyncCount,
      requiredTempBytes: outcome.requiredTempBytes,
      availableDiskBytes: outcome.availableDiskBytes,
      receipt: outcome.receipt,
    },
  };
}

export function applyOptimizationStart(
  state: SpaceOptimizationState,
  nowMs: number
): SpaceOptimizationState {
  const initialStage: SpaceOptimizationStageKey = "check-status";
  return {
    ...state,
    dialogOpen: true,
    phase: "running",
    completed: null,
    exception: null,
    startedAtMs: nowMs,
    lastProgressSignalAtMs: nowMs,
    running: {
      stage: initialStage,
      stageIndex: 1,
      taskCode: "scanning-sync-queue",
      percent: null,
      elapsedSec: 0,
      stoppable: true,
      confirmingStop: false,
      isStalled: false,
      stalledSec: 0,
    },
  };
}

export function applyProgressEvent(
  state: SpaceOptimizationState,
  event: SpaceOptimizationProgressEvent,
  nowMs: number
): SpaceOptimizationState {
  if (state.phase !== "running" && state.phase !== "stopping") return state;
  const prev = state.running;
  if (
    prev &&
    (stageIndexOf(event.stage) < prev.stageIndex ||
      (prev.stage === event.stage &&
        prev.taskCode === event.taskCode &&
        prev.total === event.total &&
        event.completed !== undefined &&
        prev.completed !== undefined &&
        event.completed < prev.completed))
  )
    return state;
  if (state.phase === "stopping" && !isCriticalUnstoppableStage(event.stage)) return state;
  const startedAtMs = state.startedAtMs ?? nowMs;
  const signalChanged =
    !prev ||
    prev.stage !== event.stage ||
    prev.taskCode !== event.taskCode ||
    prev.completed !== event.completed ||
    prev.total !== event.total;
  const lastSignal = signalChanged ? nowMs : (state.lastProgressSignalAtMs ?? nowMs);
  const stalledMs = Math.max(0, nowMs - lastSignal);
  const stoppable = state.phase === "running" && !isCriticalUnstoppableStage(event.stage);

  return {
    ...state,
    phase: "running",
    lastProgressSignalAtMs: lastSignal,
    running: {
      stage: event.stage,
      stageIndex: stageIndexOf(event.stage),
      taskCode: event.taskCode,
      completed: event.completed,
      total: event.total,
      unit: event.unit,
      percent: formatOptimizationPercent(event.completed, event.total),
      elapsedSec: Math.max(0, Math.floor((nowMs - startedAtMs) / 1000)),
      estimatedRemainingSec:
        typeof event.estimatedRemainingSec === "number" && event.estimatedRemainingSec >= 0
          ? Math.ceil(event.estimatedRemainingSec)
          : undefined,
      stoppable,
      confirmingStop: stoppable ? (prev?.confirmingStop ?? false) : false,
      isStalled: stalledMs >= STALL_THRESHOLD_MS,
      stalledSec: Math.floor(stalledMs / 1000),
    },
  };
}

export function applyClockTick(
  state: SpaceOptimizationState,
  nowMs: number
): SpaceOptimizationState {
  if ((state.phase !== "running" && state.phase !== "stopping") || !state.running) {
    return state;
  }
  const startedAtMs = state.startedAtMs ?? nowMs;
  const lastSignal = state.lastProgressSignalAtMs ?? nowMs;
  const stalledMs = Math.max(0, nowMs - lastSignal);
  return {
    ...state,
    running: {
      ...state.running,
      elapsedSec: Math.max(0, Math.floor((nowMs - startedAtMs) / 1000)),
      isStalled: state.phase === "running" && stalledMs >= STALL_THRESHOLD_MS,
      stalledSec: Math.floor(stalledMs / 1000),
    },
  };
}

export function applyAskStop(state: SpaceOptimizationState): SpaceOptimizationState {
  if (state.phase !== "running" || !state.running || !state.running.stoppable) {
    return state;
  }
  return {
    ...state,
    running: { ...state.running, confirmingStop: true },
  };
}

export function applyCancelStop(state: SpaceOptimizationState): SpaceOptimizationState {
  if (!state.running || !state.running.confirmingStop) return state;
  return {
    ...state,
    running: { ...state.running, confirmingStop: false },
  };
}

export function applyConfirmStop(state: SpaceOptimizationState): SpaceOptimizationState {
  if (!state.running?.confirmingStop) return state;
  if (state.phase !== "running" || !state.running || !state.running.stoppable) {
    return state;
  }
  return {
    ...state,
    dialogOpen: true,
    phase: "stopping",
    stopFailed: false,
    running: {
      ...state.running,
      stoppable: false,
      confirmingStop: false,
      percent: null,
      estimatedRemainingSec: undefined,
      isStalled: false,
    },
  };
}

/**
 * 终态门卫：严格核验底层 `receipt`。
 * - 三项均确认 → `completed`
 * - 压缩与数据安全已确认，但同步恢复未确认 → 自动降级为 `exception(sync-pending)`
 * - 数据安全或压缩成功未确认而误报 completed → 拒绝显示成功，转入未确认异常态
 */
export function applyTerminalEvent(
  state: SpaceOptimizationState,
  event: SpaceOptimizationTerminalEvent,
  nowMs: number
): SpaceOptimizationState {
  if (event.kind === "completed") {
    const { receipt } = event;
    if (
      receipt?.databaseSafetyConfirmed !== true ||
      receipt.optimizationSucceededConfirmed !== true ||
      ![
        event.beforeBytes,
        event.afterBytes,
        event.reclaimedBytes,
        event.durationSec,
        event.verifiedTables,
      ].every(x => Number.isSafeInteger(x) && x >= 0) ||
      event.verifiedTables < 1 ||
      event.reclaimedBytes !== Math.max(0, event.beforeBytes - event.afterBytes)
    ) {
      return {
        ...state,
        phase: "exception",
        running: null,
        completed: null,
        exception: {
          reason: "unconfirmed",
          beforeBytes: event.beforeBytes,
          receipt: UNCONFIRMED_RECEIPT,
        },
      };
    }
    const nextSummary: DatabaseSpaceSummary = {
      databaseName: state.databaseName,
      currentBytes: event.afterBytes,
      lastOptimizedAt: nowMs,
    };
    if (receipt.syncRecoveryConfirmed !== true) {
      return {
        ...state,
        phase: "exception",
        running: null,
        completed: null,
        summary: nextSummary,
        exception: {
          reason: "sync-pending",
          result: event,
          beforeBytes: event.beforeBytes,
          afterBytes: event.afterBytes,
          reclaimedBytes: event.reclaimedBytes,
          receipt,
        },
      };
    }
    return {
      ...state,
      phase: "completed",
      running: null,
      exception: null,
      summary: nextSummary,
      completed: {
        beforeBytes: event.beforeBytes,
        afterBytes: event.afterBytes,
        reclaimedBytes: event.reclaimedBytes,
        durationSec: event.durationSec,
        verifiedTables: event.verifiedTables,
        receipt,
      },
    };
  }

  return {
    ...state,
    phase: "exception",
    running: null,
    completed: null,
    exception: {
      reason:
        event.receipt?.databaseSafetyConfirmed === true &&
        event.receipt.syncRecoveryConfirmed === true &&
        event.reason === "user-stopped"
          ? "user-stopped"
          : "unconfirmed",
      beforeBytes: event.beforeBytes,
      afterBytes: event.afterBytes,
      reclaimedBytes: event.reclaimedBytes,
      diagnosticCode: event.diagnosticCode,
      receipt: event.receipt ?? UNCONFIRMED_RECEIPT,
    },
  };
}

export function applyCollapseDialog(state: SpaceOptimizationState): SpaceOptimizationState {
  if (state.phase === "stopping" || state.phase === "prechecking") {
    return state;
  }
  if (state.phase === "running") {
    return {
      ...state,
      dialogOpen: false,
      running: state.running ? { ...state.running, confirmingStop: false } : null,
    };
  }
  return { ...state, dialogOpen: false };
}
