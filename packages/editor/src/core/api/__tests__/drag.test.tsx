// P8：拖拽声明化（01 §5.4）——声明归一、装配聚合、chrome 锚定与祖先链判定。
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DndProvider } from "react-dnd";
import { HTML5Backend } from "react-dnd-html5-backend";
import { afterEach, describe, expect, it } from "vitest";
import type { ReactNode } from "react";
import type { Descendant } from "slate";

import { Editor, createEditorKit } from "../../index";
import { defineElement, defineExtension } from "../extension";
import { createDefaultEditorSlots } from "@tau/editor/extensions/media/slots";
import { IEditorSlots } from "@tau/editor/extensions/media/services";
import { normalizeDragSpec } from "../drag";
declare module "@tau/editor/api" {
  interface ExtensionElementMap {
    plain: { type: "plain"; children: { type: "formatted"; text: string }[] };
  }
}

const paragraph = (text: string): Descendant =>
  ({ type: "paragraph", children: [{ type: "formatted", text }] }) as Descendant;

describe("normalizeDragSpec", () => {
  it("未声明没有 chrome；true 是全开简写；对象原样（缺省字段补 false 语义由调用方兜底）", () => {
    expect(normalizeDragSpec(undefined)).toBeUndefined();
    expect(normalizeDragSpec(true)).toEqual({ self: true, children: true });
    expect(normalizeDragSpec(false)).toEqual({ self: false, children: false });
    expect(normalizeDragSpec({ self: false, children: true })).toEqual({
      self: false,
      children: true,
    });
  });
});

const checkListExtension = defineExtension({
  id: "test.check-list-item",
  elements: [
    defineElement({
      type: "check-list-item",
      kind: "block",
      render: ({ attributes, children }) => <div {...attributes}>{children}</div>,
      // 勾选项整体可拖、内部子内容不参与、只接受同类
      drag: {
        self: true,
        children: false,
        accepts: dragElement => dragElement.type === "check-list-item",
      },
    }),
  ],
});

describe("拖拽声明 → 装配与 chrome", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = null;
    container?.remove();
    container = null;
    document.body.innerHTML = "";
  });

  const render = async (ui: ReactNode) => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(<DndProvider backend={HTML5Backend}>{ui}</DndProvider>);
    });
    return container;
  };

  const kitOptions = {
    services: [register => register(IEditorSlots, createDefaultEditorSlots())],
  };

  it("鼠标拖动手柄可取消，重新拖动松手后只移动原块一次", async () => {
    // Electron 可能在进入落点前结束原生拖放，手柄必须能仅凭指针事件完成移动。
    const initial = [paragraph("甲"), paragraph("乙"), paragraph("丙")];
    const host = await render(
      <Editor kit={createEditorKit(kitOptions)} initValue={initial} readonly={false} />
    );
    const handle = host.querySelector<HTMLElement>("[data-drag-handle]");
    if (!handle) throw new Error("未挂载拖拽手柄");
    const paragraphs = () => [...host.querySelectorAll("p")].map(node => node.textContent);
    const hit = host.querySelectorAll("p")[2];
    const previous = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => hit });
    const pointer = (type: string, clientY: number) => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, buttons: 1, clientY });
      handle.dispatchEvent(Object.assign(event, { pointerType: "mouse", pointerId: 1 }));
    };
    try {
      await act(async () => {
        pointer("pointerdown", 0);
        pointer("pointermove", 50);
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
        pointer("pointerup", 50);
      });
      expect(paragraphs()).toEqual(["甲", "乙", "丙"]);
      await act(async () => {
        pointer("pointerdown", 0);
        pointer("pointermove", 50);
        pointer("pointerup", 50);
      });
      expect(paragraphs()).toEqual(["乙", "丙", "甲"]);
    } finally {
      if (previous) Object.defineProperty(document, "elementFromPoint", previous);
      else Reflect.deleteProperty(document, "elementFromPoint");
    }
  });

  it("legacy dragSpec 与 v2 defineElement.drag 都进装配；未声明的类型没有 chrome", async () => {
    const kit = createEditorKit({
      ...kitOptions,
      extensions: [checkListExtension],
    });
    expect(kit.assembly.dragSpecs.get("paragraph")).toEqual({ self: true, children: true });
    expect(kit.assembly.dragSpecs.get("check-list-item")?.self).toBe(true);
    expect(kit.assembly.dragSpecs.has("header")).toBe(false);
  });

  it("有声明的块渲染 ed-block chrome 与手柄；children:false 的祖先屏蔽子块手柄", async () => {
    const kit = createEditorKit({
      ...kitOptions,
      extensions: [checkListExtension],
    });
    const doc: Descendant[] = [
      paragraph("独立段落"),
      {
        type: "check-list-item",
        checked: false,
        children: [paragraph("勾选项里的段落")],
      } as Descendant,
    ];
    const host = await render(<Editor kit={kit} initValue={doc} readonly={false} />);

    const blocks = host.querySelectorAll<HTMLElement>(".ed-block");
    expect(blocks.length).toBeGreaterThanOrEqual(2);

    // 勾选项内部段落的手柄被 children:false 屏蔽，避免透明节点拦截复选框点击。
    const nestedParagraph = host.querySelector('[data-slate-node="element"] .ed-block');
    expect(nestedParagraph?.querySelector("[data-drag-handle]")).toBeNull();
    const handles = [...host.querySelectorAll<HTMLElement>("[data-drag-handle]")];
    expect(handles).toHaveLength(2);
    expect(handles.every(handle => handle.hasAttribute("data-block-reveal"))).toBe(true);
  });

  it("未声明的块（无 drag 声明）不渲染 chrome，DOM 与迁移前一致", async () => {
    const plainExtension = defineExtension({
      id: "test.plain",
      elements: [
        defineElement({
          type: "plain",
          kind: "block",
          render: ({ attributes, children }) => <div {...attributes}>{children}</div>,
        }),
      ],
    });
    const kit = createEditorKit({ ...kitOptions, extensions: [plainExtension] });
    const doc: Descendant[] = [{ type: "plain", children: [{ type: "formatted", text: "" }] }];
    const host = await render(<Editor kit={kit} initValue={doc} readonly={false} />);
    expect(host.querySelector(".ed-block")).toBeNull();
    expect(host.querySelector("[data-drag-handle]")).toBeNull();
  });
});
