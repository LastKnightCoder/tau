import { Buffer } from "./bytes";
import { replicaResourceLabel } from "./resource-facts";
import { isLargeResourceFile } from "@tau/shared/sync-large-files";
import { resourceReferenceId, type ReplicationProfile } from "@tau/db-schema/replication";
import type { ChunkManifest } from "@tau/db-schema/sync-protocol";
import { ReplicaResourceUploadProgress } from "./progress";
import type { ReplicaResourceSyncContext } from "./transport";
import type { ReplicaResourceDownloadMode } from "./schedule";

export const REPLICA_RESOURCE_PAGE_LIMIT = 32;

export function replicaResourcePageBudget() {
  const deadline = performance.now() + 1000;
  return (examined: number) => examined === 0 || performance.now() < deadline;
}

type AccessTimes = Record<string, number>;

export function resourceAccessTimes(value: unknown): AccessTimes {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const pairs = Object.entries(value);
  return pairs.length <= 2048 &&
    pairs.every(
      ([id, time]) => /^[a-f0-9]{64}$/.test(id) && Number.isSafeInteger(time) && time >= 0
    )
    ? Object.fromEntries(pairs)
    : {};
}

export interface ReplicaResourceInventory {
  readonly recent?: AccessTimes;
  readonly usedBytes: number;
  readonly blobs: readonly string[];
  readonly chunks: readonly string[];
}
export function readReplicaResourceInventory(value: unknown): ReplicaResourceInventory {
  if (!value || typeof value !== "object") throw new Error("RESOURCE_CACHE_INVALID");
  const { recent, usedBytes, blobs, chunks } = value as Record<string, unknown>;
  if (
    !Number.isSafeInteger(usedBytes) ||
    Number(usedBytes) < 0 ||
    ![blobs, chunks].every(
      items =>
        Array.isArray(items) &&
        items.every(id => typeof id === "string" && /^[a-f0-9]{64}$/.test(id))
    )
  )
    throw new Error("RESOURCE_CACHE_INVALID");
  return {
    recent: resourceAccessTimes(recent),
    usedBytes: Number(usedBytes),
    blobs: blobs as string[],
    chunks: chunks as string[],
  };
}

export interface ReplicaUploadPolicy {
  thresholdMB(): Promise<number | undefined>;
  approved(id: string): Promise<boolean>;
  approve(id: string): Promise<void>;
}

export interface PendingLargeUpload {
  readonly label?: string;
  readonly id: string;
  readonly size: number;
}

interface UploadQueue {
  recent?: AccessTimes;
  candidates: Map<string, number>;
  usedBytes: number;
  reserved: Set<string>;
  transfer: ReturnType<ReplicaResourceUploadProgress["page"]>;
}

/** 一次排空复用同一批上传候选，资格、清单和实际分片仍按页在当前库复核。 */
export class ReplicaResourceUploads {
  private readonly waiting = new Map<string, PendingLargeUpload>();
  private readonly approved = new Set<string>();
  private thresholdMB?: number;
  constructor(private readonly policy?: ReplicaUploadPolicy) {}

  get pendingLargeUploads(): PendingLargeUpload[] {
    return [...this.waiting.values()];
  }

  async approveLargeUploads(ids: readonly string[], check: () => void) {
    if (!Array.isArray(ids) || ids.some(id => !this.waiting.has(id)))
      throw new Error("REPLICA_PLAN_STALE");
    for (const id of new Set(ids)) {
      check();
      await this.policy?.approve(id);
      check();
      this.approved.add(id);
      this.waiting.delete(id);
    }
  }

  // 云端已有分片只需校验。只有首次需要写入时才按整份文件判断。
  async allowWrite(id: string, size: number, uploading: boolean) {
    if (!uploading) {
      const limit = await this.policy?.thresholdMB();
      return !isLargeResourceFile(size, limit);
    }
    if (!isLargeResourceFile(size, this.thresholdMB) || this.approved.has(id)) return true;
    if (await this.policy?.approved(id)) {
      this.approved.add(id);
      return true;
    }
    this.waiting.set(id, { id, size });
    return false;
  }

  readonly completed = new Set<string>();
  readonly recheck = new Set<string>();
  private readonly partial = new Map<string, Set<string>>();
  private missingCount = 0;
  private readonly progress = new ReplicaResourceUploadProgress();
  private drains = new WeakMap<object, UploadQueue>();

  missing(id: string, hash: string) {
    // 只保留缺片地址。超过预算让该原件下轮重新取证，不能漏掉后来恢复的原件。
    if (this.missingCount >= 8192) {
      this.recheck.add(id);
      return;
    }
    const missing = this.partial.get(id) ?? new Set<string>();
    if (missing.has(hash)) return;
    missing.add(hash);
    this.partial.set(id, missing);
    this.missingCount++;
  }

  reset() {
    this.drains = new WeakMap();
    this.missingCount = 0;
    this.waiting.clear();
    this.completed.clear();
    this.partial.clear();
    this.recheck.clear();
    this.progress.reset();
  }

  async page(
    limit: number,
    context: ReplicaResourceSyncContext | undefined,
    inventory: () => Promise<ReplicaResourceInventory>,
    fact: string,
    query: (sql: string) => Promise<Record<string, unknown>[]>
  ) {
    const drain = context?.drain;
    const generation = this.drains;
    let queue = drain && context?.continuation ? generation.get(drain) : undefined;
    if (!queue) {
      const files = await inventory();
      if (generation !== this.drains) throw new Error("REPLICA_PLAN_STALE");
      // 缺片在库存改变后重新取证，标记回收的对象在下一轮重查引用。
      const blobs = new Set(files.blobs),
        chunks = new Set(files.chunks);
      for (const [id, missing] of this.partial) {
        if (blobs.has(id) || [...missing].some(hash => chunks.has(hash))) this.recheck.add(id);
      }
      for (const id of this.recheck) {
        this.completed.delete(id);
        this.missingCount -= this.partial.get(id)?.size ?? 0;
        this.partial.delete(id);
      }
      this.recheck.clear();
      const candidates = await uploadCandidates(query, fact, blobs, chunks, this.completed);
      if (generation !== this.drains) throw new Error("REPLICA_PLAN_STALE");
      const threshold = candidates.size ? await this.policy?.thresholdMB() : undefined;
      if (generation !== this.drains) throw new Error("REPLICA_PLAN_STALE");
      this.thresholdMB = threshold;
      for (const [id, { size }] of this.waiting) {
        if (!candidates.has(id) || !isLargeResourceFile(size, threshold)) this.waiting.delete(id);
        else candidates.delete(id);
      }
      // rowid 只用于安排次序。旧库重开时从两端交替取件，新原件无需等整库核验，旧件也会前进。
      if (candidates.size > REPLICA_RESOURCE_PAGE_LIMIT) {
        const entries = Array.from(candidates);
        candidates.clear();
        for (let first = 0, last = entries.length - 1; first <= last;) {
          candidates.set(...entries[last--]);
          if (first <= last) candidates.set(...entries[first++]);
        }
      }
      queue = {
        candidates,
        reserved: new Set(),
        usedBytes: files.usedBytes,
        recent: files.recent,
        transfer: this.progress.page(candidates, context?.onProgress),
      };
      if (drain) generation.set(drain, queue);
    }
    const current = queue;
    const ids: string[] = [];
    for (const id of current.candidates.keys()) {
      ids.push(id);
      if (ids.length === limit) break;
    }
    return {
      ids,
      queue: current,
      // 页面按 ids 顺序返回。只移除已核对且不再有资格的前缀，字节限制截断的后缀仍在队列。
      reconcile: (rows: readonly Record<string, unknown>[]) => {
        const available = new Set(rows.map(row => row.id));
        if (
          available.size !== rows.length ||
          rows.some(row => typeof row.id !== "string" || !ids.includes(row.id))
        )
          throw new Error("RESOURCE_INVALID: 附件分页超出候选范围");
        for (const id of ids) {
          if (!available.has(id)) {
            current.transfer.discard(id);
            current.candidates.delete(id);
            current.reserved.delete(id);
          }
          if (id === rows.at(-1)?.id) break;
        }
        if (!current.candidates.size) this.progress.reset();
      },
      upload: async (id: string, transfer: Parameters<UploadQueue["transfer"]["upload"]>[1]) => {
        // 同一排空中，前台抢占或重试不重复预留拼装与分片空间。
        if (!current.reserved.has(id)) {
          current.reserved.add(id);
          current.usedBytes += (current.candidates.get(id) ?? 0) * 2;
        }
        const done = await current.transfer.upload(id, transfer);
        if (generation !== this.drains) return;
        const waiting = this.waiting.get(id);
        if (waiting) {
          current.transfer.discard(id);
          current.candidates.delete(id);
          current.reserved.delete(id);
          const label = await replicaResourceLabel(id, query);
          if (label && this.waiting.get(id) === waiting)
            this.waiting.set(id, { ...waiting, label });
        } else if (done) {
          current.reserved.delete(id);
          current.candidates.delete(id);
          this.completed.add(id);
          if (!current.candidates.size) this.progress.reset();
        }
      },
    };
  }
}

// 在资格和分片展开之前限制物理行数，即使整页都不参与同步也要推进游标。
async function uploadCandidates(
  query: (sql: string) => Promise<Record<string, unknown>[]>,
  fact: string,
  blobs: ReadonlySet<string>,
  chunks: ReadonlySet<string>,
  completed: ReadonlySet<string>
) {
  const candidates = new Map<string, number>();
  let after: bigint | undefined;
  let end: bigint | undefined;
  for (;;) {
    const rows = await query(`WITH page AS MATERIALIZED (
      SELECT rowid AS position, length(CAST(manifest AS BLOB)) AS bytes
      FROM resource_blobs ${after === undefined ? "" : `WHERE rowid>${after} AND rowid<=${end}`}
      ORDER BY rowid LIMIT 128
    ), bounded AS (
      SELECT position, SUM(bytes) OVER (ORDER BY position) AS bytes FROM page
    )
    SELECT bounded.position, ${end ?? "(SELECT max(rowid) FROM resource_blobs)"} AS last,
      CASE WHEN ${fact} THEN resource_blobs.id END AS id, f.blob_id AS local,
      json_extract(manifest,'$.size') AS size,
      ${chunks.size ? "CASE WHEN f.blob_id IS NULL THEN json_extract(manifest,'$.chunks') END" : "NULL"} AS chunks
    FROM bounded CROSS JOIN resource_blobs ON resource_blobs.rowid=bounded.position
    LEFT JOIN resource_local_files f ON f.blob_id=resource_blobs.id
    WHERE bounded.bytes<=1048576 OR bounded.position=(SELECT min(position) FROM page)
    ORDER BY bounded.position`);
    if (!rows.length) return candidates;
    const position = (value: unknown) => {
      if (typeof value !== "bigint" && !Number.isSafeInteger(value))
        throw new Error("RESOURCE_INVALID: 资源分页位置无效");
      return BigInt(value as number | bigint);
    };
    end ??= position(rows[0].last);
    for (const row of rows) {
      const next = position(row.position);
      if (next > end || (after !== undefined && next <= after))
        throw new Error("RESOURCE_INVALID: 资源分页没有前进");
      after = next;
      if (row.id === null) continue;
      const id = resourceReferenceId(`tau-resource:${row.id}`);
      if (completed.has(id)) continue;
      if (row.local === id || blobs.has(id)) candidates.set(id, Number(row.size));
      else if (typeof row.chunks === "string") {
        const parts = JSON.parse(row.chunks) as ChunkManifest["chunks"];
        if (parts.some(part => chunks.has(part.sha256))) candidates.set(id, Number(row.size));
      }
    }
    if (after === end) return candidates;
  }
}

export function replicaResourcePageSql(
  limit: number,
  fact: string,
  where: string | readonly string[],
  recent?: AccessTimes
): string {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > REPLICA_RESOURCE_PAGE_LIMIT)
    throw new Error("RESOURCE_INVALID: 资源同步分页超过预算");
  const keyed = typeof where !== "string";
  const times = recent && JSON.stringify(recent).replaceAll("'", "''");
  const order = keyed
    ? "page.key"
    : times
      ? "COALESCE(access.value,c.last_access,0) DESC,resource_blobs.rowid DESC"
      : "resource_blobs.rowid";
  const source = keyed
    ? `json_each('${JSON.stringify(where).replaceAll("'", "''")}') page CROSS JOIN resource_blobs ON resource_blobs.id=page.value`
    : "resource_blobs";
  return `WITH ${times ? `access AS MATERIALIZED (SELECT key,value FROM json_each('${times}')),` : ""} candidates AS MATERIALIZED(
    SELECT resource_blobs.id,COALESCE(length(CAST(manifest AS BLOB)),0)+256 AS bytes,
      ROW_NUMBER()OVER(ORDER BY ${order})AS position FROM ${source}
    LEFT JOIN replica_resource_cache c ON c.blob_id=resource_blobs.id
    ${times ? "LEFT JOIN access ON access.key=resource_blobs.id" : ""}
    WHERE (${fact}) AND (${keyed ? "1" : where}) ORDER BY ${order} LIMIT ${limit}
  ),bounded AS(SELECT id,position,SUM(bytes)OVER(ORDER BY position)AS bytes FROM candidates)
  SELECT b.id,b.manifest FROM bounded JOIN resource_blobs b ON b.id=bounded.id
  WHERE bytes<=${4 * 1024 * 1024} OR position=1 ORDER BY position`;
}

// 先在合格候选中取最近访问的前一页，避免把整份访问记录塞进移动端的查询消息。
export async function resourcePrefetchPage(
  limit: number,
  fact: string,
  where: string,
  recent: AccessTimes | undefined,
  query: (sql: string) => Promise<Record<string, unknown>[]>,
  canContinue: () => boolean = () => true
) {
  const times = resourceAccessTimes(recent);
  let selected = times;
  const ids = Object.keys(times);
  // GC 条件和历史标记也占用端口预算。无法容纳完整条件时跳过可选预取。
  const budget = 64 * 1024;
  const page = (entries: AccessTimes) => replicaResourcePageSql(limit, fact, where, entries);
  if (Buffer.byteLength(page({})) > budget) return [];
  if (ids.length > 256 || Buffer.byteLength(page(times)) > budget) {
    ids.sort((a, b) => times[b]! - times[a]!);
    const eligible: { id: string; row: bigint }[] = [];
    const filter = (batch: string[]) =>
      `SELECT resource_blobs.id,CAST(resource_blobs.rowid AS TEXT) AS position FROM resource_blobs
        LEFT JOIN replica_resource_cache c ON c.blob_id=resource_blobs.id
        WHERE resource_blobs.id IN (SELECT value FROM json_each('${JSON.stringify(batch)}'))
          AND (${fact}) AND (${where})`;
    const bytesPerId = Buffer.byteLength(JSON.stringify(ids[0] ?? "")) + 1;
    const capacity = Math.min(
      256,
      Math.floor((budget - Buffer.byteLength(filter([]))) / bytesPerId)
    );
    if (capacity < 1) return [];
    for (let offset = 0; offset < ids.length; offset += capacity) {
      if (offset >= 16 * capacity || !canContinue()) return [];
      const batch = ids.slice(offset, offset + capacity);
      const rows = await query(filter(batch));
      for (const { id, position } of rows) {
        if (typeof id !== "string" || typeof position !== "string" || !Object.hasOwn(times, id))
          throw new Error("RESOURCE_INVALID");
        eligible.push({ id, row: BigInt(position) });
      }
      const next = ids[offset + batch.length];
      if (eligible.length >= limit && next && times[batch.at(-1)!] !== times[next]) break;
    }
    eligible.sort(
      (a, b) => times[b.id]! - times[a.id]! || (a.row > b.row ? -1 : a.row < b.row ? 1 : 0)
    );
    selected = Object.fromEntries(eligible.slice(0, limit).map(({ id }) => [id, times[id]]));
  }
  const sql = page(selected);
  return canContinue() && Buffer.byteLength(sql) <= budget ? query(sql) : [];
}

export function replicaResourcePrefetchSql(marked: readonly string[], referenced: string): string {
  const available = `NOT EXISTS(SELECT 1 FROM resource_local_files f WHERE f.blob_id=resource_blobs.id)
    AND COALESCE(c.evicted,0)=0`;
  if (!marked.length) return available;
  return `${available} AND ((${referenced}) OR NOT EXISTS(
      SELECT 1 FROM json_each(resource_blobs.manifest,'$.chunks') part
      WHERE json_extract(part.value,'$.sha256') IN(SELECT value FROM json_each('${JSON.stringify(marked)}'))))`;
}

export class ReplicaResourcePrefetchYield extends Error {}

// 会话恢复需要原件，但缺件应留待下一轮，不能占用主动打开文件的退避时间。
export type ReplicaResourceRequest = boolean | "session";

/** 前台读取共享同一下载；后台在下个分块边界观察配置、前台和宿主让路信号。 */
export class ReplicaResourceDownloads {
  mode: ReplicaResourceDownloadMode = "on-demand";
  active = 0;
  private revision = 0;
  private prefetchIndexed = false;
  private readonly inFlight = new Map<string, { task: Promise<boolean>; session: boolean }>();
  async prefetchPage(input: {
    source: {
      readonly profile?: ReplicationProfile;
      prepareReferenceTarget?(target: string): void | Promise<void>;
    };
    limit: number;
    fact: string;
    marked: readonly string[];
    referenced: string;
    recent?: AccessTimes;
    query(sql: string): Promise<Record<string, unknown>[]>;
    canContinue(): boolean;
  }) {
    const { source, limit, fact, marked, referenced, recent, query } = input;
    const revision = this.revision;
    const canContinue = () =>
      this.mode === "idle-prefetch" &&
      this.revision === revision &&
      !this.active &&
      input.canContinue();
    // 独立文件库没有业务持有者。带资源字段的库只预取仍被引用的原件，旧清单仍可按需读取。
    const owned = source.profile?.tables.some(table =>
      table.fields.some(field =>
        field.codecReferences?.some(ref => ref.targetTable === "resource_blobs" && ref.required)
      )
    );
    const where = owned
      ? `${replicaResourcePrefetchSql([], referenced)} AND (${referenced})`
      : replicaResourcePrefetchSql(marked, referenced);
    const read = () => resourcePrefetchPage(limit, fact, where, recent, query, canContinue);
    const candidates = await read();
    if (!owned || !candidates.length || this.prefetchIndexed || !source.prepareReferenceTarget)
      return candidates;
    // 没有待预取文件时不建索引。首次命中后用建好的索引重新筛选，避免旧清单占满一页。
    if (!canContinue()) return [];
    try {
      await source.prepareReferenceTarget("resource_blobs");
    } catch (error) {
      if (error instanceof Error && error.message === "REPLICA_PLAN_STALE") return [];
      throw error;
    }
    this.prefetchIndexed = true;
    return canContinue() ? read() : [];
  }
  configure(mode: ReplicaResourceDownloadMode): void {
    if (this.mode !== mode) this.revision++;
    this.mode = mode;
  }
  async foreground<T>(read: () => Promise<T>): Promise<T> {
    this.active++;
    this.revision++;
    try {
      return await read();
    } finally {
      this.active--;
    }
  }
  download(
    id: string,
    read: () => Promise<boolean>,
    requested: ReplicaResourceRequest = false
  ): Promise<boolean> {
    const known = this.inFlight.get(id);
    if (known) {
      if (requested === true && known.session)
        return known.task.then(ready => ready || this.download(id, read, requested));
      return known.task;
    }
    const task = read().finally(() => {
      if (this.inFlight.get(id)?.task === task) this.inFlight.delete(id);
    });
    this.inFlight.set(id, { task, session: requested === "session" });
    return task;
  }
  prefetchCheck(check: () => void, allowed: () => boolean, withinBudget: () => boolean) {
    const revision = this.revision;
    return () => {
      check();
      if (
        this.mode !== "idle-prefetch" ||
        this.active ||
        this.revision !== revision ||
        !allowed() ||
        !withinBudget()
      )
        throw new ReplicaResourcePrefetchYield();
    };
  }
}
