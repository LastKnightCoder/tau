// @vitest-environment node
import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { setImmediate as yieldTask } from "node:timers/promises";
import { canonicalJson } from "@tau/db-schema/replication";
import { writeArchiveDirectory } from "@tau/database-replication/archive-pages";
import type { PluginReplicaProvider } from "@tau/database-replication/plugin-provider";
import { repairReplicaArchiveInputs } from "@tau/database-replication/archive-repair";
import { ReplicaStore, type ReplicaStoreOptions } from "@tau/database-replication/store";
import {
  AutomaticReplicaSync,
  bytesHash,
  libraryObjectRoot,
} from "@tau/database-replication/transport";
import {
  mobileArchiveJoin,
  releasedArchiveEngine,
  startArchiveProvider,
  verifyIncompleteArchive,
  type ArchiveBackend,
} from "./archive-provider-fixture";
import {
  readReplicaArchive,
  runReplicaArchive,
  type ReplicaArchiveState,
} from "@tau/database-replication/archive-coordinator";
import { inspectArchiveProgress } from "@tau/database-replication/archive-progress";
import { encodeReplicaSchemaHistory } from "@tau/database-replication/schema-history";
import { inspectReplicaArchiveSource } from "@tau/database-replication/archive-inspection";
import { buildReplicaArchive } from "@tau/database-replication/archive-baseline";
import { resumeReplicaArchive } from "@tau/database-replication/archive-resume";
import { collectReplicaArchive } from "@tau/database-replication/archive-collection";
import { ReplicaProviderSession } from "@tau/database-replication/provider-session";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { importReplicaRollup } from "@tau/database-replication/rollup-import";
import { readReplicaJoinSource } from "@tau/database-replication/rollup-join";
import { namespace, peer, policies, schema } from "./fixture";

vi.mock("electron", () => ({ app: { getVersion: () => "0.78.4" } }));
const options = { protocolEpoch: 1, compatibleReadEpochs: [] };

const cloudflare = process.env.TAU_CLOUDFLARE_ARCHIVE === "1";
const go = process.env.TAU_ARCHIVE_PROVIDER === "1";
const backends: ArchiveBackend[] = go || !cloudflare ? ["Go"] : [];
if (cloudflare) backends.push("Cloudflare");

// 普通收发先完成，模拟退出前让后台登记和接管后的重查各自结束。
async function waitForEnrollment(round: AutomaticReplicaSync) {
  await yieldTask();
  await vi.waitFor(
    () => {
      expect(round.status.archivePreparation).toBeUndefined();
      expect(round.status.phase).toBe("idle");
    },
    { timeout: 10000 }
  );
}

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
        await waitForEnrollment(round);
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
    // 旧插件在 HTTP 202 后会接着核对，期间同一连接必须仍能发布新的编辑。
    let release!: () => void;
    network.holdEnrollment = new Promise<void>(resolve => {
      release = resolve;
    });
    const checking = new AutomaticReplicaSync(left, desktop, 1, 60000);
    try {
      await checking.start();
      await vi.waitFor(() => expect(network.holdEnrollment).toBeUndefined());
      expect(checking.status).toMatchObject({
        phase: "idle",
        archivePreparation: { stage: "verify" },
      });
      left.write(db => db.exec("UPDATE notes SET body='from desktop'"));
      await checking.syncNow();
      expect(checking.status.phase).toBe("idle");
      expect(network.commands.filter(command => command === "enroll")).toHaveLength(1);
      release();
      await waitForEnrollment(checking);
      expect(network.commands.filter(command => command === "enroll").length).toBeGreaterThan(1);
    } finally {
      release();
      await checking.stop();
    }
    expect(desktop.archive).toBeUndefined();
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

type Device = { store: ReplicaStore; provider: PluginReplicaProvider };

async function transferRevision(
  store: ReplicaStore,
  provider: PluginReplicaProvider,
  revision = store.previousProfiles.length + 1
) {
  const round = new AutomaticReplicaSync(store, provider, revision, 60000, undefined, {
    schemaRevision: 1,
    profile: (store.previousProfiles[0] ?? store.profile).hash,
  });
  try {
    await round.start();
    await waitForEnrollment(round);
    await round.flush();
    await waitForEnrollment(round);
  } finally {
    await round.stop();
  }
}

const schemaChanges = [
  "ALTER TABLE notes ADD COLUMN extra TEXT;",
  "CREATE TABLE colors(id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL);",
];
async function upgradeColumns(
  store: ReplicaStore,
  settings?: Pick<ReplicaStoreOptions, "schemaHistory">
) {
  const { driver, configuration, profile, previousProfiles } = store;
  store.close({ keepDatabase: true });
  driver.db.exec(schemaChanges[previousProfiles.length]);
  const current = {
    ...options,
    ...settings,
    initialization: "resume" as const,
    previousProfiles: [...previousProfiles, profile],
  };
  return ReplicaStore.open(driver, configuration, policies, undefined, undefined, {}, current);
}

function archiveScope(store: ReplicaStore) {
  return {
    ...namespace,
    protocolEpoch: 1,
    checkpoint: store.publicationCheckpointHeader().id,
    profile: store.profile.hash,
    schemaRevision: store.previousProfiles.length + 1,
  };
}

it
  .runIf(go || cloudflare)
  .for(backends.flatMap(backend => ["A 配对码", "B 配对码"].map(pair => ({ backend, pair }))))(
  "$backend · $pair · 同一插件与服务接续两次增材升级，混用时保留旧根，空库可跨代恢复并写回",
  { timeout: 120_000 },
  async ({ backend, pair }, { onTestFinished }) => {
    const check = () => undefined;
    const runtime = await WasmReplicaRuntime.create();
    const first = await peer(undefined, ":memory:", "desktop", { storeOptions: options });
    const checkpoint = first.checkpoint();
    const mobile = await peer(checkpoint, ":memory:", "phone", {
      driver: runtime.open(),
      storeOptions: options,
    });
    const dataScope = { profile: first.profile.hash, schemaRevision: 1 };
    const server = await startArchiveProvider(
      archiveScope(first),
      onTestFinished,
      "shared",
      backend
    );
    const drivers = [first.driver, mobile.driver];
    onTestFinished(() => {
      for (const driver of drivers) driver.close();
    });
    const joinedMaterials = new Map<string, Uint8Array>();
    const settings = (previousProfiles: ReplicaStore["previousProfiles"]) => ({
      ...options,
      previousProfiles,
      schemaHistory: async (_: unknown, current: ReplicaStore["profile"]) =>
        (
          await encodeReplicaSchemaHistory({
            ...namespace,
            steps: [...previousProfiles, current].map((profile, index) => ({
              schemaRevision: index + 1,
              profile,
              material: profile.definition ? undefined : joinedMaterials.get(profile.hash),
            })),
          })
        ).bytes,
    });
    const upgrade = (store: ReplicaStore) =>
      upgradeColumns(store, settings([...store.previousProfiles, store.profile]));
    const transfer = async (...devices: Device[]) => {
      for (const { store, provider } of devices) await transferRevision(store, provider);
    };
    const install = async ({ store, provider }: Device, state: ReplicaArchiveState) => {
      await resumeReplicaArchive({ store, provider, state, check });
      expect(store.archiveStart()?.root).toBe(state.parent);
      await collectReplicaArchive({ store, state, check });
      store.assertOriginalReplay();
    };
    const publish = async (owner: Device) => {
      const { store, provider } = owner;
      const current = archiveScope(store);
      const root = await runReplicaArchive({
        provider,
        actor: store.configuration.actor,
        check,
        scope: current,
        now: () => Date.now() + 31 * 86400000,
        inspect: async state => ({
          members: state.members,
          candidate: (await inspectArchiveProgress(store)).candidate,
          bytes: 0,
        }),
        build: async (task, check) => {
          const id = await buildReplicaArchive({
            store,
            provider,
            task,
            policies,
            check,
            schemaRevision: current.schemaRevision,
            options: settings(store.previousProfiles),
          });
          if (current.schemaRevision === 1 && id) {
            if (!task.objects) throw new Error("服务没有协商文件依赖协议");
            await verifyIncompleteArchive(provider, current, task, id);
          }
          return id;
        },
      });
      const state = await readReplicaArchive(provider, current);
      if (!root || !state?.committed) throw new Error("未发布当前规则下的归档");
      expect(state.parent).toEqual(root);
      expect(state.committed.task.profile).toEqual(current.profile);
      await install(owner, state);
      await provider.archive?.({
        command: "collect",
        scope: current,
        target: state.target,
        revision: state.revision,
        root,
      });
      expect((await readReplicaArchive(provider, current))?.reclaimed).toBe(true);
      return state;
    };
    const join = async (
      store: ReplicaStore,
      state: ReplicaArchiveState,
      actor: "new" | "ordinary"
    ) => {
      const provider = await server.connect(actor);
      const { schemaRevision, profile } = archiveScope(store);
      const history = await store.schemaHistory();
      if (!history) throw new Error("缺少新机配对所需的规则");
      const input = {
        sourceId: namespace.source,
        epoch: namespace.epoch,
        profileHash: profile,
        schemaRevision,
        dataScope,
        schemaHistory: bytesHash(history),
        actor,
        archive: { root: state.parent, target: state.target, checkpoint: checkpoint.id },
      };
      const single = actor === "new" && pair === "A 配对码";
      const load = (schemaHistory?: string, substitute?: Uint8Array) =>
        readReplicaJoinSource(
          mobileArchiveJoin(
            provider,
            namespace,
            state.parent,
            schemaHistory ? { history: schemaHistory } : { profile: dataScope.profile },
            substitute
          ),
          schemaHistory
            ? { ...input, schemaHistory }
            : {
                sourceId: namespace.source,
                epoch: namespace.epoch,
                actor,
                archive: input.archive,
                profileHash: dataScope.profile,
                schemaRevision: dataScope.schemaRevision,
              },
          store.profile,
          schemaRevision
        );
      await expect(load("f".repeat(64))).rejects.toThrow("REPLICA_SCHEMA_HISTORY_MISSING");
      if (single) {
        const path =
          libraryObjectRoot(namespace.source, namespace.epoch) +
          "profiles/" +
          dataScope.profile +
          ".bin";
        const original = await provider.get(path);
        if (!original) throw new Error("原规则见证已被清理");
        expect(bytesHash(original)).toBe(bytesHash(await first.schemaMaterial()));
        await expect(load(undefined, await store.schemaMaterial())).rejects.toThrow();
      }
      expect((await readReplicaArchive(desktop.provider, archiveScope(store)))?.members).toEqual(
        state.members
      );
      const current = await load(single ? undefined : input.schemaHistory);
      if (!("rollup" in current)) throw new Error("未找到已提交的归档");
      // 通过配对取得的历史规则不含编译目录，后续升级沿用已核验的原件。
      for (const step of current.profileHistory ?? [])
        if (step.material) joinedMaterials.set(step.profile.hash, step.material);
      const driver = runtime.open();
      drivers.push(driver);
      driver.db.exec(schema + schemaChanges.slice(0, schemaRevision - 1).join(""));
      const next = await importReplicaRollup({
        ...current,
        driver,
        configuration: { ...namespace, actor },
        policies,
        options: settings(current.profileHistory?.slice(0, -1).map(step => step.profile) ?? []),
      });
      next.assertOriginalReplay();
      expect(next.archiveStart()?.root).toBe(state.parent);
      return { store: next, provider };
    };
    const desktop = { store: first, provider: await server.connect("desktop") };
    const phone = { store: mobile, provider: await server.connect("phone") };
    first.write(db => db.exec("INSERT INTO notes(title,body) VALUES('a','initial')"));
    await transfer(desktop, phone, desktop);
    await server.start();
    desktop.provider = await server.connect("desktop");
    phone.provider = await server.connect("phone");
    await transfer(desktop, phone, desktop, phone);
    const a = await publish(desktop);
    expect(a.covered).toMatchObject({ desktop: "1" });
    // 手机已确认共同前缀，但仍未接续第一代基线。
    desktop.store = await upgrade(desktop.store);
    await transfer(desktop, phone, desktop);
    expect((await inspectArchiveProgress(desktop.store)).candidate).toEqual({});
    desktop.store.write(db => db.exec("UPDATE notes SET extra='from B'"));
    phone.store.write(db => db.exec("UPDATE notes SET body='offline A'"));
    await transfer(desktop, phone, desktop);
    expect((await inspectArchiveProgress(desktop.store)).candidate).toEqual({});
    expect((await readReplicaArchive(desktop.provider, archiveScope(desktop.store)))?.parent).toBe(
      a.parent
    );
    const third = await join(desktop.store, a, "new");
    expect(third.store.driver.db.prepare("SELECT body,extra FROM notes").get()).toEqual({
      body: "initial",
      extra: null,
    });
    phone.store = await upgrade(phone.store);
    const installed = await readReplicaArchive(phone.provider, archiveScope(phone.store));
    if (!installed || installed.parent !== a.parent) throw new Error("升级后丢失旧根");
    await install(phone, installed);
    await transfer(phone, third, desktop, phone, third, desktop);
    for (const { store } of [phone, third, desktop]) {
      store.assertOriginalReplay();
      expect(store.driver.db.prepare("SELECT body,extra FROM notes").get()).toEqual({
        body: "offline A",
        extra: "from B",
      });
    }
    const b = await publish(desktop);
    phone.store.write(db => db.exec("UPDATE notes SET extra='queued B'"));
    const root = libraryObjectRoot(namespace.source, namespace.epoch) + "archive-v1/roots/";
    expect(await phone.provider.get(root + a.parent + ".bin")).toBeUndefined();
    await install(phone, b);
    expect(phone.store.driver.db.prepare("SELECT extra FROM notes").pluck().get()).toBe("queued B");
    await install(third, b);
    for (const device of [desktop, phone, third]) device.store = await upgrade(device.store);
    phone.store.write(db => db.exec("INSERT INTO colors(label) VALUES('from C')"));
    await transfer(phone, desktop, third, phone, desktop);
    const c = await publish(desktop);
    expect(await phone.provider.get(root + b.parent + ".bin")).toBeUndefined();
    await server.start();
    desktop.provider = await server.connect("desktop");
    await transfer(desktop);
    const fresh = await join(desktop.store, c, "ordinary");
    expect(fresh.store.logicalRows()).toEqual(desktop.store.logicalRows());
    expect(fresh.store.driver.db.prepare("SELECT extra FROM notes").pluck().get()).toBe("queued B");
    expect(fresh.store.driver.db.prepare("SELECT label FROM colors").pluck().get()).toBe("from C");
    fresh.store.write(db => db.exec("UPDATE colors SET label='fresh'"));
    await transfer(fresh, desktop);
    desktop.store.assertOriginalReplay();
    expect(desktop.store.driver.db.prepare("SELECT label FROM colors").pluck().get()).toBe("fresh");
  }
);

it.runIf(go || cloudflare).for(backends)(
  "%s · 格式更替使旧领取失效，服务按文件摘要发布并保留未知二进制正文",
  { timeout: 90_000 },
  async (backend, { onTestFinished }) => {
    const first = await peer(undefined, ":memory:", "desktop", { storeOptions: options });
    const { driver } = first;
    onTestFinished(() => driver.close());
    const initial = archiveScope(first);
    const server = await startArchiveProvider(initial, onTestFinished, "shared", backend);
    first.write(db => db.exec("INSERT INTO notes(title,body) VALUES('first','before')"));
    await transferRevision(first, await server.connect("desktop"));
    await server.start();
    const provider = await server.connect("desktop");
    await transferRevision(first, provider);
    const prefix = libraryObjectRoot(namespace.source, namespace.epoch);
    const root = prefix + "archive-v1/";
    const [packet] = await provider.listAll(prefix + "data/epoch-1/events/");
    const bytes = await provider.get(packet);
    if (!bytes) throw new Error("未接收首条事件");
    const stage = async (scope: typeof initial) => {
      const state = await readReplicaArchive(provider, scope);
      if (!state?.objects || !provider.archive) throw new Error("服务未协商文件依赖协议");
      const { revision, covered, parent, members, target } = state;
      const task = {
        ...scope,
        revision,
        covered,
        parent,
        members,
        target,
        owner: "desktop",
        round: randomUUID(),
        candidate: { desktop: "1" },
        objects: true as const,
      };
      await provider.archive({ command: "claim", scope, task });
      expect((await readReplicaArchive(provider, scope))?.task).toEqual(task);
      // 正文不是 JSON，服务只能根据通用目录、依赖及覆盖证明操作。
      const opaque = Buffer.from([255, 0, 1, 2, scope.schemaRevision]);
      const payload = bytesHash(opaque);
      const name = "pages/" + payload + ".bin";
      await provider.putImmutable(root + name, opaque);
      const frames = await writeArchiveDirectory(provider, root, "frames", [bytesHash(bytes)]);
      const files = await writeArchiveDirectory(provider, root, "files", [
        "directories/" + frames.hash + ".bin",
        name,
      ]);
      const raw = Buffer.from(
        canonicalJson({
          format: "tau-replica-archive",
          version: 2,
          task,
          clock: "1",
          covered: task.candidate,
          frames,
          files,
          payload,
        })
      );
      const hash = bytesHash(raw);
      await provider.putImmutable(root + "roots/" + hash + ".bin", raw);
      return {
        commit: () => provider.archive?.({ command: "commit", scope, task, root: hash }),
        task,
        hash,
        name: root + name,
        opaque,
      };
    };
    const old = await stage(initial);
    const updated = await upgradeColumns(first);
    const next = { ...initial, schemaRevision: 2, profile: updated.profile.hash };
    await transferRevision(updated, provider);
    const latest = await readReplicaArchive(provider, next);
    expect(latest?.task).toBeUndefined();
    expect(latest?.revision).toBeGreaterThan(old.task.revision);
    await expect(old.commit()).rejects.toThrow();
    expect((await readReplicaArchive(provider, next))?.parent).toBe(initial.checkpoint);
    const current = await stage(next);
    await current.commit();
    expect((await readReplicaArchive(provider, next))?.parent).toBe(current.hash);
    await provider.archive?.({
      command: "collect",
      scope: next,
      root: current.hash,
      target: current.task.target,
      revision: current.task.revision,
    });
    expect(await provider.get(old.name)).toBeUndefined();
    expect(await provider.get(current.name)).toEqual(new Uint8Array(current.opaque));
  }
);

for (const backend of backends) {
  it.runIf(go || cloudflare).for(["原规则升版", "旧服务先收到新规则"])(
    backend + " · %s 后重启，沿原配对接续归档，修改和声明均不丢失",
    { timeout: 90_000 },
    async (mode, { onTestFinished }) => {
      const switched = mode === "旧服务先收到新规则";
      const first = await peer(undefined, ":memory:", "desktop", { storeOptions: options });
      const { driver } = first;
      onTestFinished(() => driver.close());
      const initial = archiveScope(first);
      const server = await startArchiveProvider(
        initial,
        onTestFinished,
        switched ? "released" : "shared",
        backend
      );
      const root = libraryObjectRoot(namespace.source, namespace.epoch);
      const old = await server.connect("desktop", switched);
      first.write(db => db.exec("INSERT INTO notes(title,body) VALUES('one','before')"));
      await transferRevision(first, old, 1);
      let updated = first;
      if (switched) {
        expect((await readReplicaArchive(old, initial))?.members).toEqual(["desktop"]);
        updated = await upgradeColumns(first);
      }
      const next = { ...initial, profile: updated.profile.hash, schemaRevision: 2 };
      const descriptor = root + "schema/epoch-1/2/" + next.profile + ".json";
      updated.write(db => db.exec("UPDATE notes SET body='after'"));
      if (switched) {
        await expect(transferRevision(updated, old, 2)).rejects.toThrow("409");
        expect(await server.blobs(root + "data/epoch-1/events/*.bin")).toHaveLength(1);
      } else {
        await transferRevision(updated, old, 2);
        expect(await updated.schemaHistory()).toBeUndefined();
      }
      const bytes = await old.get(descriptor);
      if (!bytes) throw new Error("旧服务未保留格式声明");
      await server.start();
      const current = await server.connect("desktop", switched);
      await transferRevision(updated, current, 2);
      const state = await readReplicaArchive(current, next);
      if (!state) throw new Error("未能激活已有资料库");
      expect(state.members).toEqual(["desktop"]);
      expect(await current.get(descriptor)).toEqual(bytes);
      const candidate = (await inspectArchiveProgress(updated)).candidate;
      expect(candidate).toEqual({ desktop: "2" });
      const { target, parent, revision, members, covered } = state;
      const task = {
        ...next,
        target,
        parent,
        revision,
        members,
        covered,
        candidate,
        round: randomUUID(),
        owner: "desktop",
        objects: true as const,
      };
      await current.archive?.({ command: "claim", scope: next, task });
      expect((await readReplicaArchive(current, next))?.task).toEqual(task);
      expect(await server.blobs(root + "data/epoch-1/events/*.bin")).toHaveLength(2);
      expect(driver.db.prepare("SELECT body FROM notes").pluck().get()).toBe("after");
      updated.assertOriginalReplay();
    }
  );
}
