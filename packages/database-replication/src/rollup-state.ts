import { readPacket } from "./packet-storage";
import {
  canonicalJson,
  encodeReplicaCheckpoint,
  readObject,
  replicaVectorCovers,
  referenceKey,
  sqlValue,
  type LogicalRow,
  type ReplicationProfile,
} from "@tau/db-schema/replication";
import type Database from "better-sqlite3";
import { decodeUtf8, encodeUtf8, isReplicaBytes } from "./bytes";
import { createHash } from "./crypto";
import { quoteIdentifier } from "./catalog";
import { readReplicaFramePage } from "./frame-pages";
import { deflateReplicaFields, replicaFieldStorage, type ReplicaFieldKind } from "./large-field";
import { bytesHash } from "./objects";
import type {
  ReplicaRollupSection,
  ReplicaRollupSource,
  ReplicaRollupManifest,
} from "./rollup-transfer";
import {
  previousPages,
  RollupPages,
  sameRollupEncoding,
  wireItem,
  type PlannedRollupPage,
  type RollupItem,
} from "./rollup-pages";
import { ReplicaRows } from "./rows";
import { decodeReplicaProfileMaterial, encodeReplicaProfileMaterial } from "./schema-history";
import type { ReplicaStore } from "./store";
import { encodeStoredKey } from "./stored-values";
export const REPLICA_ROLLUP_METADATA = [
  "replica_events",
  "replica_inbox",
  "replica_applications",
  "replica_publications",
  "replica_publication_members",
  "replica_publication_links",
  "replica_schema_versions",
] as const;
export function createReplicaRollupFields(db: Database.Database) {
  db.exec(
    "CREATE TABLE replica_field_objects(kind TEXT NOT NULL,hash BLOB NOT NULL,bytes BLOB NOT NULL,PRIMARY KEY(kind,hash)) WITHOUT ROWID"
  );
  const storage = replicaFieldStorage(db);
  return { ...storage, readFieldObject: storage.get, writeFieldObject: storage.put };
}
type Scalar = null | bigint | number | string | Uint8Array;
async function materials(
  store: ReplicaStore,
  profiles: readonly ReplicationProfile[]
): Promise<Uint8Array[]> {
  const saved = store.driver.db
    .prepare("SELECT material FROM replica_schema_versions WHERE profile_hash=?")
    .pluck();
  const history = await store.schemaHistory();
  const historical = new Map<string, Uint8Array>();
  if (history) {
    const input = readObject(JSON.parse(decodeUtf8(history)));
    if (
      input.source !== store.configuration.source ||
      input.epoch !== store.configuration.epoch ||
      !Array.isArray(input.steps)
    )
      throw new Error("REPLICA_SCHEMA_HISTORY_INVALID");
    for (const value of input.steps) {
      const step = readObject(value);
      if (typeof step.profile !== "string") throw new Error("REPLICA_SCHEMA_HISTORY_INVALID");
      const bytes = encodeUtf8(canonicalJson(step.material));
      decodeReplicaProfileMaterial(bytes, step.profile);
      historical.set(step.profile, bytes);
    }
  }
  const output: Uint8Array[] = [];
  for (const profile of profiles) {
    const value = saved.get(profile.hash);
    const bytes = isReplicaBytes(value)
      ? value
      : (historical.get(profile.hash) ??
        (profile.definition ? await encodeReplicaProfileMaterial(profile) : undefined));
    if (!bytes) throw new Error("REPLICA_SCHEMA_HISTORY_MISSING: 滚动材料缺少原规则，输入保留");
    decodeReplicaProfileMaterial(bytes, profile.hash);
    output.push(bytes);
  }
  return output;
}
function* metadata(db: Database.Database, clock?: bigint): Generator<RollupItem> {
  for (const table of REPLICA_ROLLUP_METADATA) {
    const columns = db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as {
      name: string;
      pk: bigint;
    }[];
    const keys = columns
      .filter(column => column.pk > 0n)
      .sort((a, b) => (a.pk < b.pk ? -1 : a.pk > b.pk ? 1 : 0))
      .map(column => column.name);
    if (!keys.length) throw new Error("REPLICA_ROLLUP_INVALID: 协议材料缺少持久主键");
    const order = keys.map(quoteIdentifier).join(",");
    const tail =
      clock === undefined || table === "replica_schema_versions"
        ? ""
        : table === "replica_events"
          ? `lamport>${clock}`
          : table === "replica_publications"
            ? `EXISTS(SELECT 1 FROM replica_publication_members m JOIN replica_events e ON e.id=m.event_id WHERE m.publication_id=replica_publications.id AND e.lamport>${clock})`
            : `EXISTS(SELECT 1 FROM replica_events e WHERE e.id=${quoteIdentifier(table)}.event_id AND e.lamport>${clock})`;
    const first = db.prepare(
      `SELECT * FROM ${quoteIdentifier(table)} ${tail ? "WHERE " + tail : ""} ORDER BY ${order} LIMIT 1`
    );
    const next = db.prepare(
      `SELECT * FROM ${quoteIdentifier(table)} WHERE ${tail ? tail + " AND " : ""}(${order})>(${keys.map(() => "?").join(",")}) ORDER BY ${order} LIMIT 1`
    );
    let after: Scalar[] | undefined;
    for (;;) {
      const row = (after ? next.get(...after) : first.get()) as Record<string, Scalar> | undefined;
      if (!row) break;
      after = keys.map(key => {
        const value = row[key];
        if (value === undefined || value === null) throw new Error("REPLICA_ROLLUP_INVALID");
        return value;
      });
      const values = columns.map(column => {
        const value = row[column.name];
        if (value === undefined) throw new Error("REPLICA_ROLLUP_INVALID");
        return column.name === "payload" &&
          (table === "replica_events" || table === "replica_inbox") &&
          isReplicaBytes(value)
          ? readPacket(db, value)
          : value;
      });
      let payloadSize = 0;
      const key = canonicalJson([
        table,
        values.map(value => {
          if (!isReplicaBytes(value)) return sqlValue(value);
          payloadSize += value.length;
          return { hash: bytesHash(value) };
        }),
      ]);
      yield {
        boundary: bytesHash(encodeStoredKey([sqlValue(table), ...after.map(sqlValue)])),
        fingerprint: createHash("sha256").update(key).digest("hex"),
        size: payloadSize + key.length,
        encode: () =>
          encodeStoredKey([sqlValue(table), sqlValue(encodeStoredKey(values.map(sqlValue)))]),
      };
    }
  }
}
export async function prepareReplicaRollupSource(
  store: ReplicaStore,
  schemaRevision: number
): Promise<ReplicaRollupSource> {
  const source = await prepareRollupPages(store, schemaRevision);
  return {
    ...source,
    async *pages(kind) {
      for await (const page of source.pages(kind)) yield page.materialize();
    },
  };
}

/** 同一事实快照包含可恢复原基线的差异和原包，后续迟到输入仍沿原历史裁决。 */
export async function prepareRollupPages(
  store: ReplicaStore,
  schemaRevision: number,
  prior?: { manifest: ReplicaRollupManifest; index?: string },
  cut?: {
    retired?: ReadonlySet<string>;
    clock: bigint;
    changes: ReadonlyMap<string, LogicalRow | null>;
  }
): Promise<ReplicaRollupSource<PlannedRollupPage>> {
  const protocolEpoch = store.protocolEpoch;
  if (protocolEpoch === undefined || protocolEpoch < 1)
    throw new Error("REPLICA_PROTOCOL_EPOCH_REQUIRED");
  if (!Number.isSafeInteger(schemaRevision) || schemaRevision < 1)
    throw new Error("REPLICA_SCHEMA_REVISION_INVALID");
  if (!cut && store.archiveStart()) throw new Error("REPLICA_ROLLUP_WAITING");
  if (!cut) await store.reconcileRemote();
  await store.preparePeerHorizon();
  const position = store.peerPosition(),
    own = store.peerView().devices.find(device => device.current);
  if (
    !position.settled ||
    own?.state !== "active" ||
    own.watermark?.protocolEpoch !== protocolEpoch ||
    own.watermark.profile !== store.profile.hash ||
    !own.watermark.settled ||
    !replicaVectorCovers(own.watermark.applied, position.applied)
  )
    throw new Error("REPLICA_ROLLUP_WAITING: 原输入尚未完成接纳与发布");
  if (store.driver.db.prepare("SELECT 1 FROM replica_publication_disputes LIMIT 1").get())
    throw new Error("REPLICA_ROLLUP_WAITING");
  const token = store.driver.stamp(),
    original = store.publicationCheckpointSource();
  const profiles = [...store.previousProfiles, store.profile];
  const profile = profiles.find(profile => profile.hash === original.header.profile);
  if (!profile) throw new Error("REPLICA_SCHEMA_HISTORY_MISSING");
  const rawBaseline = new ReplicaRows(store.driver.db, profile),
    currentRows = new ReplicaRows(store.driver.db, store.profile);
  const profileMaterials = await materials(store, profiles);
  const checkpoint = cut ? { ...original.header, profile: store.profile.hash } : original.header;
  const anchor = encodeReplicaCheckpoint(checkpoint);
  const clock = store.driver.db
    .prepare("SELECT lamport FROM replica_state WHERE id='main'")
    .pluck()
    .get();
  if (typeof clock !== "bigint") throw new Error("REPLICA_ROLLUP_INVALID");
  const check = () => {
    if (store.driver.stamp() !== token)
      throw new Error("REPLICA_ROLLUP_SOURCE_CHANGED: 原输入继续保留，请稍后重试");
  };
  check();
  const fieldScratch = store.driver.scratch();
  const fields = fieldScratch && createReplicaRollupFields(fieldScratch.db);
  const wireRow = (row: LogicalRow) => {
    const bytes = encodeUtf8(canonicalJson(row));
    return fields ? deflateReplicaFields(bytes, fields.put) : bytes;
  };
  const currentPages = function* (): Generator<RollupItem> {
    for (const page of store.rollupRowPages())
      for (const { record, size, read } of page)
        if (!cut?.retired?.has(record.row_key))
          yield {
            boundary: bytesHash(encodeUtf8(record.row_key)),
            fingerprint: createHash("sha256")
              .update(record.row_key)
              .update(bytesHash(record.payload))
              .digest("hex"),
            size,
            encode: () => wireRow(read()),
          };
  };
  const origins = function* (): Generator<RollupItem> {
    const pages: Iterable<readonly LogicalRow[]> =
      !cut && profile.hash === store.profile.hash
        ? (function* () {
            for (const row of currentRows.modifiedRows()) yield [row];
          })()
        : store.logicalRowPages();
    for (const page of pages)
      for (const row of page) {
        const baseline = cut
          ? cut.changes.get(referenceKey(row.ref))
          : (rawBaseline.baseline(row.ref) ?? null);
        if (baseline === undefined) continue;
        const original = baseline && canonicalJson(baseline);
        if (original !== null && original === canonicalJson(row)) continue;
        const ref = row.ref;
        const input = original ?? canonicalJson(ref);
        yield {
          boundary: bytesHash(encodeUtf8(canonicalJson(ref))),
          fingerprint: createHash("sha256")
            .update(baseline ? "baseline" : "created")
            .update(input)
            .digest("hex"),
          size: input.length,
          encode: () =>
            encodeUtf8(
              canonicalJson({
                ref,
                baseline: fields && baseline ? JSON.parse(decodeUtf8(wireRow(baseline))) : baseline,
              })
            ),
        };
      }
  };
  const header: ReplicaRollupSource["header"] = {
    format: "tau-replica-rollup",
    version: 1,
    protocolEpoch,
    source: store.configuration.source,
    epoch: store.configuration.epoch,
    schemaRevision,
    original: checkpoint,
    current: { ...original.header, profile: store.profile.hash },
    baselineRowCount: cut
      ? currentRows.currentCount() -
        (cut.retired?.size ?? 0) -
        [...cut.changes.values()].filter(row => !row).length
      : original.rowCount,
    currentRowCount: currentRows.currentCount() - (cut?.retired?.size ?? 0),
    profiles: profiles.map(profile => profile.hash),
    covered: position.applied,
    clock: clock.toString(),
  };
  const previous =
    prior && sameRollupEncoding(prior.manifest, header)
      ? previousPages(prior.manifest, prior.index)
      : undefined;
  let stable = true;
  return {
    ...(fields && fieldScratch
      ? {
          fieldObjects: {
            readFieldObject: (kind: ReplicaFieldKind, hash: string) =>
              fields.get(kind, hash) ?? store.readFieldObject(kind, hash),
          },
          close: () => fieldScratch.close(),
        }
      : {}),
    header,
    check,
    useFixedPages() {
      stable = false;
    },
    async *pages(kind: ReplicaRollupSection) {
      const pages = new RollupPages(kind, stable ? previous : undefined, stable);
      if (kind === "frames") {
        const seen = store.driver.scratch();
        try {
          seen.db.exec("CREATE TABLE seen(hash TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID");
          const remember = seen.db.prepare("INSERT OR IGNORE INTO seen VALUES(?)");
          let cursor: string | undefined;
          for (;;) {
            check();
            const page = await readReplicaFramePage(
              async sql => store.driver.db.prepare(sql).all() as Record<string, unknown>[],
              cursor
            );
            check();
            for (const frame of page.frames) {
              const item = wireItem(frame);
              if (remember.run(item.fingerprint).changes) yield* pages.add(item);
            }
            if (!page.hasMore) break;
            cursor = page.cursor;
          }
          yield* pages.finish();
        } finally {
          seen.close();
        }
        return;
      }
      const values =
        kind === "anchor"
          ? [wireItem(anchor)]
          : kind === "profiles"
            ? profileMaterials.map(wireItem)
            : kind === "current"
              ? currentPages()
              : kind === "origins"
                ? origins()
                : metadata(store.driver.db, cut?.clock);
      for (const item of values) yield* pages.add(item);
      yield* pages.finish();
      check();
    },
  };
}
