export type SpaceOptimizationStageIndex = 1 | 2 | 3 | 4 | 5 | 6;

export type SpaceOptimizationStageKey =
  | "check-status"
  | "create-backup"
  | "compact-content"
  | "verify-integrity"
  | "update-credentials"
  | "restore-access";

export const SPACE_OPTIMIZATION_STAGES: readonly SpaceOptimizationStageKey[] = [
  "check-status",
  "create-backup",
  "compact-content",
  "verify-integrity",
  "update-credentials",
  "restore-access",
] as const;

/** 阶段 5、6 处于原子切换与核验凭证写入临界区，禁止主动中断以避免触发整库核验重放。 */
export function isCriticalUnstoppableStage(stage: SpaceOptimizationStageKey): boolean {
  return stage === "update-credentials" || stage === "restore-access";
}

export function stageIndexOf(stage: SpaceOptimizationStageKey): SpaceOptimizationStageIndex {
  const index = SPACE_OPTIMIZATION_STAGES.indexOf(stage);
  return ((index >= 0 ? index : 0) + 1) as SpaceOptimizationStageIndex;
}

/** 底层确认回执：每一项事实必须由底层显式置 true，UI 才允许展示对应的安全/成功结论。 */
export interface SpaceOptimizationReceipt {
  /** 底层已确认原始数据库（或校验通过的新库）完整无损，且残留临时副本已清理 */
  databaseSafetyConfirmed: boolean;
  /** 底层已确认压缩副本通过完整性校验并完成受管原子切换 */
  optimizationSucceededConfirmed: boolean;
  /** 底层已确认增量同步核验凭证衔接完成且同步通道已恢复可用 */
  syncRecoveryConfirmed: boolean;
}

export const UNCONFIRMED_RECEIPT: SpaceOptimizationReceipt = {
  databaseSafetyConfirmed: false,
  optimizationSucceededConfirmed: false,
  syncRecoveryConfirmed: false,
};

export type SpaceOptimizationExceptionKind =
  | "no-need"
  | "sync-busy"
  | "disk-full"
  | "unconfirmed"
  | "user-stopped"
  | "interrupted"
  | "integrity-failed"
  | "sync-pending";

/** 数据库日常空间摘要（入口低负担展示） */
export interface DatabaseSpaceSummary {
  databaseName: string;
  currentBytes: number;
  lastOptimizedAt: number | null;
}

/** 优化前检查结果 */
export type SpaceOptimizationPrecheckOutcome =
  | {
      kind: "ready";
      currentBytes: number;
      estimatedReclaimMinBytes: number;
      estimatedReclaimMaxBytes: number;
      requiredTempBytes: number;
      availableDiskBytes: number;
      token: string;
    }
  | {
      kind: "blocked";
      reason: "no-need" | "sync-busy" | "disk-full";
      currentBytes: number;
      reclaimableBytes?: number;
      pendingSyncCount?: number;
      requiredTempBytes?: number;
      availableDiskBytes?: number;
      receipt: SpaceOptimizationReceipt;
    };

export type SpaceOptimizationUnit = "pages" | "records" | "tables" | "batches";

/** 运行中底层上报进度：无可靠总量时省略 completed/total，严禁伪造百分比 */
export interface SpaceOptimizationProgressEvent {
  stage: SpaceOptimizationStageKey;
  taskCode:
    | "scanning-sync-queue"
    | "copying-backup-pages"
    | "compacting-records"
    | "compacting-packets"
    | "verifying-btree"
    | "updating-sync-credentials"
    | "restoring-readwrite";
  completed?: number;
  total?: number;
  unit?: SpaceOptimizationUnit;
  /** 仅在底层基于实测吞吐率算出可靠依据时提供预计剩余秒数 */
  estimatedRemainingSec?: number;
}

/** 优化结束底层上报事件 */
export type SpaceOptimizationTerminalEvent =
  | {
      kind: "completed";
      beforeBytes: number;
      afterBytes: number;
      reclaimedBytes: number;
      durationSec: number;
      verifiedTables: number;
      receipt: SpaceOptimizationReceipt;
    }
  | {
      kind: "exception";
      reason: Exclude<SpaceOptimizationExceptionKind, "no-need" | "sync-busy" | "disk-full">;
      beforeBytes: number;
      afterBytes?: number;
      reclaimedBytes?: number;
      interruptedStage?: SpaceOptimizationStageIndex;
      diagnosticCode?: string;
      receipt: SpaceOptimizationReceipt;
    };

export interface SpaceInspection {
  currentBytes: number;
  lastOptimizedAt: number | null;
  token: string;
  availableDiskBytes: number;
  requiredTempBytes: number;
  reclaimableBytes: number;
  busy: boolean;
  interrupted: boolean;
}

export interface SpaceRequest {
  database: string;
  token: string;
  runId: string;
}

export type SpaceRecoveryResult =
  | "none"
  | "recovered"
  | "deferred"
  | "attention"
  | "attention-retry";

export interface SpaceOptimizationAdapter {
  recover?(request: SpaceRequest, signal: AbortSignal): Promise<SpaceRecoveryResult>;
  inspect(database: string, precheck: boolean): Promise<SpaceInspection>;
  run(
    request: SpaceRequest,
    progress: (event: SpaceOptimizationProgressEvent) => void
  ): Promise<SpaceOptimizationTerminalEvent>;
  stop(request: SpaceRequest): Promise<boolean>;
  retry(request: SpaceRequest): Promise<boolean>;
}
