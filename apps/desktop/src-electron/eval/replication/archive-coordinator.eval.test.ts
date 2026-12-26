// @vitest-environment node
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
import { HttpReplicaProvider } from "@tau/database-replication/http-provider";
import {
  AutomaticReplicaSync,
  bytesHash,
  libraryObjectRoot,
} from "@tau/database-replication/transport";
import {
  canonicalJson,
  encodeReplicaPeerRecord,
  type ReplicaPeerRecord,
} from "@tau/db-schema/replication";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { inspectArchiveProgress } from "../../../../../packages/database-replication/src/archive-progress";
import { peer } from "./fixture";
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
  const read = async () => {
    const state = await readReplicaArchive(connect("phone"), scope);
    if (!state) throw new Error("未能读取受控服务的归档状态");
    return state;
  };
  const started: ReplicaArchiveTask[] = [];
  const upload = async (task: ReplicaArchiveTask) => {
    started.push(task);
    const bytes = Buffer.from(
      canonicalJson({
        format: "tau-replica-archive",
        version: 1,
        task,
        header: {},
        clock: "1",
        pages: {},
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
  const { source, epoch, id: checkpoint, profile } = phone.checkpoint();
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
