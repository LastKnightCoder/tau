import { app, crashReporter } from "electron";
import log from "electron-log";
import { mkdirSync, writeFileSync } from "node:fs";
import { release } from "node:os";
import path from "node:path";
import { perfBuildId } from "../../../shared/perf-build";
import { type CrashSession, type PendingCrash, recoverCrash } from "../services/crash-report";
import { perfDiagnostics } from "./perf-record";

let pending: Promise<PendingCrash | undefined> = Promise.resolve(undefined);

export function startCrashReporter() {
  try {
    const { sessionId } = perfDiagnostics;
    const root = path.join(app.getPath("userData"), "main-crashes");
    const dir = path.join(root, sessionId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const session: CrashSession = {
      sessionId,
      buildId: perfBuildId,
      pid: process.pid,
      appVersion: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      osVersion: release()
        .replace(/[^\w.+-]/g, "_")
        .slice(0, 100),
    };
    writeFileSync(path.join(dir, "session.json"), JSON.stringify(session), { mode: 0o600 });
    app.setPath("crashDumps", dir);
    crashReporter.start({ uploadToServer: false, extra: { sessionId, buildId: perfBuildId } });
    pending = recoverCrash(root, sessionId)
      .then(report => {
        if (report)
          setTimeout(
            () => void discardCrash(report.info.id),
            report.expiresAt - Date.now()
          ).unref();
        return report;
      })
      .catch(() => {
        log.warn("[crash] 无法整理上次的崩溃报告");
        return undefined;
      });
  } catch {
    log.warn("[crash] 无法启动本地崩溃采集");
  }
}

export const pendingCrash = () => pending;

export async function discardCrash(id?: string) {
  if (!id) return;
  const report = await pending;
  if (report?.info.id !== id) return;
  pending = Promise.resolve(undefined);
  await report.remove().catch(() => log.warn("[crash] 无法清理崩溃报告"));
}
