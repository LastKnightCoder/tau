import type { Disposable, PluginContext } from "./contract";
import type { PluginPermissionState } from "./permissions";
import type { PluginPomodoroSubscriptionOptions } from "./pomodoro";

interface Source<T> {
  context: PluginContext;
  permission: "pomodoro-timer:read" | "pomodoro-audio:read";
  watchPermissions(notify: () => void): (() => void) | undefined;
  watch(notify: () => void): Disposable;
  load(): Promise<T>;
}

export function observePomodoro<T>(
  source: Source<T>,
  listener: (value: T) => void,
  options?: PluginPomodoroSubscriptionOptions
): Disposable {
  const { context, permission } = source;
  context.signal.throwIfAborted();
  const query = () => context.permissions.query(permission);
  let state: PluginPermissionState | undefined;
  let subscription: Disposable | undefined;
  let disposed = false;
  let revision = 0;
  const active = () => !disposed && !context.signal.aborted;

  function report(error: unknown) {
    if (!active()) return;
    if (options?.onError) options.onError(error);
    else console.warn("专注订阅更新失败", error);
  }

  // 每次获准都建立独立的读取队列，撤权前的慢请求不能交付给下一次授权。
  function listen(): Disposable {
    let stopped = false;
    let pending = false;
    let reading = false;
    const current = () => !stopped && active();
    async function refresh() {
      pending = true;
      if (reading || !current()) return;
      reading = true;
      try {
        while (pending && current()) {
          pending = false;
          if ((await query()) !== "granted") return void checkPermission();
          if (!current()) return;
          const value = await source.load();
          if (!current()) return;
          if ((await query()) !== "granted") return void checkPermission();
          if (current()) listener(structuredClone(value));
        }
      } catch (error) {
        if (current()) report(error);
      } finally {
        reading = false;
      }
    }
    const resource = source.watch(() => void refresh());
    void refresh();
    return {
      dispose() {
        stopped = true;
        return resource.dispose();
      },
    };
  }

  async function checkPermission() {
    if (!active()) return;
    const check = ++revision;
    try {
      const next = await query();
      if (!active() || check !== revision || next === state) return;
      void subscription?.dispose();
      subscription = next === "granted" ? listen() : undefined;
      state = next;
      options?.onPermissionChange?.(next);
    } catch (error) {
      if (check === revision) report(error);
    }
  }

  const unwatch = source.watchPermissions(() => void checkPermission());
  void checkPermission();
  return {
    dispose() {
      disposed = true;
      unwatch?.();
      return subscription?.dispose();
    },
  };
}
