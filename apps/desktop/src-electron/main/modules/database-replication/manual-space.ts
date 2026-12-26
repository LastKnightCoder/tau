import { createHash } from "node:crypto";
import { writeFileSync, existsSync, mkdirSync, statSync, statfsSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { readDocumentState } from "@tau/collaboration";
import {
  compactReplicaPayloads,
  readPacket,
  replicaCompactionSafe,
} from "@tau/database-replication/local-compaction";
import {
  packReplicaMetadata,
  replicaMetadataStorageReady,
} from "@tau/database-replication/metadata-maintenance";
import type {
  SpaceInspection,
  SpaceOptimizationProgressEvent,
  SpaceOptimizationTerminalEvent,
} from "@tau/shared/space-optimization";
import policy from "@tau/db-schema/document-history-policy.json";
import cold from "@tau/db-schema/src/history-archive/cold-next.sql?raw";
import update from "@tau/db-schema/src/history-archive/compress.sql?raw";
import { compressHistoryPayload, decodeHistoryPayload } from "../history-payload";
import {
  archiveManualInterruption,
  reserveSnapshot,
  removeDuplicate,
  snapshotDigest,
  verifySnapshot,
  type Snapshot,
} from "./space-snapshot";

type Db = Database.Database;
const stamp = "local:space-optimization";
function size(file: string) {
  return ["", "-wal", "-shm"].reduce(
    (n, ext) => n + (existsSync(file + ext) ? statSync(file + ext).size : 0),
    0
  );
}
function number(db: Db, name: string) {
  return Number(db.pragma(name, { simple: true }));
}
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("SPACE_CHECK_FAILED");
}
function replica(db: Db) {
  return !!db.prepare("SELECT 1 FROM replica_state WHERE id='main'").get();
}
function eligible(db: Db) {
  return (
    !db.readonly &&
    !!replicaCompactionSafe(db) &&
    (!replica(db) || replicaMetadataStorageReady(db)) &&
    !db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='trigger' AND tbl_name IN ('content_history_versions','schema_meta','replica_capture_state')"
      )
      .get()
  );
}
function directory(file: string) {
  return file + ".tau-space";
}
export function inspectSpace(db: Db, token: string, full: boolean): SpaceInspection {
  const file = db.name;
  const last = Number(
    db.prepare("SELECT updated_at FROM schema_meta WHERE key=?").pluck().get(stamp)
  );
  const result = {
    token,
    currentBytes: size(file),
    lastOptimizedAt: last || null,
    interrupted: existsSync(directory(file)),
    busy: false,
    requiredTempBytes: 0,
    availableDiskBytes: 0,
    reclaimableBytes: 0,
  };
  if (full) {
    const page = number(db, "page_size"),
      disk = statfsSync(file);
    result.requiredTempBytes = 3 * number(db, "page_count") * page + 64 * 1024 * 1024;
    result.availableDiskBytes = disk.bavail * disk.bsize;
    result.reclaimableBytes = number(db, "freelist_count") * page;
    result.busy = db.inTransaction || !eligible(db);
  }
  return result;
}
export function integrity(db: Db) {
  const rows = db.pragma("integrity_check") as { integrity_check: string }[];
  check(
    rows.length === 1 &&
      rows[0]?.integrity_check === "ok" &&
      !db.prepare("PRAGMA foreign_key_check").get()
  );
  return Number(db.prepare("SELECT count(*) FROM sqlite_schema WHERE type='table'").pluck().get());
}
export function evidence(db: Db, cancel: () => void) {
  const hash = createHash("sha256");
  for (const [table, key, column] of [
    ["content_history_versions", "id", "state"],
    ["content_document_states", "state_hash", "state"],
    ["replica_events", "id", "payload"],
    ["replica_inbox", "encoding_id", "payload"],
  ]) {
    hash.update(table);
    const codec = table === "content_history_versions" ? "payload_codec" : "NULL";
    const rows = db
      .prepare(
        `SELECT ${key} AS id,${column} AS data,${codec} AS codec FROM ${table} WHERE ${column} IS NOT NULL ORDER BY rowid`
      )
      .iterate() as Iterable<{ id: string; data: Buffer; codec: string | null }>;
    for (const row of rows) {
      cancel();
      const bytes =
        table === "content_history_versions"
          ? decodeHistoryPayload(row.codec ?? "", row.data)
          : table === "content_document_states"
            ? readDocumentState(row.data)
            : readPacket(db, row.data);
      hash.update(JSON.stringify([row.id, bytes.length])).update(bytes);
    }
  }
  return hash.digest("hex");
}
async function compressHistory(
  db: Db,
  cancel: () => void,
  progress: (event: SpaceOptimizationProgressEvent) => void
) {
  const cutoff = Date.now() - policy.coldAfterDays * 86400000;
  const select = db.prepare(cold),
    write = db.prepare(update);
  let after_time: number | null = null,
    after_document: string | null = null,
    after_sequence: number | null = null;
  for (let count = 0; ; count++) {
    cancel();
    const row = select.get({ cutoff, after_time, after_document, after_sequence }) as
      | {
          time: number;
          document_id: string;
          sequence: number;
          payload: Buffer;
          metadata: string;
          version_key: string;
          library_identity: string;
        }
      | undefined;
    if (!row) break;
    after_time = row.time;
    after_document = row.document_id;
    after_sequence = row.sequence;
    const encoded = await compressHistoryPayload(row.payload);
    if (encoded)
      check(write.run({ ...row, payload: encoded, before_payload: row.payload }).changes === 1);
    if (count % 32 === 0)
      progress({
        stage: "compact-content",
        taskCode: "compacting-records",
        completed: count + 1,
        unit: "records",
      });
  }
}
export async function optimizeSpace(
  db: Db,
  control: Int32Array,
  progress: (event: SpaceOptimizationProgressEvent) => void
): Promise<SpaceOptimizationTerminalEvent> {
  const begin = Date.now(),
    file = db.name,
    dir = directory(file),
    copy = join(dir, "snapshot.db");
  const stop = () => {
    if (Atomics.load(control, 0) === 1) throw Error("SPACE_STOPPED");
  };
  const info = inspectSpace(db, "", true);
  check(!info.busy && info.availableDiskBytes >= info.requiredTempBytes);
  check(
    ["wal", "delete", "truncate", "persist"].includes(
      String(db.pragma("journal_mode", { simple: true }))
    )
  );
  db.exec("PRAGMA foreign_keys=ON;PRAGMA synchronous=FULL");
  check(Number((db.pragma("wal_checkpoint(TRUNCATE)") as { busy: number }[])[0]?.busy) === 0);
  db.exec("BEGIN IMMEDIATE");
  let committed = false;
  let created: Snapshot | undefined;
  function cleanup() {
    if (created) removeDuplicate(created, () => check(!db.inTransaction));
  }
  try {
    check(eligible(db));
    const version = number(db, "data_version");
    progress({ stage: "create-backup", taskCode: "copying-backup-pages" });
    stop();
    // 上一次意外退出的副本不参与本次发布，更不能覆盖此后已保存的输入。
    const marker = join(dir, "owner");
    let previous: Snapshot | undefined;
    if (existsSync(dir)) {
      integrity(db);
      stop();
      previous = archiveManualInterruption(dir);
    }
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(marker, "tau-space-v1", { flag: "wx", mode: 0o600 });
    const reserved = reserveSnapshot(dir);
    created = reserved;
    const reader = new Database(file, { readonly: true, fileMustExist: true, timeout: 0 });
    try {
      await reader.backup(copy, {
        progress: ({ totalPages, remainingPages }) => {
          stop();
          progress({
            stage: "create-backup",
            taskCode: "copying-backup-pages",
            completed: totalPages - remainingPages,
            total: totalPages,
            unit: "pages",
          });
          stop();
          verifySnapshot(reserved, "-journal");
          return 2048;
        },
      });
    } finally {
      reader.close();
    }
    created = verifySnapshot(reserved, "committed");
    const backup = new Database(copy, { fileMustExist: true });
    let digest: string;
    try {
      const catalog = (conn: Db) =>
        JSON.stringify(
          conn.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name").all()
        );
      check(catalog(db) === catalog(backup));
      // 在线备份会生成新的结构版本，只有副本的结构和登记与锁定的来源完全相同才接续。
      const capture = (conn: Db) =>
        conn
          .prepare("SELECT configuration,schema_cookie FROM replica_capture_state WHERE id='main'")
          .get() as { configuration: string; schema_cookie: number } | undefined;
      const original = capture(db);
      check(JSON.stringify(original) === JSON.stringify(capture(backup)));
      if (original) {
        check(original.schema_cookie === number(db, "schema_version"));
        verifySnapshot(created);
        check(
          backup
            .prepare(
              "UPDATE replica_capture_state SET schema_cookie=? WHERE id='main' AND configuration=? AND schema_cookie=?"
            )
            .run(number(backup, "schema_version"), original.configuration, original.schema_cookie)
            .changes === 1
        );
        check(
          Number((backup.pragma("wal_checkpoint(TRUNCATE)") as { busy: number }[])[0]?.busy) === 0
        );
        created = verifySnapshot(created, "committed");
      }
      check(eligible(backup));
      integrity(backup);
      digest = evidence(backup, stop);
    } finally {
      backup.close();
    }
    const current = verifySnapshot(created);
    created = current;
    if (
      previous &&
      previous.stat.size === current.stat.size &&
      snapshotDigest(previous, stop) === snapshotDigest(current, stop)
    ) {
      removeDuplicate(previous, () => {
        stop();
        verifySnapshot(current);
      });
    }
    stop();
    progress({ stage: "compact-content", taskCode: "compacting-records" });
    await compressHistory(db, stop, progress);
    if (replica(db))
      compactReplicaPayloads(
        db,
        () => Atomics.load(control, 0) === 1,
        completed =>
          progress({
            stage: "compact-content",
            taskCode: "compacting-packets",
            completed,
            unit: "batches",
          })
      );
    stop();
    progress({ stage: "verify-integrity", taskCode: "verifying-btree" });
    const verifiedTables = integrity(db);
    check(eligible(db) && evidence(db, stop) === digest && version === number(db, "data_version"));
    check(Atomics.compareExchange(control, 0, 0, 2) === 0);
    progress({ stage: "update-credentials", taskCode: "updating-sync-credentials" });
    verifySnapshot(current);
    db.exec("COMMIT");
    committed = true;
    check(version === number(db, "data_version") && eligible(db));
    if (number(db, "freelist_count") > 0) check(packReplicaMetadata(db, true));
    progress({ stage: "restore-access", taskCode: "restoring-readwrite" });
    check(
      eligible(db) &&
        version === number(db, "data_version") &&
        integrity(db) === verifiedTables &&
        evidence(db, stop) === digest
    );
    db.prepare(
      "INSERT INTO schema_meta(key,value,updated_at) VALUES(?,'1',?) ON CONFLICT(key) DO UPDATE SET updated_at=excluded.updated_at"
    ).run(stamp, Date.now());
    check(Number((db.pragma("wal_checkpoint(TRUNCATE)") as { busy: number }[])[0]?.busy) === 0);
    cleanup();
    const afterBytes = size(file);
    return {
      kind: "completed",
      beforeBytes: info.currentBytes,
      afterBytes,
      reclaimedBytes: Math.max(0, info.currentBytes - afterBytes),
      verifiedTables,
      durationSec: Math.ceil((Date.now() - begin) / 1000),
      receipt: {
        databaseSafetyConfirmed: true,
        optimizationSucceededConfirmed: true,
        syncRecoveryConfirmed: false,
      },
    };
  } catch (error) {
    if (db.inTransaction) db.exec("ROLLBACK");
    if (!committed && !db.inTransaction) cleanup();
    if (!committed && !db.inTransaction && Atomics.load(control, 0) === 1) {
      integrity(db);
      return {
        kind: "exception",
        reason: "user-stopped",
        beforeBytes: info.currentBytes,
        receipt: {
          databaseSafetyConfirmed: true,
          optimizationSucceededConfirmed: false,
          syncRecoveryConfirmed: false,
        },
      };
    }
    throw error;
  }
}
