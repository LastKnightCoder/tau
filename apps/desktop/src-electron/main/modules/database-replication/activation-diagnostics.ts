import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import log from "electron-log";
import { activationFailure } from "./activation-failure";
import { replicaDiagnosticId } from "@tau/database-replication/diagnostics";
import type { ReplicaSyncProgress } from "@tau/database-replication/progress";

const attempts = new AsyncLocalStorage<ActivationDiagnostics>();
type Detail = Record<string, number | boolean | undefined>;
type Blocker = {
  contentId: number;
  step: string;
  detail: Detail;
  causes?: ReturnType<typeof activationFailure>;
};

class ActivationDiagnostics {
  readonly attempt = randomUUID();
  readonly started = performance.now();
  private stageStarted = this.started;
  private readonly timings: Record<string, number> = {};
  private library?: string;
  workerFailure?: ReturnType<typeof activationFailure>;
  private backupFailure?: ReturnType<typeof activationFailure>;
  private stage = "begin";
  private step = "";
  private table?: string;
  private detail: Detail = {};
  private innerCauses?: ReturnType<typeof activationFailure>;
  private migrationCommitted = false;
  private readonly resourceMigration = { committed: 0, contentIds: [] as number[] };
  private readonly historyRecovery = { verified: 0, contentIds: [] as number[] };
  private contentId?: number;
  private completed = 0;
  private total?: number;
  private readonly blockers: Blocker[] = [];
  private blocked = 0;
  private missing = 0;
  private processed = 0;
  private active = true;

  constructor(
    readonly generation: string,
    readonly mode: "enable" | "resume" | "create" | "join"
  ) {}

  registered(source: string, epoch: string) {
    this.library = replicaDiagnosticId(JSON.stringify([source, epoch]));
  }

  backupFailed(error: unknown) {
    this.backupFailure = activationFailure(error);
  }

  phase(stage: string) {
    if (stage === this.stage) return;
    const now = performance.now();
    this.timings[this.stage] = Math.round(now - this.stageStarted);
    this.stage = stage;
    this.stageStarted = now;
    this.contentId = undefined;
    this.at("");
    if (["backup", "catalog", "content", "register", "open"].includes(stage)) this.write("stage");
  }

  at(step: string, detail: Detail = {}, cause?: unknown) {
    this.innerCauses = cause === undefined ? undefined : activationFailure(cause);
    this.table = undefined;
    this.step = step;
    this.detail = detail;
  }

  progress(completed: number, total: number) {
    this.completed = completed;
    this.total = total;
  }

  worker(progress: ReplicaSyncProgress) {
    this.at(progress.stage, {
      rows: progress.rowsCompleted,
      rowsTotal: progress.rowsTotal,
      items: progress.completed,
      itemsTotal: progress.total,
    });
    this.table = progress.table;
  }

  content(id: number) {
    this.processed++;
    this.migrationCommitted = false;
    this.contentId = id;
    this.at("content-open");
  }

  pageBlocked(id: number) {
    this.contentId = id;
    this.at("page-blocked");
  }

  resourceMigrationCommitted(contentId: number) {
    if (contentId !== this.contentId) return;
    this.migrationCommitted = true;
    this.resourceMigration.committed++;
    if (this.resourceMigration.contentIds.length < 4)
      this.resourceMigration.contentIds.push(contentId);
  }

  historyRecovered(contentId: number) {
    this.historyRecovery.verified++;
    if (this.historyRecovery.contentIds.length < 4) this.historyRecovery.contentIds.push(contentId);
  }

  unavailable() {
    this.missing++;
  }

  blockedContent(error?: unknown) {
    if (this.contentId === undefined) return;
    this.blocked++;
    if (this.blockers.length < 4)
      this.blockers.push({
        contentId: this.contentId,
        step: this.step,
        detail: { ...this.detail, migrationCommitted: this.migrationCommitted },
        causes:
          error === undefined
            ? this.innerCauses
            : activationFailure(error)
                .concat(this.innerCauses ?? [])
                .slice(0, 5),
      });
  }

  finish(outcome: "completed" | "failed" | "cancelled", error?: unknown) {
    this.write(outcome, error);
    this.active = false;
  }

  write(
    event:
      | "started"
      | "stage"
      | "progress"
      | "completed"
      | "failed"
      | "cancelled"
      | "runtime-started"
      | "runtime-failed",
    error?: unknown
  ) {
    try {
      const now = performance.now();
      const runtime = event.startsWith("runtime-");
      const fields = {
        attempt: this.attempt,
        generation: this.generation,
        library: this.library,
        mode: this.mode,
        event,
        ...(event === "completed" || event === "failed" || event === "cancelled"
          ? { timingsMs: this.timings }
          : {}),
        backupFailure: this.backupFailure,
        workerFailure: this.workerFailure,
        stage: runtime ? "start" : this.stage,
        elapsedMs: Math.round(now - this.started),
        stageMs: runtime ? undefined : Math.round(now - this.stageStarted),
        ...(this.contentId !== undefined && !runtime ? { contentId: this.contentId } : {}),
        ...(this.step && !runtime ? { step: this.step, table: this.table, ...this.detail } : {}),
        processed: this.processed,
        completed: this.completed,
        total: this.total,
        unavailable: this.missing,
        ...(this.resourceMigration.committed ? { resourceMigration: this.resourceMigration } : {}),
        ...(this.historyRecovery.verified ? { historyRecovery: this.historyRecovery } : {}),
        ...(this.blocked ? { blocked: this.blocked, blockers: this.blockers } : {}),
        ...(error === undefined ? {} : { causes: activationFailure(error) }),
      };
      log[event.endsWith("failed") ? "warn" : "info"](
        "[replica:activation]",
        JSON.stringify(fields)
      );
    } catch {
      // 反馈日志不可影响启用或回滚。
    }
  }

  current() {
    return this.active ? this : undefined;
  }
}

export const activationDiagnostics = () => attempts.getStore()?.current();

export async function traceActivation<T>(
  generation: string,
  mode: ActivationDiagnostics["mode"],
  run: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  const trace = new ActivationDiagnostics(replicaDiagnosticId(generation), mode);
  return attempts.run(trace, async () => {
    trace.write("started");
    const timer = setInterval(() => trace.write("progress"), 30000);
    timer.unref?.();
    try {
      const result = await run();
      trace.finish("completed");
      return result;
    } catch (error) {
      trace.finish(
        signal?.aborted || activationFailure(error)[0]?.code === "REPLICA_CANCELLED"
          ? "cancelled"
          : "failed",
        error
      );
      throw error;
    } finally {
      clearInterval(timer);
    }
  });
}
