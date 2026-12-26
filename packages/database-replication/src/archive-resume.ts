import { archiveIdentityFilter, archiveRetirements, retainTailTargets } from "./archive-retirement";
import { coveredEvent } from "./archive-boundary";
import type { CapturedRow } from "./driver";
import {
  canonicalJson,
  referenceKey,
  valueReferences,
  replicaVectorCovers,
  wrapReplicaPublicationFrame,
  type LogicalRow,
} from "@tau/db-schema/replication";
import { archiveBasis, downloadArchiveBasis } from "./archive-basis";
import { readArchiveRoot } from "./archive-baseline";
import { readReplicaArchiveState, type ReplicaArchiveState } from "./archive-coordinator";
import { archiveRoot } from "./archive-transfer";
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
  "replica_reference_index",
  "replica_identity",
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

export function archiveDeletionGuard(store: ReplicaStore, state: ReplicaArchiveState) {
  const rows = new Set<bigint>(),
    identities = new Set<bigint>();
  const records = new ReplicaRowRecords(store.driver.db);
  const eligible = archiveIdentityFilter(store, state.covered);
  return {
    check(row: CapturedRow) {
      if (
        row.operation !== "delete" ||
        (row.table !== "replica_identity" && row.table !== "replica_rows")
      )
        return checkArchiveDeletion(row, state);
      const identity = row.table === "replica_identity";
      const id = row.oldValues[identity ? 1 : 0];
      if (typeof id !== "bigint") invalidArchive();
      if (!identity) {
        rows.add(id);
        return;
      }
      const key = row.oldValues[0];
      if (!(key instanceof Uint8Array)) invalidArchive();
      const ref = records.identities.reference(key);
      const prior = store.logicalRow(ref);
      if (
        !eligible(ref) ||
        (prior !== undefined &&
          (!prior.deleted || !coveredEvent(state.covered, prior.lifecycleEvent))) ||
        records.identities.address(ref) !== id
      )
        invalidArchive();
      identities.add(id);
    },
    finish() {
      if (rows.size !== identities.size) invalidArchive();
      for (const id of rows) if (!identities.has(id)) invalidArchive();
    },
  };
}
function checkArchiveDeletion(row: CapturedRow, state: ReplicaArchiveState) {
  const covered = (id: unknown) => typeof id === "string" && coveredEvent(state.covered, id);
  switch (row.table) {
    case "replica_reference_index":
      if (
        row.operation !== "delete" ||
        !covered(row.oldValues[0]) ||
        typeof row.oldValues[1] !== "string" ||
        !row.oldValues[1].startsWith("#release:")
      )
        invalidArchive();
      break;
    case "replica_identity":
      return invalidArchive();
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
function advanceRows(
  store: ReplicaStore,
  cut: { clock: bigint; changes: ReadonlyMap<string, LogicalRow | null> },
  retired: ReadonlySet<string>,
  covered: ReplicaArchiveState["covered"],
  normalize?: (row: LogicalRow) => LogicalRow
) {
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
  const upgraded = db.prepare(
    "UPDATE replica_rows SET baseline=?, materialized=?, baseline_order=COALESCE(baseline_order,?) WHERE id=?"
  );
  const { changes } = cut;
  const detached = new Map<string, bigint>();
  const eligible = archiveIdentityFilter(store, covered);
  const vacant = db
    .prepare(
      "SELECT i.row_key,r.id FROM replica_identity i JOIN replica_rows r ON r.id=i.id WHERE r.baseline IS NULL AND r.materialized IS NULL AND r.baseline_order IS NULL"
    )
    .safeIntegers();
  for (const item of vacant.iterate() as Iterable<{ row_key: Uint8Array; id: bigint }>) {
    const ref = records.identities.reference(item.row_key);
    if (eligible(ref)) detached.set(referenceKey(ref), item.id);
  }
  const pinned = new Set<string>();
  if (retired.size || detached.size) retainTailTargets(store, cut.clock, pinned);
  const retain = (row: LogicalRow) => {
    for (const field of Object.values(row.fields))
      for (const { target } of valueReferences(field.value)) pinned.add(referenceKey(target));
  };
  const detach = db.prepare(
    "UPDATE replica_rows SET baseline=NULL,materialized=NULL,baseline_order=NULL WHERE id=?"
  );
  const remove: bigint[] = [];
  for (const page of store.logicalRowPages())
    for (const row of page) {
      const ref = row.ref;
      const value = changes.get(referenceKey(ref));
      const pair = records.pair(ref);
      if (!pair) invalidArchive();
      const id = records.identities.address(ref);
      if (id === undefined) invalidArchive();
      if (retired.has(referenceKey(ref))) {
        if (typeof id !== "bigint" || !(value ?? row).deleted) invalidArchive();
        if (value !== undefined) {
          // 旧基线上的删除已封存，但本机可能在接续前用同一业务键重建。
          if (!value || ref.birth !== "keyed") invalidArchive();
          set.run(null, null, next, id);
          continue;
        }
        // 正式根发布以后本机可能新写了弱引用，继续保留它使用的本地编号。
        if (!eligible(ref) || pinned.has(referenceKey(ref))) detach.run(id);
        else remove.push(id);
        continue;
      }
      if (detached.size) {
        retain(row);
        if (value) retain(value);
      }
      if (normalize && value !== null) {
        const base = normalize(value ?? row);
        upgraded.run(
          encodeStoredRow(base, dictionary),
          value ? encodeStoredRow(normalize(row), dictionary) : null,
          next++,
          id
        );
      } else if (value === undefined) {
        if (pair.materialized === null && original.profile === store.profile.hash) continue;
        promote.run(pair.materialized ?? encodeStoredRow(row, dictionary), next++, id);
      } else {
        const bytes = value === null ? null : encodeStoredRow(value, dictionary);
        set.run(bytes, bytes, next++, id);
      }
    }
  for (const [key, id] of detached) if (!pinned.has(key)) remove.push(id);
  if (remove.length) {
    const unbind = db.prepare("DELETE FROM replica_identity WHERE id=?");
    const erase = db.prepare("DELETE FROM replica_rows WHERE id=?");
    for (const id of remove)
      if (unbind.run(id).changes !== 1 || erase.run(id).changes !== 1) invalidArchive();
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
  db.prepare(
    `DELETE FROM replica_reference_index WHERE owner_key IN (${ids}) AND target_key GLOB '#release:*'`
  ).run(clock);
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
    profile:
      store.previousProfiles.find(profile => profile.hash === input.state.profile)?.hash ??
      store.profile.hash,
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
  const { header, clock, basis, reader } = await readArchiveRoot(provider, bytes, task);
  const cut = await store.archiveReplayRows(state.covered);
  if (!cut) return false;
  if (cut.clock.toString() !== clock) invalidArchive();
  const local = new ReplicaRowRecords(db).count("current");
  const difference =
    local - [...cut.changes.values()].filter(row => row === null).length - header.baselineRowCount;
  if (difference < 0) invalidArchive();
  const retired = difference ? archiveRetirements(store, state.covered, cut) : new Set<string>();
  if (difference > retired.size) invalidArchive();
  // 跳过多代时，当前根可能仍保留部分有并发尾段的删除身份。只按正式页核对差集。
  const upgrading = task.profile !== store.profile.hash;
  if (upgrading && !store.previousProfiles.some(profile => profile.hash === task.profile))
    invalidArchive();
  const localDigest =
    !upgrading && basis && difference === retired.size
      ? await archiveBasis(store, cut.changes, retired)
      : undefined;
  let normalize: ((row: LogicalRow) => LogicalRow) | undefined;
  if (!basis || localDigest !== basis) {
    const proof = await downloadArchiveBasis(
      store,
      reader,
      header.baselineRowCount,
      check,
      retired,
      {
        profile: task.profile,
        checkpoint: task.checkpoint,
        basis,
        covered: state.covered,
        changes: cut.changes,
      }
    );
    normalize = proof.normalize;
    if (
      retired.size !== difference ||
      (await archiveBasis(store, cut.changes, retired, normalize)) !== proof.digest
    )
      invalidArchive();
  }
  const boundary = { root, target: state.target, clock, covered: state.covered };
  check();
  if (stamp !== store.driver.stamp()) return false;
  try {
    db.transaction(() => {
      advanceRows(store, cut, retired, state.covered, normalize);
      retirePrefix(store, cut.clock, root, task.compact);
      db.prepare(
        "UPDATE replica_state SET checkpoint=?,materialized=?,revision=revision+1 WHERE id='main'"
      ).run(
        Buffer.from(
          canonicalJson({ ...header.current, profile: store.profile.hash, archive: boundary })
        ),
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
