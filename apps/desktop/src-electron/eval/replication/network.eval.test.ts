// @vitest-environment node
import {
  encodeCheckpointPart,
  publishReplicaCheckpoint,
  readReplicaCheckpoint,
  reuseReplicaCheckpointPublication,
} from "@tau/database-replication/checkpoint-transfer";
import { referencedPublicationScopes } from "@tau/database-replication/publication-queue";
import { ReplicaStore } from "@tau/database-replication/store";
import { readReplicaFramePage, ReplicaFrameReader } from "@tau/database-replication/frame-pages";
import {
  AutomaticReplicaSync,
  bytesHash,
  ReplicaProviderCursorExpired,
} from "@tau/database-replication/transport";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import {
  canonicalJson,
  decodeReplicaCheckpoint,
  decodeReplicaEvent,
  wrapReplicaPublicationFrame,
} from "@tau/db-schema/replication";
import metadata from "@tau/db-schema/schema/main/54_replication.sql?raw";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";
import { NativeReplicaEndpoint } from "../../main/modules/database-replication/native-endpoint";
import { binding, peer, policies, schema, visible } from "./fixture";
import { openRustReplicaPeer } from "./rust-peer-fixture";

function memoryObjects() {
  const objects = new Map<string, Uint8Array>(),
    writes: string[] = [];
  return {
    objects,
    writes,
    provider: {
      async get(name: string) {
        const bytes = objects.get(name);
        return bytes && Uint8Array.from(bytes);
      },
      async putImmutable(name: string, bytes: Uint8Array) {
        const known = objects.get(name);
        if (known && !Buffer.from(known).equals(Buffer.from(bytes)))
          throw new Error("不可变检查点内容改变");
        writes.push(name);
        objects.set(name, Uint8Array.from(bytes));
      },
      async list(prefix: string, after?: string) {
        return {
          names: [...objects.keys()]
            .filter(name => name.startsWith(prefix) && (!after || name > after))
            .sort(),
        };
      },
    },
  };
}

it.runIf(process.env.TAU_CHECKPOINT_BYTES === "1")(
  "少量大二进制检查点按字节拆分，来源分页变化不改变不可变清单且完整保留原件",
  async () => {
    const originals = Array.from({ length: 5 }, (_, index) => ({
      wide: index + 1,
      bytes: Buffer.alloc(2 * 1024 * 1024, index + 11),
    }));
    const source = await peer(undefined, ":memory:", "binary-source", {
      initialize(db) {
        const insert = db.prepare("INSERT INTO opaque(bits,wide)VALUES(?,?)");
        db.transaction(() => {
          for (const row of originals) insert.run(row.bytes, row.wide);
        })();
      },
    });
    stores.push(source);
    const { provider, writes } = memoryObjects();
    const checkpoint = source.checkpoint(),
      prefix = "large-checkpoint/";
    await publishReplicaCheckpoint(provider, prefix, {
      header: { ...checkpoint, rows: [] },
      rowCount: checkpoint.rows.length,
      pages: (async function* () {
        yield checkpoint.rows;
      })(),
    });
    const firstWrites = [...writes];
    const cancel = new AbortController();
    // 后台任务刚返回时停止，也不能把未完成的基线发布到新位置。
    await expect(
      publishReplicaCheckpoint(
        provider,
        "cancelled/",
        source.checkpointSource(),
        undefined,
        undefined,
        {
          signal: cancel.signal,
          async encode(input) {
            const result = encodeCheckpointPart(input);
            cancel.abort();
            return result;
          },
        }
      )
    ).rejects.toMatchObject({ name: "AbortError" });
    await publishReplicaCheckpoint(
      provider,
      prefix,
      source.checkpointSource(),
      undefined,
      undefined,
      {
        signal: new AbortController().signal,
        encode: async input => encodeCheckpointPart(input),
      }
    );
    expect(writes).toEqual(firstWrites);
    const joined = await peer(await readReplicaCheckpoint(provider, prefix, source.profile));
    stores.push(joined);
    const actual = joined.driver.db.prepare("SELECT bits,wide FROM opaque ORDER BY wide").all() as {
      bits: Buffer;
      wide: bigint;
    }[];
    expect(actual.map(row => ({ wide: Number(row.wide), hash: bytesHash(row.bits) }))).toEqual(
      originals.map(row => ({ wide: row.wide, hash: bytesHash(row.bytes) }))
    );
  }
);

it.each(["Node", "WASM"] as const)(
  "%s发布回执事务失败保全原头，重开精确复用不读旧行，缺片与同头清单篡改仍拒绝或补齐",
  async engine => {
    const directory = mkdtempSync(join(tmpdir(), "tau-checkpoint-receipt-"));
    directories.push(directory);
    const file = join(directory, "source.db");
    const wasm = engine === "WASM" ? await WasmReplicaRuntime.create() : undefined;
    const source = await peer(undefined, wasm ? ":memory:" : file, "checkpoint-receipt", {
      ...(wasm ? { driver: wasm.open() } : {}),
      initialize: db => db.exec("INSERT INTO notes(title,body)VALUES('protected','original')"),
    });
    stores.push(source);
    const { provider, objects, writes } = memoryObjects();
    const warm = new AutomaticReplicaSync(source, provider, 1, 60000);
    syncs.push(warm);
    const prefix = warm.dataRoot;
    const original = source.checkpoint(),
      header = source.publicationCheckpointSource().header;
    const before = source.driver.db.prepare("SELECT checkpoint FROM replica_state").pluck().get();
    const receipt = await publishReplicaCheckpoint(
      provider,
      prefix,
      source.publicationCheckpointSource()
    );
    source.driver.db.exec(
      "CREATE TEMP TRIGGER refuse_receipt BEFORE UPDATE OF checkpoint ON main.replica_state BEGIN SELECT RAISE(ABORT,'receipt-commit-failure');END"
    );
    expect(() => source.confirmCheckpointPublication(receipt)).toThrow("receipt-commit-failure");
    expect(source.driver.db.prepare("SELECT checkpoint FROM replica_state").pluck().get()).toEqual(
      before
    );
    expect(source.checkpointPublicationReceipt()).toBeUndefined();
    source.driver.db.exec("DROP TRIGGER refuse_receipt");
    source.confirmCheckpointPublication(receipt);
    const stamp = source.driver.stamp();
    source.confirmCheckpointPublication(receipt);
    expect(source.driver.stamp()).toBe(stamp);
    const local = source.driver.db
      .prepare("SELECT checkpoint FROM replica_state")
      .pluck()
      .get() as Buffer;
    expect(decodeReplicaCheckpoint(local, source.profile)).toEqual(header);
    await warm.start();
    await warm.stop();
    const image = wasm ? source.driver.db.serialize() : undefined;
    source.close();
    const reopened = await peer(undefined, wasm ? ":memory:" : file, "checkpoint-receipt", {
      ...(wasm && image ? { driver: wasm.open(image) } : {}),
    });
    stores.push(reopened);
    expect(reopened.checkpoint()).toEqual(original);
    expect(reopened.checkpointPublicationReceipt()).toEqual(receipt);
    const refusing = {
      ...reopened.publicationCheckpointSource(),
      pages: {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              throw new Error("unchanged baseline rows revisited");
            },
          };
        },
      },
    };
    const unchangedWrites = [...writes];
    const sourceRead = vi
      .spyOn(reopened, "publicationCheckpointSource")
      .mockImplementation(() => refusing);
    const cold = new AutomaticReplicaSync(reopened, provider, 1, 60000);
    syncs.push(cold);
    try {
      await cold.start();
      expect(cold.status.phase).toBe("idle");
      expect(writes).toEqual(unchangedWrites);
    } finally {
      await cold.stop();
      sourceRead.mockRestore();
    }
    expect(await reuseReplicaCheckpointPublication(provider, prefix, refusing, receipt)).toBe(true);
    expect(writes).toEqual(unchangedWrites);
    expect(
      await reuseReplicaCheckpointPublication(provider, prefix + "other/", refusing, receipt)
    ).toBe(false);
    const manifestName = prefix + "checkpoint.json",
      originalManifest = objects.get(manifestName);
    const part = [...objects.keys()].find(name => name.includes("/checkpoint-parts/"));
    if (!originalManifest || !part) throw new Error("published baseline fixture is empty");
    const originalPart = objects.get(part);
    // 完整目录可用时不逐片请求，仍须发现其中任一分片缺失。
    const listed = {
      ...provider,
      listAll: async (root: string) => [...objects.keys()].filter(name => name.startsWith(root)),
      list: async () => {
        throw new Error("individual lookups unavailable");
      },
    };
    expect(await reuseReplicaCheckpointPublication(listed, prefix, refusing, receipt)).toBe(true);
    objects.delete(part);
    expect(await reuseReplicaCheckpointPublication(listed, prefix, refusing, receipt)).toBe(false);
    expect(await reuseReplicaCheckpointPublication(provider, prefix, refusing, receipt)).toBe(
      false
    );
    expect(writes).toEqual(unchangedWrites);
    await publishReplicaCheckpoint(provider, prefix, reopened.publicationCheckpointSource());
    expect(objects.get(part)).toEqual(originalPart);
    const changed = JSON.parse(Buffer.from(originalManifest).toString("utf8"));
    changed.parts[0].hash = bytesHash(Buffer.from("other immutable bytes"));
    const corrupted = Buffer.from(canonicalJson(changed));
    objects.set(manifestName, corrupted);
    const beforeConflict = [...writes];
    await expect(
      reuseReplicaCheckpointPublication(provider, prefix, refusing, receipt)
    ).rejects.toThrow("发布回执与原清单冲突");
    expect(writes).toEqual(beforeConflict);
    expect(objects.get(manifestName)).toEqual(corrupted);
    objects.set(manifestName, originalManifest);
    let reads = 0;
    const racing = {
      ...provider,
      async get(name: string) {
        const bytes = await provider.get(name);
        return name === manifestName && ++reads === 2 ? corrupted : bytes;
      },
    };
    await expect(
      reuseReplicaCheckpointPublication(racing, prefix, refusing, receipt)
    ).rejects.toThrow("发布回执与原清单冲突");
    expect(objects.get(manifestName)).toEqual(originalManifest);
    const future = {
      ...JSON.parse(Buffer.from(local).toString("utf8")),
      publicationReceipt: { ...receipt, version: 2, extra: ["preserved"] },
    };
    const futureBytes = Buffer.from(canonicalJson(future));
    reopened.driver.db.prepare("UPDATE replica_state SET checkpoint=?").run(futureBytes);
    expect(reopened.checkpointPublicationReceipt()).toBeUndefined();
    reopened.confirmCheckpointPublication(receipt);
    expect(
      reopened.driver.db.prepare("SELECT checkpoint FROM replica_state").pluck().get()
    ).toEqual(futureBytes);
  }
);

it("原基线重开只补缺片，清单冲突与损坏分页不覆盖原材料或安装半份事实", async () => {
  const source = await peer(undefined, ":memory:", "checkpoint-resume", {
    initialize: db => db.exec("INSERT INTO notes(title,body)VALUES('protected','original')"),
  });
  stores.push(source);
  const { provider, objects, writes } = memoryObjects(),
    prefix = "checkpoint-resume/";
  const original = source.driver.db.serialize();
  const published = await publishReplicaCheckpoint(provider, prefix, source.checkpointSource());
  const part = [...objects.keys()].find(name => name.includes("/checkpoint-parts/"));
  if (!part) throw new Error("nonempty checkpoint fixture required");
  const originalPart = objects.get(part),
    manifestName = prefix + "checkpoint.json",
    originalManifest = objects.get(manifestName);
  if (!originalPart || !originalManifest)
    throw new Error("checkpoint fixture missing original bytes");
  const joined = await peer(await readReplicaCheckpoint(provider, prefix, source.profile));
  stores.push(joined);
  expect(joined.checkpointPublicationReceipt()).toEqual(published);
  const invalidSize = JSON.parse(Buffer.from(originalManifest).toString("utf8"));
  invalidSize.parts[0].rawBytes++;
  objects.set(manifestName, Buffer.from(canonicalJson(invalidSize)));
  const invalid = await readReplicaCheckpoint(provider, prefix, source.profile);
  await expect(peer(invalid)).rejects.toThrow();
  objects.set(manifestName, originalManifest);
  objects.delete(part);
  const before = writes.length;
  await publishReplicaCheckpoint(provider, prefix, source.checkpointSource());
  expect(writes.slice(before)).toEqual([part]);
  expect(objects.get(part)).toEqual(originalPart);
  const changed = JSON.parse(Buffer.from(originalManifest).toString("utf8"));
  changed.header.id = "another-baseline";
  const corrupted = Buffer.from(canonicalJson(changed));
  objects.set(manifestName, corrupted);
  const unchangedWrites = [...writes];
  await expect(
    publishReplicaCheckpoint(provider, prefix, source.checkpointSource())
  ).rejects.toThrow("原基线冲突");
  expect(writes).toEqual(unchangedWrites);
  expect(objects.get(manifestName)).toEqual(corrupted);
  objects.set(manifestName, originalManifest);
  objects.set(part, new Uint8Array([255]));
  const read = await readReplicaCheckpoint(provider, prefix, source.profile);
  const directory = mkdtempSync(join(tmpdir(), "tau-checkpoint-retry-"));
  directories.push(directory);
  const targetFile = join(directory, "target.db");
  await expect(peer(read, targetFile, "checkpoint-target")).rejects.toThrow("分页校验失败");
  const failed = new Database(targetFile, { readonly: true });
  try {
    expect(failed.prepare("SELECT count(*) FROM notes").pluck().get()).toBe(0);
  } finally {
    failed.close();
  }
  expect(source.driver.db.serialize().equals(original)).toBe(true);
  objects.set(part, originalPart);
  const paginated = {
    ...provider,
    async list(prefix: string, after?: string) {
      const page = await provider.list(prefix, after);
      return { ...page, ...(!after && page.names.length === 1 ? { next: page.names[0] } : {}) };
    },
  };
  await publishReplicaCheckpoint(paginated, prefix, source.checkpointSource());
  expect(writes).toEqual(unchangedWrites);
  const target = await peer(
    await readReplicaCheckpoint(provider, prefix, source.profile),
    targetFile,
    "checkpoint-target"
  );
  stores.push(target);
  expect(visible(target)).toEqual(visible(source));
});

it("自动通道如实报告准备等待，继续独立数据并从晚封存位置补传正文", async () => {
  const extra =
    "CREATE TABLE preparation_ready(id INTEGER PRIMARY KEY,ready INTEGER NOT NULL); INSERT INTO preparation_ready VALUES(1,0);";
  const declaration = { ...policies, preparation_ready: { scope: "local" as const } };
  const source = await peer(undefined, ":memory:", "auto-network", {
    initialize: db => {
      db.exec(extra);
      db.exec("INSERT INTO notes(title,body) VALUES('original','original')");
    },
    policies: declaration,
    storeOptions: {
      publicationPolicy: db => ({
        scopes: (event, current) => referencedPublicationScopes(event, current, "notes"),
        ready: () => Boolean(db.prepare("SELECT ready FROM preparation_ready").pluck().get()),
      }),
    },
  });
  const target = await peer(source.checkpoint(), ":memory:", "receiver", {
    initialize: db => db.exec(extra),
    policies: declaration,
  });
  stores.push(source, target);
  source.write(db => db.exec("UPDATE notes SET body='prepared'"));
  source.write(db => db.exec("INSERT INTO folders(title) VALUES('independent')"));
  const directory = mkdtempSync(join(tmpdir(), "tau-auto-queue-http-"));
  directories.push(directory);
  const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
  relays.push(relay);
  const sender = new AutomaticReplicaSync(
      source,
      new LoopbackReplicaProvider(relay.url, relay.token),
      1,
      60000
    ),
    receiver = new AutomaticReplicaSync(
      target,
      new LoopbackReplicaProvider(relay.url, relay.token),
      1,
      60000
    );
  syncs.push(sender, receiver);
  await sender.start();
  await receiver.start();
  await sender.flush();
  expect(sender.status.phase).toBe("waiting");
  expect(target.driver.db.prepare("SELECT body FROM notes").pluck().get()).toBe("original");
  expect(target.driver.db.prepare("SELECT title FROM folders").pluck().get()).toBe("independent");
  source.write(db => db.exec("UPDATE preparation_ready SET ready=1"));
  await sender.flush();
  await receiver.flush();
  // 接收端确认水位还会唤醒发送端，等这轮检查完成再核对最终状态。
  await vi.waitFor(() => expect(sender.status.phase).toBe("idle"));
  expect(target.driver.db.prepare("SELECT body FROM notes").pluck().get()).toBe("prepared");
  expect(canonicalJson(target.logicalRows())).toBe(canonicalJson(source.logicalRows()));
  expect(target.outcomes()).toEqual(source.outcomes());
});

it("本地 HTTP 通道缺少组内一个对象时独立数据先到，补片后一次更新完整数据", async () => {
  const source = await peer(undefined, ":memory:", "network-publication", {
    initialize: db => db.exec("INSERT INTO notes(title,body) VALUES('original','original')"),
  });
  stores.push(source);
  const target = await peer(source.checkpoint());
  stores.push(target);
  source.write(db => db.exec("UPDATE notes SET title='ready'"));
  source.write(db => db.exec("UPDATE notes SET body='ready'"));
  source.write(db => db.exec("INSERT INTO folders(title) VALUES('independent')"));
  source.registerPublication({
    id: "network-ready",
    events: ["network-publication#1", "network-publication#2"],
  });
  const directory = mkdtempSync(join(tmpdir(), "tau-network-publication-"));
  directories.push(directory);
  const relay = await startLocalReplicaRelay({ database: join(directory, "objects.db") });
  relays.push(relay);
  const frames = source.frames(),
    first = frames[0],
    last = frames[1],
    independent = frames[2];
  if (!first || !last || !independent) throw new Error("网络片段缺失");
  let completed = false;
  const outgoing = new AutomaticReplicaSync(
    {
      configuration: source.configuration,
      protocolEpoch: source.protocolEpoch,
      compatibleReadEpochs: source.compatibleReadEpochs,
      schemaMaterial: source.schemaMaterial.bind(source),
      acceptSchema: source.acceptSchema.bind(source),
      profile: source.profile,
      checkpointSource: source.checkpointSource.bind(source),
      frames: source.frames.bind(source),
      framesPage: async after => ({
        frames: completed
          ? after === "complete"
            ? []
            : [last]
          : after
            ? []
            : [first, independent],
        cursor: completed ? "complete" : "partial",
        hasMore: false,
      }),
      knownEncodings: source.knownEncodings.bind(source),
      backlog: source.backlog.bind(source),
      receive: source.receive.bind(source),
      reconcile: source.reconcile.bind(source),
      onCommitted: source.onCommitted.bind(source),
    },
    new LoopbackReplicaProvider(relay.url, relay.token),
    1,
    60000
  );
  const incoming = new AutomaticReplicaSync(
    target,
    new LoopbackReplicaProvider(relay.url, relay.token),
    1,
    60000
  );
  syncs.push(outgoing, incoming);
  await outgoing.start();
  await incoming.start();
  expect(incoming.status.phase).toBe("waiting");
  expect(target.driver.db.prepare("SELECT title,body FROM notes").get()).toEqual({
    title: "original",
    body: "original",
  });
  expect(target.driver.db.prepare("SELECT title FROM folders").pluck().get()).toBe("independent");
  await incoming.stop();
  completed = true;
  await outgoing.flush();
  await incoming.start();
  await incoming.flush();
  expect(target.driver.db.prepare("SELECT title,body FROM notes").get()).toEqual({
    title: "ready",
    body: "ready",
  });
  expect(incoming.status.phase).toBe("idle");
});

it.each(["invalid", "incompatible"] as const)(
  "%s 收件保全后继续应用同页独立增量，去重、重开及增量游标不掩盖故障",
  async rejected => {
    const directory = mkdtempSync(join(tmpdir(), "tau-durable-rejection-"));
    directories.push(directory);
    const source = await peer(),
      filename = join(directory, "receiver.db");
    let target = await peer(source.checkpoint(), filename, "durable-receiver");
    stores.push(source, target);
    source.write(db => db.exec("INSERT INTO folders(title)VALUES('独立数据')"));
    const frame = source.frames()[0];
    if (!frame) throw new Error("缺少独立增量");
    const bad =
      rejected === "invalid"
        ? Buffer.from("damaged event")
        : Buffer.from(
            JSON.stringify({ ...JSON.parse(Buffer.from(frame).toString()), protocol: 99 })
          );
    const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
    relays.push(relay);
    const provider = new LoopbackReplicaProvider(relay.url, relay.token);
    let badReads = 0;
    const createSync = () => {
      const sync = new AutomaticReplicaSync(
        target,
        {
          get: async name => {
            if (name.endsWith(`${bytesHash(bad)}.bin`)) badReads++;
            return provider.get(name);
          },
          putImmutable: provider.putImmutable.bind(provider),
          list: provider.list.bind(provider),
          changes: provider.changes.bind(provider),
        },
        1,
        60000
      );
      syncs.push(sync);
      return sync;
    };
    let sync = createSync();
    const root = `${sync.libraryRoot}data/epoch-${target.protocolEpoch}/events/`;
    await provider.putImmutable(`${root}${bytesHash(bad)}.bin`, bad);
    await provider.putImmutable(`${root}${bytesHash(frame)}.bin`, frame);
    await expect(sync.start()).rejects.toThrow("同步输入");
    expect(target.driver.db.prepare("SELECT title FROM folders").pluck().all()).toEqual([
      "独立数据",
    ]);
    await expect(sync.flush()).rejects.toThrow("同步输入");
    expect(sync.status.phase).toBe("error");
    expect(badReads).toBe(1);
    await sync.stop();
    target.close();
    target = await peer(undefined, filename, "durable-receiver");
    stores.push(target);
    sync = createSync();
    await expect(sync.start()).rejects.toThrow("同步输入");
    expect(sync.status.phase).toBe("error");
    expect(badReads).toBe(1);
    expect(
      target.driver.db
        .prepare("SELECT status,payload FROM replica_inbox WHERE encoding_id=?")
        .get(bytesHash(bad))
    ).toEqual({ status: rejected, payload: bad });
    source.write(db => db.exec("INSERT INTO folders(title)VALUES('后续增量')"));
    const next = source.frames().at(-1);
    if (!next) throw new Error("缺少后续增量");
    await provider.putImmutable(`${root}${bytesHash(next)}.bin`, next);
    await expect(sync.flush()).rejects.toThrow("同步输入");
    expect(target.driver.db.prepare("SELECT title FROM folders ORDER BY id").pluck().all()).toEqual(
      ["独立数据", "后续增量"]
    );
    expect(target.driver.db.pragma("integrity_check", { simple: true })).toBe("ok");
  }
);

it("发现更高协议代次时停推并保全本机队列，显式兼容的新端仍能读取第一代", async () => {
  const old = await peer();
  const newer = await peer(old.checkpoint(), ":memory:", "future-reader", {
    storeOptions: { protocolEpoch: 2, compatibleReadEpochs: [1] },
  });
  stores.push(old, newer);
  const { provider, writes } = memoryObjects();
  const first = new AutomaticReplicaSync(old, provider, 1, 60000);
  syncs.push(first);
  await first.start();
  old.write(db => db.prepare("INSERT INTO notes(title,body)VALUES('shared','original')").run());
  await first.flush();
  await first.stop();
  old.write(db => db.prepare("INSERT INTO notes(title,body)VALUES('offline','retained')").run());
  const before = old.frames().map(bytesHash);
  const future = new AutomaticReplicaSync(newer, provider, 1, 60000);
  syncs.push(future);
  await future.start();
  expect(newer.driver.db.prepare("SELECT body FROM notes WHERE title='shared'").pluck().get()).toBe(
    "original"
  );
  await future.stop();
  const count = writes.length;
  const original = new AutomaticReplicaSync(old, provider, 1, 60000);
  syncs.push(original);
  await expect(original.start()).rejects.toThrow("REPLICA_PROTOCOL_EPOCH_REQUIRED");
  expect(writes).toHaveLength(count);
  expect(old.frames().map(bytesHash)).toEqual(before);
  expect(old.driver.db.prepare("SELECT body FROM notes WHERE title='offline'").pluck().get()).toBe(
    "retained"
  );
});

it("跨版本HTTP同步沿原命名空间保留旧字节，补接旧收件与离线发件，丢确认和重开不再上传旧事实", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tau-profile-network-"));
  directories.push(directory);
  const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
  relays.push(relay);
  const base = new LoopbackReplicaProvider(relay.url, relay.token);
  const puts: string[] = [];
  let loseConfirmation = false;
  const provider = {
    get: base.get.bind(base),
    list: base.list.bind(base),
    changes: base.changes.bind(base),
    async putImmutable(name: string, bytes: Uint8Array) {
      puts.push(name);
      await base.putImmutable(name, bytes);
      if (loseConfirmation && name.includes("/events/")) {
        loseConfirmation = false;
        throw new Error("lost-upgrade-confirmation");
      }
    },
  };
  const oldA = await peer(undefined, join(directory, "a.db"), "upgrade-a", {
    initialize: db =>
      db.exec(
        "INSERT INTO notes(title,body)VALUES('original','baseline');INSERT INTO opaque(bits,wide)VALUES(X'000102FF',9223372036854775807)"
      ),
  });
  const oldProfile = oldA.profile;
  const oldB = await peer(oldA.checkpoint(), join(directory, "b.db"), "upgrade-b");
  stores.push(oldA, oldB);
  const oldSender = new AutomaticReplicaSync(oldA, provider, 1, 60000);
  const oldReceiver = new AutomaticReplicaSync(oldB, provider, 1, 60000);
  syncs.push(oldSender, oldReceiver);
  await oldSender.start();
  await oldReceiver.start();
  oldA.write(db => db.exec("UPDATE notes SET body='before-upgrade'"));
  await oldSender.flush();
  await oldReceiver.flush();
  await oldSender.stop();
  await oldReceiver.stop();
  const inventory = () => relay.objects() as { name: string; hash: string; bytes: number }[];
  const original = inventory();
  const names = new Set(original.map(object => object.name));
  const before = puts.length;
  const origin = { schemaRevision: 1, profile: oldProfile.hash };
  const migrate = async (old: ReplicaStore) => {
    old.close({ keepDatabase: true });
    old.driver.db.exec("ALTER TABLE notes ADD COLUMN extra TEXT NOT NULL DEFAULT 'legacy'");
    const current = await ReplicaStore.open(
      old.driver,
      old.configuration,
      policies,
      undefined,
      undefined,
      undefined,
      { initialization: "resume", previousProfiles: [oldProfile] }
    );
    stores.push(current);
    return current;
  };
  let a = await migrate(oldA);
  a.write(db => db.exec("UPDATE notes SET body='after-upgrade',extra='upgraded'"));
  for (let index = 0; index < 70; index++)
    a.write(db =>
      db.prepare("UPDATE notes SET extra=?").run(index === 69 ? "upgraded" : `queued-${index}`)
    );
  const rawA = a.frames().map(bytes => Buffer.from(bytes));
  const queueA = a.driver.db.prepare("SELECT * FROM replica_outbox ORDER BY rowid").all();
  const missingScope = new AutomaticReplicaSync(a, provider, 2, 60000);
  syncs.push(missingScope);
  await expect(missingScope.start()).rejects.toThrow("REPLICA_DATA_SCOPE_CONFLICT");
  await missingScope.stop();
  expect(inventory()).toEqual(original);
  const sender = new AutomaticReplicaSync(a, provider, 2, 60000, undefined, origin);
  syncs.push(sender);
  loseConfirmation = true;
  await expect(sender.start()).rejects.toThrow("lost-upgrade-confirmation");
  await sender.flush();
  expect(a.frames().map(bytes => Buffer.from(bytes))).toEqual(rawA);
  expect(a.driver.db.prepare("SELECT * FROM replica_outbox ORDER BY rowid").all()).toEqual(queueA);
  oldB.write(db =>
    db.exec(
      "UPDATE notes SET title='offline-name';INSERT INTO folders(title)VALUES('offline-folder')"
    )
  );
  const pendingB = oldB.frames().map(bytes => Buffer.from(bytes));
  const newerFrames = rawA.filter(bytes => JSON.parse(bytes.toString()).profile === a.profile.hash);
  const newer = newerFrames[0];
  if (!newer) throw new Error("缺少真实新版事件");
  for (const bytes of [...newerFrames].reverse())
    expect(await oldB.receive(bytes)).toBe("incompatible");
  const wrapped = wrapReplicaPublicationFrame(
    newer,
    canonicalJson({
      id: "upgrade-captured",
      events: [decodeReplicaEvent(newer, a.profile, a.limits).id],
    })
  );
  expect(await oldB.receive(wrapped)).toBe("incompatible");
  const damaged = Buffer.from(
    canonicalJson({ ...JSON.parse(newer.toString()), sequence: "broken" })
  );
  expect(await oldB.receive(damaged)).toBe("incompatible");
  await expect(oldReceiver.start()).rejects.toThrow("升级");
  await oldReceiver.stop();
  expect(oldB.frames().map(bytesHash).sort()).toEqual(
    [
      ...new Set(
        [
          ...pendingB,
          ...rawA.filter(
            bytes =>
              JSON.parse(Buffer.from(bytes).toString()).id !==
              JSON.parse(Buffer.from(newer).toString()).id
          ),
          wrapped,
        ].map(bytesHash)
      ),
    ].sort()
  );
  let b = await migrate(oldB);
  const receiver = new AutomaticReplicaSync(b, provider, 2, 60000, undefined, origin);
  syncs.push(receiver);
  await expect(receiver.start()).rejects.toThrow("同步输入已保留");
  await sender.flush();
  await expect(receiver.flush()).rejects.toThrow("同步输入已保留");
  for (const store of [a, b]) {
    expect(store.driver.db.prepare("SELECT title,body,extra FROM notes").get()).toEqual({
      title: "offline-name",
      body: "after-upgrade",
      extra: "upgraded",
    });
    expect(store.driver.db.prepare("SELECT title FROM folders").pluck().all()).toEqual([
      "offline-folder",
    ]);
    expect(store.driver.db.prepare("SELECT bits,wide FROM opaque").get()).toEqual({
      bits: Buffer.from([0, 1, 2, 255]),
      wide: 9223372036854775807n,
    });
    expect(store.backlog()).toEqual({
      waiting: false,
      invalid: store === b,
      incompatible: false,
      conflict: false,
    });
  }
  expect(
    b.driver.db
      .prepare("SELECT payload,status FROM replica_inbox WHERE encoding_id=?")
      .get(bytesHash(newer))
  ).toEqual({ payload: newer, status: "known" });
  expect(
    b.driver.db
      .prepare("SELECT payload,status FROM replica_inbox WHERE encoding_id=?")
      .get(bytesHash(wrapped))
  ).toEqual({ payload: Buffer.from(wrapped), status: "known" });
  expect(
    b.driver.db
      .prepare("SELECT payload,status FROM replica_inbox WHERE encoding_id=?")
      .get(bytesHash(damaged))
  ).toEqual({ payload: damaged, status: "invalid" });
  expect(puts.slice(before).filter(name => names.has(name))).toEqual([]);
  const expected = [
    ...new Set(
      [...rawA, ...pendingB, wrapped]
        .map(bytes => `${oldSender.eventsRoot}${bytesHash(bytes)}.bin`)
        .filter(name => !names.has(name))
    ),
  ].sort();
  expect(
    puts
      .slice(before)
      .filter(name => name.includes("/events/"))
      .sort()
  ).toEqual(expected);
  for (const object of original)
    expect(inventory().find(item => item.name === object.name)).toEqual(object);
  expect(
    inventory()
      .filter(object => object.name.includes("/data/"))
      .every(
        object =>
          object.name.startsWith(oldSender.dataRoot) || object.name.startsWith(oldSender.eventsRoot)
      )
  ).toBe(true);
  expect(sender.dataRoot).toBe(oldSender.dataRoot);
  expect(receiver.dataRoot).toBe(oldSender.dataRoot);
  await sender.stop();
  await receiver.stop();
  a.close();
  b.close();
  a = await peer(undefined, join(directory, "a.db"), "upgrade-a", {
    storeOptions: { initialization: "resume", previousProfiles: [oldProfile] },
  });
  b = await peer(undefined, join(directory, "b.db"), "upgrade-b", {
    storeOptions: { initialization: "resume", previousProfiles: [oldProfile] },
  });
  stores.push(a, b);
  const cold = puts.length;
  for (const store of [a, b]) {
    const sync = new AutomaticReplicaSync(store, provider, 2, 60000, undefined, origin);
    syncs.push(sync);
    if (store === b) await expect(sync.start()).rejects.toThrow("同步输入已保留");
    else await sync.start();
    await sync.stop();
  }
  expect(puts.slice(cold)).toEqual([]);
  const forgotten = new AutomaticReplicaSync(a, provider, 3, 60000);
  syncs.push(forgotten);
  await expect(forgotten.start()).rejects.toThrow("REPLICA_DATA_SCOPE_CONFLICT");
  await forgotten.stop();
  const next = new AutomaticReplicaSync(a, provider, 3, 60000, undefined, origin);
  syncs.push(next);
  await next.start();
  await next.stop();
  const unchanged = inventory();
  const wrong = new AutomaticReplicaSync(a, provider, 3, 60000, undefined, {
    ...origin,
    schemaRevision: 2,
  });
  syncs.push(wrong);
  await expect(wrong.start()).rejects.toThrow("REPLICA_DATA_SCOPE_CONFLICT");
  await wrong.stop();
  expect(inventory()).toEqual(unchanged);
});

it("离线唯一约束自动收敛并保留原包，后续独立事务继续同步且不进入错误状态", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tau-durable-conflict-"));
  directories.push(directory);
  const source = await peer(undefined, ":memory:", "first"),
    target = await peer(source.checkpoint(), join(directory, "receiver.db"), "second");
  stores.push(source, target);
  source.write(db => db.exec("INSERT INTO folders(title)VALUES('同名目录')"));
  target.write(db => db.exec("INSERT INTO folders(title)VALUES('同名目录')"));
  const original = target.frames().map(frame => Buffer.from(frame));
  source.write(db => db.exec("INSERT INTO folders(title)VALUES('独立目录')"));
  const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
  relays.push(relay);
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  const sync = new AutomaticReplicaSync(
    target,
    {
      get: provider.get.bind(provider),
      putImmutable: provider.putImmutable.bind(provider),
      list: provider.list.bind(provider),
      changes: provider.changes.bind(provider),
    },
    1,
    60000
  );
  syncs.push(sync);
  const publish = async () => {
    for (const frame of source.frames())
      await provider.putImmutable(`${sync.eventsRoot}${bytesHash(frame)}.bin`, frame);
  };
  await publish();
  await sync.start();
  expect(sync.status).toMatchObject({ phase: "idle", backlog: { conflict: true } });
  expect(
    target.driver.db.prepare("SELECT title FROM folders ORDER BY title").pluck().all()
  ).toEqual(["同名目录", "独立目录"]);
  await sync.flush();
  await sync.stop();
  await sync.start();
  source.write(db => db.exec("INSERT INTO notes(title,body)VALUES('后续独立笔记','正文')"));
  await publish();
  await sync.flush();
  expect(target.driver.db.prepare("SELECT title,body FROM notes").all()).toEqual([
    { title: "后续独立笔记", body: "正文" },
  ]);
  expect(target.frames().map(frame => Buffer.from(frame))).toEqual(
    expect.arrayContaining(original)
  );
  expect(target.driver.db.pragma("foreign_key_check")).toEqual([]);
  expect(sync.status).toMatchObject({ phase: "idle", backlog: { conflict: true } });
  expect(
    target
      .diagnosticSummary()
      .recent.some(
        event =>
          event.phase === "conflict" &&
          event.table === "folders" &&
          event.reason === "SQLITE_CONSTRAINT_UNIQUE"
      )
  ).toBe(true);
});

it("Rust 持久端重建规划器后仍报告坏包与缺片，补齐发布组只清除真实已解决的等待", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tau-native-backlog-"));
  directories.push(directory);
  const source = await peer(undefined, ":memory:", "native-backlog-source", {
    initialize: db => db.exec("INSERT INTO notes(title,body)VALUES('original','original')"),
  });
  stores.push(source);
  const process = await openRustReplicaPeer(directory, schema + metadata);
  const configuration = { ...source.configuration, actor: "native-backlog-target" };
  let phone = await NativeReplicaEndpoint.open(
    process.connection,
    { nativeBinding: binding },
    configuration,
    policies,
    source.checkpoint()
  );
  try {
    const { provider } = memoryObjects();
    const receipt = await publishReplicaCheckpoint(
      provider,
      "native-checkpoint/",
      await phone.publicationCheckpointSource()
    );
    await phone.confirmCheckpointPublication(receipt);
    expect(await phone.checkpointPublicationReceipt()).toEqual(receipt);
    source.write(db => db.exec("UPDATE notes SET title='ready'"));
    source.write(db => db.exec("UPDATE notes SET body='ready'"));
    source.registerPublication({
      id: "native-backlog-group",
      events: ["native-backlog-source#1", "native-backlog-source#2"],
    });
    source.write(db => db.exec("INSERT INTO folders(title)VALUES('独立数据')"));
    const [first, last, independent] = source.frames();
    if (!first || !last || !independent) throw new Error("发布组输入缺失");
    const bad = Buffer.from("preserved invalid input");
    expect(await phone.receive(bad)).toBe("invalid");
    await phone.receive(first);
    await phone.receive(independent);
    await phone.reconcile();
    expect(await phone.backlog()).toEqual({
      waiting: true,
      invalid: true,
      incompatible: false,
      conflict: false,
    });
    expect(await phone.rows("SELECT title,body FROM notes")).toEqual([
      { title: "original", body: "original" },
    ]);
    expect(await phone.rows("SELECT title FROM folders")).toEqual([{ title: "独立数据" }]);
    await phone.close();
    phone = await NativeReplicaEndpoint.open(
      process.connection,
      { nativeBinding: binding },
      configuration,
      policies
    );
    expect(await phone.checkpointPublicationReceipt()).toEqual(receipt);
    expect(await phone.backlog()).toMatchObject({ waiting: true, invalid: true });
    await phone.receive(last);
    await phone.reconcile();
    expect(await phone.backlog()).toEqual({
      waiting: false,
      invalid: true,
      incompatible: false,
      conflict: false,
    });
    expect(await phone.rows("SELECT title,body FROM notes")).toEqual([
      { title: "ready", body: "ready" },
    ]);
    const preserved = await phone.rows("SELECT payload FROM replica_inbox WHERE status='invalid'");
    expect(
      preserved.map(row => {
        if (!(row.payload instanceof Uint8Array)) throw new Error("原始收件不是二进制");
        return Buffer.from(row.payload);
      })
    ).toEqual([bad]);
  } finally {
    await phone.close();
    await process.close();
  }
});

const stores: ReplicaStore[] = [],
  syncs: AutomaticReplicaSync[] = [],
  relays: Awaited<ReturnType<typeof startLocalReplicaRelay>>[] = [];
const directories: string[] = [];
afterEach(async () => {
  for (const sync of syncs.splice(0)) await sync.stop();
  for (const relay of relays.splice(0)) await relay.close();
  for (const store of stores.splice(0)) if (store.driver.db.open) store.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

it("真实服务自动传播修改、离线补传、晚加入且不会重连本机数据库", async () => {
  const relay = await startLocalReplicaRelay({
    database: join(mkdtempSync(join(tmpdir(), "tau-relay-")), "objects.db"),
  });
  relays.push(relay);
  const left = await peer();
  stores.push(left);
  const right = await peer(left.checkpoint());
  stores.push(right);
  const handles = [left.driver.db, right.driver.db];
  const first = new AutomaticReplicaSync(
    left,
    new LoopbackReplicaProvider(relay.url, relay.token),
    1,
    100
  );
  syncs.push(first);
  await first.start();
  const second = new AutomaticReplicaSync(
    right,
    new LoopbackReplicaProvider(relay.url, relay.token),
    1,
    100
  );
  syncs.push(second);
  await second.start();
  left.write(db => db.prepare("INSERT INTO notes(title,body) VALUES('电脑','在线')").run());
  await vi.waitFor(() => expect(visible(right)).toEqual(visible(left)), { timeout: 8000 });
  await second.stop();
  right.write(db => db.prepare("INSERT INTO notes(title,body) VALUES('手机','离线')").run());
  left.write(db => db.prepare("INSERT INTO folders(title) VALUES('在线文件夹')").run());
  await second.start();
  await first.flush();
  await vi.waitFor(() => expect(visible(right)).toEqual(visible(left)), { timeout: 8000 });
  const late = await peer(left.checkpoint());
  stores.push(late);
  const third = new AutomaticReplicaSync(
    late,
    new LoopbackReplicaProvider(relay.url, relay.token),
    1,
    100
  );
  syncs.push(third);
  await third.start();
  await vi.waitFor(() => expect(visible(late)).toEqual(visible(left)), { timeout: 8000 });
  expect(left.driver.db).toBe(handles[0]);
  expect(right.driver.db).toBe(handles[1]);
  expect(relay.objects().length).toBeGreaterThan(0);
});

it("服务重启保留不可变增量，未授权读取不能取得用户字节", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tau-relay-restart-"));
  let relay = await startLocalReplicaRelay({ database: join(directory, "objects.db") });
  relays.push(relay);
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  const content = new TextEncoder().encode("opaque bytes");
  await provider.putImmutable("opaque/key", content);
  expect(Buffer.from((await provider.get("opaque/key")) ?? [])).toEqual(Buffer.from(content));
  expect((await fetch(`${relay.url}/objects?prefix=opaque`)).status).toBe(401);
  await expect(provider.putImmutable("opaque/key", new Uint8Array([1]))).rejects.toThrow("冲突");
  const token = relay.token;
  relays.pop();
  await relay.close();
  relay = await startLocalReplicaRelay({ database: join(directory, "objects.db"), token });
  relays.push(relay);
  expect(
    Buffer.from((await new LoopbackReplicaProvider(relay.url, token).get("opaque/key")) ?? [])
  ).toEqual(Buffer.from(content));
});

it("批量传输中一个对象失败不越过游标，已完成对象保留并在重试后完整接收", async () => {
  const source = await peer(),
    target = await peer(source.checkpoint());
  stores.push(source, target);
  for (let index = 0; index < 12; index++)
    source.write(db => db.prepare("INSERT INTO folders(title)VALUES(?)").run(`batch-${index}`));
  const directory = mkdtempSync(join(tmpdir(), "tau-transfer-batch-"));
  directories.push(directory);
  const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
  relays.push(relay);
  const base = new LoopbackReplicaProvider(relay.url, relay.token);
  const frames = source.frames(),
    failedHash = bytesHash(frames[2]);
  let failure = true,
    active = 0,
    peak = 0;
  const completed = new Map<string, number>();
  const sender = new AutomaticReplicaSync(
    source,
    {
      get: base.get.bind(base),
      list: base.list.bind(base),
      changes: base.changes.bind(base),
      async putImmutable(name, bytes) {
        if (!name.includes("/events/")) return base.putImmutable(name, bytes);
        active++;
        peak = Math.max(peak, active);
        try {
          if (failure && name.endsWith(`${failedHash}.bin`))
            throw new Error("one transfer interrupted");
          await base.putImmutable(name, bytes);
          completed.set(name, (completed.get(name) ?? 0) + 1);
        } finally {
          active--;
        }
      },
    },
    1,
    60000
  );
  syncs.push(sender);
  await expect(sender.start()).rejects.toThrow("one transfer interrupted");
  expect(active).toBe(0);
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(4);
  failure = false;
  await sender.flush();
  const receiver = new AutomaticReplicaSync(target, base, 1, 60000);
  syncs.push(receiver);
  await receiver.start();
  expect(visible(target)).toEqual(visible(source));
  expect([...completed.values()].every(count => count === 1)).toBe(true);
  expect(sender.status.phase).toBe("idle");
  expect(receiver.status.phase).toBe("idle");
});

it("初次加入从真实服务分页恢复，损坏分页不安装半份资料且可续传后接收新修改", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tau-bootstrap-http-"));
  directories.push(directory);
  const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
  relays.push(relay);
  const left = await peer(undefined, ":memory:", undefined, {
    initialize: db =>
      db.transaction(() => {
        const insert = db.prepare("INSERT INTO folders(title)VALUES(?)");
        for (let index = 0; index < 501; index++) insert.run(`原有分组 ${index}`);
      })(),
  });
  stores.push(left);
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  const sender = new AutomaticReplicaSync(left, provider, 1, 100);
  syncs.push(sender);
  await sender.start();
  const manifestBytes = await provider.get(`${sender.dataRoot}checkpoint.json`);
  if (!manifestBytes) throw new Error("检查点清单缺失");
  const manifest = JSON.parse(Buffer.from(manifestBytes).toString()) as {
    parts: { hash: string }[];
  };
  const part = manifest.parts.at(-1);
  if (!part) throw new Error("检查点分页缺失");
  const corrupted = {
    get: async (name: string) =>
      name.endsWith(`${part.hash}.bin`) ? new Uint8Array([0]) : provider.get(name),
    putImmutable: provider.putImmutable.bind(provider),
    list: provider.list.bind(provider),
  };
  const filename = join(directory, "target.db"),
    actor = randomUUID();
  await expect(
    peer(await readReplicaCheckpoint(corrupted, sender.dataRoot, left.profile), filename, actor)
  ).rejects.toThrow("分页校验失败");
  const inspector = new Database(filename, { nativeBinding: binding });
  try {
    expect(inspector.prepare("SELECT count(*) FROM folders").pluck().get()).toBe(0);
    const staged = inspector.prepare("SELECT count(*) FROM replica_rows").pluck().get() as number;
    expect(staged).toBeGreaterThan(0);
    expect(staged).toBeLessThan(left.checkpointSource().rowCount);
  } finally {
    inspector.close();
  }
  const right = await peer(
    await readReplicaCheckpoint(provider, sender.dataRoot, left.profile),
    filename,
    actor
  );
  stores.push(right);
  expect(visible(right)).toEqual(visible(left));
  const receiver = new AutomaticReplicaSync(right, provider, 1, 100);
  syncs.push(receiver);
  await receiver.start();
  left.write(db =>
    db.prepare("INSERT INTO notes(title,body,folder_id)VALUES('后续修改','正文',1)").run()
  );
  await sender.flush();
  await vi.waitFor(() => expect(visible(right)).toEqual(visible(left)), { timeout: 8000 });
});

it("变更游标包含分页后新增的字典序更早对象，服务重启与重复上传不丢失或重复登记", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tau-change-feed-"));
  directories.push(directory);
  let relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
  relays.push(relay);
  let provider = new LoopbackReplicaProvider(relay.url, relay.token);
  const data = new Uint8Array([1, 2, 3]),
    expected = new Set<string>();
  for (let index = 0; index < 270; index++) {
    const name = `scope/z-${String(index).padStart(4, "0")}`;
    expected.add(name);
    await provider.putImmutable(name, data);
  }
  const first = await provider.changes("scope/");
  expect(first.hasMore).toBe(true);
  await provider.putImmutable("unrelated/key", data);
  await provider.putImmutable("scope/a-late", data);
  expected.add("scope/a-late");
  let cursor = first.cursor,
    more = first.hasMore;
  const found = [...first.names];
  while (more) {
    const page = await provider.changes("scope/", cursor);
    found.push(...page.names);
    cursor = page.cursor;
    more = page.hasMore;
  }
  expect(new Set(found)).toEqual(expected);
  expect(found.length).toBe(expected.size);
  const token = relay.token;
  relays.pop();
  await relay.close();
  relay = await startLocalReplicaRelay({ database: join(directory, "relay.db"), token });
  relays.push(relay);
  provider = new LoopbackReplicaProvider(relay.url, token);
  await provider.putImmutable("scope/a-late", data);
  await provider.putImmutable("scope/earlier-after-restart", data);
  const resumed = await provider.changes("scope/", cursor);
  expect(resumed.names).toEqual(["scope/earlier-after-restart"]);
  await expect(provider.changes("other/", resumed.cursor)).rejects.toThrow("读取失败");
});

it("移动端按原生查询预算读取发件，跨页和单条超限都保留原包且游标可续读", async () => {
  // 已接收的大事件也要从手机转发，按行取下一条探测数据就可能超出原生预算。
  const db = new Database(":memory:", { nativeBinding: binding });
  try {
    db.exec(metadata);
    const put = db.prepare(
      "INSERT INTO replica_events(id,actor,sequence,lamport,payload) VALUES(?,'source',?,?,?)"
    );
    const expected: string[] = [];
    for (const size of [16, 8 * 1024 * 1024 + 1, 23]) {
      const sequence = expected.length + 1;
      const bytes = Buffer.alloc(size, sequence);
      bytes[bytes.length - 1] = 255;
      put.run(`source#${sequence}`, sequence, sequence, bytes);
      expected.push(bytesHash(bytes));
    }
    const query = async (sql: string) => {
      const rows = db.prepare(sql).all() as Record<string, unknown>[];
      const total = rows
        .flatMap(row => Object.values(row))
        .reduce<number>(
          (size, value) =>
            size +
            (value instanceof Uint8Array
              ? 2 * value.byteLength
              : typeof value === "string"
                ? Buffer.byteLength(value)
                : 32),
          0
        );
      if (total > 16 * 1024 * 1024) throw new Error("REPLICA_QUERY_CAPACITY");
      return rows;
    };
    const received: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await readReplicaFramePage(query, cursor);
      received.push(...page.frames.map(bytesHash));
      if (!page.hasMore) break;
      expect(page.cursor).not.toBe(cursor);
      expect(received.length).toBeLessThanOrEqual(expected.length);
      cursor = page.cursor;
    }
    expect(received).toEqual(expected);
  } finally {
    db.close();
  }
});

it("同一水位的发布成员共用一次清单读取，换代后重新取证且每个封套仍能独立接收", async () => {
  const source = await peer(undefined, ":memory:", "outgoing");
  const target = await peer(source.checkpoint(), ":memory:", "incoming");
  stores.push(source, target);
  for (const title of ["first", "second", "last"])
    source.write(db => db.prepare("INSERT INTO folders(title)VALUES(?)").run(title));
  const group = { id: "one-manifest", events: ["outgoing#1", "outgoing#2", "outgoing#3"] };
  source.registerPublication(group);
  const manifest = Buffer.from(canonicalJson(group));
  const reader = new ReplicaFrameReader();
  let copies = 0;
  const query = async (sql: string) => {
    const rows = source.driver.db.prepare(sql).all() as Record<string, unknown>[];
    for (const row of rows)
      for (const value of Object.values(row))
        if (value instanceof Uint8Array && manifest.equals(value)) copies++;
    return rows;
  };
  const page = await reader.read(query, undefined, source.driver.stamp(), () =>
    source.driver.stamp()
  );
  expect(copies).toBe(1);
  for (const frame of page.frames) expect(await target.receive(frame)).toBe("known");
  target.reconcile();
  expect(
    target.driver.db.prepare("SELECT title FROM folders ORDER BY title").pluck().all()
  ).toEqual(["first", "last", "second"]);
  source.write(db => db.exec("INSERT INTO folders(title)VALUES('new')"));
  const later = await reader.read(query, page.cursor, source.driver.stamp());
  for (const frame of later.frames) expect(await target.receive(frame)).toBe("known");
  target.reconcile();
  expect(
    target.driver.db.prepare("SELECT title FROM folders WHERE title='new'").pluck().get()
  ).toBe("new");
});

it("发件分页可补传乱序收件与歧义原件，VACUUM 后重新扫描仍保留所有事件", async () => {
  const left = await peer(),
    right = await peer(left.checkpoint());
  stores.push(left, right);
  for (let index = 0; index < 140; index++)
    left.write(db => db.prepare("INSERT INTO folders(title)VALUES(?)").run(`事件 ${index}`));
  let page = await right.framesPage();
  expect(page.frames).toEqual([]);
  const frames = left.frames();
  for (const frame of [...frames].reverse()) await right.receive(frame);
  const expected = new Set(frames.map(frame => Buffer.from(frame).toString("base64"))),
    found = new Set<string>();
  do {
    page = await right.framesPage(page.cursor);
    for (const frame of page.frames) found.add(Buffer.from(frame).toString("base64"));
  } while (page.hasMore);
  expect(found).toEqual(expected);
  const first = frames[0];
  if (!first) throw new Error("缺少可验证的原事件");
  const variant = JSON.parse(Buffer.from(first).toString());
  variant.mutations[0].fields.title.values[0].value = "同身份歧义";
  const actual = new TextEncoder().encode(canonicalJson(variant));
  await right.receive(actual);
  const newer = await right.framesPage(page.cursor);
  expect(newer.frames.some(frame => Buffer.from(frame).equals(actual))).toBe(true);
  right.driver.db.exec("VACUUM");
  let replay = await right.framesPage(newer.cursor);
  const replayed = new Set<string>();
  do {
    for (const frame of replay.frames) replayed.add(Buffer.from(frame).toString("base64"));
    if (!replay.hasMore) break;
    replay = await right.framesPage(replay.cursor);
  } while (true);
  expect(replayed).toEqual(new Set([...expected, Buffer.from(actual).toString("base64")]));
});

it("同步服务丢失对象后游标失效可从本机耐久日志重建，晚加入仍能读取完整检查点", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tau-relay-recover-"));
  directories.push(directory);
  let relay = await startLocalReplicaRelay({ database: join(directory, "original.db") });
  relays.push(relay);
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  const withoutWatch = {
    get: provider.get.bind(provider),
    putImmutable: provider.putImmutable.bind(provider),
    list: provider.list.bind(provider),
    changes: provider.changes.bind(provider),
  };
  const left = await peer(),
    right = await peer(left.checkpoint());
  stores.push(left, right);
  const sender = new AutomaticReplicaSync(left, withoutWatch, 1, 60000),
    receiver = new AutomaticReplicaSync(right, withoutWatch, 1, 60000);
  syncs.push(sender, receiver);
  await sender.start();
  await receiver.start();
  left.write(db => db.exec("INSERT INTO notes(title,body)VALUES('耐久输入','不能丢失')"));
  await sender.flush();
  await receiver.flush();
  const previous = await provider.changes(`${sender.eventsRoot}`),
    token = relay.token,
    port = Number(new URL(relay.url).port);
  relays.pop();
  await relay.close();
  relay = await startLocalReplicaRelay({
    database: join(directory, "replacement.db"),
    token,
    port,
  });
  relays.push(relay);
  await vi.waitFor(() =>
    expect(provider.changes(`${sender.eventsRoot}`, previous.cursor)).rejects.toBeInstanceOf(
      ReplicaProviderCursorExpired
    )
  );
  await sender.flush();
  await receiver.flush();
  const late = await peer(await readReplicaCheckpoint(provider, sender.dataRoot, left.profile));
  stores.push(late);
  const third = new AutomaticReplicaSync(late, withoutWatch, 1, 60000);
  syncs.push(third);
  await third.start();
  expect(visible(late)).toEqual(visible(left));
  expect(visible(right)).toEqual(visible(left));
  expect(left.driver.db.prepare("SELECT body FROM notes").pluck().get()).toBe("不能丢失");
});

it("服务器已保存但上传确认丢失、接收落盘后回执丢失都可重试，不产生第二条业务记录", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tau-replica-lost-ack-"));
  directories.push(directory);
  const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
  relays.push(relay);
  const provider = new LoopbackReplicaProvider(relay.url, relay.token),
    left = await peer(),
    right = await peer(left.checkpoint());
  stores.push(left, right);
  let loseUpload = true,
    loseReceipt = true;
  const faulty = {
    get: provider.get.bind(provider),
    list: provider.list.bind(provider),
    changes: provider.changes.bind(provider),
    putImmutable: async (name: string, bytes: Uint8Array) => {
      await provider.putImmutable(name, bytes);
      if (name.includes("/events/") && loseUpload) {
        loseUpload = false;
        throw new Error("上传确认丢失");
      }
    },
  };
  const sender = new AutomaticReplicaSync(left, faulty, 1, 60000),
    receiver = new AutomaticReplicaSync(
      {
        configuration: right.configuration,
        protocolEpoch: right.protocolEpoch,
        compatibleReadEpochs: right.compatibleReadEpochs,
        schemaMaterial: right.schemaMaterial.bind(right),
        acceptSchema: right.acceptSchema.bind(right),
        profile: right.profile,
        checkpointSource: right.checkpointSource.bind(right),
        frames: right.frames.bind(right),
        framesPage: right.framesPage.bind(right),
        knownEncodings: right.knownEncodings.bind(right),
        backlog: right.backlog.bind(right),
        reconcile: right.reconcile.bind(right),
        onCommitted: right.onCommitted.bind(right),
        receive: async bytes => {
          const result = await right.receive(bytes);
          if (loseReceipt) {
            loseReceipt = false;
            throw new Error("耐久收件回执丢失");
          }
          return result;
        },
      },
      provider,
      1,
      60000
    );
  syncs.push(sender, receiver);
  await sender.start();
  left.write(db => db.exec("INSERT INTO notes(title,body)VALUES('只创建一次','原输入')"));
  await expect(sender.flush()).rejects.toThrow("上传确认丢失");
  await sender.flush();
  await expect(receiver.start()).rejects.toThrow("回执丢失");
  await receiver.flush();
  await sender.flush();
  expect(right.driver.db.prepare("SELECT title,body FROM notes").all()).toEqual([
    { title: "只创建一次", body: "原输入" },
  ]);
  expect(visible(left)).toEqual(visible(right));
  expect(right.outcomes().every(outcome => outcome.status === "applied")).toBe(true);
});

it("没有新修改时慢速同步不会被周期轮询饿死，就绪能够返回且正常写入仍自动传输", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tau-poll-starvation-"));
  directories.push(directory);
  const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
  relays.push(relay);
  const provider = new LoopbackReplicaProvider(relay.url, relay.token),
    left = await peer();
  stores.push(left);
  // 长会话曾让一次原生同步超过轮询间隔，轮询不断标脏导致 resume 永不返回。
  const slower = {
    get: provider.get.bind(provider),
    putImmutable: provider.putImmutable.bind(provider),
    changes: provider.changes.bind(provider),
    list: async (prefix: string, after?: string) => {
      await vi.advanceTimersByTimeAsync(20);
      return provider.list(prefix, after);
    },
  };
  const sync = new AutomaticReplicaSync(left, slower, 1, 10);
  syncs.push(sync);
  // 只控制轮询与期限，真实传输和SQLite提交效果仍由原生事件循环推进。
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const bounded = new Promise<never>((_, reject) => {
      deadline = setTimeout(() => reject(new Error("周期轮询阻塞就绪")), 500);
    });
    await Promise.race([sync.start(), bounded]);
    if (deadline) clearTimeout(deadline);
    left.write(db => db.exec("INSERT INTO folders(title)VALUES('仍能自动传输')"));
    await sync.flush();
    expect(sync.status.phase).toBe("idle");
    const late = await peer(left.checkpoint());
    stores.push(late);
    const receiver = new AutomaticReplicaSync(late, provider, 1, 60000);
    syncs.push(receiver);
    await receiver.start();
    expect(visible(late)).toEqual(visible(left));
    await receiver.stop();
  } finally {
    if (deadline) clearTimeout(deadline);
    await sync.stop();
    vi.useRealTimers();
  }
});

it("前缀分页只返回自己的 Unicode 对象，不串到相邻路径或最大码点的其他前缀", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tau-prefix-"));
  directories.push(directory);
  const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
  relays.push(relay);
  const provider = new LoopbackReplicaProvider(relay.url, relay.token),
    data = new Uint8Array([0]);
  const names = [
    "路径/a",
    "路径/😺",
    "路径/\u{10ffff}尾部",
    "路径0/a",
    "路径X/a",
    "\u{10ffff}后缀",
    "\u{10ffff}\u{10ffff}尾部",
  ];
  for (const name of names) await provider.putImmutable(name, data);
  for (const prefix of ["路径/", "\u{10ffff}"]) {
    const found: string[] = [];
    let after: string | undefined;
    do {
      const page = await provider.list(prefix, after);
      found.push(...page.names);
      after = page.next;
    } while (after);
    expect(new Set(found)).toEqual(new Set(names.filter(name => name.startsWith(prefix))));
  }
});

it("提供方游标在两个页面间循环时明确失败，已有离线输入仍保留", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tau-cursor-cycle-"));
  directories.push(directory);
  const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
  relays.push(relay);
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  const source = await peer();
  stores.push(source);
  source.write(db => db.exec("INSERT INTO folders(title)VALUES('离线输入')"));
  const before = source.frames().map(frame => Buffer.from(frame));
  const sync = new AutomaticReplicaSync(
    source,
    {
      get: provider.get.bind(provider),
      putImmutable: provider.putImmutable.bind(provider),
      list: async (prefix, after) => ({
        names: [prefix + "item"],
        next: after === "a" ? "b" : "a",
      }),
    },
    1,
    60000
  );
  syncs.push(sync);
  await expect(sync.start()).rejects.toThrow("分页没有前进");
  expect(source.frames().map(frame => Buffer.from(frame))).toEqual(before);
  expect(source.driver.db.prepare("SELECT title FROM folders").pluck().get()).toBe("离线输入");
});

it("服务端只发送响应头和半个正文时仍受请求期限约束，超大响应不会进入接纳", async () => {
  const started = Promise.withResolvers<void>();
  const server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "application/octet-stream" });
    if (request.url?.endsWith("large")) {
      response.end(Buffer.alloc(32));
      return;
    }
    response.write(Buffer.from([1]));
    started.resolve();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("测试服务未就绪");
  const provider = new LoopbackReplicaProvider(`http://127.0.0.1:${address.port}`, "test-only", {
    timeoutMilliseconds: 25,
    maxObjectBytes: 8,
  });
  vi.useFakeTimers();
  try {
    const timedOut = expect(provider.get("partial")).rejects.toThrow("超时");
    await started.promise;
    await vi.advanceTimersByTimeAsync(25);
    await timedOut;
    await expect(provider.get("large")).rejects.toThrow("预算");
  } finally {
    vi.useRealTimers();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it("可选删除幂等保留未指定对象，裁剪最高变更后游标不回退且同名重建仍可补拉", async () => {
  const relay = await startLocalReplicaRelay({ database: ":memory:" });
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  try {
    const first = "deletion/keep.bin",
      last = "deletion/obsolete.bin";
    await provider.putImmutable(first, new Uint8Array([0, 1]));
    await provider.putImmutable(last, new Uint8Array([255, 128]));
    const initial = await provider.changes("deletion/");
    expect(initial.names).toEqual([first, last]);
    expect(await provider.deleteObjects([last])).toEqual({ deleted: [last] });
    expect(await provider.deleteObjects([last])).toEqual({ deleted: [last] });
    expect(await provider.get(last)).toBeUndefined();
    expect(await provider.get(first)).toEqual(new Uint8Array([0, 1]));
    expect(await provider.changes("deletion/", initial.cursor)).toMatchObject({
      names: [],
      hasMore: false,
    });
    await provider.putImmutable(last, new Uint8Array([255, 128]));
    const recreated = await provider.changes("deletion/", initial.cursor);
    expect(recreated.names).toEqual([last]);
    expect(recreated.cursor).not.toBe(initial.cursor);
    expect(await provider.get(last)).toEqual(new Uint8Array([255, 128]));
  } finally {
    await relay.close();
  }
});

it("回收参与状态保留旧队列和新编辑，冷重开继续零发布，释放回滚不放行原件", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tau-resource-fence-"));
  directories.push(directory);
  const file = join(directory, "source.db"),
    remote = memoryObjects();
  const options = { storeOptions: { protocolEpoch: 1, compatibleReadEpochs: [] } };
  let source = await peer(undefined, file, "fenced-source", options);
  source.write(db => db.exec("INSERT INTO notes(title,body)VALUES('first','retained first')"));
  const first = source.frames().map(bytes => Buffer.from(bytes));
  // 模拟尚未添加本机GC元数据的已启用库，不删除原事件和未确认队列。
  source.driver.db.exec("DROP TABLE replica_resource_gc_fences");
  source.close();
  source = await peer(undefined, file, "fenced-source", options);
  stores.push(source);
  expect(source.resourceCollectionHeld()).toBe(false);
  expect(source.frames().map(bytes => Buffer.from(bytes))).toEqual(first);
  const fence = Buffer.alloc(32, 7);
  source.driver.db.prepare("INSERT INTO replica_resource_gc_fences VALUES(?,x'FF')").run(fence);
  const queued = source.driver.db
    .prepare("SELECT event_id FROM replica_outbox ORDER BY event_id")
    .all();
  let controlsWhileHeld = 0;
  const control = async (
    context: import("@tau/database-replication/transport").ReplicaMaintenanceContext
  ) => {
    context.check();
    if (source.resourceCollectionHeld()) controlsWhileHeld++;
  };
  let sync = new AutomaticReplicaSync(
    source,
    remote.provider,
    1,
    60000,
    undefined,
    undefined,
    undefined,
    undefined,
    control
  );
  syncs.push(sync);
  await sync.start();
  expect(sync.status.phase).toBe("waiting");
  expect(controlsWhileHeld).toBeGreaterThan(0);
  expect(remote.writes).toEqual([]);
  source.write(db => db.exec("INSERT INTO notes(title,body)VALUES('second','new input kept')"));
  await sync.flush();
  expect(remote.writes).toEqual([]);
  expect(source.driver.db.prepare("SELECT body FROM notes ORDER BY id").pluck().all()).toEqual([
    "retained first",
    "new input kept",
  ]);
  const packets = source.frames().map(bytes => Buffer.from(bytes));
  expect(packets.slice(0, first.length)).toEqual(first);
  expect(
    source.driver.db
      .prepare("SELECT event_id FROM replica_outbox WHERE event_id=?")
      .get((queued[0] as { event_id: string }).event_id)
  ).toEqual(queued[0]);
  const oldControl = await sync.maintain(async context => context);
  await sync.stop();
  expect(() => oldControl.check()).toThrow("资料库维护已停止");
  await sync.start();
  expect(() => oldControl.check()).toThrow("资料库维护已更换");
  await sync.stop();
  source.close();
  source = await peer(undefined, file, "fenced-source", options);
  stores.push(source);
  expect(source.resourceCollectionHeld()).toBe(true);
  expect(source.frames().map(bytes => Buffer.from(bytes))).toEqual(packets);
  sync = new AutomaticReplicaSync(
    source,
    remote.provider,
    1,
    60000,
    undefined,
    undefined,
    undefined,
    undefined,
    control
  );
  syncs.push(sync);
  await sync.start();
  expect(remote.writes).toEqual([]);
  const output = resolve("../../output/replica-business/resource-fence", randomUUID());
  mkdirSync(output, { recursive: true });
  writeFileSync(join(output, "held.sqlite"), source.driver.db.serialize());
  source.driver.db.exec(
    "CREATE TEMP TABLE gc_parent(id INTEGER PRIMARY KEY);CREATE TEMP TABLE gc_child(id INTEGER REFERENCES gc_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER gc_release_failed AFTER DELETE ON replica_resource_gc_fences BEGIN INSERT INTO gc_child VALUES(404);END"
  );
  expect(() =>
    source.driver.db.transaction(() =>
      source.driver.db
        .prepare("DELETE FROM replica_resource_gc_fences WHERE plan_hash=?")
        .run(fence)
    )()
  ).toThrow("FOREIGN KEY");
  expect(source.resourceCollectionHeld()).toBe(true);
  await sync.flush();
  expect(remote.writes).toEqual([]);
  source.driver.db.exec("DROP TRIGGER gc_release_failed");
  // 后续控制器完成终态与新物理路径确认后才调用此本机解除边界。
  source.driver.db.prepare("DELETE FROM replica_resource_gc_fences WHERE plan_hash=?").run(fence);
  await sync.flush();
  expect(remote.writes.some(name => name.includes("/events/"))).toBe(true);
  const target = await peer(
    await readReplicaCheckpoint(remote.provider, sync.dataRoot, source.profile),
    ":memory:",
    "fenced-target",
    options
  );
  stores.push(target);
  const receiving = new AutomaticReplicaSync(target, remote.provider, 1, 60000);
  syncs.push(receiving);
  await receiving.start();
  expect(visible(target)).toEqual(visible(source));
  expect(source.frames().map(bytes => Buffer.from(bytes))).toEqual(packets);
  writeFileSync(join(output, "source.sqlite"), source.driver.db.serialize());
  writeFileSync(join(output, "target.sqlite"), target.driver.db.serialize());
  console.info("[resource-fence]", output);
});
