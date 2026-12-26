import type { ReplicaResourceUpload } from "@tau/database-replication/progress";
import { createReplicaResourceFactReader } from "@tau/database-replication/resource-facts";
import {
  REPLICA_RESOURCE_PAGE_LIMIT,
  replicaResourcePageBudget,
  replicaResourcePageSql,
  readReplicaResourceInventory,
  ReplicaResourceDownloads,
  ReplicaResourceUploads,
  ReplicaResourcePrefetchYield,
  type ReplicaUploadPolicy,
  type ReplicaResourceRequest,
} from "@tau/database-replication/resource-sync-page";
import {
  replicaHttpFailure,
  type ReplicaResourceDownloadMode,
} from "@tau/database-replication/schedule";
import type { ReplicaResourceSyncContext } from "@tau/database-replication/transport";
import { ReplicaDiagnostics } from "@tau/database-replication/diagnostics";
import { invoke } from "@tauri-apps/api/core";
import { Buffer } from "@tau/database-replication/bytes";
import {
  bytesHash,
  libraryObjectRoot,
  type ReplicaObjectProvider,
  type ReplicationStatus,
} from "@tau/database-replication/transport";
import {
  readResourceMaterial,
  isUnavailableResource,
  resourceReferenceId,
  type ReplicationProfile,
} from "@tau/db-schema/replication";
import type { ChunkManifest } from "@tau/db-schema/sync-protocol";
import type { MobileCaptureScope, ReplicaInvoke } from "./replica-capture";
import { trackLibraryRequest } from "./ipc-requests";
import { trimReplicaResourceCache } from "@tau/database-replication/resource-cache";
import { replicaLocalResourceGcPlanPages } from "@tau/database-replication/resource-gc-fence";
import {
  ReplicaResourceObjects,
  type ResourceProofs,
} from "@tau/database-replication/resource-objects";
import type { ReplicaResourceGcInspection } from "@tau/database-replication/resource-gc-participant";

type ResourceProgress = NonNullable<ReplicationStatus["resources"]>;
interface ResourceEndpoint {
  readonly profile?: ReplicationProfile;
  rows(sql: string): Promise<Record<string, unknown>[]>;
  prepareReferenceTarget?(target: string): Promise<void>;
}
const chunkHash = async (bytes: Uint8Array) =>
  Buffer.from(await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes).buffer)).toString("hex");

export async function archiveMobileReplicaResource(
  scope: { readonly database: string; readonly generation: string; readonly sourceId: string },
  reference: string,
  check: () => void,
  transport: ReplicaInvoke = invoke,
  legacyOriginalMissing = false
): Promise<string> {
  check();
  const result = await trackLibraryRequest(
    transport<string>("library_resource", {
      payload: {
        scope: {
          expectedDatabaseName: scope.database,
          expectedGeneration: scope.generation,
          expectedSourceId: scope.sourceId,
        },
        action: legacyOriginalMissing ? "archiveLegacy" : "archive",
        reference,
      },
    }),
    "library_resource"
  );
  check();
  resourceReferenceId(result);
  return result;
}

/** 清单随事实复制，分片逐个校验；完整原件确认后才记录本机可用。 */
export class MobileReplicaResources {
  private readonly factSql = createReplicaResourceFactReader(sql => this.endpoint.rows(sql));
  private readonly uploads: ReplicaResourceUploads;
  get pendingLargeUploads() {
    return this.uploads.pendingLargeUploads;
  }
  approveLargeUploads(ids: readonly string[], check: () => void) {
    return this.uploads.approveLargeUploads(ids, check);
  }
  private published = new Set<string>();
  private publicationTarget?: string;
  private readonly scope: MobileCaptureScope;
  private readonly root: string;
  private readonly objects: ReplicaResourceObjects;
  private referencesPrepared = false;
  private readonly downloads = new ReplicaResourceDownloads();
  private eviction?: Promise<unknown>;
  constructor(
    scope: MobileCaptureScope,
    private readonly endpoint: ResourceEndpoint,
    private readonly provider: ReplicaObjectProvider,
    private readonly check: () => void,
    private readonly transport: ReplicaInvoke = invoke,
    private readonly diagnostics = new ReplicaDiagnostics({
      source: scope.configuration.sourceId,
      epoch: scope.configuration.epoch,
      actor: scope.configuration.actor,
    }),
    private readonly quotaBytes = 256 * 1024 * 1024,
    private readonly canIdlePrefetch: () => boolean = () => true,
    policy?: ReplicaUploadPolicy
  ) {
    this.uploads = new ReplicaResourceUploads(policy);
    this.scope = structuredClone(scope);
    this.root = `${libraryObjectRoot(scope.configuration.sourceId, scope.configuration.epoch)}resources/chunks/`;
    this.objects = new ReplicaResourceObjects(
      { source: scope.configuration.sourceId, epoch: scope.configuration.epoch },
      provider,
      () => this.collectionHeld(),
      () =>
        replicaLocalResourceGcPlanPages(sql => this.endpoint.rows(sql), {
          source: scope.configuration.sourceId,
          epoch: scope.configuration.epoch,
        })
    );
    if (
      !["resource_blobs", "resource_local_files"].every(table =>
        scope.configuration.tables.includes(table)
      )
    )
      throw new Error("REPLICA_RESOURCES_INVALID: 资源捕获范围不完整");
  }
  private async request<T>(
    action:
      | "resolve"
      | "resolveSession"
      | "readChunk"
      | "readSyncInput"
      | "readSyncState"
      | "installChunk"
      | "quarantineChunk"
      | "cacheInventory"
      | "evictCache"
      | "retentionPins",
    id = "",
    part?: number,
    bytes?: Uint8Array,
    foreground = false
  ): Promise<T> {
    this.check();
    if (
      action !== "cacheInventory" &&
      action !== "retentionPins" &&
      !(action === "readSyncState" && !id)
    )
      resourceReferenceId(`tau-resource:${id}`);
    const result = await trackLibraryRequest(
      this.transport<T>("library_resource", {
        payload: {
          scope: {
            expectedDatabaseName: this.scope.database,
            expectedGeneration: this.scope.configuration.generation,
            expectedSourceId: this.scope.configuration.sourceId,
          },
          action,
          reference: action === "readSyncState" && !id ? "" : `tau-resource:${id}`,
          background: !foreground,
          ...(part === undefined ? {} : { chunk: part }),
          ...(bytes ? { bytes: Buffer.from(bytes).toString("base64") } : {}),
        },
      }),
      "library_resource"
    );
    this.check();
    return result;
  }
  private rememberPublished(hash: string, publication: Set<string>) {
    if (publication !== this.published || this.publicationTarget !== this.provider.targetIdentity)
      return;
    this.published.delete(hash);
    this.published.add(hash);
    if (this.published.size > 4096) {
      const first = this.published.values().next().value;
      if (first) this.published.delete(first);
    }
  }
  private async collectionHeld() {
    const value = await this.request<unknown>("readSyncState");
    if (
      !value ||
      typeof value !== "object" ||
      typeof Reflect.get(value, "held") !== "boolean" ||
      typeof Reflect.get(value, "evicted") !== "boolean"
    )
      throw new Error("RESOURCE_INVALID: 原生资源状态回执无效");
    return Reflect.get(value, "held") as boolean;
  }
  private async refreshObjects(noRemoteCollection = false) {
    const changed = await this.objects.refresh(this.check, noRemoteCollection);
    // 同一插件换目录时回收标记可能完全相同，旧目录的分片回执不能沿用。
    const target = this.provider.targetIdentity;
    if (changed || target !== this.publicationTarget) this.resetPublication();
    this.publicationTarget = target;
  }
  resetPublication() {
    this.published = new Set();
    this.uploads.reset();
  }
  private async transfer(
    id: string,
    manifest: ChunkManifest,
    requested: ReplicaResourceRequest = false,
    refresh = () => this.refreshObjects(),
    upload?: ReplicaResourceUpload,
    check = this.check,
    onTransfer?: ReplicaResourceSyncContext["onTransfer"],
    shouldYield?: ReplicaResourceSyncContext["shouldYield"],
    proofs?: ResourceProofs
  ): Promise<boolean> {
    await refresh();
    const publication = this.published;
    if (!requested && manifest.chunks.some(part => this.objects.marked(part.sha256))) {
      if (!this.referencesPrepared) {
        if (!this.endpoint.prepareReferenceTarget)
          throw new Error("REPLICA_RESOURCE_GC_INVALID: 缺少目标引用索引端口");
        await this.endpoint.prepareReferenceTarget("resource_blobs");
        this.referencesPrepared = true;
      }
      if (
        !(
          await this.endpoint.rows(
            `SELECT 1 WHERE ${await this.factSql(`'${id}'`, { requireReference: true })}`
          )
        ).length
      ) {
        this.uploads.recheck.add(id);
        return true;
      }
    }
    check();
    const first = manifest.chunks[0];
    const readFirst = !!first && !this.published.has(this.objects.name(first.sha256));
    let input: { path: unknown; chunk: unknown } | undefined;
    if (!requested) {
      const value = await this.request<unknown>("readSyncInput", id, readFirst ? 0 : undefined);
      if (!value || typeof value !== "object" || !("path" in value) || !("chunk" in value))
        throw new Error("RESOURCE_INVALID: 原生资源同步回执无效");
      if ("evicted" in value) {
        if (value.evicted !== true || value.path !== null || value.chunk !== null)
          throw new Error("RESOURCE_INVALID: 原生资源清理状态无效");
        return true;
      }
      input = value;
    }
    const read = this.objects.fileReader(requested === true, check);
    const ready = input ? input.path : await this.request<unknown>("resolve", id);
    if (ready !== null && typeof ready !== "string")
      throw new Error("RESOURCE_INVALID: 原生资源就绪回执无效");
    for (let index = 0; index < manifest.chunks.length; index++) {
      check();
      if (upload && shouldYield?.()) return false;
      const part = manifest.chunks[index];
      if (!part) throw new Error("RESOURCE_INVALID: 分片位置缺失");
      if (typeof ready === "string" && this.published.has(this.objects.name(part.sha256))) {
        upload?.confirmed(part.size);
        continue;
      }
      const encoded =
        input && index === 0 && readFirst
          ? input.chunk
          : await this.request<unknown>("readChunk", id, index);
      let bytes: Uint8Array | undefined;
      if (encoded !== null) {
        if (typeof encoded !== "string" || encoded.length > Math.ceil(part.size / 3) * 4)
          throw new Error("RESOURCE_INVALID: 原生分片回执超过预算");
        bytes = Buffer.from(encoded, "base64");
        if (bytes.length !== part.size || (await chunkHash(bytes)) !== part.sha256)
          throw new Error("RESOURCE_INVALID: 原生分片回执校验失败");
        check();
        let uploaded = false;
        if (!this.published.has(this.objects.name(part.sha256))) {
          const published = await this.objects.publish(
            part,
            bytes,
            check,
            () => this.uploads.allowWrite(id, manifest.size, !!upload),
            proofs
          );
          if (!published.available && upload) return false;
          uploaded = published.uploaded;
          if (published.uploaded) {
            onTransfer?.("upload", bytes.length);
            this.diagnostics.emit("resource", "upload", {
              bytes: bytes.length,
              eventHash: part.sha256,
            });
          }
          check();
          if (published.available) this.rememberPublished(published.name, publication);
        }
        upload?.confirmed(part.size, uploaded);
      } else {
        if (upload) {
          if (!this.published.has(this.objects.name(part.sha256)))
            this.uploads.missing(id, part.sha256);
          else upload.confirmed(part.size);
          continue;
        }
        const source = await read(part);
        check();
        if (!source) {
          this.diagnostics.changed("resource", "download", { eventHash: part.sha256, pending: 1 });
          return false;
        }
        bytes = source.bytes;
        const published =
          source.name === this.objects.name(part.sha256)
            ? { name: source.name, available: true }
            : await this.objects.publish(part, bytes, check, () =>
                this.uploads.allowWrite(id, manifest.size, !!upload)
              );
        check();
        const installed = await this.request<unknown>("installChunk", id, index, bytes);
        if (installed !== true) throw new Error("RESOURCE_INVALID: 原生分片未确认安装");
        onTransfer?.("download", bytes.length);
        this.diagnostics.emit("resource", "download", {
          bytes: bytes.length,
          eventHash: part.sha256,
        });
        if (published.available) this.rememberPublished(published.name, publication);
      }
    }
    if (upload) return true;
    const assembled =
      typeof ready === "string" ? ready : await this.request<unknown>("resolve", id);
    if (assembled !== null && typeof assembled !== "string")
      throw new Error("RESOURCE_INVALID: 原生文件装配回执无效");
    if (typeof ready !== "string" && typeof assembled === "string")
      this.diagnostics.emit("resource", "apply", {
        eventHash: id,
        count: manifest.chunks.length,
        bytes: manifest.chunks.reduce((total, part) => total + part.size, 0),
      });
    return typeof assembled === "string";
  }
  configure(mode: ReplicaResourceDownloadMode): void {
    this.downloads.configure(mode);
  }
  async resolve(
    reference: string,
    requested: true | "session" = true
  ): Promise<string | undefined> {
    await this.eviction;
    let path: string | undefined;
    try {
      path = await this.downloads.foreground(() => this.resolveFile(reference, requested));
      return path;
    } finally {
      if (path && !this.downloads.active)
        await this.trimCache().catch(error => {
          this.check();
          this.diagnostics.changed("resource", "apply", {}, error);
        });
    }
  }
  private async resolveFile(
    reference: string,
    requested: true | "session"
  ): Promise<string | undefined> {
    const id = resourceReferenceId(reference);
    const action = requested === "session" ? "resolveSession" : "resolve";
    const ready = await this.request<unknown>(action, id, undefined, undefined, true);
    if (typeof ready === "string") return ready;
    if (ready !== null) throw new Error("RESOURCE_INVALID");
    const raw = (
      await this.endpoint.rows(`SELECT manifest FROM resource_blobs WHERE id='${id}'`)
    )[0]?.manifest;
    if (typeof raw !== "string") return;
    const manifest = readResourceMaterial(JSON.parse(raw), bytesHash);
    if (manifest.rootHash !== id) throw new Error("RESOURCE_INVALID: 资源清单与引用不符");
    if (isUnavailableResource(manifest))
      throw new Error("RESOURCE_ORIGINAL_UNAVAILABLE: 历史资源原件暂不可用，旧引用已保留");
    const download = () => this.transfer(id, manifest, requested);
    try {
      if (!(await this.downloads.download(id, download, requested))) return;
    } catch (error) {
      if (!(error instanceof ReplicaResourcePrefetchYield)) throw error;
      if (!(await this.downloads.download(id, download, requested))) return;
    }
    const path = await this.request<unknown>(action, id, undefined, undefined, true);
    if (typeof path !== "string") throw new Error("RESOURCE_INVALID");
    return path;
  }
  async trimCache() {
    if (this.downloads.active) return { usedBytes: 0, reclaimedBytes: 0, blocked: 0 };
    const inventory = await this.request<{
      usedBytes: number;
      candidates: { id: string; manifest: string }[];
    }>("cacheInventory");
    const { usedBytes } = readReplicaResourceInventory(inventory);
    if (usedBytes <= this.quotaBytes) return { usedBytes, reclaimedBytes: 0, blocked: 0 };
    if (!(await this.collectionHeld())) await this.refreshObjects();
    const task = trimReplicaResourceCache(
      {
        collectionHeld: () => this.collectionHeld(),
        inventory: async () => inventory,
        evict: id => this.request("evictCache", id),
      },
      this.provider,
      this.root.slice(0, -"chunks/".length),
      this.quotaBytes,
      this.check,
      sha256 => this.objects.name(sha256)
    );
    this.eviction = task;
    try {
      return await task;
    } finally {
      if (this.eviction === task) this.eviction = undefined;
    }
  }
  async retentionPins(): Promise<{ complete: boolean; stamp: string; ids: readonly string[] }> {
    const pins = await this.request<{ complete: boolean; stamp: string; ids: readonly string[] }>(
      "retentionPins"
    );
    return { ...pins, complete: pins.complete && !this.downloads.active && !this.eviction };
  }
  async quarantineBytes(
    mark: import("@tau/database-replication/resource-gc-lifecycle").VerifiedReplicaResourceGcMark,
    check: () => void
  ) {
    await this.objects.quarantine(
      mark,
      async (part, bytes) => {
        for await (const { id, index } of this.chunkLocations(part.sha256)) {
          if ((await this.request("quarantineChunk", id, index, bytes)) !== true)
            throw new Error("REPLICA_RESOURCE_GC_INVALID: 隔离分片未耐久保存");
          return;
        }
        throw new Error("REPLICA_RESOURCE_GC_INVALID: 本机缺少隔离分片清单");
      },
      check
    );
  }
  private async *chunkLocations(hash: string) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("RESOURCE_INVALID");
    let after = "",
      index = -1;
    for (;;) {
      const rows = await this.endpoint.rows(
        `SELECT b.id,c.key AS part FROM resource_blobs b,json_each(b.manifest,'$.chunks') c WHERE json_extract(c.value,'$.sha256')='${hash}' AND (b.id>'${after}' OR (b.id='${after}' AND c.key>${index})) ORDER BY b.id,c.key LIMIT 32`
      );
      if (!rows.length) return;
      for (const row of rows) {
        const part = Number(row.part);
        if (typeof row.id !== "string" || !Number.isSafeInteger(part) || part < 0)
          throw new Error("RESOURCE_INVALID: 本机原件位置无效");
        resourceReferenceId(`tau-resource:${row.id}`);
        if (row.id < after || (row.id === after && part <= index))
          throw new Error("RESOURCE_INVALID: 本机原件游标未前进");
        after = row.id;
        index = part;
        yield { id: after, index };
      }
    }
  }
  async prepareGcRelease(inspection: ReplicaResourceGcInspection): Promise<boolean> {
    await this.refreshObjects();
    return this.objects.prepareGcRelease(
      inspection,
      async part => {
        for await (const { id, index } of this.chunkLocations(part.sha256)) {
          const encoded = await this.request<unknown>("readChunk", id, index);
          if (encoded === null) continue;
          if (typeof encoded !== "string" || encoded.length > Math.ceil(part.size / 3) * 4)
            throw new Error("RESOURCE_INVALID: 本机原件回执无效");
          return Buffer.from(encoded, "base64");
        }
      },
      this.check
    );
  }
  async sync(
    limit = REPLICA_RESOURCE_PAGE_LIMIT,
    context?: ReplicaResourceSyncContext
  ): Promise<ResourceProgress> {
    const started = performance.now();
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > REPLICA_RESOURCE_PAGE_LIMIT)
      throw new Error("RESOURCE_INVALID: 资源同步分页超过预算");
    this.check();
    if (context) this.configure(context.configuration.resourceDownloadMode);
    const blacklist = this.scope.configuration.tables.includes("resource_sync_blacklist")
      ? " AND resource_blobs.id NOT IN(SELECT resource_id FROM resource_sync_blacklist WHERE resource_id IS NOT NULL)"
      : "";
    const fact = `${await this.factSql("resource_blobs.id")} AND json_type(manifest,'$.chunks')='array'${blacklist}`;
    if (
      !context?.continuation &&
      !(await this.endpoint.rows(`SELECT 1 FROM resource_blobs WHERE ${fact} LIMIT 1`)).length
    ) {
      this.uploads.reset();
      return { examined: 0, pending: 0, failed: [] };
    }
    let refreshed = false;
    const refresh = async () => {
      if (refreshed) return;
      await this.refreshObjects(context?.noRemoteCollection);
      refreshed = true;
    };
    await refresh();
    const local = JSON.stringify([this.scope.database, this.scope.configuration.generation]);
    const restored = this.objects.restorePublished(context, local);
    const restoredCount = restored?.size ?? 0;
    if (restored) {
      this.resetPublication();
      this.published = restored;
    }
    const page = await this.uploads.page(
      limit,
      context,
      async () => readReplicaResourceInventory(await this.request("cacheInventory")),
      fact,
      sql => this.endpoint.rows(sql)
    );
    const rows = page.ids.length
      ? await this.endpoint.rows(replicaResourcePageSql(limit, fact, page.ids))
      : [];
    page.reconcile(rows);
    const manifests = new Map<string, ChunkManifest>();
    const readManifest = (row: Record<string, unknown>, id: string) => {
      const cached = manifests.get(id);
      if (cached) return cached;
      if (typeof row.manifest !== "string") throw new Error("RESOURCE_INVALID: 资源清单不是文本");
      const manifest = readResourceMaterial(JSON.parse(row.manifest), bytesHash);
      if (manifest.rootHash !== id || isUnavailableResource(manifest))
        throw new Error("RESOURCE_INVALID");
      manifests.set(id, manifest);
      return manifest;
    };
    let proofs: ResourceProofs | undefined;
    let confirmed = 0;
    let verifyMs = 0;
    if (rows.length && this.provider.proveObjects && !context?.shouldYield?.()) {
      const parts: ChunkManifest["chunks"][number][] = [];
      for (const row of rows) {
        try {
          const manifest = readManifest(row, resourceReferenceId(`tau-resource:${row.id}`));
          for (const part of manifest.chunks) {
            if (!this.published.has(this.objects.name(part.sha256))) parts.push(part);
            if (parts.length === 16) break;
          }
          if (parts.length === 16) break;
        } catch {
          // 坏清单仍在逐件上传时单独报告，不阻塞同页其他附件。
          continue;
        }
      }
      const verifying = performance.now();
      const verify = parts.length ? await this.objects.prepareProofs(parts, this.check) : undefined;
      if (parts.length) verifyMs = Math.round(performance.now() - verifying);
      if (verify)
        proofs = (name, bytes) => {
          if (!verify(name, bytes)) return false;
          confirmed++;
          return true;
        };
    }
    const withinBudget = replicaResourcePageBudget();
    const shouldYield = () => context?.shouldYield?.(proofs ? "proofs" : undefined) ?? false;
    // 队列保留未完成的附件，已等待过的错误只属于发出请求的这一页。
    const failed: { id: string; error: string }[] = [];
    let examined = 0;
    for (const row of rows) {
      if (shouldYield() || !withinBudget(examined)) break;
      const id = resourceReferenceId(`tau-resource:${row.id}`);
      examined++;
      try {
        const manifest = readManifest(row, id);
        await page.upload(id, part =>
          this.transfer(
            id,
            manifest,
            false,
            refresh,
            part,
            this.check,
            context?.onTransfer,
            shouldYield,
            proofs
          )
        );
      } catch (error) {
        this.check();
        this.diagnostics.changed("resource", "upload", { eventHash: id }, error);
        failed.push({ id, error: error instanceof Error ? error.message : String(error) });
        if (replicaHttpFailure(error)?.backoff) break;
      }
    }
    if (proofs || restoredCount)
      this.diagnostics.emit("resource", "summary", {
        tables: ["resource_blobs"],
        count: examined,
        scopeCount: restoredCount,
        checkedScopes: confirmed,
        verifyMs,
        durationMs: Math.round(performance.now() - started),
      });
    this.objects.savePublished(context, local, this.published);
    const pending = page.queue.candidates.size;
    if (examined && !pending && !failed.length && page.queue.usedBytes > this.quotaBytes)
      await this.trimCache();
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
      const check = this.downloads.prefetchCheck(this.check, allowed, () => withinBudget(examined));
      const candidates = await this.downloads.prefetchPage({
        source: this.endpoint,
        limit,
        fact,
        marked: this.objects.markedHashes(),
        referenced: await this.factSql("resource_blobs.id", { requireReference: true }),
        recent: page.queue.recent,
        query: sql => this.endpoint.rows(sql),
        canContinue: () => allowed() && !context?.shouldYield?.() && withinBudget(examined),
      });
      let usedBytes = page.queue.usedBytes;
      for (const row of candidates) {
        const id = resourceReferenceId(`tau-resource:${row.id}`);
        try {
          check();
          if (typeof row.manifest !== "string") throw new Error("RESOURCE_INVALID");
          const manifest = readResourceMaterial(JSON.parse(row.manifest), bytesHash);
          if (manifest.rootHash !== id || isUnavailableResource(manifest))
            throw new Error("RESOURCE_INVALID");
          if (usedBytes + manifest.size * 2 > Math.floor(this.quotaBytes * 0.85)) break;
          examined++;
          const downloaded = await this.downloads.download(id, () =>
            this.transfer(id, manifest, false, refresh, undefined, check, context?.onTransfer)
          );
          usedBytes += manifest.size * 2;
          if (!downloaded) break;
        } catch (error) {
          if (error instanceof ReplicaResourcePrefetchYield) break;
          this.check();
          this.diagnostics.changed("resource", "download", { eventHash: id }, error);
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
    this.check();
    return { examined, pending, failed };
  }
}
