import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { checkHistoryResourceBudget } from "@tau/collaboration";
import type { historyCachePrefix } from "./library-history";

// 分批核验期间其他正文可能自动关闭。只绑定本篇的原始行，分片即使沿用序号也要重新比对。
export function historyRecoveryInputs(
  db: Database.Database,
  cache: Database.Database,
  document: string,
  contentId: number,
  { history, session }: ReturnType<typeof historyCachePrefix>
) {
  const digest = createHash("sha256");
  const include = (connection: Database.Database, sql: string, key: string | number) => {
    const rows = connection.prepare(sql).raw().safeIntegers(true).iterate(key) as Iterable<
      (string | bigint | Buffer | null)[]
    >;
    let count = 0,
      bytes = 0;
    digest.update(sql);
    for (const row of rows) {
      count++;
      for (const field of row) {
        const value = Buffer.isBuffer(field) ? field : String(field);
        const size = Buffer.byteLength(value);
        bytes += size;
        checkHistoryResourceBudget(count, bytes);
        digest.update(typeof field + ":" + size + ":").update(value);
      }
    }
  };
  include(db, "SELECT * FROM content_documents WHERE content_id=?", contentId);
  include(db, "SELECT * FROM content_document_states WHERE content_id=?", contentId);
  include(
    db,
    `SELECT v.*,r.data FROM content_history_versions v
    LEFT JOIN content_history_resources r ON r.version_id=v.id WHERE v.document_id=? ORDER BY v.id`,
    document
  );
  include(
    db,
    "SELECT version_id FROM content_history_retirements WHERE document_id=? ORDER BY version_id",
    document
  );
  for (const [connection, key] of [
    [db, document],
    [cache, history],
  ] as const) {
    include(
      connection,
      "SELECT * FROM document_history_entries WHERE document_id=? ORDER BY sequence",
      key
    );
    include(
      connection,
      "SELECT * FROM document_history_payloads WHERE document_id=? ORDER BY sequence,part",
      key
    );
  }
  include(cache, "SELECT * FROM sessions WHERE id=?", session);
  include(cache, "SELECT * FROM updates WHERE document_id=? ORDER BY id", session);
  return digest.digest("hex");
}
