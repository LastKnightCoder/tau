import { withBackgroundBoard, type BoardAddress } from "./background";
import type { ToolDefinition, ToolExecutionContext, ToolExecutor } from "@/types/tool";

export interface ActiveWhiteboardHost {
  hostId: string;
  documentId: string;
  pageId: string;
  databaseName: string;
  /** 同库多白板并存时的路由优先级（如右侧 WhiteboardDock 高于背景页） */
  priority?: number;
  lifetime: AbortSignal;
  executors: Readonly<Record<string, ToolExecutor>>;
}

const MINDMAP_TOOL_NAMES = new Set([
  "read_whiteboard_mindmap",
  "apply_whiteboard_mindmap_operations",
]);

const normalizeDb = (name?: string) => (name ? name.replace(/\.db$/, "") : "");

const hosts = new Map<string, ActiveWhiteboardHost>();
const targetToHostId = new Map<string, string>();
const hostListeners = new Set<(host: ActiveWhiteboardHost) => void>();

const notifyHostRegistered = (host: ActiveWhiteboardHost) => {
  for (const listener of [...hostListeners]) listener(host);
};

const purgeTargetsForHost = (hostId: string) => {
  for (const [target, mappedHostId] of targetToHostId) {
    if (mappedHostId === hostId) targetToHostId.delete(target);
  }
};

export function createWhiteboardHostExecutors(
  tools: readonly ToolDefinition[]
): Record<string, ToolExecutor> {
  return Object.fromEntries(tools.map(tool => [tool.name, tool.executor]));
}

/** 登记当前存活的白板编辑宿主（卸载或切页时释放，不动 toolRegistry 以保持 Prompt Cache 稳定） */
export function registerActiveWhiteboardHost(host: ActiveWhiteboardHost): () => void {
  hosts.set(host.hostId, host);
  const onAbort = () => {
    if (hosts.get(host.hostId) === host) {
      hosts.delete(host.hostId);
      purgeTargetsForHost(host.hostId);
    }
  };
  if (host.lifetime.aborted) {
    onAbort();
  } else {
    host.lifetime.addEventListener("abort", onAbort, { once: true });
    notifyHostRegistered(host);
  }
  return () => {
    host.lifetime.removeEventListener("abort", onAbort);
    if (hosts.get(host.hostId) === host) {
      hosts.delete(host.hostId);
      purgeTargetsForHost(host.hostId);
    }
  };
}

export function resolveActiveWhiteboardHost(databaseName?: string): ActiveWhiteboardHost | null {
  const expectedDb = normalizeDb(databaseName);
  let chosen: ActiveWhiteboardHost | null = null;
  let chosenPriority = -Infinity;
  for (const host of hosts.values()) {
    if (host.lifetime.aborted) continue;
    if (expectedDb && normalizeDb(host.databaseName) !== expectedDb) continue;
    const priority = host.priority ?? 0;
    if (!chosen || priority >= chosenPriority) {
      chosen = host;
      chosenPriority = priority;
    }
  }
  return chosen;
}

export function listActiveWhiteboardHosts(): ActiveWhiteboardHost[] {
  return [...hosts.values()].filter(host => !host.lifetime.aborted);
}

/** 等待匹配资料库（及可选 documentId）的白板宿主登记就绪；超时或取消返回 null */
export function waitForActiveWhiteboardHost(options: {
  databaseName?: string;
  documentId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<ActiveWhiteboardHost | null> {
  const expectedDb = normalizeDb(options.databaseName);
  const matches = (host: ActiveWhiteboardHost) =>
    !host.lifetime.aborted &&
    (!expectedDb || normalizeDb(host.databaseName) === expectedDb) &&
    (!options.documentId || host.documentId === options.documentId);

  const existing = [...hosts.values()].find(matches);
  if (existing) return Promise.resolve(existing);
  if (options.signal?.aborted) return Promise.resolve(null);

  const timeoutMs = Math.max(0, options.timeoutMs ?? 3000);
  if (timeoutMs === 0) return Promise.resolve(null);

  return new Promise(resolve => {
    let settled = false;
    const finish = (host: ActiveWhiteboardHost | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      hostListeners.delete(onHost);
      options.signal?.removeEventListener("abort", onAbort);
      resolve(host);
    };
    const onHost = (host: ActiveWhiteboardHost) => {
      if (matches(host)) finish(host);
    };
    const onAbort = () => finish(null);
    const timer = setTimeout(() => finish(null), timeoutMs);
    hostListeners.add(onHost);
    options.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const explicitTargets = new Map<string, BoardAddress & { owner: string }>();
async function executeExplicit(
  name: string,
  args: Record<string, unknown>,
  context?: ToolExecutionContext,
  saved?: BoardAddress & { owner: string }
): ReturnType<ToolExecutor> {
  const databaseName = context?.databaseName,
    owner = context?.conversationKey;
  if (
    !databaseName ||
    !owner ||
    (saved &&
      (saved.owner !== owner || normalizeDb(saved.databaseName) !== normalizeDb(databaseName)))
  )
    throw new Error("目标白板的资料库或会话已变化");
  const whiteboardId = saved?.whiteboardId ?? args.whiteboardId;
  const contentId = saved?.contentId ?? args.contentId;
  if (typeof whiteboardId !== "number" || !Number.isSafeInteger(whiteboardId) || whiteboardId < 1)
    throw new Error("请先用 list_whiteboards 获取 whiteboardId");
  const [{ getWhiteboardDirectory }, { bindDatabaseCommands }] = await Promise.all([
    import("@/commands/white-board"),
    import("../command-context"),
  ]);
  const [board] = await bindDatabaseCommands(
    { getWhiteboardDirectory },
    context
  ).getWhiteboardDirectory(whiteboardId);
  if (!board || board.id !== whiteboardId || !board.documentId)
    throw new Error("目标白板不存在或尚未转换为可编辑文档");
  const pages = board.whiteboardContentList;
  if (contentId === undefined && pages.length > 1)
    return {
      isParameterError: true,
      content: JSON.stringify({
        ok: false,
        code: "PAGE_REQUIRED",
        error: "请以目标页的 id 作为 contentId 指定页面",
        pages: pages.map(({ id, name }) => ({ id, name })),
      }),
    };
  const page = contentId === undefined ? pages[0] : pages.find(p => p.id === contentId);
  if (
    !page?.data.pageId ||
    board.documentId !== page.data.documentId ||
    (saved && (saved.pageId !== page.data.pageId || saved.documentId !== board.documentId))
  )
    throw new Error("白板和页面不匹配或已失效，请重新查询");
  const address = {
    databaseName,
    whiteboardId,
    contentId: page.id,
    documentId: board.documentId,
    pageId: page.data.pageId,
    owner,
  };
  const open = listActiveWhiteboardHosts().find(
    h =>
      normalizeDb(h.databaseName) === normalizeDb(databaseName) &&
      h.documentId === address.documentId &&
      h.pageId === address.pageId
  );
  const run = async (host: ActiveWhiteboardHost) => {
    context.signal?.throwIfAborted();
    const result = await host.executors.get_whiteboard_context({}, context);
    if (!result || typeof result === "string" || typeof result.content !== "string")
      throw new Error("无法获取白板会话");
    const current = JSON.parse(result.content);
    if (!current.target || current.pageId !== address.pageId)
      throw new Error("白板页已变化，请重新查询");
    if (saved) return host.executors[name]({ ...args, target: current.target }, context);
    // 外部句柄只保留目标身份，不持有文档或离屏画布。
    const target = crypto.randomUUID();
    if (explicitTargets.size >= 128) {
      const oldest = explicitTargets.keys().next();
      if (!oldest.done) explicitTargets.delete(oldest.value);
    }
    explicitTargets.set(target, address);
    return {
      content: JSON.stringify({
        ...current,
        target,
        whiteboardId,
        whiteboardTitle: board.title,
        contentId: page.id,
        background: !open,
      }),
    };
  };
  return open ? run(open) : withBackgroundBoard(address, context.signal, run);
}

/** 静态 whiteboard-tools Provider 的统一执行路由：按当前活跃宿主或已签发 target 精确分发 */
export async function executeWhiteboardTool(
  toolName: string,
  args: Record<string, unknown>,
  context?: ToolExecutionContext
): ReturnType<ToolExecutor> {
  if (toolName === "get_whiteboard_context") {
    if (args.whiteboardId !== undefined || args.contentId !== undefined)
      return executeExplicit(toolName, args, context);
    const host = resolveActiveWhiteboardHost(context?.databaseName);
    if (!host) {
      return {
        content: JSON.stringify({
          ok: false,
          code: "NO_ACTIVE_WHITEBOARD",
          error:
            "当前未打开可编辑的白板，可用 list_whiteboards 查询后传 whiteboardId 与 contentId 后台操作",
        }),
      };
    }
    const executor = host.executors[toolName];
    if (!executor) {
      throw new Error(`白板宿主未实现工具：${toolName}`);
    }
    const result = await executor(args, context);
    const content =
      typeof result === "string"
        ? result
        : result && typeof result === "object" && typeof result.content === "string"
          ? result.content
          : null;
    if (hosts.get(host.hostId) === host && !host.lifetime.aborted && content) {
      try {
        const parsed = JSON.parse(content) as { target?: unknown };
        if (typeof parsed.target === "string" && parsed.target.length > 0) {
          targetToHostId.set(parsed.target, host.hostId);
        }
      } catch {
        // 非 JSON 结果忽略句柄登记
      }
    }
    return result;
  }

  const targetHandle = typeof args.target === "string" ? args.target : "";
  const address = explicitTargets.get(targetHandle);
  if (address) return executeExplicit(toolName, args, context, address);
  const hostId = targetHandle ? targetToHostId.get(targetHandle) : undefined;
  const host = hostId ? hosts.get(hostId) : undefined;

  if (!host || host.lifetime.aborted) {
    if (MINDMAP_TOOL_NAMES.has(toolName)) {
      return {
        content: JSON.stringify({
          ok: false,
          error: {
            code: "TARGET_EXPIRED",
            message: "目标句柄已失效，请重新读取当前白板",
            retry: "refresh_context",
            suggestion: "重新调用 get_whiteboard_context 获取当前页目标，再重试。",
            commitStatus: "not_applied",
          },
        }),
        isParameterError: true,
        ...(context?.signal?.aborted ? { isCancelled: true } : {}),
      };
    }
    throw new Error("目标句柄已失效，请重新读取当前白板");
  }

  const executor = host.executors[toolName];
  if (!executor) {
    throw new Error(`白板宿主未实现工具：${toolName}`);
  }
  return executor(args, context);
}
