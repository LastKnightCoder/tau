// @vitest-environment node
import { desktopContentMetrics } from "../../../shared/content-metrics";
import { archiveHash, fillArchive, measureReplay, replayMiB } from "./layout-replay-benchmark";
import { canonicalJson } from "@tau/db-schema/replication";
import { createHash, randomUUID } from "node:crypto";
import {
  businessSource,
  businessFiles,
  savePeer,
  registrationFor,
  digestRows,
} from "./business-layout";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import { ContentDocumentTable } from "../../main/modules/tables/content-document";
import {
  discardPreparations,
  fileDigest,
  prepareUpgradeDirectory,
  upgradeKey,
} from "../../main/modules/database-replication/pending-upgrade";
import { it, expect, vi } from "vitest";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { copyFileSync, writeFileSync, readFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import {
  recoverMainReplicaProfile,
  rememberCapturePolicies,
  rememberMainReplicaProfileStep,
} from "@tau/database-replication/main/profile-material";
import { mainReplicaCaptureTables } from "@tau/database-replication/main/storage";
import { sealLayout } from "../../main/modules/database-replication/capture-layout";
import { capture } from "./multigeneration-fixture";
import { ReplicaStore } from "@tau/database-replication/store";
import { requireMainReplicationPolicies } from "@tau/db-schema/main-replication";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { desktopMainReplicaStoreOptions } from "../../main/modules/database-replication/main-storage";
import { ensureMainSchema, initializeReplicaMainSchema } from "../../main/modules/main-schema";
import { upgradeWorkers } from "./activation-worker-fixture";
import { openUpgradeFixture } from "./deferred-upgrade-fixture";
import { seedOldUpgrade } from "./upgrade-seed";

vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, statfsSync: vi.fn(actual.statfsSync) };
});

it
  .runIf(process.env.TAU_DESKTOP_UPGRADE_CRASH === "1")
  .for([
    "schema-tx",
    "schema-saved",
    "capture-tx",
    "capture-saved",
    "upgrade-tx",
    "confirm-tx",
    "confirmed",
  ])(
  "在 %s 强制退出后仅恢复已提交的整笔数据，重试不复写历史",
  { timeout: 60000 },
  async (stage, { onTestFinished }) => {
    const workers = await upgradeWorkers(onTestFinished, true);
    const root = workers.directory;
    const file = join(root, "source.db");
    const registration = await seedOldUpgrade(file, 8, 3);
    writeFileSync(join(root, "test-registration.json"), JSON.stringify(registration));
    const events = (db: Database.Database) =>
      db.prepare("SELECT id,hex(payload) FROM replica_events ORDER BY sequence").all();
    const before = new Database(file, { readonly: true });
    const history = events(before);
    before.close();
    const result = spawnSync(process.execPath, [join(root, "upgrade-crash.js"), stage], {
      timeout: 35000,
      encoding: "utf8",
      env: { ...process.env, TMPDIR: root, TEMP: root, TMP: root },
    });
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status, result.stderr).not.toBe(0);
    if (process.platform !== "win32") expect(result.signal, result.stderr).toBe("SIGKILL");
    expect(readFileSync(join(root, "interrupted"), "utf8")).toBe(stage);
    const saved = ["capture-saved", "upgrade-tx", "confirm-tx", "confirmed"].includes(stage);
    const checkRows = (db: Database.Database) => {
      expect(
        Number(db.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='0'").pluck().get())
      ).toBe(saved ? 700 : 1);
      expect(
        Number(
          db
            .prepare("SELECT count(*) FROM home_panel_layout WHERE panel_id='saved' AND sort=9")
            .pluck()
            .get()
        )
      ).toBe(saved ? 1 : 0);
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(db.pragma("foreign_key_check")).toEqual([]);
    };
    const recovered = new Database(file);
    try {
      checkRows(recovered);
      expect(
        recovered
          .prepare("SELECT value FROM schema_meta WHERE key='main_schema_version'")
          .pluck()
          .get()
      ).toBe(stage === "schema-tx" ? "56" : String(SCHEMA_REVISION));
      const oldRules =
        recovered.prepare("SELECT profile_hash FROM replica_state").pluck().get() ===
        registration.profileHash;
      expect(oldRules).toBe(!["confirm-tx", "confirmed"].includes(stage));
      expect(recovered.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()).toBe(
        saved && stage !== "confirmed" ? 1 : 0
      );
      expect(events(recovered).length).toBe(history.length + Number(stage === "confirmed"));
    } finally {
      recovered.close();
    }
    const next = await openUpgradeFixture(file, registration, root, workers);
    try {
      await next.store.reconcileRemote();
      const final = events(next.db);
      expect(final.slice(0, history.length)).toEqual(history);
      expect(final.length).toBe(history.length + Number(saved));
      expect(next.queue.pending()).toBe(false);
      await next.store.reconcileRemote();
      expect(events(next.db)).toEqual(final);
      checkRows(next.db);
      next.store.assertOriginalReplay();
    } finally {
      next.close();
    }
  }
);

async function offlineSeed(
  file: string,
  workers: Awaited<ReturnType<typeof upgradeWorkers>>,
  pdf = false
) {
  const registration = await seedOldUpgrade(file, 12, 3);
  const driver = new ReplicaDriver({}, file);
  const { definition } = await recoverMainReplicaProfile(driver.db, registration.profileHash);
  if (!definition) throw new Error("升级前规则缺失");
  const { policies } = definition;
  const signal = new AbortController().signal;
  const original = await ReplicaStore.open(
    driver,
    { source: registration.sourceId, epoch: registration.epoch, actor: registration.actor },
    policies,
    undefined,
    undefined,
    desktopReplicaCodecs,
    {
      ...desktopMainReplicaStoreOptions(policies),
      initialization: "resume",
      backgroundPlan: workers.desktopBackgroundPlan(policies, () => undefined, signal),
    }
  );
  try {
    const queue = workers.desktopLocalCapture(original, registration.generation, policies, signal);
    original.write(db =>
      db.exec(
        "UPDATE home_panel_layout SET sort=31 WHERE panel_id='0'; DELETE FROM home_panel_layout WHERE panel_id='1'"
      )
    );
    original.write(db => db.exec("INSERT INTO home_panel_layout VALUES('offline',42,0,1)"));
    if (pdf)
      original.write(db =>
        db.exec(
          "INSERT INTO pdfs(id,create_time,update_time,is_local,remote_url,title) VALUES(1,1,1,0,'https://example.org/book.pdf','original')"
        )
      );
    expect(queue.pending()).toBe(true);
  } finally {
    original.close();
  }
  return registration;
}

function history(db: Database.Database) {
  return {
    state: db
      .prepare(
        "SELECT actor_id,epoch,source_id,profile_hash,revision,hex(checkpoint) FROM replica_state"
      )
      .get(),
    events: db.prepare("SELECT id,hex(payload) FROM replica_events ORDER BY id").all(),
    outbox: db.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").pluck().all(),
    batches: db
      .prepare(
        "SELECT id,transaction_id,payload_hash,part_count FROM replica_capture_batches ORDER BY id"
      )
      .all(),
    parts: db
      .prepare(
        "SELECT batch_id,part,sha256,hex(bytes) FROM replica_capture_parts ORDER BY batch_id,part"
      )
      .all(),
  };
}
function panels(db: Database.Database) {
  return db
    .prepare("SELECT panel_id,sort,hidden FROM home_panel_layout ORDER BY panel_id")
    .safeIntegers()
    .all();
}
function healthy(db: Database.Database) {
  expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
  expect(db.pragma("foreign_key_check")).toEqual([]);
}

it("回收同一进程号的孤立快照，提交后重开只清理本库本代的无锁目录", async ({ onTestFinished }) => {
  const base = fs.mkdtempSync(join(tmpdir(), "replica-workspace-"));
  const file = join(base, "main.db");
  const db = new Database(file);
  const other = new Database(join(base, "other.db"));
  onTestFinished(() => {
    if (db.open) db.close();
    other.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  for (const library of [db, other])
    library.exec("CREATE TABLE schema_meta(key TEXT PRIMARY KEY,value TEXT,updated_at INTEGER)");
  const generation = randomUUID();
  const id = randomUUID();
  const directory = (id: string) => join(base, "replica-upgrades", id);
  const root = directory(id);
  fs.mkdirSync(root, { recursive: true });
  const archive = join(root, "original.db");
  writeFileSync(archive, "original");
  const create = (workspace: string) => {
    const snapshot = fs.mkdtempSync(join(workspace, `planning-${process.pid}-`));
    writeFileSync(join(snapshot, "snapshot.db"), "snapshot");
    return snapshot;
  };
  db.prepare("INSERT INTO schema_meta VALUES(?,?,1)").run(
    upgradeKey,
    canonicalJson({ generation, id })
  );
  const abandonedSnapshot = async (
    workspace: string,
    library: Database.Database,
    owner: string
  ) => {
    const unlock = await prepareUpgradeDirectory(workspace, library, owner);
    try {
      return create(workspace);
    } finally {
      unlock();
    }
  };
  const orphan = await abandonedSnapshot(root, db, generation);
  await discardPreparations(db, base, generation, () => undefined);
  expect(readFileSync(join(orphan, "snapshot.db"), "utf8")).toBe("snapshot");
  const release = await prepareUpgradeDirectory(root, db, generation);
  let active: string;
  try {
    expect(fs.existsSync(orphan)).toBe(false);
    active = create(root);
    await expect(prepareUpgradeDirectory(root, db, generation)).rejects.toThrow(
      "REPLICA_CAPTURE_PENDING"
    );
    expect(readFileSync(archive, "utf8")).toBe("original");
    db.prepare("DELETE FROM schema_meta WHERE key=?").run(upgradeKey);
    await discardPreparations(db, base, generation, () => undefined);
    expect(readFileSync(join(active, "snapshot.db"), "utf8")).toBe("snapshot");
  } finally {
    // 模拟确认提交后、释放快照前进程退出，只有操作系统锁随进程释放。
    release();
  }
  const previous = directory(randomUUID());
  await abandonedSnapshot(previous, db, generation);
  const otherLibrary = await abandonedSnapshot(directory(randomUUID()), other, generation);
  const otherGeneration = await abandonedSnapshot(directory(randomUUID()), db, randomUUID());
  db.close();
  const moved = join(base, "moved", "main.db");
  fs.mkdirSync(join(base, "moved"));
  renameSync(file, moved);
  const reopened = new Database(moved, { fileMustExist: true });
  try {
    await expect(prepareUpgradeDirectory(root, reopened, generation)).rejects.toThrow(
      "REPLICA_UPGRADE_STALE"
    );
    await discardPreparations(reopened, base, generation, () => undefined);
    expect(readFileSync(join(active, "snapshot.db"), "utf8")).toBe("snapshot");
    expect(fs.existsSync(previous)).toBe(true);
    const unlock = await prepareUpgradeDirectory(root, reopened, generation, [file]);
    try {
      expect(readFileSync(archive, "utf8")).toBe("original");
      expect(fs.existsSync(active)).toBe(false);
    } finally {
      unlock();
    }
    await discardPreparations(reopened, base, generation, () => undefined, [file]);
    expect(fs.existsSync(root)).toBe(false);
    expect(fs.existsSync(previous)).toBe(false);
    for (const snapshot of [otherLibrary, otherGeneration])
      expect(readFileSync(join(snapshot, "snapshot.db"), "utf8")).toBe("snapshot");
  } finally {
    reopened.close();
  }
});

it("检查点发布失败且主库提交中断时，立即释放临时文件并允许重试", async ({ onTestFinished }) => {
  const workers = await upgradeWorkers(onTestFinished);
  const file = join(workers.directory, "checkpoint.db");
  const registration = await seedOldUpgrade(file, 12, 3);
  const session = await openUpgradeFixture(file, registration, workers.directory, workers);
  try {
    const { db, pending, store } = session;
    if (!pending) throw new Error("缺少升级标记");
    const original = history(db);
    // 同名目录让文件在写出之后发布失败。阻断最终事务，避免整目录清理掩盖残件。
    const targets = ["facts.json", "ready.changes"];
    for (const name of targets) fs.mkdirSync(join(pending.directory, name), { recursive: true });
    db.exec(`CREATE TEMP TRIGGER interrupt BEFORE DELETE ON main.schema_meta
      WHEN OLD.key='replica:pending-upgrade' BEGIN SELECT RAISE(ABORT,'interrupt commit'); END`);
    await expect(store.reconcileRemote()).rejects.toThrow("interrupt commit");
    expect(history(db)).toEqual(original);
    expect(
      fs
        .readdirSync(pending.directory)
        .filter(file => targets.some(name => file.startsWith(name + ".")))
    ).toEqual([]);
    db.exec("DROP TRIGGER interrupt");
    await store.reconcileRemote();
    expect(session.queue.pending()).toBe(false);
    expect(history(db).events).toEqual(original.events);
    store.assertOriginalReplay();
    healthy(db);
  } finally {
    session.close();
  }
}, 60000);

it("主库迁移提交前空间耗尽，重开仍是完整旧库，恢复空间后能接续旧编辑", async ({
  onTestFinished,
}) => {
  const workers = await upgradeWorkers(onTestFinished);
  const file = join(workers.directory, "full.db");
  const registration = await offlineSeed(file, workers);
  const snapshot = () => {
    const db = new Database(file);
    try {
      healthy(db);
      return {
        schema: db.prepare("SELECT type,name,sql FROM sqlite_schema ORDER BY type,name").all(),
        meta: db.prepare("SELECT * FROM schema_meta ORDER BY key").all(),
        rows: panels(db),
        history: history(db),
      };
    } finally {
      db.close();
    }
  };
  const before = snapshot();
  await expect(
    openUpgradeFixture(file, registration, workers.directory, workers, {}, (db, options) => {
      const pages = Number(db.pragma("page_count", { simple: true })) + 128;
      const size = Number(db.pragma("page_size", { simple: true }));
      db.pragma(`max_page_count=${pages}`);
      ensureMainSchema(db, {
        ...options,
        beforeCommit() {
          options?.beforeCommit?.();
          db.prepare("INSERT INTO schema_meta VALUES('fill',hex(zeroblob(?)),1)").run(pages * size);
        },
      });
    })
  ).rejects.toMatchObject({ code: "SQLITE_FULL" });
  expect(snapshot()).toEqual(before);
  const next = await openUpgradeFixture(file, registration, workers.directory, workers);
  try {
    await next.store.reconcileRemote();
    expect(panels(next.db)).toEqual(before.rows);
    expect(next.queue.pending()).toBe(false);
    next.store.assertOriginalReplay();
    healthy(next.db);
  } finally {
    next.close();
  }
}, 60000);

it("升级未完成时拒绝其他库、代次或设备的登记，换回原登记可继续且保留离线编辑", async ({
  onTestFinished,
}) => {
  const workers = await upgradeWorkers(onTestFinished);
  const file = join(workers.directory, "identity.db");
  const registration = await offlineSeed(file, workers);
  const session = await openUpgradeFixture(file, registration, workers.directory, workers);
  let before;
  let expected;
  try {
    session.store.write(db =>
      db.exec("UPDATE home_panel_layout SET sort=83 WHERE panel_id='offline'")
    );
    before = history(session.db);
    expected = panels(session.db);
  } finally {
    session.close();
  }
  for (const key of ["sourceId", "generation", "actor", "epoch", "profileHash"]) {
    const changed = { ...registration, [key]: "other" };
    await expect(openUpgradeFixture(file, changed, workers.directory, workers)).rejects.toThrow(
      /REPLICA_UPGRADE_STALE/
    );
  }
  const next = await openUpgradeFixture(file, registration, workers.directory, workers);
  try {
    expect(history(next.db)).toEqual(before);
    await next.store.reconcileRemote();
    expect(panels(next.db)).toEqual(expected);
    expect(next.queue.pending()).toBe(false);
    next.store.assertOriginalReplay();
    healthy(next.db);
  } finally {
    next.close();
  }
}, 60000);

it("旧副本丢失或损坏时保留两代编辑，补回原件后逆序和重复投递仍与第二端逐行一致", async ({
  onTestFinished,
}) => {
  const workers = await upgradeWorkers(onTestFinished);
  const file = join(workers.directory, "offline.db");
  const registration = await offlineSeed(file, workers);
  // 重现副本已落盘、结构事务尚未提交时中断，旁边还有无法归属的旧版副本。
  const interrupted = await openUpgradeFixture(file, registration, workers.directory, workers);
  const orphan = interrupted.pending?.directory;
  interrupted.close();
  if (!orphan) throw new Error("缺少待接管的副本");
  copyFileSync(join(orphan, "original.db"), file);
  const unowned = join(
    workers.directory,
    "replica-upgrades",
    "12345678-1234-4123-8123-123456789abc"
  );
  fs.mkdirSync(unowned);
  writeFileSync(join(unowned, "original.db"), "unowned");
  const session = await openUpgradeFixture(file, registration, workers.directory, workers);
  const { db, store, pending } = session;
  if (!pending) throw new Error("旧库未进入同步升级");
  const archive = join(pending.directory, "original.db");
  const saved = archive + ".safe";
  try {
    expect(fs.existsSync(orphan)).toBe(false);
    expect(readFileSync(join(unowned, "original.db"), "utf8")).toBe("unowned");
    renameSync(archive, saved);
    const before = history(db);
    await expect(store.reconcileRemote()).rejects.toThrow(/ENOENT/);
    expect(history(db)).toEqual(before);
    store.write(db =>
      db.exec(
        "UPDATE home_panel_layout SET sort=77 WHERE panel_id='0';INSERT INTO home_panel_layout VALUES('new',61,0,1)"
      )
    );
    const retained = history(db);
    writeFileSync(archive, Buffer.from("truncated"));
    await expect(store.reconcileRemote()).rejects.toThrow(/REPLICA_CAPTURE_CONFLICT/);
    expect(history(db)).toEqual(retained);
    expect(() => store.framesPage()).toThrow(/REPLICA_CAPTURE_PENDING/);
    copyFileSync(saved, archive);
    const expected = panels(db);
    await store.reconcileRemote();
    expect((await store.flushPublicationsRemote()).pending).toBe(false);
    expect(panels(db)).toEqual(expected);
    expect(session.queue.pending()).toBe(false);
    expect(db.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='0'").pluck().get()).toBe(
      77n
    );
    expect(db.prepare("SELECT 1 FROM home_panel_layout WHERE panel_id='1'").get()).toBeUndefined();
    expect(
      db.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='offline'").pluck().get()
    ).toBe(42n);
    expect(
      db.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='new'").pluck().get()
    ).toBe(61n);
    const receiver = new Database(":memory:");
    initializeReplicaMainSchema(receiver, "second");
    const policies = requireMainReplicationPolicies(readReplicationCatalog(receiver));
    const peer = await ReplicaStore.open(
      new ReplicaDriver({}, receiver),
      { ...store.configuration, actor: "second" },
      policies,
      store.checkpoint(),
      undefined,
      desktopReplicaCodecs,
      {
        ...desktopMainReplicaStoreOptions(policies),
        previousProfiles: store.previousProfiles,
        initialization: "create",
      }
    );
    try {
      const frames = store.frames();
      for (const frame of [...frames].reverse()) expect(await peer.receive(frame)).toBe("known");
      for (const frame of frames) expect(await peer.receive(frame)).toBe("known");
      peer.reconcile();
      expect(panels(receiver)).toEqual(expected);
      expect(history(receiver).events).toEqual(history(db).events);
      expect(peer.outcomes()).toEqual(store.outcomes());
      peer.assertOriginalReplay();
      store.assertOriginalReplay();
      healthy(receiver);
      healthy(db);
    } finally {
      peer.close();
    }
  } finally {
    session.close();
  }
}, 60000);

it("旧批次确认时发生写入故障，规则版本、原包和新旧队列一起回滚，重开不漏发也不重发", async ({
  onTestFinished,
}) => {
  const workers = await upgradeWorkers(onTestFinished);
  const file = join(workers.directory, "rollback.db");
  const registration = await offlineSeed(file, workers);
  const connect = () => openUpgradeFixture(file, registration, workers.directory, workers);
  const first = await connect();
  const { db, store } = first;
  store.write(db => db.exec("UPDATE home_panel_layout SET sort=55 WHERE panel_id='offline'"));
  const before = history(db);
  const expected = panels(db);
  try {
    db.exec(
      "CREATE TEMP TRIGGER reject_ack AFTER DELETE ON main.replica_capture_batches BEGIN SELECT RAISE(ABORT,'ack failed'); END"
    );
    await expect(store.reconcileRemote()).rejects.toThrow(/ack failed/);
    expect(history(db)).toEqual(before);
    expect(panels(db)).toEqual(expected);
    expect(first.queue.pending()).toBe(true);
    healthy(db);
  } finally {
    first.close();
  }
  const recovered = await connect();
  try {
    expect(history(recovered.db)).toEqual(before);
    await recovered.store.reconcileRemote();
    expect(recovered.queue.pending()).toBe(false);
    const after = history(recovered.db);
    expect(after.events).toEqual(expect.arrayContaining(before.events));
    expect(after.outbox).toEqual(expect.arrayContaining(before.outbox));
    expect(after.events.length).toBeGreaterThan(before.events.length);
    expect(panels(recovered.db)).toEqual(expected);
    await recovered.store.reconcileRemote();
    expect(history(recovered.db)).toEqual(after);
    recovered.store.assertOriginalReplay();
    healthy(recovered.db);
  } finally {
    recovered.close();
  }
}, 60000);

it("新队列分片损坏时升级停在提交前，离线继续保存，修复后保留最后一次修改", async ({
  onTestFinished,
}) => {
  const workers = await upgradeWorkers(onTestFinished);
  const file = join(workers.directory, "broken.db");
  const registration = await seedOldUpgrade(file, 12, 2);
  const session = await openUpgradeFixture(file, registration, workers.directory, workers);
  const { db, store } = session;
  try {
    const update = (n: number) =>
      store.write(db =>
        db.prepare("UPDATE home_panel_layout SET sort=? WHERE panel_id='0'").run(n)
      );
    update(81);
    const bytes = db.prepare("SELECT bytes FROM replica_capture_parts").pluck().get() as Buffer;
    db.exec("UPDATE replica_capture_parts SET bytes=zeroblob(length(bytes))");
    const before = history(db);
    await expect(store.reconcileRemote()).rejects.toThrow(/捕获分片/);
    expect(history(db)).toEqual(before);
    update(82);
    expect(db.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='0'").pluck().get()).toBe(
      82n
    );
    db.prepare(
      "UPDATE replica_capture_parts SET bytes=? WHERE batch_id=(SELECT min(id) FROM replica_capture_batches)"
    ).run(bytes);
    await store.reconcileRemote();
    expect(session.queue.pending()).toBe(false);
    expect(db.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='0'").pluck().get()).toBe(
      82n
    );
    store.assertOriginalReplay();
    healthy(db);
  } finally {
    session.close();
  }
}, 60000);

it("升级期间待收的远端事件与本机编辑都保留，正常合并后再次重开不重复应用", async ({
  onTestFinished,
}) => {
  const workers = await upgradeWorkers(onTestFinished);
  const file = join(workers.directory, "inbox.db");
  const registration = await seedOldUpgrade(file, 8, 3, true);
  const connect = () => openUpgradeFixture(file, registration, workers.directory, workers);
  let expected;
  const first = await connect();
  try {
    const { db, store } = first;
    expect(
      db.prepare("SELECT 1 FROM home_panel_layout WHERE panel_id='incoming'").get()
    ).toBeUndefined();
    first.store.write(db => db.exec("UPDATE home_panel_layout SET sort=938 WHERE panel_id='0'"));
    await store.reconcileRemote();
    expect(
      db.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='incoming'").pluck().get()
    ).toBe(7n);
    expect(db.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='0'").pluck().get()).toBe(
      938n
    );
    expected = panels(db);
    store.assertOriginalReplay();
    healthy(db);
  } finally {
    first.close();
  }
  const next = await connect();
  try {
    await next.store.reconcileRemote();
    expect(panels(next.db)).toEqual(expected);
    expect(next.queue.pending()).toBe(false);
  } finally {
    next.close();
  }
}, 60000);

it.for(["旧版刚提交结构", "旧版已有编辑"])(
  "%s时接管未完成升级，重开和旧转换重试均不覆盖原件",
  { timeout: 60000 },
  async (stage, { onTestFinished }) => {
    const empty = stage === "旧版刚提交结构";
    const workers = await upgradeWorkers(onTestFinished);
    const file = join(workers.directory, "successive.db");
    const registration = await offlineSeed(file, workers, !empty);
    const original = new Database(file).defaultSafeIntegers(true);
    const { sourceId, generation, epoch, actor, profileHash: from } = registration;
    const recoveredArchive = join(workers.directory, "recovered.db");
    if (empty) await original.backup(recoveredArchive);
    const marker = canonicalJson({
      id: randomUUID(),
      sourceId,
      generation,
      epoch,
      actor,
      from,
      revision: SCHEMA_REVISION - 1,
      through: empty ? "2" : "1",
      archive: empty
        ? createHash("sha256").update(readFileSync(recoveredArchive)).digest("hex")
        : "b".repeat(64),
    });
    original
      .prepare("UPDATE schema_meta SET value=? WHERE key='main_schema_version'")
      .run(String(SCHEMA_REVISION - 1));
    original.prepare("INSERT INTO schema_meta VALUES(?,?,1)").run(upgradeKey, marker);
    if (empty) original.exec("DELETE FROM replica_capture_state");
    const before = history(original);
    original.close();
    const open = () => openUpgradeFixture(file, registration, workers.directory, workers);
    if (!empty) {
      await expect(
        openUpgradeFixture(file, registration, workers.directory, workers, {}, (db, options) => {
          ensureMainSchema(db, {
            ...options,
            beforeCommit() {
              db.exec("UPDATE pdfs SET page_count=12,title='changed' WHERE id=1");
              options?.beforeCommit?.();
            },
          });
        })
      ).rejects.toThrow(/REPLICA_UPGRADE_STALE/);
    }
    const session = await openUpgradeFixture(
      file,
      registration,
      workers.directory,
      workers,
      {},
      (db, options) => {
        ensureMainSchema(db, {
          ...options,
          beforeCommit() {
            if (!empty) db.exec("UPDATE pdfs SET page_count=12 WHERE id=1");
            db.exec(
              "INSERT INTO todo_recurrence_projection_state(todo_item_id,todo_created_at) VALUES(98765,123)"
            );
            options?.beforeCommit?.();
          },
        });
      }
    );
    try {
      expect(
        session.db
          .prepare(
            "SELECT todo_created_at FROM todo_recurrence_projection_state WHERE todo_item_id=98765"
          )
          .pluck()
          .get()
      ).toBe(123n);
      if (!empty)
        expect(session.db.prepare("SELECT page_count,title FROM pdfs WHERE id=1").get()).toEqual({
          page_count: 12n,
          title: "original",
        });
      const layout = session.pending?.boundary.layout;
      const material = session.db
        .prepare("SELECT value FROM schema_meta WHERE key=?")
        .pluck()
        .get("replica:capture-layout:" + layout) as string;
      expect(JSON.parse(material).marker).toBe(marker);
      expect(history(session.db)).toEqual(before);
      await expect(session.store.reconcileRemote()).rejects.toThrow("REPLICA_UPGRADE_PENDING");
      session.store.write(db =>
        db.exec("UPDATE home_panel_layout SET sort=87 WHERE panel_id='offline'")
      );
      const raw = session.db
        .prepare("SELECT configuration FROM replica_capture_batches ORDER BY id DESC LIMIT 1")
        .pluck()
        .get() as string;
      expect(JSON.parse(raw).writeLayout.id).toBe(layout);
    } finally {
      session.close();
    }
    const next = await open();
    try {
      expect(
        next.db.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='offline'").pluck().get()
      ).toBe(87n);
      const prior = history(next.db);
      next.db.exec(
        "CREATE TEMP TRIGGER fail_head BEFORE UPDATE ON main.replica_capture_state BEGIN SELECT RAISE(ABORT,'head fault'); END"
      );
      expect(() =>
        next.store.write(db =>
          db.exec("UPDATE home_panel_layout SET sort=88 WHERE panel_id='offline'")
        )
      ).toThrow("head fault");
      expect(history(next.db)).toEqual(prior);
      expect(
        next.db.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='offline'").pluck().get()
      ).toBe(87n);
      next.db.exec("DROP TRIGGER fail_head");
      next.store.write(db =>
        db.exec("UPDATE home_panel_layout SET sort=89 WHERE panel_id='offline'")
      );
      const final = history(next.db);
      expect(final.batches.slice(0, before.batches.length)).toEqual(before.batches);
      expect(final.parts.slice(0, before.parts.length)).toEqual(before.parts);
      expect(final.events).toEqual(before.events);
      if (empty && next.pending) {
        copyFileSync(recoveredArchive, join(next.pending.directory, "original.db"));
        await next.store.reconcileRemote();
        expect(next.queue.pending()).toBe(false);
        expect(history(next.db).events).toEqual(expect.arrayContaining(before.events));
        next.store.assertOriginalReplay();
      }
      healthy(next.db);
    } finally {
      next.close();
    }
  }
);

it.for(["复制前", "复制途中"])(
  "%s空间不足时保留原件并允许新编辑，恢复空间后逐段确认",
  { timeout: 60000 },
  async (stage, { onTestFinished }) => {
    const workers = await upgradeWorkers(onTestFinished);
    const file = join(workers.directory, "constrained.db");
    const registration = await offlineSeed(file, workers);
    const space = fs.statfsSync(workers.directory, { bigint: true });
    if (stage === "复制途中") vi.mocked(fs.statfsSync).mockReturnValueOnce(space);
    vi.mocked(fs.statfsSync).mockReturnValueOnce({ ...space, bavail: 0n });
    const session = await openUpgradeFixture(file, registration, workers.directory, workers);
    try {
      const { store, db, pending } = session;
      if (!pending) throw new Error("未保留升级边界");
      expect(fs.existsSync(join(pending.directory, "original.db"))).toBe(false);
      const before = history(db);
      store.write(db => db.exec("UPDATE home_panel_layout SET sort=77 WHERE panel_id='offline'"));
      expect(history(db).batches.length).toBeGreaterThan(before.batches.length);
      await store.reconcileRemote();
      expect(session.queue.pending()).toBe(false);
      expect(
        db.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='offline'").pluck().get()
      ).toBe(77n);
      store.assertOriginalReplay();
      healthy(db);
    } finally {
      session.close();
    }
  }
);

it("已确认的旧段在重开后不重发，规划期间追加的编辑仍可接续", async ({ onTestFinished }) => {
  const workers = await upgradeWorkers(onTestFinished);
  const file = join(workers.directory, "continue-layout.db");
  const registration = await offlineSeed(file, workers);
  vi.mocked(fs.statfsSync).mockReturnValueOnce({
    ...fs.statfsSync(workers.directory, { bigint: true }),
    bavail: 0n,
  });
  const session = await openUpgradeFixture(file, registration, workers.directory, workers);
  let confirmed;
  try {
    const { db, store } = session;
    store.write(db => db.exec("UPDATE home_panel_layout SET sort=80 WHERE panel_id='offline'"));
    db.exec(
      "CREATE TEMP TRIGGER interrupt_switch BEFORE UPDATE OF value ON main.schema_meta WHEN NEW.key='replica:pending-upgrade' BEGIN SELECT RAISE(ABORT,'interrupt switch'); END"
    );
    await expect(store.reconcileRemote()).rejects.toThrow("interrupt switch");
    confirmed = history(db);
    expect(confirmed.batches).toHaveLength(1);
    const last = db
      .prepare(
        "SELECT json_extract(value,'$.last') FROM schema_meta WHERE key='replica:layout-prefix'"
      )
      .pluck()
      .get();
    expect(BigInt(String(last))).toBeLessThan(BigInt((confirmed.batches[0] as { id: bigint }).id));
    store.write(db => db.exec("UPDATE home_panel_layout SET sort=81 WHERE panel_id='offline'"));
  } finally {
    session.close();
  }
  let appended = false;
  const next = await openUpgradeFixture(file, registration, workers.directory, workers, {
    async current() {
      if (
        next.db.prepare("SELECT profile_hash FROM replica_state").pluck().get() ===
          next.store.profile.hash &&
        !appended &&
        next.queue.pending()
      ) {
        appended = true;
        next.store.write(db =>
          db.exec("UPDATE home_panel_layout SET sort=82 WHERE panel_id='offline'")
        );
      }
    },
  });
  try {
    const paused = history(next.db);
    // 后台宿主由 CommonJS 入口加载，磁盘读数来自原生模块。
    const native = createRequire(import.meta.url)("node:fs") as typeof fs;
    const space = native.statfsSync(workers.directory, { bigint: true });
    const disk = vi.spyOn(native, "statfsSync").mockReturnValue({ ...space, bavail: 0n });
    try {
      await expect(next.store.reconcileRemote()).rejects.toThrow("REPLICA_STORAGE_FULL");
    } finally {
      disk.mockRestore();
    }
    expect(history(next.db)).toEqual(paused);
    next.store.write(db =>
      db.exec("UPDATE home_panel_layout SET sort=83 WHERE panel_id='offline'")
    );
    await next.store.reconcileRemote();
    expect(next.queue.pending()).toBe(false);
    expect(
      next.db.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='offline'").pluck().get()
    ).toBe(82n);
    const after = history(next.db);
    expect(after.events).toEqual(expect.arrayContaining(confirmed.events));
    expect(after.batches).toEqual([]);
    expect(
      next.db
        .prepare(
          "SELECT key FROM schema_meta WHERE key GLOB 'replica:capture-layout:*' OR key='replica:layout-prefix'"
        )
        .all()
    ).toEqual([]);
    next.store.assertOriginalReplay();
    healthy(next.db);
  } finally {
    next.close();
  }
}, 60000);

it.runIf(replayMiB > 0).for(["steady", "crash"])(
  "大库分代回放 %s 期间允许追加，确认和清理均可恢复",
  { timeout: 900000 },
  async (mode, { onTestFinished }) => {
    const workers = await upgradeWorkers(onTestFinished, mode === "crash");
    const root = workers.directory;
    const file = join(root, "source.db");
    const registration = await offlineSeed(file, workers);
    const seed = new Database(file);
    const archive = fillArchive(seed);
    const before = history(seed);
    seed.close();
    if (replayMiB < 64)
      vi.mocked(fs.statfsSync).mockReturnValueOnce({
        ...fs.statfsSync(root, { bigint: true }),
        bavail: 0n,
      });
    const initial = await openUpgradeFixture(file, registration, root, workers);
    expect(initial.pending?.boundary.archive).toBeUndefined();
    expect(initial.pending?.boundary.layout).toMatch(/^[a-f0-9]{64}$/);
    const directory = initial.pending?.directory;
    if (!directory) throw new Error("缺少升级工作目录");
    initial.store.write(db =>
      db.exec("UPDATE home_panel_layout SET sort=80 WHERE panel_id='offline'")
    );
    initial.close();
    let abandoned = 0;
    if (mode === "crash") {
      writeFileSync(join(root, "test-registration.json"), JSON.stringify(registration));
      const child = spawnSync(process.execPath, [join(root, "upgrade-crash.js"), "upgrade-tx"], {
        timeout: 300000,
        encoding: "utf8",
        env: { ...process.env, TMPDIR: root, TEMP: root, TMP: root },
      });
      expect(child.error, child.stderr).toBeUndefined();
      expect(readFileSync(join(root, "interrupted"), "utf8")).toBe("upgrade-tx");
      for (const item of fs.readdirSync(directory)) {
        const snapshot = fs.statSync(join(directory, item, "snapshot.db"), {
          throwIfNoEntry: false,
        });
        if (snapshot) abandoned += snapshot.size;
      }
      expect(abandoned).toBeGreaterThan(0);
    }
    let editMs: number | undefined;
    const session = await openUpgradeFixture(file, registration, root, workers, {
      async current() {
        meter.sample();
        if (
          editMs !== undefined ||
          !fs.readdirSync(directory).some(name => name.startsWith("planning-"))
        )
          return;
        const start = performance.now();
        session.store.write(db =>
          db.exec("UPDATE home_panel_layout SET sort=85 WHERE panel_id='offline'")
        );
        editMs = performance.now() - start;
      },
    });
    const meter = measureReplay(file, [directory]);
    try {
      try {
        await session.store.reconcileRemote();
      } finally {
        meter.finish("desktop-" + mode, { editMs, abandoned });
      }
      const after = history(session.db);
      expect(after.batches).toEqual([]);
      expect(after.events).toEqual(expect.arrayContaining(before.events));
      expect(after.events).toHaveLength(
        before.events.length + before.batches.length + 2 + Number(mode === "crash")
      );
      expect(
        session.db
          .prepare("SELECT sort FROM home_panel_layout WHERE panel_id='offline'")
          .pluck()
          .get()
      ).toBe(85n);
      expect(fs.existsSync(directory)).toBe(false);
      expect(archiveHash(session.db)).toBe(archive);
      session.store.assertOriginalReplay();
      healthy(session.db);
    } finally {
      session.close();
    }
  }
);

it.runIf(!!businessSource)(
  "业务大库追赶期间持续保存，部分确认后重启保持旧事件和新正文",
  { timeout: 1800000 },
  async ({ onTestFinished }) => {
    const { source, desktop } = businessFiles();
    const workers = await upgradeWorkers(onTestFinished);
    const file = join(workers.directory, "business.db");
    const sourceHash = await fileDigest(source, () => undefined);
    fs.copyFileSync(source, file, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
    const driver = new ReplicaDriver({}, file);
    const seed = driver.db;
    expect(seed.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()).toBe(0n);
    expect(seed.prepare("SELECT count(*) FROM contents").pluck().get()).toBeGreaterThan(1000n);
    const base = registrationFor(seed);
    const historySQL = "SELECT id,payload FROM replica_events WHERE actor=? ORDER BY sequence";
    const oldEvents = () => digestRows(seed, historySQL, base.actor);
    const original = oldEvents();
    expect(original.count).toBeGreaterThan(5600);
    // 只在隔离副本派生另一台设备，原有事件及其作者保持不变。
    seed
      .prepare("UPDATE replica_state SET actor_id=?,next_sequence=0 WHERE id='main'")
      .run(randomUUID());
    const registration = registrationFor(seed);
    const profile = await recoverMainReplicaProfile(seed, base.profileHash);
    if (!profile.definition) throw new Error("旧规则缺失");
    const policies = profile.definition.policies;
    const prior = await ReplicaStore.open(
      driver,
      { source: base.sourceId, actor: registration.actor, epoch: base.epoch },
      policies,
      undefined,
      undefined,
      desktopReplicaCodecs,
      {
        ...desktopMainReplicaStoreOptions(policies),
        initialization: "resume",
        backgroundPlan: workers.desktopBackgroundPlan(
          policies,
          () => undefined,
          new AbortController().signal
        ),
      }
    );
    const saves: number[] = [];
    const documents = new Map<number, string>();
    const edit = (store: ReplicaStore, first: number, count: number) => {
      const db = managedReplicaDatabase(store);
      for (let i = first; i < first + count; i++) {
        const start = performance.now();
        db.transaction(() => {
          const id = 1 + (i % 32);
          db.prepare("UPDATE contents SET update_time=update_time+1 WHERE id=?").run(id);
          db.prepare("UPDATE home_panel_layout SET sort=sort+3 WHERE panel_id=?").run(
            String(i % 8)
          );
          if (i % 16 === 0) {
            const contentId = 41 + i / 16;
            const value = ContentDocumentTable.read(db, contentId);
            if (!value) throw new Error("缺少正文");
            const leaf = value.content[0]?.children?.[0];
            if (typeof leaf?.text !== "string") throw new Error("缺少段落");
            leaf.text = "desktop-" + i + "-" + leaf.text;
            ContentDocumentTable.commit(db, contentId, value, {
              expectedRevision: value.revision,
              count: desktopContentMetrics.count(value.content),
            });
            documents.set(contentId, leaf.text);
          }
        })();
        saves.push(performance.now() - start);
      }
    };
    try {
      workers.desktopLocalCapture(
        prior,
        registration.generation,
        policies,
        new AbortController().signal
      );
      edit(prior, 0, 48);
    } finally {
      prior.close();
    }
    vi.mocked(fs.statfsSync).mockReturnValueOnce({
      ...fs.statfsSync(workers.directory, { bigint: true }),
      bavail: 0n,
    });
    let appended = false;
    const session = await openUpgradeFixture(file, registration, workers.directory, workers, {
      async current() {
        if (
          !appended &&
          session.db.prepare("SELECT 1 FROM schema_meta WHERE key='replica:layout-prefix'").get()
        ) {
          appended = true;
          edit(session.store, 112, 16);
          throw new Error("interrupt-confirmed-prefix");
        }
      },
    });
    const directory = session.pending?.directory;
    if (!directory) throw new Error("缺少升级目录");
    let prefix, remaining;
    const meter = measureReplay(file, [directory]);
    try {
      edit(session.store, 48, 64);
      await expect(session.store.reconcileRemote()).rejects.toThrow("interrupt-confirmed-prefix");
      prefix = digestRows(session.db, historySQL, registration.actor);
      remaining = digestRows(
        session.db,
        "SELECT id,payload_hash FROM replica_capture_batches ORDER BY id"
      );
      expect(prefix.count).toBeGreaterThan(0);
      expect(prefix.count + remaining.count).toBe(saves.length);
    } finally {
      session.close();
      meter.finish("business-desktop-interrupted", { saves });
    }
    const next = await openUpgradeFixture(file, registration, workers.directory, workers);
    const restart = measureReplay(file, [directory]);
    try {
      expect(digestRows(next.db, historySQL, registration.actor)).toEqual(prefix);
      expect(
        digestRows(next.db, "SELECT id,payload_hash FROM replica_capture_batches ORDER BY id")
      ).toEqual(remaining);
      edit(next.store, 128, 16);
      await next.store.reconcileRemote();
      // 正文历史由两端正常的发布准备流程处理，跨端验收时再核对全部发布回执。
      expect(next.queue.pending()).toBe(false);
      expect(digestRows(next.db, historySQL, base.actor)).toEqual(original);
      expect(digestRows(next.db, historySQL, registration.actor).count).toBe(saves.length);
      for (const [id, text] of documents)
        expect(
          ContentDocumentTable.read(managedReplicaDatabase(next.store), id)?.content[0]
            ?.children?.[0]?.text === text
        ).toBe(true);
      healthy(next.db);
      expect(fs.existsSync(directory)).toBe(false);
    } finally {
      next.close();
      restart.finish("business-desktop-resume", { saves, prefix, remaining });
    }
    expect(await fileDigest(source, () => undefined)).toBe(sourceHash);
    savePeer(file, desktop);
  }
);

// 升级时先转换旧端可见的行。提前写入远端字段会破坏新编辑的写前值。
it.for(["归档", "分段", "三代"])(
  "远端新增字段与旧端离线编辑在升级和重开后均保留（%s）",
  { timeout: 60000 },
  async (mode, { onTestFinished }) => {
    const workers = await upgradeWorkers(onTestFinished);
    const file = join(workers.directory, "unknown.db");
    const multi = mode === "三代";
    const revision = multi ? SCHEMA_REVISION - 1 : SCHEMA_REVISION;
    const registration = await seedOldUpgrade(
      file,
      12,
      3,
      false,
      multi ? "before-deletion-key" : undefined
    );
    const driver = new ReplicaDriver({}, file);
    const { definition } = await recoverMainReplicaProfile(driver.db, registration.profileHash);
    if (!definition) throw new Error("原规则缺失");
    const { policies } = definition;
    const signal = new AbortController().signal;
    const identity = {
      source: registration.sourceId,
      epoch: registration.epoch,
      actor: registration.actor,
    };
    const options = desktopMainReplicaStoreOptions(policies);
    if (options.protocolEpoch === undefined) throw new Error("缺少复制协议代次");
    const old = await ReplicaStore.open(
      driver,
      identity,
      policies,
      undefined,
      undefined,
      desktopReplicaCodecs,
      {
        ...options,
        initialization: "resume",
        backgroundPlan: workers.desktopBackgroundPlan(policies, () => undefined, signal),
      }
    );
    const peer = new ReplicaDriver();
    const remote = { ...identity, actor: "remote" };
    initializeReplicaMainSchema(peer.db, "remote");
    if (multi) peer.db.exec("ALTER TABLE pomodoro_presets DROP COLUMN deletion_key");
    const index = peer.db
      .prepare("SELECT sql FROM sqlite_schema WHERE name='idx_vlr_pending_clip'")
      .pluck()
      .get();
    if (typeof index !== "string") throw new Error("升级索引缺失");
    peer.db.exec(
      "DROP INDEX idx_vlr_pending_clip;ALTER TABLE vibe_learning_resources DROP COLUMN markdown_images"
    );
    const joined = await ReplicaStore.open(
      peer,
      remote,
      policies,
      old.checkpoint(),
      undefined,
      desktopReplicaCodecs,
      { ...options, initialization: "create" }
    );
    joined.close({ keepDatabase: true });
    peer.db.exec("ALTER TABLE vibe_learning_resources ADD COLUMN markdown_images TEXT;" + index);
    const next = requireMainReplicationPolicies(readReplicationCatalog(peer.db));
    const source = await ReplicaStore.open(
      peer,
      remote,
      next,
      undefined,
      undefined,
      desktopReplicaCodecs,
      {
        ...desktopMainReplicaStoreOptions(next),
        initialization: "resume",
        previousProfiles: [old.profile],
      }
    );
    try {
      old.acceptSchema({
        protocolEpoch: options.protocolEpoch,
        schemaRevision: revision,
        profileHash: source.profile.hash,
        material: await source.schemaMaterial(),
      });
      source.write(db =>
        db.exec(`INSERT INTO vibe_learning_project(create_time,update_time,title,desc) VALUES(1,1,'project','[]');
        INSERT INTO vibe_learning_resources(project_id,create_time,update_time,name,original_path,resource_type,source_type,markdown_images)
        VALUES(last_insert_rowid(),1,1,'test','https://example.com/test','txt','remote','{"images":[]}')`)
      );
      for (const frame of source.frames()) await old.receive(frame);
      old.reconcile();
      expect(driver.db.prepare("SELECT field_id FROM replica_unknown_state").pluck().all()).toEqual(
        ["markdown_images"]
      );
      workers.desktopLocalCapture(old, registration.generation, policies, signal);
      old.write(db => db.exec("UPDATE home_panel_layout SET sort=22 WHERE panel_id='1'"));
    } finally {
      source.close();
      old.close();
    }
    if (multi) {
      // 中间代已经能识别远端字段，但写入时尚未确认旧原件或物化字段。
      const middle = new ReplicaDriver({}, file);
      const { db } = middle;
      try {
        const { sourceId, actor, epoch, generation, profileHash: from } = registration;
        const identity = { sourceId, actor, epoch, generation };
        const seal = sealLayout(
          db,
          { ...identity, profileHash: from },
          null,
          registration.schemaRevision
        );
        const writer = {
          ...identity,
          profileHash: source.profile.hash,
          tables: mainReplicaCaptureTables(next),
        };
        const layout = db.transaction(() => {
          db.exec("ALTER TABLE vibe_learning_resources ADD COLUMN markdown_images TEXT;" + index);
          rememberMainReplicaProfileStep(db, registration, source.profile, revision);
          rememberCapturePolicies(db, source.profile, revision);
          const layout = seal.install(writer, revision);
          const marker = { ...identity, id: randomUUID(), from, revision, through: "0", layout };
          db.prepare("UPDATE schema_meta SET value=? WHERE key='main_schema_version'").run(
            String(revision)
          );
          db.prepare("INSERT INTO schema_meta VALUES(?,?,1)").run(
            upgradeKey,
            canonicalJson(marker)
          );
          return layout;
        })();
        capture(
          middle,
          writer,
          d => d.exec("UPDATE vibe_learning_resources SET sort_index=17 WHERE name='test'"),
          layout
        );
        expect(
          db.prepare("SELECT sort_index,markdown_images FROM vibe_learning_resources").get()
        ).toEqual({ sort_index: 17n, markdown_images: null });
      } finally {
        middle.close();
      }
    }
    if (mode === "分段")
      vi.mocked(fs.statfsSync).mockReturnValueOnce({
        ...fs.statfsSync(workers.directory, { bigint: true }),
        bavail: 0n,
      });
    const opening = await openUpgradeFixture(file, registration, workers.directory, workers);
    try {
      opening.store.write(db =>
        db.exec("UPDATE vibe_learning_resources SET name='edited' WHERE name='test'")
      );
      await opening.store.reconcileRemote();
      expect(opening.queue.pending()).toBe(false);
      expect(
        opening.db.prepare("SELECT markdown_images FROM vibe_learning_resources").pluck().get()
      ).toBe('{"images":[]}');
      expect(opening.db.prepare("SELECT field_id FROM replica_unknown_state").all()).toEqual([]);
    } finally {
      opening.close();
    }
    const reopened = await openUpgradeFixture(file, registration, workers.directory, workers);
    try {
      await reopened.store.reconcileRemote();
      expect(
        reopened.db
          .prepare("SELECT name,sort_index,markdown_images FROM vibe_learning_resources")
          .all()
      ).toEqual([
        { name: "edited", sort_index: multi ? 17n : 0n, markdown_images: '{"images":[]}' },
      ]);
      expect(
        reopened.db.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='1'").pluck().get()
      ).toBe(22n);
      expect(reopened.db.prepare("SELECT * FROM replica_unknown_state").all()).toEqual([]);
      reopened.store.assertOriginalReplay();
      healthy(reopened.db);
    } finally {
      reopened.close();
    }
  }
);

it(
  "当前代在每次确认时追加编辑，升级仍可退出并由常规捕获接续",
  { timeout: 60000 },
  async ({ onTestFinished }) => {
    const workers = await upgradeWorkers(onTestFinished);
    const file = join(workers.directory, "active-tail.db");
    const registration = await offlineSeed(file, workers);
    vi.mocked(fs.statfsSync).mockReturnValueOnce({
      ...fs.statfsSync(workers.directory, { bigint: true }),
      bavail: 0n,
    });
    let writes = 0;
    let edit: (() => void) | undefined;
    const session = await openUpgradeFixture(file, registration, workers.directory, workers, {
      current: async () => {
        edit?.();
      },
    });
    try {
      edit = () => {
        if (writes >= 30) throw new Error("追加期间升级未能收尾");
        session.store.write(db =>
          db.exec("UPDATE home_panel_layout SET sort=sort+1 WHERE panel_id='offline'")
        );
        writes++;
      };
      await session.store.reconcileRemote();
      expect(writes).toBeGreaterThan(0);
      expect(
        session.db
          .prepare("SELECT key FROM schema_meta WHERE key=? OR key GLOB 'replica:capture-layout:*'")
          .all(upgradeKey)
      ).toEqual([]);
      expect(session.queue.pending()).toBe(false);
      expect(
        session.db
          .prepare("SELECT sort FROM home_panel_layout WHERE panel_id='offline'")
          .pluck()
          .get()
      ).toBe(42n + BigInt(writes));
      session.store.assertOriginalReplay();
    } finally {
      session.close();
    }
  }
);
