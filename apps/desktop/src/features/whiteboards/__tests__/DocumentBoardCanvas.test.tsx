import React, { Activity, act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { DndProvider } from "react-dnd";
import { HTML5Backend } from "react-dnd-html5-backend";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createWhiteboardDocument, WhiteboardModel } from "@tau/collaboration";
import { useBoardSheets } from "../useBoardSheets";
import { FrameUtil } from "@tau/whiteboard";
import type { createWhiteboardBinding } from "@tau/whiteboard/collaboration";
import { EProjectItemType } from "@/types";
import EditProjectView from "@/features/projects/components/ProjectView/EditProjectView";
import { ProjectContext } from "@/features/projects/components/ProjectView/ProjectContext";
import {
  executeWhiteboardTool,
  resolveActiveWhiteboardHost,
} from "@/services/whiteboard-documents/agent-scope";
import { queryClient } from "@/queryClient";
import { currentCommandScope, rememberDatabaseConnection } from "@/services/command-context";
import inkLabels from "@/features/shared/ink/locales/zh-CN.json";
import { desktopLocaleSource } from "@/app/i18n/runtime";
import { whiteboardChromeTranslator } from "../i18n-chrome";
import { saveWhiteboardInfo, WhiteboardTitleConflict } from "../save-info";
import { DocumentBoardCanvas } from "../components/DocumentBoardCanvas";
import { OutlineToggle } from "../components/OutlineToggle";
import { ShelfToggle } from "../components/ShelfToggle";
import { useWhiteboardDockStore } from "@/features/shared/whiteboard/dockStore";
import { useWhiteboardDock } from "@/features/shared/whiteboard/useWhiteboardDock";
import {
  DocumentHostContext,
  WHITEBOARD_PAGE_HOST,
} from "@/features/shared/whiteboard/components/Document/DocumentHostContext";
import type { BoardCanvasHandle } from "../components/BoardCanvas";
import {
  whiteboardDocumentEntry,
  whiteboardRemoteSync,
} from "@/services/whiteboard-documents/registry";
import { WhiteboardCollaborationBoundary } from "../components/WhiteboardCollaborationBar";

const mocks = vi.hoisted(() => ({
  state: new Uint8Array() as Uint8Array,
  docId: "",
  pageId: "",
  revision: 0,
  open: vi.fn(),
  append: vi.fn(),
  release: vi.fn(),
  detached: new Set<(leaseId: string) => void>(),
  publish: vi.fn(),
  binding: undefined as unknown,
  recognize: vi.fn(),
  storeCard: vi.fn(),
  guard: vi.fn((_guard: () => Promise<boolean>) => () => {}),
  shareStatus: vi.fn(),
  resumePublication: vi.fn(),
  cancelPublication: vi.fn(),
  remote: { open: vi.fn(), sync: vi.fn() },
  adopt: vi.fn(async () => {}),
  unshare: vi.fn(async () => ({ missing: 0 })),
  finish: vi.fn(async () => ({ phase: "COMPLETE" })),
}));
vi.mock("@/commands/ink-ocr", () => ({ recognizeInk: mocks.recognize }));
vi.mock("@/commands/card", async importOriginal => ({
  ...(await importOriginal<typeof import("@/commands/card")>()),
  createScopedCard: mocks.storeCard,
}));
vi.mock("@/commands", () => ({
  getAllWhiteboards: vi.fn(),
  getWhiteboardDirectory: vi.fn(),
  updateWhiteboardMeta: vi.fn(),
  rememberWhiteboardPage: vi.fn(),
  getWhiteboardById: vi.fn(),
  getWhiteboardByContentId: vi.fn(),
  searchEntities: async () => [],
  getProjectItemById: async (id: number) => ({
    id,
    projectItemType: EProjectItemType.Whiteboard,
    refType: "white-board",
    refId: 3,
    whiteboardContentId: 41,
  }),
  getWhiteboardPageHeader: async () => ({
    name: "甲",
    data: { documentKind: "whiteboard", documentId: mocks.docId, pageId: mocks.pageId },
  }),
  getWhiteboardContentById: async () => ({
    id: 41,
    name: "甲",
    data: { version: 3, children: [] },
  }),
}));
vi.mock("@/features/projects/components/ProjectView/EditProjectItem", () => ({
  default: () => null,
}));
vi.mock("@/features/projects/components/ProjectView/VideoNoteView", () => ({
  default: () => null,
}));
vi.mock("@/features/projects/components/ProjectView/AudioNoteView", () => ({
  default: () => null,
}));
vi.mock("@/features/projects/components/ProjectView/WebViewProjectItemView", () => ({
  default: () => null,
}));
vi.mock("@/features/projects/components/ProjectView/TableProjectItemView", () => ({
  default: () => null,
}));
vi.mock("@/features/projects/components/ProjectView/PdfProjectItemView", () => ({
  default: () => null,
}));
vi.mock("@/features/shared/whiteboard/editorKit", async () => {
  const { createEditorKit } = await import("@tau/editor");
  const kit = createEditorKit();
  return { getWhiteboardBodyKit: () => kit };
});
vi.mock("@/stores/useSettingStore", () => ({
  default: (selector: (state: unknown) => unknown) =>
    selector({ setting: { database: { active: "A" } } }),
}));
vi.mock("@/page/PageProvider", () => ({
  usePage: () => ({ registerLeaveGuard: mocks.guard }),
  usePageOptional: () => ({ registerLeaveGuard: mocks.guard }),
}));
vi.mock("@/commands/whiteboard-document", () => ({
  onWhiteboardDocumentProjected: () => vi.fn(),
  applyWhiteboardAgentOperations: vi.fn(),
  readWhiteboardShareStatus: mocks.shareStatus,
  publishWhiteboard: mocks.publish,
  resumeWhiteboardPublication: mocks.resumePublication,
  cancelWhiteboardPublication: mocks.cancelPublication,
  whiteboardRemoteBackend: mocks.remote,
  adoptWhiteboardEpoch: mocks.adopt,
  unshareWhiteboard: mocks.unshare,
  finishWhiteboardMigration: mocks.finish,
  whiteboardDocumentBackend: {
    open: mocks.open,
    release: mocks.release,
    append: mocks.append,
    flush: async () => ({ revision: mocks.revision, projectedRevision: mocks.revision }),
    snapshot: async () => ({ state: mocks.state }),
    events: () => () => {},
    drains: () => () => {},
    resumes: () => () => {},
    detached: (listener: (leaseId: string) => void) => {
      mocks.detached.add(listener);
      return () => mocks.detached.delete(listener);
    },
    drained: async () => {},
  },
}));
vi.mock("@tau/collaboration/whiteboard-outbox", () => ({
  IndexedWhiteboardOutbox: class {
    async list() {
      return [];
    }
    async put() {}
    async remove() {}
  },
}));
vi.mock("@/features/shared/whiteboard/DesktopWhiteboard", async () => {
  const { default: Canvas } = await import("@tau/whiteboard");
  const extensions: never[] = [];
  return {
    default: function DesktopCanvas(props: React.ComponentProps<typeof Canvas>) {
      mocks.binding = props.document;
      const dock = useWhiteboardDock(props);
      return (
        <Canvas
          {...props}
          extensions={extensions}
          showToolbar={false}
          outline={dock}
          showAttributeSetter={false}
        />
      );
    },
  };
});
let root: ReturnType<typeof createRoot> | undefined;
let source: Y.Doc;
beforeEach(() => {
  rememberDatabaseConnection({ databaseName: "A", connectionId: "whiteboard-test" });
  queryClient.clear();
  vi.clearAllMocks();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  mocks.revision = 0;
  mocks.binding = undefined;
  mocks.append.mockImplementation(async () => ({
    revision: ++mocks.revision,
    projectedRevision: mocks.revision,
  }));
  mocks.docId = crypto.randomUUID();
  source = new Y.Doc();
  const model = new WhiteboardModel(source);
  const pages = model.submit(
    [
      { type: "create_page", title: "甲" },
      { type: "create_page", title: "乙" },
    ],
    null
  ).createdIds;
  mocks.pageId = pages[0];
  mocks.state = Y.encodeStateAsUpdate(source);
  mocks.open.mockResolvedValue({
    identity: {
      databaseName: "A",
      documentId: mocks.docId,
      sourceId: "source",
      baselineId: "base",
      epoch: 0,
    },
    leaseId: "lease",
    pageId: pages[0],
    state: mocks.state,
    revision: 0,
    projectedRevision: 0,
  });
  mocks.release.mockResolvedValue(undefined);
  mocks.shareStatus.mockResolvedValue({
    binding: null,
    publication: null,
    migration: null,
    upgrade: null,
  });
});
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  queryClient.clear();
  source.destroy();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

it("右栏让位后释放高优先级句柄并恢复页面宿主，画布会话保持原实例", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const localRoot = createRoot(container);
  root = localRoot;
  const render = (open: boolean) => (
    <QueryClientProvider client={queryClient}>
      <DndProvider backend={HTML5Backend}>
        <DocumentBoardCanvas
          contentId={1}
          documentId={mocks.docId}
          pageId={mocks.pageId}
          standalone
        />
        <DocumentBoardCanvas
          contentId={1}
          documentId={mocks.docId}
          pageId={mocks.pageId}
          hostPriority={10}
          hostActive={open}
        />
      </DndProvider>
    </QueryClientProvider>
  );
  await act(async () => localRoot.render(render(true)));
  await vi.waitFor(() => expect(resolveActiveWhiteboardHost("A")?.priority).toBe(10));
  const dock = resolveActiveWhiteboardHost("A");
  if (!dock) throw new Error("白板宿主未就绪");
  const pageBinding = mocks.binding;
  await act(async () => localRoot.render(render(false)));
  expect(dock.lifetime.aborted).toBe(true);
  expect(resolveActiveWhiteboardHost("A")?.priority).toBe(0);
  expect(mocks.binding).toBe(pageBinding);
  await act(async () => localRoot.render(render(true)));
  expect(resolveActiveWhiteboardHost("A")?.hostId).not.toBe(dock.hostId);
});

function persistAppends() {
  mocks.append.mockImplementation(async (_lease: string, _batch: string, update: Uint8Array) => {
    Y.applyUpdate(source, update);
    return { revision: ++mocks.revision, projectedRevision: mocks.revision };
  });
}

it("列表给未命名白板命名后可以再次改名，过期表单不能覆盖新标题或改动页名", async () => {
  // 列表曾把托管标题交给元信息接口，导致首次命名被主进程拒绝。
  const initial = { id: 3, title: "", description: "", tags: [] };
  const commands = {
    getWhiteboardDirectory: async () => [
      {
        ...initial,
        updateTime: 0,
        documentId: mocks.docId,
        activeWhiteboardContentId: null,
        whiteboardContentIds: [41],
        whiteboardContentList: [
          { id: 41, name: "甲", data: { documentId: mocks.docId, pageId: mocks.pageId } },
        ],
      },
    ],
    updateWhiteboardMeta: async () => {
      throw new Error("只改托管标题不应写入元信息");
    },
  };
  persistAppends();
  const saved = new WhiteboardModel(source);
  const entry = whiteboardDocumentEntry({ databaseName: "A", contentId: 41 }, mocks.docId);
  const release = entry.retain();
  try {
    const named = { ...initial, title: "第一版" };
    await saveWhiteboardInfo("A", commands, initial, named);
    expect(saved.read().title).toBe("第一版");
    await saveWhiteboardInfo("A", commands, named, { ...named, title: "  修订  " });
    await expect(
      saveWhiteboardInfo("A", commands, named, { ...named, title: "过期编辑" })
    ).rejects.toBeInstanceOf(WhiteboardTitleConflict);
    expect(saved.read().title).toBe("修订");
    expect(saved.read().pages.map(page => page.title)).toEqual(["甲", "乙"]);
  } finally {
    saved.dispose();
    release();
  }
  await vi.waitFor(() => expect(entry.getSnapshot().phase).toBe("idle"));
});

it("项目关联的白板通过文档会话编辑，离页前确认增量保存", async () => {
  // 关联入口曾把托管页当旧快照打开，误报版本过高且无法保存。
  persistAppends();
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <QueryClientProvider client={queryClient}>
        <DndProvider backend={HTML5Backend}>
          <ProjectContext value={{ projectId: 2, itemId: 10 }}>
            <EditProjectView />
          </ProjectContext>
        </DndProvider>
      </QueryClientProvider>
    )
  );
  await vi.waitFor(() =>
    expect((mocks.binding as ReturnType<typeof createWhiteboardBinding> | undefined)?.pageId).toBe(
      mocks.pageId
    )
  );
  const binding = mocks.binding as ReturnType<typeof createWhiteboardBinding>;
  expect(binding.pageId).toBe(mocks.pageId);
  const entry = whiteboardDocumentEntry({ databaseName: "A", contentId: 41 }, mocks.docId);
  expect(entry.getSnapshot().client?.target).toEqual({ databaseName: "A", contentId: 41 });
  await act(async () => {
    binding.submit([
      {
        type: "edit_page_title",
        id: mocks.pageId,
        edit: { offset: 1, remove: 0, text: "：项目编辑" },
      },
    ]);
    expect(await mocks.guard.mock.calls.at(-1)![0]()).toBe(true);
  });
  const saved = new WhiteboardModel(source);
  try {
    expect(saved.read().pages[0].title).toBe("甲：项目编辑");
  } finally {
    saved.dispose();
  }
});

it("Activity 隐藏释放工具句柄并保留会话与历史，恢复后签发新句柄", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const ref = createRef<BoardCanvasHandle>();
  const render = (mode: "visible" | "hidden") => (
    <QueryClientProvider client={queryClient}>
      <DndProvider backend={HTML5Backend}>
        <Activity mode={mode}>
          <DocumentBoardCanvas
            contentId={1}
            documentId={mocks.docId}
            pageId={mocks.pageId}
            standalone
            ref={ref}
          />
        </Activity>
      </DndProvider>
    </QueryClientProvider>
  );
  await act(async () => root!.render(render("visible")));
  // 打开会话后还要读取共享状态，按就绪条件等待，不依赖固定延时。
  await vi.waitFor(() => expect(ref.current?.document).toBeTruthy());
  const context = {
    toolCallId: "activity",
    toolName: "get_whiteboard_context",
    source: "whiteboard-tools",
    databaseName: "A",
    conversationKey: "main-chat:activity",
  };
  const readTarget = async () => {
    const result = await executeWhiteboardTool("get_whiteboard_context", {}, context);
    if (!result || typeof result === "string") throw new Error("缺少白板上下文");
    return (JSON.parse(result.content) as { target: string }).target;
  };
  const firstHost = resolveActiveWhiteboardHost("A");
  expect(firstHost?.pageId).toBe(mocks.pageId);
  const firstTarget = await readTarget();
  await act(async () => {
    await ref.current!.document!.submit([
      { type: "edit_title", edit: { offset: 0, remove: 0, text: "历史" } },
    ]);
  });
  const binding = mocks.binding as { history: { undoStack: unknown[] } };
  expect(binding.history.undoStack).toHaveLength(1);
  const originalLocale = desktopLocaleSource.getSnapshot();
  const appends = mocks.append.mock.calls.length;
  const guard = mocks.guard.mock.calls.at(-1);
  try {
    for (const locale of ["zh-TW", "en-US"]) {
      await act(async () => desktopLocaleSource.setLocale(locale));
      expect(mocks.binding).toBe(binding);
      expect(binding.history.undoStack).toHaveLength(1);
      expect(mocks.open).toHaveBeenCalledTimes(1);
      expect(mocks.release).not.toHaveBeenCalled();
      expect(mocks.append.mock.calls.length).toBe(appends);
      expect(mocks.guard.mock.calls.at(-1)).toBe(guard);
    }
  } finally {
    await act(async () => desktopLocaleSource.setLocale(originalLocale));
  }
  await act(async () => root!.render(render("hidden")));
  expect(firstHost?.lifetime.aborted).toBe(true);
  expect(resolveActiveWhiteboardHost("A")).toBeNull();
  await expect(
    executeWhiteboardTool("read_whiteboard_elements", { target: firstTarget }, context)
  ).rejects.toThrow("目标句柄已失效");
  expect(mocks.release).not.toHaveBeenCalled();
  await act(async () => root!.render(render("visible")));
  await vi.waitFor(() => expect(resolveActiveWhiteboardHost("A")?.pageId).toBe(mocks.pageId));
  expect(await readTarget()).not.toBe(firstTarget);
  await expect(
    executeWhiteboardTool("read_whiteboard_elements", { target: firstTarget }, context)
  ).rejects.toThrow("目标句柄已失效");
  expect(ref.current?.document).toBeTruthy();
  expect(mocks.binding).toBe(binding);
  expect(binding.history.undoStack).toHaveLength(1);
  expect(mocks.open).toHaveBeenCalledTimes(1);
  await act(async () => root!.unmount());
  root = undefined;
  expect(resolveActiveWhiteboardHost("A")).toBeNull();
  await vi.waitFor(() => expect(mocks.release).toHaveBeenCalledTimes(1));
});

function createPageSwitcher() {
  const ref = createRef<BoardCanvasHandle>();
  const container = document.createElement("div");
  document.body.append(container);
  const localRoot = createRoot(container);
  root = localRoot;
  const open = (pageId: string) =>
    act(async () => {
      localRoot.render(
        <QueryClientProvider client={queryClient}>
          <DndProvider backend={HTML5Backend}>
            <DocumentBoardCanvas
              contentId={pageId === mocks.pageId ? 1 : 2}
              documentId={mocks.docId}
              pageId={pageId}
              ref={ref}
              standalone
            />
          </DndProvider>
        </QueryClientProvider>
      );
    });
  return { open, ref, container };
}

it("切页立即记住各页视角，窗口改变后保留中心，重新进入空白视野时全览", async () => {
  const width = vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(800);
  const height = vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(600);
  const model = new WhiteboardModel(source);
  const other = model.read().pages[1].id;
  const { open, container } = createPageSwitcher();
  try {
    await open(mocks.pageId);
    const current = () => (mocks.binding as ReturnType<typeof createWhiteboardBinding>)?.board;
    await vi.waitFor(() => expect(current()?.viewPort.width).toBe(800));
    const board = current();
    if (!board) throw new Error("白板尚未就绪");
    const move = (minX: number) =>
      act(async () => {
        board.apply(
          {
            type: "set_viewport",
            properties: board.viewPort,
            newProperties: {
              minX,
              minY: 2000,
              zoom: 2,
              width: container.clientWidth / 2,
              height: 300,
            },
          },
          false
        );
      });
    await act(async () => {
      board.apply({
        type: "insert_node",
        path: [0],
        node: FrameUtil.createFrame(3100, 2100, 100, 100),
      });
    });
    await move(3000);
    await open(other);
    expect(board.viewPort).toMatchObject({ minX: 0, minY: 0, zoom: 1 });
    await move(-900);
    width.mockReturnValue(1000);
    await open(mocks.pageId);
    expect(board.viewPort).toMatchObject({ minX: 2950, minY: 2000, zoom: 2 });
    // 用户主动移到空白处时不抢回视角，只有再次进入该页才纠正。
    await move(0);
    expect(board.viewPort.minX).toBe(0);
    await open(other);
    expect(board.viewPort.minX).toBe(-950);
    await open(mocks.pageId);
    const { minX, minY, width: w, height: h } = board.viewPort;
    expect(minX + w / 2).toBeCloseTo(3150);
    expect(minY + h / 2).toBeCloseTo(2150);
  } finally {
    width.mockRestore();
    height.mockRestore();
    model.dispose();
  }
});

it("共享房间新增页不依赖个人库行号，分屏跟随页名和删页且共用租约", async () => {
  const doc = await createWhiteboardDocument(
    { documentId: "room", baselineId: "shared", epoch: 0 },
    mocks.state
  );
  const room = new WhiteboardModel(doc);
  const second = room.read().pages[1].id;
  room.submit([{ type: "remove_page", id: mocks.pageId, observedElementIds: [] }], null);
  mocks.open.mockResolvedValue({ ...(await mocks.open()), state: Y.encodeStateAsUpdate(doc) });
  mocks.open.mockClear();
  room.dispose();
  doc.destroy();
  const board = {
    id: 1,
    title: "原稿",
    description: "",
    tags: [],
    updateTime: 0,
    whiteboardContentIds: [1],
    activeWhiteboardContentId: 1,
    whiteboardContentList: [
      {
        id: 1,
        name: "甲",
        data: { documentKind: "whiteboard", documentId: mocks.docId, pageId: mocks.pageId },
      },
    ],
  };
  const ref = createRef<BoardCanvasHandle>();
  const views = new Map<string, ReturnType<typeof useBoardSheets>>();
  function View({ name, selected }: { name: string; selected?: string }) {
    const sheets = useBoardSheets(board, "A", selected);
    views.set(name, sheets);
    return name === "main" ? (
      <DocumentBoardCanvas
        ref={ref}
        contentId={1}
        documentId={mocks.docId}
        pageId={sheets.header?.data.pageId ?? mocks.pageId}
        standalone
      />
    ) : null;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const localRoot = createRoot(container);
  root = localRoot;
  const render = (selected?: string) =>
    act(async () =>
      localRoot.render(
        <QueryClientProvider client={queryClient}>
          <DndProvider backend={HTML5Backend}>
            <View name="main" selected={selected} />
            <View name="dock" />
          </DndProvider>
        </QueryClientProvider>
      )
    );
  await render();
  await vi.waitFor(() => expect(ref.current?.document?.snapshot().pages[0]?.id).toBe(second));
  expect(views.get("main")?.activeId).toBe(second);
  const api = ref.current?.document;
  if (!api) throw new Error("画布未就绪");
  let added = "";
  await act(async () => {
    added = (await api.submit([{ type: "create_page", title: "丙" }])).createdIds[0];
  });
  await render(added);
  expect((mocks.binding as { pageId: string }).pageId).toBe(added);
  expect(views.get("dock")?.activeId).toBe(second);
  await act(async () => {
    await api.submit([
      { type: "move_page", id: added, beforeId: second },
      { type: "edit_page_title", id: added, edit: { offset: 1, remove: 0, text: "页" } },
    ]);
  });
  expect(views.get("dock")?.pages.map(p => p.name)).toEqual(["丙页", "乙"]);
  await act(async () => {
    await api.submit([{ type: "remove_page", id: added, observedElementIds: [] }]);
  });
  expect((mocks.binding as { pageId: string }).pageId).toBe(second);
  expect(mocks.open).toHaveBeenCalledTimes(1);
});

it("同一白板切页保持绑定与历史，不重复建立主进程租约", async () => {
  const { open, ref } = createPageSwitcher();
  const model = new WhiteboardModel(source);
  const next = model.read().pages[1].id;
  await open(mocks.pageId);
  await vi.waitFor(() => expect(ref.current?.document).toBeTruthy());
  await act(async () => {
    await ref.current!.document!.submit([
      { type: "edit_title", edit: { offset: 0, remove: 0, text: "改" } },
    ]);
  });
  const binding = mocks.binding;
  expect(resolveActiveWhiteboardHost("A")?.pageId).toBe(mocks.pageId);
  const context = {
    toolCallId: "turn",
    toolName: "get_whiteboard_context",
    source: "whiteboard-tools",
    databaseName: "A",
    conversationKey: "main-chat:turn",
  };
  const otherConversation = { ...context, conversationKey: "main-chat:other" };
  const [firstRes, concurrentRes, otherRes] = await Promise.all([
    executeWhiteboardTool("get_whiteboard_context", {}, context),
    executeWhiteboardTool("get_whiteboard_context", {}, context),
    executeWhiteboardTool("get_whiteboard_context", {}, otherConversation),
  ]);
  expect(firstRes).toMatchObject({
    content: expect.stringContaining(mocks.pageId),
  });
  const firstContent =
    typeof firstRes === "string"
      ? firstRes
      : firstRes && typeof firstRes === "object"
        ? firstRes.content
        : "";
  const firstTarget = (JSON.parse(firstContent) as { target: string }).target;
  if (!concurrentRes || typeof concurrentRes === "string")
    throw new Error("缺少并发读取的白板上下文");
  expect(JSON.parse(concurrentRes.content).target).toBe(firstTarget);
  if (!otherRes || typeof otherRes === "string") throw new Error("缺少另一对话的白板上下文");
  expect(JSON.parse(otherRes.content).target).not.toBe(firstTarget);
  await expect(
    executeWhiteboardTool("read_whiteboard_elements", { target: firstTarget }, otherConversation)
  ).rejects.toThrow("目标句柄已失效");
  await expect(
    executeWhiteboardTool(
      "read_whiteboard_elements",
      { target: firstTarget },
      { ...context, databaseName: "B" }
    )
  ).rejects.toThrow("当前白板页已失效");
  await open(next);
  // 切页后旧句柄立即失效，必须重新读取上下文，且整个过程不触碰动态 toolRegistry
  await expect(
    executeWhiteboardTool("read_whiteboard_elements", { target: firstTarget }, context)
  ).rejects.toThrow();
  expect(resolveActiveWhiteboardHost("A")?.pageId).toBe(next);
  expect(await executeWhiteboardTool("get_whiteboard_context", {}, context)).toMatchObject({
    content: expect.stringContaining(next),
  });
  expect(mocks.binding).toBe(binding);
  expect((binding as { pageId: string }).pageId).toBe(next);
  expect((binding as { history: { undoStack: unknown[] } }).history.undoStack).toHaveLength(1);
  expect(mocks.open).toHaveBeenCalledTimes(1);
  expect(mocks.release).not.toHaveBeenCalled();
});

const mount = async (standalone = true, breadcrumb?: React.ReactNode) => {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const ref = createRef<BoardCanvasHandle>();
  await act(async () =>
    root!.render(
      <QueryClientProvider client={queryClient}>
        <DndProvider backend={HTML5Backend}>
          <DocumentHostContext value={WHITEBOARD_PAGE_HOST}>
            {breadcrumb}
            <DocumentBoardCanvas
              contentId={1}
              documentId={mocks.docId}
              pageId={mocks.pageId}
              standalone={standalone}
              ref={ref}
            />
          </DocumentHostContext>
        </DndProvider>
      </QueryClientProvider>
    )
  );
  await vi.waitFor(() => expect(ref.current?.document).toBeTruthy());
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve));
  });
  return { container, ref };
};
async function openHandwriting() {
  vi.stubGlobal("electron", { ...window.electron, windowRole: "main" });
  await mount();
  const { ink } = mocks.binding as ReturnType<typeof createWhiteboardBinding>;
  const open = ink?.recognize;
  if (!open) throw Error("画布未接入手写识别");
  return (current = () => true) =>
    act(async () => open({ current, png: async () => new Uint8Array([1]) }));
}

function recognitionAction(key: "copy" | "card" | "retry") {
  const button = [...document.querySelectorAll("button")].find(
    b => b.textContent === inkLabels[key]
  );
  if (!button) throw Error("缺少识别操作 " + key);
  return button;
}

it("空识别可重试，存卡失败保留校对文字，连续点击只向起始连接保存一份", async () => {
  mocks.recognize.mockResolvedValueOnce("  ").mockResolvedValueOnce("初稿");
  const open = await openHandwriting();
  await open();
  await act(async () => recognitionAction("retry").click());
  const editor = document.querySelector("textarea");
  if (!editor) throw Error("缺少校对输入框");
  expect(editor.value).toBe("初稿");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(editor, "批注\n42");
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
  mocks.storeCard.mockRejectedValueOnce(Error("disk full"));
  await act(async () => recognitionAction("card").click());
  expect(document.querySelector("textarea")?.value).toBe("批注\n42");
  const saved: unknown[] = [];
  mocks.storeCard.mockImplementation(async (databaseName, card) => {
    saved.push({
      databaseName,
      connection: currentCommandScope()?.connectionId,
      content: card.content,
    });
    return { id: 7 };
  });
  const save = recognitionAction("card");
  await act(async () => {
    save.click();
    save.click();
  });
  expect(saved).toEqual([
    {
      databaseName: "A",
      connection: "whiteboard-test",
      content: [
        { type: "paragraph", children: [{ type: "formatted", text: "批注" }] },
        { type: "paragraph", children: [{ type: "formatted", text: "42" }] },
      ],
    },
  ]);
  expect(document.querySelector("textarea")).toBeNull();
});

it.each(["识别", "存卡"])("%s等待期间资料库重连，迟到回执不能关闭或覆盖新选区", async phase => {
  const old = Promise.withResolvers<string>();
  if (phase === "存卡") {
    mocks.recognize.mockResolvedValueOnce("已校对");
    mocks.storeCard.mockReturnValueOnce(old.promise.then(() => ({ id: 8 })));
  } else mocks.recognize.mockReturnValueOnce(old.promise);
  mocks.recognize.mockResolvedValueOnce("新选区");
  const open = await openHandwriting();
  await open();
  if (phase === "存卡") {
    await act(async () => recognitionAction("card").click());
    expect(recognitionAction("copy").disabled).toBe(true);
  }
  await act(async () => rememberDatabaseConnection({ databaseName: "A", connectionId: "next" }));
  await open();
  const text = () => document.querySelector("textarea")?.value;
  expect(text()).toBe("新选区");
  await act(async () => old.resolve("旧选区"));
  expect(text()).toBe("新选区");
  if (phase === "识别") expect(mocks.storeCard).not.toHaveBeenCalled();
});

it("识别结果只允许当前选区复制，过期后不能写入剪贴板或卡片", async () => {
  const copied: string[] = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        copied.push(text);
      },
    },
  });
  try {
    const open = await openHandwriting();
    mocks.recognize.mockResolvedValueOnce("原文").mockResolvedValueOnce("旧选区");
    await open();
    await act(async () => recognitionAction("copy").click());
    expect(copied).toEqual(["原文"]);
    let current = true;
    await open(() => current);
    current = false;
    await act(async () => recognitionAction("copy").click());
    expect(copied).toEqual(["原文"]);
    expect(document.querySelector("textarea")).toBeNull();
    expect(mocks.storeCard).not.toHaveBeenCalled();
  } finally {
    Reflect.deleteProperty(navigator, "clipboard");
  }
});

it("两个标题栏按钮切换同一个停靠栏，重新打开各自恢复上次的宽度", async () => {
  useWhiteboardDockStore.setState({ panel: null });
  const { container } = await mount(
    true,
    <>
      <OutlineToggle />
      <ShelfToggle />
    </>
  );
  const [outline, shelf] = container.querySelectorAll<HTMLButtonElement>("button[aria-expanded]");
  const visible = () => container.querySelector<HTMLElement>('aside[aria-hidden="false"]');
  const resize = () => visible()!.querySelector<HTMLElement>('[role="separator"]')!;
  const dragTo = (target: number) => {
    const handle = resize();
    handle.setPointerCapture = () => undefined;
    const start = Number(handle.getAttribute("aria-valuenow"));
    const pointer = (type: string, clientX: number) =>
      act(() => {
        handle.dispatchEvent(
          new MouseEvent(type, { bubbles: true, clientX, buttons: type === "pointerup" ? 0 : 1 })
        );
      });
    pointer("pointerdown", start);
    pointer("pointermove", target);
    pointer("pointerup", target);
  };

  expect(visible()).toBeNull();
  await act(async () => outline.click());
  const dock = visible()!;
  expect(dock.nextElementSibling).toBe(container.querySelector("[data-whiteboard-root]"));
  dragTo(311);
  expect(dock.style.width).toBe("311px");

  await act(async () => shelf.click());
  expect(visible()).toBe(dock);
  expect(dock.querySelector('[role="listbox"]')).not.toBeNull();
  expect(outline.getAttribute("aria-expanded")).toBe("false");
  dragTo(376);
  expect(dock.style.width).toBe("376px");

  await act(async () => outline.click());
  expect(dock.style.width).toBe("311px");
  await act(async () => outline.click());
  expect(visible()).toBeNull();
  await act(async () => shelf.click());
  expect(dock.style.width).toBe("376px");
  await act(async () => shelf.click());
  expect(visible()).toBeNull();
});
it("未共享白板不显示常态保存提示并提供共享入口；嵌入画布不提供", async () => {
  const { container } = await mount();
  expect(container.textContent).not.toContain("已保存在本机");
  expect(container.textContent).toContain("共享");
  // 共享入口在右下状态栏，不在顶部状态行
  expect(container.querySelector('[role="status"]')).toBeNull();
  expect(mocks.remote.open).not.toHaveBeenCalled();
  await act(async () => root!.unmount());
  root = undefined;
  const embedded = await mount(false);
  expect(embedded.container.querySelector("button")?.textContent ?? "").not.toBe("共享");
  expect(embedded.container.textContent).not.toContain("共享");
});
it("已共享白板照常同步，确认前后均不显示常态同步提示", async () => {
  mocks.shareStatus.mockResolvedValue({
    binding: { serverUrl: "https://collab.test", documentId: "room" },
    publication: null,
    migration: null,
  });
  let release: () => void = () => {};
  mocks.remote.open.mockResolvedValue({ requiresRebind: false, pending: 0 });
  mocks.remote.sync.mockImplementation(
    () =>
      new Promise(resolve => {
        release = () =>
          resolve({ requiresRebind: false, localRevision: mocks.revision, pending: 0 });
      })
  );
  const { container } = await mount();
  await vi.waitFor(() =>
    expect(mocks.remote.open).toHaveBeenCalledWith("lease", "https://collab.test")
  );
  await vi.waitFor(() => expect(mocks.remote.sync).toHaveBeenCalled());
  expect(container.textContent).not.toContain("已同步");
  expect(container.textContent).not.toContain("已保存在本机");
  await act(async () => release());
  const client = whiteboardDocumentEntry(
    { databaseName: "A", contentId: 1 },
    mocks.docId
  ).getSnapshot().client!;
  await vi.waitFor(() => expect(whiteboardRemoteSync(client)?.getSnapshot().phase).toBe("synced"));
  expect(container.textContent).not.toContain("已同步");
  expect(container.textContent).toContain("已共享");
});
it("首次共享未完成时只提供按原操作继续或取消", async () => {
  mocks.shareStatus.mockResolvedValue({
    binding: null,
    publication: { operationId: "share-1", roomCreated: true },
    migration: null,
  });
  const { container } = await mount();
  expect(container.textContent).toContain("共享没有完成");
  const labels = [...container.querySelectorAll("button")].map(button => button.textContent);
  expect(labels).toContain("继续共享");
  expect(labels).toContain("取消共享");
  expect(labels).not.toContain("共享");
  expect(mocks.remote.open).not.toHaveBeenCalled();
  let finish: () => void = () => undefined;
  mocks.resumePublication.mockReturnValueOnce(
    new Promise<void>(resolve => {
      finish = resolve;
    })
  );
  await act(async () => button(whiteboardChromeTranslator.t("chrome.pending.resume"))?.click());
  expect(mocks.resumePublication).toHaveBeenCalledExactlyOnceWith("A", "share-1");
  const originalLocale = desktopLocaleSource.getSnapshot();
  const binding = mocks.binding;
  try {
    for (const locale of ["zh-TW", "en-US"]) {
      await act(async () => desktopLocaleSource.setLocale(locale));
      expect(mocks.binding).toBe(binding);
      expect(mocks.resumePublication).toHaveBeenCalledTimes(1);
      expect(mocks.cancelPublication).not.toHaveBeenCalled();
      expect(button(whiteboardChromeTranslator.t("chrome.pending.resume"))?.disabled).toBe(true);
      expect(button(whiteboardChromeTranslator.t("chrome.pending.cancel"))?.disabled).toBe(true);
    }
  } finally {
    await act(async () => {
      desktopLocaleSource.setLocale(originalLocale);
      finish();
    });
  }
});

const SHARED = { serverUrl: "https://collab.test", documentId: "room" };
const button = (label: string) =>
  [...document.querySelectorAll("button")].find(item => item.textContent === label);
/** 对话框渲染在页面末尾，同名的确认按钮取最后一个。 */
const confirmButton = (label: string) =>
  [...document.querySelectorAll("button")].filter(item => item.textContent === label).at(-1)!;
it("发起共享时旧会话失效，弹窗完成渲染后释放旧模型并接入新会话", async () => {
  await mount();
  const entry = whiteboardDocumentEntry({ databaseName: "A", contentId: 1 }, mocks.docId);
  const previous = entry.getSnapshot().client!;
  const dispose = vi.spyOn(previous.model, "dispose");
  const originalOpen = await mocks.open.mock.results[0].value;
  let finishOpen!: () => void;
  mocks.open.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finishOpen = () => resolve({ ...originalOpen, leaseId: "shared-lease" });
      })
  );
  mocks.publish.mockImplementation(async () => {
    for (const listener of mocks.detached) listener("lease");
    // 查询尚未提交到 React 时，弹窗仍持有旧模型。
    await Promise.resolve();
    await Promise.resolve();
    expect(previous.isDisposed).toBe(false);
    expect(dispose).not.toHaveBeenCalled();
    expect(previous.model.read().pages).toHaveLength(2);
    return SHARED;
  });
  await act(async () => button("共享")!.click());
  await act(async () => confirmButton("发起共享").click());
  expect(mocks.publish).toHaveBeenCalledTimes(1);
  await expect(mocks.publish.mock.results[0].value).resolves.toEqual(SHARED);
  await act(async () => finishOpen());
  await vi.waitFor(() => expect(dispose).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => {
    const current = entry.getSnapshot().client!;
    expect(current.leaseId).toBe("shared-lease");
    expect(current.isDisposed).toBe(false);
  });
  expect(document.body.textContent).not.toContain("白板文档已释放");
});

it("共享已结束时提供转为本机白板，确认后以 detach 方式执行", async () => {
  mocks.shareStatus.mockResolvedValue({
    binding: SHARED,
    publication: null,
    migration: null,
    upgrade: null,
  });
  mocks.remote.open.mockRejectedValue(new Error("DOCUMENT_CLOSED: 共享已结束或尚未发布"));
  await mount();
  await vi.waitFor(() => expect(button("转为本机白板")).toBeTruthy());
  expect(document.body.textContent).toContain("共享已结束");
  await act(async () => button("转为本机白板")!.click());
  await act(async () => confirmButton("转为本机白板").click());
  await vi.waitFor(() =>
    expect(mocks.unshare).toHaveBeenCalledWith("lease", {
      operationId: expect.any(String),
      mode: "detach",
    })
  );
});

it("协作区域渲染异常只替换局部，画布仍挂载并可恢复面板", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  let failed = true;
  let attempts = 0;
  const panel = () => {
    attempts++;
    if (failed) throw new Error("共享面板渲染故障");
    return <span>协作面板正常</span>;
  };
  const Panel = panel;
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await act(async () =>
      root!.render(
        <>
          <div data-testid="canvas">画布仍在</div>
          <WhiteboardCollaborationBoundary resetKey="view">
            <Panel />
          </WhiteboardCollaborationBoundary>
        </>
      )
    );
    const canvas = container.querySelector('[data-testid="canvas"]');
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    const originalLocale = desktopLocaleSource.getSnapshot();
    const failedAttempts = attempts;
    try {
      for (const locale of ["zh-TW", "en-US"]) {
        await act(async () => desktopLocaleSource.setLocale(locale));
        expect(container.querySelector('[data-testid="canvas"]')).toBe(canvas);
        expect(container.querySelector('[role="alert"]')).not.toBeNull();
        expect(attempts).toBe(failedAttempts);
      }
    } finally {
      await act(async () => desktopLocaleSource.setLocale(originalLocale));
    }
    failed = false;
    await act(async () => button(whiteboardChromeTranslator.t("chrome.retry"))!.click());
    expect(container.querySelector('[data-testid="canvas"]')).toBe(canvas);
    expect(container.textContent).toContain("协作面板正常");
  } finally {
    errors.mockRestore();
  }
});

it("交接打开失败保留旧画布只读，重试成功才释放旧模型", async () => {
  const { ref, container } = await mount();
  const entry = whiteboardDocumentEntry({ databaseName: "A", contentId: 1 }, mocks.docId);
  const old = entry.getSnapshot().client!;
  const binding = mocks.binding;
  mocks.open.mockRejectedValueOnce(new Error("重新打开失败"));
  await act(async () => {
    for (const listener of mocks.detached) listener("lease");
  });
  await vi.waitFor(() => expect(entry.getSnapshot().phase).toBe("error"));
  expect(container.textContent).toContain("当前画布只读");
  expect(mocks.binding).toBe(binding);
  expect(old.isDisposed).toBe(false);
  expect(old.getSnapshot().frozen).toBe(true);
  expect(ref.current?.document?.snapshot().pages).toHaveLength(2);
  await expect(mocks.guard.mock.calls.at(-1)![0]()).resolves.toBe(true);
  await act(async () => button("重试")!.click());
  await vi.waitFor(() => expect(entry.getSnapshot().phase).toBe("ready"));
  expect(entry.getSnapshot().client).not.toBe(old);
  expect(old.isDisposed).toBe(true);
});

it("主白板租约被替换后自动重建画布，旧模型不接管新会话", async () => {
  await mount();
  const entry = whiteboardDocumentEntry({ databaseName: "A", contentId: 1 }, mocks.docId);
  const previous = entry.getSnapshot().client;
  const previousBinding = mocks.binding;
  if (!previous) throw new Error("旧白板会话不存在");
  await act(async () => {
    for (const listener of [...mocks.detached]) listener("lease");
    await vi.waitFor(() => {
      expect(entry.getSnapshot().phase).toBe("ready");
      expect(entry.getSnapshot().client).not.toBe(previous);
    });
  });
  expect(mocks.binding).not.toBe(previousBinding);
  expect(previous.isDisposed).toBe(true);
});

it.skipIf(process.env.TAU_DATABASE_RECONNECT_STRESS !== "1")(
  "主白板连续租约替换仍重建画布并释放旧模型",
  async () => {
    await mount();
    const entry = whiteboardDocumentEntry({ databaseName: "A", contentId: 1 }, mocks.docId);
    const rounds = 100;
    for (let index = 0; index < rounds; index++) {
      const previous = entry.getSnapshot().client;
      const previousBinding = mocks.binding;
      if (!previous) throw new Error("白板会话不存在");
      await act(async () => {
        for (const listener of [...mocks.detached]) listener("lease");
        await vi.waitFor(() => {
          expect(entry.getSnapshot().phase).toBe("ready");
          expect(entry.getSnapshot().client).not.toBe(previous);
        });
      });
      expect(mocks.binding).not.toBe(previousBinding);
      expect(previous.isDisposed).toBe(true);
    }
    console.info(`[managed whiteboard stress] replacements=${rounds}, oldModelsDisposed=${rounds}`);
  },
  120_000
);
