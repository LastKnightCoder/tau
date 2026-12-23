import type Database from "better-sqlite3";
import policy from "@tau/db-schema/document-history-policy.json";
import immutableSql from "@tau/db-schema/src/history-archive/immutable.sql?raw";
import retireSql from "@tau/db-schema/src/history-archive/retire.sql?raw";
import requiredSql from "@tau/db-schema/src/history-archive/required.sql?raw";
import pruneSql from "@tau/db-schema/src/history-archive/prune.sql?raw";
import hydrateSql from "@tau/db-schema/src/history-archive/hydrate.sql?raw";
import replicaRetireSql from "@tau/db-schema/src/history-archive/replica-retire.sql?raw";
import nextSql from "@tau/db-schema/src/history-archive/retention-next.sql?raw";
import { warnThrottled } from "../../utils/throttled-log";
import { pendingReplicaPreparation, prepareReplicaWrite } from "../database-replication/managed";
import { replicaWriteTask } from "../database-replication/write-diagnostics";

// Called inside the archive transaction, while native payload views are still available.
export function hydrateHistoryDependencies(db: Database.Database, document: string): void {
  db.prepare(requiredSql + hydrateSql).run({ document });
}

export function retainDocumentHistory(db: Database.Database, document: string, legacy = false) {
  if (legacy || db.prepare(immutableSql).pluck().get({ document }))
    return {
      retired: db.prepare(replicaRetireSql).run({ document, keep: policy.retainedRecords }).changes,
      pruned: 0,
    };
  const retired = db.prepare(retireSql).run({ document, keep: policy.retainedRecords }).changes;
  const missing = db
    .prepare(
      requiredSql +
        `SELECT 1 FROM content_history_versions
    WHERE document_id=@document AND state IS NULL AND version_key IN (SELECT version_key FROM needed) LIMIT 1`
    )
    .get({ document });
  if (missing) throw new Error("历史版本缺少必要依赖，已停止历史清理");
  const pruned = db.prepare(requiredSql + pruneSql).run({ document }).changes;
  return { retired, pruned };
}

function nonblocking<T>(db: Database.Database, work: () => T): T | undefined {
  if (!db.open || db.readonly || db.inTransaction) return;
  const timeout = db.pragma("busy_timeout", { simple: true }) as number;
  db.pragma("busy_timeout=0");
  try {
    return work();
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      typeof error.code === "string" &&
      /^(SQLITE_BUSY|SQLITE_LOCKED)/.test(error.code)
    )
      return;
    throw error;
  } finally {
    if (db.open) db.pragma(`busy_timeout=${timeout}`);
  }
}

function inspectPage(db: Database.Database, after: string | null) {
  return nonblocking(
    db,
    () =>
      db.prepare(nextSql).get({ after, keep: policy.retainedRecords }) as {
        document_id: string | null;
        next_document: string | null;
      }
  );
}

function retainCandidate(db: Database.Database, document: string) {
  return nonblocking(db, () =>
    db.transaction(() => retainDocumentHistory(db, document)).immediate()
  );
}

export function retainLibraryHistory(db: Database.Database) {
  let after: string | null = null;
  do {
    const page = inspectPage(db, after);
    if (!page) return { deferred: true, processed: false };
    if (page.document_id !== null) {
      const result = retainCandidate(db, page.document_id);
      return result
        ? { deferred: false, processed: true, ...result }
        : { deferred: true, processed: false };
    }
    after = page.next_document;
  } while (after !== null);
  return { deferred: false, processed: false };
}

const pending = new Map<Database.Database, string | null>();
let scheduled = false;

async function scan(db: Database.Database, after: string | null) {
  const preparation = pendingReplicaPreparation(db);
  if (preparation) {
    // 释放全局扫描队列，让其他库继续清理。
    void preparation.then(() => requestHistoryRetention(db));
    return;
  }
  const page = inspectPage(db, after);
  if (!page) return;
  const document = page.document_id;
  if (document !== null) {
    const ready = prepareReplicaWrite(db);
    if (ready) await ready;
    if (!replicaWriteTask.run("history-retention", () => retainCandidate(db, document))) return;
  }
  const next = document ?? page.next_document;
  if (next !== null && !pending.has(db)) pending.set(db, next);
}

function drain() {
  if (scheduled || !pending.size) return;
  scheduled = true;
  setImmediate(async () => {
    const job = pending.entries().next().value;
    if (job) {
      pending.delete(job[0]);
      try {
        await scan(...job);
      } catch (error) {
        warnThrottled("history-retention", "[history] 历史条数清理未完成，事务已回滚", error);
      }
    }
    scheduled = false;
    drain();
  });
}

export function requestHistoryRetention(db: Database.Database): void {
  if (!db.open) return;
  pending.set(db, null);
  drain();
}
