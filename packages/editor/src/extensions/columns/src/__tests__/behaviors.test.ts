import { act, createElement, createRef } from "react";
import { createRoot } from "react-dom/client";
import { createEditor, Editor, Node, Transforms, type Descendant, type Element } from "slate";
import { afterEach, describe, expect, it } from "vitest";
import {
  Editor as TauEditor,
  consoleErrorReporter,
  createEditorKit,
  type EditorProps,
  type EditorRef,
} from "@tau/editor";

import { createCircuitBreaker, withElementBehaviors } from "../../../../core/kit/extensionGuard";
import columnsExtension, { columnExtension } from "../index";
import { withColumnEditing } from "../editing";
import { columnBehaviors, columnsBehaviors } from "../behaviors";
import {
  addColumn,
  columnsSideDropHandler,
  equalizeColumns,
  exitColumnsDown,
  focusAdjacentColumn,
  insertParagraphAfterColumns,
  isColumnEmpty,
  removeColumn,
  resizeAdjacentColumns,
  splitBlockIntoColumns,
  unwrapColumns,
} from "../operations";
import type { ColumnElement, ColumnsElement } from "../types";

const p = (text: string, extra?: Record<string, unknown>): Descendant =>
  ({
    type: "paragraph",
    ...extra,
    children: [{ type: "formatted", text }],
  }) as Descendant;

const col = (children: Descendant[], weight?: number): ColumnElement => ({
  type: "column",
  ...(weight !== undefined ? { weight } : {}),
  children,
});

const cols = (columns: ColumnElement[]): ColumnsElement => ({
  type: "columns",
  children: columns,
});

function createColumnsTestEditor(initial: Descendant[]): Editor {
  const editor = withElementBehaviors(
    withColumnEditing(createEditor()),
    new Map([
      ["columns", [{ extension: "tau.columns", behaviors: columnsBehaviors }]],
      ["column", [{ extension: "tau.column", behaviors: columnBehaviors }]],
    ]),
    createCircuitBreaker(() => consoleErrorReporter)
  );
  editor.children = initial;
  return editor;
}

describe("columns 树不变量与操作", () => {
  it("仅剩 1 列时自动解包回顶层普通块", () => {
    const editor = createColumnsTestEditor([cols([col([p("左")]), col([p("右")])])]);
    removeColumn(editor, [0, 1]);
    expect(editor.children).toHaveLength(1);
    expect(editor.children[0]).toMatchObject({ type: "paragraph" });
    expect(Node.string(editor.children[0])).toBe("左");
  });

  it("把列内最后一块移出后空列自动消解并解包剩余列", () => {
    const editor = createColumnsTestEditor([
      cols([col([p("左", { collabId: "p-l" })]), col([p("右", { collabId: "p-r" })])]),
      p("下方"),
    ]);

    Transforms.moveNodes(editor, { at: [0, 1, 0], to: [1] });
    expect(editor.children.map(node => (node as Element).type)).toEqual([
      "paragraph",
      "paragraph",
      "paragraph",
    ]);
    expect(editor.children.map(node => Node.string(node))).toEqual(["左", "右", "下方"]);
  });

  it("嵌套在 column 内的 columns 会被规范化展开", () => {
    const editor = createColumnsTestEditor([
      cols([col([cols([col([p("内左")]), col([p("内右")])])]), col([p("外右")])]),
    ]);
    Editor.normalize(editor, { force: true });
    const root = editor.children[0] as ColumnsElement;
    expect(root.type).toBe("columns");
    expect(root.children).toHaveLength(2);
    expect(root.children[0].children.map(n => Node.string(n))).toEqual(["内左", "内右"]);
  });

  it("空列内仅剩空段落时退格移除该列，非空列首行起点退格停在列边界不跨列合并", () => {
    const editor = createColumnsTestEditor([cols([col([p("左")]), col([p("右")])])]);
    Transforms.select(editor, Editor.start(editor, [0, 1, 0]));
    editor.deleteBackward("character");
    // 非空列起点退格不吞并到左列
    expect((editor.children[0] as ColumnsElement).children).toHaveLength(2);
    expect(Node.string(editor.children[0])).toBe("左右");

    // 清空右列段落文字（保留空段落）后再按退格，移除右列并自动解包
    Transforms.select(editor, {
      anchor: Editor.start(editor, [0, 1, 0]),
      focus: Editor.end(editor, [0, 1, 0]),
    });
    Transforms.delete(editor);
    expect((editor.children[0] as ColumnsElement).children).toHaveLength(2);
    editor.deleteBackward("character");
    expect(editor.children).toHaveLength(1);
    expect(Node.string(editor.children[0])).toBe("左");
  });

  it("顶层块左右边缘拖放拼成双栏并保留原节点 collabId", () => {
    const editor = createColumnsTestEditor([
      p("甲", { collabId: "id-a" }),
      p("乙", { collabId: "id-b" }),
    ]);
    const ctx = {
      editor,
      dragElement: editor.children[1] as Element,
      dragPath: [1],
      dropElement: editor.children[0] as Element,
      dropPath: [0],
      side: "left" as const,
    };
    expect(columnsSideDropHandler.canDrop(ctx)).toBe(true);
    expect(columnsSideDropHandler.drop(ctx)).toBe(true);

    const root = editor.children[0] as ColumnsElement;
    expect(root.type).toBe("columns");
    expect(root.children).toHaveLength(2);
    expect(root.children[0].children[0]).toMatchObject({ collabId: "id-b" });
    expect(root.children[1].children[0]).toMatchObject({ collabId: "id-a" });
  });

  it("已有分栏内左右拖放新增列受上限 4 列约束，且拖空原列时正确计入消解", () => {
    const editor = createColumnsTestEditor([
      cols([col([p("1")]), col([p("2")]), col([p("3")]), col([p("4")])]),
      p("外部"),
    ]);

    // 已满 4 列时拒绝外部块再加列
    expect(
      columnsSideDropHandler.canDrop({
        editor,
        dragElement: editor.children[1] as Element,
        dragPath: [1],
        dropElement: (editor.children[0] as ColumnsElement).children[0].children[0] as Element,
        dropPath: [0, 0, 0],
        side: "right",
      })
    ).toBe(false);

    // 同组内拖走某列唯一块到另一列旁：原列会消解，总列数仍为 4，允许重排
    const sameGroupCtx = {
      editor,
      dragElement: (editor.children[0] as ColumnsElement).children[3].children[0] as Element,
      dragPath: [0, 3, 0],
      dropElement: (editor.children[0] as ColumnsElement).children[0].children[0] as Element,
      dropPath: [0, 0, 0],
      side: "left" as const,
    };
    expect(columnsSideDropHandler.canDrop(sameGroupCtx)).toBe(true);
    expect(columnsSideDropHandler.drop(sameGroupCtx)).toBe(true);
    const after = editor.children[0] as ColumnsElement;
    expect(after.children.map(c => Node.string(c))).toEqual(["4", "1", "2", "3"]);
  });

  it("分栏拆分、增列、调宽、均分与取消分栏保持数据一致", () => {
    const editor = createColumnsTestEditor([p("原文", { collabId: "orig" })]);
    splitBlockIntoColumns(editor, [0], "right");
    expect((editor.children[0] as ColumnsElement).type).toBe("columns");
    expect((editor.children[0] as ColumnsElement).children[0].children[0]).toMatchObject({
      collabId: "orig",
    });

    addColumn(editor, [0], 2, false);
    expect((editor.children[0] as ColumnsElement).children).toHaveLength(3);

    resizeAdjacentColumns(editor, [0], 0, 1.4, 0.6);
    expect((editor.children[0] as ColumnsElement).children[0].weight).toBe(1.4);
    expect((editor.children[0] as ColumnsElement).children[1].weight).toBe(0.6);

    equalizeColumns(editor, [0]);
    expect((editor.children[0] as ColumnsElement).children.every(c => c.weight === undefined)).toBe(
      true
    );

    unwrapColumns(editor, [0]);
    expect(editor.children).toHaveLength(3);
    expect(editor.children[0]).toMatchObject({ collabId: "orig" });
  });
});

it("在非空段中粘贴整组时保留列和前后未覆盖的文字", () => {
  const editor = createColumnsTestEditor([p("前后")]);
  Transforms.select(editor, { path: [0, 0], offset: 1 });
  const layout = cols([col([p("左")]), col([p("右")])]);
  editor.insertFragment([layout]);
  expect(editor.children).toEqual([p("前"), layout, p("后")]);
});

it("列尾 Delete 和跨列删除都保留未选文字所属的列", () => {
  const editor = createColumnsTestEditor([cols([col([p("abc")]), col([p("def")])])]);
  Transforms.select(editor, Editor.end(editor, [0, 0]));
  editor.deleteForward("character");
  expect(Node.string(editor)).toBe("abcdef");
  Transforms.select(editor, {
    anchor: { path: [0, 0, 0, 0], offset: 1 },
    focus: { path: [0, 1, 0, 0], offset: 1 },
  });
  editor.deleteFragment();
  expect(editor.children).toEqual([cols([col([p("a")]), col([p("ef")])])]);
});

it("移除首列并解包后落在原相邻列末段末尾", () => {
  const editor = createColumnsTestEditor([cols([col([p("")]), col([p("前"), p("末尾")])])]);
  Transforms.select(editor, Editor.start(editor, [0, 0]));
  removeColumn(editor, [0, 0]);
  expect(editor.selection?.anchor).toEqual({ path: [1, 0], offset: 2 });
});

it("直接落入布局的正文和行内链接规范化后仍可读", () => {
  const editor = createColumnsTestEditor([]);
  editor.isInline = element => element.type === "link";
  const link = {
    type: "link" as const,
    url: "https://example.com",
    children: [{ type: "formatted" as const, text: "乙" }],
  };
  editor.children = [
    {
      type: "columns",
      children: [{ type: "formatted", text: "甲" }, col([link as Descendant])],
    } as unknown as Descendant,
  ];
  Editor.normalize(editor, { force: true });
  const group = editor.children[0] as ColumnsElement;
  expect(group.children.map(n => Node.string(n))).toEqual(["甲", "乙"]);
  expect([...Node.elements(group)].some(([n]) => n.type === "link")).toBe(true);
});

describe("分栏空态判定与底部/列间导航", () => {
  it("isColumnEmpty 仅在列内只有单个空段落时返回 true", () => {
    const editor = createColumnsTestEditor([
      cols([col([p("")]), col([p("有字")]), col([p(""), p("")])]),
    ]);
    const group = editor.children[0] as ColumnsElement;
    expect(isColumnEmpty(editor, group.children[0])).toBe(true);
    expect(isColumnEmpty(editor, group.children[1])).toBe(false);
    expect(isColumnEmpty(editor, group.children[2])).toBe(false);
  });

  it("insertParagraphAfterColumns 在末块或非空块前插入新段，并复用紧邻的空段落", () => {
    const editor = createColumnsTestEditor([cols([col([p("左")]), col([p("右")])])]);
    expect(insertParagraphAfterColumns(editor, [0])).toEqual([1]);
    expect(editor.children).toHaveLength(2);
    expect(editor.children[1]).toMatchObject({ type: "paragraph" });
    expect(editor.selection?.anchor).toEqual({ path: [1, 0], offset: 0 });

    // 紧邻已有空段落时直接聚焦复用，不重复堆叠空行
    Transforms.select(editor, Editor.start(editor, [0, 0]));
    expect(insertParagraphAfterColumns(editor, [0])).toEqual([1]);
    expect(editor.children).toHaveLength(2);
    expect(editor.selection?.anchor).toEqual({ path: [1, 0], offset: 0 });

    // 紧邻为非空段落时在中间插入新空段落
    Transforms.insertText(editor, "下文", { at: [1, 0] });
    expect(insertParagraphAfterColumns(editor, [0])).toEqual([1]);
    expect(editor.children).toHaveLength(3);
    expect(Node.string(editor.children[1])).toBe("");
    expect(Node.string(editor.children[2])).toBe("下文");
  });

  it("exitColumnsDown 有后续块时直接跳入后续块，末块时追加新段", () => {
    const withNext = createColumnsTestEditor([cols([col([p("左")]), col([p("右")])]), p("后续")]);
    expect(exitColumnsDown(withNext, [0])).toBe(true);
    expect(withNext.children).toHaveLength(2);
    expect(withNext.selection?.anchor).toEqual({ path: [1, 0], offset: 0 });

    const atEnd = createColumnsTestEditor([cols([col([p("左")]), col([p("右")])])]);
    expect(exitColumnsDown(atEnd, [0])).toBe(true);
    expect(atEnd.children).toHaveLength(2);
    expect(Node.string(atEnd.children[1])).toBe("");
    expect(atEnd.selection?.anchor).toEqual({ path: [1, 0], offset: 0 });
  });

  it("focusAdjacentColumn 在相邻列间切换并在首尾边界返回 false", () => {
    const editor = createColumnsTestEditor([cols([col([p("")]), col([p("")]), col([p("")])])]);
    expect(focusAdjacentColumn(editor, [0, 0], -1)).toBe(false);
    expect(focusAdjacentColumn(editor, [0, 0], 1)).toBe(true);
    expect(editor.selection?.anchor).toEqual({ path: [0, 1, 0, 0], offset: 0 });
    expect(focusAdjacentColumn(editor, [0, 1], 1)).toBe(true);
    expect(editor.selection?.anchor).toEqual({ path: [0, 2, 0, 0], offset: 0 });
    expect(focusAdjacentColumn(editor, [0, 2], 1)).toBe(false);
    expect(focusAdjacentColumn(editor, [0, 2], -1)).toBe(true);
    expect(editor.selection?.anchor).toEqual({ path: [0, 1, 0, 0], offset: 0 });
  });
});

describe("分栏编辑器交互", () => {
  let dispose: () => Promise<void>;
  afterEach(async () => dispose());

  async function mount(initValue: Descendant[], hotkeyConfigs?: EditorProps["hotkeyConfigs"]) {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const ref = createRef<EditorRef>();
    const kit = createEditorKit({ extensions: [columnsExtension, columnExtension] });
    dispose = async () => {
      await act(async () => root.unmount());
      host.remove();
    };
    await act(async () => {
      root.render(
        createElement(TauEditor, { ref, kit, readonly: false, initValue, hotkeyConfigs })
      );
    });
    if (!ref.current) throw new Error("分栏编辑器未挂载");
    return ref.current;
  }

  it("columnsExtension 自带全部热键对应命令，且 focus 仅在显式请求时追加末尾段落", async () => {
    const view = await mount([cols([col([p("左")]), col([p("右")])])]);
    const commandIds = new Set((columnsExtension.commands ?? []).map(command => command.id));
    for (const hotkey of columnsExtension.hotkeys ?? []) {
      expect(commandIds.has(hotkey.command)).toBe(true);
    }
    const editor = view.getEditor();
    await act(async () => view.focus());
    expect(editor.children).toHaveLength(1);

    await act(async () => view.focus({ ensureTrailingParagraph: true }));
    expect(editor.children).toHaveLength(2);
    expect(editor.children[1]).toMatchObject({ type: "paragraph" });
    expect(editor.selection?.anchor).toEqual({ path: [1, 0], offset: 0 });
  });

  // 跨栏复制时，Slate 曾把空栏占位符和底部按钮一起写入对外剪贴板。
  it("跨过空栏复制时纯文本与 HTML 正文只含选中的内容", async () => {
    const view = await mount([p("甲"), cols([col([p("乙")]), col([p("")])]), p("丙")]);
    const editor = view.getEditor();
    await act(async () => Transforms.select(editor, Editor.range(editor, [])));
    const data = new Map<string, string>();
    editor.setFragmentData(
      {
        setData: (key, value) => {
          data.set(key, value);
        },
        getData: key => data.get(key) ?? "",
      } as DataTransfer,
      "copy"
    );
    const html = new DOMParser().parseFromString(data.get("text/html") ?? "", "text/html");
    expect(data.get("text/plain")?.replace(/\s/g, "")).toBe("甲乙丙");
    expect(html.body.textContent?.replace(/\s/g, "")).toBe("甲乙丙");
  });

  // 日记和聊天输入框的发送快捷键曾被分栏提前消费。
  it("Mod+Enter 先交给宿主发送，宿主放行时才在分栏下方插入段落", async () => {
    let send = true;
    const view = await mount(
      [cols([col([p("左")]), col([p("右")])])],
      [
        {
          hotKey: ["enter", "mod+enter"],
          action: (_, event) => {
            if (send) event.preventDefault();
          },
        },
      ]
    );
    const editor = view.getEditor();
    const target = view.getEditableElement();
    if (!target) throw new Error("编辑区未挂载");
    Object.defineProperty(target, "isContentEditable", { value: true });
    const press = () =>
      act(async () => {
        const allowed = target.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            keyCode: 13,
            which: 13,
            ctrlKey: true,
            bubbles: true,
            cancelable: true,
          })
        );
        expect(allowed).toBe(false);
      });
    await act(async () => view.focus());
    await press();
    expect(editor.selection?.anchor.path).toEqual([0, 1, 0, 0]);
    expect(editor.children).toHaveLength(1);
    send = false;
    await press();
    expect(editor.selection?.anchor.path).toEqual([1, 0]);
    expect(editor.children[1]).toMatchObject({ type: "paragraph" });
  });
});
