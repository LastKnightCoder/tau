import { build } from "esbuild";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readFileSync, writeFileSync } from "node:fs";
export const root = fileURLToPath(new URL(".", import.meta.url));
const desktop = resolve(root, "../..");

export async function loadHost(outdir) {
  const common = {
    define: { "process.env.TAU_WHITEBOARD_FULL_LIBRARY": '"1"' },
    logLevel: "warning",
    bundle: true,
    platform: "node",
    target: "node24",
    alias: { "@": join(desktop, "src") },
    external: ["better-sqlite3", "electron", "ws"],
    plugins: [
      {
        name: "schema",
        setup(build) {
          build.onLoad({ filter: /\.sql$/ }, args => ({
            contents: readFileSync(args.path, "utf8"),
            loader: "text",
          }));
        },
      },
    ],
  };
  const file = join(outdir, "host.mjs");
  await build({
    ...common,
    entryPoints: {
      "checkpoint-worker": join(desktop, "../collaboration-server/src/checkpoint-worker.ts"),
    },
    outdir,
    format: "esm",
    banner: {
      js: 'import {createRequire as load} from "node:module"; const require=load(import.meta.url);',
    },
  });
  // 服务端线程为 ESM，桌面线程保留原有 CommonJS 加载环境。
  writeFileSync(join(outdir, "package.json"), JSON.stringify({ type: "module" }));
  await build({
    ...common,
    entryPoints: [join(root, "host.ts")],
    outfile: file,
    format: "esm",
    banner: {
      js: 'import {createRequire as load} from "node:module"; import {fileURLToPath as urlPath} from "node:url"; const require=load(import.meta.url); const __dirname=urlPath(new URL("./workers/",import.meta.url));',
    },
  });
  await build({
    ...common,
    format: "cjs",
    define: { ...common.define, "import.meta.url": "workerUrl" },
    banner: { js: 'const workerUrl = require("node:url").pathToFileURL(__filename).href;' },
    outdir: join(outdir, "workers"),
    entryPoints: Object.fromEntries(
      ["append", "compact"].map(type => [
        "whiteboard-" + type + "-worker",
        join(desktop, "src-electron/main/workers/whiteboard-" + type + ".worker.ts"),
      ])
    ),
  });
  writeFileSync(join(outdir, "workers/package.json"), JSON.stringify({ type: "commonjs" }));
  return import(pathToFileURL(file).href);
}
