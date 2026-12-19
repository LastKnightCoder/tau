// @vitest-environment node
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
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
  const { ReplicaDriver } = await import("../../main/modules/database-replication/driver");
  const { ReplicaStore } = await import("@tau/database-replication/store");
  const { ReplicaPeers } = await import("@tau/database-replication/peers");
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
    const { bytesHash } = await import("@tau/database-replication/transport");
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
  const { ReplicaDriver } = await import("../../main/modules/database-replication/driver");
  const { ReplicaStore } = await import("@tau/database-replication/store");
  const { ReplicaPeers } = await import("@tau/database-replication/peers");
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
    const { bytesHash } = await import("@tau/database-replication/transport");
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

it("正式自动传输发布设备水位，稳定重开0 PUT，退役来源的离线修改禁止推送并完整留存", async () => {
  const { ReplicaDriver } = await import("../../main/modules/database-replication/driver");
  const { ReplicaStore } = await import("@tau/database-replication/store");
  const { AutomaticReplicaSync } = await import("@tau/database-replication/transport");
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
    expect(b.peerView().devices.find(device => device.current)?.state).toBe("unconfirmed");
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
