import { randomUUID, createHash } from "node:crypto";
import { mkdir, open, readdir, rm, writeFile } from "node:fs/promises";
import { statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { readPrefix } from "@tau/database-replication/capture-layout";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import {
  readMainReplicaProfilePath,
  rememberCapturePolicies,
  rememberMainReplicaProfileStep,
} from "@tau/database-replication/main/profile-material";
import type { ReplicaRegistration } from "@tau/database-replication/registration";
import { readVerifiedChanges } from "@tau/database-replication/changeset";
import { createReplicaChangesetFile } from "./changeset-file";
import {
  declaredMainReplicationPolicies,
  requireMainReplicationPolicies,
} from "@tau/db-schema/main-replication";
import {
  canonicalJson,
  compileReplicationProfileSync,
  replicaMetadataPolicies,
} from "@tau/db-schema/replication";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import type { ensureMainSchema } from "../main-schema";
import { mainReplicaCaptureTables } from "@tau/database-replication/main/storage";
import { activeLayout, sealLayout, isNonFactColumn } from "./capture-layout";
import { ReplicaDriver } from "./driver";

export const upgradeKey = "replica:pending-upgrade";
const upgradeId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
// 只认登记中属于同一资料库代次的路径，移动资料库后仍能接续原目录。
function ownerFiles(db: Database.Database, generation: string, historicalFiles: readonly string[]) {
  return [db.name, ...historicalFiles].map(
    file =>
      ".owner-" +
      createHash("sha256")
        .update(canonicalJson([file, generation]))
        .digest("hex")
  );
}

// 结构提交之前或最终确认之后都可能强退。仅凭目录名或 PID 无法确认归属。
export async function discardPreparations(
  db: Database.Database,
  root: string,
  generation: string,
  check: () => void,
  historicalFiles: readonly string[] = []
) {
  const base = join(root, "replica-upgrades");
  const owners = ownerFiles(db, generation, historicalFiles);
  for (const entry of await readdir(base, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || !upgradeId.test(entry.name)) continue;
    const directory = join(base, entry.name);
    const marks = (await readdir(directory, { withFileTypes: true }).catch(() => [])).filter(item =>
      item.name.startsWith(".owner-")
    );
    if (marks.length !== 1 || !marks[0].isFile() || !owners.includes(marks[0].name)) continue;
    check();
    if (!db.open || hasPendingUpgrade(db)) return;
    const lock = lockUpgradeDirectory(directory);
    if (!lock) continue;
    try {
      // 预备旧副本也持有同一把锁。获得锁后再检查提交结果，目录 ID 不复用。
      if (hasPendingUpgrade(db)) return;
    } finally {
      lock.close();
    }
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function exitingUpgradeDirectory(db: Database.Database, root: string, generation: string) {
  const raw = db
    .prepare("SELECT value FROM schema_meta WHERE key=? AND length(value)<2048")
    .pluck()
    .get(upgradeKey);
  if (typeof raw !== "string") return;
  try {
    const marker = JSON.parse(raw);
    if (
      marker?.generation === generation &&
      typeof marker.id === "string" &&
      upgradeId.test(marker.id)
    )
      return join(root, "replica-upgrades", marker.id);
  } catch {
    /* 无法核对归属的目录留给恢复。 */
  }
}
interface Boundary {
  id: string;
  sourceId: string;
  actor: string;
  epoch: string;
  generation: string;
  from: string;
  revision: number;
  through: string;
  archive?: string;
  layout?: string;
}
export interface PendingUpgrade {
  boundary: Boundary;
  directory: string;
  target: string;
  registration: ReplicaRegistration;
}
export interface DesktopSyncUpgrade extends PendingUpgrade {
  historicalFiles?: readonly string[];
  progress?: import("@tau/database-replication/progress").ReplicaProgressListener;
  current(): Promise<void>;
}

export async function fileDigest(file: string, check: () => void) {
  const digest = createHash("sha256");
  const buffer = Buffer.allocUnsafe(512 * 1024);
  const source = await open(file, "r");
  try {
    for (;;) {
      check();
      const { bytesRead } = await source.read(buffer, 0, buffer.length, null);
      if (!bytesRead) return digest.digest("hex");
      digest.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await source.close();
  }
}

function invalid(): never {
  throw new Error("REPLICA_UPGRADE_STALE: 同步升级边界与原库或登记不符，原资料保留");
}

export function hasPendingUpgrade(db: Database.Database) {
  return !!db.prepare("SELECT 1 FROM schema_meta WHERE key=?").get(upgradeKey);
}

export function checkUpgrade(db: Database.Database, boundary: Boundary) {
  if (
    !db
      .prepare("SELECT 1 FROM schema_meta WHERE key=? AND value=?")
      .get(upgradeKey, canonicalJson(boundary))
  )
    invalid();
}

// 规划工作库和逆向改写的 WAL 可能同时达到整库量级。旧副本转换还需要一份私有输入。
function availableSpace(directory: string) {
  let disk;
  try {
    disk = statfsSync(directory, { bigint: true });
  } catch {
    return 0n;
  }
  return disk.bavail * disk.bsize;
}

// 独立空库只持有操作系统文件锁，进程退出即释放，不阻塞业务库写入。
function lockUpgradeDirectory(root: string) {
  const lock = new Database(join(root, "planning.lock"), { timeout: 0 });
  try {
    lock.exec("BEGIN IMMEDIATE");
    return lock;
  } catch (error) {
    lock.close();
    if (error instanceof Error && Reflect.get(error, "code") === "SQLITE_BUSY") return;
    throw error;
  }
}

export async function prepareUpgradeDirectory(
  root: string,
  db: Database.Database,
  generation: string,
  historicalFiles: readonly string[] = []
) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const lock = lockUpgradeDirectory(root);
  if (!lock) throw new Error("REPLICA_CAPTURE_PENDING: 同一资料库正在规划升级");
  try {
    const owners = ownerFiles(db, generation, historicalFiles);
    const entries = await readdir(root, { withFileTypes: true });
    const marks = entries.filter(item => item.name.startsWith(".owner-"));
    if (marks.length > 1 || marks.some(item => !item.isFile() || !owners.includes(item.name)))
      invalid();
    if (!marks.length) await writeFile(join(root, owners[0]), "", { flag: "wx", mode: 0o600 });
    for (const item of entries) {
      if (item.isDirectory() && /^planning-\d+-[a-zA-Z0-9]{6}$/.test(item.name))
        await rm(join(root, item.name), { recursive: true, force: true });
    }
    return () => lock.close();
  } catch (error) {
    lock.close();
    throw error;
  }
}

const reserve = 64n * 1024n * 1024n;
function workspaceSize(db: Database.Database, copies: number) {
  const size =
    BigInt(db.pragma("page_count", { simple: true }) as bigint) *
    BigInt(db.pragma("page_size", { simple: true }) as bigint);
  return size * BigInt(copies);
}

export function checkUpgradeSpace(db: Database.Database, boundary: Boundary, workspace?: string) {
  const archive = boundary.archive && !(boundary.layout && readPrefix(db));
  checkUpgradeReserve(workspace ?? tmpdir(), workspaceSize(db, archive ? 3 : 2));
  checkUpgradeReserve(db.name);
}

export function checkUpgradeReserve(directory: string, required = 0n) {
  if (availableSpace(directory) < required + reserve)
    throw new Error("REPLICA_STORAGE_FULL: 后台升级空间不足，已保存的本机编辑保留");
}

function current(db: Database.Database) {
  const catalog = readReplicationCatalog(db);
  const policies = requireMainReplicationPolicies(catalog);
  const profile = compileReplicationProfileSync(
    catalog,
    { ...policies, ...replicaMetadataPolicies },
    bytes => createHash("sha256").update(bytes).digest("hex")
  );
  return { profile, tables: mainReplicaCaptureTables(policies) };
}

// 结构变化与待处理标记同时提交。只有旧队列非空才需要保留能按原表布局逆放的数据库。
export async function prepareLocalSchema(
  db: Database.Database,
  registration: ReplicaRegistration,
  from: string,
  root: string,
  migrate: typeof ensureMainSchema,
  check: () => void,
  historicalFiles: readonly string[] = []
): Promise<PendingUpgrade> {
  const driver = new ReplicaDriver({}, db);
  const { sourceId, generation, epoch, actor } = registration;
  const identity = { sourceId, generation, epoch, actor, from, revision: SCHEMA_REVISION };
  const read = db.prepare(
    "SELECT CASE WHEN length(value)<2048 THEN value END AS value FROM schema_meta WHERE key=?"
  );
  const saved = read.get(upgradeKey) as { value: string | null } | undefined;
  const folder = (id: string) => join(root, "replica-upgrades", id);
  const active =
    db
      .prepare(
        "SELECT json_extract(configuration,'$.writeLayout.id') FROM replica_capture_state WHERE id='main'"
      )
      .pluck()
      .get() ?? undefined;
  let boundary: Boundary;
  const version = Number(
    db.prepare("SELECT value FROM schema_meta WHERE key='main_schema_version'").pluck().get()
  );
  const resume = (previous: Boundary | null) => {
    const path = readMainReplicaProfilePath(db, registration);
    const last = path.steps.at(-1);
    if (
      !last ||
      last.schemaRevision > version ||
      !path.steps.some(step => step.profile === from) ||
      (!previous && last.profile !== from) ||
      !Number.isSafeInteger(version) ||
      version <= 0 ||
      version > SCHEMA_REVISION
    )
      invalid();
    const seal = sealLayout(
      db,
      { sourceId, generation, actor, epoch, profileHash: last.profile },
      saved?.value ?? null,
      version
    );
    let installed: PendingUpgrade | undefined;
    check();
    const declared = declaredMainReplicationPolicies();
    driver.start(seal.tables.filter(name => (declared[name]?.scope ?? "fact") === "fact"));
    try {
      const beforeCommit = () => {
        check();
        if (!db.inTransaction || installed) invalid();
        if (previous) checkUpgrade(db, previous);
        const { profile, tables } = current(db);
        // 共表的投影和本机列允许回填，行增删和事实列变化必须保留原库。
        let spool: ReturnType<typeof createReplicaChangesetFile> | undefined;
        try {
          driver.writeChanges(bytes =>
            (spool ??= createReplicaChangesetFile(tmpdir())).write(bytes)
          );
          if (spool)
            readVerifiedChanges(spool.seal(), read =>
              driver.visitChanges(read, row => {
                const table = profile.tables.find(entry => entry.name === row.table);
                if (
                  !table ||
                  row.operation !== "update" ||
                  row.newValues.length !== table.columns.length ||
                  row.newValues.some(
                    (value, index) =>
                      value !== undefined &&
                      (row.primaryKey[index] ||
                        !isNonFactColumn(table.columnScopes[table.columns[index].name]))
                  )
                )
                  throw new Error("REPLICA_UPGRADE_STALE: 结构迁移改变了旧业务值，原库保留");
              })
            );
        } finally {
          spool?.close();
        }
        rememberMainReplicaProfileStep(db, registration, profile, SCHEMA_REVISION);
        rememberCapturePolicies(db, profile, SCHEMA_REVISION);
        const layout = seal.install(
          { sourceId, generation, actor, epoch, profileHash: profile.hash, tables },
          SCHEMA_REVISION
        );
        const next = {
          ...identity,
          id: previous?.id ?? randomUUID(),
          through: previous?.through ?? "0",
          ...(previous?.archive ? { archive: previous.archive } : {}),
          layout,
        };
        const value = canonicalJson(next);
        const changed = previous
          ? db
              .prepare("UPDATE schema_meta SET value=?,updated_at=? WHERE key=? AND value=?")
              .run(value, Date.now(), upgradeKey, saved?.value)
          : db
              .prepare("INSERT INTO schema_meta(value,updated_at,key) VALUES(?,?,?)")
              .run(value, Date.now(), upgradeKey);
        if (changed.changes !== 1) invalid();
        installed = {
          boundary: next,
          registration,
          target: profile.hash,
          directory: folder(next.id),
        };
      };
      migrate(db, { check, beforeCommit });
      if (!installed && !previous && version === SCHEMA_REVISION)
        db.transaction(beforeCommit).immediate();
    } finally {
      driver.stop();
    }
    if (!installed) invalid();
    return installed;
  };
  if (saved) {
    if (!saved.value) invalid();
    let value;
    try {
      value = JSON.parse(saved.value);
    } catch {
      invalid();
    }
    if (
      !value ||
      value.layout !== active ||
      !Number.isSafeInteger(value.revision) ||
      value.revision <= 0 ||
      value.revision > SCHEMA_REVISION ||
      value.revision !== version ||
      (value.layout !== undefined &&
        (typeof value.layout !== "string" || !/^[0-9a-f]{64}$/.test(value.layout))) ||
      typeof value.id !== "string" ||
      !upgradeId.test(value.id) ||
      typeof value.through !== "string" ||
      !/^(0|[1-9][0-9]{0,18})$/.test(value.through) ||
      (value.through !== "0" &&
        (typeof value.archive !== "string" || !/^[a-f0-9]{64}$/.test(value.archive)))
    )
      invalid();
    boundary = {
      ...identity,
      revision: value.revision,
      ...(value.layout ? { layout: value.layout } : {}),
      id: value.id,
      through: value.through,
      ...(value.through === "0" ? {} : { archive: value.archive }),
    };
    if (saved.value !== canonicalJson(boundary) || BigInt(boundary.through) > 9223372036854775807n)
      invalid();
    if (boundary.revision < SCHEMA_REVISION) return resume(boundary);
    if (boundary.layout) {
      const { profile, tables } = current(db);
      activeLayout(
        db,
        boundary.layout,
        { sourceId, generation, actor, epoch, profileHash: profile.hash, tables },
        true
      );
      if (readMainReplicaProfilePath(db, registration).steps.at(-1)?.profile !== profile.hash)
        invalid();
      return { boundary, registration, target: profile.hash, directory: folder(boundary.id) };
    }
  } else {
    if (active !== undefined) invalid();
    const stamp = driver.stamp();
    await discardPreparations(db, root, generation, check, historicalFiles);
    if (stamp !== driver.stamp()) invalid();
    const through = String(
      db
        .prepare("SELECT coalesce(max(id),0) FROM replica_capture_batches")
        .safeIntegers()
        .pluck()
        .get()
    );
    if (through === "0" && db.prepare("SELECT 1 FROM replica_capture_parts LIMIT 1").get())
      invalid();
    // 前台只允许小库为旧迁移保留一次性副本，大库按布局封口并在后台核验。
    const size = workspaceSize(db, 1);
    if (through !== "0" && (size >= reserve || availableSpace(root) < size + reserve))
      return resume(null);
    const id = randomUUID();
    boundary = { ...identity, id, through };
    const directory = folder(id);
    let migrating = false;
    let release: (() => void) | undefined;
    try {
      if (through !== "0") {
        await mkdir(join(root, "replica-upgrades"), { recursive: true, mode: 0o700 });
        await mkdir(directory, { mode: 0o700 });
        release = await prepareUpgradeDirectory(directory, db, generation);
        const file = join(directory, "original.db");
        await db.backup(file, {
          progress: ({ totalPages, remainingPages }) => {
            check();
            if ((totalPages - remainingPages) % 8192 < 128 && availableSpace(directory) < reserve)
              throw new Error("REPLICA_STORAGE_FULL");
            return 128;
          },
        });
        boundary.archive = await fileDigest(file, check);
      }
      check();
      if (stamp !== driver.stamp()) invalid();
      const record = () => {
        check();
        rememberCapturePolicies(db, current(db).profile, SCHEMA_REVISION);
        db.prepare("INSERT INTO schema_meta(key,value,updated_at) VALUES(?,?,?)").run(
          upgradeKey,
          canonicalJson(boundary),
          Date.now()
        );
      };
      migrating = true;
      migrate(db, { check, beforeCommit: record });
      if (!read.get(upgradeKey)) db.transaction(record).immediate();
    } catch (error) {
      release?.();
      release = undefined;
      if (boundary.through !== "0" && !read.get(upgradeKey)) {
        await rm(directory, { recursive: true, force: true });
        if (
          !migrating &&
          error instanceof Error &&
          (error.message === "REPLICA_STORAGE_FULL" ||
            ["ENOSPC", "SQLITE_FULL"].includes(Reflect.get(error, "code"))) &&
          stamp === driver.stamp()
        )
          return resume(null);
      }
      throw error;
    } finally {
      release?.();
    }
  }
  check();
  const stamp = driver.stamp();
  const { profile } = current(db);
  check();
  db.transaction(() => {
    if (stamp !== driver.stamp()) invalid();
    checkUpgrade(db, boundary);
    const path = readMainReplicaProfilePath(db, registration);
    if (!path.steps.some(step => step.profile === from)) invalid();
    rememberMainReplicaProfileStep(db, registration, profile, SCHEMA_REVISION);
  }).immediate();
  return { boundary, registration, target: profile.hash, directory: folder(boundary.id) };
}
