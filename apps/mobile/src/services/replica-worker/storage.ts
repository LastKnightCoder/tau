import wasmUrl from "@sqlite.org/sqlite-wasm/sqlite3.wasm?url";
import type { ReplicaDiagnostics } from "@tau/database-replication/diagnostics";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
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
      file?.close();
      active.delete(name);
      throw error;
    }
    const handle = file;
    let closed = false;
    return {
      read: (bytes, options) => handle.read(bytes, options),
      write: (bytes, options) => handle.write(bytes, options),
      close() {
        if (closed) return;
        handle.close();
        closed = true;
        active.delete(name);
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
async function probe(stage: (value: Stage) => void) {
  stage("directory");
  const storage = navigator.storage;
  if (typeof storage?.getDirectory !== "function") return missing();
  const root = await storage.getDirectory();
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
    runtime = await WasmReplicaRuntime.create({
      wasmUrl,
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
    runtime = await WasmReplicaRuntime.create({
      wasmUrl,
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
