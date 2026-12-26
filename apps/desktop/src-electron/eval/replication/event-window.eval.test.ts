// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { BroadcastChannel } from "node:worker_threads";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { canonicalJson, decodeReplicaEvent, encodeReplicaEvent } from "@tau/db-schema/replication";
import type { ReplicaCheckpoint, ReplicaValueCodec } from "@tau/db-schema/replication";
import { buildIncrementalReader, peer, binding, namespace, schema, policies } from "./fixture";
import { ReplicaStore, type ReplicaStoreOptions } from "@tau/database-replication/store";
import { mainReplicaStoreOptions } from "@tau/database-replication/main/storage";
import { desktopReconcileScheduler } from "../../main/modules/database-replication/background-plan";
import { ReplicaDiagnostics } from "@tau/database-replication/diagnostics";
import { openDesktopReplicaRollupSnapshot } from "../../main/modules/database-replication/rollup-snapshot";
import { reserveDesktopRollup } from "../../main/modules/database-replication/rollup-process";
import { desktopIncrementalPlanner } from "../../main/modules/database-replication/incremental-plan";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { walkVisitsReplicationPolicy } from "@tau/db-schema/schema/main/50_learning.replication";
import { standardReplicaCodecs } from "@tau/collaboration/replication";
import type { EventWindowLimits } from "@tau/database-replication/event-window";

const stores: ReplicaStore[] = [],
  directories: string[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) if (store.driver.db.open) store.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
async function make(
  checkpoint?: ReplicaCheckpoint,
  actor = "local",
  window?: false | EventWindowLimits,
  file = ":memory:"
) {
  const store = await peer(checkpoint, file, actor, { storeOptions: { eventWindow: window } });
  stores.push(store);
  return store;
}
async function apply(store: ReplicaStore, frames: readonly Uint8Array[]) {
  for (const frame of frames) {
    const status = await store.receive(frame);
    expect(
      status,
      JSON.stringify(
        store.driver.db.prepare("SELECT detail FROM replica_inbox WHERE status='invalid'").all()
      )
    ).toBe("known");
  }
  store.reconcile();
}
function equal(warm: ReplicaStore, cold: ReplicaStore) {
  expect(canonicalJson(warm.logicalRows())).toBe(canonicalJson(cold.logicalRows()));
  expect(warm.outcomes()).toEqual(cold.outcomes());
  for (const store of [warm, cold]) {
    expect(store.driver.db.pragma("foreign_key_check")).toEqual([]);
    expect(store.driver.db.pragma("integrity_check", { simple: true })).toBe("ok");
  }
}
async function seed() {
  const store = await peer(undefined, ":memory:", "seed", {
    initialize: db => db.exec("INSERT INTO notes(id,title,body)VALUES(1,'共同条目','共同正文')"),
  });
  stores.push(store);
  return store.checkpoint();
}

it("批量事件和业务同事务落库，试写不发布，竞争写入和关闭不会安装旧候选", async () => {
  const { directory, entry } = await buildIncrementalReader();
  directories.push(directory);
  const controller = new AbortController();
  const planner = desktopIncrementalPlanner(policies, controller.signal, entry);
  const checkpoint = await seed(),
    remote = await make(checkpoint, "other");
  const dbPath = join(directory, "batch.db");
  const store = await peer(checkpoint, dbPath, "local", {
    initialize(db) {
      db.pragma("journal_mode=WAL");
    },
    storeOptions: {
      incrementalPlanner: planner,
      backgroundPlan: async () => {
        throw new Error("unexpected full replay");
      },
      onReconcileNeeded: () => undefined,
    },
  });
  stores.push(store);
  const db = store.driver.db;
  const events: string[][] = [];
  store.onCommitted(change => events.push([...change.tables]));
  const count = () => db.prepare("SELECT count(*) FROM replica_outbox").pluck().get();
  try {
    store.reconcile();
    await store.warmIncrementalPlanner();
    store.reconcile();
    const populate = () => db.exec("INSERT INTO folders(title) VALUES('a'),('b')");
    const first = store.writeBatch(populate);
    expect(db.inTransaction).toBe(false);
    expect(db.prepare("SELECT count(*) FROM folders").pluck().get()).toBe(0n);
    expect(count()).toBe(0n);
    expect(events).toEqual([]);
    await first;
    expect(events).toEqual([["folders"]]);
    expect(count()).toBe(1n);
    expect(
      store.diagnostics
        .snapshot()
        .recent.some(
          e =>
            e.phase === "capture" &&
            e.action === "prepared" &&
            e.role === "candidate" &&
            e.count === 2
        )
    ).toBe(true);
    await apply(remote, store.frames());
    equal(store, remote);

    const second = store.writeBatch(() => db.exec("UPDATE folders SET title=title||'-done'"));
    store.write(() => db.exec("UPDATE folders SET title='latest' WHERE title='a'"));
    await second;
    const capture = store.diagnostics
      .snapshot()
      .recent.filter(event => event.phase === "capture" && event.action === "transaction")
      .at(-1);
    expect(capture).toMatchObject({ outcome: "applied", count: 2 });
    expect(db.prepare("SELECT title FROM folders ORDER BY id").pluck().all()).toEqual([
      "latest-done",
      "b-done",
    ]);
    expect(count()).toBe(3n);
    await apply(remote, store.frames());
    equal(store, remote);

    db.exec(
      "CREATE TEMP TRIGGER reject_batch BEFORE INSERT ON replica_outbox BEGIN SELECT RAISE(ABORT,'reject batch'); END"
    );
    await expect(
      store.writeBatch(() => db.exec("INSERT INTO folders(title)VALUES('rollback')"))
    ).rejects.toThrow();
    expect(count()).toBe(3n);
    expect(db.prepare("SELECT 1 FROM folders WHERE title='rollback'").get()).toBeUndefined();
    db.exec("DROP TRIGGER reject_batch");
    store.reconcile();
    await Promise.all([
      store.writeBatch(() => db.exec("UPDATE folders SET title='first' WHERE title='latest-done'")),
      store.writeBatch(() => db.exec("UPDATE folders SET title='second' WHERE title='first'")),
    ]);
    expect(db.prepare("SELECT title FROM folders ORDER BY id LIMIT 1").pluck().get()).toBe(
      "second"
    );
    expect(count()).toBe(5n);
    const cancelled = store.writeBatch(() => db.exec("DELETE FROM folders"));
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    expect(count()).toBe(5n);
    await apply(remote, store.frames());
    equal(store, remote);
  } finally {
    controller.abort();
    await planner.drain();
  }
}, 60000);

it.runIf(process.env.TAU_REPLICA_BATCH_LARGE === "1")(
  "原始批变化大于网络封包预算时由只读线程生成分块事件，回滚保留原字节",
  async () => {
    const { directory, entry } = await buildIncrementalReader();
    directories.push(directory);
    const controller = new AbortController();
    const planner = desktopIncrementalPlanner(policies, controller.signal, entry);
    const store = await peer(await seed(), join(directory, "large.db"), "bulk", {
      storeOptions: {
        incrementalPlanner: planner,
        backgroundPlan: async () => {
          throw new Error("unexpected full replay");
        },
        onReconcileNeeded: () => undefined,
      },
    });
    stores.push(store);
    try {
      store.reconcile();
      const size = 17 * 1024 * 1024;
      const db = store.driver.db;
      await expect(
        store.writeBatch((_, preview) =>
          db.prepare("INSERT INTO opaque(bits) VALUES(zeroblob(?))").run(preview ? 1 : size)
        )
      ).rejects.toThrow("REPLICA_PLAN_STALE");
      expect(db.prepare("SELECT 1 FROM opaque").get()).toBeUndefined();
      expect(db.prepare("SELECT 1 FROM replica_outbox").get()).toBeUndefined();
      store.reconcile();
      await store.writeBatch(() =>
        db.prepare("INSERT INTO opaque(bits) VALUES(zeroblob(?))").run(size)
      );
      expect(db.prepare("SELECT length(bits) FROM opaque").pluck().get()).toBe(BigInt(size));
      expect(
        store.diagnostics
          .snapshot()
          .recent.filter(e => e.phase === "capture" && e.action === "transaction")
          .at(-1)
      ).toMatchObject({ outcome: "applied", count: 1 });
      const frames = store.frames();
      expect(frames.length).toBeGreaterThan(0);
      expect(() =>
        store.write(() => {
          db.exec("DELETE FROM opaque");
          throw new Error("rollback-original");
        })
      ).toThrow("rollback-original");
      expect(db.prepare("SELECT bits=zeroblob(?) FROM opaque").pluck().get(size)).toBe(1n);
      expect(store.frames()).toEqual(frames);
      store.assertOriginalReplay();
    } finally {
      controller.abort();
      await planner.drain();
    }
  },
  90000
);

it("独立文件备份固定读取版本，复制时的同一行新编辑仍可提交和重开", async () => {
  const { directory, backup } = await buildIncrementalReader();
  const file = join(directory, "live.db");
  const driver = new ReplicaDriver({}, file);
  driver.db.pragma("journal_mode=WAL");
  driver.db.exec("CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)");
  const scope = { source: "pinned", epoch: "epoch", actor: "writer" };
  const policies = { entries: {} };
  const options = { protocolEpoch: 1, compatibleReadEpochs: [] };
  const store = await ReplicaStore.open(driver, scope, policies, undefined, undefined, {}, options);
  const key = directory;
  const channel = new BroadcastChannel(key);
  const started = Promise.withResolvers<void>();
  channel.onmessage = () => started.resolve();
  // 在 SQLite 开始实际复制之前停住读线程，确保写入发生在快照取得之后。
  const entry = join(directory, "pause-backup.cjs");
  writeFileSync(
    entry,
    `
    const { BroadcastChannel } = require("node:worker_threads");
    const prototype = require("better-sqlite3").prototype;
    const backup = prototype.backup;
    prototype.backup = async function(...args) {
      const channel = new BroadcastChannel(${JSON.stringify(key)});
      await new Promise(resolve => {
        channel.onmessage = resolve;
        channel.postMessage("ready");
      });
      channel.close();
      return backup.apply(this, args);
    };
    require(${JSON.stringify(backup)});
  `
  );
  const title = (db: typeof driver.db) => db.prepare("SELECT title FROM entries").pluck().get();
  let reopened: ReplicaStore | undefined;
  try {
    store.write(db => db.exec("INSERT INTO entries(title) VALUES('original')"));
    const copying = openDesktopReplicaRollupSnapshot(
      store,
      policies,
      options,
      () => undefined,
      entry
    );
    try {
      await Promise.race([
        started.promise,
        copying.then(() => {
          throw new Error("备份未到达复制边界");
        }),
      ]);
      store.write(db => db.exec("UPDATE entries SET title='new'"));
    } finally {
      channel.postMessage("continue");
    }
    const snapshot = await copying;
    const temporary = snapshot.store.driver.db.name;
    try {
      expect(title(snapshot.store.driver.db)).toBe("original");
      expect(snapshot.store.localSequence()).toBe("1");
      expect(title(driver.db)).toBe("new");
      expect(driver.db.pragma("wal_checkpoint(TRUNCATE)", { simple: true })).toBe(0n);
    } finally {
      await snapshot.close();
    }
    expect(existsSync(temporary)).toBe(false);
    store.close();
    reopened = await ReplicaStore.open(
      new ReplicaDriver({}, file),
      scope,
      policies,
      undefined,
      undefined,
      {},
      { ...options, initialization: "resume" }
    );
    expect(title(reopened.driver.db)).toBe("new");
    expect(
      reopened.driver.db
        .prepare("SELECT event_id FROM replica_outbox ORDER BY event_id")
        .pluck()
        .all()
    ).toEqual(["writer#1", "writer#2"]);
    reopened.assertOriginalReplay();
  } finally {
    channel.close();
    reopened?.close();
    if (driver.db.open) store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("另一资料库开始规划时整理让出备份，旧读线程关闭后可重新取得快照", async () => {
  const { directory, entry, backup } = await buildIncrementalReader();
  directories.push(directory);
  const checkpoint = await seed();
  const controller = new AbortController();
  const planner = desktopIncrementalPlanner(policies, controller.signal, entry);
  const idle = await make(checkpoint, "idle", false, join(directory, "idle.db"));
  const foreground = await peer(checkpoint, join(directory, "editing.db"), "editing", {
    storeOptions: { incrementalPlanner: planner, onReconcileNeeded: () => undefined },
  });
  stores.push(foreground);
  const provider = {
    async get() {
      return undefined;
    },
    async list() {
      return { names: [] };
    },
    async putImmutable() {
      throw new Error("不可提前发布");
    },
  };
  const reserve = (check: () => void = () => undefined) =>
    reserveDesktopRollup(idle, provider, policies, 1, check, async () => true, backup);
  try {
    foreground.reconcile();
    const first = foreground.warmIncrementalPlanner();
    expect(await reserve()).toBeUndefined();
    await first;
    let active: Promise<void> | undefined;
    const interrupted = await reserve(() => {
      active ??= foreground.warmIncrementalPlanner();
    });
    expect(interrupted).toBeUndefined();
    await active;
    planner.reset();
    const restarting = foreground.warmIncrementalPlanner();
    await Promise.all([planner.drain(), expect(restarting).rejects.toThrow("REPLICA_PLAN_STALE")]);
    const snapshot = await reserve();
    if (!snapshot) throw new Error("整理名额未释放");
    try {
      expect(await reserve()).toBeUndefined();
    } finally {
      await snapshot.close();
    }
    foreground.write(db => db.exec("UPDATE notes SET title='changed'"));
    await foreground.warmIncrementalPlanner();
    const oracle = await make(checkpoint, "oracle", false);
    await apply(oracle, foreground.frames());
    equal(foreground, oracle);
  } finally {
    controller.abort();
    await planner.drain();
  }
});

it("只读规划线程复用镜像，过时结果不能覆盖本机事务，迟到输入与完整回放收敛", async () => {
  const { directory, entry } = await buildIncrementalReader();
  directories.push(directory);
  const checkpoint = await seed();
  const controller = new AbortController();
  const source = await make(checkpoint, "source");
  const late = await make(checkpoint, "late");
  const oracle = await make(checkpoint, "oracle", false);
  const planner = desktopIncrementalPlanner(policies, controller.signal, entry);
  const target = await peer(checkpoint, join(directory, "target.db"), "receiver", {
    initialize(db) {
      db.pragma("journal_mode=WAL");
    },
    storeOptions: {
      incrementalPlanner: planner,
      backgroundPlan: async () => {
        throw new Error("不应复制全库");
      },
      onReconcileNeeded: () => undefined,
    },
  });
  stores.push(target);
  try {
    target.reconcile();
    await target.warmIncrementalPlanner();
    // 本机连续提交的两笔修改必须先于远端对同一行的修改进入规划镜像。
    target.write(db => db.exec("INSERT INTO folders(title) VALUES('initial')"));
    // 在途任务先占住读线程，第二次请求必定在主库新提交之后才取得读快照。
    const warm = target.warmIncrementalPlanner();
    const queued = target.warmIncrementalPlanner();
    target.write(db => db.exec("UPDATE folders SET title='edited' WHERE title='initial'"));
    const [, stale] = await Promise.allSettled([warm, queued]);
    expect(stale).toMatchObject({ status: "rejected", reason: { message: "REPLICA_PLAN_STALE" } });
    await apply(source, target.frames());
    source.write(db => db.exec("UPDATE folders SET title='remote' WHERE title='edited'"));
    for (const title of ["one", "two"]) {
      source.write(db => db.prepare("UPDATE notes SET title=?").run(title));
      for (const frame of source.frames()) await target.receive(frame);
      await target.reconcileRemote();
      expect(target.driver.db.prepare("SELECT title FROM notes").pluck().get()).toBe(title);
    }
    expect(target.driver.db.prepare("SELECT title FROM folders").pluck().get()).toBe("remote");
    // 收件在规划期间前进，传输重试必须从新快照重算，不能把先完成的旧结果当成最终状态。
    source.write(db => db.exec("UPDATE folders SET title='incoming'"));
    for (const frame of source.frames()) await target.receive(frame);
    const refreshing = target.reconcileRemote({ retryFailed: true });
    source.write(db => db.exec("UPDATE folders SET title='newest'"));
    for (const frame of source.frames()) await target.receive(frame);
    await refreshing;
    expect(target.driver.db.prepare("SELECT title FROM folders").pluck().get()).toBe("newest");
    late.write(db => db.exec("UPDATE notes SET body='late'"));
    for (const frame of late.frames()) await target.receive(frame);
    await target.reconcileRemote();
    expect(target.replayDiagnostics.mode).toBe("window");
    await apply(oracle, [...late.frames(), ...source.frames()]);
    equal(target, oracle);

    source.write(db => db.exec("UPDATE notes SET title='pending'"));
    for (const frame of source.frames()) await target.receive(frame);
    const pending = target.reconcileRemote();
    target.write(db => db.exec("INSERT INTO folders(title) VALUES('local')"));
    await expect(pending).rejects.toThrow("REPLICA_PLAN_STALE");
    expect(
      target.driver.db.prepare("SELECT title FROM folders ORDER BY id DESC LIMIT 1").pluck().get()
    ).toBe("local");
    expect(target.driver.db.prepare("SELECT title FROM notes").pluck().get()).toBe("two");
    target.reconcile();
    await apply(oracle, target.frames());
    equal(target, oracle);
    source.write(db => db.exec("UPDATE notes SET title='cancelled'"));
    for (const frame of source.frames()) await target.receive(frame);
    const cancelled = target.reconcileRemote();
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    expect(target.driver.db.prepare("SELECT title FROM notes").pluck().get()).toBe("pending");
    target.reconcile();
    expect(target.driver.db.prepare("SELECT title FROM notes").pluck().get()).toBe("cancelled");
  } finally {
    controller.abort();
    await planner.drain();
  }
});

it.each(["提交", "超时", "关库"])("重规划让行结束于%s，写入只执行一次或在关库时取消", async end => {
  const { directory, entry } = await buildIncrementalReader();
  directories.push(directory);
  const checkpoint = await seed();
  const source = await make(checkpoint, "source");
  const controller = new AbortController();
  const reader = desktopIncrementalPlanner(policies, controller.signal, entry);
  const ready = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const retries = [Promise.withResolvers<number>(), Promise.withResolvers<number>()];
  let attempt = 0;
  const target = await peer(checkpoint, join(directory, "receiver.db"), "receiver", {
    initialize(db) {
      db.pragma("journal_mode=WAL");
    },
    storeOptions: {
      publicationPolicy: () => ({ scopes: () => [], ready: () => true }),
      diagnostics: new ReplicaDiagnostics({ ...namespace, actor: "receiver" }, event => {
        if (event.phase === "plan" && event.action === "stale" && event.retryMs && event.count)
          retries[event.count - 1]?.resolve(event.retryMs);
      }),
      incrementalPlanner: {
        ...reader,
        async plan(...args) {
          const result = await reader.plan(...args);
          if (++attempt === 1)
            args[0].write(db => db.exec("INSERT INTO folders(title) VALUES('first')"));
          else if (attempt === 2) {
            ready.resolve();
            await resume.promise;
          } else if (attempt <= 6) {
            args[0].write(db =>
              db.prepare("INSERT INTO folders(title) VALUES(?)").run("race-" + attempt)
            );
          }
          return result;
        },
      },
      backgroundPlan: async () => {
        throw new Error("不应复制全库");
      },
      onReconcileNeeded: () => undefined,
    },
  });
  stores.push(target);
  try {
    target.reconcile();
    source.write(db => db.exec("UPDATE notes SET title='incoming'"));
    for (const frame of source.frames()) await target.receive(frame);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const plan = target.reconcileRemote({ retryStale: true });
    await Promise.race([ready.promise, plan]);
    expect(attempt).toBe(2);
    const titles: string[] = [];
    const write = Promise.resolve(target.prepareWrite()).then(() =>
      target.write(db => {
        titles.push(String(db.prepare("SELECT title FROM notes").pluck().get()));
        db.exec("INSERT INTO folders(title) VALUES('second')");
      })
    );
    await Promise.resolve();
    expect(titles).toEqual([]);
    if (end === "关库") {
      target.close({ keepDatabase: true });
      await expect(write).rejects.toThrow("REPLICA_PLAN_CANCELLED");
      resume.resolve();
      await expect(plan).rejects.toThrow("REPLICA_PLAN_CANCELLED");
      expect(target.driver.db.prepare("SELECT title FROM notes").pluck().get()).toBe("共同条目");
      target.driver.close();
      return;
    }
    if (end === "超时") {
      await vi.runOnlyPendingTimersAsync();
      await write;
      expect(titles).toEqual(["共同条目"]);
      resume.resolve();
      await expect(plan).rejects.toThrow("REPLICA_PLAN_STALE");
      // 后续写入不再另发通知，最后一次碰撞后仍须自行安装最早收到的输入。
      const schedule = desktopReconcileScheduler(controller.signal, () => ({
        store: target,
        busy: false,
      }));
      const applied = Promise.withResolvers<void>();
      target.onCommitted(event => {
        if (event.origin === "remote") applied.resolve();
      });
      schedule();
      schedule();
      let delay = 0;
      for (const retry of retries) {
        await vi.runOnlyPendingTimersAsync();
        const next = await retry.promise;
        expect(next).toBeGreaterThan(delay);
        delay = next;
        expect(target.driver.db.prepare("SELECT title FROM notes").pluck().get()).toBe("共同条目");
      }
      await vi.runOnlyPendingTimersAsync();
      await applied.promise;
      expect(target.driver.db.prepare("SELECT title FROM notes").pluck().get()).toBe("incoming");
    } else {
      resume.resolve();
      await Promise.all([plan, write]);
      expect(titles).toEqual(["incoming"]);
    }
    const oracle = await make(checkpoint, "oracle", false);
    await apply(oracle, target.frames());
    equal(target, oracle);
  } finally {
    vi.useRealTimers();
    resume.resolve();
    controller.abort();
    await reader.drain();
  }
});

it("近期迟到的发布组以完整单元撤回，交错的独立事务与全量重算一致", async () => {
  const checkpoint = await seed(),
    source = await make(checkpoint, "group-source"),
    warm = await make(checkpoint, "group-warm", { maxTransactions: 16 }),
    cold = await make(checkpoint, "group-cold", false),
    remote = await make(checkpoint, "group-remote", false);
  let cursor: string | undefined;
  const observations: unknown[] = [];
  warm.onCommitted(change => {
    if (change.origin === "remote")
      observations.push(warm.driver.db.prepare("SELECT title,body FROM notes").get());
  });
  for (let round = 0; round < 40; round++) {
    source.write(db => db.prepare("UPDATE notes SET title=?").run(`v${round}`));
    source.write(db =>
      db.prepare("INSERT INTO folders(title) VALUES(?)").run(`independent-${round}`)
    );
    source.write(db => db.prepare("UPDATE notes SET body=?").run(`v${round}`));
    source.registerPublication({
      id: `group-${round}`,
      events: [`group-source#${round * 3 + 1}`, `group-source#${round * 3 + 3}`],
    });
    const page = await source.framesPage(cursor);
    cursor = page.cursor;
    await apply(warm, page.frames);
    if (round === 37) await apply(remote, source.frames());
  }
  remote.write(db => db.exec("UPDATE notes SET done=1,completed_at=42"));
  remote.registerPublication({ id: "late-group", events: ["group-remote#1"] });
  await apply(warm, remote.frames());
  await apply(cold, source.frames());
  await apply(cold, remote.frames());
  expect(warm.replayDiagnostics.mode).toBe("window");
  expect(warm.replayDiagnostics.events).toBeLessThan(30);
  expect(warm.replayDiagnostics.retainedTransactions).toBeLessThanOrEqual(16);
  expect(cold.replayDiagnostics.mode).toBe("full");
  expect(warm.driver.db.prepare("SELECT title,body,done,completed_at FROM notes").get()).toEqual({
    title: "v39",
    body: "v39",
    done: 1n,
    completed_at: 42n,
  });
  for (const sample of observations) {
    const row = sample as { title: string; body: string };
    expect(row.title).toBe(row.body);
  }
  equal(warm, cold);
});

it("超过事务预算的发布组整体淘汰，后续小组不能跨过缺失的组前状态", async () => {
  const checkpoint = await seed(),
    source = await make(checkpoint, "large-group"),
    warm = await make(checkpoint, "warm", { maxTransactions: 2 }),
    cold = await make(checkpoint, "cold", false),
    remote = await make(checkpoint, "remote", false);
  // 先建立可追加的已核验前缀，随后让一个完整组超出缓存事务预算。
  source.write(db => db.exec("INSERT INTO folders(title) VALUES('prefix')"));
  await apply(warm, source.frames());
  for (let at = 0; at < 4; at++)
    source.write(db => db.prepare("UPDATE notes SET body=?").run(`large-${at}`));
  source.registerPublication({
    id: "large",
    events: ["large-group#2", "large-group#3", "large-group#4", "large-group#5"],
  });
  await apply(warm, source.frames());
  expect(warm.replayDiagnostics.retainedTransactions).toBe(0);
  source.write(db => db.exec("INSERT INTO folders(title) VALUES('after-large')"));
  source.registerPublication({ id: "small", events: ["large-group#6"] });
  await apply(warm, source.frames());
  remote.write(db => db.exec("UPDATE notes SET title='early'"));
  remote.registerPublication({ id: "early", events: ["remote#1"] });
  await apply(warm, remote.frames());
  await apply(cold, [...source.frames(), ...remote.frames()]);
  expect(warm.replayDiagnostics.mode).toBe("full");
  equal(warm, cold);
});

it("近期迟到修改只重算有界尾段，结果与关闭缓存的规范重算完全一致", async () => {
  const checkpoint = await seed(),
    warm = await make(checkpoint),
    cold = await make(checkpoint, "cold", false),
    remote = await make(checkpoint, "remote", false);
  for (let index = 0; index < 80; index++)
    warm.write(db => db.prepare("UPDATE notes SET body=? WHERE id=1").run(`本机正文 ${index}`));
  const history = warm.frames();
  await apply(cold, history);
  await apply(remote, history.slice(0, -2));
  remote.write(db => db.prepare("UPDATE notes SET title='迟到标题' WHERE id=1").run());
  await apply(warm, remote.frames());
  await apply(cold, remote.frames());
  expect(warm.replayDiagnostics.mode).toBe("window");
  expect(cold.replayDiagnostics.mode).toBe("full");
  expect(warm.replayDiagnostics.events).toBeLessThan(history.length);
  expect(warm.driver.db.prepare("SELECT title,body FROM notes").get()).toEqual({
    title: "迟到标题",
    body: "本机正文 79",
  });
  equal(warm, cold);
});

it("重开后的首次重放建立新尾段，连续两次迟到仍可回到较早的完整切点", async () => {
  const checkpoint = await seed();
  const directory = mkdtempSync(join(tmpdir(), "tau-window-restart-"));
  directories.push(directory);
  const file = join(directory, "receiver.db");
  const source = await make(checkpoint, "source");
  const receiver = await make(checkpoint, "receiver", undefined, file);
  const oracle = await make(checkpoint, "oracle", false);
  for (let index = 0; index < 48; index++)
    source.write(db => db.prepare("UPDATE notes SET body=?").run("body-" + index));
  const frames = source.frames();
  await apply(receiver, frames);
  receiver.close();
  const reopened = await make(undefined, "receiver", undefined, file);
  const received = [...frames];
  for (const gap of [3, 2, 12]) {
    const other = await make(checkpoint, "offline-" + gap);
    await apply(other, frames.slice(0, -gap));
    other.write(db => db.prepare("UPDATE notes SET title=?").run("title-" + gap));
    const input = other
      .frames()
      .find(
        bytes =>
          decodeReplicaEvent(bytes, other.profile, other.limits).actor === other.configuration.actor
      );
    if (!input) throw new Error("缺少离线修改");
    await apply(reopened, [input]);
    received.push(input);
    if (gap !== 3) expect(reopened.replayDiagnostics.events).toBeLessThan(frames.length);
    reopened.assertOriginalReplay();
  }
  await apply(oracle, received);
  equal(reopened, oracle);
  expect(reopened.driver.db.prepare("SELECT title,body FROM notes").get()).toEqual({
    title: "title-2",
    body: "body-47",
  });
});

it("尾段回退保留未改行的读取依赖，迟到写入使其失效时与完整重放一致", async () => {
  // 待办的迟到输入曾使一次小窗口核验整库。这里只通过校验器读取分组，没有外键提示。
  const validation: NonNullable<ReplicaValueCodec["rowValidation"]> = {
    cacheable: true,
    reads: ["folders"],
    validate(row, read) {
      if (row.title.kind !== "text" || row.title.value !== "locked") return;
      const group = read("folders", [{ kind: "integer", value: "1" }]);
      if (group?.title.kind !== "text" || group.title.value !== "open")
        throw new Error("分组不能关闭");
    },
  };
  const create = async (actor: string, checkpoint?: ReplicaCheckpoint, full = false) => {
    const store = await peer(checkpoint, ":memory:", actor, {
      storeOptions: full ? { eventWindow: false } : {},
      policies: { notes: { ...policies.notes, codecs: { body: "json-value@1" } } },
      codecs: {
        ...standardReplicaCodecs,
        "json-value@1": { ...standardReplicaCodecs["json-value@1"], rowValidation: validation },
      },
      initialize(db) {
        if (!checkpoint)
          db.exec(
            "INSERT INTO folders(title) VALUES('open');INSERT INTO notes(title,body) VALUES('free','{}')"
          );
      },
    });
    stores.push(store);
    return store;
  };
  const warm = await create("a");
  const checkpoint = warm.checkpoint();
  const late = await create("b", checkpoint);
  const cold = await create("c", checkpoint, true);
  warm.write(db => db.exec("UPDATE notes SET title='locked'"));
  warm.write(db => db.exec("INSERT INTO opaque(wide) VALUES(42)"));
  late.write(db => db.exec("UPDATE folders SET title='closed'"));
  await apply(cold, warm.frames());
  await apply(warm, late.frames());
  await apply(cold, late.frames());
  equal(warm, cold);
  expect(warm.driver.db.prepare("SELECT title FROM folders").pluck().get()).toBe("open");
});

it("原生捕获后收到同一时钟的独立写入，只撤回有前值的尾段并与完整重放一致", async () => {
  // 待办编辑与另一端回传的身份记录同钟，捕获后不能丢掉可核验的事务前值。
  const checkpoint = await seed(),
    warm = await make(checkpoint),
    cold = await make(checkpoint, "cold", false),
    remote = await make(checkpoint, "remote", false);
  warm.write(db => db.exec("UPDATE notes SET title='已同步标题' WHERE id=1"));
  await apply(remote, warm.frames());
  const native = new ReplicaDriver({}, warm.driver.db.serialize());
  try {
    native.start(["notes"]);
    native.db.exec("UPDATE notes SET title='本机编辑' WHERE id=1");
    warm.applyCaptured(native.take());
  } finally {
    native.stop();
    native.close();
  }
  remote.write(db => db.exec("UPDATE notes SET body='远端修改' WHERE id=1"));
  await apply(cold, warm.frames());
  await apply(cold, remote.frames());
  await apply(warm, remote.frames());
  expect(warm.replayDiagnostics.mode).toBe("window");
  expect(warm.driver.db.prepare("SELECT title,body FROM notes").get()).toEqual({
    title: "本机编辑",
    body: "远端修改",
  });
  equal(warm, cold);
});

it("撤回尾段时补齐修改前的引用闭包，不把旧引用遗失为不存在", async () => {
  const origin = await make(undefined, "origin", false),
    checkpoint = origin.checkpoint();
  const source = await make(checkpoint, "a", false),
    warm = await make(checkpoint, "warm", { maxTransactions: 2 }),
    cold = await make(checkpoint, "cold", false),
    remote = await make(checkpoint, "z", false);
  source.write(db => db.prepare("INSERT INTO folders(id,title)VALUES(1,'旧目标')").run());
  source.write(db =>
    db.prepare("INSERT INTO notes(id,folder_id,title,body)VALUES(1,1,'条目','正文')").run()
  );
  await apply(remote, source.frames());
  for (const frame of source.frames()) {
    await apply(warm, [frame]);
    await apply(cold, [frame]);
  }
  source.write(db => db.prepare("INSERT INTO folders(id,title)VALUES(2,'新目标')").run());
  await apply(warm, source.frames());
  await apply(cold, source.frames());
  source.write(db => db.prepare("UPDATE notes SET folder_id=2 WHERE id=1").run());
  await apply(warm, source.frames());
  await apply(cold, source.frames());
  remote.write(db => db.prepare("UPDATE notes SET body='迟到正文' WHERE id=1").run());
  await apply(warm, remote.frames());
  await apply(cold, remote.frames());
  expect(warm.replayDiagnostics.mode).toBe("window");
  expect(
    warm.driver.db
      .prepare("SELECT n.body,f.title FROM notes n JOIN folders f ON f.id=n.folder_id")
      .get()
  ).toEqual({ body: "迟到正文", title: "新目标" });
  equal(warm, cold);
});

it("消息早于已淘汰的事务时回退，重复传输不会改变规范结果", async () => {
  const checkpoint = await seed(),
    warm = await make(checkpoint, "local", { maxTransactions: 2 }),
    cold = await make(checkpoint, "cold", false),
    remote = await make(checkpoint, "remote", false);
  for (let index = 0; index < 5; index++)
    warm.write(db => db.prepare("UPDATE notes SET body=? WHERE id=1").run(`本机 ${index}`));
  await apply(cold, warm.frames());
  await apply(remote, warm.frames().slice(0, 1));
  remote.write(db => db.prepare("UPDATE notes SET title='较早的标题' WHERE id=1").run());
  await apply(warm, remote.frames());
  await apply(cold, remote.frames());
  expect(warm.replayDiagnostics.mode).toBe("full");
  equal(warm, cold);
  await apply(warm, [...remote.frames(), ...remote.frames()]);
  equal(warm, cold);
});

it("超预算的多行事务整体跳过缓存，后续小事务不能跨过缺失依据", async () => {
  const checkpoint = await seed(),
    budget = 2500;
  const warm = await make(checkpoint, "local", { maxTransactions: 4, maxBytes: budget }),
    cold = await make(checkpoint, "cold", false),
    remote = await make(checkpoint, "remote", false);
  warm.write(db => {
    db.prepare("UPDATE notes SET body=? WHERE id=1").run("大正文".repeat(3000));
    db.exec("INSERT INTO folders(title)VALUES('同一事务甲'),('同一事务乙')");
  });
  warm.write(db => db.prepare("INSERT INTO opaque(wide)VALUES(9)").run());
  expect(warm.replayDiagnostics.estimatedBytes).toBeLessThanOrEqual(budget);
  await apply(cold, warm.frames());
  remote.write(db => db.prepare("UPDATE notes SET title='早于大事务后的尾段' WHERE id=1").run());
  await apply(warm, remote.frames());
  await apply(cold, remote.frames());
  expect(warm.replayDiagnostics.mode).toBe("full");
  expect(warm.driver.db.prepare("SELECT title FROM folders ORDER BY title").all()).toEqual([
    { title: "同一事务乙" },
    { title: "同一事务甲" },
  ]);
  equal(warm, cold);
});

it("尾段出现约束冲突时改用完整路径，胜负不由先到先得决定", async () => {
  const origin = await make(undefined, "origin", false),
    checkpoint = origin.checkpoint();
  const warm = await make(checkpoint, "z"),
    cold = await make(checkpoint, "cold", false),
    remote = await make(checkpoint, "a", false);
  warm.write(db => db.prepare("INSERT INTO folders(title)VALUES('唯一名称')").run());
  warm.write(db => db.prepare("INSERT INTO opaque(wide)VALUES(17)").run());
  await apply(cold, warm.frames());
  remote.write(db => db.prepare("INSERT INTO folders(title)VALUES('唯一名称')").run());
  await apply(warm, remote.frames());
  await apply(cold, remote.frames());
  expect(warm.replayDiagnostics.mode).toBe("full");
  expect(warm.replayDiagnostics.fallbacks).toBeGreaterThan(0);
  expect(warm.outcomes().find(value => value.event === "z#1")?.status).toBe("conflict");
  equal(warm, cold);
});

it("依赖等待、同身份歧义和跨前缀的时钟倒退均不跳过规范核验", async () => {
  for (const kind of ["waiting", "future", "equivocation", "clock"] as const) {
    const checkpoint = await seed(),
      warm = await make(checkpoint, "z", { maxTransactions: 2 }),
      cold = await make(checkpoint, "cold", false),
      remote = await make(checkpoint, "a", false);
    for (let index = 0; index < 4; index++)
      warm.write(db => db.prepare("UPDATE notes SET body=? WHERE id=1").run(`版本 ${index}`));
    await apply(cold, warm.frames());
    await apply(remote, warm.frames().slice(0, 2));
    remote.write(db => db.prepare("UPDATE notes SET title='输入保留' WHERE id=1").run());
    const original =
      kind === "equivocation"
        ? warm.frames()[0]
        : remote
            .frames()
            .find(frame => decodeReplicaEvent(frame, remote.profile, remote.limits).actor === "a");
    if (!original) throw new Error("fixture frame missing");
    const event = decodeReplicaEvent(original, warm.profile, warm.limits);
    const changed =
      kind === "waiting"
        ? { ...event, dependencies: [...event.dependencies, "missing#1"].sort() }
        : kind === "future"
          ? { ...event, dependencies: [...event.dependencies, "z#4"].sort() }
          : kind === "equivocation"
            ? { ...event, clock: "3" }
            : { ...event, actor: "z", id: "z#5", sequence: "5", clock: "3" };
    await apply(warm, [encodeReplicaEvent(changed)]);
    await apply(cold, [encodeReplicaEvent(changed)]);
    expect(warm.replayDiagnostics.mode, kind).toBe("full");
    expect(warm.outcomes().some(value => value.status !== "applied")).toBe(true);
    equal(warm, cold);
  }
});

it("规划不提前发布缓存，过期提交丢弃依据后可安全重算", async () => {
  const checkpoint = await seed(),
    warm = await make(checkpoint),
    cold = await make(checkpoint, "cold", false),
    remote = await make(checkpoint, "remote", false);
  for (let index = 0; index < 3; index++)
    warm.write(db => db.prepare("UPDATE notes SET body=? WHERE id=1").run(`本机 ${index}`));
  await apply(cold, warm.frames());
  await apply(remote, warm.frames().slice(0, 1));
  remote.write(db => db.prepare("UPDATE notes SET title='迟到' WHERE id=1").run());
  for (const frame of remote.frames()) await warm.receive(frame);
  const before = warm.replayDiagnostics.retainedTransactions;
  const plan = warm.prepare();
  expect(warm.replayDiagnostics.mode).toBe("window");
  expect(warm.replayDiagnostics.retainedTransactions).toBe(before);
  warm.driver.db.exec("UPDATE replica_state SET revision=revision+1 WHERE id='main'");
  expect(warm.commit(plan)).toBe("stale");
  warm.reconcile();
  await apply(cold, remote.frames());
  expect(warm.replayDiagnostics.mode).toBe("full");
  equal(warm, cold);
});

it("进程重开不恢复内存尾段，冷启动仍从耐久事件取得相同结果", async () => {
  const checkpoint = await seed(),
    directory = mkdtempSync(join(tmpdir(), "tau-event-window-"));
  directories.push(directory);
  const file = join(directory, "main.db");
  const initial = await make(checkpoint, "local", undefined, file),
    cold = await make(checkpoint, "cold", false),
    remote = await make(checkpoint, "remote", false);
  for (let index = 0; index < 3; index++)
    initial.write(db => db.prepare("UPDATE notes SET body=? WHERE id=1").run(`版本 ${index}`));
  await apply(cold, initial.frames());
  await apply(remote, initial.frames().slice(0, 1));
  initial.close();
  const reopened = await make(undefined, "local", undefined, file);
  remote.write(db => db.prepare("UPDATE notes SET title='重开后接收' WHERE id=1").run());
  await apply(reopened, remote.frames());
  await apply(cold, remote.frames());
  expect(reopened.replayDiagnostics.mode).toBe("full");
  equal(reopened, cold);
});

it("相同逻辑时钟的事务不会只保留半组，淘汰后仍与完整顺序一致", async () => {
  const checkpoint = await seed(),
    warm = await make(checkpoint, "receiver", { maxTransactions: 1 }),
    cold = await make(checkpoint, "cold", false);
  const a = await make(checkpoint, "a", false),
    b = await make(checkpoint, "b", false),
    c = await make(checkpoint, "c", false);
  a.write(db => db.prepare("UPDATE notes SET title='并发标题' WHERE id=1").run());
  b.write(db => db.prepare("UPDATE notes SET body='并发正文' WHERE id=1").run());
  c.write(db => db.prepare("UPDATE notes SET done=1,completed_at=99 WHERE id=1").run());
  for (const sender of [a, b, c]) {
    await apply(warm, sender.frames());
    await apply(cold, sender.frames());
    equal(warm, cold);
  }
  expect(warm.replayDiagnostics.mode).toBe("full");
});

it("迟到的明确恢复创建新生命期，旧生命期更新不能修改恢复后的正文", async () => {
  const checkpoint = await seed(),
    warm = await make(checkpoint, "local"),
    cold = await make(checkpoint, "cold", false),
    remote = await make(checkpoint, "remote", false),
    old = await make(checkpoint, "old", false);
  const previous = warm.logicalRows().find(row => row.ref.table === "notes");
  if (!previous) throw new Error("original note missing");
  warm.write(db => db.exec("DELETE FROM notes"));
  await apply(remote, warm.frames());
  const deletion = decodeReplicaEvent(warm.frames()[0], warm.profile, warm.limits);
  warm.write(db => db.prepare("INSERT INTO folders(title)VALUES('独立一')").run());
  warm.write(db => db.prepare("INSERT INTO folders(title)VALUES('独立二')").run());
  await apply(cold, warm.frames());
  remote.write(db =>
    db.prepare("INSERT INTO notes(title,body)VALUES('恢复条目','恢复正文')").run()
  );
  const frame = remote
    .frames()
    .find(bytes => decodeReplicaEvent(bytes, remote.profile, remote.limits).actor === "remote");
  if (!frame) throw new Error("restore input missing");
  const created = decodeReplicaEvent(frame, remote.profile, remote.limits);
  const mutation = created.mutations[0];
  if (!mutation || mutation.kind === "delete") throw new Error("restore fields missing");
  const restored = {
    ...created,
    dependencies: [...new Set([...created.dependencies, deletion.id])].sort(),
    mutations: [
      {
        ...mutation,
        kind: "restore" as const,
        row: { ...previous.ref, birth: created.id },
        previous: previous.ref,
        deletedBy: deletion.id,
      },
    ],
  };
  await apply(warm, [encodeReplicaEvent(restored)]);
  await apply(cold, [encodeReplicaEvent(restored)]);
  expect(warm.replayDiagnostics.mode).toBe("window");
  equal(warm, cold);
  old.write(db => db.prepare("UPDATE notes SET body='过期输入' WHERE id=1").run());
  await apply(warm, old.frames());
  await apply(cold, old.frames());
  expect(warm.driver.db.prepare("SELECT title,body FROM notes").all()).toEqual([
    { title: "恢复条目", body: "恢复正文" },
  ]);
  equal(warm, cold);
});

async function rich(checkpoint: ReplicaCheckpoint | undefined, actor: string, enabled: boolean) {
  const driver = new ReplicaDriver({ nativeBinding: binding });
  driver.db.exec(
    schema +
      "ALTER TABLE notes ADD visits INTEGER NOT NULL DEFAULT 0; ALTER TABLE notes ADD tags TEXT NOT NULL DEFAULT '[]'; CREATE TABLE record_lists(id INTEGER PRIMARY KEY AUTOINCREMENT,payload TEXT NOT NULL)"
  );
  if (!checkpoint)
    driver.db.exec(
      `INSERT INTO notes(id,title,body)VALUES(1,'条目','基础'); INSERT INTO record_lists(id,payload)VALUES(1,'[{"id":"row","target":1,"a":0,"b":0}]')`
    );
  const store = await ReplicaStore.open(
    driver,
    { ...namespace, actor },
    {
      ...policies,
      notes: {
        ...policies.notes,
        codecs: { body: "yjs-text@2", visits: "counter@1", tags: "set@1" },
      },
      record_lists: {
        codecs: { payload: "record-list@1" },
        jsonReferences: { payload: [{ path: ["*", "target"], targetTable: "notes" }] },
      },
    },
    checkpoint,
    undefined,
    standardReplicaCodecs,
    { eventWindow: enabled ? {} : false }
  );
  stores.push(store);
  return store;
}

it("尾段重算保留协同文字、仅删除更新、计数集合与记录内稳定引用", async () => {
  const origin = await rich(undefined, "seed", false),
    checkpoint = origin.checkpoint();
  const warm = await rich(checkpoint, "local", true),
    cold = await rich(checkpoint, "cold", false),
    remote = await rich(checkpoint, "remote", false);
  warm.write(db => {
    db.exec(
      `UPDATE notes SET body='基础本机',visits=visits+1,tags='["本机"]'; UPDATE record_lists SET payload='[{"id":"row","target":1,"a":1,"b":0}]'`
    );
  });
  warm.write(db => db.prepare("INSERT INTO opaque(wide)VALUES(1)").run());
  await apply(cold, warm.frames());
  remote.write(db => {
    db.exec(
      `UPDATE notes SET body='远端基础',visits=visits+1,tags='["远端"]'; UPDATE record_lists SET payload='[{"id":"row","target":1,"a":0,"b":1}]'`
    );
  });
  await apply(warm, remote.frames());
  await apply(cold, remote.frames());
  expect(warm.replayDiagnostics.mode).toBe("window");
  equal(warm, cold);
  const row = warm.driver.db.prepare("SELECT body,visits,tags FROM notes").get() as {
    body: string;
    visits: bigint;
    tags: string;
  };
  expect(row.body).toBe("远端基础本机");
  expect(row.visits).toBe(2n);
  expect(new Set(JSON.parse(row.tags))).toEqual(new Set(["本机", "远端"]));
  expect(
    JSON.parse(String(warm.driver.db.prepare("SELECT payload FROM record_lists").pluck().get()))
  ).toEqual([{ id: "row", target: 1, a: 1, b: 1 }]);
  await apply(remote, warm.frames());
  remote.write(db => db.prepare("UPDATE notes SET body=?").run(row.body.replace("基础", "")));
  warm.write(db => db.prepare("INSERT INTO opaque(wide)VALUES(2)").run());
  warm.write(db => db.prepare("INSERT INTO opaque(wide)VALUES(3)").run());
  await apply(cold, warm.frames());
  await apply(warm, remote.frames());
  await apply(cold, remote.frames());
  expect(warm.replayDiagnostics.mode).toBe("window");
  expect(warm.driver.db.prepare("SELECT body FROM notes").pluck().get()).toBe("远端本机");
  equal(warm, cold);
});

// 只比较旧事件重放后的终值，可能漏掉切点前的删除，把迟到的屏蔽写到新建记录上。
it.each([true, false])("迟到的访问修改不能越过删除重建，重建=%s", async recreated => {
  const { lateEventPolicy, replayByRow } = mainReplicaStoreOptions({}, {});
  async function open(actor: string, checkpoint?: ReplicaCheckpoint, full = false) {
    const store = await peer(checkpoint, ":memory:", actor, {
      initialize(db) {
        db.exec(`CREATE TABLE walk_visits(kind TEXT NOT NULL,entity_id INTEGER NOT NULL,last_seen_time INTEGER NOT NULL,
        seen_count INTEGER NOT NULL DEFAULT 0,muted INTEGER NOT NULL DEFAULT 0,create_time INTEGER NOT NULL,
        update_time INTEGER NOT NULL,PRIMARY KEY(kind,entity_id))`);
        for (const table of [
          "cards",
          "articles",
          "project_item",
          "diary_segments",
          "pdf_annotations",
          "ebook_annotations",
        ])
          db.exec(
            `CREATE TABLE ${table}(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL)`
          );
        if (!checkpoint) {
          db.exec("INSERT INTO articles VALUES(1,'original')");
          if (recreated) db.exec("INSERT INTO walk_visits VALUES('article',1,1,1,0,1,1)");
        }
      },
      codecs: standardReplicaCodecs,
      policies: { ...policies, walk_visits: walkVisitsReplicationPolicy },
      storeOptions: {
        eventWindow: full ? false : { maxTransactions: 4 },
        lateEventPolicy,
        replayByRow,
      },
    });
    stores.push(store);
    return store;
  }
  const remote = await open("remote");
  const base = remote.checkpoint();
  const source = await open("source", base);
  const warm = await open("warm", base);
  const full = await open("full", base, true);
  const unrelated = () => source.write(db => db.exec("INSERT INTO opaque(wide)VALUES(1)"));
  if (recreated) {
    remote.write(db => db.exec("INSERT INTO folders(title)VALUES('other')"));
    source.write(db => db.exec("DELETE FROM walk_visits"));
    unrelated();
    source.write(db => db.exec("INSERT INTO walk_visits VALUES('article',1,3,1,0,3,3)"));
    remote.write(db => db.exec("UPDATE walk_visits SET muted=1,update_time=2"));
  } else {
    source.write(db => db.exec("INSERT INTO walk_visits VALUES('article',1,1,1,0,1,1)"));
    source.registerPublication({ id: "initial", events: ["source#1"] });
    await apply(remote, source.frames());
    remote.write(db =>
      db.exec("UPDATE walk_visits SET seen_count=seen_count+1,last_seen_time=4,update_time=4")
    );
    source.write(db =>
      db.exec("UPDATE walk_visits SET seen_count=seen_count+1,last_seen_time=2,update_time=2")
    );
  }
  for (let i = 0; i < 8; i++) unrelated();
  for (const store of [source, remote]) {
    const actor = store.configuration.actor;
    const first = store === source && !recreated ? 2 : 1;
    for (let i = first; i <= Number(store.localSequence()); i++)
      store.registerPublication({ id: actor + "-" + i, events: [actor + "#" + i] });
  }
  for (const store of [warm, full]) {
    if (recreated) await apply(store, remote.frames().slice(0, 1));
    await apply(store, source.frames());
    await apply(store, remote.frames().slice(recreated ? 1 : 0, recreated ? 2 : 1));
  }
  equal(warm, full);
  const row = warm.driver.db.prepare("SELECT muted,seen_count FROM walk_visits").get();
  expect(row).toEqual({ muted: 0n, seen_count: recreated ? 1n : 3n });
  if (!recreated) expect(warm.replayDiagnostics.events).toBeLessThan(source.frames().length);
});

const pluginPolicies = { ...policies, plugin_kv: { identity: "natural" as const } };
async function pluginPeer(
  actor: string,
  checkpoint?: ReplicaCheckpoint,
  storeOptions?: ReplicaStoreOptions,
  file = ":memory:"
) {
  const { lateEventPolicy, replayByRow } = mainReplicaStoreOptions({}, {});
  const store = await peer(checkpoint, file, actor, {
    initialize(db) {
      if (!db.memory) db.pragma("journal_mode=WAL");
      db.exec(
        "CREATE TABLE IF NOT EXISTS plugin_kv(key TEXT PRIMARY KEY NOT NULL,value TEXT NOT NULL)"
      );
      if (!checkpoint && db.memory) db.exec("INSERT INTO plugin_kv VALUES('position','start')");
    },
    policies: pluginPolicies,
    storeOptions: { lateEventPolicy, replayByRow, ...storeOptions },
  });
  stores.push(store);
  return store;
}

// 离线编辑补回时，同一发布组的 22 条等待和 115 条新收件曾让桌面重放全部历史。
it("较大的迟到组逆序补齐后只重算相交记录，重开和重复投递仍与完整重放一致", async () => {
  const { directory, entry } = await buildIncrementalReader();
  directories.push(directory);
  const file = join(directory, "receiver.db");
  const controller = new AbortController();
  const planner = desktopIncrementalPlanner(pluginPolicies, controller.signal, entry);
  try {
    const offline = await pluginPeer("offline");
    const checkpoint = offline.checkpoint();
    const source = await pluginPeer("source", checkpoint);
    const target = await pluginPeer(
      "receiver",
      checkpoint,
      {
        incrementalPlanner: planner,
        backgroundPlan: async () => {
          throw new Error("迟到组不应触发全史重放");
        },
        onReconcileNeeded: () => undefined,
      },
      file
    );
    const limited = await pluginPeer("limited", checkpoint, {
      eventWindow: { maxBytes: 32 * 1024 },
    });
    const oracle = await pluginPeer("oracle", checkpoint, { eventWindow: false });
    const members = Array.from({ length: 137 }, (_, i) => "offline#" + (i + 1));
    for (const id of members)
      offline.write(db => db.prepare("UPDATE plugin_kv SET value=?").run(id));
    offline.registerPublication({ id: "positions", events: members });
    const group = offline.frames();
    const partial = group.slice(0, 22);
    for (let i = 0; i < 180; i++)
      source.write(db => db.prepare("INSERT INTO folders(title) VALUES(?)").run(String(i)));
    const suffix = source.frames();
    for (const store of [target, limited, oracle]) {
      await apply(store, suffix);
      await apply(store, partial);
      expect(store.driver.db.prepare("SELECT value FROM plugin_kv").pluck().get()).toBe("start");
      expect(
        store
          .outcomes()
          .filter(row => row.status === "waiting")
          .map(row => row.event)
      ).toEqual(members.slice(0, partial.length).sort());
    }
    equal(target, oracle);
    equal(limited, oracle);
    // 小预算能容纳已收片段，但不能忽略清单中尚未到达的成员。
    expect(limited.replayDiagnostics.mode).toBe("full");
    expect(target.replayDiagnostics.events).toBeLessThanOrEqual(partial.length);
    const rest = group.slice(partial.length).reverse();
    await apply(oracle, rest);
    await apply(limited, rest);
    equal(limited, oracle);
    expect(limited.replayDiagnostics.mode).toBe("full");
    for (const frame of rest) expect(await target.receive(frame)).toBe("known");
    await target.reconcileRemote();
    equal(target, oracle);
    expect(target.driver.db.prepare("SELECT value FROM plugin_kv").pluck().get()).toBe(
      members.at(-1)
    );
    expect(target.replayDiagnostics.events).toBeLessThanOrEqual(group.length);
    target.close();
    const reopened = await pluginPeer("receiver", undefined, undefined, file);
    reopened.reconcile();
    equal(reopened, oracle);
    await apply(reopened, group);
    equal(reopened, oracle);
    reopened.assertOriginalReplay();
  } finally {
    controller.abort();
    await planner.drain();
  }
});

it("相交旧事件的外置字段展开后超过窗口预算时按完整历史重算", async () => {
  const maxBytes = 64 * 1024;
  const remote = await pluginPeer("remote");
  const checkpoint = remote.checkpoint();
  const warm = await pluginPeer("local", checkpoint, { eventWindow: { maxBytes } });
  const full = await pluginPeer("local", checkpoint, { eventWindow: false });
  remote.write(db => db.exec("UPDATE plugin_kv SET value='late'"));
  for (const store of [warm, full]) {
    store.write(db => db.prepare("UPDATE plugin_kv SET value=?").run("x".repeat(1024 * 1024 + 1)));
    const [frame] = store.frames();
    if (!frame) throw new Error("缺少外置字段的原始事件");
    expect(frame.byteLength).toBeLessThan(maxBytes);
    await apply(store, remote.frames());
  }
  equal(warm, full);
  expect(warm.replayDiagnostics.mode).toBe("full");
});

// 离线端将漫步记录和一组修改分两批补回时，曾在缺片和到齐时各重放一次整库。
it.each([false, true])("迟到组只重算相交的完整发布组，涉及删除时回退，删除=%s", async removed => {
  const { lateEventPolicy, replayByRow } = mainReplicaStoreOptions({}, {});
  const open = async (actor: string, checkpoint?: ReplicaCheckpoint, full = false) => {
    const store = await peer(checkpoint, ":memory:", actor, {
      initialize(db) {
        db.exec(`CREATE TABLE walk_daily_decks(date TEXT PRIMARY KEY NOT NULL,items TEXT NOT NULL);
          CREATE TABLE walk_visits(kind TEXT PRIMARY KEY NOT NULL,seen_count INTEGER NOT NULL);
          CREATE TABLE plugin_kv(key TEXT PRIMARY KEY NOT NULL,value TEXT NOT NULL)`);
        if (!checkpoint) db.exec("INSERT INTO plugin_kv VALUES('setting','start')");
      },
      policies: {
        ...policies,
        walk_daily_decks: { identity: "natural" },
        walk_visits: { identity: "natural" },
        plugin_kv: { identity: "natural" },
      },
      storeOptions: {
        eventWindow: full ? false : { maxTransactions: 4 },
        lateEventPolicy,
        replayByRow,
      },
    });
    stores.push(store);
    return store;
  };
  const remote = await open("remote");
  const checkpoint = remote.checkpoint();
  const source = await open("source", checkpoint);
  const warm = await open("warm", checkpoint);
  const full = await open("full", checkpoint, true);
  remote.write(db => db.exec("INSERT INTO walk_daily_decks VALUES('today','late')"));
  remote.write(db => db.exec("INSERT INTO walk_visits VALUES('article',1)"));
  remote.write(db => db.exec("UPDATE plugin_kv SET value='remote'"));
  remote.registerPublication({ id: "remote-deck", events: ["remote#1", "remote#3"] });
  source.write(db => db.exec("INSERT INTO walk_daily_decks VALUES('today','local')"));
  source.write(db => db.exec("UPDATE plugin_kv SET value='local'"));
  source.registerPublication({ id: "source-deck", events: ["source#1", "source#2"] });
  if (removed) source.write(db => db.exec("DELETE FROM walk_daily_decks"));
  for (let i = 0; i < 8; i++)
    source.write(db => db.prepare("INSERT INTO folders(title) VALUES(?)").run(String(i)));
  const [first, visit, last] = remote.frames();
  if (!first || !visit || !last) throw new Error("缺少迟到组或独立漫步记录");
  for (const store of [warm, full]) {
    await apply(store, source.frames());
    await apply(store, [first, visit]);
  }
  equal(warm, full);
  expect(
    warm
      .outcomes()
      .filter(o => o.status === "waiting")
      .map(o => o.event)
  ).toEqual(["remote#1"]);
  expect(warm.replayDiagnostics.events).toBeLessThan(source.frames().length);
  for (const store of [warm, full]) await apply(store, [last]);
  equal(warm, full);
  expect(warm.outcomes().filter(o => o.status === "waiting")).toEqual([]);
  expect(warm.replayDiagnostics.mode).toBe(removed ? "full" : "window");
  if (!removed) expect(warm.replayDiagnostics.events).toBeLessThan(source.frames().length);
  warm.assertOriginalReplay();
});

// 离线 iPad 的同键创建落在一组已封存的修改中间，后续有大量不相关的正文。
it("迟到事件跨过完整发布组时逐条检查无关原件，组内前半段仍参与重算", async () => {
  const { lateEventPolicy, replayByRow } = mainReplicaStoreOptions({}, {});
  const open = async (actor: string, checkpoint?: ReplicaCheckpoint, full = false) => {
    const store = await peer(checkpoint, ":memory:", actor, {
      initialize(db) {
        db.exec(
          "CREATE TABLE walk_daily_decks(date TEXT PRIMARY KEY NOT NULL,items TEXT NOT NULL)"
        );
      },
      policies: { ...policies, walk_daily_decks: { identity: "natural" } },
      storeOptions: {
        eventWindow: full ? false : { maxBytes: 24 * 1024 },
        lateEventPolicy,
        replayByRow,
      },
    });
    stores.push(store);
    return store;
  };
  const remote = await open("remote");
  const checkpoint = remote.checkpoint();
  const source = await open("source", checkpoint);
  const warm = await open("warm", checkpoint);
  const full = await open("full", checkpoint, true);
  remote.write(db => db.exec("INSERT INTO opaque(wide) VALUES(1)"));
  remote.write(db => db.exec("INSERT INTO walk_daily_decks VALUES('today','late')"));
  source.write(db => db.exec("INSERT INTO walk_daily_decks VALUES('today','early')"));
  source.write(db => db.exec("INSERT INTO opaque(wide) VALUES(2)"));
  source.write(db => db.exec("INSERT INTO walk_daily_decks VALUES('tomorrow','group')"));
  source.registerPublication({ id: "crossing", events: ["source#1", "source#3"] });
  for (let i = 0; i < 8; i++)
    source.write(db =>
      db.prepare("INSERT INTO folders(title) VALUES(?)").run(i + "x".repeat(4096))
    );
  const [first, late] = remote.frames();
  if (!first || !late) throw new Error("缺少离线端事件");
  for (const store of [warm, full]) {
    await apply(store, [first, ...source.frames()]);
    await apply(store, [late]);
  }
  equal(warm, full);
  expect(warm.replayDiagnostics.mode).toBe("window");
  expect(warm.replayDiagnostics.events).toBeLessThan(source.frames().length);
});

it.each([false, true])(
  "两组交错跨过迟到切点时，最早成员也参与独立性判断，相交=%s",
  async overlaps => {
    const remote = await pluginPeer("remote");
    const checkpoint = remote.checkpoint();
    const source = await pluginPeer("source", checkpoint);
    const warm = await pluginPeer("warm", checkpoint, {
      eventWindow: { maxTransactions: 2, maxBytes: 16 * 1024 },
    });
    const full = await pluginPeer("full", checkpoint, { eventWindow: false });
    const unrelated = (store: ReplicaStore) =>
      store.write(db => db.exec("INSERT INTO opaque(wide) VALUES(1)"));
    for (let i = 0; i < 20; i++) unrelated(source);
    for (let i = 0; i < 23; i++) unrelated(remote);
    remote.write(db => db.exec("UPDATE plugin_kv SET value='late'"));
    if (overlaps) source.write(db => db.exec("UPDATE plugin_kv SET value='earlier'"));
    else unrelated(source);
    for (let i = 0; i < 4; i++) unrelated(source);
    // 从 24 回到 22 后，第二次扩展才能看见 21。更早的无关前缀超过检查预算。
    source.registerPublication({ id: "inner", events: ["source#21", "source#23"] });
    source.registerPublication({ id: "outer", events: ["source#22", "source#25"] });
    const prefix = remote.frames();
    const late = prefix.pop();
    if (!late) throw new Error("缺少迟到更新");
    for (const store of [warm, full]) {
      await apply(store, [...prefix, ...source.frames()]);
      await apply(store, [late]);
    }
    equal(warm, full);
    if (overlaps) expect(warm.replayDiagnostics.mode).toBe("full");
    else expect(warm.replayDiagnostics).toMatchObject({ mode: "window", events: 1 });
  }
);

// 普通窗口已被独立后台写入挤出，迟到正文仍须以整组前值撤回另一端编辑。
it.each([true, false])("迟到正文只重算具有完整前值的编辑组，组预算足够=%s", async fits => {
  const checkpoint = await seed();
  const source = await make(checkpoint, "author");
  const late = await make(checkpoint, "late");
  const full = await make(checkpoint, "oracle", false);
  const warm = await peer(checkpoint, ":memory:", "receiver", {
    storeOptions: {
      eventWindow: { maxTransactions: fits ? 2 : 1 },
      lateEventPolicy: event =>
        event.mutations.every(m => m.row.table === "folders")
          ? "independent"
          : event.mutations.every(m => m.row.table === "notes" && m.kind === "update")
            ? "edit"
            : undefined,
    },
  });
  stores.push(warm);
  source.write(db => db.exec("UPDATE notes SET body='first'"));
  source.write(db => db.exec("UPDATE notes SET title='paired'"));
  source.registerPublication({ id: "editor", events: ["author#1", "author#2"] });
  for (let i = 0; i < 8; i++)
    source.write(db => db.prepare("INSERT INTO folders(title) VALUES(?)").run(String(i)));
  late.write(db => db.exec("UPDATE notes SET body='late'"));
  for (const store of [warm, full]) {
    await apply(store, source.frames());
    await apply(store, late.frames());
  }
  equal(warm, full);
  expect(warm.replayDiagnostics.mode).toBe(fits ? "window" : "full");
  warm.assertOriginalReplay();
});

// 真实归档事务会在写新版本时追加旧版本的退役标记，只有同笔归档可以进入迟到编辑组。
it.each([true, false])("迟到的历史退役不能脱离版本创建使用正文窗口，同笔归档=%s", async paired => {
  const open = async (actor: string, seed?: ReplicaCheckpoint, full = false) => {
    const store = await peer(seed, ":memory:", actor, {
      initialize(db) {
        db.exec(`CREATE TABLE content_history_versions(id TEXT PRIMARY KEY NOT NULL,version_key TEXT NOT NULL);
          CREATE TABLE content_history_retirements(version_id TEXT PRIMARY KEY NOT NULL);
          CREATE TABLE knowledge_ai_insights(id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL)`);
        if (!seed) db.exec("INSERT INTO content_history_versions VALUES('old','original')");
      },
      policies: {
        ...policies,
        content_history_versions: { identity: "natural" },
        content_history_retirements: { identity: "natural", appendOnly: true },
      },
      storeOptions: {
        eventWindow: full ? false : { maxTransactions: 2 },
        lateEventPolicy: mainReplicaStoreOptions({}, {}).lateEventPolicy,
      },
    });
    stores.push(store);
    return store;
  };
  const mobile = await open("mobile");
  const checkpoint = mobile.checkpoint();
  const warm = await open("desktop", checkpoint),
    full = await open("oracle", checkpoint, true);
  mobile.write(db => {
    if (paired) db.exec("INSERT INTO content_history_versions VALUES('next','archived')");
    db.exec("INSERT INTO content_history_retirements VALUES('old')");
  });
  for (let i = 0; i < 6; i++)
    warm.write(db =>
      db.prepare("INSERT INTO knowledge_ai_insights(label) VALUES(?)").run(String(i))
    );
  await apply(full, warm.frames());
  for (const side of [warm, full]) await apply(side, mobile.frames());
  expect(warm.replayDiagnostics.mode).toBe(paired ? "window" : "full");
  equal(warm, full);
  warm.assertOriginalReplay();
});

// 删除 gg 的编辑发生在一段独立后台写入之前，迟到时接收端可能已经重开。
it.each(["同一会话", "重开", "重开后收紧规则"])(
  "正文先到、历史后到时，跨过独立后台事件仍与规范回放收敛 (%s)",
  async reopen => {
    const checkpoint = await seed();
    const source = await make(checkpoint, "mobile");
    const background = await make(checkpoint, "background");
    const cold = await make(checkpoint, "cold", false);
    const directory = mkdtempSync(join(tmpdir(), "tau-publication-"));
    directories.push(directory);
    const file = join(directory, "test.db");
    const open = (first: boolean) =>
      peer(first ? checkpoint : undefined, file, "receiver", {
        driver: new ReplicaDriver({ verificationHost: { getPath: () => directory } }, file),
        initialize(db) {
          if (first) {
            db.exec(
              "CREATE TABLE padding(data BLOB);INSERT INTO padding VALUES(zeroblob(1048576))"
            );
          }
        },
        policies: { ...policies, padding: { scope: "local" } },
        storeOptions: {
          verificationScope: () => "today",
          eventWindow: { maxTransactions: 2 },
          lateEventPolicy(event) {
            if (
              (first || reopen !== "重开后收紧规则") &&
              event.mutations.every(m => m.row.table === "folders")
            )
              return "independent";
            if (event.mutations.every(m => m.row.table === "notes" && m.kind === "update"))
              return "update";
            return undefined;
          },
        },
      });
    let warm = await open(true);
    stores.push(warm);
    source.write(db => db.exec("UPDATE notes SET body='gg'"));
    source.write(db => db.exec("INSERT INTO folders(title) VALUES('interleaved')"));
    source.write(db => db.exec("UPDATE notes SET title='published'"));
    source.registerPublication({ id: "edit", events: ["mobile#1", "mobile#3"] });
    const [first, other, last] = source.frames();
    for (let i = 0; i < 10; i++) {
      background.write(db => db.prepare("INSERT INTO folders(title) VALUES(?)").run(String(i)));
      if (i === 4) background.write(db => db.exec("UPDATE notes SET title='later'"));
    }
    for (const store of [warm, cold]) {
      await apply(store, [other!, ...background.frames()]);
    }
    if (reopen !== "同一会话") {
      warm.close();
      warm = await open(false);
      stores.push(warm);
      await warm.prepareOpening(() => Promise.resolve());
    }
    for (const store of [warm, cold]) {
      await apply(store, [first!]);
      expect(store.driver.db.prepare("SELECT body FROM notes").pluck().get()).toBe("共同正文");
    }
    equal(warm, cold);
    expect(warm.replayDiagnostics.events).toBeLessThan(background.frames().length);
    for (const store of [warm, cold]) await apply(store, [last!]);
    equal(warm, cold);
    if (reopen === "重开后收紧规则") expect(warm.replayDiagnostics.mode).toBe("full");
    else expect(warm.replayDiagnostics.events).toBeLessThan(background.frames().length);
    expect(warm.driver.db.prepare("SELECT title,body FROM notes").get()).toEqual({
      title: "later",
      body: "gg",
    });
  }
);
