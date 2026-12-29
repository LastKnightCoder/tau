import { replicaArchivePin } from "@tau/database-replication/archive-coordinator";
import { createReplicaList } from "@tau/database-replication/object-listing";
import { runActivationWorker } from "./activation-worker";
import { recordReplicaPerformance } from "./write-diagnostics";
import { observeResourceWork, recordRetry, type ResourceWork } from "./resource-diagnostics";
import { isAbsolute } from "node:path";
import { stat } from "node:fs/promises";
import { encodeDesktopCheckpointPart } from "./checkpoint-worker";
import { prepareDesktopBaseline } from "./isolated-baseline";
import { setImmediate } from "node:timers/promises";
import type { DatabaseConnection } from "@/types/database-connection";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import type { ReplicaJoinOrigin } from "@tau/database-replication/checkpoint-transfer";
import {
  ReplicaDiagnostics,
  bindReplicaDiagnostics,
  readReplicaDiagnosticState,
  type ReplicaDiagnosticState,
} from "@tau/database-replication/diagnostics";
import { ReplicaFactGcChannel } from "@tau/database-replication/fact-gc-channel";
import {
  ReplicaHistoryGcEndpoint,
  replicaHistoryGcPorts,
} from "@tau/database-replication/main/history-gc-endpoint";
import {
  inspectReplicaHistoryGc,
  transitionReplicaHistoryGc,
} from "@tau/database-replication/main/history-gc-participant";
import {
  mainReplicaMaterial,
  type ReplicaCollectionTarget,
} from "@tau/database-replication/main/registration";
import {
  assertReplicaRejoinPairing,
  readReplicaPairing,
} from "@tau/database-replication/registration";
import {
  isReplicaDeviceUnregistered,
  replicaDeviceRetired,
  replicaDeviceUnregistered,
  throttleReplicaProgress,
} from "@tau/database-replication/progress";
import {
  completeReplicaMetadataStorage,
  packReplicaMetadata,
  replicaMetadataStorageReady,
} from "@tau/database-replication/metadata-maintenance";
import { ReplicaProviderSession } from "@tau/database-replication/provider-session";
import { replicaResourceGcMembership } from "@tau/database-replication/resource-gc-control";
import { ReplicaResourceGcChannel } from "@tau/database-replication/resource-gc-channel";
import {
  replicaLocalFactGcPlans,
  replicaLocalResourceGcPlans,
} from "@tau/database-replication/resource-gc-fence";
import type { ReplicaResourceLifecycle } from "@tau/database-replication/resource-gc-lifecycle";
import {
  inspectReplicaResourceGc,
  inspectReplicaResourceGcCandidates,
  inspectReplicaResourceGcProbe,
  transitionReplicaResourceGc,
  type ReplicaResourceGcInspection,
  type ReplicaResourceGcParticipation,
  type ReplicaResourceGcRequest,
} from "@tau/database-replication/resource-gc-participant";
import type { ReplicaRootContributor } from "@tau/database-replication/retention-roots";
import { importReplicaRollup } from "@tau/database-replication/rollup-import";
import {
  assertReplicaJoinSchema,
  cachedReplicaJoinRead,
  readReplicaJoinSource,
} from "@tau/database-replication/rollup-join";
import { ReplicaRollupMaintenance } from "@tau/database-replication/rollup-maintenance";
import {
  defaultReplicaSyncConfiguration,
  readReplicaSyncConfiguration,
  replicaResourceBackoff,
  type ReplicaSyncConfiguration,
  type ReplicaSyncConfigurationPort,
} from "@tau/database-replication/schedule";
import {
  ReplicaStore,
  type ReplicaConfiguration,
  type ReplicaStoreOptions,
} from "@tau/database-replication/store";
import {
  AutomaticReplicaSync,
  bytesHash,
  runReplicaCollectionControl,
  type ReplicaDataScope,
  type ReplicaObjectProvider,
  type ReplicationStatus,
} from "@tau/database-replication/transport";
import {
  mainReplicaStorageTypes,
  requireMainReplicationPolicies,
} from "@tau/db-schema/main-replication";
import {
  canonicalJson,
  compileReplicationProfile,
  replicaMetadataPolicies,
  type ReplicaCodecs,
  type TableDefinition,
  type TablePolicy,
} from "@tau/db-schema/replication";
import type Database from "better-sqlite3";
import log from "electron-log";
import type { DatabaseReplicaNotice } from "../../../../shared/database-reads";
import { desktopReplicaCodecs } from "./codecs";
import { ReplicaDriver } from "./driver";
import { installedRejoin, downloadDesktopRejoin, type RejoinDownload } from "./rejoin";
import { desktopReplicaJoinPages } from "./join-pages";
import { connectReplicaQueryNotifications } from "./live";
import {
  prepareReplicaDatabaseConnection,
  releaseReplicaDatabase,
  replicaDatabaseConnection,
  replicaDatabasePhysicalConnection,
} from "./managed";
import { ReplicaResourceFiles, type LocalResourceRead } from "./resource-files";
import { SessionReceipts } from "./session-receipts";
import { desktopLocalCapture } from "./local-capture";
import { desktopIncrementalPlanner } from "./incremental-plan";
import { app } from "electron";
import {
  desktopBackgroundPlan,
  desktopBackgroundVerification,
  desktopReconcileScheduler,
  desktopImageCheckpoints,
} from "./background-plan";
import { desktopReplicaArchive, reserveDesktopRollup } from "./rollup-process";
import {
  desktopRollupPageKey,
  desktopRollupProofs,
  desktopLocalReplayCache,
} from "./registration-storage";
import { desktopRollupReader } from "./rollup-reader";
import { perfBuildId } from "../../../../shared/perf-build";

export interface DesktopReplicaRegistration {
  readonly syncUpgrade?: import("./pending-upgrade").DesktopSyncUpgrade;
  readonly verifiedUpgrade?: Parameters<ReplicaStore["prepareOpening"]>[2];
  readonly uploadPolicy?: import("@tau/database-replication/resource-sync-page").ReplicaUploadPolicy;
  readonly schedule?: ReplicaSyncConfigurationPort;
  readonly canIdlePrefetch?: () => boolean;
  readonly configuration: ReplicaConfiguration;
  readonly schemaRevision: number;
  readonly dataScope?: ReplicaDataScope;
  readonly join: boolean;
  readonly joinOrigin?: ReplicaJoinOrigin;
  readonly joinGeneration?: string;
  readonly provider: (
    signal: AbortSignal
  ) => Promise<ReplicaObjectProvider & { close?(): Promise<void> }>;
  readonly policies?: (
    catalog: readonly TableDefinition[]
  ) => Readonly<Record<string, TablePolicy>>;
  readonly codecs?: ReplicaCodecs;
  readonly storeOptions?: ReplicaStoreOptions;
  readonly validationTables?: readonly string[];
  readonly validateConnection?: (database: Database.Database) => void;
  readonly resourceDirectory?: string;
  readonly retentionContent?: ReplicaRootContributor;
  readonly prepareRetention?: () => Promise<void>;
  readonly ready?: () => Promise<void>;
  readonly repairContent?: (database: Database.Database, check: () => void) => Promise<void>;
  readonly enabled?: () => Promise<boolean>;
  readonly pairingRequired?: boolean;
  readonly rejoin?: (
    store: ReplicaStore,
    check: () => void,
    download: RejoinDownload
  ) => Promise<void>;
}
interface Session {
  checkpoints?: ReturnType<typeof desktopImageCheckpoints>;
  localCapture?: ReturnType<typeof desktopLocalCapture>;
  readonly drainPlanner?: () => Promise<void>;
  readonly planning: AbortController;
  store: ReplicaStore;
  sync: AutomaticReplicaSync;
  provider: ReplicaProviderSession;
  release: () => void;
  validationTables?: readonly string[];
  resources?: ReplicaResourceFiles;
  readonly collection?: ReplicaResourceGcChannel;
  readonly historyCollection?: ReplicaFactGcChannel;
  closing?: Promise<void>;
  lifecycle: Promise<void>;
  generation: number;
  wanted: boolean;
  readonly connection: DatabaseConnection;
  readonly policies: Readonly<Record<string, TablePolicy>>;
  stopStatus: () => void;
  recovering?: Promise<void>;
  pairingRequired?: boolean;
  deviceUnregistered?: boolean;
  verification?: ReplicationStatus["progress"];
  activationError?: Error;
  confirming?: Promise<void>;
}
interface Opening {
  paused?: boolean;
  readonly provider: ReplicaProviderSession;
  readonly finished: Promise<void>;
  readonly planning: AbortController;
}
const key = (name: string) => name.replace(/\.db$/, "");

/** 连接、传输和提交订阅共享一个资料库生命周期，普通接收保留原连接身份。 */
export class DesktopReplicaHost {
  private readonly registrations = new Map<string, DesktopReplicaRegistration>();
  private readonly configurations = new Map<string, ReplicaSyncConfiguration>();
  private readonly registrationOwners = new Map<string, object>();
  private readonly sessions = new Map<string, Session>();
  private readonly preparation = new Map<string, ReplicationStatus>();
  private readonly openings = new Map<string, Opening>();
  constructor(
    private readonly notify: (notice: DatabaseReplicaNotice, localBlobId?: string) => void,
    private readonly notifyProgress?: (
      name: string,
      progress: ReplicationStatus["progress"],
      runtime?: ReplicationStatus
    ) => void
  ) {}

  register(name: string, registration: DesktopReplicaRegistration): void {
    if (this.sessions.has(key(name)) || this.openings.has(key(name)))
      throw new Error("资料库复制仍在运行，先关闭原实例");
    this.configurations.delete(key(name));
    this.registrationOwners.set(key(name), {});
    this.registrations.set(key(name), {
      ...registration,
      configuration: structuredClone(registration.configuration),
      dataScope: registration.dataScope && structuredClone(registration.dataScope),
      validationTables: registration.validationTables && [...registration.validationTables],
    });
  }
  configured(name: string): boolean {
    return this.registrations.has(key(name));
  }
  attached(name: string, database: Database.Database): boolean {
    return (
      this.sessions.get(key(name))?.store.driver.db === replicaDatabasePhysicalConnection(database)
    );
  }
  unregister(name: string): void {
    if (this.sessions.has(key(name)) || this.openings.has(key(name)))
      throw new Error("资料库复制仍在运行，先关闭原实例");
    this.registrations.delete(key(name));
    this.preparation.delete(key(name));
    this.registrationOwners.delete(key(name));
  }
  includes(name: string, table: string): boolean {
    return (
      this.sessions.get(key(name))?.store.profile.tables.some(fact => fact.name === table) === true
    );
  }
  joining(name: string): boolean {
    return this.registrations.get(key(name))?.join === true;
  }
  reportPreparation(name: string, progress: ReplicationStatus["progress"]) {
    if (progress) this.preparation.set(key(name), { phase: "syncing", progress });
    else {
      if (this.preparation.get(key(name))?.phase !== "syncing") return;
      this.preparation.delete(key(name));
    }
    this.notifyProgress?.(name, progress);
  }
  async archivePin(name: string) {
    const session = this.sessions.get(key(name));
    const registration = this.registrations.get(key(name));
    if (session?.deviceUnregistered) throw new Error(replicaDeviceUnregistered);
    if (!session || !registration || session.closing || !session.provider.archive) return;
    const { store, provider } = session;
    const pin = await replicaArchivePin(provider, {
      source: store.configuration.source,
      epoch: store.configuration.epoch,
      protocolEpoch: store.protocolEpoch,
      schemaRevision: registration.schemaRevision,
      profile: store.profile.hash,
      checkpoint: store.publicationCheckpointHeader().id,
    });
    if (this.sessions.get(key(name)) !== session || session.closing)
      throw new Error("REPLICA_CLOSED");
    if (session.deviceUnregistered) throw new Error(replicaDeviceUnregistered);
    return pin;
  }
  status(name: string): ReplicationStatus & { readonly validationTables?: readonly string[] } {
    const session = this.sessions.get(key(name));
    const canMaintain = !!session?.wanted && !session.closing && !session.deviceUnregistered;
    return session
      ? {
          ...session.sync.status,
          pendingLargeUploads: session.resources?.pendingLargeUploads,
          ...(session.verification
            ? { phase: "syncing" as const, progress: session.verification }
            : {}),
          ...(session.historyCollection
            ? {
                historyCollection: {
                  canPlan: canMaintain && session.historyCollection.canPlan,
                  canExecute: canMaintain && session.historyCollection.canPlan,
                  plans: session.historyCollection.status,
                },
              }
            : {}),
          ...(session.collection
            ? {
                collection: {
                  canPlan: canMaintain && session.collection.canPlan,
                  canExecute: canMaintain && session.collection.canExecute,
                  plans: session.collection.status,
                },
              }
            : {}),
          ...(session.activationError || session.pairingRequired
            ? {
                phase: "error" as const,
                error: session.activationError?.message ?? replicaDeviceRetired,
              }
            : {}),
          ...(session.deviceUnregistered
            ? {
                phase: "error" as const,
                error: replicaDeviceUnregistered,
                retryAt: undefined,
                retryError: undefined,
              }
            : {}),
          validationTables: session.validationTables,
        }
      : (this.preparation.get(key(name)) ?? { phase: "stopped" as const });
  }

  async retireDevice(
    name: string,
    actor: string,
    check: () => void = () => undefined
  ): Promise<void> {
    const session = this.sessions.get(key(name));
    if (
      !session ||
      session.closing ||
      !session.wanted ||
      actor === session.store.configuration.actor
    )
      throw new Error("REPLICA_PEER_UNAVAILABLE");
    await session.sync.retireDevice(actor, () => {
      check();
      if (this.sessions.get(key(name)) !== session || session.closing || !session.wanted)
        throw new Error("REPLICA_CLOSED");
    });
  }

  private async withRetention<T>(
    name: string,
    check: () => void,
    operation: (session: Session, registration: DesktopReplicaRegistration) => T | Promise<T>,
    needsHorizon = false
  ): Promise<T> {
    const session = this.sessions.get(key(name)),
      registration = this.registrations.get(key(name));
    if (!session || !registration || session.closing) throw new Error("REPLICA_CLOSED");
    const generation = session.generation;
    await session.store.prepareTransfer?.();
    await registration.prepareRetention?.();
    check();
    if (needsHorizon) await session.store.preparePeerHorizon();
    check();
    if (
      this.sessions.get(key(name)) !== session ||
      this.registrations.get(key(name)) !== registration ||
      session.closing ||
      session.generation !== generation
    )
      throw new Error("REPLICA_CLOSED");
    return operation(session, registration);
  }
  retentionRoots(name: string, target: string) {
    return this.withRetention(
      name,
      () => undefined,
      session => session.store.retentionRoots(target)
    );
  }
  resourceGcParticipation(
    name: string,
    input: ReplicaResourceGcRequest,
    check: () => void = () => undefined
  ): Promise<ReplicaResourceGcParticipation> {
    const frozen = structuredClone(input);
    return this.withRetention(
      name,
      check,
      (session, registration) => ({
        inspection: inspectReplicaResourceGc(
          session.store,
          frozen.plan,
          registration.schemaRevision
        ),
        valid: true,
        transition:
          frozen.action === "inspect"
            ? { applied: false }
            : transitionReplicaResourceGc(session.store, frozen, registration.schemaRevision),
      }),
      true
    );
  }
  resourceGcProbe(name: string, bytes: Uint8Array, check: () => void) {
    const frozen = Uint8Array.from(bytes);
    return this.withRetention(
      name,
      check,
      (session, registration) =>
        inspectReplicaResourceGcProbe(session.store, frozen, registration.schemaRevision),
      true
    );
  }
  resourceGcCandidates(
    name: string,
    names: readonly string[],
    lifecycle: ReplicaResourceLifecycle,
    check: () => void
  ) {
    return this.withRetention(name, check, (session, registration) =>
      inspectReplicaResourceGcCandidates(
        session.store,
        names,
        lifecycle,
        registration.schemaRevision
      )
    );
  }
  async beginCollection(
    name: string,
    request: (
      | { readonly action: "dry-run" }
      | { readonly action: "execute"; readonly id: string }
    ) & { readonly target?: ReplicaCollectionTarget },
    check: () => void = () => undefined
  ) {
    const session = this.sessions.get(key(name)),
      collection = request.target === "history" ? session?.historyCollection : session?.collection;
    if (!session || !collection || session.closing || !session.wanted)
      throw new Error("REPLICA_RESOURCE_GC_UNAVAILABLE");
    return session.sync.maintain<{ readonly id: string }>(context => {
      const scoped = {
        ...context,
        check: () => {
          context.check();
          check();
          if (this.sessions.get(key(name)) !== session || session.closing || !session.wanted)
            throw new Error("REPLICA_CLOSED");
        },
      };
      scoped.check();
      return request.action === "execute"
        ? collection.execute(scoped, request.id)
        : collection.begin(scoped, "dry-run");
    });
  }
  async cancelCollection(
    name: string,
    id: string,
    check: () => void = () => undefined,
    target?: ReplicaCollectionTarget
  ) {
    const session = this.sessions.get(key(name)),
      collection = target === "history" ? session?.historyCollection : session?.collection;
    if (!session || !collection || session.closing || !session.wanted)
      throw new Error("REPLICA_RESOURCE_GC_UNAVAILABLE");
    await session.sync.maintain(context =>
      collection.cancel(id, () => {
        context.check();
        check();
        if (this.sessions.get(key(name)) !== session || session.closing || !session.wanted)
          throw new Error("REPLICA_CLOSED");
      })
    );
  }

  async prepareGcRelease(
    name: string,
    inspection: ReplicaResourceGcInspection,
    check: () => void
  ): Promise<boolean> {
    const session = this.sessions.get(key(name));
    if (!session?.resources || session.closing) throw new Error("REPLICA_CLOSED");
    const generation = session.generation;
    return session.resources.prepareGcRelease(inspection, () => {
      check();
      if (
        this.sessions.get(key(name)) !== session ||
        session.closing ||
        session.generation !== generation
      )
        throw new Error("REPLICA_CLOSED");
    });
  }

  async diagnosticSummary(name: string, database: Database.Database) {
    const session = this.sessions.get(key(name));
    const db = replicaDatabasePhysicalConnection(database);
    if (session && session.store.driver.db !== db)
      throw new Error("DATABASE_CONNECTION_CHANGED: 原诊断资料库连接已变化");
    const runtime = session?.store.diagnostics.snapshot() ?? {
      version: 1 as const,
      recent: [],
      suppressed: 0,
    };
    if (db.memory || !db.name)
      return {
        ...runtime,
        state: db.transaction(() => ({
          sampledAt: Date.now(),
          ...readReplicaDiagnosticState(db),
        }))(),
      };
    let state: ReplicaDiagnosticState | undefined;
    await runActivationWorker(
      { kind: "diagnostics", file: db.name },
      undefined,
      undefined,
      undefined,
      undefined,
      {
        state: sample => {
          state = sample;
        },
      }
    );
    if (!state || !db.open || this.sessions.get(key(name)) !== session)
      throw new Error("DATABASE_CONNECTION_CHANGED: 原诊断资料库连接已变化");
    return { ...runtime, state };
  }

  async open(
    name: string,
    database: Database.Database,
    connection: DatabaseConnection,
    options?: { allowLocalAfterRollback?: boolean; activation?: AbortSignal }
  ): Promise<Database.Database> {
    const registration = this.registrations.get(key(name));
    if (!registration) return replicaDatabaseConnection(database);
    if (this.sessions.has(key(name)) || this.openings.has(key(name)))
      throw new Error("资料库复制已经登记到另一连接");
    const diagnostics = new ReplicaDiagnostics(registration.configuration, event => {
      recordRetry(event);
      recordReplicaPerformance(event);
      log.info(`[replica:${event.phase}]`, JSON.stringify(event));
    });
    diagnostics.emit("lifecycle", "open");
    const background = Boolean(
      process.type === "browser" &&
      !registration.join &&
      !registration.codecs &&
      database.name &&
      !database.memory &&
      registration.storeOptions?.initialization === "create"
    );
    const capture = prepareReplicaDatabaseConnection(database, background);
    let preparedBaseline: ReplicaStoreOptions["preparedBaseline"];
    let verifiedBaseline: Parameters<ReplicaStore["prepareOpening"]>[2];
    database = capture.database;
    const provider = new ReplicaProviderSession(signal => registration.provider(signal));
    let finish!: () => void;
    const opening: Opening = {
      provider,
      planning: new AbortController(),
      finished: new Promise<void>(resolve => {
        finish = resolve;
      }),
    };
    const check = () => {
      if (!initialized) options?.activation?.throwIfAborted();
      if (opening.planning.signal.aborted)
        throw new DOMException("资料库复制打开已取消", "AbortError");
    };
    this.openings.set(key(name), opening);
    let store: ReplicaStore | undefined;
    let retentionResources: ReplicaResourceFiles | undefined;
    let initializing = false;
    let initialized = false;
    let rolledBack = false;
    try {
      packReplicaMetadata(database);
      const policies =
        registration.policies?.(readReplicationCatalog(database)) ??
        requireMainReplicationPolicies(readReplicationCatalog(database));
      const scheduleReconcile = desktopReconcileScheduler(opening.planning.signal, () => {
        const session = this.sessions.get(key(name));
        if (!session || session.store !== store || session.closing || session.activationError)
          return;
        return {
          store: session.store,
          busy: session.sync.status.phase === "syncing" || this.optimizing.has(key(name)),
        };
      });
      const incrementalPlanner =
        process.type === "browser" &&
        !registration.codecs &&
        !database.memory &&
        database.name &&
        registration.validateConnection &&
        registration.storeOptions?.initialization
          ? desktopIncrementalPlanner(policies, opening.planning.signal)
          : undefined;
      const localReplay =
        database.name && !database.memory
          ? desktopLocalReplayCache(
              database.name + ".replica-replay",
              registration.joinGeneration,
              registration.configuration,
              perfBuildId
            )
          : undefined;
      const storeOptions = {
        diagnostics,
        onBootstrapProgress: throttleReplicaProgress(progress =>
          this.reportPreparation(name, progress)
        ),
        ...registration.storeOptions,
        ...(incrementalPlanner
          ? {
              incrementalPlanner,
              backgroundVerification: desktopBackgroundVerification(
                app,
                policies,
                opening.planning.signal,
                check
              ),
              backgroundPlan: desktopBackgroundPlan(
                policies,
                check,
                opening.planning.signal,
                progress => {
                  const session = this.sessions.get(key(name));
                  if (!session || session.store !== store || session.closing) return;
                  session.verification = progress;
                  try {
                    this.notifyProgress?.(name, progress ?? session.sync.status.progress);
                  } catch (error) {
                    diagnostics.changed("plan", "state", { step: "write-verification" }, error);
                  }
                },
                localReplay,
                app
              ),
              onReconcileNeeded: scheduleReconcile,
            }
          : {}),
        ...(mainReplicaStorageTypes(policies).length
          ? (await import("./main-storage")).desktopMainReplicaStoreOptions(policies, {
              resources: () => retentionResources?.retentionPins() ?? { complete: false, ids: [] },
              content: registration.retentionContent,
            })
          : {}),
      };
      check();
      registration.validateConnection?.(database);
      const driver = new ReplicaDriver({}, database);
      const profile = await compileReplicationProfile(
        readReplicationCatalog(database),
        { ...policies, ...replicaMetadataPolicies },
        async bytes => bytesHash(bytes)
      );
      check();
      const hasResources = profile.tables.some(table => table.name === "resource_blobs");
      if (
        hasResources &&
        (!registration.resourceDirectory || !isAbsolute(registration.resourceDirectory))
      )
        throw new Error("资料库资源宿主目录尚未配置");
      if (
        registration.syncUpgrade &&
        (!incrementalPlanner || !registration.joinGeneration || !hasResources)
      )
        throw new Error("REPLICA_CAPTURE_MIGRATION_REQUIRED");
      const joining =
        registration.join && !database.prepare("SELECT 1 FROM replica_state LIMIT 1").get();
      const pages =
        registration.join && database.name && database.name !== ":memory:"
          ? desktopReplicaJoinPages(database.name + ".replica-join-pages")
          : undefined;
      const origin: ReplicaJoinOrigin = registration.joinOrigin ?? {
        sourceId: registration.configuration.source,
        epoch: registration.configuration.epoch,
        profileHash: profile.hash,
        schemaRevision: registration.schemaRevision,
        dataScope: registration.dataScope,
      };
      if (joining) {
        await provider.ensureConnected();
        check();
      }
      const protocolEpoch = storeOptions.protocolEpoch;
      const ordinaryJoin = joining && !provider.archive;
      const initialOptions =
        joining && protocolEpoch !== undefined && protocolEpoch >= 1
          ? {
              ...storeOptions,
              beforeCheckpointInstall: async () => {
                check();
                await assertReplicaJoinSchema(
                  provider,
                  origin,
                  profile.hash,
                  registration.schemaRevision,
                  protocolEpoch,
                  storeOptions.compatibleReadEpochs
                );
                if (ordinaryJoin) await provider.guardArchiveJoin();
                check();
              },
            }
          : storeOptions;
      const joinGeneration = joining && incrementalPlanner && registration.joinGeneration;
      if (joinGeneration) {
        const file = await stat(database.name, { bigint: true });
        check();
        initializing = true;
        const { sourceId, epoch, profileHash, schemaRevision, dataScope, schemaHistory } = origin;
        await runActivationWorker(
          {
            kind: "join",
            archiveAvailable: !!provider.archive,
            file: database.name,
            device: file.dev,
            inode: file.ino,
            configuration: registration.configuration,
            anchor: {
              sourceId,
              epoch,
              profileHash,
              schemaRevision,
              dataScope,
              schemaHistory,
              ...(origin.archive ? { archive: origin.archive } : {}),
              generation: joinGeneration,
              actor: registration.configuration.actor,
            },
            policies,
            profileHash: profile.hash,
            schemaRevision: registration.schemaRevision,
          },
          options?.activation
            ? AbortSignal.any([options.activation, opening.planning.signal])
            : opening.planning.signal,
          storeOptions.onBootstrapProgress,
          diagnostics,
          undefined,
          { join: provider }
        );
        check();
        const current = await stat(database.name, { bigint: true });
        check();
        if (current.dev !== file.dev || current.ino !== file.ino)
          throw new Error("REPLICA_PLAN_STALE");
        registration.validateConnection?.(database);
      }
      const checkpoint =
        joining && !joinGeneration
          ? await readReplicaJoinSource(
              pages
                ? {
                    archive: provider.archive?.bind(provider),
                    get: cachedReplicaJoinRead(name => provider.get(name), pages),
                    list: createReplicaList(provider),
                  }
                : provider,
              { ...origin, actor: registration.configuration.actor },
              profile,
              registration.schemaRevision,
              storeOptions.protocolEpoch,
              undefined,
              storeOptions.compatibleReadEpochs
            )
          : undefined;
      check();
      initializing = true;
      const codecs = { ...desktopReplicaCodecs, ...registration.codecs };
      const initialConfiguration = await this.readSyncConfiguration(name);
      if (background) {
        const previousProfiles =
          (await storeOptions.resolvePreviousProfiles?.(database, profile, undefined)) ?? [];
        check();
        const baseline = await prepareDesktopBaseline(
          driver,
          {
            kind: "baseline",
            configuration: registration.configuration,
            policies,
            profileHash: profile.hash,
            previousProfiles,
          },
          check,
          capture.installing,
          options?.activation
            ? AbortSignal.any([options.activation, opening.planning.signal])
            : opening.planning.signal,
          storeOptions
        );
        if ("verifiedBaseline" in baseline) verifiedBaseline = baseline.verifiedBaseline;
        else preparedBaseline = baseline;
        check();
      }
      const resumedBaseline = !!verifiedBaseline;
      if (resumedBaseline) registration.validateConnection?.(database);
      store =
        checkpoint && "rollup" in checkpoint
          ? await importReplicaRollup({
              driver,
              configuration: registration.configuration,
              policies,
              rollup: checkpoint.rollup,
              schemaRevision: registration.schemaRevision,
              profileHistory: checkpoint.profileHistory,
              codecs,
              options: initialOptions,
            })
          : await ReplicaStore.open(
              driver,
              registration.configuration,
              policies,
              checkpoint,
              undefined,
              codecs,
              registration.syncUpgrade
                ? { ...storeOptions, deferUpgradeFrom: registration.syncUpgrade.boundary.from }
                : joinGeneration || resumedBaseline
                  ? { ...storeOptions, initialization: "resume" }
                  : preparedBaseline
                    ? { ...initialOptions, preparedBaseline }
                    : initialOptions
            );
      if (
        !registration.syncUpgrade &&
        storeOptions.metadataStorage === 2 &&
        !replicaMetadataStorageReady(database)
      ) {
        const previousProfiles = store.previousProfiles;
        database
          .transaction(() => {
            completeReplicaMetadataStorage(database);
            database
              .prepare(
                "UPDATE replica_capture_state SET schema_cookie=(SELECT schema_version FROM pragma_schema_version)WHERE id='main'"
              )
              .run();
          })
          .immediate();
        store.close({ keepDatabase: true });
        store = await ReplicaStore.open(
          driver,
          registration.configuration,
          policies,
          undefined,
          undefined,
          codecs,
          {
            ...storeOptions,
            initialization: "resume",
            resolvePreviousProfiles: undefined,
            previousProfiles,
          }
        );
      }

      const notifyProjection = (table: string, localBlobId?: string) =>
        this.notify(
          {
            ...connection,
            tables: [table],
            revision: String(
              driver.db
                .prepare("SELECT revision FROM replica_state WHERE id='main'")
                .safeIntegers(true)
                .pluck()
                .get()
            ),
          },
          localBlobId
        );
      const resources =
        hasResources && registration.resourceDirectory
          ? new ReplicaResourceFiles(
              store,
              registration.resourceDirectory,
              provider,
              id => notifyProjection("resource_local_files", id),
              undefined,
              registration.canIdlePrefetch,
              registration.uploadPolicy,
              () => {
                if (!session.wanted && session.generation > 0 && !this.optimizing.has(key(name)))
                  throw new Error("REPLICA_REGISTRATION_PAUSED: 本机附件不完整，请恢复同步后重试");
              }
            )
          : undefined;
      retentionResources = resources;
      const sessionFiles = new Map<string, string>();
      const receivedSessions = new Map<string, string>();
      const captureSessions = profile.tables.some(table => table.name === "chat_session_records");
      const sessionReceipts =
        captureSessions && resources && process.type === "browser"
          ? SessionReceipts.open(
              app.getPath("userData"),
              database,
              registration.configuration.actor,
              profile.hash
            )
          : undefined;
      const activeStore = store;
      let collection: ReplicaResourceGcChannel | undefined;
      let historyCollection: ReplicaFactGcChannel | undefined;
      if (!this.configurations.has(key(name)))
        this.configurations.set(key(name), initialConfiguration);
      const createSync = () => {
        let sync: AutomaticReplicaSync;
        const maintenance = new ReplicaRollupMaintenance(
          activeStore,
          provider,
          registration.schemaRevision,
          policies,
          storeOptions,
          check =>
            reserveDesktopRollup(
              activeStore,
              provider,
              policies,
              registration.schemaRevision,
              check,
              undefined,
              undefined,
              localReplay
            ),
          undefined,
          desktopRollupProofs(registration.joinGeneration, activeStore.configuration, perfBuildId),
          target => {
            if (
              (!provider.proveObject && !provider.proveObjects) ||
              !registration.joinGeneration ||
              !database.name ||
              database.name === ":memory:"
            )
              return;
            const secret = desktopRollupPageKey(
              registration.joinGeneration,
              activeStore.configuration,
              target
            );
            if (secret)
              return desktopRollupReader(
                provider,
                target,
                database.name + ".replica-maintenance-pages",
                secret
              );
          }
        );
        const current = () => {
          const session = this.sessions.get(key(name));
          if (
            !session ||
            session.store !== activeStore ||
            session.sync !== sync ||
            !session.wanted ||
            session.closing
          )
            throw new Error("REPLICA_CLOSED");
        };
        const collectionScope = {
          source: activeStore.configuration.source,
          epoch: activeStore.configuration.epoch,
          profile: activeStore.profile.hash,
          checkpoint: activeStore.publicationCheckpointSource().header.id,
          protocolEpoch: activeStore.protocolEpoch ?? 0,
          schemaRevision: registration.schemaRevision,
        };
        const gc =
          resources && (activeStore.protocolEpoch ?? 1) >= 1
            ? new ReplicaResourceGcChannel(provider, {
                scope: collectionScope,
                actor: activeStore.configuration.actor,
                local: () =>
                  replicaLocalResourceGcPlans(activeStore.driver.db, activeStore.configuration),
                probe: bytes => this.resourceGcProbe(name, bytes, current),
                participate: request => this.resourceGcParticipation(name, request, current),
                quarantineBytes: (mark, check) => resources.quarantineBytes(mark, check),
                prepareRelease: (inspection, check) =>
                  this.prepareGcRelease(name, inspection, () => {
                    current();
                    check();
                  }),
                candidates: (names, lifecycle) =>
                  this.resourceGcCandidates(name, names, lifecycle, current),
              })
            : undefined;
        collection = gc;
        const historyEndpoint = new ReplicaHistoryGcEndpoint(
          operation =>
            this.withRetention(
              name,
              current,
              async session => {
                const roots = session.store.factRoots("history-payload@1"),
                  snapshot = canonicalJson(roots);
                const proof = {
                  local: {
                    read: () => ({ complete: false, roots: [] }),
                    facts: (_db: unknown, handler: string) =>
                      handler === "history-payload@1" ? roots : { complete: false, identities: [] },
                  },
                  valid: async () => {
                    current();
                    return canonicalJson(session.store.factRoots("history-payload@1")) === snapshot;
                  },
                  close: () => Promise.resolve(),
                  async transition(input: {
                    action: "remember" | "hold" | "release";
                    plan: Uint8Array;
                    roots: string;
                  }) {
                    current();
                    const local = { complete: roots.complete, versions: roots.identities },
                      inspection = inspectReplicaHistoryGc(
                        session.store,
                        input.plan,
                        registration.schemaRevision,
                        local
                      );
                    return transitionReplicaHistoryGc(
                      session.store,
                      {
                        ...input,
                        verified: { roots: input.roots, payloads: inspection.payloadsDigest },
                      },
                      registration.schemaRevision,
                      local
                    );
                  },
                };
                return operation(session.store, proof);
              },
              true
            ),
          registration.schemaRevision
        );
        const historyGc =
          (activeStore.protocolEpoch ?? 1) >= 1 &&
          activeStore.profile.tables.some(table =>
            table.fields.some(field => field.codec === "history-payload@1")
          )
            ? new ReplicaFactGcChannel(
                provider,
                replicaHistoryGcPorts(
                  historyEndpoint,
                  {
                    scope: collectionScope,
                    actor: activeStore.configuration.actor,
                    local: () =>
                      replicaLocalFactGcPlans(activeStore.driver.db, activeStore.configuration),
                  },
                  true
                )
              )
            : undefined;
        historyCollection = historyGc;
        let controlGeneration: number | undefined;
        let nextCollection = 0;
        return (sync = new AutomaticReplicaSync(
          activeStore,
          provider,
          registration.schemaRevision,
          undefined,
          resources &&
            (async (check, context) => {
              const work: ResourceWork = { step: "files" };
              return observeResourceWork(
                "resource-sync",
                work,
                async () => {
                  const progress = await resources.sync(check, undefined, context);
                  work.pending = progress.pending;
                  work.failed = progress.failed.length;
                  if (replicaResourceBackoff(progress.failed)) return progress;
                  if (captureSessions && !context.continuation && !context.shouldYield?.()) {
                    const {
                      captureMediaSessionLogs,
                      receiveMediaSessionLogs,
                      readSessionResource,
                    } = await import("./prepare-pdf-sources");
                    const { replicaFilePreparation } =
                      await import("../content-runtime/file-source-input");
                    const current = replicaDatabaseConnection(database);
                    const preparation = replicaFilePreparation(current, check);
                    let restored = false;
                    const started = Date.now();
                    await resources.readBatch(async () => {
                      const deferred = new Set<string>();
                      work.step = "capture";
                      await captureMediaSessionLogs(
                        current,
                        {
                          ...preparation,
                          receipts: sessionReceipts,
                          source: registration.configuration.source,
                          shouldYield: context.shouldYield,
                          deferChanged: id => deferred.add(id),
                        },
                        sessionFiles
                      );
                      work.deferred = deferred.size;
                      work.step = "receive";
                      await receiveMediaSessionLogs(current, {
                        deferred,
                        check: preparation.check,
                        source: registration.configuration.source,
                        cache: receivedSessions,
                        receipts: sessionReceipts,
                        shouldYield: context.shouldYield,
                        read: reference =>
                          readSessionResource(resources, reference, preparation.check),
                        install: async (path, staged, currentCheck) => {
                          work.step = "install";
                          const { default: sessions } = await import("../pi-session-host");
                          const installed = await sessions.receiveSessionFile(
                            path,
                            staged,
                            currentCheck
                          );
                          work.step = "receive";
                          if (installed && !staged.before) restored = true;
                          return installed;
                        },
                      });
                    }, preparation.check);
                    if (restored) notifyProjection("chat_session");
                    const stats = sessionReceipts?.flush();
                    const durationMs = Date.now() - started;
                    if (durationMs >= 500 || stats?.checkedScopes)
                      diagnostics.emit("resource", "summary", {
                        step: "session-files",
                        ...stats,
                        durationMs,
                        pending: context.shouldYield?.() ? 1 : 0,
                      });
                  }
                  return progress;
                },
                diagnostics.context()
              );
            }),
          registration.dataScope,
          diagnostics,
          context => maintenance.run(context),
          (gc || historyGc) &&
            (async context => {
              controlGeneration = undefined;
              const result = await runReplicaCollectionControl(context, gc, historyGc);
              controlGeneration = context.generation;
              return result;
            }),
          this.configurations.get(key(name)) ?? defaultReplicaSyncConfiguration,
          process.type === "browser" ? encodeDesktopCheckpointPart : undefined,
          database.name && database.name !== ":memory:"
            ? desktopReplicaJoinPages(database.name + ".replica-rollup-pages")
            : undefined,
          "idle",
          desktopReplicaArchive(activeStore, provider, policies, registration.schemaRevision),
          (gc || historyGc) &&
            (async (context, peers) => {
              const now = Date.now();
              if (
                now < nextCollection ||
                controlGeneration !== context.generation ||
                peers.localPending
              )
                return false;
              const group = replicaResourceGcMembership(peers, collectionScope);
              if (!group) return false;
              // 错开多台电脑的发起时间，手机所在时段跳过。时钟不参与回收授权。
              const slot = Math.floor(now / (17 * 60_000)) % group.actors.length;
              if (group.actors[slot] !== activeStore.configuration.actor) return false;
              const channels = Math.floor(now / 86_400_000) % 2 ? [historyGc, gc] : [gc, historyGc];
              if (
                channels.some(channel =>
                  channel?.status.some(
                    plan => plan.phase === "waiting" || plan.phase === "quarantine"
                  )
                )
              )
                return false;
              nextCollection = now + 24 * 60 * 60_000;
              for (const channel of channels) {
                if (!channel?.canPlan || (channel === gc && !gc.canExecute)) continue;
                current();
                context.check();
                try {
                  await channel.begin(context, "automatic");
                  return true;
                } catch (error) {
                  if (
                    !(
                      error instanceof Error &&
                      /^REPLICA_(FACT|RESOURCE)_GC_WAITING:/.test(error.message)
                    )
                  )
                    throw error;
                }
              }
              return false;
            })
        ));
      };
      let activationError: Error | undefined;
      const localCapture =
        incrementalPlanner && registration.joinGeneration && hasResources
          ? desktopLocalCapture(
              store,
              registration.joinGeneration,
              policies,
              opening.planning.signal,
              verifiedBaseline ?? registration.verifiedUpgrade,
              registration.syncUpgrade
            )
          : undefined;
      if (
        !localCapture &&
        (joinGeneration ||
          resumedBaseline ||
          registration.storeOptions?.initialization === "resume")
      ) {
        try {
          await store.prepareOpening(
            async () => {
              await setImmediate();
              check();
            },
            storeOptions.onBootstrapProgress,
            verifiedBaseline ?? registration.verifiedUpgrade
          );
        } catch (error) {
          if (joining || resumedBaseline || !registration.validateConnection) throw error;
          // 已登记库不能裸写。重新核验本机事实后，先在原事务捕获编辑，暂缓接收及发布。
          check();
          registration.validateConnection(database);
          await store.prepareLocalCapture();
          check();
          registration.validateConnection(database);
          activationError = error instanceof Error ? error : new Error(String(error));
        }
      }
      const sync = createSync();
      const session: Session = {
        localCapture,
        pairingRequired: Boolean(
          registration.rejoin && (registration.pairingRequired || store.retirement())
        ),
        activationError,
        planning: opening.planning,
        drainPlanner: incrementalPlanner?.drain,
        store,
        sync,
        provider,
        release: connectReplicaQueryNotifications(store, connection, this.notify),
        validationTables: registration.validationTables,
        resources,
        get collection() {
          return collection;
        },
        get historyCollection() {
          return historyCollection;
        },
        lifecycle: Promise.resolve(),
        generation: 0,
        wanted: false,
        connection,
        policies,
        stopStatus: () => undefined,
      };
      capture.complete(store);
      store.diagnostics.emit("capture", "takeover", {
        count: profile.tables.length,
        tables: profile.tables.slice(0, 16).map(table => table.name),
      });
      bindReplicaDiagnostics(replicaDatabaseConnection(database), store.diagnostics);
      this.sessions.set(key(name), session);
      initialized = true;
      if (!session.activationError) {
        try {
          check();
          if (this.preparation.get(key(name))?.phase === "syncing")
            this.reportPreparation(name, { stage: "registering" });
          if (!session.pairingRequired) await registration.ready?.();
          await pages?.clear().catch(() => undefined);
          check();
        } catch (error) {
          session.activationError = error instanceof Error ? error : new Error(String(error));
        }
      }
      if (session.activationError)
        diagnostics.changed("lifecycle", "open", {}, session.activationError);
      if (checkpoint || joinGeneration)
        this.notify({
          ...connection,
          tables: profile.tables.map(table => table.name),
          revision: String(
            database.prepare("SELECT revision FROM replica_state WHERE id='main'").pluck().get()
          ),
          reset: true,
          origin: "remote",
        });
      if (incrementalPlanner) {
        session.checkpoints = desktopImageCheckpoints(store, opening.planning.signal, () =>
          Boolean(
            session.activationError ||
            session.recovering ||
            session.sync.status.phase === "syncing" ||
            this.optimizing.has(key(name))
          )
        );
      }
      this.bindStatus(name, session);
      if (opening.paused) throw new DOMException("同步已暂停", "AbortError");
      if (session.activationError) {
        if (options?.allowLocalAfterRollback) return replicaDatabaseConnection(database);
        throw session.activationError;
      }
      if (localCapture) scheduleReconcile();
      else
        void store.warmIncrementalPlanner().catch(error => {
          if (!opening.planning.signal.aborted)
            diagnostics.changed("plan", "stale", { role: "candidate" }, error);
        });
      return replicaDatabaseConnection(database);
    } catch (error) {
      if (initialized) throw error;
      if (!store) {
        preparedBaseline?.mirror?.close();
      }
      diagnostics.changed("lifecycle", "open", {}, error);
      try {
        await provider.close();
      } finally {
        if (store) store.close({ keepDatabase: true });
      }
      // 仅首次创建且事务已完整回滚时可继续本机写入。已提交但未确认的基线必须沿原登记恢复。
      if (
        !store &&
        !registration.join &&
        registration.storeOptions?.initialization === "create" &&
        database.open &&
        !database.inTransaction &&
        !mainReplicaMaterial(database)
      ) {
        database.defaultSafeIntegers(false);
        rolledBack = true;
        this.preparation.set(key(name), {
          phase: "error",
          error: error instanceof Error ? error.message : String(error),
        });
        if (options?.allowLocalAfterRollback) return replicaDatabaseConnection(database);
      }
      throw error;
    } finally {
      capture.finish(initializing && !initialized && !rolledBack);
      this.openings.delete(key(name));
      finish();
      this.reportPreparation(name, undefined);
    }
  }

  async readSyncConfiguration(name: string): Promise<ReplicaSyncConfiguration> {
    const config =
      (await this.registrations.get(key(name))?.schedule?.read()) ??
      this.configurations.get(key(name)) ??
      defaultReplicaSyncConfiguration;
    return readReplicaSyncConfiguration(config);
  }
  async writeSyncConfiguration(
    name: string,
    value: ReplicaSyncConfiguration
  ): Promise<ReplicaSyncConfiguration> {
    const registration = this.registrations.get(key(name));
    const owner = this.registrationOwners.get(key(name));
    const config = readReplicaSyncConfiguration(value);
    const saved = (await registration?.schedule?.write(config)) ?? config;
    if (owner !== this.registrationOwners.get(key(name))) throw new Error("DATABASE_REPLACED");
    this.configurations.set(key(name), saved);
    const session = this.sessions.get(key(name));
    if (session) {
      session.resources?.configure(saved.resourceDownloadMode);
      session.sync.configure(saved);
    }
    return saved;
  }
  async syncNow(
    name: string,
    approved: readonly string[] = [],
    check: () => void = () => undefined
  ): Promise<void> {
    if (this.optimizing.has(key(name))) throw Error("SPACE_BUSY");
    const session = this.sessions.get(key(name));
    if (!session || session.closing) throw new Error("REPLICA_CLOSED");
    if (this.openings.has(key(name))) throw new Error("REPLICA_CONNECTION_OPENING");
    if (session.deviceUnregistered) throw new Error(replicaDeviceUnregistered);
    if (approved.length) {
      if (!session.resources) throw new Error("REPLICA_CLOSED");
      await session.resources.approveLargeUploads(approved, () => {
        check();
        if (session.closing || this.sessions.get(key(name)) !== session)
          throw new Error("DATABASE_REPLACED");
      });
    }
    await this.retryActivation(name);
    if (session.closing || this.sessions.get(key(name)) !== session)
      throw new Error("DATABASE_REPLACED");
    const wanted = session.wanted;
    try {
      if (!session.wanted) await this.start(name, { foreground: false });
      else await session.lifecycle.catch(() => undefined);
      if (this.sessions.get(key(name)) !== session || session.closing)
        throw new Error("DATABASE_REPLACED");
      if (session.pairingRequired) throw new Error(replicaDeviceRetired);
      if (session.deviceUnregistered) throw new Error(replicaDeviceUnregistered);
      await session.provider.resume();
      await session.sync.start({ foreground: false });
      await session.sync.syncNow();
    } finally {
      if (!wanted) await this.pause(name);
    }
  }
  async foreground(name?: string): Promise<void> {
    await Promise.all(
      [...this.sessions]
        .filter(
          ([id, session]) =>
            (!name || id === key(name)) &&
            session.wanted &&
            !session.closing &&
            !session.deviceUnregistered
        )
        .map(([, session]) => session.sync.foreground())
    );
  }
  async retryActivation(name: string): Promise<void> {
    const session = this.sessions.get(key(name));
    if (!session?.activationError) return;
    if (session.confirming) return session.confirming;
    const registration = this.registrations.get(key(name));
    const generation = session.generation;
    const check = () => {
      if (
        !registration ||
        generation !== session.generation ||
        session.closing ||
        this.sessions.get(key(name)) !== session
      )
        throw new Error("REPLICA_PLAN_CANCELLED");
    };
    const failure = session.activationError;
    session.confirming = (async () => {
      check();
      if (/^REPLICA_CONTENT_(LEGACY_PROOF_MISSING|HISTORY_HASH_MISMATCH):/.test(failure.message))
        await registration?.repairContent?.(
          replicaDatabaseConnection(session.store.driver.db),
          check
        );
      check();
      await session.store.resumeLocalCapture();
      check();
      await registration?.ready?.();
      check();
      session.activationError = undefined;
    })().finally(() => {
      session.confirming = undefined;
    });
    return session.confirming;
  }

  async start(
    name: string,
    options: { foreground?: boolean; explicit?: boolean } = {}
  ): Promise<void> {
    const session = this.sessions.get(key(name));
    if (session?.closing) throw new DOMException("资料库复制正在关闭", "AbortError");
    if (this.optimizing.has(key(name))) throw Error("SPACE_BUSY");
    if (!session) return;
    if (this.openings.has(key(name))) throw new Error("REPLICA_CONNECTION_OPENING");
    if (session.deviceUnregistered) {
      if (options.explicit) throw new Error(replicaDeviceUnregistered);
      return;
    }
    if (session.activationError) {
      if (!options.explicit && !(await this.registrations.get(key(name))?.enabled?.())) return;
      await this.retryActivation(name);
      if (session.closing || this.sessions.get(key(name)) !== session) return;
    }
    session.wanted = true;
    const generation = ++session.generation;
    const wanted = () =>
      session.wanted &&
      session.generation === generation &&
      !session.closing &&
      !session.deviceUnregistered;
    const registration = this.registrations.get(key(name));
    if (session.pairingRequired) throw new Error(replicaDeviceRetired);
    if (registration?.enabled && !(await registration.enabled())) {
      if (wanted()) await this.pause(name);
      return;
    }
    if (!wanted()) return;
    const task = session.lifecycle
      .catch(() => undefined)
      .then(async () => {
        if (!wanted()) return;
        if (registration?.enabled && !(await registration.enabled())) {
          if (!wanted()) return;
          session.wanted = false;
          await Promise.all([session.sync.stop(), session.provider.pause()]);
          return;
        }
        if (!wanted()) return;
        if (session.pairingRequired) throw new Error(replicaDeviceRetired);
        await session.provider.resume();
        if (!wanted()) return;
        if (
          options.explicit &&
          session.sync.status.retryAt &&
          session.sync.configuration.autoSyncEnabled
        )
          await session.sync.syncNow();
        else await session.sync.start(options);
      });
    session.lifecycle = task;
    await task;
  }

  private bindStatus(name: string, session: Session): void {
    session.stopStatus();
    let syncing = false;
    session.stopStatus = session.sync.onStatus(status => {
      if (syncing && status.phase !== "syncing") session.checkpoints?.syncFinished();
      syncing = status.phase === "syncing";
      // 广播只含进度和时序，错误明细、历史与资源清单通过绑定连接的查询获取。
      const {
        phase,
        sessionId,
        revision,
        roundId,
        roundStages,
        roundStartedAt,
        activeTrigger,
        watchState,
        quietCheck,
        checkObservation,
      } = status;
      this.notifyProgress?.(name, status.progress, {
        phase,
        sessionId,
        revision,
        roundId,
        roundStages,
        roundStartedAt,
        activeTrigger,
        watchState,
        quietCheck,
        checkObservation,
      });
      if (status.phase !== "error") return;
      // 缺少设备登记不证明已被移除，不能进入会替换原库的重新配对流程。
      if (isReplicaDeviceUnregistered(status.error)) session.deviceUnregistered = true;
      else if (status.error?.includes("REPLICA_DEVICE_RETIRED")) session.pairingRequired = true;
      else return;
      void session.provider
        .pause()
        .catch(error => session.store.diagnostics.changed("lifecycle", "stop", {}, error));
    });
  }

  async rejoin(name: string, pairing: string, current: () => void): Promise<void> {
    current();
    const session = this.sessions.get(key(name));
    const registration = this.registrations.get(key(name));
    if (!session?.pairingRequired || !registration?.rejoin || session.recovering || session.closing)
      throw new Error("REPLICA_PEER_UNAVAILABLE");
    assertReplicaRejoinPairing(pairing, {
      sourceId: session.store.configuration.source,
      epoch: session.store.configuration.epoch,
      profileHash: session.store.profile.hash,
      schemaRevision: registration.schemaRevision,
    });
    const rejoin = registration.rejoin;
    const { store, provider, connection } = session;
    const { db } = store.driver;
    const stamp = store.driver.stamp();
    let installed = false;
    let release: (() => void) | undefined;
    session.wanted = true;
    const generation = session.generation;
    const check = () => {
      current();
      if (
        session.closing ||
        !session.wanted ||
        session.generation !== generation ||
        this.sessions.get(key(name)) !== session
      )
        throw new DOMException("重新加入所属会话已暂停", "AbortError");
    };
    const task = session.lifecycle
      .catch(() => undefined)
      .then(async () => {
        check();
        await session.sync.stop();
        check();
        await rejoin(store, check, async (saved, intent, authorize) => {
          if (process.type === "browser" && !db.memory) {
            const { default: sessions } = await import("../pi-session-host");
            check();
            release = await sessions.acquireLibrary(name, true);
          }
          check();
          await provider.resume();
          check();
          try {
            await downloadDesktopRejoin(
              store,
              { ...registration, joinOrigin: readReplicaPairing(pairing.trim()) },
              provider,
              session.policies,
              saved,
              intent,
              stamp,
              authorize,
              check
            );
          } finally {
            installed = db.open && installedRejoin(db, intent);
          }
        });
        check();
      });
    session.lifecycle = task;
    session.recovering = task;
    try {
      let failure: unknown;
      try {
        await task;
        check();
      } catch (error) {
        if (!installed || session.closing || !db.open) throw error;
        failure = error;
      }
      if (failure) {
        const { resumeRejoinDocuments } = await import("./rejoin-documents");
        const { finishRejoinSessions } = await import("./rejoin-sessions");
        await resumeRejoinDocuments(db);
        finishRejoinSessions(db);
      }
      const actor = db
        .prepare("SELECT actor_id FROM replica_state WHERE id='main'")
        .pluck()
        .get() as string;
      await this.close(name, true);
      releaseReplicaDatabase(db);
      this.register(name, {
        ...registration,
        pairingRequired: !!failure,
        configuration: { ...store.configuration, actor },
        syncUpgrade: undefined,
        verifiedUpgrade: undefined,
        storeOptions: { ...registration.storeOptions, initialization: "resume" },
      });
      await this.open(name, db, connection);
      this.notify({
        ...connection,
        tables: store.profile.tables.map(t => t.name),
        revision: String(
          db.prepare("SELECT revision FROM replica_state WHERE id='main'").pluck().get()
        ),
        reset: true,
        origin: "remote",
      });
      if (failure) throw failure;
      current();
      release?.();
      release = undefined;
      await this.start(name);
    } finally {
      release?.();
      session.recovering = undefined;
    }
  }

  private readonly optimizing = new Set<string>();
  async pauseForOptimization(name: string) {
    const id = key(name),
      session = this.sessions.get(id);
    if (
      this.openings.has(id) ||
      this.optimizing.has(id) ||
      session?.recovering ||
      session?.closing ||
      session?.activationError ||
      session?.pairingRequired ||
      session?.sync.status.phase === "syncing" ||
      (!session && this.configured(name))
    )
      throw Error("SPACE_BUSY");
    const wanted = session?.wanted;
    this.optimizing.add(id);
    const restore = async (verify = false) => {
      try {
        if (session !== this.sessions.get(id)) throw Error("SPACE_REPLACED");
        if (verify && session) await session.store.reconcileRemote();
      } finally {
        this.optimizing.delete(id);
      }
      if (wanted) await this.start(name);
    };
    try {
      await this.pause(name);
      await session?.store.prepareTransfer?.();
      return restore;
    } catch (error) {
      await restore();
      throw error;
    }
  }
  async pause(name: string): Promise<void> {
    const opening = this.openings.get(key(name));
    if (
      opening &&
      (this.sessions.has(key(name)) ||
        this.registrations.get(key(name))?.storeOptions?.initialization === "resume")
    ) {
      opening.paused = true;
      await opening.finished;
    } else if (opening) {
      opening.planning.abort();
      const results = await Promise.allSettled([opening.provider.close(), opening.finished]);
      const failed = results.find(result => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    }
    const session = this.sessions.get(key(name));
    if (!session) return;
    session.wanted = false;
    session.generation++;
    const prior = session.lifecycle;
    const task = Promise.all([
      session.sync.stop(),
      session.provider.pause(),
      prior.catch(() => undefined),
      session.confirming?.catch(() => undefined),
    ]).then(() => undefined);
    session.lifecycle = task;
    await task;
  }

  async importResource(
    name: string,
    path: string,
    check: () => void = () => undefined
  ): Promise<string> {
    const session = this.sessions.get(key(name));
    if (!session?.resources) throw new Error("资料库资源同步尚未就绪");
    return session.resources.importFile(path, () => {
      check();
      if (session.closing || this.sessions.get(key(name)) !== session)
        throw new Error("资源所属资料库已切换");
    });
  }
  async resolveResource(
    name: string,
    reference: string,
    check: () => void = () => undefined,
    foreground: boolean | LocalResourceRead = true
  ): Promise<string | undefined> {
    const session = this.sessions.get(key(name));
    if (!session?.resources) throw new Error("资料库资源同步尚未就绪");
    return session.resources.resolve(
      reference,
      () => {
        check();
        if (session.closing || this.sessions.get(key(name)) !== session)
          throw new Error("资源所属资料库已切换");
      },
      foreground
    );
  }

  async close(name: string, keepDatabase = false): Promise<void> {
    const opening = this.openings.get(key(name));
    if (opening) {
      opening.planning.abort();
      const results = await Promise.allSettled([opening.provider.close(), opening.finished]);
      const failed = results.find(result => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    }
    const session = this.sessions.get(key(name));
    if (!session) return;
    return (session.closing ??= (async () => {
      session.planning.abort();
      const results = await Promise.allSettled([
        session.confirming?.catch(() => undefined),
        session.sync.stop(),
        session.provider.close(),
        session.resources?.close(),
        session.drainPlanner?.(),
        session.checkpoints?.drain(),
        session.localCapture?.drain()?.catch(() => undefined),
      ]);
      await session.lifecycle.catch(() => undefined);
      try {
        session.stopStatus();
        if (!keepDatabase && !session.localCapture?.pending())
          await session.store.saveVerifiedImage();
        else
          session.store.diagnostics.emit("plan", "skip", {
            step: "receipt-save",
            role: "source",
            reason: "receipt-keep-database",
          });
        session.release();
        session.store.close({ keepDatabase });
        session.store.diagnostics.emit("lifecycle", "stop", { state: "closed" });
      } finally {
        this.sessions.delete(key(name));
      }
      const failed = results.find(result => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    })());
  }
}
