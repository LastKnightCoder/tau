import { activationDiagnostics } from "../database-replication/activation-diagnostics";
import * as Y from "yjs";
import { setImmediate } from "node:timers/promises";
import {
  preparedContentIdentityCheck,
  type HistoryProofInspection,
} from "@tau/database-replication/main/content-publication";
import type { ContentSessionRuntime, ContentDatabase } from ".";
import type { ContentPreparationResult } from "./prepare";
import { readDocumentIdentity } from "@tau/collaboration";
import { currentEditState } from "../collaboration/edit-state";
import { runContentJob } from "./preparation-worker";
import { contentDemotionKey } from "./local-content-demotion";
import type { RuntimeSession } from "../collaboration/types";
import { localContentHistoryId } from "../collaboration/session-identity";
import type Database from "better-sqlite3";
import type { ContentDocumentState } from "../tables/content-document-state";
import { ContentDocumentStateTable } from "../tables/content-document-state";
import {
  captureLibraryHistory,
  historyCheckpointCurrent,
  historyCachePrefix,
} from "./library-history";
import { historyRecoveryStamp, recoverResourceHistory } from "./resource-history";
import { initialContentBackup } from "./legacy-resources";
import { recoverHistoryBaseline } from "./recover-history-baseline";
import { HistoryResourceSets } from "./history-resources";
import databaseModule from "../database";

export async function verifyResourceMigration(
  runtime: ContentSessionRuntime,
  db: Database.Database,
  session: RuntimeSession,
  check: () => void,
  migrated: ReadonlyMap<string, string>
) {
  const trace = activationDiagnostics();
  trace?.at("history-migration-source");
  const source = session.info.source;
  const history = localContentHistoryId(source);
  if (
    !source?.contentDocumentId ||
    !history ||
    source.librarySourceId !==
      db.prepare("SELECT source_id FROM library_identity WHERE id=1").pluck().get()
  )
    throw new Error("REPLICA_BASELINE_NOT_READY: 资源迁移缺少同源正文身份，原输入保留");
  const { contentDocumentId: document, contentId } = source;
  trace?.at("history-migration-checkpoint");
  const before = ContentDocumentStateTable.read(db, contentId);
  const prefix = historyCachePrefix(runtime.store.db, session.info.id, history);
  if (
    !before ||
    !Buffer.from(Y.encodeStateAsUpdate(session.doc)).equals(before.state) ||
    !(await prepareContentHistory(
      runtime,
      db,
      session,
      document,
      contentId,
      before,
      check,
      migrated
    ))
  )
    throw new Error("REPLICA_BASELINE_NOT_READY: 资源迁移前的正文尚未完成校验，原输入保留");
  trace?.at("history-migration-validated");
  return () => {
    const sameSource = localContentHistoryId(session.info.source) === history;
    const sameCheckpoint = sameSource
      ? historyCheckpointCurrent(db, contentId, document, before.hash)
      : undefined;
    const sameCache = sameCheckpoint
      ? historyCachePrefix(runtime.store.db, session.info.id, history).stamp === prefix.stamp
      : undefined;
    trace?.at("history-migration-append", { sameSource, sameCheckpoint, sameCache });
    if (!sameCache)
      throw new Error("REPLICA_BASELINE_NOT_READY: 资源迁移期间正文或缓存已变化，原输入保留");
  };
}

/** 状态向量不包含删除；合入后完整编码不变才证明已覆盖耐久缓存输入。 */
export async function prepareContentHistory(
  runtime: ContentSessionRuntime,
  db: Database.Database,
  session: RuntimeSession,
  documentId: string,
  contentId: number,
  checkpoint: ContentDocumentState,
  checkActivation?: () => void,
  migrated?: ReadonlyMap<string, string>
): Promise<boolean> {
  const trace = activationDiagnostics();
  trace?.at("history-cache");
  const history = db
    .prepare("SELECT json_array(source_id,?) FROM library_identity WHERE id=1")
    .pluck()
    .get(documentId);
  if (typeof history !== "string") return false;
  const cache = runtime.store.db;
  const { cachePrefix, cached } = cache.transaction(() => {
    const cachePrefix = historyCachePrefix(cache, session.info.id, history);
    const encoded = currentEditState(session);
    // 新会话尚无增量且三份完整编码一致时，无须再展开并合并两份相同的 Y.Doc。
    if (
      !checkActivation &&
      encoded &&
      Buffer.from(checkpoint.state).equals(encoded) &&
      cache
        .prepare(`SELECT 1 FROM sessions WHERE id=@id AND state_hash=@hash AND state=@state
          AND json_extract(metadata,'$.id')=@id AND NOT EXISTS(SELECT 1 FROM updates WHERE document_id=@id)`)
        .get({ id: session.info.id, hash: checkpoint.hash, state: checkpoint.state })
    )
      return { cachePrefix, cached: undefined };
    return { cachePrefix, cached: runtime.store.load(session.info.id) };
  })();
  const current = cached ? ContentDocumentStateTable.restore(checkpoint) : session.doc;
  try {
    if (cached) {
      const before = Y.encodeStateAsUpdate(current);
      Y.applyUpdate(current, Y.encodeStateAsUpdate(cached.doc));
      if (
        current.store.pendingStructs ||
        current.store.pendingDs ||
        !Buffer.from(Y.encodeStateAsUpdate(current)).equals(Buffer.from(before))
      ) {
        trace?.at("history-cache-not-covered", {
          pendingStructs: !!current.store.pendingStructs,
          pendingDeletes: !!current.store.pendingDs,
        });
        return false;
      }
    }
    const identity = readDocumentIdentity(current);
    trace?.at("history-archive");
    const evidence = captureLibraryHistory(db, runtime.store, documentId, false, undefined, {
      contentId,
      stateHash: checkpoint.hash,
      cachePrefix,
      legacyBaseline:
        identity.documentId !== documentId && /^local:[a-f0-9]{64}$/.test(identity.documentId)
          ? checkpoint.state
          : undefined,
    });
    trace?.at("history-inventory", evidence);
    if (evidence.pending) return false;
    const resources = new HistoryResourceSets(db);
    if (!checkActivation)
      return (
        !databaseModule.replicaIncludes(
          session.info.source?.databaseName ?? "",
          "content_history_resources"
        ) || resources.prepare(documentId)
      );
    while (!resources.prepare(documentId, undefined, { requireProgress: true })) {
      await setImmediate();
      checkActivation();
    }
    if (!historyCheckpointCurrent(db, contentId, documentId, checkpoint.hash)) {
      trace?.at("history-checkpoint-changed", evidence);
      return false;
    }
    if (identity.documentId !== documentId) {
      const detail: Record<string, number | boolean> = { ...evidence };
      if (trace) {
        const counts = db
          .prepare(`SELECT count(*) AS versions,count(r.version_id) AS manifests,
        count(*) FILTER(WHERE v.state IS NULL) AS missingPayloads,
        count(*) FILTER(WHERE v.retired=1 OR EXISTS(SELECT 1 FROM content_history_retirements t WHERE t.version_id=v.id)) AS retiredVersions,
        count(*) FILTER(WHERE json_extract(r.data,'$.stateHash')=?) AS replayMatches
        FROM content_history_versions v LEFT JOIN content_history_resources r ON r.version_id=v.id
        WHERE v.document_id=?`)
          .safeIntegers(false)
          .get(checkpoint.hash, documentId) as Record<string, number>;
        Object.assign(detail, counts);
        trace.at("history-identity", detail);
      }
      const backup = initialContentBackup(db);
      const inspection: HistoryProofInspection = { detail, inspectOtherBaselines: !!backup };
      const verify = preparedContentIdentityCheck(
        db,
        id => resources.verifyIdentity(id, history),
        inspection
      );
      // 恢复前驱取决于整组分支，提交水位必须覆盖第一次回放。
      const stamp = historyRecoveryStamp(db);
      let issue = verify(current, documentId, checkpoint.hash);
      if (
        issue === "REPLICA_CONTENT_HISTORY_HASH_MISMATCH" ||
        issue === "REPLICA_CONTENT_LEGACY_PROOF_MISSING"
      ) {
        const recovered =
          backup && inspection.otherBaselines
            ? await recoverHistoryBaseline(
                runtime,
                db,
                session,
                documentId,
                checkpoint,
                cachePrefix,
                checkActivation,
                inspection.otherBaselines,
                stamp,
                backup,
                migrated
              ).catch(error => {
                checkActivation();
                trace?.at("history-recover-baseline", detail, error);
                return false;
              })
            : await recoverResourceHistory(
                runtime,
                db,
                session,
                documentId,
                checkpoint,
                current,
                cachePrefix,
                checkActivation,
                inspection,
                stamp
              );
        if (!recovered && inspection.replayError && detail.multipleHeads)
          trace?.at("history-merge-replay", detail, inspection.replayError);
        if (recovered) {
          trace?.at("history-recovery-verify", detail);
          checkActivation();
          issue = verify(current, documentId, checkpoint.hash);
          if (!issue) trace?.historyRecovered(contentId);
        }
      }
      if (issue)
        throw new Error(`${issue}: 正文 ${contentId} 缺少与当前状态一致的原始历史证明，原输入保留`);
    }
    return true;
  } finally {
    if (cached) {
      current.destroy();
      cached.doc.destroy();
    }
  }
}

/** 新设备只缺本机历史回执时，验证已安装的检查点，不为每篇正文创建编辑缓存。 */
export async function prepareInstalledHistory(
  runtime: ContentSessionRuntime,
  { db, name }: ContentDatabase,
  contentId: number,
  check: () => void
): Promise<ContentPreparationResult | undefined> {
  const source = runtime.storage.source(db, name, contentId);
  const head = source.head();
  if (!head?.documentId || !head.librarySourceId || !head.revision || source.shared()) return;
  const { documentId, revision } = head;
  const id = runtime.sessionId(db, contentId, head.createdAt);
  // 会话清理后仍可能有迟到的本机历史，须在归档前与当前检查点对齐。
  const history = localContentHistoryId({
    librarySourceId: head.librarySourceId,
    contentDocumentId: documentId,
  });
  if (!history) return;
  const hasLocalInput = () =>
    runtime.sessions.has(id) ||
    runtime.findContent(name.replace(/\.db$/, ""), contentId) ||
    runtime.contentState.hasPendingDrafts(id) ||
    runtime.store.db
      .prepare(`SELECT 1 FROM sessions WHERE id=@id
      UNION ALL SELECT 1 FROM updates WHERE document_id=@id
      UNION ALL SELECT 1 FROM document_history_entries WHERE document_id=@history
      UNION ALL SELECT 1 FROM settings WHERE key=@demotion
      UNION ALL SELECT 1 FROM cache_recovery_batches WHERE status='pending'
      UNION ALL SELECT 1 FROM cache_recovery_adoptions WHERE cache_id=@id
      LIMIT 1`)
      .get({ id, history, demotion: contentDemotionKey(id) });
  if (hasLocalInput() || !ContentDocumentStateTable.exists(db, contentId)) return;
  const checkpoint = source.checkpoint();
  if (!checkpoint || checkpoint.projectionRevision !== revision || source.pendingIntents().length)
    return;
  const identity = await runContentJob("inspect", checkpoint.state);
  check();
  if (identity.documentId !== documentId) return;
  if (!history) return;
  const cachePrefix = historyCachePrefix(runtime.store.db, id, history);
  const current = source.head();
  if (
    current?.librarySourceId !== head.librarySourceId ||
    current.documentId !== documentId ||
    current.createdAt !== head.createdAt ||
    current.revision !== revision ||
    source.shared() ||
    hasLocalInput() ||
    source.pendingIntents().length ||
    source.checkpoint()?.hash !== checkpoint.hash
  )
    return;
  const evidence = captureLibraryHistory(db, runtime.store, documentId, false, undefined, {
    contentId,
    stateHash: checkpoint.hash,
    cachePrefix,
  });
  if (evidence.pending) return { status: "pending", contentId };
  const pending =
    databaseModule.replicaIncludes(name, "content_history_resources") &&
    !new HistoryResourceSets(db).prepare(documentId);
  return {
    status: "prepared",
    contentId,
    documentId,
    revision,
    stateHash: checkpoint.hash,
    pending,
  };
}
