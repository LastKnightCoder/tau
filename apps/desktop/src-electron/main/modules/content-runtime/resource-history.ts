import { createHash, randomUUID } from "node:crypto";
import * as Y from "yjs";
import { isDeepStrictEqual } from "node:util";
import { canonicalJson } from "@tau/db-schema/replication";
import type Database from "better-sqlite3";
import type { HistoryProofInspection } from "@tau/database-replication/main/content-publication";
import { activationDiagnostics } from "../database-replication/activation-diagnostics";
import type { ContentSessionRuntime } from ".";
import type { CollaborationLocalStore } from "../collaboration/local-store";
import type { RuntimeSession } from "../collaboration/types";
import { historyCachePrefix, historyCheckpointCurrent } from "./library-history";
import { HistoryResourceSets } from "./history-resources";
import { prepareLibraryResourceReference } from "./resource-reference";
import {
  contentProjectionsEqual,
  readNodeDocument,
  prepareNodeResourceUpdate,
  readDocumentIdentity,
  type DocumentHistoryStore,
  type HistoryResourceVersion,
} from "@tau/collaboration";
import {
  ContentDocumentStateTable,
  type ContentDocumentState,
} from "../tables/content-document-state";

export function replacedPathCleanup(before: Y.Doc, after: Y.Doc) {
  const previous = Y.createDeleteSetFromStructStore(before.store);
  const replaced = Y.createDeleteSetFromStructStore(after.store);
  return (doc: Y.Doc) =>
    Y.tryGc(
      replaced,
      doc.store,
      item => item.parentSub !== null && !Y.isDeleted(previous, item.id)
    );
}

export function appendResourceCheckpoint(
  history: DocumentHistoryStore,
  id: string,
  before: ContentDocumentState,
  after: ContentDocumentState
) {
  history.append(id, {
    operationId: randomUUID(),
    actor: { actorId: "local", actorName: "本机", source: "资源迁移" },
    previousRevision: before.hash,
    revision: after.hash,
    update: after.state,
    before: () => before.state,
    after: () => after.state,
    mergeable: false,
    forceCheckpoint: true,
  });
}

function migrationSource(
  db: Database.Database,
  document: string,
  store: CollaborationLocalStore,
  history: string,
  { detail, heads: archived, mismatch }: HistoryProofInspection
):
  | { doc: Y.Doc; hash: string | null; predecessor: string; baseline?: HistoryResourceVersion }
  | undefined {
  const trace = activationDiagnostics();
  trace?.at("history-recovery-heads", detail);
  const cache = store.db;
  const heads = db
    .prepare(`SELECT v.id FROM content_history_versions v
    WHERE v.document_id=? AND v.retired=0
      AND NOT EXISTS(SELECT 1 FROM content_history_retirements WHERE version_id=v.id)
      AND NOT EXISTS(SELECT 1 FROM content_history_versions child WHERE child.previous_id=v.id
        AND child.retired=0 AND NOT EXISTS(SELECT 1 FROM content_history_retirements WHERE version_id=child.id))
    LIMIT ?`)
    .pluck()
    .all(document, archived ? archived.length + 1 : 2) as string[];
  detail.hasActiveHead = heads.length > 0;
  detail.multipleHeads = heads.length > 1;
  const head = cache
    .prepare(`SELECT sequence,checkpoint,metadata,revision FROM document_history_entries
    WHERE document_id=? ORDER BY sequence DESC LIMIT 1`)
    .get(history) as
    | { sequence: number; checkpoint: number; metadata: string; revision: string }
    | undefined;
  detail.hasCacheHead = !!head;
  if (head) {
    if (Number.isSafeInteger(head.sequence)) detail.cacheSequence = head.sequence;
    if (Number.isSafeInteger(head.checkpoint)) detail.cacheCheckpoint = head.checkpoint;
  }
  let archiveHead = heads[0];
  if (archived) {
    // 退役标记可能隐藏核验失败的分支，不能将剩余末端当作唯一前驱。
    detail.activeHeadsMatch =
      heads.length === archived.length && heads.every(id => archived.includes(id));
    if (!detail.activeHeadsMatch) return;
  }
  if (heads.length > 1) {
    if (!head || mismatch?.currentHeads.length !== 1) return;
    archiveHead = mismatch.currentHeads[0];
  }
  if (archiveHead) {
    trace?.at("history-recovery-cache", detail);
    // 归档会复用同一操作编号，缓存分片可能已与归档不同，不能只信头部记录的摘要。
    const cached = head && store.history.replay(history, head.sequence);
    try {
      trace?.at("history-recovery-archive", detail);
      const verified = new HistoryResourceSets(db).replayVerified(archiveHead, history);
      if (cached && head) {
        detail.cacheRevisionMatches = head.revision === verified.hash;
        if (detail.cacheRevisionMatches)
          detail.cacheReplayMatches = Buffer.from(Y.encodeStateAsUpdate(cached)).equals(
            Y.encodeStateAsUpdate(verified.doc)
          );
        if (!detail.cacheReplayMatches) {
          detail.cacheDiverged = true;
          verified.doc.destroy();
          return;
        }
      }
      return verified;
    } finally {
      cached?.destroy();
    }
  }
  if (db.prepare("SELECT 1 FROM content_history_versions WHERE document_id=?").get(document))
    return;
  trace?.at("history-recovery-baseline", detail);
  // 独立基线只能来自同一缓存的唯一原件，不能把缺号分片拼成另一份证明。
  if (
    !head ||
    head.sequence !== 0 ||
    head.checkpoint !== 0 ||
    JSON.parse(head.metadata).kind !== "baseline"
  )
    return;
  detail.standaloneBaseline = true;
  const raw = cache
    .prepare(`SELECT CAST(group_concat(state,X'') AS BLOB) FROM (
      SELECT part,state FROM document_history_payloads WHERE document_id=? AND sequence=0 ORDER BY part
    ) HAVING min(part)=0 AND count(*)=max(part)+1`)
    .pluck()
    .get(history);
  if (!Buffer.isBuffer(raw)) {
    detail.payloadComplete = false;
    return;
  }
  detail.payloadComplete = true;
  detail.baselineDigestMatches = createHash("sha256").update(raw).digest("hex") === head.revision;
  if (!detail.baselineDigestMatches) return;
  const key = "observed-base:" + JSON.stringify([history, head.revision, head.metadata]);
  const predecessor = JSON.stringify([document, key]);
  detail.baselineRetired = !!db
    .prepare("SELECT 1 FROM content_history_retirements WHERE version_id=?")
    .get(predecessor);
  if (detail.baselineRetired) return;
  return {
    doc: ContentDocumentStateTable.restore({ state: raw, hash: head.revision }),
    hash: head.revision,
    predecessor,
    baseline: {
      id: predecessor,
      document_id: document,
      version_key: key,
      previous_id: null,
      target_id: null,
      metadata: head.metadata,
      state: raw,
      checkpoint: 1,
      retired: 0,
    },
  };
}

export function historyRecoveryStamp(db: Database.Database) {
  return db
    .prepare("SELECT json_array(total_changes(),data_version) FROM pragma_data_version")
    .pluck()
    .get() as string;
}

export async function recoverResourceHistory(
  runtime: ContentSessionRuntime,
  db: Database.Database,
  session: RuntimeSession,
  document: string,
  checkpoint: ContentDocumentState,
  current: Y.Doc,
  prefix: ReturnType<typeof historyCachePrefix>,
  check: () => void,
  inspection: HistoryProofInspection,
  stamp: string
) {
  const { detail, mismatch: mergedMismatch } = inspection;
  const trace = activationDiagnostics();
  trace?.at("history-recovery-source", detail);
  const source = session.info.source;
  if (
    !source ||
    source.contentDocumentId !== document ||
    JSON.stringify([source.librarySourceId, document]) !== prefix.history
  )
    return false;
  const cache = runtime.store.db;
  const cacheStamp = historyRecoveryStamp(cache);
  const original = migrationSource(db, document, runtime.store, prefix.history, inspection);
  const assertCurrent = () => {
    check();
    if (session.info.source !== source || runtime.sessions.get(prefix.session) !== session)
      throw new Error("历史恢复期间正文会话已变化，原输入保留");
  };
  const rebuild = async (doc: Y.Doc, hash: string | null) => {
    trace?.at("history-recovery-compare", detail);
    const before = ContentDocumentStateTable.capture(doc);
    detail.historyBytes = before.state.length;
    detail.currentBytes = checkpoint.state.length;
    detail.sourceVerified = before.hash === hash;
    if (!detail.sourceVerified) return false;
    const identity = readDocumentIdentity(doc),
      target = readDocumentIdentity(current);
    detail.identityMatches =
      identity.documentId === target.documentId &&
      identity.baselineId === target.baselineId &&
      identity.epoch === target.epoch &&
      identity.version === target.version;
    if (!detail.identityMatches) return false;
    const added = [...current.store.clients.keys()].filter(id => !doc.store.clients.has(id));
    detail.newClients = added.length;
    detail.vectorMatches = Buffer.from(Y.encodeStateVector(doc)).equals(
      Y.encodeStateVector(current)
    );
    detail.deletesMatch = Y.equalDeleteSets(
      Y.createDeleteSetFromStructStore(doc.store),
      Y.createDeleteSetFromStructStore(current.store)
    );
    detail.titleMatches = doc.getText("title").toString() === current.getText("title").toString();
    detail.projectionMatches = contentProjectionsEqual(
      readNodeDocument(doc).content,
      readNodeDocument(current).content
    );
    detail.contractsMatch = isDeepStrictEqual(
      doc.getMap("node-tree:contracts").toJSON(),
      current.getMap("node-tree:contracts").toJSON()
    );
    if (added.length !== 1 || !detail.titleMatches || !detail.contractsMatch) return false;
    // 只借用迁移事务的客户端编号，所有写入、删除及资源身份均从原历史独立推导。
    let update: Uint8Array | null;
    trace?.at("history-recovery-resource", detail);
    try {
      update = await prepareNodeResourceUpdate(
        before.state,
        (reference, field) =>
          prepareLibraryResourceReference(
            { db, name: source.databaseName },
            reference,
            value => runtime.assets.resolveLocalFile(value, prefix.session),
            assertCurrent,
            field,
            undefined,
            "verify"
          ),
        assertCurrent,
        added[0]
      );
    } catch (error) {
      assertCurrent();
      detail.resourceVerificationFailed = true;
      trace?.at("history-recovery-resource", detail, error);
      return false;
    }
    trace?.at("history-recovery-resource", detail);
    assertCurrent();
    detail.resourceUpdate = !!update;
    if (!update) return false;
    trace?.at("history-recovery-rebuild", detail);
    const candidate = ContentDocumentStateTable.restore(before);
    try {
      Y.applyUpdate(candidate, update);
      replacedPathCleanup(doc, candidate)(candidate);
      const rebuilt = ContentDocumentStateTable.capture(candidate);
      detail.rebuiltMatches =
        rebuilt.hash === checkpoint.hash && Buffer.from(rebuilt.state).equals(checkpoint.state);
      if (!detail.rebuiltMatches) return false;
      return rebuilt;
    } finally {
      candidate.destroy();
    }
  };
  if (!original) {
    // 没有唯一可信前驱时只做诊断试算。
    if (trace && detail.multipleHeads && mergedMismatch) {
      try {
        const merged = ContentDocumentStateTable.restore(mergedMismatch);
        try {
          await rebuild(merged, mergedMismatch.hash);
        } finally {
          merged.destroy();
        }
      } catch (error) {
        detail.mergeComparisonFailed = true;
        trace.at("history-merge-compare", detail, error);
      }
      check();
    }
    return false;
  }
  try {
    const rebuilt = await rebuild(original.doc, original.hash);
    if (!rebuilt) return false;
    // 恢复只接续已经核验的主库前驱。通用编辑日志在头部不一致时会另建基线。
    const operationId = randomUUID(),
      key = "op:" + operationId;
    const version: HistoryResourceVersion = {
      id: JSON.stringify([document, key]),
      document_id: document,
      version_key: key,
      previous_id: original.predecessor,
      target_id: null,
      checkpoint: 1,
      retired: 0,
      state: rebuilt.state,
      metadata: JSON.stringify({
        kind: "edit",
        operationId,
        actorId: "local",
        actorName: "本机",
        source: "资源迁移",
        time: Date.now(),
        sealed: true,
      }),
    };
    trace?.at("history-recovery-manifest", detail);
    const resources = new HistoryResourceSets(db);
    const entries = original.baseline ? [original.baseline, version] : [version];
    const prepared = entries.map(entry => ({
      entry,
      manifest: resources.recoveryManifest(entry, original.baseline),
    }));
    detail.manifestMatches = prepared.at(-1)?.manifest.stateHash === checkpoint.hash;
    if (!detail.manifestMatches) return false;
    trace?.at("history-recovery-commit", detail);
    const install = db.transaction(() => {
      assertCurrent();
      const changed = (field: string) => {
        detail.sourceChanged = true;
        detail[field] = true;
        return false;
      };
      if (historyRecoveryStamp(db) !== stamp) return changed("databaseChanged");
      if (historyRecoveryStamp(cache) !== cacheStamp) return changed("cacheChanged");
      if (!historyCheckpointCurrent(db, source.contentId, document, checkpoint.hash))
        return changed("checkpointChanged");
      if (historyCachePrefix(cache, prefix.session, prefix.history).stamp !== prefix.stamp)
        return changed("cachePrefixChanged");
      if (!Buffer.from(Y.encodeStateAsUpdate(session.doc)).equals(checkpoint.state))
        return changed("sessionChanged");
      for (const { entry, manifest } of prepared) {
        for (const resource of manifest.resources)
          if (!db.prepare("SELECT 1 FROM resource_blobs WHERE id=?").get(resource))
            throw new Error("历史资源缺少清单，原件保留");
        db.prepare(`INSERT INTO content_history_versions(id,document_id,sequence,version_key,previous_id,checkpoint,metadata,state)
            SELECT ?,?,coalesce(max(sequence),-1)+1,?,?,1,?,? FROM content_history_versions WHERE document_id=?`).run(
          entry.id,
          document,
          entry.version_key,
          entry.previous_id,
          entry.metadata,
          entry.state,
          document
        );
        db.prepare("INSERT INTO content_history_resources(version_id,data) VALUES(?,?)").run(
          entry.id,
          canonicalJson(manifest)
        );
      }
      return true;
    });
    // 缓存只读锁定，不把恢复结果写回本机编辑日志。
    return cache.transaction(() => install.immediate()).immediate();
  } finally {
    original.doc.destroy();
  }
}
