import { lstatSync, statfsSync, type BigIntStats } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import type { SpaceRecoveryResult } from "@tau/shared/space-optimization";
import { replicaCompactionSafe } from "@tau/database-replication/local-compaction";
import { integrity, evidence } from "./manual-space";
import { nativeCommand } from "./native-connection";
import { replicaImageDigest } from "./verified-image";
import {
  archiveSnapshot,
  inspectSnapshot,
  regularFile,
  removeDuplicate,
  requireSnapshot,
  snapshotBusy,
  snapshotDigest,
  snapshotDirectories,
  snapshotHeader,
  snapshotIdentity,
  unchanged,
  verifySnapshot,
  type Snapshot,
} from "./space-snapshot";

type Db = Database.Database;
type FileIdentity = Pick<BigIntStats, "dev" | "ino">;
class Deferred extends Error {}

function number(db: Db, name: string) {
  return Number(db.pragma(name, { simple: true }));
}

function observeSource(db: Db, stat: BigIntStats, stop: () => void) {
  const version = number(db, "data_version");
  const library = snapshotIdentity(db);
  const wal = regularFile(db.name + "-wal");
  function check() {
    stop();
    const current = regularFile(db.name);
    const log = regularFile(db.name + "-wal");
    regularFile(db.name + "-shm");
    if (
      !current ||
      !unchanged(current, stat) ||
      (wal ? !log || !unchanged(log, wal) : !!log) ||
      regularFile(db.name + "-journal")?.size ||
      nativeCommand(db, "sameFile") !== true ||
      number(db, "data_version") !== version
    )
      throw new Deferred();
  }
  check();

  let digest: string | undefined;
  const pages = number(db, "page_count");
  const pageSize = number(db, "page_size");
  // 通过 SQLite 页缓存分批读，避免直接关闭主库文件描述符释放进程内的文件锁。
  const read = db.transaction((buffer: Buffer, first: number) => {
    check();
    nativeCommand(db, "imagePages", buffer, first);
  });
  let header: string | undefined;
  if (!wal?.size && BigInt(pages * pageSize) === stat.size) {
    const first = Buffer.alloc(pageSize);
    read(first, 1);
    header = first.subarray(0, 100).toString("hex");
  }
  return {
    check,
    library,
    header,
    matches(hash: string) {
      digest ??= replicaImageDigest({ header: "", pages, pageSize }, read);
      check();
      return digest === hash;
    },
  };
}

type Source = ReturnType<typeof observeSource>;

function verifyCopy(
  snapshot: Snapshot,
  source: Source,
  identical: boolean,
  settled: boolean,
  stop: () => void
) {
  verifySnapshot(snapshot);
  const db = new Database(snapshot.file, { readonly: true, fileMustExist: true, timeout: 0 });
  try {
    db.exec("PRAGMA trusted_schema=OFF");
    requireSnapshot(
      nativeCommand(db, "sameFile") === true &&
        BigInt(number(db, "page_count") * number(db, "page_size")) === snapshot.stat.size &&
        (identical || (source.library && source.library === snapshotIdentity(db))) &&
        replicaCompactionSafe(db)
    );
    const free = number(db, "freelist_count");
    if (settled && !free) return;
    const tables = integrity(db);
    source.check();
    const digest = evidence(db, stop);
    return {
      tables,
      digest,
      free,
      cookie: number(db, "schema_version"),
      incremental: number(db, "auto_vacuum") === 2,
    };
  } finally {
    db.close();
  }
}

function trimCopy(
  snapshot: Snapshot,
  source: Source,
  before: NonNullable<ReturnType<typeof verifyCopy>>,
  stop: () => void
) {
  const disk = statfsSync(snapshot.dir, { bigint: true });
  const size = snapshot.stat.size;
  requireSnapshot(before.incremental);
  if (disk.bavail * disk.bsize < size + size / 8n + 64n * 1024n * 1024n) throw new Deferred();
  source.check();
  verifySnapshot(snapshot);
  const db = new Database(snapshot.file, { fileMustExist: true, timeout: 0 });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL");
    const journal = String(db.pragma("journal_mode", { simple: true }));
    requireSnapshot(["wal", "delete", "truncate", "persist"].includes(journal));
    db.transaction(() => {
      requireSnapshot(
        nativeCommand(db, "sameFile") === true && snapshotIdentity(db) === source.library
      );
      let remaining = before.free;
      while (remaining) {
        source.check();
        if (remaining === before.free) verifySnapshot(snapshot);
        db.exec("PRAGMA main.incremental_vacuum(256)");
        const next = number(db, "freelist_count");
        requireSnapshot(next < remaining);
        remaining = next;
      }
      requireSnapshot(
        number(db, "schema_version") === before.cookie &&
          integrity(db) === before.tables &&
          evidence(db, stop) === before.digest &&
          nativeCommand(db, "sameFile") === true
      );
      source.check();
      verifySnapshot(snapshot, journal === "wal" ? "-wal" : "-journal");
    }).immediate();
  } finally {
    db.close();
  }
  source.check();
  return verifySnapshot(snapshot, "committed");
}

function reconcile(
  file: string,
  source: Source,
  copies: Snapshot[],
  identical: boolean,
  stop: () => void
) {
  const [kept, ...duplicates] = copies;
  const current = file + ".tau-space";
  const settled = !identical && !duplicates.length && kept.dir !== current;
  const before = verifyCopy(kept, source, identical, settled, stop);
  if (!before) return false;
  for (const copy of duplicates) {
    removeDuplicate(copy, () => {
      source.check();
      verifySnapshot(kept);
    });
  }
  if (identical) {
    removeDuplicate(kept, source.check);
  } else {
    const retained = before.free ? trimCopy(kept, source, before, stop) : kept;
    if (retained.dir === current) {
      source.check();
      archiveSnapshot(retained);
    }
  }
  return true;
}

export async function recoverSpace(
  file: string,
  control: Int32Array,
  expected?: FileIdentity
): Promise<SpaceRecoveryResult> {
  function stop() {
    if (Atomics.load(control, 0) !== 0) throw new Deferred();
  }
  let attention = false;
  let deferred = false;
  let recovered = false;
  function recordFailure(error: unknown) {
    if (error instanceof Deferred || snapshotBusy(error)) deferred = true;
    else attention = true;
  }
  function result(): SpaceRecoveryResult {
    if (Atomics.load(control, 0)) return "deferred";
    if (attention) return deferred ? "attention-retry" : "attention";
    return deferred ? "deferred" : recovered ? "recovered" : "none";
  }
  let db: Db | undefined;
  try {
    const snapshots: Snapshot[] = [];
    for await (const dir of snapshotDirectories(file)) {
      stop();
      try {
        snapshots.push(inspectSnapshot(dir));
      } catch (error) {
        recordFailure(error);
      }
    }
    if (!snapshots.length) return result();
    requireSnapshot(lstatSync(dirname(file)).isDirectory());
    const stat = regularFile(file);
    requireSnapshot(stat);
    if (expected && (expected.dev !== stat.dev || expected.ino !== stat.ino)) return "deferred";
    regularFile(file + "-wal");
    regularFile(file + "-shm");
    if (regularFile(file + "-journal")?.size) throw new Deferred();
    db = new Database(file, { readonly: true, fileMustExist: true, timeout: 0 });
    const source = observeSource(db, stat, stop);
    // 页头或长度已不同的归档不再逐字节读。只有完整摘要能作为删除依据。
    const headers = new Map<string, Snapshot[]>();
    for (const snapshot of snapshots) {
      source.check();
      try {
        const key = snapshot.stat.size + ":" + snapshotHeader(snapshot);
        const candidates = headers.get(key) ?? [];
        candidates.push(snapshot);
        headers.set(key, candidates);
      } catch (error) {
        recordFailure(error);
      }
    }
    for (const [key, candidates] of headers) {
      const compare = key === stat.size + ":" + source.header;
      const groups = new Map<string, Snapshot[]>();
      for (const snapshot of candidates) {
        source.check();
        try {
          const hash = compare || candidates.length > 1 ? snapshotDigest(snapshot, stop) : "";
          const copies = groups.get(hash) ?? [];
          copies.push(snapshot);
          groups.set(hash, copies);
        } catch (error) {
          recordFailure(error);
        }
      }
      for (const [hash, copies] of groups) {
        source.check();
        try {
          if (reconcile(file, source, copies, compare && source.matches(hash), stop))
            recovered = true;
        } catch (error) {
          recordFailure(error);
        }
      }
    }
  } catch (error) {
    recordFailure(error);
  } finally {
    db?.close();
  }
  return result();
}
