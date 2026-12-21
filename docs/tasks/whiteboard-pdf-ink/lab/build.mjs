import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const { buildSync } = createRequire(
  new URL("../../../../apps/desktop/package.json", import.meta.url)
)("esbuild");
const root = fileURLToPath(new URL(".", import.meta.url));
const read = name => readFileSync(join(root, name), "utf8");
export function buildLab(output, wasm, natural = false) {
  standalone(output, wasm, "app.mjs", "page.html", "Tau-Ink-Lab.html");
  if (natural) standalone(output, wasm, "writing.mjs", "writing.html", "Tau-Ink-Writing.html");
}

function standalone(output, wasm, entry, page, name) {
  const code = buildSync({
    entryPoints: [join(root, entry)],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    write: false,
    charset: "utf8",
  }).outputFiles[0].text;
  const payload =
    '<script id="wasm" type="application/octet-stream">' + wasm.toString("base64") + "</script>";
  const html = read(page)
    .replace(
      "/* EMBED_CSS */",
      () => read("page.css") + read("../../../../packages/ink/validation/exchange.css")
    )
    .replace("/* EMBED_JS */", () => code)
    .replace('<script type="module">', () => payload + '<script type="module">');
  if (!html.includes(payload) || !html.includes(code)) throw Error("未生成可运行的单文件");
  const path = join(output, name);
  writeFileSync(path, html);
  console.log(path);
}
