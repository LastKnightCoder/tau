import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nRuntimeProvider } from "@tau/i18n/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mobileI18n } from "../../../../services/i18n";
import type { MoveAndReorderTodoItemPayload, TodoItem } from "../../../../types";
import { TodoItemTree } from "../TodoItemTree";

function makeTodo(overrides: Partial<TodoItem> & { id: number }): TodoItem {
  return {
    id: overrides.id,
    groupId: overrides.groupId ?? 1,
    parentId: overrides.parentId ?? null,
    title: overrides.title ?? `任务 ${overrides.id}`,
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

function dispatchTouchOn(
  target: Element,
  type: "touchstart" | "touchmove" | "touchend" | "touchcancel",
  x: number,
  y: number,
  identifier = 1
): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const point = { identifier, clientX: x, clientY: y };
  Object.defineProperty(event, "touches", {
    value: type === "touchend" || type === "touchcancel" ? [] : [point],
  });
  Object.defineProperty(event, "changedTouches", {
    value: [point],
  });
  target.dispatchEvent(event);
  return event;
}

describe("TodoItemTree 触摸长按重排与触点保活回归", () => {
  let host: HTMLDivElement;
  let scrollEl: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    host = document.createElement("div");
    scrollEl = document.createElement("div");
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (
      this: HTMLElement
    ) {
      return this === scrollEl ? 640 : 68;
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(375);
    scrollEl.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        right: 375,
        bottom: 640,
        width: 375,
        height: 640,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    host.appendChild(scrollEl);
    document.body.appendChild(host);
    root = createRoot(scrollEl);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // 事故回归：WebView 的 touchmove / touchend 永久派发给 touchstart 命中的原始 DOM 节点；
  // 若起拖替换卸载了被按住的任务行，事件在游离节点断链会导致列表滚动且松手永远无法结束拖拽。
  it("起拖后原触点节点保持挂载，同一触点派发 touchmove 阻止滚动并在 touchend 提交重排且可连续再次起拖", async () => {
    const items = [
      makeTodo({ id: 1, title: "第一项", dueAt: 1_760_000_000_000, tags: ["发版"] }),
      makeTodo({ id: 2, title: "第二项" }),
      makeTodo({ id: 3, title: "第三项" }),
    ];
    const scrollRef = createRef<HTMLDivElement>();
    scrollRef.current = scrollEl;

    const onOpenDetail = vi.fn();
    const onMoveAndReorder = vi
      .fn<(payload: MoveAndReorderTodoItemPayload) => Promise<void>>()
      .mockResolvedValue(undefined);

    await act(async () => {
      root.render(
        <I18nRuntimeProvider runtime={mobileI18n}>
          <TodoItemTree
            items={items}
            scrollContainerRef={scrollRef}
            onOpenDetail={onOpenDetail}
            onToggleComplete={vi.fn()}
            onOpenActions={vi.fn()}
            onMoveAndReorder={onMoveAndReorder}
          />
        </I18nRuntimeProvider>
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(32);
    });

    const row1 = scrollEl.querySelector<HTMLElement>('[data-todo-row-id="1"]');
    const row2 = scrollEl.querySelector<HTMLElement>('[data-todo-row-id="2"]');
    const row3 = scrollEl.querySelector<HTMLElement>('[data-todo-row-id="3"]');
    if (!row1 || !row2 || !row3) {
      throw new Error("待办列表行未渲染");
    }

    for (const [index, node] of [row1, row2, row3].entries()) {
      Object.defineProperty(node, "offsetHeight", { configurable: true, value: 68 });
      node.getBoundingClientRect = () =>
        ({
          left: 16,
          top: index * 68,
          right: 359,
          bottom: (index + 1) * 68,
          width: 343,
          height: 68,
          x: 16,
          y: index * 68,
          toJSON: () => ({}),
        }) as DOMRect;
    }

    const touchedTitleButton = row1.querySelectorAll("button")[1];
    if (!touchedTitleButton) {
      throw new Error("未找到行标题触点按钮");
    }

    await act(async () => {
      dispatchTouchOn(touchedTitleButton, "touchstart", 100, 34);
      await vi.advanceTimersByTimeAsync(400);
    });

    // 关键契约 1：进入拖拽态后原始触点节点必须保持在文档树内，且浮卡完整携带任务元信息
    expect(touchedTitleButton.isConnected).toBe(true);
    const ghost = document.body.querySelector<HTMLElement>('[data-todo-drag-ghost="true"]');
    expect(ghost).not.toBeNull();
    expect(ghost?.textContent).toContain("第一项");
    expect(ghost?.textContent).toContain("发版");

    // 关键契约 2：在原触点引用上继续派发 touchmove，必须成功 preventDefault 拦住原生滚屏并更新落点与缩进
    let moveEvent: Event | undefined;
    await act(async () => {
      moveEvent = dispatchTouchOn(touchedTitleButton, "touchmove", 136, 112);
    });
    expect(moveEvent?.defaultPrevented).toBe(true);
    expect(touchedTitleButton.isConnected).toBe(true);
    expect(
      scrollEl.querySelector('[data-todo-drop-slot="true"]')?.getAttribute("data-drop-depth")
    ).toBe("1");

    // 关键契约 3：在原触点引用上派发 touchend 立即结束拖拽并提交父子重排载荷，且抑制松手后的合成点击
    await act(async () => {
      dispatchTouchOn(touchedTitleButton, "touchend", 136, 112);
    });
    expect(document.body.querySelector('[data-todo-drag-ghost="true"]')).toBeNull();
    expect(onMoveAndReorder).toHaveBeenCalledExactlyOnceWith({
      id: 1,
      toGroupId: 1,
      toParentId: 2,
      afterId: undefined,
      beforeId: undefined,
    });

    await act(async () => {
      touchedTitleButton.click();
    });
    expect(onOpenDetail).not.toHaveBeenCalled();

    // 落槽动画收尾后状态彻底归零，允许发起下一次长按拖拽（防状态残留锁死）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(document.body.querySelector('[data-todo-drag-settling="true"]')).toBeNull();

    const row2TitleButton = row2.querySelectorAll("button")[1];
    if (!row2TitleButton) {
      throw new Error("未找到第二行触点按钮");
    }
    await act(async () => {
      dispatchTouchOn(row2TitleButton, "touchstart", 100, 100);
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(document.body.querySelector('[data-todo-drag-ghost="true"]')).not.toBeNull();
    await act(async () => {
      dispatchTouchOn(row2TitleButton, "touchend", 100, 100);
      await vi.advanceTimersByTimeAsync(200);
    });
  });

  it("达到长按阈值前手指滑动超过容差时立即让位给原生列表滚动，不进入拖拽态", async () => {
    const items = [makeTodo({ id: 1, title: "第一项" }), makeTodo({ id: 2, title: "第二项" })];
    const scrollRef = createRef<HTMLDivElement>();
    scrollRef.current = scrollEl;
    const onMoveAndReorder = vi
      .fn<(payload: MoveAndReorderTodoItemPayload) => Promise<void>>()
      .mockResolvedValue(undefined);

    await act(async () => {
      root.render(
        <I18nRuntimeProvider runtime={mobileI18n}>
          <TodoItemTree
            items={items}
            scrollContainerRef={scrollRef}
            onOpenDetail={vi.fn()}
            onToggleComplete={vi.fn()}
            onOpenActions={vi.fn()}
            onMoveAndReorder={onMoveAndReorder}
          />
        </I18nRuntimeProvider>
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(32);
    });

    const row1 = scrollEl.querySelector<HTMLElement>('[data-todo-row-id="1"]');
    const touchedButton = row1?.querySelectorAll("button")[1];
    if (!touchedButton) {
      throw new Error("未找到行触点按钮");
    }

    let scrollMoveEvent: Event | undefined;
    await act(async () => {
      dispatchTouchOn(touchedButton, "touchstart", 120, 180);
      await vi.advanceTimersByTimeAsync(150);
      scrollMoveEvent = dispatchTouchOn(touchedButton, "touchmove", 120, 205);
      await vi.advanceTimersByTimeAsync(400);
    });

    expect(scrollMoveEvent?.defaultPrevented).toBe(false);
    expect(document.body.querySelector('[data-todo-drag-ghost="true"]')).toBeNull();
    expect(onMoveAndReorder).not.toHaveBeenCalled();
  });
});
