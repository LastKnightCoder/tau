import { configDefaults, defineConfig } from "vitest/config";
import path from "node:path";
import { inkWasmPlugin } from "../../scripts/vite-ink-wasm.mjs";

export default defineConfig({
  plugins: [inkWasmPlugin()],
  define: {
    __TAU_MOBILE_AI_ENABLED__: true,
  },
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
      "@validation": path.resolve(import.meta.dirname, "validation"),
    },
  },
  test: {
    exclude: [...configDefaults.exclude, "scripts/**", "validation/storage/**"],
    environment: "jsdom",
    setupFiles: ["./src/test-setup.ts"],
    poolOptions: {
      threads: {
        singleThread: true,
      },
    },
  },
});
