// 对话控制器：页面之外持有运行订阅，离开对话页生成照常进行；页面与对话记录订阅同一份状态。
// 消息以运行快照为准（已投影成 ChatSessionMessage），收尾后重读会话文件校正。

import {
  Role,
  type AskQuestionSubmission,
  type BookChatSource,
  type MediaChatSource,
  type MentionRef,
  type MessageContent,
  type ThinkingLevel,
} from "@tau/shared/chat-core";
import type { AiModelRef } from "@tau/ai/contracts";
import type { AiApproval, AiQuestion, MobileAiService } from "../ai";
import {
  activeDatabase,
  closeBeforeLibraryReplacement,
  libraryRequestsFenced,
} from "../database-runtime";
import { trackAiSubmission } from "../ai/lifecycle";
import { reportAiFailure } from "../ai/diagnostics";
import { useChatStore, type ChatState, type ContentChatTarget } from "./chatStore";
import { getQueryClient } from "../../router/query/PageQueryProvider";
import { toolSourceOf, hostToolId, MEDIA_TRANSCRIPT_TOOLS } from "./tool";
import { INTERNAL_SKILL_SOURCE_ID } from "./skills";
import { isToolEnabled, libraryPreferences } from "./capabilityPreferences";
import { syncCustomMcpServers } from "./customMcp";

export { useChatStore, type ChatState };

export const CHAT_SCOPE = "main-chat";
/** 就近对话：domainRef 为 content:<contentId>，同一篇再次打开续上最近一次 */
export const CONTENT_CHAT_SCOPE = "content-chat";
export const contentDomainRef = (contentId: number) => `content:${contentId}`;

/** 一次发送：正文 + 引用（选中片段 / 整篇 / @ 笔记）+ 图片 data URL */
export interface ChatInput {
  text: string;
  mentions?: MentionRef[];
  images?: string[];
  skillIds?: string[];
  reading?: BookChatSource;
  media?: MediaChatSource;
}

const loadService = () => import("../ai").then(module => module.getMobileAiService());

/** 每个库一份宿主能力注册，切库时由 releaseChatLibrary 释放 */
const capabilities = new Map<
  string,
  Promise<{ service: MobileAiService; toolIds: string[]; dispose(): void }>
>();
/** 用户添加的远程 MCP 只在对话或 MCP 管理页用到时才连接，读 Skill 目录不触发网络 */
const customMcpSync = new Map<string, () => void>();
const historyReads = new WeakMap<object, Map<string, symbol>>();

function capabilitiesFor(databaseName: string, options: { connectCustomMcp?: boolean } = {}) {
  if (libraryRequestsFenced() || (activeDatabase() && activeDatabase() !== databaseName))
    throw new Error("DATABASE_REPLACED: AI 所属资料库已变化");
  let entry = capabilities.get(databaseName);
  if (!entry) {
    entry = Promise.all([loadService(), import("./hostTools")]).then(
      ([service, { registerHostCapabilities }]) => ({
        service,
        ...registerHostCapabilities(service, databaseName),
      })
    );
    const stop = closeBeforeLibraryReplacement(databaseName, async () => {
      const current = await entry?.catch(() => undefined);
      if (!current || capabilities.get(databaseName) !== entry) return;
      // 切库前先确认没有正在运行的对话，再释放同名工具和自定义 MCP 订阅。
      const reconnectCustom = customMcpSync.has(databaseName);
      const unblock = await current.service.lifecycle.prepareMaintenance(databaseName);
      try {
        await releaseChatLibrary(databaseName);
      } finally {
        unblock();
      }
      return () => {
        // 只恢复仍然有效的声明，不重放已结束的对话或工具操作。
        void current.service.lifecycle
          .restoreMcp(databaseName)
          .catch(error => reportChatError(error, "refresh"));
        if (reconnectCustom)
          void capabilitiesFor(databaseName).catch(error => reportChatError(error, "refresh"));
      };
    });
    entry.then(
      current => {
        const dispose = current.dispose;
        current.dispose = () => {
          stop();
          dispose();
        };
      },
      () => {
        stop();
        if (capabilities.get(databaseName) === entry) capabilities.delete(databaseName);
      }
    );
    capabilities.set(databaseName, entry);
  }
  if (options.connectCustomMcp !== false)
    void entry.then(
      ({ service }) => {
        if (capabilities.get(databaseName) === entry && !customMcpSync.has(databaseName))
          customMcpSync.set(databaseName, syncCustomMcpServers(service, databaseName));
      },
      () => undefined
    );
  return entry;
}

export async function releaseChatLibrary(databaseName: string) {
  const entry = capabilities.get(databaseName);
  capabilities.delete(databaseName);
  customMcpSync.get(databaseName)?.();
  customMcpSync.delete(databaseName);
  (await entry?.catch(() => null))?.dispose();
}

/** 「选择 Skill」用：已按本机偏好去掉停用的 Skill */
export async function listChatSkills(databaseName: string, signal?: AbortSignal) {
  const { service } = await capabilitiesFor(databaseName, { connectCustomMcp: false });
  return service.skills.available(databaseName, signal);
}

/** 管理页用：包含停用的 Skill，使用方式由页面按偏好计算 */
export async function listAllSkills(databaseName: string, signal?: AbortSignal) {
  const { service } = await capabilitiesFor(databaseName, { connectCustomMcp: false });
  return service.skills.list(signal);
}

export async function readSkillDocument(databaseName: string, id: string, signal?: AbortSignal) {
  const { service } = await capabilitiesFor(databaseName, { connectCustomMcp: false });
  return service.skills.load(id, { manual: true, signal });
}

/** 管理页用：本库全部已注册工具（宿主工具 + 插件 MCP + 自定义 MCP） */
export async function chatCapabilities(databaseName: string) {
  return (await capabilitiesFor(databaseName)).service;
}

const reportChatError = (error: unknown, stage: "chat" | "refresh" = "chat") => {
  const record = (error ?? {}) as { code?: unknown; message?: unknown };
  const failure = {
    code: typeof record.code === "string" ? record.code : "AI_RUN_FAILED",
    message:
      typeof record.message === "string" && record.message
        ? record.message
        : error instanceof Error
          ? error.message
          : "对话失败",
  };
  reportAiFailure(stage, failure);
  return failure;
};

/** 首条消息截前 24 字作为标题，用户改过（titleDirty）后不再覆盖 */
const titleFrom = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 24) || "新对话";

function setChat(state: ChatState) {
  useChatStore.setState(store => ({ chats: { ...store.chats, [state.sessionId]: state } }));
}

function invalidateChatLists(databaseName: string) {
  return getQueryClient().invalidateQueries({
    predicate: ({ queryKey: key }) =>
      (key[0] === "aiChat" && key[2] === databaseName) ||
      (key[0] === "ebooks" && key[1] === databaseName && key[2] === "related"),
  });
}

async function refreshChatState(service: MobileAiService, before: ChatState, check: () => void) {
  if (before.runId) return;
  const owner = capabilities.get(before.databaseName);
  if (!owner) return;
  check();
  const reads = historyReads.get(owner) ?? new Map<string, symbol>();
  historyReads.set(owner, reads);
  const receipt = Symbol();
  reads.set(before.sessionId, receipt);
  try {
    const snapshot = await service.sessions.get({
      databaseName: before.databaseName,
      sessionId: before.sessionId,
    });
    check();
    const current = useChatStore.getState().chats[before.sessionId];
    if (
      capabilities.get(before.databaseName) !== owner ||
      reads.get(before.sessionId) !== receipt ||
      !current ||
      current.databaseName !== before.databaseName ||
      current.runId ||
      current.revision !== before.revision ||
      current.messages !== before.messages ||
      (current.revision === snapshot.revision && current.title === snapshot.row.title)
    )
      return;
    const clientIds = new Map(
      current.messages
        .filter(message => message.piEntryIds?.[0] && message.clientId)
        .map(message => [`${message.role}:${message.piEntryIds![0]}`, message.clientId])
    );
    useChatStore.getState().patch(before.sessionId, {
      title: snapshot.row.title,
      revision: snapshot.revision,
      branches: snapshot.branches,
      messages: snapshot.messages.map(message => {
        const clientId =
          message.piEntryIds?.[0] && clientIds.get(`${message.role}:${message.piEntryIds[0]}`);
        return clientId ? { ...message, clientId } : message;
      }),
    });
  } finally {
    if (reads.get(before.sessionId) === receipt) reads.delete(before.sessionId);
  }
}

/** 读取已打开会话，不创建宿主能力、运行或新的本机授权。 */
export async function refreshChatLibrary(databaseName: string, check: () => void) {
  check();
  const owner = capabilities.get(databaseName);
  if (!owner) return;
  const { service } = await owner;
  await service.lifecycle.waitForResume();
  check();
  if (capabilities.get(databaseName) !== owner) return;
  await Promise.all(
    Object.values(useChatStore.getState().chats)
      .filter(chat => chat.databaseName === databaseName && !chat.runId)
      .map(chat => refreshChatState(service, chat, check))
  );
}

export async function openChat(
  databaseName: string,
  sessionId: string,
  model: AiModelRef | null,
  content?: ContentChatTarget
) {
  const existing = useChatStore.getState().chats[sessionId];
  if (existing?.databaseName === databaseName && content)
    useChatStore.getState().patch(sessionId, { content });
  if (existing?.databaseName === databaseName && existing.runId)
    return useChatStore.getState().chats[sessionId];
  if (existing?.databaseName !== databaseName)
    setChat({
      sessionId,
      databaseName,
      title: "",
      revision: "",
      messages: [],
      runId: null,
      status: "idle",
      approvals: [],
      questions: [],
      error: null,
      model,
      ...(content ? { content } : {}),
    });
  const { service } = await capabilitiesFor(databaseName);
  const current = useChatStore.getState().chats[sessionId];
  if (current?.databaseName === databaseName)
    await refreshChatState(service, current, () => undefined);
  return useChatStore.getState().chats[sessionId];
}

/** 新对话：先在本机建会话目录行，id 由调用方生成以便立即进入页面 */
export async function createChat(
  databaseName: string,
  sessionId: string,
  model: AiModelRef,
  domain?: ContentChatTarget,
  ticket?: symbol
) {
  const { service } = await capabilitiesFor(databaseName);
  await service.lifecycle.waitForResume(ticket);
  const snapshot = await service.sessions.create(
    {
      databaseName,
      id: sessionId,
      scope: domain ? CONTENT_CHAT_SCOPE : CHAT_SCOPE,
      domainRef: domain ? contentDomainRef(domain.contentId) : null,
      title: domain ? `关于「${domain.title}」` : "新对话",
    },
    ticket
  );
  setChat({
    sessionId,
    databaseName,
    title: snapshot.row.title,
    revision: snapshot.revision,
    messages: snapshot.messages,
    branches: snapshot.branches,
    runId: null,
    status: "idle",
    approvals: [],
    questions: [],
    error: null,
    model,
    ...(domain && { content: domain }),
  });
  void invalidateChatLists(databaseName);
}

export function setChatModel(sessionId: string, model: AiModelRef) {
  useChatStore.getState().patch(sessionId, { model });
}

export async function switchChatBranch(sessionId: string, entryId: string) {
  const state = useChatStore.getState().chats[sessionId];
  if (!state || state.runId) return false;
  const { service } = await capabilitiesFor(state.databaseName);
  if (useChatStore.getState().chats[sessionId] !== state) throw new Error("对话已变化，请重试");
  await service.sessions.editHistory(
    { databaseName: state.databaseName, sessionId },
    state.revision,
    { kind: "switch", entryId }
  );
  await refreshChatState(service, state, () => undefined);
  return true;
}

async function follow(service: MobileAiService, state: ChatState, runId: string) {
  const { patch } = useChatStore.getState();
  let finished = false;
  let unsubscribe: () => void = () => undefined;
  const stop = () => {
    finished = true;
    unsubscribe();
  };
  unsubscribe = service.runs.subscribe(runId, notification => {
    const current = useChatStore.getState().chats[state.sessionId];
    if (current?.databaseName !== state.databaseName || current.runId !== runId) {
      if (notification.event.type !== "snapshot") stop();
      return;
    }
    if (notification.event.type === "snapshot") {
      const snapshot = notification.event.snapshot;
      patch(state.sessionId, {
        messages: snapshot.messages,
        status: snapshot.status,
        approvals: snapshot.approvals,
        questions: snapshot.questions,
        revision: snapshot.revision,
      });
      return;
    }
    const result = notification.event.result;
    stop();
    patch(state.sessionId, {
      runId: null,
      status: "idle",
      approvals: [],
      questions: [],
      messages: result.messages,
      revision: result.committedRevision,
      error:
        result.outcome === "failed" || result.outcome === "interrupted"
          ? reportChatError(result.error)
          : null,
    });
    void invalidateChatLists(state.databaseName);
    const settled = useChatStore.getState().chats[state.sessionId];
    if (settled)
      void refreshChatState(service, settled, () => undefined).catch(error =>
        reportChatError(error, "refresh")
      );
  });
  if (finished) unsubscribe();
}

/** 消息内容：图片在前（与桌面一致），文本带引用；只有引用没写字时补一句缺省问法 */
export function buildMessage(input: ChatInput): MessageContent[] {
  const mentions = input.mentions ?? [];
  // 内置 Skill 沿用桌面的目录名，运行时再补来源限定。
  const prefix = `${INTERNAL_SKILL_SOURCE_ID}:`;
  const skills = [
    ...new Set(
      (input.skillIds ?? []).map(id => (id.startsWith(prefix) ? id.slice(prefix.length) : id))
    ),
  ];
  const text = input.text.trim() || (mentions.length ? "请看看这些内容" : "");
  return [
    ...(input.images ?? []).map(image => ({ type: "image" as const, image })),
    ...(text ||
    mentions.length ||
    skills.length ||
    ((input.reading || input.media) && input.images?.length)
      ? [
          {
            type: "text" as const,
            text,
            ...(mentions.length ? { mentions } : {}),
            ...(input.reading ? { reading: input.reading } : {}),
            ...(input.media ? { media: input.media } : {}),
            ...(skills.length ? { skills } : {}),
          },
        ]
      : []),
  ];
}

export async function sendMessage(
  sessionId: string,
  input: ChatInput | string,
  thinkingLevel?: ThinkingLevel,
  ticket?: symbol,
  clientId?: string
) {
  const value = typeof input === "string" ? { text: input } : input;
  const message = buildMessage(value);
  if (!message.length) return false;
  const text = value.text.trim();
  return runChat(
    sessionId,
    message,
    thinkingLevel,
    async (service, state, ref, permit) => {
      // 就近对话的标题是「关于《篇名》」，不随首句改名
      if (state.messages.length || state.title !== "新对话") return;
      const titled = await service.sessions.patch(
        ref,
        state.revision,
        {
          title: titleFrom(text || value.mentions?.[0]?.title || "图片提问"),
        },
        permit
      );
      useChatStore
        .getState()
        .patch(sessionId, { title: titled.row.title, revision: titled.revision });
      void invalidateChatLists(state.databaseName);
    },
    ticket,
    clientId
  );
}

/** 重新生成最后一个问题的回答：会话回退到这条问题之前再原样发出，旧回答留在会话树上 */
export async function regenerateLast(sessionId: string, thinkingLevel?: ThinkingLevel) {
  const state = useChatStore.getState().chats[sessionId];
  const question = [...(state?.messages ?? [])].reverse().find(item => item.role === Role.User);
  const entryId = question?.piEntryIds?.[0];
  if (!question || !entryId) return;
  const message: MessageContent[] =
    typeof question.content === "string"
      ? [{ type: "text", text: question.content }]
      : structuredClone(question.content);
  await runChat(sessionId, message, thinkingLevel, async (service, current, ref, permit) => {
    const rewound = await service.sessions.editHistory(
      ref,
      current.revision,
      {
        kind: "rewind",
        entryId,
      },
      permit
    );
    useChatStore.getState().patch(sessionId, { revision: rewound.revision });
  });
}

/** 删除一条消息：一条回答由多个 entry 组成，要一起省略；生成中不可删 */
export async function deleteMessage(sessionId: string, index: number) {
  const state = useChatStore.getState().chats[sessionId];
  const entryIds = state?.messages[index]?.piEntryIds ?? [];
  if (!state || state.runId || !entryIds.length) return false;
  const { service } = await capabilitiesFor(state.databaseName);
  const ref = { databaseName: state.databaseName, sessionId };
  const edited = await service.sessions.editHistory(ref, state.revision, {
    kind: "omit",
    entryIds,
  });
  useChatStore
    .getState()
    .patch(sessionId, { messages: edited.messages, revision: edited.revision, error: null });
  void invalidateChatLists(state.databaseName);
  return true;
}

/** 发起一次运行：prepare 在运行前改写会话（命名、回退），失败统一落到 error；未给档位时用模型默认 */
function runChat(
  sessionId: string,
  message: MessageContent[],
  thinkingLevel: ThinkingLevel | undefined,
  prepare: (
    service: MobileAiService,
    state: ChatState,
    ref: { databaseName: string; sessionId: string },
    ticket: symbol
  ) => Promise<void>,
  ticket?: symbol,
  clientId?: string
): Promise<boolean> {
  return ticket ? submit(ticket) : trackAiSubmission(submit);
  async function submit(ticket: symbol) {
    const before = useChatStore.getState().chats[sessionId];
    if (!before || before.runId) return false;
    if (!before.model) {
      useChatStore.getState().patch(sessionId, {
        error: { code: "AI_MODEL_UNAVAILABLE", message: "还没有为对话选择模型" },
      });
      return false;
    }
    let capability: Awaited<ReturnType<typeof capabilitiesFor>>;
    try {
      capability = await capabilitiesFor(before.databaseName);
      await capability.service.lifecycle.waitForResume(ticket);
    } catch (error) {
      const current = useChatStore.getState().chats[sessionId];
      if (current?.databaseName === before.databaseName && !current.runId)
        useChatStore.getState().patch(sessionId, { error: reportChatError(error) });
      return false;
    }
    const { service, toolIds } = capability;
    const state = useChatStore.getState().chats[sessionId];
    if (!state || state.databaseName !== before.databaseName || state.runId || !state.model)
      return false;
    const runId = clientId ?? crypto.randomUUID();
    const ref = { databaseName: state.databaseName, sessionId };
    useChatStore.getState().patch(sessionId, { runId, status: "preparing", error: null });
    let accepted = false;
    try {
      await prepare(service, state, ref, ticket);
      const current = useChatStore.getState().chats[sessionId] ?? state;
      await service.runs.start(
        {
          runId,
          session: ref,
          expectedRevision: current.revision,
          message,
          model: state.model,
          ...(thinkingLevel && { thinkingLevel }),
          toolIds: enabledToolIds(service, state.databaseName, toolIds, message),
          skillIds: [
            ...new Set(
              message
                .flatMap(block => (block.type === "text" ? (block.skills ?? []) : []))
                .map(id => (id.includes(":") ? id : `${INTERNAL_SKILL_SOURCE_ID}:${id}`))
            ),
          ],
          interactionMode: "host",
        },
        ticket
      );
      accepted = true;
      await follow(service, current, runId);
      return true;
    } catch (error) {
      const current = useChatStore.getState().chats[sessionId];
      if (current?.databaseName === state.databaseName && current.runId === runId) {
        useChatStore
          .getState()
          .patch(sessionId, { runId: null, status: "idle", error: reportChatError(error) });
        const failed = useChatStore.getState().chats[sessionId];
        void refreshChatState(service, failed, () => undefined).catch(error =>
          reportChatError(error, "refresh")
        );
      }
      return accepted;
    }
  }
}

function enabledToolIds(
  service: MobileAiService,
  databaseName: string,
  hostToolIds: string[],
  message: MessageContent[]
) {
  const hasTranscript = message.some(
    block =>
      block.type === "text" && (block.media?.transcriptEndMs || block.media?.transcriptLength)
  );
  const preferences = libraryPreferences(databaseName);
  const tools = service.tools.list({ databaseName });
  const byId = new Map(tools.map(tool => [tool.id, tool]));
  return [...new Set([...hostToolIds, ...tools.map(tool => tool.id)])].filter(id => {
    if (!hasTranscript && MEDIA_TRANSCRIPT_TOOLS.some(name => id === hostToolId(name)))
      return false;
    const tool = byId.get(id);
    return !tool || isToolEnabled(preferences, { id, sourceId: toolSourceOf(tool) });
  });
}

export async function stopRun(sessionId: string) {
  const state = useChatStore.getState().chats[sessionId];
  if (!state?.runId) return;
  const { service } = await capabilitiesFor(state.databaseName);
  await service.runs.abort(state.runId);
}

export async function resolveApproval(
  sessionId: string,
  approval: AiApproval,
  choice: "allow" | "allow-session" | "deny"
) {
  const state = useChatStore.getState().chats[sessionId];
  if (!state?.runId) return;
  const { service } = await capabilitiesFor(state.databaseName);
  service.interactions.resolveApproval({
    runId: state.runId,
    requestId: approval.requestId,
    executionId: approval.executionId,
    revision: approval.revision,
    choice,
  });
}

/** 放弃当前待确认草稿并把用户的修改意见作为下一轮指令发给模型重新生成 */
export async function requestApprovalRevision(
  sessionId: string,
  approval: AiApproval,
  feedback: string
) {
  const trimmed = feedback.trim();
  if (!trimmed) return false;
  const state = useChatStore.getState().chats[sessionId];
  if (!state?.runId) return false;
  const runId = state.runId;
  return trackAiSubmission(async ticket => {
    const { service } = await capabilitiesFor(state.databaseName);
    await service.lifecycle.waitForResume(ticket);
    const current = useChatStore.getState().chats[sessionId];
    if (
      current?.runId !== runId ||
      !current.approvals.some(
        item =>
          item.requestId === approval.requestId &&
          item.executionId === approval.executionId &&
          item.revision === approval.revision
      )
    )
      return false;
    await service.runs.abort(runId);
    if (useChatStore.getState().chats[sessionId]?.databaseName !== state.databaseName) return false;
    const DRAFT_LABELS: Record<string, string> = {
      create_card: "卡片草稿",
      create_diary_moment: "日记草稿",
      create_article: "文章草稿",
      create_project_document: "项目文档草稿",
      apply_content_edit_operations: "正文修改方案",
    };
    const targetLabel = DRAFT_LABELS[approval.toolName] ?? "内容草稿";
    const toolHint = DRAFT_LABELS[approval.toolName]
      ? `重新调用 ${approval.toolName} 请我确认`
      : "重新整理后再发起确认";
    return sendMessage(
      sessionId,
      `请先不要写入刚才那版${targetLabel}，按以下修改意见调整后${toolHint}：\n${trimmed}`,
      undefined,
      ticket
    );
  });
}

export async function answerQuestion(
  sessionId: string,
  question: AiQuestion,
  submission: AskQuestionSubmission
) {
  const state = useChatStore.getState().chats[sessionId];
  if (!state?.runId) return;
  const { service } = await capabilitiesFor(state.databaseName);
  service.interactions.answerQuestion({
    runId: state.runId,
    requestId: question.requestId,
    executionId: question.executionId,
    revision: question.revision,
    submission,
  });
}

const CHAT_SCOPES = new Set([CHAT_SCOPE, CONTENT_CHAT_SCOPE]);

/** 对话记录：不分作用域按更新时间取一页，只留主对话与就近对话（其余作用域属于其他功能） */
export async function listChats(databaseName: string, offset = 0) {
  const { service } = await capabilitiesFor(databaseName);
  const page = await service.sessions.list(databaseName, { offset, limit: 30 });
  return { ...page, items: page.items.filter(item => CHAT_SCOPES.has(item.scope)) };
}

export async function listRecentChats(databaseName: string, limit = 3) {
  const items: Awaited<ReturnType<typeof listChats>>["items"] = [];
  let offset = 0;
  while (items.length < limit) {
    const page = await listChats(databaseName, offset);
    items.push(...page.items.slice(0, limit - items.length));
    if (!page.hasMore) break;
    if (page.nextOffset <= offset) throw new Error("对话记录分页未前进");
    offset = page.nextOffset;
  }
  return items;
}

/** 这篇内容最近一次就近对话；没有则返回 null */
export async function findContentChat(databaseName: string, contentId: number) {
  const { service } = await capabilitiesFor(databaseName);
  const page = await service.sessions.list(databaseName, {
    scope: CONTENT_CHAT_SCOPE,
    domainRef: contentDomainRef(contentId),
    limit: 1,
  });
  return page.items[0] ?? null;
}

/** 用户改名：记 titleDirty，之后不再按首句自动命名 */
export async function renameChat(databaseName: string, sessionId: string, title: string) {
  const { service } = await capabilitiesFor(databaseName);
  const ref = { databaseName, sessionId };
  const snapshot = await service.sessions.get(ref);
  const patched = await service.sessions.patch(ref, snapshot.revision, { title, titleDirty: true });
  useChatStore
    .getState()
    .patch(sessionId, { title: patched.row.title, revision: patched.revision });
  await invalidateChatLists(databaseName);
}

export async function removeChat(databaseName: string, sessionId: string) {
  const { service } = await capabilitiesFor(databaseName);
  const ref = { databaseName, sessionId };
  const snapshot = await service.sessions.get(ref);
  await service.sessions.remove(ref, snapshot.revision);
  useChatStore.setState(store => {
    const chats = { ...store.chats };
    delete chats[sessionId];
    return { chats };
  });
  await invalidateChatLists(databaseName);
}
