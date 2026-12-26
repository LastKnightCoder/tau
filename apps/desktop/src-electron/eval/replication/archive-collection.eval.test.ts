// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { collectReplicaArchive } from "@tau/database-replication/archive-collection";
import { desktopReplicaArchive } from "../../main/modules/database-replication/rollup-process";
import { buildReplicaArchive } from "@tau/database-replication/archive-baseline";
import {
  readReplicaArchive,
  runReplicaArchive,
  type ReplicaArchiveState,
  type ReplicaArchiveTask,
} from "@tau/database-replication/archive-coordinator";
import { inspectArchiveProgress } from "@tau/database-replication/archive-progress";
import { resumeReplicaArchive } from "@tau/database-replication/archive-resume";
import { HttpReplicaProvider } from "@tau/database-replication/http-provider";
import { importReplicaRollup } from "@tau/database-replication/rollup-import";
import { readReplicaJoinSource } from "@tau/database-replication/rollup-join";
import {
  AutomaticReplicaSync,
  bytesHash,
  libraryObjectRoot,
} from "@tau/database-replication/transport";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { canonicalJson, encodeReplicaPeerRecord } from "@tau/db-schema/replication";
import { startLocalReplicaRelay } from "../../main/modules/database-replication/local-relay";
import { peer, policies, schema } from "./fixture";

const options = { protocolEpoch: 1, compatibleReadEpochs: [] };
const check = () => undefined;
async function archiveTarget(
  onTestFinished: (cleanup: () => Promise<void>) => void,
  allowCollection = true
) {
  const directory = mkdtempSync(join(tmpdir(), "tau-archive-collection-"));
  const database = join(directory, "relay.db");
  const writer = await peer(undefined, ":memory:", "desktop", {
    storeOptions: options,
    initialize: db => db.exec("INSERT INTO opaque(bits) VALUES(x'AAFF')"),
  });
  const checkpoint = writer.checkpoint();
  const slow = await peer(checkpoint, ":memory:", "phone", { storeOptions: options });
  const { source, epoch, profile, id } = checkpoint;
  const scope = { source, epoch, profile, checkpoint: id, protocolEpoch: 1, schemaRevision: 1 };
  const members = ["desktop", "phone"];
  const tokens: Record<string, string> = {
    desktop: randomUUID(),
    phone: randomUUID(),
    new: randomUUID(),
  };
  const open = () =>
    startLocalReplicaRelay({
      database,
      archive: { scope, members, tokens, since: 1, allowCollection },
    });
  let relay = await open();
  const connect = (actor: string, token = tokens[actor]) =>
    new HttpReplicaProvider(relay.url, relay.token, { archive: { actor, token } });
  const db = new Database(database);
  const owner = connect("desktop");
  const sync = new AutomaticReplicaSync(writer, owner, 1, 60000);
  const phone = new AutomaticReplicaSync(slow, connect("phone"), 1, 60000);
  onTestFinished(async () => {
    await Promise.all([sync.stop(), phone.stop()]);
    writer.close();
    slow.close();
    db.close();
    await relay.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const inventory = () =>
    new Map(
      db
        .prepare("SELECT name,length(bytes) AS size FROM objects ORDER BY name")
        .all()
        .map(row => {
          const { name, size } = row as { name: string; size: number };
          return [name, size] as const;
        })
    );
  const read = async () => {
    const state = await readReplicaArchive(connect("desktop"), scope);
    if (!state) throw new Error("受控目标未返回归档状态");
    return state;
  };
  const request = (state: ReplicaArchiveState) => ({
    command: "collect" as const,
    scope,
    target: state.target,
    root: state.parent,
    revision: state.revision,
  });
  const stage = (state: ReplicaArchiveState, actor: string, sequence: string, frame: string) => ({
    command: "stage" as const,
    scope,
    actor,
    sequence,
    frame,
    target: state.target,
    parent: state.parent,
    revision: state.revision,
  });
  const archive = async (before?: (task: ReplicaArchiveTask) => Promise<void>) => {
    const root = await runReplicaArchive({
      scope,
      provider: owner,
      actor: "desktop",
      check,
      now: () => Date.now() + 31 * 86400000,
      inspect: async state => ({
        candidate: (await inspectArchiveProgress(writer)).candidate,
        bytes: 0,
        members: state.members,
      }),
      build: async task => {
        await before?.(task);
        return buildReplicaArchive({
          store: writer,
          task,
          provider: owner,
          schemaRevision: 1,
          policies,
          options,
          check,
        });
      },
    });
    if (!root) throw new Error("未能发布有效基线");
    const state = await read();
    expect(state.parent).toBe(root);
    expect(state.reclaimed).toBe(false);
    return state;
  };
  const restart = async () => {
    await Promise.all([sync.stop(), phone.stop()]);
    await relay.close();
    relay = await open();
  };
  const edit = (body: string) =>
    writer.write(db => db.prepare("UPDATE notes SET body=?").run(body));
  const root = libraryObjectRoot(source, epoch);
  writer.write(db =>
    db
      .prepare("INSERT INTO notes(title,body)VALUES('sample',?)")
      .run("x".repeat(1024 * 1024) + "old")
  );
  edit("at cut");
  await sync.start();
  await phone.start();
  await phone.stop();
  await sync.flush();
  expect(slow.peerPosition().applied.desktop).toBe("2");
  edit("x".repeat(1024 * 1024) + "tail");
  await sync.flush();
  const hashes = writer.frames().map(bytesHash);
  const frames = hashes.map(hash => sync.eventsRoot + hash + ".bin");
  return {
    connect,
    db,
    read,
    request,
    stage,
    inventory,
    archive,
    restart,
    edit,
    scope,
    owner,
    sync,
    writer,
    phone,
    slow,
    root,
    frames,
    hashes,
  };
}

it("错误授权、缺失归档页或删除中断均不允许回收，重开后并发重试只释放一次", async ({
  onTestFinished,
}) => {
  const f = await archiveTarget(onTestFinished);
  const state = await f.archive();
  const command = f.request(state);
  const inventory = f.inventory();
  const collect = () => f.owner.archive?.(command);
  await expect(f.connect("new").archive?.(command)).rejects.toThrow();
  await expect(f.connect("desktop", randomUUID()).archive?.(command)).rejects.toThrow();
  await expect(f.owner.archive?.({ ...command, target: "f".repeat(64) })).rejects.toThrow();
  await expect(f.owner.archive?.({ ...command, root: "a".repeat(64) })).rejects.toThrow();
  await expect(f.owner.archive?.({ ...command, revision: state.revision + 1 })).rejects.toThrow();
  expect(f.inventory()).toEqual(inventory);
  const page = [...inventory.keys()].find(name => name.includes("/archive-v1/pages/"));
  if (!page) throw new Error("正式根未包含实体页");
  const latest = f.writer.peerView().devices.find(device => device.current)?.watermark;
  if (!latest) throw new Error("未取得当前设备最新水位");
  const marker =
    f.root +
    "peers/" +
    bytesHash(Buffer.from(latest.actor)) +
    "/" +
    bytesHash(encodeReplicaPeerRecord(latest)) +
    ".json";
  for (const name of [page, f.frames[2], marker]) {
    const original = await f.owner.get(name);
    if (!original) throw new Error("未取得用于中断验证的原件");
    f.db.prepare("DELETE FROM object_changes WHERE name=?").run(name);
    f.db.prepare("DELETE FROM objects WHERE name=?").run(name);
    await expect(collect(), name).rejects.toThrow();
    expect((await f.read()).reclaimed).toBe(false);
    f.db.prepare("INSERT INTO objects VALUES(?,?,?)").run(name, bytesHash(original), original);
    f.db.prepare("INSERT INTO object_changes(name) VALUES(?)").run(name);
    expect(f.inventory()).toEqual(inventory);
  }
  f.db.exec(`CREATE TRIGGER interrupt_archive_delete AFTER DELETE ON objects
 BEGIN SELECT RAISE(ABORT,'collection interrupted'); END`);
  await expect(collect()).rejects.toThrow();
  expect(f.inventory()).toEqual(inventory);
  expect((await f.read()).reclaimed).toBe(false);
  f.db.exec("DROP TRIGGER interrupt_archive_delete");
  const results = await Promise.all([collect(), f.connect("phone").archive?.(command)]);
  const after = f.inventory();
  const removed = [...inventory].filter(([name]) => !after.has(name));
  expect(removed.length).toBeGreaterThan(0);
  expect(results).toEqual(
    expect.arrayContaining([
      { deleted: removed.length, bytes: removed.reduce((sum, [, size]) => sum + size, 0) },
      { deleted: 0, bytes: 0 },
    ])
  );
  expect((await f.read()).reclaimed).toBe(true);
  await f.restart();
  expect(await f.connect("desktop").archive?.(command)).toEqual({ deleted: 0, bytes: 0 });
  expect(f.inventory()).toEqual(after);
});

it("禁删中继不签发回收结果，也不影响新编辑与旧起点设备接收", async ({ onTestFinished }) => {
  const f = await archiveTarget(onTestFinished, false);
  const state = await f.archive();
  const before = f.inventory();
  await expect(f.owner.archive?.(f.request(state))).rejects.toThrow("REPLICA_DELETE_FORBIDDEN");
  expect(f.inventory()).toEqual(before);
  await f.sync.stop();
  expect(await resumeReplicaArchive({ store: f.writer, state, provider: f.owner, check })).toBe(
    true
  );
  expect(await collectReplicaArchive({ store: f.writer, state, check })).toBe(true);
  const auto = new AutomaticReplicaSync(
    f.writer,
    f.owner,
    1,
    60000,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    "idle",
    desktopReplicaArchive(f.writer, f.owner, policies, 1)
  );
  const cold = new AutomaticReplicaSync(f.slow, f.connect("phone"), 1, 60000);
  try {
    await auto.start();
    await vi.waitFor(() =>
      expect(auto.status).toMatchObject({ phase: "idle", deleteForbidden: true })
    );
    f.edit("after refusal");
    await auto.flush();
    await cold.start();
    expect(f.slow.driver.db.prepare("SELECT body FROM notes").pluck().get()).toBe("after refusal");
    expect((await f.read()).reclaimed).toBe(false);
    const after = f.inventory();
    for (const [name, size] of before) expect(after.get(name)).toBe(size);
  } finally {
    await Promise.all([auto.stop(), cold.stop()]);
  }
});

it("在途上传、同一设备重新登记及成员新增均会阻止旧授权清理", async ({ onTestFinished }) => {
  const f = await archiveTarget(onTestFinished);
  const state = await f.archive();
  const command = f.request(state);
  f.edit("p".repeat(1024 * 1024) + "pending");
  const frame = f.writer.frames().at(-1);
  if (!frame) throw new Error("未生成新原件");
  const staged = bytesHash(frame);
  const upload = f.stage(state, "desktop", "4", staged);
  await expect(f.connect("phone").archive?.(upload)).rejects.toThrow();
  await f.owner.archive?.(upload);
  const inventory = f.inventory();
  await expect(f.owner.archive?.(command)).rejects.toThrow();
  expect(f.inventory()).toEqual(inventory);
  await f.sync.flush();
  expect(await f.owner.get(f.sync.eventsRoot + staged + ".bin")).toEqual(frame);
  const registration = {
    command: "register" as const,
    scope: f.scope,
    pin: { target: state.target, root: state.parent },
  };
  await f.connect("phone").archive?.(registration);
  const held = await f.read();
  expect(held.blocked).toBe(true);
  await expect(f.owner.archive?.(f.request(held))).rejects.toThrow();
  const phone = new AutomaticReplicaSync(f.slow, f.connect("phone"), 1, 60000);
  try {
    await phone.start();
    await phone.flush();
    expect((await f.read()).blocked).not.toBe(true);
  } finally {
    await phone.stop();
  }
  const fresh = await f.read();
  await f.connect("new").archive?.(registration);
  const expanded = await f.read();
  expect(expanded.revision).toBeGreaterThan(fresh.revision);
  expect(expanded.members).toContain("new");
  await expect(f.owner.archive?.(f.request(fresh))).rejects.toThrow();
  await expect(f.owner.archive?.(f.request(expanded))).rejects.toThrow();
  expect((await f.read()).reclaimed).toBe(false);
  for (const key of f.frames) expect(f.inventory().has(key)).toBe(true);
});

it("移除有在途材料的设备后旧请求失效，当前设备回收仍保留退役证据", async ({ onTestFinished }) => {
  const f = await archiveTarget(onTestFinished);
  const first = await f.archive();
  f.slow.write(db => db.exec("INSERT INTO folders(title) VALUES('never published')"));
  const pending = f.slow.frames().find(frame => !f.hashes.includes(bytesHash(frame)));
  if (!pending) throw new Error("手机缺少未发原件");
  const phone = f.connect("phone");
  const stage = f.stage(first, "phone", "1", bytesHash(pending));
  await phone.archive?.(stage);
  await expect(f.owner.archive?.(f.request(first))).rejects.toThrow();
  await f.sync.retireDevice("phone");
  const current = await f.read();
  expect(current.members).toEqual(["desktop"]);
  const digest = f.writer.peerView().retirementDigests?.[0];
  if (!digest) throw new Error("未取得退役声明");
  await expect(phone.archive?.(stage)).rejects.toThrow();
  await expect(phone.archive?.(f.request(current))).rejects.toThrow();
  await expect(f.owner.archive?.(f.request(first))).rejects.toThrow();
  await f.owner.archive?.(f.request(current));
  expect((await f.read()).reclaimed).toBe(true);
  const name = f.root + "peers/" + bytesHash(Buffer.from("phone")) + "/" + digest + ".json";
  expect(bytesHash((await f.owner.get(name)) ?? new Uint8Array())).toBe(digest);
  await expect(
    phone.putImmutable(f.sync.eventsRoot + stage.frame + ".bin", pending)
  ).rejects.toThrow();
  expect(await f.owner.get(f.sync.eventsRoot + stage.frame + ".bin")).toBeUndefined();
});

it("回收后旧起点设备可继续发件，下一代只清独占页，空库无需前代即可恢复", async ({
  onTestFinished,
}) => {
  const f = await archiveTarget(onTestFinished);
  const delayed = f.stage(await f.read(), "desktop", "1", f.hashes[0]);
  const orphan = Buffer.from("abandoned upload");
  const unused = f.root + "archive-v1/pages/" + bytesHash(orphan) + ".bin";
  const first = await f.archive(async () => {
    await f.owner.putImmutable(unused, orphan);
  });
  expect(first.covered.desktop).toBe("2");
  const before = f.inventory();
  expect(before.has(unused)).toBe(true);
  const firstKey = f.root + "archive-v1/roots/" + first.parent + ".bin";
  const chunks = [...before.keys()].filter(name => name.includes("/fields/chunks/"));
  const originals = await Promise.all(chunks.map(name => f.owner.get(name)));
  await f.owner.archive?.(f.request(first));
  const cleaned = f.inventory();
  expect(cleaned.has(firstKey)).toBe(true);
  expect(cleaned.has(unused)).toBe(false);
  for (const name of f.frames.slice(0, 2)) expect(cleaned.has(name)).toBe(false);
  expect(cleaned.has(f.frames[2])).toBe(true);
  const parts = [...before.keys()].filter(name => name.includes("/checkpoint-parts/"));
  expect(parts.length).toBeGreaterThan(0);
  for (const name of parts) expect(cleaned.has(name)).toBe(false);
  expect(chunks.some(name => cleaned.has(name))).toBe(true);
  const index = chunks.findIndex(name => !cleaned.has(name));
  const oldChunk = originals[index];
  if (!oldChunk) throw new Error("未移除旧事件独占的大字段块");
  await expect(f.owner.archive?.(delayed)).rejects.toThrow();
  await expect(f.owner.archive?.(f.stage(first, "desktop", "1", f.hashes[0]))).rejects.toThrow();
  await expect(f.owner.putImmutable(chunks[index], oldChunk)).rejects.toThrow();
  const peers = (names: Map<string, number>) =>
    [...names.keys()].filter(name => name.includes("/peers/"));
  expect(peers(cleaned).length).toBeLessThan(peers(before).length);
  const obsolete = peers(before)
    .filter(name => !cleaned.has(name))
    .map(name => name.slice(-69, -5));
  expect(f.slow.knownPeerRecords(obsolete).length).toBeGreaterThan(0);
  expect(
    await resumeReplicaArchive({ store: f.writer, state: first, provider: f.owner, check })
  ).toBe(true);
  f.slow.write(db => db.exec("INSERT INTO folders(title) VALUES('offline')"));
  const provider = f.connect("phone");
  const writes: string[] = [];
  const put = provider.putImmutable.bind(provider);
  provider.putImmutable = async (name, bytes) => {
    writes.push(name);
    await put(name, bytes);
  };
  const cold = new AutomaticReplicaSync(f.slow, provider, 1, 60000);
  try {
    await cold.start();
    await cold.flush();
    expect(f.slow.peerPosition().applied).toMatchObject({ desktop: "3", phone: "1" });
    expect(f.slow.peerView().verified).toBe(true);
    expect(f.slow.driver.db.prepare("SELECT body FROM notes").pluck().get()).toBe(
      "x".repeat(1024 * 1024) + "tail"
    );
    await f.sync.flush();
    expect(f.writer.driver.db.prepare("SELECT title FROM folders").pluck().get()).toBe("offline");
    expect(canonicalJson(f.writer.logicalRows())).toEqual(canonicalJson(f.slow.logicalRows()));
    const afterCold = f.inventory();
    for (const [name] of before)
      if (!cleaned.has(name)) expect(afterCold.has(name), name).toBe(false);
    f.edit("second cut");
    await f.sync.flush();
    await cold.flush();
    await f.sync.flush();
  } finally {
    await cold.stop();
    expect(writes.filter(name => before.has(name) && !cleaned.has(name))).toEqual([]);
  }
  const second = await f.archive(async () => {
    await expect(f.owner.archive?.(f.request(first))).rejects.toThrow();
  });
  await expect(f.owner.archive?.(f.request(first))).rejects.toThrow();
  const secondKey = f.root + "archive-v1/roots/" + second.parent + ".bin";
  const secondBefore = f.inventory();
  expect(secondBefore.has(firstKey)).toBe(true);
  await f.owner.archive?.(f.request(second));
  const secondAfter = f.inventory();
  expect(secondAfter.has(firstKey)).toBe(false);
  expect(secondAfter.has(secondKey)).toBe(true);
  const pages = [...cleaned.keys()].filter(name => name.includes("/archive-v1/pages/"));
  expect(pages.some(name => secondAfter.has(name))).toBe(true);
  expect(pages.some(name => !secondAfter.has(name))).toBe(true);
  const reader = f.connect("new"),
    requests: string[] = [];
  const material = await readReplicaJoinSource(
    {
      archive: reader.archive,
      list: reader.list.bind(reader),
      get: async name => {
        requests.push(name);
        return reader.get(name);
      },
    },
    {
      sourceId: f.scope.source,
      epoch: f.scope.epoch,
      profileHash: f.scope.profile,
      schemaRevision: 1,
      actor: "new",
      archive: { target: second.target, root: second.parent, checkpoint: f.scope.checkpoint },
    },
    f.writer.profile,
    1
  );
  if (!("rollup" in material)) throw new Error("新端未选用正式根");
  const driver = (await WasmReplicaRuntime.create()).open();
  driver.db.exec(schema);
  const joined = await importReplicaRollup({
    driver,
    configuration: { source: f.scope.source, epoch: f.scope.epoch, actor: "new" },
    schemaRevision: 1,
    policies,
    options,
    rollup: material.rollup,
  });
  onTestFinished(() => joined.close());
  expect(requests.every(name => name.startsWith(f.root + "archive-v1/") && name !== firstKey)).toBe(
    true
  );
  joined.assertOriginalReplay();
  expect(joined.replayDiagnostics.events).toBe(0);
  expect(joined.knownEncodings(f.hashes.slice(0, 2))).toEqual([]);
  expect(canonicalJson(joined.logicalRows())).toEqual(canonicalJson(f.writer.logicalRows()));
});
