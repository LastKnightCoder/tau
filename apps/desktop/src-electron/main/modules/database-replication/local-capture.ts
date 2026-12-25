import {
  nextLayoutCursor,
  verifyCaptureTail,
  prefixKey,
  readPrefix,
  type LayoutCursor,
  type LayoutWindow,
} from "@tau/database-replication/capture-layout";
import { activeLayout, advanceLayout } from "./capture-layout";
import {
  checkUpgradeSpace,
  checkUpgradeReserve,
  prepareUpgradeDirectory,
  checkUpgrade,
  upgradeKey,
  type DesktopSyncUpgrade,
} from "./pending-upgrade";
import type { SyncUpgradeResult } from "./sync-upgrade";
import { rm } from "node:fs/promises";
import type { TablePolicy } from "@tau/db-schema/replication";
import { canonicalJson, REPLICA_METADATA } from "@tau/db-schema/replication";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { mainReplicaCaptureTables } from "@tau/database-replication/main/storage";
import { smallCaptureBatches } from "@tau/database-replication/captured-source";
import type {
  CapturedSourceConfiguration,
  CapturedSourceReceipt,
} from "@tau/database-replication/captured-source";
import type { ReplicaStore, ReplicaLocalCapture } from "@tau/database-replication/store";
import { createHash, randomUUID } from "node:crypto";
import { statSync, closeSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import { tmpdir } from "node:os";
import { setImmediate as yieldTask } from "node:timers/promises";
import {
  recoverMainReplicaProfile,
  recoverMainReplicaProfilePath,
} from "@tau/database-replication/main/profile-material";
import type { ReplicaRegistration } from "@tau/database-replication/registration";
import { nativeCommand } from "./native-connection";
import { backupDesktopRollup } from "./rollup-snapshot";
import { hasWideReplicaField, runActivationWorker } from "./activation-worker";
import { desktopMainReplicaStoreOptions } from "./main-storage";
import { createReplicaChangesetFile } from "./changeset-file";
import {
  applyVerifiedChanges,
  captureReader,
  type ReplicaChangesetSource,
} from "@tau/database-replication/changeset";

export interface DesktopCaptureJob {
  kind: "capture";
  wide: boolean;
  file: string;
  capture: CapturedSourceConfiguration;
  policies: Readonly<Record<string, TablePolicy>>;
  previousProfiles: ReplicaStore["previousProfiles"];
}
export interface DesktopCaptureCommit {
  receipts: readonly CapturedSourceReceipt[];
  bytes?: Uint8Array;
  stream?: { byteLength: number; sha256: string };
}

const partSize = 512 * 1024;

function journal(
  store: Pick<ReplicaStore, "driver">,
  capture: CapturedSourceConfiguration,
  upgrade?: DesktopSyncUpgrade
) {
  const { driver } = store,
    { db } = driver;
  const layout = upgrade?.boundary.layout;
  const configuration = canonicalJson(capture);
  const schema = db.prepare("PRAGMA main.schema_version").safeIntegers().pluck();
  const pending = db.prepare("SELECT 1 FROM main.replica_capture_batches LIMIT 1");
  const binding =
    db.prepare(`SELECT 1 FROM main.replica_state s LEFT JOIN main.replica_capture_state c ON c.id=s.id
    WHERE s.id='main' AND ((c.configuration=? AND c.schema_cookie=?) OR
      (c.id IS NULL AND NOT EXISTS(SELECT 1 FROM main.replica_capture_batches)))
    AND s.source_id=? AND s.epoch=? AND s.actor_id=? AND s.profile_hash=?
    AND (SELECT source_id FROM main.library_identity WHERE id=1)=s.source_id
    AND (SELECT active FROM main.replica_install_context WHERE id='main')=0`);
  const check = () => {
    if (upgrade) checkUpgrade(db, upgrade.boundary);
    if (
      !binding.get(
        layout ? activeLayout(db, layout, capture).raw : configuration,
        schema.get(),
        capture.sourceId,
        capture.epoch,
        capture.actor,
        upgrade?.boundary.from ?? capture.profileHash
      )
    )
      throw new Error("REPLICA_CAPTURE_MIGRATION_REQUIRED: 本机捕获身份或结构发生变化");
  };
  const configure =
    db.prepare(`INSERT INTO main.replica_capture_state(id,configuration,schema_cookie) VALUES('main',?,?)
    ON CONFLICT(id) DO UPDATE SET configuration=excluded.configuration,schema_cookie=excluded.schema_cookie
    WHERE configuration<>excluded.configuration OR schema_cookie<>excluded.schema_cookie`);
  // 既有桌面库首次登记随首笔修改提交，避免仅因打开资料库就使核验回执失效。
  if (upgrade) {
    db.transaction(() => {
      checkUpgrade(db, upgrade.boundary);
      if (capture.profileHash !== upgrade.target) throw new Error("REPLICA_PROFILE_CHANGED");
      if (!layout) configure.run(configuration, schema.get());
      check();
    }).immediate();
  } else if (!pending.get()) {
    if (db.prepare("SELECT 1 FROM main.replica_capture_parts LIMIT 1").get())
      throw new Error("REPLICA_CAPTURE_CONFLICT: 捕获分片缺少队首");
    if (
      db
        .prepare(
          "SELECT 1 FROM main.replica_capture_state WHERE id='main' AND (configuration<>? OR schema_cookie<>?)"
        )
        .get(configuration, schema.get())
    )
      db.transaction(() => {
        if (pending.get()) throw new Error("REPLICA_PLAN_STALE");
        configure.run(configuration, schema.get());
        check();
      }).immediate();
  }
  check();
  const changes = db.prepare("SELECT total_changes()").safeIntegers().pluck();
  const rowid = db.prepare("SELECT last_insert_rowid()").safeIntegers().pluck();
  const insert = db
    .prepare(
      "INSERT INTO main.replica_capture_batches(transaction_id,configuration,byte_length,part_count,payload_hash) VALUES(?,?,?,?,?)"
    )
    .safeIntegers();
  const add = db.prepare(
    "INSERT INTO main.replica_capture_parts(batch_id,part,bytes,sha256) VALUES(?,?,?,?)"
  );
  return {
    check,
    pending: () => Boolean(pending.get()),
    append(input: Uint8Array | ReplicaChangesetSource) {
      const length = input.byteLength;
      if (!length) return false;
      const last = rowid.get();
      try {
        const digest =
          "read" in input ? input.sha256 : createHash("sha256").update(input).digest("hex");
        const count = Math.ceil(length / partSize);
        const before = changes.get() as bigint;
        const prior = layout ? activeLayout(db, layout, capture) : undefined;
        const configured = prior ? 1 : configure.run(configuration, schema.get()).changes;
        const transaction = randomUUID();
        const batch = insert.run(transaction, prior?.raw ?? configuration, length, count, digest);
        if (batch.changes !== 1) throw new Error("REPLICA_CAPTURE_CONFLICT: 捕获批次未落盘");
        const id = batch.lastInsertRowid;
        const verified = "read" in input ? createHash("sha256") : undefined;
        const read =
          "read" in input
            ? captureReader(input)
            : (offset: number, size: number) => input.subarray(offset, offset + size);
        for (let index = 0; index < count; index++) {
          const offset = index * partSize;
          const bytes = read(offset, partSize);
          if (bytes.byteLength !== Math.min(length - offset, partSize))
            throw new Error("REPLICA_CHANGESET_DAMAGED");
          verified?.update(bytes);
          if (
            add.run(id, index, bytes, createHash("sha256").update(bytes).digest("hex")).changes !==
            1
          )
            throw new Error("REPLICA_CAPTURE_CONFLICT: 捕获分片未落盘");
        }
        if (prior) advanceLayout(db, capture, prior, BigInt(id), transaction, digest);
        if (changes.get() !== before + BigInt(configured + count + 1))
          throw new Error("REPLICA_LOCAL_CAPTURE_SIDE_EFFECT: 登记原件产生额外写入");
        if (verified && digest !== verified.digest("hex"))
          throw new Error("REPLICA_CHANGESET_DAMAGED");
        return true;
      } finally {
        // SQLITE_FULL 等错误会由 SQLite 直接结束事务，保留导致回滚的原始错误。
        if (db.inTransaction) nativeCommand(db, "restoreInsertRowid", last);
      }
    },
  };
}

const allowed = new Set<string>(
  REPLICA_METADATA.filter(
    table => !table.startsWith("replica_capture_") && table !== "replica_install_context"
  )
);

/** 只确认原队首。迟到的本机写入可以追加，不能改变已计算的元数据前值。 */
export function installCapture(
  store: Pick<ReplicaStore, "driver">,
  capture: CapturedSourceConfiguration,
  input: DesktopCaptureCommit,
  file: string,
  check: () => void,
  window?: LayoutWindow
) {
  const { driver } = store,
    { db } = driver;
  const tables = [...new Set([...REPLICA_METADATA, ...capture.tables])];
  const validate = (row: { table: string }) => {
    if (!allowed.has(row.table))
      throw new Error("REPLICA_LOCAL_CAPTURE_SIDE_EFFECT: 转换只能写入复制元数据");
  };
  const { receipts, bytes, stream } = input;
  if (!receipts.length || receipts.length > 256 || !!stream === !!bytes)
    throw new Error("REPLICA_PLAN_INVALID");
  return db
    .transaction(() => {
      check();
      if (db.pragma("foreign_keys", { simple: true }) !== 1n)
        throw new Error("REPLICA_PLAN_INVALID");
      const current = db
        .prepare(
          "SELECT id,transaction_id,payload_hash,configuration,part_count FROM main.replica_capture_batches ORDER BY id LIMIT ?"
        )
        .safeIntegers()
        .all(receipts.length) as {
        id: bigint;
        transaction_id: string;
        payload_hash: string;
        part_count: bigint;
        configuration: string;
      }[];
      const encoded = canonicalJson(window?.configuration ?? capture);
      if (
        current.length !== receipts.length ||
        current.some(
          (row, i) =>
            String(row.id) !== receipts[i].id ||
            row.transaction_id !== receipts[i].transactionId ||
            row.payload_hash !== receipts[i].payloadHash ||
            (!window && row.configuration !== encoded)
        )
      )
        throw new Error("REPLICA_PLAN_STALE");
      if (window) {
        let prefix = readPrefix(db);
        for (const row of current) {
          if (row.id > BigInt(window.through)) throw new Error("REPLICA_PLAN_STALE");
          const { writeLayout, ...config } = JSON.parse(row.configuration);
          if (
            canonicalJson(config) !== encoded ||
            (writeLayout?.id ?? "") !== window.segment ||
            (prefix && row.id <= BigInt(prefix.last))
          )
            throw new Error("REPLICA_PLAN_STALE");
          if (writeLayout) {
            if (
              !window.ids.includes(writeLayout.id) ||
              (prefix?.id === writeLayout.id
                ? canonicalJson(prefix) !== canonicalJson(writeLayout)
                : writeLayout.count !== 0 ||
                  writeLayout.digest !== writeLayout.id ||
                  (prefix && writeLayout.last !== prefix.last))
            )
              throw new Error("REPLICA_PLAN_STALE");
            prefix = nextLayoutCursor(
              writeLayout,
              String(row.id),
              row.transaction_id,
              row.payload_hash
            );
          } else
            prefix = {
              id: "",
              count: (prefix?.count ?? 0) + 1,
              last: String(row.id),
              digest: row.payload_hash,
            };
        }
        if (!prefix) throw new Error("REPLICA_PLAN_STALE");
        const total = db.prepare("SELECT total_changes()").safeIntegers().pluck();
        const before = total.get() as bigint;
        savePrefix(db, prefix);
        if (total.get() !== before + 1n) throw new Error("REPLICA_LOCAL_CAPTURE_SIDE_EFFECT");
      }
      if (bytes?.length) {
        const rows = driver.inspect(bytes);
        rows.forEach(validate);
        driver.applyVerified(bytes, tables, rows);
      } else if (stream) {
        const source = openCaptureStream(file, stream);
        try {
          applyVerifiedChanges(
            driver,
            source,
            tables,
            () => createReplicaChangesetFile(dirname(file)),
            validate
          );
        } finally {
          source.close();
        }
      }
      const changes = db.prepare("SELECT total_changes()").safeIntegers().pluck();
      const expected = current.reduce(
        (total, row) => total + row.part_count + 1n,
        changes.get() as bigint
      );
      const remove = db.prepare(
        "DELETE FROM main.replica_capture_batches WHERE id=? AND transaction_id=? AND payload_hash=?"
      );
      for (const row of current)
        if (remove.run(row.id, row.transaction_id, row.payload_hash).changes !== 1)
          throw new Error("REPLICA_PLAN_STALE");
      if (changes.get() !== expected)
        throw new Error("REPLICA_LOCAL_CAPTURE_SIDE_EFFECT: 确认原件产生意外写入");
      return driver.stamp();
    })
    .immediate();
}

async function convertDesktopCapture(
  store: Pick<ReplicaStore, "driver" | "previousProfiles"> & {
    diagnostics?: Parameters<typeof runActivationWorker>[3];
  },
  capture: CapturedSourceConfiguration,
  policies: DesktopCaptureJob["policies"],
  signal: AbortSignal,
  guard: () => void,
  observing: (stamp: string) => void,
  expected: () => string | undefined,
  wide: boolean
) {
  const { driver } = store;
  const identity = statSync(driver.db.name, { bigint: true });
  const check = () => {
    signal.throwIfAborted();
    guard();
    if (driver.stamp() !== expected()) throw new Error("REPLICA_PLAN_STALE");
  };
  observing(driver.stamp());
  const snapshot = await backupDesktopRollup(store, check);
  try {
    check();
    await runActivationWorker(
      {
        kind: "capture",
        wide: wide || hasWideReplicaField(driver.db),
        file: snapshot.file,
        capture,
        policies,
        previousProfiles: store.previousProfiles,
      },
      signal,
      undefined,
      store.diagnostics,
      undefined,
      {
        capture(input) {
          const actual = statSync(driver.db.name, { bigint: true });
          if (identity.dev !== actual.dev || identity.ino !== actual.ino)
            throw new Error("REPLICA_PLAN_STALE");
          observing(installCapture(store, capture, input, snapshot.file, check));
        },
      }
    );
  } finally {
    await snapshot.close();
  }
}

// 各库共享一条冷转换队列。排队项只引用连接，业务提交不等待队列。
let processing = Promise.resolve();
function scheduleCapture(prepare: () => Promise<void>) {
  const task = processing.then(prepare);
  processing = task.catch(() => undefined);
  return task;
}

// 保留主连接自动检查点。升级期间提前搬运 WAL 页，避免某次保存承担整批刷盘。
function startUpgradeCheckpoint(
  store: ReplicaStore,
  { dev, ino }: { dev: bigint; ino: bigint },
  signal: AbortSignal
) {
  const db = store.driver.db;
  try {
    const limit = Number(db.pragma("wal_autocheckpoint", { simple: true }));
    if (!(limit > 0) || db.memory || signal.aborted) return;
    const file = db.name;
    const pending = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const worker = new Worker(join(__dirname, "replica-wal-worker.js"), {
      workerData: { file, dev, ino, pending, limit },
    });
    const close = () => {
      signal.removeEventListener("abort", close);
      if (Atomics.exchange(pending, 0, -1) !== -1) worker.postMessage(false);
    };
    worker.once("error", close);
    worker.once("exit", close);
    worker.unref();
    signal.addEventListener("abort", close, { once: true });
    return {
      committed() {
        if (Atomics.compareExchange(pending, 0, 0, 1) === 0) worker.postMessage(true);
      },
      close,
    };
  } catch {
    // 辅助回写不可用时仍由 SQLite 按原有阈值执行。
    return;
  }
}

export function desktopLocalCapture(
  store: ReplicaStore,
  generation: string,
  policies: DesktopCaptureJob["policies"],
  signal: AbortSignal,
  verifiedOpening?: Parameters<ReplicaStore["prepareOpening"]>[2],
  upgrade?: DesktopSyncUpgrade
) {
  const { source: sourceId, actor, epoch } = store.configuration;
  let capture: CapturedSourceConfiguration = {
    sourceId,
    actor,
    epoch,
    generation,
    profileHash: store.profile.hash,
    tables: mainReplicaCaptureTables(policies),
  };
  const file = statSync(store.driver.db.name, { bigint: true });
  let queue = journal(store, capture, upgrade);
  // 重开后没有逐行大小提示，只对已积压的大批次按最坏情况分配线程上限。
  let wide =
    queue.pending() &&
    !!store.driver.db
      .prepare("SELECT 1 FROM replica_capture_batches WHERE byte_length>8388608 LIMIT 1")
      .get();
  const check = () => {
    signal.throwIfAborted();
    const active = statSync(store.driver.db.name, { bigint: true });
    if (active.dev !== file.dev || active.ino !== file.ino)
      throw new Error("DATABASE_CONNECTION_CHANGED: 资料库文件已经替换");
    if (store.configuration.actor !== capture.actor) {
      if (upgrade) throw new Error("REPLICA_UPGRADE_STALE");
      capture = { ...capture, actor: store.configuration.actor };
      queue = journal(store, capture);
    }
    queue.check();
  };
  let stamp: string | undefined;
  let running: Promise<void> | undefined;
  let opened = false;
  let started = false;
  let foreground: Int32Array | undefined;
  let checkpoint: ReturnType<typeof startUpgradeCheckpoint>;
  async function prepare() {
    check();
    started = true;
    while (upgrade) {
      const pending: DesktopSyncUpgrade = upgrade;
      let progressed = false;
      const workspace = pending.directory;
      const release = await prepareUpgradeDirectory(
        workspace,
        store.driver.db,
        pending.boundary.generation,
        pending.historicalFiles
      );
      try {
        check();
        checkUpgrade(store.driver.db, pending.boundary);
        if (pending.boundary.archive && pending.boundary.layout) {
          const prefix = readPrefix(store.driver.db);
          if (
            prefix?.id === "" &&
            prefix.last === pending.boundary.through &&
            !store.driver.db
              .prepare(
                "SELECT 1 FROM replica_capture_batches WHERE id<=? UNION ALL SELECT 1 FROM replica_capture_parts WHERE batch_id<=? LIMIT 1"
              )
              .get(BigInt(prefix.last), BigInt(prefix.last))
          )
            await rm(join(workspace, "original.db"), { force: true }).catch(() => undefined);
        }
        checkUpgradeSpace(store.driver.db, pending.boundary, workspace);
        if (!pending.boundary.layout) checkpoint = startUpgradeCheckpoint(store, file, signal);
        let nextReserve = 0;
        const guard = () => {
          check();
          if (performance.now() >= nextReserve) {
            checkUpgradeReserve(workspace);
            checkUpgradeReserve(store.driver.db.name);
            nextReserve = performance.now() + 500;
          }
          if (store.driver.stamp() !== stamp) throw new Error("REPLICA_PLAN_STALE");
        };
        stamp = store.driver.stamp();
        await pending.current();
        const snapshot = await backupDesktopRollup(
          { driver: store.driver, workspace },
          guard,
          true
        );
        try {
          const { boundary, directory, target, registration } = pending;
          foreground = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
          await runActivationWorker(
            {
              kind: "sync-upgrade",
              foreground,
              file: snapshot.file,
              wide: wide || hasWideReplicaField(store.driver.db),
              capture,
              policies,
              boundary,
              directory,
              target,
              registration,
            },
            signal,
            pending.progress,
            store.diagnostics,
            undefined,
            {
              async upgraded(input) {
                await pending.current();
                guard();
                checkUpgradeReserve(workspace);
                const finished = installUpgrade(
                  store,
                  capture,
                  pending,
                  input,
                  snapshot.file,
                  guard
                );
                progressed = true;
                if (finished) {
                  upgrade = undefined;
                  queue = journal(store, capture);
                  store.finishLocalUpgrade();
                }
                stamp = store.driver.stamp();
              },
            }
          );
          if (!progressed) throw new Error("REPLICA_UPGRADE_STALE");
        } finally {
          foreground = undefined;
          await snapshot.close();
        }
      } finally {
        stamp = undefined;
        release();
        if (!upgrade) await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
      }
      check();
      if (upgrade) await yieldTask();
    }
    if (queue.pending()) {
      const short = smallCaptureBatches(store.driver, capture);
      if (
        short &&
        (await store.settleCapturedBatches(
          short,
          (index, delta) => {
            installCapture(
              store,
              capture,
              { receipts: [short[index]], bytes: delta ?? new Uint8Array() },
              store.driver.db.name,
              check
            );
          },
          yieldTask
        ))
      ) {
        opened = true;
        return;
      }
      try {
        await convertDesktopCapture(
          store,
          capture,
          policies,
          signal,
          check,
          next => {
            stamp = next;
          },
          () => stamp,
          wide
        );
      } finally {
        stamp = undefined;
        store.invalidatePlanning();
      }
      if (queue.pending()) throw new Error("REPLICA_CAPTURE_PENDING: 有更新的本机编辑待处理");
      wide = false;
      opened = false;
    }
    if (!opened) {
      signal.throwIfAborted();
      await store.prepareOpening(async () => signal.throwIfAborted(), undefined, verifiedOpening);
      if (queue.pending()) throw new Error("REPLICA_PLAN_STALE");
      opened = true;
    }
  }
  const local: ReplicaLocalCapture = {
    pending: () => !!upgrade || queue.pending(),
    check() {
      const writing = foreground;
      // 本机写事务是同步的，成功或回滚后均唤醒后台，不让前台等待线程响应。
      if (writing && store.driver.db.inTransaction && !Atomics.exchange(writing, 0, 1))
        queueMicrotask(() => {
          Atomics.store(writing, 0, 0);
          Atomics.notify(writing, 0);
        });
      check();
    },
    append(input, large) {
      const appended = queue.append(input);
      if (appended && large) wide = true;
      return appended;
    },
    createSpool: () => createReplicaChangesetFile(tmpdir()),
    tables: capture.tables,
    projector: desktopMainReplicaStoreOptions(policies).projector,
    committed(previous, current) {
      if (previous === stamp) stamp = current;
      checkpoint?.committed();
    },
    prepare() {
      if (!running && opened && !upgrade && !queue.pending()) {
        check();
        return Promise.resolve();
      }
      return (running ??= scheduleCapture(prepare).finally(() => {
        checkpoint?.close();
        checkpoint = undefined;
        started = false;
        running = undefined;
      }));
    },
  };
  store.attachLocalCapture(local);
  return {
    pending: () => !!upgrade || queue.pending(),
    drain: () => (started ? running : undefined),
  };
}

function openCaptureStream(file: string, stream: NonNullable<DesktopCaptureCommit["stream"]>) {
  const fd = openSync(file + ".changes", "r");
  return {
    ...stream,
    read(offset: number, capacity: number, buffer: Uint8Array = Buffer.allocUnsafe(capacity)) {
      return buffer.subarray(0, readSync(fd, buffer, 0, capacity, offset));
    },
    close: () => closeSync(fd),
  };
}

/** 切换规则前必须按原规则处理队列。缺少原定义或身份不符时保留全部原件。 */
export async function drainBeforeUpgrade(
  driver: ReplicaStore["driver"],
  registration: ReplicaRegistration,
  profileHash: string,
  signal: AbortSignal,
  diagnostics?: Parameters<typeof runActivationWorker>[3]
) {
  const { db } = driver;
  const profile = await recoverMainReplicaProfile(db, profileHash);
  if (!profile.definition || profile.hash !== profileHash)
    throw new Error("REPLICA_CAPTURE_MIGRATION_REQUIRED: 原规则定义不完整");
  const policies = profile.definition.policies;
  const { sourceId, actor, generation, epoch } = registration;
  const capture = {
    sourceId,
    actor,
    generation,
    epoch,
    profileHash,
    tables: mainReplicaCaptureTables(policies),
  };
  const { previousProfiles } = await recoverMainReplicaProfilePath(
    db,
    registration,
    profile,
    SCHEMA_REVISION
  );
  const queue = journal({ driver }, capture);
  let stamp: string | undefined;
  await convertDesktopCapture(
    { driver, previousProfiles, diagnostics },
    capture,
    policies,
    signal,
    queue.check,
    next => {
      stamp = next;
    },
    () => stamp,
    !!db.prepare("SELECT 1 FROM replica_capture_batches WHERE byte_length>8388608 LIMIT 1").get()
  );
  if (queue.pending() || db.prepare("SELECT 1 FROM replica_capture_parts LIMIT 1").get())
    throw new Error("REPLICA_CAPTURE_MIGRATION_REQUIRED: 升级前有未确认的编辑");
}

function savePrefix(db: import("better-sqlite3").Database, cursor: LayoutCursor) {
  db.prepare(
    "INSERT INTO schema_meta(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at"
  ).run(prefixKey, canonicalJson(cursor), Date.now());
}

// 只提交同步元数据，结构升级以后的业务行和新队列始终留在原库。
function installUpgrade(
  store: ReplicaStore,
  capture: CapturedSourceConfiguration,
  pending: DesktopSyncUpgrade,
  result: SyncUpgradeResult,
  file: string,
  check: () => void
) {
  const { driver } = store;
  const { db } = driver;
  const { window, archiveOnly, batch } = result;
  const through = BigInt(pending.boundary.through);
  const expected = archiveOnly
    ? pending.boundary.from
    : (window?.configuration.profileHash ?? capture.profileHash);
  const done = db
    .transaction(() => {
      check();
      if (
        db.pragma("foreign_keys", { simple: true }) !== 1n ||
        pending.target !== capture.profileHash
      )
        throw new Error("REPLICA_UPGRADE_STALE");
      if (
        !!pending.boundary.layout !== !!(window || archiveOnly) ||
        (archiveOnly && readPrefix(db))
      )
        throw new Error("REPLICA_UPGRADE_STALE");
      if (batch) {
        if (!window || expected !== pending.boundary.from) throw new Error("REPLICA_UPGRADE_STALE");
        installCapture(store, capture, batch, file, check, window);
      } else if (result.stream) {
        const source = openCaptureStream(file, result.stream);
        try {
          applyVerifiedChanges(
            driver,
            source,
            [...new Set([...REPLICA_METADATA, ...capture.tables])],
            () => createReplicaChangesetFile(dirname(file)),
            row => {
              if (!allowed.has(row.table))
                throw new Error(
                  "REPLICA_PROFILE_UPGRADE_CONFLICT: 升级候选需要修改本机业务数据，保留原件"
                );
            }
          );
        } finally {
          source.close();
        }
      }
      if (
        !db
          .prepare(
            "SELECT 1 FROM replica_state WHERE id='main' AND source_id=? AND actor_id=? AND epoch=? AND profile_hash=?"
          )
          .get(capture.sourceId, capture.actor, capture.epoch, expected)
      )
        throw new Error("REPLICA_UPGRADE_STALE");
      const changes = db.prepare("SELECT total_changes()").safeIntegers().pluck();
      const before = changes.get() as bigint;
      if (window) {
        let writes = before;
        if (expected !== pending.boundary.from) {
          const updated = { ...pending.boundary, from: expected };
          writes++;
          if (
            db
              .prepare("UPDATE schema_meta SET value=? WHERE key=? AND value=?")
              .run(canonicalJson(updated), upgradeKey, canonicalJson(pending.boundary)).changes !==
              1 ||
            changes.get() !== writes
          )
            throw new Error("REPLICA_UPGRADE_STALE");
        }
        if (!window.active || (window.pending && batch?.receipts.at(-1)?.id !== window.through))
          return false;
        if (expected !== capture.profileHash || window.segment !== pending.boundary.layout)
          throw new Error("REPLICA_UPGRADE_STALE");
        const { cursor, raw } = activeLayout(db, pending.boundary.layout, capture);
        const remaining = verifyCaptureTail(db, capture, cursor, window.through);
        if (remaining) {
          const transferred = db
            .prepare("UPDATE replica_capture_batches SET configuration=? WHERE id>?")
            .run(canonicalJson(capture), BigInt(window.through));
          if (transferred.changes !== remaining) throw new Error("REPLICA_UPGRADE_STALE");
          writes += BigInt(remaining);
        }
        if (
          db
            .prepare(
              "UPDATE replica_capture_state SET configuration=? WHERE id='main' AND configuration=?"
            )
            .run(canonicalJson(capture), raw).changes !== 1
        )
          throw new Error("REPLICA_UPGRADE_STALE");
        const remove = db.prepare("DELETE FROM schema_meta WHERE key=?");
        for (const id of window.ids)
          if (remove.run("replica:capture-layout:" + id).changes !== 1)
            throw new Error("REPLICA_UPGRADE_STALE");
        writes += BigInt(window.ids.length + 2 + remove.run(prefixKey).changes);
        if (remove.run(upgradeKey).changes !== 1 || changes.get() !== writes)
          throw new Error("REPLICA_UPGRADE_STALE");
        return true;
      }
      const parts = db
        .prepare("SELECT coalesce(sum(part_count),0) FROM replica_capture_batches WHERE id<=?")
        .safeIntegers()
        .pluck()
        .get(through) as bigint;
      if (archiveOnly) {
        const digest = db
          .prepare("SELECT payload_hash FROM replica_capture_batches WHERE id=?")
          .pluck()
          .get(through);
        if (typeof digest !== "string") throw new Error("REPLICA_UPGRADE_STALE");
        savePrefix(db, { id: "", count: result.acknowledged, last: String(through), digest });
      }
      const removed = db.prepare("DELETE FROM replica_capture_batches WHERE id<=?").run(through);
      if (
        removed.changes !== result.acknowledged ||
        (!archiveOnly &&
          db
            .prepare("DELETE FROM schema_meta WHERE key=? AND value=?")
            .run(upgradeKey, canonicalJson(pending.boundary)).changes !== 1) ||
        changes.get() !== before + parts + BigInt(removed.changes) + 1n
      )
        throw new Error("REPLICA_UPGRADE_STALE");
      return !archiveOnly;
    })
    .immediate();
  pending.boundary.from = expected;
  return done;
}
