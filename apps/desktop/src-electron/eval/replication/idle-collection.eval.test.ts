// @vitest-environment node
import { randomUUID } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { encodeReplicaPeerRecord } from "@tau/db-schema/replication";
import { ReplicaFactGcChannel } from "@tau/database-replication/fact-gc-channel";
import { publishReplicaFactGcControl } from "@tau/database-replication/fact-gc-control";
import { ReplicaResourceGcChannel } from "@tau/database-replication/resource-gc-channel";
import {
  publishReplicaResourceGcControl,
  readReplicaResourceGcControls,
} from "@tau/database-replication/resource-gc-control";
import { inspectReplicaResourceGcProbe } from "@tau/database-replication/resource-gc-participant";
import { ReplicaResourceObjects } from "@tau/database-replication/resource-objects";
import {
  AutomaticReplicaSync,
  bytesHash,
  libraryObjectRoot,
  runReplicaCollectionControl,
  type ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import { peer, policies } from "./fixture";

async function collectionSync() {
  const store = await peer(undefined, ":memory:", undefined, {
    initialize: db =>
      db.exec("CREATE TABLE resource_blobs(id TEXT PRIMARY KEY NOT NULL,manifest TEXT NOT NULL)"),
    policies: { ...policies, resource_blobs: { identity: "natural" } },
    storeOptions: { localRoots: { read: () => ({ complete: true, roots: [] }) } },
  });
  const { source, epoch, actor } = store.configuration;
  const scope = {
    source,
    epoch,
    profile: store.profile.hash,
    protocolEpoch: 1,
    schemaRevision: 1,
    checkpoint: store.publicationCheckpointSource().header.id,
  };
  const root = libraryObjectRoot(source, epoch);
  const files = new Map<string, Uint8Array>();
  const changes: string[] = [],
    requests: string[] = [];
  const faults = { failHistory: false, expired: false, indexed: true };
  let wake: () => void, reconnect: () => void;
  const provider: ReplicaObjectProvider = {
    targetIdentity: "unit",
    watch(_prefix, notify, state) {
      wake = notify;
      reconnect = () => {
        state?.("disconnected");
        state?.("connected");
      };
      state?.("connected");
      return () => undefined;
    },
    async index(_scope, cursor) {
      requests.push("changes");
      if (!faults.indexed) return;
      const baseline = !cursor || faults.expired;
      faults.expired = false;
      return {
        binding: "a".repeat(64),
        names: baseline ? [...files.keys()] : changes.slice(Number(cursor.cursor)),
        cursor: String(changes.length),
        baseline,
      };
    },
    async list(prefix) {
      requests.push(prefix.slice(root.length));
      if (faults.failHistory && prefix.endsWith("/facts/gc/plans/")) throw new Error("offline");
      return { names: [...files.keys()].filter(key => key.startsWith(prefix)).sort() };
    },
    async get(name) {
      requests.push(name.slice(root.length));
      return files.get(name);
    },
    async putImmutable(name, bytes) {
      if (!files.has(name)) changes.push(name);
      files.set(name, bytes.slice());
    },
  };
  const unexpected = () => {
    throw new Error("本轮只有探测，不能处理清理计划");
  };
  const resources = new ReplicaResourceGcChannel(provider, {
    scope,
    actor,
    local: () => [],
    probe: async bytes => inspectReplicaResourceGcProbe(store, bytes, 1),
    participate: unexpected,
    quarantineBytes: unexpected,
    prepareRelease: unexpected,
  });
  const history = new ReplicaFactGcChannel(provider, {
    scope,
    actor,
    handler: "history",
    local: () => [],
    probe: unexpected,
    participate: unexpected,
    restore: unexpected,
    committed: unexpected,
    execute: unexpected,
    publication: unexpected,
    accept: unexpected,
  });
  const objects = new ReplicaResourceObjects(scope, provider, () => store.resourceCollectionHeld());
  const sync = new AutomaticReplicaSync(
    store,
    provider,
    1,
    undefined,
    async (check, context) => {
      await objects.refresh(check, context.noRemoteCollection);
      return { examined: 0, pending: 0, failed: [] };
    },
    undefined,
    undefined,
    undefined,
    context => runReplicaCollectionControl(context, resources, history)
  );
  const publishProbe = async (other?: string) => {
    const sha256 = bytesHash(Uint8Array.of(42));
    const material = await publishReplicaResourceGcControl(
      provider,
      scope,
      {
        format: "tau-replica-resource-gc",
        version: 1,
        kind: "probe",
        scope,
        mode: "dry-run",
        actors: other ? [actor, other].sort() : [actor],
        issuer: other ?? actor,
        horizon: {},
        nonce: "q1-" + randomUUID(),
        objects: [{ name: root + "resources/chunks/" + sha256 + ".bin", sha256, declaredBytes: 1 }],
      },
      () => undefined
    );
    if (other) return material.id;
    await publishReplicaResourceGcControl(
      provider,
      scope,
      {
        format: "tau-replica-resource-gc",
        version: 1,
        kind: "abort",
        issuer: actor,
        subject: material.id,
        reason: "cancelled",
      },
      () => undefined
    );
    return material.id;
  };
  const round = async (manual = false) => {
    requests.length = 0;
    vi.setSystemTime(Date.now() + 60_000);
    if (manual) await sync.syncNow();
    else await sync.foreground();
    expect(sync.status.phase).toBe("idle");
    expect(requests).toContain("changes");
    return requests.filter(name => name.includes("/gc/"));
  };
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  onTestFinished(async () => {
    await sync.stop();
    store.close();
    vi.useRealTimers();
  });
  const first = await publishProbe();
  await sync.start({ foreground: false });
  await round();
  expect(resources.status.find(item => item.id === first)?.phase).toBe("aborted");
  expect(await round()).toEqual([]);

  return {
    store,
    scope,
    root,
    actor,
    provider,
    sync,
    resources,
    requests,
    round,
    publishProbe,
    faults,
    wake: () => wake(),
    reconnect: () => reconnect(),
  };
}

// 已结束探测曾让每轮空同步重新列举清理目录，附件同步又重复读取空标记目录。
it("已结束探测随连续游标复用，清理目录有变或核对失败时重新确认", async () => {
  const { provider, scope, actor, sync, resources, round, publishProbe, faults } =
    await collectionSync();
  const second = await publishProbe();
  const changed = await round();
  expect(changed).toContain("resources/gc/probes/" + second + ".json");
  expect(changed.filter(name => name === "resources/gc/marks/")).toHaveLength(1);
  expect(await round()).toEqual([]);

  // 第二个通道读取失败时，即使第一个已返回空闲，也不能把已推进的游标当作整轮核验成功。
  await publishReplicaFactGcControl(
    provider,
    scope,
    {
      format: "tau-replica-fact-gc",
      version: 1,
      kind: "abort",
      issuer: actor,
      subject: "c".repeat(64),
      reason: "cancelled",
    },
    () => undefined
  );
  faults.failHistory = true;
  expect(await round()).toContain("facts/gc/plans/");
  faults.failHistory = false;
  expect(await round()).toContain("facts/gc/plans/");
  expect(await round()).toEqual([]);

  // 上一轮刚查完后又有变化，节流跳过的控制检查不能吞掉新任务。
  await round(true);
  const delayed = await publishProbe();
  await sync.flush();
  await round();
  expect(resources.status.find(item => item.id === delayed)?.phase).toBe("aborted");
  expect(await round()).toEqual([]);
  expect(await round(true)).toContain("resources/gc/probes/");
  faults.expired = true;
  expect(await round()).toContain("resources/gc/probes/");
  faults.indexed = false;
  expect(await round()).toContain("resources/gc/probes/");
  expect(await round()).toContain("resources/gc/probes/");
});

it("待确认的清理任务在本机回复后仍会继续读取其他设备的确认", async () => {
  const { store, root, actor, provider, scope, round, publishProbe } = await collectionSync();
  // 对端只发布探测，没有交回自己的确认。要真正发出本机回执，之后的空轮次也须继续检查。
  const other = randomUUID();
  const current = store.peerView().devices.find(item => item.current)?.watermark;
  if (!current) throw new Error("未发布本机水位");
  const record = encodeReplicaPeerRecord({ ...current, actor: other, issuer: other });
  await provider.putImmutable(
    root + "peers/" + bytesHash(Buffer.from(other)) + "/" + bytesHash(record) + ".json",
    record
  );
  const pending = await publishProbe(other);
  await round();
  const replies = await readReplicaResourceGcControls(provider, scope, pending, () => undefined);
  expect(replies.map(entry => entry.value)).toContainEqual(
    expect.objectContaining({ kind: "reply", actor })
  );
  await round();
  expect(await round()).toContain("resources/gc/records/" + pending + "/");
});

it("身份拒绝优先于并发的目录错误，旧游标保持原位", async () => {
  const { store, sync, provider } = await collectionSync();
  const original = store.transferReceipt();
  const identity = Promise.withResolvers<void>();
  provider.archive = async () => undefined;
  provider.prepareArchiveActor = () => identity.promise;
  let read = false;
  provider.index = async () => {
    read = true;
    throw new Error("目录失败");
  };
  vi.setSystemTime(Date.now() + 60_000);
  const result = sync.foreground();
  await vi.advanceTimersByTimeAsync(0);
  identity.reject(new Error("身份拒绝"));
  await expect(result).rejects.toThrow("身份拒绝");
  expect(read).toBe(true);
  expect(store.transferReceipt()).toEqual(original);
});

it.each(["切换目标", "收到推送", "断开重连"])(
  "预读期间%s，迟到的旧页不能触发旧事件下载或推进游标",
  async change => {
    const { store, sync, provider, root, requests, wake, reconnect } = await collectionSync();
    const release = Promise.withResolvers<void>();
    const event = sync.eventsRoot + "e".repeat(64) + ".bin";
    const index = provider.index;
    if (!index) throw new Error("缺失索引");
    let old = true;
    provider.archive = async () => undefined;
    provider.prepareArchiveActor = async () => undefined;
    provider.index = async (...args) => {
      if (!old) return index(...args);
      old = false;
      await release.promise;
      return { binding: "a".repeat(64), baseline: false, cursor: "stale", names: [event] };
    };
    requests.length = 0;
    vi.setSystemTime(Date.now() + 60_000);
    const result = sync.foreground();
    await vi.advanceTimersByTimeAsync(0);
    if (change === "切换目标") Object.assign(provider, { targetIdentity: "changed" });
    else if (change === "收到推送") wake();
    else reconnect();
    release.resolve();
    await result;
    expect(requests).not.toContain(event.slice(root.length));
    expect(requests).toContain("changes");
    expect(store.transferReceipt()?.cursor).not.toBe("stale");
  }
);

it.each(["切换目标", "收到推送", "断开重连"])(
  "合并检查期间%s，迟到的空页不能越过新清理任务",
  async change => {
    const { store, sync, provider, requests, wake, reconnect, publishProbe, resources } =
      await collectionSync();
    const release = Promise.withResolvers<void>();
    provider.archive = async () => undefined;
    provider.prepareArchiveActor = async () => undefined;
    provider.checkRound = async ({ scope, actor }) => {
      requests.push("check");
      await release.promise;
      return {
        cursor: "stale",
        head: {
          ...scope,
          members: [actor],
          target: "1".repeat(64),
          parent: scope.checkpoint,
          revision: 1,
          since: 1,
          covered: {},
        },
      };
    };
    requests.length = 0;
    vi.setSystemTime(Date.now() + 60_000);
    const result = sync.foreground();
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toEqual(["check"]);
    const delayed = await publishProbe();
    if (change === "切换目标") Object.assign(provider, { targetIdentity: "changed" });
    else if (change === "收到推送") wake();
    else reconnect();
    release.resolve();
    await result;
    expect(resources.status.find(item => item.id === delayed)?.phase).toBe("aborted");
    expect(store.transferReceipt()?.cursor).not.toBe("stale");
  }
);

it("合并检查无法确认设备身份时保留本机编辑并停止收发", async () => {
  const { store, sync, provider, requests } = await collectionSync();
  provider.archive = async () => undefined;
  provider.prepareArchiveActor = async () => undefined;
  provider.checkRound = async () => {
    throw new Error("REPLICA_ARCHIVE_DEVICE_UNREGISTERED");
  };
  const before = store.transferReceipt();
  requests.length = 0;
  vi.setSystemTime(Date.now() + 60_000);
  await expect(sync.foreground()).rejects.toThrow("REPLICA_ARCHIVE_DEVICE_UNREGISTERED");
  expect(requests).toEqual([]);
  expect(sync.status.phase).toBe("error");
  expect(sync.status.retryAt).toBeUndefined();
  expect(store.transferReceipt()).toEqual(before);
  store.write(db => db.exec("INSERT INTO notes(title,body)VALUES('draft','local')"));
  expect(store.driver.db.prepare("SELECT body FROM notes WHERE title='draft'").pluck().get()).toBe(
    "local"
  );
});
