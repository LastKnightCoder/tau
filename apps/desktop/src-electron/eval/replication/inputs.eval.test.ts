import {
  measureReplicaWork,
  replicaDiagnosticId,
  ReplicaDiagnostics,
} from "@tau/database-replication/diagnostics";
import { ReplicaStore, type ReplicaStoreOptions } from "@tau/database-replication/store";
import { bytesHash } from "@tau/database-replication/transport";
import {
  canonicalJson,
  decodeReplicaEvent,
  encodeReplicaEvent,
  readReplicaPublicationFrame,
  wrapReplicaPublicationFrame,
  type ReplicaCheckpoint,
} from "@tau/db-schema/replication";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import Database from "better-sqlite3";
import { standardReplicaCodecs } from "@tau/collaboration/replication";
import { binding, namespace, peer, policies } from "./fixture";

it("本机捕获直接还原来源触发器结果，失败后仍恢复触发器并保留正常安装的副作用检查", () => {
  const schema = `CREATE TABLE raw_records(id INTEGER PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE raw_receipts(id INTEGER PRIMARY KEY,retired INTEGER NOT NULL);
    CREATE TABLE raw_effects(id INTEGER PRIMARY KEY AUTOINCREMENT,record_id INTEGER NOT NULL);
    CREATE TRIGGER retire_source AFTER DELETE ON raw_records BEGIN UPDATE raw_receipts SET retired=1 WHERE id=OLD.id;END;
    CREATE TRIGGER receipt_effect AFTER UPDATE ON raw_receipts BEGIN INSERT INTO raw_effects(record_id)VALUES(NEW.id);END;
    INSERT INTO raw_records VALUES(1,'original');INSERT INTO raw_receipts VALUES(1,0);`;
  const source = new ReplicaDriver({}),
    target = new ReplicaDriver({});
  try {
    source.db.exec(schema);
    target.db.exec(schema);
    const tables = ["raw_records", "raw_receipts", "raw_effects"];
    source.start(tables);
    source.db.transaction(() => source.db.prepare("DELETE FROM raw_records WHERE id=1").run())();
    const bytes = source.take();
    source.stop();
    expect(() => target.db.transaction(() => target.applyVerified(bytes, tables))()).toThrow();
    expect(target.db.prepare("SELECT retired FROM raw_receipts").pluck().get()).toBe(0n);
    target.db.transaction(() =>
      target.runVerified(target.inspect(bytes), tables, () => target.applyCaptured(bytes))
    )();
    for (const table of tables)
      expect(target.db.prepare(`SELECT * FROM ${table}`).all()).toEqual(
        source.db.prepare(`SELECT * FROM ${table}`).all()
      );
    expect(() => target.db.transaction(() => target.applyCaptured(bytes))()).toThrow();
    expect(() => target.db.transaction(() => target.applyCaptured(Buffer.from([255])))()).toThrow();
    target.db.exec(
      "INSERT INTO raw_records VALUES(2,'after failure');INSERT INTO raw_receipts VALUES(2,0);DELETE FROM raw_records WHERE id=2;"
    );
    expect(target.db.prepare("SELECT retired FROM raw_receipts WHERE id=2").pluck().get()).toBe(1n);
    expect(
      target.db.prepare("SELECT record_id FROM raw_effects ORDER BY id").pluck().all()
    ).toEqual([1n, 2n]);
  } finally {
    source.close();
    target.close();
  }
});

const stores: ReplicaStore[] = [];
const limits = { maxBytes: 16 * 1024 * 1024, maxDependencies: 100000, maxMutations: 100000 };
afterEach(() => {
  for (const store of stores.splice(0)) if (store.driver.db.open) store.close();
});
async function receive(store: ReplicaStore, frames: readonly Uint8Array[]) {
  for (const frame of frames) expect(await store.receive(frame)).toBe("known");
  store.reconcile();
}
async function missing(options?: ReplicaStoreOptions, directory?: string) {
  const source = await peer(
    undefined,
    directory ? join(directory, "source.db") : ":memory:",
    "source",
    {
      initialize: db => db.exec("INSERT INTO notes(title,body) VALUES('original','original')"),
    }
  );
  stores.push(source);
  const checkpoint = source.checkpoint();
  source.write(db => db.exec("UPDATE notes SET title='prepared'"));
  source.write(db => db.exec("UPDATE notes SET body='prepared'"));
  source.write(db => db.exec("INSERT INTO folders(title) VALUES('independent')"));
  source.write(db => db.exec("UPDATE notes SET done=1,completed_at=42"));
  source.registerPublication({ id: "document", events: ["source#1", "source#2"] });
  const target = await peer(
    checkpoint,
    directory ? join(directory, "target.db") : ":memory:",
    "receiver",
    { storeOptions: options }
  );
  stores.push(target);
  const page = await source.framesPage(),
    observed: Uint8Array[] = [];
  let last: Uint8Array | undefined;
  for (const frame of page.frames) {
    const event =
      readReplicaPublicationFrame(frame, source.profile, limits)?.event ??
      decodeReplicaEvent(frame, source.profile, limits);
    if (event.id === "source#2") last = frame;
    else observed.push(frame);
  }
  if (!last) throw new Error("缺片夹具不完整");
  await receive(target, observed);
  return { source, target, checkpoint, observed, last, cursor: page.cursor };
}
async function equalFull(
  target: ReplicaStore,
  checkpoint: ReplicaCheckpoint,
  frames: readonly Uint8Array[]
) {
  const oracle = await peer(checkpoint, ":memory:", "oracle", {
    storeOptions: { eventWindow: false },
  });
  stores.push(oracle);
  await receive(oracle, frames);
  expect(oracle.replayDiagnostics.mode).toBe("full");
  expect(canonicalJson(target.logicalRows())).toBe(canonicalJson(oracle.logicalRows()));
  expect(target.outcomes()).toEqual(oracle.outcomes());
  expect(target.driver.db.pragma("foreign_key_check")).toEqual([]);
  expect(target.driver.db.pragma("integrity_check", { simple: true })).toBe("ok");
  oracle.close();
}

it("回放中止后自动同步和业务请求不重复安装，手动重试和新输入可恢复", async () => {
  const { source, target, last } = await missing();
  const db = target.driver.db;
  let attempts = 0;
  db.function("record_attempt", () => ++attempts);
  db.exec(`CREATE TEMP TRIGGER reject_note BEFORE UPDATE ON notes BEGIN
    SELECT record_attempt();
    SELECT RAISE(ABORT,'install interrupted');
  END`);
  await target.receive(last);
  await expect(target.reconcileRemote()).rejects.toThrow("同步原生回放失败");
  const afterFailure = attempts;
  expect(afterFailure).toBeGreaterThan(0);
  await expect(target.reconcileRemote()).rejects.toThrow("同步原生回放失败");
  expect(() => target.write(connection => connection.exec("DELETE FROM notes"))).toThrow(
    "同步原生回放失败"
  );
  expect(attempts).toBe(afterFailure);
  expect(db.prepare("SELECT title FROM notes").pluck().get()).toBe("original");
  await expect(target.reconcileRemote({ retryFailed: true })).rejects.toThrow("同步原生回放失败");
  expect(attempts).toBeGreaterThan(afterFailure);
  db.exec("DROP TRIGGER reject_note");
  source.write(connection => connection.exec("INSERT INTO folders(title) VALUES('new')"));
  for (const frame of source.frames()) await target.receive(frame);
  await target.reconcileRemote();
  expect(db.prepare("SELECT title,body FROM notes").get()).toEqual({
    title: "prepared",
    body: "prepared",
  });
});

it("切回缺片库时分批核验，期间连接被改写不能交付，重新打开后可补齐原件", async () => {
  const { target, last } = await missing();
  const image = target.driver.db.serialize();
  const reopen = async () => {
    const store = await peer(undefined, ":memory:", "receiver", {
      driver: new ReplicaDriver({}, Buffer.from(image)),
      storeOptions: { initialization: "resume" },
    });
    stores.push(store);
    return store;
  };
  const changed = await reopen();
  const db = changed.driver.db;
  await expect(
    changed.prepareOpening(async () => {
      expect(db.inTransaction).toBe(false);
      db.prepare("UPDATE notes SET title='external'").run();
    })
  ).rejects.toThrow("核验期间资料库发生变化");
  expect(db.prepare("SELECT title FROM notes").pluck().get()).toBe("external");
  expect(changed.outcomes()).toEqual(target.outcomes());

  const resumed = await reopen();
  await resumed.prepareOpening(() => setImmediate());
  expect(resumed.outcomes()).toEqual(target.outcomes());
  resumed.driver.db.exec("CREATE TEMP TABLE local_receipts(id INTEGER PRIMARY KEY)");
  resumed.write(db => db.exec("INSERT INTO local_receipts VALUES(1)"));
  expect(resumed.replayDiagnostics.events).toBe(0);
  await receive(resumed, [last]);
  expect(resumed.driver.db.prepare("SELECT done FROM notes").pluck().get()).toBe(1n);
});

const backgroundPlan: NonNullable<ReplicaStoreOptions["backgroundPlan"]> = async (
  source,
  verified
) => {
  const snapshot = await peer(undefined, ":memory:", "receiver", {
    driver: new ReplicaDriver({}, source.driver.db.serialize()),
    storeOptions: { initialization: "resume" },
  });
  try {
    let image: Buffer | undefined;
    const result = await snapshot.planSnapshot(
      verified,
      () => undefined,
      async mirror => {
        image = mirror.db.serialize();
      }
    );
    if (!image) throw new Error("副本没有生成事实镜像");
    return { result: structuredClone(result), mirror: new ReplicaDriver({}, image) };
  } finally {
    snapshot.close();
  }
};

it("核验依据失效时同步写入在回调前被拦下，候选过期或发现未受管事实时原数据保留", async () => {
  const f = await missing();
  const store = await peer(undefined, ":memory:", "receiver", {
    driver: new ReplicaDriver({}, f.target.driver.db.serialize()),
    storeOptions: { initialization: "resume", backgroundPlan, onReconcileNeeded: () => undefined },
  });
  stores.push(store);
  await store.prepareOpening(() => setImmediate());
  const db = store.driver.db;
  const original = store.frames();
  const invalidate = () =>
    db.exec("CREATE TEMP TABLE IF NOT EXISTS scratch(v); INSERT INTO scratch VALUES(1)");
  invalidate();
  let ran = false;
  expect(() =>
    store.write(() => {
      ran = true;
    })
  ).toThrow("REPLICA_VERIFICATION_PENDING");
  expect(ran).toBe(false);
  const stale = store.prepareWrite();
  invalidate();
  await expect(stale).rejects.toThrow("REPLICA_PLAN_STALE");
  const { managedReplicaDatabase, prepareReplicaWrite, withReplicaCommand } =
    await import("../../main/modules/database-replication/managed");
  const managed = managedReplicaDatabase(store);
  const preparing = prepareReplicaWrite(managed);
  invalidate();
  await preparing;
  let current = true;
  const command = withReplicaCommand(
    managed,
    () => {
      if (!current) throw new Error("DATABASE_CONNECTION_CHANGED");
    },
    async () => {
      await Promise.resolve();
      managed.transaction(() => {
        ran = true;
        managed.exec("DELETE FROM notes");
      })();
    }
  );
  current = false;
  await expect(command).rejects.toThrow("DATABASE_CONNECTION_CHANGED");
  expect(ran).toBe(false);
  invalidate();
  await Promise.all([store.prepareWrite(), store.prepareWrite()]);
  expect(store.frames()).toEqual(original);
  store.write(db => db.exec("INSERT INTO folders(title) VALUES('kept')"));
  const before = store.frames();
  db.exec("UPDATE notes SET title='external'");
  await expect(store.prepareWrite()).rejects.toThrow();
  expect(db.prepare("SELECT title FROM notes").pluck().get()).toBe("external");
  expect(db.prepare("SELECT title FROM folders WHERE title='kept'").get()).toEqual({
    title: "kept",
  });
  expect(store.frames()).toEqual(before);
});

it("后台核验拒绝过时副本，等待的发布组补齐后由原连接原子安装", async () => {
  const f = await missing();
  const reopen = async (onReconcileNeeded?: () => void) => {
    const store = await peer(undefined, ":memory:", "receiver", {
      driver: new ReplicaDriver({}, f.target.driver.db.serialize()),
      storeOptions: { initialization: "resume", backgroundPlan, onReconcileNeeded },
    });
    stores.push(store);
    return store;
  };
  const stale = await reopen();
  await expect(
    stale.prepareOpening(async () => {
      stale.driver.db.exec("UPDATE notes SET title='newer'");
    })
  ).rejects.toThrow("REPLICA_PLAN_STALE");
  expect(stale.driver.db.prepare("SELECT title FROM notes").pluck().get()).toBe("newer");

  const target = await reopen();
  await target.prepareOpening(() => setImmediate());
  expect(target.outcomes()).toEqual(f.target.outcomes());
  await target.receive(f.last);
  // 确认传输游标不能把刚收到、还没合并的发布组标为已协调。
  target.confirmTransfer({
    binding: "a".repeat(64),
    cursor: "received",
    frameCursor: f.cursor,
    maintenance: false,
  });
  // 本机等待解除和传输收件可同时到达，不能让同一水位的两个安装互相作废。
  await Promise.all([target.reconcileRemote(), target.reconcileRemote({ retryFailed: true })]);
  await equalFull(target, f.checkpoint, [...f.observed, f.last]);
  expect(target.driver.db.prepare("SELECT title FROM notes").pluck().get()).toBe("prepared");

  // Windows 下载期间，本机写入不能抢先同步安装收件，也不能把未合并的收件标成已完成。
  let pending: (() => Promise<void>) | undefined;
  const concurrent = await reopen(() => {
    pending = () => concurrent.reconcileRemote();
  });
  await concurrent.prepareOpening(() => setImmediate());
  await concurrent.receive(f.last);
  concurrent.write(db => db.exec("INSERT INTO folders(title) VALUES('local')"));
  expect(concurrent.driver.db.prepare("SELECT title FROM notes").pluck().get()).toBe("original");
  await pending?.();
  expect(concurrent.driver.db.prepare("SELECT title FROM notes").pluck().get()).toBe("prepared");
  expect(
    concurrent.driver.db.prepare("SELECT title FROM folders WHERE title='local'").pluck().get()
  ).toBe("local");
  await equalFull(concurrent, f.checkpoint, concurrent.frames());
});

it.each([false, true])(
  "含本机范围和存储类型=%s 时，勾选不取未变正文且完整原子组跨端接纳",
  async scoped => {
    const queries = new Set<string>();
    const db = new Database(":memory:", {
      nativeBinding: binding,
      verbose(sql) {
        if (typeof sql === "string" && /^SELECT\b/i.test(sql) && /FROM "?notes"?\b/i.test(sql))
          queries.add(sql);
      },
    });
    const integer = standardReplicaCodecs["max-integer@1"];
    if (!integer) throw new Error("缺少勾选存储类型");
    const options: Parameters<typeof peer>[3] = scoped
      ? {
          codecs: {
            "max-integer@1": integer,
            "local@1": {
              ...integer,
              localSql: values => values[0]?.kind === "null",
            },
          },
          policies: {
            notes: { ...policies.notes, codecs: { done: "max-integer@1" } },
            opaque: { codecs: { wide: "local@1" } },
          },
          storeOptions: { localScope: { ownedTables: ["notes"] } },
        }
      : {};
    const source = await peer(undefined, ":memory:", "writer", {
      ...options,
      driver: new ReplicaDriver({}, db),
    });
    const target = await peer(source.checkpoint(), ":memory:", "reader", options);
    stores.push(source, target);
    source.reconcile();
    const seen = () =>
      new Set(
        [...queries].flatMap(sql =>
          db
            .prepare(sql)
            .columns()
            .filter(column => column.table === "notes")
            .map(column => column.column)
        )
      );
    queries.clear();
    source.write(db => db.exec("INSERT INTO notes(title,body) VALUES('task','unchanged')"));
    expect(seen().has("body")).toBe(true);
    queries.clear();
    source.write(db => db.exec("UPDATE notes SET done=1,completed_at=42 WHERE id=1"));
    expect(seen().has("body")).toBe(false);
    await receive(target, source.frames());
    expect(target.driver.db.prepare("SELECT done,completed_at,body FROM notes").get()).toEqual({
      done: 1n,
      completed_at: 42n,
      body: "unchanged",
    });
  }
);

it("批量收件中途失败时不确认部分输入，重试保留原顺序和发布组，重复收件不重复应用", async () => {
  const f = await missing();
  const target = await peer(f.checkpoint, ":memory:", "batch", {
    storeOptions: { batchReceive: true },
  });
  stores.push(target);
  const batch = target.receiveBatch;
  if (!batch) throw new Error("未启用批量收件");
  const db = target.driver.db;
  const frames = [...f.observed, f.last];
  const before = target.peerPosition();
  db.exec(`CREATE TEMP TRIGGER reject_member BEFORE INSERT ON main.replica_events
    WHEN NEW.id='source#2' BEGIN SELECT RAISE(ABORT,'reject-member'); END`);
  await expect(batch(frames, 1)).rejects.toThrow("reject-member");
  for (const table of [
    "replica_inbox",
    "replica_events",
    "replica_publications",
    "replica_publication_members",
  ])
    expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual([]);
  expect(target.peerPosition()).toEqual(before);
  db.exec("DROP TRIGGER reject_member");
  const invalid = new Uint8Array([0]);
  expect(await batch([invalid, ...frames], 1)).toEqual(["invalid", ...frames.map(() => "known")]);
  expect(target.backlog().waiting).toBe(true);
  expect(target.outcomes()).toEqual([]);
  target.reconcile();
  const settled = target.peerPosition();
  expect(await batch(frames, 1)).toEqual(frames.map(() => "known"));
  target.reconcile();
  expect(target.peerPosition()).toEqual(settled);
  expect(db.prepare("SELECT title,body,done FROM notes").get()).toEqual({
    title: "prepared",
    body: "prepared",
    done: 1n,
  });
  await equalFull(target, f.checkpoint, f.source.frames());
});

it("已核对的账本只读新增输入，外部删除旧回执后重新建账", async () => {
  const f = await missing();
  // SQLite Count 只占一条 VM 指令，仍需访问整棵索引的叶页。
  let counts = 0,
    waits = 0;
  const db = new Database(":memory:", {
    nativeBinding: binding,
    verbose(sql) {
      if (typeof sql !== "string") throw new Error("缺少 SQL 计量输入");
      if (/\bcount\s*\(\s*\*\s*\)\s+from\s+replica_(events|applications)\b/i.test(sql)) counts++;
      if (
        /\bselect\s+detail\s+from\s+replica_applications\s+where\s+status\s*=\s*'waiting'/i.test(
          sql
        )
      )
        waits++;
    },
  });
  const target = await peer(f.checkpoint, ":memory:", "ledger", {
    driver: new ReplicaDriver({}, db),
    storeOptions: {
      publicationPolicy: () => ({ scopes: () => [], ready: () => true, allReceivable: () => true }),
      deferApply: () => [],
    },
  });
  stores.push(target);
  await receive(target, f.observed);
  const append = async (name: string) => {
    f.source.write(db => db.prepare("INSERT INTO folders(title) VALUES(?)").run(name));
    const page = await f.source.framesPage(f.cursor);
    f.cursor = page.cursor;
    await receive(target, page.frames);
  };
  await append("first");
  db.prepare("SELECT count(*) FROM replica_events").get();
  expect(counts).toBeGreaterThan(0);
  expect(waits).toBeGreaterThan(0);
  counts = waits = 0;
  await append("second");
  expect(target.replayDiagnostics).toMatchObject({ mode: "append", events: 1 });
  expect({ counts, waits }).toEqual({ counts: 0, waits: 0 });
  db.exec("DELETE FROM replica_applications WHERE event_id='source#3'");
  await append("third");
  expect(target.replayDiagnostics.mode).toBe("full");
  expect(target.outcomes()).toContainEqual(
    expect.objectContaining({ event: "source#3", status: "applied" })
  );
  await receive(target, [f.last]);
  await equalFull(target, f.checkpoint, f.source.frames());
});

it.runIf(process.env.TAU_REPLAY_PRESSURE === "1")(
  "密集更新完整重放与逐笔写入的事实和裁决一致",
  async () => {
    const rows = Number(process.env.TAU_REPLAY_ROWS ?? 600);
    const updates = Number(process.env.TAU_REPLAY_UPDATES ?? 1200);
    if (![rows, updates].every(value => Number.isSafeInteger(value) && value > 0))
      throw new Error("重放基准的行数与更新次数必须为正整数");
    const diagnostics = (actor: string) => ({
      storeOptions: {
        diagnostics: new ReplicaDiagnostics({ ...namespace, actor }, event => {
          if (event.action === "prepared" && event.mode === "full") console.info("完整规划", event);
        }),
      },
    });
    const source = await peer(undefined, ":memory:", "writer", diagnostics("writer"));
    stores.push(source);
    const target = await peer(source.checkpoint(), ":memory:", "reader", diagnostics("reader"));
    stores.push(target);
    source.write(db => {
      const insert = db.prepare("INSERT INTO notes(title,body) VALUES(?, 'initial')");
      for (let index = 0; index < rows; index++) insert.run(String(index));
    });
    for (let index = 0; index < updates; index++) {
      source.write(db =>
        db.prepare("UPDATE notes SET body=? WHERE id=?").run(String(index), (index % rows) + 1)
      );
    }
    for (const frame of source.frames()) await target.receive(frame);
    target.reconcile();
    target.driver.db.exec("DELETE FROM replica_applications");
    const work = measureReplicaWork(target.driver.db);
    const start = performance.now();
    target.reconcile();
    console.info("密集更新完整重放", {
      rows,
      updates,
      elapsedMs: performance.now() - start,
      ...work(),
    });
    expect(target.replayDiagnostics.mode).toBe("full");
    expect(target.logicalRows()).toEqual(source.logicalRows());
    expect(target.outcomes()).toEqual(source.outcomes());
  },
  300000
);

it.runIf(process.env.TAU_REPLAY_PRESSURE === "1")(
  "历史正文超过驻留预算后从原件回读，迟到重排的结果仍与逐笔提交一致",
  async () => {
    const source = await peer();
    stores.push(source);
    const target = await peer(source.checkpoint());
    stores.push(target);
    source.write(db => db.exec("INSERT INTO notes(title,body) VALUES('large','start')"));
    const text = "x".repeat(512 * 1024);
    for (let index = 0; index < 24; index++)
      source.write(db => db.prepare("UPDATE notes SET body=?").run(text + index));
    const frames = source.frames();
    for (const frame of [...frames].reverse()) await target.receive(frame);
    target.reconcile();
    const db = target.driver.db;
    db.exec("DELETE FROM replica_applications");
    const work = measureReplicaWork(db);
    target.reconcile();
    const { replayRetainedBytes, replayReloads } = work();
    console.info("重放正文驻留与回读", { replayRetainedBytes, replayReloads });
    expect(target.replayDiagnostics.mode).toBe("full");
    expect(replayReloads).toBeGreaterThan(0);
    expect(replayRetainedBytes).toBeLessThan(text.length * 24);
    expect(target.logicalRows()).toEqual(source.logicalRows());
    expect(target.outcomes()).toEqual(source.outcomes());
    expect(db.prepare("SELECT body FROM notes").pluck().get()).toBe(text + "23");
  },
  60000
);

it("旧唯一冲突不挡后续独立输入，落选行的依赖保持等待，迟到删除仍可改判", async () => {
  const source = await peer(undefined, ":memory:", "writer", {
    initialize: db => db.exec("INSERT INTO folders(title) VALUES('taken')"),
  });
  const target = await peer(source.checkpoint());
  stores.push(source, target);
  source.write(db => db.exec("DELETE FROM folders"));
  source.write(db => db.exec("INSERT INTO folders(title) VALUES('taken')"));
  source.write(db => db.exec("INSERT INTO opaque(wide) VALUES(17)"));
  source.write(db =>
    db.exec("INSERT INTO notes(folder_id,title,body) SELECT id,'child','kept' FROM folders")
  );
  const [deletion, creation, independent, child] = source.frames();
  if (!deletion || !creation || !independent || !child) throw new Error("缺少离线修改");
  await receive(target, [creation]);
  await receive(target, [independent]);
  expect(target.driver.db.prepare("SELECT wide FROM opaque").pluck().get()).toBe(17n);
  expect(target.replayDiagnostics.events).toBeLessThan(target.outcomes().length);
  await receive(target, [child]);
  expect(target.outcomes()).toContainEqual(
    expect.objectContaining({
      event: "writer#4",
      status: "waiting",
      dependencies: ["writer#2"],
    })
  );
  expect(target.driver.db.prepare("SELECT title FROM notes").all()).toEqual([]);
  target.assertOriginalReplay();
  await receive(target, [deletion]);
  expect(target.outcomes()).toEqual(source.outcomes());
  expect(canonicalJson(target.logicalRows())).toBe(canonicalJson(source.logicalRows()));
  expect(target.driver.db.pragma("foreign_key_check")).toEqual([]);
  target.assertOriginalReplay();
});

function confirmProgress(store: ReplicaStore) {
  const record = store.preparePeerWatermark({
    schemaRevision: 1,
    now: 1,
    publishedSequence: store.localSequence(),
  });
  store.confirmPeer(bytesHash(record));
  return record;
}

it.for(["检查点来源", "原包读取预算"])("本机基线覆盖所有事件后仍核对%s", async mode => {
  const writer = await peer();
  stores.push(writer);
  writer.write(db => db.exec("INSERT INTO folders(title) VALUES('parent')"));
  confirmProgress(writer);
  const cache = await writer.buildLocalReplayBaseline();
  expect(writer.assertLocalReplay(cache)).toBe(true);
  expect(writer.replayDiagnostics.events).toBe(0);
  const { driver, configuration, limits } = writer;
  writer.close({ keepDatabase: true });
  if (mode === "检查点来源")
    driver.db.exec(
      "UPDATE replica_state SET checkpoint=CAST(json_set(CAST(checkpoint AS TEXT),'$.source','other') AS BLOB)"
    );
  const reopened = await ReplicaStore.open(
    driver,
    configuration,
    policies,
    undefined,
    mode === "原包读取预算" ? { ...limits, maxBytes: 8 } : limits,
    undefined,
    { initialization: "resume" }
  );
  stores.push(reopened);
  expect(() => reopened.assertOriginalReplay()).toThrow();
  expect(() => reopened.assertLocalReplay(cache)).toThrow();
});

it.for(["普通接收", "本机基线重开"])(
  "%s时发布组使依赖者延至第二轮才安装，后到的首轮创建仍可占用同一唯一键",
  async mode => {
    const source = await peer(undefined, ":memory:", "grouped");
    const checkpoint = source.checkpoint();
    let target = await peer(checkpoint);
    const other = await peer(checkpoint, ":memory:", "other");
    stores.push(source, target, other);
    source.write(db => db.exec("INSERT INTO folders(title) VALUES('parent')"));
    source.write(db =>
      db.exec("INSERT INTO notes(folder_id,title,body) VALUES(1,'same','dependent')")
    );
    source.write(db => db.exec("INSERT INTO opaque(wide) VALUES(7)"));
    source.registerPublication({ id: "parent", events: ["grouped#1", "grouped#3"] });
    await receive(target, source.frames());
    const read = target.driver.db.prepare("SELECT body FROM notes WHERE title='same'").pluck();
    expect(read.get()).toBe("dependent");
    if (mode === "本机基线重开") {
      expect(target.receivePeer(confirmProgress(source))).toBe("known");
      confirmProgress(target);
      const cache = await target.buildLocalReplayBaseline();
      const { driver, configuration } = target;
      target.close({ keepDatabase: true });
      target = await peer(undefined, ":memory:", configuration.actor, {
        driver,
        storeOptions: { initialization: "resume", localReplayBaseline: () => cache },
      });
      stores.push(target);
      target.reconcile();
    }
    other.write(db => db.exec("INSERT INTO notes(title,body) VALUES('same','independent')"));
    const [original] = other.frames();
    if (!original) throw new Error("缺少并发创建");
    const event = decodeReplicaEvent(original, other.profile, other.limits);
    await receive(target, [encodeReplicaEvent({ ...event, clock: "4" })]);
    expect(read.get()).toBe("independent");
    expect(target.outcomes()).toContainEqual(
      expect.objectContaining({ event: "grouped#2", status: "conflict" })
    );
    target.assertOriginalReplay();
  }
);

it("倒序补入等待链时遇到时钟倒退不能提前放行后继，修正前沿后仍与原件一致", async () => {
  const source = await peer(undefined, ":memory:", "edits", {
    initialize: db => db.exec("INSERT INTO notes(title,body) VALUES('note','start')"),
  });
  const target = await peer(source.checkpoint());
  stores.push(source, target);
  for (const body of ["first", "second", "third", "last"])
    source.write(db => db.prepare("UPDATE notes SET body=?").run(body));
  const [first, second, third, last] = source.frames();
  if (!first || !second || !third || !last) throw new Error("缺少倒序修改");
  const changed = encodeReplicaEvent({
    ...decodeReplicaEvent(third, source.profile, source.limits),
    clock: "5",
  });
  await receive(target, [first, last]);
  await receive(target, [changed]);
  expect(target.outcomes()).toContainEqual(
    expect.objectContaining({
      event: "edits#4",
      status: "conflict",
      reason: "actor-clock-regressed",
    })
  );
  target.assertOriginalReplay();
  await receive(target, [second]);
  expect(target.driver.db.prepare("SELECT body FROM notes").pluck().get()).toBe("third");
  target.assertOriginalReplay();
});

it("缺片组仍在已应用前缀之后时，补齐只重算等待尾段且与完整回放一致", async () => {
  const f = await missing();
  const target = await peer(f.checkpoint, ":memory:", "tail");
  stores.push(target);
  const first = f.observed.filter(
    frame => readReplicaPublicationFrame(frame, f.source.profile, limits)?.event.id === "source#1"
  );
  await receive(target, first);
  expect(target.outcomes()).toContainEqual(
    expect.objectContaining({ event: "source#1", status: "waiting" })
  );
  await receive(target, [f.last]);
  expect(target.replayDiagnostics.mode).toBe("append");
  expect(target.driver.db.prepare("SELECT title,body FROM notes").get()).toEqual({
    title: "prepared",
    body: "prepared",
  });
  await equalFull(target, f.checkpoint, [...first, f.last]);
});

it("补齐一个发布组时保留独立缺片组的等待回执，后续可继续接纳", async () => {
  const f = await missing();
  const other = await peer(f.checkpoint, ":memory:", "other");
  const target = await peer(f.checkpoint, ":memory:", "two-groups");
  stores.push(other, target);
  other.write(db => db.exec("INSERT INTO folders(title) VALUES('first')"));
  other.write(db => db.exec("INSERT INTO folders(title) VALUES('last')"));
  other.registerPublication({ id: "others", events: ["other#1", "other#2"] });
  const select = (frames: readonly Uint8Array[], id: string) => {
    const frame = frames.find(
      frame => readReplicaPublicationFrame(frame, f.source.profile, limits)?.event.id === id
    );
    if (!frame) throw new Error("缺少发布成员");
    return frame;
  };
  const partial = [select(f.observed, "source#1"), select(other.frames(), "other#1")];
  await receive(target, partial);
  expect(
    target
      .outcomes()
      .filter(row => row.status === "waiting")
      .map(row => row.event)
      .sort()
  ).toEqual(["other#1", "source#1"]);
  await receive(target, [f.last]);
  expect(target.replayDiagnostics).toMatchObject({ mode: "append", events: 2 });
  expect(
    target
      .outcomes()
      .filter(row => row.status === "waiting")
      .map(row => row.event)
  ).toEqual(["other#1"]);
  await equalFull(target, f.checkpoint, [...partial, f.last]);
  await receive(target, [select(other.frames(), "other#2")]);
  await equalFull(target, f.checkpoint, [...partial, f.last, ...other.frames()]);
});

it("缺片期间写入本机回执不重复回放旧事件，缺片到达后仍按原组接纳", async () => {
  const f = await missing();
  const before = f.target.outcomes();
  expect(before.some(row => row.status === "waiting")).toBe(true);
  // Windows 配对后连续补写正文历史回执，只有本机表变化。
  f.target.driver.db.exec("CREATE TEMP TABLE local_receipts(id INTEGER PRIMARY KEY)");
  f.target.write(db => db.exec("INSERT INTO local_receipts VALUES(1)"));
  f.target.reconcile();
  expect(f.target.replayDiagnostics.events).toBe(0);
  expect(f.target.outcomes()).toEqual(before);
  expect(f.target.driver.db.prepare("SELECT title FROM notes").pluck().get()).toBe("original");
  await receive(f.target, [f.last]);
  await equalFull(f.target, f.checkpoint, [...f.observed, f.last]);
  expect(f.target.driver.db.prepare("SELECT title FROM notes").pluck().get()).toBe("prepared");
});

it("缺片期间独立的本机元数据组不重放旧事件，补齐后与原件回放一致", async () => {
  const { target, checkpoint, last } = await missing({
    publicationPolicy: () => ({
      metadataOnly: (table, kind) => table === "folders" && kind === "create",
      scopes: () => [],
      ready: () => true,
    }),
  });
  const waiting = target.outcomes().filter(outcome => outcome.status === "waiting");
  expect(waiting.length).toBeGreaterThan(0);
  target.write(db => db.exec("INSERT INTO folders(title) VALUES('new local')"));
  expect(target.replayDiagnostics).toMatchObject({ mode: "append", events: 0 });
  expect(target.outcomes().filter(outcome => outcome.status === "waiting")).toEqual(waiting);
  await receive(target, [last]);
  expect(target.driver.db.prepare("SELECT title FROM notes").pluck().get()).toBe("prepared");
  await equalFull(target, checkpoint, target.frames());
});

it("缺片时完成操作只记等待，补齐后事务回滚不报成功，重试提交才记生效", async () => {
  const { target, last } = await missing();
  const db = target.driver.db;
  const done = () => db.prepare("SELECT done FROM notes").pluck().get();
  const events = () =>
    target
      .diagnosticSummary()
      .recent.filter(event => event.eventHash === replicaDiagnosticId("source#4"));
  const applied = () => events().some(event => event.phase === "commit" && event.applied === 1);
  expect(done()).toBe(0n);
  expect(
    events().some(event => event.phase === "plan" && event.waiting && event.dependencyHash)
  ).toBe(true);
  expect(applied()).toBe(false);
  await target.receive(last);
  db.exec(
    "CREATE TEMP TRIGGER reject_apply BEFORE UPDATE ON replica_applications BEGIN SELECT RAISE(ABORT,'reject receipt'); END"
  );
  expect(() => target.reconcile()).toThrow("reject receipt");
  expect(done()).toBe(0n);
  expect(applied()).toBe(false);
  db.exec("DROP TRIGGER reject_apply");
  target.reconcile();
  expect(done()).toBe(1n);
  expect(applied()).toBe(true);
});

it("旧发布组仍缺片时，独立完整新组只追加新增事务且与全量结果逐轮一致", async () => {
  const stress = process.env.TAU_WAITING_APPEND_STRESS === "1";
  const directory = stress
    ? resolve("../../output/replica-business/waiting-append-pressure", crypto.randomUUID())
    : undefined;
  if (directory) mkdirSync(directory, { recursive: true });
  // 常规场景的等待链仍在窗口内，压力场景会越过窗口并多次重开。
  const storeOptions = { eventWindow: { maxTransactions: 32 } };
  const f = await missing(storeOptions, directory),
    rounds = stress ? 256 : 16;
  let rollbacks = 0,
    restarts = 0;
  const waiting = f.target.outcomes().filter(outcome => outcome.status === "waiting");
  expect(waiting.map(outcome => outcome.event)).toEqual(["source#1", "source#4"]);
  for (let round = 0; round < rounds; round++) {
    if (stress && round % 16 === 0) await setImmediate();
    f.source.write(db => db.prepare("INSERT INTO folders(title) VALUES(?)").run(`new-${round}`));
    f.source.registerPublication({ id: `new-${round}`, events: [`source#${round + 5}`] });
    const page = await f.source.framesPage(f.cursor);
    f.cursor = page.cursor;
    f.observed.push(...page.frames);
    if (stress && round % 23 === 0) {
      for (const frame of page.frames) expect(await f.target.receive(frame)).toBe("known");
      const plan = f.target.prepare(),
        before = canonicalJson({ rows: f.target.logicalRows(), outcomes: f.target.outcomes() });
      expect(f.target.replayDiagnostics.mode).toBe("append");
      expect(f.target.replayDiagnostics.events).toBe(1);
      const apply = f.target.driver.applyVerified.bind(f.target.driver);
      const fault = vi.spyOn(f.target.driver, "applyVerified").mockImplementationOnce((...args) => {
        apply(...args);
        throw new Error("waiting-append-after-apply");
      });
      try {
        expect(() => f.target.commit(plan)).toThrow("waiting-append-after-apply");
        rollbacks++;
      } finally {
        fault.mockRestore();
      }
      expect(canonicalJson({ rows: f.target.logicalRows(), outcomes: f.target.outcomes() })).toBe(
        before
      );
      f.target.reconcile();
    } else {
      await receive(f.target, page.frames);
      expect(f.target.replayDiagnostics.mode).toBe("append");
      expect(f.target.replayDiagnostics.events).toBe(1);
    }
    expect(f.target.driver.db.prepare("SELECT title,body,done FROM notes").get()).toEqual({
      title: "original",
      body: "original",
      done: 0n,
    });
    expect(f.target.outcomes().filter(outcome => outcome.status === "waiting")).toEqual(waiting);
    if (!stress || round % 16 === 0 || round === rounds - 1)
      await equalFull(f.target, f.checkpoint, f.observed);
    if (directory && (round + 1) % 31 === 0) {
      f.target.close();
      f.target = await peer(undefined, join(directory, "target.db"), "receiver", { storeOptions });
      stores.push(f.target);
      f.target.reconcile();
      restarts++;
      expect(f.target.outcomes().filter(outcome => outcome.status === "waiting")).toEqual(waiting);
    }
  }
  f.observed.push(f.last);
  await receive(f.target, [f.last]);
  expect(f.target.driver.db.prepare("SELECT title,body,done FROM notes").get()).toEqual({
    title: "prepared",
    body: "prepared",
    done: 1n,
  });
  await equalFull(f.target, f.checkpoint, f.observed);
  expect(canonicalJson(f.target.logicalRows())).toBe(canonicalJson(f.source.logicalRows()));
  expect(f.target.outcomes().filter(outcome => outcome.status !== "applied")).toEqual([]);
  expect(f.target.replayDiagnostics.mode).toBe(stress ? "full" : "window");
  if (directory) {
    const summary = {
      directory,
      independentGroups: rounds,
      incrementalEventsPerPlan: 1,
      heldFragments: 1,
      oldWaiting: waiting.length,
      postApplyRollbacks: rollbacks,
      restarts,
      sourceTargetVersionsEqual: true,
      scope:
        "real SQLite durable missing publication plus independent append; periodic full oracle, no Tau content runtime, network or phone",
      fullObjectiveComplete: false,
    };
    writeFileSync(join(directory, "summary.json"), JSON.stringify(summary, null, 2));
    writeFileSync(
      "../../output/replica-business/waiting-append-pressure-latest.json",
      JSON.stringify(summary, null, 2)
    );
  }
}, 120000);

it("新清单纳入既有等待成员时重新规划整组，不留下旧回执或提前安装独立成员", async () => {
  const f = await missing();
  f.source.write(db => db.exec("INSERT INTO folders(title) VALUES('new-group-member')"));
  f.source.registerPublication({ id: "dependent-group", events: ["source#4", "source#5"] });
  const page = await f.source.framesPage(f.cursor);
  f.observed.push(...page.frames);
  await receive(f.target, page.frames);
  expect(f.target.replayDiagnostics.mode).toBe("full");
  expect(f.target.driver.db.prepare("SELECT title FROM folders").all()).toEqual([
    { title: "independent" },
  ]);
  expect(f.target.outcomes()).toContainEqual(
    expect.objectContaining({
      event: "source#4",
      status: "waiting",
      reason: "publication-dependency",
    })
  );
  await equalFull(f.target, f.checkpoint, f.observed);
});

it("宿主准备条件曾阻止旧输入时，独立新输入仍触发完整核验并接纳已经准备好的正文", async () => {
  let held = true;
  const f = await missing({
    publicationPolicy: () => ({
      scopes: event =>
        event.mutations.some(mutation => mutation.row.table === "notes") ? ["host#scope"] : [],
      ready: () => true,
      receivable: () => !held,
    }),
  });
  await receive(f.target, [f.last]);
  expect(f.target.driver.db.prepare("SELECT title FROM notes").pluck().get()).toBe("original");
  held = false;
  f.source.write(db => db.exec("INSERT INTO folders(title) VALUES('wake')"));
  const page = await f.source.framesPage(f.cursor);
  await receive(f.target, page.frames);
  expect(f.target.replayDiagnostics.mode).toBe("full");
  expect(f.target.driver.db.prepare("SELECT title,body,done FROM notes").get()).toEqual({
    title: "prepared",
    body: "prepared",
    done: 1n,
  });
  expect(f.target.outcomes().every(outcome => outcome.status === "applied")).toBe(true);
});

it("迟到缺片改变旧时钟判定时完整重算，后续独立浏览不再重算已裁决冲突", async () => {
  const f = await missing({
    publicationPolicy: () => ({
      metadataOnly: (table, kind) => table === "folders" && kind === "create",
      scopes: () => [],
      allReceivable: () => true,
      ready: () => true,
    }),
  });
  const publication = readReplicaPublicationFrame(f.last, f.source.profile, limits);
  if (!publication) throw new Error("发布片段缺失");
  const changed = wrapReplicaPublicationFrame(
    encodeReplicaEvent({ ...publication.event, clock: "100" }),
    canonicalJson(publication.group)
  );
  f.observed.push(changed);
  await receive(f.target, [changed]);
  expect(f.target.replayDiagnostics.mode).toBe("full");
  expect(f.target.outcomes()).toContainEqual(
    expect.objectContaining({
      event: "source#3",
      status: "conflict",
      reason: "actor-clock-regressed",
    })
  );
  await equalFull(f.target, f.checkpoint, f.observed);
  f.target.write(db => db.exec("INSERT INTO folders(title) VALUES('independent browse')"));
  expect(f.target.replayDiagnostics).toMatchObject({ mode: "append", events: 0 });
  await equalFull(f.target, f.checkpoint, f.target.frames());
  f.target.driver.db.exec("DELETE FROM replica_applications WHERE event_id='source#3'");
  f.target.reconcile();
  expect(f.target.replayDiagnostics.mode).toBe("full");
  await equalFull(f.target, f.checkpoint, f.target.frames());
});

it("旧等待输入的宿主范围新近被保护时，重新计算等待依据而不是保留过时回执", async () => {
  let held = false;
  const f = await missing({
    publicationPolicy: () => ({
      scopes: event =>
        event.mutations.some(mutation => mutation.row.table === "notes") ? ["host#scope"] : [],
      ready: () => true,
      receivable: () => !held,
    }),
  });
  held = true;
  f.source.write(db => db.exec("INSERT INTO folders(title) VALUES('independent-wake')"));
  const page = await f.source.framesPage(f.cursor);
  await receive(f.target, page.frames);
  expect(f.target.replayDiagnostics.mode).toBe("full");
  expect(f.target.outcomes()).toContainEqual(
    expect.objectContaining({
      event: "source#1",
      status: "waiting",
      dependencies: expect.arrayContaining(["local-preparation:host#scope"]),
    })
  );
  expect(f.target.driver.db.prepare("SELECT title FROM folders ORDER BY title").all()).toEqual([
    { title: "independent" },
    { title: "independent-wake" },
  ]);
});
