// @vitest-environment node
import {
  buildReplicaArchive,
  openReplicaArchive,
} from "@tau/database-replication/archive-baseline";
import { resumeReplicaArchive } from "@tau/database-replication/archive-resume";
import {
  readReplicaArchiveState,
  type ReplicaArchiveTask,
  type ReplicaArchiveCommand,
} from "@tau/database-replication/archive-coordinator";
import { receiveReplicaCheckpointRow } from "@tau/database-replication/large-field-transport";
import { standaloneImage } from "@tau/database-replication/physical";
import { importReplicaRollup } from "@tau/database-replication/rollup-import";
import { encodeReplicaSchemaHistory } from "@tau/database-replication/schema-history";
import { replicaRollupBarrier } from "@tau/database-replication/rollup-installation";
import {
  cachedReplicaJoinRead,
  listReplicaRollupManifests,
  readReplicaJoinSource,
} from "@tau/database-replication/rollup-join";
import {
  buildVerifiedReplicaRollup,
  ReplicaRollupMaintenance,
} from "@tau/database-replication/rollup-maintenance";
import { receiveReplicaRollup } from "@tau/database-replication/rollup-receive";
import { prepareReplicaRollupSource } from "@tau/database-replication/rollup-state";
import {
  publishReplicaRollup,
  replicaRollupObjectRoot,
} from "@tau/database-replication/rollup-transfer";
import { ReplicaStore, type ReplicaStoreOptions } from "@tau/database-replication/store";
import {
  initializeMainReplicaProfileHistory,
  recoverMainReplicaProfilePath,
} from "@tau/database-replication/main/profile-material";
import {
  AutomaticReplicaSync,
  ReplicaProviderSessionChanged,
  bytesHash,
  schemaHistoryObjectName,
} from "@tau/database-replication/transport";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import {
  canonicalJson,
  decodeReplicaPeerRecord,
  wrapReplicaPublicationFrame,
} from "@tau/db-schema/replication";
import replicaMetadataSql from "@tau/db-schema/schema/main/54_replication.sql?raw";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { upgradeWorkers } from "./activation-worker-fixture";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { desktopReplicaJoinPages } from "../../main/modules/database-replication/join-pages";
import { openDesktopReplicaRollupSnapshot } from "../../main/modules/database-replication/rollup-snapshot";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");

function objects() {
  const values = new Map<string, Uint8Array>();
  const puts: string[] = [];
  return {
    values,
    puts,
    async get(name: string) {
      return values.get(name)?.slice();
    },
    async putImmutable(name: string, bytes: Uint8Array) {
      const saved = values.get(name);
      if (saved && bytesHash(saved) !== bytesHash(bytes)) throw new Error("immutable conflict");
      values.set(name, bytes.slice());
      puts.push(name);
    },
    async list(prefix: string, after?: string) {
      const available = [...values.keys()]
        .filter(name => name.startsWith(prefix) && (!after || name > after))
        .sort();
      const names = available.slice(0, 128);
      return { names, next: available.length > names.length ? names.at(-1) : undefined };
    },
  };
}

async function archivedHistory(
  platform: "node" | "wasm",
  onTestFinished: (cleanup: () => void) => void
) {
  const runtime = platform === "wasm" ? await WasmReplicaRuntime.create() : undefined;
  const schema = "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL)";
  const policies = { entries: {} };
  const options = { protocolEpoch: 1, compatibleReadEpochs: [] };
  const identity = { source: "archive-" + platform, epoch: "first", actor: "writer" };
  const incoming = { ...identity, actor: "joined" };
  const createDriver = () => {
    const driver = runtime ? runtime.open() : new ReplicaDriver();
    driver.db.exec(schema);
    onTestFinished(() => {
      if (driver.db.open) driver.close();
    });
    return driver;
  };
  const source = createDriver();
  source.db.exec("INSERT INTO entries(title) VALUES('initial')");
  const writer = await ReplicaStore.open(
    source,
    identity,
    policies,
    undefined,
    undefined,
    {},
    options
  );
  const original = writer.checkpoint();
  const slow = await ReplicaStore.open(
    createDriver(),
    { ...identity, actor: "slow" },
    policies,
    original,
    undefined,
    {},
    options
  );
  onTestFinished(() => {
    writer.close();
    slow.close();
  });
  const send = async (to: ReplicaStore, frames: readonly Uint8Array[]) => {
    for (const frame of frames) expect(await to.receive(frame)).toBe("known");
    to.reconcile();
  };
  const progress = (store: ReplicaStore) => {
    const bytes = store.preparePeerWatermark({
      now: 1,
      schemaRevision: 1,
      publishedSequence: store.localSequence(),
    });
    store.confirmPeer(bytesHash(bytes));
    return bytes;
  };
  writer.write(db => db.exec("UPDATE entries SET title='one' WHERE id=1"));
  writer.write(db => db.exec("INSERT INTO entries(title) VALUES('two')"));
  writer.write(db => db.exec("UPDATE entries SET title='three' WHERE id=1"));
  writer.registerPublication({ id: "paired", events: ["writer#2", "writer#3"] });
  await send(slow, writer.frames());
  writer.write(db => db.exec("UPDATE entries SET title='four' WHERE id=1"));
  writer.write(db => db.exec("UPDATE entries SET title='five' WHERE id=2"));
  progress(writer);
  expect(writer.receivePeer(progress(slow))).toBe("known");
  const task: ReplicaArchiveTask = {
    source: identity.source,
    epoch: identity.epoch,
    protocolEpoch: 1,
    schemaRevision: 1,
    profile: writer.profile.hash,
    checkpoint: original.id,
    parent: original.id,
    target: "a".repeat(64),
    owner: identity.actor,
    round: randomUUID(),
    revision: 1,
    members: ["slow", "writer"],
    covered: {},
    candidate: { writer: "3", slow: "0" },
  };
  const cloud = objects();
  const reads: string[] = [];
  const provider = {
    ...cloud,
    async get(name: string) {
      reads.push(name);
      return cloud.get(name);
    },
  };
  const queue = () =>
    source.db.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").pluck().all();
  const originalFrames = writer.frames();
  const originals = originalFrames.map(bytesHash);
  const pending = queue();
  const root = await buildReplicaArchive({
    store: writer,
    task,
    provider,
    schemaRevision: 1,
    policies,
    options,
    check: () => undefined,
  });
  if (!root) throw new Error("已确认的 3 条输入未能封存");
  expect(writer.frames().map(bytesHash)).toEqual(originals);
  expect(queue()).toEqual(pending);
  expect(writer.checkpoint()).toEqual(original);
  return {
    runtime,
    identity,
    incoming,
    options,
    policies,
    source,
    createDriver,
    slow,
    writer,
    send,
    progress,
    task,
    root,
    provider,
    cloud,
    reads,
    originalFrames,
  };
}

for (const platform of ["node", "wasm"] as const)
  it(`${platform}从独立归档加入只恢复共同进度之后的原包，重开接续后与原端双向收敛`, async ({
    onTestFinished,
  }) => {
    const {
      identity,
      incoming,
      options,
      policies,
      source,
      createDriver,
      slow,
      writer,
      send,
      progress,
      task,
      root,
      provider,
      cloud,
      reads,
      originalFrames,
    } = await archivedHistory(platform, onTestFinished);
    let receiver: ReplicaStore | undefined;
    onTestFinished(() => receiver?.close());
    const restore = async (driver: typeof source, key: string, expected = task) => {
      const rollup = await openReplicaArchive(provider, expected, key);
      return importReplicaRollup({
        driver,
        configuration: incoming,
        policies,
        options,
        schemaRevision: 1,
        rollup,
      });
    };
    reads.length = 0;
    const target = createDriver();
    receiver = await restore(target, root);
    const part = reads.find(name => name.includes("/pages/"));
    expect(reads.every(name => name.includes("/archive-v1/"))).toBe(true);
    if (!part) throw new Error("未从远端读取任何归档材料");
    const tail = (store: ReplicaStore) =>
      store.driver.db.prepare("SELECT id FROM replica_events ORDER BY id").pluck().all();
    const equivalent = (store: ReplicaStore) => {
      store.assertOriginalReplay();
      writer.assertOriginalReplay();
      expect(canonicalJson(store.logicalRows())).toEqual(canonicalJson(writer.logicalRows()));
      expect(
        store.driver.db.prepare("SELECT title FROM entries ORDER BY title").pluck().all()
      ).toEqual(source.db.prepare("SELECT title FROM entries ORDER BY title").pluck().all());
      expect(store.driver.db.pragma("foreign_key_check")).toEqual([]);
    };
    expect(tail(receiver)).toEqual(["writer#4", "writer#5"]);
    expect(receiver.peerPosition()).toMatchObject({
      settled: true,
      localSequence: "0",
      applied: { writer: "5" },
    });
    expect(receiver.driver.db.prepare("SELECT * FROM replica_outbox").all()).toEqual([]);
    equivalent(receiver);
    expect(receiver.replayDiagnostics.events).toBe(2);
    // 旧设备仍可列出归档前的原件；已知编码必须幂等，旧事件改组则不能借原身份重入。
    const prior = writer.frames().slice(0, 3);
    await send(receiver, prior);
    const changed = wrapReplicaPublicationFrame(
      prior[0],
      canonicalJson({ id: "late-group", events: ["writer#1"] })
    );
    await expect(receiver.receive(changed)).rejects.toThrow("REPLICA_ARCHIVE_INVALID");
    expect(tail(receiver)).toEqual(["writer#4", "writer#5"]);
    const failed = createDriver();
    const expired = await openReplicaArchive(provider, task, root, async () => {
      if (failed.db.inTransaction) throw new Error("expired archive head");
    });
    await expect(
      importReplicaRollup({
        driver: failed,
        configuration: incoming,
        policies,
        options,
        schemaRevision: 1,
        rollup: expired,
      })
    ).rejects.toThrow("expired archive head");
    expect(failed.db.prepare("SELECT * FROM entries").all()).toEqual([]);
    await expect(restore(failed, "0".repeat(64))).rejects.toThrow();
    await expect(restore(failed, root, { ...task, target: "b".repeat(64) })).rejects.toThrow();
    await expect(
      restore(failed, root, { ...task, candidate: { writer: "4", slow: "0" } })
    ).rejects.toThrow();
    cloud.values.delete(part);
    await expect(restore(failed, root)).rejects.toThrow();
    expect(failed.db.prepare("SELECT * FROM entries").all()).toEqual([]);
    expect(failed.db.inTransaction).toBe(false);
    // 原件不再可读，接收端必须仅靠已经安装的本机资料重开和续写。
    cloud.values.clear();
    receiver.close({ keepDatabase: true });
    receiver = await ReplicaStore.open(
      target,
      incoming,
      policies,
      undefined,
      undefined,
      {},
      { ...options, initialization: "resume" }
    );
    writer.write(db => db.exec("UPDATE entries SET title='six' WHERE id=1"));
    writer.write(db => db.exec("DELETE FROM entries WHERE id=2"));
    const next = writer.frames().slice(5);
    await send(receiver, [...next].reverse());
    await send(receiver, next);
    equivalent(receiver);
    expect(receiver.replayDiagnostics.events).toBe(4);
    expect(receiver.peerPosition()).toMatchObject({ settled: true, applied: { writer: "7" } });
    receiver.write(db => db.exec("UPDATE entries SET title='from newcomer' WHERE id=1"));
    expect(receiver.localSequence()).toBe("1");
    await send(writer, receiver.frames());
    equivalent(receiver);
    expect(source.db.prepare("SELECT title FROM entries").pluck().all()).toEqual(["from newcomer"]);

    // 前代所有远端对象已消失，仅凭加入端自身的新起点和尾部推进下一轮。
    await send(slow, originalFrames.slice(3));
    progress(receiver);
    expect(receiver.receivePeer(progress(slow))).toBe("known");
    expect(receiver.receivePeer(progress(writer))).toBe("known");
    const nextTask: ReplicaArchiveTask = {
      ...task,
      owner: incoming.actor,
      parent: root,
      revision: 2,
      round: randomUUID(),
      members: ["joined", "slow", "writer"],
      covered: task.candidate,
      candidate: { writer: "5", slow: "0", joined: "0" },
    };
    const successor = await buildReplicaArchive({
      store: receiver,
      provider,
      task: nextTask,
      schemaRevision: 1,
      policies,
      options,
      check: () => undefined,
    });
    if (!successor) throw new Error("已安装的归档无法继续推进到 5");
    reads.length = 0;
    const latest = await importReplicaRollup({
      driver: createDriver(),
      configuration: { ...identity, actor: "latest" },
      policies,
      options,
      schemaRevision: 1,
      rollup: await openReplicaArchive(provider, nextTask, successor),
    });
    try {
      expect(reads.some(name => name.includes(root))).toBe(false);
      await send(latest, originalFrames);
      expect(tail(latest)).toEqual(["joined#1", "writer#6", "writer#7"]);
      equivalent(latest);
      expect(latest.replayDiagnostics.events).toBe(3);
    } finally {
      latest.close();
    }
  });

function committedArchive(task: ReplicaArchiveTask, root: string) {
  return readReplicaArchiveState(
    {
      ...task,
      parent: root,
      covered: task.candidate,
      since: 1,
      committed: { task, root },
    },
    task
  );
}

it("旧发件游标不能跳过基线切换后重开写下的第一条原件", async ({ onTestFinished }) => {
  const { slow, task, root, provider, policies, options } = await archivedHistory(
    "node",
    onTestFinished
  );
  // 全部事件清空后 SQLite 会复用 rowid，旧游标曾让已确认的后写丢在本机。
  const old = await slow.framesPage();
  expect(old.hasMore).toBe(false);
  expect(
    await resumeReplicaArchive({
      store: slow,
      state: committedArchive(task, root),
      provider,
      check: () => undefined,
    })
  ).toBe(true);
  const driver = new ReplicaDriver({}, standaloneImage(slow.driver.db.serialize()));
  onTestFinished(() => {
    if (driver.db.open) driver.close();
  });
  const reopened = await ReplicaStore.open(
    driver,
    slow.configuration,
    policies,
    undefined,
    undefined,
    {},
    { ...options, initialization: "resume" }
  );
  onTestFinished(() => reopened.close());
  reopened.write(db => db.exec("INSERT INTO entries(title) VALUES('after')"));
  const page = await reopened.framesPage(old.cursor);
  expect(page.frames).toHaveLength(1);
  expect(page.frames.map(bytesHash)).toEqual(reopened.frames().map(bytesHash));
  expect((await reopened.framesPage(page.cursor)).frames).toEqual([]);
});

it("无边界摘要的早期正式根从远端补验，缺页保留旧库，同进度换根不能改写既有起点", async ({
  onTestFinished,
}) => {
  const { writer, task, root, cloud, provider, reads, originalFrames } = await archivedHistory(
    "node",
    onTestFinished
  );
  const name = [...cloud.values.keys()].find(name => name.endsWith("/" + root + ".bin"));
  if (!name) throw new Error("缺少正式根");
  const bytes = await cloud.get(name);
  if (!bytes) throw new Error("正式根不可读");
  const material = JSON.parse(Buffer.from(bytes).toString("utf8"));
  delete material.basis;
  const legacy = Buffer.from(canonicalJson(material));
  const key = bytesHash(legacy);
  await cloud.putImmutable(name.replace(root, key), legacy);
  const resume = (current: string, get = provider.get) =>
    resumeReplicaArchive({
      store: writer,
      state: committedArchive(task, current),
      provider: { get },
      check: () => undefined,
    });
  const rows = canonicalJson(writer.logicalRows());
  const queue = () =>
    writer.driver.db.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").pluck().all();
  const before = queue();
  await expect(
    resume(key, async name => (name.includes("/pages/") ? undefined : provider.get(name)))
  ).rejects.toThrow();
  expect(writer.archiveStart()).toBeUndefined();
  expect(writer.frames().map(bytesHash)).toEqual(originalFrames.map(bytesHash));
  expect(queue()).toEqual(before);
  reads.length = 0;
  expect(await resume(key)).toBe(true);
  expect(reads.some(name => name.includes("/pages/"))).toBe(true);
  const committed = writer.archiveStart();
  expect(committed).toMatchObject({ root: key, covered: task.candidate });
  await expect(resume(root)).rejects.toThrow("REPLICA_ARCHIVE_INVALID");
  expect(writer.archiveStart()).toEqual(committed);
  writer.assertOriginalReplay();
  expect(writer.replayDiagnostics.events).toBe(2);
  expect(canonicalJson(writer.logicalRows())).toBe(rows);
  expect(queue()).toEqual(["writer#4", "writer#5"]);
});

for (const platform of ["node", "wasm"] as const)
  it(`${platform}原设备推进共同基线时原子保留离线队列，重开后只重放尾部并与完整历史收敛`, async ({
    onTestFinished,
  }) => {
    const {
      runtime,
      options,
      policies,
      writer,
      slow,
      send,
      progress,
      task,
      root,
      provider,
      originalFrames,
    } = await archivedHistory(platform, onTestFinished);
    const state = committedArchive(task, root);
    const resume = (store: ReplicaStore, current = state, check = () => undefined) =>
      resumeReplicaArchive({ store, state: current, provider, check });
    const ids = (store: ReplicaStore, table: string, key = "event_id") =>
      store.driver.db.prepare(`SELECT ${key} FROM ${table} ORDER BY ${key}`).pluck().all();
    const observation = (store: ReplicaStore) => ({
      rows: canonicalJson(store.logicalRows()),
      checkpoint: store.driver.db.prepare("SELECT checkpoint FROM replica_state").pluck().get(),
      progress: store.peerPosition(),
      events: ids(store, "replica_events", "id"),
      inbox: ids(store, "replica_inbox"),
      queue: ids(store, "replica_outbox"),
      decisions: ids(store, "replica_applications"),
      publications: ids(store, "replica_publications", "id"),
      groups: ids(store, "replica_publication_members"),
      frames: store.frames().map(bytesHash),
    });
    expect(slow.receivePeer(progress(writer))).toBe("known");
    slow.write(db => db.exec("INSERT INTO entries(title) VALUES('offline')"));
    const before = observation(slow);
    expect(before.queue).toEqual(["slow#1"]);
    expect(before.groups).toEqual(["writer#2", "writer#3"]);
    const retired = readReplicaArchiveState({ ...state, members: ["writer"], revision: 2 }, task);
    expect(await resume(slow, retired)).toBe(false);
    expect(observation(slow)).toEqual(before);
    const db = slow.driver.db;
    await expect(
      resumeReplicaArchive({
        store: slow,
        state,
        provider: { get: async () => new Uint8Array([1]) },
        check: () => undefined,
      })
    ).rejects.toThrow("REPLICA_ARCHIVE_INVALID");
    expect(observation(slow)).toEqual(before);
    db.exec(`CREATE TEMP TRIGGER stop_resume BEFORE DELETE ON replica_events
      WHEN OLD.id='writer#3' BEGIN SELECT RAISE(ABORT,'interrupted resume'); END`);
    await expect(resume(slow)).rejects.toThrow("interrupted resume");
    db.exec("DROP TRIGGER stop_resume");
    expect(db.inTransaction).toBe(false);
    expect(slow.archiveStart()).toBeUndefined();
    expect(observation(slow)).toEqual(before);
    await expect(
      resume(slow, state, () => {
        if (db.inTransaction) throw new Error("target changed");
        return undefined;
      })
    ).rejects.toThrow("target changed");
    expect(db.inTransaction).toBe(false);
    expect(slow.archiveStart()).toBeUndefined();
    expect(observation(slow)).toEqual(before);
    slow.assertOriginalReplay();
    expect(await resume(slow)).toBe(true);
    const expected = ["slow#1"];
    const installed = observation(slow);
    expect(installed).toMatchObject({
      rows: before.rows,
      events: expected,
      queue: before.queue,
      decisions: expected,
      publications: [],
      groups: [],
    });
    expect(installed.inbox).toEqual(before.inbox.filter(id => expected.includes(String(id))));
    expect(installed.frames).toEqual(
      before.frames.filter(hash => !originalFrames.slice(0, 3).map(bytesHash).includes(hash))
    );
    expect(slow.archiveStart()).toMatchObject({ root, covered: task.candidate });
    slow.assertOriginalReplay();
    expect(slow.replayDiagnostics.events).toBe(1);
    const image = standaloneImage(db.serialize());
    const driver = runtime ? runtime.open(image) : new ReplicaDriver({}, image);
    onTestFinished(() => {
      if (driver.db.open) driver.close();
    });
    const current = await ReplicaStore.open(
      driver,
      slow.configuration,
      policies,
      undefined,
      undefined,
      {},
      { ...options, initialization: "resume" }
    );
    onTestFinished(() => current.close());
    expect(current.archiveStart()).toMatchObject({ root, covered: task.candidate });
    expect(await resume(current)).toBe(false);
    expect(observation(current)).toEqual(installed);
    // 发布者页内还有 4、5，未在本机接纳之前不能将它们标成已知。
    const unseen = originalFrames.slice(3);
    expect(current.knownEncodings(unseen.map(bytesHash))).toEqual([]);
    await send(current, unseen);
    current.assertOriginalReplay();
    expect(current.replayDiagnostics.events).toBe(3);
    // 双方尚未互见时，一端修改而另一端删除同一生命期。以未切换的完整历史为参照。
    current.write(db => db.exec("UPDATE entries SET title='late update' WHERE title='five'"));
    expect(current.localSequence()).toBe("2");
    writer.write(db => db.exec("UPDATE entries SET title='six' WHERE id=1"));
    writer.write(db => db.exec("DELETE FROM entries WHERE id=2"));
    const future = writer.frames().slice(5);
    await send(writer, current.frames());
    await send(current, [...future].reverse());
    await send(current, originalFrames);
    writer.assertOriginalReplay();
    current.assertOriginalReplay();
    expect(current.replayDiagnostics.events).toBe(6);
    expect(canonicalJson(current.logicalRows())).toEqual(canonicalJson(writer.logicalRows()));
    expect(driver.db.prepare("SELECT title FROM entries ORDER BY title").pluck().all()).toEqual([
      "offline",
      "six",
    ]);
    expect(current.peerPosition().applied).toEqual({ writer: "7", slow: "2" });
    expect(ids(current, "replica_outbox")).toEqual(["slow#1", "slow#2"]);
    const beforeWriter = observation(writer);
    expect(await resume(writer)).toBe(true);
    const afterWriter = observation(writer);
    expect(afterWriter.queue).toEqual(["writer#4", "writer#5", "writer#6", "writer#7"]);
    expect(afterWriter.rows).toBe(beforeWriter.rows);
    expect(afterWriter.events).toEqual(ids(current, "replica_events", "id"));
    writer.write(db => db.exec("UPDATE entries SET title='eight' WHERE id=1"));
    expect(writer.localSequence()).toBe("8");
    expect(driver.db.pragma("foreign_key_check")).toEqual([]);
  });

for (const platform of ["node", "wasm"] as const)
  it(`${platform}既有设备补齐滚动原包时保全离线队列，COMMIT失败不发布接纳回执，全部活跃设备确认同一材料才过屏障`, async () => {
    const runtime = platform === "wasm" ? await WasmReplicaRuntime.create() : undefined;
    const source = runtime ? runtime.open() : new ReplicaDriver(),
      target = runtime ? runtime.open() : new ReplicaDriver();
    const sql =
      "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT);CREATE TABLE failure_parent(id INTEGER PRIMARY KEY);CREATE TABLE failure_child(id INTEGER REFERENCES failure_parent(id) DEFERRABLE INITIALLY DEFERRED)";
    source.db.exec(sql);
    target.db.exec(sql);
    const configuration = {
        source: `rollup-existing-${platform}`,
        epoch: "epoch",
        actor: "desktop",
      },
      policies = {
        entries: {},
        failure_parent: { scope: "local" as const },
        failure_child: { scope: "local" as const },
      },
      options = { protocolEpoch: 1, compatibleReadEpochs: [] };
    const a = await ReplicaStore.open(
      source,
      configuration,
      policies,
      undefined,
      undefined,
      {},
      options
    );
    let b = await ReplicaStore.open(
      target,
      { ...configuration, actor: "phone" },
      policies,
      a.checkpoint(),
      undefined,
      {},
      options
    );
    const provider = objects(),
      syncA = new AutomaticReplicaSync(a, provider, 1, 600000);
    let syncB: AutomaticReplicaSync | undefined;
    const originals = (driver: typeof source) => ({
      events: driver.db
        .prepare("SELECT id,hex(payload) AS payload FROM replica_events ORDER BY id")
        .all() as { id: string; payload: string }[],
      outbox: driver.db.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").all(),
      checkpoint: driver.db.prepare("SELECT hex(checkpoint) AS payload FROM replica_state").get(),
    });
    try {
      a.write(db => db.exec("INSERT INTO entries(title)VALUES('已发布原件')"));
      b.write(db => db.exec("INSERT INTO entries(title)VALUES('手机离线原件')"));
      const offline = originals(target);
      await syncA.start();
      await syncA.stop();
      const rollup = await publishReplicaRollup(provider, await prepareReplicaRollupSource(a, 1)),
        witness = { id: rollup.id, manifest: canonicalJson(rollup.manifest) };
      expect(() => b.adoptRollup({ witness, schemaRevision: 1 })).toThrow("REPLICA_ROLLUP_WAITING");
      expect(b.rollupReceipt()).toBeUndefined();
      const part = rollup.manifest.parts.find(part => part.kind === "frames");
      if (!part) throw new Error("滚动材料缺少原事件");
      const partName = `${replicaRollupObjectRoot(rollup.manifest)}parts/${part.hash}.bin`,
        partBytes = provider.values.get(partName);
      if (!partBytes) throw new Error("原事件页不可读取");
      provider.values.delete(partName);
      await expect(receiveReplicaRollup(b, rollup, 1)).rejects.toThrow("REPLICA_ROLLUP_INVALID");
      expect(b.rollupReceipt()).toBeUndefined();
      expect(originals(target)).toEqual(offline);
      provider.values.set(partName, partBytes);
      target.db.exec(
        "CREATE TRIGGER fail_rollup AFTER INSERT ON replica_rollup_state BEGIN INSERT INTO failure_child VALUES(404); END"
      );
      await expect(receiveReplicaRollup(b, rollup, 1)).rejects.toThrow(/FOREIGN KEY|constraint/i);
      expect(b.rollupReceipt()).toBeUndefined();
      expect(originals(target).outbox).toEqual(offline.outbox);
      expect(originals(target).checkpoint).toEqual(offline.checkpoint);
      expect(target.db.prepare("SELECT title FROM entries ORDER BY title").all()).toEqual([
        { title: "已发布原件" },
        { title: "手机离线原件" },
      ]);
      const unconfirmed = decodeReplicaPeerRecord(
        b.preparePeerWatermark({ schemaRevision: 1, now: 42 })
      );
      expect(unconfirmed.kind === "watermark" && unconfirmed.rollup).toBeUndefined();
      target.db.exec("DROP TRIGGER fail_rollup");
      syncB = new AutomaticReplicaSync(b, provider, 1, 600000);
      await syncB.start();
      await syncB.stop();
      expect(b.rollupReceipt()).toEqual(witness);
      expect(originals(target).events).toEqual(
        [...originals(source).events, ...offline.events].sort((x, y) => x.id.localeCompare(y.id))
      );
      expect(originals(target).outbox).toEqual(offline.outbox);
      const position = decodeReplicaPeerRecord(
        b.preparePeerWatermark({ schemaRevision: 1, now: 43 })
      );
      expect(position.kind === "watermark" && position.rollup).toBe(witness.id);
      expect(position.kind === "watermark" && position.settled).toBe(false);
      b.close({ keepDatabase: true });
      b = await ReplicaStore.open(
        target,
        { ...configuration, actor: "phone" },
        policies,
        undefined,
        undefined,
        {},
        { ...options, initialization: "resume" }
      );
      expect(b.rollupReceipt()).toEqual(witness);
      expect(originals(target).outbox).toEqual(offline.outbox);
      await receiveReplicaRollup(a, rollup, 1);
      expect(replicaRollupBarrier(witness, rollup.manifest, b.peerView())).toBe(false);
      syncB = new AutomaticReplicaSync(b, provider, 1, 600000);
      await syncB.start();
      await syncB.stop();
      await syncA.start();
      await syncA.stop();
      await syncB.start();
      await syncB.stop();
      const view = a.peerView();
      expect(replicaRollupBarrier(witness, rollup.manifest, view)).toBe(true);
      for (const changed of [
        { ...view, verified: false },
        {
          ...view,
          devices: view.devices.map(device =>
            device.current
              ? device
              : {
                  ...device,
                  watermark: device.watermark
                    ? { ...device.watermark, rollup: undefined }
                    : undefined,
                }
          ),
        },
        {
          ...view,
          devices: view.devices.map(device =>
            device.current
              ? device
              : {
                  ...device,
                  watermark: device.watermark ? { ...device.watermark, settled: false } : undefined,
                }
          ),
        },
      ])
        expect(replicaRollupBarrier(witness, rollup.manifest, changed)).toBe(false);
      const stale = { ...rollup.manifest, covered: { ...rollup.manifest.covered, desktop: "0" } },
        staleBytes = canonicalJson(stale);
      expect(() =>
        b.adoptRollup({
          witness: { id: bytesHash(new TextEncoder().encode(staleBytes)), manifest: staleBytes },
          schemaRevision: 1,
        })
      ).toThrow("REPLICA_ROLLUP_WAITING");
      expect(b.rollupReceipt()).toEqual(witness);
      const root = resolve(
        process.cwd(),
        process.env.TAU_REPLICA_EVAL_ARTIFACTS ?? "../../output/replica-business",
        "rollup-receive",
        randomUUID()
      );
      mkdirSync(root, { recursive: true });
      writeFileSync(resolve(root, `${platform}-source.sqlite`), source.db.serialize());
      writeFileSync(resolve(root, `${platform}-phone.sqlite`), target.db.serialize());
      writeFileSync(resolve(root, "manifest.json"), witness.manifest);
      console.info(`[rollup-receive] ${root}`);
    } finally {
      await syncA.stop();
      await syncB?.stop();
      a.close();
      b.close();
    }
  });

it.each(["正常索引", "部分索引损坏且远端缺页", "读索引失败", "写索引失败"] as const)(
  "云端仅剩归档时，桌面和手机在%s下按已核验的材料确认快照",
  async fault => {
    const options = { protocolEpoch: 1, compatibleReadEpochs: [] };
    const policies = { entries: {} };
    const config = { source: "partial-rollup", epoch: "epoch", actor: "publisher" };
    const sql = "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)";
    const source = new ReplicaDriver();
    source.db.exec(sql);
    const store = await ReplicaStore.open(
      source,
      config,
      policies,
      undefined,
      undefined,
      {},
      options
    );
    const provider = objects();
    const sender = new AutomaticReplicaSync(store, provider, 1, 600000);
    try {
      const base = store.checkpoint();
      for (const title of ["one", "two", "three"])
        store.write(db => db.prepare("INSERT INTO entries(title) VALUES(?)").run(title));
      await sender.start();
      await sender.stop();
      // 强制分三页，避免为了制造缺页引入大数据量。
      const snapshot = await prepareReplicaRollupSource(store, 1);
      const frames: Uint8Array[] = [];
      const write = provider.putImmutable;
      if (fault === "写索引失败")
        provider.putImmutable = async (name, bytes) => {
          if (name.includes("/frame-index/")) throw new Error("index unavailable");
          await write(name, bytes);
        };
      const rollup = await publishReplicaRollup(
        provider,
        {
          ...snapshot,
          async *pages(kind) {
            for await (const page of snapshot.pages(kind)) {
              if (kind !== "frames") yield page;
              else
                for (const frame of page) {
                  frames.push(frame);
                  yield [frame];
                }
            }
          },
        },
        async candidate => {
          await buildVerifiedReplicaRollup(store, provider, 1, policies, options, candidate);
        }
      );
      const prefix = replicaRollupObjectRoot(rollup.manifest) + "parts/";
      const pages = rollup.manifest.parts.filter(part => part.kind === "frames");
      expect(pages).toHaveLength(3);
      const first = prefix + pages[0].hash + ".bin";
      const index = provider.values.get(
        replicaRollupObjectRoot(rollup.manifest) + "frame-index/" + rollup.id + ".bin"
      );
      if (fault === "部分索引损坏且远端缺页") {
        // 第二页才发现索引损坏，第一页虽能本地复用，也须补查云端原件才能给出完整回执。
        if (!index) throw new Error("未生成索引");
        index[32] ^= 1;
        provider.values.delete(first);
      }
      if (fault === "写索引失败") expect(index).toBeUndefined();
      for (const name of provider.values.keys())
        if (name.includes("/events/")) provider.values.delete(name);
      const wasm = await WasmReplicaRuntime.create();
      for (const actor of ["desktop", "phone"]) {
        const driver = actor === "desktop" ? new ReplicaDriver() : wasm.open();
        driver.db.exec(sql);
        const reader = await ReplicaStore.open(
          driver,
          { ...config, actor },
          policies,
          base,
          undefined,
          {},
          options
        );
        const reads: string[] = [];
        const sync = new AutomaticReplicaSync(
          reader,
          {
            ...provider,
            targetIdentity: "rollup-partial",
            async get(name) {
              if (fault === "读索引失败" && name.includes("/frame-index/"))
                throw new Error("index unavailable");
              if (name.startsWith(prefix)) reads.push(name);
              return provider.get(name);
            },
          },
          1,
          600000
        );
        try {
          for (const index of [0, 2]) expect(await reader.receive(frames[index])).toBe("known");
          const coverage = () =>
            sync.diagnostics.snapshot().recent.find(item => item.step === "rollup-coverage");
          if (fault === "部分索引损坏且远端缺页") {
            await expect(sync.start()).rejects.toThrow("REPLICA_ROLLUP_INVALID");
            expect(coverage()).toMatchObject({ reason: "frame-index-invalid", reusedBytes: 0 });
            expect(reads).toContain(first);
            expect(
              reader.rollupReceipt({ requireFrameIndex: true, coverageTarget: "rollup-partial" })
            ).toBeUndefined();
            expect(reader.rollupReceipt()).toBeUndefined();
            continue;
          }
          await sync.start();
          if (fault === "正常索引") {
            expect(coverage()).toMatchObject({
              reusedBytes: pages[0].bytes + pages[2].bytes,
              missing: 1,
            });
            expect(reads).toEqual([prefix + pages[1].hash + ".bin"]);
            expect(reader.rollupReceipt()).toBeUndefined();
          } else {
            expect(reader.rollupReceipt()?.id).toBe(rollup.id);
            expect(coverage()).toMatchObject({
              reason: fault === "读索引失败" ? "frame-index-unavailable" : "frame-index-missing",
              reusedBytes: 0,
            });
            expect(reads).toContain(first);
          }
          expect(reader.logicalRows()).toEqual(store.logicalRows());
          expect(
            reader.rollupReceipt({ requireFrameIndex: true, coverageTarget: "rollup-partial" })?.id
          ).toBe(rollup.id);
        } finally {
          await sync.stop();
          reader.close();
        }
      }
    } finally {
      await sender.stop();
      store.close();
    }
  }
);

it("索引发布遇到取消、目标切换或服务端退避时不得继续封口", async () => {
  const driver = new ReplicaDriver();
  driver.db.exec("CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)");
  const config = { source: "rollup-interrupt", epoch: "epoch", actor: "desktop" };
  const policies = { entries: {} },
    options = { protocolEpoch: 1, compatibleReadEpochs: [] };
  const store = await ReplicaStore.open(
    driver,
    config,
    policies,
    undefined,
    undefined,
    {},
    options
  );
  const provider = objects();
  const sender = new AutomaticReplicaSync(store, provider);
  try {
    store.write(db => db.exec("INSERT INTO entries VALUES(1,'one')"));
    await sender.start();
    await sender.stop();
    for (const failure of [
      new DOMException("cancelled", "AbortError"),
      new ReplicaProviderSessionChanged(),
      new Error("SYNC_HTTP_429: Retry-After=90"),
      Object.assign(new Error("busy"), { status: 503 }),
    ]) {
      const unavailable = {
        ...provider,
        async get(name: string) {
          if (name.includes("/frame-index/")) throw failure;
          return provider.get(name);
        },
      };
      await expect(
        buildVerifiedReplicaRollup(store, unavailable, 1, policies, options)
      ).rejects.toBe(failure);
      expect(provider.puts.some(name => name.includes("/rollups/manifests/"))).toBe(false);
    }
  } finally {
    await sender.stop();
    store.close();
  }
});

it("手机按清单顺序复用乱序原件，覆盖确认只供已有完整回执的维护端裁剪", async () => {
  const runtime = await WasmReplicaRuntime.create();
  const source = new ReplicaDriver(),
    phone = runtime.open();
  for (const driver of [source, phone])
    driver.db.exec("CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)");
  const config = { source: "rollup-index", epoch: "epoch", actor: "desktop" };
  const options = { protocolEpoch: 1, compatibleReadEpochs: [] };
  const policies = { entries: {} };
  const a = await ReplicaStore.open(source, config, policies, undefined, undefined, {}, options);
  const mobile = { ...config, actor: "phone" };
  const openPhone = async (resume: boolean) =>
    ReplicaStore.open(
      phone,
      mobile,
      policies,
      resume ? undefined : a.checkpoint(),
      undefined,
      {},
      resume ? { ...options, initialization: "resume" } : options
    );
  let b = await openPhone(false);
  const provider = objects();
  const reads: string[] = [];
  const targetIdentity = "mobile-target";
  const client = {
    ...provider,
    targetIdentity,
    async get(name: string) {
      reads.push(name);
      return provider.get(name);
    },
  };
  const desktop = new AutomaticReplicaSync(a, provider, 1, 600000);
  let sync = new AutomaticReplicaSync(b, client, 1, 600000);
  try {
    for (const title of ["one", "two", "three"])
      a.write(db => db.prepare("INSERT INTO entries(title) VALUES(?)").run(title));
    await desktop.start();
    await desktop.stop();
    for (const frame of a.frames().reverse()) expect(await b.receive(frame)).toBe("known");
    b.reconcile();
    const rollup = await buildVerifiedReplicaRollup(a, provider, 1, policies, options);
    await receiveReplicaRollup(a, rollup, 1);
    const witness = { id: rollup.id, manifest: canonicalJson(rollup.manifest) };
    const receipt = { requireFrameIndex: true, coverageTarget: targetIdentity };
    const root = replicaRollupObjectRoot(rollup.manifest);
    expect(() =>
      b.adoptRollup({ witness, schemaRevision: 1, coverageTarget: targetIdentity })
    ).toThrow("REPLICA_ROLLUP_WAITING");
    await sync.start();
    await sync.stop();
    expect(b.rollupReceipt(receipt)).toEqual(witness);
    expect(b.rollupReceipt()).toBeUndefined();
    expect(b.rollupReceipt({ ...receipt, coverageTarget: "other" })).toBeUndefined();
    expect(reads.filter(name => name.startsWith(root + "parts/"))).toEqual([]);
    expect(sync.status.recentRounds?.some(round => round.rollup && round.rollup.reused > 0)).toBe(
      true
    );
    b.close({ keepDatabase: true });
    b = await openPhone(true);
    sync = new AutomaticReplicaSync(b, client, 1, 600000);
    reads.length = 0;
    await desktop.start();
    await desktop.stop();
    await sync.start();
    await sync.stop();
    expect(b.rollupReceipt(receipt)).toEqual(witness);
    expect(
      reads.filter(
        name => name.startsWith(root + "parts/") || name.startsWith(root + "frame-index/")
      )
    ).toEqual([]);
    expect(replicaRollupBarrier(witness, rollup.manifest, a.peerView())).toBe(true);
    expect(replicaRollupBarrier(witness, rollup.manifest, b.peerView())).toBe(false);
    expect(canonicalJson(b.logicalRows())).toBe(canonicalJson(a.logicalRows()));
    phone.db.exec("DELETE FROM replica_rollup_frames");
    expect(b.rollupReceipt(receipt)).toBeUndefined();
    const part = rollup.manifest.parts.find(part => part.kind === "frames");
    if (!part) throw new Error("缺少原包");
    const page = root + "parts/" + part.hash + ".bin";
    const saved = provider.values.get(page);
    if (!saved) throw new Error("缺少原包页");
    const index = provider.values.get(root + "frame-index/" + rollup.id + ".bin");
    if (!index) throw new Error("缺少事件索引");
    index.fill(0);
    provider.values.delete(page);
    const retry = new AutomaticReplicaSync(b, client, 1, 600000);
    try {
      await expect(retry.start()).rejects.toThrow("REPLICA_ROLLUP_INVALID");
      expect(b.rollupReceipt(receipt)).toBeUndefined();
      provider.values.set(page, saved);
      await retry.syncNow();
      expect(b.rollupReceipt(receipt)).toEqual(witness);
      expect(reads).toContain(page);
      expect(b.rollupReceipt()).toEqual(witness);
    } finally {
      await retry.stop();
    }
  } finally {
    await sync.stop();
    await desktop.stop();
    a.close();
    b.close();
  }
});

it("同代升级复用已接纳清单，缺索引时只补原包，不重发已裁剪事件或为旧规则确认水位", async () => {
  const driver = new ReplicaDriver();
  driver.db.exec("CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)");
  const config = { source: "rollup-upgrade", epoch: "epoch", actor: "desktop" },
    policies = { entries: {} },
    options = { protocolEpoch: 1, compatibleReadEpochs: [] };
  let store = await ReplicaStore.open(driver, config, policies, undefined, undefined, {}, options);
  const provider = objects();
  let sync = new AutomaticReplicaSync(store, provider, 1, 600000);
  try {
    store.write(db => db.exec("INSERT INTO entries(title)VALUES('已归档')"));
    await sync.start();
    await sync.stop();
    const rollup = await publishReplicaRollup(provider, await prepareReplicaRollupSource(store, 1));
    await receiveReplicaRollup(store, rollup, 1);
    const previous = store.profile;
    store.close({ keepDatabase: true });
    driver.db.exec("ALTER TABLE entries ADD COLUMN flag TEXT");
    store = await ReplicaStore.open(
      driver,
      config,
      policies,
      undefined,
      undefined,
      {},
      {
        ...options,
        initialization: "resume",
        previousProfiles: [previous],
      }
    );
    const prefix = replicaRollupObjectRoot(rollup.manifest) + "parts/";
    const reads: string[] = [];
    for (const key of provider.values.keys())
      if (key.startsWith(sync.eventsRoot)) provider.values.delete(key);
    provider.puts.length = 0;
    const resume = async () => {
      sync = new AutomaticReplicaSync(
        store,
        {
          ...provider,
          async get(name) {
            if (name.startsWith(prefix)) reads.push(name);
            return provider.get(name);
          },
        },
        2,
        600000,
        undefined,
        { schemaRevision: 1, profile: previous.hash }
      );
      await sync.start();
      await sync.stop();
    };
    await resume();
    expect(reads).toEqual([]);
    driver.db.exec("DELETE FROM replica_rollup_frames");
    await resume();
    expect(store.rollupReceipt({ requireFrameIndex: true })?.id).toBe(rollup.id);
    for (const part of rollup.manifest.parts.filter(part => part.kind !== "frames"))
      expect(reads).not.toContain(prefix + part.hash + ".bin");
    expect(provider.puts.filter(name => name.startsWith(sync.eventsRoot))).toEqual([]);
    const position = decodeReplicaPeerRecord(
      store.preparePeerWatermark({ schemaRevision: 2, now: 42 })
    );
    expect(position.kind === "watermark" && position.rollup).toBeUndefined();
  } finally {
    await sync.stop();
    store.close();
  }
});

it.each(["会话内重试", "重启后续传", "临时目录追赶", "归档中本机编辑"])(
  "%s 先收普通增量，拒绝损坏的缓存页且不重发归档事件",
  async mode => {
    const left = new ReplicaDriver(),
      right = new ReplicaDriver();
    for (const driver of [left, right])
      driver.db.exec("CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)");
    const config = { source: "paged-rollup", epoch: "epoch", actor: "left" },
      policies = { entries: {} },
      options = { protocolEpoch: 1, compatibleReadEpochs: [] };
    const a = await ReplicaStore.open(left, config, policies, undefined, undefined, {}, options);
    const b = await ReplicaStore.open(
      right,
      { ...config, actor: "right" },
      policies,
      a.checkpoint(),
      undefined,
      {},
      options
    );
    const provider = objects(),
      sender = new AutomaticReplicaSync(a, provider, 1, 600000);
    const reads: string[] = [];
    const directory = mkdtempSync(resolve(tmpdir(), "tau-rollup-retry-"));
    const cache = resolve(directory, "pages");
    const reopen = mode === "重启后续传";
    const indexed = mode === "临时目录追赶";
    const editing = mode === "归档中本机编辑";
    let localName: string | undefined;
    let resumedPage: string | undefined;
    if (editing)
      Object.assign(b, {
        async settleLocal() {
          return { pending: b.localPending(), sequence: b.localSequence(), backlog: b.backlog() };
        },
      });
    let concurrent: string | undefined;
    let baseline: Set<string> | undefined;
    let notify: (() => void) | undefined;
    let wakeOn: string | undefined;
    const open = () =>
      new AutomaticReplicaSync(
        b,
        {
          ...provider,
          async proveObject(name, nonce) {
            const bytes = provider.values.get(name);
            return bytes
              ? createHash("sha256")
                  .update(`tau-object-v1\n${nonce}\n${name}\n`)
                  .update(bytes)
                  .digest("hex")
              : null;
          },
          async index(_scope, cursor, prefixes) {
            if (!indexed) return;
            const all = [...provider.values.keys()];
            if (!cursor) {
              if (baseline) throw new Error("滚动页之间丢失了可用目录");
              baseline = new Set(all);
            }
            const names = cursor
              ? all.filter(name => !baseline?.has(name))
              : all.filter(name => prefixes?.some(prefix => name.startsWith(prefix)));
            return {
              binding: "a".repeat(64),
              cursor: String(all.length),
              names,
              baseline: !cursor,
            };
          },
          watch(_prefix, changed) {
            notify = changed;
            return () => {
              notify = undefined;
            };
          },
          async list(prefix, after) {
            // iPad 升级时新通知打断了清单发现，旧库曾把刚裁剪的原包全部补传。
            if (indexed && prefix.endsWith("/rollups/manifests/") && !reads.includes(prefix))
              notify?.();
            reads.push(prefix);
            return provider.list(prefix, after);
          },
          async get(name) {
            reads.push(name);
            if (name === wakeOn) {
              if (indexed && !concurrent) {
                a.write(db => db.exec("INSERT INTO entries(title)VALUES('concurrent')"));
                const frame = a.frames().at(-1);
                if (!frame) throw new Error("未生成并发事件");
                concurrent = sender.eventsRoot + bytesHash(frame) + ".bin";
                provider.values.set(concurrent, frame);
              }
              // iPhone 在归档中收到本机写入通知后，曾等到整批归档读完才发送正文。
              if (editing && !localName) {
                b.write(db => db.exec("INSERT INTO entries(title)VALUES('local')"));
                const frame = b.frames().at(-1);
                if (!frame) throw new Error("未生成本机事件");
                localName = sender.eventsRoot + bytesHash(frame) + ".bin";
              } else notify?.();
            }
            if (editing && name === resumedPage)
              expect(localName && provider.values.has(localName)).toBe(true);
            return provider.get(name);
          },
        },
        1,
        600000,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        reopen ? desktopReplicaJoinPages(cache) : undefined
      );
    let receiver = open();
    try {
      for (let index = 0; index < (reopen ? 4 : 13); index++)
        a.write(db => db.prepare("INSERT INTO entries(title)VALUES(?)").run(String(index)));
      await sender.start();
      await sender.stop();
      const source = await prepareReplicaRollupSource(a, 1);
      const rollup = await publishReplicaRollup(provider, {
        ...source,
        async *pages(kind) {
          for await (const page of source.pages(kind)) {
            if (kind === "frames") for (const frame of page) yield [frame];
            else yield page;
          }
        },
      });
      const pageName = (hash: string) =>
        `${replicaRollupObjectRoot(rollup.manifest)}parts/${hash}.bin`;
      const pages = rollup.manifest.parts.filter(part => part.kind === "frames");
      const [first, , third] = a.frames();
      await b.receive(first, 1);
      if (!reopen) await b.receive(third, 1);
      b.reconcile();
      for (const name of provider.values.keys())
        if (name.includes("/events/")) provider.values.delete(name);
      a.write(db => db.exec("INSERT INTO entries(title)VALUES('tail')"));
      const tail = a.frames().at(-1);
      if (!tail) throw new Error("缺少滚动后的增量");
      const name = sender.eventsRoot + bytesHash(tail) + ".bin";
      await provider.putImmutable(name, tail);
      provider.puts.length = 0;
      const last = reopen ? pages[1] : pages.at(-1);
      if (!last) throw new Error("缺少滚动原包");
      const lastName = pageName(last.hash);
      const lastBytes = provider.values.get(lastName);
      if (!lastBytes) throw new Error("缺少末页");
      if (!reopen) wakeOn = pageName(pages[1].hash);
      if (editing) resumedPage = pageName(pages[4].hash);
      provider.values.set(lastName, lastBytes.slice(1));
      await expect(receiver.start()).rejects.toThrow("REPLICA_ROLLUP_INVALID");
      expect(b.rollupReceipt()).toBeUndefined();
      expect(b.transferReceipt()).toBeUndefined();
      expect(b.knownEncodings([bytesHash(tail)])).toContain(bytesHash(tail));
      const beforeRetry = reads.length;
      provider.values.set(lastName, lastBytes);
      if (reopen) {
        await receiver.stop();
        const damaged = readdirSync(cache).find(
          file => bytesHash(readFileSync(resolve(cache, file))) === pages[3].hash
        );
        if (!damaged) throw new Error("未缓存预取的原包页");
        writeFileSync(resolve(cache, damaged), lastBytes);
        receiver = open();
        await receiver.start();
        expect(reads.slice(beforeRetry)).not.toContain(pageName(pages[2].hash));
        expect(reads.slice(beforeRetry)).toContain(pageName(pages[3].hash));
        expect(readdirSync(directory)).toEqual([]);
      } else {
        // 在途推送要先获得普通收发机会，静默续传的后续批次无需逐批重列目录。
        const interrupted = reads.indexOf(pageName(pages[1].hash));
        const resumed = reads.indexOf(pageName(pages[4].hash));
        expect(interrupted).toBeGreaterThanOrEqual(0);
        expect(resumed).toBeGreaterThan(interrupted);
        expect(reads.slice(interrupted, resumed)).toContain(
          indexed ? concurrent : sender.eventsRoot
        );
        expect(reads.slice(resumed, reads.indexOf(lastName))).not.toContain(sender.eventsRoot);
        await receiver.flush();
        expect(reads).not.toContain(pageName(pages[2].hash));
        expect(reads.slice(beforeRetry)).not.toContain(pageName(pages[1].hash));
      }
      if (indexed) {
        expect(b.transferReceipt()?.binding).toBe("a".repeat(64));
        expect(
          right.db.prepare("SELECT title FROM entries WHERE title='concurrent'").pluck().all()
        ).toEqual(["concurrent"]);
      }
      expect(b.rollupReceipt()?.id).toBe(rollup.id);
      expect(right.db.prepare("SELECT title FROM entries WHERE title='tail'").get()).toEqual({
        title: "tail",
      });
      expect(reads).not.toContain(pageName(pages[0].hash));
      for (const part of rollup.manifest.parts.filter(part => part.kind !== "frames"))
        expect(reads).toContain(pageName(part.hash));
      expect(reads).toContain(name);
      expect(reads.indexOf(lastName)).toBeGreaterThan(reads.indexOf(name));
      expect(provider.puts.filter(key => key.includes("/events/"))).toEqual(
        editing ? [localName] : []
      );
      if (indexed) {
        // 冷重开时目录没有变化就不再取归档，但新的清单仍必须被发现并接纳。
        await receiver.stop();
        baseline = new Set(provider.values.keys());
        const start = reads.length;
        receiver = open();
        await receiver.start();
        const manifests = replicaRollupObjectRoot(rollup.manifest) + "manifests/";
        expect(reads.slice(0, start).some(path => path.startsWith(manifests))).toBe(true);
        expect(reads.slice(start).filter(path => path.startsWith(manifests))).toEqual([]);
        a.write(db => db.exec("INSERT INTO entries(title)VALUES('later')"));
        await sender.start();
        await sender.flush();
        const later = await publishReplicaRollup(provider, await prepareReplicaRollupSource(a, 1));
        await receiver.flush();
        expect(b.rollupReceipt()?.id).toBe(later.id);
        expect(right.db.prepare("SELECT title FROM entries WHERE title='later'").get()).toEqual({
          title: "later",
        });
      }
    } finally {
      await receiver.stop();
      await sender.stop();
      rmSync(directory, { recursive: true, force: true });
      a.close();
      b.close();
    }
  }
);

it.each(["并发后继", "切换目标"])(
  "核验归档期间遇到%s，不能跨过未核验的材料确认游标",
  async mode => {
    const left = new ReplicaDriver(),
      right = new ReplicaDriver();
    for (const driver of [left, right])
      driver.db.exec("CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)");
    const configuration = { source: "rollup-cursor", epoch: "epoch", actor: "writer" };
    const policies = { entries: {} },
      options = { protocolEpoch: 1, compatibleReadEpochs: [] };
    const source = await ReplicaStore.open(
      left,
      configuration,
      policies,
      undefined,
      undefined,
      {},
      options
    );
    const target = await ReplicaStore.open(
      right,
      { ...configuration, actor: "reader" },
      policies,
      source.checkpoint(),
      undefined,
      {},
      options
    );
    const provider = objects(),
      staged = objects();
    const sender = new AutomaticReplicaSync(source, objects(), 1, 600000);
    let trigger = "",
      identity = "first";
    const reconcile = target.reconcileRemote.bind(target);
    vi.spyOn(target, "reconcileRemote").mockImplementation(async options => {
      await reconcile(options);
      if (mode === "切换目标" && !trigger && staged.values.size && identity === "first") {
        identity = "second";
        for (const key of provider.values.keys())
          if (key.includes("/rollups/parts/")) provider.values.delete(key);
      }
    });
    const receiver = new AutomaticReplicaSync(
      target,
      {
        ...provider,
        get targetIdentity() {
          return identity;
        },
        async index(_scope, receipt) {
          const names = [...provider.values.keys()];
          return {
            binding: "a".repeat(64),
            cursor: String(names.length),
            names: names.slice(Number(receipt?.cursor ?? 0)),
            baseline: !receipt,
          };
        },
        async get(name) {
          if (name === trigger) {
            trigger = "";
            if (mode === "切换目标") return provider.get(name);
            for (const [key, bytes] of staged.values) provider.values.set(key, bytes);
            // 和推送一样唤醒下一轮，当前扫描已经固定了清单列表。
            void receiver.syncNow().catch(() => undefined);
          }
          return provider.get(name);
        },
      },
      1,
      600000
    );
    try {
      await receiver.start();
      if (!target.transferReceipt()) throw new Error("增量游标尚未建立");
      source.write(db => db.exec("INSERT INTO entries(title) VALUES('first')"));
      await sender.start();
      const first = await publishReplicaRollup(
        provider,
        await prepareReplicaRollupSource(source, 1)
      );
      source.write(db => db.exec("INSERT INTO entries(title) VALUES('second')"));
      await sender.flush();
      const second = await publishReplicaRollup(
        staged,
        await prepareReplicaRollupSource(source, 1)
      );
      const part = first.manifest.parts.find(part => part.kind === "current");
      if (!part) throw new Error("缺少状态页");
      trigger = replicaRollupObjectRoot(first.manifest) + "parts/" + part.hash + ".bin";
      if (mode === "切换目标") {
        await expect(receiver.flush()).rejects.toThrow("REPLICA_ROLLUP_INVALID");
        expect(target.rollupReceipt()).toBeUndefined();
        return;
      }
      await receiver.flush();
      expect(target.rollupReceipt()?.id).toBe(second.id);
      expect(right.db.prepare("SELECT title FROM entries ORDER BY title").pluck().all()).toEqual([
        "first",
        "second",
      ]);
    } finally {
      await receiver.stop();
      await sender.stop();
      target.close();
      source.close();
    }
  }
);

it("普通加入不把并发滚动状态任选其一；完整合并水位出现后选择新材料，旧代次不读取新轨道", async () => {
  const left = new ReplicaDriver(),
    right = new ReplicaDriver();
  const sql = "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)";
  left.db.exec(sql);
  right.db.exec(sql);
  const configuration = { source: "rollup-join", epoch: "epoch", actor: "left" },
    policies = { entries: {} },
    options = { protocolEpoch: 1, compatibleReadEpochs: [] };
  const a = await ReplicaStore.open(
    left,
    configuration,
    policies,
    undefined,
    undefined,
    {},
    options
  );
  const b = await ReplicaStore.open(
    right,
    { ...configuration, actor: "right" },
    policies,
    a.checkpoint(),
    undefined,
    {},
    options
  );
  const poolA = objects(),
    poolB = objects(),
    merged = objects();
  const syncA = new AutomaticReplicaSync(a, poolA, 1, 600000),
    syncB = new AutomaticReplicaSync(b, poolB, 1, 600000);
  const maintenance = new ReplicaRollupMaintenance(a, merged, 1, policies, options, check =>
    openDesktopReplicaRollupSnapshot(a, policies, options, check)
  );
  const syncMerged = new AutomaticReplicaSync(
    a,
    merged,
    1,
    600000,
    undefined,
    undefined,
    undefined,
    context => maintenance.run(context)
  );
  const origin = {
    sourceId: configuration.source,
    epoch: configuration.epoch,
    profileHash: a.profile.hash,
    schemaRevision: 1,
  };
  try {
    a.write(db => db.exec("INSERT INTO entries(title)VALUES('left')"));
    b.write(db => db.exec("INSERT INTO entries(title)VALUES('right')"));
    await syncA.start();
    await syncA.stop();
    await syncB.start();
    await syncB.stop();
    const first = await publishReplicaRollup(poolA, await prepareReplicaRollupSource(a, 1));
    const second = await publishReplicaRollup(poolB, await prepareReplicaRollupSource(b, 1));
    await receiveReplicaRollup(a, first, 1);
    await receiveReplicaRollup(b, second, 1);
    expect(first.manifest.covered).toEqual({ left: "1" });
    expect(second.manifest.covered).toEqual({ right: "1" });
    for (const provider of [poolA, poolB])
      for (const [name, bytes] of provider.values) await merged.putImmutable(name, bytes);
    // 两个独立存储各自已经裁剪事件，此时不能依赖普通事件目录修复并发分支。
    for (const name of merged.values.keys())
      if (name.includes("/events/")) merged.values.delete(name);
    await expect(readReplicaJoinSource(merged, origin, a.profile, 1, 1)).rejects.toThrow(
      "REPLICA_ROLLUP_WAITING"
    );
    await syncMerged.start();
    await syncMerged.stop();
    expect(left.db.prepare("SELECT title FROM entries ORDER BY title").all()).toEqual([
      { title: "left" },
      { title: "right" },
    ]);
    const joined = a.rollupReceipt();
    expect(joined?.id).not.toBe(first.id);
    const selected = await readReplicaJoinSource(merged, origin, a.profile, 1, 1);
    if (!("rollup" in selected)) throw new Error("没有选择完整滚动材料");
    expect(selected.rollup.id).toBe(joined?.id);
    expect(selected.rollup.manifest.covered).toEqual({ left: "1", right: "1" });
    const metadataUpgrade = await readReplicaJoinSource(merged, origin, a.profile, 2, 1);
    if (!("rollup" in metadataUpgrade)) throw new Error("本机元数据升级不能绕过已有滚动原件");
    expect(metadataUpgrade.rollup.id).toBe(joined?.id);
    await expect(
      listReplicaRollupManifests(
        {
          ...merged,
          async list() {
            return { names: ["outside/manifests/" + "a".repeat(64) + ".json"] };
          },
        },
        { source: configuration.source, epoch: configuration.epoch, protocolEpoch: 1 }
      )
    ).rejects.toThrow("REPLICA_ROLLUP_INVALID");
    await expect(
      listReplicaRollupManifests(
        { get: merged.get },
        { source: configuration.source, epoch: configuration.epoch, protocolEpoch: 1 }
      )
    ).rejects.toThrow("REPLICA_ROLLUP_DISCOVERY_UNAVAILABLE");
    // 元数据版号可独立升级。旧端仍应在尚未读完长清单时发布及接收普通修改。
    const prefix = `${replicaRollupObjectRoot(first.manifest)}manifests/`;
    for (let revision = 2; revision <= 258; revision++) {
      const bytes = new TextEncoder().encode(
        canonicalJson({ ...first.manifest, schemaRevision: revision })
      );
      await merged.putImmutable(`${prefix}${bytesHash(bytes)}.json`, bytes);
    }
    b.write(db => db.exec("INSERT INTO entries(title)VALUES('long-list')"));
    const reopened = new AutomaticReplicaSync(b, merged, 1, 600000);
    try {
      await reopened.start();
      expect(b.rollupReceipt()?.id).toBe(second.id);
      const outbound = b.frames().at(-1)!;
      expect(merged.values.has(`${reopened.eventsRoot}${bytesHash(outbound)}.bin`)).toBe(true);
      await syncMerged.start();
      expect(left.db.prepare("SELECT title FROM entries WHERE title='long-list'").get()).toEqual({
        title: "long-list",
      });
      for (let round = 0; round < 25 && b.rollupReceipt()?.id !== joined?.id; round++)
        await reopened.flush();
      expect(b.rollupReceipt()?.id).toBe(joined?.id);
      await syncMerged.stop();
    } finally {
      await reopened.stop();
    }
    const schemaRoot = `${syncMerged.libraryRoot}schema/epoch-1/`;
    const oldCode = { ...origin };
    merged.values.set(`${schemaRoot}3/${"a".repeat(64)}.json`, new TextEncoder().encode("{}"));
    await expect(readReplicaJoinSource(merged, oldCode, a.profile, 1, 1)).rejects.toThrow(
      "REPLICA_PROFILE_CHANGED"
    );
  } finally {
    await syncA.stop();
    await syncB.stop();
    await syncMerged.stop();
    a.close();
    b.close();
  }
});

it("分页列举超过一代的滚动清单时保持完整，重试加入复用完整页并重新取回损坏副本", async () => {
  const scope = { source: "paged", epoch: "epoch", protocolEpoch: 1 };
  const prefix = `${replicaRollupObjectRoot(scope)}manifests/`;
  const names = Array.from(
    { length: 257 },
    (_, index) => prefix + index.toString(16).padStart(64, "0") + ".json"
  );
  const pages = await listReplicaRollupManifests(
    {
      get: async () => undefined,
      list: async (_prefix, after) =>
        after ? { names: names.slice(256) } : { names: names.slice(0, 256), next: "next" },
    },
    scope
  );
  expect(pages).toEqual(names);
  const storage = new Map<string, Uint8Array>();
  const cache = {
    read: async (hash: string) => storage.get(hash),
    write: async (hash: string, bytes: Uint8Array) => {
      storage.set(hash, Uint8Array.from(bytes));
    },
  };
  const first = Uint8Array.of(1),
    second = Uint8Array.of(2);
  const key = (bytes: Uint8Array) => "root/checkpoint-parts/" + bytesHash(bytes) + ".bin";
  const reads: string[] = [];
  let offline = true;
  const fetch = async (name: string) => {
    reads.push(name);
    if (name === key(second) && offline) throw Error("offline");
    return name === key(first) ? first : second;
  };
  const initial = cachedReplicaJoinRead(fetch, cache);
  await initial(key(first));
  await expect(initial(key(second))).rejects.toThrow("offline");
  offline = false;
  const resumed = cachedReplicaJoinRead(fetch, cache);
  expect(await resumed(key(first))).toEqual(first);
  expect(await resumed(key(second))).toEqual(second);
  expect(reads.filter(name => name === key(first))).toHaveLength(1);
  storage.set(bytesHash(first), second);
  expect(await resumed(key(first))).toEqual(first);
  expect(reads.filter(name => name === key(first))).toHaveLength(2);
});

it("空目标线程分批加入，取消、目标抢先写和远端改版不能覆盖原件，滚动加入可沿原连接接续", async ({
  onTestFinished,
}) => {
  const { directory, runActivationWorker } = await upgradeWorkers(onTestFinished);
  const sql =
    "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT);CREATE TABLE schema_meta(key TEXT PRIMARY KEY,value TEXT,updated_at INTEGER)";
  const source = new ReplicaDriver();
  source.db.exec(sql + ";INSERT INTO entries VALUES(1,'baseline')");
  const configuration = { source: "isolated-join", epoch: "epoch", actor: "remote" };
  const policies = { entries: {}, schema_meta: { scope: "local" as const } };
  const store = await ReplicaStore.open(
    source,
    configuration,
    policies,
    undefined,
    undefined,
    {},
    { protocolEpoch: 1 }
  );
  const provider = objects();
  const sync = new AutomaticReplicaSync(store, provider, 1, 600000);
  const target = (name: string) => {
    const file = resolve(directory, name + ".db");
    const driver = new ReplicaDriver({}, file);
    driver.db.exec(sql + ";" + replicaMetadataSql);
    const { dev: device, ino: inode } = statSync(file, { bigint: true });
    const anchor = {
      sourceId: configuration.source,
      epoch: configuration.epoch,
      actor: name,
      generation: name,
      profileHash: store.profile.hash,
      schemaRevision: 1,
    };
    const job = {
      kind: "join" as const,
      file,
      device,
      inode,
      anchor,
      configuration: { ...configuration, actor: name },
      profileHash: store.profile.hash,
      policies,
      schemaRevision: 1,
    };
    const join = (get = provider.get, signal?: AbortSignal) =>
      runActivationWorker(job, signal, undefined, undefined, undefined, {
        join: { get, list: provider.list },
      });
    return { driver, join, job };
  };
  const initial = target("baseline"),
    updated = target("updated");
  try {
    await sync.start();
    await sync.stop();
    const cancel = new AbortController();
    await expect(
      initial.join(async name => {
        cancel.abort();
        return provider.get(name);
      }, cancel.signal)
    ).rejects.toThrow();
    expect(initial.driver.db.prepare("SELECT id FROM replica_state").get()).toBeUndefined();
    await expect(
      initial.join(async name => {
        initial.driver.db.exec("INSERT OR IGNORE INTO schema_meta VALUES('interleaved','1',1)");
        return provider.get(name);
      })
    ).rejects.toThrow("REPLICA_PLAN_STALE");
    expect(initial.driver.db.prepare("SELECT title FROM entries").all()).toEqual([]);
    await initial.join();
    expect(initial.driver.db.prepare("SELECT title FROM entries").all()).toEqual([
      { title: "baseline" },
    ]);
    store.write(db => db.exec("INSERT INTO entries(title) VALUES('remote')"));
    await sync.start();
    await sync.stop();
    await publishReplicaRollup(provider, await prepareReplicaRollupSource(store, 1));
    for (const name of provider.values.keys())
      if (name.includes("/checkpoint-parts/")) provider.values.delete(name);
    const successor = `${sync.libraryRoot}schema/epoch-1/2/${"c".repeat(64)}.json`;
    await expect(
      updated.join(async name => {
        if (name.includes("/rollups/parts/")) provider.values.set(successor, new Uint8Array());
        return provider.get(name);
      })
    ).rejects.toThrow("REPLICA_PROFILE_CHANGED");
    expect(updated.driver.db.prepare("SELECT id FROM replica_state").get()).toBeUndefined();
    provider.values.delete(successor);
    await updated.join();
    const joined = await ReplicaStore.open(
      updated.driver,
      updated.job.configuration,
      policies,
      undefined,
      undefined,
      {},
      { initialization: "resume", protocolEpoch: 1 }
    );
    try {
      expect(joined.frames().map(bytesHash)).toEqual(store.frames().map(bytesHash));
      expect(joined.driver.db.prepare("SELECT title FROM entries ORDER BY id").all()).toEqual([
        { title: "baseline" },
        { title: "remote" },
      ]);
      expect(joined.driver.db.pragma("foreign_key_check")).toEqual([]);
      joined.write(db => db.exec("INSERT INTO entries(title) VALUES('local')"));
      expect(joined.localSequence()).toBe("1");
    } finally {
      joined.close({ keepDatabase: true });
    }
  } finally {
    await sync.stop();
    store.close();
    initial.driver.close();
    updated.driver.close();
  }
}, 30000);

it("桌面普通宿主从已裁剪原基线分片的滚动材料首次加入，沿原连接保留实际原事件", async () => {
  const { DesktopReplicaHost } = await import("../../main/modules/database-replication/host");
  const source = new ReplicaDriver(),
    target = new ReplicaDriver();
  const sql = "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)";
  source.db.exec(sql);
  target.db.exec(sql);
  target.db.exec(replicaMetadataSql);
  const configuration = { source: "host-rollup-join", epoch: "epoch", actor: "writer" },
    policies = { entries: {} },
    options = { protocolEpoch: 1, compatibleReadEpochs: [] };
  const store = await ReplicaStore.open(
    source,
    configuration,
    policies,
    undefined,
    undefined,
    {},
    options
  );
  const resets: Array<{ reset?: boolean; tables: readonly string[] }> = [];
  const provider = objects(),
    sync = new AutomaticReplicaSync(store, provider, 1, 600000),
    host = new DesktopReplicaHost(notice => resets.push(notice));
  try {
    store.write(db => db.exec("INSERT INTO entries(title)VALUES('原字节')"));
    await sync.start();
    await sync.stop();
    const rollup = await publishReplicaRollup(provider, await prepareReplicaRollupSource(store, 1));
    for (const name of provider.values.keys())
      if (name.includes("/checkpoint-parts/")) provider.values.delete(name);
    const successor = `${sync.libraryRoot}schema/epoch-1/2/${"c".repeat(64)}.json`;
    let upgradeDuringDownload = true;
    host.register("data.db", {
      configuration: { ...configuration, actor: "joined" },
      schemaRevision: 1,
      join: true,
      provider: async () => ({
        ...provider,
        async get(name) {
          if (upgradeDuringDownload && name.includes("/rollups/parts/")) {
            upgradeDuringDownload = false;
            provider.values.set(successor, new Uint8Array());
          }
          return provider.get(name);
        },
      }),
      policies: () => policies,
      storeOptions: options,
    });
    await expect(
      host.open("data.db", target.db, {
        databaseName: "data.db",
        connectionId: "older-join",
      })
    ).rejects.toThrow("REPLICA_PROFILE_CHANGED");
    expect(target.db.prepare("SELECT title FROM entries").all()).toEqual([]);
    expect(target.db.prepare("SELECT actor_id FROM replica_state").all()).toEqual([]);
    expect(resets).toEqual([]);
    provider.values.delete(successor);
    const opened = await host.open("data.db", target.db, {
      databaseName: "data.db",
      connectionId: "rollup",
    });
    expect(resets.filter(notice => notice.reset)).toEqual([
      expect.objectContaining({ reset: true, tables: ["entries"] }),
    ]);
    expect(opened.prepare("SELECT title FROM entries").all()).toEqual([{ title: "原字节" }]);
    expect(
      target.db.prepare("SELECT id,hex(payload) AS bytes FROM replica_events ORDER BY id").all()
    ).toEqual(
      source.db.prepare("SELECT id,hex(payload) AS bytes FROM replica_events ORDER BY id").all()
    );
    expect(target.db.prepare("SELECT manifest_hash FROM replica_rollup_state").get()).toEqual({
      manifest_hash: rollup.id,
    });
    expect(target.db.prepare("SELECT actor_id FROM replica_state").get()).toEqual({
      actor_id: "joined",
    });
    expect(target.db.pragma("foreign_key_check")).toEqual([]);
  } finally {
    await host.close("data.db");
    await sync.stop();
    store.close();
    if (target.db.open) target.close();
  }
});

for (const platform of ["node", "wasm"] as const)
  it(`${platform}历史规则归档仅凭正式根和配对路径恢复，缺失或错库的路径不登记新设备`, async ({
    onTestFinished,
  }) => {
    const runtime = platform === "wasm" ? await WasmReplicaRuntime.create() : undefined;
    const create = () => {
      const driver = runtime ? runtime.open() : new ReplicaDriver();
      driver.db.exec(
        "CREATE TABLE schema_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at INTEGER NOT NULL);CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)"
      );
      onTestFinished(() => {
        if (driver.db.open) driver.close();
      });
      return driver;
    };
    const source = create(),
      target = create();
    const config = { source: "history-" + platform, epoch: "one", actor: "writer" };
    const recipient = { ...config, actor: "new" };
    const policies = { entries: {}, schema_meta: { scope: "local" as const } };
    const options = { protocolEpoch: 1, compatibleReadEpochs: [] };
    const old = await ReplicaStore.open(
      source,
      config,
      policies,
      undefined,
      undefined,
      {},
      options
    );
    old.write(db => db.exec("INSERT INTO entries(title) VALUES('original')"));
    const initial = old.profile,
      checkpoint = old.publicationCheckpointHeader().id;
    old.close({ keepDatabase: true });
    for (const driver of [source, target])
      driver.db.exec("ALTER TABLE entries ADD COLUMN extra TEXT");
    const writer = await ReplicaStore.open(
      source,
      config,
      policies,
      undefined,
      undefined,
      {},
      { ...options, previousProfiles: [initial] }
    );
    onTestFinished(() => writer.close());
    writer.write(db => db.exec("UPDATE entries SET extra='after'"));
    const report = writer.preparePeerWatermark({
      schemaRevision: 2,
      publishedSequence: writer.localSequence(),
      now: 1,
    });
    writer.confirmPeer(bytesHash(report));
    const cloud = objects();
    const task: ReplicaArchiveTask = {
      source: config.source,
      epoch: config.epoch,
      checkpoint,
      profile: writer.profile.hash,
      protocolEpoch: 1,
      schemaRevision: 2,
      target: "a".repeat(64),
      parent: checkpoint,
      owner: config.actor,
      round: randomUUID(),
      revision: 1,
      members: [config.actor],
      candidate: { writer: "1" },
      covered: {},
    };
    const root = await buildReplicaArchive({
      store: writer,
      task,
      provider: cloud,
      policies,
      options,
      schemaRevision: 2,
      check: () => undefined,
    });
    if (!root) throw new Error("升级后的库无法发布独立归档");
    const steps = [
      { profile: initial, schemaRevision: 1 },
      { profile: writer.profile, schemaRevision: 2 },
    ];
    const history = await encodeReplicaSchemaHistory({ ...config, steps });
    const wrong = await encodeReplicaSchemaHistory({ ...config, source: "another", steps });
    const path = (hash: string) => schemaHistoryObjectName(config.source, config.epoch, hash);
    const anchor = {
      sourceId: config.source,
      epoch: config.epoch,
      generation: "new-generation",
      actor: recipient.actor,
      schemaRevision: 2,
      profileHash: writer.profile.hash,
      dataScope: { schemaRevision: 1, profile: initial.hash },
      schemaHistory: history.hash,
      archive: { root, target: task.target, checkpoint },
    };
    let registered = false;
    const provider = {
      async archive(command: ReplicaArchiveCommand) {
        if (command.command === "register") registered = true;
        else if (command.command !== "read") throw new Error("加入请求越界");
        return {
          ...task,
          parent: root,
          covered: task.candidate,
          committed: { task, root },
          since: 1,
          ...(registered ? { revision: 2, members: ["new", "writer"] } : {}),
        };
      },
      async get(name: string) {
        if (
          !name.includes("/archive-v1/") &&
          name !== path(history.hash) &&
          name !== path(wrong.hash)
        )
          throw new Error("加入依赖已清理的前代");
        return cloud.get(name);
      },
      async list(): Promise<never> {
        throw new Error("加入不能依赖旧目录");
      },
    };
    const read = (origin = anchor) => readReplicaJoinSource(provider, origin, writer.profile, 2);
    await expect(read()).rejects.toThrow("REPLICA_SCHEMA_HISTORY_MISSING");
    expect(registered).toBe(false);
    cloud.values.set(path(wrong.hash), wrong.bytes);
    await expect(read({ ...anchor, schemaHistory: wrong.hash })).rejects.toThrow(
      "REPLICA_SCHEMA_HISTORY_INVALID"
    );
    expect(registered).toBe(false);
    cloud.values.set(path(history.hash), history.bytes);
    await expect(
      readReplicaJoinSource(
        provider,
        { ...anchor, dataScope: undefined, schemaHistory: undefined },
        writer.profile,
        2
      )
    ).rejects.toThrow("REPLICA_SCHEMA_HISTORY_");
    expect(registered).toBe(false);
    const selected = await read();
    if (!("rollup" in selected)) throw new Error("未读取正式根");
    const resolvePreviousProfiles: ReplicaStoreOptions["resolvePreviousProfiles"] = async (
      db,
      current,
      input
    ) =>
      input?.profileHistory
        ? initializeMainReplicaProfileHistory(db, anchor, current, 2, input)
        : (await recoverMainReplicaProfilePath(db, anchor, current, 2)).previousProfiles;
    const joined = await importReplicaRollup({
      driver: target,
      configuration: recipient,
      policies,
      options: { ...options, resolvePreviousProfiles },
      ...selected,
    });
    joined.close({ keepDatabase: true });
    cloud.values.clear();
    const restored = await ReplicaStore.open(
      target,
      recipient,
      policies,
      undefined,
      undefined,
      {},
      { ...options, initialization: "resume", resolvePreviousProfiles }
    );
    onTestFinished(() => restored.close());
    restored.assertOriginalReplay();
    expect(restored.replayDiagnostics.events).toBe(1);
    expect(restored.publicationCheckpointHeader()).toMatchObject({
      id: checkpoint,
      profile: writer.profile.hash,
    });
    expect(restored.previousProfiles.map(profile => profile.hash)).toEqual([initial.hash]);
    expect(target.db.prepare("SELECT title,extra FROM entries").get()).toEqual({
      title: "original",
      extra: "after",
    });
    restored.write(db => db.exec("UPDATE entries SET extra='returned'"));
    for (const frame of restored.frames()) expect(await writer.receive(frame)).toBe("known");
    writer.reconcile();
    expect(canonicalJson(writer.logicalRows())).toEqual(canonicalJson(restored.logicalRows()));
  });

for (const platform of ["node", "wasm"] as const)
  it(`${platform}配对设备跳过中间版本时仍能安装逐版升级的滚动快照并重开`, async () => {
    // 一台设备跳过了中间版，另一台逐版升级并发布快照。最后一次升级只增加普通索引。
    const runtime = platform === "wasm" ? await WasmReplicaRuntime.create() : undefined;
    const source = runtime ? runtime.open() : new ReplicaDriver();
    const target = runtime ? runtime.open() : new ReplicaDriver();
    const sql = "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)";
    const column = "ALTER TABLE entries ADD COLUMN extra TEXT";
    const index = "CREATE INDEX by_title ON entries(title)";
    source.db.exec(sql);
    target.db.exec([sql, column, index].join(";"));
    const config = { source: "skipped-step", epoch: "epoch", actor: "writer" };
    const recipient = { ...config, actor: "phone" };
    const policies = { entries: {} };
    const options = { protocolEpoch: 1 };
    const provider = objects();
    const open = (previousProfiles: ReplicaStore["previousProfiles"]) =>
      ReplicaStore.open(
        source,
        config,
        policies,
        undefined,
        undefined,
        {},
        { ...options, previousProfiles }
      );
    let store = await open([]);
    const initial = store.profile;
    const dataScope = { schemaRevision: 1, profile: initial.hash };
    let sync = new AutomaticReplicaSync(store, provider, 1, 60000);
    let joined: ReplicaStore | undefined;
    try {
      await sync.start();
      await sync.stop();
      store.close({ keepDatabase: true });
      source.db.exec(column);
      store = await open([initial]);
      const middle = store.profile;
      store.write(db => db.exec("INSERT INTO entries(title,extra) VALUES('mid','retained')"));
      sync = new AutomaticReplicaSync(store, provider, 2, 60000, undefined, dataScope);
      await sync.start();
      await sync.stop();
      store.close({ keepDatabase: true });
      source.db.exec(index);
      store = await open([initial, middle]);
      sync = new AutomaticReplicaSync(store, provider, 3, 60000, undefined, dataScope);
      await sync.start();
      await sync.stop();
      const history = await encodeReplicaSchemaHistory({
        ...config,
        steps: [
          { schemaRevision: 1, profile: initial },
          { schemaRevision: 3, profile: store.profile },
        ],
      });
      provider.values.set(
        schemaHistoryObjectName(config.source, config.epoch, history.hash),
        history.bytes
      );
      const origin = {
        sourceId: config.source,
        epoch: config.epoch,
        schemaRevision: 3,
        profileHash: store.profile.hash,
        dataScope,
        schemaHistory: history.hash,
      };
      const read = async () => {
        const selected = await readReplicaJoinSource(provider, origin, store.profile, 3);
        if (!("rollup" in selected)) throw new Error("没有选中滚动快照");
        return selected;
      };
      const install = async () =>
        importReplicaRollup({
          driver: target,
          configuration: recipient,
          policies,
          options: { ...options, previousProfiles: [initial] },
          ...(await read()),
        });
      const setRevision = source.db.prepare(
        "UPDATE replica_schema_versions SET schema_revision=? WHERE profile_hash=?"
      );
      setRevision.run(3, middle.hash);
      const conflict = await publishReplicaRollup(
        provider,
        await prepareReplicaRollupSource(store, 3)
      );
      await expect(install()).rejects.toThrow("REPLICA_SCHEMA_HISTORY_INVALID");
      expect(target.db.prepare("SELECT * FROM entries").all()).toEqual([]);
      provider.values.delete(
        `${replicaRollupObjectRoot(conflict.manifest)}manifests/${conflict.id}.json`
      );
      setRevision.run(2, middle.hash);
      await publishReplicaRollup(provider, await prepareReplicaRollupSource(store, 3));
      joined = await install();
      joined.close({ keepDatabase: true });
      joined = await ReplicaStore.open(
        target,
        recipient,
        policies,
        undefined,
        undefined,
        {},
        {
          ...options,
          initialization: "resume",
          previousProfiles: [initial],
        }
      );
      expect(target.db.prepare("SELECT title,extra FROM entries").all()).toEqual([
        { title: "mid", extra: "retained" },
      ]);
      expect(joined.peerPosition().settled).toBe(true);
      expect(joined.publicationCheckpointSource().header).toEqual(
        store.publicationCheckpointSource().header
      );
    } finally {
      await sync.stop();
      joined?.close({ keepDatabase: true });
      store.close({ keepDatabase: true });
      source.close();
      target.close();
    }
  });

for (const platform of ["node", "wasm"] as const)
  it(`${platform}滚动原包携带实际使用的中间规则原件，空目标冷恢复后继续接纳旧端增量`, async () => {
    const runtime = platform === "wasm" ? await WasmReplicaRuntime.create() : undefined;
    const drivers = Array.from({ length: 3 }, () =>
      runtime ? runtime.open() : new ReplicaDriver()
    );
    const [current, middle, target] = drivers;
    if (!current || !middle || !target) throw new Error("隔离端缺失");
    const base = "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)";
    for (const driver of drivers) driver.db.exec(base);
    const policies = { entries: {} },
      options = { protocolEpoch: 1, compatibleReadEpochs: [] },
      configuration = {
        source: `rollup-schema-closure-${platform}`,
        epoch: "epoch",
        actor: "current",
      };
    let newer = await ReplicaStore.open(
      current,
      configuration,
      policies,
      undefined,
      undefined,
      {},
      options
    );
    const previous = newer.profile,
      checkpoint = newer.checkpoint();
    let older = await ReplicaStore.open(
      middle,
      { ...configuration, actor: "middle" },
      policies,
      checkpoint,
      undefined,
      {},
      options
    );
    newer.close({ keepDatabase: true });
    older.close({ keepDatabase: true });
    middle.db.exec("ALTER TABLE entries ADD COLUMN payload BLOB");
    const added =
      "ALTER TABLE entries ADD COLUMN payload BLOB;ALTER TABLE entries ADD COLUMN flag TEXT NOT NULL DEFAULT 'current'";
    current.db.exec(added);
    target.db.exec(added);
    const resumed = { ...options, previousProfiles: [previous], initialization: "resume" as const };
    newer = await ReplicaStore.open(
      current,
      configuration,
      policies,
      undefined,
      undefined,
      {},
      resumed
    );
    older = await ReplicaStore.open(
      middle,
      { ...configuration, actor: "middle" },
      policies,
      undefined,
      undefined,
      {},
      resumed
    );
    const provider = objects(),
      sync = new AutomaticReplicaSync(newer, provider, 3, 600000, undefined, {
        schemaRevision: 1,
        profile: previous.hash,
      });
    let joined: ReplicaStore | undefined;
    try {
      older.write(db => db.exec("INSERT INTO entries(title,payload)VALUES('中间原包',x'00FF80')"));
      const material = await older.schemaMaterial();
      newer.acceptSchema({
        protocolEpoch: 1,
        schemaRevision: 2,
        profileHash: older.profile.hash,
        material,
      });
      for (const bytes of older.frames()) await newer.receive(bytes);
      newer.reconcile();
      newer.write(db => db.exec("UPDATE entries SET flag='当前端专属'"));
      await sync.start();
      await sync.stop();
      const rollup = await publishReplicaRollup(
        provider,
        await prepareReplicaRollupSource(newer, 3)
      );
      joined = await importReplicaRollup({
        driver: target,
        configuration: { ...configuration, actor: "joined" },
        policies,
        options: { ...options, previousProfiles: [previous] },
        schemaRevision: 4,
        rollup,
      });
      expect(
        target.db.prepare("SELECT title,hex(payload) AS payload,flag FROM entries").all()
      ).toEqual([{ title: "中间原包", payload: "00FF80", flag: "当前端专属" }]);
      expect(
        target.db
          .prepare(
            "SELECT profile_hash,protocol_epoch,schema_revision,hex(material) AS material FROM replica_schema_versions ORDER BY profile_hash"
          )
          .all()
      ).toEqual(
        current.db
          .prepare(
            "SELECT profile_hash,protocol_epoch,schema_revision,hex(material) AS material FROM replica_schema_versions ORDER BY profile_hash"
          )
          .all()
      );
      joined.close({ keepDatabase: true });
      joined = await ReplicaStore.open(
        target,
        { ...configuration, actor: "joined" },
        policies,
        undefined,
        undefined,
        {},
        resumed
      );
      older.write(db => db.exec("UPDATE entries SET title='续接中间原包'"));
      for (const bytes of older.frames()) await joined.receive(bytes);
      joined.reconcile();
      expect(
        target.db.prepare("SELECT title,hex(payload) AS payload,flag FROM entries").all()
      ).toEqual([{ title: "续接中间原包", payload: "00FF80", flag: "当前端专属" }]);
      expect(joined.peerPosition().settled).toBe(true);
      const packets = new Map<string, string>();
      for (const driver of [current, middle])
        for (const row of driver.db
          .prepare("SELECT id,hex(payload) AS bytes FROM replica_events")
          .all() as { id: string; bytes: string }[])
          packets.set(row.id, row.bytes);
      expect(
        target.db.prepare("SELECT id,hex(payload) AS bytes FROM replica_events ORDER BY id").all()
      ).toEqual(
        [...packets]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([id, bytes]) => ({ id, bytes }))
      );
      expect(
        middle.db.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").all()
      ).toEqual([{ event_id: "middle#1" }, { event_id: "middle#2" }]);
      expect(target.db.pragma("foreign_key_check")).toEqual([]);
      const directory = resolve(
        process.env.TAU_REPLICA_EVAL_ARTIFACTS ?? "../../output/replica-business",
        "rollup-schema",
        randomUUID()
      );
      mkdirSync(directory, { recursive: true });
      for (const [name, driver] of [
        ["source", current],
        ["middle", middle],
        ["joined", target],
      ] as const)
        writeFileSync(resolve(directory, `${name}.db`), standaloneImage(driver.db.serialize()));
      writeFileSync(resolve(directory, "manifest.json"), JSON.stringify(rollup.manifest, null, 2));
      console.log(`[rollup-schema] ${directory}`);
    } finally {
      await sync.stop();
      newer.close({ keepDatabase: true });
      older.close({ keepDatabase: true });
      joined?.close({ keepDatabase: true });
      for (const driver of drivers) driver.close();
    }
  });

for (const epoch of [1])
  for (const grouped of [false, true])
    it(`epoch ${epoch} ${grouped ? "发布组" : "单事务"}唯一约束裁决推进水位，滚动恢复后迟到原包可让落选附件成为当前引用`, async () => {
      const wasm = await WasmReplicaRuntime.create();
      const drivers = [
        grouped ? wasm.open() : new ReplicaDriver(),
        new ReplicaDriver(),
        new ReplicaDriver(),
        grouped ? new ReplicaDriver() : wasm.open(),
      ];
      for (const driver of drivers)
        driver.db.exec(
          "CREATE TABLE assets(id TEXT PRIMARY KEY NOT NULL);CREATE TABLE slots(id TEXT PRIMARY KEY NOT NULL,lane TEXT NOT NULL UNIQUE,alias TEXT NOT NULL UNIQUE,asset TEXT REFERENCES assets(id),payload TEXT)"
        );
      drivers[0]!.db.exec("INSERT INTO assets VALUES('left'),('right')");
      const configuration = { source: "constraint-rollup", epoch: "e", actor: "a" };
      const options = {
        protocolEpoch: epoch,
        localRoots: { read: () => ({ complete: true, roots: [] }) },
      };
      const peers: ReplicaStore[] = [];
      try {
        const a = await ReplicaStore.open(
          drivers[0]!,
          configuration,
          {},
          undefined,
          undefined,
          {},
          options
        );
        peers.push(a);
        const checkpoint = a.checkpoint();
        for (const [index, actor] of ["b", "0"].entries())
          peers.push(
            await ReplicaStore.open(
              drivers[index + 1]!,
              { ...configuration, actor },
              {},
              checkpoint,
              undefined,
              {},
              options
            )
          );
        const b = peers[1]!,
          early = peers[2]!;
        a.write(db =>
          db.exec(
            "INSERT INTO slots(id,lane,alias,asset) VALUES('winner','main','unique-a','left')"
          )
        );
        const payload = true ? "\uFEFF" + "大".repeat(800000) + "\0" : "legacy";
        const expectedHash = createHash("sha256").update(payload).digest("hex");
        b.write(db =>
          db.prepare("INSERT INTO slots VALUES('loser','main','unique-b','right',?)").run(payload)
        );
        if (true)
          for (const row of b.driver.db
            .prepare("SELECT kind,lower(hex(hash)) AS hash,bytes FROM replica_field_objects")
            .all() as { kind: "roots" | "pages" | "chunks"; hash: string; bytes: Uint8Array }[])
            a.writeFieldObject(row.kind, row.hash, row.bytes);
        early.write(db =>
          db.exec(
            "INSERT INTO slots(id,lane,alias,asset) VALUES('earlier','spare','unique-a',NULL)"
          )
        );
        const original = b.frames()[0]!;
        const frame = grouped
          ? wrapReplicaPublicationFrame(original, canonicalJson({ id: "group-b", events: ["b#1"] }))
          : original;
        expect(await a.receive(frame)).toBe("known");
        a.reconcile();
        expect(a.outcomes()).toContainEqual(
          expect.objectContaining({
            event: "b#1",
            status: "conflict",
            reason: "SQLITE_CONSTRAINT_UNIQUE",
          })
        );
        expect(a.peerPosition()).toMatchObject({ settled: true, applied: { a: "1", b: "1" } });
        const assertProtected = (store: ReplicaStore) => {
          const roots = store.retentionRoots("assets");
          expect(roots.complete).toBe(true);
          const values = roots.roots.map(ref => store.logicalRow(ref)?.fields.id?.value);
          expect(values).toContainEqual({
            kind: "values",
            values: [{ kind: "text", value: "right" }],
          });
        };
        assertProtected(a);
        a.receivePeer(
          a.preparePeerWatermark({ schemaRevision: 1, now: 1, publishedSequence: "1" })
        );
        const rollup = await publishReplicaRollup(
          objects(),
          await prepareReplicaRollupSource(a, 1)
        );
        const joined = await importReplicaRollup({
          driver: drivers[3]!,
          configuration: { ...configuration, actor: "new" },
          policies: {},
          options,
          schemaRevision: 1,
          rollup,
        });
        peers.push(joined);
        expect(joined.outcomes()).toEqual(a.outcomes());
        expect(joined.frames().map(bytesHash)).toContain(bytesHash(frame));
        assertProtected(joined);
        for (const store of [a, joined]) {
          expect(await store.receive(early.frames()[0]!)).toBe("known");
          store.reconcile();
          expect(
            store.driver.db.prepare("SELECT asset FROM slots WHERE lane='main'").pluck().get()
          ).toBe("right");
          const bytes = store.driver.db
            .prepare("SELECT CAST(payload AS BLOB) FROM slots WHERE lane='main'")
            .pluck()
            .get() as Uint8Array;
          expect(createHash("sha256").update(bytes).digest("hex")).toBe(expectedHash);
          expect(store.peerPosition().settled).toBe(true);
        }
      } finally {
        for (const store of peers) store.close();
        for (const driver of drivers) if (driver.db.open) driver.close();
      }
    });

it("第一代协议 大字段缺页后继续收独立事件并在缺页到齐后推进水位，原基线闭包可重建", async () => {
  const cloud = objects();
  const options = { protocolEpoch: 1, compatibleReadEpochs: [] },
    policies = { entries: {} };
  const scope = { source: "large-field-test", epoch: "main", actor: "writer" };
  const schema = "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL)";
  const da = new ReplicaDriver(),
    db = new ReplicaDriver(),
    dc = new ReplicaDriver();
  for (const d of [da, db, dc]) d.db.exec(schema);
  da.db.prepare("INSERT INTO entries(title) VALUES(?)").run("seed-" + "L".repeat(17 * 1024 * 1024));
  const a = await ReplicaStore.open(da, scope, policies, undefined, undefined, {}, options);
  const syncA = new AutomaticReplicaSync(a, cloud, 1, 600000);
  let b: ReplicaStore | undefined,
    c: ReplicaStore | undefined,
    syncB: AutomaticReplicaSync | undefined,
    syncC: AutomaticReplicaSync | undefined;
  try {
    await syncA.start();
    await syncA.stop();
    const origin = {
      sourceId: scope.source,
      epoch: scope.epoch,
      profileHash: a.profile.hash,
      schemaRevision: 1,
    };
    const checkpoint = async () => {
      const material = await readReplicaJoinSource(cloud, origin, a.profile, 1, 1);
      if ("rollup" in material) throw Error("unexpected archive");
      return material;
    };
    b = await ReplicaStore.open(
      db,
      { ...scope, actor: "reader" },
      policies,
      await checkpoint(),
      undefined,
      {},
      options
    );
    c = await ReplicaStore.open(
      dc,
      { ...scope, actor: "independent" },
      policies,
      await checkpoint(),
      undefined,
      {},
      options
    );
    expect(db.db.prepare("SELECT length(title) AS n FROM entries").pluck().get()).toBe(
      BigInt(17 * 1024 * 1024 + 5)
    );
    const baselineChunk = [...cloud.values].find(([name]) => name.includes("/fields/chunks/"))!;
    cloud.values.delete(baselineChunk[0]);
    const reopened = new AutomaticReplicaSync(a, cloud, 1, 600000);
    try {
      await reopened.start();
    } finally {
      await reopened.stop();
    }
    expect(bytesHash(cloud.values.get(baselineChunk[0])!)).toBe(bytesHash(baselineChunk[1]));
    cloud.puts.length = 0;
    const text = "🙂".repeat(270000) + "last";
    a.write(d => d.prepare("INSERT INTO entries(title) VALUES(?)").run(text));
    await syncA.start();
    await syncA.stop();
    const event = cloud.puts.findIndex(name => name.includes("/epoch-1/events/"));
    const root = cloud.puts.findIndex(name => name.includes("/fields/roots/"));
    expect(root).toBeGreaterThan(cloud.puts.findIndex(name => name.includes("/fields/chunks/")));
    expect(event).toBeGreaterThan(root);
    const missing = cloud.puts.find(name => name.includes("/fields/chunks/"))!;
    const bytes = cloud.values.get(missing)!;
    cloud.values.delete(missing);
    c.write(d => d.exec("INSERT INTO entries(title)VALUES('independent')"));
    syncC = new AutomaticReplicaSync(c, cloud, 1, 600000);
    await syncC.start();
    await syncC.stop();
    const firstFrame = cloud.puts[event]!;
    const independentFrame = cloud.puts.find(
      name => name.includes("/epoch-1/events/") && name !== firstFrame
    )!;
    let failOnce = true;
    const cursors: (string | undefined)[] = [];
    syncB = new AutomaticReplicaSync(
      b,
      {
        ...cloud,
        async changes(_, cursor) {
          cursors.push(cursor);
          if (cursor === undefined) return { names: [firstFrame], cursor: "first", hasMore: true };
          if (cursor === "first")
            return { names: [independentFrame], cursor: "second", hasMore: true };
          if (cursor === "second" && failOnce) {
            failOnce = false;
            throw Error("connection interrupted");
          }
          return { names: [], cursor: "end", hasMore: false };
        },
      },
      1,
      600000
    );
    await expect(syncB.start()).rejects.toThrow("connection interrupted");
    await syncB.flush();
    expect(cursors.filter(cursor => cursor === undefined)).toHaveLength(2);
    expect(syncB.status.phase).toBe("waiting");
    expect(
      db.db.prepare("SELECT count(*) FROM entries WHERE title='independent'").pluck().get()
    ).toBe(1n);
    expect(db.db.prepare("SELECT count(*) FROM entries WHERE title=?").pluck().get(text)).toBe(0n);
    expect(b.peerPosition().applied.writer).toBeUndefined();
    cloud.values.set(missing, bytes);
    await syncB.flush();
    expect(db.db.prepare("SELECT count(*) FROM entries WHERE title=?").pluck().get(text)).toBe(1n);
    expect(b.peerPosition().applied.writer).toBe("1");
  } finally {
    await syncA.stop();
    await syncB?.stop();
    await syncC?.stop();
    a.close();
    if (b) b.close();
    else db.close();
    if (c) c.close();
    else dc.close();
  }
}, 120000);

for (const epoch of [1])
  it(`epoch ${epoch} 的大字段滚动原件可导入 epoch 1 并完整重放，旧回执无权裁剪新轨道`, async () => {
    const provider = objects();
    const wasm = await WasmReplicaRuntime.create();
    const primary = new ReplicaDriver(),
      target = wasm.open();
    const sql = "CREATE TABLE entries(id TEXT PRIMARY KEY NOT NULL,payload BLOB NOT NULL)";
    for (const driver of [primary, target]) driver.db.exec(sql);
    const before = Buffer.alloc(1100000, 0x25),
      after = Buffer.alloc(1200000, 0x91);
    primary.db.prepare("INSERT INTO entries VALUES('article',?)").run(before);
    const a = await ReplicaStore.open(
      primary,
      { source: "field-archive", epoch: "scope", actor: "a" },
      {},
      undefined,
      undefined,
      {},
      { protocolEpoch: epoch, compatibleReadEpochs: [] }
    );
    let b: ReplicaStore | undefined;
    try {
      a.write(db => db.prepare("UPDATE entries SET payload=?").run(after));
      const original = a.frames()[0]!;
      a.receivePeer(a.preparePeerWatermark({ schemaRevision: 1, publishedSequence: "1", now: 1 }));
      const rollup = await publishReplicaRollup(provider, await prepareReplicaRollupSource(a, 1));
      b = await importReplicaRollup({
        driver: target,
        configuration: { ...a.configuration, actor: "b" },
        policies: {},
        options: { protocolEpoch: 1, compatibleReadEpochs: [] },
        schemaRevision: 1,
        rollup,
      });
      expect(b.protocolEpoch).toBe(1);
      expect(b.frames().map(bytesHash)).toContain(bytesHash(original));
      expect(
        bytesHash(target.db.prepare("SELECT payload FROM entries").pluck().get() as Uint8Array)
      ).toBe(bytesHash(after));
      expect(b.checkpoint().rows).toEqual(a.checkpoint().rows);
      expect(b.rollupReceipt()?.id).toBe(rollup.id);
      b.assertOriginalReplay();
    } finally {
      b?.close();
      if (target.db.open) target.close();
      a.close();
    }
  });

it("旧大字段被覆盖后，裁剪仍须重验它的远端分片；修复后只删除原事件和基线页", async () => {
  const storage = objects(),
    attempts: string[][] = [];
  let failDelete = true;
  const provider = {
    ...storage,
    async deleteObjects(names: readonly string[]) {
      attempts.push([...names]);
      if (failDelete) {
        failDelete = false;
        throw Error("interrupted before delete");
      }
      for (const name of names) storage.values.delete(name);
      return { deleted: names };
    },
  };
  const d = new ReplicaDriver();
  d.db.exec(
    "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT);INSERT INTO entries(title)VALUES('seed')"
  );
  const scope = { source: "field-prune", epoch: "epoch", actor: "a" },
    options = { protocolEpoch: 1, compatibleReadEpochs: [] },
    policies = { entries: {} };
  const a = await ReplicaStore.open(d, scope, policies, undefined, undefined, {}, options);
  const sync = new AutomaticReplicaSync(a, provider, 1, 600000);
  try {
    a.write(db => db.prepare("UPDATE entries SET title=?").run("X".repeat(1024 * 1024 + 12)));
    a.write(db => db.exec("UPDATE entries SET title='short'"));
    await sync.start();
    await sync.stop();
    const rollup = await publishReplicaRollup(provider, await prepareReplicaRollupSource(a, 1));
    await receiveReplicaRollup(a, rollup, 1);
    await sync.start();
    await sync.stop();
    expect(rollup.manifest.fieldRoots?.length).toBe(1);
    const maintenance = new ReplicaRollupMaintenance(
      a,
      provider,
      1,
      policies,
      options,
      check => openDesktopReplicaRollupSnapshot(a, policies, options, check),
      { events: 5000, bytes: 32 * 1024 * 1024, intervalMs: 0 }
    );
    const context = {
      generation: 1,
      dataRoot: sync.dataRoot,
      eventRoots: [sync.eventsRoot],
      check: () => {},
      peers: async () => a.peerView(),
    };
    await maintenance.run(context);
    expect(attempts.length).toBeGreaterThan(0);
    const before = attempts.length;
    const [missing, original] = [...storage.values].find(([name]) =>
      name.includes("/fields/chunks/")
    )!;
    storage.values.delete(missing);
    await maintenance.run(context);
    expect(attempts.length).toBe(before);
    storage.values.set(missing, original);
    await maintenance.run(context);
    expect(attempts.length).toBeGreaterThan(before);
    expect(attempts.flat().some(name => name.includes("/fields/"))).toBe(false);
  } finally {
    await sync.stop();
    a.close();
  }
});

it("同一字段根被重复引用超出行预算时，加入端只读根清单并拒绝下载分片", async () => {
  const mb = 1024 * 1024,
    encode = (v: unknown) => new TextEncoder().encode(canonicalJson(v));
  const manifest = encode([
    "tau.field@1",
    "canonical-field-json@1",
    String(64 * mb),
    "1".repeat(64),
    [["64", "2".repeat(64)]],
  ]);
  const hash = bytesHash(manifest),
    root = "fixture/data/epoch-1/fields/roots/" + hash + ".bin";
  const frame = encode({
    ref: { table: "entries" },
    fields: Object.fromEntries(
      ["a", "b", "c", "d", "e"].map(key => [key, { value: { $tauField: hash } }])
    ),
  });
  const reads: string[] = [];
  await expect(
    receiveReplicaCheckpointRow(
      {
        async get(name) {
          reads.push(name);
          return name === root ? manifest : undefined;
        },
      },
      "fixture/",
      frame
    )
  ).rejects.toThrow("REPLICA_FIELD_INVALID");
  expect(reads).toEqual([root]);
});
