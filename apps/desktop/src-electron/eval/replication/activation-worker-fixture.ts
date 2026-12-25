import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { build } from "esbuild";

export async function upgradeWorkers(
  onTestFinished: (cleanup: () => void) => void,
  includeCrashWorker = false
) {
  const root = join(__dirname, "../../../output");
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, "upgrade-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  await build({
    entryPoints: {
      ...(includeCrashWorker
        ? { "upgrade-crash": join(__dirname, "upgrade-crash-process.ts") }
        : {}),
      baseline: join(__dirname, "../../main/modules/database-replication/isolated-baseline.ts"),
      background: join(__dirname, "background-worker-fixture.ts"),
      "content-edit-worker": join(__dirname, "../../main/workers/content-edit.worker.ts"),
      "replica-backup-worker": join(__dirname, "../../main/workers/replica-backup.worker.ts"),
      "replica-wal-worker": join(__dirname, "../../main/workers/replica-wal.worker.ts"),
      "replica-incremental-worker": join(
        __dirname,
        "../../main/workers/replica-incremental.worker.ts"
      ),
      "replica-activation-worker": join(
        __dirname,
        "../../main/workers/replica-activation.worker.ts"
      ),
      runner: join(__dirname, "../../main/modules/database-replication/activation-worker.ts"),
    },
    outdir: directory,
    platform: "node",
    bundle: true,
    format: "cjs",
    external: ["better-sqlite3", "electron", "electron-log", "sqlite-vec"],
    loader: { ".sql": "text" },
    logOverride: { "empty-import-meta": "silent" },
  });
  const { runActivationWorker } = createRequire(import.meta.url)(
    join(directory, "runner.js")
  ) as typeof import("../../main/modules/database-replication/activation-worker");
  const {
    desktopLocalCapture,
    drainBeforeUpgrade,
    desktopImageCheckpoints,
    desktopBackgroundPlan,
    desktopBackgroundVerification,
    installEventSchema,
  } = createRequire(import.meta.url)(
    join(directory, "background.js")
  ) as typeof import("./background-worker-fixture");
  const { prepareDesktopBaseline } = createRequire(import.meta.url)(
    join(directory, "baseline.js")
  ) as typeof import("../../main/modules/database-replication/isolated-baseline");
  return {
    directory,
    runActivationWorker,
    installEventSchema,
    desktopLocalCapture,
    drainBeforeUpgrade,
    desktopImageCheckpoints,
    desktopBackgroundPlan,
    desktopBackgroundVerification,
    prepareDesktopBaseline,
  };
}
