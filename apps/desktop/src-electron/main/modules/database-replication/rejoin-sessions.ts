import type Database from "better-sqlite3";
import { lstatSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createHash } from "node:crypto";

function directory(db: Database.Database) {
  if (db.memory || !db.name) return;
  const parent = join(dirname(db.name), "sessions");
  const info = lstatSync(parent, { throwIfNoEntry: false });
  if (info && !info.isDirectory()) throw new Error("REPLICA_SESSION_PATH_INVALID");
  return join(parent, basename(db.name, ".db"));
}

export function rejoinSessionStamp(db: Database.Database) {
  const root = directory(db);
  if (!root || !lstatSync(root, { throwIfNoEntry: false })) return "";
  const hash = createHash("sha256");
  function visit(path: string) {
    const info = lstatSync(path, { bigint: true });
    if (!info.isDirectory() && !info.isFile()) throw new Error("REPLICA_SESSION_PATH_INVALID");
    hash.update(
      JSON.stringify([
        basename(path),
        String(info.dev),
        String(info.ino),
        String(info.size),
        String(info.mtimeNs),
      ])
    );
    if (info.isDirectory()) for (const child of readdirSync(path).sort()) visit(join(path, child));
  }
  visit(root);
  return hash.digest("hex");
}

// 仅消费本轮提交记录指向的原会话目录。换名后中断时不能把新会话再次移走。
export function finishRejoinSessions(db: Database.Database) {
  const stamp = db
    .prepare("SELECT value FROM schema_meta WHERE key='replica:rejoin-sessions'")
    .pluck()
    .get();
  if (stamp === undefined) return;
  const root = directory(db);
  if (!root || typeof stamp !== "string" || !/^[0-9a-f]{64}$/.test(stamp))
    throw new Error("REPLICA_SESSION_PATH_INVALID");
  const discarded = join(dirname(root), ".replaced-" + stamp);
  const moved = lstatSync(discarded, { throwIfNoEntry: false });
  if (moved && !moved.isDirectory()) throw new Error("REPLICA_SESSION_PATH_INVALID");
  if (!moved) {
    const current = rejoinSessionStamp(db);
    if (current && current !== stamp) throw new Error("REPLICA_PLAN_STALE");
    if (current) renameSync(root, discarded);
  }
  rmSync(discarded, { recursive: true, force: true });
  db.prepare("DELETE FROM schema_meta WHERE key='replica:rejoin-sessions'").run();
}
