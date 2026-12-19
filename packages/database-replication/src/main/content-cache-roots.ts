import { isReplicaBytes } from "../bytes";
import * as Y from "yjs";
import { createHistoryResourceAdmission } from "@tau/collaboration/replication";
import { inspectNodeDocumentResources } from "@tau/collaboration";
import {
  canonicalJson,
  resourceValueReference,
  sqlValue,
  type RowReference,
} from "@tau/db-schema/replication";
import type Database from "better-sqlite3";
import type { DocumentHistoryStore, CollaborationSession } from "@tau/collaboration";
import { bytesHash } from "../objects";
import {
  duplicateRecoveryKeys,
  visitRecoveryHistory,
  type RecoveryVersion,
} from "./recovery-history";

export interface ContentCacheHistoryVersion {
  readonly cache: string;
  readonly sequence: number | bigint;
  readonly operation: string;
  readonly metadata: string;
  readonly baselineKeys: readonly string[];
  readonly baselineRevision?: string;
}
export function* desktopCacheHistoryVersions(
  db: Database.Database
): Generator<ContentCacheHistoryVersion> {
  for (const row of db
    .prepare(
      "SELECT document_id,sequence,operation_id,metadata,revision FROM document_history_entries ORDER BY document_id,sequence"
    )
    .iterate() as Iterable<{
    document_id: string;
    sequence: number | bigint;
    operation_id: string;
    metadata: string;
    revision: string;
  }>)
    yield {
      cache: row.document_id,
      sequence: row.sequence,
      operation: row.operation_id,
      metadata: row.metadata,
      baselineRevision: row.revision,
      baselineKeys: [
        `observed-base:${JSON.stringify([row.document_id, row.revision, row.metadata])}`,
        `base:${row.revision}`,
      ],
    };
}
const { historyResourceRowValidation } = createHistoryResourceAdmission(bytesHash);

// 桌面归档可能直接接续已封口的远端版本，须证明紧邻的编辑确实引用了同一份起点。
function coveredByPredecessor(
  cache: Database.Database,
  main: Database.Database,
  document: string,
  baseline: ContentCacheHistoryVersion
) {
  if (!baseline.baselineRevision) return false;
  const next = cache
    .prepare(`SELECT metadata,revision FROM document_history_entries
    WHERE document_id=? AND sequence=? AND checkpoint=? AND json_extract(metadata,'$.kind')='edit'
    AND json_extract(metadata,'$.sealed')=1`)
    .get(baseline.cache, Number(baseline.sequence) + 1, baseline.sequence) as
    | { metadata: string; revision: string }
    | undefined;
  if (!next) return false;
  const entry = JSON.parse(next.metadata);
  // 退役标记只控制预览资格。已归档的关联仍可由原载荷和清单证明。
  const pair = main
    .prepare(`SELECT p.id AS parent,pv.data AS proof,v.id AS child,cv.data AS edit
    FROM content_history_versions v JOIN content_history_versions p ON p.id=v.previous_id AND p.document_id=v.document_id
    JOIN content_history_resources pv ON pv.version_id=p.id
    JOIN content_history_resources cv ON cv.version_id=v.id
    WHERE v.document_id=? AND v.version_key=? AND v.metadata=? AND v.checkpoint=0
      AND p.retired=0 AND v.retired=0 AND json_extract(p.metadata,'$.sealed')=1
      AND json_extract(pv.data,'$.stateHash')=? AND json_extract(cv.data,'$.stateHash')=?`)
    .get(
      document,
      "op:" + (entry.groupOperationId ?? entry.operationId),
      next.metadata,
      baseline.baselineRevision,
      next.revision
    ) as { parent: string; proof: string; child: string; edit: string } | undefined;
  if (!pair) return false;
  const read = main
    .prepare("SELECT * FROM content_history_versions WHERE id=? AND document_id=?")
    .safeIntegers(true);
  for (const [id, data] of [
    [pair.parent, pair.proof],
    [pair.child, pair.edit],
  ]) {
    historyResourceRowValidation.validate(
      { version_id: sqlValue(id), data: sqlValue(data) },
      (table, key) => {
        if (table !== "content_history_versions" || key.length !== 1 || key[0]?.kind !== "text")
          return;
        const row = read.get(key[0].value, document) as
          | Record<string, null | string | bigint | Uint8Array>
          | undefined;
        return (
          row &&
          Object.fromEntries(Object.entries(row).map(([name, value]) => [name, sqlValue(value)]))
        );
      }
    );
  }
  return true;
}

function contentCacheHistoryRoots(
  cache: Database.Database,
  main: Database.Database,
  versions: Iterable<ContentCacheHistoryVersion>,
  complete: boolean
) {
  const identities = new Set<string>();
  try {
    const source = main.prepare("SELECT source_id FROM library_identity WHERE id=1").pluck().get();
    if (typeof source !== "string" || !source) throw new Error("REPLICA_ROOTS_INVALID");
    const owned = (value: string) => {
      const key = JSON.parse(value);
      if (
        !Array.isArray(key) ||
        key.length !== 2 ||
        key.some(part => typeof part !== "string" || !part) ||
        canonicalJson(key) !== value
      )
        throw new Error("REPLICA_ROOTS_INVALID");
      return key[0] === source ? (key[1] as string) : undefined;
    };
    const documents = new Map<
      string,
      { ids: string[]; metadata: Map<string, string>; operations: Map<string, Set<string>> }
    >();
    const read = (document: string) => {
      let result = documents.get(document);
      if (result) return result;
      result = { ids: [], metadata: new Map(), operations: new Map() };
      for (const row of main
        .prepare(
          "SELECT id,version_key,metadata FROM content_history_versions WHERE document_id=? ORDER BY id"
        )
        .iterate(document) as Iterable<{ id: string; version_key: string; metadata: string }>) {
        if (row.id !== canonicalJson([document, row.version_key]))
          throw new Error("REPLICA_ROOTS_INVALID");
        const metadata = JSON.parse(row.metadata);
        result.ids.push(row.id);
        result.metadata.set(row.version_key, row.metadata);
        if (typeof metadata?.operationId === "string") {
          const variants = result.operations.get(metadata.operationId) ?? new Set();
          variants.add(row.metadata);
          result.operations.set(metadata.operationId, variants);
        }
      }
      documents.set(document, result);
      return result;
    };
    const missing = new Set<string>();
    const baselines = new Map<string, Map<number, ContentCacheHistoryVersion>>();
    const targets = new Map<string, Set<string | number>>();
    const last = new Map<string, number>();
    for (const row of versions) {
      const document = owned(row.cache);
      if (!document) continue;
      const sequence = Number(row.sequence),
        metadata = JSON.parse(row.metadata),
        available = read(document);
      if (
        !Number.isSafeInteger(sequence) ||
        sequence < 0 ||
        !metadata ||
        typeof metadata !== "object" ||
        !["baseline", "edit", "restore", "undo"].includes(metadata.kind) ||
        typeof row.operation !== "string" ||
        !row.operation ||
        metadata.operationId !== row.operation
      )
        throw new Error("REPLICA_ROOTS_INVALID");
      if (metadata.kind === "edit" && metadata.sealed !== true) complete = false;
      last.set(document, Math.max(last.get(document) ?? -1, sequence));
      const target = metadata.targetVersion ?? metadata.target;
      if (target != null) {
        if (typeof target !== "string" && !Number.isSafeInteger(target))
          throw new Error("REPLICA_ROOTS_INVALID");
        const refs = targets.get(document) ?? new Set<string | number>();
        refs.add(target);
        targets.set(document, refs);
      }
      if (metadata.kind === "baseline") {
        const inputs = baselines.get(document) ?? new Map<number, ContentCacheHistoryVersion>();
        inputs.set(sequence, row);
        baselines.set(document, inputs);
      } else if (!available.operations.get(row.operation)?.has(row.metadata)) {
        missing.add(document);
      }
    }
    // 与归档选择规则一致：连续起点中只有直接接续编辑或被历史动作引用的版本需要入库。
    for (const [document, inputs] of baselines) {
      if (missing.has(document)) continue;
      const refs = targets.get(document);
      const available = read(document);
      for (const [sequence, row] of inputs) {
        const targeted = refs?.has(sequence) || row.baselineKeys.some(key => refs?.has(key));
        if (!targeted && (last.get(document) === sequence || inputs.has(sequence + 1))) continue;
        if (row.baselineKeys.some(key => available.metadata.get(key) === row.metadata)) continue;
        if (!targeted && complete && coveredByPredecessor(cache, main, document, row)) continue;
        missing.add(document);
        break;
      }
    }
    for (const document of missing) for (const id of read(document).ids) identities.add(id);
    if (
      cache
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='library_history_backup'")
        .get()
    )
      for (const row of cache
        .prepare(
          "SELECT cache_id,version_key,previous_key,target_key,retired FROM library_history_backup"
        )
        .iterate() as Iterable<{
        cache_id: string;
        version_key: string;
        previous_key: string | null;
        target_key: string | null;
        retired: number | bigint;
      }>) {
        const document = owned(row.cache_id);
        if (!document) continue;
        if (![0, 1].includes(Number(row.retired))) throw new Error("REPLICA_ROOTS_INVALID");
        if (Number(row.retired)) continue;
        for (const key of [row.version_key, row.previous_key, row.target_key])
          if (key !== null) {
            if (typeof key !== "string" || !key) throw new Error("REPLICA_ROOTS_INVALID");
            identities.add(canonicalJson([document, key]));
          }
      }
  } catch {
    complete = false;
  }
  return { complete, identities: [...identities].sort() };
}

/** 已验证缓存的事实读端口；外层租约负责证明主库及缓存快照未变化。 */
export function readContentCacheHistoryRoots(
  cache: Database.Database,
  main: Database.Database,
  versions: Iterable<ContentCacheHistoryVersion>,
  integrity: { readonly complete: boolean }
) {
  if (cache.inTransaction)
    return contentCacheHistoryRoots(cache, main, versions, integrity.complete);
  const readOnly = Boolean(cache.pragma("query_only", { simple: true }));
  try {
    if (!readOnly) cache.pragma("query_only=ON");
    return cache.transaction(() =>
      contentCacheHistoryRoots(cache, main, versions, integrity.complete)
    )();
  } finally {
    if (!readOnly) cache.pragma("query_only=OFF");
  }
}

export function readContentCacheDocument(db: Database.Database, id: string) {
  const row = db.prepare("SELECT state,state_hash,metadata FROM sessions WHERE id=?").get(id) as
    | { state: Uint8Array; state_hash: string | null; metadata: string }
    | undefined;
  if (!row) throw new Error("协作内容本地缓存不存在");
  const doc = new Y.Doc({ gc: false });
  try {
    if (!isReplicaBytes(row.state) || bytesHash(row.state) !== row.state_hash)
      throw new Error("协作缓存快照摘要不匹配");
    Y.applyUpdate(doc, row.state);
    let replayedUpdates = 0;
    const updates = db
      .prepare("SELECT state,hash FROM updates WHERE document_id=? ORDER BY id")
      .iterate(id) as Iterable<{ state: Uint8Array; hash: string | null }>;
    for (const update of updates) {
      if (!isReplicaBytes(update.state) || bytesHash(update.state) !== update.hash)
        throw new Error("协作缓存增量摘要不匹配");
      Y.applyUpdate(doc, update.state);
      replayedUpdates++;
    }
    const info = JSON.parse(row.metadata) as CollaborationSession;
    if (!info || info.id !== id) throw new Error("协作缓存元数据身份不匹配");
    return { doc, info, replayedUpdates, snapshotBytes: row.state.byteLength };
  } catch (error) {
    doc.destroy();
    throw error;
  }
}

/** 读取现有缓存与历史回放；检查不能触发损坏材料归档或草稿恢复。 */
interface ActiveResources {
  readonly resources: readonly string[];
  readonly complete: boolean;
  stamp?: string;
}
const activeResources = new WeakMap<Y.Doc, ActiveResources>();

// 写事务开始时即撤销证明。观察器重入或缺少前驱时不能用上一次的资源集合授权回收。
export function readActiveDocumentResources(doc: Y.Doc, hashState = false) {
  if (doc.isDestroyed || doc.store.pendingStructs || doc.store.pendingDs)
    throw new Error("REPLICA_ROOTS_INVALID");
  if (doc._transaction || doc._transactionCleanups.length) return;
  let proof = activeResources.get(doc);
  if (!proof) {
    const { resources, unresolved } = inspectNodeDocumentResources(doc, bytesHash, "retention");
    proof = { resources: Object.freeze(resources), complete: !unresolved.length };
    activeResources.set(doc, proof);
    doc.once("beforeTransaction", () => activeResources.delete(doc));
  }
  if (hashState && proof.complete) proof.stamp ??= bytesHash(Y.encodeStateAsUpdate(doc));
  return { ...proof };
}

function visitDesktopHistory(
  db: Database.Database,
  history: Pick<DocumentHistoryStore, "replay">,
  collect: (doc: Y.Doc) => void
) {
  if (
    db
      .prepare(`SELECT 1 FROM document_history_payloads p WHERE NOT EXISTS (
      SELECT 1 FROM document_history_entries e
      WHERE e.document_id=p.document_id AND e.sequence=p.sequence
    ) LIMIT 1`)
      .get()
  )
    throw new Error("REPLICA_ROOTS_INVALID: 历史原件缺少版本记录");
  const versions = db
    .prepare(
      "SELECT document_id,sequence,checkpoint,revision FROM document_history_entries ORDER BY document_id,sequence"
    )
    .iterate() as Iterable<{
    document_id: string;
    sequence: number;
    checkpoint: number;
    revision: string;
  }>;
  let document: string | undefined,
    checkpoint = -1;
  const revisions: string[] = [];
  const flush = () => {
    if (document === undefined) return;
    let inspected = 0;
    const doc = history.replay(document, checkpoint + revisions.length - 1, (current, at) => {
      if (
        at !== checkpoint + inspected ||
        bytesHash(Y.encodeStateAsUpdate(current)) !== revisions[inspected]
      )
        throw new Error("REPLICA_ROOTS_INVALID: 历史摘要不符");
      collect(current);
      inspected++;
    });
    doc.destroy();
    if (inspected !== revisions.length)
      throw new Error("REPLICA_ROOTS_INVALID: 历史检查点链不完整");
    revisions.length = 0;
  };
  for (const row of versions) {
    const expected = row.document_id === document ? checkpoint + revisions.length : 0;
    if (row.sequence !== expected) throw new Error("REPLICA_ROOTS_INVALID: 历史版本序号不连续");
    if (document !== row.document_id || checkpoint !== row.checkpoint) {
      flush();
      document = row.document_id;
      checkpoint = row.checkpoint;
    }
    if (row.sequence !== checkpoint + revisions.length)
      throw new Error("REPLICA_ROOTS_INVALID: 历史检查点链不完整");
    revisions.push(row.revision);
  }
  flush();
}

export function readContentCacheRoots(
  store: {
    readonly db: Database.Database;
    readonly historyVersions?: Iterable<ContentCacheHistoryVersion>;
    load(id: string): { doc: Y.Doc };
  } & (
    | { readonly history: Pick<DocumentHistoryStore, "replay"> }
    | { readonly historyDocuments: Iterable<Y.Doc> }
  ),
  active: Iterable<{ readonly doc: Y.Doc; readonly complete: boolean }>,
  main?: Database.Database
) {
  const db = store.db,
    roots = new Map<string, RowReference>();
  let complete = true;
  let histories = { complete: false, identities: [] as string[] };
  let integrity = { complete: false };
  const retain = (ids: readonly string[]) => {
    for (const id of ids) {
      const target = resourceValueReference(`tau-resource:${id}`).target;
      roots.set(canonicalJson(target), target);
    }
  };
  const collect = (doc: Y.Doc) => {
    if (doc.isDestroyed || doc.store.pendingStructs || doc.store.pendingDs)
      throw new Error("REPLICA_ROOTS_INVALID");
    const resources = inspectNodeDocumentResources(doc, bytesHash, "retention");
    if (resources.unresolved.length) complete = false;
    retain(resources.resources);
  };
  if (db.inTransaction) throw new Error("REPLICA_TRANSACTION_ACTIVE");
  const readOnly = Boolean(db.pragma("query_only", { simple: true }));
  try {
    if (!readOnly) db.pragma("query_only=ON");
    db.transaction(() => {
      if (
        db
          .prepare("SELECT 1 FROM sqlite_schema WHERE name='recovery_records' AND type='table'")
          .get() &&
        db.prepare("SELECT 1 FROM recovery_records LIMIT 1").get()
      )
        complete = false;
      for (const sql of [
        "SELECT 1 FROM updates u WHERE NOT EXISTS(SELECT 1 FROM sessions s WHERE s.id=u.document_id) LIMIT 1",
        "SELECT 1 FROM input_drafts WHERE applied=0 LIMIT 1",
        "SELECT 1 FROM document_drafts WHERE applied=0 LIMIT 1",
        "SELECT 1 FROM migrations WHERE COALESCE(json_extract(record,'$.phase'),'') NOT IN ('COMPLETE','ABORTED','EXPIRED') LIMIT 1",
      ])
        if (db.prepare(sql).get()) complete = false;
      for (const id of db.prepare("SELECT id FROM sessions ORDER BY id").pluck().iterate()) {
        if (typeof id !== "string") throw new Error("REPLICA_ROOTS_INVALID");
        const { doc } = store.load(id);
        try {
          collect(doc);
        } finally {
          doc.destroy();
        }
      }
      if ("historyDocuments" in store) {
        for (const doc of store.historyDocuments) collect(doc);
      } else {
        visitDesktopHistory(db, store.history, collect);
      }
      for (const session of active) {
        const proof = readActiveDocumentResources(session.doc);
        if (proof) retain(proof.resources);
        if (!session.complete || !proof?.complete) complete = false;
      }
      integrity = { complete };
      if (main) {
        const versions =
          store.historyVersions ??
          ("history" in store ? desktopCacheHistoryVersions(db) : undefined);
        if (versions) histories = contentCacheHistoryRoots(db, main, versions, complete);
      }
      if (
        db
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='library_history_backup'"
          )
          .get()
      ) {
        try {
          if (
            db
              .prepare(
                "SELECT 1 FROM library_history_backup WHERE retired IS NOT 0 AND retired IS NOT 1 LIMIT 1"
              )
              .get()
          )
            complete = false;
          const duplicate = duplicateRecoveryKeys(db);
          const versions = db.prepare(
            `SELECT version_key AS key,previous_key AS previous,target_key AS target,metadata,
              checkpoint,payload_codec AS codec,retired FROM library_history_backup WHERE cache_id=?`
          );
          const payload = db
            .prepare("SELECT state FROM library_history_backup WHERE cache_id=? AND version_key=?")
            .pluck();
          for (const cache of db
            .prepare("SELECT DISTINCT cache_id FROM library_history_backup WHERE retired=0")
            .pluck()
            .iterate() as Iterable<string>) {
            const scope: unknown = JSON.parse(cache);
            if (
              !Array.isArray(scope) ||
              scope.length !== 2 ||
              !scope.every(v => typeof v === "string" && v) ||
              canonicalJson(scope) !== cache
            )
              throw new Error("REPLICA_ROOTS_INVALID");
            const [source, document] = scope;
            const rows = versions.all(cache) as Omit<RecoveryVersion, "load" | "document">[];
            visitRecoveryHistory(
              duplicate,
              rows.map(row => ({ ...row, document, load: () => payload.get(cache, row.key) })),
              collect,
              source
            );
          }
        } catch {
          // 版本身份和附件原件分别核验，无法回放时不授予附件回收资格。
          complete = false;
        }
      }
    })();
    return { complete, roots: [...roots.values()], histories, integrity };
  } finally {
    if (!readOnly) db.pragma("query_only=OFF");
  }
}
