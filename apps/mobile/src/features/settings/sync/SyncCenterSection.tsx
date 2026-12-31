// 同步中心：统一一个主按钮完成数据库、对话与资源文件同步，首次遇超限大文件先弹轻量确认表；
// 下方提供启动静默检查开关、大文件阈值、跳过名单一键恢复及整库覆盖入口。

import { bundledPlugins } from "@/config/bundledPlugins";
import { pluginTranslator } from "../../plugins/i18n";
import {
  ActivationPanel,
  ActivationConfirmation,
  useSyncActivation,
  useActivationI18n,
} from "@tau/shared/sync-activation";
import { describeReplicaHttpError } from "@tau/database-replication/activity";
import { describeActivationProgress } from "@tau/database-replication/progress";
import { useAppContext } from "../../../app/AppContext";
import { BottomSheet } from "../../../components/BottomSheet";
import { usePageGuard, usePageInstanceContext } from "../../../router";
import { formatDatabaseSyncStatus } from "@tau/shared/sync-progress";
import {
  type LargeFileCandidate,
  LARGE_FILE_THRESHOLD_PRESETS_MB,
  pendingReplicaUploads,
  managedUploadId,
  normalizeLargeFileThresholdMB,
} from "@tau/shared/sync-large-files";
import { syncTranslator, syncCount, useSyncI18n, syncDisplayContext } from "./i18n";
import { preflightReplicaSync, syncProviderSupportsRealtime } from "@tau/plugins/provider-host";
import { formatRelativeTime } from "../storage/format";
import { storageDisplayContext } from "../storage/i18n";
import { formatSyncFileSize } from "./format";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button, ProgressStatus, Switch } from "@tau/ui";
import {
  ChevronRight,
  CircleCheck,
  Cloud,
  CloudDownload,
  CloudOff,
  CloudUpload,
  Database,
  Image as ImageIcon,
  LoaderCircle,
  Plus,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";
import type {
  LocalSkipDownloadItem,
  ResourceSyncActionResponse,
  ResourceSyncBlacklistItem,
  ResourceSyncProgress,
  ResourceSyncStartOptions,
  ResourceSyncStatusFile,
  SettingCompat,
  SyncActionResponse,
  SyncProgress,
  SyncVersionResponse,
} from "../../../types";
import * as tauri from "../../../services/tauri";
import { captureContentWriteContext } from "../../../services/content-write-context";
import { describeMobileReplicaLibrary } from "../../../services/replica-registration";
import { waitForMobilePluginReady } from "../../../app/plugins/content";
import { useMobilePlugins, useMobilePluginStatus } from "../../../app/plugins/context";
import { GroupLabel } from "../../../components/GroupLabel";
import { databaseDisplayName } from "../../../services/database-name";
import { toast } from "../../../components/toast";
import { useNavigator, usePageLifecycle } from "../../../router";
import type { SettingModuleKey } from "../components/types";
import { GroupCard, GroupRow, LetterTile } from "../components/ui";
import { useSyncProviders } from "./providers";
import { countResources, resourceBadge, resourceSummary } from "./resourceState";
import { syncFailureText, type SyncFailure } from "./syncErrors";
import { deriveSyncHero, readLastSyncTime, type SyncHeroState, type SyncTone } from "./syncState";
import { PairLibrarySection } from "./PairLibrarySection";
import { mobileDeviceName } from "../../../services/device-name";
import { SyncSegments } from "./SyncSegments";
import { DeviceNameRow } from "./DeviceNameRow";
import { CaptureRepair } from "./CaptureRepair";
import { AutomaticSyncSection } from "./AutomaticSyncSection";
import { useAutomaticSync } from "./useAutomaticSync";
import { LargeFileConfirmSheet, type MobileLargeFileDecision } from "./LargeFileConfirmSheet";
import { SyncHelpButton, SyncHelpSheet, type MobileSyncHelpTopic } from "./SyncHelpSheet";

export type SyncCenterProps = {
  setting: SettingCompat | null;
  versions: SyncVersionResponse | null;
  isSyncing: boolean;
  syncProgress?: SyncProgress | null;
  activeDatabase: string | null;
  onCheckVersions: () => Promise<SyncVersionResponse>;
  onSyncUpload: () => Promise<SyncActionResponse>;
  onSyncDownload: () => Promise<SyncActionResponse>;
  resourceProgress: ResourceSyncProgress | null;
  resourceStatusFile: ResourceSyncStatusFile | null;
  onResourceSyncRefresh: () => Promise<void>;
  onResourceSyncStart: (options?: ResourceSyncStartOptions) => Promise<ResourceSyncActionResponse>;
  onUpdateSetting?: (
    updater: (prev: SettingCompat) => SettingCompat,
    options?: { persist?: boolean }
  ) => void;
  onOpenModule: (module: SettingModuleKey) => void;
  onRegisterMore?: (open: (() => void) | null) => void;
};

type PendingLargePrompt = {
  mode: "upload" | "download-resources" | "incremental";
  owner?: string;
  files: LargeFileCandidate[];
};

const BADGE_TONE = {
  info: "bg-info-soft text-info",
  warn: "bg-warn-soft text-warn",
  danger: "bg-danger-soft text-danger",
  ok: "bg-ok-soft text-ok",
} as const;

const ORB_TONE: Record<SyncTone, string> = {
  ok: "bg-ok-soft text-ok",
  warn: "bg-warn-soft text-warn",
  run: "bg-info-soft text-info",
  error: "bg-danger-soft text-danger",
  idle: "bg-accent-soft text-accent-text",
};

const HERO_PRIMARY_BTN =
  "bg-accent text-ink-inverse shadow-lift flex min-h-[38px] min-w-0 items-center justify-center gap-1.5 rounded-[11px] px-3.5 text-tau-meta font-semibold py-1.5 leading-snug text-pretty [overflow-wrap:anywhere] transition-colors active:bg-accent-hover disabled:opacity-50";

const HERO_SECONDARY_BTN =
  "border-line-1 bg-surface text-ink-1 shadow-card flex min-h-[38px] min-w-0 max-w-full items-center justify-center gap-1.5 rounded-[11px] border px-3.5 text-tau-meta font-semibold py-1.5 leading-snug text-pretty [overflow-wrap:anywhere] transition-colors active:bg-hover disabled:opacity-50";

function HeroIcon(props: { icon: SyncHeroState["icon"] }) {
  useSyncI18n();
  const common = { size: 17, strokeWidth: 2.1, "aria-hidden": true } as const;
  switch (props.icon) {
    case "check":
      return <CircleCheck {...common} />;
    case "upload":
      return <CloudUpload {...common} />;
    case "download":
      return <CloudDownload {...common} />;
    case "sync":
      return <RefreshCw {...common} className="animate-spin [animation-duration:1.6s]" />;
    case "error":
      return <CloudOff {...common} />;
    default:
      return <Cloud {...common} />;
  }
}

function SyncHero(props: {
  hero: SyncHeroState;
  lastSyncText: string | null;
  versions: SyncVersionResponse | null;
  resourceBadge: { tone: keyof typeof BADGE_TONE; text: string } | null;
  syncing: boolean;
  checking: boolean;
  busy: boolean;
  syncProgress?: SyncProgress | null;
  locale: string;
  providerName: string;
  onPrimary: () => void;
  onCheck: () => void;
  onOpenProvider: () => void;
  onOpenHelp: (topic: MobileSyncHelpTopic) => void;
}) {
  useSyncI18n();
  const remoteNewer =
    props.versions !== null && props.versions.remoteVersion > props.versions.localVersion;
  const summaryLine = [
    props.lastSyncText ? syncTranslator.t("hero.lastSync", { time: props.lastSyncText }) : "",
    props.hero.description,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <section className="setting-group p-4 text-left">
      <div className="flex items-center gap-2.5">
        <span
          className={`grid size-8 shrink-0 place-items-center rounded-[10px] ${ORB_TONE[props.hero.tone]}`}
        >
          <HeroIcon icon={props.hero.icon} />
        </span>
        <h2 className="text-ink-1 text-tau-title min-w-0 flex-1 leading-tight font-bold tracking-tight text-pretty [overflow-wrap:anywhere]">
          {props.hero.title}
        </h2>
        <span className="inline-flex shrink-0 items-center gap-0.5">
          <span className="bg-hover text-ink-2 text-tau-tiny rounded-full px-2 py-0.5 font-semibold">
            {syncTranslator.t("mode.overwrite")}
          </span>
          <SyncHelpButton topic="overwriteNoAuto" onOpen={props.onOpenHelp} />
        </span>
      </div>

      {props.hero.tone === "error" ? (
        <p
          role="alert"
          className="bg-danger-soft text-ink-1 mt-2.5 rounded-[10px] px-3 py-2 text-[12.5px] leading-relaxed text-pretty [overflow-wrap:anywhere]"
        >
          {props.hero.description}
        </p>
      ) : (
        summaryLine && (
          <p className="text-ink-2 text-tau-sm mt-2 leading-snug text-pretty tabular-nums">
            {summaryLine}
          </p>
        )
      )}

      {props.versions && !props.syncing && props.hero.tone !== "error" && (
        <dl className="border-line-2 mt-3 grid grid-cols-3 gap-3 border-y py-2.5 text-left">
          <div className="min-w-0">
            <dt className="text-ink-3 text-tau-micro">{syncTranslator.t("version.localLabel")}</dt>
            <dd className="text-ink-1 text-tau-meta mt-0.5 font-semibold break-all tabular-nums">
              v{props.versions.localVersion}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-ink-3 text-tau-micro">{syncTranslator.t("version.remoteLabel")}</dt>
            <dd
              className={`text-tau-meta mt-0.5 font-semibold break-all tabular-nums ${
                remoteNewer ? "text-accent-text" : "text-ink-1"
              }`}
            >
              v{props.versions.remoteVersion}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-ink-3 text-tau-micro">{syncTranslator.t("resource.title")}</dt>
            <dd
              className={`text-tau-sm mt-0.5 leading-snug font-semibold text-pretty [overflow-wrap:anywhere] tabular-nums ${
                props.resourceBadge?.tone === "ok"
                  ? "text-ok"
                  : props.resourceBadge?.tone === "warn"
                    ? "text-warn"
                    : props.resourceBadge?.tone === "danger"
                      ? "text-danger"
                      : "text-ink-2"
              }`}
            >
              {props.resourceBadge?.text ?? syncTranslator.t("status.unchecked")}
            </dd>
          </div>
        </dl>
      )}

      {props.syncing && props.syncProgress && (
        <div className="mt-3">
          <ProgressStatus
            value={props.syncProgress.value}
            label={formatDatabaseSyncStatus(props.syncProgress.status, props.locale)}
          />
        </div>
      )}

      {!props.syncing && (
        <div className="mt-3.5 flex flex-wrap gap-2">
          <button
            type="button"
            disabled={props.busy}
            onClick={props.onPrimary}
            className={`${
              props.hero.primaryEmphasis || props.hero.tone === "error"
                ? HERO_PRIMARY_BTN
                : HERO_SECONDARY_BTN
            } grow basis-32`}
          >
            {props.checking && props.hero.primaryAction === "check" && (
              <LoaderCircle size={15} className="shrink-0 animate-spin" aria-hidden="true" />
            )}
            {props.hero.primaryLabel}
          </button>
          {props.hero.tone === "error" ? (
            <button
              type="button"
              disabled={props.busy}
              onClick={props.onOpenProvider}
              className={`${HERO_SECONDARY_BTN} grow basis-auto`}
            >
              {syncTranslator.t("provider.check", { name: props.providerName })}
            </button>
          ) : props.hero.primaryAction !== "check" ? (
            <button
              type="button"
              disabled={props.busy}
              onClick={props.onCheck}
              className={HERO_SECONDARY_BTN}
            >
              {props.checking && (
                <LoaderCircle size={14} className="shrink-0 animate-spin" aria-hidden="true" />
              )}
              {syncTranslator.t("action.checkCloud")}
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}

/** 当前服务未配置：直接给服务选择，而不是一张空状态卡 */
function FirstRunView(props: { setting: SettingCompat; onOpenProvider: (id: string) => void }) {
  useSyncI18n();
  const providers = useSyncProviders();
  const plugins = useMobilePlugins();
  const navigator = useNavigator();
  return (
    <>
      <section className="setting-group px-[18px] pt-6 pb-5 text-center">
        <span className="bg-accent-soft text-accent-text mx-auto mb-3 grid h-[76px] w-[76px] place-items-center rounded-full">
          <Cloud size={34} strokeWidth={1.9} aria-hidden="true" />
        </span>
        <h2 className="text-ink-1 text-tau-title-lg font-extrabold tracking-tight">
          {syncTranslator.t("first.title")}
        </h2>
        <p className="text-ink-2 text-tau-sm mt-1 leading-relaxed">
          {syncTranslator.t("first.description")}
        </p>
      </section>
      {props.setting.sync.plugin?.id && (
        <p className="text-ink-3 text-tau-meta px-4">{syncTranslator.t("first.retained")}</p>
      )}
      <GroupLabel>{syncTranslator.t("first.choose")}</GroupLabel>
      <GroupCard>
        {providers.map(provider => {
          const realtime = syncProviderSupportsRealtime(
            plugins?.sync,
            provider.id,
            provider.stored(props.setting)
          );
          return (
            <GroupRow key={provider.id} onClick={() => props.onOpenProvider(provider.id)}>
              <LetterTile letter={provider.tile.letter} className={provider.tile.className} />
              <span className="min-w-0 flex-1">
                <span className="text-ink-1 text-tau-body inline-flex items-center gap-1.5 font-medium">
                  <span>{provider.name}</span>
                  {realtime && (
                    <span className="bg-accent-soft text-accent-text text-tau-micro rounded-full px-2 py-0.5 font-semibold">
                      {syncTranslator.t("provider.realtimeSupported")}
                    </span>
                  )}
                </span>
                <span className="text-ink-3 text-tau-sm block truncate">
                  {provider.isConfigured(props.setting)
                    ? syncTranslator.t("first.configured")
                    : provider.summary(props.setting)}
                </span>
              </span>
              <ChevronRight size={16} className="text-ink-3" aria-hidden="true" />
            </GroupRow>
          );
        })}
        {bundledPlugins && !bundledPlugins.categories.includes("sync") ? (
          <GroupRow>
            <span className="text-ink-3 text-tau-sm">
              {pluginTranslator.t("bundled.unavailable")}
            </span>
          </GroupRow>
        ) : (
          <GroupRow
            onClick={() =>
              navigator.push("plugins", { tab: bundledPlugins ? "installed" : "store" })
            }
          >
            <span className="bg-hover text-ink-2 grid h-[34px] w-[34px] shrink-0 place-items-center rounded-xl">
              <Plus size={17} aria-hidden="true" />
            </span>
            <span className="text-accent-text text-tau-body min-w-0 flex-1">
              {bundledPlugins
                ? pluginTranslator.t("bundled.service")
                : syncTranslator.t("first.add")}
            </span>
            <ChevronRight size={16} className="text-ink-3 shrink-0" aria-hidden="true" />
          </GroupRow>
        )}
      </GroupCard>
    </>
  );
}

export function SyncCenterSection(props: SyncCenterProps) {
  const { locale } = useSyncI18n();
  const navigator = useNavigator();
  const automatic = useAutomaticSync(props.activeDatabase);
  const app = useAppContext();
  const recoveryError = [automatic.status?.runtime.error, automatic.error].find(error =>
    String(error).includes("REPLICA_UNTRACKED_WRITE:")
  );
  const plugins = useMobilePlugins();
  const [checking, setChecking] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<SyncFailure | null>(null);
  const [largePrompt, setLargePrompt] = useState<PendingLargePrompt | null>(null);
  const [uploadBlacklist, setUploadBlacklist] = useState<ResourceSyncBlacklistItem[]>([]);
  const [localSkipDownloads, setLocalSkipDownloads] = useState<LocalSkipDownloadItem[]>([]);
  const [restoringName, setRestoringName] = useState<string | null>(null);
  const [helpTopic, setHelpTopic] = useState<MobileSyncHelpTopic | null>(null);
  const [exitIntent, setExitIntent] = useState<string>();
  const [selectedMode, setSelectedMode] = useState<"incremental" | "overwrite">("overwrite");
  useEffect(() => {
    setSelectedMode("overwrite");
    setLargePrompt(null);
    setUploadBlacklist([]);
    setLocalSkipDownloads([]);
  }, [automatic.scopeKey]);
  const modeName = useId();
  const pendingPlan = useRef<AbortController | null>(null);
  useEffect(() => () => pendingPlan.current?.abort(), []);
  const errorMessage = failure ? syncFailureText(failure) : null;

  const runtime = useMobilePlugins();
  const { phase: pluginPhase } = useMobilePluginStatus();
  const providers = useSyncProviders();
  const provider = providers.find(item => item.id === props.setting?.sync.plugin?.id);
  const configured = Boolean(props.setting && provider?.isConfigured(props.setting));
  const syncing = props.isSyncing || submitting;
  const busy = syncing || checking;
  const thresholdMB = normalizeLargeFileThresholdMB(props.setting?.sync.largeFileThresholdMB);
  const checkUpdateOnLaunch = props.setting?.sync.checkUpdateOnLaunch !== false;

  const currentScope = useRef(automatic.scopeKey);
  currentScope.current = automatic.scopeKey;
  const loadExclusions = useCallback(async () => {
    const key = currentScope.current;
    try {
      const [bl, dl] = await Promise.all([
        tauri.resourceSyncBlacklistList().catch(() => []),
        tauri.resourceSyncSkipDownloadsList().catch(() => []),
      ]);
      if (currentScope.current !== key) return;
      if (Array.isArray(bl)) setUploadBlacklist(bl);
      if (Array.isArray(dl)) setLocalSkipDownloads(dl);
    } catch {
      // 测试或旧环境缺少命令时忽略
    }
  }, []);

  const check = async (options?: { silent?: boolean }) => {
    if (!configured || busy || automatic.blocked) return;
    setChecking(true);
    // 资源账本与数据库版本并行刷新；资源侧失败只影响那一行的徽标，不打断数据库检查
    void props.onResourceSyncRefresh().catch(() => undefined);
    void loadExclusions();
    try {
      await props.onCheckVersions();
      setFailure(null);
    } catch (error) {
      const nextFailure: SyncFailure = { cause: error, fallback: "error.checkCloud" };
      const message = syncFailureText(nextFailure);
      setFailure(nextFailure);
      if (!options?.silent) toast.error(message);
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    if (automatic.status?.registration?.intentId) void loadExclusions();
  }, [automatic.scopeKey, automatic.status?.registration?.intentId, loadExclusions]);

  // 进入与从服务页返回时各检查一次：服务或配置可能刚被改过
  useEffect(() => {
    void check({ silent: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    configured,
    props.setting?.sync.plugin?.id,
    props.setting?.sync.plugin?.configurations,
    automatic.blocked,
  ]);
  usePageLifecycle({ onResume: () => void check({ silent: true }) });

  const hero = deriveSyncHero(
    {
      versions: props.versions,
      syncing,
      checking,
      errorMessage,
    },
    syncDisplayContext()
  );

  const startResourcesSafely = (approvedLargeFiles?: string[]) => {
    if (automatic.blocked) return;
    const startOptions = { approvedLargeFiles, largeFileThresholdMb: thresholdMB };
    void props.onResourceSyncStart(startOptions).catch(error => {
      toast({
        type: "warning",
        text: syncTranslator.t("feedback.resourceStartFailed", {
          reason: syncFailureText({ cause: error, fallback: "error.retry" }),
        }),
      });
    });
  };

  const executeUploadFlow = async (approvedLargeFiles?: string[]) => {
    if (automatic.blocked) return;
    setSubmitting(true);
    try {
      await props.onSyncUpload();
      setFailure(null);
      toast.success(syncTranslator.t("feedback.uploaded"));
      startResourcesSafely(approvedLargeFiles);
    } catch (error) {
      const nextFailure: SyncFailure = { cause: error, fallback: "error.sync" };
      const message = syncFailureText(nextFailure);
      setFailure(nextFailure);
      toast.error(message);
    } finally {
      setSubmitting(false);
    }
  };

  const executeDownloadFlow = async () => {
    if (automatic.blocked) return;
    setSubmitting(true);
    try {
      await props.onSyncDownload();
      setFailure(null);
      toast.success(syncTranslator.t("feedback.downloadComplete"));
      // 拉取数据库后再规划远端新增大文件，避免先弹窗却没拿到新引用列表
      const controller = new AbortController();
      pendingPlan.current = controller;
      try {
        await waitForMobilePluginReady(controller.signal, props.activeDatabase ?? undefined);
        const plan = await tauri.resourceSyncPlan(thresholdMB);
        if (controller.signal.aborted) return;
        if (plan && plan.largePending.length > 0) {
          setLargePrompt({ mode: "download-resources", files: plan.largePending });
          return;
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        setFailure({ cause: error, fallback: "error.retry" });
        toast({
          type: "warning",
          text: syncTranslator.t("feedback.resourceStartFailed", {
            reason: syncFailureText({ cause: error, fallback: "error.retry" }),
          }),
        });
        return;
      } finally {
        if (pendingPlan.current === controller) pendingPlan.current = null;
      }
      startResourcesSafely();
    } catch (error) {
      const nextFailure: SyncFailure = { cause: error, fallback: "error.sync" };
      const message = syncFailureText(nextFailure);
      setFailure(nextFailure);
      toast.error(message);
    } finally {
      setSubmitting(false);
    }
  };

  const runPrimary = async () => {
    if (automatic.blocked || busy) return;
    if (hero.primaryAction === "check") {
      await check();
      return;
    }
    let direction = hero.primaryAction;
    if (direction === "smart") {
      setSubmitting(true);
      try {
        const latest = await props.onCheckVersions();
        direction = latest.localVersion >= latest.remoteVersion ? "upload" : "download";
      } catch (error) {
        const nextFailure: SyncFailure = { cause: error, fallback: "error.sync" };
        setFailure(nextFailure);
        toast.error(syncFailureText(nextFailure));
        setSubmitting(false);
        return;
      }
      setSubmitting(false);
    }

    if (direction === "upload") {
      try {
        const scan = await tauri.resourceSyncScanLocalLarge(thresholdMB);
        if (scan && scan.largePending.length > 0) {
          setLargePrompt({ mode: "upload", files: scan.largePending });
          return;
        }
      } catch {
        // 本地快扫不可用时直接走上传
      }
      await executeUploadFlow();
      return;
    }
    await executeDownloadFlow();
  };

  const handleLargeDecision = async (decision: MobileLargeFileDecision) => {
    const prompt = largePrompt;
    setLargePrompt(null);
    if (!prompt) return;
    if (prompt.mode === "incremental" && prompt.owner !== automatic.scopeKey) return;
    if (decision.rememberSkipped) {
      try {
        if (decision.skippedUploadNames.length > 0) {
          const nextBl = await tauri.resourceSyncBlacklistAdd(decision.skippedUploadNames);
          if (currentScope.current !== automatic.scopeKey) return;
          setUploadBlacklist(nextBl);
        }
        if (decision.skippedDownloadItems.length > 0) {
          const nextDl = await tauri.resourceSyncSkipDownloadsAdd(decision.skippedDownloadItems);
          setLocalSkipDownloads(nextDl);
        }
      } catch {
        if (prompt.mode === "incremental") {
          toast.error(syncTranslator.t("large.saveFailed"));
          return;
        }
      }
    }
    if (prompt.mode === "incremental") {
      const approved = decision.approvedNames.flatMap(name => managedUploadId(name) ?? []);
      if (approved.length)
        await automatic
          .syncNow(approved)
          .catch(error =>
            toast.error(
              describeReplicaHttpError(error, syncTranslator.t) ??
                syncTranslator.t("automatic.syncNowFailed")
            )
          );
      return;
    }
    if (prompt.mode === "upload") {
      await executeUploadFlow(decision.approvedNames);
      return;
    }
    startResourcesSafely(decision.approvedNames);
  };

  const updateSyncField = (patch: Partial<SettingCompat["sync"]>) => {
    props.onUpdateSetting?.(
      prev => ({
        ...prev,
        sync: { ...prev.sync, ...patch },
      }),
      { persist: true }
    );
  };

  const excludedRows = useMemo(() => {
    const uploadSet = new Set(uploadBlacklist.map(item => item.fileName));
    const list: Array<{
      key: string;
      fileName: string;
      scope: "upload" | "download";
      fileSize?: number | null;
    }> = uploadBlacklist.map(item => ({
      key: `upload:${item.fileName}`,
      fileName: item.fileName,
      scope: "upload",
    }));
    for (const item of localSkipDownloads) {
      if (uploadSet.has(item.fileName)) continue;
      list.push({
        key: `download:${item.fileName}`,
        fileName: item.fileName,
        scope: "download",
        fileSize: item.fileSize,
      });
    }
    return list;
  }, [uploadBlacklist, localSkipDownloads]);

  const handleRestore = async (fileName: string, scope: "upload" | "download") => {
    if (restoringName) return;
    setRestoringName(fileName);
    try {
      if (scope === "upload") {
        const remaining = await tauri.resourceSyncBlacklistRemove([fileName]);
        if (currentScope.current !== automatic.scopeKey) return;
        setUploadBlacklist(remaining);
        toast.success(syncTranslator.t("exclude.restored", { name: fileName }));
        if (!automatic.blocked) startResourcesSafely([fileName]);
      } else {
        setLocalSkipDownloads(await tauri.resourceSyncSkipDownloadsRemove([fileName]));
        const result = await tauri.resourceSyncDownloadFile(fileName);
        if (!result.ok) {
          toast.error(result.message);
        } else {
          toast.success(syncTranslator.t("exclude.restored", { name: fileName }));
          void props.onResourceSyncRefresh().catch(() => undefined);
        }
      }
    } catch {
      toast.error(syncTranslator.t("large.saveFailed"));
    } finally {
      setRestoringName(null);
    }
  };

  const openProvider = (providerId: string) => navigator.push("syncProvider", { providerId });
  const activationStrings = useActivationI18n();
  const { phase } = usePageInstanceContext();
  const storedConfig = props.setting && provider ? provider.stored(props.setting) : undefined;
  const registration = automatic.status?.registration;
  const originalProvider = registration?.providerId;
  const ready =
    configured &&
    plugins?.workspaceId === props.activeDatabase &&
    (!originalProvider || originalProvider === provider?.id);
  const activation = useSyncActivation(automatic.scopeKey, {
    preflight: {
      scope: JSON.stringify([
        phase,
        selectedMode,
        provider?.id,
        storedConfig,
        registration?.intentId,
        ready,
        busy,
      ]),
      check: async signal => {
        if (!ready || !plugins || !provider) throw new DOMException("Abort", "AbortError");
        await preflightReplicaSync(plugins.sync, provider.id, storedConfig ?? null, signal);
      },
      failed: reason => toast.error(describeReplicaHttpError(reason, syncTranslator.t) ?? reason),
    },
    enable: (id, plugins) => automatic.activate(id, provider?.id, plugins),
    stop: automatic.stopActivation,
  });
  usePageGuard(() => !activation.requestExit(() => void navigator.goBackBypassed("ui")), {
    blockForward: activation.locked,
  });
  const describePairing = useCallback(async () => {
    const context = await captureContentWriteContext();
    return describeMobileReplicaLibrary({
      context,
      check: () => undefined,
    });
  }, []);

  const deviceName = mobileDeviceName(props.setting);
  const databaseRow = (
    <GroupRow onClick={() => props.onOpenModule("databases")} disabled={syncing}>
      <span className="bg-tag-3-soft text-tag-3 grid h-[32px] w-[32px] shrink-0 place-items-center rounded-[10px]">
        <Database size={16} strokeWidth={1.9} aria-hidden="true" />
      </span>
      <span className="text-ink-1 min-w-0 flex-1 text-[15px] font-medium">
        {syncTranslator.t("database")}
      </span>
      <span className="text-ink-3 text-tau-sm max-w-[45%] truncate">
        {databaseDisplayName(props.activeDatabase)}
      </span>
      <ChevronRight size={15} className="text-ink-3 shrink-0" aria-hidden="true" />
    </GroupRow>
  );

  const providerRealtime =
    props.setting && provider
      ? syncProviderSupportsRealtime(plugins?.sync, provider.id, storedConfig)
      : false;

  const serviceAndDbSection =
    props.setting && provider && configured ? (
      <>
        <GroupLabel className="text-[12.5px] font-medium">
          {syncTranslator.t("automatic.serviceAndDb")}
        </GroupLabel>
        <GroupCard>
          <GroupRow
            onClick={() =>
              originalProvider
                ? openProvider(originalProvider)
                : navigator.push("syncProviders", {})
            }
            disabled={syncing || automatic.busy || !automatic.status}
          >
            <LetterTile letter={provider.tile.letter} className={provider.tile.className} />
            <span className="min-w-0 flex-1">
              <span className="text-ink-1 inline-flex flex-wrap items-center gap-1.5 text-[15px] font-medium">
                <span>{provider.name}</span>
                {providerRealtime && (
                  <span className="bg-ok-soft text-ok text-tau-tiny rounded-full px-1.5 py-[1px] font-semibold">
                    {syncTranslator.t("provider.realtimeSupported")}
                  </span>
                )}
              </span>
              <span className="text-ink-3 block truncate text-[12.5px]">
                {syncing
                  ? syncTranslator.t("service.cannotSwitch")
                  : provider.summary(props.setting)}
              </span>
            </span>
            <ChevronRight size={15} className="text-ink-3 shrink-0" aria-hidden="true" />
          </GroupRow>
          {databaseRow}
        </GroupCard>
      </>
    ) : null;

  const repairs = props.activeDatabase && automatic.status?.registration && (
    <CaptureRepair
      key={automatic.scopeKey}
      database={props.activeDatabase}
      syncing={
        Boolean(automatic.startup) ||
        automatic.syncingNow ||
        automatic.busy ||
        syncing ||
        automatic.status.runtime.phase === "syncing"
      }
      retry={automatic.syncNow}
    />
  );
  const automaticSection =
    automatic.status?.registration?.enabled &&
    automatic.status.runtime.error?.includes("REPLICA_DEVICE_RETIRED") ? (
      <>
        <PairLibrarySection
          key={automatic.scopeKey}
          providerId={automatic.status.registration.providerId}
          onRejoin={automatic.rejoin}
        />
        {serviceAndDbSection}
      </>
    ) : (
      <AutomaticSyncSection
        deviceName={deviceName}
        key={automatic.scopeKey}
        status={automatic.status}
        schedule={automatic.schedule}
        scheduleBusy={automatic.savingSchedule}
        startup={automatic.startup}
        syncingNow={automatic.syncingNow}
        error={automatic.error}
        loading={automatic.loading}
        busy={activation.checking || automatic.busy || busy}
        ready={ready}
        afterDevices={automatic.status?.registration ? serviceAndDbSection : undefined}
        onRegisterMore={props.onRegisterMore}
        onSet={(enabled, localReadOnlyPlugins) => {
          if (!enabled) automatic.set(false, provider?.id);
          else if (!registration || registration.phase === "requested")
            void activation.start(localReadOnlyPlugins);
          else void activation.resume(() => automatic.set(true, provider?.id));
        }}
        onRead={automatic.read}
        onSyncNow={automatic.syncNow}
        onConfigure={automatic.configure}
        onDiagnostics={automatic.diagnostics}
        onDescribePairing={describePairing}
        onRetire={automatic.retire}
        removingActor={automatic.removingActor}
        onCancelCollection={automatic.cancelCollection}
      />
    );

  if (!props.setting) {
    return null;
  }
  if (activation.attempt)
    return (
      <>
        <ActivationPanel
          mobile
          onOverwrite={
            automatic.status?.registration
              ? () => setExitIntent(automatic.status?.registration?.intentId)
              : undefined
          }
          activation={activation}
          retryDisabled={activation.checking || !ready}
          library={props.activeDatabase ?? ""}
          provider={provider?.name}
          {...describeActivationProgress(
            automatic.status?.runtime.progress,
            stage => syncTranslator.t(`progress.${stage}`),
            amount => syncTranslator.t("progress.parts", { amount })
          )}
          onBack={() => void navigator.goBack("ui")}
        />
        <BottomSheet
          open={Boolean(activation.attempt.confirming)}
          title={activationStrings.t("confirm")}
          onClose={activation.stay}
        >
          <ActivationConfirmation mobile activation={activation} />
        </BottomSheet>
      </>
    );
  const exitSheet = (
    <BottomSheet
      open={Boolean(exitIntent && exitIntent === registration?.intentId)}
      title={activationStrings.t("overwriteTitle")}
      onClose={() => setExitIntent(undefined)}
    >
      <p className="text-ink-2 text-tau-body leading-relaxed">
        {activationStrings.t("overwriteImpact")}
      </p>
      <div className="mt-6 flex flex-col gap-2">
        <Button
          variant="primary"
          className="min-h-11"
          disabled={syncing || automatic.busy}
          onClick={() => {
            if (!exitIntent || exitIntent !== registration?.intentId) return;
            setExitIntent(undefined);
            void automatic.exitToOverwrite().then(result => {
              if (result && !result.registration) setSelectedMode("overwrite");
            });
          }}
        >
          {activationStrings.t("overwriteConfirm")}
        </Button>
        <Button className="min-h-11" onClick={() => setExitIntent(undefined)}>
          {activationStrings.t("overwriteCancel")}
        </Button>
      </div>
    </BottomSheet>
  );
  if (!provider || !configured) {
    // 首次进入且插件会话仍在启动时，不抢先展示「服务未安装」引导页
    if (!provider && !runtime && pluginPhase === "starting" && props.setting.sync.plugin?.id) {
      return null;
    }
    return (
      <div className="page-enter space-y-1 pt-1">
        {registration && (
          <div className="mb-3">
            {repairs}
            {automaticSection}
            <Button disabled={automatic.busy} onClick={() => setExitIntent(registration.intentId)}>
              {syncTranslator.t("mode.overwrite")}
            </Button>
            {exitSheet}
          </div>
        )}
        <FirstRunView setting={props.setting} onOpenProvider={openProvider} />
        <GroupLabel className="text-[12.5px] font-medium">
          {syncTranslator.t("contents")}
        </GroupLabel>
        <GroupCard>
          {databaseRow}
          {!automatic.status?.registration && <DeviceNameRow name={deviceName} bare />}
        </GroupCard>
      </div>
    );
  }

  const pendingUploads = pendingReplicaUploads(
    automatic.status?.runtime.pendingLargeUploads,
    uploadBlacklist,
    thresholdMB
  );
  const effectiveMode: "incremental" | "overwrite" = automatic.blocked
    ? "incremental"
    : selectedMode;
  const databaseName = props.versions?.databaseName ?? props.activeDatabase;
  const lastSyncTime = databaseName ? readLastSyncTime(databaseName) : null;
  const lastSyncText = lastSyncTime
    ? formatRelativeTime(lastSyncTime, Date.now(), storageDisplayContext())
    : null;
  const resourceCounts = countResources(props.resourceStatusFile);
  const badge = resourceBadge(
    props.resourceProgress,
    resourceCounts,
    syncDisplayContext(),
    props.resourceStatusFile !== null
  );
  const incrementalActive =
    effectiveMode === "incremental" && Boolean(automatic.status?.registration);

  const visibleExclusions =
    effectiveMode === "overwrite"
      ? excludedRows
      : excludedRows.filter(row => row.scope === "upload");
  return (
    <div className="page-enter space-y-1 pt-1">
      {exitSheet}
      {recoveryError !== undefined && props.activeDatabase && (
        <div className="setting-group mb-3.5 space-y-3 p-4">
          <p className="text-ink-2 text-tau-sm">{syncTranslator.t("recover.reason")}</p>
          <Button
            variant="primary"
            disabled={syncing || automatic.busy || busy}
            onClick={() =>
              props.activeDatabase &&
              void app.handleRecoverDatabase(props.activeDatabase, String(recoveryError))
            }
          >
            {syncTranslator.t("recover.open")}
          </Button>
        </div>
      )}
      {(!automatic.blocked || registration) && (
        <div
          role="radiogroup"
          aria-label={syncTranslator.t("mode.title")}
          className="setting-group mb-3.5 grid grid-cols-2 gap-1 p-1"
        >
          <label
            className={`flex min-h-10 cursor-pointer items-center justify-center gap-1.5 rounded-[11px] text-[13.5px] transition-colors has-[:focus-visible]:shadow-[var(--tau-focus-ring)] ${
              effectiveMode === "incremental"
                ? "bg-accent-soft text-accent-text font-semibold"
                : "text-ink-2 font-medium"
            }`}
          >
            <input
              type="radio"
              name={modeName}
              value="incremental"
              checked={effectiveMode === "incremental"}
              onChange={() => setSelectedMode("incremental")}
              className="sr-only"
            />
            <span>{syncTranslator.t("mode.incremental")}</span>
            <span className="bg-accent-soft text-accent-text rounded-full px-1.5 py-[1px] text-[10.5px] font-semibold">
              {syncTranslator.t("mode.incrementalBadge")}
            </span>
          </label>
          <label
            className={`flex min-h-10 cursor-pointer items-center justify-center rounded-[11px] text-[13.5px] transition-colors has-[:focus-visible]:shadow-[var(--tau-focus-ring)] ${
              effectiveMode === "overwrite"
                ? "bg-accent-soft text-accent-text font-semibold"
                : "text-ink-2 font-medium"
            }`}
          >
            <input
              type="radio"
              name={modeName}
              value="overwrite"
              checked={effectiveMode === "overwrite"}
              disabled={automatic.busy || syncing}
              onChange={() =>
                registration ? setExitIntent(registration.intentId) : setSelectedMode("overwrite")
              }
              className="sr-only"
            />
            <span>{syncTranslator.t("mode.overwrite")}</span>
          </label>
        </div>
      )}

      {props.onUpdateSetting && (
        <>
          <GroupLabel className="text-[12.5px] font-medium">
            {syncTranslator.t("large.protection")}
          </GroupLabel>
          <GroupCard>
            <div className="space-y-2 px-4 py-3">
              <div>
                <div className="text-ink-1 text-[15px] font-medium">
                  {syncTranslator.t("rules.threshold")}
                </div>
                <div className="text-ink-3 mt-0.5 text-[12.5px]">
                  {syncTranslator.t(
                    effectiveMode === "incremental"
                      ? "large.incrementalHint"
                      : "rules.thresholdHint"
                  )}
                </div>
              </div>
              <SyncSegments
                label={syncTranslator.t("rules.threshold")}
                options={LARGE_FILE_THRESHOLD_PRESETS_MB.map(preset => ({
                  value: preset,
                  label: preset === 0 ? syncTranslator.t("rules.unlimited") : `${preset} MB`,
                }))}
                value={thresholdMB}
                onChange={largeFileThresholdMB => updateSyncField({ largeFileThresholdMB })}
              />
            </div>

            {effectiveMode === "incremental" && pendingUploads.length > 0 && (
              <GroupRow
                disabled={automatic.busy || automatic.syncingNow || Boolean(automatic.startup)}
                onClick={() =>
                  setLargePrompt({
                    mode: "incremental",
                    owner: automatic.scopeKey,
                    files: pendingUploads,
                  })
                }
              >
                <span className="text-ink-1 min-w-0 flex-1 text-[15px] font-medium">
                  {syncTranslator.t("large.waiting", {
                    amount: pendingUploads.length,
                    size: formatSyncFileSize(
                      pendingUploads.reduce((sum, item) => sum + item.size, 0),
                      syncDisplayContext().locale
                    ),
                  })}
                </span>
                <span className="text-accent-text text-tau-sm">
                  {syncTranslator.t("large.review")}
                </span>
                <ChevronRight size={15} aria-hidden="true" />
              </GroupRow>
            )}
          </GroupCard>
        </>
      )}

      {effectiveMode === "incremental" ? (
        <>
          {repairs}
          {automaticSection}
          {originalProvider && originalProvider !== provider.id && (
            <p role="alert" className="text-danger px-4 py-2 text-[12.5px]">
              {syncTranslator.t("automatic.providerFixed")}
            </p>
          )}
          {automatic.status && !automatic.status.registration?.enabled && (
            <PairLibrarySection key={props.activeDatabase} providerId={provider.id} />
          )}
        </>
      ) : (
        <SyncHero
          hero={hero}
          lastSyncText={lastSyncText}
          versions={props.versions}
          resourceBadge={badge}
          syncing={syncing}
          checking={checking}
          busy={busy}
          syncProgress={props.syncProgress}
          locale={locale}
          providerName={provider.name}
          onPrimary={() => void runPrimary()}
          onCheck={() => void check()}
          onOpenProvider={() => openProvider(provider.id)}
          onOpenHelp={setHelpTopic}
        />
      )}

      {!incrementalActive && (
        <>
          <GroupLabel className="text-[12.5px] font-medium">
            {syncTranslator.t("service.syncTo")}
          </GroupLabel>
          <GroupCard>
            <GroupRow
              onClick={() =>
                originalProvider
                  ? openProvider(originalProvider)
                  : navigator.push("syncProviders", {})
              }
              disabled={syncing || automatic.busy || !automatic.status}
            >
              <LetterTile letter={provider.tile.letter} className={provider.tile.className} />
              <span className="min-w-0 flex-1">
                <span className="text-ink-1 inline-flex flex-wrap items-center gap-1.5 text-[15px] font-medium">
                  <span>{provider.name}</span>
                  {providerRealtime && (
                    <span className="bg-ok-soft text-ok text-tau-tiny rounded-full px-1.5 py-[1px] font-semibold">
                      {syncTranslator.t("provider.realtimeSupported")}
                    </span>
                  )}
                </span>
                <span className="text-ink-3 block truncate text-[12.5px]">
                  {syncing
                    ? syncTranslator.t("service.cannotSwitch")
                    : provider.summary(props.setting)}
                </span>
              </span>
              <ChevronRight size={15} className="text-ink-3 shrink-0" aria-hidden="true" />
            </GroupRow>
          </GroupCard>

          <GroupLabel className="text-[12.5px] font-medium">
            {syncTranslator.t("contents")}
          </GroupLabel>
          <GroupCard>
            {databaseRow}
            {effectiveMode === "overwrite" && (
              <GroupRow onClick={() => props.onOpenModule("sync-status-resource")}>
                <span className="bg-tag-4-soft text-tag-4 grid h-[32px] w-[32px] shrink-0 place-items-center rounded-[10px]">
                  <ImageIcon size={16} strokeWidth={1.9} aria-hidden="true" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="text-ink-1 block text-[15px] font-medium">
                    {syncTranslator.t("resource.title")}
                  </span>
                  <span className="text-ink-3 block truncate text-[12.5px]">
                    {props.resourceProgress?.errorMessage ||
                      (props.resourceStatusFile
                        ? syncCount("resource.row", resourceCounts.total, {
                            summary: resourceSummary(resourceCounts, syncDisplayContext()),
                          })
                        : syncTranslator.t("resource.uncheckedHint"))}
                  </span>
                </span>
                {badge && (
                  <span
                    className={`text-tau-tiny shrink-0 rounded-full px-2 py-0.5 font-semibold ${BADGE_TONE[badge.tone]}`}
                  >
                    {badge.text}
                  </span>
                )}
                <ChevronRight size={15} className="text-ink-3 shrink-0" aria-hidden="true" />
              </GroupRow>
            )}
            <DeviceNameRow name={deviceName} bare />
          </GroupCard>
        </>
      )}

      {effectiveMode === "overwrite" && (
        <>
          {props.onUpdateSetting && (
            <>
              <GroupLabel className="text-[12.5px] font-medium">
                {syncTranslator.t("rules.title")}
              </GroupLabel>
              <GroupCard>
                <div className="flex items-center justify-between gap-3 px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="text-ink-1 text-[15px] font-medium">
                      {syncTranslator.t("rules.launchCheck")}
                    </div>
                    <div className="text-ink-3 mt-0.5 text-[12.5px]">
                      {syncTranslator.t("rules.launchCheckHint")}
                    </div>
                  </div>
                  <Switch
                    checked={checkUpdateOnLaunch}
                    onCheckedChange={checked => updateSyncField({ checkUpdateOnLaunch: checked })}
                    aria-label={syncTranslator.t("rules.launchCheck")}
                  />
                </div>
              </GroupCard>
            </>
          )}

          <GroupLabel className="text-[12.5px] font-medium">{syncTranslator.t("more")}</GroupLabel>
          <GroupCard>
            <GroupRow onClick={() => props.onOpenModule("sync-overwrite")} disabled={syncing}>
              <span className="bg-tag-5-soft text-tag-5 grid h-[32px] w-[32px] shrink-0 place-items-center rounded-[10px]">
                <ShieldAlert size={16} strokeWidth={1.9} aria-hidden="true" />
              </span>
              <span className="text-ink-1 min-w-0 flex-1 text-[15px] font-medium">
                {syncTranslator.t("overwrite.title")}
              </span>
              <ChevronRight size={15} className="text-ink-3 shrink-0" aria-hidden="true" />
            </GroupRow>
          </GroupCard>
        </>
      )}
      {visibleExclusions.length > 0 && (
        <>
          <GroupLabel className="text-[12.5px] font-medium">
            {syncTranslator.t("exclude.title")}
          </GroupLabel>
          <GroupCard>
            {visibleExclusions.map(row => (
              <div
                key={row.key}
                className="border-line-2 flex items-center gap-3 border-t px-4 py-3 first:border-t-0"
              >
                <div className="min-w-0 flex-1">
                  <div className="text-ink-1 truncate text-[15px] font-medium">{row.fileName}</div>
                  <div className="text-ink-3 mt-0.5 truncate text-[12.5px]">
                    {row.fileSize
                      ? `${formatSyncFileSize(row.fileSize, syncDisplayContext().locale)} · `
                      : ""}
                    {row.scope === "upload"
                      ? syncTranslator.t("exclude.scopeUpload")
                      : syncTranslator.t("exclude.scopeDownload")}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={restoringName === row.fileName}
                  onClick={() => void handleRestore(row.fileName, row.scope)}
                  className="border-line-1 bg-hover text-accent-text text-tau-micro min-h-10 shrink-0 rounded-full border px-3 font-semibold disabled:opacity-50"
                >
                  {syncTranslator.t("exclude.restore")}
                </button>
              </div>
            ))}
          </GroupCard>
        </>
      )}

      <LargeFileConfirmSheet
        incremental={largePrompt?.mode === "incremental"}
        open={
          largePrompt !== null &&
          (largePrompt.mode === "incremental"
            ? largePrompt.owner === automatic.scopeKey && effectiveMode === "incremental"
            : effectiveMode === "overwrite")
        }
        thresholdMB={thresholdMB}
        files={largePrompt?.files ?? []}
        onCancel={() => setLargePrompt(null)}
        onConfirm={decision => void handleLargeDecision(decision)}
      />
      <SyncHelpSheet topic={helpTopic} onClose={() => setHelpTopic(null)} />
    </div>
  );
}
