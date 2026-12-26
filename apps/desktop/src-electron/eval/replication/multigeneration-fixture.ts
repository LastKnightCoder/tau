import {
  readSmallCaptureBatches,
  rewindUpgradeTail,
  type CapturedSourceConfiguration,
  type CapturedSourceHeader,
} from "@tau/database-replication/captured-source";
import { readReplicaRowWitness } from "@tau/database-replication/row-witness";
import { ReplicaStore } from "@tau/database-replication/store";
import { canonicalJson, REPLICA_METADATA, type TablePolicy } from "@tau/db-schema/replication";
import type Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { createReplicaChangesetFile } from "../../main/modules/database-replication/changeset-file";
import {
  activeLayout,
  advanceLayout,
  sealLayout,
} from "../../main/modules/database-replication/capture-layout";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { installCapture } from "../../main/modules/database-replication/local-capture";

const identity = { source: "offline-upgrade", epoch: "epoch", actor: "desktop" };
const policies: Record<string, TablePolicy> = {
  cards: { identity: "natural" },
  history: { identity: "natural", appendOnly: true, rowSnapshot: "immutable-physical@1" },
  schema_meta: { scope: "local" },
  layouts: { scope: "local" },
  padding: { scope: "local" },
};
const schema = `
CREATE TABLE history(id TEXT PRIMARY KEY NOT NULL, body BLOB NOT NULL);
CREATE TABLE cards(id TEXT PRIMARY KEY NOT NULL, version TEXT NOT NULL REFERENCES history(id));
CREATE TABLE schema_meta(key TEXT PRIMARY KEY NOT NULL,value TEXT NOT NULL,updated_at INTEGER NOT NULL);
CREATE TABLE layouts(ordinal INTEGER PRIMARY KEY, after_id INTEGER NOT NULL, configuration TEXT NOT NULL);
CREATE TABLE padding(id INTEGER PRIMARY KEY, payload BLOB NOT NULL);
INSERT INTO history VALUES('base',X'00ff80');
INSERT INTO cards VALUES('saved','base'),('removed','base');`;

// 缩短版本路径时同时添加几列，最终结构、操作顺序和正文总量保持一致。
const extensions = [
  { table: "cards", column: "tag", type: "TEXT" },
  { table: "history", column: "source", type: "TEXT" },
  { table: "cards", column: "rank", type: "INTEGER NOT NULL DEFAULT 7" },
  { table: "cards", column: "extra", type: "BLOB" },
];

function extend(db: Database.Database, from: number, to: number) {
  for (const { table, column, type } of extensions.slice(from, to))
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}

function undo(db: Database.Database, from: number, to: number) {
  db.transaction(() => {
    for (const { table, column } of extensions.slice(to, from).reverse()) {
      const initial = column === "rank" ? "7" : "NULL";
      if (db.prepare(`SELECT 1 FROM ${table} WHERE ${column} IS NOT ${initial} LIMIT 1`).get())
        throw new Error("新增列仍有未还原的编辑");
      db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    }
  })();
}

function edit(db: Database.Database, index: number) {
  const version = "revision-" + index;
  const body = Buffer.alloc(8192, index);
  if (index >= 6)
    db.prepare("INSERT INTO history(id,body,source) VALUES(?,?,'offline')").run(version, body);
  else db.prepare("INSERT INTO history(id,body) VALUES(?,?)").run(version, body);
  db.prepare("UPDATE cards SET version=? WHERE id='saved'").run(version);
  if (index === 0) db.exec("DELETE FROM cards WHERE id='removed'");
  if (index === 1) db.exec("INSERT INTO cards(id,version) VALUES('created','revision-0')");
  if (index >= 5) db.prepare("UPDATE cards SET tag=? WHERE id='created'").run("tag-" + index);
  if (index >= 11) db.prepare("UPDATE cards SET rank=? WHERE id='created'").run(index);
  if (index >= 12) db.exec("UPDATE cards SET extra=X'fe00' WHERE id='saved'");
}

const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export function physical(db: Database.Database) {
  return ["cards", "history"].map(table => ({
    layout: db.pragma(`table_info(${table})`),
    values: db.prepare(`SELECT * FROM ${table} ORDER BY id`).all(),
  }));
}

export function evidence(store: ReplicaStore) {
  const db = store.driver.db;
  const witness = db
    .prepare(
      "SELECT r.baseline FROM replica_rows r JOIN replica_identity i USING(id) WHERE i.table_name='history' AND r.baseline IS NOT NULL"
    )
    .pluck()
    .get() as Uint8Array;
  const proof = readReplicaRowWitness(witness);
  if (!proof) throw new Error("缺少基线历史见证");
  const references = [...store.replayRetentionReferences("history")].sort((a, b) =>
    a.key.localeCompare(b.key)
  );
  const rows = store.logicalRows();
  const history = rows.filter(row => row.ref.table === "history");
  expect(history.length).toBeGreaterThan(1);
  expect(new Set(references.map(ref => ref.key))).toEqual(new Set(history.map(row => row.ref.key)));
  return {
    proof,
    rows,
    references,
    frames: store.frames().map(hash),
    pending: db.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").pluck().all(),
  };
}

type Segment = {
  configuration: CapturedSourceConfiguration;
  profile: ReplicaStore["profile"];
  version: number;
  after: number;
  through: number;
  before: ReturnType<typeof physical>;
  afterEdits: ReturnType<typeof physical>;
  expected: ReturnType<typeof evidence>;
};

export function openStore(driver: ReplicaDriver, previous: Segment[], init = false) {
  return ReplicaStore.open(
    driver,
    identity,
    policies,
    undefined,
    undefined,
    {},
    {
      ...(!init && { initialization: "resume" as const }),
      previousProfiles: previous.map(segment => segment.profile),
    }
  );
}

// 仅在样本内写入现有原件格式，生产 journal 暂不允许在未结队列上切换配置。
export function capture(
  driver: ReplicaDriver,
  config: CapturedSourceConfiguration,
  write: (db: Database.Database) => void,
  layout?: string
) {
  const { db } = driver;
  db.transaction(() => {
    driver.start(config.tables);
    let bytes;
    try {
      write(db);
      bytes = driver.take();
    } finally {
      driver.stop();
    }
    const size = 512 * 1024;
    const tx = randomUUID();
    const prior = layout ? activeLayout(db, layout, config) : undefined;
    const id = db
      .prepare(
        "INSERT INTO replica_capture_batches(transaction_id,configuration,byte_length,part_count,payload_hash) VALUES(?,?,?,?,?)"
      )
      .run(
        tx,
        prior?.raw ?? canonicalJson(config),
        bytes.length,
        Math.ceil(bytes.length / size),
        hash(bytes)
      ).lastInsertRowid;
    for (let offset = 0; offset < bytes.length; offset += size) {
      const part = bytes.subarray(offset, offset + size);
      db.prepare("INSERT INTO replica_capture_parts VALUES(?,?,?,?)").run(
        id,
        offset / size,
        part,
        hash(part)
      );
    }
    if (prior) advanceLayout(db, config, prior, BigInt(id), tx, hash(bytes));
  })();
}

export function headers(db: Database.Database): CapturedSourceHeader[] {
  return db
    .prepare(`SELECT CAST(id AS TEXT) AS id,transaction_id AS transactionId,payload_hash AS payloadHash,
  byte_length AS length,part_count AS parts FROM replica_capture_batches ORDER BY replica_capture_batches.id`)
    .safeIntegers(false)
    .all() as CapturedSourceHeader[];
}

type Sample = (root: string, phase: string) => void;
export async function scenario(
  count: number,
  test: (live: ReplicaDriver, segments: Segment[], root: string) => Promise<void>,
  mib = 0,
  sample?: Sample,
  segmented = false
) {
  let layout: string | undefined;
  const root = mkdtempSync(join(tmpdir(), "replica-generations-"));
  const file = join(root, "live.db");
  const control = new ReplicaDriver();
  const segments: Segment[] = [];
  let live: ReplicaDriver | undefined;
  try {
    control.db.exec(schema);
    let version = 0;
    for (let ordinal = 0; ordinal < count; ordinal++) {
      const next = count === 1 ? extensions.length : (ordinal * extensions.length) / (count - 1);
      extend(control.db, version, next);
      const store = await openStore(control, segments, ordinal === 0);
      try {
        if (ordinal === 0) {
          await control.db.backup(file);
          live = new ReplicaDriver({}, file);
          if (mib) {
            const add = live.db.prepare("INSERT INTO padding(payload) VALUES(zeroblob(1048576))");
            live.db.transaction(() => {
              for (let i = 0; i < mib; i++) add.run();
            })();
          }
        }
        if (!live) throw new Error("起始库缺失");
        const { db } = live;
        db.pragma("journal_mode=WAL");
        const configuration = {
          sourceId: identity.source,
          epoch: identity.epoch,
          actor: identity.actor,
          generation: "1",
          profileHash: store.profile.hash,
          tables: ["cards", "history"],
        };
        const after = (ordinal * 15) / count,
          through = ((ordinal + 1) * 15) / count;
        const seal =
          segmented && ordinal > 0
            ? sealLayout(
                db,
                segments[ordinal - 1].configuration,
                layout ? JSON.stringify({ layout, through: "0" }) : null,
                ordinal
              )
            : undefined;
        db.transaction(() => {
          if (segmented && ordinal === 0)
            db.prepare(
              "INSERT INTO replica_capture_state VALUES('main',?,(SELECT schema_version FROM pragma_schema_version))"
            ).run(canonicalJson(configuration));
          if (ordinal) extend(db, version, next);
          if (seal) layout = seal.install(configuration, ordinal + 1);
          db.prepare("INSERT INTO layouts VALUES(?,?,?)").run(
            ordinal,
            after,
            canonicalJson(configuration)
          );
        })();
        const before = physical(control.db);
        expect(physical(db)).toEqual(before);
        for (let index = after; index < through; index++) {
          store.write(db => edit(db, index));
          capture(live, configuration, db => edit(db, index), layout);
        }
        store.reconcile();
        const afterEdits = physical(control.db);
        sample?.(root, "edited-" + ordinal);
        live.close();
        live = new ReplicaDriver({}, file);
        expect(physical(live.db)).toEqual(afterEdits);
        segments.push({
          configuration,
          profile: store.profile,
          version: next,
          after,
          through,
          before,
          afterEdits,
          expected: evidence(store),
        });
        version = next;
      } finally {
        store.close({ keepDatabase: true });
      }
    }
    if (!live) throw new Error("缺少试验库");
    await test(live, segments, root);
  } finally {
    if (live?.db.open) live.close();
    if (control.db.open) control.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const metadata = REPLICA_METADATA.filter(
  name => !name.startsWith("replica_capture_") && name !== "replica_install_context"
);

function pending(db: Database.Database, segments: Segment[], queue: CapturedSourceHeader[]) {
  const layouts = db
    .prepare("SELECT ordinal,after_id,configuration FROM layouts ORDER BY ordinal")
    .safeIntegers(false)
    .all();
  const expected = segments.map(({ after, configuration }, ordinal) => ({
    ordinal,
    after_id: after,
    configuration: canonicalJson(configuration),
  }));
  if (canonicalJson(layouts) !== canonicalJson(expected)) throw new Error("布局边界不匹配");
  const start = segments.findIndex(segment => segment.after + 1 === Number(queue[0]?.id));
  if (
    start < 0 ||
    queue.at(-1)?.id !== String(segments[segments.length - 1].through) ||
    queue.some((row, i) => Number(row.id) !== segments[start].after + 1 + i)
  )
    throw new Error("样本中存在缺失的原始事务");
  const profile = db
    .prepare("SELECT profile_hash FROM replica_state WHERE id='main'")
    .pluck()
    .get();
  if (profile !== segments[Math.max(0, start - 1)].profile.hash)
    throw new Error("已确认前缀与历史规则不匹配");
  return start;
}

export async function plan(
  live: ReplicaDriver,
  segments: Segment[],
  root: string,
  sample?: Sample
) {
  const directory = join(root, "work");
  const file = join(directory, "scratch.db");
  // 试验目录由单个任务独占，强退遗留的工作库没有确认效力。
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory);
  let scratch: ReplicaDriver | undefined;
  try {
    sample?.(root, "queued");
    await live.db.backup(file, { progress: () => 2048 });
    scratch = new ReplicaDriver({}, file);
    const { db } = scratch;
    const frozen = headers(db);
    const start = pending(db, segments, frozen);
    sample?.(root, "copied");
    for (let i = segments.length - 1; i >= start; i--) {
      const segment = segments[i];
      expect(physical(db)).toEqual(segment.afterEdits);
      rewindUpgradeTail(
        scratch,
        segment.configuration,
        BigInt(segment.after),
        () => createReplicaChangesetFile(directory),
        () => sample?.(root, "rewind-" + i)
      );
      expect(physical(db)).toEqual(segment.before);
      if (i > start) undo(db, segment.version, segments[i - 1].version);
      sample?.(root, "undo-" + i);
    }
    const candidates = [];
    for (let i = start; i < segments.length; i++) {
      const segment = segments[i];
      if (i > start) extend(db, segments[i - 1].version, segment.version);
      const receipts = frozen.filter(
        row => Number(row.id) > segment.after && Number(row.id) <= segment.through
      );
      const batches = live.db.transaction(() => readSmallCaptureBatches(live, receipts))();
      scratch.startDelta(metadata);
      try {
        const store = await openStore(scratch, segments.slice(0, i));
        try {
          for (const batch of batches) store.applyCaptured(batch);
          store.reconcile();
          expect(physical(db)).toEqual(segment.afterEdits);
          expect(evidence(store)).toEqual(segment.expected);
        } finally {
          store.close({ keepDatabase: true });
        }
        sample?.(root, "replay-" + i);
        candidates.push({
          configuration: segment.configuration,
          input: { receipts, bytes: scratch.takeDelta() },
        });
      } finally {
        scratch.stopDelta();
      }
    }
    return candidates;
  } finally {
    scratch?.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

export function install(live: ReplicaDriver, candidate: Awaited<ReturnType<typeof plan>>[number]) {
  installCapture({ driver: live }, candidate.configuration, candidate.input, "", () => {
    if (
      live.db.prepare("SELECT CAST(min(id) AS TEXT) FROM replica_capture_batches").pluck().get() !==
      candidate.input.receipts[0].id
    )
      throw new Error("REPLICA_PLAN_STALE");
    readSmallCaptureBatches(live, candidate.input.receipts);
  });
}
