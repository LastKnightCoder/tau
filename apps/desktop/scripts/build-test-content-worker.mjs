import { build } from "esbuild";
import { join } from "node:path";

export const contentWorkerName = "content-preparation-worker.js";

// 独立测试宿主不经过桌面主构建，仍须按运行时约定生成同目录的正文工作线程。
export function buildTestContentWorker(desktop, directory) {
  return build({
    entryPoints: [join(desktop, "src-electron/main/workers/content-preparation.worker.ts")],
    platform: "node",
    format: "cjs",
    bundle: true,
    loader: { ".sql": "text" },
    logOverride: { "empty-import-meta": "silent" },
    outfile: join(directory, contentWorkerName),
    metafile: true,
  });
}
