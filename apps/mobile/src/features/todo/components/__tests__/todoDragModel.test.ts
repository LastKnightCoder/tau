import { describe, expect, it } from "vitest";
import type { TodoItem } from "../../../../types";
import {
  INDENT_STEP_PX,
  applyOptimisticMoveAndReorder,
  buildSlotOffsets,
  buildTreeDropPayload,
  buildTreeRows,
  prepareTreeDragSession,
  resolveTreeDropParent,
  resolveTreeInsertIndex,
  resolveTreeTargetDepth,
} from "../todoDragModel";

function makeTodo(overrides: Partial<TodoItem> & { id: number }): TodoItem {
  return {
    id: overrides.id,
    groupId: overrides.groupId ?? 1,
    parentId: overrides.parentId ?? null,
    title: overrides.title ?? `Task ${overrides.id}`,
    type: overrides.type ?? "normal",
    dueAt: overrides.dueAt,
    completedAt: overrides.completedAt,
    isCompleted: overrides.isCompleted ?? false,
    sortIndex: overrides.sortIndex ?? overrides.id * 1024,
    isArchived: false,
    createTime: overrides.createTime ?? overrides.id,
    updateTime: overrides.updateTime ?? overrides.id,
    priority: overrides.priority ?? "none",
    tags: overrides.tags ?? [],
  };
}

describe("todoDragModel 树形拖拽与乐观重排边界", () => {
  it("父项与首子项之间的槽位强制落为首子项，子树末尾支持横滑在三级落点间切换", () => {
    // 树结构：A(0) -> [A1(1), A2(1)], B(0), C(0)
    const items = [
      makeTodo({ id: 1, sortIndex: 1024 }),
      makeTodo({ id: 11, parentId: 1, sortIndex: 1024 }),
      makeTodo({ id: 12, parentId: 1, sortIndex: 2048 }),
      makeTodo({ id: 2, sortIndex: 2048 }),
      makeTodo({ id: 3, sortIndex: 3072 }),
    ];
    const rows = buildTreeRows(items);
    const session = prepareTreeDragSession(rows, 3);
    if (!session) throw new Error("会话初始化失败");

    // 槽位 1 位于父项 A(0) 与首子项 A1(1) 之间：前序树不允许在此处落为 depth=0，否则会拆断 A 与 A1
    const betweenParentAndFirstChild = resolveTreeTargetDepth({
      remainingRows: session.remainingRows,
      insertIndex: 1,
      initialDepth: session.initialDepth,
      deltaX: -80,
    });
    expect(betweenParentAndFirstChild).toEqual({
      targetDepth: 1,
      minDepth: 1,
      maxDepth: 1,
    });
    expect(
      buildTreeDropPayload({
        session,
        insertIndex: 1,
        targetDepth: betweenParentAndFirstChild.targetDepth,
        allItems: items,
      })
    ).toEqual({
      id: 3,
      toGroupId: 1,
      toParentId: 1,
      afterId: undefined,
      beforeId: 11,
    });

    // 槽位 3 位于末子项 A2(1) 与根项 B(0) 之间：可按水平位移落为根级(0)、A 的末子项(1) 或 A2 的子项(2)
    const asRoot = resolveTreeTargetDepth({
      remainingRows: session.remainingRows,
      insertIndex: 3,
      initialDepth: 0,
      deltaX: 0,
    });
    expect(asRoot.targetDepth).toBe(0);
    expect(
      buildTreeDropPayload({ session, insertIndex: 3, targetDepth: 0, allItems: items })
    ).toEqual({
      id: 3,
      toGroupId: 1,
      toParentId: null,
      afterId: 1,
      beforeId: 2,
    });

    const asSiblingSubtask = resolveTreeTargetDepth({
      remainingRows: session.remainingRows,
      insertIndex: 3,
      initialDepth: 0,
      deltaX: INDENT_STEP_PX + 2,
    });
    expect(asSiblingSubtask.targetDepth).toBe(1);
    expect(
      buildTreeDropPayload({ session, insertIndex: 3, targetDepth: 1, allItems: items })
    ).toEqual({
      id: 3,
      toGroupId: 1,
      toParentId: 1,
      afterId: 12,
      beforeId: undefined,
    });
    expect(resolveTreeDropParent(session.remainingRows, 3, 0)).toBeNull();
    expect(resolveTreeDropParent(session.remainingRows, 3, 1)?.item.id).toBe(1);
    expect(resolveTreeDropParent(session.remainingRows, 3, 2)?.item.id).toBe(12);

    const asGrandchild = resolveTreeTargetDepth({
      remainingRows: session.remainingRows,
      insertIndex: 3,
      initialDepth: 0,
      deltaX: INDENT_STEP_PX * 2 + 4,
    });
    expect(asGrandchild.targetDepth).toBe(2);
    expect(
      buildTreeDropPayload({ session, insertIndex: 3, targetDepth: 2, allItems: items })
    ).toEqual({
      id: 3,
      toGroupId: 1,
      toParentId: 12,
      afterId: undefined,
      beforeId: undefined,
    });
  });

  it("拖拽父节点时整棵子树一并抽离，不能落入自身后代且原位松手不触发写入", () => {
    const items = [
      makeTodo({ id: 1, sortIndex: 1024 }),
      makeTodo({ id: 11, parentId: 1, sortIndex: 1024 }),
      makeTodo({ id: 111, parentId: 11, sortIndex: 1024 }),
      makeTodo({ id: 2, sortIndex: 2048 }),
    ];
    const session = prepareTreeDragSession(buildTreeRows(items), 1);
    if (!session) throw new Error("会话初始化失败");

    expect(session.subtreeChildCount).toBe(2);
    expect(session.remainingRows.map(r => r.item.id)).toEqual([2]);
    expect(
      buildTreeDropPayload({
        session,
        insertIndex: session.initialInsertIndex,
        targetDepth: session.initialDepth,
        allItems: items,
      })
    ).toBeNull();
  });

  it("高行跨越矮行时按剩余行静态中线与迟滞带切换槽位，临界悬停不往返抖动", () => {
    // 被拖高行 96px 越过 48px 矮行：中线在 24px，+4px 迟滞后切换到槽位 1，回退几像素仍稳定保持在槽位 1
    const heights = [48, 64];
    const offsets = buildSlotOffsets(heights);

    const beforeCross = resolveTreeInsertIndex(heights, offsets, 26, 0);
    expect(beforeCross).toBe(0);

    const crossed = resolveTreeInsertIndex(heights, offsets, 29, beforeCross);
    expect(crossed).toBe(1);

    const slightPullBack = resolveTreeInsertIndex(heights, offsets, 22, crossed);
    expect(slightPullBack).toBe(1);

    const crossedBackUp = resolveTreeInsertIndex(heights, offsets, 19, slightPullBack);
    expect(crossedBackUp).toBe(0);
  });

  it("乐观重排同步迁移后代分组并在原分组局部缓存中剔除整棵迁出子树", () => {
    const items = [
      makeTodo({ id: 1, groupId: 10, sortIndex: 1024 }),
      makeTodo({ id: 11, groupId: 10, parentId: 1, sortIndex: 1024 }),
      makeTodo({ id: 2, groupId: 20, sortIndex: 1024 }),
    ];
    const payload = {
      id: 1,
      toGroupId: 20,
      toParentId: 2,
    };

    const allCache = applyOptimisticMoveAndReorder(items, payload);
    expect(allCache.find(i => i.id === 1)).toMatchObject({ groupId: 20, parentId: 2 });
    expect(allCache.find(i => i.id === 11)).toMatchObject({ groupId: 20, parentId: 1 });

    const oldGroupCache = applyOptimisticMoveAndReorder(
      items.filter(i => i.groupId === 10),
      payload,
      10
    );
    expect(oldGroupCache).toEqual([]);
  });

  it("各级列表优先展示未完成任务并按最近完成时间将已完成沉底，拖拽边界不越入已完成区", () => {
    const items = [
      // 已完成项拥有更小的历史 sortIndex，仍须沉到所有未完成项之后
      makeTodo({ id: 1, sortIndex: 512, isCompleted: true, completedAt: 100 }),
      makeTodo({ id: 2, sortIndex: 1024, isCompleted: false }),
      makeTodo({ id: 21, parentId: 2, sortIndex: 512, isCompleted: true, completedAt: 300 }),
      makeTodo({ id: 22, parentId: 2, sortIndex: 1024, isCompleted: false }),
      makeTodo({ id: 3, sortIndex: 2048, isCompleted: false }),
      makeTodo({ id: 4, sortIndex: 3072, isCompleted: true, completedAt: 500 }),
    ];

    const rows = buildTreeRows(items);
    // 根级未完成 [2, 3] 在前，子级未完成 [22] 在已完成 [21] 前；根级已完成按 completedAt 倒序 [4(500), 1(100)]
    expect(rows.map(r => r.item.id)).toEqual([2, 22, 21, 3, 4, 1]);

    // 已完成项不可起拖
    expect(prepareTreeDragSession(rows, 1)).toBeNull();

    // 拖拽未完成项 2 向下越过所有行时，最大槽位停在已完成根项 [4, 1] 上方，且不会把已完成项作为 beforeId
    const session = prepareTreeDragSession(rows, 2);
    if (!session) throw new Error("未完成项起拖失败");
    expect(session.remainingRows.map(r => r.item.id)).toEqual([3, 4, 1]);
    expect(session.maxInsertIndex).toBe(1);

    const heights = [60, 60, 60];
    const offsets = buildSlotOffsets(heights);
    const clampedSlot = resolveTreeInsertIndex(heights, offsets, 999, 0, session.maxInsertIndex);
    expect(clampedSlot).toBe(1);
    expect(
      buildTreeDropPayload({
        session,
        insertIndex: clampedSlot,
        targetDepth: 0,
        allItems: items,
      })
    ).toEqual({
      id: 2,
      toGroupId: 1,
      toParentId: null,
      afterId: 3,
      beforeId: undefined,
    });
  });
});
