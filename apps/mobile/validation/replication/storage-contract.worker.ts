import { ReplicaDiagnostics } from "@tau/database-replication/diagnostics";
import { cachedReplicaJoinRead } from "@tau/database-replication/rollup-join";
import { bytesHash } from "@tau/database-replication/transport";
import { nativeOverlay } from "../../src/services/replica-worker/native-vfs";
import { nativeFileCall, type StorageLease } from "../../src/services/replica-worker/native-files";
import { openPlanningStorage, storageFailure } from "../../src/services/replica-worker/storage";
import type { MobileCaptureScope } from "../../src/services/replica-capture";

interface Input {
  scope: MobileCaptureScope;
  lease: StorageLease;
  fault: string;
  resume: boolean;
}
const fail = (name: string) => async () => {
  throw new DOMException("isolated fault", name);
};
async function run({ scope, lease, fault, resume }: Input) {
  const names: Record<string, string> = {
    security: "SecurityError",
    quota: "QuotaExceededError",
    permission: "NotAllowedError",
    lock: "NoModificationAllowedError",
    cancel: "AbortError",
    io: "UnknownError",
  };
  if (fault === "cleanup") {
    FileSystemDirectoryHandle.prototype.getFileHandle = fail("QuotaExceededError");
    const remove = FileSystemDirectoryHandle.prototype.removeEntry;
    FileSystemDirectoryHandle.prototype.removeEntry = async function (name, options) {
      await remove.call(this, name, options);
      throw new DOMException("cleanup denied", "SecurityError");
    };
  }
  if (fault === "webview-124" || fault === "webview-124-transient") {
    // Android 15 上 OPFS 根目录为空，WebView 124 却一直报告用量超过站点总配额。
    Object.defineProperty(navigator, "userAgent", { value: "Android 15 Chrome/124.0.6367.219" });
    let first = true;
    Object.defineProperty(navigator.storage, "estimate", {
      value: async () => {
        const fileSystem = first || fault === "webview-124" ? 4294918143 : 0;
        first = false;
        return { quota: 3736869273, usage: fileSystem, usageDetails: { fileSystem } };
      },
    });
    FileSystemDirectoryHandle.prototype.getDirectoryHandle = fail("QuotaExceededError");
  }
  const failure = names[fault];
  if (failure) FileSystemDirectoryHandle.prototype.getFileHandle = fail(failure);
  if (fault === "missing" || fault === "native-full")
    Object.defineProperty(navigator, "storage", { value: undefined });
  if (fault === "handle")
    Object.defineProperty(FileSystemFileHandle.prototype, "createSyncAccessHandle", {
      value: fail("NotSupportedError"),
    });
  let opens = 0;
  const events: string[] = [];
  const diagnostics = new ReplicaDiagnostics(
    { source: "fixture", epoch: "epoch", actor: "worker" },
    event => {
      if (event.reason) events.push(event.reason);
    }
  );
  let storage;
  try {
    storage = await openPlanningStorage(
      scope,
      async <T>() => {
        opens++;
        if (fault === "native-full") throw new Error("REPLICA_STORAGE_FULL");
        return lease as T;
      },
      diagnostics
    );
  } catch (error) {
    return { error: storageFailure(error), opens, events };
  }
  const { runtime } = storage;
  let sequentialWrites: number | undefined;
  try {
    if (fault === "security" && !resume) {
      let reject = true;
      let writes = 0;
      const call = nativeFileCall(lease, diagnostics);
      const overlay = nativeOverlay((request, data) => {
        if (request.op === "write") {
          if (reject) {
            reject = false;
            throw new Error("REPLICA_STORAGE_FULL");
          }
          writes++;
        }
        return call(request, data);
      });
      try {
        const bytes = Uint8Array.from({ length: 4 * 1024 * 1024 + 13 }, (_, i) => i % 251);
        try {
          overlay.write(bytes, { at: 0 });
          throw new Error("capacity failure lost");
        } catch (error) {
          if (!(error instanceof Error && error.message === "REPLICA_STORAGE_FULL")) throw error;
        }
        // 驱逐时写失败不可把脏字节标成已保存。后续读使余下的脏块也经过原生端口。
        const tail = bytes.subarray(bytes.length - 9);
        overlay.write(tail, { at: bytes.length - tail.length });
        const prefix = new Uint8Array(65536);
        overlay.read(prefix, { at: 0 });
        if (bytesHash(prefix) !== bytesHash(bytes.subarray(0, prefix.length)))
          throw new Error("capacity retry lost prefix");
        overlay.write(bytes, { at: 0 });
        const actual = new Uint8Array(bytes.length);
        if (
          overlay.read(actual, { at: 0 }) !== bytes.length ||
          bytesHash(actual) !== bytesHash(bytes)
        )
          throw new Error("native overlay readback failed");
        sequentialWrites = writes;
      } finally {
        overlay.close();
      }
    }
    if (fault === "runtime") {
      FileSystemDirectoryHandle.prototype.getFileHandle = fail("SecurityError");
      const spools = await storage.spools();
      try {
        await spools.create();
        throw new Error("runtime fault lost");
      } catch (error) {
        if (storageFailure(error) !== "security") throw error;
      } finally {
        await spools.close();
      }
      return { error: "security", opens, events };
    }
    // 捕获仍在使用接收页分叉时，WAL 换代需要另一份接收覆盖文件。
    const prior = await storage.overlay("receive");
    try {
      const original = Uint8Array.of(3, 1);
      if (prior.write(original, { at: 0 }) !== original.length)
        throw new Error("short overlay write");
      const next = await storage.overlay("receive");
      try {
        if (next.write(Uint8Array.of(9), { at: 0 }) !== 1)
          throw new Error("short replacement write");
      } finally {
        next.close();
      }
      const read = new Uint8Array(original.length);
      if (prior.read(read, { at: 0 }) !== original.length || read[0] !== 3 || read[1] !== 1)
        throw new Error("replacement damaged active overlay");
    } finally {
      prior.close();
    }
    const db = runtime.open();
    try {
      db.db.exec("CREATE TABLE typed(id INTEGER PRIMARY KEY,wide INTEGER,b BLOB,t TEXT,n TEXT)");
      db.startDelta(["typed"]);
      db.db.exec(
        "INSERT INTO typed VALUES(1,9007199254740993,x'00ff','',NULL);BEGIN;DELETE FROM typed;ROLLBACK"
      );
      const files = await storage.spools();
      try {
        const spool = await files.create();
        db.writeDelta(bytes => spool.write(bytes));
        const source = spool.seal();
        let pos = 0,
          seen = 0,
          refused = false;
        try {
          spool.write(Uint8Array.of(1));
        } catch {
          refused = true;
        }
        if (!refused) throw new Error("append after seal");
        const read = (n: number) => {
          const bytes = source.read(pos, Math.min(n, 7));
          pos += bytes.length;
          return bytes;
        };
        db.visitChanges(read, row => {
          const [, wide, b, t, n] = row.newValues;
          if (
            wide !== 9007199254740993n ||
            !(b instanceof Uint8Array) ||
            b.length !== 2 ||
            b[0] !== 0 ||
            b[1] !== 255 ||
            t !== "" ||
            n !== null
          )
            throw new Error("incorrect SQLite scalar");
          seen++;
        });
        if (seen !== 1 || pos !== source.byteLength) throw new Error("incorrect stream length");
        const fork = db.fork();
        try {
          fork.db.exec(
            "CREATE TABLE typed(id INTEGER PRIMARY KEY,wide INTEGER,b BLOB,t TEXT,n TEXT)"
          );
          pos = 0;
          fork.db.transaction(() => fork.applyChanges(read))();
          if (fork.db.prepare("SELECT wide FROM typed").pluck().get() !== 9007199254740993n)
            throw new Error("fork mismatch");
        } finally {
          fork.close();
        }
        spool.close();
      } finally {
        await files.close();
      }
    } finally {
      db.close();
    }
    const pages = [Uint8Array.of(0, 128, 255), Uint8Array.of(1, 0, 2), Uint8Array.of(3, 0, 4)];
    const hashes = pages.map(bytesHash),
      keys = hashes.map(hash => "fixture/checkpoint-parts/" + hash + ".bin");
    const downloads: number[] = [];
    const cache = await storage.pages();
    const read = cachedReplicaJoinRead(async key => {
      const index = keys.indexOf(key);
      downloads.push(index);
      return pages[index];
    }, cache);
    for (let i = 0; i < (resume ? 3 : 2); i++) {
      const key = keys[i];
      if (!key) throw new Error("missing cache key");
      const value = await read(key);
      if (!value || bytesHash(value) !== hashes[i]) throw new Error("incorrect page");
    }
    if (!resume) {
      // 相同十六进制键可同时表示加入页摘要和内容不同的滚动槽，清理不能串用。
      const slot = hashes[0],
        value = pages[1];
      if (!slot || !value) throw new Error("missing slot input");
      const rolling = await storage.pages("rollup");
      await rolling.write(slot, value);
      const saved = await rolling.read(slot, 4 * 1024 * 1024);
      if (!saved || bytesHash(saved) !== bytesHash(value)) throw new Error("rollup slot lost");
      await rolling.clear();
      if (await rolling.read(slot, 4 * 1024 * 1024).catch(() => undefined))
        throw new Error("rollup slot survived clear");
      await read("fixture/checkpoint-parts/" + slot + ".bin");
    }
    if (resume) await cache.clear();
    return { opens, events, downloads, hash: hashes[0], sequentialWrites };
  } finally {
    await runtime.closePlanningFiles();
  }
}
self.onmessage = ({ data }: MessageEvent<Input>) => {
  void run(data).then(
    value => self.postMessage(value),
    error => self.postMessage({ failure: String(error) })
  );
};
