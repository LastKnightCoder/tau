import type { PluginEnvironmentInput } from "@tau/plugins/environment-host";
import { assertPortablePluginCompatibility } from "@tau/plugins/portable";
import { evaluatePortablePluginPackage, validatePluginDefinition } from "@tau/plugins/rendering";
import { MOBILE_HOST_CAPABILITIES } from "../../config/aiFeature";
import { bundledPlugins } from "@/config/bundledPlugins";
import { verifyMobilePlugin, type MobilePluginArtifact } from "../../services/plugins";

// 正常启动和恢复同步共用同一来源。等待资源时可能切库，入口由调用方在确认会话有效后执行。
export async function prepareMobileDefinition(
  item: MobilePluginArtifact,
  environment: PluginEnvironmentInput,
  appVersion: string
) {
  const host = {
    environment,
    appVersion,
    profiles: ["web-v1"] as const,
    capabilities: MOBILE_HOST_CAPABILITIES,
  };
  if (bundledPlugins) {
    if (environment.platform !== "ios" || item.kind !== "plugin" || item.code !== undefined)
      throw new Error("内置插件来源无效");
    const { manifest } = item;
    assertPortablePluginCompatibility(manifest, host);
    if (!Object.hasOwn(bundledPlugins.loaders, manifest.id)) throw new Error("应用未包含该插件");
    const local = await bundledPlugins.loaders[manifest.id]();
    return {
      kind: "plugin" as const,
      manifest,
      css: local.css,
      instantiate(modules: Readonly<Record<string, unknown>>) {
        const definition = validatePluginDefinition(manifest, local.instantiate(modules));
        if (definition.whiteboardExtensions?.length) throw new Error("当前宿主尚未提供白板扩展");
        return definition;
      },
    };
  }
  const artifact = await verifyMobilePlugin(item, environment, appVersion);
  if (artifact.kind === "skills") return artifact;
  return {
    ...artifact,
    instantiate: (modules: Readonly<Record<string, unknown>>) =>
      evaluatePortablePluginPackage(artifact, modules, host),
  };
}
