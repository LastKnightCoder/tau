import type Database from "better-sqlite3";
import * as Y from "yjs";
import {
  HistoryBaselineRequired,
  historyResourceChain,
  historyResourcePayloadHash,
  inspectNodeDocumentResources,
  readDocumentIdentity,
  replayHistoryResourceChain,
  type HistoryResourceVersion,
} from "@tau/collaboration";
import { decodeReplicaHistoryPayload } from "@tau/collaboration/replication";
import { canonicalJson, readHistoryResourceSet } from "@tau/db-schema/replication";
import { bytesHash } from "../objects";

const maxBranches = 32;
const maxBytes = 64 * 1024 * 1024;

export interface HistoryProofInspection {
  detail: Record<string, number | boolean>;
  heads?: string[];
  replayError?: Error;
  inspectOtherBaselines?: boolean;
  otherBaselines?: { heads: string[]; versions: Set<string> };
  // 仅在所有分支均已核验后交给本机恢复流程，原件和版本标识不进入反馈明细。
  mismatch?: { state: Uint8Array; hash: string; currentHeads: string[] };
}

// 旧会话重建会更换基线。逐条核验全部末端，仅合并当前基线的全部分支。
export function mergedHistoryProof(
  db: Database.Database,
  document: string,
  candidate: Y.Doc,
  hash: string,
  inspection?: HistoryProofInspection
): string[] | undefined {
  const heads = db
    .prepare(`SELECT v.id FROM content_history_versions v
    WHERE v.document_id=? AND v.retired=0
      AND v.id NOT IN (SELECT child.previous_id FROM content_history_versions child
        WHERE child.document_id=? AND child.previous_id IS NOT NULL AND child.retired=0)
    ORDER BY v.id LIMIT ?`)
    .pluck()
    .all(document, document, maxBranches + 1) as string[];
  const detail = inspection?.detail;
  if (inspection) {
    inspection.heads = heads;
    inspection.detail.mergeHeads = heads.length;
  }
  if (
    !heads.length ||
    (heads.length === 1 && !inspection?.inspectOtherBaselines) ||
    heads.length > maxBranches
  )
    return;
  const covered = inspection?.inspectOtherBaselines ? new Set<string>() : undefined;
  const read = db
    .prepare(`SELECT id,document_id,version_key,previous_id,target_id,checkpoint,
    metadata,state,payload_codec,retired FROM content_history_versions WHERE id=? AND document_id=?`)
    .safeIntegers(false);
  const manifest = db
    .prepare("SELECT data FROM content_history_resources WHERE version_id=?")
    .pluck();
  let bytes = 0,
    versions = 0;
  const load = (id: string): HistoryResourceVersion | undefined => {
    const row = read.get(id, document) as
      | (HistoryResourceVersion & { payload_codec: string })
      | undefined;
    if (!row?.state || row.retired) {
      if (detail) detail.mergeMissingVersion = true;
      return;
    }
    const state = decodeReplicaHistoryPayload(row.payload_codec, row.state);
    bytes += state.byteLength;
    if (++versions > 8192 || bytes > maxBytes)
      throw new Error("CONTENT_HISTORY_CAPACITY: 正文分支回放超过预算，原件保留");
    const metadata = JSON.parse(row.metadata);
    if (metadata.kind === "edit" && metadata.sealed !== true) {
      if (detail) detail.mergeUnsealed = true;
      return;
    }
    return { ...row, state };
  };
  const identity = readDocumentIdentity(candidate);
  const currentHeads: string[] = [];
  let history: string | undefined;
  const merged = new Y.Doc({ gc: false });
  try {
    for (const [index, id] of heads.entries()) {
      if (detail) detail.mergeBranch = index + 1;
      const head = load(id);
      if (!head) return;
      const chain = historyResourceChain(head, load);
      if (covered) for (const part of chain) covered.add(part.id);
      const branch = replayHistoryResourceChain(head, chain);
      try {
        const root = chain[0].version_key;
        if (root.startsWith("observed-base:")) {
          const [source] = JSON.parse(root.slice("observed-base:".length));
          history ??= db
            .prepare("SELECT json_array(source_id,?) FROM library_identity WHERE id=1")
            .pluck()
            .get(document) as string | undefined;
          if (source !== document && source !== history) {
            if (detail) detail.mergeSourceMatches = false;
            return;
          }
        }
        const current = readDocumentIdentity(branch);
        if (
          current.documentId !== identity.documentId ||
          current.epoch !== identity.epoch ||
          current.version !== identity.version
        ) {
          if (detail) {
            detail.mergeDocumentMatches = current.documentId === identity.documentId;
            detail.mergeBaselineMatches = current.baselineId === identity.baselineId;
            detail.mergeEpochMatches = current.epoch === identity.epoch;
            detail.mergeVersionMatches = current.version === identity.version;
          }
          return;
        }
        const raw = manifest.get(id);
        if (typeof raw !== "string") {
          if (detail) detail.mergeMissingManifest = true;
          return;
        }
        const expected = readHistoryResourceSet(JSON.parse(raw));
        const update = Y.encodeStateAsUpdate(branch);
        bytes += update.length;
        if (bytes > maxBytes)
          throw new Error("CONTENT_HISTORY_CAPACITY: 正文分支合并超过预算，原件保留");
        const actual = {
          ...inspectNodeDocumentResources(branch, bytesHash),
          payloadHash: historyResourcePayloadHash(head, bytesHash),
          stateHash: bytesHash(update),
        };
        actual.unresolved.sort();
        if (canonicalJson(actual) !== canonicalJson(expected)) {
          if (detail) {
            detail.mergeManifestMatches = false;
            detail.mergePayloadMatches = actual.payloadHash === expected.payloadHash;
            detail.mergeStateMatches = actual.stateHash === expected.stateHash;
          }
          return;
        }
        if (current.baselineId === identity.baselineId) {
          currentHeads.push(id);
          Y.applyUpdate(merged, update);
        }
        if (detail) detail.mergeVerified = index + 1;
      } finally {
        branch.destroy();
      }
    }
    if (detail) detail.mergeCurrentHeads = currentHeads.length;
    if (!currentHeads.length) {
      // 只有完整回放成功才能说明缺少当前基线，空结果也可能是超限或历史损坏。
      if (inspection && covered) inspection.otherBaselines = { heads, versions: covered };
      return;
    }
    if (heads.length === 1) return;
    if (merged.store.pendingDs || merged.store.pendingStructs) {
      if (detail) {
        detail.mergePendingDeletes = !!merged.store.pendingDs;
        detail.mergePendingStructs = !!merged.store.pendingStructs;
      }
      return;
    }
    const reconstructed = Y.encodeStateAsUpdate(merged);
    const digest = bytesHash(reconstructed);
    if (detail) detail.mergeHashMatches = digest === hash;
    if (digest !== hash) {
      if (inspection) inspection.mismatch = { state: reconstructed, hash: digest, currentHeads };
      return;
    }
    const target = Y.encodeStateAsUpdate(candidate);
    if (
      target.length !== reconstructed.length ||
      target.some((byte, i) => byte !== reconstructed[i])
    ) {
      if (detail) detail.mergeBytesMatch = false;
      return;
    }
    return heads;
  } catch (error) {
    if (
      error instanceof HistoryBaselineRequired ||
      (error instanceof Error && "historyMismatch" in error)
    ) {
      if (inspection) inspection.replayError = error;
      return;
    }
    throw error;
  } finally {
    merged.destroy();
  }
}
