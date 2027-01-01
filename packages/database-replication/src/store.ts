import { archiveBoundary, coveredEvent, type ArchiveBoundary } from "./archive-boundary";
export { localReplayLimit } from "./local-replay";
import { inspectArchiveProgress } from "./archive-progress";
import {
  encodeLocalReplay,
  readLocalReplay,
  settledReplay,
  type LocalReplayPrefix,
} from "./local-replay";
import { replayJournal, type ReplayCheckpoint } from "./replay-checkpoint";
import { readPacket, packetLengthSql } from "./packet-storage";
import type {
  EventOutcome,
  LogicalRow,
  MergePlan,
  ReplicaCheckpoint,
  ReplicaCheckpointSource,
  ReplicaCodecs,
  ReplicaDecodeLimits,
  ReplicaEvent,
  ReplicaLocalScope,
  ReplicaPublicationGroup,
  ReplicationProfile,
  RowReference,
  TablePolicy,
} from "@tau/db-schema/replication";
import {
  MAX_COUNTER,
  REPLICA_METADATA,
  UnsupportedReplicaProtocol,
  appendLocalReplicaEvent,
  canonicalJson,
  compareText,
  decodeReplicaCheckpoint,
  decodeReplicaEvent,
  encodeReplicaCheckpoint,
  validateCapturedEvent,
  readLogicalRows,
  readObject,
  readReference,
  readSqlValue,
  readReplicaCheckpointIdentity,
  readReplicaPublicationFrame,
  validateReplicaPublicationFrame,
  readReplicaPublicationGroup,
  reconcileReplicaEvents,
  referenceKey,
  replicaEventId,
  replicaMetadataPolicies,
  replicaVectorCovers,
  replicationTable,
  sqlValue,
  valueReferences,
  wrapReplicaPublicationFrame,
} from "@tau/db-schema/replication";
import type Database from "better-sqlite3";
import {
  replaceReplicaActor,
  replicaActorRetirement,
  type ReplicaActorReplacement,
} from "./actor-replacement";
import { applyAllocatorSequences } from "./allocator-sequences";
import { readCompletePageHorizon, readReplicaAppliedHorizon } from "./applied-horizon";
import {
  readReplicaBacklog,
  readReplicaLocalPending,
  replicaBacklogSql,
  replicaLocalPendingSql,
  type ReplicaBacklog,
  describeRejectedInput,
  type RejectedInput,
  type ReplicaInputRetry,
  type ReplicaInputRetryMode,
} from "./backlog";
import { seedBootstrapSource } from "./bootstrap-source";
import { Buffer, decodeUtf8, encodeUtf8, isReplicaBytes } from "./bytes";
import { normalizeCapture } from "./capture";
import {
  captureRowBytes,
  readVerifiedChanges,
  withCapturedChanges,
  visitCapturePages,
  type ReplicaChangesetSpool,
  type ReplicaChangesetSource,
} from "./changeset";
import type { CapturedSourceHeader } from "./captured-source";
import { ReplicaCascades } from "./cascade-install";
import { databaseProfile, quoteIdentifier } from "./catalog";
import {
  readReplicaCheckpointPublicationReceipt,
  takeDownloadedCheckpointReceipt,
  replicaCheckpointReceiptMatchesSource,
  type ReplicaCheckpointPublicationReceipt,
} from "./checkpoint-transfer";
import {
  hasOtherPublicationScopes,
  pendingChunkedManifests,
  ChunkedBlobVerifier,
  chunkedBlobPublicationPolicy,
  combineChunkedPublicationPolicy,
} from "./chunked-blobs";
import {
  CodecRowAdmissions,
  codecAdmissionChanges,
  type ReplicaRowAddress,
} from "./codec-admissions";
import { installationScope, sameLogicalRow } from "./installation-scope";
import { ReplicaConstraintPlanner } from "./constraint-planner";
import { createHash, randomUUID } from "./crypto";
import {
  ReplicaDiagnostics,
  bindReplicaDiagnostics,
  historyReplayBlocked,
  replicaDiagnosticError,
  replicaWork,
  measureReplicaWork,
  readReplicaDiagnosticState,
  replicaDiagnosticId,
  replicaDiagnosticReason,
} from "./diagnostics";
import {
  ReplicaApplyError,
  ReplicaDriver,
  replicaImageScope,
  settlementVersion,
  type CapturedRow,
  type NativeScalar,
  type ReplicaImageEvidence,
} from "./driver";
import {
  ReplicaEventWindow,
  type EventWindowLimits,
  type LateEventPolicy,
  type TailReader,
} from "./event-window";
import {
  createFactMirror,
  factMirrorDigest,
  forkFactMirror,
  syncFactProjections,
  syncFactSequences,
} from "./fact-mirror";
import type { ReplicaFieldOriginal, ReplicaFieldOriginalRequest } from "./field-original";
import {
  readTransferReceipt,
  sealTransferReceipt,
  type ReplicaTransferReceipt,
} from "./transfer-receipt";
import { ReplicaFrameReader, type ReplicaFramePage } from "./frame-pages";
import { readReplicaInputs, type InputLedger } from "./inputs";
import { intakeBytes, intakeLimit } from "./receive-window";
import type { ReplicaEndpoint } from "./transport";
import { independentPublications, rememberAccess } from "./affected-events";
import { withReplicaInstallScope } from "./install-scope";
import {
  containsReplicaFieldMarker,
  encodeCapturedPacket,
  readReplicaFields,
  replicaFieldMaxBytes,
  replicaLogicalBytes,
  replicaFieldStorage,
  validateReplicaFieldWire,
  type ReplicaFieldKind,
} from "./large-field";
import { findLocalAdoption, stageLocalOriginals, type LocalAdoption } from "./local-adoption";
import { LocalRows, scopeCapturedRows } from "./local-rows";
import { publishCapturePages } from "./capture-pages";
import { checkPageForeignKeys } from "./page-foreign-keys";
import { encodeStoredKey } from "./stored-values";
import { createConstraintChangeCheck, createReplicaConstraintScope } from "./constraint-validation";
import {
  assertMaterializedScope,
  createMaterializedReader,
  auditStoredReplicaFacts,
  auditPagePrefix,
  readAuditPrefix,
  type PageAudit,
  untrackedWrite,
  planFactUpdates,
  sameMaterializedRow,
  preserveUpgradeEncoding,
} from "./materialized-audit";
import {
  compactReplicaImmutableRows,
  initializeReplicaMetadata,
  packReplicaMetadata,
} from "./metadata-maintenance";
import { bytesHash } from "./objects";
import { ReplicaPeers, type ReplicaPeerPosition, type ReplicaPeerView } from "./peers";
import {
  PhysicalRows,
  bindValue,
  buildDesiredDatabase,
  localKey,
  persistBindings,
  standaloneImage,
  validateImplicitReferences,
  type IdentityBinding,
} from "./physical";
import { ReplicaPhysicalRows } from "./physical-rows";
import { ReplicaProfileHistory } from "./profile-history";
import { ReplicaProjections, type ReplicaProjectorFactory } from "./projections";
import { replicaReadProtocolEpochs } from "./protocol-epochs";
import {
  PublicationReferences,
  metadataEvent,
  ReplicaPublicationQueue,
  type CapturedPublication,
  type PublicationFlushResult,
  type PublicationPlan,
  type ReplicaPublicationPolicy,
} from "./publication-queue";
import { publicationConstraints } from "./publication-constraints";
import { ReplicaReferenceIndex } from "./reference-index";
import { completeReplicaReferenceStorage, writeReplicaReferenceBasis } from "./reference-storage";
import {
  readReplicaResourceCollectionHeld,
  replicaLocalCollectionGcPlans,
  replicaResourceCollectionHeld,
  replicaResourceGcHeldSql,
} from "./resource-gc-fence";
import {
  readReplicaRetentionRoots,
  replicaFieldReferencesTarget,
  supplementalResourceRoots,
  type ReplicaRootContributor,
} from "./retention-roots";
import type { RollupReplayPrefix } from "./rollup-replay";
import {
  readReplicaRollupWitness,
  rollupCoverageId,
  rebuildRollupPage,
  type RollupFrameRequest,
  type RollupReceiptOptions,
  type RollupAdoption,
  type ReplicaRollupWitness,
} from "./rollup-installation";
import {
  decodeReplicaRollupManifest,
  readReplicaRollupPage,
  type ReplicaRollupManifest,
  type ReplicaRollupPart,
} from "./rollup-transfer";
import { decodeStoredRow, type StoredReplicaRow } from "./row-encoding";
import { ReplicaRowWitnesses, bindReplicaRowWitnesses, replicaRowWitnesses } from "./row-witness";
import { ARCHIVE_ROW_STORAGE_FORMAT, ROW_STORAGE_FORMAT, ReplicaRows } from "./rows";
import { encodeReplicaProfileMaterial } from "./schema-history";
import { replicaSqlEncoding } from "./sql-fields";
import {
  ReplicaUnknownState,
  isAdditiveReplicaMaterialization,
  type ReplicaSchemaAnnouncement,
} from "./unknown-state";
interface LocalState {
  source_id: string;
  epoch: string;
  profile_hash: string;
  actor_id: string;
  next_sequence: bigint;
  lamport: bigint;
  revision: bigint;
  checkpoint: Buffer;
  materialized: Buffer;
}
export interface ReplicaCommitMaterial {
  readonly expected: string;
  readonly bytes: Uint8Array;
  readonly batches?: readonly Uint8Array[];
  readonly sequences: Readonly<Record<string, string>>;
}
const verificationBrand = Symbol("replica-commit-verification");
export interface ReplicaCommitVerification {
  readonly [verificationBrand]: true;
}
const commitVerifications = new WeakMap<
  ReplicaCommitVerification,
  {
    scope: string;
    digest: string;
    replayRequired: boolean;
    window?: ReplicaEventWindow;
    retained: boolean;
  }
>();
function commitMaterialDigest(input: ReplicaCommitMaterial): string {
  const part = (bytes: Uint8Array) => [
    bytes.length,
    createHash("sha256").update(bytes).digest("hex"),
  ];
  return createHash("sha256")
    .update(
      canonicalJson({
        expected: input.expected,
        batches: (input.batches ?? []).map(part),
        metadata: part(input.bytes),
        sequences: input.sequences,
      })
    )
    .digest("hex");
}
export interface ReplicaConfiguration {
  readonly source: string;
  readonly epoch: string;
  readonly actor: string;
}
export interface ReplicaAdmittedPublication {
  readonly frame: Uint8Array;
  readonly profile: ReplicationProfile;
}
export interface ReplicaTableUpdate {
  readonly table: string;
  readonly key: string;
  readonly ids: readonly number[];
  readonly columns: readonly string[];
}

export interface ReplicaCommitted {
  readonly documentKeys?: ReplicaProjections["documentKeys"];
  readonly updates?: readonly ReplicaTableUpdate[];
  readonly diagnosticContext?: import("./diagnostics").ReplicaDiagnosticContext;
  readonly origin: "local" | "remote";
  readonly tables: readonly string[];
  readonly revision: string;
}
export interface PreparedReplicaPlan {
  readonly prepared: true;
}
// 只在同一工作线程、同一活动库代次的一对捕获与接收端点间共享。
interface PageSession {
  check(): void;
  yieldToHost(): Promise<void>;
  scope(): string;
  onSettled?(token: string): void;
  pageReads?(
    driver: ReplicaDriver
  ): { count: number; bytes: number; durationMs: number } | undefined;
  /** 只在日期仅影响派生数据时提供，租约的内存作用域仍包含当天。 */
  dailyReceiptScope?(): string;
  receipts?: {
    read(driver: ReplicaDriver, token: string, context: string): Promise<string | undefined>;
    checkpoint?(
      driver: ReplicaDriver,
      token: string,
      context: string,
      prefix?: string
    ): Promise<string | undefined>;
    atCommit?(
      driver: ReplicaDriver,
      context: string,
      encode: () => string | undefined
    ): { id: string; context: string; material: string } | undefined;
    accepted(token: string, settled: boolean, context: string, fullScanBytes?: number): void;
    schedule(
      driver: ReplicaDriver,
      token: string,
      context: string,
      encode: () => string | undefined,
      settled: boolean
    ): void;
  };
}
interface PageProjection {
  context: string;
  changes: readonly CapturedRow[];
  bytes: number;
}
interface PageVerification {
  fork?: () => ReplicaDriver | undefined;
  window?: ReplicaEventWindow;
  projection?: PageProjection;
  token: string;
  scope: string;
  revision: bigint;
  excluded: ReadonlyMap<string, ReplicaRowAddress>;
  localTables: ReadonlySet<string>;
  replayRequired: boolean;
  admissions: boolean;
  index: ReturnType<CodecRowAdmissions["share"]>;
}
const pageVerifications = new WeakMap<PageSession, PageVerification>();

export interface ReplicaUpgradeProof {
  readonly profile: string;
  readonly revision: bigint;
  readonly scope: string;
  readonly zone: number;
  readonly reads: ReturnType<CodecRowAdmissions["coverage"]>;
}
type VerifiedOpening = (driver: ReplicaDriver) => boolean | "baseline" | ReplicaUpgradeProof;

/** 仅在同一次隔离升级内从预检向正式库传递一次，不能跨会话保存。 */
interface UpgradeSession {
  readonly installing: boolean;
  digest(db: ReplicaDriver["db"]): string;
  beforeCommit(): Promise<void>;
  finalize(db: ReplicaDriver["db"]): void;
  settled(proof: ReplicaUpgradeProof): void;
  check(): void;
}
const upgradePlans = new WeakMap<UpgradeSession, { key: string; data: PreparedData }>();

export interface ReplicaOpeningProof {
  extend(): ReplicaOpeningProof | undefined;
  verify(): Promise<boolean>;
}
interface CapturedBase {
  stamp: string;
  mirror: object;
  revision: bigint;
  scope?: string;
  zone: number;
  proof?: ReplicaOpeningProof;
  deferred?: { changes: readonly CapturedRow[]; bytes: number };
}
const localCaptureLimit = {
  batches: 32,
  bytes: 4 * 1024 * 1024,
  single: 512 * 1024,
} as const;
export function fitsLocalCaptureLimit(batches: readonly { readonly length: number }[]) {
  return (
    batches.length > 0 &&
    batches.length <= localCaptureLimit.batches &&
    batches.every(
      batch =>
        Number.isSafeInteger(batch.length) &&
        batch.length > 0 &&
        batch.length <= localCaptureLimit.single
    ) &&
    batches.reduce((total, batch) => total + batch.length, 0) <= localCaptureLimit.bytes
  );
}

export interface ReplicaQueuedPlan {
  readonly deltas: readonly (Uint8Array | null)[];
  readonly revision: bigint;
}
export interface ReplicaLocalCapture {
  readonly tables: readonly string[];
  readonly projector?: ReplicaProjectorFactory;
  check(): void;
  append(input: Uint8Array | ReplicaChangesetSource, wide: boolean): boolean;
  createSpool(): ReplicaChangesetSpool;
  committed(previous: string, current: string): void;
  pending(): boolean;
  prepare(): Promise<void>;
}

export interface ReplicaStreamedInstall {
  readonly rows: readonly CapturedRow[];
  readonly byteLength: number;
  apply(driver: ReplicaDriver, tables: readonly string[]): void;
}
export interface ReplicaUpgradeFacts {
  revision: string;
  zone: number;
  excluded: string[];
}
interface FullReplayOptions {
  beforeFull?: () => void;
  fields?: () => (row: LogicalRow) => void;
}
export interface ReplicaStoreOptions {
  readonly stageInstall?: (driver: ReplicaDriver) => Buffer | ReplicaStreamedInstall;
  readonly stageReplayEvent?: (event: ReplicaEvent) => (() => ReplicaEvent) | undefined;
  readonly stageReplayFields?: (input: ReplicaEvent | LogicalRow) => void;
  readonly batchReceive?: boolean;
  /** 只核对本帧展开后的业务格式。失败保留拒收原件，不阻断其他来源。 */
  readonly validateIncoming?: (event: ReplicaEvent) => void;
  readonly upgradeSession?: UpgradeSession;
  readonly pageSession?: PageSession;
  readonly fileCapture?: {
    yieldToHost(): Promise<void>;
    checkpoint?: ReplicaStoreOptions["upgradeCheckpoint"];
  };
  readonly onBootstrapProgress?: import("./progress").ReplicaProgressListener;
  /** 升级阶段只提交规则迁移，待收事件留给正式开库。 */
  readonly upgradeOnly?: boolean | "metadata";
  /** 结构已就绪，旧同步状态由宿主在隔离副本中升级。此连接须先绑定耐久捕获。 */
  readonly deferUpgradeFrom?: string;
  readonly localReplayBaseline?: () => string | undefined;
  readonly replayCheckpoint?: ReplayCheckpoint;
  readonly onUpgradeVerified?: (proof: ReplicaUpgradeFacts) => void;
  readonly upgradeCheckpoint?: { prefix?: string; save(prefix: string): void };
  /** 仅用于独占的升级副本，分段核验时让宿主处理暂停和恢复。 */
  readonly yieldUpgrade?: () => Promise<void>;
  readonly onUpgradeProgress?: import("./progress").ReplicaProgressListener;
  readonly metadataStorage?: 2;
  readonly verificationScope?: () => string;
  readonly verificationScopeKind?: "business-day";
  readonly readAdmission?: (
    store: ReplicaStore,
    input: Parameters<import("./codec-admissions").ReplicaAdmissionRead>[0]
  ) => ReturnType<import("./codec-admissions").ReplicaAdmissionRead>;
  readonly prepareApply?: (
    store: ReplicaStore,
    changes: readonly CapturedRow[],
    rows: readonly LogicalRow[]
  ) => undefined;
  readonly deferApply?: (store: ReplicaStore, event: ReplicaEvent) => readonly string[];
  readonly planMaintenanceRecovery?: (store: ReplicaStore, request: unknown) => readonly string[];
  readonly admitMaintenancePublication?: (
    store: ReplicaStore,
    request: unknown,
    purpose: "publish" | "apply"
  ) => Uint8Array;
  readonly localRoots?: ReplicaRootContributor;
  readonly getDeviceName?: () => string;
  readonly protocolEpoch?: number;
  readonly compatibleReadEpochs?: readonly number[];
  readonly diagnostics?: ReplicaDiagnostics;
  readonly diagnosticRole?: "candidate";
  readonly schemaHistory?: (
    database: Database.Database,
    profile: ReplicationProfile
  ) => Promise<Uint8Array | undefined>;
  readonly previousProfiles?: readonly ReplicationProfile[];
  readonly resolvePreviousProfiles?: (
    database: Database.Database,
    profile: ReplicationProfile,
    checkpoint?: ReplicaCheckpointSource
  ) => Promise<readonly ReplicationProfile[]>;
  readonly initialization?: "create" | "resume";
  /** 首次创建的隔离计划必须与复制元数据在同一主库事务安装。 */
  readonly preparedBaseline?: {
    readonly result: ReplicaBackgroundPlan;
    readonly mirror?: ReplicaDriver;
    readonly scope?: string;
    readonly zone: number;
    install(commit: () => void): void;
  };
  readonly onReconcileNeeded?: () => void;
  readonly incrementalPlanner?: ReplicaIncrementalPlanner;
  readonly backgroundVerification?: {
    check(): void;
    opening?(source: ReplicaStore, scope: string, context: string): ReplicaOpeningProof | undefined;
    verifyPages?(
      source: ReplicaStore,
      stamp: string,
      context: string,
      previous?: string
    ): Promise<boolean>;
    received?(source: ReplicaStore): void;
    rolledBack?(source: ReplicaStore, previous: string, stamp: string): void;
    stageCommit?(
      source: ReplicaStore,
      previous: string,
      context: string
    ): { pages: number; durable?: boolean; confirm(stamp: string): void } | undefined;
    image(
      source: ReplicaStore,
      scope: string,
      context: string,
      operation: "read" | "save",
      evidence: ReplicaImageEvidence,
      pendingScope?: string
    ): Promise<(() => boolean | "day-changed") | undefined>;
    audit(source: ReplicaStore): Promise<void>;
    admissions?(
      source: ReplicaStore,
      owners: readonly string[]
    ): Promise<ReturnType<CodecRowAdmissions["collectRanges"]>>;
    references?(
      source: ReplicaStore,
      target: string | boolean,
      beforeInstall: () => void
    ): Promise<void>;
  };
  readonly backgroundPlan?: (
    source: ReplicaStore,
    verified: boolean,
    progress?: ReplicaStoreOptions["onBootstrapProgress"],
    request?: {
      readonly maintenance?: unknown;
      readonly workerMirror: boolean;
      readonly appendRevision?: bigint;
      readonly windowRevision?: bigint;
      readonly beforeInstall?: () => void;
      readonly committed?: (notice: ReplicaCommitted) => void;
    }
  ) => Promise<
    | { result: ReplicaBackgroundPlan; mirror?: ReplicaDriver }
    | {
        installed: ReplicaCommitted;
        stamp: string;
        events: number;
        mode: ReplicaBackgroundPlan["mode"];
        reordered: boolean;
      }
  >;
  readonly beforeCheckpointInstall?: () => Promise<void>;
  readonly checkBootstrap?: () => void;
  readonly localScope?: ReplicaLocalScope;
  readonly projector?: ReplicaProjectorFactory;
  readonly lateEventPolicy?: LateEventPolicy;
  /** 只允许行键和已声明引用能确定影响范围的写入。 */
  readonly replayByRow?: (event: ReplicaEvent) => boolean;
  /** 只允许与已应用后缀完全无交集的更新，不授予撤回旧事件或本机封组的资格。 */
  readonly replayDisjoint?: TailReader["disjoint"];
  readonly eventWindow?: false | EventWindowLimits;
  /** 返回同一队列内每组原生批次的结束位置（不含）。无法证明可共同发布时逐笔转换。 */
  readonly captureGroupEnds?: (
    database: Database.Database,
    profile: ReplicationProfile,
    batches: readonly (readonly CapturedRow[])[]
  ) => readonly number[] | undefined;
  readonly publicationPolicy?: (
    database: Database.Database,
    profile: ReplicationProfile,
    codecs: ReplicaCodecs
  ) => ReplicaPublicationPolicy;
}
class EventWindowFallback extends Error {}
class FactCaptureRequired extends Error {}
class LocalAdoptionRequired extends Error {
  constructor(readonly adoption: LocalAdoption) {
    super("复制规划需要先核验本机原行接管");
  }
}
class PublicationConflict extends Error {}
interface PreparedData {
  readonly upgradeSettled?: boolean;
  readonly upgradeRowsVerified?: boolean;
  readonly upgradeRows?: ReadonlyMap<string, RowReference>;
  readonly unchangedAdmissions?: ReturnType<CodecRowAdmissions["snapshot"]>;
  readonly stamp: string;
  readonly revision: bigint;
  readonly plan: MergePlan;
  readonly bindings: readonly IdentityBinding[];
  readonly changeset: Buffer;
  readonly streamed?: ReplicaStreamedInstall;
  readonly rowsChanged: boolean;
  readonly outcomesChanged: boolean;
  readonly acknowledgements?: readonly string[];
  readonly ledger?: "extend" | "replace";
  readonly scope: ReadonlySet<string>;
  readonly ancestors?: ReadonlySet<string>;
  readonly window?: ReplicaEventWindow;
  readonly windowed: boolean;
  readonly independentWindow?: boolean;
  readonly reordered?: boolean;
  readonly adoption?: LocalAdoption;
}
function hasPhysicalChanges(plan: Pick<PreparedData, "changeset" | "streamed">) {
  return !!plan.streamed || plan.changeset.length > 0;
}
/** 仅在受信任的宿主规划线程与所属连接之间传递，不能用作外部导入格式。 */
export interface ReplicaBackgroundPlan {
  readonly mode: "full" | "append" | "window";
  readonly privateCandidates?: PrivateCandidates;
  readonly recovery?: readonly string[];
  readonly profile: string;
  readonly configuration: ReplicaConfiguration;
  readonly prepared: Omit<PreparedData, "stamp" | "window">;
  readonly window?: WindowSnapshot;
  readonly projectionsCurrent: boolean;
  readonly admissions: ReturnType<CodecRowAdmissions["snapshot"]>;
  readonly verifiedAdmissions?: { reads: ReturnType<CodecRowAdmissions["coverage"]> };
  readonly events: number;
}
interface PrivateCandidates {
  tables: ReadonlySet<string>;
  rows: Map<string, ReplicaRowAddress>;
  remaining: number;
}
function includePrivateRow(candidates: PrivateCandidates, address: ReplicaRowAddress) {
  const id = localKey(address.table, address.key);
  if (candidates.rows.has(id)) return true;
  candidates.remaining -= 128 + 4 * id.length;
  if (candidates.remaining < 0) return false;
  candidates.rows.set(id, address);
  return true;
}
type WindowSnapshot = ReturnType<ReplicaEventWindow["snapshot"]>;
export interface ReplicaPlanningInput {
  readonly localFirst?: boolean;
  readonly ledgerGeneration?: number;
  readonly revision: bigint;
  readonly replayRequired: boolean;
  readonly window?: WindowSnapshot;
  readonly warm?: boolean;
}
/** 只读线程尚未消费任何变化，原队列可完整保留到下一次请求。 */
export class ReplicaPlanningInputStale extends Error {
  constructor() {
    super("REPLICA_PLAN_STALE");
  }
}
/** 只交接同一修订的重判资格，不能把只读线程的候选或前值带到安装连接。 */
export type ReplicaIsolatedReplay =
  | { readonly appendRevision: bigint; readonly windowRevision?: never }
  | { readonly windowRevision: bigint; readonly appendRevision?: never };
export interface ReplicaIncrementalPlan {
  readonly prepared: ReplicaBackgroundPlan["prepared"];
  readonly window?: WindowSnapshot;
  readonly events: number;
}
export type ReplicaBatchPlan =
  | ReplicaBatchEvent
  | { readonly revision: bigint; readonly delta: null };
export interface ReplicaLocalCommit {
  notice: ReplicaCommitted;
  settled: boolean;
  admissionReads?: unknown[][];
}
export interface ReplicaWriteSnapshot {
  configuration: ReplicaConfiguration;
  profileHash: string;
  admissionReads?: unknown[][];
  policies: Readonly<Record<string, TablePolicy>>;
  previousProfiles: readonly ReplicationProfile[];
  revision: bigint;
}
interface ReplicaBatchEvent extends CapturedPublication {
  readonly revision: bigint;
  readonly delta: Uint8Array;
  readonly retainedBindings?: readonly IdentityBinding[];
  readonly count: number;
  readonly tables: readonly string[];
}
export interface ReplicaIncrementalPlanner {
  queue?(
    source: ReplicaStore,
    mirror: object,
    revision: bigint,
    batches: readonly CapturedSourceHeader[]
  ): Promise<ReplicaQueuedPlan | undefined>;
  horizon?(
    source: ReplicaStore,
    mirror: object,
    input: Parameters<ReplicaStore["planPeerHorizon"]>[0]
  ): Promise<ReturnType<ReplicaStore["planPeerHorizon"]>>;
  publication?(
    source: ReplicaStore,
    mirror: object,
    input: { revision: bigint; publication: { after: string; limit: number } }
  ): Promise<PublicationPlan>;
  batch?(
    source: ReplicaStore,
    mirror: object,
    revision: bigint,
    bytes: Uint8Array
  ): Promise<ReplicaBatchPlan | undefined>;

  plan(
    source: ReplicaStore,
    mirror: object,
    input: ReplicaPlanningInput
  ): Promise<ReplicaIncrementalPlan | ReplicaIsolatedReplay | undefined>;
  advance(mirror: object, bytes: Uint8Array, projections: readonly CapturedRow[]): void;
  reset(): void;
}
function bindReplicaCodecs(profile: ReplicationProfile, codecs: ReplicaCodecs): ReplicaCodecs {
  return Object.fromEntries(
    Object.entries(codecs).map(([name, codec]) => [
      name,
      codec.forProfile?.(profile, codecs) ?? codec,
    ])
  );
}

class BackgroundReplayRequired extends Error {}
type ReceiveStatus = Awaited<ReturnType<ReplicaEndpoint["receive"]>>;
const sameBytes = (left: Uint8Array, right: Uint8Array) =>
  Buffer.from(left).equals(Buffer.from(right));
const increment = (value: bigint) => {
  if (value >= MAX_COUNTER) throw new Error("复制逻辑时钟耗尽");
  return value + 1n;
};
const defaultLimits: ReplicaDecodeLimits = {
  maxBytes: 16 * 1024 * 1024,
  maxMutations: 100000,
  maxDependencies: 100000,
};
interface PeerHorizon {
  stamp: string;
  revision: bigint;
  profile: string;
  value: ReturnType<typeof readReplicaAppliedHorizon>;
  appendedActors?: Set<string>;
  checked?: ReturnType<typeof readReplicaAppliedHorizon>;
  appendedCount?: number;
}
export class ReplicaStore {
  static readonly captureProjectionBudget = 256 * 1024;
  readonly receiveBatch?: ReplicaEndpoint["receiveBatch"];
  readonly #onReconcileNeeded: ReplicaStoreOptions["onReconcileNeeded"];
  readonly #incrementalPlanner?: ReplicaIncrementalPlanner;
  readonly #backgroundPlan: ReplicaStoreOptions["backgroundPlan"];
  readonly #backgroundVerification: ReplicaStoreOptions["backgroundVerification"];
  // 命中回执时，主连接只持有代次。只读规划线程自行构造镜像。
  #verifiedGeneration?: object;
  private get planningBase() {
    return this.#factMirror ?? this.#verifiedGeneration;
  }
  readonly #planMaintenanceRecovery: ReplicaStoreOptions["planMaintenanceRecovery"];
  readonly #maintenanceAdmission: ReplicaStoreOptions["admitMaintenancePublication"];
  readonly #validateIncoming: ReplicaStoreOptions["validateIncoming"];
  readonly #prepareApply: ReplicaStoreOptions["prepareApply"];
  readonly #deferApply: ReplicaStoreOptions["deferApply"];
  #preparingApply = false;
  #applyingMaintenance: ReplicaEvent | undefined;
  #deferredEffects: ReplicaCommitted[] | undefined;
  readonly protocolEpoch: number;
  readonly compatibleReadEpochs: readonly number[];
  readonly #unknownState: ReplicaUnknownState | undefined;
  readonly #referenceIndex: ReplicaReferenceIndex | undefined;
  #peers: ReplicaPeers | undefined;
  #configuration: ReplicaConfiguration;
  get configuration(): ReplicaConfiguration {
    return this.#configuration;
  }
  readonly #getDeviceName?: () => string;
  #peerHorizon?: PeerHorizon;
  readonly diagnostics: ReplicaDiagnostics;
  readonly #diagnosticRole: "source" | "candidate";
  diagnosticSummary() {
    return { ...this.diagnostics.snapshot(), state: readReplicaDiagnosticState(this.driver.db) };
  }
  setDiagnosticRound(round: string) {
    this.diagnostics.setRound(round);
  }
  readonly #admissions: CodecRowAdmissions;
  readonly #readAdmission: import("./codec-admissions").ReplicaAdmissionRead | undefined;
  readonly #localScope: ReplicaLocalScope;
  readonly #constraintChanged: (row: CapturedRow) => boolean;
  readonly #constraintScope: ReturnType<typeof createReplicaConstraintScope>;
  readonly #temporaryFactShadows: Database.Statement;
  readonly #projections: ReplicaProjections;
  readonly #localObservationTables: ReadonlySet<string>;
  #installedCascades?: ReplicaCascades;
  get #cascades() {
    return (this.#installedCascades ??= new ReplicaCascades(this.driver, this.profile));
  }
  get cascadeTables() {
    return this.#cascades.tables;
  }
  get projectionTables() {
    return this.#projections.tables;
  }
  get projectionsPending() {
    return this.#projections.pending;
  }
  readonly #prepared = new WeakMap<PreparedReplicaPlan, PreparedData>();
  readonly #listeners = new Set<(change: ReplicaCommitted) => void>();
  #depth = 0;
  #localCapture?: ReplicaLocalCapture;
  #capturedBase?: CapturedBase;
  #localWrite?: <T>(body: (db: Database.Database) => T) => T;
  prepareTransfer?: () => Promise<void>;
  #closed = false;
  #batchPending?: Promise<unknown>;
  #remotePlan?: { stamp: string; done: Promise<void> };
  #installationTurn?: { done: Promise<void>; release(): void };
  #installing?: Promise<void>;
  #reconciledStamp: string | undefined;
  #ledger?: InputLedger;
  #ledgerGeneration = 0;
  #captureOnly = false;
  #captureAudit?: Promise<void>;
  #admissionAudit?: Promise<void>;
  #capturedRetained = false;
  #checkedProjection?: string;
  #captureProjection?: { origin: PageVerification; projection: PageProjection; batches: number };
  #historyFailure?: { stamp: string; error: Error };
  #failedReplay?: { stamp: string; error: ReplicaApplyError };
  readonly #verificationScope: (() => string) | undefined;
  readonly #verificationScopeKind: ReplicaStoreOptions["verificationScopeKind"];
  readonly #openedScope: string | undefined;
  readonly #openedZone: number | undefined;
  #verifiedImage?: { stamp: string; context: string };
  #projectionScope: string | undefined;
  #verifiedFactsStamp: string | undefined;
  #factMirror: ReplicaDriver | undefined;
  readonly #pageSession?: PageSession;
  readonly #fileCapture?: ReplicaStoreOptions["fileCapture"];
  readonly #pageScope?: string;
  #auditSource?: { token: string; stamp: string; context: string };
  #cleanMetadataStamp?: string;
  #excluded?: ReadonlyMap<string, ReplicaRowAddress>;
  #privateCandidates?: PrivateCandidates;
  #pageLocalTables?: ReadonlySet<string>;
  readonly #lateEventPolicy: LateEventPolicy | undefined;
  readonly #localReplayBaseline: ReplicaStoreOptions["localReplayBaseline"];
  #replayCheckpoint?: ReplayCheckpoint;
  readonly #stageInstall: ReplicaStoreOptions["stageInstall"];
  readonly #stageReplayEvent: ReplicaStoreOptions["stageReplayEvent"];
  readonly #stageReplayFields: ReplicaStoreOptions["stageReplayFields"];
  readonly #replayByRow: ReplicaStoreOptions["replayByRow"];
  readonly #replayDisjoint: ReplicaStoreOptions["replayDisjoint"];
  #eventWindow: ReplicaEventWindow | undefined;
  #publicationReplayRequired = true;
  readonly #publicationQueue: ReplicaPublicationQueue | undefined;
  readonly #publicationConstraints?: ReturnType<typeof publicationConstraints>;
  #captureReferences?: { stamp: string; index: PublicationReferences };
  readonly #publicationPolicy: ReplicaPublicationPolicy | undefined;
  readonly #chunkedBlobs: ChunkedBlobVerifier;
  #replay = {
    mode: "full" as "full" | "append" | "window",
    events: 0,
    fallbacks: 0,
    windowCommits: 0,
  };
  get replayDiagnostics() {
    return {
      ...this.#replay,
      retainedTransactions: this.#eventWindow?.retainedTransactions ?? 0,
      estimatedBytes: this.#eventWindow?.estimatedBytes ?? 0,
    };
  }
  private readonly rowStorage: ReplicaRows;
  readonly #rootPolicies: Readonly<Record<string, TablePolicy>>;
  readonly #localRoots: ReplicaRootContributor | undefined;
  readonly previousProfiles: readonly ReplicationProfile[];
  readonly #schemaHistory: ReplicaStoreOptions["schemaHistory"];
  readonly #history: ReplicaProfileHistory;
  #materializedProfile: string;
  #deferredUpgrade = false;
  #upgradeSession?: UpgradeSession;
  #upgradeAudit?: { rows: Map<string, RowReference>; remaining: number };
  #openingProgress?: ReplicaStoreOptions["onBootstrapProgress"];
  #upgradeProgress?: ReplicaStoreOptions["onUpgradeProgress"];
  #baselineIdentity:
    | {
        profile: string;
        id: string;
      }
    | undefined;
  #rejected = { after: 0n, exhausted: false };
  private constructor(
    readonly driver: ReplicaDriver,
    readonly profile: ReplicationProfile,
    configuration: ReplicaConfiguration,
    readonly limits: ReplicaDecodeLimits,
    readonly codecs: ReplicaCodecs,
    options: ReplicaStoreOptions,
    policies: Readonly<Record<string, TablePolicy>>,
    historicalCodecs: ReplicaCodecs,
    localWriter = false
  ) {
    this.#configuration = structuredClone(configuration);
    if (options.batchReceive)
      this.receiveBatch = async (frames, epoch) => {
        if (
          !frames.length ||
          frames.length > intakeLimit ||
          frames.reduce((bytes, frame) => bytes + frame.byteLength, 0) > intakeBytes
        )
          throw new Error("REPLICA_CAPACITY: 收件批次超过预算");
        return this.receiveFrames(frames, epoch);
      };
    if (driver.pages && options.pageSession) {
      this.#pageSession = options.pageSession;
      this.#pageScope = options.pageSession.scope();
    } else if (!driver.pages && !driver.db.memory) {
      this.#fileCapture = options.fileCapture;
    }
    this.#backgroundPlan = options.backgroundPlan;
    this.#backgroundVerification = options.diagnosticRole
      ? undefined
      : options.backgroundVerification;
    if (
      this.#backgroundVerification &&
      (!options.incrementalPlanner || !options.backgroundPlan || !options.onReconcileNeeded)
    )
      throw new Error("REPLICA_PLAN_INVALID: 后台核验需要完整的规划与唤醒端口");
    this.#incrementalPlanner = options.incrementalPlanner;
    this.#onReconcileNeeded = options.onReconcileNeeded;
    this.#planMaintenanceRecovery = options.planMaintenanceRecovery;
    this.#maintenanceAdmission = options.admitMaintenancePublication;
    this.#validateIncoming = options.validateIncoming;
    this.#prepareApply = options.prepareApply;
    this.#deferApply = options.deferApply;
    this.#rootPolicies = structuredClone(policies);
    this.#localRoots = options.localRoots;
    this.diagnostics = options.diagnostics ?? new ReplicaDiagnostics(configuration);
    this.#stageInstall = options.stageInstall;
    this.#localReplayBaseline = options.localReplayBaseline;
    this.#stageReplayEvent = options.stageReplayEvent;
    this.#stageReplayFields = options.stageReplayFields;
    this.#diagnosticRole = options.diagnosticRole ?? "source";
    this.#verificationScope = options.verificationScope;
    this.#verificationScopeKind = options.verificationScopeKind;
    if (
      (driver.verifiedImage || options.backgroundPlan) &&
      !options.diagnosticRole &&
      options.verificationScope
    ) {
      this.#openedScope = options.verificationScope();
      this.#openedZone = new Date().getTimezoneOffset();
    }
    bindReplicaDiagnostics(driver.db, this.diagnostics, this.#diagnosticRole);
    this.previousProfiles = options.previousProfiles ?? [];
    this.#schemaHistory = options.schemaHistory;
    this.#history = new ReplicaProfileHistory(
      driver,
      profile,
      this.previousProfiles,
      historicalCodecs
    );
    this.protocolEpoch = options.protocolEpoch ?? 1;
    this.compatibleReadEpochs = replicaReadProtocolEpochs(
      this.protocolEpoch,
      options.compatibleReadEpochs
    ).filter(epoch => epoch !== this.protocolEpoch);
    this.#getDeviceName = options.getDeviceName;
    this.#peers = new ReplicaPeers(driver, this.configuration);
    this.#referenceIndex = new ReplicaReferenceIndex(driver.db, profile, codecs);
    this.#unknownState = new ReplicaUnknownState(
      driver.db,
      profile,
      this.#history,
      this.protocolEpoch,
      this.compatibleReadEpochs
    );
    this.#materializedProfile = this.stateOrNull()?.profile_hash ?? profile.hash;
    this.#localScope = options.localScope ?? {};
    this.#constraintChanged = createConstraintChangeCheck(profile);
    this.#constraintScope = createReplicaConstraintScope(profile);
    this.#temporaryFactShadows = driver.db.prepare(
      `SELECT 1 FROM temp.sqlite_schema WHERE type IN ('table','view') AND name COLLATE NOCASE IN (${profile.tables.map(() => "?").join(",")}) LIMIT 1`
    );
    this.#readAdmission = options.readAdmission && (input => options.readAdmission!(this, input));
    this.#admissions = new CodecRowAdmissions(
      driver.db,
      profile,
      codecs,
      {
        ...this.#localScope,
      },
      this.#readAdmission
    );
    this.rowStorage = new ReplicaRows(
      driver.db,
      profile,
      (input, kind) => {
        const baseline = this.originalCheckpointIdentity();
        // 升级前的缓存只供SQL核对；新增字段的最终版本由完整事件重放生成。
        const rows = this.#history.rows(
          input,
          kind === "baseline" ? baseline.profile : this.#materializedProfile,
          baseline.id
        );
        if (kind === "current" && this.#upgradeAudit) this.trackUpgradeRows(input, rows);
        return rows;
      },
      () => this.originalCheckpointIdentity().id,
      this.#referenceIndex
    );
    replicaSqlEncoding(driver.db);
    const physicalProfiles = new Map<string, ReplicaPhysicalRows>();
    const physical = (hash: string) => {
      let rows = physicalProfiles.get(hash);
      if (!rows) {
        const profile = this.#history.storedProfile(hash);
        const bound = Object.fromEntries(
          Object.entries(historicalCodecs).map(([name, codec]) => [
            name,
            codec.forProfile?.(profile, historicalCodecs) ?? codec,
          ])
        );
        rows = new ReplicaPhysicalRows(driver.db, profile, bound, policies, this.rowStorage);
        physicalProfiles.set(hash, rows);
      }
      return rows;
    };
    bindReplicaRowWitnesses(
      driver.db,
      new ReplicaRowWitnesses(
        driver.db,
        Object.keys(policies).filter(
          name => policies[name]?.rowSnapshot === "immutable-physical@1"
        ),
        kind => {
          const hash =
            kind === "baseline"
              ? this.originalCheckpointIdentity().profile
              : this.#materializedProfile;
          return { hash, rows: physical(hash) };
        },
        physical,
        ref => this.rowStorage.retainFullSnapshot(ref)
      )
    );
    this.#projections = new ReplicaProjections(
      driver,
      profile,
      policies,
      options.projector,
      codecs,
      this.#localScope,
      !!this.#pageSession ||
        (options.initialization === "resume" &&
          (!!this.#backgroundVerification ||
            (driver.db.readonly && this.#diagnosticRole === "candidate")))
    );
    const protectedTables = new Set<string>([
      ...profile.tables.map(table => table.name),
      ...this.#projections.tables,
      ...REPLICA_METADATA,
    ]);
    this.#localObservationTables = new Set(
      Object.entries(policies).flatMap(([table, policy]) =>
        policy.scope === "local" && !protectedTables.has(table) ? [table] : []
      )
    );
    // 本机批次只捕获变更，不安装远端删除，无需为每次短事务枚举全库外键。
    if (!localWriter) this.#installedCascades = new ReplicaCascades(driver, profile);
    this.#chunkedBlobs = new ChunkedBlobVerifier(driver.db, profile);
    const publicationPolicy = combineChunkedPublicationPolicy(
      chunkedBlobPublicationPolicy(driver.db, this.#chunkedBlobs),
      options.publicationPolicy?.(driver.db, profile, codecs)
    );
    this.#publicationPolicy = publicationPolicy;
    if (publicationPolicy)
      this.#publicationConstraints = publicationConstraints(driver.db, profile, bytes =>
        this.replayEvent(bytes, true)
      );
    this.#publicationQueue =
      publicationPolicy &&
      new ReplicaPublicationQueue(
        driver.db,
        publicationPolicy,
        (group, freshEvent) => this.recordPublication(group, { freshEvent }),
        this.diagnostics
      );
    this.#lateEventPolicy = options.lateEventPolicy;
    this.#replayByRow = options.replayByRow;
    this.#replayDisjoint = options.replayDisjoint;
    this.#eventWindow =
      options.eventWindow === false ? undefined : new ReplicaEventWindow(options.eventWindow);
  }
  private originalCheckpointIdentity() {
    if (!this.#baselineIdentity) {
      const bytes = this.state().checkpoint;
      const profile = this.#history.frameProfile(bytes);
      const checkpoint = decodeReplicaCheckpoint(bytes, profile);
      this.#baselineIdentity = { profile: profile.hash, id: checkpoint.id };
    }
    return this.#baselineIdentity;
  }
  static async open(
    driver: ReplicaDriver,
    configuration: ReplicaConfiguration,
    policies: Readonly<Record<string, TablePolicy>> = {},
    checkpoint?: ReplicaCheckpoint | ReplicaCheckpointSource,
    limits = defaultLimits,
    codecs: ReplicaCodecs = {},
    options: ReplicaStoreOptions = {}
  ): Promise<ReplicaStore> {
    if (
      !configuration.source ||
      !configuration.epoch ||
      !configuration.actor ||
      configuration.actor.includes("#")
    )
      throw new Error("复制会话标识无效");
    if (
      options.initialization === "resume" &&
      (!driver.db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='replica_state'")
        .get() ||
        !driver.db.prepare("SELECT 1 FROM replica_state WHERE id='main'").get())
    )
      throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 原复制基线缺失，禁止隐式新建");
    const reader =
      driver.db.readonly &&
      options.diagnosticRole === "candidate" &&
      options.initialization === "resume";
    if (!reader) {
      initializeReplicaMetadata(driver.db);
      if (options.metadataStorage === 2) packReplicaMetadata(driver.db);
    }
    if (
      driver.db
        .prepare("SELECT active FROM replica_install_context WHERE id='main'")
        .pluck()
        .get() !== 0n
    )
      throw new Error("复制安装作用域尚未结束，原资料保留");
    const declaredPolicies = { ...policies, ...replicaMetadataPolicies };
    const profile = await databaseProfile(
      driver.db,
      declaredPolicies,
      driver.pages ? options.pageSession : undefined
    );
    const declaredCodecs = codecs;
    codecs = bindReplicaCodecs(profile, declaredCodecs);
    for (const table of profile.tables)
      for (const field of table.fields)
        if (
          field.codec &&
          (!codecs[field.codec] || (field.codecReferences && !codecs[field.codec]?.references))
        )
          throw new Error(`复制合并类型未装配: ${field.codec}`);
    if (options.resolvePreviousProfiles) {
      if (options.previousProfiles)
        throw new Error("REPLICA_PROFILE_PATH_INVALID: 规则路径不能同时静态提供和动态恢复");
      options = {
        ...options,
        previousProfiles: await options.resolvePreviousProfiles(
          driver.db,
          profile,
          checkpoint && "pages" in checkpoint ? checkpoint : undefined
        ),
      };
    }
    const initialCheckpointId = checkpoint
      ? "header" in checkpoint
        ? checkpoint.header.id
        : checkpoint.id
      : randomUUID();
    const initializeReferenceStorage = () => {
      if (!driver.db.prepare("SELECT 1 FROM replica_reference_basis WHERE id='main'").get()) {
        if (driver.db.prepare("SELECT 1 FROM replica_identity LIMIT 1").get())
          throw new Error("REPLICA_STORAGE_DAMAGED: 复制身份基准缺失");
        driver.db
          .transaction(() => {
            writeReplicaReferenceBasis(driver.db, {
              sharedBirth: initialCheckpointId,
              tables: profile.tables.map(table => table.name).sort(),
            });
            completeReplicaReferenceStorage(driver.db);
          })
          .immediate();
      }
    };
    if (checkpoint || driver.db.prepare("SELECT 1 FROM replica_state WHERE id='main'").get())
      initializeReferenceStorage();
    const store = new ReplicaStore(
      driver,
      profile,
      configuration,
      limits,
      codecs,
      options,
      declaredPolicies,
      declaredCodecs
    );
    const existing = store.stateOrNull();
    if (options.initialization === "resume" && !existing)
      throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 原复制基线缺失，禁止隐式新建");
    if (options.initialization === "create" && existing)
      throw new Error("REPLICA_BOOTSTRAP_CONFLICT: 基线已由另一开库建立，请重新核验原登记");
    if (existing) {
      if (
        driver.db.prepare("SELECT 1 FROM replica_publication_pending LIMIT 1").get() &&
        (!store.#publicationPolicy ||
          (!options.publicationPolicy && hasOtherPublicationScopes(driver.db)))
      )
        throw new Error("宿主尚未提供原数据的发布策略，待发送修改已保留");
      if (
        existing.source_id !== configuration.source ||
        existing.epoch !== configuration.epoch ||
        !store.#history.accepts(existing.profile_hash) ||
        existing.actor_id !== configuration.actor
      )
        throw new Error("复制身份或结构不匹配，必须先完成显式迁移或分支初始化");
      const archived = store.archiveStart() !== undefined;
      const format = archived ? ARCHIVE_ROW_STORAGE_FORMAT : ROW_STORAGE_FORMAT;
      if (
        archived &&
        !reader &&
        !driver.db.readonly &&
        sameBytes(existing.materialized, ROW_STORAGE_FORMAT)
      ) {
        const updated = driver.db
          .prepare(
            "UPDATE replica_state SET materialized=? WHERE id='main' AND checkpoint=? AND revision=? AND materialized=?"
          )
          .run(format, existing.checkpoint, existing.revision, ROW_STORAGE_FORMAT);
        if (updated.changes !== 1) throw new Error("REPLICA_PLAN_STALE");
        existing.materialized = format;
      }
      if (options.deferUpgradeFrom !== undefined) {
        if (
          reader ||
          !options.backgroundPlan ||
          options.initialization !== "resume" ||
          existing.profile_hash !== options.deferUpgradeFrom ||
          !sameBytes(existing.materialized, format)
        )
          throw new Error("REPLICA_PROFILE_CHANGED");
        store.#deferredUpgrade = true;
        return store;
      }
      if (existing.profile_hash !== profile.hash) {
        if (reader) throw new Error("REPLICA_PROFILE_CHANGED");
        if (!sameBytes(existing.materialized, format))
          throw new Error(
            "REPLICA_PROFILE_MIGRATION_REQUIRED: 先沿原profile完成旧行存储接管，原材料保留"
          );
        try {
          store.#upgradeProgress = options.onUpgradeProgress;
          if (options.upgradeOnly) {
            store.#replayCheckpoint = options.replayCheckpoint;
            await store.commitUpgrade(
              options.upgradeSession,
              options.yieldUpgrade,
              true,
              options.upgradeCheckpoint,
              options.onUpgradeVerified,
              options.upgradeOnly === "metadata"
            );
            // 交接证明只供原连接首次开库使用，升级连接不能代替普通接收。
            store.#reconciledStamp = undefined;
          } else store.reconcile();
          store.diagnostics.emit("lifecycle", "upgrade", {
            eventHash: profile.hash,
            role: store.#diagnosticRole,
          });
        } catch (error) {
          store.close({ keepDatabase: true });
          throw error;
        } finally {
          store.#replayCheckpoint = undefined;
          store.#upgradeSession = undefined;
          store.#upgradeAudit = undefined;
          store.#upgradeProgress = undefined;
        }
        return store;
      }
      if (!sameBytes(existing.materialized, format))
        throw new Error("REPLICA_STORAGE_DAMAGED: 不支持开发期同步行格式，原资料保留");
      return store;
    }
    if (options.preparedBaseline) {
      const { result, mirror, install, scope, zone } = options.preparedBaseline;
      if (
        checkpoint ||
        options.initialization !== "create" ||
        result.events ||
        result.prepared.rowsChanged ||
        result.prepared.outcomesChanged
      )
        throw new Error("REPLICA_PLAN_INVALID: 首次基线不能包含待回放的变更");
      install(() => {
        if (!driver.db.inTransaction) throw new Error("REPLICA_PLAN_INVALID");
        const state = store.state();
        if (
          state.source_id !== configuration.source ||
          state.actor_id !== configuration.actor ||
          state.epoch !== configuration.epoch ||
          state.profile_hash !== profile.hash
        )
          throw new Error("REPLICA_PROFILE_CHANGED");
        store.adoptBackgroundPlan(result, mirror, driver.stamp(), scope, zone);
      });
      return store;
    }
    if (checkpoint && "pages" in checkpoint) {
      await store.importCheckpoint(
        checkpoint,
        options.beforeCheckpointInstall,
        options.checkBootstrap
      );
      return store;
    }
    if (checkpoint) {
      await options.beforeCheckpointInstall?.();
      const bytes = encodeReplicaCheckpoint(checkpoint);
      const original = decodeReplicaCheckpoint(bytes, store.#history.frameProfile(bytes));
      const seed = store.#history.checkpoint(bytes);
      store.#baselineIdentity = { profile: original.profile, id: original.id };
      if (seed.source !== configuration.source || seed.epoch !== configuration.epoch)
        throw new Error("检查点不属于当前资料库");
      for (const table of profile.tables)
        if (
          (driver.db
            .prepare(`SELECT COUNT(*) FROM ${quoteIdentifier(table.name)}`)
            .pluck()
            .get() as bigint) !== 0n
        )
          throw new Error("加入复制资料库要求空目标，不能按名称合并独立资料库");
      const physical = new PhysicalRows(profile, seed.rows, [], driver.db, codecs);
      const desired = buildDesiredDatabase(driver, profile, seed.rows, physical);
      let delta: Buffer;
      try {
        delta = desired.diff(
          standaloneImage(driver.db.serialize()),
          profile.tables.map(table => table.name)
        );
      } finally {
        desired.close();
      }
      driver.db.transaction(() => {
        driver.apply(delta);
        persistBindings(driver.db, physical.bindings, profile);
        store.insertState(original, seed.rows);
      })();
    } else {
      if (
        driver.db
          .prepare(
            "SELECT 1 FROM replica_inbox WHERE encoding_id GLOB 'bootstrap:*' AND status='received' LIMIT 1"
          )
          .get()
      )
        throw new Error("资料库初始化尚未完成，请继续接收原检查点");
      driver.db.transaction(() => {
        initializeReferenceStorage();
        const local = new LocalRows(driver.db, profile, codecs, undefined, {
          ...options.localScope,
          bootstrap: true,
        });
        store.#publicationPolicy?.assertBaselineReady?.(local);
        store.#chunkedBlobs.validate();
        const id = initialCheckpointId;
        const checkpoint: ReplicaCheckpoint = {
          protocol: 1,
          source: configuration.source,
          epoch: configuration.epoch,
          profile: profile.hash,
          id,
          rows: [],
        };
        store.#baselineIdentity = { profile: profile.hash, id };
        // 后续范围／准入读取须在同一事务内识别已分批写入的压缩行。
        store.insertState(checkpoint, checkpoint.rows, local);
        seedBootstrapSource(
          driver,
          profile,
          id,
          codecs,
          local,
          rows => store.rowStorage.seed(rows),
          options.onBootstrapProgress
        );
      })();
    }
    return store;
  }
  private async importCheckpoint(
    source: ReplicaCheckpointSource,
    beforeInstall?: () => Promise<void>,
    check?: () => void
  ): Promise<void> {
    if (!Number.isSafeInteger(source.rowCount) || source.rowCount < 0 || source.header.rows.length)
      throw new Error("分页检查点的行数或头部无效");
    const bytes = encodeReplicaCheckpoint(source.header);
    const originalProfile = this.#history.frameProfile(bytes);
    const header = decodeReplicaCheckpoint(bytes, originalProfile);
    this.#baselineIdentity = { profile: header.profile, id: header.id };
    if (header.source !== this.configuration.source || header.epoch !== this.configuration.epoch)
      throw new Error("检查点不属于当前资料库");
    for (const table of this.profile.tables)
      if (this.driver.db.prepare(`SELECT 1 FROM ${quoteIdentifier(table.name)} LIMIT 1`).get())
        throw new Error("加入复制资料库要求空目标，不能覆盖现有资料");
    const key = `bootstrap:${header.id}`,
      payload = Buffer.from(canonicalJson({ header, rowCount: source.rowCount }));
    type Receipt = {
      encoding_id: string;
      payload: Buffer;
      detail: string | null;
    };
    const readReceipt = () =>
      this.driver.db
        .prepare(
          "SELECT encoding_id,payload,detail FROM replica_inbox WHERE encoding_id GLOB 'bootstrap:*' AND status='received'"
        )
        .get() as Receipt | undefined;
    const progress = (detail: string | null) => {
      const value: unknown = JSON.parse(detail ?? "null");
      const received: unknown =
        value && typeof value === "object" ? Reflect.get(value, "received") : undefined;
      if (typeof received !== "number" || !Number.isSafeInteger(received) || received < 0)
        throw new Error("检查点接纳进度损坏");
      return received;
    };
    const fresh = this.driver.db
      .transaction(() => {
        check?.();
        const pending = readReceipt();
        if (pending && (pending.encoding_id !== key || !pending.payload.equals(payload)))
          throw new Error("正在接收不同的检查点，保留已接纳数据");
        if (!pending && this.rowStorage.baselineCount())
          throw new Error("发现无接纳回执的基线行，保留数据");
        this.driver.db
          .prepare(
            "INSERT OR IGNORE INTO replica_inbox(encoding_id,payload,status,detail) VALUES(?,?,'received',?)"
          )
          .run(key, payload, canonicalJson({ kind: "bootstrap", received: 0 }));
        return !pending;
      })
      .immediate();
    let seen = 0;
    const pages = source.pages;
    for await (const input of pages) {
      if (!input.length || input.length > 1000) throw new Error("检查点分页行数无效");
      const rows = readLogicalRows(input, originalProfile);
      seen += rows.length;
      if (seen > source.rowCount) throw new Error("检查点行数超出声明");
      this.driver.db
        .transaction(() => {
          check?.();
          const receipt = readReceipt();
          if (!receipt || receipt.encoding_id !== key) throw new Error("检查点接纳回执丢失");
          const received = progress(receipt.detail) + this.rowStorage.stage(rows);
          if (header.profile !== this.profile.hash)
            this.rowStorage.save(this.#history.rows(rows, header.profile, header.id));
          if (received > source.rowCount) throw new Error("检查点接纳行数超出声明");
          this.driver.db
            .prepare("UPDATE replica_inbox SET detail=? WHERE encoding_id=?")
            .run(canonicalJson({ kind: "bootstrap", received }), key);
        })
        .immediate();
    }
    await beforeInstall?.();
    const receipt = readReceipt();
    if (seen !== source.rowCount || !receipt || progress(receipt.detail) !== source.rowCount)
      throw new Error("检查点分页尚未完整，已接纳数据可继续使用");
    const lookup = {
      row: (ref: LogicalRow["ref"]) => this.rowStorage.current(ref),
      binding: (ref: LogicalRow["ref"]) => this.rowStorage.byReference(ref),
    };
    const allocated = new Set(
      this.profile.tables.filter(table => table.identity !== "natural").map(table => table.name)
    );
    const reservations = new Map<string, bigint>();
    const published = fresh && takeDownloadedCheckpointReceipt({ header, pages, rowCount: seen });
    this.driver.db
      .transaction(() => {
        check?.();
        this.driver.db.pragma("defer_foreign_keys=ON");
        for (const page of this.rowStorage.allocationPages(allocated)) {
          check?.();
          const physical = new PhysicalRows(
            this.profile,
            page,
            [],
            this.driver.db,
            this.codecs,
            lookup,
            reservations
          );
          persistBindings(this.driver.db, physical.bindings, this.profile);
        }
        const statements = new Map<string, Database.Statement>();
        for (const page of this.rowStorage.baselinePages()) {
          check?.();
          const physical = new PhysicalRows(
            this.profile,
            page,
            [],
            this.driver.db,
            this.codecs,
            lookup,
            reservations
          );
          persistBindings(this.driver.db, physical.bindings, this.profile);
          const insertions = page
            .filter(row => !row.deleted)
            .map(row => ({
              table: replicationTable(this.profile, row.ref.table),
              values: physical.values(row),
            }));
          const expected: CapturedRow[] = insertions.map(({ table, values }) => ({
            table: table.name,
            operation: "insert",
            indirect: false,
            primaryKey: table.columns.map(column => column.primaryKey > 0),
            oldValues: table.columns.map(() => undefined),
            newValues: values,
          }));
          this.driver.runVerified(
            expected,
            this.profile.tables.map(table => table.name),
            () =>
              withReplicaInstallScope(
                this.driver.db,
                () => {
                  for (const { table, values } of insertions) {
                    let statement = statements.get(table.name);
                    if (!statement) {
                      statement = this.driver.db.prepare(
                        `INSERT INTO ${quoteIdentifier(table.name)}(${table.columns.map(column => quoteIdentifier(column.name)).join(",")}) VALUES(${table.columns.map(() => "?").join(",")})`
                      );
                      statements.set(table.name, statement);
                    }
                    statement.run(
                      ...values.map(value => (isReplicaBytes(value) ? Buffer.from(value) : value))
                    );
                  }
                },
                { required: true }
              )
          );
        }
        const autonomous = this.profile.tables.filter(
          table => table.identity !== "natural" && /\bAUTOINCREMENT\b/i.test(table.sql)
        );
        if (autonomous.length) {
          const update = this.driver.db.prepare(
            "UPDATE sqlite_sequence SET seq=? WHERE name=? AND seq<?"
          );
          const insert = this.driver.db.prepare(
            "INSERT INTO sqlite_sequence(name,seq) SELECT ?,? WHERE NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name=?)"
          );
          for (const table of autonomous) {
            const high = reservations.get(table.allocator) ?? 0n;
            update.run(high, table.name, high);
            insert.run(table.name, high, table.name);
          }
        }
        const foreignKeys = this.driver.db.pragma("foreign_key_check") as Record<string, unknown>[];
        if (foreignKeys.length) throw new Error("检查点安装未通过外键核验");
        this.#chunkedBlobs.validate();
        this.insertState(
          published ? { ...header, publicationReceipt: published } : header,
          header.rows
        );
        this.driver.db.prepare("DELETE FROM replica_inbox WHERE encoding_id=?").run(key);
        check?.();
      })
      .immediate();
  }
  private stateOrNull(): LocalState | undefined {
    return this.driver.db.prepare("SELECT * FROM replica_state WHERE id='main'").get() as
      | LocalState
      | undefined;
  }
  private state(): LocalState {
    const state = this.stateOrNull();
    if (!state) throw new Error("复制状态丢失");
    return state;
  }
  private insertState(
    checkpoint: ReplicaCheckpoint & { publicationReceipt?: ReplicaCheckpointPublicationReceipt },
    rows: readonly LogicalRow[],
    local?: LocalRows
  ): void {
    validateImplicitReferences(this.driver.db, this.profile);
    this.#admissions.prepare(undefined, local);
    this.#baselineIdentity ??= { profile: checkpoint.profile, id: checkpoint.id };
    this.rowStorage.seed(checkpoint.rows);
    if (rows !== checkpoint.rows) this.rowStorage.replace(rows);
    this.driver.db
      .prepare(
        "INSERT INTO replica_state(id,source_id,epoch,profile_hash,actor_id,next_sequence,lamport,revision,checkpoint,materialized) VALUES('main',?,?,?,?,0,0,0,?,?)"
      )
      .run(
        this.configuration.source,
        this.configuration.epoch,
        this.profile.hash,
        this.configuration.actor,
        Buffer.from(encodeReplicaCheckpoint({ ...checkpoint, rows: [] })),
        ROW_STORAGE_FORMAT
      );
    if (!checkpoint.rows.length && replicaRowWitnesses(this.driver.db)?.tables.length)
      compactReplicaImmutableRows(this.driver.db);
  }
  checkpoint(): ReplicaCheckpoint {
    return {
      ...this.#history.checkpoint(this.state().checkpoint),
      rows: this.rowStorage.all("baseline"),
    };
  }
  schemaHistory(): Promise<Uint8Array | undefined> {
    return this.#schemaHistory?.(this.driver.db, this.profile) ?? Promise.resolve(undefined);
  }
  checkpointSource(): ReplicaCheckpointSource {
    const header = this.#history.checkpoint(this.state().checkpoint),
      rows = this.rowStorage;
    return {
      header,
      rowCount: rows.baselineCount(),
      pages: (async function* () {
        yield* rows.baselinePages();
      })(),
    };
  }
  transferReceipt(): ReplicaTransferReceipt | undefined {
    const value = readObject(JSON.parse(decodeUtf8(this.state().checkpoint)));
    return readTransferReceipt(value.transferReceipt);
  }
  confirmTransfer(input: ReplicaTransferReceipt): void {
    const receipt = sealTransferReceipt(input);
    if (!readTransferReceipt(receipt)) throw new Error("REPLICA_TRANSFER_INVALID");
    this.requireCapturedPrefix();
    if (this.#depth || this.driver.db.inTransaction) throw new Error("传输回执需要空闲观察");
    // 与原检查点发布回执同属本机头部，解码对外检查点时不会携带传输状态。
    const before = this.state().checkpoint;
    const value = readObject(JSON.parse(decodeUtf8(before)));
    if (!Array.isArray(value.rows) || value.rows.length) return;
    const bytes = Buffer.from(canonicalJson({ ...value, transferReceipt: receipt }));
    if (Buffer.from(before).equals(bytes)) return;
    this.receiptMutation(() => {
      this.driver.db.prepare("UPDATE replica_state SET checkpoint=? WHERE id='main'").run(bytes);
    });
  }
  checkpointPublicationReceipt(): ReplicaCheckpointPublicationReceipt | undefined {
    const value = readObject(JSON.parse(decodeUtf8(this.state().checkpoint)));
    return readReplicaCheckpointPublicationReceipt(value.publicationReceipt);
  }
  confirmCheckpointPublication(input: ReplicaCheckpointPublicationReceipt): void {
    if (this.#depth || this.driver.db.inTransaction) throw new Error("检查点发布回执需要空闲观察");
    const receipt = readReplicaCheckpointPublicationReceipt(input);
    if (
      !receipt ||
      !replicaCheckpointReceiptMatchesSource(receipt, this.publicationCheckpointSource())
    )
      throw new Error("检查点发布回执不属于当前原基线，原材料保留");
    const before = this.state().checkpoint;
    const value = readObject(JSON.parse(decodeUtf8(before)));
    if (!Array.isArray(value.rows) || value.rows.length) return;
    const previous = value.publicationReceipt;
    if (
      previous !== undefined &&
      (!previous || typeof previous !== "object" || Reflect.get(previous, "version") !== 1)
    )
      return;
    const bytes = Buffer.from(canonicalJson({ ...value, publicationReceipt: receipt }));
    if (Buffer.from(before).equals(bytes)) return;
    this.receiptMutation(() =>
      this.driver.db.transaction(() => {
        this.driver.db.prepare("UPDATE replica_state SET checkpoint=? WHERE id='main'").run(bytes);
      })()
    );
  }
  publicationCheckpointHeader() {
    const bytes = this.state().checkpoint;
    return decodeReplicaCheckpoint(bytes, this.#history.frameProfile(bytes));
  }
  publicationCheckpointSource(): ReplicaCheckpointSource {
    const bytes = this.state().checkpoint;
    const profile = this.#history.frameProfile(bytes);
    const header = decodeReplicaCheckpoint(bytes, profile);
    const rows = new ReplicaRows(this.driver.db, profile);
    return {
      header,
      rowCount: rows.baselineCount(),
      pages: (async function* () {
        yield* rows.baselinePages();
      })(),
    };
  }
  readBaselineRecords(
    records: readonly StoredReplicaRow[],
    origin: {
      profile: string;
      id: string;
    }
  ): LogicalRow[] {
    const original = this.originalCheckpointIdentity();
    if (records.length > 1000 || original.profile !== origin.profile || original.id !== origin.id)
      throw new Error("REPLICA_CHECKPOINT_SOURCE_CHANGED: 原基线读取范围变化");
    const read = () => {
      const restore = replicaRowWitnesses(this.driver.db)?.pageReader(records);
      return readLogicalRows(
        records.map(record =>
          decodeStoredRow(record, () => encodeUtf8(original.id), 0xffffffff, restore)
        ),
        this.#history.storedProfile(original.profile)
      );
    };
    return this.driver.db.inTransaction ? read() : this.driver.db.transaction(read).deferred();
  }
  *logicalRowPages(table?: string): Generator<LogicalRow[]> {
    if (table !== undefined && !this.profile.tables.some(item => item.name === table))
      throw new Error("REPLICA_QUERY_INVALID");
    yield* this.rowStorage.currentPages(500, table);
  }
  *rollupRowPages() {
    yield* this.rowStorage.rollupPages();
  }
  logicalRow(ref: LogicalRow["ref"]): LogicalRow | undefined {
    return this.rowStorage.current(ref);
  }
  readFieldObject(kind: ReplicaFieldKind, hash: string) {
    return replicaFieldStorage(this.driver.db).get(kind, hash);
  }
  writeFieldObject(kind: ReplicaFieldKind, hash: string, bytes: Uint8Array) {
    this.metadataMutation(() => replicaFieldStorage(this.driver.db).put(kind, hash, bytes));
  }
  frameProfile(bytes: Uint8Array): ReplicationProfile {
    if (!isReplicaBytes(bytes) || !bytes.length || bytes.length > this.limits.maxBytes)
      throw new Error("REPLICA_ADMISSION_INVALID: 原帧超出读取预算");
    return this.#history.frameProfile(bytes);
  }
  private logicalFrame(bytes: Uint8Array, sourceProtocolEpoch = this.protocolEpoch) {
    if (
      sourceProtocolEpoch !== this.protocolEpoch &&
      !this.compatibleReadEpochs.includes(sourceProtocolEpoch)
    )
      throw new UnsupportedReplicaProtocol("REPLICA_PROTOCOL_EPOCH_REQUIRED");
    const { frame, size } = containsReplicaFieldMarker(bytes)
      ? readReplicaFields(bytes, replicaFieldStorage(this.driver.db).get)
      : { frame: bytes, size: bytes.length };
    const work = replicaWork(this.driver.db);
    work.decodedEvents++;
    work.decodedEventBytes += size;
    return frame;
  }
  readStoredEvent(bytes: Uint8Array, profile?: ReplicationProfile) {
    if (
      !profile &&
      (!isReplicaBytes(bytes) || !bytes.length || bytes.length > this.limits.maxBytes)
    )
      throw new Error("REPLICA_ADMISSION_INVALID: 原帧超出读取预算");
    const frame = this.logicalFrame(bytes);
    return isReplicaBytes(frame)
      ? decodeReplicaEvent(
          frame,
          profile ?? (value => this.#history.decodedProfile(value)),
          this.limits
        )
      : validateCapturedEvent(
          frame,
          profile ?? this.#history.decodedProfile(readObject(frame)),
          this.limits
        );
  }
  /** 载荷校验使用展开逻辑值；事件身份和发布分叉比较只使用所属轨道实际发送的原件。 */
  readStoredFrame(
    bytes: Uint8Array,
    profile = this.frameProfile(bytes),
    sourceProtocolEpoch = this.protocolEpoch
  ) {
    const frame = this.logicalFrame(bytes, sourceProtocolEpoch);
    const publication = isReplicaBytes(frame)
      ? readReplicaPublicationFrame(frame, profile, this.limits)
      : validateReplicaPublicationFrame(frame, profile, this.limits);
    const event =
      publication?.event ??
      (isReplicaBytes(frame)
        ? decodeReplicaEvent(frame, profile, this.limits)
        : validateCapturedEvent(frame, profile, this.limits));
    const eventBytes = publication
      ? encodeUtf8(canonicalJson(readObject(JSON.parse(decodeUtf8(bytes))).event))
      : bytes;
    return { event, group: publication?.group, eventBytes };
  }
  private replayEvent(bytes: Uint8Array, summaryOnly = false): ReplicaEvent {
    const event = this.#history.convert(this.readStoredEvent(bytes), this.limits);
    if (!summaryOnly) this.#stageReplayFields?.(event);
    return event;
  }
  admitMaintenancePublication(request: unknown): ReplicaAdmittedPublication {
    if (!this.#maintenanceAdmission)
      throw new Error("REPLICA_ADMISSION_UNAVAILABLE: 存储规则未提供维护核准器");
    const frame = this.#maintenanceAdmission(this, request, "publish");
    if (!isReplicaBytes(frame) || !frame.length || frame.length > this.limits.maxBytes)
      throw new Error("REPLICA_ADMISSION_INVALID: 维护核准器未返回有界事实");
    const profile = this.frameProfile(frame),
      { event, eventBytes } = this.readStoredFrame(frame, profile),
      original = this.driver.db
        .prepare(
          "SELECT e.payload FROM replica_events e JOIN replica_outbox o ON o.event_id=e.id WHERE e.id=? AND e.equivocated=0"
        )
        .pluck()
        .get(event.id);
    if (
      !isReplicaBytes(original) ||
      bytesHash(readPacket(this.driver.db, original)) !== bytesHash(eventBytes)
    )
      throw new Error("REPLICA_ADMISSION_INVALID: 核准事实不属于本机保留的发件原件");
    return { frame: Uint8Array.from(frame), profile: structuredClone(profile) };
  }
  get applyingMaintenance(): boolean {
    return this.#applyingMaintenance !== undefined;
  }
  admittedMaintenanceField(row: RowReference, field: string, event: string): boolean {
    const accepted = this.#applyingMaintenance;
    return Boolean(
      accepted?.id === event &&
      accepted.mutations.some(
        mutation =>
          mutation.kind !== "delete" &&
          referenceKey(mutation.row) === referenceKey(row) &&
          mutation.fields[field] !== undefined
      )
    );
  }
  private maintenanceEvent(request: unknown) {
    if (!this.#maintenanceAdmission || this.#applyingMaintenance || this.driver.db.inTransaction)
      throw new Error("REPLICA_ADMISSION_INVALID: 维护接纳缺少所属核准或事务仍在使用");
    const frame = this.#maintenanceAdmission(this, request, "apply");
    return this.readStoredFrame(frame, this.frameProfile(frame)).event;
  }
  async applyMaintenance<T>(
    request: unknown,
    body: (recovery?: readonly string[]) => T,
    validate?: () => Promise<void>
  ): Promise<T> {
    this.assertActive();
    this.requireCapturedPrefix();
    if (!this.#backgroundPlan) {
      await validate?.();
      return this.commitMaintenance(request, () => this.reconcile(), body);
    }
    const frozen = structuredClone(request);
    this.maintenanceEvent(frozen);
    const building = this.ensureReferenceIndex();
    if (building) await building;
    const stamp = this.driver.stamp(),
      scope = this.#verificationScope?.(),
      zone = new Date().getTimezoneOffset();
    const handoff = await this.#backgroundPlan(
      this,
      this.#verifiedFactsStamp === stamp,
      undefined,
      { workerMirror: !!this.#backgroundVerification, maintenance: frozen }
    );
    if ("installed" in handoff) throw new Error("REPLICA_PLAN_INVALID");
    const { result, mirror } = handoff;
    try {
      if (this.#planMaintenanceRecovery && !result.recovery)
        throw new Error("REPLICA_PLAN_INVALID");
      await validate?.();
      if (this.#closed || !this.driver.db.open || this.driver.stamp() !== stamp)
        throw new Error("REPLICA_PLAN_STALE");
      // 在原连接重新核准原件，并在同一事务内安装候选和恢复仍有持有的祖先。
      return this.commitMaintenance(
        frozen,
        () => {
          this.#incrementalPlanner?.reset();
          this.adoptBackgroundPlan(result, mirror, stamp, scope, zone);
        },
        () => body(result.recovery)
      );
    } finally {
      if (mirror && this.#factMirror !== mirror && mirror.db.open) mirror.close();
    }
  }
  private commitMaintenance<T>(request: unknown, install: () => void, body: () => T): T {
    const event = this.maintenanceEvent(request),
      previousEffects = this.#deferredEffects,
      effects: ReplicaCommitted[] = [],
      materializedProfile = this.#materializedProfile;
    this.#applyingMaintenance = event;
    this.#deferredEffects = effects;
    let result: T;
    try {
      result = this.driver.db
        .transaction(() => {
          install();
          const value = body();
          if (
            value &&
            typeof value === "object" &&
            typeof Reflect.get(value, "then") === "function"
          )
            throw new Error("REPLICA_ADMISSION_INVALID: 维护接纳事务不能等待异步工作");
          return value;
        })
        .immediate();
    } catch (error) {
      this.#materializedProfile = materializedProfile;
      this.invalidatePlanning();
      throw error;
    } finally {
      this.#applyingMaintenance = undefined;
      this.#deferredEffects = previousEffects;
    }
    if (previousEffects) previousEffects.push(...effects);
    else for (const change of effects) this.emitCommitted(change);
    return result;
  }
  /** 只从已保留原件点查；摘要不符时不能用当前物理值猜测旧值。 */
  fieldOriginal(input: ReplicaFieldOriginalRequest): ReplicaFieldOriginal | undefined {
    const invalid = (): never => {
      throw new Error("REPLICA_FIELD_ORIGINAL_INVALID: 字段来源或摘要不符，原材料保留");
    };
    if (
      input?.source !== this.configuration.source ||
      input.epoch !== this.configuration.epoch ||
      typeof input.field !== "string" ||
      typeof input.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(input.sha256) ||
      !input.origin ||
      !["baseline", "event"].includes(input.origin.kind)
    )
      invalid();
    const ref = readReference(input.row),
      definition = this.profile.tables
        .find(table => table.name === ref.table)
        ?.fields.find(field => field.id === input.field);
    if (!definition) invalid();
    return this.driver.db.transaction(() => {
      let result: ReplicaFieldOriginal | undefined;
      if (input.origin.kind === "baseline") {
        const original = this.originalCheckpointIdentity();
        if (input.origin.checkpoint !== original.id) invalid();
        const profile = this.#history.frameProfile(this.state().checkpoint);
        if (
          !profile.tables
            .find(table => table.name === ref.table)
            ?.fields.some(field => field.id === input.field)
        )
          return;
        const budget = Math.min(
            0xffffffff,
            Math.max(this.limits.maxBytes * 4, replicaFieldMaxBytes)
          ),
          record = this.rowStorage.baselineRecord(ref, budget);
        if (!record) return;
        const row = readLogicalRows(
          [
            decodeStoredRow(
              record,
              () => encodeUtf8(original.id),
              budget,
              replicaRowWitnesses(this.driver.db)?.restore
            ),
          ],
          profile
        )[0];
        const field = row?.fields[input.field];
        if (field) result = { originalProfile: original.profile, field };
      } else {
        if (typeof input.origin.id !== "string" || !input.origin.id) invalid();
        const header = this.driver.db
          .prepare(
            `SELECT ${packetLengthSql("payload")} AS bytes,equivocated FROM replica_events WHERE id=?`
          )
          .get(input.origin.id) as
          | {
              bytes: number | bigint;
              equivocated: number | bigint;
            }
          | undefined;
        if (!header) return;
        const size = Number(header.bytes);
        if (
          !Number.isSafeInteger(size) ||
          size < 1 ||
          size > this.limits.maxBytes ||
          Number(header.equivocated) !== 0
        )
          invalid();
        const storedBytes = this.driver.db
          .prepare("SELECT payload FROM replica_events WHERE id=?")
          .pluck()
          .get(input.origin.id);
        if (!isReplicaBytes(storedBytes)) return invalid();
        const bytes = readPacket(this.driver.db, storedBytes);
        if (bytes.length !== size) return invalid();
        const profile = this.#history.frameProfile(bytes),
          event = this.readStoredEvent(bytes, profile);
        if (
          event.source !== input.source ||
          event.epoch !== input.epoch ||
          event.id !== input.origin.id
        )
          invalid();
        const mutation = event.mutations.find(
          mutation => referenceKey(mutation.row) === referenceKey(ref)
        );
        const value = mutation?.kind === "delete" ? undefined : mutation?.fields[input.field];
        if (value)
          result = {
            originalProfile: profile.hash,
            field: {
              value,
              event: event.id,
              stamp: { actor: event.actor, clock: event.clock, sequence: event.sequence },
            },
          };
      }
      if (result && bytesHash(encodeUtf8(canonicalJson(result.field.value))) !== input.sha256)
        invalid();
      return result;
    })();
  }
  *replayRetentionReferences(target: string): Generator<RowReference> {
    const original = this.#history.frameProfile(this.state().checkpoint);
    const baseline = new ReplicaRows(this.driver.db, original);
    // 迟到输入可交换约束赢家；重放可能恢复落选事务未显式改写的旧字段。
    const opaque = new Set<string>();
    for (const profile of [original, ...this.previousProfiles, this.profile])
      for (const table of profile.tables)
        if (table.chunkedBlob?.format?.type === "sqlite-row@1") {
          opaque.add(table.name);
          opaque.add(table.chunkedBlob.partsTable);
        }
    const opaqueOriginal = () => new Error("REPLICA_ROOTS_INVALID: 约束重放可能恢复不透明材料");
    for (const table of original.tables) {
      if (opaque.has(table.name) && !baseline.baselinePages(1, table.name).next().done)
        throw opaqueOriginal();
      if (!table.fields.some(field => replicaFieldReferencesTarget(field, target))) continue;
      for (const page of baseline.baselinePages(500, table.name))
        for (const row of page)
          for (const [id, field] of Object.entries(row.fields)) {
            for (const ref of valueReferences(field.value))
              if (ref.target.table === target) yield ref.target;
            if (target === "resource_blobs") {
              const definition = table.fields.find(item => item.id === id);
              if (!definition) throw opaqueOriginal();
              const refs = supplementalResourceRoots(this.codecs, definition, field.value);
              if (!refs) throw opaqueOriginal();
              yield* refs;
            }
          }
    }
    const packets = this.driver.db.prepare(
      "SELECT e.id,e.payload,a.status FROM replica_events e JOIN replica_applications a ON a.event_id=e.id ORDER BY e.rowid"
    );
    for (const packet of packets.iterate() as Iterable<{
      id: string;
      payload: Uint8Array;
      status: string;
    }>) {
      const originalBytes = readPacket(this.driver.db, packet.payload);
      const profile = this.#history.frameProfile(originalBytes);
      const event = this.readStoredEvent(originalBytes, profile);
      if (
        event.id !== packet.id ||
        event.source !== this.configuration.source ||
        event.epoch !== this.configuration.epoch
      )
        throw new Error("REPLICA_ROOTS_INVALID: 原始事件与当前范围不符");
      for (const mutation of event.mutations) {
        if (opaque.has(mutation.row.table)) throw opaqueOriginal();
        if (packet.status === "conflict" && mutation.row.table === target) yield mutation.row;
        if (mutation.kind === "delete") continue;
        for (const [id, field] of Object.entries(mutation.fields)) {
          for (const ref of valueReferences(field))
            if (ref.target.table === target) yield ref.target;
          if (target === "resource_blobs") {
            const definition = profile.tables
              .find(table => table.name === mutation.row.table)
              ?.fields.find(item => item.id === id);
            if (!definition) throw opaqueOriginal();
            const refs = supplementalResourceRoots(this.codecs, definition, field);
            if (!refs) throw opaqueOriginal();
            yield* refs;
          }
        }
      }
    }
  }
  retentionRoots(
    target: string,
    local = this.#localRoots,
    ignoreReferencesFrom?: readonly string[]
  ) {
    return readReplicaRetentionRoots({
      store: this,
      target,
      policies: this.#rootPolicies,
      local,
      ignoreReferencesFrom,
      allowTransaction: this.applyingMaintenance,
    });
  }
  factRoots(handler: string, local = this.#localRoots) {
    const db = this.driver.db;
    if (db.inTransaction) throw new Error("REPLICA_TRANSACTION_ACTIVE");
    const readOnly = Boolean(db.pragma("query_only", { simple: true }));
    try {
      if (!readOnly) db.pragma("query_only=ON");
      return db.transaction(() => {
        const contribution = local?.facts?.(db, handler);
        const identities = [...new Set(contribution?.identities ?? [])].sort();
        if (identities.some(id => typeof id !== "string" || !id.length || id.includes("\0")))
          throw new Error("REPLICA_FACT_ROOTS_INVALID");
        return { complete: contribution?.complete === true, identities };
      })();
    } finally {
      if (!readOnly) db.pragma("query_only=OFF");
    }
  }
  prepareReferenceTarget(target: string): void | Promise<void> {
    if (!this.#referenceIndex) throw new Error("REPLICA_PROTOCOL_EPOCH_REQUIRED");
    return this.ensureReferenceIndex(target);
  }

  async installReferenceIndex(
    writer: Database.Database,
    target: string | boolean,
    check: () => void,
    confirm: () => Promise<void>
  ) {
    if (
      !this.driver.db.readonly ||
      this.#diagnosticRole !== "candidate" ||
      this.driver.db.name !== writer.name ||
      this.state().profile_hash !== this.profile.hash ||
      (typeof target === "boolean" && this.#history.hasFutureSchema !== target)
    )
      throw new Error("REPLICA_PLAN_INVALID");
    await new ReplicaReferenceIndex(writer, this.profile, this.codecs).prepare(
      target,
      table => this.logicalRowPages(table),
      check,
      confirm
    );
  }
  resourceCollectionHeld(): boolean {
    const rows = this.driver.db.prepare(replicaResourceGcHeldSql).all() as Record<
      string,
      unknown
    >[];
    if (readReplicaResourceCollectionHeld(rows)) return true;
    if (rows[0]?.plans === 0n || rows[0]?.plans === 0) return false;
    const retained = replicaLocalCollectionGcPlans(this.driver.db, this.configuration);
    while (!retained.next().done) {
      /* 分页读取会核验每份释放后的原字节。 */
    }
    return !!this.#localCapture?.pending() || replicaResourceCollectionHeld(this.driver.db);
  }
  logicalRows(): LogicalRow[] {
    return this.rowStorage.all("current");
  }
  onCommitted(listener: (change: ReplicaCommitted) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  // 只交付覆盖整表变化的正整数地址，不把正文、插件键或部分批次透传给订阅者。
  private tableUpdates(
    rows: readonly CapturedRow[],
    projected: readonly string[]
  ): ReplicaTableUpdate[] | undefined {
    if (!rows.length || rows.length > 128) return;
    const updates = new Map<
      string,
      { table: string; key: string; ids: number[]; columns: Set<string> }
    >();
    const excluded = new Set(projected);
    for (const row of rows) if (row.operation !== "update" || row.retained) excluded.add(row.table);
    for (const row of rows) {
      if (excluded.has(row.table)) continue;
      const table = this.profile.tables.find(item => item.name === row.table);
      if (!table || table.primaryKey.length !== 1) continue;
      if (table.columns.length !== row.newValues.length) return;
      const key = table.primaryKey[0];
      const at = table.columns.findIndex(column => column.name === key);
      const id = row.oldValues[at];
      if (
        typeof id !== "bigint" ||
        id <= 0n ||
        id > BigInt(Number.MAX_SAFE_INTEGER) ||
        row.newValues[at] !== undefined
      ) {
        updates.delete(row.table);
        excluded.add(row.table);
        continue;
      }
      const update = updates.get(row.table) ?? {
        table: row.table,
        key,
        ids: [],
        columns: new Set<string>(),
      };
      update.ids.push(Number(id));
      for (const [index, value] of row.newValues.entries())
        if (value !== undefined) update.columns.add(table.columns[index].name);
      updates.set(row.table, update);
    }
    return [...updates.values()].map(update => ({ ...update, columns: [...update.columns] }));
  }
  private notify(
    origin: ReplicaCommitted["origin"],
    tables: readonly string[],
    updates?: readonly ReplicaTableUpdate[],
    documentKeys?: ReplicaCommitted["documentKeys"]
  ): void {
    const change = {
      ...(documentKeys ? { documentKeys } : {}),
      ...(updates?.length ? { updates } : {}),
      diagnosticContext: this.diagnostics.context(),
      origin,
      tables: [...new Set(tables)].sort(),
      revision: String(this.state().revision),
    };
    if (this.#deferredEffects) {
      this.#deferredEffects.push(change);
      return;
    }
    this.emitCommitted(change);
  }
  private emitCommitted(change: ReplicaCommitted): void {
    for (const listener of this.#listeners)
      try {
        listener(change);
      } catch (error) {
        this.diagnostics.changed("commit", "apply", { role: this.#diagnosticRole }, error);
      }
  }
  /** 只延后通知；已提交事务在失败时仍如实通知，原生规划副本由外层CAS决定发布。 */
  deferEffects<T>(body: () => T): T {
    if (this.#deferredEffects) return body();
    const notices: ReplicaCommitted[] = [];
    this.#deferredEffects = notices;
    try {
      const value = body();
      if (value && typeof value === "object" && typeof Reflect.get(value, "then") === "function")
        throw new Error("REPLICA_ADMISSION_INVALID: 效果批次不能等待异步工作");
      return value;
    } finally {
      this.#deferredEffects = undefined;
      for (const change of notices) this.emitCommitted(change);
    }
  }
  private assertMaterialized(
    driver: ReplicaDriver,
    rows: readonly LogicalRow[],
    bindings: readonly IdentityBinding[],
    ancestors?: ReadonlySet<string>
  ): void {
    assertMaterializedScope(driver, this.profile);
    const physical = new PhysicalRows(
      this.profile,
      rows,
      bindings,
      driver.db,
      this.codecs,
      this.rowStorage.ancestorLookup(ancestors)
    );
    const local = new LocalRows(driver.db, this.profile, this.codecs, undefined, {
      ...this.#localScope,
    });
    // 只索引待核对的活行，逐个消费绑定，避免同时保留整表的原值和两份规范化正文。
    const pending = new Map<string, LogicalRow>();
    for (const row of rows) {
      if (row.deleted) continue;
      const key = referenceKey(row.ref);
      if (pending.has(key)) throw untrackedWrite(row.ref.table);
      pending.set(key, row);
    }
    const read = createMaterializedReader(driver.db);
    for (const binding of physical.bindings) {
      const table = replicationTable(this.profile, binding.ref.table);
      const actual = read(table, binding);
      if (!actual || local.isLocal(table, actual, undefined, true)) continue;
      const key = referenceKey(binding.ref);
      const row = pending.get(key);
      if (!row || !sameMaterializedRow(table, this.codecs, physical.values(row), actual))
        throw untrackedWrite(table.name);
      pending.delete(key);
    }
    const missing = pending.values().next().value;
    if (missing) throw untrackedWrite(missing.ref.table);
  }
  private assertActive() {
    if (this.#closed || !this.driver.db.open) throw new Error("REPLICA_PLAN_CANCELLED");
    this.#backgroundVerification?.check();
  }
  private needsWriteVerification(stamp: string): boolean {
    return (
      !!this.#backgroundPlan &&
      !!this.#onReconcileNeeded &&
      (!this.#captureOnly || !!this.#backgroundVerification) &&
      !this.#preparingApply &&
      (!this.planningBase || this.#verifiedFactsStamp !== stamp)
    );
  }

  /** 在业务回调前让行，等待期间不持有事务。 */
  prepareWrite(): Promise<void> | undefined {
    if (this.#depth || !this.#backgroundPlan || this.#preparingApply) return;
    if (this.#localCapture) {
      this.assertActive();
      if (this.#installing) return this.#installing.then(() => this.prepareWrite());
      return;
    }
    if (this.#installationTurn && !this.#captureOnly && !this.driver.db.inTransaction)
      return this.#installationTurn.done.then(() => this.verifyBeforeWrite());
    return this.verifyBeforeWrite();
  }
  private verifyBeforeWrite(): Promise<void> | undefined {
    this.assertActive();
    if (this.#installing) return this.#installing.then(() => this.verifyBeforeWrite());
    if (!this.needsWriteVerification(this.driver.stamp())) return;
    if (this.driver.db.inTransaction) throw new Error("REPLICA_PLAN_CANCELLED");
    return this.#captureOnly ? this.prepareLocalCapture() : this.reconcileRemote();
  }
  collectAdmissionRanges(owners: readonly string[], check: () => void) {
    if (!this.driver.db.readonly || this.#diagnosticRole !== "candidate")
      throw new Error("REPLICA_PLAN_INVALID");
    return this.driver.db.transaction(() => this.#admissions.collectRanges(owners, check))();
  }
  /** 区间只加速反查。覆盖不足时，事务仍按实际变更核验读取方。 */
  async warmAdmissionReads(): Promise<void> {
    const supplement = this.#backgroundVerification?.admissions;
    if (!supplement) return;
    if (this.#admissionAudit) return this.#admissionAudit;
    const owners = this.#admissions.missingCoverage();
    if (!owners.length) return;
    const stamp = this.driver.stamp();
    const check = () => {
      this.assertActive();
      if (
        this.driver.db.inTransaction ||
        stamp !== this.driver.stamp() ||
        stamp !== this.#verifiedFactsStamp ||
        this.#temporaryFactShadows.get(...this.profile.tables.map(table => table.name))
      )
        throw new Error("REPLICA_PLAN_STALE");
    };
    check();
    return (this.#admissionAudit = supplement(this, owners)
      .then(ranges => {
        check();
        this.#admissions.useRanges(ranges);
      })
      .finally(() => {
        this.#admissionAudit = undefined;
      }));
  }

  write<T>(
    body: (database: Database.Database) => T,
    admit?: (event: ReplicaEvent | undefined) => undefined
  ): T {
    if (this.#localWrite && !this.#depth && !this.applyingMaintenance) {
      if (!admit) return this.#localWrite(body);
      // 核准回收必须在同一事务内检查实际生成的事件，不能排队后再核准。
      this.assertActive();
      this.requireCapturedPrefix();
      this.#localCapture?.check();
      if (
        this.#captureOnly ||
        this.#projections.pending ||
        this.#reconciledStamp !== this.driver.stamp()
      )
        throw new Error("REPLICA_CAPTURE_PENDING: 核准写入需要已结算的复制状态");
    }
    if (this.#deferredUpgrade && !this.#depth) throw new Error("REPLICA_CAPTURE_PENDING");
    return this.writeTransaction(body, admit, false);
  }
  private checkCapturedRows(rows: readonly CapturedRow[], projections: ReplicaProjections) {
    if (rows.length && !projections.preservesFacts(rows)) {
      const scope = this.#constraintScope(
        codecAdmissionChanges(this.profile, rows),
        this.driver,
        rows
      );
      if (!scope || rows.some(this.#constraintChanged))
        validateImplicitReferences(this.driver.db, this.profile, scope);
    }
    this.#chunkedBlobs.validate(rows, true);
  }
  /** 本机提交只维护业务约束、读取投影和耐久原件。同步必须先确认队首才可接收。 */
  attachLocalCapture(capture: ReplicaLocalCapture): void {
    this.assertActive();
    const driver = this.driver,
      db = driver.db;
    if (this.#localCapture || db.inTransaction || db.readonly || !this.#backgroundPlan)
      throw new Error("REPLICA_CONNECTION_CONFLICT");
    capture.check();
    const tables = this.profile.tables.map(table => table.name);
    const covered = new Set(capture.tables);
    if (tables.some(name => !covered.has(name))) throw new Error("REPLICA_PROFILE_CHANGED");
    const projections = new ReplicaProjections(
      driver,
      this.profile,
      this.#rootPolicies,
      capture.projector,
      this.codecs,
      this.#localScope,
      true
    );
    projections.complete();
    const admissions = new CodecRowAdmissions(
      db,
      this.profile,
      this.codecs,
      this.#localScope,
      this.#readAdmission
    );
    const total = db.prepare("SELECT total_changes()").safeIntegers(true).pluck();
    // 资源本机缓存标记和资源文件在同一事务中更新。
    const protectedTables = REPLICA_METADATA.filter(name => name !== "replica_resource_cache");
    const metadata = new Set<string>(protectedTables);
    const observed = [...tables, ...protectedTables];
    const captured = [...new Set([...capture.tables, ...protectedTables])];
    const facts = new Set(tables);
    const initial =
      !capture.pending() && this.#backgroundVerification?.opening
        ? this.imageRequest("read")
        : undefined;
    this.#localCapture = capture;
    this.prepareTransfer = () => this.reconcileRemote({ retryFailed: true });
    this.#localWrite = <T>(body: (database: Database.Database) => T) => {
      this.assertActive();
      if (this.#installing || db.inTransaction) throw new Error("REPLICA_TRANSACTION_ACTIVE");
      const previous = driver.stamp();
      const schema = db.pragma("schema_version", { simple: true });
      const started = performance.now();
      let base: CapturedBase | undefined =
        this.#capturedBase?.stamp === previous
          ? this.#capturedBase
          : this.#verifiedGeneration &&
              this.#verifiedFactsStamp === previous &&
              this.#reconciledStamp === previous &&
              !this.#projections.pending &&
              !this.#publicationReplayRequired &&
              !capture.pending()
            ? {
                stamp: previous,
                mirror: this.#verifiedGeneration,
                revision: this.state().revision,
                scope: this.#verificationScope?.(),
                zone: new Date().getTimezoneOffset(),
              }
            : undefined;
      let appended = false;
      const deferred = new Set<CapturedRow>();
      let deferredBytes = base?.deferred?.bytes ?? 0;
      let written: string | undefined;
      let changed: readonly string[] = [];
      let updates: ReplicaTableUpdate[] | undefined;
      const result = db
        .transaction(() => {
          capture.check();
          if (driver.stamp() !== previous) throw new Error("REPLICA_PLAN_STALE");
          if (
            this.#temporaryFactShadows.get(...tables) ||
            db.pragma("foreign_keys", { simple: true }) !== 1n
          )
            throw new Error("REPLICA_PLAN_INVALID: 本机写入需要完整约束和未遮蔽的主库");
          driver.startDelta(captured);
          const mode = driver.mode;
          driver.mode = 0;
          this.#depth++;
          try {
            let value: T;
            try {
              value = body(db);
              if (
                value &&
                typeof value === "object" &&
                typeof Reflect.get(value, "then") === "function"
              )
                throw new Error("复制写事务不能等待异步工作");
              capture.check();
              if (db.pragma("schema_version", { simple: true }) !== schema)
                throw new Error("REPLICA_PROFILE_CHANGED");
              const current =
                previous === this.#verifiedFactsStamp && this.#admissions.snapshot()
                  ? this.#admissions
                  : admissions;
              if (current === admissions) admissions.trackChanges();
              const changedTables = new Set<string>();
              let wide = false;
              const businessRows = (rows: readonly CapturedRow[]) => {
                if (rows.some(row => metadata.has(row.table)))
                  throw new Error("REPLICA_LOCAL_CAPTURE_SIDE_EFFECT");
                if (rows.length === 1 && !wide) {
                  for (const values of [rows[0].oldValues, rows[0].newValues])
                    for (const value of values)
                      if (
                        (typeof value === "string" || isReplicaBytes(value)) &&
                        value.length > 8 * 1024 * 1024
                      )
                        wide = true;
                }
                return rows.filter(row => facts.has(row.table));
              };
              const forEachPage = (
                input: Buffer | ReplicaChangesetSource,
                visit: (rows: readonly CapturedRow[]) => void
              ) => {
                if (isReplicaBytes(input)) visit(businessRows(driver.inspect(input)));
                else visitCapturePages(driver, input, rows => visit(businessRows(rows)));
              };
              const version = total.get();
              projections.begin(previous, undefined, {
                previous: base || !capture.pending() ? (base?.deferred?.changes ?? []) : undefined,
                defer(change) {
                  if (deferred.has(change)) return;
                  deferredBytes += captureRowBytes(change);
                  if (deferredBytes <= localCaptureLimit.bytes) deferred.add(change);
                },
              });
              // 同一份流同时用于约束核对和排队。只有派生 SQL 产生变化时才重新导出。
              const projected = withCapturedChanges(
                driver,
                capture.createSpool,
                input => {
                  let small: readonly CapturedRow[] | undefined;
                  let addresses: ReplicaRowAddress[] | undefined = [];
                  forEachPage(input, rows => {
                    this.checkCapturedRows(rows, projections);
                    projections.validateQueued(rows);
                    for (const row of rows) changedTables.add(row.table);
                    if (isReplicaBytes(input)) small = rows;
                    if (addresses) {
                      const next = codecAdmissionChanges(this.profile, rows);
                      if (
                        addresses.length + next.length > 4096 ||
                        next.some(row =>
                          row.key.some(
                            value =>
                              value.kind === "blob" ||
                              (value.kind === "text" && value.value.length > 256)
                          )
                        )
                      )
                        addresses = undefined;
                      else addresses.push(...next);
                    }
                  });
                  driver.start(observed);
                  const projected = projections.apply(small, {
                    verify: () => {
                      if (version === total.get()) return;
                      withCapturedChanges(driver, capture.createSpool, after => {
                        forEachPage(after, rows => {
                          if (!projections.preservesFacts(rows))
                            throw new Error("复制派生更新意外修改事实，原事务已拒绝");
                        });
                      });
                    },
                  });
                  driver.stop();
                  const append = (material: Buffer | ReplicaChangesetSource) => {
                    if (material === input && addresses) current.prepare(addresses);
                    else
                      forEachPage(material, rows => {
                        current.prepare(codecAdmissionChanges(this.profile, rows));
                        for (const row of rows) changedTables.add(row.table);
                        if (isReplicaBytes(material)) small = rows;
                      });
                    if (small && isReplicaBytes(material))
                      updates = this.tableUpdates(small, projected);
                    driver.stopDelta();
                    appended = capture.append(material, wide);
                  };
                  if (version === total.get()) append(input);
                  else withCapturedChanges(driver, capture.createSpool, append, true);
                  return projected;
                },
                true
              );
              changed = [...new Set([...changedTables, ...projected])];
            } finally {
              driver.stop();
            }
            if (
              appended &&
              initial &&
              !initial.pendingInbox &&
              (base?.proof || (!base && initial.stamp === previous))
            ) {
              // 捕获证明只决定能否走短队列，缺失时始终保留完整后台核验。
              try {
                const proof = base?.proof
                  ? base.proof.extend()
                  : this.#backgroundVerification?.opening?.(this, initial.scope, initial.context);
                base = proof && {
                  stamp: previous,
                  mirror: {},
                  revision: this.state().revision,
                  scope: initial.currentScope,
                  zone: initial.zone,
                  proof,
                  deferred: base?.deferred,
                };
              } catch {
                base = undefined;
              }
            }
            written = driver.stamp();
            if (!appended && changed.length)
              throw new Error("REPLICA_CAPTURE_CONFLICT: 业务变更缺少捕获原件");
            return value;
          } finally {
            this.#depth--;
            driver.mode = mode;
            driver.stopDelta();
          }
        })
        .immediate();
      projections.complete(written);
      if (appended && written) {
        capture.committed(previous, written);
        this.invalidatePlanning();
        // 大事务或失去连续证明时由后台完整回放，不保留无界的行数据。
        this.#capturedBase = undefined;
        if (
          base &&
          deferredBytes <= localCaptureLimit.bytes &&
          driver.stampChange?.(previous, written) === "connection-changes"
        ) {
          this.#capturedBase = { ...base, stamp: written };
          if (deferred.size)
            this.#capturedBase.deferred = {
              changes: [...(base.deferred?.changes ?? []), ...deferred],
              bytes: deferredBytes,
            };
        }
        this.#onReconcileNeeded?.();
        this.notify("local", changed, updates, projections.documentKeys);
      }
      this.diagnostics.emit("capture", "transaction", {
        durationMs: performance.now() - started,
        role: "source",
        tables: changed.slice(0, 16),
      });
      return result;
    };
  }

  /** 只有本连接从已结算水位连续捕获，才能用私有回滚快照代替冷核验。 */
  async settleCapturedBatches(
    batches: readonly CapturedSourceHeader[],
    install: (index: number, delta: Uint8Array | null) => void,
    yieldToHost: () => Promise<void>
  ): Promise<boolean> {
    const base = this.#capturedBase;
    const current = (stamp = base?.stamp) =>
      base &&
      this.#capturedBase === base &&
      this.driver.stamp() === stamp &&
      this.#verificationScope?.() === base.scope &&
      new Date().getTimezoneOffset() === base.zone &&
      !this.driver.db.inTransaction &&
      !this.#installing &&
      !this.#temporaryFactShadows.get(...this.profile.tables.map(t => t.name));
    if (
      !base ||
      !this.#localCapture ||
      !this.#incrementalPlanner?.queue ||
      !current() ||
      this.hasUnsettledInputs()
    )
      return false;
    if (base.proof) {
      const verified = await base.proof.verify();
      this.assertActive();
      if (!current()) throw new Error("REPLICA_PLAN_STALE");
      if (!verified) return false;
    }
    const plan = await this.#incrementalPlanner
      .queue(this, base.mirror, base.revision, batches)
      .catch(error => {
        this.assertActive();
        if (!current()) throw new Error("REPLICA_PLAN_STALE", { cause: error });
        throw error;
      });
    this.assertActive();
    if (!plan) return false;
    if (!current() || plan.deltas.length !== batches.length) throw new Error("REPLICA_PLAN_STALE");
    // 每笔原件与其发件一起提交。让出主线程后只能沿上次确认的水位继续。
    let confirmed = base.stamp;
    let revision = base.revision;
    let index = 0;
    while (index < plan.deltas.length) {
      if (index) {
        await yieldToHost();
        this.assertActive();
        if (!current(confirmed)) throw new Error("REPLICA_PLAN_STALE");
      }
      confirmed = this.driver.db
        .transaction(() => {
          if (this.driver.stamp() !== confirmed || this.state().revision !== revision)
            throw new Error("REPLICA_PLAN_STALE");
          const start = performance.now();
          do {
            const delta = plan.deltas[index];
            install(index++, delta);
            if (delta) revision = increment(revision);
          } while (index < plan.deltas.length && performance.now() - start < 6);
          if (
            this.state().revision !== revision ||
            (index === plan.deltas.length &&
              (this.#localCapture?.pending() || revision !== plan.revision))
          )
            throw new Error("REPLICA_PLAN_INVALID");
          return this.driver.stamp();
        })
        .immediate();
    }
    this.#capturedBase = undefined;
    if (this.driver.stamp() !== confirmed) throw new Error("REPLICA_PLAN_STALE");
    this.#verifiedGeneration = base.mirror;
    this.#eventWindow?.clear();
    this.acceptVerifiedFacts(confirmed, !base.deferred);
    if (base.deferred) this.#projections.queueDeferred(base.deferred.changes, base.deferred.bytes);
    // 转换期间增量线程未消费事实变化，下一次接收必须从正式主库重新读取。
    this.#incrementalPlanner.reset();
    return true;
  }

  /** 开库回放受阻时只接纳经核验的本机事实。事件、绑定及发件原件仍与业务写入同事务提交。 */
  prepareLocalCapture(): Promise<void> {
    return (this.#captureAudit ??= this.auditLocalCapture().finally(() => {
      this.#captureAudit = undefined;
    }));
  }
  private async auditLocalCapture() {
    this.assertActive();
    if (this.#backgroundVerification) {
      const stamp = this.driver.stamp();
      if (
        this.driver.db.inTransaction ||
        this.#temporaryFactShadows.get(...this.profile.tables.map(table => table.name))
      )
        throw new Error("REPLICA_PLAN_INVALID");
      await this.#backgroundVerification.audit(this);
      this.assertActive();
      if (
        this.driver.db.inTransaction ||
        this.driver.stamp() !== stamp ||
        this.#temporaryFactShadows.get(...this.profile.tables.map(table => table.name))
      )
        throw new Error("REPLICA_PLAN_STALE");
      this.#incrementalPlanner?.reset();
      this.#factMirror?.close();
      this.#factMirror = undefined;
      this.#verifiedGeneration = {};
      this.#privateCandidates = undefined;
      this.#verifiedFactsStamp = stamp;
      this.#admissions.restoreVerifiedImage();
      this.#eventWindow?.clear();
      this.#publicationReplayRequired = true;
    } else
      this.driver.db.transaction(() => {
        this.verifyStoredFacts();
        if (this.driver.db.readonly && this.#diagnosticRole === "candidate")
          this.#admissions.prepare()();
        this.#verifiedFactsStamp = this.driver.stamp();
      })();
    this.#reconciledStamp = undefined;
    this.#projections.invalidate();
    this.#captureOnly = true;
  }

  async resumeLocalCapture(): Promise<void> {
    if (this.#captureAudit) await this.#captureAudit;
    if (!this.#captureOnly) return;
    await this.reconcileRemote({ retryFailed: true });
    if (this.#reconciledStamp !== this.driver.stamp() || this.#projections.pending)
      throw new Error("REPLICA_PLAN_STALE");
    this.#captureOnly = false;
  }

  /** 原生捕获只提交元数据，远端事实必须留给包含物理变更的接收提交。 */
  applyCaptured(
    bytes: Uint8Array | readonly Uint8Array[],
    correction?: {
      restore(): void;
      normalize(): void;
    }
  ): void {
    this.writeTransaction(
      () => {
        if (correction) withReplicaInstallScope(this.driver.db, correction.restore);
        if (isReplicaBytes(bytes)) this.driver.applyCaptured(bytes);
        else for (const batch of bytes) this.driver.applyCaptured(batch);
        if (correction) withReplicaInstallScope(this.driver.db, correction.normalize);
      },
      undefined,
      true
    );
  }
  /** 仅供桌面私有副本转换。业务前后像各验一次，事件页经同一发布组对外可见。 */
  applyCapturedStream(
    source: ReplicaChangesetSource,
    touch: (table: string) => void,
    check: () => void,
    stage?: (row: CapturedRow) => CapturedRow
  ) {
    const { driver } = this;
    const { db } = driver;
    if (
      db.inTransaction ||
      driver.pages ||
      !this.#publicationQueue ||
      db.pragma("foreign_keys", { simple: true }) !== 1n
    )
      throw new Error("REPLICA_PLAN_INVALID");
    const tables = new Set(this.profile.tables.map(table => table.name));
    const previousMode = driver.mode;
    try {
      driver.mode = 0;
      db.transaction(() => {
        this.verifyStoredFacts();
        check();
        db.exec("PRAGMA defer_foreign_keys=ON");
        readVerifiedChanges(source, read => driver.applyCaptured(read));
        const changes: CapturedRow[] = [];
        visitCapturePages(driver, source, rows => {
          check();
          for (const row of rows) touch(row.table);
          const facts = rows.filter(row => tables.has(row.table));
          if (!facts.length) return;
          this.checkCapturedRows(facts, this.#projections);
          this.#admissions.prepare(codecAdmissionChanges(this.profile, facts))();
          for (const row of facts) changes.push(stage ? stage(row) : row);
        });
        const scoped = scopeCapturedRows(
          db,
          this.profile,
          this.codecs,
          changes,
          (name, key) => {
            const binding = this.rowStorage.binding(name, key.map(sqlValue));
            return !!binding && !!this.rowStorage.current(binding.ref);
          },
          this.#localScope,
          this.#privateCandidates?.rows
        );
        let previous: string | undefined;
        publishCapturePages(this.profile, this.codecs, scoped, (rows, pending) => {
          check();
          const generated = this.generateLocalEvent(
            rows,
            this.state(),
            { normalizeMs: 0, encodeMs: 0, scopeCount: 0, observedRows: 0, dependencyCount: 0 },
            () => 0,
            undefined,
            undefined,
            previous,
            pending
          );
          if (generated) previous = generated.event.id;
        });
        check();
        this.invalidateCapturedFacts();
        this.verifyStoredFacts();
      })();
      this.#verifiedFactsStamp = driver.stamp();
    } finally {
      driver.mode = previousMode;
    }
  }

  private invalidateCapturedFacts() {
    this.#verifiedFactsStamp = undefined;
    this.#reconciledStamp = undefined;
    this.#privateCandidates = undefined;
    this.#admissions.invalidate();
    this.#projections.invalidate();
    this.#eventWindow?.clear();
  }

  private generateLocalEvent(
    changes: readonly CapturedRow[],
    state: LocalState,
    timing: {
      normalizeMs: number;
      encodeMs: number;
      scopeCount: number;
      observedRows: number;
      dependencyCount: number;
    },
    lap: () => number,
    references?: PublicationReferences,
    privateRows?: ReadonlyMap<string, ReplicaRowAddress>,
    previousPart?: string,
    pendingCreates?: ReadonlyMap<string, unknown>
  ) {
    const checkpoint = this.#history.checkpoint(state.checkpoint);
    const knownSequence = this.driver.db
      .prepare("SELECT COALESCE(MAX(sequence),0) FROM replica_events WHERE actor=?")
      .pluck()
      .get(state.actor_id) as bigint;
    const sequence = increment(
        knownSequence > state.next_sequence ? knownSequence : state.next_sequence
      ),
      clock = increment(state.lamport);

    const captured = normalizeCapture(
      this.driver,
      this.profile,
      changes,
      [],
      [],
      {
        protocol: 1,
        source: state.source_id,
        epoch: state.epoch,
        profile: state.profile_hash,
        actor: state.actor_id,
        sequence: String(sequence),
        clock: String(clock),
        id: replicaEventId(state.actor_id, String(sequence)),
      },
      checkpoint.id,
      this.codecs,
      this.rowStorage,
      this.#localScope,
      this.#publicationPolicy?.metadataOnly,
      privateRows,
      pendingCreates
    );
    timing.observedRows = captured.observedRows.length;
    timing.dependencyCount = captured.event.dependencies.length;
    timing.normalizeMs = lap();
    if (captured.event.mutations.length) {
      const input =
        previousPart && !captured.event.dependencies.includes(previousPart)
          ? {
              ...captured.event,
              dependencies: [...captured.event.dependencies, previousPart].sort(),
            }
          : captured.event;
      let event = validateCapturedEvent(input, this.profile, this.limits);
      const rows = appendLocalReplicaEvent(this.profile, captured.observedRows, event, this.codecs);
      const observed = new Map(captured.observedRows.map(row => [referenceKey(row.ref), row]));
      const ordered = this.#publicationConstraints?.(event, observed, rows, ref =>
        this.rowStorage.current(ref)
      );
      if (ordered && ordered !== event) {
        event = validateCapturedEvent(ordered, this.profile, this.limits);
        timing.dependencyCount = event.dependencies.length;
      }
      const payload = encodeCapturedPacket(event, replicaFieldStorage(this.driver.db).put);
      if (payload.length > this.limits.maxBytes) throw new Error("复制包超出接纳预算");
      timing.encodeMs = lap();

      this.driver.db
        .prepare("INSERT INTO replica_events(id,actor,sequence,lamport,payload) VALUES(?,?,?,?,?)")
        .run(event.id, event.actor, sequence, clock, payload);
      this.driver.db.prepare("INSERT INTO replica_outbox VALUES(?)").run(event.id);
      this.driver.db
        .prepare("INSERT INTO replica_applications VALUES(?,'applied',?)")
        .run(event.id, canonicalJson({ event: event.id, status: "applied" }));
      persistBindings(this.driver.db, captured.bindings, this.profile);
      this.rowStorage.save(rows, event.id);
      this.#referenceIndex?.update(rows);
      // 更新仍以旧行追溯原引用；新增行直接复用同一事务刚保存的事实。
      for (const row of rows) {
        const key = referenceKey(row.ref);
        if (!observed.has(key)) observed.set(key, row);
      }
      const publication = this.#publicationQueue?.capture(
        event,
        ref => observed.get(referenceKey(ref)) ?? this.rowStorage.current(ref),
        references,
        previousPart
      );
      this.driver.db
        .prepare("UPDATE replica_state SET next_sequence=?,lamport=?,revision=? WHERE id='main'")
        .run(sequence, clock, increment(state.revision));
      timing.scopeCount = publication?.scopeCount ?? 0;
      return {
        event,
        publication,
        before: captured.observedRows,
        retainedBindings: captured.retainedBindings,
        retainedRows: captured.retainedRows,
      };
    }
  }
  /** 读取快照已经包含队尾。先逆放到已核验的起点，再逐笔生成事件，原连接按序接纳同一水位的结果。 */
  planCapturedBatches(
    driver: ReplicaDriver,
    revision: bigint,
    batches: readonly Uint8Array[],
    options: ReplicaStoreOptions,
    codecs: ReplicaCodecs
  ): ReplicaQueuedPlan | undefined {
    if (
      !driver.db.inTransaction ||
      !driver.db.memory ||
      this.#diagnosticRole !== "candidate" ||
      !this.driver.db.readonly
    )
      throw new Error("REPLICA_PLAN_INVALID");
    if (!fitsLocalCaptureLimit(batches)) return;
    driver.db.pragma("defer_foreign_keys=ON");
    if (
      driver.db
        .prepare(
          `SELECT count(*) FROM (SELECT 1 FROM replica_capture_batches LIMIT ${localCaptureLimit.batches + 1})`
        )
        .pluck()
        .get() !== BigInt(batches.length)
    )
      throw new Error("REPLICA_PLAN_STALE");
    for (let i = batches.length - 1; i >= 0; i--) driver.applyCaptured(batches[i], true);
    let size = 0;
    const deltas = [];
    for (const batch of batches) {
      const plan = this.planBatch(driver, revision, batch, options, codecs, true);
      if (!plan) return;
      if (plan.delta) {
        size += plan.delta.byteLength;
        if (
          size > localCaptureLimit.bytes ||
          plan.delta.byteLength > 1024 * 1024 ||
          plan.retainedBindings?.length
        )
          return;
        revision = increment(revision);
      }
      deltas.push(plan.delta);
    }
    return { deltas, revision };
  }

  /** 仅供规划线程中的隔离副本调用，返回复制元数据，不接管业务投影或触发器。 */
  planBatch(
    driver: ReplicaDriver,
    revision: bigint,
    bytes: Uint8Array,
    options: ReplicaStoreOptions,
    codecs: ReplicaCodecs,
    captured = false
  ): ReplicaBatchPlan | undefined {
    if (
      this.#diagnosticRole !== "candidate" ||
      !this.driver.db.readonly ||
      !driver.db.inTransaction ||
      driver.db.readonly ||
      !driver.db.memory
    )
      throw new Error("REPLICA_PLAN_INVALID");
    if (
      this.driver.db.pragma("schema_version", { simple: true }) !==
      driver.db.pragma("schema_version", { simple: true })
    )
      throw new Error("REPLICA_PROFILE_CHANGED");
    const candidate = new ReplicaStore(
      driver,
      this.profile,
      this.configuration,
      this.limits,
      bindReplicaCodecs(this.profile, codecs),
      options,
      this.#rootPolicies,
      codecs
    );
    const state = candidate.state();
    if (
      state.actor_id !== this.configuration.actor ||
      state.epoch !== this.configuration.epoch ||
      state.source_id !== this.configuration.source ||
      state.profile_hash !== this.profile.hash ||
      !sameBytes(
        state.materialized,
        candidate.archiveStart() ? ARCHIVE_ROW_STORAGE_FORMAT : ROW_STORAGE_FORMAT
      )
    )
      throw new Error("REPLICA_PROFILE_CHANGED");
    if (state.revision !== revision) return;
    return driver.db.transaction(() => {
      driver.db.pragma("defer_foreign_keys=ON");
      driver.applyCaptured(bytes);
      driver.startDelta(
        REPLICA_METADATA.filter(
          name => name !== "replica_install_context" && !name.startsWith("replica_capture_")
        )
      );
      try {
        const rows = driver.inspect(bytes);
        const generated = candidate.generateLocalEvent(
          captured ? rows.filter(row => this.profile.tables.some(t => t.name === row.table)) : rows,
          state,
          { normalizeMs: 0, encodeMs: 0, scopeCount: 0, observedRows: 0, dependencyCount: 0 },
          () => 0
        );
        const delta = driver.takeDelta();
        if (!generated && !delta.length) return { revision, delta: null };
        if (!generated || !delta.length) throw new Error("REPLICA_PLAN_INVALID");
        const event = generated.event;
        return {
          revision,
          delta,
          retainedBindings: generated.retainedBindings,
          eventId: event.id,
          metadataOnly: generated.publication?.metadataOnly ?? false,
          scopeCount: generated.publication?.scopeCount ?? 0,
          count: event.mutations.length,
          tables: [...new Set(event.mutations.map(row => row.row.table))],
        };
      } finally {
        driver.stopDelta();
      }
    })();
  }

  /** 原连接只在独立连接实际安装期间让出写入权。规划期间的并发提交使候选失效。 */
  async isolatedWrite(
    run: (
      snapshot: ReplicaWriteSnapshot,
      before: () => void,
      committed: (commit: ReplicaLocalCommit) => void
    ) => Promise<boolean>
  ): Promise<boolean> {
    this.assertActive();
    const db = this.driver.db;
    const stamp = this.driver.stamp();
    const scope = this.#verificationScope?.();
    const zone = new Date().getTimezoneOffset();
    if (
      this.#depth ||
      db.memory ||
      db.readonly ||
      db.inTransaction ||
      this.#localCapture ||
      this.#captureOnly ||
      this.#preparingApply ||
      this.#installing ||
      this.applyingMaintenance ||
      this.#verifiedFactsStamp !== stamp ||
      this.#publicationReplayRequired ||
      this.#projections.pending ||
      this.#temporaryFactShadows.get(...this.profile.tables.map(table => table.name))
    )
      return false;
    let settled = this.#reconciledStamp === stamp;
    const revision = this.state().revision;
    const admissions = this.#admissions.snapshot();
    let release: (() => void) | undefined;
    let notice: ReplicaCommitted | undefined;
    let installed: string | undefined;
    let admissionReads: unknown[][] | undefined;
    try {
      const result = await run(
        {
          configuration: this.configuration,
          profileHash: this.profile.hash,
          admissionReads:
            admissions && admissions.checks.size <= 1024
              ? this.#admissions.coverage(admissions)
              : undefined,
          policies: this.#rootPolicies,
          previousProfiles: this.previousProfiles,
          revision,
        },
        () => {
          this.assertActive();
          if (
            this.#installing ||
            this.#preparingApply ||
            this.#projections.pending ||
            this.#publicationReplayRequired ||
            db.inTransaction ||
            this.driver.stamp() !== stamp ||
            this.#verifiedFactsStamp !== stamp ||
            scope !== this.#verificationScope?.() ||
            zone !== new Date().getTimezoneOffset()
          )
            throw new Error("REPLICA_PLAN_STALE");
          this.#installing = new Promise<void>(resolve => {
            release = resolve;
          });
        },
        commit => {
          notice = commit.notice;
          settled &&= commit.settled;
          admissionReads = commit.admissionReads;
          this.assertActive();
          installed = this.driver.stamp();
        }
      );
      if (!result && !release) return false;
      this.assertActive();
      if (
        !release ||
        !notice ||
        notice.origin !== "local" ||
        db.inTransaction ||
        BigInt(notice.revision) <= revision ||
        this.driver.stamp() !== installed ||
        this.state().revision.toString() !== notice.revision ||
        this.state().profile_hash !== this.profile.hash ||
        scope !== this.#verificationScope?.() ||
        zone !== new Date().getTimezoneOffset()
      )
        throw new Error("REPLICA_PLAN_STALE");
      this.#incrementalPlanner?.reset();
      this.#factMirror?.close();
      this.#factMirror = undefined;
      this.#verifiedGeneration = this.#backgroundVerification ? {} : undefined;
      this.#eventWindow?.clear();
      this.#failedReplay = undefined;
      this.acceptVerifiedFacts(installed, settled, admissionReads);
      this.#projectionScope = scope && scope + ":" + zone;
      return true;
    } finally {
      if (release) {
        this.#installing = undefined;
        release();
        if (notice && !this.#closed) {
          this.emitCommitted({ ...notice, diagnosticContext: this.diagnostics.context() });
          if (!settled) this.#onReconcileNeeded?.();
        }
      }
    }
  }

  /** 只读规划器在已获原连接授权的独立写连接上复核并安装本机批次。 */
  installLocalBatch(
    driver: ReplicaDriver,
    options: ReplicaStoreOptions,
    codecs: ReplicaCodecs,
    plan:
      | (ReplicaBatchPlan & { input: Buffer })
      | { revision: bigint; inline: true; admissionReads?: unknown[][] },
    body: (db: Database.Database) => void,
    check: () => void
  ): ReplicaLocalCommit {
    if (
      !this.driver.db.readonly ||
      this.#diagnosticRole !== "candidate" ||
      driver.db.readonly ||
      driver.db.inTransaction ||
      driver.db.memory ||
      (!("inline" in plan) && !plan.delta)
    )
      throw new Error("REPLICA_PLAN_INVALID");
    const writer = new ReplicaStore(
      driver,
      this.profile,
      this.configuration,
      this.limits,
      bindReplicaCodecs(this.profile, codecs),
      options,
      this.#rootPolicies,
      codecs,
      true
    );
    check();
    const stamp = driver.stamp();
    // 原连接已封住写入；独立连接还需在写锁内复核文件、data_version 和事件水位。
    writer.#verifiedFactsStamp = stamp;
    if ("inline" in plan && plan.admissionReads)
      writer.#admissions.restoreVerifiedImage(plan.admissionReads);
    let notice: ReplicaCommitted | undefined;
    writer.onCommitted(change => {
      notice = change;
    });
    try {
      writer.writeTransaction(
        db => {
          check();
          const current = writer.state();
          if (
            current.revision !== plan.revision ||
            current.actor_id !== this.configuration.actor ||
            current.source_id !== this.configuration.source ||
            current.epoch !== this.configuration.epoch ||
            current.profile_hash !== this.profile.hash ||
            !sameBytes(
              current.materialized,
              writer.archiveStart() ? ARCHIVE_ROW_STORAGE_FORMAT : ROW_STORAGE_FORMAT
            ) ||
            db
              .prepare("SELECT active FROM replica_install_context WHERE id='main'")
              .pluck()
              .get() !== 0n
          )
            throw new Error("REPLICA_PLAN_STALE");
          body(db);
        },
        undefined,
        false,
        "inline" in plan ? undefined : { ...plan, stamp },
        check
      );
      if (!notice) throw new Error("REPLICA_PLAN_INVALID");
      return {
        notice,
        settled: writer.#reconciledStamp === driver.stamp(),
        admissionReads: writer.#admissions.coverage(writer.#admissions.snapshot()),
      };
    } finally {
      writer.close({ keepDatabase: true });
    }
  }

  /** 回调必须可重复执行且只有事务内 SQL 副作用。试写完整回滚，等待线程期间不持有写锁。 */
  async writeBatch<T>(body: (db: Database.Database, preview?: boolean) => T): Promise<T> {
    if (this.#depth || this.driver.db.inTransaction) return this.write(body);
    if (this.#localCapture || this.#captureOnly) {
      const ready = this.prepareWrite();
      if (ready) await ready;
      return this.write(body);
    }
    // 同库批量操作串行生成候选，普通事务可以在等待期间继续提交。
    while (this.#batchPending) await this.#batchPending.catch(() => undefined);
    if (this.#closed) throw new Error("REPLICA_PLAN_CANCELLED");
    const pending = this.prepareBatchWrite(body);
    this.#batchPending = pending;
    try {
      return await pending;
    } finally {
      this.#batchPending = undefined;
    }
  }
  private async prepareBatchWrite<T>(
    body: (db: Database.Database, preview?: boolean) => T,
    retry = true
  ): Promise<T> {
    const verification = this.prepareWrite();
    if (verification) await verification;
    if (this.#closed) throw new Error("REPLICA_PLAN_CANCELLED");
    const planner = this.#incrementalPlanner,
      mirror = this.planningBase,
      db = this.driver.db;
    const before = this.driver.stamp();
    if (
      !planner?.batch ||
      !mirror ||
      !this.#backgroundPlan ||
      !this.#onReconcileNeeded ||
      this.#preparingApply ||
      this.applyingMaintenance ||
      before !== this.#verifiedFactsStamp
    )
      return this.write(body);
    const tables = this.profile.tables.map(table => table.name);
    if (this.#temporaryFactShadows.get(...tables))
      return this.writeTransaction(body, undefined, false, null);
    const rollback = new Error("rollback preview");
    let input: Buffer | undefined;
    let stamp: string | undefined;
    const started = performance.now();
    const revision = this.state().revision;
    try {
      db.transaction(() => {
        if (this.driver.stamp() !== before) throw new Error("REPLICA_PLAN_STALE");
        const mode = this.driver.mode;
        this.driver.start(tables);
        this.driver.mode = 0;
        this.#depth++;
        try {
          const value = body(db, true);
          if (
            value &&
            typeof value === "object" &&
            typeof Reflect.get(value, "then") === "function"
          )
            throw new Error("复制写事务不能等待异步工作");
          input = this.driver.take();
        } finally {
          this.#depth--;
          this.driver.mode = mode;
          this.driver.stop();
          stamp = this.driver.stamp();
        }
        throw rollback;
      }).immediate();
    } catch (error) {
      if (!db.inTransaction && stamp && stamp === this.driver.stamp()) {
        this.#verifiedFactsStamp = stamp;
        if (this.#reconciledStamp === before) {
          this.#reconciledStamp = stamp;
          // 批量预演已经回滚，但 SQLite 的 total_changes 不回退。
          if (error === rollback) this.#backgroundVerification?.rolledBack?.(this, before, stamp);
        }
        if (this.#ledger?.stamp === before) this.#ledger.stamp = stamp;
        if (this.#peerHorizon?.stamp === before) this.#peerHorizon.stamp = stamp;
        this.#peers?.advanceFacts(before, stamp);
      }
      if (error !== rollback) throw error;
    }
    if (!input?.length || !stamp || stamp !== this.#verifiedFactsStamp)
      return this.writeTransaction(body, undefined, false, null);
    const previewMs = performance.now() - started;
    const plan = await planner.batch(this, mirror, revision, input);
    if (!db.open || this.#closed) throw new Error("REPLICA_PLAN_CANCELLED");
    const current =
      plan &&
      this.planningBase === mirror &&
      this.driver.stamp() === stamp &&
      !this.#temporaryFactShadows.get(...tables);
    this.diagnostics.emit("capture", "prepared", {
      role: "candidate",
      durationMs: performance.now() - started,
      inputMs: previewMs,
      bytes: input.length,
      count: plan && (plan.delta ? plan.count : 0),
      ...(current ? {} : { outcome: "stale" as const }),
    });
    const latest = this.driver.stamp();
    if (latest !== this.#verifiedFactsStamp)
      throw new Error("REPLICA_PLAN_STALE: 主库已在当前连接外变化，请重试");
    // 原事务已回滚。只对登记为可重复的批命令重取一次前值，不能以旧候选或前台重编码兜底。
    if (latest !== stamp || this.planningBase !== mirror || this.#installing) {
      if (retry) return this.prepareBatchWrite(body, false);
      throw new Error("REPLICA_PLAN_STALE: 批量操作期间资料库持续变化，本机修改已保留，请重试");
    }
    if (!current && input.byteLength > 1024 * 1024)
      throw new Error("REPLICA_PLAN_STALE: 大批写入的预演结果已失效，请重试");
    return this.writeTransaction(
      body,
      undefined,
      false,
      current && plan ? { ...plan, input, stamp } : null
    );
  }
  private writeTransaction<T>(
    body: (database: Database.Database) => T,
    admit: ((event: ReplicaEvent | undefined) => undefined) | undefined,
    captured: boolean,
    candidate?: (ReplicaBatchPlan & { input: Buffer; stamp: string }) | null,
    isolated?: () => void
  ): T {
    this.assertActive();
    if (this.#depth) {
      if (admit || captured) throw new Error("REPLICA_TRANSACTION_ACTIVE: 核准写入不能嵌套");
      return this.driver.db.transaction(() => body(this.driver.db))();
    }
    const started = performance.now();
    const work = measureReplicaWork(this.driver.db);
    let last = started;
    const lap = () => {
      const now = performance.now();
      const elapsed = now - last;
      last = now;
      return elapsed;
    };
    const timing = {
      setupMs: 0,
      scopeCount: 0,
      checkedScopes: 0,
      observedRows: 0,
      dependencyCount: 0,
      admissionMs: 0,
      publicationMs: 0,
      businessMs: 0,
      captureMs: 0,
      validateMs: 0,
      normalizeMs: 0,
      encodeMs: 0,
      persistMs: 0,
      projectionMs: 0,
    };
    // 已核验的物化行可继续捕获本机修改，尚未安装的收件由后台按逻辑时钟重放。
    const beforeWrite = this.driver.stamp();
    if (this.#installing || (!captured && this.needsWriteVerification(beforeWrite))) {
      // 同步调用无法在事务边界挂起。唤醒已有规划器，禁止在主线程重放或放行未核验写入。
      this.#onReconcileNeeded?.();
      this.diagnostics.changed("plan", "state", {
        step: "write-verification",
        role: "source",
        reason: "facts-unverified",
        outcome: "waiting",
      });
      throw new Error(
        "REPLICA_VERIFICATION_PENDING: 资料库正在后台核验，本次写入未执行，请稍后重试"
      );
    }
    const background =
      !this.#captureOnly &&
      this.#backgroundPlan &&
      this.#onReconcileNeeded &&
      !captured &&
      (!admit || (this.#backgroundVerification && this.#reconciledStamp === beforeWrite)) &&
      !this.#preparingApply &&
      !this.applyingMaintenance &&
      this.planningBase &&
      this.#verifiedFactsStamp === beforeWrite;
    if (captured || (this.#captureOnly && !this.#backgroundVerification)) {
      this.driver.db.transaction(() => this.verifyStoredFacts())();
      this.#verifiedFactsStamp = this.driver.stamp();
    } else if (!isolated && !background && !this.#captureOnly && !this.applyingMaintenance)
      this.reconcileForWrite("before-write");
    let event: ReplicaEvent | undefined;
    let installed: ReplicaBatchEvent | undefined;
    let publication: CapturedPublication | undefined;
    // 只在分页捕获副本相邻的成功事务间移交。回滚、换库和其他写入均撤销复用。
    const references =
      captured && this.driver.pages && this.#publicationQueue
        ? this.#captureReferences?.stamp === beforeWrite
          ? this.#captureReferences.index
          : new PublicationReferences()
        : undefined;
    this.#captureReferences = undefined;
    let verifiedStamp: string | undefined;
    let writtenStamp: string | undefined;
    let confirmImage: ((stamp: string) => void) | undefined;
    let committedChanges: Buffer | undefined;
    let nextHorizon: PeerHorizon | undefined;
    let candidates = this.#privateCandidates;
    let onlyFacts = false;
    let retainedBindings: readonly IdentityBinding[] = [];
    let retainedRows: readonly CapturedRow[] = [];
    let confirmAdmission: (() => void) | undefined;
    let projected: readonly string[] = [];
    let windowEntry:
      | {
          event: ReplicaEvent;
          before: readonly LogicalRow[];
          retainBefore: boolean;
        }
      | undefined;
    const schema = this.driver.db.pragma("schema_version", { simple: true });
    const captureTables = this.profile.tables.map(table => table.name);
    const transaction = this.driver.db.transaction(() => {
      if (this.#verifiedFactsStamp !== this.driver.stamp())
        throw new Error("写入开始前数据库发生未核验变化，保留数据并重试");
      if (this.driver.db.pragma("foreign_keys", { simple: true }) !== 1n)
        throw new Error("复制事务要求启用外键");
      const state = this.state();
      const canSettle =
        !this.#captureOnly &&
        !captured &&
        (!background || this.#reconciledStamp === beforeWrite) &&
        !this.driver.db
          .prepare(
            "SELECT 1 FROM replica_applications WHERE status IN ('waiting','conflict') LIMIT 1"
          )
          .get();
      this.#depth++;
      const previousMode = this.driver.mode;
      this.driver.mode = 0;
      this.driver.start(captureTables);
      try {
        const horizon = this.#peerHorizon;
        const continuous =
          !captured &&
          !this.#captureOnly &&
          horizon?.stamp === beforeWrite &&
          horizon.profile === state.profile_hash &&
          horizon.revision === state.revision &&
          !horizon.appendedActors;
        // 回调若另改回执或元数据，业务行的前后值不能证明整个水位连续。
        const counter =
          !candidate &&
          (continuous ||
            (canSettle && this.#peers?.hasSelection(beforeWrite)) ||
            (!captured && !this.#captureOnly && this.#ledger?.stamp === beforeWrite))
            ? this.driver.db.prepare("SELECT total_changes()").pluck()
            : undefined;
        const startChanges = counter?.get() as bigint | undefined;
        timing.setupMs = lap();
        const value = body(this.driver.db);
        timing.businessMs = lap();
        if (value && typeof value === "object" && typeof Reflect.get(value, "then") === "function")
          throw new Error("复制写事务不能等待异步工作");
        if (this.driver.db.pragma("schema_version", { simple: true }) !== schema)
          throw new Error("复制事务不能执行结构迁移");
        const bytes = this.driver.take();
        const matched =
          candidate &&
          candidate.stamp === beforeWrite &&
          state.revision === candidate.revision &&
          bytes.equals(candidate.input);
        // 已登记的批命令若实际变化过大且无法复用预演，整笔回滚，不能占住写锁再编码。
        if (isolated && candidate && !matched) throw new Error("REPLICA_PLAN_STALE");
        if (candidate !== undefined && !matched && bytes.byteLength > 1024 * 1024)
          throw new Error("REPLICA_PLAN_STALE: 大批写入与预演不符，已回滚，请重试");
        const changes = this.driver.inspect(bytes);
        // 限于本次捕获。任意额外写入（包括元数据触发器）都须重新取实际变化集。
        const writes =
          counter ?? this.driver.db.prepare("SELECT total_changes()").safeIntegers(true).pluck();
        let version = writes.get();
        let latest = bytes;
        const take = () => {
          const current = writes.get();
          if (version !== current) {
            latest = this.driver.take();
            version = current;
          }
          return latest;
        };
        // 改主键和 REPLACE 可能在一次 SQL 改写中产生多条变化，无法用计数证明未碰回执。
        onlyFacts =
          startChanges !== undefined &&
          !changes.some(change => change.operation === "delete") &&
          counter?.get() === startChanges + BigInt(changes.length);
        timing.captureMs = lap();
        if (changes.length && !this.#projections.preservesFacts(changes)) {
          const scope = this.#temporaryFactShadows.get(...captureTables)
            ? undefined
            : this.#constraintScope(
                codecAdmissionChanges(this.profile, changes),
                this.driver,
                changes
              );
          if (!scope || changes.some(this.#constraintChanged))
            validateImplicitReferences(this.driver.db, this.profile, scope);
        }
        this.#chunkedBlobs.validate(changes, true);
        timing.validateMs = lap();
        if (changes.length) {
          if (matched && candidate) {
            if (candidate.delta !== null) {
              this.driver.apply(candidate.delta);
              if (!take().equals(bytes) || this.state().revision !== increment(state.revision))
                throw new Error("REPLICA_PLAN_INVALID: 安装本机事件期间事实或水位变化");
              installed = candidate;
              retainedBindings = candidate.retainedBindings ?? [];
            }
          } else {
            const generated = this.generateLocalEvent(
              changes,
              state,
              timing,
              lap,
              references,
              captured && this.driver.pages && this.#factMirror ? this.#excluded : candidates?.rows
            );
            if (generated) {
              event = generated.event;
              publication = generated.publication;
              retainedBindings = generated.retainedBindings;
              retainedRows = generated.retainedRows;
              // 未应用的收件不改物化前值。保留回退所需的本机尾段，仍不推进已协调水位。
              const retainBefore =
                canSettle ||
                ((captured || !!background) &&
                  !!this.#eventWindow &&
                  !this.#captureOnly &&
                  !this.#publicationReplayRequired &&
                  !retainedBindings.length &&
                  !this.hasUnsettledInputs(!background));
              windowEntry = { event, before: generated.before, retainBefore };
            }
          }
        }
        timing.persistMs = lap();
        // 接管时原本未改写的本机行也进入刷新范围。批候选只交接地址，按原库主键取实际值。
        if (!this.#captureOnly) {
          if (installed && retainedBindings.length)
            retainedRows = retainedBindings.map(binding => {
              const table = replicationTable(this.profile, binding.ref.table);
              const values = this.driver.db
                .prepare(
                  `SELECT ${table.columns.map(column => quoteIdentifier(column.name)).join(",")} FROM ${quoteIdentifier(table.name)}
               WHERE ${table.primaryKey.map(column => quoteIdentifier(column) + " IS ?").join(" AND ")}`
                )
                .raw()
                .safeIntegers(true)
                .get(...binding.local.map(bindValue)) as NativeScalar[] | undefined;
              if (!values) throw new Error("REPLICA_PLAN_STALE");
              return {
                table: table.name,
                operation: "insert",
                indirect: false,
                retained: true,
                primaryKey: table.columns.map(column => column.primaryKey > 0),
                oldValues: table.columns.map(() => undefined),
                newValues: values,
              };
            });
          const affected = retainedRows.length ? [...changes, ...retainedRows] : changes;
          const capturedEvent = event;
          this.#projections.begin(
            beforeWrite,
            capturedEvent
              ? function* () {
                  for (const mutation of capturedEvent.mutations) yield mutation.row;
                }
              : undefined
          );
          projected = this.#projections.apply(
            affected,
            { bytes, take },
            onlyFacts && !retainedBindings.length
              ? new Set(changes.map(change => change.table))
              : undefined
          );
        }
        timing.projectionMs = lap();
        const material = this.driver.inspect(take());
        const addresses = codecAdmissionChanges(this.profile, material);
        for (const binding of retainedBindings)
          addresses.push({ table: binding.ref.table, key: binding.local });
        confirmAdmission = this.#admissions.prepare(
          addresses,
          undefined,
          undefined,
          captured && this.#factMirror && !retainedBindings.length ? this.#excluded : undefined
        );
        if (
          candidates &&
          material.some(row => row.operation === "insert" && candidates?.tables.has(row.table))
        ) {
          const inserted = material.filter(
            row => row.operation === "insert" && candidates?.tables.has(row.table)
          );
          let expanded: PrivateCandidates | undefined;
          for (const address of codecAdmissionChanges(this.profile, inserted)) {
            if (this.rowStorage.binding(address.table, address.key)) continue;
            expanded ??= { ...candidates, rows: new Map(candidates.rows) };
            if (!includePrivateRow(expanded, address)) {
              candidates = undefined;
              break;
            }
          }
          if (candidates && expanded) candidates = expanded;
        }
        timing.admissionMs = lap();
        // 空事务不会解除发布屏障。回执等本机写入仍按连接水位检查，传输轮次也会主动排队封存。
        if (
          !this.#captureOnly &&
          this.#publicationQueue &&
          (event ||
            installed ||
            (!this.#incrementalPlanner?.publication && this.driver.stamp() !== beforeWrite))
        )
          timing.checkedScopes = this.#publicationQueue.flush(
            undefined,
            publication ?? installed,
            this.#incrementalPlanner?.publication && !admit ? "metadata" : "bounded"
          ).checkedScopes;
        if (admit) {
          const readOnly = Boolean(this.driver.db.pragma("query_only", { simple: true }));
          try {
            if (!readOnly) this.driver.db.pragma("query_only=ON");
            const result: unknown = admit(event);
            if (
              result &&
              typeof result === "object" &&
              typeof Reflect.get(result, "then") === "function"
            )
              throw new Error("REPLICA_ADMISSION_INVALID: 提交核验不能等待异步工作");
          } finally {
            if (!readOnly) this.driver.db.pragma("query_only=OFF");
          }
        }
        if (projected.length && !event && !installed)
          this.driver.db
            .prepare("UPDATE replica_state SET revision=? WHERE id='main'")
            .run(increment(state.revision));
        committedChanges = take();
        if (canSettle && this.#backgroundVerification?.stageCommit)
          confirmImage = this.stageCommitImage(beforeWrite);
        writtenStamp = this.driver.stamp();
        if (canSettle) verifiedStamp = writtenStamp;
        if (
          continuous &&
          (canSettle || publication?.metadataOnly) &&
          onlyFacts &&
          event &&
          event.actor === state.actor_id &&
          !this.#publicationReplayRequired &&
          !retainedBindings.length
        ) {
          const { applied } = horizon.value;
          const previous = Object.hasOwn(applied, event.actor)
            ? BigInt(applied[event.actor] ?? "0")
            : 0n;
          if (previous === state.next_sequence && BigInt(event.sequence) === previous + 1n) {
            nextHorizon = {
              stamp: writtenStamp,
              revision: this.driver.db
                .prepare("SELECT revision FROM replica_state WHERE id='main'")
                .pluck()
                .get() as bigint,
              profile: state.profile_hash,
              value: {
                complete: horizon.value.complete,
                applied: { ...applied, [event.actor]: event.sequence },
              },
            };
          }
        }
        timing.publicationMs = lap();
        if (isolated && !installed && (!event || retainedBindings.length))
          throw new Error("REPLICA_PLAN_STALE");
        isolated?.();
        return value;
      } finally {
        this.driver.stop();
        this.driver.mode = previousMode;
        this.#depth--;
      }
    });
    let result: T;
    try {
      result = transaction.immediate();
    } catch (error) {
      this.diagnostics.changed(
        "capture",
        "rollback",
        { role: this.#diagnosticRole, durationMs: performance.now() - started, ...work() },
        error
      );
      throw error;
    }
    const commitMs = lap();
    this.#privateCandidates = candidates;
    if (nextHorizon) this.#peerHorizon = nextHorizon;
    if (writtenStamp && onlyFacts && !this.driver.db.inTransaction) {
      this.#peers?.advanceFacts(beforeWrite, writtenStamp);
      if (
        this.#ledger?.stamp === beforeWrite &&
        (verifiedStamp ||
          ((publication?.metadataOnly || (event && this.#reconciledStamp === beforeWrite)) &&
            !retainedBindings.length &&
            !this.#publicationReplayRequired &&
            !this.driver.db
              .prepare("SELECT 1 FROM replica_applications WHERE status='waiting' LIMIT 1")
              .get()))
      )
        this.#ledger.stamp = writtenStamp;
    }
    if (references && writtenStamp && event && !retainedBindings.length)
      this.#captureReferences = { stamp: writtenStamp, index: references };
    if (!this.#captureOnly) this.#projections.complete(writtenStamp);
    if (captured && retainedBindings.length) this.#capturedRetained = true;
    confirmAdmission?.();
    if (verifiedStamp) this.#reconciledStamp = verifiedStamp;
    if (writtenStamp) this.#verifiedFactsStamp = writtenStamp;
    if (committedChanges) this.updateFactMirror(committedChanges, [], undefined, retainedBindings);
    if (installed) this.#eventWindow?.clear();
    if (windowEntry && this.#eventWindow) {
      try {
        const before = new Map(windowEntry.before.map(row => [referenceKey(row.ref), row]));
        if (!windowEntry.retainBefore) this.#eventWindow.clear(!this.#publicationReplayRequired);
        else this.#eventWindow.append(windowEntry.event, before, this.driver.db);
        if (this.#lateEventPolicy && !this.#publicationReplayRequired) {
          if (this.#replayByRow) rememberAccess(this.#eventWindow.tail, windowEntry.event);
          this.#eventWindow.tail.remember([windowEntry.event], before, this.#lateEventPolicy);
        }
      } catch (error) {
        this.#eventWindow.clear();
        this.diagnostics.changed("plan", "stale", { role: this.#diagnosticRole }, error);
      }
    }
    if (verifiedStamp) confirmImage?.(verifiedStamp);
    const mirrorMs = lap();
    const durationMs = last - started;
    if (event || installed || durationMs >= 16)
      this.diagnostics.emit("capture", "transaction", {
        role: this.#diagnosticRole,
        ...timing,
        ...work(),
        commitMs,
        mirrorMs,
        durationMs,
        ...(installed
          ? {
              outcome: "applied",
              tables: installed.tables,
              count: installed.count,
              eventHash: replicaDiagnosticId(installed.eventId),
            }
          : event
            ? {
                tables: [...new Set(event.mutations.map(mutation => mutation.row.table))],
                count: event.mutations.length,
                eventHash: replicaDiagnosticId(event.id),
              }
            : {}),
      });
    if (event || installed || projected.length)
      this.notify("local", [
        ...(installed?.tables ?? []),
        ...(event?.mutations.map(mutation => mutation.row.table) ?? []),
        ...projected,
      ]);
    if (background || this.applyingMaintenance) {
      if (!verifiedStamp && writtenStamp !== beforeWrite) this.#onReconcileNeeded?.();
    } else if (!isolated && !captured && !this.#captureOnly) this.reconcileForWrite("after-write");
    return result;
  }
  frames(): Uint8Array[] {
    const events = this.driver.db
      .prepare(
        "SELECT e.payload,p.manifest FROM replica_events e LEFT JOIN replica_publication_members m ON m.event_id=e.id LEFT JOIN replica_publications p ON p.id=m.publication_id WHERE NOT EXISTS(SELECT 1 FROM replica_publication_pending q WHERE q.event_id=e.id) ORDER BY e.actor,e.sequence"
      )
      .all() as {
      payload: Buffer;
      manifest: string | null;
    }[];
    const variants = this.driver.db
      .prepare(
        "SELECT i.payload,p.manifest FROM replica_inbox i LEFT JOIN replica_publication_members m ON m.event_id=i.event_id LEFT JOIN replica_publications p ON p.id=m.publication_id WHERE i.status IN ('known','received') AND i.event_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM replica_publication_pending q WHERE q.event_id=i.event_id) ORDER BY i.encoding_id"
      )
      .all() as {
      payload: Buffer;
      manifest: string | null;
    }[];
    return [
      ...new Map(
        [...events, ...variants].map(row => {
          const originalBytes = readPacket(this.driver.db, row.payload);
          const bytes = row.manifest
            ? wrapReplicaPublicationFrame(originalBytes, row.manifest)
            : new Uint8Array(originalBytes);
          return [Buffer.from(bytes).toString("base64"), bytes] as const;
        })
      ).values(),
    ];
  }
  readonly #frameReader = new ReplicaFrameReader();
  framesPage(after?: string): Promise<ReplicaFramePage> {
    this.requireCapturedPrefix();
    return this.#frameReader.read(
      async sql => this.driver.db.prepare(sql).all() as Record<string, unknown>[],
      after,
      this.driver.db.inTransaction ? undefined : this.driver.stamp(),
      () => (this.driver.db.inTransaction ? undefined : this.driver.stamp()),
      this.archiveStart()?.root
    );
  }
  knownEncodings(encodings: readonly string[]): readonly string[] {
    const unique = [...new Set(encodings)];
    if (unique.some(value => !/^[a-f0-9]{64}$/.test(value))) throw new Error("收件身份无效");
    const known: string[] = [];
    for (let offset = 0; offset < unique.length; offset += 256) {
      const page = unique.slice(offset, offset + 256);
      const rows = this.driver.db
        .prepare(
          `SELECT encoding_id FROM replica_inbox WHERE encoding_id IN(${page.map(() => "?").join(",")})`
        )
        .all(...page) as {
        encoding_id: string;
      }[];
      known.push(...rows.map(row => row.encoding_id));
      const archive = this.archiveStart();
      if (archive) {
        const hashes = this.driver.db
          .prepare(
            `SELECT lower(hex(encoding_hash)) FROM replica_rollup_frames WHERE manifest_hash=? AND encoding_hash IN(${page.map(() => "?").join(",")})`
          )
          .pluck()
          .all(
            Buffer.from(archive.root, "hex"),
            ...page.map(hash => Buffer.from(hash, "hex"))
          ) as string[];
        for (const hash of hashes) if (!known.includes(hash)) known.push(hash);
      }
    }
    return known;
  }
  localPending(): boolean {
    return (
      this.#deferredUpgrade ||
      readReplicaLocalPending(this.driver.db.prepare(replicaLocalPendingSql).get())
    );
  }
  backlog(): ReplicaBacklog {
    return readReplicaBacklog(this.driver.db.prepare(replicaBacklogSql).get());
  }
  outcomes(): EventOutcome[] {
    return (
      this.driver.db.prepare("SELECT detail FROM replica_applications ORDER BY event_id").all() as {
        detail: string;
      }[]
    ).map(row => JSON.parse(row.detail) as EventOutcome);
  }
  registerPublication(input: ReplicaPublicationGroup): void {
    const group = readReplicaPublicationGroup(input, this.limits.maxDependencies);
    const manifest = canonicalJson(group);
    if (Buffer.byteLength(manifest) > this.limits.maxBytes)
      throw new Error("复制发布清单超过接纳预算");
    if (this.driver.db.inTransaction) throw new Error("复制发布清单不能在业务事务内登记");
    let verifiedStamp: string | undefined;
    this.driver.db
      .transaction(() => {
        const owned = this.#verifiedFactsStamp === this.driver.stamp();
        this.recordPublication(group);
        if (owned) verifiedStamp = this.driver.stamp();
      })
      .immediate();
    if (verifiedStamp) this.#verifiedFactsStamp = verifiedStamp;
    this.#eventWindow?.clear();
  }
  private hasUnsettledInputs(includeInbox = true): boolean {
    return Boolean(
      this.driver.db
        .prepare(
          `SELECT 1 WHERE (? AND EXISTS(SELECT 1 FROM replica_inbox WHERE status='received'))
         OR EXISTS(SELECT 1 FROM replica_applications WHERE status IN ('waiting','conflict'))
         OR EXISTS(SELECT 1 FROM replica_publication_disputes)
         OR EXISTS(SELECT 1 FROM replica_events WHERE equivocated=1)`
        )
        .get(Number(includeInbox))
    );
  }
  private isFreshPublication(members: readonly string[], fresh?: CapturedPublication): boolean {
    if (!fresh || !members.includes(fresh.eventId)) return false;
    const freshEvent = fresh.eventId;
    const db = this.driver.db;
    // 单笔新组只覆盖当前事件。未应用的收件仍由窗口核对完整后缀和组边界。
    const keepSuffix =
      members.length === 1 &&
      this.#backgroundPlan &&
      this.#eventWindow &&
      !this.#publicationReplayRequired;
    if (this.hasUnsettledInputs(!keepSuffix)) {
      if (members.length !== 1 || !this.#eventWindow || this.#publicationReplayRequired)
        return false;
      // 独立元数据不改旧组边界。等待依据、争议和冲突仍由收件规划逐项复核。
      if (fresh.metadataOnly) return true;
      if (!this.#lateEventPolicy) return false;
      const payload = db
        .prepare("SELECT payload FROM replica_events WHERE id=?")
        .pluck()
        .get(freshEvent) as Buffer | undefined;
      return (
        !!payload && this.#lateEventPolicy(this.replayEvent(readPacket(db, payload))) === "update"
      );
    }
    if (members.length === 1) return true;
    // 按最后一个成员排序，只有组内穿插的事务会因封组改变相对次序。
    const limit = Math.max(members.length, this.#eventWindow?.maxTransactions ?? 0);
    const tail = db
      .prepare(
        `SELECT e.id,e.actor,e.lamport,a.status FROM replica_events e
       LEFT JOIN replica_applications a ON a.event_id=e.id
       ORDER BY e.lamport DESC,e.actor DESC,e.sequence DESC LIMIT ?`
      )
      .all(limit + 1) as {
      id: string;
      actor: string;
      lamport: bigint;
      status: string | null;
    }[];
    if (tail[0]?.id !== freshEvent) return false;
    const selected = new Set(members);
    let remaining = selected.size;
    for (const [index, row] of tail.entries()) {
      if (index === limit || row.actor !== this.configuration.actor || row.status !== "applied")
        return false;
      if (!selected.has(row.id)) continue;
      remaining--;
      if (remaining) continue;
      const prefix = tail[index + 1];
      if (prefix && prefix.lamport >= row.lamport) return false;
      if (index + 1 === members.length) return true;
      return this.independentPublicationGaps(tail.slice(0, index + 1), selected);
    }
    return false;
  }
  private independentPublicationGaps(
    tail: readonly { id: string }[],
    selected: ReadonlySet<string>
  ) {
    const db = this.driver.db;
    const read = db.prepare("SELECT payload FROM replica_events WHERE id=?").pluck();
    const singleton = db.prepare(`SELECT 1 FROM replica_publication_members m
      WHERE m.event_id=? AND NOT EXISTS(SELECT 1 FROM replica_publication_members s
      WHERE s.publication_id=m.publication_id AND s.event_id<>m.event_id)`);
    const groupTables = new Set<string>(),
      gaps = new Set<string>();
    let budget = this.#eventWindow?.maxBytes ?? 0;
    for (const { id } of tail) {
      const grouped = selected.has(id);
      if (!grouped && !singleton.get(id)) return false;
      const bytes = readPacket(db, read.get(id) as Buffer);
      budget -= bytes.length;
      if (budget < 0) return false;
      const event = this.replayEvent(bytes);
      if (!grouped && event.dependencies.some(key => selected.has(key))) return false;
      for (const mutation of event.mutations)
        (grouped ? groupTables : gaps).add(mutation.row.table);
    }
    // 独立自然键表没有分配器或跨表校验副作用。任何未覆盖的关系仍完整重放。
    for (const name of gaps) {
      const table = replicationTable(this.profile, name);
      if (
        groupTables.has(name) ||
        table.identity !== "natural" ||
        table.chunkedBlob ||
        table.triggers.length ||
        table.foreignKeys.length ||
        table.fields.some(
          field => field.codec || field.reference || field.jsonReferences || field.codecReferences
        ) ||
        this.#constraintScope([{ table: name, key: [] }]).tables.size !== 1 ||
        this.profile.tables.some(owner =>
          owner.fields.some(field => replicaFieldReferencesTarget(field, name))
        ) ||
        [...this.#admissions.readOwners.values()].some(reads => reads.has(name))
      )
        return false;
    }
    return true;
  }
  /** 后台封组前独立计数可能在组内或组后结算。整个尾段仍须连续且没有其他待封事务。 */
  private isPendingLocalSuffix(members: readonly string[], allowGaps = true): boolean {
    if (
      this.#publicationReplayRequired ||
      this.#verifiedFactsStamp !== this.driver.stamp() ||
      !this.#eventWindow ||
      !members.length ||
      members.length > this.#eventWindow.maxTransactions ||
      this.hasUnsettledInputs()
    )
      return false;
    const state = this.state();
    if (state.actor_id !== this.configuration.actor || state.profile_hash !== this.profile.hash)
      return false;
    const selected = new Set(members);
    const limit = this.#eventWindow.maxTransactions;
    const suffix: { id: string }[] = [];
    let matched = 0;
    const tail = this.driver.db
      .prepare(
        `SELECT e.id,e.actor,e.sequence,e.lamport,a.status,p.event_id AS pending,o.event_id AS outgoing
       FROM replica_events e
       LEFT JOIN replica_applications a ON a.event_id=e.id
       LEFT JOIN replica_publication_pending p ON p.event_id=e.id
       LEFT JOIN replica_outbox o ON o.event_id=e.id
       ORDER BY e.lamport DESC,e.actor DESC,e.sequence DESC LIMIT ?`
      )
      .safeIntegers(true)
      .iterate(limit + 1) as Iterable<{
      id: string;
      actor: string;
      sequence: bigint;
      lamport: bigint;
      status: string | null;
      pending: string | null;
      outgoing: string | null;
    }>;
    let sequence = state.next_sequence;
    let clock = state.lamport + 1n;
    for (const row of tail) {
      if (
        row.lamport >= clock ||
        (sequence === state.next_sequence && row.lamport !== state.lamport)
      )
        return false;
      // 多读一行，排除成员起点与前一个事件同钟。
      if (matched === members.length) break;
      if (
        suffix.length === limit ||
        row.actor !== this.configuration.actor ||
        row.sequence !== sequence ||
        row.status !== "applied" ||
        row.outgoing !== row.id
      )
        return false;
      if (selected.has(row.id)) {
        if (row.pending !== row.id) return false;
        matched++;
      } else if (row.pending !== null) return false;
      suffix.push(row);
      sequence--;
      clock = row.lamport;
    }
    return (
      matched === members.length &&
      (suffix.length === matched ||
        (allowGaps && this.independentPublicationGaps(suffix, selected)))
    );
  }
  private independentLocalBatch(plan: PublicationPlan): boolean {
    const allowed = this.#replayByRow;
    if (
      !allowed ||
      !this.#eventWindow ||
      this.#history.hasFutureSchema ||
      plan.ready.length < 2 ||
      plan.after ||
      plan.waiting.length ||
      plan.failed.length
    )
      return false;
    const members = plan.ready.flatMap(group => group.events);
    if (!this.isPendingLocalSuffix(members, false)) return false;
    const db = this.driver.db;
    if (
      db.prepare("SELECT 1 FROM replica_publication_pending LIMIT 1 OFFSET ?").get(members.length)
    )
      return false;
    // 封组处于写事务中，只允许对小批量原件做同步核对。
    let budget = Math.min(this.#eventWindow.maxBytes, 256 * 1024);
    const load = db
      .prepare(`SELECT payload FROM replica_events WHERE id=? AND ${packetLengthSql("payload")}<=?`)
      .pluck();
    return independentPublications(plan.ready, id => {
      const packed = load.get(id, budget) as Buffer | undefined;
      if (!packed) return;
      const bytes = readPacket(db, packed);
      budget -= bytes.length;
      if (budget < 0) return;
      const event = this.replayEvent(bytes);
      if (allowed(event)) return event;
    });
  }
  private recordPublication(
    group: ReplicaPublicationGroup,
    local?: { freshEvent?: CapturedPublication }
  ): void {
    group = readReplicaPublicationGroup(group, this.limits.maxDependencies);
    const manifest = canonicalJson(group);
    if (Buffer.byteLength(manifest) > this.limits.maxBytes)
      throw new Error("复制发布清单超过接纳预算");
    const previous = this.driver.db
      .prepare("SELECT manifest FROM replica_publications WHERE id=?")
      .pluck()
      .get(group.id);
    if (previous !== undefined) {
      if (previous !== manifest) throw new PublicationConflict("复制发布组已封存，不能修改成员");
      return;
    }
    if (
      this.driver.db
        .prepare(`SELECT 1 FROM json_each(?,'$.events') j CROSS JOIN replica_publication_members m
      ON m.event_id=j.value LIMIT 1`)
        .get(manifest)
    )
      throw new PublicationConflict("复制事件已经归属其他发布组");
    const delayedSuffix = local && !local.freshEvent && this.isPendingLocalSuffix(group.events);
    this.driver.db
      .prepare("INSERT INTO replica_publications(id,manifest) VALUES(?,?)")
      .run(group.id, manifest);
    this.driver.db
      .prepare(
        "INSERT INTO replica_publication_members(event_id,publication_id) SELECT value,? FROM json_each(?,'$.events')"
      )
      .run(group.id, manifest);
    if (
      !delayedSuffix &&
      !this.isFreshPublication(group.events, local?.freshEvent) &&
      this.driver.db
        .prepare(`SELECT 1 FROM replica_publication_members m CROSS JOIN replica_applications a
        ON a.event_id=m.event_id WHERE m.publication_id=? AND a.status IN ('applied','conflict') LIMIT 1`)
        .get(group.id)
    ) {
      this.#publicationReplayRequired = true;
      this.#eventWindow?.clear();
    }
    const state = this.state();
    this.driver.db
      .prepare("UPDATE replica_state SET revision=? WHERE id='main'")
      .run(increment(state.revision));
  }
  publications(): ReplicaPublicationGroup[] {
    return (
      this.driver.db
        .prepare(
          "SELECT manifest FROM replica_publications UNION SELECT manifest FROM replica_publication_disputes ORDER BY manifest"
        )
        .all() as {
        manifest: string;
      }[]
    ).map(row =>
      readReplicaPublicationGroup(JSON.parse(row.manifest), this.limits.maxDependencies)
    );
  }
  private publicationsFor(events: readonly ReplicaEvent[]): ReplicaPublicationGroup[] {
    return (
      this.driver.db
        .prepare(
          "SELECT p.manifest FROM replica_publications p WHERE p.id IN (SELECT m.publication_id FROM json_each(?) j CROSS JOIN replica_publication_members m ON m.event_id=j.value) ORDER BY p.manifest"
        )
        .all(JSON.stringify(events.map(event => event.id))) as {
        manifest: string;
      }[]
    ).map(row =>
      readReplicaPublicationGroup(JSON.parse(row.manifest), this.limits.maxDependencies)
    );
  }
  planPublications(revision: bigint, after: string, limit: number): PublicationPlan {
    const queue = this.#publicationQueue;
    if (!queue) throw new Error("REPLICA_PLAN_INVALID");
    return this.readPlanningSnapshot(revision, () => queue.prepare(limit, after));
  }

  planPeerHorizon(input: { revision: bigint; horizon: boolean; records: boolean }) {
    return this.readPlanningSnapshot(input.revision, () => ({
      position: input.horizon
        ? readReplicaAppliedHorizon(this.driver.db, this.archiveStart()?.covered)
        : undefined,
      records: input.records ? this.peerStore().readSelection() : undefined,
    }));
  }

  private readPlanningSnapshot<T>(revision: bigint, read: () => T) {
    const db = this.driver.db;
    if (!db.readonly || this.#diagnosticRole !== "candidate")
      throw new Error("REPLICA_PLAN_INVALID");
    return db.transaction(() => {
      const state = this.state();
      if (
        state.revision !== revision ||
        state.actor_id !== this.configuration.actor ||
        state.source_id !== this.configuration.source ||
        state.epoch !== this.configuration.epoch ||
        state.profile_hash !== this.profile.hash
      )
        throw new ReplicaPlanningInputStale();
      return read();
    })();
  }

  async flushPublicationsRemote(limit = 16): Promise<PublicationFlushResult> {
    this.requireCapturedPrefix();
    const planner = this.#incrementalPlanner,
      queue = this.#publicationQueue;
    if (!queue || !planner?.publication) return this.flushPublications(limit);
    const db = this.driver.db;
    if (db.inTransaction) throw new Error("复制发布冲刷不能在业务事务内嵌套调用");
    if (!db.prepare("SELECT 1 FROM replica_publication_pending LIMIT 1").get())
      return { sealed: [], waiting: [], failed: [], pending: false, hasMore: false };
    for (let attempt = 0; ; attempt++) {
      this.assertActive();
      const stamp = this.driver.stamp(),
        base = this.planningBase ?? queue,
        revision = this.state().revision,
        after = queue.cursor;
      try {
        const plan = await planner.publication(this, base, {
          revision,
          publication: { after, limit },
        });
        return this.installPublications(limit, {
          plan,
          current: () =>
            (this.planningBase ?? queue) === base &&
            this.driver.stamp() === stamp &&
            queue.cursor === after &&
            this.state().revision === revision,
        });
      } catch (error) {
        if (!(error instanceof Error && error.message === "REPLICA_PLAN_STALE")) throw error;
        // 正文准备可能恰在封存期间提交。本机仍持有核验依据时从新水位再算一次，缺件和持续写入仍留队。
        if (attempt || queue.cursor !== after || this.#verifiedFactsStamp !== this.driver.stamp())
          return { sealed: [], waiting: [], failed: [], pending: true, hasMore: true };
      }
    }
  }

  flushPublications(limit = 16): PublicationFlushResult {
    return this.installPublications(limit);
  }
  private installPublications(
    limit: number,
    prepared?: { plan: PublicationPlan; current: () => boolean }
  ): PublicationFlushResult {
    this.requireCapturedPrefix();
    if (this.driver.db.inTransaction) throw new Error("复制发布冲刷不能在业务事务内嵌套调用");
    const queue = this.#publicationQueue;
    if (!queue) {
      if (this.driver.db.prepare("SELECT 1 FROM replica_publication_pending LIMIT 1").get())
        throw new Error("宿主尚未提供原数据的发布策略，待发送修改已保留");
      return { sealed: [], waiting: [], failed: [], hasMore: false, pending: false };
    }
    const committedChanges = prepared
      ? undefined
      : (this.driver.db
          .prepare("SELECT total_changes()")
          .safeIntegers(true)
          .pluck()
          .get() as bigint);
    let independent = false;
    let verifiedStamp: string | undefined;
    const install = this.driver.db.transaction(() => {
      if (prepared && !prepared.current()) throw new ReplicaPlanningInputStale();
      const owned = this.#verifiedFactsStamp === this.driver.stamp();
      const plan =
        prepared?.plan ??
        queue.prepare(limit, queue.cursor, undefined, undefined, committedChanges);
      // 逐组封存会改变连接水位，必须在第一组落库前核对完整尾段。
      if (owned) {
        try {
          independent = this.independentLocalBatch(plan);
        } catch {
          // 取不到独立性证明时，仍由逐组封存决定是否需要重放。
          independent = false;
        }
      }
      const result = queue.install(plan);
      independent &&=
        result.sealed.length === plan.ready.length && !result.pending && !result.failed.length;
      if (owned) verifiedStamp = this.driver.stamp();
      return result;
    });
    const result =
      prepared && !prepared.plan.ready.length && !prepared.plan.failed.length
        ? install()
        : install.immediate();
    if (independent) {
      // 原子提交成功后只撤销本批逐组封存的重放要求，不再沿用封组前的单笔边界。
      this.#publicationReplayRequired = false;
      this.#eventWindow?.clear();
    }
    if (verifiedStamp) this.#verifiedFactsStamp = verifiedStamp;
    return result;
  }
  async receive(bytes: Uint8Array, sourceProtocolEpoch?: number): Promise<ReceiveStatus> {
    const [status] = await this.receiveFrames([bytes], sourceProtocolEpoch);
    return status;
  }
  private decodeReceipt(payload: Buffer, sourceProtocolEpoch?: number) {
    let event: ReplicaEvent | undefined,
      originalEvent: ReplicaEvent | undefined,
      group: ReplicaPublicationGroup | undefined,
      eventPayload = payload,
      status: "known" | "incompatible" | "invalid" = "known",
      detail: string | null = null;
    try {
      const originalProfile = this.#history.frameProfile(payload);
      if (
        this.protocolEpoch === sourceProtocolEpoch ||
        this.compatibleReadEpochs.includes(sourceProtocolEpoch ?? 1)
      ) {
        validateReplicaFieldWire(payload);
      }
      const decoded = this.readStoredFrame(payload, originalProfile, sourceProtocolEpoch);
      const original = decoded.event;
      group = decoded.group;
      originalEvent = original;
      eventPayload = Buffer.from(decoded.eventBytes);
      event = this.#history.convert(original, this.limits);
      if (event.source !== this.configuration.source || event.epoch !== this.configuration.epoch)
        throw new Error("复制包属于其他资料库或分支");
      this.#validateIncoming?.(event);
    } catch (error) {
      if (error instanceof Error && error.message === "REPLICA_FIELD_PENDING") throw error;
      status = error instanceof UnsupportedReplicaProtocol ? "incompatible" : "invalid";
      detail = error instanceof Error ? error.message : String(error);
    }
    return { status, detail, event, originalEvent, eventPayload, group };
  }

  private persistReceipt(
    payload: Buffer,
    encoding: string,
    input: ReturnType<ReplicaStore["decodeReceipt"]>
  ) {
    const { status, detail, event, originalEvent, eventPayload, group } = input;
    const archive = this.archiveStart();
    if (archive && event) {
      if (coveredEvent(archive.covered, event.id) || BigInt(event.clock) <= BigInt(archive.clock)) {
        if (this.knownEncodings([encoding]).length) return { status };
        throw new Error("REPLICA_ARCHIVE_INVALID: 输入早于已核验基线");
      }
      if (group?.events.some(id => coveredEvent(archive.covered, id)))
        throw new Error("REPLICA_ARCHIVE_INVALID: 发布组跨越归档边界");
    }
    this.driver.db
      .prepare(
        "INSERT OR IGNORE INTO replica_inbox(encoding_id,payload,event_id,status,detail) VALUES(?,?,?,?,?)"
      )
      .run(encoding, payload, event?.id ?? null, status, detail);
    if (status !== "known" || !event) {
      if (status !== "known")
        this.driver.db
          .prepare(
            "UPDATE replica_inbox SET status=?,detail=? WHERE encoding_id=? AND status IN('invalid','incompatible') AND (status IS NOT ? OR detail IS NOT ?)"
          )
          .run(status, detail, encoding, status, detail);
      return { status };
    }
    if (group) {
      try {
        this.driver.db.transaction(() => this.recordPublication(group))();
      } catch (error) {
        if (!(error instanceof PublicationConflict)) throw error;
        // 规范片段仍可转发；规划时隔离全部相连声明，不能让到达顺序决定赢家。
        const added = this.driver.db
          .prepare("INSERT OR IGNORE INTO replica_publication_disputes(manifest) VALUES(?)")
          .run(canonicalJson(group));
        if (added.changes) {
          this.#publicationReplayRequired = true;
          const state = this.state();
          this.driver.db
            .prepare("UPDATE replica_state SET revision=? WHERE id='main'")
            .run(increment(state.revision));
          this.#eventWindow?.clear();
        }
      }
    }
    this.driver.db
      .prepare(
        "UPDATE replica_inbox SET event_id=?,status=CASE WHEN status IN('invalid','incompatible') THEN 'known' ELSE status END,detail=NULL WHERE encoding_id=? AND (event_id IS NOT ? OR status IN('invalid','incompatible') OR detail IS NOT NULL)"
      )
      .run(event.id, encoding, event.id);
    const previous = this.driver.db
      .prepare("SELECT payload,equivocated FROM replica_events WHERE id=?")
      .get(event.id) as
      | {
          payload: Buffer;
          equivocated: bigint;
        }
      | undefined;
    const state = this.state();
    let changed = false;
    let appendedRevision: bigint | undefined;
    if (previous) {
      if (
        !sameBytes(readPacket(this.driver.db, previous.payload), eventPayload) &&
        !previous.equivocated
      ) {
        this.driver.db.prepare("UPDATE replica_events SET equivocated=1 WHERE id=?").run(event.id);
        changed = true;
      }
    } else {
      this.driver.db
        .prepare("INSERT INTO replica_events(id,actor,sequence,lamport,payload) VALUES(?,?,?,?,?)")
        .run(event.id, event.actor, BigInt(event.sequence), BigInt(event.clock), eventPayload);
      changed = true;
      appendedRevision = increment(state.revision);
    }
    if (changed)
      this.driver.db
        .prepare("UPDATE replica_inbox SET status='received' WHERE encoding_id=?")
        .run(encoding);
    if (changed && !previous && originalEvent)
      this.#unknownState?.retain(originalEvent, eventPayload);
    const ownSequence =
      event.actor === state.actor_id ? BigInt(event.sequence) : state.next_sequence;
    const nextSequence = ownSequence > state.next_sequence ? ownSequence : state.next_sequence;
    if (changed || BigInt(event.clock) > state.lamport || nextSequence > state.next_sequence)
      this.driver.db
        .prepare("UPDATE replica_state SET next_sequence=?,lamport=?,revision=? WHERE id='main'")
        .run(
          nextSequence,
          BigInt(event.clock) > state.lamport ? BigInt(event.clock) : state.lamport,
          increment(state.revision)
        );
    return {
      status,
      appended:
        appendedRevision === undefined
          ? undefined
          : { actor: event.actor, revision: appendedRevision, grouped: !!group },
      received: changed
        ? {
            packageHash: encoding,
            eventHash: replicaDiagnosticId(event.id),
            tables: [...new Set(event.mutations.map(mutation => mutation.row.table))],
            count: event.mutations.length,
          }
        : undefined,
    };
  }

  private async receiveFrames(frames: readonly Uint8Array[], sourceProtocolEpoch?: number) {
    if (this.#deferredUpgrade) throw new Error("REPLICA_CAPTURE_PENDING: 同步规则升级中");
    const receivedAt = Date.now();
    const packets = frames.map(bytes => {
      if (bytes.length > this.limits.maxBytes) throw new Error("复制输入超过接纳预算");
      const payload = Buffer.from(bytes);
      return { payload, encoding: bytesHash(payload) };
    });
    while (this.#installing) {
      await this.#installing;
      this.assertActive();
    }
    // 普通帧在写锁外解码。分片引用展开后可能远超传输预算，批内按需逐个读取并释放。
    const decoded = packets.map(({ payload }) =>
      packets.length > 1 && containsReplicaFieldMarker(payload)
        ? undefined
        : this.decodeReceipt(payload, sourceProtocolEpoch)
    );
    const db = this.driver.db;
    const beforeReceipt = this.driver.stamp();
    let verifiedStamp: string | undefined;
    const results = db
      .transaction(() => {
        const owned = this.#verifiedFactsStamp === this.driver.stamp();
        const saved = packets.map(({ payload, encoding }, index) =>
          this.persistReceipt(
            payload,
            encoding,
            decoded[index] ?? this.decodeReceipt(payload, sourceProtocolEpoch)
          )
        );
        if (owned) verifiedStamp = this.driver.stamp();
        return saved;
      })
      .immediate();
    if (verifiedStamp) {
      this.#verifiedFactsStamp = verifiedStamp;
      if (!db.inTransaction) this.#peers?.advanceFacts(beforeReceipt, verifiedStamp);
      // 只接续整批明确追加的来源。重复、分叉或无效输入混入时从库中重读水位。
      const horizon = this.#peerHorizon;
      const appended = results.flatMap(item => (item.appended ? [item.appended] : []));
      const last = appended.at(-1);
      if (
        last &&
        appended.length === results.length &&
        !db.inTransaction &&
        horizon?.stamp === beforeReceipt &&
        !this.#publicationReplayRequired &&
        (horizon.appendedCount ?? 0) + appended.length <= 128 &&
        (!appended.some(item => item.grouped) ||
          !db.prepare("SELECT 1 FROM replica_applications WHERE status='conflict' LIMIT 1").get())
      ) {
        horizon.checked = undefined;
        for (const item of appended) (horizon.appendedActors ??= new Set()).add(item.actor);
        horizon.appendedCount = (horizon.appendedCount ?? 0) + appended.length;
        horizon.stamp = verifiedStamp;
        horizon.revision = last.revision;
      }
      // 新原件与 received 同事务写入。歧义标志仍需在每次规划时检查。
      if (this.#ledger?.stamp === beforeReceipt && !this.driver.db.inTransaction)
        this.#ledger.stamp = verifiedStamp;
      // 收件只延续物化事实证明。待接纳输入仍须重放，不能推进已协调水位。
      if (
        this.#pageSession &&
        !this.#publicationReplayRequired &&
        (beforeReceipt === this.#reconciledStamp || beforeReceipt === this.#cleanMetadataStamp)
      )
        this.#cleanMetadataStamp = verifiedStamp;
    }
    if (verifiedStamp && !db.inTransaction && results.some(item => item.received))
      this.#backgroundVerification?.received?.(this);
    for (const { received } of results)
      if (received)
        this.diagnostics.emit("transport", "transaction", {
          role: this.#diagnosticRole,
          ...received,
          durationMs: Date.now() - receivedAt,
        });
    return results.map(item => item.status);
  }
  schemaMaterial(): Promise<Uint8Array> {
    return encodeReplicaProfileMaterial(this.profile);
  }
  private peerStore(): ReplicaPeers {
    if (!this.#peers) throw new Error("REPLICA_PEER_UNAVAILABLE");
    return this.#peers;
  }
  // 传输确认与设备水位不改变收件或发布分组，只有原连接已经协调的前值可接续。
  private receiptMutation<T>(body: () => T): T {
    return this.metadataMutation(body, "receipt");
  }
  private metadataMutation<T>(body: () => T, kind?: "receipt"): T {
    if (this.#installing) throw new Error("REPLICA_PLAN_STALE: 收件正在安装，保留原输入重试");
    const before = this.driver.stamp();
    const db = this.driver.db;
    let confirmImage: ((stamp: string) => void) | undefined;
    let result: T;
    if (
      kind === "receipt" &&
      this.#backgroundVerification?.stageCommit &&
      !db.inTransaction &&
      before === this.#verifiedFactsStamp &&
      before === this.#reconciledStamp
    ) {
      result = this.peerStore().commitReceipt(() => {
        if (this.driver.stamp() !== before)
          throw new Error("REPLICA_PLAN_STALE: 写入回执前资料库已变化，请重试");
        const value = body();
        confirmImage = this.stageCommitImage(before);
        return value;
      });
    } else result = body();
    // 水位回执可能晚于下一笔编辑。只接续同一连接的捕获起点，开库页证明仍须按原映像核验。
    const base = this.#capturedBase;
    if (kind === "receipt" && base?.stamp === before && !base.proof && !db.inTransaction) {
      const after = this.driver.stamp();
      if (
        before !== after &&
        this.driver.stampChange?.(before, after) === "connection-changes" &&
        !db
          .prepare(`SELECT 1 FROM (
          SELECT tbl_name FROM main.sqlite_schema WHERE type='trigger'
          UNION ALL SELECT tbl_name FROM temp.sqlite_schema WHERE type='trigger'
        ) WHERE tbl_name COLLATE NOCASE IN ('replica_peer_records','replica_peer_counter','replica_state')`)
          .get()
      )
        base.stamp = after;
    }
    if (before === this.#verifiedFactsStamp) {
      this.#verifiedFactsStamp = this.driver.stamp();
      if (
        !this.driver.db.inTransaction &&
        (!this.driver.stampChange ||
          this.driver.stampChange(before, this.#verifiedFactsStamp) === "connection-changes")
      ) {
        if (kind === "receipt" && this.driver.stampChange && before === this.#reconciledStamp) {
          this.#reconciledStamp = this.#verifiedFactsStamp;
          confirmImage?.(this.#verifiedFactsStamp);
        }
        this.#peers?.advanceFacts(before, this.#verifiedFactsStamp);
        if (this.#peerHorizon?.stamp === before) this.#peerHorizon.stamp = this.#verifiedFactsStamp;
        if (this.#ledger?.stamp === before) this.#ledger.stamp = this.#verifiedFactsStamp;
      }
      if (
        this.#pageSession &&
        (before === this.#reconciledStamp || before === this.#cleanMetadataStamp)
      )
        this.#cleanMetadataStamp = this.#verifiedFactsStamp;
    }
    return result;
  }
  retirement(): string | undefined {
    return replicaActorRetirement(this.driver.db, this.configuration);
  }
  replaceActor(input: {
    intent: ReplicaActorReplacement;
    expected: string;
    generation: string;
    rebind?: (database: Database.Database, currentActor: string) => void;
  }) {
    const result = this.metadataMutation(() =>
      replaceReplicaActor(
        this.driver,
        {
          ...this.configuration,
          profile: this.profile.hash,
          generation: input.generation,
          protocolEpoch: this.protocolEpoch ?? 0,
        },
        input
      )
    );
    if (result !== "stale" && this.configuration.actor !== input.intent.actor) {
      this.#configuration = { ...this.configuration, actor: input.intent.actor };
      this.#peers = new ReplicaPeers(this.driver, this.configuration);
      this.diagnostics.setActor(input.intent.actor);
    }
    return result;
  }
  rebuildRollupPage(input: RollupFrameRequest) {
    this.requireCapturedPrefix();
    return rebuildRollupPage(this.driver.db, input);
  }
  private storedRollupReceipt() {
    const saved = this.driver.db
      .prepare("SELECT manifest_hash,manifest FROM replica_rollup_state WHERE id='main'")
      .get() as
      | {
          manifest_hash: string;
          manifest: Uint8Array;
        }
      | undefined;
    if (!saved) return undefined;
    const manifest = decodeReplicaRollupManifest(saved.manifest, {
      ...this.configuration,
      protocolEpoch: this.protocolEpoch ?? 0,
      id: saved.manifest_hash,
      compatibleReadEpochs: this.compatibleReadEpochs,
    });
    if (
      canonicalJson(manifest.original) !==
      canonicalJson({ ...readReplicaCheckpointIdentity(this.state().checkpoint), rows: [] })
    )
      throw new Error("REPLICA_ROLLUP_INVALID: 本机接纳原基线不符，原材料保留");
    return { id: saved.manifest_hash, manifest, bytes: saved.manifest };
  }
  // 轻量确认只对本机、本目标和当前结构有效，不能覆盖用于恢复的完整接纳回执。
  private coveredRollup(target?: string) {
    if (!target) return;
    const checkpoint = this.state().checkpoint;
    const value = readObject(JSON.parse(decodeUtf8(checkpoint))).rollupCoverage;
    if (!value || typeof value !== "object") return;
    const { id, manifest, binding } = value as Record<string, unknown>;
    if (
      typeof id !== "string" ||
      typeof manifest !== "string" ||
      binding !== bytesHash(encodeUtf8(canonicalJson([target, this.configuration.actor, id])))
    )
      return;
    try {
      const bytes = encodeUtf8(manifest);
      const parsed = readReplicaRollupWitness(
        { id, manifest },
        { ...this.configuration, profile: this.profile.hash, protocolEpoch: this.protocolEpoch }
      );
      if (
        canonicalJson(parsed.original) !==
        canonicalJson({ ...readReplicaCheckpointIdentity(checkpoint), rows: [] })
      )
        return;
      return { id, manifest: parsed, bytes };
    } catch {
      return;
    }
  }
  private indexedRollup(id: string, manifest: ReplicaRollupManifest) {
    const expected = manifest.parts.reduce(
      (sum, part) => (part.kind === "frames" ? sum + part.items : sum),
      0
    );
    const indexed = this.driver.db
      .prepare("SELECT COUNT(*) FROM replica_rollup_frames WHERE manifest_hash=?")
      .pluck()
      .get(Buffer.from(id, "hex"));
    return Number(indexed) === expected;
  }
  private activeCoverage(target?: string) {
    const covered = this.coveredRollup(target);
    // 旧版完整接纳后会替换原包索引，但会原样保留它不认识的检查点扩展。
    if (!covered || !this.indexedRollup(covered.id, covered.manifest)) return;
    if (
      this.driver.db
        .prepare("SELECT 1 FROM replica_rollup_state WHERE id='main' AND manifest_hash=?")
        .get(covered.id)
    )
      return;
    return covered;
  }
  rollupReceipt(options?: RollupReceiptOptions): ReplicaRollupWitness | undefined {
    const covered = this.activeCoverage(options?.coverageTarget);
    const saved = covered ?? this.storedRollupReceipt();
    if (!saved || saved.manifest.protocolEpoch !== this.protocolEpoch) return;
    // 加入时导入的回执证明原包已应用，但本机可能尚未建立防止重复上传的索引。
    if (!covered && options?.requireFrameIndex && !this.indexedRollup(saved.id, saved.manifest))
      return;
    return { id: saved.id, manifest: decodeUtf8(saved.bytes) };
  }
  indexRollupPart(input: {
    witness: ReplicaRollupWitness;
    part: ReplicaRollupPart;
    bytes: Uint8Array;
  }): void {
    const manifest = decodeReplicaRollupManifest(encodeUtf8(input.witness.manifest), {
      ...this.configuration,
      protocolEpoch: this.protocolEpoch ?? 0,
      compatibleReadEpochs: this.compatibleReadEpochs,
      id: input.witness.id,
    });
    if (
      input.part.kind !== "frames" ||
      !manifest.parts.some(part => canonicalJson(part) === canonicalJson(input.part))
    )
      throw new Error("REPLICA_ROLLUP_INVALID: 原包页不属于清单");
    const hashes = readReplicaRollupPage(input.bytes, input.part).map(bytes =>
      Buffer.from(bytesHash(bytes), "hex")
    );
    this.metadataMutation(() =>
      this.driver.db
        .transaction(() => {
          const insert = this.driver.db.prepare(
              "INSERT OR IGNORE INTO replica_rollup_frames VALUES(?,?)"
            ),
            id = Buffer.from(input.witness.id, "hex");
          for (const hash of hashes) insert.run(id, hash);
        })
        .immediate()
    );
  }
  archivedEncodings(input: { id: string; hashes: readonly string[] }): readonly string[] {
    if (
      !/^[a-f0-9]{64}$/.test(input.id) ||
      input.hashes.length > 512 ||
      input.hashes.some(hash => !/^[a-f0-9]{64}$/.test(hash))
    )
      throw new Error("REPLICA_ROLLUP_INVALID: 原包查询范围无效");
    if (!input.hashes.length) return [];
    return (
      this.driver.db
        .prepare(
          `SELECT hex(encoding_hash) AS hash FROM replica_rollup_frames WHERE manifest_hash=? AND encoding_hash IN(${input.hashes.map(() => "?").join(",")})`
        )
        .all(
          Buffer.from(input.id, "hex"),
          ...input.hashes.map(hash => Buffer.from(hash, "hex"))
        ) as {
        hash: string;
      }[]
    ).map(row => row.hash.toLowerCase());
  }
  adoptRollup(input: RollupAdoption): void {
    const { witness, schemaRevision } = input;
    const manifest = readReplicaRollupWitness(witness, {
      ...this.configuration,
      profile: this.profile.hash,
      protocolEpoch: this.protocolEpoch,
    });
    if (!Number.isSafeInteger(schemaRevision) || manifest.schemaRevision > schemaRevision)
      throw new Error("REPLICA_PROFILE_CHANGED: 滚动接纳要求更新软件");
    this.assertActive();
    if (!this.#backgroundVerification) this.reconcile();
    this.metadataMutation(() =>
      this.driver.db
        .transaction(() => {
          if (
            this.#backgroundVerification &&
            (this.#reconciledStamp !== this.driver.stamp() ||
              this.#peerHorizon?.stamp !== this.#reconciledStamp)
          ) {
            this.#onReconcileNeeded?.();
            throw new Error("REPLICA_ROLLUP_WAITING: 规划后水位变化，保留接纳回执");
          }
          const position = this.peerPosition();
          if (
            canonicalJson(manifest.original) !==
            canonicalJson({ ...readReplicaCheckpointIdentity(this.state().checkpoint), rows: [] })
          )
            throw new Error("REPLICA_ROLLUP_INVALID: 原基线不符，原输入保留");
          if (!position.settled || !replicaVectorCovers(position.applied, manifest.covered))
            throw new Error("REPLICA_ROLLUP_WAITING: 原包尚未连续应用，接纳回执保留原状态");
          const saved = this.storedRollupReceipt();
          const target = input.coverageTarget;
          const covered = this.coveredRollup(target);
          for (const previous of [saved, covered])
            if (previous && !replicaVectorCovers(manifest.covered, previous.manifest.covered))
              throw new Error("REPLICA_ROLLUP_WAITING: 接纳水位不能倒退或丢失并发输入");
          const header = readObject(JSON.parse(decodeUtf8(this.state().checkpoint)));
          const updateCoverage = !!target || header.rollupCoverage !== undefined;
          if (target) {
            if (
              !Array.isArray(header.rows) ||
              header.rows.length ||
              !this.indexedRollup(witness.id, manifest)
            )
              throw new Error("REPLICA_ROLLUP_WAITING: 原包索引不完整");
            if (covered?.id === witness.id) return;
            header.rollupCoverage = {
              id: witness.id,
              manifest: witness.manifest,
              binding: bytesHash(
                encodeUtf8(canonicalJson([target, this.configuration.actor, witness.id]))
              ),
            };
          } else {
            if (saved?.id === witness.id && !header.rollupCoverage) return;
            delete header.rollupCoverage;
          }
          if (updateCoverage)
            this.driver.db
              .prepare("UPDATE replica_state SET checkpoint=? WHERE id='main'")
              .run(encodeUtf8(canonicalJson(header)));
          if (!target)
            this.driver.db
              .prepare(
                "INSERT INTO replica_rollup_state VALUES('main',?,?) ON CONFLICT(id) DO UPDATE SET manifest_hash=excluded.manifest_hash,manifest=excluded.manifest"
              )
              .run(witness.id, Buffer.from(witness.manifest));
          this.driver.db
            .prepare("DELETE FROM replica_rollup_frames WHERE manifest_hash<>?")
            .run(Buffer.from(witness.id, "hex"));
        })
        .immediate()
    );
  }
  localSequence(): string {
    return this.state().next_sequence.toString();
  }
  async preparePeerHorizon(only?: "records"): Promise<void> {
    if (!only) return this.readPeerHorizon();
    try {
      await this.readPeerHorizon(only);
    } catch (error) {
      // 仅设备声明的只读选择与本机写入相撞时，放弃旧结果，按当前连接重读一次，避免整轮网络退避。
      if (!(error instanceof Error && error.message === "REPLICA_PLAN_STALE")) throw error;
      await this.readPeerHorizon(only);
    }
  }
  private async readPeerHorizon(only?: "records"): Promise<void> {
    const planner = this.#incrementalPlanner;
    if (!this.#backgroundVerification || !planner?.horizon) return;
    this.assertActive();
    const stamp = this.driver.stamp();
    if (this.driver.db.inTransaction) throw new Error("REPLICA_TRANSACTION_ACTIVE");
    const { revision, profile_hash: profile } = this.state();
    const horizon =
      !only &&
      (this.#peerHorizon?.stamp !== stamp ||
        this.#peerHorizon.revision !== revision ||
        this.#peerHorizon.profile !== profile);
    const records = !this.peerStore().hasSelection(stamp);
    if (!horizon && !records) return;
    // 水位查询从独立只读快照取数，不消费排队中的事实变化，沿用同一捕获线程。
    const mirror =
      this.planningBase ?? (this.#capturedBase?.stamp === stamp ? this.#capturedBase.mirror : this);
    const result = await planner.horizon(this, mirror, {
      revision,
      horizon,
      records,
    });
    this.assertActive();
    if (this.driver.stamp() !== stamp || this.driver.db.inTransaction)
      throw new Error("REPLICA_PLAN_STALE");
    if (result.position) this.#peerHorizon = { stamp, revision, profile, value: result.position };
    if (result.records) this.peerStore().acceptSelection(stamp, result.records);
  }
  async preparePagePeers(read: Parameters<typeof readCompletePageHorizon>[2]): Promise<void> {
    if (!this.#pageSession || !this.driver.pages) return;
    await this.peerStore().preparePageRecords(read);
    this.#pageSession.check();
  }
  async preparePageHorizon(read: Parameters<typeof readCompletePageHorizon>[2]): Promise<void> {
    if (!this.#pageSession || !this.driver.pages) return;
    if (this.archiveStart()) return;
    const stamp = this.driver.stamp();
    const { revision, profile_hash: profile } = this.state();
    if (
      this.#peerHorizon?.stamp === stamp &&
      this.#peerHorizon.revision === revision &&
      this.#peerHorizon.profile === profile
    )
      return;
    const value = await readCompletePageHorizon(this.driver.db, revision, read);
    this.#pageSession.check();
    if (value && this.driver.stamp() === stamp && this.driver.pages.valid())
      this.#peerHorizon = { stamp, revision, profile, value };
  }
  peerPosition(): ReplicaPeerPosition {
    const stamp = this.driver.stamp();
    const state = this.state();
    let horizon = this.#peerHorizon;
    if (
      horizon?.stamp !== stamp ||
      horizon.revision !== state.revision ||
      horizon.profile !== state.profile_hash
    ) {
      if (this.#backgroundVerification && this.#incrementalPlanner?.horizon)
        throw new Error("REPLICA_PLAN_STALE: 设备水位需要重新核对");
      horizon = {
        stamp,
        revision: state.revision,
        profile: state.profile_hash,
        value: readReplicaAppliedHorizon(this.driver.db, this.archiveStart()?.covered),
      };
      if (!this.driver.db.inTransaction && this.driver.stamp() === stamp)
        this.#peerHorizon = horizon;
    }
    let value = horizon.value;
    if (horizon.appendedActors) {
      value =
        horizon.checked ??
        readReplicaAppliedHorizon(
          this.driver.db,
          value.applied,
          horizon.appendedActors,
          !value.complete
        );
      if (!this.driver.db.inTransaction && this.driver.stamp() === stamp) {
        if (value.complete || this.#reconciledStamp === stamp)
          this.#peerHorizon = {
            stamp,
            revision: state.revision,
            profile: state.profile_hash,
            value,
          };
        else horizon.checked = value;
      }
    }
    const { applied, complete } = value;
    const backlog = this.backlog();
    const pending = this.driver.db
      .prepare(
        "SELECT EXISTS(SELECT 1 FROM replica_capture_batches) OR EXISTS(SELECT 1 FROM replica_publication_pending) OR EXISTS(SELECT 1 FROM replica_publication_disputes) OR EXISTS(SELECT 1 FROM replica_unknown_state)"
      )
      .pluck()
      .get();
    return {
      localSequence: state.next_sequence.toString(),
      applied: { ...applied, [this.configuration.actor]: applied[this.configuration.actor] ?? "0" },
      settled:
        complete &&
        !pending &&
        !this.#history.hasFutureSchema &&
        !backlog.waiting &&
        !backlog.incompatible &&
        !backlog.invalid &&
        state.next_sequence.toString() === (applied[this.configuration.actor] ?? "0"),
    };
  }
  preparePeerWatermark(input: {
    deviceName?: string;
    schemaRevision: number;
    publishedSequence?: string;
    coverageTarget?: string;
    now: number;
  }): Uint8Array {
    const position = this.peerPosition();
    const covered = this.activeCoverage(input.coverageTarget);
    const receipt = covered ?? (this.protocolEpoch ? this.storedRollupReceipt() : undefined);
    const manifest = receipt?.manifest;
    return this.receiptMutation(() =>
      this.peerStore().watermark(
        {
          name: input.deviceName ?? this.#getDeviceName?.() ?? "Tau",
          protocolEpoch: this.protocolEpoch ?? 0,
          schemaRevision: input.schemaRevision,
          profile: this.profile.hash,
          checkpoint: this.originalCheckpointIdentity().id,
          applied: position.applied,
          settled: position.settled && input.publishedSequence === position.localSequence,
          ...(receipt &&
          manifest?.protocolEpoch === this.protocolEpoch &&
          manifest.current.profile === this.profile.hash &&
          replicaVectorCovers(position.applied, manifest.covered)
            ? { rollup: covered ? rollupCoverageId(receipt.id) : receipt.id }
            : {}),
        },
        input.now
      )
    );
  }
  peerView(mode?: "maintenance"): ReplicaPeerView {
    return this.peerStore().view(mode);
  }
  peerRecords(): readonly Uint8Array[] {
    return this.peerStore().outgoing();
  }
  knownPeerRecords(hashes: readonly string[]) {
    return this.peerStore().known(hashes);
  }
  receivePeer(bytes: Uint8Array): "known" | "invalid" {
    // 设备声明只更新设备记录和计数器，回送水位不能撤销已完成的业务协调。
    return this.receiptMutation(() => this.peerStore().receive(bytes));
  }
  confirmPeer(digest: string): void {
    this.receiptMutation(() => this.peerStore().confirm(digest));
  }
  retirePeer(actor: string): Uint8Array {
    return this.metadataMutation(() => this.peerStore().retire(actor, Date.now()));
  }
  acceptSchema(input: ReplicaSchemaAnnouncement): void {
    if (!this.#unknownState)
      throw new UnsupportedReplicaProtocol("REPLICA_PROTOCOL_EPOCH_UNSUPPORTED");
    const before = this.driver.stamp();
    this.#unknownState.accept(input);
    const after = this.driver.stamp();
    if (before !== after) this.#rejected = { after: 0n, exhausted: false };
    if (this.#verifiedFactsStamp === before) this.#verifiedFactsStamp = after;
  }
  async retryRejectedInputs(mode: ReplicaInputRetryMode = "continue"): Promise<ReplicaInputRetry> {
    if (this.driver.db.inTransaction) throw new Error("旧收件接纳不能嵌套业务事务");
    // 同一规则下自动轮询只复核新增原件。手动重试接续未读页，已到尾时从头复查。
    if (mode === "restart" || (mode === "manual" && this.#rejected.exhausted))
      this.#rejected = { after: 0n, exhausted: false };
    const cursor = this.#rejected;
    const headers = this.driver.db
      .prepare(`SELECT rowid AS position,length(payload) AS bytes,encoding_id FROM replica_inbox
        WHERE status='invalid' AND rowid>?
        UNION ALL SELECT rowid,length(payload),encoding_id FROM replica_inbox
        WHERE status='incompatible' AND rowid>?
        ORDER BY position LIMIT 65`)
      .all(cursor.after, cursor.after) as {
      position: bigint;
      bytes: bigint;
      encoding_id: string;
    }[];
    cursor.exhausted = false;
    const rejected: RejectedInput[] = [];
    let consumed = 0,
      recovered = 0;
    for (const header of headers.slice(0, 64)) {
      const length = Number(header.bytes);
      if (length <= this.limits.maxBytes) {
        if (consumed && consumed + length > this.limits.maxBytes)
          return { recovered, rejected, more: true };
        const bytes = this.driver.db
          .prepare(
            "SELECT payload FROM replica_inbox WHERE rowid=? AND encoding_id=? AND status IN('invalid','incompatible') AND length(payload)<=?"
          )
          .pluck()
          .get(header.position, header.encoding_id, this.limits.maxBytes) as Buffer | undefined;
        if (bytes) consumed += bytes.length;
        // 本机留存的原件必须仍与接收时的内容地址一致，不能按新地址引入另一条事实。
        if (bytes && bytesHash(bytes) !== header.encoding_id)
          rejected.push({ reason: "input-hash-mismatch" });
        else if (bytes) {
          const outcome = await this.receive(bytes);
          if (outcome === "known") recovered++;
          else
            rejected.push(
              outcome === "incompatible"
                ? describeRejectedInput(bytes, this.configuration)
                : { reason: "invalid-input" }
            );
        }
      } else rejected.push({ reason: "invalid-input" });
      cursor.after = header.position;
    }
    cursor.exhausted = headers.length <= 64;
    return { recovered, rejected, more: !cursor.exhausted };
  }
  private ensureReferenceIndex(target: string | boolean = this.#history.hasFutureSchema) {
    if (!this.#referenceIndex || this.state().profile_hash !== this.profile.hash) return;
    const prepare = this.#backgroundVerification?.references;
    if (prepare) {
      if (this.#referenceIndex.needs(target)) return this.buildReferenceIndex(target, prepare);
      return;
    }
    const owned = this.#verifiedFactsStamp === this.driver.stamp();
    this.#referenceIndex.ensure(table => this.logicalRowPages(table), target);
    if (owned) this.#verifiedFactsStamp = this.driver.stamp();
  }

  private async buildReferenceIndex(
    target: string | boolean,
    prepare: NonNullable<NonNullable<ReplicaStoreOptions["backgroundVerification"]>["references"]>
  ) {
    this.assertActive();
    const stamp = this.driver.stamp();
    let release: (() => void) | undefined;
    try {
      await prepare(this, target, () => {
        this.assertActive();
        if (
          this.#installing ||
          this.driver.db.inTransaction ||
          this.driver.stamp() !== stamp ||
          this.#temporaryFactShadows.get(...this.profile.tables.map(table => table.name))
        )
          throw new Error("REPLICA_PLAN_STALE");
        this.#installing = new Promise<void>(resolve => {
          release = resolve;
        });
      });
      this.assertActive();
      if (!release || this.#referenceIndex?.needs(target)) throw new Error("REPLICA_PLAN_STALE");
      // 独立连接写入会推进 data_version，不能替其他可能的外部提交签发事实证明。
      this.#incrementalPlanner?.reset();
    } finally {
      if (release) {
        this.#installing = undefined;
        release();
      }
    }
  }
  prepare(beforeFull?: () => void): PreparedReplicaPlan {
    return this.prepareReplay({ beforeFull });
  }
  private prepareReplay(full: FullReplayOptions): PreparedReplicaPlan {
    this.requireLocalPlanning();
    if (!this.driver.db.readonly) this.ensureReferenceIndex();
    if (
      !full.beforeFull &&
      this.#localReplayBaseline &&
      this.#publicationReplayRequired &&
      this.driver.db.prepare("SELECT 1 FROM replica_publications LIMIT 1").get() &&
      !this.#applyingMaintenance &&
      !this.#upgradeProgress
    ) {
      let cache: string | undefined;
      try {
        cache = this.#localReplayBaseline();
      } catch {
        /* 缓存不可读时保留原路径。 */
      }
      const token = cache && this.localReplayPlan(cache);
      if (token) return token;
    }
    const prepare = () => {
      try {
        return this.prepareOnce(true, undefined, false, full);
      } catch (error) {
        if (error instanceof FactCaptureRequired)
          return this.prepareOnce(false, undefined, false, full);
        if (!(error instanceof EventWindowFallback)) throw error;
        this.#eventWindow?.clear();
        this.#replay.fallbacks++;
        return this.prepareOnce(false, undefined, false, full);
      }
    };
    try {
      return prepare();
    } catch (error) {
      if (!(error instanceof LocalAdoptionRequired)) throw error;
      this.#eventWindow?.clear();
      return this.prepareOnce(false, error.adoption, false, full);
    }
  }
  get pageContextChanged() {
    return !!this.#pageSession && this.#pageSession.scope() !== this.#pageScope;
  }
  private pageVerification() {
    const session = this.#pageSession;
    if (!session || this.pageContextChanged) return;
    const proof = pageVerifications.get(session);
    return proof?.scope === canonicalJson([this.configuration, this.profile.hash, this.#pageScope])
      ? proof
      : undefined;
  }
  get verifiedPageToken() {
    return this.pageVerification()?.token;
  }
  static forkCaptureSource(session: PageSession, token: string): ReplicaDriver | undefined {
    const proof = pageVerifications.get(session);
    return proof?.token === token ? proof.fork?.() : undefined;
  }
  private receiptContext() {
    return canonicalJson([
      this.#pageSession?.dailyReceiptScope?.() ?? this.#pageScope,
      this.configuration,
      this.profile.hash,
      this.protocolEpoch,
      this.compatibleReadEpochs,
      ...settlementVersion(!!this.#replayByRow),
    ]);
  }
  private pageProjectionContext(
    scope = this.#verificationScope?.(),
    projections = this.#projections
  ): string | undefined {
    if (!scope || !projections.tables.length) return;
    return canonicalJson([
      scope,
      new Date().getTimezoneOffset(),
      projections.tables,
      projections.ignoredUpdateColumns ?? {},
    ]);
  }
  private restorePageProjection(projection: PageProjection | undefined) {
    // 捕获分支不安装投影，保留上一次零变更的环境供独立分叉复核。
    if (!this.projectionTables.length)
      this.#checkedProjection =
        projection && !projection.changes.length ? projection.context : undefined;
    if (!projection || projection.context !== this.pageProjectionContext()) return;
    this.#projections.complete();
    if (projection.changes.length)
      this.#projections.queueCaptured(projection.changes, projection.bytes);
    else this.#cleanMetadataStamp = this.#verifiedFactsStamp;
    this.#projectionScope = this.#verificationScope?.() + ":" + new Date().getTimezoneOffset();
  }
  /** 只恢复原生完整映像已核对的事实。收件、等待条件与投影仍走正常协调。 */
  async restorePageReceipt(token: string): Promise<void> {
    const session = this.#pageSession;
    if (!session) return;
    const started = Date.now();
    const report = (reason: string) =>
      this.diagnostics.emit("plan", "summary", {
        step: "fact-receipt",
        role: this.#diagnosticRole,
        reason,
        durationMs: Date.now() - started,
      });
    if (this.#verifiedFactsStamp && this.#factMirror) return report("memory-proof");
    if (this.driver.db.inTransaction) return report("receipt-transaction");
    if (this.pageContextChanged) return report("receipt-context-changed");
    if (!session.receipts || this.#verifiedFactsStamp || this.#factMirror)
      return report("receipt-unavailable");
    const stamp = this.driver.stamp();
    const context = this.receiptContext();
    this.#auditSource = { token, stamp, context };
    const material = await session.receipts.read(this.driver, token, context);
    session.check();
    if (
      !material ||
      material.length > 512 * 1024 ||
      context !== this.receiptContext() ||
      session.scope() !== this.#pageScope ||
      stamp !== this.driver.stamp() ||
      !this.driver.pages?.valid()
    )
      return report(material ? "receipt-stale" : "receipt-miss");
    const state = this.state();
    if (state.profile_hash !== this.profile.hash) return report("receipt-rejected");
    try {
      const data = readObject(JSON.parse(material));
      const settled = data.revision !== undefined;
      const previousProjection: unknown =
        session.dailyReceiptScope && settled && typeof data.projection === "string"
          ? JSON.parse(data.projection)
          : undefined;
      const projectionDay = Array.isArray(previousProjection) ? previousProjection[0] : undefined;
      if (
        (settled ? data.revision : data.factRevision) !== String(state.revision) ||
        (settled
          ? data.factRevision !== undefined || data.replayRequired !== undefined
          : data.tail !== undefined ||
            data.projection !== undefined ||
            typeof data.replayRequired !== "boolean") ||
        !Array.isArray(data.excluded) ||
        typeof data.admissions !== "boolean"
      )
        return report("receipt-rejected");
      const local = new LocalRows(
        this.driver.db,
        this.profile,
        this.codecs,
        undefined,
        this.#localScope
      );
      const excluded = new Map<string, ReplicaRowAddress>();
      for (const id of data.excluded) {
        if (typeof id !== "string" || excluded.has(id)) return report("receipt-rejected");
        const [name, values] = JSON.parse(id);
        if (!local.tables.has(name) || !Array.isArray(values)) return report("receipt-rejected");
        const table = replicationTable(this.profile, name);
        const key = values.map(readSqlValue);
        if (
          key.length !== table.primaryKey.length ||
          localKey(name, key) !== id ||
          this.rowStorage.binding(name, key)
        )
          return report("receipt-rejected");
        const row = local.read(table, key.map(bindValue));
        if (!row || !local.isLocal(table, row)) return report("receipt-rejected");
        excluded.set(id, { table: name, key });
      }
      this.#factMirror = forkFactMirror(this.driver, this.profile, excluded.values());
      this.#excluded = excluded;
      this.#pageLocalTables = local.tables;
      this.#verifiedFactsStamp = stamp;
      // 捕获接续只沿用已核验的发布屏障，不能据此认定收件和投影已协调。
      this.#publicationReplayRequired = !settled && data.replayRequired !== false;
      this.#cleanMetadataStamp = settled ? stamp : undefined;
      if (settled && typeof data.projection === "string") {
        this.restorePageProjection({ context: data.projection, changes: [], bytes: 0 });
        if (
          typeof projectionDay === "string" &&
          /^\d{4}-\d{2}-\d{2}$/.test(projectionDay) &&
          projectionDay !== this.#verificationScope?.() &&
          data.projection === this.pageProjectionContext(projectionDay)
        )
          this.#projections.queueDayRefresh(projectionDay);
      } else {
        this.#projectionScope = undefined;
        this.#eventWindow?.clear();
        if (
          !settled &&
          data.replayRequired === false &&
          typeof data.checkedProjection === "string"
        ) {
          this.restorePageProjection({ context: data.checkedProjection, changes: [], bytes: 0 });
          this.#cleanMetadataStamp = undefined;
        }
      }
      if (data.admissions) this.#admissions.restoreVerifiedImage(data.admissionReads);
      if (typeof data.tail === "string" && this.#lateEventPolicy)
        this.#eventWindow?.tail.restoreReceipt(data.tail);
      session.receipts.accepted(token, settled && !this.#projections.pending, context);
      if (this.#projections.pending) report("receipt-projections-pending");
      report(settled ? "receipt-hit" : "receipt-facts");
    } catch {
      // 缓存损坏或不再适用时，仍须从原库完成物化对账。
      return report("receipt-rejected");
    }
  }
  /** 只为同一次接收重试保留写前映像，候选提交会使共享的行校验索引失效。 */
  forkReconciliation(token: string) {
    const pages = this.driver.pages;
    if (!pages || !this.#pageSession || this.driver.db.inTransaction) return;
    const stamp = this.driver.stamp();
    if (this.#reconciledStamp === stamp) return;
    const verified = this.#verifiedFactsStamp === stamp && this.pageVerification()?.token === token;
    const index = verified ? this.#admissions.snapshot() : undefined;
    const snapshot = index && {
      checks: new Map(index.checks),
      dependents: new Map([...index.dependents].map(([key, owners]) => [key, new Set(owners)])),
      unindexed: new Set(index.unindexed),
      priorReads: new Map(index.priorReads),
    };
    const projected = verified && !this.#projections.pending;
    const scope = this.#verificationScope?.(),
      zone = new Date().getTimezoneOffset();
    const driver = pages.fork();
    return {
      driver,
      restore: (target: ReplicaStore) => {
        if (target.driver !== driver || target.#pageSession !== this.#pageSession) return;
        target.restorePageFacts(token);
        if (
          target.#verifiedFactsStamp !== driver.stamp() ||
          target.pageVerification()?.token !== token
        )
          return;
        if (snapshot) target.#admissions.restore(snapshot);
        if (
          projected &&
          scope === target.#verificationScope?.() &&
          zone === new Date().getTimezoneOffset()
        )
          target.#projections.complete();
      },
    };
  }
  /** 仅可用于原生观察或已核对连续尾段的准确前值。 */
  restorePageFacts(token: string): void {
    const proof = this.pageVerification();
    if (!proof || proof.token !== token) return;
    const state = this.state();
    if (
      state.profile_hash !== this.profile.hash ||
      state.revision !== proof.revision ||
      this.driver.db.inTransaction
    )
      return;
    if (this.#factMirror || this.#verifiedFactsStamp) {
      // 接收端可能已经在相同水位完成冷重放，捕获副本只接续该裁决，不重建事实。
      if (this.#factMirror && this.#verifiedFactsStamp === this.driver.stamp())
        this.#publicationReplayRequired = proof.replayRequired;
      return;
    }
    this.#factMirror = forkFactMirror(this.driver, this.profile, proof.excluded.values());
    this.#excluded = proof.excluded;
    this.#pageLocalTables = proof.localTables;
    this.#verifiedFactsStamp = this.driver.stamp();
    this.#publicationReplayRequired = proof.replayRequired;
    this.restoreVerifiedWindow(proof.window);
    this.restorePageProjection(proof.projection);
    if (proof.index.current) this.#admissions.restore(proof.index.current);
    else if (proof.admissions) this.#admissions.restoreVerifiedImage();
  }
  // 捕获只安装元数据。隔离验证本批影响的派生行，只有零写入才能将投影证明跨进程接续。
  checkCaptureProjection(
    projector: ReplicaProjectorFactory | undefined,
    batches: readonly Uint8Array[]
  ) {
    const context = this.#checkedProjection;
    this.#checkedProjection = undefined;
    if (
      !context ||
      !projector ||
      !this.driver.pages ||
      this.#capturedRetained ||
      this.#publicationReplayRequired ||
      this.#verifiedFactsStamp !== this.driver.stamp() ||
      !batches.length ||
      batches.length > 64 ||
      batches.reduce((total, batch) => total + batch.length, 0) >
        ReplicaStore.captureProjectionBudget
    )
      return;
    const fork = this.driver.pages.fork();
    try {
      const projections = new ReplicaProjections(
        fork,
        this.profile,
        this.#rootPolicies,
        projector,
        this.codecs,
        this.#localScope,
        true
      );
      if (context !== this.pageProjectionContext(undefined, projections)) return;
      projections.complete();
      for (const batch of batches) projections.queueCaptured(fork.inspect(batch), batch.length);
      if (projections.fullRefreshPending) return;
      if (fork.db.transaction(() => projections.apply([]).length === 0)())
        this.#checkedProjection = context;
    } finally {
      fork.close();
    }
  }
  // 追加写入可能使原生队列分批确认。只在同一隔离观察内累积投影范围，不延用前一批的安装凭据。
  stageCaptureProjection(expected: string | undefined, batches: readonly Uint8Array[]): void {
    const prior = this.#captureProjection;
    this.#captureProjection = undefined;
    const origin = this.pageVerification();
    if (
      !origin?.projection ||
      !batches.length ||
      this.#capturedRetained ||
      this.#publicationReplayRequired ||
      this.#verifiedFactsStamp !== this.driver.stamp()
    )
      return;
    const prefix = !expected && prior?.origin === origin ? prior : undefined;
    if (!prefix && origin.token !== expected) return;
    const base = prefix?.projection ?? origin.projection;
    const count = (prefix?.batches ?? 0) + batches.length;
    const bytes = batches.reduce((size, batch) => size + batch.length, base.bytes);
    if (count > 256 || bytes > ReplicaProjections.captureLimit) return;
    this.#captureProjection = {
      origin,
      batches: count,
      projection: {
        context: base.context,
        bytes,
        changes: [...base.changes, ...batches.flatMap(batch => this.driver.inspect(batch))],
      },
    };
  }
  // 只生成待核对的材料。原生安装成功前不能发布内存证明或确认收到输入。
  prepareCommitReceipt(token: string, purpose: "capture" | "receive" = "receive") {
    const receipts = this.#pageSession?.receipts;
    if (!receipts?.atCommit) return;
    const candidate = this.pageFacts(token, purpose);
    if (!candidate) return;
    return receipts.atCommit(this.driver, this.receiptContext(), candidate.encode);
  }

  /** 只记录未修改的来源或已获原生成功回执的完整水位，绝不为部分捕获签发证明。 */
  confirmPageFacts(
    token: string,
    purpose: "capture" | "receive",
    saved?: { context: string; fullScanBytes?: number }
  ): void {
    const candidate = this.pageFacts(token, purpose);
    this.#captureProjection = undefined;
    if (!candidate) return;
    const { session, proof, settled, encode } = candidate;
    pageVerifications.set(session, proof);
    if (settled) session.onSettled?.(token);
    if (session.receipts) {
      const context = this.receiptContext();
      if (context === saved?.context)
        session.receipts.accepted(token, settled, context, saved.fullScanBytes);
      else session.receipts.schedule(this.driver, token, context, encode, settled);
    }
  }

  private pageFacts(token: string, purpose: "capture" | "receive") {
    const staged = this.#captureProjection;
    const session = this.#pageSession;
    if (
      !session ||
      !token ||
      !this.#excluded ||
      !this.#pageLocalTables ||
      !this.#factMirror ||
      this.#closed ||
      this.#depth ||
      this.driver.db.inTransaction ||
      this.#verifiedFactsStamp !== this.driver.stamp() ||
      this.#pageScope !== session.scope() ||
      this.#factMirror.db.inTransaction ||
      this.#factMirror.db.pragma("foreign_keys", { simple: true }) !== 1n
    )
      return;
    const state = this.state();
    if (
      state.profile_hash !== this.profile.hash ||
      state.source_id !== this.configuration.source ||
      state.actor_id !== this.configuration.actor ||
      state.epoch !== this.configuration.epoch
    )
      return;
    const settled =
      purpose === "receive" &&
      !this.#publicationReplayRequired &&
      !this.#projections.pending &&
      (this.#verifiedFactsStamp === this.#reconciledStamp ||
        this.#verifiedFactsStamp === this.#cleanMetadataStamp);
    // 接收读取和元数据提交也会更换页租约，未落库的投影范围必须随已确认前值接续。
    const captured =
      purpose === "receive" && !this.#publicationReplayRequired
        ? this.#projections.capturedScope()
        : undefined;
    const context = settled || captured ? this.pageProjectionContext() : undefined;
    const stamp = this.driver.stamp();
    const proof: PageVerification = {
      fork:
        purpose === "receive"
          ? () => {
              if (
                this.#closed ||
                !this.driver.db.open ||
                this.driver.db.inTransaction ||
                this.#pageScope !== session.scope() ||
                this.driver.stamp() !== stamp ||
                !this.driver.pages?.valid()
              )
                return;
              return this.driver.pages.fork();
            }
          : undefined,
      window: this.#eventWindow?.fork(),
      projection: context
        ? { context, ...(captured ?? { changes: [], bytes: 0 }) }
        : purpose === "capture" &&
            staged &&
            !this.#publicationReplayRequired &&
            staged.origin === this.pageVerification()
          ? staged.projection
          : undefined,
      token,
      scope: canonicalJson([this.configuration, this.profile.hash, this.#pageScope]),
      revision: state.revision,
      excluded: this.#excluded,
      localTables: this.#pageLocalTables,
      replayRequired: this.#publicationReplayRequired,
      admissions: !!this.#admissions.snapshot(),
      index: this.#admissions.share(),
    };
    const checkedProjection =
      purpose === "capture" && !proof.replayRequired ? this.#checkedProjection : undefined;
    const encode = () => {
      const excluded: string[] = [];
      let length = 0;
      for (const id of proof.excluded.keys()) {
        length += id.length + 3;
        if (length > 512 * 1024) return;
        excluded.push(id);
      }
      // 仅完成事实核验时省略 revision，使旧读取方也不会把它当成已协调的水位。
      const body = {
        ...(settled
          ? { revision: String(proof.revision), projection: context }
          : {
              factRevision: String(proof.revision),
              replayRequired: proof.replayRequired,
              checkedProjection,
            }),
        admissions: proof.admissions,
        excluded,
      };
      const tail = settled ? proof.window?.tail.receipt() : undefined;
      const admissionReads = this.#admissions.coverage(proof.index.current);
      if (admissionReads) {
        const withReads = JSON.stringify({ ...body, tail, admissionReads });
        if (encodeUtf8(withReads).length <= 512 * 1024) return withReads;
      }
      if (tail) {
        const extended = JSON.stringify({ ...body, tail });
        if (encodeUtf8(extended).length <= 512 * 1024) return extended;
      }
      const material = JSON.stringify(body);
      return encodeUtf8(material).length <= 512 * 1024 ? material : undefined;
    };
    return { session, proof, settled, encode };
  }
  get verifiedPublicationHistory() {
    return (
      !!this.#factMirror &&
      this.#verifiedFactsStamp === this.driver.stamp() &&
      !this.#publicationReplayRequired
    );
  }
  async preparePageFacts(progress?: ReplicaStoreOptions["onBootstrapProgress"]): Promise<void> {
    const session = this.#pageSession;
    if (!session && !this.#fileCapture) return;
    if (this.#factMirror && this.#verifiedFactsStamp === this.driver.stamp()) return;
    if (this.driver.db.inTransaction) throw new Error("分页核验需要空闲连接");
    if (!session) {
      // 文件副本没有页租约。首笔捕获前分段核验，让出线程并在恢复时检查取消和水位。
      const file = this.#fileCapture;
      if (file) await this.auditOpening(file.yieldToHost, progress, true, file.checkpoint);
      return;
    }
    const stamp = this.driver.stamp();
    const started = Date.now();
    const beforeReads = session.pageReads?.(this.driver);
    const source = this.#auditSource;
    const revision = this.state().revision;
    const checkpoint =
      source?.stamp === stamp &&
      session.scope() === this.#pageScope &&
      source.context === this.receiptContext() &&
      session.receipts?.checkpoint
        ? (prefix?: string) =>
            session.receipts?.checkpoint?.(this.driver, source.token, source.context, prefix)
        : undefined;
    const prefix = checkpoint && (await checkpoint());
    session.check();
    const resumed = readAuditPrefix(prefix, revision, this.profile);
    if (prefix)
      this.diagnostics.emit("plan", "summary", {
        step: "fact-receipt",
        role: this.#diagnosticRole,
        reason: resumed ? "receipt-resumed" : "receipt-rejected",
        count: resumed?.completed,
      });
    const audit: PageAudit = resumed ?? {
      cursor: { keys: new Map() },
      completed: 0,
      counts: new Map(),
    };
    let slice = Date.now(),
      rowsAt = slice,
      savedAt = slice,
      persistMs = 0;
    let nextSave = savedAt + 2500;
    let savedCount = audit.completed;
    progress?.({ stage: "verifying-facts", completed: audit.completed });
    // 迭代器和临时证明只占用串行规划器的私有连接，原库每次取页即结束读事务。
    let count = audit.completed;
    for (const rows of this.auditFacts(undefined, audit)) {
      count = audit.completed;
      if (rows) rowsAt = Date.now();
      if (count > rows && Date.now() - slice < 12) continue;
      if (
        checkpoint &&
        count > savedCount &&
        audit.cursor?.after !== undefined &&
        (Date.now() >= nextSave || (audit.countingAt !== undefined && Date.now() - savedAt >= 1000))
      ) {
        const before = Date.now();
        if (session.scope() !== this.#pageScope || stamp !== this.driver.stamp())
          throw new Error("REPLICA_PAGES_STALE");
        await checkpoint(
          JSON.stringify({
            version: String(revision),
            after: String(audit.cursor.after),
            completed: count,
            counts: this.profile.tables.map(table => Number(audit.counts.get(table.name) ?? 0n)),
          })
        );
        savedAt = Date.now();
        savedCount = count;
        persistMs += savedAt - before;
        // 大于页摘要预算的库需要原生重读映像，按实测成本限制额外 I/O。
        nextSave = savedAt + Math.max(2500, (savedAt - before) * 8);
      }
      progress?.({ stage: "verifying-facts", completed: count });
      await session.yieldToHost();
      session.check();
      slice = Date.now();
    }
    session.check();
    if (
      this.driver.stamp() !== stamp ||
      !this.driver.pages?.valid() ||
      this.pageContextChanged ||
      this.state().revision !== revision
    )
      throw new Error("REPLICA_PAGES_STALE");
    this.#verifiedFactsStamp = stamp;
    this.#auditSource = undefined;
    const afterReads = session.pageReads?.(this.driver);
    if (beforeReads && afterReads)
      this.diagnostics.emit("plan", "summary", {
        step: "fact-pages",
        role: this.#diagnosticRole,
        count: afterReads.count - beforeReads.count,
        bytes: afterReads.bytes - beforeReads.bytes,
        durationMs: afterReads.durationMs - beforeReads.durationMs,
      });
    progress?.({ stage: "verifying-facts", completed: count });
    this.diagnostics.emit("lifecycle", "prepared", {
      role: this.#diagnosticRole,
      count,
      step: "fact-audit",
      readMs: rowsAt - started,
      persistMs,
      validateMs: audit.foreignAt === undefined ? undefined : Date.now() - audit.foreignAt,
      inputMs:
        audit.countingAt === undefined || !audit.foreignAt
          ? undefined
          : audit.foreignAt - audit.countingAt,
      verifyMs: Date.now() - rowsAt,
      durationMs: Date.now() - started,
    });
  }
  private trackUpgradeRows(input: unknown, rows: readonly LogicalRow[]) {
    const audit = this.#upgradeAudit;
    if (!audit || !Array.isArray(input) || input.length !== rows.length) {
      this.#upgradeAudit = undefined;
      return;
    }
    // 原件经新旧规则完整解码后只保留差异地址，超出预算时仍按原流程分页核对。
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (sameLogicalRow(input[i], row)) continue;
      const key = referenceKey(row.ref);
      if (audit.rows.has(key)) continue;
      audit.remaining -= 4 * key.length + 256;
      if (audit.remaining < 0) {
        this.#upgradeAudit = undefined;
        return;
      }
      audit.rows.set(key, row.ref);
    }
  }

  private async commitUpgrade(
    session?: UpgradeSession,
    yieldToHost?: () => Promise<void>,
    recheckContext = true,
    checkpoint?: ReplicaStoreOptions["upgradeCheckpoint"],
    verified?: ReplicaStoreOptions["onUpgradeVerified"],
    metadataOnly = false
  ): Promise<void> {
    const saved = session && upgradePlans.get(session);
    if (session) upgradePlans.delete(session);
    this.#upgradeSession = session;
    const stamp = this.driver.stamp();
    const scope = this.#verificationScope?.();
    const zone = new Date().getTimezoneOffset();
    const key =
      session &&
      (!session.installing || saved) &&
      canonicalJson([
        this.configuration,
        this.state().profile_hash,
        this.profile.hash,
        this.previousProfiles.map(profile => profile.hash),
        scope ?? null,
        zone,
        session.digest(this.driver.db),
      ]);
    let token: PreparedReplicaPlan;
    if (saved && saved.key === key) {
      token = { prepared: true };
      this.#prepared.set(token, { ...saved.data, stamp });
    } else {
      if (yieldToHost && !session && !this.#verifiedFactsStamp && !this.driver.pages) {
        this.#upgradeAudit = { rows: new Map(), remaining: 1024 * 1024 };
        await this.auditOpening(yieldToHost, this.#upgradeProgress, true, checkpoint);
      }
      const audit = this.#upgradeAudit;
      this.#upgradeAudit = undefined;
      try {
        token = this.prepare();
      } catch (error) {
        if (
          !this.#replayCheckpoint?.prefix ||
          !(error instanceof Error) ||
          error.message !== "REPLICA_REPLAY_PREFIX_INVALID"
        )
          throw error;
        this.#replayCheckpoint.invalidate();
        this.#replayCheckpoint = undefined;
        token = this.prepare();
      }
      const plan = this.#prepared.get(token);
      if (
        audit &&
        plan?.stamp === stamp &&
        !hasPhysicalChanges(plan) &&
        !plan.adoption &&
        !plan.windowed
      )
        this.#prepared.set(token, { ...plan, upgradeRows: audit.rows });
    }
    const data = this.#prepared.get(token);
    if (session) await session.beforeCommit();
    else if (yieldToHost) await yieldToHost();
    const contextChanged =
      this.#verificationScope?.() !== scope || new Date().getTimezoneOffset() !== zone;
    // 跨日或时区变化只重验未提交的独占副本。水位改变或结果未知的提交不能重试。
    if (
      contextChanged &&
      recheckContext &&
      yieldToHost &&
      !session &&
      !this.driver.pages &&
      this.driver.stamp() === stamp
    ) {
      this.#prepared.delete(token);
      this.#verifiedFactsStamp = undefined;
      this.#replayCheckpoint = undefined;
      return this.commitUpgrade(undefined, yieldToHost, false, undefined, verified, metadataOnly);
    }
    // 未知字段的写前值仍是旧端可见的默认值。先保留该值和原包，等本机捕获排空后再统一裁决。
    if (metadataOnly && this.#unknownState?.materializable) {
      this.#prepared.delete(token);
      if (!data || data.adoption || data.windowed || session || contextChanged)
        throw new Error("REPLICA_UPGRADE_STALE");
      this.driver.db
        .transaction(() => {
          if (this.driver.stamp() !== stamp || data.stamp !== stamp || !this.#factMirror)
            throw new Error("REPLICA_UPGRADE_STALE");
          for (const page of this.upgradePages(data.upgradeRows)) this.rowStorage.save(page);
          this.driver.db
            .prepare("UPDATE replica_state SET profile_hash=?,revision=? WHERE id='main'")
            .run(this.profile.hash, increment(data.revision));
          this.#materializedProfile = this.profile.hash;
          this.#referenceIndex?.ensure(
            () => this.rowStorage.currentPages(500),
            this.#history.hasFutureSchema
          );
        })
        .immediate();
      this.invalidatePlanning();
      return;
    }
    if (
      ((session || yieldToHost) && (this.driver.stamp() !== stamp || contextChanged)) ||
      this.commit(token) === "stale" ||
      this.state().profile_hash !== this.profile.hash
    )
      throw new Error("REPLICA_UPGRADE_STALE: 升级副本已变化");
    // 依赖原镜像或预检临时文件的计划必须在目标连接重新规划。
    if (
      session &&
      !session.installing &&
      !this.#stageReplayFields &&
      key &&
      data &&
      !hasPhysicalChanges(data) &&
      !data.rowsChanged &&
      !data.adoption &&
      !data.windowed &&
      !data.window
    )
      upgradePlans.set(session, { key, data });

    // 升级副本不运行本机投影。只交付已完整重放且未重排的历史，不能标记为已协调。
    if (
      verified &&
      data?.upgradeSettled &&
      !this.#history.hasFutureSchema &&
      !hasPhysicalChanges(data) &&
      !data.adoption &&
      !data.windowed &&
      !this.#publicationReplayRequired &&
      this.#privateCandidates &&
      this.#verifiedFactsStamp === this.driver.stamp() &&
      !this.driver.db
        .prepare(
          "SELECT 1 FROM replica_inbox WHERE status IN ('received','incompatible') UNION ALL SELECT 1 FROM replica_unknown_state LIMIT 1"
        )
        .get()
    ) {
      const excluded = Array.from(this.#privateCandidates.rows.keys());
      if (encodeUtf8(JSON.stringify(excluded)).length < 256 * 1024)
        verified({ revision: String(this.state().revision), zone, excluded });
    }

    // 只有完整回放、投影及准入均已提交，且没有为升级延后任何输入，才可免去开库重放。
    if (
      session?.installing &&
      data?.upgradeSettled &&
      !hasPhysicalChanges(data) &&
      !data.rowsChanged &&
      !data.adoption &&
      scope &&
      this.#projectionScope === scope + ":" + zone &&
      this.#reconciledStamp === this.driver.stamp() &&
      this.#admissions.reusable &&
      !this.driver.db.prepare("SELECT 1 FROM replica_inbox WHERE status='received' LIMIT 1").get()
    )
      session.settled({
        profile: this.profile.hash,
        revision: this.state().revision,
        scope,
        zone,
        reads: this.#admissions.coverage(this.#admissions.snapshot()),
      });
  }

  private verifyStoredFacts(): void {
    const report = this.#upgradeProgress;
    if (report && this.#factMirror && this.#verifiedFactsStamp === this.driver.stamp()) return;
    const total = report ? this.rowStorage.currentCount() : 0;
    let completed = 0;
    report?.({ stage: "verifying-facts", completed, total });
    // 不跨事件循环持有业务事务，零行批次只做交叉核对。
    for (const count of this.auditFacts()) {
      if (count && report) {
        completed += count;
        report({ stage: "verifying-facts", completed, total });
      }
    }
  }
  /** 本机优先连接在后台执行开库核验，新提交使旧候选失效。 */
  async prepareOpening(
    yieldToHost: () => Promise<void>,
    progress?: ReplicaStoreOptions["onBootstrapProgress"],
    verifiedOpening?: VerifiedOpening
  ): Promise<void> {
    this.assertActive();
    if (this.driver.db.inTransaction) throw new Error("复制开库核验需要空闲连接");
    this.requireCapturedPrefix();
    if (this.#verifiedFactsStamp) return;
    if (
      !verifiedOpening &&
      (this.#backgroundVerification
        ? await this.verifyBackgroundImage("read")
        : this.verifiedImage("read"))
    ) {
      if (this.#reconciledStamp !== this.#verifiedFactsStamp) this.#onReconcileNeeded?.();
      return;
    }
    if (this.#backgroundPlan)
      return this.installBackgroundPlan(yieldToHost, progress, verifiedOpening);
    await this.auditOpening(yieldToHost, progress);
    const token = this.prepare();
    await yieldToHost();
    if (this.commit(token) === "stale") throw new Error("复制开库回放期间资料库发生变化，请重试");
    await yieldToHost();
  }
  private async auditOpening(
    yieldToHost: () => Promise<void>,
    progress?: ReplicaStoreOptions["onBootstrapProgress"],
    isolated = false,
    checkpoint?: ReplicaStoreOptions["upgradeCheckpoint"]
  ) {
    const stage = isolated ? "verifying-facts" : "scanning";
    const stamp = this.driver.stamp();
    const started = Date.now();
    const total = this.rowStorage.currentCount();
    let count = 0,
      slice = started;
    // 冻结副本可连续读取行和本机键。活动连接仍逐页释放迭代器，允许宿主复核代次。
    const pages = isolated ? undefined : this.rowStorage.currentPages(64);
    const upgrading = !!this.#upgradeAudit;
    const stale = upgrading
      ? "REPLICA_UPGRADE_STALE: 升级副本已变化"
      : "复制开库核验期间资料库发生变化，请重试";
    const revision = this.state().revision;
    const resumed = checkpoint && readAuditPrefix(checkpoint.prefix, revision, this.profile);
    const audit: PageAudit | undefined =
      checkpoint && (resumed ?? { cursor: { keys: new Map() }, counts: new Map(), completed: 0 });
    // 续跑时前缀没有保留逐字段差异，安装须回到全范围的逐页转换。
    if (resumed) this.#upgradeAudit = undefined;
    count = audit?.completed ?? 0;
    let saved = count;
    let lastSave = started;
    if (resumed && !upgrading)
      this.diagnostics.emit("plan", "summary", {
        step: "fact-receipt",
        reason: "receipt-resumed",
        count,
      });
    if (upgrading || resumed) progress?.({ stage, completed: count, total });
    for (const rows of this.auditFacts(pages, audit)) {
      count = audit ? audit.completed : count + rows;
      if (
        checkpoint &&
        audit?.cursor?.after !== undefined &&
        count > saved &&
        (count === total || count - saved >= 4096 || Date.now() - lastSave >= 1500)
      ) {
        checkpoint.save(
          JSON.stringify({
            version: String(revision),
            after: String(audit.cursor.after),
            completed: count,
            counts: this.profile.tables.map(table => Number(audit.counts.get(table.name) ?? 0n)),
          })
        );
        saved = count;
        lastSave = Date.now();
      }
      progress?.({ stage, completed: count, total });
      if (count > rows && Date.now() - slice < 12) continue;
      await yieldToHost();
      slice = Date.now();
      if (this.driver.stamp() !== stamp) throw new Error(stale);
    }
    if (upgrading && count !== total) throw new Error("REPLICA_UPGRADE_STALE: 核验范围已变化");
    if (!upgrading) progress?.({ stage: "applying" });
    await yieldToHost();
    if (this.driver.stamp() !== stamp) {
      this.#factMirror?.close();
      this.#factMirror = undefined;
      throw new Error(stale);
    }
    this.#verifiedFactsStamp = stamp;
    this.diagnostics.emit("lifecycle", "prepared", {
      role: this.#diagnosticRole,
      count,
      durationMs: Date.now() - started,
    });
  }

  /** 在宿主冻结的隔离副本上规划。事实镜像保留规划前状态，最终安装仍校验真实副作用。 */
  async planSnapshot(
    verified: boolean,
    check: () => void,
    saveMirror: (mirror: ReplicaDriver) => Promise<void>,
    progress?: ReplicaStoreOptions["onBootstrapProgress"],
    maintenance?: unknown,
    appendRevision?: bigint,
    windowRevision?: bigint,
    checkpoint?: ReplicaStoreOptions["upgradeCheckpoint"]
  ): Promise<ReplicaBackgroundPlan> {
    const revision = appendRevision ?? windowRevision;
    if (verified) {
      this.restoreVerifiedMirror(this.driver.stamp());
      // 事实核验本身不足以复用旧发布组，追加和独立迟到输入都必须由同一修订重新证明。
      this.#publicationReplayRequired = true;
      if (revision !== undefined && maintenance === undefined) {
        const state = this.state();
        if (
          state.revision !== revision ||
          state.profile_hash !== this.profile.hash ||
          state.actor_id !== this.configuration.actor ||
          state.source_id !== this.configuration.source ||
          state.epoch !== this.configuration.epoch
        )
          throw new Error("REPLICA_PLAN_STALE");
        this.#publicationReplayRequired = false;
      }
    } else await this.auditOpening(async () => check(), progress, true, checkpoint);
    check();
    const admissionStart = performance.now();
    let checked = 0;
    const confirm = this.#admissions.prepare(
      undefined,
      undefined,
      undefined,
      undefined,
      completed => {
        checked = completed;
        progress?.({ stage: "verifying-facts", table: "admission", completed });
      }
    );
    confirm();
    check();
    this.diagnostics.emit("plan", "prepared", {
      step: "admission",
      role: this.#diagnosticRole,
      count: checked,
      durationMs: performance.now() - admissionStart,
    });
    if (maintenance !== undefined) this.#applyingMaintenance = this.maintenanceEvent(maintenance);
    this.#openingProgress = progress;
    let token: PreparedReplicaPlan;
    try {
      token = this.prepare();
      const candidate = this.#prepared.get(token);
      if (
        candidate &&
        (candidate.windowed || (windowRevision !== undefined && this.#replay.mode === "append")) &&
        (windowRevision === undefined ||
          !candidate.independentWindow ||
          candidate.adoption ||
          candidate.reordered)
      ) {
        this.#prepared.delete(token);
        token = this.prepareOnce(false, undefined, true);
      }
    } finally {
      this.#applyingMaintenance = undefined;
      this.#openingProgress = undefined;
    }
    const plan = this.#prepared.get(token);
    this.#prepared.delete(token);
    if (!plan || !this.#factMirror) throw new Error("REPLICA_PLAN_INVALID");
    // 在隔离连接先验证派生数据。只有零写入的结果可直接确认，实际修复仍走原事务。
    const projectionsCurrent =
      !plan.rowsChanged &&
      !plan.outcomesChanged &&
      this.driver.db.transaction(() => this.#projections.apply(undefined).length === 0)();
    const { stamp: _stamp, window, ...prepared } = plan;
    check();
    await saveMirror(this.#factMirror);
    const admissions = this.#admissions.snapshot();
    // 完整核验且无需安装事实时，和命中整库回执一样只交接有界读取证明。
    const verifiedAdmissions =
      admissions &&
      projectionsCurrent &&
      !prepared.adoption &&
      !hasPhysicalChanges(prepared) &&
      !prepared.rowsChanged &&
      !prepared.outcomesChanged
        ? { reads: this.#admissions.coverage(admissions) }
        : undefined;
    let recovery: readonly string[] | undefined;
    const planRecovery = this.#planMaintenanceRecovery;
    if (maintenance !== undefined && planRecovery) {
      // 只在私有候选上试装，按安装后的真实依赖选择需要补回的原件。
      if (this.#diagnosticRole !== "candidate") throw new Error("REPLICA_PLAN_INVALID");
      this.#prepared.set(token, plan);
      recovery = this.commitMaintenance(
        maintenance,
        () => {
          if (this.commit(token) === "stale") throw new Error("REPLICA_PLAN_STALE");
        },
        () => planRecovery(this, maintenance)
      );
      check();
    }
    return {
      profile: this.profile.hash,
      configuration: this.configuration,
      prepared,
      recovery,
      privateCandidates: verifiedAdmissions ? this.#privateCandidates : undefined,
      window: window?.snapshot(),
      mode: this.#replay.mode,
      projectionsCurrent,
      admissions: verifiedAdmissions ? undefined : admissions,
      verifiedAdmissions,
      events: this.#replay.events,
    };
  }

  private async installBackgroundPlan(
    yieldToHost: () => Promise<void>,
    progress?: ReplicaStoreOptions["onBootstrapProgress"],
    verifiedOpening?: VerifiedOpening,
    recheck?: ReplicaIsolatedReplay & { stamp: string }
  ) {
    if (
      !this.#backgroundPlan ||
      this.driver.db.inTransaction ||
      this.#temporaryFactShadows.get(...this.profile.tables.map(table => table.name))
    )
      throw new Error("REPLICA_PLAN_INVALID: 规划需要无临时遮蔽的空闲连接");
    this.#incrementalPlanner?.reset();
    const building = this.ensureReferenceIndex();
    if (building) await building;
    const stamp = this.driver.stamp();
    const scope = this.#verificationScope?.();
    const zone = new Date().getTimezoneOffset();
    if (
      recheck &&
      (recheck.stamp !== stamp ||
        this.#verifiedFactsStamp !== stamp ||
        this.#publicationReplayRequired ||
        this.state().revision !== (recheck.appendRevision ?? recheck.windowRevision))
    )
      throw new Error("REPLICA_PLAN_STALE");
    this.requireCapturedPrefix();
    const opening = verifiedOpening?.(this.driver);
    const upgrade = typeof opening === "object" ? opening : undefined;
    const current =
      upgrade &&
      upgrade.profile === this.profile.hash &&
      upgrade.revision === this.state().revision;
    if (
      (opening === "baseline" || (current && upgrade.scope === scope && upgrade.zone === zone)) &&
      this.#backgroundVerification &&
      scope &&
      this.driver.stamp() === stamp
    ) {
      this.#verifiedGeneration = {};
      this.acceptVerifiedFacts(stamp);
      if (upgrade?.reads) this.#admissions.restoreVerifiedImage(upgrade.reads);
      this.#projectionScope = scope + ":" + zone;
      return;
    }
    if (
      current &&
      upgrade.zone === zone &&
      this.#verificationScopeKind === "business-day" &&
      this.#backgroundVerification &&
      scope &&
      upgrade.scope !== scope &&
      this.driver.stamp() === stamp
    ) {
      const request = this.imageRequest("read");
      if (request && request.stamp === stamp && !request.pendingInbox) {
        request.evidence.previousDay = upgrade.scope;
        if (this.finishImage(request, () => "day-changed")) return;
      }
    }
    const verified =
      opening === true || current || (this.#verifiedFactsStamp === stamp && !!this.planningBase);
    let release: (() => void) | undefined;
    let notice: ReplicaCommitted | undefined;
    let handoff: Awaited<ReturnType<NonNullable<ReplicaStoreOptions["backgroundPlan"]>>>;
    try {
      handoff = await this.#backgroundPlan(this, verified, progress, {
        appendRevision: recheck?.appendRevision,
        windowRevision: recheck?.windowRevision,
        workerMirror: !!this.#backgroundVerification,
        committed: change => {
          notice = change;
        },
        beforeInstall: this.#backgroundVerification
          ? () => {
              this.assertActive();
              if (
                this.#installing ||
                this.driver.db.inTransaction ||
                this.driver.stamp() !== stamp ||
                this.#temporaryFactShadows.get(...this.profile.tables.map(table => table.name))
              )
                throw new Error("REPLICA_PLAN_STALE");
              this.#installing = new Promise<void>(resolve => {
                release = resolve;
              });
            }
          : undefined,
      });
      if ("installed" in handoff) {
        this.assertActive();
        const { installed, stamp: committed } = handoff;
        if (
          !release ||
          this.driver.db.inTransaction ||
          this.driver.stamp() !== committed ||
          this.state().revision.toString() !== installed.revision ||
          this.state().profile_hash !== this.profile.hash
        )
          throw new Error("REPLICA_PLAN_STALE");
        this.#incrementalPlanner?.reset();
        this.#verifiedGeneration = {};
        this.#eventWindow?.clear();
        this.#failedReplay = undefined;
        this.acceptVerifiedFacts(committed);
        this.#publicationReplayRequired = handoff.reordered;
        this.#projectionScope = scope && scope + ":" + zone;
        this.#replay = { ...this.#replay, mode: handoff.mode, events: handoff.events };
        return;
      }
    } finally {
      if (release) {
        this.#installing = undefined;
        release();
        // 提交后别的连接仍可抢先。不能沿用旧证明，已经落库的变更仍须通知。
        if (notice && !this.#closed)
          this.emitCommitted({ ...notice, diagnosticContext: this.diagnostics.context() });
      }
    }
    const { result, mirror } = handoff;
    try {
      await yieldToHost();
      const started = performance.now();
      this.adoptBackgroundPlan(result, mirror, stamp, scope, zone);
      this.diagnostics.emit("plan", "installed", {
        role: this.#diagnosticRole,
        step: "install-plan",
        count: result.events,
        durationMs: performance.now() - started,
      });
    } finally {
      if (this.#factMirror !== mirror) mirror?.close();
    }
  }

  /** 仅供宿主独占安装连接调用。提交前最后一次复核取消，通知留到事务成功后交付。 */
  installIsolatedPlan(
    result: ReplicaBackgroundPlan,
    mirror: ReplicaDriver,
    stamp: string,
    check: () => void,
    stage: (notice: ReplicaCommitted) => void
  ): void {
    if (
      this.#diagnosticRole !== "candidate" ||
      this.driver.db.inTransaction ||
      this.driver.db.readonly ||
      result.recovery ||
      (!result.prepared.rowsChanged && !result.prepared.outcomesChanged)
    )
      throw new Error("REPLICA_PLAN_INVALID");
    const changes: ReplicaCommitted[] = [];
    const release = this.onCommitted(change => changes.push(change));
    try {
      this.driver.db
        .transaction(() => {
          check();
          this.adoptBackgroundPlan(
            result,
            mirror,
            stamp,
            undefined,
            new Date().getTimezoneOffset()
          );
          check();
          const change = changes[0];
          if (changes.length !== 1 || !change || change.origin !== "remote")
            throw new Error("REPLICA_PLAN_INVALID");
          stage(change);
          check();
        })
        .immediate();
    } finally {
      release();
    }
  }

  private adoptBackgroundPlan(
    result: ReplicaBackgroundPlan,
    mirror: ReplicaDriver | undefined,
    stamp: string,
    scope: string | undefined,
    zone: number
  ) {
    this.assertActive();
    if (
      this.driver.stamp() !== stamp ||
      this.#temporaryFactShadows.get(...this.profile.tables.map(table => table.name)) ||
      result.profile !== this.profile.hash ||
      canonicalJson(result.configuration) !== canonicalJson(this.configuration) ||
      result.prepared.revision !== this.state().revision
    )
      throw new Error("REPLICA_PLAN_STALE: 规划期间资料库发生变化，保留输入并重试");
    if (!mirror && !this.#backgroundVerification)
      throw new Error("REPLICA_PLAN_INVALID: 缺少规划镜像");
    this.#factMirror?.close();
    this.#factMirror = mirror;
    this.#verifiedGeneration = mirror ? undefined : {};
    this.#privateCandidates = result.privateCandidates;
    this.#verifiedFactsStamp = stamp;
    if (result.verifiedAdmissions)
      this.#admissions.restoreVerifiedImage(result.verifiedAdmissions.reads);
    else this.#admissions.restore(result.admissions);
    this.#replay = { ...this.#replay, mode: result.mode, events: result.events };
    const token = Object.freeze({ prepared: true } as const);
    this.#prepared.set(token, {
      ...result.prepared,
      stamp,
      changeset: Buffer.from(result.prepared.changeset),
      window: result.window && this.#eventWindow && ReplicaEventWindow.restore(result.window),
    });
    const current =
      result.projectionsCurrent &&
      scope &&
      this.#verificationScope?.() === scope &&
      new Date().getTimezoneOffset() === zone;
    if (current) this.#projections.complete();
    try {
      if (this.commit(token) === "stale") throw new Error("REPLICA_PLAN_STALE: 提交前资料库已变化");
      if (scope && this.#verificationScope?.() === scope && new Date().getTimezoneOffset() === zone)
        this.#projectionScope = scope + ":" + zone;
    } catch (error) {
      if (current) this.#projections.invalidate();
      throw error;
    }
  }

  finishLocalUpgrade() {
    if (
      !this.#deferredUpgrade ||
      !this.#localCapture ||
      this.driver.db.inTransaction ||
      this.state().profile_hash !== this.profile.hash
    )
      throw new Error("REPLICA_PROFILE_CHANGED");
    this.#materializedProfile = this.profile.hash;
    this.#deferredUpgrade = false;
    this.#capturedBase = undefined;
    this.invalidatePlanning();
  }

  private requireCapturedPrefix() {
    if (this.#deferredUpgrade || this.#localCapture?.pending())
      throw new Error("REPLICA_CAPTURE_PENDING: 本机事务尚未确认，保留原件");
  }

  private checkFailedReplay(): void {
    if (this.#failedReplay?.stamp === this.driver.stamp()) throw this.#failedReplay.error;
  }

  /** 只读连接固定同一批输入，所有试写只落在独立事实镜像的保存点。 */
  planReadOnly(
    input: ReplicaPlanningInput,
    changes: readonly { bytes: Uint8Array; projections: readonly CapturedRow[] }[]
  ): ReplicaIncrementalPlan | ReplicaIsolatedReplay | undefined {
    const db = this.driver.db;
    if (!db.readonly || this.#diagnosticRole !== "candidate")
      throw new Error("REPLICA_PLAN_INVALID");
    return db.transaction(() => {
      const state = this.state();
      if (
        state.profile_hash !== this.profile.hash ||
        state.actor_id !== this.configuration.actor ||
        state.source_id !== this.configuration.source ||
        state.epoch !== this.configuration.epoch
      )
        throw new Error("REPLICA_PLAN_STALE");
      if (state.revision !== input.revision) throw new ReplicaPlanningInputStale();
      let isolated: ReplicaIsolatedReplay | "full" | undefined;
      // 大批迟到输入可能生成比增量大很多的整行。只请求副本重判，不在两个线程各合并一次。
      if (input.localFirst && !input.warm) {
        const pending = db
          .prepare(`SELECT sum(${packetLengthSql("payload")}) AS bytes, min(lamport) AS first
          FROM replica_events WHERE id IN (
            SELECT event_id FROM replica_inbox WHERE status='received' AND event_id IS NOT NULL
            UNION SELECT event_id FROM replica_applications WHERE status='waiting'
          )`)
          .get() as { bytes: bigint | null; first: bigint | null };
        if (
          pending.bytes &&
          pending.bytes > 512n * 1024n &&
          pending.first !== null &&
          !input.replayRequired &&
          input.window &&
          pending.bytes <= BigInt(input.window.maxBytes) &&
          db
            .prepare(`SELECT 1 FROM replica_events e WHERE e.lamport>=? AND EXISTS
            (SELECT 1 FROM replica_applications a WHERE a.event_id=e.id AND a.status='applied') LIMIT 1`)
            .get(pending.first)
        )
          isolated = { windowRevision: input.revision };
        else if (pending.bytes && pending.bytes > 4n * 1024n * 1024n) isolated = "full";
      }
      // 只读线程正常返回即确认消费变化队列。已有镜像必须先接续，避免并发写使副本失效后漏掉这一段。
      if (isolated && !this.#factMirror) return isolated === "full" ? undefined : isolated;
      const stamp = this.driver.stamp();
      if (!this.#factMirror) this.restoreVerifiedMirror(stamp);
      else {
        const mirror = this.#factMirror;
        mirror.db.transaction(() => {
          for (const change of changes) {
            if (change.bytes.length) mirror.apply(change.bytes);
            syncFactProjections(mirror, this.profile, change.projections);
          }
          // 序列属于当前快照，整批接续后只需读取一次。
          syncFactSequences(this.driver, mirror, this.profile);
        })();
        if (changes.length && this.#admissions.reusable) {
          const facts = changes.flatMap(change =>
            change.bytes.length ? [...this.driver.inspect(change.bytes)] : []
          );
          this.#admissions.prepare(codecAdmissionChanges(this.profile, facts))();
        }
        this.#verifiedFactsStamp = stamp;
      }
      if (input.warm || isolated === "full") return;
      if (isolated) return isolated;
      if (input.ledgerGeneration === undefined) this.#ledger = undefined;
      else if (this.#ledger?.generation === input.ledgerGeneration) this.#ledger.stamp = stamp;
      else this.#ledger = { stamp, generation: input.ledgerGeneration };
      this.#publicationReplayRequired = input.replayRequired;
      this.#eventWindow = input.window && ReplicaEventWindow.restore(input.window);
      try {
        const token = this.prepare(() => {
          throw new BackgroundReplayRequired();
        });
        const plan = this.#prepared.get(token);
        this.#prepared.delete(token);
        if (!plan || !this.#factMirror) throw new Error("REPLICA_PLAN_INVALID");
        const { stamp: observed, window, ...prepared } = plan;
        if (observed !== stamp) throw new Error("REPLICA_PLAN_STALE");
        return { prepared, window: window?.snapshot(), events: this.#replay.events };
      } catch (error) {
        if (!(error instanceof BackgroundReplayRequired)) throw error;
      }
    })();
  }

  async warmIncrementalPlanner(): Promise<void> {
    const planner = this.#incrementalPlanner,
      mirror = this.planningBase;
    if (!planner || !mirror || this.#verifiedFactsStamp !== this.driver.stamp()) return;
    const started = Date.now();
    await planner.plan(this, mirror, {
      revision: this.state().revision,
      replayRequired: false,
      warm: true,
    });
    if (!this.#closed && this.driver.db.open && this.planningBase === mirror)
      await this.verifySessionPages(this.driver.stamp());
    this.diagnostics.emit("plan", "summary", {
      step: "worker-open",
      role: "candidate",
      durationMs: Date.now() - started,
    });
  }

  private async planIncremental(planner: ReplicaIncrementalPlanner, mirror: object) {
    const building = this.ensureReferenceIndex();
    if (building) {
      await building;
      return false;
    }
    const stamp = this.driver.stamp();
    if (
      this.driver.db.inTransaction ||
      this.#temporaryFactShadows.get(...this.profile.tables.map(table => table.name))
    )
      throw new Error("REPLICA_PLAN_INVALID");
    const result = await planner.plan(this, mirror, {
      localFirst: !!this.#localCapture,
      revision: this.state().revision,
      replayRequired: this.#publicationReplayRequired,
      ledgerGeneration: this.#ledger?.stamp === stamp ? this.#ledger.generation : undefined,
      window: this.#eventWindow?.snapshot(),
    });
    if (this.#closed) throw new Error("REPLICA_PLAN_CANCELLED");
    const sameMirror =
      this.driver.db.open &&
      this.planningBase === mirror &&
      !this.#temporaryFactShadows.get(...this.profile.tables.map(table => table.name));
    const current = sameMirror ? this.driver.stamp() : undefined;
    if (current !== stamp) {
      // 只读规划没有安装候选。仅同一已核验镜像的受管提交能由 advance 续接。
      if (!sameMirror || this.#verifiedFactsStamp !== current) planner.reset();
      throw new Error("REPLICA_PLAN_STALE: 规划期间资料库发生变化，保留输入并重试");
    }
    if (!result) return false;
    if ("appendRevision" in result || "windowRevision" in result) return { ...result, stamp };
    const token = Object.freeze({ prepared: true } as const);
    this.#prepared.set(token, {
      ...result.prepared,
      stamp,
      changeset: Buffer.from(result.prepared.changeset),
      window: result.window && ReplicaEventWindow.restore(result.window),
    });
    this.#replay = {
      ...this.#replay,
      mode: result.prepared.windowed ? "window" : "append",
      events: result.events,
    };
    if (this.commit(token) === "stale") throw new Error("REPLICA_PLAN_STALE");
    return true;
  }

  private async retryRemotePlan() {
    // 多个异步写共享一次让行。慢规划超时后继续走原有的提交水位检查。
    let release!: () => void;
    const done = new Promise<void>(resolve => {
      release = resolve;
    });
    const finish = () => {
      if (this.#installationTurn?.done !== done) return;
      clearTimeout(timer);
      this.#installationTurn = undefined;
      release();
    };
    const timer = setTimeout(finish, 32);
    this.#installationTurn = { done, release: finish };
    try {
      await this.runRemotePlan();
    } finally {
      finish();
    }
  }

  async reconcileRemote(options?: {
    retryFailed?: boolean;
    retryStale?: boolean;
    forceHistory?: boolean;
  }): Promise<void> {
    this.assertActive();
    if (this.#localCapture) {
      await this.#localCapture.prepare();
      this.assertActive();
      this.requireCapturedPrefix();
    }
    if (options?.forceHistory) this.#historyFailure = undefined;
    if (this.#historyFailure?.stamp === this.driver.stamp()) {
      this.diagnostics.changed(
        "plan",
        "skip",
        { reason: "replay-unchanged" },
        this.#historyFailure.error
      );
      throw this.#historyFailure.error;
    }
    // 后台重试等待工作线程时，普通业务请求仍须保留原失败保护。
    if (!options?.retryFailed) this.checkFailedReplay();
    if (!this.#backgroundPlan || this.#preparingApply) return this.reconcile();
    // 本机准备与传输可能同时唤醒规划。相同快照共用结果，新收件等旧副本退出再接续。
    while (this.#remotePlan) {
      const active = this.#remotePlan;
      if (active.stamp === this.driver.stamp()) return active.done;
      try {
        await active.done;
      } catch (error) {
        if (
          this.#closed ||
          !(error instanceof Error && error.message.startsWith("REPLICA_PLAN_STALE"))
        )
          throw error;
      }
      if (this.#closed) throw new Error("REPLICA_PLAN_CANCELLED");
      if (!options?.retryFailed) this.checkFailedReplay();
    }
    const stamp = this.driver.stamp();
    if (this.#reconciledStamp === stamp && !this.needsWriteVerification(stamp)) return;
    const mirror = this.planningBase;
    const done = this.runRemotePlan()
      .catch(error => {
        if (
          error instanceof Error &&
          historyReplayBlocked(replicaDiagnosticError(error)) &&
          !this.#closed &&
          this.driver.db.open &&
          stamp === this.driver.stamp()
        )
          this.#historyFailure = { stamp, error };
        // 仅后台调度和传输在受管提交抢先完成后重取一次快照。
        if (
          !(options?.retryFailed || options?.retryStale) ||
          !this.#incrementalPlanner ||
          !mirror ||
          this.planningBase !== mirror ||
          this.#closed ||
          !this.driver.db.open ||
          this.driver.db.inTransaction ||
          !(error instanceof Error && error.message.startsWith("REPLICA_PLAN_STALE")) ||
          this.#verifiedFactsStamp === stamp ||
          this.#verifiedFactsStamp !== this.driver.stamp()
        )
          throw error;
        this.diagnostics.changed("plan", "stale", { role: "source" }, error);
        if (this.#reconciledStamp === this.#verifiedFactsStamp) return;
        if (this.#remotePlan) this.#remotePlan.stamp = this.#verifiedFactsStamp;
        return this.retryRemotePlan();
      })
      .finally(() => {
        this.#remotePlan = undefined;
      });
    this.#remotePlan = { stamp, done };
    return done;
  }
  private async verifySessionPages(stamp: string, previous?: string) {
    const verify = this.#backgroundVerification?.verifyPages;
    const scope = this.#verificationScope?.();
    const zone = new Date().getTimezoneOffset();
    const base = this.planningBase;
    const current = () =>
      !this.#closed &&
      this.driver.db.open &&
      !this.driver.db.inTransaction &&
      this.planningBase === base &&
      this.#verifiedFactsStamp === (previous ?? stamp) &&
      this.#reconciledStamp === this.#verifiedFactsStamp &&
      !this.#publicationReplayRequired &&
      !this.#projections.pending &&
      this.#projectionScope === scope + ":" + zone &&
      this.driver.stamp() === stamp &&
      !this.#temporaryFactShadows.get(...this.profile.tables.map(table => table.name));
    if (!base || !verify || !scope || !current()) return false;
    try {
      if (!(await verify(this, stamp, scope, previous))) return false;
    } catch {
      this.assertActive();
      return false;
    }
    this.assertActive();
    if (
      !current() ||
      scope !== this.#verificationScope?.() ||
      zone !== new Date().getTimezoneOffset()
    )
      return false;
    if (previous !== undefined) {
      this.#verifiedFactsStamp = stamp;
      this.#reconciledStamp = stamp;
      this.#peers?.advanceFacts(previous, stamp);
      if (this.#peerHorizon?.stamp === previous) this.#peerHorizon.stamp = stamp;
      if (this.#ledger?.stamp === previous) this.#ledger.stamp = stamp;
    }
    return true;
  }
  private async runRemotePlan(): Promise<void> {
    if (this.#verifiedFactsStamp === this.driver.stamp() && this.planningBase) {
      if (this.#incrementalPlanner) {
        const planned = await this.planIncremental(this.#incrementalPlanner, this.planningBase);
        if (planned === true) return;
        return this.installBackgroundPlan(
          async () => undefined,
          undefined,
          undefined,
          planned || undefined
        );
      }
      try {
        const plan = this.prepare(() => {
          throw new BackgroundReplayRequired();
        });
        if (this.commit(plan) !== "stale") return;
      } catch (error) {
        if (!(error instanceof BackgroundReplayRequired)) throw error;
      }
    }
    this.requireCapturedPrefix();
    const started = performance.now();
    const previous = this.#verifiedFactsStamp;
    const current = this.driver.stamp();
    const reason = !this.planningBase
      ? "missing-mirror"
      : previous === current
        ? "forced-replay"
        : (previous && this.driver.stampChange?.(previous, current)) || "facts-unverified";
    const detail = { step: "write-verification", role: this.#diagnosticRole, reason } as const;
    this.diagnostics.emit("plan", "start", detail);
    try {
      const verified =
        reason === "external-commit" &&
        previous &&
        (await this.verifySessionPages(current, previous));
      if (!verified) await this.installBackgroundPlan(async () => undefined);
      this.diagnostics.emit("plan", "summary", {
        ...detail,
        ...(verified ? { state: "complete" as const } : {}),
        outcome: "applied",
        durationMs: performance.now() - started,
      });
    } catch (error) {
      this.diagnostics.emit(
        "plan",
        "summary",
        { ...detail, outcome: "error", durationMs: performance.now() - started },
        error
      );
      throw error;
    }
  }
  private *auditFacts(pages?: Generator<LogicalRow[]>, audit?: PageAudit): Generator<number> {
    const mirror = this.#factMirror;
    if (this.#verifiedFactsStamp === this.driver.stamp() && mirror) return;
    this.diagnostics.emit("plan", "start", { step: "fact-audit", role: this.#diagnosticRole });
    this.#publicationReplayRequired = true;
    // 未经观察的写入也可能只删除了派生行，事实核验不能证明投影仍完整。
    this.#projectionScope = undefined;
    this.#eventWindow?.clear();
    this.#factMirror?.close();
    this.#factMirror = undefined;
    this.#projections.auditSource();
    const local = audit
      ? yield* auditPagePrefix(
          this.driver,
          this.profile,
          this.rowStorage,
          this.codecs,
          this.#localScope,
          audit
        )
      : yield* auditStoredReplicaFacts(
          this.driver,
          this.profile,
          this.rowStorage,
          this.codecs,
          this.#localScope,
          pages
        );
    if (this.driver.pages) {
      const excluded = new Map<string, ReplicaRowAddress>();
      for (const { table, key } of local.knownAddresses()) {
        const values = key.map(sqlValue);
        excluded.set(localKey(table.name, values), { table: table.name, key: values });
      }
      const fork = forkFactMirror(this.driver, this.profile, excluded.values());
      try {
        if (audit) audit.foreignAt = Date.now();
        yield* checkPageForeignKeys(fork.db, this.profile);
        this.#factMirror = fork;
        this.#excluded = excluded;
        this.#pageLocalTables = local.tables;
      } finally {
        if (this.#factMirror !== fork) fork.close();
      }
    } else {
      // 冷验已经区分所有未接管行。只保留候选地址，接管时仍逐键验证前后归属。
      this.#privateCandidates = { tables: local.tables, rows: new Map(), remaining: 512 * 1024 };
      for (const { table, key } of local.knownAddresses()) {
        if (
          !includePrivateRow(this.#privateCandidates, { table: table.name, key: key.map(sqlValue) })
        ) {
          this.#privateCandidates = undefined;
          break;
        }
      }
      this.#factMirror = createFactMirror(this.driver, this.profile, table =>
        local.hasKnownLocal(table.name) ? values => local.isKnownLocal(table, values) : undefined
      );
    }
  }
  private prepareOnce(
    allowWindow: boolean,
    adoption?: LocalAdoption,
    forceFull = false,
    full?: FullReplayOptions,
    pendingRepairEvents?: ReadonlySet<string>,
    prefix?: RollupReplayPrefix | LocalReplayPrefix,
    build?: {
      clock: bigint;
      cache?: string;
      capture?: (rows: readonly LogicalRow[], current: readonly LogicalRow[]) => void;
    }
  ): PreparedReplicaPlan {
    const local = prefix && "clock" in prefix ? prefix : undefined;
    const started = Date.now();
    if (
      this.driver.db.inTransaction &&
      !this.driver.db.readonly &&
      !forceFull &&
      !this.applyingMaintenance
    )
      throw new Error("复制规划不能在业务事务内执行");
    const before = this.driver.stamp();
    const work = measureReplicaWork(this.driver.db);
    let verifiedAt = started,
      inputsAt = started;
    const verified = this.#verifiedFactsStamp === before && !!this.#factMirror;
    const data = this.driver.db.transaction(() => {
      this.verifyStoredFacts();
      verifiedAt = Date.now();
      const state = this.state();
      const hasPublications = Boolean(
        this.driver.db.prepare("SELECT 1 FROM replica_publications LIMIT 1").get()
      );
      const pendingScope = this.driver.db.prepare(
        "SELECT 1 FROM replica_publication_links WHERE kind='scope' AND link_key=? LIMIT 1"
      );
      const stored = this.driver.db
        .prepare("SELECT payload FROM replica_events WHERE id=?")
        .pluck();
      const checkScopes =
        this.#publicationPolicy &&
        (this.#publicationPolicy.allReceivable?.() !== true ||
          this.driver.db
            .prepare("SELECT 1 FROM replica_publication_links WHERE kind='scope' LIMIT 1")
            .get());
      const progress = this.#upgradeProgress ?? this.#openingProgress;
      const total = progress
        ? Number(this.driver.db.prepare("SELECT count(*) FROM replica_events").pluck().get())
        : 0;
      let completed = 0;
      progress?.({ stage: "scanning", completed, total });
      let stageFullRow: ((row: LogicalRow) => void) | undefined;
      const inputs = readReplicaInputs(
        this.driver.db,
        this.profile,
        this.limits,
        allowWindow && this.#eventWindow
          ? pending => {
              const selection = this.#eventWindow?.select(this.driver.db, pending);
              if (!selection || !hasPublications) return selection;
              const selected = new Set(selection.events.map(event => event.id));
              return this.publicationsFor(selection.events).every(group =>
                group.events.every(member => selected.has(member))
              )
                ? selection
                : undefined;
            }
          : undefined,
        forceFull ||
          state.profile_hash !== this.profile.hash ||
          !!this.#unknownState?.materializable ||
          (hasPublications && this.#publicationReplayRequired),
        this.#verifiedFactsStamp === before
          ? (id, recheckDeferred) => {
              if (!checkScopes && !(recheckDeferred && this.#deferApply)) return true;
              const payload = stored.get(id) as Buffer | undefined;
              if (!payload) return false;
              const event = this.replayEvent(readPacket(this.driver.db, payload));
              if (recheckDeferred && this.#deferApply?.(this, event).length) return false;
              if (!checkScopes || !this.#publicationPolicy) return true;
              if (
                event.actor === this.configuration.actor ||
                metadataEvent(this.#publicationPolicy, event)
              )
                return true;
              return this.#publicationPolicy
                .scopes(event, ref => this.rowStorage.current(ref))
                .every(
                  scope =>
                    !pendingScope.get(scope) &&
                    this.#publicationPolicy?.receivable?.(scope) !== false
                );
            }
          : undefined,
        (bytes, summaryOnly) => {
          const event = this.replayEvent(bytes, summaryOnly);
          progress?.({ stage: "scanning", completed: ++completed, total });
          return event;
        },
        reason => {
          stageFullRow = full?.fields?.();
          this.diagnostics.emit("plan", "start", {
            step: "replay",
            mode: "full",
            role: this.#diagnosticRole,
            reason:
              reason === "forced-replay" && !verified
                ? "facts-unverified"
                : reason === "forced-replay" && hasPublications && this.#publicationReplayRequired
                  ? "publication-replay"
                  : reason,
          });
          full?.beforeFull?.();
        },
        allowWindow && this.#lateEventPolicy && this.#eventWindow
          ? {
              policy: this.#lateEventPolicy,
              byRow: verified && !this.#history.hasFutureSchema ? this.#replayByRow : undefined,
              // 仅登记增材规则并不意味着已收到未知字段。存在任何保留原件时不推断独立性。
              disjoint:
                verified &&
                (!this.#history.hasFutureSchema ||
                  !this.driver.db.prepare("SELECT 1 FROM replica_unknown_state LIMIT 1").get())
                  ? this.#replayDisjoint
                  : undefined,
              tail: this.#eventWindow.tail,
              current: ref => this.rowStorage.current(ref),
              baseline: ref => this.rowStorage.baseline(ref),
              event: (id, budget) => {
                const payload = stored.get(id) as Buffer | undefined;
                if (!payload) return;
                const bytes = readPacket(this.driver.db, payload);
                const size = replicaLogicalBytes(this.driver.db, bytes);
                budget.remaining -= size;
                if (budget.remaining < 0 || !this.#eventWindow || size > this.#eventWindow.maxBytes)
                  return;
                const event = this.replayEvent(bytes);
                return event.id === id ? event : undefined;
              },
            }
          : undefined,
        verified && this.#ledger?.stamp === before ? this.#ledger : undefined,
        !checkScopes,
        bytes => this.replayEvent(bytes),
        !!this.#stageReplayFields,
        local?.clock,
        this.archiveStart()?.covered,
        this.#stageReplayEvent
      );
      if (pendingRepairEvents)
        inputs.decoded = inputs.decoded.filter(event => !pendingRepairEvents.has(event.id));
      inputsAt = Date.now();
      const publications =
        inputs.incremental || inputs.window || local
          ? this.publicationsFor(inputs.decoded)
          : this.publications();
      const references = inputs.references;
      // 冻结升级副本在整个规划期间只读，可在安装核对时逐行取回当前值。
      const deferredCurrent =
        this.#stageReplayFields &&
        !inputs.incremental &&
        !inputs.window &&
        !prefix &&
        !build &&
        !adoption
          ? new Set<string>()
          : undefined;
      const relevant = this.rowStorage.relevant(
        references?.size
          ? inputs.decoded.map(event => references.get(event) ?? event)
          : inputs.decoded,
        state.profile_hash !== this.profile.hash
          ? this.rowStorage.modifiedRows()
          : (local?.rows.values() ?? inputs.window?.previousRows),
        this.#admissions,
        verified &&
          inputs.incremental &&
          !inputs.window &&
          !adoption &&
          !this.#publicationReplayRequired &&
          state.profile_hash === this.profile.hash &&
          !this.#history.hasFutureSchema &&
          this.#admissions.reusable &&
          inputs.decoded.length > 0 &&
          inputs.decoded.every(event =>
            event.mutations.every(
              mutation => mutation.kind === "create" || mutation.kind === "update"
            )
          ),
        verified && state.profile_hash === this.profile.hash,
        stageFullRow ?? this.#stageReplayFields,
        deferredCurrent
      );
      if (build)
        inputs.decoded = inputs.decoded.filter(event => BigInt(event.clock) <= build.clock);
      if (prefix) {
        // 本机证明已绑定旧行与裁决。远端滚动材料仍核对全部历史。
        const rows = new Map(relevant.baseline.map(row => [referenceKey(row.ref), row]));
        if (local)
          for (const row of relevant.current) {
            const key = referenceKey(row.ref);
            if (local.current.has(key)) rows.set(key, row);
          }
        for (const [key, row] of prefix.rows) rows.set(key, row);
        relevant.baseline = [...rows.values()].sort((a, b) =>
          compareText(referenceKey(a.ref), referenceKey(b.ref))
        );
        if ("applied" in prefix) {
          inputs.decoded = inputs.decoded.filter(event => !prefix.applied.has(event.id));
          inputs.knownApplied = new Set(prefix.applied);
        }
      }
      const current = new Map<string, LogicalRow>();
      if (checkScopes) for (const row of relevant.current) current.set(referenceKey(row.ref), row);
      const deferredEvents = new Map<string, readonly string[]>();
      const applied = this.driver.db.prepare(
        "SELECT 1 FROM replica_applications WHERE event_id=? AND status='applied'"
      );
      if (checkScopes && this.#publicationPolicy)
        for (const event of inputs.decoded) {
          // 本机新意图只延后尚未接纳的输入，不能撤回其已经观察过的远端前提。
          if (
            event.actor === this.configuration.actor ||
            applied.get(event.id) ||
            metadataEvent(this.#publicationPolicy, event)
          )
            continue;
          const scopes = this.#publicationPolicy.scopes(
            event,
            ref => current.get(referenceKey(ref)) ?? this.rowStorage.current(ref)
          );
          const held = scopes.filter(
            scope =>
              pendingScope.get(scope) || this.#publicationPolicy?.receivable?.(scope) === false
          );
          if (held.length)
            deferredEvents.set(
              event.id,
              [...new Set(held)].sort().map(scope => `local-preparation:${scope}`)
            );
        }
      for (const event of inputs.decoded) {
        if (applied.get(event.id)) continue;
        const reasons =
          state.profile_hash !== this.profile.hash
            ? ["local-preparation:schema-upgrade"]
            : (this.#deferApply?.(this, event) ?? []);
        if (reasons.length)
          deferredEvents.set(
            event.id,
            [...new Set([...(deferredEvents.get(event.id) ?? []), ...reasons])].sort()
          );
      }
      if (deferredEvents.size && inputs.window)
        throw new EventWindowFallback("本机准备范围阻止尾段接纳");
      return {
        state,
        ...inputs,
        relevant,
        deferredCurrent,
        stageFullRow,
        publications: build
          ? this.publicationsFor(inputs.decoded)
          : prefix && "applied" in prefix
            ? publications.filter(group => group.events.every(id => !prefix.applied.has(id)))
            : publications,
        hasPublications,
        deferredEvents,
      };
    })();
    const inputsReady = Date.now();
    if (this.driver.stamp() !== before) {
      this.#factMirror?.close();
      this.#factMirror = undefined;
      throw new Error("复制快照读取期间发生变化，请重试");
    }
    const {
      state,
      decoded,
      relevant,
      quarantined,
      incremental,
      knownApplied,
      window,
      publications,
      deferredEvents,
    } = data;
    // 完整重放已核对过的末段可供下一批迟到输入使用，不从未验证的旧会话恢复前值。
    const replayStart =
      allowWindow &&
      !window &&
      !incremental &&
      !forceFull &&
      !adoption &&
      !deferredEvents.size &&
      !quarantined.length &&
      state.profile_hash === this.profile.hash
        ? this.#eventWindow?.replayStart(this.driver.db, decoded.length)
        : undefined;
    const nextWindow = deferredEvents.size
      ? this.#eventWindow?.empty()
      : this.#eventWindow &&
        (window
          ? this.#eventWindow.retainedPrefix(window)
          : incremental
            ? this.#eventWindow.fork()
            : this.#eventWindow.empty(replayStart, false));
    this.#replay = {
      ...this.#replay,
      mode: window ? "window" : incremental || prefix ? "append" : "full",
      events: decoded.length,
    };
    const current = relevant.current,
      bindings = relevant.bindings;
    const mirror = this.#factMirror;
    if (!mirror) throw new Error("复制事实缓存丢失");
    if (mirror.db.inTransaction) {
      mirror.close();
      this.#factMirror = undefined;
      throw new Error("复制事实缓存存在未结束事务");
    }
    // 已核验且没有可接纳的新输入时，沿用等待证明，仍由 commit 检查水位和投影。
    if (
      incremental &&
      !decoded.length &&
      !window &&
      !adoption &&
      !current.length &&
      !this.#publicationReplayRequired &&
      this.#admissions.reusable &&
      !this.#temporaryFactShadows.get(...this.profile.tables.map(table => table.name))
    ) {
      if (inputsReady - started >= 100)
        this.diagnostics.changed("plan", "summary", {
          mode: "append",
          role: this.#diagnosticRole,
          count: 0,
          verifyMs: verifiedAt - started,
          readMs: inputsAt - verifiedAt,
          durationMs: inputsReady - started,
          outcome: "unchanged",
        });
      const token: PreparedReplicaPlan = Object.freeze({ prepared: true });
      this.#prepared.set(token, {
        stamp: before,
        revision: state.revision,
        plan: { rows: [], outcomes: [] },
        bindings: [],
        changeset: Buffer.alloc(0),
        rowsChanged: false,
        outcomesChanged: false,
        ledger: "extend",
        scope: new Set(),
        window: nextWindow,
        windowed: false,
      });
      return token;
    }
    const incompleteManifests = pendingChunkedManifests(this.driver.db);
    const planner = new ReplicaConstraintPlanner(
      mirror,
      this.profile,
      bindings,
      this.codecs,
      incompleteManifests,
      this.driver.db,
      this.#localScope,
      adoption?.bindings,
      this.#readAdmission,
      // 窗口只回退逻辑行。规划镜像仍是已核验的当前映像，首轮覆盖回退前后的全部地址和读取方。
      (incremental || (window && verified)) && !adoption && !this.#publicationReplayRequired
        ? this.#admissions
        : undefined,
      !!mirror.pages && !adoption,
      verified &&
        incremental &&
        !window &&
        !adoption &&
        !this.#publicationReplayRequired &&
        !incompleteManifests.size
        ? current
        : undefined,
      this.rowStorage.ancestorLookup(relevant.ancestors)
    );
    let capturing = false,
      saved = false;
    try {
      mirror.db.pragma("foreign_keys=OFF");
      if (adoption) {
        mirror.db.exec("SAVEPOINT tau_replica_local_adoption");
        stageLocalOriginals(mirror, this.profile, adoption.rows);
      }
      // 同版本发布组完整回放可直接暂存安装差异，避免发现物理变化后再重放一遍。
      const upgrading = state.profile_hash !== this.profile.hash;
      const capturePublication =
        this.#stageInstall && !upgrading && data.hasPublications && this.#publicationReplayRequired;
      // 升级已延后未接纳事件。即使有待收件，也可先核对私有镜像首尾，差异仍须完整捕获。
      const originalFacts =
        allowWindow &&
        data.deferredCurrent &&
        !capturePublication &&
        !this.#applyingMaintenance &&
        !mirror.pages &&
        (upgrading ||
          !this.driver.db
            .prepare("SELECT 1 FROM replica_inbox WHERE status='received' LIMIT 1")
            .get())
          ? factMirrorDigest(mirror.db, this.profile)
          : undefined;
      if (!originalFacts) {
        mirror.start(this.profile.tables.map(table => table.name));
        capturing = true;
      }
      mirror.db.exec("SAVEPOINT tau_replica_plan");
      saved = true;
      const checkpoint = {
        ...this.#history.checkpoint(state.checkpoint),
        rows: window
          ? window.rewind(relevant.current)
          : incremental
            ? relevant.current
            : relevant.baseline,
      };
      const progress = this.#upgradeProgress ?? this.#openingProgress;
      const stageMerged =
        upgrading && data.deferredCurrent ? this.#stageReplayFields : data.stageFullRow;
      const journal =
        this.#replayCheckpoint &&
        stageMerged &&
        allowWindow &&
        !adoption &&
        !quarantined.length &&
        !deferredEvents.size
          ? replayJournal(
              this.#replayCheckpoint,
              this.profile,
              bindings,
              ref => this.rowStorage.current(ref),
              stageMerged,
              count =>
                this.diagnostics.emit("plan", "summary", {
                  reason: "replay-resumed",
                  count,
                  role: this.#diagnosticRole,
                })
            )
          : undefined;
      let replayed = journal?.count ?? 0;
      if (window?.previousEvents?.length) {
        // 用旧组单独还原，证明回退依据与当前所有字段、来源和生命期一致。
        const previous = window.previousEvents;
        const restored = reconcileReplicaEvents(
          this.profile,
          checkpoint,
          previous,
          () => undefined,
          [],
          planner.codecs,
          knownApplied,
          undefined,
          this.publicationsFor(previous)
        );
        const byKey = new Map(current.map(row => [referenceKey(row.ref), row]));
        if (
          restored.outcomes.some(item => item.status !== "applied") ||
          restored.rows.length !== byKey.size ||
          restored.rows.some(row => {
            const existing = byKey.get(referenceKey(row.ref));
            return !existing || !sameLogicalRow(existing, row);
          })
        )
          throw new EventWindowFallback("受影响记录的重放依据不完整");
      }
      progress?.({ stage: "applying", completed: replayed, total: decoded.length });
      const replayWork = replicaWork(this.driver.db);
      let validateMs = 0;
      const validate = (rows: readonly LogicalRow[], delta = false) => {
        const start = Date.now();
        replayWork.replayValidations++;
        if (delta) replayWork.replayDeltaUnits++;
        replayWork.replayValidationRows += rows.length;
        const issue = planner.validate(rows, delta);
        validateMs += Date.now() - start;
        return issue;
      };
      const plan = reconcileReplicaEvents(
        this.profile,
        checkpoint,
        decoded,
        {
          baseline: validate,
          replay: journal,
          stage: stageMerged,
          changes: rows => validate(rows, true),
          accepted:
            progress ||
            (nextWindow &&
              !deferredEvents.size &&
              (window || incremental || this.#lateEventPolicy || replayStart !== undefined))
              ? (events, before) => {
                  if (progress) {
                    replayed += events.length;
                    progress({ stage: "applying", completed: replayed, total: decoded.length });
                  }
                  if (!nextWindow || deferredEvents.size) {
                    if (this.#stageReplayFields)
                      for (const event of events) data.references?.delete(event);
                    return;
                  }
                  if (!window?.sparse && (window || incremental))
                    nextWindow.appendUnit(events, before, this.driver.db);
                  else if (
                    replayStart !== undefined &&
                    events.every(event => BigInt(event.clock) > replayStart)
                  ) {
                    // 延迟解码的 getter 引用规划连接，不能随窗口跨事务保留。
                    nextWindow.appendUnit(
                      events.map(event => ({ ...event })),
                      before,
                      this.driver.db
                    );
                  }
                  if (this.#replayByRow)
                    for (const event of events)
                      rememberAccess(nextWindow.tail, data.references?.get(event) ?? event);
                  if (this.#lateEventPolicy)
                    nextWindow.tail.remember(events, before, this.#lateEventPolicy);
                }
              : undefined,
        },
        quarantined,
        planner.codecs,
        knownApplied,
        undefined,
        publications,
        deferredEvents,
        undefined,
        data.references,
        data.hasPublications
      );
      if (progress && replayed < plan.outcomes.length)
        progress({ stage: "applying", completed: plan.outcomes.length, total: decoded.length });
      if (plan.reordered) nextWindow?.clear();
      journal?.flush();
      if (plan.outcomes.some(outcome => outcome.status !== "applied")) {
        // 单纯缺少网络前序不会改变同批已安装单元的前值。重试时还须核对完整等待集和尾段。
        if (
          deferredEvents.size ||
          plan.outcomes.some(
            outcome =>
              outcome.status !== "applied" &&
              (outcome.status !== "waiting" ||
                (outcome.reason !== "dependency" && outcome.reason !== "publication-dependency"))
          )
        )
          nextWindow?.clear();
        if (
          window &&
          plan.outcomes.some(
            outcome =>
              outcome.status !== "applied" &&
              !(
                outcome.status === "waiting" &&
                outcome.reason === "publication-dependency" &&
                window.waitingForMembers?.has(outcome.event)
              )
          )
        )
          throw new EventWindowFallback("尾段存在冲突或依赖等待");
      }
      const result = planner.result(plan.rows);
      const merged = Date.now();
      if (!adoption) {
        const { incoming } = relevant;
        const local = incoming.size
          ? findLocalAdoption(
              this.driver,
              this.profile,
              plan.rows,
              incoming,
              {
                existingOnly: true,
                row: ref => this.rowStorage.current(ref),
                binding: ref => this.rowStorage.byReference(ref),
              },
              this.codecs,
              this.#localScope,
              this.configuration
            )
          : undefined;
        if (local) throw new LocalAdoptionRequired(local);
      }
      const capture = () =>
        !adoption && this.#stageInstall ? this.#stageInstall(result.driver) : result.driver.take();
      // 只有首尾事实逐列一致才能省去捕获。存在差异时先回滚，再按原事务捕获、核验和安装。
      if (originalFacts && factMirrorDigest(mirror.db, this.profile) !== originalFacts)
        throw new FactCaptureRequired();
      let staged = originalFacts ? Buffer.alloc(0) : capture();
      if (
        upgrading &&
        !adoption &&
        staged.byteLength &&
        preserveUpgradeEncoding(
          this.driver.db,
          mirror,
          this.profile,
          this.codecs,
          isReplicaBytes(staged) ? mirror.inspect(staged) : staged.rows
        )
      )
        staged = capture();
      const streamed = isReplicaBytes(staged) ? undefined : staged;
      const changeset = isReplicaBytes(staged) ? staged : Buffer.alloc(0);
      const adoptedKeys = new Set(adoption?.bindings.map(binding => binding.ref.key));
      const acceptedAdoptions = new Set(
        adoption
          ? result.bindings
              .filter(binding => adoptedKeys.has(binding.ref.key))
              .map(binding => referenceKey(binding.ref))
          : []
      );
      const adoptedAddresses = new Set(
        adoption?.bindings
          .filter(binding => acceptedAdoptions.has(referenceKey(binding.ref)))
          .map(binding => localKey(binding.ref.table, binding.local))
      );
      const cacheAdoption = adoption && {
        ...adoption,
        rows: adoption.rows.filter(row => {
          const table = replicationTable(this.profile, row.table);
          return adoptedAddresses.has(
            localKey(
              row.table,
              table.primaryKey.map(column =>
                sqlValue(row.values[table.columns.findIndex(item => item.name === column)]!)
              )
            )
          );
        }),
      };
      const token: PreparedReplicaPlan = Object.freeze({ prepared: true });
      const compact =
        this.#diagnosticRole === "candidate" &&
        !upgrading &&
        !adoption &&
        !this.#applyingMaintenance;
      const install = installationScope(
        this.profile,
        data.deferredCurrent
          ? { keys: data.deferredCurrent, read: ref => this.rowStorage.current(ref) }
          : current,
        plan.rows,
        bindings,
        result.bindings,
        compact
          ? () => streamed?.rows ?? (changeset.length ? mirror.inspect(changeset) : [])
          : undefined
      );
      const { rowsChanged } = install;
      const outcome = this.driver.db.prepare(
        "SELECT status,detail FROM replica_applications WHERE event_id=?"
      );
      const pending = this.driver.db
        .prepare("SELECT 1 FROM replica_inbox WHERE status='received' LIMIT 1")
        .get()
        ? this.driver.db.prepare(
            "SELECT 1 FROM replica_inbox WHERE event_id=? AND status='received' LIMIT 1"
          )
        : undefined;
      const acknowledgements: string[] = [];
      const retainUnknown =
        compact &&
        this.#unknownState &&
        this.driver.db.prepare("SELECT 1 FROM replica_unknown_state LIMIT 1").get();
      let outcomesChanged = false;
      const outcomes = plan.outcomes.filter(value => {
        // 升级时为普通收件临时设置的等待条件不能成为持久回执或提前确认收件。
        if (upgrading && deferredEvents.has(value.event)) return false;
        if (!compact && outcomesChanged) return true;
        const receipt = outcome.get(value.event) as { status: string; detail: string } | undefined;
        const changed =
          !receipt || receipt.status !== value.status || receipt.detail !== canonicalJson(value);
        outcomesChanged ||= changed;
        if (changed || upgrading) return true;
        const received = pending?.get(value.event);
        if (received && !rowsChanged && !outcomesChanged) acknowledgements.push(value.event);
        return !compact || retainUnknown || received;
      });
      if (
        build &&
        !plan.reordered &&
        !outcomesChanged &&
        plan.outcomes.length === decoded.length &&
        plan.outcomes.every(outcome => outcome.status === "applied")
      )
        if (build.capture) build.capture(plan.rows, current);
        else
          build.cache = encodeLocalReplay(
            this,
            build.clock,
            plan.rows,
            relevant.baseline,
            current,
            settlementVersion(!!this.#replayByRow)
          );
      let unchangedAdmissions: PreparedData["unchangedAdmissions"];
      if (!rowsChanged && !outcomesChanged && !adoption && !this.#admissions.snapshot()) {
        unchangedAdmissions = planner.admissionSnapshot();
        // 等价的逻辑行也可能有不同的物理编码，按原连接重新校验差异及其读取方。
        if (unchangedAdmissions && (streamed || changeset.length)) {
          const verified = new CodecRowAdmissions(
            this.driver.db,
            this.profile,
            this.codecs,
            this.#localScope,
            this.#readAdmission
          );
          verified.restore(unchangedAdmissions);
          verified.prepare(
            codecAdmissionChanges(this.profile, streamed?.rows ?? mirror.inspect(changeset))
          )();
          unchangedAdmissions = verified.snapshot();
        }
      }
      // 逻辑与裁决均相等时 commit 只处理待更新投影，候选的规范化编码不会写回。
      const noInstall = compact && !rowsChanged && !outcomesChanged;
      // 文件副本上的完整重放已逐行比对内容、版本和物理摘要。新增绑定仍必须按原范围核验。
      let upgradeRowsVerified = false;
      if (
        upgrading &&
        originalFacts &&
        !pending &&
        !rowsChanged &&
        !outcomesChanged &&
        !plan.reordered &&
        !this.#history.hasFutureSchema &&
        result.bindings.length === bindings.length
      ) {
        const known = new Set(bindings);
        upgradeRowsVerified =
          result.bindings.every(binding => known.delete(binding)) && !known.size;
      }
      this.#prepared.set(token, {
        upgradeRowsVerified,
        upgradeSettled:
          upgrading &&
          !incremental &&
          !window &&
          !deferredEvents.size &&
          !quarantined.length &&
          plan.outcomes.length === decoded.length &&
          plan.outcomes.every(outcome => outcome.status === "applied"),
        unchangedAdmissions,
        stamp: before,
        revision: state.revision,
        plan: noInstall ? { rows: [], outcomes: [] } : { rows: install.rows, outcomes },
        acknowledgements:
          !rowsChanged && !outcomesChanged && acknowledgements.length
            ? acknowledgements
            : undefined,
        bindings: noInstall ? [] : install.bindings,
        changeset: noInstall ? Buffer.alloc(0) : changeset,
        streamed: noInstall ? undefined : streamed,
        rowsChanged,
        outcomesChanged,
        ledger:
          state.profile_hash !== this.profile.hash || plan.outcomes.length !== decoded.length
            ? undefined
            : data.appendOnly && plan.outcomes.every(outcome => outcome.status === "applied")
              ? "extend"
              : "replace",
        scope: noInstall ? new Set() : install.scope,
        ancestors: noInstall ? undefined : relevant.ancestors,
        // 仅复制已通过预算的尾段，不能让下一轮回读已经关闭的临时文件。
        window:
          data.stageFullRow && nextWindow
            ? ReplicaEventWindow.restore(structuredClone(nextWindow.snapshot()))
            : nextWindow,
        windowed: Boolean(window),
        independentWindow: window?.previousEvents?.length === 0 && !window.waitingForMembers?.size,
        reordered: plan.reordered,
        adoption: cacheAdoption,
      });
      this.#verifiedFactsStamp = before;
      if (plan.outcomes.length || merged - started >= 100)
        this.diagnostics.changed("plan", "prepared", {
          ...plan.decisions,
          ...work(),
          reason: !verified
            ? "facts-unverified"
            : window
              ? "event-window"
              : !incremental && this.#publicationReplayRequired && publications.length
                ? "publication-replay"
                : undefined,
          verifyMs: verifiedAt - started,
          readMs: inputsAt - verifiedAt,
          validateMs,
          inputMs: inputsReady - started,
          mergeMs: merged - inputsReady,
          durationMs: Date.now() - started,
          role: this.#diagnosticRole,
          count: plan.rows.length,
          mode: this.#replay.mode,
          applied: plan.outcomes.filter(value => value.status === "applied").length,
          waiting: plan.outcomes.filter(value => value.status === "waiting").length,
          conflicts: plan.outcomes.filter(value => value.status === "conflict").length,
        });
      if (plan.outcomes.some(outcome => outcome.status === "conflict"))
        for (const issue of planner.diagnosticIssues)
          this.diagnostics.changed("conflict", "prepared", {
            role: this.#diagnosticRole,
            table: issue.table,
            rowHash: issue.row ? replicaDiagnosticId(referenceKey(issue.row)) : undefined,
            reason: replicaDiagnosticReason(issue.reason),
            conflicts: 1,
          });
      for (const outcome of plan.outcomes.filter(value => value.status !== "applied").slice(0, 8)) {
        const event = decoded.find(event => event.id === outcome.event);
        const references = event?.mutations.slice(0, 4).map(mutation => mutation.row) ?? [];
        for (const ref of references)
          this.diagnostics.changed(
            outcome.status === "conflict" ? "conflict" : "plan",
            "prepared",
            {
              role: this.#diagnosticRole,
              table: ref.table,
              rowHash: replicaDiagnosticId(referenceKey(ref)),
              eventHash: replicaDiagnosticId(outcome.event),
              reason: replicaDiagnosticReason(outcome.reason),
              pending: outcome.dependencies?.length,
              dependencyHash: outcome.dependencies?.[0]
                ? replicaDiagnosticId(outcome.dependencies[0])
                : undefined,
              waiting: outcome.status === "waiting" ? 1 : 0,
              conflicts: outcome.status === "conflict" ? 1 : 0,
            }
          );
      }
      return token;
    } catch (error) {
      if (window && !(error instanceof LocalAdoptionRequired))
        throw new EventWindowFallback("尾段重建依据不能通过核验", { cause: error });
      throw error;
    } finally {
      try {
        if (capturing) mirror.stop();
        if (saved) mirror.db.exec("ROLLBACK TO tau_replica_plan; RELEASE tau_replica_plan");
        if (adoption)
          mirror.db.exec(
            "ROLLBACK TO tau_replica_local_adoption; RELEASE tau_replica_local_adoption"
          );
        mirror.db.pragma("foreign_keys=ON");
      } catch (error) {
        if (mirror.db.open) mirror.close();
        this.#factMirror = undefined;
        this.diagnostics.changed("plan", "stale", { role: this.#diagnosticRole }, error);
      }
    }
  }
  private *upgradePages(rows?: ReadonlyMap<string, RowReference>) {
    if (!rows) return yield* this.rowStorage.currentPages(64);
    for (const ref of rows.values()) {
      const row = this.rowStorage.current(ref);
      if (!row) throw new Error("REPLICA_UPGRADE_STALE: 升级行缺失");
      yield [row];
    }
  }
  commit(token: PreparedReplicaPlan): "applied" | "stale" | "unchanged" {
    const started = Date.now();
    const work = measureReplicaWork(this.driver.db);
    let stageStart = started;
    const elapsed = () => {
      const end = Date.now(),
        duration = end - stageStart;
      stageStart = end;
      return duration;
    };
    const timings: {
      applyMs?: number;
      verifyMs?: number;
      persistMs?: number;
      projectionMs?: number;
      validateMs?: number;
      mirrorMs?: number;
    } = {};
    const prepared = this.#prepared.get(token);
    this.#prepared.delete(token);
    if (!prepared) throw new Error("复制计划无效或已经使用");
    if (
      this.#prepareApply &&
      !this.#preparingApply &&
      hasPhysicalChanges(prepared) &&
      this.driver.stamp() === prepared.stamp
    ) {
      this.#preparingApply = true;
      try {
        const result: unknown = this.#prepareApply(
          this,
          prepared.streamed?.rows ?? this.driver.inspect(prepared.changeset),
          prepared.plan.rows
        );
        if (result !== undefined)
          throw new Error("REPLICA_APPLY_PREPARATION_INVALID: 接收准备不能等待异步工作");
      } finally {
        this.#preparingApply = false;
      }
      if (this.driver.stamp() !== prepared.stamp) return "stale";
    }
    let changed = false;
    let projected: readonly string[] = [];
    let cascaded: readonly string[] = [];
    const projectionScope = this.#projections.fullRefreshPending && this.#verificationScope?.();
    const projectionContext =
      projectionScope && projectionScope + ":" + new Date().getTimezoneOffset();
    let appliedTables: string[] = [];
    let updates: ReplicaTableUpdate[] | undefined;
    let documentKeys: ReplicaCommitted["documentKeys"];
    const transitions: EventOutcome[] = [];
    const counts = { applied: 0, waiting: 0, conflict: 0 };
    let confirmAdmission: (() => void) | undefined;
    let verifiedStamp: string | undefined;
    const materializedProfile = this.#materializedProfile;
    const transaction = this.driver.db.transaction(() => {
      const state = this.state();
      if (this.driver.stamp() !== prepared.stamp || state.revision !== prepared.revision)
        return "stale" as const;
      this.#upgradeSession?.check();
      const scope = prepared.scope;
      this.#projections.begin(
        prepared.stamp,
        scope
          ? function* () {
              for (const row of prepared.plan.rows) yield row.ref;
              for (const address of scope) {
                const [table, key, birth] = JSON.parse(address) as [string, string, string];
                yield { table, key, birth };
              }
            }
          : undefined
      );
      const upgrading = state.profile_hash !== this.profile.hash;
      const factChanges = prepared.streamed?.rows ?? this.driver.inspect(prepared.changeset);
      const upgradeChanges = upgrading ? factChanges : [];
      const previousProfile = this.previousProfiles.find(
        profile => profile.hash === state.profile_hash
      );
      if (
        upgrading &&
        (!this.#history.accepts(state.profile_hash) ||
          (upgradeChanges.length &&
            !(
              this.#unknownState &&
              previousProfile &&
              isAdditiveReplicaMaterialization(
                previousProfile,
                this.profile,
                upgradeChanges,
                this.#unknownState.materializable
              )
            )))
      )
        throw new Error(
          "REPLICA_PROFILE_UPGRADE_CONFLICT: 历史重放与升级后的用户事实不符，原资料与队列保留"
        );
      if (!prepared.rowsChanged && !prepared.outcomesChanged && !upgrading) {
        // 重放裁决未变时仍须确认本轮覆盖的收件，未参与裁决的输入继续等待。
        if (prepared.acknowledgements) {
          const acknowledge = this.driver.db.prepare(
            "UPDATE replica_inbox SET status='known' WHERE event_id=? AND status='received'"
          );
          for (const event of prepared.acknowledgements) acknowledge.run(event);
        }
        if (this.#projections.pending) {
          stageStart = Date.now();
          projected = this.#projections.apply([]);
          timings.projectionMs = elapsed();
          appliedTables = [...projected];
          if (projected.length) {
            this.driver.db
              .prepare("UPDATE replica_state SET revision=? WHERE id='main'")
              .run(increment(state.revision));
            changed = true;
          }
        }
        verifiedStamp = this.driver.stamp();
        return projected.length ? ("applied" as const) : ("unchanged" as const);
      }
      const previous = this.driver.mode;
      this.driver.mode = 1;
      try {
        cascaded = this.#cascades.apply(factChanges);
        const tables = this.profile.tables.map(table => table.name);
        if (prepared.streamed) prepared.streamed.apply(this.driver, tables);
        else this.driver.applyVerified(prepared.changeset, tables, factChanges);
        timings.applyMs = elapsed();
        const unchanged =
          upgrading &&
          prepared.upgradeSettled &&
          prepared.upgradeRowsVerified &&
          prepared.upgradeRows?.size === 0 &&
          !hasPhysicalChanges(prepared) &&
          !prepared.adoption &&
          !prepared.windowed;
        if (unchanged) assertMaterializedScope(this.driver, this.profile);
        else
          this.assertMaterialized(
            this.driver,
            prepared.plan.rows,
            prepared.bindings,
            prepared.ancestors
          );
        timings.verifyMs = elapsed();
        persistBindings(this.driver.db, prepared.bindings, this.profile);
        if (upgrading) {
          const report = this.#upgradeProgress;
          const total = report ? (prepared.upgradeRows?.size ?? this.rowStorage.currentCount()) : 0;
          let completed = 0;
          report?.({ stage: "writing-changes", completed, total });
          for (const page of this.upgradePages(prepared.upgradeRows)) {
            this.rowStorage.save(page.filter(row => !prepared.scope.has(referenceKey(row.ref))));
            completed += page.length;
            report?.({ stage: "writing-changes", completed, total });
          }
          this.#upgradeProgress = undefined;
        }
        const logicalTables = unchanged
          ? new Set<string>()
          : this.rowStorage.replace(prepared.plan.rows, prepared.scope);
        const apply = this.driver.db.prepare(
          "INSERT INTO replica_applications(event_id,status,detail) VALUES(?,?,?) ON CONFLICT(event_id) DO UPDATE SET status=excluded.status,detail=excluded.detail WHERE replica_applications.status IS NOT excluded.status OR replica_applications.detail IS NOT excluded.detail"
        );
        const acknowledge = this.driver.db.prepare(
          "UPDATE replica_inbox SET status='known' WHERE event_id=? AND status='received'"
        );
        for (const outcome of prepared.plan.outcomes) {
          const receipt = apply.run(outcome.event, outcome.status, canonicalJson(outcome));
          if (receipt.changes) {
            counts[outcome.status]++;
            if (transitions.length < 8) transitions.push(outcome);
          }
          acknowledge.run(outcome.event);
        }
        this.#unknownState?.materialized(prepared.plan.outcomes);
        if (upgrading) {
          this.driver.db
            .prepare("UPDATE replica_state SET profile_hash=? WHERE id='main'")
            .run(this.profile.hash);
          this.#materializedProfile = this.profile.hash;
        }
        if (upgrading)
          this.#referenceIndex?.ensure(
            () => this.rowStorage.currentPages(500),
            this.#history.hasFutureSchema
          );
        if (!unchanged) this.#referenceIndex?.update(prepared.plan.rows, prepared.scope);
        timings.persistMs = elapsed();
        projected = this.#projections.apply(
          factChanges,
          undefined,
          !upgrading &&
            !prepared.adoption &&
            !cascaded.length &&
            !this.#temporaryFactShadows.get(...this.profile.tables.map(table => table.name))
            ? logicalTables
            : undefined
        );
        timings.projectionMs = elapsed();
        appliedTables = [
          ...new Set([...factChanges.map(row => row.table), ...projected, ...cascaded]),
        ];
        if (!upgrading && !prepared.adoption && !cascaded.length && this.#listeners.size) {
          updates = this.tableUpdates(factChanges, projected);
          documentKeys = this.#projections.documentKeys;
        }
        confirmAdmission = this.#admissions.prepare(
          codecAdmissionChanges(this.profile, factChanges)
        );
        timings.validateMs = elapsed();
        this.driver.db
          .prepare("UPDATE replica_state SET revision=? WHERE id='main'")
          .run(increment(state.revision));
        this.#upgradeSession?.finalize(this.driver.db);
        this.#upgradeSession?.check();
        changed = true;
        verifiedStamp = this.driver.stamp();
        return "applied" as const;
      } finally {
        this.driver.mode = previous;
      }
    });
    let result: "applied" | "stale" | "unchanged";
    try {
      result = this.diagnostics.run("commit", "installed", () => transaction.immediate(), {
        role: this.#diagnosticRole,
      });
    } catch (error) {
      this.#materializedProfile = materializedProfile;
      // SQLite 的 total_changes 包含回滚的写入，必须在事务退出后记录水位。
      if (error instanceof Error && historyReplayBlocked(replicaDiagnosticError(error)))
        this.#historyFailure = { stamp: this.driver.stamp(), error };
      if (error instanceof ReplicaApplyError && (error.status === 4 || error.status === 19))
        this.#failedReplay = { stamp: this.driver.stamp(), error };
      throw error;
    }
    if (result !== "stale") {
      this.#failedReplay = undefined;
      this.#historyFailure = undefined;
    }
    if (changed) {
      stageStart = Date.now();
      confirmAdmission?.();
      // 大型安装只在一次性写连接内完成，交接后由正式连接从提交结果重建镜像。
      if (prepared.streamed) {
        this.#factMirror?.close();
        this.#factMirror = undefined;
      } else this.updateFactMirror(prepared.changeset, [], prepared.adoption);
      if (this.#projections.changeset) this.updateFactMirror(this.#projections.changeset);
      timings.mirrorMs = elapsed();
    }
    if (result === "stale") this.#eventWindow?.clear();
    else {
      if (prepared.unchangedAdmissions && !confirmAdmission && !prepared.rowsChanged)
        this.#admissions.restore(prepared.unchangedAdmissions);
      // 刚完成的整库投影可抵扣同一日期和时区的首次刷新。
      if (projectionContext) this.#projectionScope = projectionContext;
      this.#projections.complete(verifiedStamp);
      this.#eventWindow = prepared.window;
      this.#publicationReplayRequired = !!prepared.reordered;
      if (prepared.windowed) this.#replay.windowCommits++;
    }
    if (verifiedStamp) {
      this.#reconciledStamp = verifiedStamp;
      this.#verifiedFactsStamp = verifiedStamp;
      if (!this.driver.db.inTransaction) this.#peers?.advanceFacts(prepared.stamp, verifiedStamp);
      // 只在提交后交付已对账的前缀。旧裁决改变后，隔离读线程也须重新建立等待依据。
      const horizon = this.#peerHorizon;
      if (
        prepared.ledger === "extend" &&
        horizon?.stamp === prepared.stamp &&
        horizon.appendedActors &&
        !this.driver.db.inTransaction &&
        horizon.revision === prepared.revision
      ) {
        horizon.stamp = verifiedStamp;
        horizon.checked = undefined;
        if (changed) horizon.revision = increment(prepared.revision);
      }
      if (!prepared.ledger || this.driver.db.inTransaction) this.#ledger = undefined;
      else if (prepared.ledger === "extend" && this.#ledger?.stamp === prepared.stamp)
        this.#ledger.stamp = verifiedStamp;
      else this.#ledger = { stamp: verifiedStamp, generation: ++this.#ledgerGeneration };
    }
    // 只在事务成功后报告变化的回执，避免把接收和等待误报成业务落库。
    if (changed)
      for (const transition of transitions)
        this.diagnostics.emit("commit", "state", {
          role: this.#diagnosticRole,
          eventHash: replicaDiagnosticId(transition.event),
          applied: transition.status === "applied" ? 1 : 0,
          waiting: transition.status === "waiting" ? 1 : 0,
          conflicts: transition.status === "conflict" ? 1 : 0,
        });
    // 冷开补验投影可能没有写入，单独报告耗时，不能将其计作一次成功安装。
    if (this.#pageSession && result === "unchanged" && timings.projectionMs !== undefined)
      this.diagnostics.emit("plan", "summary", {
        step: "refresh",
        role: this.#diagnosticRole,
        projectionMs: timings.projectionMs,
        durationMs: Date.now() - started,
      });
    if (result !== "unchanged")
      this.diagnostics.emit("commit", result === "stale" ? "stale" : "installed", {
        role: this.#diagnosticRole,
        outcome: result,
        durationMs: Date.now() - started,
        ...timings,
        ...work(),
        tables: appliedTables,
        applied: counts.applied,
        waiting: counts.waiting,
        conflicts: counts.conflict,
        bytes: prepared.streamed?.byteLength ?? prepared.changeset.length,
        count: prepared.plan.rows.length,
      });
    if (changed) this.notify("remote", appliedTables, updates, documentKeys);
    return result;
  }
  private skipImage(operation: "read" | "save", reason: string, error?: unknown) {
    this.diagnostics.emit(
      "plan",
      "skip",
      {
        step: operation === "save" ? "receipt-save" : "receipt-read",
        role: this.#diagnosticRole,
        reason,
      },
      error
    );
    return undefined;
  }
  private projectionDay(zone: number) {
    return this.#projectionScope?.endsWith(":" + zone)
      ? this.#projectionScope.slice(0, this.#projectionScope.lastIndexOf(":"))
      : undefined;
  }
  private imageRequest(operation: "read" | "save") {
    if (!this.driver.verifiedImage && !this.#backgroundVerification) return;
    const db = this.driver.db;
    const zone = this.#openedZone;
    if (!this.#openedScope || zone === undefined)
      return this.skipImage(operation, "receipt-no-scope");
    if (!db.open) return this.skipImage(operation, "storage-closed");
    if (db.inTransaction) return this.skipImage(operation, "receipt-transaction");
    const currentScope = this.#verificationScope?.();
    // 回执绑定已完成投影的日期。跨日后尚未刷新时，重开会从旧日期补刷周期规则。
    const projectedDay =
      operation === "save" && this.#verificationScopeKind === "business-day"
        ? this.projectionDay(zone)
        : undefined;
    // 同一连接可跨日后才开始核验。映像命中时按回执中的日期补刷投影。
    const dailyRead = operation === "read" && this.#verificationScopeKind === "business-day";
    if (
      !currentScope ||
      (currentScope !== this.#openedScope && !projectedDay && !dailyRead) ||
      zone !== new Date().getTimezoneOffset()
    )
      return this.skipImage(operation, "receipt-context-changed");
    const context = projectedDay ?? currentScope;
    const stamp = this.driver.stamp();
    if (operation === "save") {
      if (stamp === this.#verifiedImage?.stamp && context === this.#verifiedImage.context)
        return this.skipImage(operation, "receipt-unchanged");
      if (stamp !== this.#verifiedFactsStamp)
        return this.skipImage(
          operation,
          (this.#verifiedFactsStamp &&
            this.driver.stampChange?.(this.#verifiedFactsStamp, stamp)) ||
            "facts-unverified"
        );
      if (this.#publicationReplayRequired) return this.skipImage(operation, "publication-replay");
      if (this.#projections.pending)
        return this.skipImage(operation, "receipt-projections-pending");
    }
    // 收件已落库但未安装时，独立的作用域只证明本机事实，旧宿主也不能把它当作合并完成的回执。
    const pendingInbox =
      !!this.#backgroundVerification &&
      !!db
        .prepare(
          "SELECT 1 FROM main.replica_inbox WHERE status='received' AND event_id IS NOT NULL LIMIT 1"
        )
        .get();
    if (operation === "save" && stamp !== this.#reconciledStamp && !pendingInbox)
      return this.skipImage(operation, "receipt-unreconciled");
    const scope = replicaImageScope(
      this.configuration,
      this.profile.hash,
      this.protocolEpoch,
      !!this.#replayByRow,
      pendingInbox
    );
    const evidence: ReplicaImageEvidence =
      operation === "save"
        ? {
            tail: pendingInbox ? undefined : this.#eventWindow?.tail.receipt(),
            admissionReads: this.#admissions.coverage(this.#admissions.snapshot()),
          }
        : {};
    return { db, stamp, scope, context, currentScope, zone, evidence, operation, pendingInbox };
  }
  private verifiedImage(operation: "read" | "save") {
    if (this.#backgroundVerification) return;
    const request = this.imageRequest(operation);
    if (!request) return;
    const { scope, context, evidence } = request;
    return this.finishImage(request, () =>
      this.driver.verifiedImage?.(scope, context, operation, evidence)
    );
  }
  private async verifyBackgroundImage(operation: "read" | "save") {
    const request = this.imageRequest(operation);
    if (!request || !this.#backgroundVerification) return;
    const { scope, context, evidence } = request;
    try {
      const finish = await this.#backgroundVerification.image(
        this,
        scope,
        context,
        operation,
        evidence,
        operation === "save" && !request.pendingInbox
          ? replicaImageScope(
              this.configuration,
              this.profile.hash,
              this.protocolEpoch,
              !!this.#replayByRow,
              true
            )
          : undefined
      );
      if (operation === "read") this.assertActive();
      if (!finish) return this.skipImage(operation, evidence.skipReason ?? "receipt-unavailable");
      if (this.#closed || !this.driver.db.open) return this.skipImage(operation, "storage-closed");
      if (this.driver.db.inTransaction) return this.skipImage(operation, "receipt-transaction");
      return this.finishImage(request, finish);
    } catch (error) {
      if (operation === "save") throw error;
      this.assertActive();
      this.skipImage(operation, "receipt-error", error);
    }
  }
  private stageCommitImage(previous: string) {
    const started = performance.now();
    if (
      this.#publicationReplayRequired ||
      this.#projections.pending ||
      this.#verifiedFactsStamp !== previous ||
      this.#reconciledStamp !== previous ||
      this.driver.stamp() === previous ||
      this.#temporaryFactShadows.get(...this.profile.tables.map(table => table.name))
    )
      return;
    const day = this.#verificationScope?.();
    const zone = new Date().getTimezoneOffset();
    if (!day || this.#openedZone !== zone || this.projectionDay(zone) !== day) return;
    const staged = this.#backgroundVerification?.stageCommit?.(this, previous, day);
    if (!staged) return;
    const durationMs = performance.now() - started;
    return (stamp: string) => {
      staged.confirm(stamp);
      this.diagnostics.emit("plan", "summary", {
        step: "receipt-save",
        reason: staged.durable === false ? "receipt-facts" : "receipt-checkpoint",
        role: "source",
        count: staged.pages,
        durationMs,
      });
    };
  }
  async saveVerifiedImage() {
    if (!this.#backgroundVerification) return;
    try {
      await this.verifyBackgroundImage("save");
    } catch (error) {
      this.skipImage("save", "receipt-error", error);
    }
  }
  private finishImage(
    request: NonNullable<ReturnType<ReplicaStore["imageRequest"]>>,
    finish: () => boolean | "day-changed" | undefined
  ) {
    const { db, stamp, currentScope, zone, evidence, operation } = request;
    let refreshed = false;
    let projected: readonly string[] = [];
    let verified: string | undefined;
    let reason = "receipt-stale";
    try {
      verified = db.transaction(() => {
        if (this.driver.stamp() !== stamp) return;
        if (
          currentScope !== this.#verificationScope?.() ||
          zone !== new Date().getTimezoneOffset()
        ) {
          reason = "receipt-context-changed";
          return;
        }
        if (this.#temporaryFactShadows.get(...this.profile.tables.map(table => table.name))) {
          reason = "receipt-temporary-schema";
          return;
        }
        const result = finish();
        if (!result) {
          reason =
            evidence.skipReason ??
            (operation === "read" && result === false && this.#backgroundVerification
              ? "receipt-image-changed"
              : "receipt-rejected");
          return;
        }
        if (this.driver.stamp() !== stamp) return;
        if (result === "day-changed") {
          refreshed = true;
          projected = this.refreshStoredProjections("day", evidence.previousDay);
        }
        if (currentScope !== this.#verificationScope?.() || zone !== new Date().getTimezoneOffset())
          throw new Error("核验期间业务日期或时区发生变化");
        return this.driver.stamp();
      })();
    } catch (error) {
      if (operation === "save") throw error;
      this.skipImage(operation, "receipt-error", error);
      return;
    }
    if (!verified || this.driver.stamp() !== verified) return this.skipImage(operation, reason);
    if (operation === "read") {
      if (this.#backgroundVerification) {
        this.#verifiedGeneration = {};
        this.acceptVerifiedFacts(verified, !request.pendingInbox);
      } else this.restoreVerifiedMirror(verified);
      if (evidence.admissionReads) this.#admissions.restoreVerifiedImage(evidence.admissionReads);
      if (evidence.tail && this.#lateEventPolicy)
        this.#eventWindow?.tail.restoreReceipt(evidence.tail);
      this.#projectionScope = currentScope + ":" + zone;
      if (projected.length) this.notify("local", projected);
    }
    // 跨日刷新即使没有写入，也要为新的业务日期重新签发。
    if (!refreshed) this.#verifiedImage = { stamp: verified, context: request.context };
    this.diagnostics.emit("plan", "summary", {
      step: operation === "save" ? "receipt-save" : "receipt-read",
      role: this.#diagnosticRole,
      reason: request.pendingInbox
        ? "receipt-facts"
        : operation === "save"
          ? "receipt-saved"
          : evidence.resumedCommits
            ? "receipt-resumed"
            : "receipt-hit",
      count: evidence.resumedCommits,
    });
    return verified;
  }
  // 墓碑可能仍占用绑定，须逐个匹配现存主键，不能只比较行数。
  private allKeysBound(table: string, column: string): boolean {
    return !this.driver.db
      .prepare(`SELECT 1 FROM main.${quoteIdentifier(table)} AS fact
      WHERE NOT EXISTS (
        SELECT 1 FROM replica_identity i JOIN replica_rows r USING(id)
        WHERE i.table_name=? AND i.local_key=tau_replica_integer_key(fact.${quoteIdentifier(column)})
          AND (r.materialized IS NOT NULL OR r.baseline IS NOT NULL)
      ) LIMIT 1`)
      .get(table);
  }
  private restoreVerifiedMirror(stamp: string): void {
    if (this.#backgroundVerification)
      throw new Error("REPLICA_PLAN_INVALID: 主连接不能重建事实镜像");
    this.diagnostics.emit("plan", "start", { step: "fact-mirror", role: this.#diagnosticRole });
    const db = this.driver.db;
    const mirror = db.transaction(() => {
      if (stamp !== this.driver.stamp()) throw new Error("复制快照读取期间发生变化，请重试");
      if ((db.pragma("foreign_key_check") as unknown[]).length)
        throw new Error("冷开复制快照未通过外键核验");
      // 整份映像已经核对过物理主键单射与行数，直接按既有绑定排除本机原件。
      const local = new LocalRows(db, this.profile, this.codecs, undefined, this.#localScope);
      const bound = db.prepare(`SELECT 1 FROM replica_identity i JOIN replica_rows r USING(id)
        WHERE i.table_name=? AND i.local_key=? AND (r.materialized IS NOT NULL OR r.baseline IS NOT NULL)`);
      return createFactMirror(this.driver, this.profile, table => {
        if (!local.tables.has(table.name)) return;
        const direct = local.hasLocalCodec(table.name);
        if (
          !direct &&
          this.driver.copyFactTable &&
          table.identity === "allocated" &&
          table.primaryKey.length === 1 &&
          this.allKeysBound(table.name, table.primaryKey[0])
        )
          return;
        const keys = table.primaryKey.map(column =>
          table.columns.findIndex(item => item.name === column)
        );
        const missing = (key: readonly NativeScalar[]) =>
          !bound.get(table.name, encodeStoredKey(key.map(sqlValue)));
        return values =>
          (direct && local.isLocal(table, local.row(table, values), undefined, true)) ||
          missing(keys.map(index => values[index]));
      });
    })();
    if (stamp !== this.driver.stamp()) {
      mirror.close();
      throw new Error("复制快照读取期间发生变化，请重试");
    }
    this.#factMirror = mirror;
    this.acceptVerifiedFacts(stamp);
  }
  private acceptVerifiedFacts(stamp: string, settled = true, admissionReads?: unknown[][]) {
    this.#privateCandidates = undefined;
    this.#admissions.restoreVerifiedImage(admissionReads);
    this.#verifiedFactsStamp = stamp;
    this.#reconciledStamp = settled ? stamp : undefined;
    this.#projections.complete();
    this.#publicationReplayRequired = false;
  }
  private reconcileForWrite(step: "before-write" | "after-write"): void {
    this.checkFailedReplay();
    const started = Date.now();
    this.reconcile();
    const durationMs = Date.now() - started;
    if (durationMs >= 500)
      this.diagnostics.changed("plan", "summary", {
        role: this.#diagnosticRole,
        step,
        durationMs,
        mode: this.#replay.mode,
        count: this.#replay.events,
      });
  }
  reconcile(): void {
    this.reconcileWithReplayFields();
  }
  reconcileWithReplayFields(fields?: FullReplayOptions["fields"]): void {
    this.assertActive();
    this.requireCapturedPrefix();
    if (this.#preparingApply) return;
    // 回收授权可能晚于原事件到达。授权本身不改变数据库水位，不能复用此前的等待结果。
    const maintenance = this.#applyingMaintenance;
    const newlyAdmitted =
      maintenance &&
      !this.driver.db
        .prepare("SELECT 1 FROM replica_applications WHERE event_id=? AND status='applied'")
        .get(maintenance.id);
    if (!newlyAdmitted && this.#reconciledStamp === this.driver.stamp()) return;
    this.requireLocalPlanning();
    if (!newlyAdmitted && !this.#verifiedFactsStamp && this.verifiedImage("read")) return;
    for (let attempt = 0; attempt < 3; attempt++) {
      const profile = this.state().profile_hash;
      if (
        this.commit(this.prepareReplay({ fields })) !== "stale" &&
        this.state().profile_hash === profile
      )
        return;
    }
    throw new Error("复制数据持续变化，原输入已保留，请稍后重试");
  }
  private requireLocalPlanning() {
    if (!this.#backgroundVerification) return;
    this.#onReconcileNeeded?.();
    throw new Error("REPLICA_VERIFICATION_PENDING: 资料库需要后台协调，本次操作未执行");
  }
  /** 仅供隔离副本试算。实际安装只接受经原基线全量重放验证的变化集。 */
  previewFactRepair() {
    const { driver, profile } = this;
    const db = driver.db;
    const tables = profile.tables.map(table => table.name);
    const updates = planFactUpdates(
      driver,
      profile,
      this.rowStorage,
      this.codecs,
      this.#localScope
    );
    if (driver.pages && (db.inTransaction || this.#diagnosticRole !== "candidate"))
      throw new Error("REPLICA_PLAN_INVALID");
    let released = false;
    db.exec("SAVEPOINT preview_repair");
    try {
      driver.start(tables);
      let changes;
      try {
        withReplicaInstallScope(
          db,
          () => {
            for (const { sql, values } of updates) {
              if (db.prepare(sql).run(...values).changes !== 1)
                throw new Error("REPLICA_PLAN_STALE");
            }
          },
          { required: true }
        );
        changes = driver.take();
      } finally {
        driver.stop();
      }
      db.exec("ROLLBACK TO preview_repair");
      if (changes.length > 8 * 1024 * 1024) throw new Error("REPLICA_REPAIR_TOO_LARGE");
      const effects = driver.inspect(changes);
      if (
        effects.length !== updates.length ||
        effects.some(row => row.operation !== "update" || row.indirect)
      )
        throw new Error("REPLICA_REPAIR_UNEXPECTED_EFFECT");
      driver.applyVerified(changes, tables, effects);
      if (db.prepare("PRAGMA foreign_key_check").get()) throw new Error("REPLICA_REPAIR_INVALID");
      // 分页镜像只能分叉已提交的页，先在即将销毁的私有候选中落页。
      if (driver.pages) {
        db.exec("RELEASE preview_repair");
        released = true;
      }
      // 收件已落盘但还没有裁决时，当前事实只应与收件前的历史相符。
      const pending = new Set(
        db
          .prepare(
            `SELECT DISTINCT e.id FROM replica_inbox i JOIN replica_events e ON e.id=i.event_id
           WHERE i.status='received' AND e.equivocated=0
           AND NOT EXISTS(SELECT 1 FROM replica_applications a WHERE a.event_id=e.id)
           AND NOT EXISTS(SELECT 1 FROM replica_outbox o WHERE o.event_id=e.id)`
          )
          .pluck()
          .all() as string[]
      );
      if (pending.size) {
        this.verifyReplay(pending);
        // 只在隔离快照试装收件，交给正式库的补丁不含收件及回执。
        if (this.commit(this.prepareOnce(false, undefined, true)) === "stale")
          throw new Error("REPLICA_PLAN_STALE");
      }
      this.assertOriginalReplay();
      if (pending.size && db.prepare("PRAGMA foreign_key_check").get())
        throw new Error("REPLICA_REPAIR_INVALID");
      return { changes, tables, affected: effects.map(row => row.table) };
    } finally {
      if (!released) db.exec("ROLLBACK TO preview_repair; RELEASE preview_repair");
    }
  }
  refreshArchiveBoundary() {
    this.#archive = undefined;
    this.#baselineIdentity = undefined;
    this.#peerHorizon = undefined;
    this.#replayCheckpoint = undefined;
  }
  resetArchivePlanning() {
    this.refreshArchiveBoundary();
    this.invalidatePlanning();
  }
  #archive?: ArchiveBoundary | null;
  archiveStart() {
    if (this.#archive === undefined)
      this.#archive = archiveBoundary(this.state().checkpoint) ?? null;
    return this.#archive ?? undefined;
  }
  upgradeArchiveRow(row: unknown, profile: string, checkpoint: string) {
    if (!this.#history.accepts(profile)) throw new Error("REPLICA_SCHEMA_HISTORY_INVALID");
    return this.#history.rows([row], profile, checkpoint)[0];
  }
  async archiveReplayRows(candidate: Readonly<Record<string, string>>) {
    this.requireLocalPlanning();
    const stamp = this.driver.stamp();
    const { candidate: fixed } = await inspectArchiveProgress(this, {
      common: candidate,
      waiting: [],
    });
    if (canonicalJson(candidate) !== canonicalJson(fixed)) return;
    const clock = this.archiveClock(candidate);
    if (!clock || this.driver.stamp() !== stamp || this.verifyReplay()) return;
    let changes: Map<string, LogicalRow | null> | undefined;
    const token = this.prepareOnce(false, undefined, true, undefined, undefined, undefined, {
      clock,
      capture(rows, current) {
        const result = new Map(rows.map(row => [referenceKey(row.ref), row]));
        changes = new Map();
        for (const row of current) {
          const key = referenceKey(row.ref),
            at = result.get(key);
          if (!at || !sameLogicalRow(at, row)) changes.set(key, at ?? null);
          result.delete(key);
        }
        if (result.size) throw new Error("REPLICA_ARCHIVE_INVALID");
      },
    });
    this.#prepared.delete(token);
    if (changes && stamp === this.driver.stamp()) return { clock, changes };
  }
  private archiveClock(candidate: Readonly<Record<string, string>>) {
    if (this.protocolEpoch >= 2 || !settledReplay(this) || this.#history.hasFutureSchema) return;
    const previous = this.archiveStart();
    if (previous && !replicaVectorCovers(candidate, previous.covered)) return;
    let clock = 0n;
    const read = this.driver.db
      .prepare("SELECT lamport FROM replica_events WHERE actor=? AND sequence=?")
      .safeIntegers()
      .pluck();
    for (const [actor, sequence] of Object.entries(candidate)) {
      if (sequence === "0" || previous?.covered[actor] === sequence) continue;
      const last = read.get(actor, BigInt(sequence)) as bigint | undefined;
      if (!last) return;
      if (last > clock) clock = last;
    }
    return clock;
  }
  /** 只在固定的本机副本上生成。完整历史、前段和尾段三份规划都不安装。 */
  async buildLocalReplayBaseline(): Promise<string | undefined> {
    this.requireLocalPlanning();
    const stamp = this.driver.stamp();
    if (this.protocolEpoch >= 2) return;
    const progress = await inspectArchiveProgress(this);
    if (stamp !== this.driver.stamp()) return;
    const clock = this.archiveClock(progress.candidate);
    if (!clock) return;
    // 曾经排队重试的发布组可能被后到的首轮创建抢占唯一键。
    const reordered = this.verifyReplay();
    if (reordered) return;
    const build: { clock: bigint; cache?: string } = { clock };
    const token = this.prepareOnce(false, undefined, true, undefined, undefined, undefined, build);
    this.#prepared.delete(token);
    if (!build.cache || this.driver.stamp() !== stamp) return;
    const proof = this.localReplayPlan(build.cache);
    if (!proof) return;
    this.#prepared.delete(proof);
    if (this.driver.stamp() === stamp) return build.cache;
  }
  private localReplayPlan(cache: string) {
    if (
      this.protocolEpoch >= 2 ||
      this.#history.hasFutureSchema ||
      this.state().profile_hash !== this.profile.hash
    )
      return;
    try {
      const stamp = this.driver.stamp();
      const prefix = readLocalReplay(this, cache, settlementVersion(!!this.#replayByRow));
      if (!prefix || stamp !== this.driver.stamp()) return;
      const token = this.prepareOnce(false, undefined, true, undefined, undefined, prefix);
      const plan = this.#prepared.get(token);
      if (
        plan &&
        !plan.rowsChanged &&
        !plan.outcomesChanged &&
        !plan.adoption &&
        !plan.reordered &&
        plan.stamp === stamp &&
        stamp === this.driver.stamp()
      )
        return token;
      this.#prepared.delete(token);
    } catch {
      // 可丢弃证明损坏或无法接续，仍须由原路径独立核验。
    }
  }
  assertLocalReplay(cache?: string): boolean {
    this.requireLocalPlanning();
    const token = cache && this.localReplayPlan(cache);
    if (!token) {
      this.assertOriginalReplay();
      return false;
    }
    this.#prepared.delete(token);
    return true;
  }
  assertOriginalReplay(prefix?: RollupReplayPrefix): void {
    this.requireLocalPlanning();
    this.verifyReplay(undefined, prefix);
  }
  private verifyReplay(pendingRepairEvents?: ReadonlySet<string>, prefix?: RollupReplayPrefix) {
    const token = this.prepareOnce(false, undefined, true, undefined, pendingRepairEvents, prefix),
      prepared = this.#prepared.get(token);
    this.#prepared.delete(token);
    if (!prepared || prepared.rowsChanged || prepared.outcomesChanged)
      throw new Error("REPLICA_ROLLUP_INVALID: 当前状态与原基线完整重放不符，原材料保留");
    return !!prepared.reordered;
  }
  private refreshStoredProjections(mode: "day" | "all", previousDay?: string): readonly string[] {
    const projected =
      mode === "day"
        ? this.#projections.refreshDay(previousDay)
        : this.#projections.apply(undefined);
    if (projected.length)
      this.driver.db
        .prepare("UPDATE replica_state SET revision=? WHERE id='main'")
        .run(increment(this.state().revision));
    return projected;
  }
  refreshProjections(): void | Promise<void> {
    this.assertActive();
    if (this.#backgroundVerification && this.#reconciledStamp !== this.driver.stamp())
      return this.reconcileRemote({ retryStale: true }).then(() =>
        this.refreshSettledProjections()
      );
    this.refreshSettledProjections();
  }
  private refreshSettledProjections(): void {
    this.reconcile();
    if (
      this.#projectionScope &&
      this.#projectionScope ===
        this.#verificationScope?.() + ":" + new Date().getTimezoneOffset() &&
      !this.#projections.pending
    ) {
      if (!this.#backgroundVerification) this.#projectionScope = undefined;
      return;
    }
    const currentScope = this.#verificationScope?.();
    const dayOnly = !!(
      this.#backgroundVerification &&
      currentScope &&
      this.#projectionScope &&
      !this.#projections.pending
    );
    const zone = new Date().getTimezoneOffset();
    const previousDay = this.projectionDay(zone);
    this.#projectionScope = undefined;
    if (!this.projectionTables.length) return;
    let projected: readonly string[] = [];
    let stamp: string | undefined;
    this.driver.db
      .transaction(() => {
        if (this.#verifiedFactsStamp !== this.driver.stamp())
          throw new Error("派生刷新前事实水位变化，请重试");
        projected = this.refreshStoredProjections(dayOnly ? "day" : "all", previousDay);
        if (zone !== new Date().getTimezoneOffset() || currentScope !== this.#verificationScope?.())
          throw new Error("核验期间业务日期或时区发生变化");
        stamp = this.driver.stamp();
      })
      .immediate();
    this.#projections.complete();
    if (this.#projections.changeset) this.updateFactMirror(this.#projections.changeset);
    if (stamp) {
      this.#verifiedFactsStamp = stamp;
      this.#reconciledStamp = stamp;
      if (this.#backgroundVerification && currentScope)
        this.#projectionScope = currentScope + ":" + new Date().getTimezoneOffset();
    }
    if (projected.length) this.notify("local", projected);
  }
  close(
    options: {
      keepDatabase?: boolean;
    } = {}
  ): void {
    if (!options.keepDatabase && !this.#backgroundVerification) {
      try {
        this.verifiedImage("save");
      } catch (error) {
        this.skipImage("save", "receipt-error", error);
      }
    }
    this.#closed = true;
    this.#installationTurn?.release();
    this.#listeners.clear();
    this.#incrementalPlanner?.reset();
    this.#factMirror?.close();
    if (!options.keepDatabase) this.driver.close();
  }
  /** 只在当前事实已核验时签发进程内见证；原生确认仍由原CAS边界完成。 */
  verifyCommitMaterial(input: ReplicaCommitMaterial): ReplicaCommitVerification | undefined {
    if (
      this.#depth ||
      this.driver.db.inTransaction ||
      this.#verifiedFactsStamp !== this.driver.stamp()
    )
      return;
    const state = this.state();
    if (
      state.source_id !== this.configuration.source ||
      state.epoch !== this.configuration.epoch ||
      state.actor_id !== this.configuration.actor ||
      state.profile_hash !== this.profile.hash
    )
      return;
    const verification: ReplicaCommitVerification = Object.freeze({
      [verificationBrand]: true as const,
    });
    commitVerifications.set(verification, {
      scope: canonicalJson([this.configuration, this.profile.hash]),
      digest: commitMaterialDigest(input),
      replayRequired: this.#publicationReplayRequired,
      window: input.batches?.length ? this.#eventWindow?.fork() : undefined,
      retained: this.#capturedRetained,
    });
    this.#capturedRetained = false;
    return verification;
  }
  /** 同一原生前值上的精确回放可沿用另一规划观察已完成的事实核验。 */
  installVerifiedCommit(
    input: ReplicaCommitMaterial,
    verification: ReplicaCommitVerification | undefined,
    tables: readonly string[]
  ): boolean {
    if (
      !verification ||
      this.#depth ||
      this.driver.db.inTransaction ||
      this.#verifiedFactsStamp !== this.driver.stamp()
    )
      return false;
    const proof = commitVerifications.get(verification);
    if (
      !proof ||
      proof.scope !== canonicalJson([this.configuration, this.profile.hash]) ||
      proof.digest !== commitMaterialDigest(input)
    )
      return false;
    const state = this.state();
    if (
      state.source_id !== this.configuration.source ||
      state.epoch !== this.configuration.epoch ||
      state.actor_id !== this.configuration.actor ||
      state.profile_hash !== this.profile.hash
    )
      return false;
    const driver = this.driver;
    const previousStamp = driver.stamp();
    const captured = (input.batches ?? []).flatMap(bytes => driver.inspect(bytes));
    const changes = [...captured, ...driver.inspect(input.bytes)];
    let facts: Uint8Array = new Uint8Array();
    let confirmAdmission: (() => void) | undefined;
    driver.startDelta(this.profile.tables.map(table => table.name));
    try {
      driver.db.transaction(() => {
        driver.db.pragma("defer_foreign_keys=ON");
        for (const bytes of input.batches ?? [])
          driver.runVerified(driver.inspect(bytes), tables, () => driver.applyCaptured(bytes));
        if (input.bytes.length) driver.applyVerified(input.bytes, tables);
        applyAllocatorSequences(driver, input.sequences, tables);
        facts = driver.takeDelta();
        confirmAdmission = this.#admissions.prepare(
          codecAdmissionChanges(this.profile, driver.inspect(facts)),
          undefined,
          undefined,
          input.batches?.length && this.#factMirror && !proof.retained ? this.#excluded : undefined
        );
      })();
    } finally {
      driver.stopDelta();
    }
    confirmAdmission?.();
    if (
      this.#projections.preservesFacts(
        changes.filter(row => !this.#localObservationTables.has(row.table))
      )
    ) {
      this.invalidatePlanning({
        previousStamp,
        changes,
        captureBytes: proof.retained
          ? undefined
          : input.batches?.reduce((sum, batch) => sum + batch.length, 0),
      });
      return true;
    }
    this.#verifiedFactsStamp = driver.stamp();
    this.#reconciledStamp = undefined;
    this.#publicationReplayRequired ||= proof.replayRequired;
    this.restoreVerifiedWindow(proof.window);
    if (input.batches?.length && !proof.retained)
      this.#projections.queueCaptured(
        captured,
        input.batches.reduce((size, bytes) => size + bytes.length, 0)
      );
    else this.#projections.invalidate();
    this.updateFactMirror(facts);
    return true;
  }
  private restoreVerifiedWindow(window: ReplicaEventWindow | undefined): void {
    if (
      window &&
      this.#eventWindow &&
      !this.#publicationReplayRequired &&
      window.maxTransactions === this.#eventWindow.maxTransactions &&
      window.maxBytes === this.#eventWindow.maxBytes
    )
      this.#eventWindow = window.fork();
    else this.#eventWindow?.clear();
  }
  /** 本机私有表及纯投影更新不改变已核验事实，派生读取依赖仍需重新计算。 */
  invalidatePlanning(confirmed?: {
    previousStamp: string;
    changes: readonly CapturedRow[];
    captureBytes?: number;
  }): void {
    if (this.#depth || this.driver.db.inTransaction)
      throw new Error("复制规划缓存只能在空闲观察上失效");
    const changedTables = confirmed ? [...new Set(confirmed.changes.map(row => row.table))] : [];
    const projectionChanges =
      confirmed?.changes.filter(row => !this.#localObservationTables.has(row.table)) ?? [];
    const preserveFacts =
      confirmed &&
      this.#verifiedFactsStamp === confirmed.previousStamp &&
      this.#projections.preservesFacts(projectionChanges);
    // 事实未变只能沿用事实核验，不能据此断言所有派生数据已经协调。
    if (preserveFacts && projectionChanges.length) {
      if (confirmed.captureBytes === undefined) this.#projections.invalidate();
      else this.#projections.queueCaptured(projectionChanges, confirmed.captureBytes);
    }
    const inputs = this.#publicationPolicy?.localInputs;
    const publicationAffected =
      this.#publicationPolicy &&
      (inputs === undefined || (confirmed && changedTables.some(table => inputs.includes(table))));
    if (
      preserveFacts &&
      (this.#reconciledStamp === confirmed.previousStamp ||
        (this.#pageSession && this.#cleanMetadataStamp === confirmed.previousStamp)) &&
      !this.#projections.pending &&
      !this.#publicationReplayRequired &&
      !publicationAffected &&
      !this.#projections.observesLocalTables(changedTables)
    ) {
      this.#verifiedFactsStamp = this.driver.stamp();
      // 页租约切换后仍可沿用未受本机私有写入影响的投影，但不能据此跳过待收事件的协调。
      if (this.#reconciledStamp === confirmed.previousStamp)
        this.#reconciledStamp = this.#verifiedFactsStamp;
      else this.#cleanMetadataStamp = this.#verifiedFactsStamp;
      this.updateFactMirror(new Uint8Array(), projectionChanges);
      return;
    }
    this.#reconciledStamp = undefined;
    if (!preserveFacts) this.#privateCandidates = undefined;
    this.#verifiedFactsStamp = preserveFacts ? this.driver.stamp() : undefined;
    if (!preserveFacts || publicationAffected) this.#publicationReplayRequired = true;
    if (this.#publicationReplayRequired || changedTables.length) this.#eventWindow?.clear();
    if (preserveFacts) this.updateFactMirror(new Uint8Array(), projectionChanges);
    else {
      this.#factMirror?.close();
      this.#factMirror = undefined;
      this.#verifiedGeneration = undefined;
      this.#admissions.invalidate();
    }
    this.#projections.invalidate(preserveFacts ? changedTables : undefined);
  }
  // 私有地址随核验结果一起交接。已签发的地址集合不能被后续未提交候选改写。
  private updatePageExclusions(bytes: Uint8Array, promoted: readonly IdentityBinding[]) {
    const original = this.#excluded;
    if (!original || !this.#pageLocalTables?.size || (!bytes.length && !promoted.length))
      return false;
    let next: Map<string, ReplicaRowAddress> | undefined;
    const edit = () => (next ??= new Map(original));
    for (const binding of promoted) {
      const id = localKey(binding.ref.table, binding.local);
      if (original.has(id) && this.rowStorage.binding(binding.ref.table, binding.local))
        edit().delete(id);
    }
    let refresh = false;
    if (bytes.length) {
      const changes = this.driver.inspect(bytes);
      const local = new LocalRows(
        this.driver.db,
        this.profile,
        this.codecs,
        undefined,
        this.#localScope
      );
      for (const address of codecAdmissionChanges(this.profile, changes)) {
        if (!local.tables.has(address.table)) continue;
        const id = localKey(address.table, address.key);
        if (original.has(id)) refresh = true;
        const table = replicationTable(this.profile, address.table);
        const binding = this.rowStorage.binding(table.name, address.key);
        const row = !binding && local.read(table, address.key.map(bindValue));
        if (!row) {
          if (original.has(id)) edit().delete(id);
          continue;
        }
        if (!local.isLocal(table, row)) throw new Error("分页观察缺少事实身份");
        edit().set(id, address);
        refresh = true;
      }
    }
    if (next) this.#excluded = next;
    return refresh;
  }
  private updateFactMirror(
    bytes: Uint8Array,
    projections: readonly CapturedRow[] = [],
    adoption?: LocalAdoption,
    retained: readonly IdentityBinding[] = []
  ): void {
    const mirror = this.#factMirror;
    try {
      if (!mirror) {
        if (this.#verifiedGeneration && this.#incrementalPlanner) {
          if (retained.length || adoption) this.#incrementalPlanner.reset();
          else this.#incrementalPlanner.advance(this.#verifiedGeneration, bytes, projections);
        }
        return;
      }
      const refreshPrivate = this.updatePageExclusions(bytes, [
        ...retained,
        ...(adoption?.bindings ?? []),
      ]);
      mirror.db.transaction(() => {
        if (adoption) {
          mirror.db.pragma("defer_foreign_keys=ON");
          stageLocalOriginals(mirror, this.profile, adoption.rows);
        }
        if (retained.length || refreshPrivate) {
          const addresses = new Map(
            retained.map(binding => [
              localKey(binding.ref.table, binding.local),
              { table: binding.ref.table, key: binding.local },
            ])
          );
          for (const change of this.driver.inspect(bytes)) {
            const table = replicationTable(this.profile, change.table);
            for (const values of [change.oldValues, change.newValues]) {
              const key = table.primaryKey.map(column => {
                const index = table.columns.findIndex(item => item.name === column);
                return values[index] === undefined ? change.oldValues[index] : values[index];
              });
              if (key.some(value => value === undefined)) continue;
              const sql = key.map(value => sqlValue(value!));
              addresses.set(localKey(table.name, sql), { table: table.name, key: sql });
            }
          }
          mirror.db.pragma("defer_foreign_keys=ON");
          for (const address of addresses.values()) {
            const table = replicationTable(this.profile, address.table);
            mirror.db
              .prepare(
                `DELETE FROM ${quoteIdentifier(table.name)} WHERE ${table.primaryKey.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`
              )
              .run(...address.key.map(bindValue));
          }
          for (const address of addresses.values()) {
            const table = replicationTable(this.profile, address.table),
              binding = this.rowStorage.binding(table.name, address.key);
            if (!binding || this.rowStorage.current(binding.ref)?.deleted !== false) continue;
            const row = this.driver.db
              .prepare(
                `SELECT * FROM ${quoteIdentifier(table.name)} WHERE ${table.primaryKey.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`
              )
              .get(...address.key.map(bindValue)) as Record<string, NativeScalar> | undefined;
            if (row)
              mirror.db
                .prepare(
                  `INSERT INTO ${quoteIdentifier(table.name)}(${table.columns.map(column => quoteIdentifier(column.name)).join(",")}) VALUES(${table.columns.map(() => "?").join(",")})`
                )
                .run(...table.columns.map(column => row[column.name]!));
          }
        } else if (bytes.length) mirror.apply(bytes);
        syncFactProjections(mirror, this.profile, projections);
        syncFactSequences(this.driver, mirror, this.profile);
      })();
      if (retained.length || adoption) this.#incrementalPlanner?.reset();
      else this.#incrementalPlanner?.advance(mirror, bytes, projections);
    } catch (error) {
      mirror?.close();
      this.#factMirror = undefined;
      this.#verifiedGeneration = undefined;
      this.diagnostics.changed("plan", "stale", { role: this.#diagnosticRole }, error);
    }
  }
}
