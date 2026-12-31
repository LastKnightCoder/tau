import { describeReplicaHttpError } from "@tau/database-replication/activity";
import { on, invoke } from "@/electron";
import {
  ActivationConfirmation,
  ActivationPanel,
  useActivationI18n,
  useSyncActivation,
} from "@tau/shared/sync-activation";
import { useAppI18n } from "@/app/i18n/react";
import { useSettingsStore } from "@/app/settingsStore";
import { closeWindow } from "@/commands/window";
import { Dialog, DialogBody } from "@tau/ui";
import {
  describeActivationProgress,
  newerReplicaRuntime,
  replicaSyncState,
} from "@tau/database-replication/progress";
import type { ReplicationStatus } from "@tau/database-replication/transport";
import type { ReplicaSyncProgress } from "@tau/database-replication/progress";
/** 统一云端同步：数据库、对话记录与资源文件合为一次同步流程，大文件按阈值温和拦截。 */

import { formatDatabaseSyncStatus, type DatabaseSyncStatus } from "@tau/shared/sync-progress";
import {
  type LargeFileCandidate,
  managedUploadId,
  pendingReplicaUploads,
} from "@tau/shared/sync-large-files";
import { syncCount, syncDisplayContext, syncTranslator, useSyncI18n } from "../sync/i18n";
import { formatSyncFileSize } from "../sync/format";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useMemoizedFn } from "ahooks";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Cloud, CloudOff, CloudUpload, Download, RefreshCw, Square } from "lucide-react";
import { localDatabaseVersion } from "@tau/db-schema/sync-protocol";
import { preflightReplicaSync, syncProviderSupportsRealtime } from "@tau/plugins/provider-host";
import type { JsonValue } from "@tau/plugins";
import { Button, ConfirmDialog, Panel, ProgressStatus, SettingRow, toast } from "@tau/ui";
import { useDesktopPlugins } from "@/app/plugins/context";
import { rendererSyncRegistry } from "@/app/plugins/sync-registry";
import useSettingStore from "@/stores/useSettingStore";
import { download, getRemoteDatabaseVersion, upload } from "@/commands";
import { isSyncConfigured } from "@/utils/sync";
import { runUsageSync } from "@/services/usageSyncRunner";
import { useSyncProviderSwitch } from "@/hooks/useSyncProviderSwitch";
import useCollaborationStore from "@/stores/useCollaborationStore";
import { DeviceNameEditor } from "../components/DeviceNameEditor";
import { SettingsGroup } from "../components/SettingsGroup";
import { SettingsTabs } from "../components/SettingsTabs";
import { StatusChip } from "../components/StatusChip";
import { SyncActions, SyncStats } from "../components/SyncCard";
import { SyncHelpPopover } from "../components/SyncHelpPopover";
import { SyncModeSelector, type DesktopSyncMode } from "../components/SyncModeSelector";
import { LocalDatabasePanel } from "./LocalDatabasePanel";
import { isProviderSection, ProviderChoiceList } from "../components/ProviderChoiceList";
import { LargeFileProtection, SyncRulesAndFiles } from "./ResourceSync";
import { LargeFileConfirmDialog, type LargeFileDecision } from "./LargeFileConfirmDialog";
import { useResourceSyncModel, type FileFilter } from "./useResourceSyncModel";
import { PairLibrarySection } from "./PairLibrarySection";
import { AutomaticSyncSection } from "./AutomaticSyncSection";
import {
  describeReplicaLibrary,
  readReplicaControl,
  readReplicaDiagnostics,
  readReplicaSchedule,
  setReplicaControl,
  syncReplicaNow,
  writeReplicaSchedule,
} from "@/commands/library-storage";
import { getWindowReadConnection } from "@/services/command-context";
import { useWindowQuery } from "@/hooks/useDatabaseQuery";
import { useWindowReadConnection } from "@/hooks/useDatabaseCommands";
import { selectSyncProvider } from "@/services/storage-providers";
import type { MainReplicaControlRequest } from "@tau/database-replication/main/registration";
import type { ReplicaSyncConfiguration } from "@tau/database-replication/schedule";
import type { LibraryFileScope } from "@/commands/contracts/library-storage";

type SyncTab = "overview" | "database";

interface PendingLargePrompt {
  mode: "upload" | "download-resources" | "review" | "incremental";
  owner?: string;
  files: LargeFileCandidate[];
  normalCount: number;
}

export function SyncSection() {
  const { locale } = useSyncI18n();
  const { t } = useAppI18n();
  const settingsOpen = useSettingsStore(state => state.open);
  const queryClient = useQueryClient();
  const setting = useSettingStore(s => s.setting);
  const deviceName = useCollaborationStore(state => state.nickname);
  const { sync, database } = setting;
  const active = sync.active;
  const runtime = useDesktopPlugins();
  const pluginSections =
    runtime?.listSettings().filter(section => isProviderSection(section, "sync")) ?? [];
  const switcher = useSyncProviderSwitch();
  const storedConfig = sync.plugin?.id ? sync.plugin.configurations[sync.plugin.id] : undefined;

  const [isDbSyncing, setIsDbSyncing] = useState(false);
  const [syncPercent, setSyncPercent] = useState(0);
  const [syncStatus, setSyncStatus] = useState<DatabaseSyncStatus | null>(null);
  const [syncDirection, setSyncDirection] = useState<"upload" | "download" | null>(null);
  const [isChecking, setIsChecking] = useState(false);
  const [downloadedDatabase, setDownloadedDatabase] = useState<string | null>(null);
  const [exitIntent, setExitIntent] = useState<string>();
  const [downloadConfirmOpen, setDownloadConfirmOpen] = useState(false);
  const [forceSyncConfirmOpen, setForceSyncConfirmOpen] = useState(false);
  const [largePrompt, setLargePrompt] = useState<PendingLargePrompt | null>(null);

  const [tab, setTab] = useState<SyncTab>("overview");
  const [selectedMode, setSelectedMode] = useState<DesktopSyncMode>("overwrite");
  useEffect(() => setSelectedMode("overwrite"), [database.active]);
  const [fileFilter, setFileFilter] = useState<FileFilter>("all");
  const resourceSync = useResourceSyncModel();

  const activeDatabase = database.databases.find(item => item.name === database.active);
  const localVersion = localDatabaseVersion(activeDatabase);
  const selectedId = sync.plugin?.id;
  const pluginState = runtime?.host.listPlugins().find(plugin => plugin.id === selectedId)?.state;
  const pluginEnabled =
    !!selectedId &&
    (runtime?.local?.owns(selectedId)
      ? runtime.local.enabled(selectedId)
      : pluginState === "active");
  const isConfigured = isSyncConfigured(active, sync);
  // 启用意图先于异步激活完成，检查与同步必须等待当前窗口的插件就绪。
  const isReady = isConfigured && pluginEnabled && pluginState === "active";
  const connection = useWindowReadConnection(database.active);
  const controlScope: LibraryFileScope = connection ?? { databaseName: database.active };
  const activeControl = Boolean(connection);
  const controlKey = useMemo(
    () => ["settings", "sync", "automatic", controlScope.databaseName, controlScope.connectionId],
    [controlScope.databaseName, controlScope.connectionId]
  );
  const automatic = useWindowQuery(connection, {
    queryKey: controlKey,
    queryFn: async scope => {
      const next = await readReplicaControl(scope);
      const current = queryClient.getQueryData<typeof next>(controlKey);
      return { ...next, runtime: newerReplicaRuntime(current?.runtime, next.runtime) };
    },
    retry: false,
    refetchInterval: 1000,
  });
  useEffect(() => {
    if (!activeControl) return;
    let disposed = false;
    let refreshing = false;
    let queued = false;
    const refresh = () => {
      if (refreshing) {
        queued = true;
        return;
      }
      refreshing = true;
      void queryClient.invalidateQueries({ queryKey: controlKey, exact: true }).finally(() => {
        refreshing = false;
        if (!disposed && queued) {
          queued = false;
          refresh();
        }
      });
    };
    const unsubscribe = on(
      "database:replica-progress",
      (
        _event,
        value: { databaseName: string; progress?: ReplicaSyncProgress; runtime?: ReplicationStatus }
      ) => {
        if (value.databaseName !== controlScope.databaseName) return;
        const runtime = value.runtime;
        const current = queryClient.getQueryData<typeof automatic.data>(controlKey);
        if (!current) return;
        if (!runtime) {
          if (!value.progress) return refresh();
          if (current.registration?.phase === "active") return;
          queryClient.setQueryData(controlKey, {
            ...current,
            runtime: { phase: "syncing", progress: value.progress },
          });
          return;
        }
        if (!runtime.sessionId || runtime.sessionId !== current.runtime.sessionId) return refresh();
        if (newerReplicaRuntime(current.runtime, runtime) !== runtime) return;
        if (runtime.phase !== "syncing") {
          if (
            current.runtime.phase !== runtime.phase ||
            current.runtime.watchState !== runtime.watchState
          )
            refresh();
          return;
        }
        queryClient.setQueryData(controlKey, {
          ...current,
          runtime: {
            ...current.runtime,
            ...runtime,
            progress: value.progress,
            error: undefined,
            retryError: current.runtime.error ?? current.runtime.retryError,
          },
        });
      }
    );
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, [activeControl, controlScope.databaseName, controlKey, queryClient]);
  const scheduleKey = [
    "settings",
    "sync",
    "schedule",
    controlScope.databaseName,
    controlScope.connectionId,
  ];
  const scheduleQuery = useWindowQuery(connection, {
    queryKey: scheduleKey,
    queryFn: scope => readReplicaSchedule(scope),
    retry: false,
  });
  const schedule = scheduleQuery.isSuccess ? scheduleQuery.data : undefined;
  const isCurrentScope = (scope: LibraryFileScope) => getWindowReadConnection() === scope;
  const configureSchedule = useMutation({
    mutationFn: (input: {
      config: ReplicaSyncConfiguration;
      scope: LibraryFileScope;
      key: typeof scheduleKey;
      controlKey: typeof controlKey;
    }) => writeReplicaSchedule(input.config, input.scope),
    onMutate: input => queryClient.cancelQueries({ queryKey: input.key, exact: true }),
    onSuccess: async (saved, input) => {
      await queryClient.cancelQueries({ queryKey: input.key, exact: true });
      queryClient.setQueryData(input.key, saved);
      void queryClient.invalidateQueries({ queryKey: input.controlKey, exact: true });
    },
    onError: (error, input) => {
      if (!isCurrentScope(input.scope)) return;
      toast.error(
        syncTranslator.t("error.withReason", {
          message: syncTranslator.t("error.sync"),
          reason: error instanceof Error ? error.message : String(error),
        })
      );
    },
  });
  const manualSync = useMutation({
    mutationFn: (input: {
      scope: LibraryFileScope;
      key: typeof controlKey;
      approved?: readonly string[];
    }) => syncReplicaNow(input.scope, input.approved),
    onSuccess: async (status, input) => {
      await queryClient.cancelQueries({ queryKey: input.key, exact: true });
      queryClient.setQueryData<typeof status>(input.key, current => ({
        ...status,
        runtime: newerReplicaRuntime(current?.runtime, status.runtime),
      }));
      if (isCurrentScope(input.scope) && replicaSyncState(status.runtime).confirmed)
        toast.success(syncTranslator.t("automatic.syncNowDone"));
    },
    onError: (error, input) => {
      if (!isCurrentScope(input.scope)) return;
      toast.error(
        syncTranslator.t("error.withReason", {
          message: syncTranslator.t("automatic.syncNowFailed"),
          reason:
            describeReplicaHttpError(error, syncTranslator.t) ??
            (error instanceof Error ? error.message : String(error)),
        })
      );
    },
  });
  const inFlight = useRef(new Set<string>());
  const [controlPending, setControlPending] = useState<ReadonlySet<string>>(inFlight.current);
  const controlOwner = JSON.stringify([controlScope.databaseName, controlScope.connectionId]);
  useEffect(() => {
    setLargePrompt(null);
  }, [controlOwner]);
  const control = useMutation({
    mutationFn: (input: {
      request: MainReplicaControlRequest;
      scope: LibraryFileScope;
      key: typeof controlKey;
    }) => setReplicaControl(input.request, input.scope),
    onMutate: input => queryClient.cancelQueries({ queryKey: input.key, exact: true }),
    onSuccess: async (status, input) => {
      await queryClient.cancelQueries({ queryKey: input.key, exact: true });
      queryClient.setQueryData<typeof status>(input.key, current => ({
        ...status,
        runtime: newerReplicaRuntime(current?.runtime, status.runtime),
      }));
    },
    onSettled: async (_status, _error, input) => {
      await queryClient.invalidateQueries({ queryKey: input.key, exact: true });
      inFlight.current.delete(JSON.stringify([input.scope.databaseName, input.scope.connectionId]));
      setControlPending(new Set(inFlight.current));
    },
  });
  const activationStrings = useActivationI18n();
  const registration = automatic.data?.registration;
  const canEnable =
    isReady &&
    activeControl &&
    automatic.isSuccess &&
    !isDbSyncing &&
    !resourceSync.isSyncing &&
    !switcher.busy &&
    (!registration || registration.providerId === selectedId);
  const pendingPlugins = JSON.stringify(
    (automatic.data?.pluginStorage?.undeclared ?? []).map(item => [item.pluginId, item.total])
  );
  const [acceptedPlugins, setAcceptedPlugins] = useState<string>();
  const activation = useSyncActivation(controlOwner, {
    preflight: {
      scope: JSON.stringify([
        settingsOpen,
        tab,
        selectedMode,
        selectedId,
        storedConfig,
        registration?.intentId,
        canEnable,
      ]),
      check: async signal => {
        if (!canEnable || !selectedId) throw new DOMException("Abort", "AbortError");
        await preflightReplicaSync(
          rendererSyncRegistry,
          selectedId,
          storedConfig as JsonValue,
          signal
        );
      },
      failed: reason => toast.error(describeReplicaHttpError(reason, syncTranslator.t) ?? reason),
    },
    enable: async (id, plugins) => {
      if (!canEnable) return;
      setAcceptedPlugins(pendingPlugins);
      return changeAutomatic(
        true,
        automatic.data?.registration ? undefined : plugins,
        undefined,
        undefined,
        id
      );
    },
    stop: id => setReplicaControl({ enabled: false, activationId: id }, controlScope),
  });
  useLayoutEffect(() => {
    if (!activation.locked) return;
    const gate = activation.requestExit;
    useSettingsStore.setState({ beforeLeave: gate });
    const unload = (event: BeforeUnloadEvent) => {
      if (gate(() => void closeWindow())) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    const release = on("database:activation-leave", (_event, reason: string) =>
      gate(() => {
        if (reason === "quit") void invoke("window:resume-activation-quit");
        else void closeWindow();
      })
    );
    window.addEventListener("beforeunload", unload);
    return () => {
      if (useSettingsStore.getState().beforeLeave === gate)
        useSettingsStore.setState({ beforeLeave: undefined });
      release?.();
      window.removeEventListener("beforeunload", unload);
    };
  }, [activation.locked, activation.requestExit]);
  const changeAutomatic = async (
    action: boolean | "overwrite",
    localReadOnlyPlugins?: readonly string[],
    device?: Pick<MainReplicaControlRequest, "retireActor" | "rejoinPairing">,
    collection?: MainReplicaControlRequest["collection"],
    activationId?: string
  ) => {
    if (!isCurrentScope(controlScope) || inFlight.current.has(controlOwner)) return;
    inFlight.current.add(controlOwner);
    setControlPending(new Set(inFlight.current));
    return control.mutateAsync({
      scope: controlScope,
      key: controlKey,
      request: {
        enabled: action === true,
        ...(action === "overwrite" ? { exitToOverwrite: true } : {}),
        ...(activationId ? { activationId } : {}),
        providerId: selectedId,
        intentId: automatic.data?.registration?.intentId,
        ...(localReadOnlyPlugins !== undefined ? { localReadOnlyPlugins } : {}),
        ...device,
        ...(collection ? { collection } : {}),
      },
    });
  };
  const setAutomatic = (
    enabled: boolean,
    plugins?: readonly string[],
    retireActor?: string,
    collection?: MainReplicaControlRequest["collection"]
  ) => {
    const registration = automatic.data?.registration;
    if (enabled && !retireActor && !collection) {
      if (!registration || registration.phase === "requested") void activation.start(plugins);
      else
        void activation.resume(() => {
          void changeAutomatic(true, plugins).catch(() => undefined);
        });
    } else
      void changeAutomatic(
        enabled,
        plugins,
        retireActor ? { retireActor } : undefined,
        collection
      ).catch(() => undefined);
  };
  const currentControl =
    control.variables?.request.providerId === selectedId &&
    control.variables?.scope.databaseName === controlScope.databaseName &&
    control.variables?.scope.connectionId === controlScope.connectionId;
  const legacyAllowed =
    activeControl &&
    automatic.isSuccess &&
    !automatic.data.registration &&
    !controlPending.has(controlOwner);

  const remoteKey = [
    "settings",
    "sync",
    "remote-version",
    database.active,
    sync.plugin?.id ?? "",
    JSON.stringify(storedConfig ?? null),
  ];
  const remoteQuery = useWindowQuery(connection, {
    queryKey: remoteKey,
    queryFn: getRemoteDatabaseVersion,
    enabled: isReady && legacyAllowed,
    staleTime: Infinity,
    retry: false,
  });
  const remoteKnown = isReady && remoteQuery.data !== undefined;
  const remoteVersion = remoteQuery.data?.version ?? 0;
  const hasUpdate = remoteKnown && remoteVersion > localVersion;
  const canPull = remoteKnown && remoteVersion > 0;

  const isAnySyncing = isDbSyncing || resourceSync.isSyncing;

  const showResourceResult = (
    result: Awaited<ReturnType<typeof resourceSync.handleSyncStart>>,
    databaseResult?: "uploaded" | "downloaded"
  ) => {
    if (!result) return;
    if (result?.cancelled) {
      toast.warning(
        syncTranslator.t(
          databaseResult === "uploaded"
            ? "feedback.uploadedResourcesStopped"
            : databaseResult === "downloaded"
              ? "feedback.downloadedResourcesStopped"
              : "status.stopped"
        )
      );
    } else if (result?.failedCount) {
      setFileFilter("error");
      toast.warning(
        syncCount(
          databaseResult === "uploaded"
            ? "feedback.uploadedResourceFailures"
            : databaseResult === "downloaded"
              ? "feedback.downloadedResourceFailures"
              : "feedback.resourceFailures",
          result.failedCount
        )
      );
    } else {
      toast.success(
        syncTranslator.t(
          databaseResult === "downloaded" ? "feedback.downloaded" : "feedback.synced"
        )
      );
    }
  };

  const persistLargeDecision = async (decision: LargeFileDecision) => {
    if (!decision.rememberSkipped) return;
    if (decision.skippedUploadNames.length > 0) {
      await resourceSync.blacklist.addItems(decision.skippedUploadNames);
    }
    if (decision.skippedDownloadItems.length > 0) {
      await resourceSync.localSkipDownloads.addItems(decision.skippedDownloadItems);
    }
  };

  /** 执行两阶段上传：阶段 1 数据库与对话发版 → 阶段 2 自动衔接资源文件同步。 */
  const executeUploadFlow = async (approvedLargeFiles?: string[]) => {
    if (isAnySyncing || !isReady || !legacyAllowed) return;
    setIsDbSyncing(true);
    setSyncDirection("upload");
    setSyncPercent(0);
    setSyncStatus({ kind: "prepare-upload" });
    let dbSucceeded = false;
    try {
      const ok = await upload({
        onProgress: ({ value, status }) => {
          setSyncPercent(value);
          setSyncStatus(status);
        },
      });
      if (ok) {
        dbSucceeded = true;
        queryClient.setQueryData(remoteKey, {
          version: localDatabaseVersion(
            useSettingStore
              .getState()
              .setting.database.databases.find(item => item.name === database.active)
          ),
        });
        // 用量记录搭车同步，后台跑、失败只记在用量统计页
        void runUsageSync();
      } else {
        toast.error(syncTranslator.t("error.sync"));
      }
    } catch (error) {
      toast.error(
        syncTranslator.t("error.withReason", {
          reason: error instanceof Error ? error.message : String(error),
          message: syncTranslator.t("error.sync"),
        })
      );
    } finally {
      setIsDbSyncing(false);
      setSyncDirection(null);
    }

    if (!dbSucceeded) return;

    // 阶段 2：紧接资源同步（独立可停止，不回滚已发布的数据库版本）
    try {
      showResourceResult(await resourceSync.handleSyncStart(approvedLargeFiles), "uploaded");
    } catch (error) {
      toast.warning(
        syncTranslator.t("feedback.uploadedResourceError", {
          reason: error instanceof Error ? error.message : String(error),
        })
      );
    }
  };

  /** 上传前先做本地快扫（零网络开销），首次发现超阈值大文件时先弹确认窗。 */
  const startUploadWithLargeCheck = async () => {
    if (isAnySyncing || !isReady || !legacyAllowed) return;
    try {
      const scan = await resourceSync.scanLocalLarge();
      if (scan && scan.largePending.length > 0) {
        setLargePrompt({
          mode: "upload",
          files: scan.largePending,
          normalCount: scan.normalUploadCount,
        });
        return;
      }
    } catch (error) {
      console.warn("[resource-sync] 上传前资源扫描失败，继续上传数据库", error);
    }
    await executeUploadFlow();
  };

  const onSyncClick = () => {
    if (isAnySyncing || !isReady || !legacyAllowed) return;
    if (hasUpdate) {
      setForceSyncConfirmOpen(true);
      return;
    }
    void startUploadWithLargeCheck();
  };

  const onCheckUpdate = async () => {
    if (!isReady || isAnySyncing || !legacyAllowed) return;
    setIsChecking(true);
    // 同时刷新远端数据库版本与资源文件账本
    const refreshResources = resourceSync.handleRefresh();
    try {
      const remote = await getRemoteDatabaseVersion();
      const originVersion = remote.version;
      queryClient.setQueryData(remoteKey, remote);
      if (originVersion === 0) {
        toast.warning(syncTranslator.t("remote.missingHint", { name: database.active }));
      } else if (localVersion < originVersion) {
        toast.success(syncTranslator.t("feedback.remoteVersion", { version: originVersion }));
      } else {
        toast.success(syncTranslator.t("feedback.latest"));
      }
    } catch (error) {
      toast.error(
        syncTranslator.t("error.withReason", {
          reason: error instanceof Error ? error.message : String(error),
          message: syncTranslator.t("error.check"),
        })
      );
    } finally {
      await refreshResources;
      setIsChecking(false);
    }
  };

  /** 执行两阶段拉取：阶段 1 下载数据库与对话 → 规划资源 → 有新大文件则弹窗 → 阶段 2 拉取资源。 */
  const onDownload = async () => {
    if (isAnySyncing || !isReady || !legacyAllowed) return;
    setIsDbSyncing(true);
    setSyncDirection("download");
    setSyncPercent(0);
    setSyncStatus({ kind: "prepare-download" });
    let dbSucceeded = false;
    try {
      const ok = await download({
        onProgress: ({ value, status }) => {
          setSyncPercent(value);
          setSyncStatus(status);
        },
      });
      if (ok) {
        dbSucceeded = true;
        queryClient.setQueryData(remoteKey, remoteQuery.data);
      } else {
        toast.error(syncTranslator.t("error.download"));
      }
    } catch (error) {
      toast.error(
        syncTranslator.t("error.withReason", {
          reason: error instanceof Error ? error.message : String(error),
          message: syncTranslator.t("error.download"),
        })
      );
    } finally {
      if (!dbSucceeded) {
        setIsDbSyncing(false);
        setSyncDirection(null);
      }
    }
    if (dbSucceeded) setDownloadedDatabase(database.active);
  };

  const continueResourceDownload = useMemoizedFn(async () => {
    try {
      const plan = await resourceSync.planSync();
      if (plan && plan.largePending.length > 0) {
        setLargePrompt({
          mode: "download-resources",
          files: plan.largePending,
          normalCount: plan.normalDownloadCount + plan.normalUploadCount,
        });
        return;
      }
      setIsDbSyncing(false);
      setSyncDirection(null);
      showResourceResult(await resourceSync.handleSyncStart(), "downloaded");
    } catch (error) {
      toast.warning(
        syncTranslator.t("feedback.downloadedResourceError", {
          reason: error instanceof Error ? error.message : String(error),
        })
      );
    } finally {
      setIsDbSyncing(false);
      setSyncDirection(null);
    }
  });

  // 换库后先完成一次渲染，让资源命令绑定到新的连接代次。
  useEffect(() => {
    if (!downloadedDatabase) return;
    setDownloadedDatabase(null);
    if (downloadedDatabase !== database.active) {
      setIsDbSyncing(false);
      setSyncDirection(null);
      return;
    }
    void continueResourceDownload();
  }, [downloadedDatabase, database.active, continueResourceDownload]);

  const handleLargeDecision = async (decision: LargeFileDecision) => {
    const prompt = largePrompt;
    setLargePrompt(null);
    if (!prompt) return;
    if (prompt.mode === "incremental") {
      if (prompt.owner !== controlOwner || !isCurrentScope(controlScope)) return;
      try {
        await persistLargeDecision(decision);
      } catch {
        toast.error(syncTranslator.t("large.saveFailed"));
        return;
      }
      if (!isCurrentScope(controlScope)) return;
      const approved = decision.approvedNames.flatMap(name => managedUploadId(name) ?? []);
      if (approved.length) manualSync.mutate({ scope: controlScope, key: controlKey, approved });
      return;
    }
    await persistLargeDecision(decision);
    if (prompt.mode === "upload") {
      await executeUploadFlow(decision.approvedNames);
      return;
    }
    try {
      showResourceResult(
        await resourceSync.handleSyncStart(decision.approvedNames),
        prompt.mode === "download-resources" ? "downloaded" : undefined
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (prompt.mode === "download-resources")
        toast.warning(syncTranslator.t("feedback.downloadedResourceError", { reason }));
      else
        toast.error(
          syncTranslator.t("error.withReason", {
            reason,
            message: syncTranslator.t("error.resource"),
          })
        );
    }
  };

  const providerTitle =
    pluginSections.find(section => section.context.pluginId === selectedId)?.definition.title ??
    selectedId;
  const realtimeCapable = Boolean(
    selectedId &&
    syncProviderSupportsRealtime(rendererSyncRegistry, selectedId, storedConfig as JsonValue)
  );
  const hasRegistration = Boolean(automatic.data?.registration);
  const requestOverwrite = registration ? () => setExitIntent(registration.intentId) : undefined;
  const pendingUploads = pendingReplicaUploads(
    automatic.data?.runtime.pendingLargeUploads,
    resourceSync.blacklist.items,
    resourceSync.thresholdMB
  );
  const effectiveMode: DesktopSyncMode = hasRegistration ? "incremental" : selectedMode;

  const resourceError =
    resourceSync.readError ||
    (resourceSync.progress.status === "error"
      ? resourceSync.progress.message || syncTranslator.t("error.resource")
      : null);
  const resourceSummaryText =
    resourceSync.counts.error > 0
      ? syncCount("unified.resourceSummaryFailed", resourceSync.counts.error)
      : resourceError
        ? syncTranslator.t("status.error")
        : resourceSync.progress.status === "cancelled"
          ? syncTranslator.t("status.stopped")
          : !resourceSync.statusFile
            ? syncTranslator.t("status.unchecked")
            : resourceSync.largePending.length > 0
              ? syncTranslator.t("unified.resourceSummaryLarge", {
                  amount: resourceSync.largePending.length,
                })
              : resourceSync.counts.pending > 0
                ? syncTranslator.t("unified.resourceSummaryPending", {
                    amount: resourceSync.counts.pending,
                  })
                : syncTranslator.t("unified.resourceSummaryLatest");

  const statusChip = !isConfigured ? (
    <StatusChip tone="warn">{syncTranslator.t("status.unconfigured")}</StatusChip>
  ) : !isReady ? (
    <StatusChip tone="warn">
      {pluginState === "failed" ||
      pluginState === "restart-required" ||
      (runtime && !runtime.local?.busy() && !pluginEnabled)
        ? syncTranslator.t("status.pluginUnavailable")
        : syncTranslator.t("status.preparing")}
    </StatusChip>
  ) : isDbSyncing ? (
    <StatusChip tone="accent">
      {syncDirection === "download"
        ? syncTranslator.t("status.downloading")
        : syncTranslator.t("status.uploading")}
    </StatusChip>
  ) : resourceSync.isSyncing ? (
    <StatusChip tone="accent">
      {resourceSync.stopping
        ? syncTranslator.t("status.stopping")
        : resourceSync.progress.status === "syncing"
          ? syncTranslator.t("status.transferring")
          : syncTranslator.t("status.scanning")}
    </StatusChip>
  ) : remoteQuery.isFetching || resourceSync.refreshing ? (
    <StatusChip tone="accent">{syncTranslator.t("status.checking")}</StatusChip>
  ) : remoteQuery.isError ? (
    <StatusChip tone="danger">{syncTranslator.t("error.check")}</StatusChip>
  ) : !remoteKnown ? (
    <StatusChip>{syncTranslator.t("status.unchecked")}</StatusChip>
  ) : remoteVersion === 0 ? (
    <StatusChip tone="warn">{syncTranslator.t("status.remoteMissing")}</StatusChip>
  ) : hasUpdate ? (
    <StatusChip tone="warn">{syncTranslator.t("status.remoteNewer")}</StatusChip>
  ) : remoteVersion === localVersion && (resourceError || resourceSync.counts.error > 0) ? (
    <StatusChip tone="warn">{syncTranslator.t("status.databaseSyncedResourceError")}</StatusChip>
  ) : resourceError ? (
    <StatusChip tone="danger">{syncTranslator.t("status.error")}</StatusChip>
  ) : resourceSync.progress.status === "cancelled" ? (
    <StatusChip tone="warn">{syncTranslator.t("status.stopped")}</StatusChip>
  ) : resourceSync.counts.error > 0 ? (
    <StatusChip tone="danger">{syncCount("count.failed", resourceSync.counts.error)}</StatusChip>
  ) : resourceSync.largePending.length > 0 ? (
    <StatusChip tone="warn">
      {syncTranslator.t("unified.resourceSummaryLarge", {
        amount: resourceSync.largePending.length,
      })}
    </StatusChip>
  ) : resourceSync.counts.pending > 0 ? (
    <StatusChip tone="warn">{syncCount("count.pending", resourceSync.counts.pending)}</StatusChip>
  ) : !resourceSync.statusFile ? (
    <StatusChip>{syncTranslator.t("status.unchecked")}</StatusChip>
  ) : (
    <StatusChip tone="ok">{syncTranslator.t("status.latest")}</StatusChip>
  );

  const largeTotalBytes = resourceSync.largePending.reduce((sum, item) => sum + item.size, 0);
  const resourceProgressValue =
    resourceSync.progress.totalFiles > 0
      ? (100 * resourceSync.progress.processedFiles) / resourceSync.progress.totalFiles
      : 0;

  const { attempt, dismiss } = activation;
  const activationJustSucceeded =
    attempt?.phase === "success" &&
    settingsOpen &&
    registration?.enabled &&
    registration.providerId === selectedId &&
    registration.intentId === control.data?.registration?.intentId;
  const staleAttempt =
    attempt &&
    !activation.locked &&
    (attempt.phase === "success"
      ? !activationJustSucceeded
      : control.variables?.request.providerId !== selectedId ||
        (!registration && acceptedPlugins !== pendingPlugins));
  useLayoutEffect(() => {
    if (staleAttempt) dismiss();
  }, [staleAttempt, dismiss]);
  const isActivatingInline = attempt && attempt.phase !== "success" && !staleAttempt;

  // 探测和确认可能跨过切库、登记写入或另一轮启用。
  const canSwitchProvider = () => {
    const current = queryClient.getQueryState<typeof automatic.data>(controlKey);
    return (
      isCurrentScope(controlScope) &&
      !inFlight.current.has(controlOwner) &&
      current?.status === "success" &&
      !current.data?.registration &&
      useSettingStore.getState().setting.sync.plugin?.id === selectedId
    );
  };

  return (
    <>
      <div inert={activation.locked} className={activation.locked ? "opacity-55" : undefined}>
        <SettingsTabs
          label={syncTranslator.t("tabs.label")}
          value={tab}
          onChange={next => {
            if (!activation.locked) setTab(next);
          }}
          items={[
            { key: "overview", label: syncTranslator.t("tabs.cloud") },
            { key: "database", label: syncTranslator.t("tabs.local") },
          ]}
        />
      </div>

      {tab === "overview" ? (
        <>
          {activationJustSucceeded && (
            <div className="bg-ok-soft text-ink-1 text-tau-meta mb-5 flex flex-wrap items-center justify-between gap-2 rounded-[12px] px-4 py-2.5">
              <div role="status" className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="text-ok font-semibold">{activationStrings.t("success")}</span>
                <span className="text-ink-2">{activationStrings.t("ready")}</span>
              </div>
              <Button size="sm" variant="ghost" onClick={activation.dismiss}>
                {t("shell.close")}
              </Button>
            </div>
          )}

          {isActivatingInline ? (
            <ActivationPanel
              inline
              onOverwrite={requestOverwrite}
              retryDisabled={!canEnable || activation.checking || controlPending.has(controlOwner)}
              activation={activation}
              library={controlScope.databaseName ?? database.active ?? ""}
              provider={providerTitle}
              {...describeActivationProgress(
                automatic.data?.runtime.progress,
                stage => syncTranslator.t(`progress.${stage}`),
                amount => syncTranslator.t("progress.parts", { amount })
              )}
              onBack={() => {
                activation.dismiss();
                useSettingsStore.getState().closeSettings();
              }}
            />
          ) : !activeControl || !automatic.data ? (
            <SettingsGroup>
              <SettingRow
                title={syncTranslator.t(
                  activeControl && automatic.isError ? "status.error" : "automatic.reading"
                )}
              >
                {activeControl && automatic.isError && (
                  <Button disabled={automatic.isFetching} onClick={() => void automatic.refetch()}>
                    {syncTranslator.t("action.retry")}
                  </Button>
                )}
              </SettingRow>
            </SettingsGroup>
          ) : !isConfigured && !hasRegistration ? (
            <SettingsGroup bare>
              <Panel pad="none" className="flex items-start gap-3 rounded-[14px] px-4 py-4">
                <span className="bg-warn-soft text-warn grid size-9 shrink-0 place-items-center rounded-[10px]">
                  <CloudOff size={17} strokeWidth={1.85} aria-hidden="true" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-tau-body-lg text-ink-1 font-semibold">
                      {syncTranslator.t("unconfigured.title")}
                    </span>
                    <StatusChip tone="warn">{syncTranslator.t("status.unconfigured")}</StatusChip>
                  </div>
                  <p className="text-tau-meta text-ink-2 mt-0.5">
                    {syncTranslator.t("unconfigured.description")}
                  </p>
                </div>
              </Panel>
            </SettingsGroup>
          ) : (
            <>
              <SyncModeSelector
                mode={effectiveMode}
                registered={hasRegistration}
                providerLabel={isConfigured ? providerTitle : undefined}
                realtimeCapable={isConfigured && realtimeCapable}
                onChange={mode =>
                  mode === "overwrite" && registration
                    ? setExitIntent(registration.intentId)
                    : setSelectedMode(mode)
                }
              />

              <LargeFileProtection
                model={resourceSync}
                incremental={effectiveMode === "incremental"}
                busy={manualSync.isPending || controlPending.has(controlOwner)}
                files={pendingUploads}
                onReview={() =>
                  setLargePrompt({
                    mode: "incremental",
                    owner: controlOwner,
                    files: pendingUploads,
                    normalCount: 0,
                  })
                }
              />

              {effectiveMode === "incremental" ? (
                <>
                  <AutomaticSyncSection
                    deviceName={deviceName}
                    key={JSON.stringify([controlOwner, selectedId])}
                    status={activeControl ? automatic.data : undefined}
                    schedule={schedule}
                    scheduleBusy={
                      scheduleQuery.isFetching ||
                      (configureSchedule.isPending &&
                        isCurrentScope(configureSchedule.variables.scope))
                    }
                    syncingNow={manualSync.isPending && isCurrentScope(manualSync.variables.scope)}
                    providerTitle={isConfigured ? providerTitle : undefined}
                    loading={!activeControl || automatic.isLoading}
                    busy={activation.checking || controlPending.has(controlOwner)}
                    removingActor={
                      currentControl && control.isPending
                        ? control.variables.request.retireActor
                        : undefined
                    }
                    ready={canEnable}
                    error={
                      (currentControl && control.error) ||
                      automatic.error ||
                      scheduleQuery.error ||
                      undefined
                    }
                    onRead={() => {
                      void automatic.refetch();
                      void scheduleQuery.refetch();
                    }}
                    onSyncNow={
                      activeControl
                        ? async () => {
                            await manualSync
                              .mutateAsync({ scope: controlScope, key: controlKey })
                              .catch(() => undefined);
                          }
                        : undefined
                    }
                    onConfigure={
                      activeControl && schedule
                        ? async patch => {
                            await configureSchedule
                              .mutateAsync({
                                config: { ...schedule, ...patch },
                                scope: controlScope,
                                key: scheduleKey,
                                controlKey,
                              })
                              .catch(() => undefined);
                          }
                        : undefined
                    }
                    onDiagnostics={
                      activeControl ? () => readReplicaDiagnostics(controlScope) : undefined
                    }
                    onDescribePairing={activeControl ? () => describeReplicaLibrary() : undefined}
                    onSet={setAutomatic}
                    onRetire={actor => setAutomatic(true, undefined, actor)}
                    onRejoin={rejoinPairing => changeAutomatic(true, undefined, { rejoinPairing })}
                    onCollection={request => setAutomatic(true, undefined, undefined, request)}
                  />
                  {!automatic.data.registration?.enabled && (
                    <PairLibrarySection
                      key={database.active}
                      providerId={selectedId ?? ""}
                      ready={isReady}
                    />
                  )}
                </>
              ) : (
                legacyAllowed && (
                  <>
                    <SettingsGroup bare>
                      <Panel
                        pad="none"
                        className="flex min-w-0 flex-col rounded-[14px] px-4 pt-4 pb-4"
                      >
                        <div className="text-tau-body-lg flex items-center gap-2 font-semibold">
                          <Cloud size={16} strokeWidth={1.75} className="text-ink-2" />
                          <span>{syncTranslator.t("unified.title")}</span>
                          <SyncHelpPopover topic="overwriteNoAuto" />
                          <span className="ml-auto font-normal">{statusChip}</span>
                        </div>
                        <div className="text-tau-meta text-ink-2 mt-0.5 flex flex-wrap items-center justify-between gap-2">
                          <span className="truncate">
                            {database.active}
                            {isConfigured && providerTitle ? ` · ${providerTitle}` : ""}
                            {` · ${syncTranslator.t("unified.subtitle")}`}
                          </span>
                          <button
                            type="button"
                            onClick={() => setSelectedMode("incremental")}
                            className="text-accent-text text-tau-sm shrink-0 cursor-pointer font-medium hover:underline"
                          >
                            {syncTranslator.t("mode.switchIncremental")}
                          </button>
                        </div>

                        {resourceError && (
                          <div role="alert" className="text-tau-meta text-danger mt-2">
                            {resourceError}
                          </div>
                        )}
                        {remoteKnown && remoteVersion === 0 && !isDbSyncing && (
                          <p className="text-tau-meta text-ink-2 mt-2">
                            {syncTranslator.t("remote.missingHint", { name: database.active })}
                          </p>
                        )}
                        <SyncStats
                          items={[
                            {
                              id: "local",
                              label: syncTranslator.t("version.local"),
                              value: localVersion,
                            },
                            {
                              id: "remote",
                              label: syncTranslator.t("version.remote"),
                              value: remoteKnown ? remoteVersion : "—",
                              valueClassName: hasUpdate
                                ? "text-accent-text"
                                : !remoteKnown && "text-ink-3",
                            },
                            {
                              id: "resources",
                              label: syncTranslator.t("resource.title"),
                              value: isConfigured ? resourceSummaryText : "—",
                              valueClassName:
                                resourceSync.counts.error > 0
                                  ? "text-danger"
                                  : resourceSync.largePending.length > 0
                                    ? "text-warn"
                                    : !isConfigured && "text-ink-3",
                            },
                          ]}
                        />

                        {isDbSyncing && (
                          <ProgressStatus
                            className="mt-4"
                            value={syncPercent}
                            label={
                              syncStatus
                                ? formatDatabaseSyncStatus(syncStatus, locale)
                                : syncTranslator.t("unified.phaseDb")
                            }
                          />
                        )}

                        {!isDbSyncing && resourceSync.isSyncing && (
                          <div className="mt-4 space-y-2">
                            <ProgressStatus
                              value={
                                resourceSync.progress.status === "syncing"
                                  ? resourceProgressValue
                                  : 0
                              }
                              label={
                                resourceSync.progress.status === "syncing" &&
                                resourceSync.progress.totalFiles > 0
                                  ? syncTranslator.t("unified.phaseResource", {
                                      processed: resourceSync.progress.processedFiles,
                                      total: resourceSync.progress.totalFiles,
                                    })
                                  : syncTranslator.t("unified.phaseResourceScanning")
                              }
                            />
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-tau-meta text-ink-3 truncate">
                                {resourceSync.progress.currentFile ?? ""}
                              </span>
                              <Button
                                variant="secondary"
                                size="sm"
                                icon={Square}
                                disabled={resourceSync.stopping}
                                onClick={() => void resourceSync.handleCancel()}
                              >
                                {resourceSync.stopping
                                  ? syncTranslator.t("action.stopping")
                                  : syncTranslator.t("unified.stopResource")}
                              </Button>
                            </div>
                          </div>
                        )}

                        {isConfigured &&
                          !isAnySyncing &&
                          resourceSync.largePending.length > 0 &&
                          resourceSync.thresholdMB > 0 && (
                            <div className="bg-warn-soft mt-4 flex flex-wrap items-center justify-between gap-2.5 rounded-xl px-3.5 py-2.5">
                              <div className="min-w-0 flex-1">
                                <div className="text-tau-meta text-ink-1 font-medium">
                                  {syncTranslator.t("large.bannerTitle", {
                                    amount: resourceSync.largePending.length,
                                    threshold: resourceSync.thresholdMB,
                                    size: formatSyncFileSize(
                                      largeTotalBytes,
                                      syncDisplayContext().locale
                                    ),
                                  })}
                                </div>
                                <div className="text-tau-meta text-ink-2">
                                  {syncTranslator.t("large.bannerDescription")}
                                </div>
                              </div>
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={!isReady}
                                onClick={() =>
                                  setLargePrompt({
                                    mode: "review",
                                    files: resourceSync.largePending,
                                    normalCount: Math.max(
                                      0,
                                      resourceSync.counts.pending - resourceSync.largePending.length
                                    ),
                                  })
                                }
                              >
                                {syncTranslator.t("large.bannerAction")}
                              </Button>
                            </div>
                          )}

                        <SyncActions>
                          {!isConfigured ? (
                            <span className="text-tau-meta text-ink-2">
                              {syncTranslator.t("service.chooseHint")}
                            </span>
                          ) : hasUpdate ? (
                            <>
                              <Button
                                variant="primary"
                                size="sm"
                                icon={Download}
                                loading={syncDirection === "download"}
                                loadingText={syncTranslator.t("progress.downloadPercent", {
                                  percent: Math.floor(syncPercent),
                                })}
                                disabled={isAnySyncing || !isReady}
                                onClick={() => setDownloadConfirmOpen(true)}
                              >
                                {syncTranslator.t("action.pull")}
                              </Button>
                              <Button
                                variant="secondary"
                                size="sm"
                                icon={CloudUpload}
                                loading={syncDirection === "upload"}
                                loadingText={syncTranslator.t("progress.uploadPercent", {
                                  percent: Math.floor(syncPercent),
                                })}
                                disabled={isAnySyncing || !isReady}
                                onClick={() => setForceSyncConfirmOpen(true)}
                              >
                                {syncTranslator.t("action.forceUpload")}
                              </Button>
                            </>
                          ) : (
                            <>
                              <Button
                                variant="primary"
                                size="sm"
                                icon={CloudUpload}
                                loading={isAnySyncing}
                                loadingText={
                                  isDbSyncing
                                    ? syncTranslator.t("progress.syncPercent", {
                                        percent: Math.floor(syncPercent),
                                      })
                                    : syncTranslator.t("action.syncing")
                                }
                                disabled={!isReady || isAnySyncing}
                                onClick={onSyncClick}
                              >
                                {syncTranslator.t("action.uploadCloud")}
                              </Button>
                              {canPull && (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  icon={Download}
                                  disabled={!isReady || isAnySyncing}
                                  onClick={() => setDownloadConfirmOpen(true)}
                                >
                                  {syncTranslator.t("action.pull")}
                                </Button>
                              )}
                              <Button
                                variant="secondary"
                                size="sm"
                                icon={RefreshCw}
                                loading={isChecking || resourceSync.refreshing}
                                loadingText={syncTranslator.t("action.checking")}
                                disabled={!isReady || isAnySyncing}
                                onClick={() => void onCheckUpdate()}
                              >
                                {syncTranslator.t("action.check")}
                              </Button>
                            </>
                          )}
                        </SyncActions>
                      </Panel>
                    </SettingsGroup>

                    <SyncRulesAndFiles
                      ready={isReady}
                      configured={isConfigured}
                      model={resourceSync}
                      filter={fileFilter}
                      onFilterChange={setFileFilter}
                    />
                  </>
                )
              )}
            </>
          )}

          <div inert={activation.locked} className={activation.locked ? "opacity-55" : undefined}>
            <SettingsGroup
              title={syncTranslator.t("service.title")}
              description={syncTranslator.t("service.description")}
            >
              <ProviderChoiceList
                sections={pluginSections}
                configurations={sync.plugin?.configurations}
                current={sync.plugin?.id ?? ""}
                from="sync"
                disabled={
                  isAnySyncing ||
                  resourceSync.refreshing ||
                  !activeControl ||
                  !automatic.isSuccess ||
                  controlPending.has(controlOwner) ||
                  activation.locked ||
                  switcher.busy
                }
                probing={switcher.probing}
                addLabel={syncTranslator.t("service.add")}
                onSelect={(pluginId, title) => {
                  if (!registration) void switcher.request(pluginId, title, canSwitchProvider);
                  else if (registration.providerId === pluginId) selectSyncProvider(pluginId);
                  else toast.error(syncTranslator.t("automatic.providerFixed"));
                }}
              />
            </SettingsGroup>
            {deviceName && !(effectiveMode === "incremental" && hasRegistration) && (
              <SettingsGroup>
                <SettingRow
                  title={syncTranslator.t("deviceName.label")}
                  description={syncTranslator.t("deviceName.hint")}
                >
                  <DeviceNameEditor name={deviceName} />
                </SettingRow>
              </SettingsGroup>
            )}
          </div>
          {switcher.dialog}
        </>
      ) : (
        <LocalDatabasePanel />
      )}

      <Dialog
        open={Boolean(activation.attempt?.confirming)}
        title={activationStrings.t("confirm")}
        onOpenChange={open => {
          if (!open) activation.stay();
        }}
      >
        <DialogBody>
          <ActivationConfirmation activation={activation} />
        </DialogBody>
      </Dialog>

      <LargeFileConfirmDialog
        key={`${controlOwner}:${largePrompt?.mode}`}
        incremental={largePrompt?.mode === "incremental"}
        open={
          largePrompt !== null &&
          (largePrompt.mode !== "incremental" ||
            (largePrompt.owner === controlOwner && effectiveMode === "incremental"))
        }
        thresholdMB={resourceSync.thresholdMB}
        files={largePrompt?.files ?? []}
        normalCount={largePrompt?.normalCount ?? 0}
        onCancel={() => setLargePrompt(null)}
        onConfirm={decision => void handleLargeDecision(decision)}
      />

      <ConfirmDialog
        open={Boolean(exitIntent && exitIntent === registration?.intentId)}
        onOpenChange={open => {
          if (!open) setExitIntent(undefined);
        }}
        context={database.active}
        title={activationStrings.t("overwriteTitle")}
        description={activationStrings.t("overwriteImpact")}
        confirmText={activationStrings.t("overwriteConfirm")}
        confirmDisabled={isAnySyncing || controlPending.has(controlOwner)}
        onConfirm={() => {
          if (!exitIntent || exitIntent !== registration?.intentId) return;
          setExitIntent(undefined);
          void changeAutomatic("overwrite")
            .then(result => {
              if (result && !result.registration && isCurrentScope(controlScope))
                setSelectedMode("overwrite");
            })
            .catch(() => undefined);
        }}
      />
      <ConfirmDialog
        open={downloadConfirmOpen}
        onOpenChange={setDownloadConfirmOpen}
        title={syncTranslator.t("action.pull")}
        size="lg"
        context={database.active}
        description={
          syncDirection === "download" ? (
            <ProgressStatus
              value={syncPercent}
              label={syncStatus ? formatDatabaseSyncStatus(syncStatus, locale) : ""}
            />
          ) : (
            syncTranslator.t("download.description", {
              version: remoteVersion,
              local: localVersion,
            })
          )
        }
        impact={syncTranslator.t("download.backup")}
        confirmText={syncTranslator.t("action.download")}
        confirmDisabled={isAnySyncing || !isReady || !legacyAllowed}
        loadingText={syncTranslator.t("progress.downloadPercent", {
          percent: Math.floor(syncPercent),
        })}
        onConfirm={onDownload}
      />
      <ConfirmDialog
        open={forceSyncConfirmOpen}
        onOpenChange={setForceSyncConfirmOpen}
        title={syncTranslator.t("action.forceSync")}
        context={database.active}
        danger
        description={syncTranslator.t("overwrite.forceDescription", {
          local: localVersion,
          remote: remoteVersion,
        })}
        impact={syncTranslator.t("overwrite.remoteLoss")}
        confirmText={syncTranslator.t("action.forceSync")}
        confirmDisabled={isAnySyncing || !isReady || !legacyAllowed}
        onConfirm={() => void startUploadWithLargeCheck()}
      />
    </>
  );
}
