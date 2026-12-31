import { join } from "node:path";
import { upgradeWorkers } from "./activation-worker-fixture";
import { replicaFeedbackMessage } from "@tau/database-replication/feedback";
import { prepareReplicaBootstrap } from "@tau/database-replication/bootstrap";
import { type ReplicaSyncProgress } from "@tau/database-replication/progress";
// @vitest-environment node
import { afterEach, expect, it } from "vitest";
import { canonicalJson } from "@tau/db-schema/replication";
import {
  bindReplicaDiagnostics,
  ReplicaDiagnostics,
  readReplicaDiagnosticState,
  sampleReplicaDiagnosticState,
  type ReplicaDiagnosticState,
  readReplicaDiagnosticEvent,
  replicaDiagnosticError,
  type ReplicaDiagnosticEvent,
} from "@tau/database-replication/diagnostics";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { AutomaticReplicaSync } from "@tau/database-replication/transport";
import type { ReplicaStore } from "@tau/database-replication/store";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";
import { peer, namespace, exchange } from "./fixture";

it("手机历史失败进入诊断摘要后能关联发布阻塞，不保留数据库原始错误", () => {
  const event = {
    version: 1,
    library: "1234567890abcdef",
    actor: "abcdabcdabcdabcd",
    syncRound: "native",
    time: 123,
    phase: "capture",
    action: "prepared",
    outcome: "error",
    reason: "history",
    step: "history-receipt",
    documentHash: "1111222233334444",
    sqliteCode: 1811,
    errorCode: "CONTENT_HISTORY_INVALID",
  };
  expect(readReplicaDiagnosticEvent({ ...event, message: "private fault" })).toEqual(event);
});

// 手机首次启用曾只留下外层 open/start 失败，快照导入后的原始错误在 Worker 回传时丢失。
it("首次准备失败后，日志轮转和反馈截短仍保留本轮步骤和 SQLite 码，不带原始错误", async () => {
  const identity = { ...namespace, actor: "phone" };
  const host = new ReplicaDiagnostics(identity, () => undefined);
  const worker = new ReplicaDiagnostics(identity, event => host.forward(event));
  const driver = (await WasmReplicaRuntime.create()).open();
  driver.db.exec(`CREATE TABLE notes(id INTEGER PRIMARY KEY);
    CREATE TRIGGER refuse BEFORE INSERT ON notes BEGIN SELECT RAISE(ABORT,'private-note'); END`);
  await expect(
    prepareReplicaBootstrap(
      {
        configuration: {
          sourceId: namespace.source,
          epoch: namespace.epoch,
          actor: identity.actor,
          generation: "local",
          profileHash: "a".repeat(64),
          tables: ["notes"],
        },
        policies: { notes: {} },
        storeOptions: { diagnostics: worker },
      },
      {
        check: () => undefined,
        openSnapshot: async () => ({ status: "snapshot", driver, stamp: "local" }),
        preparation: {
          kind: "notes",
          tables: ["notes"],
          run(db) {
            db.exec("INSERT INTO notes VALUES(1)");
          },
        },
        observe: async () => ({ status: "ready" }),
        createDriver: async () => driver,
        commit: async () => null,
      }
    )
  ).rejects.toThrow("private-note");
  host.emit("lifecycle", "open", {}, new Error("REPLICA_FAILURE"));
  host.emit("lifecycle", "start", {}, new Error("REPLICA_FAILURE"));
  const snapshot = host.snapshot();
  const feedback = (trace: ReplicaDiagnostics) =>
    replicaFeedbackMessage(
      "feedback",
      {
        ...trace.snapshot(),
        state: { registered: false, queues: {}, watermarks: [], watermarksTruncated: false },
      },
      1050
    );
  const initial = feedback(host);
  expect(initial).toContain("bootstrap-prepare");
  expect(initial).toMatch(/"sqliteCode":(19|1811)\b/);
  expect(JSON.stringify(snapshot)).not.toContain("private-note");
  const rotate = (trace: ReplicaDiagnostics) => {
    for (let count = 0; count < 160; count++) trace.emit("transport", "summary", { count });
  };
  rotate(host);
  const retained = feedback(host);
  expect(retained).toContain("bootstrap-prepare");
  expect(retained).toMatch(/"sqliteCode":(19|1811)\b/);

  for (const boundary of ["resume", "register", "storage-import"] as const) {
    const retry = new ReplicaDiagnostics(identity, () => undefined);
    for (const event of snapshot.recent) retry.forward(event);
    if (boundary === "storage-import") retry.emit("plan", "prepared", { reason: boundary });
    else retry.emit("lifecycle", boundary);
    retry.emit("lifecycle", "open", {}, new Error("REPLICA_STORAGE_UNAVAILABLE"));
    const current = feedback(retry);
    expect(current).toContain("REPLICA_STORAGE_UNAVAILABLE");
    expect(current).not.toContain("bootstrap-prepare");
    rotate(retry);
    expect(retry.snapshot().recent.some(event => event.step === "bootstrap-prepare")).toBe(false);
  }
});

// 手机白板删除曾只留下 SQLite 19，事务回滚后再检查已看不到孤立关联。
it("移动回放在回滚前记录外键关系，日志轮转和反馈截短仍保留失败现场", async () => {
  const driver = (await WasmReplicaRuntime.create()).open();
  const db = driver.db;
  const trace = new ReplicaDiagnostics({ ...namespace, actor: "phone" }, () => undefined);
  bindReplicaDiagnostics(db, trace, "candidate");
  try {
    db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE boards(id INTEGER PRIMARY KEY,title TEXT);
      CREATE TABLE pages(id INTEGER PRIMARY KEY,board INTEGER REFERENCES boards(id) ON DELETE RESTRICT);
      INSERT INTO boards VALUES(1,'private-title')`);
    driver.start(["boards"]);
    db.exec("DELETE FROM boards");
    const bytes = driver.take();
    driver.stop();
    db.exec("INSERT INTO boards VALUES(1,'private-title'); INSERT INTO pages VALUES(1,1)");
    expect(() => db.transaction(() => driver.apply(bytes))()).toThrow();
    expect(db.pragma("foreign_key_check")).toEqual([]);
    trace.emit(
      "plan",
      "unconfirmed",
      { trigger: "retry", step: "reconcile" },
      new Error("private-title")
    );
    for (let count = 0; count < 160; count++) trace.emit("transport", "summary", { count });
    const snapshot = trace.snapshot();
    const rollback = snapshot.recent.find(event => event.action === "rollback");
    expect(rollback?.foreignKeys).toEqual([{ table: "pages", parent: "boards", fkid: 0 }]);
    expect(
      readReplicaDiagnosticEvent({
        ...rollback,
        foreignKeys: [
          { table: "pages", parent: "boards", fkid: 0, rowid: 1, body: "private-title" },
          { table: "private-title", parent: "boards", fkid: 0 },
        ],
      })?.foreignKeys
    ).toEqual(rollback?.foreignKeys);
    const message = replicaFeedbackMessage(
      "feedback",
      {
        ...snapshot,
        state: { registered: true, queues: {}, watermarks: [], watermarksTruncated: false },
      },
      1500
    );
    expect(message).toContain("pages");
    expect(message).toContain("boards");
    expect(message).not.toContain("private-title");
    db.exec("UPDATE boards SET title='other-private-title'");
    let offset = 0;
    expect(() =>
      db.transaction(() =>
        driver.applyChanges(capacity => {
          const chunk = bytes.subarray(offset, offset + capacity);
          offset += chunk.length;
          return chunk;
        })
      )()
    ).toThrow();
    const row = trace.snapshot().recent.at(-1);
    expect(row).toMatchObject({ table: "boards", operation: "delete", action: "rollback" });
    expect(JSON.stringify(row)).not.toContain("private-title");
  } finally {
    driver.close();
  }
});

const stores: ReplicaStore[] = [];
afterEach(() => stores.splice(0).forEach(store => store.close()));

it("诊断只允许公开计数和摘要，未知错误与工作线程伪造字段不能泄露隐私或改变事务", async () => {
  const events: ReplicaDiagnosticEvent[] = [];
  const trace = new ReplicaDiagnostics(
    { ...namespace, actor: "private actor" },
    event => events.push(event),
    () => 123
  );
  const store = await peer(undefined, ":memory:", "private actor", {
    storeOptions: { diagnostics: trace },
  });
  stores.push(store);
  const secret = "私密正文标题/Users/隐私资料/病历文件.txt?token=credential";
  store.write(db => db.prepare("INSERT INTO folders VALUES(1,?)").run(secret));
  const before = canonicalJson(store.logicalRows());
  trace.emit(
    "resource",
    "apply",
    {
      count: 1,
      eventHash: secret,
      packageHash: secret,
      dependencyHash: secret,
      step: secret as "fetch",
      cursorHash: secret,
      documentHash: secret,
      sqliteCode: secret as unknown as number,
      revision: secret,
      rowHash: 7 as unknown as string,
      tables: [secret, "notes", "notes"],
      reason: secret,
      ...({ path: secret, body: secret } as object),
    },
    new Error(secret)
  );
  trace.forward({
    version: 1,
    library: trace.library,
    actor: trace.actor,
    syncRound: "round-1",
    phase: "transport",
    action: "download",
    count: 2,
    ...({ credential: secret } as object),
    errorCode: secret,
    time: 0,
  });
  trace.emit("commit", "rollback", {}, new Error("REPLICA_HTTP_503: " + secret));
  for (const phase of [
    "lifecycle",
    "capture",
    "plan",
    "commit",
    "transport",
    "resource",
    "conflict",
  ] as const)
    for (const code of ["ENOSPC", "EACCES", "REPLICA_FIELD_INVALID", "REPLICA_RESOURCE_GC_INVALID"])
      trace.emit(
        phase,
        "unconfirmed",
        { reason: secret, ...({ path: secret, title: secret, token: secret } as object) },
        Object.assign(new Error(code + ": " + secret), { code })
      );
  const text = JSON.stringify(trace.snapshot());
  expect(text).not.toContain(secret);
  expect(JSON.stringify(store.diagnosticSummary())).not.toContain(secret);
  expect(text).not.toContain("private actor");
  expect(text).not.toContain(namespace.source);
  expect(events.find(event => event.errorCode === "REPLICA_HTTP_503")?.phase).toBe("commit");
  expect(events.find(event => event.phase === "resource")?.tables).toEqual(["notes"]);
  expect(replicaDiagnosticError(new Error("REPLICA_PRIVATE_CREDENTIAL: " + secret))).toBe(
    "REPLICA_FAILURE"
  );
  for (let round = 0; round < 2; round++) {
    trace.setRound(`round-${round}`);
    for (const rowHash of ["a".repeat(16), "b".repeat(16)])
      trace.changed("conflict", "prepared", { table: "notes", rowHash, conflicts: 1 });
  }
  expect(
    events.filter(event => event.phase === "conflict" && event.action === "prepared")
  ).toHaveLength(2);
  const throwing = new ReplicaDiagnostics({ ...namespace, actor: "private actor" }, () => {
    throw new Error(secret);
  });
  throwing.emit("commit", "installed", { count: 1 });
  expect(canonicalJson(store.logicalRows())).toBe(before);
});

it("重复慢回放定期留下耗时样本，稳定快速轮询仍去重", () => {
  let now = 0;
  const events: ReplicaDiagnosticEvent[] = [];
  const trace = new ReplicaDiagnostics(
    { ...namespace, actor: "slow" },
    event => events.push(event),
    () => now
  );
  for (now of [0, 1000, 20000, 40000])
    trace.changed("plan", "prepared", {
      waiting: 1,
      durationMs: now === 40000 ? 1 : 5000,
      inputMs: now / 100,
    });
  expect(events.map(event => event.time)).toEqual([0, 20000]);
});

it("只读摘要保持当前水位、未确认原包和冲突原件，失败事务不记作已提交", async () => {
  const events: ReplicaDiagnosticEvent[] = [];
  const trace = new ReplicaDiagnostics({ ...namespace, actor: "left" }, event =>
    events.push(event)
  );
  const store = await peer(undefined, ":memory:", "left", { storeOptions: { diagnostics: trace } });
  stores.push(store);
  store.write(db => db.exec("INSERT INTO folders VALUES(1,'private-folder')"));
  const db = store.driver.db;
  db.exec(
    "CREATE TEMP TRIGGER reject_insert BEFORE INSERT ON folders BEGIN SELECT RAISE(ABORT,'private failure');END"
  );
  expect(() => store.write(db => db.exec("INSERT INTO folders VALUES(2,'private-new')"))).toThrow();
  const stateBefore = db.prepare("SELECT * FROM replica_state").all();
  const framesBefore = store.frames().map(frame => Buffer.from(frame).toString("hex"));
  const summary = store.diagnosticSummary();
  expect(summary.state.queues.replica_outbox).toBe("1");
  expect(summary.state.sequence).toBe("1");
  expect(summary.state.watermarks).toEqual([{ actor: trace.actor, sequence: "1" }]);
  expect(JSON.stringify(summary)).not.toContain("private-");
  expect(
    events.filter(
      event => event.phase === "capture" && event.action === "transaction" && event.count
    )
  ).toHaveLength(1);
  expect(events.find(event => event.action === "rollback")?.errorCode).toBe(
    "SQLITE_CONSTRAINT_TRIGGER"
  );
  expect(db.prepare("SELECT * FROM replica_state").all()).toEqual(stateBefore);
  expect(store.frames().map(frame => Buffer.from(frame).toString("hex"))).toEqual(framesBefore);
  db.exec("PRAGMA query_only=ON");
  expect(readReplicaDiagnosticState(db)).toEqual(summary.state);
});

it("诊断线程只看已提交快照，原生超出查询预算时保留水位并标出缺项", async ({ onTestFinished }) => {
  const { directory, runActivationWorker } = await upgradeWorkers(onTestFinished);
  const file = join(directory, "sample.db");
  const store = await peer(undefined, file, "sample");
  stores.push(store);
  store.write(db => db.exec("INSERT INTO folders VALUES(1,'private input')"));
  const db = store.driver.db;
  const expected = readReplicaDiagnosticState(db);
  const samples: ReplicaDiagnosticState[] = [];
  db.exec("BEGIN IMMEDIATE; DELETE FROM replica_outbox");
  try {
    await runActivationWorker(
      { kind: "diagnostics", file },
      undefined,
      undefined,
      undefined,
      undefined,
      {
        state: value => samples.push(value),
      }
    );
    expect(samples).toEqual([{ ...expected, sampledAt: expect.any(Number) }]);
  } finally {
    db.exec("ROLLBACK");
  }
  let queries = 0;
  const partial = await sampleReplicaDiagnosticState(async sql => {
    if (++queries === 2) throw new Error("REPLICA_QUERY_CAPACITY");
    return db.prepare(sql).all() as Record<string, unknown>[];
  });
  expect(partial).toMatchObject({
    revision: expected.revision,
    sequence: "1",
    omitted: "query-capacity",
  });
  expect(partial.queues.replica_outbox).toBeUndefined();
  const message = replicaFeedbackMessage(
    "feedback",
    { ...store.diagnostics.snapshot(), state: partial },
    4000
  );
  expect(message).toContain("query-capacity");
  expect(message).not.toContain("private input");
});

it("不兼容原因在多轮重试和反馈截断后仍可定位，且不包含拒收包原文", async () => {
  const store = await peer();
  stores.push(store);
  const original = { protocol: 91, private: "unpublished text" };
  await store.receive(new TextEncoder().encode(JSON.stringify(original)));
  const relay = await startLocalReplicaRelay({ database: ":memory:" });
  const trace = store.diagnostics;
  const channel = new AutomaticReplicaSync(
    store,
    new LoopbackReplicaProvider(relay.url, relay.token),
    1,
    60000,
    undefined,
    undefined,
    trace
  );
  try {
    await expect(channel.start()).rejects.toThrow();
    for (let i = 0; i < 160; i++) trace.emit("transport", "summary", { step: "list", count: i });
    const message = replicaFeedbackMessage("feedback", store.diagnosticSummary(), 1800);
    expect(message).toContain("event-protocol");
    expect(message).not.toContain(original.private);
    expect(store.backlog()).toMatchObject({ incompatible: true, invalid: false });
  } finally {
    await channel.stop();
    await relay.close();
  }
});

it("真实收发关联同一轮次，空闲轮询不刷日志，故障重试后恢复且摘要有界", async () => {
  const events: ReplicaDiagnosticEvent[] = [];
  const source = await peer();
  stores.push(source);
  const target = await peer(source.checkpoint());
  stores.push(target);
  const trace = new ReplicaDiagnostics(target.configuration, event => events.push(event));
  const relay = await startLocalReplicaRelay({ database: ":memory:" });
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  let offline = false;
  const sync = new AutomaticReplicaSync(
    target,
    {
      get: name =>
        offline ? Promise.reject(new Error("REPLICA_HTTP_503: private-url")) : provider.get(name),
      list: provider.list.bind(provider),
      putImmutable: provider.putImmutable.bind(provider),
      changes: provider.changes.bind(provider),
    },
    1,
    60000,
    undefined,
    undefined,
    trace
  );
  try {
    const progress: ReplicaSyncProgress[] = [];
    sync.onStatus(status => {
      if (status.progress) progress.push(status.progress);
    });
    await sync.start();
    const idle = events.length;
    await sync.flush();
    await sync.flush();
    expect(events).toHaveLength(idle);
    target.write(db => db.exec("INSERT INTO folders VALUES(1,'private-change')"));
    await sync.flush();
    const uploads = progress.filter(p => p.stage === "uploading-changes");
    expect(uploads.at(-1)?.total).toBeGreaterThan(0);
    expect(uploads.at(-1)?.completed).toBe(uploads.at(-1)?.total);
    expect(
      uploads.every((item, index) => (item.completed ?? 0) >= (uploads[index - 1]?.completed ?? 0))
    ).toBe(true);
    expect(sync.status.progress).toBeUndefined();
    const upload = events.find(event => event.action === "upload");
    expect(upload?.bytes).toBeGreaterThan(0);
    expect(upload?.syncRound).not.toBe("local");
    offline = true;
    await expect(sync.flush()).rejects.toThrow("REPLICA_HTTP_503");
    expect(sync.status.progress).toBeUndefined();
    const error = events.find(event => event.errorCode === "REPLICA_HTTP_503");
    if (!error) throw new Error("missing redacted transport failure");
    expect(error.phase).toBe("transport");
    const failed = events.length;
    await expect(sync.flush()).rejects.toThrow();
    expect(events).toHaveLength(failed);
    offline = false;
    await sync.flush();
    expect(events.at(-1)?.outcome).toBe("idle");
    await exchange(target, source);
    expect(source.logicalRows()).toEqual(target.logicalRows());
    for (let index = 0; index < 200; index++) trace.emit("capture", "converted", { count: index });
    expect(trace.snapshot().recent.length).toBeLessThanOrEqual(128);
    expect(JSON.stringify(trace.snapshot())).not.toContain("private-");
    const message = replicaFeedbackMessage(
      "issue",
      { ...target.diagnosticSummary(), recent: [...trace.snapshot().recent, error] },
      4000
    );
    expect(message.length).toBeLessThanOrEqual(4000);
    expect(message.endsWith("…")).toBe(true);
    expect(message).toContain("REPLICA_HTTP_503");
    expect(message).not.toContain("private-");
  } finally {
    await sync.stop();
    expect(sync.status.progress).toBeUndefined();
    await relay.close();
  }
});
