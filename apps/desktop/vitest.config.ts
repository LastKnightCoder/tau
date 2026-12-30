import { configDefaults, defineConfig } from "vitest/config";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "path";
import { inkWasmPlugin } from "../../scripts/vite-ink-wasm.mjs";
import { buildTestContentWorker, contentWorkerName } from "./scripts/build-test-content-worker.mjs";

const emojiPicker = createRequire(
  path.resolve(__dirname, "../../packages/editor/package.json")
).resolve("@emoji-mart/react");

// Vitest 直接加载主进程源码，Node 工作线程仍需要独立的可执行产物。
const directory = path.join(tmpdir(), `tau-content-worker-${randomUUID()}`);
const worker = path.join(directory, contentWorkerName);

export default defineConfig({
  plugins: [
    inkWasmPlugin(),
    {
      name: "test-content-worker",
      async transform(_source, id) {
        if (!id.endsWith("/content-runtime/preparation-worker.ts")) return;
        const result = await buildTestContentWorker(__dirname, directory);
        for (const input of Object.keys(result.metafile.inputs))
          this.addWatchFile(path.resolve(input));
      },
      closeBundle() {
        rmSync(directory, { recursive: true, force: true });
      },
    },
  ],
  test: {
    env: { TAU_TEST_CONTENT_WORKER: worker },
    environment: "jsdom",
    environmentMatchGlobs: [["src-electron/main/modules/__tests__/pi-*.test.ts", "node"]],
    setupFiles: ["./src/test-setup.ts"],
    // e2e spec 由 Playwright 独立执行（test:collaboration:e2e），vitest 不收集；
    // eval 评测脚本由 vitest.eval.config.ts 单独承载
    exclude: [...configDefaults.exclude, "e2e/**", "src-electron/eval/**"],
    deps: {
      optimizer: {
        web: {
          include: ["vitest-canvas-mock"],
        },
      },
    },
    poolOptions: {
      threads: {
        singleThread: true,
      },
    },
    environmentOptions: {
      jsdom: {
        resources: "usable",
      },
    },
  },
  resolve: {
    dedupe: ["react", "react-dom", "slate", "slate-react", "react-dnd", "react-dnd-html5-backend"],
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@tau/rpc": path.resolve(__dirname, "../../packages/rpc"),
      "@tau/shared": path.resolve(__dirname, "../../packages/shared"),
      "@tau/editor-collab": path.resolve(__dirname, "../../packages/editor-collab"),
      "@tau/db-schema": path.resolve(__dirname, "../../packages/db-schema"),
      "@tau/share-cloudflare/contracts": path.resolve(
        __dirname,
        "../share-cloudflare/contracts/index.ts"
      ),
      "@emoji-mart/react": emojiPicker,
    },
  },
});
