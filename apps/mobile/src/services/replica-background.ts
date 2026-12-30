import {
  replicaDiagnosticError,
  type ReplicaDiagnostics,
} from "@tau/database-replication/diagnostics";
import type { ReplicaCollectionTarget } from "@tau/database-replication/main/registration";
import type { ReplicaSyncConfiguration } from "@tau/database-replication/schedule";
import type { ReplicationStatus } from "@tau/database-replication/transport";
import type { RendererSyncRegistry } from "@tau/plugins/provider-host";
import {
  assertContentWriteContext,
  captureContentWriteContext,
  type ContentWriteContext,
} from "./content-write-context";
import { closeBeforeLibraryReplacement, databaseReplacementState } from "./database-runtime";
import { isMobileForeground } from "./mobile-lifecycle";
import type { MobileReplicaHost } from "./replica-host";

type Stop = () => Promise<void>;
export interface ReplicaBackgroundSource {
  subscribe(check: () => void): Promise<() => void>;
  connect(check: () => void, signal: AbortSignal): Promise<Stop | undefined>;
}
export interface ReplicaBackgroundLease {
  readonly ready: Promise<void>;
  readonly closed: boolean;
  close(): Promise<void>;
}

/** 新作用域等待旧宿主排空；迟到准备的资源也由原作用域释放。 */
export class MobileReplicaBackground {
  private current: ReplicaBackgroundLease | undefined;
  open(source: ReplicaBackgroundSource): ReplicaBackgroundLease {
    const before = this.current?.close() ?? Promise.resolve();
    let disposed = false;
    const controller = new AbortController();
    let unsubscribe: (() => void) | undefined;
    let disconnect: Stop | undefined;
    let disconnecting: Promise<void> | undefined;
    let closing: Promise<void> | undefined;
    const errors: unknown[] = [];
    const check = () => {
      if (disposed) throw new Error("DATABASE_REPLACED: 同步后台作用域已释放");
    };
    const stopNotices = () => {
      const stop = unsubscribe;
      unsubscribe = undefined;
      try {
        stop?.();
      } catch (error) {
        errors.push(error);
      }
    };
    const stopConnection = () => {
      if (!disconnect) return Promise.resolve();
      if (!disconnecting) {
        try {
          disconnecting = disconnect();
        } catch (error) {
          disconnecting = Promise.reject(error);
        }
        void disconnecting.catch(() => undefined);
      }
      return disconnecting;
    };
    const ready = (async () => {
      await before;
      check();
      unsubscribe = await source.subscribe(check);
      check();
      disconnect = await source.connect(check, controller.signal);
      check();
    })();
    void ready.catch(() => undefined);
    const lease: ReplicaBackgroundLease = {
      ready,
      get closed() {
        return disposed;
      },
      close: () => {
        disposed = true;
        controller.abort();
        stopNotices();
        void stopConnection().catch(() => undefined);
        closing ??= (async () => {
          try {
            await before;
          } catch (error) {
            errors.push(error);
          }
          await ready.catch(() => undefined);
          stopNotices();
          try {
            await stopConnection();
          } catch (error) {
            errors.push(error);
          }
          if (errors.length)
            throw new AggregateError(errors, "REPLICA_BACKGROUND_CLOSE_FAILED: 原同步会话尚未排空");
          if (this.current === lease) this.current = undefined;
        })();
        return closing;
      },
    };
    this.current = lease;
    return lease;
  }
}

const background = new MobileReplicaBackground();
interface BackgroundOwner {
  readonly database: string;
  readonly version: number;
  context?: ContentWriteContext;
  lease?: ReplicaBackgroundLease;
  diagnostics?: ReplicaDiagnostics;
  host?: MobileReplicaHost;
  startup?: "preparing" | "upgrading";
  status: ReplicationStatus;
}
let owner: BackgroundOwner | undefined;
const startupListeners = new Set<() => void>();
export function subscribeMobileReplicaStartup(listener: () => void) {
  startupListeners.add(listener);
  return () => {
    startupListeners.delete(listener);
  };
}
export function mobileReplicaStartup(database: string | null, version: number) {
  return owner?.database === database && owner.version === version && !owner.lease?.closed
    ? owner.startup
    : undefined;
}
function setStartup(current: BackgroundOwner, startup?: BackgroundOwner["startup"]) {
  if (owner !== current) return;
  current.startup = startup;
  for (const listener of startupListeners) listener();
}
function ownsContext(current: BackgroundOwner, context: ContentWriteContext) {
  return (
    current.database === context.database &&
    current.version === context.version &&
    (!current.context || current.context.generation === context.generation)
  );
}
export function mobileReplicaDiagnosticContext(context: ContentWriteContext) {
  assertContentWriteContext(context);
  return owner && ownsContext(owner, context) ? owner.diagnostics?.context() : undefined;
}
export function mobileReplicaBackgroundDiagnostics(context: ContentWriteContext) {
  assertContentWriteContext(context);
  return owner && ownsContext(owner, context) ? owner.diagnostics?.snapshot() : undefined;
}
const progressListeners = new Set<
  (context: ContentWriteContext, status: ReplicationStatus) => void
>();
export function subscribeMobileReplicaProgress(
  listener: (context: ContentWriteContext, status: ReplicationStatus) => void
) {
  progressListeners.add(listener);
  return () => {
    progressListeners.delete(listener);
  };
}
export function canPrepareReplicaChanges(database: string): boolean {
  return (
    owner?.database === database && !owner.lease?.closed && !!owner.host?.canPrepareInBackground
  );
}
export function mobileReplicaBackgroundStatus(context: ContentWriteContext): ReplicationStatus {
  assertContentWriteContext(context);
  return owner && ownsContext(owner, context)
    ? (owner.host?.status ?? owner.status)
    : { phase: "stopped" };
}
export async function pauseForSpaceOptimization(context: ContentWriteContext) {
  assertContentWriteContext(context);
  const current = owner;
  await current?.lease?.ready;
  const check = () => {
    assertContentWriteContext(context);
    if (current !== owner || (current && (!ownsContext(current, context) || current.lease?.closed)))
      throw Error("SPACE_REPLACED");
  };
  check();
  if (current?.status.phase === "error" && !current.host) throw Error("SPACE_BUSY");
  const restore = await current?.host?.pauseForOptimization();
  return async () => {
    check();
    await restore?.();
    check();
    if (current?.host?.status.phase === "error") throw Error("SPACE_RESUME_FAILED");
  };
}
export async function mobileArchivePairing(context: ContentWriteContext) {
  assertContentWriteContext(context);
  const current = owner;
  if (!current || !ownsContext(current, context) || current.lease?.closed) return;
  const archive = await current.host?.archivePairing();
  assertContentWriteContext(context);
  if (current !== owner || current.lease?.closed) throw new Error("DATABASE_REPLACED");
  return archive;
}
export async function refreshMobileReplicaLocalStatus(context: ContentWriteContext): Promise<void> {
  assertContentWriteContext(context);
  const current = owner;
  if (current && ownsContext(current, context)) await current.host?.refreshLocalStatus();
  assertContentWriteContext(context);
}
export async function configureMobileReplicaBackground(
  context: ContentWriteContext,
  value: ReplicaSyncConfiguration
): Promise<void> {
  assertContentWriteContext(context);
  const current = owner;
  if (current && ownsContext(current, context)) await current.host?.applySyncConfiguration(value);
  assertContentWriteContext(context);
}
export async function syncMobileReplicaBackgroundNow(
  context: ContentWriteContext,
  approved?: readonly string[]
): Promise<void> {
  assertContentWriteContext(context);
  const current = owner;
  if (!current || !ownsContext(current, context) || !current.host || current.lease?.closed)
    throw new Error("REPLICA_CLOSED");
  await current.host.syncNow(approved);
  assertContentWriteContext(context);
  if (current !== owner || current.lease?.closed) throw new Error("DATABASE_REPLACED");
}
export async function restoreMissingMobileSession(database: string, id: string) {
  const current = owner;
  if (!current?.context || current.database !== database || current.lease?.closed) return false;
  assertContentWriteContext(current.context);
  const restored = await current.host?.restoreMissingSession(id);
  assertContentWriteContext(current.context);
  return restored && owner === current && !current.lease?.closed;
}
export async function resolveMobileReplicaResource(
  context: ContentWriteContext,
  reference: string
) {
  assertContentWriteContext(context);
  const current = owner;
  if (!current || !ownsContext(current, context) || current.lease?.closed) return;
  const path = await current.host?.resolveResource(reference);
  assertContentWriteContext(context);
  if (owner !== current || current.lease?.closed) throw new Error("DATABASE_REPLACED");
  return path;
}
export async function stopMobileReplicaBackground(context: ContentWriteContext) {
  assertContentWriteContext(context);
  const current = owner;
  if (current && ownsContext(current, context)) await current.lease?.close();
  assertContentWriteContext(context);
}
export async function rejoinMobileReplicaDevice(
  context: ContentWriteContext,
  pairing: string,
  check: () => void
) {
  const current = owner;
  if (!current?.host || !ownsContext(current, context)) throw new Error("REPLICA_CLOSED");
  const validate = () => {
    check();
    if (owner !== current || current.lease?.closed) throw new Error("DATABASE_REPLACED");
  };
  const prepared = await current.host.rejoin(pairing, validate);
  validate();
  return prepared;
}
export async function retireMobileReplicaDevice(context: ContentWriteContext, actor: string) {
  assertContentWriteContext(context);
  const current = owner;
  if (!current || !ownsContext(current, context) || current.lease?.closed || !current.host)
    throw new Error("REPLICA_PEER_UNAVAILABLE");
  await current.host.retireDevice(actor, () => {
    assertContentWriteContext(context);
    if (owner !== current || current.lease?.closed) throw new Error("DATABASE_REPLACED");
  });
  assertContentWriteContext(context);
  if (owner !== current || current.lease?.closed) throw new Error("DATABASE_REPLACED");
}
export async function cancelMobileReplicaCollection(
  context: ContentWriteContext,
  id: string,
  target?: ReplicaCollectionTarget
) {
  assertContentWriteContext(context);
  const current = owner;
  if (!current || !ownsContext(current, context) || current.lease?.closed || !current.host)
    throw new Error("REPLICA_RESOURCE_GC_UNAVAILABLE");
  await current.host.cancelCollection(
    id,
    () => {
      assertContentWriteContext(context);
      if (owner !== current || current.lease?.closed) throw new Error("DATABASE_REPLACED");
    },
    target
  );
  assertContentWriteContext(context);
  if (owner !== current || current.lease?.closed) throw new Error("DATABASE_REPLACED");
}
function loadReplicaModules() {
  return Promise.all([
    import("./replica-registration"),
    import("./replica-registration-storage"),
    import("./replica-host"),
    import("../app/plugins/replica"),
  ]);
}

export function startMobileReplicaBackground(
  database: string,
  registry?: RendererSyncRegistry,
  preparation?: () => import("./replica-host").ReplicaContentPreparation | undefined
): ReplicaBackgroundLease {
  const currentOwner: BackgroundOwner = {
    database,
    version: databaseReplacementState(database).version,
    status: { phase: "stopped" },
  };
  let context: ContentWriteContext | undefined;
  const started = performance.now();
  const report = (
    stage:
      | "upgrading"
      | "upgraded"
      | "waiting-provider"
      | "restoring"
      | "no-host"
      | "bound"
      | "failed",
    error?: unknown
  ) => {
    console.info(
      "[replica:background]",
      JSON.stringify({
        stage,
        foreground: isMobileForeground(),
        elapsedMs: Math.round(performance.now() - started),
        errorCode:
          stage === "failed"
            ? replicaDiagnosticError(typeof error === "string" ? new Error(error) : error)
            : undefined,
      })
    );
  };
  const lease = background.open({
    async subscribe(check) {
      context = await captureContentWriteContext(database);
      check();
      currentOwner.context = context;
      const { subscribeReplicaNotices } = await import("./replica-notices");
      check();
      assertContentWriteContext(context);
      return subscribeReplicaNotices(context);
    },
    async connect(check, signal) {
      if (!context) throw new Error("DATABASE_REPLACED: 同步后台尚未取得资料库上下文");
      const current = context;
      const active = () => {
        check();
        assertContentWriteContext(current);
      };
      const { resumeMobileReplicaUpgrade } = await import("./replica-upgrade");
      active();
      await resumeMobileReplicaUpgrade(current, active, signal, () => {
        report("upgrading");
        setStartup(currentOwner, "upgrading");
      });
      active();
      if (currentOwner.startup === "upgrading") {
        report("upgraded");
        setStartup(currentOwner, "preparing");
      }
      if (!registry) {
        report("waiting-provider");
        // 插件启动期间预载同步代码，登记与网络仍等待当前资料库的提供方就绪。
        void loadReplicaModules().catch(() =>
          console.warn("[replica] 同步模块预载未完成，就绪时重试")
        );
        return;
      }
      report("restoring");
      const [
        { restoreMobileReplicaRegistration },
        { mobileReplicaRegistrations },
        { bindMobileReplicaLifecycle },
        { openMobileReplicaProvider, supportsReplicaBackground },
      ] = await loadReplicaModules();
      active();
      const host = await restoreMobileReplicaRegistration({
        preparation,
        context: current,
        registrations: mobileReplicaRegistrations,
        check: active,
        supportsBackground: id => supportsReplicaBackground(registry, id),
        provider: (registration, signal, checkSession, workId) =>
          openMobileReplicaProvider(registry, registration, signal, checkSession, { workId }),
      });
      if (!host) {
        report("no-host");
        return;
      }
      try {
        active();
      } catch (error) {
        await host.close();
        throw error;
      }
      const unsubscribe = host.onStatus(status => {
        if (owner === currentOwner && !lease.closed) {
          currentOwner.status = status;
          for (const listener of progressListeners) listener(current, status);
        }
      });
      currentOwner.status = host.status;
      currentOwner.diagnostics = host.diagnostics;
      currentOwner.host = host;
      let stopCaptured: (() => void) | undefined;
      let wakeTimer: ReturnType<typeof setTimeout> | undefined;
      let stopWaiting: (() => void) | undefined;
      const clearWake = () => {
        clearTimeout(wakeTimer);
        wakeTimer = undefined;
        stopWaiting?.();
        stopWaiting = undefined;
      };
      const wake = (preparedSince?: number) => {
        clearWake();
        if (!lease.closed && owner === currentOwner) host.localCommitted(preparedSince);
      };
      const captured = () => {
        if (lease.closed || owner !== currentOwner) return;
        if (!preparation || !isMobileForeground() || host.status.phase === "syncing") return wake();
        if (wakeTimer !== undefined) return;
        const since = Date.now();
        // 原生提交事件可能先于正文保存回执。让正文和紧随其后的历史、资源一起进入捕获。
        wakeTimer = setTimeout(() => {
          const work = preparation();
          if (!work?.subscribe || !work.pending()) return wake();
          host.preparingLocalCommit();
          // 连续编辑仍在生成清单时给当前任务一次收尾机会，缺件或失败不延长等待。
          wakeTimer = setTimeout(() => {
            if (work.running?.()) wakeTimer = setTimeout(wake, 2000);
            else wake();
          }, 2000);
          stopWaiting = work.subscribe(() => {
            if (!work.pending()) wake(since);
          });
        }, 32);
      };
      try {
        const { subscribeReplicaCaptured } = await import("./replica-notices");
        active();
        stopCaptured = await subscribeReplicaCaptured(current, captured);
        active();
      } catch (error) {
        clearWake();
        stopCaptured?.();
        unsubscribe();
        await host.close();
        throw error;
      }
      const stop = bindMobileReplicaLifecycle(host);
      report("bound");
      return async () => {
        clearWake();
        stopCaptured?.();
        try {
          await stop();
        } finally {
          unsubscribe();
        }
      };
    },
  });
  currentOwner.lease = lease;
  owner = currentOwner;
  setStartup(currentOwner, "preparing");
  const unregister = closeBeforeLibraryReplacement(database, async () => {
    await lease.close();
    unregister();
  });
  const close = lease.close;
  lease.close = async () => {
    const closing = close();
    setStartup(currentOwner);
    await closing;
    unregister();
    if (owner === currentOwner) owner = undefined;
  };
  void lease.ready
    .catch(error => {
      if (!lease.closed && owner === currentOwner) {
        currentOwner.status = {
          phase: "error",
          error: error instanceof Error ? error.message : String(error),
        };
        report("failed", error);
      }
    })
    .finally(() => setStartup(currentOwner));
  return lease;
}
