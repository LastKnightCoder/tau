import type { DragSourceMonitor, DropTargetMonitor, useDragDropManager } from "react-dnd";
import type { BlockDragItem } from "./dragSession";

type Manager = ReturnType<typeof useDragDropManager>;
const targets = new WeakMap<Element, DropTargetMonitor>();

export function bindBlockTarget(node: HTMLElement, monitor: DropTargetMonitor) {
  targets.set(node, monitor);
  return () => targets.delete(node);
}

function scrollAtEdge(hit: Element | null, y: number) {
  for (let node = hit; node; node = node.parentElement) {
    if (node.scrollHeight <= node.clientHeight) continue;
    const root = node === node.ownerDocument.scrollingElement;
    if (!root && !/^(auto|scroll)$/.test(getComputedStyle(node).overflowY)) continue;
    const { top, bottom } = root
      ? { top: 0, bottom: node.clientHeight }
      : node.getBoundingClientRect();
    const edge = Math.min(40, (bottom - top) / 4);
    const delta = Math.min(0, y - top - edge) + Math.max(0, y - bottom + edge);
    if (!delta) continue;
    const previous = node.scrollTop;
    node.scrollTop += Math.sign(delta) * Math.ceil(Math.abs(delta) / 3);
    if (node.scrollTop !== previous) return true;
  }
  return false;
}

// Electron 原生拖放可能在首次 dragover 前就结束。鼠标直接驱动同一个 DnD 会话，
// 保留原有的嵌套落点、跨编辑器校验和提交逻辑。
export function bindBlockPointerDrag(
  handle: HTMLElement,
  source: DragSourceMonitor,
  manager: Manager
) {
  const doc = handle.ownerDocument;
  const view = doc.defaultView ?? window;
  const monitor = manager.getMonitor();
  let cancel: (() => void) | undefined;
  let suppressClick = false;

  const down = (event: PointerEvent) => {
    if (event.pointerType !== "mouse" || event.button !== 0 || event.defaultPrevented) return;
    const id = source.getHandlerId();
    if (!id || !source.canDrag()) return;
    event.preventDefault();
    cancel?.();
    suppressClick = false;
    const actions = manager.getActions();
    const { pointerId, clientX, clientY } = event;
    const listeners = new AbortController();
    const options = { signal: listeners.signal, capture: true };
    let frame = 0;
    let dragging = false;
    let offset = { x: clientX, y: clientY };

    const hover = () => {
      const hit = doc.elementFromPoint(offset.x, offset.y);
      const ids: (string | symbol)[] = [];
      for (let node = hit; node; node = node.parentElement) {
        const target = targets.get(node)?.getHandlerId();
        if (target && manager.getRegistry().getTarget(target)) ids.unshift(target);
      }
      // DnD 在调用 hover 回调之后才更新 monitor 坐标。
      source.getItem<BlockDragItem>().pointerOffset = offset;
      actions.hover(ids, { clientOffset: offset });
      return hit;
    };
    const update = () => {
      frame = 0;
      if (monitor.getSourceId() !== id) return finish(false);
      if (scrollAtEdge(hover(), offset.y)) frame = view.requestAnimationFrame(update);
    };
    const finish = (commit: boolean) => {
      listeners.abort();
      cancel = undefined;
      view.cancelAnimationFrame(frame);
      if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture(pointerId);
      if (!dragging || monitor.getSourceId() !== id) return;
      try {
        if (commit) {
          hover();
          actions.drop();
        }
      } finally {
        actions.endDrag();
      }
    };
    cancel = () => finish(false);
    const move = (next: PointerEvent) => {
      if (next.pointerId !== pointerId) return;
      if (!(next.buttons & 1)) return finish(false);
      offset = { x: next.clientX, y: next.clientY };
      if (!dragging) {
        if (Math.hypot(offset.x - clientX, offset.y - clientY) < 4) return;
        if (!source.canDrag()) return finish(false);
        actions.beginDrag([id], {
          clientOffset: offset,
          getSourceClientOffset: () => handle.getBoundingClientRect(),
        });
        if (monitor.getSourceId() !== id) return finish(false);
        dragging = true;
        suppressClick = true;
        handle.setPointerCapture?.(pointerId);
      }
      if (!frame) frame = view.requestAnimationFrame(update);
    };
    const end = (next: PointerEvent) => {
      if (next.pointerId !== pointerId) return;
      offset = { x: next.clientX, y: next.clientY };
      finish(next.type === "pointerup");
    };
    view.addEventListener("pointermove", move, options);
    view.addEventListener("pointerup", end, options);
    view.addEventListener("pointercancel", end, options);
    handle.addEventListener("lostpointercapture", end, options);
    view.addEventListener("blur", cancel, { signal: listeners.signal });
    view.addEventListener(
      "keydown",
      key => {
        if (key.key !== "Escape" || !dragging) return;
        key.preventDefault();
        key.stopPropagation();
        finish(false);
      },
      options
    );
  };

  const click = (event: MouseEvent) => {
    if (!suppressClick) return;
    suppressClick = false;
    event.preventDefault();
    event.stopPropagation();
  };
  handle.addEventListener("pointerdown", down);
  handle.addEventListener("click", click, true);
  return () => {
    cancel?.();
    handle.removeEventListener("pointerdown", down);
    handle.removeEventListener("click", click, true);
  };
}
