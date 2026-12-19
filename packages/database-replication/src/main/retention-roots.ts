import { readDocumentIdentity, readDocumentState } from "@tau/collaboration";
import { replicaWork } from "../diagnostics";
import { isReplicaBytes } from "../bytes";
import { replicaResourceFactSql } from "../resource-facts";
import type Database from "better-sqlite3";
import type { MainReplicaStorage } from "@tau/db-schema/main-replication";
import { inspectNodeDocumentResources } from "@tau/collaboration";
import {
  canonicalJson,
  readResourceMaterial,
  resourceReferenceId,
  resourceValueReference,
  type RowReference,
} from "@tau/db-schema/replication";
import * as Y from "yjs";
import type { ReplicaRootContributor } from "../retention-roots";
import { bytesHash } from "../objects";
import { pendingContentHistorySql } from "./content-publication";
import { recoveryResourceRoots } from "./recovery-resource-roots";

// 只复用成功解析的不可变状态，不记住现场持有、删除资格或损坏结果。
interface DocumentProof {
  hash: string;
  documentId?: string;
  resources?: ReturnType<typeof inspectNodeDocumentResources<string>>;
}
const verifiedStates = new Map<string, { proof: DocumentProof; bytes: number }>();
let retainedBytes = 0;
export function verifiedDocumentId(stored: Uint8Array, expected: string) {
  return documentProof(stored, expected, "identity").documentId;
}

function documentProof(
  stored: Uint8Array,
  expected: string,
  purpose: "identity" | "resources",
  database?: Database.Database
) {
  if (!isReplicaBytes(stored)) throw new Error("REPLICA_ROOTS_INVALID");
  const key = bytesHash(stored);
  const known = verifiedStates.get(key);
  const proof = known?.proof ?? { hash: expected };
  if (proof.hash !== expected) throw new Error("REPLICA_ROOTS_INVALID");
  if (known && (purpose === "resources" ? proof.resources : proof.documentId)) return proof;
  if (database) replicaWork(database).resourceStateReplays++;
  const state = readDocumentState(stored);
  if ((state === stored ? key : bytesHash(state)) !== expected)
    throw new Error("REPLICA_ROOTS_INVALID");
  const doc = new Y.Doc({ gc: false });
  try {
    Y.applyUpdate(doc, state);
    if (doc.store.pendingStructs || doc.store.pendingDs) throw new Error("REPLICA_ROOTS_INVALID");
    if (purpose === "resources")
      proof.resources = inspectNodeDocumentResources(doc, bytesHash, "retention");
    else proof.documentId = readDocumentIdentity(doc).documentId;
  } finally {
    doc.destroy();
  }
  const bytes =
    512 +
    (proof.documentId?.length ?? 0) * 2 +
    ((proof.resources?.resources.length ?? 0) + (proof.resources?.unresolved.length ?? 0)) * 160;
  if (known) {
    verifiedStates.delete(key);
    retainedBytes -= known.bytes;
  }
  // 大范围巡视不应逐项驱逐下一轮仍要用的摘要。
  if (retainedBytes + bytes <= 4 * 1024 * 1024) {
    retainedBytes += bytes;
    verifiedStates.set(key, { proof, bytes });
  }
  return proof;
}

export interface MainReplicaRootPorts {
  readonly resources?: () => { readonly complete: boolean; readonly ids: Iterable<string> };
  readonly content?: ReplicaRootContributor;
}

function resourceId(ref: RowReference): string {
  const key = JSON.parse(ref.key),
    value = key?.[0]?.[1]?.values?.[0]?.value;
  const id = resourceReferenceId(`tau-resource:${String(value)}`);
  if (canonicalJson(ref) !== canonicalJson(resourceValueReference(`tau-resource:${id}`).target))
    throw new Error("REPLICA_ROOTS_INVALID");
  return id;
}

/** 本机物化副本保守持有原件；正文缓存与资源活动须由各端证明完整。 */
export function mainReplicaRootContributor(
  types: readonly MainReplicaStorage[],
  ports: MainReplicaRootPorts
): ReplicaRootContributor {
  const contains = (db: Database.Database, ref: RowReference) => {
    const id = resourceId(ref),
      raw = db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck().get(id);
    if (typeof raw !== "string") return false;
    return readResourceMaterial(JSON.parse(raw), bytesHash).rootHash === id;
  };
  return {
    contains,
    recoveryResources: recoveryResourceRoots,
    facts: (db, handler) =>
      ports.content?.facts?.(db, handler) ?? { complete: false, identities: [] },
    read(db) {
      const roots = new Map<string, RowReference>();
      const keep = (reference: string) => {
        const target = resourceValueReference(reference).target;
        roots.set(canonicalJson(target), target);
      };
      const pins = ports.resources?.();
      let complete = pins?.complete === true;
      if (pins) for (const id of pins.ids) keep(`tau-resource:${id}`);
      const cached = db
        .prepare(
          `SELECT b.id FROM resource_blobs b WHERE EXISTS(SELECT 1 FROM resource_local_files f WHERE f.blob_id=b.id) OR NOT ${replicaResourceFactSql(db, "b.id")}`
        )
        .pluck()
        .iterate();
      for (const id of cached) {
        if (typeof id !== "string") throw new Error("REPLICA_ROOTS_INVALID");
        keep(`tau-resource:${id}`);
      }
      if (types.includes("content")) {
        if (
          db.prepare("SELECT 1 FROM content_document_intents LIMIT 1").get() ||
          db
            .prepare(`SELECT 1 FROM content_documents d WHERE ${pendingContentHistorySql} LIMIT 1`)
            .get() ||
          db
            .prepare(
              "SELECT 1 FROM content_history_versions v WHERE json_extract(v.metadata,'$.kind')='edit' AND json_extract(v.metadata,'$.sealed') IS NOT 1 LIMIT 1"
            )
            .get()
        )
          complete = false;
        const states = db
          .prepare("SELECT state,state_hash FROM content_document_states")
          .iterate() as Iterable<{ state: Uint8Array; state_hash: string }>;
        for (const { state: stored, state_hash } of states) {
          const { resources } = documentProof(stored, state_hash, "resources", db);
          if (!resources) throw new Error("REPLICA_ROOTS_INVALID");
          if (resources.unresolved.length) complete = false;
          for (const id of resources.resources) keep(`tau-resource:${id}`);
        }
        const hot = ports.content?.read(db);
        complete &&= hot?.complete === true;
        if (hot)
          for (const ref of hot.roots) {
            resourceId(ref);
            roots.set(canonicalJson(ref), ref);
          }
      }
      return { complete, roots: roots.values() };
    },
  };
}
