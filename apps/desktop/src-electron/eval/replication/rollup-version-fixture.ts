import { build } from "esbuild";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { vi } from "vitest";

const root = resolve(__dirname, "../../../../..");
const serverCommit = "8a4caafd4275563b5c69b21ebbf5ae1ed773e368";
const requireFromDesktop = createRequire(join(root, "apps/desktop/package.json"));
const releases = {
  desktop: "v0.78.2",
  phone: "mobile-v0.13.1",
  releasedDesktop: "v0.78.4",
  releasedPhone: "mobile-v0.13.3",
  patched: "17cdaab171521548751d47579885819d7913c647",
};
export type Version = keyof typeof releases | "next";
export type Engine = Pick<
  typeof import("@tau/database-replication/transport"),
  "AutomaticReplicaSync" | "libraryObjectRoot" | "bytesHash"
> &
  Pick<typeof import("@tau/database-replication/plugin-provider"), "PluginReplicaProvider"> &
  Pick<typeof import("@tau/database-replication/store"), "ReplicaStore"> &
  Pick<
    typeof import("@tau/database-replication/rollup-maintenance"),
    "buildVerifiedReplicaRollup" | "ReplicaRollupMaintenance"
  > &
  Pick<typeof import("@tau/database-replication/rollup-receive"), "receiveReplicaRollup"> &
  Pick<typeof import("@tau/database-replication/rollup-installation"), "replicaRollupBarrier"> &
  Pick<
    typeof import("@tau/database-replication/rollup-transfer"),
    "readReplicaRollup" | "replicaRollupObjectRoot"
  > &
  Pick<typeof import("@tau/database-replication/rollup-import"), "importReplicaRollup"> &
  Pick<typeof import("@tau/database-replication/wasm"), "WasmReplicaRuntime"> &
  Pick<typeof import("../../main/modules/database-replication/driver"), "ReplicaDriver"> &
  Pick<
    typeof import("../../main/modules/database-replication/rollup-snapshot"),
    "openDesktopReplicaRollupSnapshot"
  >;

// 独立打包发行源码，避免 monorepo 别名把旧版悄悄解析到当前实现。
export async function loadEngine(directory: string, version: Version): Promise<Engine> {
  const source = version === "next" ? root : join(directory, version);
  if (version !== "next") {
    if (version !== "patched") {
      const commit = execFileSync("git", ["rev-parse", releases[version] + "^{}"], {
        cwd: root,
        encoding: "utf8",
      }).trim();
      const expected = {
        desktop: "090652cda3787a41f7debf7ff94c7abdd0a90f31",
        phone: "0b3ca6bd8d21744b7665f49525104413dc851865",
        releasedDesktop: "f0541da7a1882c1b191b708b04b2680b8f769d4e",
        releasedPhone: "f0541da7a1882c1b191b708b04b2680b8f769d4e",
      };
      assert.equal(commit, expected[version]);
    }
    mkdirSync(source);
    const archive = execFileSync(
      "git",
      [
        "archive",
        releases[version],
        "packages",
        "apps/desktop/src-electron/main",
        "apps/desktop/shared",
        "apps/desktop/tsconfig.json",
      ],
      { cwd: root, maxBuffer: 96 * 1024 * 1024 }
    );
    execFileSync("tar", ["-xf", "-", "-C", source], { input: archive });
    // 真机热修版只覆盖了这六个文件，其余代码沿用手机原安装包。
    if (version === "patched") {
      const paths = [
        "cascade-install",
        "diagnostics",
        "driver",
        "feedback",
        "planned-endpoint",
        "wasm",
      ].map(name => "packages/database-replication/src/" + name + ".ts");
      const patch = execFileSync(
        "git",
        ["archive", "842272c09cf227f5ece532ae72a57e40b5ab463e", ...paths],
        { cwd: root }
      );
      execFileSync("tar", ["-xf", "-", "-C", source], { input: patch });
    }
    mkdirSync(join(source, "node_modules"));
    symlinkSync(join(source, "packages"), join(source, "node_modules/@tau"), "junction");
  }
  if (version === "next")
    await build({
      entryPoints: [join(root, "apps/desktop/src-electron/main/workers/replica-backup.worker.ts")],
      outfile: join(directory, "replica-backup-worker.js"),
      platform: "node",
      bundle: true,
      format: "cjs",
      external: ["better-sqlite3"],
      logOverride: { "empty-import-meta": "silent" },
    });
  const outfile = join(directory, version + ".cjs");
  const result = await build({
    absWorkingDir: source,
    platform: "node",
    bundle: true,
    format: "cjs",
    metafile: true,
    outfile,
    stdin: {
      loader: "ts",
      resolveDir: join(source, "apps/desktop"),
      contents: `
     export {AutomaticReplicaSync,libraryObjectRoot,bytesHash} from "@tau/database-replication/transport";
     export {PluginReplicaProvider} from "@tau/database-replication/plugin-provider";
     export {ReplicaStore} from "@tau/database-replication/store";
     export {WasmReplicaRuntime} from "@tau/database-replication/wasm";
     export {buildVerifiedReplicaRollup,ReplicaRollupMaintenance} from "@tau/database-replication/rollup-maintenance";
     export {receiveReplicaRollup} from "@tau/database-replication/rollup-receive";
     export {readReplicaRollup,replicaRollupObjectRoot} from "@tau/database-replication/rollup-transfer";
     export {replicaRollupBarrier} from "@tau/database-replication/rollup-installation";
     export {importReplicaRollup} from "@tau/database-replication/rollup-import";
     export {ReplicaDriver} from "./src-electron/main/modules/database-replication/driver";
     export {openDesktopReplicaRollupSnapshot} from "./src-electron/main/modules/database-replication/rollup-snapshot";
   `,
    },
    nodePaths: [
      "database-replication",
      "db-schema",
      "collaboration",
      "database",
      "shared",
      "i18n",
    ].map(p => join(root, "packages", p, "node_modules")),
    alias: { "@sqlite.org/sqlite-wasm": join(directory, "node_modules/wasm.cjs") },
    external: ["better-sqlite3", "electron", "electron-log", "sqlite-vec"],
    loader: { ".sql": "text" },
    logOverride: { "empty-import-meta": "silent" },
  });
  const inputs = Object.keys(result.metafile.inputs);
  for (const name of ["transport", "rollup-receive", "store", "rollup-maintenance", "wasm"])
    assert(inputs.includes("packages/database-replication/src/" + name + ".ts"), name);
  for (const path of inputs)
    assert(!path.startsWith("../") || path.includes("node_modules/"), path);
  return requireFromDesktop(outfile);
}

export function bindVersionModules(directory: string) {
  const modules = join(directory, "node_modules");
  mkdirSync(modules);
  symlinkSync(
    join(root, "apps/desktop/node_modules/better-sqlite3"),
    join(modules, "better-sqlite3"),
    "junction"
  );
  writeFileSync(
    join(directory, "node_modules/wasm.cjs"),
    'module.exports = require("node:module").createRequire(' +
      JSON.stringify(join(root, "packages/database-replication/package.json")) +
      ')("@sqlite.org/sqlite-wasm").default'
  );
}

export async function startVersionServer(directory: string) {
  bindVersionModules(directory);
  const plugin = join(directory, "plugin");
  mkdirSync(plugin);
  const archive = execFileSync("git", ["archive", serverCommit, "server", "src"], {
    cwd: join(root, "plugins/tau-plugin-sync-server"),
  });
  execFileSync("tar", ["-xf", "-", "-C", plugin], { input: archive });
  const outfile = join(directory, "plugin.cjs");
  await build({
    entryPoints: [join(plugin, "src/sync.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
  });
  const { createSyncServerProvider } = requireFromDesktop(outfile) as {
    createSyncServerProvider: (config: unknown, fetcher: typeof fetch) => object;
  };
  const binary = join(directory, "server");
  execFileSync("go", ["build", "-o", binary, "./cmd/tau-sync-server"], {
    cwd: join(plugin, "server"),
    env: { ...process.env, CGO_ENABLED: "0" },
  });
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const addr = listener.address();
  assert(addr && typeof addr !== "string");
  await new Promise<void>(resolve => listener.close(() => resolve()));
  const host = "127.0.0.1:" + addr.port;
  const url = "http://" + host + "/";
  const token = randomBytes(32).toString("hex");
  const server = spawn(binary, [], {
    stdio: "ignore",
    env: {
      ...process.env,
      TAU_SYNC_ADDR: host,
      TAU_SYNC_TOKEN: token,
      TAU_SYNC_TOKENS: "",
      TAU_SYNC_NAMESPACE: "default",
      TAU_SYNC_DATA_DIR: join(directory, "storage"),
      TAU_SYNC_RATE_LIMIT: "100000",
    },
  });
  async function stop() {
    if (server.exitCode === null && !server.signalCode) {
      const done = once(server, "exit");
      server.kill("SIGTERM");
      await done;
    }
  }
  try {
    await vi.waitFor(async () => assert.equal((await fetch(url + "readyz")).status, 200), {
      timeout: 12000,
    });
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    stop,
    client() {
      const config = { url, token, namespace: "default" };
      const remote = createSyncServerProvider(config, fetch);
      const transfers: { method: string; name: string }[] = [];
      const call = async (method: string, args: unknown[]) => {
        if (typeof args[0] === "string" && (method === "downloadFile" || method === "fileExists"))
          transfers.push({ method, name: args[0] });
        return Reflect.apply(Reflect.get(remote, method), remote, args) as Promise<unknown>;
      };
      return {
        transfers,
        provider(engine: Engine, scope: { source: string; epoch: string }, indexed = true) {
          return new engine.PluginReplicaProvider(
            engine.libraryObjectRoot(scope.source, scope.epoch),
            call,
            async () => undefined,
            undefined,
            undefined,
            {
              deleteObjects: true,
              listChanges: indexed,
              proveObject: indexed,
              proveObjects: indexed,
            },
            undefined,
            { pluginId: "tau.sync-server", config }
          );
        },
      };
    },
  };
}
