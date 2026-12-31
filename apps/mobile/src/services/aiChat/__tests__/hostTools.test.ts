import { Role, type ChatSessionMessage } from "@tau/shared/chat-core";
import { createMediaTools } from "../mediaTools";
import { FLASHCARD_TOOLS } from "../flashcardTools";
import { NOTE_TOOLS } from "../noteTools";
import { beforeEach, expect, it, vi } from "vitest";
import { setActiveDatabase } from "../../database-runtime";
import type { AiToolExecutionContext } from "@tau/ai/contracts";
import { AiToolRegistry } from "@tau/ai/tools";
import { AiSkillRegistry } from "@tau/ai/skills";

const reads = vi.hoisted(() => ({
  generation: vi.fn(),
  search: vi.fn(),
  flashcardListDecks: vi.fn(),
  flashcardCreateCards: vi.fn(),
  flashcardGetCard: vi.fn(),
  flashcardUpdateCard: vi.fn(),
  createQuickCard: vi.fn(),
  diaryListEntries: vi.fn(),
  diaryAppendSegment: vi.fn(),
  diaryGetTagSettings: vi.fn(),
  diaryUpsertTagSetting: vi.fn(),
  diaryUpdateTags: vi.fn(),
  parseIncomingMarkdown: vi.fn(async (md: string) => ({
    content: [{ type: "paragraph", children: [{ type: "formatted", text: md }] }],
    contracts: {},
  })),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: reads.generation }));
beforeEach(() => {
  vi.clearAllMocks();
  setActiveDatabase("data.db");
  reads.generation.mockResolvedValue("generation-a");
});
vi.mock("../../tauri", () => ({
  searchAllContent: reads.search,
  flashcardListDecks: reads.flashcardListDecks,
  flashcardCreateCards: reads.flashcardCreateCards,
  flashcardGetCard: reads.flashcardGetCard,
  flashcardUpdateCard: reads.flashcardUpdateCard,
  createQuickCard: reads.createQuickCard,
  diaryListEntries: reads.diaryListEntries,
  diaryAppendSegment: reads.diaryAppendSegment,
  diaryGetTagSettings: reads.diaryGetTagSettings,
  diaryUpsertTagSetting: reads.diaryUpsertTagSetting,
  diaryUpdateTags: reads.diaryUpdateTags,
}));
vi.mock("../../../features/markdownImport/parseIncomingMarkdown", () => ({
  parseIncomingMarkdown: reads.parseIncomingMarkdown,
}));
vi.mock("../../image-generation", () => ({
  generateMobileImageResources: vi.fn(async () => [
    { url: "/resources/result.png", mimeType: "image/png", fileName: "result.png" },
  ]),
}));
vi.mock("../../editorMarkdown", () => ({ mobileMarkdown: {} }));
vi.mock("../../../features/calendar/cache", () => ({ invalidateCalendarQueries: vi.fn() }));

import { HOST_TOOL_GROUPS, toolSourceOf } from "../tool";
import { registerHostCapabilities } from "../hostTools";
import { buildChatSystemPrompt } from "../systemPrompt";
import { internalSkillSource } from "../skills";
import type { MobileAiService } from "../../ai";
import { generateMobileImageResources } from "../../image-generation";
import { searchKnowledgeTool } from "../readTools";

/** 用真实注册表与技能表装配，只替身 MobileAiService 的注册入口 */
function fakeService() {
  const registry = new AiToolRegistry();
  const skills = new AiSkillRegistry();
  const requestQuestion = vi.fn(async () => ({ content: "{}" }));
  const getSnapshot = vi.fn(() => ({
    session: { databaseName: "data.db", sessionId: "s" },
    messages: [{ role: "user", content: [{ type: "image", image: "current-attachment" }] }],
  }));
  const service = {
    runs: { getSnapshot },
    tools: { register: (spec: never, execute: never) => registry.register(spec, execute) },
    skills: { registerSource: (source: never) => skills.registerSource(source) },
    interactions: { requestQuestion },
  } as unknown as MobileAiService;
  return { service, registry, skills, requestQuestion, getSnapshot };
}

const context = (): AiToolExecutionContext => ({
  session: { databaseName: "data.db", sessionId: "s" },
  runId: "r",
  executionId: "e",
  toolCallId: "t",
  signal: new AbortController().signal,
  operationId: "o",
});

it("转录按时间交集和关键词读取，仅允许访问本轮所指的同一音视频", async () => {
  const media = { kind: "video" as const, id: 7, title: "课堂", positionMs: 3900, createdAt: 4 };
  const messages: ChatSessionMessage[] = [
    { role: Role.User, content: [{ type: "text", text: "举例", media }] },
  ];
  const tools = createMediaTools(() => messages);
  const args = { media: "video", noteId: 7 };
  const read = async (name: string, input: Record<string, unknown>) => {
    const tool = tools.find(item => item.name === name);
    if (!tool) throw new Error(name);
    const result = await tool.execute({ ...args, ...input }, context());
    return JSON.parse(result.content);
  };
  let createdAt = 4;
  let timed = true;
  reads.generation.mockImplementation(async command =>
    command === "media_note_get"
      ? {
          entry: { createTime: createdAt },
          speakers: { a: "老师" },
          transcript: "开场之后是问答",
          transcriptSegments: !timed
            ? []
            : [
                { start: 1000, end: 2000, text: "第一节" },
                { start: 2000, end: 4000, text: "WAL 原理", speakerId: "a" },
                { start: 4000, end: 4500, text: "最后一题" },
              ],
        }
      : "generation-a"
  );
  expect(
    await read("read_media_transcript_range", { startTime: 2000, endTime: 4000 })
  ).toMatchObject({
    results: [{ speaker: "老师", text: "WAL 原理", start: 2000 }],
  });
  expect(await read("search_media_transcript", { query: "wal" })).toMatchObject({
    results: [{ start: 2000 }],
  });
  expect(await read("search_media_transcript", { query: "wal", media: "audio" })).toMatchObject({
    success: false,
  });
  timed = false;
  expect(await read("read_media_transcript_range", { offset: 4 })).toMatchObject({
    text: "是问答",
  });
  timed = true;
  createdAt = 9;
  expect(await read("search_media_transcript", { query: "wal" })).toMatchObject({ success: false });
  createdAt = 4;
  messages.push({ role: Role.User, content: "另一条消息" });
  expect(await read("search_media_transcript", { query: "wal" })).toMatchObject({ success: false });
});

it("知识搜索显式限制可消费的结果类型，避免被待办日程挤占", async () => {
  reads.search.mockResolvedValue({
    total: 1,
    items: [{ id: 7, type: "article", title: "笔记", excerpt: "正文", contentId: 9 }],
  });
  const result = JSON.parse(
    (await searchKnowledgeTool.execute({ query: "项目" }, context())).content
  );
  const request = reads.search.mock.calls[0][0];
  expect(request.types.length).toBeGreaterThan(0);
  expect(request.types).not.toContain("todo");
  expect(request.types).not.toContain("calendar-event");
  expect(result.results).toEqual([
    expect.objectContaining({ id: 7, type: "article", contentId: 9 }),
  ]);
});

it("注册与桌面同名的宿主工具，读写风险分级，释放后全部移除", () => {
  const { service, registry } = fakeService();
  const { toolIds, dispose } = registerHostCapabilities(service, "data.db");
  const specs = registry.list();
  expect(specs.map(spec => spec.name)).toEqual(
    expect.arrayContaining([
      "get_current_date",
      "search_knowledge",
      "get_content_markdown",
      "sql_query",
      "query_diary",
      "create_card",
      "delete_card",
      "set_card_pinned",
      "update_card_tags",
      "create_diary_moment",
      "manage_diary_segment",
      "create_article",
      "delete_article",
      "update_article_title",
      "set_article_pinned",
      "update_article_tags",
      "manage_project",
      "create_project_document",
      "update_project_document_title",
      "update_project_document_tags",
      "delete_project_document",
      "link_to_project",
      "move_project_document",
      "add_content_link",
      "remove_content_link",
      "pomodoro_query",
      "pomodoro_control",
      "query_todos",
      "create_todo",
      "delete_calendar_event",
      "flashcard_query",
      "flashcard_prepare_practice",
      "flashcard_manage",
      "get_current_context",
      "open_app_target",
      "get_app_info",
      "ask-question",
      "generate_image",
      "edit_image",
    ])
  );
  expect(toolIds).toHaveLength(specs.length);
  // 除 ask-question 外，每个已注册宿主工具都必须归属到一个显式功能组
  const groupedIds = new Set(HOST_TOOL_GROUPS.map(g => g.id));
  for (const spec of specs) {
    if (spec.name === "ask-question") continue;
    expect(groupedIds.has(toolSourceOf(spec) as (typeof HOST_TOOL_GROUPS)[number]["id"])).toBe(
      true
    );
  }
  const risk = Object.fromEntries(specs.map(spec => [spec.name, spec.risk]));
  expect(risk).toMatchObject({
    search_knowledge: "read",
    sql_query: "read",
    query_diary: "read",
    pomodoro_query: "read",
    get_current_context: "read",
    open_app_target: "read",
    get_app_info: "read",
    create_card: "write",
    delete_card: "write",
    set_card_pinned: "write",
    update_card_tags: "write",
    create_diary_moment: "write",
    manage_diary_segment: "write",
    create_article: "write",
    delete_article: "write",
    update_article_title: "write",
    set_article_pinned: "write",
    update_article_tags: "write",
    manage_project: "write",
    create_project_document: "write",
    update_project_document_title: "write",
    update_project_document_tags: "write",
    delete_project_document: "write",
    link_to_project: "write",
    move_project_document: "write",
    add_content_link: "write",
    remove_content_link: "write",
    pomodoro_control: "write",
    query_todos: "read",
    create_todo: "write",
    update_todo: "write",
    delete_todo: "write",
    create_calendar_event: "write",
    flashcard_query: "read",
    flashcard_prepare_practice: "read",
    flashcard_manage: "write",
  });
  dispose();
  expect(registry.list()).toEqual([]);
});

it("写入工具在 manual 模式下先走审批，拒绝则不执行", async () => {
  const { service, registry } = fakeService();
  const { toolIds } = registerHostCapabilities(service, "data.db");
  const snapshot = registry.capture(toolIds);
  const id = snapshot.specs.find(spec => spec.name === "create_todo")!.id;
  const approve = vi.fn(async () => "deny" as const);
  await expect(
    snapshot.execute(id, { title: "x" }, context(), {
      interactionMode: "host",
      permissionMode: "manual",
      approve,
    })
  ).rejects.toThrow();
  expect(approve).toHaveBeenCalledTimes(1);

  const readId = snapshot.specs.find(spec => spec.name === "get_current_date")!.id;
  await snapshot.execute(readId, {}, context(), {
    interactionMode: "host",
    permissionMode: "manual",
    approve,
  });
  expect(approve).toHaveBeenCalledTimes(1);
});

it("ask-question 交给运行时承载提问", async () => {
  const { service, registry, requestQuestion } = fakeService();
  const { toolIds } = registerHostCapabilities(service, "data.db");
  const snapshot = registry.capture(toolIds);
  const id = snapshot.specs.find(spec => spec.name === "ask-question")!.id;
  await snapshot.execute(id, { questions: [] }, context(), {
    interactionMode: "host",
    permissionMode: "manual",
  });
  expect(requestQuestion).toHaveBeenCalledWith({ questions: [] }, expect.anything());
});

it("图片编辑从注册服务的当前运行快照读取附件，不重读会话文件", async () => {
  const { service, registry, getSnapshot } = fakeService();
  const { toolIds } = registerHostCapabilities(service, "data.db");
  const snapshot = registry.capture(toolIds);
  await snapshot.execute("host:edit_image", { prompt: "换背景" }, context(), {
    interactionMode: "host",
    permissionMode: "manual",
  });
  expect(getSnapshot).toHaveBeenCalledWith("r");
  expect(generateMobileImageResources).toHaveBeenCalledWith(
    expect.objectContaining({ imagePaths: ["current-attachment"], database: "data.db" })
  );
});

it("内置技能可被技能注册表解析，含 database-schema 与 tau-docs 参考文档", async () => {
  const skills = new AiSkillRegistry();
  skills.registerSource(internalSkillSource);
  const list = await skills.list();
  expect(list.map(skill => skill.name)).toContain("主数据库结构与只读 SQL 查询");
  expect(list.map(skill => skill.id)).toContain("internal:tau-docs");
  const mobileDoc = await skills.readResource("internal:tau-docs", "references/mobile.md");
  expect(mobileDoc).toContain("# 手机端");
  expect(mobileDoc).not.toContain("::demo{");
});

it("手机端仅允许当前快照选中的原生语法技能读取自己的节点资料", async () => {
  const skills = new AiSkillRegistry();
  skills.registerSource(internalSkillSource);
  const id = "internal:tau-markdown";
  const path = "references/table.md";
  const ordinary = await skills.capture(["internal:markdown"]);
  await expect(ordinary.readResource(id, path)).rejects.toMatchObject({
    code: "AI_SKILL_UNAVAILABLE",
  });
  const snapshot = await skills.capture([id]);
  const guide = await snapshot.load(id);
  expect(guide.instructions).toContain(path);
  const table = await snapshot.readResource(id, path);
  expect(guide.instructions).not.toContain(table.trim());
  await expect(snapshot.readResource(id, "../markdown/SKILL.md")).rejects.toMatchObject({
    code: "AI_SKILL_RESOURCE_INVALID",
  });
});

it("系统提示带会话日期，并说明写入需确认", () => {
  const prompt = buildChatSystemPrompt(new Date(2026, 9, 30, 9, 5));
  expect(prompt).toContain("今天日期：2026-10-30");
  expect(prompt).toContain("星期五");
  expect(prompt).toContain("请用户确认");
});

it("管理工具拒绝无挖空题干，恢复暂停时携带匹配令牌", async () => {
  const manage = FLASHCARD_TOOLS.find(tool => tool.name === "flashcard_manage");
  if (!manage) throw new Error("manage missing");
  reads.flashcardListDecks.mockResolvedValue([{ id: 1, name: "OS" }]);
  const rejected = await manage.execute(
    { action: "create_cards", deckId: 1, cards: [{ type: "cloze", prompt: "没有挖空" }] },
    context()
  );
  expect(JSON.parse(rejected.content)).toMatchObject({ success: false });
  expect(reads.flashcardCreateCards).not.toHaveBeenCalled();
  const card = {
    id: 9,
    deckId: 1,
    type: "qa",
    prompt: [],
    detail: [],
    tags: [],
    reviewCount: 1,
    memoryStability: 3,
    status: "suspended",
    data: {
      srs: { lapses: 0, learning: null, suspendedStatus: "review", suspensionToken: "pause-1" },
    },
  };
  reads.flashcardGetCard.mockResolvedValue(card);
  reads.flashcardUpdateCard.mockResolvedValue({ ...card, status: "review" });
  const resumed = await manage.execute(
    { action: "set_suspended", cardId: 9, suspended: false },
    context()
  );
  expect(JSON.parse(resumed.content)).toMatchObject({ success: true });
  expect(reads.flashcardUpdateCard).toHaveBeenCalledWith(
    9,
    {
      status: "review",
      suspensionToken: "pause-1",
    },
    expect.objectContaining({ database: "data.db", generation: "generation-a" })
  );
});

it.each(["取消", "切库"])("卡组查询期间%s后不再执行写入", async action => {
  const manage = FLASHCARD_TOOLS.find(tool => tool.name === "flashcard_manage");
  if (!manage) throw new Error("manage missing");
  const controller = new AbortController();
  let release: (decks: unknown[]) => void = () => undefined;
  reads.flashcardListDecks.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        release = resolve;
      })
  );
  const run = manage.execute(
    { action: "create_cards", deckId: 1, cards: [{ type: "qa", prompt: "问题", answer: "答案" }] },
    { ...context(), signal: controller.signal }
  );
  await vi.waitFor(() => expect(reads.flashcardListDecks).toHaveBeenCalledOnce());
  if (action === "取消") controller.abort();
  else setActiveDatabase("other.db");
  release([{ id: 1, name: "原卡组" }]);
  expect(JSON.parse((await run).content)).toMatchObject({ success: false });
  expect(reads.flashcardCreateCards).not.toHaveBeenCalled();
});

it("更新闪卡按题干顺序解析图片和公式，只替换指定的答案字段", async () => {
  const manage = FLASHCARD_TOOLS.find(tool => tool.name === "flashcard_manage");
  if (!manage) throw new Error("manage missing");
  const existing = {
    id: 9,
    deckId: 1,
    type: "qa",
    difficulty: "standard",
    tags: [],
    data: { answer: "旧答案", explanation: "原解析", srs: { lapses: 2 } },
  };
  reads.flashcardGetCard.mockResolvedValue(existing);
  reads.flashcardUpdateCard.mockImplementation(async (id, patch) => ({
    ...existing,
    id,
    ...patch,
  }));
  const url = "https://images.example.org/triangle.png";
  const result = await manage.execute(
    {
      action: "update_card",
      cardId: 9,
      cardPatch: {
        prompt: "已知 $x=3$\n![图](" + url + ")\n求面积",
        detail: "$$x^2=9$$",
        answer: "$\\frac{9}{2}$",
      },
    },
    context()
  );
  expect(JSON.parse(result.content)).toMatchObject({ success: true });
  expect(reads.flashcardUpdateCard.mock.calls.at(-1)?.[1]).toMatchObject({
    prompt: [
      { children: [{ text: "已知 " }, { type: "inline-math", tex: "x=3" }, { text: "" }] },
      { type: "image", url, alt: "图" },
      { children: [{ text: "求面积" }] },
    ],
    detail: [{ type: "block-math", tex: "x^2=9" }],
    data: {
      answerRich: [
        { children: [{ text: "" }, { type: "inline-math", tex: "\\frac{9}{2}" }, { text: "" }] },
      ],
      explanation: "原解析",
      srs: { lapses: 2 },
    },
  });
});

it("助手更新纯文本答案与解析后，显示内容不再沿用旧富文本", async () => {
  const manage = FLASHCARD_TOOLS.find(tool => tool.name === "flashcard_manage");
  if (!manage) throw new Error("manage missing");
  const rich = (text: string) => [{ type: "paragraph", children: [{ type: "formatted", text }] }];
  const existing = {
    id: 9,
    deckId: 1,
    type: "qa",
    prompt: [
      ...rich("问题"),
      {
        type: "image",
        url: "https://images.example.org/triangle.png",
        children: [{ type: "formatted", text: "" }],
      },
    ],
    detail: [],
    difficulty: "standard",
    tags: [],
    data: {
      answer: "旧答案",
      answerRich: rich("旧答案"),
      explanation: "旧解析",
      explanationRich: rich("旧解析"),
    },
  };
  reads.flashcardGetCard.mockResolvedValue(existing);
  reads.flashcardUpdateCard.mockImplementation(async (id, payload) => ({
    ...existing,
    id,
    ...payload,
  }));
  const result = await manage.execute(
    { action: "update_card", cardId: 9, cardPatch: { answer: "新答案", explanation: "新解析" } },
    context()
  );
  const saved = JSON.parse(result.content).card.data;
  const visibleText = (key: "answer" | "explanation") =>
    saved[`${key}Rich`]
      ?.map((node: { children: { text: string }[] }) =>
        node.children.map(child => child.text).join("")
      )
      .join("\n") ?? saved[key];
  expect(visibleText("answer")).toBe("新答案");
  expect(visibleText("explanation")).toBe("新解析");
  // 仅修改答案时不要用旧的题面快照覆盖另一个端刚换过的图片。
  expect(reads.flashcardUpdateCard.mock.calls.at(-1)?.[1]).not.toHaveProperty("prompt");
});

it("create_card 与 create_diary_moment 校验入参、解析 Markdown 并补齐缺失的日记标签配置", async () => {
  const createCard = NOTE_TOOLS.find(tool => tool.name === "create_card");
  const createDiary = NOTE_TOOLS.find(tool => tool.name === "create_diary_moment");
  const queryDiary = NOTE_TOOLS.find(tool => tool.name === "query_diary");
  if (!createCard || !createDiary || !queryDiary) throw new Error("笔记工具未注册");

  // 空正文返回结构化错误，不触发写入
  const badCard = JSON.parse((await createCard.execute({ markdown: "   " }, context())).content);
  expect(badCard).toMatchObject({ success: false, errorCode: "INVALID_PARAMS" });
  expect(reads.createQuickCard).not.toHaveBeenCalled();

  // 正常创建卡片：去除 # 前缀并去重
  reads.createQuickCard.mockResolvedValue({
    id: 12,
    contentId: 120,
    tags: ["工作/架构", "同步"],
    content: [{ type: "paragraph", children: [{ type: "formatted", text: "正文" }] }],
    count: 2,
  });
  const createdCard = JSON.parse(
    (
      await createCard.execute(
        { markdown: "### 标题\n\n正文内容", tags: ["#工作/架构", "同步", "同步"] },
        context()
      )
    ).content
  );
  expect(reads.createQuickCard).toHaveBeenCalledWith(
    expect.objectContaining({ tags: ["工作/架构", "同步"] }),
    expect.objectContaining({ database: "data.db", generation: "generation-a" })
  );
  expect(createdCard).toMatchObject({
    success: true,
    cardId: 12,
    contentId: 120,
    card: expect.objectContaining({ cardId: 12, title: "标题" }),
  });

  // 非法日期（2 月 30 日）被拦截
  const badDiary = JSON.parse(
    (await createDiary.execute({ markdown: "记一笔", date: "2026-02-30" }, context())).content
  );
  expect(badDiary).toMatchObject({ success: false, errorCode: "INVALID_PARAMS" });
  expect(reads.diaryAppendSegment).not.toHaveBeenCalled();

  // 返回顺序不能代替本次创建身份：旧片段可能因设备时钟漂移排在末尾。
  reads.diaryAppendSegment.mockResolvedValue({
    segmentId: 81,
    contentId: 810,
    entry: {
      id: 8,
      type: "daily",
      date: "2026-12-11",
      segments: [
        {
          id: 81,
          contentId: 810,
          tags: ["已有", "新标签"],
          content: [{ type: "paragraph", children: [{ text: "今天完成搜索优化" }] }],
          wordCount: 8,
        },
        {
          id: 82,
          contentId: 820,
          tags: ["旧标签"],
          content: [{ type: "paragraph", children: [{ text: "不应修改旧片段" }] }],
        },
      ],
    },
  });

  const createdDiary = JSON.parse(
    (
      await createDiary.execute(
        { markdown: "今天完成搜索优化", date: "2026-12-11", tags: ["已有", "新标签"] },
        context()
      )
    ).content
  );
  expect(createdDiary).toMatchObject({
    success: true,
    segmentId: 81,
    diaryId: 8,
    contentId: 810,
    date: "2026-12-11",
    tags: ["已有", "新标签"],
  });

  // query_diary 按关键字与标签筛选
  reads.diaryListEntries.mockResolvedValue([
    {
      id: 8,
      type: "daily",
      date: "2026-12-11",
      segments: [
        {
          id: 81,
          contentId: 810,
          tags: ["新标签"],
          content: [
            { type: "paragraph", children: [{ type: "formatted", text: "今天完成搜索优化" }] },
          ],
          wordCount: 8,
          createTime: 20,
          updateTime: 20,
        },
        {
          id: 82,
          contentId: 820,
          tags: ["其他"],
          content: [{ type: "paragraph", children: [{ type: "formatted", text: "无关片段" }] }],
          wordCount: 4,
          createTime: 15,
          updateTime: 15,
        },
      ],
    },
  ]);
  const queried = JSON.parse(
    (await queryDiary.execute({ tag: "新标签", keyword: "搜索" }, context())).content
  );
  expect(queried).toMatchObject({
    success: true,
    total: 1,
    moments: [expect.objectContaining({ segmentId: 81, date: "2026-12-11" })],
  });
});

it("日记查询跨过无命中的首页后仍能找到旧日期的片段", async () => {
  const queryDiary = NOTE_TOOLS.find(tool => tool.name === "query_diary");
  if (!queryDiary) throw new Error("日记工具未注册");
  reads.diaryListEntries
    .mockResolvedValueOnce(
      Array.from({ length: 100 }, (_, id) => ({
        id,
        type: "daily",
        date: "2026-12-11",
        segments: [],
      }))
    )
    .mockResolvedValueOnce([
      {
        id: 101,
        type: "daily",
        date: "2010-01-01",
        segments: [
          {
            id: 801,
            contentId: 8001,
            tags: ["旧记录"],
            content: [{ type: "paragraph", children: [{ text: "早年的旅行" }] }],
            createTime: 1,
          },
        ],
      },
    ]);
  const result = JSON.parse(
    (
      await queryDiary.execute(
        { startDate: "2010-01-01", endDate: "2010-01-01", keyword: "旅行", includeTags: false },
        context()
      )
    ).content
  );
  expect(result).toMatchObject({
    total: 1,
    moments: [{ segmentId: 801, date: "2010-01-01", text: "早年的旅行" }],
  });
  expect(reads.diaryListEntries.mock.calls.map(([page]) => page.offset)).toEqual([0, 100]);
});
