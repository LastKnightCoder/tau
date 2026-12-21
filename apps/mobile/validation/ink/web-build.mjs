import { readFileSync } from "node:fs";
import { build } from "vite";

const wasm = readFileSync(
  new URL(
    "../../../../output/ink-mobile/wasm/wasm32-unknown-unknown/release/tau_ink_wasm.wasm",
    import.meta.url
  )
);

await build({
  configFile: false,
  root: "web",
  base: "./",
  define: {
    __INK_BUILD__: JSON.stringify(process.env.INK_LAB_BUILD ?? null),
    __INK_WASM__: JSON.stringify(wasm.toString("base64")),
    __PRACTICE__: JSON.stringify(readFileSync("fixtures/practice.pdf", "base64")),
    __WORKSHEET__: JSON.stringify(readFileSync("fixtures/worksheet.pdf", "base64")),
  },
  build: {
    outDir: "../dist",
    emptyOutDir: true,
    target: ["safari15", "chrome112"],
    modulePreload: false,
  },
});
