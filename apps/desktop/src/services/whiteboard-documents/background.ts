import type { ActiveWhiteboardHost } from "./agent-scope";

export interface BoardAddress {
  databaseName: string;
  whiteboardId: number;
  contentId: number;
  documentId: string;
  pageId: string;
}
export interface BackgroundBoard extends BoardAddress {
  key: string;
  ready: (host: ActiveWhiteboardHost) => void;
  fail: (reason: unknown) => void;
}

let requests: BackgroundBoard[] = [];
const listeners = new Set<() => void>();
export const backgroundBoards = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  snapshot: () => requests,
};
function publish(next: BackgroundBoard[]) {
  requests = next;
  for (const listener of listeners) listener();
}

/** 离屏视图只在工具执行期间持有文档，不参与前台路由或活动页选择。 */
export async function withBackgroundBoard<T>(
  address: BoardAddress,
  signal: AbortSignal | undefined,
  run: (host: ActiveWhiteboardHost) => Promise<T>
) {
  signal?.throwIfAborted();
  const key = crypto.randomUUID();
  const pending = Promise.withResolvers<ActiveWhiteboardHost>();
  const timer = setTimeout(
    () => pending.reject(new Error("后台白板初始化超时，请重新定位白板页")),
    15000
  );
  const abort = () => pending.reject(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  try {
    publish([...requests, { ...address, key, ready: pending.resolve, fail: pending.reject }]);
    const host = await pending.promise;
    signal?.throwIfAborted();
    return await run(host);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    publish(requests.filter(r => r.key !== key));
  }
}
