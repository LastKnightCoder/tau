import {
  isReplicaFieldPublished,
  referencedPublicationScopes,
} from "@tau/database-replication/publication-queue";
import { ReplicaIdentities } from "@tau/database-replication/reference-storage";
import { ReplicaStore } from "@tau/database-replication/store";
import {
  canonicalJson,
  decodeReplicaEvent,
  nativeValue,
  readReplicaPublicationFrame,
  reconcileReplicaEvents,
  referenceKey,
  sqlValue,
  UnsupportedReplicaProtocol,
  wrapReplicaPublicationFrame,
  type LogicalRow,
  type ReplicaCheckpoint,
  type ReplicaEvent,
} from "@tau/db-schema/replication";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { peer, policies, visible } from "./fixture";

const owned: ReplicaStore[] = [];
const directories: string[] = [];

async function queued(
  checkpoint?: ReplicaCheckpoint,
  path = ":memory:",
  actor = "automatic",
  declared?: boolean
) {
  const store = await peer(checkpoint, path, actor, {
    initialize: db => {
      db.exec(
        "CREATE TABLE IF NOT EXISTS preparation_ready(scope TEXT PRIMARY KEY NOT NULL,ready INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS future_feature(id INTEGER PRIMARY KEY AUTOINCREMENT,note_id INTEGER NOT NULL REFERENCES notes(id),value TEXT NOT NULL)"
      );
      if (declared !== undefined)
        db.exec("CREATE TABLE IF NOT EXISTS unrelated_cache(id INTEGER PRIMARY KEY,value TEXT)");
      if (!checkpoint && !db.prepare("SELECT id FROM notes").get())
        db.exec(
          "INSERT INTO notes(id,title,body) VALUES(7,'original','original'),(8,'other','other')"
        );
    },
    policies: {
      ...policies,
      preparation_ready: { scope: "local" },
      ...(declared !== undefined ? { unrelated_cache: { scope: "local" as const } } : {}),
    },
    storeOptions: {
      publicationPolicy: db => ({
        localInputs: declared ? ["preparation_ready"] : undefined,
        // 即使宿主没有额外接收限制，未封存的本机修改仍要保护。
        allReceivable: () => true,
        scopes: (event, current) => referencedPublicationScopes(event, current, "notes"),
        diagnosticScope: () => ({ table: "notes", reason: "document" }),
        ready: scope =>
          Boolean(
            db.prepare("SELECT ready FROM preparation_ready WHERE scope=?").pluck().get(scope)
          ),
      }),
    },
  });
  owned.push(store);
  return store;
}

function noteScope(store: ReplicaStore, id: number) {
  const binding = new ReplicaIdentities(store.driver.db).binding("notes", [sqlValue(BigInt(id))]);
  if (!binding) throw new Error("测试正文身份缺失");
  return referenceKey(binding.ref);
}

function ready(store: ReplicaStore, scope: string) {
  store.write(db =>
    db
      .prepare(
        "INSERT INTO preparation_ready(scope,ready) VALUES(?,1) ON CONFLICT(scope) DO UPDATE SET ready=1"
      )
      .run(scope)
  );
}
afterEach(() => {
  for (const store of owned.splice(0)) if (store.driver.db.open) store.close();
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function text(row: LogicalRow, field: string) {
  const value = row.fields[field]?.value;
  if (value?.kind !== "values" || value.values[0]?.kind !== "text")
    throw new Error("测试记录缺少文本字段");
  return nativeValue(value.values[0]);
}

it("字段发布依据区分未证明基线、等待的本机贡献、封存与已接收事实", async () => {
  const source = await queued(),
    target = await queued(source.checkpoint(), ":memory:", "received-device");
  const published = (store: ReplicaStore) =>
    store.driver.db.transaction(() => {
      const id = store.driver.db
        .prepare("SELECT id FROM notes WHERE title='original'")
        .pluck()
        .get();
      if (typeof id !== "bigint") throw new Error("发布依据测试记录缺少本机地址");
      return isReplicaFieldPublished(
        store.driver.db,
        store.profile,
        "notes",
        [sqlValue(id)],
        "body"
      );
    })();
  expect(published(source)).toBe(false);
  expect(published(target)).toBe(false);
  source.write(db => db.exec("UPDATE notes SET body='prepared-state' WHERE id=7"));
  expect(published(source)).toBe(false);
  ready(source, noteScope(source, 7));
  expect(published(source)).toBe(true);
  for (const bytes of source.frames()) await target.receive(bytes);
  target.reconcile();
  expect(published(target)).toBe(true);
  target.write(db => db.exec("UPDATE notes SET body='not-archived-state' WHERE title='original'"));
  expect(published(target)).toBe(false);
  expect(published(source)).toBe(true);
});

it("实际事务自动留下等待事件，新普通引用表沿声明归组，独立记录继续发送", async () => {
  const source = await queued(),
    target = await queued(source.checkpoint(), ":memory:", "other-device");
  source.write(db => db.exec("UPDATE notes SET title='prepared' WHERE id=7"));
  source.write(db => db.exec("INSERT INTO future_feature(note_id,value) VALUES(7,'new-feature')"));
  source.write(db => db.exec("INSERT INTO folders(title) VALUES('independent')"));
  const independent = source.diagnostics
    .snapshot()
    .recent.findLast(event => event.phase === "capture" && event.action === "transaction");
  expect(independent?.checkedScopes).toBe(0);
  expect(
    source
      .diagnosticSummary()
      .recent.some(
        event =>
          event.action === "publication" &&
          event.table === "notes" &&
          event.reason === "document" &&
          /^[a-f0-9]{16}$/.test(event.scopeHash ?? "")
      )
  ).toBe(true);
  expect(
    source.driver.db
      .prepare("SELECT event_id FROM replica_publication_pending ORDER BY event_id")
      .pluck()
      .all()
  ).toEqual(["automatic#1", "automatic#2"]);
  for (const frame of source.frames()) expect(await target.receive(frame)).toBe("known");
  target.reconcile();
  expect(target.driver.db.prepare("SELECT title FROM folders").pluck().get()).toBe("independent");
  expect(
    target.driver.db.prepare("SELECT COUNT(*) FROM notes WHERE title='original'").pluck().get()
  ).toBe(1n);
  const before = await source.framesPage();
  ready(source, noteScope(source, 7));
  const groups = source.publications();
  expect(
    groups.some(
      group => canonicalJson(group.events) === canonicalJson(["automatic#1", "automatic#2"])
    )
  ).toBe(true);
  const page = await source.framesPage(before.cursor);
  expect(page.frames.length).toBeGreaterThan(0);
  for (const frame of page.frames) expect(await target.receive(frame)).toBe("known");
  target.reconcile();
  expect(
    target.driver.db
      .prepare("SELECT f.value,n.title FROM future_feature f JOIN notes n ON n.id=f.note_id")
      .get()
  ).toEqual({ value: "new-feature", title: "prepared" });
  expect(
    source.driver.db.prepare("SELECT event_id FROM replica_publication_pending").all()
  ).toEqual([]);
});

it("本机捕获的独立完成状态直接封组，保留已有历史且与冷端完整重放一致", async () => {
  const source = await queued();
  const directory = mkdtempSync(join(tmpdir(), "tau-publication-singleton-"));
  directories.push(directory);
  const path = join(directory, "receiver.db");
  const target = await queued(source.checkpoint(), path, "receiver");
  ready(source, noteScope(source, 7));
  target.write(db => db.exec("INSERT INTO folders(title) VALUES('earlier')"));
  for (const bytes of target.frames()) await source.receive(bytes);
  source.reconcile();
  const native = new ReplicaDriver({}, source.driver.db.serialize());
  try {
    native.start(["notes"]);
    native.db.exec("UPDATE notes SET done=1,completed_at=123 WHERE id=7");
    source.applyCaptured(native.take());
  } finally {
    native.stop();
    native.close();
  }
  source.reconcile();
  expect(source.replayDiagnostics).toMatchObject({ mode: "append", events: 0 });
  for (const bytes of source.frames()) await target.receive(bytes);
  target.reconcile();
  expect(target.replayDiagnostics).toMatchObject({ mode: "append", events: 1 });
  expect(
    target.driver.db.prepare("SELECT done,completed_at FROM notes WHERE title='original'").get()
  ).toEqual({ done: 1n, completed_at: 123n });
  expect(canonicalJson(source.logicalRows())).toBe(canonicalJson(target.logicalRows()));
  expect(source.outcomes()).toEqual(target.outcomes());
  target.close();
  const cold = await queued(undefined, path, "receiver");
  cold.reconcile();
  expect(cold.replayDiagnostics.mode).toBe("full");
  expect(canonicalJson(source.logicalRows())).toBe(canonicalJson(cold.logicalRows()));
  expect(source.outcomes()).toEqual(cold.outcomes());
});

// 真机新建文章时，活动计数穿插在待封的正文和历史之间，曾导致桌面端整库重放。
it.each(["写入期间", "延迟封组前", "延迟封组时穿插"])(
  "正文%s结算独立计数，收件保持增量并与完整重放一致",
  async timing => {
    let sealed = false;
    const options = {
      initialize(db: ReplicaStore["driver"]["db"]) {
        db.exec("CREATE TABLE counts(day TEXT PRIMARY KEY NOT NULL,total INTEGER NOT NULL)");
      },
      policies: { ...policies, counts: { identity: "natural" as const } },
    };
    const source = await peer(undefined, ":memory:", "writer", {
      ...options,
      storeOptions: {
        publicationPolicy: () => ({
          scopes: event =>
            event.mutations.some(mutation => mutation.row.table === "notes") ? ["document"] : [],
          ready: () => sealed,
        }),
      },
    });
    const target = await peer(source.checkpoint(), ":memory:", "reader", options);
    owned.push(source, target);
    source.write(db => db.exec("INSERT INTO notes(title,body)VALUES('title','initial')"));
    const settle = () => source.write(db => db.exec("INSERT INTO counts VALUES('today',1)"));
    if (timing !== "延迟封组前") {
      settle();
      sealed = timing === "写入期间";
    }
    source.write(db => db.exec("UPDATE notes SET body='final'"));
    if (!sealed) {
      if (timing === "延迟封组前") settle();
      sealed = true;
      source.flushPublications();
      source.reconcile();
      expect(source.replayDiagnostics.mode).toBe("append");
    }
    expect(source.publications().map(group => group.events)).toContainEqual([
      "writer#1",
      timing === "延迟封组前" ? "writer#2" : "writer#3",
    ]);
    for (const frame of source.frames()) await target.receive(frame);
    target.reconcile();
    target.write(db => db.exec("INSERT INTO folders(title) VALUES('remote')"));
    for (const frame of target.frames()) await source.receive(frame);
    source.reconcile();
    expect(source.replayDiagnostics).toMatchObject({ mode: "append", events: 1 });
    source.assertOriginalReplay();
    expect(canonicalJson(source.logicalRows())).toBe(canonicalJson(target.logicalRows()));
  }
);

// 日记的正文、历史已应用后，本机准备回执才解除封存屏障。跨越其他事件的组仍需重新裁决。
it.each([false, true])("本机延迟封组只接续连续已应用尾段，穿插其他提交=%s", async gap => {
  let ready = false;
  const source = await peer(undefined, ":memory:", "author", {
    storeOptions: {
      publicationPolicy: () => ({
        scopes: event => (event.mutations.some(m => m.row.table === "notes") ? ["document"] : []),
        ready: () => ready,
      }),
    },
  });
  owned.push(source);
  source.write(db => db.exec("INSERT INTO notes(title,body)VALUES('diary','first')"));
  if (gap) source.write(db => db.exec("INSERT INTO folders(title)VALUES('independent')"));
  source.write(db => db.exec("UPDATE notes SET body='sealed' WHERE title='diary'"));
  expect(source.flushPublications().waiting).toContain("author#1");
  ready = true;
  expect(source.flushPublications().pending).toBe(false);
  source.reconcile();
  expect(source.replayDiagnostics.mode).toBe(gap ? "full" : "append");
  expect(source.publications().map(group => group.events)).toContainEqual([
    "author#1",
    gap ? "author#3" : "author#2",
  ]);
  source.assertOriginalReplay();
});

// 两篇正文先后保存，历史反序补齐。逐组判断曾把同一事务中的另一组当成未知间隔。
it.each(["独立", "同一行", "未声明"])(
  "多组本机写入交错时遵守依赖和行级核验范围，%s",
  async mode => {
    let ready = false;
    const source = await peer(undefined, ":memory:", "author", {
      initialize: db =>
        db.exec("INSERT INTO notes(id,title,body) VALUES(1,'first',''),(2,'second','')"),
      storeOptions: {
        replayByRow: event =>
          mode !== "未声明" &&
          event.mutations.every(m => m.kind === "update" && m.row.table === "notes"),
        publicationPolicy: () => ({
          scopes: event => [event.sequence === "1" || event.sequence === "4" ? "first" : "second"],
          ready: () => ready,
        }),
      },
    });
    owned.push(source);
    const change = (id: number, value: string) =>
      source.write(db => db.prepare("UPDATE notes SET body=? WHERE id=?").run(value, id));
    change(1, "a");
    // 同一行上的因果依赖必须优先把整组连起来。
    for (const title of ["b", "bb"])
      source.write(db =>
        db.prepare("UPDATE notes SET title=? WHERE id=?").run(title, mode === "同一行" ? 1 : 2)
      );
    change(1, "aa");
    ready = true;
    expect(source.flushPublications()).toMatchObject({ pending: false, failed: [] });
    const members = source.publications().map(group => group.events);
    expect(members).toEqual(
      mode === "同一行"
        ? [["author#1", "author#2", "author#3", "author#4"]]
        : expect.arrayContaining([
            ["author#1", "author#4"],
            ["author#2", "author#3"],
          ])
    );
    source.reconcile();
    expect(source.replayDiagnostics.mode).toBe(mode === "未声明" ? "full" : "append");
    source.assertOriginalReplay();
  }
);

it("一笔跨正文修改先归并所有未发布依赖，全部范围就绪后才封存", async () => {
  const source = await queued();
  source.write(db => db.exec("UPDATE notes SET title='first' WHERE id=7"));
  source.write(db => db.exec("UPDATE notes SET title='second' WHERE id=8"));
  source.write(db =>
    db.exec("INSERT INTO links(note_id,kind,position) VALUES(7,'joined',1),(8,'joined',2)")
  );
  const left = noteScope(source, 7),
    right = noteScope(source, 8);
  ready(source, left);
  expect(source.frames()).toEqual([]);
  for (let pass = 0; pass < 8; pass++) expect(source.flushPublications(1).pending).toBe(true);
  ready(source, right);
  expect(source.publications().map(group => group.events)).toEqual([
    ["automatic#1", "automatic#2", "automatic#3"],
  ]);
  expect(source.driver.db.prepare("SELECT event_id FROM replica_publication_links").all()).toEqual(
    []
  );
});

it("捕获等待记录失败时业务和事件一起回滚，封存失败则保留已提交修改供重试", async () => {
  const source = await queued();
  source.driver.db.exec(
    "CREATE TRIGGER reject_pending BEFORE INSERT ON replica_publication_pending BEGIN SELECT RAISE(ABORT,'pending-failure'); END;"
  );
  expect(() => source.write(db => db.exec("UPDATE notes SET title='rejected' WHERE id=7"))).toThrow(
    "pending-failure"
  );
  expect(source.driver.db.prepare("SELECT title FROM notes WHERE id=7").pluck().get()).toBe(
    "original"
  );
  expect(source.driver.db.prepare("SELECT id FROM replica_events").all()).toEqual([]);
  source.driver.db.exec("DROP TRIGGER reject_pending");
  source.write(db => db.exec("UPDATE notes SET title='retained' WHERE id=7"));
  source.driver.db.exec(
    "CREATE TRIGGER reject_sealing BEFORE INSERT ON replica_publication_members BEGIN SELECT RAISE(ABORT,'sealing-failure'); END;"
  );
  ready(source, noteScope(source, 7));
  expect(source.driver.db.prepare("SELECT title FROM notes WHERE id=7").pluck().get()).toBe(
    "retained"
  );
  expect(source.frames()).toEqual([]);
  expect(source.flushPublications().failed).toEqual([
    { event: "automatic#1", error: expect.stringContaining("sealing-failure") },
  ]);
  expect(source.publications()).toEqual([]);
  source.driver.db.exec("DROP TRIGGER reject_sealing");
  expect(source.flushPublications().sealed.length).toBe(1);
  expect(source.frames().length).toBe(1);
});

it("重开后按持久等待和依赖继续封存，不依赖内存中的准备任务", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tau-publication-queue-")),
    path = join(directory, "source.db");
  directories.push(directory);
  let source = await queued(undefined, path);
  source.write(db => db.exec("UPDATE notes SET title='retained' WHERE id=7"));
  const scope = noteScope(source, 7);
  source.close();
  await expect(
    peer(undefined, path, "automatic", {
      initialize: db =>
        db.exec(
          "CREATE TABLE IF NOT EXISTS preparation_ready(scope TEXT PRIMARY KEY NOT NULL,ready INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS future_feature(id INTEGER PRIMARY KEY AUTOINCREMENT,note_id INTEGER NOT NULL REFERENCES notes(id),value TEXT NOT NULL)"
        ),
      policies: { ...policies, preparation_ready: { scope: "local" } },
    })
  ).rejects.toThrow("发布策略");
  source = await queued(undefined, path);
  expect(source.frames()).toEqual([]);
  expect(source.flushPublications().waiting).toEqual(["automatic#1"]);
  ready(source, scope);
  expect(source.publications().map(group => group.events)).toEqual([["automatic#1"]]);
  expect(source.driver.db.pragma("foreign_key_check")).toEqual([]);
});

it("本机未封存范围保护收到的相关更新，独立远端记录继续接纳，准备后恢复合并", async () => {
  const local = await queued(),
    remote = await queued(local.checkpoint(), ":memory:", "remote");
  local.write(db => db.exec("UPDATE notes SET title='local-input' WHERE id=7"));
  const remoteId = Number(
    remote.driver.db.prepare("SELECT id FROM notes WHERE title='original'").pluck().get()
  );
  remote.write(db => db.prepare("UPDATE notes SET body='remote-input' WHERE id=?").run(remoteId));
  ready(remote, noteScope(remote, remoteId));
  remote.write(db => db.exec("INSERT INTO folders(title) VALUES('remote-independent')"));
  for (const frame of remote.frames()) await local.receive(frame);
  local.reconcile();
  expect(local.driver.db.prepare("SELECT title,body FROM notes WHERE id=7").get()).toEqual({
    title: "local-input",
    body: "original",
  });
  expect(local.driver.db.prepare("SELECT title FROM folders").pluck().get()).toBe(
    "remote-independent"
  );
  expect(local.outcomes()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        event: "remote#1",
        status: "waiting",
        dependencies: [expect.stringContaining("local-preparation:")],
      }),
    ])
  );
  ready(local, noteScope(local, 7));
  local.reconcile();
  expect(local.driver.db.prepare("SELECT title,body FROM notes WHERE id=7").get()).toEqual({
    title: "local-input",
    body: "remote-input",
  });
});

function validate(rows: readonly LogicalRow[]) {
  // 两个独立存储事实必须一起变化，模拟标题意图与物化检查点的发布契约。
  if (
    rows.some(
      row => row.ref.table === "notes" && !row.deleted && text(row, "title") !== text(row, "body")
    )
  )
    return { code: "incomplete-document" };
}

async function setup(invalid = false) {
  const store = await peer(undefined, ":memory:", "publisher", {
    initialize: db => db.exec("INSERT INTO notes(title,body) VALUES('original','original')"),
  });
  owned.push(store);
  const checkpoint = store.checkpoint();
  store.write(db => db.exec("UPDATE notes SET title='prepared'"));
  store.write(db => db.exec(`UPDATE notes SET body='${invalid ? "invalid" : "prepared"}'`));
  store.write(db => db.exec("INSERT INTO folders(title) VALUES('independent')"));
  store.write(db => db.exec("UPDATE notes SET done=1,completed_at=42"));
  const events = store.frames().map(frame =>
    decodeReplicaEvent(frame, store.profile, {
      maxBytes: 16 * 1024 * 1024,
      maxMutations: 100000,
      maxDependencies: 100000,
    })
  );
  const first = events[0],
    last = events[1],
    independent = events[2],
    dependent = events[3];
  if (!first || !last || !independent || !dependent) throw new Error("事件夹具不完整");
  const group = { id: "document-preparation", events: [first.id, last.id] };
  const plan = (input: readonly ReplicaEvent[], groups = [group]) =>
    reconcileReplicaEvents(
      store.profile,
      checkpoint,
      input,
      validate,
      [],
      {},
      new Set(),
      undefined,
      groups
    );
  return { store, checkpoint, events, first, last, independent, dependent, group, plan };
}

it.each([false, true])(
  "本机输入声明为%s时，私有缓存不释放未封存输入，准确准备后才接纳远端修改",
  async declared => {
    const local = await queued(undefined, ":memory:", "local", declared);
    const remote = await queued(local.checkpoint(), ":memory:", "remote", declared);
    local.write(db => db.exec("UPDATE notes SET title='local-input' WHERE id=7"));
    const remoteId = Number(
      remote.driver.db.prepare("SELECT id FROM notes WHERE title='original'").pluck().get()
    );
    remote.write(db => db.prepare("UPDATE notes SET body='remote-input' WHERE id=?").run(remoteId));
    ready(remote, noteScope(remote, remoteId));
    for (const frame of remote.frames()) await local.receive(frame);
    local.reconcile();
    const change = (table: string, write: () => void) => {
      const previousStamp = local.driver.stamp();
      local.driver.start([table, ...local.profile.tables.map(table => table.name)]);
      let bytes: Buffer;
      try {
        write();
        bytes = local.driver.take();
      } finally {
        local.driver.stop();
      }
      local.invalidatePlanning({ previousStamp, changes: local.driver.inspect(bytes) });
      local.flushPublications();
      local.reconcile();
    };
    change("unrelated_cache", () =>
      local.driver.db.exec("INSERT INTO unrelated_cache VALUES(1,'new')")
    );
    expect(local.driver.db.prepare("SELECT title,body FROM notes WHERE id=7").get()).toEqual({
      title: "local-input",
      body: "original",
    });
    change("preparation_ready", () =>
      local.driver.db.prepare("INSERT INTO preparation_ready VALUES(?,1)").run(noteScope(local, 7))
    );
    expect(local.driver.db.prepare("SELECT title,body FROM notes WHERE id=7").get()).toEqual({
      title: "local-input",
      body: "remote-input",
    });
    expect(local.backlog()).toEqual({
      waiting: false,
      conflict: false,
      invalid: false,
      incompatible: false,
    });
  }
);

it("缺少发布组成员时保留等待，独立事实继续，补齐后只校验整组最终状态", async () => {
  const f = await setup();
  const partial = f.plan([f.first, f.independent, f.dependent]);
  expect(partial.outcomes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ event: f.first.id, status: "waiting", dependencies: [f.last.id] }),
      expect.objectContaining({ event: f.independent.id, status: "applied" }),
      expect.objectContaining({ event: f.dependent.id, status: "waiting" }),
    ])
  );
  const row = partial.rows.find(row => row.ref.table === "notes");
  if (!row) throw new Error("正文记录丢失");
  expect(text(row, "title")).toBe("original");
  expect(partial.rows.some(row => row.ref.table === "folders" && !row.deleted)).toBe(true);
  const complete = f.plan(f.events);
  expect(complete.outcomes.every(outcome => outcome.status === "applied")).toBe(true);
  const completed = complete.rows.find(row => row.ref.table === "notes");
  if (!completed) throw new Error("正文记录丢失");
  expect(text(completed, "title")).toBe("prepared");
  expect(text(completed, "body")).toBe("prepared");
});

function permutations<T>(values: readonly T[]): T[][] {
  if (!values.length) return [[]];
  return values.flatMap((value, index) =>
    permutations(values.filter((_, at) => at !== index)).map(tail => [value, ...tail])
  );
}

it("整组发布在重复和所有到达顺序下收敛，字段保留原事件时钟", async () => {
  const f = await setup(),
    expected = f.plan(f.events);
  for (const order of permutations(f.events))
    expect(canonicalJson(f.plan([...order, ...order]))).toBe(canonicalJson(expected));
  const row = expected.rows.find(row => row.ref.table === "notes");
  if (!row) throw new Error("正文记录丢失");
  expect(row.fields.title?.stamp.clock).toBe(f.first.clock);
  expect(row.fields.body?.stamp.clock).toBe(f.last.clock);
  const individual = reconcileReplicaEvents(f.store.profile, f.checkpoint, f.events, validate);
  expect(
    individual.outcomes.some(
      outcome => outcome.event === f.first.id && outcome.status === "conflict"
    )
  ).toBe(true);
});

it("中断后仅接续已核验的完整发布组，拆组或水位越界时拒绝复用", async () => {
  const f = await setup();
  const head = f.plan([f.first, f.last]);
  const complete = f.plan(f.events);
  const applied: string[] = [];
  const restore = (units: string[][], events = f.events) =>
    reconcileReplicaEvents(
      f.store.profile,
      f.checkpoint,
      events,
      {
        baseline: validate,
        changes: validate,
        replay: {
          resume: { rows: head.rows, units },
          record(group) {
            applied.push(...group.map(event => event.id));
          },
        },
      },
      [],
      {},
      new Set(),
      undefined,
      [f.group]
    );
  const unit = [f.first.id, f.last.id];
  const result = restore([unit]);
  expect(applied).toEqual([f.independent.id, f.dependent.id]);
  expect(result.rows).toEqual(complete.rows);
  expect(result.outcomes).toEqual(complete.outcomes);
  expect(() => restore([[f.first.id]])).toThrow("REPLICA_REPLAY_PREFIX_INVALID");
  expect(() => restore([unit, [f.independent.id]], [f.first, f.last])).toThrow(
    "REPLICA_REPLAY_PREFIX_INVALID"
  );
});

it("组内最终约束失败时整组回退，依赖者等待且独立事务不受影响", async () => {
  const f = await setup(true);
  const result = f.plan(f.events);
  const conflicts = result.outcomes.filter(outcome => outcome.status === "conflict");
  expect(conflicts.map(outcome => outcome.event).sort()).toEqual([f.first.id, f.last.id].sort());
  expect(new Set(conflicts.map(outcome => outcome.conflictId)).size).toBe(1);
  expect(result.outcomes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ event: f.independent.id, status: "applied" }),
      expect.objectContaining({ event: f.dependent.id, status: "waiting" }),
    ])
  );
  const row = result.rows.find(row => row.ref.table === "notes");
  if (!row) throw new Error("正文记录丢失");
  expect(text(row, "title")).toBe("original");
  expect(text(row, "body")).toBe("original");
});

it("相连的矛盾清单在所有到达顺序下整体隔离，独立事实继续且依赖者等待", async () => {
  const f = await setup();
  const claims = [
    f.group,
    { id: f.group.id, events: [f.first.id] },
    { id: "overlap", events: [f.last.id] },
    { id: "bridge", events: [f.last.id, "publisher#5"] },
  ];
  const expected = f.plan(f.events, claims);
  expect(expected.outcomes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        event: f.first.id,
        status: "conflict",
        reason: "publication-equivocation",
      }),
      expect.objectContaining({
        event: f.last.id,
        status: "conflict",
        reason: "publication-equivocation",
      }),
      expect.objectContaining({ event: f.dependent.id, status: "waiting" }),
      expect.objectContaining({ event: f.independent.id, status: "applied" }),
    ])
  );
  const row = expected.rows.find(row => row.ref.table === "notes");
  if (!row) throw new Error("正文记录丢失");
  expect(text(row, "title")).toBe("original");
  expect(text(row, "body")).toBe("original");
  for (const order of permutations(claims))
    expect(canonicalJson(f.plan([...f.events].reverse(), [...order, ...order]))).toBe(
      canonicalJson(expected)
    );
  expect(
    canonicalJson(
      f.plan(f.events, [f.group, { ...f.group, events: [...f.group.events].reverse() }])
    )
  ).toBe(canonicalJson(f.plan(f.events)));
  expect(() => f.plan(f.events, [{ id: "empty", events: [] }])).toThrow("身份无效");
});

it("冲突证据在反向到达、已应用回退、重开和第三端增量转发后保持一致", async () => {
  const f = await setup(),
    directory = mkdtempSync(join(tmpdir(), "tau-publication-dispute-"));
  directories.push(directory);
  const raw = f.store.frames(),
    first = raw[0],
    last = raw[1];
  if (!first || !last) throw new Error("发布事件缺失");
  const initial = [first, last].map(frame =>
    wrapReplicaPublicationFrame(frame, canonicalJson(f.group))
  );
  const dispute = wrapReplicaPublicationFrame(
    first,
    canonicalJson({ ...f.group, events: [f.first.id] })
  );
  let expected: string | undefined;
  for (const [index, order] of [
    [...initial, ...raw.slice(2), dispute],
    [dispute, ...raw.slice(2).reverse(), ...initial.reverse()],
  ].entries()) {
    const path = join(directory, `${index}.db`);
    let target = await peer(f.checkpoint, path, `receiver-${index}`);
    owned.push(target);
    for (const [at, frame] of order.entries()) {
      expect(await target.receive(frame)).toBe("known");
      target.reconcile();
      if (index === 0 && at === 3)
        expect(target.driver.db.prepare("SELECT title,body,done FROM notes").get()).toEqual({
          title: "prepared",
          body: "prepared",
          done: 1n,
        });
    }
    target.close();
    target = await peer(undefined, path, `receiver-${index}`);
    owned.push(target);
    target.reconcile();
    expect(target.driver.db.prepare("SELECT title,body,done FROM notes").get()).toEqual({
      title: "original",
      body: "original",
      done: 0n,
    });
    expect(target.driver.db.prepare("SELECT title FROM folders").pluck().get()).toBe("independent");
    const facts = canonicalJson({ visible: visible(target), outcomes: target.outcomes() });
    if (expected === undefined) expected = facts;
    else expect(facts).toBe(expected);
    const plan = target.prepare();
    expect(await target.receive(dispute)).toBe("known");
    expect(target.commit(plan)).toBe("unchanged");
    const third = await peer(f.checkpoint, ":memory:", `third-${index}`);
    owned.push(third);
    let cursor: string | undefined;
    do {
      const page = await target.framesPage(cursor);
      cursor = page.cursor;
      for (const frame of page.frames) await third.receive(frame);
      if (!page.hasMore) break;
    } while (true);
    third.reconcile();
    expect(canonicalJson({ visible: visible(third), outcomes: third.outcomes() })).toBe(expected);
    expect(target.driver.db.pragma("foreign_key_check")).toEqual([]);
    expect(target.driver.db.pragma("integrity_check", { simple: true })).toBe("ok");
  }
});

it("冲突证据事务失败时保留旧事实，重试后使旧计划失效并从新收件位置转发", async () => {
  const f = await setup(),
    target = await peer(f.checkpoint);
  owned.push(target);
  const first = f.store.frames()[0];
  if (!first) throw new Error("发布事件缺失");
  await target.receive(wrapReplicaPublicationFrame(first, canonicalJson(f.group)));
  target.reconcile();
  const previous = await target.framesPage();
  const dispute = wrapReplicaPublicationFrame(
    first,
    canonicalJson({ id: "other", events: [f.first.id] })
  );
  target.driver.db.exec(
    "CREATE TRIGGER reject_dispute BEFORE INSERT ON replica_publication_disputes BEGIN SELECT RAISE(ABORT,'dispute-failure'); END;"
  );
  const plan = target.prepare();
  await expect(target.receive(dispute)).rejects.toThrow("dispute-failure");
  expect(target.publications()).toEqual([f.group]);
  expect(
    target.driver.db
      .prepare("SELECT payload FROM replica_inbox WHERE payload=?")
      .get(Buffer.from(dispute))
  ).toBeUndefined();
  // SQLite 的 total_changes 包含回滚写入，旧 CAS 可保守失效，重规划仍无业务变化。
  expect(target.commit(plan)).toBe("stale");
  expect(target.commit(target.prepare())).toBe("unchanged");
  target.driver.db.exec("DROP TRIGGER reject_dispute");
  const pending = target.prepare();
  await target.receive(dispute);
  expect(target.commit(pending)).toBe("stale");
  target.reconcile();
  const page = await target.framesPage(previous.cursor);
  expect(page.frames.some(frame => Buffer.from(frame).equals(Buffer.from(dispute)))).toBe(true);
  expect(target.outcomes()).toContainEqual(
    expect.objectContaining({
      event: f.first.id,
      status: "conflict",
      reason: "publication-equivocation",
    })
  );
});

it("连续完整新组只规划新增事务，并与每次重开后的完整重算保持一致", async () => {
  const f = await setup(),
    source = f.store,
    directory = mkdtempSync(join(tmpdir(), "tau-publication-append-"));
  directories.push(directory);
  source.registerPublication(f.group);
  const target = await peer(f.checkpoint),
    path = join(directory, "oracle.db");
  owned.push(target);
  let oracle = await peer(f.checkpoint, path, "oracle"),
    cursor: string | undefined;
  owned.push(oracle);
  for (let round = 0; round < 40; round++) {
    if (round) {
      source.write(db => db.prepare("UPDATE notes SET title=?").run(`v${round}`));
      source.write(db => db.prepare("UPDATE notes SET body=?").run(`v${round}`));
      const ids = source.driver.db
        .prepare("SELECT id FROM replica_events ORDER BY sequence DESC LIMIT 2")
        .all() as { id: string }[];
      source.registerPublication({ id: `round-${round}`, events: ids.map(row => row.id) });
    }
    const page = await source.framesPage(cursor);
    cursor = page.cursor;
    for (const frame of page.frames) {
      await target.receive(frame);
      await oracle.receive(frame);
    }
    oracle.close();
    oracle = await peer(undefined, path, "oracle");
    owned.push(oracle);
    target.reconcile();
    oracle.reconcile();
    if (round) {
      expect(target.replayDiagnostics.mode).toBe("append");
      expect(target.replayDiagnostics.events).toBe(2);
      expect(oracle.replayDiagnostics.mode).toBe("full");
    }
    expect(canonicalJson(target.logicalRows())).toBe(canonicalJson(oracle.logicalRows()));
    expect(target.outcomes()).toEqual(oracle.outcomes());
  }
  expect(target.driver.db.pragma("foreign_key_check")).toEqual([]);
  expect(target.driver.db.pragma("integrity_check", { simple: true })).toBe("ok");
});

it.each([false, true])(
  "迟到清单即使没有新事件也完整重算，不能把已经应用的半组当成已封存前缀（整数布局=%s）",
  async integer => {
    const f = await setup();
    let target = await peer(f.checkpoint);
    if (integer) {
      const { driver, configuration } = target;
      target.close({ keepDatabase: true });

      target = await ReplicaStore.open(driver, configuration, policies);
    }
    owned.push(target);
    const raw = f.store.frames(),
      first = raw[0],
      last = raw[1];
    if (!first || !last) throw new Error("发布事件缺失");
    await target.receive(first);
    target.reconcile();
    expect(target.driver.db.prepare("SELECT title FROM notes").pluck().get()).toBe("prepared");
    await target.receive(wrapReplicaPublicationFrame(first, canonicalJson(f.group)));
    target.reconcile();
    expect(target.replayDiagnostics.mode).toBe("full");
    expect(target.driver.db.prepare("SELECT title FROM notes").pluck().get()).toBe("original");
    expect(target.outcomes()).toContainEqual(
      expect.objectContaining({ event: f.first.id, status: "waiting" })
    );
    await target.receive(wrapReplicaPublicationFrame(last, canonicalJson(f.group)));
    target.reconcile();
    expect(target.driver.db.prepare("SELECT title,body FROM notes").get()).toEqual({
      title: "prepared",
      body: "prepared",
    });
  }
);

it("实际 SQLite 在缺成员和重开后保持整组等待，收齐后一笔提交呈现最终值", async () => {
  const f = await setup(),
    directory = mkdtempSync(join(tmpdir(), "tau-publication-")),
    path = join(directory, "replica.db");
  directories.push(directory);
  let target = await peer(f.checkpoint, path, "receiver");
  owned.push(target);
  target.registerPublication(f.group);
  for (const at of [0, 2, 3]) {
    const frame = f.store.frames()[at];
    if (!frame) throw new Error("测试载荷丢失");
    await target.receive(frame);
    target.reconcile();
  }
  expect(target.driver.db.prepare("SELECT title,body FROM notes").get()).toEqual({
    title: "original",
    body: "original",
  });
  expect(target.driver.db.prepare("SELECT title FROM folders").pluck().get()).toBe("independent");
  expect(target.outcomes()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ event: f.first.id, status: "waiting" }),
      expect.objectContaining({ event: f.dependent.id, status: "waiting" }),
    ])
  );
  target.close();
  target = await peer(undefined, path, "receiver");
  owned.push(target);
  expect(target.publications()).toEqual([f.group]);
  const receipts: unknown[] = [];
  target.onCommitted(change => {
    if (change.origin === "remote")
      receipts.push(target.driver.db.prepare("SELECT title,body,done FROM notes").get());
  });
  const last = f.store.frames()[1];
  if (!last) throw new Error("测试载荷丢失");
  await target.receive(last);
  target.reconcile();
  expect(receipts).toEqual([{ title: "prepared", body: "prepared", done: 1n }]);
  expect(target.outcomes().every(outcome => outcome.status === "applied")).toBe(true);
  expect(target.driver.db.pragma("integrity_check", { simple: true })).toBe("ok");
});

it("登记失败整体回滚，封存组只能原样重试，迟到成员不能改变归属", async () => {
  const f = await setup(),
    target = await peer(f.checkpoint);
  owned.push(target);
  target.driver.db.exec(
    "CREATE TRIGGER reject_publication BEFORE INSERT ON replica_publication_members WHEN NEW.event_id='publisher#2' BEGIN SELECT RAISE(ABORT,'publication-failure'); END;"
  );
  expect(() => target.registerPublication(f.group)).toThrow("publication-failure");
  expect(target.publications()).toEqual([]);
  expect(
    target.driver.db.prepare("SELECT event_id FROM replica_publication_members").all()
  ).toEqual([]);
  target.driver.db.exec("DROP TRIGGER reject_publication");
  target.registerPublication(f.group);
  target.registerPublication({ ...f.group, events: [...f.group.events].reverse() });
  expect(() => target.registerPublication({ ...f.group, events: [f.first.id] })).toThrow("已封存");
  expect(() => target.registerPublication({ id: "another", events: [f.last.id] })).toThrow(
    "其他发布组"
  );
  expect(target.publications()).toEqual([f.group]);
});

it("每个发布片段耐久携带清单，不依赖网络下载批次结束才执行屏障", async () => {
  const f = await setup(),
    target = await peer(f.checkpoint);
  owned.push(target);
  f.store.registerPublication(f.group);
  const frames = f.store.frames(),
    first = frames[0],
    last = frames[1];
  if (!first || !last) throw new Error("发布片段缺失");
  expect(() =>
    decodeReplicaEvent(first, f.store.profile, {
      maxBytes: 16 * 1024 * 1024,
      maxMutations: 100000,
      maxDependencies: 100000,
    })
  ).toThrow(UnsupportedReplicaProtocol);
  expect(await target.receive(first)).toBe("known");
  target.reconcile();
  expect(target.publications()).toEqual([f.group]);
  expect(target.driver.db.prepare("SELECT title,body FROM notes").get()).toEqual({
    title: "original",
    body: "original",
  });
  expect(await target.receive(first)).toBe("known");
  expect(await target.receive(last)).toBe("known");
  target.reconcile();
  expect(target.driver.db.prepare("SELECT title,body FROM notes").get()).toEqual({
    title: "prepared",
    body: "prepared",
  });
  expect(
    target.driver.db
      .prepare("SELECT equivocated FROM replica_events WHERE id=?")
      .pluck()
      .get(f.first.id)
  ).toBe(0n);
  const replay = target.frames();
  expect(
    replay.every(frame =>
      Boolean(
        readReplicaPublicationFrame(frame, target.profile, {
          maxBytes: 16 * 1024 * 1024,
          maxDependencies: 100000,
          maxMutations: 100000,
        })
      )
    )
  ).toBe(true);
});

it("事件游标已前进后封存的早期事件仍会从新发布位置补传", async () => {
  const f = await setup(),
    before = await f.store.framesPage();
  expect((await f.store.framesPage(before.cursor)).frames).toEqual([]);
  f.store.registerPublication(f.group);
  const page = await f.store.framesPage(before.cursor);
  expect(
    page.frames
      .map(
        frame =>
          readReplicaPublicationFrame(frame, f.store.profile, {
            maxBytes: 16 * 1024 * 1024,
            maxMutations: 100000,
            maxDependencies: 100000,
          })?.event.id
      )
      .sort()
  ).toEqual([...f.group.events].sort());
  expect((await f.store.framesPage(page.cursor)).frames).toEqual([]);
});

it("登记清单或收到新成员后拒绝旧规划，不把过时的半份计划提交", async () => {
  const f = await setup(),
    target = await peer(f.checkpoint);
  owned.push(target);
  const first = f.store.frames()[0],
    last = f.store.frames()[1];
  if (!first || !last) throw new Error("测试片段缺失");
  await target.receive(first);
  const ungrouped = target.prepare();
  target.registerPublication(f.group);
  expect(target.commit(ungrouped)).toBe("stale");
  target.reconcile();
  expect(target.driver.db.prepare("SELECT title FROM notes").pluck().get()).toBe("original");
  const missing = target.prepare();
  await target.receive(last);
  expect(target.commit(missing)).toBe("stale");
  target.reconcile();
  expect(target.driver.db.prepare("SELECT title,body FROM notes").get()).toEqual({
    title: "prepared",
    body: "prepared",
  });
});

it("相同发布片段重复到达不使已经核验的提交计划失效", async () => {
  const f = await setup(),
    target = await peer(f.checkpoint);
  owned.push(target);
  f.store.registerPublication(f.group);
  for (const frame of f.store.frames()) await target.receive(frame);
  target.reconcile();
  const plan = target.prepare(),
    first = f.store.frames()[0];
  if (!first) throw new Error("重复片段缺失");
  expect(await target.receive(first)).toBe("known");
  expect(target.commit(plan)).toBe("unchanged");
});

it("非法片段保留原字节且不安装事件，组登记失败也不留下半份清单", async () => {
  const f = await setup(),
    target = await peer(f.checkpoint);
  owned.push(target);
  const raw = f.store.frames()[0];
  if (!raw) throw new Error("原事件缺失");
  const foreign = wrapReplicaPublicationFrame(
    raw,
    canonicalJson({ id: "wrong-source", events: ["other#1"] })
  );
  expect(await target.receive(foreign)).toBe("invalid");
  expect(target.publications()).toEqual([]);
  expect(
    target.driver.db
      .prepare("SELECT payload FROM replica_inbox WHERE status='invalid'")
      .pluck()
      .get()
  ).toEqual(Buffer.from(foreign));
  f.store.registerPublication(f.group);
  target.driver.db.exec(
    "CREATE TRIGGER reject_wire_publication BEFORE INSERT ON replica_publication_members WHEN NEW.event_id='publisher#2' BEGIN SELECT RAISE(ABORT,'wire-publication-failure'); END;"
  );
  const frame = f.store.frames()[0];
  if (!frame) throw new Error("片段缺失");
  await expect(target.receive(frame)).rejects.toThrow("wire-publication-failure");
  expect(target.publications()).toEqual([]);
  expect(target.driver.db.prepare("SELECT id FROM replica_events").all()).toEqual([]);
  target.driver.db.exec("DROP TRIGGER reject_wire_publication");
  expect(await target.receive(frame)).toBe("known");
  target.reconcile();
  expect(target.outcomes()).toEqual([
    expect.objectContaining({ event: f.first.id, status: "waiting" }),
  ]);
});

it.runIf(process.env.TAU_PUBLICATION_STRESS === "1")(
  "发布组乱序、重复、缺片、冲突隔离、事务故障和多次重开压力只呈现完整文档",
  async () => {
    const directory = resolve(
      "../../output/replica-business/publication-pressure",
      crypto.randomUUID()
    );
    mkdirSync(directory, { recursive: true });
    const source = await peer(undefined, join(directory, "source.db"), "stress-source");
    owned.push(source);
    const checkpoint = source.checkpoint();
    const groups: { id: string; events: string[] }[] = [],
      delayed = new Set<string>();
    const lastId = () =>
      String(
        source.driver.db
          .prepare("SELECT id FROM replica_events ORDER BY sequence DESC LIMIT 1")
          .pluck()
          .get()
      );
    for (let document = 1; document <= 96; document++) {
      if (document % 16 === 0) await setImmediate();
      source.write(db =>
        db
          .prepare("INSERT INTO notes(id,title,body) VALUES(?,?,?)")
          .run(document, `pending-${document}`, "original")
      );
      const first = lastId();
      source.write(db =>
        db.prepare("UPDATE notes SET title=? WHERE id=?").run(`ready-${document}`, document)
      );
      const second = lastId();
      source.write(db =>
        db.prepare("UPDATE notes SET body=? WHERE id=?").run(`done-${document}`, document)
      );
      const third = lastId();
      groups.push({ id: `document-${document}`, events: [first, second, third] });
      if (document % 4 === 0) delayed.add(third);
      source.write(db =>
        db.prepare("INSERT INTO folders(title) VALUES(?)").run(`independent-${document}`)
      );
    }
    for (const group of groups) source.registerPublication(group);
    let target = await peer(checkpoint, join(directory, "target.db"), "stress-receiver");
    owned.push(target);
    const limits = { maxBytes: 16 * 1024 * 1024, maxMutations: 100000, maxDependencies: 100000 };
    const frames = source.frames();
    let seed = 73;
    for (let at = frames.length - 1; at > 0; at--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const swap = seed % (at + 1),
        value = frames[at],
        other = frames[swap];
      if (!value || !other) throw new Error("压力片段缺失");
      frames[at] = other;
      frames[swap] = value;
    }
    const later: Uint8Array[] = [];
    let receipts = 0,
      duplicates = 0,
      restarts = 0,
      rollbacks = 0;
    const check = () => {
      const incomplete = target.driver.db
        .prepare(
          "SELECT id FROM notes WHERE body NOT GLOB 'done-[0-9]*' OR title<>'ready-'||substr(body,6)"
        )
        .all();
      expect(incomplete).toEqual([]);
    };
    const observe = () =>
      target.onCommitted(change => {
        if (change.origin === "remote") {
          receipts++;
          check();
        }
      });
    let stop = observe();
    for (let at = 0; at < frames.length; at++) {
      // 同步 SQLite 压力也要让测试工作线程处理 RPC 回执。
      if (at % 16 === 0) await setImmediate();
      const frame = frames[at];
      if (!frame) throw new Error("压力片段缺失");
      const wrapped = readReplicaPublicationFrame(frame, source.profile, limits);
      if (wrapped && delayed.has(wrapped.event.id)) {
        later.push(frame);
        continue;
      }
      expect(await target.receive(frame)).toBe("known");
      if (at % 7 === 0) {
        expect(await target.receive(frame)).toBe("known");
        duplicates++;
      }
      const plan = target.prepare();
      if (at % 41 === 0) {
        const apply = target.driver.applyVerified.bind(target.driver);
        const failure = vi
          .spyOn(target.driver, "applyVerified")
          .mockImplementationOnce((...args) => {
            apply(...args);
            throw new Error("after-native-apply-fault");
          });
        try {
          expect(() => target.commit(plan)).toThrow("after-native-apply-fault");
          rollbacks++;
        } finally {
          failure.mockRestore();
        }
        check();
        target.reconcile();
      } else target.commit(plan);
      check();
      if (at > 0 && at % 53 === 0) {
        stop();
        target.close();
        target = await peer(undefined, join(directory, "target.db"), "stress-receiver");
        owned.push(target);
        stop = observe();
        restarts++;
        check();
      }
    }
    expect(target.driver.db.prepare("SELECT COUNT(*) FROM folders").pluck().get()).toBe(96n);
    expect(target.driver.db.prepare("SELECT COUNT(*) FROM notes").pluck().get()).toBe(72n);
    for (const frame of later.reverse()) {
      expect(await target.receive(frame)).toBe("known");
      target.reconcile();
      check();
    }
    expect(target.driver.db.prepare("SELECT COUNT(*) FROM notes").pluck().get()).toBe(96n);
    expect(target.outcomes().every(outcome => outcome.status === "applied")).toBe(true);
    expect(visible(target)).toEqual(visible(source));
    const disputed = groups.filter((_, index) => index % 6 === 0);
    for (const [index, group] of disputed.entries()) {
      await setImmediate();
      const event = source.driver.db
        .prepare("SELECT payload FROM replica_events WHERE id=?")
        .pluck()
        .get(group.events[0]) as Buffer;
      const fragment = wrapReplicaPublicationFrame(
        event,
        canonicalJson({ id: group.id, events: [group.events[0]] })
      );
      expect(await target.receive(fragment)).toBe("known");
      expect(await target.receive(fragment)).toBe("known");
      duplicates++;
      if (index % 4 === 0) {
        const plan = target.prepare(),
          apply = target.driver.applyVerified.bind(target.driver);
        const failure = vi
          .spyOn(target.driver, "applyVerified")
          .mockImplementationOnce((...args) => {
            apply(...args);
            throw new Error("after-quarantine-apply-fault");
          });
        try {
          expect(() => target.commit(plan)).toThrow("after-quarantine-apply-fault");
          rollbacks++;
        } finally {
          failure.mockRestore();
        }
      }
      target.reconcile();
      check();
      expect(await source.receive(fragment)).toBe("known");
      source.reconcile();
      if (index % 4 === 0) {
        stop();
        target.close();
        target = await peer(undefined, join(directory, "target.db"), "stress-receiver");
        owned.push(target);
        stop = observe();
        restarts++;
        target.reconcile();
      }
    }
    expect(target.driver.db.prepare("SELECT COUNT(*) FROM notes").pluck().get()).toBe(
      BigInt(groups.length - disputed.length)
    );
    expect(target.driver.db.prepare("SELECT COUNT(*) FROM folders").pluck().get()).toBe(96n);
    expect(visible(target)).toEqual(visible(source));
    expect(target.outcomes()).toEqual(source.outcomes());
    const relay = await peer(checkpoint, join(directory, "third.db"), "stress-third");
    owned.push(relay);
    for (const frame of target.frames().reverse()) await relay.receive(frame);
    relay.reconcile();
    expect(visible(relay)).toEqual(visible(target));
    expect(relay.outcomes()).toEqual(target.outcomes());
    expect(target.driver.db.pragma("foreign_key_check")).toEqual([]);
    expect(target.driver.db.pragma("integrity_check", { simple: true })).toBe("ok");
    stop();
    writeFileSync(
      join(directory, "summary.json"),
      JSON.stringify(
        {
          documents: 96,
          events: frames.length,
          groups: groups.length,
          quarantinedDocuments: disputed.length,
          remainingDocuments: groups.length - disputed.length,
          heldFragments: later.length,
          duplicateReceipts: duplicates,
          restarts,
          postApplyRollbacks: rollbacks,
          committedObservations: receipts,
          scope:
            "real SQLite capture, publication wire, pure merge and commit; no Tau content runtime, real network, OS kill or phone",
          fullObjectiveComplete: false,
        },
        null,
        2
      )
    );
    writeFileSync(
      "../../output/replica-business/publication-pressure-latest.json",
      JSON.stringify({ directory, fullObjectiveComplete: false }, null, 2)
    );
  },
  120000
);
