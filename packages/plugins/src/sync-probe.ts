import { copyJson } from "./host";
import type { JsonValue } from "./json";
import type { RendererSyncRegistry } from "./provider-host";
import type { SyncWatchHandle } from "./sync";

export type SyncRealtimeProbeState = "unsupported" | "connected" | "blocked";

export async function preflightReplicaSync(
  registry: RendererSyncRegistry,
  pluginId: string,
  config: JsonValue,
  signal: AbortSignal
): Promise<void> {
  signal.throwIfAborted();
  const registration = registry.list().find(item => item.context.pluginId === pluginId);
  if (!registration || registration.context.signal.aborted)
    throw new Error("同步插件未在当前窗口启用");
  const preflight = registration.definition.preflightReplica;
  if (!preflight) return;
  const { context } = registration;
  const scope = AbortSignal.any([signal, context.signal, AbortSignal.timeout(15_000)]);
  const check = () => {
    scope.throwIfAborted();
    if (!registry.list().includes(registration))
      throw new DOMException("同步插件已切换", "AbortError");
  };
  const sessionFetch: typeof fetch = (input, init) => {
    check();
    const caller = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    return context.fetch(input, {
      ...init,
      signal: caller ? AbortSignal.any([scope, caller]) : scope,
    });
  };
  let rejectAbort: (reason: unknown) => void;
  const cancelled = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  const abort = () => rejectAbort(scope.reason);
  scope.addEventListener("abort", abort, { once: true });
  try {
    await Promise.race([preflight(copyJson(config), sessionFetch), cancelled]);
  } finally {
    scope.removeEventListener("abort", abort);
    check();
  }
}

export interface RealtimeUrlHint {
  readonly kind: "wss" | "ws-local" | "https-required";
  readonly preview?: string;
}

const CAPABILITY_PROBE_CONFIG: JsonValue = {
  url: "https://localhost",
  token: "tau-capability-probe",
  namespace: "default",
};

/** 仅按提供方是否实现 watch 探测实时能力，不发起网络请求。 */
export function syncProviderSupportsRealtime(
  registry: RendererSyncRegistry | undefined,
  pluginId: string,
  config?: JsonValue
): boolean {
  if (!registry || !pluginId) return false;
  const registration = registry.list().find(item => item.context.pluginId === pluginId);
  if (!registration || registration.context.signal.aborted) return false;
  const candidates: JsonValue[] =
    config !== undefined ? [config, CAPABILITY_PROBE_CONFIG] : [CAPABILITY_PROBE_CONFIG];
  for (const candidate of candidates) {
    try {
      const provider = registration.definition.create(copyJson(candidate));
      return typeof provider?.watch === "function";
    } catch {
      // 配置尚未填完时跳过，尝试最小占位样本以识别静态能力。
    }
  }
  return false;
}

/** 对支持 watch 的同步提供方做有界握手探测，失败原因由提供方或网络诊断确认。 */
export async function probeSyncProviderRealtime(
  registry: RendererSyncRegistry | undefined,
  pluginId: string,
  config: JsonValue,
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<SyncRealtimeProbeState> {
  if (!registry || !pluginId) return "unsupported";
  const registration = registry.list().find(item => item.context.pluginId === pluginId);
  if (!registration || registration.context.signal.aborted) return "unsupported";
  if (options.signal?.aborted) return "blocked";
  let provider;
  try {
    provider = registration.definition.create(copyJson(config));
  } catch {
    return "unsupported";
  }
  const watch = provider?.watch;
  if (typeof watch !== "function") return "unsupported";

  const controller = new AbortController();
  const signal = AbortSignal.any([
    controller.signal,
    registration.context.signal,
    ...(options.signal ? [options.signal] : []),
  ]);
  let handle: SyncWatchHandle | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    const current = handle;
    if (!current) return Promise.resolve();
    closing ??= (async () => {
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.resolve()
            .then(() => current.close())
            .catch(error => console.warn("同步探测句柄关闭失败", error)),
          new Promise<void>(resolve => {
            deadline = setTimeout(() => {
              console.warn("同步探测句柄关闭超时");
              resolve();
            }, 1000);
          }),
        ]);
      } finally {
        clearTimeout(deadline);
      }
    })();
    return closing;
  };

  try {
    const result = await new Promise<SyncRealtimeProbeState>(resolve => {
      let settled = false;
      const finish = (state: SyncRealtimeProbeState) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(state);
      };
      timer = setTimeout(() => finish("blocked"), options.timeoutMs ?? 4500);
      onAbort = () => finish("blocked");
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) finish("blocked");
      Promise.resolve()
        .then(() => {
          if (signal.aborted) return;
          return watch.call(provider, {
            signal,
            onChange: () => undefined,
            onState: state => {
              if (state === "connected") finish("connected");
            },
          });
        })
        .then(created => {
          handle = created;
          if (settled) return close();
        })
        .catch(() => finish("blocked"));
    });
    return result;
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
    controller.abort();
    await close();
  }
}

export function deriveRealtimeUrlHint(rawUrl: string): RealtimeUrlHint | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (/^https:\/\//i.test(trimmed)) {
    return {
      kind: "wss",
      preview: trimmed.replace(/^https:\/\//i, "wss://").replace(/\/+$/, ""),
    };
  }
  if (/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(\/|$)/i.test(trimmed)) {
    return {
      kind: "ws-local",
      preview: trimmed.replace(/^http:\/\//i, "ws://").replace(/\/+$/, ""),
    };
  }
  if (/^http:\/\//i.test(trimmed)) {
    return { kind: "https-required" };
  }
  return null;
}

export const REVERSE_PROXY_WS_SNIPPET = `# Caddy（默认自动转发 WebSocket）
sync.example.com {
  reverse_proxy 127.0.0.1:8787
}

# Nginx（需保留 Upgrade 响应头）
proxy_http_version 1.1;
proxy_set_header Upgrade $http_upgrade;
proxy_set_header Connection "upgrade";`;
