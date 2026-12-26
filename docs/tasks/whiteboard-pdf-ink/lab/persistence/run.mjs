// 和桌面评测使用同一个原生 SQLite 绑定。每轮只操作自己创建的临时副本。
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../../../../../", import.meta.url));
const desktop = join(root, "apps/desktop");
const require = createRequire(join(desktop, "package.json"));
const { build } = require("esbuild");
const output = join(desktop, "output");
mkdirSync(output, { recursive: true });
const dir = mkdtempSync(join(output, "ink-m2-"));
const trial =
  new Map([
    ["--dense", "dense"],
    ["--lifetime", "lifetime"],
    ["--retention", "retention"],
    ["--growth", "growth"],
  ]).get(process.argv[2]) ?? "replay";
try {
  const entry = join(dir, "replay.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("./" + trial + ".mjs", import.meta.url))],
    outfile: entry,
    platform: "node",
    format: "esm",
    target: "node24",
    bundle: true,
    loader: { ".sql": "text" },
    external: ["better-sqlite3"],
    nodePaths: [join(desktop, "node_modules")],
    alias: { "@": join(desktop, "src") },
    banner: {
      js: 'import { createRequire as loadNode } from "node:module"; const require = loadNode(import.meta.url);',
    },
  });
  const { replay, exchange } = await import(pathToFileURL(entry));
  if (process.argv[2] === "--relay") {
    const result = await exchange(dir, JSON.parse(readFileSync(0, "utf8")));
    console.log("INK_RESULT " + JSON.stringify(result));
  } else {
    const result = await replay(dir, root);
    const reports = join(root, "output/ink-exploration");
    mkdirSync(reports, { recursive: true });
    const reverse = process.argv.includes("--reverse");
    const suffix =
      trial === "lifetime" && process.argv.includes("--recovery")
        ? "-recovery"
        : reverse
          ? "-reverse"
          : "";
    const subset =
      trial === "growth"
        ? (result.matrix ? "" : "-quick") + (result.attachments ? "" : "-net")
        : "";
    const report = trial === "replay" ? "m2.json" : "m2-" + trial + subset + suffix + ".json";
    const summary = join(dir, report);
    writeFileSync(summary, JSON.stringify(result, null, 2) + "\n");
    renameSync(summary, join(reports, report));
    console.log("M2 隔离实验已通过，摘要在 output/ink-exploration/" + report);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
