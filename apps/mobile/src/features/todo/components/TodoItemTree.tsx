import { useTodoI18n } from "../i18n";
import { CalendarDays, Clock, MoreHorizontal, RefreshCw } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import type {
  PointerEvent as ReactPointerEvent,
  RefObject,
  TouchEvent as ReactTouchEvent,
} from "react";
import { useSheetBackDismiss } from "../../../router/useSheetBackDismiss";
import type { MoveAndReorderTodoItemPayload, TodoItem, TodoRecurrenceDay } from "../../../types";
import { clampText } from "../../../utils/richTextText";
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
  resolveTreeDropParent,
  resolveTreeInsertIndex,
  resolveTreeTargetDepth,
  type DragDisplayRow,
  type TreeCompletionLookup,
  type TreeDragSession,
} from "./todoDragModel";

const PRESS_FEEDBACK_MS = 130;
const LONG_PRESS_MS = 380;
const TAP_GUARD_MS = 220;
const DROP_SETTLE_MS = 155;
const DRAG_START_DISTANCE_PX = 8;
const ROW_ESTIMATE_PX = 68;
const OVERSCAN_COUNT = 8;
const DEPTH_INDENT_PX = 18;
const AUTO_SCROLL_EDGE_PX = 72;
const AUTO_SCROLL_MAX_SPEED_PX = 15;
const HORIZONTAL_DRAG_DAMPING = 0.1;
const HORIZONTAL_DRAG_MIN_PX = -5;
const HORIZONTAL_DRAG_MAX_PX = 6;
const LIFT_SCALE = 1.016;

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

type SettlingCardState = {
  item: TodoItem;
  targetDepth: number;
  subtreeChildCount: number;
  startRect: DragRect;
  fromOffset: { x: number; y: number };
  toOffset: { x: number; y: number };
  activeTags?: string[];
  isCompleted: boolean;
  isTodaySkipped: boolean;
};

type ActiveDragRuntime = {
  mode: "touch" | "pointer";
  pointerId: number | null;
  touchId: number | null;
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
  isPressing?: boolean;
  isDragSource?: boolean;
  isSettlingSource?: boolean;
  highlightGuideDepth?: number;
  onOpenDetail: (item: TodoItem) => void;
  onToggleComplete: (item: TodoItem, isCompleted: boolean) => void;
  onOpenActions: (item: TodoItem) => void;
  onRowTouchStart: (item: TodoItem, event: ReactTouchEvent<HTMLDivElement>) => void;
  onRowPointerDown: (item: TodoItem, event: ReactPointerEvent<HTMLDivElement>) => void;
  suppressTapRef: React.RefObject<boolean>;
};

function hapticTick(durationMs: number): void {
  try {
    navigator.vibrate?.(durationMs);
  } catch {
    // 部分 WebView 不支持震动接口，忽略即可
  }
}

function clampHorizontalDamping(rawDx: number): number {
  return Math.max(
    HORIZONTAL_DRAG_MIN_PX,
    Math.min(HORIZONTAL_DRAG_MAX_PX, rawDx * HORIZONTAL_DRAG_DAMPING)
  );
}

function findTrackedTouch(touches: TouchList, trackedId: number | null): Touch | undefined {
  for (let index = 0; index < touches.length; index += 1) {
    const candidate = touches[index];
    if (
      trackedId === null ||
      candidate.identifier === undefined ||
      candidate.identifier === trackedId
    ) {
      return candidate;
    }
  }
  return undefined;
}

function hasTrackedTouchRemaining(touches: TouchList, trackedId: number | null): boolean {
  if (touches.length === 0) {
    return false;
  }
  if (trackedId === null) {
    return true;
  }
  for (let index = 0; index < touches.length; index += 1) {
    const candidate = touches[index];
    if (candidate.identifier !== undefined && candidate.identifier === trackedId) {
      return true;
    }
  }
  return false;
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

function SubtaskGuideLines({
  depth,
  highlightDepth = -1,
}: {
  depth: number;
  highlightDepth?: number;
}) {
  if (depth <= 0) return null;
  return (
    <>
      {Array.from({ length: depth }, (_, level) => (
        <span
          key={level}
          aria-hidden="true"
          style={{ left: `${16 + level * DEPTH_INDENT_PX + 7}px` }}
          className={`pointer-events-none absolute inset-y-2.5 w-[1.5px] rounded-full transition-colors duration-150 ${
            highlightDepth === level ? "bg-accent/60" : "bg-line-1"
          }`}
        />
      ))}
    </>
  );
}

function TodoRowMetaLine({
  item,
  locale,
  isCompleted,
  isTodaySkipped,
  isOverdue,
  activeTags,
}: {
  item: TodoItem;
  locale: string;
  isCompleted: boolean;
  isTodaySkipped: boolean;
  isOverdue: boolean;
  activeTags?: string[];
}) {
  const { t: translate } = useTodoI18n();
  const isRecurring = item.type === "recurring";
  const tags = item.tags ?? [];
  const visibleTags = tags.slice(0, 2);
  const extraTagCount = tags.length - visibleTags.length;

  if (!item.dueAt && !isRecurring && visibleTags.length === 0) {
    return null;
  }

  return (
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
  );
}

// 任务行：拖拽期间保留原 DOM 挂载仅隐藏视觉，避免卸载触点节点导致 WebView 触摸冒泡链中断。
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
  isPressing = false,
  isDragSource = false,
  isSettlingSource = false,
  highlightGuideDepth = -1,
  onOpenDetail,
  onToggleComplete,
  onOpenActions,
  onRowTouchStart,
  onRowPointerDown,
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
  const hiddenForDrag = isDragSource || isSettlingSource;

  return (
    <div
      data-todo-row-id={item.id}
      data-todo-drag-source={isDragSource || undefined}
      style={{ WebkitTouchCallout: "none" }}
      onContextMenu={event => {
        if ((dragAllowed || isDragSource) && !isCompleted) {
          event.preventDefault();
        }
      }}
      onTouchStart={event => onRowTouchStart(item, event)}
      onPointerDown={event => onRowPointerDown(item, event)}
      className={`relative select-none ${isLastRow ? "" : "border-line-1 border-b border-dashed"}`}
    >
      {!isDragSource ? (
        <SubtaskGuideLines depth={depth} highlightDepth={highlightGuideDepth} />
      ) : null}
      <div
        style={{ paddingLeft: `${16 + depth * DEPTH_INDENT_PX}px` }}
        className={`flex items-start gap-3 py-3.5 pr-3 transition-colors duration-150 ${
          hiddenForDrag
            ? "pointer-events-none opacity-0"
            : isPressing
              ? "bg-press"
              : "active:bg-hover"
        }`}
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
          <TodoRowMetaLine
            item={item}
            locale={locale}
            isCompleted={isCompleted}
            isTodaySkipped={isTodaySkipped}
            isOverdue={isOverdue}
            activeTags={activeTags}
          />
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

function TodoDropGuide({ depth, parentTitle }: { depth: number; parentTitle: string | null }) {
  const { t: translate } = useTodoI18n();

  return (
    <div
      data-todo-drop-placeholder="true"
      data-todo-drop-slot="true"
      data-drop-depth={depth}
      style={{ paddingLeft: `${16 + depth * DEPTH_INDENT_PX}px` }}
      className="pointer-events-none absolute inset-0 flex flex-col justify-center pr-3.5 transition-[padding-left] duration-150 ease-out"
    >
      <SubtaskGuideLines depth={depth} highlightDepth={depth - 1} />
      <div className="flex w-full items-center">
        <span
          aria-hidden="true"
          className="border-accent bg-surface ring-accent-soft h-2 w-2 shrink-0 rounded-full border-2 ring-2"
        />
        <span
          aria-hidden="true"
          style={{
            background:
              "linear-gradient(90deg, var(--tau-accent) 0%, color-mix(in srgb, var(--tau-accent) 42%, transparent) 85%, transparent 100%)",
          }}
          className="h-[2px] flex-1 rounded-full"
        />
      </div>
      {depth > 0 && parentTitle ? (
        <div className="text-accent-text mt-1 truncate pl-3 text-[11px] leading-tight font-bold">
          {translate("tree.dropSubtaskOf", { title: clampText(parentTitle, 15) })}
        </div>
      ) : null}
    </div>
  );
}

function TodoFloatingCardBody({
  item,
  targetDepth,
  subtreeChildCount,
  minHeight,
  isCompleted,
  isTodaySkipped,
  activeTags,
}: {
  item: TodoItem;
  targetDepth: number;
  subtreeChildCount: number;
  minHeight: number;
  isCompleted: boolean;
  isTodaySkipped: boolean;
  activeTags?: string[];
}) {
  const { t: translate, locale } = useTodoI18n();
  const isRecurring = item.type === "recurring";
  const isOverdue =
    !isCompleted &&
    !isRecurring &&
    item.dueAt != null &&
    Number.isFinite(item.dueAt) &&
    item.dueAt < Date.now();

  return (
    <>
      {subtreeChildCount >= 2 ? (
        <div
          aria-hidden="true"
          className="border-line-1 bg-surface pointer-events-none absolute inset-x-3.5 -bottom-[9px] z-[1] h-3.5 rounded-b-[14px] border opacity-95"
        />
      ) : null}
      {subtreeChildCount >= 1 ? (
        <div
          aria-hidden="true"
          className="border-line-1 bg-surface shadow-card pointer-events-none absolute inset-x-2 -bottom-[5px] z-[2] h-3.5 rounded-b-[14px] border"
        />
      ) : null}
      <div
        style={{
          minHeight: minHeight > 0 ? `${minHeight}px` : undefined,
          paddingLeft: `${16 + targetDepth * DEPTH_INDENT_PX}px`,
          borderColor: "color-mix(in srgb, var(--tau-accent) 34%, var(--tau-line-1))",
        }}
        className="bg-surface shadow-float relative z-10 flex items-start gap-3 rounded-[16px] border py-3.5 pr-3.5 transition-[padding-left] duration-150 ease-out"
      >
        <div className="mt-0.5">
          <TodoCheck checked={isCompleted} recurring={isRecurring} overdue={isOverdue} />
        </div>
        <div className="min-w-0 flex-1 text-left">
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
          <TodoRowMetaLine
            item={item}
            locale={locale}
            isCompleted={isCompleted}
            isTodaySkipped={isTodaySkipped}
            isOverdue={isOverdue}
            activeTags={activeTags}
          />
        </div>
        {subtreeChildCount > 0 ? (
          <span className="bg-accent-soft text-accent-text shrink-0 self-center rounded-full px-2 py-0.5 text-[10.5px] leading-tight font-extrabold tabular-nums">
            {translate("tree.subtreeCount", { count: subtreeChildCount })}
          </span>
        ) : null}
      </div>
    </>
  );
}

function TodoDragGhostCard({
  dragView,
  isCompleted,
  isTodaySkipped,
  activeTags,
  ghostRef,
}: {
  dragView: DragViewState;
  isCompleted: boolean;
  isTodaySkipped: boolean;
  activeTags?: string[];
  ghostRef: RefObject<HTMLDivElement | null>;
}) {
  const { item } = dragView.session.draggedRow;
  const { subtreeChildCount } = dragView.session;
  const { targetDepth, startRect, initialOffset } = dragView;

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
        transform: `translate3d(${initialOffset.x}px, ${initialOffset.y}px, 0) scale(${LIFT_SCALE})`,
        zIndex: 90,
      }}
      className="pointer-events-none isolate will-change-transform select-none"
    >
      <TodoFloatingCardBody
        item={item}
        targetDepth={targetDepth}
        subtreeChildCount={subtreeChildCount}
        minHeight={startRect.height}
        isCompleted={isCompleted}
        isTodaySkipped={isTodaySkipped}
        activeTags={activeTags}
      />
    </div>,
    document.body
  );
}

function TodoSettlingGhostCard({ settling }: { settling: SettlingCardState }) {
  const [landed, setLanded] = useState(false);

  useEffect(() => {
    const rafId = window.requestAnimationFrame(() => {
      setLanded(true);
    });
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, []);

  if (typeof document === "undefined") {
    return null;
  }

  const offset = landed ? settling.toOffset : settling.fromOffset;
  const scale = landed ? 1 : LIFT_SCALE;

  return createPortal(
    <div
      data-todo-drag-settling="true"
      style={{
        position: "fixed",
        left: `${settling.startRect.left}px`,
        top: `${settling.startRect.top}px`,
        width: `${settling.startRect.width}px`,
        transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`,
        transition: `transform ${DROP_SETTLE_MS}ms cubic-bezier(0.2, 0.9, 0.25, 1)`,
        zIndex: 90,
      }}
      className="pointer-events-none isolate will-change-transform select-none"
    >
      <TodoFloatingCardBody
        item={settling.item}
        targetDepth={settling.targetDepth}
        subtreeChildCount={settling.subtreeChildCount}
        minHeight={settling.startRect.height}
        isCompleted={settling.isCompleted}
        isTodaySkipped={settling.isTodaySkipped}
        activeTags={settling.activeTags}
      />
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
  const todayCompletionsRef = useRef(todayCompletions);
  todayCompletionsRef.current = todayCompletions;
  const activeTagsRef = useRef(activeTags);
  activeTagsRef.current = activeTags;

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

  // 记录起拖前各行的基准 DOM 顺序：拖拽重排时仅更新绝对定位 translateY，不触发 DOM insertBefore 搬移触点节点
  const baseOrderById = useMemo(() => {
    const orderMap = new Map<number, number>();
    baseVisibleRows.forEach((row, index) => {
      orderMap.set(row.item.id, index);
    });
    return orderMap;
  }, [baseVisibleRows]);

  const [pressingItemId, setPressingItemId] = useState<number | null>(null);
  const [dragView, setDragView] = useState<DragViewState | null>(null);
  const [settlingCard, setSettlingCard] = useState<SettlingCardState | null>(null);
  const [reordering, setReordering] = useState(false);
  const supportsPointerEvents = typeof window !== "undefined" && "PointerEvent" in window;

  const displayRows = useMemo<DragDisplayRow[]>(
    () =>
      dragView
        ? buildDragDisplayRows(dragView.session, dragView.insertIndex, dragView.targetDepth)
        : baseVisibleRows,
    [baseVisibleRows, dragView]
  );

  const pinnedDragIndex = dragView
    ? Math.max(0, Math.min(displayRows.length - 1, dragView.insertIndex))
    : null;
  const extractVirtualRange = useCallback(
    (range: Range) => {
      const indices = defaultRangeExtractor(range);
      if (
        pinnedDragIndex !== null &&
        pinnedDragIndex >= 0 &&
        pinnedDragIndex < range.count &&
        !indices.includes(pinnedDragIndex)
      ) {
        indices.push(pinnedDragIndex);
        indices.sort((left, right) => left - right);
      }
      return indices;
    },
    [pinnedDragIndex]
  );

  const draggedPlaceholderHeight = dragView?.startRect.height ?? ROW_ESTIMATE_PX;
  const rowVirtualizer = useVirtualizer({
    enabled: isVisible,
    count: displayRows.length,
    getScrollElement: () => scrollContainerRef?.current ?? null,
    estimateSize: index =>
      displayRows[index]?.isPlaceholder ? draggedPlaceholderHeight : ROW_ESTIMATE_PX,
    overscan: OVERSCAN_COUNT,
    rangeExtractor: extractVirtualRange,
    getItemKey: index => displayRows[index]?.item.id ?? index,
  });
  const virtualRows = rowVirtualizer.getVirtualItems();
  const isDragging = dragView !== null;

  const orderedVirtualRows = useMemo(() => {
    if (!isDragging) {
      return virtualRows;
    }
    return [...virtualRows].sort((left, right) => {
      const leftOrder = baseOrderById.get(Number(left.key)) ?? left.index;
      const rightOrder = baseOrderById.get(Number(right.key)) ?? right.index;
      return leftOrder - rightOrder;
    });
  }, [baseOrderById, isDragging, virtualRows]);

  const activeDropParent = useMemo(() => {
    if (!dragView) {
      return null;
    }
    return resolveTreeDropParent(
      dragView.session.remainingRows,
      dragView.insertIndex,
      dragView.targetDepth,
      completionLookup
    );
  }, [completionLookup, dragView]);

  const activeDropParentIndex = useMemo(() => {
    if (!dragView || !activeDropParent) {
      return -1;
    }
    return dragView.session.remainingRows.findIndex(
      row => row.item.id === activeDropParent.item.id
    );
  }, [activeDropParent, dragView]);

  const treeContainerRef = useRef<HTMLDivElement | null>(null);
  const ghostElRef = useRef<HTMLDivElement | null>(null);
  const rowHeightByIdRef = useRef<Map<number, number>>(new Map());
  const activeDragRef = useRef<ActiveDragRuntime | null>(null);
  const gestureCleanupRef = useRef<(() => void) | null>(null);
  const pressFeedbackTimerRef = useRef<number | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const settleTimerRef = useRef<number | null>(null);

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

  // 预先在列表容器挂载非被动 touchmove 监听，使触摸起手时浏览器合成器保留 JS 阻止滚动的能力
  const hasVisibleRows = baseVisibleRows.length > 0;
  useEffect(() => {
    const container = treeContainerRef.current;
    if (!container || !hasVisibleRows) return;
    const guardTouchScroll = (event: TouchEvent) => {
      if (activeDragRef.current?.mode === "touch" && event.cancelable) {
        event.preventDefault();
      }
    };
    container.addEventListener("touchmove", guardTouchScroll, { passive: false });
    return () => {
      container.removeEventListener("touchmove", guardTouchScroll);
    };
  }, [hasVisibleRows]);

  const clearHoldTimers = useCallback(() => {
    if (pressFeedbackTimerRef.current != null) {
      window.clearTimeout(pressFeedbackTimerRef.current);
      pressFeedbackTimerRef.current = null;
    }
    if (longPressTimerRef.current != null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    setPressingItemId(prev => (prev !== null ? null : prev));
  }, []);

  const releaseGestureListeners = useCallback(() => {
    if (gestureCleanupRef.current) {
      const cleanup = gestureCleanupRef.current;
      gestureCleanupRef.current = null;
      cleanup();
    }
  }, []);

  const cancelPendingGesture = useCallback(() => {
    clearHoldTimers();
    if (!activeDragRef.current) {
      releaseGestureListeners();
    }
  }, [clearHoldTimers, releaseGestureListeners]);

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
      const dampedDx = clampHorizontalDamping(rawDx);

      if (ghostElRef.current) {
        ghostElRef.current.style.transform = `translate3d(${dampedDx}px, ${rawDy}px, 0) scale(${LIFT_SCALE})`;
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
      startX: number;
      startY: number;
      latestX: number;
      latestY: number;
      mode: "touch" | "pointer";
      pointerId: number | null;
      touchId: number | null;
    }): boolean => {
      if (!dragEnabledRef.current || activeDragRef.current) {
        return false;
      }
      snapshotMeasuredHeights();
      const rows = baseVisibleRowsRef.current;
      const session = prepareTreeDragSession(rows, args.itemId, completionLookupRef.current);
      if (!session) {
        return false;
      }

      if (settleTimerRef.current != null) {
        window.clearTimeout(settleTimerRef.current);
        settleTimerRef.current = null;
        setSettlingCard(null);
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
        top: rawRowRect?.top ?? args.startY - measuredHeight / 2,
        width: containerRect?.width ?? rawRowRect?.width ?? 320,
        height: measuredHeight,
      };

      const remainingHeights = session.remainingRows.map(
        row => rowHeightByIdRef.current.get(row.item.id) ?? ROW_ESTIMATE_PX
      );
      const slotOffsets = buildSlotOffsets(remainingHeights);
      const initialTop = slotOffsets[session.initialInsertIndex] ?? 0;
      const startScrollTop = scrollContainerRef?.current?.scrollTop ?? 0;
      const initialDx = clampHorizontalDamping(args.latestX - args.startX);
      const initialDy = args.latestY - args.startY;

      activeDragRef.current = {
        mode: args.mode,
        pointerId: args.pointerId,
        touchId: args.touchId,
        session,
        remainingHeights,
        slotOffsets,
        initialTop,
        startX: args.startX,
        startY: args.startY,
        lastX: args.latestX,
        lastY: args.latestY,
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
        initialOffset: { x: initialDx, y: initialDy },
      });
      return true;
    },
    [armTapGuard, scrollContainerRef, snapshotMeasuredHeights]
  );

  const finishDragSession = useCallback(
    (commit: boolean) => {
      clearHoldTimers();
      const active = activeDragRef.current;
      if (!active) {
        releaseGestureListeners();
        return;
      }

      stopAutoScroll();
      activeDragRef.current = null;
      releaseGestureListeners();
      armTapGuard();

      const container = treeContainerRef.current;
      const slotRect = container
        ?.querySelector<HTMLElement>("[data-todo-drop-slot='true']")
        ?.getBoundingClientRect();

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

      if (commit && slotRect && slotRect.height > 0 && active.startRect.height > 0) {
        const draggedItem = active.session.draggedRow.item;
        const completions = todayCompletionsRef.current;
        const fromOffset = {
          x: clampHorizontalDamping(active.lastX - active.startX),
          y: active.lastY - active.startY,
        };
        const toOffset = {
          x: 0,
          y: slotRect.top - active.startRect.top,
        };
        if (settleTimerRef.current != null) {
          window.clearTimeout(settleTimerRef.current);
        }
        setSettlingCard({
          item: draggedItem,
          targetDepth: active.targetDepth,
          subtreeChildCount: 0,
          startRect: active.startRect,
          fromOffset,
          toOffset,
          activeTags: activeTagsRef.current,
          isCompleted: isItemCompletedToday(draggedItem, completions),
          isTodaySkipped: Boolean(completions?.[draggedItem.id]?.skipped),
        });
        settleTimerRef.current = window.setTimeout(() => {
          settleTimerRef.current = null;
          setSettlingCard(null);
        }, DROP_SETTLE_MS);
      }

      setDragView(null);

      if (!payload || !onMoveAndReorderRef.current) {
        return;
      }

      setReordering(true);
      const promise = onMoveAndReorderRef.current(payload);
      void promise
        .catch(() => {
          // 交给上层统一错误提示，store 内已完成缓存回滚
        })
        .finally(() => {
          setReordering(false);
          armTapGuard();
        });
    },
    [armTapGuard, clearHoldTimers, releaseGestureListeners, stopAutoScroll]
  );

  useSheetBackDismiss(isDragging, () => finishDragSession(false));

  useEffect(() => {
    if (!dragView) return;
    const draggedId = dragView.session.draggedRow.item.id;
    if (!baseVisibleRows.some(row => row.item.id === draggedId)) {
      finishDragSession(false);
    }
  }, [baseVisibleRows, dragView, finishDragSession]);

  useEffect(() => {
    return () => {
      clearHoldTimers();
      stopAutoScroll();
      activeDragRef.current = null;
      releaseGestureListeners();
      if (suppressTapTimerRef.current != null) {
        window.clearTimeout(suppressTapTimerRef.current);
      }
      if (settleTimerRef.current != null) {
        window.clearTimeout(settleTimerRef.current);
      }
    };
  }, [clearHoldTimers, releaseGestureListeners, stopAutoScroll]);

  // 起手同步在原触点与 document 双挂监听：避免定时器触发至 React 提交之间的事件空窗，
  // 同时即使行内子标签因后台同步局部更新卸载，原触点上的监听仍能完整收到 touchend。
  const handleRowTouchStart = useCallback(
    (item: TodoItem, event: ReactTouchEvent<HTMLDivElement>) => {
      if (activeDragRef.current || !dragEnabledRef.current || event.touches.length !== 1) {
        return;
      }
      if (completionLookupRef.current.isCompleted?.(item)) {
        return;
      }
      const originTarget = event.target as HTMLElement | null;
      if (!originTarget || originTarget.closest("[data-no-drag='true']")) {
        return;
      }

      cancelPendingGesture();

      const touch = event.touches[0];
      const touchId = touch.identifier ?? null;
      const startX = touch.clientX;
      const startY = touch.clientY;
      let latestX = startX;
      let latestY = startY;
      const scrollEl = scrollContainerRef?.current ?? null;
      const startScrollTop = scrollEl?.scrollTop ?? 0;
      let lastHandledEvent: Event | null = null;

      const handleTouchMove = (nativeEvent: TouchEvent) => {
        if (lastHandledEvent === nativeEvent) {
          return;
        }
        lastHandledEvent = nativeEvent;

        const active = activeDragRef.current;
        if (active && active.mode === "touch") {
          const currentTouch = findTrackedTouch(nativeEvent.touches, active.touchId);
          if (!currentTouch) {
            if (!hasTrackedTouchRemaining(nativeEvent.touches, active.touchId)) {
              finishDragSession(true);
            }
            return;
          }
          if (nativeEvent.cancelable) {
            nativeEvent.preventDefault();
          }
          syncDragPosition(currentTouch.clientX, currentTouch.clientY);
          updateAutoScroll(currentTouch.clientY);
          return;
        }

        if (longPressTimerRef.current == null) {
          return;
        }
        if (nativeEvent.touches.length !== 1 || !nativeEvent.cancelable) {
          cancelPendingGesture();
          return;
        }
        const currentTouch = findTrackedTouch(nativeEvent.touches, touchId);
        if (!currentTouch) {
          cancelPendingGesture();
          return;
        }
        latestX = currentTouch.clientX;
        latestY = currentTouch.clientY;
        const movedDistance = Math.hypot(latestX - startX, latestY - startY);
        const scrollDrifted = scrollEl ? Math.abs(scrollEl.scrollTop - startScrollTop) > 1 : false;
        if (movedDistance > DRAG_START_DISTANCE_PX || scrollDrifted) {
          cancelPendingGesture();
        }
      };

      const handleTouchEnd = (nativeEvent: TouchEvent) => {
        if (lastHandledEvent === nativeEvent) {
          return;
        }
        lastHandledEvent = nativeEvent;

        const active = activeDragRef.current;
        if (active && active.mode === "touch") {
          if (!hasTrackedTouchRemaining(nativeEvent.touches, active.touchId)) {
            finishDragSession(true);
          }
          return;
        }
        if (!hasTrackedTouchRemaining(nativeEvent.touches, touchId)) {
          cancelPendingGesture();
        }
      };

      const handleTouchCancel = (nativeEvent: TouchEvent) => {
        if (lastHandledEvent === nativeEvent) {
          return;
        }
        lastHandledEvent = nativeEvent;

        if (activeDragRef.current?.mode === "touch") {
          finishDragSession(false);
          return;
        }
        cancelPendingGesture();
      };

      const handleScrollAbort = () => {
        if (activeDragRef.current) {
          return;
        }
        if (scrollEl && Math.abs(scrollEl.scrollTop - startScrollTop) > 1) {
          cancelPendingGesture();
        }
      };

      const handleWindowAbort = () => {
        if (activeDragRef.current) {
          finishDragSession(false);
        } else {
          cancelPendingGesture();
        }
      };

      const handleVisibilityChange = () => {
        if (document.hidden) {
          handleWindowAbort();
        }
      };

      const preventContextMenu = (contextEvent: Event) => {
        if (activeDragRef.current || pressFeedbackTimerRef.current == null) {
          contextEvent.preventDefault();
        }
      };

      document.addEventListener("touchmove", handleTouchMove, { passive: false });
      document.addEventListener("touchend", handleTouchEnd);
      document.addEventListener("touchcancel", handleTouchCancel);
      document.addEventListener("contextmenu", preventContextMenu, { capture: true });
      originTarget.addEventListener("touchmove", handleTouchMove, { passive: false });
      originTarget.addEventListener("touchend", handleTouchEnd);
      originTarget.addEventListener("touchcancel", handleTouchCancel);
      scrollEl?.addEventListener("scroll", handleScrollAbort, { passive: true });
      window.addEventListener("blur", handleWindowAbort);
      document.addEventListener("visibilitychange", handleVisibilityChange);

      gestureCleanupRef.current = () => {
        document.removeEventListener("touchmove", handleTouchMove);
        document.removeEventListener("touchend", handleTouchEnd);
        document.removeEventListener("touchcancel", handleTouchCancel);
        document.removeEventListener("contextmenu", preventContextMenu, { capture: true });
        originTarget.removeEventListener("touchmove", handleTouchMove);
        originTarget.removeEventListener("touchend", handleTouchEnd);
        originTarget.removeEventListener("touchcancel", handleTouchCancel);
        scrollEl?.removeEventListener("scroll", handleScrollAbort);
        window.removeEventListener("blur", handleWindowAbort);
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      };

      pressFeedbackTimerRef.current = window.setTimeout(() => {
        pressFeedbackTimerRef.current = null;
        if (dragEnabledRef.current && !activeDragRef.current) {
          setPressingItemId(item.id);
        }
      }, PRESS_FEEDBACK_MS);

      longPressTimerRef.current = window.setTimeout(() => {
        longPressTimerRef.current = null;
        clearHoldTimers();
        if (!dragEnabledRef.current) {
          releaseGestureListeners();
          return;
        }
        const started = beginDragSession({
          itemId: item.id,
          startX,
          startY,
          latestX,
          latestY,
          mode: "touch",
          pointerId: null,
          touchId,
        });
        if (!started) {
          releaseGestureListeners();
        }
      }, LONG_PRESS_MS);
    },
    [
      beginDragSession,
      cancelPendingGesture,
      clearHoldTimers,
      finishDragSession,
      releaseGestureListeners,
      scrollContainerRef,
      syncDragPosition,
      updateAutoScroll,
    ]
  );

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
      const target = event.target as HTMLElement | null;
      if (!target || target.closest("[data-no-drag='true']")) {
        return;
      }

      cancelPendingGesture();

      const pointerId = event.pointerId;
      const startX = event.clientX;
      const startY = event.clientY;
      let latestX = startX;
      let latestY = startY;

      const handlePointerMove = (nativeEvent: PointerEvent) => {
        if (nativeEvent.pointerId !== pointerId) {
          return;
        }
        const active = activeDragRef.current;
        if (active && active.mode === "pointer" && active.pointerId === pointerId) {
          if (nativeEvent.cancelable) {
            nativeEvent.preventDefault();
          }
          syncDragPosition(nativeEvent.clientX, nativeEvent.clientY);
          updateAutoScroll(nativeEvent.clientY);
          return;
        }
        if (longPressTimerRef.current == null) {
          return;
        }
        latestX = nativeEvent.clientX;
        latestY = nativeEvent.clientY;
        if (Math.hypot(latestX - startX, latestY - startY) > DRAG_START_DISTANCE_PX) {
          cancelPendingGesture();
        }
      };

      const handlePointerUp = (nativeEvent: PointerEvent) => {
        if (nativeEvent.pointerId !== pointerId) {
          return;
        }
        const active = activeDragRef.current;
        if (active && active.mode === "pointer" && active.pointerId === pointerId) {
          finishDragSession(true);
          return;
        }
        cancelPendingGesture();
      };

      const handlePointerCancel = (nativeEvent: PointerEvent) => {
        if (nativeEvent.pointerId !== pointerId) {
          return;
        }
        const active = activeDragRef.current;
        if (active && active.mode === "pointer" && active.pointerId === pointerId) {
          finishDragSession(false);
          return;
        }
        cancelPendingGesture();
      };

      const handleWindowAbort = () => {
        if (activeDragRef.current) {
          finishDragSession(false);
        } else {
          cancelPendingGesture();
        }
      };

      window.addEventListener("pointermove", handlePointerMove, { passive: false });
      window.addEventListener("pointerup", handlePointerUp);
      window.addEventListener("pointercancel", handlePointerCancel);
      window.addEventListener("blur", handleWindowAbort);

      gestureCleanupRef.current = () => {
        window.removeEventListener("pointermove", handlePointerMove);
        window.removeEventListener("pointerup", handlePointerUp);
        window.removeEventListener("pointercancel", handlePointerCancel);
        window.removeEventListener("blur", handleWindowAbort);
      };

      pressFeedbackTimerRef.current = window.setTimeout(() => {
        pressFeedbackTimerRef.current = null;
        if (dragEnabledRef.current && !activeDragRef.current) {
          setPressingItemId(item.id);
        }
      }, PRESS_FEEDBACK_MS);

      longPressTimerRef.current = window.setTimeout(() => {
        longPressTimerRef.current = null;
        clearHoldTimers();
        if (!dragEnabledRef.current) {
          releaseGestureListeners();
          return;
        }
        const started = beginDragSession({
          itemId: item.id,
          startX,
          startY,
          latestX,
          latestY,
          mode: "pointer",
          pointerId,
          touchId: null,
        });
        if (!started) {
          releaseGestureListeners();
        }
      }, LONG_PRESS_MS);
    },
    [
      beginDragSession,
      cancelPendingGesture,
      clearHoldTimers,
      finishDragSession,
      releaseGestureListeners,
      supportsPointerEvents,
      syncDragPosition,
      updateAutoScroll,
    ]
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
          {orderedVirtualRows.map(virtualRow => {
            const row = displayRows[virtualRow.index];
            if (!row) {
              return null;
            }
            const { item, depth, isPlaceholder } = row;
            const isLastRow = virtualRow.index === displayRows.length - 1;
            const highlightGuideDepth =
              isDragging &&
              !isPlaceholder &&
              dragView &&
              activeDropParentIndex >= 0 &&
              virtualRow.index > activeDropParentIndex &&
              virtualRow.index < dragView.insertIndex &&
              dragView.targetDepth > 0
                ? dragView.targetDepth - 1
                : -1;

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
                      ? "transform 175ms cubic-bezier(0.22, 1, 0.36, 1)"
                      : undefined,
                  boxSizing: "border-box",
                }}
              >
                <TodoItemRow
                  item={item}
                  depth={depth}
                  isLastRow={isLastRow}
                  isCompleted={isItemCompletedToday(item, todayCompletions)}
                  isTodaySkipped={Boolean(todayCompletions?.[item.id]?.skipped)}
                  activeTags={activeTags}
                  dragAllowed={dragAllowed}
                  isPressing={pressingItemId === item.id}
                  isDragSource={Boolean(isPlaceholder)}
                  isSettlingSource={settlingCard?.item.id === item.id}
                  highlightGuideDepth={highlightGuideDepth}
                  onOpenDetail={handleOpenDetail}
                  onToggleComplete={handleToggleComplete}
                  onOpenActions={handleOpenActions}
                  selectionMode={selectionMode}
                  selected={selectedIds?.has(row.item.id)}
                  onToggleSelection={onToggleSelection}
                  onRowTouchStart={handleRowTouchStart}
                  onRowPointerDown={handleRowPointerDown}
                  suppressTapRef={suppressTapRef}
                />
                {isPlaceholder && dragView ? (
                  <TodoDropGuide
                    depth={depth}
                    parentTitle={activeDropParent ? activeDropParent.item.title : null}
                  />
                ) : null}
              </div>
            );
          })}
        </div>
      </div>

      {dragView ? (
        <TodoDragGhostCard
          dragView={dragView}
          isCompleted={isItemCompletedToday(dragView.session.draggedRow.item, todayCompletions)}
          isTodaySkipped={Boolean(todayCompletions?.[dragView.session.draggedRow.item.id]?.skipped)}
          activeTags={activeTags}
          ghostRef={ghostElRef}
        />
      ) : settlingCard ? (
        <TodoSettlingGhostCard settling={settlingCard} />
      ) : null}
    </div>
  );
}

export default TodoItemTree;
