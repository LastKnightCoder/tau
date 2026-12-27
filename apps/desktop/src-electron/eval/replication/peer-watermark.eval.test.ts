// @vitest-environment node
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import {
  commonReplicaProgress,
  inspectArchiveProgress,
} from "../../../../../packages/database-replication/src/archive-progress";
import { ReplicaPeers, type ReplicaPeerDevice } from "@tau/database-replication/peers";
import { replicaDeviceRetired } from "@tau/database-replication/progress";
import { ReplicaStore } from "@tau/database-replication/store";
import {
  AutomaticReplicaSync,
  bytesHash,
  libraryObjectRoot,
} from "@tau/database-replication/transport";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import {
  canonicalJson,
  decodeReplicaPeerRecord,
  encodeReplicaPeerRecord,
  replicaVectorCovers,
  type ReplicaPeerWatermark,
} from "@tau/db-schema/replication";
import {
  readCompletePageHorizon,
  readReplicaAppliedHorizon,
} from "@tau/database-replication/applied-horizon";

it("设备水位只越过连续接纳前缀，缺包、等待、无裁决冲突和歧义均阻塞", async () => {
  const db = new Database(":memory:").defaultSafeIntegers();
  try {
    db.exec(
      "CREATE TABLE replica_events(id TEXT PRIMARY KEY,actor TEXT,sequence INTEGER,equivocated INTEGER);CREATE TABLE replica_applications(event_id TEXT PRIMARY KEY,status TEXT,detail TEXT);CREATE TABLE replica_publication_members(event_id TEXT PRIMARY KEY,publication_id TEXT)"
    );
    db.exec(
      "CREATE TABLE replica_state(id TEXT,revision INTEGER);INSERT INTO replica_state VALUES('main',1)"
    );
    const read = async (sql: string) => db.prepare<[], Record<string, unknown>>(sql).all();
    const add = (actor: string, sequence: number, status?: string, equivocated = 0) => {
      db.prepare("INSERT INTO replica_events VALUES(?,?,?,?)").run(
        `${actor}#${sequence}`,
        actor,
        sequence,
        equivocated
      );
      if (status)
        db.prepare("INSERT INTO replica_applications(event_id,status) VALUES(?,?)").run(
          `${actor}#${sequence}`,
          status
        );
    };
    add("missing", 2, "applied");
    expect(await readCompletePageHorizon(db, 1n, read)).toBeUndefined();
    add("waiting", 1, "applied");
    add("waiting", 2, "waiting");
    add("waiting", 3, "applied");
    add("conflict", 1, "conflict");
    add("received", 1);
    add("ambiguous", 1, "applied", 1);
    add("settled", 1, "applied");
    add("settled", 2, "applied");
    expect(readReplicaAppliedHorizon(db)).toEqual({
      complete: false,
      applied: {
        missing: "0",
        waiting: "1",
        conflict: "0",
        received: "0",
        ambiguous: "0",
        settled: "2",
      },
    });
    const prefix = readReplicaAppliedHorizon(db);
    add("missing", 1, "applied");
    expect(readReplicaAppliedHorizon(db, prefix.applied, new Set(["missing"]), true)).toEqual(
      readReplicaAppliedHorizon(db)
    );
    expect(await readCompletePageHorizon(db, 1n, read)).toBeUndefined();
    db.exec(
      "UPDATE replica_applications SET status='applied';INSERT INTO replica_applications(event_id,status) VALUES('received#1','applied');UPDATE replica_events SET equivocated=0"
    );
    expect(readReplicaAppliedHorizon(db, prefix.applied, new Set(["missing"]), true)).toEqual(
      readReplicaAppliedHorizon(db)
    );
    expect(await readCompletePageHorizon(db, 0n, read)).toBeUndefined();
    // 跨桥丢掉一个完整来源或读到更晚的序号时，不可沿用其余来源的成功结果。
    await expect(
      readCompletePageHorizon(db, 1n, async sql => (await read(sql)).slice(1))
    ).resolves.toBeUndefined();
    await expect(
      readCompletePageHorizon(db, 1n, async sql =>
        (await read(sql)).map(group =>
          group.actor === "settled"
            ? { ...group, last: 3n, entries: 3n, sequences: 3n, accepted: 3n }
            : group
        )
      )
    ).resolves.toBeUndefined();
    expect(await readCompletePageHorizon(db, 1n, read)).toEqual(readReplicaAppliedHorizon(db));
    expect(readReplicaAppliedHorizon(db)).toEqual({
      complete: true,
      applied: {
        missing: "2",
        waiting: "3",
        conflict: "1",
        received: "1",
        ambiguous: "1",
        settled: "2",
      },
    });
  } finally {
    db.close();
  }
});

it("压缩后的原事件只能由已验证检查点覆盖前缀续接，不能凭最大序号跳过", () => {
  const db = new Database(":memory:").defaultSafeIntegers();
  try {
    db.exec(
      "CREATE TABLE replica_events(id TEXT,actor TEXT,sequence INTEGER,equivocated INTEGER);CREATE TABLE replica_applications(event_id TEXT,status TEXT,detail TEXT);CREATE TABLE replica_publication_members(event_id TEXT PRIMARY KEY,publication_id TEXT);INSERT INTO replica_events VALUES('a#6','a',6,0),('a#7','a',7,0);INSERT INTO replica_applications(event_id,status) VALUES('a#6','applied'),('a#7','applied')"
    );
    expect(readReplicaAppliedHorizon(db)).toEqual({ complete: false, applied: { a: "0" } });
    expect(readReplicaAppliedHorizon(db, { a: "5" })).toEqual({
      complete: true,
      applied: { a: "7" },
    });
    expect(replicaVectorCovers({ a: "7", b: "1" }, { a: "6", b: "2" })).toBe(false);
    expect(replicaVectorCovers({ a: "7", b: "2" }, { a: "6", b: "2" })).toBe(true);
    db.exec(
      "INSERT INTO replica_events VALUES('a#3','a',3,1);INSERT INTO replica_applications(event_id,status) VALUES('a#3','applied')"
    );
    expect(readReplicaAppliedHorizon(db, { a: "5" })).toEqual({
      complete: false,
      applied: { a: "0" },
    });
  } finally {
    db.close();
  }
});

it("归档进度按来源取共同水位，离线端照计，退役端不再阻塞但其已发布输入仍在", async () => {
  const { watermark, close } = await peerRecovery("node");
  try {
    const member = (
      actor: string,
      applied: Record<string, string>,
      extra: Partial<ReplicaPeerWatermark> = {}
    ): ReplicaPeerDevice => ({
      actor,
      name: actor,
      current: actor === "desktop",
      state: "active",
      watermark: { ...watermark(actor), settled: true, applied, ...extra },
    });
    const desktop = member("desktop", { desktop: "500", phone: "300", old: "9", rare: "1" });
    const phone = member("phone", { desktop: "300", phone: "500", old: "8" }, { updatedAt: 1 });
    const third = member("third", { desktop: "400", phone: "400", old: "9", rare: "1" });
    const retired: ReplicaPeerDevice = { ...member("old", {}), state: "retired" };
    const devices = [desktop, phone, third, retired];
    const result = commonReplicaProgress({ verified: true, devices });
    expect(result.common).toEqual({ desktop: "300", phone: "300", old: "8", rare: "0" });
    expect([...result.waiting].sort()).toEqual(["desktop", "phone"]);
    const advanced = commonReplicaProgress({
      verified: true,
      devices: [desktop, third, retired, { ...phone, state: "retired" }],
    });
    expect(advanced.common).toEqual({ desktop: "400", phone: "300", old: "9", rare: "1" });
    expect(commonReplicaProgress({ verified: false, devices })).toMatchObject({
      common: {},
      reason: "unverified",
    });
    for (const change of [{ settled: false }, { checkpoint: "another" }, { epoch: "elsewhere" }]) {
      const blocked = commonReplicaProgress({
        verified: true,
        devices: [desktop, member("phone", { desktop: "500" }, change)],
      });
      expect(blocked.common).toEqual({});
      expect(blocked.reason).toBe(change.settled === false ? "unsettled" : "scope");
    }
  } finally {
    await close();
  }
});

it("归档候选不越过未封口输入，边界穿过同一发布组时退到完整前缀", async () => {
  const driver = new ReplicaDriver();
  driver.db.exec(
    "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT); CREATE TABLE prepared(id INTEGER PRIMARY KEY)"
  );
  const store = await ReplicaStore.open(
    driver,
    { source: "archive-progress", epoch: "one", actor: "desktop" },
    { entries: {}, prepared: { scope: "local" } },
    undefined,
    undefined,
    {},
    {
      protocolEpoch: 1,
      publicationPolicy: db => ({
        scopes: event => (event.sequence === "1" ? [] : ["body"]),
        ready: () => !!db.prepare("SELECT 1 FROM prepared").get(),
      }),
    }
  );
  try {
    store.write(db => db.exec("INSERT INTO entries(title) VALUES('initial')"));
    const acknowledge = (through: number) => {
      const local = store.preparePeerWatermark({
        schemaRevision: 1,
        now: through,
        publishedSequence: store.localSequence(),
      });
      store.confirmPeer(bytesHash(local));
      const record = decodeReplicaPeerRecord(local);
      if (record.kind !== "watermark") throw new Error("缺少本机日常水位");
      store.receivePeer(
        encodeReplicaPeerRecord({
          ...record,
          actor: "phone",
          issuer: "phone",
          sequence: String(through),
          applied: { desktop: String(through) },
        })
      );
    };
    acknowledge(1);
    store.write(db => db.exec("UPDATE entries SET title='edited'"));
    expect(await inspectArchiveProgress(store)).toMatchObject({
      candidate: { desktop: "0" },
      reason: "unsettled",
    });
    store.write(db => db.exec("UPDATE entries SET title='prepared'"));
    store.write(db => db.exec("INSERT INTO prepared VALUES(1)"));
    await store.flushPublications();
    acknowledge(2);
    const preserved = store.frames();
    expect(await inspectArchiveProgress(store)).toMatchObject({
      common: { desktop: "2" },
      candidate: { desktop: "1" },
      reason: "publication",
    });
    acknowledge(3);
    expect((await inspectArchiveProgress(store)).candidate).toEqual({ desktop: "3" });
    expect(store.frames()).toEqual(preserved);
  } finally {
    store.close();
  }
});

it("水位和不可逆退役记录规范往返，未知字段和自报其他设备水位不能混入", () => {
  const record: ReplicaPeerWatermark = {
    format: "tau-replica-peer",
    version: 1,
    kind: "watermark",
    source: "library",
    epoch: "epoch",
    actor: "phone",
    issuer: "phone",
    sequence: "1",
    updatedAt: 42,
    name: "手机",
    protocolEpoch: 1,
    schemaRevision: 1,
    profile: "a".repeat(64),
    checkpoint: "checkpoint",
    applied: { phone: "2", desktop: "3" },
    settled: true,
  };
  expect(decodeReplicaPeerRecord(encodeReplicaPeerRecord(record))).toEqual(record);
  const retired = {
    format: "tau-replica-peer" as const,
    version: 1 as const,
    kind: "retirement" as const,
    source: "library",
    epoch: "epoch",
    actor: "phone",
    issuer: "desktop",
    sequence: "2",
    updatedAt: 43,
  };
  expect(decodeReplicaPeerRecord(encodeReplicaPeerRecord(retired))).toEqual(retired);
  for (const changed of [
    { ...record, issuer: "desktop" },
    { ...record, hidden: "ignored" },
    { ...record, applied: { phone: "-1" } },
  ])
    expect(() =>
      decodeReplicaPeerRecord(new TextEncoder().encode(canonicalJson(changed)))
    ).toThrow();
});

it("设备声明同位置重开不产生新版本，显式退役不能被后继active覆盖且离线原包保留", async () => {
  const left = new ReplicaDriver(),
    right = new ReplicaDriver();
  for (const driver of [left, right])
    driver.db.exec("CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)");
  const configuration = { source: "peers", epoch: "epoch", actor: "desktop" };
  const a = await ReplicaStore.open(left, configuration),
    b = await ReplicaStore.open(right, { ...configuration, actor: "phone" }, {}, a.checkpoint());
  const peersA = new ReplicaPeers(left, configuration),
    peersB = new ReplicaPeers(right, b.configuration);
  const input = {
    name: "Tau",
    protocolEpoch: 1,
    schemaRevision: 1,
    profile: a.profile.hash,
    checkpoint: a.checkpoint().id,
    applied: {},
    settled: true,
  };
  try {
    const first = peersA.watermark(input, 42);
    expect(peersB.receive(first)).toBe("known");
    const phone = peersB.watermark({ ...input, name: "手机" }, 43);
    expect(peersA.receive(phone)).toBe("known");
    expect(peersA.view().verified).toBe(false);
    peersA.confirm(bytesHash(first));
    peersB.confirm(bytesHash(phone));
    expect(peersA.view().verified).toBe(true);
    const reopened = new ReplicaPeers(left, configuration);
    expect(reopened.watermark(input, 999)).toEqual(first);
    expect(left.db.prepare("SELECT count(*) AS n FROM replica_peer_records").get()).toEqual({
      n: 2n,
    });
    b.write(db => db.exec("INSERT INTO entries(title)VALUES('offline input')"));
    const before = [
      right.db.prepare("SELECT * FROM replica_events").all(),
      right.db.prepare("SELECT * FROM replica_outbox").all(),
    ];
    const phoneRead = async (sql: string) =>
      right.db.prepare(sql).all() as Record<string, unknown>[];
    await peersB.preparePageRecords(phoneRead);
    expect(peersB.view().verified).toBe(true);
    const retirement = peersA.retire("phone", 44);
    expect(peersB.receive(retirement)).toBe("known");
    expect(peersB.receive(phone)).toBe("known");
    expect(peersB.view().devices.find(device => device.current)?.state).toBe("retired");
    expect(() => peersB.watermark(input, 45)).toThrow("REPLICA_DEVICE_RETIRED");
    const reopenedPhone = new ReplicaPeers(right, b.configuration);
    await reopenedPhone.preparePageRecords(async sql => (await phoneRead(sql)).slice(0, -1));
    expect(() => reopenedPhone.watermark(input, 46)).toThrow("REPLICA_DEVICE_RETIRED");
    await reopenedPhone.preparePageRecords(phoneRead);
    expect(reopenedPhone.view()).toEqual(peersB.view());
    expect([
      right.db.prepare("SELECT * FROM replica_events").all(),
      right.db.prepare("SELECT * FROM replica_outbox").all(),
    ]).toEqual(before);
    expect(peersA.retire("phone", 999)).toEqual(retirement);
  } finally {
    a.close();
    b.close();
  }
});

it("损坏或分叉设备声明保留原件并撤销安全资格，不阻断独立业务提交", async () => {
  const driver = new ReplicaDriver();
  driver.db.exec("CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)");
  const store = await ReplicaStore.open(driver, {
    source: "peers",
    epoch: "epoch",
    actor: "desktop",
  });
  try {
    const peers = new ReplicaPeers(driver, store.configuration);
    const input = {
      name: "Tau",
      protocolEpoch: 1,
      schemaRevision: 1,
      profile: store.profile.hash,
      checkpoint: store.checkpoint().id,
      applied: {},
      settled: true,
    };
    const first = peers.watermark(input, 1);
    peers.confirm(bytesHash(first));
    const next = peers.watermark({ ...input, name: "renamed" }, 2);
    peers.confirm(bytesHash(next));
    expect(peers.view().verified).toBe(true);
    // 旧序号在新水位之后才分叉，热读仍须撤销安全资格。
    const fork = { ...decodeReplicaPeerRecord(first), updatedAt: 2 };
    expect(peers.receive(encodeReplicaPeerRecord(fork))).toBe("known");
    expect(peers.view().verified).toBe(false);
    expect(peers.view().devices.find(device => device.current)?.state).toBe("unconfirmed");
    const cold = new ReplicaPeers(driver, store.configuration);
    await cold.preparePageRecords(
      async sql => driver.db.prepare(sql).all() as Record<string, unknown>[]
    );
    expect(cold.view()).toEqual(peers.view());
    expect(peers.view()).toEqual(new ReplicaPeers(driver, store.configuration).view());
    const broken = new TextEncoder().encode("broken peer record");
    expect(peers.receive(broken)).toBe("invalid");
    expect(
      driver.db.prepare("SELECT payload FROM replica_peer_records WHERE status='invalid'").get()
    ).toEqual({ payload: Buffer.from(broken) });
    store.write(db => db.exec("INSERT INTO entries(title)VALUES('independent input')"));
    expect(driver.db.prepare("SELECT title FROM entries").get()).toEqual({
      title: "independent input",
    });
  } finally {
    store.close();
  }
});

function peerRemoval(by: ReplicaPeerWatermark, actor: string, sequence: string) {
  return encodeReplicaPeerRecord({
    format: by.format,
    version: by.version,
    source: by.source,
    epoch: by.epoch,
    kind: "retirement",
    actor,
    issuer: by.actor,
    sequence,
    updatedAt: by.updatedAt + 1,
  });
}

async function peerRecovery(
  backend: "node" | "wasm",
  hooks?: {
    beforeGet?: (name: string) => Promise<void>;
    beforePeerList?: () => void;
  }
) {
  const driver =
    backend === "node" ? new ReplicaDriver() : (await WasmReplicaRuntime.create()).open();
  driver.db.exec("CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)");
  const scope = { source: "peer-recovery", epoch: "epoch", actor: "desktop" };
  const store = await ReplicaStore.open(
    driver,
    scope,
    {},
    undefined,
    undefined,
    {},
    { protocolEpoch: 1 }
  );
  const objects = new Map<string, Uint8Array>();
  const get = async (name: string) => {
    await hooks?.beforeGet?.(name);
    return objects.get(name)?.slice();
  };
  const sync = new AutomaticReplicaSync(
    store,
    {
      get,
      getListed: backend === "wasm" ? get : undefined,
      async putImmutable(name, bytes) {
        if (objects.has(name)) expect(objects.get(name)).toEqual(bytes);
        objects.set(name, bytes.slice());
      },
      async list(prefix) {
        if (prefix.endsWith("/peers/")) hooks?.beforePeerList?.();
        return { names: [...objects.keys()].filter(name => name.startsWith(prefix)).sort() };
      },
    },
    1,
    600000
  );
  await sync.start();
  const root = libraryObjectRoot(scope.source, scope.epoch) + "peers/";
  const add = (actor: string, bytes: Uint8Array) => {
    const name = root + bytesHash(Buffer.from(actor)) + "/" + bytesHash(bytes) + ".json";
    objects.set(name, bytes);
    return name;
  };
  const base = store.peerView().devices.find(device => device.current)?.watermark;
  if (!base) throw new Error("本机水位缺失");
  const watermark = (actor: string, sequence = "1", updatedAt = 10): ReplicaPeerWatermark => ({
    ...base,
    actor,
    issuer: actor,
    sequence,
    updatedAt,
  });
  const inspect = () => sync.maintain(context => context.peers());
  const cold = async () => {
    const peers = new ReplicaPeers(driver, scope);
    await peers.preparePageRecords(
      async sql => driver.db.prepare(sql).all() as Record<string, unknown>[]
    );
    expect(peers.view()).toEqual(new ReplicaPeers(driver, scope).view());
    return peers.view();
  };
  const close = async () => {
    await sync.stop();
    store.close();
  };
  return { driver, store, sync, objects, add, watermark, inspect, cold, close };
}

it("并发核验不得用另一轮的成功覆盖已发现的摘要错误", async () => {
  const blocked = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let badName: string | undefined;
  let badRead = false;
  const { add, objects, inspect, close } = await peerRecovery("node", {
    async beforeGet(name) {
      if (name === badName) badRead = true;
      else if (badRead && name.includes("/peers/")) {
        badName = undefined;
        badRead = false;
        blocked.resolve();
        await resume.promise;
      }
    },
  });
  try {
    const original = Buffer.from('{"kind":');
    const path = add("desktop", original);
    badName = path;
    objects.set(path, original.slice(0, -1));
    const first = inspect();
    await Promise.race([
      blocked.promise,
      first.then(() => {
        throw new Error("首次核验未抵达暂停点");
      }),
    ]);
    objects.set(path, original);
    expect((await inspect()).verified).toBe(true);
    resume.resolve();
    expect((await first).verified).toBe(false);
  } finally {
    resume.resolve();
    await close();
  }
});

it("重列远端目录期间本机收到迟到分叉，即使目录未变也不能交付旧核验", async () => {
  let inject: (() => void) | undefined;
  const { store, watermark, add, inspect, cold, close } = await peerRecovery("node", {
    beforePeerList: () => inject?.(),
  });
  try {
    const phone = watermark("phone");
    add("phone", encodeReplicaPeerRecord(phone));
    add("phone", Buffer.from('{"kind":'));
    expect((await inspect()).verified).toBe(true);
    const fork = encodeReplicaPeerRecord({ ...phone, updatedAt: 12 });
    let scans = 0;
    inject = () => {
      if (++scans === 2) store.receivePeer(fork);
    };
    expect((await inspect()).verified).toBe(false);
    expect((await cold()).devices.find(device => device.actor === "phone")?.state).toBe(
      "unconfirmed"
    );
    expect(store.knownPeerRecords([bytesHash(fork)])).toMatchObject([
      { actor: "phone", status: "known" },
    ]);
  } finally {
    await close();
  }
});

it.each(["签发者", "目标"] as const)(
  "退役%s的旧序分叉被本机投影损坏掩盖时不得通过核验",
  async role => {
    const { driver, add, watermark, inspect, close } = await peerRecovery("node");
    try {
      const tablet = watermark("tablet");
      const actor = role === "签发者" ? "tablet" : "phone";
      add("tablet", encodeReplicaPeerRecord(tablet));
      add("phone", encodeReplicaPeerRecord(watermark("phone")));
      const fork = encodeReplicaPeerRecord(watermark(actor, "1", 12));
      add(actor, fork);
      add(actor, encodeReplicaPeerRecord(watermark(actor, "3")));
      add("phone", peerRemoval(tablet, "phone", "4"));
      expect((await inspect()).verified).toBe(role === "目标");
      const digest = bytesHash(fork);
      driver.db.prepare("UPDATE replica_peer_records SET sequence=2 WHERE digest=?").run(digest);
      const verified = await inspect().then(
        view => view.verified,
        error => {
          if (!String(error).includes("REPLICA_PEER_INVALID")) throw error;
          return false;
        }
      );
      expect(verified).toBe(false);

      expect(
        driver.db
          .prepare("SELECT hex(payload) FROM replica_peer_records WHERE digest=?")
          .pluck()
          .get(digest)
      ).toBe(Buffer.from(fork).toString("hex").toUpperCase());
    } finally {
      await close();
    }
  }
);

it.each(["退役错放到其他设备", "本机设备文件名非法"] as const)(
  "%s时暂停业务和水位发布，保留离线原件",
  async fault => {
    const { store, driver, sync, add, watermark, objects, inspect, close } =
      await peerRecovery("node");
    try {
      const phone = watermark("phone");
      add("phone", encodeReplicaPeerRecord(phone));
      const retirement = peerRemoval(phone, "desktop", "2");
      if (fault === "退役错放到其他设备") add("phone", retirement);
      else {
        const path = add("desktop", retirement);
        objects.delete(path);
        objects.set(path.slice(0, path.lastIndexOf("/") + 1) + "broken.json", retirement);
      }
      expect((await inspect()).verified).toBe(false);
      await sync.flush();
      const before = [...objects.keys()].filter(name => name.includes("/peers/"));
      const sequence = driver.db.prepare("SELECT sequence FROM replica_peer_counter").pluck().get();
      store.write(db => db.exec("INSERT INTO entries(title)VALUES('offline')"));
      const offline = store.frames();
      await sync.flush();
      expect([...objects.keys()].filter(name => name.includes("/events/"))).toEqual([]);
      expect([...objects.keys()].filter(name => name.includes("/peers/"))).toEqual(before);
      expect(driver.db.prepare("SELECT sequence FROM replica_peer_counter").pluck().get()).toBe(
        sequence
      );
      expect(store.frames()).toEqual(offline);
    } finally {
      await close();
    }
  }
);

for (const backend of ["node", "wasm"] as const) {
  it.each(["同步", "维护"] as const)(
    `${backend} %s先收到服务端移除通知时，仅同一目标的退役原件可授权重配，不补传离线修改`,
    async entry => {
      const { store, driver, sync, add, watermark, objects, cold, close } =
        await peerRecovery(backend);
      try {
        await sync.stop();
        store.write(db => db.exec("INSERT INTO entries(title)VALUES('offline')"));
        const pending = () =>
          driver.db
            .prepare(
              "SELECT id,hex(payload) FROM replica_events JOIN replica_outbox ON event_id=id"
            )
            .all();
        const original = pending();
        expect(original.length).toBeGreaterThan(0);
        const phone = watermark("phone");
        const issuer = encodeReplicaPeerRecord(phone);
        add("phone", issuer);
        store.receivePeer(issuer);
        const retirement = peerRemoval(phone, "desktop", "2");
        const uploads: string[] = [];
        for (const fault of ["缺件", "异库", "异代", "错设备", "摘要错误", "换目标", "恢复"]) {
          const record =
            fault === "异库"
              ? peerRemoval({ ...phone, source: "foreign" }, "desktop", "2")
              : fault === "异代"
                ? peerRemoval({ ...phone, epoch: "other" }, "desktop", "2")
                : fault === "错设备"
                  ? peerRemoval(phone, "tablet", "2")
                  : retirement;
          const path = add("desktop", record);
          let rebound = false;
          const provider = {
            get targetIdentity() {
              return (rebound ? "b" : "a").repeat(64);
            },
            async prepareArchiveActor() {
              throw new Error(replicaDeviceRetired);
            },
            async list(prefix: string) {
              return { names: [...objects.keys()].filter(name => name.startsWith(prefix)).sort() };
            },
            async get(name: string) {
              if (name === path) {
                if (fault === "缺件" || rebound) return;
                if (fault === "摘要错误") return peerRemoval(phone, "desktop", "3");
                if (fault === "换目标") rebound = true;
              }
              return objects.get(name)?.slice();
            },
            async putImmutable(name: string) {
              uploads.push(name);
            },
          };
          const attempt = new AutomaticReplicaSync(store, provider, 1, 600000);
          try {
            const run = async () => {
              if (entry === "同步") return attempt.start();
              await attempt.start({ foreground: false });
              await attempt.maintain(context => context.peers());
            };
            if (fault === "恢复") {
              await expect(run()).rejects.toThrow("REPLICA_DEVICE_RETIRED");
              expect(store.retirement()).toBe(bytesHash(retirement));
              expect((await cold()).devices.find(device => device.current)?.state).toBe("retired");
            } else {
              await expect(run(), fault).rejects.not.toThrow("REPLICA_DEVICE_RETIRED");
              expect(store.retirement(), fault).toBeUndefined();
              expect(attempt.status.error ?? "", fault).not.toContain("REPLICA_DEVICE_RETIRED");
            }
            expect(uploads, fault).toEqual([]);
            expect(pending(), fault).toEqual(original);
          } finally {
            await attempt.stop();
            objects.delete(path);
          }
        }
      } finally {
        await close();
      }
    }
  );

  it(`${backend} 能证明无关的原件在首次接收、已知摘要命中和移走后均不替代或否决本库设备`, async () => {
    const { store, driver, objects, add, watermark, inspect, cold, close } =
      await peerRecovery(backend);
    try {
      const phone = watermark("phone");
      const valid = encodeReplicaPeerRecord(phone);
      const name = add("phone", valid);
      objects.set(name, valid.slice(0, -1));
      expect((await inspect()).verified).toBe(false);
      expect(store.knownPeerRecords([bytesHash(valid)])).toEqual([]);
      objects.set(name, valid);
      expect((await inspect()).verified).toBe(true);
      const malformed = Buffer.from('{"kind":');
      const foreignEpoch = encodeReplicaPeerRecord({ ...phone, epoch: "other" });
      const isolated = [
        malformed,
        foreignEpoch,
        encodeReplicaPeerRecord({ ...phone, source: "other" }),
      ];
      const names = isolated.map(bytes => add("phone", bytes));
      const before = driver.db.prepare("SELECT * FROM replica_peer_counter").all();
      for (const pass of ["new", "known", "removed"]) {
        if (pass === "removed") for (const path of names) objects.delete(path);
        const view = await inspect();
        expect(view.verified, pass).toBe(true);
        expect(view.devices.find(device => device.actor === "phone")?.watermark).toEqual(phone);
        expect((await cold()).verified).toBe(true);
        expect(driver.db.prepare("SELECT * FROM replica_peer_counter").all()).toEqual(before);
        for (const bytes of isolated) {
          expect(
            driver.db
              .prepare(
                "SELECT status,hex(payload) AS payload FROM replica_peer_records WHERE digest=?"
              )
              .get(bytesHash(bytes))
          ).toEqual({
            status: "invalid",
            payload: Buffer.from(bytes).toString("hex").toUpperCase(),
          });
          expect(store.peerRecords().map(bytesHash)).not.toContain(bytesHash(bytes));
        }
      }
      expect(names.filter(path => objects.has(path))).toEqual([]);
      const unknown = add("unknown", malformed);
      expect((await inspect()).verified).toBe(false);
      objects.delete(unknown);
      expect((await inspect()).verified).toBe(true);
      const misplaced = add("desktop", foreignEpoch);
      expect((await inspect()).verified).toBe(false);
      objects.delete(misplaced);
      expect((await inspect()).verified).toBe(true);
    } finally {
      await close();
    }
  });

  it(`${backend} 存量未识别的本机水位只在匹配路径回读后恢复，提交失败不提前更新投影和序号`, async () => {
    const { driver, store, objects, add, watermark, inspect, cold, close } =
      await peerRecovery(backend);
    try {
      const record = watermark("desktop", "17");
      const bytes = encodeReplicaPeerRecord(record);
      const digest = bytesHash(bytes);
      const { db } = driver;
      db.prepare(
        "INSERT INTO replica_peer_records(digest,payload,status,published) VALUES(?,?,'invalid',1)"
      ).run(digest, Buffer.from(bytes));
      const original = () => [
        db.prepare("SELECT * FROM replica_peer_records WHERE digest=?").get(digest),
        db.prepare("SELECT * FROM replica_peer_counter").get(),
      ];
      const before = original();
      expect((await inspect()).verified).toBe(false);
      const wrong = add("phone", bytes);
      expect((await inspect()).verified).toBe(false);
      expect(original()).toEqual(before);
      objects.delete(wrong);
      add("desktop", bytes);
      db.exec(
        "CREATE TEMP TRIGGER fail_counter BEFORE UPDATE ON main.replica_peer_counter BEGIN SELECT RAISE(ABORT,'counter unavailable'); END"
      );
      await expect(inspect()).rejects.toThrow("counter unavailable");
      expect(original()).toEqual(before);
      expect((await cold()).verified).toBe(false);
      db.exec("DROP TRIGGER fail_counter");
      expect((await inspect()).verified).toBe(true);
      expect((await cold()).devices.find(device => device.current)?.watermark).toEqual(record);
      expect(store.knownPeerRecords([digest])).toMatchObject([
        { actor: "desktop", status: "known", published: 1n },
      ]);
      expect(db.prepare("SELECT sequence FROM replica_peer_counter").pluck().get()).toBe(17n);
      expect((await inspect()).verified).toBe(true);
      const next = store.preparePeerWatermark({
        schemaRevision: 1,
        deviceName: "new name",
        now: 25,
      });
      expect(decodeReplicaPeerRecord(next).sequence).toBe("18");
    } finally {
      await close();
    }
  });

  it(`${backend} 存量本机退役缺远端原件时先暂停发布，核对路径后继续停推且保留离线队列`, async () => {
    const { driver, store, objects, add, watermark, inspect, sync, close } =
      await peerRecovery(backend);
    try {
      const phone = watermark("phone");
      add("phone", encodeReplicaPeerRecord(phone));
      const retirement = peerRemoval(phone, "desktop", "2");
      driver.db
        .prepare(
          "INSERT INTO replica_peer_records(digest,payload,status,published) VALUES(?,?,'invalid',1)"
        )
        .run(bytesHash(retirement), Buffer.from(retirement));
      expect((await inspect()).verified).toBe(false);
      const issue = () =>
        store.preparePeerWatermark({ schemaRevision: 1, deviceName: "renamed", now: 12 });
      expect(issue).toThrow("REPLICA_PEER_INVALID");
      expect(() => store.retirePeer("phone")).toThrow("REPLICA_PEER_INVALID");
      store.write(db => db.exec("INSERT INTO entries(title)VALUES('offline')"));
      const pending = () => [
        driver.db.prepare("SELECT * FROM replica_events").all(),
        driver.db.prepare("SELECT * FROM replica_outbox").all(),
      ];
      const before = pending();
      await sync.flush();
      expect([...objects.keys()].filter(name => name.includes("/events/"))).toEqual([]);
      expect(pending()).toEqual(before);
      add("desktop", retirement);
      await expect(inspect()).rejects.toThrow("REPLICA_DEVICE_RETIRED");
      expect(issue).toThrow("REPLICA_DEVICE_RETIRED");
      expect(store.peerView().devices.find(device => device.current)?.state).toBe("retired");
      expect(pending()).toEqual(before);
    } finally {
      await close();
    }
  });

  it.each(["未知字段", "UTF-8 BOM"] as const)(
    `${backend} 含%s的声明移走后仍保留维护限制，不得转发为规范原件`,
    async kind => {
      const { store, objects, add, watermark, inspect, cold, close } = await peerRecovery(backend);
      try {
        const phone = watermark("phone");
        add("phone", encodeReplicaPeerRecord(phone));
        const next = watermark("phone", "2");
        const canonical = encodeReplicaPeerRecord(next);
        const unknown =
          kind === "未知字段"
            ? Buffer.from(canonicalJson({ ...next, future: true }))
            : Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), canonical]);
        const name = add("phone", unknown);
        expect((await inspect()).verified).toBe(false);
        objects.delete(name);
        expect((await inspect()).verified).toBe(false);
        const view = await cold();
        expect(view.verified).toBe(false);
        expect(view.devices.find(device => device.actor === "phone")?.watermark).toEqual(phone);
        expect(store.knownPeerRecords([bytesHash(unknown)])).toMatchObject([{ status: "invalid" }]);
        expect(store.knownPeerRecords([bytesHash(canonical)])).toEqual([]);
        expect([...objects.values()].map(bytesHash)).not.toContain(bytesHash(canonical));
        expect(objects.has(name)).toBe(false);
      } finally {
        await close();
      }
    }
  );

  it(`${backend} 退役只解除该设备自身的旧序水位分叉，第三方需独立退役且重试不重复签发`, async () => {
    const { driver, store, sync, objects, add, watermark, inspect, cold, close } =
      await peerRecovery(backend);
    try {
      const phone = watermark("phone");
      const originals = [
        encodeReplicaPeerRecord(phone),
        encodeReplicaPeerRecord(watermark("phone", "3")),
        encodeReplicaPeerRecord(watermark("tablet")),
        peerRemoval(phone, "tablet", "2"),
      ];
      for (const bytes of originals) add(decodeReplicaPeerRecord(bytes).actor, bytes);
      const state = (actor: string) =>
        store.peerView().devices.find(device => device.actor === actor)?.state;
      expect((await inspect()).verified).toBe(true);
      expect(state("tablet")).toBe("retired");
      const fork = encodeReplicaPeerRecord({ ...phone, updatedAt: 12 });
      if (backend === "node") {
        add("phone", fork);
        expect((await inspect()).verified).toBe(false);
      }
      await sync.retireDevice("phone");
      const forkName = add("phone", fork);
      expect((await inspect()).verified).toBe(false);
      expect(state("phone")).toBe("retired");
      expect(state("tablet")).toBe("unconfirmed");
      expect(await cold()).toEqual(store.peerView());
      const independent = store.retirePeer("tablet");
      expect(decodeReplicaPeerRecord(independent)).toMatchObject({
        actor: "tablet",
        issuer: "desktop",
      });
      expect(store.peerView().verified).toBe(false);
      await sync.retireDevice("tablet");
      const digest = bytesHash(fork);
      driver.db.prepare("UPDATE replica_peer_records SET published=0 WHERE digest=?").run(digest);
      expect((await cold()).verified).toBe(false);
      expect((await inspect()).verified).toBe(true);
      expect(store.knownPeerRecords([digest])).toMatchObject([{ published: 1n }]);
      expect(state("tablet")).toBe("retired");
      expect(store.retirePeer("tablet")).toEqual(independent);
      expect(await cold()).toEqual(store.peerView());
      objects.set(forkName, fork.slice(0, -1));
      expect((await inspect()).verified).toBe(false);
      objects.set(forkName, fork);
      expect((await inspect()).verified).toBe(true);
      for (const bytes of [...originals, fork, independent])
        expect(
          driver.db
            .prepare("SELECT hex(payload) FROM replica_peer_records WHERE digest=?")
            .pluck()
            .get(bytesHash(bytes))
        ).toEqual(Buffer.from(bytes).toString("hex").toUpperCase());
      // 同序混合了移除，独立退役不再能证明整个冲突都只是自身水位。
      add("phone", encodeReplicaPeerRecord(watermark("phone", "2")));
      expect((await inspect()).verified).toBe(false);
      expect((await cold()).verified).toBe(false);
    } finally {
      await close();
    }
  });
}

it("正式自动传输发布设备水位，稳定重开0 PUT，退役来源的离线修改禁止推送并完整留存", async () => {
  const objects = new Map<string, Uint8Array>(),
    puts: string[] = [];
  const transfers: string[] = [];
  let peersOnly = false;
  const provider = {
    async get(name: string) {
      if (peersOnly && !name.includes("/peers/")) throw new Error("业务读取暂不可用");
      if (name.includes("/peers/")) transfers.push("peer");
      return objects.get(name)?.slice();
    },
    async putImmutable(name: string, bytes: Uint8Array) {
      const previous = objects.get(name);
      if (previous && !Buffer.from(previous).equals(Buffer.from(bytes)))
        throw new Error("immutable conflict");
      objects.set(name, bytes.slice());
      if (name.includes("/events/")) transfers.push("event");
      puts.push(name);
    },
    async list(prefix: string) {
      if (peersOnly && !prefix.includes("/peers/")) throw new Error("业务目录暂不可用");
      return { names: [...objects.keys()].filter(name => name.startsWith(prefix)).sort() };
    },
  };
  const directory = resolve(
    process.cwd(),
    "../../output/replica-business/stage5-peers",
    randomUUID()
  );
  mkdirSync(directory, { recursive: true });
  const left = new ReplicaDriver({}, resolve(directory, "desktop.db")),
    right = new ReplicaDriver({}, resolve(directory, "phone.db"));
  for (const driver of [left, right])
    driver.db.exec("CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)");
  const configuration = { source: "peers-transport", epoch: "epoch", actor: "desktop" },
    options = { protocolEpoch: 1 };
  let name = "书房电脑";
  const a = await ReplicaStore.open(
    left,
    configuration,
    {},
    undefined,
    undefined,
    {},
    {
      ...options,
      getDeviceName: () => name,
    }
  );
  const b = await ReplicaStore.open(
    right,
    { ...configuration, actor: "phone" },
    {},
    a.checkpoint(),
    undefined,
    {},
    options
  );
  let syncA = new AutomaticReplicaSync(a, provider, 1, 600000),
    syncB = new AutomaticReplicaSync(b, provider, 1, 600000);
  try {
    await syncA.start();
    await syncB.start();
    // 手机刚加入，桌面端已有确认水位，积压的外机声明不能挡住本地事件。
    transfers.length = 0;
    a.write(db => db.exec("INSERT INTO entries(title)VALUES('from desktop')"));
    await syncA.flush();
    expect(transfers).toContain("peer");
    expect(transfers[0]).toBe("event");
    expect(syncA.status.peers?.devices.map(device => [device.actor, device.state])).toEqual([
      ["desktop", "active"],
      ["phone", "active"],
    ]);
    await syncB.flush();
    await syncA.flush();
    expect(right.db.prepare("SELECT title FROM entries").get()).toEqual({ title: "from desktop" });
    expect(
      syncA.status.peers?.devices.every(device => device.watermark?.applied.desktop === "1")
    ).toBe(true);
    await syncA.stop();
    await syncB.stop();
    puts.length = 0;
    syncA = new AutomaticReplicaSync(a, provider, 1, 600000);
    syncB = new AutomaticReplicaSync(b, provider, 1, 600000);
    await syncA.start();
    await syncB.start();
    expect(puts).toEqual([]);
    const peer = () => syncB.status.peers?.devices.find(device => device.actor === "desktop");
    expect(peer()?.name).toBe("书房电脑");
    const applied = peer()?.watermark?.applied;
    name = "工作电脑";
    await syncA.flush();
    await syncB.flush();
    expect(peer()?.name).toBe("工作电脑");
    expect(peer()?.watermark?.applied).toEqual(applied);
    await syncB.stop();
    b.write(db => db.exec("INSERT INTO entries(title)VALUES('offline phone')"));
    const original = [
      right.db.prepare("SELECT * FROM replica_events").all(),
      right.db.prepare("SELECT * FROM replica_outbox").all(),
    ];
    const originalPackets = right.db
      .prepare("SELECT id,hex(payload) AS payload FROM replica_events ORDER BY id")
      .all();
    // 移除不能等待正文和附件同步，完成时另一端已能读到退役记录。
    peersOnly = true;
    await syncA.retireDevice("phone");
    expect(syncA.status.peers?.devices.find(device => device.actor === "phone")?.state).toBe(
      "retired"
    );
    await syncB.start({ foreground: false });
    await expect(syncB.retireDevice("desktop")).rejects.toThrow("REPLICA_DEVICE_RETIRED");
    await syncB.stop();
    peersOnly = false;
    await syncA.flush();
    const watermark = b
      .peerRecords()
      .map(decodeReplicaPeerRecord)
      .find(record => record.kind === "watermark" && record.actor === "phone");
    if (!watermark) throw new Error("手机水位原件缺失");
    b.receivePeer(encodeReplicaPeerRecord({ ...watermark, updatedAt: watermark.updatedAt + 1 }));
    expect(b.peerView().devices.find(device => device.current)?.state).toBe("retired");
    puts.length = 0;
    syncB = new AutomaticReplicaSync(b, provider, 1, 600000);
    await expect(syncB.start()).rejects.toThrow("REPLICA_DEVICE_RETIRED");
    expect(puts.filter(name => name.includes("/events/"))).toEqual([]);
    expect([
      right.db.prepare("SELECT * FROM replica_events").all(),
      right.db.prepare("SELECT * FROM replica_outbox").all(),
    ]).toEqual(original);
    expect(left.db.prepare("SELECT title FROM entries ORDER BY id").all()).toEqual([
      { title: "from desktop" },
    ]);
    expect(right.db.prepare("SELECT title FROM entries ORDER BY id").all()).toEqual([
      { title: "from desktop" },
      { title: "offline phone" },
    ]);
    writeFileSync(
      resolve(directory, "expected.json"),
      JSON.stringify(
        {
          originalPackets,
          desktop: ["from desktop"],
          phone: ["from desktop", "offline phone"],
          coldPuts: 0,
          retiredActor: "phone",
        },
        null,
        2
      )
    );
    console.info(`[stage5-peers] ${directory}`);
  } finally {
    await syncA.stop();
    await syncB.stop();
    a.close();
    b.close();
  }
});

it("同一逻辑时钟的并发输入只确认了其中一端时，不能按设备名切开这一层", async () => {
  const left = new ReplicaDriver(),
    right = new ReplicaDriver();
  const scope = { source: "archive-clock", epoch: "one", actor: "a" };
  for (const driver of [left, right])
    driver.db.exec("CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)");
  const options = { protocolEpoch: 1 };
  const a = await ReplicaStore.open(left, scope, {}, undefined, undefined, {}, options);
  const b = await ReplicaStore.open(
    right,
    { ...scope, actor: "b" },
    {},
    a.checkpoint(),
    undefined,
    {},
    options
  );
  try {
    a.write(db => db.exec("INSERT INTO entries(title) VALUES('A')"));
    b.write(db => db.exec("INSERT INTO entries(title) VALUES('B')"));
    await a.receive(b.frames()[0]);
    a.reconcile();
    const local = a.preparePeerWatermark({ schemaRevision: 1, now: 1, publishedSequence: "1" });
    a.confirmPeer(bytesHash(local));
    const record = decodeReplicaPeerRecord(local);
    if (record.kind !== "watermark") throw new Error("缺本机已发布水位");
    a.receivePeer(encodeReplicaPeerRecord({ ...record, actor: "b", issuer: "b" }));
    a.receivePeer(
      encodeReplicaPeerRecord({
        ...record,
        actor: "lagging",
        issuer: "lagging",
        applied: { a: "1" },
      })
    );
    expect(await inspectArchiveProgress(a)).toMatchObject({
      common: { a: "1", b: "0" },
      candidate: { a: "0", b: "0" },
      reason: "ordering",
    });
  } finally {
    a.close();
    b.close();
  }
});
