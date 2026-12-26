import { archiveInstallations, type ArchiveBoundary } from "./archive-boundary";
import {
  canonicalJson,
  classifyReplicaSchemaChange,
  decodeReplicaCheckpoint,
  encodeReplicaCheckpoint,
  readLogicalRows,
  readObject,
  readReference,
  readReplicaPublicationGroup,
  referenceKey,
  replicaVectorCovers,
  type ReplicaCheckpointSource,
  type ReplicaCodecs,
  type ReplicaEvent,
  type ReplicaProfileHistoryStep,
  type ReplicationProfile,
  type TablePolicy,
} from "@tau/db-schema/replication";
import type Database from "better-sqlite3";
import { readReplicaAppliedHorizon } from "./applied-horizon";
import { Buffer, decodeUtf8, encodeUtf8, isReplicaBytes } from "./bytes";
import { quoteIdentifier } from "./catalog";
import type { ReplicaDriver } from "./driver";
import { inflateReplicaFields, replicaFieldStorage, type ReplicaFieldKind } from "./large-field";
import { bytesHash } from "./objects";
import { replicaReadProtocolEpochs } from "./protocol-epochs";
import { assertReplicaRollupInstallation, readReplicaRollupSchemas } from "./rollup-installation";
import {
  baselineDigest,
  recoverReplayPrefix,
  replayEvidence,
  type RollupReplayProof,
  type RollupVerification,
} from "./rollup-replay";
import { createReplicaRollupFields, REPLICA_ROLLUP_METADATA } from "./rollup-state";
import {
  readReplicaRollupPage,
  REPLICA_ROLLUP_SECTIONS,
  type ReplicaRollupPart,
  type ReplicaRollupSection,
  type VerifiedReplicaRollup,
} from "./rollup-transfer";
import { encodeStoredRow } from "./row-encoding";
import { ReplicaRowRecords } from "./row-records";
import { ARCHIVE_ROW_STORAGE_FORMAT, ROW_STORAGE_FORMAT, ReplicaRows } from "./rows";
import { decodeReplicaProfileMaterial } from "./schema-history";
import { ReplicaStore, type ReplicaConfiguration, type ReplicaStoreOptions } from "./store";
import { decodeStoredNativeValues } from "./stored-values";
function invalid(): never {
  throw new Error("REPLICA_ROLLUP_INVALID: 滚动状态与原始输入不符，原材料保留");
}
type Pages = (kind: ReplicaRollupSection) => Iterable<readonly Uint8Array[]>;
function restoreOrigins(
  driver: ReplicaDriver,
  pages: Pages,
  profile: ReplicationProfile,
  id: string,
  seen: Database.Database
) {
  const remember = seen.prepare("INSERT INTO origins VALUES(?)");
  const records = new ReplicaRowRecords(driver.db);
  for (const page of pages("origins"))
    for (const bytes of page) {
      const item = readObject(JSON.parse(decodeUtf8(bytes))),
        ref = readReference(item.ref),
        key = referenceKey(ref);
      if (Object.keys(item).length !== 2) invalid();
      remember.run(key);
      const row = item.baseline === null ? null : readLogicalRows([item.baseline], profile)[0];
      if (row === undefined || (row !== null && referenceKey(row.ref) !== key)) invalid();
      if (!records.restoreBaseline(ref, row === null ? null : encodeStoredRow(row, encodeUtf8(id))))
        invalid();
    }
}
function restoreMetadata(driver: ReplicaDriver, pages: Pages) {
  const tables = new Map(
    REPLICA_ROLLUP_METADATA.map(table => {
      const columns = driver.db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as {
        name: string;
      }[];
      return [
        table as string,
        {
          size: columns.length,
          insert: driver.db.prepare(
            `INSERT INTO ${quoteIdentifier(table)} VALUES(${columns.map(() => "?").join(",")})`
          ),
        },
      ] as const;
    })
  );
  for (const page of pages("metadata"))
    for (const bytes of page) {
      const pair = decodeStoredNativeValues(bytes),
        [name, payload] = pair;
      if (pair.length !== 2 || typeof name !== "string" || !isReplicaBytes(payload)) invalid();
      const table = tables.get(name);
      if (!table) invalid();
      const values = decodeStoredNativeValues(payload);
      if (values.length !== table.size) invalid();
      table.insert.run(...values);
    }
}
function verifyOriginals(
  store: ReplicaStore,
  profiles: readonly ReplicationProfile[],
  pages: Pages,
  covered: Readonly<Record<string, string>>,
  clock: string,
  prior?: { clock: bigint; touched: Set<string> },
  archive?: ArchiveBoundary
) {
  const db = store.driver.db;
  const publicationManifest = db
    .prepare("SELECT manifest FROM replica_publications WHERE id=?")
    .pluck();
  const event = (
    bytes: Uint8Array
  ): {
    event: ReplicaEvent;
    grouped: boolean;
    eventBytes: Uint8Array;
  } => {
    const input = readObject(JSON.parse(decodeUtf8(bytes))),
      body = input.kind === "publication" ? readObject(input.event) : input;
    const profile = profiles.find(profile => profile.hash === body.profile);
    if (!profile) invalid();
    const { group: publication, event: value, eventBytes } = store.readStoredFrame(bytes, profile);
    if (publication) {
      const manifest = publicationManifest.get(publication.id);
      if (manifest !== canonicalJson(publication)) invalid();
    }
    if (
      value.source !== store.configuration.source ||
      value.epoch !== store.configuration.epoch ||
      BigInt(value.clock) > BigInt(clock) ||
      BigInt(value.sequence) > BigInt(covered[value.actor] ?? "0")
    )
      invalid();
    return { event: value, grouped: !!publication, eventBytes };
  };
  for (const item of db
    .prepare("SELECT * FROM replica_events ORDER BY rowid")
    .iterate() as Iterable<{
    id: string;
    actor: string;
    sequence: bigint;
    lamport: bigint;
    payload: Uint8Array;
    equivocated: bigint;
  }>) {
    const value = event(item.payload);
    if (prior && item.lamport <= prior.clock)
      for (const mutation of value.event.mutations) prior.touched.add(referenceKey(mutation.row));
    if (
      (archive &&
        (item.lamport <= BigInt(archive.clock) ||
          item.sequence <= BigInt(archive.covered[item.actor] ?? "0"))) ||
      value.grouped ||
      value.event.id !== item.id ||
      value.event.actor !== item.actor ||
      BigInt(value.event.sequence) !== item.sequence ||
      BigInt(value.event.clock) !== item.lamport ||
      item.equivocated !== 0n
    )
      invalid();
  }
  const stored = db.prepare("SELECT payload FROM replica_events WHERE id=?").pluck();
  const known = (bytes: Uint8Array) => {
    const { event: value, eventBytes } = event(bytes);
    const saved = stored.get(value.id);
    if (!isReplicaBytes(saved) || bytesHash(saved) !== bytesHash(eventBytes)) invalid();
    return value;
  };
  for (const item of db
    .prepare("SELECT * FROM replica_inbox ORDER BY rowid")
    .iterate() as Iterable<{
    encoding_id: string;
    payload: Uint8Array;
    event_id: string;
    status: string;
    detail: string | null;
  }>) {
    if (
      item.status !== "known" ||
      item.detail !== null ||
      bytesHash(item.payload) !== item.encoding_id ||
      known(item.payload).id !== item.event_id
    )
      invalid();
  }
  for (const item of db
    .prepare("SELECT * FROM replica_applications ORDER BY rowid")
    .iterate() as Iterable<{
    event_id: string;
    status: string;
    detail: string;
  }>) {
    const detail = readObject(JSON.parse(item.detail));
    if (
      !["applied", "conflict"].includes(item.status) ||
      detail.status !== item.status ||
      detail.event !== item.event_id
    )
      invalid();
  }
  const membersByGroup = db
    .prepare(
      "SELECT event_id FROM replica_publication_members WHERE publication_id=? ORDER BY event_id"
    )
    .pluck();
  for (const item of db
    .prepare("SELECT * FROM replica_publications ORDER BY rowid")
    .iterate() as Iterable<{
    id: string;
    manifest: string;
  }>) {
    const group = readReplicaPublicationGroup(
      JSON.parse(item.manifest),
      store.limits.maxDependencies
    );
    if (item.id !== group.id || canonicalJson(group) !== item.manifest) invalid();
    const members = membersByGroup.all(item.id);
    if (canonicalJson(members) !== canonicalJson(group.events)) invalid();
  }
  if (
    db.prepare("SELECT 1 FROM replica_publication_links LIMIT 1").get() ||
    db
      .prepare(
        "SELECT 1 FROM replica_publication_members m LEFT JOIN replica_events e ON e.id=m.event_id WHERE e.id IS NULL LIMIT 1"
      )
      .get()
  )
    invalid();
  for (const page of pages("frames")) for (const bytes of page) known(bytes);
  const horizon = readReplicaAppliedHorizon(db, archive?.covered);
  if (
    !horizon.complete ||
    !replicaVectorCovers(horizon.applied, covered) ||
    !replicaVectorCovers(covered, horizon.applied)
  )
    invalid();
}
/** 配对路径固定本机升级历史，快照独有的中间规则必须能从已安装的公开材料独立恢复。 */
function verifyRollupHistory(
  db: Database.Database,
  paired: readonly ReplicaProfileHistoryStep[],
  profiles: readonly ReplicationProfile[],
  protocolEpoch: number
) {
  const hashes = profiles.map(profile => profile.hash);
  if (canonicalJson(paired.map(step => step.profile.hash)) === canonicalJson(hashes)) return;
  const mismatch = () => new Error("REPLICA_SCHEMA_HISTORY_INVALID: 滚动规则路径与配对见证不符");
  const first = paired[0],
    last = paired.at(-1);
  if (!first || !last || first.profile.hash !== hashes[0] || last.profile.hash !== hashes.at(-1))
    throw mismatch();
  const steps = new Map(paired.map(step => [step.profile.hash, step]));
  const revision = db
    .prepare(
      "SELECT schema_revision FROM replica_schema_versions WHERE profile_hash=? AND protocol_epoch=?"
    )
    .pluck();
  let previous = 0;
  for (const profile of profiles) {
    let step = steps.get(profile.hash);
    if (!step) {
      const schemaRevision = Number(revision.get(profile.hash, protocolEpoch));
      if (
        !Number.isSafeInteger(schemaRevision) ||
        schemaRevision <= first.schemaRevision ||
        schemaRevision >= last.schemaRevision
      )
        throw mismatch();
      step = { schemaRevision, profile };
      steps.set(profile.hash, step);
    }
    if (step.schemaRevision <= previous) throw mismatch();
    previous = step.schemaRevision;
  }
  const ordered = [...steps.values()].sort((a, b) => a.schemaRevision - b.schemaRevision);
  for (let index = 1; index < ordered.length; index++) {
    const before = ordered[index - 1],
      after = ordered[index];
    if (
      !before ||
      !after ||
      before.schemaRevision === after.schemaRevision ||
      classifyReplicaSchemaChange(before.profile, after.profile).kind !== "additive"
    )
      throw mismatch();
  }
}

/** 只向未登记的空目标接纳；正式配对在隔离候选内规划，当前状态与原包同事务封口。 */
export async function importReplicaRollup(
  input: {
    readonly driver: ReplicaDriver;
    readonly configuration: ReplicaConfiguration;
    readonly policies: Readonly<Record<string, TablePolicy>>;
    readonly codecs?: ReplicaCodecs;
    readonly options: ReplicaStoreOptions;
    readonly schemaRevision: number;
    readonly rollup: VerifiedReplicaRollup;
    readonly profileHistory?: ReplicaCheckpointSource["profileHistory"];
  },
  verification?: {
    baseline: string;
    session: RollupVerification;
    prior?: { proof: RollupReplayProof; material: VerifiedReplicaRollup };
  }
): Promise<ReplicaStore> {
  const { driver, configuration, rollup, options } = input,
    manifest = rollup.manifest;
  const readableEpochs = replicaReadProtocolEpochs(
    options.protocolEpoch,
    options.compatibleReadEpochs
  );
  const previousEpochs = readableEpochs.filter(epoch => epoch < manifest.protocolEpoch);
  if (
    driver.db.inTransaction ||
    manifest.source !== configuration.source ||
    manifest.epoch !== configuration.epoch ||
    !readableEpochs.includes(manifest.protocolEpoch) ||
    manifest.schemaRevision > input.schemaRevision
  )
    invalid();
  for (const name of [
    "replica_state",
    "replica_events",
    "replica_inbox",
    "replica_outbox",
    "replica_capture_batches",
  ]) {
    if (
      driver.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name) &&
      driver.db.prepare(`SELECT 1 FROM ${name} LIMIT 1`).get()
    )
      throw new Error("REPLICA_ROLLUP_TARGET_NOT_EMPTY: 仅允许空隔离候选，原资料与队列保留");
  }
  const archive = archiveInstallations.get(rollup);
  if (archive) {
    if (verification || BigInt(archive.boundary.covered[configuration.actor] ?? "0") > 0n)
      invalid();
    await archive.check(configuration.actor);
  }
  const spool = driver.scratch();
  let store: ReplicaStore | undefined;
  let active = false;
  try {
    spool.db.exec(
      "CREATE TABLE pages(position INTEGER PRIMARY KEY,kind TEXT NOT NULL,part TEXT NOT NULL,payload BLOB NOT NULL);CREATE TABLE origins(row_key TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID"
    );
    const fields = createReplicaRollupFields(spool.db);
    if (archive) {
      await archive.reader.fields(fields);
      spool.db.exec("CREATE TABLE encodings(hash BLOB PRIMARY KEY) WITHOUT ROWID");
      const record = spool.db.prepare("INSERT OR IGNORE INTO encodings VALUES(?)");
      for await (const hash of archive.reader.frames()) record.run(Buffer.from(hash, "hex"));
    }
    const prior = verification?.prior;
    const touched = new Set<string>();
    const currentPages = new Map<string, bigint | number>();
    const stage = spool.db.prepare("INSERT INTO pages(kind,part,payload) VALUES(?,?,?)");
    for (const kind of REPLICA_ROLLUP_SECTIONS)
      for await (const item of rollup.parts(kind, { check: options.checkBootstrap })) {
        const items = readReplicaRollupPage(item.bytes, item.part);
        if (fields && rollup.fields)
          for (const bytes of items) await rollup.fields(bytes, kind, fields);
        const result = stage.run(kind, canonicalJson(item.part), Buffer.from(item.bytes));
        if (prior && kind === "current") currentPages.set(item.part.hash, result.lastInsertRowid);
      }
    const pages: Pages = function* (kind) {
      const next = spool.db.prepare(
        "SELECT position,part,payload FROM pages WHERE kind=? AND position>? ORDER BY position LIMIT 1"
      );
      let after = 0n;
      for (;;) {
        const row = next.get(kind, after) as
          | {
              position: bigint;
              part: string;
              payload: Uint8Array;
            }
          | undefined;
        if (!row) break;
        after = row.position;
        const items = readReplicaRollupPage(row.payload, JSON.parse(row.part) as ReplicaRollupPart);
        if (!fields || (kind !== "current" && kind !== "origins")) yield items;
        else
          for (const bytes of items) {
            if (kind === "current") yield [inflateReplicaFields(bytes, fields.get)];
            else {
              const item = readObject(JSON.parse(decodeUtf8(bytes)));
              if (item.baseline === null) yield [bytes];
              else {
                const baseline = inflateReplicaFields(
                  encodeUtf8(canonicalJson(item.baseline)),
                  fields.get
                );
                yield [
                  encodeUtf8(
                    canonicalJson({ ...item, baseline: JSON.parse(decodeUtf8(baseline)) })
                  ),
                ];
              }
            }
          }
      }
    };
    const profiles: ReplicationProfile[] = [];
    let materialBytes = 0;
    let currentMaterial = "";
    for (const page of pages("profiles"))
      for (const bytes of page) {
        const hash = manifest.profiles[profiles.length];
        if (!hash || (materialBytes += bytes.byteLength) > 64 * 1024 * 1024) invalid();
        profiles.push(decodeReplicaProfileMaterial(bytes, hash));
        if (verification && hash === manifest.current.profile) currentMaterial = bytesHash(bytes);
      }
    if (profiles.length !== manifest.profiles.length) invalid();
    const original = profiles.find(profile => profile.hash === manifest.original.profile);
    if (!original) invalid();
    let anchor: Uint8Array | undefined;
    for (const page of pages("anchor"))
      for (const bytes of page) {
        if (
          anchor ||
          canonicalJson(decodeReplicaCheckpoint(bytes, original)) !==
            canonicalJson(manifest.original)
        )
          invalid();
        anchor = encodeReplicaCheckpoint(manifest.original);
      }
    if (!anchor) invalid();
    const checkpoint: ReplicaCheckpointSource = {
      header: manifest.current,
      // 规则路径从最初的配对目录开始，物化行和持久化头仍使用新基线的规则。
      origin:
        archive && input.profileHistory?.[0]
          ? { ...manifest.original, profile: input.profileHistory[0].profile.hash }
          : manifest.original,
      rowCount: manifest.currentRowCount,
      profileHistory: input.profileHistory,
      pages: (async function* () {
        const current = profiles.at(-1);
        if (!current) invalid();
        for (const page of pages("current"))
          yield readLogicalRows(
            page.map(bytes => JSON.parse(decodeUtf8(bytes)) as unknown),
            current
          );
      })(),
    };
    await options.beforeCheckpointInstall?.();
    driver.db.exec("SAVEPOINT replica_rollup_import");
    active = true;
    const resolve = options.resolvePreviousProfiles;
    const openOptions: ReplicaStoreOptions = {
      ...options,
      // 两次开库均处于恢复保存点内，压页由外层宿主在事务结束后处理。
      metadataStorage: undefined,
      protocolEpoch: manifest.protocolEpoch,
      compatibleReadEpochs: previousEpochs,
      beforeCheckpointInstall: undefined,
      previousProfiles: undefined,
      resolvePreviousProfiles: async (db, current, source) => {
        const target =
          archive && input.profileHistory
            ? input.profileHistory.at(-1)?.profile.hash
            : manifest.current.profile;
        if (current.hash !== target) invalid();
        const supplied = resolve ? await resolve(db, current, source) : options.previousProfiles;
        const previous = input.profileHistory
          ? input.profileHistory.slice(0, -1).map(step => step.profile)
          : profiles.slice(0, -1);
        if (
          supplied &&
          canonicalJson(supplied.map(profile => profile.hash)) !==
            canonicalJson(previous.map(profile => profile.hash))
        )
          invalid();
        return previous;
      },
    };
    store = await ReplicaStore.open(
      driver,
      configuration,
      input.policies,
      checkpoint,
      undefined,
      input.codecs,
      openOptions
    );
    if (fields) {
      const storage = replicaFieldStorage(driver.db);
      const objects = spool.db.prepare(
        "SELECT kind,lower(hex(hash)) AS hash,bytes FROM replica_field_objects"
      );
      for (const row of objects.iterate() as Iterable<{
        kind: ReplicaFieldKind;
        hash: string;
        bytes: Uint8Array;
      }>)
        storage.put(row.kind, row.hash, row.bytes);
    }
    restoreOrigins(driver, pages, original, manifest.original.id, spool.db);
    restoreMetadata(driver, pages);
    const schemas = readReplicaRollupSchemas(driver.db, manifest.protocolEpoch, previousEpochs);
    if (input.profileHistory) {
      // 归档按发布时的规则解码，导入端的新增字段由后续已核验的升级路径补齐。
      const end = archive
        ? input.profileHistory.findIndex(step => step.profile.hash === manifest.current.profile) + 1
        : input.profileHistory.length;
      if (!end) invalid();
      verifyRollupHistory(
        driver.db,
        input.profileHistory.slice(0, end),
        profiles,
        manifest.protocolEpoch
      );
    }
    verifyOriginals(
      store,
      [...new Map([...profiles, ...schemas].map(profile => [profile.hash, profile])).values()],
      pages,
      manifest.covered,
      manifest.clock,
      prior && { clock: BigInt(prior.material.manifest.clock), touched },
      archive?.boundary
    );
    const rows = new ReplicaRows(driver.db, original);
    if (
      rows.baselineCount() !== manifest.baselineRowCount ||
      rows.currentCount() !== manifest.currentRowCount
    )
      invalid();
    const own = driver.db
      .prepare("SELECT COALESCE(MAX(sequence),0) FROM replica_events WHERE actor=?")
      .pluck()
      .get(configuration.actor);
    driver.db
      .prepare(
        "UPDATE replica_state SET checkpoint=?,lamport=?,next_sequence=?,materialized=?,revision=revision+1 WHERE id='main'"
      )
      .run(
        archive
          ? Buffer.from(canonicalJson({ ...manifest.original, archive: archive.boundary }))
          : Buffer.from(anchor),
        BigInt(manifest.clock),
        own,
        archive ? ARCHIVE_ROW_STORAGE_FORMAT : ROW_STORAGE_FORMAT
      );
    if (archive) {
      const insert = driver.db.prepare("INSERT INTO replica_rollup_frames VALUES(?,?)");
      const root = Buffer.from(rollup.id, "hex");
      for (const hash of spool.db.prepare("SELECT hash FROM encodings").pluck().iterate())
        insert.run(root, hash);
    } else {
      const witness = { id: rollup.id, manifest: canonicalJson(manifest) };
      driver.db
        .prepare("INSERT INTO replica_rollup_state VALUES('main',?,?)")
        .run(witness.id, Buffer.from(witness.manifest));
      assertReplicaRollupInstallation(driver.db, witness, manifest, previousEpochs);
    }
    if ((driver.db.pragma("foreign_key_check") as unknown[]).length) invalid();
    store.close({ keepDatabase: true });
    store = undefined;
    store = await ReplicaStore.open(
      driver,
      configuration,
      input.policies,
      undefined,
      undefined,
      input.codecs,
      {
        ...openOptions,
        protocolEpoch: options.protocolEpoch,
        compatibleReadEpochs: options.compatibleReadEpochs,
        initialization: "resume",
      }
    );
    if (!store.peerPosition().settled) invalid();
    options.checkBootstrap?.();
    if (verification) {
      const baseline = await baselineDigest(store.publicationCheckpointSource());
      if (baseline !== verification.baseline)
        throw new Error("REPLICA_ROLLUP_INVALID: 滚动原基线与所属资料库不符，保留原件");
      const evidence = replayEvidence(driver.db, rollup, baseline, currentMaterial, prior);
      const local = spool.db.prepare("SELECT payload FROM pages WHERE position=?").pluck();
      const prefix =
        prior && evidence?.applied
          ? await recoverReplayPrefix(
              prior.material,
              store.profile,
              evidence.applied,
              touched,
              hash => {
                const position = currentPages.get(hash);
                return position === undefined ? undefined : (local.get(position) as Uint8Array);
              },
              bytes => inflateReplicaFields(bytes, fields.get)
            )
          : undefined;
      store.assertOriginalReplay(prefix);
      verification.session.confirmed = evidence?.proof;
      verification.session.replayed = store.replayDiagnostics.events;
      verification.session.reused = prefix?.applied.size ?? 0;
    } else store.assertOriginalReplay();
    options.checkBootstrap?.();
    if (archive) {
      await archive.check(configuration.actor);
      options.checkBootstrap?.();
    }
    driver.db.exec("RELEASE replica_rollup_import");
    active = false;
    return store;
  } catch (error) {
    store?.close({ keepDatabase: true });
    if (active && driver.db.inTransaction)
      driver.db.exec("ROLLBACK TO replica_rollup_import;RELEASE replica_rollup_import");
    throw error;
  } finally {
    spool.close();
  }
}
