import {
  describeReplicaProgress,
  isReplicaDeviceUnregistered,
  type ReplicaCheckDetail,
  type ReplicaSyncProgress,
  type ReplicaSyncRoundSummary,
  type ReplicaSyncTrigger,
} from "./progress";
import { replicaConfigurationIncompatible, replicaHttpFailure } from "./schedule";
import type { ReplicaPresentationView } from "./presentation";
import type { ReplicationStatus } from "./transport";

type ActivityKey =
  | `activity.trigger.${ReplicaSyncTrigger}`
  | `activity.detail.${ReplicaCheckDetail}`
  | `progress.${ReplicaSyncProgress["stage"]}`
  | "activity.archiveVerify"
  | "activity.archiveRepair"
  | "activity.archiveFiles"
  | "activity.checkedCount"
  | "activity.checkingMetric"
  | "activity.duration"
  | "activity.elapsed"
  | "activity.errorKept"
  | "activity.errorMetric"
  | "activity.errorRetryIn"
  | "activity.idleConsistent"
  | "activity.idleNoChange"
  | "activity.listedCount"
  | "activity.manualOffLead"
  | "activity.manualPendingSub"
  | "activity.pausedLead"
  | "activity.pausedSub"
  | "activity.quietCheck"
  | "activity.reconnecting"
  | "activity.reconnectingMetric"
  | "activity.reconnectingSub"
  | "activity.roundChunks"
  | "activity.roundDownloaded"
  | "activity.roundError"
  | "activity.roundNoChange"
  | "activity.roundUpdated"
  | "activity.roundUploaded"
  | "activity.snapshotReused"
  | "activity.snapshotDownloaded"
  | "activity.settled"
  | "activity.slowCheckTitle"
  | "automatic.attachmentsFailed"
  | "automatic.attachmentsPending"
  | "automatic.thisDevice"
  | "automatic.collection.wait.devices"
  | "automatic.collection.wait.cutover"
  | "automatic.collection.wait.unreadable"
  | "automatic.collection.wait.invalid"
  | "automatic.collection.wait.fork"
  | "automatic.collection.wait.unconfirmed"
  | "automatic.collection.wait.retirement-pending"
  | "automatic.current"
  | "automatic.error"
  | "automatic.httpRateLimit"
  | "automatic.httpUnavailable"
  | "automatic.httpConflict"
  | "automatic.httpStorage"
  | "automatic.deviceUnregistered"
  | "automatic.httpAccess"
  | "automatic.httpFailure"
  | "automatic.manualClosedDesc"
  | "automatic.manualPending"
  | "automatic.retryingAfterError"
  | "automatic.syncing"
  | "automatic.waiting"
  | "progress.parts"
  | "progress.remaining"
  | "progress.saved";
type Translate = (key: ActivityKey, values?: Readonly<Record<string, string | number>>) => string;

export type ReplicaCollectionProgress = NonNullable<
  ReplicationStatus["collection" | "historyCollection"]
>["plans"][number];

export function describeReplicaCollectionWait(
  plan: ReplicaCollectionProgress,
  runtime: ReplicationStatus | undefined,
  locale: string,
  t: Translate
) {
  if (plan.phase !== "waiting" && plan.phase !== "quarantine") return;
  if (!runtime || runtime.phase === "stopped") return;
  if (
    [runtime.error, runtime.retryError].some(message =>
      message?.includes("REPLICA_CUTOVER_UNVERIFIED")
    )
  )
    return t("automatic.collection.wait.cutover");
  if (runtime.peers?.issue) return t(`automatic.collection.wait.${runtime.peers.issue}`);
  const devices = formatReplicaWaitingDevices(plan.waitingActors, runtime, locale, t);
  if (devices) return t("automatic.collection.wait.devices", { devices });
}

export function formatReplicaWaitingDevices(
  actors: readonly string[] | undefined,
  runtime: ReplicationStatus | undefined,
  locale: string,
  t: Translate
) {
  if (!actors?.length || !runtime?.peers?.verified || runtime.phase === "stopped") return;
  // 只展示本轮缺少的回执，不能用设备水位的更新时间推测离线状态。
  const waiting = new Set(actors);
  const labels = runtime.peers.devices
    .filter(device => device.state === "active" && waiting.has(device.actor))
    .map(
      device =>
        `${device.current ? t("automatic.thisDevice") : device.name} · ${device.actor.slice(0, 8)}`
    );
  if (labels.length !== waiting.size) return;
  return new Intl.ListFormat(locale).format(labels);
}

export function describeReplicaHttpError(error: unknown, t: Translate) {
  if (isReplicaDeviceUnregistered(error)) return t("automatic.deviceUnregistered");
  const message = error instanceof Error ? error.message : error;
  if (typeof message === "string") {
    if (message.startsWith(replicaConfigurationIncompatible))
      return message.slice(replicaConfigurationIncompatible.length).trim() || t("automatic.error");
    const reason = /^REPLICA_CONDITIONAL_WRITE_UNAVAILABLE: (?:REPLICA_HTTP_403: )?(.+)$/.exec(
      message
    )?.[1];
    if (reason && !reason.startsWith("REPLICA_")) return reason;
  }
  const http = replicaHttpFailure(error);
  if (!http) return;
  const { status } = http;
  if (status === 409) return t("automatic.httpConflict");
  if (status === 507) return t("automatic.httpStorage");
  if (status === 429) return t("automatic.httpRateLimit");
  if (status === 503) return t("automatic.httpUnavailable");
  if (status === 401 || status === 403) return t("automatic.httpAccess", { status });
  return t("automatic.httpFailure", { status });
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function formatClock(timestamp: number | undefined, locale: string): string | null {
  if (!timestamp || !Number.isFinite(timestamp)) return null;
  return new Date(timestamp).toLocaleTimeString(locale, {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatRoundTrigger(round: ReplicaSyncRoundSummary, t: Translate): string {
  return round.trigger === "follow-up" &&
    (round.rollup || round.stages?.includes("verifying-rollup"))
    ? t("activity.detail.rollups")
    : t(`activity.trigger.${round.trigger}`);
}

export function formatRoundSummary(
  round: ReplicaSyncRoundSummary,
  t: Translate,
  formatBytes: (bytes: number) => string
): string {
  if (round.outcome === "error") return t("activity.roundError");
  if (round.outcome === "no-change" && !round.rollup) return t("activity.roundNoChange");
  const parts: string[] = [];
  if (round.uploaded > 0) parts.push(t("activity.roundUploaded", { amount: round.uploaded }));
  if (round.downloaded > 0) parts.push(t("activity.roundDownloaded", { amount: round.downloaded }));
  if (round.attachmentChunks > 0)
    parts.push(t("activity.roundChunks", { amount: round.attachmentChunks }));
  if (round.rollup?.reused)
    parts.push(t("activity.snapshotReused", { amount: formatBytes(round.rollup.reused) }));
  if (round.rollup?.downloaded)
    parts.push(
      t("activity.snapshotDownloaded", {
        amount: formatBytes(round.rollup.downloaded),
      })
    );
  return parts.length > 0
    ? parts.join(" · ")
    : t(round.outcome === "no-change" ? "activity.roundNoChange" : "activity.roundUpdated");
}

export interface ReplicaActivityProps {
  view: ReplicaPresentationView;
  lastCheckedAt?: number;
  lastSyncedAt?: number;
  retryError?: string;
  errorText?: string;
  isManualOff?: boolean;
  pendingLocal?: boolean;
}
export function describeReplicaActivity(
  {
    view,
    lastCheckedAt,
    lastSyncedAt,
    retryError,
    errorText,
    isManualOff,
    pendingLocal,
  }: ReplicaActivityProps,
  t: Translate,
  locale: string,
  formatBytes: (bytes: number) => string
) {
  const lastCheckedClock = formatClock(lastCheckedAt, locale);
  const lastSyncedClock = formatClock(lastSyncedAt, locale);
  const latestRound = view.latestRound;
  const triggerText = view.trigger ? t(`activity.trigger.${view.trigger}`) : undefined;

  const text = (() => {
    if (view.activityMode === "paused") {
      return {
        lead: t("activity.pausedLead"),
        sub: t("activity.pausedSub"),
        metric: "",
        metricAccent: false,
        tone: "warn",
      };
    }

    if (view.activityMode === "error") {
      const { retrySeconds } = view;
      return {
        lead: errorText || t("automatic.error"),
        sub:
          retrySeconds && !isManualOff
            ? t("activity.errorRetryIn", { seconds: retrySeconds })
            : t("activity.errorKept"),
        metric: t("activity.errorMetric"),
        metricAccent: false,
        tone: "danger",
      };
    }

    if (view.activityMode === "reconnecting") {
      return {
        lead: t("activity.reconnecting"),
        sub: t("activity.reconnectingSub"),
        metric: t("activity.reconnectingMetric"),
        metricAccent: false,
        tone: "warn",
      };
    }

    if (view.activityMode === "waiting") {
      const lead =
        view.waitingFor === "failed"
          ? t("automatic.attachmentsFailed")
          : view.waitingFor === "attachments"
            ? t("automatic.attachmentsPending")
            : view.waitingFor === "local"
              ? t("automatic.manualPending")
              : t("automatic.waiting");
      return {
        lead,
        sub: isManualOff ? t("activity.manualOffLead") : "",
        metric: "",
        metricAccent: false,
        tone: "warn",
      };
    }

    if (view.macroStep === "check") {
      const progress = view.progress;
      const detail = progress?.detail ? t(`activity.detail.${progress.detail}`) : undefined;
      const count =
        progress?.checked === undefined
          ? undefined
          : progress.checkedTotal
            ? t("activity.checkedCount", {
                checked: progress.checked,
                total: progress.checkedTotal,
              })
            : t("activity.listedCount", { count: progress.checked });
      const quiet = view.activityMode === "quiet-check";
      return {
        lead: quiet
          ? t("activity.quietCheck")
          : (detail ?? t("activity.slowCheckTitle")) + " (2/4)",
        sub: [count, quiet && detail, triggerText].filter(Boolean).join(" · "),
        metric:
          view.elapsedSeconds !== undefined
            ? t("activity.elapsed", { seconds: view.elapsedSeconds })
            : view.trackMode === "determinate"
              ? Math.floor(view.trackPercent) + "%"
              : t("activity.checkingMetric"),
        metricAccent: !quiet,
        tone: quiet ? "muted" : "accent",
      };
    }
    if (view.activityMode === "active") {
      const progress = view.progress;
      const described = progress
        ? describeReplicaProgress(
            progress,
            t(`progress.${progress.stage}`),
            time => t("progress.remaining", { time }),
            amount => t("progress.parts", { amount })
          )
        : undefined;
      const parts = described ? described.label.split(" · ") : [];
      const stageLead = parts[0] ?? t("automatic.syncing");
      const detailItems = parts.slice(1);
      if (progress?.saved !== undefined) {
        detailItems.push(t("progress.saved", { amount: String(progress.saved) }));
      }
      if (retryError) {
        detailItems.push(t("automatic.retryingAfterError", { reason: retryError }));
      }
      const scale = progress?.stage === "syncing-resources" ? 10 : 1;
      const pctText =
        view.trackMode === "determinate"
          ? `${Math.floor(view.trackPercent * scale) / scale}%`
          : view.elapsedSeconds !== undefined
            ? t("activity.elapsed", { seconds: view.elapsedSeconds })
            : "";
      return {
        lead: view.stepIndex ? `${stageLead} (${view.stepIndex}/4)` : stageLead,
        sub: [...detailItems, triggerText].filter(Boolean).join(" · "),
        metric: pctText,
        metricAccent: true,
        tone: "accent",
      };
    }

    if (view.activityMode === "settled" && latestRound) {
      return {
        lead: t("activity.settled"),
        sub: formatRoundSummary(latestRound, t, formatBytes),
        metric: t("activity.duration", { time: formatDuration(latestRound.durationMs) }),
        metricAccent: false,
        tone: "ok",
      };
    }

    if (view.archivePreparation) {
      const { stage, files } = view.archivePreparation;
      return {
        lead: t("automatic.current"),
        sub: files
          ? t("activity.archiveFiles", { count: files })
          : t(stage === "repair" ? "activity.archiveRepair" : "activity.archiveVerify"),
        metric: view.elapsedSeconds ? t("activity.elapsed", { seconds: view.elapsedSeconds }) : "",
        metricAccent: false,
        tone: "ok",
      };
    }

    if (isManualOff) {
      return {
        lead: t("activity.manualOffLead"),
        sub: pendingLocal ? t("activity.manualPendingSub") : t("automatic.manualClosedDesc"),
        metric: lastSyncedClock ? lastSyncedClock : "",
        metricAccent: false,
        tone: pendingLocal ? "warn" : "ok",
      };
    }

    if (latestRound) {
      const clock = formatClock(latestRound.finishedAt, locale);
      return {
        lead: clock ? `${clock} ${t("automatic.current")}` : t("automatic.current"),
        sub:
          latestRound.outcome === "no-change" && !latestRound.rollup
            ? t("activity.idleNoChange")
            : formatRoundSummary(latestRound, t, formatBytes),
        metric: t("activity.duration", { time: formatDuration(latestRound.durationMs) }),
        metricAccent: false,
        tone: "ok",
      };
    }

    const fallbackClock = lastCheckedClock ?? lastSyncedClock;
    return {
      lead: fallbackClock ? `${fallbackClock} ${t("automatic.current")}` : t("automatic.current"),
      sub: pendingLocal ? t("automatic.manualPending") : t("activity.idleConsistent"),
      metric: "",
      metricAccent: false,
      tone: "ok",
    };
  })();

  return {
    ...text,
    triggerText,
    showTrack: view.trackMode === "determinate" || view.trackMode === "glide",
  };
}
