export class LifecycleTimeoutError extends Error {}

export const DEFINITION_TIMEOUT_MS = 30_000;
export const ACTIVATION_TIMEOUT_MS = 10_000;
export const CLEANUP_TIMEOUT_MS = 5_000;
const MIGRATION_IDLE_MS = 120_000;

export interface MigrationProgress {
  prepared: number;
  total: number;
  committed: number;
}

/** 只有宿主接纳整页时暂停激活时限，插件自己的 migrate 仍受激活时限约束。 */
export class ActivationMigrations {
  private readonly pages = new Set<{ prepared: number; deadline: number }>();
  private total = 0;
  private committed = 0;
  onChange?: () => void;

  get deadline() {
    let earliest = Infinity;
    for (const page of this.pages) earliest = Math.min(earliest, page.deadline);
    return earliest;
  }

  get pending() {
    return this.pages.size > 0;
  }

  get progress(): MigrationProgress | undefined {
    if (!this.total) return;
    let prepared = this.committed;
    for (const page of this.pages) prepared += page.prepared;
    return { prepared, total: this.total, committed: this.committed };
  }

  async commit(size: number, run: (progress: (prepared: number) => void) => Promise<void>) {
    const page = { prepared: 0, deadline: Date.now() + MIGRATION_IDLE_MS };
    this.pages.add(page);
    this.total += size;
    this.onChange?.();
    try {
      await run(prepared => {
        if (
          !this.pages.has(page) ||
          !Number.isSafeInteger(prepared) ||
          prepared < page.prepared ||
          prepared > size
        )
          return;
        page.prepared = prepared;
        page.deadline = Date.now() + MIGRATION_IDLE_MS;
        this.onChange?.();
      });
      this.committed += size;
    } finally {
      this.pages.delete(page);
      this.onChange?.();
    }
  }
}

/** 只限制异步等待，不能抢占同环境中同步执行的插件代码。 */
export function waitForLifecycle<T>(
  operation: () => T | Promise<T>,
  deadline: number,
  phase: "加载" | "激活" | "停用" | "资源清理",
  signal?: AbortSignal,
  migrations?: ActivationMigrations,
  notify?: () => void
): Promise<T> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    let pausedAt: number | undefined;
    let cancellationDeadline = Infinity;
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancelled);
      if (migrations) migrations.onChange = undefined;
      settle();
    };
    const schedule = () => {
      clearTimeout(timer);
      const now = Date.now();
      // 多个集合同时提交时只扣除等待区间的并集，取消期限始终按实际时间计算。
      if (migrations?.pending) pausedAt ??= now;
      else if (pausedAt !== undefined) {
        deadline += now - pausedAt;
        pausedAt = undefined;
      }
      const expires = Math.min(
        cancellationDeadline,
        migrations?.pending ? migrations.deadline : deadline
      );
      timer = setTimeout(
        () => {
          const message = migrations?.pending
            ? "插件数据迁移结果未确认，需要重启应用"
            : phase === "加载"
              ? "插件加载超时，请重新启用插件"
              : `插件${phase}超时，需要重启应用`;
          finish(() => reject(new LifecycleTimeoutError(message)));
        },
        Math.max(0, expires - now)
      );
    };
    const cancelled = () => {
      cancellationDeadline = Date.now() + CLEANUP_TIMEOUT_MS;
      schedule();
    };
    if (migrations)
      migrations.onChange = () => {
        schedule();
        if (!signal?.aborted) notify?.();
      };
    schedule();
    signal?.addEventListener("abort", cancelled, { once: true });
    if (signal?.aborted) cancelled();
    // 保留拒绝处理器，超时后迟到的拒绝也必须被接收。
    Promise.resolve()
      .then(operation)
      .then(
        value => finish(() => resolve(value)),
        error => finish(() => reject(error))
      );
  });
}
