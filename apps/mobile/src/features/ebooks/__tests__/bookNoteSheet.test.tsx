import { EbookMetaSheet } from "../components/EbookMetaSheet";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AppContext, type AppContextValue } from "../../../app/AppContext";
import { BookCompanionPanel } from "../components/BookCompanionPanel";
import type { UnifiedBookEntry } from "../../../services/ebooks";
import type { CollaborationBinding } from "../../../types";
import * as tauri from "../../../services/tauri";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vitest";
import { PageInstanceProvider, type PageInstanceContextValue } from "../../../router/pageLifecycle";
import type { BookAnnotationRecord } from "../../../services/ebooks";
import { BookNoteSheet } from "../components/BookNoteSheet";
import { updateTextNote } from "../model";

vi.mock("../../../components/toast", () => ({ toast: { error: vi.fn() } }));

it("返回触发保存失败时保留编辑器，离页重开恢复本条草稿，成功后清除", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  let back!: () => Promise<boolean>;
  const page = {
    entry: { id: "reader" },
    phase: "active",
    transition: { seq: 0, type: null },
    navigator: {
      registerBackHandler: (_id: string, handler: typeof back) => {
        back = handler;
        return () => undefined;
      },
    },
  } as unknown as PageInstanceContextValue;
  let writable = false;
  let persisted = "initial";
  const closed = vi.fn();
  const annotation = {
    kind: "ebook",
    id: 4,
    bookId: 1,
    createTime: 11,
    notes: updateTextNote("[]", "A", "initial"),
  } as BookAnnotationRecord;
  const render = async (scope: string) =>
    act(async () =>
      root.render(
        <PageInstanceProvider value={page}>
          <BookNoteSheet
            key={scope}
            open
            scope={scope}
            annotation={annotation}
            onClose={closed}
            onSaveNotes={async (row, patch) => {
              if (!writable) throw new Error("conflict");
              persisted = JSON.stringify([patch.replacement]);
              return { ...row, notes: persisted };
            }}
          />
        </PageInstanceProvider>
      )
    );
  const textarea = () => {
    const input = document.querySelector("textarea");
    if (!input) throw new Error("草稿不可见");
    return input;
  };
  try {
    await render("first");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        textarea(),
        "draft"
      );
      textarea().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      await back();
    });
    await vi.waitFor(() => expect(textarea().disabled).toBe(false));
    expect(textarea().value).toBe("draft");
    expect(closed).not.toHaveBeenCalled();
    await render("other");
    expect(textarea().value).toBe("initial");
    await render("first");
    expect(textarea().value).toBe("draft");
    writable = true;
    await act(async () => {
      await back();
    });
    await vi.waitFor(() => expect(persisted).toContain("draft"));
    await render("other");
    await render("first");
    expect(textarea().value).toBe("initial");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("共享归属尚未确认或已经绑定时，摘录不会进入本机正文写入路径", async () => {
  const host = document.createElement("div"),
    root = createRoot(host);
  const page = {
    entry: { id: "companion" },
    phase: "active",
    transition: { seq: 0, type: null },
  } as unknown as PageInstanceContextValue;
  const doc = { kind: "article", id: 17, contentId: 23, title: "Draft", updateTime: 5 };
  const book = { kind: "ebook", id: 9, title: "Book" } as UnifiedBookEntry;
  let resolve!: (binding: CollaborationBinding) => void;
  const binding = new Promise<CollaborationBinding>(done => {
    resolve = done;
  });
  const lookup = vi.spyOn(tauri, "collabGetBinding").mockReturnValue(binding);
  const read = vi.spyOn(tauri, "getContentDetail").mockRejectedValue(new Error("wrong writer"));
  const result: boolean[] = [];
  const excerpt = {
    contentId: 23,
    claimed: false,
    input: { quote: "text", label: "source" },
    finish: (ok: boolean) => {
      result.push(ok);
    },
  };
  try {
    await act(async () =>
      root.render(
        <AppContext.Provider value={{} as AppContextValue}>
          <PageInstanceProvider value={page}>
            <BookCompanionPanel
              book={book}
              currentChapterTitle="Chapter"
              tab="note"
              onTabChange={vi.fn()}
              annotations={[]}
              relatedDocs={[doc]}
              activeDoc={doc}
              excerpt={excerpt}
              onSelectDoc={vi.fn()}
              onCreateDoc={async () => null}
              aiIncludeAnnotations={false}
              onToggleAiAnnotations={vi.fn()}
            />
          </PageInstanceProvider>
        </AppContext.Provider>
      )
    );
    expect(result).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    await act(async () => {
      resolve({
        contentId: 23,
        documentId: "shared",
        serverUrl: "https://example.org",
        contentCreatedAt: 1,
      });
      await binding;
    });
    expect(result).toEqual([false]);
    expect(excerpt.claimed).toBe(false);
    expect(read).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    lookup.mockRestore();
    read.mockRestore();
  }
});

it("阅读状态随最新书目更新，已输入的简介保留在原表单里", async () => {
  const host = document.createElement("div");
  const root = createRoot(host),
    client = new QueryClient();
  const book = {
    kind: "ebook",
    id: 9,
    key: "ebook:9",
    createTime: 4,
    format: "epub",
    tags: [],
    title: "Book",
    summary: "initial",
  } as unknown as UnifiedBookEntry;
  const render = (readingStatus: "reading" | "done") =>
    act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <EbookMetaSheet book={{ ...book, readingStatus }} open onClose={vi.fn()} />
        </QueryClientProvider>
      )
    );
  try {
    await render("reading");
    const input = document.querySelector("textarea");
    const previous = document.querySelector('button[aria-pressed="true"]');
    if (!input || !previous) throw new Error("Missing form controls");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        input,
        "draft"
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await render("done");
    expect(previous.getAttribute("aria-pressed")).toBe("false");
    expect(document.querySelectorAll('button[aria-pressed="true"]')).toHaveLength(1);
    expect(document.querySelector("textarea")?.value).toBe("draft");
  } finally {
    await act(async () => root.unmount());
    client.clear();
  }
});
