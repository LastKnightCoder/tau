import { build } from "esbuild";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { expect, vi } from "vitest";
import { PluginHost, createMemoryStorage } from "@tau/plugins/host";
import { RendererSyncRegistry } from "@tau/plugins/provider-host";
import { openMobileReplicaProvider } from "../../../../mobile/src/app/plugins/replica";
import { setMobileSettingSnapshot } from "../../../../mobile/src/services/mobileSettingsBridge";
import { createReplicaDeviceCredential } from "@tau/database-replication/registration";
import { PluginSyncSessions } from "../../main/services/plugin-sync";
import { canonicalJson } from "@tau/db-schema/replication";
import {
  readReplicaArchive,
  type ReplicaArchiveScope,
  type ReplicaArchiveTask,
} from "@tau/database-replication/archive-coordinator";
import {
  bytesHash,
  libraryObjectRoot,
  schemaHistoryObjectName,
  type ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import {
  readArchiveDirectory,
  writeArchiveDirectory,
} from "@tau/database-replication/archive-pages";
import { bindVersionModules, loadEngine } from "./rollup-version-fixture";
import type { PluginReplicaProvider } from "@tau/database-replication/plugin-provider";

const check = () => undefined;
const plugin = resolve(__dirname, "../../../../../plugins/tau-plugin-sync-server");
type Cleanup = (fn: () => Promise<void>) => void;
export type ArchiveBackend = "Go" | "Cloudflare";

interface WorkerRuntime {
  ready: Promise<URL>;
  dispose(): Promise<void>;
  getR2Bucket(name: string): Promise<{
    get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
    put(key: string, data: Uint8Array): Promise<unknown>;
    head(key: string): Promise<unknown>;
  }>;
}

async function localWorker(
  source: string,
  port: number,
  data: string,
  token: string
): Promise<WorkerRuntime> {
  // 从插件子项目加载可选运行时，未开启 Worker 验收时桌面构建无需安装它。
  const { Miniflare, convertV4MiniflareOptions } = createRequire(
    join(plugin, "cloudflare/package.json")
  )("miniflare");
  const bundle = await build({
    entryPoints: [join(source, "cloudflare/test/worker.ts")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    external: ["cloudflare:workers", "node:crypto", "node:zlib"],
  });
  return new Miniflare(
    convertV4MiniflareOptions({
      name: "tau-archive",
      host: "127.0.0.1",
      port,
      cf: false,
      logRequests: false,
      modules: true,
      script: bundle.outputFiles[0].text,
      compatibilityDate: "2026-12-01",
      compatibilityFlags: ["nodejs_compat"],
      durableObjects: { HUB: { className: "TestHub", useSQLite: true } },
      r2Buckets: ["BLOBS"],
      resourcePersistencePath: data,
      bindings: {
        TAU_SYNC_TOKEN: token,
        TAU_SYNC_NAMESPACE: "ordinary",
        TAU_SYNC_RATE_LIMIT: "10000",
      },
    })
  );
}

export async function releasedArchiveEngine(onTestFinished: Cleanup) {
  const directory = mkdtempSync(join(tmpdir(), "tau-archive-released-"));
  onTestFinished(async () => rmSync(directory, { recursive: true, force: true }));
  bindVersionModules(directory);
  // 这两个发布标签指向同一份引擎，分别用原生驱动和 WASM 打开。
  return loadEngine(directory, "releasedDesktop");
}

// 和移动宿主一致，登记前只允许读取配对指定的根和规则见证。
export function mobileArchiveJoin(
  provider: PluginReplicaProvider,
  scope: Pick<ReplicaArchiveScope, "source" | "epoch">,
  root: string,
  proof: { history: string } | { profile: string },
  substitute?: Uint8Array
): import("@tau/database-replication/rollup-join").ReplicaJoinObjectProvider {
  const prefix = libraryObjectRoot(scope.source, scope.epoch);
  const historyPath =
    "history" in proof
      ? schemaHistoryObjectName(scope.source, scope.epoch, proof.history)
      : prefix + "profiles/" + proof.profile + ".bin";
  const pin = prefix + "archive-v1/roots/" + root + ".bin";
  let registered = false;
  return {
    listAll: provider.listAll.bind(provider),
    targetIdentity: provider.targetIdentity,
    isCurrent: () => provider.isCurrent(),
    async archive(command) {
      const reply = await provider.archive?.(command);
      if (command.command === "register") registered = true;
      return reply;
    },
    async get(name) {
      if (!registered && name !== historyPath && name !== pin)
        throw new Error("登记前尝试读取归档数据页");
      if (name === historyPath && substitute) return substitute;
      return provider.get(name);
    },
  };
}

export async function verifyIncompleteArchive(
  provider: ReplicaObjectProvider,
  scope: ReplicaArchiveScope,
  task: ReplicaArchiveTask,
  id: string
) {
  const prefix = libraryObjectRoot(scope.source, scope.epoch) + "archive-v1/";
  const data = await provider.get(prefix + "roots/" + id + ".bin");
  if (!data || !provider.archive) throw new Error("缺少本次归档");
  const valid = JSON.parse(Buffer.from(data).toString());
  const refuse = async (value: unknown) => {
    const raw = Buffer.from(canonicalJson(value));
    const hash = bytesHash(raw);
    await provider.putImmutable(prefix + "roots/" + hash + ".bin", raw);
    await expect(
      provider.archive?.({ command: "commit", scope, task, root: hash })
    ).rejects.toThrow();
    const state = await readReplicaArchive(provider, scope);
    expect(state?.parent).toBe(task.parent);
    expect(state?.task).toEqual(task);
  };
  if (valid.version === 1) {
    valid.header.currentRowCount++;
    return refuse(valid);
  }
  const entries = [];
  for await (const name of readArchiveDirectory(provider, prefix, "files", valid.files))
    entries.push(name);
  const payload = "pages/" + valid.payload + ".bin";
  expect(entries).toContain(payload);
  const missing = "pages/" + bytesHash(Buffer.from("not uploaded")) + ".bin";
  expect(await provider.get(prefix + missing)).toBeUndefined();
  await expect(
    provider.putImmutable(prefix + missing, Buffer.from("wrong digest"))
  ).rejects.toThrow();
  for (const names of [entries.filter(name => name !== payload), [...entries, missing].sort()]) {
    const files = await writeArchiveDirectory(provider, prefix, "files", names);
    await refuse({ ...valid, files });
  }
}

export async function startArchiveProvider(
  scope: ReplicaArchiveScope,
  onTestFinished: Cleanup,
  versions: boolean | "shared" | "released" = false,
  backend: ArchiveBackend = "Go"
) {
  const directory = mkdtempSync(join(tmpdir(), "tau-archive-provider-"));
  const data = join(directory, "data");
  const shared = typeof versions === "string";
  let worker: WorkerRuntime | undefined;
  const stores = new Map<string, Map<string, string>>();
  const credentials = (actor: string) => {
    const records = stores.get(actor) ?? new Map<string, string>();
    stores.set(actor, records);
    return createReplicaDeviceCredential({
      read: async key => records.get(key),
      async compare(key, expected, value) {
        if (records.get(key) !== expected) return false;
        records.set(key, value);
        return true;
      },
    });
  };
  const providers: PluginReplicaProvider[] = [];
  const hosts: PluginHost[] = [];
  let server: ReturnType<typeof spawn> | undefined;
  const stop = async () => {
    for (const provider of providers.splice(0)) await provider.close();
    for (const host of hosts.splice(0)) await host.dispose();
    setMobileSettingSnapshot(null);
    if (worker) {
      await worker.dispose();
      worker = undefined;
    }
    if (server && server.exitCode === null && server.signalCode === null) {
      const done = once(server, "exit");
      server.kill("SIGTERM");
      await done;
    }
  };
  onTestFinished(async () => {
    await stop();
    rmSync(directory, { recursive: true, force: true });
  });
  const compile = async (source: string, namePrefix: string) => {
    const binary = join(directory, namePrefix + "-server");
    const outfile = join(directory, namePrefix + "-plugin.cjs");
    if (backend === "Go")
      execFileSync("go", ["build", "-o", binary, "./cmd/tau-sync-server"], {
        cwd: join(source, "server"),
        env: { ...process.env, CGO_ENABLED: "0" },
      });
    const { id, name, version } = JSON.parse(readFileSync(join(source, "manifest.json"), "utf8"));
    await build({
      entryPoints: [join(source, "src/index.tsx")],
      outfile,
      bundle: true,
      platform: "node",
      format: "cjs",
      alias: { "@tau/plugins": resolve(plugin, "../../packages/plugins/src/index.ts") },
      define: { __PLUGIN_META__: JSON.stringify({ id, name, version }) },
    });
    const definition = createRequire(import.meta.url)(outfile).default as Parameters<
      PluginHost["registerTrusted"]
    >[0];
    return { binary, definition };
  };
  let built: ReturnType<typeof compile> | undefined;
  const current = () => (built ??= compile(plugin, "current"));
  const prior = async () => {
    const old = join(directory, "prior");
    mkdirSync(old);
    const archive = execFileSync(
      "git",
      [
        "archive",
        versions === "released"
          ? "v0.3.0"
          : shared
            ? "c49aea23a77c5c2b42444f8cfce76ed1152084a7"
            : "cdaa714c007ca23ac38404cffc90b05e7b41e892",
        "src",
        ...(backend === "Go" ? ["server"] : []),
        "manifest.json",
      ],
      { cwd: plugin, maxBuffer: 32 * 1024 * 1024 }
    );
    execFileSync("tar", ["-xf", "-", "-C", old], { input: archive });
    if (backend === "Cloudflare") {
      const workerSource = execFileSync(
        "git",
        [
          "archive",
          versions === "released" ? "v0.3.0" : "b922be8",
          "cloudflare/src",
          "cloudflare/test/worker.ts",
        ],
        { cwd: plugin, maxBuffer: 32 * 1024 * 1024 }
      );
      execFileSync("tar", ["-xf", "-", "-C", old], { input: workerSource });
    }
    return compile(old, "previous");
  };
  const previous = versions ? await prior() : await current();
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const addr = listener.address();
  if (!addr || typeof addr === "string") throw new Error("测试端口不可用");
  await new Promise<void>(resolve => listener.close(() => resolve()));
  const host = "127.0.0.1:" + addr.port;
  const url = "http://" + host + "/";
  const desktop = randomUUID(),
    phone = randomUUID(),
    invite = randomUUID();
  let ordinary = randomUUID();
  const start = async (
    mode: "old" | "disabled" | "available" | "import" | "invalid" = "available",
    history?: {
      dataScope: { schemaRevision: number; profile: string };
      schemaHistory: string;
      additionalProfiles?: { schemaRevision: number; profile: string }[];
    }
  ) => {
    await stop();
    if (backend === "Cloudflare") {
      worker = await localWorker(
        mode === "old" ? join(directory, "prior") : plugin,
        addr.port,
        data,
        ordinary
      );
      await worker.ready;
      return;
    }
    const dedicated = {
      scope,
      members: ["desktop", "phone"],
      tokens: { desktop, phone },
      inviteTokens: [invite],
      since: 1,
      allowCollection: mode !== "disabled",
      importExisting: mode === "import" || mode === "invalid",
      ...history,
    };
    server = spawn((mode === "old" ? previous : await current()).binary, [], {
      stdio: "ignore",
      env: {
        TAU_SYNC_ADDR: host,
        TAU_SYNC_DATA_DIR: data,
        TAU_SYNC_RATE_LIMIT: "10000",
        ...(shared
          ? { TAU_SYNC_TOKEN: ordinary, TAU_SYNC_NAMESPACE: "ordinary" }
          : {
              TAU_SYNC_ARCHIVES: JSON.stringify({ dedicated }),
              TAU_SYNC_TOKENS: JSON.stringify({
                [desktop]: ["dedicated"],
                [phone]: ["dedicated"],
                [invite]: ["dedicated"],
                [ordinary]: ["ordinary"],
              }),
            }),
      },
    });
    if (mode === "invalid") {
      await vi.waitFor(() => expect(server?.exitCode).toBe(1), { timeout: 5000 });
      return;
    }
    await vi.waitFor(async () => expect((await fetch(url + "readyz")).status).toBe(200), {
      timeout: 10000,
    });
  };
  const network = {
    dropActivation: false,
    loseReceipts: new Set<string>(),
    dropped: false,
    probedWithDevice: false,
    commands: [] as string[],
    observe: undefined as ((operation: string) => void) | undefined,
    repairRequested: false,
    holdEnrollment: undefined as Promise<void> | undefined,
    writes: 0,
  };
  const tracked: typeof fetch = async (input, init) => {
    const endpoint = new URL(String(input));
    const control =
      endpoint.pathname === "/v1/archive" && typeof init?.body === "string"
        ? JSON.parse(init.body)
        : undefined;
    network.observe?.(control?.command ?? endpoint.pathname);
    if (control) {
      network.commands.push(control.command);
      if (control.command === "enroll" && network.holdEnrollment) {
        const gate = network.holdEnrollment;
        network.holdEnrollment = undefined;
        await gate;
        return Response.json({ pending: true }, { status: 202 });
      }
      if (control.command === "capability" && new Headers(init?.headers).has("X-Tau-Device"))
        network.probedWithDevice = true;
    }
    if (init?.method === "PUT") network.writes++;
    const response = await fetch(input, init);
    // 202 只代表下一批尚待核验。仅在真正落盘后模拟最终回执丢失。
    if (
      response.ok &&
      response.status !== 202 &&
      control &&
      network.loseReceipts.delete(control.command)
    ) {
      await response.body?.cancel();
      throw new Error("lost archive response");
    }
    if (control?.command === "enroll" && response.ok) {
      const result = await response.clone().json();
      if (result.repair && result.rollup) network.repairRequested = true;
      if (network.dropActivation && result.active) {
        network.dropped = true;
        network.dropActivation = false;
        await response.body?.cancel();
        throw new Error("lost enrollment response");
      }
    }
    return response;
  };
  const connect = async (
    actor: "desktop" | "phone" | "new" | "ordinary",
    old = false,
    library: Pick<ReplicaArchiveScope, "source" | "epoch"> = scope
  ) => {
    const { definition } = old ? previous : await current();
    const registry = new RendererSyncRegistry();
    const host = new PluginHost({
      workspaceId: actor,
      storage: createMemoryStorage(),
      sync: registry,
      fetch: shared ? tracked : fetch,
      settings: { register: (_, { id }) => ({ id, open: async () => undefined, dispose: check }) },
    });
    hosts.push(host);
    host.registerTrusted(definition);
    await host.enable(definition.id);
    const config = {
      url,
      token: shared ? ordinary : { desktop, phone, new: invite, ordinary }[actor],
      namespace: shared || actor === "ordinary" ? "ordinary" : "dedicated",
    };
    const sessions = new PluginSyncSessions(
      async () => undefined,
      (_, request) => registry.execute(request),
      undefined,
      credentials(actor)
    );
    const mobile = async () => {
      setMobileSettingSnapshot({
        database: { active: "library", databases: [] },
        imageBed: { active: "local", enableCompression: false, local: { path: "" } },
        sync: {
          active: "plugin",
          plugin: { id: definition.id, configurations: { [definition.id]: config } },
        },
      });
      return openMobileReplicaProvider(
        registry,
        { sourceId: library.source, epoch: library.epoch, providerId: definition.id },
        new AbortController().signal,
        check,
        undefined,
        credentials(actor)
      );
    };
    const provider =
      actor === "phone"
        ? await mobile()
        : await sessions.openReplica(1, definition.id, config, library);
    providers.push(provider);
    return provider;
  };
  const files = (pattern: string) => {
    const db = new Database(join(data, "index.db"), { readonly: true });
    try {
      return db
        .prepare("SELECT blob FROM objects WHERE namespace=? AND key GLOB ? ORDER BY size DESC")
        .pluck()
        .all(shared ? "ordinary" : "dedicated", pattern)
        .map(path => join(data, "blobs", String(path)));
    } finally {
      db.close();
    }
  };
  const control = async (command: object) => {
    const response = await fetch(url + "__control", {
      method: "POST",
      body: JSON.stringify(command),
    });
    if (!response.ok) throw new Error("本地 Worker 验收端口不可用 " + response.status);
    return response.json();
  };
  const blobs = async (pattern: string): Promise<string[]> => {
    if (!worker) return files(pattern);
    // Durable Object 限制 GLOB 长度，资料库前缀用键索引，只匹配短后缀。
    const [prefix] = pattern.split("*", 1);
    const rows: { blob_key: string }[] = await control({
      action: "sql",
      sql: "SELECT blob_key FROM objects WHERE namespace=? AND key>=? AND key<? AND substr(key,?) GLOB ? ORDER BY size DESC",
      params: [
        "ordinary",
        prefix,
        prefix + "\uffff",
        prefix.length + 1,
        pattern.slice(prefix.length),
      ],
    });
    return rows.map(row => row.blob_key);
  };
  const readBlob = async (name: string) => {
    if (!worker) return readFileSync(name);
    const body = await (await worker.getR2Bucket("BLOBS")).get(name);
    if (!body) throw new Error("R2 原件不存在");
    return Buffer.from(await body.arrayBuffer());
  };
  const writeBlob = async (name: string, bytes: Buffer) => {
    if (!worker) return writeFileSync(name, bytes);
    await (await worker.getR2Bucket("BLOBS")).put(name, bytes);
  };
  const verifyWorkerGarbage = async (removed: string[], retained: string[] = []) => {
    if (!worker) return;
    const bucket = await worker.getR2Bucket("BLOBS");
    await control({ action: "alarm" });
    for (const name of removed) expect(await bucket.head(name)).toBeNull();
    for (const name of retained) expect(await bucket.head(name)).not.toBeNull();
  };
  const holdWorkerRead = async (key: string) => {
    if (!worker) return;
    const read: { lease: string; blob_key: string } = await control({
      action: "acquire",
      namespace: "ordinary",
      key,
    });
    const bytes = await readBlob(read.blob_key);
    return async (removed: string[]) => {
      expect(removed).toContain(read.blob_key);
      await control({ action: "alarm" });
      expect((await readBlob(read.blob_key)).equals(bytes)).toBe(true);
      await control({ action: "failGarbage", enabled: true });
      await control({ action: "release", lease: read.lease });
      await control({ action: "alarm" });
      expect((await readBlob(read.blob_key)).equals(bytes)).toBe(true);
      await control({ action: "failGarbage", enabled: false });
      await verifyWorkerGarbage(removed);
    };
  };
  await start(versions ? "old" : "disabled");
  return {
    connect,
    start,
    files,
    blobs,
    readBlob,
    writeBlob,
    holdWorkerRead,
    verifyWorkerGarbage,
    network,
    rotateBearer() {
      ordinary = randomUUID();
    },
  };
}
