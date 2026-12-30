import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { buildTestContentWorker } from "../../scripts/build-test-content-worker.mjs";

export async function buildCollaborationRuntime(root: string, output: string) {
  await build({
    entryPoints: [resolve(root, "e2e/collaboration/main.ts")],
    outfile: join(output, "main.cjs"),
    bundle: true,
    platform: "node",
    format: "cjs",
    external: ["electron", "better-sqlite3", "@node-rs/jieba", "@firecrawl/anydoc"],
    alias: {
      "@": resolve(root, "src"),
      "@tau/db-schema": resolve(root, "../../packages/db-schema"),
    },
    plugins: [
      {
        // src-electron 内任何位置对真实 database / tables/content / PathUtil 的引用
        // 都重定向到 e2e 替身，避免把整套主进程模块拉进测试 bundle
        name: "isolated-database",
        setup(build) {
          build.onResolve(
            { filter: /(?:^|[/\\])(?:database|content|PathUtil)(?:\.ts)?$/ },
            args => {
              if (!args.importer.includes("src-electron/") || !args.path.startsWith(".")) return;
              const resolved = resolve(dirname(args.importer), args.path);
              let target: string | undefined;
              if (resolved.endsWith("/src-electron/main/modules/database")) target = "database.ts";
              else if (resolved.endsWith("/src-electron/main/modules/tables/content"))
                target = "content-table.ts";
              else if (resolved.endsWith("/src-electron/main/utils/PathUtil")) target = "paths.ts";
              if (!target) return;
              return { path: resolve(root, "e2e/collaboration", target) };
            }
          );
        },
      },
      {
        // vite 风格的 ?raw 导入（db-schema SQL、内置技能 markdown 等）转为内容字符串
        name: "vite-raw-asset",
        setup(build) {
          build.onResolve({ filter: /\?raw$/ }, args => {
            const path = args.path.replace(/\?raw$/, "");
            if (path.startsWith("@/"))
              return { path: resolve(root, "src", path.slice(2)), namespace: "raw-asset" };
            if (path.startsWith("."))
              return {
                path: resolve(dirname(args.importer), path),
                namespace: "raw-asset",
              };
            // 按实际资源子路径解析，遵守包 exports，不要求包公开 package.json。
            const require = createRequire(args.importer);
            return { path: require.resolve(path), namespace: "raw-asset" };
          });
          build.onLoad({ filter: /.*/, namespace: "raw-asset" }, async args => ({
            contents: `export default ${JSON.stringify(await readFile(args.path, "utf8"))}`,
            loader: "js",
          }));
        },
      },
    ],
  });
  await buildTestContentWorker(root, output);
}
