import type Board from "../Board";
import { BoardUtil, PointUtil, expandSelectionByGroup, isLockedOnBoard } from "../utils";
import { MIN_ZOOM, MAX_ZOOM } from "../constants/viewport";
import { ViewPortTransforms } from "../transforms/ViewPortTransforms";
import { HAND_TOOL_ID, SELECT_TOOL_ID } from "../constants/tools";

type TouchPoint = [number, number];
const distance = (a: TouchPoint, b: TouchPoint) =>
  Math.max(1, Math.hypot(b[0] - a[0], b[1] - a[1]));

export function createTouchNavigation(board: Board) {
  const touches = new Map<number, TouchPoint>();
  let zoomPerPixel = 0;

  function startTouch(id: number, point: TouchPoint) {
    touches.set(id, point);
    if (touches.size === 2) {
      const [a, b] = touches.values();
      // 两指平移分两次到达，不能让中途的倍率限幅改变捏合基准。
      zoomPerPixel = board.viewPort.zoom / distance(a, b);
    }
  }

  function moveTouch(id: number, point: TouchPoint) {
    const before = touches.get(id);
    if (!before) return;
    const dx = before[0] - point[0],
      dy = before[1] - point[1];
    if (!dx && !dy) return;
    touches.set(id, point);
    if (touches.size === 2) {
      const [a, b] = touches.values();
      const x = (a[0] + b[0]) / 2,
        y = (a[1] + b[1]) / 2;
      ViewPortTransforms.updateZoom(
        board,
        Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoomPerPixel * distance(a, b))),
        [x + dx / 2, y + dy / 2],
        [x, y]
      );
      return;
    }
    const { minX, minY, zoom } = board.viewPort;
    ViewPortTransforms.moveViewPort(board, minX + dx / zoom, minY + dy / zoom);
  }
  return { touches, startTouch, moveTouch };
}

// 普通画布与笔盒共用缩放中心。第一指选取对象时仍交给原有交互，第二指只接管导航。
export function installTouchNavigation(board: Board, root: HTMLElement) {
  const { touches, startTouch, moveTouch } = createTouchNavigation(board);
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
  const clear = () => {
    touches.clear();
    tap = undefined;
    last = undefined;
    navigating = false;
  };
  const down = (event: PointerEvent) => {
    edit = undefined;
    if (event.pointerType !== "touch") return;
    // 上一轮的触点可能随卡片卸载而丢失结束通知，新的主触点已经属于下一轮。
    if (event.isPrimary && touches.size) clear();
    if (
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
    startTouch(event.pointerId, pos(event));
    if (
      !navigating &&
      !board.readonly &&
      board.activeTool === SELECT_TOOL_ID &&
      touches.size === 1
    ) {
      // 选中时保留边框手柄和多选框，空白处的第一指才接管平移。
      if (
        board.additiveSelection ||
        board.selection.selectedElements.length ||
        board.isEditingElements.length
      )
        return;
      board.invalidateContainerRect();
      const point = PointUtil.screenToViewPort(board, event.clientX, event.clientY);
      if (!point || BoardUtil.getHitElements(board, point.x, point.y).length) return;
    }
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
    moveTouch(event.pointerId, point);
    event.stopPropagation();
    event.preventDefault();
  };
  const end = (event: PointerEvent) => {
    const previous = touches.get(event.pointerId);
    if (!previous) return;
    if (navigating && event.type === "pointerup") {
      // 快速划动可能没有中间移动事件，最后一段也要按抬手坐标结算。
      const point = pos(event);
      if (
        (point[0] !== previous[0] || point[1] !== previous[1]) &&
        (!tap || Math.hypot(point[0] - tap[0], point[1] - tap[1]) > 6)
      ) {
        tap = undefined;
        last = undefined;
        moveTouch(event.pointerId, point);
      }
    }
    touches.delete(event.pointerId);
    if (tap && event.type === "pointerup") pick(event);
    tap = undefined;
    if (!navigating) return;
    if (touches.size === 0) navigating = false;
    event.stopPropagation();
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
