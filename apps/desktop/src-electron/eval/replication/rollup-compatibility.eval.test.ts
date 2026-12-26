// @vitest-environment node
import { afterAll, beforeAll, expect, it, describe } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ReplicaStore } from "@tau/database-replication/store";
import {
  buildReplicaArchive,
  openReplicaArchive,
} from "@tau/database-replication/archive-baseline";
import { readReplicaArchiveState } from "@tau/database-replication/archive-coordinator";
import { resumeReplicaArchive } from "@tau/database-replication/archive-resume";
import { importReplicaRollup } from "@tau/database-replication/rollup-import";
import { standaloneImage } from "@tau/database-replication/physical";
import type { ReplicaCheckpoint } from "@tau/db-schema/replication";
import {
  loadEngine,
  startVersionServer,
  type Version,
  type Engine,
} from "./rollup-version-fixture";

let directory: string;
let server: Awaited<ReturnType<typeof startVersionServer>>;
const engines = new Map<Version, Engine>();
const options = { protocolEpoch: 1, compatibleReadEpochs: [], metadataStorage: 2 as const };
const policies = { entries: {} };
const sql =
  "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL,body BLOB)";
function engine(version: Version) {
  const value = engines.get(version);
  if (!value) throw new Error("缺少版本 " + version);
  return value;
}
const revision = 59;
function fixture(indexed = true, projection = false) {
  const rules = projection
    ? { ...policies, entry_projection: { scope: "projection" as const } }
    : policies;
  const source = randomUUID(),
    scope = { source, epoch: "mixed" };
  const client = server.client();
  const opened = new Set<ReplicaStore>();
  async function open(
    version: Version,
    actor: string,
    checkpoint?: ReplicaCheckpoint,
    image?: Uint8Array
  ) {
    const api = engine(version);
    const handheld = !actor.startsWith("desktop");
    const driver = handheld
      ? (await api.WasmReplicaRuntime.create()).open(image)
      : new api.ReplicaDriver({}, join(directory, source + "-" + actor + ".db"));
    if (!driver.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='entries'").get())
      driver.db.exec(sql);
    if (projection)
      driver.db.exec(
        "CREATE TABLE IF NOT EXISTS entry_projection(id INTEGER PRIMARY KEY REFERENCES entries(id) ON DELETE RESTRICT)"
      );
    const store = await api.ReplicaStore.open(
      driver,
      { ...scope, actor },
      rules,
      checkpoint,
      undefined,
      {},
      options
    );
    opened.add(store);
    const provider = client.provider(api, scope, indexed);
    const maintenance = handheld
      ? undefined
      : new api.ReplicaRollupMaintenance(
          store,
          provider,
          revision,
          rules,
          options,
          check => api.openDesktopReplicaRollupSnapshot(store, rules, options, check),
          { events: 100000, bytes: 1024 ** 3, intervalMs: 0 }
        );
    const sync = async (maintain = false) => {
      const task = new api.AutomaticReplicaSync(
        store,
        provider,
        revision,
        600000,
        undefined,
        undefined,
        undefined,
        maintain && maintenance ? ctx => maintenance.run(ctx) : undefined
      );
      try {
        await task.start();
        expect(task.status.phase).toBe("idle");
        return task.status.recentRounds?.find(round => round.rollup)?.rollup;
      } finally {
        await task.stop();
      }
    };
    const write = (title: string) =>
      store.write(db =>
        db.prepare("INSERT INTO entries(title,body) VALUES(?,?)").run(title, Buffer.from(title))
      );
    const close = () => {
      opened.delete(store);
      store.close();
    };
    return {
      api,
      store,
      provider,
      write,
      sync,
      close,
      receipt: () =>
        store.rollupReceipt({ requireFrameIndex: true, coverageTarget: provider.targetIdentity }),
      async publish() {
        const snapshot = await api.buildVerifiedReplicaRollup(
          store,
          provider,
          revision,
          rules,
          options
        );
        await api.receiveReplicaRollup(store, snapshot, revision);
        const witness = store.rollupReceipt({ requireFrameIndex: true });
        if (!witness) throw new Error("维护端完整回执缺失");
        return {
          snapshot,
          witness,
          parts: api.replicaRollupObjectRoot(snapshot.manifest) + "parts/",
        };
      },
    };
  }
  return {
    scope,
    client,
    open,
    events: engine("next").libraryObjectRoot(scope.source, scope.epoch) + "data/epoch-1/events/",
    close() {
      for (const store of opened) store.close();
    },
  };
}
function audit(store: ReplicaStore, titles: string[]) {
  expect(store.driver.db.prepare("SELECT title FROM entries ORDER BY title").pluck().all()).toEqual(
    [...titles].sort()
  );
  expect(store.driver.db.pragma("foreign_key_check")).toEqual([]);
  expect(store.driver.db.pragma("quick_check", { simple: true })).toBe("ok");
  expect(
    store.driver.db.prepare("SELECT status FROM replica_inbox WHERE status<>'known'").all()
  ).toEqual([]);
  expect(store.outcomes().filter(row => row.status !== "applied")).toEqual([]);
}
const combinations: [Version, Version][] = [
  ["desktop", "phone"],
  ["desktop", "next"],
  ["next", "phone"],
  ["next", "next"],
  ["desktop", "patched"],
  ["next", "patched"],
];
describe.runIf(process.env.TAU_ROLLUP_COMPAT === "1")("跨版本快照互通", () => {
  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), "tau-mixed-rollup-"));
    server = await startVersionServer(directory);
    for (const version of [
      "desktop",
      "phone",
      "patched",
      "releasedDesktop",
      "releasedPhone",
      "next",
    ] as const)
      engines.set(version, await loadEngine(directory, version));
  }, 90000);
  afterAll(async () => {
    await server?.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  it.each(["desktop", "phone"] as const)(
    "v0.78.4 与 mobile-v0.13.3 从 %s 起逐台升级，待发和离线删改在重开后恰好收发一次",
    async first => {
      const f = fixture(first === "desktop");
      try {
        const desktop = await f.open("releasedDesktop", "desktop");
        const phone = await f.open("releasedPhone", "phone", desktop.store.checkpoint());
        const peers = { desktop, phone };
        const second = first === "desktop" ? "phone" : "desktop";
        const state = (actor: keyof typeof peers) => {
          const { store, api } = peers[actor];
          return {
            configuration: store.configuration,
            checkpoint: store.checkpointSource().header.id,
            ownSequence: store.localSequence(),
            outbox: store.driver.db
              .prepare("SELECT event_id FROM replica_outbox ORDER BY event_id")
              .pluck()
              .all(),
            frames: store.frames().map(api.bytesHash).sort(),
          };
        };
        const upgrade = async (actor: keyof typeof peers) => {
          const original = state(actor);
          const old = peers[actor];
          const image = actor === "phone" ? old.store.driver.db.serialize() : undefined;
          old.close();
          peers[actor] = await f.open("next", actor, undefined, image);
          expect(state(actor)).toEqual(original);
          peers[actor].store.assertOriginalReplay();
        };
        desktop.write("shared");
        await desktop.sync();
        await phone.sync();
        await desktop.sync();
        const { witness } = await desktop.publish();
        await desktop.sync();
        await phone.sync();
        const backup = phone.store.driver.db.serialize();
        peers[first].write("queued");
        expect(state(first).outbox).toContain(first + "#" + state(first).ownSequence);
        await upgrade(first);
        const upgraded = peers[first],
          legacy = peers[second];
        upgraded.store.write(db => db.exec("DELETE FROM entries WHERE title='shared'"));
        legacy.store.write(db => db.exec("UPDATE entries SET title='late' WHERE title='shared'"));
        upgraded.write("upgraded");
        legacy.write("legacy");
        await upgraded.sync();
        await legacy.sync();
        await upgraded.sync();
        const titles = ["queued", "upgraded", "legacy"];
        for (const peer of [upgraded, legacy]) {
          audit(peer.store, titles);
          expect(peer.receipt()?.id).toBe(witness.id);
        }
        const shared = state(first).frames;
        expect(shared).toEqual(state(second).frames);
        const cache = await upgraded.store.buildLocalReplayBaseline();
        expect(upgraded.store.assertLocalReplay(cache)).toBe(true);
        expect(upgraded.store.replayDiagnostics.events).toBeLessThan(shared.length);
        expect(state(first).frames).toEqual(shared);
        legacy.write("last-offline");
        expect(state(second).outbox).toContain(second + "#" + state(second).ownSequence);
        await upgrade(second);
        peers[second].write("both-current");
        await peers[second].sync();
        await peers[first].sync();
        await peers[second].sync();
        const expected = [...titles, "last-offline", "both-current"];
        for (const actor of [first, second] as const) {
          await upgrade(actor);
          audit(peers[actor].store, expected);
        }
        const latest = state("phone");
        peers.phone.close();
        peers.phone = await f.open("next", "phone", undefined, backup);
        await peers.phone.sync();
        audit(peers.phone.store, expected);
        expect(state("phone").frames).toEqual(latest.frames);
        expect(state("phone").ownSequence).toBe(latest.ownSequence);
        peers.phone.write("after-backup");
        expect(BigInt(state("phone").ownSequence)).toBe(BigInt(latest.ownSequence) + 1n);
        await peers.phone.sync();
        await peers.desktop.sync();
        audit(peers.desktop.store, [...expected, "after-backup"]);
        expect(peers.desktop.store.logicalRows()).toEqual(peers.phone.store.logicalRows());
        expect(state("phone").frames).toEqual(state("desktop").frames);
      } finally {
        f.close();
      }
    },
    30000
  );
  it.each(["releasedDesktop", "releasedPhone"] as const)(
    "%s 不能把已压实库当原始全史打开，新版可接管早期归档后继续写入",
    async version => {
      const f = fixture();
      try {
        const writer = await f.open("next", "desktop");
        writer.write("covered");
        writer.write("tail");
        await writer.sync();
        const { store } = writer;
        const checkpoint = store.publicationCheckpointHeader().id;
        const task = {
          ...f.scope,
          profile: store.profile.hash,
          schemaRevision: revision,
          protocolEpoch: 1,
          checkpoint,
          target: "b".repeat(64),
          parent: checkpoint,
          owner: "desktop",
          round: randomUUID(),
          revision: 1,
          members: ["desktop"],
          candidate: { desktop: "1" },
          covered: {},
        };
        const cloud = new Map<string, Uint8Array>();
        const provider = {
          get: async (name: string) => cloud.get(name)?.slice(),
          putImmutable: async (name: string, bytes: Uint8Array) => {
            cloud.set(name, bytes.slice());
          },
        };
        const check = () => undefined;
        const root = await buildReplicaArchive({
          store,
          provider,
          task,
          schemaRevision: revision,
          policies,
          options,
          check,
        });
        if (!root) throw new Error("未发布正式根");
        const state = readReplicaArchiveState(
          { ...task, since: 1, parent: root, covered: task.candidate, committed: { task, root } },
          task
        );
        const released = engine(version);
        const copy = async (api: Engine, db: ReplicaStore["driver"]["db"]) => {
          const bytes = standaloneImage(db.serialize());
          return version === "releasedPhone"
            ? (await api.WasmReplicaRuntime.create()).open(bytes)
            : new api.ReplicaDriver({}, bytes);
        };
        const rejectDowngrade = async (active: ReplicaStore) => {
          const driver = await copy(released, active.driver.db);
          try {
            const opened = await released.ReplicaStore.open(
              driver,
              active.configuration,
              policies,
              undefined,
              undefined,
              {},
              { ...options, initialization: "resume" }
            ).then(
              previous => {
                previous.close({ keepDatabase: true });
                return "accepted";
              },
              error => String(error)
            );
            expect(opened).toContain("REPLICA_STORAGE_DAMAGED");
            expect(
              driver.db.prepare("SELECT title FROM entries ORDER BY title").pluck().all()
            ).toEqual(
              active.driver.db.prepare("SELECT title FROM entries ORDER BY title").pluck().all()
            );
          } finally {
            if (driver.db.open) driver.close();
          }
        };
        const current = engine("next");
        const driver =
          version === "releasedPhone"
            ? (await current.WasmReplicaRuntime.create()).open()
            : new current.ReplicaDriver();
        driver.db.exec(sql);
        const joined = await importReplicaRollup({
          driver,
          configuration: { ...f.scope, actor: "joined" },
          policies,
          options,
          schemaRevision: revision,
          rollup: await openReplicaArchive(provider, task, root),
        });
        try {
          await rejectDowngrade(joined);
        } finally {
          joined.close();
        }
        expect(await resumeReplicaArchive({ store, state, provider, check })).toBe(true);
        await rejectDowngrade(store);
        writer.write("after");
        await rejectDowngrade(store);
        const early = await copy(current, store.driver.db);
        // 最早一批测试归档已有边界，仅缺能让旧版停止的本机标记。
        early.db.exec("UPDATE replica_state SET materialized=CAST('replica-rows-v3' AS BLOB)");
        const upgraded = await ReplicaStore.open(
          early,
          store.configuration,
          policies,
          undefined,
          undefined,
          {},
          { ...options, initialization: "resume" }
        );
        try {
          upgraded.assertOriginalReplay();
          expect(upgraded.replayDiagnostics.events).toBe(2);
          expect(upgraded.archiveStart()).toMatchObject({ root, covered: task.candidate });
          audit(upgraded, ["covered", "tail", "after"]);
          await rejectDowngrade(upgraded);
          upgraded.write(db => db.exec("INSERT INTO entries(title) VALUES('continued')"));
          expect(upgraded.localSequence()).toBe("4");
          await rejectDowngrade(upgraded);
        } finally {
          upgraded.close();
        }
      } finally {
        f.close();
      }
    },
    30000
  );
  for (const indexed of [true, false])
    it.each(combinations)(
      `%s 桌面与 %s 手机通过${indexed ? "增量游标" : "普通列举"}归档、冷开和双向离线编辑均收敛`,
      async (d, m) => {
        const f = fixture(indexed);
        try {
          const desktop = await f.open(d, "desktop");
          let phone = await f.open(m, "phone", desktop.store.checkpoint());
          await phone.sync();
          desktop.write("first");
          desktop.write("second");
          await desktop.sync();
          await phone.sync();
          await desktop.sync();
          audit(phone.store, ["first", "second"]);
          const { witness, snapshot, parts } = await desktop.publish();
          await desktop.sync();
          f.client.transfers.length = 0;
          await phone.sync();
          const reads = f.client.transfers.filter(
            r => r.method === "downloadFile" && r.name.startsWith(parts)
          );
          const fast = d === "next" && m === "next";
          expect(phone.receipt()).toEqual(witness);
          if (fast) {
            expect(reads).toEqual([]);
            expect(phone.store.rollupReceipt()).toBeUndefined();
          } else {
            expect(reads.length).toBeGreaterThan(0);
            expect(phone.store.rollupReceipt()).toEqual(witness);
          }
          await desktop.sync();
          expect(
            desktop.api.replicaRollupBarrier(witness, snapshot.manifest, desktop.store.peerView())
          ).toBe(true);
          const image = phone.store.driver.db.serialize();
          phone.close();
          phone = await f.open(m, "phone", undefined, image);
          f.client.transfers.length = 0;
          await phone.sync();
          expect(phone.receipt()).toEqual(witness);
          expect(f.client.transfers.filter(r => r.name.startsWith(parts))).toEqual([]);
          phone.write("offline-phone");
          desktop.write("offline-desktop");
          await desktop.sync();
          await phone.sync();
          await desktop.sync();
          await phone.sync();
          const titles = ["first", "second", "offline-phone", "offline-desktop"];
          audit(desktop.store, titles);
          audit(phone.store, titles);
          expect(phone.store.logicalRows()).toEqual(desktop.store.logicalRows());
        } finally {
          f.close();
        }
      },
      30000
    );

  it.each(combinations)(
    "%s 维护端等待 %s 设备确认，裁剪后新旧手机均可从空库恢复",
    async (d, m) => {
      const f = fixture();
      try {
        const desktop = await f.open(d, "desktop");
        const phone = await f.open(m, "phone", desktop.store.checkpoint());
        await phone.sync();
        desktop.write("archived");
        await desktop.sync();
        const { snapshot, witness } = await desktop.publish();
        const { events } = f;
        const originals = await desktop.provider.listAll(events);
        expect(originals.length).toBeGreaterThan(0);
        await desktop.sync(true);
        expect(await desktop.provider.listAll(events)).toEqual(originals);
        await phone.sync();
        audit(phone.store, ["archived"]);
        expect(phone.receipt()).toEqual(witness);
        await desktop.sync(true);
        expect(await desktop.provider.listAll(events)).toEqual([]);
        for (const version of ["phone", "next"] as const) {
          const api = engine(version);
          const driver = (await api.WasmReplicaRuntime.create()).open();
          driver.db.exec(sql);
          const reader = f.client.provider(api, f.scope);
          const rollup = await api.readReplicaRollup(reader, {
            ...f.scope,
            protocolEpoch: 1,
            id: snapshot.id,
          });
          const joined = await api.importReplicaRollup({
            driver,
            configuration: { ...f.scope, actor: "new-" + version },
            policies,
            options,
            schemaRevision: revision,
            rollup,
          });
          try {
            audit(joined, ["archived"]);
            expect(joined.logicalRows()).toEqual(desktop.store.logicalRows());
          } finally {
            joined.close();
          }
        }
        phone.write("after-prune");
        await phone.sync();
        await desktop.sync();
        audit(desktop.store, ["archived", "after-prune"]);
      } finally {
        f.close();
      }
    },
    30000
  );

  it("旧维护端遇到轻量确认保留旧事件，升级后重新核验并成功裁剪", async () => {
    const f = fixture();
    try {
      let desktop = await f.open("next", "desktop");
      const phone = await f.open("next", "phone", desktop.store.checkpoint());
      await phone.sync();
      desktop.write("retained");
      await desktop.sync();
      await phone.sync();
      await desktop.sync();
      const { snapshot, witness } = await desktop.publish();
      await desktop.sync();
      await phone.sync();
      expect(phone.store.rollupReceipt()).toBeUndefined();
      expect(phone.receipt()).toEqual(witness);
      const { events } = f;
      const originals = await desktop.provider.listAll(events);
      expect(originals.length).toBeGreaterThan(0);
      desktop.close();
      desktop = await f.open("desktop", "desktop");
      await desktop.sync(true);
      expect(
        desktop.api.replicaRollupBarrier(witness, snapshot.manifest, desktop.store.peerView())
      ).toBe(false);
      expect(await desktop.provider.listAll(events)).toEqual(originals);
      desktop.close();
      desktop = await f.open("next", "desktop");
      await desktop.sync(true);
      expect(await desktop.provider.listAll(events)).toEqual([]);
      audit(desktop.store, ["retained"]);
    } finally {
      f.close();
    }
  }, 30000);

  it.each(["phone", "patched", "desktop"] as const)(
    "从 %s 升级后退回，再升级仍保存离线写入和事件身份",
    async old => {
      const f = fixture();
      try {
        const desktop = await f.open("next", "desktop");
        const actor = old === "desktop" ? "desktop-b" : "phone";
        let receiver = await f.open(old, actor, desktop.store.checkpoint());
        const reopen = async (version: Version) => {
          const image = old === "desktop" ? undefined : receiver.store.driver.db.serialize();
          receiver.close();
          receiver = await f.open(version, actor, undefined, image);
        };
        await receiver.sync();
        desktop.write("one");
        await desktop.sync();
        await receiver.sync();
        await desktop.sync();
        const { witness } = await desktop.publish();
        await desktop.sync();
        await reopen("next");
        await receiver.sync();
        expect(receiver.receipt()).toEqual(witness);
        expect(receiver.store.rollupReceipt()).toBeUndefined();
        receiver.write("offline-upgraded");
        await reopen(old);
        audit(receiver.store, ["one", "offline-upgraded"]);
        await receiver.sync();
        await desktop.sync();
        // 旧版还可能完整接纳同一份清单。再次升级不得把完整水位降为覆盖确认。
        expect(receiver.store.rollupReceipt()).toEqual(witness);
        await reopen("next");
        await receiver.sync();
        await desktop.sync();
        expect(
          desktop.store.peerView().devices.find(device => device.actor === actor)?.watermark?.rollup
        ).toBe(witness.id);
        await reopen(old);
        desktop.write("two");
        await desktop.sync();
        await receiver.sync();
        audit(receiver.store, ["one", "offline-upgraded", "two"]);
        // 降级期间旧端把更新的完整回执写回数据库，升级后不能继续宣告较早的覆盖水位。
        const successor = await desktop.publish();
        await desktop.sync();
        await receiver.sync();
        expect(receiver.store.rollupReceipt()).toEqual(successor.witness);
        receiver.write("offline-old");
        await reopen("next");
        expect(receiver.receipt()).toEqual(successor.witness);
        await receiver.sync();
        await desktop.sync();
        expect(
          desktop.api.replicaRollupBarrier(
            successor.witness,
            successor.snapshot.manifest,
            desktop.store.peerView()
          )
        ).toBe(true);
        audit(desktop.store, ["one", "two", "offline-old", "offline-upgraded"]);
        expect(receiver.store.logicalRows()).toEqual(desktop.store.logicalRows());
        expect(receiver.store.frames().map(receiver.api.bytesHash).sort()).toEqual(
          desktop.store.frames().map(desktop.api.bytesHash).sort()
        );
      } finally {
        f.close();
      }
    },
    30000
  );

  it.each(["缺失", "截断", "等长错误"] as const)(
    "索引%s时仍能回退到完整快照，不签发轻量确认",
    async fault => {
      const f = fixture();
      try {
        const desktop = await f.open("next", "desktop");
        const phone = await f.open("next", "phone", desktop.store.checkpoint());
        await phone.sync();
        desktop.write("recovered");
        await desktop.sync();
        await phone.sync();
        await desktop.sync();
        const { snapshot, witness, parts } = await desktop.publish();
        const index =
          desktop.api.replicaRollupObjectRoot(snapshot.manifest) +
          "frame-index/" +
          snapshot.id +
          ".bin";
        const bytes = await desktop.provider.get(index);
        if (!bytes?.length) throw new Error("未生成索引");
        await desktop.provider.deleteObjects?.([index]);
        if (fault !== "缺失")
          await desktop.provider.putImmutable(
            index,
            fault === "截断" ? bytes.slice(1) : new Uint8Array(bytes.length)
          );
        await desktop.sync();
        f.client.transfers.length = 0;
        await phone.sync();
        expect(phone.store.rollupReceipt()).toEqual(witness);
        expect(
          f.client.transfers.some(r => r.method === "downloadFile" && r.name.startsWith(parts))
        ).toBe(true);
        audit(phone.store, ["recovered"]);
      } finally {
        f.close();
      }
    },
    30000
  );

  it.each(["缺失", "损坏"] as const)(
    "三端混跑时旧手机离线或归档分片%s均阻止裁剪，修复后才回收",
    async fault => {
      const f = fixture();
      try {
        const desktop = await f.open("next", "desktop");
        const checkpoint = desktop.store.checkpoint();
        const old = await f.open("phone", "old", checkpoint);
        const phone = await f.open("next", "new", checkpoint);
        await old.sync();
        await phone.sync();
        desktop.write("protected");
        await desktop.sync();
        await phone.sync();
        await desktop.sync();
        const { snapshot, witness, parts } = await desktop.publish();
        await desktop.sync();
        await phone.sync();
        expect(phone.receipt()).toEqual(witness);
        expect(phone.store.rollupReceipt()).toBeUndefined();
        const originals = await desktop.provider.listAll(f.events);
        expect(originals.length).toBeGreaterThan(0);
        await desktop.sync(true);
        expect(await desktop.provider.listAll(f.events)).toEqual(originals);
        await old.sync();
        expect(old.store.rollupReceipt()).toEqual(witness);
        audit(old.store, ["protected"]);
        const part = snapshot.manifest.parts.find(p => p.kind === "current");
        if (!part) throw new Error("缺少快照当前行");
        const name = parts + part.hash + ".bin";
        const bytes = await desktop.provider.get(name);
        if (!bytes) throw new Error("缺少分片");
        await desktop.provider.deleteObjects?.([name]);
        if (fault === "损坏")
          await desktop.provider.putImmutable(name, new Uint8Array(bytes.length));
        f.client.transfers.length = 0;
        await desktop.sync(true);
        expect(f.client.transfers.some(r => r.name === name)).toBe(true);
        expect(
          desktop.api.replicaRollupBarrier(witness, snapshot.manifest, desktop.store.peerView())
        ).toBe(true);
        expect(await desktop.provider.listAll(f.events)).toEqual(originals);
        if (fault === "损坏") await desktop.provider.deleteObjects?.([name]);
        await desktop.provider.putImmutable(name, bytes);
        await desktop.sync(true);
        expect(await desktop.provider.listAll(f.events)).toEqual([]);
        old.write("offline-old");
        phone.write("offline-next");
        await old.sync();
        await phone.sync();
        await desktop.sync();
        await old.sync();
        for (const peer of [desktop, old, phone])
          audit(peer.store, ["protected", "offline-old", "offline-next"]);
      } finally {
        f.close();
      }
    },
    30000
  );

  // 原现场为白板投影的 RESTRICT 阻止手机回放删除。旧版失败后保留数据库原样升级。
  it.each(combinations)(
    "%s 桌面发出删除后 %s 手机的投影外键回放与升级恢复",
    async (d, m) => {
      const f = fixture(true, true);
      try {
        const desktop = await f.open(d, "desktop");
        let phone = await f.open(m, "phone", desktop.store.checkpoint());
        await phone.sync();
        desktop.write("whiteboard");
        await desktop.sync();
        await phone.sync();
        phone.store.driver.db.exec("INSERT INTO entry_projection SELECT id FROM entries");
        desktop.store.write(db => db.exec("DELETE FROM entries"));
        await desktop.sync();
        if (m === "phone") {
          await expect(phone.sync()).rejects.toThrow("同步原生回放失败: 19");
          expect(phone.store.driver.db.prepare("SELECT title FROM entries").pluck().all()).toEqual([
            "whiteboard",
          ]);
          const image = phone.store.driver.db.serialize();
          phone.close();
          phone = await f.open(d === "desktop" ? "patched" : "next", "phone", undefined, image);
        }
        await phone.sync();
        audit(phone.store, []);
        expect(phone.store.driver.db.prepare("SELECT id FROM entry_projection").all()).toEqual([]);
        expect(phone.store.logicalRows()).toEqual(desktop.store.logicalRows());
      } finally {
        f.close();
      }
    },
    30000
  );

  it.each([
    ["desktop", "desktop"],
    ["desktop", "next"],
    ["next", "desktop"],
    ["next", "next"],
  ] as const)(
    "%s 和 %s 桌面轮流归档手机原创内容，两端按相同条件复用快照",
    async (a, b) => {
      const f = fixture();
      try {
        const left = await f.open(a, "desktop-a");
        const right = await f.open(b, "desktop-b", left.store.checkpoint());
        const mobile = await f.open("next", "phone", left.store.checkpoint());
        await left.sync();
        await right.sync();
        await mobile.sync();
        const titles: string[] = [];
        for (const [version, producer, reader] of [
          [a, left, right],
          [b, right, left],
        ] as const) {
          const title = "from-phone-" + titles.length;
          titles.push(title);
          mobile.write(title);
          await mobile.sync();
          await producer.sync();
          await reader.sync();
          audit(producer.store, titles);
          const { witness, parts } = await producer.publish();
          const downloaded = () =>
            f.client.transfers.filter(r => r.method === "downloadFile" && r.name.startsWith(parts));
          await producer.sync();
          f.client.transfers.length = 0;
          const mobileRollup = await mobile.sync();
          expect(mobile.receipt()).toEqual(witness);
          if (version === "next") {
            expect(downloaded()).toEqual([]);
            expect(mobile.store.rollupReceipt()?.id).not.toBe(witness.id);
          } else {
            expect(downloaded().length).toBeGreaterThan(0);
            expect(mobile.store.rollupReceipt()).toEqual(witness);
          }
          f.client.transfers.length = 0;
          const desktopRollup = await reader.sync(true);
          expect(reader.receipt()).toEqual(witness);
          if (a === "next" && b === "next") {
            expect(downloaded()).toEqual([]);
            expect(mobileRollup?.reused).toBeGreaterThan(0);
            expect(mobileRollup?.downloaded).toBeGreaterThan(0);
            expect(desktopRollup?.reused).toEqual(mobileRollup?.reused);
            expect(reader.store.rollupReceipt()?.id).not.toBe(witness.id);
          } else {
            expect(reader.store.rollupReceipt()).toEqual(witness);
            expect(downloaded().length).toBeGreaterThan(0);
          }
          for (const peer of [reader, producer, mobile]) audit(peer.store, titles);
        }
      } finally {
        f.close();
      }
    },
    30000
  );

  it.each(["发布端先裁剪", "发布端离线", "接手时缺页"] as const)(
    "桌面轻量接收后%s，只有完整核验并发布水位才允许接手裁剪",
    async mode => {
      // 通过普通列举直接核验缺页，不让变更游标重置提前中止维护。
      const f = fixture(mode !== "接手时缺页");
      try {
        const source = await f.open("next", "desktop-a");
        const other = await f.open("next", "desktop-b", source.store.checkpoint());
        await other.sync();
        source.write("sharing");
        await source.sync();
        await other.sync();
        await source.sync();
        const { snapshot, witness, parts } = await source.publish();
        await source.sync();
        const events = await source.provider.listAll(f.events);
        expect(events.length).toBeGreaterThan(0);
        f.client.transfers.length = 0;
        await other.sync(true);
        expect(other.receipt()).toEqual(witness);
        expect(other.store.rollupReceipt()).toBeUndefined();
        expect(await other.provider.listAll(f.events)).toEqual(events);
        expect(f.client.transfers.filter(r => r.name.startsWith(parts))).toEqual([]);
        if (mode === "发布端先裁剪") {
          await source.sync(true);
          expect(await other.provider.listAll(f.events)).toEqual([]);
          f.client.transfers.length = 0;
          await other.sync(true);
          expect(f.client.transfers.filter(r => r.name.startsWith(parts))).toEqual([]);
          expect(other.store.rollupReceipt()).toBeUndefined();
        } else {
          source.close();
          if (mode === "接手时缺页") {
            const part = snapshot.manifest.parts.find(p => p.kind === "current");
            if (!part) throw new Error("缺少当前行");
            const name = parts + part.hash + ".bin";
            const bytes = await other.provider.get(name);
            if (!bytes) throw new Error("缺少当前行分片");
            await other.provider.deleteObjects?.([name]);
            f.client.transfers.length = 0;
            await other.sync(true);
            expect(f.client.transfers.some(r => r.name === name && r.method === "fileExists")).toBe(
              true
            );
            expect(other.store.rollupReceipt()).toBeUndefined();
            expect(await other.provider.listAll(f.events)).toEqual(events);
            await other.provider.putImmutable(name, bytes);
          }
          await other.sync(true);
          expect(other.store.rollupReceipt()).toEqual(witness);
          expect(
            f.client.transfers.some(r => r.method === "downloadFile" && r.name.startsWith(parts))
          ).toBe(true);
          await other.sync(true);
          expect(await other.provider.listAll(f.events)).toEqual([]);
        }
        audit(other.store, ["sharing"]);
      } finally {
        f.close();
      }
    },
    30000
  );
});
