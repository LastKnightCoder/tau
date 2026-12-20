import type { AiToolExecutionContext, AiToolResult, AiToolRisk } from "@tau/ai/contracts";
import type { AiToolApprovalPolicy } from "@tau/ai/tools";

/** 宿主工具：工具名与桌面同名，模型看到的就是 name；id 带来源前缀以区分插件工具 */
export interface HostTool {
  name: string;
  risk: AiToolRisk;
  description: string;
  inputSchema: Record<string, unknown>;
  approvalPolicy?: AiToolApprovalPolicy;
  execute(input: Record<string, unknown>, context: AiToolExecutionContext): Promise<AiToolResult>;
}

export const MEDIA_TRANSCRIPT_TOOLS = [
  "search_media_transcript",
  "read_media_transcript_range",
] as const;

export const HOST_TOOL_SOURCE = "host";
export const hostToolId = (name: string) => `${HOST_TOOL_SOURCE}:${name}`;

/** 宿主工具按功能分组，供管理页整组开关；ask-question 属于对话交互，不分组、不可关 */
export const HOST_TOOL_GROUPS = [
  {
    id: "host:knowledge",
    name: "笔记与搜索",
    description:
      "检索和阅读笔记、PDF、电子书及音视频转录，按 Diff 审批改写笔记，按只读 SQL 查询数据库",
    tools: [
      "get_current_date",
      "search_knowledge",
      "get_content_markdown",
      "search_pdf",
      "read_pdf_pages",
      "get_pdf_structure",
      "get_pdf_annotations",
      "search_ebook",
      "read_ebook_chapters",
      "get_ebook_structure",
      "get_ebook_annotations",
      ...MEDIA_TRANSCRIPT_TOOLS,
      "resolve_entity_content_id",
      "find_content_ranges",
      "apply_content_edit_operations",
      "sql_query",
    ],
  },
  {
    id: "host:notes",
    name: "卡片、文章与日记",
    description: "读写卡片、文章与日记碎碎念，管理标题、置顶与标签",
    tools: [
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
    ],
  },
  {
    id: "host:projects",
    name: "项目与双链",
    description: "管理项目与文档目录结构、关联来源笔记、建立或解除内容双向连接",
    tools: [
      "manage_project",
      "create_project_document",
      "update_project_document_title",
      "update_project_document_tags",
      "delete_project_document",
      "link_to_project",
      "move_project_document",
      "add_content_link",
      "remove_content_link",
    ],
  },
  {
    id: "host:pomodoro",
    name: "番茄专注",
    description: "查询专注状态与统计，控制番茄计时器与专注预设",
    tools: ["pomodoro_query", "pomodoro_control"],
  },
  {
    id: "host:tasks",
    name: "待办与日程",
    description: "管理独立待办、周期任务、正文待办、日历清单、笔记关联与操作撤销",
    tools: [
      "query_todos",
      "query_calendar_events",
      "query_task_directories",
      "get_task_object",
      "query_todo_occurrence_states",
      "query_task_operations",
      "create_todo",
      "update_todo",
      "set_todo_completed",
      "delete_todo",
      "create_calendar_event",
      "update_calendar_event",
      "delete_calendar_event",
      "manage_task_directory",
      "manage_task_relation",
      "set_todo_recurrence",
      "update_todo_occurrence",
      "undo_task_operation",
    ],
  },
  {
    id: "host:flashcards",
    name: "闪卡与复习诊断",
    description: "查询卡组与薄弱点诊断、准备专项练习入口，或在确认后管理闪卡",
    tools: ["flashcard_query", "flashcard_prepare_practice", "flashcard_manage"],
  },
  {
    id: "host:context",
    name: "页面与上下文",
    description: "感知当前页面与应用信息，并在对话内生成可点击的页面打开入口",
    tools: ["get_current_context", "open_app_target", "get_app_info"],
  },
  {
    id: "host:network",
    name: "网络与视觉",
    description: "受控发起外部 HTTP(S) 请求，以及让视觉模型读取图片",
    tools: ["http_fetch", "read_image"],
  },
  {
    id: "host:images",
    name: "图片生成",
    description: "用「图片生成」里选用的插件生成或编辑图片",
    tools: ["generate_image", "edit_image"],
  },
] as const;

/** 工具分组身份：宿主工具取所属功能组，其他工具取注册时的 sourceId */
export function toolSourceOf(tool: { name: string; sourceId: string }) {
  if (tool.sourceId !== HOST_TOOL_SOURCE) return tool.sourceId;
  return (
    HOST_TOOL_GROUPS.find(group => (group.tools as readonly string[]).includes(tool.name))?.id ??
    tool.sourceId
  );
}

export const ok = (value: unknown, metadata?: Record<string, unknown>): AiToolResult => ({
  content: JSON.stringify(value),
  ...(metadata ? { metadata } : {}),
});

/** 工具层错误以结构化结果回给模型，便于其修正后重试；不抛出成运行失败 */
export const failure = (code: string, message: string, extra?: Record<string, unknown>) =>
  ok({ success: false, errorCode: code, message, ...extra });

export const objectSchema = (
  properties: Record<string, unknown>,
  required: string[] = []
): Record<string, unknown> => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

export const text = (input: Record<string, unknown>, key: string) =>
  typeof input[key] === "string" ? (input[key] as string) : undefined;

export const integer = (input: Record<string, unknown>, key: string) => {
  const value = input[key];
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
};
