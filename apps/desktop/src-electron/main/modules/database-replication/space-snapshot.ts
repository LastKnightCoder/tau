import { createHash, randomUUID } from "node:crypto";
import {
  type BigIntStats,
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { opendir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type Database from "better-sqlite3";

const marker = "tau-space-v1";
const extensions = ["-wal", "-journal", "-shm"];
const names = new Set(["owner", "snapshot.db", ...extensions.map(ext => "snapshot.db" + ext)]);
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

export async function* snapshotDirectories(file: string) {
  const root = dirname(file);
  const current = basename(file) + ".tau-space";
  const prefix = current + ".recovery-";
  for await (const { name } of await opendir(root)) {
    if (name === current || (name.startsWith(prefix) && uuid.test(name.slice(prefix.length))))
      yield join(root, name);
  }
}

export function snapshotBusy(error: unknown) {
  return (
    error instanceof Error &&
    "code" in error &&
    /^(SQLITE_BUSY|SQLITE_LOCKED|SQLITE_FULL|EBUSY|EAGAIN|ENOSPC|EDQUOT)/.test(String(error.code))
  );
}

export function requireSnapshot(ok: unknown): asserts ok {
  if (!ok) throw Error("SPACE_UNVERIFIED_SNAPSHOT");
}

export function snapshotIdentity(db: Database.Database) {
  const generation = db
    .prepare("SELECT value FROM schema_meta WHERE key='local_generation'")
    .pluck()
    .get();
  const origin = db
    .prepare("SELECT source_id,baseline_id FROM library_identity WHERE id=1")
    .raw()
    .get() as unknown[] | undefined;
  const valid = (value: unknown) => typeof value === "string" && !!value.trim();
  requireSnapshot(
    (generation === undefined || valid(generation)) && (!origin || origin.every(valid))
  );
  return generation || origin ? JSON.stringify([generation, origin]) : undefined;
}

export function regularFile(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat) requireSnapshot(stat.isFile() && stat.nlink === 1n);
  return stat;
}

function sameFile(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino;
}

export function unchanged(a: BigIntStats, b: BigIntStats) {
  return sameFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function readFile<T>(path: string, expected: BigIntStats, read: (fd: number) => T) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    requireSnapshot(unchanged(fstatSync(fd, { bigint: true }), expected));
    return read(fd);
  } finally {
    closeSync(fd);
  }
}

export type Snapshot = ReturnType<typeof inspectSnapshot>;

function ownedDirectory(dir: string) {
  const directory = lstatSync(dir, { bigint: true });
  requireSnapshot(directory.isDirectory() && readdirSync(dir).every(name => names.has(name)));
  const ownerPath = join(dir, "owner");
  const owner = regularFile(ownerPath);
  requireSnapshot(owner?.size === BigInt(marker.length));
  readFile(ownerPath, owner, fd => {
    const bytes = Buffer.alloc(marker.length);
    requireSnapshot(readSync(fd, bytes) === bytes.length && bytes.toString() === marker);
  });
  const file = join(dir, "snapshot.db");
  const stat = regularFile(file);
  const sides = new Map<string, BigIntStats>();
  for (const ext of extensions) {
    const side = regularFile(file + ext);
    if (side) sides.set(ext, side);
  }
  return { dir, directory, owner, file, stat, sides };
}

function checkedSnapshot(dir: string, journal?: "-wal" | "-journal", allowEmpty = false) {
  const snapshot = ownedDirectory(dir);
  const { stat, sides } = snapshot;
  requireSnapshot(stat && (allowEmpty || stat.size > 0n));
  for (const [ext, side] of sides) {
    if (ext !== journal && ext !== "-shm") requireSnapshot(!side.size);
  }
  return { ...snapshot, stat };
}

export function inspectSnapshot(dir: string) {
  return checkedSnapshot(dir);
}

// better-sqlite3 会按路径删除它新建的未完成备份，预留目标后仅由持有原件身份的宿主清理。
export function reserveSnapshot(dir: string) {
  const holder = ownedDirectory(dir);
  requireSnapshot(!holder.stat && !holder.sides.size);
  const fd = openSync(holder.file, "wx", 0o600);
  try {
    const stat = fstatSync(fd, { bigint: true });
    return verifySnapshot({ ...holder, stat });
  } finally {
    closeSync(fd);
  }
}

export function verifySnapshot(snapshot: Snapshot, phase?: "-wal" | "-journal" | "committed") {
  const current = checkedSnapshot(
    snapshot.dir,
    phase === "committed" ? undefined : phase,
    !snapshot.stat.size && phase !== "committed"
  );
  requireSnapshot(
    sameFile(current.directory, snapshot.directory) &&
      unchanged(current.owner, snapshot.owner) &&
      (phase ? sameFile : unchanged)(current.stat, snapshot.stat)
  );
  return current;
}

export function snapshotHeader(snapshot: Snapshot) {
  return readFile(snapshot.file, snapshot.stat, fd => {
    const header = Buffer.alloc(100);
    requireSnapshot(readSync(fd, header) === header.length);
    return header.toString("hex");
  });
}

export function snapshotDigest(snapshot: Snapshot, check: () => void) {
  const digest = readFile(snapshot.file, snapshot.stat, fd => {
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let remaining = snapshot.stat.size;
    while (remaining > 0n) {
      check();
      const length = readSync(fd, buffer);
      requireSnapshot(length && BigInt(length) <= remaining);
      remaining -= BigInt(length);
      hash.update(buffer.subarray(0, length));
    }
    return hash.digest("hex");
  });
  verifySnapshot(snapshot);
  return digest;
}

function moveDirectory(snapshot: ReturnType<typeof ownedDirectory>) {
  const target = snapshot.dir + ".recovery-" + randomUUID();
  requireSnapshot(!lstatSync(target, { throwIfNoEntry: false }));
  renameSync(snapshot.dir, target);
  const moved = ownedDirectory(target);
  requireSnapshot(
    sameFile(moved.directory, snapshot.directory) && unchanged(moved.owner, snapshot.owner)
  );
  return moved;
}

export function archiveSnapshot(snapshot: Snapshot) {
  const moved = moveDirectory(verifySnapshot(snapshot));
  verifySnapshot({ ...snapshot, dir: moved.dir });
}

// 手动重试只需要腾出工作目录。中断在建库前、复制中或提交前的材料一并保留。
export function archiveManualInterruption(dir: string) {
  const previous = ownedDirectory(dir);
  const moved = moveDirectory(previous);
  const { stat, sides } = previous;
  if (!stat?.size || sides.get("-wal")?.size || sides.get("-journal")?.size) return;
  return verifySnapshot({ ...previous, stat, dir: moved.dir });
}

export function removeDuplicate(snapshot: Snapshot, check: () => void) {
  check();
  const current = verifySnapshot(snapshot);
  unlinkSync(snapshot.file);
  // 主件移除后只清理最后一次复核到的同一批伴随文件，不接管后来出现的日志。
  for (const [ext, before] of current.sides) {
    const path = snapshot.file + ext;
    const side = regularFile(path);
    if (!side) continue;
    requireSnapshot(unchanged(side, before) && !regularFile(snapshot.file));
    unlinkSync(path);
  }
  const owner = join(snapshot.dir, "owner");
  requireSnapshot(
    sameFile(lstatSync(snapshot.dir, { bigint: true }), snapshot.directory) &&
      readdirSync(snapshot.dir).every(name => name === "owner") &&
      unchanged(lstatSync(owner, { bigint: true }), snapshot.owner)
  );
  unlinkSync(owner);
  rmdirSync(snapshot.dir);
}
