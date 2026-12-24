import type Board from "../Board";
import { MIN_ZOOM, MAX_ZOOM } from "../constants/viewport";
import { ViewPortTransforms } from "../transforms/ViewPortTransforms";
import { HAND_TOOL_ID, SELECT_TOOL_ID } from "../constants/tools";

type TouchPoint = [number, number];
export function moveTouches(
  board: Board,
  touches: Map<number, TouchPoint>,
  id: number,
  point: TouchPoint
) {
  const before = [...touches.values()];
  touches.set(id, point);
  const after = [...touches.values()];
  const center = ([a, b = a]: TouchPoint[]): TouchPoint => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const distance = ([a, b]: TouchPoint[]) => Math.max(1, Math.hypot(b[0] - a[0], b[1] - a[1]));
  const [x, y] = center(before),
    [u, v] = center(after);
  if (before.length === 2)
    ViewPortTransforms.updateZoom(
      board,
      Math.max(
        MIN_ZOOM,
        Math.min(MAX_ZOOM, (board.viewPort.zoom * distance(after)) / distance(before))
      ),
      [x, y]
    );
  const camera = board.viewPort;
  ViewPortTransforms.moveViewPort(
    board,
    camera.minX + (x - u) / camera.zoom,
    camera.minY + (y - v) / camera.zoom
  );
}

// 普通画布与笔盒共用缩放中心。第一指选取对象时仍交给原有交互，第二指只接管导航。
export function installTouchNavigation(board: Board, root: HTMLElement) {
  const touches = new Map<number, TouchPoint>();
  let navigating = false;
  const pos = (event: PointerEvent): TouchPoint => {
    const rect = root.getBoundingClientRect();
    return [event.clientX - rect.left, event.clientY - rect.top];
  };
  const down = (event: PointerEvent) => {
    if (
      event.pointerType !== "touch" ||
      touches.size >= 2 ||
      !(event.target instanceof Element) ||
      !event.target.closest("[data-whiteboard-stage]") ||
      event.target.closest("button,input,textarea,[contenteditable=true]")
    )
      return;
    if (!board.readonly && board.activeTool !== HAND_TOOL_ID && board.activeTool !== SELECT_TOOL_ID)
      return;
    touches.set(event.pointerId, pos(event));
    if (!navigating && !board.readonly && board.activeTool !== HAND_TOOL_ID && touches.size < 2)
      return;
    if (!navigating) {
      board.interactions.cancel();
      navigating = true;
    }
    for (const id of touches.keys()) if (!root.hasPointerCapture(id)) root.setPointerCapture(id);
    event.stopPropagation();
    event.preventDefault();
  };
  const move = (event: PointerEvent) => {
    if (!touches.has(event.pointerId)) return;
    if (!navigating) {
      touches.set(event.pointerId, pos(event));
      return;
    }
    moveTouches(board, touches, event.pointerId, pos(event));
    event.stopPropagation();
    event.preventDefault();
  };
  const end = (event: PointerEvent) => {
    if (!touches.delete(event.pointerId) || !navigating) return;
    if (touches.size === 0) navigating = false;
    event.stopPropagation();
  };
  const clear = () => {
    touches.clear();
    navigating = false;
  };
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  root.addEventListener("pointerdown", down, options);
  root.addEventListener("pointermove", move, options);
  root.addEventListener("pointerup", end, options);
  root.addEventListener("pointercancel", end, options);
  window.addEventListener("blur", clear, options);
  return () => controller.abort();
}
