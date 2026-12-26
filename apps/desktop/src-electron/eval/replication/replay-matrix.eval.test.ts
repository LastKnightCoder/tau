// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  canonicalJson,
  decodeReplicaEvent,
  type ReplicaCheckpoint,
} from "@tau/db-schema/replication";
import { measureReplicaWork, ReplicaDiagnostics } from "@tau/database-replication/diagnostics";
import { readReplicaAppliedHorizon } from "@tau/database-replication/applied-horizon";
import { mainReplicaStoreOptions } from "@tau/database-replication/main/storage";
import { ReplicaStore } from "@tau/database-replication/store";
import { AutomaticReplicaSync, bytesHash } from "@tau/database-replication/transport";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";
import { namespace, peer, policies } from "./fixture";

it.for(["来源写入", "接收原包", "安装事实"])(
  "%s时 SQLite 空间耗尽不推进应用水位，重开只补未完成的步骤",
  async (phase, { onTestFinished }) => {
    const directory = mkdtempSync(join(tmpdir(), "tau-replica-full-"));
    const file = join(directory, "receiver.db");
    const source = await peer(undefined, join(directory, "source.db"), "writer", {
      initialize: db => db.exec("INSERT INTO notes(id,title,body) VALUES(1,'note','old')"),
    });
    let target = await peer(source.checkpoint(), file, "receiver");
    onTestFinished(() => {
      if (source.driver.db.open) source.close();
      if (target.driver.db.open) target.close();
      rmSync(directory, { recursive: true, force: true });
    });
    source.reconcile();
    target.reconcile();
    const body = "edit".repeat(128 * 1024);
    const write = () => source.write(db => db.prepare("UPDATE notes SET body=?").run(body));
    const constrained = phase === "来源写入" ? source : target;
    const db = constrained.driver.db;
    if (phase !== "来源写入") write();
    if (phase === "安装事实") await receive(target, source.frames());
    const before = state(constrained);

    // 用连接级页数上限触发 SQLite 自身的回滚，不占满宿主磁盘。
    const limit = db.pragma("max_page_count", { simple: true });
    const pages = db.pragma("page_count", { simple: true });
    db.pragma("max_page_count=" + pages);
    try {
      const attempt = async () => {
        if (phase === "来源写入") write();
        else if (phase === "接收原包") await receive(target, source.frames());
        else target.reconcile();
      };
      await expect(attempt()).rejects.toMatchObject({ code: "SQLITE_FULL" });
    } finally {
      db.pragma("max_page_count=" + limit);
    }
    expect(state(constrained)).toEqual(before);
    expect(db.prepare("SELECT body FROM notes").pluck().get()).toBe("old");
    expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
    if (phase === "来源写入") {
      expect(source.frames()).toEqual([]);
      write();
    }
    if (phase === "接收原包")
      expect(db.prepare("SELECT event_id FROM replica_inbox").all()).toEqual([]);
    if (phase === "安装事实") expect(before.horizon.applied.writer).toBe("0");
    target.close();
    target = await peer(undefined, file, "receiver");
    if (phase !== "安装事实") await receive(target, source.frames());
    target.reconcile();
    expect(readReplicaAppliedHorizon(target.driver.db).applied.writer).toBe("1");
    expect(target.driver.db.prepare("SELECT body FROM notes").pluck().get()).toBe(body);
    expect(state(target)).toEqual(state(source));
    target.assertOriginalReplay();
  }
);

const { lateEventPolicy, replayByRow } = mainReplicaStoreOptions({}, {});
const prefixSize = 256;
const tailSize = 64;
const settingSequence = 128;

async function open(
  actor: string,
  checkpoint?: ReplicaCheckpoint,
  file = ":memory:",
  window?: false | { maxTransactions: number },
  reasons: string[] = []
) {
  return peer(checkpoint, file, actor, {
    initialize(db) {
      db.exec(
        "CREATE TABLE IF NOT EXISTS plugin_kv(key TEXT PRIMARY KEY NOT NULL,value TEXT NOT NULL)"
      );
      if (!checkpoint && actor === "source")
        db.exec(`INSERT INTO notes(id,title,body) VALUES(1,'note','start');
          INSERT INTO plugin_kv VALUES('setting','start')`);
    },
    policies: { ...policies, plugin_kv: { identity: "natural" } },
    storeOptions: {
      lateEventPolicy,
      replayByRow,
      eventWindow: window,
      diagnostics: new ReplicaDiagnostics({ ...namespace, actor }, event => {
        if (event.step === "replay" && event.action === "start" && event.reason)
          reasons.push(event.reason);
      }),
    },
  });
}

async function receive(store: ReplicaStore, frames: readonly Uint8Array[]) {
  for (const frame of frames)
    if ((await store.receive(frame)) !== "known") throw new Error("合法事件未进入收件箱");
}

function state(store: ReplicaStore) {
  return {
    rows: canonicalJson(store.logicalRows()),
    outcomes: store.outcomes(),
    horizon: readReplicaAppliedHorizon(store.driver.db),
  };
}

function confirmedProgress(store: ReplicaStore) {
  const record = store.preparePeerWatermark({
    schemaRevision: 1,
    now: 1,
    publishedSequence: store.localSequence(),
  });
  store.confirmPeer(bytesHash(record));
  return record;
}

it("本机基线只推进到共同进度，重开核验仅重放尾部且保留全部旧材料", async ({ onTestFinished }) => {
  const directory = mkdtempSync(join(tmpdir(), "tau-local-replay-"));
  const file = join(directory, "writer.db");
  let writer = await peer(undefined, file, "writer");
  const checkpoint = writer.checkpoint();
  const phone = await peer(checkpoint, ":memory:", "phone", {
    storeOptions: { eventWindow: false },
  });
  onTestFinished(() => {
    writer.close();
    phone.close();
    rmSync(directory, { recursive: true, force: true });
  });
  writer.write(db => db.exec("INSERT INTO notes(title,body) VALUES('note','first')"));
  for (let i = 2; i <= 500; i++)
    writer.write(db =>
      db
        .prepare("UPDATE notes SET body=?,done=?,completed_at=?")
        .run(String(i), i % 2, i % 2 ? i : null)
    );
  await receive(phone, writer.frames().slice(0, 299));
  phone.reconcile();
  expect(await writer.buildLocalReplayBaseline()).toBeUndefined();
  // 较早的日常回执尚未见到随后抵达的整组声明，不能单独封存第 299 条。
  const previous = confirmedProgress(phone);
  writer.registerPublication({ id: "at-boundary", events: ["writer#299", "writer#300"] });
  const originals = writer.frames();
  confirmedProgress(writer);
  expect(writer.receivePeer(previous)).toBe("known");
  const grouped = await writer.buildLocalReplayBaseline();
  if (!grouped) throw new Error("未能退到完整发布组之前的共同进度");
  expect(writer.assertLocalReplay(grouped)).toBe(true);
  expect(writer.replayDiagnostics.events).toBe(202);
  await receive(phone, originals.slice(298, 300));
  phone.reconcile();
  expect(writer.receivePeer(confirmedProgress(phone))).toBe("known");
  const queue = () =>
    writer.driver.db.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").pluck().all();
  const pending = queue();
  expect(pending).toContain("writer#500");
  const cache = await writer.buildLocalReplayBaseline();
  if (!cache) throw new Error("共同进度 300 未生成本机基线");
  writer.close();
  writer = await peer(undefined, file, "writer", {
    storeOptions: { initialization: "resume", localReplayBaseline: () => cache },
  });
  writer.reconcile();
  expect(writer.replayDiagnostics.events).toBe(200);
  const work = measureReplicaWork(writer.driver.db);
  expect(writer.assertLocalReplay(cache)).toBe(true);
  expect(work().decodedEvents).toBe(200);
  expect(writer.replayDiagnostics.events).toBe(200);
  await receive(phone, originals.slice(300));
  phone.reconcile();
  phone.assertOriginalReplay();
  expect(phone.replayDiagnostics.events).toBe(500);
  expect(state(writer)).toEqual(state(phone));
  const index = Math.floor(cache.length / 2);
  const flipped =
    cache.slice(0, index) +
    String.fromCharCode(cache.charCodeAt(index) ^ 1) +
    cache.slice(index + 1);
  expect(writer.assertLocalReplay(flipped)).toBe(false);
  expect(writer.replayDiagnostics.events).toBe(500);
  expect(writer.assertLocalReplay(cache.slice(0, -1))).toBe(false);
  expect(writer.replayDiagnostics.events).toBe(500);
  writer.assertOriginalReplay();
  expect(writer.replayDiagnostics.events).toBe(500);
  expect(writer.checkpoint()).toEqual(checkpoint);
  expect(writer.frames().map(bytesHash)).toEqual(originals.map(bytesHash));
  expect(queue()).toEqual(pending);
  writer.write(db => db.exec("UPDATE notes SET body='after'"));
  expect(writer.localSequence()).toBe("501");
  expect(queue()).toContain("writer#501");
}, 60000);

it("同一终值的异包前缀和迟到删除不能复用本机基线", async ({ onTestFinished }) => {
  const writer = await peer(undefined, ":memory:", "writer", {
    initialize: db => db.exec("INSERT INTO notes(title,body) VALUES('note','base')"),
  });
  const checkpoint = writer.checkpoint();
  const fork = await peer(checkpoint, ":memory:", "writer");
  const late = await peer(checkpoint, ":memory:", "offline");
  onTestFinished(() => {
    writer.close();
    fork.close();
    late.close();
  });
  for (const store of [writer, fork]) {
    store.write(db =>
      db.prepare("UPDATE notes SET body=?").run(store === writer ? "first" : "other")
    );
    store.write(db => db.exec("UPDATE notes SET body='same'"));
    confirmedProgress(store);
  }
  const cache = await writer.buildLocalReplayBaseline();
  if (!cache) throw new Error("已确认的完整历史未生成本机基线");
  expect(writer.assertLocalReplay(cache)).toBe(true);
  expect(writer.replayDiagnostics.events).toBe(0);
  expect(state(fork)).toEqual(state(writer));
  expect(fork.assertLocalReplay(cache)).toBe(false);
  expect(fork.replayDiagnostics.events).toBe(2);
  const forkCache = await fork.buildLocalReplayBaseline();
  if (!forkCache) throw new Error("独立分支未生成本机基线");
  fork.driver.db.exec("UPDATE replica_applications SET detail='{}' WHERE event_id='writer#1'");
  expect(() => fork.assertLocalReplay(forkCache)).toThrow("REPLICA_ROLLUP_INVALID");
  expect(() => fork.assertOriginalReplay()).toThrow("REPLICA_ROLLUP_INVALID");
  late.write(db => db.exec("DELETE FROM notes"));
  await receive(writer, late.frames());
  writer.reconcile();
  expect(writer.assertLocalReplay(cache)).toBe(false);
  expect(writer.replayDiagnostics.events).toBe(3);
  writer.assertOriginalReplay();
  expect(writer.driver.db.prepare("SELECT * FROM notes").all()).toEqual([]);
  expect(writer.logicalRows().some(row => row.deleted)).toBe(true);
});

it("规则升级后旧本机基线不再适用，完整重放能保留旧输入", async ({ onTestFinished }) => {
  let writer = await peer(undefined, ":memory:", "writer");
  onTestFinished(() => writer.close());
  const original = writer.profile;
  writer.write(db => db.exec("INSERT INTO notes(title,body) VALUES('note','before-upgrade')"));
  confirmedProgress(writer);
  const cache = await writer.buildLocalReplayBaseline();
  if (!cache) throw new Error("升级前未生成本机基线");
  writer.close({ keepDatabase: true });
  writer.driver.db.exec("ALTER TABLE notes ADD COLUMN extra TEXT NOT NULL DEFAULT 'legacy'");
  writer = await ReplicaStore.open(
    writer.driver,
    writer.configuration,
    policies,
    undefined,
    undefined,
    undefined,
    {
      initialization: "resume",
      previousProfiles: [original],
    }
  );
  expect(writer.assertLocalReplay(cache)).toBe(false);
  expect(writer.replayDiagnostics.events).toBe(1);
  expect(writer.driver.db.prepare("SELECT body,extra FROM notes").get()).toEqual({
    body: "before-upgrade",
    extra: "legacy",
  });
});

interface Scenario {
  name: string;
  before: Uint8Array[];
  pending: Uint8Array[];
  batch: number;
  restart?: boolean;
  window?: false | { maxTransactions: number };
}

async function measure(
  scenario: Scenario,
  checkpoint: ReplicaCheckpoint,
  expected: ReturnType<typeof state>
) {
  const directory =
    scenario.restart !== undefined ? mkdtempSync(join(tmpdir(), "tau-replay-")) : undefined;
  const file = directory ? join(directory, "receiver.db") : ":memory:";
  const reasons: string[] = [];
  let target = await open("receiver", checkpoint, file, scenario.window, reasons);
  try {
    target.reconcile();
    await receive(target, scenario.before);
    target.reconcile();
    const prior = target.outcomes();
    const waiting = prior.filter(outcome => outcome.status === "waiting").length;
    const conflicts = prior.filter(outcome => outcome.status === "conflict").length;
    if (scenario.restart) {
      target.close();
      target = await open("receiver", undefined, file, scenario.window, reasons);
    }
    const modes = { full: 0, window: 0, append: 0 };
    reasons.length = 0;
    let receiveMs = 0,
      reconcileMs = 0,
      planned = 0,
      decoded = 0;
    for (let i = 0; i < scenario.pending.length; i += scenario.batch) {
      const batch = scenario.pending.slice(i, i + scenario.batch);
      const start = performance.now();
      await receive(target, batch);
      const received = performance.now();
      const work = measureReplicaWork(target.driver.db);
      target.reconcile();
      reconcileMs += performance.now() - received;
      receiveMs += received - start;
      decoded += work().decodedEvents;
      const { mode, events } = target.replayDiagnostics;
      modes[mode]++;
      planned += events;
    }
    // 原件对账本身会强制重放，先截取测量区间的原因。
    const triggers = [...new Set(reasons)];
    const db = target.driver.db;
    expect(state(target), scenario.name).toEqual(expected);
    expect(db.prepare("SELECT body FROM notes").pluck().get()).toBe(
      "edit-" + (prefixSize + tailSize)
    );
    expect(db.prepare("SELECT value FROM plugin_kv").pluck().get()).toBe("offline");
    expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
    expect(db.pragma("foreign_key_check")).toEqual([]);
    target.assertOriginalReplay();
    return {
      name: scenario.name,
      batch: scenario.batch,
      incoming: scenario.pending.length,
      waiting,
      conflicts,
      ...modes,
      planned,
      decoded,
      reasons: triggers,
      receiveMs: Number(receiveMs.toFixed(2)),
      reconcileMs: Number(reconcileMs.toFixed(2)),
    };
  } finally {
    target.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
}

async function concurrent(checkpoint: ReplicaCheckpoint, frames: Uint8Array[], gap: number) {
  const offline = await open("offline", checkpoint);
  try {
    await receive(offline, frames.slice(0, -gap));
    offline.reconcile();
    offline.write(db => db.exec("UPDATE notes SET title='offline title'"));
    const title = offline
      .frames()
      .find(
        frame => decodeReplicaEvent(frame, offline.profile, offline.limits).actor === "offline"
      );
    if (!title) throw new Error("缺少离线标题修改");
    await receive(offline, frames.slice(-gap));
    offline.reconcile();
    expect(offline.driver.db.prepare("SELECT title FROM notes").pluck().get()).toBe(
      "offline title"
    );
    const expected = state(offline);
    const scenario = { name: "title-" + gap, before: frames, pending: [title], batch: 1 };
    const samples = [await measure(scenario, checkpoint, expected)];
    if (gap === 2) {
      for (const restart of [false, true])
        samples.push(
          await measure(
            { ...scenario, name: restart ? "reopen" : "warm-file", restart },
            checkpoint,
            expected
          )
        );
      samples.push(
        await measure({ ...scenario, name: "no-window", window: false }, checkpoint, expected)
      );
    }
    if (gap === 2 || gap === 64)
      samples.push(
        await measure(
          { ...scenario, name: "wider-" + gap, window: { maxTransactions: 64 } },
          checkpoint,
          expected
        )
      );
    return samples;
  } finally {
    offline.close();
  }
}

it.runIf(process.env.TAU_REPLAY_MATRIX === "1")(
  "离线缺口、历史冲突与分轮乱序交付不改变独立修改和裁决，重开后仍与原件一致",
  async ({ onTestFinished }) => {
    const source = await open("source");
    onTestFinished(() => source.close());
    const checkpoint = source.checkpoint();
    source.write(db => db.exec("INSERT INTO folders(title) VALUES('shared')"));
    for (let i = 2; i <= prefixSize + tailSize; i++)
      source.write(db => {
        if (i === settingSequence) db.exec("UPDATE plugin_kv SET value='offline'");
        else db.prepare("UPDATE notes SET body=? WHERE id=1").run("edit-" + i);
      });
    const frames = source.frames();
    const before = frames.slice(0, prefixSize),
      pending = frames.slice(prefixSize);
    const reverse = [...pending].reverse();
    const delayed = (gap: number): Scenario => {
      const prefix = [...frames];
      const held = prefix.splice(frames.length - gap - 1, 1);
      return { name: "late-" + gap, before: prefix, pending: held, batch: 1 };
    };
    const scenarios: Scenario[] = [
      ...[0, 2, 64, frames.length - settingSequence].map(delayed),
      { ...delayed(64), name: "late-wider", window: { maxTransactions: 64 } },
      { name: "ordered", before, pending, batch: 1 },
      ...[1, 8, 32, tailSize].map(batch => ({ name: "reverse", before, pending: reverse, batch })),
    ];
    const reference = state(source);
    const samples = [];
    for (const gap of [2, 32, 33, 64]) samples.push(...(await concurrent(checkpoint, frames, gap)));
    for (const scenario of scenarios) samples.push(await measure(scenario, checkpoint, reference));

    // 让故障先完成裁决，再送无关增量，区分冲突当轮的回退与后续的重复开销。
    for (const fault of ["unique", "equivocation"]) {
      const other = await open(fault === "unique" ? "other" : "source", checkpoint);
      onTestFinished(() => other.close());
      other.write(db =>
        db
          .prepare("INSERT INTO folders(title) VALUES(?)")
          .run(fault === "unique" ? "shared" : "different")
      );
      const oracle = await open("oracle", checkpoint, ":memory:", false);
      onTestFinished(() => oracle.close());
      await receive(oracle, [...other.frames(), ...frames]);
      oracle.reconcile();
      expect(oracle.outcomes().some(outcome => outcome.status === "conflict")).toBe(true);
      const expected = state(oracle);
      for (const batch of [1, 8, tailSize])
        samples.push(
          await measure(
            {
              name: fault,
              before: [...before, ...other.frames()],
              pending,
              batch,
            },
            checkpoint,
            expected
          )
        );
    }
    console.info("增量重放矩阵", JSON.stringify(samples));
  },
  180000
);

it.for([false, true])(
  "三端交错收件时，冲突、依赖和水位在每次提交后都与冷端一致，发布组=%s",
  { timeout: 60000 },
  async (grouped, { onTestFinished }) => {
    const seed = await open("source");
    onTestFinished(() => seed.close());
    const checkpoint = seed.checkpoint();
    const frames: Uint8Array[] = [];
    for (const actor of ["alpha", "beta", "gamma"]) {
      const writer = await open(actor, checkpoint);
      onTestFinished(() => writer.close());
      writer.write(db => db.exec("INSERT INTO folders(title) VALUES('shared')"));
      writer.write(db =>
        db.prepare("INSERT INTO notes(folder_id,title,body) VALUES(1,?,'child')").run(actor)
      );
      for (let i = 0; i < 6; i++)
        writer.write(db => db.prepare("UPDATE notes SET body=? WHERE id=1").run(actor + i));
      writer.write(db => db.prepare("UPDATE plugin_kv SET value=?").run(actor));
      writer.write(db => db.prepare("INSERT INTO opaque(bits) VALUES(?)").run(Buffer.from(actor)));
      if (grouped) writer.registerPublication({ id: actor, events: [actor + "#3", actor + "#5"] });
      frames.push(...writer.frames());
    }
    // 压力矩阵遍历与 30 个输入互质的步长，覆盖顺序、倒序和跨来源穿插。
    const strides =
      process.env.TAU_REPLAY_MATRIX === "1" ? [1, 7, 11, 13, 17, 19, 23, 29] : [7, 17];
    for (const step of strides) {
      const target = await open("receiver", checkpoint);
      onTestFinished(() => target.close());
      target.reconcile();
      const delivered = new Set<Uint8Array>();
      for (let i = 0; i < frames.length; i++) {
        const frame = frames[(i * step) % frames.length];
        if (!frame) throw new Error("收件排列不完整");
        delivered.add(frame);
        await receive(target, [frame, frame]);
        target.reconcile();
        const oracle = await open("oracle", checkpoint, ":memory:", false);
        try {
          await receive(oracle, [...delivered].reverse());
          oracle.reconcile();
          expect(state(target), "step=" + step + ", round=" + i).toEqual(state(oracle));
          expect(target.driver.db.pragma("foreign_key_check")).toEqual([]);
        } finally {
          oracle.close();
        }
      }
      expect(delivered.size).toBe(frames.length);
      target.assertOriginalReplay();
    }
  }
);

it.runIf(process.env.TAU_REPLAY_MATRIX === "1")(
  "交错补齐父子依赖与独立编辑时每轮可见事实、等待和冲突均与原件一致",
  async ({ onTestFinished }) => {
    const seed = await open("source");
    onTestFinished(() => seed.close());
    const checkpoint = seed.checkpoint();
    seed.write(db => db.exec("INSERT INTO folders(title) VALUES('shared')"));
    for (let i = 1; i < prefixSize; i++)
      seed.write(db => db.prepare("UPDATE notes SET body=? WHERE id=1").run("seed-" + i));
    const prefix = seed.frames();
    const samples = [];
    for (const name of [
      "chain",
      "group",
      "mixed",
      "conflict",
      "conflict-late",
      "by-row",
      "outside",
    ]) {
      const writer = await open("zeta", checkpoint);
      const target = await open("receiver", checkpoint);
      onTestFinished(() => {
        writer.close();
        target.close();
      });
      const conflict = name.startsWith("conflict");
      if (!conflict) await receive(writer, prefix);
      writer.reconcile();
      if (name === "by-row") {
        for (const value of ["v0", "v1", "v2"])
          writer.write(db => db.prepare("UPDATE plugin_kv SET value=?").run(value));
      } else {
        writer.write(db =>
          db.prepare("INSERT INTO folders(title) VALUES(?)").run(conflict ? "shared" : "parent")
        );
        writer.write(db =>
          db.exec(
            "INSERT INTO notes(folder_id,title,body) SELECT max(id),'child','v1' FROM folders"
          )
        );
        writer.write(db => db.exec("UPDATE notes SET body='v2' WHERE title='child'"));
      }
      if (name === "group") writer.registerPublication({ id: name, events: ["zeta#1", "zeta#2"] });
      if (name === "conflict") {
        await receive(writer, prefix);
        writer.reconcile();
      }
      const count = name === "outside" || name === "by-row" ? 40 : 8;
      for (let i = 0; i < count; i++)
        writer.write(db => db.prepare("INSERT INTO opaque(wide) VALUES(?)").run(i));
      const [parent, child, update, ...edits] = writer.frames().slice(-(count + 3));
      if (!parent || !child || !update || edits.length !== count)
        throw new Error("父子交错输入缺失");
      target.reconcile();
      const delivered = [...prefix, ...(conflict ? [parent] : []), child, update];
      if (name === "mixed") delivered.push(...edits.splice(0, 4));
      await receive(target, delivered);
      target.reconcile();
      expect(
        target
          .outcomes()
          .filter(item => item.status === "waiting")
          .map(item => item.event)
      ).toEqual(["zeta#2", "zeta#3"]);
      const rounds = count > 8 ? [edits] : edits.map(edit => [edit]);
      if (!conflict) rounds.push([parent]);
      const modes = { full: 0, window: 0, append: 0 };
      let planned = 0,
        elapsed = 0;
      for (const batch of rounds) {
        const start = performance.now();
        await receive(target, batch);
        target.reconcile();
        elapsed += performance.now() - start;
        const { mode, events } = target.replayDiagnostics;
        modes[mode]++;
        planned += events;
        delivered.push(...batch);
        const oracle = await open("oracle", checkpoint, ":memory:", false);
        try {
          await receive(oracle, [...delivered].reverse());
          oracle.reconcile();
          expect(state(target), name + " round " + delivered.length).toEqual(state(oracle));
          expect(target.driver.db.pragma("foreign_key_check")).toEqual([]);
        } finally {
          oracle.close();
        }
      }
      const visible =
        name === "by-row"
          ? "SELECT value FROM plugin_kv"
          : "SELECT body FROM notes WHERE title='child'";
      expect(target.driver.db.prepare(visible).pluck().get()).toBe(conflict ? undefined : "v2");
      target.assertOriginalReplay();
      samples.push({ name, ...modes, planned, elapsed });
    }
    console.info("交错依赖矩阵", JSON.stringify(samples));
  },
  120000
);

it.runIf(process.env.TAU_REPLAY_MATRIX === "1")(
  "回环 HTTP 上连续编辑、突发输入、离线补传和历史冲突都能交付完整末值",
  async ({ onTestFinished }) => {
    const directory = mkdtempSync(join(tmpdir(), "tau-replica-rounds-"));
    const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
    const provider = new LoopbackReplicaProvider(relay.url, relay.token);
    const reasons: string[] = [];
    const source = await open(
      "source",
      undefined,
      join(directory, "source.db"),
      undefined,
      reasons
    );
    const target = await open(
      "receiver",
      source.checkpoint(),
      join(directory, "receiver.db"),
      undefined,
      reasons
    );
    const connect = (store: ReplicaStore) =>
      new AutomaticReplicaSync(
        store,
        {
          get: provider.get.bind(provider),
          putImmutable: provider.putImmutable.bind(provider),
          changes: provider.changes.bind(provider),
          list: provider.list.bind(provider),
        },
        1,
        60000
      );
    const sender = connect(source),
      receiver = connect(target);
    onTestFinished(async () => {
      await Promise.all([sender.stop(), receiver.stop()]);
      await relay.close();
      source.close();
      target.close();
      rmSync(directory, { recursive: true, force: true });
    });
    let sequence = 0;
    const edit = (text: string) => {
      const value = text + ++sequence;
      source.write(db => db.prepare("UPDATE notes SET body=?").run(value));
      return value;
    };
    const check = target.driver.db.prepare("SELECT body FROM notes").pluck();
    for (let index = 0; index < prefixSize; index++) edit("seed");
    await sender.start();
    await receiver.start();
    expect(state(target)).toEqual(state(source));
    const samples = [];
    async function measureDelivery(name: string, batch: number, size = 0) {
      const text = "x".repeat(size);
      const elapsed: number[] = [],
        send: number[] = [],
        receive: number[] = [],
        writes: number[] = [];
      reasons.length = 0;
      for (let round = 0; round < 10; round++) {
        const start = performance.now();
        let value = "";
        for (let i = 0; i < batch; i++) value = edit(text);
        const written = performance.now();
        await sender.flush();
        const sent = performance.now();
        await receiver.flush();
        const actual = check.get();
        const visible = performance.now();
        writes.push(written - start);
        send.push(sent - written);
        receive.push(visible - sent);
        elapsed.push(visible - start);
        expect(actual).toBe(value);
      }
      samples.push({ name, batch, size, full: reasons.length, elapsed, writes, send, receive });
      expect(state(target)).toEqual(state(source));
      target.assertOriginalReplay();
      source.assertOriginalReplay();
    }
    await measureDelivery("ordered", 1);
    await measureDelivery("burst", 8);
    await measureDelivery("large", 1, 64 * 1024);

    // 暂停发送泵，按相反顺序逐件发布同一条笔记的后继版本。
    await sender.stop();
    const prior = check.get();
    const count = 24;
    const start = performance.now();
    reasons.length = 0;
    let last = "";
    for (let i = 0; i < count; i++) last = edit("offline");
    const frames = source.frames().slice(-count).reverse();
    for (const [index, frame] of frames.entries()) {
      await provider.putImmutable(receiver.eventsRoot + bytesHash(frame) + ".bin", frame);
      await receiver.flush();
      expect(check.get()).toBe(index === count - 1 ? last : prior);
    }
    samples.push({
      name: "reverse",
      count,
      full: reasons.length,
      elapsed: [performance.now() - start],
    });
    expect(state(target)).toEqual(state(source));
    target.assertOriginalReplay();

    await receiver.stop();
    await measurePush(false);
    await receiver.start();
    const duplicate = "INSERT INTO folders(title) VALUES('shared')";
    source.write(db => db.exec(duplicate));
    target.write(db => db.exec(duplicate));
    await sender.start();
    await receiver.flush();
    await sender.flush();
    expect(state(target)).toEqual(state(source));
    expect(target.outcomes().some(outcome => outcome.status === "conflict")).toBe(true);
    await measureDelivery("conflict", 1);
    await Promise.all([sender.stop(), receiver.stop()]);
    await measurePush(true);
    async function measurePush(conflict: boolean) {
      const push = new AutomaticReplicaSync(source, provider, 1, 60000);
      const watch = new AutomaticReplicaSync(target, provider, 1, 60000);
      try {
        await push.start();
        await watch.start();
        await vi.waitFor(() => {
          expect(push.status.watchState).toBe("connected");
          expect(watch.status.watchState).toBe("connected");
        });
        const input = async (name: string, batch: number, size = 0) => {
          const text = name + "x".repeat(size);
          const elapsed: number[] = [],
            writes: number[] = [];
          reasons.length = 0;
          // 以真实远端提交为终点，计入唤醒和推送，计时区间不主动冲刷。
          for (let i = 0; i < 10; i++) {
            const visible = Promise.withResolvers<void>();
            const expected = text + (sequence + batch);
            const release = target.onCommitted(change => {
              if (change.origin === "remote" && check.get() === expected) visible.resolve();
            });
            try {
              const started = performance.now();
              for (let editIndex = 0; editIndex < batch; editIndex++) edit(text);
              writes.push(performance.now() - started);
              await visible.promise;
              elapsed.push(performance.now() - started);
            } finally {
              release();
            }
            await Promise.all([push.flush(), watch.flush()]);
          }
          samples.push({ name, batch, size, full: reasons.length, elapsed, writes });
          expect(state(target)).toEqual(state(source));
          target.assertOriginalReplay();
          source.assertOriginalReplay();
        };
        if (conflict) await input("push-conflict", 1);
        else {
          await input("push-ordered", 1);
          await input("push-burst", 8);
          await input("push-large", 1, 64 * 1024);
        }
      } finally {
        await Promise.all([push.stop(), watch.stop()]);
      }
    }
    console.info("端到端重放矩阵", JSON.stringify(samples));
  },
  180000
);
