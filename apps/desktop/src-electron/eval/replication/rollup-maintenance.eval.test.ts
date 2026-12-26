import { collectReplicaArchive } from "@tau/database-replication/archive-collection";
import { buildReplicaArchive } from "@tau/database-replication/archive-baseline";
import { readReplicaArchiveState } from "@tau/database-replication/archive-coordinator";
import { resumeReplicaArchive } from "@tau/database-replication/archive-resume";
import { standaloneImage } from "@tau/database-replication/physical";
import { compactLocalReplica } from "@tau/database-replication/local-compaction";
import { PluginReplicaProvider } from "@tau/database-replication/plugin-provider";
import { ReplicaProviderSession } from "@tau/database-replication/provider-session";
import { importReplicaRollup } from "@tau/database-replication/rollup-import";
import {
  buildVerifiedReplicaRollup,
  ReplicaRollupMaintenance,
  type RollupVerification,
} from "@tau/database-replication/rollup-maintenance";
import { receiveReplicaRollup } from "@tau/database-replication/rollup-receive";
import { prepareReplicaRollupSource } from "@tau/database-replication/rollup-state";
import {
  encodeReplicaRollupPage,
  publishReplicaRollup,
  readReplicaRollupPage,
  replicaRollupObjectRoot,
  type ReplicaRollupManifest,
} from "@tau/database-replication/rollup-transfer";
import { ReplicaStore } from "@tau/database-replication/store";
import {
  AutomaticReplicaSync,
  ReplicaProviderSessionChanged,
  bytesHash,
  libraryObjectRoot,
} from "@tau/database-replication/transport";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import {
  canonicalJson,
  decodeReplicaPeerRecord,
  encodeReplicaPeerRecord,
  wrapReplicaPublicationFrame,
} from "@tau/db-schema/replication";
import replicaMetadataSql from "@tau/db-schema/schema/main/54_replication.sql?raw";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it, vi } from "vitest";
import {
  RollupPages,
  wireItem,
} from "../../../../../packages/database-replication/src/rollup-pages";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { openDesktopReplicaRollupSnapshot } from "../../main/modules/database-replication/rollup-snapshot";

it("仅本机安装后才回收独占压缩包与字段，尾部共享分片、退役和旧分叉证据仍可读", async ({
  onTestFinished,
}) => {
  const driver = new ReplicaDriver();
  const { db } = driver;
  db.exec(`CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT,body TEXT);
           CREATE TABLE history(key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
           INSERT INTO history VALUES('one','visible');
           CREATE TABLE schema_meta(key TEXT PRIMARY KEY,value TEXT,updated_at INTEGER);
           CREATE TABLE content_document_intents(id INTEGER);
           INSERT INTO entries(title,body) VALUES('initial','initial')`);
  const configuration = { source: "local-archive", epoch: "one", actor: "desktop" };
  const policies = {
    entries: {},
    history: {
      identity: "natural" as const,
      appendOnly: true,
      rowSnapshot: "immutable-physical@1" as const,
    },
    schema_meta: { scope: "local" as const },
    content_document_intents: { scope: "local" as const },
  };
  const options = { protocolEpoch: 1, compatibleReadEpochs: [], metadataStorage: 2 as const };
  const store = await ReplicaStore.open(
    driver,
    configuration,
    policies,
    undefined,
    undefined,
    {},
    options
  );
  onTestFinished(() => store.close());
  const publish = (name: string, endpoint = store) => {
    const bytes = endpoint.preparePeerWatermark({
      deviceName: name,
      schemaRevision: 1,
      now: 1,
      publishedSequence: endpoint.localSequence(),
    });
    endpoint.confirmPeer(bytesHash(bytes));
    return bytes;
  };
  const write = (title: string, body: string) =>
    store.write(db => db.prepare("UPDATE entries SET title=?,body=? WHERE id=1").run(title, body));
  const inventory = () => ({
    fields: db
      .prepare("SELECT kind||':'||lower(hex(hash)) FROM replica_field_objects ORDER BY kind,hash")
      .pluck()
      .all() as string[],
    packets: db
      .prepare("SELECT hex(hash) FROM replica_payload_chunks ORDER BY hash")
      .pluck()
      .all() as string[],
    peers: db
      .prepare("SELECT digest FROM replica_peer_records ORDER BY digest")
      .pluck()
      .all() as string[],
  });
  const versions = () =>
    db.prepare("SELECT event_id FROM replica_row_origins ORDER BY id").pluck().all();
  const retained = versions();
  expect(retained.length).toBeGreaterThan(0);
  db.prepare(
    "INSERT INTO replica_row_origins(profile_hash,event_id,actor,clock,sequence) VALUES(?,'removed#1','removed','1','1')"
  ).run(store.profile.hash);
  const shared = "x".repeat(1024 * 1024);
  write(shared + "old", "a".repeat(8192));
  const early = publish("early");
  const record = decodeReplicaPeerRecord(early);
  if (record.kind !== "watermark") throw new Error("缺少首次水位");
  const first = inventory();
  expect(first.fields.some(key => key.startsWith("roots:"))).toBe(true);
  const tablet = encodeReplicaPeerRecord({
    ...record,
    actor: "tablet",
    issuer: "tablet",
    applied: {},
  });
  expect(store.receivePeer(tablet)).toBe("known");
  const retirement = store.retirePeer("tablet");
  store.confirmPeer(bytesHash(retirement));
  write("baseline", "b".repeat(8192));
  const previous = publish("second");
  write(shared + "tail", "c".repeat(8192));
  const latest = publish("latest");
  expect(compactLocalReplica(db)).toBe("more");
  const original = store.frames().map(bytesHash);
  const before = inventory();
  expect(before.packets.length).toBeGreaterThan(1);
  const objects = new Map<string, Uint8Array>();
  const provider = {
    async get(name: string) {
      return objects.get(name)?.slice();
    },
    async putImmutable(name: string, bytes: Uint8Array) {
      objects.set(name, bytes.slice());
    },
  };
  const id = store.publicationCheckpointHeader().id;
  const task = {
    source: configuration.source,
    epoch: configuration.epoch,
    owner: configuration.actor,
    profile: store.profile.hash,
    schemaRevision: 1,
    protocolEpoch: 1,
    checkpoint: id,
    parent: id,
    target: "a".repeat(64),
    round: randomUUID(),
    revision: 1,
    members: [configuration.actor],
    candidate: { desktop: "2" },
    covered: {},
  };
  const check = () => undefined;
  const root = await buildReplicaArchive({
    store,
    task,
    provider,
    schemaRevision: 1,
    policies,
    options,
    check,
  });
  if (!root) throw new Error("未能封存本机前两条输入");
  const state = readReplicaArchiveState(
    { ...task, parent: root, covered: task.candidate, since: 1, committed: { root, task } },
    task
  );
  const collect = () => collectReplicaArchive({ store, state, check });
  expect(await collect()).toBe(false);
  expect(inventory()).toEqual(before);
  expect(await resumeReplicaArchive({ store, state, provider, check })).toBe(true);
  const removed = readReplicaArchiveState({ ...state, revision: 2, members: ["other"] }, task);
  expect(await collectReplicaArchive({ store, state: removed, check })).toBe(false);
  expect(inventory()).toEqual(before);
  db.exec(`CREATE TEMP TRIGGER interrupted_collect BEFORE DELETE ON replica_field_objects
    BEGIN SELECT RAISE(ABORT,'collection interrupted'); END`);
  await expect(collect()).rejects.toThrow("collection interrupted");
  db.exec("DROP TRIGGER interrupted_collect");
  expect(db.inTransaction).toBe(false);
  expect(store.frames().map(bytesHash)).toEqual(original.slice(2));
  store.assertOriginalReplay();
  const interrupted = standaloneImage(db.serialize());
  expect(await collect()).toBe(true);
  const after = inventory();
  expect(versions()).toEqual(retained);
  expect(after.packets.length).toBeLessThan(before.packets.length);
  expect(after.packets.length).toBeGreaterThan(0);
  expect(
    first.fields.filter(key => key.startsWith("roots:") && after.fields.includes(key))
  ).toEqual([]);
  expect(first.fields.some(key => key.startsWith("chunks:") && after.fields.includes(key))).toBe(
    true
  );
  expect(after.peers).not.toContain(bytesHash(early));
  expect(after.peers).not.toContain(bytesHash(previous));
  expect(after.peers).toEqual(expect.arrayContaining([bytesHash(retirement), bytesHash(latest)]));
  expect(store.peerView().devices.find(device => device.actor === "tablet")?.state).toBe("retired");
  expect(store.frames().map(bytesHash)).toEqual(original.slice(2));
  store.assertOriginalReplay();
  expect(store.replayDiagnostics.events).toBe(1);
  expect(db.prepare("SELECT title,body FROM entries").get()).toEqual({
    title: shared + "tail",
    body: "c".repeat(8192),
  });
  expect(await collect()).toBe(false);
  // 清理中断后另一份旧水位出现分叉。即使已有后继水位也须保留双方。
  const copy = await ReplicaStore.open(
    new ReplicaDriver({}, interrupted),
    configuration,
    policies,
    undefined,
    undefined,
    {},
    { ...options, initialization: "resume" }
  );
  onTestFinished(() => copy.close());
  const next = publish("renamed", copy);
  const confirmed = decodeReplicaPeerRecord(latest);
  if (confirmed.kind !== "watermark") throw new Error("缺少后继水位");
  const fork = encodeReplicaPeerRecord({ ...confirmed, name: "different" });
  expect(copy.receivePeer(fork)).toBe("known");
  expect(copy.peerView().issue).toBe("fork");
  expect(await collectReplicaArchive({ store: copy, state, check })).toBe(true);
  expect(copy.driver.db.prepare("SELECT digest FROM replica_peer_records").pluck().all()).toEqual(
    expect.arrayContaining([latest, fork, next, retirement].map(bytesHash))
  );
  expect(copy.peerView().issue).toBe("fork");
  copy.assertOriginalReplay();
  expect(db.pragma("foreign_key_check")).toEqual([]);
});

it("桌面自动滚动先验证完整恢复，慢移动端确认后才裁剪；丢删除回执重试不重发原件且保留新封套", async () => {
  const left = new ReplicaDriver(),
    runtime = await WasmReplicaRuntime.create(),
    right = runtime.open();
  // 正式库的持久触发器依赖视图，缺失时恢复副本连 INSERT 都无法准备。
  const sql = `CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT);
    CREATE VIEW entry_titles AS SELECT title FROM entries;
    CREATE TRIGGER distinct_title BEFORE INSERT ON entries
    WHEN EXISTS(SELECT 1 FROM entry_titles WHERE title=NEW.title)
    BEGIN SELECT RAISE(ABORT,'duplicate title'); END`;
  left.db.exec(sql);
  right.db.exec(sql);
  left.db.exec("INSERT INTO entries(title)VALUES('原基线')");
  const configuration = { source: "automatic-rollup", epoch: "epoch", actor: "desktop" },
    policies = { entries: { triggerRoles: { distinct_title: "guard" as const } } },
    options = { protocolEpoch: 1, compatibleReadEpochs: [], metadataStorage: 2 as const };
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
      { ...configuration, actor: "phone" },
      policies,
      a.checkpoint(),
      undefined,
      {},
      options
    );
  const objects = new Map<string, Uint8Array>(),
    puts: string[] = [],
    deleted: string[] = [],
    snapshots: string[] = [];
  let corrupt = true,
    loseDelete = true;
  let brokenPart: string | undefined;
  const reads = new Map<string, number>();
  const provider = {
    async get(name: string) {
      const value = objects.get(name);
      const count = (reads.get(name) ?? 0) + 1;
      reads.set(name, count);
      if (corrupt && name.includes("/rollups/parts/") && count > 2) return value?.slice(1);
      if (name === brokenPart) return value?.slice(1);
      return value?.slice();
    },
    async putImmutable(name: string, bytes: Uint8Array) {
      const saved = objects.get(name);
      if (saved && bytesHash(saved) !== bytesHash(bytes)) throw new Error("immutable conflict");
      objects.set(name, bytes.slice());
      puts.push(name);
    },
    async list(prefix: string, after?: string) {
      const names = [...objects.keys()]
        .filter(name => name.startsWith(prefix) && (!after || name > after))
        .sort();
      const page = names.slice(0, 2);
      return { names: page, next: names.length > 2 ? page.at(-1) : undefined };
    },
    async deleteObjects(names: readonly string[]) {
      for (const name of names) {
        objects.delete(name);
        deleted.push(name);
      }
      if (loseDelete) {
        loseDelete = false;
        throw new Error("lost delete acknowledgement");
      }
      return { deleted: names };
    },
  };
  const snapshot = async (check: () => void) => {
    const result = await openDesktopReplicaRollupSnapshot(a, policies, options, check);
    snapshots.push(result.store.driver.db.name);
    return result;
  };
  const maintenance = new ReplicaRollupMaintenance(a, provider, 1, policies, options, snapshot, {
    events: 1,
    bytes: 1024 * 1024,
    intervalMs: 0,
  });
  const syncA = new AutomaticReplicaSync(
      a,
      provider,
      1,
      600000,
      undefined,
      undefined,
      undefined,
      context => maintenance.run(context)
    ),
    syncB = new AutomaticReplicaSync(b, provider, 1, 600000);
  try {
    await syncB.start();
    await syncB.stop();
    await syncA.start();
    await syncA.stop();
    expect(snapshots).toEqual([]);
    b.write(db => db.exec("INSERT INTO entries(title)VALUES('离线移动输入')"));
    a.write(db => db.exec("INSERT INTO entries(title)VALUES('桌面输入')"));
    const raw = a.frames()[0];
    if (!raw) throw new Error("缺少实际原包");
    await syncA.start();
    await syncA.stop();
    expect(deleted).toEqual([]);
    expect(a.rollupReceipt()).toBeUndefined();
    expect([...objects.keys()].filter(name => name.includes("/rollups/manifests/"))).toEqual([]);
    expect(snapshots.every(file => !existsSync(file))).toBe(true);
    corrupt = false;
    await syncA.start();
    await syncA.stop();
    const receipt = a.rollupReceipt();
    if (!receipt) throw new Error("完整恢复核验后没有接纳回执");
    expect(
      objects.get(
        [...objects.keys()].find(name => name.endsWith(`/manifests/${receipt.id}.json`)) ?? ""
      )
    ).toEqual(Buffer.from(receipt.manifest));
    expect(deleted).toEqual([]);
    await syncB.start();
    await syncB.stop();
    await syncA.start();
    await syncA.stop();
    expect(deleted).toEqual([]);
    const variant = wrapReplicaPublicationFrame(
      raw,
      canonicalJson({ id: "late-group", events: ["desktop#1"] })
    );
    expect(await b.receive(variant)).toBe("known");
    b.reconcile();
    await syncB.start();
    await syncB.stop();
    await syncA.start();
    await syncA.stop();
    expect(deleted.some(name => name.includes("/events/"))).toBe(true);
    const afterLoss = deleted.length;
    puts.length = 0;
    const current = JSON.parse(
        a.rollupReceipt()?.manifest ?? "null"
      ) as ReplicaRollupManifest | null,
      currentPart = current?.parts.find(part => part.kind === "current");
    if (!current || !currentPart) throw new Error("缺少实际当前状态页");
    brokenPart = `${replicaRollupObjectRoot(current)}parts/${currentPart.hash}.bin`;
    await syncA.start();
    await syncA.stop();
    expect(deleted.length).toBe(afterLoss);
    brokenPart = undefined;
    await syncA.start();
    await syncA.stop();
    expect(deleted.length).toBeGreaterThan(afterLoss);
    expect(puts).toEqual([]);
    const beforeCold = snapshots.length,
      reopenedMaintenance = new ReplicaRollupMaintenance(
        a,
        provider,
        1,
        policies,
        options,
        snapshot,
        { events: 1, bytes: 1024 * 1024, intervalMs: 0 }
      ),
      cold = new AutomaticReplicaSync(
        a,
        provider,
        1,
        600000,
        undefined,
        undefined,
        undefined,
        context => reopenedMaintenance.run(context)
      );
    try {
      await cold.start();
      // 无可裁剪对象时仅推迟重查，远端唤醒和兜底期限都必须重新核验设备。
      vi.useFakeTimers({ toFake: ["Date"] });
      let inspected = 0;
      const inspect = (remoteWake: number) =>
        cold.maintain(context =>
          reopenedMaintenance.run({
            ...context,
            remoteWake,
            peers: async () => {
              inspected++;
              return context.peers();
            },
          })
        );
      await inspect(0);
      const first = inspected;
      expect(first).toBeGreaterThan(0);
      await inspect(0);
      expect(inspected).toBe(first);
      await inspect(1);
      expect(inspected).toBeGreaterThan(first);
      const afterWake = inspected;
      vi.advanceTimersByTime(3_600_000);
      await inspect(1);
      expect(inspected).toBeGreaterThan(afterWake);
    } finally {
      vi.useRealTimers();
      await cold.stop();
    }
    expect(snapshots.length).toBe(beforeCold);
    expect(cold.diagnostics.snapshot().recent.some(event => event.payloadKind === "rollup")).toBe(
      false
    );
    // 旧副本可能只有已应用回执。重建缺失索引前，不能将已归档事件重新上传。
    left.db.exec("DELETE FROM replica_rollup_frames");
    await syncA.start();
    await syncA.stop();
    expect(a.archivedEncodings({ id: a.rollupReceipt()!.id, hashes: [bytesHash(raw)] })).toContain(
      bytesHash(raw)
    );
    expect(puts).toEqual([]);
    const variantName = `${syncA.eventsRoot}${bytesHash(variant)}.bin`;
    expect(objects.get(variantName)).toEqual(variant);
    expect(deleted).not.toContain(variantName);
    expect(objects.has(`${syncA.dataRoot}checkpoint.json`)).toBe(true);
    expect([...objects.keys()].filter(name => name.includes("/checkpoint-parts/"))).toEqual([]);
    expect(
      deleted.every(name => name.includes("/events/") || name.includes("/checkpoint-parts/"))
    ).toBe(true);
    expect(a.driver.db).toBe(left.db);
    expect(snapshots.every(file => !existsSync(file))).toBe(true);
    expect(left.db.prepare("SELECT title FROM entries ORDER BY title").all()).toEqual([
      { title: "原基线" },
      { title: "桌面输入" },
      { title: "离线移动输入" },
    ]);
    expect(right.db.prepare("SELECT title FROM entries ORDER BY title").all()).toEqual(
      left.db.prepare("SELECT title FROM entries ORDER BY title").all()
    );
    const root = resolve(
      process.cwd(),
      process.env.TAU_REPLICA_EVAL_ARTIFACTS ?? "../../output/replica-business",
      "rollup-maintenance",
      randomUUID()
    );
    mkdirSync(root, { recursive: true });
    writeFileSync(resolve(root, "desktop.sqlite"), left.db.serialize());
    writeFileSync(resolve(root, "wasm-mobile.sqlite"), right.db.serialize());
    const anchor = objects.get(`${syncA.dataRoot}checkpoint.json`);
    if (!anchor) throw new Error("原检查点身份锚点缺失");
    writeFileSync(resolve(root, "anchor.json"), anchor);
    writeFileSync(
      resolve(root, "result.json"),
      JSON.stringify(
        { deleted, snapshots, remaining: [...objects.keys()], receipt: a.rollupReceipt() },
        null,
        2
      )
    );
    for (const [name, bytes] of objects)
      if (name.includes("/rollups/manifests/"))
        writeFileSync(resolve(root, `${bytesHash(bytes)}.json`), bytes);
    console.info(`[rollup-maintenance] ${root}`);
  } finally {
    await syncA.stop();
    await syncB.stop();
    a.close();
    b.close();
  }
});

// 服务会把删除推送给发起端，曾导致同一归档每删一批就重新在空库恢复。
it.each([
  "自身删除",
  "夹带归档删除",
  "变更游标过期",
  "删除回执缺项",
  "删除后原件仍在",
  "旧服务无变更日志",
] as const)("空闲裁剪遇到%s时按变更日志区分回推与失效", async mode => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const driver = new ReplicaDriver();
  driver.db.exec(
    "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT); INSERT INTO entries(title) VALUES('baseline')"
  );
  const config = { source: "prune-wake", epoch: "epoch", actor: "writer" };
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
  const objects = new Map<string, Uint8Array>();
  const changes: { path: string; type: "put" | "delete" }[] = [];
  const batches: string[][] = [];
  const release = Promise.withResolvers<void>();
  let verifying = false,
    checkedDuringReadback = false;
  let wake = () => undefined as void,
    snapshots = 0,
    finished = 0;
  const provider = new ReplicaProviderSession(
    async () =>
      new PluginReplicaProvider(
        libraryObjectRoot(config.source, config.epoch),
        async (method, args) => {
          const path = args[0] as string;
          if (method === "listFiles")
            return [...objects.keys()].filter(key => key.startsWith(path)).map(path => ({ path }));
          if (method === "listChanges") {
            if (verifying) checkedDuringReadback = true;
            const start = path === undefined ? changes.length : Number(path);
            if (mode === "变更游标过期" && batches.length && start < changes.length)
              return { changes: [], cursor: String(changes.length), resetRequired: true };
            const end = Math.min(changes.length, start + 60);
            return {
              changes: changes.slice(start, end),
              cursor: String(end),
              hasMore: end < changes.length,
            };
          }
          if (method === "createFileIfAbsent") {
            if (objects.has(path)) return false;
            objects.set(path, (args[1] as Uint8Array).slice());
            changes.push({ path, type: "put" });
            return true;
          }
          if (method === "fileExists") {
            if (mode === "自身删除" && path === batches[0]?.[0]) {
              verifying = true;
              await release.promise;
              verifying = false;
            }
            return objects.has(path);
          }
          if (method === "downloadFile") return objects.get(path)?.slice();
          if (method === "deleteObjects") {
            const deleted = args[0] as string[];
            batches.push(deleted);
            for (const key of deleted) {
              if (mode !== "删除后原件仍在" || key !== deleted[0]) objects.delete(key);
              changes.push({ path: key, type: "delete" });
            }
            if (mode === "夹带归档删除" && batches.length === 1) {
              const part = [...objects.keys()].find(key => key.includes("/rollups/parts/"));
              if (!part) throw new Error("缺少归档分页");
              objects.delete(part);
              changes.push({ path: part, type: "delete" });
            }
            wake();
            return { deleted: mode === "删除回执缺项" ? deleted.slice(1) : deleted };
          }
          throw new Error(method);
        },
        async () => undefined,
        undefined,
        undefined,
        { listChanges: mode !== "旧服务无变更日志", deleteObjects: true, watch: true },
        (_prefix, changed) => {
          wake = changed;
          return () => {
            wake = () => undefined;
          };
        },
        { pluginId: "test.sync", config: {} }
      )
  );
  const maintenance = new ReplicaRollupMaintenance(
    store,
    provider,
    1,
    policies,
    options,
    check => {
      snapshots++;
      return openDesktopReplicaRollupSnapshot(store, policies, options, check);
    },
    { events: 1, bytes: 1024, intervalMs: 0 }
  );
  const sync = new AutomaticReplicaSync(
    store,
    provider,
    1,
    60000,
    undefined,
    undefined,
    undefined,
    async context => {
      try {
        await maintenance.run(context);
      } finally {
        finished++;
      }
    },
    undefined,
    undefined,
    undefined,
    undefined,
    "idle"
  );
  try {
    for (let i = 0; i < 257; i++)
      store.write(db => db.prepare("INSERT INTO entries(title) VALUES(?)").run(String(i)));
    await sync.start();
    const material = await publishReplicaRollup(
      provider,
      await prepareReplicaRollupSource(store, 1)
    );
    await receiveReplicaRollup(store, material, 1);
    await sync.flush();
    await sync.flush();
    const originals = [...objects.keys()].filter(
      key => key.startsWith(sync.eventsRoot) || key.includes("/checkpoint-parts/")
    );
    expect(originals.length).toBeGreaterThan(256);
    const previous = store.transferReceipt();
    if (mode === "自身删除" && !previous) throw new Error("缺少裁剪前的传输游标");
    await vi.advanceTimersByTimeAsync(60000);
    if (mode === "自身删除") {
      // 推送可以先完成普通收发，但不能在后台确认实际缺失之前推进游标。
      await vi.waitFor(() => expect(verifying).toBe(true));
      await vi.advanceTimersByTimeAsync(100);
      await vi.waitFor(() =>
        expect(checkedDuringReadback && sync.status.phase === "idle").toBe(true)
      );
      expect(store.transferReceipt()).toEqual(previous);
      release.resolve();
    }
    await vi.waitFor(() => expect(finished).toBeGreaterThan(0));
    if (mode === "自身删除") {
      await sync.flush();
      await vi.advanceTimersByTimeAsync(60000);
      await vi.waitFor(() => expect(finished).toBeGreaterThan(1));
      expect(new Set(batches.flat())).toEqual(new Set(originals));
      expect(snapshots).toBe(1);
      expect(originals.some(key => objects.has(key))).toBe(false);
      expect(store.transferReceipt()?.cursor).toBe(String(changes.length));
    } else {
      expect(batches).toHaveLength(1);
      expect(originals.some(key => objects.has(key))).toBe(true);
      expect(store.frames()).toHaveLength(
        originals.filter(key => key.startsWith(sync.eventsRoot)).length
      );
      if (mode === "旧服务无变更日志") {
        await sync.flush();
        expect(sync.status.phase).toBe("idle");
      }
    }
  } finally {
    release.resolve();
    await sync.stop();
    await provider.close();
    store.close();
    vi.useRealTimers();
  }
});

it("提供方真正重绑到空存储后从保留原件重建滚动材料，原队列和原检查点不变", async () => {
  const driver = new ReplicaDriver();
  driver.db.exec(
    // 跨页建立的基线保留各页接纳顺序，不能在滚动恢复时按引用全局重排。
    `CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT);
     WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<256)
     INSERT INTO entries(title) SELECT '原基线'||i FROM ids`
  );
  const policies = { entries: {} },
    options = { protocolEpoch: 1, compatibleReadEpochs: [] },
    store = await ReplicaStore.open(
      driver,
      { source: "rollup-provider-rebind", epoch: "epoch", actor: "desktop" },
      policies,
      undefined,
      undefined,
      {},
      options
    );
  const pools = Array.from({ length: 3 }, () => new Map<string, Uint8Array>());
  let generation = 0,
    denied = 0;
  const provider = new ReplicaProviderSession(async () => {
    const current = generation,
      pool = pools[current];
    if (!pool) throw new Error("缺少隔离提供方");
    return {
      targetIdentity: String(current),
      isCurrent: () => current === generation,
      async get(name: string) {
        return pool.get(name)?.slice();
      },
      async putImmutable(name: string, bytes: Uint8Array) {
        const saved = pool.get(name);
        if (saved && bytesHash(saved) !== bytesHash(bytes)) throw new Error("immutable conflict");
        pool.set(name, bytes.slice());
      },
      async list(prefix: string) {
        return { names: [...pool.keys()].filter(name => name.startsWith(prefix)).sort() };
      },
      async deleteObjects(names: readonly string[]) {
        if (current === 0) {
          denied++;
          throw new Error("REPLICA_DELETE_FORBIDDEN");
        }
        for (const name of names) pool.delete(name);
        return { deleted: names };
      },
    };
  });
  const maintenance = new ReplicaRollupMaintenance(
      store,
      provider,
      1,
      policies,
      options,
      check => openDesktopReplicaRollupSnapshot(store, policies, options, check),
      { events: 1, bytes: 1024 * 1024, intervalMs: 0 }
    ),
    sync = new AutomaticReplicaSync(
      store,
      provider,
      1,
      600000,
      undefined,
      undefined,
      undefined,
      context => maintenance.run(context)
    );
  const originals = () => ({
    events: driver.db
      .prepare("SELECT id,hex(payload) AS payload FROM replica_events ORDER BY id")
      .all(),
    outbox: driver.db.prepare("SELECT event_id FROM replica_outbox").all(),
    checkpoint: driver.db.prepare("SELECT hex(checkpoint) AS payload FROM replica_state").get(),
  });
  try {
    store.write(db => db.exec("INSERT INTO entries(title)VALUES('未确认原件')"));
    await sync.start();
    await sync.flush();
    await sync.flush();
    expect(sync.status).toMatchObject({ phase: "idle", deleteForbidden: true });
    const uploaded = sync.diagnostics
      .snapshot()
      .recent.filter(event => event.payloadKind === "rollup")
      .reduce((sum, event) => sum + (event.uploadBytes ?? 0), 0);
    const remoteBytes = [...pools[0]!.entries()]
      .filter(([name]) => name.includes("/rollups/"))
      .reduce((sum, [, bytes]) => sum + bytes.byteLength, 0);
    expect(remoteBytes).toBeGreaterThan(0);
    expect(uploaded).toBe(remoteBytes);
    expect(denied).toBe(1);
    await sync.stop();
    const before = originals();
    if (!store.rollupReceipt()) throw new Error("原提供方缺少滚动接纳");
    generation = 1;
    await sync.start();
    await sync.flush();
    await sync.stop();
    const receipt = store.rollupReceipt();
    if (!receipt) throw new Error("新提供方缺少滚动接纳");
    const remote = pools[1];
    if (!remote) throw new Error("新提供方不可读取");
    expect(
      remote.get(
        `${replicaRollupObjectRoot({ source: store.configuration.source, epoch: store.configuration.epoch, protocolEpoch: 1 })}manifests/${receipt.id}.json`
      )
    ).toEqual(Buffer.from(receipt.manifest));
    // 部分迁移可能只复制了清单和原头，旧目标的回执不能确认新目标也有正文。
    const partial = pools[2];
    for (const [key, bytes] of remote)
      if (!key.includes("/rollups/parts/") && !key.includes("/events/")) partial.set(key, bytes);
    generation = 2;
    await expect(sync.start()).rejects.toThrow("REPLICA_ROLLUP_INVALID");
    await expect(sync.flush()).rejects.toThrow("REPLICA_ROLLUP_INVALID");
    for (const [key, bytes] of remote) if (key.includes("/rollups/parts/")) partial.set(key, bytes);
    await sync.flush();
    expect(sync.status.phase).toBe("idle");
    expect(originals()).toEqual(before);
    expect(driver.db.prepare("SELECT title FROM entries ORDER BY id").all()).toEqual([
      ...Array.from({ length: 256 }, (_, i) => ({ title: `原基线${i + 1}` })),
      { title: "未确认原件" },
    ]);
  } finally {
    await sync.stop();
    await provider.close();
    store.close();
  }
});

it("字节摘要正确但当前值违背原事件的滚动材料不能封口，隔离接纳回滚并保留原库与本机行", async () => {
  const source = new ReplicaDriver(),
    target = new ReplicaDriver();
  const sql =
    "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT);CREATE TABLE local_sentinel(value TEXT);INSERT INTO local_sentinel VALUES('本机原件')";
  source.db.exec(sql);
  target.db.exec(sql);
  target.db.exec(replicaMetadataSql);
  source.db.exec("INSERT INTO entries(title)VALUES('原基线')");
  const configuration = { source: "rollup-replay-check", epoch: "epoch", actor: "writer" },
    policies = { entries: {}, local_sentinel: { scope: "local" as const } },
    options = { protocolEpoch: 1, compatibleReadEpochs: [] };
  const writer = await ReplicaStore.open(
    source,
    configuration,
    policies,
    undefined,
    undefined,
    {},
    options
  );
  const objects = new Map<string, Uint8Array>();
  const provider = {
    async get(name: string) {
      return objects.get(name)?.slice();
    },
    async putImmutable(name: string, bytes: Uint8Array) {
      objects.set(name, bytes.slice());
    },
    async list(prefix: string) {
      return { names: [...objects.keys()].filter(name => name.startsWith(prefix)) };
    },
  };
  const sync = new AutomaticReplicaSync(writer, provider, 1, 600000);
  let restored: ReplicaStore | undefined;
  try {
    writer.write(db => db.exec("UPDATE entries SET title='合法修改'"));
    await sync.start();
    await sync.stop();
    const prepared = await prepareReplicaRollupSource(writer, 1),
      before = source.db.prepare("SELECT hex(payload) AS payload FROM replica_events").all(),
      field = writer.profile.tables
        .find(table => table.name === "entries")
        ?.fields.find(field => field.columns.includes("title"));
    if (!field) throw new Error("缺少标题声明");
    const corrupted = {
      ...prepared,
      async *pages(kind: Parameters<typeof prepared.pages>[0]) {
        for await (const page of prepared.pages(kind))
          yield kind !== "current"
            ? page
            : page.map(bytes => {
                const row = JSON.parse(new TextDecoder().decode(bytes));
                row.fields[field.id].value = {
                  kind: "values",
                  values: [{ kind: "text", value: "违背原事件的当前值" }],
                };
                return new TextEncoder().encode(canonicalJson(row));
              });
      },
    };
    const accept = async (rollup: Parameters<typeof importReplicaRollup>[0]["rollup"]) => {
      restored = await importReplicaRollup({
        driver: target,
        configuration: { ...configuration, actor: "joined" },
        policies,
        options,
        schemaRevision: 1,
        rollup,
      });
    };
    await expect(publishReplicaRollup(provider, corrupted, accept)).rejects.toThrow(
      "当前状态与原基线完整重放不符"
    );
    expect([...objects.keys()].filter(name => name.includes("/rollups/manifests/"))).toEqual([]);
    expect(target.db.prepare("SELECT count(*) AS n FROM replica_state").get()).toEqual({ n: 0n });
    expect(target.db.prepare("SELECT count(*) AS n FROM entries").get()).toEqual({ n: 0n });
    expect(target.db.prepare("SELECT value FROM local_sentinel").all()).toEqual([
      { value: "本机原件" },
    ]);
    expect(source.db.prepare("SELECT hex(payload) AS payload FROM replica_events").all()).toEqual(
      before
    );
    expect(source.db.prepare("SELECT event_id FROM replica_outbox").all()).toEqual([
      { event_id: "writer#1" },
    ]);
    await publishReplicaRollup(provider, await prepareReplicaRollupSource(writer, 1), accept);
    expect(target.db.prepare("SELECT title FROM entries").all()).toEqual([{ title: "合法修改" }]);
    const root = resolve(
      process.cwd(),
      process.env.TAU_REPLICA_EVAL_ARTIFACTS ?? "../../output/replica-business",
      "rollup-maintenance-replay",
      randomUUID()
    );
    mkdirSync(root, { recursive: true });
    writeFileSync(resolve(root, "source.sqlite"), source.db.serialize());
    writeFileSync(resolve(root, "restored.sqlite"), target.db.serialize());
    console.info(`[rollup-maintenance-replay] ${root}`);
  } finally {
    await sync.stop();
    writer.close();
    if (restored) restored.close();
    else if (target.db.open) target.close();
  }
});

it("滚动核验只重放严格追加段，失去本机证明或收到迟到事件时独立核对全历史", async () => {
  const sql = "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT UNIQUE)";
  const configuration = { source: "rollup-prefix", epoch: "epoch", actor: "writer" };
  const policies = { entries: {} },
    options = { protocolEpoch: 1, compatibleReadEpochs: [] };
  const driver = () => {
    const result = new ReplicaDriver();
    result.db.exec(sql);
    return result;
  };
  const writer = await ReplicaStore.open(
    driver(),
    configuration,
    policies,
    undefined,
    undefined,
    {},
    options
  );
  const offline = await ReplicaStore.open(
    driver(),
    { ...configuration, actor: "late" },
    policies,
    writer.checkpoint(),
    undefined,
    {},
    options
  );
  const objects = new Map<string, Uint8Array>();
  const provider = {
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
  const sync = new AutomaticReplicaSync(writer, provider, 1, 600000);
  const build = (verification: RollupVerification) =>
    buildVerifiedReplicaRollup(
      writer,
      provider,
      1,
      policies,
      options,
      undefined,
      undefined,
      verification
    );
  try {
    offline.write(db => db.exec("INSERT INTO entries(title) VALUES('late')"));
    writer.write(db => db.exec("INSERT INTO entries(title) VALUES('before')"));
    writer.write(db => db.exec("INSERT INTO entries(title) VALUES('kept')"));
    await sync.start();
    const first: RollupVerification = {};
    const parent = await build(first);
    await receiveReplicaRollup(writer, parent, 1);
    writer.write(db => db.exec("UPDATE entries SET title='after' WHERE title='before'"));
    await sync.flush();
    const next: RollupVerification = { previous: first.confirmed };
    const successor = await build(next);
    expect(next).toMatchObject({ replayed: 1, reused: 2 });
    if (!first.confirmed) throw new Error("首轮未完成本机核验");
    // 新事件只改了第一行，第二行仍须由上次已验证状态独立推出。
    const valid = await prepareReplicaRollupSource(writer, 1);
    const forged = {
      ...valid,
      async *pages(kind: Parameters<typeof valid.pages>[0]) {
        for await (const page of valid.pages(kind)) {
          yield kind === "current"
            ? page.map(item =>
                new TextEncoder().encode(
                  new TextDecoder().decode(item).replace('"kept"', '"forged"')
                )
              )
            : page;
        }
      },
    };
    const badTarget = driver();
    const proof = first.confirmed;
    const baseline = bytesHash(new TextEncoder().encode(canonicalJson(valid.header.original)));
    const accept = async (rollup: typeof parent) => {
      const testStore = await importReplicaRollup(
        { driver: badTarget, configuration, policies, options, schemaRevision: 1, rollup },
        { baseline, session: {}, prior: { proof, material: parent } }
      );
      testStore.close();
    };
    try {
      await expect(publishReplicaRollup(provider, forged, accept)).rejects.toThrow(
        "当前状态与原基线完整重放不符"
      );
      expect(badTarget.db.prepare("SELECT title FROM entries").all()).toEqual([]);
    } finally {
      if (badTarget.db.open) badTarget.close();
    }
    const damaged: RollupVerification = {
      previous: { ...first.confirmed, inputs: "0".repeat(64) },
    };
    await build(damaged);
    expect(damaged).toMatchObject({ replayed: 3, reused: 0 });
    const oldPage = parent.manifest.parts.find(part => part.kind === "current");
    if (!oldPage) throw new Error("未找到旧状态页");
    const oldName = replicaRollupObjectRoot(parent.manifest) + "parts/" + oldPage.hash + ".bin";
    const bytes = objects.get(oldName);
    if (!bytes) throw new Error("未找到旧状态页原件");
    objects.set(oldName, bytes.slice(1));
    const corrupt: RollupVerification = { previous: first.confirmed };
    await build(corrupt);
    expect(corrupt).toMatchObject({ replayed: 3, reused: 0 });
    objects.set(oldName, bytes);
    const full: RollupVerification = {};
    expect((await build(full)).id).toBe(successor.id);
    expect(full).toMatchObject({ replayed: 3, reused: 0 });
    const joined = await importReplicaRollup({
      driver: driver(),
      configuration: { ...configuration, actor: "join" },
      policies,
      options,
      schemaRevision: 1,
      rollup: successor,
    });
    try {
      expect(joined.replayDiagnostics).toMatchObject({ mode: "full", events: 3 });
      expect(joined.logicalRows()).toEqual(writer.logicalRows());
    } finally {
      joined.close();
    }
    await receiveReplicaRollup(writer, successor, 1);
    for (const frame of offline.frames())
      objects.set(sync.eventsRoot + bytesHash(frame) + ".bin", frame);
    await sync.flush();
    const late: RollupVerification = { previous: next.confirmed };
    await build(late);
    expect(late).toMatchObject({ replayed: 4, reused: 0 });
  } finally {
    await sync.stop();
    offline.close();
    writer.close();
  }
});

it("没有旧分页索引时，头插、删除页首或同键改值后仍能复用未变的尾页并按序恢复", () => {
  const entry = (id: number, value = "原") => {
    const text = JSON.stringify([id, value]);
    const item = wireItem(Buffer.from(text));
    return { id, text, item: { ...item, boundary: bytesHash(Buffer.from(String(id))) } };
  };
  const archive = (rows: ReturnType<typeof entry>[]) => {
    const pages = new RollupPages("current");
    const planned = rows.flatMap(row => [...pages.add(row.item)]);
    planned.push(...pages.finish());
    const restored: string[] = [];
    const parts = planned.map(page => {
      const records = page.materialize();
      const { raw, bytes } = encodeReplicaRollupPage(records);
      const part = {
        kind: "current" as const,
        hash: bytesHash(bytes),
        items: records.length,
        rawBytes: raw.length,
        bytes: bytes.length,
      };
      for (const record of readReplicaRollupPage(bytes, part))
        restored.push(Buffer.from(record).toString());
      return part;
    });
    expect(restored).toEqual(rows.map(row => row.text));
    return parts;
  };
  const rows = Array.from({ length: 10_000 }, (_, index) => entry(index + 1));
  const original = archive(rows);
  const tail = original.at(-1);
  if (!tail || original.length < 3) throw new Error("样本需要独立的中间页和尾页");
  const first = rows[original[0].items];
  for (const changed of [
    [entry(0), ...rows],
    rows.filter(row => row !== first),
    rows.map(row => (row === first ? entry(row.id, "新") : row)),
  ]) {
    const updated = archive(changed);
    expect(updated.at(-1)?.hash).toBe(tail.hash);
  }
});

it("复用状态页只回读一次，坏页阻止封口，缺页和大字段补齐后可独立恢复", async () => {
  const configuration = { source: "rollup-pages", epoch: "epoch", actor: "writer" };
  const policies = { entries: {} },
    options = { protocolEpoch: 1, compatibleReadEpochs: [] };
  const driver = () => {
    const result = new ReplicaDriver();
    result.db.exec("CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)");
    return result;
  };
  const source = driver();
  source.db.prepare("INSERT INTO entries(title) VALUES(?)").run("x".repeat(1024 * 1024 + 1));
  source.db.exec(
    "WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<1100) INSERT INTO entries(title) SELECT i FROM ids"
  );
  const writer = await ReplicaStore.open(
    source,
    configuration,
    policies,
    undefined,
    undefined,
    {},
    options
  );
  const objects = new Map<string, Uint8Array>(),
    reads: string[] = [],
    writes: string[] = [];
  const provider = {
    async get(name: string) {
      reads.push(name);
      return objects.get(name)?.slice();
    },
    async putImmutable(name: string, bytes: Uint8Array) {
      writes.push(name);
      objects.set(name, bytes.slice());
    },
    async list(prefix: string) {
      return { names: [...objects.keys()].filter(name => name.startsWith(prefix)).sort() };
    },
  };
  const sync = new AutomaticReplicaSync(writer, provider, 1, 600000);
  const build = (verification: RollupVerification) =>
    buildVerifiedReplicaRollup(
      writer,
      provider,
      1,
      policies,
      options,
      undefined,
      undefined,
      verification
    );
  try {
    writer.write(db => db.exec("INSERT INTO entries(title) VALUES('before')"));
    await sync.start();
    const first: RollupVerification = {};
    const parent = await build(first);
    await receiveReplicaRollup(writer, parent, 1);
    writer.write(db => db.exec("UPDATE entries SET title='after' WHERE title='before'"));
    await sync.flush();
    const root = replicaRollupObjectRoot(parent.manifest);
    const page = parent.manifest.parts.find(part => part.kind === "current");
    const anchor = parent.manifest.parts.find(part => part.kind === "anchor");
    const chunk = [...objects.keys()].find(name => name.includes("/fields/chunks/"));
    if (!page || !anchor || !chunk) throw new Error("缺少带大字段的归档原件");
    const name = root + "parts/" + page.hash + ".bin";
    const missing = root + "parts/" + anchor.hash + ".bin";
    const original = objects.get(name);
    if (!original) throw new Error("缺少状态页原件");
    const broken = Uint8Array.from(original);
    broken[0] ^= 1;
    objects.set(name, broken);
    writes.length = 0;
    await expect(build({ previous: first.confirmed })).rejects.toThrow("REPLICA_ROLLUP_INVALID");
    expect(writes.some(key => key.startsWith(root + "manifests/"))).toBe(false);
    expect(objects.get(name)).toBe(broken);
    objects.set(name, original);
    objects.delete(missing);
    objects.delete(chunk);
    reads.length = writes.length = 0;
    const next: RollupVerification = { previous: first.confirmed };
    const successor = await build(next);
    expect(next.reusedPages).toBeGreaterThan(0);
    expect(successor.manifest.parts).toContainEqual(page);
    expect(reads.filter(key => key === name)).toHaveLength(1);
    expect(writes).not.toContain(name);
    expect(writes).toEqual(expect.arrayContaining([missing, chunk]));
    objects.delete(root + "manifests/" + parent.id + ".json");
    const joined = await importReplicaRollup({
      driver: driver(),
      configuration: { ...configuration, actor: "join" },
      policies,
      options,
      schemaRevision: 1,
      rollup: successor,
    });
    try {
      expect(joined.logicalRows()).toEqual(writer.logicalRows());
    } finally {
      joined.close();
    }
  } finally {
    await sync.stop();
    writer.close();
  }
});

it("文件滚动快照遇并发提交时保全原连接和新输入，释放所属副本后可重试", async () => {
  const driver = new ReplicaDriver();
  driver.db.exec("CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)");
  const policies = { entries: {} },
    options = { protocolEpoch: 1, compatibleReadEpochs: [] };
  const store = await ReplicaStore.open(
    driver,
    { source: "snapshot-race", epoch: "epoch", actor: "desktop" },
    policies,
    undefined,
    undefined,
    {},
    options
  );
  const files: string[] = [],
    backup = driver.db.backup.bind(driver.db);
  const intercepted = vi.spyOn(driver.db, "backup").mockImplementation(async (file, settings) => {
    files.push(file);
    const result = await backup(file, settings);
    store.write(db => db.exec("INSERT INTO entries(title)VALUES('并发新输入')"));
    return result;
  });
  try {
    await expect(
      openDesktopReplicaRollupSnapshot(store, policies, options, () => undefined)
    ).rejects.toThrow("REPLICA_ROLLUP_SOURCE_CHANGED");
    expect(files.every(file => !existsSync(file))).toBe(true);
    expect(driver.db.prepare("SELECT title FROM entries").all()).toEqual([{ title: "并发新输入" }]);
    expect(driver.db.prepare("SELECT event_id FROM replica_outbox").all()).toEqual([
      { event_id: "desktop#1" },
    ]);
    intercepted.mockRestore();
    const snapshot = await openDesktopReplicaRollupSnapshot(
        store,
        policies,
        options,
        () => undefined
      ),
      file = snapshot.store.driver.db.name;
    expect(snapshot.store.driver.db.prepare("SELECT title FROM entries").all()).toEqual([
      { title: "并发新输入" },
    ]);
    await snapshot.close();
    expect(existsSync(file)).toBe(false);
  } finally {
    intercepted.mockRestore();
    store.close();
  }
});

it.each(["普通追加", "增量游标随追加前进", "旧事件新组", "迟到删除", "切换目标"] as const)(
  "归档上传与核验期间发生%s，保全后写并且只接纳仍有效的固定版本",
  async scenario => {
    const source = new ReplicaDriver();
    const other = new ReplicaDriver();
    const schema = "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)";
    source.db.exec(schema + ";INSERT INTO entries(title) VALUES('base')");
    other.db.exec(schema);
    const scope = { source: "archive-fixed", epoch: "one", actor: "desktop" };
    const options = { protocolEpoch: 1, compatibleReadEpochs: [] };
    const policies = { entries: {} };
    const writer = await ReplicaStore.open(
      source,
      scope,
      policies,
      undefined,
      undefined,
      {},
      options
    );
    const phone = await ReplicaStore.open(
      other,
      { ...scope, actor: "phone" },
      policies,
      writer.checkpoint(),
      undefined,
      {},
      options
    );
    const objects = new Map<string, Uint8Array>();
    const manifests: string[] = [];
    const snapshots: string[] = [];
    const normal = scenario === "普通追加" || scenario === "增量游标随追加前进";
    const edit = (title: string) =>
      writer.write(db => db.prepare("UPDATE entries SET title=? WHERE id=1").run(title));
    let uploaded = false;
    let verifying = false;
    let checked = false;
    let interrupted = false;
    const provider = {
      targetIdentity: "initial",
      async index(_scope: string, receipt?: { cursor: string }) {
        if (scenario !== "增量游标随追加前进") return;
        const names = [...objects.keys()];
        return {
          binding: "a".repeat(64),
          cursor: String(names.length),
          names: names.slice(Number(receipt?.cursor ?? "0")),
          baseline: !receipt,
        };
      },
      async list(prefix: string) {
        return { names: [...objects.keys()].filter(key => key.startsWith(prefix)).sort() };
      },
      async get(name: string) {
        if (verifying && !checked && name.includes("/rollups/parts/")) {
          checked = true;
          if (normal) {
            edit("after-verify");
            await sync.syncNow();
          } else if (scenario === "迟到删除") {
            phone.write(db => db.exec("DELETE FROM entries"));
            await writer.receive(phone.frames()[0]);
            writer.reconcile();
          } else if (scenario === "旧事件新组") {
            writer.registerPublication({ id: "late-group", events: ["desktop#1", "desktop#2"] });
          } else provider.targetIdentity = "new";
        }
        return objects.get(name)?.slice();
      },
      async putImmutable(name: string, bytes: Uint8Array) {
        if (name.includes("/rollups/manifests/")) manifests.push(name);
        objects.set(name, bytes.slice());
        if (!uploaded && name.includes("/rollups/parts/")) {
          uploaded = true;
          if (normal) {
            edit("after-upload");
            await otherSync.start();
            phone.write(db => db.exec("INSERT INTO entries(title) VALUES('remote-tail')"));
            await otherSync.syncNow();
            await sync.syncNow();
          }
        }
      },
    };
    const sync = new AutomaticReplicaSync(writer, provider, 1, 600000);
    const otherSync = new AutomaticReplicaSync(phone, provider, 1, 600000);
    try {
      await otherSync.start();
      await otherSync.stop();
      edit("frozen");
      await sync.start();
      const previousCursor = writer.transferReceipt()?.cursor;
      if (scenario === "增量游标随追加前进" && !previousCursor)
        throw new Error("首次收发未建立游标");
      const maintenance = new ReplicaRollupMaintenance(
        writer,
        provider,
        1,
        policies,
        options,
        async check => {
          const copy = await openDesktopReplicaRollupSnapshot(writer, policies, options, check);
          snapshots.push(copy.store.driver.db.name);
          edit("after-copy");
          if (normal) {
            interrupted = true;
            await sync.syncNow();
          }
          return copy;
        },
        { events: 1, bytes: 1024, intervalMs: 0 }
      );
      const run = sync.maintain(context =>
        maintenance.run({
          ...context,
          shouldYield: () => interrupted,
          yieldToSync: async () => {
            context.check();
          },
          onProgress: progress => {
            if (progress.stage === "verifying-rollup") verifying = true;
          },
        })
      );
      if (scenario === "切换目标")
        await expect(run).rejects.toBeInstanceOf(ReplicaProviderSessionChanged);
      else await run;
      expect(snapshots).toHaveLength(1);
      expect(snapshots.every(file => !existsSync(file))).toBe(true);
      expect(uploaded && checked).toBe(true);
      const visible = () =>
        source.db.prepare("SELECT title FROM entries ORDER BY id").pluck().all();
      if (normal) {
        if (previousCursor)
          expect(Number(writer.transferReceipt()?.cursor)).toBeGreaterThan(Number(previousCursor));
        expect(manifests).toHaveLength(1);
        const receipt = writer.rollupReceipt();
        if (!receipt) throw new Error("普通追加不应撤销原快照");
        expect(JSON.parse(receipt.manifest).covered).toEqual({ desktop: "1" });
        expect(visible()).toEqual(["after-verify", "remote-tail"]);
        expect(writer.localSequence()).toBe("4");
        for (const frame of writer.frames())
          expect(objects.get(sync.eventsRoot + bytesHash(frame) + ".bin")).toEqual(
            Buffer.from(frame)
          );
        writer.assertOriginalReplay();
      } else {
        expect(manifests).toEqual([]);
        expect(writer.rollupReceipt()).toBeUndefined();
        expect(visible()).toEqual(scenario === "迟到删除" ? [] : ["after-copy"]);
        expect(source.db.prepare("SELECT event_id FROM replica_outbox").pluck().all()).toContain(
          "desktop#2"
        );
      }
    } finally {
      await sync.stop();
      await otherSync.stop();
      writer.close();
      phone.close();
    }
  }
);

it("后台整理退出后从失败时刻退避，普通事件照常发送，之后能重建并接纳快照", async () => {
  const driver = new ReplicaDriver();
  driver.db.exec("CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)");
  const policies = { entries: {} },
    options = { protocolEpoch: 1, compatibleReadEpochs: [] };
  const source = await ReplicaStore.open(
    driver,
    { source: "rollup-retry", epoch: "epoch", actor: "desktop" },
    policies,
    undefined,
    undefined,
    {},
    options
  );
  const files = new Map<string, Uint8Array>();
  const provider = {
    async get(name: string) {
      return files.get(name)?.slice();
    },
    async putImmutable(name: string, bytes: Uint8Array) {
      files.set(name, bytes.slice());
    },
    async list(prefix: string) {
      return { names: [...files.keys()].filter(name => name.startsWith(prefix)).sort() };
    },
  };
  let interrupted = false,
    deferred = false,
    failed = false,
    released = false;
  const maintenance = new ReplicaRollupMaintenance(
    source,
    provider,
    1,
    policies,
    options,
    async check => {
      if (!interrupted) {
        interrupted = true;
        source.write(db => db.exec("INSERT INTO entries(title) VALUES('during-backup')"));
        check();
      }
      if (!failed)
        return {
          async execute(_existing, context) {
            if (!deferred) {
              source.write(db => db.exec("INSERT INTO entries(title) VALUES('during-replay')"));
              if (context.shouldYield?.()) return undefined;
            }
            // 现场完整回放比检查间隔更长，开始时间不能作为下次重试的起点。
            vi.advanceTimersByTime(120_000);
            failed = true;
            throw new Error("REPLICA_ROLLUP_PROCESS_EXIT");
          },
          async close() {
            if (failed) released = true;
            else deferred = true;
          },
        };
      return openDesktopReplicaRollupSnapshot(source, policies, options, check);
    },
    { events: 1, bytes: 1024, intervalMs: 60_000 }
  );
  const sync = new AutomaticReplicaSync(
    source,
    provider,
    1,
    600000,
    undefined,
    undefined,
    undefined,
    context => maintenance.run(context)
  );
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    source.write(db => db.exec("INSERT INTO entries(title) VALUES('first')"));
    await sync.start();
    expect(source.rollupReceipt()).toBeUndefined();
    expect(released).toBe(false);
    for (const frame of source.frames())
      expect(files.get(sync.eventsRoot + bytesHash(frame) + ".bin")).toEqual(Buffer.from(frame));
    // 新输入打断的是备份，下一次例行检查仍要执行，不能算作整理失败而长时间退避。
    vi.advanceTimersByTime(61_000);
    await sync.flush();
    expect(deferred).toBe(true);
    expect(source.rollupReceipt()).toBeUndefined();
    expect([...files.keys()].some(name => name.includes("/manifests/"))).toBe(false);
    for (const frame of source.frames())
      expect(files.get(sync.eventsRoot + bytesHash(frame) + ".bin")).toEqual(Buffer.from(frame));
    vi.advanceTimersByTime(61_000);
    await sync.flush();
    expect(released).toBe(true);
    expect(source.rollupReceipt()).toBeUndefined();
    vi.advanceTimersByTime(61_000);
    source.write(db => db.exec("INSERT INTO entries(title) VALUES('second')"));
    await sync.flush();
    expect(source.rollupReceipt()).toBeUndefined();
    const frames = source.frames();
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames)
      expect(files.get(sync.eventsRoot + bytesHash(frame) + ".bin")).toEqual(Buffer.from(frame));
    vi.advanceTimersByTime(3_600_000);
    await sync.flush();
    const receipt = source.rollupReceipt();
    if (!receipt) throw new Error("退避后未生成可恢复快照");
    expect(
      [...files.keys()].some(name => name.endsWith("/manifests/" + receipt.id + ".json"))
    ).toBe(true);
  } finally {
    vi.useRealTimers();
    await sync.stop();
    source.close();
  }
});

it("前代存在已裁决冲突时共同水位停滞不重复创建归档，慢端追平后仍能生成后继", async () => {
  const left = new ReplicaDriver(),
    right = new ReplicaDriver();
  for (const driver of [left, right])
    driver.db.exec("CREATE TABLE entries(id TEXT PRIMARY KEY NOT NULL,title TEXT NOT NULL UNIQUE)");
  const scope = { source: "common-progress", epoch: "one", actor: "desktop" };
  const policies = { entries: {} };
  const options = { protocolEpoch: 1, compatibleReadEpochs: [] };
  const writer = await ReplicaStore.open(left, scope, policies, undefined, undefined, {}, options);
  const phone = await ReplicaStore.open(
    right,
    { ...scope, actor: "phone" },
    policies,
    writer.checkpoint(),
    undefined,
    {},
    options
  );
  const files = new Map<string, Uint8Array>();
  const provider = {
    async get(name: string) {
      return files.get(name)?.slice();
    },
    async putImmutable(name: string, bytes: Uint8Array) {
      if (files.has(name)) expect(files.get(name)).toEqual(bytes);
      files.set(name, bytes.slice());
    },
    async list(prefix: string) {
      return { names: [...files.keys()].filter(name => name.startsWith(prefix)).sort() };
    },
  };
  const snapshots: string[] = [];
  const maintenance = new ReplicaRollupMaintenance(
    writer,
    provider,
    1,
    policies,
    options,
    check => {
      snapshots.push(writer.localSequence());
      return openDesktopReplicaRollupSnapshot(writer, policies, options, check);
    },
    { events: 1, bytes: 1024 * 1024, intervalMs: 0 }
  );
  const desktopSync = new AutomaticReplicaSync(
    writer,
    provider,
    1,
    600000,
    undefined,
    undefined,
    undefined,
    context => maintenance.run(context)
  );
  const phoneSync = new AutomaticReplicaSync(phone, provider, 1, 600000);
  const round = async (sync: AutomaticReplicaSync) => {
    await sync.start();
    await sync.stop();
  };
  try {
    phone.write(db => db.exec("INSERT INTO entries VALUES('mobile-key','first')"));
    writer.write(db => db.exec("INSERT INTO entries VALUES('desktop-key','first')"));
    await round(phoneSync);
    await round(desktopSync);
    expect(writer.outcomes().some(outcome => outcome.status === "conflict")).toBe(true);
    const first = writer.rollupReceipt();
    if (!first) throw new Error("首份归档未生成");
    await round(phoneSync);
    await round(desktopSync);
    expect(writer.peerView().devices.map(device => device.watermark?.rollup)).toEqual([
      first.id,
      first.id,
    ]);
    const before = [...snapshots];
    writer.write(db => db.exec("INSERT INTO entries VALUES('second','later')"));
    await round(desktopSync);
    await round(desktopSync);
    expect(snapshots).toEqual(before);
    expect(writer.rollupReceipt()?.id).toBe(first.id);
    await round(phoneSync);
    expect(right.db.prepare("SELECT title FROM entries ORDER BY title").pluck().all()).toEqual([
      "first",
      "later",
    ]);
    await round(desktopSync);
    const next = writer.rollupReceipt();
    if (!next) throw new Error("共同水位推进后未生成后继");
    expect(next.id).not.toBe(first.id);
    expect(JSON.parse(next.manifest).covered.desktop).toBe("2");
  } finally {
    await desktopSync.stop();
    await phoneSync.stop();
    writer.close();
    phone.close();
  }
});
