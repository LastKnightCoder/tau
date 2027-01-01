import { debounce } from "lodash";
import type Board from "../Board";
import type { BoardElement, ViewPort, ViewportMemory } from "../types";
import { FIT_VIEW_PADDING } from "../constants";
import { ViewPortTransforms } from "../transforms";
import ViewportUtil from "./ViewportUtil";

function hasVisibleContent(board: Board, viewport: ViewPort) {
  const visible = (element: BoardElement): boolean => {
    if (element.hidden === true) return false;
    // 导图的整棵子树包围盒可能包含大片空白，只算未折叠的节点。
    if (element.type === "mind-node") {
      const { x, y, width, height } = element;
      return (
        ViewportUtil.isRectInViewport({ x, y, width, height }, viewport, 0) ||
        board.capabilityService.getVisibleChildren(element, element.children ?? []).some(visible)
      );
    }
    return board.presentationManager.isElementInViewport(element, viewport);
  };
  return board.children.some(visible);
}

function restoreViewport(board: Board, container: HTMLDivElement, memory: ViewportMemory) {
  const saved = memory.read();
  const zoom = saved?.zoom ?? 1;
  const width = container.clientWidth / zoom;
  const height = container.clientHeight / zoom;
  const viewport = {
    minX: saved ? saved.centerX - width / 2 : 0,
    minY: saved ? saved.centerY - height / 2 : 0,
    width,
    height,
    zoom,
  };
  const fit =
    board.children.length > 0 && !hasVisibleContent(board, viewport)
      ? ViewPortTransforms.getFitViewport(board, FIT_VIEW_PADDING)
      : null;
  board.apply(
    { type: "set_viewport", properties: board.viewPort, newProperties: fit ?? viewport },
    false
  );
}

export function observeViewport(board: Board, container: HTMLDivElement, memory?: ViewportMemory) {
  let restored = false;
  const save = debounce(({ minX, minY, width, height, zoom }: ViewPort) => {
    memory?.write({ centerX: minX + width / 2, centerY: minY + height / 2, zoom });
  }, 300);
  const remember = (viewport: ViewPort) => {
    if (!board.presentationManager.isPresentationMode && viewport.width > 0 && viewport.height > 0)
      save(viewport);
  };
  const resize = () => {
    board.invalidateContainerRect();
    if (memory && (!container.clientWidth || !container.clientHeight)) return;
    if (memory && !restored) {
      if (!board.presentationManager.isPresentationMode) restoreViewport(board, container, memory);
      restored = true;
      board.on("viewport:change", remember);
      return;
    }
    // 首次观察也会收到尺寸通知，不让只读预览或另一个窗口覆盖刚恢复的视角。
    const { width, height, zoom } = board.viewPort;
    if (
      memory &&
      Math.round(width * zoom) === container.clientWidth &&
      Math.round(height * zoom) === container.clientHeight
    )
      return;
    ViewPortTransforms.onContainerResize(board, memory?.resizeAnchor);
  };
  const observer = new ResizeObserver(resize);
  observer.observe(container);
  if (memory) {
    resize();
    window.addEventListener("pagehide", save.flush);
  }
  return () => {
    observer.disconnect();
    if (memory) {
      board.off("viewport:change", remember);
      window.removeEventListener("pagehide", save.flush);
      save.flush();
    }
  };
}
