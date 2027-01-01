import { StartupLoading } from "./StartupLoading";
import { shellT } from "./shell.binding";
import { cardsTranslator } from "../features/cards/i18n";
import { MobilePluginProvider } from "./plugins/PluginProvider";
// AppShell：全局数据编排 + Provider 组装。导航/页面/浮层全部交给 router。

import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useMemoizedFn } from "ahooks";
import { DndProvider } from "react-dnd";
import { HTML5Backend } from "react-dnd-html5-backend";
import {
  RemoteVideoDepsProvider,
  EditDatabaseDepsProvider,
  UseRemoteVideoDeps,
  UseEditDatabaseDeps,
} from "@tau/shared";

import { useBootstrap } from "../hooks/useBootstrap";
import { useCardsQuery } from "../hooks/useCardsQuery";
import {
  emitDatabaseChange,
  useDatabaseChangeEffect,
  type DatabaseChangeEvent,
} from "../hooks/useDatabaseChangeEffect";
import { useResourceSync } from "../hooks/useResourceSync";
import { useSyncSettings } from "../hooks/useSyncSettings";
import { mapErrorToMessage, parseInvokeError } from "../services/errors";
import * as tauri from "../services/tauri";
import { initThemeRuntime } from "@tau/themes/react";
import { normalizeEditorContent } from "../features/cards/editorContentUtils";
import { subscribeContentUpdateAll } from "../features/cards/contentSyncBus";
import { setupEntityRefsRebuild } from "../features/context/refIndex";
import { normalizeReadingFontId } from "../features/settings/readingFont/fonts";
import { useReadingFontRuntime } from "../features/settings/readingFont/runtime";
import type { CardsOverviewResponse } from "../types";
import { useTodoStore } from "../features/todo/store/useTodoStore";
import { useDiaryStore } from "../features/diary/store/useDiaryStore";
import { invalidateCalendarQueries } from "../features/calendar/queries";
import { ToastViewport } from "../components/ToastViewport";
import { EditorConfirmHost, EditorPromptHost } from "../services/editorNotifier";
import { KeyboardViewportProvider } from "../components/KeyboardViewportProvider";
import { AppDock } from "../components/AppDock";
import { AppRail } from "../components/AppRail";
import { setBookRefFallbackNavigator } from "../features/ebooks/editor/bookReference";
import { ChatActivityBar } from "../components/ChatActivityBar";
import { MOBILE_AI_ENABLED } from "../config/aiFeature";
import { useWindowClass } from "../router/windowClass";
import { toast } from "../components/toast";
import {
  OverlayHost,
  PageHost,
  PageQueryProvider,
  getQueryClient,
  RouterDevTools,
  RouterProvider,
  useNavigator,
} from "../router";
import { AppContext, type AppContextValue } from "./AppContext";
import { FirstDatabaseGate } from "./FirstDatabaseGate";
import { HomeScreen } from "./HomeScreen";
import { StartupCodeFailure } from "./StartupFailure";
import { databaseDisplayName } from "../services/database-name";
import { clearLastSyncTime, writeLastSyncTime } from "../features/settings/sync/syncState";
import { IncomingFileHost } from "../features/markdownImport/IncomingFileHost";
import { IncomingShareHost } from "../features/shareIntake/IncomingShareHost";
import { QuickActionHost } from "../features/quickActions/QuickActionHost";
import { WidgetSnapshotSyncHost } from "../features/quickActions/WidgetSnapshotSyncHost";
import { setActiveDatabase } from "../services/database-runtime";
import { ReminderHost } from "../features/reminders/ReminderHost";
import { AppUpdateCheckHost } from "../features/settings/about/appUpdate";
import { FeedbackInboxHost } from "../features/settings/feedback/FeedbackInboxHost";
import { SyncLaunchProbeHost } from "../features/settings/sync/SyncLaunchProbeHost";
import { UpgradePromptSheet } from "../features/upgradePrompt/UpgradePromptSheet";
import { SpaceOptimizationActivityBar } from "../features/settings/space-optimization/SpaceOptimizationActivityBar";
import { SpaceOptimizationSheet } from "../features/settings/space-optimization/SpaceOptimizationSheet";
import { CollaborationBackground } from "../features/collaboration/CollaborationBackground";
import { LocalDatabaseBackground } from "./LocalDatabaseBackground";
import "../pages";

const remoteVideoDeps: UseRemoteVideoDeps = {
  cacheVideo: async ({ url }) => ({
    localUrl: url,
    fileSize: 0,
    cached: true,
  }),
  getCacheStatus: async () => null,
  showError: message => {
    console.warn("[mobile-remote-video]", message);
  },
  isRemoteUrl: () => false,
};

const unsupportedDatabaseWrite = async (): Promise<never> => {
  throw new Error("当前移动端尚未接入数据表编辑，请在桌面端打开原资料库");
};
const editDatabaseDeps: UseEditDatabaseDeps = {
  getDataTableDetail: async () => ({ table: null, views: [] }),
  updateDataTable: unsupportedDatabaseWrite,
  updateDataTableView: unsupportedDatabaseWrite,
  createDataTableView: unsupportedDatabaseWrite,
  deleteDataTableView: unsupportedDatabaseWrite,
  setActiveDataTableView: unsupportedDatabaseWrite,
  reorderDataTableViews: unsupportedDatabaseWrite,
};

async function withTimeout<T>(
  task: Promise<T>,
  timeoutMs: number,
  timeoutCode: string,
  timeoutMessage: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      task,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${timeoutCode}:${timeoutMessage}`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

const LibraryRecovery = lazy(() =>
  import("./LibraryRecovery").then(({ LibraryRecovery }) => ({ default: LibraryRecovery }))
);

type StartupState =
  | { phase: "starting" }
  | { phase: "needs-database" }
  | { phase: "recovery"; detail: string }
  | { phase: "failed"; code: string; detail: string }
  | { phase: "ready" };

export default function AppShell() {
  // AppShellInner 顶层即消费 useCardsQuery（useQueryClient），QueryClient 必须先于它挂载
  return (
    <PageQueryProvider>
      <AppShellInner />
    </PageQueryProvider>
  );
}

function AppShellInner() {
  const bootstrap = useBootstrap();
  const windowClass = useWindowClass();
  const databaseName = bootstrap.databases?.activeDatabase ?? "";
  setActiveDatabase(databaseName);
  const [startupState, setStartupState] = useState<StartupState>({ phase: "starting" });
  const ready = startupState.phase === "ready";
  const cards = useCardsQuery(ready ? databaseName : "");
  const syncSettings = useSyncSettings();
  const resourceSync = useResourceSync();
  const initialized = useRef(false);
  const changingDatabase = useRef(false);

  const presentError = useMemoizedFn(
    (error: unknown, fallback: string, type: "error" | "info" | "success" = "error") => {
      const parsed = parseInvokeError(error);
      if (type === "error") console.error(`[app] ${parsed.code ?? fallback}`, error);
      toast({
        type,
        text: mapErrorToMessage(parsed.code, parsed.message || fallback),
      });
    }
  );

  const refreshVersionsSafe = useMemoizedFn(async () => {
    try {
      await bootstrap.refreshVersions();
    } catch (error) {
      presentError(error, shellT("sync.notConfigured"), "info");
    }
  });

  const refreshCardsSafe = useMemoizedFn(
    async (overrides?: { page?: number; pageSize?: number; query?: string }) => {
      try {
        return await cards.refreshCards(overrides);
      } catch (error) {
        presentError(error, shellT("cards.readFailed"));
        return cards.cards ?? EMPTY_CARDS_FALLBACK;
      }
    }
  );

  const refreshAfterDatabaseChange = useMemoizedFn(async (event: DatabaseChangeEvent) => {
    const targetDatabaseName =
      event.databaseName ||
      syncSettings.safeSetting?.database?.active ||
      bootstrap.databases?.activeDatabase ||
      null;
    // 下载结果已包含复核后的版本；替换期间插件会话正在重建，不再发起远端检查。
    const downloadedVersions =
      event.reason === "syncDownload" &&
      event.localVersion !== undefined &&
      event.remoteVersion !== undefined
        ? {
            databaseName: event.databaseName,
            localVersion: event.localVersion,
            remoteVersion: event.remoteVersion,
          }
        : null;
    if (event.reason === "switch") {
      bootstrap.selectDatabase(event.databaseName);
      getQueryClient().removeQueries();
    }
    if (downloadedVersions) bootstrap.setVersions(downloadedVersions);
    const taskResults = await Promise.allSettled([
      syncSettings.loadSetting(),
      bootstrap.refreshDatabases(),
      event.reason === "switch" ? Promise.resolve() : refreshCardsSafe({ page: 1 }),
      useTodoStore.getState().reloadAfterDatabaseChange(targetDatabaseName),
      useDiaryStore.getState().reloadAfterDatabaseChange(targetDatabaseName),
      invalidateCalendarQueries(),
    ]);
    const fallbackMessages = [
      shellT("refresh.settings"),
      shellT("refresh.databases"),
      shellT("refresh.cards"),
      shellT("refresh.tasks"),
      shellT("refresh.diary"),
      shellT("refresh.calendar"),
    ] as const;
    taskResults.forEach((result, index) => {
      if (result.status === "rejected") {
        presentError(result.reason, fallbackMessages[index] ?? shellT("refresh.failed"));
      }
    });
  });

  useDatabaseChangeEffect(
    async event => {
      await refreshAfterDatabaseChange(event);
    },
    [refreshAfterDatabaseChange]
  );

  // 复制升级失败时不挂载写入服务，用户可以转到其他资料库。
  const startup = useMemoizedFn(async () => {
    setStartupState({ phase: "starting" });
    try {
      const boot = await bootstrap.initialize();
      if (boot.needsDatabase) {
        setStartupState({ phase: "needs-database" });
        return false;
      }
      await syncSettings.loadSetting();
    } catch (error) {
      const parsed = parseInvokeError(error);
      console.error(`[app] 启动失败 ${parsed.code}`, error);
      if (error instanceof tauri.LibraryUpgradeFailure) {
        setStartupState({ phase: "recovery", detail: error.message });
        return false;
      }
      setStartupState({
        phase: "failed",
        code: parsed.code,
        detail: String(error ?? "").replace(/^Error:\s*/, ""),
      });
      return false;
    }
    setStartupState({ phase: "ready" });
    return true;
  });

  useEffect(() => {
    if (initialized.current) return;
    initialized.current = true;
    void startup();
  }, [startup]);

  // 中等与宽档换左导航条：根节点标记档位，Dock 覆盖高度等布局变量随之切换
  useEffect(() => {
    document.documentElement.dataset.windowClass = windowClass;
  }, [windowClass]);

  useEffect(() => {
    document.body.classList.add("mobile-app-shell");
    return () => {
      document.body.classList.remove("mobile-app-shell");
    };
  }, []);

  // 主题运行时：首帧脚本已预置 data-theme/data-mode，这里接管偏好读写与系统明暗监听
  useEffect(() => initThemeRuntime(), []);

  // 正文字体：所选字体已下载时注册 FontFace 并切换正文 font-family
  useReadingFontRuntime(
    normalizeReadingFontId(syncSettings.safeSetting?.appearance?.readingFont),
    ready
  );

  // entity_refs 引用索引对账：启动一次 + 监听主进程 reconcile 就绪事件（保存、同步下载、切库）
  useEffect(
    () => (ready && databaseName ? setupEntityRefsRebuild() : undefined),
    [ready, databaseName]
  );

  const { patchCardsByContent } = cards;
  // 内容编辑广播：更新卡片列表缓存
  useEffect(() => {
    return subscribeContentUpdateAll(payload => {
      const normalizedContent = normalizeEditorContent(payload.content);
      const updateTime =
        typeof payload.updateTime === "number" &&
        Number.isFinite(payload.updateTime) &&
        payload.updateTime > 0
          ? payload.updateTime
          : Date.now();
      patchCardsByContent({
        contentId: payload.contentId,
        content: normalizedContent,
        updateTime,
      });
    });
  }, [patchCardsByContent]);

  const handleCreateFirstDatabase = useMemoizedFn(async (name: string) => {
    const created = await tauri.createDatabase(name, item => {
      flushSync(() => bootstrap.selectDatabase(item.name));
    });
    if (!(await startup())) return;
    toast.success(shellT("database.created", { name: databaseDisplayName(created.name || name) }));
  });

  const handleCreateDatabase = useMemoizedFn(async (name: string) => {
    if (changingDatabase.current || syncSettings.isSyncing || resourceSync.isResourceSyncing)
      throw new Error("SYNC_BUSY");
    changingDatabase.current = true;
    try {
      const created = await tauri.createDatabase(name, item => {
        flushSync(() => bootstrap.selectDatabase(item.name));
      });
      const createdName = created.name || name;
      await emitDatabaseChange({
        reason: "switch",
        databaseName: createdName,
        timestamp: Date.now(),
      });
      toast.success(
        shellT("database.createdAndSwitched", { name: databaseDisplayName(createdName) })
      );
    } finally {
      changingDatabase.current = false;
    }
  });

  const handleDeleteDatabase = useMemoizedFn(async (name: string, targetId: string) => {
    if (changingDatabase.current || syncSettings.isSyncing || resourceSync.isResourceSyncing)
      throw new Error("SYNC_BUSY");
    changingDatabase.current = true;
    try {
      const result = await tauri.deleteDatabase(name, targetId);
      bootstrap.adoptDatabaseList(result);
      clearLastSyncTime(result.deletedDatabase || name);
      return result;
    } finally {
      changingDatabase.current = false;
    }
  });

  const handleRecoverDatabase = useMemoizedFn(async (database: string, detail: string) => {
    if (
      database !== databaseName ||
      !detail.includes("REPLICA_UNTRACKED_WRITE:") ||
      changingDatabase.current ||
      syncSettings.isSyncing ||
      resourceSync.isResourceSyncing
    )
      return;
    changingDatabase.current = true;
    try {
      const { replaceLocalLibrary } = await import("../services/database-runtime");
      await replaceLocalLibrary(database, async () => undefined);
      flushSync(() => setStartupState({ phase: "recovery", detail }));
    } catch (error) {
      presentError(error, shellT("database.switchFailed"));
    } finally {
      changingDatabase.current = false;
    }
  });

  const handleSwitchDatabase = useMemoizedFn(
    async (name: string, options?: { report?: boolean }) => {
      if (bootstrap.databases?.activeDatabase === name) return;
      if (changingDatabase.current || syncSettings.isSyncing || resourceSync.isResourceSyncing) {
        if (options?.report === false) throw new Error("SYNC_BUSY");
        return;
      }
      changingDatabase.current = true;
      let preparingUpgrade = false;
      try {
        const result = await tauri.setActiveDatabase(name, result => {
          preparingUpgrade = result.replicaUpgradeRequired === true;
          flushSync(() => bootstrap.adoptDatabase(result));
        });
        preparingUpgrade = false;
        const databaseName = result.activeDatabase || name;
        await emitDatabaseChange({
          reason: "switch",
          databaseName,
          timestamp: Date.now(),
        });
        if (options?.report !== false)
          toast.success(shellT("database.switched", { name: databaseDisplayName(databaseName) }));
      } catch (error) {
        if (preparingUpgrade) {
          setStartupState({
            phase: "recovery",
            detail: String(error ?? "").replace(/^Error:\s*/, ""),
          });
        }
        if (options?.report === false) throw error;
        presentError(error, shellT("database.switchFailed"));
      } finally {
        changingDatabase.current = false;
      }
    }
  );

  const handleSaveSetting = useMemoizedFn(async () => {
    try {
      await syncSettings.persistSetting();
      await bootstrap.refreshDatabases();
      await refreshVersionsSafe();
      try {
        await resourceSync.refreshResourceStatus();
      } catch {
        // ignore
      }
      toast.success(shellT("settings.saved"));
    } catch (error) {
      presentError(error, shellT("settings.saveFailed"));
    }
  });

  const handleCheckVersions = useMemoizedFn(() => {
    return withTimeout(
      bootstrap.refreshVersions(),
      35000,
      "SYNC_CHECK_FAILED",
      "同步状态刷新超时，请检查网络、Endpoint 或 URL 风格"
    );
  });

  const handleSyncUpload = useMemoizedFn(async () => {
    const result = await syncSettings.runSyncAction("syncUploadDatabase");
    writeLastSyncTime(result.databaseName, Date.now());
    await syncSettings.loadSetting();
    await bootstrap.refreshDatabases();
    await refreshCardsSafe({ page: 1 });
    await refreshVersionsSafe();
    return result;
  });

  const handleSyncDownload = useMemoizedFn(async () => {
    const result = await syncSettings.runSyncAction("syncDownloadDatabase");
    writeLastSyncTime(result.databaseName, Date.now());
    await emitDatabaseChange({
      reason: "syncDownload",
      databaseName: result.databaseName,
      localVersion: result.localVersion,
      remoteVersion: result.remoteVersion,
      timestamp: Date.now(),
    });
    return result;
  });

  const handleResourceSyncRefresh = useMemoizedFn(async () => {
    await resourceSync.refreshResourceStatus();
  });

  const handleResourceSyncStart = resourceSync.startResourceSync;

  const handleResourceSyncRetryFailed = useMemoizedFn(async () => {
    const result = await resourceSync.retryFailedResourceSync();
    if (!result.ok) {
      throw new Error(`${result.code ?? "RESOURCE_SYNC_FAILED"}:${result.message}`);
    }
    return result;
  });

  const handleResourceSyncCancel = useMemoizedFn(async () => {
    const result = await resourceSync.cancelResourceSync();
    if (!result.ok) {
      throw new Error(`${result.code ?? "RESOURCE_SYNC_FAILED"}:${result.message}`);
    }
    return result;
  });

  const handleDeleteCard = useMemoizedFn(async (cardId: number) => {
    try {
      const changed = await tauri.deleteCard(cardId);
      if (changed <= 0) {
        throw new Error("CARD_NOT_FOUND: card does not exist");
      }
      await refreshCardsSafe({ page: 1 });
      toast.success(cardsTranslator.t("delete.success"));
    } catch (error) {
      presentError(error, cardsTranslator.t("delete.failed"));
      throw error;
    }
  });

  const appContextValue = useMemo<AppContextValue>(
    () => ({
      presentError,
      bootstrap,
      syncSettings,
      resourceSync,
      cards,
      refreshCardsSafe,
      handleDeleteCard,
      handleCreateDatabase,
      handleDeleteDatabase,
      handleSwitchDatabase,
      handleRecoverDatabase,
      handleSaveSetting,
      handleCheckVersions,
      handleSyncUpload,
      handleSyncDownload,
      handleResourceSyncRefresh,
      handleResourceSyncStart,
      handleResourceSyncRetryFailed,
      handleResourceSyncCancel,
    }),
    // context 值随 hook 数据更新即可，页面订阅自己的字段
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      bootstrap,
      syncSettings,
      resourceSync,
      cards,
      presentError,
      refreshCardsSafe,
      handleDeleteCard,
      handleCreateDatabase,
      handleDeleteDatabase,
      handleSwitchDatabase,
      handleRecoverDatabase,
      handleSaveSetting,
      handleCheckVersions,
      handleSyncUpload,
      handleSyncDownload,
      handleResourceSyncRefresh,
      handleResourceSyncStart,
      handleResourceSyncRetryFailed,
      handleResourceSyncCancel,
    ]
  );

  if (startupState.phase === "starting") return <StartupLoading />;

  if (startupState.phase === "needs-database") {
    return (
      <KeyboardViewportProvider>
        <FirstDatabaseGate
          onCreate={handleCreateFirstDatabase}
          recovered={bootstrap.bootstrap?.databases ?? []}
          onRecover={async name => {
            await tauri.setActiveDatabase(name, result => {
              flushSync(() => bootstrap.adoptDatabase(result));
            });
            await startup();
          }}
        />
        <ToastViewport />
      </KeyboardViewportProvider>
    );
  }

  if (startupState.phase === "recovery") {
    return (
      <KeyboardViewportProvider>
        <Suspense fallback={<StartupLoading />}>
          <LibraryRecovery
            detail={startupState.detail}
            onLoadSettings={syncSettings.loadSetting}
            onRecovered={async (name, paired) => {
              getQueryClient().removeQueries();
              tauri.rememberUpgradeFailure(null);
              if (paired)
                await tauri.setActiveDatabase(name, result =>
                  flushSync(() => bootstrap.adoptDatabase(result))
                );
              else flushSync(() => bootstrap.selectDatabase(name));
              await startup();
            }}
            onRetry={() => {
              getQueryClient().removeQueries();
              tauri.rememberUpgradeFailure(null);
              void startup();
            }}
            onOpen={async (database, name, timestamp) => {
              await tauri.openRecoveryLibrary(database, name, timestamp, selected =>
                flushSync(() => bootstrap.selectDatabase(selected))
              );
              await startup();
            }}
            onCreate={handleCreateFirstDatabase}
          />
        </Suspense>
        <ToastViewport />
      </KeyboardViewportProvider>
    );
  }
  if (startupState.phase === "failed") {
    return (
      <StartupCodeFailure
        code={startupState.code}
        detail={startupState.detail}
        onRetry={() => void startup()}
      />
    );
  }

  return (
    <KeyboardViewportProvider>
      <RemoteVideoDepsProvider deps={remoteVideoDeps}>
        <EditDatabaseDepsProvider deps={editDatabaseDeps}>
          <DndProvider backend={HTML5Backend}>
            <PageQueryProvider>
              <AppContext.Provider value={appContextValue}>
                <RouterProvider
                  rootKey="home"
                  onRootBackHint={text => toast({ type: "info", text })}
                >
                  <MobilePluginProvider
                    key={bootstrap.databases?.activeDatabase}
                    database={bootstrap.databases?.activeDatabase ?? ""}
                  >
                    <CollaborationBackground />
                    <LocalDatabaseBackground database={databaseName} />
                    <BookRefNavigationBridge />
                    <main className="bg-page min-h-dvh">
                      <PageHost rootContent={<HomeScreen />} />
                      {MOBILE_AI_ENABLED && <ChatActivityBar />}
                      <SpaceOptimizationActivityBar database={databaseName} />
                      {windowClass === "compact" ? <AppDock /> : <AppRail />}
                      <OverlayHost />
                      <EditorConfirmHost />
                      <EditorPromptHost />
                      <ToastViewport />
                      <UpgradePromptSheet />
                      <SpaceOptimizationSheet database={databaseName} />
                      <IncomingFileHost />
                      <WidgetSnapshotSyncHost />
                      <ReminderHost />
                      <FeedbackInboxHost />
                      <AppUpdateCheckHost />
                      <SyncLaunchProbeHost />
                      {import.meta.env.DEV && <RouterDevTools />}
                    </main>
                  </MobilePluginProvider>
                  <QuickActionHost />
                  <IncomingShareHost />
                </RouterProvider>
              </AppContext.Provider>
            </PageQueryProvider>
          </DndProvider>
        </EditDatabaseDepsProvider>
      </RemoteVideoDepsProvider>
    </KeyboardViewportProvider>
  );
}

function BookRefNavigationBridge() {
  const navigator = useNavigator();
  useEffect(() => {
    setBookRefFallbackNavigator(target => {
      navigator.push("ebookDetail", {
        kind: target.kind,
        id: target.id,
        ...(target.annotationId ? { annotationId: target.annotationId } : {}),
        ...(typeof target.chapterIndex === "number" ? { chapter: target.chapterIndex } : {}),
        ...(target.cfi ? { cfi: target.cfi } : {}),
        ...(typeof target.page === "number" ? { page: target.page } : {}),
      });
    });
    return () => setBookRefFallbackNavigator(null);
  }, [navigator]);
  return null;
}

const EMPTY_CARDS_FALLBACK: CardsOverviewResponse = {
  total: 0,
  page: 1,
  pageSize: 20,
  query: "",
  searchMode: "none",
  items: [],
};
