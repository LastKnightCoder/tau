import { addPluginListener, invoke, type PluginListener } from "@tauri-apps/api/core";
import { isMobileForeground, observeMobileLifecycle } from "./mobile-lifecycle";
import type { MobileReplicaHost } from "./replica-host";
import type { ReplicaDiagnosticSummary } from "@tau/database-replication/diagnostics";

export type ReplicaWorkOutcome = "done" | "idle" | "retry" | "busy" | "stale";
type Wake = { owner: string; id: string; upload: boolean };
type Realtime = { owner: string; turn: number } & (
  | { reset: true }
  | { request: true }
  | { drain: string; active: boolean }
);
const plugin = "replica-work";

type UpgradeSample = NonNullable<ReplicaDiagnosticSummary["upgrade"]>;
type ExitStage =
  | `upgrade-${UpgradeSample["stage"]}`
  | "transfer"
  | "audit"
  | "replay"
  | "projection"
  | "commit"
  | "attachments"
  | "idle"
  | "waiting"
  | "error"
  | "stopped"
  | "worker-error";
let previousStage: string | undefined;

export function recordReplicaStage(stage: ExitStage, round = "local", sample?: UpgradeSample) {
  if (
    typeof navigator === "undefined" ||
    !/Android/i.test(navigator.userAgent) ||
    !("__TAURI_INTERNALS__" in globalThis)
  )
    return;
  const key = round + "/" + stage;
  if (!sample && previousStage === key) return;
  previousStage = key;
  const foreground = isMobileForeground();
  void invoke<number | null>("plugin:replica-work|diagnose", { stage, round, sample })
    .then(pss => {
      if (sample)
        console.info(
          "[replica:upgrade]",
          JSON.stringify({ ...sample, foreground, samplePssKiB: pss })
        );
    })
    .catch(() => {
      if (previousStage === key) previousStage = undefined;
      console.warn("[replica] 无法保存退出诊断阶段");
    });
}

export function isIosReplicaHost(): boolean {
  return (
    typeof navigator !== "undefined" &&
    "__TAURI_INTERNALS__" in globalThis &&
    (/iPhone|iPad|iPod/i.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1))
  );
}

/** 任务只携带本次宿主身份，资料库和插件凭据仍由当前受管会话解析。 */
export function bindMobileReplicaWork(host: MobileReplicaHost) {
  if (typeof navigator === "undefined" || !("__TAURI_INTERNALS__" in globalThis))
    return () => undefined;
  const ios = isIosReplicaHost();
  if (!ios && !/Android/i.test(navigator.userAgent)) return () => undefined;
  const owner = crypto.randomUUID();
  let iosDrain = crypto.randomUUID();
  let grace: string | undefined;
  let androidTurn = 0;
  let serviceTurn: number | undefined;
  const listeners: PluginListener[] = [];
  let closed = false;
  let frozen = false;
  let unsubscribe: (() => void) | undefined;
  let active: { id: string; controller: AbortController } | undefined;
  let configured:
    | {
        enabled: boolean;
        opening?: boolean;
        pending: boolean;
        drain?: string;
        turn?: number;
        realtime?: boolean;
      }
    | undefined;
  let configuring = Promise.resolve();
  const report = (error: unknown) => host.diagnostics.changed("lifecycle", "state", {}, error);
  const configure = () => {
    const opening = ios ? undefined : !closed && !frozen && host.canProtectOpening;
    const enabled = !closed && !frozen && !opening && host.systemWorkEnabled;
    const pending = enabled && host.systemUploadPending;
    const needsTime = ios && !closed && host.needsBackgroundTime;
    if (needsTime && !configured?.drain) iosDrain = crypto.randomUUID();
    const turn = serviceTurn;
    const drain = needsTime
      ? iosDrain
      : !ios && (enabled || opening)
        ? host.backgroundDrain
        : undefined;
    const realtime = ios
      ? needsTime && enabled && host.status.activeTrigger !== "manual"
      : undefined;
    if (grace && (!realtime || grace !== drain)) {
      grace = undefined;
      host.endIosGrace();
    }
    if (
      configured?.enabled === enabled &&
      configured.opening === opening &&
      configured.pending === pending &&
      configured.realtime === realtime &&
      configured.turn === turn &&
      configured.drain === drain
    )
      return;
    const next = { enabled, opening, pending, drain, turn, realtime };
    configured = next;
    configuring = configuring
      .then(async () => {
        if (configured === next) await invoke(`plugin:${plugin}|configure`, { owner, ...next });
      })
      .catch(error => {
        if (configured === next) configured = undefined;
        report(error);
      });
  };
  const onVisibility = (foreground: boolean) => {
    // 快速切回再隐藏时，上一轮 UIKit 到期通知可能还在 WebView 队列里。
    if (foreground && ios) iosDrain = crypto.randomUUID();
    // 先让宿主建立或解除本次后台时段，避免订阅顺序决定原生授权。
    queueMicrotask(() => {
      configure();
      if (grace && !foreground) host.setBackgroundRealtime(true);
    });
  };
  // 页面冻结后仍能收到原生事件，但规划线程已无法回传结果。
  const onFreeze = () => {
    frozen = true;
    // 原生授权可能还在路上，冻结时也要撤销等待确认的开库时段。
    if (host.canProtectOpening) void host.expireBackgroundTime().catch(report);
    else host.setBackgroundRealtime(false);
    configure();
  };
  const onResume = () => {
    frozen = false;
    configure();
  };
  const run = async (event: Wake) => {
    if (closed || frozen || event.owner !== owner || active?.id === event.id) return;
    if (active) {
      // 上轮原生任务已撤销时，前端仍可能在排空旧请求。新任务必须明确交还系统。
      const deadline = await invoke<number>(`plugin:${plugin}|claim`, { id: event.id });
      if (deadline > 0) await invoke(`plugin:${plugin}|finish`, { id: event.id, outcome: "busy" });
      return;
    }
    const controller = new AbortController();
    active = { id: event.id, controller };
    let outcome: ReplicaWorkOutcome = "stale";
    try {
      const deadline = await invoke<number>(`plugin:${plugin}|claim`, { id: event.id });
      // WebView 也可能在领取任务和收到回执之间被冻结。
      const budget = deadline - Date.now() - 5000;
      if (budget > 0 && !controller.signal.aborted)
        outcome = await host.runSystemWork(event.upload, budget, controller.signal, event.id, ios);
    } finally {
      active = undefined;
      await invoke(`plugin:${plugin}|finish`, { id: event.id, outcome });
    }
  };
  const install = async () => {
    const cancel = await addPluginListener<{ id: string }>(plugin, "cancel", event => {
      if (active?.id === event.id) active.controller.abort();
    });
    if (closed) return cancel.unregister();
    listeners.push(cancel);
    if (ios) {
      const granted = await addPluginListener<{ owner: string; drain: string }>(
        plugin,
        "grace",
        event => {
          if (
            closed ||
            !configured?.realtime ||
            event.owner !== owner ||
            event.drain !== configured.drain
          )
            return;
          grace = event.drain;
          host.setBackgroundRealtime(true);
        }
      );
      if (closed) return granted.unregister();
      listeners.push(granted);
      const handoff = await addPluginListener<{ owner: string; id: string }>(
        plugin,
        "handoff",
        event => {
          if (
            !closed &&
            event.owner === owner &&
            event.id === active?.id &&
            !active.controller.signal.aborted
          )
            host.takeOverRefresh(event.id);
        }
      );
      if (closed) return handoff.unregister();
      listeners.push(handoff);
      const expiry = await addPluginListener<{ owner: string; drain: string }>(
        plugin,
        "expire",
        event => {
          if (
            !closed &&
            event.owner === owner &&
            event.drain === configured?.drain &&
            !isMobileForeground()
          ) {
            grace = undefined;
            void host.expireBackgroundTime().catch(report);
          }
        }
      );
      if (closed) return expiry.unregister();
      listeners.push(expiry);
    } else {
      const realtime = await addPluginListener<Realtime>(plugin, "realtime", event => {
        if (closed || frozen || event.owner !== owner || !event.turn || event.turn < androidTurn)
          return;
        if ("request" in event || "reset" in event) {
          if (event.turn !== androidTurn) {
            serviceTurn = undefined;
            host.beginAndroidBackgroundTurn();
          }
          androidTurn = event.turn;
          if ("request" in event) serviceTurn = event.turn;
          configure();
        } else if (
          event.turn === serviceTurn &&
          event.drain &&
          event.drain === host.backgroundDrain
        )
          host.setBackgroundRealtime(event.active);
      });
      if (closed) return realtime.unregister();
      listeners.push(realtime);
    }
    const wake = await addPluginListener<Wake>(
      plugin,
      "run",
      event => void run(event).catch(report)
    );
    if (closed) return wake.unregister();
    listeners.push(wake);
    const stopStatus = host.onStatus(status => {
      if (!ios) {
        const step = status.progress?.stage;
        const stage =
          status.phase !== "syncing"
            ? status.phase
            : step === "verifying-facts"
              ? "audit"
              : step === "applying"
                ? (status.progress?.applyStep ?? "replay")
                : step === "writing-changes"
                  ? "commit"
                  : step === "syncing-resources"
                    ? "attachments"
                    : "transfer";
        recordReplicaStage(stage, status.roundId ?? host.diagnostics.context().syncRound);
      }
      configure();
    });
    const stopPreparation = host.onPreparationChanged(configure);
    const stopVisibility = observeMobileLifecycle(onVisibility);
    if (!ios) {
      document.addEventListener("freeze", onFreeze);
      document.addEventListener("resume", onResume);
    }
    unsubscribe = () => {
      if (!ios) {
        document.removeEventListener("freeze", onFreeze);
        document.removeEventListener("resume", onResume);
      }
      stopStatus();
      stopPreparation?.();
      stopVisibility();
    };
    configure();
  };
  void install().catch(report);
  return async () => {
    closed = true;
    unsubscribe?.();
    active?.controller.abort();
    if (configured) configure();
    for (const listener of listeners) void listener.unregister().catch(report);
    await configuring;
  };
}
