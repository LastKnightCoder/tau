import { invoke } from "@tauri-apps/api/core";
import { createBrowserPluginEnvironment } from "@tau/plugins/environment-host";
import { PluginHost, createMemoryStorage } from "@tau/plugins/host";
import { RendererSyncRegistry, RendererUploadRegistry } from "@tau/plugins/provider-host";
import { prepareMobileDefinition } from "./load-definition";
import { mobileLocaleSource } from "../../services/i18n";
import { readMobilePlugins } from "../../services/plugins";
import { mobilePluginSecrets } from "../../services/pluginSecrets";
import { createPluginFetch, createPluginWebSocket } from "./transport";

// 恢复时业务库没有就绪，只装配原同步插件与网络，不挂载业务写入服务。
export async function withRecoveryProvider(
  database: string,
  providerId: string,
  run: (registry: RendererSyncRegistry) => Promise<void>
) {
  const data = await readMobilePlugins();
  const item = data.packages.find(item => item.id === providerId);
  if (!item?.enabled || !item.artifact || item.error || item.blocked || item.revoked)
    throw new Error("REPLICA_PROVIDER_UNAVAILABLE");
  const environment = createBrowserPluginEnvironment(data.platform, window, mobileLocaleSource);
  const artifact = await prepareMobileDefinition(
    item.artifact,
    environment.getSnapshot(),
    data.appVersion
  );
  if (
    artifact.kind === "skills" ||
    artifact.manifest.id !== providerId ||
    !artifact.manifest.categories?.includes("sync")
  )
    throw new Error("REPLICA_PROVIDER_UNAVAILABLE");
  const { mobileSharedPluginModules } = await import("./shared-modules");
  const definition = artifact.instantiate(mobileSharedPluginModules);
  const token = await invoke<string>("plugin_transport_connect", { database });
  const sync = new RendererSyncRegistry();
  try {
    const fetch = createPluginFetch(token);
    const host = new PluginHost({
      workspaceId: database,
      environmentSource: environment,
      storage: createMemoryStorage(),
      secrets: mobilePluginSecrets,
      fetch: (input, init, owner) => fetch(input, init, owner?.pluginId),
      websocket: createPluginWebSocket(token),
      sync,
      upload: new RendererUploadRegistry(),
      settings: {
        register(context, definition) {
          return {
            id: `plugin:${context.pluginId}:${definition.id}`,
            open: async () => undefined,
            dispose: () => undefined,
          };
        },
      },
    });
    try {
      host.registerTrusted({ ...definition, permissions: artifact.manifest.permissions });
      await host.enable(providerId);
      await run(sync);
    } finally {
      await host.dispose();
    }
  } finally {
    await invoke("plugin_transport_disconnect", { token }).catch(() => undefined);
  }
}
