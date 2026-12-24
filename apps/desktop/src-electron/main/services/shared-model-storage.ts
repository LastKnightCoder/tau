import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { ensureModelVolume, importLibraryModels } from "./model-import";
import type { StoredModel } from "./model-storage-catalog";
import type {
  ModelStorageApplied,
  ModelStorageChange,
  ModelStorageInspection,
  ModelStorageKind,
  ModelStorageSnapshot,
} from "@/commands/contracts/model-storage";
import type { ModelStorage, ModelStoragePersistence, StorageHooks } from "./model-storage";
import type { LibraryRegistry } from "./library-storage/registry";
import { canonicalDirectory } from "./model-storage-migration";
import { ModelStorageError } from "./model-storage-error";
import { RuntimeAssets } from "./runtime-assets";
import { measureMainPerfStage } from "../modules/perf-record";

interface Dependencies {
  registry: LibraryRegistry;
  catalog(kind: ModelStorageKind): StoredModel[];
  create(persistence: ModelStoragePersistence): ModelStorage;
}

export class SharedModelStorage {
  private readonly storage: ModelStorage;
  private importing?: Promise<void>;
  private imported?: () => void;
  private readonly issues = new Map<
    ModelStorageKind,
    { source: string; message: string; conflict: boolean }
  >();
  private readonly users = new Map<string, number>();
  private readonly changing = new Set<string>();
  private readonly activeDirectories = new AsyncLocalStorage<
    Partial<Record<ModelStorageKind, string>>
  >();
  private readonly writeOwner = new AsyncLocalStorage<ReadonlySet<string>>();

  private readonly runtimes: RuntimeAssets;

  constructor(private readonly deps: Dependencies) {
    const { registry } = deps;
    this.runtimes = new RuntimeAssets(registry);
    this.storage = deps.create({
      directory: kind => registry.sharedModels()[kind],
      validateTarget: async (kind, target) => {
        await registry.validateModelTarget(kind, target);
      },
      commit: (kind, target) => registry.changeModelDirectory(kind, this.directory(kind), target),
      canCleanupSource: (kind, directory) =>
        this.directory(kind === "embedding" ? "transcription" : "embedding") !== directory,
      prepareAssets: (kind, source, target, mode, report) =>
        kind === "transcription"
          ? this.runtimes.prepare(undefined, source, target, mode, report)
          : Promise.resolve(undefined),
    });
  }

  setHooks(hooks: StorageHooks) {
    this.storage.setHooks(hooks);
    this.imported = hooks.imported;
  }

  async initialize(name: string) {
    const state = await this.deps.registry.initializeModels(name);
    if (this.importing || this.users.size || this.changing.size) return;
    if (state.pending.transcription.length || state.pending.embedding.length)
      void this.importPending().catch(error => console.warn("公共模型归并中断，原件保留", error));
  }

  assertIdle(): void {
    if (this.importing || this.users.size || this.changing.size)
      throw new ModelStorageError("busy", "模型仍在下载、使用或更改，请结束任务后再迁移数据库");
  }

  importPending(keep?: { kind: ModelStorageKind; source: string }): Promise<void> {
    this.assertIdle();
    this.importing = this.merge(keep).finally(() => {
      this.importing = undefined;
      this.imported?.();
    });
    return this.importing;
  }

  private async merge(keep?: { kind: ModelStorageKind; source: string }) {
    const { registry } = this.deps;
    const state = registry.sharedModels();
    for (const kind of ["transcription", "embedding"] as const) {
      this.issues.delete(kind);
      for (const id of state.pending[kind]) {
        const location = registry.snapshot().libraries.find(item => item.id === id);
        if (!location || location.detached) continue;
        const source = registry.modelDirectoryForLocation(location, kind);
        try {
          await importLibraryModels(
            registry,
            this.runtimes,
            location,
            kind,
            this.deps.catalog(kind),
            keep?.kind === kind && keep.source === source
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const conflict = error instanceof ModelStorageError && error.code === "conflict";
          if (!this.issues.has(kind) || conflict)
            this.issues.set(kind, { source, message, conflict });
          console.warn("[ModelStorage] 原模型保留", message);
        }
      }
    }
  }

  directory(kind: ModelStorageKind): string {
    return this.activeDirectories.getStore()?.[kind] ?? this.storage.directory(kind);
  }
  runtimeDirectory(): string {
    return this.runtimes.directory(this.directory("transcription"));
  }
  runtimeFile(id: string, executable: string): string {
    return this.runtimes.executable(undefined, this.directory("transcription"), id, executable);
  }
  async assertModelRemovable(kind: ModelStorageKind): Promise<void> {
    if (this.issues.has(kind)) throw new ModelStorageError("busy", "请先处理尚未归并的模型");
  }
  installRuntime(id: string, directory: string): Promise<string> {
    return this.use("transcription", target =>
      this.runtimes.installPrepared(undefined, target, id, directory)
    );
  }
  async removeRuntime(id: string): Promise<boolean> {
    return this.exclusive("transcription", async () => {
      await this.assertModelRemovable("transcription");
      return this.runtimes.remove(undefined, this.directory("transcription"), id);
    });
  }

  isChanging(kind: ModelStorageKind): boolean {
    return (
      !!this.importing ||
      this.storage.isChanging(kind) ||
      (this.changing.size > 0 && this.changing.has(path.resolve(this.directory(kind))))
    );
  }

  private async leaseRoots(kind: ModelStorageKind, directory = this.directory(kind)) {
    return [await canonicalDirectory(directory).catch(() => path.resolve(directory))];
  }

  async use<T>(
    kind: ModelStorageKind,
    run: (directory: string) => Promise<T>,
    override?: string
  ): Promise<T> {
    await this.importing;
    const directory = override ?? (await ensureModelVolume(this.deps.registry, kind));
    const roots = await this.leaseRoots(kind, directory);
    if (!override && this.directory(kind) !== directory)
      throw new ModelStorageError("source-changed", "模型目录已更改，请重试");
    if (
      this.importing ||
      roots.some(root => this.changing.has(root) && !this.writeOwner.getStore()?.has(root))
    )
      throw new ModelStorageError("busy", "模型目录正在更改");
    for (const root of roots) this.users.set(root, (this.users.get(root) ?? 0) + 1);
    try {
      return await this.activeDirectories.run(
        { ...this.activeDirectories.getStore(), [kind]: directory },
        () => run(directory)
      );
    } finally {
      for (const root of roots) {
        const count = (this.users.get(root) ?? 1) - 1;
        if (count) this.users.set(root, count);
        else this.users.delete(root);
      }
    }
  }

  async exclusive<T>(kind: ModelStorageKind, operation: () => Promise<T>): Promise<T> {
    await this.importing;
    const directory = this.directory(kind);
    const roots = await this.leaseRoots(kind, directory);
    if (this.directory(kind) !== directory)
      throw new ModelStorageError("source-changed", "模型目录已更改，请重试");
    if (this.importing || roots.some(root => this.users.has(root) || this.changing.has(root)))
      throw new ModelStorageError("busy", "模型目录仍在使用，不能删除或替换");
    for (const root of roots) this.changing.add(root);
    try {
      return await this.writeOwner.run(new Set(roots), operation);
    } finally {
      for (const root of roots) this.changing.delete(root);
    }
  }

  async snapshot(kind: ModelStorageKind): Promise<ModelStorageSnapshot> {
    await this.importing;
    const value = await measureMainPerfStage("model-storage:scan", () =>
      this.storage.snapshot(kind)
    );
    const canonical = await canonicalDirectory(value.directory).catch(() =>
      path.resolve(value.directory)
    );
    const runtimeBytes =
      kind === "transcription"
        ? await measureMainPerfStage("model-storage:runtime-size", () =>
            this.runtimes.bytes(undefined, value.directory)
          ).catch(() => 0)
        : 0;
    const available = await measureMainPerfStage("model-storage:volume", () =>
      ensureModelVolume(this.deps.registry, kind)
    ).then(
      () => true,
      () => false
    );
    return {
      ...value,
      available,
      importIssue: this.issues.get(kind),
      totalBytes: value.totalBytes === null ? null : value.totalBytes + runtimeBytes,
      busy: value.busy || this.users.has(canonical) || this.changing.has(canonical),
    };
  }
  async inspect(kind: ModelStorageKind, target: string): Promise<ModelStorageInspection> {
    await this.importing;
    const value = await this.storage.inspect(kind, target);
    if (kind !== "transcription") return value;
    const extra = await this.runtimes.inspect(undefined, value.directory, value.target);
    return {
      ...value,
      totalBytes: value.totalBytes + extra.totalBytes,
      copyBytes: value.copyBytes + extra.copyBytes,
      conflicts: [...value.conflicts, ...extra.conflicts],
    };
  }
  retainedRoot(kind: ModelStorageKind): string {
    return this.storage.retainedRoot(kind);
  }
  dismissRetained(kind: ModelStorageKind): Promise<void> {
    return this.storage.dismissRetained(kind);
  }

  async change(input: ModelStorageChange): Promise<ModelStorageApplied> {
    await this.importing;
    const storage = this.storage;
    const roots = [
      ...new Set([
        ...(await this.leaseRoots(input.kind, input.directory)),
        await canonicalDirectory(input.target),
      ]),
    ];
    if (this.importing || roots.some(root => this.changing.has(root) || this.users.has(root)))
      throw new ModelStorageError("busy", "该模型目录正在使用或更改，请稍后重试");
    for (const root of roots) this.changing.add(root);
    try {
      return await storage.change(input);
    } finally {
      for (const root of roots) this.changing.delete(root);
    }
  }
}
