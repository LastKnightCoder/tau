import type { MoveAndReorderTodoItemPayload, TodoItem } from "../../../types";

export const INDENT_STEP_PX = 28;
export const INDENT_HYSTERESIS_PX = 6;
export const SLOT_HYSTERESIS_PX = 4;
export const MAX_VISUAL_TREE_DEPTH = 5;

export type TreeRow = {
  item: TodoItem;
  depth: number;
};

export type DragDisplayRow = TreeRow & {
  isPlaceholder?: boolean;
  subtreeChildCount?: number;
};

export type TreeCompletionLookup = {
  isCompleted?: (item: TodoItem) => boolean;
  completedAt?: (item: TodoItem) => number | null | undefined;
};

export type TreeDragSession = {
  draggedRow: TreeRow;
  subtreeChildCount: number;
  subtreeIds: ReadonlySet<number>;
  remainingRows: TreeRow[];
  /** 允许落入的最大槽位下标（拦截在已完成根任务段上方，防止未完成项拖入已完成区后弹回） */
  maxInsertIndex: number;
  initialInsertIndex: number;
  initialDepth: number;
};

export function sortByOrder(a: TodoItem, b: TodoItem): number {
  if (a.sortIndex !== b.sortIndex) {
    return a.sortIndex - b.sortIndex;
  }
  return a.createTime - b.createTime;
}

function resolveIsCompleted(item: TodoItem, lookup?: TreeCompletionLookup): boolean {
  return lookup?.isCompleted ? lookup.isCompleted(item) : item.isCompleted;
}

function resolveCompletedAt(
  item: TodoItem,
  lookup?: TreeCompletionLookup
): number | null | undefined {
  return lookup?.completedAt ? lookup.completedAt(item) : item.completedAt;
}

/**
 * 同层待办排序：未完成始终优先排在已完成之前；
 * 未完成项按手动 sortIndex 排列，已完成项按最近完成时间倒序沉底（同桌面口径）。
 */
export function compareTodoSiblings(
  a: TodoItem,
  b: TodoItem,
  lookup?: TreeCompletionLookup
): number {
  const doneA = resolveIsCompleted(a, lookup);
  const doneB = resolveIsCompleted(b, lookup);
  if (doneA !== doneB) {
    return doneA ? 1 : -1;
  }
  if (doneA && doneB) {
    const timeA = resolveCompletedAt(a, lookup) ?? 0;
    const timeB = resolveCompletedAt(b, lookup) ?? 0;
    if (timeA !== timeB) {
      return timeB - timeA;
    }
  }
  return sortByOrder(a, b);
}

/**
 * 将扁平待办构建为前序深度列表；每一层均保持「未完成在前、已完成沉底」，并防御孤儿父引用与环引用。
 */
export function buildTreeRows(
  items: readonly TodoItem[],
  lookup?: TreeCompletionLookup
): TreeRow[] {
  const idSet = new Set(items.map(item => item.id));
  const childrenMap = new Map<number | null, TodoItem[]>();
  for (const item of items) {
    const rawParent = item.parentId ?? null;
    const parentKey =
      rawParent != null && idSet.has(rawParent) && rawParent !== item.id ? rawParent : null;
    const list = childrenMap.get(parentKey);
    if (list) {
      list.push(item);
    } else {
      childrenMap.set(parentKey, [item]);
    }
  }
  for (const [, list] of childrenMap) {
    list.sort((a, b) => compareTodoSiblings(a, b, lookup));
  }

  const rows: TreeRow[] = [];
  const visited = new Set<number>();
  const visit = (parentId: number | null, depth: number) => {
    const children = childrenMap.get(parentId) ?? [];
    for (const child of children) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      rows.push({ item: child, depth });
      visit(child.id, depth + 1);
    }
  };
  visit(null, 0);

  if (visited.size < items.length) {
    const leftovers = items
      .filter(item => !visited.has(item.id))
      .sort((a, b) => compareTodoSiblings(a, b, lookup));
    for (const item of leftovers) {
      rows.push({ item, depth: 0 });
    }
  }

  return rows;
}

/**
 * 起拖时抽离被拖节点及其整棵子树；已完成项不参与手动重排（避免与未完成优先规则冲突）。
 */
export function prepareTreeDragSession(
  rows: readonly TreeRow[],
  draggedId: number,
  lookup?: TreeCompletionLookup
): TreeDragSession | null {
  const startIndex = rows.findIndex(row => row.item.id === draggedId);
  if (startIndex < 0) {
    return null;
  }
  const draggedRow = rows[startIndex];
  if (resolveIsCompleted(draggedRow.item, lookup)) {
    return null;
  }
  const initialDepth = draggedRow.depth;
  let endIndex = startIndex + 1;
  while (endIndex < rows.length && rows[endIndex].depth > initialDepth) {
    endIndex += 1;
  }

  const subtreeRows = rows.slice(startIndex, endIndex);
  const subtreeIds = new Set(subtreeRows.map(row => row.item.id));
  const remainingRows = [...rows.slice(0, startIndex), ...rows.slice(endIndex)];

  const firstCompletedRootIndex = remainingRows.findIndex(
    row => row.depth === 0 && resolveIsCompleted(row.item, lookup)
  );
  const maxInsertIndex =
    firstCompletedRootIndex >= 0 ? firstCompletedRootIndex : remainingRows.length;
  const initialInsertIndex = Math.min(startIndex, maxInsertIndex);

  return {
    draggedRow,
    subtreeChildCount: subtreeRows.length - 1,
    subtreeIds,
    remainingRows,
    maxInsertIndex,
    initialInsertIndex,
    initialDepth,
  };
}

export function buildSlotOffsets(heights: readonly number[]): number[] {
  const offsets = new Array<number>(heights.length + 1);
  offsets[0] = 0;
  for (let i = 0; i < heights.length; i += 1) {
    offsets[i + 1] = offsets[i] + heights[i];
  }
  return offsets;
}

/**
 * 按剩余行静态中线与迟滞带计算插入槽位，并夹紧在未完成区内（<= maxInsertIndex）。
 */
export function resolveTreeInsertIndex(
  heights: readonly number[],
  slotOffsets: readonly number[],
  draggedTop: number,
  prevInsertIndex: number,
  maxInsertIndex = heights.length
): number {
  const maxSlot = Math.max(0, Math.min(heights.length, maxInsertIndex));
  let index = Math.max(0, Math.min(maxSlot, prevInsertIndex));

  while (
    index < maxSlot &&
    draggedTop > slotOffsets[index] + heights[index] / 2 + SLOT_HYSTERESIS_PX
  ) {
    index += 1;
  }
  while (
    index > 0 &&
    draggedTop < slotOffsets[index - 1] + heights[index - 1] / 2 - SLOT_HYSTERESIS_PX
  ) {
    index -= 1;
  }

  return index;
}

function findParentAtDepth(
  rows: readonly TreeRow[],
  insertIndex: number,
  parentDepth: number
): TreeRow | undefined {
  for (let i = insertIndex - 1; i >= 0; i -= 1) {
    if (rows[i].depth === parentDepth) return rows[i];
  }
  return undefined;
}

/**
 * 解析当前插入槽位与目标层级所归属的未完成父任务行（根层级返回 null）。
 */
export function resolveTreeDropParent(
  remainingRows: readonly TreeRow[],
  insertIndex: number,
  targetDepth: number,
  lookup?: TreeCompletionLookup
): TreeRow | null {
  if (targetDepth <= 0) {
    return null;
  }
  const parentRow = findParentAtDepth(remainingRows, insertIndex, targetDepth - 1);
  if (!parentRow || resolveIsCompleted(parentRow.item, lookup)) {
    return null;
  }
  return parentRow;
}

function hasCompletedPreviousSiblingAtDepth(
  rows: readonly TreeRow[],
  insertIndex: number,
  depth: number,
  lookup?: TreeCompletionLookup
): boolean {
  for (let i = insertIndex - 1; i >= 0; i -= 1) {
    const candidate = rows[i];
    if (candidate.depth < depth) return false;
    if (candidate.depth === depth) {
      return resolveIsCompleted(candidate.item, lookup);
    }
  }
  return false;
}

/**
 * 根据插入槽位上下文计算合法缩进区间 [minDepth, maxDepth]，并结合水平拖拽位移与迟滞算出目标层级。
 * 额外排除将未完成项挂到已完成父项下或排到已完成同级子项之后的无效层级。
 */
export function resolveTreeTargetDepth(args: {
  remainingRows: readonly TreeRow[];
  insertIndex: number;
  initialDepth: number;
  deltaX: number;
  prevTargetDepth?: number;
  lookup?: TreeCompletionLookup;
}): { targetDepth: number; minDepth: number; maxDepth: number } {
  const { remainingRows, insertIndex, initialDepth, deltaX, prevTargetDepth, lookup } = args;
  const prevRow = insertIndex > 0 ? remainingRows[insertIndex - 1] : null;
  const nextRow = insertIndex < remainingRows.length ? remainingRows[insertIndex] : null;

  const minDepth = nextRow && !resolveIsCompleted(nextRow.item, lookup) ? nextRow.depth : 0;
  const rawMaxDepth = prevRow ? prevRow.depth + 1 : 0;
  let maxDepth = Math.max(minDepth, Math.min(rawMaxDepth, MAX_VISUAL_TREE_DEPTH));

  while (maxDepth > minDepth) {
    const parentRow =
      maxDepth > 0 ? findParentAtDepth(remainingRows, insertIndex, maxDepth - 1) : undefined;
    const parentCompleted = parentRow ? resolveIsCompleted(parentRow.item, lookup) : false;
    const afterCompletedSibling = hasCompletedPreviousSiblingAtDepth(
      remainingRows,
      insertIndex,
      maxDepth,
      lookup
    );
    if (!parentCompleted && !afterCompletedSibling) {
      break;
    }
    maxDepth -= 1;
  }

  let desiredDepth = initialDepth + Math.trunc(deltaX / INDENT_STEP_PX);

  if (prevTargetDepth !== undefined) {
    const prevDeltaLevels = prevTargetDepth - initialDepth;
    if (desiredDepth < prevTargetDepth && prevDeltaLevels > 0) {
      const dropThreshold = prevDeltaLevels * INDENT_STEP_PX - INDENT_HYSTERESIS_PX;
      if (deltaX >= dropThreshold) {
        desiredDepth = prevTargetDepth;
      }
    } else if (desiredDepth > prevTargetDepth && prevDeltaLevels < 0) {
      const riseThreshold = prevDeltaLevels * INDENT_STEP_PX + INDENT_HYSTERESIS_PX;
      if (deltaX <= riseThreshold) {
        desiredDepth = prevTargetDepth;
      }
    }
  }

  const targetDepth = Math.max(minDepth, Math.min(maxDepth, desiredDepth));
  return { targetDepth, minDepth, maxDepth };
}

export function buildDragDisplayRows(
  session: TreeDragSession,
  insertIndex: number,
  targetDepth: number
): DragDisplayRow[] {
  const clampedIndex = Math.max(0, Math.min(session.maxInsertIndex, insertIndex));
  const placeholder: DragDisplayRow = {
    item: session.draggedRow.item,
    depth: targetDepth,
    isPlaceholder: true,
    subtreeChildCount: session.subtreeChildCount,
  };
  return [
    ...session.remainingRows.slice(0, clampedIndex),
    placeholder,
    ...session.remainingRows.slice(clampedIndex),
  ];
}

function findNearestUncompletedRootBefore(
  rows: readonly TreeRow[],
  insertIndex: number,
  lookup?: TreeCompletionLookup
): TreeRow | undefined {
  for (let i = insertIndex - 1; i >= 0; i -= 1) {
    if (rows[i].depth === 0 && !resolveIsCompleted(rows[i].item, lookup)) return rows[i];
  }
  return undefined;
}

/**
 * 将最终槽位与目标缩进换算为后端 moveAndReorder 载荷；
 * beforeId / afterId 仅取未完成同级项，避免已完成项的历史 sortIndex 干扰新顺序计算。
 */
export function buildTreeDropPayload(args: {
  session: TreeDragSession;
  insertIndex: number;
  targetDepth: number;
  allItems: readonly TodoItem[];
  lookup?: TreeCompletionLookup;
}): MoveAndReorderTodoItemPayload | null {
  const { session, insertIndex, targetDepth, allItems, lookup } = args;
  const clampedIndex = Math.max(0, Math.min(session.maxInsertIndex, insertIndex));
  if (clampedIndex === session.initialInsertIndex && targetDepth === session.initialDepth) {
    return null;
  }

  const { remainingRows, draggedRow } = session;
  const draggedItem = draggedRow.item;

  let toParentId: number | null = null;
  let toGroupId = draggedItem.groupId;

  if (targetDepth > 0) {
    const parentRow = findParentAtDepth(remainingRows, clampedIndex, targetDepth - 1);
    if (
      !parentRow ||
      session.subtreeIds.has(parentRow.item.id) ||
      resolveIsCompleted(parentRow.item, lookup)
    ) {
      return null;
    }
    toParentId = parentRow.item.id;
    toGroupId = parentRow.item.groupId;
  } else {
    const prevRoot = findNearestUncompletedRootBefore(remainingRows, clampedIndex, lookup);
    const nextRow = clampedIndex < remainingRows.length ? remainingRows[clampedIndex] : undefined;
    const nextRoot =
      nextRow && nextRow.depth === 0 && !resolveIsCompleted(nextRow.item, lookup)
        ? nextRow
        : undefined;
    if (
      prevRoot?.item.groupId === draggedItem.groupId ||
      nextRoot?.item.groupId === draggedItem.groupId ||
      (!prevRoot && !nextRoot)
    ) {
      toGroupId = draggedItem.groupId;
    } else {
      toGroupId = prevRoot?.item.groupId ?? nextRoot?.item.groupId ?? draggedItem.groupId;
    }
  }

  if (toParentId != null) {
    const byId = new Map(allItems.map(item => [item.id, item]));
    let cursor: number | null = toParentId;
    const seen = new Set<number>();
    while (cursor != null) {
      if (cursor === draggedItem.id || session.subtreeIds.has(cursor)) {
        return null;
      }
      if (seen.has(cursor)) break;
      seen.add(cursor);
      cursor = byId.get(cursor)?.parentId ?? null;
    }
  }

  let afterId: number | undefined;
  for (let i = clampedIndex - 1; i >= 0; i -= 1) {
    const candidate = remainingRows[i];
    if (candidate.depth < targetDepth) break;
    if (
      candidate.depth === targetDepth &&
      !resolveIsCompleted(candidate.item, lookup) &&
      (toParentId !== null || candidate.item.groupId === toGroupId)
    ) {
      afterId = candidate.item.id;
      break;
    }
  }

  let beforeId: number | undefined;
  for (let i = clampedIndex; i < remainingRows.length; i += 1) {
    const candidate = remainingRows[i];
    if (candidate.depth < targetDepth) break;
    if (
      candidate.depth === targetDepth &&
      !resolveIsCompleted(candidate.item, lookup) &&
      (toParentId !== null || candidate.item.groupId === toGroupId)
    ) {
      beforeId = candidate.item.id;
      break;
    }
  }

  return {
    id: draggedItem.id,
    toGroupId,
    toParentId,
    beforeId,
    afterId,
  };
}

function collectDescendantIds(items: readonly TodoItem[], rootId: number): Set<number> {
  const childrenByParent = new Map<number, number[]>();
  for (const item of items) {
    if (item.parentId == null) continue;
    const list = childrenByParent.get(item.parentId);
    if (list) list.push(item.id);
    else childrenByParent.set(item.parentId, [item.id]);
  }
  const descendants = new Set<number>();
  const queue = [...(childrenByParent.get(rootId) ?? [])];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined || current === rootId || descendants.has(current)) continue;
    descendants.add(current);
    const next = childrenByParent.get(current);
    if (next) queue.push(...next);
  }
  return descendants;
}

/**
 * 乐观应用拖拽重排与父子层级变更（含子树跨目录迁移），消除松手到异步落库之间的回弹闪烁。
 */
export function applyOptimisticMoveAndReorder(
  items: readonly TodoItem[],
  payload: MoveAndReorderTodoItemPayload,
  filterGroupId?: number
): TodoItem[] {
  const dragged = items.find(item => item.id === payload.id);
  if (!dragged) {
    return [...items];
  }
  const descendantIds = collectDescendantIds(items, payload.id);
  const targetParentId = payload.toParentId ?? null;
  if (
    targetParentId != null &&
    (targetParentId === payload.id || descendantIds.has(targetParentId))
  ) {
    return [...items];
  }

  const movedDragged: TodoItem = {
    ...dragged,
    groupId: payload.toGroupId,
    parentId: targetParentId,
  };

  const siblings = items
    .filter(
      item =>
        item.id !== payload.id &&
        item.groupId === payload.toGroupId &&
        (item.parentId ?? null) === targetParentId
    )
    .sort(sortByOrder);

  let insertAt = siblings.length;
  if (payload.beforeId != null) {
    const beforeIdx = siblings.findIndex(item => item.id === payload.beforeId);
    if (beforeIdx >= 0) {
      insertAt = beforeIdx;
    } else if (payload.afterId != null) {
      const afterIdx = siblings.findIndex(item => item.id === payload.afterId);
      if (afterIdx >= 0) insertAt = afterIdx + 1;
    }
  } else if (payload.afterId != null) {
    const afterIdx = siblings.findIndex(item => item.id === payload.afterId);
    if (afterIdx >= 0) {
      insertAt = afterIdx + 1;
    }
  }

  const orderedSiblings = [
    ...siblings.slice(0, insertAt),
    movedDragged,
    ...siblings.slice(insertAt),
  ];
  const nextSortById = new Map<number, number>();
  orderedSiblings.forEach((sibling, idx) => {
    nextSortById.set(sibling.id, (idx + 1) * 1024);
  });

  const nextItems: TodoItem[] = [];
  for (const item of items) {
    let updated = item;
    if (item.id === payload.id) {
      updated = {
        ...movedDragged,
        sortIndex: nextSortById.get(item.id) ?? movedDragged.sortIndex,
      };
    } else if (descendantIds.has(item.id) && item.groupId !== payload.toGroupId) {
      updated = {
        ...item,
        groupId: payload.toGroupId,
      };
    } else {
      const nextSort = nextSortById.get(item.id);
      if (nextSort !== undefined) {
        updated = {
          ...item,
          sortIndex: nextSort,
        };
      }
    }

    if (filterGroupId !== undefined && updated.groupId !== filterGroupId) {
      continue;
    }
    nextItems.push(updated);
  }

  return nextItems;
}

export function resolveAutoScrollSpeed(
  clientY: number,
  viewport: { top: number; bottom: number },
  edgeZone = 68,
  maxSpeed = 15
): number {
  if (edgeZone <= 0) return 0;
  const topDepth = viewport.top + edgeZone - clientY;
  if (topDepth > 0) return -maxSpeed * Math.min(1, topDepth / edgeZone);
  const bottomDepth = clientY - (viewport.bottom - edgeZone);
  if (bottomDepth > 0) return maxSpeed * Math.min(1, bottomDepth / edgeZone);
  return 0;
}
