// @vitest-environment node
import {
  writeArchiveDirectory,
  readArchiveDirectory,
} from "../../../../../packages/database-replication/src/archive-pages";
import { standaloneImage } from "@tau/database-replication/physical";
import { ReplicaStore } from "@tau/database-replication/store";
import { AutomaticReplicaSync, bytesHash } from "@tau/database-replication/transport";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { canonicalJson } from "@tau/db-schema/replication";
import replicaMetadataSql from "@tau/db-schema/schema/main/54_replication.sql?raw";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";

const sql =
  "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT);CREATE TABLE fail_parent(id INTEGER PRIMARY KEY);CREATE TABLE fail_child(id INTEGER REFERENCES fail_parent(id) DEFERRABLE INITIALLY DEFERRED)";
const policies = {
  entries: {},
  fail_parent: { scope: "local" as const },
  fail_child: { scope: "local" as const },
};
// 正式主库会启用元数据压页，滚动恢复不能在安装事务中执行 VACUUM。
const releaseOptions = { protocolEpoch: 1, compatibleReadEpochs: [], metadataStorage: 2 as const };

const directoryRoot = "test/archives/";
const hashAt = (n: number) => n.toString(16).padStart(64, "0");

function immutableObjects() {
  const objects = new Map<string, Uint8Array>();
  const reads: string[] = [],
    puts: string[] = [];
  const provider = {
    async get(name: string) {
      reads.push(name);
      return objects.get(name)?.slice();
    },
    async putImmutable(name: string, bytes: Uint8Array) {
      const saved = objects.get(name);
      if (saved && bytesHash(saved) !== bytesHash(bytes)) throw new Error("immutable conflict");
      puts.push(name);
      objects.set(name, bytes.slice());
    },
    async list(prefix: string) {
      return { names: [...objects.keys()].filter(name => name.startsWith(prefix)) };
    },
  };
  return { objects, reads, puts, provider };
}

it("归档目录保留跨页原序与重复引用，逐页读取且拒绝丢失、置换或被篡改的页", async () => {
  const { objects, reads, provider } = immutableObjects();
  const entries = Array.from({ length: 8193 }, (_, i) => hashAt((8192 - i) % 4096));
  const directory = await writeArchiveDirectory(provider, directoryRoot, "frames", entries);
  reads.length = 0;
  const restored: string[] = [];
  for await (const item of readArchiveDirectory(provider, directoryRoot, "frames", directory)) {
    restored.push(item);
    if (restored.length === 1) expect(new Set(reads).size).toBeLessThan(objects.size);
  }
  expect(restored).toEqual(entries);
  const read = (value = directory, kind: "fields" | "frames" = "frames") =>
    Array.fromAsync(readArchiveDirectory(provider, directoryRoot, kind, value));
  for (const value of [
    { ...directory, count: directory.count + 1 },
    { ...directory, count: directory.count - 1 },
    { ...directory, height: directory.height + 1 },
    { ...directory, height: 9 },
    { ...directory, hash: hashAt(5).slice(1) },
  ])
    await expect(read(value)).rejects.toThrow("REPLICA_ARCHIVE_INVALID");
  await expect(read(directory, "fields")).rejects.toThrow("REPLICA_ARCHIVE_INVALID");
  await expect(
    Array.fromAsync(readArchiveDirectory(provider, "other/", "frames", directory))
  ).rejects.toThrow("REPLICA_ARCHIVE_INVALID");
  // 仅替换子目录并重新计算父摘要，仍必须核对每个子页原有的位置。
  const path = reads[0];
  const top = objects.get(path);
  if (!top) throw new Error("缺少根目录");
  const valid = JSON.parse(new TextDecoder().decode(top));
  for (const items of [[...valid.items].reverse(), [null]]) {
    const bytes = new TextEncoder().encode(canonicalJson({ ...valid, items }));
    const hash = bytesHash(bytes);
    objects.set(path.replace(directory.hash, hash), bytes);
    await expect(read({ ...directory, hash })).rejects.toThrow("REPLICA_ARCHIVE_INVALID");
  }
  const [left, right] = objects.keys();
  if (!left || !right) throw new Error("缺少可置换的两份目录页");
  const original = objects.get(left),
    other = objects.get(right);
  if (!original || !other) throw new Error("目录页缺失");
  objects.delete(left);
  await expect(read()).rejects.toThrow("REPLICA_ARCHIVE_INVALID");
  objects.set(left, other);
  await expect(read()).rejects.toThrow("REPLICA_ARCHIVE_INVALID");
  original[Math.floor(original.length / 2)] ^= 1;
  objects.set(left, original);
  await expect(read()).rejects.toThrow("REPLICA_ARCHIVE_INVALID");
});

it("目录按 UTF-8 字节限制单项，空目录可独立回读，字段和帧不接纳非法摘要", async () => {
  const { provider } = immutableObjects();
  const blank = await writeArchiveDirectory(provider, directoryRoot, "fields", []);
  expect(
    await Array.fromAsync(readArchiveDirectory(provider, directoryRoot, "fields", blank))
  ).toEqual([]);
  const max = "页".repeat(1365) + "a";
  const items = [max, "a", max];
  const parts = await writeArchiveDirectory(provider, directoryRoot, "parts", items);
  expect(
    await Array.fromAsync(readArchiveDirectory(provider, directoryRoot, "parts", parts))
  ).toEqual(items);
  await expect(
    writeArchiveDirectory(provider, directoryRoot, "parts", [max + "a"])
  ).rejects.toThrow("REPLICA_ARCHIVE_INVALID");
  for (const kind of ["fields", "frames"] as const) {
    for (const value of ["0".repeat(63), "g".repeat(64), "a".repeat(65)]) {
      await expect(writeArchiveDirectory(provider, directoryRoot, kind, [value])).rejects.toThrow(
        "REPLICA_ARCHIVE_INVALID"
      );
    }
  }
});

it.runIf(process.env.TAU_ARCHIVE_DIRECTORY === "1")(
  "旧清单和帧索引上限外的分片、字段与原包目录仍可流式恢复",
  async () => {
    for (const kind of ["parts", "fields", "frames"] as const) {
      const { objects, provider } = immutableObjects();
      const total = kind === "parts" ? 40000 : 131073;
      const value = (index: number) =>
        kind === "parts"
          ? canonicalJson({
              kind: "current",
              hash: hashAt(index),
              items: 1,
              rawBytes: 64,
              bytes: 64,
            })
          : hashAt(index);
      const legacyBytes =
        kind === "frames"
          ? total * 32
          : (Buffer.byteLength(value(0)) + (kind === "parts" ? 1 : 3)) * total + 1;
      expect(legacyBytes).toBeGreaterThan(4 * 1024 * 1024);
      let produced = 0;
      const entries = async function* () {
        for (let i = 0; i < total; i++) {
          produced++;
          yield value(i);
        }
      };
      let firstUpload: number | undefined;
      const directory = await writeArchiveDirectory(
        {
          ...provider,
          async putImmutable(name: string, bytes: Uint8Array) {
            firstUpload ??= produced;
            await provider.putImmutable(name, bytes);
          },
        },
        directoryRoot,
        kind,
        entries()
      );
      expect(firstUpload).toBeLessThan(total);
      expect(directory.count).toBe(total);
      const peak = Math.max(...[...objects.values()].map(b => b.byteLength));
      expect(peak).toBeLessThanOrEqual(256 * 1024);
      let restored = 0;
      for await (const item of readArchiveDirectory(provider, directoryRoot, kind, directory)) {
        if (item !== value(restored)) throw new Error(kind + " 目录次序不符 " + restored);
        restored++;
      }
      expect(restored).toBe(total);
      console.info("归档目录", {
        kind,
        restored,
        legacyBytes,
        pages: objects.size,
        maxBytes: peak,
      });
    }
  },
  60000
);

async function rollupTransferFixture() {
  const { canonicalJson, sqlValue } = await import("@tau/db-schema/replication");
  const driver = new ReplicaDriver();
  driver.db.exec(sql);
  const store = await ReplicaStore.open(
    driver,
    { source: "rollup-transfer", epoch: "epoch", actor: "writer" },
    policies,
    undefined,
    undefined,
    {},
    releaseOptions
  );
  store.write(db => db.exec("INSERT INTO entries(title)VALUES('原始输入')"));
  const token = driver.stamp(),
    original = { ...store.checkpoint(), rows: [] };
  const rows = store.logicalRows(),
    profile = await store.schemaMaterial();
  const metadata = ["replica_events", "replica_applications"].flatMap(table => {
    const columns = driver.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    return (
      driver.db.prepare(`SELECT * FROM ${table}`).all() as Record<
        string,
        null | bigint | number | string | Uint8Array
      >[]
    ).map(row => ({ table, values: columns.map(column => sqlValue(row[column.name] ?? null)) }));
  });
  const { encodeStoredKey } = await import("@tau/database-replication/stored-values");
  const sections: Record<
    import("@tau/database-replication/rollup-transfer").ReplicaRollupSection,
    readonly Uint8Array[]
  > = {
    anchor: [
      Uint8Array.from(
        driver.db.prepare("SELECT checkpoint FROM replica_state").pluck().get() as Uint8Array
      ),
    ],
    profiles: [Uint8Array.from(profile)],
    current: rows.map(row => new TextEncoder().encode(canonicalJson(row))),
    origins: rows.map(row =>
      new TextEncoder().encode(canonicalJson({ ref: row.ref, baseline: null }))
    ),
    metadata: metadata.map(row =>
      encodeStoredKey([sqlValue(row.table), sqlValue(encodeStoredKey(row.values))])
    ),
    frames: store.frames().map(frame => Uint8Array.from(frame)),
  };
  const source: import("@tau/database-replication/rollup-transfer").ReplicaRollupSource = {
    header: {
      format: "tau-replica-rollup",
      version: 1,
      protocolEpoch: 1,
      source: store.configuration.source,
      epoch: store.configuration.epoch,
      schemaRevision: 1,
      original,
      current: original,
      baselineRowCount: 0,
      currentRowCount: rows.length,
      profiles: [store.profile.hash],
      covered: { writer: "1" },
      clock: "1",
    },
    async *pages(kind) {
      const page = sections[kind];
      if (page.length) yield page;
    },
    check() {
      if (driver.stamp() !== token) throw new Error("REPLICA_ROLLUP_SOURCE_CHANGED");
    },
  };
  const { objects, puts, provider } = immutableObjects();
  return { driver, store, source, sections, objects, puts, provider, canonicalJson };
}

it("WASM 单凭归档目录恢复原包索引和大字段，缺失分片可补齐后继续核验", async () => {
  const { archivePageReader, archiveRoot, publishArchivePages, readArchivePages } =
    await import("../../../../../packages/database-replication/src/archive-transfer");
  const { prepareRollupPages, createReplicaRollupFields } =
    await import("@tau/database-replication/rollup-state");
  const { inflateReplicaFields } = await import("@tau/database-replication/large-field");
  const runtime = await WasmReplicaRuntime.create();
  const target = runtime.open();
  const local = createReplicaRollupFields(target.db);
  const { store, objects, provider } = await rollupTransferFixture();
  try {
    store.write(db => db.prepare("UPDATE entries SET title=?").run("归档".repeat(200000)));
    const record = store.preparePeerWatermark({
      now: 1,
      schemaRevision: 1,
      publishedSequence: store.localSequence(),
    });
    store.confirmPeer(bytesHash(record));
    const source = await prepareRollupPages(store, 1);
    const pages = await publishArchivePages(provider, source, () => undefined).finally(() =>
      source.close?.()
    );
    const root = archiveRoot(store.configuration);
    expect([...objects.keys()].every(key => key.startsWith(root))).toBe(true);
    const reader = archivePageReader(
      provider,
      root,
      readArchivePages(JSON.parse(canonicalJson(pages)))
    );
    expect(await Array.fromAsync(reader.frames())).toEqual(store.frames().map(bytesHash));
    const chunk = store.driver.db
      .prepare("SELECT lower(hex(hash)) FROM replica_field_objects WHERE kind='chunks' LIMIT 1")
      .pluck()
      .get();
    if (typeof chunk !== "string") throw new Error("缺少大字段原件");
    const name = [...objects.keys()].find(key => key.includes(chunk));
    const bytes = name && objects.get(name);
    if (!name || !bytes) throw new Error("未归档字段分片");
    objects.delete(name);
    await expect(reader.fields(local)).rejects.toThrow("REPLICA_FIELD_WAITING");
    objects.set(name, bytes);
    await reader.fields(local);
    const received: unknown[] = [];
    for await (const page of reader.pages("current"))
      for (const row of page)
        received.push(JSON.parse(new TextDecoder().decode(inflateReplicaFields(row, local.get))));
    expect(canonicalJson(received)).toEqual(canonicalJson(store.logicalRows()));
  } finally {
    target.close();
    store.close();
  }
});

it("分页滚动材料规范往返保留基线差异及原始输入，重复发布0 PUT且普通事实与队列不变", async () => {
  const { publishReplicaRollup, readReplicaRollup } =
    await import("@tau/database-replication/rollup-transfer");
  const f = await rollupTransferFixture();
  try {
    const before = [
      f.store.logicalRows(),
      f.driver.db.prepare("SELECT * FROM replica_outbox").all(),
      f.store.frames(),
    ];
    const rollup = await publishReplicaRollup(f.provider, f.source);
    const loaded = await readReplicaRollup(f.provider, { ...f.source.header, id: rollup.id });
    for (const kind of [
      "anchor",
      "profiles",
      "current",
      "origins",
      "metadata",
      "frames",
    ] as const) {
      const rows: unknown[] = [];
      for await (const page of loaded.pages(kind)) rows.push(...page);
      expect(rows.map(value => Array.from(value as Uint8Array))).toEqual(
        f.sections[kind].map(value => Array.from(value))
      );
    }
    f.puts.length = 0;
    expect((await publishReplicaRollup(f.provider, f.source)).id).toBe(rollup.id);
    expect(f.puts).toEqual([]);
    expect([
      f.store.logicalRows(),
      f.driver.db.prepare("SELECT * FROM replica_outbox").all(),
      f.store.frames(),
    ]).toEqual(before);
  } finally {
    f.store.close();
  }
});

it("同批归档页有一份上传失败时排空在途请求，清单保持不可见，重试可恢复", async () => {
  const { publishReplicaRollup } = await import("@tau/database-replication/rollup-transfer");
  const f = await rollupTransferFixture();
  const release = Promise.withResolvers<void>();
  const overlap = Promise.withResolvers<void>();
  const put = f.provider.putImmutable;
  let pending = false,
    failed = false;
  f.provider.putImmutable = async (name, bytes) => {
    if (!pending) {
      pending = true;
      await release.promise;
      pending = false;
    } else if (!failed) {
      failed = true;
      overlap.resolve();
      throw new Error("page refused");
    }
    await put(name, bytes);
  };
  try {
    const publishing = publishReplicaRollup(f.provider, f.source);
    const drained = publishing.then(
      () => false,
      () => !pending
    );
    await overlap.promise;
    release.resolve();
    await expect(publishing).rejects.toThrow("page refused");
    await expect(drained).resolves.toBe(true);
    expect([...f.objects.keys()].some(name => name.includes("/manifests/"))).toBe(false);
    f.provider.putImmutable = put;
    const rollup = await publishReplicaRollup(f.provider, f.source);
    expect(
      [...f.objects.keys()].some(name => name.endsWith("/manifests/" + rollup.id + ".json"))
    ).toBe(true);
  } finally {
    release.resolve();
    f.store.close();
  }
});

it("来源变更不封口滚动清单，坏片和伪造展开长度拒绝接纳并保留原输入", async () => {
  const { publishReplicaRollup, readReplicaRollup } =
    await import("@tau/database-replication/rollup-transfer");
  const f = await rollupTransferFixture();
  try {
    const rollup = await publishReplicaRollup(f.provider, f.source);
    const part = rollup.manifest.parts.find(part => part.kind === "current");
    if (!part) throw new Error("缺少状态页");
    const name = [...f.objects.keys()].find(name => name.endsWith(`${part.hash}.bin`));
    if (!name) throw new Error("状态原字节缺失");
    const bytes = f.objects.get(name);
    if (!bytes) throw new Error("状态原字节缺失");
    const broken = bytes.slice();
    broken[broken.length - 1] ^= 1;
    f.objects.set(name, broken);
    const consume = async (input: typeof rollup) => {
      for await (const page of input.pages("current")) void page;
    };
    await expect(consume(rollup)).rejects.toThrow("REPLICA_ROLLUP_INVALID");
    f.objects.set(name, bytes);
    const forged = {
      ...rollup.manifest,
      parts: rollup.manifest.parts.map(value =>
        value === part ? { ...value, rawBytes: 1 } : value
      ),
    };
    const body = new TextEncoder().encode(f.canonicalJson(forged)),
      id = bytesHash(body);
    const manifestName = [...f.objects.keys()].find(name => name.endsWith(`${rollup.id}.json`));
    if (!manifestName) throw new Error("清单缺失");
    f.objects.set(manifestName.replace(rollup.id, id), body);
    const loaded = await readReplicaRollup(f.provider, { ...f.source.header, id });
    await expect(consume(loaded)).rejects.toThrow("REPLICA_ROLLUP_INVALID");
    f.objects.clear();
    const put = f.provider.putImmutable;
    f.provider.putImmutable = async (name, bytes) => {
      await put(name, bytes);
      f.store.write(db => db.exec("UPDATE entries SET title='写入继续保留'"));
    };
    await expect(publishReplicaRollup(f.provider, f.source)).rejects.toThrow(
      "REPLICA_ROLLUP_SOURCE_CHANGED"
    );
    expect([...f.objects.keys()].filter(name => name.includes("/manifests/"))).toEqual([]);
    expect(f.driver.db.prepare("SELECT title FROM entries").get()).toEqual({
      title: "写入继续保留",
    });
    expect(
      f.driver.db.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").all()
    ).toEqual([{ event_id: "writer#1" }, { event_id: "writer#2" }]);
  } finally {
    f.store.close();
  }
});

for (const platform of ["node", "wasm"] as const)
  for (const reopened of [false, true])
    it(`${platform}滚动接纳保留原始基线，迟到离线删除与完整回放一致；COMMIT失败完整回滚后可重试（来源重开=${reopened}）`, async () => {
      const { importReplicaRollup } = await import("@tau/database-replication/rollup-import");
      const { prepareReplicaRollupSource } = await import("@tau/database-replication/rollup-state");
      const { publishReplicaRollup } = await import("@tau/database-replication/rollup-transfer");
      const runtime = platform === "wasm" ? await WasmReplicaRuntime.create() : undefined;
      const drivers = Array.from({ length: 6 }, () =>
        runtime ? runtime.open() : new ReplicaDriver()
      );
      const [writer, offline, replay, candidate, naive, formal] = drivers;
      if (!writer || !offline || !replay || !candidate || !naive || !formal)
        throw new Error("隔离副本缺失");
      const schema = `CREATE TABLE parents(id INTEGER PRIMARY KEY AUTOINCREMENT,bytes BLOB,ratio REAL);
CREATE TABLE children(id INTEGER PRIMARY KEY AUTOINCREMENT,parent INTEGER NOT NULL REFERENCES parents(id),created INTEGER NOT NULL,caption TEXT NOT NULL,bytes BLOB NOT NULL);
CREATE TABLE commit_parent(id INTEGER PRIMARY KEY);
CREATE TABLE commit_child(id INTEGER REFERENCES commit_parent(id) DEFERRABLE INITIALLY DEFERRED)`;
      const rules = {
        parents: {},
        children: {},
        commit_parent: { scope: "local" as const },
        commit_child: { scope: "local" as const },
      };
      for (const driver of drivers) driver.db.exec(schema);
      formal.db.exec(replicaMetadataSql);
      writer.db.exec("INSERT INTO parents VALUES(1,x'00FF80',1.25)");
      candidate.db.exec("INSERT INTO commit_parent VALUES(7)");
      const configuration = { source: `rollup-replay-${platform}`, epoch: "epoch", actor: "right" };
      let a = await ReplicaStore.open(
        writer,
        configuration,
        rules,
        undefined,
        undefined,
        {},
        releaseOptions
      );
      if (reopened) {
        a.close({ keepDatabase: true });

        a = await ReplicaStore.open(
          writer,
          configuration,
          rules,
          undefined,
          undefined,
          {},
          releaseOptions
        );
        candidate.db.exec(replicaMetadataSql);
      }
      const originalCandidateSchema = candidate.db
        .prepare("SELECT name,sql FROM sqlite_schema ORDER BY name")
        .all();
      const original = a.checkpoint();
      const b = await ReplicaStore.open(
        offline,
        { ...configuration, actor: "left" },
        rules,
        original,
        undefined,
        {},
        releaseOptions
      );
      const control = await ReplicaStore.open(
        replay,
        { ...configuration, actor: "audit" },
        rules,
        original,
        undefined,
        {},
        releaseOptions
      );
      let receiver: ReplicaStore | undefined, currentOnly: ReplicaStore | undefined;
      const objects = new Map<string, Uint8Array>(),
        puts: string[] = [];
      const provider = {
        async get(name: string) {
          return objects.get(name)?.slice();
        },
        async putImmutable(name: string, bytes: Uint8Array) {
          const saved = objects.get(name);
          if (saved && bytesHash(saved) !== bytesHash(bytes)) throw new Error("immutable conflict");
          objects.set(name, bytes.slice());
          puts.push(name);
        },
        async list(prefix: string) {
          return { names: [...objects.keys()].filter(name => name.startsWith(prefix)).sort() };
        },
      };
      const sync = new AutomaticReplicaSync(a, provider, 1, 600000);
      const sourceOriginals = () => ({
        checkpoint: writer.db.prepare("SELECT hex(checkpoint) AS bytes FROM replica_state").get(),
        events: writer.db
          .prepare("SELECT id,hex(payload) AS bytes FROM replica_events ORDER BY id")
          .all(),
        outbox: writer.db.prepare("SELECT * FROM replica_outbox ORDER BY event_id").all(),
      });
      try {
        a.write(db =>
          db.exec(
            "INSERT INTO children(parent,created,caption,bytes)VALUES(1,9223372036854775806,'中文 NUL → 字节',x'00FFFE80')"
          )
        );
        b.write(db => db.exec("DELETE FROM parents WHERE id=1"));
        await sync.start();
        await sync.stop();
        const before = sourceOriginals();
        const source = await prepareReplicaRollupSource(a, 1);
        const privateAnchor = writer.db
          .prepare("SELECT checkpoint FROM replica_state")
          .pluck()
          .get() as Uint8Array;
        expect(Object.keys(JSON.parse(new TextDecoder().decode(privateAnchor)))).toContain(
          "publicationReceipt"
        );
        for await (const page of source.pages("anchor"))
          for (const bytes of page)
            expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual(source.header.original);
        // 旧滚动材料曾携带本机回执；接收仍须保全原事件，但不能继承来源的本机回执。
        const rollup = await publishReplicaRollup(provider, {
          ...source,
          async *pages(kind) {
            if (kind === "anchor") yield [privateAnchor];
            else yield* source.pages(kind);
          },
        });
        const input = {
          driver: candidate,
          configuration: { ...configuration, actor: "joined" },
          policies: rules,
          options: releaseOptions,
          schemaRevision: 1,
          rollup,
        };
        const { prepareDriverReplicaJoin } =
          await import("@tau/database-replication/bootstrap-driver");
        const { readReplicaJoinSource } = await import("@tau/database-replication/rollup-join");
        for (const name of objects.keys())
          if (name.includes("/checkpoint-parts/")) objects.delete(name);
        const captured = {
          sourceId: configuration.source,
          generation: "candidate",
          epoch: configuration.epoch,
          actor: "formal",
          profileHash: a.profile.hash,
          tables: ["children", "parents"],
        };
        let rejectFinal = true;
        const joinAccess = {
          check: () => undefined,
          async beforeCommit() {
            if (rejectFinal) {
              rejectFinal = false;
              throw new Error("final installation interrupted");
            }
          },
          async createDriver(image: Uint8Array) {
            return formal.fork(image);
          },
          async checkpoint(profile: import("@tau/db-schema/replication").ReplicationProfile) {
            return readReplicaJoinSource(
              provider,
              {
                sourceId: configuration.source,
                epoch: configuration.epoch,
                profileHash: profile.hash,
                schemaRevision: 1,
              },
              profile,
              1,
              1
            );
          },
        };
        const joinOptions = {
          configuration: captured,
          policies: rules,
          storeOptions: releaseOptions,
        };
        await expect(prepareDriverReplicaJoin(formal, joinOptions, joinAccess)).rejects.toThrow(
          "final installation interrupted"
        );
        expect(formal.db.prepare("SELECT * FROM replica_state").all()).toEqual([]);
        expect(formal.db.prepare("SELECT * FROM replica_events").all()).toEqual([]);
        expect(formal.db.prepare("SELECT * FROM children").all()).toEqual([]);
        await prepareDriverReplicaJoin(formal, joinOptions, joinAccess);
        expect(formal.db.prepare("SELECT * FROM children").all()).toEqual(
          writer.db.prepare("SELECT * FROM children").all()
        );
        expect(
          formal.db.prepare("SELECT id,hex(payload) AS bytes FROM replica_events ORDER BY id").all()
        ).toEqual(before.events);
        expect(formal.db.prepare("SELECT manifest_hash FROM replica_rollup_state").get()).toEqual({
          manifest_hash: rollup.id,
        });
        expect(formal.db.prepare("SELECT actor_id FROM replica_state").get()).toEqual({
          actor_id: "formal",
        });
        const capture = formal.db
          .prepare("SELECT configuration,schema_cookie FROM replica_capture_state")
          .get() as { configuration: string; schema_cookie: bigint };
        expect(JSON.parse(capture.configuration)).toEqual(captured);
        expect(capture.schema_cookie).toBe(formal.db.pragma("schema_version", { simple: true }));
        const exec = candidate.db.exec.bind(candidate.db);
        let failCommit = true;
        candidate.db.exec = text => {
          if (failCommit && text === "RELEASE replica_rollup_import") {
            failCommit = false;
            exec("INSERT INTO commit_child VALUES(999)");
          }
          return exec(text);
        };
        await expect(importReplicaRollup(input)).rejects.toThrow(/FOREIGN KEY|787/i);
        candidate.db.exec = exec;
        expect(candidate.db.inTransaction).toBe(false);
        expect(candidate.db.prepare("SELECT * FROM children").all()).toEqual([]);
        expect(candidate.db.prepare("SELECT * FROM commit_child").all()).toEqual([]);
        expect(candidate.db.prepare("SELECT * FROM commit_parent").all()).toEqual([{ id: 7n }]);
        expect(
          candidate.db.prepare("SELECT name,sql FROM sqlite_schema ORDER BY name").all()
        ).toEqual(originalCandidateSchema);
        expect(sourceOriginals()).toEqual(before);
        receiver = await importReplicaRollup(input);
        expect(receiver.checkpoint()).toEqual(original);
        expect(
          Buffer.from(
            candidate.db.prepare("SELECT checkpoint FROM replica_state").pluck().get() as Uint8Array
          )
        ).toEqual(Buffer.from(canonicalJson(source.header.original)));
        const beforeOriginalReads = candidate.db.serialize();
        for (const row of original.rows)
          for (const [field, value] of Object.entries(row.fields))
            expect(
              receiver.fieldOriginal({
                source: configuration.source,
                epoch: configuration.epoch,
                row: row.ref,
                field,
                origin: { kind: "baseline", checkpoint: original.id },
                sha256: bytesHash(new TextEncoder().encode(canonicalJson(value.value))),
              })
            ).toEqual({ originalProfile: original.profile, field: value });
        expect(candidate.db.serialize()).toEqual(beforeOriginalReads);
        expect(
          candidate.db
            .prepare(
              "SELECT created,typeof(created) AS storage,caption,hex(bytes) AS bytes FROM children"
            )
            .all()
        ).toEqual([
          {
            created: 9223372036854775806n,
            storage: "integer",
            caption: "中文 NUL → 字节",
            bytes: "00FFFE80",
          },
        ]);
        expect(
          candidate.db
            .prepare(
              "SELECT bytes,typeof(bytes) AS storage,ratio,typeof(ratio) AS numeric_storage FROM parents"
            )
            .all()
        ).toEqual(
          writer.db
            .prepare(
              "SELECT bytes,typeof(bytes) AS storage,ratio,typeof(ratio) AS numeric_storage FROM parents"
            )
            .all()
        );
        expect(
          candidate.db
            .prepare("SELECT id,hex(payload) AS bytes FROM replica_events ORDER BY id")
            .all()
        ).toEqual(before.events);
        expect(candidate.db.prepare("SELECT * FROM replica_outbox").all()).toEqual([]);
        await expect(importReplicaRollup(input)).rejects.toThrow("REPLICA_ROLLUP_TARGET_NOT_EMPTY");
        const [late] = b.frames();
        if (!late) throw new Error("离线原件缺失");
        currentOnly = await ReplicaStore.open(
          naive,
          { ...configuration, actor: "naive" },
          rules,
          { ...original, rows: a.logicalRows() },
          undefined,
          {},
          releaseOptions
        );
        await currentOnly.receive(late);
        currentOnly.reconcile();
        // 单独把当前状态改成基线，会把原先应成功的较早删除变成冲突。
        expect(naive.db.prepare("SELECT id FROM children").all()).toEqual([{ id: 1n }]);
        for (const frame of a.frames()) await control.receive(frame);
        await control.receive(late);
        control.reconcile();
        receiver.close({ keepDatabase: true });
        receiver = await ReplicaStore.open(
          candidate,
          input.configuration,
          rules,
          undefined,
          undefined,
          {},
          { ...releaseOptions, initialization: "resume" }
        );
        await receiver.receive(late);
        receiver.reconcile();
        expect(replay.db.prepare("SELECT * FROM parents").all()).toEqual([]);
        expect(replay.db.prepare("SELECT * FROM children").all()).toEqual([]);
        expect(candidate.db.prepare("SELECT * FROM parents").all()).toEqual([]);
        expect(candidate.db.prepare("SELECT * FROM children").all()).toEqual([]);
        expect(receiver.logicalRows()).toEqual(control.logicalRows());
        expect(receiver.outcomes()).toEqual(control.outcomes());
        expect(receiver.outcomes().map(item => [item.event, item.status])).toEqual([
          ["left#1", "applied"],
          ["right#1", "conflict"],
        ]);
        expect(candidate.db.pragma("foreign_key_check")).toEqual([]);
        expect(candidate.db.pragma("integrity_check", { simple: true })).toBe("ok");
        expect(sourceOriginals()).toEqual(before);
        const directory = resolve("../../output/replica-business/rollup-import", randomUUID());
        mkdirSync(directory, { recursive: true });
        for (const [name, driver] of [
          ["source", writer],
          ["offline", offline],
          ["replay", replay],
          ["joined", candidate],
          ["current-only", naive],
          ["formal", formal],
        ] as const)
          writeFileSync(resolve(directory, `${name}.db`), standaloneImage(driver.db.serialize()));
        writeFileSync(
          resolve(directory, "manifest.json"),
          JSON.stringify(rollup.manifest, null, 2)
        );
        console.log(`[stage5-rollup-import] ${directory}`);
      } finally {
        await sync.stop();
        for (const store of [a, b, control, receiver, currentOnly])
          store?.close({ keepDatabase: true });
        for (const driver of drivers) driver.close();
      }
    });

it("滚动接纳沿公开历史规则恢复旧基线与原编码，新字段保真且不会把当前快照冒充原规则", async () => {
  const { importReplicaRollup } = await import("@tau/database-replication/rollup-import");
  const { prepareReplicaRollupSource } = await import("@tau/database-replication/rollup-state");
  const { publishReplicaRollup } = await import("@tau/database-replication/rollup-transfer");
  const driver = new ReplicaDriver(),
    target = new ReplicaDriver();
  driver.db.exec(sql);
  target.db.exec(`${sql};ALTER TABLE entries ADD COLUMN extra BLOB`);
  driver.db.exec("INSERT INTO entries(title)VALUES('原基线')");
  const configuration = { source: "rollup-history", epoch: "epoch", actor: "writer" };
  let store = await ReplicaStore.open(
    driver,
    configuration,
    policies,
    undefined,
    undefined,
    {},
    releaseOptions
  );
  const previous = store.profile,
    checkpoint = store.checkpoint();
  store.write(db => db.exec("UPDATE entries SET title='旧字段修改'"));
  store.close({ keepDatabase: true });
  driver.db.exec("ALTER TABLE entries ADD COLUMN extra BLOB");
  store = await ReplicaStore.open(
    driver,
    configuration,
    policies,
    undefined,
    undefined,
    {},
    { ...releaseOptions, previousProfiles: [previous], initialization: "resume" }
  );
  store.write(db => db.exec("UPDATE entries SET extra=x'00FF80'"));
  const { provider } = await rollupTransferFixture().then(f => {
    f.store.close();
    return f;
  });
  const sync = new AutomaticReplicaSync(store, provider, 2, 600000, undefined, {
    schemaRevision: 1,
    profile: previous.hash,
  });
  const originalHeader = driver.db
    .prepare("SELECT hex(checkpoint) AS bytes FROM replica_state")
    .get();
  let receiver: ReplicaStore | undefined;
  try {
    await sync.start();
    await sync.stop();
    const rollup = await publishReplicaRollup(provider, await prepareReplicaRollupSource(store, 2));
    const oldHeader = driver.db.prepare("SELECT hex(checkpoint) AS bytes FROM replica_state").get();
    const events = driver.db
      .prepare("SELECT id,hex(payload) AS bytes FROM replica_events ORDER BY id")
      .all();
    let initialized = false;
    receiver = await importReplicaRollup({
      driver: target,
      configuration: { ...configuration, actor: "joined" },
      policies,
      schemaRevision: 2,
      rollup,
      options: {
        ...releaseOptions,
        resolvePreviousProfiles: async (_db, current, source) => {
          if (source) {
            expect(source.origin).toEqual({ ...checkpoint, rows: [] });
            expect(source.header.profile).toBe(current.hash);
            expect(source.header.profile).not.toBe(previous.hash);
            initialized = true;
          }
          return [previous];
        },
      },
    });
    expect(initialized).toBe(true);
    expect(target.db.prepare("SELECT title,hex(extra) AS extra FROM entries").all()).toEqual([
      { title: "旧字段修改", extra: "00FF80" },
    ]);
    expect(target.db.prepare("SELECT hex(checkpoint) AS bytes FROM replica_state").get()).toEqual(
      originalHeader
    );
    expect(driver.db.prepare("SELECT hex(checkpoint) AS bytes FROM replica_state").get()).toEqual(
      oldHeader
    );
    expect(
      target.db.prepare("SELECT id,hex(payload) AS bytes FROM replica_events ORDER BY id").all()
    ).toEqual(events);
    expect(receiver.logicalRows()).toEqual(store.logicalRows());
    expect(() => receiver?.reconcile()).not.toThrow();
    expect(receiver.logicalRows()).toEqual(store.logicalRows());
    expect(target.db.pragma("foreign_key_check")).toEqual([]);
  } finally {
    await sync.stop();
    store.close();
    receiver?.close({ keepDatabase: true });
    target.close();
  }
});
