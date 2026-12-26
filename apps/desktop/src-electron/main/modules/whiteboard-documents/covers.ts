import type Database from "better-sqlite3";
import { isPersistentResourceUrl } from "@tau/db-schema/content-resources";
import { RESOURCE_REFERENCE_PREFIX, resourceReferenceId } from "@tau/db-schema/replication";
import { prepareBackgroundReplicaWrite } from "../database-replication/managed";

export function checkedCover(db: Database.Database, reference: string): string {
  if (reference === "" || isPersistentResourceUrl(reference)) return reference;
  if (!reference.startsWith(RESOURCE_REFERENCE_PREFIX))
    throw new Error("请先将封面保存为资料库图片");
  const id = resourceReferenceId(reference);
  if (!db.prepare("SELECT 1 FROM resource_blobs WHERE id=?").get(id))
    throw new Error("白板封面缺少资源清单，原封面保留");
  return reference;
}

interface LegacyCover {
  id: number;
  create_time: number;
  snapshot: string;
}

async function importLocalImage(db: Database.Database, name: string, source: string) {
  const { default: host } = await import("../database");
  const { localResourcePath } = await import("../collaboration/local-resource-path");
  const { prepareLibraryResourceReference } = await import("../content-runtime/resource-reference");
  const context = host.replicaResourceContext(name);
  const file = localResourcePath(source, context);
  if (!file) return;
  return prepareLibraryResourceReference(
    { db, name },
    source,
    () => file,
    () => {
      if (!db.open || host.getDatabase(name) !== db) throw new Error("资料库已切换");
    }
  );
}

// 补录独立于主动设置。另一端即使离线补录得更晚，也不能覆盖用户的移除操作。
export async function importWhiteboardCovers(db: Database.Database, name: string) {
  const candidates = db.prepare(`SELECT id,create_time,snapshot FROM white_boards
    WHERE id>? AND cover_ref IS NULL AND imported_cover_ref IS NULL
      AND typeof(snapshot)='text' AND snapshot<>'' ORDER BY id LIMIT 64`);
  const update = db.prepare(`UPDATE white_boards SET imported_cover_ref=?
    WHERE id=? AND create_time=? AND snapshot=? AND cover_ref IS NULL AND imported_cover_ref IS NULL`);
  let cursor = 0;
  while (db.open) {
    const batch = candidates.all(cursor) as LegacyCover[];
    if (!batch.length) return;
    const pending: (LegacyCover & { reference: string })[] = [];
    for (const row of batch) {
      if (!db.open) return;
      cursor = row.id;
      const source = row.snapshot.trim();
      if (!source) continue;
      try {
        const reference =
          source.startsWith(RESOURCE_REFERENCE_PREFIX) || isPersistentResourceUrl(source)
            ? checkedCover(db, source)
            : await importLocalImage(db, name, source);
        if (reference) pending.push({ ...row, reference });
      } catch {
        // 旧快照也可能是不可解析的缓存。保留原值，不替换成空封面。
        continue;
      }
    }
    if (pending.length) {
      const preparation = prepareBackgroundReplicaWrite(db);
      if (preparation) await preparation;
      if (!db.open) return;
      db.transaction(() => {
        for (const row of pending)
          update.run(checkedCover(db, row.reference), row.id, row.create_time, row.snapshot);
      })();
    }
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}
