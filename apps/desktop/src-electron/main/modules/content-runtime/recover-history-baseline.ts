import { setImmediate } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import * as Y from "yjs";
import { readContentCacheDocument } from "@tau/database-replication/main/content-cache-roots";
import type { HistoryProofInspection } from "@tau/database-replication/main/content-publication";
import {
  readResourceMaterial,
  isUnavailableResource,
  type HistoryResourceSet,
} from "@tau/db-schema/replication";
import { checkHistoryResourceBudget, type HistoryResourceVersion } from "@tau/collaboration";
import type { ContentSessionRuntime } from ".";
import type { RuntimeSession } from "../collaboration/types";
import { localContentHistoryId } from "../collaboration/session-identity";
import { activationDiagnostics } from "../database-replication/activation-diagnostics";
import {
  ContentDocumentStateTable,
  type ContentDocumentState,
} from "../tables/content-document-state";
import { initialContentBackup } from "./legacy-resources";
import { historyCachePrefix, historyCheckpointCurrent } from "./library-history";
import { HistoryResourceSets } from "./history-resources";
import { historyRecoveryInputs } from "./history-recovery-inputs";
import { historyRecoveryStamp } from "./resource-history";

function resourcesReady(db: Database.Database, ids: Set<string>) {
  const read = db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck();
  for (const id of ids) {
    const raw = read.get(id);
    if (typeof raw !== "string") return false;
    const material = readResourceMaterial(JSON.parse(raw), bytes =>
      createHash("sha256").update(bytes).digest("hex")
    );
    if (isUnavailableResource(material) || material.rootHash !== id) return false;
  }
  return true;
}

type OtherBaselines = NonNullable<HistoryProofInspection["otherBaselines"]>;
type ArchivedInput = {
  id: string;
  previous: string | null;
  stateHash: string;
  payload: string;
  checkpoint: boolean;
};

// 缓存可能沿用归档操作编号。核对每条原始分片，不能只验证最后一次编辑。
function cacheHistoryMatches(
  cache: Database.Database,
  history: string,
  heads: string[],
  archived: Map<string, ArchivedInput>
) {
  const rows = cache
    .prepare(`SELECT sequence,checkpoint,operation_id,revision,
      json_extract(metadata,'$.kind') AS kind FROM document_history_entries
      WHERE document_id=? ORDER BY sequence`)
    .iterate(history) as Iterable<{
    sequence: number;
    checkpoint: number;
    operation_id: string;
    revision: string;
    kind: string;
  }>;
  const parts = cache.prepare(
    "SELECT part,state FROM document_history_payloads WHERE document_id=? AND sequence=? ORDER BY part"
  );
  let last: string | undefined;
  let sequence = 0;
  let checkpoint = -1;
  for (const row of rows) {
    const key = row.kind === "baseline" ? "base:" + row.revision : "op:" + row.operation_id;
    const version = archived.get(key);
    if (
      !version ||
      row.sequence !== sequence++ ||
      row.revision !== version.stateHash ||
      (row.kind !== "baseline" && version.previous !== last) ||
      row.checkpoint !== (version.checkpoint ? row.sequence : checkpoint)
    )
      return false;
    let next = 0;
    const digest = createHash("sha256");
    for (const part of parts.iterate(history, row.sequence) as Iterable<{
      part: number;
      state: Buffer;
    }>) {
      if (part.part !== next++) return false;
      digest.update(part.state);
    }
    if (!next || digest.digest("hex") !== version.payload) return false;
    checkpoint = row.checkpoint;
    last = version.id;
  }
  return !last || heads.includes(last);
}

async function verifyOlderVersions(
  cache: Database.Database,
  resources: HistoryResourceSets,
  proof: OtherBaselines,
  history: string,
  collect: (manifest: HistoryResourceSet) => boolean,
  check: () => void
) {
  // 末端的清单不覆盖祖先自己的清单，按独立回放的实际工作量计入预算。
  let bytes = 0,
    versions = 0,
    processed = 0;
  const archived = new Map<string, ArchivedInput>();
  for (const id of proof.versions) {
    if (++processed % 16 === 0) {
      await setImmediate();
      check();
    }
    const { head, chain, manifest } = resources.verifyIdentity(id, history);
    for (const part of chain) bytes += part.state?.byteLength ?? 0;
    versions += chain.length;
    checkHistoryResourceBudget(versions, bytes);
    if (chain[0].previous_id !== null || !head.state || !manifest.stateHash || !collect(manifest))
      return false;
    const meta = JSON.parse(head.metadata);
    const key = meta.kind === "baseline" ? "base:" + manifest.stateHash : "op:" + meta.operationId;
    archived.set(key, {
      id,
      previous: head.previous_id,
      stateHash: manifest.stateHash,
      payload: createHash("sha256").update(head.state).digest("hex"),
      checkpoint: !!head.checkpoint,
    });
  }
  return cacheHistoryMatches(cache, history, proof.heads, archived);
}

export async function recoverHistoryBaseline(
  runtime: ContentSessionRuntime,
  db: Database.Database,
  session: RuntimeSession,
  document: string,
  checkpoint: ContentDocumentState,
  prefix: ReturnType<typeof historyCachePrefix>,
  check: () => void,
  proof: OtherBaselines,
  stamp: string,
  backup: Database.Database,
  migrated?: ReadonlyMap<string, string>
) {
  const source = session.info.source;
  if (
    !source ||
    source.contentDocumentId !== document ||
    localContentHistoryId(source) !== prefix.history
  )
    return false;
  const { contentId } = source;
  const repository = runtime.storage.source(db, source.databaseName, contentId);
  const cache = runtime.store.db;
  const cacheStamp = historyRecoveryStamp(cache);
  const state = Buffer.from(checkpoint.state);
  // 只使用本次启用已校验的备份。旧历史不证明现稿，备份须能独立还原同一份原件。
  const backupStamp = historyRecoveryStamp(backup);
  const saved = backup
    .prepare(`SELECT 1 FROM library_identity l
    JOIN content_documents d ON d.content_id=?
    JOIN contents c ON c.id=d.content_id
    WHERE l.id=1 AND l.source_id=? AND d.document_id=? AND c.create_time=?`)
    .get(contentId, source.librarySourceId, document, source.contentCreatedAt);
  if (!saved || !historyCheckpointCurrent(backup, contentId, document, checkpoint.hash))
    return false;
  const originalState = ContentDocumentStateTable.read(backup, contentId);
  if (!originalState || !state.equals(originalState.state)) return false;
  const inputs = () => historyRecoveryInputs(db, cache, document, contentId, prefix);
  const original = inputs();
  if (historyRecoveryStamp(db) !== stamp || historyRecoveryStamp(cache) !== cacheStamp)
    return false;
  const resourceIds = new Set<string>();
  const collect = (manifest: HistoryResourceSet) => {
    for (const id of manifest.resources) resourceIds.add(id);
    // 旧路径只在本次迁移已为它准备了可用原件时接受。缺件描述不能证明文件存在。
    for (const hash of manifest.unresolved) {
      const id = migrated?.get(hash);
      if (!id) return false;
      resourceIds.add(id);
    }
    return true;
  };
  const unchanged = () => {
    check();
    const head = repository.head();
    return (
      initialContentBackup(db) === backup &&
      historyRecoveryStamp(backup) === backupStamp &&
      ((historyRecoveryStamp(db) === stamp && historyRecoveryStamp(cache) === cacheStamp) ||
        inputs() === original) &&
      resourcesReady(db, resourceIds) &&
      head?.documentId === document &&
      head.librarySourceId === source.librarySourceId &&
      head.createdAt === source.contentCreatedAt &&
      !repository.shared() &&
      historyCheckpointCurrent(db, contentId, document, checkpoint.hash) &&
      session.info.mode === "local" &&
      session.info.source === source &&
      runtime.sessions.get(prefix.session) === session &&
      !session.info.pending &&
      !session.cacheWriteFailed &&
      !session.projectionDirty &&
      !session.agentEditCount &&
      !runtime.projecting.has(session) &&
      !runtime.contentState.hasPendingDrafts(prefix.session) &&
      historyCachePrefix(cache, prefix.session, prefix.history).stamp === prefix.stamp &&
      state.equals(ContentDocumentStateTable.capture(session.doc).state)
    );
  };
  if (!unchanged()) return false;
  // 不能把被退役、悬空或成环而未出现在末端回放中的版本当成已核验的旧分支。
  const count = db
    .prepare("SELECT count(*) FROM content_history_versions WHERE document_id=?")
    .pluck()
    .get(document);
  if (
    count !== proof.versions.size ||
    db
      .prepare("SELECT 1 FROM content_history_retirements WHERE document_id=? LIMIT 1")
      .get(document)
  )
    return false;
  const cached = readContentCacheDocument(cache, prefix.session);
  try {
    const binding = cached.info.source;
    if (
      cached.info.mode !== "local" ||
      binding?.contentId !== contentId ||
      binding.databaseName !== source.databaseName ||
      binding.contentCreatedAt !== source.contentCreatedAt ||
      localContentHistoryId(binding) !== prefix.history ||
      !state.equals(ContentDocumentStateTable.capture(cached.doc).state)
    )
      return false;
  } finally {
    cached.doc.destroy();
  }
  const resources = new HistoryResourceSets(db);
  if (!(await verifyOlderVersions(cache, resources, proof, prefix.history, collect, check)))
    return false;
  const metadata = JSON.stringify({
    kind: "baseline",
    operationId: "baseline:" + randomUUID(),
    time: Date.now(),
    actorId: "",
    actorName: "",
  });
  const key = "observed-base:" + JSON.stringify([prefix.history, checkpoint.hash, metadata]);
  const entry: HistoryResourceVersion = {
    id: JSON.stringify([document, key]),
    document_id: document,
    version_key: key,
    previous_id: null,
    target_id: null,
    checkpoint: 1,
    retired: 0,
    state,
    metadata,
  };
  const manifest = resources.recoveryManifest(entry);
  if (manifest.stateHash !== checkpoint.hash || !collect(manifest)) return false;
  activationDiagnostics()?.at("history-recover-baseline");
  const install = db.transaction(() => {
    if (!unchanged()) return false;
    resources.insertCheckpoint(entry, manifest);
    const verified = resources.replayVerified(entry.id, prefix.history);
    try {
      if (verified.hash !== checkpoint.hash || !state.equals(Y.encodeStateAsUpdate(verified.doc)))
        throw new Error(
          "REPLICA_CONTENT_HISTORY_HASH_MISMATCH: 正文历史与当前状态不一致，原输入保留"
        );
    } finally {
      verified.doc.destroy();
    }
    check();
    return true;
  });
  return cache.transaction(() => install.immediate()).immediate();
}
