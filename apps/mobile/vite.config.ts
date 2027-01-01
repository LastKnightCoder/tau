import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";
import { inkWasmPlugin } from "../../scripts/vite-ink-wasm.mjs";
import { createThemeBootstrapScript } from "@tau/themes";

const host = process.env.TAURI_DEV_HOST;

function resolveMobileAiEnabled(env = process.env): boolean {
  const raw = env.TAU_MOBILE_ENABLE_AI?.trim().toLowerCase();
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  return env.TAURI_ENV_PLATFORM !== "ios";
}

function bundledPluginCheck(index: string): Plugin {
  const directory = path.dirname(index);
  const digest = path.basename(directory);
  const catalog: { plugins: { id: string }[] } = JSON.parse(
    readFileSync(path.join(directory, "catalog.json"), "utf8")
  );
  return {
    name: "tau-check-ios-plugins",
    generateBundle(_, bundle) {
      const modules = new Set<string>();
      let hasIndex = false;
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== "chunk") continue;
        if (chunk.code.includes(digest)) hasIndex = true;
        for (const [id, details] of Object.entries(chunk.modules)) {
          if (details.renderedLength > 0 && path.dirname(id) === directory) modules.add(id);
        }
      }
      if (!hasIndex || !modules.has(index)) throw new Error("iOS 产物缺少内置插件索引");
      for (const { id } of catalog.plugins)
        if (!modules.has(path.join(directory, id + ".mjs")))
          throw new Error("iOS 产物缺少插件：" + id);
    },
  };
}

function embedpdfDedupePlugin(): Plugin {
  return {
    name: "mobile-embedpdf-dedupe",
    enforce: "pre",
    resolveId(id) {
      if (id === "@embedpdf/engine-runtime-wasm32/wasm-url") {
        return "\0embedpdf-empty-default";
      }
      return null;
    },
    load(id) {
      if (id === "\0embedpdf-empty-default") {
        return "export default '';";
      }
      return null;
    },
    transform(code, id) {
      if (!id.includes("@embedpdf/engine")) return null;
      if (
        !code.includes("../workers/embedpdf-worker.js") &&
        !code.includes("../workers/encoder-worker.js")
      ) {
        return null;
      }
      return code
        .replaceAll(
          'new URL("../workers/embedpdf-worker.js", import.meta.url)',
          'new URL("about:blank")'
        )
        .replaceAll(
          'new URL("../workers/encoder-worker.js?no-inline", import.meta.url)',
          'new URL("about:blank")'
        );
    },
  };
}

// https://vite.dev/config/
export default defineConfig(async ({ mode }) => {
  const aiEnabled = resolveMobileAiEnabled();
  const bundled = process.env.TAURI_ENV_PLATFORM === "ios" && !aiEnabled;
  let bundledIndex: string | undefined;
  if (bundled) {
    execFileSync(process.execPath, ["scripts/prepare-ios-plugins.mjs"], {
      cwd: __dirname,
      stdio: "inherit",
    });
    const directory = path.resolve(__dirname, ".ios-bundled");
    bundledIndex = path.join(
      directory,
      readFileSync(path.join(directory, "active"), "utf8"),
      "index.mjs"
    );
  }
  const replicaApplication =
    mode === "plugin-validation" &&
    process.env.TAU_PLUGIN_VALIDATION_SUITE === "replication-application";
  return {
    build: {
      target: ["chrome107", "edge107", "firefox104", "safari16"],
      // 共用模块分块后仍按源码依赖初始化，避免提前调用尚未赋值的CommonJS包装器。
      rolldownOptions: {
        output: { strictExecutionOrder: true },
        // 关闭 AI 时允许移除仅由编译期分支引用的适配器，保留其他模块的初始化顺序。
        treeshake: aiEnabled
          ? undefined
          : {
              moduleSideEffects: [
                {
                  test: /\/apps\/mobile\/src\/app\/plugins\/ai(-chat|-mcp|-skills)?\.ts$/,
                  sideEffects: false,
                },
                {
                  test: /\/apps\/mobile\/src\/services\/(flashcardJudgement|speechRefinement)\.ts$/,
                  sideEffects: false,
                },
                {
                  test: /\/packages\/ai\/src\/(flashcards|tool-identity)\.ts$/,
                  sideEffects: false,
                },
              ],
            },
      },
    },
    define: {
      "import.meta.env.TAURI_ENV_PLATFORM": JSON.stringify(process.env.TAURI_ENV_PLATFORM ?? ""),
      __TAU_MOBILE_AI_ENABLED__: JSON.stringify(aiEnabled),
      __TAU_REPLICA_APPLICATION_URL__: JSON.stringify(
        replicaApplication ? (process.env.TAU_REPLICA_APPLICATION_URL ?? "") : ""
      ),
      __TAU_REPLICA_APPLICATION_RECORDING__:
        replicaApplication && process.env.TAU_REPLICA_APPLICATION_RECORDING === "1",
      __TAU_REPLICA_APPLICATION_CAPTURE__:
        replicaApplication && process.env.TAU_REPLICA_APPLICATION_CAPTURE === "1",
      __TAU_REPLICA_APPLICATION_MEDIA__:
        replicaApplication && process.env.TAU_REPLICA_APPLICATION_MEDIA === "1",
      __TAU_REPLICA_APPLICATION_CAPACITY__:
        replicaApplication && process.env.TAU_REPLICA_APPLICATION_CAPACITY === "1",
      __TAU_REPLICA_APPLICATION_PLUGIN_SDK__:
        replicaApplication && process.env.TAU_REPLICA_APPLICATION_PLUGIN_SDK === "1",
      __TAU_PLUGIN_VALIDATION_SUITE__: JSON.stringify(
        mode === "plugin-validation" ? (process.env.TAU_PLUGIN_VALIDATION_SUITE ?? "basic") : ""
      ),
      __TAU_PLUGIN_VALIDATION_SOURCES__:
        mode === "plugin-validation" && !process.env.TAU_PLUGIN_VALIDATION_SOURCE_URL
          ? readFileSync(
              process.env.TAU_PLUGIN_VALIDATION_SOURCES ??
                path.resolve(__dirname, "../../output/plugin-portability-validation/sources.json"),
              "utf8"
            )
          : "[]",
      __TAU_PLUGIN_VALIDATION_SOURCE_URL__: JSON.stringify(
        mode === "plugin-validation" ? (process.env.TAU_PLUGIN_VALIDATION_SOURCE_URL ?? "") : ""
      ),
    },
    plugins: [
      inkWasmPlugin(),
      embedpdfDedupePlugin(),
      bundledIndex ? bundledPluginCheck(bundledIndex) : undefined,
      {
        // 首帧前应用两端共用的主题偏好。
        name: "tau-theme-bootstrap",
        transformIndexHtml: () => [
          {
            tag: "script",
            children: createThemeBootstrapScript(),
            injectTo: "head-prepend",
          },
        ],
      },
      react(),
      tailwindcss(),
    ],
    resolve: {
      dedupe: [
        "react",
        "react-dom",
        "slate",
        "slate-react",
        "react-dnd",
        "react-dnd-html5-backend",
        "lucide-react",
      ],
      alias: {
        // Android 的 Worker 请求不经过 WebView 本地资源拦截器，SQLite 随 Worker 一起装载。
        ...(process.env.TAURI_ENV_PLATFORM === "android"
          ? {
              "@sqlite.org/sqlite-wasm/sqlite3.wasm?url":
                "@sqlite.org/sqlite-wasm/sqlite3.wasm?url&inline",
            }
          : {}),
        ...(bundledIndex ? { "@/config/bundledPlugins": bundledIndex } : {}),
        ...(replicaApplication
          ? {
              "@tau/db-schema/main-replication": path.resolve(
                __dirname,
                "validation/host/main-policies.ts"
              ),
            }
          : {}),
        ...(!aiEnabled
          ? {
              "@/pages.ai": path.resolve(__dirname, "src/pages.ai.disabled.ts"),
              "@/components/activeChatActivity.ai": path.resolve(
                __dirname,
                "src/components/activeChatActivity.ai.disabled.ts"
              ),
              "@/services/ai/hostConfiguration": path.resolve(
                __dirname,
                "src/services/ai/hostConfiguration.disabled.ts"
              ),
              "@/features/settings/components/overview.ai": path.resolve(
                __dirname,
                "src/features/settings/components/overview.ai.disabled.ts"
              ),
            }
          : {}),
        "@": path.resolve(__dirname, "src"),
        "@validation": path.resolve(__dirname, "validation"),
        react: path.resolve(__dirname, "node_modules/react"),
        "react-dom": path.resolve(__dirname, "node_modules/react-dom"),
        "react/jsx-runtime": path.resolve(__dirname, "node_modules/react/jsx-runtime.js"),
      },
    },

    // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
    //
    // 1. prevent Vite from obscuring rust errors
    clearScreen: false,
    // 2. tauri expects a fixed port, fail if that port is not available
    server: {
      // Windows 上 Hyper-V 动态保留端口段覆盖了 1346-1547（含 1420），改用 2420 避开
      port: 2420,
      strictPort: true,
      host: host || false,
      hmr: host
        ? {
            protocol: "ws",
            host,
            port: 2421,
          }
        : undefined,
      watch: {
        // 3. tell Vite to ignore watching `src-tauri`
        ignored: ["**/src-tauri/**", "**/.ios-bundled/**"],
      },
    },
  };
});
