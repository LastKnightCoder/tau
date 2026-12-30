import { vi } from "vitest";
import type Database from "better-sqlite3";
import type { ReplicaResourceFiles } from "../../database-replication/resource-files";

// 本模块必须先于 manager-node-document.helpers 与被测模块导入：
// vi.mock 在此注册后，helpers 及其依赖链中的 electron/database 才会命中 mock。
export const host = {
  dir: "",
  serverUrl: "http://test",
  databases: new Map<string, Database.Database>(),
  notifyExternalWrite: vi.fn<(event: string, databaseName: string) => void>(),
  replicaTables: new Set<string>(),
  resources: new Map<string, ReplicaResourceFiles>(),
  windowToDatabase: new Map([[1, "library"]]),
};
export const cleanup: (() => Promise<void> | void)[] = [];

export async function resetAfterEach() {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const run of cleanup.splice(0).reverse()) await run();
  host.databases.clear();
  host.notifyExternalWrite.mockReset();
  host.replicaTables.clear();
  host.resources.clear();
  host.serverUrl = "http://test";
}

vi.mock("electron", () => ({
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => ({ id: 1 }) },
  ipcMain: { handle: vi.fn() },
  app: { getPath: () => "/tmp" },
}));
vi.mock("../../video-note-index-queue", () => ({
  default: { enqueueTask: vi.fn(), cleanupVideoNoteArtifacts: vi.fn() },
}));
vi.mock("../../database", () => ({
  default: {
    ...host,
    getDatabase: (name: string) => host.databases.get(name),
    replicaResourceContext: (name: string) => {
      if (!host.databases.has(name)) throw new Error("资源资料库未连接");
      return { directory: host.dir, home: host.dir, locationId: name };
    },
    replicaIncludes: (_name: string, table: string) => host.replicaTables.has(table),
    importReplicaResource: (name: string, path: string, check: () => void, expectedId?: string) => {
      const files = host.resources.get(name);
      if (!files) throw new Error("资源服务未连接");
      return files.importFile(path, check, expectedId);
    },
    resolveReplicaResource: (name: string, reference: string, check: () => void) => {
      const files = host.resources.get(name);
      if (!files) throw new Error("资源服务未连接");
      return files.resolve(reference, check);
    },
  },
}));
vi.mock("../../../utils/PathUtil", () => ({ default: { getAppDir: () => host.dir } }));
vi.mock("../dev-server", () => ({ getDevelopmentServerUrl: () => host.serverUrl }));
