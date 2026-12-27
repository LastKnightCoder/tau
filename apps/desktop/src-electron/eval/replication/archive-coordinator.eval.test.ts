// @vitest-environment node
import { fork } from "node:child_process";
import { build } from "esbuild";
import { desktopReplicaArchive } from "../../main/modules/database-replication/rollup-process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  readReplicaArchive,
  runReplicaArchive,
  type ReplicaArchiveCommand,
  type ReplicaArchiveScope,
  type ReplicaArchiveTask,
} from "@tau/database-replication/archive-coordinator";
import { mainReplicaCodecs } from "@tau/database-replication/main/codecs";
import { ReplicaProviderSession } from "@tau/database-replication/provider-session";
import { HttpReplicaProvider } from "@tau/database-replication/http-provider";
import {
  AutomaticReplicaSync,
  bytesHash,
  libraryObjectRoot,
  pullReplicaRejoin,
} from "@tau/database-replication/transport";
import {
  canonicalJson,
  encodeReplicaPeerRecord,
  type ReplicaPeerRecord,
} from "@tau/db-schema/replication";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { inspectArchiveProgress } from "../../../../../packages/database-replication/src/archive-progress";
import { readReplicaJoinSource } from "@tau/database-replication/rollup-join";
import { importReplicaRollup } from "@tau/database-replication/rollup-import";
import { peer, buildIncrementalReader, exchange, policies, schema } from "./fixture";
import { startLocalReplicaRelay } from "../../main/modules/database-replication/local-relay";

const day = 24 * 60 * 60 * 1000;
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

async function environment(members = ["desktop", "phone"], library?: ReplicaArchiveScope) {
  const directory = mkdtempSync(join(tmpdir(), "tau-archive-coordinator-"));
  const scope: ReplicaArchiveScope = library ?? {
    source: randomUUID(),
    epoch: randomUUID(),
    checkpoint: randomUUID(),
    profile: bytesHash(Buffer.from("schema")),
    protocolEpoch: 1,
    schemaRevision: 1,
  };
  const root = libraryObjectRoot(scope.source, scope.epoch);
  const since = Date.now() - (library ? 31 * day : 0);
  const tokens: Record<string, string> = {
    desktop: randomUUID(),
    phone: randomUUID(),
    new: randomUUID(),
  };
  const start = (registered = members) =>
    startLocalReplicaRelay({
      database: join(directory, "relay.db"),
      archive: { scope, members: registered, since, tokens },
    });
  let relay = await start();
  cleanup.push(async () => {
    await relay.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const connect = (actor = members[0], token = tokens[actor]) =>
    new HttpReplicaProvider(relay.url, relay.token, { archive: { actor, token } });
  const legacy = () => new HttpReplicaProvider(relay.url, relay.token);
  const restart = async (registered = members) => {
    await relay.close();
    relay = await start(registered);
  };
  const publish = async (record: ReplicaPeerRecord) => {
    const bytes = encodeReplicaPeerRecord(record);
    await connect(record.issuer).putImmutable(
      root + "peers/" + bytesHash(Buffer.from(record.actor)) + "/" + bytesHash(bytes) + ".json",
      bytes
    );
  };
  const base = {
    format: "tau-replica-peer" as const,
    version: 1 as const,
    source: scope.source,
    epoch: scope.epoch,
    updatedAt: since,
  };
  const announce = (actor: string, sequence = "1", through = "6000") =>
    publish({
      ...base,
      ...scope,
      actor,
      issuer: actor,
      sequence,
      name: actor,
      kind: "watermark",
      applied: { [members[0]]: through },
      settled: true,
    });
  const retire = () =>
    publish({ ...base, kind: "retirement", issuer: "phone", actor: "desktop", sequence: "2" });
  const read = async (actor = "phone") => {
    const state = await readReplicaArchive(connect(actor), scope);
    if (!state) throw new Error("未能读取受控服务的归档状态");
    return state;
  };
  const started: ReplicaArchiveTask[] = [];
  const upload = async (task: ReplicaArchiveTask) => {
    started.push(task);
    // 协调用例只构造完整的提交描述符，独立恢复用例另行核验实际分片。
    const { source, epoch, checkpoint: id, profile, schemaRevision, protocolEpoch } = scope;
    const current = { protocol: 1, source, epoch, id, profile, rows: [] };
    const clock = Object.values(task.candidate)
      .reduce((n, value) => n + BigInt(value), 0n)
      .toString();
    const directory = (count: number) => ({
      hash: bytesHash(Buffer.from(String(count))),
      height: count > 2048 ? 1 : 0,
      count,
    });
    const empty = directory(0);
    const bytes = Buffer.from(
      canonicalJson({
        format: "tau-replica-archive",
        version: 1,
        task,
        header: {
          format: "tau-replica-rollup",
          version: 1,
          protocolEpoch,
          schemaRevision,
          source,
          epoch,
          original: current,
          current,
          profiles: [profile],
          covered: task.candidate,
          clock,
          currentRowCount: 0,
          baselineRowCount: 0,
        },
        clock,
        pages: {
          sections: {
            anchor: directory(1),
            profiles: directory(1),
            current: empty,
            origins: empty,
            metadata: empty,
            frames: empty,
          },
          fields: empty,
          frames: directory(Number(clock)),
        },
      })
    );
    const hash = bytesHash(bytes);
    await connect(task.owner).putImmutable(root + "archive-v1/roots/" + hash + ".bin", bytes);
    return hash;
  };
  const run = (
    actor: string,
    through: string,
    options: {
      provider?: HttpReplicaProvider;
      bytes?: number;
      age?: number;
      build?: (task: ReplicaArchiveTask) => Promise<string | undefined>;
    } = {}
  ) =>
    runReplicaArchive({
      provider: options.provider ?? connect(actor),
      scope,
      actor,
      inspect: async state => ({
        members: state.members,
        candidate: { [members[0]]: through },
        bytes: options.bytes ?? 0,
      }),
      build: options.build ?? upload,
      now: () => since + (options.age ?? 0),
      check: () => undefined,
    });
  return { run, connect, restart, read, scope, announce, retire, started, upload, root, legacy };
}

function intercept(
  provider: HttpReplicaProvider,
  operation: (request: ReplicaArchiveCommand, send: () => Promise<unknown>) => Promise<unknown>
) {
  const archive = provider.archive?.bind(provider);
  if (!archive) throw new Error("服务没有启用归档");
  return Object.assign(provider, {
    archive: (request: ReplicaArchiveCommand) => operation(request, () => archive(request)),
  });
}

it("不同进度同时争取同一父基线，只有正式读回任务的一端构建", async () => {
  const f = await environment();
  await f.announce("desktop");
  await f.announce("phone");
  const ready = Promise.withResolvers<void>();
  const claims: string[] = [];
  const participant = (actor: string) =>
    intercept(f.connect(actor), async (request, send) => {
      if (request.command === "claim") {
        claims.push(request.task.owner);
        if (claims.length === 2) ready.resolve();
        await ready.promise;
      }
      return send();
    });
  await Promise.all([
    f.run("desktop", "5000", { provider: participant("desktop") }),
    f.run("phone", "6000", { provider: participant("phone") }),
  ]);
  expect(claims.sort()).toEqual(["desktop", "phone"]);
  expect(f.started).toHaveLength(1);
  const task = f.started[0];
  const state = await f.read();
  expect(task.parent).toBe(f.scope.checkpoint);
  expect(task.candidate).toEqual({ desktop: task.owner === "desktop" ? "5000" : "6000" });
  expect(state.committed?.task).toEqual(task);
  expect(state.covered).toEqual(task.candidate);
  expect(state.task).toBeUndefined();
});

it.for(["claim", "commit"] as const)(
  "服务已完成 %s 但回执和回读丢失，重开只补未完成步骤",
  async stage => {
    const f = await environment();
    await f.announce("desktop");
    await f.announce("phone");
    let lost = false;
    const unreliable = intercept(f.connect(), async (request, send) => {
      if (lost) throw new Error("offline");
      const result = await send();
      if (request.command === stage) {
        lost = true;
        throw new Error("offline");
      }
      return result;
    });
    await expect(f.run("desktop", "5000", { provider: unreliable })).rejects.toThrow("offline");
    expect(lost).toBe(true);
    expect(f.started).toHaveLength(stage === "claim" ? 0 : 1);
    const saved = await f.read();
    await f.restart();
    expect(await f.read()).toEqual(saved);
    if (stage === "claim") {
      await f.run("phone", "6000", { age: 365 * day });
      expect(f.started).toEqual([]);
      expect((await f.read()).task).toEqual(saved.task);
    }
    await f.run("desktop", "6000");
    expect(f.started).toHaveLength(1);
    expect(f.started[0].candidate).toEqual({ desktop: "5000" });
    const expected = stage === "claim" ? saved.task : saved.committed?.task;
    expect(f.started[0]).toEqual(expected);
    expect((await f.read()).committed?.task).toEqual(expected);
  }
);

it("未登记或身份错误的请求不能取得归档权，普通删除也不能越过基线与成员保护", async () => {
  const f = await environment();
  await f.announce("desktop");
  await f.announce("phone");
  await expect(f.announce("new")).rejects.toThrow();
  await expect(readReplicaArchive(f.connect("phone", randomUUID()), f.scope)).rejects.toThrow();
  expect(await f.run("desktop", "5000", { provider: f.connect("phone") })).toBeUndefined();
  expect((await f.read()).task).toBeUndefined();
  expect(f.started).toEqual([]);
  const root = await f.run("desktop", "5000");
  if (!root) throw new Error("合法成员未能提交");
  const name = f.root + "archive-v1/roots/" + root + ".bin";
  const provider = f.connect();
  const [peerName] = (await provider.list(f.root + "peers/")).names;
  if (!peerName) throw new Error("未找到已确认的设备声明");
  await expect(provider.deleteObjects([peerName])).rejects.toThrow();
  await expect(provider.deleteObjects([name])).rejects.toThrow();
  await expect(f.legacy().deleteObjects([name])).rejects.toThrow();
  const bytes = await provider.get(name);
  if (!bytes) throw new Error("受保护的根已被删除");
  expect(bytesHash(bytes)).toBe(root);
  expect((await f.read()).committed?.root).toBe(root);
});

it("从未发过水位的已登记设备不能因中继重开漏配而从成员名单消失", async () => {
  const f = await environment();
  await f.announce("desktop");
  expect((await f.read()).blocked).toBe(true);
  await f.restart(["desktop"]);
  await f.run("desktop", "5000");
  expect(f.started).toEqual([]);
  expect((await f.read()).members).toContain("phone");
  await f.announce("phone");
  await f.run("phone", "5000");
  expect((await f.read()).committed?.task.owner).toBe("phone");
});

it("上传缺件不得提交，原负责人重开只续做原范围，旧任务不能替换已发布的根", async () => {
  const f = await environment();
  await f.announce("desktop");
  await f.announce("phone");
  const missing = bytesHash(Buffer.from("missing"));
  expect(await f.run("desktop", "5000", { build: async () => missing })).toBeUndefined();
  const pending = await f.read();
  expect(pending.parent).toBe(f.scope.checkpoint);
  if (!pending.task) throw new Error("未保留未完成的归档");
  const superseded = await f.upload({ ...pending.task, round: randomUUID() });
  const stale = {
    command: "commit" as const,
    scope: f.scope,
    task: pending.task,
    root: superseded,
  };
  await expect(f.connect().archive?.(stale)).rejects.toThrow();
  const incomplete = Buffer.from(
    canonicalJson({
      format: "tau-replica-archive",
      version: 1,
      task: pending.task,
      header: {},
      pages: {},
    })
  );
  const root = bytesHash(incomplete);
  await f.connect().putImmutable(f.root + "archive-v1/roots/" + root + ".bin", incomplete);
  await expect(f.connect().archive?.({ ...stale, root })).rejects.toThrow();
  expect(await f.read()).toEqual(pending);
  await f.restart();
  await f.run("desktop", "6000");
  const saved = await f.read();
  expect(saved.committed?.task).toEqual(pending.task);
  expect(saved.covered).toEqual({ desktop: "5000" });
  await expect(f.connect().archive?.(stale)).rejects.toThrow();
  expect(await f.read()).toEqual(saved);
});

it.for(["移除负责人", "新增设备"])(
  "%s在提交写入前生效，延迟请求不能使旧结果生效",
  async scenario => {
    const f = await environment();
    await f.announce("desktop");
    await f.announce("phone");
    let sent = false;
    const delayed = intercept(f.connect(), async (request, send) => {
      if (request.command === "commit") {
        sent = true;
        if (scenario === "移除负责人") await f.retire();
        else {
          await f.connect("new").archive?.({ command: "register", scope: f.scope });
          await f.announce("new", "1", "0");
        }
      }
      return send();
    });
    expect(await f.run("desktop", "5000", { provider: delayed })).toBeUndefined();
    expect(sent).toBe(true);
    const cancelled = await f.read();
    expect(cancelled.parent).toBe(f.scope.checkpoint);
    expect(cancelled.committed).toBeUndefined();
    expect(cancelled.task).toBeUndefined();
    if (scenario === "移除负责人") {
      expect(cancelled.members).toEqual(["phone"]);
      await f.restart();
      await expect(f.announce("desktop", "2")).rejects.toThrow();
      expect((await f.read()).members).toEqual(["phone"]);
      expect(await f.run("desktop", "6000")).toBeUndefined();
      expect(f.started).toHaveLength(1);
    } else {
      expect(cancelled.members).toContain("new");
      expect(await f.run("phone", "6000")).toBeUndefined();
      expect(f.started).toHaveLength(1);
      await f.announce("new", "2");
    }
    await f.run("phone", "6000");
    const current = await f.read();
    expect(current.committed?.task.owner).toBe("phone");
    expect(current.committed?.task.round).not.toBe(f.started[0].round);
  }
);

it.for([
  { reason: "事件", through: "5000", bytes: 0, age: 0 },
  { reason: "字节", through: "1", bytes: 32 * 1024 * 1024, age: 0 },
  { reason: "时间", through: "1", bytes: 0, age: 30 * day },
])("只有一台手机也能在$reason达到门槛时领取，未达门槛或未前进不占任务", async options => {
  const f = await environment(["phone"]);
  await f.announce("phone");
  await f.run("phone", "0", { age: 365 * day, bytes: 32 * 1024 * 1024 });
  await f.run("phone", "4999", { age: 30 * day - 1, bytes: 32 * 1024 * 1024 - 1 });
  expect(f.started).toEqual([]);
  expect((await f.read()).task).toBeUndefined();
  await f.run("phone", options.through, options);
  expect(f.started).toHaveLength(1);
  expect((await f.read()).committed?.task.owner).toBe("phone");
});

it("只有手机时，正常同步触发到期归档，归档未完成时仍能发出后续编辑", async () => {
  const runtime = await WasmReplicaRuntime.create();
  const phone = await peer(undefined, ":memory:", "phone", { driver: runtime.open() });
  const original = phone.checkpoint();
  const { source, epoch, id: checkpoint, profile } = original;
  const f = await environment(["phone"], {
    source,
    epoch,
    checkpoint,
    profile,
    protocolEpoch: 1,
    schemaRevision: 1,
  });
  const provider = f.connect();
  const waiting = Promise.withResolvers<void>();
  const frozen: ReplicaArchiveTask[] = [];
  const sync = new AutomaticReplicaSync(
    phone,
    provider,
    1,
    60000,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    "idle",
    {
      scope: f.scope,
      inspect: async state => {
        const { candidate } = await inspectArchiveProgress(phone);
        return { members: state.members, candidate, bytes: 0 };
      },
      build: async task => {
        frozen.push(task);
        await waiting.promise;
        return f.upload(task);
      },
    }
  );
  try {
    phone.write(db => db.exec("INSERT INTO folders(title) VALUES('initial')"));
    await sync.start();
    await vi.waitFor(() => expect(frozen).toHaveLength(1));
    expect(frozen[0].candidate).toEqual({ phone: "1" });
    phone.write(db => db.exec("UPDATE folders SET title='edited'"));
    await sync.flush();
    const tail = phone.frames()[1];
    expect(await provider.get(sync.eventsRoot + bytesHash(tail) + ".bin")).toEqual(tail);
    expect((await f.read()).committed).toBeUndefined();
    const backup = await peer(original, ":memory:", "phone");
    try {
      backup.write(db => db.exec("INSERT INTO folders(title) VALUES('other')"));
      expect(backup.localSequence()).toBe("1");
      const fork = backup.frames()[0];
      const path = sync.eventsRoot + bytesHash(fork) + ".bin";
      await expect(provider.putImmutable(path, fork)).rejects.toThrow();
      expect(await provider.get(path)).toBeUndefined();
    } finally {
      backup.close();
    }
    waiting.resolve();
    await vi.waitFor(async () => expect((await f.read()).committed?.task).toEqual(frozen[0]));
    expect(frozen).toHaveLength(1);
    phone.assertOriginalReplay();
  } finally {
    waiting.resolve();
    await sync.stop();
    phone.close();
  }
});

// 只替换 Electron 进程消息边界，子进程执行实际归档、分页上传及恢复核验。
let archiveWorker: string;
vi.mock("electron", () => ({
  utilityProcess: {
    fork() {
      const child = fork(archiveWorker, [], { execArgv: [], serialization: "advanced" });
      return Object.assign(child, { postMessage: (value: object) => child.send(value) });
    },
  },
}));

async function archiveWorkers() {
  const { directory, backup } = await buildIncrementalReader();
  cleanup.push(async () => rmSync(directory, { recursive: true, force: true }));
  archiveWorker = join(directory, "archive-worker.cjs");
  await build({
    entryPoints: [join(__dirname, "../../main/workers/replica-rollup.worker.ts")],
    outfile: archiveWorker,
    platform: "node",
    format: "cjs",
    bundle: true,
    external: ["electron", "better-sqlite3", "electron-log", "sqlite-vec"],
    loader: { ".sql": "text" },
    logOverride: { "empty-import-meta": "silent" },
    banner: {
      js: "process.parentPort = {on: (event,fn) => process.on(event,data=>fn({data})), postMessage: value=>process.send(value)};",
    },
  });
  return { directory, backup };
}

it.runIf(process.env.TAU_ARCHIVE_GROWTH)(
  "固定业务量下多轮归档、清理和重开后仍可独立恢复",
  async () => {
    const { runArchiveGrowth } = await import("./archive-growth");
    await runArchiveGrowth(await archiveWorkers());
  },
  6 * 60 * 60 * 1000
);

it("桌面自动封存共同进度，手机凭正式根加入后可以继续双向收发", async () => {
  const { directory, backup } = await archiveWorkers();
  const options = { protocolEpoch: 1, compatibleReadEpochs: [] };
  const writer = await peer(undefined, join(directory, "source.db"), "desktop", {
    storeOptions: options,
  });
  const checkpoint = writer.checkpoint();
  const phone = await peer(checkpoint, ":memory:", "phone", { storeOptions: options });
  const f = await environment(["desktop"], {
    source: checkpoint.source,
    epoch: checkpoint.epoch,
    checkpoint: checkpoint.id,
    profile: writer.profile.hash,
    protocolEpoch: 1,
    schemaRevision: 1,
  });
  const owner = f.connect();
  const initial = new AutomaticReplicaSync(writer, owner, 1, 60000);
  const slow = new AutomaticReplicaSync(phone, f.connect("phone"), 1, 60000);
  const sync = new AutomaticReplicaSync(
    writer,
    owner,
    1,
    60000,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    "idle",
    desktopReplicaArchive(writer, owner, policies, 1, backup)
  );
  cleanup.unshift(async () => {
    await Promise.all([initial.stop(), slow.stop(), sync.stop()]);
    writer.close();
    phone.close();
  });
  const edit = (title: string) =>
    writer.write(db => db.prepare("UPDATE folders SET title=?").run(title));
  writer.write(db => db.exec("INSERT INTO folders(title) VALUES('one')"));
  edit("two");
  edit("three");
  await initial.start();
  await initial.stop();
  const origin = {
    sourceId: checkpoint.source,
    epoch: checkpoint.epoch,
    profileHash: writer.profile.hash,
    schemaRevision: 1,
  };
  const first = new ReplicaProviderSession(async () => f.connect("phone"));
  cleanup.unshift(() => first.close());
  expect((await f.read()).members).toEqual(["desktop"]);
  const before = await readReplicaJoinSource(
    first,
    { ...origin, actor: "phone" },
    writer.profile,
    1,
    1
  );
  expect("header" in before && before.header.id).toBe(checkpoint.id);
  expect((await f.read()).members).toEqual(["desktop", "phone"]);
  await expect(
    readReplicaJoinSource(first, { ...origin, actor: "unknown" }, writer.profile, 1, 1)
  ).rejects.toThrow("REPLICA_ARCHIVE_INVALID");
  await slow.start();
  await slow.stop();
  expect(phone.peerPosition().applied.desktop).toBe("3");
  const rejectOldBackup = async () => {
    // 从未发件的手机也可能回到旧备份，不能只核对该手机自己的序号。
    const restoredPhone = await peer(checkpoint, ":memory:", "phone", { storeOptions: options });
    try {
      restoredPhone.write(db => db.exec("INSERT INTO folders(title) VALUES('late')"));
      expect(restoredPhone.localSequence()).toBe("1");
      const late = restoredPhone.frames()[0];
      const path = slow.eventsRoot + bytesHash(late) + ".bin";
      await expect(f.connect("phone").putImmutable(path, late)).rejects.toThrow();
      expect(await owner.get(path)).toBeUndefined();
    } finally {
      restoredPhone.close();
    }
  };
  await rejectOldBackup();
  edit("four");
  edit("five");
  await sync.start();
  await vi.waitFor(
    async () => expect((await f.read()).committed?.task.candidate.desktop).toBe("3"),
    { timeout: 15000 }
  );
  const state = await f.read();
  if (!state.committed) throw new Error("未正式发布");
  expect(state.committed.task.owner).toBe("desktop");
  await vi.waitFor(() => expect(writer.archiveStart()?.root).toBe(state.committed?.root), {
    timeout: 15000,
  });
  expect(
    writer.driver.db.prepare("SELECT id FROM replica_events ORDER BY sequence").pluck().all()
  ).toEqual(["desktop#4", "desktop#5"]);
  writer.assertOriginalReplay();
  expect(writer.replayDiagnostics.events).toBe(2);
  const watermarks = () =>
    writer.driver.db
      .prepare(
        "SELECT sequence FROM replica_peer_records WHERE issuer_id='desktop' AND kind='watermark' AND published=1 ORDER BY sequence"
      )
      .pluck()
      .all();
  const published = watermarks();
  expect(published.length).toBeGreaterThan(1);
  await sync.flush();
  await vi.waitFor(() => expect(writer.archiveStart()?.cleaned).toBe(true), { timeout: 15000 });
  expect(watermarks()).not.toContain(published[0]);
  const own = writer.peerView().devices.find(device => device.current)?.watermark;
  expect(own).toMatchObject({ settled: true, applied: { desktop: "5" } });
  expect(watermarks().map(String)).toContain(own?.sequence);
  expect(Number(own?.sequence)).toBeGreaterThanOrEqual(Number(published.at(-1)));
  expect(phone.archiveStart()).toBeUndefined();
  phone.assertOriginalReplay();
  expect(phone.replayDiagnostics.events).toBe(3);
  await rejectOldBackup();
  const pin = { target: state.target, root: state.committed.root, checkpoint: checkpoint.id };
  const joiner = f.connect("new");
  const requests: string[] = [];
  const outbound: string[] = [];
  const provider = {
    archive: joiner.archive,
    async get(name: string) {
      requests.push(name);
      return joiner.get(name);
    },
    async list(prefix: string, after?: string) {
      requests.push(prefix);
      return joiner.list(prefix, after);
    },
    async putImmutable(name: string, bytes: Uint8Array) {
      outbound.push(name);
      await joiner.putImmutable(name, bytes);
    },
  };
  const session = new ReplicaProviderSession(async () => provider);
  cleanup.unshift(() => session.close());
  const open = (archive = pin) =>
    readReplicaJoinSource(session, { ...origin, archive, actor: "new" }, writer.profile, 1, 1);
  await expect(readReplicaJoinSource(joiner, origin, writer.profile, 1, 1)).rejects.toThrow(
    "REPLICA_ARCHIVE_INVALID"
  );
  await expect(open({ ...pin, root: "e".repeat(64) })).rejects.toThrow("REPLICA_ARCHIVE_INVALID");
  await expect(open({ ...pin, target: "f".repeat(64) })).rejects.toThrow("REPLICA_ARCHIVE_INVALID");
  await expect(
    joiner.archive?.({
      command: "register",
      scope: f.scope,
      pin: { target: pin.target, root: "e".repeat(64) },
    })
  ).rejects.toThrow();
  expect((await f.read()).members).toEqual(["desktop", "phone"]);
  expect(requests).toEqual([]);
  await sync.flush();
  await vi.waitFor(async () => expect((await f.read()).reclaimed).toBe(true), { timeout: 15000 });
  expect((await owner.list(sync.eventsRoot)).names).toEqual(
    writer
      .frames()
      .map(frame => sync.eventsRoot + bytesHash(frame) + ".bin")
      .sort()
  );
  const current = await open();
  if (!("rollup" in current)) throw new Error("加入路径未使用正式根");
  expect((await f.read()).members).toContain("new");
  const runtime = await WasmReplicaRuntime.create();
  const driver = runtime.open();
  driver.db.exec(schema);
  await expect(
    importReplicaRollup({
      driver,
      configuration: { ...writer.configuration, actor: "unknown" },
      rollup: current.rollup,
      schemaRevision: 1,
      policies,
      options,
    })
  ).rejects.toThrow("REPLICA_ARCHIVE_INVALID");
  const fresh = await importReplicaRollup({
    driver,
    configuration: { ...writer.configuration, actor: "new" },
    rollup: current.rollup,
    schemaRevision: 1,
    policies,
    options,
  });
  const next = new AutomaticReplicaSync(fresh, provider, 1, 60000);
  cleanup.unshift(async () => {
    await next.stop();
    fresh.close();
  });
  expect(requests.every(name => name.startsWith(f.root + "archive-v1/"))).toBe(true);
  const title = () => driver.db.prepare("SELECT title FROM folders").pluck().get();
  expect(title()).toBe("five");
  expect(fresh.replayDiagnostics.events).toBe(2);
  edit("six");
  edit("seven");
  await sync.flush();
  await sync.retireDevice("phone");
  const digest = writer.peerView().retirementDigests?.[0];
  if (!digest) throw new Error("未取得旧手机移除记录");
  const fork = "c".repeat(64);
  const head = await readReplicaArchive(joiner, f.scope);
  if (!head?.committed) throw new Error("移除手机后正式根丢失");
  const changed = { ...head, parent: fork, committed: { ...head.committed, root: fork } };
  await expect(
    pullReplicaRejoin(
      fresh,
      { ...provider, archive: async () => changed },
      1,
      undefined,
      () => undefined,
      { actor: "phone", digest }
    )
  ).rejects.toThrow();
  expect(title()).toBe("five");
  const registrations: ReplicaArchiveCommand[] = [];
  let response: typeof head | undefined;
  const rejoining = {
    ...provider,
    targetIdentity: "a".repeat(64),
    async archive(request: ReplicaArchiveCommand) {
      if (request.command === "register") {
        registrations.push(request);
        if (response) return response;
      }
      if (!joiner.archive) throw new Error("配对服务未提供归档接口");
      return joiner.archive(request);
    },
  };
  const guard = await pullReplicaRejoin(fresh, rejoining, 1, undefined, () => undefined, {
    actor: "phone",
    digest,
  });
  expect(title()).toBe("seven");
  expect(outbound).toEqual([]);
  expect(registrations).toEqual([]);
  // 追完尾段后，临时登记可能已到期。安装前只允许按原来的设备和正式根续期。
  response = changed;
  await expect(guard()).rejects.toThrow();
  response = { ...head, members: head.members.filter(actor => actor !== "new") };
  await expect(guard()).rejects.toThrow();
  response = undefined;
  rejoining.targetIdentity = "b".repeat(64);
  const beforeRebinding = [...registrations];
  await expect(guard()).rejects.toThrow();
  expect(registrations).toEqual(beforeRebinding);
  rejoining.targetIdentity = "a".repeat(64);
  await guard();
  expect(registrations.at(-1)).toMatchObject({
    command: "register",
    actor: "new",
    pin: { root: pin.root, target: pin.target },
  });
  expect(outbound).toEqual([]);
  await next.start();
  await next.flush();
  expect(title()).toBe("seven");
  expect(fresh.peerPosition()).toMatchObject({ applied: { desktop: "7" }, settled: true });
  expect(
    outbound.filter(name => name.includes("/events/") || name.includes("/checkpoints/"))
  ).toEqual([]);
  fresh.write(db => db.exec("UPDATE folders SET title='newcomer'"));
  await next.flush();
  await sync.flush();
  expect(writer.driver.db.prepare("SELECT title FROM folders").pluck().get()).toBe("newcomer");
  expect(canonicalJson(fresh.logicalRows())).toEqual(canonicalJson(writer.logicalRows()));
  writer.assertOriginalReplay();
  fresh.assertOriginalReplay();
  expect(fresh.replayDiagnostics.events).toBe(5);
  const sent = outbound.filter(name => name.includes("/events/"));
  expect(sent).toHaveLength(1);
  await next.flush();
  expect(outbound.filter(name => name.includes("/checkpoints/"))).toEqual([]);
  expect(outbound.filter(name => name.includes("/events/"))).toEqual(sent);
}, 30000);

function archiveRound(
  f: Awaited<ReturnType<typeof environment>>,
  writer: Awaited<ReturnType<typeof peer>>,
  backup: string,
  rules = policies
) {
  const owner = f.connect();
  const sync = async (...stores: (typeof writer)[]) => {
    for (const store of stores) {
      const transfer = new AutomaticReplicaSync(
        store,
        f.connect(store.configuration.actor),
        1,
        60000
      );
      try {
        await transfer.start();
        await transfer.flush();
      } finally {
        await transfer.stop();
      }
    }
  };
  const context = {
    generation: 1,
    dataRoot: f.root + "data/epoch-1/",
    eventRoots: [f.root + "data/epoch-1/events/"],
    check: () => undefined,
    peers: async () => writer.peerView("maintenance"),
  };
  const maintenance = (store: typeof writer) =>
    desktopReplicaArchive(store, f.connect(store.configuration.actor), rules, 1, backup);
  const install = async (store: typeof writer, state: Awaited<ReturnType<typeof f.read>>) => {
    const archive = maintenance(store);
    const target = { ...context, peers: async () => store.peerView("maintenance") };
    await archive.resume?.(state, target);
    await archive.collect?.(state, target);
    expect(store.archiveStart()).toMatchObject({ root: state.parent, cleaned: true });
  };
  const run = () =>
    runReplicaArchive({
      provider: owner,
      actor: writer.configuration.actor,
      scope: f.scope,
      now: () => Date.now() + 31 * day,
      check: context.check,
      inspect: async state => ({
        members: state.members,
        bytes: 0,
        candidate: (await inspectArchiveProgress(writer)).candidate,
      }),
      build: (task, check) => maintenance(writer).build(task, check, context),
    });
  const publish = async () => {
    const root = await run();
    const state = await f.read(writer.configuration.actor);
    if (!root || root !== state.parent) throw new Error("未能正式归档");
    await install(writer, state);
    await owner.archive?.({
      command: "collect",
      scope: f.scope,
      target: state.target,
      revision: state.revision,
      root,
    });
    return state;
  };
  const joinFresh = async (state: Awaited<ReturnType<typeof f.read>>, receipts = "") => {
    const fresh = f.connect("new");
    const selected = await readReplicaJoinSource(
      fresh,
      {
        actor: "new",
        sourceId: f.scope.source,
        epoch: f.scope.epoch,
        profileHash: writer.profile.hash,
        schemaRevision: 1,
        archive: { root: state.parent, target: state.target, checkpoint: state.checkpoint },
      },
      writer.profile,
      1
    );
    if (!("rollup" in selected)) throw new Error("未从正式根恢复");
    const runtime = await WasmReplicaRuntime.create();
    const driver = runtime.open();
    driver.db.exec(schema + receipts);
    const joined = await importReplicaRollup({
      driver,
      configuration: { ...writer.configuration, actor: "new" },
      policies: rules,
      codecs: mainReplicaCodecs,
      options: { protocolEpoch: 1, compatibleReadEpochs: [] },
      ...selected,
    });
    cleanup.unshift(async () => joined.close());
    return joined;
  };
  return { sync, publish, install, joinFresh, run };
}

it("不同自然键和槽位删除后不逐轮累积，旧端在接续前同键重建与全史合并一致", async () => {
  const { directory, backup } = await archiveWorkers();
  const extra = `
    CREATE TABLE preferences(name TEXT NOT NULL PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE episodes(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, value TEXT NOT NULL);
    CREATE TABLE pages(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, value TEXT NOT NULL);
    CREATE TABLE pinned(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE);
    CREATE TABLE counters(name TEXT NOT NULL PRIMARY KEY, high INTEGER NOT NULL);
    CREATE TABLE link_history(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, note_id INTEGER NOT NULL);`;
  const rules: typeof policies = {
    ...policies,
    notes: {
      ...policies.notes,
      jsonReferences: { body: [{ path: ["owner"], targetTable: "pinned", required: false }] },
    },
    preferences: { identity: "natural" },
    episodes: { identity: "keyed", identityKey: ["name"] },
    pages: { slotKey: "name" },
    pinned: { identity: "keyed", identityKey: ["name"] },
    counters: { identity: "natural", codecs: { high: "max-integer@1" } },
    links: { identity: "natural" },
    link_history: {
      references: [
        {
          columns: ["kind", "note_id"],
          targetTable: "links",
          targetColumns: ["kind", "note_id"],
          required: false,
        },
      ],
    },
  };
  const setup = {
    policies: rules,
    codecs: mainReplicaCodecs,
    initialize: (db: import("better-sqlite3").Database) => db.exec(extra),
    storeOptions: { protocolEpoch: 1, compatibleReadEpochs: [], eventWindow: false as const },
  };
  const writer = await peer(undefined, join(directory, "desktop.db"), "desktop", setup);
  const checkpoint = writer.checkpoint();
  const phone = await peer(checkpoint, join(directory, "phone.db"), "phone", setup);
  const oracle = await peer(checkpoint, ":memory:", "oracle", setup);
  cleanup.unshift(async () => {
    writer.close();
    phone.close();
    oracle.close();
  });
  const f = await environment(["desktop", "phone"], {
    source: checkpoint.source,
    epoch: checkpoint.epoch,
    checkpoint: checkpoint.id,
    profile: writer.profile.hash,
    protocolEpoch: 1,
    schemaRevision: 1,
  });
  const { sync, publish, install, joinFresh } = archiveRound(f, writer, backup, rules);
  const create = (store: typeof writer, key: string, value: string) =>
    store.write(db => {
      for (const table of ["preferences", "episodes", "pages"])
        db.prepare(`INSERT INTO ${table}(name,value) VALUES(?,?)`).run(key, value);
    });
  const archive = async (key: string) => {
    create(writer, key, "old");
    writer.write(db =>
      db.exec(
        "DELETE FROM preferences; DELETE FROM episodes; DELETE FROM pages; DELETE FROM counters; DELETE FROM links; DELETE FROM pinned"
      )
    );
    await sync(writer, phone, writer);
    await exchange(writer, oracle);
    return publish();
  };
  const deleted = (store: typeof writer) =>
    store
      .logicalRows()
      .filter(row => row.deleted)
      .map(row => row.ref.table)
      .sort();
  writer.write(db =>
    db.exec(`INSERT INTO pinned(name) VALUES('history');
    INSERT INTO notes(title,body) VALUES('keep','{"owner":1}');
    INSERT INTO links(note_id,kind,position) VALUES(1,'history',0);
    INSERT INTO counters VALUES('high',9)`)
  );
  const first = await archive("scratch");
  await install(phone, first);
  const retained = ["counters", "links", "pinned"];
  for (const store of [writer, phone]) expect.soft(deleted(store)).toEqual(retained);
  writer.write(db => db.exec("UPDATE notes SET body='{}'"));
  const second = await archive("again");
  expect.soft(deleted(writer)).toEqual(retained);
  // 手机已经看见删除，但仍在旧基线上。接续不能连同旧生命期一起删掉新建行。
  create(phone, "again", "phone");
  await sync(phone);
  await install(phone, second);
  const fresh = await joinFresh(second, extra);
  expect.soft(deleted(fresh)).toEqual(retained);
  // 缺少旧地址时，含引用的复合主键不能只靠本机编号推导原逻辑身份。
  phone.write(db =>
    db.exec("INSERT INTO link_history(kind,note_id) SELECT 'history',id FROM notes")
  );
  create(writer, "again", "desktop");
  await sync(phone, writer, fresh, phone);
  // 归档时已解绑的旧编号仍可能进入新的弱引用，随后另一端才重建同键。
  writer.write(db => db.exec(`UPDATE notes SET body='{"owner":1}'`));
  await sync(writer, phone);
  phone.write(db => db.exec("INSERT INTO pinned(name) VALUES('history')"));
  await sync(phone, writer, fresh);
  const owner = "SELECT p.name FROM pinned p JOIN notes n ON p.id=json_extract(n.body,'$.owner')";
  expect(writer.driver.db.prepare(owner).pluck().get()).toBe("history");
  await exchange(phone, oracle);
  oracle.assertOriginalReplay();
  expect(oracle.peerPosition().applied).toMatchObject({
    desktop: writer.localSequence(),
    phone: phone.localSequence(),
  });
  const live = (store: typeof writer) => new Set(store.logicalRows().filter(row => !row.deleted));
  for (const store of [writer, phone, fresh]) {
    store.assertOriginalReplay();
    expect(store.peerPosition().settled).toBe(true);
    expect(live(store)).toEqual(live(oracle));
    for (const table of ["preferences", "episodes", "pages"])
      expect(store.driver.db.prepare(`SELECT name,value FROM ${table}`).all()).toEqual([
        { name: "again", value: "phone" },
      ]);
    expect(store.driver.db.pragma("foreign_key_check")).toEqual([]);
    expect(
      store.driver.db
        .prepare(
          "SELECT table_name FROM replica_identity WHERE table_name IN ('preferences','episodes','pages') ORDER BY table_name"
        )
        .pluck()
        .all()
    ).toEqual(["episodes", "pages", "preferences"]);
  }
}, 30000);

it("归档释放无引用的删除身份，跳代手机和新端保留弱引用并能继续编辑", async () => {
  const { directory, backup } = await archiveWorkers();
  const file = join(directory, "phone.db");
  const options = {
    protocolEpoch: 1,
    compatibleReadEpochs: [],
    publicationPolicy: () => ({ scopes: () => [], ready: () => true, allReceivable: () => true }),
  };
  const receipts =
    "CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY NOT NULL, status TEXT NOT NULL, execution_origin TEXT NOT NULL, result_json TEXT NOT NULL);";
  const rules = {
    receipts: { codecs: { execution_origin: "task-execution-origin@1" } },
    ...policies,
    notes: {
      ...policies.notes,
      jsonReferences: { body: [{ path: ["owner"], targetTable: "folders", required: false }] },
    },
  };
  const setup = {
    storeOptions: options,
    policies: rules,
    codecs: mainReplicaCodecs,
    initialize: (db: import("better-sqlite3").Database) => db.exec(receipts),
  };
  const writer = await peer(undefined, join(directory, "writer.db"), "desktop", setup);
  const checkpoint = writer.checkpoint();
  let phone = await peer(checkpoint, file, "phone", setup);
  cleanup.unshift(async () => {
    writer.close();
    phone.close();
  });
  const f = await environment(["desktop", "phone"], {
    source: checkpoint.source,
    epoch: checkpoint.epoch,
    checkpoint: checkpoint.id,
    profile: writer.profile.hash,
    protocolEpoch: 1,
    schemaRevision: 1,
  });
  const { sync, publish, install, joinFresh } = archiveRound(f, writer, backup, rules);
  writer.write(db => {
    db.exec("INSERT INTO folders(title) VALUES('history')");
    db.prepare("INSERT INTO notes(title,body) VALUES('original',?)").run('{"owner":1}');
  });
  const pinned = writer.logicalRows().find(row => row.ref.table === "folders");
  if (!pinned) throw new Error("未创建弱引用目标");
  const audit = (store: typeof writer) => {
    store.assertOriginalReplay();
    const db = store.driver.db;
    const folders = store.logicalRows().filter(row => row.ref.table === "folders");
    expect
      .soft(folders.map(row => ({ ref: row.ref, deleted: row.deleted })))
      .toEqual([{ ref: pinned.ref, deleted: true }]);
    expect
      .soft(
        db.prepare("SELECT count(*) FROM replica_identity WHERE table_name='folders'").pluck().get()
      )
      .toBe(1n);
    expect
      .soft(db.prepare("SELECT count(*) FROM replica_rows").pluck().get())
      .toBe(BigInt(store.logicalRows().length));
    expect(db.prepare("SELECT 1 FROM folders").get()).toBeUndefined();
    expect(db.pragma("foreign_key_check")).toEqual([]);
  };
  const releases = () =>
    writer.driver.db
      .prepare(
        "SELECT DISTINCT owner_key FROM replica_reference_index WHERE target_key GLOB '#release:*' ORDER BY owner_key"
      )
      .pluck()
      .all();
  const archive = async (round: number) => {
    writer.write(db => db.exec("INSERT INTO folders(title) VALUES('temporary')"));
    writer.write(db => db.exec("DELETE FROM folders"));
    await sync(writer);
    await sync(phone);
    const through = writer.localSequence();
    // 手机已确认删除，但没有安装上一轮基线。新编辑位于本轮共同进度之后。
    if (round === 2) writer.write(db => db.exec("UPDATE notes SET title='after cut'"));
    await sync(writer);
    const released = "desktop#" + through;
    const tail = "desktop#" + writer.localSequence();
    expect(releases()).toContain(released);
    if (tail !== released) expect(releases()).toContain(tail);
    const state = await publish();
    expect(state.covered.desktop).toBe(through);
    expect(releases()).not.toContain(released);
    if (tail !== released) expect(releases()).toContain(tail);
    audit(writer);
    return state;
  };
  const first = await archive(1);
  await archive(2);
  expect(
    await f.connect().get(f.root + "archive-v1/roots/" + first.parent + ".bin")
  ).toBeUndefined();
  expect(phone.archiveStart()).toBeUndefined();
  await install(phone, await f.read());
  phone.close();
  phone = await peer(undefined, file, "phone", setup);
  await sync(phone);
  audit(phone);
  expect(phone.driver.db.prepare("SELECT title FROM notes").pluck().get()).toBe("after cut");

  const joined = await joinFresh(await f.read(), receipts);
  audit(joined);
  expect(joined.logicalRows()).toEqual(writer.logicalRows());
  // 恢复须沿用原逻辑键并另起生命周期，清理过头会在此悄悄降级为新建。
  phone.write(db => {
    const previousId = Number(
      db.prepare("SELECT json_extract(body,'$.owner') FROM notes").pluck().get()
    );
    const id = Number(
      db.prepare("INSERT INTO folders(title) VALUES('new life')").run().lastInsertRowid
    );
    db.prepare("INSERT INTO receipts VALUES('undo','undone','phone',?)").run(
      JSON.stringify({ restoredRows: [{ table: "folders", id, previousId }] })
    );
  });
  await sync(phone);
  await sync(joined);
  await sync(writer);
  for (const store of [writer, phone, joined]) {
    store.assertOriginalReplay();
    expect(store.logicalRows()).toEqual(writer.logicalRows());
    expect(
      store.logicalRows().find(row => row.ref.table === "folders" && !row.deleted)?.ref
    ).toEqual({
      ...pinned.ref,
      birth: "phone#1",
    });
    expect(
      store.driver.db
        .prepare("SELECT 1 FROM folders,notes WHERE folders.id=json_extract(notes.body,'$.owner')")
        .get()
    ).toBeUndefined();
  }
}, 30000);

it("删除身份在并发修改到齐之前继续执行删除优先，所有端确认后才能回收", async () => {
  const { directory, backup } = await archiveWorkers();
  const setup = { storeOptions: { protocolEpoch: 1, compatibleReadEpochs: [] } };
  const writer = await peer(undefined, join(directory, "desktop.db"), "desktop", setup);
  const checkpoint = writer.checkpoint();
  const phone = await peer(checkpoint, join(directory, "phone.db"), "phone", setup);
  const slow = await peer(checkpoint, join(directory, "slow.db"), "new", setup);
  cleanup.unshift(async () => {
    writer.close();
    phone.close();
    slow.close();
  });
  const f = await environment(["desktop", "new", "phone"], {
    source: checkpoint.source,
    epoch: checkpoint.epoch,
    checkpoint: checkpoint.id,
    profile: writer.profile.hash,
    protocolEpoch: 1,
    schemaRevision: 1,
  });
  const { sync, publish, install } = archiveRound(f, writer, backup);
  writer.write(db => db.exec("INSERT INTO folders(title) VALUES('before')"));
  await sync(writer, phone, slow);
  // 手机尚未看到删除。先把时钟推进到和桌面删除相同的层，再产生更晚的并发更新。
  phone.write(db => db.exec("INSERT INTO notes(title,body) VALUES('keep','unrelated')"));
  await sync(phone);
  writer.write(db => db.exec("DELETE FROM folders"));
  await sync(writer, slow);
  phone.write(db => db.exec("UPDATE folders SET title='late'"));
  await sync(phone, writer);
  const first = await publish();
  expect(first.covered).toMatchObject({ desktop: "2", phone: "1" });
  expect(slow.peerPosition().applied.phone).toBe("1");
  await install(slow, first);
  expect(slow.logicalRows().find(row => row.ref.table === "folders")?.deleted).toBe(true);
  await sync(slow, phone, writer);
  expect(slow.peerPosition()).toMatchObject({ applied: { phone: "2" }, settled: true });
  expect(slow.driver.db.prepare("SELECT 1 FROM folders").get()).toBeUndefined();
  slow.assertOriginalReplay();
  const second = await publish();
  expect(second.covered).toMatchObject({ desktop: "2", phone: "2" });
  await install(slow, second);
  for (const store of [writer, slow]) {
    store.assertOriginalReplay();
    expect(store.driver.db.prepare("SELECT title FROM notes").pluck().get()).toBe("keep");
    expect.soft(store.logicalRows().filter(row => row.ref.table === "folders")).toEqual([]);
    expect
      .soft(
        store.driver.db.prepare("SELECT 1 FROM replica_identity WHERE table_name='folders'").get()
      )
      .toBeUndefined();
  }
}, 30000);

it.each(["发布前", "发布后"])(
  "归档%s新增的弱引用能解析为已删除身份",
  async timing => {
    const { directory, backup } = await archiveWorkers();
    const rules = {
      ...policies,
      notes: {
        ...policies.notes,
        jsonReferences: { body: [{ path: ["owner"], targetTable: "folders", required: false }] },
      },
    };
    const setup = { policies: rules, storeOptions: { protocolEpoch: 1, compatibleReadEpochs: [] } };
    const writer = await peer(undefined, join(directory, "desktop.db"), "desktop", setup);
    const checkpoint = writer.checkpoint();
    const phone = await peer(checkpoint, join(directory, "phone.db"), "phone", setup);
    cleanup.unshift(async () => {
      writer.close();
      phone.close();
    });
    const f = await environment(["desktop", "phone"], {
      source: checkpoint.source,
      epoch: checkpoint.epoch,
      checkpoint: checkpoint.id,
      profile: writer.profile.hash,
      protocolEpoch: 1,
      schemaRevision: 1,
    });
    const { sync, publish, install, joinFresh } = archiveRound(f, writer, backup, rules);
    writer.write(db => {
      db.exec("INSERT INTO folders(title) VALUES('first'),('second')");
      db.prepare("INSERT INTO notes(title,body) VALUES('log',?)").run('{"owner":1}');
    });
    await sync(writer, phone);
    const address = Number(
      phone.driver.db.prepare("SELECT id FROM folders WHERE title='second'").pluck().get()
    );
    writer.write(db => db.exec("DELETE FROM folders"));
    await sync(writer, phone);
    if (timing === "发布前") {
      writer.write(db => db.prepare("UPDATE notes SET body=?").run('{"owner":2}'));
    }
    await sync(writer);
    const before = writer.logicalRows();
    const state = await publish();
    expect(state.covered.desktop).toBe("2");
    if (timing === "发布后") {
      expect(writer.logicalRows().filter(row => row.ref.table === "folders")).toHaveLength(1);
      phone.write(db =>
        db.prepare("UPDATE notes SET body=?").run(JSON.stringify({ owner: address }))
      );
      await sync(phone, writer);
      expect(writer.peerPosition()).toMatchObject({ settled: true, applied: { phone: "1" } });
      writer.assertOriginalReplay();
    }
    await install(phone, state);
    await sync(phone, writer);
    if (timing === "发布前") expect(writer.logicalRows()).toEqual(before);
    const fresh = await joinFresh(state);
    await sync(fresh);
    for (const store of [writer, phone, fresh]) {
      store.assertOriginalReplay();
      expect(store.peerPosition().settled).toBe(true);
      expect(store.logicalRows()).toEqual(writer.logicalRows());
      expect(store.driver.db.prepare("SELECT 1 FROM folders").get()).toBeUndefined();
    }
    if (timing === "发布后") {
      const original = phone.driver.db
        .prepare("SELECT json_extract(body,'$.owner') FROM notes")
        .pluck()
        .get();
      expect(Number(original)).toBe(address);
      phone.write(db => db.exec("UPDATE notes SET body='{}'"));
      await sync(phone, fresh, writer);
      const next = await publish();
      expect(next.covered.phone).toBe("2");
      await install(phone, next);
      for (const store of [writer, phone]) {
        store.assertOriginalReplay();
        expect(
          store.driver.db.prepare("SELECT 1 FROM replica_identity WHERE table_name='folders'").get()
        ).toBeUndefined();
        expect(
          store.driver.db
            .prepare("SELECT 1 FROM replica_rows WHERE baseline IS NULL AND materialized IS NULL")
            .get()
        ).toBeUndefined();
      }
    }
  },
  30000
);

it("移除前已上传但水位尚未登记的并发修改，必须收齐后才能回收删除身份", async () => {
  const { directory, backup } = await archiveWorkers();
  const setup = { storeOptions: { protocolEpoch: 1, compatibleReadEpochs: [] } };
  const writer = await peer(undefined, join(directory, "desktop.db"), "desktop", setup);
  const checkpoint = writer.checkpoint();
  const phone = await peer(checkpoint, ":memory:", "phone", setup);
  cleanup.unshift(async () => {
    writer.close();
    phone.close();
  });
  const f = await environment(["desktop", "phone"], {
    source: checkpoint.source,
    epoch: checkpoint.epoch,
    checkpoint: checkpoint.id,
    profile: writer.profile.hash,
    protocolEpoch: 1,
    schemaRevision: 1,
  });
  const { sync, run } = archiveRound(f, writer, backup);
  writer.write(db => db.exec("INSERT INTO folders(title) VALUES('before')"));
  await sync(writer, phone);
  phone.write(db => db.exec("INSERT INTO notes(title,body) VALUES('saved','from phone')"));
  await sync(phone);
  writer.write(db => db.exec("DELETE FROM folders"));
  const owner = f.connect();
  const transfer = new AutomaticReplicaSync(writer, owner, 1, 60000);
  try {
    await transfer.start();
    // 手机刚上传修改就在发布新水位前断线。桌面只刷新设备名册并移除手机。
    phone.write(db => db.exec("UPDATE folders SET title='late'"));
    const late = phone
      .frames()
      .find(frame => JSON.parse(Buffer.from(frame).toString()).id === "phone#2");
    if (!late) throw new Error("未生成迟到修改");
    await f.connect("phone").putImmutable(transfer.eventsRoot + bytesHash(late) + ".bin", late);
    await transfer.retireDevice("phone");
  } finally {
    await transfer.stop();
  }
  expect(writer.peerPosition().applied).toMatchObject({ desktop: "2", phone: "1" });
  expect(await run()).toBeUndefined();
  const pending = await f.read("desktop");
  expect(pending.task?.candidate).toMatchObject({ desktop: "2", phone: "1" });
  expect(pending.committed).toBeUndefined();
  const resumed = new AutomaticReplicaSync(
    writer,
    owner,
    1,
    60000,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    "idle",
    desktopReplicaArchive(writer, owner, policies, 1, backup)
  );
  try {
    await resumed.start();
    await vi.waitFor(
      async () => {
        const head = await f.read("desktop");
        expect(head.committed?.task.round).toBe(pending.task?.round);
        expect(writer.archiveStart()?.root).toBe(head.parent);
      },
      { timeout: 15000 }
    );
  } finally {
    await resumed.stop();
  }
  expect(writer.peerPosition()).toMatchObject({ settled: true, applied: { phone: "2" } });
  writer.assertOriginalReplay();
  expect(writer.driver.db.prepare("SELECT title FROM notes").pluck().get()).toBe("saved");
  expect(writer.driver.db.prepare("SELECT 1 FROM folders").get()).toBeUndefined();
}, 30000);
