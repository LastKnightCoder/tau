import { activationDiagnostics } from "../database-replication/activation-diagnostics";
import { statSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import type Database from "better-sqlite3";
import * as Y from "yjs";
import {
  collectNodeDocumentResources,
  isLocalAssetReference,
  ASSET_PREFIX,
} from "@tau/collaboration";
import {
  isUnavailableResource,
  readResourceMaterial,
  resourceReferenceId,
  type UnavailableResource,
} from "@tau/db-schema/replication";
import { createHash } from "node:crypto";
import { rememberUnavailableResource } from "@tau/database-replication/main/unavailable-resources";
import { mainReplicaMaterial } from "@tau/database-replication/main/registration";
import { RecoveryRowStore } from "@tau/database-replication/recovery-rows";
import { replicaDatabasePhysicalConnection } from "../database-replication/managed";

export function backupIdentity(file: string) {
  const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
  if (stat?.isFile()) return [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(":");
}

const preparation = new AsyncLocalStorage<{
  db: Database.Database;
  backup?: Database.Database;
  identity?: string;
}>();
export function withLegacyResourcePreparation<T>(
  db: Database.Database,
  body: () => T,
  initialBackup?: Database.Database,
  identity = initialBackup?.open && initialBackup.readonly
    ? backupIdentity(initialBackup.name)
    : undefined
): T {
  const backup = initialBackup?.readonly && initialBackup.open ? initialBackup : undefined;
  return preparation.run(
    {
      db: replicaDatabasePhysicalConnection(db),
      backup,
      identity,
    },
    body
  );
}
export const isLegacyResourcePreparation = (db: Database.Database) =>
  preparation.getStore()?.db === replicaDatabasePhysicalConnection(db);

export function initialContentBackup(db: Database.Database) {
  const scope = preparation.getStore();
  if (
    scope?.backup?.open &&
    scope.identity &&
    isLegacyResourcePreparation(db) &&
    backupIdentity(scope.backup.name) === scope.identity
  )
    return scope.backup;
}

export const missingResourceReason = (reference: string): UnavailableResource["reason"] =>
  isLocalAssetReference(reference) || reference.startsWith(ASSET_PREFIX)
    ? "legacy-source-unresolved"
    : "legacy-original-missing";

export function preserveUnavailableResource(
  db: Database.Database,
  reference: string,
  check: () => void,
  reason: UnavailableResource["reason"] = missingResourceReason(reference)
) {
  if (!isLegacyResourcePreparation(db))
    throw new Error("RESOURCE_ORIGINAL_UNAVAILABLE: 历史资源原件暂不可用，原引用已保留");
  const result = rememberUnavailableResource(db, reference, check, reason);
  activationDiagnostics()?.unavailable();
  return result;
}

/** 正文投影写入前同事务保全原行；后台准备的异步权限不会传给其他本机编辑。 */
export function preserveUnavailableContentRows(
  db: Database.Database,
  contentId: number,
  state: Uint8Array
) {
  if (!isLegacyResourcePreparation(db)) return;
  const doc = new Y.Doc({ gc: false });
  let unavailable = false;
  try {
    Y.applyUpdate(doc, state);
    for (const reference of collectNodeDocumentResources(doc)) {
      if (!reference.startsWith("tau-resource:")) continue;
      const raw = db
        .prepare("SELECT manifest FROM resource_blobs WHERE id=?")
        .pluck()
        .get(resourceReferenceId(reference));
      if (
        typeof raw === "string" &&
        isUnavailableResource(
          readResourceMaterial(JSON.parse(raw), bytes =>
            createHash("sha256").update(bytes).digest("hex")
          )
        )
      ) {
        unavailable = true;
        break;
      }
    }
  } finally {
    doc.destroy();
  }
  if (!unavailable) return;
  captureOriginalRows(db, contentId);
}

/** 缓存可能先于主库持久化。先保全原行，确保中断后普通投影也不会丢失原引用。 */
export function preserveBeforeMissingReplacement(
  db: Database.Database,
  contentId: number,
  verify: () => void,
  missingChecks: readonly (() => void)[]
) {
  db.transaction(() => {
    verify();
    if (!initialContentBackup(db) || mainReplicaMaterial(db))
      throw new Error("启用备份或登记状态已变化，原正文保留");
    // 已封口版本不会再次生成清单，仍须核对原资源依赖。
    const missing = db
      .prepare(`SELECT 1 FROM content_documents d
      JOIN content_history_versions v ON v.document_id=d.document_id
      JOIN content_history_resources r ON r.version_id=v.id,
      json_each(r.data,'$.resources') AS resource
      WHERE d.content_id=? AND NOT EXISTS
        (SELECT 1 FROM resource_blobs b WHERE b.id=resource.value) LIMIT 1`)
      .get(contentId);
    if (missing) throw new Error("历史资源缺少清单，原正文保留");
    captureOriginalRows(db, contentId);
    for (const check of missingChecks) check();
  }).immediate();
}

function captureOriginalRows(db: Database.Database, contentId: number) {
  if (!db.inTransaction) throw new Error("历史缺件正文保全必须与投影同事务");
  const source = db.prepare("SELECT source_id FROM library_identity WHERE id=1").pluck().get();
  if (typeof source !== "string") throw new Error("历史正文来源身份缺失");
  const tables = [
    "contents",
    "content_documents",
    "content_document_states",
    "content_document_blocks",
    "content_document_node_blocks",
    "content_document_block_counts",
  ];
  const archive = new RecoveryRowStore(db, source, new Set(tables));
  for (const table of tables) {
    const key =
      table === "content_document_blocks"
        ? ",block_id"
        : table === "content_document_node_blocks"
          ? ",node_id"
          : "";
    const column = table === "contents" ? "id" : "content_id";
    const rows = db
      .prepare(`SELECT ${column}${key} FROM ${table} WHERE ${column}=?`)
      .raw()
      .safeIntegers(true)
      .all(contentId) as [bigint, ...string[]][];
    for (const key of rows)
      archive.capture({ table, key }, "legacy-resource-original-missing", `content:${contentId}`);
  }
}
