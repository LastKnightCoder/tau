import { describe, expect, it, onTestFinished, vi } from "vitest";
import type {
  SpaceInspection,
  SpaceOptimizationAdapter,
  SpaceOptimizationProgressEvent,
  SpaceRecoveryResult,
} from "../types";
import {
  applyAskStop,
  applyClockTick,
  applyCollapseDialog,
  applyConfirmStop,
  applyOptimizationStart,
  applyProgressEvent,
  applyTerminalEvent,
  createInitialOptimizationState,
} from "../machine";

describe("space-optimization state machine", () => {
  it("底层未确认同步恢复时不得进入 completed，而是降级为 sync-pending 异常态", () => {
    const running = applyOptimizationStart(createInitialOptimizationState("work"), 1_000);
    const next = applyTerminalEvent(
      running,
      {
        kind: "completed",
        beforeBytes: 1_400_000_000,
        afterBytes: 980_000_000,
        reclaimedBytes: 420_000_000,
        durationSec: 45,
        verifiedTables: 26,
        receipt: {
          databaseSafetyConfirmed: true,
          optimizationSucceededConfirmed: true,
          syncRecoveryConfirmed: false,
        },
      },
      46_000
    );

    expect(next.phase).toBe("exception");
    expect(next.completed).toBeNull();
    expect(next.exception?.reason).toBe("sync-pending");
    expect(next.exception?.receipt.databaseSafetyConfirmed).toBe(true);
    expect(next.exception?.receipt.syncRecoveryConfirmed).toBe(false);
  });

  it("底层未确认数据安全或压缩成功时，即使误报 completed 也拒绝显示成功或安全", () => {
    const running = applyOptimizationStart(createInitialOptimizationState("work"), 1_000);
    const next = applyTerminalEvent(
      running,
      {
        kind: "completed",
        beforeBytes: 1_400_000_000,
        afterBytes: 980_000_000,
        reclaimedBytes: 420_000_000,
        durationSec: 45,
        verifiedTables: 26,
        receipt: {
          databaseSafetyConfirmed: false,
          optimizationSucceededConfirmed: true,
          syncRecoveryConfirmed: true,
        },
      },
      46_000
    );

    expect(next.phase).toBe("exception");
    expect(next.completed).toBeNull();
    expect(next.exception?.receipt.databaseSafetyConfirmed).toBe(false);
  });

  it("阶段 1-4 请求停止后先停留在 stopping 且禁止收起，直到收到清理确认才结束", () => {
    let state = applyOptimizationStart(createInitialOptimizationState("work"), 1_000);
    state = applyProgressEvent(
      state,
      {
        stage: "compact-content",
        taskCode: "compacting-records",
        completed: 500,
        total: 1000,
        unit: "records",
      },
      5_000
    );
    expect(state.running?.percent).toBe(50);

    state = applyAskStop(state);
    expect(state.running?.confirmingStop).toBe(true);

    state = applyConfirmStop(state);
    expect(state.phase).toBe("stopping");
    expect(state.running?.percent).toBeNull();

    // 清理确认完成前不允许将弹窗收起隐藏
    expect(applyCollapseDialog(state).dialogOpen).toBe(true);
  });

  it("进入阶段 5/6 核验凭证切换临界区后自动取消未决停止确认并拒绝新停止请求", () => {
    let state = applyOptimizationStart(createInitialOptimizationState("work"), 1_000);
    state = applyAskStop(state);
    expect(state.running?.confirmingStop).toBe(true);

    state = applyProgressEvent(
      state,
      { stage: "update-credentials", taskCode: "updating-sync-credentials" },
      10_000
    );
    expect(state.running?.stoppable).toBe(false);
    expect(state.running?.confirmingStop).toBe(false);
    expect(applyAskStop(state).running?.confirmingStop).toBe(false);
    expect(applyConfirmStop(state).phase).toBe("running");
  });

  it("无可靠总量时 percent 保持 null，且连续 8 秒无计数变化时置位 isStalled 并在新进度到达后解除", () => {
    let state = applyOptimizationStart(createInitialOptimizationState("work"), 1_000);
    state = applyProgressEvent(
      state,
      { stage: "verify-integrity", taskCode: "verifying-btree" },
      2_000
    );
    expect(state.running?.percent).toBeNull();
    expect(state.running?.isStalled).toBe(false);

    state = applyClockTick(state, 9_500);
    expect(state.running?.isStalled).toBe(false);

    state = applyClockTick(state, 10_200);
    expect(state.running?.isStalled).toBe(true);
    expect(state.running?.stalledSec).toBe(8);

    state = applyProgressEvent(
      state,
      { stage: "update-credentials", taskCode: "updating-sync-credentials" },
      11_000
    );
    expect(state.running?.isStalled).toBe(false);
  });
});

it("切换凭证后迟到的压缩进度不能恢复停止入口，未二次确认不能停止", () => {
  const initial = applyOptimizationStart(createInitialOptimizationState("work"), 100);
  expect(applyConfirmStop(initial).phase).toBe("running");
  const locked = applyProgressEvent(
    initial,
    { stage: "restore-access", taskCode: "restoring-readwrite" },
    500
  );
  const late = applyProgressEvent(
    locked,
    { stage: "compact-content", taskCode: "compacting-records" },
    700
  );
  expect(late.running?.stoppable).toBe(false);
  expect(late.running?.stage).toBe("restore-access");
});

it("未确认安全和同步状态的停止回执不能作为已回退处理", () => {
  const running = applyOptimizationStart(createInitialOptimizationState("work"), 1);
  const stopped = applyTerminalEvent(
    running,
    {
      kind: "exception",
      reason: "user-stopped",
      beforeBytes: 2048,
      receipt: {
        databaseSafetyConfirmed: true,
        optimizationSucceededConfirmed: false,
        syncRecoveryConfirmed: false,
      },
    },
    2
  );
  expect(stopped.exception?.reason).toBe("unconfirmed");
});

function adapter(
  tasks: Array<(event: SpaceOptimizationProgressEvent) => void> = []
): SpaceOptimizationAdapter {
  return {
    async inspect() {
      return {
        currentBytes: 5000,
        lastOptimizedAt: null,
        token: "token",
        requiredTempBytes: 3000,
        availableDiskBytes: 6000,
        reclaimableBytes: 1000,
        busy: false,
        interrupted: false,
      };
    },
    async run(_, progress) {
      tasks.push(progress);
      return {
        kind: "completed",
        beforeBytes: 5000,
        afterBytes: 3800,
        reclaimedBytes: 1200,
        verifiedTables: 9,
        durationSec: 87,
        receipt: {
          databaseSafetyConfirmed: true,
          optimizationSucceededConfirmed: true,
          syncRecoveryConfirmed: false,
        },
      };
    },
    async stop() {
      return false;
    },
    async retry() {
      return true;
    },
  };
}

it("收起时仍交付结果，凭证重试使用原统计，迟到回调不能修改新任务", async () => {
  const runtime = await import("../runtime");
  const tasks: Array<(event: SpaceOptimizationProgressEvent) => void> = [];
  const key = "runtime";
  const get = () => runtime.getSpaceOptimizationState(key);
  runtime.registerSpaceOptimizationAdapter(adapter(tasks));
  await runtime.openSpaceOptimizationPrecheck(key);
  runtime.startSpaceOptimization(key);
  runtime.collapseSpaceOptimizationDialog(key);
  await vi.waitFor(() => expect(get().exception?.reason).toBe("sync-pending"));
  expect(get().dialogOpen).toBe(true);
  await runtime.retrySpaceOptimizationSync(key);
  expect(get().completed).toMatchObject({ durationSec: 87, verifiedTables: 9 });
  await runtime.openSpaceOptimizationPrecheck(key);
  runtime.startSpaceOptimization(key);
  tasks[0]!({ stage: "restore-access", taskCode: "restoring-readwrite" });
  expect(get().running?.stage).toBe("check-status");
  await vi.waitFor(() => expect(get().phase).toBe("exception"));
});

function pendingReply<T>() {
  let reply!: (value: T) => void;
  const result = new Promise<T>(resolve => {
    reply = resolve;
  });
  return { result, reply };
}

async function recoverySession() {
  const runtime = await import("../runtime");
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  vi.useFakeTimers();
  const key = "active";
  const host = adapter();
  const info = await host.inspect(key, false);
  const inspect = vi.fn(async () => ({ ...info }));
  const recover = vi.fn<NonNullable<SpaceOptimizationAdapter["recover"]>>();
  const run = vi.fn(host.run);
  runtime.registerSpaceOptimizationAdapter({ ...host, inspect, recover, run });
  const disposers: Array<() => void> = [];
  const watch = (database = key) => {
    const dispose = runtime.watchSpaceRecovery(database);
    disposers.push(dispose);
    return dispose;
  };
  onTestFinished(() => {
    for (const dispose of disposers) dispose();
    hidden.mockRestore();
    vi.useRealTimers();
  });
  return {
    runtime,
    key,
    watch,
    hidden,
    info,
    inspect,
    recover,
    run,
    state: () => runtime.getSpaceOptimizationState(key),
  };
}

it("延迟检查活动库，忙时自动重试，无法确认时只提示并保留未确认状态", async () => {
  const { watch, info, recover, run, inspect, state, key } = await recoverySession();
  info.busy = true;
  recover.mockResolvedValueOnce("deferred").mockResolvedValueOnce("attention");
  watch();
  expect(inspect).not.toHaveBeenCalled();
  await vi.advanceTimersToNextTimerAsync();
  expect(recover).not.toHaveBeenCalled();
  info.busy = false;
  await vi.advanceTimersToNextTimerAsync();
  expect(recover.mock.calls[0]?.[0]).toMatchObject({ database: key, token: info.token });
  expect(state().exception).toBeNull();
  await vi.advanceTimersToNextTimerAsync();
  expect(state()).toMatchObject({
    dialogOpen: false,
    completed: null,
    exception: {
      reason: "interrupted",
      bannerDismissed: false,
      receipt: {
        databaseSafetyConfirmed: false,
        optimizationSucceededConfirmed: false,
        syncRecoveryConfirmed: false,
      },
    },
  });
  recover.mockImplementationOnce(async () => {
    info.currentBytes = 2300;
    return "recovered";
  });
  watch();
  await vi.advanceTimersToNextTimerAsync();
  expect(state()).toMatchObject({
    phase: "idle",
    dialogOpen: false,
    exception: null,
    summary: { currentBytes: 2300 },
  });
  expect(run).not.toHaveBeenCalled();
});

it("输入中止核验，后台不重启，回到前台后只接收下一轮结果", async () => {
  const { watch, recover, hidden, state } = await recoverySession();
  const pending = pendingReply<SpaceRecoveryResult>();
  recover.mockReturnValueOnce(pending.result).mockResolvedValueOnce("attention");
  watch();
  await vi.advanceTimersToNextTimerAsync();
  document.dispatchEvent(new Event("input"));
  expect(recover.mock.calls[0]?.[1].aborted).toBe(true);
  hidden.mockReturnValue(true);
  document.dispatchEvent(new Event("visibilitychange"));
  pending.reply("attention");
  await vi.runOnlyPendingTimersAsync();
  expect(state().exception).toBeNull();
  expect(recover).toHaveBeenCalledTimes(1);
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersToNextTimerAsync();
  expect(state().exception?.reason).toBe("interrupted");
});

it("同名库重新打开后，旧核验和摘要迟到都不能覆盖新库", async () => {
  const { runtime, key, watch, recover, info, inspect, state } = await recoverySession();
  const pending = pendingReply<SpaceRecoveryResult>();
  const stale = pendingReply<SpaceInspection>();
  const oldInfo = { ...info, interrupted: true };
  recover.mockReturnValueOnce(pending.result).mockResolvedValueOnce("none");
  const close = watch();
  await vi.advanceTimersToNextTimerAsync();
  inspect.mockReturnValueOnce(stale.result);
  const refresh = runtime.refreshSpaceOptimizationSummary(key);
  close();
  expect(recover.mock.calls[0]?.[1].aborted).toBe(true);
  watch("another")();
  info.token = "reopened";
  info.currentBytes = 7900;
  watch();
  await vi.advanceTimersToNextTimerAsync();
  expect(recover.mock.calls[1]?.[0]).toMatchObject({ database: key, token: "reopened" });
  pending.reply("attention");
  stale.reply(oldInfo);
  await refresh;
  await vi.advanceTimersByTimeAsync(0);
  expect(state()).toMatchObject({
    phase: "idle",
    exception: null,
    summary: { currentBytes: 7900 },
  });
});

it("手动优化抢占恢复，迟到的清理结果不能清掉待重试的同步凭据", async () => {
  const { runtime, key, watch, recover, state } = await recoverySession();
  const pending = pendingReply<SpaceRecoveryResult>();
  recover.mockReturnValueOnce(pending.result);
  watch();
  await vi.advanceTimersToNextTimerAsync();
  await runtime.openSpaceOptimizationPrecheck(key);
  expect(recover.mock.calls[0]?.[1].aborted).toBe(true);
  expect(state().phase).toBe("ready");
  runtime.startSpaceOptimization(key);
  await vi.advanceTimersByTimeAsync(0);
  expect(state().exception?.reason).toBe("sync-pending");
  pending.reply("recovered");
  await vi.advanceTimersByTimeAsync(0);
  expect(state().exception?.reason).toBe("sync-pending");
  expect(await runtime.retrySpaceOptimizationSync(key)).toBe(true);
  expect(state().completed?.receipt.syncRecoveryConfirmed).toBe(true);
});

it("手动预检打开时暂停后台任务，收起后可继续自动恢复", async () => {
  const { runtime, key, watch, recover, info, run, state } = await recoverySession();
  recover.mockImplementationOnce(async () => {
    info.currentBytes = 2100;
    return "recovered";
  });
  watch();
  await runtime.openSpaceOptimizationPrecheck(key);
  expect(state()).toMatchObject({ phase: "ready", dialogOpen: true });
  await vi.advanceTimersToNextTimerAsync();
  expect(recover).not.toHaveBeenCalled();
  runtime.collapseSpaceOptimizationDialog(key);
  await vi.advanceTimersToNextTimerAsync();
  expect(state()).toMatchObject({
    dialogOpen: false,
    summary: { currentBytes: 2100 },
    exception: null,
  });
  expect(run).not.toHaveBeenCalled();
});

it("风险和暂忙同时出现时先提醒并继续重试，暂忙解除后仍保留未解决的提醒", async () => {
  const { watch, info, recover, state } = await recoverySession();
  recover.mockResolvedValueOnce("attention-retry").mockResolvedValueOnce("attention");
  watch();
  await vi.advanceTimersToNextTimerAsync();
  expect(state()).toMatchObject({
    dialogOpen: false,
    exception: { reason: "interrupted", bannerDismissed: false },
  });
  info.currentBytes = 3600;
  await vi.advanceTimersToNextTimerAsync();
  expect(state()).toMatchObject({
    dialogOpen: false,
    summary: { currentBytes: 3600 },
    exception: { reason: "interrupted", receipt: { databaseSafetyConfirmed: false } },
  });
});
