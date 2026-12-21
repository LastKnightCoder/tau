// @vitest-environment node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { serialize } from "node:v8";
import { setImmediate } from "node:timers/promises";
import { it } from "vitest";
import { standardReplicaCodecs } from "@tau/collaboration/replication";
import {
  canonicalJson,
  encodeReplicaEvent,
  referenceKey,
  sqlValue,
  wrapReplicaPublicationFrame,
} from "@tau/db-schema/replication";
import {
  ReplicaDiagnostics,
  replicaWork,
  type ReplicaDiagnosticEvent,
} from "@tau/database-replication/diagnostics";
import { inflateReplicaFields } from "@tau/database-replication/large-field";
import { replicaFieldObjectName } from "@tau/database-replication/large-field-transport";
import {
  buildVerifiedReplicaRollup,
  type RollupVerification,
} from "@tau/database-replication/rollup-maintenance";
import { prepareReplicaRollupSource } from "@tau/database-replication/rollup-state";
import { publishReplicaRollup, readReplicaRollup } from "@tau/database-replication/rollup-transfer";
import { ReplicaRows } from "@tau/database-replication/rows";
import { ReplicaStore } from "@tau/database-replication/store";
import { bytesHash, libraryObjectRoot } from "@tau/database-replication/transport";
import {
  baselineDigest,
  recoverReplayPrefix,
  replayEvidence,
} from "../../../../../packages/database-replication/src/rollup-replay";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { policies, schema } from "./fixture";

const mode = process.env.TAU_CHECKPOINT_BENCH;
const count = Number(process.env.TAU_CHECKPOINT_EVENTS ?? 10000);
const runs = Number(process.env.TAU_CHECKPOINT_RUNS ?? 3);
const suffix = 300;
const directory = resolve(
  process.env.TAU_CHECKPOINT_DIR ?? `../../output/replica-checkpoint/${count}`
);
const file = join(directory, "source.db");
const config = { source: "offline-replay", epoch: "epoch", actor: "desktop" };
const rules = { ...policies, notes: { ...policies.notes, codecs: { body: "yjs-text@2" } } };
const options = {
  protocolEpoch: 1,
  compatibleReadEpochs: [],
  eventWindow: false as const,
  verificationScope: () => "2026-12-20",
};
const now = () => performance.now();
const rss = () => Math.round(process.resourceUsage().maxRSS / 1024);
const log = (record: object) =>
  console.info("CHECKPOINT", JSON.stringify({ count, suffix, ...record }));

// 与真实提供方隔离，只读写本轮夹具目录。
function archive() {
  let stored = 0,
    read = 0;
  const path = (name: string) => join(directory, createHash("sha256").update(name).digest("hex"));
  function get(name: string) {
    if (!existsSync(path(name))) return;
    const bytes = readFileSync(path(name));
    read += bytes.length;
    return bytes;
  }
  return {
    get stored() {
      return stored;
    },
    get read() {
      return read;
    },
    field: (kind: Parameters<typeof replicaFieldObjectName>[1], hash: string) =>
      get(replicaFieldObjectName(libraryObjectRoot(config.source, config.epoch), kind, hash)),
    async get(name: string) {
      return get(name);
    },
    async putImmutable(name: string, bytes: Uint8Array) {
      if (existsSync(path(name))) return assert.deepEqual(get(name), Buffer.from(bytes));
      writeFileSync(path(name), bytes, { flag: "wx" });
      stored += bytes.length;
      await setImmediate();
    },
    async list(): Promise<never> {
      throw new Error("离线核验不列举远端对象");
    },
  };
}

async function open(create: boolean, trace: ReplicaDiagnosticEvent[], receipt = false) {
  const driver = new ReplicaDriver(
    receipt ? { verificationHost: { getPath: () => directory } } : {},
    file
  );
  if (create) {
    driver.db.exec(schema);
    driver.db.exec(`INSERT INTO folders(id,title) VALUES(1,'工作');
    WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<192)
    INSERT INTO notes(id,folder_id,title,body) SELECT i,1,'标题'||i,'共同正文'||i FROM ids;
    INSERT INTO opaque(id,wide) VALUES(1,42),(2,100);`);
  }
  return ReplicaStore.open(driver, config, rules, undefined, undefined, standardReplicaCodecs, {
    ...options,
    initialization: create ? "create" : "resume",
    diagnostics: new ReplicaDiagnostics(config, event => trace.push(event)),
  });
}

function fingerprint(store: ReplicaStore) {
  const db = store.driver.db;
  assert.deepEqual(db.pragma("foreign_key_check"), []);
  assert.equal(store.peerPosition().settled, true);
  const digest = createHash("sha256")
    .update(canonicalJson(store.logicalRows()))
    .update(canonicalJson(store.peerPosition()));
  for (const table of [
    "folders",
    "notes",
    "opaque",
    "links",
    "replica_state",
    "replica_identity",
    "replica_events",
    "replica_applications",
    "replica_publications",
    "replica_publication_members",
    "replica_inbox",
    "replica_outbox",
  ]) {
    digest.update(table);
    for (const row of db.prepare(`SELECT * FROM ${table} ORDER BY 1`).raw().iterate())
      digest.update(serialize(row));
  }
  return digest.digest("hex");
}

async function prepare() {
  mkdirSync(directory, { recursive: true });
  assert(!existsSync(file), "请为每组样本使用新的空目录");
  const store = await open(true, [], true);
  const db = store.driver.db;
  try {
    const notes = store.logicalRows().filter(row => row.ref.table === "notes");
    let clock = 0;
    const seq = { phone: 0, tablet: 0 };
    let previous = "";
    const append = async (n: number) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        for (let i = 0; i < n; i++) {
          // 长历史的合成和归档都在同一测试进程，分批释放事件循环以处理测试通信。
          if (i % 2048 === 0) await setImmediate();
          const actor = i % 4 < 2 ? "phone" : "tablet";
          const sequence = ++seq[actor];
          const id = actor + "#" + sequence;
          const raw = encodeReplicaEvent({
            protocol: 1,
            source: config.source,
            epoch: config.epoch,
            profile: store.profile.hash,
            actor,
            sequence: String(sequence),
            clock: String(++clock),
            id,
            dependencies: previous ? [previous] : [],
            mutations: [
              {
                kind: "update",
                row: notes[i % notes.length].ref,
                fields: { title: { kind: "values", values: [sqlValue("编辑" + clock)] } },
              },
            ],
          });
          const packet =
            i < 2
              ? wrapReplicaPublicationFrame(
                  raw,
                  canonicalJson({
                    id: "pair-" + (clock - i),
                    events: ["phone#" + (sequence - i), "phone#" + (sequence - i + 1)],
                  })
                )
              : raw;
          if ((await store.receive(packet, 1)) !== "known") throw new Error("原包未接纳 " + id);
          previous = id;
        }
        db.exec("COMMIT");
      } finally {
        if (db.inTransaction) db.exec("ROLLBACK");
      }
      store.reconcile();
    };
    const settle = () => {
      const position = store.peerPosition();
      assert(position.settled);
      store.receivePeer(
        store.preparePeerWatermark({
          schemaRevision: 1,
          publishedSequence: position.localSequence,
          now: clock,
        })
      );
    };
    store.write(tx => {
      tx.exec("UPDATE notes SET body='检查点之前的共同正文' WHERE id=1");
      tx.prepare("UPDATE opaque SET bits=? WHERE id=1").run(Buffer.alloc(1100000, 0x25));
    });
    clock = 1;
    await append(count - 1);
    settle();
    log({ phase: "settled", clock });
    const provider = archive();
    const verification: RollupVerification = {};
    const started = now();
    const old = await buildVerifiedReplicaRollup(
      store,
      provider,
      1,
      rules,
      options,
      undefined,
      undefined,
      verification
    );
    assert(verification.confirmed);
    assert.equal(verification.replayed, count);
    const touched = [...new ReplicaRows(db, store.profile).modifiedRows()].map(row =>
      referenceKey(row.ref)
    );
    const applied = db
      .prepare("SELECT event_id FROM replica_applications WHERE status='applied' ORDER BY event_id")
      .pluck()
      .all();
    assert.equal(applied.length, count);
    const ids = JSON.stringify(applied);
    writeFileSync(join(directory, "applied.json"), ids);
    const proof = { id: old.id, inputs: verification.confirmed.inputs };
    const cut = JSON.stringify({ proof, touched });
    writeFileSync(join(directory, "cut.json"), cut);
    log({
      phase: "checkpoint",
      buildMs: now() - started,
      archiveBytes: provider.stored,
      proofBytes: Buffer.byteLength(cut),
      idBytes: Buffer.byteLength(ids),
      rows: old.manifest.currentRowCount,
      fields: old.manifest.fieldRoots?.length,
      peakMiB: rss(),
    });
    await setImmediate();
    await append(suffix - 1);
    store.write(tx =>
      tx.exec(
        "UPDATE notes SET body='检查点之后的共同正文' WHERE id=1;UPDATE opaque SET wide=99 WHERE id=1;DELETE FROM opaque WHERE id=2"
      )
    );
    settle();
    const begin = now();
    const latest = await publishReplicaRollup(provider, await prepareReplicaRollupSource(store, 1));
    const currentMs = now() - begin;
    const original = fingerprint(store);
    const bytes = Number(
      db.prepare("SELECT sum(length(payload)) FROM replica_events").pluck().get()
    );
    const events = Number(db.prepare("SELECT count(*) FROM replica_events").pluck().get());
    assert.equal(events, count + suffix);
    assert.equal(db.prepare("SELECT count(*) FROM replica_outbox").pluck().get(), 2n);
    writeFileSync(
      join(directory, "expected.json"),
      JSON.stringify({ original, current: latest.id, bytes, count })
    );
    log({ phase: "fixture", currentMs, original, bytes, events, peakMiB: rss() });
  } finally {
    store.close();
  }
}

type Cut = { proof: { id: string; inputs: string }; touched: string[] };
type Expected = { original: string; current: string; bytes: number; count: number };
async function restore(store: ReplicaStore, expected: Expected, suffixOnly: boolean) {
  const provider = archive();
  const start = now();
  const { proof, touched }: Cut = JSON.parse(readFileSync(join(directory, "cut.json"), "utf8"));
  const read = (id: string) => readReplicaRollup(provider, { ...config, id, protocolEpoch: 1 });
  const old = await read(proof.id);
  let applied: ReadonlySet<string> | undefined;
  if (suffixOnly) {
    // 上界假设前缀已由连续证据核验，仍须从磁盘恢复旧状态、依赖集合和大字段。
    applied = new Set<string>(JSON.parse(readFileSync(join(directory, "applied.json"), "utf8")));
  } else {
    const latest = await read(expected.current);
    const baseline = await baselineDigest(store.publicationCheckpointSource());
    const material = bytesHash(await store.schemaMaterial());
    applied = replayEvidence(store.driver.db, latest, baseline, material, {
      proof,
      material: old,
    })?.applied;
  }
  assert(applied && applied.size === count, "历史输入证明未通过");
  const checked = now();
  const prefix = await recoverReplayPrefix(
    old,
    store.profile,
    applied,
    new Set(touched),
    () => undefined,
    bytes => inflateReplicaFields(bytes, provider.field)
  );
  assert(prefix, "历史状态页未通过核验");
  const db = store.driver.db;
  if (suffixOnly) {
    // 只在夹具的临时命名空间限制原包读取范围。严格追加和发布组边界已在对照路径检查。
    assert.match(old.manifest.clock, /^[1-9][0-9]*$/);
    db.exec(
      `CREATE TEMP VIEW replica_events AS SELECT * FROM main.replica_events WHERE lamport>${old.manifest.clock}`
    );
  }
  return {
    prefix,
    checkMs: checked - start,
    restoreMs: now() - checked,
    archiveRead: provider.read,
  };
}

const paths = ["full", "prefix", "suffix", "receipt"] as const;
async function measure(path: (typeof paths)[number], run: number) {
  const expected: Expected = JSON.parse(readFileSync(join(directory, "expected.json"), "utf8"));
  assert.equal(expected.count, count);
  const trace: ReplicaDiagnosticEvent[] = [];
  const start = now();
  const store = await open(false, trace, path === "receipt");
  const db = store.driver.db;
  try {
    const opened = now();
    const recovery =
      path === "prefix" || path === "suffix"
        ? await restore(store, expected, path === "suffix")
        : undefined;
    const ready = now();
    try {
      if (path === "receipt") await store.prepareOpening(async () => undefined);
      else store.assertOriginalReplay(recovery?.prefix);
    } finally {
      if (path === "suffix") db.exec("DROP VIEW IF EXISTS temp.replica_events");
    }
    const end = now(),
      peakMiB = rss();
    const plan = trace.find(event => event.action === "prepared" && event.phase === "plan");
    if (path === "receipt") {
      assert(
        trace.some(e => e.step === "receipt-read" && e.reason === "receipt-hit"),
        JSON.stringify(trace)
      );
      assert.equal(plan, undefined);
      assert.equal(replicaWork(db).decodedEvents, 0);
    } else {
      assert(plan);
      assert.equal(plan.applied, path === "full" ? count + suffix : suffix);
      assert.equal(store.replayDiagnostics.events, plan.applied);
      assert.equal(plan.waiting, 0);
      assert.equal(plan.conflicts, 0);
      assert.equal(
        (plan.decodedEvents ?? 0) - (plan.replayReloads ?? 0),
        path === "suffix" ? suffix : count + suffix
      );
    }
    const digest = fingerprint(store);
    assert.equal(digest, expected.original);
    log({
      path,
      run,
      totalMs: end - start,
      openMs: opened - start,
      checkMs: recovery?.checkMs,
      restoreMs: recovery?.restoreMs,
      replayMs: end - ready,
      archiveRead: recovery?.archiveRead,
      verifyMs: plan?.verifyMs,
      readMs: plan?.readMs,
      mergeMs: plan?.mergeMs,
      validateMs: plan?.validateMs,
      packetReads: (plan?.decodedEvents ?? 0) + (path === "prefix" ? count + suffix : 0),
      decoded: plan?.decodedEvents ?? 0,
      decodedBytes: plan?.decodedEventBytes,
      merged: plan?.applied ?? 0,
      validated: plan?.replayValidationRows ?? 0,
      reloads: plan?.replayReloads,
      peakMiB,
      digest,
    });
  } finally {
    store.close();
  }
}

it.runIf(!!mode)(
  "离线检查点与原基线完整重放逐项对账",
  async () => {
    assert(Number.isSafeInteger(count) && count >= 500 && Number.isSafeInteger(runs) && runs > 0);
    if (mode === "prepare" || mode === "all") await prepare();
    if (mode === "prepare") return;
    const selected = paths.filter(path => mode === "all" || mode === path);
    assert(selected.length);
    for (let i = 0; i < runs; i++)
      for (const path of selected) {
        await setImmediate();
        await measure(path, i);
      }
  },
  1800000
);
