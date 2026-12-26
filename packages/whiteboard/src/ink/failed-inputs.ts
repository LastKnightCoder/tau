import type { InkInput } from "./model";

export function stored(key: string, page: string): InkInput[] {
  try {
    const drafts = JSON.parse(sessionStorage.getItem(key) ?? "[]") as InkInput[];
    if (
      Array.isArray(drafts) &&
      drafts.every(
        draft =>
          draft?.page === page &&
          draft.id &&
          draft.origin?.length === 2 &&
          draft.style &&
          Array.isArray(draft.rows) &&
          draft.rows.length &&
          draft.rows.length % 4 === 0 &&
          draft.rows.every(Number.isFinite)
      )
    )
      return drafts;
  } catch {
    /* 存储不可用时在本次视图保留 */
  }
  return [];
}

// 多个视图和迟到的原生回调必须更新同一份队列，不能依赖上一帧的 React 状态。
const retained = new Map<string, { drafts: InkInput[]; volatile: boolean }>();
const listeners = new Map<string, Set<() => void>>();
const empty = { drafts: [] as InkInput[], volatile: false };
export function failedInputs(scope: string, page: string) {
  const key = "tau:ink-draft:v2:" + JSON.stringify([scope, page]);
  const current = () => {
    const cached = retained.get(key);
    if (cached) return cached;
    const drafts = stored(key, page);
    const snapshot = drafts.length ? { drafts, volatile: false } : empty;
    retained.set(key, snapshot);
    return snapshot;
  };
  const release = () => {
    if (!listeners.has(key) && !retained.get(key)?.volatile) retained.delete(key);
  };
  const save = (drafts: InkInput[]) => {
    let volatile = false;
    try {
      if (drafts.length) sessionStorage.setItem(key, JSON.stringify(drafts));
      else sessionStorage.removeItem(key);
    } catch {
      volatile = true;
    }
    retained.set(key, { drafts, volatile });
    release();
    for (const listener of listeners.get(key) ?? []) listener();
  };
  return {
    current,
    subscribe(listener: () => void) {
      const group = listeners.get(key) ?? new Set();
      group.add(listener);
      listeners.set(key, group);
      return () => {
        group.delete(listener);
        if (!group.size) {
          listeners.delete(key);
          release();
        }
      };
    },
    append(draft: InkInput) {
      const { drafts } = current();
      if (!drafts.some(d => d.id === draft.id)) save([...drafts, draft]);
    },
    remove(ids: ReadonlySet<string>) {
      if (ids.size) save(current().drafts.filter(d => !ids.has(d.id)));
    },
  };
}
