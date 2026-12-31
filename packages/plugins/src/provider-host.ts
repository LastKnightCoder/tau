import { syncDeletionError } from "@tau/shared/sync-deletion";
import type { PluginContext, Disposable } from "./index";
import { providerTasks, supportsBackground } from "./provider-task";
import { uploadRequests } from "./upload";
import { copyJson } from "./host";
import type { SyncProvider, SyncProviderDefinition, SyncWatchHandle, SyncWatchState } from "./sync";
import type { UploadFile, UploadProviderDefinition, JsonValue } from "./index";
export { providerTasks, supportsBackground, type ProviderTask } from "./provider-task";
export type SyncRendererRequest =
  | { kind: "open"; session: string; pluginId: string; config: import("./json").JsonValue }
  | { kind: "call"; session: string; method: keyof SyncProvider; args: unknown[] }
  | { kind: "watch" | "unwatch"; session: string; subscription: string }
  | { kind: "close"; session: string };

export type SyncRendererEvent = { session: string; subscription: string } & (
  | { type: "change" }
  | { type: "state"; state: SyncWatchState }
);
interface Subscription {
  controller: AbortController;
  ready: Promise<void>;
  handle?: SyncWatchHandle;
  timer?: ReturnType<typeof setTimeout>;
  failures: number;
  closing?: Promise<void>;
}

interface Registration {
  context: PluginContext;
  definition: SyncProviderDefinition;
}
interface Session {
  current?: () => boolean;
  registration: Registration;
  provider: SyncProvider;
  pending: Set<Promise<unknown>>;
  subscriptions: Map<string, Subscription>;
  closing?: Promise<void>;
}

/** 同步实现只在当前渲染进程创建和执行，主进程只能发送任务数据。 */
export class RendererSyncRegistry {
  private readonly registrations = new Map<string, Registration>();
  private readonly sessions = new Map<string, Session>();
  private readonly listeners = new Set<(event: SyncRendererEvent) => void>();
  onEvent(listener: (event: SyncRendererEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private emit(event: SyncRendererEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        /* 消费者不能中断插件连接的清理。 */
      }
    }
  }
  private async stopSubscription(session: Session, id: string): Promise<void> {
    const item = session.subscriptions.get(id);
    if (!item) return;
    if (item.closing) return item.closing;
    item.controller.abort();
    clearTimeout(item.timer);
    const operation = (async () => {
      await item.ready;
      await item.handle?.close();
      if (session.subscriptions.get(id) === item) session.subscriptions.delete(id);
    })();
    item.closing = operation;
    session.pending.add(operation);
    try {
      await operation;
    } finally {
      session.pending.delete(operation);
    }
  }
  private subscribe(sessionId: string, session: Session, id: string): void {
    if (!/^[a-zA-Z0-9-]{1,80}$/.test(id) || session.subscriptions.has(id))
      throw new Error("同步订阅身份无效");
    if (!session.provider.watch) throw new Error("REPLICA_WATCH_UNSUPPORTED");
    if (session.subscriptions.size >= 16) throw new Error("同步订阅过多");
    const item: Subscription = {
      controller: new AbortController(),
      ready: Promise.resolve(),
      failures: 0,
    };
    session.subscriptions.set(id, item);
    const active = () =>
      !item.controller.signal.aborted &&
      !session.closing &&
      !session.registration.context.signal.aborted &&
      this.sessions.get(sessionId) === session &&
      session.subscriptions.get(id) === item;
    const signal = AbortSignal.any([item.controller.signal, session.registration.context.signal]);
    const attempt = () => {
      item.ready = Promise.resolve().then(async () => {
        if (!active()) return;
        const attemptController = new AbortController();
        try {
          const watchSignal = AbortSignal.any([signal, attemptController.signal]);
          const isCurrent = () => active() && !watchSignal.aborted && (session.current?.() ?? true);
          const handle = await session.provider.watch!({
            signal: watchSignal,
            isCurrent,
            websocket: {
              connect(url, protocols, options) {
                if (!isCurrent()) throw new DOMException("同步订阅已结束", "AbortError");
                const signal = AbortSignal.any(
                  options?.signal ? [watchSignal, options.signal] : [watchSignal]
                );
                signal.throwIfAborted();
                if (session.current && supportsBackground(session.registration.definition))
                  providerTasks.set(signal, { kind: "replica" });
                return session.registration.context.websocket.connect(url, protocols, {
                  ...options,
                  signal,
                });
              },
            },
            onChange: () => {
              if (active()) this.emit({ session: sessionId, subscription: id, type: "change" });
            },
            onState: state => {
              if (active() && ["connected", "reconnecting", "disconnected"].includes(state)) {
                if (state === "connected") item.failures = 0;
                this.emit({ session: sessionId, subscription: id, type: "state", state });
              }
            },
          });
          if (!handle || typeof handle.close !== "function") throw new Error("同步订阅句柄无效");
          item.handle = handle;
        } catch {
          attemptController.abort();
          if (active()) {
            this.emit({
              session: sessionId,
              subscription: id,
              type: "state",
              state: "reconnecting",
            });
            item.timer = setTimeout(
              attempt,
              Math.min(1000 * 2 ** Math.min(item.failures++, 5), 30_000)
            );
          }
        }
      });
    };
    attempt();
  }
  list() {
    return [...this.registrations.values()];
  }
  register(context: PluginContext, definition: SyncProviderDefinition): Disposable {
    if (this.registrations.has(context.pluginId)) throw new Error("插件已注册同步提供方");
    const registration = { context, definition };
    this.registrations.set(context.pluginId, registration);
    return {
      dispose: async () => {
        if (this.registrations.get(context.pluginId) === registration)
          this.registrations.delete(context.pluginId);
        await Promise.allSettled(
          [...this.sessions]
            .filter(([, session]) => session.registration === registration)
            .map(([session]) => this.execute({ kind: "close", session }))
        );
      },
    };
  }
  async execute(
    request: SyncRendererRequest,
    scope?: { fetch: typeof globalThis.fetch; current(): boolean }
  ): Promise<unknown> {
    if (request.kind === "open") {
      if (this.sessions.has(request.session)) throw new Error("同步任务重复");
      const registration = this.registrations.get(request.pluginId);
      if (!registration || registration.context.signal.aborted)
        throw new Error("同步插件未在当前窗口启用");
      const provider = registration.definition.create(copyJson(request.config), scope?.fetch);
      for (const method of [
        "uploadFile",
        "downloadFile",
        "fileExists",
        "listFiles",
        "createFileIfAbsent",
      ] as const)
        if (typeof provider?.[method] !== "function") throw new Error("同步提供方实现不完整");
      const capabilities = {
        ...(typeof provider.archive === "function" && { archive: true }),
        ...(typeof provider.bindArchiveDevice === "function" && { archiveDevice: true }),
        ...(typeof provider.proveObject === "function" && { proveObject: true }),
        ...(typeof provider.proveObjects === "function" && { proveObjects: true }),
        deleteObjects: typeof provider.deleteObjects === "function",
        listChanges: typeof provider.listChanges === "function",
        watch: typeof provider.watch === "function",
      };
      this.sessions.set(request.session, {
        current: scope?.current,
        registration,
        provider,
        pending: new Set(),
        subscriptions: new Map(),
      });
      return capabilities;
    }
    const session = this.sessions.get(request.session);
    if (request.kind === "close") {
      if (!session) return;
      session.closing ??= (async () => {
        await Promise.all(
          [...session.subscriptions.keys()].map(id => this.stopSubscription(session, id))
        );
        await Promise.allSettled([...session.pending]);
        this.sessions.delete(request.session);
      })();
      return session.closing;
    }
    if (!session || session.closing || session.registration.context.signal.aborted)
      throw new Error("同步任务已结束");
    if (request.kind === "watch") {
      this.subscribe(request.session, session, request.subscription);
      return;
    }
    if (request.kind === "unwatch") return this.stopSubscription(session, request.subscription);
    if (request.kind !== "call") throw new Error("同步操作无效");
    const operation = (async () => {
      const { provider } = session,
        [name, data] = request.args;
      if (request.method === "bindArchiveDevice") {
        try {
          if (
            !provider.bindArchiveDevice ||
            request.args.length !== 1 ||
            typeof name !== "string" ||
            !/^[a-f0-9]{64}$/.test(name)
          )
            throw new Error();
          await provider.bindArchiveDevice(name);
          return true;
        } catch {
          throw new Error("REPLICA_DEVICE_CREDENTIAL_UNAVAILABLE");
        }
      }
      if (request.method === "archive") {
        if (
          !provider.archive ||
          request.args.length !== 1 ||
          !name ||
          typeof name !== "object" ||
          Array.isArray(name)
        )
          throw new Error("REPLICA_ARCHIVE_INVALID");
        return copyJson(await provider.archive(copyJson(name)));
      }
      if (request.method === "listChanges") {
        if (name !== undefined && (typeof name !== "string" || !name || name.length > 4096))
          throw new Error("同步变更游标无效");
        if (!provider.listChanges) throw new Error("REPLICA_CHANGES_UNSUPPORTED");
        const batch = await provider.listChanges(name as string | undefined);
        if (
          !batch ||
          typeof batch.cursor !== "string" ||
          !batch.cursor ||
          batch.cursor.length > 4096 ||
          !Array.isArray(batch.changes) ||
          batch.changes.length > 256 ||
          (batch.hasMore !== undefined && typeof batch.hasMore !== "boolean") ||
          (batch.resetRequired !== undefined && typeof batch.resetRequired !== "boolean") ||
          batch.changes.some(
            item =>
              !item ||
              typeof item.path !== "string" ||
              !item.path ||
              item.path.length > 4096 ||
              !["put", "delete"].includes(item.type)
          )
        )
          throw new Error("同步变更回执无效");
        return {
          changes: batch.changes.map(item => ({ path: item.path, type: item.type })),
          cursor: batch.cursor,
          hasMore: batch.hasMore === true,
          resetRequired: batch.resetRequired === true,
        };
      }
      if (request.method === "deleteObjects") {
        if (
          !Array.isArray(name) ||
          name.length > 256 ||
          name.some(
            value =>
              typeof value !== "string" || !value || value.length > 4096 || value.includes("\0")
          ) ||
          new Set(name).size !== name.length
        )
          throw new Error("同步删除对象清单无效");
        if (!provider.deleteObjects) throw new Error("REPLICA_DELETE_UNSUPPORTED");
        try {
          return await provider.deleteObjects([...name]);
        } catch (error) {
          throw syncDeletionError(error);
        }
      }
      if (request.method === "proveObjects") {
        if (!provider.proveObjects || !Array.isArray(name) || !name.length || name.length > 16)
          throw new Error("同步对象挑战批次无效");
        const paths = new Set<string>(),
          nonces = new Set<string>();
        const batch = name.map((item: unknown) => {
          if (
            !item ||
            typeof item !== "object" ||
            !("name" in item) ||
            !("nonce" in item) ||
            typeof item.name !== "string" ||
            !item.name ||
            item.name.length > 4096 ||
            item.name.includes("\0") ||
            typeof item.nonce !== "string" ||
            !/^[a-f0-9]{64}$/.test(item.nonce) ||
            paths.has(item.name) ||
            nonces.has(item.nonce)
          )
            throw new Error("同步对象挑战无效");
          paths.add(item.name);
          nonces.add(item.nonce);
          return { name: item.name, nonce: item.nonce };
        });
        const proofs = await provider.proveObjects(batch);
        if (
          !Array.isArray(proofs) ||
          proofs.length !== name.length ||
          proofs.some(
            proof => proof !== null && (typeof proof !== "string" || !/^[a-f0-9]{64}$/.test(proof))
          )
        )
          return null;
        return [...proofs];
      }
      if (request.method === "listFiles" && (name === undefined || typeof name === "string"))
        return provider.listFiles(name);
      if (typeof name !== "string") throw new Error("同步文件名无效");
      if (request.method === "proveObject") {
        if (!provider.proveObject || typeof data !== "string" || !/^[a-f0-9]{64}$/.test(data))
          throw new Error("同步对象挑战无效");
        const proof = await provider.proveObject(name, data);
        return typeof proof === "string" && /^[a-f0-9]{64}$/.test(proof) ? proof : null;
      }
      if (request.method === "fileExists") return provider.fileExists(name);
      if (request.method === "downloadFile") return provider.downloadFile(name);
      if (
        (request.method === "uploadFile" || request.method === "createFileIfAbsent") &&
        data instanceof Uint8Array
      )
        return provider[request.method](name, data);
      throw new Error("同步操作或参数无效");
    })();
    session.pending.add(operation);
    try {
      const result = await operation;
      if (
        session.registration.context.signal.aborted ||
        this.sessions.get(request.session) !== session
      )
        throw new DOMException("同步插件已停用", "AbortError");
      if (
        (request.method === "uploadFile" ||
          request.method === "createFileIfAbsent" ||
          request.method === "fileExists") &&
        typeof result !== "boolean"
      )
        throw new Error("同步插件必须返回布尔状态");
      if (request.method === "downloadFile" && !(result instanceof Uint8Array))
        throw new Error("同步插件必须返回文件字节");
      if (request.method === "listFiles" && !Array.isArray(result))
        throw new Error("同步插件必须返回文件列表");
      if (request.method === "deleteObjects") {
        const names = request.args[0] as string[];
        if (!result || typeof result !== "object" || !Array.isArray(Reflect.get(result, "deleted")))
          throw new Error("同步删除回执无效");
        const deleted: unknown[] = Reflect.get(result, "deleted");
        if (
          deleted.length > names.length ||
          new Set(deleted).size !== deleted.length ||
          deleted.some(name => typeof name !== "string" || !names.includes(name))
        )
          throw new Error("同步删除回执越出请求范围");
      }
      return result;
    } finally {
      session.pending.delete(operation);
    }
  }
}

interface UploadRegistration {
  context: PluginContext;
  definition: UploadProviderDefinition;
  pending: Set<Promise<string>>;
}

/** 上传只在当前渲染进程执行，关闭或停用由插件上下文取消网络请求。 */
export class RendererUploadRegistry {
  private readonly registrations = new Map<string, UploadRegistration>();
  list() {
    return [...this.registrations.values()];
  }
  register(context: PluginContext, definition: UploadProviderDefinition): Disposable {
    if (this.registrations.has(context.pluginId)) throw new Error("插件已注册上传提供方");
    const registration = { context, definition, pending: new Set<Promise<string>>() };
    this.registrations.set(context.pluginId, registration);
    return {
      dispose: async () => {
        if (this.registrations.get(context.pluginId) === registration)
          this.registrations.delete(context.pluginId);
        await Promise.allSettled([...registration.pending]);
      },
    };
  }
  /** 仅用于宿主独占的字节，避免再分配一份完整文件缓冲。 */
  uploadOwned(
    id: string,
    file: UploadFile,
    config: JsonValue,
    callSignal?: AbortSignal,
    requestId?: string
  ): Promise<string> {
    return this.runUpload(id, file, config, callSignal, false, requestId);
  }
  upload(
    id: string,
    file: UploadFile,
    config: JsonValue,
    callSignal?: AbortSignal
  ): Promise<string> {
    return this.runUpload(id, file, config, callSignal, true);
  }
  private async runUpload(
    id: string,
    file: UploadFile,
    config: JsonValue,
    callSignal: AbortSignal | undefined,
    copyContent: boolean,
    requestId?: string
  ): Promise<string> {
    const registration = this.registrations.get(id);
    if (!registration || registration.context.signal.aborted)
      throw new Error("资源上传插件未安装或未启用，请在插件中心安装并启用");
    const signal = AbortSignal.any([
      registration.context.signal,
      ...(callSignal ? [callSignal] : []),
    ]);
    signal.throwIfAborted();
    if (requestId) uploadRequests.set(signal, requestId);
    let onAbort: () => void = () => undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new DOMException("上传插件已停用", "AbortError"));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const operation = Promise.race([
      aborted,
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return registration.definition.upload(
          { ...file, content: copyContent ? new Uint8Array(file.content) : file.content },
          copyJson(config),
          signal
        );
      }),
    ]);
    registration.pending.add(operation);
    try {
      return await operation;
    } finally {
      signal.removeEventListener("abort", onAbort);
      registration.pending.delete(operation);
    }
  }
}

export {
  deriveRealtimeUrlHint,
  preflightReplicaSync,
  probeSyncProviderRealtime,
  REVERSE_PROXY_WS_SNIPPET,
  syncProviderSupportsRealtime,
  type RealtimeUrlHint,
  type SyncRealtimeProbeState,
} from "./sync-probe";
