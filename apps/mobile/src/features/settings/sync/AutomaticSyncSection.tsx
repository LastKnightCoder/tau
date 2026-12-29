import {
  describeReplicaCollectionWait,
  describeReplicaHttpError,
  type ReplicaCollectionProgress,
} from "@tau/database-replication/activity";
import { replicaSyncState } from "@tau/database-replication/progress";
import { replicaFeedbackMessage } from "@tau/database-replication/feedback";
import {
  historyReplayBlocked,
  type ReplicaDiagnosticSummary,
} from "@tau/database-replication/diagnostics";
import { getNavigator } from "../../../router";
import { prepareSyncFeedback, hasFeedbackDraft } from "../feedback/useFeedbackDraft";
import { APP_FEEDBACK_LIMITS } from "../../../services/appFeedback";
import { SyncSegments } from "./SyncSegments";
import { ReplicaProgress } from "./ReplicaProgress";
import { SyncActivityStrip } from "./SyncActivityStrip";
import { useTimedPresentation } from "@tau/shared/use-timed-presentation";
import { replicaPresentation, visibleReplicaDevices } from "@tau/database-replication/presentation";
import { DeviceNameEditSheet } from "./DeviceNameRow";
import { toast } from "../../../components/toast";
import type {
  MainReplicaControlStatus,
  ReplicaCollectionTarget,
} from "@tau/database-replication/main/registration";
import type { ReplicaSyncConfiguration } from "@tau/database-replication/schedule";
import { QrCodeSvg } from "@tau/shared/qr-code";
import { useEffect, useId, useState, type ReactNode } from "react";
import {
  Check,
  ChevronRight,
  CloudAlert,
  Copy,
  LoaderCircle,
  MessageSquare,
  Pause,
  Play,
  Plus,
  Radio,
  RefreshCw,
} from "lucide-react";
import { Checkbox, Switch } from "@tau/ui";
import { ActionSheet, type ActionSheetItem } from "../../../components/ActionSheet";
import { BottomSheet } from "../../../components/BottomSheet";
import { GroupLabel } from "../../../components/GroupLabel";
import { GroupCard, GroupRow } from "../components/ui";
import { ActionButton } from "../storage/fields";
import { formatSyncFileSize } from "./format";
import { syncTranslator, useSyncI18n } from "./i18n";
import { MobileConfirmDialog } from "../../../components/MobileConfirmDialog";
import { SyncHelpButton, SyncHelpSheet, type MobileSyncHelpTopic } from "./SyncHelpSheet";

const INTERVAL_OPTIONS: readonly {
  value: ReplicaSyncConfiguration["pollIntervalMs"];
  labelKey: "schedule.min1" | "schedule.min5" | "schedule.min10";
}[] = [
  { value: 60_000, labelKey: "schedule.min1" },
  { value: 300_000, labelKey: "schedule.min5" },
  { value: 600_000, labelKey: "schedule.min10" },
];

const HERO_PRIMARY_BTN =
  "bg-accent text-ink-inverse shadow-lift flex min-h-[38px] min-w-0 items-center justify-center gap-1.5 rounded-[11px] px-3.5 text-tau-meta font-semibold py-1.5 leading-snug text-pretty [overflow-wrap:anywhere] transition-colors active:bg-accent-hover disabled:opacity-50";

const HERO_SECONDARY_BTN =
  "border-line-1 bg-surface text-ink-1 shadow-card flex min-h-[38px] min-w-0 max-w-full items-center justify-center gap-1.5 rounded-[11px] border px-3.5 text-tau-meta font-semibold py-1.5 leading-snug text-pretty [overflow-wrap:anywhere] transition-colors active:bg-hover disabled:opacity-50";

const HERO_SUBTLE_BTN =
  "border-line-1 bg-hover text-ink-1 active:bg-press flex min-h-10 min-w-0 items-center justify-center gap-1.5 rounded-[10px] border px-2 py-1.5 text-tau-sm leading-snug text-pretty [overflow-wrap:anywhere] [&>svg]:shrink-0 font-semibold transition-colors disabled:opacity-50";

function formatLastSynced(timestamp: number | undefined, locale: string): string | null {
  if (!timestamp || !Number.isFinite(timestamp)) return null;
  return new Date(timestamp).toLocaleTimeString(locale, {
    hour: "2-digit",
    minute: "2-digit",
  });
}

async function copyDiagnostics(read: () => Promise<ReplicaDiagnosticSummary>) {
  const text = read().then(summary => JSON.stringify(summary, null, 2));
  if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
    // WebKit 要求在点击手势内发起写入，WebView 则可能在读取完成前拒绝写入。
    const data = text.then(value => new Blob([value], { type: "text/plain" }));
    void data.catch(() => undefined);
    try {
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": data })]);
      return;
    } catch {
      // 复用同一次只读采样。
    }
  }
  const value = await text;
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return;
    } catch {
      // Android WebView 可能拒绝两种异步写入。
    }
  }
  let written = false;
  const copy = (event: ClipboardEvent) => {
    if (!event.clipboardData) return;
    event.clipboardData.setData("text/plain", value);
    event.preventDefault();
    event.stopImmediatePropagation();
    written = true;
  };
  document.addEventListener("copy", copy, true);
  try {
    if (document.execCommand?.("copy") && written) return;
  } catch {
    // 仍可手动选择文本。
  } finally {
    document.removeEventListener("copy", copy, true);
  }
  return value;
}

export function AutomaticSyncSection(props: {
  readonly deviceName?: string;
  readonly status?: MainReplicaControlStatus;
  readonly schedule?: ReplicaSyncConfiguration;
  readonly scheduleBusy?: boolean;
  readonly syncingNow?: boolean;
  readonly startup?: "preparing" | "upgrading";
  readonly error?: unknown;
  readonly busy: boolean;
  readonly loading: boolean;
  readonly ready: boolean;
  readonly afterDevices?: ReactNode;
  readonly onRegisterMore?: (open: (() => void) | null) => void;
  readonly onSet: (enabled: boolean, localReadOnlyPlugins?: readonly string[]) => void;
  readonly onRead: () => void;
  readonly onSyncNow?: () => Promise<MainReplicaControlStatus | undefined> | void;
  readonly onConfigure?: (patch: Partial<ReplicaSyncConfiguration>) => Promise<unknown> | void;
  readonly onDiagnostics?: () => Promise<ReplicaDiagnosticSummary>;
  readonly onDescribePairing?: () => Promise<string>;
  readonly onRetire?: (actor: string) => void;
  readonly removingActor?: string;
  readonly onCancelCollection?: (id: string, target?: ReplicaCollectionTarget) => void;
}) {
  const { locale } = useSyncI18n();
  const downloadModeName = useId();
  const [copying, setCopying] = useState(false);
  const [manualCopy, setManualCopy] = useState<string>();
  const [retiring, setRetiring] = useState<string>();
  const [helpTopic, setHelpTopic] = useState<MobileSyncHelpTopic | null>(null);
  const [pairingOpen, setPairingOpen] = useState(false);
  const [pairingLoading, setPairingLoading] = useState(false);
  const [localPairing, setLocalPairing] = useState("");
  const [pairingError, setPairingError] = useState("");
  const [showQr, setShowQr] = useState(true);
  const [moreOpen, setMoreOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);

  const registration = props.status?.registration;
  const hasRegistration = Boolean(registration);

  const registerMore = props.onRegisterMore;
  useEffect(() => {
    if (!registerMore) return;
    registerMore(hasRegistration ? () => setMoreOpen(true) : null);
    return () => registerMore(null);
  }, [registerMore, hasRegistration]);

  const orderedDevices = visibleReplicaDevices(props.status?.runtime, props.removingActor);
  const deviceToRemove = orderedDevices.find(
    device => device.actor === retiring && !device.current
  );
  const canAddDevice = Boolean(
    registration?.enabled && registration.phase === "active" && props.onDescribePairing
  );
  const collections = [
    {
      target: "resources" as const,
      prefix: "automatic.collection" as const,
      value: props.status?.runtime.collection,
    },
    {
      target: "history" as const,
      prefix: "automatic.historyCollection" as const,
      value: props.status?.runtime.historyCollection,
    },
  ];
  const activeCollections = collections.filter(item =>
    item.value?.plans.some(plan => plan.phase === "waiting" || plan.phase === "quarantine")
  );
  const pending = !registration ? (props.status?.pluginStorage?.undeclared ?? []) : [];
  const pendingKey = JSON.stringify(pending.map(item => [item.pluginId, item.total]));
  const [consent, setConsent] = useState<string>();
  const localOnly = consent === pendingKey;
  const runtime = props.status?.runtime;
  const failure = runtime?.error ?? props.error;
  const httpError = describeReplicaHttpError(failure, syncTranslator.t);
  const failureText =
    failure === undefined
      ? undefined
      : (httpError ??
        (String(failure).includes("REPLICA_BACKUP_FAILED")
          ? syncTranslator.t("automatic.backupFailed")
          : failure instanceof Error
            ? failure.message
            : String(failure)));
  const canDiagnose = Boolean(props.onDiagnostics) && !copying && !props.loading && !props.busy;

  const schedule = props.schedule;
  const intervalMin = schedule ? Math.round(schedule.pollIntervalMs / 60_000) : 0;
  const presentation = useTimedPresentation(replicaPresentation, {
    enabled: Boolean(registration?.enabled),
    registrationPhase: registration?.phase,
    autoSyncEnabled: schedule?.autoSyncEnabled,
    syncingNow: props.syncingNow,
    busy: props.busy,
    hasError: failure !== undefined,
    runtime,
  });
  const isRealtimeStable =
    presentation.realtimeStatus === "connected" ||
    presentation.realtimeStatus === "reconnecting-grace";
  const isRealtimeDegraded = presentation.realtimeStatus === "degraded";
  const isManualOff = Boolean(registration?.enabled && schedule && !schedule.autoSyncEnabled);
  const lastCheckedText = formatLastSynced(runtime?.lastCheckedAt, locale);
  const lastSyncedText = formatLastSynced(runtime?.lastSyncedAt, locale);

  const openPairingSheet = async () => {
    setPairingOpen(true);
    if (localPairing || !props.onDescribePairing) return;
    setPairingLoading(true);
    setPairingError("");
    try {
      const value = await props.onDescribePairing();
      setLocalPairing(value);
    } catch (issue) {
      setPairingError(issue instanceof Error ? issue.message : String(issue));
    } finally {
      setPairingLoading(false);
    }
  };

  const [pendingMessage, setPendingMessage] = useState<string>();
  const openReport = (message: string) => {
    prepareSyncFeedback(message);
    getNavigator().push("settingsModule", { module: "feedback" });
  };
  const reportIssue = async () => {
    if (!props.onDiagnostics) return;
    setCopying(true);
    try {
      const message = replicaFeedbackMessage(
        syncTranslator.t("automatic.feedbackIntro"),
        await props.onDiagnostics(),
        APP_FEEDBACK_LIMITS.message,
        props.status?.runtime.phase
      );
      if (hasFeedbackDraft()) setPendingMessage(message);
      else openReport(message);
    } catch {
      toast.error(syncTranslator.t("automatic.feedbackFailed"));
    } finally {
      setCopying(false);
    }
  };
  const handleCopyDiagnostics = async () => {
    if (!props.onDiagnostics) return;
    setCopying(true);
    setManualCopy(undefined);
    try {
      const remaining = await copyDiagnostics(props.onDiagnostics);
      if (remaining !== undefined) setManualCopy(remaining);
      else toast.success(syncTranslator.t("automatic.diagnosticsCopied"));
    } catch {
      toast.error(syncTranslator.t("automatic.diagnosticsFailed"));
    } finally {
      setCopying(false);
    }
  };

  const hasCurrentPeer = orderedDevices.some(device => device.current);

  const manualCopySheet = (
    <BottomSheet
      open={manualCopy !== undefined}
      title={syncTranslator.t("automatic.diagnostics")}
      onClose={() => setManualCopy(undefined)}
    >
      <label className="text-ink-2 text-tau-sm block space-y-2">
        {syncTranslator.t("automatic.diagnosticsManual")}
        <textarea
          className="border-line-1 text-ink-1 block h-[40dvh] w-full resize-none rounded-lg border p-3 font-mono text-sm select-text"
          readOnly
          spellCheck={false}
          value={manualCopy ?? ""}
          onFocus={event => event.currentTarget.select()}
        />
      </label>
    </BottomSheet>
  );

  const replaceDraftDialog = (
    <MobileConfirmDialog
      open={pendingMessage !== undefined}
      title={syncTranslator.t("automatic.replaceDraft")}
      onCancel={() => setPendingMessage(undefined)}
      onConfirm={() => {
        if (!pendingMessage) return;
        try {
          openReport(pendingMessage);
        } catch {
          toast.error(syncTranslator.t("automatic.feedbackFailed"));
        } finally {
          setPendingMessage(undefined);
        }
      }}
    />
  );

  /* ── 未启用增量同步：紧凑引导卡 ── */
  if (!registration) {
    const phase = props.busy
      ? "preparing"
      : props.loading
        ? "reading"
        : !props.status && failure
          ? "error"
          : "off";
    return (
      <>
        <GroupLabel className="text-[12.5px] font-medium">
          {syncTranslator.t("automatic.title")}
        </GroupLabel>
        <section className="setting-group space-y-3 px-4 py-3.5">
          <div className="flex items-center justify-between gap-2">
            <p role="status" className="text-ink-1 text-[15px] font-semibold">
              {syncTranslator.t(`automatic.${phase}`)}
            </p>
          </div>
          <p className="text-ink-2 text-tau-sm leading-relaxed text-pretty [overflow-wrap:anywhere]">
            {syncTranslator.t("automatic.enableHint")}
          </p>
          {props.busy && (
            <ReplicaProgress progress={props.status?.runtime.progress} fallbackStage="preparing" />
          )}
          {failure !== undefined && (
            <p
              role="alert"
              className="bg-danger-soft text-ink-1 rounded-[10px] px-3 py-2 text-[12.5px] leading-relaxed text-pretty [overflow-wrap:anywhere]"
            >
              {failureText}
            </p>
          )}
          {pending.length > 0 && (
            <div className="space-y-2">
              <p className="text-ink-2 text-tau-sm">
                {syncTranslator.t("automatic.pluginPreparation")}
              </p>
              <ul className="text-ink-2 space-y-1 text-[12.5px]">
                {pending.map(item => (
                  <li key={item.pluginId}>
                    {syncTranslator.t("automatic.pluginLegacyCount", {
                      pluginId: item.pluginId,
                      count: item.total,
                    })}
                  </li>
                ))}
              </ul>
              <div className="flex items-center gap-1.5">
                <div className="text-ink-1 text-tau-sm">
                  <Checkbox
                    checked={localOnly}
                    label={syncTranslator.t("automatic.pluginLocalOnly")}
                    disabled={props.busy || props.loading}
                    onChange={event => setConsent(event.target.checked ? pendingKey : undefined)}
                  />
                </div>
                <SyncHelpButton topic="legacyPlugins" onOpen={setHelpTopic} />
              </div>
            </div>
          )}
          <div className="flex flex-wrap gap-2 pt-0.5">
            <button
              type="button"
              disabled={
                props.busy ||
                props.loading ||
                !props.status ||
                (pending.length > 0 && !localOnly) ||
                !props.ready
              }
              onClick={() =>
                props.onSet(
                  true,
                  pending.length && localOnly ? pending.map(item => item.pluginId) : undefined
                )
              }
              className={`${HERO_PRIMARY_BTN} grow basis-32`}
            >
              {props.busy && (
                <LoaderCircle size={15} className="shrink-0 animate-spin" aria-hidden="true" />
              )}
              {syncTranslator.t("automatic.enable")}
            </button>
            {pending.length > 0 && (
              <button
                type="button"
                disabled={props.busy || props.loading}
                onClick={props.onRead}
                className={HERO_SECONDARY_BTN}
              >
                {syncTranslator.t("automatic.refresh")}
              </button>
            )}
          </div>
          {failure !== undefined && props.onDiagnostics && (
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,136px),1fr))] gap-2">
              <button
                type="button"
                disabled={!canDiagnose}
                onClick={() => void reportIssue()}
                className={HERO_SUBTLE_BTN}
              >
                <MessageSquare size={13.5} aria-hidden="true" />
                {syncTranslator.t("automatic.feedback")}
              </button>
              <button
                type="button"
                disabled={!canDiagnose}
                onClick={() => void handleCopyDiagnostics()}
                className={HERO_SUBTLE_BTN}
              >
                <Copy size={13.5} aria-hidden="true" />
                {syncTranslator.t("automatic.diagnostics")}
              </button>
            </div>
          )}
        </section>
        {replaceDraftDialog}
        {manualCopySheet}
        <SyncHelpSheet topic={helpTopic} onClose={() => setHelpTopic(null)} />
      </>
    );
  }

  /* ── 已启用增量同步：一处动、其余皆静（顶头冻结 + 60px 活动轨 + 永驻操作按钮） ── */
  const canPause = registration.enabled && !props.busy && !props.loading;
  const canResume = !registration.enabled && !props.busy && !props.loading && props.ready;
  const failureMessage = failureText ?? syncTranslator.t("automatic.errorFallbackDesc");
  const blockedHistory = historyReplayBlocked(failureMessage.split(":", 1)[0]);
  const errorText = blockedHistory
    ? syncTranslator.t("automatic.historyBlocked")
    : failureMessage.includes("REPLICA_CAPTURE_PENDING")
      ? syncTranslator.t("automatic.capturePending")
      : /SQLITE_IOERR|REPLICA_PAGES_IO/.test(failureMessage)
        ? syncTranslator.t("automatic.pageIO")
        : failureMessage;

  const activeDevicesCount = orderedDevices.length;
  const channelLabel = !schedule
    ? undefined
    : !schedule.autoSyncEnabled
      ? syncTranslator.t("activity.channelManual")
      : isRealtimeStable
        ? syncTranslator.t("activity.channelRealtime")
        : syncTranslator.t("activity.channelPoll", { minutes: intervalMin });
  const metaLeft = [
    channelLabel,
    activeDevicesCount > 0
      ? syncTranslator.t("activity.devicesCount", { amount: activeDevicesCount })
      : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  const metaRight = lastSyncedText
    ? syncTranslator.t("automatic.lastSynced", { time: lastSyncedText })
    : lastCheckedText
      ? syncTranslator.t("automatic.lastChecked", { time: lastCheckedText })
      : "";

  const hero = (() => {
    if (presentation.healthMode === "error")
      return {
        tone: "bg-danger-soft text-danger",
        icon: <CloudAlert size={17} strokeWidth={2.1} aria-hidden="true" />,
        title: syncTranslator.t(blockedHistory ? "automatic.historyTitle" : "automatic.errorTitle"),
        badge: syncTranslator.t("status.error"),
        badgeTone: "bg-danger-soft text-danger",
        liveDot: false,
      };
    if (presentation.healthMode === "paused")
      return {
        tone: "bg-warn-soft text-warn",
        icon: <Pause size={16} strokeWidth={2.2} aria-hidden="true" />,
        title: syncTranslator.t("automatic.pausedTitle"),
        badge: syncTranslator.t("automatic.badgePaused"),
        badgeTone: "bg-warn-soft text-warn",
        liveDot: false,
      };
    if (presentation.healthMode === "preparing")
      return {
        tone: "bg-accent-soft text-accent-text",
        icon: (
          <RefreshCw
            size={17}
            strokeWidth={2.2}
            className="animate-spin [animation-duration:1.6s]"
            aria-hidden="true"
          />
        ),
        title: syncTranslator.t("automatic.preparing"),
        badge: syncTranslator.t("mode.incremental"),
        badgeTone: "bg-accent-soft text-accent-text",
        liveDot: false,
      };
    if (isRealtimeDegraded)
      return {
        tone: "bg-warn-soft text-warn",
        icon: <Radio size={17} strokeWidth={2.1} aria-hidden="true" />,
        title: syncTranslator.t("automatic.realtimeDegraded"),
        badge: syncTranslator.t("automatic.badgeDegraded"),
        badgeTone: "bg-warn-soft text-warn",
        liveDot: false,
      };
    if (isRealtimeStable)
      return {
        tone: "bg-ok-soft text-ok",
        icon: <Check size={17} strokeWidth={2.4} aria-hidden="true" />,
        title: syncTranslator.t("activity.healthyTitle"),
        badge: syncTranslator.t("automatic.badgeRealtime"),
        badgeTone: "bg-ok-soft text-ok",
        liveDot: true,
      };
    return {
      tone: "bg-ok-soft text-ok",
      icon: <Check size={17} strokeWidth={2.4} aria-hidden="true" />,
      title: syncTranslator.t(isManualOff ? "automatic.manualClosed" : "activity.healthyTitle"),
      badge: syncTranslator.t("mode.incremental"),
      badgeTone: "bg-accent-soft text-accent-text",
      liveDot: false,
    };
  })();

  const syncDisabled = Boolean(
    props.busy || props.loading || !props.ready || props.syncingNow || props.startup
  );
  const runSyncNow = () => {
    void Promise.resolve(props.onSyncNow?.())
      .then(status => {
        if (status && replicaSyncState(status.runtime).confirmed)
          toast.success(syncTranslator.t("automatic.syncNowDone"));
      })
      .catch(error =>
        toast.error(
          describeReplicaHttpError(error, syncTranslator.t) ??
            syncTranslator.t("automatic.syncNowFailed")
        )
      );
  };

  const collectionDetails = (plan: ReplicaCollectionProgress) => {
    const detail = describeReplicaCollectionWait(plan, runtime, locale, syncTranslator.t);
    if (!detail) return null;
    return (
      <details className="text-ink-2 text-[13px] leading-relaxed">
        <summary className="py-2">{syncTranslator.t("automatic.collection.details")}</summary>
        <p className="[overflow-wrap:anywhere]">{detail}</p>
        {runtime?.peers?.issue && props.onSyncNow && registration.phase === "active" && (
          <button
            type="button"
            disabled={syncDisabled || !registration.enabled}
            onClick={runSyncNow}
            className={`${HERO_SUBTLE_BTN} mt-2`}
          >
            {syncTranslator.t("automatic.syncNow")}
          </button>
        )}
      </details>
    );
  };

  const moreItems: ActionSheetItem[] = [
    registration.enabled
      ? {
          key: "pause",
          label: syncTranslator.t("automatic.pause"),
          desc: syncTranslator.t("automatic.pauseDesc"),
          icon: <Pause size={16} aria-hidden="true" />,
          tone: "butter",
          disabled: !canPause,
          onClick: () => props.onSet(false),
        }
      : {
          key: "resume",
          label: syncTranslator.t("automatic.resume"),
          icon: <Play size={16} aria-hidden="true" />,
          tone: "sage",
          disabled: !canResume,
          onClick: () => props.onSet(true),
        },
    ...(props.onDiagnostics
      ? [
          {
            key: "diagnostics",
            disabled: !canDiagnose,
            label: syncTranslator.t("automatic.diagnostics"),
            desc: syncTranslator.t("automatic.diagnosticsPrivacyShort"),
            icon: <Copy size={16} aria-hidden="true" />,
            tone: "sky" as const,
            onClick: () => void handleCopyDiagnostics(),
          },
          {
            key: "feedback",
            disabled: !canDiagnose,
            label: syncTranslator.t("automatic.feedback"),
            icon: <MessageSquare size={16} aria-hidden="true" />,
            tone: "apricot" as const,
            onClick: () => void reportIssue(),
          },
        ]
      : []),
  ];

  return (
    <>
      {/* 1. 零抖动同步状态卡（顶头稳态 + 60px 固定活动轨 + 永驻操作按钮） */}
      <section className="setting-group p-4 text-left">
        <div className="flex items-center gap-2.5">
          <span
            className={`grid size-8 shrink-0 place-items-center rounded-[10px] transition-colors duration-200 ${hero.tone}`}
          >
            {hero.icon}
          </span>
          <h2 className="text-ink-1 text-tau-title min-w-0 flex-1 truncate leading-tight font-bold tracking-tight">
            {hero.title}
          </h2>
          <span
            className={`text-tau-tiny inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 font-semibold ${hero.badgeTone}`}
          >
            {hero.liveDot && <span className="bg-ok size-1.5 rounded-full" aria-hidden="true" />}
            {hero.badge}
          </span>
        </div>

        {props.startup && registration.enabled && registration.phase === "active" ? (
          <div
            role="status"
            className="bg-hover text-tau-sm mt-3 flex h-[60px] items-center gap-2 rounded-[12px] px-3"
          >
            <LoaderCircle size={15} className="animate-spin" aria-hidden="true" />
            {syncTranslator.t(`automatic.${props.startup}`)}
          </div>
        ) : (
          <SyncActivityStrip
            view={presentation}
            lastCheckedAt={runtime?.lastCheckedAt}
            lastSyncedAt={runtime?.lastSyncedAt}
            retryError={
              runtime?.retryError && historyReplayBlocked(runtime.retryError.split(":", 1)[0])
                ? syncTranslator.t("automatic.historyTitle")
                : (describeReplicaHttpError(runtime?.retryError, syncTranslator.t) ??
                  runtime?.retryError)
            }
            errorText={presentation.healthMode === "error" ? errorText : undefined}
            isManualOff={isManualOff}
            pendingLocal={runtime?.pendingLocal}
          />
        )}

        <div className="text-ink-3 text-tau-micro mt-2.5 flex h-5 items-center justify-between gap-2 tabular-nums">
          <span className="min-w-0 truncate">{metaLeft}</span>
          <span className="min-w-0 truncate text-right">{metaRight}</span>
        </div>

        {props.error !== undefined && presentation.healthMode !== "error" && (
          <div
            role="alert"
            className="bg-danger-soft text-ink-1 text-tau-sm mt-3 rounded-[10px] p-3 [overflow-wrap:anywhere]"
          >
            {errorText}
            <button
              type="button"
              className={HERO_SUBTLE_BTN + " mt-2"}
              disabled={props.busy || props.scheduleBusy}
              onClick={props.onRead}
            >
              {syncTranslator.t("activity.refresh")}
            </button>
          </div>
        )}
        {/* 同步异常：全宽错误说明 + 重试主按钮 + 诊断按钮 */}
        {presentation.healthMode === "error" && (
          <>
            <p
              role="alert"
              className="bg-danger-soft text-ink-1 mt-2.5 rounded-[10px] px-3 py-2 text-[12.5px] leading-relaxed text-pretty [overflow-wrap:anywhere]"
            >
              {errorText}
              {httpError && !isManualOff && presentation.retrySeconds && (
                <span className="mt-1 block tabular-nums">
                  {syncTranslator.t("activity.errorRetryIn", {
                    seconds: presentation.retrySeconds,
                  })}
                </span>
              )}
            </p>
            <div className="mt-3 space-y-2">
              {registration.enabled && registration.phase === "requested" ? (
                <button
                  type="button"
                  disabled={props.busy || props.loading || !props.ready}
                  onClick={() => props.onSet(true)}
                  className={`${HERO_PRIMARY_BTN} w-full`}
                >
                  {props.busy && (
                    <LoaderCircle size={15} className="shrink-0 animate-spin" aria-hidden="true" />
                  )}
                  {syncTranslator.t("action.retry")}
                </button>
              ) : registration.enabled && registration.phase === "active" && props.onSyncNow ? (
                <button
                  type="button"
                  disabled={syncDisabled}
                  onClick={runSyncNow}
                  className={`${HERO_PRIMARY_BTN} w-full`}
                >
                  {syncTranslator.t("action.retry")}
                </button>
              ) : null}

              {props.onDiagnostics && (
                <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,136px),1fr))] gap-2">
                  <button
                    type="button"
                    disabled={!canDiagnose}
                    onClick={() => void reportIssue()}
                    className={HERO_SUBTLE_BTN}
                  >
                    <MessageSquare size={13.5} aria-hidden="true" />
                    {syncTranslator.t("automatic.feedback")}
                  </button>
                  <button
                    type="button"
                    disabled={!canDiagnose}
                    onClick={() => void handleCopyDiagnostics()}
                    className={HERO_SUBTLE_BTN}
                  >
                    <Copy size={13.5} aria-hidden="true" />
                    {syncTranslator.t("automatic.diagnostics")}
                  </button>
                </div>
              )}

              <div className="flex justify-end pt-0.5">
                <button
                  type="button"
                  onClick={() => setHelpTopic("errorRecovery")}
                  className="text-ink-3 active:text-ink-1 text-tau-micro min-h-10 px-1 font-medium"
                >
                  {syncTranslator.t("help.errorRecovery.title")}
                </button>
              </div>
            </div>
          </>
        )}

        {/* 已暂停：唯一「恢复同步」主按钮 */}
        {presentation.healthMode === "paused" && (
          <div className="mt-3">
            <button
              type="button"
              disabled={!canResume}
              onClick={() => props.onSet(true)}
              className={`${HERO_PRIMARY_BTN} w-full`}
            >
              {props.busy && (
                <LoaderCircle size={15} className="shrink-0 animate-spin" aria-hidden="true" />
              )}
              {syncTranslator.t("automatic.resume")}
            </button>
          </div>
        )}

        {/* 正常态 / 同步中：操作按钮永驻原位，不随后台检查消失塌缩 */}
        {presentation.healthMode !== "error" &&
          presentation.healthMode !== "paused" &&
          registration.enabled &&
          registration.phase === "active" &&
          (props.onSyncNow || canAddDevice) && (
            <div className="mt-3 grid grid-cols-[minmax(0,1fr)_auto] gap-2">
              {props.onSyncNow && (
                <button
                  type="button"
                  disabled={syncDisabled}
                  onClick={runSyncNow}
                  className={HERO_PRIMARY_BTN}
                >
                  {syncTranslator.t("automatic.syncNow")}
                </button>
              )}
              {canAddDevice && (
                <button
                  type="button"
                  disabled={props.busy || props.loading}
                  onClick={() => void openPairingSheet()}
                  className={HERO_SECONDARY_BTN}
                >
                  {syncTranslator.t("pair.addShort")}
                </button>
              )}
            </div>
          )}
      </section>

      {/* 2. 自动同步（实时推送在线时隐藏同步频率选择器） */}
      {registration.enabled && !schedule && (
        <>
          <GroupLabel className="text-[12.5px] font-medium">
            {syncTranslator.t("schedule.title")}
          </GroupLabel>
          <GroupCard>
            <div className="px-4 py-3">
              <button
                type="button"
                disabled={props.busy || props.loading}
                onClick={props.onRead}
                className={`${HERO_SECONDARY_BTN} w-full`}
              >
                {props.loading && (
                  <LoaderCircle size={15} className="shrink-0 animate-spin" aria-hidden="true" />
                )}
                {syncTranslator.t("automatic.refresh")}
              </button>
            </div>
          </GroupCard>
        </>
      )}
      {registration.enabled && schedule && props.onConfigure && (
        <>
          <GroupLabel className="text-[12.5px] font-medium">
            {syncTranslator.t("schedule.title")}
          </GroupLabel>
          <GroupCard>
            <div className="flex items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <div className="text-ink-1 text-[15px] font-medium">
                  {syncTranslator.t("schedule.autoSync")}
                </div>
                <div className="text-ink-3 mt-0.5 text-[12.5px]">
                  {schedule.autoSyncEnabled
                    ? isRealtimeStable
                      ? syncTranslator.t("schedule.autoSyncDescRealtime")
                      : isRealtimeDegraded
                        ? syncTranslator.t("schedule.autoSyncDescDegraded", {
                            minutes: intervalMin,
                          })
                        : syncTranslator.t("schedule.autoSyncDescPoll", { minutes: intervalMin })
                    : syncTranslator.t("schedule.autoSyncDescOff")}
                </div>
              </div>
              <Switch
                aria-label={syncTranslator.t("schedule.autoSync")}
                checked={schedule.autoSyncEnabled}
                disabled={Boolean(props.scheduleBusy) || props.busy}
                onCheckedChange={checked => void props.onConfigure?.({ autoSyncEnabled: checked })}
              />
            </div>

            {schedule.autoSyncEnabled && !isRealtimeStable && (
              <div className="border-line-2 space-y-2 border-t px-4 py-3">
                <div className="flex items-center gap-1">
                  <span className="text-ink-1 text-[15px] font-medium">
                    {syncTranslator.t("schedule.frequency")}
                  </span>
                  <SyncHelpButton topic="frequency" onOpen={setHelpTopic} />
                </div>
                {isRealtimeDegraded && (
                  <p className="text-ink-3 text-[12.5px]">
                    {syncTranslator.t("schedule.frequencyDegradedHint")}
                  </p>
                )}
                <SyncSegments
                  label={syncTranslator.t("schedule.frequency")}
                  options={INTERVAL_OPTIONS.map(option => ({
                    value: option.value,
                    label: syncTranslator.t(option.labelKey),
                  }))}
                  value={schedule.pollIntervalMs}
                  disabled={props.scheduleBusy || props.busy}
                  onChange={pollIntervalMs => void props.onConfigure?.({ pollIntervalMs })}
                />
              </div>
            )}

            {schedule.autoSyncEnabled && (
              <div className="border-line-2 flex items-center justify-between gap-3 border-t px-4 py-3">
                <div className="text-ink-1 min-w-0 flex-1 text-[15px] font-medium">
                  {syncTranslator.t("schedule.foreground")}
                </div>
                <Switch
                  aria-label={syncTranslator.t("schedule.foreground")}
                  checked={schedule.syncOnForeground}
                  disabled={Boolean(props.scheduleBusy) || props.busy}
                  onCheckedChange={checked =>
                    void props.onConfigure?.({ syncOnForeground: checked })
                  }
                />
              </div>
            )}
          </GroupCard>

          {/* 3. 附件下载方式 */}
          <GroupLabel className="flex items-center gap-1 text-[12.5px] font-medium">
            <span>{syncTranslator.t("downloadMode.title")}</span>
            <SyncHelpButton topic="downloadMode" onOpen={setHelpTopic} />
          </GroupLabel>
          <GroupCard>
            <div role="radiogroup" aria-label={syncTranslator.t("downloadMode.title")}>
              <label className="flex w-full items-start gap-3 px-4 py-3 text-left has-[:disabled]:opacity-50 has-[:focus-visible]:shadow-[var(--tau-focus-ring)]">
                <input
                  type="radio"
                  name={downloadModeName}
                  value="on-demand"
                  checked={schedule.resourceDownloadMode === "on-demand"}
                  disabled={Boolean(props.scheduleBusy) || props.busy}
                  onChange={() => void props.onConfigure?.({ resourceDownloadMode: "on-demand" })}
                  className="sr-only"
                />
                <span
                  aria-hidden
                  className={`mt-[3px] grid size-4 shrink-0 place-items-center rounded-full border-2 ${
                    schedule.resourceDownloadMode === "on-demand"
                      ? "border-accent"
                      : "border-line-1"
                  }`}
                >
                  {schedule.resourceDownloadMode === "on-demand" && (
                    <span className="bg-accent size-2 rounded-full" />
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="text-ink-1 inline-flex items-center gap-1.5 text-[15px] font-medium">
                    <span>{syncTranslator.t("downloadMode.onDemand")}</span>
                    <span className="bg-accent-soft text-accent-text text-tau-tiny rounded-full px-1.5 py-[1px] font-semibold">
                      {syncTranslator.t("downloadMode.onDemandBadge")}
                    </span>
                  </span>
                  <span className="text-ink-3 mt-0.5 block text-[12.5px] leading-snug">
                    {syncTranslator.t("downloadMode.onDemandDesc")}
                  </span>
                </span>
              </label>
              <label className="border-line-2 flex w-full items-start gap-3 border-t px-4 py-3 text-left has-[:disabled]:opacity-50 has-[:focus-visible]:shadow-[var(--tau-focus-ring)]">
                <input
                  type="radio"
                  name={downloadModeName}
                  value="idle-prefetch"
                  checked={schedule.resourceDownloadMode === "idle-prefetch"}
                  disabled={Boolean(props.scheduleBusy) || props.busy}
                  onChange={() =>
                    void props.onConfigure?.({ resourceDownloadMode: "idle-prefetch" })
                  }
                  className="sr-only"
                />
                <span
                  aria-hidden
                  className={`mt-[3px] grid size-4 shrink-0 place-items-center rounded-full border-2 ${
                    schedule.resourceDownloadMode === "idle-prefetch"
                      ? "border-accent"
                      : "border-line-1"
                  }`}
                >
                  {schedule.resourceDownloadMode === "idle-prefetch" && (
                    <span className="bg-accent size-2 rounded-full" />
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="text-ink-1 block text-[15px] font-medium">
                    {syncTranslator.t("downloadMode.idlePrefetch")}
                  </span>
                  <span className="text-ink-3 mt-0.5 block text-[12.5px] leading-snug">
                    {syncTranslator.t("downloadMode.idlePrefetchDesc")}
                  </span>
                </span>
              </label>
            </div>
          </GroupCard>
        </>
      )}

      {props.status?.runtime.deleteForbidden && (
        <p role="status" className="text-ink-2 px-4 py-2 text-[12.5px] leading-relaxed">
          {syncTranslator.t("automatic.collection.deleteForbidden")}
        </p>
      )}
      {activeCollections.length > 0 && (
        <>
          <GroupLabel className="flex items-center gap-1 text-[12.5px] font-medium">
            <span>{syncTranslator.t("automatic.collection.active")}</span>
            <SyncHelpButton topic="cloudGc" onOpen={setHelpTopic} />
          </GroupLabel>
          <section className="setting-group space-y-2.5 px-4 py-3.5">
            <p className="text-ink-3 text-[12.5px] leading-relaxed">
              {syncTranslator.t("automatic.collection.mobile")}
            </p>
            {activeCollections.map(({ target, prefix, value: collection }) =>
              collection?.plans.map(plan =>
                plan.phase === "waiting" || plan.phase === "quarantine" ? (
                  <div key={plan.id} className="space-y-2">
                    <p role="status" className="text-ink-1 text-[15px] font-medium">
                      {syncTranslator.t(`${prefix}.${plan.phase}`, {
                        count: "objects" in plan ? plan.objects : plan.entries,
                        size:
                          "declaredBytes" in plan
                            ? formatSyncFileSize(plan.declaredBytes, locale)
                            : "",
                      })}
                    </p>
                    {collectionDetails(plan)}
                    {props.onCancelCollection && (
                      <button
                        type="button"
                        disabled={
                          props.busy || props.loading || !props.ready || !registration.enabled
                        }
                        onClick={() => props.onCancelCollection?.(plan.id, target)}
                        className={`${HERO_SECONDARY_BTN} w-full`}
                      >
                        {syncTranslator.t("automatic.collection.cancel")}
                      </button>
                    )}
                  </div>
                ) : null
              )
            )}
          </section>
        </>
      )}

      {/* 4. 已同步设备（「本机名称」自然归位到第一行） */}
      {(orderedDevices.length > 0 || props.deviceName || canAddDevice) && (
        <>
          <GroupLabel className="flex items-center gap-1 text-[12.5px] font-medium">
            <span>{syncTranslator.t("automatic.devices")}</span>
            {orderedDevices.length > 1 && (
              <SyncHelpButton topic="removeDevice" onOpen={setHelpTopic} />
            )}
          </GroupLabel>
          <GroupCard>
            {!hasCurrentPeer && props.deviceName && (
              <GroupRow onClick={() => setRenameOpen(true)}>
                <div className="min-w-0 flex-1">
                  <div className="text-ink-1 flex flex-wrap items-center gap-1.5 text-[15px] font-medium">
                    <span className="truncate">{props.deviceName}</span>
                    <span className="bg-accent-soft text-accent-text text-tau-tiny rounded-full px-1.5 py-[1px] font-semibold">
                      {syncTranslator.t("automatic.thisDevice")}
                    </span>
                  </div>
                  <div className="text-ink-3 mt-0.5 text-[12.5px]">
                    {syncTranslator.t("deviceName.label")}
                  </div>
                </div>
                <span className="text-ink-3 flex shrink-0 items-center gap-0.5 text-[12.5px]">
                  {syncTranslator.t("deviceName.rename")}
                  <ChevronRight size={14} aria-hidden="true" />
                </span>
              </GroupRow>
            )}
            {orderedDevices.map(device => {
              const at = new Date(device.watermark?.updatedAt ?? NaN);
              const meta = `${device.actor.slice(0, 8)} · ${syncTranslator.t(`automatic.device.${device.state}`)} · ${
                Number.isFinite(at.getTime())
                  ? at.toLocaleString(locale)
                  : syncTranslator.t("automatic.device.noTime")
              }`;
              if (device.current) {
                return (
                  <GroupRow key={device.actor} onClick={() => setRenameOpen(true)}>
                    <div className="min-w-0 flex-1">
                      <div className="text-ink-1 flex flex-wrap items-center gap-1.5 text-[15px] font-medium">
                        <span className="truncate">{props.deviceName || device.name}</span>
                        <span className="bg-accent-soft text-accent-text text-tau-tiny rounded-full px-1.5 py-[1px] font-semibold">
                          {syncTranslator.t("automatic.thisDevice")}
                        </span>
                      </div>
                      <div className="text-ink-3 mt-0.5 text-[12.5px] tabular-nums">{meta}</div>
                    </div>
                    <span className="text-ink-3 flex shrink-0 items-center gap-0.5 text-[12.5px]">
                      {syncTranslator.t("deviceName.rename")}
                      <ChevronRight size={14} aria-hidden="true" />
                    </span>
                  </GroupRow>
                );
              }
              return (
                <GroupRow key={device.actor} className="[&::before]:!left-4">
                  <div className="min-w-0 flex-1">
                    <div className="text-ink-1 truncate text-[15px] font-medium">{device.name}</div>
                    <div className="text-ink-3 mt-0.5 text-[12.5px] tabular-nums">{meta}</div>
                  </div>
                  {props.onRetire && (
                    <button
                      type="button"
                      disabled={
                        props.busy || props.loading || !props.ready || !registration.enabled
                      }
                      onClick={() => setRetiring(device.actor)}
                      className="bg-danger-soft text-danger text-tau-micro min-h-10 shrink-0 rounded-full px-3 font-medium disabled:opacity-50"
                    >
                      {syncTranslator.t("automatic.removeDevice")}
                    </button>
                  )}
                </GroupRow>
              );
            })}
            {canAddDevice && (
              <GroupRow
                onClick={() => void openPairingSheet()}
                disabled={props.busy || props.loading}
                className="[&::before]:!left-4"
              >
                <Plus size={16} className="text-accent-text shrink-0" aria-hidden="true" />
                <span className="text-accent-text min-w-0 flex-1 text-[14.5px] font-medium">
                  {syncTranslator.t("pair.describe")}
                </span>
                <span className="text-ink-3 text-tau-micro shrink-0">
                  {syncTranslator.t("pair.methodHint")}
                </span>
                <ChevronRight size={14} className="text-ink-3 shrink-0" aria-hidden="true" />
              </GroupRow>
            )}
          </GroupCard>
        </>
      )}

      {/* 5. 同步服务与资料库（由父级注入，保持完整信息层次） */}
      {props.afterDevices}

      {/* 6. 诊断与反馈（安静沉底，自带隐私说明，低频暂停亦可在此或顶栏 ⋯ 触达） */}
      {(props.onDiagnostics || registration.enabled) && (
        <>
          <GroupLabel className="flex items-center gap-1 text-[12.5px] font-medium">
            {syncTranslator.t("automatic.diagnosticsSection")}
            {props.onDiagnostics && <SyncHelpButton topic="diagnostics" onOpen={setHelpTopic} />}
          </GroupLabel>
          <GroupCard>
            {props.onDiagnostics && (
              <>
                <GroupRow
                  disabled={!canDiagnose}
                  onClick={() => void handleCopyDiagnostics()}
                  className="[&::before]:!left-4"
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-ink-1 text-[15px] font-medium">
                      {syncTranslator.t("automatic.diagnostics")}
                    </div>
                    <div className="text-ink-3 text-tau-micro mt-0.5">
                      {syncTranslator.t("automatic.diagnosticsPrivacyShort")}
                    </div>
                  </div>
                  <Copy size={15} className="text-ink-3 shrink-0" aria-hidden="true" />
                </GroupRow>
                <GroupRow
                  disabled={!canDiagnose}
                  onClick={() => void reportIssue()}
                  className="[&::before]:!left-4"
                >
                  <span className="text-ink-1 min-w-0 flex-1 text-[15px] font-medium">
                    {syncTranslator.t("automatic.feedback")}
                  </span>
                  <ChevronRight size={15} className="text-ink-3 shrink-0" aria-hidden="true" />
                </GroupRow>
              </>
            )}
            {registration.enabled && (
              <GroupRow
                disabled={!canPause}
                onClick={() => props.onSet(false)}
                className="[&::before]:!left-4"
              >
                <div className="min-w-0 flex-1">
                  <div className="text-ink-1 text-[15px] font-medium">
                    {syncTranslator.t("automatic.pause")}
                  </div>
                  <div className="text-ink-3 text-tau-micro mt-0.5">
                    {syncTranslator.t("automatic.pauseDesc")}
                  </div>
                </div>
                <Pause size={15} className="text-ink-3 shrink-0" aria-hidden="true" />
              </GroupRow>
            )}
          </GroupCard>
        </>
      )}

      {/* 配对其他设备抽屉（不再撑开首屏状态卡） */}
      <BottomSheet
        open={canAddDevice && pairingOpen}
        title={syncTranslator.t("pair.describe")}
        onClose={() => setPairingOpen(false)}
      >
        <div className="space-y-3 pb-2">
          {pairingLoading ? (
            <div className="text-ink-2 text-tau-sm flex items-center justify-center gap-2 py-8">
              <LoaderCircle size={16} className="animate-spin" aria-hidden="true" />
              <span>{syncTranslator.t("automatic.reading")}</span>
            </div>
          ) : pairingError ? (
            <p
              role="alert"
              className="bg-danger-soft text-ink-1 rounded-[10px] px-3 py-2 text-[12.5px] leading-relaxed"
            >
              {pairingError}
            </p>
          ) : (
            <>
              {showQr && localPairing && (
                <div className="border-line-1 bg-surface mx-auto flex w-fit flex-col items-center rounded-2xl border p-3">
                  <QrCodeSvg
                    value={localPairing}
                    size={164}
                    label={syncTranslator.t("pair.qrCaption")}
                    className="rounded-md"
                  />
                  <span className="text-ink-3 text-tau-micro mt-1.5">
                    {syncTranslator.t("pair.qrCaption")}
                  </span>
                </div>
              )}
              <textarea
                aria-label={syncTranslator.t("pair.localInfo")}
                rows={3}
                readOnly
                value={localPairing}
                onFocus={event => event.target.select()}
                className="border-line-1 bg-hover text-ink-1 font-tau-mono w-full rounded-xl border p-2.5 text-[12.5px]"
              />
              <div className="flex gap-2">
                <ActionButton
                  emphasis
                  disabled={!localPairing}
                  label={syncTranslator.t("pair.copyPairing")}
                  onClick={() => {
                    if (!localPairing) return;
                    void navigator.clipboard
                      ?.writeText(localPairing)
                      .then(() => toast.success(syncTranslator.t("pair.pairingCopied")));
                  }}
                />
                <ActionButton
                  emphasis={false}
                  disabled={!localPairing}
                  label={syncTranslator.t(showQr ? "pair.hideQr" : "pair.showQr")}
                  onClick={() => setShowQr(value => !value)}
                />
              </div>
            </>
          )}
        </div>
      </BottomSheet>

      <ActionSheet
        open={moreOpen}
        title={syncTranslator.t("automatic.moreActions")}
        items={moreItems}
        onClose={() => setMoreOpen(false)}
      />

      {props.deviceName !== undefined && (
        <DeviceNameEditSheet
          open={renameOpen}
          name={props.deviceName}
          onClose={() => setRenameOpen(false)}
        />
      )}

      {replaceDraftDialog}
      {manualCopySheet}

      <MobileConfirmDialog
        open={Boolean(deviceToRemove)}
        title={syncTranslator.t("automatic.removeDevice")}
        description={`${deviceToRemove?.name ?? ""} · ${deviceToRemove?.actor.slice(0, 8) ?? ""}\n${syncTranslator.t("automatic.removeDeviceDescription")}`}
        confirmText={syncTranslator.t("automatic.removeDevice")}
        loading={props.busy || props.loading || !props.ready || !registration.enabled}
        onCancel={() => setRetiring(undefined)}
        onConfirm={() => {
          if (
            deviceToRemove &&
            registration.enabled &&
            !props.busy &&
            !props.loading &&
            props.ready
          ) {
            props.onRetire?.(deviceToRemove.actor);
            setRetiring(undefined);
          }
        }}
      />
      <SyncHelpSheet topic={helpTopic} onClose={() => setHelpTopic(null)} />
    </>
  );
}
