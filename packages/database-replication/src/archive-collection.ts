import {
  canonicalJson,
  decodeReplicaPeerRecord,
  readObject,
  replicaVectorCovers,
} from "@tau/db-schema/replication";
import type Database from "better-sqlite3";
import { readReplicaArchiveState, type ReplicaArchiveState } from "./archive-coordinator";
import { invalidArchive } from "./archive-pages";
import { Buffer, decodeUtf8 } from "./bytes";
import { readReplicaFields, replicaFieldStorage } from "./large-field";
import { packetChunks, readPacket } from "./packet-storage";
import { readReplicaRowWitness } from "./row-witness";
import type { ReplicaStore } from "./store";

export const REPLICA_ARCHIVE_COLLECTION_TABLES = [
  "replica_state",
  "replica_payload_chunks",
  "replica_field_objects",
  "replica_row_origins",
  "replica_peer_records",
] as const;

function collectPayloads(db: Database.Database, check: () => void) {
  const storage = replicaFieldStorage(db);
  const keep = new Set<string>();
  const frames = db
    .prepare("SELECT payload FROM replica_events UNION ALL SELECT payload FROM replica_inbox")
    .pluck();
  for (const input of frames.iterate() as Iterable<Uint8Array>) {
    check();
    for (const chunk of packetChunks(input)) keep.add(chunk);
    readReplicaFields(readPacket(db, input), (kind, hash) => {
      keep.add(kind + hash);
      return storage.get(kind, hash);
    });
  }
  const chunks = db.prepare("DELETE FROM replica_payload_chunks WHERE hash=?");
  const fields = db.prepare("DELETE FROM replica_field_objects WHERE hash=? AND kind=?");
  // 只分页读取摘要。不能在活跃的同连接游标内删行。
  for (const kind of ["", "roots", "pages", "chunks"]) {
    const next = db
      .prepare(
        kind
          ? "SELECT hash FROM replica_field_objects WHERE kind=? AND hash>? ORDER BY hash LIMIT 512"
          : "SELECT hash FROM replica_payload_chunks WHERE hash>? ORDER BY hash LIMIT 512"
      )
      .pluck();
    let after: Uint8Array = Buffer.alloc(0);
    for (;;) {
      check();
      const page = (kind ? next.all(kind, after) : next.all(after)) as Uint8Array[];
      for (const hash of page) {
        after = hash;
        if (keep.has(kind + Buffer.from(hash).toString("hex"))) continue;
        if (kind) fields.run(hash, kind);
        else chunks.run(hash);
      }
      if (page.length < 512) break;
    }
  }
}
function collectOrigins(db: Database.Database) {
  const keep = new Set<number>();
  for (const column of ["baseline", "materialized"]) {
    const records = db
      .prepare(`SELECT ${column} FROM replica_rows WHERE substr(${column},1,2)=x'5457'`)
      .pluck();
    for (const bytes of records.iterate() as Iterable<Uint8Array>) {
      const row = readReplicaRowWitness(bytes);
      if (!row) invalidArchive();
      keep.add(row.origin);
    }
  }
  const remove = db.prepare("DELETE FROM replica_row_origins WHERE id=?");
  for (const id of db.prepare("SELECT id FROM replica_row_origins").pluck().all() as bigint[])
    if (!keep.has(Number(id))) remove.run(id);
}

function collectPeers(store: ReplicaStore, check: () => void) {
  const view = store.peerView("maintenance");
  if (!view.verified || view.localPending) return;
  const { db } = store.driver;
  const remove = db.prepare("DELETE FROM replica_peer_records WHERE digest=?");
  const earlier = db
    .prepare(
      "SELECT sequence,digest,payload FROM replica_peer_records WHERE issuer_id=? AND sequence<? AND status='known' AND kind='watermark' AND published=1 ORDER BY sequence DESC LIMIT 256"
    )
    .safeIntegers();
  for (const peer of view.devices) {
    const latest = peer.watermark;
    if (!latest?.settled) continue;
    let before = BigInt(latest.sequence);
    for (;;) {
      check();
      const page = earlier.all(peer.actor, before) as {
        sequence: bigint;
        digest: string;
        payload: Uint8Array;
      }[];
      for (const row of page) {
        before = row.sequence;
        const old = decodeReplicaPeerRecord(row.payload);
        if (
          old.kind === "watermark" &&
          old.issuer === peer.actor &&
          old.checkpoint === latest.checkpoint &&
          old.protocolEpoch === latest.protocolEpoch &&
          replicaVectorCovers(latest.applied, old.applied)
        )
          remove.run(row.digest);
      }
      if (page.length < 256) break;
    }
  }
}

export async function collectReplicaArchive({
  store,
  state,
  check,
}: {
  store: ReplicaStore;
  state: ReplicaArchiveState;
  check(): void;
}): Promise<boolean> {
  const boundary = store.archiveStart();
  const db = store.driver.db;
  if (!boundary || boundary.cleaned || db.inTransaction || !store.peerPosition().settled)
    return false;
  const { actor, epoch, source } = store.configuration;
  const current = readReplicaArchiveState(state, {
    source,
    epoch,
    protocolEpoch: store.protocolEpoch ?? 1,
    profile:
      store.previousProfiles.find(profile => profile.hash === state.profile)?.hash ??
      store.profile.hash,
    checkpoint: store.publicationCheckpointHeader().id,
    schemaRevision: state.schemaRevision,
  });
  if (
    !current.committed ||
    current.parent !== boundary.root ||
    current.target !== boundary.target ||
    !current.members.includes(actor) ||
    canonicalJson(current.covered) !== canonicalJson(boundary.covered)
  )
    return false;
  check();
  store.assertOriginalReplay();
  try {
    db.transaction(() => {
      collectPayloads(db, check);
      collectOrigins(db);
      collectPeers(store, check);
      const raw = db
        .prepare("SELECT checkpoint FROM replica_state WHERE id='main'")
        .pluck()
        .get() as Uint8Array;
      const header = readObject(JSON.parse(decodeUtf8(raw)));
      if (canonicalJson(header.archive) !== canonicalJson(boundary)) invalidArchive();
      db.prepare("UPDATE replica_state SET revision=revision+1,checkpoint=? WHERE id='main'").run(
        Buffer.from(canonicalJson({ ...header, archive: { ...boundary, cleaned: true } }))
      );
      store.assertOriginalReplay();
      check();
    }).immediate();
  } finally {
    store.resetArchivePlanning();
  }
  return true;
}
