// @vitest-environment node
import Database from "better-sqlite3";
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { ReplicaDiagnostics } from "@tau/database-replication/diagnostics";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { upgradeWorkers } from "./activation-worker-fixture";
import { initializeReplicaMainSchema } from "../../main/modules/main-schema";
import {
  configuration,
  expectSameFrames,
  open,
  projectImage,
  receiptConnection,
} from "./project-image-fixture";

type Failure = "oom" | "install" | "progress" | "events" | "committed" | "notice";
interface Attempt {
  file: string;
  heap: number;
  cached: boolean;
}

async function fixture(onTestFinished: Parameters<typeof upgradeWorkers>[0]) {
  const workers = await upgradeWorkers(onTestFinished);
  const { directory } = workers;
  const file = join(directory, "receiver.db");
  writeFileSync(file, await projectImage(1));
  const connect = receiptConnection(file, workers, () => ({
    onReconcileNeeded: () => undefined,
    diagnostics: new ReplicaDiagnostics(configuration, () => undefined),
  }));
  async function start() {
    const session = await connect();
    const { store, activation } = session;
    const db = store.driver.db;
    const { policies } = auditMainReplicationCatalog(readReplicationCatalog(db));
    const { signal } = activation;
    workers.desktopLocalCapture(store, "generation", policies, signal);
    const plan = (cached = false) =>
      workers.desktopBackgroundPlan(
        policies,
        () => signal.throwIfAborted(),
        signal,
        undefined,
        cached ? { read: async () => "private-cache" } : undefined
      );
    const close = async () => {
      activation.abort();
      if (db.open) await session.close(false);
    };
    onTestFinished(close);
    return { plan, store, db, controller: activation, close };
  }

  // 在临时构建的线程入口注入退出错误，避免真实耗尽测试进程的内存。正常尝试仍由生产线程规划。
  const entry = join(directory, "replica-activation-worker.js");
  renameSync(entry, join(directory, "original.js"));
  const trace = join(directory, "attempts.json");
  function inject(...failures: Failure[]) {
    writeFileSync(trace, "[]");
    writeFileSync(
      entry,
      `const { workerData: { job }, resourceLimits, parentPort } = require("node:worker_threads");
       if (job.kind !== "plan") return require("./original.js");
       const fs = require("node:fs");
       const path = require("node:path").join(__dirname, "attempts.json");
       const attempts = JSON.parse(fs.readFileSync(path, "utf8"));
       const failure = ${JSON.stringify(failures)}[attempts.length];
       attempts.push({ file: job.file, heap: resourceLimits.maxOldGenerationSizeMb, cached: !!job.localReplay });
       fs.writeFileSync(path, JSON.stringify(attempts));
       function fail() {
         throw Object.assign(new Error("private-payload " + job.file), { code: "ERR_WORKER_OUT_OF_MEMORY" });
       }
       if (["events", "committed", "notice"].includes(failure)) {
         const send = parentPort.postMessage.bind(parentPort);
         parentPort.postMessage = message => {
           if (message.installation?.phase === failure) return setImmediate(fail);
           send(message);
           if (failure === "notice" && message.installationNotice) fail();
         };
         require("./original.js");
       } else if (failure === "install") {
         parentPort.once("message", fail);
         parentPort.postMessage({ installation: { phase: "before" } });
       } else if (failure) {
         if (failure === "progress") parentPort.postMessage({ progress: { stage: "scanning", completed: 0, total: 1 } });
         fail();
       } else require("./original.js");`
    );
  }
  function attempts(): Attempt[] {
    const records = JSON.parse(readFileSync(trace, "utf8")) as Attempt[];
    for (const { file } of records) expect(existsSync(dirname(file))).toBe(false);
    return records;
  }
  return { start, inject, attempts, installEventSchema: workers.installEventSchema };
}

it.for(["原库", "损坏", "改写"])(
  "普通开库中断后仅沿用同一映像的完整核验前缀（%s）",
  { timeout: 30000 },
  async (scenario, { onTestFinished }) => {
    const workers = await upgradeWorkers(onTestFinished);
    const file = join(workers.directory, "resume.db");
    writeFileSync(file, await projectImage(20));
    const connect = receiptConnection(file, workers, () => ({
      onReconcileNeeded: () => undefined,
    }));
    const first = await connect();
    let checked = 0;
    try {
      await expect(
        first.store.prepareOpening(
          async () => {
            throw new Error("before-install");
          },
          progress => {
            if (progress.stage === "verifying-facts" && !progress.table)
              checked = Math.max(checked, progress.completed ?? 0);
          }
        )
      ).rejects.toThrow("before-install");
    } finally {
      await first.close(false);
    }
    if (scenario === "损坏") {
      const folder = join(workers.directory, "replica-verification");
      const prefix = readdirSync(folder).find(name => name.endsWith(".audit"));
      if (!prefix) throw new Error("缺少中断核验前缀");
      const path = join(folder, prefix);
      const [value, digest] = JSON.parse(readFileSync(path, "utf8"));
      // 即使内容仍可解析，损坏的前缀也不能跳过核验。
      writeFileSync(path, JSON.stringify([value + " ", digest]));
    } else if (scenario === "改写") {
      const db = new Database(file);
      db.exec("UPDATE project SET title='outside' WHERE id=1");
      db.close();
    }
    const next = await connect();
    try {
      let resumed = 0;
      const prepare = next.store.prepareOpening(
        async () => undefined,
        progress => {
          if (progress.stage === "verifying-facts" && !progress.table && !resumed)
            resumed = progress.completed ?? 0;
        }
      );
      if (scenario === "改写") {
        await expect(prepare).rejects.toThrow(/REPLICA_UNTRACKED_WRITE/);
        return;
      }
      await prepare;
      expect(checked).toBeGreaterThan(0);
      if (scenario === "原库") expect(resumed).toBe(checked);
      else expect(resumed).toBeLessThan(checked);
      expect(next.store.driver.db.pragma("foreign_key_check")).toEqual([]);
      expect(next.store.backlog().waiting).toBe(false);
    } finally {
      await next.close(false);
    }
  }
);

// 离线编辑补齐后，完整重放曾因没有单个超宽字段而被限制在普通追加的堆预算。
it("无宽字段的完整重放直接使用较高预算，普通追加耗尽后可用新副本恢复", async ({
  onTestFinished,
}) => {
  const { start, inject, attempts } = await fixture(onTestFinished);
  const first = await start();
  const peer = new Database(":memory:");
  initializeReplicaMainSchema(peer, "bench");
  const sender = await open(peer, {}, first.store.checkpoint());
  try {
    sender.write(db => db.exec("INSERT INTO home_panel_layout VALUES('remote',42,0,1)"));
    for (const frame of sender.frames()) expect(await first.store.receive(frame)).toBe("known");
  } finally {
    sender.close();
  }
  const read = (db: Database.Database) =>
    db.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='remote'").pluck().get();
  const pending = (db: Database.Database) =>
    db.prepare("SELECT * FROM replica_inbox WHERE status='received'").all();
  const inbox = pending(first.db);
  expect(inbox.length).toBeGreaterThan(0);
  inject("oom");
  await expect(first.store.reconcileRemote()).rejects.toMatchObject({
    code: "ERR_WORKER_OUT_OF_MEMORY",
  });
  expect(attempts()).toHaveLength(1);
  expect(pending(first.db)).toEqual(inbox);
  expect(read(first.db)).toBeUndefined();
  await first.close();
  const { store, db, plan } = await start();
  inject();
  await store.reconcileRemote();
  expect(read(db)).toBe(42n);
  expect(pending(db)).toEqual([]);
  expect(db.pragma("quick_check", { simple: true })).toBe("ok");
  const revision = db.prepare("SELECT revision FROM replica_state").pluck().get() as bigint;
  const [replay] = attempts();
  inject("oom");
  const recovered = await plan()(store, true, undefined, {
    workerMirror: true,
    appendRevision: revision,
  });
  expect("result" in recovered && recovered.result.prepared.revision).toBe(revision);
  const history = attempts();
  expect(history).toHaveLength(2);
  expect(history[1].file).not.toBe(history[0].file);
  expect(history[1].heap).toBeGreaterThan(history[0].heap);
  expect(replay.heap).toBeGreaterThan(history[0].heap);
  const recent = store.diagnostics.snapshot().recent;
  expect(
    recent.filter(event => event.errorCode === "ERR_WORKER_OUT_OF_MEMORY").at(-1)
  ).toMatchObject({
    oldGenerationMb: history[0].heap,
    count: 1,
  });
  expect(JSON.stringify(recent)).not.toMatch(/private-payload|snapshot\.db/);
}, 60000);

it("可选基线耗尽后仅再试一次，安装开始、取消或并发提交后均不再试", async ({ onTestFinished }) => {
  const { start, inject, attempts } = await fixture(onTestFinished);
  const { plan, store, db, controller } = await start();
  const frames = store.frames();
  const before = db.prepare("SELECT * FROM replica_state").all();
  const cached = plan(true);
  const failed = { code: "ERR_WORKER_OUT_OF_MEMORY" };
  inject("oom", "oom");
  await expect(cached(store, true, undefined, { workerMirror: true })).rejects.toMatchObject(
    failed
  );
  expect(attempts().map(item => item.cached)).toEqual([true, false]);
  const failures = () =>
    store.diagnostics
      .snapshot()
      .recent.filter(item => item.errorCode === "ERR_WORKER_OUT_OF_MEMORY");
  expect(failures().map(event => event.count)).toEqual([1, 2]);
  let installing = false;
  inject("install");
  await expect(
    cached(store, true, undefined, {
      workerMirror: true,
      beforeInstall: () => {
        installing = true;
      },
    })
  ).rejects.toMatchObject(failed);
  expect(installing).toBe(true);
  expect(failures().at(-1)?.action).toBe("unconfirmed");
  expect(attempts()).toHaveLength(1);
  inject("progress");
  await expect(
    cached(
      store,
      true,
      () => {
        db.exec("INSERT INTO schema_meta VALUES('concurrent','1',0)");
      },
      { workerMirror: true }
    )
  ).rejects.toMatchObject(failed);
  expect(attempts()).toHaveLength(1);
  inject("progress");
  await expect(
    cached(store, true, () => controller.abort(), { workerMirror: true })
  ).rejects.toThrow();
  expect(controller.signal.aborted).toBe(true);
  expect(attempts()).toHaveLength(1);
  expect(db.prepare("SELECT * FROM replica_state").all()).toEqual(before);
  expectSameFrames(store, frames);
  expect(db.pragma("quick_check", { simple: true })).toBe("ok");
}, 60000);

// 隔离连接提交后，回执或插件事件交接中断曾漏报整批已落地的变化。
it.for(["committed", "events", "notice"] as const)(
  "隔离安装交接故障（%s）只通知实际提交的变化，下一轮可继续核验",
  { timeout: 60000 },
  async (failure, { onTestFinished }) => {
    const { start, inject, attempts, installEventSchema } = await fixture(onTestFinished);
    const { store, db } = await start();
    inject();
    await store.reconcileRemote();
    const peer = new Database(":memory:");
    initializeReplicaMainSchema(peer, "bench");
    const sender = await open(peer, {}, store.checkpoint());
    try {
      for (const frame of store.frames()) await sender.receive(frame);
      sender.reconcile();
      sender.write(db => {
        const insert = db.prepare("INSERT INTO home_panel_layout VALUES(?,?,0,1)");
        for (let i = 0; i < 300; i++) insert.run("remote-" + i, i);
      });
      for (const frame of sender.frames()) await store.receive(frame);
    } finally {
      sender.close();
    }
    installEventSchema(
      db,
      `CREATE TEMP TABLE tau_domain_event_queue(seq INTEGER PRIMARY KEY,payload TEXT NOT NULL);
      CREATE TEMP TRIGGER notify AFTER INSERT ON main.home_panel_layout
      BEGIN INSERT INTO tau_domain_event_queue(payload) SELECT tau_domain_change(1,'project',NEW.sort,'created'); END;`
    );
    const notices: string[] = [];
    store.onCommitted(change => {
      if (change.origin === "remote") notices.push(change.revision);
    });
    const count = () =>
      db
        .prepare("SELECT count(*) FROM home_panel_layout WHERE panel_id LIKE 'remote-%'")
        .pluck()
        .get();
    const pending = () =>
      db.prepare("SELECT event_id,payload FROM replica_inbox WHERE status='received'").all();
    const revision = () => String(db.prepare("SELECT revision FROM replica_state").pluck().get());
    const inbox = pending(),
      before = revision();
    expect(inbox.length).toBeGreaterThan(0);
    inject(failure);
    const attempt = store.reconcileRemote();
    if (failure === "notice") {
      await expect(attempt).rejects.toThrow();
      expect(count()).toBe(0n);
      expect(pending()).toEqual(inbox);
      expect(revision()).toBe(before);
      expect(notices).toEqual([]);
    } else {
      await expect(attempt).rejects.toMatchObject({ code: "ERR_WORKER_OUT_OF_MEMORY" });
      expect(count()).toBe(300n);
      expect(pending()).toEqual([]);
      expect(notices).toEqual([revision()]);
    }
    expect(attempts()).toHaveLength(1);
    inject();
    await store.reconcileRemote();
    expect(count()).toBe(300n);
    expect(pending()).toEqual([]);
    expect(notices).toEqual([revision()]);
    expect(db.pragma("quick_check", { simple: true })).toBe("ok");
  }
);
