import type { SpaceRecoveryResult } from "./types";

const QUIET_MS = 30_000;
const MAX_RETRY_MS = 5 * 60_000;

/** 每次激活只检查一次。短暂争用退避，输入、后台和切库先取消旧任务。 */
export function scheduleSpaceRecovery(run: (signal: AbortSignal) => Promise<SpaceRecoveryResult>) {
  const page = globalThis.document;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: AbortController | undefined;
  let delay = QUIET_MS;
  const pointers = new Set<number>();
  const inputs = ["keydown", "input", "wheel", "touchstart"] as const;
  const gestures = ["pointerdown", "pointerup", "pointercancel"] as const;

  function schedule() {
    clearTimeout(timer);
    if (!disposed && !active && !page?.hidden) timer = setTimeout(attempt, delay);
  }
  function yieldToActivity() {
    active?.abort();
    delay = QUIET_MS;
    schedule();
  }
  function pointer(event: PointerEvent) {
    if (event.type === "pointerdown") pointers.add(event.pointerId);
    else pointers.delete(event.pointerId);
    yieldToActivity();
  }
  function visibility() {
    pointers.clear();
    yieldToActivity();
  }
  function dispose() {
    disposed = true;
    clearTimeout(timer);
    active?.abort();
    for (const name of inputs) page?.removeEventListener(name, yieldToActivity, true);
    for (const name of gestures) page?.removeEventListener(name, pointer, true);
    page?.removeEventListener("visibilitychange", visibility);
    page?.defaultView?.removeEventListener("blur", visibility);
  }
  async function attempt() {
    if (disposed || page?.hidden || active) return;
    if (pointers.size) return;
    const task = new AbortController();
    active = task;
    const result = await run(task.signal).catch(() => "deferred");
    active = undefined;
    if (disposed) return;
    if (!task.signal.aborted && result !== "deferred" && result !== "attention-retry") {
      dispose();
      return;
    }
    if (!task.signal.aborted) delay = Math.min(delay * 2, MAX_RETRY_MS);
    schedule();
  }

  function start() {
    disposed = false;
    delay = QUIET_MS;
    for (const name of inputs)
      page?.addEventListener(name, yieldToActivity, { capture: true, passive: true });
    for (const name of gestures)
      page?.addEventListener(name, pointer, { capture: true, passive: true });
    page?.addEventListener("visibilitychange", visibility);
    page?.defaultView?.addEventListener("blur", visibility);
    schedule();
  }
  start();
  return { dispose, yieldToActivity, start };
}
