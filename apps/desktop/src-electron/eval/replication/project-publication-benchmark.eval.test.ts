// @vitest-environment node
import { expect, it, vi } from "vitest";
import { copyFileSync, cpSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { threadId } from "node:worker_threads";
import { platform, arch, cpus } from "node:os";
import { setImmediate as yieldTask } from "node:timers/promises";
import {
  configuration,
  open,
  projectImage,
  receiptConnection,
  expectSameFrames,
} from "./project-image-fixture";
import { upgradeWorkers } from "./activation-worker-fixture";
import {
  prepareDatabaseCommand,
  executeDatabaseCommand,
} from "../../main/modules/database-command";
import { desktopIncrementalPlanner } from "../../main/modules/database-replication/incremental-plan";
import { connectReplicaQueryNotifications } from "../../main/modules/database-replication/live";
import { replicaAccessOnly } from "../../main/modules/replica-derived-events";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import {
  canonicalJson,
  encodeReplicaEvent,
  readReplicaPublicationFrame,
  wrapReplicaPublicationFrame,
  referenceKey,
  sqlValue,
  replicaMetadataPolicies,
} from "@tau/db-schema/replication";
import Database from "better-sqlite3";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { databaseProfile, readReplicationCatalog } from "@tau/database-replication/catalog";
import {
  ReplicaDiagnostics,
  type ReplicaDiagnosticEvent,
} from "@tau/database-replication/diagnostics";
import { ReplicaIdentities } from "@tau/database-replication/reference-storage";
import { createContentPublicationPolicy } from "@tau/database-replication/main/content-publication";
import { ReplicaStore, type ReplicaStoreOptions } from "@tau/database-replication/store";
import { bytesHash } from "@tau/database-replication/transport";
import { replicaImageScope, type ReplicaImageEvidence } from "@tau/database-replication/driver";
import { prepareReplicaImage } from "../../main/modules/database-replication/verified-image";
import {
  ReplicaDriver,
  pendingReplicaPages,
  readReplicaImageDigest,
} from "../../main/modules/database-replication/driver";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { desktopMainReplicaStoreOptions } from "../../main/modules/database-replication/main-storage";
import { initializeReplicaMainSchema } from "../../main/modules/main-schema";
import { ContentDocumentStateTable } from "../../main/modules/tables/content-document-state";
import ProjectTable from "../../main/modules/tables/project";
import RandomWalkTable from "../../main/modules/tables/random-walk";

vi.mock("electron");

// 历史上一个无关的标题意图能挡住整库浏览记录。混合事务仍须等待正文准备完成。
it("浏览记录越过无关正文的等待，混合修改不可提前发出，逆序重复收件与完整重放一致", async () => {
  const db = new Database(await projectImage(4));
  const source = await open(db, { initialization: "resume" });
  const other = new Database(":memory:");
  initializeReplicaMainSchema(other, "bench");
  const target = await open(other, {}, source.checkpoint());
  try {
    source.reconcile();
    target.reconcile();
    const send = async () => {
      for (const frame of source.frames().reverse()) {
        expect(await target.receive(frame)).toBe("known");
        expect(await target.receive(frame)).toBe("known");
      }
      target.reconcile();
    };
    await send();
    const hold = (store: ReplicaStore) =>
      store.write(db =>
        db.exec(
          "INSERT INTO content_document_intents(intent_id,content_id,base_hash,kind,payload) SELECT 'edit',content_id,'','title','{}' FROM content_documents WHERE document_id='doc4'"
        )
      );
    const lastOpened = () =>
      other
        .prepare(
          "SELECT d.document_id FROM project p JOIN project_item i ON i.id=p.last_open_item_id JOIN content_documents d ON d.content_id=i.content_id"
        )
        .pluck()
        .get();
    hold(source);
    hold(target);
    const visits: boolean[] = [];
    const stop = connectReplicaQueryNotifications(
      target,
      { databaseName: "remote.db", connectionId: "live" },
      notice => {
        if (notice.tables.includes("project"))
          visits.push(replicaAccessOnly("project", notice.updates));
      }
    );
    source.write(db => ProjectTable.recordOpen(db, 1, 2));
    source.write(db => RandomWalkTable.markSeen(db, { kind: "project-item", id: 2 }));
    await send();
    expect(lastOpened()).toBe("doc2");
    stop();
    expect(visits).toEqual([true]);
    expect(
      other
        .prepare(
          "SELECT w.seen_count FROM walk_visits w JOIN project_item i ON i.id=w.entity_id JOIN content_documents d ON d.content_id=i.content_id WHERE d.document_id='doc2'"
        )
        .pluck()
        .get()
    ).toBe(1n);
    source.write(db => db.exec("UPDATE project_item SET update_time=3 WHERE id=2"));
    await send();
    expect(
      other
        .prepare(
          "SELECT i.update_time FROM project_item i JOIN content_documents d ON i.content_id=d.content_id WHERE d.document_id='doc2'"
        )
        .pluck()
        .get()
    ).toBe(3n);
    const sent = source.frames();
    source.write(db => {
      ProjectTable.recordOpen(db, 1, 3);
      db.exec("UPDATE project_item SET update_time=2 WHERE id=4");
    });
    expectSameFrames(source, sent);
    source.write(db => ProjectTable.recordOpen(db, 1, 1));
    expectSameFrames(source, sent);
    for (const store of [source, target])
      store.write(db => db.exec("DELETE FROM content_document_intents WHERE intent_id='edit'"));
    await send();
    expect(lastOpened()).toBe("doc1");
    expect(canonicalJson(target.logicalRows())).toEqual(canonicalJson(source.logicalRows()));
    target.assertOriginalReplay();
  } finally {
    source.close();
    target.close();
  }
});

it("首次建立引用索引在隔离连接完成，抢先写入不发布半份覆盖", async ({ onTestFinished }) => {
  const { directory, desktopBackgroundPlan, desktopBackgroundVerification } =
    await upgradeWorkers(onTestFinished);
  const path = join(directory, "references.db");
  writeFileSync(path, await projectImage(4));
  const db = new Database(path);
  db.pragma("journal_mode=WAL");
  const { policies } = auditMainReplicationCatalog(readReplicationCatalog(db));
  const { signal } = new AbortController();
  let hasMemory = false;
  const verification = desktopBackgroundVerification(
    { getPath: () => directory },
    policies,
    signal,
    undefined,
    async () => hasMemory
  );
  const planner = desktopIncrementalPlanner(
    policies,
    signal,
    join(directory, "replica-incremental-worker.js")
  );
  let interrupt = true;
  const collected = Promise.withResolvers<void>();
  const publish = Promise.withResolvers<void>();
  const store = await open(db, {
    incrementalPlanner: planner,
    initialization: "resume",
    onReconcileNeeded: () => undefined,
    backgroundPlan: desktopBackgroundPlan(policies, () => undefined, signal),
    backgroundVerification: {
      ...verification,
      async admissions(source, owners) {
        if (!verification.admissions) throw new Error("缺少隔离补验能力");
        const result = await verification.admissions(source, owners);
        if (!result.size) return result;
        collected.resolve();
        await publish.promise;
        return result;
      },
      references(source, target, beforeInstall) {
        if (!verification.references) throw new Error("缺少隔离索引能力");
        return verification.references(source, target, () => {
          if (interrupt) source.write(db => ProjectTable.recordOpen(db, 1, 2));
          beforeInstall();
        });
      },
    },
  });
  try {
    await store.prepareOpening(yieldTask);
    const coverage = () =>
      db
        .prepare("SELECT 1 FROM replica_reference_targets WHERE target_table='contents'")
        .pluck()
        .get();
    await expect(store.prepareReferenceTarget("contents")).rejects.toThrow("REPLICA_PLAN_STALE");
    expect(coverage()).toBeUndefined();
    interrupt = false;
    const writes = db.prepare("SELECT total_changes()").pluck();
    const before = writes.get();
    await store.prepareReferenceTarget("contents");
    expect(writes.get()).toBe(before);
    expect(coverage()).toBe(1n);
    expect(
      db.prepare("SELECT count(*) FROM replica_reference_index").pluck().get()
    ).toBeGreaterThan(0n);
    await store.prepareWrite();
    store.write(db => ProjectTable.recordOpen(db, 1, 3));
    await store.prepareReferenceTarget("contents");
    expect(coverage()).toBe(1n);
    await store.prepareLocalCapture();
    await store.warmAdmissionReads();
    expect(store.prepareWrite()).toBeUndefined();
    store.write(db => ProjectTable.recordOpen(db, 1, 2));
    hasMemory = true;
    const pending = store.warmAdmissionReads();
    await Promise.race([collected.promise, pending]);
    try {
      expect(store.prepareWrite()).toBeUndefined();
      store.write(db => ProjectTable.recordOpen(db, 1, 4));
    } finally {
      publish.resolve();
    }
    await expect(pending).rejects.toThrow("REPLICA_PLAN_STALE");
    expect(db.prepare("SELECT last_open_item_id FROM project WHERE id=1").pluck().get()).toBe(4n);
    await store.warmAdmissionReads();
    store.write(db => ProjectTable.recordOpen(db, 1, 5));
    expect(store.prepareWrite()).toBeUndefined();
  } finally {
    await planner.drain();
    store.close();
  }
}, 30000);

it("大批收件在隔离连接整组安装，原连接保留抢先写入且仅交付一次提交", async ({ onTestFinished }) => {
  const { directory, desktopBackgroundPlan, desktopBackgroundVerification, installEventSchema } =
    await upgradeWorkers(onTestFinished);
  const file = join(directory, "large.db");
  const db = new Database(file);
  initializeReplicaMainSchema(db, "bench");
  db.prepare("INSERT INTO library_identity VALUES(1,?,'base',NULL,1)").run(configuration.source);
  const { policies } = auditMainReplicationCatalog(readReplicationCatalog(db));
  const { signal } = new AbortController();
  const planner = desktopIncrementalPlanner(
    policies,
    signal,
    join(directory, "replica-incremental-worker.js")
  );
  const background = desktopBackgroundPlan(policies, () => undefined, signal);
  let race = false;
  let afterCommit = false;
  const seed = await open(db);
  seed.close({ keepDatabase: true });
  const store = await open(db, {
    initialization: "resume",
    incrementalPlanner: planner,
    onReconcileNeeded: () => undefined,
    backgroundVerification: desktopBackgroundVerification(
      { getPath: () => directory },
      policies,
      signal
    ),
    async backgroundPlan(source, verified, progress, request) {
      return background(
        source,
        verified,
        progress,
        request && {
          ...request,
          beforeInstall() {
            if (race) {
              race = false;
              source.write(db => db.exec("INSERT INTO home_panel_layout VALUES('local',1,0,1)"));
            }
            request.beforeInstall?.();
          },
          committed(change) {
            request.committed?.(change);
            if (!afterCommit) return;
            const writer = new Database(file);
            try {
              writer.exec("INSERT INTO schema_meta VALUES('receipt-race','1',0)");
            } finally {
              writer.close();
            }
          },
        }
      );
    },
  });
  const other = new Database(":memory:");
  initializeReplicaMainSchema(other, "bench");
  const sender = await open(other, {}, store.checkpoint());
  try {
    await store.prepareOpening(() => Promise.resolve());
    sender.write(db => {
      const insert = db.prepare("INSERT INTO home_panel_layout VALUES(?,?,0,1)");
      for (let i = 0; i < 300; i++) insert.run("incoming-" + i, i);
    });
    const notices: string[] = [];
    store.onCommitted(change => {
      if (change.origin === "remote") notices.push(change.revision);
    });
    for (const frame of sender.frames()) expect(await store.receive(frame)).toBe("known");
    race = true;
    await expect(store.reconcileRemote()).rejects.toThrow("REPLICA_PLAN_STALE");
    expect(notices).toEqual([]);
    expect(db.prepare("SELECT panel_id FROM home_panel_layout").pluck().all()).toEqual(["local"]);
    const events = `CREATE TEMP TABLE tau_domain_event_queue(seq INTEGER PRIMARY KEY,payload TEXT NOT NULL);
      CREATE TEMP TRIGGER notify AFTER INSERT ON main.home_panel_layout WHEN NEW.panel_id LIKE 'incoming-%'
      BEGIN INSERT INTO tau_domain_event_queue(payload)
      SELECT tau_domain_change(1,'project',NEW.sort,'created'); END;`;
    db.function("tau_domain_change", { varargs: true }, () => {
      throw new Error("主连接不应安装大组");
    });
    installEventSchema(
      db,
      events +
        `CREATE TEMP TRIGGER refuse BEFORE INSERT ON main.home_panel_layout
      WHEN NEW.sort=250 BEGIN SELECT RAISE(ABORT,'injected'); END;`
    );
    await expect(store.reconcileRemote()).rejects.toThrow();
    expect(db.prepare("SELECT panel_id FROM home_panel_layout").pluck().all()).toEqual(["local"]);
    expect(db.prepare("SELECT 1 FROM temp.tau_domain_event_queue").get()).toBeUndefined();
    expect(notices).toEqual([]);
    db.exec(
      "DROP TRIGGER temp.refuse; DROP TRIGGER temp.notify; DROP TABLE temp.tau_domain_event_queue"
    );
    installEventSchema(db, events);
    const { afterDatabaseCommit } = await import("../../main/modules/database-replication/driver");
    await new Promise<void>(resolve => db.transaction(() => afterDatabaseCommit(db, resolve))());
    const count = db.prepare("SELECT total_changes()").pluck();
    const before = count.get();
    await store.reconcileRemote();
    expect(count.get()).toBe(BigInt(before as bigint) + 300n);
    expect(
      db
        .prepare(`SELECT count(DISTINCT json_extract(payload,'$.id')) FROM temp.tau_domain_event_queue
      WHERE json_extract(payload,'$.origin')='sync'`)
        .pluck()
        .get()
    ).toBe(300n);
    expect(
      db
        .prepare("SELECT count(*) FROM home_panel_layout WHERE panel_id LIKE 'incoming-%'")
        .pluck()
        .get()
    ).toBe(300n);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(notices).toHaveLength(1);
    await store.reconcileRemote();
    expect(notices).toHaveLength(1);
    store.write(db => db.exec("UPDATE home_panel_layout SET update_time=2 WHERE panel_id='local'"));
    expect(store.localSequence()).toBe("2");
    sender.write(db =>
      db.exec("UPDATE home_panel_layout SET hidden=1 WHERE panel_id LIKE 'incoming-%'")
    );
    for (const frame of sender.frames()) await store.receive(frame);
    afterCommit = true;
    await expect(store.reconcileRemote()).rejects.toThrow("REPLICA_PLAN_STALE");
    expect(notices).toHaveLength(2);
    expect(db.prepare("SELECT count(*) FROM home_panel_layout WHERE hidden=1").pluck().get()).toBe(
      300n
    );
    expect(() => store.write(db => db.exec("DELETE FROM home_panel_layout"))).toThrow(
      "REPLICA_VERIFICATION_PENDING"
    );
    afterCommit = false;
    await store.prepareWrite();
    expect(notices).toHaveLength(2);
    expect(db.prepare("SELECT count(*) FROM home_panel_layout").pluck().get()).toBe(301n);
  } finally {
    sender.close();
    await planner.drain();
    store.close();
  }
}, 30000);

it("首次基线交付后可在原连接继续捕获并由独立读线程接续", async ({ onTestFinished }) => {
  const {
    directory,
    prepareDesktopBaseline,
    desktopBackgroundPlan,
    desktopBackgroundVerification,
  } = await upgradeWorkers(onTestFinished);
  const file = join(directory, "first.db");
  const db = new Database(file);
  const driver = new ReplicaDriver({}, db);
  initializeReplicaMainSchema(db, "first");
  db.prepare("INSERT INTO library_identity VALUES(1,?,'base',NULL,1)").run(configuration.source);
  const { policies } = auditMainReplicationCatalog(readReplicationCatalog(db));
  const profile = await databaseProfile(db, { ...policies, ...replicaMetadataPolicies });
  const { signal } = new AbortController();
  const planner = desktopIncrementalPlanner(
    policies,
    signal,
    join(directory, "replica-incremental-worker.js")
  );
  const options: ReplicaStoreOptions = {
    ...desktopMainReplicaStoreOptions(policies),
    initialization: "create",
    incrementalPlanner: planner,
    onReconcileNeeded: () => undefined,
    backgroundPlan: desktopBackgroundPlan(policies, () => undefined, signal),
    backgroundVerification: desktopBackgroundVerification(
      { getPath: () => directory },
      policies,
      signal
    ),
  };
  const prepare = (installing: () => void, cancellation = signal) =>
    prepareDesktopBaseline(
      driver,
      {
        kind: "baseline",
        configuration,
        profileHash: profile.hash,
        policies,
        previousProfiles: [],
      },
      () => undefined,
      installing,
      cancellation,
      options
    );
  try {
    const abort = new AbortController();
    await expect(prepare(() => abort.abort(), abort.signal)).rejects.toThrow();
    expect(db.prepare("SELECT 1 FROM replica_state").get()).toBeUndefined();
    await expect(
      prepare(() => {
        db.exec("INSERT INTO home_panel_layout VALUES('before-install',0,0,1)");
      })
    ).rejects.toThrow("REPLICA_PLAN_STALE");
    expect(db.prepare("SELECT 1 FROM replica_state").get()).toBeUndefined();
    expect(
      db
        .prepare("SELECT panel_id FROM home_panel_layout WHERE panel_id='before-install'")
        .pluck()
        .get()
    ).toBe("before-install");
    const changes = db.prepare("SELECT total_changes()").pluck();
    const before = changes.get();
    const preparedBaseline = await prepare(() => undefined);
    expect(changes.get()).toBe(before);
    if (!("verifiedBaseline" in preparedBaseline)) throw new Error("未隔离基线安装");
    const store = await ReplicaStore.open(
      driver,
      configuration,
      policies,
      undefined,
      undefined,
      desktopReplicaCodecs,
      { ...options, initialization: "resume" }
    );
    try {
      await store.prepareOpening(
        () => Promise.resolve(),
        undefined,
        preparedBaseline.verifiedBaseline
      );
      await store.warmIncrementalPlanner();
      store.write(db => db.exec("INSERT INTO home_panel_layout VALUES('after-baseline',0,0,1)"));
      await store.reconcileRemote();
      expect(store.localSequence()).toBe("1");
      const position = store.preparePeerHorizon();
      store.write(db => db.exec("INSERT INTO home_panel_layout VALUES('after-observation',1,0,1)"));
      await expect(position).rejects.toThrow("REPLICA_PLAN_STALE");
      await store.reconcileRemote();
      await store.preparePeerHorizon();
      expect(store.peerPosition()).toMatchObject({
        applied: { [configuration.actor]: "2" },
        settled: true,
      });
      expect(
        db
          .prepare("SELECT panel_id FROM home_panel_layout WHERE panel_id='after-baseline'")
          .pluck()
          .get()
      ).toBe("after-baseline");
      expect(store.frames().length).toBeGreaterThan(0);
    } finally {
      await planner.drain();
      store.close();
    }
  } finally {
    if (db.open) driver.close();
  }
}, 30000);

async function seedInbox(file: string, history = 1) {
  const db = new Database(file);
  initializeReplicaMainSchema(db, "bench");
  db.prepare("INSERT INTO library_identity VALUES(1,?,'base',NULL,1)").run(configuration.source);
  db.exec("INSERT INTO todo_group(id,title,create_time,update_time) VALUES(1,'first',1,1)");
  const seed = await open(db);
  const ref = seed.logicalRows().find(row => row.ref.table === "todo_group")?.ref;
  if (!ref) throw new Error("缺少基线行");
  const profile = seed.profile.hash;
  const frame = (n: number, title = "item" + n, dependencies = n === 1 ? [] : ["phone#1"]) =>
    encodeReplicaEvent({
      ...configuration,
      protocol: 1,
      profile,
      actor: "phone",
      id: "phone#" + n,
      sequence: String(n),
      clock: String(n),
      dependencies,
      mutations: [
        {
          kind: "update",
          row: ref,
          fields: { title: { kind: "values", values: [sqlValue(title)] } },
        },
      ],
    });
  try {
    await seed.receive(
      wrapReplicaPublicationFrame(frame(1), canonicalJson({ id: "old", events: ["phone#1"] })),
      1
    );
    for (let i = 2; i <= history; i++) await seed.receive(frame(i), 1);
    seed.reconcile();
  } finally {
    seed.close();
  }
  return frame;
}

it("重放裁决未变化时只确认本轮核对过的待处理收件", async ({ onTestFinished }) => {
  const workers = await upgradeWorkers(onTestFinished);
  const file = join(workers.directory, "redelivery.db");
  await seedInbox(file);
  const db = new Database(file);
  db.exec("UPDATE replica_inbox SET status='received' WHERE event_id='phone#1'");
  db.exec(
    "INSERT INTO replica_inbox(encoding_id,payload,status) VALUES('unresolved',x'00','received')"
  );
  const before = db.prepare("SELECT * FROM replica_applications").all();
  db.close();
  const source = await receiptConnection(file, workers, () => ({
    onReconcileNeeded: () => undefined,
  }))();
  try {
    await source.store.prepareOpening(yieldTask);
    const read = source.store.driver.db;
    expect(
      read.prepare("SELECT status FROM replica_inbox WHERE event_id='phone#1'").pluck().get()
    ).toBe("known");
    expect(
      read.prepare("SELECT status FROM replica_inbox WHERE event_id IS NULL").pluck().get()
    ).toBe("received");
    expect(read.prepare("SELECT * FROM replica_applications").all()).toEqual(before);
    expect(read.prepare("SELECT title FROM todo_group").pluck().get()).toBe("item1");
  } finally {
    await source.close();
  }
}, 30000);

// 大批收件移交隔离连接时曾丢失增量判定，即使待收件回执命中也会重放已结算的发布组。
it.for([0, 65536])(
  "待收件回执重开后，大批顺序追加只处理新事件且与原基线重放一致（末帧增加 %i 字节）",
  { timeout: 30000 },
  async (extraBytes, { onTestFinished }) => {
    const workers = await upgradeWorkers(onTestFinished);
    const file = join(workers.directory, "pending-batch.db");
    const frame = await seedInbox(file);
    const trace: ReplicaDiagnosticEvent[] = [];
    const connect = receiptConnection(file, workers, () => ({
      diagnostics: new ReplicaDiagnostics(configuration, e => trace.push(e)),
      onReconcileNeeded: () => undefined,
    }));
    const source = await connect();
    const incoming = 257;
    const lastTitle = "item" + (incoming + 1) + "x".repeat(extraBytes);
    try {
      await source.store.prepareOpening(yieldTask);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let syncing = true;
      const pending = workers.desktopImageCheckpoints(
        source.store,
        source.activation.signal,
        () => syncing
      );
      const batch = source.store.receiveBatch;
      if (!batch) throw new Error("桌面主库未启用批量收件");
      for (let first = 2; first <= incoming; first += 16) {
        const frames = Array.from({ length: Math.min(16, incoming + 1 - first) }, (_, i) =>
          frame(first + i)
        );
        expect(await batch(frames, 1)).toEqual(frames.map(() => "known"));
      }
      vi.runOnlyPendingTimers();
      expect(trace.some(e => e.reason === "receipt-busy")).toBe(true);
      syncing = false;
      pending.syncFinished();
      vi.advanceTimersByTime(0);
      // 后台正在核验时又收到最后一条，过期回执不能发布，补签须覆盖最后一条。
      expect(await source.store.receive(frame(incoming + 1, lastTitle), 1)).toBe("known");
      await pending.drain();
      // 增页可在工作线程读取前被发现，页数不变时由原连接在发布前拒绝。
      const saves = trace.filter(e => e.step === "receipt-save");
      expect(
        saves.some(
          e =>
            e.reason === "receipt-stale" ||
            (e.reason === "receipt-error" && e.errorCode === "REPLICA_PLAN_STALE")
        )
      ).toBe(true);
      expect(
        saves.filter(e => e.reason === "receipt-saved" || e.reason === "receipt-facts")
      ).toEqual([]);
      vi.runOnlyPendingTimers();
      await pending.drain();
    } finally {
      source.activation.abort();
      vi.useRealTimers();
      await source.close(false);
    }
    trace.length = 0;
    const cold = await connect();
    try {
      await cold.store.prepareOpening(yieldTask);
      expect(trace.some(e => e.step === "receipt-read" && e.reason === "receipt-facts")).toBe(true);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const settled = workers.desktopImageCheckpoints(
        cold.store,
        cold.activation.signal,
        () => false
      );
      await cold.store.reconcileRemote();
      expect(cold.store.replayDiagnostics).toMatchObject({ mode: "append", events: incoming });
      expect(trace.some(e => e.step === "replay" && e.mode === "full")).toBe(false);
      expect(
        cold.store.driver.db.prepare("SELECT title FROM todo_group WHERE id=1").pluck().get()
      ).toBe(lastTitle);
      expect(cold.store.backlog().waiting).toBe(false);
      vi.advanceTimersByTime(0);
      await settled.drain();
    } finally {
      cold.activation.abort();
      vi.useRealTimers();
      await cold.close(false);
    }
    trace.length = 0;
    const reopened = await connect();
    try {
      await reopened.store.prepareOpening(yieldTask);
      expect(trace.some(e => e.step === "receipt-read" && e.reason === "receipt-hit")).toBe(true);
      expect(reopened.store.replayDiagnostics.events).toBe(0);
    } finally {
      await reopened.close(false);
    }
    const full = await open(new Database(file), { initialization: "resume" });
    try {
      full.assertOriginalReplay();
      expect(full.replayDiagnostics.events).toBe(incoming + 1);
      expect(full.driver.db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      full.close();
    }
  }
);

// 组的末成员晚于依赖其首成员的事务，后者要在第二轮应用。新收件仍可能排到它之前。
it("隔离安装重排的发布组后，下一笔顺序收件仍按完整历史裁决", async ({ onTestFinished }) => {
  const workers = await upgradeWorkers(onTestFinished);
  const file = join(workers.directory, "reordered.db");
  const frame = await seedInbox(file);
  const connect = receiptConnection(file, workers, () => ({ onReconcileNeeded: () => undefined }));
  const target = await connect();
  const { store } = target;
  const db = store.driver.db;
  try {
    await store.prepareOpening(yieldTask);
    const group = canonicalJson({ id: "paired", events: ["phone#2", "phone#4"] });
    const frames = [
      wrapReplicaPublicationFrame(frame(2), group),
      frame(3, "dependent", ["phone#2"]),
      wrapReplicaPublicationFrame(frame(4, "x".repeat(600 * 1024)), group),
    ];
    for (const item of frames) expect(await store.receive(item, 1)).toBe("known");
    const before = db.pragma("data_version", { simple: true });
    await store.reconcileRemote();
    expect(db.pragma("data_version", { simple: true })).not.toBe(before);
    expect(store.outcomes()).toContainEqual(
      expect.objectContaining({ event: "phone#3", status: "applied" })
    );
    expect(await store.receive(frame(5), 1)).toBe("known");
    await store.reconcileRemote();
    expect(db.prepare("SELECT title FROM todo_group WHERE id=1").pluck().get()).toBe("item5");
    expect(store.replayDiagnostics.mode).toBe("full");
  } finally {
    await target.close(false);
  }
}, 30000);

// 迟到事件已证明与旧后缀无关，但交接大结果时曾丢失重判资格，隔离线程改为重放整库。
it("已核验的迟到更新超出交接预算时在独立连接重新判定范围并安装", async ({ onTestFinished }) => {
  const workers = await upgradeWorkers(onTestFinished);
  const file = join(workers.directory, "late.db");
  const image = await projectImage(1, 0, 0, db => {
    db.exec("INSERT INTO plugin_kv VALUES('sample','position','start',1)");
    return open(db);
  });
  writeFileSync(file, image);
  let interrupt = false;
  const connect = receiptConnection(file, workers, () => ({
    onReconcileNeeded: () => undefined,
    diagnostics: new ReplicaDiagnostics(configuration, event => {
      if (interrupt && event.step === "plan-snapshot") {
        interrupt = false;
        store.write(db => db.exec("INSERT INTO home_panel_layout VALUES('newer',1,0,1)"));
      }
    }),
  }));
  const target = await connect();
  const other = new Database(":memory:");
  initializeReplicaMainSchema(other, "bench");
  const sender = await open(other, {}, target.store.checkpoint());
  const { store } = target;
  const db = store.driver.db;
  try {
    await store.prepareOpening(yieldTask);
    const value = "x".repeat(600 * 1024);
    sender.write(db => db.prepare("UPDATE plugin_kv SET value=?,update_time=2").run(value));
    for (let i = 0; i < 40; i++)
      store.write(db =>
        db.prepare("INSERT INTO home_panel_layout VALUES(?,?,0,1)").run("local-" + i, i)
      );
    const incoming = sender.frames();
    for (const frame of incoming) expect(await store.receive(frame)).toBe("known");
    interrupt = true;
    await expect(store.reconcileRemote()).rejects.toThrow("REPLICA_PLAN_STALE");
    expect(db.prepare("SELECT value FROM plugin_kv").pluck().get()).toBe("start");
    expect(
      db.prepare("SELECT count(*) FROM replica_inbox WHERE status='received'").pluck().get()
    ).toBe(BigInt(incoming.length));
    const before = db.pragma("data_version", { simple: true });
    await store.reconcileRemote();
    expect(db.pragma("data_version", { simple: true })).not.toBe(before);
    expect(
      db.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='newer'").pluck().get()
    ).toBe(1n);
    expect(db.prepare("SELECT value FROM plugin_kv").pluck().get()).toBe(value);
    expect(store.replayDiagnostics).toMatchObject({ mode: "window", events: incoming.length });
  } finally {
    sender.close();
    await target.close(false);
  }
  const full = await open(new Database(file), { initialization: "resume", eventWindow: false });
  try {
    full.assertOriginalReplay();
    expect(full.driver.db.pragma("foreign_key_check")).toEqual([]);
  } finally {
    full.close();
  }
}, 30000);

it("同一已结算映像一次读取可分别核验两个作用域，待收件回执不携带历史提示", async ({
  onTestFinished,
}) => {
  const workers = await upgradeWorkers(onTestFinished);
  const file = join(workers.directory, "dual.db");
  await seedInbox(file);
  const trace: ReplicaDiagnosticEvent[] = [];
  const day = "2026-12-21";
  const connect = receiptConnection(file, workers, () => ({
    verificationScope: () => day,
    diagnostics: new ReplicaDiagnostics(configuration, event => trace.push(event)),
    onReconcileNeeded: () => undefined,
  }));
  const first = await connect();
  const scope = (pending: boolean) =>
    replicaImageScope(configuration, first.store.profile.hash, 1, true, pending);
  try {
    await first.store.prepareOpening(yieldTask);
    trace.length = 0;
    await first.store.saveVerifiedImage();
    expect(trace.filter(e => e.step === "fact-receipt")).toHaveLength(1);
  } finally {
    await first.close(false);
  }
  const reader = new ReplicaDriver(
    { verificationHost: { getPath: () => workers.directory } },
    file
  );
  try {
    const evidence: ReplicaImageEvidence = {};
    expect(reader.verifiedImage?.(scope(true), day, "read", evidence)).toBe(true);
    expect(evidence.tail).toBeUndefined();
    expect(evidence.admissionReads).toBeUndefined();
    const pending = join(
      workers.directory,
      "replica-verification",
      bytesHash(Buffer.from(scope(true)))
    );
    for (const suffix of ["", ".advance"]) writeFileSync(pending + suffix, "{");
    expect(reader.verifiedImage?.(scope(true), day, "read")).toBe(false);
    expect(reader.verifiedImage?.(scope(false), day, "read")).toBe(true);
  } finally {
    reader.close();
  }
}, 30000);

async function receiveInbox(store: ReplicaStore, frames: Uint8Array[]) {
  if (frames.length === 1) return [await store.receive(frames[0], 1)];
  if (!store.receiveBatch) throw new Error("桌面主库未启用批量收件");
  return store.receiveBatch(frames, 1);
}

// 仅在独占的临时库中用外层事务模拟提交前取页，正式收件不持有这条证明链。
function trackInbox(store: ReplicaStore, directory: string, day: string) {
  const db = store.driver.db;
  const scope = replicaImageScope(configuration, store.profile.hash, 1, true, true);
  const file = join(directory, "replica-verification", bytesHash(Buffer.from(scope)));
  let stamp = store.driver.stamp();
  const chain = db.transaction(() => {
    const base = prepareReplicaImage({ getPath: () => directory }, db, scope, day, "read");
    if (!base?.hashes || store.driver.stamp() !== stamp) throw new Error("缺少稳定的事实映像");
    expect(base.finish(readReplicaImageDigest(db, base, () => undefined))).toBe(true);
    return base.track();
  })();
  if (!chain) throw new Error("无法跟踪 WAL 变化页");
  return async (frames: Uint8Array[], rollback = false) => {
    const start = performance.now();
    db.exec("BEGIN IMMEDIATE");
    try {
      if (store.driver.stamp() !== stamp || !chain.valid()) throw new Error("收件基线已改变");
      const statuses = await receiveInbox(store, frames);
      const proofStart = performance.now();
      const staged = chain.commits.stage((buffer, size) => pendingReplicaPages(db, buffer, size));
      const stageMs = performance.now() - proofStart;
      if (!staged?.durable) throw new Error("未取得完整收件页证明");
      if (rollback) db.exec("ROLLBACK");
      else {
        db.exec("COMMIT");
        staged.confirm();
      }
      stamp = store.driver.stamp();
      const writeMs = performance.now() - start;
      const slot = db
        .prepare("SELECT substr(value,1,1) FROM schema_meta WHERE key='replica:commit-pages'")
        .pluck()
        .get();
      const bytes = rollback ? 0 : statSync(file + ".commits-" + slot).size;
      return { statuses, writeMs, stageMs, pages: staged.pages, bytes };
    } finally {
      if (db.inTransaction) db.exec("ROLLBACK");
    }
  };
}

it.runIf(process.env.TAU_RECEIVE_PAGES === "1").for([1, 16])(
  "待收件的 WAL 页证明只能接续本机事实，回滚和外部改写不能越过原件核验（每批 %i 条）",
  { timeout: 30000 },
  async (width, { onTestFinished }) => {
    const workers = await upgradeWorkers(onTestFinished);
    const file = join(workers.directory, "receive-pages.db");
    const frame = await seedInbox(file);
    const trace: ReplicaDiagnosticEvent[] = [];
    const day = "2026-12-21";
    const host = { getPath: () => workers.directory };
    const connect = receiptConnection(file, workers, () => ({
      verificationScope: () => day,
      diagnostics: new ReplicaDiagnostics(configuration, e => trace.push(e)),
      onReconcileNeeded: () => undefined,
    }));
    const first = await connect();
    const { store } = first;
    const db = store.driver.db;
    const committed = 3 * width;
    const scope = replicaImageScope(configuration, store.profile.hash, 1, true, false);
    const pages: number[] = [];
    try {
      await store.prepareOpening(yieldTask);
      await store.saveVerifiedImage();
      expect(trace.some(e => e.reason === "receipt-saved")).toBe(true);
      const receive = trackInbox(store, workers.directory, day);
      for (let i = 0; i < 4; i++) {
        const frames = Array.from({ length: width }, (_, j) => frame(2 + i * width + j));
        const saved = await receive(frames, i === 3);
        expect(saved.statuses).toEqual(frames.map(() => "known"));
        if (i < 3) pages.push(saved.pages);
      }
      expect(
        db.prepare("SELECT count(*) FROM replica_events WHERE actor='phone'").pluck().get()
      ).toBe(BigInt(committed + 1));
      const ordinary = prepareReplicaImage(host, db, scope, day, "read");
      if (!ordinary) throw new Error("缺少普通回执对照");
      expect(ordinary.finish(readReplicaImageDigest(db, ordinary, () => undefined))).toBe(false);
    } finally {
      await first.close(false);
    }
    const changed = join(workers.directory, "changed.db");
    copyFileSync(file, changed);
    const outside = new Database(changed);
    try {
      outside.exec("UPDATE todo_group SET title='external' WHERE id=1");
    } finally {
      outside.close();
    }
    const rejected = await connect(changed);
    try {
      await expect(rejected.store.prepareOpening(yieldTask)).rejects.toThrow(
        /REPLICA_UNTRACKED_WRITE/
      );
      expect(trace.some(e => e.reason === "receipt-image-changed")).toBe(true);
    } finally {
      await rejected.close(false);
    }
    trace.length = 0;
    const next = await connect();
    const title = () =>
      next.store.driver.db.prepare("SELECT title FROM todo_group WHERE id=1").pluck().get();
    try {
      await next.store.prepareOpening(yieldTask);
      expect(
        trace.some(e => e.step === "receipt-read" && e.reason === "receipt-facts" && e.count === 3)
      ).toBe(true);
      expect(next.store.backlog().waiting).toBe(true);
      expect(title()).toBe("item1");
      expect(next.store.outcomes().map(o => o.event)).toEqual(["phone#1"]);
      await next.store.reconcileRemote();
      expect(next.store.replayDiagnostics).toMatchObject({ mode: "append", events: committed });
      expect(trace.some(e => e.step === "replay" && e.mode === "full")).toBe(false);
      expect(title()).toBe("item" + (committed + 1));
      expect(next.store.backlog().waiting).toBe(false);
      console.info("RECEIVE_PAGES", { pages, events: next.store.replayDiagnostics.events });
    } finally {
      await next.close(false);
    }
    const full = await open(new Database(file), { initialization: "resume" });
    try {
      full.assertOriginalReplay();
      expect(full.replayDiagnostics.events).toBe(committed + 1);
      expect(full.driver.db.pragma("foreign_key_check")).toEqual([]);
      expect(full.driver.db.prepare("SELECT count(*) FROM replica_outbox").pluck().get()).toBe(0n);
    } finally {
      full.close();
    }
  }
);

it.runIf(process.env.TAU_RECEIVE_BATCH_BENCH === "1")(
  "离线对比批量收件、后台补签和随批 WAL 页证明的写入与恢复成本",
  async ({ onTestFinished }) => {
    const workers = await upgradeWorkers(onTestFinished);
    const day = "2026-12-21";
    const history = 3000;
    const seed = join(workers.directory, "seed.db");
    const frame = await seedInbox(seed, history);
    const incoming = Array.from({ length: 48 }, (_, i) => frame(history + 1 + i));
    const trace: ReplicaDiagnosticEvent[] = [];
    const options = () => ({
      verificationScope: () => day,
      diagnostics: new ReplicaDiagnostics(configuration, e => trace.push(e)),
      onReconcileNeeded: () => undefined,
    });
    const original = await receiptConnection(seed, workers, options)();
    const expected: Uint8Array[] = [];
    try {
      await original.store.prepareOpening(yieldTask);
      expected.push(...original.store.frames(), ...incoming);
    } finally {
      await original.close();
    }
    const cases = [
      [1, "none"],
      [16, "none"],
      [1, "wal"],
      [16, "wal"],
      [16, "background"],
    ] as const;
    const results = [];
    for (let round = 0; round < cases.length; round++) {
      for (const [width, proof] of [...cases.slice(round), ...cases.slice(0, round)]) {
        const directory = join(workers.directory, [round, width, proof].join("-"));
        mkdirSync(directory);
        const file = join(directory, "trial.db");
        copyFileSync(seed, file);
        cpSync(
          join(workers.directory, "replica-verification"),
          join(directory, "replica-verification"),
          { recursive: true }
        );
        const connect = receiptConnection(file, workers, options, directory);
        trace.length = 0;
        const first = await connect();
        const sample = {
          round,
          width,
          proof,
          setupMs: 0,
          writeMs: 0,
          stageMs: 0,
          saves: 0,
          pages: 0,
          bytes: 0,
          backgroundMs: 0,
        };
        try {
          await first.store.prepareOpening(yieldTask);
          expect(trace.some(e => e.step === "receipt-read" && e.reason === "receipt-hit")).toBe(
            true
          );
          const setup = performance.now();
          const receive = proof === "wal" ? trackInbox(first.store, directory, day) : undefined;
          if (receive) sample.setupMs = performance.now() - setup;
          for (let i = 0; i < incoming.length; i += width) {
            const batch = incoming.slice(i, i + width);
            const start = performance.now();
            const staged = receive ? await receive(batch) : undefined;
            const statuses = staged?.statuses ?? (await receiveInbox(first.store, batch));
            sample.writeMs += staged?.writeMs ?? performance.now() - start;
            if (staged) {
              sample.stageMs += staged.stageMs;
              sample.pages += staged.pages;
              sample.bytes += staged.bytes;
              sample.saves++;
            }
            expect(statuses).toEqual(batch.map(() => "known"));
          }
          if (proof === "background") {
            const start = performance.now();
            await first.store.saveVerifiedImage();
            sample.backgroundMs = performance.now() - start;
            expect(trace.some(e => e.step === "receipt-save" && e.reason === "receipt-facts")).toBe(
              true
            );
          }
        } finally {
          await first.close(false);
        }
        trace.length = 0;
        const start = performance.now();
        const cold = await connect();
        try {
          await cold.store.prepareOpening(yieldTask);
          const openMs = performance.now() - start;
          const opening = cold.store.replayDiagnostics;
          if (proof !== "none") await cold.store.reconcileRemote();
          const readyMs = performance.now() - start;
          const replay = cold.store.replayDiagnostics;
          const receipt = trace.find(e => e.step === "receipt-read");
          results.push({ ...sample, openMs, readyMs, mode: replay.mode, events: replay.events });
          if (proof === "none") {
            expect(receipt?.reason).toBe("receipt-image-changed");
            expect(opening).toMatchObject({ mode: "full", events: history + incoming.length });
          } else {
            expect(receipt?.reason).toBe("receipt-facts");
            if (proof === "wal") expect(receipt?.count).toBe(sample.saves);
            expect(replay).toMatchObject({ mode: "append", events: incoming.length });
            expect(trace.some(e => e.step === "replay" && e.mode === "full")).toBe(false);
          }
          expect(cold.store.backlog().waiting).toBe(false);
          const db = cold.store.driver.db;
          expect(db.prepare("SELECT title FROM todo_group WHERE id=1").pluck().get()).toBe(
            "item" + (history + incoming.length)
          );
          expect(db.prepare("SELECT count(*) FROM replica_outbox").pluck().get()).toBe(0n);
          expect(db.pragma("foreign_key_check")).toEqual([]);
        } finally {
          await cold.close(false);
        }
        const full = await open(new Database(file), { initialization: "resume" });
        try {
          full.assertOriginalReplay();
          expect(full.replayDiagnostics.events).toBe(history + incoming.length);
          expectSameFrames(full, expected);
          expect(full.peerPosition()).toMatchObject({
            settled: true,
            applied: { phone: String(history + incoming.length) },
          });
          expect(
            full.driver.db
              .prepare("SELECT count(*) FROM replica_inbox WHERE status='known'")
              .pluck()
              .get()
          ).toBe(BigInt(history + incoming.length));
        } finally {
          full.close();
        }
      }
    }
    const output = resolve("output/replica-performance");
    mkdirSync(output, { recursive: true });
    const report = {
      history,
      incoming: incoming.length,
      dbBytes: statSync(seed).size,
      platform: platform(),
      arch: arch(),
      node: process.version,
      results,
    };
    writeFileSync(join(output, "receive-batch.json"), JSON.stringify(report, null, 2));
    console.info("RECEIVE_BATCH", JSON.stringify(report));
  },
  180000
);

// 关库前的同步推送已入收件箱，后台合并被退出取消，曾导致下次开库阻塞在整库核验和回放。
it("收件后退出可先打开并编辑本机数据，未合并的收件由后台继续安装", async ({ onTestFinished }) => {
  const workers = await upgradeWorkers(onTestFinished);
  const file = join(workers.directory, "pending.db");
  writeFileSync(file, await projectImage(4));
  const events: ReplicaDiagnosticEvent[] = [];
  const scheduled: ((store: ReplicaStore) => Promise<void>)[] = [];
  let day = "2026-12-20";
  const connect = receiptConnection(file, workers, () => ({
    verificationScope: () => day,
    diagnostics: new ReplicaDiagnostics(configuration, event => events.push(event)),
    onReconcileNeeded: () => {
      scheduled.push(store => store.reconcileRemote());
    },
  }));
  const first = await connect();
  try {
    await first.store.prepareOpening(yieldTask);
    await first.store.saveVerifiedImage();
    const other = new Database(":memory:");
    initializeReplicaMainSchema(other, "bench");
    const sender = await open(other, {}, first.store.checkpoint());
    try {
      sender.write(db => db.exec("INSERT INTO home_panel_layout VALUES('remote',1,0,1)"));
      for (const frame of sender.frames()) expect(await first.store.receive(frame)).toBe("known");
    } finally {
      sender.close();
    }
    expect(first.store.backlog().waiting).toBe(true);
  } finally {
    first.activation.abort();
    await first.close();
  }
  // 收件状态相同，但另一个连接改过本机业务行，不能凭待合并回执放行。
  const modified = join(workers.directory, "modified.db");
  copyFileSync(file, modified);
  const other = new Database(modified);
  try {
    other.exec("UPDATE project SET title='outside' WHERE id=1");
  } finally {
    other.close();
  }
  const changed = await connect(modified);
  day = "2026-12-21";
  try {
    await expect(changed.store.prepareOpening(yieldTask)).rejects.toThrow(
      /REPLICA_UNTRACKED_WRITE/
    );
  } finally {
    await changed.close(false);
  }
  events.length = 0;
  scheduled.length = 0;
  const reopened = await connect();
  day = "2026-12-19";
  try {
    const { store } = reopened;
    const panels = () =>
      store.driver.db
        .prepare("SELECT panel_id FROM home_panel_layout ORDER BY panel_id")
        .pluck()
        .all();
    await store.prepareOpening(yieldTask);
    const resume = scheduled.shift();
    await store.prepareWrite();
    store.write(db => db.exec("INSERT INTO home_panel_layout VALUES('local',2,0,1)"));
    expect(panels()).toEqual(["local"]);
    expect(store.backlog().waiting).toBe(true);
    expect(events.some(event => event.step === "fact-audit" || event.step === "replay")).toBe(
      false
    );
    await resume?.(store);
    expect(panels()).toEqual(["local", "remote"]);
    expect(store.backlog().waiting).toBe(false);
  } finally {
    await reopened.close();
  }
}, 30000);

it("关库与重开的页核验只在隔离线程执行，水位变化拒用旧回执，救援写入仍保留事件", async ({
  onTestFinished,
}) => {
  const workers = await upgradeWorkers(onTestFinished);
  const file = join(workers.directory, "receipt.db");
  writeFileSync(file, await projectImage(4));
  const reader = new Database(file, { readonly: true }).defaultSafeIntegers(true);
  try {
    const { policies } = auditMainReplicationCatalog(readReplicationCatalog(reader));
    const profile = await databaseProfile(reader, { ...policies, ...replicaMetadataPolicies });
    const binding = new ReplicaIdentities(reader).binding("contents", [sqlValue(1n)]);
    if (!binding) throw new Error("正文测试身份缺失");
    let reads = 0;
    const policy = createContentPublicationPolicy((db, id) => {
      reads++;
      return ContentDocumentStateTable.read(db, id);
    })(reader, profile, desktopReplicaCodecs);
    const ready = reader.transaction(() => policy.ready(referenceKey(binding.ref)));
    expect(ready()).toBe(true);
    const before = reads;
    expect(before).toBeGreaterThan(0);
    expect(ready()).toBe(true);
    expect(reads).toBe(before);
    // 外写不更新 state_hash 时也不能沿用以前核准的正文。
    const writer = new Database(file);
    try {
      const state = writer
        .prepare("SELECT state FROM content_document_states WHERE content_id=1")
        .pluck()
        .get();
      const update = writer.prepare(
        "UPDATE content_document_states SET state=? WHERE content_id=1"
      );
      const writable = createContentPublicationPolicy((db, id) => {
        reads++;
        return ContentDocumentStateTable.read(db, id);
      })(writer.defaultSafeIntegers(true), profile, desktopReplicaCodecs);
      const committed = () => writer.prepare("SELECT total_changes()").pluck().get() as bigint;
      const checkWriter = writer.transaction((stamp: bigint) =>
        writable.ready(referenceKey(binding.ref), stamp)
      );
      expect(checkWriter(committed())).toBe(true);
      const warm = reads;
      expect(checkWriter(committed())).toBe(true);
      expect(reads).toBe(warm);
      update.run(Buffer.from([1]));
      expect(ready).toThrow();
      // total_changes 在回滚后不倒退。事务内修复的有效正文不能替原来的损坏字节背书。
      const stamp = committed();
      expect(() =>
        writer.transaction(() => {
          update.run(state);
          expect(writable.ready(referenceKey(binding.ref), stamp)).toBe(true);
          throw new Error("rollback-content");
        })()
      ).toThrow("rollback-content");
      expect(() => checkWriter(committed())).toThrow();
      update.run(state);
      expect(ready()).toBe(true);
    } finally {
      writer.close();
    }
  } finally {
    reader.close();
  }
  const events: ReplicaDiagnosticEvent[] = [];
  let race = false;
  let day = "2026-12-16";
  const connect = receiptConnection(file, workers, db => ({
    verificationScope: () => day,
    onReconcileNeeded: () => undefined,
    diagnostics: new ReplicaDiagnostics(configuration, event => {
      events.push({ threadId, ...event });
      if (race && event.step === "fact-receipt") {
        race = false;
        db.exec("INSERT INTO schema_meta VALUES('interleaved','1',0)");
      }
    }),
  }));
  const cold = await connect();
  try {
    await cold.store.prepareOpening(yieldTask);
    cold.store.write(db => RandomWalkTable.markSeen(db, { kind: "project-item", id: 2 }));
    await cold.store.reconcileRemote();
    // 跨午夜后已经刷新了周期任务，关库曾因开库日期不同而漏存回执。
    day = "2026-12-17";
    await cold.store.refreshProjections();
    // 同步在收件协调之后才发布并确认设备水位，紧接着退出仍应能复用核验结果。
    await cold.store.preparePeerHorizon();
    const watermark = cold.store.preparePeerWatermark({ schemaRevision: 1, now: 1 });
    cold.store.confirmPeer(bytesHash(watermark));
    // 真机补拉时，设备水位回送可能是退出前最后一笔元数据写入。
    expect(cold.store.receivePeer(watermark)).toBe("known");
    cold.store.confirmTransfer({
      binding: bytesHash(watermark),
      cursor: "confirmed",
      frameCursor: (await cold.store.framesPage()).cursor,
      maintenance: false,
    });
  } finally {
    await cold.close();
  }
  const audits = () =>
    events.filter(event => event.step === "fact-audit" && event.action === "start");
  const images = () => events.filter(event => event.step === "fact-receipt");
  expect(audits().length).toBeGreaterThan(0);
  expect(images().some(event => (event.count ?? 0) > 0)).toBe(true);
  // 异常退出时主回执可能截断。实际映像未变才能从已保存的证明恢复，后面的并发写入仍须拒绝。
  const receipts = join(workers.directory, "replica-verification");
  const primary = bytesHash(
    Buffer.from(replicaImageScope(configuration, cold.store.profile.hash, 1, true))
  );
  writeFileSync(join(receipts, primary), "{");
  events.length = 0;
  const warm = await connect();
  day = "2026-12-18";
  try {
    await warm.store.prepareOpening(yieldTask);
    expect(audits()).toEqual([]);
    expect(warm.store.transferReceipt()?.cursor).toBe("confirmed");
    expect(images().some(event => (event.count ?? 0) > 0)).toBe(true);
    // 没有周期规则生效时数据库水位不变，但下次开库也不应重复刷新同一天。
    day = "2026-12-19";
    await warm.store.refreshProjections();
    await warm.store.saveVerifiedImage();
    expect(events.at(-1)).toMatchObject({ step: "receipt-save", reason: "receipt-saved" });
    await warm.store.warmIncrementalPlanner();
    warm.store.write(db => ProjectTable.recordOpen(db, 1, 2));
    // 模拟证明落盘失败。重开必须仍能由上一笔已提交的证明恢复，不能留下这笔业务写入。
    const offline = join(workers.directory, "offline");
    renameSync(receipts, offline);
    try {
      expect(() => warm.store.write(db => ProjectTable.recordOpen(db, 1, 3))).toThrow(/ENOENT/);
    } finally {
      renameSync(offline, receipts);
    }
    expect(audits()).toEqual([]);
    expect(events.some(event => event.step === "replay" && event.mode === "full")).toBe(false);
  } finally {
    await warm.close(false);
  }
  // 连续保存后未执行关库签发，重开时只能在核对已提交的页差后复用旧证明。
  const resumed = await connect();
  try {
    await resumed.store.prepareOpening(yieldTask);
    expect(
      resumed.store.driver.db
        .prepare("SELECT last_open_item_id FROM project WHERE id=1")
        .pluck()
        .get()
    ).toBe(2n);
    expect(audits()).toEqual([]);
    expect(events.some(event => event.reason === "receipt-resumed")).toBe(true);
    await resumed.store.writeBatch(db =>
      db.exec("UPDATE project_item SET update_time=123 WHERE id=2")
    );
  } finally {
    await resumed.close(false);
  }
  const batch = await connect();
  try {
    await batch.store.prepareOpening(yieldTask);
    expect(
      batch.store.driver.db.prepare("SELECT update_time FROM project_item WHERE id=2").pluck().get()
    ).toBe(123n);
    expect(audits()).toEqual([]);
    expect(events.some(event => event.step === "replay" && event.mode === "full")).toBe(false);
    // 已保存的正文仍须经过原有的发布屏障，不能由恢复回执替它发出。
    expect((await batch.store.flushPublicationsRemote()).pending).toBe(false);
    await batch.store.reconcileRemote();
  } finally {
    await batch.close();
  }
  race = true;
  const changed = await connect();
  try {
    await changed.store.prepareOpening(yieldTask);
    expect(race).toBe(false);
    expect(audits().length).toBeGreaterThan(0);
    const beforeAudit = audits().length;
    await Promise.all([changed.store.prepareLocalCapture(), changed.store.prepareLocalCapture()]);
    expect(audits().length - beforeAudit).toBe(1);
    const before = changed.store.localSequence();
    let calls = 0;
    const edit = (db: Database.Database) => {
      calls++;
      ProjectTable.recordOpen(db, 1, 3);
    };
    const other = new Database(file);
    try {
      other.exec("UPDATE schema_meta SET value='2' WHERE key='interleaved'");
      expect(() => changed.store.write(edit)).toThrow("REPLICA_VERIFICATION_PENDING");
      expect(calls).toBe(0);
      await changed.store.prepareWrite();
      changed.store.write(edit);
      expect(calls).toBe(1);
      await changed.store.resumeLocalCapture();
      // 收件协调与当日刷新之间另一连接抢先提交，须重新验算后才能刷新。
      await changed.store.reconcileRemote();
      other.exec("UPDATE schema_meta SET value='3' WHERE key='interleaved'");
      await changed.store.saveVerifiedImage();
      expect(events.at(-1)).toMatchObject({
        step: "receipt-save",
        action: "skip",
        reason: "external-commit",
      });
      const previous = audits().length;
      await changed.store.refreshProjections();
      expect(audits().length).toBeGreaterThan(previous);
    } finally {
      other.close();
    }
    expect(BigInt(changed.store.localSequence())).toBe(BigInt(before) + 1n);
    const store = changed.store;
    const visit = configuration.actor + "#" + store.localSequence();
    const beforePublication = store.frames();
    store.write(db => db.exec("UPDATE project_item SET update_time=4 WHERE id=4"));
    const item = configuration.actor + "#" + store.localSequence();
    const inflight = store.flushPublicationsRemote();
    store.write(db =>
      db.exec(
        "INSERT INTO content_document_intents(intent_id,content_id,base_hash,kind,payload) VALUES('editing',4,'','title','{}')"
      )
    );
    expect((await inflight).pending).toBe(true);
    expect((await store.flushPublicationsRemote()).waiting).toContain(item);
    const expectNext = (previous: readonly Uint8Array[], id: string, table: string) => {
      const frames = store.frames();
      expect(frames).toHaveLength(previous.length + 1);
      previous.forEach((bytes, index) => expect(Buffer.compare(bytes, frames[index])).toBe(0));
      const next = readReplicaPublicationFrame(
        frames[previous.length],
        store.profile,
        store.limits
      );
      expect(next).toMatchObject({
        group: { events: [id] },
        event: { id, mutations: [{ kind: "update", row: { table } }] },
      });
      return { frames, dependencies: next?.event.dependencies };
    };
    // 项目浏览记录是本次正文修改的前置，正文尚未就绪时只允许它单独发出。
    const published = expectNext(beforePublication, visit, "project");
    expect(
      events.some(
        event =>
          event.action === "publication" &&
          event.reason === "document" &&
          typeof event.threadId === "number" &&
          event.threadId !== threadId
      )
    ).toBe(true);
    store.write(db => db.exec("DELETE FROM content_document_intents WHERE intent_id='editing'"));
    expect((await store.flushPublicationsRemote()).pending).toBe(false);
    expect(expectNext(published.frames, item, "project_item").dependencies).toContain(visit);
    expect(changed.store.driver.db.pragma("foreign_key_check")).toEqual([]);
  } finally {
    await changed.close();
  }
  const cancelled = await connect();
  try {
    const capture = cancelled.store.prepareLocalCapture();
    cancelled.activation.abort();
    await expect(capture).rejects.toThrow();
    const before = cancelled.store.localSequence();
    expect(() => cancelled.store.write(db => ProjectTable.recordOpen(db, 1, 5))).toThrow();
    expect(cancelled.store.localSequence()).toBe(before);
  } finally {
    await cancelled.close();
  }
  for (const event of [
    ...events.filter(event => event.step === "fact-mirror"),
    ...audits(),
    ...images(),
    ...events.filter(event => event.step === "replay" && event.mode === "full"),
  ]) {
    expect(event.threadId).not.toBe(threadId);
  }
}, 30000);

it("外部提交只改本机元数据时可续接，控制记录变化和并发业务改写仍须重验", async ({
  onTestFinished,
}) => {
  const { directory, desktopBackgroundPlan, desktopBackgroundVerification } =
    await upgradeWorkers(onTestFinished);
  const file = join(directory, "external.db");
  writeFileSync(file, await projectImage(8));
  const db = new Database(file);
  db.pragma("journal_mode=WAL");
  const other = new Database(file);
  const { policies } = auditMainReplicationCatalog(readReplicationCatalog(db));
  const { signal } = new AbortController();
  const planner = desktopIncrementalPlanner(
    policies,
    signal,
    join(directory, "replica-incremental-worker.js")
  );
  let race = false,
    audits = 0;
  const store = await open(db, {
    initialization: "resume",
    onReconcileNeeded: () => undefined,
    backgroundPlan: desktopBackgroundPlan(policies, () => undefined, signal),
    incrementalPlanner: planner,
    backgroundVerification: desktopBackgroundVerification(
      { getPath: () => directory },
      policies,
      signal
    ),
    diagnostics: new ReplicaDiagnostics(configuration, event => {
      if (event.step === "fact-audit" && event.action === "start") audits++;
      if (race && event.step === "fact-receipt") {
        race = false;
        other.exec("UPDATE project SET title='outside' WHERE id=1");
      }
    }),
  });
  try {
    await store.prepareOpening(yieldTask);
    await store.warmIncrementalPlanner();
    store.write(db => ProjectTable.recordOpen(db, 1, 2));
    const frames = store.frames();
    const initial = audits;
    other.exec("INSERT INTO schema_meta VALUES('local-hint','v1',0)");
    await store.prepareWrite();
    expect(audits).toBe(initial);
    expectSameFrames(store, frames);
    // 与前一笔受管浏览写入共用页，不能因为该页已有脏页记录就放过外部改写。
    const title = db.prepare("SELECT title FROM project WHERE id=1").pluck().get();
    other.transaction(() => {
      other.exec("UPDATE schema_meta SET value='local' WHERE key='local-hint'");
      other.exec("UPDATE project SET title='mixed' WHERE id=1");
    })();
    await expect(store.prepareWrite()).rejects.toThrow(/REPLICA_UNTRACKED_WRITE/);
    expect(db.prepare("SELECT title FROM project WHERE id=1").pluck().get()).toBe("mixed");
    expectSameFrames(store, frames);
    other.prepare("UPDATE project SET title=? WHERE id=1").run(title);
    await store.prepareWrite();
    await store.warmIncrementalPlanner();
    const beforeControl = audits;
    other.exec("UPDATE schema_meta SET updated_at=updated_at+1 WHERE key='local_generation'");
    await store.prepareWrite();
    expect(audits).toBeGreaterThan(beforeControl);
    await store.warmIncrementalPlanner();
    const sequence = store.localSequence();
    other.exec("UPDATE schema_meta SET value='v2' WHERE key='local-hint'");
    race = true;
    await expect(store.prepareWrite()).rejects.toThrow(/REPLICA_UNTRACKED_WRITE/);
    expect(race).toBe(false);
    expect(store.localSequence()).toBe(sequence);
    expect(db.prepare("SELECT title FROM project WHERE id=1").pluck().get()).toBe("outside");
    expectSameFrames(store, frames);
  } finally {
    other.close();
    await planner.drain();
    store.close();
  }
}, 30000);

function summarize(values: number[]) {
  const sorted = values.slice().sort((a, b) => a - b);
  if (!sorted.length) throw new Error("缺少测量样本");
  const percentile = (p: number) => Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(2));
  return { count: sorted.length, p50: percentile(0.5), p95: percentile(0.95), max: percentile(1) };
}

// 预算只在独立运行的发布评测中生效。先限制无关行访问，避免硬件变快掩盖全库扫描。
it.runIf(process.env.TAU_PROJECT_PUBLICATION_BENCH === "1")(
  "大知识库浏览成本有界，外部提交后全量核验不占用主线程",
  async ({ onTestFinished }) => {
    const { directory, desktopBackgroundPlan, desktopBackgroundVerification } =
      await upgradeWorkers(onTestFinished);
    const results = [];
    const browseBudgetMs = 100;
    for (const [size, extraRows] of [
      [16, 0],
      [160, 0],
      [160, 72053],
    ] as const) {
      const file = join(directory, size + "-" + extraRows + ".db");
      const seedStart = performance.now();
      writeFileSync(file, await projectImage(size, extraRows));
      const seedMs = Math.round(performance.now() - seedStart);
      const db = new Database(file);
      // 内存库序列化后落盘默认使用回滚日志，测量前恢复桌面主库的 WAL 模式。
      expect(db.pragma("journal_mode=WAL", { simple: true })).toBe("wal");
      const { policies } = auditMainReplicationCatalog(readReplicationCatalog(db));
      const events: ReplicaDiagnosticEvent[] = [];
      const { signal } = new AbortController();
      const planner = desktopIncrementalPlanner(
        policies,
        signal,
        join(directory, "replica-incremental-worker.js")
      );
      const handoffs: {
        physicalBytes: number;
        rows: number;
        bindings: number;
        outcomes: number;
        checks: number;
      }[] = [];
      const plan = desktopBackgroundPlan(policies, () => undefined, signal);
      const store = await open(db, {
        initialization: "resume",
        diagnostics: new ReplicaDiagnostics(configuration, event =>
          events.push({ threadId, ...event })
        ),
        async backgroundPlan(...args) {
          const next = await plan(...args);
          if ("installed" in next) return next;
          const { prepared, admissions } = next.result;
          handoffs.push({
            physicalBytes: prepared.changeset.byteLength,
            rows: prepared.plan.rows.length,
            bindings: prepared.bindings.length,
            outcomes: prepared.plan.outcomes.length,
            checks: admissions?.checks.size ?? 0,
          });
          return next;
        },
        incrementalPlanner: planner,
        backgroundVerification: desktopBackgroundVerification(
          { getPath: () => file + ".data" },
          policies,
          signal
        ),
        onReconcileNeeded: () => undefined,
      });
      try {
        const start = performance.now();
        const stages = new Set<string>();
        await store.prepareOpening(yieldTask, progress => {
          if ((progress.completed ?? 0) > 0) stages.add(progress.stage);
        });
        expect(stages.has("scanning") && stages.has("applying")).toBe(true);
        const openMs = Math.round(performance.now() - start);
        const facts = Number(db.prepare("SELECT count(*) FROM replica_rows").pluck().get());
        const eventCount = Number(db.prepare("SELECT count(*) FROM replica_events").pluck().get());
        if (extraRows) {
          expect(facts).toBeGreaterThanOrEqual(72695);
          expect(eventCount).toBeGreaterThanOrEqual(442);
        }
        await store.warmIncrementalPlanner();
        const proxy = managedReplicaDatabase(store);
        const project: number[] = [],
          walk: number[] = [],
          publication: number[] = [],
          wait: number[] = [],
          stall: number[] = [];
        let maxRows = 0,
          maxChecks = 0;
        const measurements = events.length;
        const slowWrites = [];
        let pageChecks = 0;
        for (let i = 0; i < 12; i++) {
          const firstEvent = events.length;
          const before = performance.now();
          if (i % 2) RandomWalkTable.markSeen(proxy, { kind: "project-item", id: i + 1 });
          else ProjectTable.recordOpen(proxy, 1, i + 1);
          const elapsedMs = performance.now() - before;
          (i % 2 ? walk : project).push(elapsedMs);
          if (elapsedMs >= browseBudgetMs)
            slowWrites.push({
              operation: i % 2 ? "walk" : "project",
              elapsedMs,
              events: events.slice(firstEvent),
            });
        }
        for (const event of events.slice(measurements)) {
          if (event.action !== "transaction" || event.role !== "source") continue;
          if (
            event.observedRows === undefined ||
            event.checkedScopes === undefined ||
            event.publicationMs === undefined
          )
            throw new Error("缺少发布范围或耗时诊断");
          expect(event.fullOwnerScans).toBe(0);
          expect(event.referenceScans).toBe(0);
          expect(event.decodedEvents).toBe(0);
          expect(event.decodedRows).toBeLessThanOrEqual(12);
          maxRows = Math.max(maxRows, event.observedRows);
          maxChecks = Math.max(maxChecks, event.checkedScopes);
          publication.push(event.publicationMs);
        }
        expect(publication.length).toBe(project.length + walk.length);
        const original = store.frames();
        for (let i = 0; i < (extraRows ? 1 : 3); i++) {
          const other = new Database(file);
          try {
            other
              .prepare(
                "INSERT OR REPLACE INTO schema_meta(key,value,updated_at) VALUES('bench-key',?,0)"
              )
              .run(String(i));
          } finally {
            other.close();
          }
          const started = performance.now();
          const prior = events.length;
          let previous = started,
            longest = 0;
          const tick = () => {
            const now = performance.now();
            longest = Math.max(longest, now - previous);
            previous = now;
          };
          const timer = setInterval(tick, 5);
          try {
            const probe = () => db.prepare("SELECT 1").get();
            await Promise.all([
              prepareDatabaseCommand(proxy, probe),
              prepareDatabaseCommand(proxy, probe),
            ]);
            executeDatabaseCommand(proxy, probe);
          } finally {
            tick();
            clearInterval(timer);
          }
          wait.push(performance.now() - started);
          stall.push(longest);
          const recovery = events.slice(prior);
          if (
            recovery.some(
              event =>
                event.step === "write-verification" &&
                event.state === "complete" &&
                event.outcome === "applied"
            )
          ) {
            expect(
              recovery.some(
                event =>
                  event.step === "fact-receipt" &&
                  event.threadId !== threadId &&
                  (event.count ?? 0) > 0
              )
            ).toBe(true);
            pageChecks++;
          } else {
            expect(
              recovery.some(event => event.step === "fact-audit" && event.action === "start")
            ).toBe(true);
          }
        }
        expectSameFrames(store, original);
        expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
        expect(db.pragma("foreign_key_check")).toEqual([]);
        expect(db.prepare("SELECT event_id FROM replica_publication_pending").all()).toEqual([]);
        expect(
          db.prepare("SELECT event_id FROM replica_applications WHERE status!='applied'").all()
        ).toEqual([]);
        const recoveries = events
          .slice(measurements)
          .filter(
            event =>
              event.step === "write-verification" &&
              event.reason === "external-commit" &&
              event.outcome === "applied"
          ).length;
        await planner.drain();
        await store.saveVerifiedImage();
        const images = events.filter(event => event.step === "fact-receipt");
        expect(images.some(event => (event.count ?? 0) > 0)).toBe(true);
        const audits = events.filter(
          event => event.step === "fact-audit" && event.action === "start"
        );
        const replays = events.filter(event => event.step === "replay" && event.mode === "full");
        const foreground = [...audits, ...replays, ...images].filter(
          event => event.threadId === threadId
        ).length;
        const workers = new Set(audits.map(event => event.threadId));
        results.push({
          size,
          facts,
          eventCount,
          handoffs,
          seedMs,
          openMs,
          project: summarize(project),
          walk: summarize(walk),
          publication: summarize(publication),
          slowWrites,
          maxRows,
          maxChecks,
          wait: summarize(wait),
          stall: summarize(stall),
          recoveries,
          pageChecks,
          foreground,
          imagePages: images.reduce((sum, event) => sum + (event.count ?? 0), 0),
          audits: audits.length,
          workers: workers.size,
          replays: replays.length,
        });
      } finally {
        await planner.drain();
        store.close();
      }
    }
    const report = {
      createdAt: new Date().toISOString(),
      node: process.version,
      platform: platform(),
      arch: arch(),
      cores: cpus().length,
      results,
    };
    const output = resolve("output/replica-performance");
    mkdirSync(output, { recursive: true });
    writeFileSync(join(output, "latest.json"), JSON.stringify(report, null, 2));
    console.log("同步发布基准（毫秒）", JSON.stringify(report));
    for (const sample of results) {
      expect(sample.openMs).toBeLessThan(15000);
      expect(sample.wait.max).toBeLessThan(15000);
      expect(sample.maxChecks).toBe(0);
      expect(sample.maxRows).toBeLessThanOrEqual(2);
      expect(sample.foreground).toBe(0);
      expect(sample.handoffs.length).toBeGreaterThan(0);
      for (const handoff of sample.handoffs)
        expect(handoff).toEqual({ physicalBytes: 0, rows: 0, bindings: 0, outcomes: 0, checks: 0 });
      expect(sample.workers).toBeGreaterThan(0);
      expect(sample.audits + sample.pageChecks).toBeGreaterThanOrEqual(sample.recoveries + 1);
      expect(sample.replays).toBeGreaterThan(0);
      expect(sample.recoveries).toBe(sample.wait.count);
      expect(sample.project.p95).toBeLessThan(browseBudgetMs);
      expect(sample.walk.p95).toBeLessThan(browseBudgetMs);
      expect(sample.stall.max).toBeLessThan(500);
    }
  },
  240000
);
