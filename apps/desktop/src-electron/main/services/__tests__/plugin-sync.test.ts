// @vitest-environment node
import { expect, it, vi } from "vitest";
import type { SyncProvider, SyncProviderDefinition, SyncWatchCallbacks } from "@tau/plugins/sync";
import { PluginHost, createMemoryStorage } from "@tau/plugins/host";
import { RendererSyncRegistry } from "../../../../src/app/plugins/sync-registry";
vi.mock("electron", () => ({
  app: { getVersion: () => "0.59.0" },
  webContents: { fromId: () => ({ isDestroyed: () => false, once: vi.fn(), on: vi.fn() }) },
}));
import {
  PluginSyncSessions,
  markSyncRendererReady,
  releaseSyncRenderer,
  syncRendererWorkspace,
  waitForSyncRenderer,
} from "../plugin-sync";
import { libraryObjectRoot } from "@tau/database-replication/transport";
const provider = (): SyncProvider => ({
  uploadFile: async () => true,
  downloadFile: async () => new Uint8Array([1]),
  fileExists: async () => false,
  createFileIfAbsent: async () => true,
  listFiles: async () => [],
});
async function fixture(create: SyncProviderDefinition["create"] = provider) {
  const registry = new RendererSyncRegistry();
  const host = new PluginHost({
    workspaceId: "test",
    storage: createMemoryStorage(),
    sync: registry,
  });
  host.registerTrusted({
    id: "test.sync",
    name: "test",
    version: "1.0.0",
    apiVersion: 1,
    create: () => ({
      activate(context) {
        context.sync.register({ id: context.pluginId, name: "test", create });
      },
    }),
  });
  await host.enable("test.sync");
  const send = vi.fn((_owner: number, request: Parameters<typeof registry.execute>[0]) =>
    registry.execute(request)
  );
  const sessions = new PluginSyncSessions(async () => {}, send);
  return { registry, host, sessions, send };
}

it("实时事件只交付原窗口的有效订阅，退订和会话关闭立即拒绝迟到通知", async () => {
  let callbacks!: SyncWatchCallbacks;
  const { registry, host, sessions, send } = await fixture(() => ({
    ...provider(),
    watch(value) {
      callbacks = value;
      return { close() {} };
    },
  }));
  const detach = registry.onEvent(event => sessions.acceptEvent(10, event));
  const active = await sessions.openReplica(
    10,
    "test.sync",
    {},
    { source: "watch-source", epoch: "watch-epoch" }
  );
  let changes = 0;
  const stop = active.watch!(active.root, () => changes++);
  try {
    await vi.waitFor(() => expect(callbacks).toBeDefined());
    const request = send.mock.calls
      .map(([, request]) => request)
      .find(request => request.kind === "watch")!;
    if (request.kind !== "watch") throw new Error("watch request missing");
    const event = {
      session: request.session,
      subscription: request.subscription,
      type: "change" as const,
    };
    sessions.acceptEvent(11, event);
    sessions.acceptEvent(10, { ...event, subscription: "other-subscription" });
    expect(changes).toBe(0);
    callbacks.onChange();
    expect(changes).toBe(1);
    stop();
    sessions.acceptEvent(10, event);
    callbacks.onChange();
    expect(changes).toBe(1);
    await active.close();
    sessions.acceptEvent(10, event);
    expect(changes).toBe(1);
  } finally {
    stop();
    detach();
    await active.close();
    await host.dispose();
  }
});
it("主进程只登记与转发，提供方由渲染注册表创建；会话按窗口归属", async () => {
  const create = vi.fn<SyncProviderDefinition["create"]>(provider),
    { sessions, host, send } = await fixture(create);
  const id = await sessions.begin(10, "test.sync", { bucket: "a" });
  expect(create).toHaveBeenCalledTimes(1);
  const [config, scopedFetch] = create.mock.calls[0];
  expect(config).toEqual({ bucket: "a" });
  expect(scopedFetch).toBeUndefined();
  expect(send).toHaveBeenCalledWith(10, {
    kind: "open",
    session: id,
    pluginId: "test.sync",
    config: { bucket: "a" },
  });
  expect(await sessions.call(10, id, "uploadFile", ["file", new Uint8Array([1])])).toBe(true);
  await expect(sessions.call(11, id, "fileExists", ["file"])).rejects.toThrow("不属于");
  await expect(sessions.call(10, id, "fileExists", [1])).rejects.toThrow("文件名");
  await sessions.end(10, id);
  await expect(sessions.call(10, id, "fileExists", ["file"])).rejects.toThrow("结束");
  await host.dispose();
});
it("结束等待渲染端在途操作，期间不允许停用或更新", async () => {
  let finish!: () => void;
  const { sessions, host } = await fixture(() => ({
    ...provider(),
    uploadFile: () =>
      new Promise(resolve => {
        finish = () => resolve(true);
      }),
  }));
  const id = await sessions.begin(10, "test.sync", {});
  const write = sessions.call(10, id, "uploadFile", ["a", new Uint8Array()]);
  await Promise.resolve();
  const closing = sessions.end(10, id);
  await expect(sessions.protect("test.sync", async () => true)).rejects.toThrow("同步任务");
  finish();
  await write;
  await closing;
  expect(await sessions.protect("test.sync", async () => true)).toBe(true);
  await host.dispose();
});
it("窗口失效后不再调用插件，停用后不能创建新提供方", async () => {
  const { sessions, host } = await fixture();
  const id = await sessions.begin(10, "test.sync", {});
  sessions.releaseOwner(10);
  await expect(sessions.call(10, id, "fileExists", ["a"])).rejects.toThrow("结束");
  await host.disable("test.sync");
  await expect(sessions.begin(10, "test.sync", {})).rejects.toThrow("未在当前窗口启用");
  expect(sessions.busy).toBe(false);
  await host.dispose();
});

it("提供方创建期间切库拒绝旧归属，原窗口释放后重新登记不会接纳旧会话", async () => {
  let created = 0;
  const { host, registry } = await fixture(() => {
    created++;
    return provider();
  });
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let current = true;
  const sessions = new PluginSyncSessions(
    async () => {
      entered.resolve();
      await release.promise;
    },
    (_owner, request) => registry.execute(request)
  );
  const opening = sessions.openReplica(
    10,
    "test.sync",
    {},
    { source: "a", epoch: "e" },
    () => current
  );
  const rejected = expect(opening).rejects.toMatchObject({ name: "AbortError" });
  await entered.promise;
  current = false;
  release.resolve();
  await rejected;
  expect(created).toBe(0);
  expect(sessions.busy).toBe(false);
  current = true;
  const active = await sessions.openReplica(
    10,
    "test.sync",
    {},
    { source: "a", epoch: "e" },
    () => current
  );
  sessions.releaseOwner(10);
  await expect(active.list(active.root)).rejects.toMatchObject({ name: "AbortError" });
  expect(sessions.busy).toBe(false);
  await active.close();
  await host.dispose();
});

it("复制在渲染桥就绪前不创建悬空任务，就绪后沿原提供方交换字节", async () => {
  const objects = new Map<string, Uint8Array>();
  const { host, registry } = await fixture(() => ({
    ...provider(),
    async createFileIfAbsent(name, bytes) {
      if (objects.has(name)) return false;
      objects.set(name, new Uint8Array(bytes));
      return true;
    },
    async fileExists(name) {
      return objects.has(name);
    },
    async downloadFile(name) {
      const value = objects.get(name);
      if (!value) throw new Error("missing fixture object");
      return new Uint8Array(value);
    },
  }));
  let ready = false;
  const sessions = new PluginSyncSessions(
    async () => undefined,
    (_owner, request) => registry.execute(request),
    () => {
      if (!ready) throw new Error("renderer not ready");
    }
  );
  const namespace = { source: "ready-library", epoch: "ready-epoch" };
  try {
    await expect(sessions.openReplica(10, "test.sync", {}, namespace)).rejects.toThrow(
      "renderer not ready"
    );
    expect(sessions.busy).toBe(false);
    expect(objects.size).toBe(0);
    ready = true;
    const session = await sessions.openReplica(10, "test.sync", {}, namespace);
    const name = libraryObjectRoot(namespace.source, namespace.epoch) + "fixture.bin";
    await session.putImmutable(name, new Uint8Array([3, 4]));
    expect(await session.get(name)).toEqual(new Uint8Array([3, 4]));
    ready = false;
    await session.close();
    await expect(sessions.openReplica(10, "test.sync", {}, namespace)).rejects.toThrow(
      "renderer not ready"
    );
    expect(sessions.busy).toBe(false);
  } finally {
    await host.dispose();
  }
});

it("配对切库等待同库插件和连接先后就绪，暂停后拒绝迟到的窗口", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const listeners = new Set<() => void>();
  let connected = false;
  const wait = () =>
    waitForSyncRenderer(
      () => (connected && syncRendererWorkspace(10) === "paired.db" ? 10 : undefined),
      controller.signal,
      notify => {
        listeners.add(notify);
        return () => listeners.delete(notify);
      }
    );
  try {
    // 配对后完整插件初始化常常超过原来的两秒。
    const pending = wait();
    markSyncRendererReady(10, "old.db");
    await vi.advanceTimersByTimeAsync(5000);
    markSyncRendererReady(10, "paired.db");
    connected = true;
    for (const listener of listeners) listener();
    await expect(pending).resolves.toBe(10);
    expect(listeners.size).toBe(0);

    releaseSyncRenderer(10);
    const next = wait();
    markSyncRendererReady(10, "old.db");
    markSyncRendererReady(10, "paired.db");
    await expect(next).resolves.toBe(10);

    releaseSyncRenderer(10);
    const cancelled = wait();
    controller.abort();
    markSyncRendererReady(10, "paired.db");
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    expect(listeners.size).toBe(0);
  } finally {
    releaseSyncRenderer(10);
    vi.useRealTimers();
  }
});
