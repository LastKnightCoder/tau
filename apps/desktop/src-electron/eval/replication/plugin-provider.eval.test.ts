// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { desktopRollupReader } from "../../main/modules/database-replication/rollup-reader";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { PluginHost, createMemoryStorage } from "@tau/plugins/host";
import { RendererSyncRegistry } from "@tau/plugins/provider-host";
import type { SyncProvider, RemoteFileInfo } from "@tau/plugins/sync";
import {
  AutomaticReplicaSync,
  ReplicaProviderSessionChanged,
  bytesHash,
  libraryObjectRoot,
} from "@tau/database-replication/transport";
import { runReplicaArchive } from "@tau/database-replication/archive-coordinator";
import { replicaResourceGcNames } from "@tau/database-replication/resource-gc-control";
import { createReplicaList } from "@tau/database-replication/object-listing";
import { replicaFeedbackMessage } from "@tau/database-replication/feedback";
import { recentReplicaDiagnostics } from "@tau/database-replication/diagnostics";
import { PluginReplicaProvider } from "@tau/database-replication/plugin-provider";
import { fetchFailureReply, readFetchReply } from "../../../src/services/fetch-bridge";
import {
  syncFailureReply,
  syncReplyError,
  type SyncRendererReply,
} from "../../../shared/sync-renderer";
import { openMobileReplicaProvider } from "../../../../mobile/src/app/plugins/replica";
import { setMobileSettingSnapshot } from "../../../../mobile/src/services/mobileSettingsBridge";
import { readReplicaRegistration } from "@tau/database-replication/registration";
import { canonicalJson } from "@tau/db-schema/replication";
import { readReplicaCheckpoint } from "@tau/database-replication/checkpoint-transfer";
import { peer, visible, namespace } from "./fixture";
import type { ReplicaStore } from "@tau/database-replication/store";
import { ReplicaProviderSession } from "@tau/database-replication/provider-session";

vi.mock("electron", () => ({ app: { getVersion: () => "0.68.1" } }));
import { PluginSyncSessions } from "../../main/services/plugin-sync";

const root = libraryObjectRoot(namespace.source, namespace.epoch);
const hosts: PluginHost[] = [],
  providers: PluginReplicaProvider[] = [],
  syncs: AutomaticReplicaSync[] = [],
  stores: ReplicaStore[] = [],
  servers: Server[] = [],
  directories: string[] = [];
afterEach(async () => {
  setMobileSettingSnapshot(null);
  for (const sync of syncs.splice(0)) await sync.stop();
  for (const provider of providers.splice(0)) await provider.close();
  for (const host of hosts.splice(0)) await host.dispose();
  for (const store of stores.splice(0)) if (store.driver.db.open) store.close();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close(error => (error ? reject(error) : resolve()))
    );
  }
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

class ObjectStorage implements SyncProvider {
  readonly objects = new Map<string, Uint8Array>();
  outcome: "normal" | "missing" | "unknown" = "normal";
  listing: RemoteFileInfo[] | undefined;
  uploadFile(): Promise<boolean> {
    throw new Error("复制不能覆盖远端对象");
  }
  async createFileIfAbsent(name: string, bytes: Uint8Array): Promise<boolean> {
    if (this.outcome === "missing" || this.objects.has(name)) return false;
    this.objects.set(name, new Uint8Array(bytes));
    if (this.outcome === "unknown") throw new Error("确认丢失");
    return true;
  }
  async downloadFile(name: string): Promise<Uint8Array> {
    const bytes = this.objects.get(name);
    if (!bytes) throw new Error("对象缺失");
    return new Uint8Array(bytes);
  }
  async fileExists(name: string): Promise<boolean> {
    return this.objects.has(name);
  }
  async listFiles(prefix = ""): Promise<RemoteFileInfo[]> {
    return (
      this.listing ??
      [...this.objects]
        .filter(([name]) => name.startsWith(prefix))
        .map(([path, bytes]) => ({
          path,
          name: path.split("/").at(-1) ?? path,
          size: bytes.byteLength,
        }))
    );
  }
}

async function plugin(storage: SyncProvider, owner = 10) {
  const registry = new RendererSyncRegistry();
  const host = new PluginHost({
    workspaceId: "replica-test",
    storage: createMemoryStorage(),
    sync: registry,
  });
  hosts.push(host);
  host.registerTrusted({
    id: "test.replica-storage",
    name: "replica-storage",
    version: "1.0.0",
    apiVersion: 1,
    create: () => ({
      activate(context) {
        context.sync.register({
          id: context.pluginId,
          name: "replica-storage",
          create: () => storage,
        });
      },
    }),
  });
  await host.enable("test.replica-storage");
  const sessions = new PluginSyncSessions(
    async id => {
      if (id !== "test.replica-storage") throw new Error("插件未安装");
    },
    (_owner, request) => registry.execute(request)
  );
  const provider = await sessions.openReplica(owner, "test.replica-storage", {}, namespace);
  providers.push(provider);
  return { provider, sessions, host, registry };
}

it("本机页只在本轮挑战匹配时免下载，旧响应、同长度损坏和缺页不能被缓存掩盖", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tau-proof-"));
  directories.push(directory);
  const key = randomBytes(32),
    bytes = randomBytes(512);
  const name = root + "data/epoch-1/rollups/parts/" + bytesHash(bytes) + ".bin";
  let stale: string | undefined;
  let replay = false,
    downloads = 0;
  class ChallengeStorage extends ObjectStorage {
    async proveObject(path: string, nonce: string) {
      if (replay) return stale ?? null;
      const data = this.objects.get(path);
      if (!data) return null;
      stale = createHash("sha256")
        .update(`tau-object-v1\n${nonce}\n${path}\n`)
        .update(data)
        .digest("hex");
      return stale;
    }
    override async downloadFile(path: string) {
      downloads++;
      return super.downloadFile(path);
    }
  }
  const storage = new ChallengeStorage();
  storage.objects.set(name, bytes);
  const { provider } = await plugin(storage);
  const target = provider.targetIdentity;
  if (!target) throw new Error("缺少存储身份");
  const cache = join(directory, "pages");
  const open = () => desktopRollupReader(provider, target, cache, key, 1024);
  await open()(name);
  const read = open();
  expect(Buffer.from((await read(name)) ?? [])).toEqual(bytes);
  expect(downloads).toBe(1);
  replay = true;
  const damaged = randomBytes(bytes.length);
  storage.objects.set(name, damaged);
  await expect(read(name)).rejects.toThrow("REPLICA_ROLLUP_INVALID");
  replay = false;
  await expect(read(name)).rejects.toThrow("REPLICA_ROLLUP_INVALID");
  storage.objects.delete(name);
  await expect(read(name)).resolves.toBeUndefined();
  storage.objects.set(name, bytes);
  const before = downloads;
  await read(name);
  expect(downloads).toBe(before + 1);
  const files = () =>
    readdirSync(cache)
      .filter(f => !f.startsWith("."))
      .map(f => join(cache, f));
  const [page] = files();
  expect(readFileSync(page).includes(bytes)).toBe(false);
  writeFileSync(page, randomBytes(64));
  await read(name);
  expect(downloads).toBe(before + 2);
  const more = randomBytes(512);
  const field = root + "data/epoch-1/fields/chunks/" + bytesHash(more) + ".bin";
  storage.objects.set(field, more);
  await read(field);
  const size = files().reduce((n, path) => n + readFileSync(path).length, 0);
  expect(size).toBeGreaterThanOrEqual(more.length);
  expect(size).toBeLessThanOrEqual(1024);
  const afterScan = downloads;
  await open()(name);
  expect(downloads).toBe(afterScan);
});

it("批量挑战只放行本轮逐项匹配的页，缺项直接下载，旧服务回退单页挑战", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tau-batch-"));
  directories.push(directory);
  const downloads: string[] = [],
    singles: string[] = [];
  let mode: "partial" | "stale" | "unsupported" = "partial";
  let stale: string | null = null;
  class BatchStorage extends ObjectStorage {
    private answer(name: string, nonce: string) {
      const data = this.objects.get(name);
      return data
        ? createHash("sha256")
            .update(`tau-object-v1\n${nonce}\n${name}\n`)
            .update(data)
            .digest("hex")
        : null;
    }
    async proveObject(name: string, nonce: string) {
      singles.push(name);
      return this.answer(name, nonce);
    }
    async proveObjects(challenges: readonly { name: string; nonce: string }[]) {
      if (mode === "unsupported") return null;
      if (mode === "stale") return [stale, stale];
      stale = this.answer(challenges[0].name, challenges[0].nonce);
      return [stale, null];
    }
    override async downloadFile(name: string) {
      downloads.push(name);
      return super.downloadFile(name);
    }
  }
  const storage = new BatchStorage();
  const names = [randomBytes(128), randomBytes(128)].map(bytes => {
    const name = root + "data/epoch-1/rollups/parts/" + bytesHash(bytes) + ".bin";
    storage.objects.set(name, bytes);
    return name;
  });
  const { provider } = await plugin(storage);
  if (!provider.targetIdentity) throw new Error("缺少存储身份");
  const read = desktopRollupReader(
    provider,
    provider.targetIdentity,
    join(directory, "pages"),
    randomBytes(32)
  );
  if (!read.prepareRollup) throw new Error("缺少批量挑战");
  await Promise.all(names.map(name => read(name)));
  downloads.length = 0;
  await read.prepareRollup(names);
  await Promise.all(names.map(name => read(name)));
  expect(downloads).toEqual([names[1]]);
  expect(singles).toEqual([]);
  await read(names[0]);
  expect(singles).toEqual([names[0]]);
  mode = "unsupported";
  singles.length = 0;
  await read.prepareRollup(names);
  for (const name of names) await read(name);
  expect(singles).toEqual(names);
  mode = "stale";
  storage.objects.set(names[0], randomBytes(128));
  storage.objects.delete(names[1]);
  await read.prepareRollup(names);
  await expect(read(names[0])).rejects.toThrow("REPLICA_ROLLUP_INVALID");
  await expect(read(names[1])).resolves.toBeUndefined();
});

async function publishedProfile() {
  const storage = new ObjectStorage();
  const { provider } = await plugin(storage);
  const store = await peer();
  stores.push(store);
  const trace = store.diagnostics;
  const sync = new AutomaticReplicaSync(store, provider, 1, 60000, undefined, undefined, trace);
  syncs.push(sync);
  await sync.start();
  const path = `${root}profiles/${store.profile.hash}.bin`;
  const original = storage.objects.get(path);
  if (!original) throw new Error("未发布规则文件");
  const download = storage.downloadFile.bind(storage);
  const secret = "https://private.invalid/file?token=private-token";
  const report = () => {
    const summary = store.diagnosticSummary();
    const text = replicaFeedbackMessage(
      "feedback",
      { ...summary, recent: recentReplicaDiagnostics([...summary.recent], 64) },
      1800,
      sync.status.phase
    );
    expect(text).not.toContain("private-token");
    expect(text).not.toContain("private.invalid");
    expect(text).not.toContain(store.profile.hash);
    const lines = text
      .split("\n")
      .filter(line => line.startsWith("{"))
      .map(line => JSON.parse(line));
    const failure = lines.find(event => event.action === "unconfirmed");
    expect(lines[0]).toMatchObject({
      step: failure.step,
      errorCode: failure.errorCode,
      syncRound: failure.syncRound,
    });
    expect(lines[0].fetchStage).toBe(failure.fetchStage);
    expect(lines[0].reason).toBe(failure.reason);
    return failure;
  };
  const failDownload = async (reply: SyncRendererReply) => {
    const restored = syncReplyError(structuredClone(reply));
    expect(restored).toMatchObject({ name: reply.errorName, message: reply.error });
    for (const key of ["cause", "code", "status"]) expect(restored).not.toHaveProperty(key);
    storage.downloadFile = async name => {
      if (name === path) throw restored;
      return download(name);
    };
    await expect(sync.syncNow()).rejects.toThrow(restored.message);
    return report();
  };
  return { storage, store, sync, trace, path, original, download, secret, report, failDownload };
}

// 规则下载故障经过两次 IPC 后曾只剩 Failed to fetch，导致反馈无法区分连接和响应流错误。
it("下载失败跨两次回执后可定位原因与阶段，诊断不改变重试依据", async () => {
  const { secret, failDownload } = await publishedProfile();
  const network = (code: string) => new TypeError("fetch failed", { cause: { code, url: secret } });
  for (const [failure, stage, errorCode] of [
    [network("ENOTFOUND"), "headers", "ENOTFOUND"],
    [network("CERT_HAS_EXPIRED"), "headers", "CERT_HAS_EXPIRED"],
    [network("UND_ERR_SOCKET"), "headers", "UND_ERR_SOCKET"],
    [new TypeError("terminated", { cause: network("UND_ERR_SOCKET") }), "body", "UND_ERR_SOCKET"],
    [network(secret), "headers", "REPLICA_FETCH_UNKNOWN"],
  ] as const) {
    const reply = structuredClone(fetchFailureReply(failure, stage));
    expect(JSON.stringify(reply)).not.toContain("private-token");
    let rendererError: unknown;
    try {
      readFetchReply(reply);
    } catch (error) {
      rendererError = error;
    }
    expect(rendererError).toMatchObject({ name: failure.name, message: failure.message });
    expect(await failDownload(syncFailureReply(randomUUID(), rendererError))).toMatchObject({
      step: "schema-profile-read",
      reason: "downloadFile",
      errorCode,
      fetchStage: stage,
    });
  }
});

it("插件仅给出通用下载错误时明确未知，结构化状态优先，异常字段不进入反馈", async () => {
  const { secret, failDownload } = await publishedProfile();
  const cyclic = new TypeError("Failed to fetch");
  cyclic.cause = cyclic;
  const unreadable = Object.defineProperty(new TypeError("Failed to fetch"), "cause", {
    get() {
      throw new Error(secret);
    },
  });
  const forged = syncFailureReply(randomUUID(), new TypeError("Failed to fetch"));
  Object.assign(forged, { diagnostic: { code: secret, stage: secret } });
  const denied = Object.assign(new TypeError("Failed to fetch"), { status: 403 });
  for (const [reply, errorCode] of [
    [syncFailureReply(randomUUID(), new TypeError("Failed to fetch")), "REPLICA_FETCH_UNKNOWN"],
    [syncFailureReply(randomUUID(), denied), "REPLICA_HTTP_403"],
    [syncFailureReply(randomUUID(), cyclic), "REPLICA_FETCH_UNKNOWN"],
    [syncFailureReply(randomUUID(), unreadable), "REPLICA_FETCH_UNKNOWN"],
    [forged, "REPLICA_FETCH_UNKNOWN"],
  ] as const) {
    const failure = await failDownload(reply);
    expect(failure).toMatchObject({ reason: "downloadFile", errorCode });
    expect(failure.fetchStage).toBeUndefined();
  }
});

it("发布后回读规则失败，重试和摘要截断仍保留具体操作，原因变化后不沿用旧错误", async () => {
  const { storage, store, sync, trace, path, original, download, secret, report } =
    await publishedProfile();
  storage.downloadFile = async name => {
    if (name === path) throw new Error("Invalid response: 503: " + secret);
    return download(name);
  };
  await expect(sync.syncNow()).rejects.toThrow("503");
  await expect(sync.syncNow()).rejects.toThrow("503");
  for (let i = 0; i < 160; i++) trace.emit("transport", "summary", { step: "list", count: i });
  expect(report()).toMatchObject({
    step: "schema-profile-read",
    reason: "downloadFile",
    profileHash: store.profile.hash.slice(0, 16),
    errorCode: "REPLICA_HTTP_503",
  });
  storage.downloadFile = download;
  const exists = storage.fileExists.bind(storage);
  storage.fileExists = async name => {
    if (name === path) throw new Error("REPLICA_HTTP_403: " + secret);
    return exists(name);
  };
  await expect(sync.syncNow()).rejects.toThrow("403");
  expect(report()).toMatchObject({
    step: "schema-profile-read",
    reason: "fileExists",
    errorCode: "REPLICA_HTTP_403",
  });
  storage.fileExists = exists;
  storage.objects.delete(path);
  await expect(sync.syncNow()).rejects.toThrow("REPLICA_PROFILE_MATERIAL_MISSING");
  expect(report()).toMatchObject({
    step: "schema-profile-read",
    errorCode: "REPLICA_PROFILE_MATERIAL_MISSING",
  });
  storage.objects.set(path, new TextEncoder().encode(secret));
  await expect(sync.syncNow()).rejects.toThrow("REPLICA_SCHEMA_HISTORY_INVALID");
  expect(report()).toMatchObject({
    step: "schema-profile-accept",
    errorCode: "REPLICA_SCHEMA_HISTORY_INVALID",
  });
  storage.objects.set(path, original);
  await sync.syncNow();
  expect(sync.status.phase).toBe("idle");
});

it("插件写入遇到服务冷却时保留未确认状态，下次按同一身份核验已提交的原件", async () => {
  const storage = new ObjectStorage();
  const { provider } = await plugin(storage);
  const name = root + "data/limited.bin";
  const bytes = new Uint8Array([7, 9]);
  vi.spyOn(storage, "createFileIfAbsent").mockImplementationOnce(async () => {
    storage.objects.set(name, bytes);
    throw new Error("REPLICA_HTTP_503: Retry-After=90");
  });
  await expect(provider.putImmutable(name, bytes)).rejects.toThrow(
    "REPLICA_HTTP_503: Retry-After=90"
  );
  await provider.putImmutable(name, bytes);
  await expect(provider.putImmutable(name, new Uint8Array([3]))).rejects.toThrow("内容冲突");
  expect(await provider.get(name)).toEqual(bytes);
});

it("条件创建返回 409 时仅确认内容相同的对象，保留冲突状态和原件", async () => {
  const storage = new ObjectStorage();
  const { provider } = await plugin(storage);
  const name = root + "data/conflict.bin";
  const original = new Uint8Array([4, 7]);
  storage.objects.set(name, original);
  vi.spyOn(storage, "createFileIfAbsent").mockRejectedValue(new Error("REPLICA_HTTP_409"));
  await provider.putImmutable(name, original);
  await expect(provider.putImmutable(name, new Uint8Array([7, 4]))).rejects.toThrow(
    "REPLICA_HTTP_409"
  );
  expect(await provider.get(name)).toEqual(original);
});

it("真实插件会话并发发布不同内容时拒绝覆盖，重复和丢确认可回读确认", async () => {
  const storage = new ObjectStorage(),
    { provider } = await plugin(storage);
  const name = `${root}data/object.bin`;
  const choices = [new Uint8Array([0, 255]), new Uint8Array([7, 8])];
  const results = await Promise.allSettled(
    choices.map(bytes => provider.putImmutable(name, bytes))
  );
  const winner = results.findIndex(result => result.status === "fulfilled");
  const loser = results.findIndex(result => result.status === "rejected");
  expect(winner).toBeGreaterThanOrEqual(0);
  expect(loser).toBeGreaterThanOrEqual(0);
  expect(await provider.get(name)).toEqual(choices[winner]);
  await provider.putImmutable(name, choices[winner]);
  expect(await provider.get(name)).toEqual(choices[winner]);
  storage.outcome = "unknown";
  await provider.putImmutable(`${root}data/unknown.bin`, choices[loser]);
  expect(await provider.get(`${root}data/unknown.bin`)).toEqual(choices[loser]);
  storage.outcome = "missing";
  await expect(provider.putImmutable(`${root}data/failed.bin`, choices[0])).rejects.toThrow(
    "未能确认"
  );
  expect(await provider.get(`${root}data/failed.bin`)).toBeUndefined();
});

it("可选删除只处理明确命名的本库对象，旧插件仍可读写且不伪造删除能力", async () => {
  const legacy = await plugin(new ObjectStorage());
  const names = [`${root}data/obsolete.bin`, `${root}data/kept.bin`];
  const obsolete = names[0],
    kept = names[1];
  if (!obsolete || !kept) throw new Error("缺少对象材料");
  await legacy.provider.putImmutable(kept, new Uint8Array([9]));
  expect(legacy.provider.deleteObjects).toBeUndefined();
  expect(await legacy.provider.get(kept)).toEqual(new Uint8Array([9]));
  class DeletableStorage extends ObjectStorage {
    denied: unknown;
    invalidReply = false;
    async deleteObjects(requested: readonly string[]) {
      if (this.denied) throw this.denied;
      for (const name of requested) this.objects.delete(name);
      return { deleted: this.invalidReply ? [`${root}data/not-requested.bin`] : [...requested] };
    }
  }
  const storage = new DeletableStorage(),
    { provider } = await plugin(storage, 20);
  if (!provider.deleteObjects) throw new Error("已实现的删除端口未传到宿主");
  for (const name of names) await provider.putImmutable(name, new Uint8Array([1, 0, 255]));
  await expect(provider.deleteObjects([obsolete, "other-library/data/file.bin"])).rejects.toThrow(
    "越出"
  );
  await expect(provider.deleteObjects([obsolete, obsolete])).rejects.toThrow("删除对象清单无效");
  expect(await provider.get(obsolete)).toEqual(new Uint8Array([1, 0, 255]));
  expect(await provider.deleteObjects([obsolete])).toEqual({ deleted: [obsolete] });
  expect(await provider.deleteObjects([obsolete])).toEqual({ deleted: [obsolete] });
  expect(await provider.get(obsolete)).toBeUndefined();
  expect(await provider.get(kept)).toEqual(new Uint8Array([1, 0, 255]));
  for (const denied of [
    { $metadata: { httpStatusCode: 403 } },
    { code: "AccessDenied" },
    new Error("Forbidden"),
  ]) {
    storage.denied = denied;
    await expect(provider.deleteObjects([kept])).rejects.toThrow("REPLICA_DELETE_FORBIDDEN");
    expect(await provider.get(kept)).toEqual(new Uint8Array([1, 0, 255]));
  }
  // 冷却时长恰为 403 秒时仍可重试，不能永久禁用删除。
  for (const status of [429, 503]) {
    const message = `REPLICA_HTTP_${status}: Retry-After=403`;
    storage.denied = new Error(message);
    await expect(provider.deleteObjects([kept])).rejects.toThrow(message);
  }
  storage.denied = undefined;
  storage.invalidReply = true;
  await expect(provider.deleteObjects([kept])).rejects.toThrow("回执越出");
});

it("按完整对象路径补拉，排序与续读不混淆不同目录的同名文件", async () => {
  const storage = new ObjectStorage(),
    { provider } = await plugin(storage);
  for (const [name, value] of [
    ["z/item.bin", 7],
    ["a/item.bin", 9],
    ["a/other.bin", 2],
  ] as const)
    await provider.putImmutable(`${root}data/${name}`, new Uint8Array([value]));
  const names = (await provider.list(`${root}data/`)).names;
  expect(new Set(names.map(name => name.slice(`${root}data/`.length)))).toEqual(
    new Set(["z/item.bin", "a/item.bin", "a/other.bin"])
  );
  const after = names[0];
  expect((await provider.list(`${root}data/`, after)).names).toEqual(names.slice(1));
  expect(await provider.get(`${root}data/a/item.bin`)).toEqual(new Uint8Array([9]));
  expect(await provider.get(`${root}data/z/item.bin`)).toEqual(new Uint8Array([7]));
});

it("整理端口读完多页分片时只向旧插件列举一次目录", async () => {
  const storage = new ObjectStorage(),
    listings = vi.spyOn(storage, "listFiles"),
    { provider } = await plugin(storage),
    prefix = root + "resources/chunks/";
  const paths = Array.from(
    { length: 513 },
    (_, index) => prefix + index.toString(16).padStart(64, "0") + ".bin"
  );
  storage.listing = [...paths]
    .reverse()
    .map(path => ({ path, name: path.slice(prefix.length), size: 1 }));
  const result: string[] = [];
  for await (const name of replicaResourceGcNames(provider, prefix, () => undefined))
    result.push(name);
  expect(result).toEqual(paths);
  expect(listings).toHaveBeenCalledTimes(1);
});

it("宿主交错转发同一目录的两轮扫描时各自续读，窗口释放后不再交付余页", async () => {
  const storage = new ObjectStorage(),
    { provider, sessions } = await plugin(storage),
    list = createReplicaList(provider),
    prefix = root + "data/epoch-1/rollups/manifests/";
  const path = (index: number) => prefix + index.toString(16).padStart(64, "0") + ".json";
  const shared = Array.from({ length: 256 }, (_, index) => path(index));
  for (const name of [...shared, path(256)]) storage.objects.set(name, Uint8Array.of(1));
  const first = await list(prefix);
  storage.objects.delete(path(256));
  storage.objects.set(path(257), Uint8Array.of(2));
  const second = await list(prefix);
  for (const page of [first, second]) {
    expect(page.names).toEqual(shared);
    expect(page.next).toBeTypeOf("string");
  }
  expect(await list(prefix, second.next)).toEqual({ names: [path(257)] });
  expect(await list(prefix, first.next)).toEqual({ names: [path(256)] });
  const pending = await list(prefix);
  sessions.releaseOwner(10);
  await expect(list(prefix, pending.next)).rejects.toThrow();
});

it.each(["本地续页", "并发读取"])(
  "%s 发现会话失效时下轮可直接重试，同目标重绑也拒绝旧页",
  async trigger => {
    const storage = new ObjectStorage(),
      first = await plugin(storage, 10),
      replacement = await plugin(new ObjectStorage(), 20),
      prefix = root + "resources/chunks/";
    for (let index = 0; index < 257; index++)
      storage.objects.set(prefix + index + ".bin", Uint8Array.of(1));
    let current = first.provider;
    const session = new ReplicaProviderSession(async () => current);
    const list = createReplicaList(session);
    try {
      await session.beginRound(async () => undefined);
      const pending = await list(prefix);
      const concurrent = await list(prefix);
      first.sessions.releaseOwner(10);
      current = replacement.provider;
      await expect(
        trigger === "本地续页" ? list(prefix, pending.next) : session.get(prefix + "0.bin")
      ).rejects.toBeInstanceOf(ReplicaProviderSessionChanged);
      await session.beginRound(async () => undefined);
      expect((await list(prefix)).names).toEqual([]);
      await expect(list(prefix, concurrent.next)).rejects.toBeInstanceOf(
        ReplicaProviderSessionChanged
      );
    } finally {
      await session.close();
    }
  }
);

it("提供方没有完整目录时按原生游标续读，空目录或列举失败均不另开分页", async () => {
  const prefix = root + "resources/chunks/";
  const session = new ReplicaProviderSession(async () => ({
    async get() {
      return undefined;
    },
    async putImmutable() {
      throw new Error("列举不能写入");
    },
    async list(_prefix, after) {
      if (after === undefined) return { names: [prefix + "a"], next: "opaque/+==" };
      if (after === "opaque/+==") return { names: [prefix + "b"] };
      throw new Error("无效游标");
    },
  }));
  const scan = async () => {
    const names: string[] = [];
    for await (const name of replicaResourceGcNames(session, prefix, () => undefined))
      names.push(name);
    return names;
  };
  try {
    expect(await scan()).toEqual([prefix + "a", prefix + "b"]);
    const failure = new Error("offline");
    vi.spyOn(session, "listAll").mockResolvedValueOnce([]).mockRejectedValueOnce(failure);
    expect(await scan()).toEqual([]);
    await expect(scan()).rejects.toBe(failure);
  } finally {
    await session.close();
  }
});

it("远端重复路径、穿越路径和跨资料库列表不能作为成功补拉", async () => {
  const storage = new ObjectStorage(),
    { provider } = await plugin(storage);
  const entry = (path: string): RemoteFileInfo => ({ path, name: "item.bin", size: 1 });
  for (const listing of [
    [entry(`${root}data/../secret`)],
    [entry(`${root}data/%2e%2e/secret`)],
    [entry(`${root}schema/file.bin`)],
    [entry("tau-replica-v1/another/data/item.bin")],
    [entry(`${root}data/item.bin`), entry(`${root}data/item.bin`)],
  ]) {
    storage.listing = listing;
    await expect(provider.list(`${root}data/`)).rejects.toThrow();
  }
  await expect(provider.get(`${root}../secret`)).rejects.toThrow("范围");
  await expect(provider.putImmutable(`${root}data//file.bin`, new Uint8Array([1]))).rejects.toThrow(
    "范围"
  );
  expect(storage.objects.size).toBe(0);
});

it("窗口释放或关闭会话后不再返回用户字节，插件修改保护随后释放", async () => {
  const storage = new ObjectStorage(),
    { provider, sessions } = await plugin(storage);
  const name = `${root}data/item.bin`;
  await provider.putImmutable(name, new Uint8Array([1]));
  await expect(sessions.protect("test.replica-storage", async () => true)).rejects.toThrow(
    "同步任务"
  );
  sessions.releaseOwner(10);
  await expect(provider.get(name)).rejects.toThrow("结束");
  await provider.close();
  expect(await sessions.protect("test.replica-storage", async () => true)).toBe(true);
  await expect(provider.list(root)).rejects.toMatchObject({ name: "AbortError" });
});

it("窗口在下载期间失效时拒绝迟到结果，不能把旧会话字节交给后续页面", async () => {
  const storage = new ObjectStorage();
  const ready = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  const name = `${root}data/in-flight.bin`;
  storage.objects.set(name, new Uint8Array([9, 8]));
  const read = storage.downloadFile.bind(storage);
  storage.downloadFile = async name => {
    ready.resolve();
    await finish.promise;
    return read(name);
  };
  const { provider, sessions } = await plugin(storage);
  const pending = provider.get(name);
  const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
  await ready.promise;
  sessions.releaseOwner(10);
  finish.resolve();
  await rejected;
  expect(storage.objects.get(name)).toEqual(new Uint8Array([9, 8]));
});

it("对象预算同时限制发布与读取，零字节仍是有效对象", async () => {
  const storage = new ObjectStorage();
  const provider = new PluginReplicaProvider(
    root,
    async (method, args) => {
      const name = args[0];
      if (typeof name !== "string") throw new Error("name required");
      if (method === "fileExists") return storage.fileExists(name);
      if (method === "downloadFile") return storage.downloadFile(name);
      if (method === "createFileIfAbsent" && args[1] instanceof Uint8Array)
        return storage.createFileIfAbsent(name, args[1]);
      return storage.listFiles(name);
    },
    () => Promise.resolve(),
    2
  );
  providers.push(provider);
  await provider.putImmutable(`${root}data/empty.bin`, new Uint8Array());
  expect((await provider.get(`${root}data/empty.bin`))?.byteLength).toBe(0);
  await expect(provider.putImmutable(`${root}data/large.bin`, new Uint8Array(3))).rejects.toThrow(
    "预算"
  );
  storage.objects.set(`${root}data/large.bin`, new Uint8Array(3));
  await expect(provider.get(`${root}data/large.bin`)).rejects.toThrow("预算");
});

async function s3Server(pageSize = 2) {
  const directory = mkdtempSync(join(tmpdir(), "tau-replica-plugin-"));
  directories.push(directory);
  const compiled = join(directory, "s3.cjs");
  await build({
    entryPoints: [
      fileURLToPath(new URL("../../../../../plugins/tau-plugin-s3/src/sync.ts", import.meta.url)),
    ],
    outfile: compiled,
    bundle: true,
    platform: "node",
    format: "cjs",
    logLevel: "silent",
  });
  const module: unknown = createRequire(import.meta.url)(compiled);
  if (
    !module ||
    typeof module !== "object" ||
    !("createS3SyncProvider" in module) ||
    typeof module.createS3SyncProvider !== "function"
  )
    throw new Error("官方 S3 提供方入口缺失");
  const createS3 = module.createS3SyncProvider;
  const state = {
    denied: false,
    ignoreCondition: false,
    dropNextPut: false,
    dropNextRead: false,
    objects: new Map<string, Uint8Array>(),
    reads: [] as string[],
    puts: [] as string[],
    lists: [] as string[],
  };
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const key = decodeURIComponent(url.pathname.replace(/^\/bucket\//, ""));
      const replicaObject = key.startsWith("sync/tau-replica-v1/");
      const fail = (status: number, code: string) => {
        res.writeHead(status, { "Content-Type": "application/xml" });
        res.end(`<Error><Code>${code}</Code></Error>`);
      };
      if (state.denied || !req.headers.authorization) return fail(403, "AccessDenied");
      if (req.method === "GET" && replicaObject && state.dropNextRead) {
        state.dropNextRead = false;
        req.socket.destroy();
        return;
      }
      if (req.method === "GET" && url.searchParams.has("list-type")) {
        const prefix = url.searchParams.get("prefix") ?? "",
          after = url.searchParams.get("continuation-token");
        const names = [...state.objects.keys()]
          .filter(name => name.startsWith(prefix) && (!after || name > after))
          .sort();
        state.lists.push(prefix);
        const selected = names.slice(0, pageSize),
          more = names.length > selected.length;
        res.writeHead(200, { "Content-Type": "application/xml" });
        res.end(
          `<ListBucketResult><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${selected.at(-1)}</NextContinuationToken>` : ""}${selected.map(name => `<Contents><Key>${name}</Key><Size>${state.objects.get(name)?.byteLength}</Size></Contents>`).join("")}</ListBucketResult>`
        );
        return;
      }
      if (req.method === "PUT") {
        const chunks: Uint8Array[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        state.puts.push(key);
        if (req.headers["if-none-match"] !== "*") return fail(400, "MissingCondition");
        if (!state.ignoreCondition && state.objects.has(key))
          return fail(412, "PreconditionFailed");
        state.objects.set(key, Buffer.concat(chunks));
        if (replicaObject && state.dropNextPut) {
          state.dropNextPut = false;
          state.dropNextRead = true;
          req.socket.destroy();
          return;
        }
        res.end();
        return;
      }
      state.reads.push(key);
      const bytes = state.objects.get(key);
      if (!bytes) return fail(404, "NoSuchKey");
      res.setHeader("Content-Length", bytes.byteLength);
      res.end(req.method === "HEAD" ? undefined : bytes);
    })().catch(error =>
      res.destroy(error instanceof Error ? error : new Error("test transport failed"))
    );
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server unavailable");
  return {
    state,
    create: (): SyncProvider => {
      const provider: unknown = createS3(
        {
          endpoint: `http://127.0.0.1:${address.port}`,
          bucket: "bucket",
          region: "test-region",
          accessKeyId: "test-only",
          secretAccessKey: "test-only",
          urlStyle: "path",
          pathPrefix: "sync",
        },
        globalThis.fetch
      );
      if (
        !provider ||
        typeof provider !== "object" ||
        ["uploadFile", "downloadFile", "fileExists", "listFiles", "createFileIfAbsent"].some(
          method => typeof Reflect.get(provider, method) !== "function"
        )
      )
        throw new Error("官方 S3 提供方契约不完整");
      return provider as SyncProvider;
    },
  };
}

it("S3 服务忽略条件写入时，宿主仍能发布新事件并在另一台设备读回", async () => {
  const { state, create } = await s3Server();
  state.ignoreCondition = true;
  const source = await peer();
  stores.push(source);
  const target = await peer(source.checkpoint());
  stores.push(target);
  source.write(db => db.prepare("INSERT INTO folders(title) VALUES('升级前待发')").run());
  const send = new AutomaticReplicaSync(source, (await plugin(create())).provider);
  const receive = new AutomaticReplicaSync(target, (await plugin(create(), 20)).provider);
  syncs.push(send, receive);
  await send.start();
  await receive.start();
  expect(target.driver.db.prepare("SELECT title FROM folders").all()).toEqual([
    { title: "升级前待发" },
  ]);
  expect(state.puts.every(key => key.startsWith("sync/" + root))).toBe(true);
});

it("官方 S3 插件经真实宿主会话和 HTTP 完成双端增量、离线恢复与晚加入", async () => {
  const { state, create } = await s3Server();
  const left = await peer();
  stores.push(left);
  const right = await peer(left.checkpoint());
  stores.push(right);
  const first = await plugin(create(), 10),
    second = await plugin(create(), 20);
  const send = new AutomaticReplicaSync(left, first.provider, 1, 60_000);
  const receive = new AutomaticReplicaSync(right, second.provider, 1, 60_000);
  syncs.push(send, receive);
  // 支持不可变条件写并不证明存储端能在同一笔提交里撤销旧设备的发布权限。
  const candidate = await runReplicaArchive({
    provider: first.provider,
    scope: {
      ...namespace,
      checkpoint: left.checkpoint().id,
      profile: left.profile.hash,
      protocolEpoch: 1,
      schemaRevision: 1,
    },
    actor: left.configuration.actor,
    inspect: async () => {
      throw new Error("旧提供方不应规划新版归档");
    },
    build: async () => {
      throw new Error("旧提供方不应上传新版归档");
    },
    check: () => undefined,
  });
  expect(candidate).toBeUndefined();
  expect([...state.objects.keys()].filter(name => name.startsWith("sync/" + root))).toEqual([]);
  const pending = left.frames().map(bytesHash),
    before = visible(left);
  state.dropNextPut = true;
  // 确认与后续回读均可能断连；下一轮仍须沿原身份和队列安全重试。
  await expect(send.start()).rejects.toThrow();
  expect(state.dropNextPut).toBe(false);
  expect(state.dropNextRead).toBe(false);
  expect(left.frames().map(bytesHash)).toEqual(pending);
  expect(visible(left)).toEqual(before);
  await send.flush();
  await receive.start();
  const original = new Map([...state.objects].map(([name, bytes]) => [name, bytesHash(bytes)]));
  await receive.stop();
  right.write(db => db.prepare("INSERT INTO folders(title)VALUES('离线手机分组')").run());
  left.write(db => db.prepare("INSERT INTO notes(title,body)VALUES('在线电脑','原位接收')").run());
  await send.flush();
  await receive.start();
  await send.flush();
  expect(visible(left)).toEqual(visible(right));
  state.denied = true;
  left.write(db => db.prepare("INSERT INTO folders(title)VALUES('网络失败期间待发')").run());
  const retained = left.frames().map(bytesHash);
  await expect(send.flush()).rejects.toThrow();
  expect(left.frames().map(bytesHash)).toEqual(retained);
  state.denied = false;
  await send.flush();
  await receive.flush();
  await send.flush();
  expect(visible(left)).toEqual(visible(right));
  const late = await peer(await readReplicaCheckpoint(first.provider, send.dataRoot, left.profile));
  stores.push(late);
  const third = await plugin(create(), 30);
  const join = new AutomaticReplicaSync(late, third.provider, 1, 60_000);
  syncs.push(join);
  await join.start();
  expect(visible(late)).toEqual(visible(left));
  await send.stop();
  const beforeRestart = state.puts.length;
  const restarted = new AutomaticReplicaSync(left, first.provider, 1, 60_000);
  syncs.push(restarted);
  await restarted.start();
  expect(
    state.puts
      .slice(beforeRestart)
      .filter(name => name.includes("/events/") || name.includes("/checkpoint"))
  ).toEqual([]);
  for (const [name, hash] of original)
    expect(bytesHash(state.objects.get(name) ?? new Uint8Array())).toBe(hash);
  for (const store of stores) {
    expect(store.driver.db.pragma("foreign_key_check")).toEqual([]);
    expect(store.driver.db.pragma("integrity_check", { simple: true })).toBe("ok");
  }
});

it("无变更游标时冷重开只列举一次事件目录，已发布帧不重传且首轮能补齐对端新增", async () => {
  const { state, create } = await s3Server(1000);
  const directory = mkdtempSync(join(tmpdir(), "tau-polling-restart-"));
  directories.push(directory);
  const file = join(directory, "reader.db");
  const source = await peer();
  stores.push(source);
  const reader = await peer(source.checkpoint(), file, "reader");
  stores.push(reader);
  const sender = new AutomaticReplicaSync(source, (await plugin(create())).provider);
  const warm = new AutomaticReplicaSync(reader, (await plugin(create(), 20)).provider);
  syncs.push(sender, warm);
  // 超过适配器的 256 项分页边界，仍应只取一次插件已聚合的目录。
  for (let i = 0; i < 257; i++)
    source.write(db => db.prepare("INSERT INTO folders(title) VALUES(?)").run("history-" + i));
  await sender.start();
  await warm.start();
  expect(visible(reader)).toEqual(visible(source));
  await warm.stop();
  reader.close();

  const reopen = async () => {
    const store = await peer(undefined, file, "reader");
    stores.push(store);
    const session = new ReplicaProviderSession(async () => (await plugin(create(), 20)).provider);
    const sync = new AutomaticReplicaSync(store, session);
    syncs.push(sync);
    state.lists.length = 0;
    state.puts.length = 0;
    try {
      await sync.start();
      expect(state.lists.filter(prefix => prefix.includes("/events/"))).toEqual([
        "sync/" + sync.eventsRoot,
      ]);
      expect(visible(store)).toEqual(visible(source));
    } finally {
      await sync.stop();
      await session.close();
      store.close();
    }
  };
  await reopen();
  expect(state.puts).toEqual([]);
  source.write(db => db.exec("INSERT INTO folders(title) VALUES('during-restart')"));
  await sender.flush();
  await reopen();
});

it("订阅建立失败且旧提供方未释放时不重复创建，关闭重试释放原插件会话", async () => {
  const storage = new ObjectStorage(),
    { provider, sessions } = await plugin(storage);
  const close = provider.close.bind(provider);
  let failClose = true,
    connects = 0;
  const actual = Object.assign(provider, {
    watch: () => {
      throw new Error("subscription refused");
    },
    close: async () => {
      if (failClose) {
        failClose = false;
        throw new Error("release interrupted");
      }
      await close();
    },
  });
  const session = new ReplicaProviderSession(async () => {
    connects++;
    return actual;
  });
  session.watch(root, () => undefined);
  try {
    await expect(session.list(root)).rejects.toThrow("订阅失败且清理未完成");
    expect(sessions.busy).toBe(true);
    await expect(session.list(root)).rejects.toThrow("订阅失败且清理未完成");
    expect(connects).toBe(1);
  } finally {
    await session.close();
  }
  expect(sessions.busy).toBe(false);
});

it("所属窗口失效后保留本机输入，新窗口重绑重新核验基线与发件水位", async () => {
  const first = await plugin(new ObjectStorage(), 10),
    replacement = await plugin(new ObjectStorage(), 20);
  let current: PluginReplicaProvider | undefined = first.provider;
  const session = new ReplicaProviderSession(async () => {
    if (!current) throw new Error("waiting for library window");
    return current;
  });
  const source = await peer(undefined, ":memory:", "rebound-source", {
    initialize: db => db.exec("INSERT INTO notes(title,body)VALUES('protected','original')"),
  });
  stores.push(source);
  const sender = new AutomaticReplicaSync(source, session, 1, 60_000);
  syncs.push(sender);
  try {
    await sender.start();
    source.write(db => db.exec("INSERT INTO notes(title,body)VALUES('first','before-switch')"));
    await sender.flush();
    const original = source.driver.db.prepare("SELECT checkpoint FROM replica_state").pluck().get();
    first.sessions.releaseOwner(10);
    current = undefined;
    source.write(db => db.exec("INSERT INTO notes(title,body)VALUES('second','while-unbound')"));
    await expect(sender.flush()).rejects.toThrow("waiting for library window");
    expect(source.driver.db.open).toBe(true);
    expect(source.driver.db.inTransaction).toBe(false);
    expect(source.driver.db.prepare("SELECT count(*) FROM replica_events").pluck().get()).toBe(2n);
    current = replacement.provider;
    await sender.flush();
    expect(source.driver.db.prepare("SELECT checkpoint FROM replica_state").pluck().get()).toEqual(
      original
    );
    const target = await peer(
      await readReplicaCheckpoint(replacement.provider, sender.dataRoot, source.profile),
      ":memory:",
      "rebound-target"
    );
    stores.push(target);
    const receiver = new AutomaticReplicaSync(target, replacement.provider, 1, 60_000);
    syncs.push(receiver);
    await receiver.start();
    expect(visible(target)).toEqual(visible(source));
    expect(target.driver.db.prepare("SELECT count(*) FROM replica_events").pluck().get()).toBe(2n);
    expect(first.sessions.busy).toBe(false);
    await receiver.stop();
  } finally {
    await sender.stop();
    await session.close();
  }
});

it("暂停排空迟到提供方，恢复使用新连接，最终关闭后不能再次恢复", async () => {
  const entered = Promise.withResolvers<void>(),
    late = Promise.withResolvers<
      import("@tau/database-replication/transport").ReplicaObjectProvider & {
        close(): Promise<void>;
      }
    >();
  let connects = 0,
    closes = 0,
    firstSignal: AbortSignal | undefined;
  const provider = () => ({
    async get() {
      return undefined;
    },
    putImmutable: async () => undefined,
    async list() {
      return { names: ["new-connection"] };
    },
    async close() {
      closes++;
    },
  });
  const session = new ReplicaProviderSession(async signal => {
    connects++;
    if (connects === 1) {
      firstSignal = signal;
      entered.resolve();
      return late.promise;
    }
    return provider();
  });
  const pending = session.list(root);
  const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
  await entered.promise;
  const paused = session.pause();
  await Promise.resolve();
  expect(firstSignal?.aborted).toBe(true);
  late.resolve(provider());
  await paused;
  await rejected;
  expect(closes).toBe(1);
  await expect(session.list(root)).rejects.toMatchObject({ name: "AbortError" });
  await session.resume();
  expect(await session.list(root)).toEqual({ names: ["new-connection"] });
  expect(connects).toBe(2);
  await session.close();
  expect(closes).toBe(2);
  await expect(session.resume()).rejects.toMatchObject({ name: "AbortError" });
  expect(connects).toBe(2);
});

it.runIf(process.env.TAU_REPLICA_OWNER_STRESS === "1")(
  "正式宿主经官方S3和HTTP在多次窗口释放、离线写入及新窗口重绑后保留原连接与并发字段",
  async () => {
    const { DesktopReplicaHost } = await import("../../main/modules/database-replication/host");
    const { default: Database } = await import("better-sqlite3");
    const { default: sql } = await import("@tau/db-schema/schema/main.sql?raw");
    const directory = resolve("../../output/replica-business/owner-rebind", randomUUID());
    mkdirSync(directory, { recursive: true });
    const source = new Database(join(directory, "source.db")),
      target = new Database(join(directory, "target.db"));
    for (const db of [source, target]) {
      db.exec(sql);
      db.exec(
        "CREATE TABLE owner_bytes(id INTEGER PRIMARY KEY AUTOINCREMENT,bits BLOB NOT NULL,wide INTEGER NOT NULL)"
      );
    }
    source.exec("INSERT INTO home_panel_layout VALUES('edited',0,0,1),('protected',7,0,1)");
    source
      .prepare("INSERT INTO owner_bytes VALUES(1,?,?)")
      .run(Buffer.alloc(65536, 165), 9007199254740993n);
    const { state, create } = await s3Server();
    let active: Awaited<ReturnType<typeof plugin>> | undefined = await plugin(create(), 100);
    const receiving = await plugin(create(), 200);
    const left = new DesktopReplicaHost(() => undefined),
      right = new DesktopReplicaHost(() => undefined);
    const names: string[] = [];
    const freeze = (name: string, db: import("better-sqlite3").Database) => {
      db.prepare("VACUUM INTO ?").run(join(directory, name));
      names.push(name);
    };
    const localPolicies = (
      catalog: readonly import("@tau/db-schema/replication").TableDefinition[]
    ) =>
      Object.fromEntries(
        catalog.map(table => [
          table.name,
          ["home_panel_layout", "owner_bytes"].includes(table.name) ? {} : { scope: "local" },
        ])
      ) as Record<string, import("@tau/db-schema/replication").TablePolicy>;
    for (const [host, actor, joining] of [
      [left, "owner-source", false],
      [right, "owner-target", true],
    ] as const)
      host.register("data.db", {
        configuration: { ...namespace, actor },
        schemaRevision: 1,
        join: joining,
        policies: localPolicies,
        provider: async () => {
          const provider = host === left ? active?.provider : receiving.provider;
          if (!provider) throw new Error("waiting for library window");
          return provider;
        },
      });
    const phases: { round: number; uploads: number }[] = [];
    try {
      const a = await left.open("data.db", source, {
        databaseName: "data.db",
        connectionId: "original-left",
      });
      await left.start("data.db");
      const b = await right.open("data.db", target, {
        databaseName: "data.db",
        connectionId: "original-right",
      });
      await right.start("data.db");
      freeze("baseline-source.db", source);
      const checkpoint = source.prepare("SELECT checkpoint FROM replica_state").pluck().get();
      for (let round = 1; round <= 32; round++) {
        const previous = active;
        if (!previous) throw new Error("nonempty owner fixture required");
        previous.sessions.releaseOwner(99 + round);
        active = undefined;
        const before = state.puts.length;
        a.prepare("UPDATE home_panel_layout SET sort=? WHERE panel_id='edited'").run(round * 2);
        await expect(left.syncNow("data.db")).rejects.toThrow("waiting for library window");
        b.prepare("UPDATE home_panel_layout SET hidden=? WHERE panel_id='edited'").run(round % 2);
        await right.syncNow("data.db");
        await previous.host.dispose();
        active = await plugin(create(), 100 + round);
        if (round % 8 === 0) {
          state.denied = true;
          await expect(left.syncNow("data.db")).rejects.toThrow();
          state.denied = false;
        }
        await left.syncNow("data.db");
        await right.syncNow("data.db");
        expect(
          a.prepare("SELECT sort,hidden FROM home_panel_layout WHERE panel_id='edited'").get()
        ).toEqual({ sort: round * 2, hidden: round % 2 });
        expect(
          b.prepare("SELECT sort,hidden FROM home_panel_layout WHERE panel_id='edited'").get()
        ).toEqual({ sort: round * 2, hidden: round % 2 });
        expect(source.open && target.open).toBe(true);
        expect(source.prepare("SELECT checkpoint FROM replica_state").pluck().get()).toEqual(
          checkpoint
        );
        expect(left.status("data.db").phase).toBe("idle");
        if (round % 4 === 0) freeze(`round-${round}.db`, source);
        phases.push({
          round,
          uploads: state.puts
            .slice(before)
            .filter(name => name.includes("/events/") || name.includes("/checkpoint")).length,
        });
      }
      freeze("final-source.db", source);
      freeze("final-target.db", target);
      const facts = state.puts.filter(
        name => name.includes("/events/") || name.includes("/checkpoint")
      );
      expect(new Set(facts).size).toBe(facts.length);
      writeFileSync(
        join(directory, "summary.json"),
        JSON.stringify(
          {
            directory,
            names,
            phases,
            puts: state.puts,
            objects: [...state.objects].map(([name, bytes]) => ({
              name,
              bytes: Buffer.from(bytes).toString("base64"),
              sha256: bytesHash(bytes),
            })),
          },
          null,
          2
        )
      );
      console.info(`[owner-rebind] ${directory}`);
    } finally {
      await left.close("data.db");
      await right.close("data.db");
      if (source.open) source.close();
      if (target.open) target.close();
    }
  },
  120_000
);

it("移动普通提供方与桌面互读原字节，配置变化后拒绝迟到下载且关闭等待在途操作", async () => {
  const storage = new ObjectStorage();
  const desktop = await plugin(storage);
  const setting = {
    database: { active: "library", databases: [] },
    imageBed: { active: "local", enableCompression: false, local: { path: "" } },
    sync: {
      active: "plugin",
      plugin: {
        id: "test.replica-storage",
        configurations: { "test.replica-storage": { endpoint: "first" } },
      },
    },
  };
  setMobileSettingSnapshot(setting);
  const scope = { sourceId: namespace.source, generation: "mobile-generation" };
  const registration = readReplicaRegistration(
    canonicalJson({
      ...scope,
      format: "tau-replica-registration",
      version: 1,
      epoch: namespace.epoch,
      actor: "mobile-provider",
      profileHash: bytesHash(new Uint8Array([1])),
      schemaRevision: 1,
      providerId: "test.replica-storage",
      initialization: "create",
      phase: "active",
      enabled: true,
      intentId: randomUUID(),
    }),
    scope
  );
  const mobile = await openMobileReplicaProvider(
    desktop.registry,
    registration,
    new AbortController().signal,
    () => undefined
  );
  providers.push(mobile);
  const name = root + "data/mobile-bytes.bin",
    bytes = new Uint8Array([0, 255, 17]);
  await mobile.putImmutable(name, bytes);
  expect(await desktop.provider.get(name)).toEqual(bytes);
  await desktop.provider.putImmutable(root + "data/desktop-bytes.bin", bytes.subarray(1));
  expect(await mobile.get(root + "data/desktop-bytes.bin")).toEqual(bytes.subarray(1));
  let reached: () => void = () => undefined,
    release: () => void = () => undefined;
  const started = new Promise<void>(resolve => {
      reached = resolve;
    }),
    wait = new Promise<void>(resolve => {
      release = resolve;
    });
  const download = storage.downloadFile.bind(storage);
  storage.downloadFile = async value => {
    reached();
    await wait;
    return download(value);
  };
  const reading = mobile.get(name);
  await started;
  setMobileSettingSnapshot({
    ...setting,
    sync: {
      ...setting.sync,
      plugin: {
        ...setting.sync.plugin,
        configurations: { "test.replica-storage": { endpoint: "replaced" } },
      },
    },
  });
  expect(mobile.isCurrent()).toBe(false);
  let closed = false;
  const closing = mobile.close().then(() => {
    closed = true;
  });
  await Promise.resolve();
  expect(closed).toBe(false);
  release();
  await expect(reading).rejects.toMatchObject({ name: "AbortError" });
  await closing;
  expect(storage.objects.get(name)).toEqual(bytes);
  await expect(mobile.putImmutable(name, new Uint8Array([2]))).rejects.toMatchObject({
    name: "AbortError",
  });
  expect(storage.objects.get(name)).toEqual(bytes);
});
