import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const replayMiB = Number(process.env.TAU_LAYOUT_REPLAY_MIB ?? 0);
if (!Number.isSafeInteger(replayMiB) || replayMiB < 0) throw new Error("样本大小应为整数 MiB");

export function checkBenchmarkSpace(root: string) {
  const disk = statfsSync(root);
  if (disk.bavail * disk.bsize < (8 * replayMiB + 2048) * 1024 * 1024)
    throw new Error("隔离样本可用空间不足");
}

// 本机留底占用真实页面，但不会放大复制事件数。正文逐片生成和核验。
export function fillArchive(db: Database.Database) {
  checkBenchmarkSpace(resolve(db.name, ".."));
  db.prepare(
    "INSERT INTO local_recovery_records VALUES('large','sample','large','test','contents',?,?)"
  ).run(replayMiB * 1048576, replayMiB * 2);
  const part = db.prepare(
    "INSERT INTO local_recovery_record_parts VALUES('large',?,randomblob(524288))"
  );
  for (let i = 0; i < replayMiB * 2; i += 32) {
    db.transaction(() => {
      for (let j = i; j < Math.min(i + 32, replayMiB * 2); j++) part.run(j);
    })();
  }
  db.pragma("wal_checkpoint(TRUNCATE)");
  return archiveHash(db);
}

export function archiveHash(db: Database.Database) {
  const hash = createHash("sha256");
  for (const bytes of db
    .prepare(
      "SELECT data FROM local_recovery_record_parts WHERE record_id='large' ORDER BY part_index"
    )
    .pluck()
    .iterate())
    hash.update(bytes as Buffer);
  return hash.digest("hex");
}

export function measureReplay(file: string, roots: string[]) {
  const started = performance.now();
  const source = statSync(file).size;
  let peak = 0,
    allocated = 0,
    samples = 0;
  const copies = new Map<string, number>();
  const sample = () => {
    let size = 0,
      blocks = 0;
    const visit = (directory: string) => {
      let entries;
      try {
        entries = readdirSync(directory, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      for (const item of entries) {
        const path = join(directory, item.name);
        if (item.isDirectory()) visit(path);
        if (!item.isFile()) continue;
        const stat = statSync(path, { throwIfNoEntry: false });
        if (!stat) continue;
        size += stat.size;
        blocks += stat.blocks * 512;
        if (item.name === "snapshot.db" || /^frozen-.*\.db$/.test(item.name))
          copies.set(path, Math.max(copies.get(path) ?? 0, stat.size));
      }
    };
    for (const root of roots) visit(root);
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      const stat = statSync(file + suffix, { throwIfNoEntry: false });
      if (stat) {
        size += stat.size;
        blocks += stat.blocks * 512;
      }
    }
    samples++;
    peak = Math.max(peak, size);
    allocated = Math.max(allocated, blocks);
  };
  sample();
  copies.clear();
  const timer = setInterval(sample, 25);
  return {
    sample,
    finish(name: string, extra: Record<string, unknown> = {}) {
      clearInterval(timer);
      sample();
      const directory = resolve("../../output/multigeneration");
      mkdirSync(directory, { recursive: true });
      writeFileSync(
        join(directory, name + "-" + replayMiB + ".json"),
        JSON.stringify(
          {
            elapsedMs: performance.now() - started,
            source,
            samples,
            peakExtraBytes: peak,
            peakAllocatedBytes: allocated,
            snapshots: copies.size,
            snapshotBytes: [...copies.values()].reduce((a, b) => a + b, 0),
            ...extra,
          },
          null,
          2
        )
      );
    },
  };
}
