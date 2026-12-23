import react from "@vitejs/plugin-react-swc";
import tailwind from "@tailwindcss/vite";
import { resolve, join } from "node:path";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

export function renderer(root, wasm, outDir) {
  execFileSync(
    "cargo",
    [
      "build",
      "--locked",
      "--manifest-path",
      resolve(root, "../../../../packages/ink/wasm/Cargo.toml"),
      "--features",
      "lab-transfer",
      "--release",
      "--target",
      "wasm32-unknown-unknown",
      "--target-dir",
      wasm,
    ],
    { stdio: "inherit" }
  );
  const bytes = readFileSync(join(wasm, "wasm32-unknown-unknown/release/tau_ink_wasm.wasm"));
  return {
    root,
    configFile: false,
    logLevel: "error",
    plugins: [react(), tailwind({ optimize: false })],
    define: { __INK_WASM__: JSON.stringify(bytes.toString("base64")) },
    build: { outDir, target: "esnext", minify: false },
    preview: { host: "127.0.0.1", port: 0 },
    resolve: {
      alias: { "@": resolve(root, "../../src") },
      dedupe: ["react", "react-dom", "react-dnd", "slate", "slate-react", "yjs"],
    },
  };
}
