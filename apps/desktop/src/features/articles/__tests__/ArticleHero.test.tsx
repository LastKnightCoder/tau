import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { applyRemoteDocumentUpdate, type ContentCollaborationBinding } from "@tau/editor-collab";
import type { IArticle } from "@/types";
import { desktopI18n, desktopLocaleSource } from "@/app/i18n/runtime";
import { articlesMessages } from "../i18n";
import { ArticleHero } from "../components/ArticleHero";

vi.mock("@/components/LocalImage", () => ({ default: () => null }));
vi.mock("@/hooks/useContentSession", () => ({
  default: () => ({ entry: { documentId: "article", mode: "local" } }),
}));
vi.mock("@/hooks/useCollaborationDocument", () => ({
  default: () => ({ binding, frozen: false }),
}));

let binding: ContentCollaborationBinding;
const article: IArticle = {
  id: 1,
  contentId: 10,
  title: "原始标题",
  author: "",
  bannerBg: "",
  bannerPosition: "center",
  content: [],
  tags: ["读书/原始标签"],
  links: [],
  isTop: false,
  isDelete: false,
  count: 0,
  create_time: 0,
  update_time: 0,
};

beforeEach(() => {
  const doc = new Y.Doc();
  doc.getText("title").insert(0, article.title);
  binding = {
    doc,
    awareness: new Awareness(doc),
    origin: {},
    uploadResource: async () => "",
    resolveResource: async url => url,
  };
});

afterEach(() => {
  binding.awareness.destroy();
  binding.doc.destroy();
});

function focusTitle(host: HTMLElement) {
  const input = host.querySelector("input");
  if (!input) throw new Error("文章标题尚未挂载");
  input.focus();
  return input;
}

it("切换语言保留正在输入的文章标题、焦点和选区，不触发额外编辑", async () => {
  const originalLocale = desktopLocaleSource.getSnapshot();
  desktopLocaleSource.setLocale("zh-CN");
  const onTitleChange = vi.fn();
  const onChangeCover = vi.fn();
  function Harness() {
    const [draft, setDraft] = useState(article);
    return (
      <ArticleHero
        article={draft}
        changingCover
        onChangeCover={onChangeCover}
        onTitleChange={title => {
          onTitleChange(title);
          setDraft(current => ({ ...current, title }));
        }}
      />
    );
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Harness />));
    expect(onTitleChange).toHaveBeenCalledExactlyOnceWith(article.title);
    onTitleChange.mockClear();
    const input = focusTitle(host);
    await act(async () => {
      input.value = "尚未落库的繁體 title";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(onTitleChange).toHaveBeenCalledExactlyOnceWith("尚未落库的繁體 title");
    input.setSelectionRange(2, 5);
    for (const locale of ["zh-TW", "en-US"]) {
      await act(async () => desktopLocaleSource.setLocale(locale));
      expect(host.querySelector("input")).toBe(input);
      expect(input.value).toBe("尚未落库的繁體 title");
      expect(document.activeElement).toBe(input);
      expect([input.selectionStart, input.selectionEnd]).toEqual([2, 5]);
      expect(input.getAttribute("aria-label")).toBe(
        desktopI18n.get(articlesMessages).t("hero.title")
      );
      expect(host.querySelector("button")?.disabled).toBe(true);
      expect(onTitleChange).toHaveBeenCalledTimes(1);
      expect(onChangeCover).not.toHaveBeenCalled();
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
    desktopLocaleSource.setLocale(originalLocale);
  }
});

it("双拼选词期间保留组词范围，确认后只合入一次中文和远端改动", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const remote = new Y.Doc();
  const title = binding.doc.getText("title");
  const onTitleChange = vi.fn();
  const render = (value: string) =>
    root.render(
      <ArticleHero
        article={{ ...article, title: value }}
        onTitleChange={onTitleChange}
        onChangeCover={vi.fn()}
      />
    );
  try {
    await act(async () => render(article.title));
    expect(onTitleChange).toHaveBeenCalledExactlyOnceWith(article.title);
    onTitleChange.mockClear();
    const input = focusTitle(host);
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(binding.doc));
    remote.getText("title").insert(0, "新");
    await act(async () => {
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      input.value = "原始标题xiao he shuang p";
      input.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true })
      );
      applyRemoteDocumentUpdate(binding.doc, Y.encodeStateAsUpdate(remote), "ipc");
      // 会话要求冲刷已提交的编辑时，输入法可能仍在等待选词。
      binding.flushLocal?.();
      render("原始标题xiao he shuang");
    });
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("原始标题xiao he shuang p");
    expect(title.toString()).toBe("原始标题");
    expect(onTitleChange).not.toHaveBeenCalled();
    await act(async () => {
      input.value = "原始标题小鹤双拼";
      input.setSelectionRange(6, 6);
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    });
    await act(async () => render(article.title));
    expect(title.toString()).toBe("新原始标题小鹤双拼");
    expect(input.value).toBe("新原始标题小鹤双拼");
    expect(input.selectionStart).toBe("新原始标题小鹤".length);
    expect(onTitleChange).toHaveBeenCalledExactlyOnceWith("新原始标题小鹤双拼");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    remote.destroy();
  }
});
