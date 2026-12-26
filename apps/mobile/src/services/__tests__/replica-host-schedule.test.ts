// @vitest-environment node
import { Channel } from "@tauri-apps/api/core";
import { mockIPC } from "@tauri-apps/api/mocks";
import { bindMobileReplicaWork } from "../replica-work";
import { afterEach, expect, it, vi } from "vitest";
import { MobileReplicaHost } from "../replica-host";
import { peer } from "../../../../desktop/src-electron/eval/replication/fixture";
import { replicaDeviceUnregistered } from "@tau/database-replication/progress";
import { bytesHash } from "@tau/database-replication/transport";

const planning = vi.hoisted(() => ({ open: vi.fn(), prepareOffline: vi.fn() }));
vi.mock("../replica-worker/endpoint", () => ({
  createMobileReplicaWorker: planning.open,
  mobileReplicaArchive: () => undefined,
  prepareOfflineCaptures: planning.prepareOffline,
}));
import { defaultReplicaSyncConfiguration } from "@tau/database-replication/schedule";

afterEach(() => vi.useRealTimers());

it.each(["核验中", "已就绪", "核验超时"])("%s隐藏后按期限复用或释放规划", async phase => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  // Android 启动核验超过一分钟时，短暂隐藏曾导致排队正文每次都从头等待。
  let markEntered!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => {
    markEntered = resolve;
  });
  const waiting = new Promise<void>(resolve => {
    release = resolve;
  });
  const store = await peer();
  const objects = new Map<string, Uint8Array>();
  const compactions: string[] = [];
  let rejectSigning!: (error: Error) => void;
  const signing = new Promise<void>((_, reject) => {
    rejectSigning = reject;
  });
  let saving = false;
  let closed = false;
  let online = false;
  planning.open
    .mockImplementationOnce(async () => {
      markEntered();
      await waiting;
      return {
        endpoint: store,
        async flushPageReceipt(reason: string) {
          if (reason === "suspend") {
            saving = true;
            await signing;
          }
        },
        get closed() {
          return closed;
        },
        async close() {
          closed = true;
        },
      };
    })
    .mockRejectedValue(new Error("unexpected cold open"));
  const host = new MobileReplicaHost(
    {
      scope: {
        database: "library",
        configuration: {
          sourceId: store.configuration.source,
          epoch: store.configuration.epoch,
          actor: store.configuration.actor,
          generation: "current",
          profileHash: store.profile.hash,
          tables: ["folders"],
        },
      },
      schemaRevision: 1,
      options: { policies: { folders: {} } },
      pendingLocal: async () => false,
      supportsBackground: () => true,
      async provider() {
        online = true;
        return {
          get: async name => objects.get(name),
          putImmutable: async (name, bytes) => {
            objects.set(name, bytes.slice());
          },
          list: async prefix => ({
            names: [...objects.keys()].filter(name => name.startsWith(prefix)),
          }),
          close: async () => {
            online = false;
          },
        };
      },
    },
    () => undefined,
    async command => {
      if (command === "replica_compact_batch") compactions.push(command);
      throw new Error("unexpected native request");
    }
  );
  try {
    vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
    const opening = host.resume();
    await entered;
    if (phase !== "已就绪") {
      const hidden = host.suspend();
      if (phase === "核验超时") await vi.advanceTimersByTimeAsync(61_000);
      release();
      await Promise.all([opening, hidden]);
    } else {
      release();
      await opening;
      expect(online).toBe(true);
      // 空闲时独立压缩连接曾使下次正文接收重新核验整库。
      await vi.advanceTimersByTimeAsync(180_000);
      expect(compactions).toEqual([]);
      await host.suspend();
      expect(saving).toBe(true);
    }
    expect(online).toBe(phase === "已就绪");
    if (phase === "核验超时") {
      expect(closed).toBe(true);
      return;
    }
    expect(closed).toBe(false);
    store.write(db => db.exec("INSERT INTO folders(title)VALUES('offline')"));
    const suffix = "/events/" + bytesHash(store.frames().at(-1)!) + ".bin";
    await vi.advanceTimersByTimeAsync(500);
    expect([...objects.keys()].some(name => name.endsWith(suffix))).toBe(phase === "已就绪");
    await host.resume();
    // 挂起时的签发晚于前台恢复失败，不能撤销恢复后重新确认的离线修改。
    if (saving) rejectSigning(new Error("REPLICA_PAGES_STALE"));
    await vi.advanceTimersByTimeAsync(0);
    expect(host.status.phase).not.toBe("error");
    expect([...objects.keys()].some(name => name.endsWith(suffix))).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(closed).toBe(false);
    await host.pause();
    expect(closed).toBe(true);
    expect(online).toBe(false);
  } finally {
    vi.unstubAllGlobals();
    await host.close();
    store.close();
  }
});
it.each(["REPLICA_CAPTURE_PENDING", "REPLICA_STORAGE_FULL"])(
  "冷启动 %s 解除后沿原登记自动上传，暂停会取消等待中的重开",
  async code => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const store = await peer();
    store.write(db => db.exec("INSERT INTO folders(title)VALUES('local before upgrade')"));
    const frame = store.frames().at(-1);
    if (!frame) throw new Error("缺少离线编辑");
    const event = "/events/" + bytesHash(frame) + ".bin";
    const remote = new Map<string, Uint8Array>();
    const busy = new Error(code);
    planning.open
      .mockRejectedValueOnce(busy)
      .mockRejectedValueOnce(busy)
      .mockResolvedValueOnce({
        endpoint: store,
        closed: false,
        close: async () => undefined,
        flushPageReceipt: async () => undefined,
      });
    const host = new MobileReplicaHost(
      {
        scope: {
          database: "library",
          configuration: {
            sourceId: store.configuration.source,
            epoch: store.configuration.epoch,
            actor: store.configuration.actor,
            generation: "existing",
            profileHash: store.profile.hash,
            tables: ["folders"],
          },
        },
        schemaRevision: 1,
        options: { policies: { folders: {} } },
        async provider() {
          return {
            get: async name => remote.get(name),
            putImmutable: async (name, bytes) => {
              remote.set(name, bytes.slice());
            },
            list: async prefix => ({
              names: [...remote.keys()].filter(name => name.startsWith(prefix)),
            }),
          };
        },
      },
      () => undefined
    );
    try {
      await host.resume();
      await host.pause();
      await vi.advanceTimersByTimeAsync(5000);
      expect(host.status.phase).toBe("stopped");
      await host.resume();
      expect(host.status.pendingLocal).toBe(true);
      if (code === "REPLICA_STORAGE_FULL") expect(host.status.phase).toBe("error");
      expect([...remote.keys()].some(name => name.endsWith(event))).toBe(false);
      await vi.advanceTimersByTimeAsync(5000);
      await vi.waitFor(() =>
        expect([...remote.keys()].some(name => name.endsWith(event))).toBe(true)
      );
    } finally {
      await host.close();
      store.close();
    }
  }
);

it("未登记旧设备停用网络、系统刷新和手动重配，仍保留本机新旧编辑", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const store = await peer();
  store.write(db => db.exec("INSERT INTO folders(title)VALUES('before')"));
  planning.open.mockResolvedValueOnce({
    endpoint: store,
    closed: false,
    close: async () => undefined,
    flushPageReceipt: async () => undefined,
  });
  let opened = 0,
    closed = 0,
    puts = 0;
  const host = new MobileReplicaHost(
    {
      scope: {
        database: "library",
        configuration: {
          sourceId: store.configuration.source,
          epoch: store.configuration.epoch,
          actor: store.configuration.actor,
          generation: "current",
          profileHash: store.profile.hash,
          tables: ["folders"],
        },
      },
      schemaRevision: 1,
      options: { policies: { folders: {} } },
      supportsBackground: () => true,
      rejoin: async () => {
        throw new Error("unexpected replacement");
      },
      provider: async () => {
        opened++;
        return {
          async prepareArchiveActor() {
            throw new Error(replicaDeviceUnregistered);
          },
          get: async () => undefined,
          list: async () => ({ names: [] }),
          putImmutable: async () => {
            puts++;
          },
          close: async () => {
            closed++;
          },
        };
      },
    },
    () => undefined
  );
  const view = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("document", view);
  try {
    await expect(host.resume()).rejects.toThrow("REPLICA_ARCHIVE_DEVICE_UNREGISTERED");
    await vi.waitFor(() => expect(closed).toBe(1));
    expect(host.systemWorkEnabled).toBe(false);
    expect(host.status.phase).toBe("error");
    expect(host.status.retryAt).toBeUndefined();
    view.visibilityState = "hidden";
    expect(await host.runSystemWork(true, 30000, new AbortController().signal, "work")).toBe(
      "stale"
    );
    view.visibilityState = "visible";
    store.write(db => db.exec("INSERT INTO folders(title)VALUES('after')"));
    await host.pause();
    await host.resume();
    await expect(host.syncNow()).rejects.toThrow("REPLICA_ARCHIVE_DEVICE_UNREGISTERED");
    await expect(host.rejoin("", () => undefined)).rejects.toThrow("REPLICA_PEER_UNAVAILABLE");
    await vi.advanceTimersByTimeAsync(60000);
    expect(host.status.error).toContain("REPLICA_ARCHIVE_DEVICE_UNREGISTERED");
    expect(opened).toBe(1);
    expect(puts).toBe(0);
    expect(store.driver.db.prepare("SELECT title FROM folders ORDER BY id").pluck().all()).toEqual([
      "before",
      "after",
    ]);
    expect(store.driver.db.prepare("SELECT count(*) FROM replica_outbox").pluck().get()).toBe(2n);
  } finally {
    await host.close();
    store.close();
    vi.unstubAllGlobals();
  }
});

it("关闭自动同步后本机整理不联网，切后台撤销在途整理，回来后仍保留待办与配置", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  let config = { ...defaultReplicaSyncConfiguration, autoSyncEnabled: false },
    pending = true,
    connects = 0;
  let active: AbortSignal | undefined;
  planning.prepareOffline
    .mockReset()
    .mockImplementationOnce(async () => {
      pending = false;
    })
    .mockImplementationOnce(async (_scope, _options, _check, signal: AbortSignal) => {
      active = signal;
      await new Promise<void>(resolve =>
        signal.addEventListener("abort", () => resolve(), { once: true })
      );
    });
  const host = new MobileReplicaHost(
    {
      scope: {
        database: "library",
        configuration: {
          sourceId: "source",
          generation: "generation",
          epoch: "epoch",
          actor: "actor",
          profileHash: "a".repeat(64),
          tables: ["entries"],
        },
      },
      schemaRevision: 1,
      options: { policies: { entries: {} } },
      supportsBackground: () => true,
      schedule: {
        async read() {
          return config;
        },
        async write(value) {
          config = { ...value };
          return config;
        },
      },
      async pendingLocal(scope) {
        expect(scope.configuration.generation).toBe("generation");
        return pending;
      },
      async provider() {
        connects++;
        throw new Error("disabled provider must stay unopened");
      },
    },
    () => undefined
  );
  try {
    await host.resume();
    expect(host.status).toMatchObject({ phase: "waiting", pendingLocal: true });
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(host.status).toMatchObject({ phase: "idle", pendingLocal: false });
    pending = true;
    await host.resume();
    host.localCommitted();
    await vi.runOnlyPendingTimersAsync();
    expect(active?.aborted).toBe(false);
    expect(connects).toBe(0);
    // 点击立即同步时仍在等资料库身份，回复到达时用户已经切走。
    vi.stubGlobal("document", { visibilityState: "hidden" });
    try {
      await host.suspend();
      expect(active?.aborted).toBe(true);
      await expect(host.syncNow()).rejects.toMatchObject({ name: "AbortError" });
      expect(host.status.phase).toBe("stopped");
    } finally {
      vi.unstubAllGlobals();
    }
    await host.resume();
    await host.writeSyncConfiguration({
      ...config,
      pollIntervalMs: 600_000,
      syncOnForeground: false,
      resourceDownloadMode: "idle-prefetch",
    });
    const restore = await host.pauseForOptimization();
    await host.resume();
    expect(host.status.phase).toBe("stopped");
    await expect(host.syncNow()).rejects.toThrow("SPACE_BUSY");
    await restore();
    expect(host.status).toMatchObject({ phase: "waiting", pendingLocal: true });
    await host.pause();
    await host.resume();
    expect(await host.readSyncConfiguration()).toEqual({
      ...defaultReplicaSyncConfiguration,
      autoSyncEnabled: false,
      pollIntervalMs: 600_000,
      syncOnForeground: false,
      resourceDownloadMode: "idle-prefetch",
    });
    expect(host.status).toMatchObject({ phase: "waiting", pendingLocal: true });
    pending = false;
    await host.refreshLocalStatus();
    expect(host.status).toMatchObject({ phase: "idle", pendingLocal: false });
    // 旧库可能没有排队的编辑，也没有可用的核验回执。断网恢复不能等提供方连接。
    vi.stubGlobal("navigator", { onLine: false });
    planning.prepareOffline.mockImplementationOnce(
      async (_scope, _options, _check, signal: AbortSignal) => {
        active = signal;
        await new Promise<void>(resolve =>
          signal.addEventListener("abort", () => resolve(), { once: true })
        );
      }
    );
    await host.writeSyncConfiguration({ ...config, autoSyncEnabled: true });
    await vi.runOnlyPendingTimersAsync();
    expect(active?.aborted).toBe(false);
    await host.pause();
    expect(active?.aborted).toBe(true);
    expect(connects).toBe(0);
  } finally {
    vi.unstubAllGlobals();
    await host.close();
  }
});

it("iOS 快切时只接受本次收尾到期通知，未确认编辑由下一次系统刷新补传", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const store = await peer();
  const view = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("document", view);
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("navigator", { platform: "MacIntel", maxTouchPoints: 5, userAgent: "Macintosh" });
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", {});
  const listeners = new Map<string, Channel<unknown>>();
  const drains: { owner: string; drain: string }[] = [];
  let completed: unknown;
  const outcomes = new Map<string, unknown>();
  mockIPC((command, args) => {
    if (args && "handler" in args && args.handler instanceof Channel)
      listeners.set(String(args.event), args.handler);
    if (command.endsWith("|configure") && args && "drain" in args && typeof args.drain === "string")
      drains.push({ owner: String(args.owner), drain: args.drain });
    if (command.endsWith("|claim")) return Date.now() + 25_000;
    if (command.endsWith("|finish") && args && "outcome" in args) {
      outcomes.set(String(args.id), args.outcome);
      completed = args.outcome;
    }
  });
  const remote = new Map<string, Uint8Array>();
  let waiting = false;
  let needsPreparation = false;
  let prepared = "";
  let notifyPreparation: () => void = () => undefined;
  const preparation = {
    subscribe(listener: () => void) {
      notifyPreparation = listener;
      return () => {
        notifyPreparation = () => undefined;
      };
    },
    pending: () => needsPreparation,
    async flush(check: () => void) {
      check();
      store.write(db => db.exec("INSERT INTO folders(title)VALUES('prepared')"));
      const frame = store.frames().at(-1);
      if (!frame) throw new Error("缺少正文变更");
      prepared = `/events/${bytesHash(frame)}.bin`;
      needsPreparation = false;
    },
  };
  planning.open.mockResolvedValue({
    endpoint: store,
    closed: false,
    close: async () => undefined,
    flushPageReceipt: async () => undefined,
  });
  const host = new MobileReplicaHost(
    {
      scope: {
        database: "library",
        configuration: {
          sourceId: store.configuration.source,
          epoch: store.configuration.epoch,
          actor: store.configuration.actor,
          generation: "current",
          profileHash: store.profile.hash,
          tables: ["folders"],
        },
      },
      schemaRevision: 1,
      options: { policies: { folders: {} } },
      preparation: () => preparation,
      supportsBackground: () => true,
      provider: async signal => ({
        get: async name => remote.get(name),
        putImmutable: async (name, bytes) => {
          if (name.includes("/events/") && !waiting) {
            waiting = true;
            await new Promise<void>(resolve =>
              signal.addEventListener("abort", () => resolve(), { once: true })
            );
            signal.throwIfAborted();
          }
          remote.set(name, bytes.slice());
        },
        list: async prefix => ({ names: [...remote.keys()].filter(key => key.startsWith(prefix)) }),
      }),
    },
    () => undefined
  );
  const stop = bindMobileReplicaWork(host);
  const show = (visible: boolean) => {
    view.visibilityState = visible ? "visible" : "hidden";
    view.dispatchEvent(new Event("visibilitychange"));
    return visible ? host.resume() : host.suspend();
  };
  try {
    await host.resume();
    drains.length = 0;
    needsPreparation = true;
    notifyPreparation();
    await vi.advanceTimersByTimeAsync(0);
    expect(drains.at(-1)).toMatchObject({ owner: expect.any(String), drain: expect.any(String) });
    drains.length = 0;
    needsPreparation = false;
    notifyPreparation();
    store.write(db => db.exec("INSERT INTO folders(title)VALUES('last edit')"));
    const frame = store.frames().at(-1);
    if (!frame) throw new Error("缺少本机编辑");
    const uploaded = () =>
      [...remote.keys()].some(name => name.endsWith(`/events/${bytesHash(frame)}.bin`));
    await vi.advanceTimersByTimeAsync(0);
    const previous = drains.at(-1);
    if (!previous) throw new Error("编辑未登记收尾");
    await show(false);
    await vi.waitFor(() => expect(waiting).toBe(true));
    await show(true);
    await show(false);
    await vi.advanceTimersByTimeAsync(0);
    listeners.get("expire")?.onmessage(previous);
    expect(host.canPrepareInBackground).toBe(true);
    listeners.get("expire")?.onmessage(drains.at(-1));
    await vi.waitFor(() => expect(host.status.phase).toBe("stopped"));
    expect(uploaded()).toBe(false);
    needsPreparation = true;
    listeners.get("run")?.onmessage({ owner: previous.owner, id: "refresh", upload: false });
    listeners.get("run")?.onmessage({ owner: previous.owner, id: "overlap", upload: true });
    await vi.waitFor(() => expect(outcomes.get("overlap")).toBe("busy"));
    await vi.waitFor(() => expect(completed).toBe("done"));
    expect(uploaded()).toBe(true);
    expect(prepared && [...remote.keys()].some(name => name.endsWith(prepared))).toBe(true);
  } finally {
    await stop();
    await host.close();
    store.close();
    planning.open.mockReset();
    vi.unstubAllGlobals();
  }
});
