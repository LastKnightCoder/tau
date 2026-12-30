import { readContentCacheDocument } from "@tau/database-replication/main/content-cache-roots";
import appendUpdate from "@tau/db-schema/schema/collaboration-update.sql?raw";
import Database from "better-sqlite3";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import * as Y from "yjs";
import { type CollaborationSession, type DocumentHistoryStore } from "@tau/collaboration";
import { sqliteDocumentHistory } from "../content-runtime/closed-content-history";
import { prepareCollaborationCache } from "./cache-schema";
import { archiveCacheSession } from "./cache-recovery";
import { writeContentSaveLog, contentSaveError } from "./persistence-diagnostics";

export class CollaborationLocalStore {
  readonly db: Database.Database;
  readonly history: DocumentHistoryStore;
  constructor(
    private readonly directory: string,
    filename = "collaboration.db"
  ) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, filename);
    this.db = new Database(path);
    try {
      prepareCollaborationCache(this.db);
    } catch (failure) {
      if (this.db.open) this.db.close();
      throw failure;
    }
    this.history = sqliteDocumentHistory(this.db, (id, checkpoint) => {
      const budget = this.get<{ checkpoint: number; versions: number } | null>(
        `history-predecessor:${id}`,
        null
      );
      return budget?.checkpoint === checkpoint ? budget.versions : 0;
    });
  }
  get<T>(key: string, fallback: T): T {
    const row = this.db.prepare("SELECT value FROM settings WHERE key=?").get(key) as
      | { value: string }
      | undefined;
    if (!row) return fallback;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      // 坏值备份后按缺省处理，不让读取方整体失败
      const discarded = join(this.directory, "discarded");
      mkdirSync(discarded, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(discarded, `${Date.now()}-setting-${digest(Buffer.from(key)).slice(0, 16)}.json`),
        JSON.stringify({ key, value: row.value }),
        { mode: 0o600 }
      );
      this.delete(key);
      return fallback;
    }
  }
  set(key: string, value: unknown) {
    this.db
      .prepare(
        "INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
      )
      .run(key, JSON.stringify(value));
  }
  delete(key: string) {
    this.db.prepare("DELETE FROM settings WHERE key=?").run(key);
  }
  /** 元数据不可读的缓存行备份后丢弃，不阻断其他会话。 */
  list() {
    return (
      this.db.prepare("SELECT id,metadata FROM sessions").all() as {
        id: string;
        metadata: string;
      }[]
    ).flatMap(row => {
      try {
        const value = JSON.parse(row.metadata) as CollaborationSession;
        if (!value || value.id !== row.id) throw new Error("会话身份不匹配");
        return [value];
      } catch {
        this.discard(row.id, "协作缓存元数据不可读");
        return [];
      }
    });
  }
  load(id: string): {
    doc: Y.Doc;
    info: CollaborationSession;
  } {
    const started = performance.now();
    const row = this.db
      .prepare("SELECT state,state_hash,metadata FROM sessions WHERE id=?")
      .get(id) as { state: Buffer; state_hash: string | null; metadata: string } | undefined;
    if (!row) throw new Error("协作内容本地缓存不存在");
    try {
      const result = readContentCacheDocument(this.db, id);
      writeContentSaveLog("info", "正文缓存恢复完成", {
        sessionId: id,
        documentId: result.info.source?.contentDocumentId,
        contentId: result.info.source?.contentId,
        snapshotBytes: result.snapshotBytes,
        replayedUpdates: result.replayedUpdates,
        elapsedMs: Math.round(performance.now() - started),
      });
      return { doc: result.doc, info: result.info };
    } catch (error) {
      writeContentSaveLog("warn", "正文缓存恢复失败，保留原始材料", {
        sessionId: id,
        snapshotBytes: row.state.byteLength,
        elapsedMs: Math.round(performance.now() - started),
        ...contentSaveError(error),
      });
      throw error;
    }
  }
  create(session: CollaborationSession, doc: Y.Doc, encoded?: Uint8Array) {
    const state = Buffer.from(encoded ?? Y.encodeStateAsUpdate(doc));
    this.db
      .prepare(
        "INSERT INTO sessions(id,metadata,state,state_hash) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata"
      )
      .run(session.id, JSON.stringify(session), state, digest(state));
  }
  metadata(session: CollaborationSession) {
    const value = JSON.stringify(session);
    this.db
      .prepare("UPDATE sessions SET metadata=? WHERE id=? AND metadata IS NOT ?")
      .run(value, session.id, value);
  }
  append(id: string, update: Uint8Array) {
    if (!this.db.prepare("SELECT 1 FROM sessions WHERE id=?").get(id))
      throw new Error("协作缓存会话已失效，尚未保存编辑");
    this.db
      .prepare(appendUpdate)
      .run({ document: id, state: Buffer.from(update), hash: digest(update) });
  }
  compact(id: string, doc: Y.Doc) {
    const started = performance.now();
    const state = Buffer.from(Y.encodeStateAsUpdate(doc));
    const removedUpdates = this.db.transaction(() => {
      const result = this.db
        .prepare("UPDATE sessions SET state=?,state_hash=? WHERE id=?")
        .run(state, digest(state), id);
      if (result.changes !== 1) throw new Error("协作缓存会话已失效，不能清理增量");
      return this.db.prepare("DELETE FROM updates WHERE document_id=?").run(id).changes;
    })();
    writeContentSaveLog("info", "正文检查点完成", {
      sessionId: id,
      snapshotBytes: state.byteLength,
      removedUpdates,
      elapsedMs: Math.round(performance.now() - started),
    });
  }

  shouldCompact(id: string): boolean {
    const pending = this.db
      .prepare(
        "SELECT count(*) AS count,coalesce(sum(length(state)),0) AS bytes FROM updates WHERE document_id=?"
      )
      .get(id) as { count: number; bytes: number };
    return pending.count >= 128 || pending.bytes >= 512 * 1024;
  }
  /** 恢复材料与资源持有提交成功后才释放活动缓存。 */
  discard(id: string, reason: string) {
    return this.db
      .transaction(() => {
        if (!this.db.prepare("SELECT 1 FROM sessions WHERE id=?").get(id)) return;
        const batch = archiveCacheSession(this.db, id, reason);
        if (this.db.prepare("SELECT 1 FROM resources WHERE document_id=? LIMIT 1").get(id))
          this.set(`resource-backup:${id}`, true);
        this.remove(id, true);
        return batch;
      })
      .immediate();
  }
  remove(id: string, preserveResources = false) {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM updates WHERE document_id=?").run(id);
      this.db.prepare("DELETE FROM sessions WHERE id=?").run(id);
      if (!preserveResources) {
        this.db.prepare("DELETE FROM resources WHERE document_id=?").run(id);
        this.db.prepare("DELETE FROM settings WHERE key=?").run(`owner-images:${id}`);
      }
      this.db.prepare("DELETE FROM settings WHERE key=?").run(`invitation:${id}`);
      this.db.prepare("DELETE FROM settings WHERE key=?").run(`close-revision:${id}`);
      this.db.prepare("DELETE FROM settings WHERE key=?").run(`close-attempted:${id}`);
      this.db.prepare("DELETE FROM settings WHERE key=?").run(`close-confirmed:${id}`);
      this.db.prepare("DELETE FROM settings WHERE key=?").run(`close-generation:${id}`);
    })();
  }
}

const digest = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");
