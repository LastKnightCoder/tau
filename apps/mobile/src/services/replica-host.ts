import {
  replicaArchivePin,
  replicaArchiveScope,
} from "@tau/database-replication/archive-coordinator";
import { assertReplicaRejoinPairing } from "@tau/database-replication/registration";
import {
  isReplicaDeviceUnregistered,
  replicaDeviceRetired,
  replicaDeviceUnregistered,
} from "@tau/database-replication/progress";
import { ReplicaDiagnostics } from "@tau/database-replication/diagnostics";
import { ReplicaFactGcChannel } from "@tau/database-replication/fact-gc-channel";
import { replicaHistoryGcPorts } from "@tau/database-replication/main/history-gc-endpoint";
import type { ReplicaCollectionTarget } from "@tau/database-replication/main/registration";
import { ReplicaProviderSession } from "@tau/database-replication/provider-session";
import { ReplicaResourceGcChannel } from "@tau/database-replication/resource-gc-channel";
import {
  replicaLocalFactGcPlanPages,
  replicaLocalResourceGcPlanPages,
} from "@tau/database-replication/resource-gc-fence";
import {
  defaultReplicaSyncConfiguration,
  readReplicaSyncConfiguration,
  replicaResourceBackoff,
  replicaSyncRetryMilliseconds,
  type ReplicaSyncConfiguration,
  type ReplicaSyncConfigurationPort,
} from "@tau/database-replication/schedule";
import {
  AutomaticReplicaSync,
  runReplicaCollectionControl,
  type ReplicaDataScope,
  type ReplicaObjectProvider,
  type ReplicationStatus,
} from "@tau/database-replication/transport";
import {
  isMobileForeground,
  observeMobileLifecycle,
  startBackgroundTask,
} from "./mobile-lifecycle";
import { bindMobileReplicaWork, isIosReplicaHost, type ReplicaWorkOutcome } from "./replica-work";
import type { MobileCaptureScope, ReplicaInvoke } from "./replica-capture";
import { MobileReplicaResources } from "./replica-resources";
import { mobilePdfSessionSync, type SessionObservations } from "./replica-session-preparation";
import {
  buildMobileLocalReplay,
  mobileReplicaArchive,
  createMobileReplicaWorker,
  prepareOfflineCaptures,
} from "./replica-worker/endpoint";
import type { WorkerReplicaOptions } from "./replica-worker/protocol";

type MobileReplicaProvider = ReplicaObjectProvider & { close?(): Promise<void> };
export interface ReplicaContentPreparation {
  pending(): boolean;
  running?(): boolean;
  subscribe?(listener: () => void): () => void;
  flush(check: () => void): Promise<void>;
}
export interface MobileReplicaRegistration {
  readonly pairingRequired?: boolean;
  readonly preparation?: () => ReplicaContentPreparation | undefined;
  readonly uploadPolicy?: import("@tau/database-replication/resource-sync-page").ReplicaUploadPolicy;
  readonly schedule?: ReplicaSyncConfigurationPort;
  readonly canIdlePrefetch?: () => boolean;
  readonly pendingLocal?: (scope: MobileCaptureScope) => Promise<boolean>;
  readonly scope: MobileCaptureScope;
  readonly options: WorkerReplicaOptions;
  readonly schemaRevision: number;
  readonly dataScope?: ReplicaDataScope;
  readonly pollMilliseconds?: number;
  readonly supportsBackground?: () => boolean;
  readonly provider: (
    signal: AbortSignal,
    check: () => void,
    task: { readonly workId?: string }
  ) => Promise<MobileReplicaProvider>;
  readonly enabled?: () => Promise<boolean>;
  readonly ready?: () => Promise<void>;
  readonly rejoin?: (
    pairing: string,
    signal: AbortSignal,
    check: () => void
  ) => ReturnType<typeof import("./replica-actor-replacement").rejoinMobileReplicaActor>;
}
interface Session {
  readonly worker: Awaited<ReturnType<typeof createMobileReplicaWorker>>;
  readonly sync: AutomaticReplicaSync;
  readonly provider: ReplicaProviderSession;
  readonly unsubscribe: () => void;
  readonly resources?: MobileReplicaResources;
  readonly collection?: ReplicaResourceGcChannel;
  readonly historyCollection?: ReplicaFactGcChannel;
  closing?: Promise<void>;
  suspended?: Promise<void>;
}

/** 已就绪的会话可以在后台接续，显式暂停和切库直接释放。 */
export class MobileReplicaHost {
  readonly diagnostics: ReplicaDiagnostics;
  private queue: Promise<unknown> = Promise.resolve();
  private session: Session | undefined;
  private controller: AbortController | undefined;
  private opening?: { suspended: boolean };
  private wanted = false;
  private closed = false;
  private generation = 0;
  private state: ReplicationStatus = { phase: "stopped" };
  private listeners = new Set<(status: ReplicationStatus) => void>();
  private registration: MobileReplicaRegistration;
  private recovering?: Promise<unknown>;
  private pairingRequired: boolean;
  private deviceUnregistered = false;
  private recoveryTimer?: ReturnType<typeof setTimeout>;
  private localTimer?: ReturnType<typeof setTimeout>;
  private localReplay?: string;
  private replayCheckedThrough = 0n;
  private replayRetryAfter = 0;
  private replayTask?: Promise<void>;
  private localController?: AbortController;
  private sessionObservations: SessionObservations = { persistent: true };
  private background?: ReturnType<typeof startBackgroundTask> & {
    system: boolean;
    task: { workId?: string };
    handoff?: {
      state: "pending" | "visible" | "approved";
      released: Promise<void>;
      release: () => void;
    };
    drain?: string;
  };
  private configuration: ReplicaSyncConfiguration = defaultReplicaSyncConfiguration;
  private lastForeground = Number.NEGATIVE_INFINITY;
  private configurationRevision = 0;
  private initialized: boolean;
  private systemReady = false;
  private transferPending = false;
  private retryState?: ReturnType<AutomaticReplicaSync["retryState"]>;
  constructor(
    registration: MobileReplicaRegistration,
    private readonly check: () => void,
    private readonly transport?: ReplicaInvoke
  ) {
    this.initialized = registration.options.bootstrap === undefined;
    this.pairingRequired = registration.pairingRequired === true;
    this.diagnostics = new ReplicaDiagnostics({
      source: registration.scope.configuration.sourceId,
      epoch: registration.scope.configuration.epoch,
      actor: registration.scope.configuration.actor,
    });
    this.registration = {
      ...registration,
      scope: structuredClone(registration.scope),
      options: structuredClone(registration.options),
      dataScope: registration.dataScope && structuredClone(registration.dataScope),
    };
    if (!Number.isSafeInteger(registration.schemaRevision) || registration.schemaRevision < 1)
      throw new Error("复制schema代次无效");
    const poll = registration.pollMilliseconds ?? defaultReplicaSyncConfiguration.pollIntervalMs;
    if (!Number.isSafeInteger(poll) || poll < 100 || poll > 2_147_483_647)
      throw new Error("复制轮询间隔无效");
  }
  private get supportsBackground() {
    return this.registration.supportsBackground?.() === true;
  }
  private get allowsAutomaticBackground(): boolean {
    return (
      this.supportsBackground &&
      this.configuration.autoSyncEnabled &&
      !this.closed &&
      !this.pairingRequired &&
      !this.deviceUnregistered &&
      !this.optimizing
    );
  }
  get systemWorkEnabled(): boolean {
    return this.systemReady && this.allowsAutomaticBackground;
  }
  get canProtectOpening(): boolean {
    return (
      !!this.opening &&
      /Android/i.test(globalThis.navigator?.userAgent ?? "") &&
      !this.session &&
      !this.controller?.signal.aborted &&
      !this.background?.system &&
      !this.recovering &&
      this.allowsAutomaticBackground
    );
  }
  get systemUploadPending(): boolean {
    return (
      this.transferPending ||
      !!this.state.pendingLocal ||
      !!this.registration.preparation?.()?.pending()
    );
  }
  onPreparationChanged(listener: () => void) {
    return this.registration.preparation?.()?.subscribe?.(listener);
  }
  get needsBackgroundTime(): boolean {
    if (
      !this.supportsBackground ||
      this.background?.system ||
      !this.session ||
      this.session.closing ||
      this.session.suspended
    )
      return false;
    if (this.state.activeTrigger === "manual") return this.state.phase === "syncing";
    return (
      this.systemWorkEnabled &&
      (this.state.phase === "syncing" ||
        !!this.state.pendingLocal ||
        !!this.registration.preparation?.()?.pending())
    );
  }
  async expireBackgroundTime(): Promise<void> {
    if (this.background && !this.background.system) await this.pause();
  }
  get backgroundDrain(): string | undefined {
    if (this.canProtectOpening && this.background && Date.now() < this.background.until)
      return this.background.drain;
    return this.systemWorkEnabled && this.canPrepareInBackground
      ? this.background?.drain
      : undefined;
  }
  beginAndroidBackgroundTurn(): void {
    // Activity 快速恢复又隐藏时，WebView 可能始终不可见。新时段须重新取得服务确认。
    if (this.background?.until !== Infinity || isMobileForeground()) return;
    const period = this.startBackgroundPeriod(undefined, undefined, Date.now());
    this.session?.sync.setBackgroundDeadline(period.until);
  }
  setBackgroundRealtime(active: boolean): void {
    const period = this.background;
    if (!period?.drain || isMobileForeground()) return;
    if (!active) {
      if (period.until === Infinity)
        void this.pause().catch(error => this.diagnostics.changed("lifecycle", "stop", {}, error));
      return;
    }
    if (!this.backgroundDrain || period.until === Infinity) return;
    // 原生服务持有本次时段，系统超时或服务撤销时由原生层先关闭网络。
    period.cancel();
    period.until = Infinity;
    this.session?.sync.setBackgroundDeadline(period.until);
  }
  endIosGrace(): void {
    if (this.background?.until !== Infinity || isMobileForeground()) return;
    // UIKit 归还时间后仍沿用首次隐藏的截止时间。
    const period = this.startBackgroundPeriod();
    this.session?.sync.setBackgroundDeadline(period.until);
  }
  takeOverRefresh(id: string): void {
    const period = this.background;
    if (
      !period?.handoff ||
      period.task.workId !== id ||
      !this.systemWorkEnabled ||
      Date.now() >= period.until
    )
      return;
    if (period.handoff.state !== "visible") {
      period.handoff.state = "approved";
      return;
    }
    if (!isMobileForeground()) return;
    // 已发请求由原生层接续，新请求从此使用普通同步身份。
    period.task.workId = undefined;
    this.cancelBackgroundRelease();
  }
  get canPrepareInBackground(): boolean {
    return (
      this.supportsBackground &&
      !this.deviceUnregistered &&
      !!this.background &&
      Date.now() < this.background.until &&
      this.wanted &&
      !this.closed &&
      !!this.session &&
      !this.session.closing &&
      !this.session.suspended &&
      (this.configuration.autoSyncEnabled || this.session.sync.status.activeTrigger === "manual")
    );
  }
  async archivePairing() {
    if (this.deviceUnregistered) throw new Error(replicaDeviceUnregistered);
    const session = this.session;
    if (!session?.provider.archive) return;
    const peer = session.sync.status.peers?.devices.find(device => device.current);
    if (peer?.state !== "active" || !peer.watermark?.settled || this.pairingRequired)
      throw new Error("REPLICA_PAIRING_NOT_READY");
    const scope = replicaArchiveScope(peer.watermark);
    const pin = await replicaArchivePin(session.provider, scope);
    this.check();
    if (session !== this.session || session.closing || this.pairingRequired)
      throw new Error("REPLICA_PAIRING_NOT_READY");
    if (this.deviceUnregistered) throw new Error(replicaDeviceUnregistered);
    return pin;
  }
  get status() {
    const collection = this.session?.collection;
    return {
      ...this.state,
      ...(this.pairingRequired ? { phase: "error" as const, error: replicaDeviceRetired } : {}),
      ...(this.deviceUnregistered
        ? {
            phase: "error" as const,
            error: replicaDeviceUnregistered,
            retryAt: undefined,
            retryError: undefined,
          }
        : {}),
      pendingLargeUploads: this.session?.resources?.pendingLargeUploads,
      ...(this.session?.historyCollection
        ? {
            historyCollection: {
              canPlan: false,
              canExecute: false,
              plans: this.session.historyCollection.status,
            },
          }
        : {}),
      ...(collection
        ? {
            collection: {
              canPlan: false,
              canExecute: false,
              plans: collection.status,
            },
          }
        : {}),
    };
  }
  cancelCollection(
    id: string,
    check: () => void = () => undefined,
    target?: ReplicaCollectionTarget
  ): Promise<void> {
    return this.exclusive(async () => {
      this.check();
      const session = this.session;
      const collection = target === "history" ? session?.historyCollection : session?.collection;
      if (!session || !collection || session.closing || !this.wanted)
        throw new Error("REPLICA_RESOURCE_GC_UNAVAILABLE");
      await session.sync.maintain(context =>
        collection.cancel(id, () => {
          context.check();
          check();
          this.check();
          if (this.session !== session || !this.wanted || session.closing)
            throw new Error("REPLICA_CLOSED");
        })
      );
    });
  }
  retireDevice(actor: string, check: () => void = () => undefined): Promise<void> {
    return this.exclusive(async () => {
      this.check();
      const session = this.session;
      if (
        !session ||
        session.closing ||
        !this.wanted ||
        actor === this.registration.scope.configuration.actor
      )
        throw new Error("REPLICA_PEER_UNAVAILABLE");
      await session.sync.retireDevice(actor, () => {
        check();
        this.check();
        if (this.session !== session || !this.wanted || session.closing)
          throw new Error("REPLICA_CLOSED");
      });
      this.check();
    });
  }
  async restoreMissingSession(id: string) {
    const scope = this.registration.scope;
    const check = () => {
      this.check();
      if (this.closed || this.optimizing || this.registration.scope !== scope)
        throw new Error("REPLICA_CLOSED");
    };
    check();
    return mobilePdfSessionSync(scope, check, this.transport, this.diagnostics, reference =>
      this.resolveResource(reference)
    ).restoreMissing(id);
  }
  async resolveResource(reference: string) {
    this.check();
    const session = this.session;
    if (!session?.resources || session.suspended) return;
    const path = await session.resources.resolve(reference);
    this.check();
    if (this.session !== session || session.closing) throw new Error("DATABASE_REPLACED");
    return path;
  }
  onStatus(listener: (status: ReplicationStatus) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private publish(status: ReplicationStatus) {
    // 暂停提供方和系统唤醒，保留本机队列，不把未登记设备当成已移除的设备。
    if (
      !this.deviceUnregistered &&
      status.phase === "error" &&
      isReplicaDeviceUnregistered(status.error)
    ) {
      this.deviceUnregistered = true;
      void this.session?.provider
        .pause()
        .catch(error => this.diagnostics.changed("lifecycle", "stop", {}, error));
    }
    // 暂停后状态不再包含附件进度，保留本轮尚未收尾的信号。
    if (status.phase !== "stopped" && this.session)
      this.transferPending =
        !!status.resources?.pending || status.phase === "syncing" || status.phase === "error";
    this.state = status;
    const snapshot = this.status;
    for (const listener of this.listeners)
      try {
        listener(snapshot);
      } catch (error) {
        this.diagnostics.changed("lifecycle", "summary", {}, error);
      }
  }
  private exclusive<T>(body: () => Promise<T>): Promise<T> {
    const task = this.queue.then(body);
    this.queue = task.catch(() => undefined);
    return task;
  }
  async rejoin(pairing: string, current: () => void) {
    current();
    if (
      this.background ||
      !isMobileForeground() ||
      this.closed ||
      !this.pairingRequired ||
      !this.registration.rejoin ||
      this.recovering
    )
      throw new Error("REPLICA_PEER_UNAVAILABLE");
    assertReplicaRejoinPairing(pairing, {
      ...this.registration.scope.configuration,
      schemaRevision: this.registration.schemaRevision,
    });
    const generation = this.generation;
    const check = () => {
      current();
      if (
        !this.wanted ||
        this.closed ||
        this.background ||
        !isMobileForeground() ||
        generation !== this.generation
      )
        throw new Error("REPLICA_CLOSED");
      this.check();
    };
    const task = this.exclusive(async () => {
      check();
      if (!this.registration.rejoin || !this.pairingRequired)
        throw new Error("REPLICA_PEER_UNAVAILABLE");
      await this.releaseSession();
      check();
      const controller = new AbortController();
      this.controller = controller;
      try {
        return await this.registration.rejoin(pairing.trim(), controller.signal, check);
      } finally {
        controller.abort();
        if (this.controller === controller) this.controller = undefined;
      }
    });
    this.recovering = task;
    try {
      const prepared = await task;
      check();
      return prepared;
    } finally {
      this.recovering = undefined;
    }
  }
  async readSyncConfiguration(): Promise<ReplicaSyncConfiguration> {
    return readReplicaSyncConfiguration(
      (await this.registration.schedule?.read()) ?? this.configuration
    );
  }
  async writeSyncConfiguration(value: ReplicaSyncConfiguration): Promise<ReplicaSyncConfiguration> {
    const config = readReplicaSyncConfiguration(value);
    const saved = (await this.registration.schedule?.write(config)) ?? config;
    this.check();
    await this.applySyncConfiguration(saved);
    return saved;
  }
  async applySyncConfiguration(value: ReplicaSyncConfiguration): Promise<void> {
    const protectOpening = this.canProtectOpening;
    this.configuration = readReplicaSyncConfiguration(value);
    this.configurationRevision++;
    if (this.configuration.autoSyncEnabled) this.cancelLocalPreparation();
    if (!this.configuration.autoSyncEnabled) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = undefined;
      if (
        this.background &&
        (protectOpening || this.background.system || this.background.until === Infinity)
      )
        return this.pause();
    }
    if (!this.session) this.publish(this.state);
    this.session?.resources?.configure(this.configuration.resourceDownloadMode);
    this.session?.sync.configure(this.configuration);
    if (this.configuration.autoSyncEnabled && this.wanted && !this.session)
      await this.openSession(false, false);
    else this.scheduleLocalPreparation();
  }
  private publishLocalPending(pendingLocal: boolean) {
    if (this.state.phase === "error" || this.state.phase === "syncing") {
      this.publish({ ...this.state, pendingLocal });
      return;
    }
    this.publish({ phase: pendingLocal ? "waiting" : "idle", pendingLocal });
  }
  async refreshLocalStatus(): Promise<void> {
    if (this.registration.pendingLocal) {
      const pendingLocal = await this.registration.pendingLocal(this.registration.scope);
      this.check();
      if (this.session) await this.session.sync.refreshPending(pendingLocal);
      else this.publishLocalPending(pendingLocal);
    } else await this.session?.sync.refreshPending();
  }
  // 收件检查也会触发原生捕获。正文和清单之间抢走半批会让下一次提交失去连续的核验依据。
  private async waitForContent(signal: AbortSignal): Promise<boolean> {
    if (
      !this.session ||
      this.background ||
      !this.wanted ||
      !isMobileForeground() ||
      this.state.phase !== "syncing" ||
      signal.aborted
    )
      return false;
    const work = this.registration.preparation?.();
    if (!work?.subscribe) return false;
    // 原生通知可能略早于保存回执，先让正文准备队列收到本次修改。
    if (!work.pending()) await new Promise<void>(resolve => setTimeout(resolve, 32));
    if (
      signal.aborted ||
      this.background ||
      work !== this.registration.preparation?.() ||
      !work.pending()
    )
      return false;
    await new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        unsubscribe?.();
        resolve();
      };
      const timer = setTimeout(done, 1200);
      signal.addEventListener("abort", done, { once: true });
      const unsubscribe = work.subscribe?.(() => {
        if (!work.pending()) done();
      });
    });
    return true;
  }
  preparingLocalCommit(): void {
    if (!this.closed && !this.background && this.wanted)
      void this.session?.sync.preparingLocalCommit().catch(() => undefined);
  }
  private scheduleLocalReplay(
    status: ReplicationStatus,
    worker: Session["worker"],
    check: () => void,
    signal: AbortSignal
  ) {
    const progress = status.archiveProgress;
    if (
      !progress ||
      progress.reason ||
      status.phase !== "idle" ||
      status.pendingLocal ||
      !status.peers?.verified ||
      this.session?.provider.archive ||
      (worker.endpoint.protocolEpoch ?? 1) >= 2 ||
      this.session?.worker !== worker ||
      this.replayTask ||
      performance.now() < this.replayRetryAfter ||
      this.background ||
      this.pairingRequired ||
      !isMobileForeground()
    )
      return;
    const through = Object.values(progress.candidate ?? progress.common).reduce(
      (sum, sequence) => sum + BigInt(sequence),
      0n
    );
    if (through - this.replayCheckedThrough < 5000n) return;
    const active = () => {
      check();
      if (
        this.session?.worker !== worker ||
        worker.closed ||
        this.background ||
        this.pairingRequired ||
        !this.wanted ||
        !isMobileForeground()
      )
        throw new DOMException("本机归档已暂停", "AbortError");
    };
    // 普通库的核验可以直接沿用当前事实，只有发布组会要求从历史重放。
    this.replayTask = worker.endpoint
      .rows("SELECT 1 AS present FROM replica_publications LIMIT 1")
      .then(async rows => {
        active();
        if (!rows.length) return;
        return buildMobileLocalReplay(
          this.registration.scope,
          this.registration.options,
          active,
          signal,
          this.diagnostics,
          this.transport
        );
      })
      .then(async cache => {
        active();
        if (cache) {
          await worker.setLocalReplay(cache);
          active();
          this.localReplay = cache;
        }
        // 完成检查但没有可用收益时，不为同一水位反复复制整库。暂时性失败仍可重试。
        this.replayCheckedThrough = through;
      })
      .catch(error => {
        if (!signal.aborted) this.diagnostics.changed("plan", "summary", {}, error);
      })
      .finally(() => {
        this.replayTask = undefined;
        if (!signal.aborted)
          this.replayRetryAfter = performance.now() + this.configuration.pollIntervalMs;
      });
  }
  private cancelLocalPreparation() {
    clearTimeout(this.localTimer);
    this.localController?.abort();
  }
  private scheduleLocalPreparation() {
    const generation = this.generation;
    const available = () =>
      this.wanted &&
      !this.closed &&
      !this.background &&
      !this.optimizing &&
      this.initialized &&
      !this.pairingRequired &&
      generation === this.generation &&
      (!!this.session ||
        !this.configuration.autoSyncEnabled ||
        globalThis.navigator?.onLine === false) &&
      isMobileForeground();
    if (!available()) return;
    // 给同一篇正文的保存和历史清单留出合并时间，手动同步和切库优先。
    clearTimeout(this.localTimer);
    this.localTimer = setTimeout(() => {
      void this.exclusive(async () => {
        if (!available()) return;
        if (this.state.phase === "syncing" || this.registration.preparation?.()?.running?.()) {
          this.scheduleLocalPreparation();
          return;
        }
        const controller = new AbortController();
        this.localController = controller;
        const check = () => {
          if (controller.signal.aborted || !available())
            throw new DOMException("本机整理已暂停", "AbortError");
          this.check();
        };
        try {
          if (this.registration.enabled && !(await this.registration.enabled())) return;
          check();
          if (this.session) await this.session.worker.verifyLocal(controller.signal);
          else
            await prepareOfflineCaptures(
              this.registration.scope,
              this.registration.options,
              check,
              controller.signal,
              this.diagnostics,
              this.transport
            );
          check();
          if (this.registration.pendingLocal) await this.refreshLocalStatus();
        } catch (error) {
          if (!controller.signal.aborted) throw error;
        } finally {
          this.localController = undefined;
        }
      }).catch(error => {
        if (available() && !(error instanceof DOMException && error.name === "AbortError"))
          this.diagnostics.changed("capture", "unconfirmed", {}, error);
      });
    }, 3000);
  }
  localCommitted(preparedSince?: number): void {
    this.check();
    this.cancelLocalPreparation();
    const { pendingLocal, scope } = this.registration;
    if (this.session)
      this.session.sync.localCommitted(
        preparedSince !== undefined && pendingLocal
          ? { since: preparedSince, pending: () => pendingLocal(scope) }
          : undefined
      );
    else this.publishLocalPending(true);
    this.scheduleLocalPreparation();
  }
  async syncNow(approved: readonly string[] = []): Promise<void> {
    // 确认资料库或附件期间可能已切走，只有调度器已启动的手动轮次能收尾。
    const generation = this.generation;
    const checkStart = () => {
      this.check();
      if (this.deviceUnregistered) throw new Error(replicaDeviceUnregistered);
      if (!isMobileForeground() || this.background || generation !== this.generation || this.closed)
        throw new DOMException("手动同步尚未启动，请回到前台重试", "AbortError");
    };
    checkStart();
    this.cancelLocalPreparation();
    if (this.pairingRequired) throw new Error(replicaDeviceRetired);
    if (approved.length) {
      const session = this.session;
      if (!session?.resources) throw new Error("REPLICA_CLOSED");
      await session.resources.approveLargeUploads(approved, () => {
        checkStart();
        if (this.session !== session) throw new Error("DATABASE_REPLACED");
      });
      checkStart();
    }
    const wanted = this.wanted;
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    try {
      await this.openSession(true, false);
      checkStart();
      if (!this.session) throw new Error("REPLICA_CLOSED");
      if (this.pairingRequired) throw new Error(replicaDeviceRetired);
      await this.session.sync.syncNow();
      if (!this.configuration.autoSyncEnabled && this.session?.sync.status.pendingLocal)
        await this.refreshLocalStatus();
    } finally {
      if (!wanted && generation === this.generation) await this.pause();
    }
  }
  private takeForeground(): boolean {
    if (
      !this.configuration.autoSyncEnabled ||
      !this.configuration.syncOnForeground ||
      Date.now() - this.lastForeground < 15_000
    )
      return false;
    this.lastForeground = Date.now();
    return true;
  }
  private optimizing = false;
  async pauseForOptimization() {
    if (this.optimizing || this.closed || this.status.phase === "syncing" || this.pairingRequired)
      throw Error("SPACE_BUSY");
    this.optimizing = true;
    const wanted = this.wanted;
    const restore = async () => {
      this.optimizing = false;
      if (this.closed) throw Error("SPACE_REPLACED");
      if (wanted && isMobileForeground()) await this.resume();
    };
    try {
      await this.pause();
      return restore;
    } catch (error) {
      await restore();
      throw error;
    }
  }
  private get canKeepIdleSession(): boolean {
    const session = this.session;
    return (
      !!this.background &&
      !this.background.system &&
      isIosReplicaHost() &&
      this.systemWorkEnabled &&
      !!session &&
      !session.closing &&
      !session.suspended &&
      !session.worker.closed &&
      session.sync.status.phase === "idle"
    );
  }
  resume(): Promise<void> {
    const period = this.background;
    if (period?.handoff && Date.now() < period.until) {
      const approved = period.handoff.state === "approved";
      period.handoff.state = "visible";
      if (approved && period.task.workId) this.takeOverRefresh(period.task.workId);
      // 可见性事件可能早于原生移交或撤销。两者都由当前任务的截止时间兜底。
      return period.handoff.released.then(() => {
        if (!this.closed && !this.background && isMobileForeground()) return this.resume();
      });
    }
    if (this.configuration.autoSyncEnabled && globalThis.navigator?.onLine !== false)
      this.cancelLocalPreparation();
    // iOS 挂起空闲页面后，网络时限可能已过，但原规划线程仍可复用。
    if (
      this.background &&
      (this.background.system || (Date.now() >= this.background.until && !this.canKeepIdleSession))
    ) {
      // 系统挂起期间计时器可能没有运行，过期会话的释放必须排在恢复之前。
      void this.pause().catch(error => this.diagnostics.changed("lifecycle", "stop", {}, error));
    } else this.cancelBackgroundRelease();
    if (this.optimizing) return Promise.resolve();
    return this.openSession().catch(error => {
      // 冷启动尚无传输调度器。容量故障保留提示，退避后只重试一次。
      const full = String(error).includes("REPLICA_STORAGE_FULL");
      if (
        !this.session &&
        this.wanted &&
        !this.closed &&
        this.configuration.autoSyncEnabled &&
        !this.recoveryTimer &&
        (full || String(error).includes("REPLICA_CAPTURE_PENDING"))
      ) {
        const generation = this.generation;
        this.recoveryTimer = setTimeout(
          () => {
            this.recoveryTimer = undefined;
            if (
              !this.wanted ||
              this.closed ||
              generation !== this.generation ||
              this.session ||
              !this.configuration.autoSyncEnabled
            )
              return;
            void this.openSession().catch(failure =>
              this.diagnostics.changed("lifecycle", "resume", {}, failure)
            );
          },
          replicaSyncRetryMilliseconds(0, this.configuration.pollIntervalMs)
        );
        if (full)
          this.publish({
            phase: "error",
            pendingLocal: true,
            error: error instanceof Error ? error.message : String(error),
          });
        else
          this.publish({
            phase: "syncing",
            pendingLocal: true,
            progress: { stage: "preparing-local" },
          });
        return;
      }
      throw error;
    });
  }
  private openSession(manual = false, foreground = true): Promise<void> {
    if (this.optimizing) return Promise.reject(Error("SPACE_BUSY"));
    if (this.closed) return Promise.reject(new Error("REPLICA_CLOSED: 移动同步宿主已关闭"));
    this.wanted = true;
    const generation = this.generation;
    return this.exclusive(async () => {
      if (!this.wanted || this.closed || generation !== this.generation) return;
      try {
        this.check();
        const configurationRevision = this.configurationRevision;
        const initialConfiguration = await this.readSyncConfiguration();
        if (configurationRevision === this.configurationRevision)
          this.configuration = initialConfiguration;
        if (!manual && this.registration.enabled && !(await this.registration.enabled())) {
          this.systemReady = false;
          await this.releaseSession();
          if (this.wanted && generation === this.generation) this.publish({ phase: "stopped" });
          return;
        }
      } catch (error) {
        this.diagnostics.changed("lifecycle", "open", {}, error);
        await this.releaseSession();
        if (this.wanted && generation === this.generation)
          this.publish({
            phase: "error",
            error: error instanceof Error ? error.message : String(error),
          });
        throw error;
      }
      if (!this.wanted || this.closed || generation !== this.generation) return;
      if (manual && (this.background || !isMobileForeground())) return;
      if (this.pairingRequired || this.deviceUnregistered) return;
      if (
        !manual &&
        (!this.configuration.autoSyncEnabled ||
          (!this.background && globalThis.navigator?.onLine === false)) &&
        this.initialized &&
        !this.session
      ) {
        await this.refreshLocalStatus();
        // 即使没有待发改动，旧版本也可能尚未签发过完整核验回执。
        this.scheduleLocalPreparation();
        return;
      }
      if (this.session?.worker.closed) {
        await this.retire(this.session);
        this.session = undefined;
      }
      if (this.session) {
        if (this.pairingRequired || this.deviceUnregistered) return;
        const session = this.session;
        if (session.suspended) {
          const suspended = session.suspended;
          await suspended;
          if (!this.wanted || generation !== this.generation) return;
          await session.provider.resume();
          if (!this.wanted || generation !== this.generation || suspended !== session.suspended)
            return;
          session.suspended = undefined;
          session.resources?.resetPublication();
          session.resources?.configure(this.configuration.resourceDownloadMode);
          session.sync.configure(this.configuration);
          this.diagnostics.emit("lifecycle", "resume");
          await session.sync.start({
            foreground: foreground && this.configuration.syncOnForeground,
          });
        } else if (foreground && !this.background) {
          session.sync.setBackgroundDeadline(undefined);
          if (this.takeForeground()) await session.sync.foreground();
        }
        this.scheduleLocalPreparation();
        return;
      }
      this.diagnostics.emit("lifecycle", "resume");
      const controller = new AbortController();
      this.controller = controller;
      // 首次加入可能在开库时访问网络，只有普通自动恢复可保留本机核验。
      const opening =
        !manual && !this.registration.options.bootstrap ? { suspended: false } : undefined;
      this.opening = opening;
      const task = this.background?.task ?? {};
      const check = () => {
        if (this.background && (!this.supportsBackground || Date.now() >= this.background.until))
          throw new DOMException("后台同步时间已到", "AbortError");
        if (controller.signal.aborted || this.closed || generation !== this.generation)
          throw new Error("REPLICA_CLOSED: 移动同步会话已暂停");
        this.check();
      };
      let worker: Session["worker"] | undefined, provider: ReplicaProviderSession | undefined;
      this.publish({ phase: "syncing" });
      try {
        check();
        const options = this.background?.system
          ? { ...this.registration.options, bootstrap: undefined }
          : this.registration.options;
        if (options.bootstrap === "join")
          provider = new ReplicaProviderSession(
            signal => this.registration.provider(signal, check, task),
            check
          );
        worker = await createMobileReplicaWorker(
          this.registration.scope,
          options,
          check,
          this.transport,
          controller.signal,
          provider,
          this.diagnostics,
          progress => {
            if (controller.signal.aborted || !this.wanted || generation !== this.generation) return;
            if (!this.session) return this.publish({ phase: "syncing", progress });
            // 本机捕获也可能在设备检查中触发整库核验，保留当前轮次和已观测的状态。
            if (this.state.phase === "syncing" && progress.stage === "verifying-facts")
              this.publish({ ...this.state, quietCheck: undefined, progress });
          },
          () => this.waitForContent(controller.signal),
          this.localReplay
        );
        check();
        await this.registration.ready?.();
        check();
        provider ??= new ReplicaProviderSession(
          signal => this.registration.provider(signal, check, task),
          check
        );
        const resources = worker.endpoint.profile.tables.some(
          table => table.name === "resource_blobs"
        )
          ? new MobileReplicaResources(
              this.registration.scope,
              worker.endpoint,
              provider,
              check,
              this.transport,
              this.diagnostics,
              undefined,
              () => isMobileForeground() && (this.registration.canIdlePrefetch?.() ?? true),
              this.registration.uploadPolicy
            )
          : undefined;
        let yieldSessions: (() => boolean) | undefined;
        const skipHistory = () => !!this.background || !isMobileForeground() || !!yieldSessions?.();
        const endpoint = worker.endpoint;
        const sessions = endpoint.profile.tables.some(
          table => table.name === "chat_session_records"
        )
          ? mobilePdfSessionSync(
              this.registration.scope,
              check,
              this.transport,
              this.diagnostics,
              resources && (reference => resources.resolve(reference, "session")),
              this.sessionObservations,
              skipHistory,
              endpoint.prepareLocal?.bind(endpoint)
            )
          : undefined;
        const collection =
          resources && (endpoint.protocolEpoch ?? 1) >= 1
            ? new ReplicaResourceGcChannel(provider, {
                scope: await endpoint.resourceGcScope(),
                actor: endpoint.configuration.actor,
                local: () =>
                  replicaLocalResourceGcPlanPages(
                    sql => endpoint.rows(sql),
                    endpoint.configuration
                  ),
                probe: bytes => endpoint.resourceGcProbe(bytes),
                participate: request => endpoint.resourceGcParticipation(request),
                quarantineBytes: (mark, check) => resources.quarantineBytes(mark, check),
                prepareRelease: inspection => resources.prepareGcRelease(inspection),
              })
            : undefined;
        const historyCollection =
          (endpoint.protocolEpoch ?? 1) >= 1 &&
          endpoint.profile.tables.some(table =>
            table.fields.some(field => field.codec === "history-payload@1")
          )
            ? new ReplicaFactGcChannel(
                provider,
                replicaHistoryGcPorts(endpoint.historyCollection, {
                  scope: await endpoint.resourceGcScope(),
                  actor: endpoint.configuration.actor,
                  local: () =>
                    replicaLocalFactGcPlanPages(sql => endpoint.rows(sql), endpoint.configuration),
                })
              )
            : undefined;
        check();
        const sync = new AutomaticReplicaSync(
          worker.endpoint,
          provider,
          this.registration.schemaRevision,
          this.registration.pollMilliseconds,
          resources &&
            (async (_check, context) => {
              const started = Date.now();
              this.diagnostics.changed("resource", "start", { tables: ["resource_blobs"] });
              const progress = await resources.sync(undefined, context);
              const durationMs = Date.now() - started;
              if (durationMs >= 1000)
                this.diagnostics.emit("resource", "prepared", {
                  tables: ["resource_blobs"],
                  count: progress.examined,
                  pending: progress.pending,
                  failed: progress.failed.length,
                  durationMs,
                });
              if (replicaResourceBackoff(progress.failed)) return progress;
              if (sessions && !context.continuation && !skipHistory() && !context.shouldYield?.()) {
                yieldSessions = context.shouldYield;
                try {
                  await sessions.capture();
                  if (!skipHistory()) await sessions.receive(progress.failed);
                } finally {
                  yieldSessions = undefined;
                }
              }
              return progress;
            }),
          this.registration.dataScope,
          this.diagnostics,
          undefined,
          (collection || historyCollection) &&
            (context => runReplicaCollectionControl(context, collection, historyCollection)),
          this.configuration,
          undefined,
          worker.rollupPages,
          "after-transfer",
          mobileReplicaArchive(
            this.registration.scope,
            options,
            worker,
            provider,
            this.registration.schemaRevision,
            controller.signal,
            this.diagnostics,
            this.transport
          )
        );
        if (this.retryState) sync.restoreRetryState(this.retryState);
        this.initialized = true;
        this.systemReady = true;
        const planning = worker;
        const unsubscribe = sync.onStatus(status => {
          if (!controller.signal.aborted && this.wanted && generation === this.generation) {
            if (status.phase === "syncing") this.cancelLocalPreparation();
            if (
              this.state.phase === "syncing" &&
              (status.phase === "idle" || status.phase === "waiting" || status.phase === "error")
            )
              this.flushPageReceipt(planning, this.background ? "suspend" : "idle");
            if (status.error?.includes("REPLICA_DEVICE_RETIRED")) {
              this.pairingRequired = true;
              void provider
                ?.pause()
                .catch(error => this.diagnostics.changed("lifecycle", "stop", {}, error));
            }
            this.publish(status);
            this.scheduleLocalReplay(status, planning, check, controller.signal);
          }
        });
        this.session = {
          worker,
          provider,
          sync,
          unsubscribe,
          resources,
          collection,
          historyCollection,
        };
        if (this.pairingRequired) {
          await provider.pause();
          this.publish({ phase: "error", error: replicaDeviceRetired });
          return;
        }
        // 隐藏期间完成的核验等待下一次前台登记与作用域复核，不能在后台启动订阅。
        if (opening?.suspended) {
          this.session.suspended = provider.pause();
          await this.session.suspended;
        } else {
          if (this.background?.system) sync.setBackgroundDeadline(this.background.until);
          await sync.start({ foreground: foreground && this.takeForeground() });
          this.scheduleLocalPreparation();
        }
      } catch (error) {
        this.diagnostics.changed("lifecycle", "open", {}, error);
        const report = !controller.signal.aborted && this.wanted && generation === this.generation;
        if (!this.session) {
          controller.abort();
          const results = await Promise.allSettled([worker?.close(), provider?.close?.()]);
          for (const result of results)
            if (result.status === "rejected")
              this.diagnostics.changed("lifecycle", "stop", {}, result.reason);
        }
        if (report)
          this.publish({
            phase: "error",
            error: error instanceof Error ? error.message : String(error),
          });
        if (!this.wanted || this.closed || generation !== this.generation) return;
        throw error;
      } finally {
        this.opening = undefined;
        if (opening?.suspended || (opening && !this.session)) {
          // 开库保护只覆盖本地工作。完成后归还服务，仍按首次隐藏的期限释放暂停的会话。
          if (this.background?.until === Infinity) this.startBackgroundPeriod();
          this.publish(this.state);
        }
      }
    });
  }
  private retire(session: Session): Promise<void> {
    return (session.closing ??= (async () => {
      this.retryState = session.sync.retryState();
      session.unsubscribe();
      const results = await Promise.allSettled([
        session.sync.stop(),
        session.worker.close(),
        this.replayTask,
        session.provider.close?.(),
      ]);
      const failed = results.find(result => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    })());
  }
  private async releaseSession(): Promise<void> {
    this.controller?.abort();
    const session = this.session;
    try {
      if (session) await this.retire(session);
    } finally {
      if (this.session === session) this.session = undefined;
    }
  }
  private flushPageReceipt(worker: Session["worker"], reason: "idle" | "suspend") {
    void worker.flushPageReceipt(reason).catch(error => {
      if (!worker.closed)
        this.diagnostics.changed(
          "plan",
          "summary",
          { step: "fact-receipt", reason: "receipt-error" },
          error
        );
    });
  }
  private cancelBackgroundRelease() {
    this.background?.cancel();
    this.background?.handoff?.release();
    this.background = undefined;
  }
  private startBackgroundPeriod(systemBudget?: number, workId?: string, hiddenSince?: number) {
    const period: NonNullable<MobileReplicaHost["background"]> = {
      ...startBackgroundTask(
        () => {
          if (this.background !== period) return;
          if (this.canKeepIdleSession) {
            this.session?.sync.setBackgroundDeadline(0);
            return;
          }
          void this.pause().catch(error =>
            this.diagnostics.changed("lifecycle", "stop", {}, error)
          );
        },
        systemBudget,
        hiddenSince
      ),
      system: systemBudget !== undefined,
      drain: systemBudget === undefined ? crypto.randomUUID() : undefined,
      task: { workId },
    };
    this.background = period;
    return period;
  }

  private get busyForSystemWork() {
    return !!(this.wanted || this.background || this.session || this.opening || this.recovering);
  }
  async runSystemWork(
    upload: boolean,
    budgetMs: number,
    signal: AbortSignal,
    workId: string,
    canHandOff = false
  ): Promise<ReplicaWorkOutcome> {
    const available = () => !signal.aborted && this.systemWorkEnabled && !isMobileForeground();
    if (!workId || !available() || !Number.isFinite(budgetMs) || budgetMs <= 0) return "stale";
    const until = Date.now() + budgetMs;
    if (this.background && Date.now() >= this.background.until) await this.pause();
    if (!available() || Date.now() >= until) return "stale";
    // 系统检查可能早于实时收尾结束。共用串行收发和原截止时间，避免重开资料库。
    const drain = this.background;
    if (drain && !drain.system && this.canPrepareInBackground && this.session) {
      const deadline = Math.min(until, drain.until);
      const current = () => available() && this.background === drain && Date.now() < deadline;
      const interrupted = (): ReplicaWorkOutcome =>
        upload &&
        available() &&
        Date.now() >= deadline &&
        (!this.background || this.background === drain) &&
        this.systemUploadPending
          ? "retry"
          : "stale";
      try {
        const done = await this.session.sync.runBackgroundCheck();
        if (!current()) return interrupted();
        return done && !this.systemUploadPending ? "done" : "retry";
      } catch (error) {
        if (!current()) return interrupted();
        this.diagnostics.changed("lifecycle", "resume", {}, error);
        return "retry";
      }
    }
    if (this.busyForSystemWork) return "busy";
    if (this.retryState?.retryAt && Date.now() < this.retryState.retryAt) return "retry";

    const period = this.startBackgroundPeriod(until - Date.now(), workId);
    if (canHandOff) {
      let release!: () => void;
      const released = new Promise<void>(resolve => {
        release = resolve;
      });
      period.handoff = { state: "pending", released, release };
    }
    const active = () => this.background === period && available() && Date.now() < period.until;
    const stop = () => {
      if (this.background === period)
        void this.pause().catch(error => this.diagnostics.changed("lifecycle", "stop", {}, error));
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      this.check();
      const preparation = this.registration.preparation?.();
      if (
        upload &&
        !preparation?.pending() &&
        !this.transferPending &&
        this.registration.pendingLocal &&
        !(await this.registration.pendingLocal(this.registration.scope))
      )
        return "idle";
      if (!active()) return "stale";
      await this.openSession(false, false);
      if (!active() || !this.session) return "stale";
      if (preparation?.pending()) {
        await preparation.flush(() => {
          this.check();
          if (!active() || preparation !== this.registration.preparation?.())
            throw new DOMException("正文准备已暂停", "AbortError");
        });
        if (!active()) return "stale";
      }
      const completed = await this.session.sync.runBackgroundCheck();
      if (!active()) return "stale";
      if (!completed || preparation?.pending()) return "retry";
      // 附件传输期间原生提交可能先于通知到达，结束前再按持久水位核对。
      const pending = await this.registration.pendingLocal?.(this.registration.scope);
      if (!active()) return "stale";
      return pending || this.session.sync.status.pendingLocal || preparation?.pending()
        ? "retry"
        : "done";
    } catch (error) {
      if (!active()) return "stale";
      this.diagnostics.changed("lifecycle", "resume", {}, error);
      return "retry";
    } finally {
      // 可见性先到时，本轮也可能先返回。等原生交接结束再决定是否释放会话。
      if (
        this.background === period &&
        period.handoff &&
        (isMobileForeground() || period.handoff.state === "approved") &&
        !signal.aborted
      )
        await period.handoff.released;
      signal.removeEventListener("abort", stop);
      if (this.background === period) await this.pause();
    }
  }
  async suspend(): Promise<void> {
    if (this.background?.handoff?.state === "visible") return this.pause();
    if (this.background || this.closed) return;
    this.cancelLocalPreparation();
    if (!this.supportsBackground) return this.pause();
    const session = this.session;
    const opening = this.opening;
    if (
      (!session && !opening) ||
      session?.closing ||
      this.pairingRequired ||
      this.deviceUnregistered ||
      this.recovering
    )
      return this.pause();
    const period = this.startBackgroundPeriod();
    if (Date.now() >= period.until) return this.pause();
    if (session && this.canPrepareInBackground) {
      this.flushPageReceipt(session.worker, "suspend");
      session.sync.setBackgroundDeadline(period.until);
      // 捕获通知可能还没有送达 WebView，空闲时再以原生待办为准。
      if (
        this.configuration.autoSyncEnabled &&
        this.registration.pendingLocal &&
        session.sync.status.phase === "idle" &&
        !session.sync.status.pendingLocal
      ) {
        const pending = await this.registration.pendingLocal(this.registration.scope);
        if (
          pending &&
          this.session === session &&
          this.background === period &&
          this.canPrepareInBackground &&
          !session.sync.status.pendingLocal
        )
          session.sync.localCommitted();
      }
      return;
    }
    this.wanted = false;
    if (!session) {
      if (opening) opening.suspended = true;
      this.publish({ phase: "stopped" });
      this.diagnostics.emit("lifecycle", "pause", { state: "paused" });
      return;
    }
    return (session.suspended ??= (async () => {
      const stopped = await Promise.allSettled([session.sync.stop(), session.provider.pause()]);
      for (const result of stopped) if (result.status === "rejected") throw result.reason;
      if (this.session !== session || session.closing) return;
      this.flushPageReceipt(session.worker, "suspend");
      this.publish({ phase: "stopped" });
      this.diagnostics.emit("lifecycle", "pause", { state: "paused" });
    })());
  }
  pause(): Promise<void> {
    this.cancelLocalPreparation();
    this.cancelBackgroundRelease();
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    this.wanted = false;
    // 完整暂停会退役提供方，新会话必须有一次连接机会。
    this.lastForeground = Number.NEGATIVE_INFINITY;
    this.generation++;
    this.controller?.abort();
    const session = this.session;
    const retiring = session ? this.retire(session) : Promise.resolve();
    void retiring.catch(() => undefined);
    return this.exclusive(async () => {
      try {
        await retiring;
      } finally {
        if (this.session === session) this.session = undefined;
        this.publish({ phase: "stopped" });
        this.diagnostics.emit("lifecycle", "pause", { state: "paused" });
      }
    });
  }
  async close(): Promise<void> {
    this.closed = true;
    try {
      await this.pause();
      this.diagnostics.emit("lifecycle", "stop", { state: "closed" });
    } finally {
      this.localReplay = undefined;
      this.listeners.clear();
    }
  }
}

export function bindMobileReplicaLifecycle(host: MobileReplicaHost): () => Promise<void> {
  const stopWork = bindMobileReplicaWork(host);
  const change = (foreground: boolean) => {
    if (!foreground)
      void host.suspend().catch(error => host.diagnostics.changed("lifecycle", "stop", {}, error));
    else
      void host.resume().catch(error => host.diagnostics.changed("lifecycle", "start", {}, error));
  };
  const resume = () => change(isMobileForeground());
  const unsubscribe = observeMobileLifecycle(change);
  window.addEventListener("online", resume);
  resume();
  return async () => {
    unsubscribe();
    window.removeEventListener("online", resume);
    await Promise.all([stopWork(), host.close()]);
  };
}
