import * as Y from "yjs";

interface PendingUpdates {
  holds: number;
  updates: Map<unknown, Uint8Array>;
  resume?: () => void;
  ready?: Promise<void>;
}
const pending = new WeakMap<Y.Doc, PendingUpdates>();

/** 浏览器组词仍使用原 DOM 范围；先提交本机输入，再合入远端结构。 */
export function holdRemoteDocumentUpdates(doc: Y.Doc): () => void {
  let state = pending.get(doc);
  if (!state) {
    state = { holds: 0, updates: new Map() };
    pending.set(doc, state);
  }
  const held = state;
  held.holds++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--held.holds > 0) return;
    pending.delete(doc);
    held.resume?.();
    const updates = [...held.updates];
    held.updates.clear();
    if (!doc.isDestroyed)
      for (const [origin, update] of updates) Y.applyUpdate(doc, update, origin);
  };
}

/** 需要接纳回执的宿主必须连同校验和确认一起等待，不能只缓存更新字节。 */
export function waitForDocumentInput(doc: Y.Doc): Promise<void> | undefined {
  const state = pending.get(doc);
  if (!state || doc.isDestroyed) return;
  state.ready ??= new Promise<void>(resolve => {
    const resume = () => {
      doc.off("destroy", resume);
      resolve();
    };
    state.resume = resume;
    doc.on("destroy", resume);
  }).then(() => waitForDocumentInput(doc));
  return state.ready;
}

export function applyRemoteDocumentUpdate(doc: Y.Doc, update: Uint8Array, origin: unknown): void {
  const state = pending.get(doc);
  if (!state?.holds) {
    Y.applyUpdate(doc, update, origin);
    return;
  }
  const previous = state.updates.get(origin);
  state.updates.set(origin, previous ? Y.mergeUpdates([previous, update]) : new Uint8Array(update));
}
