// 对话页：经真实 router 入栈；AI 服务替身只在运行层发快照，覆盖新对话首发建会话、
// 流式回答、写入审批走宿主作答、工具时间线与回答操作、未配置引导与对话记录。

import { act } from "react";
import * as tauriCore from "@tauri-apps/api/core";
import { mobileLocaleSource, mobileTranslator } from "../../../services/i18n";
import { workspaceT } from "../workspace.binding";
import { conversationT } from "../conversation.binding";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { Role } from "@tau/shared/chat-core";
import { QueryClient } from "@tanstack/react-query";
import { PageHost, RouterProvider, getNavigator } from "../../../router";
import { getQueryClient, PageQueryProvider } from "../../../router/query/PageQueryProvider";
import { AppContext, type AppContextValue } from "../../../app/AppContext";
import { ChatActivityBar } from "../../../components/ChatActivityBar";
import { useChatStore, type ChatState } from "../../../services/aiChat/chatController";
import type { BookAnnotationRecord, UnifiedBookEntry } from "../../../services/ebooks";
import MediaChat from "../../mediaNotes/components/MediaChat";
import type { MediaNoteDetailResponse } from "../../../services/mediaNotes";
import { registerActiveBookReader, type BookJumpTarget } from "../../ebooks/editor/bookReference";
import { BookChat } from "../../ebooks/components/BookChat";
import { useLinkedChatState } from "../../../hooks/useLinkedChatState";
import type { SettingCompat } from "../../../types";
import { subscribeReplicaNotices } from "../../../services/replica-notices";
import { setActiveDatabase } from "../../../services/database-runtime";
import {
  setPendingAiShareImages,
  getPendingAiShareImages,
  clearPendingAiShareImages,
} from "../../shareIntake/shareAiHandoff";
import "../../cards/pages/home.page";
import "../pages/aiChat.page";
import "../pages/aiChatHistory.page";

type Listener = (notification: unknown) => void;
const replica = vi.hoisted(() => ({
  deliver: undefined as ((event: { payload: unknown }) => void) | undefined,
}));
vi.mock("@tauri-apps/api/core", { spy: true });
vi.mock("@tauri-apps/api/event", async importOriginal => ({
  ...(await importOriginal<object>()),
  listen: async (name: string, listener: (event: { payload: unknown }) => void) => {
    if (name === "database:replica-committed") replica.deliver = listener;
    return () => {
      if (replica.deliver === listener) replica.deliver = undefined;
    };
  },
}));
const service = vi.hoisted(() => {
  const listeners = new Map<string, Listener>();
  const skills = {
    list: vi.fn<(signal?: AbortSignal) => Promise<object[]>>(async () => []),
    available: (_databaseName: string, signal?: AbortSignal) => skills.list(signal),
  };
  return {
    listeners,
    lifecycle: {
      waitForResume: async () => undefined,
      prepareMaintenance: async () => () => undefined,
    },
    tools: { list: vi.fn((): Array<{ id: string }> => []) },
    skills,
    sessions: {
      create: vi.fn(),
      get: vi.fn(),
      list: vi.fn(),
      patch: vi.fn(),
      remove: vi.fn(),
      editHistory: vi.fn(),
    },
    runs: {
      start: vi.fn(),
      abort: vi.fn(),
      subscribe: vi.fn((runId: string, listener: Listener) => {
        listeners.set(runId, listener);
        return () => listeners.delete(runId);
      }),
    },
    interactions: { resolveApproval: vi.fn(), answerQuestion: vi.fn() },
  };
});
vi.mock("../../../services/ai", () => ({ getMobileAiService: () => service }));
const sql = vi.hoisted(() => vi.fn());
vi.mock("../../../services/tauri", async importOriginal => ({
  ...(await importOriginal<object>()),
  aiSqlQuery: sql,
}));
vi.mock("../../cards/editorExtensions/ContentLinkPreviewSheet", () => ({
  ContentLinkPreviewSheet: (props: { open: boolean; target: { contentTitle: string } | null }) =>
    props.open ? <div data-testid="ref-preview">预览：{props.target?.contentTitle}</div> : null,
}));
vi.mock("../../../services/aiChat/hostTools", () => ({
  registerHostCapabilities: () => ({ toolIds: ["host:create_todo"], dispose: vi.fn() }),
}));
vi.mock("../../../components/toast", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn() }),
}));

let setting: SettingCompat;
let host: HTMLDivElement;
let root: Root;

const row = (id: string, title = "新对话") => ({
  id,
  scope: "main-chat",
  title,
  updateTime: Date.now(),
  messageCount: 0,
});
const session = (id: string, messages: unknown[] = [], title = "新对话") => ({
  row: row(id, title),
  revision: "r1",
  messages,
});

function makeSetting(assigned: boolean, { reasoning = false } = {}): SettingCompat {
  return {
    database: { active: "data.db", databases: [] },
    llmProviders: [
      {
        id: "p",
        name: "DeepSeek",
        baseUrl: "https://x.test",
        api: "openai-completions",
        configured: true,
        models: [{ id: "m", name: "DeepSeek V4", reasoning, input: ["text"] }],
      },
    ],
    llmUsageSettings: { chat: assigned ? { providerId: "p", modelId: "m" } : null },
  } as unknown as SettingCompat;
}

function mount(rootContent = <div />) {
  const app = {
    syncSettings: {
      get safeSetting() {
        return setting;
      },
    },
  } as unknown as AppContextValue;
  act(() =>
    root.render(
      <PageQueryProvider>
        <RouterProvider rootKey="home">
          <AppContext.Provider value={app}>
            <PageHost rootContent={rootContent} />
          </AppContext.Provider>
        </RouterProvider>
      </PageQueryProvider>
    )
  );
}

const activePage = () => document.querySelector('[data-page-active="true"]')!;
const text = () => activePage()?.textContent ?? "";
async function waitFor(condition: () => boolean) {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > 3000) throw new Error(`waitFor 超时：${text().slice(0, 200)}`);
    await act(async () => new Promise(resolve => setTimeout(resolve, 25)));
  }
}
async function open(page: string, params: object) {
  await act(async () => {
    getNavigator().push(page as never, params as never);
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}
const pressable = (label: string, scope: ParentNode = activePage()) =>
  [...scope.querySelectorAll<HTMLElement>("button, [role='button']")].find(node =>
    (node.getAttribute("aria-label") ?? node.textContent ?? "").trim().startsWith(label)
  );
async function click(element: HTMLElement | undefined) {
  if (!element) throw new Error("找不到可点击元素");
  await act(async () => {
    element.click();
    await Promise.resolve();
  });
}
function type(value: string) {
  const textarea = activePage().querySelector("textarea")!;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  act(() => {
    setter.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
/** 助手消息按投影后的形状给出：正文与工具调用都在 assistant_blocks 里 */
const assistantText = (content: string) => ({
  role: Role.Assistant,
  content,
  assistant_blocks: [{ id: "b1", turnId: "t1", type: "text", state: "streaming", content }],
});
const assistantTool = (toolCallId: string, toolName: string, input: object) => ({
  role: Role.Assistant,
  content: "",
  assistant_blocks: [
    {
      id: "b2",
      turnId: "t1",
      type: "tool_call",
      state: "streaming",
      toolCall: {
        id: toolCallId,
        type: "function",
        function: { name: toolName, arguments: JSON.stringify(input) },
      },
      execution: {
        toolCallId,
        toolName,
        status: "awaiting-approval",
        metadata: { interactionExecutionId: "e1" },
        input: JSON.stringify(input),
        timestamp: Date.now(),
      },
    },
  ],
});

function emit(runId: string, event: object) {
  act(() => service.listeners.get(runId)?.({ runId, seq: 1, event }));
}

// 对话页带 Markdown / 公式渲染，冷启动转译较慢；先加载懒加载的页面模块，避免计入各用例的等待
beforeAll(async () => {
  await import("../ChatPage");
  await import("../ChatHistoryPage");
}, 60_000);

beforeEach(() => {
  vi.clearAllMocks();
  service.tools.list.mockReturnValue([]);
  service.skills.list.mockResolvedValue([]);
  service.sessions.list.mockResolvedValue({ items: [], nextOffset: 0, hasMore: false });
  service.listeners.clear();
  useChatStore.setState({ chats: {}, pending: {} });
  window.history.replaceState(null, "");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => mobileLocaleSource.setLocale("zh-CN"));
  act(() => root.unmount());
  setActiveDatabase("");
  host.remove();
});

it("未给对话分配模型：显示引导并可去设置", async () => {
  setting = makeSetting(false);
  mount();
  await open("aiChat", { sessionId: "s1", isNew: "1" });
  await waitFor(() => text().includes("先接一个 AI 服务"));
  expect(text()).toContain("选择对话模型");
});

it.each(["aiChat", "aiChatHistory"])(
  "%s 首次加载列表期间只收到一次同步通知，旧查询完成后仍可打开新增会话",
  async page => {
    setting = makeSetting(true);
    const context = { database: "data.db", generation: "generation", version: 0 };
    setActiveDatabase(context.database);
    const client = getQueryClient();
    const lists = { queryKey: ["aiChat"] };
    client.removeQueries(lists);
    const stop = await subscribeReplicaNotices(context, client);
    // 首次读取拿到的是提交前的空目录，通知不能被这次在途读取吞掉。
    let finish: () => void = () => undefined;
    const pending = new Promise<void>(resolve => {
      finish = resolve;
    });
    const incoming = row("remote", "异地读书笔记");
    service.sessions.list
      .mockImplementationOnce(async () => {
        await pending;
        return { items: [], hasMore: false, nextOffset: 0 };
      })
      .mockResolvedValue({ items: [incoming], hasMore: false, nextOffset: 1 });
    service.sessions.get.mockResolvedValue(session(incoming.id, [], incoming.title));
    try {
      mount();
      await open(page, page === "aiChat" ? { sessionId: "draft", isNew: "1" } : {});
      await vi.waitFor(() => expect(client.isFetching(lists)).toBeGreaterThan(0));
      await act(async () => {
        replica.deliver?.({ payload: { ...context, tables: ["chat_session"] } });
      });
      await act(async () => {
        finish();
        await vi.waitFor(() => expect(client.isFetching(lists)).toBe(0));
      });
      const item = pressable(incoming.title);
      if (!item) throw new Error("同步的会话没有出现在列表中");
      await act(async () => {
        item.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
        item.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
        item.click();
      });
      await vi.waitFor(() =>
        expect(useChatStore.getState().chats[incoming.id]?.revision).toBe("r1")
      );
    } finally {
      stop();
      finish();
      client.removeQueries(lists);
    }
  }
);

it("文件接收通知原位刷新PDF对话，保留输入框、草稿、选区和本机模型", async () => {
  setting = makeSetting(true);
  setActiveDatabase("data.db");
  const old = {
    role: Role.User,
    content: "PDF原问题",
    clientId: "local-question",
    piEntryIds: ["old-question"],
  };
  service.sessions.get.mockResolvedValue(session("received-pdf", [old], "PDF原对话"));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let stop: () => void = () => undefined;
  try {
    mount();
    await open("aiChat", { sessionId: "received-pdf" });
    await vi.waitFor(() =>
      expect(useChatStore.getState().chats["received-pdf"]?.title).toBe("PDF原对话")
    );
    type("尚未发送的本机草稿");
    const page = activePage(),
      textarea = page.querySelector("textarea")!;
    act(() => {
      textarea.focus();
      textarea.setSelectionRange(2, 5);
    });
    const model = useChatStore.getState().chats["received-pdf"].model;
    await act(async () => {
      stop = await subscribeReplicaNotices(
        { database: "data.db", generation: "generation", version: 0 },
        client
      );
    });
    await vi.waitFor(() =>
      expect(service.sessions.get.mock.calls.length).toBeGreaterThanOrEqual(2)
    );
    service.sessions.get.mockResolvedValue({
      ...session(
        "received-pdf",
        [
          { ...old, clientId: "pi:old-question" },
          { ...assistantText("远端PDF回答"), piEntryIds: ["remote-answer"] },
        ],
        "PDF收到的标题"
      ),
      revision: "received",
    });
    await act(async () => {
      replica.deliver?.({
        payload: { database: "data.db", generation: "generation", tables: ["chat_session"] },
      });
      await vi.waitFor(() =>
        expect(useChatStore.getState().chats["received-pdf"].revision).toBe("received")
      );
    });
    expect(activePage()).toBe(page);
    expect(activePage().querySelector("textarea")).toBe(textarea);
    expect(textarea.value).toBe("尚未发送的本机草稿");
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([2, 5]);
    expect(document.activeElement).toBe(textarea);
    expect(text()).toContain("远端PDF回答");
    expect(useChatStore.getState().chats["received-pdf"].messages[0].clientId).toBe(
      "local-question"
    );
    expect(useChatStore.getState().chats["received-pdf"].model).toBe(model);
    expect(service.runs.start).not.toHaveBeenCalled();
    expect(service.sessions.patch).not.toHaveBeenCalled();
  } finally {
    stop();
    client.clear();
    setActiveDatabase("");
  }
});

it("先打开尚缺文件的PDF对话，材料到齐通知后在原页面恢复可用", async () => {
  setting = makeSetting(true);
  setActiveDatabase("data.db");
  service.sessions.get.mockRejectedValueOnce(new Error("SDK 文件尚未收到"));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let stop: () => void = () => undefined;
  try {
    await act(async () => {
      stop = await subscribeReplicaNotices(
        { database: "data.db", generation: "generation", version: 0 },
        client
      );
    });
    mount();
    await open("aiChat", { sessionId: "pending-pdf" });
    await vi.waitFor(() => expect(activePage().querySelector('[role="alert"]')).not.toBeNull());
    const page = activePage(),
      textarea = page.querySelector("textarea")!;
    type("等待原件时写下的草稿");
    const sendButton = pressable(workspaceT("composer.send")) as HTMLButtonElement;
    expect(sendButton.disabled).toBe(true);
    service.sessions.get.mockResolvedValue(
      session("pending-pdf", [{ role: Role.User, content: "已到齐的PDF历史" }], "已接收PDF对话")
    );
    await act(async () => {
      replica.deliver?.({
        payload: { database: "data.db", generation: "generation", tables: ["chat_session"] },
      });
      await vi.waitFor(() =>
        expect(useChatStore.getState().chats["pending-pdf"]?.revision).toBe("r1")
      );
    });
    expect(activePage()).toBe(page);
    expect(activePage().querySelector("textarea")).toBe(textarea);
    expect(sendButton.disabled).toBe(false);
    expect(textarea.value).toBe("等待原件时写下的草稿");
    expect(activePage().querySelector('[role="alert"]')).toBeNull();
    expect(text()).toContain("已到齐的PDF历史");
    expect(service.runs.start).not.toHaveBeenCalled();
  } finally {
    stop();
    client.clear();
    setActiveDatabase("");
  }
});

it("接收导致启动版本冲突时保留草稿，读取新历史后由用户原样重试", async () => {
  setting = makeSetting(true);
  const old = { role: Role.User, content: "旧PDF问题", piEntryIds: ["old"] };
  service.sessions.get.mockResolvedValue(session("send-race", [old], "已有PDF对话"));
  mount();
  await open("aiChat", { sessionId: "send-race" });
  await vi.waitFor(() => expect(useChatStore.getState().chats["send-race"]?.revision).toBe("r1"));
  type("不能丢失的本机问题");
  const input = activePage().querySelector("textarea")!;
  service.sessions.get.mockResolvedValue({
    ...session(
      "send-race",
      [old, { ...assistantText("新收到的PDF回答"), piEntryIds: ["remote"] }],
      "已有PDF对话"
    ),
    revision: "received",
  });
  service.runs.start.mockRejectedValueOnce({
    code: "AI_SESSION_REVISION_CONFLICT",
    message: "会话已接收新历史",
  });
  await click(pressable(workspaceT("composer.send")));
  await vi.waitFor(() =>
    expect(useChatStore.getState().chats["send-race"].error?.code).toBe(
      "AI_SESSION_REVISION_CONFLICT"
    )
  );
  expect(input.value).toBe("不能丢失的本机问题");
  await vi.waitFor(() =>
    expect(useChatStore.getState().chats["send-race"].revision).toBe("received")
  );
  expect(service.runs.start).toHaveBeenCalledTimes(1);
  await click(pressable(workspaceT("composer.send")));
  await vi.waitFor(() => expect(service.runs.start).toHaveBeenCalledTimes(2));
  expect(service.runs.start.mock.calls[1][0]).toEqual(
    expect.objectContaining({
      expectedRevision: "received",
      message: [{ type: "text", text: "不能丢失的本机问题" }],
    })
  );
  await vi.waitFor(() => expect(input.value).toBe(""));
});

it("PDF拥有者删除导致启动拒绝时，原页面保留草稿与输入选区", async () => {
  setting = makeSetting(true);
  service.sessions.get.mockResolvedValue(
    session(
      "deleted-owner",
      [{ role: Role.User, content: "旧问题", piEntryIds: ["old"] }],
      "PDF对话"
    )
  );
  mount();
  await open("aiChat", { sessionId: "deleted-owner" });
  await vi.waitFor(() =>
    expect(useChatStore.getState().chats["deleted-owner"]?.revision).toBe("r1")
  );
  type("删除时仍在输入的问题");
  const input = activePage().querySelector("textarea");
  if (!input) throw new Error("原输入区缺失");
  await act(async () => {
    input.focus();
    input.setSelectionRange(2, 5);
  });
  service.runs.start.mockRejectedValueOnce({
    code: "AI_SESSION_OWNER_MISSING",
    message: "PDF 已删除，原输入保留",
  });
  await click(pressable(workspaceT("composer.send")));
  await vi.waitFor(() =>
    expect(useChatStore.getState().chats["deleted-owner"].error?.code).toBe(
      "AI_SESSION_OWNER_MISSING"
    )
  );
  expect(activePage().querySelector("textarea")).toBe(input);
  expect(input.value).toBe("删除时仍在输入的问题");
  expect([input.selectionStart, input.selectionEnd]).toEqual([2, 5]);
  expect(document.activeElement).toBe(input);
  expect(useChatStore.getState().chats["deleted-owner"].status).toBe("idle");
  expect(service.runs.start).toHaveBeenCalledTimes(1);
});

it("首发还在建会话时立即显示提问，收到正式快照后只保留一条并保留下一条草稿", async () => {
  setting = makeSetting(true);
  let finish!: () => void;
  const wait = new Promise<void>(resolve => {
    finish = resolve;
  });
  service.sessions.create.mockImplementationOnce(async () => {
    await wait;
    return session("optimistic");
  });
  service.sessions.patch.mockResolvedValue(session("optimistic", [], "临时会话"));
  service.runs.start.mockResolvedValue({});
  mount();
  await open("aiChat", { sessionId: "optimistic", isNew: "1" });
  await vi.waitFor(() => expect(activePage().querySelector("textarea")).not.toBeNull());
  type("即时提问");
  const submit = pressable(workspaceT("composer.send"));
  const input = activePage().querySelector("textarea");
  if (!input || !submit) throw new Error("缺少聊天输入区");
  act(() => submit.click());
  expect(input.value).toBe("");
  expect(text()).toContain("即时提问");
  expect(service.runs.start).not.toHaveBeenCalled();
  type("下一条草稿");
  await act(async () => finish());
  await vi.waitFor(() => expect(service.runs.start).toHaveBeenCalledOnce());
  const { runId, message } = service.runs.start.mock.calls[0][0];
  expect(text()).toContain("即时提问");
  emit(runId, {
    type: "snapshot",
    snapshot: {
      status: "running",
      revision: "r2",
      approvals: [],
      questions: [],
      messages: [{ role: Role.User, content: message, clientId: runId }],
    },
  });
  expect(activePage().querySelector("textarea")?.value).toBe("下一条草稿");
  expect(text().match(/即时提问/g)).toHaveLength(1);
});

it("首发失败时原页面已被两层路由盖住，返回后仍能续写原稿", async () => {
  setting = makeSetting(true);
  let rejectCreate!: (error: Error) => void;
  service.sessions.create.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        rejectCreate = reject;
      })
  );
  mount();
  const entry = { sessionId: "hidden-draft", isNew: "1" };
  await open("aiChat", entry);
  await vi.waitFor(() => expect(activePage().querySelector("textarea")).not.toBeNull());
  const page = activePage();
  type("保活期间发送失败的问题");
  await click(pressable(workspaceT("composer.send")));
  await open("aiChatHistory", {});
  await open("aiChat", { sessionId: "another-chat", isNew: "1" });
  await act(async () => rejectCreate(new Error("无法建会话")));
  await act(async () => {
    const returned = new Promise<void>(resolve =>
      window.addEventListener("popstate", () => resolve(), { once: true })
    );
    expect(getNavigator().popTo("aiChat", entry)).toBe(true);
    await returned;
  });
  expect(getNavigator().getActiveScreen()?.params).toMatchObject(entry);
  expect(page.querySelector("textarea")?.value).toBe("保活期间发送失败的问题");
});

it("音视频关联会话按消息跳时，普通回答和代码中的时间保持原样，发送取实时位置与所选笔记", async () => {
  setting = makeSetting(true);
  setActiveDatabase("data.db");
  const media = { kind: "audio", id: 42, createdAt: 12, title: "播客", positionMs: 1500 };
  const detail = {
    entry: { kind: "audio", id: 42, createTime: 12, title: "播客" },
    transcriptSegments: [{ start: 1000, end: 45000, text: "转录原文" }],
    noteItems: [{ id: 4, contentId: 17, title: "提纲" }],
  } as MediaNoteDetailResponse;
  const seek = vi.fn();
  function Panel() {
    const state = useLinkedChatState("audio-42");
    return (
      <MediaChat
        state={state}
        detail={detail}
        note={detail.noteItems[0]}
        includeNote
        onToggleNote={() => undefined}
        currentTime={2}
        getCurrentTime={() => 12.75}
        onSeek={seek}
      />
    );
  }
  const ipc = vi.mocked(tauriCore.invoke).mockImplementation(async (command: string) => {
    if (command === "database_generation") return "generation";
    if (command === "media_note_chats") return [{ id: "podcast", title: "听讲", updateTime: 3 }];
    throw new Error(command);
  });
  service.sessions.get.mockResolvedValue(
    session("podcast", [
      { role: Role.User, content: [{ type: "text", text: "开场", media }] },
      assistantText("参见 [00:23] 与 `[00:29]`"),
      { role: Role.User, content: "普通问题" },
      assistantText("时间 [00:34]"),
    ])
  );
  service.runs.start.mockResolvedValue({});
  try {
    vi.useFakeTimers();
    await act(async () => mount(<Panel />));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(useChatStore.getState().chats.podcast?.revision).toBe("r1");
    await click(pressable("[00:23]"));
    expect(seek).toHaveBeenLastCalledWith(23);
    expect(pressable("[00:29]")).toBeUndefined();
    expect(pressable("[00:34]")).toBeUndefined();
    type("刚才说了什么");
    await click(pressable(workspaceT("composer.send")));
    await vi.waitFor(() => expect(service.runs.start).toHaveBeenCalledOnce());
    expect(service.runs.start.mock.calls[0][0]).toMatchObject({
      session: { sessionId: "podcast" },
      message: [
        {
          text: "刚才说了什么",
          media: { kind: "audio", id: 42, positionMs: 12750 },
          mentions: [{ contentId: 17 }],
        },
      ],
    });
  } finally {
    vi.useRealTimers();
    ipc.mockReset();
  }
});

const bookSessions = [
  { id: "reading-a", title: "原会话", updateTime: 2 },
  { id: "reading-b", title: "另一会话", updateTime: 1 },
];

function ReadingPanel({ page = 1, includeAnnotations = false, showActivity = false } = {}) {
  const state = useLinkedChatState("pdf-7");
  return (
    <>
      <button type="button" onClick={() => state.promote({ text: "所选段落" })}>
        转交选文
      </button>
      <BookChat
        book={{ kind: "pdf", id: 7, title: "随笔", createTime: 1 } as UnifiedBookEntry}
        position={{ page, progress: 5, chapter: "", chapterIndex: 0 }}
        annotations={[
          {
            kind: "pdf",
            pageNum: 0,
            quoteText: "后来打开的标注",
            notes: "[]",
          } as BookAnnotationRecord,
        ]}
        includeAnnotations={includeAnnotations}
        toggleAnnotations={vi.fn()}
        chats={bookSessions}
        failed={false}
        reload={vi.fn()}
        state={state}
      />
      {showActivity && <ChatActivityBar />}
    </>
  );
}

async function openReadingPanel() {
  setting = makeSetting(true);
  service.sessions.get.mockImplementation(async ({ sessionId }) =>
    session(sessionId, [{ role: Role.User, content: "旧问题" }], sessionId)
  );
  service.runs.start.mockResolvedValue({});
  await act(async () => mount(<ReadingPanel />));
  await vi.waitFor(() => expect(useChatStore.getState().chats["reading-a"]?.revision).toBe("r1"));
}

async function selectBookChat(title: string) {
  await click(pressable(workspaceT("chat.history")));
  await vi.waitFor(() => expect(pressable(title, document)).not.toBeUndefined());
  await click(pressable(title, document));
}

it("伴读回答中的引用沿用各轮原书身份，跨端同号冲突时仍定位到正确的页或章节", async () => {
  setting = makeSetting(true);
  setActiveDatabase("data.db");
  const source = (kind: string, bookCreatedAt: number) => ({
    role: Role.User,
    content: [
      {
        type: "text",
        text: "举例",
        reading: { kind, id: 7, bookCreatedAt, label: "原书", context: "" },
      },
    ],
  });
  service.sessions.get.mockResolvedValue(
    session("book-references", [
      source("pdf", 101),
      assistantText(":pdfref[第4页｜引言]{pdfId=7 page=4}"),
      source("ebook", 102),
      assistantText(":ebookref[开篇｜摘录]{bookId=7 chapterIndex=0}"),
    ])
  );
  const ipc = vi.mocked(tauriCore.invoke).mockImplementation(async name => {
    if (name === "database_generation") return "gen";
    if (name === "ebook_list")
      return {
        items: [
          { kind: "pdf", id: 7, createTime: 99 },
          { kind: "pdf", id: 8, createTime: 101 },
          { kind: "ebook", id: 9, createTime: 102 },
        ],
      };
    throw new Error(name);
  });
  const jumps: BookJumpTarget[] = [];
  const unregister = registerActiveBookReader(target => {
    jumps.push(target);
    return true;
  });
  try {
    mount();
    await open("aiChat", { sessionId: "book-references" });
    await vi.waitFor(() =>
      expect(useChatStore.getState().chats["book-references"]?.revision).toBe("r1")
    );
    await click(pressable("第4页｜引言"));
    await click(pressable("开篇｜摘录"));
    await vi.waitFor(() =>
      expect(jumps).toMatchObject([
        { kind: "pdf", id: 8, page: 4 },
        { kind: "ebook", id: 9, chapterIndex: 0 },
      ])
    );
  } finally {
    unregister();
    ipc.mockReset();
  }
});

it("伴读等待生成时转入深聊，只在原会话空闲后接收选文", async () => {
  await openReadingPanel();
  act(() => useChatStore.getState().patch("reading-a", { runId: "busy" }));
  await click(pressable("转交选文"));
  await selectBookChat("另一会话");
  expect(service.runs.start).not.toHaveBeenCalled();
  act(() => useChatStore.getState().patch("reading-a", { runId: null }));
  await selectBookChat("原会话");
  expect(service.runs.start).toHaveBeenCalledOnce();
  expect(service.runs.start.mock.calls[0][0]).toMatchObject({
    session: { sessionId: "reading-a" },
    message: [{ text: "所选段落" }],
  });
});

it.each([false, true])(
  "伴读失败后翻页并打开标注，重试保留原页且不追加标注（有新稿 %s）",
  async newDraft => {
    await openReadingPanel();
    let rejectStart!: (error: Error) => void;
    service.runs.start.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectStart = reject;
        })
    );
    type("关于这一页");
    await click(pressable(workspaceT("composer.send")));
    await vi.waitFor(() => expect(service.runs.start).toHaveBeenCalledOnce());
    if (newDraft) type("下一条");
    await act(async () => rejectStart(new Error("启动失败")));
    await act(async () => mount(<ReadingPanel page={8} includeAnnotations />));
    await click(pressable(workspaceT(newDraft ? "action.retry" : "composer.send")));
    const original = service.runs.start.mock.calls[0][0].message;
    expect(original[0].reading.page).toBe(1);
    expect(original[0].reading.context).not.toContain("后来打开的标注");
    expect(service.runs.start.mock.calls[1][0].message).toEqual(original);
    expect(activePage().querySelector("textarea")?.value).toBe(newDraft ? "下一条" : "");
  }
);

it("主动改写恢复的伴读问题后，按新的阅读位置发送", async () => {
  await openReadingPanel();
  service.runs.start.mockRejectedValueOnce(new Error("启动失败"));
  type("第一次提问");
  await click(pressable(workspaceT("composer.send")));
  expect(activePage().querySelector("textarea")?.value).toBe("第一次提问");
  await act(async () => mount(<ReadingPanel page={8} includeAnnotations />));
  type("改问这一页");
  await click(pressable(workspaceT("composer.send")));
  expect(service.runs.start.mock.calls[1][0].message).toMatchObject([
    {
      text: "改问这一页",
      reading: { page: 8, context: expect.stringContaining("后来打开的标注") },
    },
  ]);
});

it("未发送的伴读新对话在查阅历史后可以继续写", async () => {
  await openReadingPanel();
  await click(pressable(workspaceT("chat.new")));
  type("先写半句");
  await selectBookChat("另一会话");
  expect(activePage().querySelector("textarea")?.value).toBe("");
  await click(pressable(workspaceT("chat.new")));
  expect(activePage().querySelector("textarea")?.value).toBe("先写半句");
  expect(service.sessions.create).not.toHaveBeenCalled();
});

it("正在查看的伴读会话不遮蔽另一条后台会话的返回入口", async () => {
  await openReadingPanel();
  const current = useChatStore.getState().chats["reading-a"];
  act(() =>
    useChatStore.setState({
      chats: {
        "reading-a": { ...current, runId: "a" },
        "reading-b": { ...current, sessionId: "reading-b", title: "后台问题", runId: "b" },
      },
    })
  );
  await act(async () => mount(<ReadingPanel showActivity />));
  const background = pressable(mobileTranslator.t("chatBar.running"), document);
  expect(background?.textContent).toContain("后台问题");
  await click(background);
  expect(getNavigator().getActiveScreen()?.params).toMatchObject({ sessionId: "reading-b" });
});

it("首次建会话暂时失败，原输入仍可直接重发", async () => {
  setting = makeSetting(true);
  service.sessions.create
    .mockRejectedValueOnce(new Error("AI_LIBRARY_BUSY"))
    .mockResolvedValue(session("retry-first"));
  service.sessions.patch.mockResolvedValue(session("retry-first", [], "保留首发"));
  service.runs.start.mockResolvedValue({ runId: "retry" });
  mount();
  await open("aiChat", { sessionId: "retry-first", isNew: "1" });
  await vi.waitFor(() => expect(activePage().querySelector("textarea")).not.toBeNull());
  type("保留首发");
  await click(pressable(workspaceT("composer.send")));
  await vi.waitFor(() => expect(activePage().querySelector('[role="alert"]')).not.toBeNull());
  expect(activePage().querySelector("textarea")?.value).toBe("保留首发");
  await click(pressable(workspaceT("composer.send")));
  await vi.waitFor(() => expect(service.runs.start).toHaveBeenCalledOnce());
  expect(service.runs.start.mock.calls[0][0].message).toEqual([{ type: "text", text: "保留首发" }]);
});

it("新对话：首条消息才建会话，命名标题，流式回答后收尾", async () => {
  setting = makeSetting(true);
  service.sessions.create.mockResolvedValue(session("s1"));
  service.sessions.patch.mockResolvedValue(session("s1", [], "今天该做什么"));
  service.runs.start.mockResolvedValue({ runId: "x" });
  service.sessions.get.mockResolvedValue(session("s1", [], "今天该做什么"));
  mount();
  await open("aiChat", { sessionId: "s1", isNew: "1" });
  await waitFor(() => text().includes("今天想整理点什么"));
  expect(text()).toContain("DeepSeek V4");
  expect(service.sessions.create).not.toHaveBeenCalled();

  type("今天该做什么");
  await click(pressable("发送"));
  await waitFor(() => service.runs.start.mock.calls.length === 1);
  expect(service.sessions.create.mock.calls.at(-1)?.[0]).toEqual(
    expect.objectContaining({ databaseName: "data.db", id: "s1", scope: "main-chat" })
  );
  const [request] = service.runs.start.mock.calls[0];
  expect(request).toMatchObject({
    session: { databaseName: "data.db", sessionId: "s1" },
    model: { providerId: "p", modelId: "m" },
    message: [{ type: "text", text: "今天该做什么" }],
    toolIds: ["host:create_todo"],
    interactionMode: "host",
  });
  // 不支持推理的模型没有思考强度胶囊，也不带档位
  expect(pressable("思考强度")).toBeUndefined();
  expect(request).not.toHaveProperty("thinkingLevel");
  const runId = request.runId as string;
  emit(runId, {
    type: "snapshot",
    snapshot: {
      status: "running",
      revision: "r2",
      approvals: [],
      questions: [],
      messages: [
        { role: Role.User, content: [{ type: "text", text: "今天该做什么" }] },
        assistantText("你今天有 3 个安排"),
      ],
    },
  });
  await waitFor(() => text().includes("你今天有 3 个安排"));
  expect(pressable("停止生成")).toBeTruthy();
  const state = useChatStore.getState().chats.s1;
  const listener = service.listeners.get(runId);
  const createCount = service.sessions.create.mock.calls.length;
  const getCount = service.sessions.get.mock.calls.length;
  for (const locale of ["en-US", "zh-TW"] as const) {
    await act(async () => mobileLocaleSource.setLocale(locale));
    expect(useChatStore.getState().chats.s1).toBe(state);
    expect(service.listeners.get(runId)).toBe(listener);
    expect(service.runs.start).toHaveBeenCalledTimes(1);
    expect(service.runs.abort).not.toHaveBeenCalled();
    expect(service.sessions.create).toHaveBeenCalledTimes(createCount);
    expect(service.sessions.get).toHaveBeenCalledTimes(getCount);
  }
  await act(async () => mobileLocaleSource.setLocale("zh-CN"));
  emit(runId, {
    type: "settled",
    result: { outcome: "completed", committedRevision: "r3", messages: [] },
  });
  await waitFor(() => !pressable("停止生成"));
  expect(text()).toContain("今天该做什么");
});

it("推理模型：下排胶囊选思考强度，记在本机，发送时带上所选档位", async () => {
  setting = makeSetting(true, { reasoning: true });
  localStorage.removeItem("tau-mobile-chat-thinking-level");
  service.sessions.create.mockResolvedValue(session("s1"));
  service.sessions.patch.mockResolvedValue(session("s1", [], "想想"));
  service.runs.start.mockResolvedValue({ runId: "x" });
  mount();
  await open("aiChat", { sessionId: "s1", isNew: "1" });
  await waitFor(() => !!pressable("思考强度"));
  expect(pressable("思考强度")?.textContent).toContain("立答");

  await click(pressable("思考强度"));
  await waitFor(() => !!pressable("细致推演", document));
  expect(pressable("极尽推演", document)).toBeUndefined();
  await click(pressable("细致推演", document));
  await waitFor(() => !!pressable("思考强度")?.textContent?.includes("细致"));
  expect(localStorage.getItem("tau-mobile-chat-thinking-level")).toBe("medium");

  type("想想");
  await click(pressable("发送"));
  await waitFor(() => service.runs.start.mock.calls.length === 1);
  expect(service.runs.start.mock.calls[0][0]).toMatchObject({ thinkingLevel: "medium" });
});

it("从输入框选择手动 Skill，发送携带选择并清空待发送标签", async () => {
  setting = makeSetting(true);
  service.skills.list.mockResolvedValue([
    {
      id: "notes:weekly",
      name: "周报整理",
      description: "整理本周成果",
      disableModelInvocation: true,
    },
    { id: "notes:style", name: "简明风格", description: "精简表达", disableModelInvocation: false },
  ]);
  service.sessions.create.mockResolvedValue(session("skill-chat"));
  service.sessions.patch.mockResolvedValue(session("skill-chat", [], "整理周报"));
  mount();
  await open("aiChat", { sessionId: "skill-chat", isNew: "1" });
  await waitFor(() => !!pressable("添加图片或引用"));
  await click(pressable("添加图片或引用"));
  await click(pressable("选择 Skill", document));
  await waitFor(() => !!pressable("周报整理", document));
  expect(document.body.textContent).toContain("仅手动调用");
  await click(pressable("周报整理", document));
  await click(pressable("简明风格", document));
  const selected = pressable("周报整理", document);
  const skillsRequests = service.skills.list.mock.calls.length;
  for (const locale of ["en-US", "zh-TW"] as const) {
    await act(async () => mobileLocaleSource.setLocale(locale));
    expect(pressable("周报整理", document)).toBe(selected);
    expect(selected?.getAttribute("aria-pressed")).toBe("true");
    expect(service.skills.list).toHaveBeenCalledTimes(skillsRequests);
  }
  await act(async () => mobileLocaleSource.setLocale("zh-CN"));
  await click(pressable("完成", document));
  await click(pressable("移除 Skill：简明风格"));
  type("整理周报");
  await click(pressable("发送"));
  await waitFor(() => service.runs.start.mock.calls.length === 1);
  expect(service.runs.start.mock.calls.at(-1)?.[0]).toEqual(
    expect.objectContaining({
      skillIds: ["notes:weekly"],
      message: [{ type: "text", text: "整理周报", skills: ["notes:weekly"] }],
    })
  );
  expect(pressable("移除 Skill：周报整理")).toBeUndefined();
});

it("两个会话复用同一工具调用编号时，只能批准当前执行", async () => {
  setActiveDatabase("data.db");
  setting = makeSetting(true);
  service.sessions.get.mockResolvedValue(session("s2", [], "建待办"));
  service.sessions.patch.mockResolvedValue(session("s2"));
  service.runs.start.mockResolvedValue({ runId: "x" });
  useChatStore.setState({
    chats: {
      other: {
        sessionId: "other",
        databaseName: "data.db",
        title: "另一个会话",
        revision: "r1",
        messages: [],
        runId: "other-run",
        status: "waiting-approval",
        approvals: [
          {
            requestId: "other-request",
            executionId: "other-execution",
            toolCallId: "call-1",
            toolName: "create_todo",
            input: { title: "其他任务" },
            revision: 1,
          },
        ],
        questions: [],
        error: null,
        model: null,
      },
      s2: {
        sessionId: "s2",
        databaseName: "data.db",
        title: "建待办",
        revision: "r1",
        messages: [{ role: Role.User, content: [{ type: "text", text: "早" }] }],
        runId: null,
        status: "idle",
        approvals: [],
        questions: [],
        error: null,
        model: { providerId: "p", modelId: "m" },
      },
    },
  });
  mount();
  await open("aiChat", { sessionId: "s2" });
  await waitFor(() => text().includes("建待办"));
  type("提醒我明天交周报");
  await click(pressable("发送"));
  await waitFor(() => service.runs.start.mock.calls.length === 1);
  const runId = service.runs.start.mock.calls[0][0].runId as string;
  emit(runId, {
    type: "snapshot",
    snapshot: {
      status: "waiting-approval",
      revision: "r2",
      questions: [],
      approvals: [
        {
          requestId: "q1",
          executionId: "e1",
          toolCallId: "call-1",
          toolName: "create_todo",
          input: { title: "交周报" },
          revision: 3,
        },
      ],
      messages: [
        { role: Role.User, content: [{ type: "text", text: "提醒我明天交周报" }] },
        assistantTool("call-1", "create_todo", { title: "交周报" }),
      ],
    },
  });
  await waitFor(() => text().includes("新建这条待办？"));
  expect(text()).toContain("修改你的数据");
  expect(text()).toContain("交周报");
  expect(text()).not.toContain("其他任务");
  expect(pressable("本次对话不再询问")).toBeTruthy();
  await click(pressable("允许"));
  await waitFor(() => service.interactions.resolveApproval.mock.calls.length === 1);
  expect(service.interactions.resolveApproval).toHaveBeenCalledWith({
    runId,
    requestId: "q1",
    executionId: "e1",
    revision: 3,
    choice: "allow",
  });
});

const doneTool = (toolCallId: string, toolName: string) => ({
  toolCallId,
  toolName,
  status: "success",
  input: "{}",
  timestamp: 0,
});
function answeredChat(): ChatState {
  return {
    sessionId: "s4",
    databaseName: "data.db",
    title: "明天的日程",
    revision: "r1",
    messages: [
      { role: Role.User, piEntryIds: ["u1"], content: [{ type: "text", text: "明天有哪些日程" }] },
      {
        role: Role.Assistant,
        piEntryIds: ["a1", "a2"],
        content: "明天没有安排",
        assistant_blocks: [
          {
            id: "t1",
            turnId: "t",
            type: "tool_call",
            state: "done",
            toolCall: { id: "c1", type: "function", function: { name: "query_calendar_events" } },
            execution: doneTool("c1", "query_calendar_events"),
          },
          {
            id: "t2",
            turnId: "t",
            type: "tool_call",
            state: "done",
            toolCall: { id: "c2", type: "function", function: { name: "query_todos" } },
            execution: doneTool("c2", "query_todos"),
          },
          { id: "t3", turnId: "t", type: "text", state: "done", content: "明天没有安排" },
        ],
      },
    ],
    runId: null,
    status: "idle",
    approvals: [],
    questions: [],
    error: null,
    model: { providerId: "p", modelId: "m" },
  } as unknown as ChatState;
}

it("回答完成：工具逐条一行、点开看详情，最后一条回答常显操作", async () => {
  setting = makeSetting(true);
  service.sessions.get.mockResolvedValue(session("s4", answeredChat().messages, "明天的日程"));
  useChatStore.setState({ chats: { s4: answeredChat() } });
  mount();
  await open("aiChat", { sessionId: "s4" });
  await waitFor(() => text().includes("明天没有安排"));
  // 不合并：两次调用各占一行，不写耗时
  expect(pressable("查询日程")).toBeTruthy();
  expect(pressable("查询待办")).toBeTruthy();
  expect(text()).not.toContain("步");
  expect(pressable("复制")).toBeTruthy();
  expect(pressable("重新生成")).toBeTruthy();
  expect(pressable("存为卡片")).toBeTruthy();
  await click(pressable("查询日程"));
  await waitFor(() => (document.body.textContent ?? "").includes("原始数据"));
});

it("回答操作：文字胶囊「存为卡片 / 复制」，⋯ 打开操作面板；引用胶囊点开预览", async () => {
  setting = makeSetting(true);
  const chat = answeredChat();
  const answer = chat.messages[1] as { assistant_blocks: { content?: string }[] };
  answer.assistant_blocks[2].content = "见 :ref[10 月 29 日]{id=5 type=diary-daily}";
  service.sessions.get.mockResolvedValue(session("s4", chat.messages, "明天的日程"));
  sql.mockResolvedValue({ rows: [{ contentId: 88, title: "2026-10-29" }] });
  useChatStore.setState({ chats: { s4: chat } });
  mount();
  await open("aiChat", { sessionId: "s4" });
  await waitFor(() => text().includes("10 月 29 日"));
  expect(pressable("存为卡片")?.textContent).toBe("存为卡片");
  expect(pressable("复制")?.textContent).toBe("复制");

  const reference = pressable("日记：10 月 29 日");
  const messageState = useChatStore.getState().chats.s4;
  const loadCalls = service.sessions.get.mock.calls.length;
  for (const locale of ["en-US", "zh-TW"] as const) {
    await act(async () => mobileLocaleSource.setLocale(locale));
    expect(
      pressable(
        conversationT("reference.label", {
          kind: conversationT("reference.diary-daily"),
          text: "10 月 29 日",
        })
      )
    ).toBe(reference);
    expect(useChatStore.getState().chats.s4).toBe(messageState);
    expect(service.sessions.get).toHaveBeenCalledTimes(loadCalls);
    expect(sql).not.toHaveBeenCalled();
  }
  await click(reference);
  await waitFor(() => !!document.querySelector('[data-testid="ref-preview"]'));
  expect(sql.mock.calls[0][1].params).toEqual({ id: 5 });
  expect(document.body.textContent).toContain("预览：2026-10-29");

  await click(pressable(conversationT("action.more")));
  await waitFor(() => !!pressable(conversationT("action.select"), document.body));
  expect(pressable(conversationT("action.delete"), document.body)).toBeTruthy();
  const selectAction = pressable(conversationT("action.select"), document.body);
  for (const locale of ["en-US", "zh-TW"] as const) {
    await act(async () => mobileLocaleSource.setLocale(locale));
    expect(pressable(conversationT("action.select"), document.body)).toBe(selectAction);
    expect(service.sessions.editHistory).not.toHaveBeenCalled();
    expect(service.runs.start).not.toHaveBeenCalled();
  }
  await click(selectAction);
  const selectedText = "见 :ref[10 月 29 日]{id=5 type=diary-daily}";
  await vi.waitFor(() =>
    expect(
      [...document.querySelectorAll("p")].some(node => node.textContent === selectedText)
    ).toBe(true)
  );
  const selection = [...document.querySelectorAll("p")].find(
    node => node.textContent === selectedText
  );
  for (const locale of ["en-US", "zh-TW"] as const) {
    await act(async () => mobileLocaleSource.setLocale(locale));
    expect(
      [...document.querySelectorAll("p")].find(node => node.textContent === selectedText)
    ).toBe(selection);
    expect(useChatStore.getState().chats.s4).toBe(messageState);
    expect(service.runs.start).not.toHaveBeenCalled();
  }
});

it("重新生成：会话先回退到最后一个问题之前，再原样发出", async () => {
  setting = makeSetting(true);
  service.sessions.get.mockResolvedValue(session("s4", answeredChat().messages, "明天的日程"));
  service.sessions.editHistory.mockResolvedValue({ ...session("s4"), revision: "r2" });
  service.runs.start.mockResolvedValue({ runId: "x" });
  useChatStore.setState({ chats: { s4: answeredChat() } });
  mount();
  await open("aiChat", { sessionId: "s4" });
  await waitFor(() => text().includes("明天没有安排"));
  await click(pressable("重新生成"));
  await waitFor(() => service.runs.start.mock.calls.length === 1);
  expect(service.sessions.editHistory).toHaveBeenCalledWith(
    { databaseName: "data.db", sessionId: "s4" },
    "r1",
    { kind: "rewind", entryId: "u1" },
    expect.any(Symbol)
  );
  expect(service.runs.start.mock.calls[0][0]).toMatchObject({
    expectedRevision: "r2",
    message: [{ type: "text", text: "明天有哪些日程" }],
  });
});

it("删除消息：一条回答的全部 entry 一起省略", async () => {
  setting = makeSetting(true);
  const { deleteMessage } = await import("../../../services/aiChat/chatController");
  service.sessions.editHistory.mockResolvedValue({
    ...session("s4", answeredChat().messages.slice(0, 1)),
    revision: "r2",
  });
  useChatStore.setState({ chats: { s4: answeredChat() } });
  await expect(deleteMessage("s4", 1)).resolves.toBe(true);
  expect(service.sessions.editHistory).toHaveBeenCalledWith(
    { databaseName: "data.db", sessionId: "s4" },
    "r1",
    { kind: "omit", entryIds: ["a1", "a2"] }
  );
  expect(useChatStore.getState().chats.s4.messages).toHaveLength(1);
});

it("运行失败：401 显示 Key 无效与去检查", async () => {
  setting = makeSetting(true);
  service.sessions.create.mockResolvedValue(session("s3"));
  service.sessions.patch.mockResolvedValue(session("s3"));
  service.runs.start.mockResolvedValue({ runId: "x" });
  service.sessions.get.mockResolvedValue(session("s3"));
  mount();
  await open("aiChat", { sessionId: "s3", isNew: "1" });
  await waitFor(() => text().includes("今天想整理点什么"));
  type("你好");
  await click(pressable("发送"));
  await waitFor(() => service.runs.start.mock.calls.length === 1);
  emit(service.runs.start.mock.calls[0][0].runId, {
    type: "settled",
    result: {
      outcome: "failed",
      committedRevision: "r2",
      messages: [],
      error: { code: "AI_TRANSPORT_FAILED", message: "HTTP 401 Unauthorized" },
    },
  });
  await waitFor(() => text().includes("API Key 无效"));
  expect(pressable("去检查")).toBeTruthy();
});

it("对话记录：按时间分组，点按打开会话", async () => {
  setting = makeSetting(true);
  service.sessions.list.mockResolvedValue({
    items: [
      row("a", "复习计划"),
      { ...row("c", "关于「间隔重复」"), scope: "content-chat", domainRef: "content:12" },
      { ...row("d", "插件里的会话"), scope: "plugin:x" },
      { ...row("b", "旧对话"), updateTime: Date.now() - 30 * 86_400_000 },
    ],
    nextOffset: 4,
    hasMore: false,
  });
  service.sessions.get.mockResolvedValue(session("a", [], "复习计划"));
  mount();
  await open("aiChatHistory", {});
  await waitFor(() => text().includes("复习计划"));
  expect(text()).toContain("今天");
  expect(text()).toContain("更早");
  expect(service.sessions.list).toHaveBeenCalledWith("data.db", { offset: 0, limit: 30 });
  expect(text()).toContain("来自笔记");
  expect(text()).not.toContain("插件里的会话");
});

it("对话记录：长按弹出重命名与删除，重命名记 titleDirty", async () => {
  setting = makeSetting(true);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  service.sessions.list.mockResolvedValue({
    items: [row("a", "复习计划")],
    nextOffset: 1,
    hasMore: false,
  });
  service.sessions.get.mockResolvedValue(session("a", [], "复习计划"));
  service.sessions.patch.mockResolvedValue(session("a", [], "间隔复习"));
  try {
    mount();
    await open("aiChatHistory", {});
    await waitFor(() => text().includes("复习计划"));
    const item = pressable("复习计划")!;
    act(() => {
      item.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, clientX: 50, clientY: 50 })
      );
      vi.advanceTimersByTime(500);
    });
    await waitFor(() => !!pressable("重命名", document.body));
    await click(pressable("重命名", document.body));
    await waitFor(() => !!document.querySelector('input[aria-label="对话标题"]'));
    const input = document.querySelector<HTMLInputElement>('input[aria-label="对话标题"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setter.call(input, "间隔复习");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    input.focus();
    input.setSelectionRange(1, 3);
    const listCalls = service.sessions.list.mock.calls.length;
    for (const locale of ["en-US", "zh-TW"] as const) {
      await act(async () => mobileLocaleSource.setLocale(locale));
      expect(
        document.querySelector(`input[aria-label="${workspaceT("history.inputTitle")}"]`)
      ).toBe(input);
      expect(input.value).toBe("间隔复习");
      expect(document.activeElement).toBe(input);
      expect([input.selectionStart, input.selectionEnd]).toEqual([1, 3]);
      expect(service.sessions.list).toHaveBeenCalledTimes(listCalls);
      expect(service.sessions.patch).not.toHaveBeenCalled();
    }
    await click(pressable(workspaceT("history.save"), document.body));
    await waitFor(() => service.sessions.patch.mock.calls.length === 1);
    expect(service.sessions.patch).toHaveBeenCalledWith(
      { databaseName: "data.db", sessionId: "a" },
      "r1",
      { title: "间隔复习", titleDirty: true }
    );
  } finally {
    vi.useRealTimers();
  }
});

it("收到并发分支后可切换回答，草稿和本机模型保持，运行中禁用分支切换", async () => {
  setting = makeSetting(true);
  setActiveDatabase("data.db");
  const branches = [
    { id: "left", title: "当前回答", active: true },
    { id: "right", title: "另一端回答", active: false },
  ];
  service.sessions.get.mockResolvedValue({
    ...session("branches", [assistantText("当前回答")]),
    branches,
  });
  mount();
  await open("aiChat", { sessionId: "branches" });
  await waitFor(() => !!pressable(workspaceT("chat.branches")));
  const model = useChatStore.getState().chats.branches.model;
  type("未发送的输入");
  await click(pressable(workspaceT("chat.branches")));
  service.sessions.get.mockResolvedValue({
    ...session("branches", [assistantText("另一端回答")]),
    revision: "r2",
    branches: branches.map(branch => ({ ...branch, active: branch.id === "right" })),
  });
  await click(pressable("另一端回答", document.body));
  await waitFor(() => useChatStore.getState().chats.branches.revision === "r2");
  expect(text()).toContain("另一端回答");
  expect(activePage().querySelector("textarea")?.value).toBe("未发送的输入");
  expect(useChatStore.getState().chats.branches.model).toBe(model);
  expect(service.runs.start).not.toHaveBeenCalled();
  act(() => useChatStore.getState().patch("branches", { runId: "active-run" }));
  expect((pressable(workspaceT("chat.branches")) as HTMLButtonElement).disabled).toBe(true);
});

it("图片分享未配置模型时保留，首次建会话失败后可原样重试，接纳后才清理", async () => {
  const sessionId = "share-retry";
  const images = ["data:image/jpeg;base64,AAA", "data:image/jpeg;base64,BBB"];
  setPendingAiShareImages(sessionId, images);
  setting = makeSetting(false);
  service.sessions.create
    .mockRejectedValueOnce(new Error("资料库暂不可用"))
    .mockResolvedValue(session(sessionId));
  service.sessions.patch.mockResolvedValue(session(sessionId, [], "整理图片"));
  service.runs.start.mockResolvedValue({ runId: "share-run" });
  service.sessions.get.mockResolvedValue(session(sessionId));
  try {
    mount();
    await open("aiChat", { sessionId, isNew: "1", prompt: "整理图片" });
    await vi.waitFor(() => expect(activePage().textContent).toContain("选择对话模型"));
    expect(getPendingAiShareImages(sessionId)).toEqual(images);
    expect(service.sessions.create).not.toHaveBeenCalled();
    setting = makeSetting(true);
    mount();
    await vi.waitFor(() => expect(activePage().textContent).toContain("资料库暂不可用"));
    expect(getPendingAiShareImages(sessionId)).toEqual(images);
    expect(service.runs.start).not.toHaveBeenCalled();
    await click(pressable(workspaceT("action.retry")));
    await vi.waitFor(() => expect(getPendingAiShareImages(sessionId)).toEqual([]));
    expect(service.runs.start.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({
        message: [
          { type: "image", image: images[0] },
          { type: "image", image: images[1] },
          { type: "text", text: "整理图片" },
        ],
      })
    );
  } finally {
    clearPendingAiShareImages(sessionId);
  }
});
