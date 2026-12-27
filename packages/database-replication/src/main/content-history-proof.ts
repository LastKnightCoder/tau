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

export interface HistoryProofDiagnostics {
  detail: Record<string, number | boolean>;
  replayError?: Error;
  // 完整状态仅供本机只读试算，不进入反馈明细。
  mismatch?: { state: Uint8Array; hash: string };
}

// 只在旧身份没有单一匹配清单时核验。取全部已封口分支，禁止挑选子集拼出目标。
export function mergedHistoryProof(
  db: Database.Database,
  document: string,
  candidate: Y.Doc,
  hash: string,
  diagnostics?: HistoryProofDiagnostics
): string[] | undefined {
  const heads = db
    .prepare(`SELECT v.id FROM content_history_versions v
    JOIN content_history_resources r ON r.version_id=v.id
    WHERE v.document_id=? AND v.retired=0 AND v.state IS NOT NULL
      AND v.id NOT IN (SELECT child.previous_id FROM content_history_versions child
        JOIN content_history_resources c ON c.version_id=child.id
        WHERE child.document_id=? AND child.previous_id IS NOT NULL AND child.retired=0)
    ORDER BY v.id LIMIT ?`)
    .pluck()
    .all(document, document, maxBranches + 1) as string[];
  const detail = diagnostics?.detail;
  if (detail) detail.mergeHeads = heads.length;
  if (heads.length < 2 || heads.length > maxBranches) return;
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
  const merged = new Y.Doc({ gc: false });
  try {
    for (const [index, id] of heads.entries()) {
      if (detail) detail.mergeBranch = index + 1;
      const head = load(id);
      if (!head) return;
      const chain = historyResourceChain(head, load);
      const branch = replayHistoryResourceChain(head, chain);
      try {
        const current = readDocumentIdentity(branch);
        if (
          current.documentId !== identity.documentId ||
          current.baselineId !== identity.baselineId ||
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
        Y.applyUpdate(merged, update);
        if (detail) detail.mergeVerified = index + 1;
      } finally {
        branch.destroy();
      }
    }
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
      if (diagnostics) diagnostics.mismatch = { state: reconstructed, hash: digest };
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
      if (diagnostics) diagnostics.replayError = error;
      return;
    }
    throw error;
  } finally {
    merged.destroy();
  }
}
