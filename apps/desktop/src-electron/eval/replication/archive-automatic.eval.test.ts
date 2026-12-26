// @vitest-environment node
import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { PluginReplicaProvider } from "@tau/database-replication/plugin-provider";
import { repairReplicaArchiveInputs } from "@tau/database-replication/archive-repair";
import { readFileSync, writeFileSync } from "node:fs";
import { ReplicaStore } from "@tau/database-replication/store";
import {
  AutomaticReplicaSync,
  bytesHash,
  libraryObjectRoot,
} from "@tau/database-replication/transport";
import { releasedArchiveEngine, startArchiveProvider } from "./archive-provider-fixture";
import { readReplicaArchive } from "@tau/database-replication/archive-coordinator";
import { inspectReplicaArchiveSource } from "@tau/database-replication/archive-inspection";
import { buildReplicaArchive } from "@tau/database-replication/archive-baseline";
import { resumeReplicaArchive } from "@tau/database-replication/archive-resume";
import { collectReplicaArchive } from "@tau/database-replication/archive-collection";
import { ReplicaProviderSession } from "@tau/database-replication/provider-session";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { importReplicaRollup } from "@tau/database-replication/rollup-import";
import { readReplicaJoinSource } from "@tau/database-replication/rollup-join";
import { policies, schema } from "./fixture";

vi.mock("electron", () => ({ app: { getVersion: () => "0.78.4" } }));
const options = { protocolEpoch: 1, compatibleReadEpochs: [] };

async function existingLibrary(
  onTestFinished: (fn: () => Promise<void>) => void,
  withFields = false
) {
  const api = await releasedArchiveEngine(onTestFinished);
  const left = new api.ReplicaDriver(),
    right = (await api.WasmReplicaRuntime.create()).open();
  left.db.exec(schema);
  right.db.exec(schema);
  left.db.exec("INSERT INTO notes(title,body) VALUES('baseline','before')");
  const identity = { source: randomUUID(), epoch: randomUUID() };
  const writer = await api.ReplicaStore.open(
    left,
    { ...identity, actor: "desktop" },
    policies,
    undefined,
    undefined,
    {},
    options
  );
  const checkpoint = writer.checkpoint();
  const phone = await api.ReplicaStore.open(
    right,
    { ...identity, actor: "phone" },
    policies,
    checkpoint,
    undefined,
    {},
    options
  );
  onTestFinished(async () => {
    for (const store of [writer, phone]) if (store.driver.db.open) store.close();
  });
  const scope = {
    ...identity,
    profile: writer.profile.hash,
    checkpoint: checkpoint.id,
    schemaRevision: 1,
    protocolEpoch: 1,
  };
  const server = await startArchiveProvider(scope, onTestFinished, "shared");
  const root = libraryObjectRoot(identity.source, identity.epoch);
  const oldSync = async (
    store: ReplicaStore,
    provider: PluginReplicaProvider,
    maintain = false
  ) => {
    const rollup = maintain
      ? new api.ReplicaRollupMaintenance(
          store,
          provider,
          1,
          policies,
          options,
          check => api.openDesktopReplicaRollupSnapshot(store, policies, options, check),
          { events: 100000, bytes: 1024 ** 3, intervalMs: 0 }
        )
      : undefined;
    const session = new api.AutomaticReplicaSync(
      store,
      provider,
      1,
      600000,
      undefined,
      undefined,
      undefined,
      rollup ? context => rollup.run(context) : undefined
    );
    try {
      await session.start();
      expect(session.status.phase).toBe("idle");
    } finally {
      await session.stop();
    }
  };
  const desktop = await server.connect("desktop", true),
    mobile = await server.connect("phone", true);
  await oldSync(phone, mobile);
  if (withFields)
    writer.write(db =>
      db.prepare("UPDATE notes SET body=?").run("f".repeat(1024 * 1024) + "旧输入")
    );
  writer.write(db => db.exec("UPDATE notes SET body='saved'"));
  await oldSync(writer, desktop);
  const events = root + "data/epoch-1/events/*.bin",
    parts = root + "data/epoch-1/checkpoints/*/checkpoint-parts/*.bin";
  expect(server.files(events).length).toBeGreaterThan(0);
  expect(server.files(parts).length).toBeGreaterThan(0);
  const original = new Map<string, Uint8Array>();
  const data = root + "data/epoch-1/";
  for (const name of await desktop.listAll(data)) {
    if (!/\/(events|checkpoint-parts|fields)\//.test(name)) continue;
    const bytes = await desktop.get(name);
    if (!bytes) throw new Error("旧空间未落地原件");
    original.set(name, bytes);
  }
  const snapshot = await api.buildVerifiedReplicaRollup(writer, desktop, 1, policies, options);
  await api.receiveReplicaRollup(writer, snapshot, 1);
  await oldSync(writer, desktop, true);
  await oldSync(phone, mobile);
  await oldSync(writer, desktop, true);
  expect(server.files(events)).toEqual([]);
  expect(server.files(parts)).toEqual([]);
  expect(phone.driver.db.prepare("SELECT body FROM notes").pluck().get()).toBe("saved");
  return { server, root, scope, writer, phone, oldSync, original, snapshot, checkpoint };
}

it.runIf(process.env.TAU_ARCHIVE_PROVIDER === "1")(
  "旧客户端已裁剪检查点分片和早期原包，仅升级服务仍能沿用原配置双向编辑",
  async ({ onTestFinished }) => {
    const { server, writer, phone, oldSync } = await existingLibrary(onTestFinished);
    phone.write(db => db.exec("INSERT INTO notes(title,body) VALUES('queued','offline')"));
    await server.start();
    const desktop = await server.connect("desktop", true),
      mobile = await server.connect("phone", true);
    writer.write(db => db.exec("UPDATE notes SET body='current' WHERE title='baseline'"));
    await oldSync(writer, desktop);
    await oldSync(phone, mobile);
    await oldSync(writer, desktop);
    expect(phone.logicalRows()).toEqual(writer.logicalRows());
    expect(writer.driver.db.prepare("SELECT body FROM notes ORDER BY title").pluck().all()).toEqual(
      ["current", "offline"]
    );
  },
  90000
);

it.runIf(process.env.TAU_ARCHIVE_PROVIDER === "1")(
  "按已确认的旧快照精确补齐分片和原包，拒绝错库、坏件，重试不混入本机后写",
  async ({ onTestFinished }) => {
    const { server, root, scope, writer, original, snapshot } = await existingLibrary(
      onTestFinished,
      true
    );
    const provider = await server.connect("desktop", true);
    const { driver, configuration } = writer;
    writer.close({ keepDatabase: true });
    const endpoint = await ReplicaStore.open(
      driver,
      configuration,
      policies,
      undefined,
      undefined,
      {},
      { ...options, initialization: "resume" }
    );
    onTestFinished(() => endpoint.close());
    endpoint.write(db => db.exec("UPDATE notes SET body='pending'"));
    const queued = () =>
      driver.db.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").pluck().all();
    const pending = queued();
    expect(pending).toContain("desktop#3");
    const input = {
      provider,
      endpoint,
      scope,
      dataScope: { profile: scope.profile, schemaRevision: scope.schemaRevision },
      check: () => undefined,
    };
    const repair = () => repairReplicaArchiveInputs({ ...input, rollup: snapshot.id });
    const events = () => provider.listAll(root + "data/epoch-1/events/");
    const names = [...original.keys()];
    const oldFrames = names.filter(key => key.includes("/events/")).sort();
    expect(oldFrames).toHaveLength(2);
    const field = names.find(key => key.includes("/fields/chunks/"));
    const page = snapshot.manifest.parts.find(item => item.kind === "frames");
    if (!page || !field) throw new Error("未准备旧大字段和帧页");
    const [path] = server.files(root + "data/epoch-1/rollups/parts/" + page.hash + ".bin");
    const before = readFileSync(path);
    await expect(
      repairReplicaArchiveInputs({
        ...input,
        scope: { ...scope, source: randomUUID() },
        rollup: snapshot.id,
      })
    ).rejects.toThrow();
    expect(await events()).toEqual([]);
    await repairReplicaArchiveInputs(input);
    expect(await events()).toEqual([]);
    for (const name of names.filter(n => n.includes("/checkpoint-parts/")))
      expect(await provider.get(name)).toEqual(original.get(name));
    try {
      const broken = Buffer.alloc(before.length);
      writeFileSync(path, broken);
      await expect(repair()).rejects.toThrow();
      expect(readFileSync(path)).toEqual(broken);
      expect(await events()).toEqual([]);
    } finally {
      writeFileSync(path, before);
    }
    const [chunk] = server.files(field);
    const raw = readFileSync(chunk);
    try {
      const broken = Buffer.alloc(raw.length);
      writeFileSync(chunk, broken);
      await expect(repair()).rejects.toThrow();
      expect(readFileSync(chunk).equals(broken)).toBe(true);
    } finally {
      writeFileSync(chunk, raw);
    }
    await provider.deleteObjects?.([field]);
    expect(await provider.get(field)).toBeUndefined();
    const interrupted = {
      get: provider.get.bind(provider),
      list: provider.list.bind(provider),
      async putImmutable(name: string, body: Uint8Array) {
        await provider.putImmutable(name, body);
        if (oldFrames.includes(name)) throw new Error("lost response");
      },
    };
    await expect(
      repairReplicaArchiveInputs({ ...input, provider: interrupted, rollup: snapshot.id })
    ).rejects.toThrow("lost response");
    expect(await events()).toHaveLength(1);
    await repair();
    expect(await events()).toEqual(oldFrames);
    for (const [name, bytes] of original) {
      const actual = await provider.get(name);
      if (!actual) throw new Error("未补齐既有原件");
      expect(bytesHash(actual)).toBe(bytesHash(bytes));
      expect(Buffer.from(actual).equals(bytes)).toBe(true);
    }
    expect(queued()).toEqual(pending);
    expect(driver.db.prepare("SELECT body FROM notes").pluck().get()).toBe("pending");
  },
  90000
);

it.runIf(process.env.TAU_ARCHIVE_PROVIDER === "1")(
  "原令牌逐端升级自动修复旧归档并接管，回执丢失重开后仍可清理、加入且不影响邻库",
  async ({ onTestFinished }) => {
    const { server, root, scope, writer, phone, oldSync, original, checkpoint } =
      await existingLibrary(onTestFinished, true);
    const { network } = server;
    const upgrade = async (old: ReplicaStore) => {
      const { driver, configuration } = old;
      old.close({ keepDatabase: true });
      const store = await ReplicaStore.open(
        driver,
        configuration,
        policies,
        undefined,
        undefined,
        {},
        { ...options, initialization: "resume" }
      );
      onTestFinished(() => store.close());
      return store;
    };
    const sync = async (
      store: ReplicaStore,
      provider: PluginReplicaProvider | ReplicaProviderSession
    ) => {
      const round = new AutomaticReplicaSync(store, provider, 1, 60000);
      try {
        await round.start();
        expect(round.status.phase).toBe("idle");
      } finally {
        await round.stop();
      }
    };
    const left = await upgrade(writer);
    const first = await server.connect("desktop");
    await sync(left, first);
    expect(first.archive).toBeUndefined();
    const neighbor = { source: randomUUID(), epoch: scope.epoch };
    const path = libraryObjectRoot(neighbor.source, neighbor.epoch) + "still-here.bin";
    const sentinel = Buffer.from("another library");
    await (await server.connect("ordinary", true, neighbor)).putImmutable(path, sentinel);
    phone.write(db => db.exec("INSERT INTO notes(title,body)VALUES('old','from phone')"));
    await server.start();
    const desktop = await server.connect("desktop");
    const prior = await server.connect("phone", true);
    const joining = await server.connect("new");
    left.write(db => db.exec("UPDATE notes SET body='from desktop'"));
    await sync(left, desktop);
    expect(desktop.archive).toBeUndefined();
    expect(network.commands).toContain("enroll");
    await oldSync(phone, prior);
    await sync(left, desktop);
    expect(left.logicalRows()).toEqual(phone.logicalRows());
    expect(desktop.archive).toBeUndefined();
    const right = await upgrade(phone);
    const mobile = await server.connect("phone");
    network.dropActivation = true;
    const upgrading = new AutomaticReplicaSync(right, mobile, 1, 60000);
    const previous = new AutomaticReplicaSync(left, desktop, 1, 60000);
    try {
      await upgrading.start().catch(error => {
        if (!network.dropped) throw error;
      });
      if (!network.dropped)
        await previous.start().catch(error => {
          if (!network.dropped) throw error;
        });
      await vi.waitFor(() => expect(network.dropped).toBe(true), { timeout: 6000 });
    } finally {
      await Promise.all([upgrading.stop(), previous.stop()]);
    }
    expect(network.repairRequested).toBe(true);
    expect(network.probedWithDevice).toBe(false);
    for (const [name, bytes] of original) {
      const restored = await desktop.get(name);
      if (!restored) throw new Error("接管前没有补全旧件");
      expect(Buffer.from(restored).equals(bytes)).toBe(true);
    }
    await expect(joining.guardArchiveJoin?.()).rejects.toThrow("REPLICA_ARCHIVE_INVALID");
    // 更换空间令牌不应让服务把已登记的设备当成另一台机器。
    server.rotateBearer();
    await server.start();
    const sibling = await server.connect("ordinary", true, neighbor);
    expect(await sibling.get(path)).toEqual(new Uint8Array(sentinel));
    const remote = new ReplicaProviderSession(() => server.connect("desktop"));
    const online = await server.connect("phone");
    onTestFinished(() => remote.close());
    await sync(left, remote);
    await sync(right, online);
    const active = await readReplicaArchive(remote, scope);
    if (!active) throw new Error("丢回执重开后未接续已完成的切换");
    expect(active.members).toEqual(["desktop", "phone"]);
    expect(active.committed).toBeUndefined();
    const unseen = (await WasmReplicaRuntime.create()).open();
    unseen.db.exec(schema);
    const offline = await ReplicaStore.open(
      unseen,
      { ...left.configuration, actor: "never-reported" },
      policies,
      checkpoint,
      undefined,
      {},
      options
    );
    onTestFinished(() => offline.close());
    offline.write(db => db.exec("INSERT INTO notes(title,body)VALUES('offline','keep')"));
    const stale = await server.connect("ordinary");
    const sent = network.writes;
    const denied = new AutomaticReplicaSync(offline, stale, 1, 60000);
    try {
      await expect(denied.start()).rejects.toThrow("REPLICA_ARCHIVE_DEVICE_UNREGISTERED");
      expect(denied.status.phase).toBe("error");
      expect(denied.status.error).toContain("REPLICA_ARCHIVE_DEVICE_UNREGISTERED");
      expect(denied.status.retryAt).toBeUndefined();
      offline.write(db => db.exec("UPDATE notes SET body='local' WHERE title='offline'"));
      expect(
        offline.driver.db.prepare("SELECT body FROM notes WHERE title='offline'").pluck().get()
      ).toBe("local");
      expect(
        offline.driver.db
          .prepare("SELECT event_id FROM replica_outbox ORDER BY event_id")
          .pluck()
          .all()
      ).toEqual(["never-reported#1", "never-reported#2"]);
      expect(network.writes).toBe(sent);
    } finally {
      await denied.stop();
    }
    const now = Date.now;
    const auto = new AutomaticReplicaSync(
      left,
      remote,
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
      {
        inspect: state => inspectReplicaArchiveSource(left, state),
        build: (task, check) =>
          buildReplicaArchive({
            store: left,
            provider: remote,
            task,
            policies,
            options,
            schemaRevision: 1,
            check,
          }),
        async resume(state, { check }) {
          await resumeReplicaArchive({ store: left, state, provider: remote, check });
        },
        async collect(state, { check }) {
          await collectReplicaArchive({ store: left, state, check });
        },
      }
    );
    try {
      Date.now = () => now() + 31 * 86400000;
      await auto.start();
      await vi.waitFor(
        () => expect(left.archiveStart()?.covered).toMatchObject({ desktop: "3", phone: "1" }),
        { timeout: 8000 }
      );
      await auto.flush();
      await vi.waitFor(() => expect(left.archiveStart()?.cleaned).toBe(true), { timeout: 8000 });
      await auto.flush();
      await vi.waitFor(
        async () => expect((await readReplicaArchive(remote, scope))?.reclaimed).toBe(true),
        { timeout: 15000 }
      );
    } finally {
      Date.now = now;
      await auto.stop();
    }
    expect(server.files(root + "data/epoch-1/events/*.bin")).toEqual([]);
    expect(server.files(root + "data/epoch-1/rollups/manifests/*.json")).toEqual([]);
    expect(await sibling.get(path)).toEqual(new Uint8Array(sentinel));
    await sibling.deleteObjects?.([path]);
    expect(await sibling.get(path)).toBeUndefined();
    const head = await readReplicaArchive(online, scope);
    if (!head?.committed) throw new Error("未找到自动发布的正式根");
    const fresh = await server.connect("new");
    const current = await readReplicaJoinSource(
      fresh,
      {
        sourceId: scope.source,
        epoch: scope.epoch,
        schemaRevision: 1,
        profileHash: scope.profile,
        actor: "new",
        archive: { target: head.target, root: head.parent, checkpoint: scope.checkpoint },
      },
      left.profile,
      1
    );
    if (!("rollup" in current)) throw new Error("未能从新起点加入");
    const driver = (await WasmReplicaRuntime.create()).open();
    driver.db.exec(schema);
    const joined = await importReplicaRollup({
      driver,
      configuration: { source: scope.source, epoch: scope.epoch, actor: "new" },
      policies,
      options,
      ...current,
    });
    onTestFinished(() => joined.close());
    joined.assertOriginalReplay();
    expect(joined.logicalRows()).toEqual(left.logicalRows());
    expect(driver.db.prepare("SELECT body FROM notes ORDER BY title").pluck().all()).toEqual([
      "from desktop",
      "from phone",
    ]);
    expect(network.probedWithDevice).toBe(false);
  },
  90000
);
