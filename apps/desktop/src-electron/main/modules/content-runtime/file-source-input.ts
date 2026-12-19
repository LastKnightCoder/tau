import type Database from "better-sqlite3";
import { net } from "electron";
import { join, dirname, basename, resolve } from "node:path";
import databaseModule from "../database";
import {
  replicaDatabaseProfile,
  replicaDatabasePhysicalConnection,
} from "../database-replication/managed";
import { managedUploadId } from "@tau/shared/sync-large-files";
import { isPersistentResourceUrl } from "@tau/db-schema/content-resources";
import { resourceReferenceId } from "@tau/db-schema/replication";
import { prepareReplicaFileSource } from "../database-replication/resource-source";
import { localResourcePath } from "../collaboration/local-resource-path";
import { readFile, stat } from "node:fs/promises";
import { RecoveryRowStore } from "@tau/database-replication/recovery-rows";
import legacyDiarySql from "@tau/db-schema/src/diary/prepare-legacy.sql?raw";
import { mainReplicaMaterial } from "@tau/database-replication/main/registration";
import { mediaSourceLocation, isResourceAppearanceLiteral } from "@tau/collaboration/replication";
import { isLegacyResourcePreparation, preserveUnavailableResource } from "./legacy-resources";

export async function prepareReplicaFileInput(
  db: Database.Database,
  table: string,
  reference: string,
  check: () => void = () => undefined,
  fallback = ""
): Promise<string> {
  if (
    !reference?.startsWith("tau-resource:") &&
    !replicaDatabaseProfile(db)
      ?.tables.find(item => item.name === table)
      ?.fields.some(field =>
        field.codecReferences?.some(reference => reference.targetTable === "resource_blobs")
      )
  )
    return reference;
  return prepareReplicaFileForDatabase(db, reference || fallback, check);
}

export async function prepareReplicaFileForDatabase(
  db: Database.Database,
  reference: string,
  check: () => void,
  bindExclusions = true
): Promise<string> {
  if (reference.startsWith("tau-resource:")) {
    check();
    if (!db.prepare("SELECT 1 FROM resource_blobs WHERE id=?").get(resourceReferenceId(reference)))
      throw new Error("文件资源清单缺失，原引用保留");
    return reference;
  }
  return prepareReplicaFileSource(reference, replicaFilePreparation(db, check, bindExclusions));
}

export function replicaFilePreparation(
  db: Database.Database,
  check: () => void,
  bindExclusions = true
): Parameters<typeof prepareReplicaFileSource>[1] & {
  read(reference: string, maximumBytes?: number, foreground?: boolean): Promise<Uint8Array>;
} {
  if (db.inTransaction) throw new Error("文件资源准备不能持有业务写锁");
  const physical = replicaDatabasePhysicalConnection(db);
  const name = [...databaseModule.databases].find(
    ([, connection]) => replicaDatabasePhysicalConnection(connection) === physical
  )?.[0];
  if (!name) throw new Error("文件资源所属资料库未连接");
  const context = databaseModule.replicaResourceContext(name);
  const current = () => {
    check();
    const location = databaseModule.replicaResourceContext(name);
    const connection = databaseModule.getDatabase(name);
    if (
      !db.open ||
      !connection ||
      replicaDatabasePhysicalConnection(connection) !== physical ||
      location.locationId !== context.locationId ||
      location.directory !== context.directory
    )
      throw new Error("文件准备期间资料库来源已变化，原资料保留");
  };
  current();
  return {
    directory: join(context.directory, "resources"),
    localPath: value => localResourcePath(value, context),
    files: {
      importFile: async (path, check) => {
        const reference = await databaseModule.importReplicaResource(name, path, check ?? current);
        current();
        if (bindExclusions && resolve(dirname(path)) === resolve(context.directory, "resources"))
          db.prepare(
            "UPDATE resource_sync_blacklist SET resource_id=? WHERE file_name=? AND resource_id IS NULL"
          ).run(resourceReferenceId(reference), basename(path));
        return reference;
      },
    },
    download: url => net.fetch(url, { signal: AbortSignal.timeout(60_000) }),
    read: async (reference, maximumBytes, foreground = true) => {
      const path = await databaseModule.resolveReplicaResource(
        name,
        reference,
        current,
        foreground
      );
      if (!path) throw new Error("会话原件尚未到齐，原文件保留");
      if (maximumBytes !== undefined && (await stat(path)).size > maximumBytes)
        throw new Error("资料库附件超过共享容量，原件保留");
      const bytes = await readFile(path);
      current();
      if (maximumBytes !== undefined && bytes.byteLength > maximumBytes)
        throw new Error("资料库附件超过共享容量，原件保留");
      return bytes;
    },
    check: current,
    ...(isLegacyResourcePreparation(db)
      ? { unavailable: (reference: string) => preserveUnavailableResource(db, reference, current) }
      : {}),
  };
}

export async function prepareReplicaMediaSessionRemoval(
  db: Database.Database,
  ids: readonly string[],
  check: () => void
) {
  if (!ids.length || !replicaDatabaseProfile(db)) return;
  const source = db.prepare("SELECT source_id FROM library_identity WHERE id=1").pluck().get();
  if (typeof source !== "string" || !source) throw new Error("会话所属资料库来源缺失，原资料保留");
  const { captureMediaSessionLogs } = await import("../database-replication/prepare-pdf-sources");
  const preparation = replicaFilePreparation(db, check);
  await captureMediaSessionLogs(db, { ...preparation, source }, new Map(), new Set(ids));
  preparation.check();
}

export async function prepareReplicaMediaInput<T extends { type: string }>(
  db: Database.Database,
  table: string,
  metadata: T,
  check: () => void = () => undefined
): Promise<T> {
  const location = mediaSourceLocation(metadata);
  if (
    !location?.reference ||
    (location.field === "url" && /^https?:\/\//i.test(location.reference)) ||
    (location.field === "value" && isPersistentResourceUrl(location.reference))
  )
    return metadata;
  const reference = await prepareReplicaFileInput(db, table, location.reference, check);
  return { ...metadata, [location.field]: reference };
}

export async function prepareLegacyFileSources(
  db: Database.Database,
  table:
    | "diary_entries"
    | "articles"
    | "video_notes"
    | "audio_note_sources"
    | "web_link"
    | "transcriptions"
    | "resource_sync_blacklist",
  source: string,
  check: () => void,
  column?: "weather" | "mood"
): Promise<void> {
  if (table === "diary_entries" && !column) {
    db.transaction(() => {
      check();
      if (mainReplicaMaterial(db)) throw new Error("旧日记准备不能改写未确认复制材料，原行保留");
      db.exec(legacyDiarySql);
    })();
    for (const slot of ["weather", "mood"] as const)
      await prepareLegacyFileSources(db, table, source, check, slot);
    return;
  }
  const archive = new RecoveryRowStore(db, source, new Set([table]));
  let after: bigint | null = null;
  while (true) {
    check();
    const page = db.transaction(() => {
      const selection =
        table === "diary_entries"
          ? `id,COALESCE(${column},'{"type":"absent"}') meta_info,'{}' speakers`
          : table === "articles"
            ? "id,json_object('type','local','filePath',COALESCE(banner_bg,'')) meta_info,'{}' speakers"
            : table === "web_link"
              ? "id,json_object('type',source_type,CASE WHEN source_type='local' THEN 'filePath' ELSE 'url' END,url) meta_info,'{}' speakers"
              : table === "resource_sync_blacklist"
                ? "id,json_object('type','local','filePath',CASE WHEN resource_id IS NULL THEN '~/.editor/resources/'||file_name ELSE 'tau-resource:'||resource_id END) meta_info,'{}' speakers"
                : table === "transcriptions"
                  ? "id,json_object('type',CASE WHEN lower(source_path) LIKE 'http://%' OR lower(source_path) LIKE 'https://%' THEN 'remote' ELSE 'local' END,CASE WHEN lower(source_path) LIKE 'http://%' OR lower(source_path) LIKE 'https://%' THEN 'url' ELSE 'filePath' END,source_path) meta_info,CASE WHEN ref_count IS NULL THEN '' ELSE '{}' END speakers"
                  : table === "video_notes"
                    ? "id,meta_info,speakers,cover_path"
                    : "id,meta_info,speakers";
      const rows = db
        .prepare(`SELECT ${selection} FROM ${table} WHERE (? IS NULL OR id>?) ORDER BY id LIMIT 16`)
        .safeIntegers(true)
        .all(after, after) as {
        id: bigint;
        meta_info: string;
        speakers: string | null;
        cover_path?: string;
      }[];
      return rows.map(row => ({
        ...row,
        fingerprint: archive.fingerprint({ table, key: [row.id] }),
      }));
    })();
    if (!page.length) return;
    for (const row of page) {
      const ref = { table, key: [row.id] };
      const before = row.fingerprint;
      const current = () => {
        check();
        if (db.transaction(() => archive.fingerprint(ref))() !== before)
          throw new Error("媒体准备期间原行已变化，请重试");
      };
      const needsAppearanceImport = (value: string) =>
        !isResourceAppearanceLiteral(value) ||
        !!replicaFilePreparation(db, current).localPath(value);
      const meta: unknown = JSON.parse(row.meta_info);
      const location = mediaSourceLocation(meta);
      let reference: string | undefined;
      try {
        reference =
          location?.reference &&
          (table !== "articles" || needsAppearanceImport(location.reference)) &&
          !(["url", "value"].includes(location.field) && /^https?:\/\//i.test(location.reference))
            ? await prepareReplicaFileForDatabase(
                db,
                location.reference,
                current,
                table !== "resource_sync_blacklist"
              )
            : location?.reference;
      } catch (error) {
        current();
        if (table !== "resource_sync_blacklist") throw error;
        after = row.id;
        continue;
      }
      const metadata =
        location && reference !== location.reference
          ? JSON.stringify({ ...(meta as object), [location.field]: reference })
          : row.meta_info;
      const speakers = row.speakers === "" || row.speakers === null ? "{}" : row.speakers;
      const cover =
        row.cover_path && needsAppearanceImport(row.cover_path)
          ? await prepareReplicaFileForDatabase(db, row.cover_path, current)
          : row.cover_path;
      if (metadata !== row.meta_info || speakers !== row.speakers || cover !== row.cover_path)
        db.transaction(() => {
          current();
          archive.capture(ref, "legacy-media-source", `${table}:${row.id}`);
          if (table === "resource_sync_blacklist")
            db.prepare("UPDATE resource_sync_blacklist SET resource_id=? WHERE id=?").run(
              resourceReferenceId(reference ?? ""),
              row.id
            );
          else if (table === "diary_entries")
            db.prepare(`UPDATE diary_entries SET ${column}=? WHERE id=?`).run(metadata, row.id);
          else if (table === "articles")
            db.prepare("UPDATE articles SET banner_bg=? WHERE id=?").run(reference, row.id);
          else if (table === "video_notes")
            db.prepare(
              "UPDATE video_notes SET meta_info=?, speakers=?, cover_path=? WHERE id=?"
            ).run(metadata, speakers, cover, row.id);
          else if (table === "web_link")
            db.prepare("UPDATE web_link SET url=? WHERE id=?").run(reference, row.id);
          else if (table === "transcriptions")
            db.prepare(
              "UPDATE transcriptions SET source_path=?,ref_count=COALESCE(ref_count,1) WHERE id=?"
            ).run(reference, row.id);
          else
            db.prepare(`UPDATE ${table} SET meta_info=?, speakers=? WHERE id=?`).run(
              metadata,
              speakers,
              row.id
            );
        })();
      after = row.id;
    }
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

export async function prepareReplicaExclusion(
  db: Database.Database,
  name: string
): Promise<string | null> {
  const managed = managedUploadId(name);
  if (managed && db.prepare("SELECT 1 FROM resource_blobs WHERE id=?").get(managed)) return managed;
  if (name.startsWith("tau-resource:")) return resourceReferenceId(name);
  if (!replicaDatabaseProfile(db)?.tables.some(table => table.name === "resource_sync_blacklist"))
    return null;
  try {
    return resourceReferenceId(
      await prepareReplicaFileForDatabase(db, `~/.editor/resources/${name}`, () => undefined)
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
