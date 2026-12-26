import { build } from "esbuild";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
import type { ReplicaArchiveScope } from "@tau/database-replication/archive-coordinator";
import { bindVersionModules, loadEngine } from "./rollup-version-fixture";
import type { PluginReplicaProvider } from "@tau/database-replication/plugin-provider";

const check = () => undefined;
const plugin = resolve(__dirname, "../../../../../plugins/tau-plugin-sync-server");
type Cleanup = (fn: () => Promise<void>) => void;

export async function releasedArchiveEngine(onTestFinished: Cleanup) {
  const directory = mkdtempSync(join(tmpdir(), "tau-archive-released-"));
  onTestFinished(async () => rmSync(directory, { recursive: true, force: true }));
  bindVersionModules(directory);
  // 这两个发布标签指向同一份引擎，分别用原生驱动和 WASM 打开。
  return loadEngine(directory, "releasedDesktop");
}

export async function startArchiveProvider(
  scope: ReplicaArchiveScope,
  onTestFinished: Cleanup,
  versions: boolean | "shared" = false
) {
  const directory = mkdtempSync(join(tmpdir(), "tau-archive-provider-"));
  const data = join(directory, "data");
  const shared = versions === "shared";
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
        shared
          ? "c49aea23a77c5c2b42444f8cfce76ed1152084a7"
          : "cdaa714c007ca23ac38404cffc90b05e7b41e892",
        "src",
        "server",
        "manifest.json",
      ],
      { cwd: plugin, maxBuffer: 32 * 1024 * 1024 }
    );
    execFileSync("tar", ["-xf", "-", "-C", old], { input: archive });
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
    dropped: false,
    probedWithDevice: false,
    commands: [] as string[],
    repairRequested: false,
    writes: 0,
  };
  const tracked: typeof fetch = async (input, init) => {
    const endpoint = new URL(String(input));
    const control =
      endpoint.pathname === "/v1/archive" && typeof init?.body === "string"
        ? JSON.parse(init.body)
        : undefined;
    if (control) {
      network.commands.push(control.command);
      if (control.command === "capability" && new Headers(init?.headers).has("X-Tau-Device"))
        network.probedWithDevice = true;
    }
    if (init?.method === "PUT") network.writes++;
    const response = await fetch(input, init);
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
  await start(versions ? "old" : "disabled");
  return {
    connect,
    start,
    files,
    network,
    rotateBearer() {
      ordinary = randomUUID();
    },
  };
}
