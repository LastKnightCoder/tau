// @vitest-environment node
import { setImmediate as yieldTask } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { readReplicaArchive } from "@tau/database-replication/archive-coordinator";
import { inspectReplicaArchiveSource } from "@tau/database-replication/archive-inspection";
import { PluginReplicaProvider } from "@tau/database-replication/plugin-provider";
import { ReplicaProviderSession } from "@tau/database-replication/provider-session";
import {
  AutomaticReplicaSync,
  libraryObjectRoot,
  type ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { startArchiveProvider, type ArchiveBackend } from "./archive-provider-fixture";
import { namespace, peer } from "./fixture";

vi.mock("electron", () => ({ app: { getVersion: () => "0.79.1" } }));
const backends: ArchiveBackend[] = [];
if (process.env.TAU_CLOUDFLARE_ARCHIVE === "1") backends.push("Cloudflare");
if (process.env.TAU_ARCHIVE_PROVIDER === "1") backends.push("Go");

it.runIf(backends.length > 0).for(backends)(
  "%s · 服务和插件可分步升级，协商后回到前台和定时同步只需一次请求",
  { timeout: 90000 },
  async (backend, { onTestFinished }) => {
    const actor = backend === "Cloudflare" ? "phone" : "desktop";
    const store = await peer(undefined, ":memory:", actor, {
      driver: actor === "phone" ? (await WasmReplicaRuntime.create()).open() : undefined,
      storeOptions: { protocolEpoch: 1, compatibleReadEpochs: [] },
    });
    onTestFinished(() => store.close());
    const scope = {
      ...namespace,
      checkpoint: store.publicationCheckpointHeader().id,
      profile: store.profile.hash,
      protocolEpoch: 1,
      schemaRevision: 1,
    };
    const checkpoint = store.checkpoint();
    const server = await startArchiveProvider(scope, onTestFinished, "released", backend);
    const first = await server.connect(actor, true);
    store.write(db => db.exec("INSERT INTO notes(title,body) VALUES('first','old')"));
    const seed = new AutomaticReplicaSync(store, first, 1, 60_000);
    try {
      await seed.start();
      await yieldTask();
      await vi.waitFor(() => expect(seed.status.archivePreparation).toBeUndefined(), {
        timeout: 10000,
      });
      await seed.flush();
      expect((await readReplicaArchive(first, scope))?.members).toEqual([actor]);
    } finally {
      await seed.stop();
    }
    const requests: string[] = [];
    server.network.observe = operation => requests.push(operation);
    const exercise = async (oldPlugin: boolean, combined: boolean) => {
      const raw = await server.connect(actor, oldPlugin);
      // 只控制连接状态，所有 HTTP 经真实插件、宿主、设备凭据和本机隔离服务。
      const watch: ReplicaObjectProvider["watch"] = (_prefix, _notify, state) => {
        state?.("connected");
        return () => undefined;
      };
      const provider = new ReplicaProviderSession(async () => Object.assign(raw, { watch }));
      let inspections = 0;
      const round = new AutomaticReplicaSync(
        store,
        provider,
        1,
        60_000,
        undefined,
        undefined,
        undefined,
        undefined,
        async () => "idle" as const,
        undefined,
        undefined,
        undefined,
        "idle",
        {
          scope,
          async inspect(state) {
            inspections++;
            return inspectReplicaArchiveSource(store, state);
          },
          async build() {
            throw new Error("未到归档阈值");
          },
          async resume() {
            throw new Error("没有新归档");
          },
        }
      );
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      try {
        await round.start();
        await vi.waitFor(() => expect(inspections).toBeGreaterThan(0), { timeout: 5000 });
        await yieldTask();
        expect(round.status.watchState).toBe("connected");
        const assertCheck = () => {
          if (combined) expect(requests).toEqual(["check"]);
          else {
            expect(requests).not.toContain("check");
            expect(requests).toEqual(expect.arrayContaining(["status", "/v1/changes", "read"]));
          }
        };
        requests.length = 0;
        vi.setSystemTime(Date.now() + 60_000);
        await round.foreground();
        expect(round.status.phase).toBe("idle");
        await yieldTask();
        assertCheck();
        if (combined) {
          requests.length = 0;
          const checked = round.status.lastCheckedAt;
          await vi.advanceTimersByTimeAsync(60_000);
          await vi.waitFor(() => expect(round.status.lastCheckedAt).not.toBe(checked));
          await yieldTask();
          expect(round.status.recentRounds?.[0]?.trigger).toBe("poll");
          assertCheck();

          // 对端发来新事件时，合并检查不得把非空的第一页当作已接收目录。
          const other = await peer(checkpoint, ":memory:", "new", {
            storeOptions: { protocolEpoch: 1, compatibleReadEpochs: [] },
          });
          onTestFinished(() => other.close());
          const fresh = await server.connect("new");
          await fresh.archive?.({ command: "register", scope, actor: "new" });
          const sending = new AutomaticReplicaSync(other, fresh, 1, 60_000);
          try {
            await sending.start();
            expect(other.logicalRows()).toEqual(store.logicalRows());
            other.write(db => db.exec("UPDATE notes SET body='fresh'"));
            await sending.syncNow();
          } finally {
            await sending.stop();
          }
          requests.length = 0;
          vi.setSystemTime(Date.now() + 60_000);
          await round.foreground();
          // 收件可能唤醒后续轮次。首轮沿用单页目录，但仍独立读取正式归档。
          expect(requests.slice(0, requests.indexOf("read") + 1)).toEqual(["check", "read"]);
          expect(store.driver.db.prepare("SELECT body FROM notes").pluck().all()).toEqual([
            "fresh",
          ]);
        }
      } finally {
        await round.stop();
        await provider.close();
        vi.useRealTimers();
      }
    };
    await exercise(false, false);
    await server.start();
    await exercise(true, false);
    await exercise(false, true);
    store.assertOriginalReplay();
  }
);

it("合并检查核验设备与资料库，普通写入沿用本库目录，删除、过期和分页回到常规路径", async () => {
  const root = libraryObjectRoot(namespace.source, namespace.epoch);
  const scope = {
    ...namespace,
    profile: "b".repeat(64),
    protocolEpoch: 1,
    schemaRevision: 1,
    checkpoint: "checkpoint",
  };
  const actor = "phone",
    target = "a".repeat(64);
  const head = {
    ...scope,
    target,
    members: [actor],
    covered: {},
    revision: 1,
    since: 1,
    parent: scope.checkpoint,
  };
  const batch = { cursor: "next", changes: [] };
  let reply: unknown = { active: true, head, batch };
  const open = (watch: boolean) =>
    new PluginReplicaProvider(
      root,
      async (method, [input]) => {
        if (method === "bindArchiveDevice") return true;
        if (method === "listChanges") return { cursor: "before", changes: [] };
        if (method === "listFiles") return [];
        if (method !== "archive" || !input || typeof input !== "object") throw new Error(method);
        switch (Reflect.get(input, "command")) {
          case "capability":
            return { archive: 1, automatic: true, target, deviceScope: "unit", roundCheck: 1 };
          case "status":
            return { active: true };
          case "check":
            return reply;
          default:
            throw new Error("本次不应写入");
        }
      },
      async () => undefined,
      undefined,
      undefined,
      { archive: true, archiveDevice: true, listChanges: true, watch },
      () => () => undefined,
      { pluginId: "loopback", config: {} },
      async () => "e".repeat(64)
    ).negotiateArchive();
  const ordinary = await open(false);
  const provider = await open(true);
  try {
    await provider.prepareArchiveActor?.(actor);
    const indexScope = "unit";
    const receipt = await provider.index?.(indexScope);
    if (!receipt || !provider.checkRound) throw new Error("实时通道未建立");
    const input = { actor, scope, indexScope, receipt };
    await ordinary.prepareArchiveActor?.(actor);
    expect(await ordinary.checkRound?.(input)).toBeUndefined();
    expect(await provider.checkRound(input)).toMatchObject({ cursor: "next", head });
    expect(await provider.checkRound({ ...input, indexScope: "other" })).toBeUndefined();
    const changed = root + "item";
    const page = {
      ...batch,
      changes: [
        { type: "put", path: changed },
        { type: "put", path: "other/item" },
      ],
    };
    reply = { active: true, head, batch: page };
    expect(await provider.checkRound(input)).toMatchObject({ cursor: "next", names: [changed] });
    reply = { active: true, head, batch: { ...page, cursor: receipt.cursor } };
    await expect(provider.checkRound(input)).rejects.toThrow();
    for (const page of [
      { ...batch, resetRequired: true },
      { ...batch, changes: [{ type: "delete", path: root + "item" }] },
      { ...batch, hasMore: true, changes: [{ type: "put", path: root + "item" }] },
    ]) {
      reply = { active: true, head, batch: page };
      expect(await provider.checkRound(input)).toBeUndefined();
    }
    for (const wrong of [
      { target: "c".repeat(64) },
      { epoch: "other" },
      { members: ["stranger"] },
    ]) {
      reply = { active: true, head: { ...head, ...wrong }, batch };
      await expect(provider.checkRound(input)).rejects.toThrow();
    }
    reply = { active: true, head, batch: { cursor: "next" } };
    await expect(provider.checkRound(input)).rejects.toThrow();
    for (const invalid of [{ active: true, retired: "false", head, batch }, { retired: true }]) {
      reply = invalid;
      await expect(provider.checkRound(input)).rejects.toThrow("REPLICA_ARCHIVE_INVALID");
    }
    reply = { active: true, retired: true };
    await expect(provider.checkRound(input)).rejects.toThrow("REPLICA_DEVICE_RETIRED");
  } finally {
    await ordinary.close();
    await provider.close();
  }
});
