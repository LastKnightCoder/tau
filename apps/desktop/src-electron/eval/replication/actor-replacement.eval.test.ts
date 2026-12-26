import { replicaActorReplacementKey } from "@tau/database-replication/actor-replacement";
import {
  createReplicaDeviceCredential,
  ReplicaRegistrations,
  replicaRegistrationKey,
} from "@tau/database-replication/registration";
import { importReplicaRollup } from "@tau/database-replication/rollup-import";
import { prepareReplicaRollupSource } from "@tau/database-replication/rollup-state";
import { publishReplicaRollup } from "@tau/database-replication/rollup-transfer";
import { ReplicaStore } from "@tau/database-replication/store";
import {
  AutomaticReplicaSync,
  bytesHash,
  pullReplicaRejoin,
} from "@tau/database-replication/transport";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { canonicalJson } from "@tau/db-schema/replication";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";

async function fixture() {
  const values = new Map<string, string>();
  const hooks: {
    read?: (key: string, value: string | undefined) => Promise<string | undefined>;
    compare?: (key: string, expected: string | undefined, next: string) => Promise<void>;
    lost?: (key: string, next: string) => boolean;
  } = {};
  const port = {
    async read(key: string) {
      const value = values.get(key);
      return hooks.read ? hooks.read(key, value) : value;
    },
    async compare(key: string, expected: string | undefined, next: string) {
      await hooks.compare?.(key, expected, next);
      if (values.get(key) !== expected) return false;
      values.set(key, next);
      if (hooks.lost?.(key, next)) throw new Error("lost local acknowledgement");
      return true;
    },
  };
  const registrations = new ReplicaRegistrations(port),
    scope = { sourceId: "actor-rejoin", generation: "private-generation" };
  const requested = await registrations.request(
    { ...scope, profileHash: "a".repeat(64), schemaRevision: 1, hasReplicaMaterial: false },
    { providerId: "bytes", initialization: "create" }
  );
  const active = await registrations.update(requested, { phase: "active" });
  return { values, hooks, port, registrations, scope, active };
}

it("并发首次登记使用同一份耐久设备凭据，换目标或移除后新身份各自隔离", async () => {
  const { active, port, scope, registrations } = await fixture();
  const target = "a".repeat(64);
  const get = () => createReplicaDeviceCredential(port);
  const [first, second] = await Promise.all([
    get()(target, active.actor),
    get()(target, active.actor),
  ]);
  expect(first).toMatch(/^[a-f0-9]{64}$/);
  expect(second).toBe(first);
  expect(await get()(target, active.actor)).toBe(first);
  const another = await get()("b".repeat(64), active.actor);
  const replacement = await registrations.requestActorReplacement(active, "c".repeat(64));
  const next = await get()(target, replacement.actor);
  expect(new Set([first, another, next]).size).toBe(3);
  expect(await get()(target, active.actor)).toBe(first);
  expect(await registrations.read(scope)).toEqual(active);
});

it.for(["本机提交回执丢失", "写入后回读失败"])(
  "%s时不使用未经核实的设备凭据，重开复用已落盘原件",
  async fault => {
    const f = await fixture();
    const open = () => createReplicaDeviceCredential(f.port)("a".repeat(64), f.active.actor);
    let storedKey = "";
    f.hooks.lost = key => {
      storedKey = key;
      return fault === "本机提交回执丢失";
    };
    f.hooks.read = async (key, value) => {
      if (key === storedKey) throw new Error("secret store canary");
      return value;
    };
    const error = await open().catch(reason => String(reason));
    expect(error).toContain("REPLICA_DEVICE_CREDENTIAL_UNAVAILABLE");
    expect(error).not.toMatch(/canary|lost local acknowledgement/);
    const saved = f.values.get(storedKey);
    if (!saved) throw new Error("未模拟凭据落盘后中断");
    f.hooks.read = undefined;
    f.hooks.lost = undefined;
    const issued = await open();
    expect(issued).toMatch(/^[a-f0-9]{64}$/);
    expect(f.values.get(storedKey)).toBe(saved);
    expect(await open()).toBe(issued);
    f.values.set(storedKey, "damaged");
    await expect(open()).rejects.toThrow("REPLICA_DEVICE_CREDENTIAL_UNAVAILABLE");
    expect(f.values.get(storedKey)).toBe("damaged");
    expect(await f.registrations.read(f.scope)).toEqual(f.active);
  }
);

it("重新加入意图及登记确认丢回执后重开沿同一actor继续，安装前不切换登记", async () => {
  const f = await fixture(),
    key = replicaActorReplacementKey(f.scope);
  let lost = true;
  f.hooks.lost = name => {
    if (name !== key || !lost) return false;
    lost = false;
    return true;
  };
  await expect(f.registrations.requestActorReplacement(f.active, "b".repeat(64))).rejects.toThrow(
    "lost local acknowledgement"
  );
  const reopened = new ReplicaRegistrations(f.port),
    pending = await reopened.actorReplacement(f.scope);
  if (!pending) throw new Error("丢回执后没有耐久意图");
  expect((await reopened.read(f.scope))?.actor).toBe(f.active.actor);
  expect(await reopened.requestActorReplacement(f.active, "c".repeat(64))).toEqual(pending);
  await expect(reopened.completeActorReplacement(pending, f.active.actor)).rejects.toThrow(
    "REPLICA_REGISTRATION_MIGRATION_REQUIRED"
  );
  f.hooks.lost = name => {
    if (name !== replicaRegistrationKey(f.scope) || lost) return false;
    lost = true;
    return true;
  };
  await expect(reopened.completeActorReplacement(pending, pending.actor)).rejects.toThrow(
    "lost local acknowledgement"
  );
  expect((await reopened.read(f.scope))?.actor).toBe(pending.actor);
  f.hooks.lost = undefined;
  expect(
    await new ReplicaRegistrations(f.port).completeActorReplacement(pending, pending.actor)
  ).toEqual({ ...f.active, actor: pending.actor });
  expect(await reopened.actorReplacement(f.scope)).toBeUndefined();
});

it("安装期间的新暂停意图在确认actor时保留，不重开网络或覆盖启停意图", async () => {
  const f = await fixture(),
    intent = await f.registrations.requestActorReplacement(f.active, "b".repeat(64));
  let paused = f.active;
  f.hooks.compare = async (key, _expected, next) => {
    if (key !== replicaRegistrationKey(f.scope) || JSON.parse(next).actor !== intent.actor) return;
    f.hooks.compare = undefined;
    paused = await f.registrations.update(f.active, { enabled: false });
  };
  const completed = await f.registrations.completeActorReplacement(intent, intent.actor);
  expect(completed).toEqual({ ...paused, actor: intent.actor });
  expect(await f.registrations.readGeneration(f.scope.generation)).toEqual(completed);
});

it("缺失或损坏的重新加入意图不改写活跃登记，未知格式原件保留", async () => {
  const f = await fixture(),
    intent = await f.registrations.requestActorReplacement(f.active, "b".repeat(64));
  const key = replicaActorReplacementKey(f.scope),
    original = f.values.get(key);
  if (!original) throw new Error("缺少意图原件");
  await expect(
    f.registrations.completeActorReplacement(
      { ...intent, retirement: "c".repeat(64) },
      intent.actor
    )
  ).rejects.toThrow("REPLICA_REGISTRATION_MIGRATION_REQUIRED");
  expect(await f.registrations.read(f.scope)).toEqual(f.active);
  f.values.delete(key);
  await expect(f.registrations.completeActorReplacement(intent, intent.actor)).rejects.toThrow(
    "REPLICA_REGISTRATION_MIGRATION_REQUIRED"
  );
  expect(await f.registrations.read(f.scope)).toEqual(f.active);
  const damaged = canonicalJson({ ...intent, version: 2 });
  f.values.set(key, damaged);
  await expect(f.registrations.actorReplacement(f.scope)).rejects.toThrow(
    "REPLICA_ACTOR_REPLACEMENT_INVALID"
  );
  expect(f.values.get(key)).toBe(damaged);
  expect(await f.registrations.read(f.scope)).toEqual(f.active);
});

it("并发确认使旧登记读取过期时，不为已完成的旧actor再创建第二份重新加入意图", async () => {
  const f = await fixture(),
    intent = await f.registrations.requestActorReplacement(f.active, "b".repeat(64));
  f.hooks.read = async (key, value) => {
    if (key !== replicaRegistrationKey(f.scope)) return value;
    f.hooks.read = undefined;
    await f.registrations.completeActorReplacement(intent, intent.actor);
    return value;
  };
  expect(await f.registrations.requestActorReplacement(f.active, "b".repeat(64))).toEqual({
    ...intent,
    phase: "complete",
  });
  expect(await f.registrations.actorReplacement(f.scope)).toBeUndefined();
  expect((await f.registrations.read(f.scope))?.actor).toBe(intent.actor);
});

for (const platform of ["node", "wasm"] as const)
  it(`${platform}旧版已完成登记的库保留原子切换写入身份，COMMIT失败及重试保全原包／队列／基线，新旧操作继续按原身份同步`, async () => {
    const f = await fixture(),
      runtime = platform === "wasm" ? await WasmReplicaRuntime.create() : undefined,
      left = runtime ? runtime.open() : new ReplicaDriver(),
      right = runtime ? runtime.open() : new ReplicaDriver();
    const sql =
      "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT);CREATE TABLE fail_parent(id INTEGER PRIMARY KEY);CREATE TABLE fail_child(id INTEGER REFERENCES fail_parent(id) DEFERRABLE INITIALLY DEFERRED)";
    left.db.exec(sql);
    right.db.exec(sql);
    left.db.exec("INSERT INTO entries(title)VALUES('原基线')");
    const configuration = {
        source: f.scope.sourceId,
        epoch: f.active.epoch,
        actor: f.active.actor,
      },
      policies = {
        entries: {},
        fail_parent: { scope: "local" as const },
        fail_child: { scope: "local" as const },
      },
      options = { protocolEpoch: 1, compatibleReadEpochs: [] };
    const a = await ReplicaStore.open(
        left,
        configuration,
        policies,
        undefined,
        undefined,
        {},
        options
      ),
      b = await ReplicaStore.open(
        right,
        { ...configuration, actor: "other" },
        policies,
        a.checkpoint(),
        undefined,
        {},
        options
      );
    const objects = new Map<string, Uint8Array>(),
      provider = {
        async get(name: string) {
          return objects.get(name)?.slice();
        },
        async putImmutable(name: string, bytes: Uint8Array) {
          objects.set(name, bytes.slice());
        },
        async list(prefix: string) {
          return { names: [...objects.keys()].filter(name => name.startsWith(prefix)).sort() };
        },
      };
    let syncA: AutomaticReplicaSync | undefined, syncB: AutomaticReplicaSync | undefined;
    const originals = () => ({
      state: left.db
        .prepare(
          "SELECT actor_id,next_sequence,lamport,revision,hex(checkpoint) AS checkpoint FROM replica_state"
        )
        .get(),
      capture: left.db
        .prepare("SELECT configuration,schema_cookie FROM replica_capture_state")
        .all(),
      events: left.db
        .prepare("SELECT id,hex(payload) AS payload FROM replica_events ORDER BY id")
        .all(),
      outbox: left.db.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").all(),
    });
    try {
      a.write(db => db.exec("INSERT INTO entries(title)VALUES('旧离线输入')"));
      b.receivePeer(a.preparePeerWatermark({ schemaRevision: 1, now: 1 }));
      const retired = b.retirePeer(configuration.actor);
      a.receivePeer(retired);
      const intent = await f.registrations.requestActorReplacement(f.active, bytesHash(retired));
      const capture = {
        sourceId: f.scope.sourceId,
        generation: f.scope.generation,
        epoch: f.active.epoch,
        actor: f.active.actor,
        profileHash: a.profile.hash,
        tables: ["entries"],
      };
      left.db
        .prepare("INSERT INTO replica_capture_state VALUES('main',?,?)")
        .run(canonicalJson(capture), left.db.pragma("schema_version", { simple: true }));
      const stale = left.stamp();
      a.write(db => db.exec("UPDATE entries SET title='第二条离线' WHERE title='旧离线输入'"));
      const before = originals();
      expect(a.replaceActor({ intent, expected: stale, generation: f.scope.generation })).toBe(
        "stale"
      );
      expect(originals()).toEqual(before);
      left.db.exec(
        "CREATE TEMP TRIGGER fail_actor AFTER UPDATE OF actor_id ON replica_state BEGIN INSERT INTO fail_child VALUES(404); END"
      );
      expect(() =>
        a.replaceActor({ intent, expected: left.stamp(), generation: f.scope.generation })
      ).toThrow(/FOREIGN KEY|constraint/i);
      expect(originals()).toEqual(before);
      expect(a.configuration.actor).toBe(configuration.actor);
      left.db.exec("DROP TRIGGER fail_actor");
      expect(
        a.replaceActor({ intent, expected: left.stamp(), generation: f.scope.generation })
      ).toBe("applied");
      expect(a.configuration.actor).toBe(intent.actor);
      expect(originals().events).toEqual(before.events);
      expect(originals().outbox).toEqual(before.outbox);
      expect(
        left.db
          .prepare(
            "SELECT actor_id,next_sequence,lamport,hex(checkpoint) AS checkpoint FROM replica_state"
          )
          .get()
      ).toEqual({
        actor_id: intent.actor,
        next_sequence: 0n,
        lamport: 2n,
        checkpoint: (before.state as { checkpoint: string }).checkpoint,
      });
      await f.registrations.completeActorReplacement(intent, intent.actor);
      a.write(db => db.exec("INSERT INTO entries(title)VALUES('新身份输入')"));
      const after = originals();
      expect(a.replaceActor({ intent, expected: stale, generation: f.scope.generation })).toBe(
        "known"
      );
      expect(originals()).toEqual(after);
      expect(
        left.db.prepare("SELECT actor,sequence,lamport FROM replica_events ORDER BY lamport").all()
      ).toEqual([
        { actor: configuration.actor, sequence: 1n, lamport: 1n },
        { actor: configuration.actor, sequence: 2n, lamport: 2n },
        { actor: intent.actor, sequence: 1n, lamport: 3n },
      ]);
      syncA = new AutomaticReplicaSync(a, provider, 1, 600000);
      syncB = new AutomaticReplicaSync(b, provider, 1, 600000);
      await syncA.start();
      await syncA.stop();
      await syncB.start();
      await syncB.stop();
      expect(right.db.prepare("SELECT title FROM entries ORDER BY title").all()).toEqual([
        { title: "原基线" },
        { title: "新身份输入" },
        { title: "第二条离线" },
      ]);
      expect(
        right.db.prepare("SELECT id,hex(payload) AS payload FROM replica_events ORDER BY id").all()
      ).toEqual(after.events);
      expect(
        left.db.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").all()
      ).toEqual(after.outbox);
      const root = resolve(
        process.cwd(),
        "../../output/replica-business/actor-replacement",
        randomUUID()
      );
      mkdirSync(root, { recursive: true });
      writeFileSync(resolve(root, `${platform}-source.sqlite`), left.db.serialize());
      writeFileSync(resolve(root, `${platform}-receiver.sqlite`), right.db.serialize());
      writeFileSync(resolve(root, "intent.json"), canonicalJson(intent));
      console.info(`[actor-replacement] ${root}`);
    } finally {
      await syncA?.stop();
      await syncB?.stop();
      a.close();
      b.close();
    }
  });

for (const origin of ["原检查点", "滚动归档"] as const)
  it(`被移除设备从${origin}重新加入时只读补齐云端尾部，未核实退役或缺少已确认事件时拒绝接管`, async () => {
    const scope = { source: "rejoin", epoch: "same", actor: "other" };
    const options = { protocolEpoch: 1, compatibleReadEpochs: [] };
    const policies = { entries: {} };
    const runtime = await WasmReplicaRuntime.create();
    const sql = "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)";
    const source = new ReplicaDriver();
    source.db.exec(sql + ";INSERT INTO entries(title)VALUES('base')");
    const writer = await ReplicaStore.open(
      source,
      scope,
      policies,
      undefined,
      undefined,
      {},
      options
    );
    const objects = new Map<string, Uint8Array>();
    const writes: string[] = [];
    const unreadable = new Set<string>();
    const provider = {
      async get(name: string) {
        return unreadable.has(name) ? undefined : objects.get(name)?.slice();
      },
      async list(prefix: string) {
        return { names: [...objects.keys()].filter(name => name.startsWith(prefix)).sort() };
      },
      async putImmutable(name: string, bytes: Uint8Array) {
        writes.push(name);
        objects.set(name, bytes.slice());
      },
    };
    const removed = new ReplicaDriver();
    removed.db.exec(sql);
    const original = await ReplicaStore.open(
      removed,
      { ...scope, actor: "removed" },
      policies,
      writer.checkpoint(),
      undefined,
      {},
      options
    );
    const sync = new AutomaticReplicaSync(writer, provider, 1, 600000);
    const previous = new AutomaticReplicaSync(original, provider, 1, 600000);
    let candidate: ReplicaStore | undefined;
    try {
      await sync.start();
      original.write(db => db.exec("INSERT INTO entries(title)VALUES('shared')"));
      await previous.start();
      await previous.stop();
      original.write(db => db.exec("INSERT INTO entries(title)VALUES('offline')"));
      await sync.flush();
      await sync.retireDevice("removed");
      const digest = writer.peerView().retirementDigests?.[0];
      if (!digest) throw new Error("移除原件缺失");
      const retired = { actor: "removed", digest };
      const rollup =
        origin === "滚动归档"
          ? await publishReplicaRollup(provider, await prepareReplicaRollupSource(writer, 1))
          : undefined;
      if (rollup)
        for (const name of objects.keys()) if (name.includes("/events/")) objects.delete(name);
      writes.length = 0;
      writer.write(db => db.exec("INSERT INTO entries(title)VALUES('tail')"));
      await sync.flush();
      await sync.stop();
      const tail = writes.filter(name => name.includes("/events/")).at(-1);
      if (!tail) throw new Error("未发布云端尾部");
      const bytes = objects.get(tail);
      if (!bytes) throw new Error("尾部原件缺失");
      const latest = writes.filter(name => name.includes("/peers/"));
      if (!latest.length) throw new Error("未发布云端最新水位");
      writes.length = 0;
      const driver = runtime.open();
      driver.db.exec(sql);
      const configuration = { ...scope, actor: "fresh" };
      candidate = rollup
        ? await importReplicaRollup({
            driver,
            configuration,
            policies,
            options,
            rollup,
            schemaRevision: 1,
          })
        : await ReplicaStore.open(
            driver,
            configuration,
            policies,
            writer.checkpoint(),
            undefined,
            {},
            options
          );
      const pull = (store: ReplicaStore, digest: string) =>
        pullReplicaRejoin(store, provider, 1, undefined, () => undefined, { ...retired, digest });
      await expect(pull(candidate, "0".repeat(64))).rejects.toThrow(
        "REPLICA_ACTOR_REPLACEMENT_WAITING"
      );
      objects.delete(tail);
      // 目录中最后一份水位读不到，不能用上一份合法水位把缺失的尾部当成空集。
      for (const name of latest) unreadable.add(name);
      await expect(pull(candidate, digest)).rejects.toThrow("REPLICA_ACTOR_REPLACEMENT_WAITING");
      expect(
        candidate.peerView().devices.find(device => device.actor === "other")?.watermark?.applied
      ).toEqual({ other: "0", removed: "1" });
      unreadable.clear();
      await expect(pull(candidate, digest)).rejects.toThrow("REPLICA_ACTOR_REPLACEMENT_WAITING");
      objects.set(tail, bytes);
      await pull(candidate, digest);
      expect(writes).toEqual([]);
      expect(driver.db.prepare("SELECT title FROM entries ORDER BY title").pluck().all()).toEqual([
        "base",
        "shared",
        "tail",
      ]);
      expect(removed.db.prepare("SELECT title FROM entries ORDER BY title").pluck().all()).toEqual([
        "base",
        "offline",
        "shared",
      ]);
      expect(candidate.peerPosition().localSequence).toBe("0");
    } finally {
      await previous.stop();
      await sync.stop();
      candidate?.close();
      original.close();
      writer.close();
    }
  });
