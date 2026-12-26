import { createHash } from "node:crypto";
import { constants, copyFileSync, realpathSync, statSync, statfsSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type Database from "better-sqlite3";
import type { ReplicaRegistration } from "@tau/database-replication/registration";

export const businessSource = process.env.TAU_LAYOUT_BUSINESS_DB;

export function businessFiles() {
  if (!businessSource) throw new Error("缺少隔离验收库");
  const source = realpathSync(businessSource);
  const path = relative(realpathSync(resolve("../../output/replica-business")), source);
  if (
    isAbsolute(path) ||
    path.startsWith("..") ||
    statSync(source).size < 1024 ** 3 ||
    statSync(source + "-wal", { throwIfNoEntry: false })?.size ||
    statSync(source + "-journal", { throwIfNoEntry: false })?.size
  )
    throw new Error("需要已关闭且无待合并日志的 GB 级隔离库");
  const disk = statfsSync(dirname(source));
  if (disk.bavail * disk.bsize < 8 * statSync(source).size + 2 * 1024 ** 3)
    throw new Error("隔离验收空间不足");
  return {
    source,
    mobile: join(dirname(source), "mobile-peer.db"),
    desktop: join(dirname(source), "desktop-peer.db"),
  };
}

// 仅交接已关库的结果，不能漏掉另一连接尚未合并的写入。
export function savePeer(file: string, target: string) {
  if (
    statSync(file + "-wal", { throwIfNoEntry: false })?.size ||
    statSync(file + "-journal", { throwIfNoEntry: false })?.size
  )
    throw new Error("设备副本尚有未合并日志");
  copyFileSync(file, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
}

export function registrationFor(db: Database.Database): ReplicaRegistration {
  const row = db
    .prepare("SELECT source_id,epoch,actor_id,profile_hash FROM replica_state WHERE id='main'")
    .get() as Record<string, string>;
  const get = db.prepare("SELECT value FROM schema_meta WHERE key=?").pluck();
  const path = get.get("replica:profile-path") as string | undefined;
  const origin = path && JSON.parse(path).steps[0];
  return {
    format: "tau-replica-registration",
    version: 1,
    sourceId: row.source_id,
    epoch: row.epoch,
    actor: row.actor_id,
    generation: get.get("local_generation") as string,
    profileHash: origin?.profile ?? row.profile_hash,
    schemaRevision: origin?.schemaRevision ?? Number(get.get("main_schema_version")),
    providerId: "test",
    initialization: "create",
    phase: "active",
    enabled: true,
    intentId: "upgrade",
  };
}

export function digestRows(db: Database.Database, sql: string, ...params: string[]) {
  const hash = createHash("sha256");
  let count = 0;
  for (const row of db
    .prepare(sql)
    .safeIntegers()
    .raw()
    .iterate(...params) as Iterable<unknown[]>) {
    for (const item of row) {
      const bytes = Buffer.isBuffer(item) ? item : Buffer.from(String(item));
      hash.update((item === null ? "null" : typeof item) + ":" + bytes.length + ":").update(bytes);
    }
    count++;
  }
  return { count, hash: hash.digest("hex") };
}
