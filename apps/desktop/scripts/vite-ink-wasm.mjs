import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../packages/ink/", import.meta.url));
const name = "virtual:tau-ink-wasm";
const target = "wasm32-unknown-unknown";

// 在白板的异步模块内携带字节，打包后无需通过 file: 请求 Wasm。
export function inkWasmPlugin() {
  return {
    name: "tau-ink-wasm",
    resolveId(id) {
      if (id === name) return "\0" + name;
    },
    load(id) {
      if (id !== "\0" + name) return;
      for (const file of ["Cargo.lock", "Cargo.toml", "core/Cargo.toml", "wasm/Cargo.toml"])
        this.addWatchFile(join(root, file));
      for (const dir of ["core/src", "wasm/src"]) {
        for (const file of readdirSync(join(root, dir), { recursive: true }))
          if (file.endsWith(".rs")) this.addWatchFile(join(root, dir, file));
      }
      const out = resolve(root, process.env.CARGO_TARGET_DIR ?? "target");
      execFileSync(
        "cargo",
        [
          "build",
          "--locked",
          "-p",
          "tau-ink-wasm",
          "--release",
          "--target",
          target,
          "--target-dir",
          out,
        ],
        { cwd: root, stdio: "inherit" }
      );
      const bytes = readFileSync(join(out, target, "release", "tau_ink_wasm.wasm"));
      return `export default ${JSON.stringify(bytes.toString("base64"))};`;
    },
  };
}
