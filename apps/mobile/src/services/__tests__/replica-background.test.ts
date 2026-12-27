import { afterEach, expect, it, vi } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { ReplicaProviderSession } from "@tau/database-replication/provider-session";
import {
  MobileReplicaBackground,
  type ReplicaBackgroundLease,
  startMobileReplicaBackground,
  stopMobileReplicaBackground,
  mobileReplicaBackgroundStatus,
  mobileReplicaStartup,
  subscribeMobileReplicaStartup,
  syncMobileReplicaBackgroundNow,
} from "../replica-background";
import { subscribeReplicaNotices } from "../replica-notices";
import { activeDatabase, setActiveDatabase } from "../database-runtime";

const upgrade = vi.hoisted(() => vi.fn());
const events = vi.hoisted(() => ({ handlers: new Set<(event: { payload: unknown }) => void>() }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (_: string, callback: (event: { payload: unknown }) => void) => {
    events.handlers.add(callback);
    return () => {
      events.handlers.delete(callback);
    };
  },
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (command: string, input: { name: string }) => {
    if (command === "replica_upgrade")
      return upgrade() ?? { database: activeDatabase(), pending: false };
    if (command !== "database_generation")
      throw new Error(`unexpected native boundary: ${command}`);
    return `generation-${input.name}`;
  },
}));
const releases: Array<() => void> = [],
  leases: ReplicaBackgroundLease[] = [],
  cleanup: Array<() => void> = [];
function gate() {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  releases.push(resolve);
  return { promise, resolve };
}
function fixture() {
  setActiveDatabase("library");
  const context = { database: "library", generation: "generation", version: 0 };
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  let durable = 0;
  const observer = new QueryObserver(client, {
    queryKey: ["facts"],
    initialData: 0,
    queryFn: async () => durable,
  });
  cleanup.push(
    observer.subscribe(() => undefined),
    () => client.clear()
  );
  const notice = () => {
    for (const handler of events.handlers) handler({ payload: { ...context, tables: ["facts"] } });
  };
  return {
    client,
    context,
    subscribe: () => subscribeReplicaNotices(context, client),
    commit: (value: number) => {
      durable = value;
      notice();
    },
  };
}
function provider(wait: Promise<void>, closing?: () => Promise<void>) {
  return new ReplicaProviderSession(async () => ({
    get: async () => {
      await wait;
      return new Uint8Array([3]);
    },
    putImmutable: async () => {
      throw new Error("background test cannot publish");
    },
    list: async () => ({ names: [] }),
    close: closing,
  }));
}
afterEach(async () => {
  releases.splice(0).forEach(release => release());
  await Promise.allSettled(leases.splice(0).map(lease => lease.close()));
  cleanup.splice(0).forEach(stop => stop());
  events.handlers.clear();
  upgrade.mockReset();
  setActiveDatabase("");
});

it("后台升级未完成时手动同步尚不可用，升级失败后退出准备态并保留错误", async () => {
  setActiveDatabase("library");
  const context = { database: "library", generation: "generation-library", version: 0 };
  const observing = gate();
  const finish = gate();
  upgrade
    .mockResolvedValueOnce({ database: "library", pending: true })
    .mockImplementationOnce(async () => {
      observing.resolve();
      await finish.promise;
      throw new Error("REPLICA_UPGRADE_FAILED");
    });
  const startup = () => mobileReplicaStartup(context.database, context.version);
  const changes: Array<ReturnType<typeof startup>> = [];
  cleanup.push(subscribeMobileReplicaStartup(() => changes.push(startup())));
  const lease = startMobileReplicaBackground("library");
  leases.push(lease);
  await observing.promise;
  expect(changes.at(-1)).toBe("upgrading");
  expect(mobileReplicaStartup("another", context.version)).toBeUndefined();
  await expect(syncMobileReplicaBackgroundNow(context)).rejects.toThrow("REPLICA_CLOSED");
  finish.resolve();
  await expect(lease.ready).rejects.toThrow("REPLICA_UPGRADE_FAILED");
  expect(changes.at(-1)).toBeUndefined();
  expect(mobileReplicaBackgroundStatus(context)).toMatchObject({
    phase: "error",
    error: "REPLICA_UPGRADE_FAILED",
  });
});

it("旧资料库的停止请求不能关闭当前资料库的普通通知租约", async () => {
  setActiveDatabase("first");
  const first = startMobileReplicaBackground("first");
  leases.push(first);
  await first.ready;
  const previous = { database: "first", generation: "generation-first", version: 0 };
  setActiveDatabase("second");
  const second = startMobileReplicaBackground("second");
  leases.push(second);
  await second.ready;
  const current = { database: "second", generation: "generation-second", version: 0 };
  await expect(stopMobileReplicaBackground(previous)).rejects.toThrow("DATABASE_REPLACED");
  expect(second.closed).toBe(false);
  expect(events.handlers.size).toBe(1);
  expect(mobileReplicaBackgroundStatus(current).phase).toBe("stopped");
  await first.close();
  expect(second.closed).toBe(false);
  await stopMobileReplicaBackground(current);
  expect(second.closed).toBe(true);
  expect(events.handlers.size).toBe(0);
});

it("旧宿主排空前不启动新作用域，旧关闭回调不能释放后继宿主", async () => {
  const model = fixture(),
    manager = new MobileReplicaBackground(),
    firstRead = gate(),
    secondRead = gate();
  const firstProvider = provider(firstRead.promise),
    secondProvider = provider(secondRead.promise);
  const first = manager.open({
    subscribe: model.subscribe,
    async connect(check) {
      const reading = firstProvider
        .get("first")
        .then(() => {
          check();
          model.commit(-1);
        })
        .catch(() => undefined);
      return async () => {
        await firstProvider.close();
        await reading;
      };
    },
  });
  leases.push(first);
  await first.ready;
  const second = manager.open({
    subscribe: model.subscribe,
    async connect(check) {
      check();
      model.commit(10);
      const reading = secondProvider
        .get("second")
        .then(() => {
          check();
          model.commit(-2);
        })
        .catch(() => undefined);
      return async () => {
        await secondProvider.close();
        await reading;
      };
    },
  });
  leases.push(second);
  let secondReady = false;
  void second.ready.then(() => {
    secondReady = true;
  });
  await expect(firstProvider.get("cannot-reopen-first")).rejects.toMatchObject({
    name: "AbortError",
  });
  expect(secondReady).toBe(false);
  expect(model.client.getQueryData(["facts"])).toBe(0);
  firstRead.resolve();
  await second.ready;
  await vi.waitFor(() => expect(model.client.getQueryData(["facts"])).toBe(10));
  await first.close();
  const third = manager.open({
    subscribe: model.subscribe,
    async connect(check) {
      check();
      model.commit(20);
      return async () => undefined;
    },
  });
  leases.push(third);
  let thirdReady = false;
  void third.ready.then(() => {
    thirdReady = true;
  });
  await expect(secondProvider.get("cannot-reopen-second")).rejects.toMatchObject({
    name: "AbortError",
  });
  expect(thirdReady).toBe(false);
  expect(model.client.getQueryData(["facts"])).toBe(10);
  secondRead.resolve();
  await third.ready;
  await vi.waitFor(() => expect(model.client.getQueryData(["facts"])).toBe(20));
});

it("连接期间的提交已有读取订阅，原查询在连接完成前追上耐久事实", async () => {
  const model = fixture(),
    manager = new MobileReplicaBackground(),
    observed = gate();
  const observer = new QueryObserver(model.client, { queryKey: ["facts"], staleTime: Infinity });
  cleanup.push(
    observer.subscribe(result => {
      if (result.data === 7) observed.resolve();
    })
  );
  const lease = manager.open({
    subscribe: model.subscribe,
    async connect(check) {
      check();
      model.commit(7);
      await observed.promise;
      return async () => undefined;
    },
  });
  leases.push(lease);
  await vi.waitFor(() => expect(model.client.getQueryData(["facts"])).toBe(7));
  await lease.ready;
});

it("迟到连接返回后仍排空原资源，再交付后继作用域", async () => {
  const model = fixture(),
    manager = new MobileReplicaBackground(),
    factory = gate(),
    read = gate(),
    entered = gate();
  const session = provider(read.promise);
  const first = manager.open({
    subscribe: model.subscribe,
    async connect() {
      const reading = session.get("opening").catch(() => undefined);
      entered.resolve();
      await factory.promise;
      return async () => {
        await session.close();
        await reading;
      };
    },
  });
  leases.push(first);
  await entered.promise;
  const firstFailure = expect(first.ready).rejects.toThrow("DATABASE_REPLACED");
  const next = manager.open({
    subscribe: model.subscribe,
    async connect(check) {
      check();
      model.commit(30);
      return async () => undefined;
    },
  });
  leases.push(next);
  let ready = false;
  void next.ready.then(() => {
    ready = true;
  });
  factory.resolve();
  await firstFailure;
  await expect(session.get("closed-late-provider")).rejects.toMatchObject({ name: "AbortError" });
  expect(ready).toBe(false);
  expect(model.client.getQueryData(["facts"])).toBe(0);
  read.resolve();
  await next.ready;
  await vi.waitFor(() => expect(model.client.getQueryData(["facts"])).toBe(30));
});

it("旧资源清理失败时保留错误，不创建新的同步作用域", async () => {
  const model = fixture(),
    manager = new MobileReplicaBackground();
  const session = provider(Promise.resolve(), async () => {
    throw new Error("provider close failed");
  });
  const first = manager.open({
    subscribe: model.subscribe,
    async connect() {
      await session.get("opened");
      return () => session.close();
    },
  });
  leases.push(first);
  await first.ready;
  const next = manager.open({
    subscribe: model.subscribe,
    async connect() {
      model.commit(40);
      return async () => undefined;
    },
  });
  leases.push(next);
  await expect(next.ready).rejects.toThrow("REPLICA_BACKGROUND_CLOSE_FAILED");
  expect(model.client.getQueryData(["facts"])).toBe(0);
  await expect(first.close()).rejects.toThrow("REPLICA_BACKGROUND_CLOSE_FAILED");
});
