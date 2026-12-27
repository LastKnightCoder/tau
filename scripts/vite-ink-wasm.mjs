import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { buildInkWasm, inkRoot as root } from "./build-ink-wasm.mjs";

const name = "virtual:tau-ink-wasm";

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
      const bytes = readFileSync(buildInkWasm());
      return `export default ${JSON.stringify(bytes.toString("base64"))};`;
    },
  };
}
