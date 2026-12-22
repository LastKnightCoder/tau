// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { PluginPomodoroProvider } from "../environment";
import {
  createMemoryStorage,
  PluginHost,
  type PomodoroPort,
  type PomodoroSessionRow,
} from "../host";
import {
  definePlugin,
  PluginPermissionError,
  usePomodoroTimer,
  type PluginPomodoroTimerState,
  type PluginContext,
  type PluginPermission,
} from "../index";

const active: PomodoroSessionRow & { boundTitle: string } = {
  id: 2,
  createTime: 1,
  updateTime: 3,
  presetId: 5,
  startTime: 2,
  expectedMs: 1500000,
  focusMs: 0,
  status: "running",
  pauseCount: 0,
  pauseTotalMs: 0,
  pauses: [],
  boundTitle: "私人待办",
  boundTodoId: 8,
  cycle: { cycleId: 1, round: 1, rounds: 4, phase: "focus", waiting: { next: "break" } },
};
async function setup(keys: PluginPermission[], port: Partial<PomodoroPort>) {
  const grants = new Set(keys);
  const permissionsChanged = new Set<() => void>();
  let context!: PluginContext;
  const host = new PluginHost({
    workspaceId: "fixture",
    storage: createMemoryStorage(),
    permissions: {
      subscribe: listener => {
        permissionsChanged.add(listener);
        return () => permissionsChanged.delete(listener);
      },
      query: async (_ctx, key) => (grants.has(key) ? "granted" : "denied"),
      request: async () => false,
      ensure: async (_ctx, _plugin, required) => {
        const missing = required.find(key => !grants.has(key));
        if (missing) throw new PluginPermissionError(missing, "denied");
      },
    },
    pomodoro: {
      capabilities: { mini: false, immersive: false, backgroundAudio: false },
      bind: () => port as PomodoroPort,
    },
  });
  host.registerTrusted({
    ...definePlugin({
      id: "test.pomodoro",
      name: "专注",
      version: "1.0.0",
      create: () => ({
        activate(ctx) {
          context = ctx;
        },
      }),
    }),
    permissions: keys,
  });
  await host.enable("test.pomodoro");
  function setRead(allowed: boolean) {
    if (allowed) grants.add("pomodoro-timer:read");
    else grants.delete("pomodoro-timer:read");
    permissionsChanged.forEach(notify => notify());
  }
  return { api: context.pomodoro, grants, context, setRead, host };
}

it("只读计时能显示等待阶段，不能取得关联、预设或修改本机计时", async () => {
  const { api } = await setup(["pomodoro-timer:read"], { active: async () => active });
  const snapshot = await api.timer.get();
  expect(snapshot).toMatchObject({
    state: "waiting",
    phase: "focus",
    nextPhase: "break",
    remainingMs: 0,
    endsAt: null,
  });
  expect(snapshot).not.toHaveProperty("boundTitle");
  expect(snapshot).not.toHaveProperty("boundTodoId");
  expect(snapshot).not.toHaveProperty("presetId");
  await expect(api.timer.get({ includePreset: true })).rejects.toMatchObject({
    reason: "undeclared",
  });
  if (!snapshot) throw new Error("缺少计时快照");
  await expect(api.timer.stop(snapshot)).rejects.toMatchObject({
    reason: "undeclared",
  });
});
it("撤回权限后不交付已在途的计时快照", async () => {
  let resolve!: (row: PomodoroSessionRow) => void;
  const waiting = new Promise<PomodoroSessionRow>(done => {
    resolve = done;
  });
  const read = vi.fn(() => waiting);
  const { api, grants } = await setup(["pomodoro-timer:read"], { active: read });
  const result = api.timer.get();
  await vi.waitFor(() => expect(read).toHaveBeenCalled());
  grants.clear();
  resolve(active);
  await expect(result).rejects.toMatchObject({
    permission: "pomodoro-timer:read",
    reason: "denied",
  });
});
it("可结束用户启动的等待阶段，上一轮的结束请求不会结束新阶段", async () => {
  let current: PomodoroSessionRow | null = active;
  const { api } = await setup(["pomodoro-timer:read", "pomodoro-timer:write"], {
    active: async () => current,
    control: async () => {
      current = null;
      return null;
    },
  });
  const previous = await api.timer.get();
  if (!previous) throw new Error("缺少上一轮计时");
  current = { ...active, id: 4, updateTime: 5 };
  await expect(api.timer.stop(previous)).rejects.toMatchObject({ name: "PluginConflictError" });
  const latest = await api.timer.get();
  if (!latest) throw new Error("旧快照结束了新阶段");
  expect(latest.state).toBe("waiting");
  await expect(api.timer.stop(latest)).resolves.toBe("noFocus");
  expect(await api.timer.get()).toBeNull();
});
it("汇总授权不能查询任意时间片或历史，明细授权不能单独读取备注", async () => {
  const { api } = await setup(["pomodoro-stats:read"], {});
  await expect(
    api.stats.summary({ fromDay: "2026-03-02T01:00", toDay: "2026-03-03" })
  ).rejects.toThrow();
  await expect(api.sessions.query()).rejects.toMatchObject({ reason: "undeclared" });
  const history = await setup(["pomodoro-sessions:read"], {});
  await expect(history.api.sessions.listNotes("1")).rejects.toMatchObject({
    permission: "calendar:read",
    reason: "undeclared",
  });
});

it("用预设写入结果启动，连续控制只接受上一次操作返回的版本", async () => {
  let row: PomodoroSessionRow | null = null;
  const { api } = await setup(
    ["pomodoro-presets:write", "pomodoro-presets:read", "pomodoro-timer:write"],
    {
      write: async () => ({ id: 5, createTime: 100, updateTime: 101 }),
      control: async request => {
        if (request.action === "start") {
          if (request.presetId !== 5 || request.expectedPresetRevision !== "100:101")
            throw new Error("POMODORO_CONFLICT");
          return (row = { ...active, cycle: null });
        }
        if (
          !row ||
          request.check.run !== row.createTime ||
          request.check.phaseId !== row.id ||
          request.check.updated !== row.updateTime
        )
          throw new Error("POMODORO_CONFLICT");
        return (row = { ...row, updateTime: row.updateTime + 1 });
      },
    }
  );
  const preset = await api.presets.create({ name: "阅读", mode: "countup" });
  const run = await api.timer.start(preset);
  const paused = await api.timer.pause(run);
  await expect(api.timer.resume(run)).rejects.toMatchObject({ name: "PluginConflictError" });
  const resumed = await api.timer.resume(paused);
  expect(resumed.runId).toBe(run.runId);
  expect(resumed.revision).not.toBe(paused.revision);
});

it("今日汇总按本地午夜划分并在跨日后重新计算", async () => {
  vi.useFakeTimers();
  try {
    const midnight = new Date(2026, 2, 9).getTime();
    const { api } = await setup(["pomodoro-stats:read"], {
      totals: async ranges =>
        ranges.map(({ from = 0, to = Infinity }) => {
          const count = [midnight - 1, midnight, midnight + 1].filter(
            t => from <= t && t < to
          ).length;
          return { count, focusMs: count * 60000 };
        }),
    });
    vi.setSystemTime(midnight - 1);
    expect(await api.stats.today()).toEqual({ count: 1, focusMs: 60000 });
    vi.setSystemTime(midnight);
    expect(await api.stats.today()).toEqual({ count: 2, focusMs: 120000 });
  } finally {
    vi.useRealTimers();
  }
});

it("重新授权后丢弃上次授权期间未完成的读取，空闲和拒绝不同", async () => {
  let resolve!: (row: PomodoroSessionRow) => void;
  const waiting = new Promise<PomodoroSessionRow>(done => {
    resolve = done;
  });
  let first = true;
  const { api, setRead } = await setup(["pomodoro-timer:read"], {
    active: async () => {
      if (!first) return null;
      first = false;
      return waiting;
    },
    subscribe: () => ({ dispose: vi.fn() }),
  });
  const received: unknown[] = [];
  const subscription = api.timer.subscribe(snapshot => received.push(snapshot), {
    onPermissionChange: state => received.push(state),
  });
  await vi.waitFor(() => expect(first).toBe(false));
  setRead(false);
  await vi.waitFor(() => expect(received).toEqual(["granted", "denied"]));
  setRead(true);
  await vi.waitFor(() => expect(received.at(-1)).toBeNull());
  await act(async () => resolve(active));
  expect(received).toEqual(["granted", "denied", "granted", null]);
  await subscription.dispose();
});

it("页面时钟本地走时，到零等待宿主，暂停和撤权立即停止显示更新", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const root = createRoot(document.createElement("div"));
  try {
    let row: PomodoroSessionRow = {
      ...active,
      cycle: null,
      startTime: Date.now(),
      expectedMs: 1500,
    };
    let refresh: () => void = () => {
      throw new Error("尚未订阅");
    };
    const { context, setRead, host } = await setup(["pomodoro-timer:read"], {
      active: async () => row,
      subscribe: (_kind, notify) => {
        refresh = notify;
        return { dispose: vi.fn() };
      },
    });
    setRead(false);
    let view!: PluginPomodoroTimerState;
    const View = () => {
      view = usePomodoroTimer();
      return null;
    };
    await act(async () =>
      root.render(createElement(PluginPomodoroProvider, { value: context }, createElement(View)))
    );
    expect(view).toMatchObject({ permission: "denied", current: undefined });
    await act(async () => setRead(true));
    expect(view.current?.remainingMs).toBe(1500);
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(view.current?.remainingMs).toBe(500);
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(view.current).toMatchObject({ state: "running", remainingMs: 0, elapsedMs: 1500 });
    row = { ...row, startTime: Date.now(), expectedMs: null };
    await act(async () => refresh());
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(view.current).toMatchObject({ elapsedMs: 2000, remainingMs: null });
    row = { ...row, status: "paused", pauses: [{ start: Date.now() }] };
    await act(async () => refresh());
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(view.current).toMatchObject({ state: "paused", elapsedMs: 2000 });
    await act(async () => setRead(false));
    expect(view).toMatchObject({ permission: "denied", current: undefined });
    await act(async () => setRead(true));
    await act(async () => host.disable("test.pomodoro"));
    expect(view.current).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("预设和专注记录即使同号同版本也不能互相替代，修正记录后按新版本删除", async () => {
  const row = { ...active, status: "completed" as const, endTime: 600002 };
  const writes: string[] = [];
  const { api } = await setup(
    [
      "pomodoro-sessions:read",
      "pomodoro-sessions:write",
      "pomodoro-sessions:delete",
      "pomodoro-presets:delete",
    ],
    {
      history: async () => [row],
      write: async request => {
        if (request.action === "create" || request.action === "reorder")
          throw new Error("操作不适用");
        if (request.id !== row.id || request.revision !== "1:" + row.updateTime)
          throw new Error("POMODORO_CONFLICT");
        writes.push(request.action);
        row.updateTime++;
        return row;
      },
    }
  );
  const [record] = (await api.sessions.query()).items;
  // @ts-expect-error JavaScript 插件可能将记录误传给预设接口。
  await expect(api.presets.delete(record)).rejects.toThrow();
  const updated = await api.sessions.updateDuration(record, 300000);
  await expect(api.sessions.delete(record)).rejects.toMatchObject({ name: "PluginConflictError" });
  await api.sessions.delete(updated);
  expect(writes).toEqual(["duration", "deleteSession"]);
});

it("预设提交后撤权明确提示已提交，未获授权的下一次创建不会写入", async () => {
  let commits = 0;
  const { api, grants } = await setup(["pomodoro-presets:write"], {
    write: async () => {
      commits++;
      grants.clear();
      return { id: 5, createTime: 100, updateTime: 100 };
    },
  });
  const create = () => api.presets.create({ name: "阅读", mode: "countup" });
  await expect(create()).rejects.toMatchObject({ name: "PluginPomodoroError", code: "committed" });
  await expect(create()).rejects.toMatchObject({ name: "PluginPermissionError", reason: "denied" });
  expect(commits).toBe(1);
});

it("确认放弃时跨过五分钟，停止命令保留用户选择", async () => {
  vi.useFakeTimers();
  try {
    const row = { ...active, cycle: null, expectedMs: null, startTime: Date.now() - 299000 };
    const { api } = await setup(["pomodoro-timer:read", "pomodoro-timer:write"], {
      active: async () => row,
      confirm: async () => {
        vi.advanceTimersByTime(3000);
        return true;
      },
      control: async request => (request.action === "stop" && request.discard ? null : row),
    });
    const timer = await api.timer.get();
    if (!timer) throw new Error("缺少活动计时");
    await expect(api.timer.stop(timer)).resolves.toBe("discarded");
  } finally {
    vi.useRealTimers();
  }
});

it.each(["POMODORO_PRESET_ARCHIVED", "POMODORO_PRESET_NOT_FOUND", "POMODORO_CONFLICT"])(
  "启动时预设过期，宿主返回 %s 都提示重新读取",
  async reason => {
    const { api } = await setup(["pomodoro-presets:read", "pomodoro-timer:write"], {
      control: async () => {
        throw new Error(reason);
      },
    });
    await expect(
      api.timer.start({ kind: "preset", id: "1", revision: "1:2" })
    ).rejects.toMatchObject({ name: "PluginConflictError" });
  }
);
