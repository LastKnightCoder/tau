import {
  readReplicaArchive,
  readReplicaArchiveState,
  replicaArchiveDue,
  runReplicaArchive,
  replicaArchiveScope,
  type ReplicaArchiveCommand,
  type ReplicaArchiveTask,
  type ReplicaArchiveInspection,
  type ReplicaArchiveScope,
  type ReplicaArchiveState,
} from "./archive-coordinator";
import { repairReplicaArchiveInputs } from "./archive-repair";
import { createReplicaList } from "./object-listing";
import { commonReplicaProgress, type ArchiveProgress } from "./archive-progress";
import { frameLimit, receiveWindow } from "./receive-window";
import type { ReplicaIndex, ReplicaIndexCursor, ReplicaTransferReceipt } from "./transfer-receipt";
export type { ReplicaTransferReceipt } from "./transfer-receipt";
export type {
  ReplicaCheckDetail,
  ReplicaSyncProgress,
  ReplicaSyncRoundSummary,
  ReplicaSyncTrigger,
} from "./progress";
import {
  replicaDeviceRetired,
  replicaDeviceUnregistered,
  isReplicaDeviceUnregistered,
  throttleReplicaProgress,
  type ReplicaProgressListener,
  type ReplicaSyncProgress,
  type ReplicaSyncRoundSummary,
  type ReplicaSyncTrigger,
} from "./progress";
import type { ReplicaCheckpointSource, ReplicationProfile } from "@tau/db-schema/replication";
import {
  canonicalJson,
  decodeReplicaEvent,
  replicaVectorCovers,
  decodeReplicaPeerRecord,
  encodeReplicaPeerRecord,
  readObject,
  readReplicaPublicationFrame,
} from "@tau/db-schema/replication";
import type { ReplicaBacklog, ReplicaInputRetry, ReplicaInputRetryMode } from "./backlog";
import { ReplicaSchemaRecovery, schemaDescriptorName } from "./schema-recovery";
import { Buffer, decodeUtf8 } from "./bytes";
import {
  publishReplicaCheckpoint,
  readReplicaCheckpointHeader,
  replicaCheckpointPrefix,
  reuseReplicaCheckpointPublication,
  type ReplicaCheckpointPublicationReceipt,
  type CheckpointPartEncoder,
} from "./checkpoint-transfer";
import {
  historyReplayBlocked,
  replicaDiagnosticError,
  replicaDiagnosticId,
  ReplicaDiagnostics,
  type ReplicaDiagnosticPhase,
  type ReplicaDiagnosticDetail,
} from "./diagnostics";
import type { ReplicaFactGcChannel, ReplicaFactGcProgress } from "./fact-gc-channel";
import type { ReplicaFramePage } from "./frame-pages";
import { replicaFieldRoots } from "./large-field";
import {
  inflateReplicaLocalWire,
  publishReplicaFieldClosure,
  receiveReplicaFieldClosure,
  replicaFieldObjectName,
  ReplicaFieldWaiting,
  replicaTransferFieldRoots,
  type ReplicaFieldObjects,
} from "./large-field-transport";
import type { ReplicaDeletedObjects } from "./object-deletion";
import {
  bytesHash,
  libraryObjectRoot,
  replicaObjectExists,
  ReplicaProviderSessionChanged,
  replicaObjectChallenge,
  schemaHistoryObjectName,
} from "./objects";
import { ReplicaPeerChannel, supportsReplicaPeers } from "./peer-transport";
import type { ReplicaPeerEndpoint, ReplicaPeerView } from "./peers";
import { replicaReadProtocolEpochs } from "./protocol-epochs";
import type { PublicationFlushResult } from "./publication-queue";
import type { ReplicaResourceGcChannel, ReplicaResourceGcProgress } from "./resource-gc-channel";
import type {
  ReplicaRollupEndpoint,
  ReplicaRollupWitness,
  RollupFrameRequest,
} from "./rollup-installation";
import {
  cachedReplicaJoinRead,
  type ReplicaJoinPageCache,
  readListedReplicaRollup,
  scanReadableRollupNames,
  scanReplicaRollups,
} from "./rollup-join";
import { receiveReplicaRollupPages, type RollupStep } from "./rollup-receive";
import { replicaRollupObjectRoot } from "./rollup-transfer";
import {
  defaultReplicaSyncConfiguration,
  readReplicaSyncConfiguration,
  replicaConfigurationIncompatible,
  replicaHttpFailure,
  replicaResourceBackoff,
  replicaSyncRetryMilliseconds,
  type ReplicaSyncConfiguration,
} from "./schedule";
import { decodeReplicaSchemaHistory } from "./schema-history";
import type { ReplicaAdmittedPublication, ReplicaCommitted, ReplicaConfiguration } from "./store";
import type { ReplicaSchemaAnnouncement } from "./unknown-state";
export { bytesHash, libraryObjectRoot, schemaHistoryObjectName } from "./objects";
export interface ReplicaObjectChanges {
  readonly names: readonly string[];
  readonly cursor: string;
  readonly hasMore: boolean;
}
/** 重建页和续传缓存都只能提供候选正文，不能代替本次接纳的远端确认。 */
async function confirmReplicaRollupCandidate(
  provider: ReplicaObjectProvider,
  name: string,
  bytes: Uint8Array
) {
  if (!provider.proveObject) return false;
  const { nonce, digest } = replicaObjectChallenge(name, bytes);
  try {
    return (await provider.proveObject(name, nonce)) === digest;
  } catch (error) {
    if (
      error instanceof ReplicaProviderSessionChanged ||
      (error instanceof DOMException && error.name === "AbortError")
    )
      throw error;
    return false;
  }
}

class RejectedReplicaInput extends Error {
  readonly code: string;
  constructor(invalid: boolean) {
    super("同步输入已保留但不能应用，请检查损坏数据或升级到兼容软件");
    this.code = invalid ? "REPLICA_INPUT_INVALID" : "REPLICA_INPUT_INCOMPATIBLE";
  }
}
export class ReplicaProviderCursorExpired extends Error {}
export { ReplicaProviderSessionChanged };

// 提供方可能返回 HTTP 状态、插件错误码或 fetch 的底层网络错误。未知错误留给整轮处理。
function transientRollupRead(error: unknown): boolean {
  let network = false;
  for (let depth = 0; depth < 3 && error && typeof error === "object"; depth++) {
    if (error instanceof ReplicaProviderSessionChanged) return false;
    const { name, message, code, status, statusCode, $metadata, cause } = error as {
      name?: string;
      message?: string;
      code?: string;
      status?: number;
      statusCode?: number;
      $metadata?: { httpStatusCode?: number };
      cause?: unknown;
    };
    if (name === "AbortError" || code === "ABORT_ERR" || code === "ERR_CANCELED") return false;
    const failure = replicaHttpFailure(message);
    if (failure?.retryAfterMs) return false;
    const http = status ?? statusCode ?? $metadata?.httpStatusCode ?? failure?.status;
    if (http !== undefined && ![408, 502, 503, 504].includes(Number(http))) return false;
    network ||=
      http !== undefined ||
      message === "SYNC_NETWORK_UNAVAILABLE" ||
      name === "TimeoutError" ||
      name === "NetworkError" ||
      (name === "TypeError" && (message === "Failed to fetch" || message === "Load failed")) ||
      /^(?:SYNC_NETWORK_UNAVAILABLE|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET))$/.test(
        code ?? ""
      );
    error = cause;
  }
  return network;
}

export type ReplicaWatchState = "connected" | "reconnecting" | "disconnected" | "unsupported";
export interface ReplicaArchiveEnrollment {
  scope: ReplicaArchiveScope;
  actor: string;
  digest: string;
  members: string[];
  dataScope: ReplicaDataScope;
  schemaHistory?: string;
}
export interface ReplicaObjectProvider {
  guardArchiveJoin?(): Promise<void>;
  prepareArchiveActor?(actor: string): Promise<void>;
  /** 同一时点核验设备、完整增量页和正式归档。无结论时按普通目录流程重查。 */
  checkRound?(input: {
    actor: string;
    scope: ReplicaArchiveScope;
    indexScope: string;
    receipt: ReplicaIndexCursor;
  }): Promise<{ head: ReplicaArchiveState; cursor: string; names?: readonly string[] } | undefined>;
  enrollArchive?(
    input: ReplicaArchiveEnrollment
  ): Promise<{ active: boolean; repair?: true; rollup?: string }>;

  /** 仅显式支持成员撤权与父根条件提交的目标提供。 */
  acknowledgeArchive?(request: {
    command: "ack";
    scope: ReplicaArchiveScope;
    actor: string;
    digest: string;
  }): Promise<void>;
  archive?(request: ReplicaArchiveCommand): Promise<unknown>;
  /** 目标重绑后，等传输任务撤销旧轮次并清空水位再放行请求。 */
  beginRound?(reset: () => Promise<void>): Promise<void>;
  isCurrent?(): boolean;
  /** 由宿主计算的实际存储目标摘要，只用于隔离本机缓存。 */
  readonly targetIdentity?: string;
  /** 前缀仅限定游标重建时的基线列举。增量页仍须检查整个库的删除和规则变更。 */
  index?(
    scope: string,
    receipt?: ReplicaIndexCursor,
    prefixes?: readonly string[],
    archivedDeletes?: (names: readonly string[]) => Promise<boolean>
  ): Promise<ReplicaIndex | undefined>;
  /** 只读核对原游标后的完整变更是否恰好等于本批裁剪。 */
  pruneCursor?(
    scope: string,
    receipt: ReplicaIndexCursor,
    names: readonly string[]
  ): Promise<string | undefined>;
  getListed?(name: string): Promise<Uint8Array | undefined>;
  /** 每次使用独立随机数，只接受由当前完整对象计算的响应。 */
  proveObject?(name: string, nonce: string): Promise<string | null>;
  proveObjects?(
    challenges: readonly { name: string; nonce: string }[]
  ): Promise<readonly (string | null)[] | null>;
  /** 仅供本轮归档读取器准备一组待核验的页，不参与裁剪。 */
  prepareRollup?(names: readonly string[]): Promise<void>;
  get(name: string): Promise<Uint8Array | undefined>;
  putImmutable(name: string, bytes: Uint8Array): Promise<void>;
  /** 已在存储端完成分页的提供方可一次交付完整目录。 */
  listAll?(prefix: string): Promise<readonly string[] | undefined>;
  /** 续读本地目录也要检查原会话归属，即使重绑到了相同目标。 */
  captureListingCheck?(): () => Promise<void>;
  list(
    prefix: string,
    after?: string
  ): Promise<{
    names: readonly string[];
    next?: string;
  }>;
  changes?(prefix: string, cursor?: string): Promise<ReplicaObjectChanges>;
  watch?(
    prefix: string,
    changed: () => void,
    state?: (value: ReplicaWatchState) => void
  ): () => void;
  deleteObjects?(names: readonly string[]): Promise<ReplicaDeletedObjects>;
}
export interface ReplicaEndpoint
  extends
    Partial<ReplicaPeerEndpoint>,
    Partial<ReplicaRollupEndpoint>,
    Partial<ReplicaFieldObjects> {
  preparePeerHorizon?(only?: "records"): Promise<void>;
  receivePeerBatch?(bytes: readonly Uint8Array[]): Promise<readonly ("known" | "invalid")[]>;
  readonly protocolEpoch: number;
  readonly compatibleReadEpochs?: readonly number[];
  schemaMaterial?(): Promise<Uint8Array>;
  acceptSchema?(input: ReplicaSchemaAnnouncement): void | Promise<void>;
  readonly configuration: ReplicaConfiguration;
  readonly profile: ReplicationProfile;
  schemaHistory?(): Promise<Uint8Array | undefined>;
  archiveStart?():
    | import("./archive-boundary").ArchiveBoundary
    | undefined
    | Promise<import("./archive-boundary").ArchiveBoundary | undefined>;
  checkpointSource(): ReplicaCheckpointSource | Promise<ReplicaCheckpointSource>;
  publicationCheckpointSource?(): ReplicaCheckpointSource | Promise<ReplicaCheckpointSource>;
  transferReceipt?():
    | ReplicaTransferReceipt
    | undefined
    | Promise<ReplicaTransferReceipt | undefined>;
  confirmTransfer?(receipt: ReplicaTransferReceipt): void | Promise<void>;
  checkpointPublicationReceipt?():
    | ReplicaCheckpointPublicationReceipt
    | undefined
    | Promise<ReplicaCheckpointPublicationReceipt | undefined>;
  confirmCheckpointPublication?(receipt: ReplicaCheckpointPublicationReceipt): void | Promise<void>;
  frames(): readonly Uint8Array[] | Promise<readonly Uint8Array[]>;
  framesPage(after?: string): Promise<ReplicaFramePage>;
  rebuildRollupPage?(
    input: RollupFrameRequest
  ): Uint8Array | undefined | Promise<Uint8Array | undefined>;
  prepareLocal?(): Promise<void>;
  prepareTransfer?(): Promise<void>;
  settleLocal?(): Promise<ReplicaLocalSettlement>;
  flushPublications?(): PublicationFlushResult | Promise<PublicationFlushResult>;
  flushPublicationsRemote?(): Promise<PublicationFlushResult>;
  retryRejectedInputs?(mode?: ReplicaInputRetryMode): Promise<ReplicaInputRetry>;
  knownEncodings(hashes: readonly string[]): readonly string[] | Promise<readonly string[]>;
  receive(
    bytes: Uint8Array,
    sourceProtocolEpoch?: number
  ): Promise<"known" | "incompatible" | "invalid">;
  receiveBatch?(
    frames: readonly Uint8Array[],
    sourceProtocolEpoch: number
  ): Promise<readonly ("known" | "invalid" | "incompatible")[]>;
  reconcile(
    progress?: ReplicaProgressListener,
    replay?: { force: boolean; target: string }
  ): void | Promise<void>;
  reconcileRemote?(options?: { retryFailed?: boolean; forceHistory?: boolean }): Promise<void>;
  refreshProjections?(): void | Promise<void>;
  resourceCollectionHeld?(): boolean | Promise<boolean>;
  admitMaintenancePublication?(
    request: unknown
  ): ReplicaAdmittedPublication | Promise<ReplicaAdmittedPublication>;
  backlog(): ReplicaBacklog | Promise<ReplicaBacklog>;
  localPending?(): boolean | Promise<boolean>;
  localSequence?(): string | Promise<string>;
  setDiagnosticRound?(round: string): void | Promise<void>;
  onCommitted(listener: (change: ReplicaCommitted) => void): () => void;
}
export interface ReplicaDataScope {
  readonly schemaRevision: number;
  readonly profile: string;
}
export interface ReplicaArchiveMaintenance {
  resume?(state: ReplicaArchiveState, context: ReplicaMaintenanceContext): Promise<void>;
  collect?(state: ReplicaArchiveState, context: ReplicaMaintenanceContext): Promise<void>;
  readonly scope?: ReplicaArchiveScope;
  inspect(
    state: ReplicaArchiveState,
    context: ReplicaMaintenanceContext
  ): Promise<ReplicaArchiveInspection | undefined>;
  build(
    task: ReplicaArchiveTask,
    check: () => void,
    context: ReplicaMaintenanceContext
  ): Promise<string | undefined>;
}

export interface ReplicaMaintenanceContext {
  /** 空闲整理按页借用主库，普通收发优先于下一页。 */
  exclusive?<T>(operation: () => Promise<T>): Promise<T>;
  yieldToSync?(): Promise<void>;
  checkArchive?(): void;
  readonly remoteWake?: number;
  readonly shouldYield?: () => boolean;
  readonly noRemoteCollection?: boolean;
  /** 收齐删除回执后登记，逐件确认缺失后才能调用返回的确认函数。 */
  trackPrune?(names: readonly string[]): (() => Promise<void>) | undefined;
  onDeletePermission?(forbidden: boolean): void;
  readonly onProgress?: ReplicaProgressListener;
  onRollupUpload?(bytes: number): void;
  readonly rollupUnion?: Readonly<Record<string, string>>;
  readonly generation: number;
  readonly dataRoot: string;
  readonly eventRoots: readonly string[];
  check(): void;
  peers(): Promise<ReplicaPeerView>;
  peersInExclusive?(): Promise<ReplicaPeerView>;
  onArchiveProgress?(peers: ReplicaPeerView, progress: ArchiveProgress): void;
  onRollupWait?(peers: ReplicaPeerView, actors: readonly string[]): void;
  publishAdmitted?(request: unknown): Promise<string>;
}
export async function runReplicaCollectionControl(
  context: ReplicaMaintenanceContext,
  resources: ReplicaResourceGcChannel | undefined,
  history: ReplicaFactGcChannel | undefined
): Promise<"idle" | void> {
  const files = await resources?.run(context);
  const facts = await history?.run(context);
  if (files === "idle" && (!history || facts === "idle")) return "idle";
}

type Trigger = NonNullable<ReplicaDiagnosticDetail["trigger"]>;
type SyncStep = NonNullable<ReplicaDiagnosticDetail["step"]>;
type PayloadKind = Exclude<ReplicaDiagnosticDetail["payloadKind"], "check" | undefined>;
export interface ReplicaResourceSyncContext {
  readonly noRemoteCollection?: boolean;
  readonly publication?: {
    readonly target: string;
    receipt?: ReplicaTransferReceipt["resources"];
  };
  readonly onTransfer?: (direction: "upload" | "download", bytes: number) => void;
  readonly continuation?: boolean;
  readonly drain?: object;
  readonly shouldYield?: (work?: "proofs") => boolean;
  readonly onProgress?: ReplicaProgressListener;
  readonly configuration: ReplicaSyncConfiguration;
  canIdlePrefetch(): boolean;
}
function readDataScope(input: unknown): ReplicaDataScope {
  const value = readObject(input);
  if (
    !Number.isSafeInteger(value.schemaRevision) ||
    Number(value.schemaRevision) < 1 ||
    typeof value.profile !== "string" ||
    !/^[0-9a-f]{64}$/.test(value.profile)
  )
    throw new Error("REPLICA_DATA_SCOPE_INVALID: 原数据命名空间无效，原材料保留");
  return { schemaRevision: Number(value.schemaRevision), profile: value.profile };
}
export type ReplicationStatus = {
  readonly pendingLargeUploads?: readonly import("./resource-sync-page").PendingLargeUpload[];
  readonly checkpointPublished?: boolean;
  readonly deleteForbidden?: boolean;
  readonly progress?: ReplicaSyncProgress;
  readonly pendingLocal?: boolean;
  readonly retryAt?: number;
  readonly retryError?: string;
  readonly watchState?: ReplicaWatchState;
  readonly lastSyncedAt?: number;
  readonly lastCheckedAt?: number;
  readonly quietCheck?: boolean;
  readonly sessionId?: string;
  readonly revision?: number;
  readonly roundId?: string;
  readonly roundStages?: readonly ReplicaSyncProgress["stage"][];
  readonly checkObservation?: ReplicaSyncProgress;
  readonly roundStartedAt?: number;
  readonly activeTrigger?: ReplicaSyncTrigger;
  readonly recentRounds?: readonly ReplicaSyncRoundSummary[];
  readonly historyCollection?: {
    readonly canPlan: boolean;
    readonly canExecute: boolean;
    readonly plans: readonly ReplicaFactGcProgress[];
  };
  readonly collection?: {
    readonly canPlan: boolean;
    readonly canExecute: boolean;
    readonly plans: readonly ReplicaResourceGcProgress[];
  };
  readonly peers?: ReplicaPeerView;
  readonly archiveProgress?: ArchiveProgress;
  readonly archivePreparation?: { stage: "verify" | "repair"; startedAt: number; files?: number };
  readonly rollupWaitingActors?: readonly string[];
  readonly phase: "stopped" | "idle" | "syncing" | "waiting" | "error";
  readonly error?: string;
  readonly backlog?: ReplicaBacklog;
  readonly resources?: {
    readonly examined: number;
    readonly pending: number;
    readonly failed: readonly {
      id: string;
      error: string;
    }[];
  };
};

export interface ReplicaLocalSettlement {
  readonly sequence: string;
  readonly pending: boolean;
  readonly backlog: ReplicaBacklog;
}

const pendingCapture = (error: unknown) =>
  /^(?:Error: )?REPLICA_CAPTURE_PENDING:/.test(
    error instanceof Error ? error.message : String(error)
  );

interface CheckedRound {
  readonly index: ReplicaIndex;
  readonly head: ReplicaArchiveState;
  current(): boolean;
}
interface RoundIndex extends ReplicaIndex {
  /** 已核验基线之后的变化。仍按完整目录收发，不能凭目录进度确认检查点。 */
  readonly changes?: readonly string[];
  /** 设备补收被编辑打断时，留住原始清单，不能只核对后到的设备变更。 */
  readonly pendingPeers?: readonly string[];
}

interface PreparedLocalCommit {
  readonly since: number;
  pending(): Promise<boolean>;
}

export class AutomaticReplicaSync {
  readonly #peers: ReplicaPeerChannel | undefined;
  #peerView: ReplicaPeerView | undefined;
  readonly libraryRoot: string;
  readonly dataRoot: string;
  readonly dataScope: ReplicaDataScope;
  readonly eventsRoot: string;
  readonly #readEventRoots: readonly string[];
  readonly #readProtocolEpochs: readonly number[];
  readonly #schemas = new Set<string>();
  #round = 0;
  #revision = 0;
  #roundStages = new Set<ReplicaSyncProgress["stage"]>();
  #lastStage: ReplicaSyncProgress["stage"] | undefined;
  #activePhase: ReplicaDiagnosticPhase = "lifecycle";
  #timing = this.newTiming();
  #known = 0;
  readonly #session = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  #status: ReplicationStatus = { phase: "stopped" };
  #running = false;
  #backgroundUntil?: number;
  #lifecycleGeneration = 0;
  #projectionDay: string | undefined;
  #checkpointUploaded = false;
  #publication?: AbortController;
  #schemaHistoryUploaded = false;
  #schemaHistoryDigest?: string;
  #archivePreparation?: ReplicationStatus["archivePreparation"];
  #repairParts?: { target?: string; names: ReadonlySet<string> };
  #enrolling = false;
  #nextEnrollment = 0;
  #recovery = new ReplicaSchemaRecovery();
  #rollupUnion: Readonly<Record<string, string>> | undefined;
  #rollupNames: string | undefined;
  #rollupScan?: {
    readonly pages: AsyncGenerator<RollupStep, void>;
    intake?: boolean;
    readonly cursor?: string;
  };
  #rollupCache = new Map<string, Uint8Array>();
  #rollupCacheBytes = 0;
  #receivingCursor?: string;
  #receivingCoverage?: Readonly<Record<string, string>>;
  #rollupArchive: ReplicaRollupWitness | undefined;
  #rollupPending = false;
  #recheckArchive = false;
  #providerGeneration = 0;
  #deleteForbidden = false;
  #waitingForPreparation = false;
  #backlog: ReplicaBacklog | undefined;
  #receipt?: ReplicaTransferReceipt;
  #resourcePublication?: ReplicaResourceSyncContext["publication"];
  #discovery?: RoundIndex;
  #skippedRollup = false;
  #collectionSeen?: boolean;
  #idleCollection?: ReplicaIndexCursor;
  #savedReceipt?: ReplicaTransferReceipt;
  #restoreReceipt = true;
  #frameCursor: string | undefined;
  #providerCursor: string | undefined;
  #published = new Set<string>();
  #dirty = false;
  #remoteWake = 0;
  #task: Promise<void> | undefined;
  #retirement?: Promise<void>;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #maintenancePending = false;
  #pendingWatermark?: { due: number; deadline: number };
  #interruptPeerRead?: () => void;
  #earlyIndex?: {
    trigger: Trigger;
    receipt: ReplicaTransferReceipt;
    target: string;
    wake: number;
    started: number;
    task: Promise<ReplicaIndex | undefined>;
  };
  #idleMaintenance?: Promise<void>;
  #interruptIdleWait?: () => void;
  #maintenanceStep?: Promise<unknown>;
  #pendingPrune?: { receipt: ReplicaIndexCursor; names: readonly string[] };
  #maintenanceGeneration = 0;
  #maintenanceInterrupt = 0;
  #maintenanceRebind?: number;
  #configuration: ReplicaSyncConfiguration;
  #pollOverride: number | undefined;
  #failures = 0;
  #slowPreparations = 0;
  #retryAt: number | undefined;
  #serverRetryAt: number | undefined;
  #failureError: string | undefined;
  #blockedInput?: RejectedReplicaInput;
  #replayError?: Error;
  #forceHistory = false;
  #nextInputCheck = 0;
  #rebuiltCursors = new Set<ReplicaIndex["rebuild"] | "frames" | "changes">();
  #pendingLocal = false;
  #deferredLocal = false;
  #localQueuedAt?: number;
  #listing = false;
  #preparingLocal?: Promise<void>;
  #localWake = 0;
  #checkingIdle?: Promise<void>;
  #captureFailure?: Error;
  #extraRead?: Promise<void>;
  readonly #pushReads = new Map<string, Promise<Uint8Array | undefined>>();
  #pushQueuedAt?: number;
  #localTimer: ReturnType<typeof setTimeout> | undefined;
  #pushTimer: ReturnType<typeof setTimeout> | undefined;
  #pushAvailable = false;
  #watchGeneration = 0;
  #connectionRevision = 0;
  #watchState: ReplicaWatchState = "unsupported";
  #lastSyncedAt: number | undefined;
  #lastCheckedAt: number | undefined;
  #trigger: Trigger = "follow-up";
  #activeTrigger: ReplicaSyncTrigger | undefined;
  #roundStartedAt: number | undefined;
  #roundUploaded = 0;
  #roundDownloaded = 0;
  #roundAttachmentChunks = 0;
  #roundRollupReused = 0;
  #recentRounds: ReplicaSyncRoundSummary[] = [];
  #quietCheck = false;
  readonly #transfers = new Map<
    PayloadKind,
    { uploadBytes: number; downloadBytes: number; count: number }
  >();
  #lastForeground = Number.NEGATIVE_INFINITY;
  #stopWatch: (() => void) | undefined;
  #stopLocal: (() => void) | undefined;
  #listeners = new Set<(status: ReplicationStatus) => void>();
  #resources: ReplicationStatus["resources"];
  constructor(
    readonly endpoint: ReplicaEndpoint,
    readonly provider: ReplicaObjectProvider,
    readonly schemaRevision = 1,
    pollMilliseconds?: number,
    private readonly syncResources?: (
      check: () => void,
      context: ReplicaResourceSyncContext
    ) => Promise<NonNullable<ReplicationStatus["resources"]>>,
    dataScope?: ReplicaDataScope,
    readonly diagnostics: ReplicaDiagnostics = new ReplicaDiagnostics(endpoint.configuration),
    private readonly maintenance?: (context: ReplicaMaintenanceContext) => Promise<void>,
    private readonly control?: (context: ReplicaMaintenanceContext) => Promise<"idle" | void>,
    configuration: ReplicaSyncConfiguration = defaultReplicaSyncConfiguration,
    private readonly encodeCheckpointPart?: CheckpointPartEncoder,
    private readonly resumePages?: ReplicaJoinPageCache & { clear(): Promise<void> },
    private readonly maintenanceSchedule: "after-transfer" | "idle" = "after-transfer",
    private readonly archive?: ReplicaArchiveMaintenance,
    private readonly startCollection?: (
      context: ReplicaMaintenanceContext,
      peers: ReplicaPeerView
    ) => Promise<boolean>
  ) {
    this.#configuration = readReplicaSyncConfiguration(configuration);
    if (
      pollMilliseconds !== undefined &&
      (!Number.isSafeInteger(pollMilliseconds) ||
        pollMilliseconds < 1 ||
        pollMilliseconds > 2_147_483_647)
    )
      throw new Error("REPLICA_SCHEDULE_INVALID");
    this.#pollOverride = pollMilliseconds;
    if (!Number.isSafeInteger(schemaRevision) || schemaRevision < 1)
      throw new Error("复制 schema 代次无效");
    this.libraryRoot = libraryObjectRoot(
      endpoint.configuration.source,
      endpoint.configuration.epoch
    );
    this.dataScope = readDataScope(dataScope ?? { schemaRevision, profile: endpoint.profile.hash });
    if (
      this.dataScope.schemaRevision > schemaRevision ||
      (this.dataScope.schemaRevision === schemaRevision &&
        this.dataScope.profile !== endpoint.profile.hash)
    )
      throw new Error("REPLICA_DATA_SCOPE_INVALID: 原数据命名空间不能超出当前结构代次");
    this.dataRoot = replicaCheckpointPrefix(
      this.libraryRoot,
      this.dataScope,
      endpoint.protocolEpoch
    );
    if (
      endpoint.protocolEpoch !== undefined &&
      (!Number.isSafeInteger(endpoint.protocolEpoch) ||
        endpoint.protocolEpoch < 1 ||
        !endpoint.schemaMaterial ||
        !endpoint.acceptSchema)
    )
      throw new Error("REPLICA_PROTOCOL_EPOCH_INVALID: 缺少共享规则接纳端口");
    this.eventsRoot = `${this.libraryRoot}data/epoch-${endpoint.protocolEpoch ?? 1}/events/`;
    this.#readProtocolEpochs = replicaReadProtocolEpochs(
      endpoint.protocolEpoch ?? 1,
      endpoint.compatibleReadEpochs
    );
    this.#readEventRoots = this.#readProtocolEpochs.map(
      epoch => `${this.libraryRoot}data/epoch-${epoch}/events/`
    );
    this.#peers =
      endpoint.protocolEpoch !== undefined && supportsReplicaPeers(endpoint)
        ? new ReplicaPeerChannel(
            endpoint,
            provider,
            this.libraryRoot,
            prefix => this.names(prefix),
            schemaRevision,
            provider instanceof RejoinReader
          )
        : undefined;
  }
  retryState(): {
    readonly failures: number;
    readonly slowPreparations?: number;
    readonly retryAt?: number;
    readonly httpStatus?: number;
    readonly serverRetryAt?: number;
    readonly replayError?: string;
    readonly waitingForRule?: boolean;
  } {
    return {
      failures: this.#failures,
      slowPreparations: this.#slowPreparations || undefined,
      retryAt: this.#retryAt ?? this.#serverRetryAt,
      serverRetryAt: this.#serverRetryAt,
      httpStatus: replicaHttpFailure(this.#failureError)?.status,
      replayError: this.#replayError?.message,
      waitingForRule: this.#blockedInput?.code === "REPLICA_INPUT_INCOMPATIBLE" || undefined,
    };
  }
  restoreRetryState(value: ReturnType<AutomaticReplicaSync["retryState"]>): void {
    if (
      this.#running ||
      !Number.isSafeInteger(value.failures) ||
      value.failures < 0 ||
      (value.slowPreparations !== undefined &&
        (!Number.isSafeInteger(value.slowPreparations) || value.slowPreparations < 0)) ||
      (value.retryAt !== undefined && !Number.isSafeInteger(value.retryAt)) ||
      (value.serverRetryAt !== undefined &&
        (!Number.isSafeInteger(value.serverRetryAt) ||
          value.retryAt === undefined ||
          value.serverRetryAt > value.retryAt)) ||
      (value.httpStatus !== undefined &&
        (!Number.isInteger(value.httpStatus) ||
          value.httpStatus < 400 ||
          value.httpStatus > 599)) ||
      (value.replayError !== undefined && typeof value.replayError !== "string")
    )
      throw new Error("REPLICA_SCHEDULE_INVALID");
    this.#failures = value.failures;
    this.#slowPreparations = value.slowPreparations ?? 0;
    this.#retryAt = value.retryAt;
    this.#serverRetryAt = value.serverRetryAt;
    this.#failureError = value.httpStatus
      ? `REPLICA_HTTP_${value.httpStatus}`
      : this.#slowPreparations
        ? "REPLICA_FAILURE"
        : undefined;
    if (value.waitingForRule === true) this.#blockedInput = new RejectedReplicaInput(false);
    this.#replayError = value.replayError === undefined ? undefined : new Error(value.replayError);
  }
  get configuration(): ReplicaSyncConfiguration {
    return this.#configuration;
  }
  private get configurationBlocked() {
    return this.#status.error?.startsWith(replicaConfigurationIncompatible);
  }
  get pollMilliseconds(): number {
    return this.#pollOverride ?? this.#configuration.pollIntervalMs;
  }
  configure(value: ReplicaSyncConfiguration): void {
    const previouslyEnabled = this.#configuration.autoSyncEnabled;
    const previousMode = this.#configuration.resourceDownloadMode;
    this.#configuration = readReplicaSyncConfiguration(value);
    this.#pollOverride = undefined;
    if (!value.autoSyncEnabled) {
      if (this.#task && this.#backgroundUntil !== undefined) this.#deferredLocal = true;
      this.#maintenanceGeneration++;
      this.#interruptIdleWait?.();
      this.#maintenancePending = false;
      this.#earlyIndex = undefined;
      this.#pendingWatermark = undefined;
      this.#localQueuedAt = this.#pushQueuedAt = undefined;
      clearTimeout(this.#localTimer);
      this.#localTimer = undefined;
    }
    if (previouslyEnabled !== value.autoSyncEnabled) {
      this.bindWatch();
      this.statusChanged(this.#status);
    }
    if (!value.autoSyncEnabled && !this.#task && !this.configurationBlocked)
      this.statusChanged({
        phase: this.#pendingLocal ? "waiting" : "idle",
        backlog: this.#backlog,
        resources: this.#resources,
      });
    this.armTimer();
    if (previousMode !== value.resourceDownloadMode && value.autoSyncEnabled && this.#running)
      this.schedule("configuration");
  }
  async refreshPending(pendingLocal?: boolean): Promise<void> {
    if (pendingLocal !== undefined) this.#pendingLocal = pendingLocal;
    else if (this.endpoint.localPending) this.#pendingLocal = await this.endpoint.localPending();
    else if (supportsReplicaPeers(this.endpoint)) {
      await this.endpoint.preparePeerHorizon?.();
      const position = await this.endpoint.peerPosition();
      const view = await this.endpoint.peerView();
      const own = view.devices.find(device => device.current);
      this.#pendingLocal =
        !position.settled ||
        own?.state !== "active" ||
        own.watermark?.settled !== true ||
        (own.watermark.applied[this.endpoint.configuration.actor] ?? "0") !==
          position.localSequence;
    }
    if (this.#running && !this.#task) this.publishPending();
  }
  private publishPending() {
    // 本机队列变化不能清除上一轮错误，直到下一次同步真正开始。
    const { phase } = this.#status;
    if (phase === "error" || phase === "syncing") this.statusChanged(this.#status);
    else if (this.#pendingLocal || phase === "waiting")
      this.statusChanged({ ...this.#status, phase: this.#pendingLocal ? "waiting" : "idle" });
  }
  localCommitted(prepared?: PreparedLocalCommit): void {
    this.#localWake++;
    this.#interruptPeerRead?.();
    if (this.endpoint.settleLocal && this.#running) {
      if (
        this.#task &&
        this.#status.phase === "syncing" &&
        (this.#configuration.autoSyncEnabled || this.#backgroundUntil === undefined)
      ) {
        // 归档续页期间不会进入空闲收尾，等到那时再查队列会让正文一直排在归档之后。
        if (this.#rollupScan && this.#configuration.autoSyncEnabled) this.queueLocal();
        else this.#pendingLocal = true;
        return;
      }
      if (!this.#task && this.#status.phase === "idle" && this.#configuration.autoSyncEnabled) {
        this.#checkingIdle ??= this.checkIdleCapture(prepared);
        return;
      }
    }
    this.queueLocal(prepared ? Date.now() - prepared.since : 0);
  }
  private async checkIdleCapture(prepared?: PreparedLocalCommit): Promise<void> {
    // 提交通知可能晚于本轮排空队列。只给原会话仍未发布的编辑安排传输。
    const started = Date.now(),
      generation = this.#lifecycleGeneration,
      round = this.#round;
    const active = () =>
      this.#running &&
      generation === this.#lifecycleGeneration &&
      round === this.#round &&
      !this.#task;

    try {
      // 刚完成正文准备且原生仍有待发时，目录读取可与捕获并行。发布和收尾仍须核对实际队列。
      if (
        prepared &&
        this.#pushAvailable &&
        this.endpoint.prepareLocal &&
        (await prepared.pending())
      ) {
        if (active()) this.queueLocal(Date.now() - prepared.since);
        return;
      }
      const checked = await this.checkCapturedWork();
      if (active() && (checked?.state.pending || checked?.wake !== this.#localWake))
        this.queueLocal(Date.now() - started);
    } catch (error) {
      if (active()) {
        this.diagnostics.changed("capture", "unconfirmed", {}, error);
        this.queueLocal();
      }
    } finally {
      this.#checkingIdle = undefined;
    }
  }
  private queueLocal(checkedMs = 0): void {
    this.#pendingLocal = true;
    if (this.#running && this.#configuration.autoSyncEnabled && this.#localQueuedAt === undefined) {
      this.#localQueuedAt = Date.now();
      this.diagnostics.emit("capture", "start", { trigger: "local", watchState: this.#watchState });
      if (this.#listing) this.prepareLocalCapture();
    }
    if (this.#task && this.#backgroundUntil !== undefined && !this.#configuration.autoSyncEnabled) {
      // 只收尾离开前授权的手动轮次，后续提交留到下一次主动同步。
      this.#deferredLocal = true;
      this.publishPending();
      return;
    }
    if (this.#task) {
      this.#dirty = true;
      if (this.#trigger !== "manual") this.#trigger = "local";
    } else if (this.#running) this.publishPending();
    this.armLocalCommit(checkedMs);
  }
  private canWakeIncrementally() {
    return (
      this.#watchState === "connected" &&
      !!(this.#providerCursor || this.#receipt?.cursor) &&
      this.#retryAt === undefined &&
      !this.#replayError &&
      !this.#blockedInput &&
      !this.#rollupScan &&
      !this.#pendingPrune &&
      this.#backgroundUntil === undefined
    );
  }
  private armLocalCommit(checkedMs = 0): void {
    if (this.configurationBlocked) return;
    if (
      this.#retryAt !== undefined &&
      Date.now() < this.#retryAt &&
      (this.#deferredLocal || pendingCapture(this.#failureError))
    )
      return;
    if (
      this.#localQueuedAt !== undefined &&
      !this.#task &&
      this.#running &&
      this.#configuration.autoSyncEnabled &&
      (this.#pushAvailable || this.#replayError || this.#backgroundUntil !== undefined) &&
      !this.#localTimer
    ) {
      // 有可接续的游标时只合并同一小批编辑。目录重建和故障恢复仍沿用较长的合并期。
      const delay = Math.max(0, (this.canWakeIncrementally() ? 24 : 150) - Math.max(0, checkedMs));
      this.#localTimer = setTimeout(() => {
        this.#localTimer = undefined;
        this.schedule("local");
      }, delay);
      this.#localTimer.unref?.();
      // 无合并等待时由轮次先排入标记，再并行读取目录和转换原件，避免标记排在转换之后。
      if (delay > 0) this.prepareLocalCapture();
    }
  }
  /** 受原生服务保护时可继续实时订阅，普通轮询与空闲维护仍留给前台。 */
  private get canWatch(): boolean {
    return this.#backgroundUntil === undefined || this.#backgroundUntil === Infinity;
  }
  setBackgroundDeadline(until: number | undefined): void {
    if (this.#backgroundUntil === until) return;
    const expired = this.#backgroundUntil !== undefined && Date.now() >= this.#backgroundUntil;
    this.#backgroundUntil = until;
    this.#earlyIndex = undefined;
    if (!this.#running) return;
    if (this.canWatch) {
      // 独立系统刷新启动时没有订阅，前台接管后才首次建立。
      if (expired || !this.#stopWatch) this.bindWatch();
    } else {
      // 原生提交通知可能迟到。手动收尾只传已读取的数据，不再获取会补捕获的新发件页。
      if (this.#task && !this.#configuration.autoSyncEnabled) this.#deferredLocal = true;
      this.#maintenanceGeneration++;
      this.#maintenanceInterrupt++;
      this.#interruptIdleWait?.();
      if (
        this.#watchState === "reconnecting" ||
        this.#watchState === "disconnected" ||
        (this.#stopWatch && until !== undefined && Date.now() >= until)
      )
        this.deferWatch();
      // 切走前的最后一批写入不再等合并定时器，也不能借切后台跳过原有退避。
      if (
        this.#configuration.autoSyncEnabled &&
        (this.#pendingLocal || this.#pendingWatermark !== undefined) &&
        !this.#task &&
        this.#retryAt === undefined
      ) {
        this.#localQueuedAt ??= Date.now();
        this.schedule("local");
      }
    }
    this.armTimer();
  }
  private deferWatch(): void {
    // 断开订阅只撤销后续通知，已收到的变化仍须在剩余时间内补拉。
    const queued = this.#pushTimer !== undefined;
    clearTimeout(this.#pushTimer);
    this.#pushTimer = undefined;
    this.#watchGeneration++;
    this.#stopWatch?.();
    this.#stopWatch = undefined;
    this.#pushAvailable = false;
    this.#watchState = "disconnected";
    this.statusChanged(this.#status);
    if (queued) this.schedule("push");
  }
  /** 系统唤醒只做本轮自动收发，不清除离线退避，也不为此建立实时订阅。 */
  async runBackgroundCheck(): Promise<boolean> {
    if (
      !this.#running ||
      !this.#configuration.autoSyncEnabled ||
      this.#backgroundUntil === undefined ||
      Date.now() >= this.#backgroundUntil ||
      (this.#retryAt !== undefined && Date.now() < this.#retryAt)
    )
      return false;
    await this.perform("poll");
    return this.#running && this.#status.phase === "idle" && !this.#pendingLocal;
  }
  async foreground(): Promise<void> {
    if (
      !this.#running ||
      !this.#configuration.autoSyncEnabled ||
      !this.#configuration.syncOnForeground ||
      Date.now() - this.#lastForeground < 15_000 ||
      (this.#retryAt !== undefined && Date.now() < this.#retryAt)
    )
      return;
    this.#lastForeground = Date.now();
    await this.perform("foreground");
  }
  get status(): ReplicationStatus {
    return this.#status;
  }
  private enrichProgress(progress: ReplicaSyncProgress): ReplicaSyncProgress {
    const trigger = progress.trigger ?? this.#activeTrigger;
    const startedAt = progress.startedAt ?? this.#roundStartedAt;
    if (trigger === progress.trigger && startedAt === progress.startedAt) return progress;
    return { ...progress, ...(trigger ? { trigger } : {}), ...(startedAt ? { startedAt } : {}) };
  }
  private revealTransfer(progress: ReplicaSyncProgress): void {
    if (!this.#quietCheck || !this.#running) return;
    this.#quietCheck = false;
    this.#lastStage = progress.stage;
    this.#roundStages.add(progress.stage);
    this.statusChanged({ ...this.#status, progress: this.enrichProgress(progress) });
  }
  private readonly progress = (progress: ReplicaSyncProgress) => {
    if (!this.#running || this.#status.phase !== "syncing") return;
    this.#lastStage = progress.stage;
    if (progress.stage !== "syncing-resources" || progress.total || progress.bytesTotal)
      this.#roundStages.add(progress.stage);
    this.reportProgress(this.enrichProgress(progress));
  };
  private readonly reportProgress = throttleReplicaProgress(enriched => {
    if (!this.#running || this.#status.phase !== "syncing") return;

    if (this.#quietCheck) {
      if (enriched.stage === "checking-remote") {
        this.statusChanged({ ...this.#status, checkObservation: enriched });
        return;
      }
      if (
        enriched.stage !== "downloading-changes" &&
        enriched.stage !== "verifying-facts" &&
        !enriched.applyStep &&
        enriched.stage !== "writing-changes" &&
        enriched.stage !== "publishing-rollup" &&
        enriched.stage !== "verifying-rollup" &&
        !(enriched.stage === "syncing-resources" && enriched.total)
      )
        return;
      this.#quietCheck = false;
    }
    this.statusChanged({ ...this.#status, progress: enriched });
  });
  private maintenanceContext(): ReplicaMaintenanceContext {
    const generation = this.#providerGeneration;
    const lifecycle = this.#lifecycleGeneration;
    const check = () => {
      if (!this.#running) throw new DOMException("资料库维护已停止", "AbortError");
      if (this.#lifecycleGeneration !== lifecycle)
        throw new DOMException("资料库维护已更换", "AbortError");
      if (this.#providerGeneration !== generation)
        throw new ReplicaProviderSessionChanged("资料库提供方已改变");
    };
    return {
      generation,
      onArchiveProgress: (peers, archiveProgress) => {
        check();
        if (
          this.#peerView &&
          this.#status.phase === "idle" &&
          canonicalJson(this.#peerView) === canonicalJson(peers)
        )
          this.statusChanged({ ...this.#status, archiveProgress });
      },
      onDeletePermission: forbidden => {
        check();
        this.#deleteForbidden = forbidden;
      },
      onProgress: this.progress,
      dataRoot: this.dataRoot,
      eventRoots: [this.eventsRoot],
      onRollupUpload: bytes => this.transferred("rollup", "upload", bytes),
      rollupUnion: this.#rollupUnion,
      check,
      peers: async () => {
        check();
        if (!this.#peers) throw new Error("REPLICA_PEER_UNAVAILABLE");
        return this.#peers.inspect(await this.names(this.libraryRoot + "peers/"), check);
      },
      publishAdmitted: async input => {
        check();
        if (!this.endpoint.admitMaintenancePublication)
          throw new Error("REPLICA_ADMISSION_UNAVAILABLE");
        const admission = await this.endpoint.admitMaintenancePublication(input),
          frame = Uint8Array.from(admission.frame),
          limits = { maxBytes: 16 * 1024 * 1024, maxMutations: 100000, maxDependencies: 100000 };
        if (frame.length > limits.maxBytes) throw new Error("REPLICA_ADMISSION_INVALID");
        const decoded = this.endpoint.readFieldObject
          ? await inflateReplicaLocalWire(frame, (kind, hash) =>
              this.endpoint.readFieldObject!(kind, hash)
            )
          : frame;
        const expandedLimits = { ...limits, maxBytes: Math.max(limits.maxBytes, decoded.length) };
        const publication = readReplicaPublicationFrame(decoded, admission.profile, expandedLimits),
          event =
            publication?.event ?? decodeReplicaEvent(decoded, admission.profile, expandedLimits);
        if (
          event.source !== this.endpoint.configuration.source ||
          event.epoch !== this.endpoint.configuration.epoch ||
          (publication &&
            (publication.group.events.length !== 1 || publication.group.events[0] !== event.id))
        )
          throw new Error("REPLICA_ADMISSION_INVALID: 核准事实不能越出范围或夹带其他发布成员");
        await this.fieldClosure(frame, "publish");
        const name = `${this.eventsRoot}${bytesHash(frame)}.bin`;
        if (!(await replicaObjectExists(this.provider, name))) {
          check();
          await this.provider.putImmutable(name, frame);
          check();
          this.transferred("events", "upload", frame.byteLength);
          this.diagnostics.emit("transport", "upload", {
            bytes: frame.byteLength,
            eventHash: bytesHash(frame),
          });
        }
        const saved = await this.provider.get(name);
        check();
        if (!saved || saved.length !== frame.length || bytesHash(saved) !== bytesHash(frame))
          throw new Error("REPLICA_ADMISSION_INVALID: 核准事实的耐久原件不符");
        this.rememberPublished(name);
        return name;
      },
    };
  }
  private async enrollArchive(context: ReplicaMaintenanceContext, interrupted: Promise<void>) {
    const peers = this.#peerView;
    const own = peers?.devices.find(device => device.current);
    if (
      !this.provider.enrollArchive ||
      !peers?.verified ||
      peers.localPending ||
      own?.state !== "active" ||
      !own.watermark?.settled ||
      this.#rollupScan ||
      this.#receivingCoverage ||
      this.#rollupPending
    )
      return "legacy";
    const scope = replicaArchiveScope(own.watermark);
    if (
      scope.profile !== this.endpoint.profile.hash ||
      scope.schemaRevision !== this.schemaRevision ||
      scope.protocolEpoch !== 1 ||
      own.actor !== this.endpoint.configuration.actor
    )
      return "legacy";
    const target = this.provider.targetIdentity;
    const check = () => {
      context.check();
      if (this.provider.isCurrent?.() === false || target !== this.provider.targetIdentity)
        throw new ReplicaProviderSessionChanged();
    };
    const startedAt = Date.now();
    this.#archivePreparation = { stage: "verify", startedAt };
    this.statusChanged(this.#status);
    try {
      if (scope.profile !== this.dataScope.profile && !this.#schemaHistoryDigest) {
        const history = await this.endpoint.schemaHistory?.();
        check();
        if (!history || context.shouldYield?.()) return;
        this.#schemaHistoryDigest = bytesHash(history);
      }
      check();
      if (this.provider.archive || context.shouldYield?.()) return;
      // 旧插件会在一次调用内连续核验多批。撤销只中止等待，原请求结束前不再启动第二份。
      const request = this.provider.enrollArchive({
        scope,
        actor: own.actor,
        digest: bytesHash(encodeReplicaPeerRecord(own.watermark)),
        members: peers.devices
          .filter(device => device.state === "active")
          .map(device => device.actor)
          .sort(),
        dataScope: this.dataScope,
        ...(this.#schemaHistoryDigest ? { schemaHistory: this.#schemaHistoryDigest } : {}),
      });
      this.#enrolling = true;
      const result = await Promise.race([
        request.finally(() => {
          this.#enrolling = false;
        }),
        interrupted,
      ]);
      check();
      if (!result || this.provider.archive) return;
      const durationMs = Date.now() - startedAt;
      this.diagnostics.emit("transport", "summary", { step: "archive-enroll", durationMs });
      if (result.active) {
        // 下一轮先向服务重查身份和接管状态，不能在正在收发的轮次里切换目录。
        this.schedule("push");
        return;
      }
      if (!result.repair) {
        // 耗时的登记未激活时，延后接续，防止高频推送密集触发核验。
        if (durationMs >= 5000) this.deferEnrollment();
        return "legacy";
      }
      await context.yieldToSync?.();
      check();
      if (this.provider.archive || this.#status.phase !== "idle") return;
      const repairStarted = Date.now();
      let reported = 0;
      this.#archivePreparation = { stage: "repair", startedAt: repairStarted };
      this.statusChanged(this.#status);
      const checkRepair = () => {
        check();
        if (this.provider.archive || this.endpoint.configuration.actor !== own.actor)
          throw new DOMException("归档补传的设备或空间已改变", "AbortError");
      };
      await repairReplicaArchiveInputs({
        scope,
        rollup: result.rollup,
        provider: this.provider,
        endpoint: this.endpoint,
        dataScope: this.dataScope,
        check: checkRepair,
        yieldToSync: context.yieldToSync,
        onCheckpointParts: names => {
          this.#repairParts = { target, names };
        },
        onUploaded: files => {
          const now = Date.now();
          if (files !== 1 && now - reported < 500) return;
          reported = now;
          this.#archivePreparation = { stage: "repair", startedAt: repairStarted, files };
          if (!this.#task) this.statusChanged(this.#status);
        },
      });
      checkRepair();
      this.schedule("push");
    } catch (error) {
      check();
      if (!(error instanceof DOMException && error.name === "AbortError")) {
        this.deferEnrollment();
        this.diagnostics.emit(
          "transport",
          "unconfirmed",
          {
            step: "archive-enroll",
            durationMs: Date.now() - startedAt,
          },
          error
        );
      }
      throw error;
    } finally {
      this.#repairParts = undefined;
      this.#archivePreparation = undefined;
      if (this.#running) this.statusChanged(this.#status);
    }
  }
  private deferEnrollment() {
    this.#nextEnrollment = Date.now() + 60_000;
    this.armTimer();
  }
  private startIdleMaintenance({
    collect,
    enroll,
    maintain,
    checked,
  }: {
    collect: boolean;
    enroll: boolean;
    maintain: boolean;
    checked?: CheckedRound;
  }): void {
    if (this.#idleMaintenance || this.#enrolling) return;
    const archive = this.provider.archive && this.archive;
    const run = async (context: ReplicaMaintenanceContext) => {
      if (!archive) return this.provider.archive ? undefined : this.maintenance?.(context);
      const { source, epoch, actor } = this.endpoint.configuration;
      const peer = this.#peerView?.devices.find(d => d.current);
      if (
        !this.#peerView?.verified ||
        this.#peerView.localPending ||
        peer?.state !== "active" ||
        !peer.watermark?.settled ||
        peer.actor !== actor
      )
        return;
      const scope = archive.scope ?? replicaArchiveScope(peer.watermark);
      if (
        source !== scope.source ||
        epoch !== scope.epoch ||
        this.endpoint.protocolEpoch !== scope.protocolEpoch ||
        this.schemaRevision !== scope.schemaRevision ||
        this.endpoint.profile.hash !== scope.profile ||
        peer.watermark.checkpoint !== scope.checkpoint
      )
        return;
      // 本轮空页只用来识别无需维护的情况。安装、回收和领取任务仍走独立核验。
      if (checked?.current() && !checked.head.task) {
        const state = checked.head;
        const installed = await this.endpoint.archiveStart?.();
        context.check();
        if (
          checked.current() &&
          canonicalJson(replicaArchiveScope(state)) === canonicalJson(replicaArchiveScope(scope)) &&
          ((!state.committed && !installed) ||
            (installed?.root === state.parent && installed.cleaned && state.reclaimed === true))
        ) {
          if (state.blocked || replicaVectorCovers(state.covered, peer.watermark.applied)) return;
          const inspection = await archive.inspect(structuredClone(state), context);
          context.check();
          if (
            !inspection ||
            !replicaArchiveDue(state, inspection.candidate, () => inspection.bytes)
          )
            return;
        }
      }
      let cleanup: ReplicaArchiveState | undefined;
      const resume = async () => {
        if (!archive.resume) return false;
        const current = await readReplicaArchive(this.provider, scope);
        context.check();
        if (!current?.committed || !current.members.includes(actor)) return false;
        const installed = await this.endpoint.archiveStart?.();
        if (installed?.root === current.parent) {
          if (installed.target !== current.target) throw new Error("REPLICA_ARCHIVE_INVALID");
          if (
            !current.task &&
            !current.blocked &&
            current.reclaimed === false &&
            !context.noRemoteCollection &&
            installed.cleaned
          ) {
            context.check();
            try {
              const result = await this.provider.archive?.({
                command: "collect",
                scope: replicaArchiveScope(current),
                root: current.parent,
                target: current.target,
                revision: current.revision,
              });
              const receipt = readObject(result);
              for (const value of [receipt.deleted, receipt.bytes])
                if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
                  throw new Error("REPLICA_ARCHIVE_INVALID");
              context.onDeletePermission?.(false);
              return true;
            } catch (error) {
              if (!(error instanceof Error && error.message === "REPLICA_DELETE_FORBIDDEN"))
                throw error;
              context.onDeletePermission?.(true);
            }
          }
          if (!installed.cleaned && !current.task) cleanup = current;
          return false;
        }
        try {
          await archive.resume(current, context);
        } finally {
          if ((await this.endpoint.archiveStart?.())?.root === current.parent)
            this.#maintenanceRebind = context.generation;
        }
        return true;
      };
      if (await resume()) return;
      const published = await runReplicaArchive({
        provider: this.provider,
        scope,
        actor,
        check: context.check,
        inspect: async state => {
          await context.yieldToSync?.();
          return archive.inspect(state, context);
        },
        build: (task, check) => archive.build(task, check, context),
      });
      if (published) await resume();
      else if (cleanup) await archive.collect?.(cleanup, context);
    };
    const context = this.maintenanceContext();
    const generation = this.#maintenanceGeneration;
    const interrupt = this.#maintenanceInterrupt;
    let wake = this.#remoteWake;
    const check = () => {
      context.check();
      if (generation !== this.#maintenanceGeneration)
        throw new DOMException("空闲整理已撤销", "AbortError");
    };
    const interrupted = new Promise<void>(resolve => {
      this.#interruptIdleWait = resolve;
    });
    const foreground = () => this.#task ?? this.#retirement;
    const waitForForeground = () => {
      const task = foreground();
      return task && Promise.race([task.catch(() => undefined), interrupted]).then(check);
    };
    const exclusive = async <T>(operation: () => Promise<T>): Promise<T> => {
      while (this.#task || this.#retirement) await waitForForeground();
      check();
      if (this.#status.phase !== "idle") throw new DOMException("资料库尚未结清", "AbortError");
      const step = Promise.resolve().then(() => {
        check();
        return operation();
      });
      this.#maintenanceStep = step;
      try {
        return await step;
      } finally {
        this.#maintenanceStep = undefined;
      }
    };
    const shouldYield = () =>
      this.#maintenanceInterrupt !== interrupt ||
      this.#remoteWake !== wake ||
      this.#pendingLocal ||
      !this.#running;
    const inspectPeers = (names: readonly string[]) => {
      if (!this.#peers) throw new Error("REPLICA_PEER_UNAVAILABLE");
      return this.#peers.inspect(names, () => {
        check();
        if (shouldYield()) throw new DOMException("设备核验已让出", "AbortError");
      });
    };
    const started = Date.now();
    this.#idleMaintenance = Promise.resolve()
      .then(async () => {
        while (this.#task || this.#retirement) await waitForForeground();
        check();
        if (shouldYield() || this.#status.phase !== "idle") return;
        const idle: ReplicaMaintenanceContext = {
          generation: context.generation,
          remoteWake: this.#remoteWake,
          dataRoot: context.dataRoot,
          eventRoots: context.eventRoots,
          rollupUnion: context.rollupUnion,
          onDeletePermission: forbidden => {
            check();
            context.onDeletePermission?.(forbidden);
            if (!this.#task) this.statusChanged(this.#status);
          },
          check,
          shouldYield,
          async yieldToSync() {
            while (foreground()) await waitForForeground();
            check();
          },
          exclusive,
          trackPrune: names => {
            check();
            const receipt = this.#receipt;
            if (!receipt || !this.provider.pruneCursor || this.#discovery) return;
            const target = this.provider.targetIdentity;
            const batch = { receipt, names };
            this.#pendingPrune = batch;
            return async () => {
              check();
              const observed = this.#remoteWake;
              const cursor = await this.provider.pruneCursor?.(this.indexScope(), receipt, names);
              await exclusive(async () => {
                check();
                if (
                  this.provider.isCurrent?.() === false ||
                  this.provider.targetIdentity !== target
                )
                  throw new ReplicaProviderSessionChanged("裁剪期间提供方已改变");
                if (
                  !cursor ||
                  cursor === receipt.cursor ||
                  this.#pendingPrune !== batch ||
                  this.#receipt?.binding !== receipt.binding ||
                  this.#receipt.cursor !== receipt.cursor ||
                  this.#rollupScan ||
                  this.#discovery
                )
                  throw new DOMException("裁剪期间远端目录已变化", "AbortError");
                // 只移动本会话的读取位置。耐久游标仍由下一轮正常收发确认。
                this.#receipt = { ...this.#receipt, cursor };
                this.#pendingPrune = undefined;
                wake = observed;
              });
            };
          },
          peers: async () => {
            check();
            const names = await this.names(this.libraryRoot + "peers/");
            return exclusive(() => inspectPeers(names));
          },
          onArchiveProgress: context.onArchiveProgress,
          onRollupWait: (peers, actors) => {
            check();
            if (
              !this.#task &&
              !shouldYield() &&
              this.#peerView &&
              canonicalJson(this.#peerView) === canonicalJson(peers)
            )
              this.statusChanged({ ...this.#status, rollupWaitingActors: actors });
          },
          peersInExclusive: async () => {
            check();
            return inspectPeers(await this.names(this.libraryRoot + "peers/"));
          },
        };
        if (enroll) {
          if (Date.now() < this.#nextEnrollment) return;
          this.#nextEnrollment = 0;
          const result = await this.enrollArchive(idle, interrupted);
          if (result !== "legacy" || shouldYield() || foreground() || this.#status.phase !== "idle")
            return;
        }
        if (!maintain) return;
        await run(idle);
        if (!collect || !this.startCollection || !this.#peerView || shouldYield()) return;
        const available = () => {
          check();
          if (
            shouldYield() ||
            foreground() ||
            this.#status.phase !== "idle" ||
            !this.#configuration.autoSyncEnabled ||
            this.#backgroundUntil !== undefined ||
            this.provider.isCurrent?.() === false
          )
            throw new DOMException("自动整理已让出", "AbortError");
        };
        available();
        if (await this.startCollection({ ...idle, check: available }, this.#peerView)) {
          check();
          this.#collectionSeen = true;
          this.#idleCollection = undefined;
          this.statusChanged(this.#status);
          this.schedule("push");
        }
      })
      .catch(error => {
        if (error instanceof ReplicaProviderSessionChanged) {
          if (this.#running && this.#providerGeneration === context.generation) {
            // 游标归收发任务所有，后台不能重置另一轮正在使用的游标。
            this.#maintenanceRebind = context.generation;
            this.schedule("connected");
          }
        } else if (!(error instanceof DOMException && error.name === "AbortError"))
          this.diagnostics.changed("transport", "unconfirmed", {}, error);
      })
      .finally(() => {
        this.#idleMaintenance = undefined;
        this.#interruptIdleWait = undefined;
        if (this.#pendingPrune) {
          // 回读或日志不完整，重走原游标的正常删除处理。
          this.#pendingPrune = undefined;
          this.schedule("push");
        }
        const durationMs = Date.now() - started;
        if (durationMs >= 500)
          this.diagnostics.emit("transport", "summary", { step: "maintenance", durationMs });
      });
  }
  private async verifyArchiveActor<T>(operation: () => Promise<T>) {
    const { check } = this.maintenanceContext();
    check();
    const active = !!this.provider.archive;
    const target = this.provider.targetIdentity;
    let result: T;
    try {
      result = await operation();
    } catch (error) {
      check();
      if (String(error).includes("REPLICA_DEVICE_RETIRED") && this.#peers) {
        if (target !== undefined && target !== this.provider.targetIdentity)
          throw new ReplicaProviderSessionChanged("退役核验期间目标已改变");
        await this.#peers.receiveRetirement(check);
      }
      throw error;
    }
    check();
    if (!active && this.provider.archive) this.resetBinding();
    return result;
  }
  private async prepareArchiveActor() {
    await this.verifyArchiveActor(async () =>
      this.provider.prepareArchiveActor?.(this.endpoint.configuration.actor)
    );
  }
  private async verifyDeviceForMaintenance<T>(operation: () => Promise<T>): Promise<T> {
    try {
      await this.prepareArchiveActor();
      return await operation();
    } catch (error) {
      if (isReplicaDeviceUnregistered(error)) {
        this.halt();
        this.statusChanged({ phase: "error", error: replicaDeviceUnregistered });
      } else if (String(error).includes("REPLICA_DEVICE_RETIRED")) {
        this.halt();
        this.statusChanged({ phase: "error", error: replicaDeviceRetired });
      }
      throw error;
    }
  }
  async maintain<T>(operation: (context: ReplicaMaintenanceContext) => Promise<T>): Promise<T> {
    return this.verifyDeviceForMaintenance(() => operation(this.maintenanceContext()));
  }
  onStatus(listener: (status: ReplicationStatus) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  private statusChanged(status: ReplicationStatus): void {
    // 发件排空后仍可能有未完成的手动检查或合并中的设备水位。
    if (status.phase === "idle" && (this.#deferredLocal || this.#pendingWatermark))
      status = { ...status, phase: "waiting" };
    status = {
      ...status,
      sessionId: this.#session,
      revision: ++this.#revision,
      roundStages: status.phase === "syncing" ? [...this.#roundStages] : undefined,
      roundId: status.phase === "syncing" ? `${this.#session}-${this.#round}` : undefined,
      checkObservation:
        this.#quietCheck && status.phase === "syncing" ? status.checkObservation : undefined,
      checkpointPublished: this.#checkpointUploaded,
      progress: status.phase === "syncing" && !this.#quietCheck ? status.progress : undefined,
      deleteForbidden: this.#deleteForbidden || undefined,
      pendingLocal: this.#pendingLocal,
      archivePreparation: status.phase === "idle" ? this.#archivePreparation : undefined,
      retryAt: this.#retryAt,
      retryError: status.phase === "syncing" ? this.#failureError : undefined,
      watchState: this.#watchState,
      quietCheck: (status.phase === "syncing" && this.#quietCheck) || undefined,
      roundStartedAt: status.phase === "syncing" ? this.#roundStartedAt : undefined,
      activeTrigger: status.phase === "syncing" ? this.#activeTrigger : undefined,
      recentRounds: this.#recentRounds.length ? this.#recentRounds : undefined,
      lastCheckedAt: this.#lastCheckedAt,
      ...(this.#lastSyncedAt !== undefined ? { lastSyncedAt: this.#lastSyncedAt } : {}),
    };
    if (status.phase !== "idle" || status.peers !== this.#peerView)
      status = { ...status, rollupWaitingActors: undefined };
    const peers = this.#peerView;
    const archiveProgress =
      peers && status.phase === "idle" && this.provider.isCurrent?.() !== false
        ? (status.peers === peers && status.archiveProgress) || commonReplicaProgress(peers)
        : undefined;
    status = { ...status, peers, archiveProgress };
    this.#status = status;
    if (status.phase !== "syncing")
      this.diagnostics.changed(
        "lifecycle",
        "state",
        {
          outcome: status.phase,
          waiting: status.backlog?.waiting ? 1 : 0,
          conflicts: status.backlog?.conflict ? 1 : 0,
          pending: status.resources?.pending ?? 0,
        },
        status.error === undefined ? undefined : new Error(status.error)
      );
    for (const listener of this.#listeners)
      try {
        listener(status);
      } catch (error) {
        this.diagnostics.changed("lifecycle", "summary", {}, error);
      }
  }
  async retireDevice(actor: string, check: () => void = () => undefined): Promise<void> {
    check();
    const peers = this.#peers;
    if (!this.#running || !peers || this.#retirement || actor === this.endpoint.configuration.actor)
      throw new Error("REPLICA_PEER_UNAVAILABLE");
    const context = this.maintenanceContext();
    const validate = () => {
      check();
      context.check();
    };
    this.#maintenanceInterrupt++;
    // 与在途收发和维护提交互斥，移除本身不要求启动新的业务轮次。
    this.#retirement = (async () => {
      if (this.#task) await this.#task.catch(() => undefined);
      await this.#maintenanceStep?.catch(() => undefined);
      validate();
      const view = await this.verifyDeviceForMaintenance(() => {
        validate();
        return peers.retire(actor, validate);
      });
      validate();
      this.#peerView = view;
      this.statusChanged({ ...this.#status, rollupWaitingActors: undefined });
    })().finally(() => {
      this.#retirement = undefined;
    });
    await this.#retirement;
  }
  private rememberPublished(name: string): void {
    this.#published.delete(name);
    this.#published.add(name);
    if (this.#published.size > 4096) {
      const oldest = this.#published.values().next().value;
      if (oldest) this.#published.delete(oldest);
    }
  }
  private clearTimer(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }
  private armTimer(): void {
    this.clearTimer();
    if (
      !this.#running ||
      !this.#configuration.autoSyncEnabled ||
      this.#task ||
      this.configurationBlocked
    )
      return;
    if (
      this.#backgroundUntil !== undefined &&
      (this.#retryAt === undefined || this.#retryAt >= this.#backgroundUntil)
    )
      return;
    const idlePush =
      this.#watchState === "connected" &&
      this.#status.phase === "idle" &&
      !this.#pendingLocal &&
      this.#pollOverride === undefined;
    const delay =
      this.#retryAt !== undefined
        ? Math.max(0, this.#retryAt - Date.now())
        : idlePush
          ? 15 * 60_000
          : this.pollMilliseconds;
    this.#timer = setTimeout(
      () => {
        this.#timer = undefined;
        this.schedule(this.#retryAt === undefined ? "poll" : "retry");
      },
      this.#retryAt !== undefined
        ? delay
        : Math.min(
            delay,
            this.#maintenancePending ? 60_000 : Infinity,
            this.#nextEnrollment > Date.now() ? this.#nextEnrollment - Date.now() : Infinity,
            this.#pendingWatermark === undefined
              ? Infinity
              : Math.max(0, this.#pendingWatermark.due - Date.now())
          )
    );
    this.#timer.unref?.();
  }
  private bindWatch(): void {
    const generation = ++this.#watchGeneration;
    let burst = 0;
    clearTimeout(this.#pushTimer);
    this.#pushTimer = undefined;
    this.#stopWatch?.();
    this.#stopWatch = undefined;
    this.#pushAvailable = false;
    this.#watchState = "unsupported";
    if (this.#running && this.#configuration.autoSyncEnabled && this.canWatch)
      this.#stopWatch = this.provider.watch?.(
        this.libraryRoot,
        () => {
          if (generation !== this.#watchGeneration) return;
          this.#pushQueuedAt ??= Date.now();
          this.#remoteWake++;
          this.#interruptPeerRead?.();
          // 同一正文发布组的原件分别唤醒监听。只合并空闲时的首批通知，不延后在途补拉。
          if (this.#lastCheckedAt !== undefined && !this.#task && !this.#replayError) {
            if (!this.#pushTimer) {
              burst = 1;
              this.#pushTimer = setTimeout(
                () => {
                  this.#pushTimer = undefined;
                  if (generation === this.#watchGeneration) this.schedule("push");
                },
                this.canWakeIncrementally() ? 8 : 32
              );
              this.#pushTimer.unref?.();
              return;
            }
            // 连续通知已形成小批时立即列举。完整性只由目录、清单和接纳结果判定。
            if (++burst < 3) return;
          }
          this.schedule("push");
        },
        state => {
          if (
            generation !== this.#watchGeneration ||
            !this.#running ||
            !this.#configuration.autoSyncEnabled
          )
            return;
          this.#pushAvailable = state !== "unsupported";
          if (state !== "connected") this.#earlyIndex = undefined;
          if (!this.canWatch && (state === "disconnected" || state === "reconnecting")) {
            this.deferWatch();
            return;
          }
          const previous = this.#watchState;
          this.#watchState = state;
          if (state !== previous) {
            this.#connectionRevision++;
            this.diagnostics.emit("lifecycle", "state", { watchState: state });
            this.statusChanged(this.#status);
          }
          // 提交可能早于异步订阅返回，确认支持推送后补醒这批本机变更。
          if (previous === "unsupported" && state !== "connected") this.armLocalCommit();
          if (previous === "connected" && state !== "connected") this.armTimer();
          if (state === "connected" && previous !== "connected") this.schedule("connected");
        }
      );
  }
  private schedule(trigger: Trigger): void {
    if (!this.#running || !this.#configuration.autoSyncEnabled) return;
    const now = Date.now();
    if (this.#backgroundUntil !== undefined && (now >= this.#backgroundUntil || trigger === "poll"))
      return;
    if (this.#retryAt !== undefined && now < this.#retryAt) {
      // 定时器可能比系统时间先到期，提前返回前须补上剩余等待。
      if (trigger === "retry") {
        this.armTimer();
        return;
      }
      // 新输入能补齐缺片或规则，不能越过网络故障的退避。
      if (this.#serverRetryAt !== undefined && now < this.#serverRetryAt) return;
      if (
        !this.#replayError &&
        !this.#blockedInput &&
        !(trigger === "local" && this.#slowPreparations)
      )
        return;
      if (trigger === "push" || trigger === "connected") {
        this.#pushQueuedAt ??= now;
        if (this.#task || this.#pushTimer) return;
        if (now < this.#nextInputCheck) {
          if (this.#nextInputCheck < this.#retryAt) {
            this.#pushTimer = setTimeout(() => {
              this.#pushTimer = undefined;
              this.schedule(trigger);
            }, this.#nextInputCheck - now);
            this.#pushTimer.unref?.();
          }
          return;
        }
        this.#nextInputCheck = now + 250;
      } else if (trigger !== "local") return;
    }
    void this.perform(trigger).catch(() => undefined);
  }
  async start(options: { foreground?: boolean } = {}): Promise<void> {
    if (this.#running) {
      if (options.foreground === false || !this.#configuration.autoSyncEnabled) return;
      if (this.#retryAt !== undefined && Date.now() < this.#retryAt) {
        if (this.#failureError) throw new Error(this.#failureError);
        return;
      }
      return this.perform("foreground");
    }
    // 重连可复用本机规划，远端确认只能从绑定目标的耐久游标恢复。
    if (this.#lifecycleGeneration) {
      this.resetTransfers(true);
      this.#restoreReceipt = true;
    }
    this.#running = true;
    this.#lifecycleGeneration++;
    this.diagnostics.emit("lifecycle", "start");
    this.#stopLocal = this.endpoint.onCommitted(change => {
      if (change.origin === "local") this.localCommitted();
    });
    this.bindWatch();
    const cooling = this.#slowPreparations && this.#retryAt && this.#retryAt > Date.now();
    await this.refreshPending(cooling && !this.endpoint.localPending ? true : undefined);
    if (this.#status.phase === "stopped")
      this.statusChanged({ phase: this.#pendingLocal ? "waiting" : "idle" });
    this.armTimer();
    const foreground = options.foreground !== false && this.#configuration.syncOnForeground;
    if (
      this.#configuration.autoSyncEnabled &&
      this.#retryAt !== undefined &&
      Date.now() < this.#retryAt &&
      this.#failureError
    ) {
      // 移动端重建会话时仍需显示原错误，不能把剩余冷却显示为已同步。
      this.statusChanged({
        phase: "error",
        error: this.#failureError,
        backlog: this.#backlog,
        resources: this.#resources,
      });
      if (foreground && !cooling && !replicaHttpFailure(this.#failureError))
        throw new Error(this.#failureError);
      return;
    }
    if (foreground) await this.foreground();
  }
  private async names(prefix: string): Promise<readonly string[]> {
    return [...(await this.listedNames(prefix))];
  }
  private listedNames(prefix: string): Promise<Set<string>> {
    return this.observe(
      prefix === this.eventsRoot
        ? "events-list"
        : prefix === this.libraryRoot + "schema/"
          ? "schema-list"
          : prefix === this.libraryRoot + "peers/"
            ? "peers-list"
            : prefix.endsWith("/checkpoint-parts/")
              ? "checkpoint-list"
              : "list",
      async () => {
        // 无增量游标时必须精确识别重复对象，并保留本轮目录供跨轨道查重。
        const names = new Set<string>();
        const cursors = new Set<string>();
        const list = createReplicaList(this.provider);
        const { check } = this.maintenanceContext();
        let after: string | undefined;
        let units = 0;
        let duplicate = false;
        do {
          const page = await list(prefix, after);
          if (page.next && (cursors.has(page.next) || !page.names.length))
            throw new Error("同步对象分页没有前进");
          if (page.next) cursors.add(page.next);
          for (const name of page.names) {
            if (names.has(name)) duplicate = true;
            names.add(name);
            units += name.length;
            if (units >= 256 * 1024) {
              await new Promise<void>(resolve => setTimeout(resolve, 0));
              check();
              units = 0;
            }
          }
          after = page.next;
        } while (after);
        if (duplicate) throw new Error("同步对象分页重复");
        return names;
      }
    );
  }
  async syncNow(): Promise<void> {
    if (!this.#running) await this.start({ foreground: false });
    this.#failures = 0;
    this.#slowPreparations = 0;
    this.#retryAt = undefined;
    await this.perform("manual");
  }
  async flush(): Promise<void> {
    if (!this.#running) return;
    this.#failures = 0;
    this.#slowPreparations = 0;
    this.#retryAt = undefined;
    await this.perform("flush");
  }
  private async perform(trigger: Trigger): Promise<void> {
    if (!this.#running) return;
    // 配置错误期间继续接收本地提交，只有手动同步或新会话才重新访问远端。
    if (this.configurationBlocked && trigger !== "manual") {
      if (trigger === "flush") throw new Error(this.#status.error);
      return;
    }
    this.clearTimer();
    clearTimeout(this.#pushTimer);
    this.#pushTimer = undefined;
    clearTimeout(this.#localTimer);
    this.#localTimer = undefined;
    this.#dirty = true;
    // 空轮询不撤销副本，推送由 remoteWake 独立追踪，便于核对本机裁剪回推。
    if (trigger !== "poll" && trigger !== "follow-up" && trigger !== "push")
      this.#maintenanceInterrupt++;
    if (trigger === "manual" || trigger === "flush") this.#interruptPeerRead?.();
    if (this.#trigger !== "manual") this.#trigger = trigger;
    if (trigger === "manual" && this.#quietCheck) {
      this.#quietCheck = false;
      this.statusChanged(this.#status);
    }
    if (!this.#task)
      this.#task = (async () => {
        this.#deferredLocal = false;
        this.#rebuiltCursors.clear();
        if (this.#retirement) await this.#retirement.catch(() => undefined);
        // 只等正在提交的维护步骤，独立副本的生成和完整回放不占用收发任务。
        await this.#maintenanceStep?.catch(() => undefined);
        await this.#checkingIdle;
        do {
          const lifecycle = this.#lifecycleGeneration;
          const result = await this.pump();
          if (!this.#running || lifecycle !== this.#lifecycleGeneration) return;
          if (result === "capture-busy") {
            this.#retryAt = Math.max(
              Date.now() + replicaSyncRetryMilliseconds(0, this.pollMilliseconds),
              this.#serverRetryAt ?? 0
            );
            this.#failureError = undefined;
            this.statusChanged({
              phase: "waiting",
              backlog: this.#backlog,
              resources: this.#resources,
            });
            return;
          }
          if (this.#status.phase === "error") {
            if (this.configurationBlocked) {
              this.#retryAt = undefined;
              this.#failureError = undefined;
              this.statusChanged(this.#status);
              throw new Error(this.#status.error);
            }
            if (isReplicaDeviceUnregistered(this.#status.error)) {
              this.halt();
              throw new Error(replicaDeviceUnregistered);
            }
            if (this.#status.error?.includes("REPLICA_DEVICE_RETIRED")) {
              this.halt();
              throw new Error(replicaDeviceRetired);
            }
            // 空推送不延长原期限，否则持续唤醒会让同一批输入永远得不到重试。
            if (!this.#replayError || this.#retryAt === undefined) {
              // 未知规则在条件不变时无法靠快速重试恢复。
              const delay = this.#slowPreparations
                ? Math.min(30_000 * 2 ** (this.#slowPreparations - 1), 300_000)
                : (this.#blockedInput && !this.#recovery.more) ||
                    historyReplayBlocked(replicaDiagnosticError(this.#replayError))
                  ? Math.min(this.pollMilliseconds, 300_000)
                  : replicaSyncRetryMilliseconds(
                      this.#failures,
                      this.pollMilliseconds,
                      this.#status.error
                    );
              this.#failures++;
              // 立即同步允许提前尝试一次，但失败时不能缩短服务端指定的自动重试期限。
              const now = Date.now();
              const retryAfter = replicaHttpFailure(this.#status.error)?.retryAfterMs;
              if (retryAfter)
                this.#serverRetryAt = Math.max(this.#serverRetryAt ?? 0, now + retryAfter);
              this.#retryAt = Math.max(now + delay, this.#serverRetryAt ?? 0);
              this.#nextInputCheck = 0;
            }
            if (trigger !== "flush")
              this.diagnostics.emit(
                "lifecycle",
                "summary",
                {
                  step: "retry-scheduled",
                  trigger,
                  count: this.#failures,
                  retryMs: Math.max(0, this.#retryAt - Date.now()),
                  watchState: this.#watchState,
                  outcome: "error",
                },
                this.#blockedInput ?? new Error(this.#status.error)
              );
            this.#failureError = this.#status.error;
            this.statusChanged(this.#status);
            throw new Error(this.#status.error);
          }
        } while (this.#running && this.#dirty);
        this.#failures = 0;
        this.#slowPreparations = 0;
        this.#retryAt = undefined;
        this.#serverRetryAt = undefined;
        this.#failureError = undefined;
        this.#blockedInput = undefined;
        if (!this.#deferredLocal) this.#lastCheckedAt = Date.now();
        if (this.#running) this.statusChanged(this.#status);
      })().finally(() => {
        this.#task = undefined;
        // 附件收尾时切后台，当前任务已错过水位确认，且后台不再唤醒普通轮询。
        if (
          this.#backgroundUntil !== undefined &&
          this.#pendingWatermark &&
          this.#retryAt === undefined
        )
          this.schedule("local");
        this.armTimer();
        // 探测期间迟到的补片不能随失败轮次的 dirty 标志一起丢失。
        if (this.#replayError) {
          if (this.#pushQueuedAt !== undefined) this.schedule("push");
          this.armLocalCommit();
        }
      });
    await this.#task;
  }
  private async tryPrepareTransfer(trigger: Trigger): Promise<boolean> {
    const wake = this.#localWake;
    try {
      await this.observe("capture-queue", () => this.endpoint.prepareTransfer?.());
      return true;
    } catch (error) {
      // 只延后准备期间被本机提交打断的自动轮次。缺少原件、手动检查和退出收尾仍需报告失败。
      if (
        this.#running &&
        this.#configuration.autoSyncEnabled &&
        trigger !== "manual" &&
        trigger !== "flush" &&
        this.#trigger !== "manual" &&
        this.#trigger !== "flush" &&
        wake !== this.#localWake &&
        error instanceof Error &&
        (pendingCapture(error) || error.message.startsWith("REPLICA_ROLLUP_SOURCE_CHANGED:"))
      )
        return false;
      throw error;
    }
  }
  private async pump(): Promise<"capture-busy" | void> {
    let rebound = false;
    let retriedCapture = false;
    let outstanding = false;
    try {
      while (this.#running && this.#dirty) {
        this.#dirty = false;
        await this.provider.beginRound?.(async () => {
          this.resetBinding();
          // 后台可能正等本轮让出主库，先唤醒它退出，不能相互等待。
          this.#interruptIdleWait?.();
          await this.#idleMaintenance;
        });
        if (!this.#running) return;
        if (this.#maintenanceRebind === this.#providerGeneration) this.resetBinding();
        this.#maintenanceRebind = undefined;
        const started = Date.now();
        const timing = this.newTiming();
        this.#timing = timing;
        const trigger = this.#trigger;
        const local = this.#localQueuedAt,
          push = this.#pushQueuedAt;
        if (local !== undefined && this.#replayError) this.#retryAt = undefined;
        this.#localQueuedAt = this.#pushQueuedAt = undefined;
        this.#trigger = "follow-up";
        this.#activeTrigger = trigger;
        this.#forceHistory = trigger === "manual" || trigger === "flush";
        this.#roundStartedAt = started;
        this.#captureFailure = undefined;
        this.#roundUploaded = 0;
        this.#roundDownloaded = 0;
        this.#roundAttachmentChunks = 0;
        this.#roundRollupReused = 0;
        this.#transfers.clear();
        let roundError: Error | undefined;
        let willRetry = false;
        const round = `${this.#session}-${++this.#round}`;
        this.#lastStage = "preparing";
        this.#roundStages = new Set(["preparing"]);
        this.#quietCheck =
          trigger !== "manual" &&
          trigger !== "retry" &&
          !this.#pendingLocal &&
          this.#lastCheckedAt !== undefined &&
          (this.#status.phase === "idle" || !!this.#status.quietCheck);
        this.statusChanged({
          phase: "syncing",
          progress: this.enrichProgress({ stage: "preparing" }),
          resources: this.#resources,
          backlog: this.#backlog,
        });
        try {
          this.diagnostics.setRound(round);
          for (const [cause, queuedAt] of [
            ["local", local],
            ["push", push],
          ] as const)
            if (queuedAt !== undefined)
              this.diagnostics.emit("transport", "start", {
                trigger: cause,
                watchState: this.#watchState,
                queueMs: Math.max(0, started - queuedAt),
              });
          // 轮次标记与捕获在同一工作线程排队，在等待标记前合并已发起的转换。
          const setup = this.observe("round-setup", () =>
            this.endpoint.setDiagnosticRound?.(round)
          );
          if (local !== undefined) this.prepareLocalCapture();
          await setup;
          if (this.endpoint.prepareTransfer && !(await this.tryPrepareTransfer(trigger))) {
            this.#pendingLocal = true;
            this.#localQueuedAt ??= Date.now();
            if (!retriedCapture) {
              retriedCapture = true;
              willRetry = true;
              this.#dirty = true;
              continue;
            }
            this.#dirty = false;
            this.#deferredLocal = true;
            return "capture-busy";
          }
          const publishedThrough = await this.once(local !== undefined);
          if (this.#running && !this.#dirty && !this.#deferredLocal && this.endpoint.settleLocal) {
            // 发件分页完成后仍可能发生原生写入，收尾以耐久水位为准，不依赖通知到达。
            retriedCapture = true;
            const checked = await this.observe("capture-queue", () => this.checkCapturedWork());
            if (!this.#running) return;
            if (!checked) this.#deferredLocal = true;
            else {
              const { state, wake } = checked;
              this.#backlog = state.backlog;
              // 只读候选尚未发布自身首条水位。接替前另验 settled、零本机序号和完整收件。
              outstanding = state.pending && !(this.provider instanceof RejoinReader);
              // 旧缺片可以暂缓水位确认，不能挡住新编辑。相同序号的等待不再启动传输。
              if (
                wake !== this.#localWake ||
                (state.pending &&
                  publishedThrough !== undefined &&
                  BigInt(state.sequence) > BigInt(publishedThrough))
              )
                this.queueLocal();
            }
          }
          if (this.#deferredLocal) this.#dirty = false;
          retriedCapture = false;
          if (this.#running && this.#transfers.size) this.#lastSyncedAt = Date.now();
        } catch (error) {
          roundError = error instanceof Error ? error : new Error(String(error));
          if (error instanceof ReplicaProviderSessionChanged) {
            this.diagnostics.emit("transport", "session-reset");
            this.resetBinding();
            if (!rebound) {
              rebound = true;
              willRetry = true;
              if (this.#trigger === "follow-up") this.#trigger = trigger;
              this.#dirty = true;
              continue;
            }
          }
          // 原生可能先报队列非空，业务提交通知稍后才到。仅明确的待捕获拒绝可从耐久输入补跑一次。
          if (
            !retriedCapture &&
            (this.endpoint.prepareLocal || (this.#dirty && this.#localQueuedAt !== undefined)) &&
            this.#running &&
            this.#configuration.autoSyncEnabled &&
            error !== this.#replayError &&
            pendingCapture(roundError)
          ) {
            retriedCapture = true;
            this.#localQueuedAt ??= Date.now();
            this.#dirty = true;
            if (trigger === "manual" || this.#trigger === "follow-up") this.#trigger = trigger;
            continue;
          }
          if (error !== this.#replayError) this.#replayError = undefined;
          this.diagnostics.changed(
            this.#activePhase,
            "unconfirmed",
            { trigger, ...timing.failures.get(roundError) },
            error
          );
          throw error;
        } finally {
          if (this.#pushReads.size) {
            await Promise.allSettled(this.#pushReads.values());
            this.#pushReads.clear();
          }
          this.#quietCheck = false;
          const finishedAt = Date.now();
          const durationMs = Math.max(0, finishedAt - started);
          if (durationMs >= 2000 && this.#running) {
            for (const [step, summary] of timing.short)
              if (summary.durationMs >= 100)
                this.diagnostics.emit("transport", "summary", {
                  step,
                  ...summary,
                  reason: "short-calls",
                });
            // 嵌套和并发阶段只抵扣一次，未归因的时间不能算成网络耗时。
            const covered = timing.covered + (timing.active ? finishedAt - timing.start : 0);
            if (durationMs - covered >= 100)
              this.diagnostics.emit("transport", "summary", {
                step: "round-unmeasured",
                durationMs: durationMs - covered,
              });
          }
          if (
            this.#running &&
            trigger !== "flush" &&
            !willRetry &&
            (!this.#deferredLocal || roundError !== undefined)
          ) {
            const hasActivity =
              this.#roundUploaded > 0 ||
              this.#roundDownloaded > 0 ||
              this.#roundAttachmentChunks > 0 ||
              this.#transfers.size > 0;
            this.recordRound({
              roundId: round,
              finishedAt,
              trigger,
              durationMs,
              uploaded: this.#roundUploaded,
              downloaded: this.#roundDownloaded,
              attachmentChunks: this.#roundAttachmentChunks,
              ...(this.#roundRollupReused || this.#transfers.has("rollup")
                ? {
                    rollup: {
                      downloaded: this.#transfers.get("rollup")?.downloadBytes ?? 0,
                      reused: this.#roundRollupReused,
                    },
                  }
                : {}),
              stages: [...this.#roundStages],
              failedStage: roundError !== undefined ? this.#lastStage : undefined,
              outcome: roundError !== undefined ? "error" : hasActivity ? "ok" : "no-change",
              error: roundError?.message,
            });
          }
          this.#roundStartedAt = undefined;
          this.#activeTrigger = undefined;
          if (!this.#transfers.size && trigger !== "flush")
            this.diagnostics.emit("transport", "summary", {
              trigger,
              watchState: this.#watchState,
              payloadKind: "check",
              uploadBytes: 0,
              downloadBytes: 0,
              count: 0,
              durationMs,
            });
          for (const [payloadKind, stats] of this.#transfers)
            this.diagnostics.emit("transport", "summary", {
              trigger,
              watchState: this.#watchState,
              payloadKind,
              ...stats,
              durationMs,
            });
        }
      }
      this.#pendingLocal = outstanding || this.#deferredLocal || Boolean(this.#backlog?.waiting);
      if (this.#running)
        this.statusChanged({
          phase:
            outstanding ||
            this.#deferredLocal ||
            this.#waitingForPreparation ||
            this.#backlog?.waiting ||
            this.#resources?.pending
              ? "waiting"
              : "idle",
          backlog: this.#backlog,
          resources: this.#resources,
        });
    } catch (error) {
      this.#dirty = false;
      this.#blockedInput = error instanceof RejectedReplicaInput ? error : undefined;
      const failed = error instanceof Error ? this.#timing.failures.get(error) : undefined;
      // 长时间的本机核验失败后，读取设备状态也可能再次触发同一轮重放。
      this.#slowPreparations =
        failed?.step === "capture-queue" &&
        (failed.durationMs ?? 0) >= 5000 &&
        !pendingCapture(error) &&
        !replicaHttpFailure(error) &&
        replicaDiagnosticError(error) !== "REPLICA_PLAN_STALE"
          ? this.#slowPreparations + 1
          : 0;
      // 读取设备状态也会准备本机队列，不能在退避前再次触发同一批核验。
      if (pendingCapture(error)) {
        this.#pendingLocal = true;
        if (this.#running && this.#configuration.autoSyncEnabled)
          this.#localQueuedAt ??= Date.now();
      } else if (!this.#slowPreparations && this.#peers)
        this.#peerView = await this.#peers.view().catch(() => undefined);
      if (this.#running)
        this.statusChanged({
          phase: "error",
          error: error instanceof Error ? error.message : String(error),
          backlog: this.#backlog,
          resources: this.#resources,
        });
    }
  }
  private recordRound(summary: ReplicaSyncRoundSummary) {
    this.#recentRounds = [summary, ...this.#recentRounds].slice(0, 6);
  }
  private transferred(kind: PayloadKind, direction: "upload" | "download", bytes: number) {
    if (this.#idleMaintenance) this.#maintenanceInterrupt++;
    const stats = this.#transfers.get(kind) ?? { uploadBytes: 0, downloadBytes: 0, count: 0 };
    stats.count++;
    if (direction === "upload") stats.uploadBytes += bytes;
    else stats.downloadBytes += bytes;
    this.#transfers.set(kind, stats);
    if (kind === "events") {
      if (direction === "upload") this.#roundUploaded++;
      else this.#roundDownloaded++;
    } else if (kind === "attachments") {
      this.#roundAttachmentChunks++;
      this.#roundStages.add("syncing-resources");
    }
  }
  private resetBinding(): void {
    this.#recheckArchive = true;
    this.resetTransfers(true);
  }
  private rebuildCursor(reason: ReplicaIndex["rebuild"] | "frames" | "changes"): void {
    if (reason === "binding") this.resetBinding();
    else this.resetTransfers(reason !== "changes");
    // 切换空间后补发规则会再建一次基线，同一原因连续重置才交给退避。
    if (this.#rebuiltCursors.has(reason))
      throw new ReplicaProviderCursorExpired("同步变更游标连续失效");
    this.#rebuiltCursors.add(reason);
    this.diagnostics.emit("transport", "cursor-reset");
  }
  private resetTransfers(providerChanged = false): void {
    this.#receipt = undefined;
    this.#peers?.resetReads();
    this.#earlyIndex = undefined;
    this.#pendingWatermark = undefined;
    this.#resourcePublication = undefined;
    this.#pendingPrune = undefined;
    this.#discovery = undefined;
    this.#skippedRollup = false;
    this.#collectionSeen = undefined;
    this.#idleCollection = undefined;
    this.#restoreReceipt = false;
    this.#providerGeneration++;
    this.#repairParts = undefined;
    if (providerChanged) {
      this.#peerView = undefined;
      this.#deleteForbidden = false;
      this.#schemaHistoryUploaded = false;
      this.#schemaHistoryDigest = undefined;
      this.#nextEnrollment = 0;
      this.#schemas.clear();
      this.#recovery = new ReplicaSchemaRecovery();
    }
    this.#providerCursor = undefined;
    this.#frameCursor = undefined;
    this.#published.clear();
    this.#checkpointUploaded = false;
    this.#rollupScan = undefined;
    this.#receivingCoverage = undefined;
    this.#receivingCursor = undefined;
    this.#rollupCache.clear();
    this.#rollupCacheBytes = 0;
    this.#rollupNames = undefined;
    this.#rollupUnion = undefined;
    this.#rollupArchive = undefined;
    this.#rollupPending = false;
  }
  // 只统计新增对象和接收所需的载荷，排除列目录、存在性探测和上传后回读。
  private payloadProvider(
    kind: "fields" | "checkpoint" | "rollup",
    receive = false
  ): ReplicaObjectProvider {
    return {
      list: this.provider.list.bind(this.provider),
      get: async name => {
        // 清单列明的归档原件必需存在，直接取回并校验。提供方在下载失败时仍会区分缺件与网络错误。
        const bytes =
          receive && kind === "rollup" && this.provider.getListed
            ? await this.provider.getListed(name)
            : await this.provider.get(name);
        if (receive && bytes && (kind !== "rollup" || !name.endsWith(".json"))) {
          this.revealTransfer({ stage: "downloading-changes" });
          this.transferred(kind, "download", bytes.byteLength);
        }
        return bytes;
      },
      putImmutable: async (name, bytes) => {
        this.revealTransfer({
          stage: kind === "checkpoint" ? "uploading-checkpoint" : "uploading-changes",
        });
        await this.provider.putImmutable(name, bytes);
        this.transferred(kind, "upload", bytes.byteLength);
      },
    };
  }
  private async fieldClosure(
    frame: Uint8Array,
    direction: "publish" | "receive",
    sourceProtocolEpoch = this.endpoint.protocolEpoch ?? 1
  ) {
    if (!replicaFieldRoots(frame).length) return;
    const provider = this.payloadProvider("fields", direction === "receive");
    const roots = await replicaTransferFieldRoots(frame, async hash => {
      const local = await this.endpoint.readFieldObject?.("roots", hash);
      return (
        local ??
        (direction === "receive"
          ? provider.get(
              replicaFieldObjectName(this.libraryRoot, "roots", hash, sourceProtocolEpoch)
            )
          : undefined)
      );
    });
    for (const root of roots) {
      if (!this.endpoint.readFieldObject || !this.endpoint.writeFieldObject)
        throw new Error("REPLICA_FIELD_SCOPE_INVALID");
      const endpoint = this.endpoint as ReplicaEndpoint & ReplicaFieldObjects;
      if (direction === "publish")
        await publishReplicaFieldClosure(
          provider,
          this.libraryRoot,
          endpoint,
          root,
          sourceProtocolEpoch
        );
      else
        await receiveReplicaFieldClosure(
          provider,
          this.libraryRoot,
          endpoint,
          root,
          sourceProtocolEpoch
        );
    }
  }
  private async checkSchema(): Promise<void> {
    const descriptors = await this.names(`${this.libraryRoot}schema/`);
    await this.observe("schema-accept", () => this.acceptCompatibleSchemas(descriptors));
    if (!this.#schemaHistoryUploaded) {
      const history = await this.observe("schema-history", async () => {
        const bytes = await this.endpoint.schemaHistory?.();
        if (!bytes) return;
        const hash = bytesHash(bytes);
        const history = decodeReplicaSchemaHistory(bytes, hash, {
          source: this.endpoint.configuration.source,
          epoch: this.endpoint.configuration.epoch,
          origin: this.dataScope,
          target: { schemaRevision: this.schemaRevision, profile: this.endpoint.profile.hash },
        });
        this.#schemaHistoryDigest = hash;
        const name = schemaHistoryObjectName(
          this.endpoint.configuration.source,
          this.endpoint.configuration.epoch,
          hash
        );
        let saved = await this.provider.get(name);
        if (saved === undefined) {
          await this.provider.putImmutable(name, bytes);
          saved = await this.provider.get(name);
        }
        if (!saved || saved.byteLength !== bytes.byteLength || bytesHash(saved) !== hash)
          throw new Error("REPLICA_SCHEMA_HISTORY_INVALID: 远端规则见证损坏，原材料保留");
        return history;
      });
      if (history) {
        // 旧端只按独立描述发现规则，离线跨版不能省略中间版本。
        for (const step of history.steps.slice(0, -1)) {
          if (
            !step.material ||
            descriptors.includes(
              schemaDescriptorName(
                this.libraryRoot,
                this.endpoint.protocolEpoch,
                step.schemaRevision,
                step.profile.hash
              )
            )
          )
            continue;
          await this.publishSchema(
            descriptors,
            step.schemaRevision,
            step.profile.hash,
            step.material
          );
          this.diagnostics.emit("transport", "summary", {
            step: "schema-recovery",
            reason: "profile-published",
            profileHash: step.profile.hash,
            schemaRevision: step.schemaRevision,
            protocolEpoch: this.endpoint.protocolEpoch,
            state: "published",
          });
        }
      }
      this.#schemaHistoryUploaded = true;
    }
    await this.publishSchema(descriptors, this.schemaRevision, this.endpoint.profile.hash);
  }
  private async publishSchema(
    descriptors: readonly string[],
    schemaRevision: number,
    profile: string,
    historical?: Uint8Array
  ) {
    const descriptor = Buffer.from(
      canonicalJson({
        protocol: 1,
        protocolEpoch: this.endpoint.protocolEpoch,
        schemaRevision,
        profile,
        ...(this.dataScope.schemaRevision !== schemaRevision || this.dataScope.profile !== profile
          ? { dataScope: this.dataScope }
          : {}),
      })
    );
    const name = schemaDescriptorName(
      this.libraryRoot,
      this.endpoint.protocolEpoch,
      schemaRevision,
      profile
    );
    const context = {
      protocolEpoch: this.endpoint.protocolEpoch,
      schemaRevision,
      profileHash: profile,
    };
    if (!descriptors.includes(name)) {
      await this.observe(
        "schema-profile-publish",
        async () => {
          const profileName = `${this.libraryRoot}profiles/${profile}.bin`;
          if (!(await replicaObjectExists(this.provider, profileName))) {
            const material = historical ?? (await this.endpoint.schemaMaterial?.());
            if (!material) throw new Error("REPLICA_PROTOCOL_EPOCH_INVALID");
            await this.provider.putImmutable(profileName, material);
          }
          if (historical) {
            const saved = await this.provider.get(profileName);
            if (!saved || bytesHash(saved) !== bytesHash(historical))
              throw new Error("REPLICA_SCHEMA_MATERIAL_CONFLICT");
          }
        },
        context
      );
      await this.observe(
        "schema-publish",
        () => this.provider.putImmutable(name, descriptor),
        context
      );
    }
    await this.readSchemaDescriptor(name, context);
  }
  private readSchemaDescriptor(name: string, context: Omit<ReplicaSchemaAnnouncement, "material">) {
    return this.observe(
      "schema-read",
      async () => {
        const bytes = await (this.provider.getListed?.(name) ?? this.provider.get(name));
        if (!bytes) throw new Error("REPLICA_SCHEMA_DESCRIPTOR_MISSING: 远端规则描述缺失");
        if (bytes.byteLength > 64 * 1024)
          throw new Error("REPLICA_SCHEMA_DESCRIPTOR_CAPACITY: 远端规则描述超过读取预算");
        let descriptor;
        try {
          descriptor = readObject(JSON.parse(decodeUtf8(bytes)));
          if (descriptor.dataScope != null) readObject(descriptor.dataScope);
        } catch {
          throw new Error("REPLICA_SCHEMA_DESCRIPTOR_INVALID: 远端规则描述格式无效");
        }
        if (
          descriptor.protocol !== 1 ||
          descriptor.protocolEpoch !== context.protocolEpoch ||
          descriptor.schemaRevision !== context.schemaRevision ||
          descriptor.profile !== context.profileHash ||
          canonicalJson(readDataScope(descriptor.dataScope ?? descriptor)) !==
            canonicalJson(this.dataScope)
        )
          throw new Error("REPLICA_DATA_SCOPE_CONFLICT: 同步轨道或原基线不符，原队列保留");
      },
      context
    );
  }
  private indexScope() {
    return canonicalJson([
      this.endpoint.configuration.actor,
      this.eventsRoot,
      this.dataScope,
      this.schemaRevision,
      this.endpoint.profile.hash,
      // 旧游标没有证明中间版本的规则已经发布。
      ...(this.dataScope.profile !== this.endpoint.profile.hash ? ["schema-history-steps"] : []),
    ]);
  }
  private indexPrefixes() {
    return [
      this.eventsRoot,
      this.libraryRoot + "resources/gc/",
      this.libraryRoot + "facts/gc/",
      this.rollupRoot() + "manifests/",
    ];
  }
  /** 在本机整理正文时只读目录，不接纳原件、不推进游标。 */
  async preparingLocalCommit(): Promise<void> {
    const receipt = this.#receipt,
      target = this.provider.targetIdentity;
    if (
      !this.#running ||
      this.configurationBlocked ||
      !this.#configuration.autoSyncEnabled ||
      this.#task ||
      this.#backgroundUntil !== undefined ||
      this.#retryAt !== undefined ||
      this.#watchState !== "connected" ||
      !this.provider.index ||
      !receipt ||
      !target ||
      this.#restoreReceipt ||
      this.#discovery ||
      this.#pendingPrune ||
      this.#idleMaintenance ||
      (this.#earlyIndex && Date.now() - this.#earlyIndex.started < 2000)
    )
      return;
    await this.prefetchIndex("local", receipt, target);
  }
  private async prefetchIndex(trigger: Trigger, receipt: ReplicaTransferReceipt, target: string) {
    if (!this.provider.index) return;
    const started = Date.now(),
      wake = this.#remoteWake;
    const task = this.provider.index(this.indexScope(), receipt, this.indexPrefixes());
    // 会话可能在正文准备完成前关闭。只有正式轮次消费的请求才报告错误和退避。
    this.#earlyIndex = { trigger, receipt, target, wake, started, task };
    await task;
  }
  private async prepareRoundIndex(): Promise<CheckedRound | undefined> {
    const verifyActor = () => this.observe("archive-actor", () => this.prepareArchiveActor());
    const receipt = this.#receipt;
    const target = this.provider.targetIdentity;
    const trigger = this.#activeTrigger;
    if (
      !receipt ||
      !target ||
      !this.provider.archive ||
      !this.provider.prepareArchiveActor ||
      !this.#configuration.autoSyncEnabled ||
      this.#watchState !== "connected" ||
      (trigger !== "poll" && trigger !== "foreground") ||
      this.#backgroundUntil !== undefined ||
      this.#idleMaintenance ||
      this.#restoreReceipt ||
      this.#discovery ||
      this.#pendingPrune ||
      this.#idleCollection?.binding !== receipt.binding ||
      this.#idleCollection.cursor !== receipt.cursor
    ) {
      await verifyActor();
      return;
    }

    const combined = this.provider.checkRound;
    if (combined) {
      const wake = this.#remoteWake,
        local = this.#localWake,
        round = this.#round;
      const connection = this.#connectionRevision,
        watch = this.#watchGeneration;
      const current = () =>
        this.#running &&
        this.#round === round &&
        this.#watchGeneration === watch &&
        this.#connectionRevision === connection &&
        this.#remoteWake === wake &&
        this.#localWake === local &&
        this.#backgroundUntil === undefined &&
        this.provider.targetIdentity === target &&
        this.provider.isCurrent?.() !== false;
      const result = await this.verifyArchiveActor(async () => {
        const { header } = await this.observe("checkpoint", () => this.endpoint.checkpointSource());
        if (!current()) return;
        return this.observe("archive-check-round", () =>
          combined.call(this.provider, {
            actor: this.endpoint.configuration.actor,
            scope: this.archiveScope(header),
            indexScope: this.indexScope(),
            receipt: { binding: receipt.binding, cursor: receipt.cursor },
          })
        );
      });
      if (target !== this.provider.targetIdentity || this.provider.isCurrent?.() === false)
        throw new ReplicaProviderSessionChanged("核验期间目标已改变");
      if (result && current() && this.#receipt === receipt) {
        const { cursor, head, names = [] } = result;
        if (typeof cursor !== "string" || !cursor || cursor.length > 4096)
          throw new Error("REPLICA_REPLY_INVALID: 同步变更游标无效");
        return {
          index: { binding: receipt.binding, cursor, names, baseline: false },
          head,
          current,
        };
      }
    }

    // 带旧归档见证的目录必须保留普通读取时的逐项删除核验。
    if (receipt.archive) {
      await verifyActor();
      return;
    }
    // 已登记的连接只预读目录。核验失败时不接纳目录，也不让预读错误遮盖退役结果。
    const verified = verifyActor();
    void this.prefetchIndex(trigger, receipt, target).catch(() => undefined);
    try {
      await verified;
      if (target !== this.provider.targetIdentity || this.provider.isCurrent?.() === false)
        throw new ReplicaProviderSessionChanged("核验期间目标已改变");
    } catch (error) {
      this.#earlyIndex = undefined;
      throw error;
    }
  }
  private async archivedDeletes(receipt: ReplicaIndexCursor, names: readonly string[]) {
    const archive = this.#receipt?.archive;
    const target = this.provider.targetIdentity;
    const generation = this.#providerGeneration;
    if (
      !archive ||
      !target ||
      receipt !== this.#receipt ||
      this.#pendingPrune ||
      this.#recheckArchive ||
      this.#rollupPending ||
      this.#rollupScan ||
      this.#rollupUnion ||
      !this.endpoint.archivedEncodings ||
      !names.length ||
      names.length > 2048
    )
      return false;
    const hashes: string[] = [];
    for (const name of names) {
      if (!name.startsWith(this.eventsRoot)) return false;
      const match = /^([a-f0-9]{64})\.bin$/.exec(name.slice(this.eventsRoot.length));
      if (!match?.[1]) return false;
      hashes.push(match[1]);
    }
    const local = await this.endpoint.rollupReceipt?.({
      requireFrameIndex: true,
      coverageTarget: this.coverageTarget,
    });
    if (local?.id !== archive.id) return false;
    for (let offset = 0; offset < hashes.length; offset += 512) {
      const batch = hashes.slice(offset, offset + 512);
      const known = new Set(
        await this.endpoint.archivedEncodings({ id: archive.id, hashes: batch })
      );
      if (!batch.every(hash => known.has(hash))) return false;
    }
    if (
      !this.#running ||
      this.#receipt !== receipt ||
      generation !== this.#providerGeneration ||
      this.provider.targetIdentity !== target ||
      this.provider.isCurrent?.() === false
    )
      return false;
    this.diagnostics.emit("transport", "skip", {
      step: "index-read",
      reason: "index-archived",
      count: hashes.length,
    });
    return true;
  }
  private async remoteIndex(checked?: CheckedRound): Promise<RoundIndex | undefined> {
    if (
      !this.provider.index ||
      !this.endpoint.transferReceipt ||
      !this.endpoint.confirmTransfer ||
      this.#readEventRoots.length !== 1
    )
      return;
    if (this.#restoreReceipt) {
      this.#receipt = await this.observe("index-receipt", () => this.endpoint.transferReceipt!());
      this.diagnostics.emit("transport", "summary", {
        step: "index-receipt",
        reason: this.#receipt ? "receipt-hit" : "receipt-miss",
      });
      this.#savedReceipt = this.#receipt;
      this.#restoreReceipt = false;
    }
    const scope = this.indexScope();
    const prefixes = this.indexPrefixes();
    const early = this.#earlyIndex;
    const read = async (receipt?: ReplicaIndexCursor, changedSchema = false) => {
      const reuse =
        early &&
        this.#earlyIndex === early &&
        receipt === early.receipt &&
        this.#activeTrigger === early.trigger &&
        this.#remoteWake === early.wake &&
        early.target === this.provider.targetIdentity &&
        this.#watchState === "connected" &&
        Date.now() - early.started < 2000 &&
        !this.#pendingPrune;
      const started = reuse ? early.started : Date.now();
      const fresh = () =>
        this.provider.index?.(
          scope,
          receipt,
          prefixes,
          receipt && this.#receipt?.archive && receipt === this.#receipt
            ? names => this.archivedDeletes(receipt, names)
            : undefined
        );
      let result: ReplicaIndex | undefined;
      try {
        if (reuse) {
          result = await early.task;
          if (
            !this.#running ||
            early.receipt !== this.#receipt ||
            early.target !== this.provider.targetIdentity ||
            this.provider.isCurrent?.() === false
          )
            throw new ReplicaProviderSessionChanged("目录预读期间连接已改变");
          // 等待预读时可能收到推送，或断开后又重新连上。按原游标重新读一次。
          if (this.#earlyIndex !== early || this.#remoteWake !== early.wake) result = await fresh();
        } else result = await fresh();
      } finally {
        if (this.#earlyIndex === early) this.#earlyIndex = undefined;
      }
      const durationMs = Date.now() - started;
      if (result && (result.baseline || durationMs >= 500))
        this.diagnostics.emit("transport", "summary", {
          step: "index-read",
          reason: changedSchema
            ? "index-schema"
            : result.rebuild
              ? `index-${result.rebuild}`
              : result.baseline
                ? undefined
                : "index-incremental",
          count: result.names.length,
          batches: result.pages,
          readMs: result.changesMs,
          durationMs,
        });
      return result;
    };
    const discovery = this.#discovery;
    const cursor = discovery ?? this.#receipt;
    const batch = this.#pendingPrune;
    // 缺失回读可能尚在进行。前台照常收发，但不能抢先提交本批删除后的游标。
    if (
      batch &&
      cursor &&
      !discovery &&
      cursor.binding === batch.receipt.binding &&
      cursor.cursor === batch.receipt.cursor &&
      (await this.provider.pruneCursor?.(scope, cursor, batch.names))
    )
      return { binding: cursor.binding, cursor: cursor.cursor, names: [], baseline: false };
    let index = checked?.current() ? checked.index : await read(cursor);
    if (!index) {
      if (cursor) this.resetBinding();
      return;
    }
    // 旧服务也会推送补传中的分片。已核对清单内的分片不改变起点，重建游标会撤销正在进行的补传。
    const repair = this.#repairParts;
    const parts =
      repair && repair.target === this.provider.targetIdentity && !this.provider.archive
        ? repair.names
        : undefined;
    if (
      !index.baseline &&
      index.names.some(
        name =>
          (name.startsWith(this.dataRoot) && !parts?.has(name)) ||
          ["schema/", "profiles/", "schema-history/"].some(prefix =>
            name.startsWith(this.libraryRoot + prefix)
          )
      )
    ) {
      index = await read(undefined, true);
      if (!index?.baseline) throw new Error("复制提供方未能重新确认基线");
    }
    if (index.baseline) {
      if (cursor) this.rebuildCursor(index.rebuild);
    } else if (discovery) {
      if (discovery.binding !== index.binding) throw new Error("同步提供方身份不匹配");
      // 固定在首次列举之前，续页失败、未收齐的组和并发清单都能再次发现。
      return {
        ...discovery,
        names: [...new Set([...discovery.names, ...index.names])],
        changes: index.names,
      };
    } else {
      if (this.#receipt?.binding !== index.binding) throw new Error("同步提供方身份不匹配");
      this.advanceResourcePublication(index);
      this.#frameCursor = this.#receipt.frameCursor;
      this.#checkpointUploaded = true;
      this.statusChanged(this.#status);
      this.#schemaHistoryUploaded = true;
    }
    return index;
  }
  // 已核对的归档原包删除不涉及资源。其他删除、换绑和游标过期均重建基线。
  private advanceResourcePublication(index: ReplicaIndex) {
    const target = this.provider.targetIdentity;
    if (!target || !this.syncResources) {
      this.#resourcePublication = undefined;
      return;
    }
    const prior = this.#resourcePublication;
    const changed = new Set<string>();
    for (const name of index.names) {
      if (!name.startsWith(this.libraryRoot + "resources/")) continue;
      const match = /\/([a-f0-9]{64})\.bin$/.exec(name);
      if (match) changed.add(match[1]);
    }
    if (prior?.target === target && !changed.size) return;
    // 推送可能在本轮资源阶段之前抢占。先撤销变化项，下一轮才不会越过变更。
    const previous = prior
      ? prior.target === target
        ? prior.receipt
        : undefined
      : this.#receipt?.resources;
    const chunks = previous?.chunks.filter(hash => !changed.has(hash));
    this.#resourcePublication = {
      target,
      receipt: previous && chunks?.length ? { scope: previous.scope, chunks } : undefined,
    };
  }
  private rollupRoot() {
    return replicaRollupObjectRoot({
      ...this.endpoint.configuration,
      protocolEpoch: this.endpoint.protocolEpoch,
    });
  }
  private newTiming() {
    return {
      active: 0,
      start: 0,
      covered: 0,
      failures: new WeakMap<Error, ReplicaDiagnosticDetail>(),
      short: new Map<SyncStep, { durationMs: number; count: number }>(),
    };
  }
  private async observe<T>(
    step: SyncStep,
    operation: () => T | Promise<T>,
    context?: Pick<
      ReplicaDiagnosticDetail,
      "packageHash" | "profileHash" | "protocolEpoch" | "schemaRevision"
    >
  ): Promise<T> {
    const started = Date.now();
    const timing = this.#timing;
    if (!timing.active++) timing.start = started;
    const lifecycle = this.#lifecycleGeneration;
    const phase = step === "fetch" || step === "round-setup" ? "transport" : this.#activePhase;
    const active = () => this.#running && lifecycle === this.#lifecycleGeneration;
    // 网络和原生安装可以重叠，按请求开始时的阶段记录慢调用。
    const timer = setTimeout(() => {
      if (active())
        this.diagnostics.emit(phase, "summary", {
          step,
          ...context,
          durationMs: Date.now() - started,
          outcome: "waiting",
        });
    }, 5000);
    try {
      const result = await operation();
      const durationMs = Date.now() - started;
      if (active() && durationMs >= 500)
        this.diagnostics.emit(phase, "summary", {
          step,
          ...context,
          durationMs,
          state: "complete",
        });
      return result;
    } catch (error) {
      if (active()) {
        const failure = {
          step,
          ...context,
          durationMs: Date.now() - started,
          outcome: "error",
        } as const;
        // 嵌套步骤和并发读取只采纳最终抛出该异常的最内层操作。
        if (error instanceof Error && !timing.failures.has(error))
          timing.failures.set(error, failure);
        this.diagnostics.changed(phase, "summary", failure, error);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      const end = Date.now();
      if (!--timing.active) timing.covered += end - timing.start;
      if (end - started < 500) {
        const summary = timing.short.get(step) ?? { durationMs: 0, count: 0 };
        summary.durationMs += Math.max(0, end - started);
        summary.count++;
        timing.short.set(step, summary);
      }
    }
  }
  private async checkCapturedWork() {
    const generation = this.#lifecycleGeneration;
    const active = () =>
      this.#running &&
      generation === this.#lifecycleGeneration &&
      !this.#deferredLocal &&
      (this.#backgroundUntil === undefined || Date.now() < this.#backgroundUntil);
    for (let attempt = 0; attempt < 8; attempt++) {
      if (!active() || !this.endpoint.settleLocal) return;
      const wake = this.#localWake;
      try {
        const state = await this.endpoint.settleLocal();
        if (!active()) return;
        if (wake !== this.#localWake) continue;
        if (state.backlog.invalid || state.backlog.incompatible)
          throw new RejectedReplicaInput(state.backlog.invalid);
        return { state, wake };
      } catch (error) {
        if (!pendingCapture(error)) throw error;
      }
    }
    throw new Error("REPLICA_CAPTURE_PENDING: 本机写入尚未排空，原件已保留");
  }
  // 原生捕获只在本机排队转换。远端身份、回收许可和发布条件仍由本轮顺序核对。
  private prepareLocalCapture(): void {
    if (!this.endpoint.prepareLocal || this.#preparingLocal || this.#captureFailure) return;
    this.#preparingLocal = this.observe("capture-queue", () => this.endpoint.prepareLocal?.())
      .catch(error => {
        this.diagnostics.changed("capture", "unconfirmed", {}, error);
        if (pendingCapture(error))
          this.#captureFailure = error instanceof Error ? error : new Error(String(error));
      })
      .finally(() => {
        this.#preparingLocal = undefined;
      });
  }
  // 增量目录已确认来源。小批不可变原件可与本机检查并行读取，校验、接纳和水位仍由收件窗口处理。
  private async startPushReads(index: RoundIndex) {
    if (
      this.#activeTrigger !== "push" ||
      index.baseline ||
      this.#extraRead ||
      this.#rollupPending ||
      this.#rollupScan ||
      !this.provider.getListed
    )
      return;
    const root = this.eventsRoot;
    const names = new Set<string>();
    for (const name of index.names) {
      if (!name.startsWith(root) || this.#published.has(name)) continue;
      if (!/^[a-f0-9]{64}\.bin$/.test(name.slice(root.length))) return;
      names.add(name);
      if (names.size > 4) return;
    }
    if (!names.size) return;
    const hashes = [...names].map(name => name.slice(root.length, -4));
    const known = new Set(
      await this.observe("local-diff", () => this.endpoint.knownEncodings(hashes))
    );
    if (!this.#running || this.#deferredLocal) return;
    for (const hash of hashes) {
      const name = root + hash + ".bin";
      if (known.has(hash)) {
        this.rememberPublished(name);
        continue;
      }
      const task = this.observe("fetch", () => this.provider.getListed!(name), {
        packageHash: hash,
      });
      void task.catch(() => undefined);
      this.#pushReads.set(name, task);
    }
  }
  private rememberDiscovery(index: RoundIndex, pendingPeers?: readonly string[]) {
    if (!index.baseline || index.changes || !this.#running) return;
    const peers = pendingPeers ?? [];
    if (index.names.length + peers.length > 32_768) return;
    const units = (names: readonly string[]) => names.reduce((sum, name) => sum + name.length, 0);
    if (units(index.names) + units(peers) <= 4 * 1024 * 1024)
      this.#discovery = { ...index, pendingPeers };
  }
  private archiveScope(header: { source: string; epoch: string; id: string }): ReplicaArchiveScope {
    return {
      source: header.source,
      epoch: header.epoch,
      checkpoint: header.id,
      schemaRevision: this.schemaRevision,
      protocolEpoch: this.endpoint.protocolEpoch ?? 1,
      profile: this.endpoint.profile.hash,
    };
  }
  private async once(local: boolean): Promise<string | undefined> {
    const watermarkDue =
      this.#pendingWatermark !== undefined &&
      (this.#backgroundUntil !== undefined || Date.now() >= this.#pendingWatermark.due);
    if (watermarkDue) this.#pendingWatermark = undefined;
    const wakeAtList = this.#remoteWake,
      localAtList = this.#localWake;
    this.#activePhase = "transport";
    this.#listing = true;
    let index: RoundIndex | undefined;
    let checked: CheckedRound | undefined;
    try {
      if (!this.#captureFailure) {
        this.progress({ stage: "checking-remote", detail: "list-remote" });
        checked = await this.prepareRoundIndex();
        index = await this.observe("list", () => this.remoteIndex(checked));
        if (index !== checked?.index || index?.names.length) checked = undefined;
      }
    } finally {
      this.#listing = false;
      const pending = this.#preparingLocal;
      if (pending || this.#captureFailure) {
        this.#activePhase = "capture";
        this.progress({ stage: "preparing-local" });
        if (pending) await this.observe("capture-wait", () => pending);
      }
    }
    if (this.#captureFailure) throw this.#captureFailure;
    if (this.#deferredLocal) return;
    const collection =
      !index ||
      index.names.some(
        name =>
          name.startsWith(this.libraryRoot + "resources/gc/") ||
          name.startsWith(this.libraryRoot + "facts/gc/")
      );
    // 旧回执没有区分归档与回收。首次重开按两个回收目录补齐依据，不能从本机无任务推断远端为空。
    if (
      index &&
      !index.baseline &&
      !collection &&
      this.#collectionSeen === undefined &&
      this.#receipt?.maintenance &&
      !this.#receipt.archive &&
      this.endpoint.rollupReceipt
    ) {
      const directories = await Promise.all(
        ["resources/gc/", "facts/gc/"].map(root => this.provider.list(this.libraryRoot + root))
      );
      this.#collectionSeen = directories.some(page => page.names.length > 0 || !!page.next);
    }
    this.#collectionSeen =
      collection ||
      (!index?.baseline &&
        (this.#collectionSeen ??
          this.#receipt?.archive?.collection ??
          Boolean(this.#receipt?.maintenance)));
    const rollupRoot = this.rollupRoot();
    const rollupChanged = index?.names.some(name => name.startsWith(rollupRoot + "manifests/"));
    const maintenance =
      this.#collectionSeen || Boolean(this.#receipt?.maintenance || rollupChanged);
    if (index && !local && !rollupChanged && !collection) await this.startPushReads(index);
    this.#activePhase = "capture";
    // 旧探测仍在目录中。只有连续增量可复用空闲结论，不能改变持久回执或回收授权。
    const reuseIdle =
      index &&
      !index.baseline &&
      !collection &&
      !this.#pendingPrune &&
      this.#activeTrigger !== "manual" &&
      this.#idleCollection?.binding === index.binding &&
      this.#idleCollection.cursor === this.#receipt?.cursor;
    this.#idleCollection = undefined;
    if (this.control && this.#running && this.#peers && (this.endpoint.protocolEpoch ?? 1) >= 1) {
      this.progress({ stage: "checking-remote", detail: "diff-local" });
      try {
        const context = this.maintenanceContext();
        const result = await this.observe("collection-control", () =>
          this.control?.({ ...context, noRemoteCollection: !this.#collectionSeen || reuseIdle })
        );
        context.check();
        if (result === "idle" && index && !this.#pendingPrune)
          this.#idleCollection = { binding: index.binding, cursor: index.cursor };
      } catch (error) {
        if (
          pendingCapture(error) ||
          replicaHttpFailure(error)?.backoff ||
          error instanceof ReplicaProviderSessionChanged ||
          (error instanceof DOMException && error.name === "AbortError")
        )
          throw error;
        this.diagnostics.changed("resource", "unconfirmed", {}, error);
      }
    }
    if (
      this.endpoint.resourceCollectionHeld &&
      (await this.observe("collection-held", () => this.endpoint.resourceCollectionHeld!()))
    ) {
      this.#waitingForPreparation = true;
      this.#backlog = await this.endpoint.backlog();
      return;
    }
    if (this.#deferredLocal) return;
    const preparation = await this.observe(
      "publication",
      () => this.endpoint.flushPublicationsRemote?.() ?? this.endpoint.flushPublications?.()
    );
    this.#waitingForPreparation = Boolean(preparation?.pending);
    if (preparation)
      this.diagnostics.changed("capture", "publication", {
        pending: preparation.pending ? 1 : 0,
        failed: preparation.failed.length,
      });
    this.#activePhase = "transport";
    if (!index || (index.baseline && !index.changes)) {
      this.progress({ stage: "checking-remote", detail: "schema" });
      await this.observe("schema-check", () => this.checkSchema());
    }
    if (this.#deferredLocal) return;
    // 旧起点重开时，先读正式边界。即使本机尚未安装，也不再补传已封存的检查点和原件。
    let remoteArchive: ReplicaArchiveState | undefined;
    if (this.provider.archive || (!this.#checkpointUploaded && this.endpoint.archiveStart)) {
      const installed = await this.observe("archive-local", () => this.endpoint.archiveStart?.());
      if (installed || this.provider.archive) {
        const { header } = await this.observe("checkpoint", () => this.endpoint.checkpointSource());
        const scope = this.archiveScope(header);
        remoteArchive = checked?.current()
          ? readReplicaArchiveState(checked.head, scope)
          : await this.observe("archive-read", () => readReplicaArchive(this.provider, scope));
        if (
          installed &&
          (!remoteArchive?.committed ||
            remoteArchive.target !== installed.target ||
            !replicaVectorCovers(remoteArchive.covered, installed.covered) ||
            (replicaVectorCovers(installed.covered, remoteArchive.covered) &&
              remoteArchive.committed.root !== installed.root))
        )
          throw new Error("REPLICA_ARCHIVE_INVALID: 当前目标尚不能接续已安装的归档");
        if (remoteArchive?.committed) this.#checkpointUploaded = true;
      }
    }
    const checkpoint = !this.#checkpointUploaded
      ? await this.observe(
          "checkpoint",
          () => this.endpoint.publicationCheckpointSource?.() ?? this.endpoint.checkpointSource()
        )
      : undefined;
    if (
      checkpoint &&
      (checkpoint.header.source !== this.endpoint.configuration.source ||
        checkpoint.header.epoch !== this.endpoint.configuration.epoch ||
        checkpoint.header.profile !== this.dataScope.profile)
    )
      throw new Error(
        "REPLICA_DATA_SCOPE_MIGRATION_REQUIRED: 检查点与原数据命名空间不符，原队列保留"
      );
    if (this.#peers) this.progress({ stage: "checking-remote", detail: "peers" });
    const interrupted = () =>
      !this.#running ||
      this.#localQueuedAt !== undefined ||
      this.#remoteWake !== wakeAtList ||
      this.#localWake !== localAtList ||
      this.#trigger === "manual" ||
      this.#trigger === "flush";
    let peerNames: readonly string[] | undefined;
    const peerRound = await this.observe("peer-before", async () => {
      if (!this.#peers) return;
      if (!index?.baseline || (index.changes && !index.pendingPeers))
        return this.#peers.before(index?.baseline ? index.changes : index?.names, interrupted);
      const prefix = this.libraryRoot + "peers/";
      const { check } = this.maintenanceContext();
      peerNames = index.pendingPeers
        ? [
            ...new Set([
              ...index.pendingPeers,
              ...(index.changes ?? []).filter(name => name.startsWith(prefix)),
            ]),
          ]
        : await this.names(prefix);
      check();
      return this.#peers.before(undefined, interrupted, { names: peerNames, check });
    });
    this.#waitingForPreparation ||= peerRound?.canPublish === false;
    let rollupReady = true;
    // 续页时列举范围已固定，只能确认开始扫描时的游标，后到的清单留给下一轮。
    const scannedCursor = this.#rollupScan?.cursor ?? index?.cursor;
    // 增量目录从上次完整接纳的游标续读。清单没变且本机原包索引仍在时，不再回读历史。
    const archive = this.#receipt?.archive;
    if (
      archive &&
      index &&
      !index.baseline &&
      !rollupChanged &&
      this.#rollupNames === undefined &&
      !this.#rollupScan &&
      !this.#rollupPending &&
      !this.#recheckArchive &&
      peerRound?.canPublish !== false
    ) {
      const localArchive = await this.endpoint.rollupReceipt?.({
        requireFrameIndex: true,
        coverageTarget: this.coverageTarget,
      });
      if (localArchive?.id === archive.id) {
        this.#rollupArchive = localArchive;
        this.#rollupNames = archive.names;
      }
    }
    if (
      peerRound?.canPublish !== false &&
      (!index ||
        index.baseline ||
        rollupChanged ||
        (maintenance && this.#rollupNames === undefined) ||
        this.#rollupPending ||
        this.#rollupScan)
    ) {
      try {
        this.progress({ stage: "checking-remote", detail: "rollups" });
        const urgent =
          interrupted() ||
          local ||
          this.#activeTrigger === "push" ||
          this.#activeTrigger === "manual";
        // 覆盖范围已知后可先收普通事件。连续编辑仍让快照至少每隔一轮推进一页。
        if (this.#rollupScan && this.#receivingCoverage && urgent && !this.#skippedRollup) {
          this.#skippedRollup = true;
        } else {
          this.#skippedRollup = false;
          await this.observe("rollup-read", () =>
            this.receiveRollups(local || interrupted(), index?.cursor)
          );
        }
        if (this.#rollupScan) this.#dirty = true;
      } catch (error) {
        // 快照内的正文可能依赖稍后抵达的普通事件。继续收件，保留未接纳的快照和水位。
        if (historyReplayBlocked(replicaDiagnosticError(error))) this.#rollupPending = true;
        else if (!(error instanceof ReplicaFieldWaiting)) throw error;
        rollupReady = false;
      }
    }
    if (this.#deferredLocal) return;
    if (!this.#checkpointUploaded && !this.#rollupScan && rollupReady) {
      if (!checkpoint) throw new Error("检查点发布依据缺失");
      const started = Date.now();
      const receipt = await this.observe("checkpoint-receipt", () =>
        this.endpoint.checkpointPublicationReceipt?.()
      );
      const prefix = this.dataRoot;
      if (
        this.#rollupArchive &&
        JSON.parse(this.#rollupArchive.manifest).protocolEpoch === this.endpoint.protocolEpoch
      ) {
        const anchor = await this.observe("checkpoint-anchor", () =>
          readReplicaCheckpointHeader(this.provider, prefix)
        );
        if (
          canonicalJson(anchor.header) !== canonicalJson(checkpoint.header) ||
          anchor.rowCount !== checkpoint.rowCount
        )
          throw new Error("REPLICA_ROLLUP_INVALID: 远端原基线锚点不符，原材料保留");
      } else {
        // 重开时只提前接收已核对来源的事件，发件、游标和水位仍须等待完整校验。
        let wake = wakeAtList;
        let checked = false;
        const receiveAhead = async () => {
          if (!index?.baseline || !this.#running || (checked && wake === this.#remoteWake)) return;
          const refresh = wake !== this.#remoteWake;
          wake = this.#remoteWake;
          checked = true;
          if (refresh) await this.observe("schema-check", () => this.checkSchema());
          const names = refresh
            ? await this.names(this.eventsRoot)
            : index.names.filter(name => name.startsWith(this.eventsRoot));
          const { received } = await this.receiveNames(this.eventsRoot, names);
          if (received) {
            await this.applyReceived();
            this.#activePhase = "transport";
          }
        };
        const reused =
          receipt &&
          (await this.observe("checkpoint", () =>
            reuseReplicaCheckpointPublication(
              this.provider,
              prefix,
              checkpoint,
              receipt,
              () => {
                if (!this.#running) throw new DOMException("资料库同步已停止", "AbortError");
              },
              this.libraryRoot,
              root => this.names(root),
              receiveAhead
            )
          ));
        if (reused) await receiveAhead();
        if (reused && receipt)
          this.diagnostics.emit("transport", "skip", {
            count: checkpoint.rowCount,
            eventHash: receipt.manifestHash,
          });
        if (!reused) {
          if (!this.#running) throw new DOMException("资料库同步已停止", "AbortError");
          const publication = (this.#publication = new AbortController());
          try {
            const published = await this.observe("checkpoint-publish", () =>
              publishReplicaCheckpoint(
                this.payloadProvider("checkpoint"),
                prefix,
                checkpoint,
                this.libraryRoot,
                this.progress,
                this.encodeCheckpointPart && {
                  encode: this.encodeCheckpointPart,
                  signal: publication.signal,
                }
              )
            );
            if (publication.signal.aborted)
              throw new DOMException("资料库同步已停止", "AbortError");
            await this.endpoint.confirmCheckpointPublication?.(published);
          } finally {
            this.#publication = undefined;
          }
        }
      }
      this.diagnostics.emit("transport", "checkpoint", {
        count: checkpoint.rowCount,
        durationMs: Date.now() - started,
      });
      this.#checkpointUploaded = true;
      this.statusChanged(this.#status);
    }
    const eventsRoot = this.eventsRoot;
    const indexedEvents = index && new Set(index.names.filter(name => name.startsWith(eventsRoot)));
    // 轮询只复用本轮的完整目录。列举之后的并发写入由下一轮重新发现。
    const listedEvents = new Map<string, Set<string>>();
    if (!indexedEvents && !this.provider.changes)
      for (const root of this.#readEventRoots) listedEvents.set(root, await this.listedNames(root));
    const knownRemoteEvents = indexedEvents ?? listedEvents.get(eventsRoot);
    const awaitingCoverage = this.#rollupScan && !this.#receivingCoverage;
    const outgoingReady = !awaitingCoverage && !this.#receivingCoverage;
    let scannedFrames = 0;
    let pagesSinceYield = 0,
      bytesSinceYield = 0;
    let scanFrameCursor = this.#receivingCursor ?? this.#frameCursor;
    let page: ReplicaFramePage;
    do {
      // 清单扫描让行时覆盖范围仍未知，先收件，下一轮从原游标发件。
      if (awaitingCoverage) break;
      // 发件页会补捕获，后台新提交不能混入原手动轮次或越过未发游标。
      if (this.#deferredLocal) return;
      page = await this.observe("frame-page", () => this.endpoint.framesPage(scanFrameCursor));
      if (this.#deferredLocal) return;
      if (index && !index.baseline && page.restarted) {
        this.rebuildCursor("frames");
        this.#dirty = true;
        return;
      }
      if (page.hasMore && (!page.frames.length || page.cursor === scanFrameCursor))
        throw new Error("复制发件分页没有前进");
      const frames = [
        ...new Map(
          page.frames.map(frame => {
            const hash = bytesHash(frame);
            const name = `${eventsRoot}${hash}.bin`;
            return [name, { name, frame, hash }] as const;
          })
        ).values(),
      ];
      const archived = new Set<string>();
      if (this.#rollupArchive && this.endpoint.archivedEncodings)
        for (let offset = 0; offset < frames.length; offset += 512)
          for (const hash of await this.endpoint.archivedEncodings({
            id: this.#rollupArchive.id,
            hashes: frames.slice(offset, offset + 512).map(item => item.hash),
          }))
            archived.add(hash);
      if (frames.length && peerRound?.canPublish !== false)
        this.progress({
          stage: "uploading-changes",
          completed: scannedFrames,
          total: scannedFrames + frames.length,
        });
      for (let offset = 0; offset < frames.length && peerRound?.canPublish !== false; offset += 4) {
        const results = await Promise.allSettled(
          frames.slice(offset, offset + 4).map(async ({ name, frame, hash }) => {
            if (!this.#published.has(name)) {
              if (archived.has(hash)) {
                this.rememberPublished(name);
                return;
              }
              // 未建完索引前只暂缓覆盖范围内的原包，不记为已发布，完成后按精确摘要重查。
              if (
                this.#receivingCoverage ||
                remoteArchive?.committed ||
                (remoteArchive && replicaFieldRoots(frame).length)
              ) {
                const input = readObject(JSON.parse(decodeUtf8(frame)));
                const event = input.kind === "publication" ? readObject(input.event) : input;
                if (
                  typeof event.actor === "string" &&
                  typeof event.sequence === "string" &&
                  (BigInt(event.sequence) <=
                    BigInt(this.#receivingCoverage?.[event.actor] ?? "0") ||
                    (remoteArchive?.committed &&
                      Object.hasOwn(remoteArchive.covered, event.actor) &&
                      BigInt(event.sequence) <= BigInt(remoteArchive.covered[event.actor])))
                )
                  return;
                if (remoteArchive && replicaFieldRoots(frame).length) {
                  if (typeof event.actor !== "string" || typeof event.sequence !== "string")
                    throw new Error("REPLICA_ARCHIVE_INVALID");
                  const request: ReplicaArchiveCommand = {
                    command: "stage",
                    scope: replicaArchiveScope(remoteArchive),
                    frame: hash,
                    actor: event.actor,
                    sequence: event.sequence,
                    target: remoteArchive.target,
                    parent: remoteArchive.parent,
                    revision: remoteArchive.revision,
                  };
                  await this.observe("archive-stage", () => this.provider.archive?.(request), {
                    packageHash: hash,
                  });
                }
              }
              await this.fieldClosure(frame, "publish");
              if (
                !(knownRemoteEvents
                  ? knownRemoteEvents.has(name)
                  : await this.observe("check-published", () =>
                      replicaObjectExists(this.provider, name)
                    )) &&
                (replicaFieldRoots(frame).length > 0 ||
                  !(await this.publishedInPreviousTrack(frame, listedEvents)))
              ) {
                this.revealTransfer({
                  stage: "uploading-changes",
                  completed: scannedFrames + offset,
                  total: scannedFrames + frames.length,
                });
                await this.observe("upload", () => this.provider.putImmutable(name, frame), {
                  packageHash: hash,
                });
                this.transferred("events", "upload", frame.byteLength);
                this.diagnostics.emit("transport", "upload", {
                  bytes: frame.byteLength,
                  eventHash: hash,
                });
              }
              this.rememberPublished(name);
            }
          })
        );
        const failed = results.find(result => result.status === "rejected");
        if (failed?.status === "rejected") throw failed.reason;
        this.progress({
          stage: "uploading-changes",
          completed: scannedFrames + offset + results.length,
          total: scannedFrames + frames.length,
        });
      }
      scannedFrames += frames.length;
      scanFrameCursor = page.cursor;
      if (peerRound?.canPublish !== false) {
        if (outgoingReady) this.#frameCursor = page.cursor;
        else this.#receivingCursor = page.cursor;
      }
      for (const frame of page.frames) bytesSinceYield += frame.byteLength;
      if (page.hasMore && (++pagesSinceYield >= 8 || bytesSinceYield >= 8 * 1024 * 1024)) {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        pagesSinceYield = bytesSinceYield = 0;
      }
    } while (page.hasMore && this.#running && peerRound?.canPublish !== false);
    this.progress({ stage: "checking-remote", detail: "list-remote" });
    let fieldsReady = outgoingReady && rollupReady;
    for (const root of this.#readEventRoots) {
      if (root === eventsRoot) continue;
      const listed = listedEvents.get(root);
      if (!(await this.receiveNames(root, listed ?? (await this.names(root)))).complete)
        fieldsReady = false;
    }
    if (knownRemoteEvents) {
      if (!(await this.receiveNames(eventsRoot, knownRemoteEvents)).complete) fieldsReady = false;
    } else if (this.provider.changes) {
      let more = true;
      let listedCount = 0;
      let scanCursor = this.#providerCursor;
      let persistCursor = true;
      const cursors = new Set<string>(this.#providerCursor ? [this.#providerCursor] : []);
      const listChanges = this.provider.changes.bind(this.provider);
      while (more && this.#running) {
        if (listedCount)
          this.progress({ stage: "checking-remote", detail: "list-remote", checked: listedCount });
        let changes: ReplicaObjectChanges;
        try {
          changes = await this.observe("list", () => listChanges(eventsRoot, scanCursor));
        } catch (error) {
          if (!(error instanceof ReplicaProviderCursorExpired) || !scanCursor) throw error;
          this.rebuildCursor("changes");
          listedCount = 0;
          scanCursor = undefined;
          persistCursor = true;
          this.#dirty = true;
          cursors.clear();
          changes = await this.observe("list", () => listChanges(eventsRoot));
        }
        if (changes.hasMore && (!changes.names.length || cursors.has(changes.cursor)))
          throw new Error("同步变更游标没有前进");
        listedCount += changes.names.length;
        if (listedCount > 0)
          this.progress({
            stage: "checking-remote",
            detail: "list-remote",
            checked: listedCount,
          });
        if (!(await this.receiveNames(eventsRoot, changes.names)).complete) {
          fieldsReady = false;
          persistCursor = false;
        }
        if (changes.names.length && this.#providerCursor !== changes.cursor)
          this.diagnostics.emit("transport", "cursor", {
            count: changes.names.length,
            cursorHash: replicaDiagnosticId(changes.cursor),
          });
        scanCursor = changes.cursor;
        if (persistCursor) this.#providerCursor = scanCursor;
        cursors.add(changes.cursor);
        more = changes.hasMore;
      }
    } else if (!(await this.receiveNames(eventsRoot, await this.names(eventsRoot))).complete)
      fieldsReady = false;
    this.#waitingForPreparation ||= !fieldsReady;
    const recovered = await this.observe("retry-inputs", () =>
      this.#recovery.retry({
        endpoint: this.endpoint,
        provider: this.provider,
        libraryRoot: this.libraryRoot,
        origin: this.dataScope,
        schemaRevision: this.schemaRevision,
        diagnostics: this.diagnostics,
        descriptors: this.#schemas,
        list: prefix => this.names(prefix),
        check: this.maintenanceContext().check,
        shouldYield: () =>
          this.#deferredLocal ||
          (this.#backgroundUntil !== undefined && Date.now() >= this.#backgroundUntil),
        manual: this.#activeTrigger === "manual",
      })
    );
    if (recovered && this.#replayError) this.#retryAt = undefined;
    // 沿用列举开始时的唤醒位置，收件期间到达的编辑或推送也应先于归档和预读。
    const yieldToSync = () =>
      interrupted() ||
      this.#deferredLocal ||
      this.#pushQueuedAt !== undefined ||
      this.#backgroundUntil !== undefined;
    // 大量普通事件可能依赖刚被裁剪的前序。先补本清单中的原包，避免在缺依赖时先做一次完整回放。
    if (
      this.#roundDownloaded >= 128 &&
      index?.baseline &&
      this.#rollupScan?.intake &&
      !yieldToSync()
    ) {
      try {
        await this.observe("rollup-read", () =>
          this.receiveRollups(false, index.cursor, yieldToSync)
        );
      } catch (error) {
        if (
          this.#running &&
          !(error instanceof ReplicaProviderSessionChanged) &&
          !(error instanceof DOMException && error.name === "AbortError")
        )
          await this.applyReceived();
        throw error;
      }
    }
    const stopReads =
      this.#roundDownloaded >= 128 && !yieldToSync() && this.endpoint.receivePeerBatch
        ? await peerRound?.prefetch?.()
        : undefined;
    try {
      await this.applyReceived();
    } finally {
      stopReads?.();
    }
    // 刷新投影也会协调事实，须先让新到的依赖参与回放。
    const now = new Date();
    const day = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}:${now.getTimezoneOffset()}`;
    if (this.#projectionDay !== day) {
      await this.observe("refresh", () => this.endpoint.refreshProjections?.());
      this.#projectionDay = day;
    }
    this.#backlog = await this.observe("backlog", () => this.endpoint.backlog());
    // 自动增量收发可共用一次空闲水位。只延后生成声明，保留耐久待发判断、原件回读和回收屏障。
    const batchWatermark =
      !watermarkDue &&
      this.#configuration.autoSyncEnabled &&
      this.#backgroundUntil === undefined &&
      this.#watchState === "connected" &&
      index &&
      !index.baseline &&
      !this.#collectionSeen &&
      !rollupChanged &&
      !this.#rollupPending &&
      !this.#rollupScan &&
      !this.#recheckArchive &&
      fieldsReady &&
      peerRound?.canPublish &&
      (this.#activeTrigger === "push" ||
        this.#activeTrigger === "local" ||
        this.#activeTrigger === "follow-up" ||
        this.#activeTrigger === "poll");
    if (batchWatermark && (this.#roundUploaded || this.#roundDownloaded)) {
      // 短暂停顿仍合并，连续写入也不能无限推迟首批确认。
      const now = Date.now();
      const deadline = this.#pendingWatermark?.deadline ?? now + 12_000;
      this.#pendingWatermark = { due: Math.min(now + 1500, deadline), deadline };
    }
    if (peerRound?.finish && this.#peers) {
      this.#peerView = {
        ...(await this.observe("peer-view", () => this.#peers!.view())),
        verified: false,
      };
      const finish = peerRound.finish;
      const finished = await this.observe("peer-before", async () => {
        // 基线追赶也可在等待其他设备的只读请求时让行，整批确认前不推进目录游标。
        if (this.#backgroundUntil !== undefined || !this.provider.targetIdentity) return finish();
        const wake = new Promise<void>(resolve => {
          this.#interruptPeerRead = resolve;
        });
        try {
          return await finish(wake);
        } finally {
          this.#interruptPeerRead = undefined;
        }
      });
      if (!finished) {
        if (index && peerNames) this.rememberDiscovery(index, peerNames);
        this.#dirty = this.#running;
        return;
      }
      peerRound.complete = finished.complete;
      peerRound.canPublish = finished.canPublish;
      this.#waitingForPreparation ||= !finished.canPublish;
    }
    if (index && peerRound?.complete !== false && peerRound?.canPublish !== false) {
      // 设备清单已全部核验，归档续页只需重查原游标之后的设备变化。
      if (index.pendingPeers && this.#discovery?.pendingPeers === index.pendingPeers)
        this.#discovery = { ...this.#discovery, pendingPeers: undefined };
      if (this.#rollupScan) this.rememberDiscovery(index);
    }
    // 发布组未封口、成员尚未到齐或已有下一轮时，暂不发布中间水位，也不授予回收资格。
    const deferWatermark =
      (batchWatermark &&
        this.#pendingWatermark !== undefined &&
        Date.now() < this.#pendingWatermark.due) ||
      (this.#recheckArchive && (!!this.#rollupScan || !rollupReady)) ||
      // 已接纳的历史归档本身不要求发布中间水位。缺片补推和刚到的本机编辑优先于本轮确认。
      (this.#dirty &&
        index !== undefined &&
        !index.baseline &&
        !this.#collectionSeen &&
        !rollupChanged &&
        !this.#rollupPending &&
        !this.#rollupScan &&
        (this.#backlog.waiting || this.#localQueuedAt !== undefined)) ||
      (!maintenance && (this.#dirty || this.#waitingForPreparation || this.#backlog.waiting));
    const peers = this.#peers;
    const publishedThrough = peerRound?.canPublish ? peerRound.publishedSequence : undefined;
    if (peers && fieldsReady) {
      this.#peerView = await this.observe("peer-after", async () =>
        deferWatermark
          ? { ...(await peers.view()), verified: false }
          : peers.after(publishedThrough, Boolean(index))
      );
      if (!deferWatermark && publishedThrough !== undefined) this.#pendingWatermark = undefined;
    }
    const transfer =
      index &&
      rollupReady &&
      fieldsReady &&
      !this.#rollupScan &&
      this.#checkpointUploaded &&
      this.#frameCursor &&
      peerRound?.canPublish !== false &&
      peerRound?.complete !== false
        ? {
            binding: index.binding,
            cursor: scannedCursor ?? index.cursor,
            frameCursor: this.#frameCursor,
            maintenance,
            ...(maintenance &&
            this.#rollupNames &&
            this.#rollupArchive &&
            !this.#rollupUnion &&
            !this.#rollupPending &&
            !this.#recheckArchive
              ? {
                  archive: {
                    id: this.#rollupArchive.id,
                    names: this.#rollupNames,
                    collection: this.#collectionSeen,
                  },
                }
              : {}),
          }
        : undefined;
    // 基线目录可能已过时；先用原游标追平并发改动，再开始附件和维护。
    if (transfer && (index?.baseline || transfer.cursor !== index?.cursor)) this.#dirty = true;
    if (this.#deferredLocal) return;
    const runResources = !this.#dirty;
    if (runResources && this.syncResources)
      await this.observe("resource-sync", () => this.drainResources(publishedThrough, localAtList));
    this.#backlog = await this.observe("backlog", () => this.endpoint.backlog());
    if ((this.#backlog.incompatible || this.#backlog.invalid) && recovered && this.#recovery.more) {
      this.#dirty = true;
      return;
    }
    if (this.#backlog.invalid || this.#backlog.incompatible)
      throw new RejectedReplicaInput(this.#backlog.invalid);
    if (preparation?.failed.length)
      throw new Error(`部分数据等待准备，原修改已保留: ${preparation.failed[0]?.error}`);
    if (runResources && this.#resources?.failed.length)
      throw new Error(`部分附件等待重试: ${this.#resources.failed[0]?.error}`);
    if (transfer && index && this.#running) {
      const publication = this.#resourcePublication;
      const receipt =
        !index.baseline &&
        publication?.receipt &&
        publication.target === this.provider.targetIdentity
          ? { ...transfer, resources: publication.receipt }
          : transfer;
      if (
        !this.#dirty &&
        !index.baseline &&
        (!this.#savedReceipt || canonicalJson(this.#savedReceipt) !== canonicalJson(receipt))
      ) {
        await this.observe("confirm-transfer", () => this.endpoint.confirmTransfer?.(receipt));
        this.#savedReceipt = receipt;
      }
      this.#receipt = receipt;
      this.#discovery = undefined;
    }
    const enroll = publishedThrough !== undefined && rollupReady && !!this.provider.enrollArchive;
    if (this.provider.archive && !this.archive) return publishedThrough;
    if (
      this.#running &&
      this.#peers &&
      this.endpoint.protocolEpoch !== undefined &&
      this.endpoint.protocolEpoch >= 1 &&
      !deferWatermark &&
      !this.#dirty &&
      !this.#rollupScan &&
      fieldsReady &&
      this.#backgroundUntil === undefined &&
      (enroll || this.maintenance || (this.archive && this.provider.archive))
    ) {
      // 桌面滚动快照会重放历史，留给无业务收发的自动轮次。回收屏障和收发核验仍在每轮执行。
      this.#maintenancePending =
        this.maintenanceSchedule === "idle" &&
        this.#configuration.autoSyncEnabled &&
        (this.#activeTrigger !== "poll" ||
          this.#roundUploaded > 0 ||
          this.#roundDownloaded > 0 ||
          this.#roundAttachmentChunks > 0);
      const maintain =
        !!(this.archive && this.provider.archive) ||
        (this.maintenanceSchedule === "idle" && !this.#maintenancePending);
      if (
        (this.#configuration.autoSyncEnabled || this.#activeTrigger === "manual") &&
        (enroll || maintain)
      )
        this.startIdleMaintenance({
          checked: !this.#roundUploaded && !this.#roundDownloaded ? checked : undefined,
          collect:
            this.#configuration.autoSyncEnabled &&
            this.#activeTrigger === "poll" &&
            !this.#maintenancePending &&
            !this.#resources?.pending,
          enroll,
          maintain: maintain || this.maintenanceSchedule === "after-transfer",
        });
      if (
        enroll ||
        (this.archive && this.provider.archive) ||
        this.maintenanceSchedule === "idle" ||
        !this.maintenance
      )
        return publishedThrough;
      await this.observe("maintenance", () =>
        this.maintenance?.({
          ...this.maintenanceContext(),
          shouldYield: () => this.#dirty || this.#backgroundUntil !== undefined,
        })
      );
    }
    return publishedThrough;
  }
  private async applyReceived(): Promise<void> {
    this.#activePhase = "plan";
    if (this.#replayError && this.#retryAt !== undefined && Date.now() < this.#retryAt)
      throw this.#replayError;
    this.#retryAt = undefined;
    this.#replayError = undefined;
    this.progress({ stage: "applying" });
    try {
      await this.observe("reconcile", () => this.reconcileReceived());
    } catch (error) {
      if (error instanceof Error) this.#replayError = error;
      throw error;
    }
  }
  private async reconcileReceived(): Promise<void> {
    const force = this.#forceHistory;
    this.#forceHistory = false;
    if (this.endpoint.reconcileRemote)
      await this.endpoint.reconcileRemote({ retryFailed: true, forceHistory: force });
    else
      await this.endpoint.reconcile(this.progress, {
        force,
        target: bytesHash(
          Buffer.from(canonicalJson([this.dataScope, this.provider.targetIdentity ?? null]))
        ),
      });
  }
  private async drainResources(publishedThrough: string | undefined, wake: number): Promise<void> {
    if (!this.#running || !this.syncResources) return;
    this.progress({ stage: "syncing-resources" });
    this.#activePhase = "resource";
    let previousPending = Number.POSITIVE_INFINITY;
    const drain = {};
    const pendingLocal = (await this.endpoint.localPending?.()) ?? false;
    const readConfiguration = () => this.configuration;
    while (this.#running) {
      this.#resources = await this.syncResources(
        () => {
          if (!this.#running) throw new DOMException("资料库资源同步已停止", "AbortError");
        },
        {
          get configuration() {
            return readConfiguration();
          },
          onProgress: this.progress,
          onTransfer: (direction, bytes) => {
            this.revealTransfer({ stage: "syncing-resources" });
            this.transferred("attachments", direction, bytes);
          },
          drain,
          publication: this.#resourcePublication,
          noRemoteCollection:
            this.#activeTrigger !== "manual" &&
            (this.#collectionSeen === false || !!this.#idleCollection),
          continuation: Number.isFinite(previousPending),
          // 订阅就绪仍要补拉，但只收到连接状态时先用完本页的一次性附件证明。
          shouldYield: work =>
            !this.#running ||
            (this.#dirty &&
              (work !== "proofs" ||
                this.#trigger !== "connected" ||
                this.#localQueuedAt !== undefined ||
                this.#pushQueuedAt !== undefined ||
                this.#deferredLocal)),
          canIdlePrefetch: () =>
            this.#backgroundUntil === undefined &&
            this.#running &&
            !this.#dirty &&
            !pendingLocal &&
            !this.#waitingForPreparation &&
            !this.#backlog?.waiting &&
            !this.#backlog?.invalid &&
            !this.#backlog?.incompatible,
        }
      );
      const { examined, pending, failed } = this.#resources;
      this.diagnostics.changed("resource", "apply", {
        count: examined,
        pending,
        failed: failed.length,
      });
      // 在拒收输入、发布失败或补轮决定之前交还调度，避免覆盖服务端的等待时间。
      const backoff = replicaResourceBackoff(failed);
      const blocked = failed.find(item => item.error.startsWith(replicaConfigurationIncompatible));
      if (blocked) {
        // 同一页还可能有限流，手动重试失败时仍须遵守原服务端期限。
        const retryAfter = replicaHttpFailure(backoff)?.retryAfterMs;
        if (retryAfter)
          this.#serverRetryAt = Math.max(this.#serverRetryAt ?? 0, Date.now() + retryAfter);
        throw new Error(blocked.error);
      }
      if (backoff) throw new Error(`部分附件等待重试: ${backoff}`);
      // 分页是附件的让出点。仅在有新改动、失败或本页无法推进时交还调度。
      if (this.#dirty || !examined || !pending || pending >= previousPending || failed.length)
        return;
      // 资源回执也会唤醒本机。只有新增可发布的序号才中断续页，避免每个回执都重扫库存。
      if (
        this.#configuration.autoSyncEnabled &&
        this.endpoint.settleLocal &&
        publishedThrough !== undefined &&
        wake !== this.#localWake
      ) {
        const checked = await this.observe("capture-queue", () => this.checkCapturedWork());
        if (!checked || !this.#running || this.#dirty) return;
        wake = checked.wake;
        if (checked.state.pending && BigInt(checked.state.sequence) > BigInt(publishedThrough)) {
          this.queueLocal();
          return;
        }
      }
      previousPending = pending;
    }
  }
  private async acceptCompatibleSchemas(descriptors: readonly string[]): Promise<void> {
    const epoch = this.endpoint.protocolEpoch,
      acceptSchema = this.endpoint.acceptSchema;
    if (epoch === undefined || !acceptSchema) throw new Error("REPLICA_PROTOCOL_EPOCH_INVALID");
    for (const name of descriptors) {
      if (!name.startsWith(`${this.libraryRoot}schema/`))
        throw new Error("REPLICA_SCHEMA_DESCRIPTOR_INVALID: 远端规则描述越出资料库范围");
      const suffix = name.slice(`${this.libraryRoot}schema/`.length);
      const match = /^epoch-([1-9][0-9]*)\/([1-9][0-9]*)\/([a-f0-9]{64})\.json$/.exec(suffix);
      if (!match) throw new Error("REPLICA_SCHEMA_DESCRIPTOR_INVALID: 远端规则描述名称无效");
      const remoteEpoch = Number(match[1]),
        revision = Number(match[2]),
        hash = match[3];
      if (!hash || !Number.isSafeInteger(remoteEpoch) || !Number.isSafeInteger(revision))
        throw new Error("REPLICA_SCHEMA_DESCRIPTOR_INVALID: 远端规则代次无效");
      if (remoteEpoch > epoch)
        throw new Error(
          "REPLICA_PROTOCOL_EPOCH_REQUIRED: 其他设备的存储契约已升级，原队列保留，请升级软件"
        );
      if (!this.#readProtocolEpochs.includes(remoteEpoch) || this.#schemas.has(name)) continue;
      const context = { protocolEpoch: remoteEpoch, schemaRevision: revision, profileHash: hash };
      await this.readSchemaDescriptor(name, context);
      const material = await this.observe(
        "schema-profile-read",
        async () => {
          const bytes = await this.provider.get(`${this.libraryRoot}profiles/${hash}.bin`);
          if (!bytes) throw new Error("REPLICA_PROFILE_MATERIAL_MISSING: 原规则见证尚不可读取");
          return bytes;
        },
        context
      );
      await this.observe(
        "schema-profile-accept",
        () => acceptSchema.call(this.endpoint, { ...context, material }),
        context
      );
      this.#recovery.accepted(hash);
      this.#schemas.add(name);
    }
  }
  private get coverageTarget() {
    return this.endpoint.rebuildRollupPage && !this.#recheckArchive
      ? this.provider.targetIdentity
      : undefined;
  }
  private async receiveRollups(
    local: boolean,
    cursor?: string,
    beforeMerge?: () => boolean
  ): Promise<void> {
    if (this.provider.archive || (await this.endpoint.archiveStart?.())) return;
    const endpoint = this.endpoint;
    if (
      endpoint.protocolEpoch === undefined ||
      endpoint.protocolEpoch < 1 ||
      !endpoint.rollupReceipt ||
      !endpoint.adoptRollup ||
      !endpoint.indexRollupPart ||
      !endpoint.archivedEncodings
    )
      return;
    this.#rollupScan ??= {
      cursor,
      pages: this.discoverRollups(
        endpoint as ReplicaEndpoint & ReplicaRollupEndpoint,
        endpoint.protocolEpoch
      ),
    };
    try {
      // 先收发普通事件，静默续传共用本轮检查。推送、本机提交或手动请求到达时逐页让出。
      this.#rollupScan.intake = false;
      for (let operations = 0; operations < (beforeMerge ? 96 : 16); operations++) {
        if (beforeMerge?.()) break;
        const step = await this.#rollupScan.pages.next();
        if (step.done) {
          this.#rollupScan = undefined;
          this.#receivingCoverage = undefined;
          this.#receivingCursor = undefined;
          this.#rollupCache.clear();
          this.#rollupCacheBytes = 0;
          break;
        }
        if (step.value === "intake") {
          this.#rollupScan.intake = true;
          break;
        }
        if (step.value === "events" || (beforeMerge && step.value === "verify")) break;
        if (beforeMerge) continue;
        // 优先读完短清单，长目录和正文页仍须给收件让行。
        if (!this.#receivingCoverage && cursor && operations < 4 && !this.#deferredLocal) continue;
        if (
          local ||
          this.#dirty ||
          this.#pushQueuedAt !== undefined ||
          (this.#receivingCoverage && this.#activeTrigger !== "follow-up")
        ) {
          this.#dirty = true;
          break;
        }
      }
    } catch (error) {
      this.#rollupScan = undefined;
      throw error;
    }
  }
  private async *discoverRollups(
    endpoint: ReplicaEndpoint & ReplicaRollupEndpoint,
    protocolEpoch: number
  ): AsyncGenerator<RollupStep, void> {
    const target = this.provider.targetIdentity;
    const generation = this.#providerGeneration;
    const check = () => {
      if (!this.#running) throw new DOMException("资料库同步已停止", "AbortError");
      if (
        generation !== this.#providerGeneration ||
        this.provider.isCurrent?.() === false ||
        this.provider.targetIdentity !== target
      )
        throw new ReplicaProviderSessionChanged("滚动接纳期间提供方已改变");
    };
    const scope = { ...endpoint.configuration, protocolEpoch };
    if (!this.#recheckArchive && !this.#rollupArchive && this.#rollupNames === undefined) {
      const receipt = await endpoint.rollupReceipt({
        requireFrameIndex: true,
        coverageTarget: this.coverageTarget,
      });
      if (receipt) {
        const name = `${replicaRollupObjectRoot(scope)}manifests/${receipt.id}.json`;
        const remote = await this.provider.get(name);
        if (remote && bytesHash(remote) === receipt.id && decodeUtf8(remote) === receipt.manifest)
          this.#rollupArchive = receipt;
      }
    }
    const names = yield* scanReadableRollupNames(
      this.provider,
      scope,
      endpoint.compatibleReadEpochs
    );
    const stamp = bytesHash(Buffer.from(canonicalJson(names)));
    // 等待本机水位的旧见证不能跨轮授权接纳，重试仍须核对远端材料。
    if (stamp === this.#rollupNames && !this.#rollupPending) return;
    const baseline = await (endpoint.publicationCheckpointSource?.() ??
      endpoint.checkpointSource());
    let union: Readonly<Record<string, string>> | undefined;
    let witnesses: readonly string[] = [];
    const provider = this.payloadProvider("rollup", true);
    // 瞬时断线时仅补读同一目标的当前分片一次。缺件、坏页和取消仍由整轮处理。
    const fetch = provider.get;
    const repeated = new Set<string>();
    provider.get = async name => {
      check();
      try {
        return await fetch(name);
      } catch (error) {
        if (
          !target ||
          !name.includes("/rollups/parts/") ||
          !transientRollupRead(error) ||
          repeated.has(name) ||
          repeated.size >= 4
        )
          throw error;
        check();
        repeated.add(name);
        this.diagnostics.emit("transport", "start", { step: "fetch-repeat" });
        const bytes = await fetch(name);
        check();
        return bytes;
      }
    };
    if (this.provider.proveObjects) {
      provider.proveObjects = async challenges => {
        check();
        try {
          return (await this.provider.proveObjects?.(challenges)) ?? null;
        } catch (error) {
          if (
            error instanceof ReplicaProviderSessionChanged ||
            (error instanceof DOMException && error.name === "AbortError")
          )
            throw error;
          return null;
        } finally {
          check();
        }
      };
    }
    const confirm = this.provider.proveObject
      ? (name: string, bytes: Uint8Array) =>
          confirmReplicaRollupCandidate(this.provider, name, bytes)
      : undefined;
    const slots = new Map<string, string>();
    const cache = this.resumePages;
    if (confirm)
      provider.get = cachedReplicaJoinRead(
        provider.get,
        {
          read: async hash => {
            const slot = slots.get(hash);
            return (
              this.#rollupCache.get(hash) ??
              (slot && cache ? cache.read(slot, 4 * 1024 * 1024) : undefined)
            );
          },
          write: async (hash, bytes) => {
            if (
              !this.#rollupCache.has(hash) &&
              this.#rollupCacheBytes + bytes.length <= 24 * 1024 * 1024
            ) {
              this.#rollupCache.set(hash, bytes);
              this.#rollupCacheBytes += bytes.length;
            }
            const slot = slots.get(hash);
            if (slot && cache && bytes.length <= 4 * 1024 * 1024) await cache.write(slot, bytes);
          },
        },
        confirm
      );
    const rollup = yield* scanReplicaRollups(provider, names, {
      ...scope,
      profile: endpoint.profile.hash,
      schemaRevision: this.schemaRevision,
      original: baseline.header,
      compatibleReadEpochs: endpoint.compatibleReadEpochs,
      onFork: (covered, manifests) => {
        union = covered;
        witnesses = manifests;
      },
    });
    const progress = this.progress;
    const revision = this.schemaRevision;
    const receive = (material: NonNullable<typeof rollup>) => {
      // 固定槽限制中断后遗留的磁盘用量，命中仍须按本轮云端清单核对摘要。
      if (cache && confirm && !union) {
        for (const part of material.manifest.parts) {
          if (slots.size >= 32) break;
          if (part.kind === "frames" && part.bytes <= 4 * 1024 * 1024 && !slots.has(part.hash))
            slots.set(part.hash, slots.size.toString(16).padStart(64, "0"));
        }
      }
      return receiveReplicaRollupPages(
        endpoint,
        material,
        revision,
        check,
        union
          ? undefined
          : {
              provider,
              progress,
              confirm,
              coverageTarget: this.coverageTarget,
              reportCoverage: stats => {
                this.#roundRollupReused += stats.reusedBytes;
                this.diagnostics.emit("transport", "summary", {
                  step: "rollup-coverage",
                  eventHash: material.id,
                  ...stats,
                });
              },
            },
        () => this.reconcileReceived()
      );
    };
    // 两侧的原事件可能已分别裁剪，只能从各水位的滚动原包补齐并集。
    this.#receivingCoverage = union ?? rollup?.manifest.covered;
    for (const name of witnesses) {
      yield "events";
      const material = await readListedReplicaRollup(
        provider,
        scope,
        name,
        endpoint.compatibleReadEpochs
      );
      const restored = yield* receive(material);
      this.#rollupArchive = restored.witness;
    }
    // 同名清单和旧目标上的接纳回执都不能证明新目标具备恢复原件。
    if (this.#recheckArchive && rollup && (await endpoint.rollupReceipt())?.id === rollup.id) {
      if (!rollup.confirmRemote) throw new Error("REPLICA_ROLLUP_INVALID: 缺少远端核验");
      yield* rollup.confirmRemote(check, true);
      const frames = rollup.parts("frames", { check })[Symbol.asyncIterator]();
      while (!(await frames.next()).done) yield;
      check();
    }
    // 同代升级不改变已接纳的原包。旧规则回执仍不能作为当前规则的裁剪依据。
    const receipt =
      rollup &&
      (await endpoint.rollupReceipt({
        requireFrameIndex: true,
        coverageTarget: this.coverageTarget,
      }));
    const received = !rollup
      ? undefined
      : receipt?.id === rollup.id && rollup.manifest.protocolEpoch === protocolEpoch
        ? { witness: receipt, adopted: true }
        : yield* receive(rollup);
    if (received?.adopted && cache && slots.size) await cache.clear().catch(() => undefined);
    if (!witnesses.length) this.#rollupArchive = received?.witness;
    this.#rollupPending =
      !!received &&
      !received.adopted &&
      rollup?.manifest.protocolEpoch === protocolEpoch &&
      rollup?.manifest.current.profile === endpoint.profile.hash;
    check();
    this.#recheckArchive = false;
    this.#rollupNames = stamp;
    this.#rollupUnion =
      union ??
      (rollup?.manifest.protocolEpoch !== protocolEpoch ? rollup?.manifest.covered : undefined);
  }
  private async publishedInPreviousTrack(
    frame: Uint8Array,
    listedEvents: ReadonlyMap<string, ReadonlySet<string>>
  ): Promise<boolean> {
    for (const root of this.#readEventRoots) {
      if (root === this.eventsRoot) continue;
      const name = `${root}${bytesHash(frame)}.bin`;
      const listed = listedEvents.get(root);
      if (listed ? listed.has(name) : await replicaObjectExists(this.provider, name)) return true;
    }
    return false;
  }
  private async receiveNames(eventsRoot: string, names: Iterable<string>) {
    let complete = true,
      received = false;
    const page: string[] = [];
    const consume = async () => {
      const result = await this.receivePage(eventsRoot, page);
      complete &&= result.complete;
      received ||= result.received;
      page.length = 0;
    };
    for (const name of names) {
      page.push(name);
      if (page.length === 512) await consume();
    }
    if (page.length) await consume();
    return { complete, received };
  }
  private async receivePage(eventsRoot: string, names: readonly string[]) {
    const { check } = this.maintenanceContext();
    check();
    let complete = true,
      received = false;
    const records = names.map(name => {
      if (!name.startsWith(eventsRoot)) throw new Error("同步对象越出资料库范围");
      const suffix = name.slice(eventsRoot.length);
      if (!/^[a-f0-9]{64}\.bin$/.test(suffix)) throw new Error("同步对象身份无效");
      return { name, hash: suffix.slice(0, -4) };
    });
    // 固定本批候选，避免更新有界缓存时淘汰后面的已知对象并将其误判为缺失。
    const candidates = records.filter(record => !this.#published.has(record.name));
    if (candidates.length) {
      this.progress({
        stage: "checking-remote",
        detail: "diff-local",
        checked: records.length - candidates.length,
        checkedTotal: records.length,
      });
    }
    const unchecked = candidates.filter(record => !this.#pushReads.has(record.name));
    const known = new Set(
      unchecked.length
        ? await this.observe("local-diff", () =>
            this.endpoint.knownEncodings(unchecked.map(record => record.hash))
          )
        : []
    );
    check();
    if (candidates.length) {
      this.progress({
        stage: "checking-remote",
        detail: "diff-local",
        checked: records.length,
        checkedTotal: records.length,
      });
    }
    const missing = candidates.filter(({ name, hash }) => {
      if (known.has(hash)) {
        this.#known++;
        this.rememberPublished(name);
        return false;
      }
      return true;
    });
    if (this.#known && (this.#round === 1 || missing.length)) {
      this.diagnostics.emit("transport", "skip", { count: this.#known });
      this.#known = 0;
    }
    if (missing.length)
      this.progress({ stage: "downloading-changes", completed: 0, total: missing.length });
    const epoch = Number(/\/epoch-(\d+)\//.exec(eventsRoot)?.[1] ?? 1);
    const started = Date.now();
    let downloaded = 0,
      saved = 0,
      commits = 0,
      commitMs = 0;
    const report = () =>
      this.progress({
        stage: "downloading-changes",
        completed: downloaded,
        total: missing.length,
        saved,
      });
    const outstanding = new Set<() => void>();
    const outstandingRead = !!this.#extraRead;
    let frameBytes = 0;
    const read = async (name: string, hash: string) => {
      const get = () => this.provider.getListed?.(name) ?? this.provider.get(name);
      const early = this.#pushReads.get(name);
      this.#pushReads.delete(name);
      const first = early ?? this.observe("fetch", get, { packageHash: hash });
      if (missing.length < 3 || missing.length > 4 || outstandingRead) return first;
      // 只对小批中唯一迟迟不返回的不可变原件补读。正常缺失、错误和整批拥塞均不触发重试。
      let timer: ReturnType<typeof setTimeout> | undefined;
      let arm!: () => void;
      const repeat = new Promise<Uint8Array | undefined>((resolve, reject) => {
        arm = () => {
          timer = setTimeout(() => {
            if (this.#extraRead || !this.#running) return;
            try {
              check();
              this.diagnostics.emit("transport", "start", {
                step: "fetch-repeat",
                packageHash: hash,
              });
              const second = get();
              const finished = () => undefined;
              this.#extraRead = Promise.all([
                first.then(finished, finished),
                second.then(finished, finished),
              ]).then(() => {
                this.#extraRead = undefined;
              });
              resolve(second);
            } catch (error) {
              reject(error);
            }
          }, 150);
        };
      });
      outstanding.add(arm);
      try {
        return await Promise.race([first, repeat]);
      } finally {
        outstanding.delete(arm);
        clearTimeout(timer);
      }
    };
    const fetchFrame = async ({ name, hash }: (typeof missing)[number]) => {
      const frame = await read(name, hash);
      check();
      if (!frame) throw new Error("已列出的同步对象不可读取");
      if (eventsRoot === this.eventsRoot && frame.byteLength > frameLimit)
        throw new Error("REPLICA_CAPACITY");
      if (bytesHash(frame) !== hash) {
        this.diagnostics.emit(
          "transport",
          "download",
          { bytes: frame.byteLength, eventHash: hash },
          new Error("REPLICA_OBJECT_HASH_MISMATCH")
        );
        throw new Error("REPLICA_OBJECT_HASH_MISMATCH: 同步对象校验失败");
      }
      this.transferred("events", "download", frame.byteLength);
      downloaded++;
      frameBytes += frame.byteLength;
      if (downloaded === missing.length - 1 && frameBytes <= 2 * frameLimit)
        for (const arm of outstanding) arm();
      report();
      return frame;
    };
    const batch = this.endpoint.receiveBatch?.bind(this.endpoint);
    for await (const group of receiveWindow(missing, fetchFrame, check, !!batch, outstandingRead)) {
      const ready: typeof group = [];
      for (const item of group) {
        check();
        try {
          await this.observe("fields", () => this.fieldClosure(item.frame, "receive", epoch), {
            packageHash: item.record.hash,
          });
          ready.push(item);
        } catch (error) {
          if (!(error instanceof ReplicaFieldWaiting)) throw error;
          complete = false;
        }
      }
      const first = ready[0];
      if (!first) continue;
      check();
      const commitAt = Date.now();
      this.#activePhase = "commit";
      const outcomes = await this.observe(
        "receive",
        async () =>
          batch && ready.length > 1
            ? batch(
                ready.map(item => item.frame),
                epoch
              )
            : [await this.endpoint.receive(first.frame, epoch)],
        { packageHash: first.record.hash }
      );
      this.#activePhase = "transport";
      check();
      if (outcomes.length !== ready.length) throw new Error("复制接收回执数量不匹配");
      commits++;
      commitMs += Date.now() - commitAt;
      received = true;
      for (const [index, { record, frame }] of ready.entries()) {
        const outcome = outcomes[index];
        if (outcome === "known" && this.#replayError) this.#retryAt = undefined;
        this.diagnostics.emit("transport", "download", {
          bytes: frame.byteLength,
          eventHash: record.hash,
        });
        if (outcome !== "known")
          this.diagnostics.changed(
            "commit",
            "apply",
            {},
            new Error(
              outcome === "invalid" ? "REPLICA_INPUT_INVALID" : "REPLICA_INPUT_INCOMPATIBLE"
            )
          );
        this.rememberPublished(record.name);
        saved++;
      }
      report();
    }
    if (missing.length)
      this.diagnostics.emit("transport", "summary", {
        step: "intake",
        count: downloaded,
        applied: saved,
        commitMs,
        batches: commits,
        durationMs: Date.now() - started,
      });
    if (missing.length && complete && this.#receipt) this.#dirty = true;
    return { complete, received };
  }
  private halt(): void {
    this.#backgroundUntil = undefined;
    this.#running = false;
    this.#interruptIdleWait?.();
    this.#interruptPeerRead?.();
    this.#peers?.resetReads();
    this.#earlyIndex = undefined;
    this.#pendingWatermark = undefined;
    this.#maintenancePending = false;
    this.#localQueuedAt = this.#pushQueuedAt = undefined;
    this.#publication?.abort();
    this.#trigger = "follow-up";
    this.#quietCheck = false;
    this.#dirty = false;
    this.#lastForeground = Number.NEGATIVE_INFINITY;
    this.clearTimer();
    clearTimeout(this.#pushTimer);
    this.#pushTimer = undefined;
    clearTimeout(this.#localTimer);
    this.#localTimer = undefined;
    this.#watchGeneration++;
    this.#stopLocal?.();
    this.#stopLocal = undefined;
    this.#stopWatch?.();
    this.#stopWatch = undefined;
    this.#watchState = "unsupported";
  }
  async stop(): Promise<void> {
    this.halt();
    try {
      await this.#task;
    } finally {
      await this.#retirement?.catch(() => undefined);
      await this.#idleMaintenance;
    }
    await this.#checkingIdle;
    await this.#preparingLocal;
    this.#discovery = undefined;
    await this.#extraRead;
    this.statusChanged({ phase: "stopped" });
  }
}

// 新库确认接替原库前，不能在目标上留下新身份、进度或修复写入。
class RejoinReader implements ReplicaObjectProvider {
  get archive(): ReplicaObjectProvider["archive"] {
    if (!this.source.archive) return;
    return async input => {
      this.check();
      if (input.command !== "read") throw new Error("REPLICA_ACTOR_REPLACEMENT_WAITING");
      const state = await this.source.archive?.(input);
      this.check();
      return state;
    };
  }
  private readonly scan: ReplicaObjectProvider["list"];
  constructor(
    private readonly source: ReplicaObjectProvider,
    readonly check: () => void
  ) {
    this.scan = createReplicaList(source);
  }
  async get(name: string) {
    this.check();
    const bytes = await this.source.get(name);
    this.check();
    return bytes;
  }
  async list(prefix: string, after?: string) {
    this.check();
    const page = await this.scan(prefix, after);
    this.check();
    return page;
  }
  async putImmutable(): Promise<never> {
    throw new Error("REPLICA_ACTOR_REPLACEMENT_WAITING: 云端资料不完整，原资料保留");
  }
}

export async function pullReplicaRejoin(
  endpoint: ReplicaEndpoint,
  provider: ReplicaObjectProvider,
  schemaRevision: number,
  dataScope: ReplicaDataScope | undefined,
  check: () => void,
  retired: { actor: string; digest: string }
): Promise<() => Promise<void>> {
  const target = provider.targetIdentity;
  const reader = new RejoinReader(provider, () => {
    check();
    if (provider.isCurrent?.() === false || provider.targetIdentity !== target)
      throw new ReplicaProviderSessionChanged();
  });
  const { source, epoch, actor } = endpoint.configuration;
  const waiting = () => new Error("REPLICA_ACTOR_REPLACEMENT_WAITING: 云端资料或移除记录尚未核实");
  if (
    !supportsReplicaPeers(endpoint) ||
    actor === retired.actor ||
    !/^[a-f0-9]{64}$/.test(retired.digest)
  )
    throw waiting();
  const root = libraryObjectRoot(source, epoch);
  const path =
    root + "peers/" + bytesHash(Buffer.from(retired.actor)) + "/" + retired.digest + ".json";
  const verify = async () => {
    const bytes = await reader.get(path);
    if (!bytes || bytesHash(bytes) !== retired.digest) throw waiting();
    const record = decodeReplicaPeerRecord(bytes);
    if (
      record.kind !== "retirement" ||
      record.actor !== retired.actor ||
      record.source !== source ||
      record.epoch !== epoch
    )
      throw waiting();
  };
  await verify();
  const sync = new AutomaticReplicaSync(
    endpoint,
    reader,
    schemaRevision,
    undefined,
    undefined,
    dataScope
  );
  let checkpoint: string;
  try {
    await sync.syncNow();
    const { backlog, phase, peers } = sync.status;
    if (
      !peers ||
      (peers.issue && peers.issue !== "unconfirmed") ||
      phase !== "idle" ||
      backlog?.invalid ||
      backlog?.incompatible ||
      backlog?.waiting
    )
      throw waiting();
    await endpoint.preparePeerHorizon?.();
    const view = await endpoint.peerView("maintenance");
    const position = await endpoint.peerPosition();
    checkpoint = (await endpoint.checkpointSource()).header.id;
    if (
      !position.settled ||
      position.localSequence !== "0" ||
      (view.issue && view.issue !== "unconfirmed") ||
      !view.retirementDigests?.includes(retired.digest) ||
      !view.devices.some(d => d.actor === retired.actor && d.state === "retired") ||
      view.devices.some(d =>
        d.current
          ? d.watermark || d.state !== "unconfirmed"
          : d.state === "unconfirmed" ||
            (d.watermark &&
              (d.watermark.checkpoint !== checkpoint ||
                !replicaVectorCovers(position.applied, d.watermark.applied)))
      )
    )
      throw waiting();
    await verify();
  } finally {
    await sync.stop();
  }
  reader.check();
  const installed = await endpoint.archiveStart?.();
  const controlled = !!provider.archive;
  const scope = {
    source,
    epoch,
    checkpoint,
    schemaRevision,
    protocolEpoch: endpoint.protocolEpoch,
    profile: endpoint.profile.hash,
  };
  // 追赶尾部与关闭文稿可能跨过临时登记期限。替换原库前只能续接候选实际读取的起点。
  return async () => {
    reader.check();
    if (!controlled) {
      if (installed || provider.archive) throw waiting();
      await provider.guardArchiveJoin?.();
    } else {
      if (!provider.archive) throw waiting();
      const state = readReplicaArchiveState(
        await provider.archive({
          command: "register",
          scope,
          actor,
          ...(installed ? { pin: { target: installed.target, root: installed.root } } : {}),
        }),
        scope
      );
      if (
        !state.members.includes(actor) ||
        state.committed?.root !== installed?.root ||
        (installed && state.target !== installed.target)
      )
        throw waiting();
    }
    reader.check();
  };
}
