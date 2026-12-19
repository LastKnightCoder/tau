import type { ReplicaDiagnosticSummary } from "@tau/database-replication/diagnostics";
import type {
  ReplicaLibraryPairingOperation,
  ReplicaLibraryPairingRequest,
} from "@tau/database-replication/main/library-pairing";
import type {
  MainReplicaControlRequest,
  MainReplicaControlStatus,
} from "@tau/database-replication/main/registration";
import type { ReplicaSyncConfiguration } from "@tau/database-replication/schedule";
import { command } from "@tau/rpc";
import type { LibraryResourceContext } from "@tau/shared/resource-path";
import type { ModelStorageKind } from "./model-storage";

export type LibraryLayout = "legacy" | "directory";

export interface LibraryLocation {
  id: string;
  name: string;
  root: string;
  layout: LibraryLayout;
  locationId: string;
  sourceId?: string;
  historicalRoots: string[];
  modelDirectories: Partial<Record<ModelStorageKind, string>>;
  operationId?: string;
  syncInstallId?: string;
  detached?: boolean;
}

export interface SharedModelPaths {
  systemDriveAccepted?: boolean;
  root: string;
  transcription: string;
  embedding: string;
  pending: Record<"transcription" | "embedding", string[]>;
}

export interface LibraryRegistrySnapshot {
  sharedModels?: SharedModelPaths;
  version: 1;
  revision: number;
  libraries: LibraryLocation[];
}

export interface LibraryCatalogSnapshot extends LibraryRegistrySnapshot {
  defaultParent: string;
}

export interface CreateLibraryRequest {
  id: string;
  name: string;
  parent: string;
  /** 文件已不在的旧库：新库登记成功时从列表移除这条，名称可以沿用。 */
  replaces?: { name: string; locationId: string };
}

export interface CreatedLibrary {
  location: LibraryLocation;
  retainedCandidates: string[];
}

export interface MoveLibraryRequest {
  id: string;
  name: string;
  locationId: string;
  target: string;
  recoveryCacheFiles?: string[];
}
export const libraryMovePhases = [
  "checking",
  "copying",
  "copied",
  "adapting",
  "ready",
  "published",
  "restarting",
  "committed",
  "complete",
] as const;
/** 迁移中正在做的具体工作；total 为 0 表示总量未知。只用于显示，不参与续跑。 */
export interface LibraryMoveActivity {
  kind: "scan" | "copy" | "verify" | "state" | "models" | "runtimes" | "paths" | "finish";
  doneBytes: number;
  totalBytes: number;
}
export interface LibraryMoveState {
  request: MoveLibraryRequest;
  sourceRoot: string;
  status: "queued" | "running" | "failed" | "complete";
  phase: (typeof libraryMovePhases)[number];
  copiedBytes: number;
  totalBytes: number;
  locationChanged: boolean;
  error?: string;
  errorCode?: LibraryStorageErrorCode;
  /** 上次启动执行到一半被中断，本次从记录的步骤继续。 */
  interrupted?: boolean;
  activity?: LibraryMoveActivity;
  retainedSource: string[];
  retainedCandidates: string[];
}
export interface LibraryMoveSnapshot {
  blocking: boolean;
  operations: LibraryMoveState[];
}

export interface LibraryFileContext extends LibraryResourceContext {
  databaseName: string;
  connectionId: string;
}

export type AttachmentCopyAction = "open" | "reveal" | { requestId: string; accept: boolean };
export type AttachmentCopyWarning = "web" | "unknown";
export type AttachmentCopyResult =
  | { path: string }
  | { warning: AttachmentCopyWarning; name: string; requestId: string }
  | "cancelled"
  | "expired"
  | "unsupported"
  | "failed";

export interface LibraryFileScope {
  databaseName?: string;
  connectionId?: string;
  locationId?: string;
}

export type ResourceUpgradeAction = "status" | "start" | "next" | "pause" | "undo";
export type ResourceIssue = "missing" | "changed" | "busy" | "invalid" | "excluded";
export interface ResourceUpgradeStatus {
  mode: "upgrade" | "undo";
  phase: "idle" | "running" | "paused" | "done";
  checked: number;
  changed: number;
  issues: Record<ResourceIssue, number>;
  examples: { table: string; key: string; reason: ResourceIssue }[];
  canUndo: boolean;
  run: string;
}

export type ReplicaRecoveryAction =
  | { kind: "preview" | "pair" }
  | { kind: "repair"; token: string }
  | { kind: "copy"; name: string };
export type ReplicaRecoveryResult =
  | { kind: "preview"; token: string; affected: string[] }
  | { kind: "copy"; location: LibraryLocation }
  | { kind: "pair" | "repair" };

export const libraryStorageCommands = {
  recoverReplica: command<[string, string, ReplicaRecoveryAction], ReplicaRecoveryResult>(
    "library-storage:recover-replica"
  ),
  resourceUpgrade: command<
    [LibraryFileScope, ResourceUpgradeAction, string],
    ResourceUpgradeStatus
  >("library-storage:resource-upgrade"),
  replicaDiagnostics: command<[LibraryFileScope], ReplicaDiagnosticSummary>(
    "library-storage:replica-diagnostics"
  ),
  replicaSchedule: command<[LibraryFileScope], ReplicaSyncConfiguration>(
    "library-storage:replica-schedule"
  ),
  replicaConfigure: command<[ReplicaSyncConfiguration, LibraryFileScope], ReplicaSyncConfiguration>(
    "library-storage:replica-configure"
  ),
  replicaSyncNow: command<[LibraryFileScope, (readonly string[])?], MainReplicaControlStatus>(
    "library-storage:replica-sync-now"
  ),
  replicaStatus: command<[LibraryFileScope], MainReplicaControlStatus>(
    "library-storage:replica-status"
  ),
  replicaControl: command<[MainReplicaControlRequest, LibraryFileScope], MainReplicaControlStatus>(
    "library-storage:replica-control"
  ),
  pairing: command<[], ReplicaLibraryPairingOperation | undefined>("library-storage:pairing"),
  pairingInfo: command<[], string>("library-storage:pairing-info"),
  retainPairing: command<[string, boolean], ReplicaLibraryPairingOperation>(
    "library-storage:retain-pairing"
  ),
  beginPairing: command<[ReplicaLibraryPairingRequest], ReplicaLibraryPairingOperation>(
    "library-storage:begin-pairing"
  ),
  continuePairing: command<
    [string],
    { operation: ReplicaLibraryPairingOperation; location?: LibraryLocation }
  >("library-storage:continue-pairing"),
  finishPairing: command<[string], ReplicaLibraryPairingOperation>(
    "library-storage:finish-pairing"
  ),
  read: command<[], LibraryCatalogSnapshot>("library-storage:read"),
  create: command<[CreateLibraryRequest], CreatedLibrary>("library-storage:create"),
  open: command<[string], LibraryLocation>("library-storage:open"),
  relocate: command<[string, string, string], LibraryLocation>("library-storage:relocate"),
  detach: command<[string, string], void>("library-storage:detach"),
  moves: command<[], LibraryMoveSnapshot>("library-storage:moves"),
  move: command<[MoveLibraryRequest], void>("library-storage:move"),
  context: command<[LibraryFileScope?], LibraryFileContext>("library-storage:context"),
  startResource: command<[LibraryFileScope], string>("library-storage:start-resource"),
  finishResource: command<[string, number | null], string>("library-storage:finish-resource"),
  resolveResource: command<[string, LibraryFileScope?], string>("library-storage:resolve-resource"),
  linkedMedia: command<[string, LibraryFileScope], string>("library-storage:linked-media"),
  previewHtml: command<[string, LibraryFileContext], { url: string; partition: string }>(
    "library-storage:preview-html"
  ),
  releaseHtml: command<[string], void>("library-storage:release-html"),
  openCopy: command<
    [string, string, LibraryFileContext, AttachmentCopyAction],
    AttachmentCopyResult
  >("library-storage:open-copy"),
  remoteCached: command<[string, LibraryFileScope?], string | null>(
    "library-storage:remote-cached"
  ),
  rememberRemote: command<[string, string, LibraryFileScope?], void>(
    "library-storage:remember-remote"
  ),
};

export interface LibraryPaths {
  location: LibraryLocation;
  database: string;
  resources: string;
  remoteResources: string;
  sessions: string;
  index: string;
  localContent: string;
  collaboration: string;
  whiteboard: string;
  memory: string;
}

export interface LibraryDirectoryMarker {
  format: "tau-library";
  version: 1;
  id: string;
  name: string;
  sourceId?: string;
}

export type LibraryStorageErrorCode =
  | "invalid-name"
  | "invalid-path"
  | "install-directory"
  | "invalid-registry"
  | "not-registered"
  | "stale-location"
  | "identity-mismatch"
  | "conflict"
  | "unavailable"
  | "busy"
  | "no-space"
  | "source-changed"
  | "io";

/** 命令错误跨 IPC 只剩文案，错误码以此前缀附在文案开头。 */
export const LIBRARY_STORAGE_ERROR_PREFIX = "LIBRARY_STORAGE";
