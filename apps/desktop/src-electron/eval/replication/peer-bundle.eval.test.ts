// @vitest-environment node
import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { expect, it } from "vitest";
import { ReplicaStore } from "@tau/database-replication/store";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import {
  bytesHash,
  libraryObjectRoot,
  ReplicaProviderSessionChanged,
  type ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import {
  decodeReplicaPeerRecord,
  encodeReplicaPeerRecord,
  type ReplicaPeerWatermark,
} from "@tau/db-schema/replication";
import { publishPeerBundle } from "../../../../../packages/database-replication/src/peer-bundle";
import { ReplicaPeerChannel } from "../../../../../packages/database-replication/src/peer-transport";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";

async function peerBundle() {
  const scope = { source: "peer-bundle", epoch: "epoch", actor: "desktop" };
  const root = libraryObjectRoot(scope.source, scope.epoch);
  const peers = root + "peers/";
  const options = { protocolEpoch: 1 };
  const driver = (runtime?: WasmReplicaRuntime) => {
    const result = runtime ? runtime.open() : new ReplicaDriver();
    result.db.exec("CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)");
    return result;
  };
  const objects = new Map<string, Uint8Array>();
  const historical = new Set<string>();
  const reads: string[] = [];
  const challenges: string[][] = [];
  const nonces: string[] = [];
  const remote = {
    target: "original",
    onProof: undefined as ((name: string) => void) | undefined,
    hold: undefined as ((stage: "副本读取" | "原件挑战") => Promise<void>) | undefined,
    unproved: new Set<string>(),
  };
  const list = async (prefix: string) =>
    [...objects.keys()].filter(n => n.startsWith(prefix)).sort();
  const get = async (name: string) => {
    reads.push(name);
    if (!name.startsWith(peers)) await remote.hold?.("副本读取");
    return objects.get(name)?.slice();
  };
  const provider: ReplicaObjectProvider = {
    get targetIdentity() {
      return remote.target;
    },
    get,
    getListed: get,
    async list(prefix) {
      return { names: await list(prefix) };
    },
    async putImmutable(name, bytes) {
      if (objects.has(name)) expect(objects.get(name)).toEqual(bytes);
      objects.set(name, bytes.slice());
    },
    async proveObjects(batch) {
      challenges.push(batch.map(item => item.name));
      await remote.hold?.("原件挑战");
      return batch.map(({ name, nonce }) => {
        nonces.push(nonce);
        remote.onProof?.(name);
        const bytes = objects.get(name);
        return bytes && !remote.unproved.has(name)
          ? createHash("sha256")
              .update(`tau-object-v1\n${nonce}\n${name}\n`)
              .update(bytes)
              .digest("hex")
          : null;
      });
    },
  };
  const writer = await ReplicaStore.open(driver(), scope, {}, undefined, undefined, {}, options);
  const checkpoint = writer.checkpoint();
  const watermark = (sequence: number): ReplicaPeerWatermark => ({
    ...scope,
    format: "tau-replica-peer",
    version: 1,
    issuer: scope.actor,
    sequence: String(sequence),
    kind: "watermark",
    updatedAt: sequence,
    name: "desktop",
    protocolEpoch: 1,
    schemaRevision: 1,
    profile: writer.profile.hash,
    checkpoint: checkpoint.id,
    applied: { desktop: String(sequence) },
    settled: true,
  });
  const add = (bytes: Uint8Array) => {
    const { actor } = decodeReplicaPeerRecord(bytes);
    const path = peers + bytesHash(Buffer.from(actor)) + "/" + bytesHash(bytes) + ".json";
    objects.set(path, bytes);
    return path;
  };
  try {
    for (let i = 1; i <= 320; i++) {
      const name = add(encodeReplicaPeerRecord(watermark(i)));
      if (i < 320) historical.add(name);
    }
    add(encodeReplicaPeerRecord({ ...watermark(1), actor: "old", issuer: "old" }));
    for (const bytes of objects.values()) writer.receivePeer(bytes);
    const retirement = writer.retirePeer("old");
    writer.confirmPeer(bytesHash(retirement));
    add(retirement);
    await publishPeerBundle(writer.driver.db, scope, provider, () => undefined);
  } finally {
    writer.close();
  }
  const copies = [...objects.keys()].filter(name => !name.startsWith(peers));
  const open = async (proofs = true, runtime?: WasmReplicaRuntime, actor = scope.actor) => {
    reads.length = challenges.length = nonces.length = 0;
    const store = await ReplicaStore.open(
      driver(runtime),
      { ...scope, actor },
      {},
      checkpoint,
      undefined,
      {},
      options
    );
    const channel = new ReplicaPeerChannel(
      store,
      proofs ? provider : { ...provider, proveObjects: undefined },
      root,
      list,
      1
    );
    return { store, channel };
  };
  return { remote, objects, historical, copies, reads, challenges, nonces, open, add, watermark };
}

it("冷读逐项核实批量副本，只补取未证明的旧水位，热读不再取副本", async () => {
  const f = await peerBundle();
  const read = async (proofs: boolean) => {
    const { store, channel } = await f.open(
      proofs,
      proofs ? await WasmReplicaRuntime.create() : undefined
    );
    try {
      await channel.before();
      const view = await channel.view("maintenance");
      const originals = store.driver.db
        .prepare("SELECT digest FROM replica_peer_records WHERE published=1 ORDER BY digest")
        .pluck()
        .all();
      const reads = [...f.reads];
      f.reads.length = 0;
      await channel.before();
      expect(f.reads.filter(name => f.copies.includes(name))).toEqual([]);
      const next = store.preparePeerWatermark({ now: 400, schemaRevision: 1 });
      return { reads, state: { view, originals, next: decodeReplicaPeerRecord(next) } };
    } finally {
      store.close();
    }
  };
  const direct = await read(false);
  f.remote.onProof = name => {
    if (!f.remote.unproved.size && f.historical.has(name)) f.remote.unproved.add(name);
  };
  const bundled = await read(true);
  expect(bundled.state).toEqual(direct.state);
  expect(bundled.state.view.devices.find(d => d.actor === "old")?.state).toBe("retired");
  expect(bundled.state.next.sequence).toBe("322");
  expect(bundled.reads.length).toBeLessThan(direct.reads.length);
  const challenged = new Set(f.challenges.flat().filter(name => f.historical.has(name)));
  expect(challenged.size).toBeGreaterThan(1);
  expect(f.remote.unproved.size).toBe(1);
  expect(new Set(bundled.reads.filter(name => challenged.has(name)))).toEqual(f.remote.unproved);
  expect(Math.max(...f.challenges.map(batch => batch.length))).toBeLessThanOrEqual(16);
  expect(new Set(f.nonces).size).toBe(f.nonces.length);
});

it.each(["副本读取", "原件挑战"] as const)(
  "%s挂起时预读不阻塞正文，唤醒后不接纳迟到结果",
  async stage => {
    const f = await peerBundle();
    const { store, channel } = await f.open(true, undefined, "phone");
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const wake = Promise.withResolvers<void>();
    f.remote.hold = async current => {
      if (current !== stage) return;
      started.resolve();
      await release.promise;
    };
    try {
      const own = store.preparePeerWatermark({ now: 1, schemaRevision: 1 });
      f.add(own);
      store.confirmPeer(bytesHash(own));
      const records = () =>
        store.driver.db
          .prepare("SELECT digest FROM replica_peer_records ORDER BY digest")
          .pluck()
          .all();
      const original = records();
      const round = await channel.before(undefined, () => false);
      if (!round.prefetch || !round.finish) throw new Error("未进入外机声明预读");
      // 本机收件只等待调度，不应依赖仍被挂起的远端请求。
      const prefetch = round.prefetch();
      const stop = await Promise.race([prefetch, setImmediate("阻塞正文" as const)]);
      if (stop === "阻塞正文") throw new Error(stop);
      stop?.();
      const finished = round.finish(wake.promise);
      await Promise.race([
        started.promise,
        finished.then(() => {
          throw new Error("声明核验未抵达暂停点");
        }),
      ]);
      wake.resolve();
      expect(await Promise.race([finished, setImmediate("未让出")])).toBeUndefined();
      release.resolve();
      await setImmediate();
      expect(records()).toEqual(original);
      expect((await channel.view()).verified).toBe(false);
      await channel.before();
      expect((await channel.view()).devices.find(d => d.actor === "old")?.state).toBe("retired");
    } finally {
      release.resolve();
      store.close();
    }
  }
);

it("批量副本生成后才出现的旧序分叉仍使签发者和受其退役的设备失去确认", async () => {
  const f = await peerBundle();
  f.add(encodeReplicaPeerRecord({ ...f.watermark(10), name: "fork" }));
  const { store, channel } = await f.open();
  try {
    await channel.before();
    const view = await channel.view("maintenance");
    expect(view).toMatchObject({ verified: false, issue: "fork" });
    expect(view.devices.find(d => d.actor === "old")?.state).toBe("unconfirmed");
  } finally {
    store.close();
  }
});

it("副本损坏时回读声明原件，不丢历史和退役", async () => {
  const f = await peerBundle();
  for (const name of f.copies) f.objects.set(name, Buffer.from("broken"));
  const { store, channel } = await f.open();
  try {
    await channel.before();
    expect(f.reads.some(name => f.copies.includes(name))).toBe(true);
    const view = await channel.view("maintenance");
    expect(view.verified).toBe(true);
    expect(view.devices.find(d => d.actor === "old")?.state).toBe("retired");
    store.receivePeer(encodeReplicaPeerRecord({ ...f.watermark(10), name: "fork" }));
    expect(store.peerView().issue).toBe("fork");
  } finally {
    store.close();
  }
});

it.each(["原件消失", "原件损坏", "更换目标"])(
  "挑战时%s不能用副本确认已列出的旧声明",
  async fault => {
    const f = await peerBundle();
    let digest: string | undefined;
    f.remote.onProof = name => {
      if (digest || !f.historical.has(name)) return;
      const bytes = f.objects.get(name);
      if (!bytes) throw new Error("声明原件不存在");
      digest = bytesHash(bytes);
      if (fault === "更换目标") f.remote.target = "replacement";
      else if (fault === "原件损坏") f.objects.set(name, bytes.slice(0, -1));
      else f.objects.delete(name);
    };
    const { store, channel } = await f.open();
    try {
      if (fault === "更换目标")
        await expect(channel.before()).rejects.toBeInstanceOf(ReplicaProviderSessionChanged);
      else {
        expect((await channel.before()).complete).toBe(false);
        expect((await channel.view("maintenance")).verified).toBe(false);
      }
      if (!digest) throw new Error("未核实批量声明");
      expect(store.knownPeerRecords([digest])).toEqual([]);
    } finally {
      store.close();
    }
  }
);
