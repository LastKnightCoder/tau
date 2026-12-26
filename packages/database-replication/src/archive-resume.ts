import { coveredEvent } from "./archive-boundary";
import type { CapturedRow } from "./driver";
import {
  canonicalJson,
  referenceKey,
  replicaVectorCovers,
  wrapReplicaPublicationFrame,
  type LogicalRow,
} from "@tau/db-schema/replication";
import { archiveBasis, downloadArchiveBasis } from "./archive-basis";
import { decodeArchiveRoot } from "./archive-baseline";
import { readReplicaArchiveState, type ReplicaArchiveState } from "./archive-coordinator";
import { archiveRoot, archivePageReader } from "./archive-transfer";
import { invalidArchive } from "./archive-pages";
import { Buffer, encodeUtf8 } from "./bytes";
import { bytesHash } from "./objects";
import { readPacket } from "./packet-storage";
import { encodeStoredRow } from "./row-encoding";
import { ARCHIVE_ROW_STORAGE_FORMAT } from "./rows";
import { ReplicaRowRecords } from "./row-records";
import type { ReplicaStore } from "./store";
import type { ReplicaObjectProvider } from "./transport";

export const REPLICA_ARCHIVE_INSTALL_TABLES = [
  "replica_state",
  "replica_rows",
  "replica_row_origins",
  "replica_rollup_state",
  "replica_rollup_frames",
  "replica_events",
  "replica_inbox",
  "replica_applications",
  "replica_outbox",
  "replica_publications",
  "replica_publication_members",
] as const;

export function checkArchiveDeletion(row: CapturedRow, state: ReplicaArchiveState) {
  const covered = (id: unknown) => typeof id === "string" && coveredEvent(state.covered, id);
  switch (row.table) {
    case "replica_rows":
      if (row.operation !== "update") invalidArchive();
      break;
    case "replica_events":
    case "replica_publication_members":
    case "replica_outbox":
    case "replica_applications":
    case "replica_inbox":
      if (
        row.operation !== "delete" ||
        !covered(row.oldValues[row.table === "replica_inbox" ? 2 : 0]) ||
        (row.table === "replica_inbox" && row.oldValues[3] !== "known") ||
        (row.table === "replica_applications" && row.oldValues[1] !== "applied")
      )
        invalidArchive();
      break;
    case "replica_publications": {
      const raw = row.oldValues[1];
      if (row.operation !== "delete" || typeof raw !== "string") invalidArchive();
      const group = JSON.parse(raw);
      if (!Array.isArray(group.events) || !group.events.length || !group.events.every(covered))
        invalidArchive();
      break;
    }
  }
}

// 保留当前地址、编号和已分配的基线顺序。尾段新建的行仍然没有基线。
function advanceRows(store: ReplicaStore, changes: ReadonlyMap<string, LogicalRow | null>) {
  const db = store.driver.db;
  const records = new ReplicaRowRecords(db);
  let next = records.nextBaseline();
  const original = store.publicationCheckpointHeader();
  const dictionary = encodeUtf8(original.id);
  const promote = db.prepare(
    "UPDATE replica_rows SET baseline=?, materialized=NULL,baseline_order=COALESCE(baseline_order,?) WHERE id=?"
  );
  const set = db.prepare(
    "UPDATE replica_rows SET baseline=?,materialized=COALESCE(materialized,baseline),baseline_order=CASE WHEN ? IS NULL THEN NULL ELSE COALESCE(baseline_order,?) END WHERE id=?"
  );
  for (const page of store.logicalRowPages())
    for (const row of page) {
      const ref = row.ref;
      const value = changes.get(referenceKey(ref));
      const pair = records.pair(ref);
      if (!pair) invalidArchive();
      const id = records.identities.address(ref);
      if (id === undefined) invalidArchive();
      if (value === undefined) {
        if (pair.materialized === null && original.profile === store.profile.hash) continue;
        promote.run(pair.materialized ?? encodeStoredRow(row, dictionary), next++, id);
      } else {
        const bytes = value === null ? null : encodeStoredRow(value, dictionary);
        set.run(bytes, bytes, next++, id);
      }
    }
}

function retirePrefix(store: ReplicaStore, clock: bigint, root: string, compact = false) {
  const db = store.driver.db;
  const key = Buffer.from(root, "hex");
  // 仅承认本机实际核验的前缀。归档还可能包含本机从未收到的尾段。
  const known = db.prepare("INSERT OR IGNORE INTO replica_rollup_frames VALUES(?,?)");
  const previous = store.archiveStart();
  if (previous && !compact)
    db.prepare(
      "INSERT OR IGNORE INTO replica_rollup_frames SELECT ?,encoding_hash FROM replica_rollup_frames WHERE manifest_hash=?"
    ).run(key, Buffer.from(previous.root, "hex"));
  const ids = "SELECT id FROM replica_events WHERE lamport<=?";
  const scratch = store.driver.scratch();
  try {
    scratch.db.exec("CREATE TABLE hashes(hash BLOB PRIMARY KEY) WITHOUT ROWID");
    const remember = scratch.db.prepare("INSERT OR IGNORE INTO hashes VALUES(?)");
    scratch.db.transaction(() => {
      const events = db
        .prepare(`SELECT e.payload,p.manifest FROM replica_events e
 LEFT JOIN replica_publication_members m ON m.event_id=e.id LEFT JOIN replica_publications p ON p.id=m.publication_id WHERE e.lamport<=?`)
        .iterate(clock) as Iterable<{ payload: Uint8Array; manifest: string | null }>;
      for (const event of events) {
        const bytes = readPacket(db, event.payload);
        remember.run(
          Buffer.from(
            bytesHash(event.manifest ? wrapReplicaPublicationFrame(bytes, event.manifest) : bytes),
            "hex"
          )
        );
      }

      for (const hash of db
        .prepare(
          `SELECT encoding_id FROM replica_inbox WHERE event_id IN (${ids}) AND status='known'`
        )
        .pluck()
        .iterate(clock) as Iterable<string>)
        remember.run(Buffer.from(hash, "hex"));
    })();
    for (const hash of scratch.db.prepare("SELECT hash FROM hashes").pluck().iterate())
      known.run(key, hash);
  } finally {
    scratch.close();
  }
  db.prepare("DELETE FROM replica_rollup_frames WHERE manifest_hash<>?").run(key);
  db.exec("DELETE FROM replica_rollup_state");
  for (const table of [
    "replica_publication_members",
    "replica_inbox",
    "replica_outbox",
    "replica_applications",
  ])
    db.prepare(`DELETE FROM ${table} WHERE event_id IN (${ids})`).run(clock);
  db.exec(
    "DELETE FROM replica_publications WHERE NOT EXISTS (SELECT 1 FROM replica_publication_members WHERE publication_id=replica_publications.id)"
  );
  db.prepare("DELETE FROM replica_events WHERE lamport<=?").run(clock);
}

export async function resumeReplicaArchive(input: {
  store: ReplicaStore;
  state: ReplicaArchiveState;
  provider: Pick<ReplicaObjectProvider, "get">;
  check(): void;
}): Promise<boolean> {
  const { store, provider, check } = input;
  const { actor, source, epoch } = store.configuration;
  const state = readReplicaArchiveState(input.state, {
    source,
    epoch,
    protocolEpoch: store.protocolEpoch ?? 1,
    profile: store.profile.hash,
    checkpoint: store.publicationCheckpointHeader().id,
    schemaRevision: input.state.schemaRevision,
  });
  const previous = store.archiveStart();
  if (!state.committed || !state.members.includes(actor) || previous?.root === state.parent)
    return false;
  if (
    previous &&
    (previous.target !== state.target ||
      !replicaVectorCovers(state.covered, previous.covered) ||
      replicaVectorCovers(previous.covered, state.covered))
  )
    invalidArchive();
  const { root, task } = state.committed;
  const { db } = store.driver;
  if (
    db.inTransaction ||
    !store.peerPosition().settled ||
    !replicaVectorCovers(store.peerPosition().applied, state.covered)
  )
    return false;
  const stamp = store.driver.stamp();
  check();
  const bytes = await provider.get(archiveRoot(task) + "roots/" + root + ".bin");
  if (!bytes || bytesHash(bytes) !== root) invalidArchive();
  const { header, clock, basis, pages } = decodeArchiveRoot(bytes, task);
  const cut = await store.archiveReplayRows(state.covered);
  if (!cut) return false;
  if (
    cut.clock.toString() !== clock ||
    (await archiveBasis(store, cut.changes)) !==
      (basis ??
        (await downloadArchiveBasis(
          store,
          archivePageReader(provider, archiveRoot(task), pages),
          header.baselineRowCount,
          check
        )))
  )
    invalidArchive();
  const boundary = { root, target: state.target, clock, covered: state.covered };
  check();
  if (stamp !== store.driver.stamp()) return false;
  try {
    db.transaction(() => {
      advanceRows(store, cut.changes);
      retirePrefix(store, cut.clock, root, task.compact);
      db.prepare(
        "UPDATE replica_state SET checkpoint=?,materialized=?,revision=revision+1 WHERE id='main'"
      ).run(
        Buffer.from(canonicalJson({ ...header.current, archive: boundary })),
        ARCHIVE_ROW_STORAGE_FORMAT
      );
      store.refreshArchiveBoundary();
      store.assertOriginalReplay();
      if (db.prepare("PRAGMA foreign_key_check").get() || !store.peerPosition().settled)
        invalidArchive();
      check();
    }).immediate();
  } finally {
    store.resetArchivePlanning();
  }
  return true;
}
