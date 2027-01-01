// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import {
  AutomaticReplicaSync,
  bytesHash,
  libraryObjectRoot,
  ReplicaProviderCursorExpired,
  ReplicaProviderSessionChanged,
  type ReplicaObjectProvider,
  type ReplicaWatchState,
} from "@tau/database-replication/transport";
import { PluginReplicaProvider } from "@tau/database-replication/plugin-provider";
import { ReplicaProviderSession } from "@tau/database-replication/provider-session";
import { defaultReplicaSyncConfiguration } from "@tau/database-replication/schedule";
import { replicaSyncState } from "@tau/database-replication/progress";
import { prepareReplicaRollupSource } from "@tau/database-replication/rollup-state";
import { publishReplicaRollup } from "@tau/database-replication/rollup-transfer";
import { peer, policies } from "./fixture";
import { decodeReplicaPeerRecord, encodeReplicaPeerRecord } from "@tau/db-schema/replication";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.useRealTimers();
});
async function setup(
  autoSyncEnabled = true,
  project?: () => void,
  resources?: ConstructorParameters<typeof AutomaticReplicaSync>[4],
  initialize?: NonNullable<Parameters<typeof peer>[3]>["initialize"]
) {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const options: Parameters<typeof peer>[3] = project
    ? {
        initialize: db => db.exec("CREATE TABLE folder_projection(id INTEGER PRIMARY KEY)"),
        policies: { ...policies, folder_projection: { scope: "projection" } },
      }
    : initialize && { initialize };
  const source = await peer(undefined, ":memory:", undefined, options),
    target = await peer(
      source.checkpoint(),
      ":memory:",
      undefined,
      project
        ? {
            ...options,
            storeOptions: {
              projector: () => ({
                tables: ["folder_projection"],
                apply() {
                  project();
                  return [];
                },
              }),
            },
          }
        : undefined
    );
  const objects = new Map<string, Uint8Array>();
  let changed = () => undefined as void,
    state = (_value: ReplicaWatchState) => undefined as void,
    watches = 0,
    closes = 0,
    connections = 0;
  const provider: ReplicaObjectProvider = {
    async get(name) {
      return objects.get(name);
    },
    async putImmutable(name, bytes) {
      objects.set(name, bytes.slice());
    },
    async list(prefix) {
      return { names: [...objects.keys()].filter(name => name.startsWith(prefix)).sort() };
    },
    watch(_prefix, notify, transition) {
      watches++;
      changed = notify;
      state = transition ?? state;
      state("reconnecting");
      return () => {
        closes++;
        changed = () => undefined;
        state = () => undefined;
      };
    },
  };
  const session = new ReplicaProviderSession(async () => {
    connections++;
    return provider;
  });
  const sync = new AutomaticReplicaSync(
    target,
    session,
    1,
    undefined,
    resources,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      ...defaultReplicaSyncConfiguration,
      autoSyncEnabled,
      pollIntervalMs: 60_000,
      syncOnForeground: false,
      resourceDownloadMode: "on-demand",
    }
  );
  cleanup.push(async () => {
    await sync.stop();
    await session.close();
    source.close();
    target.close();
  });
  await sync.start({ foreground: false });
  await vi.waitFor(() => expect(watches).toBe(autoSyncEnabled ? 1 : 0));
  const remote = () => {
    for (const frame of source.frames())
      objects.set(`${sync.eventsRoot}${bytesHash(frame)}.bin`, frame);
  };
  const visible = () =>
    target.driver.db.prepare("SELECT title FROM folders ORDER BY title").pluck().all();
  return {
    source,
    target,
    sync,
    session,
    provider,
    objects,
    remote,
    visible,
    changed: () => changed(),
    state: (value: ReplicaWatchState) => state(value),
    counts: () => ({ watches, closes, connections }),
  };
}

it("云端登记仍在核验时，手动同步、本机发件和推送收件均能完成且不重复登记", async () => {
  const f = await setup();
  let release!: () => void;
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  let started = 0;
  f.provider.enrollArchive = async () => {
    started++;
    await held;
    return { active: false };
  };
  try {
    await f.sync.syncNow();
    await vi.waitFor(() => expect(f.sync.status.archivePreparation?.stage).toBe("verify"));
    expect(f.sync.status.phase).toBe("idle");
    f.target.write(db => db.exec("INSERT INTO folders(title)VALUES('local')"));
    const frame = f.target.frames().at(-1)!;
    await f.sync.syncNow();
    const sent = f.objects.get(f.sync.eventsRoot + bytesHash(frame) + ".bin");
    expect(sent && Buffer.from(sent)).toEqual(Buffer.from(frame));
    f.source.write(db => db.exec("INSERT INTO folders(title)VALUES('remote')"));
    f.remote();
    f.changed();
    await vi.waitFor(() => expect(f.visible()).toEqual(["local", "remote"]));
    expect(started).toBe(1);
  } finally {
    release();
  }
  await vi.waitFor(() => expect(f.sync.status.archivePreparation).toBeUndefined());
});

it.each(["普通修改", "清单变更", "切换目标"])(
  "补传检查点时分片推送让出收发，仅原目标和清单不变时续传（%s）",
  async change => {
    const f = await setup(true, undefined, undefined, db =>
      db.exec(`WITH RECURSIVE seed(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seed WHERE n<501)
        INSERT INTO opaque(wide) SELECT n FROM seed`)
    );
    f.source.write(db => db.exec("INSERT INTO folders(title) VALUES('archived')"));
    const publisher = new AutomaticReplicaSync(f.source, { ...f.provider, watch: undefined }, 1);
    try {
      await publisher.start();
    } finally {
      await publisher.stop();
    }
    const rollup = await publishReplicaRollup(
      f.provider,
      await prepareReplicaRollupSource(f.source, 1)
    );
    const changed: string[] = [];
    Object.assign(f.provider, { targetIdentity: "storage-A" });
    f.provider.index = async (_, cursor) => ({
      binding: "a".repeat(64),
      baseline: !cursor,
      names: cursor ? changed.slice(Number(cursor.cursor)) : [...f.objects.keys()],
      cursor: String(changed.length),
    });
    await f.sync.syncNow();
    const parts = new Map(
      [...f.objects].filter(([name]) => name.startsWith(f.sync.dataRoot + "checkpoint-parts/"))
    );
    expect(parts.size).toBeGreaterThan(1);
    for (const name of parts.keys()) f.objects.delete(name);
    const held = Promise.withResolvers<void>();
    const written: string[] = [];
    const put = f.provider.putImmutable.bind(f.provider);
    f.provider.putImmutable = async (name, bytes) => {
      await put(name, bytes);
      if (!parts.has(name)) return;
      written.push(name);
      changed.push(name);
      // 旧服务在分片写入后推送，上传者还未收到成功回执。
      f.changed();
      if (written.length === 1) await held.promise;
    };
    let repairRequested = false;
    f.provider.enrollArchive = async () => {
      if (repairRequested) return { active: false };
      repairRequested = true;
      return { active: false, repair: true, rollup: rollup.id };
    };
    try {
      await f.sync.syncNow();
      await vi.waitFor(() => expect(written).toHaveLength(1));
      if (change === "切换目标") Object.assign(f.provider, { targetIdentity: "storage-B" });
      else if (change === "清单变更") {
        const name = f.sync.dataRoot + "checkpoint.json";
        changed.push(name);
        f.objects.set(name, new Uint8Array([0]));
      } else {
        f.source.write(db => db.exec("INSERT INTO folders(title) VALUES('remote')"));
        f.remote();
        changed.push(f.sync.eventsRoot + bytesHash(f.source.frames().at(-1)!) + ".bin");
        f.target.write(db => db.exec("INSERT INTO folders(title) VALUES('local')"));
        const frame = f.target.frames().at(-1)!;
        await vi.waitFor(() => expect(f.visible()).toEqual(["archived", "local", "remote"]));
        const stored = f.objects.get(f.sync.eventsRoot + bytesHash(frame) + ".bin");
        expect(stored && Buffer.from(stored)).toEqual(Buffer.from(frame));
      }
      if (change === "清单变更") await vi.waitFor(() => expect(f.sync.status.phase).toBe("error"));
      expect(written).toHaveLength(1);
    } finally {
      held.resolve();
    }
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(f.sync.status.archivePreparation).toBeUndefined());
    if (change === "普通修改") {
      expect(written).toHaveLength(parts.size);
      for (const [name, bytes] of parts) expect(f.objects.get(name)).toEqual(bytes);
    } else expect(written).toHaveLength(1);
  }
);

it("停止调度不等待云端核验，上一轮的接管响应不能让重开后的调度重传", async () => {
  const f = await setup();
  let release!: () => void;
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  f.provider.enrollArchive = async () => {
    await held;
    return { active: true };
  };
  try {
    await f.sync.syncNow();
    await vi.waitFor(() => expect(f.sync.status.archivePreparation?.stage).toBe("verify"));
    await f.sync.stop();
    await f.sync.start({ foreground: false });
    const checked = f.sync.status.lastCheckedAt;
    release();
    await vi.advanceTimersByTimeAsync(500);
    expect(f.sync.status.lastCheckedAt).toBe(checked);
    expect(f.sync.status.archivePreparation).toBeUndefined();
  } finally {
    release();
  }
});

it("暂停连接时排空在途登记，恢复后按新会话重新登记", async () => {
  const f = await setup();
  const held = Promise.withResolvers<void>();
  let attempts = 0;
  f.provider.enrollArchive = async () => {
    if (++attempts === 1) {
      await held.promise;
      return { active: true };
    }
    return { active: false };
  };
  try {
    await f.sync.syncNow();
    await vi.waitFor(() => expect(attempts).toBe(1));
    const stop = f.sync.stop();
    const pause = f.session.pause();
    const resume = f.session.resume();
    await stop;
    expect(f.session.isCurrent()).toBe(false);
    held.resolve();
    await Promise.all([pause, resume]);
    await f.sync.start({ foreground: false });
    await f.sync.syncNow();
    await vi.waitFor(() => expect(attempts).toBe(2));
    expect(f.sync.status.phase).toBe("idle");
    expect(f.counts().connections).toBe(2);
  } finally {
    held.resolve();
  }
});

it("登记失败不覆盖普通同步结果，自动轮询可接续，不被空推送反复唤醒", async () => {
  const f = await setup();
  let attempts = 0;
  f.provider.enrollArchive = async () => {
    if (++attempts === 1) throw new Error("SYNC_HTTP_503");
    return { active: false };
  };
  await f.sync.syncNow();
  await vi.waitFor(() => expect(attempts).toBe(1));
  f.changed();
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.sync.status.phase).toBe("idle");
  expect(f.sync.status.retryAt).toBeUndefined();
  expect(attempts).toBe(1);
  await vi.advanceTimersByTimeAsync(60000);
  expect(attempts).toBe(2);
});

it.each([false, true])(
  "小批只剩一份慢原件时可以补读，迟到的响应不重复应用，损坏的补读拒绝安装 (%s)",
  async damaged => {
    const f = await setup();
    await f.sync.syncNow();
    for (const title of ["a", "b", "c"])
      f.source.write(db => db.prepare("INSERT INTO folders(title)VALUES(?)").run(title));
    f.remote();
    const first = [...f.objects.keys()]
      .filter(name => name.startsWith(f.sync.eventsRoot))
      .sort()[0];
    const get = f.provider.get.bind(f.provider);
    let release!: () => void;
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    let reads = 0;
    f.provider.get = async name => {
      if (name === first) {
        if (++reads === 1) await held;
        else if (damaged) return new Uint8Array([1]);
      }
      return get(name);
    };
    try {
      const run = f.sync.syncNow();
      const checked = damaged ? expect(run).rejects.toThrow("REPLICA_OBJECT_HASH_MISMATCH") : run;
      await vi.advanceTimersByTimeAsync(500);
      expect(reads).toBe(2);
      await checked;
      expect(f.visible()).toEqual(damaged ? [] : ["a", "b", "c"]);
    } finally {
      release();
    }
    f.provider.get = get;
    await f.sync.syncNow();
    expect(f.visible()).toEqual(["a", "b", "c"]);
  }
);

it.each([6, 64])(
  "乱序下载 %i 份时损坏的包不会越过校验，修复后已接收的前缀无需重取",
  async count => {
    const f = await setup();
    await f.sync.syncNow();
    const titles = Array.from({ length: count }, (_, i) => `offline-${i}`);
    for (const title of titles)
      f.source.write(db => db.prepare("INSERT INTO folders(title) VALUES(?)").run(title));
    f.remote();
    const names = [...f.objects.keys()].filter(name => name.startsWith(f.sync.eventsRoot)).sort();
    const first = names[0];
    const damaged = names[Math.floor(count / 3)];
    if (!first || !damaged) throw new Error("发布的远端输入不足");
    const original = f.objects.get(damaged);
    if (!original) throw new Error("待校验的原包缺失");
    f.objects.set(damaged, new Uint8Array([0]));
    let release!: () => void;
    const wait = new Promise<void>(resolve => {
      release = resolve;
    });
    const get = f.provider.get.bind(f.provider);
    f.provider.get = async name => {
      if (name === first) await wait;
      if (name === damaged) release();
      return get(name);
    };
    await expect(f.sync.syncNow()).rejects.toThrow("REPLICA_OBJECT_HASH_MISMATCH");
    expect(f.visible()).toEqual([]);
    f.objects.set(damaged, original);
    f.provider.get = async name => {
      if (name === first) throw new Error("已保存的前缀被重新下载");
      return get(name);
    };
    await f.sync.syncNow();
    expect(f.visible()).toEqual(titles.sort());
  }
);

async function interruptedReplay() {
  const f = await setup();
  await f.sync.syncNow();
  let blocked = true;
  let attempts = 0;
  const db = f.target.driver.db;
  db.function("installation_blocked", () => {
    attempts++;
    return Number(blocked);
  });
  db.exec(`CREATE TEMP TRIGGER reject_folder BEFORE INSERT ON folders
    WHEN installation_blocked() BEGIN SELECT RAISE(ABORT,'interrupted'); END`);
  f.source.write(connection => connection.exec("INSERT INTO folders(title) VALUES('first')"));
  f.remote();
  await expect(f.sync.syncNow()).rejects.toThrow("同步原生回放失败");
  expect(f.visible()).toEqual([]);
  expect(attempts).toBeGreaterThan(0);
  const retryAt = f.sync.status.retryAt;
  if (!retryAt) throw new Error("回放中止后没有安排重试");
  return {
    ...f,
    retryAt,
    attempts: () => attempts,
    recover: () => {
      blocked = false;
    },
  };
}

it("正文核验失败后的空推送跨过退避期限也不重放，新收件可以恢复", async () => {
  let blocked = false;
  const f = await setup(true, () => {
    if (blocked) throw new Error("REPLICA_CONTENT_HISTORY_HASH_MISMATCH");
  });
  await f.sync.syncNow();
  f.source.write(db => db.exec("INSERT INTO folders(title) VALUES('first')"));
  f.remote();
  blocked = true;
  await expect(f.sync.syncNow()).rejects.toThrow("REPLICA_CONTENT_HISTORY_HASH_MISMATCH");
  const due = f.sync.status.retryAt;
  if (!due) throw new Error("缺少下一次探测时间");
  blocked = false;
  const list = f.provider.list.bind(f.provider);
  f.provider.list = async (prefix, after) => {
    if (prefix === f.sync.eventsRoot) vi.setSystemTime(due + 3000);
    return list(prefix, after);
  };
  f.changed();
  await vi.advanceTimersByTimeAsync(1);
  expect(Date.now()).toBeGreaterThan(due);
  expect(f.sync.status.phase).toBe("error");
  expect(f.visible()).toEqual([]);
  f.provider.list = list;
  f.source.write(db => db.exec("INSERT INTO folders(title) VALUES('second')"));
  f.remote();
  f.changed();
  await vi.waitFor(() => expect(f.visible()).toEqual(["first", "second"]));
});

it.each(["静默", "本机修改", "远端推送"])(
  "积压正文合并前仅在静默时补齐前序，损坏的归档不得接纳 (%s)",
  async signal => {
    const f = await setup();
    f.source.write(db => db.exec("INSERT INTO folders(title) VALUES('archived')"));
    f.source.write(db => db.exec("INSERT INTO folders(title) VALUES('second')"));
    const sender = new AutomaticReplicaSync(
      f.source,
      { ...f.provider, watch: undefined },
      1,
      600000
    );
    try {
      await sender.start();
    } finally {
      await sender.stop();
    }
    const rollup = await publishReplicaRollup(
      f.provider,
      await prepareReplicaRollupSource(f.source, 1)
    );
    const archived = new Set(f.source.frames().map(bytesHash));
    for (let n = 0; n < 150; n++)
      f.source.write(db => db.prepare("INSERT INTO folders(title)VALUES(?)").run(String(n)));
    f.remote();
    for (const hash of archived) f.objects.delete(f.sync.eventsRoot + hash + ".bin");
    const state = rollup.manifest.parts.find(part => part.kind === "current");
    if (!state) throw new Error("缺少归档状态分区");
    const key = [...f.objects.keys()].find(name => name.endsWith("/" + state.hash + ".bin"));
    if (!key) throw new Error("缺少归档对象");
    if (signal === "静默") f.objects.set(key, new Uint8Array([0]));
    f.provider.index = async (_scope, cursor) => ({
      binding: "a".repeat(64),
      baseline: !cursor,
      cursor: "initial",
      names: cursor
        ? []
        : [...f.objects.keys()].filter(
            name => name.startsWith(f.sync.eventsRoot) || name.includes("/rollups/manifests/")
          ),
    });
    let first: Set<string> | undefined;
    let notified = false;
    Object.assign(f.target, {
      async receiveBatch(frames: Uint8Array[], epoch: number) {
        const results = [];
        for (const frame of frames) results.push(await f.target.receive(frame, epoch));
        if (!notified) {
          notified = true;
          if (signal === "本机修改")
            f.target.write(db => db.exec("INSERT INTO folders(title) VALUES('priority')"));
          if (signal === "远端推送") f.changed();
        }
        return results;
      },
      async reconcileRemote() {
        first ??= new Set(f.target.knownEncodings([...archived]));
        return f.target.reconcile();
      },
    });
    if (signal === "静默") {
      await expect(f.sync.syncNow()).rejects.toThrow("REPLICA_ROLLUP_INVALID");
      expect(f.target.rollupReceipt()).toBeUndefined();
      expect(first).toEqual(archived);
    } else {
      await f.sync.syncNow();
      expect(first).toEqual(new Set());
      expect(f.target.rollupReceipt()?.id).toBe(rollup.id);
      if (signal === "本机修改") expect(f.visible()).toContain("priority");
    }
    expect(f.visible()).toContain("archived");
  }
);

it.each([
  ["瞬时断线", new Error("SYNC_NETWORK_UNAVAILABLE"), "成功"],
  ["网关错误", new Error("SYNC_HTTP_502"), "成功"],
  ["服务暂不可用", new Error("REPLICA_HTTP_503: 同步读取失败"), "成功"],
  ["连接重置", new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }), "成功"],
  ["读取超时", Object.assign(new Error("timeout"), { status: 504 }), "成功"],
  [
    "对象存储超时",
    Object.assign(new Error("timeout"), { $metadata: { httpStatusCode: 408 } }),
    "成功",
  ],
  ["持续断线", new Error("SYNC_NETWORK_UNAVAILABLE"), "仍失败"],
  ["回读损坏", new Error("SYNC_NETWORK_UNAVAILABLE"), "损坏"],
  ["取消", new DOMException("Stopped", "AbortError"), "不重试"],
  [
    "包装过的取消",
    new Error("SYNC_HTTP_503", { cause: new DOMException("Stopped", "AbortError") }),
    "不重试",
  ],
  ["缺件", new Error("REPLICA_HTTP_404: 同步读取失败"), "不重试"],
  ["权限错误", Object.assign(new TypeError("Failed to fetch"), { status: 403 }), "不重试"],
  ["限流", new Error("SYNC_HTTP_429"), "不重试"],
  ["未知错误", new TypeError("invalid response"), "不重试"],
] as const)(
  "归档分片遇到%s时只补读瞬时错误，核验通过才能接纳",
  async (_reason, failure, outcome) => {
    const f = await setup();
    Object.assign(f.provider, { targetIdentity: "storage-A" });
    await f.sync.syncNow();
    f.source.write(db => db.exec("INSERT INTO folders(title)VALUES('archive')"));
    const sender = new AutomaticReplicaSync(f.source, f.provider, 1, 600000);
    try {
      await sender.start();
    } finally {
      await sender.stop();
    }
    const rollup = await publishReplicaRollup(
      f.provider,
      await prepareReplicaRollupSource(f.source, 1)
    );
    const state = rollup.manifest.parts.find(part => part.kind === "current");
    if (!state) throw new Error("测试归档缺少当前状态");
    const get = f.provider.get.bind(f.provider);
    let attempts = 0;
    f.provider.get = async name => {
      if (name.endsWith("/" + state.hash + ".bin")) {
        if (++attempts === 1 || outcome === "仍失败") throw failure;
        if (outcome === "损坏") return new Uint8Array([0]);
      }
      return get(name);
    };
    if (outcome === "成功") {
      await f.sync.syncNow();
      expect(f.target.rollupReceipt()?.id).toBe(rollup.id);
      expect(f.visible()).toEqual(["archive"]);
    } else {
      await expect(f.sync.syncNow()).rejects.toThrow(
        outcome === "损坏" ? "REPLICA_ROLLUP_INVALID" : failure.message
      );
      expect(f.target.rollupReceipt()).toBeUndefined();
    }
    expect(attempts).toBe(outcome === "不重试" ? 1 : 2);
  }
);

it("重建索引时推送打断快照清单扫描，只发布快照之后的新编辑", async () => {
  const f = await setup();
  let binding = "a".repeat(64);
  f.provider.index = async (_, cursor) => {
    const baseline = cursor?.binding !== binding;
    return {
      binding,
      baseline,
      cursor: "initial",
      rebuild: baseline ? (cursor ? "binding" : "initial") : undefined,
      names: baseline ? [...f.objects.keys()] : [],
    };
  };
  await f.sync.syncNow();
  // 多份清单跨越一次扫描让行，云端已裁剪被快照覆盖的原件。
  for (let i = 0; i < 5; i++) {
    f.target.write(db => db.prepare("INSERT INTO folders(title) VALUES(?)").run(String(i)));
    await f.sync.syncNow();
    await publishReplicaRollup(f.provider, await prepareReplicaRollupSource(f.target, 1));
  }
  const eventNames = () => [...f.objects.keys()].filter(name => name.startsWith(f.sync.eventsRoot));
  const archived = new Set(eventNames());
  expect(archived.size).toBeGreaterThan(0);
  for (const name of archived) f.objects.delete(name);
  binding = "b".repeat(64);
  const get = f.provider.get.bind(f.provider);
  let notified = false;
  f.provider.get = async name => {
    if (!notified && name.includes("/rollups/manifests/")) {
      notified = true;
      f.changed();
    }
    return get(name);
  };
  f.target.write(db => db.exec("INSERT INTO folders(title) VALUES('new')"));
  await f.sync.syncNow();
  expect(notified).toBe(true);
  expect(eventNames().filter(name => archived.has(name))).toEqual([]);
  const fresh = f.target
    .frames()
    .map(frame => f.sync.eventsRoot + bytesHash(frame) + ".bin")
    .filter(name => !archived.has(name));
  expect(fresh.length).toBeGreaterThan(0);
  expect(new Set(eventNames())).toEqual(new Set(fresh));
});

it("滚动快照正文失败保留原件与未确认水位，手动重试可接纳同一份快照", async () => {
  let blocked = false;
  const f = await setup(true, () => {
    if (blocked) throw new Error("REPLICA_CONTENT_HISTORY_HASH_MISMATCH");
  });
  await f.sync.syncNow();
  f.source.write(db => db.exec("INSERT INTO folders(title) VALUES('offline')"));
  const sender = new AutomaticReplicaSync(f.source, f.provider, 1, 600000);
  try {
    await sender.start();
  } finally {
    await sender.stop();
  }
  const rollup = await publishReplicaRollup(
    f.provider,
    await prepareReplicaRollupSource(f.source, 1)
  );
  for (const name of f.objects.keys())
    if (name.startsWith(sender.eventsRoot)) f.objects.delete(name);
  blocked = true;
  await expect(f.sync.syncNow()).rejects.toThrow("REPLICA_CONTENT_HISTORY_HASH_MISMATCH");
  expect(f.target.rollupReceipt()).toBeUndefined();
  expect(f.visible()).toEqual([]);
  blocked = false;
  await f.sync.syncNow();
  expect(f.visible()).toEqual(["offline"]);
  expect(f.target.rollupReceipt()?.id).toBe(rollup.id);
});

it("回放失败后合并重复空推送，保留最后一次推送带来的补片", async () => {
  const f = await interruptedReplay();
  const list = f.provider.list.bind(f.provider);
  let scans = 0;
  f.provider.list = async (prefix, after) => {
    if (prefix === f.sync.eventsRoot) scans++;
    return list(prefix, after);
  };
  for (let n = 0; n < 10; n++) {
    f.changed();
    await vi.advanceTimersByTimeAsync(5);
  }
  expect(scans).toBe(1);
  f.recover();
  f.source.write(db => db.exec("INSERT INTO folders(title) VALUES('second')"));
  f.remote();
  f.changed();
  await vi.advanceTimersByTimeAsync(f.retryAt - Date.now() - 1);
  expect(f.visible()).toEqual(["first", "second"]);
  expect(f.sync.retryState().failures).toBe(0);
});

it("订阅反复重连不能解除传输退避，期限内漏掉的事件到期后补拉", async () => {
  const f = await setup();
  const list = f.provider.list.bind(f.provider);
  let scans = 0;
  f.provider.list = async (prefix, after) => {
    if (prefix === f.sync.eventsRoot && ++scans === 1) throw new Error("HTTP 429");
    return list(prefix, after);
  };
  await expect(f.sync.syncNow()).rejects.toThrow("HTTP 429");
  const retry = f.sync.status.retryAt;
  if (!retry) throw new Error("传输失败后没有安排重试");
  f.source.write(db => db.exec("INSERT INTO folders(title) VALUES('missed')"));
  f.remote();
  for (let n = 0; n < 4; n++) {
    f.state("connected");
    f.changed();
    f.state("reconnecting");
    await vi.advanceTimersByTimeAsync(50);
  }
  await vi.advanceTimersByTimeAsync(retry - Date.now() - 1);
  expect(scans).toBe(1);
  expect(f.visible()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.visible()).toEqual(["missed"]);
});

it("重试定时器提前唤醒时保留原期限，到期后无新推送也能补发离线事务", async () => {
  const f = await setup();
  const list = f.provider.list.bind(f.provider);
  let offline = true;
  f.provider.list = async (prefix, after) => {
    if (offline && prefix === f.sync.eventsRoot) throw new Error("offline");
    return list(prefix, after);
  };
  await expect(f.sync.syncNow()).rejects.toThrow("offline");
  const first = f.sync.status.retryAt;
  if (first === undefined) throw new Error("首次失败未安排重试");
  await vi.advanceTimersByTimeAsync(first - Date.now());
  const retry = f.sync.status.retryAt;
  if (retry === undefined || retry <= first) throw new Error("再次失败未安排重试");

  f.target.write(db => db.exec("INSERT INTO folders(title) VALUES('offline')"));
  offline = false;
  f.state("connected");
  await vi.advanceTimersByTimeAsync(retry - Date.now() - 1);
  // 模拟三端断网重连时，计时器到期而系统时间还差一毫秒的情况。
  vi.setSystemTime(Date.now() - 1);
  await vi.advanceTimersByTimeAsync(1);
  const [frame] = f.target.frames();
  const name = f.sync.eventsRoot + bytesHash(frame) + ".bin";
  expect(f.sync.status.retryAt).toBe(retry);
  expect(f.objects.has(name)).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  const uploaded = f.objects.get(name);
  expect(uploaded && Buffer.from(uploaded)).toEqual(Buffer.from(frame));
  expect(f.sync.status.phase).toBe("idle");
  expect(f.sync.retryState().failures).toBe(0);
});

it("游标在分页中连续失效时结束本轮，恢复后从基线补齐原件", async () => {
  const f = await setup();
  await f.sync.syncNow();
  f.source.write(db => db.exec("INSERT INTO folders(title) VALUES('retained')"));
  f.remote();
  let baselines = 0,
    expired = true;
  f.provider.changes = async (prefix, cursor) => {
    if (cursor && expired) throw new ReplicaProviderCursorExpired();
    if (!cursor && ++baselines > 2) throw new Error("重复扫描");
    const { names } = await f.provider.list(prefix);
    return { names, cursor: "head", hasMore: expired };
  };
  await expect(f.sync.syncNow()).rejects.toThrow("同步变更游标连续失效");
  expect(f.visible()).toEqual([]);
  expect(f.sync.status.retryAt).toBeGreaterThan(Date.now());
  expired = false;
  baselines = 0;
  await f.sync.syncNow();
  expect(f.visible()).toEqual(["retained"]);
});

it("重建会话后重连和空推送不重算也不推迟期限，原输入到期自动提交", async () => {
  const f = await interruptedReplay();
  const attempts = f.attempts();
  const state = f.sync.retryState();
  await f.sync.stop();
  const resumed = new AutomaticReplicaSync(f.target, f.session, 1);
  cleanup.push(() => resumed.stop());
  resumed.restoreRetryState(state);
  await resumed.start({ foreground: false });
  await vi.waitFor(() => expect(f.counts().watches).toBe(2));
  f.recover();
  f.state("connected");
  await vi.advanceTimersByTimeAsync(100);
  f.changed();
  await vi.advanceTimersByTimeAsync(f.retryAt - Date.now() - 1);
  expect(f.attempts()).toBe(attempts);
  expect(resumed.status.retryAt).toBe(f.retryAt);
  await vi.advanceTimersByTimeAsync(1);
  await vi.waitFor(() => expect(f.visible()).toEqual(["first"]));
  expect(resumed.retryState().failures).toBe(0);
});

it("不兼容原件暂缓重试时仍接收推送的独立修改，不确认异常队列", async () => {
  const f = await setup();
  const bytes = Buffer.from('{"protocol":99}');
  f.objects.set(f.sync.eventsRoot + bytesHash(bytes) + ".bin", bytes);
  await expect(f.sync.syncNow()).rejects.toThrow();
  const retryAt = f.sync.status.retryAt;
  if (retryAt === undefined) throw new Error("未安排拒收原件的复查");
  f.source.write(db => db.exec("INSERT INTO folders(title) VALUES('independent')"));
  f.remote();
  f.changed();
  await vi.waitFor(() => expect(f.visible()).toEqual(["independent"]));
  expect(Date.now()).toBeLessThan(retryAt);
  expect(f.sync.status).toMatchObject({ phase: "error", backlog: { incompatible: true } });
});

it("回放退避期间新收件可唤醒原输入，无需等待定时重试", async () => {
  const f = await interruptedReplay();
  f.recover();
  f.source.write(db => db.exec("INSERT INTO folders(title) VALUES('second')"));
  f.remote();
  f.changed();
  await vi.waitFor(() => expect(f.visible()).toEqual(["first", "second"]));
  expect(Date.now()).toBeLessThan(f.retryAt);
  expect(f.sync.status.retryAt).toBeUndefined();
});

it("推送在低频周期前即时拉取，重复唤醒和重连补偿保留全部原事件", async () => {
  const f = await setup();
  f.state("connected");
  await vi.waitFor(() => expect(f.sync.status.phase).toBe("idle"));
  f.source.write(db => db.exec("INSERT INTO folders(title)VALUES('push')"));
  f.remote();
  for (let n = 0; n < 100; n++) f.changed();
  await vi.waitFor(() => expect(f.visible()).toEqual(["push"]));
  f.state("reconnecting");
  f.source.write(db => db.exec("INSERT INTO folders(title)VALUES('missed-a')"));
  f.source.write(db => db.exec("INSERT INTO folders(title)VALUES('missed-b')"));
  f.remote();
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.visible()).toEqual(["push"]);
  f.state("connected");
  await vi.waitFor(() => expect(f.visible()).toEqual(["missed-a", "missed-b", "push"]));
  expect(f.target.frames().map(bytesHash).sort()).toEqual(f.source.frames().map(bytesHash).sort());
  expect(f.counts().connections).toBe(1);
});

it("新进度先于状态轮询到达时不沿用上轮完成状态，待上传、失败或积压清除后才确认", () => {
  const idle = { phase: "idle", lastCheckedAt: 10 } as const;
  const quiet = { ...idle, phase: "syncing", quietCheck: true } as const;
  const progress = { stage: "syncing-resources", completed: 25, total: 92 } as const;
  for (const state of [idle, quiet]) {
    expect(replicaSyncState({ ...state, progress })).toMatchObject({
      syncing: true,
      confirmed: false,
    });
    expect(
      replicaSyncState({ ...state, resources: { examined: 1, pending: 1, failed: [] } }).confirmed
    ).toBe(false);
    expect(
      replicaSyncState({
        ...state,
        resources: { examined: 1, pending: 0, failed: [{ id: "file", error: "offline" }] },
      }).confirmed
    ).toBe(false);
    expect(replicaSyncState({ ...state, pendingLocal: true }).confirmed).toBe(false);
    expect(
      replicaSyncState({
        ...state,
        backlog: { waiting: false, invalid: false, conflict: true, incompatible: false },
      }).confirmed
    ).toBe(false);
    expect(replicaSyncState(state).confirmed).toBe(true);
  }
});

it("实时连接空闲时延后兜底，空检查不展示传输或刷新数据同步时间，推送仍即时可见", async () => {
  const f = await setup();
  f.state("connected");
  await vi.waitFor(() => expect(f.sync.status.lastCheckedAt).toBeDefined());
  const before = f.sync.status;
  const visible: string[] = [];
  const observations = new Set<string>();
  f.sync.onStatus(status => {
    if (status.quietCheck && status.checkObservation?.detail)
      observations.add(status.checkObservation.detail);
    if (status.progress || (status.phase === "syncing" && !status.quietCheck))
      visible.push(status.progress?.stage ?? status.phase);
  });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.sync.status.lastCheckedAt).toBe(before.lastCheckedAt);
  await vi.advanceTimersByTimeAsync(14 * 60_000);
  expect(f.sync.status.lastCheckedAt).toBeGreaterThan(before.lastCheckedAt!);
  expect(f.sync.status.lastSyncedAt).toBe(before.lastSyncedAt);
  expect(visible).toEqual([]);
  expect(observations.has("list-remote")).toBe(true);
  expect(f.sync.diagnostics.snapshot().recent).toContainEqual(
    expect.objectContaining({
      trigger: "poll",
      payloadKind: "check",
      uploadBytes: 0,
      downloadBytes: 0,
    })
  );
  f.source.write(db => db.exec("INSERT INTO folders(title)VALUES('push')"));
  f.remote();
  f.changed();
  await vi.waitFor(() => expect(f.visible()).toEqual(["push"]));
  expect(visible).toContain("downloading-changes");
  expect(f.sync.status.lastSyncedAt).toBeGreaterThan(before.lastCheckedAt!);
  expect(f.sync.diagnostics.snapshot().recent).toContainEqual(
    expect.objectContaining({
      trigger: "push",
      payloadKind: "events",
      downloadBytes: f.source.frames()[0]!.byteLength,
    })
  );
});

it("提交合并期可以准备本机原件，暂停须等准备退出且不能提前发布", async () => {
  const f = await setup();
  f.state("connected");
  await vi.waitFor(() => expect(f.sync.status.phase).toBe("idle"));
  const pending = Promise.withResolvers<void>();
  const before = new Set(f.objects.keys());
  let prepared = false;
  Object.assign(f.target, {
    async prepareLocal() {
      prepared = true;
      await pending.promise;
    },
  });
  f.target.write(db => db.exec("INSERT INTO folders(title)VALUES('pending')"));
  let stopped = false;
  const stop = f.sync.stop().then(() => {
    stopped = true;
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(prepared).toBe(true);
    expect(stopped).toBe(false);
  } finally {
    pending.resolve();
    await stop;
  }
  expect(new Set(f.objects.keys())).toEqual(before);
  expect(f.visible()).toEqual(["pending"]);
});

it("后台先触发重绑时，停在旧目标检查之后的前台写入不能越过新协议检查", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const store = await peer(undefined, ":memory:", "rebind", {
    storeOptions: { protocolEpoch: 1, compatibleReadEpochs: [] },
  });
  const pools = [new Map<string, Uint8Array>(), new Map<string, Uint8Array>()];
  let active = 0;
  const provider = new ReplicaProviderSession(async () => {
    const index = active,
      pool = pools[index];
    return {
      isCurrent: () => index === active,
      async get(name) {
        return pool.get(name);
      },
      async putImmutable(name, bytes) {
        pool.set(name, bytes.slice());
      },
      async list(prefix) {
        return { names: [...pool.keys()].filter(name => name.startsWith(prefix)).sort() };
      },
    };
  });
  const resume = Promise.withResolvers<void>(),
    paused = Promise.withResolvers<void>(),
    inspect = Promise.withResolvers<void>(),
    inspected = Promise.withResolvers<void>();
  const sync = new AutomaticReplicaSync(
    store,
    provider,
    1,
    60000,
    undefined,
    undefined,
    undefined,
    async context => {
      await inspect.promise;
      try {
        await provider.get(context.dataRoot + "rollups/parts/" + "0".repeat(64) + ".bin");
      } finally {
        inspected.resolve();
      }
    },
    undefined,
    undefined,
    undefined,
    undefined,
    "idle"
  );
  cleanup.push(async () => {
    resume.resolve();
    inspect.resolve();
    await sync.stop();
    await provider.close();
    store.close();
  });
  await sync.start();
  await vi.advanceTimersByTimeAsync(60001);
  const incompatible = sync.libraryRoot + "schema/epoch-2/3/" + store.profile.hash + ".json";
  pools[1].set(incompatible, new Uint8Array());
  const frames = store.framesPage.bind(store);
  vi.spyOn(store, "framesPage").mockImplementationOnce(async (...args) => {
    paused.resolve();
    await resume.promise;
    return frames(...args);
  });
  store.write(db => db.exec("INSERT INTO folders(title) VALUES('kept')"));
  const finished = expect(sync.flush()).rejects.toThrow(/EPOCH/);
  await paused.promise;
  active = 1;
  inspect.resolve();
  await inspected.promise;
  await vi.advanceTimersByTimeAsync(0);
  resume.resolve();
  await finished;
  expect([...pools[1].keys()]).toEqual([incompatible]);
  expect(store.driver.db.prepare("SELECT title FROM folders").pluck().get()).toBe("kept");
});

it("订阅就绪时用完在途的附件证明并补收连接前的编辑，真实推送仍能抢占", async () => {
  const f = await setup();
  await f.sync.stop();
  const decisions: boolean[] = [];
  const sync = new AutomaticReplicaSync(f.target, f.provider, 1, 60000, async (_, context) => {
    if (!decisions.length) {
      f.source.write(db => db.exec("INSERT INTO folders(title)VALUES('before')"));
      f.remote();
      f.state("connected");
      decisions.push(!!context.shouldYield?.("proofs"), !!context.shouldYield?.());
    } else if (decisions.length === 2) {
      f.source.write(db => db.exec("INSERT INTO folders(title)VALUES('after')"));
      f.remote();
      f.changed();
      decisions.push(!!context.shouldYield?.("proofs"));
    }
    return { examined: 0, pending: 0, failed: [] };
  });
  cleanup.push(() => sync.stop());
  await sync.start();
  expect(decisions).toEqual([false, true, true]);
  expect(f.visible()).toEqual(["after", "before"]);
});

it("空闲整理跨过无变化的定时检查仍能继续，手动收发到达时让出", async () => {
  const f = await setup();
  await f.sync.stop();
  const store = await peer(f.source.checkpoint(), ":memory:", "poll-maintenance", {
    storeOptions: { protocolEpoch: 1, compatibleReadEpochs: [] },
  });
  const release = Promise.withResolvers<void>();
  let shouldYield: (() => boolean) | undefined;
  const sync = new AutomaticReplicaSync(
    store,
    f.provider,
    1,
    60000,
    undefined,
    undefined,
    undefined,
    async context => {
      shouldYield = context.shouldYield;
      await release.promise;
    },
    undefined,
    undefined,
    undefined,
    undefined,
    "idle"
  );
  cleanup.push(async () => {
    release.resolve();
    await sync.stop();
    store.close();
  });
  await sync.start();
  await vi.advanceTimersByTimeAsync(60001);
  expect(shouldYield?.()).toBe(false);
  const checked = sync.status.lastCheckedAt;
  await vi.advanceTimersByTimeAsync(120002);
  if (checked === undefined) throw new Error("尚未完成首轮检查");
  expect(sync.status.lastCheckedAt).toBeGreaterThan(checked);
  expect(shouldYield?.()).toBe(false);
  await sync.syncNow();
  expect(shouldYield?.()).toBe(true);
});

// 实库滚动发布期间一次推送曾排队 40 分钟，后台核验未完成时也必须能接收原件。
it("桌面整理只在空闲轮次运行，核验期间推送和手动同步仍可完成，停用后拒绝迟到接纳", async () => {
  const f = await setup();
  await f.sync.stop();
  const target = await peer(f.source.checkpoint(), ":memory:", "idle-maintenance", {
    storeOptions: { protocolEpoch: 1, compatibleReadEpochs: [] },
  });
  const observed: string[][] = [];
  const release = Promise.withResolvers<void>();
  const pageStarted = Promise.withResolvers<void>();
  const finishPage = Promise.withResolvers<void>();
  const stopRequested = Promise.withResolvers<void>();
  let nextPage: unknown;
  let adopted = false;
  const sync = new AutomaticReplicaSync(
    target,
    f.provider,
    1,
    undefined,
    undefined,
    undefined,
    undefined,
    async context => {
      context.check();
      observed.push(
        target.driver.db
          .prepare("SELECT title FROM folders ORDER BY title")
          .pluck()
          .all() as string[]
      );
      await release.promise;
      await context.exclusive?.(async () => {
        pageStarted.resolve();
        await finishPage.promise;
      });
      await context.exclusive?.(async () => {
        nextPage = target.driver.db
          .prepare("SELECT title FROM folders ORDER BY title")
          .pluck()
          .all();
      });
      await stopRequested.promise;
      await context.exclusive?.(async () => {
        adopted = true;
      });
    },
    undefined,
    undefined,
    undefined,
    undefined,
    "idle"
  );
  cleanup.push(async () => {
    release.resolve();
    finishPage.resolve();
    stopRequested.resolve();
    await sync.stop();
    target.close();
  });
  await sync.start();
  await sync.syncNow();
  expect(observed).toEqual([]);
  f.source.write(db => db.exec("INSERT INTO folders(title) VALUES('arrived')"));
  for (const frame of f.source.frames())
    f.objects.set(sync.eventsRoot + bytesHash(frame) + ".bin", frame);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(target.driver.db.prepare("SELECT title FROM folders").pluck().get()).toBe("arrived");
  expect(observed).toEqual([]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(observed).toEqual([["arrived"]]);
  expect(sync.status.phase).toBe("idle");
  f.source.write(db => db.exec("INSERT INTO folders(title) VALUES('during')"));
  f.remote();
  f.changed();
  await vi.waitFor(() => {
    expect(
      target.driver.db.prepare("SELECT title FROM folders ORDER BY title").pluck().all()
    ).toEqual(["arrived", "during"]);
  });
  await sync.syncNow();
  expect(sync.status.recentRounds?.[0]).toMatchObject({ trigger: "manual", outcome: "no-change" });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(observed).toEqual([["arrived"]]);
  release.resolve();
  await pageStarted.promise;
  f.source.write(db => db.exec("INSERT INTO folders(title) VALUES('between')"));
  f.remote();
  const manual = sync.syncNow();
  finishPage.resolve();
  await manual;
  await vi.waitFor(() => expect(nextPage).toEqual(["arrived", "between", "during"]));
  const stopping = sync.stop();
  stopRequested.resolve();
  await stopping;
  expect(adopted).toBe(false);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(observed).toEqual([["arrived"]]);
});

it("目录拉取前的设备核验超时可追溯到失败轮次，重试成功后仍能区分耗时", async () => {
  const f = await setup();
  // 移动端反馈中，归档接口等待十秒后失败，整段时间都落在未计时区间。
  f.provider.prepareArchiveActor = async () => {
    await vi.advanceTimersByTimeAsync(10_000);
    throw new Error("offline");
  };
  await expect(f.sync.syncNow()).rejects.toThrow("offline");
  const { recent } = f.sync.diagnostics.snapshot();
  expect(recent).toContainEqual(
    expect.objectContaining({ action: "unconfirmed", step: "archive-actor", durationMs: 10_000 })
  );
  expect(recent.some(event => event.step === "round-unmeasured")).toBe(false);

  f.provider.prepareArchiveActor = async () => {
    await vi.advanceTimersByTimeAsync(800);
  };
  await f.sync.syncNow();
  expect(f.sync.diagnostics.snapshot().recent).toContainEqual(
    expect.objectContaining({ step: "archive-actor", durationMs: 800, state: "complete" })
  );
});

it("移动工作线程被上一笔捕获占用时，轮次准备的等待可单独追溯", async () => {
  const f = await setup();
  const entered = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  f.target.setDiagnosticRound = async () => {
    entered.resolve();
    await ready.promise;
  };
  const task = f.sync.syncNow();
  try {
    await entered.promise;
    await vi.advanceTimersByTimeAsync(30_000);
  } finally {
    ready.resolve();
  }
  await task;
  expect(f.sync.diagnostics.snapshot().recent).toContainEqual(
    expect.objectContaining({ step: "round-setup", durationMs: 30_000, state: "complete" })
  );
});

it("推送原件可提前读取，但本机检查完成前不接纳，损坏时下一轮仍可重收", async () => {
  const f = await setup();
  const changes: string[] = [];
  f.provider.index = async (_scope, cursor) => ({
    binding: "a".repeat(64),
    names: changes.slice(Number(cursor?.cursor ?? 0)),
    cursor: String(changes.length),
    baseline: !cursor,
  });
  await f.sync.syncNow();
  f.source.write(db => db.exec("INSERT INTO folders(title)VALUES('arrived')"));
  f.remote();
  const name = f.sync.eventsRoot + bytesHash(f.source.frames()[0]!) + ".bin";
  changes.push(name);
  const check = Promise.withResolvers<boolean>();
  const reading = Promise.withResolvers<void>();
  Object.assign(f.target, { resourceCollectionHeld: () => check.promise });
  let damaged = true;
  f.provider.getListed = async path => {
    if (path !== name) return f.provider.get(path);
    reading.resolve();
    return damaged ? new Uint8Array([0]) : f.provider.get(path);
  };
  try {
    f.changed();
    await vi.advanceTimersByTimeAsync(32);
    await reading.promise;
    expect(f.visible()).toEqual([]);
  } finally {
    check.resolve(false);
  }
  await vi.waitFor(() => expect(f.sync.status.phase).toBe("error"));
  expect(f.visible()).toEqual([]);
  damaged = false;
  await f.sync.syncNow();
  expect(f.visible()).toEqual(["arrived"]);
});

it("已确认的正文准备与目录读取可并行，原生转换完成前不发件", async () => {
  const f = await setup();
  f.state("connected");
  await f.sync.syncNow();
  const before = new Set(f.objects.keys());
  const release = Promise.withResolvers<void>();
  let listed = false;
  let queued = true;
  let converting = false;
  f.provider.index = async () => {
    listed = true;
    return undefined;
  };
  Object.assign(f.target, {
    // 手机工作线程串行处理命令，排在转换之后的标记也会等待同一回执。
    async setDiagnosticRound() {
      if (converting) await release.promise;
    },
    async prepareLocal() {
      if (!queued) return;
      converting = true;
      await release.promise;
      converting = false;
      queued = false;
      f.target.write(db => db.exec("INSERT INTO folders(title)VALUES('ready')"));
    },
    async settleLocal() {
      await release.promise;
      return { pending: queued, sequence: f.target.localSequence(), backlog: f.target.backlog() };
    },
  });
  try {
    const since = Date.now();
    await vi.advanceTimersByTimeAsync(1000);
    f.sync.localCommitted({ since, pending: async () => queued });
    await vi.waitFor(() => expect(listed).toBe(true));
    expect(converting).toBe(true);
    expect(new Set(f.objects.keys())).toEqual(before);
  } finally {
    release.resolve();
  }
  await vi.waitFor(() => expect(f.sync.status.phase).toBe("idle"));
  const frame = f.target.frames().at(-1);
  if (!frame) throw new Error("没有已发布的正文");
  const sent = f.objects.get(`${f.sync.eventsRoot}${bytesHash(frame)}.bin`);
  expect(sent && Buffer.from(sent)).toEqual(Buffer.from(frame));
});

it("目录请求未返回时先整理本机捕获，发布仍等待远端检查", async () => {
  const f = await setup();
  const listing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.provider.index = async () => {
    listing.resolve();
    await release.promise;
    return undefined;
  };
  let pending = true;
  Object.assign(f.target, {
    async prepareLocal() {
      if (!pending) return;
      pending = false;
      f.target.write(db => db.exec("INSERT INTO folders(title)VALUES('queued')"));
    },
  });
  const sync = f.sync.syncNow();
  try {
    await listing.promise;
    f.sync.localCommitted();
    await vi.waitFor(() => expect(f.visible()).toEqual(["queued"]));
    expect(f.objects.size).toBe(0);
  } finally {
    release.resolve();
  }
  await sync;
  const frame = f.target.frames().at(-1);
  if (!frame) throw new Error("本机提交未进入发件队列");
  const saved = f.objects.get(`${f.sync.eventsRoot}${bytesHash(frame)}.bin`);
  expect(saved && Buffer.from(saved)).toEqual(Buffer.from(frame));
});

// Android 目录已返回后，未确认的捕获曾被当成成功，维护查询随即再次核验整库。
it("目录返回后显示本机整理，持续写入时保留原件并退避，恢复后再发布", async () => {
  const f = await setup();
  await f.sync.syncNow();
  const listed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.provider.index = async () => {
    listed.resolve();
    return undefined;
  };
  let busy = true;
  Object.assign(f.target, {
    async prepareLocal() {
      await release.promise;
      if (busy) throw new Error("REPLICA_CAPTURE_PENDING: 本机仍在写入");
    },
  });
  f.target.write(db => db.exec("INSERT INTO folders(title)VALUES('retained')"));
  const frame = f.target.frames().at(-1);
  if (!frame) throw new Error("本机编辑未进入发件队列");
  const name = f.sync.eventsRoot + bytesHash(frame) + ".bin";
  const sync = f.sync.syncNow();
  const rejected = expect(sync).rejects.toThrow("REPLICA_CAPTURE_PENDING");
  try {
    await listed.promise;
    await vi.advanceTimersByTimeAsync(0);
    expect(f.sync.status.progress?.stage).toBe("preparing-local");
  } finally {
    release.resolve();
    await rejected;
  }
  const retryAt = f.sync.status.retryAt;
  if (!retryAt || retryAt <= Date.now()) throw new Error("未等待本机写入结束");
  expect(f.objects.has(name)).toBe(false);
  busy = false;
  await vi.advanceTimersByTimeAsync(retryAt - Date.now());
  const saved = f.objects.get(name);
  expect(saved && Buffer.from(saved)).toEqual(Buffer.from(frame));
});

it.each(["开始前", "进行中", "增量同步中"])(
  "离线追赶设备声明%s追加句号，对端在积压清空前就能应用修改",
  async timing => {
    const f = await setup();
    f.target.write(db => db.exec("INSERT INTO notes(title,body) VALUES('test','正文')"));
    await f.sync.syncNow();
    const { source, epoch, actor } = f.source.configuration;
    const root = libraryObjectRoot(source, epoch) + "peers/" + bytesHash(Buffer.from(actor)) + "/";
    // iPhone 在设备回读被编辑打断后，每轮都重列数千个对象，正文只能排在目录后面。
    let baselines = 0;
    if (timing === "增量同步中") {
      f.provider.index = async (_scope, cursor) => {
        if (!cursor) baselines++;
        const keys = [...f.objects.keys()];
        return {
          binding: "a".repeat(64),
          baseline: !cursor,
          names: cursor
            ? keys.slice(Number(cursor.cursor))
            : keys.filter(name => name.startsWith(f.sync.eventsRoot)),
          cursor: String(keys.length),
        };
      };
    }
    const template = decodeReplicaPeerRecord(
      f.source.preparePeerWatermark({ schemaRevision: 1, now: 1 })
    );
    // Android 事故日志在截止时已连续收取 119 条声明，期间本机编辑一直没有发出。
    const remaining = new Set<string>();
    const addPeer = (sequence: number) => {
      const bytes = encodeReplicaPeerRecord({
        ...template,
        sequence: String(sequence),
        updatedAt: sequence,
      });
      const name = root + bytesHash(bytes) + ".json";
      f.objects.set(name, bytes);
      remaining.add(name);
    };
    for (let sequence = 1; sequence <= 119; sequence++) addPeer(sequence);
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const get = f.provider.get.bind(f.provider);
    f.provider.get = async name => {
      if (remaining.has(name)) {
        entered.resolve();
        await released.promise;
        remaining.delete(name);
      }
      return get(name);
    };
    const put = f.provider.putImmutable.bind(f.provider);
    let visibleDuringCatchup: unknown;
    f.provider.putImmutable = async (name, bytes) => {
      await put(name, bytes);
      if (!name.startsWith(f.sync.eventsRoot) || !remaining.size) return;
      for (const [key, frame] of f.objects)
        if (key.startsWith(f.sync.eventsRoot)) await f.source.receive(Buffer.from(frame));
      f.source.reconcile();
      visibleDuringCatchup = f.source.driver.db.prepare("SELECT body FROM notes").pluck().get();
    };
    const edit = () =>
      f.target.write(db => db.exec("UPDATE notes SET body=body||'。' WHERE title='test'"));
    if (timing === "开始前") {
      await f.sync.stop();
      edit();
      released.resolve();
      f.sync.configure({ ...f.sync.configuration, syncOnForeground: true });
      await f.sync.start();
    } else {
      const round = f.sync.syncNow();
      try {
        await Promise.race([
          entered.promise,
          round.then(() => {
            throw new Error("未进入设备补收");
          }),
        ]);
        if (timing === "增量同步中") addPeer(120);
        edit();
      } finally {
        released.resolve();
      }
      await round;
    }
    expect(visibleDuringCatchup).toBe("正文。");
    expect(remaining.size).toBe(0);
    if (timing === "增量同步中") expect(baselines).toBe(1);
    expect(f.target.peerView().devices.find(device => device.actor === actor)?.state).toBe(
      "active"
    );
  }
);

it("其他设备的进度回读挂起时先发本机修改，回读完成后才接纳该设备", async () => {
  const f = await setup();
  const names: string[] = [];
  Object.assign(f.provider, { targetIdentity: "storage-A" });
  f.provider.index = async (_scope, cursor) => ({
    binding: "a".repeat(64),
    baseline: !cursor,
    names: names.slice(Number(cursor?.cursor ?? 0)),
    cursor: String(names.length),
  });
  f.state("connected");
  await f.sync.syncNow();
  const { actor, source, epoch } = f.source.configuration;
  const record = f.source.preparePeerWatermark({ schemaRevision: 1, now: 1 });
  const name =
    libraryObjectRoot(source, epoch) +
    "peers/" +
    bytesHash(Buffer.from(actor)) +
    "/" +
    bytesHash(record) +
    ".json";
  const reading = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const get = f.provider.get.bind(f.provider);
  f.provider.get = async key => {
    if (key !== name) return get(key);
    reading.resolve();
    await release.promise;
    return record;
  };
  names.push(name);
  try {
    f.changed();
    await vi.advanceTimersByTimeAsync(50);
    await reading.promise;
    f.target.write(db => db.exec("INSERT INTO folders(title)VALUES('priority')"));
    const frame = f.target.frames().at(-1);
    if (!frame) throw new Error("本机编辑缺少发件原件");
    await vi.advanceTimersByTimeAsync(300);
    const sent = f.objects.get(f.sync.eventsRoot + bytesHash(frame) + ".bin");
    expect(sent && Buffer.from(sent)).toEqual(Buffer.from(frame));
    expect(f.sync.status.peers?.devices.some(d => d.actor === actor)).toBe(false);
  } finally {
    release.resolve();
  }
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.sync.status.peers?.devices.some(d => d.actor === actor && d.state === "active")).toBe(
    true
  );
});

it.each(["同一目标", "本机插入修改", "切换目标"])(
  "正文合并中的设备声明预读只发一次，不能跨目标接纳 (%s)",
  async mode => {
    const f = await setup();
    Object.assign(f.provider, { targetIdentity: "storage-A" });
    await f.sync.syncNow();
    const { source, epoch, actor } = f.source.configuration;
    const prefix =
      libraryObjectRoot(source, epoch) + "peers/" + bytesHash(Buffer.from(actor)) + "/";
    const template = decodeReplicaPeerRecord(
      f.source.preparePeerWatermark({ schemaRevision: 1, now: 1 })
    );
    const digests: string[] = [];
    for (let n = 1; n <= 150; n++) {
      const bytes = encodeReplicaPeerRecord({ ...template, sequence: String(n), updatedAt: n });
      const digest = bytesHash(bytes);
      digests.push(digest);
      f.objects.set(prefix + digest + ".json", bytes);
      f.source.write(db => db.prepare("INSERT INTO folders(title)VALUES(?)").run(String(n)));
    }
    f.remote();
    const get = f.provider.get.bind(f.provider);
    const held = Promise.withResolvers<void>();
    const reads = new Map<string, number>();
    let merged = false;
    const known = f.target.knownPeerRecords.bind(f.target);
    let admitting = false,
      admitted = 0;
    f.provider.get = async name => {
      // 全部接纳后仍需独立回读最新水位，不能从预读缓存确认发布。
      if (name.startsWith(prefix) && admitted < digests.length) {
        reads.set(name, (reads.get(name) ?? 0) + 1);
        if (reads.size === 1) await held.promise;
      }
      return get(name);
    };
    Object.assign(f.target, {
      knownPeerRecords(ids: readonly string[]) {
        if (merged && ids.some(id => digests.includes(id))) admitting = true;
        return known(ids);
      },
      async receivePeerBatch(values: Uint8Array[]) {
        admitted += values.length;
        return values.map(bytes => f.target.receivePeer(bytes));
      },
      async reconcileRemote() {
        if (!merged) {
          await vi.waitFor(() => expect(reads.size).toBeGreaterThan(1));
          expect(known(digests)).toEqual([]);
          merged = true;
          if (mode === "切换目标") {
            Object.assign(f.provider, { targetIdentity: "storage-B" });
            for (const key of f.objects.keys()) if (key.startsWith(prefix)) f.objects.delete(key);
          }
        }
        return f.target.reconcile();
      },
    });
    const run = f.sync.syncNow();
    try {
      await vi.waitFor(() => expect(mode === "切换目标" ? merged : admitting).toBe(true));
      if (mode === "本机插入修改") {
        f.target.write(db => db.exec("INSERT INTO folders(title)VALUES('priority')"));
        const frame = f.target.frames().at(-1);
        if (!frame) throw new Error("本机编辑缺少发件原件");
        await vi.waitFor(() =>
          expect(f.objects.has(f.sync.eventsRoot + bytesHash(frame) + ".bin")).toBe(true)
        );
      }
      expect(known(digests)).toEqual([]);
    } finally {
      held.resolve();
      await run;
    }
    expect(new Set(known(digests).map(row => row.digest))).toEqual(
      new Set(mode === "切换目标" ? [] : digests)
    );
    expect(new Set(reads.values())).toEqual(new Set([1]));
    expect(f.visible()).toHaveLength(mode === "本机插入修改" ? 151 : 150);
  }
);

it("设备声明分批入库时切换目标，旧目录未接纳的声明不能推进水位", async () => {
  const f = await setup();
  Object.assign(f.provider, { targetIdentity: "storage-A" });
  await f.sync.syncNow();
  const { source, epoch, actor } = f.source.configuration;
  const root = libraryObjectRoot(source, epoch) + "peers/" + bytesHash(Buffer.from(actor)) + "/";
  const template = decodeReplicaPeerRecord(
    f.source.preparePeerWatermark({ schemaRevision: 1, now: 1 })
  );
  const hashes: string[] = [];
  for (let n = 1; n <= 32; n++) {
    const bytes = encodeReplicaPeerRecord({ ...template, sequence: String(n), updatedAt: n });
    hashes.push(bytesHash(bytes));
    f.objects.set(root + bytesHash(bytes) + ".json", bytes);
  }
  const accepted = new Set<string>();
  Object.assign(f.target, {
    async receivePeerBatch(records: readonly Uint8Array[]) {
      const results = records.map(record => f.target.receivePeer(record));
      if (!accepted.size) {
        for (const record of records) accepted.add(bytesHash(record));
        Object.assign(f.provider, { targetIdentity: "storage-B" });
        for (const hash of hashes) f.objects.delete(root + hash + ".json");
      }
      return results;
    },
  });
  // 自动重绑成功后，新目录中没有其余声明，旧预读不能绕过这次列举。
  await f.sync.syncNow();
  expect(accepted.size).toBeGreaterThan(0);
  expect(accepted.size).toBeLessThan(hashes.length);
  expect(new Set(f.target.knownPeerRecords(hashes).map(row => row.digest))).toEqual(accepted);
});

it("新设备水位写入后回读损坏时保持未确认，重新核对原件后才恢复资格", async () => {
  const f = await setup();
  await f.sync.syncNow();
  const current = () => f.target.peerView().devices.find(device => device.current);
  expect(current()?.state).toBe("active");
  const get = f.provider.get.bind(f.provider);
  const put = f.provider.putImmutable.bind(f.provider);
  let pending: string | undefined;
  f.provider.putImmutable = async (name, bytes) => {
    await put(name, bytes);
    if (name.includes("/peers/")) pending = name;
  };
  f.provider.get = name => (name === pending ? Promise.resolve(new Uint8Array([0])) : get(name));
  f.target.write(db => db.exec("INSERT INTO folders(title) VALUES('preserved')"));
  const sequence = f.target.localSequence();
  await expect(f.sync.syncNow()).rejects.toThrow("REPLICA_PEER_INVALID");
  expect(current()?.state).toBe("unconfirmed");
  expect(f.target.peerView().verified).toBe(false);
  expect(f.visible()).toEqual(["preserved"]);
  f.provider.get = get;
  await f.sync.syncNow();
  expect(current()?.state).toBe("active");
  expect(current()?.watermark?.applied[f.target.configuration.actor]).toBe(sequence);
  expect(f.target.localSequence()).toBe(sequence);
});

it("设备移除等待云端确认时收到本机编辑，确认后自动送达且旧身份不再参与同步", async () => {
  const f = await setup();
  const actor = f.source.configuration.actor;
  f.target.receivePeer(f.source.preparePeerWatermark({ schemaRevision: 1, now: 1 }));
  f.state("connected");
  await f.sync.syncNow();
  const state = () => f.sync.status.peers?.devices.find(device => device.actor === actor)?.state;
  const publishing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const put = f.provider.putImmutable.bind(f.provider);
  f.provider.putImmutable = async (name, bytes) => {
    if (name.includes("/peers/") && decodeReplicaPeerRecord(bytes).kind === "retirement") {
      publishing.resolve();
      await release.promise;
    }
    await put(name, bytes);
  };
  const removal = f.sync.retireDevice(actor);
  try {
    await publishing.promise;
    f.target.write(db => db.exec("INSERT INTO folders(title)VALUES('during removal')"));
    await vi.advanceTimersByTimeAsync(300);
    expect(state()).toBe("active");
  } finally {
    release.resolve();
    await removal;
  }
  expect(state()).toBe("retired");
  const frame = f.target.frames().at(-1);
  if (!frame) throw new Error("本机编辑缺少发件原件");
  await vi.waitFor(() => {
    const sent = f.objects.get(f.sync.eventsRoot + bytesHash(frame) + ".bin");
    expect(sent && Buffer.from(sent)).toEqual(Buffer.from(frame));
    expect(state()).toBe("retired");
  });
});

async function realtimeWithCursor(
  resources?: ConstructorParameters<typeof AutomaticReplicaSync>[4]
) {
  const f = await setup(true, undefined, resources);
  f.provider.index = async (_scope, cursor) => ({
    binding: "a".repeat(64),
    baseline: !cursor,
    names: [],
    cursor: "initial",
  });
  f.state("connected");
  await f.sync.syncNow();
  return f;
}

it("连续编辑先送达正文，空闲前合并确认设备水位，冷开不再补发", async () => {
  const f = await realtimeWithCursor();
  const own = () => f.sync.status.peers?.devices.find(device => device.current)?.watermark;
  const initial = own();
  if (!initial) throw new Error("缺少初始设备水位");
  const uploads = vi.spyOn(f.provider, "putImmutable");
  const peerUploads = () => uploads.mock.calls.filter(([name]) => name.includes("/peers/"));
  // 每秒一次的编辑曾导致每笔都发布水位，唤醒其他设备。
  for (let i = 0; i < 10; i++) {
    const title = "edit-" + i;
    f.target.write(db => db.prepare("INSERT INTO folders(title)VALUES(?)").run(title));
    await vi.advanceTimersByTimeAsync(200);
    const frame = f.target.frames().at(-1);
    if (!frame) throw new Error("本机编辑缺少发件原件");
    const saved = f.objects.get(f.sync.eventsRoot + bytesHash(frame) + ".bin");
    if (!saved) throw new Error("编辑被上一轮设备确认阻塞");
    await f.source.receive(Buffer.from(saved));
    f.source.reconcile();
    expect(
      f.source.driver.db.prepare("SELECT title FROM folders WHERE title=?").pluck().get(title)
    ).toBe(title);
    expect(own()).toEqual(initial);
    expect(f.sync.status.peers?.verified).toBe(false);
    // 三端同步在合并期提前报空闲，关闭后只能在冷启动时补传设备水位。
    expect(f.sync.status.phase).not.toBe("idle");
    await vi.advanceTimersByTimeAsync(800);
    expect(own()).toEqual(initial);
  }
  await vi.advanceTimersByTimeAsync(30000);
  expect(f.sync.status.phase).toBe("idle");
  expect(own()?.applied[f.target.configuration.actor]).toBe(f.target.localSequence());
  expect(f.sync.status.peers?.verified).toBe(true);

  expect(peerUploads()).toHaveLength(1);
  uploads.mockClear();
  await f.sync.stop();
  const reopened = new AutomaticReplicaSync(f.target, f.session, 1);
  try {
    await reopened.syncNow();
    expect(peerUploads()).toEqual([]);
  } finally {
    await reopened.stop();
    uploads.mockRestore();
  }
});

it("持续输入期间仍会确认进度，停止编辑后覆盖最后一笔", async () => {
  const f = await realtimeWithCursor();
  const actor = f.target.configuration.actor;
  const confirmed = () =>
    f.sync.status.peers?.devices.find(device => device.current)?.watermark?.applied[actor] ?? "0";
  for (let i = 0; i < 16; i++) {
    f.target.write(db => db.prepare("INSERT INTO folders(title) VALUES(?)").run("long-" + i));
    await vi.advanceTimersByTimeAsync(1000);
  }
  expect(BigInt(confirmed())).toBeGreaterThan(0n);
  await vi.advanceTimersByTimeAsync(30000);
  expect(confirmed()).toBe(f.target.localSequence());
  expect(f.sync.status.phase).toBe("idle");
});

it.each([true, false])(
  "附件收尾时进入后台，只在剩余时间允许时补齐合并中的水位（有余量 %s）",
  async available => {
    const held = Promise.withResolvers<void>();
    let block = false;
    const f = await realtimeWithCursor(async () => {
      if (block) await held.promise;
      return { examined: 0, pending: 0, failed: [] };
    });
    block = true;
    f.target.write(db => db.exec("INSERT INTO folders(title) VALUES('background')"));
    await vi.advanceTimersByTimeAsync(200);
    expect(f.sync.status.phase).toBe("syncing");
    expect(f.target.localPending()).toBe(true);
    f.sync.setBackgroundDeadline(Date.now() + (available ? 15000 : 100));
    await vi.advanceTimersByTimeAsync(200);
    held.resolve();
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.target.localPending()).toBe(!available);
    if (available) {
      expect(f.sync.status.phase).toBe("idle");
      expect(f.sync.status.peers?.verified).toBe(true);
    } else {
      f.sync.setBackgroundDeadline(undefined);
      await f.sync.syncNow();
      expect(f.target.localPending()).toBe(false);
    }
  }
);

it("连续写入合并且后续提交不会推迟首笔发布，关闭总闸不建立监听且手动同步仍可完整发布", async () => {
  const f = await setup();
  f.state("connected");
  await vi.waitFor(() => expect(f.sync.status.phase).toBe("idle"));
  f.target.write(db => db.exec("INSERT INTO folders(title)VALUES('local')"));
  const frame = f.target.frames().at(-1)!;
  const name = `${f.sync.eventsRoot}${bytesHash(frame)}.bin`;
  await vi.advanceTimersByTimeAsync(100);
  f.target.write(db => db.exec("INSERT INTO folders(title)VALUES('next')"));
  const next = f.target.frames().at(-1)!;
  expect(f.objects.has(name)).toBe(false);
  await vi.advanceTimersByTimeAsync(50);
  for (const bytes of [frame, next]) {
    const saved = f.objects.get(`${f.sync.eventsRoot}${bytesHash(bytes)}.bin`);
    expect(saved && Buffer.from(saved)).toEqual(Buffer.from(bytes));
  }
  const disabled = await setup(false);
  disabled.target.write(db => db.exec("INSERT INTO folders(title)VALUES('manual')"));
  await vi.advanceTimersByTimeAsync(600_000);
  expect(disabled.counts().watches).toBe(0);
  expect(disabled.objects.size).toBe(0);
  await disabled.sync.syncNow();
  expect(disabled.counts().watches).toBe(0);
  expect([...disabled.objects.keys()].some(key => key.includes("/events/"))).toBe(true);
});

it("本机提交早于订阅能力确认时，确认支持推送后无需等到轮询或重连成功", async () => {
  const f = await setup();
  f.state("unsupported");
  f.target.write(db => db.exec("INSERT INTO folders(title)VALUES('early')"));
  const frame = f.target.frames().at(-1)!;
  const name = `${f.sync.eventsRoot}${bytesHash(frame)}.bin`;
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.objects.has(name)).toBe(false);
  f.state("reconnecting");
  await vi.advanceTimersByTimeAsync(1000);
  const saved = f.objects.get(name);
  expect(saved && Buffer.from(saved)).toEqual(Buffer.from(frame));
});

it("自动同步准备期间连续提交使快照失效时等待重试，停写后发布全部修改", async () => {
  const f = await setup();
  const failures: string[] = [];
  f.sync.onStatus(status => {
    if (status.phase === "error") failures.push(status.error ?? "");
  });
  let editing = true;
  let attempts = 0;
  f.target.prepareTransfer = async () => {
    if (!editing) return;
    if (++attempts > 2) throw new Error("未让出本轮同步");
    f.target.write(db => db.prepare("INSERT INTO folders(title) VALUES(?)").run(String(attempts)));
    throw new Error(
      attempts === 1
        ? "REPLICA_CAPTURE_PENDING: 编辑待处理"
        : "REPLICA_ROLLUP_SOURCE_CHANGED: 快照已变化"
    );
  };
  f.target.write(db => db.exec("INSERT INTO folders(title) VALUES('initial')"));
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.sync.status).toMatchObject({ phase: "waiting", pendingLocal: true });
  expect(f.sync.status.retryAt).toBeGreaterThan(Date.now());
  expect(f.visible()).toEqual(["1", "2", "initial"]);
  expect(failures).toEqual([]);
  expect(f.sync.status.recentRounds?.some(round => round.outcome === "error")).not.toBe(true);
  editing = false;
  await vi.advanceTimersByTimeAsync(5000);
  expect(f.sync.status.phase).toBe("idle");
  expect(f.sync.status.retryAt).toBeUndefined();
  for (const frame of f.target.frames()) {
    const uploaded = f.objects.get(f.sync.eventsRoot + bytesHash(frame) + ".bin");
    expect(uploaded && Buffer.from(uploaded)).toEqual(Buffer.from(frame));
  }
});

it("快照失效但准备期间没有本机提交时仍报告异常", async () => {
  const f = await setup();
  f.target.prepareTransfer = async () => {
    throw new Error("REPLICA_ROLLUP_SOURCE_CHANGED: 原库变化");
  };
  f.target.write(db => db.exec("INSERT INTO folders(title) VALUES('pending')"));
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.sync.status.phase).toBe("error");
  expect(f.sync.status.error).toContain("REPLICA_ROLLUP_SOURCE_CHANGED");
});

it("在途读取遇到刚提交的本机捕获时，重新读取耐久输入且不等待网络退避", async () => {
  const f = await setup();
  await f.sync.syncNow();
  const read = f.target.framesPage.bind(f.target);
  let raced = false;
  f.target.framesPage = after => {
    if (!raced) {
      raced = true;
      f.target.write(db => db.exec("INSERT INTO folders(title)VALUES('during-read')"));
      throw new Error("REPLICA_CAPTURE_PENDING: 先转换已提交的本机输入");
    }
    return read(after);
  };
  await f.sync.syncNow();
  const frame = f.target.frames().at(-1)!;
  const uploaded = f.objects.get(f.sync.eventsRoot + bytesHash(frame) + ".bin");
  expect(uploaded && Buffer.from(uploaded)).toEqual(Buffer.from(frame));
  expect(f.sync.status.retryAt).toBeUndefined();
});

it("原生先报待捕获而提交通知尚未到达时，从队列补跑一次，持续拒绝则退出", async () => {
  const f = await setup();
  await f.sync.syncNow();
  const read = f.target.framesPage.bind(f.target);
  let pending = false;
  Object.assign(f.target, {
    prepareLocal: async () => {
      if (!pending) return;
      pending = false;
      f.target.write(db => db.exec("INSERT INTO folders(title)VALUES('durable')"));
    },
  });
  let initial = true;
  f.target.framesPage = after => {
    if (initial) {
      initial = false;
      pending = true;
      throw new Error("REPLICA_CAPTURE_PENDING: 先转换已提交的本机输入");
    }
    return read(after);
  };
  await f.sync.syncNow();
  const frame = f.target.frames().at(-1)!;
  const uploaded = f.objects.get(f.sync.eventsRoot + bytesHash(frame) + ".bin");
  expect(uploaded && Buffer.from(uploaded)).toEqual(Buffer.from(frame));
  let failures = 0;
  f.target.framesPage = () => {
    if (++failures > 2) throw new Error("待捕获反复重试");
    throw new Error("REPLICA_CAPTURE_PENDING: 先转换已提交的本机输入");
  };
  await expect(f.sync.syncNow()).rejects.toThrow("REPLICA_CAPTURE_PENDING");
});

it("持续断线仅降级轮询，同一提供方不重绑，停止后旧回调不能唤醒", async () => {
  const f = await setup();
  f.state("connected");
  await vi.waitFor(() => expect(f.sync.status.phase).toBe("idle"));
  for (let n = 0; n < 20; n++) f.state(n % 2 ? "reconnecting" : "disconnected");
  f.source.write(db => db.exec("INSERT INTO folders(title)VALUES('poll-fallback')"));
  f.remote();
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(f.visible()).toEqual(["poll-fallback"]));
  expect(f.counts().connections).toBe(1);
  expect(f.counts().closes).toBe(0);
  await f.sync.stop();
  expect(f.counts().closes).toBe(1);
  const before = f.objects.size;
  f.changed();
  f.state("connected");
  await vi.advanceTimersByTimeAsync(600_000);
  expect(f.objects.size).toBe(before);
  expect(f.sync.status.phase).toBe("stopped");
});

it("同步进行中关闭自动同步立即发布订阅状态，旧推送不能恢复连接", async () => {
  const f = await setup();
  let entered = false;
  let release: () => void = () => undefined;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const list = f.provider.list;
  f.provider.list = async (...args) => {
    entered = true;
    await gate;
    return list(...args);
  };
  try {
    f.state("connected");
    await vi.waitFor(() => expect(entered).toBe(true));
    f.sync.configure({ ...f.sync.configuration, autoSyncEnabled: false });
    expect(f.sync.status.watchState).toBe("unsupported");
    expect(f.sync.status.phase).toBe("syncing");
    f.state("connected");
    expect(f.sync.status.watchState).toBe("unsupported");
  } finally {
    release();
    await f.sync.stop();
  }
});

it("停止时失败的同步轮次保留上次真实成功时间", async () => {
  const f = await setup();
  await f.sync.syncNow();
  const { lastSyncedAt, recentRounds } = f.sync.status;
  vi.setSystemTime(Date.now() + 60_000);
  let reject: (error: Error) => void = () => undefined;
  let entered = false;
  f.provider.list = async () => {
    entered = true;
    return new Promise((_resolve, fail) => {
      reject = fail;
    });
  };
  const syncing = f.sync.syncNow();
  await vi.waitFor(() => expect(entered).toBe(true));
  const stopping = f.sync.stop();
  reject(new Error("SYNC_NETWORK_FAILED"));
  await Promise.all([syncing, stopping]);
  expect(f.sync.status.phase).toBe("stopped");
  expect(f.sync.status.lastSyncedAt).toBe(lastSyncedAt);
  expect(f.sync.status.recentRounds).toEqual(recentRounds);
  expect(f.sync.status.roundStartedAt).toBeUndefined();
  expect(f.sync.status.activeTrigger).toBeUndefined();
});

it("SDK 游标失效重新获取位置并列举基线，过滤其他库和删除记录不丢后页", async () => {
  const root = libraryObjectRoot("source", "epoch"),
    prefix = `${root}data/epoch-1/events/`;
  const first = `${prefix}${"a".repeat(64)}.bin`,
    late = `${prefix}${"b".repeat(64)}.bin`;
  let reset = false,
    listing = 0;
  const provider = new PluginReplicaProvider(
    root,
    async (method, args) => {
      if (method === "fileExists") return args[0] === late;
      if (method === "listFiles") {
        listing++;
        return [{ path: first }, { path: late }];
      }
      if (method === "listChanges") {
        const cursor = args[0];
        if (cursor === undefined) return { changes: [], cursor: "head" };
        if (reset) return { changes: [], cursor: "rebuilt", resetRequired: true };
        if (cursor === "head")
          return {
            changes: [
              { path: `tau-replica-v1/${"f".repeat(64)}/other.bin`, type: "put" },
              { path: first, type: "put" },
            ],
            cursor: "filtered",
            hasMore: true,
          };
        return {
          changes: [
            { path: first, type: "delete" },
            { path: late, type: "put" },
          ],
          cursor: "tail",
        };
      }
      throw new Error("unexpected operation");
    },
    async () => undefined,
    undefined,
    undefined,
    { listChanges: true }
  );
  expect(await provider.changes!(prefix)).toEqual({
    names: [first, late],
    cursor: "head",
    hasMore: false,
  });
  expect(await provider.changes!(prefix, "head")).toEqual({
    names: [late],
    cursor: "tail",
    hasMore: false,
  });
  reset = true;
  await expect(provider.changes!(prefix, "tail")).rejects.toBeInstanceOf(
    ReplicaProviderCursorExpired
  );
  await provider.changes!(prefix);
  expect(listing).toBe(2);
  await provider.close();
});

it("服务端重建游标后自动同步重新列举基线，保全断线期间的真实事务", async () => {
  const source = await peer(),
    target = await peer(source.checkpoint());
  const root = libraryObjectRoot(target.configuration.source, target.configuration.epoch);
  const objects = new Map<string, Uint8Array>();
  let reset = false,
    baselines = 0;
  const provider = new PluginReplicaProvider(
    root,
    async (method, args) => {
      const name = args[0] as string;
      if (method === "fileExists") return objects.has(name);
      if (method === "downloadFile") return objects.get(name);
      if (method === "createFileIfAbsent") {
        if (objects.has(name)) return false;
        objects.set(name, (args[1] as Uint8Array).slice());
        return true;
      }
      if (method === "listFiles") {
        if (name.endsWith("/events/")) baselines++;
        return [...objects.keys()].filter(key => key.startsWith(name)).map(path => ({ path }));
      }
      if (method === "listChanges") {
        if (args[0] === undefined) return { changes: [], cursor: reset ? "rebuilt" : "original" };
        return reset && args[0] !== "rebuilt"
          ? { changes: [], cursor: "rebuilt", resetRequired: true }
          : { changes: [], cursor: reset ? "rebuilt" : "original" };
      }
      throw new Error("unexpected operation");
    },
    async () => undefined,
    undefined,
    undefined,
    { listChanges: true }
  );
  const sync = new AutomaticReplicaSync(target, provider, 1);
  cleanup.push(async () => {
    await sync.stop();
    await provider.close();
    source.close();
    target.close();
  });
  await sync.start();
  const before = baselines;
  source.write(db => db.exec("INSERT INTO folders(title)VALUES('retained-after-reset')"));
  for (const frame of source.frames())
    objects.set(`${sync.eventsRoot}${bytesHash(frame)}.bin`, frame);
  reset = true;
  await sync.syncNow();
  expect(baselines).toBeGreaterThan(before);
  expect(target.driver.db.prepare("SELECT title FROM folders").pluck().all()).toEqual([
    "retained-after-reset",
  ]);
  expect(target.frames().map(bytesHash).sort()).toEqual(source.frames().map(bytesHash).sort());
});

it("重开复用本机传输回执，漏收与游标失效能补齐，换空间不沿用原确认", async () => {
  const source = await peer(),
    target = await peer(source.checkpoint());
  const root = libraryObjectRoot(source.configuration.source, source.configuration.epoch);
  const objects = new Map<string, Uint8Array>();
  const changes: string[] = [];
  let floor = 0,
    puts = 0,
    listed = 0,
    corrupt = false;
  let verifyIncoming: (() => void) | undefined;
  const connect = (store: typeof source, space: string) => {
    const provider = new PluginReplicaProvider(
      root,
      async (method, args) => {
        const path = args[0] as string;
        if (method === "listFiles") {
          // 大量无关分片会让库根目录分页耗尽预算。按业务前缀重建也必须补齐丢失事件。
          if (path === root) throw new Error("library-wide listing unavailable");
          listed++;
          return [...objects.keys()].filter(key => key.startsWith(path)).map(path => ({ path }));
        }
        if (method === "listChanges") {
          const position = path === undefined ? changes.length : Number(path);
          return {
            cursor: String(changes.length),
            resetRequired: position < floor,
            changes: changes.slice(position).map(path => ({ path, type: "put" })),
          };
        }
        if (method === "createFileIfAbsent") {
          puts++;
          if (objects.has(path)) return false;
          objects.set(path, (args[1] as Uint8Array).slice());
          changes.push(path);
          return true;
        }
        if (method === "fileExists") return objects.has(path);
        if (method === "downloadFile") {
          if (store === target && path.endsWith("/checkpoint.json")) verifyIncoming?.();
          if (corrupt && path.includes("/events/")) return new Uint8Array([0]);
          return objects.get(path);
        }
        throw new Error("unexpected operation");
      },
      async () => undefined,
      undefined,
      undefined,
      { listChanges: true },
      undefined,
      { pluginId: "test.sync", config: { space } }
    );
    const sync = new AutomaticReplicaSync(store, provider);
    cleanup.push(async () => {
      await sync.stop();
      await provider.close();
    });
    return sync;
  };
  cleanup.push(async () => {
    source.close();
    target.close();
  });
  const sender = connect(source, "original");
  source.write(db => db.exec("INSERT INTO folders(title) VALUES ('first')"));
  await sender.start();
  const reader = connect(target, "original");
  await reader.start();
  await reader.stop();
  puts = listed = 0;
  const resumed = connect(target, "original");
  await resumed.start();
  expect({ puts, listed }).toEqual({ puts: 0, listed: 0 });
  source.write(db => db.exec("INSERT INTO folders(title) VALUES ('second')"));
  await sender.flush();
  corrupt = true;
  await expect(resumed.flush()).rejects.toThrow("REPLICA_OBJECT_HASH_MISMATCH");
  await resumed.stop();
  corrupt = false;
  const recovered = connect(target, "original");
  await recovered.start();
  const titles = () =>
    target.driver.db.prepare("SELECT title FROM folders ORDER BY title").pluck().all();
  expect(titles()).toEqual(["first", "second"]);
  source.write(db => db.exec("INSERT INTO folders(title) VALUES ('third')"));
  await sender.flush();
  floor = changes.length;
  // 重开重核快照时，已验证的独立事件不再等待旧快照全部回读才进入本机。
  let visibleDuringVerification = false;
  verifyIncoming = () => {
    if (titles().includes("third")) visibleDuringVerification = true;
  };
  await recovered.flush();
  verifyIncoming = undefined;
  expect(visibleDuringVerification).toBe(true);
  expect(titles()).toEqual(["first", "second", "third"]);
  await recovered.stop();
  objects.clear();
  const switched = connect(target, "different");
  await switched.start();
  for (const bytes of source.frames())
    expect(objects.get(switched.eventsRoot + bytesHash(bytes) + ".bin")).toEqual(bytes);
});

// 长期离线的 iPad 追平后，另一端逐批清理原包，连续重建目录曾触发游标失效。
it.each(["已归档", "索引缺失", "未归档", "跨页混合"])(
  "仅当删除记录全部被当前归档覆盖才沿用增量游标，%s",
  async scenario => {
    const f = await setup();
    await f.sync.stop();
    const { source, epoch } = f.source.configuration;
    f.source.write(db => db.exec("INSERT INTO folders(title) VALUES('archived')"));
    const sender = new AutomaticReplicaSync(f.source, f.provider, 1);
    try {
      await sender.start();
      await publishReplicaRollup(f.provider, await prepareReplicaRollupSource(f.source, 1));
      f.source.write(db => db.exec("INSERT INTO folders(title) VALUES('current')"));
      await sender.flush();
    } finally {
      await sender.stop();
    }
    const deleted: string[] = [];
    let listed = false;
    const plugin = new PluginReplicaProvider(
      libraryObjectRoot(source, epoch),
      async (method, args) => {
        const name = args[0] as string;
        if (method === "listChanges") {
          const start = name === undefined ? deleted.length : Number(name);
          const page = deleted.slice(start, start + 1);
          return {
            cursor: String(start + page.length),
            changes: page.map(path => ({ path, type: "delete" })),
            hasMore: start + page.length < deleted.length,
          };
        }
        if (method === "listFiles") {
          if (name === sender.eventsRoot) listed = true;
          return [...f.objects.keys()].filter(key => key.startsWith(name)).map(path => ({ path }));
        }
        if (method === "fileExists") return f.objects.has(name);
        if (method === "downloadFile") return f.objects.get(name);
        if (method === "createFileIfAbsent") {
          if (f.objects.has(name)) return false;
          f.objects.set(name, (args[1] as Uint8Array).slice());
          return true;
        }
        throw new Error("unexpected operation");
      },
      async () => undefined,
      undefined,
      undefined,
      { listChanges: true },
      undefined,
      { pluginId: "test.sync", config: {} }
    );
    const session = new ReplicaProviderSession(async () => plugin);
    const reader = new AutomaticReplicaSync(f.target, session, 1);
    cleanup.push(async () => {
      await reader.stop();
      await session.close();
    });
    await reader.start();
    await reader.flush();
    const [archived, current] = f.source.frames();
    if (!archived || !current) throw new Error("缺少测试原包");
    const archive = f.target.rollupReceipt({ requireFrameIndex: true });
    if (!archive) throw new Error("测试归档缺少原包索引");
    expect(f.target.transferReceipt()?.archive?.id).toBe(archive.id);
    if (scenario === "索引缺失") f.target.driver.db.exec("DELETE FROM replica_rollup_frames");
    if (scenario !== "未归档") deleted.push(sender.eventsRoot + bytesHash(archived) + ".bin");
    const latest = sender.eventsRoot + bytesHash(current) + ".bin";
    if (scenario === "跨页混合" || scenario === "未归档") deleted.push(latest);
    for (const name of deleted) expect(f.objects.delete(name)).toBe(true);
    listed = false;
    await reader.flush();
    expect(listed).toBe(scenario !== "已归档");
    const available = f.objects.get(latest);
    if (!available) throw new Error("未归档原件未补回");
    expect(Buffer.from(available)).toEqual(Buffer.from(current));
    expect(f.visible()).toEqual(["archived", "current"]);
    expect(f.target.transferReceipt()?.cursor).toBe(String(deleted.length));
  }
);

it("重绑失败只记录最终错误并保留手动触发来源", async () => {
  const f = await setup(false);
  f.provider.list = async () => {
    throw new ReplicaProviderSessionChanged("session changed");
  };
  await expect(f.sync.syncNow()).rejects.toThrow("session changed");
  expect(f.sync.status.recentRounds).toMatchObject([{ trigger: "manual", outcome: "error" }]);
});
