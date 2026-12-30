import { resourceFileManifest } from "./resource-manifest";
import { replicaHttpFailure } from "@tau/database-replication/schedule";
import type { ReplicaResourceUpload } from "@tau/database-replication/progress";
import { isAppleDoubleFile } from "../../services/appledouble";
import { replicaResourceFactSql } from "@tau/database-replication/resource-facts";
import {
  REPLICA_RESOURCE_PAGE_LIMIT,
  replicaResourcePageBudget,
  replicaResourcePageSql,
  resourceAccessTimes,
  ReplicaResourceDownloads,
  ReplicaResourceUploads,
  ReplicaResourcePrefetchYield,
  type ReplicaUploadPolicy,
  type ReplicaResourceRequest,
  type ReplicaResourceInventory,
} from "@tau/database-replication/resource-sync-page";
import Database from "better-sqlite3";
import { setImmediate as yieldTask } from "node:timers/promises";
import { constants, lstatSync, type BigIntStats } from "node:fs";
import { recordStage } from "../perf-record";
import { copyFile, open, mkdir, lstat, readFile, rename, rm, readdir } from "node:fs/promises";
import { join, isAbsolute } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  canonicalJson,
  readResourceMaterial,
  isUnavailableResource,
  resourceReferenceId,
  RESOURCE_REFERENCE_PREFIX,
} from "@tau/db-schema/replication";
import { type ChunkManifest } from "@tau/db-schema/sync-protocol";
import type { VerifiedReplicaResourceGcMark } from "@tau/database-replication/resource-gc-lifecycle";
import { readLocalFileSlice } from "../../services/chunked-sync";
import type { ReplicaResourceDownloadMode } from "@tau/database-replication/schedule";
import type { ReplicaResourceSyncContext } from "@tau/database-replication/transport";
import type { ReplicaObjectProvider } from "@tau/database-replication/transport";
import { libraryObjectRoot } from "@tau/database-replication/transport";
import type { ReplicaStore } from "@tau/database-replication/store";
import { trimReplicaResourceCache } from "@tau/database-replication/resource-cache";
import {
  replicaResourceCollectionHeld,
  replicaLocalResourceGcPlans,
} from "@tau/database-replication/resource-gc-fence";
import { ReplicaResourceObjects } from "@tau/database-replication/resource-objects";
import type { ReplicaResourceGcInspection } from "@tau/database-replication/resource-gc-participant";

const quarantineApplicationId = 0x54415551; // TAUQ
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
type Check = () => void;
export type LocalResourceRead = { localUntil: AbortSignal };

function fingerprint(info: BigIntStats) {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, info.birthtimeNs].join(":");
}

async function measureResource<T>(stage: string, run: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    return await run();
  } finally {
    const elapsed = performance.now() - start;
    if (elapsed >= 50) recordStage(`resource:${stage}`, elapsed);
  }
}

async function writeAtomic(path: string, bytes: Uint8Array, check: Check) {
  const temporary = `${path}.${randomUUID()}.tmp`,
    file = await open(temporary, "wx", 0o600);
  try {
    check();
    await file.writeFile(bytes);
    await file.sync();
    await file.close();
    check();
    await rename(temporary, path);
  } finally {
    await file.close().catch(() => undefined);
    await rm(temporary, { force: true });
  }
}

interface CacheUse {
  readonly pinned: Set<string>;
  readonly borrowed: Map<string, number>;
  recent?: { path: string; times: Promise<Record<string, number>> };
  readonly verified: Map<string, string>;
  active: number;
  eviction?: Promise<number>;
}
const cacheUses = new WeakMap<Database.Database, Map<string, CacheUse>>();
type ResourceStore = Pick<ReplicaStore, "write"> & {
  readonly driver: Pick<ReplicaStore["driver"], "db">;
  readonly configuration?: ReplicaStore["configuration"];
  readonly diagnostics?: ReplicaStore["diagnostics"];
  readonly profile?: ReplicaStore["profile"];
  readonly prepareWrite?: ReplicaStore["prepareWrite"];
  readonly prepareReferenceTarget?: ReplicaStore["prepareReferenceTarget"];
};
export interface ReplicaResourceProgress {
  readonly examined: number;
  readonly pending: number;
  readonly failed: readonly { id: string; error: string }[];
}

/** 清单随业务库复制，文件和校验过的分片留在宿主目录，重开可继续未完成传输。 */
export class ReplicaResourceFiles {
  private readonly root?: string;
  private readonly objects?: ReplicaResourceObjects;
  private referencesPrepared = false;
  private published = new Set<string>();
  private publicationTarget?: string;
  private readonly uploads: ReplicaResourceUploads;
  get pendingLargeUploads() {
    return this.uploads.pendingLargeUploads;
  }
  approveLargeUploads(ids: readonly string[], check: () => void) {
    return this.uploads.approveLargeUploads(ids, check);
  }
  private readonly downloads = new ReplicaResourceDownloads();
  private readonly cacheUse: CacheUse;
  private readBatches = 0;
  private pendingReadTrim = false;
  private trimTimer?: NodeJS.Timeout;
  private trimming?: Promise<void>;
  private pendingAccess?: { timer: NodeJS.Timeout; path: string; recent: Record<string, number> };
  private saving?: Promise<void>;
  private closed = false;
  constructor(
    private readonly store: ResourceStore,
    readonly directory: string,
    private readonly provider?: ReplicaObjectProvider,
    private readonly localChanged?: (blobId: string) => void,
    private readonly quotaBytes = 512 * 1024 * 1024,
    private readonly canIdlePrefetch: () => boolean = () => true,
    policy?: ReplicaUploadPolicy,
    private readonly checkDownload?: Check
  ) {
    this.uploads = new ReplicaResourceUploads(policy);
    if (!isAbsolute(directory)) throw new Error("资源缓存目录必须是绝对路径");
    if (store.configuration) {
      const configuration = store.configuration;
      this.root = `${libraryObjectRoot(store.configuration.source, store.configuration.epoch)}resources/`;
      if (provider)
        this.objects = new ReplicaResourceObjects(
          configuration,
          provider,
          () => replicaResourceCollectionHeld(this.db),
          () => replicaLocalResourceGcPlans(this.db, configuration)
        );
    }
    let uses = cacheUses.get(this.db);
    if (!uses) cacheUses.set(this.db, (uses = new Map()));
    const use = uses.get(directory) ?? {
      pinned: new Set<string>(),
      borrowed: new Map<string, number>(),
      verified: new Map<string, string>(),
      active: 0,
    };
    uses.set(directory, use);
    this.cacheUse = use;
  }
  private get db(): Database.Database {
    return this.store.driver.db;
  }
  private isPinned(id: string) {
    return this.cacheUse.pinned.has(id) || this.cacheUse.borrowed.has(id);
  }
  private borrow(id: string, until: AbortSignal) {
    const { borrowed } = this.cacheUse;
    borrowed.set(id, (borrowed.get(id) ?? 0) + 1);
    until.addEventListener(
      "abort",
      () => {
        const count = borrowed.get(id) ?? 0;
        if (count > 1) borrowed.set(id, count - 1);
        else borrowed.delete(id);
      },
      { once: true }
    );
  }
  retentionPins(): { complete: boolean; ids: readonly string[] } {
    return {
      complete: this.cacheUse.active === 0 && !this.cacheUse.eviction,
      ids: [...new Set([...this.cacheUse.pinned, ...this.cacheUse.borrowed.keys()])].sort(),
    };
  }
  async prepareGcRelease(inspection: ReplicaResourceGcInspection, check: Check): Promise<boolean> {
    await this.refreshObjects(check);
    return this.objects!.prepareGcRelease(
      inspection,
      part => this.chunk(part.sha256, part.size, check),
      check
    );
  }
  private checked(check: Check) {
    check();
    if (this.closed || !this.db.open) throw new Error("资源所属资料库已关闭");
  }
  private async directories(check: Check) {
    this.checked(check);
    for (const path of [
      this.directory,
      join(this.directory, "chunks"),
      join(this.directory, "blobs"),
    ]) {
      await mkdir(path, { recursive: true });
      this.checked(check);
      const info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("资源缓存目录不是普通目录");
    }
    this.checked(check);
  }
  private chunkPath(hash: string) {
    return join(this.directory, "chunks", `${hash}.part`);
  }
  private filePath(id: string) {
    return join(this.directory, "blobs", `${id}.bin`);
  }
  private accessPath() {
    const { source, epoch, actor } = this.store.configuration!;
    const scope = digest(Buffer.from(JSON.stringify([this.db.name, source, epoch, actor])));
    return join(this.directory, `.tau-access-${scope}.json`);
  }
  private async recentAccess(): Promise<Record<string, number>> {
    if (!this.store.configuration) return {};
    const path = this.accessPath();
    if (this.cacheUse.recent?.path === path) return this.cacheUse.recent.times;
    const times = (async () => {
      const info = await lstat(path);
      if (!info.isFile() || info.size > 2048 * 96) return {};
      return resourceAccessTimes(JSON.parse(await readFile(path, "utf8")));
    })().catch(() => ({}));
    this.cacheUse.recent = { path, times };
    return times;
  }
  private async touch(id: string, check: Check) {
    if (!this.store.configuration) return;
    const path = this.accessPath();
    const recent = await this.recentAccess();
    this.checked(check);
    if (this.accessPath() !== path) return;
    recent[id] = Date.now();
    const ids = Object.keys(recent);
    if (ids.length > 2048) {
      const oldest = ids.reduce((a, b) => (recent[a]! <= recent[b]! ? a : b));
      delete recent[oldest];
    }
    // 只影响本机清理顺序。缓存写入失败不改变文件保护和已核验的读取结果。
    if (this.pendingAccess?.recent === recent) return;
    clearTimeout(this.pendingAccess?.timer);
    const timer = setTimeout(() => this.saveAccess(), 250);
    timer.unref?.();
    this.pendingAccess = { timer, path, recent };
  }
  private saveAccess() {
    if (!this.pendingAccess) return;
    const { timer, path, recent } = this.pendingAccess;
    clearTimeout(timer);
    this.pendingAccess = undefined;
    // 关库时只允许已接纳的访问记录写回原作用域，分片仍受关闭检查约束。
    const check = () => {
      if (!this.db.open || this.accessPath() !== path)
        throw new Error("附件访问记录所属资料库已变化");
    };
    this.saving = (this.saving ?? Promise.resolve())
      .then(async () => {
        check();
        await measureResource("access-save", () =>
          writeAtomic(path, Buffer.from(JSON.stringify(recent)), check)
        );
      })
      .catch(error => {
        if (this.db.open)
          console.warn("[replica] 本机附件访问记录未保存", {
            errorName: error instanceof Error ? error.name : "Error",
          });
      });
  }
  async close() {
    this.closed = true;
    clearTimeout(this.trimTimer);
    this.saveAccess();
    await Promise.all([this.saving, this.trimming]);
  }
  private async refreshObjects(check: Check, noRemoteCollection = false) {
    if (!this.objects) throw new Error("资源尚未登记同步来源，原文件保留");
    const objects = this.objects;
    const changed = await measureResource("remote-metadata", () =>
      objects.refresh(check, noRemoteCollection)
    );
    if (changed || this.publicationTarget !== this.provider?.targetIdentity) {
      this.publicationTarget = this.provider?.targetIdentity;
      this.published = new Set();
      this.uploads.reset();
    }
  }
  private rememberPublished(hash: string, publication: Set<string>) {
    if (publication !== this.published || this.publicationTarget !== this.provider?.targetIdentity)
      return;
    this.published.add(hash);
    if (this.published.size > 4096) {
      const oldest = this.published.values().next().value;
      if (oldest) this.published.delete(oldest);
    }
  }
  private writeChunk(hash: string, bytes: Uint8Array, check: Check) {
    return writeAtomic(this.chunkPath(hash), bytes, () => this.checked(check));
  }
  private async readChunkFile(
    path: string,
    hash: string,
    length: number,
    check: Check
  ): Promise<Uint8Array | undefined> {
    this.checked(check);
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size !== length) return;
      const bytes = await readFile(path);
      this.checked(check);
      return bytes.length === length && digest(bytes) === hash ? bytes : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  // 独立 SQLite 提供跨平台掉电持久性，隔离字节和压页成本不进入主业务库。
  private withQuarantine<T>(
    create: boolean,
    operation: (db: Database.Database) => T
  ): T | undefined {
    const path = join(this.directory, ".tau-resource-quarantine.sqlite");
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!create && (!info || info.size === 0)) return;
    if (info && (!info.isFile() || info.isSymbolicLink()))
      throw new Error("REPLICA_RESOURCE_GC_INVALID");
    const db = new Database(path, { fileMustExist: !create });
    try {
      db.pragma("synchronous=EXTRA");
      db.pragma("fullfsync=ON");
      if (!info || info.size === 0) {
        db.pragma("auto_vacuum=FULL");
        db.transaction(() => {
          db.exec(
            "CREATE TABLE IF NOT EXISTS chunks(hash TEXT PRIMARY KEY NOT NULL,bytes BLOB NOT NULL) WITHOUT ROWID"
          );
          db.pragma(`application_id=${quarantineApplicationId}`);
        }).immediate();
      }
      if (db.pragma("application_id", { simple: true }) !== quarantineApplicationId)
        throw new Error("REPLICA_RESOURCE_GC_INVALID");
      return operation(db);
    } finally {
      db.close();
    }
  }
  private async chunk(hash: string, length: number, check: Check) {
    const bytes = await this.readChunkFile(this.chunkPath(hash), hash, length, check);
    if (bytes) return bytes;
    this.checked(check);
    return this.withQuarantine(false, db => {
      const saved = db.prepare("SELECT bytes FROM chunks WHERE hash=?").pluck().get(hash);
      return saved instanceof Uint8Array && saved.length === length && digest(saved) === hash
        ? saved
        : undefined;
    });
  }
  async quarantineBytes(mark: VerifiedReplicaResourceGcMark, check: Check) {
    if (!this.objects) throw new Error("REPLICA_RESOURCE_GC_UNAVAILABLE");
    await this.directories(check);
    await this.objects.quarantine(
      mark,
      async (part, bytes) => {
        this.checked(check);
        this.withQuarantine(true, db => {
          db.prepare("INSERT INTO chunks VALUES(?,?) ON CONFLICT(hash) DO NOTHING").run(
            part.sha256,
            bytes
          );
          const saved = db
            .prepare("SELECT bytes FROM chunks WHERE hash=?")
            .pluck()
            .get(part.sha256);
          if (
            !(saved instanceof Uint8Array) ||
            saved.length !== part.size ||
            digest(saved) !== part.sha256
          )
            throw new Error("REPLICA_RESOURCE_GC_INVALID: 本机隔离原件校验失败");
        });
      },
      check
    );
  }
  private manifest(
    id: string,
    value = this.db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck().get(id)
  ) {
    if (value === undefined) return;
    if (typeof value !== "string") throw new Error("资源清单不是文本");
    const manifest = readResourceMaterial(JSON.parse(value), digest);
    if (manifest.rootHash !== id) throw new Error("资源身份与清单不一致");
    return manifest;
  }
  private async remember(manifest: ChunkManifest, check: Check) {
    this.checked(check);
    const ready = this.store.prepareWrite?.();
    if (ready) await ready;
    this.checked(check);
    const known = this.db
      .prepare(
        "SELECT b.manifest,f.file_path FROM resource_blobs b JOIN resource_local_files f ON f.blob_id=b.id WHERE b.id=?"
      )
      .get(manifest.rootHash) as { manifest: string; file_path: string } | undefined;
    if (
      known?.manifest === canonicalJson(manifest) &&
      known.file_path === this.filePath(manifest.rootHash)
    )
      return;
    this.store.write(db => {
      db.prepare("INSERT OR IGNORE INTO resource_blobs(id,manifest)VALUES(?,?)").run(
        manifest.rootHash,
        canonicalJson(manifest)
      );
      const saved = db
        .prepare("SELECT manifest FROM resource_blobs WHERE id=?")
        .pluck()
        .get(manifest.rootHash);
      if (saved !== canonicalJson(manifest)) throw new Error("相同资源身份的清单不同");
      db.prepare(
        "INSERT INTO resource_local_files(blob_id,file_path)VALUES(?,?) ON CONFLICT(blob_id)DO UPDATE SET file_path=excluded.file_path WHERE file_path IS NOT excluded.file_path"
      ).run(manifest.rootHash, this.filePath(manifest.rootHash));
      if (this.store.configuration)
        db.prepare(
          "INSERT INTO replica_resource_cache VALUES(?,0,0) ON CONFLICT(blob_id)DO UPDATE SET evicted=0 WHERE evicted<>0"
        ).run(manifest.rootHash);
    });
    this.localChanged?.(manifest.rootHash);
  }
  private async forget(id: string, check: Check) {
    this.checked(check);
    if (!this.db.prepare("SELECT 1 FROM resource_local_files WHERE blob_id=?").get(id)) return;
    const ready = this.store.prepareWrite?.();
    if (ready) await ready;
    this.checked(check);
    const result = this.store.write(db =>
      db.prepare("DELETE FROM resource_local_files WHERE blob_id=?").run(id)
    );
    if (result.changes) this.localChanged?.(id);
  }
  private async verifyFile(
    manifest: ChunkManifest,
    check: Check,
    flat?: string,
    reuse = false
  ): Promise<boolean> {
    const path = flat ?? this.filePath(manifest.rootHash);
    try {
      const info = await lstat(path, { bigint: true });
      if (!info.isFile() || info.isSymbolicLink() || info.size !== BigInt(manifest.size))
        return false;
      const key = fingerprint(info);
      const verified = this.cacheUse.verified;
      // 仅本机展示复用未变化的私有文件。导入、同步、恢复与淘汰仍按原字节核验。
      if (reuse && info.ino && verified.get(manifest.rootHash) === key) return true;
      const file = await open(path, "r");
      try {
        let offset = 0;
        for (const chunk of manifest.chunks) {
          this.checked(check);
          const bytes = Buffer.alloc(chunk.size);
          let total = 0;
          while (total < bytes.length) {
            const read = await file.read(bytes, total, bytes.length - total, offset + total);
            if (!read.bytesRead) return false;
            total += read.bytesRead;
          }
          if (digest(bytes) !== chunk.sha256) return false;
          // 覆盖同步只交付整份文件，接管时一并补齐可离线恢复和增量上传的分片。
          if (flat && !(await this.chunk(chunk.sha256, chunk.size, check)))
            await this.writeChunk(chunk.sha256, bytes, check);
          offset += bytes.length;
        }
        this.checked(check);
        if (
          fingerprint(await file.stat({ bigint: true })) !== key ||
          fingerprint(await lstat(path, { bigint: true })) !== key
        )
          throw new Error("资源校验期间文件已变化，请重试");
        this.checked(check);
        if (reuse && info.ino) {
          verified.set(manifest.rootHash, key);
          if (verified.size > 2048) {
            const oldest = verified.keys().next().value;
            if (oldest) verified.delete(oldest);
          }
        }
        return true;
      } finally {
        await file.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
  private async assemble(manifest: ChunkManifest, check: Check) {
    if (await this.verifyFile(manifest, check)) return true;
    return this.assembleChunks(manifest, check);
  }
  private async assembleChunks(manifest: ChunkManifest, check: Check, exclusive = false) {
    const path = this.filePath(manifest.rootHash);
    if (!exclusive) await this.forget(manifest.rootHash, check);
    const temporary = `${path}.${randomUUID()}.tmp`,
      file = await open(temporary, "wx", 0o600);
    try {
      for (const part of manifest.chunks) {
        const bytes = await this.chunk(part.sha256, part.size, check);
        if (!bytes) {
          this.store.diagnostics?.changed("resource", "download", {
            eventHash: part.sha256,
            pending: 1,
          });
          return false;
        }
        await file.writeFile(bytes);
      }
      await file.sync();
      await file.close();
      this.checked(check);
      if (exclusive) await copyFile(temporary, path, constants.COPYFILE_EXCL);
      else await rename(temporary, path);
      return true;
    } finally {
      await file.close().catch(() => undefined);
      await rm(temporary, { force: true });
    }
  }
  async importFile(
    path: string,
    check: Check = () => undefined,
    expectedId?: string
  ): Promise<string> {
    await this.cacheUse.eviction;
    this.cacheUse.active++;
    try {
      return await this.importSourceFile(path, check, expectedId);
    } finally {
      this.cacheUse.active--;
    }
  }
  private async importSourceFile(path: string, check: Check, expectedId?: string): Promise<string> {
    if (this.db.inTransaction) throw new Error("资源读取不能持有业务写锁");
    if (!isAbsolute(path)) throw new Error("导入资源必须使用明确的本机绝对路径");
    await this.directories(check);
    const original = expectedId === undefined ? undefined : await lstat(path, { bigint: true });
    if (original && !original.isFile()) throw new Error("资源来源不是普通文件");
    const manifest = await resourceFileManifest(
      path,
      () => this.checked(check),
      async (hash, bytes) => {
        if (!(await this.chunk(hash, bytes.length, check)))
          await this.writeChunk(hash, bytes, check);
      }
    );
    if (original) {
      if (manifest.rootHash !== expectedId)
        throw new Error("本机原件与正文资源身份不符，原引用保留");
      // 恢复清单时磁盘上的文件可能是唯一原件，不能按可覆盖的缓存处理。
      const target = this.filePath(manifest.rootHash);
      if (path !== target && !(await this.assembleChunks(manifest, check, true)))
        throw new Error("资源本机分片不完整");
      if (
        !(await this.verifyFile(manifest, check)) ||
        fingerprint(original) !== fingerprint(await lstat(path, { bigint: true }))
      )
        throw new Error("资源校验期间原件已变化，原引用保留");
    } else if (!(await this.assemble(manifest, check))) throw new Error("资源本机分片不完整");
    await this.remember(manifest, check);
    return RESOURCE_REFERENCE_PREFIX + manifest.rootHash;
  }
  configure(mode: ReplicaResourceDownloadMode): void {
    this.downloads.configure(mode);
  }
  async readBatch<T>(read: () => Promise<T>, check: Check = () => undefined): Promise<T> {
    this.readBatches++;
    try {
      return await read();
    } finally {
      this.readBatches--;
      if (!this.readBatches && this.pendingReadTrim) await this.trimAfterRead(check);
    }
  }
  private scheduleReadTrim() {
    if (!this.provider || !this.root || this.closed) return;
    this.pendingReadTrim = true;
    if (this.readBatches || this.trimTimer || this.trimming) return;
    this.trimTimer = setTimeout(() => {
      this.trimTimer = undefined;
      if (this.closed || !this.db.open || this.readBatches) return;
      let target = this.provider?.targetIdentity;
      const check = () => {
        // 首次请求可能才建立连接，取得身份后不能沿用上一目标的校验结果。
        target ??= this.provider?.targetIdentity;
        if (this.closed || !this.db.open || target !== this.provider?.targetIdentity)
          throw new Error("资源缓存维护所属会话已变化");
      };
      this.trimming = this.trimAfterRead(check)
        .catch(error => {
          if (!this.closed && this.db.open) console.warn("[replica] 附件缓存回收等待重试", error);
        })
        .finally(() => {
          this.trimming = undefined;
          if (this.pendingReadTrim) this.scheduleReadTrim();
        });
    }, 1000);
    this.trimTimer.unref?.();
  }
  private async trimAfterRead(check: Check): Promise<void> {
    clearTimeout(this.trimTimer);
    this.trimTimer = undefined;
    if (this.cacheUse.active || this.trimming) {
      this.scheduleReadTrim();
      return;
    }
    this.pendingReadTrim = false;
    if ((await this.inventory(check)).usedBytes <= this.quotaBytes) return;
    await measureResource("trim", () => this.trimCache(check)).catch(error => {
      this.checked(check);
      if (this.store.diagnostics) this.store.diagnostics.changed("resource", "apply", {}, error);
      else console.warn("[replica] 附件缓存回收等待重试", error);
    });
  }
  async resolve(
    reference: string,
    check: Check = () => undefined,
    foreground: ReplicaResourceRequest | LocalResourceRead = true
  ): Promise<string | undefined> {
    if (!foreground) return this.resolveFile(reference, check, false);
    if (typeof foreground === "object") {
      // 读取期间保护分片，文件就绪后索引只占用该原件。
      const { localUntil } = foreground;
      const current = () => {
        localUntil.throwIfAborted();
        check();
      };
      this.cacheUse.active++;
      try {
        await this.cacheUse.eviction;
        this.checked(current);
        const path = await this.resolveFile(reference, current, false, true);
        this.checked(current);
        if (path) this.borrow(resourceReferenceId(reference), localUntil);
        return path;
      } finally {
        this.cacheUse.active--;
      }
    }
    const path = await this.downloads.foreground(() =>
      this.resolveFile(reference, check, foreground)
    );
    if (path) this.scheduleReadTrim();
    return path;
  }
  private async resolveFile(
    reference: string,
    check: Check = () => undefined,
    foreground: ReplicaResourceRequest,
    localRead = false
  ): Promise<string | undefined> {
    const id = resourceReferenceId(reference),
      manifest = this.manifest(id);
    if (!manifest) return;
    if (isUnavailableResource(manifest))
      throw new Error("RESOURCE_ORIGINAL_UNAVAILABLE: 历史资源原件暂不可用，旧引用已保留");
    // 在等待文件到齐期间也纳入本机观察；只有经校验的完整文件才成为前台 pin。
    if (foreground) this.cacheUse.active++;
    try {
      if (foreground) await this.cacheUse.eviction;
      await measureResource("directories", () => this.directories(check));
      let verified = await measureResource("verify", () =>
        this.verifyFile(manifest, check, undefined, foreground === true || localRead)
      );
      if (!verified) {
        const flat = join(this.directory, "tau-blob-" + id + ".bin");
        const recovered = await this.verifyFile(manifest, check, flat);
        // 后台上传可直接读取已有分片，避免将已驱逐的文件全部重新组装。
        if (recovered || foreground)
          verified = await measureResource("assemble", () => this.assembleChunks(manifest, check));
        else await this.forget(id, check);
      }
      if (!verified) {
        if (!foreground || !this.provider) return;
        this.checked(check);
        this.checkDownload?.();
        if (!(await measureResource("transfer", () => this.transfer(reference, check, foreground))))
          return;
      }
      this.checked(check);
      await measureResource("remember", () => this.remember(manifest, check));
      if (foreground) {
        if (foreground === true) await measureResource("access", () => this.touch(id, check));
        this.cacheUse.pinned.add(id);
      }
      return this.filePath(id);
    } finally {
      if (foreground) this.cacheUse.active--;
    }
  }
  async transfer(
    reference: string,
    check: Check = () => undefined,
    requested: ReplicaResourceRequest = false
  ): Promise<boolean> {
    return this.transferScoped(reference, check, requested, () => this.refreshObjects(check));
  }
  private async transferScoped(
    reference: string,
    check: Check,
    requested: ReplicaResourceRequest,
    refresh: () => Promise<void>,
    upload?: ReplicaResourceUpload,
    onTransfer?: ReplicaResourceSyncContext["onTransfer"],
    shouldYield?: ReplicaResourceSyncContext["shouldYield"]
  ): Promise<boolean> {
    if (upload)
      return this.useTransfer(
        reference,
        check,
        requested,
        refresh,
        upload,
        onTransfer,
        shouldYield
      );
    const id = resourceReferenceId(reference);
    const run = () => this.useTransfer(reference, check, requested, refresh, undefined, onTransfer);
    try {
      return await this.downloads.download(id, run, requested);
    } catch (error) {
      if (!requested || !(error instanceof ReplicaResourcePrefetchYield)) throw error;
      return this.downloads.download(id, run, requested);
    }
  }
  private async useTransfer(
    reference: string,
    check: Check,
    requested: ReplicaResourceRequest,
    refresh: () => Promise<void>,
    upload?: ReplicaResourceUpload,
    onTransfer?: ReplicaResourceSyncContext["onTransfer"],
    shouldYield?: ReplicaResourceSyncContext["shouldYield"]
  ): Promise<boolean> {
    await this.cacheUse.eviction;
    this.cacheUse.active++;
    try {
      return await this.transferFile(
        reference,
        check,
        requested,
        refresh,
        upload,
        onTransfer,
        shouldYield
      );
    } finally {
      this.cacheUse.active--;
    }
  }
  private async transferFile(
    reference: string,
    check: Check,
    requested: ReplicaResourceRequest,
    refresh: () => Promise<void>,
    upload?: ReplicaResourceUpload,
    onTransfer?: ReplicaResourceSyncContext["onTransfer"],
    shouldYield?: ReplicaResourceSyncContext["shouldYield"]
  ): Promise<boolean> {
    const id = resourceReferenceId(reference);
    if (
      !requested &&
      this.db.prepare("SELECT 1 FROM replica_resource_cache WHERE blob_id=? AND evicted=1").get(id)
    )
      return true;
    if (
      !requested &&
      !this.db.prepare(`SELECT 1 WHERE ${replicaResourceFactSql(this.db, "?")}`).get(id)
    )
      return false;
    const manifest = this.manifest(id);
    if (!manifest) return false;
    if (isUnavailableResource(manifest)) return true;
    const objects = this.objects;
    if (!objects) throw new Error("资源尚未登记同步来源，原文件保留");
    await refresh();
    this.checked(check);
    if (!requested && manifest.chunks.some(part => objects.marked(part.sha256))) {
      if (!this.referencesPrepared) {
        if (!this.store.prepareReferenceTarget)
          throw new Error("REPLICA_RESOURCE_GC_INVALID: 缺少目标引用索引端口");
        await this.store.prepareReferenceTarget("resource_blobs");
        this.checked(check);
        this.referencesPrepared = true;
      }
      if (
        !this.db
          .prepare(
            `SELECT 1 WHERE ${replicaResourceFactSql(this.db, "?", { requireReference: true })}`
          )
          .get(id)
      ) {
        this.uploads.recheck.add(id);
        return true;
      }
    }
    await this.directories(check);
    const ready = await this.resolve(reference, check, false);
    const publication = this.published;
    const read = objects.fileReader(requested === true, () => this.checked(check));
    let offset = 0;
    for (const part of manifest.chunks) {
      this.checked(check);
      if (upload && shouldYield?.()) return false;
      if (ready && this.published.has(objects.name(part.sha256))) {
        upload?.confirmed(part.size);
        offset += part.size;
        continue;
      }
      let bytes = await this.chunk(part.sha256, part.size, check);
      if (!bytes && ready) {
        const local = await readLocalFileSlice(ready, offset, part.size);
        if (local && local.length === part.size && digest(local) === part.sha256) {
          bytes = local;
          await this.writeChunk(part.sha256, bytes, check);
        }
      }
      if (bytes) {
        let uploaded = false;
        const name = objects.name(part.sha256);
        if (!this.published.has(name)) {
          const published = await objects.publish(part, bytes, check, () =>
            this.uploads.allowWrite(id, manifest.size, !!upload)
          );
          if (!published.available && upload) return false;
          uploaded = published.uploaded;
          if (published.uploaded) {
            onTransfer?.("upload", bytes.length);
            this.store.diagnostics?.emit("resource", "upload", {
              bytes: bytes.length,
              eventHash: part.sha256,
            });
          }
          this.checked(check);
          if (published.available) this.rememberPublished(published.name, publication);
        }
        upload?.confirmed(part.size, uploaded);
      } else {
        if (upload) {
          if (!this.published.has(objects.name(part.sha256))) this.uploads.missing(id, part.sha256);
          else upload.confirmed(part.size);
          offset += part.size;
          continue;
        }
        const source = await read(part);
        this.checked(check);
        if (!source) return false;
        bytes = source.bytes;
        const published =
          source.name === objects.name(part.sha256)
            ? { name: source.name, available: true }
            : await objects.publish(part, bytes, check, () =>
                this.uploads.allowWrite(id, manifest.size, !!upload)
              );
        await this.writeChunk(part.sha256, bytes, check);
        onTransfer?.("download", bytes.length);
        this.store.diagnostics?.emit("resource", "download", {
          bytes: bytes.length,
          eventHash: part.sha256,
        });
        if (published.available) this.rememberPublished(published.name, publication);
      }
      offset += part.size;
    }
    if (upload) return true;
    if (!ready && !(await this.assemble(manifest, check))) return false;
    await this.remember(manifest, check);
    if (!ready)
      this.store.diagnostics?.emit("resource", "apply", {
        bytes: offset,
        count: manifest.chunks.length,
        eventHash: id,
      });
    return true;
  }
  async trimCache(check: Check = () => undefined) {
    if (!this.provider || !this.root) return;
    if (!replicaResourceCollectionHeld(this.db)) await this.refreshObjects(check);
    return trimReplicaResourceCache(
      {
        collectionHeld: () => replicaResourceCollectionHeld(this.db),
        inventory: async () => {
          await this.directories(check);
          const { usedBytes } = await this.inventory(check);
          this.withQuarantine(false, db =>
            db
              .transaction(() => {
                if (!this.cacheUse.active && !replicaResourceCollectionHeld(this.db))
                  db.exec(
                    "DELETE FROM chunks WHERE hash=(SELECT hash FROM chunks ORDER BY hash LIMIT 1)"
                  );
              })
              .immediate()
          );
          const candidates: { id: string; manifest: string }[] = [];
          if (usedBytes > this.quotaBytes) {
            const recent = await this.recentAccess();
            this.checked(check);
            const oldest = this.db
              .prepare(`WITH recent AS MATERIALIZED (SELECT key,value FROM json_each(?))
              SELECT f.blob_id AS id FROM resource_local_files f
              LEFT JOIN replica_resource_cache c ON c.blob_id=f.blob_id
              LEFT JOIN recent ON recent.key=f.blob_id
              ORDER BY COALESCE(recent.value,c.last_access,0),f.blob_id`)
              .pluck();
            const read = this.db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck();
            for (const id of oldest.iterate(JSON.stringify(recent)) as Iterable<string>) {
              if (this.isPinned(id)) continue;
              const manifest = read.get(id) as string | undefined;
              if (manifest === undefined) continue;
              const material = this.manifest(id, manifest);
              if (!material || isUnavailableResource(material)) continue;
              candidates.push({ id, manifest });
              if (candidates.length === 16) break;
            }
          }
          return { usedBytes, candidates };
        },
        evict: id => {
          const previous = this.cacheUse.eviction ?? Promise.resolve(0);
          const task = previous.then(async () => {
            await this.directories(check);
            const ready = this.store.prepareWrite?.();
            if (ready) await ready;
            this.checked(check);
            if (this.cacheUse.active || this.isPinned(id) || replicaResourceCollectionHeld(this.db))
              return 0;
            const manifest = this.manifest(id);
            if (!manifest || isUnavailableResource(manifest)) return 0;
            const evicted = this.store.write(db => {
              if (!db.prepare("DELETE FROM resource_local_files WHERE blob_id=?").run(id).changes)
                return false;
              db.prepare(
                "INSERT INTO replica_resource_cache VALUES(?,0,1) ON CONFLICT(blob_id)DO UPDATE SET evicted=1"
              ).run(id);
              return true;
            });
            if (!evicted) return 0;
            let freed = 0;
            for (const path of [
              this.filePath(id),
              ...manifest.chunks.map(part => this.chunkPath(part.sha256)),
            ]) {
              this.checked(check);
              try {
                const info = await lstat(path);
                if (!info.isFile() || info.isSymbolicLink()) continue;
                await rm(path);
                freed += info.size;
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
              }
            }
            this.localChanged?.(id);
            return freed;
          });
          this.cacheUse.eviction = task;
          return task.finally(() => {
            if (this.cacheUse.eviction === task) this.cacheUse.eviction = undefined;
          });
        },
      },
      this.provider,
      this.root,
      this.quotaBytes,
      check,
      sha256 => {
        if (!this.objects) throw new Error("资源尚未登记同步来源，原文件保留");
        return this.objects.name(sha256);
      }
    );
  }
  private async inventory(
    check: Check,
    includeOverwrite = false
  ): Promise<ReplicaResourceInventory> {
    const started = performance.now();
    await this.directories(check);
    let usedBytes = 0;
    const blobs: string[] = [],
      chunks: string[] = [];
    for (const folder of ["blobs", "chunks"]) {
      const names = await readdir(join(this.directory, folder));
      // 一次前台读取也会核算整个缓存。限制在途文件数，在每批只读元数据的前后核对会话。
      const batch = 32;
      for (let start = 0; start < names.length; start += batch) {
        this.checked(check);
        const group = names.slice(start, start + batch);
        const sizes = await Promise.all(
          group.map(async name => {
            const filename = join(this.directory, folder, name);
            if (await isAppleDoubleFile(filename)) return;
            const info = await lstat(filename);
            if (info.isFile() && !info.isSymbolicLink()) return info.size;
          })
        );
        this.checked(check);
        for (const [index, size] of sizes.entries()) {
          if (size === undefined) continue;
          usedBytes += size;
          const match = /^([a-f0-9]{64})\.(bin|part)$/.exec(group[index]);
          if (match?.[1] && match[2] === (folder === "blobs" ? "bin" : "part"))
            (folder === "blobs" ? blobs : chunks).push(match[1]);
        }
      }
    }
    // 尚未打开的覆盖同步原件没有本机回执，也必须进入增量上传候选。
    if (includeOverwrite) {
      const known = new Set(blobs);
      for (const entry of await readdir(this.directory, { withFileTypes: true })) {
        this.checked(check);
        const id = /^tau-blob-([a-f0-9]{64})\.bin$/.exec(entry.name)?.[1];
        if (id && entry.isFile() && !known.has(id)) blobs.push(id);
      }
    }
    recordStage("resource:inventory", performance.now() - started, blobs.length + chunks.length);
    return { usedBytes, blobs, chunks };
  }
  async sync(
    check: Check = () => undefined,
    limit = REPLICA_RESOURCE_PAGE_LIMIT,
    context?: ReplicaResourceSyncContext
  ): Promise<ReplicaResourceProgress> {
    const started = performance.now();
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > REPLICA_RESOURCE_PAGE_LIMIT)
      throw new Error("资源同步分页超过预算");
    this.checked(check);
    if (context) this.configure(context.configuration.resourceDownloadMode);
    const blacklist = this.store.profile?.tables.some(
      table => table.name === "resource_sync_blacklist"
    )
      ? " AND resource_blobs.id NOT IN(SELECT resource_id FROM resource_sync_blacklist WHERE resource_id IS NOT NULL)"
      : "";
    const fact = `${replicaResourceFactSql(this.db, "resource_blobs.id")} AND json_type(manifest,'$.chunks')='array'${blacklist}`;
    if (
      !context?.continuation &&
      !this.db.prepare(`SELECT 1 FROM resource_blobs WHERE ${fact} LIMIT 1`).get()
    ) {
      this.uploads.reset();
      return { examined: 0, pending: 0, failed: [] };
    }
    let refreshed = false;
    const refresh = async () => {
      if (refreshed) return;
      await this.refreshObjects(check, context?.noRemoteCollection);
      refreshed = true;
    };
    // 路径见证先刷新，避免旧发布回执使本机原件漏传到退役后的新名字。
    await refresh();
    const restored = this.objects?.restorePublished(context, this.directory);
    const restoredCount = restored?.size ?? 0;
    if (restored) {
      this.published = restored;
      this.uploads.reset();
    }
    const page = await this.uploads.page(
      limit,
      context,
      () => this.inventory(check, true),
      fact,
      async sql => {
        await yieldTask();
        this.checked(check);
        return this.db.prepare(sql).safeIntegers(true).all() as Record<string, unknown>[];
      }
    );
    const rows = page.ids.length
      ? (this.db
          .prepare(
            `SELECT id, CASE WHEN json_extract(manifest,'$.size') <= 262144
        AND json_array_length(manifest,'$.chunks') = 1
        THEN json_extract(manifest,'$.chunks[0].sha256') END AS smallChunk
       FROM (${replicaResourcePageSql(limit, fact, page.ids)})`
          )
          .all() as { id: string; smallChunk: string | null }[])
      : [];
    page.reconcile(rows);
    const withinBudget = replicaResourcePageBudget();
    // 队列保留未完成的附件，已等待过的错误只属于发出请求的这一页。
    const failed: { id: string; error: string }[] = [];
    let examined = 0;
    let backoff = false;
    const uploadFile = async (id: string) => {
      try {
        await page.upload(id, part =>
          this.transferScoped(
            RESOURCE_REFERENCE_PREFIX + id,
            check,
            false,
            refresh,
            part,
            context?.onTransfer,
            context?.shouldYield
          )
        );
      } catch (error) {
        this.checked(check);
        this.store.diagnostics?.changed("resource", "upload", { eventHash: id }, error);
        failed.push({ id, error: error instanceof Error ? error.message : String(error) });
        if (replicaHttpFailure(error)?.backoff) backoff = true;
      }
    };
    // 小原件共用事件传输的四路上限。大文件和同一物理分片仍串行，整批收尾后再让出。
    while (examined < rows.length && !context?.shouldYield?.() && withinBudget(examined)) {
      const batch: string[] = [];
      const chunks = new Set<string>();
      for (const { id, smallChunk } of rows.slice(examined, examined + 4)) {
        if (batch.length && (!smallChunk || chunks.has(smallChunk))) break;
        batch.push(id);
        if (!smallChunk) break;
        chunks.add(smallChunk);
      }
      examined += batch.length;
      const results = await Promise.allSettled(batch.map(uploadFile));
      const stopped = results.find(result => result.status === "rejected");
      if (stopped?.status === "rejected") throw stopped.reason;
      if (backoff) break;
    }
    if (examined || restoredCount)
      this.store.diagnostics?.emit("resource", "summary", {
        tables: ["resource_blobs"],
        count: examined,
        scopeCount: restoredCount,
        durationMs: Math.round(performance.now() - started),
      });
    this.objects?.savePublished(context, this.directory, this.published);
    const pending = page.queue.candidates.size;
    if (examined && !pending && !failed.length && page.queue.usedBytes > this.quotaBytes)
      await this.trimCache(check);
    const allowed = () =>
      this.canIdlePrefetch() &&
      (context?.canIdlePrefetch() ?? true) &&
      (!context || context.configuration.resourceDownloadMode === "idle-prefetch");
    if (
      !pending &&
      !failed.length &&
      this.downloads.mode === "idle-prefetch" &&
      !this.downloads.active &&
      allowed()
    ) {
      const prefetchCheck = this.downloads.prefetchCheck(
        () => this.checked(check),
        allowed,
        () => withinBudget(examined)
      );
      if (!this.objects) throw new Error("资源尚未登记同步来源，原文件保留");
      const candidates = await this.downloads.prefetchPage({
        source: this.store,
        limit,
        fact,
        marked: this.objects.markedHashes(),
        referenced: replicaResourceFactSql(this.db, "resource_blobs.id", {
          requireReference: true,
        }),
        recent: await this.recentAccess(),
        query: async sql => {
          await yieldTask();
          this.checked(check);
          if (!allowed() || this.downloads.active || context?.shouldYield?.()) return [];
          return this.db.prepare(sql).all() as Record<string, unknown>[];
        },
        canContinue: () => allowed() && !context?.shouldYield?.() && withinBudget(examined),
      });
      let usedBytes = page.queue.usedBytes;
      for (const { id } of candidates) {
        if (typeof id !== "string") throw new Error("RESOURCE_INVALID");
        try {
          prefetchCheck();
          const manifest = this.manifest(id);
          if (!manifest || isUnavailableResource(manifest)) continue;
          // 分片与拼装文件均占磁盘；保守预留完整两份，绝不靠淘汰为预取腾空间。
          if (usedBytes + manifest.size * 2 > Math.floor(this.quotaBytes * 0.85)) break;
          examined++;
          const downloaded = await this.transferScoped(
            RESOURCE_REFERENCE_PREFIX + id,
            prefetchCheck,
            false,
            refresh,
            undefined,
            context?.onTransfer
          );
          usedBytes += manifest.size * 2;
          if (!downloaded) break;
        } catch (error) {
          if (error instanceof ReplicaResourcePrefetchYield) break;
          this.checked(check);
          this.store.diagnostics?.changed("resource", "download", { eventHash: id }, error);
          return {
            examined,
            pending,
            failed: [
              ...failed,
              { id, error: error instanceof Error ? error.message : String(error) },
            ],
          };
        }
      }
    }
    return { examined, pending, failed };
  }
}
