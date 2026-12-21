import { randomUUID, createHash } from "node:crypto";
import { mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import {
  readMainReplicaProfilePath,
  rememberMainReplicaProfileStep,
} from "@tau/database-replication/main/profile-material";
import type { ReplicaRegistration } from "@tau/database-replication/registration";
import { requireMainReplicationPolicies } from "@tau/db-schema/main-replication";
import {
  canonicalJson,
  compileReplicationProfile,
  replicaMetadataPolicies,
} from "@tau/db-schema/replication";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import type { ensureMainSchema } from "../main-schema";
import { ReplicaDriver } from "./driver";

export const upgradeKey = "replica:pending-upgrade";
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
}
export interface PendingUpgrade {
  boundary: Boundary;
  directory: string;
  target: string;
  registration: ReplicaRegistration;
}
export interface DesktopSyncUpgrade extends PendingUpgrade {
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

// 结构变化与待处理标记同时提交。只有旧队列非空才需要保留能按原表布局逆放的数据库。
export async function prepareLocalSchema(
  db: Database.Database,
  registration: ReplicaRegistration,
  from: string,
  root: string,
  migrate: typeof ensureMainSchema,
  check: () => void
): Promise<PendingUpgrade> {
  const driver = new ReplicaDriver({}, db);
  const { sourceId, generation, epoch, actor } = registration;
  const identity = { sourceId, generation, epoch, actor, from, revision: SCHEMA_REVISION };
  const read = db.prepare(
    "SELECT CASE WHEN length(value)<2048 THEN value END AS value FROM schema_meta WHERE key=?"
  );
  const saved = read.get(upgradeKey) as { value: string | null } | undefined;
  const folder = (id: string) => join(root, "replica-upgrades", id);
  let boundary: Boundary;
  if (saved) {
    if (!saved.value) invalid();
    const value = JSON.parse(saved.value);
    if (
      !value ||
      typeof value.id !== "string" ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.id) ||
      typeof value.through !== "string" ||
      !/^(0|[1-9][0-9]{0,18})$/.test(value.through) ||
      (value.through !== "0" &&
        (typeof value.archive !== "string" || !/^[a-f0-9]{64}$/.test(value.archive)))
    )
      invalid();
    boundary = {
      ...identity,
      id: value.id,
      through: value.through,
      ...(value.through === "0" ? {} : { archive: value.archive }),
    };
    if (saved.value !== canonicalJson(boundary)) invalid();
  } else {
    const stamp = driver.stamp();
    const through = String(
      db
        .prepare("SELECT coalesce(max(id),0) FROM replica_capture_batches")
        .safeIntegers()
        .pluck()
        .get()
    );
    if (through === "0" && db.prepare("SELECT 1 FROM replica_capture_parts LIMIT 1").get())
      invalid();
    const id = randomUUID();
    boundary = { ...identity, id, through };
    const directory = folder(id);
    try {
      if (through !== "0") {
        await mkdir(join(root, "replica-upgrades"), { recursive: true, mode: 0o700 });
        await mkdir(directory, { mode: 0o700 });
        const file = join(directory, "original.db");
        await db.backup(file, {
          progress: () => {
            check();
            return 128;
          },
        });
        boundary.archive = await fileDigest(file, check);
      }
      check();
      if (stamp !== driver.stamp()) invalid();
      const record = () => {
        check();
        db.prepare("INSERT INTO schema_meta(key,value,updated_at) VALUES(?,?,?)").run(
          upgradeKey,
          canonicalJson(boundary),
          Date.now()
        );
      };
      migrate(db, { check, beforeCommit: record });
      if (!read.get(upgradeKey)) db.transaction(record).immediate();
    } catch (error) {
      if (boundary.through !== "0" && !read.get(upgradeKey))
        await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }
  check();
  const stamp = driver.stamp();
  const catalog = readReplicationCatalog(db);
  const profile = await compileReplicationProfile(
    catalog,
    { ...requireMainReplicationPolicies(catalog), ...replicaMetadataPolicies },
    async bytes => createHash("sha256").update(bytes).digest("hex")
  );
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
