import * as Y from "yjs";
import { base64ToBytes, readDocumentIdentity, validateNodeDocument } from "@tau/collaboration";
import { assertLocalCacheScope, localCacheScope, type LocalCacheScope } from "./local-cache-scope";
import {
  prepareHistoryResources,
  type HistoryCalculator,
  type HistoryResourceMetrics,
  type HistoryResourceCandidate,
  type ScopedHistoryResourceCommit,
  type HistoryResourceScope,
} from "./content-history-resources";

interface CachePrefix {
  revision: string;
  state: string;
  updates: string[];
  metadata: LocalCacheScope;
}

export interface ContentCacheReceipt {
  cacheId: string;
  cacheRevision: string;
}

export interface HistoryPreparationHead {
  contentId: number;
  createTime: number;
  documentId?: string | null;
  librarySourceId?: string | null;
  revision?: string | null;
  stateHash?: string | null;
}
export interface SavedHistoryHead extends HistoryPreparationHead {
  documentId: string;
  librarySourceId: string;
  revision: string;
  stateHash: string;
  resourceTarget: string | null;
  resourceArrived: boolean;
}

export type HistoryPreparationMode = "complete" | "archive" | "resources";

export interface HistoryPreparationState {
  state: string;
  hash: string;
  projectionRevision: string;
  initial?: unknown;
  intents?: readonly unknown[];
}
interface HistoryPreparationContext {
  readonly database: string;
  readonly generation: string;
}

export interface PreparationTrace {
  step:
    | "read"
    | "identity"
    | "editor"
    | "cache"
    | "checkpoint"
    | "history"
    | "history-prefix"
    | "history-archive"
    | "history-resources"
    | "confirm-cache";
  documentHash?: string;
  durationMs?: number;
  readMs?: number;
  cacheMs?: number;
  checkpointMs?: number;
  prefixMs?: number;
  archiveMs?: number;
  resources?: HistoryResourceMetrics;
}

export interface ContentHistoryPreparationResult {
  phase: "prepared" | "pending" | "migration-required";
  prepared: boolean;
}
export interface ContentHistoryPreparationPayload extends HistoryResourceScope {
  expectedRevision: string;
  expectedStateHash: string;
  cachePrefix?: ContentCacheReceipt;
}

export async function prepareContentHistoryWithAccess(
  detail: HistoryPreparationHead,
  context: HistoryPreparationContext,
  access: {
    readState(): Promise<HistoryPreparationState | null>;
    readCache(id: string): Promise<CachePrefix | null>;
    prepare(payload: ContentHistoryPreparationPayload): Promise<ContentHistoryPreparationResult>;
    calculate?: HistoryCalculator;
    readResources(scope: HistoryResourceScope): Promise<HistoryResourceCandidate>;
    commitResources(payload: ScopedHistoryResourceCommit): Promise<unknown>;
    check(): void;
  },
  trace?: PreparationTrace,
  mode: HistoryPreparationMode = "complete"
): Promise<ContentHistoryPreparationResult> {
  access.check();
  if (!detail.documentId || !detail.librarySourceId || !detail.revision || !detail.stateHash)
    throw new Error("CONTENT_STATE_CONFLICT: 历史准备缺少已提交正文状态");
  const scope: HistoryResourceScope = {
    expectedDatabaseName: context.database,
    expectedGeneration: context.generation,
    contentId: detail.contentId,
    expectedCreatedAt: detail.createTime,
    expectedSourceId: detail.librarySourceId,
    expectedDocumentId: detail.documentId,
  };
  if (mode !== "resources") {
    if (trace) trace.step = "history-prefix";
    const started = performance.now();
    const cachePrefix = await prepareHistoryCachePrefix(detail, context, access);
    const archivedAt = performance.now();
    if (trace) trace.prefixMs = Math.round(archivedAt - started);
    access.check();
    if (trace) trace.step = "history-archive";
    const result = await access.prepare({
      ...scope,
      expectedRevision: detail.revision,
      expectedStateHash: detail.stateHash,
      cachePrefix,
    });
    access.check();
    if (trace) trace.archiveMs = Math.round(performance.now() - archivedAt);
    // 后台由持久缺口单独驱动清单准备，首次配对必须等清单齐备。
    if (!result.prepared || mode === "archive") return result;
  }
  if (trace) {
    trace.step = "history-resources";
    trace.resources = { versions: 0, bytes: 0, readMs: 0, replayMs: 0, commitMs: 0 };
  }
  const resourceScope = (includeBaseline?: boolean) =>
    includeBaseline ? { ...scope, includeBaseline } : scope;
  const ready = await prepareHistoryResources({
    calculate: access.calculate,
    metrics: trace?.resources,
    read: includeBaseline => access.readResources(resourceScope(includeBaseline)),
    commit: (value, includeBaseline) =>
      access
        .commitResources({ scope: resourceScope(includeBaseline), ...value })
        .then(() => undefined),
    check: () => access.check(),
  });
  access.check();
  return ready ? { phase: "prepared", prepared: true } : { phase: "pending", prepared: false };
}

/** 完整编码包含删除信息；只有主库覆盖本轮耐久缓存才提交准确前缀。 */
export async function prepareHistoryCachePrefix(
  detail: HistoryPreparationHead,
  context: HistoryPreparationContext,
  access: {
    readState(): Promise<HistoryPreparationState | null>;
    readCache(id: string): Promise<CachePrefix | null>;
    check(): void;
  }
): Promise<ContentCacheReceipt | undefined> {
  const cacheId = `local:${detail.librarySourceId}:${detail.documentId}${context.generation ? `:${context.generation}` : ""}`;
  const cached = await access.readCache(cacheId);
  access.check();
  if (!cached) return;
  assertLocalCacheScope(
    cached.metadata,
    localCacheScope(cacheId, detail, context),
    "历史缓存来源已变化"
  );
  const state = await access.readState();
  access.check();
  if (
    !state ||
    state.initial ||
    state.intents?.length ||
    state.hash !== detail.stateHash ||
    state.projectionRevision !== detail.revision
  )
    return;
  const bytes = base64ToBytes(state.state),
    digest = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes))),
      byte => byte.toString(16).padStart(2, "0")
    ).join("");
  if (digest !== detail.stateHash)
    throw new Error("CONTENT_STATE_CONFLICT: 历史准备正文摘要不一致");
  const canonical = new Y.Doc({ gc: false }),
    cache = new Y.Doc({ gc: false });
  try {
    Y.applyUpdate(canonical, bytes);
    Y.applyUpdate(cache, base64ToBytes(cached.state));
    for (const update of cached.updates) Y.applyUpdate(cache, base64ToBytes(update));
    const identity = readDocumentIdentity(canonical);
    await validateNodeDocument(cache, identity, undefined, { allowLocalResources: true });
    access.check();
    const before = Y.encodeStateAsUpdate(canonical);
    Y.applyUpdate(canonical, Y.encodeStateAsUpdate(cache));
    if (canonical.store.pendingStructs || canonical.store.pendingDs) return;
    const after = Y.encodeStateAsUpdate(canonical);
    if (before.length !== after.length || before.some((byte, index) => byte !== after[index]))
      return;
    return { cacheId, cacheRevision: cached.revision };
  } finally {
    canonical.destroy();
    cache.destroy();
  }
}
