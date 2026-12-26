import {
  canonicalJson,
  readLogicalRows,
  readReplicaCheckpointIdentity,
  referenceKey,
  type LogicalRow,
} from "@tau/db-schema/replication";
import { Buffer, isReplicaBytes } from "./bytes";
import { createHash } from "./crypto";
import { sameLogicalRow } from "./installation-scope";
import type { ReplicaStore } from "./store";

export interface LocalReplayPrefix {
  readonly rows: ReadonlyMap<string, LogicalRow>;
  readonly current: ReadonlySet<string>;
  readonly clock: bigint;
}

export const localReplayLimit = 6 * 1024 * 1024;

// 仅复用已通过整库重放的同一映像。后段也参与证明，迟到删除可能改变旧裁决。
function evidence(store: ReplicaStore, body: string, version: readonly string[]) {
  const { db } = store.driver;
  const hash = createHash("sha256");
  hash.update(
    canonicalJson([
      store.profile.hash,
      store.previousProfiles.map(profile => profile.hash).sort(),
      store.limits,
      readReplicaCheckpointIdentity(
        db
          .prepare("SELECT checkpoint FROM replica_state WHERE id='main'")
          .pluck()
          .get() as Uint8Array
      ),
      store.protocolEpoch ?? null,
      version,
      store.configuration.actor,
      store.configuration.source,
      store.configuration.epoch,
    ])
  );
  hash.update(body);
  for (const sql of [
    "SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type,name",
    "SELECT source_id,epoch,actor_id,profile_hash,next_sequence,lamport,materialized FROM replica_state",
    "SELECT * FROM replica_schema_versions ORDER BY profile_hash",
    "SELECT * FROM replica_reference_basis",
    "SELECT * FROM replica_row_origins ORDER BY id",
    "SELECT * FROM replica_rows ORDER BY id",
    "SELECT * FROM replica_identity ORDER BY id",
    "SELECT * FROM replica_events ORDER BY rowid",
    "SELECT * FROM replica_applications ORDER BY event_id",
    "SELECT * FROM replica_publications ORDER BY id",
    "SELECT * FROM replica_publication_members ORDER BY event_id",
    "SELECT * FROM replica_field_objects ORDER BY kind,hash",
    "SELECT * FROM replica_payload_chunks ORDER BY hash",
  ]) {
    hash.update(sql);
    for (const row of db.prepare(sql).safeIntegers().iterate() as Iterable<
      Record<string, unknown>
    >) {
      for (const value of Object.values(row)) {
        if (isReplicaBytes(value)) hash.update("b" + value.byteLength + ":").update(value);
        else if (typeof value === "string") hash.update("s" + value.length + ":").update(value);
        else hash.update(value === null ? "n" : "i" + String(value) + ":");
      }
    }
  }
  return hash.digest("hex");
}

export function settledReplay(store: ReplicaStore) {
  return !store.driver.db
    .prepare(`SELECT 1 FROM replica_events e
    LEFT JOIN replica_applications a ON a.event_id=e.id WHERE e.equivocated OR a.status IS NOT 'applied'
    UNION ALL SELECT 1 FROM replica_capture_batches
    UNION ALL SELECT 1 FROM replica_capture_parts
    UNION ALL SELECT 1 FROM replica_publication_pending
    UNION ALL SELECT 1 FROM replica_publication_disputes
    UNION ALL SELECT 1 FROM replica_unknown_state
    UNION ALL SELECT 1 FROM replica_inbox WHERE status='received' LIMIT 1`)
    .get();
}

// 与原基线相同的行继续取原件，与当前行相同的只存地址。只有中间版本需另存正文。
export function encodeLocalReplay(
  store: ReplicaStore,
  clock: bigint,
  rows: readonly LogicalRow[],
  base: readonly LogicalRow[],
  current: readonly LogicalRow[],
  version: readonly string[]
) {
  const original = new Map(base.map(row => [referenceKey(row.ref), row]));
  const latest = new Map(current.map(row => [referenceKey(row.ref), row]));
  const changes: string[] = [];
  let bytes = 0;
  for (const row of rows) {
    const key = referenceKey(row.ref);
    const prior = original.get(key);
    if (prior && sameLogicalRow(prior, row)) continue;
    const now = latest.get(key);
    const value = JSON.stringify(now && sameLogicalRow(now, row) ? key : row);
    bytes += Buffer.byteLength(value) + 1;
    if (bytes > localReplayLimit - 128) return;
    changes.push(value);
  }
  const body = '["1","' + clock + '",[' + changes.join(",") + "]]";
  return evidence(store, body, version) + body;
}

export function readLocalReplay(
  store: ReplicaStore,
  cache: string,
  semantics: readonly string[]
): LocalReplayPrefix | undefined {
  if (
    cache.length > localReplayLimit ||
    Buffer.byteLength(cache) > localReplayLimit ||
    !settledReplay(store)
  )
    return;
  const body = cache.slice(64);
  if (evidence(store, body, semantics) !== cache.slice(0, 64)) return;
  const [version, boundary, changes] = JSON.parse(body);
  if (version !== "1" || !Array.isArray(changes)) return;
  const clock = BigInt(boundary);
  const current = new Set<string>();
  const rows = new Map<string, LogicalRow>();
  for (const entry of changes) {
    if (typeof entry === "string") current.add(entry);
    else {
      const [row] = readLogicalRows([entry], store.profile);
      rows.set(referenceKey(row.ref), row);
    }
  }
  return { rows, current, clock };
}
