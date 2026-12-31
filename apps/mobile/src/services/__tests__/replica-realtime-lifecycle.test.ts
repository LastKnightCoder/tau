import { startMobileForeground } from "../../app/plugins/foreground";
import { Channel } from "@tauri-apps/api/core";
import { mockIPC } from "@tauri-apps/api/mocks";
import { expect, it, vi } from "vitest";
import { peer } from "../../../../desktop/src-electron/eval/replication/fixture";
import {
  AutomaticReplicaSync,
  bytesHash,
  type ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import { ReplicaProviderSession } from "@tau/database-replication/provider-session";
import { defaultReplicaSyncConfiguration } from "@tau/database-replication/schedule";
import { bindMobileReplicaLifecycle, MobileReplicaHost } from "../replica-host";
import { removeReplicaWorkerDirectory } from "../replica-worker/endpoint";
import { subscribeReplicaCaptured } from "../replica-notices";
import { setActiveDatabase } from "../database-runtime";

const openWorker = vi.hoisted(() => vi.fn());
vi.mock("../replica-worker/endpoint", async importOriginal => ({
  ...(await importOriginal<typeof import("../replica-worker/endpoint")>()),
  createMobileReplicaWorker: openWorker,
}));

const nativeEvents = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => void>());
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, handler: (event: { payload: unknown }) => void) => {
    nativeEvents.set(name, handler);
    return () => nativeEvents.delete(name);
  },
}));

function nativeEndpoint(store: Awaited<ReturnType<typeof peer>>) {
  return new Proxy(store, {
    get(target, key) {
      if (key === "onCommitted") return () => () => undefined;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

it("原生捕获通知在一分钟周期前发布耐久队列，其他库和旧代次不能唤醒", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  setActiveDatabase("native-wake");
  const store = await peer();
  const objects = new Map<string, Uint8Array>();
  const provider: ReplicaObjectProvider = {
    get: async name => objects.get(name),
    putImmutable: async (name, bytes) => {
      objects.set(name, bytes.slice());
    },
    list: async prefix => ({ names: [...objects.keys()].filter(name => name.startsWith(prefix)) }),
    watch: () => () => undefined,
  };
  const session = new ReplicaProviderSession(async () => provider);
  const sync = new AutomaticReplicaSync(
    nativeEndpoint(store),
    session,
    1,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { ...defaultReplicaSyncConfiguration, pollIntervalMs: 60_000, syncOnForeground: false }
  );
  const context = { database: "native-wake", generation: "native-generation", version: 0 };
  const stop = await subscribeReplicaCaptured(context, () => sync.localCommitted());
  try {
    await sync.start({ foreground: false });
    await vi.waitFor(() => expect(nativeEvents.has("database:replica-captured")).toBe(true));
    store.write(db => db.exec("INSERT INTO folders(title)VALUES('native-captured')"));
    const name = `${sync.eventsRoot}${bytesHash(store.frames().at(-1)!)}.bin`;
    const emit = nativeEvents.get("database:replica-captured")!;
    emit({ payload: { ...context, database: "another-library" } });
    emit({ payload: { ...context, generation: "old-generation" } });
    await vi.advanceTimersByTimeAsync(1000);
    expect(objects.has(name)).toBe(false);
    emit({ payload: context });
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(objects.has(name)).toBe(true));
    await vi.waitFor(() => expect(sync.status.phase).toBe("idle"));
    stop();
    store.write(db => db.exec("INSERT INTO folders(title)VALUES('after-close')"));
    const late = `${sync.eventsRoot}${bytesHash(store.frames().at(-1)!)}.bin`;
    emit({ payload: context });
    await vi.advanceTimersByTimeAsync(1000);
    expect(objects.has(late)).toBe(false);
  } finally {
    stop();
    await sync.stop();
    await session.close();
    store.close();
    setActiveDatabase("");
    nativeEvents.clear();
    vi.useRealTimers();
  }
});

// 补写会话消息数曾在同步中途反复启动零收发轮次，检查期间到达的用户编辑仍须上传。
it("本轮内的纯本机捕获不再触发补拉，核对期间追加的真实编辑仍能发布", async () => {
  const store = await peer(undefined, ":memory:", "mobile", {
    storeOptions: { protocolEpoch: 1, compatibleReadEpochs: [] },
  });
  const objects = new Map<string, Uint8Array>();
  let duringDrain: (() => void) | undefined;
  let duringCheck: (() => void | Promise<void>) | undefined;
  let rawBatches = 0;
  Object.assign(store, {
    async settleLocal() {
      const drain = duringDrain;
      duringDrain = undefined;
      drain?.();
      const pending = store.localPending();
      const check = duringCheck;
      duringCheck = undefined;
      await check?.();
      if (rawBatches) {
        rawBatches--;
        throw new Error("REPLICA_CAPTURE_PENDING: 原生捕获仍未排空");
      }
      return { pending, sequence: store.localSequence(), backlog: store.backlog() };
    },
  });
  openWorker.mockResolvedValueOnce({
    endpoint: nativeEndpoint(store),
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
      provider: async () => ({
        get: async name => objects.get(name),
        putImmutable: async (name, bytes) => {
          objects.set(name, bytes.slice());
        },
        list: async prefix => ({
          names: [...objects.keys()].filter(name => name.startsWith(prefix)),
        }),
      }),
    },
    () => undefined
  );
  const frames = store.framesPage.bind(store);
  const page = vi.spyOn(store, "framesPage");
  const captureAfterRead = async (cursor?: string) => {
    const result = await frames(cursor);
    host.localCommitted();
    return result;
  };
  try {
    await host.resume();
    expect(store.localPending()).toBe(false);
    duringDrain = () => {
      host.localCommitted();
      throw new Error("REPLICA_CAPTURE_PENDING: 队首已确认，尾部仍有消息计数");
    };
    page.mockImplementationOnce(captureAfterRead);
    await host.syncNow();
    expect(host.status.recentRounds?.some(round => round.trigger === "local")).toBe(false);
    // 原生水位先可见，提交通知尚未到达。
    rawBatches = 3;
    page.mockImplementationOnce(captureAfterRead);
    await host.syncNow();
    expect(host.status.recentRounds?.some(round => round.trigger === "local")).toBe(false);
    // 竞争始终不结束时保留待办，不能无限补拉或把未核对的队列报告成已完成。
    rawBatches = Infinity;
    page.mockImplementationOnce(captureAfterRead);
    await expect(host.syncNow()).rejects.toThrow(/REPLICA_CAPTURE_PENDING/);
    expect(host.status).toMatchObject({ phase: "error", pendingLocal: true });
    rawBatches = 0;
    await host.syncNow();
    expect(host.status).toMatchObject({ phase: "idle", pendingLocal: false });
    // 带有真实编辑的原生回执晚于网络收尾时，不能先向用户报告同步完成。
    let release!: () => void;
    const blocked = new Promise<void>(resolve => {
      release = resolve;
    });
    duringCheck = async () => {
      store.write(db => db.exec("INSERT INTO folders(title) VALUES('concurrent')"));
      host.localCommitted();
      await blocked;
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    page.mockImplementationOnce(captureAfterRead);
    let completed = false;
    const syncing = host.syncNow().then(() => {
      completed = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    const beforeRelease = { completed, phase: host.status.phase, pending: store.localPending() };
    release();
    await syncing;
    expect(beforeRelease).toEqual({ completed: false, phase: "syncing", pending: true });
    const frame = store.frames().at(-1);
    if (!frame) throw new Error("并发编辑未生成发件");
    expect([...objects.keys()].some(name => name.endsWith(`/events/${bytesHash(frame)}.bin`))).toBe(
      true
    );
    expect(store.localPending()).toBe(false);
  } finally {
    vi.useRealTimers();
    page.mockRestore();
    await host.close();
    store.close();
  }
});

const realtimeScenarios = ["实时服务中切回", "实时服务到期", "实时授权迟到", "实时服务被拒绝"];
const drainScenarios = ["重复隐藏", "连接中断", "系统挂起", "系统唤醒", "仅原生事件", "旧版插件"];
it.each([...drainScenarios, ...realtimeScenarios])(
  "后台收到实时修改，%s后回前台补齐遗漏",
  async scenario => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    let visibility = "visible",
      subscriptions = 0,
      closed = 0;
    const previous = Object.getOwnPropertyDescriptor(document, "visibilityState");
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });
    const source = await peer(),
      target = await peer(source.checkpoint());
    const objects = new Map<string, Uint8Array>();
    let root = "";
    let notify!: () => void;
    let disconnect!: () => void;
    let reconnect!: () => void;
    let holdDownload: (() => Promise<void>) | undefined;
    const actual: ReplicaObjectProvider = {
      get: async name => {
        if (holdDownload && name.startsWith(root)) await holdDownload();
        return objects.get(name);
      },
      putImmutable: async (name, bytes) => {
        objects.set(name, bytes.slice());
      },
      list: async prefix => {
        if (prefix.endsWith("/events/")) root = prefix;
        return { names: [...objects.keys()].filter(name => name.startsWith(prefix)) };
      },
      watch(_prefix, changed, state) {
        notify = changed;
        disconnect = () => state?.("reconnecting");
        reconnect = () => state?.("connected");
        subscriptions++;
        state?.("connected");
        return () => {
          closed++;
        };
      },
    };
    openWorker.mockResolvedValue({
      endpoint: target,
      closed: false,
      close: async () => undefined,
      flushPageReceipt: async () => undefined,
    });
    const config = {
      ...defaultReplicaSyncConfiguration,
      syncOnForeground: scenario === "实时服务中切回",
    };
    let waitForNetwork: Promise<void> | undefined;
    const host = new MobileReplicaHost(
      {
        scope: {
          database: "library",
          configuration: {
            sourceId: target.configuration.source,
            epoch: target.configuration.epoch,
            actor: target.configuration.actor,
            generation: "current",
            profileHash: target.profile.hash,
            tables: ["folders"],
          },
        },
        schemaRevision: 1,
        options: { policies: { folders: {} } },
        schedule: { read: async () => config, write: async value => value },
        supportsBackground: () => scenario !== "旧版插件",
        provider: async () => {
          if (waitForNetwork) await waitForNetwork;
          return actual;
        },
      },
      () => undefined
    );
    const android = realtimeScenarios.includes(scenario);
    let realtime: Channel<unknown> | undefined;
    let owner: string | undefined;
    const drains = new Map<number, { owner: string; drain: string; turn: number }>();
    if (android) {
      vi.stubGlobal("navigator", { userAgent: "Android", onLine: true });
      vi.stubGlobal("__TAURI_INTERNALS__", {});
      vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", {});
      mockIPC((command, args) => {
        if (
          args &&
          "handler" in args &&
          args.handler instanceof Channel &&
          args.event === "realtime"
        )
          realtime = args.handler;
        if (command.endsWith("|configure") && args && "owner" in args && args.enabled) {
          owner = String(args.owner);
          if (typeof args.drain === "string" && typeof args.turn === "number")
            drains.set(args.turn, { owner, drain: args.drain, turn: args.turn });
        }
      });
    }
    const stopForeground = startMobileForeground();
    const stop = bindMobileReplicaLifecycle(host);
    const publish = (title: string) => {
      source.write(db => db.prepare("INSERT INTO folders(title)VALUES(?)").run(title));
      for (const frame of source.frames()) objects.set(`${root}${bytesHash(frame)}.bin`, frame);
    };
    const titles = () =>
      target.driver.db.prepare("SELECT title FROM folders ORDER BY title").pluck().all();
    try {
      await vi.waitFor(() => expect(subscriptions).toBe(1));
      await vi.waitFor(() => expect(host.status.phase).toBe("idle"));
      if (scenario === "仅原生事件") nativeEvents.get("app-background")?.({ payload: null });
      else {
        visibility = "hidden";
        document.dispatchEvent(new Event("visibilitychange"));
      }
      if (scenario === "旧版插件") {
        await vi.waitFor(() => expect(host.status.phase).toBe("stopped"));
        publish("while-hidden");
        notify();
        const signal = new AbortController().signal;
        await expect(host.runSystemWork(false, 90_000, signal, "blocked")).resolves.toBe("stale");
        expect(titles()).toEqual([]);
        visibility = "visible";
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.waitFor(() => expect(titles()).toEqual(["while-hidden"]));
        return;
      }
      if (android) {
        await vi.advanceTimersByTimeAsync(0);
        if (!realtime || !owner) throw new Error("未在 Android 注册后台同步");
        realtime.onmessage({ owner, turn: 1, request: true });
        await vi.advanceTimersByTimeAsync(0);
        const previousDrain = drains.get(1);
        if (!previousDrain) throw new Error("未确认 Android 首次后台时段");
        if (scenario !== "实时授权迟到") realtime.onmessage({ ...previousDrain, active: true });
        // 原生 Activity 可能在 WebView 保持隐藏时又完成一次前后台切换。
        if (scenario === "实时服务到期") {
          visibility = "visible";
          document.dispatchEvent(new Event("visibilitychange"));
          await vi.advanceTimersByTimeAsync(0);
          visibility = "hidden";
          document.dispatchEvent(new Event("visibilitychange"));
        }
        realtime.onmessage({ owner, turn: 2, reset: true });
        if (scenario === "实时服务被拒绝") {
          realtime.onmessage({ ...previousDrain, active: true });
          await vi.advanceTimersByTimeAsync(65_000);
          await vi.waitFor(() => expect(host.status.phase).toBe("stopped"));
          return;
        }
        realtime.onmessage({ owner, turn: 2, request: true });
        await vi.advanceTimersByTimeAsync(0);
        const drain = drains.get(2);
        if (!drain) throw new Error("未确认 Android 新后台时段");
        if (scenario === "实时授权迟到") {
          realtime.onmessage({ ...previousDrain, active: true });
          realtime.onmessage({ ...drain, owner: "retired", active: true });
          await vi.advanceTimersByTimeAsync(65_000);
          await vi.waitFor(() => expect(host.status.phase).toBe("stopped"));
          return;
        }
        realtime.onmessage({ ...drain, active: true });
        realtime.onmessage({ owner, turn: 1, request: true });
        realtime.onmessage({ ...previousDrain, active: false });
        await vi.advanceTimersByTimeAsync(65_000);
        disconnect();
        publish("missed");
        reconnect();
        await vi.waitFor(() => expect(titles()).toEqual(["missed"]));
        target.write(db => db.exec("INSERT INTO folders(title)VALUES('mobile')"));
        const frame = target.frames().at(-1);
        if (!frame) throw new Error("后台编辑未生成发件");
        await vi.advanceTimersByTimeAsync(1000);
        expect(objects.has(`${root}${bytesHash(frame)}.bin`)).toBe(true);
        if (scenario === "实时服务到期") {
          const expired = drain;
          realtime.onmessage({ ...expired, active: false });
          await vi.waitFor(() => expect(host.status.phase).toBe("stopped"));
          realtime.onmessage({ ...expired, active: true });
          publish("late");
          notify();
          await vi.advanceTimersByTimeAsync(1000);
          expect(titles()).toEqual(["missed", "mobile"]);
          visibility = "visible";
          document.dispatchEvent(new Event("visibilitychange"));
          await vi.waitFor(() => expect(titles()).toEqual(["late", "missed", "mobile"]));
          return;
        }
        // 在途下载切回前台时不能丢掉原订阅或重开传输。
        let release!: () => void;
        const pending = new Promise<void>(resolve => {
          release = resolve;
        });
        let downloading = false;
        holdDownload = () => {
          downloading = true;
          return pending;
        };
        publish("incoming");
        notify();
        await vi.advanceTimersByTimeAsync(1000);
        expect(downloading).toBe(true);
        // 服务端目录已列出，后续写入没有推送，前台补拉必须接在在途轮次之后。
        publish("silent");
        visibility = "visible";
        document.dispatchEvent(new Event("visibilitychange"));
        release();
        await vi.waitFor(() =>
          expect(titles()).toEqual(["incoming", "missed", "mobile", "silent"])
        );
        expect({ subscriptions, closed }).toEqual({ subscriptions: 1, closed: 0 });
        return;
      }
      publish("before-expiry");
      if (scenario === "系统唤醒") {
        // 真机后台页面冻结前，系统检查必须能通过原会话补拉遗漏的推送。
        await vi.advanceTimersByTimeAsync(20_000);
        const signal = new AbortController().signal;
        await expect(host.runSystemWork(false, 90_000, signal, "early")).resolves.toBe("done");
        expect(titles()).toEqual(["before-expiry"]);
        expect(subscriptions).toBe(1);
      } else notify();
      if (scenario === "连接中断") disconnect();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(titles()).toEqual(["before-expiry"]);
      if (scenario === "仅原生事件") {
        window.dispatchEvent(new Event("online"));
        await vi.advanceTimersByTimeAsync(31_000);
        expect(host.status.phase).toBe("stopped");
      } else if (scenario === "重复隐藏") {
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(31_000);
      } else if (scenario !== "连接中断") {
        // 系统冻结 WebView 时，实际时间已过期，释放定时器却还没得到执行机会。
        vi.setSystemTime(Date.now() + 31_000);
      }
      if (scenario === "重复隐藏" || scenario === "连接中断")
        await vi.waitFor(() => expect(closed).toBe(1));
      publish("after-expiry");
      notify();
      await vi.advanceTimersByTimeAsync(1000);
      expect(titles()).toEqual(["before-expiry"]);
      if (scenario === "系统唤醒") {
        target.write(db => db.exec("INSERT INTO folders(title)VALUES('offline')"));
        const local = target.frames().at(-1);
        if (!local) throw new Error("缺少离线编辑");
        const uploaded = `${root}${bytesHash(local)}.bin`;
        const signal = new AbortController().signal;
        await expect(host.runSystemWork(true, 90_000, signal, "work")).resolves.toBe("done");
        expect(objects.has(uploaded)).toBe(true);
        expect(titles()).toEqual(["after-expiry", "before-expiry", "offline"]);
        expect(host.status.phase).toBe("stopped");
        expect(subscriptions).toBe(1);
        publish("late");
        await host.applySyncConfiguration({ ...config, autoSyncEnabled: false });
        await expect(host.runSystemWork(false, 90_000, signal, "work")).resolves.toBe("stale");
        expect(titles()).not.toContain("late");
        await host.applySyncConfiguration(config);
        // 系统撤销时，迟到的插件连接不得启动第二轮收发。
        let release!: () => void;
        waitForNetwork = new Promise(resolve => {
          release = resolve;
        });
        const cancellation = new AbortController();
        const checking = host.runSystemWork(false, 90_000, cancellation.signal, "cancelled");
        await vi.waitFor(() => expect(host.status.phase).toBe("syncing"));
        await expect(host.runSystemWork(false, 90_000, signal, "work")).resolves.toBe("busy");
        cancellation.abort();
        release();
        await expect(checking).resolves.toBe("stale");
        expect(titles()).not.toContain("late");
      }
      visibility = "visible";
      if (scenario === "仅原生事件") nativeEvents.get("app-foreground")?.({ payload: null });
      else document.dispatchEvent(new Event("visibilitychange"));
      await vi.waitFor(() => expect(subscriptions).toBe(2));
      await vi.waitFor(() =>
        expect(titles()).toEqual(
          scenario === "系统唤醒"
            ? ["after-expiry", "before-expiry", "late", "offline"]
            : ["after-expiry", "before-expiry"]
        )
      );
    } finally {
      await stop();
      stopForeground();
      if (android) vi.unstubAllGlobals();
      openWorker.mockReset();
      source.close();
      target.close();
      if (previous) Object.defineProperty(document, "visibilityState", previous);
      else delete (document as unknown as Record<string, unknown>).visibilityState;
      vi.useRealTimers();
    }
  }
);

it("暂停时等待工作线程释放私有文件，持续占用或权限错误仍阻止交接", async () => {
  vi.useFakeTimers();
  try {
    // 真机 WebKit 终止 Worker 后，OPFS 同步句柄可能尚未释放。
    let locked = true;
    const files = new Set(["plan", "other"]);
    const root = {
      async removeEntry(name: string) {
        if (locked) throw new DOMException("busy", "NoModificationAllowedError");
        if (!files.delete(name)) throw new DOMException("gone", "NotFoundError");
      },
    };
    const pending = removeReplicaWorkerDirectory(root, "plan");
    await vi.advanceTimersByTimeAsync(0);
    expect(files.has("plan")).toBe(true);
    locked = false;
    await vi.runAllTimersAsync();
    await pending;
    await removeReplicaWorkerDirectory(root, "plan");
    expect([...files]).toEqual(["other"]);

    locked = true;
    const blocked = expect(removeReplicaWorkerDirectory(root, "other")).rejects.toMatchObject({
      name: "NoModificationAllowedError",
    });
    await vi.runAllTimersAsync();
    await blocked;
    const denied = new DOMException("denied", "NotAllowedError");
    await expect(
      removeReplicaWorkerDirectory(
        {
          removeEntry: async () => {
            throw denied;
          },
        },
        "other"
      )
    ).rejects.toBe(denied);
  } finally {
    vi.useRealTimers();
  }
});
