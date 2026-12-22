import { PomodoroPromptHost } from "./pomodoro-prompts";
import { pluginTranslator } from "../../features/plugins/i18n";
import { bundledPlugins } from "@/config/bundledPlugins";
import type { PluginRestartReasons } from "@tau/plugins/host";
import { mobileLocaleSource } from "../../services/i18n";
import { PluginAppActionHost } from "../../features/plugins/PluginAppActionHost";
import { listen } from "@tauri-apps/api/event";
import { PluginPermissionPrompt } from "../../features/plugins/PluginPermissionPrompt";
import type { PluginPermissionBroker } from "@tau/plugins/permission-host";
import { refreshMobileCenterInstallations } from "../../services/pluginCenter";
import {
  useCallback,
  useEffect,
  useState,
  useId,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { PluginEntityPicker } from "../../features/plugins/PluginEntityPicker";
import type { MobileAppAdapter } from "./app";
import { useQueryClient } from "@tanstack/react-query";
import type { PluginEnvironment } from "@tau/plugins";
import {
  createBrowserPluginEnvironment,
  PluginEnvironmentProvider,
} from "@tau/plugins/environment-host";
import { useNavigator } from "../../router";
import {
  MOBILE_PLUGIN_QUERY,
  pluginManagerKey,
  pluginInventoryKey,
  readBlockedMobilePluginIds,
  readMobilePlugins,
  applyPendingMobilePlugins,
  mobilePluginStorage,
} from "../../services/plugins";
import { toast } from "../../components/toast";
import { mobileContentPlugins, mobilePluginElementSupport, mobilePluginState } from "./content";
import { MobilePluginRuntime } from "./runtime";
import { connectMobilePluginTransport } from "./transport";
import { MobilePluginReloadContext, MobilePluginsContext } from "./context";
import { subscribePluginForeground, mobileForeground } from "./foreground";
import { getMobileCenterInstallStore, type CenterInstallTask } from "./center-install";
import { disposeMobileRuntimeStyles } from "../../services/runtimeStyles";
import { installMobileEntityHost } from "../../services/pluginEntities";
import { installMobileImageHost } from "../../services/plugin-images";

const STARTING_KEY = bundledPlugins
  ? "tau-bundled-plugins-starting"
  : "tau-portable-plugins-starting";
const safeMessage = () =>
  bundledPlugins
    ? pluginTranslator.t("bundled.safe")
    : "上次插件启动未结束，本次已跳过插件。可在插件中心停用问题插件后重新加载。";
// 会话就绪前没有插件组件消费环境，占位快照只为让环境 Provider 常驻、切换时不重挂应用子树
const PENDING_ENVIRONMENT: PluginEnvironment = {
  locale: "zh-CN",
  platform: "web",
  input: { coarsePointer: true, finePointer: false },
};
let cleanup: Promise<unknown> = Promise.resolve();
const restartRequired: PluginRestartReasons = new Map();

function MobilePluginAppHost({ app }: { app: MobileAppAdapter }) {
  const request = useSyncExternalStore(app.subscribe, app.getSnapshot);
  return (
    <>
      <PluginEntityPicker request={request} />
      <PomodoroPromptHost />
      {app.actions && <PluginAppActionHost actions={app.actions} />}
    </>
  );
}

/**
 * 插件会话随数据库作用域挂载，children 立即渲染、不等待插件；
 * 启动阶段经 mobilePluginState 广播，消费方（编辑器、插件页、插件中心）各自按需等待。
 */
export function MobilePluginProvider({
  database,
  children,
}: {
  database: string;
  children: ReactNode;
}) {
  const locale = useSyncExternalStore(mobileLocaleSource.subscribe, mobileLocaleSource.getSnapshot);
  const navigator = useNavigator();
  const client = useQueryClient();
  const sessionId = useId();
  const [generation, setGeneration] = useState(0);
  const [permissions, setPermissions] = useState<PluginPermissionBroker | null>(null);
  const [app, setApp] = useState<MobileAppAdapter | null>(null);
  const store = bundledPlugins ? null : getMobileCenterInstallStore(client);
  const [ready, setReady] = useState<{
    runtime: MobilePluginRuntime;
    batch: CenterInstallTask[];
  } | null>(null);
  const session = ready?.runtime ?? null;
  const reload = useCallback(() => setGeneration(value => value + 1), []);

  useEffect(() => {
    let cancelled = false;
    let runtime: MobilePluginRuntime | undefined;
    let disconnect: (() => void) | undefined;
    let disconnectTransport: (() => void) | undefined;
    let disconnectEntities: (() => void) | undefined;
    let disconnectImages: (() => void) | undefined;
    let stopStatusRefresh: (() => void) | undefined;
    const previous = cleanup;
    setReady(null);
    mobilePluginState.set({ database, phase: "starting", message: "" });
    const preparation = (async () => {
      await previous;
      if (cancelled) return;
      const batch = store?.committed() ?? [];
      // 只并行加载宿主代码，插件包仍在待安装项提交后读取并逐一验证。
      const [data, { mobileSharedPluginModules }] = await Promise.all([
        (store ? applyPendingMobilePlugins() : Promise.resolve()).then(() =>
          client.fetchQuery({
            queryKey: [...MOBILE_PLUGIN_QUERY, "startup", database, sessionId, generation],
            queryFn: readMobilePlugins,
            staleTime: 0,
            gcTime: 0,
          })
        ),
        import("./shared-modules"),
        import("@tau/plugins/source-editor-host"),
      ]);
      if (cancelled) return;
      const environment = createBrowserPluginEnvironment(
        data.platform,
        window,
        mobileLocaleSource,
        mobileForeground
      );
      disconnect = environment.connect();
      runtime = new MobilePluginRuntime(
        environment,
        mobilePluginStorage(database),
        database,
        navigator,
        data.appVersion,
        restartRequired
      );
      disconnectTransport = await connectMobilePluginTransport(runtime);
      if (cancelled) {
        disconnectTransport();
        return;
      }
      setPermissions(runtime.permissions ?? null);
      setApp(runtime.app ?? null);
      disconnectEntities = installMobileEntityHost(runtime);
      disconnectImages = installMobileImageHost(runtime);
      const safe = localStorage.getItem(STARTING_KEY) !== null;
      localStorage.setItem(STARTING_KEY, "1");
      const [{ getMobileContentKit }, { mobileCodecComposition }, { assertUniqueEditorCodecs }] =
        await Promise.all([
          import("../../services/editorKit"),
          import("../../services/editorMarkdown"),
          import("@tau/plugins/rendering"),
        ]);
      await runtime.start(
        safe ? [] : data.packages,
        mobileSharedPluginModules,
        registry => {
          getMobileContentKit().extend({ extensions: registry.extensions });
          assertUniqueEditorCodecs([...mobileCodecComposition, ...registry.codecs]);
        },
        () => {
          if (!runtime || cancelled) return;
          mobileContentPlugins.install(runtime.content.list());
          mobilePluginElementSupport.clear();
          runtime.elementSupport.forEach((value, key) =>
            mobilePluginElementSupport.set(key, value)
          );
        },
        { safeMode: safe }
      );
      if (cancelled) return;
      localStorage.removeItem(STARTING_KEY);
      // 用本次启动实际读取的清单交接版本，不能让更早发出的查询覆盖它。
      const managerKey = pluginManagerKey(database);
      await Promise.all(
        [managerKey, pluginInventoryKey].map(queryKey => client.cancelQueries({ queryKey }))
      );
      if (cancelled) return;
      client.setQueryData(managerKey, data);
      client.setQueryData(pluginInventoryKey, data);
      setReady({ runtime, batch });
      mobilePluginState.set(
        safe
          ? { database, phase: "safe", message: safeMessage() }
          : { database, phase: "ready", message: "" }
      );
      const openInstalled = () => navigator.push("plugins", { tab: "installed" });
      if (safe) {
        console.warn("[plugins] 上次启动未结束，本次进入安全模式跳过全部插件");
        toast({
          type: "warning",
          text: safeMessage(),
          duration: 8000,
          action: { label: "管理插件", onClick: openInstalled },
        });
      }
      const failed = data.packages
        .filter(item => runtime?.errors.has(item.id))
        .map(item => `「${item.name ?? item.artifact?.manifest.name ?? item.id}」`);
      if (failed.length) {
        console.warn(`[plugins] 会话就绪，${failed.length} 个插件启动失败：${failed.join("")}`);
        toast({
          type: "warning",
          text: `${failed.join("")}启动失败`,
          action: { label: "查看", onClick: openInstalled },
        });
      } else {
        console.info(`[plugins] 会话就绪，已加载 ${runtime.host.listPlugins().length} 个插件`);
      }
      let checking = false;
      const activeRuntime = runtime;
      // 撤回状态先用本地缓存启动，联网核验放在会话就绪之后，命中撤回再按 blockFromCenter 停用
      const refreshStatus = async () => {
        if (
          !environment.isForeground() ||
          document.visibilityState === "hidden" ||
          checking ||
          cancelled
        )
          return;
        checking = true;
        try {
          const blocked = await refreshMobileCenterInstallations().then(
            result => result.blockedPluginIds,
            () => readBlockedMobilePluginIds()
          );
          if (cancelled || !activeRuntime.isAvailable) return;
          for (const id of blocked) {
            const disposal = activeRuntime.blockFromCenter(id);
            activeRuntime.elementSupport.forEach((value, type) =>
              mobilePluginElementSupport.set(type, value)
            );
            await disposal;
          }
          await client.invalidateQueries({ queryKey: MOBILE_PLUGIN_QUERY });
        } finally {
          checking = false;
        }
      };
      const onVisible = () => {
        void refreshStatus().catch(() => undefined);
      };
      if (store && data.packages.some(item => item.centerSource)) {
        stopStatusRefresh = subscribePluginForeground(onVisible, environment.isForeground);
        onVisible();
      }
      if (import.meta.env.MODE === "plugin-validation") {
        const activeRuntime = runtime;
        window.setTimeout(() => {
          if (!cancelled)
            void import("@validation/host/run").then(module => {
              if (!cancelled) return module.validateMobileHost(activeRuntime, navigator, database);
            });
        }, 1000);
      }
      if (import.meta.env.MODE === "plugin-center-validation") {
        window.setTimeout(() => {
          if (!cancelled)
            void import("@validation/host/center").then(module => {
              if (!cancelled)
                return module.validateMobileCenter(activeRuntime, navigator, database, client);
            });
        }, 1000);
      }
    })()
      .catch(error => {
        if (cancelled) return;
        console.error("[plugins] 插件会话启动失败", error);
        mobilePluginState.set({ database, phase: "failed", message: String(error) });
        void store?.drain();
        toast({
          type: "error",
          text: `插件启动失败：${String(error)}`,
          action: { label: "重试", onClick: reload },
        });
      })
      .finally(() => {
        if (cancelled) localStorage.removeItem(STARTING_KEY);
      });
    return () => {
      cancelled = true;
      setPermissions(null);
      setApp(null);
      disconnectEntities?.();
      disconnectImages?.();
      disposeMobileRuntimeStyles();
      disconnect?.();
      disconnectTransport?.();
      stopStatusRefresh?.();
      const disposal = runtime?.dispose();
      cleanup = Promise.allSettled([previous, preparation, disposal]).then(results => {
        for (const result of results)
          if (result.status === "rejected") console.error("插件会话清理失败", result.reason);
        mobileContentPlugins.install([]);
        mobilePluginElementSupport.clear();
      });
    };
  }, [client, database, navigator, sessionId, generation, reload, store]);

  useEffect(() => {
    let cancelled = false;
    let stop: (() => void) | undefined;
    void listen<string>("plugin-workspace-reset", ({ payload }) => {
      if (!cancelled && payload === database) {
        mobilePluginState.set({ database, phase: "starting", message: "" });
        reload();
      }
    })
      .then(dispose => {
        if (cancelled) dispose();
        else stop = dispose;
      })
      .catch(error => console.warn("插件工作区事件订阅失败", error));
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [database, reload]);

  useEffect(
    () =>
      store?.connect(() => {
        const { phase } = mobilePluginState.get();
        if (phase === "ready") reload();
        return phase === "ready" || phase === "starting";
      }),
    [store, reload]
  );

  // 等新会话已交给页面，再撤下进度，避免按钮短暂读到旧版或空会话。
  useEffect(() => {
    if (!ready || !store) return;
    store.finish(ready.batch);
    void store?.drain();
  }, [ready, store]);

  return (
    <MobilePluginReloadContext.Provider value={reload}>
      <MobilePluginsContext.Provider value={session}>
        {app && <MobilePluginAppHost app={app} />}
        {permissions && <PluginPermissionPrompt broker={permissions} />}
        {session ? (
          <PluginEnvironmentProvider source={session.environment}>
            {children}
          </PluginEnvironmentProvider>
        ) : (
          <PluginEnvironmentProvider value={{ ...PENDING_ENVIRONMENT, locale }}>
            {children}
          </PluginEnvironmentProvider>
        )}
      </MobilePluginsContext.Provider>
    </MobilePluginReloadContext.Provider>
  );
}
