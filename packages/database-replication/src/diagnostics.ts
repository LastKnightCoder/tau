import type Database from "better-sqlite3";
import { isNetworkCode, networkFailure, type NetworkFailure } from "@tau/shared/network-failure";
import { Buffer } from "./bytes";
import { bytesHash } from "./objects";
import { replicaHttpFailure } from "./schedule";

export type ReplicaDiagnosticPhase =
  | "apply"
  | "conflict"
  | "lifecycle"
  | "capture"
  | "plan"
  | "commit"
  | "transport"
  | "resource";
export type ReplicaDiagnosticAction =
  | "invalidate"
  | "in-place"
  | "late"
  | "skip"
  | "push"
  | "poll"
  | "cursor"
  | "register"
  | "pair"
  | "pause"
  | "resume"
  | "upgrade"
  | "takeover"
  | "drained"
  | "open"
  | "start"
  | "stop"
  | "state"
  | "transaction"
  | "converted"
  | "prepared"
  | "installed"
  | "unconfirmed"
  | "rollback"
  | "stale"
  | "publication"
  | "checkpoint"
  | "rollup"
  | "prune"
  | "upload"
  | "download"
  | "cursor-reset"
  | "session-reset"
  | "apply"
  | "summary";
export interface ReplicaDiagnosticContext {
  readonly library: string;
  readonly actor: string;
  readonly syncRound: string;
}

const storageStages = [
  "directory",
  "subdirectory",
  "file",
  "handle",
  "write",
  "read",
  "truncate",
  "flush",
  "close",
  "remove",
  "vfs",
  "native",
  "open",
  "bootstrap",
  "receive",
  "reconcile",
  "prepareCaptured",
  "prepareLocal",
  "settleLocal",
  "verifyLocal",
  "upgrade",
] as const;
const steps = [
  "list",
  "index-read",
  "index-receipt",
  "schema-list",
  "schema-check",
  "schema-accept",
  "schema-history",
  "schema-recovery",
  "schema-read",
  "schema-publish",
  "schema-profile-read",
  "schema-profile-publish",
  "schema-profile-accept",
  "peers-list",
  "events-list",
  "checkpoint-list",
  "retry-inputs",
  "retry-scheduled",
  "collection-held",
  "peer-view",
  "local-diff",
  "check-published",
  "checkpoint-publish",
  "checkpoint-anchor",
  "checkpoint-receipt",
  "round-unmeasured",
  "fetch",
  "fetch-repeat",
  "fields",
  "receive",
  "reconcile",
  "publication",
  "checkpoint",
  "upload",
  "worker-open",
  "bootstrap-snapshot",
  "bootstrap-delta",
  "bootstrap-prepare",
  "bootstrap-recurrence",
  "bootstrap-flashcards",
  "bootstrap-pomodoro",
  "bootstrap-calendar",
  "bootstrap-profile",
  "bootstrap-plugins",
  "bootstrap-content",
  "bootstrap-tables",
  "bootstrap-references",
  "bootstrap-collections",
  "bootstrap-checkpoint",
  "bootstrap-store",
  "bootstrap-scan",
  "bootstrap-build",
  "bootstrap-capture",
  "bootstrap-export",
  "bootstrap-verify",
  "bootstrap-close",
  "bootstrap-commit",
  "fact-receipt",
  "receipt-read",
  "receipt-save",
  "fact-audit",
  "fact-pages",
  "fact-mirror",
  "capture-queue",
  "capture-rewind",
  "capture-wait",
  "round-setup",
  "peer-before",
  "peer-after",
  "backlog",
  "resource-sync",
  "confirm-transfer",
  "maintenance",
  "archive-actor",
  "archive-check-round",
  "archive-local",
  "archive-read",
  "archive-stage",
  "archive-enroll",
  "rollup-manifest",
  "rollup-peers",
  "rollup-inventory",
  "rollup-publish",
  "rollup-replay",
  "rollup-history",
  "rollup-proof-read",
  "rollup-proof-save",
  "rollup-snapshot",
  "rollup-verify",
  "rollup-adopt",
  "rollup-prune",
  "session-files",
  "rollup-read",
  "rollup-coverage",
  "collection-control",
  "frame-page",
  "refresh",
  "editor-refresh",
  "replay",
  "intake",
  "before-write",
  "write-verification",
  "admission",
  "install-plan",
  "plan-snapshot",
  "plan-worker",
  "nullable-upgrade",
  "after-write",
  "history-input",
  "history-generation",
  "history-capture",
  "history-cache-open",
  "history-attach",
  "history-begin",
  "history-head",
  "history-state-hash",
  "history-sessions",
  "history-cache-metadata",
  "history-cache-library",
  "history-cache-address",
  "history-cache-created",
  "history-cache-generation",
  "history-cache-hash",
  "history-update-hash",
  "history-drafts",
  "history-prefix",
  "history-updates",
  "history-confirm",
  "history-recover",
  "history-closed-input",
  "history-mobile-input",
  "history-seal",
  "history-retain",
  "history-receipt",
  "history-commit",
  "history-detach",
  "history-entry-pending",
  "history-unsealed",
  "history-receipt-missing",
  "history-receipt-stale",
  "history-resources",
] as const;

const watchStates = ["connected", "reconnecting", "disconnected", "unsupported"] as const;
const triggers = [
  "manual",
  "foreground",
  "poll",
  "push",
  "connected",
  "local",
  "retry",
  "configuration",
  "follow-up",
  "flush",
] as const;
const payloadKinds = ["events", "attachments", "fields", "checkpoint", "rollup", "check"] as const;
export interface ReplicaDiagnosticDetail {
  readonly fetchStage?: NetworkFailure["stage"];
  readonly watchState?: (typeof watchStates)[number];
  readonly trigger?: (typeof triggers)[number];
  readonly payloadKind?: (typeof payloadKinds)[number];
  readonly uploadBytes?: number;
  readonly downloadBytes?: number;
  readonly table?: string;
  readonly tables?: readonly string[];
  readonly rowHash?: string;
  readonly documentHash?: string;
  readonly frames?: number;
  readonly reused?: number;
  readonly reusedBytes?: number;
  readonly pageBytes?: number;
  readonly indexBytes?: number;
  readonly missing?: number;
  readonly sqliteCode?: number;
  readonly conflictType?: number;
  readonly sqliteExtendedCode?: number;
  readonly operation?: "insert" | "update" | "delete";
  readonly foreignKeys?: readonly {
    readonly table: string;
    readonly parent: string;
    readonly fkid: number;
  }[];
  readonly scopeHash?: string;
  readonly commitHash?: string;
  readonly reason?: string;
  readonly state?:
    | "requested"
    | "active"
    | "installed"
    | "published"
    | "complete"
    | "enabled"
    | "paused"
    | "closed";
  readonly atomic?: number;
  readonly batches?: number;
  readonly yjs?: number;
  readonly chat?: number;
  readonly branches?: number;
  readonly fsrs?: number;
  readonly role?: "source" | "candidate";
  readonly codec?: number;
  readonly lww?: number;
  readonly deleteWins?: number;
  readonly count?: number;
  readonly bytes?: number;
  readonly pending?: number;
  readonly failed?: number;
  readonly waiting?: number;
  readonly conflicts?: number;
  readonly applied?: number;
  readonly durationMs?: number;
  readonly businessMs?: number;
  readonly admissionMs?: number;
  readonly publicationMs?: number;
  readonly threadId?: number;
  readonly workerLine?: number;
  readonly workerColumn?: number;
  readonly observedRows?: number;
  readonly decodedRows?: number;
  readonly decodedRowBytes?: number;
  readonly replayRetainedBytes?: number;
  readonly resourceStateReplays?: number;
  readonly sessionCaptureBytes?: number;
  readonly replayReloads?: number;
  readonly replayDeltaUnits?: number;
  readonly replayValidationRows?: number;
  readonly replayValidations?: number;
  readonly decodedEvents?: number;
  readonly reusedEvents?: number;
  readonly reusedPages?: number;
  readonly verifiedLocalBytes?: number;
  readonly restoredPages?: number;
  readonly decodedEventBytes?: number;
  readonly admissionRows?: number;
  readonly admissionReads?: number;
  readonly fullOwnerScans?: number;
  readonly referenceScans?: number;
  readonly referenceRows?: number;
  readonly cancelledBytes?: number;
  readonly dependencyCount?: number;
  readonly scopeCount?: number;
  readonly checkedScopes?: number;
  readonly captureMs?: number;
  readonly normalizeMs?: number;
  readonly encodeMs?: number;
  readonly commitMs?: number;
  readonly setupMs?: number;
  readonly storageStage?: (typeof storageStages)[number];
  readonly oldGenerationMb?: number;
  readonly peakBytes?: number;
  readonly filesCreated?: number;
  readonly filesClosed?: number;
  readonly fileReads?: number;
  readonly fileWrites?: number;
  readonly fileSeals?: number;
  readonly fileFlushes?: number;
  readonly peakHandles?: number;
  readonly inputMs?: number;
  readonly applyMs?: number;
  readonly persistMs?: number;
  readonly projectionMs?: number;
  readonly mirrorMs?: number;
  readonly verifyMs?: number;
  readonly readMs?: number;
  readonly validateMs?: number;
  readonly queueMs?: number;
  readonly retryMs?: number;
  readonly mergeMs?: number;
  readonly packageHash?: string;
  readonly profileHash?: string;
  readonly schemaRevision?: number;
  readonly protocolEpoch?: number;
  readonly dependencyHash?: string;
  readonly step?: (typeof steps)[number];
  readonly eventHash?: string;
  readonly cursorHash?: string;
  readonly revision?: string;
  readonly outcome?:
    | "idle"
    | "waiting"
    | "error"
    | "stopped"
    | "syncing"
    | "applied"
    | "unchanged"
    | "stale";
  readonly mode?: "window" | "append" | "full";
}
export interface ReplicaDiagnosticEvent extends ReplicaDiagnosticDetail {
  readonly version: 1;
  readonly library: string;
  readonly actor: string;
  readonly syncRound: string;
  readonly phase: ReplicaDiagnosticPhase;
  readonly action: ReplicaDiagnosticAction;
  readonly errorCode?: string;
  readonly time: number;
}
const phases: readonly ReplicaDiagnosticPhase[] = [
  "apply",
  "conflict",
  "lifecycle",
  "capture",
  "plan",
  "commit",
  "transport",
  "resource",
];
const actions: readonly ReplicaDiagnosticAction[] = [
  "invalidate",
  "in-place",
  "late",
  "skip",
  "push",
  "poll",
  "cursor",
  "register",
  "pair",
  "pause",
  "resume",
  "upgrade",
  "takeover",
  "drained",
  "open",
  "start",
  "stop",
  "state",
  "transaction",
  "converted",
  "prepared",
  "installed",
  "unconfirmed",
  "rollback",
  "stale",
  "publication",
  "checkpoint",
  "rollup",
  "prune",
  "upload",
  "download",
  "cursor-reset",
  "session-reset",
  "apply",
  "summary",
];
export const replicaDiagnosticId = (value: string) => bytesHash(Buffer.from(value)).slice(0, 16);
export class ReplicaReferenceMissing extends Error {
  readonly code = "REPLICA_REFERENCE_MISSING";
  readonly reference;
  constructor(
    sourceTable: string,
    sourceField: string,
    sourceKey: string,
    targetTable: string,
    targetKey: string
  ) {
    super(`复制外键目标不存在（${sourceTable}.${sourceField} → ${targetTable}），原资料已保留`);
    this.reference = {
      sourceTable,
      sourceField,
      targetTable,
      required: true,
      sourceKeyHash: replicaDiagnosticId(sourceKey),
      targetKeyHash: replicaDiagnosticId(targetKey),
    };
  }
}

const errorCodes = new Set([
  "REPLICA_SESSION_INPUT_CHANGED",
  "REPLICA_REFERENCE_MISSING",
  "RESOURCE_INVALID",
  "RESOURCE_ORIGINAL_UNAVAILABLE",
  "RESOURCE_PENDING",
  "REPLICA_RESOURCES_INVALID",
  "REPLICA_PAIRING_CONFLICT",
  "REPLICA_PAIRING_DAMAGED",
  "REPLICA_REGISTRATION_INCOMPLETE",
  "REPLICA_BOOTSTRAP_INVALID",
  "REPLICA_BOOTSTRAP_NOT_EMPTY",
  "REPLICA_BOOTSTRAP_CAPACITY",
  "REPLICA_BOOTSTRAP_CONFLICT",
  "REPLICA_PREPARATION_SCOPE",
  "REPLICA_LEGACY_SCOPE",
  "REPLICA_LEGACY_ACTIVE",
  "REPLICA_LEGACY_MATERIAL",
  "REPLICA_LEGACY_CONTENT",
  "PLUGIN_STORAGE_READINESS_INVALID",
  "PLUGIN_STORAGE_PREPARATION_REQUIRED",
  "REPLICA_CAPTURE_MIGRATION_REQUIRED",
  "REPLICA_CAPTURE_CONFLICT",
  "REPLICA_UPGRADE_CAPACITY",
  "REPLICA_UPGRADE_FAILED",
  "REPLICA_UPGRADE_INVALID",
  "REPLICA_UPGRADE_PENDING",
  "REPLICA_UPGRADE_REQUIRED",
  "REPLICA_UPGRADE_STALE",
  "REPLICA_TRANSACTION_ABORTED",
  "REPLICA_FAILURE",
  "ERR_WORKER_OUT_OF_MEMORY",
  "REPLICA_FIELD_PENDING",
  "REPLICA_FIELD_CAPACITY",
  "REPLICA_FIELD_WAITING",
  "REPLICA_FIELD_INVALID",
  "REPLICA_LEGACY_FRAME_UNCONFIRMED",
  "REPLICA_CANCELLED",
  "REPLICA_CAPACITY",
  "REPLICA_CLOSED",
  "REPLICA_WORKER_FAILED",
  "REPLICA_OBJECT_HASH_MISMATCH",
  "REPLICA_STORAGE_CLOSED",
  "REPLICA_STORAGE_UNAVAILABLE",
  "REPLICA_STORAGE_FULL",
  "REPLICA_STORAGE_BUSY",
  "REPLICA_STORAGE_INVALID",
  "REPLICA_STORAGE_DAMAGED",
  "REPLICA_STORAGE_IO",
  "REPLICA_STORAGE_TIMEOUT",
  "REPLICA_SNAPSHOT_FAILED",
  "REPLICA_SNAPSHOT_INVALID",
  "REPLICA_SNAPSHOT_NOT_READY",
  "REPLICA_SNAPSHOT_CAPACITY",
  "REPLICA_CHANGESET_FAILED",
  "REPLICA_CHANGESET_INVALID",
  "REPLICA_CHANGESET_DAMAGED",
  "REPLICA_CHANGESET_CAPACITY",
  "REPLICA_CHANGESET_CLOSED",
  "REPLICA_PLAN_STALE",
  "REPLICA_VERIFICATION_PENDING",
  "REPLICA_PLAN_CANCELLED",
  "REPLICA_PLAN_INVALID",
  "REPLICA_PLANNING_SCOPE",
  "REPLICA_PLANNING_REQUIRED",
  "REPLICA_PLANNING_BUSY",
  "REPLICA_PROJECTION_PENDING",
  "REPLICA_NOTICE_PENDING",
  "REPLICA_INPUT_INVALID",
  "REPLICA_INPUT_INCOMPATIBLE",
  "REPLICA_IDENTITY_CHANGED",
  "REPLICA_CAPTURE_PENDING",
  "REPLICA_REGISTRATION_CONFLICT",
  "REPLICA_REGISTRATION_MIGRATION_REQUIRED",
  "REPLICA_PROFILE_UPGRADE_CONFLICT",
  "REPLICA_PROFILE_MATERIAL_MISSING",
  "REPLICA_PROFILE_MATERIAL_DAMAGED",
  "REPLICA_PROFILE_MATERIAL_CAPACITY",
  "REPLICA_PROFILE_MIGRATION_REQUIRED",
  "REPLICA_PROFILE_PATH_INVALID",
  "REPLICA_SCHEMA_DESCRIPTOR_MISSING",
  "REPLICA_SCHEMA_DESCRIPTOR_CAPACITY",
  "REPLICA_SCHEMA_DESCRIPTOR_INVALID",
  "REPLICA_SCHEMA_HISTORY_CAPACITY",
  "REPLICA_ADMISSION_INVALID",
  "REPLICA_ADMISSION_UNAVAILABLE",
  "REPLICA_FIELD_SCOPE_INVALID",
  "REPLICA_SCHEDULE_INVALID",
  "REPLICA_TRANSFER_INVALID",
  "REPLICA_REPLY_INVALID",
  "REPLICA_PROTOCOL_EPOCH_INVALID",
  "REPLICA_PROTOCOL_EPOCH_REQUIRED",
  "REPLICA_DEVICE_RETIRED",
  "REPLICA_DEVICE_CREDENTIAL_UNAVAILABLE",
  "REPLICA_ARCHIVE_DEVICE_UNREGISTERED",
  "REPLICA_ACTOR_REPLACEMENT_INVALID",
  "REPLICA_ACTOR_REPLACEMENT_WAITING",
  "REPLICA_PEER_INVALID",
  "REPLICA_PEER_CAPACITY",
  "REPLICA_PEER_UNAVAILABLE",
  "REPLICA_DELETE_INVALID",
  "REPLICA_CONDITIONAL_WRITE_UNAVAILABLE",
  "REPLICA_DELETE_UNSUPPORTED",
  "REPLICA_DELETE_FORBIDDEN",
  "REPLICA_DELETE_UNCONFIRMED",
  "REPLICA_RESOURCE_GC_INVALID",
  "REPLICA_RESOURCE_GC_CAPACITY",
  "REPLICA_RESOURCE_GC_UNAVAILABLE",
  "REPLICA_RESOURCE_GC_WAITING",
  "REPLICA_ROLLUP_INVALID",
  "REPLICA_ROLLUP_WAITING",
  "REPLICA_ROLLUP_SOURCE_CHANGED",
  "REPLICA_ROLLUP_PROCESS_ERROR",
  "REPLICA_ROLLUP_PROCESS_EXIT",
  "REPLICA_ROLLUP_MEMORY_PRESSURE",
  "REPLICA_ROLLUP_CAPACITY",
  "REPLICA_ROLLUP_DISCOVERY_UNAVAILABLE",
  "REPLICA_ROLLUP_TARGET_NOT_EMPTY",
  "REPLICA_PROTOCOL_EPOCH_MIGRATION_REQUIRED",
  "REPLICA_PROTOCOL_EPOCH_UNSUPPORTED",
  "REPLICA_SCHEMA_REVISION_INVALID",
  "REPLICA_PROFILE_CHANGED",
  "REPLICA_SCHEMA_HISTORY_MISSING",
  "REPLICA_SCHEMA_MATERIAL_CONFLICT",
  "REPLICA_PROVIDER_CHANGED",
  "REPLICA_DATA_SCOPE_CONFLICT",
  "REPLICA_DATA_SCOPE_INVALID",
  "REPLICA_DATA_SCOPE_MIGRATION_REQUIRED",
  "REPLICA_SCHEMA_HISTORY_INVALID",
  "REPLICA_INSTALL_INVALID",
  "REPLICA_INSTALL_FAILED",
  "REPLICA_INSTALL_CAPACITY",
  "REPLICA_QUERY_CAPACITY",
  "REPLICA_QUERY_INVALID",
  "CONTENT_HISTORY_CONFLICT",
  "CONTENT_BASELINE_CHANGED",
  "CONTENT_SESSION_CHANGED",
  "CONTENT_HISTORY_CAPACITY",
  "CONTENT_HISTORY_INVALID",
  "CONTENT_HISTORY_PENDING",
  "CONTENT_PREPARATION_FAILED",
  "HISTORY_REPLAY_INVALID",
  "HISTORY_IDENTITY_MISMATCH",
  "HISTORY_WORKER_FAILED",
  "CONTENT_HISTORY_MIGRATION_REQUIRED",
  "CONTENT_SOURCE_CONFLICT",
  "CONTENT_STATE_CONFLICT",
  "COLLAB_CACHE_CORRUPT",
  "HISTORY_PAYLOAD_INVALID",
  "HISTORY_DEPENDENCY_MISSING",
  "DATABASE_REPLACED",
  "DATABASE_CONNECTION_CHANGED",
  "SQLITE_BUSY",
  "SQLITE_ERROR",
  "SQLITE_NOMEM",
  "SQLITE_TOOBIG",
  "SQLITE_LOCKED",
  "SQLITE_FULL",
  "SQLITE_CORRUPT",
  "SQLITE_NOTADB",
  "SQLITE_IOERR",
  "REPLICA_PAGES_IO",
  "REPLICA_CONTENT_PENDING_STRUCTS",
  "REPLICA_CONTENT_PENDING_DELETE",
  "REPLICA_CONTENT_IDENTITY_MISMATCH",
  "REPLICA_CONTENT_LEGACY_PROOF_MISSING",
  "REPLICA_CONTENT_HISTORY_HASH_MISMATCH",
  "REPLICA_PAGES_INVALID",
  "REPLICA_PAGES_STALE",
  "SQLITE_READONLY",
  "SQLITE_CONSTRAINT",
  "SQLITE_CONSTRAINT_FOREIGNKEY",
  "SQLITE_CONSTRAINT_UNIQUE",
  "SQLITE_CONSTRAINT_CHECK",
  "SQLITE_CONSTRAINT_TRIGGER",
  "SQLITE_ABORT",
  "SQLITE_INTERRUPT",
  "EACCES",
  "ENOENT",
  "ENOSPC",
  "EPERM",
  "EROFS",
  "EIO",
]);
const safeCode = (value: string) =>
  errorCodes.has(value) ||
  /^REPLICA_HTTP_[1-5][0-9]{2}$/.test(value) ||
  (!value.startsWith("FETCH_") && isNetworkCode(value.replace(/^REPLICA_(?=FETCH_)/, "")));
export function replicaDiagnosticError(error: unknown): string {
  if (error instanceof Error) {
    const code = /^([A-Z0-9_]+)(?=:|$)/.exec(error.message)?.[1];
    if (code && safeCode(code)) return code;
    if (error.name === "AbortError") return "REPLICA_CANCELLED";
    const http = replicaHttpFailure(error);
    if (http) return `REPLICA_HTTP_${http.status}`;
    const system = Reflect.get(error, "code");
    if (typeof system === "string" && safeCode(system)) return system;
  }
  return "REPLICA_FAILURE";
}

// 只在记录事件时追溯底层错误，避免改变回放阻塞与重试条件。
function eventFailure(error: unknown) {
  if (error === undefined) return {};
  const network = networkFailure(error);
  const stage = network?.stage ? { fetchStage: network.stage } : {};
  try {
    for (let depth = 0; depth < 5; depth++) {
      if (typeof error === "string") error = new Error(error);
      if (!(error instanceof Error)) break;
      const code = replicaDiagnosticError(error);
      if (code !== "REPLICA_FAILURE") return { errorCode: code, ...stage };
      error = error.cause;
    }
  } catch {
    // 外部错误对象的属性读取也可能失败。
  }
  const code = network?.code ?? "REPLICA_FAILURE";
  if (code === "FETCH_CANCELLED") return { errorCode: "REPLICA_CANCELLED", ...stage };
  return {
    errorCode: code.startsWith("HTTP_") || code.startsWith("FETCH_") ? `REPLICA_${code}` : code,
    ...stage,
  };
}

// 不包装插件异常，保留会话重绑、取消和服务端退避的原始判断依据。
const providerOperations = new WeakMap<Error, string>();
export function recordReplicaProviderFailure(error: unknown, operation: string) {
  if (error instanceof Error) providerOperations.set(error, operation);
}
export function historyReplayBlocked(code: string) {
  return (
    code === "REPLICA_CONTENT_HISTORY_HASH_MISMATCH" ||
    code === "REPLICA_CONTENT_LEGACY_PROOF_MISSING"
  );
}

const reasons = new Set([
  "frame-index-verified",
  "frame-index-missing",
  "frame-index-invalid",
  "frame-index-unavailable",
  "frame-index-skipped",
  "fileExists",
  "downloadFile",
  "listFiles",
  "createFileIfAbsent",
  "listChanges",
  "deleteObjects",
  "proveObject",
  "proveObjects",
  "archive",
  "history-proof",
  "replay-unchanged",
  "storage-snapshot",
  "storage-fork",
  "storage-join-delta",
  "storage-import",
  "storage-wait",
  "capture-count-limited",
  "storage-task",
  "storage-database-damaged",
  "storage-seal",
  "storage-timeout",
  "storage-commit",
  "storage-unavailable",
  "storage-invalid",
  "storage-closed",
  "storage-opfs",
  "storage-native",
  "storage-security",
  "storage-unsupported",
  "storage-missing",
  "storage-denied",
  "storage-cancelled",
  "storage-quota",
  "storage-locked",
  "storage-full",
  "storage-damaged",
  "storage-generation",
  "storage-io",
  "native-io",
  "storage-cleanup",
  "memory-proof",
  "receipt-absent",
  "receipt-damaged",
  "receipt-tail-missing",
  "receipt-tail-mismatch",
  "receipt-image-changed",
  "receipt-checkpoint",
  "receipt-prefix",
  "receipt-resumed",
  "replay-resumed",
  "receipt-hit",
  "receipt-facts",
  "receipt-miss",
  "receipt-rejected",
  "receipt-unavailable",
  "receipt-saved",
  "receipt-skipped",
  "receipt-busy",
  "receipt-stale",
  "receipt-error",
  "receipt-unchanged",
  "receipt-no-scope",
  "receipt-context-changed",
  "receipt-transaction",
  "receipt-unreconciled",
  "receipt-projections-pending",
  "receipt-temporary-schema",
  "receipt-small-database",
  "receipt-keep-database",
  "publication-replay",
  "facts-unverified",
  "planner-queue-budget",
  "planner-reset",
  "missing-mirror",
  "schema-changed",
  "external-commit",
  "connection-changes",
  "event-window",
  "forced-replay",
  "waiting-dependency",
  "incomplete-ledger",
  "equivocation",
  "outside-window",
  "dependency-clock",
  "late-budget",
  "actor-clock",
  "late-group",
  "late-policy",
  "late-proof",
  "late-proof-limit",
  "late-proof-group",
  "late-proof-origin",
  "late-proof-order",
  "late-proof-missing",
  "index-initial",
  "index-binding",
  "index-expired",
  "index-deleted",
  "index-archived",
  "index-schema",
  "index-incremental",
  "short-calls",
  "profile-missing",
  "event-protocol",
  "publication-protocol",
  "input-scope",
  "invalid-input",
  "input-hash-mismatch",
  "unsupported-input",
  "profile-archive",
  "profile-history",
  "profile-published",
  "history-rejected",
  "profile-unavailable",
  "input-replay",
  "constraint",
  "declared-unique-constraint",
  "declared-hierarchy-constraint",
  "SQLITE_CONSTRAINT_UNIQUE",
  "SQLITE_CONSTRAINT_FOREIGNKEY",
  "SQLITE_CONSTRAINT_CHECK",
  "SQLITE_CONSTRAINT_TRIGGER",
  "invalid-reference-or-value",
  "identity-collision",
  "append-only-collision",
  "append-only-mutation",
  "unknown-row",
  "restore-required",
  "unobserved-delete",
  "incomplete-row",
  "key-mutated",
  "invalid-slot-key",
  "unsupported-codec",
  "invalid-codec",
  "publication-dependency",
  "publication-disputed",
  "dependency",
  "scope",
  "document",
  "history",
  "resource",
  "missing-resource",
  "closed",
  "connection",
  "generation",
  "read-original-profile",
  "confirm-original-capture",
  "prepare-upgrade-file",
  "reference-layout",
  "logical-storage-and-profile",
  "complete-storage",
  "row-storage-summary",
  "export-upgrade-changes",
  "commit-upgrade-changes",
]);
export function replicaDiagnosticReason(value: unknown): string {
  if (typeof value !== "string") return "constraint";
  const head = value.split(":", 1)[0];
  return reasons.has(head) ? head : "constraint";
}
const cloneEvent = (event: ReplicaDiagnosticEvent): ReplicaDiagnosticEvent => ({
  ...event,
  ...(event.foreignKeys ? { foreignKeys: event.foreignKeys.map(key => ({ ...key })) } : {}),
  ...(event.tables ? { tables: [...event.tables] } : {}),
});
export function readReplicaDiagnosticEvent(value: unknown): ReplicaDiagnosticEvent | undefined {
  if (!value || typeof value !== "object") return;
  const event = value as ReplicaDiagnosticEvent;
  if (
    event.version !== 1 ||
    typeof event.library !== "string" ||
    typeof event.actor !== "string" ||
    typeof event.syncRound !== "string" ||
    !/^[a-f0-9]{16}$/.test(event.library) ||
    !/^[a-f0-9]{16}$/.test(event.actor) ||
    !/^[a-z0-9-]{1,64}$/.test(event.syncRound) ||
    !phases.includes(event.phase) ||
    !actions.includes(event.action) ||
    !Number.isSafeInteger(event.time) ||
    event.time < 0
  )
    return;
  return {
    ...detail(event),
    version: 1,
    library: event.library,
    actor: event.actor,
    syncRound: event.syncRound,
    phase: event.phase,
    action: event.action,
    time: event.time,
    ...(typeof event.errorCode === "string" && safeCode(event.errorCode)
      ? { errorCode: event.errorCode }
      : {}),
  };
}
export function recordReplicaDiagnostic(
  context: unknown,
  phase: ReplicaDiagnosticPhase,
  action: ReplicaDiagnosticAction,
  input: ReplicaDiagnosticDetail = {},
  error?: unknown
): void {
  if (!context || typeof context !== "object") return;
  const { library, actor, syncRound } = context as ReplicaDiagnosticContext;
  if (
    typeof library !== "string" ||
    typeof actor !== "string" ||
    typeof syncRound !== "string" ||
    !/^[a-f0-9]{16}$/.test(library) ||
    !/^[a-f0-9]{16}$/.test(actor) ||
    !/^[a-z0-9-]{1,64}$/.test(syncRound) ||
    !phases.includes(phase) ||
    !actions.includes(action)
  )
    return;
  const event = {
    ...detail(input),
    version: 1,
    library,
    actor,
    syncRound,
    phase,
    action,
    ...eventFailure(error),
    time: Date.now(),
  };
  try {
    console.info(`[replica:${phase}]`, JSON.stringify(event));
  } catch {
    /* 诊断不能阻断用户操作。 */
  }
}
const viewContexts = new Map<string, ReplicaDiagnosticContext>();
export function rememberReplicaDiagnosticContext(key: string, value: unknown): void {
  if (!key || !value || typeof value !== "object") return;
  const context = value as ReplicaDiagnosticContext;
  if (
    typeof context.library !== "string" ||
    typeof context.actor !== "string" ||
    typeof context.syncRound !== "string" ||
    !/^[a-f0-9]{16}$/.test(context.library) ||
    !/^[a-f0-9]{16}$/.test(context.actor) ||
    !/^[a-z0-9-]{1,64}$/.test(context.syncRound)
  )
    return;
  viewContexts.delete(key);
  viewContexts.set(key, {
    library: context.library,
    actor: context.actor,
    syncRound: context.syncRound,
  });
  if (viewContexts.size > 64) {
    const oldest = viewContexts.keys().next().value;
    if (oldest !== undefined) viewContexts.delete(oldest);
  }
}
export function replicaDiagnosticContext(key: string): ReplicaDiagnosticContext | undefined {
  return viewContexts.get(key);
}
// 同一物理连接上的同步阶段取差值。只记录数量与字节，不保存地址、字段和输入内容。
const emptyWork = {
  decodedRows: 0,
  decodedRowBytes: 0,
  replayRetainedBytes: 0,
  resourceStateReplays: 0,
  sessionCaptureBytes: 0,
  replayReloads: 0,
  replayDeltaUnits: 0,
  replayValidationRows: 0,
  replayValidations: 0,
  decodedEvents: 0,
  decodedEventBytes: 0,
  admissionRows: 0,
  admissionReads: 0,
  fullOwnerScans: 0,
  referenceScans: 0,
  referenceRows: 0,
};
const workByDatabase = new WeakMap<object, typeof emptyWork>();
export function replicaWork(db: object) {
  let work = workByDatabase.get(db);
  if (!work) {
    work = { ...emptyWork };
    workByDatabase.set(db, work);
  }
  return work;
}
export function measureReplicaWork(db: object) {
  const work = replicaWork(db);
  const start = { ...work };
  return () => {
    const delta = { ...work };
    for (const key of Object.keys(start) as (keyof typeof start)[]) delta[key] -= start[key];
    return delta;
  };
}
const databaseTraces = new WeakMap<
  object,
  { trace: ReplicaDiagnostics; role: "source" | "candidate" }
>();
export function bindReplicaDiagnostics(
  database: object,
  trace: ReplicaDiagnostics,
  role: "source" | "candidate" = "source"
): void {
  databaseTraces.set(database, { trace, role });
}
export function diagnoseReplicaDatabase(
  database: object,
  phase: ReplicaDiagnosticPhase,
  action: ReplicaDiagnosticAction,
  input: ReplicaDiagnosticDetail = {},
  error?: unknown
): void {
  const binding = databaseTraces.get(database);
  binding?.trace.emit(phase, action, { ...input, role: binding.role }, error);
}
function detail(input: ReplicaDiagnosticDetail): ReplicaDiagnosticDetail {
  if (!input || typeof input !== "object") return {};
  const result: Record<
    string,
    number | string | readonly string[] | NonNullable<ReplicaDiagnosticDetail["foreignKeys"]>
  > = {};
  if (input.fetchStage === "headers" || input.fetchStage === "body")
    result.fetchStage = input.fetchStage;
  for (const key of [
    "schemaRevision",
    "protocolEpoch",
    "uploadBytes",
    "downloadBytes",
    "atomic",
    "batches",
    "yjs",
    "chat",
    "branches",
    "fsrs",
    "codec",
    "lww",
    "deleteWins",
    "count",
    "bytes",
    "pending",
    "failed",
    "waiting",
    "conflicts",
    "conflictType",
    "frames",
    "reused",
    "reusedBytes",
    "pageBytes",
    "indexBytes",
    "missing",
    "applied",
    "durationMs",
    "businessMs",
    "admissionMs",
    "publicationMs",
    "threadId",
    "workerLine",
    "workerColumn",
    "observedRows",
    "decodedRows",
    "decodedRowBytes",
    "replayRetainedBytes",
    "resourceStateReplays",
    "sessionCaptureBytes",
    "replayReloads",
    "replayDeltaUnits",
    "replayValidationRows",
    "replayValidations",
    "decodedEvents",
    "reusedEvents",
    "reusedPages",
    "verifiedLocalBytes",
    "restoredPages",
    "decodedEventBytes",
    "admissionRows",
    "admissionReads",
    "fullOwnerScans",
    "referenceScans",
    "referenceRows",
    "cancelledBytes",
    "dependencyCount",
    "scopeCount",
    "checkedScopes",
    "captureMs",
    "normalizeMs",
    "encodeMs",
    "commitMs",
    "setupMs",
    "oldGenerationMb",
    "peakBytes",
    "filesCreated",
    "filesClosed",
    "fileReads",
    "fileWrites",
    "fileSeals",
    "fileFlushes",
    "peakHandles",
    "inputMs",
    "applyMs",
    "persistMs",
    "projectionMs",
    "mirrorMs",
    "verifyMs",
    "readMs",
    "validateMs",
    "queueMs",
    "retryMs",
    "mergeMs",
  ] as const) {
    const value = input[key];
    if (
      typeof value === "number" &&
      Number.isFinite(value) &&
      value >= 0 &&
      value <= Number.MAX_SAFE_INTEGER
    )
      result[key] = Math.round(value * 100) / 100;
  }
  if (
    typeof input.sqliteCode === "number" &&
    Number.isSafeInteger(input.sqliteCode) &&
    input.sqliteCode > 0 &&
    input.sqliteCode <= 0x7fffffff
  )
    result.sqliteCode = input.sqliteCode;
  if (input.watchState && watchStates.includes(input.watchState))
    result.watchState = input.watchState;
  if (input.storageStage && storageStages.includes(input.storageStage))
    result.storageStage = input.storageStage;
  if (input.trigger && triggers.includes(input.trigger)) result.trigger = input.trigger;
  if (input.payloadKind && payloadKinds.includes(input.payloadKind))
    result.payloadKind = input.payloadKind;
  if (input.step && steps.includes(input.step)) result.step = input.step;
  for (const key of [
    "eventHash",
    "cursorHash",
    "rowHash",
    "documentHash",
    "scopeHash",
    "commitHash",
    "packageHash",
    "profileHash",
    "dependencyHash",
  ] as const) {
    const value = input[key];
    if (typeof value === "string" && /^[a-f0-9]{16,64}$/.test(value))
      result[key] = value.slice(0, 16);
  }
  const tableName = (value: unknown): value is string =>
    typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(value);
  if (input.operation === "insert" || input.operation === "update" || input.operation === "delete")
    result.operation = input.operation;
  if (
    typeof input.sqliteExtendedCode === "number" &&
    Number.isSafeInteger(input.sqliteExtendedCode) &&
    input.sqliteExtendedCode > 255 &&
    input.sqliteExtendedCode <= 0x7fffffff
  )
    result.sqliteExtendedCode = input.sqliteExtendedCode;
  if (Array.isArray(input.foreignKeys)) {
    const keys = input.foreignKeys.slice(0, 4).flatMap(key => {
      if (
        !key ||
        !tableName(key.table) ||
        !tableName(key.parent) ||
        !Number.isSafeInteger(key.fkid) ||
        key.fkid < 0
      )
        return [];
      return [{ table: key.table, parent: key.parent, fkid: key.fkid }];
    });
    if (keys.length) result.foreignKeys = keys;
  }
  if (tableName(input.table)) result.table = input.table;
  if (Array.isArray(input.tables))
    result.tables = Object.freeze([...new Set(input.tables.filter(tableName))].slice(0, 16));
  if (
    input.state &&
    [
      "requested",
      "active",
      "installed",
      "published",
      "complete",
      "enabled",
      "paused",
      "closed",
    ].includes(input.state)
  )
    result.state = input.state;
  if (input.reason && reasons.has(input.reason)) result.reason = input.reason;
  if (input.role === "source" || input.role === "candidate") result.role = input.role;
  if (typeof input.revision === "string" && /^(0|[1-9][0-9]{0,19})$/.test(input.revision))
    result.revision = input.revision;
  if (
    input.outcome &&
    ["idle", "waiting", "error", "stopped", "syncing", "applied", "unchanged", "stale"].includes(
      input.outcome
    )
  )
    result.outcome = input.outcome;
  if (input.mode && ["window", "append", "full"].includes(input.mode)) result.mode = input.mode;
  return result;
}

export function latestReplicaFailure(events: readonly ReplicaDiagnosticEvent[]) {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.action === "unconfirmed" && event.trigger && event.errorCode) return event;
    if (
      event.phase === "lifecycle" &&
      event.action === "state" &&
      event.outcome &&
      event.outcome !== "error"
    )
      return;
  }
}

export function replicaFailureRollback(
  events: readonly ReplicaDiagnosticEvent[],
  failure: ReplicaDiagnosticEvent | undefined
) {
  if (!failure) return;
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (
      event.syncRound === failure.syncRound &&
      event.phase === "commit" &&
      event.action === "rollback" &&
      event.sqliteCode !== undefined
    )
      return event;
  }
}

export function isReplicaRecovery(event: ReplicaDiagnosticEvent) {
  return event.step === "schema-recovery" || event.reason === "history-proof";
}

export function latestBootstrapFailure(events: readonly ReplicaDiagnosticEvent[]) {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.step?.startsWith("bootstrap-")) return event.errorCode ? event : undefined;
    if (
      event.reason === "storage-import" ||
      event.action === "resume" ||
      event.action === "register"
    )
      return;
  }
}

// 持续重试的相同错误只落一次日志，轮转和移动端合并原生事件时都要保留现场。
export function recentReplicaDiagnostics(events: ReplicaDiagnosticEvent[], limit: number) {
  if (events.length <= limit) return events;
  if (limit <= 0) return [];
  const failure = latestReplicaFailure(events);
  const rollback = replicaFailureRollback(events, failure);
  const bootstrap = latestBootstrapFailure(events);
  const recovery = events.filter(isReplicaRecovery).slice(-8);
  let excess = events.length - limit;
  return events
    .filter(event => {
      if (
        !excess ||
        event === failure ||
        event === rollback ||
        event === bootstrap ||
        recovery.includes(event)
      )
        return true;
      excess--;
      return false;
    })
    .slice(-limit);
}

/** 只接受封闭字段；日志失败不能改变业务事务，轮询重复状态不落盘。 */
export class ReplicaDiagnostics {
  readonly library: string;
  #actor: string;
  get actor(): string {
    return this.#actor;
  }
  #round = "local";
  #events: ReplicaDiagnosticEvent[] = [];
  #states = new Map<string, { value: string; time: number }>();
  #suppressed = 0;
  constructor(
    configuration: { source: string; epoch: string; actor: string },
    private readonly sink: (event: ReplicaDiagnosticEvent) => void = event =>
      console.info(`[replica:${event.phase}]`, JSON.stringify(event)),
    private readonly now = () => Date.now()
  ) {
    this.library = replicaDiagnosticId(JSON.stringify([configuration.source, configuration.epoch]));
    this.#actor = replicaDiagnosticId(configuration.actor);
  }
  setActor(actor: string): void {
    this.#actor = replicaDiagnosticId(actor);
    this.#states.clear();
  }
  context(): ReplicaDiagnosticContext {
    return { library: this.library, actor: this.actor, syncRound: this.#round };
  }
  setRound(round: string): void {
    if (/^[a-z0-9-]{1,64}$/.test(round)) this.#round = round;
  }
  emit(
    phase: ReplicaDiagnosticPhase,
    action: ReplicaDiagnosticAction,
    input: ReplicaDiagnosticDetail = {},
    error?: unknown
  ): void {
    if (!phases.includes(phase) || !actions.includes(action)) return;
    const event: ReplicaDiagnosticEvent = {
      ...detail(input),
      version: 1,
      library: this.library,
      actor: this.actor,
      syncRound: this.#round,
      phase,
      action,
      ...eventFailure(error),
      time: this.now(),
    };
    this.#events.push(event);
    this.#events = recentReplicaDiagnostics(this.#events, 128);
    try {
      this.sink(cloneEvent(event));
    } catch {
      /* 诊断不能阻断原队列或事务。 */
    }
  }
  changed(
    phase: ReplicaDiagnosticPhase,
    action: ReplicaDiagnosticAction,
    input: ReplicaDiagnosticDetail = {},
    error?: unknown
  ): void {
    if (phase === "lifecycle" && action === "state" && input.outcome !== "error")
      this.#states.delete("round-failure");
    if (!input.reason && error instanceof Error && providerOperations.has(error))
      input = { ...input, reason: providerOperations.get(error) };
    const stable = {
      ...detail(input),
      durationMs: undefined,
      businessMs: undefined,
      admissionMs: undefined,
      publicationMs: undefined,
      captureMs: undefined,
      normalizeMs: undefined,
      encodeMs: undefined,
      commitMs: undefined,
      setupMs: undefined,
      inputMs: undefined,
      applyMs: undefined,
      persistMs: undefined,
      projectionMs: undefined,
      mirrorMs: undefined,
      verifyMs: undefined,
      readMs: undefined,
      validateMs: undefined,
      queueMs: undefined,
      mergeMs: undefined,
    };
    const roundFailure = action === "unconfirmed" && stable.trigger;
    const key = roundFailure
      ? "round-failure"
      : JSON.stringify([
          phase,
          action,
          stable.role,
          stable.step,
          stable.packageHash,
          stable.profileHash,
          stable.table,
          stable.scopeHash,
          stable.rowHash,
          stable.documentHash,
          stable.eventHash,
        ]);
    const value = JSON.stringify([phase, stable, eventFailure(error)]);
    const previous = this.#states.get(key);
    const now = this.now();
    // 连续慢回放可能长时间没有状态变化，保留低频耗时样本。
    const sample =
      phase === "plan" &&
      (action === "prepared" || action === "summary") &&
      (input.durationMs ?? 0) >= 500;
    if (previous?.value === value && !(sample && now - previous.time >= 15000)) {
      this.#suppressed++;
      return;
    }
    this.#states.set(key, { value, time: now });
    if (this.#states.size > 256) {
      const oldest = this.#states.keys().next().value;
      if (oldest !== undefined) this.#states.delete(oldest);
    }
    this.emit(phase, action, input, error);
  }
  forward(input: ReplicaDiagnosticEvent): void {
    if (!input || input.library !== this.library || input.actor !== this.actor) return;
    const before = this.#round;
    this.setRound(input.syncRound);
    const error =
      typeof input.errorCode === "string" && safeCode(input.errorCode)
        ? new Error(input.errorCode)
        : undefined;
    this.emit(input.phase, input.action, input, error);
    this.#round = before;
  }
  snapshot() {
    return {
      version: 1 as const,
      library: this.library,
      actor: this.actor,
      suppressed: this.#suppressed,
      recent: this.#events.map(cloneEvent),
    };
  }
  run<T>(
    phase: ReplicaDiagnosticPhase,
    action: ReplicaDiagnosticAction,
    body: () => T,
    input: ReplicaDiagnosticDetail = {}
  ): T {
    const start = this.now();
    try {
      const value = body();
      if (this.now() - start >= 500)
        this.emit(phase, action, { ...input, durationMs: this.now() - start });
      return value;
    } catch (error) {
      this.changed(phase, "rollback", input, error);
      throw error;
    }
  }
}

export interface ReplicaDiagnosticState {
  readonly sampledAt?: number;
  readonly omitted?: "query-capacity";
  readonly registered: boolean;
  readonly revision?: string;
  readonly sequence?: string;
  readonly lamport?: string;
  readonly queues: Readonly<Record<string, string>>;
  readonly watermarks: readonly { actor: string; sequence: string }[];
  readonly watermarksTruncated: boolean;
}
/** 只读聚合，不解码事件、正文、路径、资源清单或冲突载荷。 */
export function replicaDiagnosticStateSql(tables: ReadonlySet<string>): string {
  const counts: [string, string][] = [];
  for (const table of [
    "replica_outbox",
    "replica_inbox",
    "replica_capture_batches",
    "replica_capture_parts",
    "replica_publications",
    "replica_publication_pending",
    "replica_publication_disputes",
  ])
    if (tables.has(table)) counts.push([table, `SELECT CAST(count(*) AS TEXT) FROM ${table}`]);
  for (const status of ["received", "incompatible", "invalid"])
    if (tables.has("replica_inbox"))
      counts.push([
        `inbox_${status}`,
        `SELECT CAST(count(*) AS TEXT) FROM replica_inbox WHERE status='${status}'`,
      ]);
  for (const status of ["waiting", "conflict"])
    if (tables.has("replica_applications"))
      counts.push([
        `applications_${status}`,
        `SELECT CAST(count(*) AS TEXT) FROM replica_applications WHERE status='${status}'`,
      ]);
  if (tables.has("resource_blobs") && tables.has("resource_local_files")) {
    counts.push(["resources", "SELECT CAST(count(*) AS TEXT) FROM resource_blobs"]);
    counts.push([
      "resources_without_local_file",
      "SELECT CAST(count(*) AS TEXT) FROM resource_blobs b WHERE NOT EXISTS(SELECT 1 FROM resource_local_files f WHERE f.blob_id=b.id)",
    ]);
  }
  const selects = counts.map(([name, sql]) => `SELECT 'queue' kind,'${name}' name,(${sql}) value`);
  if (tables.has("replica_state"))
    for (const [name, column] of [
      ["revision", "revision"],
      ["sequence", "next_sequence"],
      ["lamport", "lamport"],
    ])
      selects.push(
        `SELECT 'state' kind,'${name}' name,CAST(${column} AS TEXT) value FROM replica_state WHERE id='main'`
      );
  if (tables.has("replica_events"))
    selects.push(
      `SELECT 'watermark' kind, actor name, CAST((SELECT max(sequence) FROM replica_events e WHERE e.actor=a.actor) AS TEXT) value
       FROM (WITH RECURSIVE actors(actor) AS (
         SELECT min(actor) FROM replica_events
         UNION ALL SELECT (SELECT min(e.actor) FROM replica_events e WHERE e.actor>a.actor)
           FROM actors a WHERE a.actor IS NOT NULL LIMIT 129
       ) SELECT actor FROM actors WHERE actor IS NOT NULL ORDER BY actor) a`
    );
  return selects.length ? selects.join(" UNION ALL ") : "SELECT '' kind,'' name,'' value WHERE 0";
}
export const replicaDiagnosticCatalogSql = "SELECT name FROM sqlite_schema WHERE type='table'";
export function decodeReplicaDiagnosticState(value: unknown): ReplicaDiagnosticState {
  if (!Array.isArray(value) || value.length > 160)
    throw new Error("REPLICA_DIAGNOSTICS_INVALID: 只读摘要无效");
  const counter = (value: unknown): string => {
    if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value))
      throw new Error("REPLICA_DIAGNOSTICS_INVALID: 水位或计数无效");
    return value;
  };
  const queues: Record<string, string> = {};
  const state: Record<string, string> = {};
  const watermarks: { actor: string; sequence: string }[] = [];
  const allowed = new Set([
    "replica_outbox",
    "replica_inbox",
    "replica_capture_batches",
    "replica_capture_parts",
    "replica_publications",
    "replica_publication_pending",
    "replica_publication_disputes",
    "inbox_received",
    "inbox_incompatible",
    "inbox_invalid",
    "applications_waiting",
    "applications_conflict",
    "resources",
    "resources_without_local_file",
  ]);
  for (const row of value) {
    if (!row || typeof row !== "object" || typeof row.name !== "string")
      throw new Error("REPLICA_DIAGNOSTICS_INVALID");
    if (row.kind === "queue" && allowed.has(row.name)) queues[row.name] = counter(row.value);
    else if (row.kind === "state" && ["revision", "sequence", "lamport"].includes(row.name))
      state[row.name] = counter(row.value);
    else if (row.kind === "watermark")
      watermarks.push({ actor: replicaDiagnosticId(row.name), sequence: counter(row.value) });
    else throw new Error("REPLICA_DIAGNOSTICS_INVALID");
  }
  return {
    registered: state.revision !== undefined,
    ...(state.revision === undefined
      ? {}
      : {
          revision: state.revision,
          sequence: counter(state.sequence),
          lamport: counter(state.lamport),
        }),
    queues,
    watermarks: watermarks.slice(0, 128),
    watermarksTruncated: watermarks.length > 128,
  };
}
export function readReplicaDiagnosticState(db: Database.Database): ReplicaDiagnosticState {
  const tables = new Set(
    (db.prepare(replicaDiagnosticCatalogSql).all() as { name: string }[]).map(row => row.name)
  );
  return decodeReplicaDiagnosticState(db.prepare(replicaDiagnosticStateSql(tables)).all());
}

/** 原生查询达到预算时仍保留当次修订，不能把缺失的队列或水位报告为零。 */
export async function sampleReplicaDiagnosticState(
  query: (sql: string) => Promise<readonly Record<string, unknown>[]>
): Promise<ReplicaDiagnosticState> {
  const tables = new Set((await query(replicaDiagnosticCatalogSql)).map(row => String(row.name)));
  const sampledAt = Date.now();
  try {
    return {
      ...decodeReplicaDiagnosticState(await query(replicaDiagnosticStateSql(tables))),
      sampledAt,
    };
  } catch (error) {
    if (!String(error).includes("REPLICA_QUERY_CAPACITY")) throw error;
    const minimal = new Set(tables.has("replica_state") ? ["replica_state"] : []);
    return {
      ...decodeReplicaDiagnosticState(await query(replicaDiagnosticStateSql(minimal))),
      sampledAt: Date.now(),
      omitted: "query-capacity",
    };
  }
}

export interface ReplicaDiagnosticSummary {
  readonly upgrade?: {
    readonly stage: "checking" | "copying" | "verifying" | "preparing" | "installing";
    readonly elapsedMs: number;
    readonly task?:
      | "batches"
      | "rewind"
      | "copy"
      | "records"
      | "read"
      | "replay"
      | "index"
      | "export"
      | "save";
    readonly completed?: number;
    readonly total?: number;
  };
  readonly version: 1;
  readonly library?: string;
  readonly actor?: string;
  readonly suppressed: number;
  readonly recent: readonly ReplicaDiagnosticEvent[];
  readonly state: ReplicaDiagnosticState;
}
