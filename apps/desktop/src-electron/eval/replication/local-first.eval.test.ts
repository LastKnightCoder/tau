// @vitest-environment node
import {
  host as contentHost,
  resetAfterEach,
} from "../../main/modules/collaboration/__tests__/manager-node-document.mocks";
import { afterEach, expect, it } from "vitest";
import { copyFileSync, cpSync, mkdirSync, writeFileSync } from "node:fs";
import { setImmediate as yieldTask } from "node:timers/promises";
import {
  configuration,
  open,
  projectImage,
  receiptConnection,
  expectSameFrames,
} from "./project-image-fixture";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import * as Y from "yjs";
import { NodeTree, readNodeDocument } from "@tau/collaboration";
import { CollaborationLocalStore } from "../../main/modules/collaboration/local-store";
import { CollaborationAssetService } from "../../main/modules/collaboration/asset-service";
import { createLocalContentRuntime } from "../../main/modules/content-runtime/composition";
import { unregisterContentSession } from "../../main/modules/collaboration/content-sessions";
import agentSchema from "@tau/db-schema/schema/content-agent.sql?raw";
import Database from "better-sqlite3";
import { join } from "node:path";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import {
  assertCurrentMainSchema,
  ensureMainSchema,
  initializeReplicaMainSchema,
} from "../../main/modules/main-schema";
import {
  rememberMainReplicaProfile,
  recoverMainReplicaProfilePath,
} from "@tau/database-replication/main/profile-material";
import { requireMainReplicationPolicies } from "@tau/db-schema/main-replication";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { ReplicaStore } from "@tau/database-replication/store";
import { bytesHash } from "@tau/database-replication/transport";
import { desktopMainReplicaStoreOptions } from "../../main/modules/database-replication/main-storage";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import {
  prepareLocalSchema,
  type DesktopSyncUpgrade,
} from "../../main/modules/database-replication/pending-upgrade";
import { upgradeWorkers } from "./activation-worker-fixture";
import FlashcardTable from "../../main/modules/tables/flashcard";
import { prepareFlashcardQuestion } from "./flashcard-fixture";
import { createOwnedTable, columns } from "./table-reference-fixture";

afterEach(resetAfterEach);

async function capturedLibrary(onTestFinished: Parameters<typeof upgradeWorkers>[0]) {
  const workers = await upgradeWorkers(onTestFinished);
  const file = join(workers.directory, "projections.db");
  writeFileSync(file, await projectImage(1));
  const connect = receiptConnection(file, workers, () => ({ onReconcileNeeded: () => undefined }));
  return async () => {
    const session = await connect();
    const { store } = session;
    const { policies } = auditMainReplicationCatalog(readReplicationCatalog(store.driver.db));
    const queue = workers.desktopLocalCapture(
      store,
      "generation",
      policies,
      session.activation.signal
    );
    return {
      store,
      queue,
      db: managedReplicaDatabase(store),
      async close() {
        session.activation.abort();
        await session.close(false);
      },
    };
  };
}

it.for(["连续确认", "重开恢复"])(
  "本机队列%s时可新建闪卡、评分和撤销，按重置起点重放",
  { timeout: 60000 },
  async (mode, { onTestFinished }) => {
    const connect = await capturedLibrary(onTestFinished);
    let session = await connect();
    const { db } = session;
    const replica = new Database(":memory:");
    initializeReplicaMainSchema(replica, "bench");
    const target = await open(replica, {}, session.store.checkpoint());
    try {
      await session.store.reconcileRemote();
      const deck = FlashcardTable.createDeck(db, { name: "复习" });
      const [card] = FlashcardTable.createFlashcards(db, {
        cards: [
          {
            deckId: deck.id,
            type: "qa",
            ...(await prepareFlashcardQuestion("题目")),
            data: { answer: "答案" },
          },
        ],
      });
      const review = () =>
        FlashcardTable.submitReview(db, {
          cardId: card.id,
          deckId: deck.id,
          rating: "hard",
        });
      const read = () => FlashcardTable.getFlashcard(session.db, card.id);
      const first = review();
      if (!first) throw new Error("缺少评分结果");
      expect(read()).toMatchObject({ reviewCount: 1, dueTime: first.dueTime });
      FlashcardTable.undoReview(db, first.undo);
      expect(read()).toMatchObject({ reviewCount: 0, dueTime: card.dueTime });
      review();
      FlashcardTable.resetCardProgress(db, card.id);
      const latest = review();
      if (!latest) throw new Error("缺少重置后的评分");
      const expected = { reviewCount: 1, dueTime: latest.dueTime, status: latest.status };
      expect(session.queue.pending()).toBe(true);
      expect(read()).toMatchObject(expected);
      // 即使本机缓存仍指向旧的到期日，事实齐备后也应按最后一次重置重新排期。
      db.prepare("UPDATE flashcards SET due_time=? WHERE id=?").run(card.dueTime, card.id);
      if (mode === "重开恢复") {
        await session.close();
        session = await connect();
      }
      const { store, queue } = session;
      await store.reconcileRemote();
      expect(queue.pending()).toBe(false);
      expect(read()).toMatchObject(expected);
      expect((await store.flushPublicationsRemote()).pending).toBe(false);
      for (const frame of store.frames()) await target.receive(frame);
      target.reconcile();
      const other = managedReplicaDatabase(target);
      const id = other.prepare("SELECT id FROM flashcards").pluck().get() as number;
      expect(FlashcardTable.getFlashcard(other, id)).toMatchObject(expected);
      expect(other.prepare("SELECT count(*) FROM flashcard_reviews").pluck().get()).toBe(2);
      target.assertOriginalReplay();
    } finally {
      target.close();
      await session.close();
    }
  }
);

it(
  "无效闪卡排期在入队前整笔回滚，后续正常评分仍能同步",
  { timeout: 60000 },
  async ({ onTestFinished }) => {
    const connect = await capturedLibrary(onTestFinished);
    const { store, db, queue, close } = await connect();
    try {
      await store.reconcileRemote();
      const deck = FlashcardTable.createDeck(db, { name: "排期校验" });
      const [card] = FlashcardTable.createFlashcards(db, {
        cards: [
          {
            deckId: deck.id,
            type: "qa",
            ...(await prepareFlashcardQuestion("评分")),
            data: { answer: "答案" },
          },
        ],
      });
      const review = () =>
        FlashcardTable.submitReview(db, { deckId: deck.id, cardId: card.id, rating: "normal" });
      await store.reconcileRemote();
      // 旧路径先提交并确认了未知版本的评分，直到排期重放才失败。
      expect(
        db.transaction(() => {
          review();
          db.prepare("UPDATE flashcard_reviews SET schedule_version=99 WHERE card_id=?").run(
            card.id
          );
        })
      ).toThrow(/算法版本/);
      expect(FlashcardTable.getFlashcard(db, card.id)?.reviewCount).toBe(0);
      expect(queue.pending()).toBe(false);
      review();
      await store.reconcileRemote();
      expect(() =>
        db.prepare("UPDATE flashcards SET schedule_seed='{}' WHERE id=?").run(card.id)
      ).toThrow(/排期起点/);
      expect(() =>
        db.prepare("UPDATE flashcard_reviews SET rating='unknown' WHERE card_id=?").run(card.id)
      ).toThrow(/评分无效/);
      // 大事务经临时文件分页，不能只校验内存里的变化集。
      expect(() =>
        db
          .prepare("UPDATE flashcard_reviews SET notes=?,schedule_context=NULL WHERE card_id=?")
          .run("x".repeat(3 * 1024 * 1024), card.id)
      ).toThrow(/调度上下文/);
      expect(queue.pending()).toBe(false);
      review();
      await store.reconcileRemote();
      expect(FlashcardTable.getFlashcard(db, card.id)?.reviewCount).toBe(2);
      expect(queue.pending()).toBe(false);
    } finally {
      await close();
    }
  }
);

it("本机队列中的表格新增正文持有，确认前后均保留项目和表格两份引用", async ({ onTestFinished }) => {
  const connect = await capturedLibrary(onTestFinished);
  const { store, db, close } = await connect();
  try {
    await store.reconcileRemote();
    const count = () => db.prepare("SELECT ref_count FROM contents WHERE id=1").pluck().get();
    expect(count()).toBe(1);
    db.transaction(() =>
      createOwnedTable(db, {
        columns,
        rows: [{ id: "row", detailContentId: 1 }],
      })
    )();
    expect(count()).toBe(2);
    db.prepare("UPDATE contents SET update_time=update_time+1 WHERE id=1").run();
    expect(count()).toBe(2);
    await store.reconcileRemote();
    expect(count()).toBe(2);
  } finally {
    await close();
  }
}, 60000);

it("本机优先提交在开库核验前落盘，写入失败整笔回滚，退出重开后只发布一次", async ({
  onTestFinished,
}) => {
  const workers = await upgradeWorkers(onTestFinished);
  const file = join(workers.directory, "local-first.db");
  writeFileSync(file, await projectImage(4));
  const connect = receiptConnection(file, workers, () => ({ onReconcileNeeded: () => undefined }));
  const attach = async () => {
    const session = await connect();
    const { store } = session;
    const { policies } = auditMainReplicationCatalog(readReplicationCatalog(store.driver.db));
    const queue = workers.desktopLocalCapture(
      store,
      "generation",
      policies,
      session.activation.signal
    );
    const db = managedReplicaDatabase(store);
    const items = () =>
      db.prepare("SELECT panel_id FROM home_panel_layout ORDER BY panel_id").pluck().all();
    const count = () => db.prepare("SELECT count(*) FROM replica_events").pluck().get();
    return { ...session, queue, db, items, count };
  };
  const first = await attach();
  const before = first.count();
  try {
    const physical = first.store.driver.db;
    // 空间耗尽时 SQLite 可能直接回滚整笔，恢复插入编号不能掩盖写入失败原因。
    for (const action of ["ABORT", "ROLLBACK"]) {
      physical.exec(
        `CREATE TEMP TRIGGER no_capture BEFORE INSERT ON main.replica_capture_parts BEGIN SELECT RAISE(${action},'capture-failed'); END`
      );
      expect(() => first.db.exec("INSERT INTO home_panel_layout VALUES('rollback',1,0,1)")).toThrow(
        "capture-failed"
      );
      expect(first.items()).toEqual([]);
      expect(first.queue.pending()).toBe(false);
      physical.exec("DROP TRIGGER temp.no_capture");
    }
    physical.exec(
      "CREATE TEMP TRIGGER side_effect AFTER INSERT ON main.replica_capture_parts BEGIN INSERT INTO home_panel_layout VALUES('unexpected',0,0,1); END"
    );
    expect(() =>
      first.db.exec("INSERT INTO home_panel_layout VALUES('must-rollback',1,0,1)")
    ).toThrow(/REPLICA_LOCAL_CAPTURE_SIDE_EFFECT/);
    expect(first.items()).toEqual([]);
    expect(first.queue.pending()).toBe(false);
    physical.exec("DROP TRIGGER temp.side_effect");
    await first.store.prepareWrite();
    first.db.exec("INSERT INTO home_panel_layout VALUES('first',1,0,1)");
    expect(first.items()).toEqual(["first"]);
    expect(first.queue.pending()).toBe(true);
    expect(first.count()).toBe(before);
  } finally {
    first.activation.abort();
    await first.close(false);
  }
  const next = await attach();
  try {
    expect(next.items()).toEqual(["first"]);
    const physical = next.store.driver.db;
    const part = physical
      .prepare(
        "SELECT batch_id,part,sha256 FROM replica_capture_parts ORDER BY batch_id,part LIMIT 1"
      )
      .get() as { batch_id: bigint; part: bigint; sha256: string };
    const replace = physical.prepare(
      "UPDATE replica_capture_parts SET sha256=? WHERE batch_id=? AND part=?"
    );
    replace.run("0".repeat(64), part.batch_id, part.part);
    await expect(next.store.reconcileRemote()).rejects.toThrow(/捕获分片/);
    expect(next.queue.pending()).toBe(true);
    expect(next.count()).toBe(before);
    await next.store.writeBatch(db =>
      db.exec("INSERT INTO home_panel_layout VALUES('second',2,0,1)")
    );
    expect(next.items()).toEqual(["first", "second"]);
    replace.run(part.sha256, part.batch_id, part.part);
    await next.store.reconcileRemote();
    expect(next.queue.pending()).toBe(false);
    expect(next.count()).toBe(Number(before) + 2);
    expect(next.items()).toEqual(["first", "second"]);
    await next.store.reconcileRemote();
    expect(next.count()).toBe(Number(before) + 2);
    const audit = await open(new Database(file), { initialization: "resume" });
    try {
      audit.assertOriginalReplay();
      expectSameFrames(audit, next.store.frames());
    } finally {
      audit.close();
    }
    expect(next.db.pragma("foreign_key_check")).toEqual([]);
  } finally {
    next.activation.abort();
    await next.close(false);
  }
}, 60000);

it("本机优先连续编辑使旧计划失效，重新转换后接收端与本机状态一致", async ({ onTestFinished }) => {
  const workers = await upgradeWorkers(onTestFinished);
  const file = join(workers.directory, "concurrent-local.db");
  writeFileSync(file, await projectImage(4));
  const session = await receiptConnection(file, workers, () => ({
    onReconcileNeeded: () => undefined,
  }))();
  const { store } = session;
  const { policies } = auditMainReplicationCatalog(readReplicationCatalog(store.driver.db));
  const queue = workers.desktopLocalCapture(
    store,
    "generation",
    policies,
    session.activation.signal
  );
  const db = managedReplicaDatabase(store);
  const replica = new Database(":memory:");
  initializeReplicaMainSchema(replica, "bench");
  const target = await open(replica, {}, store.checkpoint());
  try {
    await store.reconcileRemote();
    db.exec("INSERT INTO home_panel_layout VALUES('before',1,0,1)");
    const plan = session.planner.queue;
    if (!plan) throw new Error("缺少后台队列转换");
    const prepared = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    session.planner.queue = async (...args) => {
      const result = await plan(...args);
      prepared.resolve();
      await resume.promise;
      return result;
    };
    const earlier = store.reconcileRemote();
    try {
      await Promise.race([earlier, prepared.promise]);
      db.exec("UPDATE home_panel_layout SET sort=3 WHERE panel_id='before'");
    } finally {
      resume.resolve();
    }
    await expect(earlier).rejects.toThrow(/REPLICA_PLAN_STALE|REPLICA_CAPTURE_PENDING/);
    expect(queue.pending()).toBe(true);
    expect(
      db.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='before'").pluck().get()
    ).toBe(3);
    db.transaction(() => {
      db.exec("INSERT INTO home_panel_layout VALUES('new',2,0,1)");
      db.exec("DELETE FROM home_panel_layout WHERE panel_id='before'");
    })();
    // 分段确认被打断时，每笔编辑只能在已生成的事件或待确认原件中出现一次。
    const physical = store.driver.db;
    const events = () =>
      Number(physical.prepare("SELECT count(*) FROM replica_events").pluck().get());
    const before = events();
    physical.exec(`CREATE TEMP TRIGGER interrupt_tail BEFORE DELETE ON main.replica_capture_batches
      WHEN OLD.id=(SELECT max(id) FROM main.replica_capture_batches)
      BEGIN SELECT RAISE(ABORT,'tail-interrupted'); END`);
    await expect(store.reconcileRemote()).rejects.toThrow("tail-interrupted");
    const remaining = Number(
      physical.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()
    );
    expect(remaining).toBeGreaterThan(0);
    expect(events() - before + remaining).toBe(3);
    physical.exec("DROP TRIGGER temp.interrupt_tail");
    await store.reconcileRemote();
    expect(events() - before).toBe(3);
    expect(queue.pending()).toBe(false);
    expect((await store.flushPublicationsRemote()).pending).toBe(false);
    for (const frame of store.frames()) expect(await target.receive(frame)).toBe("known");
    target.reconcile();
    target.assertOriginalReplay();
    expect(replica.prepare("SELECT panel_id,sort FROM home_panel_layout").all()).toEqual([
      { panel_id: "new", sort: 2n },
    ]);
    expect(replica.pragma("foreign_key_check")).toEqual([]);
  } finally {
    session.activation.abort();
    await session.close(false);
    target.close();
  }
}, 60000);

// 真机在上一轮水位上传期间继续编辑，迟到的 published 确认曾导致整库回放。
it.for(["仅回执", "外部提交", "触发器副作用"])(
  "编辑先于设备水位确认时，只有纯回执可续接本机队列（%s）",
  { timeout: 60000 },
  async (scenario, { onTestFinished }) => {
    const connect = await capturedLibrary(onTestFinished);
    const { store, db, queue, close } = await connect();
    try {
      await store.reconcileRemote();
      await store.preparePeerHorizon();
      const record = store.preparePeerWatermark({ schemaRevision: 1, now: 1 });
      const digest = bytesHash(record);
      const audits = () =>
        store.diagnostics
          .snapshot()
          .recent.filter(
            e => e.action === "start" && (e.step === "fact-audit" || e.step === "replay")
          ).length;
      const count = () => Number(db.prepare("SELECT count(*) FROM replica_events").pluck().get());
      const before = count();
      const opening = audits();
      db.exec("INSERT INTO home_panel_layout VALUES('local',1,0,1)");
      if (scenario === "外部提交") {
        const outside = new Database(store.driver.db.name);
        try {
          outside.exec("UPDATE project SET title='outside' WHERE id=1");
        } finally {
          outside.close();
        }
      } else if (scenario === "触发器副作用") {
        store.driver.db
          .exec(`CREATE TEMP TRIGGER edit_on_receipt AFTER UPDATE OF published ON main.replica_peer_records
          BEGIN UPDATE project SET title='outside' WHERE id=1; END`);
      }
      store.confirmPeer(digest);
      await store.preparePeerHorizon("records");
      expect(store.knownPeerRecords([digest])[0].published).toBe(1n);
      expect(() => store.framesPage()).toThrow(/REPLICA_CAPTURE_PENDING/);
      if (scenario === "仅回执") {
        await store.reconcileRemote();
        expect(queue.pending()).toBe(false);
        expect(count()).toBe(before + 1);
        expect(audits()).toBe(opening);
      } else {
        await expect(store.reconcileRemote()).rejects.toThrow(/REPLICA_UNTRACKED_WRITE/);
        expect(queue.pending()).toBe(true);
        expect(count()).toBe(before);
      }
    } finally {
      await close();
    }
  }
);

it.for([false, true])(
  "上次增量提交后直接退出，重开抢先编辑仍校验写前页并保留两次修改（外部改写 %s）",
  { timeout: 30000 },
  async (tamper, { onTestFinished }) => {
    const workers = await upgradeWorkers(onTestFinished);
    const file = join(workers.directory, "early.db");
    writeFileSync(file, await projectImage(4));
    const connect = receiptConnection(file, workers, () => ({
      onReconcileNeeded: () => undefined,
    }));
    const first = await connect();
    try {
      await first.store.prepareOpening(yieldTask);
      await first.store.saveVerifiedImage();
      first.store.write(db => db.exec("UPDATE project SET title='before' WHERE id=1"));
    } finally {
      await first.close(false);
    }
    if (tamper) {
      const other = new Database(file);
      other.exec("UPDATE project SET title='outside' WHERE id=1");
      other.close();
    }
    const next = await connect();
    const { store } = next;
    try {
      const { policies } = auditMainReplicationCatalog(readReplicationCatalog(store.driver.db));
      const queue = workers.desktopLocalCapture(
        store,
        "generation",
        policies,
        next.activation.signal
      );
      const db = managedReplicaDatabase(store);
      const sequence = BigInt(store.localSequence());
      db.exec("UPDATE project SET title='after' WHERE id=1");
      if (tamper) {
        await expect(store.reconcileRemote()).rejects.toThrow(/REPLICA_UNTRACKED_WRITE/);
        expect(queue.pending()).toBe(true);
      } else {
        await store.reconcileRemote();
        expect(queue.pending()).toBe(false);
        expect(BigInt(store.localSequence())).toBe(sequence + 1n);
        expect(
          store.diagnostics
            .snapshot()
            .recent.some(e => e.step === "fact-audit" || e.step === "plan-snapshot")
        ).toBe(false);
      }
      expect(db.prepare("SELECT title FROM project WHERE id=1").pluck().get()).toBe("after");
    } finally {
      next.activation.abort();
      await next.close(false);
    }
    if (!tamper) {
      const replay = await open(new Database(file), { initialization: "resume" });
      try {
        replay.assertOriginalReplay();
      } finally {
        replay.close();
      }
    }
  }
);

it("首次核验前修改同一行仍能识别上次退出后的外部改写，本机编辑保留且不误发", async ({
  onTestFinished,
}) => {
  const workers = await upgradeWorkers(onTestFinished);
  const file = join(workers.directory, "opening-proof.db");
  writeFileSync(file, await projectImage(4));
  const connect = receiptConnection(file, workers, () => ({
    verificationScope: () => "2026-12-21",
    onReconcileNeeded: () => undefined,
  }));
  const seed = await connect();
  await seed.store.prepareOpening(yieldTask);
  await seed.close();
  const original = new Database(file);
  original.exec("UPDATE project SET title='outside' WHERE id=1");
  original.close();
  const session = await connect();
  const { store } = session;
  const { policies } = auditMainReplicationCatalog(readReplicationCatalog(store.driver.db));
  const queue = workers.desktopLocalCapture(
    store,
    "generation",
    policies,
    session.activation.signal
  );
  const db = managedReplicaDatabase(store);
  try {
    const count = () => db.prepare("SELECT count(*) FROM replica_outbox").pluck().get();
    const before = count();
    db.exec("UPDATE project SET title='first-edit' WHERE id=1");
    db.exec("UPDATE project SET title='second-edit' WHERE id=1");
    await expect(store.reconcileRemote()).rejects.toThrow(/REPLICA_UNTRACKED_WRITE/);
    expect(db.prepare("SELECT title FROM project WHERE id=1").pluck().get()).toBe("second-edit");
    expect(count()).toBe(before);
    expect(queue.pending()).toBe(true);
    expect(() => store.framesPage()).toThrow(/REPLICA_CAPTURE_PENDING/);
  } finally {
    session.activation.abort();
    await session.close(false);
  }
}, 60000);

it("本机优先宿主在未联网且未启动核验时可保存，关库重开不会清掉待处理记录", async ({
  onTestFinished,
}) => {
  const { DesktopReplicaHost } = await import("../../main/modules/database-replication/host");
  const workers = await upgradeWorkers(onTestFinished);
  const file = join(workers.directory, "host.db");
  writeFileSync(file, await projectImage(4));
  const descriptor = Object.getOwnPropertyDescriptor(process, "type");
  Object.defineProperty(process, "type", { value: "browser", configurable: true });
  const notices: string[] = [];
  const host = new DesktopReplicaHost(change => notices.push(...change.tables));
  const name = "data.db";
  const connection = { databaseName: name, connectionId: "current" };
  try {
    host.register(name, {
      configuration,
      schemaRevision: 1,
      join: false,
      joinGeneration: "host-generation",
      resourceDirectory: workers.directory,
      storeOptions: { initialization: "resume" },
      validateConnection(db) {
        if (!db.prepare("SELECT 1 FROM replica_state WHERE source_id=?").get(configuration.source))
          throw new Error("身份不符");
      },
      enabled: async () => false,
      provider: async () => {
        throw new Error("离线");
      },
    });
    const connect = async () => {
      const db = new Database(file);
      db.pragma("journal_mode=WAL");
      try {
        return await host.open(name, db, connection);
      } catch (error) {
        if (db.open) db.close();
        throw error;
      }
    };
    const first = await connect();
    first.exec("INSERT INTO home_panel_layout VALUES('offline',7,0,1)");
    expect(notices).toContain("home_panel_layout");
    await host.close(name);
    const second = await connect();
    expect(
      second.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='offline'").pluck().get()
    ).toBe(7);
    expect(
      second.prepare("SELECT EXISTS(SELECT 1 FROM replica_capture_batches)").pluck().get()
    ).toBe(1);
    expect(second.pragma("integrity_check", { simple: true })).toBe("ok");
  } finally {
    await host.close(name);
    if (descriptor) Object.defineProperty(process, "type", descriptor);
    else Reflect.deleteProperty(process, "type");
  }
}, 60000);

it("本机优先分片保存后中断确认，重试不重复发布大字段", async ({ onTestFinished }) => {
  const workers = await upgradeWorkers(onTestFinished);
  const file = join(workers.directory, "capture-stream.db");
  writeFileSync(file, await projectImage(4));
  const session = await receiptConnection(file, workers, () => ({
    onReconcileNeeded: () => undefined,
  }))();
  const { store } = session;
  const physical = store.driver.db;
  const { policies } = auditMainReplicationCatalog(readReplicationCatalog(physical));
  const queue = workers.desktopLocalCapture(
    store,
    "generation",
    policies,
    session.activation.signal
  );
  const db = managedReplicaDatabase(store);
  try {
    const title = "原始标题".repeat(50000);
    const count = () => db.prepare("SELECT COUNT(*) FROM replica_events").pluck().get() as number;
    const before = count();
    db.prepare("UPDATE project SET title=? WHERE id=1").run(title);
    physical.exec(
      "CREATE TEMP TRIGGER prevent_confirmation BEFORE DELETE ON main.replica_capture_batches BEGIN SELECT RAISE(ABORT,'confirmation-failed'); END"
    );
    await expect(store.reconcileRemote()).rejects.toThrow("confirmation-failed");
    expect(count()).toBe(before);
    expect(queue.pending()).toBe(true);
    physical.exec("DROP TRIGGER temp.prevent_confirmation");
    await store.reconcileRemote();
    expect(queue.pending()).toBe(false);
    expect(count()).toBe(before + 1);
    const check = await open(new Database(file), { initialization: "resume" });
    try {
      check.assertOriginalReplay();
      expect(check.driver.db.prepare("SELECT title FROM project WHERE id=1").pluck().get()).toBe(
        title
      );
    } finally {
      check.close();
    }
  } finally {
    session.activation.abort();
    await session.close(false);
  }
}, 60000);

it("跨页新建的双向引用整组提交，重开和确认中断后不重复，更新删除仍能重放", async ({
  onTestFinished,
}) => {
  const workers = await upgradeWorkers(onTestFinished);
  const file = join(workers.directory, "related.db");
  writeFileSync(file, await projectImage(1));
  const connect = receiptConnection(file, workers, () => ({ onReconcileNeeded: () => undefined }));
  const attach = async () => {
    const session = await connect();
    const db = session.store.driver.db;
    const { policies } = auditMainReplicationCatalog(readReplicationCatalog(db));
    const queue = workers.desktopLocalCapture(
      session.store,
      "generation",
      policies,
      session.activation.signal
    );
    return {
      ...session,
      db,
      queue,
      closeSession: async () => {
        session.activation.abort();
        await session.close(false);
      },
    };
  };
  const first = await attach();
  const other = new Database(":memory:");
  initializeReplicaMainSchema(other, "bench");
  const target = await open(other, {}, first.store.checkpoint());
  try {
    for (const frame of first.store.frames()) await target.receive(frame);
    target.reconcile();
    const original = new Set(
      first.store.frames().map(frame => Buffer.from(frame).toString("base64"))
    );
    try {
      await first.store.writeBatch(db => {
        const insert = db.prepare(
          "INSERT INTO project(id,create_time,update_time,title,desc,children) VALUES(?,1,1,printf('%*s',262144,?),'[]',?)"
        );
        for (let i = 2; i <= 13; i++) insert.run(i, "project" + i, i === 2 ? "[2]" : "[]");
        db.exec(
          "INSERT INTO project_item(id,title,create_time,update_time,children,parents,projects,ref_type,ref_id) VALUES(2,'linked',1,1,'[]','[]','[2]','',0)"
        );
      });
    } finally {
      await first.closeSession();
    }
    const { db, store, queue, closeSession } = await attach();
    const linked = (database: Database.Database) =>
      database
        .prepare(
          `SELECT ltrim(p.title) FROM project p JOIN project_item i ON i.id=json_extract(p.children,'$[0]') WHERE i.title='linked' AND p.id=json_extract(i.projects,'$[0]')`
        )
        .pluck()
        .get();
    try {
      expect(linked(db)).toBe("project2");
      const before = db.prepare("SELECT COUNT(*) FROM replica_events").pluck().get();
      db.exec(
        "CREATE TEMP TRIGGER fail_confirm BEFORE DELETE ON main.replica_capture_batches BEGIN SELECT RAISE(ABORT,'interrupted'); END"
      );
      await expect(store.reconcileRemote()).rejects.toThrow("interrupted");
      expect(queue.pending()).toBe(true);
      expect(db.prepare("SELECT COUNT(*) FROM replica_events").pluck().get()).toBe(before);
      db.exec("DROP TRIGGER temp.fail_confirm");
      await store.reconcileRemote();
      await store.flushPublicationsRemote();
      const frames = store.frames().filter(f => !original.has(Buffer.from(f).toString("base64")));
      const held = frames.pop();
      if (!held || !frames.length) throw new Error("缺少整组分片");
      for (const frame of frames.reverse()) expect(await target.receive(frame)).toBe("known");
      target.reconcile();
      expect(other.prepare("SELECT count(*) FROM project").pluck().get()).toBe(1n);
      for (let i = 0; i < 2; i++) expect(await target.receive(held)).toBe("known");
      target.reconcile();
      expect(linked(other)).toBe("project2");
      await store.writeBatch(database =>
        database.exec("UPDATE project SET title=printf('%*s',262144,'edited') WHERE id>1")
      );
      await store.writeBatch(database => database.exec("DELETE FROM project WHERE id>2"));
      await store.reconcileRemote();
      expect(queue.pending()).toBe(false);
      await store.flushPublicationsRemote();
      for (const frame of store.frames().reverse())
        expect(await target.receive(frame)).toBe("known");
      target.reconcile();
      target.assertOriginalReplay();
      expect(linked(other)).toBe("edited");
      expect(other.prepare("SELECT count(*) FROM project").pluck().get()).toBe(2n);
      expect(other.pragma("foreign_key_check")).toEqual([]);
    } finally {
      await closeSession();
    }
  } finally {
    target.close();
  }
}, 60000);

async function editFirstDocument(
  directory: string,
  db: Database.Database,
  measure: (stage: string) => void
) {
  contentHost.dir = directory;
  contentHost.databases.set("library", db);
  const cache = new CollaborationLocalStore(join(directory, "local-content"), "content.db");
  cache.db.exec(agentSchema);
  const assets = new CollaborationAssetService(cache, directory, async () => {
    throw new Error("仅使用本机文档");
  });
  const runtime = createLocalContentRuntime(cache, assets);
  try {
    measure("openingNote");
    const opened = await runtime.open({ db, name: "library" }, { contentId: 1 });
    const session = runtime.sessions.get(opened.documentId);
    if (!session) throw new Error("正文会话缺失");
    measure("noteReady");
    const peer = new Y.Doc({ gc: false });
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(session.doc));
    const tree = new NodeTree(peer);
    const id = readNodeDocument(peer).content[0].collabId;
    if (typeof id !== "string" || !id) throw new Error("段落身份缺失");
    const vector = Y.encodeStateVector(peer);
    tree.insertText(id, 0, "实测编辑", "user");
    const bytes = Y.encodeStateAsUpdate(peer, vector);
    tree.dispose();
    peer.destroy();
    measure("saving");
    await runtime.acceptUpdates(session, bytes, () => undefined);
    measure("journal");
    await runtime.project(session);
    measure("saved");
    expect(readNodeDocument(session.doc).content[0].children?.[0].text).toMatch(/^实测编辑/);
  } finally {
    runtime.shutdown();
    for (const session of runtime.sessions.values()) {
      unregisterContentSession(session);
      session.projectionTree?.dispose();
      session.awareness.destroy();
      session.doc.destroy();
    }
    runtime.sessions.clear();
    cache.db.close();
    contentHost.databases.clear();
  }
}

it.runIf(process.env.TAU_LOCAL_FIRST_BENCH === "1")(
  "同库交替测量开库、首篇编辑保存和后台处理的耗时与进程内存",
  async ({ onTestFinished }) => {
    const workers = await upgradeWorkers(onTestFinished);
    const { directory } = workers;
    const template = join(directory, "seed.db");
    writeFileSync(template, await projectImage(120, 18000, 18000));
    const options = () => ({
      verificationScope: () => "2026-12-21",
      onReconcileNeeded: () => undefined,
    });
    const seed = await receiptConnection(template, workers, options)();
    await seed.store.prepareOpening(yieldTask);
    await seed.close();
    const rss = () => process.memoryUsage.rss() / 1048576;
    for (let index = 0; index < 14; index++) {
      const prior = index % 4 === 0 || index % 4 === 3;
      const dir = join(directory, "measure-" + index);
      mkdirSync(dir);
      const path = join(dir, "copy.db");
      copyFileSync(template, path);
      if (!process.env.TAU_LOCAL_FIRST_MISS)
        cpSync(join(directory, "replica-verification"), join(dir, "replica-verification"), {
          recursive: true,
        });
      const connect = receiptConnection(path, workers, options, dir);
      const baseline = rss();
      let peak = baseline;
      const sample = () => {
        peak = Math.max(peak, rss());
        return peak - baseline;
      };
      const timer = setInterval(sample, 5);
      const times: Record<string, number> = {};
      const measure = (stage: string) => {
        times[stage] = performance.now();
        sample();
      };
      measure("start");
      const session = await connect();
      const { store, activation } = session;
      let checkpoints: ReturnType<typeof workers.desktopImageCheckpoints> | undefined;
      try {
        if (prior) await store.prepareOpening(yieldTask);
        else {
          const { policies } = auditMainReplicationCatalog(readReplicationCatalog(store.driver.db));
          workers.desktopLocalCapture(store, "generation", policies, activation.signal);
        }
        const db = managedReplicaDatabase(store);
        measure("open");
        const openRss = sample();
        // 旧宿主允许用户写入抢先使预热失效，后续协调仍需通过。
        const warm = prior
          ? store.warmIncrementalPlanner().catch(error => {
              if (!(error instanceof Error && error.message.startsWith("REPLICA_PLAN_STALE")))
                throw error;
            })
          : undefined;
        checkpoints = workers.desktopImageCheckpoints(store, activation.signal, () => false);
        if (process.env.TAU_LOCAL_FIRST_SETTLED) {
          await store.reconcileRemote();
          await warm;
        }
        const read = db
          .prepare("SELECT state FROM content_document_states WHERE content_id=1")
          .pluck();
        const before = read.get() as Buffer;
        await editFirstDocument(dir, db, measure);
        const saveRss = sample();
        const after = read.get() as Buffer;
        expect(after.equals(before)).toBe(false);
        await warm;
        await store.reconcileRemote();
        measure("settled");
        const settledRss = sample();
        expect(db.prepare("SELECT 1 FROM replica_capture_batches LIMIT 1").get()).toBeUndefined();
        expect(after.equals(read.get() as Buffer)).toBe(true);
        expect(db.pragma("foreign_key_check")).toEqual([]);
        console.info(
          "LOCAL_FIRST",
          JSON.stringify({
            index,
            prior,
            open: times.open - times.start,
            note: times.noteReady - times.openingNote,
            journal: times.journal - times.saving,
            save: times.saved - times.saving,
            total: times.saved - times.start,
            complete: times.settled - times.start,
            baseline,
            openRss,
            saveRss,
            settledRss,
          })
        );
      } finally {
        clearInterval(timer);
        activation.abort();
        await checkpoints?.drain();
        await session.close(false);
      }
    }
  },
  600000
);

it.runIf(process.env.TAU_DESKTOP_BULK_MIB)(
  "单笔批量新增的本机提交、后台发件与异地整批接纳",
  async ({ onTestFinished }) => {
    const size = Number(process.env.TAU_DESKTOP_BULK_MIB);
    const rows = size * 4;
    const workers = await upgradeWorkers(onTestFinished);
    const file = join(workers.directory, "bulk.db");
    writeFileSync(file, await projectImage(1));
    const session = await receiptConnection(file, workers, () => ({
      onReconcileNeeded: () => undefined,
    }))();
    const { store, activation } = session;
    const db = store.driver.db;
    const { policies } = auditMainReplicationCatalog(readReplicationCatalog(db));
    const queue = workers.desktopLocalCapture(store, "generation", policies, activation.signal);
    const checkpoint = store.checkpoint();
    const existing = new Set(db.prepare("SELECT id FROM replica_events").pluck().all());
    const rss = () => process.memoryUsage.rss() / 1048576;
    const high = () => process.resourceUsage().maxRSS / 1024;
    const start = performance.now();
    const stats: Record<string, number> = { size, baseline: rss(), initialPeak: high() };
    const mark = (key: string) => {
      stats[key] = performance.now() - start;
      stats[key + "Peak"] = high();
      stats[key + "Rss"] = rss();
    };
    try {
      try {
        await store.writeBatch(database => {
          const insert = database.prepare(
            "INSERT INTO project(create_time,update_time,title,desc,children) VALUES(1,1,printf('%*s',262144,?),'[]','[]')"
          );
          for (let i = 0; i < rows; i++) insert.run("test" + i);
        });
      } finally {
        mark("save");
      }
      stats.saved = 1;
      const read = (database: Database.Database) =>
        database
          .prepare("SELECT ltrim(title) FROM project WHERE length(title)=262144 ORDER BY title")
          .pluck()
          .all();
      expect(new Set(read(db))).toEqual(
        new Set(Array.from({ length: rows }, (_, i) => "test" + i))
      );
      mark("background");
      try {
        await store.reconcileRemote();
        const sealed = await store.flushPublicationsRemote();
        expect(sealed.pending).toBe(false);
        expect(queue.pending()).toBe(false);
        stats.published = 1;
      } finally {
        mark("sealed");
      }
      expect(db.pragma("foreign_key_check")).toEqual([]);
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
      if (process.env.TAU_DESKTOP_BULK_RECEIVER) {
        const path = join(workers.directory, "received.db");
        const initial = new Database(path);
        initializeReplicaMainSchema(initial, "bench");
        (await open(initial, {}, checkpoint)).close();
        const connection = await receiptConnection(
          path,
          workers,
          () => ({ onReconcileNeeded: () => undefined }),
          workers.directory,
          "receiver"
        )();
        const peer = connection.store,
          remote = peer.driver.db;
        workers.desktopLocalCapture(
          peer,
          "receiver-generation",
          policies,
          connection.activation.signal
        );
        try {
          mark("receiver");
          let cursor: string | undefined;
          const ids = db
            .prepare("SELECT id FROM replica_events")
            .pluck()
            .all()
            .filter(id => !existing.has(id))
            .sort();
          const held = ids[0];
          let first: Uint8Array | undefined;
          for (;;) {
            const page = await store.framesPage(cursor);
            for (const frame of page.frames) {
              const { event, group } = JSON.parse(Buffer.from(frame).toString("utf8"));
              if (!existing.has(event.id)) expect(group.events).toEqual(ids);
              if (event.id === held) first = frame;
              else expect(await peer.receive(frame)).toBe("known");
            }
            if (!page.hasMore) break;
            cursor = page.cursor;
          }
          if (!first) throw new Error("缺少批量修改的发件");
          await peer.reconcileRemote();
          expect(read(remote)).toEqual([]);
          expect(await peer.receive(first)).toBe("known");
          expect(await peer.receive(first)).toBe("known");
          await peer.reconcileRemote();
          expect(read(remote)).toEqual(read(db));
          expect(remote.pragma("foreign_key_check")).toEqual([]);
          mark("received");
        } finally {
          connection.activation.abort();
          await connection.close(false);
        }
      }
    } finally {
      stats.pending = Number(queue.pending());
      console.info("BULK_SAMPLE", JSON.stringify(stats));
      activation.abort();
      await session.close(false);
    }
  },
  300000
);

async function openOldSchema(db: Database.Database) {
  db.exec(
    "DROP INDEX idx_vlr_pending_clip; ALTER TABLE vibe_learning_resources DROP COLUMN markdown_images; UPDATE schema_meta SET value='56' WHERE key='main_schema_version'"
  );
  const policies = { ...requireMainReplicationPolicies(readReplicationCatalog(db)) };
  const learning = policies.vibe_learning_resources;
  const refs = { ...learning.jsonReferences };
  delete refs.markdown_images;
  policies.vibe_learning_resources = { ...learning, jsonReferences: refs };
  const store = await ReplicaStore.open(
    new ReplicaDriver({}, db),
    configuration,
    policies,
    undefined,
    undefined,
    desktopReplicaCodecs,
    desktopMainReplicaStoreOptions(policies)
  );
  rememberMainReplicaProfile(db, store.profile);
  return store;
}
function oldRegistration(profileHash: string) {
  return {
    format: "tau-replica-registration",
    version: 1,
    sourceId: configuration.source,
    epoch: configuration.epoch,
    actor: configuration.actor,
    generation: "generation",
    profileHash,
    schemaRevision: 56,
    providerId: "fixture",
    initialization: "create",
    phase: "active",
    enabled: true,
    intentId: "test",
  } as const;
}
it("正式增量连接先交付可编辑的业务库，关库后保留未升级的同步状态", async ({ onTestFinished }) => {
  const { DesktopReplicaHost } = await import("../../main/modules/database-replication/host");
  const { restoreDesktopReplicaRegistration } =
    await import("../../main/modules/database-replication/registration");
  const { ReplicaRegistrations, replicaRegistrationKey } =
    await import("@tau/database-replication/registration");
  const workers = await upgradeWorkers(onTestFinished);
  const file = join(workers.directory, "business.db");
  writeFileSync(file, await projectImage(1, 0, 0, openOldSchema));
  const host = new DesktopReplicaHost(() => undefined);
  const name = "business";
  const data = new Map<string, string>();
  const registrations = new ReplicaRegistrations({
    read: async key => data.get(key),
    compare: async (key, expected, value) => {
      if (data.get(key) !== expected) return false;
      if (value === undefined) data.delete(key);
      else data.set(key, value);
      return true;
    },
  });
  const descriptor = Object.getOwnPropertyDescriptor(process, "type");
  Object.defineProperty(process, "type", { value: "browser", configurable: true });
  const db = new Database(file);
  const old = String(db.prepare("SELECT profile_hash FROM replica_state").pluck().get());
  const registration = oldRegistration(old);
  data.set(replicaRegistrationKey(registration), JSON.stringify(registration));
  try {
    await restoreDesktopReplicaRegistration({
      name,
      database: db,
      generation: registration.generation,
      registrations,
      host,
      resourceDirectory: workers.directory,
      backgroundUpgradeDirectory: workers.directory,
      provider: async () => {
        throw new Error("离线");
      },
      assertCurrentSchema: () => assertCurrentMainSchema(db),
      migrateSchema: ensureMainSchema,
    });
    const managed = await host.open(name, db, { databaseName: name, connectionId: "online" });
    assertCurrentMainSchema(db);
    expect(db.prepare("SELECT profile_hash FROM replica_state").pluck().get()).toBe(old);
    managed.prepare("UPDATE project SET title=? WHERE id=1").run("未联网也能编辑");
    expect(managed.prepare("SELECT title FROM project WHERE id=1").pluck().get()).toBe(
      "未联网也能编辑"
    );
    expect(db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()).toBe(1n);
  } finally {
    await host.close(name);
    if (db.open) db.close();
    if (descriptor) Object.defineProperty(process, "type", descriptor);
    else Reflect.deleteProperty(process, "type");
  }
  const reopened = new Database(file, { readonly: true });
  try {
    expect(reopened.prepare("SELECT title FROM project WHERE id=1").pluck().get()).toBe(
      "未联网也能编辑"
    );
    expect(reopened.prepare("SELECT profile_hash FROM replica_state").pluck().get()).toBe(old);
  } finally {
    reopened.close();
  }
}, 60000);

it.runIf(process.env.TAU_SCHEMA_BENCH)(
  "同一份旧库升级至首次正文保存，后台完成后核对正文和历史",
  async ({ onTestFinished }) => {
    const template = process.env.TAU_SCHEMA_SEED;
    if (!template) throw new Error("缺少旧库基准文件路径");
    const mode = process.env.TAU_SCHEMA_BENCH;
    if (mode === "seed") {
      const image = await projectImage(120, 18000, 18000, openOldSchema);
      writeFileSync(template, image, { flag: "wx" });
      return;
    }
    const workers = await upgradeWorkers(onTestFinished);
    const file = join(workers.directory, "schema.db");
    copyFileSync(template, file);
    const metrics: Record<string, number> = {};
    const start = performance.now();
    const mark = (name: string) => {
      metrics[name] = performance.now() - start;
      metrics[name + "Rss"] = process.memoryUsage.rss() / 1048576;
      metrics[name + "Peak"] = process.resourceUsage().maxRSS / 1024;
    };
    mark("start");
    const raw = new Database(file);
    raw.pragma("journal_mode=WAL");
    const profileHash = String(
      raw.prepare("SELECT profile_hash FROM replica_state WHERE id='main'").pluck().get()
    );
    const registration = {
      ...oldRegistration(profileHash),
      schemaRevision: Number(
        raw.prepare("SELECT value FROM schema_meta WHERE key='main_schema_version'").pluck().get()
      ),
      generation: String(
        raw.prepare("SELECT value FROM schema_meta WHERE key='local_generation'").pluck().get()
      ),
    };
    const auditing = Promise.withResolvers<void>();
    let upgrade: DesktopSyncUpgrade | undefined;
    try {
      if (mode === "old")
        await workers.runActivationWorker(
          {
            kind: "upgrade",
            file,
            snapshot: file + ".snapshot",
            registration,
            originalProfile: profileHash,
          },
          undefined,
          undefined,
          undefined,
          async () => undefined
        );
      else {
        const pending = await prepareLocalSchema(
          raw,
          registration,
          profileHash,
          workers.directory,
          ensureMainSchema,
          () => undefined
        );
        upgrade = {
          ...pending,
          current: async () => undefined,
          progress: p => {
            if (p.stage === "verifying-facts") auditing.resolve();
          },
        };
      }
      assertCurrentMainSchema(raw);
      mark("schema");
    } finally {
      raw.close();
    }
    const session = await receiptConnection(file, workers, () => ({
      onReconcileNeeded: () => undefined,
      deferUpgradeFrom: upgrade?.boundary.from,
      resolvePreviousProfiles: async (db, profile) =>
        (await recoverMainReplicaProfilePath(db, registration, profile, SCHEMA_REVISION))
          .previousProfiles,
    }))();
    const { store, activation } = session;
    const { policies } = auditMainReplicationCatalog(readReplicationCatalog(store.driver.db));
    const queue = workers.desktopLocalCapture(
      store,
      registration.generation,
      policies,
      activation.signal,
      undefined,
      upgrade
    );
    try {
      const db = managedReplicaDatabase(store);
      mark("open");
      const observe = () =>
        db
          .prepare("SELECT state FROM content_document_states WHERE content_id=1")
          .pluck()
          .get() as Buffer;
      const before = observe();
      await editFirstDocument(workers.directory, db, mark);
      const after = observe();
      expect(before.equals(after)).toBe(false);
      let last = after;
      if (upgrade) {
        const reconcile = store.reconcileRemote();
        await Promise.race([
          auditing.promise,
          reconcile.then(() => {
            throw new Error("未观察到隔离核验");
          }),
        ]);
        await editFirstDocument(workers.directory, db, key => mark("second" + key));
        last = observe();
        expect(last.equals(after)).toBe(false);
        await reconcile;
      } else {
        await editFirstDocument(workers.directory, db, key => mark("second" + key));
        last = observe();
        expect(last.equals(after)).toBe(false);
        await store.reconcileRemote();
      }
      mark("settled");
      expect(observe().equals(last)).toBe(true);
      expect(queue.pending()).toBe(false);
      expect(db.pragma("foreign_key_check")).toEqual([]);
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
      // 大库回归要逐包核对旧历史，不能让测试自身把全部正文留在内存。
      const original = new Database(template, { readonly: true, fileMustExist: true });
      try {
        const read = db.prepare("SELECT payload FROM replica_events WHERE id=?").pluck();
        const rows = original.prepare<[], { id: string; payload: Buffer }>(
          "SELECT id,payload FROM replica_events"
        );
        for (const row of rows.iterate()) {
          const current = read.get(row.id);
          expect(Buffer.isBuffer(current) && current.equals(row.payload), row.id).toBe(true);
        }
      } finally {
        original.close();
      }
      console.info("SCHEMA_BENCH", JSON.stringify({ mode, ...metrics }));
    } finally {
      activation.abort();
      await session.close(false);
    }
  },
  900000
);
