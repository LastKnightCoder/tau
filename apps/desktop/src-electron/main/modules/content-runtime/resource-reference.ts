import { activationDiagnostics } from "../database-replication/activation-diagnostics";
import type Database from "better-sqlite3";
import { realpath } from "node:fs/promises";
import { lstatSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { assertContentResourceUrl, isSafeResource } from "@tau/collaboration";
import { resourceFileManifest } from "../database-replication/resource-manifest";
import { createHash } from "node:crypto";
import {
  RESOURCE_REFERENCE_PREFIX,
  readResourceMaterial,
  resourceReferenceId,
  createUnavailableResource,
  canonicalJson,
  type UnavailableResource,
} from "@tau/db-schema/replication";
import databaseModule from "../database";
import { mainReplicaMaterial } from "@tau/database-replication/main/registration";
import {
  initialContentBackup,
  isLegacyResourcePreparation,
  missingResourceReason,
  preserveUnavailableResource,
} from "./legacy-resources";

function outsideRoot(relativePath: string) {
  return relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath);
}

export interface ContentResourceRecovery {
  backedUp: (backup: Database.Database, reference: string) => boolean;
  onMissing: (check: () => void) => void;
}

function managedOriginal(directory: string, id: string) {
  const root = join(directory, "resources");
  for (const path of [root, join(root, "blobs")]) {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info && !info.isDirectory()) throw new Error("资源缓存目录不是普通目录");
  }
  for (const path of [join(root, "blobs", id + ".bin"), join(root, "tau-blob-" + id + ".bin")]) {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) continue;
    if (!info.isFile()) throw new Error("资源来源不是普通文件");
    return path;
  }
}

export async function prepareLibraryResourceReference(
  database: { name: string; db: Database.Database },
  reference: string,
  resolvePath: (reference: string) => string | null,
  check: () => void,
  field = "",
  retained?: (reference: string) => boolean,
  mode: "import" | "verify" | ContentResourceRecovery = "import"
): Promise<string> {
  const trace = activationDiagnostics();
  const detail = trace && {
    managed: reference.startsWith(RESOURCE_REFERENCE_PREFIX),
    collaboration: reference.startsWith("tau-collab"),
    blob: reference.startsWith("blob:"),
    inline: reference.startsWith("data:"),
    remote: /^https?:/i.test(reference),
    absolute: isAbsolute(reference),
    banner: field === "bannerBg",
  };
  trace?.at("resource-resolve", detail);
  const context = databaseModule.replicaResourceContext(database.name);
  const assertCurrent = () => {
    check();
    const current = databaseModule.replicaResourceContext(database.name);
    if (
      databaseModule.getDatabase(database.name) !== database.db ||
      current.locationId !== context.locationId ||
      current.directory !== context.directory
    )
      throw new Error("资源准备期间资料库来源已变化，原正文保留");
  };
  assertCurrent();
  if (reference.startsWith(RESOURCE_REFERENCE_PREFIX)) {
    const id = resourceReferenceId(reference);
    if (typeof mode !== "object") {
      if (!database.db.prepare("SELECT 1 FROM resource_blobs WHERE id=?").get(id))
        throw new Error("资源清单尚未接收，原引用保留");
      return reference;
    }
    const manifest = "SELECT manifest FROM resource_blobs WHERE id=?";
    const raw = database.db.prepare(manifest).pluck().get(id);
    if (typeof raw === "string") {
      const material = readResourceMaterial(JSON.parse(raw), bytes =>
        createHash("sha256").update(bytes).digest("hex")
      );
      if (material.rootHash !== id) throw new Error("资源身份与清单不一致");
      return reference;
    }
    const backup = initialContentBackup(database.db);
    if (
      !backup ||
      raw !== undefined ||
      mainReplicaMaterial(database.db) ||
      backup.prepare(manifest).get(id) ||
      !mode.backedUp(backup, reference)
    )
      throw new Error("资源清单尚未接收，原引用保留");
    const checkBackup = () => {
      assertCurrent();
      if (initialContentBackup(database.db) !== backup)
        throw new Error("启用备份已变化，原引用保留");
    };
    const original = managedOriginal(context.directory, id);
    if (original) {
      trace?.at("resource-rebuild", detail);
      return databaseModule.importReplicaResource(database.name, original, checkBackup, id);
    }
    const checkMissing = () => {
      checkBackup();
      if (database.db.prepare(manifest).get(id) || managedOriginal(context.directory, id))
        throw new Error("资源准备期间原件或清单已变化，请重试");
    };
    mode.onMissing(checkMissing);
    return preserveUnavailableResource(
      database.db,
      reference,
      checkMissing,
      "legacy-original-missing"
    );
  }
  const verified = (material: { rootHash: string }) => {
    assertCurrent();
    const saved = database.db
      .prepare("SELECT manifest FROM resource_blobs WHERE id=?")
      .pluck()
      .get(material.rootHash);
    if (saved !== canonicalJson(material)) throw new Error("历史资源来源与已存清单不符");
    return RESOURCE_REFERENCE_PREFIX + material.rootHash;
  };
  const unavailable = (reason: UnavailableResource["reason"]) => {
    if (mode !== "verify")
      return preserveUnavailableResource(database.db, reference, assertCurrent, reason);
    const source = database.db
      .prepare("SELECT source_id FROM library_identity WHERE id=1")
      .pluck()
      .get();
    if (typeof source !== "string") throw new Error("历史资源缺少来源");
    return verified(
      createUnavailableResource(
        source,
        reference,
        bytes => createHash("sha256").update(bytes).digest("hex"),
        reason
      )
    );
  };
  const preserveUnresolved = () => unavailable("legacy-source-unresolved");
  const path = resolvePath(reference);
  if (!path) {
    assertContentResourceUrl(reference, field, retained);
    if (isSafeResource(reference, field) && !reference.startsWith("tau-collab")) return reference;
    if (isLegacyResourcePreparation(database.db)) return preserveUnresolved();
    throw new Error("本机资源来源不可用，原引用保留");
  }
  if (database.db.inTransaction) throw new Error("资源读取不能持有业务写锁");
  trace?.at("resource-root", detail);
  const directory = join(context.directory, "resources");
  const root = await realpath(directory);
  let actual: string;
  try {
    trace?.at("resource-file", detail);
    actual = await realpath(path);
  } catch (error) {
    assertCurrent();
    if (
      (error as NodeJS.ErrnoException).code === "ENOENT" &&
      isLegacyResourcePreparation(database.db)
    ) {
      const within = relative(directory, path);
      if (!within) throw error;
      if (outsideRoot(within)) return preserveUnresolved();
      let parent = dirname(path);
      for (;;) {
        let actualParent: string;
        try {
          actualParent = await realpath(parent);
        } catch (missing) {
          if ((missing as NodeJS.ErrnoException).code !== "ENOENT" || dirname(parent) === parent)
            throw missing;
          parent = dirname(parent);
          continue;
        }
        assertCurrent();
        if (outsideRoot(relative(root, actualParent))) throw error;
        return unavailable(missingResourceReason(reference));
      }
    }
    throw error;
  }
  assertCurrent();
  const within = relative(root, actual);
  if (!within || outsideRoot(within)) {
    // 旧库只保全外部来源，不导入库外字节；库内链接越界仍拒绝。
    if (
      within &&
      isLegacyResourcePreparation(database.db) &&
      outsideRoot(relative(directory, path))
    )
      return preserveUnresolved();
    throw new Error("库外文件尚未导入托管资源，原引用保留");
  }
  if (mode === "verify") return verified(await resourceFileManifest(actual, assertCurrent));
  trace?.at("resource-import", detail);
  return databaseModule.importReplicaResource(database.name, actual, assertCurrent);
}
