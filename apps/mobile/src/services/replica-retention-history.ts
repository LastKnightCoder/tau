import { NODE_DOCUMENT_VERSION, readDocumentIdentity } from "@tau/collaboration";
import { decodeReplicaHistoryPayload } from "@tau/collaboration/replication";
import { canonicalJson, readObject, readText } from "@tau/db-schema/replication";
import type { ContentCacheHistoryVersion } from "@tau/database-replication/main/content-cache-roots";
import type { ReplicaDriver } from "@tau/database-replication/driver";
import { bytesHash } from "@tau/database-replication/transport";
import * as Y from "yjs";

type Database = ReplicaDriver["db"];

function historyScope(cache: string) {
  const scope: unknown = JSON.parse(cache);
  if (!Array.isArray(scope) || scope.length !== 2 || canonicalJson(scope) !== cache)
    throw new Error("REPLICA_ROOTS_INVALID: 本机历史来源无效");
  return { source: readText(scope[0]), document: readText(scope[1]) };
}

// 与原生 mobile_baseline_proof 一致，旧会话别名没有摘要时须由同库同正文的独立原件作证。
function hasOriginalBaseline(main: Database, document: string, state: Uint8Array) {
  const digest = bytesHash(state),
    key = "base:" + digest,
    id = canonicalJson([document, key]);
  const archived = main
    .prepare(
      `SELECT state,payload_codec,metadata,
        document_id=? AND version_key=? AND checkpoint=1 AND retired=0
        AND previous_id IS NULL AND target_id IS NULL AS valid
       FROM content_history_versions WHERE id=?`
    )
    .get(document, key, id) as
    | { state: Uint8Array | null; payload_codec: string; metadata: string; valid: number | bigint }
    | undefined;
  if (archived) {
    if (!archived.valid || !archived.state) return false;
    const metadata = readObject(JSON.parse(archived.metadata));
    if (
      metadata.kind !== "baseline" ||
      (metadata.stateHash !== undefined && metadata.stateHash !== digest)
    )
      return false;
    const bytes = decodeReplicaHistoryPayload(archived.payload_codec, archived.state);
    return bytes.length === state.length && bytes.every((byte, i) => byte === state[i]);
  }
  const sequence = main
    .prepare(
      `SELECT sequence FROM document_history_entries
       WHERE document_id=? AND revision=? AND sequence=checkpoint AND byte_count=?
         AND json_extract(metadata,'$.kind')='baseline'
         AND NOT EXISTS(SELECT 1 FROM content_history_retirements WHERE version_id=?)
       ORDER BY sequence LIMIT 1`
    )
    .pluck()
    .get(document, digest, state.length, id);
  if (typeof sequence !== "number" && typeof sequence !== "bigint") return false;
  let offset = 0,
    next = 0;
  for (const part of main
    .prepare(
      "SELECT part,state FROM document_history_payloads WHERE document_id=? AND sequence=? ORDER BY part"
    )
    .iterate(document, sequence) as Iterable<{ part: number | bigint; state: Uint8Array }>) {
    if (
      Number(part.part) !== next++ ||
      !(part.state instanceof Uint8Array) ||
      !part.state.length ||
      !part.state.every((byte, i) => byte === state[offset + i])
    )
      return false;
    offset += part.state.length;
  }
  return offset === state.length;
}

/** 沿原生缓存的检查点链逐版本读取，借用的文档只在本次迭代内有效。 */
export function* mobileReplicaHistoryDocuments(db: Database, main: Database): Generator<Y.Doc> {
  let document: string | undefined,
    activeSource: string | undefined,
    scope: ReturnType<typeof historyScope> | undefined,
    identity: ReturnType<typeof readDocumentIdentity> | undefined,
    sequence = -1,
    checkpoint = -1;
  let doc: Y.Doc | undefined;
  try {
    for (const row of db
      .prepare(
        "SELECT document_id,sequence,operation_id,baseline_id,checkpoint,metadata,state FROM local_content_history ORDER BY document_id,sequence"
      )
      .iterate() as Iterable<{
      document_id: string;
      sequence: number | bigint;
      operation_id: string;
      baseline_id: string;
      checkpoint: number | bigint;
      metadata: string;
      state: Uint8Array;
    }>) {
      const at = Number(row.sequence),
        base = Number(row.checkpoint),
        metadata = readObject(JSON.parse(row.metadata)),
        baseline = metadata.kind === "baseline";
      if (
        typeof row.document_id !== "string" ||
        !row.document_id ||
        typeof row.baseline_id !== "string" ||
        !row.baseline_id ||
        typeof row.operation_id !== "string" ||
        !row.operation_id ||
        metadata.operationId !== row.operation_id ||
        metadata.sequence !== at ||
        typeof metadata.kind !== "string" ||
        (!baseline && !["edit", "restore", "undo"].includes(metadata.kind)) ||
        (baseline && (base !== at || row.operation_id !== `baseline:${at}`)) ||
        (typeof row.sequence !== "number" && typeof row.sequence !== "bigint") ||
        (typeof row.checkpoint !== "number" && typeof row.checkpoint !== "bigint") ||
        !Number.isSafeInteger(at) ||
        !Number.isSafeInteger(base) ||
        at < 0 ||
        base < 0 ||
        base > at ||
        !(row.state instanceof Uint8Array) ||
        !row.state.length
      )
        throw new Error("REPLICA_ROOTS_INVALID: 本机历史输入无效");
      if (metadata.stateHash !== undefined && metadata.stateHash !== bytesHash(row.state))
        throw new Error("REPLICA_ROOTS_INVALID: 本机历史摘要不符");
      const changed = document !== row.document_id;
      if (changed) {
        scope = historyScope(row.document_id);
        sequence = -1;
        checkpoint = -1;
        identity = undefined;
      }
      if (
        !scope ||
        at !== sequence + 1 ||
        (base !== at && base !== checkpoint) ||
        (!baseline && identity?.baselineId !== row.baseline_id)
      )
        throw new Error("REPLICA_ROOTS_INVALID: 本机历史检查点链不完整");
      if (base === at) {
        doc?.destroy();
        doc = new Y.Doc({ gc: false });
      }
      if (!doc) throw new Error("REPLICA_ROOTS_INVALID: 本机历史缺少检查点");
      Y.applyUpdate(doc, row.state);
      if (doc.store.pendingDs || doc.store.pendingStructs)
        throw new Error("REPLICA_ROOTS_INVALID: 本机历史缺少结构依赖");
      const current = readDocumentIdentity(doc);
      if (current.version !== NODE_DOCUMENT_VERSION || current.baselineId !== row.baseline_id)
        throw new Error("REPLICA_ROOTS_INVALID: 本机历史基线不匹配");
      if (baseline) {
        if (current.documentId !== scope.document) {
          if (!/^local:[a-f0-9]{64}$/.test(current.documentId))
            throw new Error("REPLICA_ROOTS_INVALID: 本机历史缺少正文归属证明");
          if (metadata.stateHash === undefined) {
            // 各库共用缓存。异库历史仍逐版保留附件，只有当前库能核对自身原始基线。
            activeSource ??= readText(
              main.prepare("SELECT source_id FROM library_identity WHERE id=1").pluck().get()
            );
            if (
              activeSource === scope.source &&
              !hasOriginalBaseline(main, scope.document, row.state)
            )
              throw new Error("REPLICA_ROOTS_INVALID: 本机历史缺少正文归属证明");
          }
        }
        identity = current;
      } else if (identity?.documentId !== current.documentId || identity.epoch !== current.epoch)
        throw new Error("REPLICA_ROOTS_INVALID: 本机历史不能更换正文身份");
      document = row.document_id;
      sequence = at;
      checkpoint = base;
      yield doc;
    }
  } finally {
    doc?.destroy();
  }
}

export function* mobileReplicaHistoryVersions(
  db: ReplicaDriver["db"]
): Generator<ContentCacheHistoryVersion> {
  for (const row of db
    .prepare(
      "SELECT document_id,sequence,operation_id,baseline_id,metadata FROM local_content_history ORDER BY document_id,sequence"
    )
    .iterate() as Iterable<{
    document_id: string;
    sequence: number | bigint;
    operation_id: string;
    baseline_id: string;
    metadata: string;
  }>) {
    const { stateHash } = JSON.parse(row.metadata) as { stateHash?: string };
    yield {
      cache: row.document_id,
      sequence: row.sequence,
      operation: row.operation_id,
      metadata: row.metadata,
      baselineKeys: [
        ...(stateHash
          ? [`observed-base:${JSON.stringify([row.document_id, stateHash, row.metadata])}`]
          : []),
        `observed-mobile-base:${JSON.stringify([row.document_id, row.baseline_id, row.metadata])}`,
        `mobile-base:${row.baseline_id}`,
      ],
    };
  }
}
