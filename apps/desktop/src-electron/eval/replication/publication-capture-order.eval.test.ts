// @vitest-environment node
import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readReplicaPublicationFrame,
  referenceKey,
  sqlValue,
  type ReplicaCheckpoint,
} from "@tau/db-schema/replication";
import { referencedPublicationScopes } from "@tau/database-replication/publication-queue";
import { compactLocalReplica, readPacket } from "@tau/database-replication/local-compaction";
import { ReplicaIdentities } from "@tau/database-replication/reference-storage";
import type { ReplicaStore } from "@tau/database-replication/store";
import { createReplicaChangesetFile } from "../../main/modules/database-replication/changeset-file";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { peer, policies, schema } from "./fixture";

const stores: ReplicaStore[] = [],
  directories: string[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) if (store.driver.db.open) store.close();
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

const touch = "UPDATE notes SET body='one' WHERE id=8";
const finish = "UPDATE notes SET body='done' WHERE id=8";
const seedK = "INSERT INTO folders VALUES(1,'K')";
const removeK = "DELETE FROM folders WHERE title='K'";
const createK = "INSERT INTO folders(title) VALUES('K')";

async function pair(seed = "", compact = false) {
  const root = mkdtempSync(join(tmpdir(), "tau-publication-capture-"));
  directories.push(root);
  const blocked = new Set<string>();
  async function connect(actor: string, checkpoint?: ReplicaCheckpoint, resume = false) {
    const store = await peer(checkpoint, join(root, actor + ".db"), actor, {
      initialize(db) {
        db.exec(`CREATE TABLE IF NOT EXISTS tasks(id INTEGER PRIMARY KEY AUTOINCREMENT,parent_id INTEGER,title TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS addresses(id INTEGER PRIMARY KEY AUTOINCREMENT,code TEXT NOT NULL);`);
        if (!checkpoint && !resume)
          db.exec(
            "INSERT INTO notes(id,title,body) VALUES(8,'S','initial'),(9,'A','initial'),(10,'B','initial');" +
              seed
          );
      },
      policies: {
        ...policies,
        tasks: {
          references: [{ columns: ["parent_id"], targetTable: "tasks", targetColumns: ["id"] }],
          hierarchy: { parent: "parent_id" },
        },
        addresses: { unique: [["code"]] },
      },
      storeOptions: {
        metadataStorage: compact ? 2 : undefined,
        publicationPolicy: () => ({
          scopes: (event, current) => referencedPublicationScopes(event, current, "notes"),
          ready: scope => !blocked.has(scope),
        }),
      },
    });
    stores.push(store);
    store.reconcile();
    return store;
  }
  const source = await connect("writer");
  const target = await connect("reader", source.checkpoint());
  function hold(note: number) {
    const binding = new ReplicaIdentities(source.driver.db).binding("notes", [
      sqlValue(BigInt(note)),
    ]);
    if (!binding) throw new Error("测试正文身份缺失");
    const key = referenceKey(binding.ref);
    blocked.add(key);
    return () => blocked.delete(key);
  }
  return {
    source,
    target,
    hold,
    release: hold(8),
    reopen(store: ReplicaStore) {
      const { actor } = store.configuration;
      store.close();
      return connect(actor, undefined, true);
    },
  };
}

function write(store: ReplicaStore, sql: string) {
  store.write(db => db.exec(sql));
}

// 两个旧库样本都没有业务引用。旧版仅保存正文作用域和普通事件依赖，没有分片与约束来源标记。
function restoreLegacyPending(store: ReplicaStore) {
  store.driver.db.exec(`DELETE FROM replica_publication_links
    WHERE kind='dependency' AND link_key NOT IN (SELECT id FROM replica_events);
    UPDATE replica_publication_pending SET detail=NULL;
    DELETE FROM replica_reference_index`);
}

function select(store: ReplicaStore, sql: string) {
  return store.driver.db.prepare(sql).pluck().all();
}

function frame(store: ReplicaStore, id: string) {
  const bytes = store
    .frames()
    .find(
      bytes => readReplicaPublicationFrame(bytes, store.profile, store.limits)?.event.id === id
    );
  if (!bytes) throw new Error("缺少已封存事件 " + id);
  return bytes;
}

async function deliver(store: ReplicaStore, frames: readonly Uint8Array[]) {
  for (const bytes of frames) expect(await store.receive(bytes)).toBe("known");
  store.reconcile();
}

function folderBirths(store: ReplicaStore) {
  return store
    .logicalRows()
    .filter(row => row.ref.table === "folders" && !row.deleted)
    .map(row => row.ref.birth)
    .sort();
}

function statuses(store: ReplicaStore) {
  return Object.fromEntries(store.outcomes().map(({ event, status }) => [event, status]));
}

async function settle(source: ReplicaStore, target: ReplicaStore) {
  expect(source.flushPublications().pending).toBe(false);
  source.reconcile();
  await deliver(target, source.frames().reverse());
  const expected = { "writer#1": "applied", "writer#2": "applied", "writer#3": "applied" };
  expect(statuses(source)).toEqual(expected);
  expect(statuses(target)).toEqual(expected);
}

it.each([
  {
    name: "删除后复用唯一键",
    seed: seedK,
    first: removeK,
    second: createK,
    query: "SELECT title FROM folders ORDER BY title",
    expected: ["K", "X"],
  },
  {
    name: "改名后复用声明的唯一键",
    seed: "INSERT INTO addresses VALUES(1,'K')",
    first: "UPDATE addresses SET code='L' WHERE id=1",
    second: "INSERT INTO addresses(code) VALUES('K')",
    query: "SELECT code FROM addresses ORDER BY code",
    expected: ["K", "L"],
  },
  {
    name: "清空外键后删除父项",
    seed: "INSERT INTO folders VALUES(1,'P'); UPDATE notes SET folder_id=1 WHERE id=9",
    first: "UPDATE notes SET folder_id=NULL WHERE id=9",
    second: "DELETE FROM folders WHERE id=1",
    query: "SELECT title FROM folders ORDER BY title",
    expected: ["X"],
  },
  {
    name: "断开旧祖先路径后跨层移动",
    seed: "INSERT INTO tasks VALUES(1,NULL,'A'),(2,1,'B'),(3,2,'C')",
    first: "UPDATE tasks SET parent_id=NULL WHERE id=2",
    second: "UPDATE tasks SET parent_id=3 WHERE id=1",
    query:
      "SELECT t.title||':'||coalesce(p.title,'-') FROM tasks t LEFT JOIN tasks p ON p.id=t.parent_id ORDER BY t.title",
    expected: ["A:C", "B:-", "C:B"],
  },
])(
  "$name，待封正文再次编辑后本机与逆序收件均保留后继",
  async ({ seed, first, second, query, expected }) => {
    const { source, target, release, reopen } = await pair(seed);
    write(source, first + ";" + touch);
    const writer = await reopen(source);
    write(writer, second);
    expect.soft(writer.frames()).toHaveLength(0);
    // 首笔和第三笔同属 S，按组尾重放曾把已提交的第二笔判成冲突并回滚。
    write(writer, finish);
    write(writer, "INSERT INTO folders(title) VALUES('X')");
    const early = await writer.framesPage();
    await deliver(target, early.frames);
    expect.soft(statuses(target)).toEqual({ "writer#4": "applied" });
    expect(target.peerPosition().applied.writer ?? "0").toBe("0");
    release();
    expect(writer.flushPublications().pending).toBe(false);
    writer.reconcile();
    const successor = frame(writer, "writer#2");
    const decoded = readReplicaPublicationFrame(successor, writer.profile, writer.limits);
    expect.soft(decoded?.event.dependencies).toContain("writer#1");
    expect(decoded?.group.events).toEqual(["writer#2"]);
    expect(writer.publications().find(group => group.events.includes("writer#1"))?.events).toEqual([
      "writer#1",
      "writer#3",
    ]);
    await deliver(target, [successor]);
    expect.soft(statuses(target)["writer#2"]).toBe("waiting");
    await deliver(target, [frame(writer, "writer#3")]);
    expect(select(target, "SELECT body FROM notes WHERE title='S'")).toEqual(["initial"]);
    await deliver(target, [frame(writer, "writer#1")]);

    function check(store: ReplicaStore) {
      expect.soft(statuses(store)).toEqual({
        "writer#1": "applied",
        "writer#2": "applied",
        "writer#3": "applied",
        "writer#4": "applied",
      });
      expect.soft(select(store, query)).toEqual(expected);
      expect(select(store, "SELECT body FROM notes WHERE title='S'")).toEqual(["done"]);
      if (first === removeK) expect.soft(folderBirths(store)).toEqual(["writer#2", "writer#4"]);
    }
    for (const store of [writer, target]) {
      check(store);
      check(await reopen(store));
    }
  }
);

it.each(["新版捕获", "旧版待封", "真实竞争后重试"])(
  "%s的交错发布组封存后，重开复用第二笔释放的 X 仍保留新身份",
  async origin => {
    const legacy = origin === "旧版待封";
    const { source, target, release, reopen } = await pair(
      seedK + ";INSERT INTO folders VALUES(2,'X')",
      legacy
    );
    const retry = origin === "真实竞争后重试";
    if (retry) write(target, "INSERT INTO folders(title) VALUES('Y')");
    write(
      source,
      removeK + ";" + (legacy ? "UPDATE notes SET body=printf('%.*c',8192,'a') WHERE id=8" : touch)
    );
    if (legacy) {
      restoreLegacyPending(source);
      const db = source.driver.db;
      db.exec(`CREATE TEMP TABLE schema_meta(key TEXT PRIMARY KEY,value TEXT,updated_at INTEGER);
        CREATE TEMP TABLE content_document_intents(id INTEGER)`);
      const packet = () => {
        const bytes = db
          .prepare("SELECT payload FROM replica_events WHERE id='writer#1'")
          .pluck()
          .get();
        if (!Buffer.isBuffer(bytes)) throw new Error("缺少待封原件");
        return bytes;
      };
      const original = packet();
      compactLocalReplica(db);
      const stored = packet();
      expect(stored.length).toBeLessThan(original.length);
      expect(Buffer.from(readPacket(db, stored))).toEqual(original);
    }
    const pending = legacy ? await reopen(source) : source;
    write(pending, "DELETE FROM folders WHERE title='X';" + createK);
    expect(pending.frames()).toHaveLength(0);
    write(pending, finish);
    release();
    expect(pending.flushPublications().pending).toBe(false);
    expect(
      pending
        .publications()
        .map(group => group.events)
        .sort()
    ).toEqual([["writer#1", "writer#3"], ["writer#2"]]);
    const writer = await reopen(pending);
    const query = "SELECT title FROM folders ORDER BY title";
    if (retry) {
      // Y 的真实竞争撤销整笔修改，X 仍须等待最初的释放者。
      write(writer, "INSERT INTO folders(title) VALUES('X'),('Y')");
      expect(writer.flushPublications().pending).toBe(false);
      await deliver(writer, target.frames());
      expect(statuses(writer)["writer#4"]).toBe("conflict");
      expect(select(writer, query)).toEqual(["K", "Y"]);
    }
    // 第二笔在冷重放时要等第一组，后续复用曾越过它并因旧 X 未释放而被误删。
    write(writer, "INSERT INTO folders(title) VALUES('X')");
    expect(writer.flushPublications().pending).toBe(false);
    const titles = retry ? ["K", "X", "Y"] : ["K", "X"];
    expect.soft(select(writer, query)).toEqual(titles);
    for (const bytes of writer.frames().reverse())
      expect(await target.receive(bytes)).toBe("known");
    writer.reconcile();
    for (const store of [await reopen(writer), await reopen(target)]) {
      if (retry) expect(statuses(store)["writer#4"]).toBe("conflict");
      expect.soft(statuses(store)[retry ? "writer#5" : "writer#4"]).toBe("applied");
      expect.soft(select(store, query)).toEqual(titles);
      expect
        .soft(folderBirths(store))
        .toEqual(retry ? ["reader#1", "writer#2", "writer#5"] : ["writer#2", "writer#4"]);
    }
  }
);

it("K/X 互相释放时三个事件必须作为一个完整发布组安装", async () => {
  const { source, target, release } = await pair(seedK + ";INSERT INTO folders VALUES(2,'X')");
  write(source, removeK + ";" + touch);
  write(source, "DELETE FROM folders WHERE title='X';" + createK);
  write(source, "INSERT INTO folders(title) VALUES('X');" + finish);
  expect(source.frames().length).toBe(0);
  release();
  expect(source.flushPublications().pending).toBe(false);
  expect(source.publications().map(group => group.events)).toEqual([
    ["writer#1", "writer#2", "writer#3"],
  ]);
  await deliver(target, [frame(source, "writer#3"), frame(source, "writer#1")]);
  expect(select(target, "SELECT body FROM notes WHERE title='S'")).toEqual(["initial"]);
  expect(target.outcomes().filter(o => o.status === "applied")).toEqual([]);
  await settle(source, target);
  expect(folderBirths(target)).toEqual(["writer#2", "writer#3"]);
});

it("父项就绪后允许先发父项和 B，未就绪的 A 只阻塞自身", async () => {
  const { source, target, hold, release } = await pair();
  const releaseA = hold(9);
  write(source, "INSERT INTO folders(id,title) VALUES(1,'P');" + touch);
  write(source, "UPDATE notes SET folder_id=1 WHERE id=9");
  write(source, "UPDATE notes SET folder_id=1 WHERE id=10");
  expect(source.frames().length).toBe(0);
  release();
  source.flushPublications();
  await deliver(target, [frame(source, "writer#3")]);
  expect(statuses(target)).toEqual({ "writer#3": "waiting" });
  await deliver(target, [frame(source, "writer#1")]);
  const attached =
    "SELECT n.title FROM notes n JOIN folders f ON n.folder_id=f.id WHERE f.title='P' ORDER BY n.title";
  expect(select(target, attached)).toEqual(["B"]);
  expect(target.peerPosition().applied.writer).toBe("1");
  expect(
    source
      .publications()
      .map(g => g.events)
      .sort()
  ).toEqual([["writer#1"], ["writer#3"]]);
  releaseA();
  await settle(source, target);
  expect(select(target, attached)).toEqual(["A", "B"]);
});

it("封存父项失败时子项不能先发，独立事件继续并在重试后补齐", async () => {
  const { source, target, release } = await pair();
  write(source, "INSERT INTO folders(id,title) VALUES(1,'P');" + touch);
  write(source, "UPDATE notes SET folder_id=1 WHERE id=10");
  write(source, "INSERT INTO folders(title) VALUES('X')");
  source.driver.db.exec(
    "CREATE TEMP TRIGGER reject_parent BEFORE INSERT ON replica_publication_members WHEN NEW.event_id='writer#1' BEGIN SELECT RAISE(ABORT,'parent-seal-failed'); END"
  );
  release();
  const attempt = source.flushPublications();
  expect(attempt.failed.map(f => f.event)).toContain("writer#1");
  await deliver(target, source.frames());
  expect(statuses(target)).toEqual({ "writer#3": "applied" });
  expect(select(target, "SELECT title FROM folders")).toEqual(["X"]);
  source.driver.db.exec("DROP TRIGGER reject_parent");
  await settle(source, target);
  expect(
    select(
      target,
      "SELECT n.title FROM notes n JOIN folders f ON n.folder_id=f.id WHERE f.title='P'"
    )
  ).toEqual(["B"]);
});

it.each(["A", "B"])("共享前置的文档 %s 遇到真实唯一键竞争时只回滚自己的事务", async contested => {
  const { source, target, release } = await pair();
  write(target, createK);
  write(source, "INSERT INTO folders(id,title) VALUES(1,'P');" + touch);
  for (const note of ["A", "B"])
    write(
      source,
      `UPDATE notes SET folder_id=1 WHERE title='${note}';` + (note === contested ? createK : "")
    );
  release();
  expect(source.flushPublications().pending).toBe(false);
  const rival = target.frames();
  await deliver(target, source.frames().reverse());
  await deliver(source, rival);
  for (const store of [source, target]) {
    expect(statuses(store)).toEqual({
      "reader#1": "applied",
      "writer#1": "applied",
      "writer#2": contested === "A" ? "conflict" : "applied",
      "writer#3": contested === "B" ? "conflict" : "applied",
    });
    expect(folderBirths(store)).toEqual(["reader#1", "writer#1"]);
    expect(
      select(
        store,
        "SELECT n.title FROM notes n JOIN folders f ON n.folder_id=f.id WHERE f.title='P'"
      )
    ).toEqual([contested === "A" ? "B" : "A"]);
  }
});

it.each(["新版捕获", "旧版待封"])(
  "%s的同一笔事务拆成多件时缺一件也不安装，重开补齐后整笔可见",
  async origin => {
    const { source, target, reopen } = await pair();
    const capture = new ReplicaDriver();
    const spool = createReplicaChangesetFile(tmpdir());
    try {
      capture.db.exec(schema);
      capture.startDelta(["opaque"]);
      capture.db
        .exec(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<1025)
      INSERT INTO opaque(id,wide) SELECT n,n FROM ids`);
      capture.writeDelta(bytes => spool.write(bytes));
      source.applyCapturedStream(
        spool.seal(),
        () => undefined,
        () => undefined
      );
    } finally {
      spool.close();
      capture.close();
    }
    if (origin === "旧版待封") restoreLegacyPending(source);
    const writer = await reopen(source);
    expect(writer.flushPublications().pending).toBe(false);
    const frames = writer.frames();
    expect(frames.length).toBeGreaterThan(1);
    await deliver(target, frames.slice(0, -1));
    expect(select(target, "SELECT id FROM opaque LIMIT 1")).toEqual([]);
    const reader = await reopen(target);
    await deliver(reader, frames.slice(-1));
    expect(select(reader, "SELECT wide FROM opaque ORDER BY wide")).toEqual(
      Array.from({ length: 1025 }, (_, index) => BigInt(index + 1))
    );
  }
);
