import type Board from "../Board";
import { BoardUtil, PointUtil, expandSelectionByGroup, isLockedOnBoard } from "../utils";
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
  let tap: TouchPoint | undefined;
  let last: { id: string; time: number } | undefined;
  let edit: string | undefined;
  function pick(event: PointerEvent) {
    if (board.readonly || board.additiveSelection || board.isEditingElements.length) return;
    const point = PointUtil.screenToViewPort(board, event.clientX, event.clientY);
    if (!point) return;
    const hit = BoardUtil.getHitElements(board, point.x, point.y).at(-1);
    const previous = last;
    last = hit ? { id: hit.id, time: event.timeStamp } : undefined;
    if (!hit) return;
    if (board.activeTool === HAND_TOOL_ID) {
      board.setActiveTool(SELECT_TOOL_ID);
      board.extensions?.api.select(expandSelectionByGroup(board, [hit]).map(e => e.id));
    }
    if (
      previous?.id === hit.id &&
      event.timeStamp - previous.time < 360 &&
      (hit.type === "richtext" || hit.type === "geometry") &&
      !isLockedOnBoard(board, hit)
    ) {
      last = undefined;
      edit = hit.id;
    }
  }
  const pos = (event: PointerEvent): TouchPoint => {
    const rect = root.getBoundingClientRect();
    return [event.clientX - rect.left, event.clientY - rect.top];
  };
  const down = (event: PointerEvent) => {
    edit = undefined;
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
    tap = touches.size === 0 ? pos(event) : undefined;
    if (!tap) last = undefined;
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
    const point = pos(event);
    if (tap && Math.hypot(point[0] - tap[0], point[1] - tap[1]) > 6) {
      tap = undefined;
      last = undefined;
    }
    if (!navigating) {
      touches.set(event.pointerId, point);
      return;
    }
    moveTouches(board, touches, event.pointerId, point);
    event.stopPropagation();
    event.preventDefault();
  };
  const end = (event: PointerEvent) => {
    if (!touches.delete(event.pointerId)) return;
    if (tap && event.type === "pointerup") pick(event);
    tap = undefined;
    if (!navigating) return;
    if (touches.size === 0) navigating = false;
    event.stopPropagation();
  };
  const clear = () => {
    touches.clear();
    tap = undefined;
    last = undefined;
    navigating = false;
  };
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  root.addEventListener("pointerdown", down, options);
  root.addEventListener("pointermove", move, options);
  root.addEventListener("pointerup", end, options);
  root.addEventListener("pointercancel", end, options);
  // 等选区在 pointerup 结算后，仍在同一次手势的 click 内唤起软键盘。
  root.addEventListener(
    "click",
    event => {
      const id = edit;
      edit = undefined;
      const selected = board.selection.selectedElements;
      if (
        !id ||
        selected.length !== 1 ||
        selected[0].id !== id ||
        !board.captureSubmission(selected[0])()
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      board.emit("internal:edit-text", id);
    },
    options
  );
  root.addEventListener(
    "contextmenu",
    e => {
      if (e instanceof PointerEvent && e.pointerType === "touch" && touches.size) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    options
  );
  window.addEventListener("blur", clear, options);
  return () => controller.abort();
}
