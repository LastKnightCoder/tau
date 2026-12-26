import type {
  ReplicaArchiveInspection,
  ReplicaArchiveState,
  ReplicaArchiveTask,
} from "@tau/database-replication/archive-coordinator";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import type {
  ReplicaLocalSettlement,
  ReplicaTransferReceipt,
} from "@tau/database-replication/transport";
import type { ReplicaSyncProgress } from "@tau/database-replication/progress";
import type {
  ReplicaBacklog,
  ReplicaInputRetry,
  ReplicaInputRetryMode,
} from "@tau/database-replication/backlog";
import type { CapturedSourceOptions } from "@tau/database-replication/captured-source";
import type { ReplicaCheckpointPublicationReceipt } from "@tau/database-replication/checkpoint-transfer";
import type { ReplicaDiagnosticEvent } from "@tau/database-replication/diagnostics";
import type {
  ReplicaFieldOriginal,
  ReplicaFieldOriginalRequest,
} from "@tau/database-replication/field-original";
import type { ReplicaFramePage } from "@tau/database-replication/frame-pages";
import type { ReplicaHistoryGcEndpoint } from "@tau/database-replication/main/history-gc-endpoint";
import type { ProfileAnchor } from "@tau/database-replication/main/profile-material";
import type { ReplicaPeerEndpoint } from "@tau/database-replication/peers";
import type { PublicationFlushResult } from "@tau/database-replication/publication-queue";
import type { ReplicaResourceGcScope } from "@tau/database-replication/resource-gc";
import type {
  ReplicaResourceGcParticipation,
  ReplicaResourceGcProbeInspection,
  ReplicaResourceGcRequest,
} from "@tau/database-replication/resource-gc-participant";
import type { ReplicaRetentionRoots } from "@tau/database-replication/retention-roots";
import type {
  ReplicaRollupEndpoint,
  RollupFrameRequest,
} from "@tau/database-replication/rollup-installation";
import type {
  ReplicaAdmittedPublication,
  ReplicaCommitted,
  ReplicaConfiguration,
  ReplicaStore,
  ReplicaStoreOptions,
} from "@tau/database-replication/store";
import type { ReplicaSchemaAnnouncement } from "@tau/database-replication/unknown-state";
import type {
  LogicalRow,
  ReplicaCheckpoint,
  ReplicationProfile,
  RowReference,
} from "@tau/db-schema/replication";
import type { MobileCaptureScope } from "../replica-capture";
import type { createMobileReplicaEndpoint } from "../replica-endpoint";
// 只有还停留在旧登记规则的候选需要预检。升级后安全登记仍指向最初规则，必须同时比较活动配置。
export function needsOriginalVerification(
  scope: MobileCaptureScope,
  options: WorkerReplicaOptions
) {
  const anchor = options.profileAnchor;
  return (
    !!anchor &&
    anchor.schemaRevision < SCHEMA_REVISION &&
    anchor.profileHash === scope.configuration.profileHash
  );
}

export interface UpgradeVisibility {
  readonly type: "upgradeVisibility";
  readonly foreground: boolean;
}
export interface InterruptVerification {
  readonly type: "interruptVerification";
}
export interface MobileReplicaLiveRoots {
  readonly complete: boolean;
  readonly roots: readonly RowReference[];
  readonly stamp: string;
}
export interface MobileReplicaResourcePins {
  readonly complete: boolean;
  readonly ids: readonly string[];
  readonly stamp: string;
}

type PeerCalls = {
  [K in keyof (ReplicaPeerEndpoint & ReplicaRollupEndpoint)]: {
    input: Parameters<(ReplicaPeerEndpoint & ReplicaRollupEndpoint)[K]>[0];
    output: Awaited<ReturnType<(ReplicaPeerEndpoint & ReplicaRollupEndpoint)[K]>>;
  };
};

export type WorkerReplicaOptions = Pick<
  CapturedSourceOptions,
  "policies" | "maxBatches" | "maxBytes"
> &
  Pick<
    ReplicaStoreOptions,
    "eventWindow" | "previousProfiles" | "protocolEpoch" | "compatibleReadEpochs"
  > & {
    readonly profile?: ReplicationProfile;
    readonly profileAnchor?: ProfileAnchor;
  } & (
    | { readonly bootstrap?: "create" }
    | {
        readonly bootstrap: "join";
        readonly schemaRevision: number;
        readonly archiveJoin?: boolean;
      }
  );
export type WorkerReplicaDiagnostics = Awaited<
  ReturnType<typeof createMobileReplicaEndpoint>
>["diagnostics"];
type HistoryGcCalls = {
  [K in keyof ReplicaHistoryGcEndpoint as `historyGc${Capitalize<K>}`]: {
    input: Parameters<ReplicaHistoryGcEndpoint[K]>[0];
    output: Awaited<ReturnType<ReplicaHistoryGcEndpoint[K]>>;
  };
};
export interface WorkerReplicaCalls extends PeerCalls, HistoryGcCalls {
  archiveStart: { input: undefined; output: ReturnType<ReplicaStore["archiveStart"]> };
  localSequence: { input: undefined; output: string };
  diagnosticRound: { input: string; output: void };
  flushPageReceipt: { input: "idle" | "suspend"; output: void };
  previewRepair: {
    input: { scope: MobileCaptureScope; anchor: ProfileAnchor };
    output: { expected: string; changes: string; digest: string };
  };
  upgrade: {
    input: {
      scope: MobileCaptureScope;
      anchor: ProfileAnchor;
      resumeHistory?: boolean;
      catalog?: readonly import("@tau/database-replication/catalog").ReplicationCatalogTable[];
      boundary?: {
        id: string;
        layout?: string;
        replay?: { segment: string; profile: string };
        original: MobileCaptureScope["configuration"];
        through: number;
      };
      policies?: Readonly<Record<string, import("@tau/db-schema/replication").TablePolicy>>;
    };
    output: "resume-history" | void;
  };
  bootstrap: {
    input: {
      scope: MobileCaptureScope;
      options: Extract<WorkerReplicaOptions, { bootstrap: "join" }>;
    };
    output: void;
  };
  resetArchivePlanning: { input: undefined; output: void };
  inspectArchive: { input: ReplicaArchiveState; output: ReplicaArchiveInspection | undefined };
  buildArchive: {
    input: {
      scope: MobileCaptureScope;
      options: WorkerReplicaOptions;
      task?: ReplicaArchiveTask;
      resume?: ReplicaArchiveState;
      collect?: boolean;
    };
    output: string | undefined;
  };
  setLocalReplay: { input: string; output: void };
  open: {
    input: { scope: MobileCaptureScope; options: WorkerReplicaOptions; localReplay?: string };
    output: {
      configuration: ReplicaConfiguration;
      profile: ReplicationProfile;
      protocolEpoch?: number;
      compatibleReadEpochs?: readonly number[];
    };
  };
  receive: {
    input: { bytes: Uint8Array; sourceProtocolEpoch?: number };
    output: "known" | "incompatible" | "invalid";
  };
  receivePeerBatch: { input: readonly Uint8Array[]; output: ("known" | "invalid")[] };
  receiveBatch: {
    input: { frames: readonly Uint8Array[]; sourceProtocolEpoch: number };
    output: readonly ("known" | "incompatible" | "invalid")[];
  };
  retryRejectedInputs: { input: ReplicaInputRetryMode; output: ReplicaInputRetry };
  reconcile: { input: { force: boolean; target: string } | undefined; output: void };
  retentionRoots: { input: string; output: ReplicaRetentionRoots };
  fieldOriginal: { input: ReplicaFieldOriginalRequest; output: ReplicaFieldOriginal | undefined };
  resourceGcScope: { input: undefined; output: ReplicaResourceGcScope };
  resourceGcProbe: { input: Uint8Array; output: ReplicaResourceGcProbeInspection };
  resourceGcParticipation: {
    input: ReplicaResourceGcRequest;
    output: ReplicaResourceGcParticipation;
  };
  resourceCollectionHeld: { input: undefined; output: boolean };
  admitMaintenancePublication: { input: unknown; output: ReplicaAdmittedPublication };
  prepareReferenceTarget: { input: string; output: void };
  frames: { input: undefined; output: readonly Uint8Array[] };
  schemaHistory: { input: undefined; output: Uint8Array | undefined };
  readFieldObject: {
    input: { kind: "chunks" | "pages" | "roots"; hash: string };
    output: Uint8Array | undefined;
  };
  writeFieldObject: {
    input: { kind: "chunks" | "pages" | "roots"; hash: string; bytes: Uint8Array };
    output: void;
  };
  schemaMaterial: { input: undefined; output: Uint8Array };
  acceptSchema: { input: ReplicaSchemaAnnouncement; output: void };
  rebuildRollupPage: {
    input: RollupFrameRequest;
    output: Uint8Array | undefined;
  };
  framesPage: { input: string | undefined; output: ReplicaFramePage };
  knownEncodings: { input: readonly string[]; output: readonly string[] };
  backlog: { input: undefined; output: ReplicaBacklog };
  prepareLocal: { input: undefined; output: void };
  prepareCaptured: { input: WorkerReplicaCalls["open"]["input"]; output: void };
  verifyLocal: { input: undefined; output: void };
  settleLocal: { input: undefined; output: ReplicaLocalSettlement };
  flushPublications: { input: undefined; output: PublicationFlushResult };
  refreshProjections: { input: undefined; output: void };
  transferReceipt: { input: undefined; output: ReplicaTransferReceipt | undefined };
  confirmTransfer: { input: ReplicaTransferReceipt; output: void };
  checkpointPublicationReceipt: {
    input: undefined;
    output: ReplicaCheckpointPublicationReceipt | undefined;
  };
  confirmCheckpointPublication: { input: ReplicaCheckpointPublicationReceipt; output: void };
  readRollupPage: { input: { slot: string; limit: number }; output: Uint8Array | undefined };
  writeRollupPage: { input: { slot: string; bytes: Uint8Array }; output: void };
  clearRollupPages: { input: undefined; output: void };
  checkpointDescribe: {
    input: "current" | "publication";
    output: { header: ReplicaCheckpoint; rowCount: number };
  };
  checkpointOpen: {
    input: {
      kind: WorkerReplicaCalls["checkpointDescribe"]["input"];
      expected: WorkerReplicaCalls["checkpointDescribe"]["output"];
    };
    output: number;
  };
  checkpointNext: { input: number; output: IteratorResult<readonly LogicalRow[], undefined> };
  checkpointClose: { input: number; output: void };
  diagnostics: { input: undefined; output: WorkerReplicaDiagnostics };
  rows: { input: string; output: Record<string, unknown>[] };
}
export type WorkerReplicaCall = {
  [K in keyof WorkerReplicaCalls]: {
    type: "call";
    id: number;
    method: K;
    input: WorkerReplicaCalls[K]["input"];
  };
}[keyof WorkerReplicaCalls];
export type WorkerNativeReply = { type: "nativeReply"; id: number } & (
  | { ok: true; value: unknown }
  | { ok: false; error: string }
);
export interface HistoryTarget {
  contentId: number;
  document: string;
  hash: string;
}

export function historyTarget(error: unknown): HistoryTarget | undefined {
  if (!(error instanceof Error) || !("historyTarget" in error)) return;
  const value = error.historyTarget;
  if (
    !value ||
    typeof value !== "object" ||
    !("contentId" in value) ||
    typeof value.contentId !== "number" ||
    !Number.isSafeInteger(value.contentId) ||
    value.contentId <= 0 ||
    !("document" in value) ||
    typeof value.document !== "string" ||
    !value.document ||
    value.document.length > 256 ||
    !("hash" in value) ||
    typeof value.hash !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.hash)
  )
    return;
  return { contentId: value.contentId, document: value.document, hash: value.hash };
}

export type WorkerReplicaReply =
  | { type: "upgradePaused" }
  | { type: "progress"; id?: number; progress: ReplicaSyncProgress }
  | ({ type: "reply"; id: number } & (
      | { ok: true; value: unknown }
      | { ok: false; error: string; historyTarget?: HistoryTarget }
    ))
  | { type: "native"; id: number; command: string; args: { payload: unknown } }
  | { type: "archiveObject"; id: number; name: string; bytes?: Uint8Array }
  | { type: "joinArchive"; id: number; command: "read" | "register"; checkpoint: string }
  | { type: "checkpoint"; id: number; name: string }
  | { type: "rollups"; id: number; after?: string; protocolEpoch?: number }
  | { type: "joinSchema"; id: number }
  | { type: "retentionLive"; id: number }
  | { type: "retentionPins"; id: number }
  | { type: "diagnostic"; event: ReplicaDiagnosticEvent }
  | { type: "committed"; change: ReplicaCommitted };
