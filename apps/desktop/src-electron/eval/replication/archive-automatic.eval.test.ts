// @vitest-environment node
import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { PluginReplicaProvider } from "@tau/database-replication/plugin-provider";
import { repairReplicaArchiveInputs } from "@tau/database-replication/archive-repair";
import { readFileSync, writeFileSync } from "node:fs";
import { ReplicaStore } from "@tau/database-replication/store";
import { bytesHash, libraryObjectRoot } from "@tau/database-replication/transport";
import { releasedArchiveEngine, startArchiveProvider } from "./archive-provider-fixture";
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
  return { server, root, scope, writer, phone, oldSync, original, snapshot };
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
