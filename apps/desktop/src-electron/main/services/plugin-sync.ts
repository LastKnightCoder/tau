import { randomUUID } from "node:crypto";
import path from "node:path";
import { app, webContents } from "electron";
import { readLocalPluginState } from "@tau/plugins/local-state";
import type { JsonValue, SyncProvider } from "@tau/plugins/sync";
import {
  syncReplyError,
  type SyncRendererRequest,
  type SyncRendererReply,
  type SyncRendererEvent,
} from "../../../shared/sync-renderer";
import PathUtil from "../utils/PathUtil";
import { PluginReplicaProvider } from "@tau/database-replication/plugin-provider";
import { libraryObjectRoot } from "@tau/database-replication/transport";
import { getPluginPackageLoader } from "./plugin-package-loader";
import { watchPluginRelay } from "./plugin-relay-lifecycle";

interface Session {
  pluginId: string;
  owner: number;
  ready: Promise<unknown>;
  pending: Set<Promise<unknown>>;
  subscriptions: Map<string, (event: SyncRendererEvent) => void>;
  closing?: Promise<void>;
}
type Send = (owner: number, request: SyncRendererRequest) => Promise<unknown>;

/** 主进程只登记任务并转发数据，不加载或求值插件。 */
export class PluginSyncSessions {
  private readonly sessions = new Map<string, Session>();
  private readonly changing = new Set<string>();
  constructor(
    private readonly validate: (id: string) => Promise<void>,
    private readonly send: Send,
    private readonly assertRendererReady: (owner: number) => void = () => undefined,
    private readonly deviceCredential: (target: string, actor: string) => Promise<string> = async (
      target,
      actor
    ) => {
      const { desktopReplicaDeviceCredential } =
        await import("../modules/database-replication/registration-storage");
      return desktopReplicaDeviceCredential(target, actor);
    }
  ) {}
  get busy() {
    return this.sessions.size > 0;
  }
  hasSession(pluginId: string) {
    return [...this.sessions.values()].some(session => session.pluginId === pluginId);
  }
  async openReplica(
    owner: number,
    pluginId: string,
    config: JsonValue,
    namespace: { source: string; epoch: string },
    current: () => boolean = () => true
  ): Promise<PluginReplicaProvider> {
    const root = libraryObjectRoot(namespace.source, namespace.epoch);
    const assertCurrent = () => {
      this.assertRendererReady(owner);
      if (!current()) throw new DOMException("同步窗口归属已变化", "AbortError");
    };
    assertCurrent();
    const { id: session, capabilities } = await this.openSession(
      owner,
      pluginId,
      config,
      assertCurrent
    );
    const valid = () => {
      const active = this.sessions.get(session);
      if (!active || active.closing || !current()) return false;
      try {
        this.assertRendererReady(owner);
        return true;
      } catch {
        return false;
      }
    };
    if (!valid()) {
      await this.end(owner, session);
      throw new DOMException("同步窗口归属已变化", "AbortError");
    }
    return new PluginReplicaProvider(
      root,
      (method, args) => this.call(owner, session, method, args),
      () => this.end(owner, session),
      undefined,
      valid,
      capabilities,
      (_prefix, changed, state) =>
        this.watch(owner, session, event => {
          if (!valid()) return;
          if (event.type === "change") changed();
          else state?.(event.state);
        }),
      { pluginId, config },
      this.deviceCredential
    ).negotiateArchive();
  }
  acceptEvent(owner: number, event: SyncRendererEvent): void {
    if (!event || typeof event.session !== "string" || typeof event.subscription !== "string")
      return;
    const session = this.sessions.get(event.session);
    if (!session || session.owner !== owner || session.closing) return;
    if (
      event.type !== "change" &&
      !(
        event.type === "state" &&
        ["connected", "reconnecting", "disconnected"].includes(event.state)
      )
    )
      return;
    session.subscriptions.get(event.subscription)?.(event);
  }
  private watch(
    owner: number,
    id: string,
    listener: (event: SyncRendererEvent) => void
  ): () => void {
    const session = this.sessions.get(id);
    if (!session || session.closing || session.owner !== owner) throw new Error("同步任务已结束");
    const subscription = randomUUID();
    session.subscriptions.set(subscription, listener);
    const send = (kind: "watch" | "unwatch") => {
      const operation = session.ready.then(() =>
        this.send(owner, { kind, session: id, subscription })
      );
      session.pending.add(operation);
      void operation.finally(() => session.pending.delete(operation)).catch(() => undefined);
      return operation;
    };
    void send("watch").catch(() => {
      if (session.subscriptions.has(subscription))
        listener({ session: id, subscription, type: "state", state: "disconnected" });
    });
    return () => {
      if (!session.subscriptions.delete(subscription)) return;
      if (!session.closing && this.sessions.get(id) === session)
        void send("unwatch").catch(() => undefined);
    };
  }
  async begin(owner: number, pluginId: string, config: JsonValue, assertCurrent?: () => void) {
    return (await this.openSession(owner, pluginId, config, assertCurrent)).id;
  }
  private async openSession(
    owner: number,
    pluginId: string,
    config: JsonValue,
    assertCurrent: () => void = () => undefined
  ) {
    if (this.changing.has(pluginId)) throw new Error("插件状态正在修改，请稍后重试");
    const id = randomUUID();
    const session: Session = {
      owner,
      pluginId,
      pending: new Set(),
      subscriptions: new Map(),
      ready: Promise.resolve().then(async () => {
        await this.validate(pluginId);
        if (!this.sessions.has(id)) throw new Error("同步窗口已关闭");
        assertCurrent();
        return this.send(owner, { kind: "open", session: id, pluginId, config });
      }),
    };
    this.sessions.set(id, session);
    try {
      const capabilities = await session.ready;
      if (this.sessions.get(id) !== session) throw new DOMException("同步窗口已关闭", "AbortError");
      return { id, capabilities };
    } catch (error) {
      this.sessions.delete(id);
      throw error;
    }
  }
  async call(owner: number, id: string, method: keyof SyncProvider, args: unknown[]) {
    const session = this.sessions.get(id);
    if (!session || session.closing) throw new DOMException("同步任务已结束", "AbortError");
    if (session.owner !== owner) throw new Error("同步任务不属于当前窗口");
    const operation = session.ready.then(() => {
      if (this.sessions.get(id) !== session) throw new DOMException("同步窗口已关闭", "AbortError");
      return this.send(owner, { kind: "call", session: id, method, args });
    });
    session.pending.add(operation);
    try {
      const result = await operation;
      if (this.sessions.get(id) !== session) throw new DOMException("同步窗口已关闭", "AbortError");
      return result;
    } finally {
      session.pending.delete(operation);
    }
  }
  async end(owner: number, id: string) {
    const session = this.sessions.get(id);
    if (!session) return;
    if (session.owner !== owner) throw new Error("同步任务不属于当前窗口");
    session.closing ??= (async () => {
      session.subscriptions.clear();
      try {
        await session.ready;
        await Promise.allSettled([...session.pending]);
        if (this.sessions.has(id)) await this.send(owner, { kind: "close", session: id });
      } finally {
        this.sessions.delete(id);
      }
    })();
    return session.closing;
  }
  releaseOwner(owner: number) {
    for (const [id, session] of this.sessions)
      if (session.owner === owner) this.sessions.delete(id);
  }
  async protect<T>(pluginId: string, action: () => Promise<T>): Promise<T> {
    if (this.changing.has(pluginId) || this.hasSession(pluginId))
      throw new Error("插件有正在进行的同步任务，请结束后再修改");
    this.changing.add(pluginId);
    try {
      return await action();
    } finally {
      this.changing.delete(pluginId);
    }
  }
}

const pending = new Map<
  string,
  { owner: number; resolve(value: unknown): void; reject(error: Error): void }
>();
const syncRelay = { release: releaseSyncRenderer };
const readyOwners = new Map<number, string>();
const readyListeners = new Set<() => void>();

/** 切库会重建插件宿主。窗口归属和插件登记可以按任意顺序到达。 */
export async function waitForSyncRenderer<T>(
  select: () => T | undefined,
  signal: AbortSignal,
  onConnected: (check: () => void) => () => void
): Promise<T> {
  signal.throwIfAborted();
  const current = select();
  if (current !== undefined) return current;
  const pending = Promise.withResolvers<T>();
  const check = () => {
    const owner = select();
    if (owner !== undefined) pending.resolve(owner);
  };
  const abort = () => pending.reject(signal.reason);
  const unsubscribe = onConnected(check);
  readyListeners.add(check);
  signal.addEventListener("abort", abort, { once: true });
  // 仅为启动失败兜底，正常唤醒由当前资料库的就绪事件驱动。
  const timer = setTimeout(
    () => pending.reject(new Error("同步插件初始化超时，请检查此资料库的插件状态")),
    120_000
  );
  try {
    return await pending.promise;
  } finally {
    clearTimeout(timer);
    unsubscribe();
    readyListeners.delete(check);
    signal.removeEventListener("abort", abort);
  }
}

export function syncRendererWorkspace(owner: number): string | undefined {
  return readyOwners.get(owner);
}
export function markSyncRendererReady(owner: number, workspace: string): void {
  const target = webContents.fromId(owner);
  if (!target || target.isDestroyed()) throw new Error("同步窗口已关闭");
  watchPluginRelay(target, syncRelay);
  if (readyOwners.has(owner) && readyOwners.get(owner) !== workspace) releaseSyncRenderer(owner);
  readyOwners.set(owner, workspace);
  for (const check of readyListeners) check();
}
export function releaseSyncRenderer(owner: number) {
  readyOwners.delete(owner);
  for (const [id, request] of pending)
    if (request.owner === owner) {
      pending.delete(id);
      request.reject(new DOMException("同步渲染进程已断开", "AbortError"));
    }
  pluginSyncSessions.releaseOwner(owner);
}
export function acceptSyncRendererReply(owner: number, reply: SyncRendererReply) {
  const request = pending.get(reply.requestId);
  if (!request || request.owner !== owner) return;
  pending.delete(reply.requestId);
  if (reply.error !== undefined) request.reject(syncReplyError(reply));
  else request.resolve(reply.result);
}
export function acceptSyncRendererEvent(owner: number, event: SyncRendererEvent): void {
  pluginSyncSessions.acceptEvent(owner, event);
}
function sendToRenderer(owner: number, request: SyncRendererRequest): Promise<unknown> {
  const target = webContents.fromId(owner);
  if (!target || target.isDestroyed()) return Promise.reject(new Error("同步窗口已关闭"));
  watchPluginRelay(target, syncRelay);
  const requestId = randomUUID();
  return new Promise((resolve, reject) => {
    pending.set(requestId, { owner, resolve, reject });
    try {
      target.send("plugin-sync:request", { ...request, requestId });
    } catch (error) {
      pending.delete(requestId);
      reject(error);
    }
  });
}
export const pluginSyncSessions = new PluginSyncSessions(
  async pluginId => {
    const directory = path.join(PathUtil.getAppDir(), "plugins");
    const artifact = await getPluginPackageLoader(directory, app.getVersion()).load(pluginId);
    if (artifact.manifest.id !== pluginId) throw new Error("插件身份无效");
    if (!(await readLocalPluginState(directory)).enabled[pluginId])
      throw new Error("同步插件尚未启用");
  },
  sendToRenderer,
  owner => {
    if (!readyOwners.has(owner)) throw new Error("复制提供方等待所属窗口的插件桥就绪");
  }
);
