/** @vitest-environment jsdom */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDomFindSource } from "@/components/GlobalFindBar/domFind";
import { getFindSource } from "@/components/GlobalFindBar/findOwner";
import { usePinnedCardsStore } from "@/services/pinned-cards";
import { PinnedCardsHost } from "../PinnedCardsHost";

const mocks = vi.hoisted(() => ({
  status: "ready" as "loading" | "ready" | "missing" | "error",
  doc: {
    id: 11,
    contentId: 101,
    content: [{ type: "paragraph", children: [{ text: "卡片标题摘要" }] }],
    createTime: 1,
    updateTime: 1,
  },
  contentById: {
    id: 101,
    content: [{ type: "paragraph", children: [{ text: "卡片标题摘要" }] }],
    count: 6,
    createTime: 1000,
    updateTime: 1000,
  } as {
    id: number;
    content: unknown[];
    count: number;
    createTime: number;
    updateTime: number;
  } | null,
  reload: vi.fn(),
  openContentInDock: vi.fn().mockResolvedValue(undefined),
  openEntity: vi.fn().mockResolvedValue(undefined),
  editorProps: [] as Array<{ readonly?: boolean; editingContext?: unknown; contentId?: number }>,
}));

vi.mock("@/features/editor-window/useEditorDocument", () => ({
  useEditorDocument: () => ({
    document: mocks.status === "ready" ? mocks.doc : null,
    status: mocks.status,
    saveState: "saved",
    updateFields: vi.fn(),
    reload: mocks.reload,
  }),
}));

vi.mock("@/commands", async importOriginal => {
  const actual = await importOriginal<typeof import("@/commands")>();
  return {
    ...actual,
    getContentById: vi.fn(async () => mocks.contentById),
  };
});

vi.mock("@/features/content-dock/openInDock", async importOriginal => {
  const actual = await importOriginal<typeof import("@/features/content-dock/openInDock")>();
  return {
    ...actual,
    openContentInDock: (...args: unknown[]) => mocks.openContentInDock(...args),
  };
});

vi.mock("@/services/open-content", async importOriginal => {
  const actual = await importOriginal<typeof import("@/services/open-content")>();
  return {
    ...actual,
    openEntity: (...args: unknown[]) => mocks.openEntity(...args),
  };
});

vi.mock("@/components/ContentEditor", () => ({
  default: (props: { readonly?: boolean; editingContext?: unknown; contentId?: number }) => {
    mocks.editorProps.push(props);
    return (
      <div data-mock-editor="" tabIndex={0}>
        隐藏正文关键词
      </div>
    );
  },
}));

vi.mock("@/components/EditorBottomSpace", () => ({ EditorBottomSpace: () => null }));

describe("PinnedCardsHost 行为契约", () => {
  let host: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    window.electron = { windowRole: "main" } as typeof window.electron;
    mocks.status = "ready";
    mocks.editorProps = [];
    mocks.reload.mockClear();
    mocks.openContentInDock.mockClear();
    mocks.openEntity.mockClear();
    mocks.doc = {
      id: 11,
      contentId: 101,
      content: [{ type: "paragraph", children: [{ text: "卡片标题摘要" }] }],
      createTime: 1,
      updateTime: 1,
    };
    mocks.contentById = {
      id: 101,
      content: [{ type: "paragraph", children: [{ text: "卡片标题摘要" }] }],
      count: 6,
      createTime: 1000,
      updateTime: 1000,
    };
    usePinnedCardsStore.getState().clearAll();
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    usePinnedCardsStore.getState().clearAll();
    delete (window as { electron?: unknown }).electron;
  });

  const renderHost = () => {
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <PinnedCardsHost />
        </QueryClientProvider>
      );
    });
  };

  it("首次从全局搜索钉出第一张浮卡时，星光层已就绪并正常生成星光节点", () => {
    const origAnimate = Element.prototype.animate;
    const spawned: Element[] = [];
    Element.prototype.animate = function mockAnimate() {
      if (this.tagName === "SPAN" && this.innerHTML.includes("<svg")) {
        spawned.push(this);
      }
      return {
        onfinish: null,
        oncancel: null,
        cancel: vi.fn(),
      } as unknown as Animation;
    };

    try {
      renderHost();

      act(() => {
        usePinnedCardsStore.getState().pin({
          contentId: 101,
          kind: "card",
          refId: 11,
          source: "search",
        });
      });

      expect(spawned.length).toBeGreaterThan(0);
    } finally {
      Element.prototype.animate = origAnimate;
    }
  });

  it("加载中或正文身份（contentId / createTime）失配时，拒绝挂载编辑器且禁用全部打开动作", async () => {
    // 1. 加载期间必须禁用打开右栏与打开页面按钮
    mocks.status = "loading";
    act(() => {
      usePinnedCardsStore.getState().pin({
        contentId: 101,
        kind: "card",
        refId: 11,
        source: "preview",
      });
    });
    renderHost();

    const buttonsWhileLoading = [...host.querySelectorAll<HTMLButtonElement>("button")];
    const [dockBtnLoading, pageBtnLoading] = buttonsWhileLoading;
    expect(dockBtnLoading.disabled).toBe(true);
    expect(pageBtnLoading.disabled).toBe(true);
    act(() => {
      dockBtnLoading.click();
      pageBtnLoading.click();
    });
    expect(mocks.openContentInDock).not.toHaveBeenCalled();
    expect(mocks.openEntity).not.toHaveBeenCalled();

    // 2. contentId 失配时必须拒绝挂载编辑器并禁用打开按钮
    mocks.status = "ready";
    mocks.doc = { ...mocks.doc, contentId: 202 };
    act(() => {
      usePinnedCardsStore.getState().clearAll();
      usePinnedCardsStore.getState().pin({
        contentId: 101,
        kind: "card",
        refId: 11,
        source: "preview",
      });
    });
    renderHost();

    expect(mocks.editorProps).toHaveLength(0);
    expect(host.querySelector("[data-mock-editor]")).toBeNull();
    expect(usePinnedCardsStore.getState().cards[0]?.missing).toBe(true);
    const [dockBtnMismatch, pageBtnMismatch] = [
      ...host.querySelectorAll<HTMLButtonElement>("button"),
    ];
    expect(dockBtnMismatch.disabled).toBe(true);
    expect(pageBtnMismatch.disabled).toBe(true);
    act(() => {
      dockBtnMismatch.click();
      pageBtnMismatch.click();
    });
    expect(mocks.openContentInDock).not.toHaveBeenCalled();
    expect(mocks.openEntity).not.toHaveBeenCalled();

    // 3. contentId 一致但 expectedContentCreatedAt 失配时同样拒绝挂载并禁用导航
    mocks.doc = { ...mocks.doc, contentId: 101 };
    mocks.contentById = {
      id: 101,
      content: [{ type: "paragraph", children: [{ text: "卡片标题摘要" }] }],
      count: 6,
      createTime: 9999,
      updateTime: 9999,
    };
    act(() => {
      usePinnedCardsStore.getState().clearAll();
      usePinnedCardsStore.getState().pin({
        contentId: 101,
        kind: "card",
        refId: 11,
        expectedContentCreatedAt: 1000,
        source: "preview",
      });
    });
    renderHost();
    await act(async () => {
      await Promise.resolve();
    });

    expect(mocks.editorProps).toHaveLength(0);
    expect(usePinnedCardsStore.getState().cards[0]?.missing).toBe(true);
    const [dockBtnCreated, pageBtnCreated] = [
      ...host.querySelectorAll<HTMLButtonElement>("button"),
    ];
    expect(dockBtnCreated.disabled).toBe(true);
    expect(pageBtnCreated.disabled).toBe(true);
  });

  it.each(["dock", "page"])("异步打开 %s 期间重新定位，旧请求不能交接或撤销浮卡", async target => {
    const gate = Promise.withResolvers<void>();
    let available: (() => boolean) | undefined;
    const open = target === "dock" ? mocks.openContentInDock : mocks.openEntity;
    open.mockImplementationOnce((_ref, options) => {
      available = options.available;
      return gate.promise;
    });
    const store = usePinnedCardsStore.getState();
    const source = { contentId: 101, kind: "card" as const, refId: 11 };
    store.pin(source);
    renderHost();
    const action = host.querySelectorAll("button")[target === "dock" ? 0 : 1];
    act(() => action.click());
    expect(available?.()).toBe(true);
    act(() => {
      store.pin({ ...source, at: { block: 3 } });
    });
    expect(available?.()).toBe(false);
    await act(async () => gate.resolve());
    expect(usePinnedCardsStore.getState().pinnedIds.has(101)).toBe(true);
  });

  it("重新钉住与退场结束同批到达时，保留实例并撤销退场动画终态", () => {
    const animate = Element.prototype.animate;
    const animations: Animation[] = [];
    Element.prototype.animate = function () {
      const animation = { cancel: vi.fn() } as unknown as Animation;
      animations.push(animation);
      return animation;
    };
    try {
      const store = usePinnedCardsStore.getState();
      const source = { contentId: 101, kind: "card" as const, refId: 11 };
      store.pin(source);
      renderHost();
      const card = host.querySelector("[data-pinned-card]");
      const close = card?.querySelectorAll("button");
      act(() => close?.[close.length - 1].click());
      const exit = animations.at(-1);
      if (!exit?.onfinish) throw new Error("没有退场回调");
      act(() => {
        store.pin(source);
        exit.onfinish?.(new Event("finish") as AnimationPlaybackEvent);
      });
      expect(card?.isConnected).toBe(true);
      expect(exit.cancel).toHaveBeenCalled();
    } finally {
      Element.prototype.animate = animate;
    }
  });

  it("折叠浮卡后立即撤销编辑上下文注册，且全局 DOM 查找不再命中隐藏正文", () => {
    act(() => {
      usePinnedCardsStore.getState().pin({
        contentId: 101,
        kind: "card",
        refId: 11,
        source: "preview",
      });
    });
    renderHost();

    const latestExpanded = mocks.editorProps.at(-1);
    expect(latestExpanded?.readonly).toBe(false);
    expect(latestExpanded?.editingContext).toEqual({ entityType: "card", entityId: 11 });

    const domFind = createDomFindSource(() => host);
    expect(domFind.search("隐藏正文关键词").count).toBe(1);

    act(() => {
      usePinnedCardsStore.getState().toggleCollapse(101);
    });

    const latestCollapsed = mocks.editorProps.at(-1);
    expect(latestCollapsed?.readonly).toBe(true);
    expect(latestCollapsed?.editingContext).toBeUndefined();
    expect(domFind.search("隐藏正文关键词").count).toBe(0);
  });

  it("焦点从浮卡移入全局查找条再移到页面输入框后，必须释放浮卡的全局查找归属", () => {
    const findUi = document.createElement("div");
    findUi.setAttribute("data-global-find-ui", "true");
    const findInput = document.createElement("input");
    findUi.appendChild(findInput);
    const pageInput = document.createElement("input");
    document.body.append(findUi, pageInput);

    try {
      act(() => {
        usePinnedCardsStore.getState().pin({
          contentId: 101,
          kind: "card",
          refId: 11,
          source: "preview",
        });
      });
      renderHost();

      const editorEl = host.querySelector<HTMLElement>("[data-mock-editor]");
      expect(editorEl).not.toBeNull();

      act(() => {
        editorEl?.focus();
      });
      expect(getFindSource()).not.toBeNull();

      // 焦点移入查找条：浮卡仍保有查找归属
      act(() => {
        findInput.focus();
      });
      expect(getFindSource()).not.toBeNull();

      // 焦点离开查找条进入底层页面输入框：浮卡必须注销查找归属
      act(() => {
        pageInput.focus();
      });
      expect(getFindSource()).toBeNull();
    } finally {
      findUi.remove();
      pageInput.remove();
    }
  });

  it("活动拖拽手势进行期间拒绝第二指针抢占", () => {
    act(() => {
      usePinnedCardsStore.getState().pin({
        contentId: 101,
        kind: "card",
        refId: 11,
        source: "preview",
      });
    });
    renderHost();

    const handle = host.querySelector<HTMLElement>("[data-pinned-drag-handle]");
    expect(handle).not.toBeNull();
    const startX = usePinnedCardsStore.getState().cards[0].x;

    act(() => {
      handle?.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 200, clientY: 200 })
      );
    });
    // 模拟带 pointerId 与 isPrimary 的完整 PointerEvent
    const makePointer = (type: string, pointerId: number, clientX: number, isPrimary: boolean) => {
      const ev = new Event(type, { bubbles: true, cancelable: true }) as PointerEvent;
      Object.defineProperties(ev, {
        button: { value: 0 },
        pointerId: { value: pointerId },
        clientX: { value: clientX },
        clientY: { value: 200 },
        isPrimary: { value: isPrimary },
      });
      return ev;
    };

    act(() => {
      handle?.dispatchEvent(makePointer("pointerdown", 1, 200, true));
      // 第二个指针按下不应抢占
      handle?.dispatchEvent(makePointer("pointerdown", 2, 500, true));
      // 第二个指针移动应被忽略
      handle?.dispatchEvent(makePointer("pointermove", 2, 600, true));
    });
    expect(usePinnedCardsStore.getState().cards[0].x).toBe(startX);

    act(() => {
      handle?.dispatchEvent(makePointer("pointermove", 1, 150, true));
      handle?.dispatchEvent(makePointer("pointerup", 1, 150, true));
    });
    expect(usePinnedCardsStore.getState().cards[0].x).toBe(startX - 50);
  });
});
