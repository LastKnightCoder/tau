import { isEditableTarget } from "@tau/ui";
import { allowsElementInteraction } from "../../constants/tools";
import type Board from "../../Board";
import { BoardElement } from "../../types";
import {
  BoardUtil,
  PointUtil,
  collectGroupMembers,
  expandSelectionByGroup,
  getElementGroupId,
  isLockedOnBoard,
  isPointInAnySelectedGroupBounds,
} from "../../utils";
import { SelectTransforms, ViewPortTransforms } from "../../transforms";
import type { InteractionState } from "../InteractionState";
import { DraggingState } from "./DraggingState";

const EDGE_ZONE_PX = 40;
const MAX_PAN_PX_PER_SECOND = 800;

function edgeSpeed(position: number, size: number) {
  if (!(size > 0)) return 0;
  const zone = Math.min(EDGE_ZONE_PX, size / 2);
  const distance = Math.min(position, size - position);
  if (distance >= zone) return 0;
  const intensity = 1 - Math.max(0, distance) / zone;
  return (position < zone ? -1 : 1) * intensity ** 2 * MAX_PAN_PX_PER_SECOND;
}

/**
 * 点选/框选手势（原 SelectPlugin 的指针部分）。
 * 一个复合手势状态：pointerdown 记录命中并更新选区；移动超过阈值后按命中情况
 * 分流为框选（未命中）或拖拽（命中，由内嵌的 DraggingState 阶段执行）；
 * 容器 pointerup 提交拖拽，document pointerup 收尾点选/框选。
 *
 * 拖拽阶段的仲裁必须发生在选区更新之后（原 MovePlugin 注册在 SelectPlugin 之后），
 * 该顺序由 attachDrag 在 tryStart 内部保证，不再依赖插件注册顺序。
 */
export class SelectingState implements InteractionState {
  readonly name = "selecting";
  isFinished = false;

  private startPoint: { x: number; y: number } | null = null;
  private hitElements: BoardElement[] | null = null;
  private hitSelectedGroupBounds = false;
  /** 按下处最上层是锁定元素：按空白处框选，松手时没移动才选中它 */
  private lockedHit: BoardElement | null = null;
  private moved = false;
  private readonly initialIds = new Set<string>();
  private panFrame: number | null = null;
  private panPointer: { clientX: number; clientY: number } | null = null;
  /** 命中元素时的拖拽阶段，容器 pointerup 提交后清空 */
  private drag: DraggingState | null = null;

  private constructor() {}

  /** pointerdown 仲裁（原 SelectPlugin.onPointerDown） */
  static tryStart(board: Board, e: PointerEvent): SelectingState | null {
    if (
      !allowsElementInteraction(board.activeTool) ||
      board.presentationManager.isPresentationMode ||
      board.presentationManager.isCreatingSequence
    ) {
      return null;
    }

    // 如果按下的是右键
    if (e.button === 2) {
      return null;
    }

    const startPoint = PointUtil.screenToViewPort(board, e.clientX, e.clientY);
    if (!startPoint) return null;

    const state = new SelectingState();
    state.hitElements = BoardUtil.getHitElements(board, startPoint.x, startPoint.y);
    const topHit = state.hitElements[state.hitElements.length - 1];
    // 点到组外（或空白处）时退出已进入的组
    if (board.enteredGroupId && topHit?.groupId !== board.enteredGroupId)
      board.enteredGroupId = null;
    if (topHit && isLockedOnBoard(board, topHit)) {
      state.lockedHit = topHit;
      state.hitElements = [];
    }
    state.startPoint = startPoint;
    const selectedElements = expandSelectionByGroup(board, board.selection.selectedElements);
    const isHitSelectedGroupBounds =
      !board.enteredGroupId &&
      !state.lockedHit &&
      state.hitElements.length === 0 &&
      isPointInAnySelectedGroupBounds(board, selectedElements, startPoint.x, startPoint.y);
    state.hitSelectedGroupBounds = isHitSelectedGroupBounds;
    if (
      (e.shiftKey || board.additiveSelection) &&
      !state.hitElements.length &&
      !isHitSelectedGroupBounds
    ) {
      for (const element of selectedElements) state.initialIds.add(element.id);
    }

    // 阻止原生 mousedown 把焦点从画布转移到 SVG portal 宿主（点击锁定元素/多选/框选不经过 DraggingState）
    if (!isEditablePointerTarget(e.target)) {
      e.preventDefault();
    }

    SelectTransforms.updateSelectArea(
      board,
      {
        selectedElements:
          state.hitElements.length || isHitSelectedGroupBounds || state.initialIds.size
            ? selectedElements
            : [],
      },
      true
    );
    return state;
  }

  /** 挂接拖拽阶段；null 表示本次按下不构成拖拽（多选点击等） */
  attachDrag(drag: DraggingState | null): void {
    this.drag = drag;
  }

  onKeyDown(event: KeyboardEvent, board: Board): boolean {
    return this.drag?.onKeyDown(event, board) ?? false;
  }

  onExit(board: Board): void {
    this.stopEdgePan();
    this.drag?.onExit(board);
    this.drag = null;
    if (!this.isFinished && board.selection.selectArea) {
      SelectTransforms.updateSelectArea(board, {
        selectArea: null,
        selectedElements: board.selection.selectedElements,
      });
    }
  }

  onPointerMove(e: PointerEvent, board: Board) {
    this.updateBoxSelection(e, board);
    // 拖拽阶段独立于框选执行（原 MovePlugin.onPointerMove 在 SelectPlugin 之后广播）
    this.drag?.onPointerMove(e, board);
  }

  /** 容器 pointerup：提交拖拽阶段（原 MovePlugin.onPointerUp） */
  onPointerUp(e: PointerEvent, board: Board) {
    const drag = this.drag;
    if (!drag) return;
    try {
      drag.onPointerUp(e, board);
    } finally {
      // 单击也可能已启动画框显示位移，不能丢下定时器和提交回调。
      this.drag = null;
      drag.onExit(board);
    }
  }

  /** document pointerup：点选/多选切换/框选收尾（原 SelectPlugin.onGlobalPointerUp） */
  onGlobalPointerUp(e: PointerEvent, board: Board) {
    if (!this.startPoint) return;

    let selectedElements: BoardElement[] = board.selection.selectedElements;

    const isMultiSelect = board.additiveSelection || e.ctrlKey || e.metaKey;
    const hitElements = this.lockedHit && !this.moved ? [this.lockedHit] : this.hitElements;

    if (!this.hitSelectedGroupBounds && !this.moved && hitElements && hitElements.length > 0) {
      const clickedElement = hitElements[hitElements.length - 1];

      if (isMultiSelect) {
        // 多选模式下，如果点击的元素已经在选中列表中，则移除它；否则添加它
        const clickedGroupId = getElementGroupId(clickedElement);
        if (clickedGroupId && clickedGroupId !== board.enteredGroupId) {
          const groupMembers = collectGroupMembers(board, clickedGroupId);
          const selectedIds = new Set(selectedElements.map(el => el.id));
          const isFullGroupSelected = groupMembers.every(member => selectedIds.has(member.id));

          if (isFullGroupSelected) {
            const groupMemberIds = new Set(groupMembers.map(el => el.id));
            selectedElements = selectedElements.filter(el => !groupMemberIds.has(el.id));
          } else {
            const merged = new Map<string, BoardElement>();
            selectedElements.forEach(el => merged.set(el.id, el));
            groupMembers.forEach(el => merged.set(el.id, el));
            selectedElements = Array.from(merged.values());
          }
        } else {
          const existingIndex = selectedElements.findIndex(el => el.id === clickedElement.id);

          if (existingIndex >= 0) {
            selectedElements = [
              ...selectedElements.slice(0, existingIndex),
              ...selectedElements.slice(existingIndex + 1),
            ];
          } else {
            selectedElements = [...selectedElements, clickedElement];
          }
        }
      } else {
        // 非多选模式，只选中当前点击的元素
        selectedElements = expandSelectionByGroup(board, [clickedElement]);
      }
    }

    selectedElements = expandSelectionByGroup(board, selectedElements);
    if (this.moved && !this.hitElements?.length && !this.hitSelectedGroupBounds)
      selectedElements = this.filterBoxSelection(board, selectedElements);

    // 确保选择区域被清除
    SelectTransforms.updateSelectArea(board, {
      selectArea: null,
      selectedElements,
    });

    board.snap.end();

    this.isFinished = true;
  }

  /**
   * 框选更新（原 SelectPlugin.onPointerMove）：
   * 命中元素或选中分组边界时让位（由拖拽阶段负责移动）。
   */
  private updateBoxSelection(e: PointerEvent, board: Board) {
    if (!this.startPoint) return;

    const endPoint = PointUtil.screenToViewPort(board, e.clientX, e.clientY);
    if (!endPoint) {
      return;
    }

    if (
      !this.moved &&
      Math.hypot(endPoint.x - this.startPoint.x, endPoint.y - this.startPoint.y) > 5
    ) {
      this.moved = true;
    }

    if ((this.hitElements && this.hitElements.length > 0) || this.hitSelectedGroupBounds) return;

    this.applyBoxSelection(board, endPoint);
    if (this.moved) this.updateEdgePan(board, e);
  }

  private applyBoxSelection(board: Board, endPoint: { x: number; y: number }) {
    if (!this.startPoint) return;
    const selectArea = {
      anchor: this.startPoint,
      focus: endPoint,
    };

    const hits = BoardUtil.getElementsInSelectArea(board, selectArea);
    // 仅分组需要在扩展前排除锁定成员，避免命中锁定元素时带出整组。
    const grouped = hits.some(element => getElementGroupId(element));
    const selectedElements = grouped
      ? hits.filter(element => !isLockedOnBoard(board, element))
      : hits;

    // 每帧从按下时的选区合并，缩小选框时移除本次划过但已离开的元素。
    const combined = this.initialIds.size
      ? [
          ...board.selection.selectedElements.filter(element => this.initialIds.has(element.id)),
          ...selectedElements,
        ]
      : selectedElements;

    SelectTransforms.updateSelectArea(board, {
      selectArea,
      selectedElements: this.filterBoxSelection(
        board,
        grouped || this.initialIds.size ? expandSelectionByGroup(board, combined) : combined
      ),
    });
  }

  private filterBoxSelection(board: Board, elements: BoardElement[]) {
    return elements.filter(
      element => this.initialIds.has(element.id) || !isLockedOnBoard(board, element)
    );
  }

  private stopEdgePan() {
    if (this.panFrame !== null) cancelAnimationFrame(this.panFrame);
    this.panFrame = null;
    this.panPointer = null;
  }

  private updateEdgePan(board: Board, { clientX, clientY }: PointerEvent) {
    this.panPointer = { clientX, clientY };
    if (this.panFrame !== null) return;

    let previous = performance.now();
    const tick = (now: number) => {
      const pointer = this.panPointer;
      const rect = board.getContainerRect();
      if (!pointer || !rect || !board.selection.selectArea) return this.stopEdgePan();
      const vx = edgeSpeed(pointer.clientX - rect.x, rect.width);
      const vy = edgeSpeed(pointer.clientY - rect.y, rect.height);
      if (!vx && !vy) return this.stopEdgePan();

      // 限制卡顿后的单帧位移，按屏幕像素计速以保持不同缩放下的手感一致。
      const { minX, minY, zoom } = board.viewPort;
      const step = Math.min(50, Math.max(0, now - previous)) / 1000 / zoom;
      previous = now;
      this.panFrame = requestAnimationFrame(tick);
      if (!step) return;
      ViewPortTransforms.moveViewPort(board, minX + vx * step, minY + vy * step);
      const focus = PointUtil.screenToViewPort(board, pointer.clientX, pointer.clientY);
      if (!focus || !this.panPointer) return;
      this.applyBoxSelection(board, focus);
    };
    tick(previous);
  }
}

const isEditablePointerTarget = (target: EventTarget | null): boolean => {
  if (isEditableTarget(target)) return true;
  const element =
    target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  return Boolean(
    element?.closest(
      '[contenteditable="true"], [contenteditable="plaintext-only"], input, textarea, select'
    )
  );
};
