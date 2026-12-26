// @vitest-environment node
import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { PluginReplicaProvider } from "@tau/database-replication/plugin-provider";
import { repairReplicaArchiveInputs } from "@tau/database-replication/archive-repair";
import { ReplicaStore } from "@tau/database-replication/store";
import {
  AutomaticReplicaSync,
  bytesHash,
  libraryObjectRoot,
} from "@tau/database-replication/transport";
import {
  releasedArchiveEngine,
  startArchiveProvider,
  type ArchiveBackend,
} from "./archive-provider-fixture";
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

const cloudflare = process.env.TAU_CLOUDFLARE_ARCHIVE === "1";
const go = process.env.TAU_ARCHIVE_PROVIDER === "1";
const backends: ArchiveBackend[] = go || !cloudflare ? ["Go"] : [];
if (cloudflare) backends.push("Cloudflare");

async function existingLibrary(
  backend: ArchiveBackend,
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
  const server = await startArchiveProvider(scope, onTestFinished, "shared", backend);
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
  expect((await server.blobs(events)).length).toBeGreaterThan(0);
  expect((await server.blobs(parts)).length).toBeGreaterThan(0);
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
  expect(await server.blobs(events)).toEqual([]);
  expect(await server.blobs(parts)).toEqual([]);
  expect(phone.driver.db.prepare("SELECT body FROM notes").pluck().get()).toBe("saved");
  return { server, root, scope, writer, phone, oldSync, original, snapshot, checkpoint };
}

it.runIf(go || cloudflare).for(backends)(
  "%s · 旧客户端已裁剪检查点分片和早期原包，仅升级服务仍能沿用原配置双向编辑",
  { timeout: 90_000 },
  async (backend, { onTestFinished }) => {
    const { server, writer, phone, oldSync } = await existingLibrary(backend, onTestFinished);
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
  }
);

it.runIf(go || cloudflare).for(backends)(
  "%s · 按已确认的旧快照精确补齐分片和原包，拒绝错库、坏件，重试不混入本机后写",
  { timeout: 90_000 },
  async (backend, { onTestFinished }) => {
    const { server, root, scope, writer, original, snapshot } = await existingLibrary(
      backend,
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
    const [path] = await server.blobs(root + "data/epoch-1/rollups/parts/" + page.hash + ".bin");
    const before = await server.readBlob(path);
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
      await server.writeBlob(path, broken);
      await expect(repair()).rejects.toThrow();
      expect(await server.readBlob(path)).toEqual(broken);
      expect(await events()).toEqual([]);
    } finally {
      await server.writeBlob(path, before);
    }
    const [chunk] = await server.blobs(field);
    const raw = await server.readBlob(chunk);
    try {
      const broken = Buffer.alloc(raw.length);
      await server.writeBlob(chunk, broken);
      await expect(repair()).rejects.toThrow();
      expect((await server.readBlob(chunk)).equals(broken)).toBe(true);
    } finally {
      await server.writeBlob(chunk, raw);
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
  }
);

it.runIf(go || cloudflare).for(backends)(
  "%s · 原令牌逐端升级自动修复旧归档并接管，回执丢失重开后仍可清理、加入且不影响邻库",
  { timeout: 90_000 },
  async (backend, { onTestFinished }) => {
    const { server, root, scope, writer, phone, oldSync, original, checkpoint } =
      await existingLibrary(backend, onTestFinished, true);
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
    const frame = [...original].find(([key]) => key.includes("/events/"));
    if (!frame) throw new Error("未准备已补齐的旧事件");
    const [event, bytes] = frame;
    const previousBlobs = await server.blobs(root + "data/epoch-1/events/*.bin");
    expect(previousBlobs.length).toBeGreaterThan(0);
    const releaseRead = await server.holdWorkerRead(event);
    const advance = async (expected: Record<string, string>) => {
      network.loseReceipts.add("claim").add("commit");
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
        await vi.waitFor(() => expect(left.archiveStart()?.covered).toMatchObject(expected), {
          timeout: 8000,
        });
        expect(network.loseReceipts.size).toBe(0);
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
      expect(await server.blobs(root + "data/epoch-1/events/*.bin")).toEqual([]);
      expect(await server.blobs(root + "data/epoch-1/rollups/manifests/*.json")).toEqual([]);
      const state = await readReplicaArchive(online, scope);
      if (!state?.committed) throw new Error("未找到自动发布的正式根");
      return state;
    };
    const head = await advance({ desktop: "3", phone: "1" });
    await releaseRead?.(previousBlobs);
    const legacy = await server.connect("ordinary", true);
    await expect(legacy.putImmutable(event, bytes)).rejects.toThrow();
    expect(await online.get(event)).toBeUndefined();
    expect(await sibling.get(path)).toEqual(new Uint8Array(sentinel));
    await sibling.deleteObjects?.([path]);
    expect(await sibling.get(path)).toBeUndefined();
    // 手机还没装新基线，已归档的旧前缀必须允许它继续正常发件。
    right.write(db => db.exec("INSERT INTO notes(title,body) VALUES('queued','after archive')"));
    await sync(right, online);
    const fresh = await server.connect("new");
    const join = async (provider: PluginReplicaProvider, actor: string, state: typeof head) => {
      const current = await readReplicaJoinSource(
        provider,
        {
          sourceId: scope.source,
          epoch: scope.epoch,
          schemaRevision: 1,
          profileHash: scope.profile,
          actor,
          archive: { target: state.target, root: state.parent, checkpoint: scope.checkpoint },
        },
        left.profile,
        1
      );
      if (!("rollup" in current)) throw new Error("未能从新起点加入");
      const driver = (await WasmReplicaRuntime.create()).open();
      driver.db.exec(schema);
      const joined = await importReplicaRollup({
        driver,
        configuration: { source: scope.source, epoch: scope.epoch, actor },
        policies,
        options,
        ...current,
      });
      onTestFinished(() => joined.close());
      joined.assertOriginalReplay();
      return joined;
    };
    const joined = await join(fresh, "new", head);
    expect(joined.logicalRows()).toEqual(left.logicalRows());
    expect(joined.driver.db.prepare("SELECT body FROM notes ORDER BY title").pluck().all()).toEqual(
      ["from desktop", "from phone"]
    );
    await sync(joined, fresh);
    expect(joined.logicalRows()).toEqual(right.logicalRows());
    joined.write(db => db.exec("UPDATE notes SET body='from new' WHERE title='queued'"));
    await sync(joined, fresh);
    await sync(left, remote);
    await sync(right, online);
    expect(left.logicalRows()).toEqual(joined.logicalRows());
    expect(right.logicalRows()).toEqual(joined.logicalRows());
    expect(
      left.driver.db.prepare("SELECT body FROM notes WHERE title='queued'").pluck().get()
    ).toBe("from new");
    const prefix = root + "archive-v1/";
    const previousRoot = await server.blobs(prefix + "roots/" + head.parent + ".bin");
    expect(previousRoot.length).toBe(1);
    const before = await server.blobs(prefix + "pages/*.bin");
    const next = await advance({ desktop: "3", phone: "2", new: "1" });
    expect(next.parent).not.toBe(head.parent);
    expect(await online.get(prefix + "roots/" + head.parent + ".bin")).toBeUndefined();
    const after = new Set(await server.blobs(prefix + "pages/*.bin"));
    const shared = before.filter(page => after.has(page));
    const gone = before.filter(page => !after.has(page));
    expect(shared.length).toBeGreaterThan(0);
    expect(gone.length).toBeGreaterThan(0);
    await server.verifyWorkerGarbage([...previousRoot, ...gone], shared);
    const another = await server.connect("new");
    await expect(join(another, "another", head)).rejects.toThrow();
    const restored = await join(another, "another", next);
    expect(restored.logicalRows()).toEqual(right.logicalRows());
    expect(network.probedWithDevice).toBe(false);
  }
);
