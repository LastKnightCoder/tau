// 移动端 AI 上下文与页面导航工具：与桌面端 context-tools 同名。
// 移动端对话为全屏页面，open_app_target 不直接强行 push 跳走，而是校验目标存在后返回导航载荷，
// 由对话内的可点击卡片让用户自主进入。

import * as tauri from "../tauri";
import { getNavigator } from "../../router";
import { getPageMeta } from "../../router/core/pageMeta";
import { sanitizeParams } from "../../router/core/paramsSchema";
import {
  SETTINGS_MODULE_KEYS,
  type SettingModuleKey,
} from "../../features/settings/components/types";
import { getBaseDateFromDiaryKey } from "../../features/diary/dateKey";
import { clampText, richTextPlainText } from "../../utils/richTextText";
import { useChatStore } from "./chatStore";
import { failure, integer, objectSchema, ok, text, type HostTool } from "./tool";

const positiveId = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;

interface PageMapping {
  routeKey: string;
  title: string;
  subtitle: string;
}

/** 兼容桌面端与移动端 pageKey 命名 */
const PAGE_MAPPINGS: Record<string, PageMapping> = {
  home: { routeKey: "home", title: "首页", subtitle: "应用首页" },
  cards: { routeKey: "cardsLibrary", title: "卡片库", subtitle: "所有卡片" },
  cardsLibrary: { routeKey: "cardsLibrary", title: "卡片库", subtitle: "所有卡片" },
  articles: { routeKey: "articles", title: "文章", subtitle: "长文列表" },
  projects: { routeKey: "projects", title: "项目", subtitle: "项目与目录" },
  diary: { routeKey: "diaryHome", title: "日记", subtitle: "日记碎碎念" },
  diaryHome: { routeKey: "diaryHome", title: "日记", subtitle: "日记碎碎念" },
  todos: { routeKey: "todo", title: "待办", subtitle: "待办清单" },
  todo: { routeKey: "todo", title: "待办", subtitle: "待办清单" },
  schedule: { routeKey: "calendarHome", title: "日历", subtitle: "日程视图" },
  calendarHome: { routeKey: "calendarHome", title: "日历", subtitle: "日程视图" },
  pomodoro: { routeKey: "pomodoro", title: "番茄专注", subtitle: "专注计时与预设" },
  pomodoroFocus: { routeKey: "pomodoroFocus", title: "专注全屏", subtitle: "当前专注计时" },
  pomodoroHistory: { routeKey: "pomodoroHistory", title: "专注历史", subtitle: "历史专注记录" },
  review: { routeKey: "flashcardHome", title: "闪卡复习", subtitle: "卡组与间隔复习" },
  flashcardHome: { routeKey: "flashcardHome", title: "闪卡复习", subtitle: "卡组与间隔复习" },
  search: { routeKey: "search", title: "全局搜索", subtitle: "搜索知识库内容" },
  settings: { routeKey: "settings", title: "设置", subtitle: "应用偏好与同步" },
  plugins: { routeKey: "plugins", title: "插件", subtitle: "已安装插件" },
  collaboration: { routeKey: "collaborationCenter", title: "协作中心", subtitle: "协作空间" },
  collaborationCenter: { routeKey: "collaborationCenter", title: "协作中心", subtitle: "协作空间" },
  chat: { routeKey: "aiChat", title: "AI 对话", subtitle: "智能助手" },
  aiChat: { routeKey: "aiChat", title: "AI 对话", subtitle: "智能助手" },
  skills: { routeKey: "aiSkills", title: "AI 技能", subtitle: "已加载技能" },
  aiSkills: { routeKey: "aiSkills", title: "AI 技能", subtitle: "已加载技能" },
  mcp: { routeKey: "aiMcp", title: "MCP 与工具", subtitle: "内置与远程工具" },
  aiMcp: { routeKey: "aiMcp", title: "MCP 与工具", subtitle: "内置与远程工具" },
};

const SETTINGS_SECTION_TITLES: Record<SettingModuleKey, string> = {
  about: "关于 Tau",
  cache: "缓存",
  database: "数据同步",
  databases: "资料库管理",
  "sync-overwrite": "同步覆写保护",
  collaboration: "协作设置",
  "public-share": "公开分享",
  "sync-status-resource": "同步状态与资源",
  resource: "资源与图床",
  voice: "语音朗读",
  feedback: "反馈与诊断",
  "speech-input": "语音输入",
  "ai-voice": "AI 与语音",
  "appearance-reading": "外观与阅读",
  "ai-models": "AI 模型",
  "image-generation": "图片生成",
  notifications: "提醒与通知",
};

/** 桌面端 settingsSection 别名映射到移动端二级设置模块 */
const SETTINGS_ALIAS_TO_MOBILE: Record<string, SettingModuleKey> = {
  sync: "database",
  imageBed: "resource",
  llm: "ai-models",
  imageGeneration: "image-generation",
  voice: "voice",
  app: "about",
};

const DESKTOP_ONLY_TARGETS = new Set(["whiteboard", "database", "notebook"]);

const DESKTOP_ONLY_PAGES = new Set([
  "whiteboard",
  "databases",
  "vibe-learning",
  "pdfs",
  "walk",
  "public-share",
  "publish",
  "knowledge-map",
]);

function detectPlatform(): "ios" | "android" | "web" {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  if (/iPad|iPhone|iPod/i.test(ua)) return "ios";
  if (/Android/i.test(ua)) return "android";
  return "web";
}

const DETAIL_PAGE_TITLES: Record<string, string> = {
  contentDetail: "笔记详情",
  articleEditor: "文章编辑",
  projectDetail: "项目详情",
  projectDocEditor: "项目文档",
  todoDetail: "待办详情",
  calendarEventDetail: "日程详情",
  calendarEventEdit: "编辑日程",
  calendarManage: "日历管理",
  flashcardDeck: "闪卡组",
  flashcardReview: "闪卡复习",
  flashcardCreate: "新建闪卡",
  flashcardCardEdit: "编辑闪卡",
  flashcardStats: "复习统计",
  aiChatHistory: "对话记录",
  aiContentChat: "就近对话",
  aiMcpDetail: "MCP 详情",
  aiMcpServer: "远程 MCP 配置",
  aiMcpImport: "导入 MCP 配置",
  aiSkillDetail: "技能详情",
  settingsModule: "设置详情",
  pluginDetail: "插件详情",
  pluginPage: "插件页面",
  pluginSettings: "插件设置",
  quickCapture: "快速记录",
  markdownImport: "导入 Markdown",
  pomodoroPresetEdit: "编辑番茄预设",
};

function pageTitleForKey(key: string): string {
  return PAGE_MAPPINGS[key]?.title ?? DETAIL_PAGE_TITLES[key] ?? key;
}

const getCurrentContextTool: HostTool = {
  name: "get_current_context",
  risk: "read",
  description:
    "获取移动端用户当前的上下文：当前路由栈与进入对话前浏览的页面、内容对话绑定的来源笔记（含 contentId 与摘录），以及当前进行中的番茄专注状态。",
  inputSchema: objectSchema({}),
  async execute(_input, context) {
    let page: { key: string; label: string; params: Record<string, unknown> } | null = null;
    let previousPage: { key: string; label: string; params: Record<string, unknown> } | null = null;
    try {
      const nav = getNavigator();
      const stack = nav.getScreenStack().entries;
      const top = stack[stack.length - 1];
      if (top) {
        page = { key: top.key, label: pageTitleForKey(top.key), params: top.params };
      }
      for (let idx = stack.length - 2; idx >= 0; idx -= 1) {
        const entry = stack[idx];
        if (
          entry.key !== "aiChat" &&
          entry.key !== "aiContentChat" &&
          entry.key !== "aiChatHistory"
        ) {
          previousPage = {
            key: entry.key,
            label: pageTitleForKey(entry.key),
            params: entry.params,
          };
          break;
        }
      }
    } catch {
      // 路由未初始化时回落 null
    }

    const chat = useChatStore.getState().chats[context.session.sessionId];
    const contentChat = chat?.content ?? null;
    const activePomodoro = await tauri.pomodoroGetLiveSnapshot().catch(() => null);

    return ok({
      success: true,
      databaseName: context.session.databaseName,
      page,
      previousPage,
      contentChat,
      activePomodoro,
    });
  },
};

const openAppTargetTool: HostTool = {
  name: "open_app_target",
  risk: "read",
  description:
    "为移动端对话生成一个可点击的打开入口卡片，指向指定页面、内容实体（卡片/文章/项目文档/日记片段）、项目或设置分区。" +
    "移动端不直接强制跳转离开对话，校验目标存在后会在对话里呈现入口卡供用户点击打开。PDF 和电子书请在回答中使用原文工具返回的引用。此入口不支持白板、PDF、电子书、数据表、Notebook。",
  inputSchema: objectSchema(
    {
      targetType: {
        type: "string",
        enum: [
          "page",
          "entity",
          "project",
          "settings",
          "whiteboard",
          "pdf",
          "ebook",
          "database",
          "notebook",
        ],
        description: "要打开的目标类型（移动端支持 page / entity / project / settings）。",
      },
      pageKey: {
        type: "string",
        description:
          "targetType=page 时的页面 key（支持 home/cards/articles/projects/diary/todos/schedule/pomodoro/review/search/settings/plugins/collaboration/skills/mcp 等）。",
      },
      pageParams: {
        type: "object",
        additionalProperties: true,
        description:
          "targetType=page 时的可选参数（如 todos 的 todoId/selectedId，schedule 的 eventId，review 的 deckId）。",
      },
      entityKind: {
        type: "string",
        enum: ["card", "article", "project-item", "diary-moment"],
        description: "targetType=entity 时的实体类型。",
      },
      id: {
        type: "integer",
        minimum: 1,
        description:
          "目标实体 ID（cardId / articleId / projectItemId / diarySegmentId / projectId）。",
      },
      itemId: {
        type: "integer",
        minimum: 1,
        description: "targetType=project 时可选，直接打开该项目内的指定项目文档 ID。",
      },
      block: {
        type: "integer",
        minimum: 0,
        description: "targetType=entity 时可选，定位到正文顶层块索引（从 0 开始）。",
      },
      settingsSection: {
        type: "string",
        description: "targetType=settings 时的设置分区 key，省略则打开设置首页。",
      },
    },
    ["targetType"]
  ),
  async execute(input, context) {
    const targetType = text(input, "targetType") ?? "";

    if (targetType === "pdf" || targetType === "ebook") {
      return failure("UNSUPPORTED_ON_MOBILE", "请使用书籍检索或阅读工具返回的原文引用跳转。");
    }
    if (DESKTOP_ONLY_TARGETS.has(targetType)) {
      return failure(
        "UNSUPPORTED_ON_MOBILE",
        `移动端暂不支持打开 ${targetType} 类型目标，请在桌面端查看。`
      );
    }

    const block = integer(input, "block");
    const locationParams =
      block !== undefined && block >= 0 ? { block, locationRequestId: crypto.randomUUID() } : {};

    if (targetType === "settings") {
      const rawSection = text(input, "settingsSection")?.trim();
      if (!rawSection) {
        return ok({
          success: true,
          readyToOpen: true,
          target: {
            targetType: "settings",
            routeKey: "settings",
            routeParams: {},
            title: "设置",
            subtitle: "应用设置",
          },
        });
      }
      const mapped = (SETTINGS_MODULE_KEYS as readonly string[]).includes(rawSection)
        ? (rawSection as SettingModuleKey)
        : SETTINGS_ALIAS_TO_MOBILE[rawSection];
      if (!mapped) {
        return failure("INVALID_PARAMS", `移动端不支持的设置分区：${rawSection}`);
      }
      return ok({
        success: true,
        readyToOpen: true,
        target: {
          targetType: "settings",
          routeKey: "settingsModule",
          routeParams: { module: mapped },
          title: SETTINGS_SECTION_TITLES[mapped],
          subtitle: "设置分区",
          section: mapped,
        },
      });
    }

    if (targetType === "page") {
      const pageKey = text(input, "pageKey")?.trim() ?? "";
      if (!pageKey) return failure("INVALID_PARAMS", "targetType=page 必须提供 pageKey");
      if (DESKTOP_ONLY_PAGES.has(pageKey)) {
        return failure("UNSUPPORTED_ON_MOBILE", `移动端暂无 ${pageKey} 页面。`);
      }
      const mapped = PAGE_MAPPINGS[pageKey];
      if (!mapped) return failure("INVALID_PARAMS", `无效的页面 key：${pageKey}`);

      const params =
        input.pageParams && typeof input.pageParams === "object" && !Array.isArray(input.pageParams)
          ? (input.pageParams as Record<string, unknown>)
          : undefined;

      // 细粒度页面参数自动升级到详情页
      if (mapped.routeKey === "todo") {
        const todoId = positiveId(params?.todoId ?? params?.selectedId ?? params?.id);
        if (todoId) {
          const item = await tauri.todoGetItemById(todoId).catch(() => null);
          if (!item) return failure("NOT_FOUND", `待办 #${todoId} 不存在或已删除`);
          return ok({
            success: true,
            readyToOpen: true,
            target: {
              targetType: "page",
              routeKey: "todoDetail",
              routeParams: { todoId: item.id, groupId: item.groupId },
              title: item.title,
              subtitle: "待办详情",
              entityKind: "todo",
              id: item.id,
            },
          });
        }
      }
      if (mapped.routeKey === "calendarHome") {
        const eventId = positiveId(params?.eventId ?? params?.id);
        if (eventId) {
          const event = await tauri.calendarEventGetById(eventId).catch(() => null);
          if (!event) return failure("NOT_FOUND", `日程 #${eventId} 不存在或已删除`);
          return ok({
            success: true,
            readyToOpen: true,
            target: {
              targetType: "page",
              routeKey: "calendarEventDetail",
              routeParams: { eventId: event.id },
              title: event.title,
              subtitle: "日程详情",
              entityKind: "event",
              id: event.id,
            },
          });
        }
      }
      if (mapped.routeKey === "flashcardHome") {
        const deckId = positiveId(params?.deckId);
        if (deckId) {
          const decks = await tauri.flashcardListDecks().catch(() => []);
          const deck = decks.find(item => item.id === deckId);
          if (!deck) return failure("NOT_FOUND", `闪卡组 #${deckId} 不存在或已删除`);
          return ok({
            success: true,
            readyToOpen: true,
            target: {
              targetType: "page",
              routeKey: "flashcardDeck",
              routeParams: { deckId: deck.id },
              title: deck.name,
              subtitle: "闪卡组",
              entityKind: "flashcard-deck",
              id: deck.id,
            },
          });
        }
      }

      const rawParams =
        mapped.routeKey === "aiChat"
          ? typeof params?.sessionId === "string" && params.sessionId.trim()
            ? params
            : { ...params, sessionId: crypto.randomUUID(), isNew: "1" }
          : {};
      const meta = getPageMeta(mapped.routeKey);
      const routeParams = meta ? sanitizeParams(meta.paramsSchema, rawParams) : null;
      if (!routeParams) return failure("INVALID_PARAMS", "目标页面不可用或参数无效");
      return ok({
        success: true,
        readyToOpen: true,
        target: {
          targetType: "page",
          routeKey: mapped.routeKey,
          routeParams,
          title: mapped.title,
          subtitle: mapped.subtitle,
          pageKey: mapped.routeKey,
        },
      });
    }

    if (targetType === "project") {
      const id = positiveId(input.id);
      if (!id) return failure("INVALID_PARAMS", "targetType=project 必须提供正整数 id");
      const project = await tauri.projectGet(id).catch(() => null);
      if (!project) return failure("NOT_FOUND", `项目 #${id} 不存在或已删除`);
      const itemId = positiveId(input.itemId);
      if (itemId) {
        const items = await tauri.projectItemList().catch(() => []);
        const doc = items.find(item => item.id === itemId && item.projects.includes(id));
        if (!doc) return failure("NOT_FOUND", `项目「${project.title}」中未找到文档 #${itemId}`);
        return ok({
          success: true,
          readyToOpen: true,
          target: {
            targetType: "project",
            routeKey: "projectDocEditor",
            routeParams: { itemId: doc.id, projectTitle: project.title, ...locationParams },
            title: doc.title,
            subtitle: `项目文档 · ${project.title}`,
            entityKind: "project-item",
            id: doc.id,
            projectId: project.id,
          },
        });
      }
      return ok({
        success: true,
        readyToOpen: true,
        target: {
          targetType: "project",
          routeKey: "projectDetail",
          routeParams: { projectId: project.id },
          title: project.title,
          subtitle: `项目 · ${project.itemCount} 项`,
          excerpt: project.descText ? clampText(project.descText, 80) : undefined,
          entityKind: "project",
          id: project.id,
        },
      });
    }

    if (targetType === "entity") {
      const entityKind = text(input, "entityKind") ?? "";
      const id = positiveId(input.id);
      if (!id) return failure("INVALID_PARAMS", "targetType=entity 必须提供正整数 id");

      if (entityKind === "card") {
        const card = await tauri.getCardDetail(id).catch(() => null);
        if (!card) return failure("NOT_FOUND", `卡片 #${id} 不存在或已删除`);
        const plain = richTextPlainText(card.content);
        return ok({
          success: true,
          readyToOpen: true,
          target: {
            targetType: "entity",
            routeKey: "contentDetail",
            routeParams: { cardId: card.id, ...locationParams },
            title: clampText(plain, 36) || `卡片 #${card.id}`,
            subtitle: card.tags.length ? `卡片 · ${card.tags.slice(0, 3).join(" / ")}` : "卡片",
            excerpt: clampText(plain, 90),
            entityKind: "card",
            id: card.id,
          },
        });
      }

      if (entityKind === "article") {
        const article = await tauri.articleGet(id).catch(() => null);
        if (!article) return failure("NOT_FOUND", `文章 #${id} 不存在或已删除`);
        const plain = richTextPlainText(article.content);
        return ok({
          success: true,
          readyToOpen: true,
          target: {
            targetType: "entity",
            routeKey: "articleEditor",
            routeParams: { articleId: article.id, ...locationParams },
            title: article.title,
            subtitle: article.tags.length
              ? `文章 · ${article.tags.slice(0, 3).join(" / ")}`
              : "文章",
            excerpt: clampText(plain, 90),
            entityKind: "article",
            id: article.id,
          },
        });
      }

      if (entityKind === "project-item") {
        const items = await tauri.projectItemList().catch(() => []);
        const doc = items.find(item => item.id === id);
        if (!doc) return failure("NOT_FOUND", `项目文档 #${id} 不存在或已删除`);
        const projectId = doc.projects[0];
        const project = projectId ? await tauri.projectGet(projectId).catch(() => null) : null;
        return ok({
          success: true,
          readyToOpen: true,
          target: {
            targetType: "entity",
            routeKey: "projectDocEditor",
            routeParams: {
              itemId: doc.id,
              projectTitle: project?.title ?? "",
              ...locationParams,
            },
            title: doc.title,
            subtitle: project ? `项目文档 · ${project.title}` : "项目文档",
            entityKind: "project-item",
            id: doc.id,
          },
        });
      }

      if (entityKind === "diary-moment") {
        const { rows } = await tauri
          .aiSqlQuery(context.session.databaseName, {
            sql: "SELECT s.id, s.content_id AS contentId, d.type AS diaryType, d.date FROM diary_segments s JOIN diary_entries d ON d.id = s.diary_id WHERE s.id = :id LIMIT 1",
            params: { id },
          })
          .catch(() => ({ rows: [] }));
        const row = rows[0] as
          | { id?: number; contentId?: number; diaryType?: string; date?: string }
          | undefined;
        if (!row?.contentId || !row.date) {
          return failure("NOT_FOUND", `日记片段 #${id} 不存在或已删除`);
        }
        const diaryType =
          row.diaryType === "weekly" || row.diaryType === "monthly" ? row.diaryType : "daily";
        const baseDate = getBaseDateFromDiaryKey(diaryType, row.date);
        let excerpt = "";
        try {
          const detail = await tauri.getContentDetail(row.contentId);
          excerpt = clampText(richTextPlainText(detail.content), 90);
        } catch {
          // 摘录缺失不阻断导航
        }
        return ok({
          success: true,
          readyToOpen: true,
          target: {
            targetType: "entity",
            routeKey: "contentDetail",
            routeParams: {
              contentId: row.contentId,
              contentTitle: "",
              fromDiary: true,
              diaryDate: { mode: diaryType, baseDate },
              ...locationParams,
            },
            title: excerpt ? clampText(excerpt, 36) : `${row.date} 日记`,
            subtitle: `日记 · ${row.date}`,
            excerpt,
            entityKind: "diary-moment",
            id,
          },
        });
      }

      return failure("INVALID_PARAMS", `不支持的 entityKind：${entityKind}`);
    }

    return failure("INVALID_PARAMS", `不支持的 targetType：${targetType || "未提供"}`);
  },
};

const getAppInfoTool: HostTool = {
  name: "get_app_info",
  risk: "read",
  description: "获取移动端应用的全局信息：应用版本、平台、语言环境与当前资料库名称。",
  inputSchema: objectSchema({}),
  async execute(_input, context) {
    const appVersion = await import("@tauri-apps/api/app")
      .then(mod => mod.getVersion())
      .catch(() => null);
    const platform = detectPlatform();
    const language =
      (typeof document !== "undefined" && document.documentElement.lang) ||
      (typeof navigator !== "undefined" ? navigator.language : "zh-CN");
    const locale = Intl.DateTimeFormat().resolvedOptions().locale ?? language;
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? null;
    return ok({
      success: true,
      appVersion,
      platform,
      client: "mobile",
      language,
      locale,
      timeZone,
      databaseName: context.session.databaseName,
    });
  },
};

export const CONTEXT_TOOLS: readonly HostTool[] = [
  getCurrentContextTool,
  openAppTargetTool,
  getAppInfoTool,
];
