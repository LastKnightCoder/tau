import { act, StrictMode, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Node, type Descendant } from "slate";
import type { MindMapNodeData } from "@/components/MindMap/types";
import { defaultContentEventBus } from "@/utils/event-bus/content-event-bus";
import { importFromMarkdown } from "@/utils/markdown";
import type { VLNote } from "@/types/vibe-learning";

const state = vi.hoisted(() => ({ read: vi.fn(), create: vi.fn(), save: vi.fn() }));
vi.mock("@/commands", () => ({ getContentById: state.read, createContent: async () => 41 }));
vi.mock("@/commands/card", () => ({
  isContentIsCard: async () => false,
  buildCardFromContent: vi.fn(),
}));
vi.mock("@/commands/article", () => ({
  isContentIsArticle: async () => false,
  buildArticleFromContent: vi.fn(),
}));
vi.mock("@/commands/vibe-learning", () => ({
  createVLNote: state.create,
  updateVLNote: state.save,
  deleteVLNote: vi.fn(),
  ensureVLNoteResource: vi.fn(),
}));
vi.mock("@/page/PageProvider", () => ({ usePage: () => ({ navigator: { push: vi.fn() } }) }));
vi.mock("@/components/InsertNoteToTreeModal", () => ({ default: () => null }));
vi.mock("@/components/StageHeader", () => ({
  StageHeader: ({ title }: { title: ReactNode }) => <header>{title}</header>,
}));
vi.mock("@tau/ui", async importOriginal => ({
  ...(await importOriginal<typeof import("@tau/ui")>()),
  Button: () => null,
  IconButton: () => null,
  ConfirmDialog: () => null,
  Menu: Object.assign(() => null, { Item: () => null }),
  Spinner: () => null,
  ErrorBoundary: ({ children }: { children: ReactNode }) => children,
  toast: { error: vi.fn(), success: vi.fn() },
}));
vi.mock("@/components/MindMap", () => ({
  default: function MindMap({ data }: { data: MindMapNodeData }) {
    return (
      <ul>
        <li>
          {data.text.map(Node.string).join("")}
          {data.children?.map(child => (
            <MindMap key={child.id} data={child} />
          ))}
        </li>
      </ul>
    );
  },
}));
vi.mock("../outputs/PPTNoteStage", () => ({ PPTNoteStage: () => null }));
vi.mock("../outputs/ReportNoteStage", () => ({ ReportNoteStage: () => null }));
vi.mock("../outputs/noteExport", () => ({
  exportMindMapElementToPng: vi.fn(),
  exportNoteEpub: vi.fn(),
  exportNoteMarkdown: vi.fn(),
  exportNotePdf: vi.fn(),
  exportNotePptHtml: vi.fn(),
  exportNoteReportHtml: vi.fn(),
}));
vi.mock("../outputs/DocumentNoteStage", () => ({
  DocumentNoteStage: ({
    content,
    onChange,
    onBlur,
  }: {
    content: Descendant[];
    onChange: (value: Descendant[]) => void;
    onBlur: () => void;
  }) => {
    const [draft, setDraft] = useState(() => JSON.stringify(content));
    return (
      <textarea
        value={draft}
        onBlur={onBlur}
        onChange={event => {
          setDraft(event.target.value);
          onChange(JSON.parse(event.target.value));
        }}
      />
    );
  },
}));

import NoteEditorView from "../NoteEditorView";
import { updateDatabaseConnection } from "@/services/command-context";

const content = (text: string): Descendant[] => [
  { type: "paragraph", children: [{ type: "formatted", text }] },
];
const existing: VLNote = {
  id: 7,
  projectId: 3,
  contentId: 41,
  title: "original",
  type: "note",
  createTime: 100,
  updateTime: 100,
};
let root: Root;
let container: HTMLDivElement;
const saved = vi.fn();
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  state.read.mockReset().mockResolvedValue({ content: content("persisted") });
  state.create.mockReset().mockResolvedValue(existing);
  state.save.mockReset().mockImplementation(async changes => ({ ...existing, ...changes }));
  saved.mockReset();
  updateDatabaseConnection({ databaseName: "editor-test", connectionId: "editor-test-1" });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});
async function render(note: VLNote | null) {
  await act(async () =>
    root.render(
      <NoteEditorView
        mainDbName="editor-test"
        projectId={3}
        note={note}
        onBack={() => undefined}
        onNoteSaved={saved}
        onResourcesChange={() => undefined}
        chatOpen={false}
        onToggleChat={() => undefined}
      />
    )
  );
}
async function input(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const prototype =
      element instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function editor() {
  const element = container.querySelector("textarea");
  if (!element) throw new Error("编辑会话没有打开");
  return element;
}

// 合并后的首次加载不能把已有实体误当作刚保存的草稿，刷新元信息也不能重置编辑器。
it("首次打开加载正文，同一出生的远端刷新保留本机输入与编辑会话", async () => {
  await render(existing);
  expect(JSON.parse(editor().value)).toEqual(content("persisted"));
  const session = editor();
  await input(session, JSON.stringify(content("local unsaved")));
  await render({ ...existing, title: "remote title", updateTime: 101 });
  expect(editor()).toBe(session);
  expect(JSON.parse(editor().value)).toEqual(content("local unsaved"));
  expect(container.querySelector("header button")?.textContent).toBe("remote title");
  expect(state.read).toHaveBeenCalledTimes(1);
});

it("远端标题刷新不覆盖正在输入的本机标题", async () => {
  await render(existing);
  await act(async () => (container.querySelector("header button") as HTMLButtonElement).click());
  const title = container.querySelector("input")!;
  await input(title, "local title");
  await render({ ...existing, title: "remote title", updateTime: 101 });
  expect(title.value).toBe("local title");
  await act(async () => title.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  expect(state.save).toHaveBeenCalledWith({ id: 7, title: "local title" });
});

it("新草稿首次保存后接收实体身份，保持同一个编辑会话且不重新读取正文", async () => {
  await render(null);
  const session = editor();
  await input(session, JSON.stringify(content("new local draft")));
  await act(async () => session.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  expect(saved).toHaveBeenCalledWith(existing);
  await render(existing);
  expect(editor()).toBe(session);
  expect(JSON.parse(editor().value)).toEqual(content("new local draft"));
  expect(state.read).not.toHaveBeenCalled();
});

const mindmap = { ...existing, type: "mindmap" as const, title: "思维导图" };
const storedMap = { content: importFromMarkdown("- 机器学习\n  - 监督学习\n  - 无监督学习") };

// 用户反馈导图永久停在等待解析：首次传入的笔记身份被误当成已加载的正文。
it.each([false, true])("首次打开已有导图会读取正文并解析分支（StrictMode=%s）", async strict => {
  state.read.mockResolvedValue(storedMap);
  const view = (
    <NoteEditorView
      mainDbName="editor-test"
      projectId={3}
      note={mindmap}
      onBack={() => undefined}
      onNoteSaved={saved}
      onResourcesChange={() => undefined}
      chatOpen={false}
      onToggleChat={() => undefined}
    />
  );
  await act(async () => root.render(strict ? <StrictMode>{view}</StrictMode> : view));
  await vi.waitFor(() =>
    expect([...container.querySelectorAll("li")].map(node => node.firstChild?.textContent)).toEqual(
      ["机器学习", "监督学习", "无监督学习"]
    )
  );
});

it("正文未读完时刷新同一笔记仍能加载，已取消的旧响应不能覆盖结果", async () => {
  let complete: ((content: typeof storedMap) => void) | undefined;
  state.read.mockResolvedValue(storedMap).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        complete = resolve;
      })
  );
  await render(mindmap);
  await render({ ...mindmap });
  await vi.waitFor(() => expect(container.querySelectorAll("li")).toHaveLength(3));
  if (!complete) throw new Error("首次正文读取未启动");
  await act(async () => complete?.({ content: importFromMarkdown("- 过期正文") }));
  expect(container.querySelector("li")?.firstChild?.textContent).toBe("机器学习");
});

it("新建笔记保存后父组件立即回传同一实体时保留正在编辑的正文", async () => {
  function Harness() {
    const [note, setNote] = useState<VLNote | null>(null);
    return (
      <NoteEditorView
        mainDbName="editor-test"
        projectId={3}
        note={note}
        onBack={() => undefined}
        onNoteSaved={setNote}
        onResourcesChange={() => undefined}
        chatOpen={false}
        onToggleChat={() => undefined}
      />
    );
  }
  state.read.mockRejectedValue(new Error("已有草稿不应重新读取正文"));
  await act(async () => root.render(<Harness />));
  const session = editor();
  await input(session, JSON.stringify(content("未重置的草稿")));
  await act(async () => session.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  expect(editor()).toBe(session);
  expect(JSON.parse(editor().value)).toEqual(content("未重置的草稿"));
  expect(state.create).toHaveBeenCalledOnce();
  expect(state.read).not.toHaveBeenCalled();
});

it("AI 补写已打开的导图后，无需切换笔记就能看到新分支", async () => {
  state.read.mockResolvedValueOnce({ content: content("我先查看资源列表。") });
  await render(mindmap);
  state.read.mockResolvedValue(storedMap);
  await act(async () => {
    defaultContentEventBus.createEditor().publishContentEvent("content:updated", {
      id: mindmap.contentId,
      ...storedMap,
      count: 1,
      refCount: 1,
      createTime: 100,
      updateTime: 200,
    });
  });
  await vi.waitFor(() =>
    expect(container.querySelector("li li")?.firstChild?.textContent).toBe("监督学习")
  );
});
