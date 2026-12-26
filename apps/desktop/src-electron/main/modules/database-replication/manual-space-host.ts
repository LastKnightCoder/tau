import { Worker } from "node:worker_threads";
import { join } from "node:path";
import { statSync } from "node:fs";
import { acquireDatabaseSyncLock, assertDatabaseSyncLockOwned } from "@tau/db-schema/sync";
import type {
  SpaceRequest,
  SpaceRecoveryResult,
  SpaceOptimizationTerminalEvent,
  SpaceOptimizationProgressEvent,
} from "@tau/shared/space-optimization";
import type Database from "better-sqlite3";
import type { DesktopReplicaHost } from "./host";
import { prepareDurableDocuments } from "../durable-document-lifecycle";
import { pendingReplicaPreparation, replicaDatabasePhysicalConnection } from "./managed";
import { nativeCommand } from "./native-connection";
import { snapshotBusy, snapshotDirectories } from "./space-snapshot";
import { inspectSpace } from "./manual-space";

type Context = {
  name: string;
  token: string;
  database: Database.Database;
  host: DesktopReplicaHost;
  check: () => void;
};
type Notify = (e: SpaceOptimizationProgressEvent) => void;
type FileIdentity = { dev: bigint; ino: bigint };
function launch<T>(file: string, control: Int32Array, identity: FileIdentity, progress?: Notify) {
  return new Promise<T>((resolve, reject) => {
    const { dev, ino } = identity;
    const thread = new Worker(join(__dirname, "manual-space-worker.js"), {
      workerData: { file, dev, ino, control, recover: !progress },
    });
    const fail = () => reject(Error("SPACE_INCOMPLETE"));
    thread.once("error", fail);
    thread.once("exit", fail);
    thread.on("message", event => {
      if (event.progress && progress) progress(event.progress);
      else if (event.result) resolve(event.result);
      else fail();
    });
  });
}
function worker(file: string, control: Int32Array, progress: Notify) {
  return launch<SpaceOptimizationTerminalEvent>(
    file,
    control,
    statSync(file, { bigint: true }),
    progress
  );
}

export class ManualSpaceHost {
  private recovery?: {
    request: SpaceRequest;
    control: Int32Array;
    done: Promise<SpaceRecoveryResult>;
  };
  private active?: { request: SpaceRequest; control: Int32Array };
  private pending?: { request: SpaceRequest; resume: () => Promise<void> };
  constructor(
    private readonly context: (name: string) => Context,
    private readonly execute = worker,
    private readonly recoverWorker = launch<SpaceRecoveryResult>
  ) {}
  recover(request: SpaceRequest, checkOwner?: () => void): Promise<SpaceRecoveryResult> {
    const ctx = this.context(request.database);
    if (
      this.active ||
      this.recovery ||
      this.pending?.request.token === ctx.token ||
      request.token !== ctx.token ||
      typeof request.runId !== "string" ||
      !request.runId
    )
      return Promise.resolve("deferred");
    const control = new Int32Array(new SharedArrayBuffer(4));
    const done = this.recoverIdle(ctx, control, checkOwner).finally(() => {
      this.recovery = undefined;
    });
    this.recovery = { request, control, done };
    return done;
  }
  cancelRecovery() {
    if (this.recovery) Atomics.store(this.recovery.control, 0, 1);
  }
  private async recoverIdle(
    ctx: Context,
    control: Int32Array,
    checkOwner?: () => void
  ): Promise<SpaceRecoveryResult> {
    const db = replicaDatabasePhysicalConnection(ctx.database);
    // 没有残留时不加载 SQLite 工作线程，也不在主进程读取库内容。
    try {
      let found = false;
      for await (const dir of snapshotDirectories(db.name)) {
        found = !!dir;
        break;
      }
      if (Atomics.load(control, 0)) return "deferred";
      if (!found) return "none";
    } catch (error) {
      return Atomics.load(control, 0) || snapshotBusy(error) ? "deferred" : "attention";
    }
    let timer: ReturnType<typeof setInterval> | undefined;
    try {
      const current = () => {
        try {
          ctx.check();
          checkOwner?.();
        } catch {
          return false;
        }
        return (
          !Atomics.load(control, 0) &&
          !db.inTransaction &&
          !pendingReplicaPreparation(ctx.database) &&
          ctx.host.status(ctx.name).phase !== "syncing" &&
          nativeCommand(db, "sameFile") === true
        );
      };
      const identity = statSync(db.name, { bigint: true });
      if (!current()) return "deferred";
      const changes = db.prepare("SELECT total_changes()").pluck();
      const before = changes.get();
      timer = setInterval(() => {
        try {
          if (current() && changes.get() === before) return;
        } catch {
          // 窗口、连接或活动库已切换。
        }
        Atomics.store(control, 0, 1);
      }, 100);
      const result = await this.recoverWorker(db.name, control, identity);
      return current() && changes.get() === before ? result : "deferred";
    } catch (error) {
      return Atomics.load(control, 0) || snapshotBusy(error) ? "deferred" : "attention";
    } finally {
      clearInterval(timer);
    }
  }
  inspect(name: string, full: boolean) {
    const ctx = this.context(name);
    const info = inspectSpace(replicaDatabasePhysicalConnection(ctx.database), ctx.token, full);
    if (full) info.busy ||= !!this.active || ctx.host.status(ctx.name).phase === "syncing";
    return info;
  }
  stop(request: SpaceRequest) {
    const active = this.active ?? this.recovery;
    return (
      !!active &&
      active.request.database === request.database &&
      active.request.runId === request.runId &&
      active.request.token === request.token &&
      Atomics.compareExchange(active.control, 0, 0, 1) === 0
    );
  }
  async retry(request: SpaceRequest) {
    const ctx = this.context(request.database);
    if (this.active || this.pending?.request.runId !== request.runId || ctx.token !== request.token)
      return false;
    await this.pending.resume();
    ctx.check();
    if (ctx.host.status(ctx.name).phase === "error") return false;
    this.pending = undefined;
    return true;
  }
  get busy() {
    return !!this.active;
  }
  async run(request: SpaceRequest, notify: Notify) {
    const ctx = this.context(request.database);
    if (
      this.active ||
      ctx.token !== request.token ||
      typeof request.runId !== "string" ||
      !request.runId ||
      ctx.host.status(ctx.name).phase === "syncing"
    )
      throw Error("SPACE_BUSY");
    const db = replicaDatabasePhysicalConnection(ctx.database),
      control = new Int32Array(new SharedArrayBuffer(4));
    this.active = { request, control };
    try {
      if (this.recovery) {
        this.cancelRecovery();
        await this.recovery.done;
        ctx.check();
        if (ctx.host.status(ctx.name).phase === "syncing") throw Error("SPACE_BUSY");
      }
      const drain = await prepareDurableDocuments({
        databaseName: ctx.name,
        reason: "database-sync",
        replace: true,
      });
      try {
        ctx.check();
        const restore = await ctx.host.pauseForOptimization(ctx.name);
        let result: SpaceOptimizationTerminalEvent | undefined;
        let recovered = false;
        try {
          result = await this.runLocked(ctx, db, control, notify);
        } finally {
          const resume = async () => {
            await restore(result?.kind === "completed");
            ctx.check();
          };
          try {
            await resume();
            recovered = ctx.host.status(ctx.name).phase !== "error";
          } catch {
            recovered = false;
          }
          this.pending = recovered ? undefined : { request, resume };
        }
        result.receipt.syncRecoveryConfirmed = recovered;
        return result;
      } finally {
        // 继续使用原有编辑会话，不执行整库下载的视图替换。
        drain.rollback();
      }
    } finally {
      this.active = undefined;
    }
  }
  private async runLocked(
    ctx: Context,
    db: Database.Database,
    control: Int32Array,
    notify: Notify
  ) {
    ctx.check();
    if (db.inTransaction || db.pragma("query_only", { simple: true })) throw Error("SPACE_BUSY");
    const release = acquireDatabaseSyncLock(db.name);
    try {
      db.pragma("query_only=ON");
      try {
        const result = await this.execute(db.name, control, event => {
          try {
            ctx.check();
            assertDatabaseSyncLockOwned(db.name);
            notify(event);
          } catch {
            Atomics.compareExchange(control, 0, 0, 1);
          }
        });
        ctx.check();
        assertDatabaseSyncLockOwned(db.name);
        return result;
      } finally {
        if (db.open) db.pragma("query_only=OFF");
      }
    } finally {
      release();
    }
  }
}
