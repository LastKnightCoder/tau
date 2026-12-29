import { decodeUtf8, encodeUtf8 } from "@tau/database-replication/bytes";
import type { CapturedRow } from "@tau/database-replication/driver";
import type { ReplicaChangesetSpool } from "@tau/database-replication/changeset";
import { createHash } from "@tau/database-replication/crypto";
import { encodeStoredPayload, decodeStoredPayload } from "@tau/database-replication/stored-payload";
import { nativeValue, sqlValue } from "@tau/db-schema/replication";
import type { FieldValue, LogicalRow, ReplicaEvent } from "@tau/db-schema/replication";
import type { OpenReplicaOverlay } from "../replica-file-snapshot";

type File = Awaited<ReturnType<OpenReplicaOverlay>>;
const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const damaged = () => new Error("REPLICA_CHANGESET_DAMAGED: 回放临时文件不完整");

function read(file: File, at: number, length: number) {
  const bytes = new Uint8Array(length);
  if (file.read(bytes, { at }) !== length) throw damaged();
  return bytes;
}

// 逆放按批次串行，复用一个私有文件。读取只到当前批次尾，不能带入上批残留。
export function tailSpool(file: File): ReplicaChangesetSpool {
  let length = 0;
  const hash = createHash("sha256");
  return {
    write(bytes) {
      if (file.write(bytes, { at: length }) !== bytes.length) throw damaged();
      hash.update(bytes);
      length += bytes.length;
    },
    seal() {
      return {
        byteLength: length,
        sha256: hash.digest("hex"),
        read: (offset, capacity) =>
          read(file, offset, Math.min(capacity, 512 * 1024, length - offset)),
      };
    },
    close() {
      // 文件由整轮升级持有，下一批从头覆盖。
    },
  };
}

export class ReplayFields {
  private readonly offsets = new Map<string, { at: number; stored: number }>();
  private readonly stagedScalars = new WeakSet<object>();
  private length = 0;
  private failure?: Error;
  private readonly recent = new Map<string, string>();
  private retained = 0;
  constructor(
    private readonly file: File,
    private readonly compress = false
  ) {}

  private fail(error: unknown): never {
    // 编解码器可能将读取失败转成冲突，仍须阻断提交并保留磁盘写满的原因。
    const full =
      (error instanceof DOMException && error.name === "QuotaExceededError") ||
      (error instanceof Error && error.message.startsWith("REPLICA_STORAGE_FULL"));
    this.failure ??= full
      ? new Error("REPLICA_STORAGE_FULL: 临时存储空间不足，请释放空间后重试", { cause: error })
      : damaged();
    throw this.failure;
  }

  private reader(value: string, blob: boolean) {
    const bytes = blob ? nativeValue({ kind: "blob", value }) : encodeUtf8(value);
    if (!(bytes instanceof Uint8Array)) throw damaged();
    return this.store(bytes, blob);
  }

  stagePages(bytes: Uint8Array) {
    const load = this.store(bytes, "native");
    return () => {
      const block = load();
      if (!(block instanceof Uint8Array)) throw damaged();
      return block;
    };
  }

  stageRow({
    table,
    operation,
    indirect,
    primaryKey,
    oldValues,
    newValues,
  }: CapturedRow): CapturedRow {
    for (const values of [oldValues, newValues]) {
      for (const [index, value] of values.entries()) {
        if ((typeof value === "string" || value instanceof Uint8Array) && value.length >= 32768)
          Object.defineProperty(values, index, {
            enumerable: true,
            configurable: true,
            get:
              typeof value === "string" ? this.reader(value, false) : this.store(value, "native"),
          });
      }
    }
    return { table, operation, indirect, primaryKey, oldValues, newValues };
  }

  private store(bytes: Uint8Array, blob: boolean | "native") {
    const key = digest(bytes);
    let position = this.offsets.get(key);
    if (!position) {
      // 每次最多压缩一个有界字段。不可压缩的值直接存放原文。
      const packed =
        this.compress && bytes.length <= 1024 * 1024
          ? encodeStoredPayload(bytes, bytes.length, undefined, 1)
          : undefined;
      const stored = packed && packed.length < bytes.length ? packed : bytes;
      position = { at: this.length, stored: stored.length };
      try {
        if (this.file.write(stored, { at: this.length }) !== stored.length) throw damaged();
      } catch (error) {
        this.fail(error);
      }
      this.length += stored.length;
      this.offsets.set(key, position);
    }
    // 闭包只保留位置和摘要，不能保留原字段或解码缓冲区。
    return this.getter(position.at, position.stored, bytes.length, key, blob);
  }
  private getter(
    at: number,
    stored: number,
    length: number,
    key: string,
    blob: boolean | "native"
  ) {
    return () => {
      try {
        const name = (blob ? "b" : "t") + key;
        const cached = this.recent.get(name);
        if (blob !== "native" && cached !== undefined) return cached;
        const raw = read(this.file, at, stored);
        const bytes =
          stored === length ? raw : decodeStoredPayload(raw, () => undefined, length)?.bytes;
        if (bytes?.length !== length || digest(bytes) !== key) throw damaged();
        if (blob === "native") return bytes;
        const scalar = blob ? sqlValue(bytes) : undefined;
        const text = scalar?.kind === "blob" ? scalar.value : decodeUtf8(bytes);
        if (text.length <= 1024 * 1024) {
          while (this.retained + text.length > 2 * 1024 * 1024) {
            const first = this.recent.entries().next().value;
            if (!first) break;
            this.recent.delete(first[0]);
            this.retained -= first[1].length;
          }
          this.recent.set(name, text);
          this.retained += text.length;
        }
        return text;
      } catch (error) {
        this.fail(error);
      }
    };
  }
  private retain(field: FieldValue) {
    if (field.kind !== "values") return;
    for (const [index, scalar] of field.values.entries()) {
      if (
        (scalar.kind !== "text" && scalar.kind !== "blob") ||
        this.stagedScalars.has(scalar) ||
        scalar.value.length < 8192
      )
        continue;
      const value = Object.defineProperty({ kind: scalar.kind }, "value", {
        enumerable: true,
        configurable: true,
        get: this.reader(scalar.value, scalar.kind === "blob"),
      });
      this.stagedScalars.add(value);
      Object.defineProperty(field.values, index, { value });
    }
  }
  stage(input: ReplicaEvent | LogicalRow) {
    try {
      if ("mutations" in input) {
        for (const mutation of input.mutations)
          if (mutation.kind !== "delete")
            for (const field of Object.values(mutation.fields)) this.retain(field);
      } else for (const field of Object.values(input.fields)) this.retain(field.value);
    } catch (error) {
      this.fail(error);
    }
  }
  check() {
    if (this.failure) throw this.failure;
  }
}

interface CursorStorage {
  load(): Promise<string | undefined>;
  write(value: string): void;
  close(completed: boolean): Promise<void>;
}

// 没有 OPFS 同步句柄的 WebView 使用同源小记录，正文和原始批次不会进入游标缓存。
async function indexedCursor(name: string): Promise<CursorStorage> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("tau-replica-audit", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("progress");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  const store = (mode: IDBTransactionMode) =>
    db.transaction("progress", mode).objectStore("progress");
  return {
    load: () =>
      new Promise((resolve, reject) => {
        const request = store("readonly").get(name);
        request.onerror = () => reject(request.error);
        request.onsuccess = () =>
          resolve(typeof request.result === "string" ? request.result : undefined);
      }),
    write(value) {
      store("readwrite").put(value, name);
    },
    async close(completed) {
      try {
        if (completed) store("readwrite").delete(name);
      } finally {
        db.close();
      }
    },
  };
}

async function fileCursor(name: string, limit: number): Promise<CursorStorage> {
  const directory = await navigator.storage.getDirectory();
  const entry = await directory.getFileHandle(name, { create: true });
  const file = await (
    entry as FileSystemFileHandle & {
      createSyncAccessHandle(): Promise<{
        getSize(): number;
        read(bytes: Uint8Array, options: { at: number }): number;
        truncate(size: number): void;
        write(bytes: Uint8Array, options: { at: number }): number;
        flush(): void;
        close(): void;
      }>;
    }
  ).createSyncAccessHandle();
  return {
    async load() {
      const size = file.getSize();
      if (!size || size > limit) return;
      const bytes = new Uint8Array(size);
      if (file.read(bytes, { at: 0 }) === size) return decodeUtf8(bytes);
    },
    write(value) {
      const bytes = encodeUtf8(value);
      file.truncate(0);
      if (file.write(bytes, { at: 0 }) === bytes.length) file.flush();
    },
    async close(completed) {
      file.close();
      if (completed) await directory.removeEntry(entry.name);
    },
  };
}

// 缓存只记录已核验的游标，绑定同一冻结映像、代码和日期。损坏或存储不可用时重新核验。
export async function auditCheckpoint(
  identity: string,
  image: string,
  profile: string,
  kind: "facts" | "replay"
) {
  const replay = kind === "replay";
  const limit = replay ? 4 * 1024 * 1024 : 128 * 1024;
  const scope = JSON.stringify([
    replay ? "replay-v1" : "audit-v1",
    identity,
    image,
    profile,
    import.meta.url.split("/").pop(),
    Intl.DateTimeFormat().resolvedOptions().timeZone,
    new Date().toDateString(),
    new Date().getTimezoneOffset(),
  ]);
  const key = digest(scope);
  const name = (replay ? "tau-upgrade-replay-" : "tau-upgrade-audit-") + digest(identity);
  const storage = await fileCursor(name, limit)
    .catch(() => indexedCursor(name))
    .catch(() => undefined);
  if (!storage) return;
  let prefix: string | undefined;
  try {
    const raw = await storage.load();
    if (raw && raw.length <= limit) {
      const saved = JSON.parse(raw);
      if (typeof saved.value === "string" && saved.hash === digest(key + saved.value))
        prefix = saved.value;
    }
  } catch {
    /* 缓存损坏时从头核验。 */
  }
  return {
    prefix,
    invalidate() {
      try {
        storage.write("");
      } catch {
        /* 损坏的游标不参与提交。 */
      }
    },
    save(value: string) {
      try {
        const raw = JSON.stringify({ value, hash: digest(key + value) });
        if (raw.length <= limit) storage.write(raw);
      } catch {
        /* 正式提交不依赖进度缓存。 */
      }
    },
    close: (completed: boolean) => storage.close(completed).catch(() => undefined),
  };
}
