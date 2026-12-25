import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { applyRemoteDocumentUpdate, type ContentCollaborationBinding } from "@tau/editor-collab";
import type { EditTextHandle } from "@tau/ui";

vi.mock("@/hooks/useContentSession", () => ({ default: vi.fn() }));
vi.mock("@/hooks/useCollaborationDocument", () => ({ default: vi.fn() }));
vi.mock("@/hooks/useCollaborationPresence", () => ({
  default: () => ({ onFocus: () => undefined, onBlur: () => undefined }),
}));

import { CollaborativeTitleField } from "..";

it("正文快照尚未发布或晚到时，标题仍跟随实时文档且不会被旧快照覆盖", async () => {
  vi.useFakeTimers();
  const doc = new Y.Doc();
  const awareness = new Awareness(doc);
  const binding: ContentCollaborationBinding = {
    doc,
    awareness,
    origin: {},
    uploadResource: async () => "",
    resolveResource: async url => url,
  };
  doc.getText("title").insert(0, "原题");
  const article = { title: "原题", bannerBg: "", bannerPosition: "center", content: [] };
  const ref = createRef<EditTextHandle>();
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = () =>
    root.render(
      <CollaborativeTitleField
        ref={ref}
        binding={binding}
        article={article}
        defaultValue={article.title}
        placeholder="placeholder"
        contentEditable
      />
    );
  try {
    await act(async () => render());
    await act(async () => doc.getText("title").insert(2, "新字"));
    expect(ref.current?.getValue()).toBe("原题新字");
    await act(async () => render());
    expect(ref.current?.getValue()).toBe("原题新字");
    // 读书笔记的旧快照仍有标题时，占位提示也要跟随实时文档清空和恢复。
    const field = host.querySelector("[contenteditable]");
    if (!field) throw new Error("未找到标题输入框");
    expect(field.hasAttribute("data-placeholder")).toBe(false);
    const title = doc.getText("title");
    await act(async () => title.delete(0, title.length));
    expect(field.hasAttribute("data-placeholder")).toBe(true);
    await act(async () => title.insert(0, "新题"));
    expect(field.hasAttribute("data-placeholder")).toBe(false);
  } finally {
    await act(async () => root.unmount());
    awareness.destroy();
    doc.destroy();
    vi.useRealTimers();
  }
});

it("输入法选词期间 DOM 变化不提交拼音，确认后只插入一次", async () => {
  const doc = new Y.Doc();
  const awareness = new Awareness(doc);
  const binding: ContentCollaborationBinding = {
    doc,
    awareness,
    origin: {},
    uploadResource: async () => "",
    resolveResource: async url => url,
  };
  const title = doc.getText("title");
  title.insert(0, "【第七章 动机】");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(<CollaborativeTitleField binding={binding} contentEditable />)
    );
    const input = host.querySelector("div")!;
    // jsdom 的 innerText 不会更新文本节点，选区需要真实的 DOM 文本。
    Object.defineProperty(input, "innerText", {
      get: () => input.textContent,
      set: (value: string) => {
        input.textContent = value;
      },
    });
    const selection = window.getSelection()!;
    await act(async () => {
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      input.innerText = "【第七章 动机j】";
    });
    await act(async () => {
      input.innerText = "【第七章 动机jiuban】";
      input.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
    });
    expect(title.toString()).toBe("【第七章 动机】");
    await act(async () => {
      input.innerText = "【第七章 动机旧版】";
      selection.collapse(input.firstChild, "【第七章 动机旧版".length);
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    });
    expect(title.toString()).toBe("【第七章 动机旧版】");
    expect(selection.anchorNode).toBe(input.firstChild);
    expect(selection.anchorOffset).toBe("【第七章 动机旧版".length);

    const other = new Y.Doc();
    try {
      Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
      other.getText("title").insert(0, "新");
      await act(async () => {
        input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        input.innerText = "【第七章 动机旧版zhu】";
        selection.collapse(input.firstChild, "【第七章 动机旧版zhu".length);
        applyRemoteDocumentUpdate(doc, Y.encodeStateAsUpdate(other), "ipc");
      });
      expect(input.innerText).toBe("【第七章 动机旧版zhu】");
      await act(async () => {
        input.innerText = "【第七章 动机旧版注】";
        selection.collapse(input.firstChild, "【第七章 动机旧版注".length);
        input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      });
      expect(title.toString()).toBe("新【第七章 动机旧版注】");
      expect(input.innerText).toBe(title.toString());
      expect(selection.anchorOffset).toBe("新【第七章 动机旧版注".length);

      // 有的输入法取消组词后只发失焦。远端更新不能一直等到下一次选词。
      other.getText("title").insert(0, "再");
      await act(async () => {
        input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        input.innerText += "xiao";
        applyRemoteDocumentUpdate(doc, Y.encodeStateAsUpdate(other), "ipc");
        input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      });
      expect(title.toString()).toBe("再新【第七章 动机旧版注】");
      expect(input.innerText).toBe(title.toString());
    } finally {
      other.destroy();
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
    awareness.destroy();
    doc.destroy();
  }
});
