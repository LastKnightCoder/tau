import { PluginReplicaProvider } from "@tau/database-replication/plugin-provider";
import { libraryObjectRoot } from "@tau/database-replication/transport";
import type { ReplicaRegistration } from "@tau/database-replication/registration";
import { canonicalJson } from "@tau/db-schema/replication";
import { getMobileSettingSnapshot } from "../../services/mobileSettingsBridge";
import {
  providerTasks,
  supportsBackground,
  type RendererSyncRegistry,
} from "@tau/plugins/provider-host";
import { isMobileForeground } from "../../services/mobile-lifecycle";

export function supportsReplicaBackground(registry: RendererSyncRegistry, id: string) {
  return registry
    .list()
    .some(
      item =>
        item.context.pluginId === id &&
        !item.context.signal.aborted &&
        supportsBackground(item.definition)
    );
}

export async function openMobileReplicaProvider(
  registry: RendererSyncRegistry,
  registration: Pick<ReplicaRegistration, "providerId" | "sourceId" | "epoch">,
  signal: AbortSignal,
  check: () => void,
  task?: { workId?: string },
  deviceCredential: (target: string, actor: string) => Promise<string> = async (target, actor) => {
    const { mobileReplicaDeviceCredential } =
      await import("../../services/replica-registration-storage");
    return mobileReplicaDeviceCredential(target, actor);
  }
): Promise<PluginReplicaProvider> {
  check();
  signal.throwIfAborted();
  const selected = registry.list().find(item => item.context.pluginId === registration.providerId);
  const config = getMobileSettingSnapshot()?.sync.plugin?.configurations?.[registration.providerId];
  if (!selected || selected.context.signal.aborted || config === undefined)
    throw new Error("原同步提供方或配置不可用，原队列保留");
  const background = !!task && supportsBackground(selected.definition);
  if (!background && (task?.workId || !isMobileForeground()))
    throw new DOMException("同步插件仅支持前台运行", "AbortError");
  const encoded = canonicalJson(config);
  const current = () => {
    try {
      check();
      return (
        (background || isMobileForeground()) &&
        !signal.aborted &&
        !selected.context.signal.aborted &&
        registry.list().includes(selected) &&
        canonicalJson(
          getMobileSettingSnapshot()?.sync.plugin?.configurations?.[registration.providerId]
        ) === encoded
      );
    } catch {
      return false;
    }
  };
  // 插件的一次调用可能包含多页、多次网络请求，不能只在整次调用返回后检查。
  const sessionFetch: typeof fetch = async (input, init) => {
    if (!current()) throw new DOMException("同步插件会话已结束", "AbortError");
    const caller =
      init?.signal === undefined && input instanceof Request ? input.signal : init?.signal;
    const request = AbortSignal.any(caller ? [signal, caller] : [signal]);
    const workId = task?.workId;
    if (background)
      providerTasks.set(request, workId ? { kind: "system", id: workId } : { kind: "replica" });
    const response = await selected.context.fetch(input, { ...init, signal: request });
    if (!current()) {
      void response.body?.cancel().catch(() => undefined);
      throw new DOMException("同步插件会话已结束", "AbortError");
    }
    return response;
  };
  const session = crypto.randomUUID();
  const capabilities = await registry.execute(
    {
      kind: "open",
      session,
      pluginId: registration.providerId,
      config,
    },
    { fetch: sessionFetch, current }
  );
  const release = async () => {
    await registry.execute({ kind: "close", session });
  };
  if (!current()) {
    await release();
    throw new DOMException("同步插件归属已变化", "AbortError");
  }
  return new PluginReplicaProvider(
    libraryObjectRoot(registration.sourceId, registration.epoch),
    (method, args) => registry.execute({ kind: "call", session, method, args }),
    release,
    undefined,
    current,
    capabilities,
    (_prefix, changed, state) => {
      const subscription = crypto.randomUUID();
      let closed = false;
      const stop = registry.onEvent(event => {
        if (
          closed ||
          !current() ||
          event.session !== session ||
          event.subscription !== subscription
        )
          return;
        if (event.type === "change") changed();
        else state?.(event.state);
      });
      void registry.execute({ kind: "watch", session, subscription }).catch(() => {
        if (!closed && current()) state?.("disconnected");
      });
      return () => {
        if (closed) return;
        closed = true;
        stop();
        void registry.execute({ kind: "unwatch", session, subscription }).catch(() => undefined);
      };
    },
    { pluginId: registration.providerId, config },
    deviceCredential
  ).negotiateArchive();
}
