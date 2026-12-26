// @vitest-environment node
import type { ReplicaSyncProgress } from "@tau/database-replication/progress";
import { ReplicaResourceObjects } from "@tau/database-replication/resource-objects";
import {
  type ReplicaUploadPolicy,
  resourcePrefetchPage,
  replicaResourcePrefetchSql,
  ReplicaResourceDownloads,
  ReplicaResourceUploads,
  REPLICA_RESOURCE_PAGE_LIMIT,
} from "@tau/database-replication/resource-sync-page";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import {
  defaultReplicaSyncConfiguration,
  readReplicaSyncConfiguration,
} from "@tau/database-replication/schedule";
import { ReplicaStore } from "@tau/database-replication/store";
import {
  AutomaticReplicaSync,
  libraryObjectRoot,
  type ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { resourceReferenceId, type ReplicaCheckpoint } from "@tau/db-schema/replication";
import schema from "@tau/db-schema/schema/main.sql?raw";
import { CHUNK_BYTES } from "@tau/db-schema/sync-protocol";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { MobileReplicaResources } from "../../../../mobile/src/services/replica-resources";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { ReplicaResourceFiles } from "../../main/modules/database-replication/resource-files";
import {
  nativeResourceDirectory,
  nativeResourcePort,
  prepareNativeResourceExecutable,
} from "./native-resource-port";
import { exchange } from "./fixture";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");

const cleanup: (() => void | Promise<void>)[] = [];
let executable: string;
beforeAll(() => {
  const root = mkdtempSync(join(tmpdir(), "tau-download-native-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  executable =
    process.env.TAU_NATIVE_RESOURCE_EXECUTABLE ??
    prepareNativeResourceExecutable(join(root, "build.log"));
}, 120000);
afterEach(async () => {
  try {
    for (const dispose of cleanup.splice(0).reverse()) await dispose();
  } finally {
    vi.restoreAllMocks();
  }
});
async function peer(
  path: string,
  actor: string,
  checkpoint?: ReplicaCheckpoint,
  blacklist = false,
  withLinks = false
) {
  const db = new Database(path);
  db.exec(schema);
  db.exec(
    "INSERT INTO library_identity VALUES(1,'library','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1)"
  );
  const audit = auditMainReplicationCatalog(readReplicationCatalog(db));
  const store = await ReplicaStore.open(
    new ReplicaDriver({}, db),
    { source: "library", epoch: "epoch", actor },
    Object.fromEntries(
      readReplicationCatalog(db).map(table => [
        table.name,
        table.name === "resource_blobs" ||
        (blacklist && table.name === "resource_sync_blacklist") ||
        (withLinks && table.name === "web_link")
          ? audit.policies[table.name]
          : { scope: "local" },
      ])
    ),
    checkpoint,
    undefined,
    desktopReplicaCodecs,
    { protocolEpoch: 1 }
  );
  cleanup.push(() => {
    if (db.open) store.close();
  });
  return store;
}
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("验收材料或本机原件缺失");
  return value;
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return { promise, resolve };
}
async function fixture(
  backend: "desktop" | "mobile",
  count = 2,
  size = 100,
  quota = 10000,
  material?: { originals: string[]; blacklistLast: boolean },
  policy?: ReplicaUploadPolicy,
  withLinks = false
) {
  // 合成用例只验证抢占与配额契约；真实材料压测保留实际分页时钟。
  if (!material) vi.spyOn(performance, "now").mockReturnValue(0);
  const root = mkdtempSync(join(tmpdir(), `tau-download-${backend}-`));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const blacklist = Boolean(material?.blacklistLast || policy);
  const source = await peer(join(root, "source.db"), "source", undefined, blacklist, withLinks);
  const objects = new Map<string, Uint8Array>();
  const gets: string[] = [];
  const transfers: { kind: "get" | "put"; name: string }[] = [];
  let onGet: ((name: string) => void | Promise<void>) | undefined;
  const provider: ReplicaObjectProvider = {
    async get(name) {
      if (name.includes("/resources/chunks/")) {
        gets.push(name);
        transfers.push({ kind: "get", name });
        await onGet?.(name);
      }
      return objects.get(name)?.slice();
    },
    async putImmutable(name, bytes) {
      transfers.push({ kind: "put", name });
      objects.set(name, bytes.slice());
    },
    async list(prefix) {
      return { names: [...objects.keys()].filter(name => name.startsWith(prefix)).sort() };
    },
  };
  const sender = new ReplicaResourceFiles(source, join(root, "source-files"), provider);
  const references: string[] = [],
    originals: Buffer[] = [];
  for (let index = 0; index < count; index++) {
    const bytes = material
      ? readFileSync(required(material.originals[index]))
      : Buffer.alloc(size, index + 1);
    const input = join(root, `source-${index}.bin`);
    writeFileSync(input, bytes);
    references.push(await sender.importFile(input));
    originals.push(bytes);
  }
  if (material?.blacklistLast)
    source.write(db =>
      db
        .prepare(
          "INSERT INTO resource_sync_blacklist(file_name,create_time,update_time,resource_id)VALUES('excluded-original',1,1,?)"
        )
        .run(resourceReferenceId(required(references.at(-1))))
    );
  let uploaded = await sender.sync();
  for (let page = 0; uploaded.pending > 0 && page < count; page++) {
    expect(uploaded.failed).toEqual([]);
    uploaded = await sender.sync();
  }
  expect(uploaded).toMatchObject({ pending: 0, failed: [] });
  expect(objects.size).toBeGreaterThan(0);
  const targetRoot = join(root, "target");
  mkdirSync(targetRoot);
  const target = await peer(
    join(targetRoot, "main.db"),
    "target",
    source.checkpoint(),
    blacklist,
    withLinks
  );
  await exchange(source, target);
  const db = target.driver.db;
  let gate = true;
  const cache =
    backend === "desktop"
      ? join(targetRoot, "files")
      : nativeResourceDirectory(targetRoot, "library");
  const native =
    backend === "mobile"
      ? nativeResourcePort(targetRoot, join(root, "native.log"), {
          test: "replica_resource_files::tests::native_resource_ports",
          environment: {},
          marker: "TAU_NATIVE_RESOURCE_REPLY:",
          executable,
        })
      : undefined;
  if (native) cleanup.push(() => native.close());
  let inventoryReads = 0;
  const resources = native
    ? new MobileReplicaResources(
        {
          database: "library",
          configuration: {
            sourceId: "library",
            generation: "generation",
            epoch: "epoch",
            actor: "target",
            profileHash: target.profile.hash,
            tables: [
              "resource_blobs",
              "resource_local_files",
              ...(withLinks ? ["web_link"] : []),
              ...(blacklist ? ["resource_sync_blacklist"] : []),
            ],
          },
        },
        {
          profile: target.profile,
          rows: async sql => db.prepare(sql).all() as Record<string, unknown>[],
          prepareReferenceTarget: async table => target.prepareReferenceTarget(table),
        },
        provider,
        () => undefined,
        async <T>(_command: string, args: { payload: unknown }): Promise<T> => {
          const value = args.payload as {
            action: string;
            reference: string;
            chunk?: number;
            bytes?: string;
            background: boolean;
          };
          if (value.action === "cacheInventory") inventoryReads++;
          return native.request<T>({
            action:
              value.action === "readChunk"
                ? "read"
                : value.action === "installChunk"
                  ? "install"
                  : value.action,
            reference: value.reference,
            index: value.chunk,
            bytes: value.bytes,
            background: value.background,
          });
        },
        undefined,
        quota,
        () => gate,
        policy
      )
    : new ReplicaResourceFiles(target, cache, provider, undefined, quota, () => gate, policy);
  const sync = (context?: Parameters<ReplicaResourceFiles["sync"]>[2], limit = 32) =>
    resources instanceof ReplicaResourceFiles
      ? resources.sync(undefined, limit, context)
      : resources.sync(limit, context);
  const automatic = new AutomaticReplicaSync(target, provider, 1, undefined, (check, context) => {
    check();
    return sync(context);
  });
  cleanup.push(() => automatic.stop());
  gets.length = 0;
  return {
    resources,
    provider,
    inventoryReads: () => inventoryReads,
    target,
    references,
    originals,
    gets,
    transfers,
    objects,
    db,
    cache,
    sync,
    automatic,
    gate(value: boolean) {
      gate = value;
    },
    onGet(fn?: typeof onGet) {
      onGet = fn;
    },
    async importLocal(label = "local", bytes = Buffer.from(`locally created backup: ${label}`)) {
      const path = join(root, `${label}.bin`);
      writeFileSync(path, bytes);
      return new ReplicaResourceFiles(target, cache).importFile(path);
    },
  };
}

it.each(["desktop", "mobile"] as const)(
  "%s 重开只复核有变更的云端分片，目录重建后补回丢失的原件",
  async backend => {
    // 真机每次重开都为同一批已发布分片重新请求证明。
    const f = await fixture(backend);
    const bytes = [Buffer.from("first local file"), Buffer.from("second local file")];
    for (const [index, item] of bytes.entries()) await f.importLocal(String(index), item);
    const names = bytes.map(
      item => libraryObjectRoot("library", "epoch") + "resources/chunks/" + hash(item) + ".bin"
    );
    const changes: string[] = [];
    let deleted = false;
    const provider: ReplicaObjectProvider = {
      ...f.provider,
      targetIdentity: "verified-library",
      async index(_scope, receipt, prefixes) {
        const baseline = !receipt || deleted;
        const rebuild = deleted ? ("deleted" as const) : undefined;
        deleted = false;
        return {
          binding: "a".repeat(64),
          cursor: String(changes.length),
          baseline,
          rebuild,
          names: baseline
            ? [...f.objects.keys()].filter(name =>
                prefixes?.some(prefix => name.startsWith(prefix))
              )
            : changes.slice(Number(receipt.cursor)),
        };
      },
    };
    Object.assign(f.provider, provider);
    const open = () => {
      const files =
        f.resources instanceof MobileReplicaResources
          ? f.resources
          : new ReplicaResourceFiles(f.target, f.cache, provider);
      if (files instanceof MobileReplicaResources) files.resetPublication();
      const sync = new AutomaticReplicaSync(f.target, provider, 1, undefined, (check, context) =>
        files instanceof MobileReplicaResources
          ? files.sync(undefined, context)
          : files.sync(check, undefined, context)
      );
      cleanup.push(() => sync.stop());
      return sync;
    };
    const initial = open();
    await initial.syncNow();
    await initial.stop();
    for (const [index, name] of names.entries()) expect(f.objects.get(name)).toEqual(bytes[index]);
    f.transfers.length = 0;
    const cold = open();
    await cold.syncNow();
    expect(f.transfers).toEqual([]);
    changes.push(names[0]);
    await cold.syncNow();
    expect(f.transfers).toEqual([{ kind: "get", name: names[0] }]);
    f.objects.delete(names[1]);
    deleted = true;
    await cold.syncNow();
    expect(f.objects.get(names[1])).toEqual(bytes[1]);
    expect(f.transfers.filter(item => item.kind === "put")).toEqual([
      { kind: "put", name: names[1] },
    ]);
  }
);

it("同页附件仅复用本轮匹配的证明，坏片回读失败也不覆盖原件", async () => {
  const first = Buffer.from("first");
  const second = Buffer.from("second");
  const parts = [first, second].map(bytes => ({ size: bytes.length, sha256: hash(bytes) }));
  const remote = new Map<string, Uint8Array>();
  const reads: string[] = [];
  const objects = new ReplicaResourceObjects(
    { source: "library", epoch: "epoch" },
    {
      list: async () => ({ names: [] }),
      async get(name) {
        reads.push(name);
        return remote.get(name);
      },
      async putImmutable() {
        throw new Error("禁止覆盖已有原件");
      },
      async proveObjects(challenges) {
        return challenges.map(({ name, nonce }) =>
          createHash("sha256")
            .update(`tau-object-v1\n${nonce}\n${name}\n`)
            .update(required(remote.get(name)))
            .digest("hex")
        );
      },
    },
    () => false
  );
  const check = () => undefined;
  await objects.refresh(check);
  const [left, right] = parts.map(part => objects.name(part.sha256));
  remote.set(left, first);
  remote.set(right, Buffer.from("broken"));
  const batch = await objects.prepareProofs(parts, check);
  await expect(objects.publish(parts[0], first, check, undefined, batch)).resolves.toMatchObject({
    available: true,
    uploaded: false,
  });
  expect(reads).toEqual([]);
  await expect(objects.publish(parts[1], second, check, undefined, batch)).rejects.toThrow(
    "REPLICA_RESOURCES_INVALID"
  );
  expect(reads).toEqual([right]);
  remote.set(left, Buffer.from("other"));
  await expect(objects.publish(parts[0], first, check, undefined, batch)).rejects.toThrow(
    "REPLICA_RESOURCES_INVALID"
  );
});

it("远端原件晚于清单时仅前台补读，损坏与切库立即终止，原件一直缺失仍可退出", async () => {
  const bytes = Buffer.from("original");
  const part = { sha256: hash(bytes), size: bytes.length };
  let remote: Uint8Array | undefined;
  let reads = 0;
  const objects = new ReplicaResourceObjects(
    { source: "library", epoch: "epoch" },
    {
      async list() {
        return { names: [] };
      },
      async get() {
        reads++;
        return remote;
      },
      async putImmutable() {
        throw new Error("只读");
      },
    },
    () => false
  );
  const check = () => undefined;
  await objects.refresh(check);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const downloads = new ReplicaResourceDownloads();
    // 会话后台缺件时，已合并的前台请求仍要等到原件可见并通过分片核验。
    const background = downloads.download(
      part.sha256,
      async () => !!(await objects.fileReader(false, check)(part)),
      "session"
    );
    let received: Uint8Array | undefined;
    const arriving = downloads.download(
      part.sha256,
      async () => {
        received = (await objects.fileReader(true, check)(part))?.bytes;
        return !!received;
      },
      true
    );
    await expect(background).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    remote = bytes;
    await vi.runAllTimersAsync();
    await expect(arriving).resolves.toBe(true);
    expect(received).toEqual(bytes);
    remote = Uint8Array.from(bytes, value => value ^ 1);
    await expect(objects.fileReader(true, check)(part)).rejects.toThrow(
      "REPLICA_RESOURCES_INVALID"
    );
    remote = undefined;
    let closed = false;
    const stale = objects.fileReader(true, () => {
      if (closed) throw new Error("DATABASE_REPLACED");
    })(part);
    await vi.advanceTimersByTimeAsync(0);
    const before = reads;
    closed = true;
    const rejected = expect(stale).rejects.toThrow("DATABASE_REPLACED");
    await vi.runAllTimersAsync();
    await rejected;
    expect(reads).toBe(before);
    const missing = objects.fileReader(true, check)(part);
    await vi.runAllTimersAsync();
    await expect(missing).resolves.toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it.each(["desktop", "mobile"] as const)(
  "%s 超限按整件暂缓，不阻塞临界大小的附件，授权和不限只放行各自的原件",
  async backend => {
    const approved = new Set<string>();
    let threshold = 1;
    const f = await fixture(backend, 1, 100, 100 * 1024 ** 2, undefined, {
      thresholdMB: async () => threshold,
      approved: async id => approved.has(id),
      approve: async id => {
        approved.add(id);
      },
    });
    const size = Math.max(CHUNK_BYTES, 1024 ** 2) + 1;
    const large = await f.importLocal("large", Buffer.alloc(size, 4));
    const other = await f.importLocal("other", Buffer.alloc(size, 5));
    const normal = await f.importLocal("normal", Buffer.alloc(1024 ** 2, 6));
    const chunks = (reference: string) => {
      const raw = f.db
        .prepare("SELECT manifest FROM resource_blobs WHERE id=?")
        .pluck()
        .get(resourceReferenceId(reference));
      const manifest = JSON.parse(String(raw)) as { chunks: { sha256: string }[] };
      return manifest.chunks.map(
        part => `${libraryObjectRoot("library", "epoch")}resources/chunks/${part.sha256}.bin`
      );
    };
    const pending = () => f.resources.pendingLargeUploads.map(item => item.id).sort();
    expect(await f.sync()).toMatchObject({ pending: 0, failed: [] });
    expect(pending()).toEqual([resourceReferenceId(large), resourceReferenceId(other)].sort());
    for (const name of chunks(normal)) expect(f.objects.has(name)).toBe(true);
    for (const name of [...chunks(large), ...chunks(other)])
      expect(f.objects.has(name)).toBe(false);
    await expect(
      f.resources.approveLargeUploads([resourceReferenceId(normal)], () => undefined)
    ).rejects.toThrow("REPLICA_PLAN_STALE");
    await f.resources.approveLargeUploads([resourceReferenceId(large)], () => undefined);
    await f.sync();
    for (const name of chunks(large)) expect(f.objects.has(name)).toBe(true);
    for (const name of chunks(other)) expect(f.objects.has(name)).toBe(false);
    expect(pending()).toEqual([resourceReferenceId(other)]);
    const excludedId = resourceReferenceId(other);
    f.target.write(db =>
      db
        .prepare(
          "INSERT INTO resource_sync_blacklist(file_name,create_time,update_time,resource_id) VALUES(?,1,1,?)"
        )
        .run(`tau-blob-${excludedId}.bin`, excludedId)
    );
    threshold = 0;
    await f.sync();
    expect(pending()).toEqual([]);
    for (const name of chunks(other)) expect(f.objects.has(name)).toBe(false);
    f.target.write(db =>
      db.prepare("DELETE FROM resource_sync_blacklist WHERE resource_id=?").run(excludedId)
    );
    await f.sync();
    expect(pending()).toEqual([]);
    for (const name of chunks(other)) expect(f.objects.has(name)).toBe(true);
  },
  60000
);

it.each(["desktop", "mobile"] as const)(
  "%s 附件限流后停止派发新批次，下一轮让出时不重复上报已等待过的限流",
  async backend => {
    const f = await fixture(backend, 1);
    const files = ["a", "b", "c", "d", "e", "f"];
    for (const file of files) await f.importLocal(file);
    f.onGet(() => {
      throw new Error("REPLICA_HTTP_429: Retry-After=420");
    });
    const first = await f.sync();
    expect(first.failed[0]?.error).toContain("REPLICA_HTTP_429");
    expect(first.examined).toBeLessThan(files.length);
    f.onGet();
    const interrupted = await f.sync({
      configuration: defaultReplicaSyncConfiguration,
      shouldYield: () => true,
      canIdlePrefetch: () => false,
    });
    expect(interrupted.pending).toBeGreaterThan(0);
    expect(interrupted.failed).toEqual([]);
    expect(await f.sync()).toMatchObject({ pending: 0, failed: [] });
  }
);

it("同一批附件有一件中断时保留其余回执，重试只补未发布原件", async () => {
  const f = await fixture("desktop", 1);
  const files = ["one", "two", "three"].map(text => Buffer.from(text));
  for (const bytes of files) await f.importLocal(hash(bytes), bytes);
  const interrupted = hash(required(files[1]));
  f.onGet(name => {
    if (name.includes(interrupted)) throw new Error("offline");
  });
  expect(await f.sync()).toMatchObject({ pending: 1, failed: [{ error: "offline" }] });
  f.onGet();
  const before = f.transfers.length;
  expect(await f.sync()).toMatchObject({ pending: 0, failed: [] });
  expect(
    f.transfers
      .slice(before)
      .filter(item => item.kind === "put")
      .map(item => item.name)
  ).toEqual([expect.stringContaining(interrupted)]);
  for (const bytes of files)
    expect([...f.objects.values()].some(value => hash(value) === hash(bytes))).toBe(true);
});

it.runIf(Boolean(process.env.TAU_RESOURCE_POLICY_REAL_INPUTS)).each(["desktop", "mobile"] as const)(
  "%s 真实多类型原件超过三倍配额时保持按需、闲时硬止损和黑名单隔离",
  async backend => {
    const input = JSON.parse(
      readFileSync(required(process.env.TAU_RESOURCE_POLICY_REAL_INPUTS), "utf8")
    ) as { originals: string[]; reportDirectory: string };
    const sizes = input.originals.slice(0, -1).map(file => statSync(file).size);
    const total = sizes.reduce((sum, size) => sum + size, 0);
    const quota = Math.floor(total / 3);
    expect(total).toBeGreaterThan(quota * 2.5);
    const f = await fixture(backend, input.originals.length, 0, quota, {
      originals: input.originals,
      blacklistLast: true,
    });
    const excluded = resourceReferenceId(required(f.references.at(-1)));
    const blockedManifest = JSON.parse(
      f.db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck().get(excluded) as string
    ) as { chunks: { sha256: string }[] };
    for (const part of blockedManifest.chunks)
      expect([...f.objects.keys()].some(name => name.includes(part.sha256))).toBe(false);
    await f.automatic.syncNow();
    expect(f.automatic.status).toMatchObject({
      phase: "idle",
      resources: { pending: 0, failed: [] },
    });
    expect(f.gets).toEqual([]);
    f.resources.configure("idle-prefetch");
    for (let page = 0; page < input.originals.length; page++) {
      expect(await f.sync()).toMatchObject({ pending: 0, failed: [] });
      expect(new Set(f.gets).size).toBe(f.gets.length);
    }
    const prefetched = [...f.gets];
    for (let round = 0; round < 6; round++)
      expect(await f.sync()).toMatchObject({ pending: 0, failed: [] });
    expect(f.gets).toEqual(prefetched);
    expect(
      f.db.prepare("SELECT count(*) FROM replica_resource_cache WHERE evicted=1").pluck().get()
    ).toBe(0n);
    f.resources.configure("on-demand");
    for (const [index, reference] of f.references.slice(0, -1).entries()) {
      f.gets.length = 0;
      const paths = await Promise.all(
        Array.from({ length: 4 }, () => f.resources.resolve(reference))
      );
      for (const path of paths)
        expect(hash(readFileSync(required(path)))).toBe(hash(required(f.originals[index])));
      expect(new Set(f.gets).size).toBe(f.gets.length);
    }
    for (const part of blockedManifest.chunks)
      expect(f.transfers.some(request => request.name.includes(part.sha256))).toBe(false);
    mkdirSync(input.reportDirectory, { recursive: true });
    writeFileSync(
      join(input.reportDirectory, `${backend}.json`),
      JSON.stringify(
        {
          passed: true,
          originalTypes: input.originals.slice(0, -1).map(extname),
          originalBytes: total,
          quotaBytes: quota,
          quotaRatio: total / quota,
          backgroundRemoteGets: 0,
          prefetchGets: prefetched.length,
          repeatedPrefetchNewGets: 0,
          concurrentResolvesPerFile: 4,
          blacklistedOriginalTransferred: false,
          byteDifferences: 0,
        },
        null,
        2
      )
    );
  },
  60000
);

it.each(["desktop", "mobile"] as const)(
  "%s 默认只上传且收敛到idle，按需完整读取与并发请求不重复下载",
  async backend => {
    const f = await fixture(backend, 2, CHUNK_BYTES + 3, 32 * CHUNK_BYTES);
    const local = await f.importLocal();
    await f.automatic.syncNow();
    expect(f.automatic.status).toMatchObject({
      phase: "idle",
      resources: { pending: 0, failed: [] },
    });
    const localManifest = JSON.parse(
      f.db
        .prepare("SELECT manifest FROM resource_blobs WHERE id=?")
        .pluck()
        .get(resourceReferenceId(local)) as string
    );
    expect(
      f.objects.get(
        `${libraryObjectRoot("library", "epoch")}resources/chunks/${localManifest.chunks[0].sha256}.bin`
      )
    ).toEqual(Buffer.from("locally created backup: local"));
    const remoteChunkNames = f.references.map(reference => {
      const manifest = JSON.parse(
        f.db
          .prepare("SELECT manifest FROM resource_blobs WHERE id=?")
          .pluck()
          .get(resourceReferenceId(reference)) as string
      );
      return manifest.chunks.map(
        (part: { sha256: string }) =>
          `${libraryObjectRoot("library", "epoch")}resources/chunks/${part.sha256}.bin`
      ) as string[];
    });
    for (const names of remoteChunkNames)
      for (const name of names) expect(f.gets).not.toContain(name);
    expect(
      f.db
        .prepare("SELECT file_path FROM resource_local_files WHERE blob_id=?")
        .get(resourceReferenceId(local))
    ).toBeDefined();
    f.gets.length = 0;
    const path = await f.resources.resolve(required(f.references[0]));
    expect(hash(readFileSync(required(path)))).toBe(hash(required(f.originals[0])));
    expect(f.gets).toEqual(remoteChunkNames[0]);
    f.gets.length = 0;
    const paths = await Promise.all([
      f.resources.resolve(required(f.references[1])),
      f.resources.resolve(required(f.references[1])),
    ]);
    expect(paths[0]).toBe(paths[1]);
    expect(hash(readFileSync(required(paths[0])))).toBe(hash(required(f.originals[1])));
    expect(f.gets).toEqual(remoteChunkNames[1]);
  },
  60000
);

// 旧清单仍属可恢复材料，切成长期外链后不应再自动拉取原件。
it.each(["desktop", "mobile"] as const)(
  "%s 闲时预取跳过已换成外链的附件，保留共享原件和历史按需读取",
  async backend => {
    const f = await fixture(backend, 2, 100, 10000, undefined, undefined, true);
    const original = required(f.references[0]),
      shared = required(f.references[1]);
    f.target.write(db => {
      const insert = db.prepare(
        "INSERT INTO web_link(create_time,update_time,title,url,source_type) VALUES(1,1,?,?,'local')"
      );
      insert.run("old", original);
      insert.run("shared", shared);
      insert.run("kept", shared);
    });
    f.target.write(db =>
      db
        .prepare(
          "UPDATE web_link SET url='https://cdn.example.org/file', source_type='remote' WHERE title <> 'kept'"
        )
        .run()
    );
    f.resources.configure("idle-prefetch");
    expect(await f.sync()).toMatchObject({ pending: 0, failed: [] });
    const local = f.db.prepare("SELECT blob_id FROM resource_local_files").pluck().all();
    expect(local).toEqual([resourceReferenceId(shared)]);
    const path = await f.resources.resolve(original);
    expect(readFileSync(required(path))).toEqual(f.originals[0]);
  },
  60000
);

// 大量回收标记曾与访问时间一起撑爆移动端查询预算，不能通过去掉回收条件来缩短查询。
it("预取在端口预算内保留回收过滤，并为新收件让行", async () => {
  const db = new Database(":memory:");
  try {
    db.exec(schema);
    const keys = Array.from({ length: 2048 }, (_, i) => hash(Buffer.from(String(i))));
    const times = Object.fromEntries(keys.map((key, i) => [key, i + 1]));
    const blocked = keys.at(-1)!;
    const eligible = keys.at(-2)!;
    const insert = db.prepare("INSERT INTO resource_blobs VALUES(?,?)");
    for (const key of [blocked, eligible])
      insert.run(key, JSON.stringify({ rootHash: key, chunks: [{ sha256: key }] }));
    const where = replicaResourcePrefetchSql(keys.slice(-1).concat(keys.slice(0, 767)), "0");
    const query = async (sql: string) => {
      if (Buffer.byteLength(sql) > 64 * 1024) throw new Error("REPLICA_QUERY_INVALID");
      return db.prepare(sql).all() as Record<string, unknown>[];
    };
    expect((await resourcePrefetchPage(1, "1", where, times, query)).map(r => r.id)).toEqual([
      eligible,
    ]);
    let interrupted = false;
    expect(
      await resourcePrefetchPage(
        1,
        "1",
        where,
        times,
        async sql => {
          const rows = await query(sql);
          interrupted = true;
          return rows;
        },
        () => !interrupted
      )
    ).toEqual([]);
    expect(interrupted).toBe(true);
  } finally {
    db.close();
  }
});

// 最近访问改存本机缓存后，预取仍按旧列排序会在空间不足时漏掉用户刚打开的附件。
it.each(["desktop", "mobile"] as const)(
  "%s 手动访问不改主库，缺失后优先预取最近访问项",
  async backend => {
    const f = await fixture(backend, 3, 100, 300);
    const reference = required(f.references[0]);
    const id = resourceReferenceId(reference);
    const file = required(await f.resources.resolve(reference));
    const stamp = () => [
      f.db.pragma("data_version", { simple: true }),
      f.db.prepare("SELECT total_changes()").pluck().get(),
    ];
    const before = stamp();
    await f.resources.resolve(reference);
    expect(stamp()).toEqual(before);
    rmSync(file);
    const manifest = JSON.parse(
      f.db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck().get(id) as string
    );
    rmSync(join(f.cache, "chunks", manifest.chunks[0].sha256 + ".part"), { force: true });
    f.db.prepare("DELETE FROM resource_local_files WHERE blob_id=?").run(id);
    f.gets.length = 0;
    f.resources.configure("idle-prefetch");
    expect(await f.sync()).toMatchObject({ pending: 0, failed: [] });
    expect(f.gets[0]).toContain(manifest.chunks[0].sha256);
    expect(readFileSync(file)).toEqual(f.originals[0]);
  }
);

it.each(["desktop", "mobile"] as const)(
  "%s 闲时按最近访问优先，达到85%物理配额后多轮不继续下载或淘汰",
  async backend => {
    // 每个文件100字节，但分片和拼装各占一份；1000字节配额的安全水位只容纳四份。
    const f = await fixture(backend, 32, 100, 1000);
    const priority = resourceReferenceId(required(f.references[0]));
    f.db.prepare("INSERT INTO replica_resource_cache VALUES(?,9000,0)").run(priority);
    f.resources.configure("idle-prefetch");
    expect(await f.sync()).toMatchObject({ pending: 0, failed: [] });
    const manifest = JSON.parse(
      f.db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck().get(priority) as string
    );
    expect(f.gets[0]).toContain(manifest.chunks[0].sha256);
    const enteredRows = f.db.prepare("SELECT id,rowid AS entered FROM resource_blobs").all() as {
      id: string;
      entered: bigint;
    }[];
    const newestId = enteredRows.reduce((latest, row) =>
      row.entered > latest.entered ? row : latest
    ).id;
    const newest = JSON.parse(
      f.db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck().get(newestId) as string
    );
    expect(f.gets[1]).toContain(newest.chunks[0].sha256);
    expect(f.db.prepare("SELECT count(*) FROM resource_local_files").pluck().get()).toBe(4n);
    const downloads = [...f.gets];
    for (let round = 0; round < 5; round++)
      expect(await f.sync()).toMatchObject({ pending: 0, failed: [] });
    expect(f.gets).toEqual(downloads);
    expect(
      f.db.prepare("SELECT count(*) FROM replica_resource_cache WHERE evicted=1").pluck().get()
    ).toBe(0n);
    expect(f.gets.reduce((bytes, name) => bytes + required(f.objects.get(name)).length, 0)).toBe(
      400
    );
    const physicalBytes = ["blobs", "chunks"]
      .flatMap(folder =>
        readdirSync(join(f.cache, folder)).map(name => statSync(join(f.cache, folder, name)).size)
      )
      .reduce((sum, size) => sum + size, 0);
    expect(physicalBytes).toBe(800);
  },
  60000
);

it.each(["desktop", "mobile"] as const)(
  "%s 配额淘汰冷资源后后台不重下，按需恢复并保护当前读取",
  async backend => {
    const f = await fixture(backend, 3, 100, 1000);
    f.resources.configure("idle-prefetch");
    await f.sync();
    const hot = required(f.references[0]),
      cold = required(f.references[1]);
    await f.resources.resolve(hot);
    // 导入唯一原件使实际占用超额；上传完成后才允许淘汰远端已确认的冷副本。
    for (let index = 0; index < 5; index++) {
      const path = join(f.cache, `pressure-${index}`);
      writeFileSync(path, Buffer.alloc(300, index + 20));
      const files = new ReplicaResourceFiles(f.target, f.cache);
      await files.importFile(path);
    }
    await f.resources.resolve(hot);
    await f.sync();
    expect(
      f.db
        .prepare("SELECT evicted FROM replica_resource_cache WHERE blob_id=?")
        .pluck()
        .get(resourceReferenceId(cold))
    ).toBe(1n);
    f.gets.length = 0;
    await f.sync();
    expect(f.gets).toEqual([]);
    const restored = await f.resources.resolve(cold);
    expect(readFileSync(required(restored))).toEqual(f.originals[1]);
    expect(
      f.db
        .prepare("SELECT evicted FROM replica_resource_cache WHERE blob_id=?")
        .pluck()
        .get(resourceReferenceId(cold))
    ).toBe(0n);
    expect(readFileSync(required(await f.resources.resolve(hot)))).toEqual(f.originals[0]);
  },
  60000
);

it.each(["desktop", "mobile"] as const)(
  "%s 宿主门控阻止预取但本机上传照常，动态配置切换不重建同步器",
  async backend => {
    const f = await fixture(backend, 4);
    f.gate(false);
    f.resources.configure("idle-prefetch");
    const local = await f.importLocal();
    expect(await f.sync()).toMatchObject({ pending: 0, failed: [] });
    expect(f.db.prepare("SELECT count(*) FROM resource_local_files").pluck().get()).toBe(1n);
    f.gate(true);
    f.gets.length = 0;
    await f.automatic.syncNow();
    expect(f.gets).toEqual([]);
    await f.automatic.start({ foreground: false });
    f.automatic.configure({
      ...defaultReplicaSyncConfiguration,
      resourceDownloadMode: "idle-prefetch",
    });
    await vi.waitFor(() =>
      expect(f.db.prepare("SELECT count(*) FROM resource_local_files").pluck().get()).toBe(5n)
    );
    expect(await f.resources.resolve(local)).toBeDefined();
    f.automatic.configure(defaultReplicaSyncConfiguration);
    const gets = [...f.gets];
    await f.automatic.syncNow();
    expect(f.gets).toEqual(gets);
  },
  60000
);

it.each(["desktop", "mobile"] as const)(
  "%s 前台读取与宿主门控在下一分块边界抢占预取",
  async backend => {
    const f = await fixture(backend, 3, CHUNK_BYTES + 3, 32 * CHUNK_BYTES);
    f.resources.configure("idle-prefetch");
    const entered = deferred(),
      release = deferred();
    let first = true;
    f.onGet(async () => {
      if (first) {
        first = false;
        entered.resolve();
        await release.promise;
      }
    });
    const background = f.sync();
    await Promise.race([
      entered.promise,
      background.then(() => {
        throw new Error("预取在首片前已结束");
      }),
    ]);
    const requested = f.resources.resolve(required(f.references[0]));
    release.resolve();
    expect(await background).toMatchObject({ pending: 0, failed: [] });
    expect(hash(readFileSync(required(await requested)))).toBe(hash(required(f.originals[0])));
    expect(f.db.prepare("SELECT count(*) FROM resource_local_files").pluck().get()).toBe(1n);
    f.onGet();
    f.gets.length = 0;
    const enteredWrite = deferred(),
      releaseWrite = deferred();
    first = true;
    f.onGet(async () => {
      if (first) {
        first = false;
        enteredWrite.resolve();
        await releaseWrite.promise;
      }
    });
    const round = f.sync({
      configuration: { ...defaultReplicaSyncConfiguration, resourceDownloadMode: "idle-prefetch" },
      canIdlePrefetch: () => first,
    });
    await Promise.race([
      enteredWrite.promise,
      round.then(() => {
        throw new Error("预取在写入前已结束");
      }),
    ]);
    releaseWrite.resolve();
    expect(await round).toMatchObject({ pending: 0, failed: [] });
    expect(f.gets).toHaveLength(1);
  },
  60000
);

it("配置缺字段、未知字段与非法下载模式均拒绝，本机存储可直接往返完整四字段", () => {
  const missing = { autoSyncEnabled: true, pollIntervalMs: 300_000, syncOnForeground: true };
  for (const value of [
    missing,
    { ...defaultReplicaSyncConfiguration, resourceDownloadMode: "eager" },
    { ...defaultReplicaSyncConfiguration, extra: true },
  ])
    expect(() => readReplicaSyncConfiguration(value)).toThrow("REPLICA_SCHEDULE_INVALID");
  const config = {
    ...defaultReplicaSyncConfiguration,
    resourceDownloadMode: "idle-prefetch" as const,
  };
  expect(readReplicaSyncConfiguration(JSON.parse(JSON.stringify(config)))).toEqual(config);
});

it("重开积压跨页时首批包含新旧原件，抢占后每件仍要核验一次", async () => {
  const db = new Database(":memory:");
  cleanup.push(() => {
    db.close();
  });
  db.exec(schema);
  const blobs = Array.from({ length: REPLICA_RESOURCE_PAGE_LIMIT * 2 + 1 }, (_, i) =>
    i.toString(16).padStart(64, "0")
  );
  const insert = db.prepare("INSERT INTO resource_blobs VALUES(?,?)");
  for (const id of blobs) insert.run(id, JSON.stringify({ rootHash: id, size: 1, chunks: [] }));
  const uploads = new ReplicaResourceUploads();
  const drain = {};
  const page = (continuation: boolean) =>
    uploads.page(
      REPLICA_RESOURCE_PAGE_LIMIT,
      {
        drain,
        continuation,
        configuration: defaultReplicaSyncConfiguration,
        canIdlePrefetch: () => false,
      },
      async () => ({ usedBytes: blobs.length, blobs, chunks: [] }),
      "1",
      async sql => db.prepare(sql).all() as Record<string, unknown>[]
    );
  const first = await page(false);
  expect(first.ids).toEqual(expect.arrayContaining([blobs[0], blobs.at(-1)]));
  await first.upload(first.ids[0], async () => false);
  const verified: string[] = [];
  while (verified.length < blobs.length) {
    const next = await page(true);
    expect(next.ids.length).toBeGreaterThan(0);
    for (const id of next.ids)
      await next.upload(id, async progress => {
        progress.confirmed(1);
        verified.push(id);
        return true;
      });
  }
  expect(verified.sort()).toEqual(blobs);
});

it("上传被抢占后只保留一份空间估算，失效候选退出进度，续页不重读库存", async () => {
  const db = new Database(":memory:");
  cleanup.push(() => {
    db.close();
  });
  db.exec(schema);
  const first = "a".repeat(64),
    second = "b".repeat(64);
  for (const id of [first, second]) {
    db.prepare("INSERT INTO resource_blobs VALUES(?,?)").run(
      id,
      JSON.stringify({ rootHash: id, size: 3, chunks: [] })
    );
  }
  const uploads = new ReplicaResourceUploads();
  const progress: ReplicaSyncProgress[] = [];
  const drain = {};
  const page = (continuation: boolean) =>
    uploads.page(
      2,
      {
        configuration: defaultReplicaSyncConfiguration,
        canIdlePrefetch: () => false,
        drain,
        continuation,
        onProgress: update => progress.push(update),
      },
      async () => {
        if (continuation) throw new Error("同轮重复读取库存");
        return { usedBytes: 6, blobs: [first, second], chunks: [] };
      },
      "1",
      async sql => db.prepare(sql).all() as Record<string, unknown>[]
    );
  const initial = await page(false);
  expect(initial.ids).toEqual([first, second]);
  await initial.upload(first, async () => false);
  const reserved = initial.queue.usedBytes;
  expect(reserved).toBeGreaterThan(6);
  const resumed = await page(true);
  await resumed.upload(first, async () => false);
  expect(resumed.queue.usedBytes).toBe(reserved);
  resumed.reconcile([{ id: second }]);
  await resumed.upload(second, async transfer => {
    transfer.confirmed(3, true);
    return true;
  });
  expect(progress.at(-1)).toMatchObject({
    completed: 1,
    total: 1,
    bytesCompleted: 3,
    bytesTotal: 3,
  });
  expect((await page(true)).ids).toEqual([]);
});

it.each(["desktop", "mobile"] as const)(
  "%s 新增量到达时在附件分片之间让出，恢复后不重传已确认的分片",
  async backend => {
    const f = await fixture(backend, 1, 100, CHUNK_BYTES * 8);
    const tail = Buffer.from("remaining");
    await f.importLocal("interruptible", Buffer.concat([Buffer.alloc(CHUNK_BYTES, 42), tail]));
    const uploads: number[] = [];
    let urgent = false;
    const sync = () =>
      f.sync({
        configuration: defaultReplicaSyncConfiguration,
        canIdlePrefetch: () => false,
        shouldYield: () => urgent,
        onTransfer(direction, bytes) {
          if (direction === "upload") {
            uploads.push(bytes);
            urgent = true;
          }
        },
      });
    expect(await sync()).toMatchObject({ pending: 1, failed: [] });
    expect(uploads).toEqual([CHUNK_BYTES]);
    urgent = false;
    expect(await sync()).toMatchObject({ pending: 0, failed: [] });
    expect(uploads).toEqual([CHUNK_BYTES, tail.length]);
  },
  60000
);

it.each(["desktop", "mobile"] as const)(
  "%s 附件进度跨页累计，重试已确认的分片不重复计数，排空后新任务单独计算",
  async backend => {
    // 每轮只能传完一个附件时，页内计数曾反复显示 0 / 32。
    const f = await fixture(backend, 1, 100, CHUNK_BYTES * 8);
    const small = Buffer.from("first"),
      tail = Buffer.from("last chunk");
    const large = Buffer.concat([Buffer.alloc(CHUNK_BYTES, 18), tail]);
    await f.importLocal("small", small);
    await f.importLocal("large", large);
    const events: ReplicaSyncProgress[] = [];
    const page = () =>
      f.sync(
        {
          configuration: defaultReplicaSyncConfiguration,
          canIdlePrefetch: () => false,
          onProgress: value => events.push(value),
        },
        1
      );
    const bytesTotal = small.length + large.length;
    await page();
    expect(events.at(-1)).toMatchObject({
      completed: 1,
      total: 2,
      bytesCompleted: small.length,
      bytesTotal,
    });
    events.length = 0;
    f.onGet(name => {
      if (name.includes(hash(tail))) throw new Error("interrupted");
    });
    expect((await page()).pending).toBe(1);
    expect(events[0]).toMatchObject({
      completed: 1,
      total: 2,
      bytesCompleted: small.length,
      bytesTotal,
    });
    const partial = {
      completed: 1,
      total: 2,
      bytesCompleted: small.length + CHUNK_BYTES,
      bytesTotal,
    };
    expect(events.at(-1)).toMatchObject(partial);
    events.length = 0;
    f.onGet();
    expect((await page()).pending).toBe(0);
    expect(events[0]).toMatchObject(partial);
    expect(events.every(event => (event.bytesCompleted ?? 0) <= bytesTotal)).toBe(true);
    expect(events.at(-1)).toMatchObject({
      completed: 2,
      total: 2,
      bytesCompleted: bytesTotal,
      bytesTotal,
    });
    events.length = 0;
    await f.importLocal("next", tail);
    await page();
    expect(events[0]).toMatchObject({
      completed: 0,
      total: 1,
      bytesCompleted: 0,
      bytesTotal: tail.length,
    });
  },
  60000
);

it.each(["desktop", "mobile"] as const)(
  "%s 部分缓存的大原件不饿死后续上传，新分块落盘后仍重新发布",
  async backend => {
    const f = await fixture(backend, 1, CHUNK_BYTES + 5, CHUNK_BYTES * 8);
    const reference = required(f.references[0]);
    const manifest = JSON.parse(
      f.db
        .prepare("SELECT manifest FROM resource_blobs WHERE id=?")
        .pluck()
        .get(resourceReferenceId(reference)) as string
    ) as { chunks: { sha256: string; size: number }[] };
    const first = required(manifest.chunks[0]),
      tail = required(manifest.chunks[1]);
    mkdirSync(join(f.cache, "chunks"), { recursive: true });
    writeFileSync(
      join(f.cache, "chunks", `${first.sha256}.part`),
      required(f.originals[0]).subarray(0, first.size)
    );
    const later = await f.importLocal("after-partial-cache");
    const tailName = `${libraryObjectRoot("library", "epoch")}resources/chunks/${tail.sha256}.bin`;
    const context = {
      configuration: defaultReplicaSyncConfiguration,
      canIdlePrefetch: () => false,
      drain: {},
    };
    expect(await f.sync(context, 1)).toMatchObject({ examined: 1, pending: 1, failed: [] });
    // 排空读到一半又落盘，须留待下一轮。重新枚举会把它混入本轮候选。
    const added = Buffer.from("next drain");
    await f.importLocal("arrived-between-pages", added);
    expect(await f.sync({ ...context, continuation: true }, 1)).toMatchObject({
      examined: 1,
      pending: 0,
      failed: [],
    });
    if (backend === "mobile") expect(f.inventoryReads()).toBe(1);
    const addedName = `${libraryObjectRoot("library", "epoch")}resources/chunks/${hash(added)}.bin`;
    expect(f.objects.has(addedName)).toBe(false);
    const laterManifest = JSON.parse(
      f.db
        .prepare("SELECT manifest FROM resource_blobs WHERE id=?")
        .pluck()
        .get(resourceReferenceId(later)) as string
    ) as { chunks: { sha256: string }[] };
    const laterName = `${libraryObjectRoot("library", "epoch")}resources/chunks/${required(laterManifest.chunks[0]).sha256}.bin`;
    expect(f.objects.get(laterName)).toEqual(
      Buffer.from("locally created backup: after-partial-cache")
    );
    expect(f.gets).not.toContain(tailName);
    f.objects.delete(tailName);
    const tailBytes = required(f.originals[0]).subarray(first.size);
    writeFileSync(join(f.cache, "chunks", `${tail.sha256}.part`), tailBytes);
    expect(await f.sync()).toMatchObject({ pending: 0, failed: [] });
    expect(f.objects.get(tailName)).toEqual(tailBytes);
    expect(f.objects.get(addedName)).toEqual(added);
  },
  60000
);

it.each(["desktop", "mobile"] as const)(
  "%s 上传分页尚有待办时不预取，闲时模式仍优先发布新原件",
  async backend => {
    const f = await fixture(backend);
    await f.importLocal("first");
    await f.importLocal("second");
    f.resources.configure("idle-prefetch");
    expect(await f.sync(undefined, 1)).toMatchObject({ examined: 1, pending: 1, failed: [] });
    expect(f.db.prepare("SELECT count(*) FROM resource_local_files").pluck().get()).toBe(2n);
    f.gate(false);
    expect(await f.sync()).toMatchObject({ pending: 0, failed: [] });
    expect(f.db.prepare("SELECT count(*) FROM resource_local_files").pluck().get()).toBe(2n);
  },
  60000
);

it.each(["desktop", "mobile"] as const)(
  "%s 正在预取时切回按需模式立即让路，后续轮次零下载",
  async backend => {
    const f = await fixture(backend, 3, CHUNK_BYTES + 3, 32 * CHUNK_BYTES);
    f.resources.configure("idle-prefetch");
    f.onGet(() => f.resources.configure("on-demand"));
    expect(await f.sync()).toMatchObject({ pending: 0, failed: [] });
    expect(f.gets).toHaveLength(1);
    const reads = [...f.gets];
    for (let round = 0; round < 3; round++) await f.sync();
    expect(f.gets).toEqual(reads);
  },
  60000
);

it.each(["desktop", "mobile"] as const)(
  "%s 自动同步在预取分块间发现新写入，先排空数据库和本机上传",
  async backend => {
    const f = await fixture(backend, 2, CHUNK_BYTES + 3, 32 * CHUNK_BYTES);
    await f.automatic.start({ foreground: false });
    f.transfers.length = 0;
    let dirty = false;
    f.onGet(async () => {
      if (dirty) return;
      dirty = true;
      await f.importLocal("during-prefetch");
    });
    f.automatic.configure({
      ...defaultReplicaSyncConfiguration,
      resourceDownloadMode: "idle-prefetch",
    });
    await vi.waitFor(() => expect(dirty).toBe(true), { timeout: 10000 });
    await vi.waitFor(
      () =>
        expect(f.automatic.status).toMatchObject({
          phase: "idle",
          pendingLocal: false,
          resources: { pending: 0, failed: [] },
        }),
      { timeout: 10000 }
    );
    const reads = f.transfers.flatMap((item, index) => (item.kind === "get" ? [index] : []));
    const firstRead = required(reads[0]);
    const frame = f.transfers.findIndex(
      (item, index) => index > firstRead && item.kind === "put" && item.name.includes("/events/")
    );
    expect(frame).toBeGreaterThan(firstRead);
    expect(frame).toBeLessThan(required(reads[1]));
    const localId = f.db
      .prepare("SELECT blob_id FROM resource_local_files WHERE blob_id NOT IN (?,?)")
      .pluck()
      .get(...f.references.map(resourceReferenceId)) as string;
    const local = JSON.parse(
      f.db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck().get(localId) as string
    );
    expect(
      f.objects.get(
        `${libraryObjectRoot("library", "epoch")}resources/chunks/${local.chunks[0].sha256}.bin`
      )
    ).toEqual(Buffer.from("locally created backup: during-prefetch"));
  },
  60000
);
