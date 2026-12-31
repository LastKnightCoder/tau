// @vitest-environment node
import {
  AutomaticReplicaSync,
  type ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import {
  defaultReplicaSyncConfiguration,
  type ReplicaSyncConfiguration,
} from "@tau/database-replication/schedule";
import { replicaSyncState } from "@tau/database-replication/progress";
import { ReplicaRegistrations } from "@tau/database-replication/registration";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { peer } from "./fixture";

const owned: { sync: AutomaticReplicaSync; store: Awaited<ReturnType<typeof peer>> }[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date("2026-12-10T00:00:00Z"));
});
afterEach(async () => {
  for (const item of owned.splice(0)) {
    await item.sync.stop();
    item.store.close();
  }
  vi.useRealTimers();
});
async function fixture(
  configuration: ReplicaSyncConfiguration,
  poll?: number,
  resources?: ConstructorParameters<typeof AutomaticReplicaSync>[4]
) {
  const store = await peer(),
    objects = new Map<string, Uint8Array>(),
    lists: string[] = [],
    puts: string[] = [];
  let failure: string | undefined;
  const provider: ReplicaObjectProvider = {
    async get(name) {
      return objects.get(name);
    },
    async putImmutable(name, bytes) {
      puts.push(name);
      objects.set(name, bytes.slice());
    },
    async list(prefix) {
      lists.push(prefix);
      if (failure) throw new Error(failure);
      return { names: [...objects.keys()].filter(name => name.startsWith(prefix)).sort() };
    },
  };
  const sync = new AutomaticReplicaSync(
    store,
    provider,
    1,
    poll,
    resources,
    undefined,
    undefined,
    undefined,
    undefined,
    configuration
  );
  owned.push({ sync, store });
  return {
    store,
    sync,
    lists,
    puts,
    objects,
    provider,
    fail(value?: string) {
      failure = value;
    },
  };
}
const config = (overrides: Partial<ReplicaSyncConfiguration> = {}): ReplicaSyncConfiguration => ({
  ...defaultReplicaSyncConfiguration,
  ...overrides,
});

it("附件分页之间不反复检查云端，新写入在下一页之前发布", async () => {
  let pending = 4;
  const boundaries: number[] = [];
  const uploaded: boolean[] = [];
  const f = await fixture(config(), undefined, async () => {
    boundaries.push(f.lists.length);
    uploaded.push(f.puts.some(name => name.includes("/events/")));
    if (--pending === 2)
      f.store.write(db => db.prepare("INSERT INTO folders(title)VALUES(?)").run("during upload"));
    return { examined: 1, pending, failed: [] };
  });
  await f.sync.start();
  expect(boundaries[0]).toBeGreaterThan(0);
  expect(boundaries[1]).toBe(boundaries[0]);
  expect(uploaded).toEqual([false, false, true, true]);
  expect(f.sync.status.resources?.pending).toBe(0);
});

it("带原生收尾的附件续页忽略本机回执唤醒，先发布新增编辑再继续", async () => {
  // iPad 重开后旧原件会触发本机通知，逐个抢占会重建队列，全部忽略又会堵住新笔。
  let remaining = 4;
  const directories: number[] = [];
  const published: boolean[] = [];
  const f = await fixture(config(), undefined, async () => {
    directories.push(f.lists.length);
    published.push(f.puts.some(name => name.includes("/events/")));
    if (remaining === 4) f.sync.localCommitted();
    if (remaining === 3) {
      f.store.write(db => db.exec("INSERT INTO folders(title)VALUES('edit')"));
      f.sync.localCommitted();
    }
    return { examined: 1, pending: --remaining, failed: [] };
  });
  Object.assign(f.store, {
    async settleLocal() {
      return {
        pending: f.store.localPending(),
        sequence: f.store.localSequence(),
        backlog: f.store.backlog(),
      };
    },
  });
  await f.sync.start();
  expect(directories[1]).toBe(directories[0]);
  expect(published).toEqual([false, false, true, true]);
  expect(f.sync.status.resources?.pending).toBe(0);
});

it("切到后台会发送非实时提供方积压，遵守离线退避且空闲时不再轮询", async () => {
  const f = await fixture(config({ syncOnForeground: false }), 5000);
  await f.sync.start();
  f.store.write(db => db.exec("INSERT INTO folders(title)VALUES('saved-before-hide')"));
  f.fail("REPLICA_HTTP_503");
  f.sync.setBackgroundDeadline(Date.now() + 60_000);
  await vi.advanceTimersByTimeAsync(300);
  const retryAt = f.sync.status.retryAt;
  if (!retryAt) throw new Error("离线发布失败后未安排重试");
  const failedReads = f.lists.length;
  f.fail();
  f.sync.localCommitted();
  await vi.advanceTimersByTimeAsync(retryAt - Date.now() - 1);
  expect(f.lists).toHaveLength(failedReads);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.puts.some(name => name.includes("/events/"))).toBe(true);
  const settled = f.lists.length;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(f.lists).toHaveLength(settled);
  f.sync.setBackgroundDeadline(undefined);
  await vi.advanceTimersByTimeAsync(5000);
  expect(f.lists.length).toBeGreaterThan(settled);
});

it("关闭自动同步时持续耐久捕获，经过多日也不联网，立即同步完整发送后清除待同步状态", async () => {
  const f = await fixture(config({ autoSyncEnabled: false }));
  await f.sync.start();
  for (let n = 0; n < 12; n++)
    f.store.write(db => db.prepare("INSERT INTO folders(title)VALUES(?)").run(`local-${n}`));
  const originals = f.store.frames().map(bytes => Buffer.from(bytes));
  expect(f.sync.status).toMatchObject({ phase: "waiting", pendingLocal: true });
  await vi.advanceTimersByTimeAsync(3 * 24 * 60 * 60_000);
  expect(f.lists).toEqual([]);
  expect(f.puts).toEqual([]);
  expect(f.store.frames().map(bytes => Buffer.from(bytes))).toEqual(originals);
  await f.sync.syncNow();
  expect([...f.objects.keys()].filter(name => name.includes("/events/"))).toHaveLength(12);
  expect(f.sync.status).toMatchObject({ phase: "idle", pendingLocal: false });
  const reads = f.lists.length;
  await vi.advanceTimersByTimeAsync(600_000);
  expect(f.lists).toHaveLength(reads);
});

it.each([60_000, 300_000, 600_000] as const)(
  "频率 %d 毫秒合并连续自动保存，只在周期边界完整收发",
  async pollIntervalMs => {
    const f = await fixture(config({ pollIntervalMs, syncOnForeground: false }));
    await f.sync.start();
    for (let n = 0; n < 25; n++) {
      f.store.write(db => db.prepare("INSERT INTO folders(title)VALUES(?)").run(`burst-${n}`));
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(f.lists).toEqual([]);
    await vi.advanceTimersByTimeAsync(pollIntervalMs - 25_000 - 1);
    expect(f.lists).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.lists.length).toBeGreaterThan(0);
    expect([...f.objects.keys()].filter(name => name.includes("/events/"))).toHaveLength(25);
    expect([...f.objects.keys()].some(name => /epoch-[23]\//.test(name))).toBe(false);
    const reads = f.lists.length;
    await vi.advanceTimersByTimeAsync(pollIntervalMs - 1);
    expect(f.lists).toHaveLength(reads);
  }
);

it("启动和前台唤醒共用十五秒冷却，关闭前台同步仍允许显式立即同步", async () => {
  const f = await fixture(config());
  await f.sync.start();
  const first = f.lists.length;
  await f.sync.foreground();
  await vi.advanceTimersByTimeAsync(14_999);
  await f.sync.foreground();
  expect(f.lists).toHaveLength(first);
  await vi.advanceTimersByTimeAsync(1);
  await f.sync.foreground();
  expect(f.lists.length).toBeGreaterThan(first);
  f.sync.configure(config({ syncOnForeground: false }));
  const before = f.lists.length;
  await vi.advanceTimersByTimeAsync(15_000);
  await f.sync.foreground();
  expect(f.lists).toHaveLength(before);
  await f.sync.syncNow();
  expect(f.lists.length).toBeGreaterThan(before);
});

it("本机长时间重放失败时延长自动等待，恢复后仍发布原来的本机编辑", async () => {
  const f = await fixture(config({ pollIntervalMs: 60_000 }));
  f.store.write(db => db.exec("INSERT INTO folders(title) VALUES('pending')"));
  let attempts = 0;
  f.store.prepareTransfer = async () => {
    attempts++;
    vi.setSystemTime(Date.now() + 40_000);
    throw new Error("local replay failed");
  };
  await expect(f.sync.start()).rejects.toThrow("local replay failed");
  for (let i = 0; i < 3; i++) {
    const deadline = f.sync.status.retryAt!;
    await vi.advanceTimersByTimeAsync(deadline - Date.now());
  }
  expect(attempts).toBe(4);
  expect(f.sync.status.retryAt! - Date.now()).toBeGreaterThan(60_000);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(attempts).toBe(4);
  expect(f.puts).toEqual([]);
  const resumed = await fixture(config());
  resumed.store.write(db => db.exec("INSERT INTO folders(title) VALUES('retained')"));
  resumed.sync.restoreRetryState(f.sync.retryState());
  await resumed.sync.start();
  expect(resumed.sync.status).toMatchObject({ phase: "error", pendingLocal: true });
  await resumed.sync.foreground();
  expect(resumed.lists).toEqual([]);
  expect(resumed.sync.status.retryAt).toEqual(f.sync.status.retryAt);
  f.store.prepareTransfer = undefined;
  await f.sync.syncNow();
  expect(f.sync.status.retryAt).toBeUndefined();
  expect(f.puts.some(name => name.includes("/events/"))).toBe(true);
});

it.each(["立即同步", "重启会话"])(
  "确认不支持条件写入后自动唤醒不再联网，%s能补发阻断前后的修改",
  async recovery => {
    // OSS 版本控制不兼容时，曾在首次发布失败后持续自动重试。
    const f = await fixture(config({ pollIntervalMs: 60_000 }));
    let push!: () => void;
    f.provider.watch = (_prefix, changed) => {
      push = changed;
      return () => undefined;
    };
    const marker = "REPLICA_CONFIGURATION_INCOMPATIBLE";
    const failure = `REPLICA_CONDITIONAL_WRITE_UNAVAILABLE: ${marker}: test`;
    const write = vi.spyOn(f.provider, "putImmutable").mockRejectedValueOnce(new Error(failure));
    const read = vi.spyOn(f.provider, "get");
    f.store.write(db => db.exec("INSERT INTO folders(title)VALUES('before')"));
    const before = f.store.frames();
    expect(before.length).toBeGreaterThan(0);
    await expect(f.sync.start()).rejects.toThrow(marker);
    expect(f.sync.status.retryAt).toBeUndefined();
    write.mockClear();
    read.mockClear();
    f.lists.length = 0;
    f.store.write(db => db.exec("INSERT INTO folders(title)VALUES('during')"));
    await f.sync.refreshPending();
    push();
    await vi.advanceTimersByTimeAsync(120_000);
    f.sync.setBackgroundDeadline(Date.now() + 10_000);
    const stillBlocked = (error: Error) => expect(error.message).toContain(marker);
    await f.sync.runBackgroundCheck().catch(stillBlocked);
    f.sync.setBackgroundDeadline(undefined);
    await f.sync.foreground().catch(stillBlocked);
    await f.sync.start().catch(stillBlocked);
    await f.sync.flush().catch(stillBlocked);
    f.sync.configure(config({ autoSyncEnabled: false }));
    f.sync.configure(config({ resourceDownloadMode: "idle-prefetch" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.sync.status).toMatchObject({ phase: "error", pendingLocal: true });
    expect(f.sync.status.error).toContain(marker);
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(f.lists).toEqual([]);
    const queued = f.store.frames();
    expect(queued.length).toBeGreaterThan(before.length);
    expect(queued).toEqual(expect.arrayContaining(before));
    if (recovery === "立即同步") {
      await f.sync.start({ foreground: false });
      await f.sync.syncNow();
    } else {
      await f.sync.stop();
      await f.sync.start();
    }
    expect(f.sync.status).toMatchObject({ phase: "idle", pendingLocal: false });
    expect([...f.objects.values()]).toEqual(expect.arrayContaining(queued));
  }
);

it.each(["REPLICA_HTTP_503", "unknown"])(
  "暂时无法核实条件写入能力时仍自动重试（%s）",
  async reason => {
    const f = await fixture(config());
    const failure = `REPLICA_CONDITIONAL_WRITE_UNAVAILABLE: ${reason}`;
    vi.spyOn(f.provider, "putImmutable").mockRejectedValueOnce(new Error(failure));
    f.store.write(db => db.exec("INSERT INTO folders(title)VALUES('pending')"));
    await expect(f.sync.start()).rejects.toThrow(reason);
    const retryAt = f.sync.status.retryAt;
    if (!retryAt) throw new Error("临时错误没有安排重试");
    await vi.advanceTimersByTimeAsync(retryAt - Date.now());
    expect(f.sync.status).toMatchObject({ phase: "idle", pendingLocal: false });
    expect(f.puts.some(name => name.includes("/events/"))).toBe(true);
  }
);

it.each([429, 503, 502])("HTTP %d 自动重试遵守冷却，成功和立即同步均重置失败序列", async code => {
  const f = await fixture(config({ pollIntervalMs: 60_000 }));
  f.fail(`REPLICA_HTTP_${code}`);
  await expect(f.sync.start()).rejects.toThrow(`REPLICA_HTTP_${code}`);
  // 设置页每秒查询本机待办，曾把上一轮的失败覆盖成等待连接。
  await f.sync.refreshPending(true);
  expect(f.sync.status).toMatchObject({
    phase: "error",
    error: `REPLICA_HTTP_${code}`,
    pendingLocal: true,
  });
  f.sync.localCommitted();
  expect(f.sync.status.phase).toBe("error");
  const delays =
    code === 502
      ? [2_000, 5_000, 15_000, 30_000, 60_000, 60_000]
      : [30_000, 60_000, 120_000, 240_000, 300_000, 300_000];
  for (const delay of delays) {
    expect(f.sync.status.retryAt).toBe(Date.now() + delay);
    // 反馈里的等待时间和失败原因必须对应这次实际退避。
    expect(
      f.sync.diagnostics
        .snapshot()
        .recent.filter(entry => entry.step === "retry-scheduled")
        .at(-1)
    ).toMatchObject({
      retryMs: delay,
      errorCode: `REPLICA_HTTP_${code}`,
    });
    const before = f.lists.length;
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(f.lists).toHaveLength(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.lists).toHaveLength(before + 1);
  }
  await expect(f.sync.syncNow()).rejects.toThrow(`REPLICA_HTTP_${code}`);
  expect(f.sync.status.retryAt).toBe(Date.now() + delays[0]);
  f.fail();
  const retryErrors: (string | undefined)[] = [];
  const unsubscribe = f.sync.onStatus(status => {
    if (status.phase === "syncing") retryErrors.push(status.retryError);
  });
  await f.sync.syncNow();
  unsubscribe();
  expect(retryErrors).toContain(`REPLICA_HTTP_${code}`);
  expect(f.sync.status.retryError).toBeUndefined();
  expect(f.sync.status.retryAt).toBeUndefined();
  f.fail(`REPLICA_HTTP_${code}`);
  await expect(f.sync.flush()).rejects.toThrow(`REPLICA_HTTP_${code}`);
  expect(f.sync.status.retryAt).toBe(Date.now() + delays[0]);
});

it("附件批次中条件写入不兼容时停止自动重试，手动恢复失败仍遵守同页限流", async () => {
  const failed = [
    { id: "first", error: "offline" },
    {
      id: "second",
      error: "REPLICA_CONDITIONAL_WRITE_UNAVAILABLE: REPLICA_CONFIGURATION_INCOMPATIBLE: test",
    },
  ];
  const f = await fixture(config({ pollIntervalMs: 60_000 }), undefined, async () => ({
    examined: 2,
    pending: failed.length,
    failed: [...failed],
  }));
  await expect(f.sync.start()).rejects.toThrow("REPLICA_CONFIGURATION_INCOMPATIBLE");
  expect(f.sync.status.retryAt).toBeUndefined();
  failed[0].error = "REPLICA_HTTP_503: Retry-After=30";
  await expect(f.sync.syncNow()).rejects.toThrow("REPLICA_CONFIGURATION_INCOMPATIBLE");
  expect(f.sync.status.retryAt).toBeUndefined();
  const blocked = f.lists.length;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.lists).toHaveLength(blocked);

  failed[0].error = "REPLICA_HTTP_503: Retry-After=420";
  await expect(f.sync.syncNow()).rejects.toThrow("REPLICA_CONFIGURATION_INCOMPATIBLE");
  const deadline = Date.now() + 420_000;
  await vi.advanceTimersByTimeAsync(1000);
  failed.length = 0;
  f.fail("offline");
  await expect(f.sync.syncNow()).rejects.toThrow("offline");
  expect(f.sync.status.retryAt).toBe(deadline);
  f.fail();
  const attempts = f.lists.length;
  await vi.advanceTimersByTimeAsync(deadline - Date.now() - 1);
  expect(f.lists).toHaveLength(attempts);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.sync.status).toMatchObject({ phase: "idle", resources: { pending: 0 } });
});

it("附件失败沿用最长服务端冷却，旧版 WebDAV 的 503 也能进入诊断并延长退避", async () => {
  // 首次启用时部分附件失败，外层错误描述曾使 HTTP 状态在重试摘要中丢失。
  const f = await fixture(config({ pollIntervalMs: 60_000 }), undefined, async () => ({
    examined: 3,
    pending: 3,
    failed: [
      { id: "first", error: "REPLICA_HTTP_503" },
      { id: "second", error: "REPLICA_HTTP_429: Retry-After=420" },
      { id: "third", error: "REPLICA_HTTP_429: Retry-After=120" },
    ],
  }));
  await expect(f.sync.start()).rejects.toThrow("REPLICA_HTTP_429");
  const retry = () =>
    f.sync.diagnostics
      .snapshot()
      .recent.filter(event => event.step === "retry-scheduled")
      .at(-1);
  expect(retry()).toMatchObject({ errorCode: "REPLICA_HTTP_429", retryMs: 420_000 });
  const before = f.lists.length;
  f.fail("Invalid response: 503 Service Unavailable");
  await vi.advanceTimersByTimeAsync(419_999);
  await f.sync.foreground();
  expect(f.lists).toHaveLength(before);
  await vi.advanceTimersByTimeAsync(1);
  expect(retry()).toMatchObject({ errorCode: "REPLICA_HTTP_503", retryMs: 60_000 });
});

it.each(["拒收输入", "发布失败"])("同轮出现%s时仍先遵守附件服务的等待期限", async cause => {
  const f = await fixture(config({ pollIntervalMs: 60_000 }), undefined, async () => ({
    examined: 1,
    pending: 1,
    failed: [{ id: "blob", error: "REPLICA_HTTP_429: Invalid response: Retry-After=420" }],
  }));
  if (cause === "拒收输入") await f.store.receive(Buffer.from('{"protocol":99}'));
  else
    vi.spyOn(f.store, "flushPublicationsRemote").mockResolvedValue({
      pending: true,
      sealed: [],
      waiting: [],
      failed: [{ event: "local", error: "offline" }],
      hasMore: false,
    });
  await expect(f.sync.start()).rejects.toThrow("REPLICA_HTTP_429");
  const before = f.lists.length;
  await vi.advanceTimersByTimeAsync(419_999);
  await f.sync.foreground();
  expect(f.lists).toHaveLength(before);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.lists.length).toBeGreaterThan(before);
});

it("手动尝试失败和会话重建不会缩短服务端要求的自动等待时间", async () => {
  const f = await fixture(config());
  f.fail("REPLICA_HTTP_503: Retry-After=420");
  await expect(f.sync.start()).rejects.toThrow("REPLICA_HTTP_503");
  const deadline = Date.now() + 420_000;
  await vi.advanceTimersByTimeAsync(1000);
  const state = f.sync.retryState();
  await f.sync.stop();
  const g = await fixture(config());
  g.sync.restoreRetryState(state);
  await g.sync.start();
  g.fail("REPLICA_HTTP_503");
  await expect(g.sync.syncNow()).rejects.toThrow("REPLICA_HTTP_503");
  expect(g.lists.length).toBeGreaterThan(0);
  expect(g.sync.status.retryAt).toBe(deadline);
  g.fail();
  const before = g.lists.length;
  await vi.advanceTimersByTimeAsync(deadline - Date.now() - 1);
  expect(g.lists).toHaveLength(before);
  await vi.advanceTimersByTimeAsync(1);
  expect(g.sync.status.retryAt).toBeUndefined();
});

it("动态改频率与开关保留队列和维护租约，不在配置写入时触发网络", async () => {
  const f = await fixture(config({ syncOnForeground: false }));
  await f.sync.start();
  f.store.write(db => db.exec("INSERT INTO folders(title)VALUES('pending')"));
  const packets = f.store.frames().map(bytes => Buffer.from(bytes));
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const maintenance = f.sync.maintain(async context => {
    await gate;
    context.check();
    return "retained";
  });
  f.sync.configure(config({ autoSyncEnabled: false, pollIntervalMs: 600_000 }));
  await vi.advanceTimersByTimeAsync(600_000);
  expect(f.lists).toEqual([]);
  expect(f.store.frames().map(bytes => Buffer.from(bytes))).toEqual(packets);
  release();
  await expect(maintenance).resolves.toBe("retained");
  f.sync.configure(config({ pollIntervalMs: 60_000, syncOnForeground: false }));
  await vi.advanceTimersByTimeAsync(59_999);
  expect(f.lists).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect([...f.objects.keys()].filter(name => name.includes("/events/"))).toHaveLength(1);
});

it("测试专用短周期保持可用，显式 flush 不等待生产周期", async () => {
  const f = await fixture(config({ syncOnForeground: false }), 25);
  await f.sync.start();
  await vi.advanceTimersByTimeAsync(24);
  expect(f.lists).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.lists.length).toBeGreaterThan(0);
  const before = f.lists.length;
  await f.sync.flush();
  expect(f.lists.length).toBeGreaterThan(before);
});

it("本机配置按设备库独立持久化，重开保留选择且不改写配对和启停登记", async () => {
  const values = new Map<string, string>();
  const port = {
    async read(key: string) {
      return values.get(key);
    },
    async compare(key: string, expected: string | undefined, value: string) {
      if (values.get(key) !== expected) return false;
      values.set(key, value);
      return true;
    },
  };
  const registrations = new ReplicaRegistrations(port);
  const registered = await registrations.request(
    {
      sourceId: "source",
      generation: "device-a",
      profileHash: "a".repeat(64),
      schemaRevision: 1,
      hasReplicaMaterial: false,
    },
    { providerId: "provider", initialization: "create" }
  );
  expect(await registrations.readSyncConfiguration("device-a")).toEqual(config());
  await registrations.writeSyncConfiguration(
    "device-a",
    config({
      autoSyncEnabled: false,
      pollIntervalMs: 600_000,
      resourceDownloadMode: "idle-prefetch",
    })
  );
  const reopened = new ReplicaRegistrations(port);
  expect(await reopened.readSyncConfiguration("device-a")).toEqual(
    config({
      autoSyncEnabled: false,
      pollIntervalMs: 600_000,
      resourceDownloadMode: "idle-prefetch",
    })
  );
  expect(await reopened.readSyncConfiguration("device-b")).toEqual(config());
  expect(await reopened.readGeneration("device-a")).toEqual(registered);
  await expect(
    reopened.writeSyncConfiguration("device-a", {
      ...config(),
      pollIntervalMs: 1000,
    } as unknown as ReplicaSyncConfiguration)
  ).rejects.toThrow("REPLICA_SCHEDULE_INVALID");
});

it("进行中的完整同步不被关闭开关截断，轮内新增输入连续排空后停止下一次自动请求", async () => {
  const f = await fixture(config({ syncOnForeground: false }));
  await f.sync.start();
  f.store.write(db => db.exec("INSERT INTO folders(title)VALUES('before')"));
  let entered!: () => void, release!: () => void;
  const reached = new Promise<void>(resolve => {
    entered = resolve;
  });
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const list = f.provider.list;
  let first = true;
  f.provider.list = async (prefix, after) => {
    if (first) {
      first = false;
      entered();
      await gate;
    }
    return list(prefix, after);
  };
  const task = f.sync.syncNow();
  await reached;
  f.sync.configure(config({ autoSyncEnabled: false, pollIntervalMs: 600_000 }));
  f.store.write(db => db.exec("INSERT INTO folders(title)VALUES('during')"));
  release();
  await task;
  expect([...f.objects.keys()].filter(name => name.includes("/events/"))).toHaveLength(2);
  expect(f.sync.status).toMatchObject({ phase: "idle", pendingLocal: false });
  const reads = f.lists.length;
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(f.lists).toHaveLength(reads);
});

it("配对后同批一个请求悬挂时能定位原包，下载恢复后可关联到实际提交", async () => {
  const f = await fixture(config({ autoSyncEnabled: false }));
  const target = await peer(f.store.checkpoint());
  f.store.write(db =>
    db.exec("INSERT INTO notes(title,body) VALUES('private-title','private-body')")
  );
  f.store.write(db => db.exec("UPDATE notes SET done=1,completed_at=42"));
  await f.sync.syncNow();
  const [blocked] = f.puts.filter(name => name.startsWith(f.sync.eventsRoot));
  if (!blocked) throw new Error("无远端事件");
  const hash = blocked.slice(f.sync.eventsRoot.length, f.sync.eventsRoot.length + 16);
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const sync = new AutomaticReplicaSync(
    target,
    {
      ...f.provider,
      async get(name) {
        if (name === blocked) await gate;
        return f.provider.get(name);
      },
    },
    1,
    60000,
    undefined,
    undefined,
    target.diagnostics
  );
  owned.push({ sync, store: target });
  const task = sync.syncNow();
  try {
    await vi.advanceTimersByTimeAsync(10000);
    const pending = target.diagnosticSummary().recent;
    expect(
      pending.some(
        event => event.step === "fetch" && event.packageHash === hash && event.outcome === "waiting"
      )
    ).toBe(true);
    expect(target.outcomes()).toEqual([]);
  } finally {
    release();
    await task;
  }
  const summary = target.diagnosticSummary();
  const receipt = summary.recent.find(
    event => event.action === "transaction" && event.packageHash === hash
  );
  expect(receipt?.tables).toContain("notes");
  expect(
    summary.recent.some(
      event =>
        event.phase === "commit" && event.applied === 1 && event.eventHash === receipt?.eventHash
    )
  ).toBe(true);
  expect(target.driver.db.prepare("SELECT done FROM notes").pluck().get()).toBe(1n);
  expect(JSON.stringify(summary)).not.toContain("private-");
});

it("宿主释放并恢复传输会话后延续失败退避，前台唤醒不能绕过余下冷却", async () => {
  const f = await fixture(config());
  f.fail("REPLICA_HTTP_429");
  await expect(f.sync.start()).rejects.toThrow("REPLICA_HTTP_429");
  await vi.advanceTimersByTimeAsync(1_000);
  const state = f.sync.retryState();
  await f.sync.stop();
  const g = await fixture(config());
  g.fail("REPLICA_HTTP_429");
  g.sync.restoreRetryState(state);
  await g.sync.start();
  expect(g.sync.status).toMatchObject({
    phase: "error",
    error: "REPLICA_HTTP_429",
    retryAt: state.retryAt,
  });
  expect(g.lists).toEqual([]);
  await vi.advanceTimersByTimeAsync(28_999);
  expect(g.lists).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(g.sync.status.retryAt).toBe(Date.now() + 60_000);
});

it("未启动周期服务也可执行一次立即同步，关闭自动开关时重复启动不额外联网", async () => {
  const f = await fixture(config({ autoSyncEnabled: false }));
  f.store.write(db => db.exec("INSERT INTO folders(title)VALUES('manual-only')"));
  await f.sync.syncNow();
  expect([...f.objects.keys()].filter(name => name.includes("/events/"))).toHaveLength(1);
  const before = f.lists.length;
  await f.sync.start();
  await f.sync.start();
  await vi.advanceTimersByTimeAsync(600_000);
  expect(f.lists).toHaveLength(before);
});

it("自动同步关闭时，手动收尾期间的后台写入保留到下次主动发送", async () => {
  let saved = false;
  const f = await fixture(config({ autoSyncEnabled: false }), undefined, async () => {
    if (!saved) {
      saved = true;
      f.sync.setBackgroundDeadline(Date.now() + 60_000);
      f.store.write(db => db.exec("INSERT INTO folders(title)VALUES('late reply')"));
    }
    return { examined: 0, pending: 0, failed: [] };
  });
  await f.sync.start();
  await f.sync.syncNow();
  expect(f.puts.some(name => name.includes("/events/"))).toBe(false);
  expect(f.sync.status.pendingLocal).toBe(true);
  f.sync.setBackgroundDeadline(undefined);
  await f.sync.syncNow();
  expect(f.puts.some(name => name.includes("/events/"))).toBe(true);
  expect(f.sync.status.pendingLocal).toBe(false);
});

it.each(["正常", "延迟"])("手动同步列目录时切走，提交通知%s都不能混入后台新写入", async timing => {
  const f = await fixture(config({ autoSyncEnabled: false }));
  if (timing === "延迟") vi.spyOn(f.store, "onCommitted").mockImplementation(() => () => undefined);
  await f.sync.start();
  const list = f.provider.list.bind(f.provider);
  f.provider.list = async (...args) => {
    f.provider.list = list;
    f.sync.setBackgroundDeadline(Date.now() + 60_000);
    f.store.write(db => db.exec("INSERT INTO folders(title)VALUES('saved in background')"));
    return list(...args);
  };
  await f.sync.syncNow();
  expect(f.puts.some(name => name.includes("/events/"))).toBe(false);
  expect(f.sync.status.pendingLocal).toBe(true);
  f.sync.setBackgroundDeadline(undefined);
  await f.sync.syncNow();
  expect(f.puts.some(name => name.includes("/events/"))).toBe(true);
});

it("手动检查被切后台中断时，本地待办清空不能沿用上一轮的成功回执", async () => {
  const f = await fixture(config({ autoSyncEnabled: false }));
  await f.sync.start();
  await f.sync.syncNow();
  expect(replicaSyncState(f.sync.status).confirmed).toBe(true);
  const last = f.sync.status.recentRounds?.[0];
  if (!last) throw new Error("缺少首次手动检查记录");
  const list = f.provider.list.bind(f.provider);
  f.provider.list = async (...args) => {
    f.provider.list = list;
    f.sync.setBackgroundDeadline(Date.now() + 60_000);
    return list(...args);
  };
  await f.sync.syncNow();
  await f.sync.refreshPending(false);
  expect(replicaSyncState(f.sync.status).confirmed).toBe(false);
  expect(f.sync.status.recentRounds?.[0]?.roundId).toBe(last.roundId);
  f.sync.setBackgroundDeadline(undefined);
  await f.sync.syncNow();
  expect(replicaSyncState(f.sync.status).confirmed).toBe(true);
});

it("系统收发仍有无法推进的附件时不能确认完成", async () => {
  let pending = 1;
  const f = await fixture(config({ syncOnForeground: false }), undefined, async () => ({
    examined: 0,
    pending,
    failed: [],
  }));
  f.sync.setBackgroundDeadline(Date.now() + 60_000);
  await f.sync.start({ foreground: false });
  expect(await f.sync.runBackgroundCheck()).toBe(false);
  pending = 0;
  expect(await f.sync.runBackgroundCheck()).toBe(true);
});
