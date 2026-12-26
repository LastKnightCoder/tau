import { Channel, invoke } from "@tauri-apps/api/core";
import {
  registerSpaceOptimizationAdapter,
  type SpaceOptimizationProgressEvent,
  type SpaceInspection,
  type SpaceRecoveryResult,
  type SpaceOptimizationTerminalEvent,
} from "@tau/shared/space-optimization";
import {
  captureContentWriteContext,
  assertContentWriteContext,
} from "../../../services/content-write-context";
import { contentWritesSettled } from "../../../services/contentWriteCoordinator";
import {
  mobileReplicaBackgroundStatus,
  subscribeMobileReplicaProgress,
  pauseForSpaceOptimization,
} from "../../../services/replica-background";

import {
  databaseReplacementState,
  subscribeDatabaseReplacement,
} from "../../../services/database-runtime";
import { isMobileForeground, observeMobileLifecycle } from "../../../services/mobile-lifecycle";

let recovery: { database: string; done: Promise<SpaceRecoveryResult> } | undefined;
let retry: { id: string; resume: () => Promise<void> } | undefined;

registerSpaceOptimizationAdapter({
  async recover(request, signal) {
    const { database, token } = request;
    const context = {
      database,
      generation: token,
      version: databaseReplacementState(database).version,
    };
    if (
      signal.aborted ||
      !isMobileForeground() ||
      !contentWritesSettled() ||
      mobileReplicaBackgroundStatus(context).phase === "syncing"
    )
      return "deferred";
    if (recovery) return "deferred";
    let cancelled = false;
    const stop = () => {
      if (cancelled) return;
      cancelled = true;
      void invoke("space_stop", { request }).catch(() => {});
    };
    signal.addEventListener("abort", stop, { once: true });
    const unsubscribe = subscribeMobileReplicaProgress((current, status) => {
      if (current.database === database && status.phase === "syncing") stop();
    });
    const off = subscribeDatabaseReplacement(() => {
      const next = databaseReplacementState(database);
      if (next.active || next.version !== context.version) stop();
    });
    const leave = observeMobileLifecycle(foreground => {
      if (!foreground) stop();
    });
    try {
      if (cancelled) return "deferred";
      recovery = { database, done: invoke<SpaceRecoveryResult>("space_recover", { request }) };
      const result = await recovery.done;
      assertContentWriteContext(context);
      return cancelled ? "deferred" : result;
    } finally {
      recovery = undefined;
      leave();
      off();
      unsubscribe();
      signal.removeEventListener("abort", stop);
    }
  },
  async inspect(database, precheck) {
    // 手动预检已取消自动任务。等待其释放副本，避免把回滚误报成同步占用。
    if (precheck && recovery?.database === database) await recovery.done.catch(() => {});
    const context = precheck ? await captureContentWriteContext(database) : undefined;
    const info = await invoke<SpaceInspection>("space_inspect", { database, precheck });
    if (context) {
      assertContentWriteContext(context);
      info.busy ||=
        !contentWritesSettled() ||
        context.generation !== info.token ||
        mobileReplicaBackgroundStatus(context).phase === "syncing";
    }
    return info;
  },
  async run(request, progress) {
    const context = await captureContentWriteContext(request.database);
    if (context.generation !== request.token || !contentWritesSettled()) throw Error("SPACE_BUSY");
    const resume = await pauseForSpaceOptimization(context);
    let result: SpaceOptimizationTerminalEvent | undefined;
    try {
      assertContentWriteContext(context);
      if (!contentWritesSettled()) throw Error("SPACE_BUSY");
      const onProgress = new Channel<SpaceOptimizationProgressEvent>();
      onProgress.onmessage = progress;
      result = await invoke<SpaceOptimizationTerminalEvent>("space_run", { request, onProgress });
      assertContentWriteContext(context);
    } finally {
      try {
        await resume();
        if (result) result.receipt.syncRecoveryConfirmed = true;
        retry = undefined;
      } catch {
        retry = { id: request.runId, resume };
      }
    }
    return result;
  },
  stop: request => invoke("space_stop", { request }),
  async retry(request) {
    if (retry?.id !== request.runId) return false;
    await retry.resume();
    retry = undefined;
    return true;
  },
});
