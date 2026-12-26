import { useEffect, useSyncExternalStore } from "react";
import { scheduleSpaceRecovery } from "./recovery";
import {
  applyAskStop,
  applyCancelStop,
  applyClockTick,
  applyCollapseDialog,
  applyConfirmStop,
  applyOptimizationStart,
  applyPrecheckOutcome,
  applyPrecheckStart,
  applyProgressEvent,
  applyTerminalEvent,
  createInitialOptimizationState,
  isOptimizationBusy,
  type SpaceOptimizationState,
} from "./machine";
import {
  UNCONFIRMED_RECEIPT,
  type SpaceOptimizationAdapter,
  type SpaceRequest,
  type SpaceOptimizationTerminalEvent,
} from "./types";

let adapter: SpaceOptimizationAdapter;
const states = new Map<string, SpaceOptimizationState>();
const listeners = new Set<() => void>();
const requests = new Map<string, SpaceRequest>();
const pending = new Map<string, object>();
const recoveries = new Map<string, ReturnType<typeof scheduleSpaceRecovery>>();

async function waitForReply<T>(task: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error("SPACE_NO_REPLY")), 30_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function registerSpaceOptimizationAdapter(next: SpaceOptimizationAdapter) {
  if ([...states.values()].some(isOptimizationBusy)) throw Error("SPACE_BUSY");
  for (const job of recoveries.values()) job.dispose();
  recoveries.clear();
  adapter = next;
  states.clear();
  requests.clear();
  pending.clear();
  emit();
}
function emit() {
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export function getSpaceOptimizationState(key: string) {
  let state = states.get(key);
  if (!state) {
    state = createInitialOptimizationState(key);
    states.set(key, state);
  }
  return state;
}
function update(key: string, fn: (previous: SpaceOptimizationState) => SpaceOptimizationState) {
  const previous = getSpaceOptimizationState(key);
  const next = fn(previous);
  if (previous !== next) {
    states.set(key, next);
    emit();
  }
}
function unconfirmed(state: SpaceOptimizationState, code: string): SpaceOptimizationState {
  return applyTerminalEvent(
    state,
    {
      kind: "exception",
      reason: "unconfirmed",
      receipt: UNCONFIRMED_RECEIPT,
      beforeBytes: state.precheck?.currentBytes ?? state.summary?.currentBytes ?? 0,
      diagnosticCode: code,
    },
    Date.now()
  );
}
export function watchSpaceRecovery(key: string) {
  const recover = adapter?.recover;
  if (!key || !recover) return () => {};
  recoveries.get(key)?.dispose();
  const job = scheduleSpaceRecovery(async signal => {
    const ready = () => {
      const state = getSpaceOptimizationState(key);
      return (
        !signal.aborted &&
        !state.dialogOpen &&
        !isOptimizationBusy(state) &&
        state.phase !== "prechecking" &&
        state.exception?.reason !== "sync-pending"
      );
    };
    if (!ready()) return "deferred";
    const info = await waitForReply(adapter.inspect(key, false));
    if (!ready() || info.busy) return "deferred";
    const request = { database: key, token: info.token, runId: crypto.randomUUID() };
    const result = await recover(request, signal);
    if (result === "deferred" || !ready()) return "deferred";
    const current = result === "none" ? info : await waitForReply(adapter.inspect(key, false));
    if (!ready() || current.token !== info.token) return "deferred";
    pending.delete(key);
    update(key, prev => {
      const state = {
        ...createInitialOptimizationState(key),
        summary: {
          databaseName: key,
          currentBytes: current.currentBytes,
          lastOptimizedAt: current.lastOptimizedAt,
        },
      };
      if (result !== "attention" && result !== "attention-retry") {
        return prev.exception?.reason === "interrupted"
          ? state
          : { ...prev, summary: state.summary };
      }
      const next = unconfirmed(state, "SPACE_INTERRUPTED");
      return {
        ...next,
        exception: {
          ...next.exception!,
          reason: "interrupted",
          bannerDismissed: prev.exception?.bannerDismissed ?? false,
        },
      };
    });
    return result;
  });
  recoveries.set(key, job);
  return () => {
    job.dispose();
    if (recoveries.get(key) === job) {
      recoveries.delete(key);
      if (getSpaceOptimizationState(key).phase === "idle") pending.delete(key);
    }
  };
}

export async function refreshSpaceOptimizationSummary(key: string) {
  if (!key || !adapter || pending.has(key) || isOptimizationBusy(getSpaceOptimizationState(key)))
    return;
  const ticket = {};
  pending.set(key, ticket);
  try {
    const data = await adapter.inspect(key, false);
    if (pending.get(key) !== ticket) return;
    update(key, prev => {
      const state = {
        ...prev,
        summary: {
          databaseName: key,
          currentBytes: data.currentBytes,
          lastOptimizedAt: data.lastOptimizedAt,
        },
      };
      if (adapter.recover || !data.interrupted || prev.phase !== "idle") return state;
      const next = unconfirmed(state, "SPACE_INTERRUPTED");
      return { ...next, exception: { ...next.exception!, reason: "interrupted" } };
    });
  } catch {
    /* 尚未接通当前库时不填充估算值。 */
  } finally {
    if (pending.get(key) === ticket) pending.delete(key);
  }
}
export async function openSpaceOptimizationPrecheck(key: string) {
  recoveries.get(key)?.yieldToActivity();
  const state = getSpaceOptimizationState(key);
  if (
    isOptimizationBusy(state) ||
    state.phase === "prechecking" ||
    state.exception?.reason === "sync-pending"
  ) {
    expandSpaceOptimizationDialog(key);
    return;
  }
  const ticket = {};
  pending.set(key, ticket);
  requests.delete(key);
  update(key, applyPrecheckStart);
  try {
    const data = await waitForReply(adapter.inspect(key, true));
    if (pending.get(key) !== ticket) return;
    const { currentBytes, requiredTempBytes, availableDiskBytes, reclaimableBytes, token } = data;
    const reason = data.busy
      ? "sync-busy"
      : requiredTempBytes > availableDiskBytes
        ? "disk-full"
        : null;
    update(key, prev =>
      applyPrecheckOutcome(
        prev,
        reason
          ? {
              kind: "blocked",
              reason,
              currentBytes,
              requiredTempBytes,
              availableDiskBytes,
              receipt: UNCONFIRMED_RECEIPT,
            }
          : {
              kind: "ready",
              currentBytes,
              requiredTempBytes,
              availableDiskBytes,
              token,
              estimatedReclaimMinBytes: 0,
              estimatedReclaimMaxBytes: reclaimableBytes,
            }
      )
    );
  } catch {
    if (pending.get(key) === ticket) update(key, s => unconfirmed(s, "SPACE_PRECHECK_FAILED"));
  } finally {
    if (pending.get(key) === ticket) pending.delete(key);
  }
}
export function startSpaceOptimization(key: string) {
  const state = getSpaceOptimizationState(key);
  if (state.phase !== "ready" || !state.precheck) return;
  const request = { database: key, token: state.precheck.token, runId: crypto.randomUUID() };
  pending.delete(key);
  requests.set(key, request);
  update(key, s => applyOptimizationStart(s, Date.now()));
  const active = () =>
    requests.get(key) === request && isOptimizationBusy(getSpaceOptimizationState(key));
  const timer = setInterval(() => {
    if (active()) update(key, s => applyClockTick(s, Date.now()));
  }, 1000);
  const finish = (event?: SpaceOptimizationTerminalEvent) => {
    clearInterval(timer);
    if (!active()) return;
    update(key, s => ({
      ...(event
        ? applyTerminalEvent(s, event, Date.now())
        : unconfirmed(s, "SPACE_RESULT_UNKNOWN")),
      dialogOpen: true,
    }));
    if (getSpaceOptimizationState(key).exception?.reason !== "sync-pending") requests.delete(key);
  };
  void Promise.resolve()
    .then(() =>
      adapter.run(request, event => {
        if (active()) update(key, s => applyProgressEvent(s, event, Date.now()));
      })
    )
    .then(
      event => finish(event),
      () => finish()
    );
}
export function askStopSpaceOptimization(key: string) {
  update(key, applyAskStop);
}
export function cancelStopSpaceOptimization(key: string) {
  update(key, applyCancelStop);
}
export async function confirmStopSpaceOptimization(key: string) {
  const request = requests.get(key);
  if (!request || !getSpaceOptimizationState(key).running?.confirmingStop) return;
  update(key, applyConfirmStop);
  try {
    if (await waitForReply(adapter.stop(request))) return;
  } catch {
    /* 完成回执仍由正在执行的任务返回。 */
  }
  if (requests.get(key) !== request) return;
  update(key, s =>
    s.phase === "stopping" && s.running
      ? { ...s, phase: "running", running: { ...s.running, stoppable: true }, stopFailed: true }
      : s
  );
}
export function collapseSpaceOptimizationDialog(key: string) {
  update(key, applyCollapseDialog);
  if (getSpaceOptimizationState(key).exception?.reason === "unconfirmed") {
    recoveries.get(key)?.start();
  }
}
export function expandSpaceOptimizationDialog(key: string) {
  update(key, s => ({ ...s, dialogOpen: true }));
}
export function dismissSpaceOptimizationBanner(key: string) {
  update(key, s => ({
    ...s,
    dialogOpen: false,
    exception: s.exception ? { ...s.exception, bannerDismissed: true } : null,
  }));
}
export async function retrySpaceOptimizationSync(key: string) {
  const previous = getSpaceOptimizationState(key);
  const result = previous.exception?.result;
  const request = requests.get(key);
  if (!request || !result || previous.exception?.reason !== "sync-pending") return false;
  try {
    if (
      !(await adapter.retry(request)) ||
      requests.get(key) !== request ||
      getSpaceOptimizationState(key).exception !== previous.exception
    )
      return false;
    requests.delete(key);
    update(key, s =>
      applyTerminalEvent(
        s,
        {
          ...result,
          kind: "completed",
          receipt: { ...result.receipt, syncRecoveryConfirmed: true },
        },
        Date.now()
      )
    );
    return true;
  } catch {
    return false;
  }
}
export function useSpaceOptimization(databaseName: string, inspect = false) {
  const snapshot = useSyncExternalStore(
    subscribe,
    () => getSpaceOptimizationState(databaseName),
    () => getSpaceOptimizationState(databaseName)
  );
  useEffect(() => {
    if (inspect) void refreshSpaceOptimizationSummary(databaseName);
  }, [databaseName, inspect]);
  return snapshot;
}
