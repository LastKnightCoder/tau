import sqlite3InitModule, {
  type PreparedStatement,
  type SAHPoolUtil,
  type Sqlite3Static,
  type SqlValue,
} from "@sqlite.org/sqlite-wasm";
import type Database from "better-sqlite3";
import { Buffer, decodeUtf8, isReplicaBytes } from "./bytes";
import { createHash } from "./crypto";
import {
  REPLICA_STREAM_CHUNK_BYTES,
  ReplicaDriver,
  type CapturedRow,
  type NativeScalar,
  type ReplicaChangesetRead,
} from "./driver";
import type { ReplicaJoinDelta } from "./bootstrap";
import type { ReplicaDiagnostics } from "./diagnostics";
import { standaloneImage } from "./physical";
import { installPageVfs, type ReplicaPageFile, type ReplicaPageSource } from "./page-vfs";

const textEncoder = new TextEncoder();
const sqliteTableKey = (name: string) => name.replace(/[A-Z]/g, c => c.toLowerCase());

type RawColumns = {
  sqlite3_column_type(statement: number, column: number): number;
  sqlite3_column_int64(statement: number, column: number): bigint;
  sqlite3_column_double(statement: number, column: number): number;
  sqlite3_column_blob(statement: number, column: number): number;
  sqlite3_column_bytes(statement: number, column: number): number;
  sqlite3_column_text(statement: number, column: number): number;
  sqlite3_value_text(value: number): number;
  sqlite3_bind_text(
    statement: number,
    index: number,
    data: number,
    bytes: number,
    destructor: number
  ): number;
  sqlite3_bind_blob(
    statement: number,
    index: number,
    data: number,
    bytes: number,
    destructor: number
  ): number;
};

export interface ReplicaPlanningFiles {
  beginJoin?(driver: ReplicaDriver, tables: readonly string[]): ReplicaJoinDelta | undefined;
  open(name: string): InstanceType<Sqlite3Static["oo1"]["DB"]>;
  importDb(name: string, next: () => Promise<Uint8Array | undefined>): Promise<void>;
  importSnapshot?(name: string, expected: { id: string; bytes: number; sha256: string }): void;
  unlink(name: string): void;
  close(): Promise<void>;
}

/** WASM只持有隔离规划映像；用户库由宿主的耐久原生事务负责。 */
export class WasmReplicaRuntime {
  private readonly files = new Set<string>();
  private pages?: ReturnType<typeof installPageVfs>;
  openPages(source: ReplicaPageSource, file: ReplicaPageFile): ReplicaDriver {
    const path = this.fileName();
    this.pages ??= installPageVfs(this.sqlite);
    this.pages.mount(path, source, file);
    return this.openPagedDatabase(path, { cacheKiB: source.compactCache ? 1024 : 4096 });
  }
  private openPagedDatabase(path: string, lease: { cacheKiB: number }) {
    try {
      return this.openDatabase(undefined, path, lease);
    } catch (error) {
      const failure = this.pages?.has(path) ? this.releaseFile(path) : undefined;
      throw failure ?? error;
    }
  }
  openHandle(path: string) {
    if (this.pages?.has(path)) return this.pages.open(path);
    if (!this.storage) throw new Error("REPLICA_PLANNING_REQUIRED");
    return this.storage.open(path);
  }
  private constructor(
    readonly sqlite: Sqlite3Static,
    readonly planningPool?: SAHPoolUtil,
    readonly storage?: ReplicaPlanningFiles,
    private readonly diagnostics?: ReplicaDiagnostics
  ) {}
  static async create(
    options: {
      wasmUrl?: string;
      planningDirectory?: string;
      diagnostics?: ReplicaDiagnostics;
      install?: (sqlite: Sqlite3Static) => ReplicaPlanningFiles;
    } = {}
  ): Promise<WasmReplicaRuntime> {
    const initialize = sqlite3InitModule as (options?: {
      locateFile(path: string): string;
    }) => Promise<Sqlite3Static>;
    const sqlite = await initialize(
      options.wasmUrl
        ? {
            locateFile: path => {
              if (path !== "sqlite3.wasm") throw new Error("SQLite WASM资源路径无效");
              return options.wasmUrl ?? path;
            },
          }
        : undefined
    );
    if (
      !sqlite.capi.sqlite3session_create ||
      !sqlite.capi.sqlite3changeset_apply_v2 ||
      !sqlite.capi.sqlite3session_changeset_strm ||
      !sqlite.capi.sqlite3changeset_start_strm ||
      !sqlite.capi.sqlite3changeset_apply_v2_strm ||
      !sqlite.capi.sqlite3_deserialize
    )
      throw new Error("SQLite WASM缺少复制所需能力");
    if (options.install) {
      if (options.planningDirectory) throw new Error("REPLICA_PLANNING_SCOPE");
      return new WasmReplicaRuntime(
        sqlite,
        undefined,
        options.install(sqlite),
        options.diagnostics
      );
    }
    let pool: SAHPoolUtil | undefined;
    if (options.planningDirectory !== undefined) {
      if (!/^tau-replica-plan-[a-f0-9]{16,64}$/.test(options.planningDirectory))
        throw new Error("REPLICA_PLANNING_SCOPE: 规划文件作用域无效");
      pool = await sqlite.installOpfsSAHPoolVfs({
        name: "tau-replica-planning",
        directory: options.planningDirectory,
        initialCapacity: 12,
        preserveOnInitFailure: true,
        clearOnInit: true,
      });
      await pool.reserveMinimumCapacity(12);
    }
    const opfs = pool;
    return new WasmReplicaRuntime(
      sqlite,
      pool,
      opfs
        ? {
            open: name => new opfs.OpfsSAHPoolDb(name),
            async importDb(name, next) {
              // OPFS 在索取下一块前已写完当前块，避免让旧 WebView 持有整份导入映像。
              const block = new Uint8Array(REPLICA_STREAM_CHUNK_BYTES);
              await opfs.importDb(name, async () => {
                const bytes = await next();
                if (!bytes) return;
                block.set(bytes);
                return bytes.length === block.length ? block : block.subarray(0, bytes.length);
              });
            },
            unlink: name => {
              opfs.unlink(name);
            },
            async close() {
              await opfs.removeVfs();
            },
          }
        : undefined,
      options.diagnostics
    );
  }
  private fileName(): string {
    return `/replica-${crypto.randomUUID()}.db`;
  }
  get planningFiles(): number {
    return this.files.size;
  }
  releaseFile(name: string): Error | undefined {
    const pages = this.pages;
    if (pages?.has(name)) {
      const failure = pages.failure(name);
      try {
        pages.unlink(name);
      } finally {
        // 页 VFS 先解除挂载再关闭文件，关闭失败也不应留下虚假的活动连接。
        if (!pages.has(name)) this.files.delete(name);
      }
      return failure;
    }
    this.storage?.unlink(name);
    this.files.delete(name);
  }
  async closePlanningFiles(): Promise<void> {
    if (this.files.size) throw new Error("REPLICA_PLANNING_BUSY: 规划连接尚未关闭");
    this.pages?.close();
    this.pages = undefined;
    await this.storage?.close();
  }
  async openFile(
    chunks: AsyncIterable<Uint8Array>,
    expected: { readonly id?: string; readonly bytes: number; readonly sha256: string }
  ): Promise<ReplicaDriver> {
    const pool = this.storage;
    if (!pool) throw new Error("REPLICA_PLANNING_REQUIRED: 需要私有文件规划能力");
    const started = performance.now();
    const expectedBytes = expected.bytes;
    if (
      !Number.isSafeInteger(expectedBytes) ||
      expectedBytes < 512 ||
      expectedBytes % 512 ||
      !/^[a-f0-9]{64}$/.test(expected.sha256)
    )
      throw new Error("REPLICA_SNAPSHOT_INVALID: 规划文件长度无效");
    const name = this.fileName(),
      iterator = chunks[Symbol.asyncIterator]();
    const header = new Uint8Array(100);
    const digest = createHash("sha256");
    const openImported = () => {
      const driver = this.openDatabase(undefined, name);
      this.diagnostics?.emit("plan", "prepared", {
        reason: "storage-import",
        bytes: expectedBytes,
        durationMs: performance.now() - started,
      });
      return driver;
    };
    let received = 0,
      ended = false;
    try {
      if (pool.importSnapshot && expected.id) {
        const first = await iterator.next();
        if (
          first.done ||
          first.value.length < 100 ||
          decodeUtf8(first.value.subarray(0, 16)) !== "SQLite format 3\0" ||
          new DataView(first.value.buffer, first.value.byteOffset).getUint32(56, false) !== 1
        )
          throw new Error("REPLICA_SNAPSHOT_INVALID: 快照头不完整");
        pool.importSnapshot(name, {
          id: expected.id,
          bytes: expectedBytes,
          sha256: expected.sha256,
        });
        return openImported();
      }
      await pool.importDb(name, async () => {
        const next = await iterator.next();
        if (next.done) {
          ended = true;
          if (
            received !== expectedBytes ||
            decodeUtf8(header.subarray(0, 16)) !== "SQLite format 3\0" ||
            digest.digest("hex") !== expected.sha256 ||
            new DataView(header.buffer).getUint32(56, false) !== 1
          )
            throw new Error("REPLICA_SNAPSHOT_INVALID: 规划文件不完整或编码不支持");
          return undefined;
        }
        const bytes = next.value;
        if (
          !isReplicaBytes(bytes) ||
          !bytes.length ||
          bytes.length > REPLICA_STREAM_CHUNK_BYTES ||
          received + bytes.length > expectedBytes
        )
          throw new Error("REPLICA_SNAPSHOT_INVALID: 规划分片超过声明范围");
        if (received < header.length)
          header.set(bytes.subarray(0, header.length - received), received);
        received += bytes.length;
        digest.update(bytes);
        return bytes;
      });
      return openImported();
    } catch (error) {
      pool.unlink(name);
      throw error;
    } finally {
      if (!ended) await iterator.return?.();
    }
  }
  open(image?: Uint8Array): ReplicaDriver {
    return this.openDatabase(image, this.storage && !image ? this.fileName() : undefined);
  }
  private openDatabase(
    image?: Uint8Array,
    name?: string,
    lease?: { cacheKiB: number }
  ): ReplicaDriver {
    const database = new WasmDatabase(this, image, name, lease?.cacheKiB ?? 8192);
    if (name) this.files.add(name);
    return new ReplicaDriver({
      // 窄适配面遵循SQL引擎现有同步连接契约，额外宿主API不在WASM开放。
      database: database as Database.Database,
      auditPageBytes: name && !lease ? 128 * 1024 : undefined,
      command: (name, value) => database.command(name, value),
      startVerification: (tables, expected) => database.startVerification(tables, expected),
      fork: value => {
        if (typeof value === "string" && value !== ":memory:")
          throw new Error("WASM规划不能打开主机文件");
        const start = performance.now();
        const driver = this.open(isReplicaBytes(value) ? value : undefined);
        this.diagnostics?.changed("plan", "prepared", {
          reason: "storage-fork",
          durationMs: performance.now() - start,
        });
        return driver;
      },
      scratch: () => this.open(),
      ...(lease && name && this.pages?.has(name)
        ? {
            pages: {
              lease,
              fork: () => {
                const child = this.fileName();
                if (!this.pages) throw new Error("REPLICA_PAGES_CLOSED");
                this.pages.fork(name, child);
                return this.openPagedDatabase(child, lease);
              },
              valid: () => this.pages?.valid(name) ?? false,
              failure: () => this.pages?.failure(name),
            },
          }
        : {}),
      stamp: () => database.stamp(),
      readTables: () => {
        throw new Error("WASM规划不提供宿主查询依赖采集");
      },
    });
  }
}

class WasmDatabase {
  readonly handle: InstanceType<Sqlite3Static["oo1"]["DB"]>;
  readonly name: string;
  readonly memory: boolean;
  readonly readonly = false;
  readonly betterSqlite3 = false;
  private safe = true;
  private depth = 0;
  private session = 0;
  private delta = 0;
  private streaming = false;
  private textBuffer?: Uint8Array;
  private readonly idleStatements = new Map<string, PreparedStatement>();
  constructor(
    private readonly runtime: WasmReplicaRuntime,
    image: Uint8Array | undefined,
    name: string | undefined,
    cacheKiB: number
  ) {
    this.name = name ?? ":memory:";
    this.memory = !name;
    this.handle = name ? runtime.openHandle(name) : new runtime.sqlite.oo1.DB(":memory:", "c");
    if (name) {
      try {
        // 分页分支共享 VFS 原页缓存，避免为每个私有镜像重复保留整份热页。
        this.handle.exec(`PRAGMA cache_size=-${cacheKiB};PRAGMA journal_size_limit=0`);
      } catch (error) {
        this.handle.close();
        throw runtime.releaseFile(name) ?? error;
      }
    }
    if (image) {
      const standalone = standaloneImage(image);
      if (
        new DataView(standalone.buffer, standalone.byteOffset, standalone.byteLength).getUint32(
          56,
          false
        ) !== 1
      ) {
        this.handle.close();
        throw new Error("当前SQLite WASM仅接纳UTF-8规划映像，原库保留");
      }
      try {
        this.deserialize("main", standalone, false);
      } catch (error) {
        this.handle.close();
        throw error;
      }
    }
  }
  private get sqlite() {
    return this.runtime.sqlite;
  }
  private get capi() {
    return this.sqlite.capi;
  }
  private get wasm() {
    return this.sqlite.wasm;
  }
  private get pointer(): number {
    const pointer = this.handle.pointer;
    if (!pointer) throw new Error("WASM规划连接已关闭");
    return pointer;
  }
  get open(): boolean {
    return Boolean(this.handle.pointer);
  }
  get inTransaction(): boolean {
    return this.capi.sqlite3_get_autocommit(this.pointer) === 0;
  }
  defaultSafeIntegers(value = true) {
    this.safe = value;
    return this;
  }
  aggregate(): never {
    throw new Error("WASM复制规划不开放聚合扩展");
  }
  loadExtension(): never {
    throw new Error("WASM复制规划不加载宿主扩展");
  }
  backup(): never {
    throw new Error("WASM复制规划不写宿主文件");
  }
  table(): never {
    throw new Error("WASM复制规划不注册外部虚拟表");
  }
  unsafeMode(): never {
    throw new Error("WASM复制规划不启用unsafe模式");
  }
  exec(sql: string) {
    this.assertAvailable();
    this.handle.exec(sql);
    return this;
  }
  prepare(sql: string): Database.Statement {
    this.assertAvailable();
    return new WasmStatement(this, sql, this.safe) as Database.Statement;
  }
  acquireStatement(sql: string): PreparedStatement {
    this.assertAvailable();
    const statement = this.idleStatements.get(sql);
    this.idleStatements.delete(sql);
    return statement ?? this.handle.prepare(sql);
  }
  statementError(error: unknown) {
    if (error instanceof this.sqlite.SQLite3Error)
      return Object.assign(error, { code: this.capi.sqlite3_js_rc_str(error.resultCode) });
    return error;
  }
  releaseStatement(sql: string, statement: PreparedStatement): void {
    if (!statement.pointer) return;
    try {
      statement.reset(true);
    } catch (error) {
      statement.finalize();
      throw error;
    }
    // 只复用空闲短语句；重入查询持有自己的游标，动态SQL不能使缓存无界增长。
    if (sql.length > 16384 || this.idleStatements.has(sql)) {
      statement.finalize();
      return;
    }
    this.idleStatements.set(sql, statement);
    if (this.idleStatements.size > 128) {
      const oldest = this.idleStatements.keys().next().value;
      if (oldest !== undefined) {
        this.idleStatements.get(oldest)?.finalize();
        this.idleStatements.delete(oldest);
      }
    }
  }
  pragma(sql: string, options?: { simple?: boolean }): unknown {
    // 官方构建省略UTF-16，encoding pragma无行；输入映像已明确核验为UTF-8。
    if (sql.trim().toLowerCase() === "encoding")
      return options?.simple ? "UTF-8" : [{ encoding: "UTF-8" }];
    const statement = this.prepare(`PRAGMA ${sql}`);
    return options?.simple ? statement.pluck().get() : statement.all();
  }
  function(name: string, fn: (...values: NativeScalar[]) => NativeScalar) {
    this.assertAvailable();
    this.handle.createFunction(name, (_context, ...values) =>
      fn(
        ...(values.map(value =>
          isReplicaBytes(value) ? Buffer.from(value) : value
        ) as NativeScalar[])
      )
    );
    return this;
  }
  transaction<T, A extends unknown[]>(body: (...args: A) => T) {
    const run =
      (behavior: string) =>
      (...args: A): T => {
        const nested = this.inTransaction,
          savepoint = `replica_wasm_${++this.depth}`;
        this.exec(nested ? `SAVEPOINT ${savepoint}` : `BEGIN ${behavior}`);
        try {
          const result = body(...args);
          if (
            result &&
            typeof result === "object" &&
            typeof Reflect.get(result, "then") === "function"
          )
            throw new Error("WASM事务不能等待异步工作");
          this.exec(nested ? `RELEASE ${savepoint}` : "COMMIT");
          return result;
        } catch (error) {
          if (this.inTransaction)
            this.exec(nested ? `ROLLBACK TO ${savepoint};RELEASE ${savepoint}` : "ROLLBACK");
          throw error;
        } finally {
          this.depth--;
        }
      };
    const deferred = run("DEFERRED");
    return Object.assign(deferred, {
      default: deferred,
      deferred,
      immediate: run("IMMEDIATE"),
      exclusive: run("EXCLUSIVE"),
    });
  }
  private assertAvailable(): void {
    if (this.streaming) throw new Error("WASM变化流回调不能重入当前数据库");
  }
  private check(status: number) {
    if (status !== this.capi.SQLITE_OK)
      throw Object.assign(
        new Error(`SQLite WASM失败(${status}): ${this.capi.sqlite3_errmsg(this.pointer)}`),
        { resultCode: status }
      );
  }
  private input<T>(bytes: Uint8Array, body: (pointer: number) => T): T {
    const pointer = this.wasm.alloc(Math.max(1, bytes.length));
    this.wasm.heap8u().set(bytes, pointer);
    try {
      return body(pointer);
    } finally {
      this.wasm.dealloc(pointer);
    }
  }
  private deserialize(schema: string, bytes: Uint8Array, readonly: boolean) {
    const pointer = this.capi.sqlite3_malloc64(BigInt(bytes.length));
    if (!pointer) throw new Error("WASM规划映像分配失败");
    this.wasm.heap8u().set(bytes, pointer);
    const flags =
      this.capi.SQLITE_DESERIALIZE_FREEONCLOSE |
      (readonly ? this.capi.SQLITE_DESERIALIZE_READONLY : this.capi.SQLITE_DESERIALIZE_RESIZEABLE);
    const status = this.capi.sqlite3_deserialize(
      this.pointer,
      schema,
      pointer,
      bytes.length,
      bytes.length,
      flags
    );
    if (status !== this.capi.SQLITE_OK) {
      this.capi.sqlite3_free(pointer);
      this.check(status);
    }
  }
  serialize(): Buffer {
    this.assertAvailable();
    const size = this.wasm.alloc(8);
    let pointer = 0;
    try {
      this.wasm.poke64(size, 0n);
      pointer = this.capi.sqlite3_serialize(this.pointer, "main", size, 0);
      const length = Number(this.wasm.peek64(size));
      if (!pointer || !Number.isSafeInteger(length) || length < 100 || length > 256 * 1024 * 1024)
        throw new Error("WASM规划映像大小无效");
      return Buffer.from(this.wasm.heap8u().subarray(pointer, pointer + length));
    } finally {
      if (pointer) this.capi.sqlite3_free(pointer);
      this.wasm.dealloc(size);
    }
  }
  stamp() {
    return JSON.stringify(
      [
        this.pragma("data_version", { simple: true }),
        this.pragma("schema_version", { simple: true }),
        this.capi.sqlite3_total_changes64(this.pointer),
      ],
      (_key, value: unknown) => (typeof value === "bigint" ? String(value) : value)
    );
  }
  startVerification(tables: readonly string[], expected: readonly CapturedRow[]) {
    this.assertAvailable();
    if (this.session) throw new Error("WASM捕获已开始");
    this.session = this.start(tables, expected);
  }
  private start(tables: readonly string[], expected?: readonly CapturedRow[]): number {
    const output = this.wasm.alloc(4);
    let session = 0;
    try {
      this.wasm.pokePtr(output, 0);
      this.check(this.capi.sqlite3session_create(this.pointer, "main", output));
      session = this.wasm.peekPtr(output);
      // 预期表显式登记以保留配置中的大小写。其余表按实际写入捕获，仍能查出意外副作用。
      if (expected && tables.length >= 16 && expected.length < tables.length) {
        const touched = new Set(expected.map(row => sqliteTableKey(row.table)));
        const names = new Set<string>();
        for (const table of tables) {
          const key = sqliteTableKey(table);
          if (touched.has(key)) this.check(this.capi.sqlite3session_attach(session, table));
          else names.add(key);
        }
        this.capi.sqlite3session_table_filter(
          session,
          (_, name) => Number(names.has(sqliteTableKey(name))),
          0
        );
      } else {
        for (const table of tables) this.check(this.capi.sqlite3session_attach(session, table));
      }
      return session;
    } catch (error) {
      if (session) this.capi.sqlite3session_delete(session);
      throw error;
    } finally {
      this.wasm.dealloc(output);
    }
  }
  private take(session: number): Buffer {
    if (!session) throw new Error("WASM捕获尚未开始");
    const output = this.wasm.alloc(8);
    let pointer = 0;
    try {
      this.wasm.pokePtr(output + 4, 0);
      this.check(this.capi.sqlite3session_changeset(session, output, output + 4));
      pointer = this.wasm.peekPtr(output + 4);
      const length = this.wasm.peek32(output);
      return Buffer.from(this.wasm.heap8u().subarray(pointer, pointer + length));
    } finally {
      if (pointer) this.capi.sqlite3_free(pointer);
      this.wasm.dealloc(output);
    }
  }
  private value(pointer: number): NativeScalar | undefined {
    if (!pointer) return undefined;
    switch (this.capi.sqlite3_value_type(pointer)) {
      case this.capi.SQLITE_NULL:
        return null;
      case this.capi.SQLITE_INTEGER:
        return this.capi.sqlite3_value_int64(pointer);
      case this.capi.SQLITE_FLOAT:
        return this.capi.sqlite3_value_double(pointer);
      case this.capi.SQLITE_BLOB: {
        const data = this.capi.sqlite3_value_blob(pointer),
          length = this.capi.sqlite3_value_bytes(pointer);
        return Buffer.from(this.wasm.heap8u().subarray(data, data + length));
      }
      case this.capi.SQLITE_TEXT: {
        const data = (this.wasm.exports as RawColumns).sqlite3_value_text(pointer),
          length = this.capi.sqlite3_value_bytes(pointer);
        return decodeUtf8(this.wasm.heap8u().subarray(data, data + length));
      }
      default:
        throw new Error("WASM changeset值类型无效");
    }
  }
  private inspect(bytes: Uint8Array): CapturedRow[] {
    const rows: CapturedRow[] = [];
    this.input(bytes, input =>
      this.visitIterator(
        output => this.capi.sqlite3changeset_start(output, bytes.length, input),
        row => rows.push(row)
      )
    );
    return rows;
  }
  private visitIterator(
    start: (output: number) => number,
    visit: (row: CapturedRow) => void,
    rawText = false
  ): void {
    const output = this.wasm.alloc(28);
    let iterator = 0;
    try {
      this.wasm.pokePtr(output, 0);
      const status = start(output);
      iterator = this.wasm.peekPtr(output);
      this.check(status);
      for (;;) {
        const status = this.capi.sqlite3changeset_next(iterator);
        if (status === this.capi.SQLITE_DONE) break;
        if (status !== this.capi.SQLITE_ROW) this.check(status);
        this.check(
          this.capi.sqlite3changeset_op(iterator, output + 4, output + 8, output + 12, output + 16)
        );
        this.check(this.capi.sqlite3changeset_pk(iterator, output + 20, output + 24));
        const table = this.wasm.cstrToJs(this.wasm.peekPtr(output + 4)),
          count = this.wasm.peek32(output + 8),
          operation = this.wasm.peek32(output + 12),
          keys = this.wasm.peekPtr(output + 20);
        const oldValues: (NativeScalar | undefined)[] = [],
          newValues: (NativeScalar | undefined)[] = [];
        const oldText: (Uint8Array | undefined)[] = [],
          newText: (Uint8Array | undefined)[] = [];
        for (let column = 0; column < count; column++) {
          for (const [values, read, present] of [
            [oldValues, this.capi.sqlite3changeset_old, operation !== this.capi.SQLITE_INSERT],
            [newValues, this.capi.sqlite3changeset_new, operation !== this.capi.SQLITE_DELETE],
          ] as const) {
            let pointer = 0;
            if (present) {
              this.check(read(iterator, column, output + 24));
              pointer = this.wasm.peekPtr(output + 24);
            }
            values.push(this.value(pointer));
            if (rawText) {
              let text: Uint8Array | undefined;
              if (pointer && this.capi.sqlite3_value_type(pointer) === this.capi.SQLITE_TEXT) {
                const data = (this.wasm.exports as RawColumns).sqlite3_value_text(pointer);
                text = Buffer.from(
                  this.wasm.heap8u().subarray(data, data + this.capi.sqlite3_value_bytes(pointer))
                );
              }
              (values === oldValues ? oldText : newText).push(text);
            }
          }
        }
        if (!table) throw new Error("WASM changeset表名无效");
        visit({
          table,
          operation:
            operation === this.capi.SQLITE_INSERT
              ? "insert"
              : operation === this.capi.SQLITE_UPDATE
                ? "update"
                : "delete",
          indirect: this.wasm.peek32(output + 16) !== 0,
          primaryKey: Array.from(
            this.wasm.heap8u().subarray(keys, keys + count),
            value => value !== 0
          ),
          oldValues,
          newValues,
          ...(rawText ? { textBytes: { oldValues: oldText, newValues: newText } } : {}),
        });
      }
    } finally {
      if (iterator) this.capi.sqlite3changeset_finalize(iterator);
      this.wasm.dealloc(output);
    }
  }
  private streamInput<T>(read: ReplicaChangesetRead, body: (input: number) => T): T {
    let failed = false,
      failure: unknown;
    const input = this.wasm.installFunction(
      "i(ppp)",
      (_context: number, data: number, size: number) => {
        try {
          const capacity = this.wasm.peek32(size);
          if (capacity <= 0) {
            this.wasm.poke32(size, 0);
            return this.capi.SQLITE_OK;
          }
          const bytes = read(capacity);
          this.wasm.heap8u().set(bytes, data);
          this.wasm.poke32(size, bytes.length);
          return this.capi.SQLITE_OK;
        } catch (error) {
          failed = true;
          failure = error;
          this.wasm.poke32(size, 0);
          return this.capi.SQLITE_ABORT;
        }
      }
    );
    try {
      const value = body(input);
      if (failed) throw failure;
      return value;
    } catch (error) {
      if (failed) throw failure;
      throw error;
    } finally {
      this.wasm.uninstallFunction(input);
    }
  }
  private writeStream(session: number, write: (bytes: Uint8Array) => void): void {
    if (!session) throw new Error("WASM捕获尚未开始");
    let failed = false,
      failure: unknown;
    const output = this.wasm.installFunction(
      "i(ppp)",
      (_context: number, data: number, size: number) => {
        try {
          for (let offset = 0; offset < size; offset += REPLICA_STREAM_CHUNK_BYTES)
            write(
              Buffer.from(
                this.wasm
                  .heap8u()
                  .subarray(
                    data + offset,
                    data + Math.min(offset + REPLICA_STREAM_CHUNK_BYTES, size)
                  )
              )
            );
          return this.capi.SQLITE_OK;
        } catch (error) {
          failed = true;
          failure = error;
          return this.capi.SQLITE_ABORT;
        }
      }
    );
    this.streaming = true;
    try {
      const status = this.capi.sqlite3session_changeset_strm(session, output, 0);
      if (failed) throw failure;
      this.check(status);
    } finally {
      this.streaming = false;
      this.wasm.uninstallFunction(output);
    }
  }
  private applyChangeset(bytes: Uint8Array | ReplicaChangesetRead, inverse = false) {
    if (!this.inTransaction) throw new Error("WASM应用变化要求外层事务");
    const api = this.capi;
    const flags = 0x0008 | (inverse ? 0x0002 : 0);
    const conflicts: {
      type: number;
      table?: string;
      operation?: CapturedRow["operation"];
      foreignKeys?: Record<string, SqlValue>[];
      extendedCode?: number;
    }[] = [];
    const abort = (_context: number, type: number, iterator?: number) => {
      const conflict: (typeof conflicts)[number] = { type };
      conflicts.push(conflict);
      try {
        // 外键回调没有当前行，回滚后又看不到违规关系，只在失败现场取有限的结构信息。
        if (type === api.SQLITE_CHANGESET_FOREIGN_KEY) {
          conflict.foreignKeys = this.handle.selectObjects(
            'SELECT "table",parent,fkid FROM pragma_foreign_key_check LIMIT 4'
          );
        } else if (iterator) {
          const code = api.sqlite3_extended_errcode(this.pointer);
          if (code > 255) conflict.extendedCode = code;
          const output = this.wasm.alloc(16);
          try {
            this.check(
              api.sqlite3changeset_op(iterator, output, output + 4, output + 8, output + 12)
            );
            conflict.table = this.wasm.cstrToJs(this.wasm.peekPtr(output)) ?? undefined;
            const op = this.wasm.peek32(output + 8);
            conflict.operation =
              op === api.SQLITE_INSERT ? "insert" : op === api.SQLITE_UPDATE ? "update" : "delete";
          } finally {
            this.wasm.dealloc(output);
          }
        }
      } catch {
        // 取样失败仍按原冲突中止，不能让异常穿过 SQLite 回调。
      }
      return api.SQLITE_CHANGESET_ABORT;
    };
    if (typeof bytes !== "function")
      return this.input(bytes, pointer => ({
        status: api.sqlite3changeset_apply_v2(
          this.pointer,
          bytes.length,
          pointer,
          0,
          abort,
          0,
          0,
          0,
          flags
        ),
        conflicts,
      }));
    this.streaming = true;
    try {
      return this.streamInput(bytes, input => ({
        status: api.sqlite3changeset_apply_v2_strm(
          this.pointer,
          input,
          0,
          0,
          abort,
          0,
          0,
          0,
          flags
        ),
        conflicts,
      }));
    } finally {
      this.streaming = false;
    }
  }
  private apply(bytes: Uint8Array | ReplicaChangesetRead, captured: boolean, inverse = false) {
    if (!this.inTransaction) throw new Error("WASM应用变化要求外层事务");
    const state = this.wasm.alloc(4);
    try {
      this.check(
        this.capi.sqlite3_db_config(
          this.pointer,
          this.capi.SQLITE_DBCONFIG_ENABLE_TRIGGER,
          -1,
          state
        )
      );
      const triggers = this.wasm.peek32(state);
      if (captured)
        this.check(
          this.capi.sqlite3_db_config(this.pointer, this.capi.SQLITE_DBCONFIG_ENABLE_TRIGGER, 0)
        );
      try {
        return this.applyChangeset(bytes, inverse);
      } finally {
        if (captured)
          this.check(
            this.capi.sqlite3_db_config(
              this.pointer,
              this.capi.SQLITE_DBCONFIG_ENABLE_TRIGGER,
              triggers
            )
          );
      }
    } finally {
      this.wasm.dealloc(state);
    }
  }
  private diff(
    request: { before: Uint8Array; tables: readonly string[] },
    write?: (bytes: Uint8Array) => void
  ): Buffer | undefined {
    if (this.session) throw new Error("WASM差量要求空闲捕获端口");
    this.exec("ATTACH ':memory:' AS replica_before");
    let session = 0;
    try {
      this.deserialize("replica_before", standaloneImage(request.before), true);
      session = this.start(request.tables);
      for (const table of request.tables)
        this.check(this.capi.sqlite3session_diff(session, "replica_before", table, 0));
      if (write) {
        this.writeStream(session, write);
        return;
      }
      return this.take(session);
    } finally {
      if (session) this.capi.sqlite3session_delete(session);
      this.exec("DETACH replica_before");
    }
  }
  command(name: string, input?: unknown): unknown {
    this.assertAvailable();
    switch (name) {
      case "start":
      case "startDelta": {
        if (!Array.isArray(input) || input.some(value => typeof value !== "string"))
          throw new Error("WASM捕获表清单无效");
        if (name === "start") {
          if (this.session) throw new Error("WASM捕获已开始");
          this.session = this.start(input);
        } else {
          if (this.delta) throw new Error("WASM元数据捕获已开始");
          this.delta = this.start(input);
        }
        return;
      }
      case "stop":
        if (this.session) this.capi.sqlite3session_delete(this.session);
        this.session = 0;
        return;
      case "stopDelta":
        if (this.delta) this.capi.sqlite3session_delete(this.delta);
        this.delta = 0;
        return;
      case "writeChanges":
      case "writeDelta":
        if (typeof input === "function")
          return this.writeStream(
            name === "writeChanges" ? this.session : this.delta,
            input as (bytes: Uint8Array) => void
          );
        break;
      case "visitChanges": {
        if (!input || typeof input !== "object") break;
        const read = Reflect.get(input, "read"),
          visit = Reflect.get(input, "visit");
        if (typeof read !== "function" || typeof visit !== "function") break;
        return this.streamInput(read as ReplicaChangesetRead, stream =>
          this.visitIterator(
            output => this.capi.sqlite3changeset_start_strm(output, stream, 0),
            visit as (row: CapturedRow) => void,
            true
          )
        );
      }
      case "applyChanges":
        if (typeof input === "function") return this.applyChangeset(input as ReplicaChangesetRead);
        break;
      case "take":
        return this.take(this.session);
      case "takeDelta":
        return this.take(this.delta);
      case "inspect":
        if (isReplicaBytes(input)) return this.inspect(input);
        break;
      case "apply":
      case "applyCaptured":
      case "applyInverseCaptured":
        if (typeof input === "function")
          return this.apply(input as ReplicaChangesetRead, true, name === "applyInverseCaptured");
        if (isReplicaBytes(input))
          return this.apply(input, name !== "apply", name === "applyInverseCaptured");
        break;
      case "diff":
      case "writeDifference": {
        if (!input || typeof input !== "object") break;
        const before = Reflect.get(input, "before"),
          tables = Reflect.get(input, "tables");
        if (
          isReplicaBytes(before) &&
          Array.isArray(tables) &&
          tables.every(value => typeof value === "string")
        )
          if (name === "diff") return this.diff({ before, tables });
          else {
            const write = Reflect.get(input, "write");
            if (typeof write === "function")
              return this.diff({ before, tables }, write as (bytes: Uint8Array) => void);
          }
        break;
      }
    }
    throw new Error(`WASM复制调用无效: ${name}`);
  }
  close() {
    if (!this.open) return this;
    this.command("stop");
    this.command("stopDelta");
    for (const statement of this.idleStatements.values()) statement.finalize();
    this.idleStatements.clear();
    this.handle.close();
    if (!this.memory) this.runtime.releaseFile(this.name);
    return this;
  }
  // 同一 WASM 实例内直接复制大字段。SQLITE_TRANSIENT 让目标在来源游标前进前取得独立副本。
  copyColumns(read: PreparedStatement, write: PreparedStatement) {
    const source = read.pointer,
      target = write.pointer;
    if (!source || !target || read.columnCount !== write.parameterCount)
      throw new Error("WASM 镜像列不匹配");
    const raw = this.wasm.exports as RawColumns;
    for (let i = 0; i < read.columnCount; i++) {
      const type = raw.sqlite3_column_type(source, i);
      if (type === this.capi.SQLITE_TEXT || type === this.capi.SQLITE_BLOB) {
        const text = type === this.capi.SQLITE_TEXT;
        const pointer = text
          ? raw.sqlite3_column_text(source, i)
          : raw.sqlite3_column_blob(source, i);
        const length = raw.sqlite3_column_bytes(source, i);
        if (!pointer) {
          if (text || length || this.capi.sqlite3_errcode(this.pointer) === this.capi.SQLITE_NOMEM)
            throw new Error("WASM 镜像字段读取失败");
          this.bindBytes(write, i + 1, new Uint8Array(0));
        } else
          this.check(
            (text ? raw.sqlite3_bind_text : raw.sqlite3_bind_blob)(
              target,
              i + 1,
              pointer,
              length,
              -1
            )
          );
      } else if (type === this.capi.SQLITE_FLOAT)
        this.bindReal(write, i + 1, raw.sqlite3_column_double(source, i));
      else if (type === this.capi.SQLITE_INTEGER)
        write.bind(i + 1, raw.sqlite3_column_int64(source, i));
      else if (type === this.capi.SQLITE_NULL) write.bind(i + 1, null);
      else throw new Error("WASM列类型无效");
    }
  }
  sharesMemory(other: WasmDatabase) {
    return this.runtime === other.runtime;
  }
  column(statement: PreparedStatement, index: number, safe: boolean): NativeScalar {
    const pointer = statement.pointer;
    if (!pointer) throw new Error("WASM语句已结束");
    // 这里的参数均为已检查的语句指针和列号，直接读取原生标量，避免每列重复建立转换作用域。
    const raw = this.wasm.exports as RawColumns;
    switch (raw.sqlite3_column_type(pointer, index)) {
      case this.capi.SQLITE_NULL:
        return null;
      case this.capi.SQLITE_INTEGER: {
        const value = raw.sqlite3_column_int64(pointer, index);
        return safe ? value : Number(value);
      }
      case this.capi.SQLITE_FLOAT:
        return raw.sqlite3_column_double(pointer, index);
      case this.capi.SQLITE_BLOB: {
        const data = raw.sqlite3_column_blob(pointer, index),
          length = raw.sqlite3_column_bytes(pointer, index);
        return Buffer.from(this.wasm.heap8u().subarray(data, data + length));
      }
      case this.capi.SQLITE_TEXT: {
        const data = raw.sqlite3_column_text(pointer, index),
          length = raw.sqlite3_column_bytes(pointer, index);
        return decodeUtf8(this.wasm.heap8u().subarray(data, data + length));
      }
      default:
        throw new Error("WASM列类型无效");
    }
  }
  changes(): bigint {
    return this.capi.sqlite3_changes64(this.pointer);
  }
  lastInsert(): bigint {
    return this.capi.sqlite3_last_insert_rowid(this.pointer);
  }
  statementReadonly(statement: PreparedStatement): boolean {
    const pointer = statement.pointer;
    if (!pointer) throw new Error("WASM语句已结束");
    return this.capi.sqlite3_stmt_readonly(pointer) !== 0;
  }
  bindReal(statement: PreparedStatement, index: number, value: number): void {
    const pointer = statement.pointer;
    if (!pointer) throw new Error("WASM语句已结束");
    this.check(this.capi.sqlite3_bind_double(pointer, index, value));
  }
  bindText(statement: PreparedStatement, index: number, value: string): void {
    const pointer = statement.pointer;
    if (!pointer) throw new Error("WASM语句已结束");
    // 逐行绑定正文时复用编码缓冲，SQLITE_TRANSIENT 按实际字节数拷贝，保留内嵌 NUL。
    const bytes = (this.textBuffer ??= new Uint8Array(REPLICA_STREAM_CHUNK_BYTES));
    const { read, written } = textEncoder.encodeInto(value, bytes);
    if (read !== value.length) {
      statement.bind(index, value);
      return;
    }
    const raw = this.wasm.exports as RawColumns;
    this.input(bytes.subarray(0, written), data =>
      this.check(raw.sqlite3_bind_text(pointer, index, data, written, -1))
    );
  }
  bindBytes(statement: PreparedStatement, index: number, value: Uint8Array): void {
    const pointer = statement.pointer;
    if (!pointer) throw new Error("WASM语句已结束");
    this.input(value, bytes =>
      this.check(this.capi.sqlite3_bind_blob(pointer, index, bytes, value.byteLength, -1))
    );
  }
  parameterName(statement: PreparedStatement, index: number): string | null {
    const pointer = statement.pointer;
    if (!pointer) throw new Error("WASM语句已结束");
    return this.capi.sqlite3_bind_parameter_name(pointer, index);
  }
}

class WasmStatement {
  private rawMode = false;
  private pluckMode = false;
  constructor(
    readonly database: WasmDatabase,
    private readonly sql: string,
    private safe: boolean
  ) {}
  get source() {
    return this.sql;
  }
  get reader() {
    const statement = this.database.handle.prepare(this.sql);
    try {
      return statement.columnCount > 0;
    } finally {
      statement.finalize();
    }
  }
  get readonly() {
    const statement = this.database.handle.prepare(this.sql);
    try {
      return this.database.statementReadonly(statement);
    } finally {
      statement.finalize();
    }
  }
  get busy() {
    return false;
  }
  expand(): never {
    throw new Error("WASM规划不使用expand行格式");
  }
  bind(): never {
    throw new Error("WASM规划按执行绑定参数");
  }
  columns() {
    const statement = this.database.handle.prepare(this.sql);
    try {
      return statement
        .getColumnNames()
        .map(name => ({ name, column: null, table: null, database: null, type: null }));
    } finally {
      statement.finalize();
    }
  }
  safeIntegers(value = true) {
    this.safe = value;
    return this;
  }
  raw(value = true) {
    this.rawMode = value;
    this.pluckMode = false;
    return this;
  }
  pluck(value = true) {
    this.pluckMode = value;
    this.rawMode = false;
    return this;
  }
  private prepared(args: unknown[]): PreparedStatement {
    const statement = this.database.acquireStatement(this.sql);
    try {
      const values = args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
      const bind = (index: number, value: unknown) => {
        if (
          value !== null &&
          typeof value !== "string" &&
          typeof value !== "number" &&
          typeof value !== "bigint" &&
          !isReplicaBytes(value)
        )
          throw new Error("WASM SQL绑定类型无效");
        // NativeScalar用bigint表达INTEGER，number即使无小数也必须保留REAL类型。
        if (typeof value === "number") this.database.bindReal(statement, index, value);
        else if (isReplicaBytes(value)) this.database.bindBytes(statement, index, value);
        else if (
          typeof value === "string" &&
          value.length >= 8192 &&
          value.length <= REPLICA_STREAM_CHUNK_BYTES
        )
          this.database.bindText(statement, index, value);
        else statement.bind(index, value as SqlValue);
      };
      const named = values.length === 1 ? values[0] : undefined;
      if (named !== null && typeof named === "object" && !isReplicaBytes(named)) {
        for (let index = 1; index <= statement.parameterCount; index++) {
          const name = this.database.parameterName(statement, index);
          if (!name || !Object.hasOwn(named, name.slice(1)))
            throw new Error("WASM SQL命名参数缺失");
          bind(index, (named as Record<string, unknown>)[name.slice(1)]);
        }
      } else {
        for (let index = 0; index < values.length; index++) bind(index + 1, values[index]);
      }
      return statement;
    } catch (error) {
      statement.finalize();
      throw this.database.statementError(error);
    }
  }
  copyRowsTo(target: WasmStatement) {
    if (!(target instanceof WasmStatement) || !this.database.sharesMemory(target.database))
      throw new Error("WASM 镜像必须属于同一规划实例");
    const read = this.database.handle.prepare(this.sql);
    try {
      const write = target.database.handle.prepare(target.sql);
      try {
        while (read.step()) {
          this.database.copyColumns(read, write);
          if (write.step()) throw new Error("WASM 镜像写入异常");
          write.reset();
        }
      } finally {
        write.finalize();
      }
    } finally {
      read.finalize();
    }
  }
  *iterate(...args: unknown[]): Generator<unknown> {
    const statement = this.prepared(args);
    try {
      let names: string[] | undefined;
      while (statement.step()) {
        if (this.pluckMode) {
          yield this.database.column(statement, 0, this.safe);
          continue;
        }
        if (this.rawMode) {
          const values: NativeScalar[] = [];
          const count = statement.columnCount;
          for (let i = 0; i < count; i++)
            values.push(this.database.column(statement, i, this.safe));
          yield values;
          continue;
        }
        names ??= statement.getColumnNames();
        yield Object.fromEntries(
          names.map((name, index) => [name, this.database.column(statement, index, this.safe)])
        );
      }
    } catch (error) {
      statement.finalize();
      throw this.database.statementError(error);
    } finally {
      this.database.releaseStatement(this.sql, statement);
    }
  }
  all(...args: unknown[]): unknown[] {
    return [...this.iterate(...args)];
  }
  get(...args: unknown[]): unknown {
    const rows = this.iterate(...args);
    try {
      return rows.next().value;
    } finally {
      rows.return(undefined);
    }
  }
  run(...args: unknown[]) {
    const statement = this.prepared(args);
    try {
      while (statement.step()) {
        /* drain RETURNING rows before reporting commit facts */
      }
      return {
        changes: Number(this.database.changes()),
        lastInsertRowid: this.safe
          ? this.database.lastInsert()
          : Number(this.database.lastInsert()),
      };
    } catch (error) {
      statement.finalize();
      throw this.database.statementError(error);
    } finally {
      this.database.releaseStatement(this.sql, statement);
    }
  }
}
