import { createContext, useContext, useMemo, useSyncExternalStore } from "react";
import type { Disposable, PluginContext } from "./contract";
import type { PluginPermissionState } from "./permissions";
import type { PluginPomodoroTimer } from "./pomodoro";

const TimerContext = createContext<PluginContext | null>(null);
export const PluginPomodoroProvider = TimerContext.Provider;

export interface PluginPomodoroTimerState {
  readonly permission: PluginPermissionState | undefined;
  /** undefined 表示尚无可用快照，null 表示当前空闲。 */
  readonly current: PluginPomodoroTimer | null | undefined;
  readonly error?: unknown;
}

const initial: PluginPomodoroTimerState = { permission: undefined, current: undefined };

function sample(timer: PluginPomodoroTimer): PluginPomodoroTimer {
  const sampledAt = Date.now();
  const elapsed = Math.max(0, sampledAt - timer.sampledAt);
  const delta = timer.remainingMs === null ? elapsed : Math.min(elapsed, timer.remainingMs);
  return {
    ...timer,
    sampledAt,
    elapsedMs: timer.elapsedMs + delta,
    remainingMs: timer.remainingMs === null ? null : timer.remainingMs - delta,
  };
}

function createTimerStore(context: PluginContext) {
  let state = initial;
  const getSnapshot = () => state;

  function subscribe(notify: () => void) {
    const { signal } = context;
    let subscription: Disposable | undefined;
    let tick: ReturnType<typeof setInterval> | undefined;

    function publish(next: PluginPomodoroTimerState) {
      state = next;
      notify();
    }
    function stopClock() {
      clearInterval(tick);
      tick = undefined;
    }
    function update(current: PluginPomodoroTimer | null) {
      stopClock();
      const show = (value: PluginPomodoroTimer | null) =>
        publish({ permission: "granted", current: value });
      if (current?.state !== "running") return show(current);
      // 每次都从宿主采样时刻计算，后台节流不累积误差，到点后等待宿主切换阶段。
      const refresh = () => {
        const next = sample(current);
        if (next.remainingMs === 0) stopClock();
        show(next);
      };
      tick = setInterval(refresh, 1000);
      refresh();
    }
    function onError(error: unknown) {
      stopClock();
      publish({ permission: state.permission, current: undefined, error });
    }
    function clear() {
      stopClock();
      void subscription?.dispose();
      state = initial;
    }
    function abort() {
      clear();
      notify();
    }
    if (!signal.aborted) {
      signal.addEventListener("abort", abort, { once: true });
      try {
        subscription = context.pomodoro.timer.subscribe(update, {
          onPermissionChange(permission) {
            stopClock();
            publish({ permission, current: undefined });
          },
          onError,
        });
      } catch (error) {
        onError(error);
      }
    }
    return () => {
      signal.removeEventListener("abort", abort);
      clear();
    };
  }
  return { subscribe, getSnapshot };
}

/** 在插件组件作用域内跟随当前计时和读取权限，不自动请求授权。 */
export function usePomodoroTimer(): PluginPomodoroTimerState {
  const context = useContext(TimerContext);
  const store = useMemo(() => {
    if (!context) throw new Error("请在插件页面中使用 usePomodoroTimer");
    return createTimerStore(context);
  }, [context]);
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
