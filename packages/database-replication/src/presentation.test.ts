import { describe, expect, it } from "vitest";
import {
  initialReplicaPresentationState,
  REPLICA_PRESENTATION_TIMING,
  stepReplicaPresentation,
  visibleReplicaDevices,
} from "./presentation";

it("确认移除后立即隐藏目标，失败恢复原设备，已移除的旧身份不随同名设备重新出现", () => {
  const runtime = {
    phase: "idle",
    peers: {
      verified: false,
      devices: [
        { actor: "old", name: "手机", current: false, state: "retired" },
        { actor: "new", name: "手机", current: false, state: "active" },
        { actor: "other", name: "平板", current: false, state: "unconfirmed" },
        { actor: "here", name: "电脑", current: true, state: "active" },
      ],
    },
  } as const;
  const visible = (removing?: string) =>
    visibleReplicaDevices(runtime, removing).map(device => device.actor);
  expect(visible("new")).toEqual(["here", "other"]);
  expect(visible()).toEqual(["here", "new", "other"]);
});

it("归档核验单独计时，不占用收发进度，传输和错误优先显示", () => {
  const input = {
    enabled: true,
    registrationPhase: "active" as const,
    autoSyncEnabled: true,
    runtime: {
      phase: "idle" as const,
      lastCheckedAt: 1000,
      archivePreparation: { stage: "verify" as const, startedAt: 2000 },
    },
  };
  const state = initialReplicaPresentationState();
  const { view } = stepReplicaPresentation(state, input, 9500);
  expect(view).toMatchObject({
    activityMode: "idle",
    archivePreparation: { stage: "verify" },
    elapsedSeconds: 7,
    nextWakeAt: 10000,
  });
  expect(view.macroStep).toBeUndefined();
  for (const phase of ["error", "syncing"] as const) {
    const current = stepReplicaPresentation(
      state,
      { ...input, runtime: { ...input.runtime, phase, roundStartedAt: 2000 } },
      9500
    );
    expect(current.view.archivePreparation).toBeUndefined();
    expect(current.view.activityMode).not.toBe("idle");
  }
});

describe("stepReplicaPresentation 防抖动呈现状态机", () => {
  it("400ms 内完成的后台静默检查完全静默，超时后才轻提示并在 3s 后显露真实耗时与进度", () => {
    const start = 10_000;
    const baseInput = {
      enabled: true,
      registrationPhase: "active" as const,
      autoSyncEnabled: true,
      runtime: {
        phase: "syncing" as const,
        quietCheck: true,
        roundStartedAt: start,
        activeTrigger: "poll" as const,
        lastCheckedAt: start - 60_000,
      },
    };

    const s0 = stepReplicaPresentation(initialReplicaPresentationState(), baseInput, start + 150);
    expect(s0.view.healthMode).toBe("healthy");
    expect(s0.view.activityMode).toBe("idle");
    expect(s0.view.trackMode).toBe("none");
    expect(s0.view.nextWakeAt).toBe(start + REPLICA_PRESENTATION_TIMING.quietEnterDelayMs);

    const s1 = stepReplicaPresentation(
      s0.state,
      baseInput,
      start + REPLICA_PRESENTATION_TIMING.quietEnterDelayMs
    );
    expect(s1.view.healthMode).toBe("healthy");
    expect(s1.view.activityMode).toBe("quiet-check");
    expect(s1.view.trackMode).toBe("glide");
    expect(s1.view.elapsedSeconds).toBeUndefined();

    const s2 = stepReplicaPresentation(
      s1.state,
      {
        ...baseInput,
        runtime: {
          ...baseInput.runtime,
          quietCheck: true,
          checkObservation: {
            stage: "checking-remote",
            detail: "diff-local",
            checked: 42,
            checkedTotal: 59,
            startedAt: start,
            trigger: "poll",
          },
        },
      },
      start + 5_000
    );
    expect(s2.view.healthMode).toBe("healthy");
    expect(s2.view.activityMode).toBe("slow-check");
    expect(s2.view.elapsedSeconds).toBe(5);
    expect(s2.view.trackMode).toBe("determinate");
    expect(Math.round(s2.view.trackPercent)).toBe(71);
  });

  it("实质传输阶段满足 500ms 最小驻留，进入无分母的合并阶段停止显示百分比", () => {
    const t0 = 20_000;
    const s0 = stepReplicaPresentation(
      initialReplicaPresentationState(),
      {
        enabled: true,
        registrationPhase: "active",
        autoSyncEnabled: true,
        runtime: {
          phase: "syncing",
          roundStartedAt: t0,
          progress: {
            stage: "downloading-changes",
            completed: 3,
            total: 4,
            startedAt: t0,
            trigger: "manual",
          },
        },
      },
      t0
    );
    expect(s0.view.healthMode).toBe("healthy");
    expect(s0.view.activityMode).toBe("active");
    expect(s0.view.macroStep).toBe("transfer");
    expect(s0.view.trackMode).toBe("determinate");
    expect(s0.view.trackPercent).toBe(75);

    // 200ms 后快速切到 syncing-resources：未满 500ms 驻留期，不立刻抖动切步
    const s1 = stepReplicaPresentation(
      s0.state,
      {
        enabled: true,
        registrationPhase: "active",
        autoSyncEnabled: true,
        runtime: {
          phase: "syncing",
          roundStartedAt: t0,
          progress: { stage: "syncing-resources", completed: 1, total: 2, startedAt: t0 },
        },
      },
      t0 + 200
    );
    expect(s1.view.macroStep).toBe("transfer");
    expect(s1.view.nextWakeAt).toBe(t0 + REPLICA_PRESENTATION_TIMING.stageMinDwellMs);

    const s2 = stepReplicaPresentation(
      s0.state,
      {
        enabled: true,
        registrationPhase: "active",
        autoSyncEnabled: true,
        runtime: {
          phase: "syncing",
          roundStartedAt: t0,
          progress: { stage: "applying", startedAt: t0 },
        },
      },
      t0 + 600
    );
    expect(s2.view.trackMode).toBe("glide");
  });

  it("实时通道短暂重连在 8s 宽限期内不降级，超过 8s 才切入降级态", () => {
    const t0 = 30_000;
    const connected = stepReplicaPresentation(
      initialReplicaPresentationState(),
      {
        enabled: true,
        registrationPhase: "active",
        autoSyncEnabled: true,
        runtime: { phase: "idle", watchState: "connected", lastCheckedAt: t0 },
      },
      t0
    );
    expect(connected.view.realtimeStatus).toBe("connected");

    const reconnecting = stepReplicaPresentation(
      connected.state,
      {
        enabled: true,
        registrationPhase: "active",
        autoSyncEnabled: true,
        runtime: { phase: "idle", watchState: "reconnecting", lastCheckedAt: t0 },
      },
      t0 + 1_000
    );
    expect(reconnecting.view.healthMode).toBe("healthy");
    expect(reconnecting.view.realtimeStatus).toBe("reconnecting-grace");
    expect(reconnecting.view.activityMode).toBe("reconnecting");

    const degraded = stepReplicaPresentation(
      reconnecting.state,
      {
        enabled: true,
        registrationPhase: "active",
        autoSyncEnabled: true,
        runtime: { phase: "idle", watchState: "reconnecting", lastCheckedAt: t0 },
      },
      t0 + 1_000 + REPLICA_PRESENTATION_TIMING.reconnectGraceMs
    );
    expect(degraded.view.realtimeStatus).toBe("degraded");
  });

  it("实质同步完成后展示 1.5s 结果落定，再平滑回到空闲态", () => {
    const finishedAt = 40_000;
    const input = {
      enabled: true,
      registrationPhase: "active" as const,
      autoSyncEnabled: true,
      runtime: {
        phase: "idle" as const,
        lastCheckedAt: finishedAt,
        lastSyncedAt: finishedAt,
        recentRounds: [
          {
            finishedAt,
            trigger: "manual" as const,
            durationMs: 1_200,
            uploaded: 0,
            downloaded: 3,
            attachmentChunks: 1,
            outcome: "ok" as const,
          },
        ],
      },
    };

    const settled = stepReplicaPresentation(
      initialReplicaPresentationState(),
      input,
      finishedAt + 200
    );
    expect(settled.view.activityMode).toBe("settled");
    expect(settled.view.trackMode).toBe("determinate");
    expect(settled.view.trackPercent).toBe(100);
    const awaitingCommand = stepReplicaPresentation(
      settled.state,
      { ...input, syncingNow: true },
      finishedAt + 300
    );
    expect(awaitingCommand.view.activityMode).toBe("settled");
    expect(settled.view.nextWakeAt).toBe(finishedAt + REPLICA_PRESENTATION_TIMING.doneSettleMs);

    const idle = stepReplicaPresentation(
      settled.state,
      input,
      finishedAt + REPLICA_PRESENTATION_TIMING.doneSettleMs + 10
    );
    expect(idle.view.activityMode).toBe("idle");
    expect(idle.view.trackMode).toBe("none");
  });

  it("未确认的待处理数据不能被上一轮成功覆盖", () => {
    for (const runtime of [
      { phase: "waiting" as const, pendingLocal: true },
      { phase: "idle" as const, resources: { pending: 1, examined: 1, failed: [] } },
      { phase: "stopped" as const },
      {
        phase: "idle" as const,
        backlog: { waiting: false, invalid: false, incompatible: false, conflict: true },
      },
    ]) {
      const { view } = stepReplicaPresentation(
        initialReplicaPresentationState(),
        {
          enabled: true,
          runtime: {
            ...runtime,
            lastCheckedAt: 1000,
            recentRounds: [
              {
                trigger: "poll",
                outcome: "ok",
                finishedAt: 1000,
                durationMs: 100,
                uploaded: 1,
                downloaded: 0,
                attachmentChunks: 0,
              },
            ],
          },
        },
        1100
      );
      expect(view.activityMode).toBe("waiting");
      expect(view.pipeline.some(step => step.status === "done")).toBe(false);
    }
  });

  it("传输后短暂复查要驻留，连续下一轮不能继承前一轮的百分比和驻留", () => {
    const first = stepReplicaPresentation(
      initialReplicaPresentationState(),
      {
        enabled: true,
        runtime: {
          phase: "syncing",
          roundId: "a",
          roundStartedAt: 1000,
          progress: { stage: "downloading-changes", completed: 3, total: 4 },
        },
      },
      2000
    );
    const checking = stepReplicaPresentation(
      first.state,
      {
        enabled: true,
        runtime: {
          phase: "syncing",
          roundId: "a",
          roundStartedAt: 1000,
          progress: { stage: "checking-remote", checked: 12, checkedTotal: 12 },
        },
      },
      2050
    );
    expect(checking.view.macroStep).toBe("transfer");
    expect(checking.view.trackPercent).toBe(75);
    const next = stepReplicaPresentation(
      checking.state,
      {
        enabled: true,
        runtime: {
          phase: "syncing",
          roundId: "b",
          roundStartedAt: 2060,
          progress: { stage: "writing-changes" },
        },
      },
      2070
    );
    expect(next.view.progress?.stage).toBe("writing-changes");
    expect(next.view.trackMode).toBe("glide");
  });

  it("未收到新事件时按秒更新重试时间，未知失败步骤不归因到检查", () => {
    const input = { enabled: true, runtime: { phase: "error" as const, retryAt: 6450 } };
    const first = stepReplicaPresentation(initialReplicaPresentationState(), input, 1200);
    expect(first.view.retrySeconds).toBe(6);
    expect(first.view.nextWakeAt).toBe(1450);
    expect(first.view.pipeline.some(step => step.status === "error")).toBe(false);
    const next = stepReplicaPresentation(first.state, input, 1450);
    expect(next.view.retrySeconds).toBe(5);
    expect(stepReplicaPresentation(next.state, input, 6450).view.nextWakeAt).toBeUndefined();
  });
});
