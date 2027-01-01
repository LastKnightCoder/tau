import wasmUrl from "@sqlite.org/sqlite-wasm/sqlite3.wasm?url";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";

// 升级、捕获与两种 VFS 共用同一份 SQLite 资源。
export function createMobileReplicaRuntime(
  options?: Omit<NonNullable<Parameters<typeof WasmReplicaRuntime.create>[0]>, "wasmUrl">
) {
  return WasmReplicaRuntime.create({ ...options, wasmUrl });
}
