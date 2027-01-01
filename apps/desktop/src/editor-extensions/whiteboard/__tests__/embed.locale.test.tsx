import { act, Activity, createRef } from "react";
import type { ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { DndProvider } from "react-dnd";
import { HTML5Backend } from "react-dnd-html5-backend";
import { Editor, createEditorKit, type EditorRef } from "@tau/editor";
import { I18nRuntimeProvider } from "@tau/i18n/react";
import { createEditor, Transforms } from "slate";
import { beforeEach, expect, it, vi } from "vitest";
import { desktopI18n, desktopLocaleSource } from "@/app/i18n/runtime";
import type { Whiteboard, WhiteboardContent } from "@/types";
import whiteboardExtension from "..";
import blockPanelItems from "../block-panel-items";
import SelectWhiteboardContentModal from "../components/SelectWhiteboardContentModal";
import type { BoardCanvas } from "@/features/whiteboards/components/BoardCanvas";

const io = vi.hoisted(() => ({ list: vi.fn(), renders: vi.fn() }));
vi.mock("@/commands/white-board", () => ({
  getAllWhiteboards: io.list,
  deleteWhiteboardContent: vi.fn(),
  incrementWhiteboardContentRefCount: vi.fn(),
}));
// The embedded canvas is a connector boundary; editor, host embed state, and selector remain real.
vi.mock("@/features/whiteboards/components/BoardCanvas", () => ({
  BoardCanvas: (props: ComponentProps<typeof BoardCanvas>) => {
    io.renders(props);
    return <div data-embedded-canvas />;
  },
}));
vi.mock("@/components/LocalImage", () => ({ default: () => null }));

const page: WhiteboardContent = {
  id: 15,
  name: "用户白板页 原名",
  imgUrl: "",
  createTime: 1,
  updateTime: 2,
  data: {
    children: [],
    viewPort: { minX: 11, minY: 23, width: 800, height: 600, zoom: 1.25 },
    selection: { selectedElements: [], selectArea: null },
    version: 2,
  },
};
const board: Whiteboard = {
  id: 5,
  title: "用户引用 白板",
  description: "原始描述",
  tags: ["原标签"],
  whiteboardContentIds: [page.id],
  whiteboardContentList: [page],
  activeWhiteboardContentId: page.id,
  snapshot: "",
  createTime: 1,
  updateTime: 2,
};

beforeEach(() => {
  const scroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo");
  Object.defineProperty(HTMLElement.prototype, "scrollTo", {
    configurable: true,
    value: () => undefined,
  });
  return () => {
    if (scroll) Object.defineProperty(HTMLElement.prototype, "scrollTo", scroll);
    else Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
  };
});

it("嵌入白板换语保留同一编辑器与画布载体，不重新读取或写回视口", async () => {
  const locale = desktopLocaleSource.getSnapshot();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container),
    ref = createRef<EditorRef>();
  const kit = createEditorKit({ extensions: [whiteboardExtension] });
  io.renders.mockClear();
  try {
    await act(async () =>
      root.render(
        <I18nRuntimeProvider runtime={desktopI18n}>
          <DndProvider backend={HTML5Backend}>
            <Editor
              ref={ref}
              kit={kit}
              initValue={[
                {
                  type: "whiteboard",
                  id: "embed-original",
                  height: 400,
                  whiteboardContentId: 15,
                  children: [{ type: "formatted", text: "" }],
                },
              ]}
            />
          </DndProvider>
        </I18nRuntimeProvider>
      )
    );
    const editor = ref.current?.getEditor(),
      canvas = container.querySelector("[data-embedded-canvas]");
    if (!editor || !canvas) throw new Error("Embedded canvas unavailable");
    const nodes = editor.children,
      props = io.renders.mock.calls.at(-1)?.[0];
    expect(props.id).toBe(15);
    expect(props.standalone).toBe(false);
    expect(props.readonly).toBe(true);
    const renderCount = io.renders.mock.calls.length;
    for (const language of ["zh-TW", "en-US"]) {
      await act(async () => desktopLocaleSource.setLocale(language));
      expect(ref.current?.getEditor()).toBe(editor);
      expect(editor.children).toBe(nodes);
      expect(container.querySelector("[data-embedded-canvas]")).toBe(canvas);
      expect(io.renders).toHaveBeenCalledTimes(renderCount);
    }
  } finally {
    await act(async () => root.unmount());
    container.remove();
    desktopLocaleSource.setLocale(locale);
  }
});

it("进入和退出全屏保留同一画布实例，退出后返回原嵌入位置", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const kit = createEditorKit({ extensions: [whiteboardExtension] });
  const render = (visible: boolean) =>
    root.render(
      <Activity mode={visible ? "visible" : "hidden"}>
        <I18nRuntimeProvider runtime={desktopI18n}>
          <DndProvider backend={HTML5Backend}>
            <Editor
              kit={kit}
              initValue={[
                {
                  type: "whiteboard",
                  id: "fullscreen-embed",
                  height: 400,
                  whiteboardContentId: 15,
                  children: [{ type: "formatted", text: "" }],
                },
              ]}
            />
          </DndProvider>
        </I18nRuntimeProvider>
      </Activity>
    );
  try {
    await act(async () => render(true));
    const canvas = container.querySelector("[data-embedded-canvas]");
    if (!canvas) throw new Error("Embedded canvas unavailable");
    const toggle = () => {
      const control = canvas.parentElement?.querySelector("button");
      if (!control) throw new Error("Fullscreen control unavailable");
      control.click();
    };
    await act(async () => toggle());
    expect(document.querySelector("[data-embedded-canvas]")).toBe(canvas);
    expect(canvas.isConnected).toBe(true);
    expect(container.contains(canvas)).toBe(false);
    await act(async () => render(false));
    expect(canvas.isConnected).toBe(true);
    await act(async () => render(true));
    expect(document.querySelector("[data-embedded-canvas]")).toBe(canvas);
    await act(async () => toggle());
    expect(container.querySelector("[data-embedded-canvas]")).toBe(canvas);
    expect(document.querySelectorAll("[data-embedded-canvas]")).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    expect(document.querySelector("[data-embedded-canvas]")).toBeNull();
    container.remove();
  }
});

it("可编辑嵌入白板支持收起与展开工具栏并持久化状态，全屏期间自动展开", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container),
    ref = createRef<EditorRef>();
  const kit = createEditorKit({ extensions: [whiteboardExtension] });
  io.renders.mockClear();
  try {
    await act(async () =>
      root.render(
        <I18nRuntimeProvider runtime={desktopI18n}>
          <DndProvider backend={HTML5Backend}>
            <Editor
              ref={ref}
              kit={kit}
              readonly={false}
              initValue={[
                {
                  type: "whiteboard",
                  id: "toggle-toolbar-embed",
                  height: 400,
                  whiteboardContentId: 15,
                  children: [{ type: "formatted", text: "" }],
                },
              ]}
            />
          </DndProvider>
        </I18nRuntimeProvider>
      )
    );
    const editor = ref.current?.getEditor();
    const canvas = container.querySelector("[data-embedded-canvas]");
    if (!editor || !canvas) throw new Error("Embedded canvas unavailable");

    const latestProps = () => io.renders.mock.calls.at(-1)?.[0];
    const toolbarButton = () =>
      canvas.parentElement?.querySelector<HTMLButtonElement>("button[aria-pressed]") ?? null;
    const fullscreenButton = () =>
      canvas.parentElement?.querySelector<HTMLButtonElement>("button:not([aria-pressed])") ?? null;

    // 默认完整展开，避让右上角胶囊后在剩余空间内居中
    expect(latestProps()?.showToolbar).not.toBe(false);
    expect(latestProps()?.showStatusBar).toBe(true);
    expect(latestProps()?.toolbarRightInset).toBeGreaterThan(0);
    expect(toolbarButton()?.getAttribute("aria-pressed")).toBe("true");

    // 点击收起工具栏并持久化到节点
    await act(async () => toolbarButton()?.click());
    expect(editor.children[0]).toMatchObject({ type: "whiteboard", toolbarCollapsed: true });
    expect(latestProps()?.showToolbar).toBe(false);
    expect(latestProps()?.showStatusBar).toBe(false);
    expect(toolbarButton()?.getAttribute("aria-pressed")).toBe("false");

    // 收起态进入全屏仍自动居中展开完整工具栏与状态栏
    await act(async () => fullscreenButton()?.click());
    expect(latestProps()?.showToolbar).not.toBe(false);
    expect(latestProps()?.showStatusBar).toBe(true);
    expect(latestProps()?.toolbarRightInset).toBeUndefined();
    expect(toolbarButton()).toBeNull();

    // 退出全屏恢复内嵌收起状态
    await act(async () => fullscreenButton()?.click());
    expect(latestProps()?.showToolbar).toBe(false);
    expect(latestProps()?.showStatusBar).toBe(false);
    expect(latestProps()?.toolbarRightInset).toBeGreaterThan(0);
    expect(toolbarButton()?.getAttribute("aria-pressed")).toBe("false");

    // 再次点击展开恢复完整工具栏与状态栏
    await act(async () => toolbarButton()?.click());
    expect(editor.children[0]).toMatchObject({ type: "whiteboard", toolbarCollapsed: false });
    expect(latestProps()?.showToolbar).not.toBe(false);
    expect(latestProps()?.showStatusBar).toBe(true);
    expect(toolbarButton()?.getAttribute("aria-pressed")).toBe("true");

    // 演示模式期间隐藏右上角胶囊，退出后恢复
    await act(async () => latestProps()?.onPresentationModeChange?.(true));
    expect(toolbarButton()).toBeNull();
    expect(fullscreenButton()).toBeNull();
    await act(async () => latestProps()?.onPresentationModeChange?.(false));
    expect(toolbarButton()?.getAttribute("aria-pressed")).toBe("true");
    expect(fullscreenButton()).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("从块菜单引用带缩略图的白板时可选中白板并插入当前页", async () => {
  // 无封面且首页有内容时，选择器会在独立弹窗中查询缩略图所需的元素定义。
  const preview = { ...page, data: { ...page.data, children: [{ id: "box", type: "rect" }] } };
  io.list.mockResolvedValueOnce([{ ...board, whiteboardContentList: [preview] }]);
  const editor = createEditor();
  editor.children = [{ type: "paragraph", children: [{ type: "formatted", text: "" }] }];
  Transforms.select(editor, { path: [0, 0], offset: 0 });
  const reference = blockPanelItems.find(item => item.id === "host.whiteboard.reference");
  await act(async () => reference?.onClick?.(editor));
  const candidate = document.querySelector<HTMLButtonElement>('[role="option"]');
  if (!candidate) throw new Error("白板选择器未显示候选项");
  await act(async () => candidate.click());
  expect(editor.children[0]).toMatchObject({ type: "whiteboard", whiteboardContentId: page.id });
  expect(candidate.isConnected).toBe(false);
});

it("引用白板筛选和进行中确认跨语不重取、不重置，原页面数据只提交一次", async () => {
  const locale = desktopLocaleSource.getSnapshot();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let finish: (() => void) | undefined;
  const confirm = vi.fn<(content: WhiteboardContent, board: Whiteboard) => Promise<void>>(
    () =>
      new Promise<void>(resolve => {
        finish = resolve;
      })
  );
  io.list.mockResolvedValue([board]);
  io.list.mockClear();
  try {
    await act(async () =>
      root.render(
        <I18nRuntimeProvider runtime={desktopI18n}>
          <SelectWhiteboardContentModal open onCancel={vi.fn()} onOk={confirm} />
        </I18nRuntimeProvider>
      )
    );
    const input = document.querySelector("input");
    if (!input) throw new Error("Whiteboard filter unavailable");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        input,
        "用户引用"
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.focus();
      input.setSelectionRange(1, 3);
    });
    const candidate = [...document.querySelectorAll("button")].find(button =>
      button.textContent?.includes(board.title)
    );
    if (!candidate) throw new Error("Original whiteboard candidate unavailable");
    for (const language of ["zh-TW", "en-US"]) {
      await act(async () => desktopLocaleSource.setLocale(language));
      expect(document.querySelector("input")).toBe(input);
      expect(input.value).toBe("用户引用");
      expect([input.selectionStart, input.selectionEnd]).toEqual([1, 3]);
      expect(candidate.isConnected).toBe(true);
      expect(io.list).toHaveBeenCalledTimes(1);
      expect(confirm).not.toHaveBeenCalled();
    }
    await act(async () => candidate.click());
    for (const language of ["zh-TW", "en-US"]) {
      await act(async () => desktopLocaleSource.setLocale(language));
      expect(document.querySelector("input")).toBe(input);
      expect(io.list).toHaveBeenCalledTimes(1);
      expect(confirm).toHaveBeenCalledExactlyOnceWith(page, board);
      expect(confirm.mock.calls[0][0].data).toBe(page.data);
    }
    await act(async () => finish?.());
    expect(confirm).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    desktopLocaleSource.setLocale(locale);
  }
});
