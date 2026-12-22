import type Database from "better-sqlite3";
import { hash, randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";

const digestSize = 32;
const maxPages = 512;
const maxCommits = 64;
const maxChanged = 2048;
const maxReceipt = 512 * 1024;

export function pageIndex(pages: number) {
  if (pages > 1024 * 1024) return;
  return new Uint8Array(new SharedArrayBuffer(pages * digestSize));
}

export function indexPages(hashes: Uint8Array, chunk: Buffer, first: number, pageSize: number) {
  let cursor = (first - 1) * digestSize;
  for (let offset = 0; offset < chunk.length; offset += pageSize) {
    hashes.set(hash("sha256", chunk.subarray(offset, offset + pageSize), "buffer"), cursor);
    cursor += digestSize;
  }
}

function leaf(hashes: Uint8Array, page: number) {
  return Buffer.from(hashes.buffer, hashes.byteOffset + (page - 1) * digestSize, digestSize);
}

type PageChange = [number, string | null, string];
const markerKey = "replica:commit-pages";

function readMarker(db: Database.Database) {
  return db.prepare("SELECT value FROM main.schema_meta WHERE key=?").pluck().get(markerKey) as
    | string
    | undefined;
}

interface Changes {
  marker?: string;
  base: string;
  commits: number;
  from: number;
  to: number;
  changes: PageChange[];
}

// 只在内存中逆推，当前末页、全部后值和旧检查点的整库根须同时成立。
export function rewindPages(db: Database.Database, file: string, actual: Uint8Array) {
  try {
    const marker = readMarker(db);
    if (marker !== undefined && !/^[01]\/[a-f0-9-]{36}$/.test(marker)) return;
    // 没有事务标记的旧库只读升级前的证明，绝不猜测未提交的槽位。
    const path = marker === undefined ? file + ".commits" : file + ".commits-" + marker[0];
    if (statSync(path).size > maxReceipt) return;
    const { body, checksum } = JSON.parse(readFileSync(path, "utf8"));
    if (typeof body !== "string" || hash("sha256", body) !== checksum) return;
    const { marker: recorded, base, commits, from, to, changes }: Changes = JSON.parse(body);
    if (
      recorded !== marker ||
      typeof base !== "string" ||
      !Number.isSafeInteger(commits) ||
      commits < 1 ||
      commits > maxCommits ||
      !Number.isSafeInteger(from) ||
      from < 1 ||
      from > to ||
      to !== actual.length / digestSize ||
      !Array.isArray(changes) ||
      !changes.length ||
      changes.length > maxChanged
    )
      return;
    const previous = actual.slice(0, from * digestSize);
    let last = 0,
      appended = 0;
    for (const [number, before, after] of changes) {
      if (
        !Number.isSafeInteger(number) ||
        number <= last ||
        number > to ||
        leaf(actual, number).toString("hex") !== after
      )
        return;
      last = number;
      if (number > from) {
        if (before !== null) return;
        appended++;
      } else {
        if (typeof before !== "string" || !/^[a-f0-9]{64}$/.test(before)) return;
        leaf(previous, number).write(before, "hex");
      }
    }
    if (appended === to - from) return { base, commits, previous };
  } catch {
    // 文件缺失或中断时不能用旧水位认可新数据。
  }
}

export class CommitPages {
  private updated = new Map<number, string>();
  private commits = 0;
  private pages: number;
  private readonly identity;
  private marker: string | undefined;
  constructor(
    private readonly db: Database.Database,
    private readonly pageSize: number,
    private readonly original: Uint8Array,
    private readonly base: string,
    private readonly save?: (slot: number, bytes: string) => void
  ) {
    this.pages = original.length / digestSize;
    this.identity = statSync(db.name, { bigint: true });
    this.marker = readMarker(db);
  }

  matches(actual: Uint8Array, localRoots: ReadonlySet<number>) {
    if (actual.length !== this.pages * digestSize || this.marker !== readMarker(this.db))
      return false;
    // 大段未写入的摘要一次比较，主连接的循环只遍历有界的脏页。
    const before = Buffer.from(
      this.original.buffer,
      this.original.byteOffset,
      this.original.byteLength
    );
    const after = Buffer.from(actual.buffer, actual.byteOffset, actual.byteLength);
    let start = 0;
    const changed = new Set([...this.updated.keys(), ...localRoots]);
    for (const page of [...changed].sort((a, b) => a - b)) {
      const offset = (page - 1) * digestSize;
      if (
        offset < start ||
        offset >= after.length ||
        !after.subarray(start, offset).equals(before.subarray(start, offset))
      )
        return false;
      if (!localRoots.has(page) && leaf(actual, page).toString("hex") !== this.updated.get(page))
        return false;
      start = offset + digestSize;
    }
    return after.subarray(start).equals(before.subarray(start));
  }

  stage(read: (target: Buffer, pageSize: number) => number) {
    const db = this.db;
    if (this.commits >= maxCommits || !db.inTransaction) return;
    const current = statSync(db.name, { bigint: true });
    if (this.identity.dev !== current.dev || this.identity.ino !== current.ino) return;
    if (
      readMarker(db) !== this.marker ||
      (this.save &&
        db
          .prepare(`SELECT 1 FROM main.sqlite_schema WHERE type='trigger' AND tbl_name='schema_meta' COLLATE NOCASE
        UNION ALL SELECT 1 FROM temp.sqlite_schema WHERE type='trigger' AND tbl_name='schema_meta' COLLATE NOCASE`)
          .get())
    )
      return;

    // 始终覆盖非活动槽。SQLite 回滚时，旧标记仍指向完整的上一份证明。
    const slot = this.marker?.startsWith("0/") ? 1 : 0;
    const marker = this.save ? slot + "/" + randomUUID() : this.marker;
    const unsupported = Symbol();
    try {
      const capture = () => {
        if (this.save)
          db.prepare(`INSERT INTO main.schema_meta(key,value,updated_at) VALUES(?,?,0)
          ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`).run(
            markerKey,
            marker
          );
        const pages = Number(db.pragma("main.page_count", { simple: true }));
        if (pages < this.pages || pages - this.pages > maxPages) throw unsupported;
        const stride = this.pageSize + 4;
        const limit = Math.min(maxPages, Math.floor((4 * 1024 * 1024) / this.pageSize));
        const data = Buffer.allocUnsafe(limit * stride);
        const count = read(data, this.pageSize);
        if (!Number.isSafeInteger(count) || count < 1 || count > limit) throw unsupported;
        const updated = new Map(this.updated);
        for (let i = 0; i < count; i++) {
          const start = i * stride;
          const number = data.readUInt32BE(start);
          if (number < 1 || number > pages) throw unsupported;
          updated.set(number, hash("sha256", data.subarray(start + 4, start + stride)));
        }
        for (let page = this.pages + 1; page <= pages; page++)
          if (!updated.has(page)) throw unsupported;
        if (updated.size > maxChanged) throw unsupported;
        const commits = this.commits + 1;
        if (this.save) {
          const from = this.original.length / digestSize;
          const proof: Changes = {
            marker,
            base: this.base,
            commits,
            from,
            to: pages,
            changes: [...updated]
              .sort(([a], [b]) => a - b)
              .map(([number, after]) => [
                number,
                number > from ? null : leaf(this.original, number).toString("hex"),
                after,
              ]),
          };
          const body = JSON.stringify(proof);
          const encoded = JSON.stringify({ body, checksum: hash("sha256", body) });
          if (encoded.length > maxReceipt) throw unsupported;
          this.save(slot, encoded);
        }
        return {
          pages: count,
          durable: !!this.save,
          renew: commits >= maxCommits * 0.75 || updated.size >= maxChanged * 0.75,
          confirm: () => {
            this.marker = marker;
            this.updated = updated;
            this.commits = commits;
            this.pages = pages;
          },
        };
      };
      return this.save ? db.transaction(capture)() : capture();
    } catch (error) {
      // 超预算只撤销标记。已开始签发的证明若落盘失败，外层事务也必须回滚。
      if (this.save && error !== unsupported) throw error;
    }
  }
}

/** 首次核验返回前只记录小笔受管提交涉及的页。新页必须完整覆盖，旧页只保留首次前值。 */
export class OpeningPages {
  private constructor(
    private readonly size: number,
    private readonly initial: number,
    private readonly pages: number,
    private readonly changed: ReadonlyMap<number, { before?: Buffer; after: Buffer }>
  ) {}

  static stage(
    db: Database.Database,
    reader: Database.Database,
    pending: (data: Buffer, size: number) => number,
    read: (data: Buffer, page: number) => void,
    prior?: OpeningPages
  ) {
    const start = performance.now();
    const size = Number(db.pragma("main.page_size", { simple: true }));
    const pages = Number(db.pragma("main.page_count", { simple: true }));
    const limit = Math.min(maxPages, Math.floor((2 * 1024 * 1024) / size));
    if (!db.inTransaction || !reader.inTransaction || !limit) return;
    const old = Number(reader.pragma("main.page_count", { simple: true }));
    if (
      old > pages ||
      (prior && (prior.pages !== old || prior.size !== size)) ||
      pages - old > limit ||
      size !== Number(reader.pragma("main.page_size", { simple: true }))
    )
      return;
    const stride = size + 4;
    const data = Buffer.allocUnsafe(stride * limit);
    const count = pending(data, size);
    if (!Number.isSafeInteger(count) || count <= 0 || count > limit) return;
    const changed = new Map(prior?.changed);
    const previous = Buffer.allocUnsafe(size);
    for (let i = 0; i < count; i++) {
      const offset = i * stride;
      const page = data.readUInt32BE(offset);
      if (page < 1 || page > pages || performance.now() - start > 8) return;
      let before = changed.get(page)?.before;
      if (page <= old && !changed.has(page)) {
        read(previous, page);
        before = hash("sha256", previous, "buffer");
      }
      changed.set(page, {
        before,
        after: hash("sha256", data.subarray(offset + 4, offset + stride), "buffer"),
      });
    }
    if (changed.size > maxChanged) return;
    for (let page = old + 1; page <= pages; page++) if (!changed.has(page)) return;
    return new OpeningPages(size, prior?.initial ?? old, pages, changed);
  }

  // 只改写本次核对专用的临时摘要，不能据此签发当前映像的回执。
  rewind(actual: Uint8Array, pageSize: number) {
    if (pageSize !== this.size || actual.byteLength !== this.pages * digestSize) return;
    for (const [page, { before, after }] of this.changed) {
      const current = leaf(actual, page);
      if (!current.equals(after) || page <= this.initial !== Boolean(before)) return;
      if (before) before.copy(current);
    }
    return actual.subarray(0, this.initial * digestSize);
  }
}
