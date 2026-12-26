import {
  describeReplicaCollectionWait,
  describeReplicaHttpError,
  formatReplicaWaitingDevices,
  type ReplicaCollectionProgress,
} from "@tau/database-replication/activity";
import { replicaFeedbackMessage } from "@tau/database-replication/feedback";
import type { ReplicaDiagnosticSummary } from "@tau/database-replication/diagnostics";
import { openFeedbackWindow } from "@/commands/feedback";
import { APP_FEEDBACK_LIMITS } from "@/types/app-feedback";
import { PairLibrarySection } from "./PairLibrarySection";
import { ReplicaProgress } from "./ReplicaProgress";
import { SyncActivityStrip } from "./SyncActivityStrip";
import { useTimedPresentation } from "@tau/shared/use-timed-presentation";
import { replicaPresentation, visibleReplicaDevices } from "@tau/database-replication/presentation";
import type {
  MainReplicaControlStatus,
  ReplicaCollectionRequest,
} from "@tau/database-replication/main/registration";
import type { ReplicaSyncConfiguration } from "@tau/database-replication/schedule";
import { QrCodeSvg } from "@tau/shared/qr-code";
import { useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CloudOff,
  Copy,
  Laptop,
  MessageSquare,
  Pause,
  Play,
  QrCode,
  Radio as RadioIcon,
  RefreshCw,
} from "lucide-react";
import {
  Button,
  Checkbox,
  ConfirmDialog,
  Panel,
  ROW_DIVIDER,
  Radio,
  Segmented,
  SettingRow,
  Switch,
  cn,
  toast,
} from "@tau/ui";
import { DeviceNameEditor } from "../components/DeviceNameEditor";
import { SettingsGroup } from "../components/SettingsGroup";
import { StatusChip } from "../components/StatusChip";
import { SyncHelpPopover } from "../components/SyncHelpPopover";
import { formatSyncFileSize } from "../sync/format";
import { useSyncI18n } from "../sync/i18n";

const INTERVAL_OPTIONS: readonly ReplicaSyncConfiguration["pollIntervalMs"][] = [
  60_000, 300_000, 600_000,
];

function formatLastSynced(timestamp: number | undefined, locale: string): string | null {
  if (!timestamp || !Number.isFinite(timestamp)) return null;
  return new Date(timestamp).toLocaleTimeString(locale, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function AutomaticSyncSection({
  deviceName,
  status,
  schedule,
  scheduleBusy = false,
  syncingNow = false,
  providerTitle,
  error,
  busy,
  ready,
  loading,
  onSet,
  onRead,
  onSyncNow,
  onConfigure,
  onDiagnostics,
  onDescribePairing,
  removingActor,
  onRetire,
  onRejoin,
  onCollection,
  onOverwrite,
}: {
  deviceName?: string;
  status?: MainReplicaControlStatus;
  schedule?: ReplicaSyncConfiguration;
  scheduleBusy?: boolean;
  syncingNow?: boolean;
  providerTitle?: string;
  error?: unknown;
  busy: boolean;
  ready: boolean;
  loading: boolean;
  onSet: (enabled: boolean, localReadOnlyPlugins?: readonly string[]) => void;
  onRead: () => void;
  onSyncNow?: () => Promise<void> | void;
  onConfigure?: (patch: Partial<ReplicaSyncConfiguration>) => Promise<void> | void;
  onDiagnostics?: () => Promise<ReplicaDiagnosticSummary>;
  onDescribePairing?: () => Promise<string>;
  removingActor?: string;
  onRetire?: (actor: string) => void;
  onRejoin?: (pairing: string) => Promise<unknown>;
  onOverwrite?: () => void;
  onCollection?: (request: ReplicaCollectionRequest) => void;
}) {
  const { t, locale } = useSyncI18n();
  const [copying, setCopying] = useState(false);
  const [diagPreview, setDiagPreview] = useState<string | null>(null);
  const [diagLoading, setDiagLoading] = useState(false);
  const [retiring, setRetiring] = useState<string>();
  const [pairingOpen, setPairingOpen] = useState(false);
  const [pairingLoading, setPairingLoading] = useState(false);
  const [localPairing, setLocalPairing] = useState("");
  const [pairingError, setPairingError] = useState("");
  const [showQr, setShowQr] = useState(true);
  const [maintenanceExpanded, setMaintenanceExpanded] = useState(false);

  const registration = status?.registration;
  const canAddDevice = Boolean(
    registration?.enabled && registration.phase === "active" && onDescribePairing
  );
  const pending = !registration ? (status?.pluginStorage?.undeclared ?? []) : [];
  const pendingKey = JSON.stringify(pending.map(item => [item.pluginId, item.total]));
  const [consent, setConsent] = useState<string>();
  const localOnly = consent === pendingKey;
  const interrupted =
    registration?.enabled &&
    registration.phase === "requested" &&
    status?.runtime.phase === "stopped" &&
    !busy;
  const failure =
    error ?? status?.runtime.error ?? (interrupted ? t("automatic.interrupted") : undefined);
  const httpError = describeReplicaHttpError(failure, t);
  const failureText =
    failure === undefined
      ? undefined
      : (httpError ??
        (String(failure).includes("REPLICA_BACKUP_FAILED")
          ? t("automatic.backupFailed")
          : registration?.phase === "requested" && String(failure).includes("REPLICA_PLAN_STALE")
            ? t("automatic.baselineChanged")
            : failure instanceof Error
              ? failure.message
              : String(failure)));

  const devices = visibleReplicaDevices(status?.runtime, removingActor);
  const deviceToRemove = devices.find(device => device.actor === retiring && !device.current);
  const activeDevicesCount = devices.length;

  const collections = [
    {
      target: "resources" as const,
      prefix: "automatic.collection" as const,
      value: status?.runtime.collection,
    },
    {
      target: "history" as const,
      prefix: "automatic.historyCollection" as const,
      value: status?.runtime.historyCollection,
    },
  ];
  const hasCollections = collections.some(item => Boolean(item.value));
  const collecting = collections.some(({ value }) =>
    value?.plans.some(plan => plan.phase === "waiting" || plan.phase === "quarantine")
  );
  const hasVisiblePlans = collections.some(({ value }) =>
    value?.plans.some(
      plan => plan.phase === "waiting" || plan.phase === "quarantine" || plan.phase === "dry-run"
    )
  );
  const collectionDisabled = busy || loading || !ready || !registration?.enabled;

  const intervalMin = schedule ? Math.round(schedule.pollIntervalMs / 60_000) : 0;
  const presentation = useTimedPresentation(replicaPresentation, {
    enabled: Boolean(registration?.enabled),
    registrationPhase: registration?.phase,
    autoSyncEnabled: schedule?.autoSyncEnabled,
    syncingNow,
    busy,
    hasError: failure !== undefined,
    runtime: status?.runtime,
  });
  const isRealtimeStable =
    presentation.realtimeStatus === "connected" ||
    presentation.realtimeStatus === "reconnecting-grace";
  const isRealtimeDegraded = presentation.realtimeStatus === "degraded";
  const isManualOff = Boolean(registration?.enabled && schedule && !schedule.autoSyncEnabled);
  const lastCheckedText = formatLastSynced(status?.runtime.lastCheckedAt, locale);
  const lastSyncedText = formatLastSynced(status?.runtime.lastSyncedAt, locale);

  const handleTogglePairing = async () => {
    if (pairingOpen) {
      setPairingOpen(false);
      return;
    }
    setPairingOpen(true);
    if (localPairing || !onDescribePairing) return;
    setPairingLoading(true);
    setPairingError("");
    try {
      const value = await onDescribePairing();
      setLocalPairing(value);
    } catch (issue) {
      setPairingError(issue instanceof Error ? issue.message : String(issue));
    } finally {
      setPairingLoading(false);
    }
  };

  const handleCopyPairing = async () => {
    if (!localPairing) return;
    try {
      await navigator.clipboard.writeText(localPairing);
      toast.success(t("automatic.pairingCopied"));
    } catch {
      toast.error(t("automatic.diagnosticsFailed"));
    }
  };

  const reportIssue = async () => {
    if (!onDiagnostics) return;
    setCopying(true);
    try {
      const message = replicaFeedbackMessage(
        t("automatic.feedbackIntro"),
        await onDiagnostics(),
        APP_FEEDBACK_LIMITS.message,
        status?.runtime.phase
      );
      await openFeedbackWindow({ syncMessage: message });
    } catch {
      toast.error(t("automatic.feedbackFailed"));
    } finally {
      setCopying(false);
    }
  };
  const handleCopyDiagnostics = async () => {
    if (!onDiagnostics) return;
    setCopying(true);
    try {
      const text = Promise.resolve()
        .then(() => onDiagnostics())
        .then(summary => JSON.stringify(summary, null, 2));
      if (typeof ClipboardItem !== "undefined" && navigator.clipboard.write) {
        await navigator.clipboard.write([
          new ClipboardItem({
            "text/plain": text.then(value => new Blob([value], { type: "text/plain" })),
          }),
        ]);
      } else {
        await navigator.clipboard.writeText(await text);
      }
      toast.success(t("automatic.diagnosticsCopied"));
    } catch {
      toast.error(t("automatic.diagnosticsFailed"));
    } finally {
      setCopying(false);
    }
  };

  const handleToggleDiagPreview = async () => {
    if (diagPreview !== null) {
      setDiagPreview(null);
      return;
    }
    if (!onDiagnostics) return;
    setDiagLoading(true);
    try {
      const summary = await onDiagnostics();
      setDiagPreview(JSON.stringify(summary, null, 2));
    } catch {
      toast.error(t("automatic.diagnosticsFailed"));
    } finally {
      setDiagLoading(false);
    }
  };

  const feedbackActions = (
    <>
      <Button size="sm" disabled={copying || loading || busy} onClick={() => void reportIssue()}>
        {t("automatic.feedback")}
      </Button>
      <SyncHelpPopover topic="errorRecovery" />
      <Button
        size="sm"
        variant="ghost"
        icon={Copy}
        disabled={copying || loading || busy}
        onClick={() => void handleCopyDiagnostics()}
      >
        {t("automatic.diagnostics")}
      </Button>
      <SyncHelpPopover topic="diagnostics" />
      {onOverwrite && (
        <Button size="sm" disabled={loading || busy} onClick={onOverwrite}>
          {t("mode.overwrite.title")}
        </Button>
      )}
    </>
  );
  if (
    registration?.enabled &&
    status?.runtime.error?.includes("REPLICA_DEVICE_RETIRED") &&
    onRejoin
  )
    return (
      <PairLibrarySection
        providerId={registration.providerId}
        ready={ready && !busy && !loading}
        onRejoin={onRejoin}
      />
    );

  /* ── 未启用增量同步：单卡引导开启（含旧插件本机只读确认） ── */
  if (!registration) {
    return (
      <SettingsGroup
        title={t("automatic.startTitle")}
        action={
          <StatusChip tone={pending.length > 0 ? "warn" : undefined}>
            {busy
              ? t("automatic.preparing")
              : loading
                ? t("automatic.reading")
                : pending.length > 0
                  ? t("automatic.pluginsPendingCount", { amount: pending.length })
                  : t("automatic.off")}
          </StatusChip>
        }
      >
        <div className="space-y-4 px-1 py-1">
          {(busy || status?.runtime.progress) && (
            <ReplicaProgress progress={status?.runtime.progress ?? { stage: "preparing" }} />
          )}
          <dl className="grid grid-cols-2 gap-3">
            <div className="min-w-0">
              <dt className="text-tau-sm text-ink-3">{t("automatic.statService")}</dt>
              <dd className="text-tau-body text-ink-1 mt-0.5 truncate font-medium">
                {providerTitle || t("status.unconfigured")}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="text-tau-sm text-ink-3">{t("automatic.statPlugins")}</dt>
              <dd
                className={cn(
                  "text-tau-body mt-0.5 font-medium",
                  pending.length > 0 ? "text-warn" : "text-ok"
                )}
              >
                {pending.length > 0
                  ? t("automatic.pluginsPendingCount", { amount: pending.length })
                  : t("automatic.pluginsReady")}
              </dd>
            </div>
          </dl>

          {failure !== undefined && (
            <p role="alert" className="text-danger text-tau-meta">
              {failureText}
            </p>
          )}

          {pending.length > 0 && (
            <div className="border-line-2 space-y-2.5 border-t pt-3">
              <p className="text-tau-meta text-ink-2">{t("automatic.pluginPreparation")}</p>
              <ul className="border-line-2 divide-line-2 divide-y rounded-[10px] border">
                {pending.map(item => (
                  <li
                    key={item.pluginId}
                    className="text-tau-meta text-ink-1 flex items-center justify-between gap-2 px-3 py-2"
                  >
                    <span className="font-tau-mono truncate">{item.pluginId}</span>
                    <StatusChip tone="warn">
                      {t("automatic.pluginLegacyCount", {
                        pluginId: item.pluginId,
                        count: item.total,
                      })}
                    </StatusChip>
                  </li>
                ))}
              </ul>
              <div className="flex items-center gap-2">
                <div className="text-tau-meta text-ink-1">
                  <Checkbox
                    checked={localOnly}
                    label={t("automatic.pluginLocalOnly")}
                    disabled={busy || loading}
                    onChange={event => setConsent(event.target.checked ? pendingKey : undefined)}
                  />
                </div>
                <SyncHelpPopover topic="legacyPlugins" />
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2.5">
            <Button
              variant="primary"
              size="sm"
              loading={busy}
              disabled={busy || loading || !status || !ready || (pending.length > 0 && !localOnly)}
              onClick={() =>
                onSet(
                  true,
                  pending.length && localOnly ? pending.map(item => item.pluginId) : undefined
                )
              }
            >
              {t("automatic.enable")}
            </Button>
            {pending.length > 0 && (
              <Button size="sm" icon={RefreshCw} disabled={busy || loading} onClick={onRead}>
                {t("automatic.refresh")}
              </Button>
            )}
            <span className="text-tau-sm text-ink-3">{t("automatic.enableHint")}</span>
            {onDiagnostics && (
              <span className="ml-auto inline-flex flex-wrap items-center gap-1.5">
                {feedbackActions}
              </span>
            )}
          </div>
        </div>
      </SettingsGroup>
    );
  }

  /* ── 已启用增量同步：一处动、其余皆静（顶头冻结 + 固定活动轨 + 稳态摘要） ── */
  const statusDisplay = (() => {
    if (presentation.healthMode === "error")
      return { title: t("automatic.error"), desc: undefined };
    if (presentation.healthMode === "paused")
      return { title: t("automatic.paused"), desc: undefined };
    if (presentation.healthMode === "preparing")
      return { title: t("automatic.preparing"), desc: undefined };
    if (isManualOff)
      return {
        title: t("automatic.manualClosed"),
        desc: t("automatic.manualClosedDesc"),
      };
    if (isRealtimeStable)
      return {
        title: t("automatic.realtimeConnected"),
        desc: undefined,
      };
    if (isRealtimeDegraded)
      return {
        title: t("automatic.realtimeDegraded"),
        desc: t("automatic.realtimeDegradedDesc", { minutes: intervalMin }),
      };
    return { title: t("activity.healthyTitle"), desc: undefined };
  })();

  const attachmentStatus = status?.runtime.resources?.failed.length
    ? t("automatic.attachmentsFailed")
    : status?.runtime.resources?.pending
      ? t("automatic.attachmentsPending")
      : undefined;
  const triggerStatText = !schedule
    ? t("automatic.reading")
    : !schedule.autoSyncEnabled
      ? t("automatic.triggerManual")
      : isRealtimeStable
        ? t("automatic.triggerRealtime")
        : isRealtimeDegraded
          ? t("automatic.triggerDegraded", { minutes: intervalMin })
          : t("automatic.triggerInterval", { minutes: intervalMin });

  const orderedDevices = deviceName && !devices[0]?.current ? [undefined, ...devices] : devices;
  const rollupDevices = formatReplicaWaitingDevices(
    status?.runtime.rollupWaitingActors,
    status?.runtime,
    locale,
    t
  );
  const hasMaintenance = Boolean((hasCollections && onCollection) || rollupDevices);

  const collectionDetails = (plan: ReplicaCollectionProgress) => {
    const detail = describeReplicaCollectionWait(plan, status?.runtime, locale, t);
    if (!detail) return null;
    return (
      <details className="text-tau-sm text-ink-2 min-w-0 basis-full">
        <summary className="cursor-pointer">{t("automatic.collection.details")}</summary>
        <p className="mt-1 [overflow-wrap:anywhere]">{detail}</p>
        {status?.runtime.peers?.issue && onSyncNow && registration.phase === "active" && (
          <Button
            variant="ghost"
            size="sm"
            icon={RefreshCw}
            disabled={collectionDisabled || syncingNow}
            onClick={() => void onSyncNow()}
          >
            {t("automatic.syncNow")}
          </Button>
        )}
      </details>
    );
  };

  const heroIcon = (() => {
    if (presentation.healthMode === "error")
      return {
        tone: "bg-danger-soft text-danger",
        node: <CloudOff size={18} strokeWidth={2} aria-hidden="true" />,
      };
    if (presentation.healthMode === "paused")
      return {
        tone: "bg-warn-soft text-warn",
        node: <Pause size={17} strokeWidth={2.1} aria-hidden="true" />,
      };
    if (presentation.healthMode === "preparing")
      return {
        tone: "bg-accent-soft text-accent-text",
        node: (
          <RefreshCw
            size={17}
            strokeWidth={2.1}
            className="animate-spin [animation-duration:1.6s]"
            aria-hidden="true"
          />
        ),
      };
    if (isRealtimeDegraded)
      return {
        tone: "bg-warn-soft text-warn",
        node: <RadioIcon size={18} strokeWidth={2} aria-hidden="true" />,
      };
    return {
      tone: "bg-ok-soft text-ok",
      node: <CheckCircle2 size={18} strokeWidth={2} aria-hidden="true" />,
    };
  })();

  const timeMeta = lastSyncedText
    ? t("automatic.lastSynced", { time: lastSyncedText })
    : lastCheckedText
      ? t("automatic.lastChecked", { time: lastCheckedText })
      : undefined;

  const statusMetaLine = [providerTitle, statusDisplay.desc, timeMeta].filter(Boolean).join(" · ");

  return (
    <>
      {/* 1. 运行状态（顶头稳态 + 固定高度活动轨 + 稳态三列摘要，日常同步零抖动） */}
      <SettingsGroup bare>
        <Panel pad="none" className="rounded-[16px] p-5">
          <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-3.5">
            <div className="flex min-w-0 flex-[1_1_190px] items-center gap-3.5">
              <span
                className={cn(
                  "grid size-10 shrink-0 place-items-center rounded-[11px] transition-colors duration-200",
                  heroIcon.tone
                )}
              >
                {heroIcon.node}
              </span>
              <div className="min-w-0">
                <p className="text-tau-body-lg text-ink-1 leading-snug font-semibold">
                  {statusDisplay.title}
                </p>
                {statusMetaLine && (
                  <p className="text-tau-sm text-ink-2 mt-0.5 truncate tabular-nums">
                    {statusMetaLine}
                  </p>
                )}
              </div>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {presentation.healthMode === "error" && registration.enabled && (
                <Button
                  variant="primary"
                  size="sm"
                  className="w-[108px]"
                  loading={syncingNow}
                  disabled={
                    busy ||
                    loading ||
                    !ready ||
                    syncingNow ||
                    (registration.phase === "active" && !onSyncNow)
                  }
                  onClick={() =>
                    registration.phase === "active" ? void onSyncNow?.() : onSet(true)
                  }
                >
                  {t("action.retry")}
                </Button>
              )}
              {presentation.healthMode !== "error" &&
                registration.enabled &&
                registration.phase === "active" &&
                onSyncNow && (
                  <Button
                    variant="primary"
                    size="sm"
                    icon={RefreshCw}
                    className="w-[108px]"
                    loading={syncingNow}
                    disabled={busy || loading || !ready || syncingNow}
                    onClick={() => void onSyncNow()}
                  >
                    {t("automatic.syncNow")}
                  </Button>
                )}
              {canAddDevice && (
                <Button
                  variant="secondary"
                  size="sm"
                  icon={QrCode}
                  loading={pairingLoading}
                  disabled={busy || loading}
                  onClick={() => void handleTogglePairing()}
                >
                  {pairingOpen ? t("automatic.hidePairing") : t("automatic.addOtherDevice")}
                </Button>
              )}
              <Button
                variant={registration.enabled ? "ghost" : "primary"}
                size="sm"
                icon={registration.enabled ? Pause : Play}
                loading={busy}
                disabled={busy || loading || !status || (!registration.enabled && !ready)}
                onClick={() => onSet(!registration.enabled)}
              >
                {t(registration.enabled ? "automatic.pause" : "automatic.resume")}
              </Button>
            </div>
          </div>

          <SyncActivityStrip
            view={presentation}
            lastCheckedAt={status?.runtime.lastCheckedAt}
            lastSyncedAt={status?.runtime.lastSyncedAt}
            retryError={
              describeReplicaHttpError(status?.runtime.retryError, t) ?? status?.runtime.retryError
            }
            errorText={failureText}
            isManualOff={isManualOff}
            pendingLocal={status?.runtime.pendingLocal}
          />

          {failure !== undefined && (
            <div className="bg-danger-soft text-ink-1 mt-3.5 space-y-2.5 rounded-[12px] px-3.5 py-3">
              <p role="alert" className="text-tau-meta leading-relaxed">
                {failureText}
                {httpError && !isManualOff && presentation.retrySeconds && (
                  <span className="mt-1 block tabular-nums">
                    {t("activity.errorRetryIn", { seconds: presentation.retrySeconds })}
                  </span>
                )}
              </p>
              {presentation.healthMode === "error" && !httpError && (
                <p className="text-tau-sm text-ink-2 leading-relaxed">
                  {t("help.errorRecovery.body")}
                </p>
              )}
              {onDiagnostics && (
                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={MessageSquare}
                    disabled={copying || loading || busy}
                    onClick={() => void reportIssue()}
                  >
                    {t("automatic.feedback")}
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={Copy}
                    disabled={copying || loading || busy}
                    onClick={() => void handleCopyDiagnostics()}
                  >
                    {t("automatic.diagnostics")}
                  </Button>
                </div>
              )}
            </div>
          )}

          <dl className="border-line-2 mt-4 grid grid-cols-3 gap-4 border-t pt-4">
            <div className="min-w-0">
              <dt className="text-tau-sm text-ink-3">{t("automatic.statPending")}</dt>
              <dd
                className={cn(
                  "text-tau-body mt-1 truncate font-semibold",
                  status?.runtime.pendingLocal ||
                    attachmentStatus ||
                    status?.runtime.backlog?.waiting
                    ? "text-accent-text"
                    : "text-ok"
                )}
              >
                {status?.runtime.pendingLocal || status?.runtime.backlog?.waiting
                  ? t("automatic.pendingYes")
                  : (attachmentStatus ?? t("automatic.pendingNone"))}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="text-tau-sm text-ink-3">{t("automatic.statDevices")}</dt>
              <dd className="text-tau-body text-ink-1 mt-1 font-semibold tabular-nums">
                {activeDevicesCount > 0
                  ? t("automatic.devicesCount", { amount: activeDevicesCount })
                  : "—"}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="text-tau-sm text-ink-3">{t("automatic.statTrigger")}</dt>
              <dd className="text-tau-body text-ink-1 mt-1 truncate font-semibold">
                {triggerStatText}
              </dd>
            </div>
          </dl>

          {canAddDevice && pairingOpen && (
            <div className="border-line-2 mt-4 border-t pt-3.5">
              <div className="mb-2.5 flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-tau-body text-ink-1 font-medium">
                    {t("automatic.addOtherDevice")}
                  </div>
                  <p className="text-tau-sm text-ink-2 mt-0.5">{t("automatic.pairingHint")}</p>
                </div>
                <Button size="sm" variant="ghost" onClick={() => setPairingOpen(false)}>
                  {t("pair.collapse")}
                </Button>
              </div>
              {pairingError ? (
                <p role="alert" className="text-danger text-tau-meta">
                  {pairingError}
                </p>
              ) : (
                <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-[minmax(0,1fr)_168px]">
                  <div className="min-w-0 space-y-2.5">
                    <textarea
                      aria-label={t("pair.localInfo")}
                      rows={4}
                      readOnly
                      value={localPairing}
                      onFocus={event => event.target.select()}
                      className="border-line-1 bg-surface text-ink-1 font-tau-mono text-tau-sm w-full resize-none rounded-[10px] border p-2.5 outline-none"
                    />
                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        variant="primary"
                        icon={Copy}
                        disabled={!localPairing}
                        onClick={() => void handleCopyPairing()}
                      >
                        {t("automatic.copyPairing")}
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={QrCode}
                        disabled={!localPairing}
                        onClick={() => setShowQr(value => !value)}
                      >
                        {showQr ? t("automatic.hideQr") : t("automatic.showQr")}
                      </Button>
                    </div>
                  </div>
                  {showQr && localPairing && (
                    <div className="border-line-1 bg-surface flex flex-col items-center justify-center rounded-[12px] border p-2.5">
                      <QrCodeSvg
                        value={localPairing}
                        size={140}
                        label={t("automatic.qrCaption")}
                        className="rounded-md"
                      />
                      <span className="text-tau-micro text-ink-3 mt-1.5">
                        {t("automatic.qrCaption")}
                      </span>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </Panel>
      </SettingsGroup>

      {/* 2. 自动同步（实时推送在线时按方案 A 隐藏同步频率选择器） */}
      {registration.enabled && !schedule && (
        <SettingsGroup title={t("schedule.title")}>
          <Button size="sm" loading={scheduleBusy} disabled={busy || scheduleBusy} onClick={onRead}>
            {t("automatic.refresh")}
          </Button>
        </SettingsGroup>
      )}
      {registration.enabled && schedule && onConfigure && (
        <SettingsGroup
          title={t("schedule.title")}
          action={
            schedule.autoSyncEnabled && (
              <span className="text-tau-sm text-ink-3 tabular-nums">
                {isRealtimeStable
                  ? t("schedule.nextRealtime")
                  : isRealtimeDegraded
                    ? t("schedule.nextDegraded", { minutes: intervalMin })
                    : t("schedule.nextInterval", { minutes: intervalMin })}
              </span>
            )
          }
        >
          <SettingRow
            title={t("schedule.autoSync")}
            description={
              schedule.autoSyncEnabled
                ? isRealtimeStable
                  ? t("schedule.autoSyncDescRealtime")
                  : isRealtimeDegraded
                    ? t("schedule.autoSyncDescDegraded")
                    : t("schedule.autoSyncDescPoll")
                : t("schedule.autoSyncDescOff")
            }
          >
            <Switch
              aria-label={t("schedule.autoSync")}
              checked={schedule.autoSyncEnabled}
              disabled={scheduleBusy || busy}
              onCheckedChange={checked => void onConfigure({ autoSyncEnabled: checked })}
            />
          </SettingRow>

          {schedule.autoSyncEnabled && !isRealtimeStable && (
            <SettingRow
              title={
                <span className="inline-flex items-center gap-1.5">
                  <span>{t("schedule.frequency")}</span>
                  <SyncHelpPopover topic="frequency" />
                </span>
              }
              description={isRealtimeDegraded ? t("schedule.frequencyDegradedHint") : undefined}
            >
              <Segmented
                label={t("schedule.frequency")}
                size="sm"
                value={String(schedule.pollIntervalMs)}
                disabled={scheduleBusy || busy}
                onValueChange={value => {
                  const next = Number(value) as ReplicaSyncConfiguration["pollIntervalMs"];
                  if (INTERVAL_OPTIONS.includes(next)) void onConfigure({ pollIntervalMs: next });
                }}
              >
                <Segmented.Item value="60000" label={t("schedule.min1")} />
                <Segmented.Item value="300000" label={t("schedule.min5")} />
                <Segmented.Item value="600000" label={t("schedule.min10")} />
              </Segmented>
            </SettingRow>
          )}

          {schedule.autoSyncEnabled && (
            <SettingRow title={t("schedule.foreground")}>
              <Switch
                aria-label={t("schedule.foreground")}
                checked={schedule.syncOnForeground}
                disabled={scheduleBusy || busy}
                onCheckedChange={checked => void onConfigure({ syncOnForeground: checked })}
              />
            </SettingRow>
          )}
        </SettingsGroup>
      )}

      {/* 3. 附件下载方式（仅对本机生效） */}
      {registration.enabled && schedule && onConfigure && (
        <SettingsGroup
          title={
            <span className="inline-flex items-center gap-1.5">
              <span>{t("downloadMode.title")}</span>
              <SyncHelpPopover topic="downloadMode" />
            </span>
          }
          action={<span className="text-tau-sm text-ink-3">{t("downloadMode.localOnly")}</span>}
        >
          <div className={`px-3 py-2.5 ${ROW_DIVIDER}`}>
            <Radio
              name="desktop-resource-download-mode"
              value="on-demand"
              checked={schedule.resourceDownloadMode === "on-demand"}
              disabled={scheduleBusy || busy}
              onChange={() => void onConfigure({ resourceDownloadMode: "on-demand" })}
              label={
                <span className="text-tau-body text-ink-1 inline-flex items-center gap-1.5 font-medium">
                  <span>{t("downloadMode.onDemand")}</span>
                  <StatusChip tone="accent">{t("downloadMode.onDemandBadge")}</StatusChip>
                </span>
              }
              description={
                <span className="text-tau-meta text-ink-2">{t("downloadMode.onDemandDesc")}</span>
              }
            />
          </div>
          <div className={`px-3 py-2.5 ${ROW_DIVIDER}`}>
            <Radio
              name="desktop-resource-download-mode"
              value="idle-prefetch"
              checked={schedule.resourceDownloadMode === "idle-prefetch"}
              disabled={scheduleBusy || busy}
              onChange={() => void onConfigure({ resourceDownloadMode: "idle-prefetch" })}
              label={
                <span className="text-tau-body text-ink-1 font-medium">
                  {t("downloadMode.idlePrefetch")}
                </span>
              }
              description={
                <span className="text-tau-meta text-ink-2">
                  {t("downloadMode.idlePrefetchDesc")}
                </span>
              }
            />
          </div>
        </SettingsGroup>
      )}

      {/* 4. 已同步设备（「本机名称」行内就地编辑，不再悬浮在页面最顶部） */}
      {orderedDevices.length > 0 && (
        <SettingsGroup title={t("automatic.devices")}>
          {orderedDevices.map(device => {
            const local = !device || device.current;
            const at = new Date(device?.watermark?.updatedAt ?? NaN);
            return (
              <div
                key={local ? "local" : `peer:${device.actor}`}
                className={`flex min-h-14 items-center gap-3 px-3 py-2.5 ${ROW_DIVIDER}`}
              >
                <span
                  className={cn(
                    "grid size-8 shrink-0 place-items-center rounded-[10px]",
                    local ? "bg-accent-soft text-accent-text" : "bg-hover text-ink-2"
                  )}
                >
                  <Laptop size={15} strokeWidth={1.8} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-tau-body text-ink-1 flex flex-wrap items-center gap-1.5 font-medium">
                    <span className="truncate">
                      {local && deviceName ? t("deviceName.label") : device?.name}
                    </span>
                    {local && <StatusChip tone="accent">{t("automatic.thisDevice")}</StatusChip>}
                    {device && (
                      <>
                        <span className="font-tau-mono text-tau-micro text-ink-3">
                          {device.actor.slice(0, 8)}
                        </span>
                        <StatusChip tone={device.state === "active" ? "ok" : "warn"}>
                          {t(`automatic.device.${device.state}`)}
                        </StatusChip>
                      </>
                    )}
                  </div>
                  <div className="text-tau-sm text-ink-3 mt-0.5 tabular-nums">
                    {!device
                      ? t("deviceName.hint")
                      : Number.isFinite(at.getTime())
                        ? at.toLocaleString(locale)
                        : t("automatic.device.noTime")}
                  </div>
                </div>
                {local && deviceName ? (
                  <DeviceNameEditor name={deviceName} />
                ) : !local && onRetire ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-danger hover:bg-danger-soft"
                    disabled={busy || loading || !ready || !registration.enabled}
                    onClick={() => setRetiring(device.actor)}
                  >
                    {t("automatic.removeDevice")}
                  </Button>
                ) : null}
              </div>
            );
          })}
        </SettingsGroup>
      )}

      {/* 5. 云端空间维护与诊断（常态克制折叠，诊断工具安静收纳于此） */}
      {(hasMaintenance || onDiagnostics) && (
        <SettingsGroup
          title={
            <span className="inline-flex items-center gap-1.5">
              <span>{t("maintenance.title")}</span>
              {hasCollections && <SyncHelpPopover topic="cloudGc" />}
            </span>
          }
          action={
            hasMaintenance &&
            !hasVisiblePlans && (
              <Button
                size="sm"
                variant="ghost"
                icon={maintenanceExpanded ? ChevronDown : ChevronRight}
                onClick={() => setMaintenanceExpanded(value => !value)}
              >
                {maintenanceExpanded ? t("maintenance.hide") : t("maintenance.check")}
              </Button>
            )
          }
        >
          {status?.runtime.deleteForbidden && (
            <p role="status" className="text-tau-sm text-ink-1 px-3 py-2.5">
              {t("automatic.collection.deleteForbidden")}
            </p>
          )}
          {rollupDevices && (maintenanceExpanded || hasVisiblePlans) && (
            <details className="text-tau-sm text-ink-2 px-3 py-2.5">
              <summary className="cursor-pointer">{t("maintenance.snapshotDetails")}</summary>
              <p className="mt-1 [overflow-wrap:anywhere]">
                {t("maintenance.snapshotWaiting", { devices: rollupDevices })}
              </p>
            </details>
          )}
          {hasCollections &&
            onCollection &&
            (!hasVisiblePlans && !maintenanceExpanded ? (
              <p className="text-tau-meta text-ink-2 px-3 py-2.5">{t("maintenance.idleSummary")}</p>
            ) : (
              collections.map(
                ({ target, prefix, value: collection }) =>
                  collection && (
                    <div key={target} className={`space-y-2.5 px-3 py-3 ${ROW_DIVIDER}`}>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="text-tau-body text-ink-1 font-medium">
                            {t(`${prefix}.title`)}
                          </div>
                          <p className="text-tau-sm text-ink-3 mt-0.5">
                            {t(`${prefix}.description`)}
                          </p>
                        </div>
                        {collection.canPlan && (
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={collectionDisabled || collecting}
                            onClick={() => onCollection({ action: "dry-run", target })}
                          >
                            {t(`${prefix}.inspect`)}
                          </Button>
                        )}
                      </div>
                      {collection.plans.length > 0 && (
                        <ul className="space-y-2">
                          {[...collection.plans].reverse().map(plan => (
                            <li
                              key={plan.id}
                              className="border-line-2 flex flex-wrap items-center justify-between gap-2 rounded-[10px] border px-3 py-2"
                            >
                              <p role="status" className="text-tau-meta text-ink-1">
                                {t(`${prefix}.${plan.phase}`, {
                                  count: "objects" in plan ? plan.objects : plan.entries,
                                  size:
                                    "declaredBytes" in plan
                                      ? formatSyncFileSize(plan.declaredBytes, locale)
                                      : "",
                                })}
                              </p>
                              <div className="flex items-center gap-2">
                                {plan.phase === "dry-run" && collection.canExecute && (
                                  <Button
                                    size="sm"
                                    variant="primary"
                                    disabled={collectionDisabled || collecting}
                                    onClick={() =>
                                      onCollection({ action: "execute", id: plan.id, target })
                                    }
                                  >
                                    {t(`${prefix}.execute`)}
                                  </Button>
                                )}
                                {(plan.phase === "waiting" || plan.phase === "quarantine") && (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    className="text-danger hover:bg-danger-soft"
                                    disabled={collectionDisabled}
                                    onClick={() =>
                                      onCollection({ action: "cancel", id: plan.id, target })
                                    }
                                  >
                                    {t("automatic.collection.cancel")}
                                  </Button>
                                )}
                              </div>
                              {collectionDetails(plan)}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )
              )
            ))}
          {onDiagnostics && (
            <div className={`space-y-2.5 px-3 py-2.5 ${ROW_DIVIDER}`}>
              <div className="flex flex-wrap items-center gap-1.5">
                {feedbackActions}
                <Button
                  size="sm"
                  variant="ghost"
                  loading={diagLoading}
                  disabled={loading || busy}
                  onClick={() => void handleToggleDiagPreview()}
                >
                  {diagPreview !== null ? t("automatic.hideDiag") : t("automatic.previewDiag")}
                </Button>
              </div>
              {diagPreview !== null && (
                <pre className="border-line-1 bg-surface text-ink-1 font-tau-mono text-tau-micro max-h-[220px] overflow-auto rounded-[10px] border p-3 leading-relaxed">
                  {diagPreview}
                </pre>
              )}
            </div>
          )}
        </SettingsGroup>
      )}

      <ConfirmDialog
        open={Boolean(deviceToRemove)}
        onOpenChange={open => {
          if (!open) setRetiring(undefined);
        }}
        title={t("automatic.removeDevice")}
        context={deviceToRemove && `${deviceToRemove.name} · ${deviceToRemove.actor.slice(0, 8)}`}
        description={
          <span className="inline-flex flex-wrap items-center gap-1.5">
            <span>{t("automatic.removeDeviceDescription")}</span>
            <SyncHelpPopover topic="removeDevice" />
          </span>
        }
        confirmText={t("automatic.removeDevice")}
        confirmDisabled={busy || loading || !ready || !registration.enabled || !deviceToRemove}
        onConfirm={() => {
          if (deviceToRemove && registration.enabled && !busy && !loading && ready) {
            onRetire?.(deviceToRemove.actor);
            setRetiring(undefined);
          }
        }}
      />
    </>
  );
}
