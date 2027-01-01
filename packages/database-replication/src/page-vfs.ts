import type { Sqlite3Result, Sqlite3Static } from "@sqlite.org/sqlite-wasm";

export interface ReplicaPageSource {
  readonly pageSize: number;
  readonly compactCache?: boolean;
  readonly captureBacklog?: boolean;
  readonly pages: number;
  read(first: number, count: number): Uint8Array;
  /** 提示只能选择同一来源内的页号，首块仍经过 SQLite 文件头核验。 */
  readAhead?(
    page: number,
    cached: (page: number) => boolean
  ): { numbers: readonly number[]; bytes: Uint8Array } | undefined;
  accessed?(page: number, bytes: Uint8Array): void;
  valid(): boolean;
  close(): void;
}

interface Slot {
  offset: number;
  owners: number;
}

export interface ReplicaPageFile {
  read(bytes: Uint8Array, options: { at: number }): number;
  write(bytes: Uint8Array, options: { at: number }): number;
  close(): void;
}

// 逻辑偏移可超过 4 GiB。私有文件紧凑分配，只按实际改动和回滚日志占空间。
class Arena {
  private next = 0;
  private readonly free: number[] = [];
  private readonly cache = new Map<number, Uint8Array>();
  private readonly recentPages = new Map<number, Uint8Array>();
  private readonly dirty = new Map<Slot, Uint8Array>();
  files = 0;
  // VFS 回调只能向 SQLite 返回整数，保留首个读页故障供规划器区分过期和真实 I/O 错误。
  failure?: Error;
  private readonly blockPages: number;
  private readonly recentPageLimit: number;
  private lastBlock = -1;
  private descending = false;
  constructor(
    readonly source: ReplicaPageSource,
    readonly file: ReplicaPageFile
  ) {
    // 稀疏读取只取小块，顺序访问仍合并为一次跨端调用。
    this.blockPages = Math.max(1, (16 * 1024) / source.pageSize);
    // 长队列逐笔逆放可能反复扫描同一批原页，只扩大该租约的按页缓存。
    const budgetMiB = source.captureBacklog ? 20 : source.compactCache ? 2 : 12;
    this.recentPageLimit = (budgetMiB * 1024 * 1024) / source.pageSize;
  }
  allocate(): Slot {
    return { offset: (this.free.pop() ?? this.next++) * this.source.pageSize, owners: 1 };
  }
  release(slot: Slot) {
    if (--slot.owners === 0) {
      this.dirty.delete(slot);
      this.free.push(slot.offset / this.source.pageSize);
    }
  }
  load(slot: Slot, page: Uint8Array) {
    const cached = this.dirty.get(slot);
    if (cached) page.set(cached);
    else if (this.file.read(page, { at: slot.offset }) !== page.length)
      throw new Error("REPLICA_PAGES_IO");
  }
  save(slot: Slot, page: Uint8Array) {
    // 短事务经常反复改写同一批页和日志。只将超出预算的私有页写到磁盘。
    this.dirty.delete(slot);
    if (this.dirty.size * page.length >= 1024 * 1024) {
      const first = this.dirty.entries().next();
      if (first.done) throw new Error("REPLICA_PAGES_INVALID");
      const [old, bytes] = first.value;
      if (this.file.write(bytes, { at: old.offset }) !== bytes.length)
        throw new Error("REPLICA_PAGES_FULL");
      this.dirty.delete(old);
    }
    this.dirty.set(slot, page);
  }
  original(index: number) {
    const page = this.loadOriginal(index);
    try {
      this.source.accessed?.(index + 1, page);
    } catch (error) {
      this.fail(error);
    }
    return page;
  }
  private readonly cached = (page: number) => {
    const index = page - 1;
    const width = this.blockPages;
    return this.recentPages.has(index) || this.cache.has(index - (index % width));
  };
  private loadOriginal(index: number) {
    // 稀疏索引按页保留，避免每个热页长期占用整块预读空间。
    const hit = this.recentPages.get(index);
    if (hit) {
      this.recentPages.delete(index);
      this.recentPages.set(index, hit);
      return hit;
    }
    const { pageSize } = this.source;
    if (this.source.readAhead && index * pageSize >= 256 * 1024 && !this.cached(index + 1)) {
      try {
        const batch = this.source.readAhead(index + 1, this.cached);
        if (batch) {
          const { numbers, bytes } = batch;
          if (
            numbers[0] !== index + 1 ||
            bytes.length !== numbers.length * pageSize ||
            bytes.length > 256 * 1024 ||
            numbers.some(n => !Number.isInteger(n) || n <= 1 || n > this.source.pages)
          )
            throw new Error("REPLICA_PAGES_INVALID");
          for (const [position, number] of numbers.entries()) {
            if (position && !this.recentPages.has(number - 1))
              this.remember(
                number - 1,
                bytes.subarray(position * pageSize, (position + 1) * pageSize)
              );
          }
          return this.remember(index, bytes.subarray(0, pageSize));
        }
      } catch (error) {
        this.fail(error);
      }
    }
    return this.remember(index, this.blockPage(index));
  }
  private remember(index: number, bytes: Uint8Array) {
    // SQLite 在本次读取中拷走数据，回收的原页可直接作为下一次读页的目标。
    let page: Uint8Array | undefined;
    if (this.recentPages.size >= this.recentPageLimit) {
      const oldest = this.recentPages.entries().next();
      if (!oldest.done) {
        this.recentPages.delete(oldest.value[0]);
        page = oldest.value[1];
      }
    }
    page ??= new Uint8Array(bytes.length);
    page.set(bytes);
    this.recentPages.set(index, page);
    return page;
  }
  private fail(error: unknown): never {
    const code = error instanceof Error ? error.message.split(":")[0] : undefined;
    if (code === "REPLICA_STORAGE_FULL" || code === "REPLICA_CHANGESET_DAMAGED")
      this.failure ??= new Error(code);
    this.failure ??=
      error instanceof Error && /^REPLICA_PAGES_(STALE|INVALID|IO(:[0-9]+)?)$/.test(error.message)
        ? error
        : new Error("REPLICA_PAGES_IO");
    throw error;
  }
  private blockPage(index: number) {
    const { pageSize, pages } = this.source;
    // 交错扫描索引与正文时按整块淘汰，避免把同一块拆成多次跨端缺页请求。
    const width = this.blockPages;
    let first = index - (index % width);
    const offset = (index - first) * pageSize;
    // 只认实际访问的连续三个块，避免把一次正向预读误判为逆放。
    const reverse = this.source.compactCache && this.descending && this.lastBlock === first + width;
    if (this.source.compactCache && this.lastBlock !== first) {
      this.descending = this.lastBlock === first + width;
      this.lastBlock = first;
    }
    const hit = this.cache.get(first);
    if (hit) {
      this.cache.delete(first);
      this.cache.set(first, hit);
      return hit.subarray(offset, offset + pageSize);
    }
    // 稀疏访问从请求页向后保留一个小块，跨对齐边界本身不代表长顺序扫描。
    const sequential = index === first && (first === 0 || this.cache.has(first - width));
    const budget =
      sequential || reverse
        ? 256 * 1024
        : first * pageSize < 1024 * 1024
          ? 64 * 1024
          : offset + 16 * 1024;
    let count = width;
    // 捕获逆放沿相邻块倒序预读，遇到已缓存块时停止。
    while (count * pageSize < budget) {
      const next = reverse ? first - width : first + count;
      if (next < 0 || next >= pages || this.cache.has(next)) break;
      if (reverse) first = next;
      count += width;
    }
    count = Math.min(pages - first, count);
    let block: Uint8Array;
    try {
      block = this.source.read(first + 1, count);
    } catch (error) {
      this.fail(error);
    }
    if (block.length !== count * pageSize) throw new Error("REPLICA_PAGES_INVALID");
    if (!first) {
      const view = new DataView(block.buffer, block.byteOffset, block.byteLength);
      const size = view.getUint16(16);
      if (
        new TextDecoder().decode(block.subarray(0, 16)) !== "SQLite format 3\0" ||
        (size === 1 ? 65536 : size) !== pageSize ||
        view.getUint32(56) !== 1 ||
        ![1, 2].includes(block[18]) ||
        ![1, 2].includes(block[19]) ||
        (view.getUint32(24) === view.getUint32(92) &&
          view.getUint32(28) !== 0 &&
          view.getUint32(28) !== pages)
      )
        throw new Error("REPLICA_PAGES_INVALID");
      // 来源的 WAL 已由原生 pager 合成，私有库使用自己的回滚日志。
      block[18] = block[19] = 1;
    }
    for (let start = 0; start < count; start += width) {
      const bytes =
        count > width ? block.slice(start * pageSize, (start + width) * pageSize) : block;
      this.cache.set(first + start, bytes);
      if (this.cache.size * width * pageSize > (this.source.compactCache ? 1 : 4) * 1024 * 1024) {
        const oldest = this.cache.keys().next();
        if (!oldest.done) this.cache.delete(oldest.value);
      }
    }
    const start = (index - first) * pageSize;
    return block.subarray(start, start + pageSize);
  }
}

class PageFile {
  private readonly slots = new Map<number, Slot>();
  private inherited: number;
  size: number;
  constructor(
    readonly arena: Arena,
    size: number,
    parent?: PageFile
  ) {
    arena.files++;
    this.size = size;
    this.inherited = parent?.inherited ?? size;
    if (parent)
      for (const [index, slot] of parent.slots) {
        slot.owners++;
        this.slots.set(index, slot);
      }
  }
  private load(index: number, page: Uint8Array) {
    const slot = this.slots.get(index);
    if (slot) {
      this.arena.load(slot, page);
    } else {
      const remaining = this.inherited - index * page.length;
      if (remaining > 0) page.set(this.arena.original(index).subarray(0, remaining));
      if (remaining < page.length) page.fill(0, Math.max(0, remaining));
    }
  }
  private save(index: number, page: Uint8Array) {
    const before = this.slots.get(index);
    const slot = before?.owners === 1 ? before : this.arena.allocate();
    this.arena.save(slot, page);
    if (before && before !== slot) this.arena.release(before);
    this.slots.set(index, slot);
  }
  transfer(offset: number, bytes: Uint8Array, write: boolean) {
    const size = this.arena.source.pageSize;
    const length = write ? bytes.length : Math.max(0, Math.min(bytes.length, this.size - offset));
    if (!write) bytes.fill(0, length);
    for (let done = 0; done < length;) {
      const start = offset + done,
        index = Math.floor(start / size),
        at = start % size;
      const n = Math.min(size - at, length - done);
      const part = bytes.subarray(done, done + n);
      if (!write && n === size && !this.slots.has(index) && start + size <= this.inherited) {
        part.set(this.arena.original(index));
        done += n;
        continue;
      }
      // OPFS 只接收独立缓冲，避免把可增长 WASM 堆传入 WebKit。
      const page = new Uint8Array(size);
      if (!write || n !== size) this.load(index, page);
      if (write) {
        page.set(part, at);
        this.save(index, page);
      } else part.set(page.subarray(at, at + n));
      done += n;
    }
    if (write) this.size = Math.max(this.size, offset + length);
    return length === bytes.length;
  }
  truncate(size: number) {
    const pageSize = this.arena.source.pageSize;
    if (size < this.size) {
      for (const [index, slot] of this.slots)
        if (index * pageSize >= size) {
          this.arena.release(slot);
          this.slots.delete(index);
        }
      const index = Math.floor(size / pageSize);
      if (size % pageSize && this.slots.has(index)) {
        const page = new Uint8Array(pageSize);
        this.load(index, page);
        page.fill(0, size % pageSize);
        this.save(index, page);
      }
      this.inherited = Math.min(size, this.inherited);
    }
    this.size = size;
  }
  close() {
    this.truncate(0);
    if (--this.arena.files === 0) {
      try {
        this.arena.file.close();
      } finally {
        this.arena.source.close();
      }
    }
  }
}

export function installPageVfs(sqlite: Sqlite3Static) {
  const { capi, wasm } = sqlite;
  const name = "tau-pages-" + crypto.randomUUID();
  const vfs = new capi.sqlite3_vfs(),
    io = new capi.sqlite3_io_methods();
  const files = new Map<string, PageFile>();
  const handles = new Map<number, { file: PageFile; lock: number }>();
  function unlink(path: string) {
    const file = files.get(path);
    if (!file) return;
    if ([...handles.values()].some(item => item.file === file))
      throw new Error("REPLICA_PAGES_BUSY");
    files.delete(path);
    file.close();
  }
  const handle = (p: number) => {
    const entry = handles.get(p);
    if (!entry) throw new Error("REPLICA_PAGES_CLOSED");
    return entry;
  };
  function safe(body: () => Sqlite3Result): Sqlite3Result {
    try {
      return body();
    } catch (error) {
      return error instanceof Error &&
        (error.message === "REPLICA_PAGES_FULL" ||
          error.message.startsWith("REPLICA_STORAGE_FULL") ||
          error.name === "QuotaExceededError")
        ? capi.SQLITE_FULL
        : capi.SQLITE_IOERR;
    }
  }
  function setLock(p: number, lock: number) {
    return safe(() => {
      handle(p).lock = lock;
      return 0;
    });
  }
  Object.assign(io, { $iVersion: 1 });
  vfs.$iVersion = 1;
  vfs.$szOsFile = Reflect.get(capi.sqlite3_file, "structInfo").sizeof;
  vfs.$mxPathname = 256;
  vfs.$zName = wasm.allocCString(name, false);
  vfs.addOnDispose(vfs.$zName);
  sqlite.vfs.installVfs({
    io: {
      struct: io,
      methods: {
        xRead: (p, dest, n, offset) =>
          safe(() =>
            handle(p).file.transfer(Number(offset), wasm.heap8u().subarray(dest, dest + n), false)
              ? 0
              : capi.SQLITE_IOERR_SHORT_READ
          ),
        xWrite: (p, src, n, offset) =>
          safe(() => {
            handle(p).file.transfer(Number(offset), wasm.heap8u().subarray(src, src + n), true);
            return 0;
          }),
        xTruncate: (p, size) =>
          safe(() => {
            handle(p).file.truncate(Number(size));
            return 0;
          }),
        xFileSize: (p, out) =>
          safe(() => {
            wasm.poke64(out, BigInt(handle(p).file.size));
            return 0;
          }),
        xClose: p => {
          handles.delete(p);
          return 0;
        },
        xSync: () => 0,
        xFileControl: () => capi.SQLITE_NOTFOUND,
        xDeviceCharacteristics: () => 0,
        xSectorSize: p => (handles.get(p)?.file.arena.source.pageSize ?? 4096) as Sqlite3Result,
        xLock: setLock,
        xUnlock: setLock,
        xCheckReservedLock: (p, out) =>
          safe(() => {
            wasm.poke32(out, handle(p).lock >= capi.SQLITE_LOCK_RESERVED ? 1 : 0);
            return 0;
          }),
      },
    },
    vfs: {
      struct: vfs,
      methods: {
        xOpen: (_, z, p, flags, out) =>
          safe(() => {
            const path = z && wasm.cstrToJs(z);
            if (!path) return capi.SQLITE_CANTOPEN;
            let file = files.get(path);
            if (!file && flags & capi.SQLITE_OPEN_MAIN_JOURNAL && path.endsWith("-journal")) {
              const parent = files.get(path.slice(0, -8));
              if (parent) {
                file = new PageFile(parent.arena, 0);
                files.set(path, file);
              }
            }
            if (!file) return capi.SQLITE_CANTOPEN;
            if ([...handles.values()].some(item => item.file === file)) return capi.SQLITE_BUSY;
            handles.set(p, { file, lock: 0 });
            const descriptor = new capi.sqlite3_file(p);
            descriptor.$pMethods = io.pointer;
            descriptor.dispose();
            if (out) wasm.poke32(out, flags);
            return 0;
          }),
        xAccess: (_, z, _flags, out) =>
          safe(() => {
            wasm.poke32(out, files.has(wasm.cstrToJs(z) ?? "") ? 1 : 0);
            return 0;
          }),
        xDelete: (_, z) =>
          safe(() => {
            unlink(wasm.cstrToJs(z) ?? "");
            return 0;
          }),
        xFullPathname: (_, z, n, out) => (wasm.cstrncpy(out, z, n) < n ? 0 : capi.SQLITE_CANTOPEN),
        xRandomness: (_, n, out) =>
          safe(() => {
            wasm.heap8u().set(crypto.getRandomValues(new Uint8Array(n)), out);
            return n as Sqlite3Result;
          }),
        xSleep: () => 0,
        xCurrentTime: (_, out) =>
          safe(() => {
            wasm.poke64f(out, 2440587.5 + Date.now() / 86400000);
            return 0;
          }),
      },
    },
  });
  return {
    mount(path: string, source: ReplicaPageSource, file: ReplicaPageFile) {
      const arena = new Arena(source, file);
      files.set(path, new PageFile(arena, source.pages * source.pageSize));
    },
    fork(path: string, child: string) {
      const parent = files.get(path);
      if (!parent) throw new Error("REPLICA_PAGES_CLOSED");
      files.set(child, new PageFile(parent.arena, parent.size, parent));
    },
    has: (path: string) => files.has(path),
    failure: (path: string) => files.get(path)?.arena.failure,
    valid: (path: string) => files.get(path)?.arena.source.valid() ?? false,
    open: (path: string) => new sqlite.oo1.DB(path, "w", name),
    unlink(path: string) {
      unlink(path + "-journal");
      unlink(path);
    },
    close() {
      capi.sqlite3_vfs_unregister(vfs);
      io.dispose();
      vfs.dispose();
    },
  };
}
