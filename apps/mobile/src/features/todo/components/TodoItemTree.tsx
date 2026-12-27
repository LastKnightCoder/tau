import { useTodoI18n } from "../i18n";
import { CalendarDays, Clock, CornerDownRight, MoreHorizontal, RefreshCw } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useVirtualizer } from "@tanstack/react-virtual";
import type {
  PointerEvent as ReactPointerEvent,
  RefObject,
  TouchEvent as ReactTouchEvent,
} from "react";
import type { MoveAndReorderTodoItemPayload, TodoItem, TodoRecurrenceDay } from "../../../types";
import { TodoCheck } from "../TodoCheck";
import { isItemCompletedToday } from "../toggleComplete";
import { PriorityBadge, TodoTagPill } from "./TodoPriorityBadge";
import {
  buildDragDisplayRows,
  buildSlotOffsets,
  buildTreeDropPayload,
  buildTreeRows,
  prepareTreeDragSession,
  resolveAutoScrollSpeed,
  resolveTreeInsertIndex,
  resolveTreeTargetDepth,
  type DragDisplayRow,
  type TreeCompletionLookup,
  type TreeDragSession,
} from "./todoDragModel";

const LONG_PRESS_MS = 250;
const TAP_GUARD_MS = 140;
const DRAG_START_DISTANCE_PX = 8;
const ROW_ESTIMATE_PX = 68;
const OVERSCAN_COUNT = 8;
const DEPTH_INDENT_PX = 18;
const AUTO_SCROLL_EDGE_PX = 72;
const AUTO_SCROLL_MAX_SPEED_PX = 15;

type TodoItemTreeProps = {
  items: TodoItem[];
  allItems?: TodoItem[];
  todayCompletions?: Record<number, TodoRecurrenceDay | null>;
  activeTags?: string[];
  scrollContainerRef?: RefObject<HTMLDivElement | null>;
  isVisible?: boolean;
  onOpenDetail: (item: TodoItem) => void;
  onToggleComplete: (item: TodoItem, isCompleted: boolean) => void;
  onOpenActions: (item: TodoItem) => void;
  onMoveAndReorder?: (payload: MoveAndReorderTodoItemPayload) => Promise<void>;
  enableDragSort?: boolean;
  selectedIds?: ReadonlySet<number>;
  selectionMode?: boolean;
  onToggleSelection?: (item: TodoItem) => void;
};

type DragRect = {
  left: number;
  top: number;
  width: number;
  height: number;
};

type DragViewState = {
  session: TreeDragSession;
  insertIndex: number;
  targetDepth: number;
  startRect: DragRect;
  initialOffset: { x: number; y: number };
};

type ActiveDragRuntime = {
  mode: "touch" | "pointer";
  pointerId: number | null;
  session: TreeDragSession;
  remainingHeights: number[];
  slotOffsets: number[];
  initialTop: number;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  startScrollTop: number;
  startRect: DragRect;
  insertIndex: number;
  targetDepth: number;
  autoScrollFrame: number | null;
  autoScrollSpeed: number;
};

type TodoItemRowProps = {
  item: TodoItem;
  depth: number;
  isLastRow: boolean;
  selectionMode?: boolean;
  selected?: boolean;
  onToggleSelection?: (item: TodoItem) => void;
  isCompleted: boolean;
  isTodaySkipped: boolean;
  activeTags?: string[];
  dragAllowed: boolean;
  onOpenDetail: (item: TodoItem) => void;
  onToggleComplete: (item: TodoItem, isCompleted: boolean) => void;
  onOpenActions: (item: TodoItem) => void;
  onRowTouchStart: (item: TodoItem, event: ReactTouchEvent<HTMLDivElement>) => void;
  onRowTouchMove: (event: ReactTouchEvent<HTMLDivElement>) => void;
  onRowTouchEnd: () => void;
  onRowPointerDown: (item: TodoItem, event: ReactPointerEvent<HTMLDivElement>) => void;
  onRowPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onRowPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => void;
  suppressTapRef: React.RefObject<boolean>;
};

function hapticTick(durationMs: number): void {
  try {
    navigator.vibrate?.(durationMs);
  } catch {
    // 部分 WebView 不支持震动接口，忽略即可
  }
}

function TypeIcon({ type, dimmed = false }: { type: TodoItem["type"]; dimmed?: boolean }) {
  const dimClass = dimmed ? "opacity-45" : "";
  if (type === "deadline") {
    return <Clock size={13} className={`text-warn shrink-0 ${dimClass}`} />;
  }
  if (type === "planned") {
    return <CalendarDays size={13} className={`text-info shrink-0 ${dimClass}`} />;
  }
  if (type === "recurring") {
    return <RefreshCw size={13} className={`text-ok shrink-0 ${dimClass}`} />;
  }
  return null;
}

function SubtaskGuideLines({ depth }: { depth: number }) {
  if (depth <= 0) return null;
  return (
    <>
      {Array.from({ length: depth }, (_, level) => (
        <span
          key={level}
          aria-hidden="true"
          style={{ left: `${16 + level * DEPTH_INDENT_PX + 7}px` }}
          className="bg-line-1 pointer-events-none absolute inset-y-2.5 w-px rounded-full"
        />
      ))}
    </>
  );
}

// 任务行：圆形勾选框 + 层级引导线 + 虚线分隔；无常驻拖拽把手，长按未完成行直接起拖。
const TodoItemRow = memo(function TodoItemRow({
  item,
  depth,
  isLastRow,
  selectionMode,
  selected,
  onToggleSelection,
  isCompleted,
  isTodaySkipped,
  activeTags,
  dragAllowed,
  onOpenDetail,
  onToggleComplete,
  onOpenActions,
  onRowTouchStart,
  onRowTouchMove,
  onRowTouchEnd,
  onRowPointerDown,
  onRowPointerMove,
  onRowPointerUp,
  suppressTapRef,
}: TodoItemRowProps) {
  const { t: translate, locale } = useTodoI18n();
  const isRecurring = item.type === "recurring";
  const isOverdue =
    !isCompleted &&
    !isRecurring &&
    item.dueAt != null &&
    Number.isFinite(item.dueAt) &&
    item.dueAt < Date.now();
  const tags = item.tags ?? [];
  const visibleTags = tags.slice(0, 2);
  const extraTagCount = tags.length - visibleTags.length;

  return (
    <div
      data-todo-row-id={item.id}
      style={{ WebkitTouchCallout: "none" }}
      onContextMenu={event => {
        if (dragAllowed && !isCompleted) {
          event.preventDefault();
        }
      }}
      onTouchStart={event => onRowTouchStart(item, event)}
      onTouchMove={onRowTouchMove}
      onTouchEnd={onRowTouchEnd}
      onTouchCancel={onRowTouchEnd}
      onPointerDown={event => onRowPointerDown(item, event)}
      onPointerMove={onRowPointerMove}
      onPointerUp={onRowPointerUp}
      onPointerCancel={onRowPointerUp}
      className={`relative select-none ${isLastRow ? "" : "border-line-1 border-b border-dashed"}`}
    >
      <SubtaskGuideLines depth={depth} />
      <div
        style={{ paddingLeft: `${16 + depth * DEPTH_INDENT_PX}px` }}
        className="active:bg-hover flex items-start gap-3 py-3.5 pr-3 transition-colors"
      >
        <div className="mt-0.5">
          <TodoCheck
            checked={selectionMode ? !!selected : isCompleted}
            recurring={isRecurring}
            overdue={isOverdue}
            aria-label={
              selectionMode
                ? translate("batch.toggleItem", { title: item.title })
                : isCompleted
                  ? translate("action.uncomplete")
                  : translate("action.complete")
            }
            onToggle={next =>
              selectionMode ? onToggleSelection?.(item) : onToggleComplete(item, next)
            }
          />
        </div>

        <button
          type="button"
          onClick={() => {
            if (suppressTapRef.current) {
              return;
            }
            if (selectionMode) onToggleSelection?.(item);
            else onOpenDetail(item);
          }}
          aria-pressed={selectionMode ? !!selected : undefined}
          className="min-w-0 flex-1 text-left"
        >
          <div className="flex items-center gap-1.5">
            <TypeIcon type={item.type} dimmed={isCompleted} />
            <span
              className={`line-clamp-1 text-[14px] ${
                isCompleted
                  ? "text-ink-3 decoration-ink-3/70 font-medium line-through"
                  : "text-ink-1 font-semibold"
              }`}
            >
              {item.title}
            </span>
            <PriorityBadge priority={item.priority} dimmed={isCompleted} />
          </div>
          {item.dueAt || isRecurring || visibleTags.length > 0 ? (
            <div
              className={`mt-1 flex flex-wrap items-center gap-1.5 ${
                item.type !== "normal" ? "pl-[19px]" : ""
              } ${isCompleted ? "opacity-75" : ""}`}
            >
              {item.dueAt ? (
                <span
                  className={`text-[10.5px] tabular-nums ${
                    isOverdue ? "text-danger font-semibold" : "text-ink-3"
                  }`}
                >
                  {new Date(item.dueAt).toLocaleString(locale)}
                </span>
              ) : null}
              {isRecurring && isCompleted ? (
                <span className="text-ok text-[10.5px] font-semibold">
                  {translate("recurrence.todayDone")}
                </span>
              ) : isRecurring && isTodaySkipped ? (
                <span className="text-warn text-[10.5px] font-semibold">
                  {translate("recurrence.skipped")}
                </span>
              ) : null}
              {visibleTags.map(tag => (
                <TodoTagPill key={tag} tag={tag} active={activeTags?.includes(tag)} />
              ))}
              {extraTagCount > 0 ? (
                <span className="text-ink-3 text-[10.5px] font-semibold">+{extraTagCount}</span>
              ) : null}
            </div>
          ) : null}
        </button>

        {!selectionMode ? (
          <button
            data-no-drag="true"
            type="button"
            onClick={() => {
              if (suppressTapRef.current) {
                return;
              }
              onOpenActions(item);
            }}
            className="text-ink-3 active:bg-hover -mr-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
            aria-label={translate("action.taskActions")}
          >
            <MoreHorizontal size={16} aria-hidden="true" />
          </button>
        ) : null}
      </div>
    </div>
  );
});

function TodoDropPlaceholder({
  height,
  depth,
  isLastRow,
}: {
  height: number;
  depth: number;
  isLastRow: boolean;
}) {
  return (
    <div
      data-todo-drop-placeholder="true"
      data-drop-depth={depth}
      style={{
        height: `${height}px`,
        paddingLeft: `${12 + depth * DEPTH_INDENT_PX}px`,
      }}
      className={`relative flex items-center gap-1.5 py-1.5 pr-3 transition-[padding-left] duration-150 ease-out ${
        isLastRow ? "" : "border-line-1 border-b border-dashed"
      }`}
    >
      <SubtaskGuideLines depth={depth} />
      {depth > 0 ? (
        <CornerDownRight size={13} className="text-accent shrink-0" aria-hidden="true" />
      ) : null}
      <div className="border-accent/55 bg-accent-soft/55 h-full min-h-[38px] flex-1 rounded-[13px] border-[1.5px] border-dashed transition-all duration-150" />
    </div>
  );
}

function TodoDragGhostCard({
  dragView,
  isCompleted,
  ghostRef,
}: {
  dragView: DragViewState;
  isCompleted: boolean;
  ghostRef: RefObject<HTMLDivElement | null>;
}) {
  const { item } = dragView.session.draggedRow;
  const { subtreeChildCount } = dragView.session;
  const { targetDepth, startRect, initialOffset } = dragView;
  const isRecurring = item.type === "recurring";
  const isOverdue =
    !isCompleted &&
    !isRecurring &&
    item.dueAt != null &&
    Number.isFinite(item.dueAt) &&
    item.dueAt < Date.now();

  if (typeof document === "undefined") {
    return null;
  }

  return createPortal(
    <div
      ref={ghostRef}
      data-todo-drag-ghost="true"
      style={{
        position: "fixed",
        left: `${startRect.left}px`,
        top: `${startRect.top}px`,
        width: `${startRect.width}px`,
        transform: `translate3d(${initialOffset.x}px, ${initialOffset.y}px, 0) scale(1.018)`,
        zIndex: 90,
      }}
      className="bg-surface shadow-float ring-accent/40 pointer-events-none rounded-[16px] ring-1 will-change-transform select-none"
    >
      <div
        style={{ paddingLeft: `${14 + targetDepth * DEPTH_INDENT_PX}px` }}
        className="flex items-center gap-2.5 py-3.5 pr-4 transition-[padding-left] duration-150 ease-out"
      >
        {targetDepth > 0 ? (
          <CornerDownRight size={13} className="text-accent -mr-1 shrink-0" aria-hidden="true" />
        ) : null}
        <TodoCheck checked={isCompleted} recurring={isRecurring} overdue={isOverdue} />
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <TypeIcon type={item.type} dimmed={isCompleted} />
          <span
            className={`line-clamp-1 text-[14px] ${
              isCompleted
                ? "text-ink-3 decoration-ink-3/70 font-medium line-through"
                : "text-ink-1 font-semibold"
            }`}
          >
            {item.title}
          </span>
          <PriorityBadge priority={item.priority} dimmed={isCompleted} />
          {subtreeChildCount > 0 ? (
            <span className="bg-accent-soft text-accent-text shrink-0 rounded-full px-1.5 py-0.5 text-[10.5px] leading-none font-bold tabular-nums">
              +{subtreeChildCount}
            </span>
          ) : null}
        </div>
      </div>
    </div>,
    document.body
  );
}

export function TodoItemTree({
  items,
  allItems,
  todayCompletions,
  activeTags,
  scrollContainerRef,
  isVisible = true,
  onOpenDetail,
  onToggleComplete,
  onOpenActions,
  onMoveAndReorder,
  enableDragSort = true,
  selectedIds,
  selectionMode,
  onToggleSelection,
}: TodoItemTreeProps) {
  const { t: translate } = useTodoI18n();
  const sourceItems = allItems ?? items;

  // 上层常传内联回调：经 ref 转发为稳定引用，保证行级 memo 生效
  const onOpenDetailRef = useRef(onOpenDetail);
  onOpenDetailRef.current = onOpenDetail;
  const onToggleCompleteRef = useRef(onToggleComplete);
  onToggleCompleteRef.current = onToggleComplete;
  const onOpenActionsRef = useRef(onOpenActions);
  onOpenActionsRef.current = onOpenActions;

  const handleOpenDetail = useCallback((item: TodoItem) => {
    onOpenDetailRef.current(item);
  }, []);
  const handleToggleComplete = useCallback((item: TodoItem, isCompleted: boolean) => {
    onToggleCompleteRef.current(item, isCompleted);
  }, []);
  const handleOpenActions = useCallback((item: TodoItem) => {
    onOpenActionsRef.current(item);
  }, []);

  const completionLookup = useMemo<TreeCompletionLookup>(
    () => ({
      isCompleted: item => isItemCompletedToday(item, todayCompletions),
      completedAt: item =>
        item.type === "recurring"
          ? (todayCompletions?.[item.id]?.completedAt ?? null)
          : item.completedAt,
    }),
    [todayCompletions]
  );
  const completionLookupRef = useRef(completionLookup);
  completionLookupRef.current = completionLookup;

  const allRows = useMemo(
    () => buildTreeRows(sourceItems, completionLookup),
    [completionLookup, sourceItems]
  );
  const visibleIdSet = useMemo(() => new Set(items.map(item => item.id)), [items]);
  const baseVisibleRows = useMemo(
    () => allRows.filter(row => visibleIdSet.has(row.item.id)),
    [allRows, visibleIdSet]
  );
  const baseVisibleRowsRef = useRef(baseVisibleRows);
  baseVisibleRowsRef.current = baseVisibleRows;

  const [dragView, setDragView] = useState<DragViewState | null>(null);
  const [reordering, setReordering] = useState(false);
  const supportsPointerEvents = typeof window !== "undefined" && "PointerEvent" in window;

  const displayRows = useMemo<DragDisplayRow[]>(
    () =>
      dragView
        ? buildDragDisplayRows(dragView.session, dragView.insertIndex, dragView.targetDepth)
        : baseVisibleRows,
    [baseVisibleRows, dragView]
  );

  const draggedPlaceholderHeight = dragView?.startRect.height ?? ROW_ESTIMATE_PX;
  const rowVirtualizer = useVirtualizer({
    enabled: isVisible,
    count: displayRows.length,
    getScrollElement: () => scrollContainerRef?.current ?? null,
    estimateSize: index =>
      displayRows[index]?.isPlaceholder ? draggedPlaceholderHeight : ROW_ESTIMATE_PX,
    overscan: OVERSCAN_COUNT,
    getItemKey: index => displayRows[index]?.item.id ?? index,
  });
  const virtualRows = rowVirtualizer.getVirtualItems();

  const treeContainerRef = useRef<HTMLDivElement | null>(null);
  const ghostElRef = useRef<HTMLDivElement | null>(null);
  const rowHeightByIdRef = useRef<Map<number, number>>(new Map());
  const activeDragRef = useRef<ActiveDragRuntime | null>(null);

  const longPressTimerRef = useRef<number | null>(null);
  const pressStartRef = useRef<{ x: number; y: number } | null>(null);
  const pressLatestRef = useRef<{ x: number; y: number } | null>(null);
  const pressItemIdRef = useRef<number | null>(null);
  const pressPointerIdRef = useRef<number | null>(null);
  const dragAllowed = enableDragSort && !reordering && !selectionMode;
  const dragEnabledRef = useRef(dragAllowed);
  dragEnabledRef.current = dragAllowed;
  const suppressTapRef = useRef(false);
  const suppressTapTimerRef = useRef<number | null>(null);

  const onMoveAndReorderRef = useRef(onMoveAndReorder);
  onMoveAndReorderRef.current = onMoveAndReorder;
  const sourceItemsRef = useRef(sourceItems);
  sourceItemsRef.current = sourceItems;

  useEffect(() => {
    if (!isVisible) {
      return;
    }
    const scrollElement = scrollContainerRef?.current ?? null;
    const rafId = window.requestAnimationFrame(() => {
      rowVirtualizer.measure();
      if (scrollElement) {
        rowVirtualizer.scrollToOffset(scrollElement.scrollTop);
      }
    });
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [isVisible, rowVirtualizer, scrollContainerRef, displayRows.length]);

  // 预先在列表容器挂载非被动 touchmove 监听：触摸起手时浏览器即保留 JS 拦截权，
  // 250ms 前不调 preventDefault 保证快速滑动正常滚动，250ms 长按触发后即可无缝接管手势不触发 touchcancel。
  const hasVisibleRows = baseVisibleRows.length > 0;
  useEffect(() => {
    const container = treeContainerRef.current;
    if (!container || !hasVisibleRows) return;
    const guardTouchScroll = (event: TouchEvent) => {
      if (activeDragRef.current?.mode === "touch") {
        event.preventDefault();
      }
    };
    container.addEventListener("touchmove", guardTouchScroll, { passive: false });
    return () => {
      container.removeEventListener("touchmove", guardTouchScroll);
    };
  }, [hasVisibleRows]);

  const clearLongPressTimer = useCallback(() => {
    if (longPressTimerRef.current != null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    pressStartRef.current = null;
    pressLatestRef.current = null;
    pressItemIdRef.current = null;
    pressPointerIdRef.current = null;
  }, []);

  const armTapGuard = useCallback(() => {
    suppressTapRef.current = true;
    if (suppressTapTimerRef.current != null) {
      window.clearTimeout(suppressTapTimerRef.current);
    }
    suppressTapTimerRef.current = window.setTimeout(() => {
      suppressTapRef.current = false;
      suppressTapTimerRef.current = null;
    }, TAP_GUARD_MS);
  }, []);

  const stopAutoScroll = useCallback(() => {
    const active = activeDragRef.current;
    if (active && active.autoScrollFrame != null) {
      window.cancelAnimationFrame(active.autoScrollFrame);
      active.autoScrollFrame = null;
      active.autoScrollSpeed = 0;
    }
  }, []);

  const syncDragPosition = useCallback(
    (clientX: number, clientY: number) => {
      const active = activeDragRef.current;
      if (!active) return;

      active.lastX = clientX;
      active.lastY = clientY;
      const rawDx = clientX - active.startX;
      const rawDy = clientY - active.startY;
      const dampedDx = Math.max(-18, Math.min(24, rawDx * 0.28));

      if (ghostElRef.current) {
        ghostElRef.current.style.transform = `translate3d(${dampedDx}px, ${rawDy}px, 0) scale(1.018)`;
      }

      const currentScrollTop = scrollContainerRef?.current?.scrollTop ?? 0;
      const scrollDelta = currentScrollTop - active.startScrollTop;
      const draggedTop = active.initialTop + rawDy + scrollDelta;

      const nextInsertIndex = resolveTreeInsertIndex(
        active.remainingHeights,
        active.slotOffsets,
        draggedTop,
        active.insertIndex,
        active.session.maxInsertIndex
      );
      const { targetDepth: nextTargetDepth } = resolveTreeTargetDepth({
        remainingRows: active.session.remainingRows,
        insertIndex: nextInsertIndex,
        initialDepth: active.session.initialDepth,
        deltaX: rawDx,
        prevTargetDepth: active.targetDepth,
        lookup: completionLookupRef.current,
      });

      if (nextInsertIndex !== active.insertIndex || nextTargetDepth !== active.targetDepth) {
        active.insertIndex = nextInsertIndex;
        active.targetDepth = nextTargetDepth;
        hapticTick(6);
        setDragView(prev =>
          prev
            ? {
                ...prev,
                insertIndex: nextInsertIndex,
                targetDepth: nextTargetDepth,
              }
            : null
        );
      }
    },
    [scrollContainerRef]
  );

  const runAutoScrollLoop = useCallback(() => {
    const active = activeDragRef.current;
    if (!active) return;
    active.autoScrollFrame = null;

    const scrollEl = scrollContainerRef?.current ?? null;
    if (!scrollEl || active.autoScrollSpeed === 0) return;

    const maxScrollTop = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
    const before = scrollEl.scrollTop;
    const next = Math.max(0, Math.min(maxScrollTop, before + active.autoScrollSpeed));
    if (next !== before) {
      scrollEl.scrollTop = next;
      syncDragPosition(active.lastX, active.lastY);
    }
    if (activeDragRef.current && activeDragRef.current.autoScrollSpeed !== 0) {
      activeDragRef.current.autoScrollFrame = window.requestAnimationFrame(runAutoScrollLoop);
    }
  }, [scrollContainerRef, syncDragPosition]);

  const updateAutoScroll = useCallback(
    (clientY: number) => {
      const active = activeDragRef.current;
      const scrollEl = scrollContainerRef?.current ?? null;
      if (!active || !scrollEl) return;

      const viewport = scrollEl.getBoundingClientRect();
      active.autoScrollSpeed = resolveAutoScrollSpeed(
        clientY,
        viewport,
        AUTO_SCROLL_EDGE_PX,
        AUTO_SCROLL_MAX_SPEED_PX
      );
      if (active.autoScrollSpeed !== 0 && active.autoScrollFrame == null) {
        active.autoScrollFrame = window.requestAnimationFrame(runAutoScrollLoop);
      }
    },
    [runAutoScrollLoop, scrollContainerRef]
  );

  const snapshotMeasuredHeights = useCallback(() => {
    const container = treeContainerRef.current;
    if (!container) return;
    const nodes = container.querySelectorAll<HTMLElement>("[data-todo-row-id]");
    nodes.forEach(node => {
      const id = Number(node.dataset.todoRowId);
      const height = node.offsetHeight || node.getBoundingClientRect().height;
      if (Number.isFinite(id) && id > 0 && height > 0) {
        rowHeightByIdRef.current.set(id, height);
      }
    });
  }, []);

  const beginDragSession = useCallback(
    (args: {
      itemId: number;
      clientX: number;
      clientY: number;
      mode: "touch" | "pointer";
      pointerId: number | null;
    }) => {
      if (!dragEnabledRef.current || activeDragRef.current) {
        return;
      }
      snapshotMeasuredHeights();
      const rows = baseVisibleRowsRef.current;
      const session = prepareTreeDragSession(rows, args.itemId, completionLookupRef.current);
      if (!session) {
        return;
      }

      const container = treeContainerRef.current;
      const rowEl = container?.querySelector<HTMLElement>(`[data-todo-row-id="${args.itemId}"]`);
      const containerRect = container?.getBoundingClientRect();
      const rawRowRect = rowEl?.getBoundingClientRect();
      const measuredHeight =
        (rawRowRect && rawRowRect.height > 0 ? rawRowRect.height : undefined) ??
        rowHeightByIdRef.current.get(args.itemId) ??
        ROW_ESTIMATE_PX;
      const startRect: DragRect = {
        left: containerRect?.left ?? rawRowRect?.left ?? 16,
        top: rawRowRect?.top ?? args.clientY - measuredHeight / 2,
        width: containerRect?.width ?? rawRowRect?.width ?? 320,
        height: measuredHeight,
      };

      const remainingHeights = session.remainingRows.map(
        row => rowHeightByIdRef.current.get(row.item.id) ?? ROW_ESTIMATE_PX
      );
      const slotOffsets = buildSlotOffsets(remainingHeights);
      const initialTop = slotOffsets[session.initialInsertIndex] ?? 0;
      const startScrollTop = scrollContainerRef?.current?.scrollTop ?? 0;

      activeDragRef.current = {
        mode: args.mode,
        pointerId: args.pointerId,
        session,
        remainingHeights,
        slotOffsets,
        initialTop,
        startX: args.clientX,
        startY: args.clientY,
        lastX: args.clientX,
        lastY: args.clientY,
        startScrollTop,
        startRect,
        insertIndex: session.initialInsertIndex,
        targetDepth: session.initialDepth,
        autoScrollFrame: null,
        autoScrollSpeed: 0,
      };

      armTapGuard();
      hapticTick(10);
      setDragView({
        session,
        insertIndex: session.initialInsertIndex,
        targetDepth: session.initialDepth,
        startRect,
        initialOffset: { x: 0, y: 0 },
      });
    },
    [armTapGuard, scrollContainerRef, snapshotMeasuredHeights]
  );

  const finishDragSession = useCallback(
    (commit: boolean) => {
      const active = activeDragRef.current;
      if (!active) return;

      stopAutoScroll();
      activeDragRef.current = null;
      armTapGuard();

      const payload =
        commit && onMoveAndReorderRef.current
          ? buildTreeDropPayload({
              session: active.session,
              insertIndex: active.insertIndex,
              targetDepth: active.targetDepth,
              allItems: sourceItemsRef.current,
              lookup: completionLookupRef.current,
            })
          : null;

      if (!payload || !onMoveAndReorderRef.current) {
        setDragView(null);
        return;
      }

      setReordering(true);
      const promise = onMoveAndReorderRef.current(payload);
      setDragView(null);
      void promise
        .catch(() => {
          // 交给上层统一错误提示，store 内已完成缓存回滚
        })
        .finally(() => {
          setReordering(false);
          armTapGuard();
        });
    },
    [armTapGuard, stopAutoScroll]
  );

  useEffect(() => {
    if (!dragView) return;
    const draggedId = dragView.session.draggedRow.item.id;
    if (!baseVisibleRows.some(row => row.item.id === draggedId)) {
      finishDragSession(false);
    }
  }, [baseVisibleRows, dragView, finishDragSession]);

  useEffect(() => {
    return () => {
      clearLongPressTimer();
      stopAutoScroll();
      activeDragRef.current = null;
      if (suppressTapTimerRef.current != null) {
        window.clearTimeout(suppressTapTimerRef.current);
      }
    };
  }, [clearLongPressTimer, stopAutoScroll]);

  const isDragging = dragView !== null;

  useEffect(() => {
    if (!isDragging) {
      return;
    }

    const handleTouchMove = (event: TouchEvent) => {
      const active = activeDragRef.current;
      if (!active || active.mode !== "touch" || event.touches.length === 0) {
        return;
      }
      const touch = event.touches[0];
      event.preventDefault();
      syncDragPosition(touch.clientX, touch.clientY);
      updateAutoScroll(touch.clientY);
    };

    const handleTouchEnd = () => {
      if (activeDragRef.current?.mode === "touch") {
        finishDragSession(true);
      }
    };

    const handleTouchCancel = () => {
      if (activeDragRef.current?.mode === "touch") {
        finishDragSession(false);
      }
    };

    const handlePointerMove = (event: PointerEvent) => {
      const active = activeDragRef.current;
      if (
        !active ||
        active.mode !== "pointer" ||
        active.pointerId == null ||
        event.pointerId !== active.pointerId
      ) {
        return;
      }
      event.preventDefault();
      syncDragPosition(event.clientX, event.clientY);
      updateAutoScroll(event.clientY);
    };

    const handlePointerUp = (event: PointerEvent) => {
      const active = activeDragRef.current;
      if (
        !active ||
        active.mode !== "pointer" ||
        active.pointerId == null ||
        event.pointerId !== active.pointerId
      ) {
        return;
      }
      finishDragSession(true);
    };

    const handlePointerCancel = (event: PointerEvent) => {
      const active = activeDragRef.current;
      if (
        !active ||
        active.mode !== "pointer" ||
        active.pointerId == null ||
        event.pointerId !== active.pointerId
      ) {
        return;
      }
      finishDragSession(false);
    };

    const handleWindowBlur = () => {
      finishDragSession(false);
    };

    window.addEventListener("touchmove", handleTouchMove, { passive: false });
    window.addEventListener("touchend", handleTouchEnd);
    window.addEventListener("touchcancel", handleTouchCancel);
    if (supportsPointerEvents) {
      window.addEventListener("pointermove", handlePointerMove, { passive: false });
      window.addEventListener("pointerup", handlePointerUp);
      window.addEventListener("pointercancel", handlePointerCancel);
    }
    window.addEventListener("blur", handleWindowBlur);

    return () => {
      window.removeEventListener("touchmove", handleTouchMove);
      window.removeEventListener("touchend", handleTouchEnd);
      window.removeEventListener("touchcancel", handleTouchCancel);
      if (supportsPointerEvents) {
        window.removeEventListener("pointermove", handlePointerMove);
        window.removeEventListener("pointerup", handlePointerUp);
        window.removeEventListener("pointercancel", handlePointerCancel);
      }
      window.removeEventListener("blur", handleWindowBlur);
    };
  }, [finishDragSession, isDragging, supportsPointerEvents, syncDragPosition, updateAutoScroll]);

  // 行级手势 handler 一律读 ref，保证引用恒定——长按 250ms 未完成行直接起拖
  const handleRowTouchStart = useCallback(
    (item: TodoItem, event: ReactTouchEvent<HTMLDivElement>) => {
      if (activeDragRef.current || !dragEnabledRef.current || event.touches.length !== 1) {
        return;
      }
      if (completionLookupRef.current.isCompleted?.(item)) {
        return;
      }
      const target = event.target as HTMLElement;
      if (target.closest("[data-no-drag='true']")) {
        return;
      }
      clearLongPressTimer();
      const touch = event.touches[0];
      const point = { x: touch.clientX, y: touch.clientY };
      pressStartRef.current = point;
      pressLatestRef.current = point;
      pressItemIdRef.current = item.id;
      longPressTimerRef.current = window.setTimeout(() => {
        const latest = pressLatestRef.current;
        const nextItemId = pressItemIdRef.current;
        clearLongPressTimer();
        if (nextItemId == null || !latest || !dragEnabledRef.current) return;
        beginDragSession({
          itemId: nextItemId,
          clientX: latest.x,
          clientY: latest.y,
          mode: "touch",
          pointerId: null,
        });
      }, LONG_PRESS_MS);
    },
    [beginDragSession, clearLongPressTimer]
  );

  const handleRowTouchMove = useCallback(
    (event: ReactTouchEvent<HTMLDivElement>) => {
      if (activeDragRef.current?.mode === "touch") {
        return;
      }
      if (longPressTimerRef.current == null || event.touches.length !== 1) {
        return;
      }
      const start = pressStartRef.current;
      if (!start) {
        return;
      }
      const touch = event.touches[0];
      pressLatestRef.current = { x: touch.clientX, y: touch.clientY };
      if (Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > DRAG_START_DISTANCE_PX) {
        clearLongPressTimer();
      }
    },
    [clearLongPressTimer]
  );

  const handleRowTouchEnd = useCallback(() => {
    if (activeDragRef.current?.mode === "touch") {
      finishDragSession(true);
      return;
    }
    clearLongPressTimer();
  }, [clearLongPressTimer, finishDragSession]);

  const handleRowPointerDown = useCallback(
    (item: TodoItem, event: ReactPointerEvent<HTMLDivElement>) => {
      if (!supportsPointerEvents || event.pointerType === "touch" || activeDragRef.current) {
        return;
      }
      if (!dragEnabledRef.current || (event.pointerType === "mouse" && event.button !== 0)) {
        return;
      }
      if (completionLookupRef.current.isCompleted?.(item)) {
        return;
      }
      const target = event.target as HTMLElement;
      if (target.closest("[data-no-drag='true']")) {
        return;
      }
      clearLongPressTimer();
      pressPointerIdRef.current = event.pointerId;
      const point = { x: event.clientX, y: event.clientY };
      pressStartRef.current = point;
      pressLatestRef.current = point;
      pressItemIdRef.current = item.id;
      longPressTimerRef.current = window.setTimeout(() => {
        const latest = pressLatestRef.current;
        const nextItemId = pressItemIdRef.current;
        const pointerId = pressPointerIdRef.current;
        clearLongPressTimer();
        if (nextItemId == null || !latest || !dragEnabledRef.current) return;
        beginDragSession({
          itemId: nextItemId,
          clientX: latest.x,
          clientY: latest.y,
          mode: "pointer",
          pointerId,
        });
      }, LONG_PRESS_MS);
    },
    [beginDragSession, clearLongPressTimer, supportsPointerEvents]
  );

  const handleRowPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!supportsPointerEvents) {
        return;
      }
      if (
        activeDragRef.current?.mode === "pointer" &&
        activeDragRef.current.pointerId === event.pointerId
      ) {
        return;
      }
      if (longPressTimerRef.current == null || pressPointerIdRef.current !== event.pointerId) {
        return;
      }
      const start = pressStartRef.current;
      if (!start) {
        return;
      }
      pressLatestRef.current = { x: event.clientX, y: event.clientY };
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > DRAG_START_DISTANCE_PX) {
        clearLongPressTimer();
      }
    },
    [clearLongPressTimer, supportsPointerEvents]
  );

  const handleRowPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!supportsPointerEvents) {
        return;
      }
      if (
        activeDragRef.current?.mode === "pointer" &&
        activeDragRef.current.pointerId === event.pointerId
      ) {
        finishDragSession(true);
        return;
      }
      if (pressPointerIdRef.current === event.pointerId) {
        clearLongPressTimer();
      }
    },
    [clearLongPressTimer, finishDragSession, supportsPointerEvents]
  );

  if (baseVisibleRows.length === 0) {
    return (
      <div className="list-group text-ink-3 mx-4 px-4 py-8 text-center text-sm">
        {translate("tree.empty")}
      </div>
    );
  }

  return (
    <div className="pb-6">
      {!enableDragSort && !selectionMode ? (
        <div className="border-line-1 bg-surface text-ink-3 mx-4 mb-2.5 rounded-full border px-4 py-2 text-center text-xs font-medium">
          {translate("tree.dragDisabled")}
        </div>
      ) : null}
      <div
        ref={treeContainerRef}
        data-no-edge-back={isDragging || undefined}
        data-no-tab-swipe={isDragging || undefined}
        data-pan-ignore-drag={isDragging || undefined}
        className="list-group relative mx-4"
      >
        <div className="relative w-full" style={{ height: `${rowVirtualizer.getTotalSize()}px` }}>
          {virtualRows.map(virtualRow => {
            const row = displayRows[virtualRow.index];
            if (!row) {
              return null;
            }
            const { item, depth, isPlaceholder } = row;
            const isLastRow = virtualRow.index === displayRows.length - 1;
            return (
              <div
                key={virtualRow.key}
                data-index={virtualRow.index}
                ref={rowVirtualizer.measureElement}
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: "100%",
                  transform: `translateY(${virtualRow.start}px)`,
                  transition:
                    isDragging && !isPlaceholder
                      ? "transform 170ms cubic-bezier(0.22, 1, 0.36, 1)"
                      : undefined,
                  boxSizing: "border-box",
                }}
              >
                {isPlaceholder ? (
                  <TodoDropPlaceholder
                    height={draggedPlaceholderHeight}
                    depth={depth}
                    isLastRow={isLastRow}
                  />
                ) : (
                  <TodoItemRow
                    item={item}
                    depth={depth}
                    isLastRow={isLastRow}
                    isCompleted={isItemCompletedToday(item, todayCompletions)}
                    isTodaySkipped={Boolean(todayCompletions?.[item.id]?.skipped)}
                    activeTags={activeTags}
                    dragAllowed={dragAllowed}
                    onOpenDetail={handleOpenDetail}
                    onToggleComplete={handleToggleComplete}
                    onOpenActions={handleOpenActions}
                    selectionMode={selectionMode}
                    selected={selectedIds?.has(row.item.id)}
                    onToggleSelection={onToggleSelection}
                    onRowTouchStart={handleRowTouchStart}
                    onRowTouchMove={handleRowTouchMove}
                    onRowTouchEnd={handleRowTouchEnd}
                    onRowPointerDown={handleRowPointerDown}
                    onRowPointerMove={handleRowPointerMove}
                    onRowPointerUp={handleRowPointerUp}
                    suppressTapRef={suppressTapRef}
                  />
                )}
              </div>
            );
          })}
        </div>
      </div>

      {dragView ? (
        <TodoDragGhostCard
          dragView={dragView}
          isCompleted={isItemCompletedToday(dragView.session.draggedRow.item, todayCompletions)}
          ghostRef={ghostElRef}
        />
      ) : null}
    </div>
  );
}

export default TodoItemTree;
