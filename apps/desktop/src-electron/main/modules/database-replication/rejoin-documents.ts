import { indexCacheRecoveryPage } from "@tau/collaboration";
import { SqliteCacheRecovery } from "../collaboration/cache-recovery-store";
import type Database from "better-sqlite3";
import { basename } from "node:path";
import { prepareDurableDocuments, type DocumentDrain } from "../durable-document-lifecycle";

// 已归档的离线稿可按来源跨库名找回。保留原件和恢复持有，只退出自动接纳的来源索引。
export async function prepareRejoinRecovery(db: Database.Database, sourceId: string) {
  const port = new SqliteCacheRecovery(db);
  let after = "";
  for (;;) {
    const page = await indexCacheRecoveryPage(port, after, 32, () => undefined);
    after = page.after;
    if (!page.hasMore) break;
  }
  if ((await port.unindexed("", 1)).entries.length)
    throw new Error("REPLICA_REJOIN_RECOVERY_REQUIRED: 有未能核验归属的恢复记录");
  return () =>
    db
      .transaction(() => {
        // 独立的版本缓存也会被正文准备流程采集，不能把旧库的未发版本再次封装。
        for (const [table, column] of [
          ["document_history_payloads", "document_id"],
          ["document_history_entries", "document_id"],
          ["library_history_backup", "cache_id"],
          ["library_history_retirement_backup", "cache_id"],
        ]) {
          if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table))
            continue;
          db.prepare(`DELETE FROM ${table} WHERE CASE WHEN json_valid(${column}) THEN
            json_array_length(${column})=2 AND json_extract(${column},'$[0]')=? END`).run(sourceId);
        }
        db.prepare(`DELETE FROM settings WHERE key GLOB 'history-predecessor:*' AND
          CASE WHEN json_valid(substr(key,21)) THEN json_extract(substr(key,21),'$[0]')=? END`).run(
          sourceId
        );
        db.prepare(`UPDATE cache_recovery_adoptions SET source_key=json_array('replaced',id)
      WHERE json_extract(source_key,'$[0]')='local' AND json_extract(source_key,'$[2]')=?`).run(
          sourceId
        );
        db.prepare(`UPDATE cache_recovery_sources SET source_key=json_array('replaced',record_id),
      library_source_id=NULL,document_id=NULL,created_at=NULL WHERE library_source_id=?`).run(
          sourceId
        );
      })
      .immediate();
}

async function caches(name: string, db: Database.Database) {
  const { default: modules } = await import("../../module-init/ModuleInitManager");
  for (const id of ["local-content", "whiteboard-documents"]) {
    const result = await modules.initModule(id);
    if (!result.success) throw new Error(result.error ?? "文档保存服务尚未就绪");
  }
  const { getLocalContentRuntime } = await import("../content-runtime/composition");
  const { default: boards } = await import("../whiteboard-documents");
  const content = getLocalContentRuntime(name);
  const board = await boards.forLibrary(name);
  const source = db
    .prepare("SELECT source_id FROM replica_state WHERE id='main'")
    .pluck()
    .get() as string;
  const { libraryRegistry } = await import("../../services/library-storage/host");
  const location = libraryRegistry.location(name);
  const assertOwner = () => {
    if (
      libraryRegistry.location(name).locationId !== location.locationId ||
      libraryRegistry
        .snapshot()
        .libraries.some(
          other =>
            other.root === location.root &&
            other.locationId !== location.locationId &&
            (!other.sourceId || other.sourceId === source)
        )
    )
      throw new Error("REPLICA_REJOIN_RECOVERY_REQUIRED: 共享目录下的旧资料归属不明，原库已保留");
  };
  assertOwner();
  const detach = await prepareRejoinRecovery(content.store.db, source);
  const stamp = () =>
    [content.store.db, board.sessions.journal.db]
      .map(db =>
        db.prepare("SELECT total_changes(),data_version FROM pragma_data_version").raw().get()
      )
      .join(":");
  return {
    stamp,
    assertOwner,
    clear() {
      assertOwner();
      board.releaseLibrary(name);
      detach();
      content.releaseLibrary(name, "rejoin");
    },
  };
}

const key = "replica:rejoin-documents";
export async function resumeRejoinDocuments(db: Database.Database) {
  if (!db.prepare("SELECT 1 FROM schema_meta WHERE key=?").get(key)) return;
  const name = basename(db.name);
  const old = await caches(name, db);
  old.clear();
  db.prepare("DELETE FROM schema_meta WHERE key=?").run(key);
}

export async function rejoinDocuments(db: Database.Database) {
  if (db.memory || process.type !== "browser") return;
  const name = basename(db.name);
  const old = await caches(name, db);
  const original = old.stamp();
  let drain: DocumentDrain | undefined;
  return {
    async prepare() {
      drain = await prepareDurableDocuments({
        databaseName: name,
        reason: "database-sync",
        replace: true,
      });
      const { getPluginRegistry } = await import("../../services/plugin-workspaces");
      await getPluginRegistry().invalidateChanges(name);
    },
    stage() {
      old.assertOwner();
      if (!drain || old.stamp() !== original)
        throw new Error("REPLICA_PLAN_STALE: 原库草稿已有新修改，请重新确认");
      db.prepare("INSERT INTO schema_meta(key,value,updated_at) VALUES(?,?,?)").run(
        key,
        name,
        Date.now()
      );
    },
    commit() {
      const active = drain;
      drain = undefined;
      active?.commit();
      old.clear();
      db.prepare("DELETE FROM schema_meta WHERE key=?").run(key);
    },
    release() {
      drain?.rollback();
    },
  };
}
