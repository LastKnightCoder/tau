import type { JsonValue } from "./json";
export type { JsonValue } from "./json";
import { assertLocalId } from "./ids";
import type { Disposable } from "./contract";

export interface PluginSync {
  register(definition: SyncProviderDefinition): Disposable;
}

export interface RemoteFileInfo {
  name: string;
  path: string;
  size: number;
  lastModified?: number;
  hash?: string;
}

export type SyncWatchState = "connected" | "reconnecting" | "disconnected";
export interface SyncWatchCallbacks {
  /** 仅供本次实时订阅使用，取消订阅时宿主同步关闭连接。 */
  readonly websocket?: import("./websocket").PluginWebSocket;
  isCurrent?(): boolean;
  readonly signal: AbortSignal;
  onChange(): void;
  onState(state: SyncWatchState): void;
}
export interface SyncWatchHandle {
  close(): void | Promise<void>;
}
export interface SyncChangeBatch {
  readonly changes: readonly { readonly path: string; readonly type: "put" | "delete" }[];
  readonly cursor: string;
  readonly resetRequired?: boolean;
  readonly hasMore?: boolean;
}

/** 与现有同步消费者保持相同的字节接口和返回语义。 */
export interface SyncProvider {
  /** 可选的资料库归档协商与提交。服务未为当前目标启用时仍使用普通文件接口。 */
  archive?(request: unknown): Promise<unknown>;
  /** 只绑定本次资料库会话，禁止写入配置或诊断。 */
  bindArchiveDevice?(credential: string): void;
  uploadFile(objectName: string, content: Uint8Array): Promise<boolean>;
  downloadFile(objectName: string): Promise<Uint8Array>;
  /** 对实际对象字节计算本轮挑战摘要，旧服务不支持时返回 null。 */
  proveObject?(objectName: string, nonce: string): Promise<string | null>;
  /** 按请求顺序返回独立摘要。单项 null 需要下载原件，整批 null 回退到单项挑战。 */
  proveObjects?(
    challenges: readonly { name: string; nonce: string }[]
  ): Promise<readonly (string | null)[] | null>;
  fileExists(objectName: string): Promise<boolean>;
  listFiles(prefix?: string): Promise<RemoteFileInfo[]>;
  createFileIfAbsent(objectName: string, content: Uint8Array): Promise<boolean>;
  /** 一批至多 256 个明确路径。缺失视作成功，权限不足抛出 REPLICA_DELETE_FORBIDDEN。 */
  deleteObjects?(names: readonly string[]): Promise<{ deleted: readonly string[] }>;
  /** 无游标时返回当前索引位置；宿主先取得该位置，再列举基线以关闭发现空窗。 */
  listChanges?(cursor?: string): Promise<SyncChangeBatch>;
  /** connected 表示当前命名空间订阅已确认，推送仅负责唤醒。 */
  watch?(callbacks: SyncWatchCallbacks): SyncWatchHandle | Promise<SyncWatchHandle>;
}

export interface SyncProviderDefinition {
  id: string;
  name: string;
  /** 显式启用或恢复增量同步前的只读检查。失败抛出可展示的原因，不能替代实际条件写入。 */
  preflightReplica?(config: JsonValue, fetch: typeof globalThis.fetch): Promise<void>;
  /** 仅使用宿主下发的任务 fetch，遵守会话取消和截止时间。未声明时仅前台运行。 */
  readonly background?: "scoped-fetch-v1";
  /** 增量同步提供的 fetch 绑定本次会话的期限和取消信号，插件内部的分页也应使用它。 */
  create(config: JsonValue, fetch?: typeof globalThis.fetch): SyncProvider;
}

export function defineSyncProvider(
  definition: SyncProviderDefinition
): Readonly<SyncProviderDefinition> {
  assertLocalId(definition.id);
  if (!definition.name.trim() || typeof definition.create !== "function")
    throw new Error("同步提供方声明无效");
  return Object.freeze(definition);
}
