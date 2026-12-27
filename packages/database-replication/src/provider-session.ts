import type { ReplicaIndexCursor } from "./transfer-receipt";
import type { ReplicaObjectProvider, ReplicaWatchState } from "./transport";
import { ReplicaProviderSessionChanged } from "./transport";
import { replicaDeletionNames, readReplicaDeletedObjects } from "./object-deletion";

type Provider = ReplicaObjectProvider & {
  close?(): Promise<void>;
};
interface Watch {
  readonly prefix: string;
  readonly changed: () => void;
  readonly state?: (value: ReplicaWatchState) => void;
  stop?: () => void;
}

/** 本机存储不依赖连接成功；传输首次使用时连接，关闭排空请求并释放迟到会话。 */
export class ReplicaProviderSession implements ReplicaObjectProvider {
  private provider: Provider | undefined;
  private opening: Promise<Provider> | undefined;
  private watchAttempt: Promise<Provider> | undefined;
  private closing: Promise<void> | undefined;
  private closed = false;
  private permanent = false;
  private connectionFailure: unknown;
  private replaced = false;
  private managed = false;
  // 后台和前台共用连接，发现重绑的请求不能代替其他在途轮次确认新目标。
  async beginRound(reset: () => Promise<void>): Promise<void> {
    this.managed = true;
    if (!this.replaced || !this.provider) return;
    await reset();
    this.replaced = false;
  }
  private controller = new AbortController();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly watches = new Set<Watch>();
  private readonly cleanupFailures: unknown[] = [];
  constructor(
    private readonly connect: (signal: AbortSignal) => Promise<Provider>,
    private readonly checkScope?: () => void
  ) {}

  isCurrent(): boolean {
    return (
      !this.closed && !this.replaced && !!this.provider && this.provider.isCurrent?.() !== false
    );
  }
  get targetIdentity(): string | undefined {
    if (!this.isCurrent()) return;
    return this.provider?.targetIdentity;
  }
  private check(): void {
    if (this.closed) throw new DOMException("复制提供方会话已关闭", "AbortError");
    this.checkScope?.();
    if (this.connectionFailure !== undefined) throw this.connectionFailure;
  }
  private bind(watch: Watch, provider: Provider): void {
    const active = () =>
      !this.closed &&
      this.provider === provider &&
      provider.isCurrent?.() !== false &&
      this.watches.has(watch);
    if (!provider.watch) {
      if (active()) watch.state?.("unsupported");
      return;
    }
    if (active()) watch.state?.("reconnecting");
    const stop = provider.watch(
      watch.prefix,
      () => {
        if (active()) watch.changed();
      },
      state => {
        if (active()) watch.state?.(state);
      }
    );
    if (this.closed || !this.watches.has(watch)) stop?.();
    else watch.stop = stop;
  }
  private unbind(): unknown[] {
    const failures: unknown[] = [];
    for (const watch of this.watches) {
      const stop = watch.stop;
      watch.stop = undefined;
      try {
        stop?.();
      } catch (error) {
        watch.stop = stop;
        failures.push(error);
      }
    }
    return failures;
  }
  private async open(): Promise<Provider> {
    this.check();
    if (this.provider && this.replaced)
      throw new ReplicaProviderSessionChanged("复制提供方等待重新核验");
    if (this.provider && this.provider.isCurrent?.() !== false) return this.provider;
    if (!this.opening) {
      const previous = this.provider;
      this.provider = undefined;
      const opening = Promise.resolve()
        .then(async () => {
          if (previous) {
            const failures = this.unbind();
            try {
              await previous.close?.();
            } catch (error) {
              failures.push(error);
            }
            if (failures.length) {
              this.provider = previous;
              this.connectionFailure = new AggregateError(failures, "原复制提供方清理未完成");
              throw this.connectionFailure;
            }
            this.replaced = true;
          }
          this.check();
          return this.connect(this.controller.signal);
        })
        .then(async provider => {
          if (this.closed) {
            try {
              await provider.close?.();
            } catch (error) {
              this.cleanupFailures.push(error);
              throw error;
            }
            this.check();
          }
          this.provider = provider;
          try {
            for (const watch of this.watches) this.bind(watch, provider);
          } catch (error) {
            this.provider = undefined;
            const failures = [error, ...this.unbind()];
            try {
              await provider.close?.();
            } catch (error) {
              failures.push(error);
            }
            if (failures.length > 1) {
              this.provider = provider;
              this.connectionFailure = new AggregateError(
                failures,
                "复制提供方订阅失败且清理未完成"
              );
              throw this.connectionFailure;
            }
            throw error;
          }
          if (this.replaced) {
            if (!this.managed) this.replaced = false;
            throw new ReplicaProviderSessionChanged("复制提供方已重绑，需重新核验远端水位");
          }
          return provider;
        })
        .finally(() => {
          if (this.opening === opening) this.opening = undefined;
        });
      this.opening = opening;
    }
    return this.opening;
  }
  private request<T>(body: (provider: Provider) => Promise<T>): Promise<T> {
    const task = (async () => {
      this.check();
      // 订阅可能在本机规划期间就已连接失败。首个传输请求必须观察同一次尝试。
      const attempt = this.watchAttempt;
      this.watchAttempt = undefined;
      if (attempt) await attempt;
      const provider = await this.open();
      this.check();
      if (this.provider !== provider || this.replaced || provider.isCurrent?.() === false)
        throw new ReplicaProviderSessionChanged("复制提供方已改变");
      const result = await body(provider);
      this.check();
      if (this.provider !== provider || provider.isCurrent?.() === false)
        throw new DOMException("复制提供方归属已变化，原请求不能交付", "AbortError");
      return result;
    })();
    this.pending.add(task);
    void task.finally(() => this.pending.delete(task)).catch(() => undefined);
    return task;
  }
  index(
    scope: string,
    receipt?: ReplicaIndexCursor,
    prefixes?: readonly string[],
    archivedDeletes?: (names: readonly string[]) => Promise<boolean>
  ) {
    return this.request(async provider =>
      provider.index?.(scope, receipt, prefixes, archivedDeletes)
    );
  }
  async ensureConnected(): Promise<void> {
    await this.request(async () => undefined);
  }
  async guardArchiveJoin() {
    await this.request(async provider => {
      if (provider.archive) throw new ReplicaProviderSessionChanged();
      await provider.guardArchiveJoin?.();
    });
  }
  async prepareArchiveActor(actor: string) {
    await this.request(async provider => provider.prepareArchiveActor?.(actor));
  }
  get checkRound(): ReplicaObjectProvider["checkRound"] {
    return this.provider?.checkRound
      ? input => this.request(async provider => provider.checkRound?.(input))
      : undefined;
  }
  get enrollArchive(): ReplicaObjectProvider["enrollArchive"] {
    return this.provider?.enrollArchive
      ? input =>
          this.request(async provider => {
            if (!provider.enrollArchive) throw new ReplicaProviderSessionChanged();
            return provider.enrollArchive(input);
          })
      : undefined;
  }
  get acknowledgeArchive(): ReplicaObjectProvider["acknowledgeArchive"] {
    return this.provider?.acknowledgeArchive
      ? input => this.request(async provider => provider.acknowledgeArchive?.(input))
      : undefined;
  }
  get archive(): ReplicaObjectProvider["archive"] {
    return this.provider?.archive
      ? command => this.request(async provider => provider.archive?.(command))
      : undefined;
  }
  get pruneCursor(): ReplicaObjectProvider["pruneCursor"] {
    return this.provider?.pruneCursor
      ? (scope, receipt, names) =>
          this.request(async provider => provider.pruneCursor?.(scope, receipt, names))
      : undefined;
  }
  getListed(name: string) {
    return this.request(provider => provider.getListed?.(name) ?? provider.get(name));
  }
  get proveObject(): ReplicaObjectProvider["proveObject"] {
    return this.provider?.proveObject
      ? (name, nonce) => this.request(async provider => provider.proveObject?.(name, nonce) ?? null)
      : undefined;
  }
  get proveObjects(): ReplicaObjectProvider["proveObjects"] {
    return this.provider?.proveObjects
      ? challenges => this.request(async provider => provider.proveObjects?.(challenges) ?? null)
      : undefined;
  }
  get(name: string): Promise<Uint8Array | undefined> {
    return this.request(provider => provider.get(name));
  }
  putImmutable(name: string, bytes: Uint8Array): Promise<void> {
    return this.request(provider => provider.putImmutable(name, bytes));
  }
  listAll(prefix: string) {
    return this.request(async provider => provider.listAll?.(prefix));
  }
  captureListingCheck() {
    const owner = this.provider;
    return () =>
      this.request(async provider => {
        if (provider !== owner) throw new ReplicaProviderSessionChanged("列举期间会话已重绑");
      });
  }
  list(prefix: string, after?: string) {
    return this.request(provider => provider.list(prefix, after));
  }
  get changes(): ReplicaObjectProvider["changes"] {
    return this.provider?.changes
      ? (prefix, cursor) =>
          this.request(provider => {
            const changes = provider.changes;
            if (!changes) throw new Error("复制提供方的增量游标能力已变化");
            return changes.call(provider, prefix, cursor);
          })
      : undefined;
  }
  get deleteObjects(): ReplicaObjectProvider["deleteObjects"] {
    return this.provider?.deleteObjects
      ? names => {
          const requested = replicaDeletionNames(names);
          return this.request(async provider => {
            if (!provider.deleteObjects) throw new Error("REPLICA_DELETE_UNSUPPORTED");
            return readReplicaDeletedObjects(await provider.deleteObjects(requested), requested);
          });
        }
      : undefined;
  }
  watch(
    prefix: string,
    changed: () => void,
    state?: (value: ReplicaWatchState) => void
  ): () => void {
    this.check();
    const watch: Watch = { prefix, changed, state };
    this.watches.add(watch);
    try {
      if (this.provider) this.bind(watch, this.provider);
      else {
        const attempt = this.watchAttempt ?? this.open();
        if (!this.pending.size) this.watchAttempt = attempt;
        void attempt.then(
          () => {
            if (this.watchAttempt === attempt) this.watchAttempt = undefined;
          },
          () => {
            if (!this.closed && this.watches.has(watch)) state?.("disconnected");
          }
        );
      }
    } catch (error) {
      this.watches.delete(watch);
      throw error;
    }
    return () => {
      this.watches.delete(watch);
      if (!this.watches.size) this.watchAttempt = undefined;
      const stop = watch.stop;
      watch.stop = undefined;
      try {
        stop?.();
      } catch (error) {
        this.cleanupFailures.push(error);
        throw error;
      }
    };
  }
  pause(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = Promise.resolve().then(async () => {
      this.controller.abort();
      const failures = this.unbind();
      this.watches.clear();
      this.watchAttempt = undefined;
      await Promise.allSettled([...this.pending, this.opening]);
      const provider = this.provider;
      this.provider = undefined;
      try {
        await provider?.close?.();
      } catch (error) {
        failures.push(error);
      }
      failures.push(...this.cleanupFailures);
      if (failures.length) throw new AggregateError(failures, "复制提供方清理未完成");
    });
    return this.closing;
  }
  async resume(): Promise<void> {
    if (this.permanent) throw new DOMException("复制提供方会话已关闭", "AbortError");
    await this.closing;
    if (this.permanent) throw new DOMException("复制提供方会话已关闭", "AbortError");
    if (!this.closed) return;
    this.controller = new AbortController();
    this.closing = undefined;
    this.closed = false;
  }
  close(): Promise<void> {
    this.permanent = true;
    return this.pause();
  }
}
