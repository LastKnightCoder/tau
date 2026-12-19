import type { PluginDefinition } from "@tau/plugins";

interface BundledPluginModule {
  css: string;
  instantiate(shared: Readonly<Record<string, unknown>>): PluginDefinition;
}

interface BundledPlugins {
  digest: string;
  notices: Record<string, string>;
  categories: string[];
  loaders: Record<string, () => Promise<BundledPluginModule>>;
}

// 仅无 AI 的 iOS 构建将此模块替换为随包静态索引。
export const bundledPlugins: BundledPlugins | null = null;
