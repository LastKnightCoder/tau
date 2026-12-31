import type { createAppForegroundBridge } from "@tau/plugins/environment-host";

type AppLifecycle = ReturnType<typeof createAppForegroundBridge>;
let application: AppLifecycle | undefined;
const DRAIN_MS = 60_000;

export function bindMobileLifecycle(bridge: AppLifecycle) {
  application = bridge;
  return () => {
    if (application === bridge) application = undefined;
  };
}

export function isMobileForeground(owner = globalThis.document) {
  return owner?.visibilityState !== "hidden" && application?.isForeground() !== false;
}

/** 原生宿主同步发布状态变化。独立 Web 页面直接使用文档生命周期。 */
export function observeMobileLifecycle(
  change: (foreground: boolean) => void,
  owner = globalThis.document
) {
  const sync = () => change(isMobileForeground(owner));
  if (application) return application.subscribe(sync);
  const view = owner?.defaultView;
  const hide = () => change(false);
  owner?.addEventListener("visibilitychange", sync);
  view?.addEventListener("pagehide", hide);
  view?.addEventListener("pageshow", sync);
  return () => {
    owner?.removeEventListener("visibilitychange", sync);
    view?.removeEventListener("pagehide", hide);
    view?.removeEventListener("pageshow", sync);
  };
}

/** 普通任务共享首次离开的截止时刻，系统另行授予的时间只属于当次唤醒。 */
export function startBackgroundTask(
  expire: () => void,
  systemBudget?: number,
  hiddenSince = application?.hiddenSince() ?? Date.now()
) {
  const until = systemBudget === undefined ? hiddenSince + DRAIN_MS : Date.now() + systemBudget;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const check = () => {
    if (timer === undefined) return;
    const left = until - Date.now();
    if (left > 0) timer = setTimeout(check, left);
    else {
      timer = undefined;
      expire();
    }
  };
  timer = setTimeout(check, Math.max(0, until - Date.now()));
  return {
    until,
    cancel() {
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
