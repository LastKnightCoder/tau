import { createMobileReplicaRuntime } from "./sqlite";
import type { ReplicaDiagnostics } from "@tau/database-replication/diagnostics";
import type { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import type { MobileCaptureScope, ReplicaInvoke } from "../replica-capture";
import {
  createMobileChangesetSpools,
  openMobileJoinPages,
  type SyncFile,
} from "../replica-changeset-transfer";
import { replicaPlanningDirectory, type OpenReplicaOverlay } from "../replica-file-snapshot";
import { nativeFileCall, nativePages, nativeSpools, type StorageLease } from "./native-files";
import { installNativeVfs, nativeOverlay } from "./native-vfs";

export interface MobilePlanningStorage {
  readonly runtime: WasmReplicaRuntime;
  readonly overlay: OpenReplicaOverlay;
  spools(): ReturnType<typeof createMobileChangesetSpools>;
  pages(purpose?: "join" | "rollup"): ReturnType<typeof openMobileJoinPages>;
}
export type MobileCaptureStorage = Pick<MobilePlanningStorage, "runtime"> &
  Partial<Pick<MobilePlanningStorage, "spools" | "overlay">>;

function opfsOverlay(scope: MobileCaptureScope): OpenReplicaOverlay {
  // 接收租约过期后，捕获分叉仍可能持有旧文件，直到最后一个使用者关闭。
  const active = new Set<string>();
  return async purpose => {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(replicaPlanningDirectory(scope) + "-pages", {
      create: true,
    });
    let name: string = purpose;
    for (let slot = 1; active.has(name); slot++) name = `${purpose}-${slot}`;
    active.add(name);
    let file: (SyncFile & { truncate(size: number): void }) | undefined;
    try {
      const entry = await dir.getFileHandle(name, { create: true });
      file = await (
        entry as FileSystemFileHandle & {
          createSyncAccessHandle(): Promise<SyncFile & { truncate(size: number): void }>;
        }
      ).createSyncAccessHandle();
      file.truncate(0);
    } catch (error) {
      active.delete(name);
      try {
        file?.close();
      } catch {
        // 保留首次打开或清空文件时的错误。
      }
      throw error;
    }
    const handle = file;
    // 旧 WebView 可能直到规划结束才释放传给 OPFS 的缓冲。常见页大小保持同一视图。
    let block: Uint8Array | undefined;
    let view: Uint8Array | undefined;
    const transfer = (bytes: Uint8Array, at: number, write: boolean) => {
      block ??= new Uint8Array(512 * 1024);
      let offset = 0;
      while (offset < bytes.length) {
        const length = Math.min(block.length, bytes.length - offset);
        if (view?.length !== length) view = block.subarray(0, length);
        if (write) view.set(bytes.subarray(offset, offset + length));
        const options = { at: at + offset };
        const n = write ? handle.write(view, options) : handle.read(view, options);
        if (!write) bytes.set(view.subarray(0, n), offset);
        offset += n;
        if (n !== length) break;
      }
      return offset;
    };
    let closed = false;
    return {
      read: (bytes, { at }) => transfer(bytes, at, false),
      write: (bytes, { at }) => transfer(bytes, at, true),
      close() {
        if (closed) return;
        closed = true;
        // 下一个变化流仍使用同一配额，关闭独占句柄前归还临时空间。
        let failure: unknown;
        try {
          handle.truncate(0);
        } catch (error) {
          failure = error;
        }
        try {
          handle.close();
        } catch (error) {
          failure ??= error;
        }
        active.delete(name);
        if (failure) throw failure;
      },
    };
  };
}
type Stage =
  | "directory"
  | "subdirectory"
  | "file"
  | "handle"
  | "write"
  | "read"
  | "truncate"
  | "flush"
  | "close"
  | "remove"
  | "vfs";
const missing = () => {
  throw new DOMException("REPLICA_STORAGE_MISSING", "NotSupportedError");
};
// Android WebView 124 异常退出后，空 OPFS 的用量可能持续超过整个站点配额。
// 仅在新会话里核实这个矛盾。读数不完整、变化或目录非空都交给正常的文件探针。
async function inconsistentOpfsUsage(root: FileSystemDirectoryHandle) {
  if (!/\bAndroid\b.*\bChrome\/124\./.test(navigator.userAgent)) return false;
  const directory = root as FileSystemDirectoryHandle & {
    values?(): AsyncIterableIterator<FileSystemHandle>;
  };
  const { storage } = navigator;
  if (!directory.values || !storage.estimate) return false;
  async function sample() {
    const { quota, usage, usageDetails } = (await storage.estimate()) as StorageEstimate & {
      usageDetails?: { fileSystem?: number };
    };
    const files = usageDetails?.fileSystem;
    if (
      quota &&
      quota > 0 &&
      files &&
      files > quota &&
      usage !== undefined &&
      usage >= files &&
      usage - files < quota / 2
    )
      return { quota, files };
  }
  try {
    const before = await sample();
    if (!before || !(await directory.values().next()).done) return false;
    const after = await sample();
    return after?.quota === before.quota && after.files === before.files;
  } catch {
    return false;
  }
}

async function probe(stage: (value: Stage) => void) {
  stage("directory");
  const storage = navigator.storage;
  if (typeof storage?.getDirectory !== "function") return missing();
  const root = await storage.getDirectory();
  if (await inconsistentOpfsUsage(root))
    throw new DOMException("REPLICA_OPFS_USAGE_INCONSISTENT", "NotSupportedError");
  stage("subdirectory");
  if (typeof root.getDirectoryHandle !== "function" || typeof root.removeEntry !== "function")
    return missing();
  const name = "tau-replica-probe-" + crypto.randomUUID();
  const directory = await root.getDirectoryHandle(name, { create: true });
  const remove = () => root.removeEntry(name, { recursive: true });
  try {
    stage("file");
    if (typeof directory.getFileHandle !== "function") return missing();
    const entry = (await directory.getFileHandle("probe", {
      create: true,
    })) as FileSystemFileHandle & {
      createSyncAccessHandle?(): Promise<SyncFile & { truncate(size: number): void }>;
    };
    stage("handle");
    if (typeof entry.createSyncAccessHandle !== "function") return missing();
    const file = await entry.createSyncAccessHandle();
    try {
      if (
        !["read", "write", "flush", "close", "getSize", "truncate"].every(
          key => typeof Reflect.get(file, key) === "function"
        )
      )
        return missing();
      stage("write");
      if (file.write(Uint8Array.of(1, 3, 5, 7), { at: 0 }) !== 4)
        throw new Error("REPLICA_STORAGE_IO");
      stage("read");
      const bytes = new Uint8Array(2);
      if (file.read(bytes, { at: 1 }) !== 2 || bytes[0] !== 3 || bytes[1] !== 5)
        throw new Error("REPLICA_STORAGE_DAMAGED");
      stage("truncate");
      file.truncate(1);
      stage("flush");
      file.flush();
      if (file.getSize() !== 1) throw new Error("REPLICA_STORAGE_DAMAGED");
      stage("close");
    } catch (error) {
      try {
        file.close?.();
      } catch {
        // 保留读写或完整性错误。
      }
      throw error;
    }
    file.close();
    stage("remove");
  } catch (error) {
    // 清理的 SecurityError 不能将写满、损坏或取消改判为能力问题。
    await remove().catch(() => undefined);
    throw error;
  }
  await remove();
}
export function storageFailure(error: unknown) {
  if (error instanceof DOMException) {
    switch (error.name) {
      case "SecurityError":
        return "security";
      case "NotSupportedError":
        return error.message === "REPLICA_STORAGE_MISSING" ? "missing" : "unsupported";
      case "NotAllowedError":
        return "denied";
      case "QuotaExceededError":
        return "quota";
      case "AbortError":
        return "cancelled";
      case "NoModificationAllowedError":
        return "locked";
    }
  }
  const code = error instanceof Error ? error.message.split(":")[0] : "";
  switch (code) {
    case "REPLICA_STORAGE_TIMEOUT":
      return "timeout";
    case "REPLICA_STORAGE_UNAVAILABLE":
      return "unavailable";
    case "REPLICA_STORAGE_INVALID":
      return "invalid";
    case "SQLITE_FULL":
    case "REPLICA_STORAGE_FULL":
      return "full";
    case "SQLITE_CORRUPT":
    case "SQLITE_NOTADB":
      return "database-damaged";
    case "REPLICA_STORAGE_DAMAGED":
    case "REPLICA_SNAPSHOT_INVALID":
      return "damaged";
    case "DATABASE_REPLACED":
      return "generation";
    case "REPLICA_STORAGE_BUSY":
      return "locked";
    case "REPLICA_CLOSED":
    case "REPLICA_STORAGE_CLOSED":
      return "cancelled";
  }
  return "io";
}
function verify(runtime: WasmReplicaRuntime) {
  const driver = runtime.open();
  try {
    driver.db.exec("CREATE TABLE probe(id INTEGER PRIMARY KEY);INSERT INTO probe VALUES(1)");
    if (driver.db.prepare("SELECT id FROM probe").pluck().get() !== 1n)
      throw new Error("REPLICA_STORAGE_DAMAGED");
  } finally {
    driver.close();
  }
}
export async function openPlanningStorage(
  scope: MobileCaptureScope,
  transport: ReplicaInvoke,
  diagnostics: ReplicaDiagnostics,
  archiveOnly = false
): Promise<MobilePlanningStorage> {
  if (typeof document !== "undefined") throw new Error("REPLICA_WORKER_REQUIRED");
  let stage: Stage = "directory";
  const started = performance.now();
  let runtime: WasmReplicaRuntime | undefined;
  try {
    await probe(value => {
      stage = value;
    });
    stage = "vfs";
    runtime = await createMobileReplicaRuntime({
      planningDirectory: replicaPlanningDirectory(scope, archiveOnly),
      diagnostics,
    });
    verify(runtime);
    diagnostics.emit("plan", "open", {
      reason: "storage-opfs",
      durationMs: performance.now() - started,
    });
    return {
      runtime,
      overlay: opfsOverlay(scope),
      spools: () => createMobileChangesetSpools(scope, archiveOnly),
      pages: purpose => openMobileJoinPages(scope, purpose),
    };
  } catch (error) {
    const reason = storageFailure(error);
    diagnostics.emit(
      "plan",
      "open",
      {
        reason: "storage-" + reason,
        storageStage: stage,
        outcome: "error",
        durationMs: performance.now() - started,
      },
      error
    );
    if (runtime) await runtime.closePlanningFiles();
    if (reason === "quota")
      throw new DOMException(
        "REPLICA_STORAGE_FULL: 临时存储空间不足，请释放空间后重试",
        "QuotaExceededError"
      );
    if (!["missing", "unsupported", "security"].includes(reason)) throw error;
  }
  runtime = undefined;
  try {
    const lease = await transport<StorageLease>("replica_storage", { payload: {} });
    const call = nativeFileCall(lease, diagnostics);
    runtime = await createMobileReplicaRuntime({
      install: sqlite => installNativeVfs(sqlite, call),
      diagnostics,
    });
    verify(runtime);
    diagnostics.emit("plan", "open", {
      reason: "storage-native",
      durationMs: performance.now() - started,
    });
    return {
      runtime,
      overlay: async () => nativeOverlay(call),
      spools: () => nativeSpools(call),
      pages: purpose => nativePages(call, purpose === "rollup"),
    };
  } catch (error) {
    diagnostics.emit(
      "plan",
      "open",
      {
        reason: "storage-" + storageFailure(error),
        storageStage: "native",
        outcome: "error",
        durationMs: performance.now() - started,
      },
      error
    );
    if (runtime) await runtime.closePlanningFiles();
    if (storageFailure(error) === "full")
      throw new Error("REPLICA_STORAGE_FULL: 临时存储空间不足，请释放空间后重试", { cause: error });
    throw new Error("REPLICA_STORAGE_UNAVAILABLE: 原生临时存储不可用，原资料和待同步修改已保留", {
      cause: error,
    });
  }
}
