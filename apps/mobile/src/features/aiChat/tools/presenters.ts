import type { ToolDisplayContext, ToolMessageKey } from "../tools.messages";
// 每个工具在对话里怎么说：类别图标、「动作 + 对象」标题、右侧结果数、确认与结果卡的动词。
// 宿主工具按名字查表，插件与 MCP 工具回落为插头图标 + 可读的工具名。

import {
  ArrowRightLeft,
  BookOpen,
  Calendar,
  CalendarCheck,
  CalendarDays,
  CalendarPlus,
  CalendarX,
  CircleCheck,
  Compass,
  Database,
  ExternalLink,
  FileDiff,
  FilePlus2,
  FileSearch,
  FileText,
  FolderGit2,
  FolderPlus,
  Globe,
  History,
  Image,
  Info,
  Layers,
  Link2,
  ListTodo,
  MessageCircleQuestion,
  NotebookPen,
  Pin,
  Plug,
  Repeat,
  RotateCcw,
  ScanEye,
  Search,
  Sparkles,
  SquarePen,
  StickyNote,
  Tag,
  Timer,
  Trash2,
  Unlink2,
  type LucideIcon,
} from "lucide-react";
import type { ToolCallExecutionState } from "@tau/shared/chat-renderers";
import {
  formatCount,
  dayLabel,
  formatDayRange,
  humanizeToolName,
  list,
  num,
  parseLocalText,
  parseObject,
  str,
} from "./format";
import { formatTimestampSec } from "../../../services/mediaTime";
import { referenceKindOf } from "../referenceKinds";

type Data = Record<string, unknown>;

interface ToolSpec {
  icon: LucideIcon;
  /** 动作，如「搜索笔记」；有对象时显示为「搜索笔记「同步」」 */
  labelKey: ToolMessageKey;
  /** 有对象时换用的短动作，如「读取「同步冲突策略」」 */
  subjectLabelKey?: ToolMessageKey;
  subject?(input: Data, output: Data | null, context: ToolDisplayContext): string | undefined;
  /** 成功后右侧的结果，如「5 篇」 */
  meta?(output: Data, input: Data, context: ToolDisplayContext): string | undefined;
  /** 写入类：确认卡标题与结果卡动词 */
  write?: {
    confirm(input: Data, context: ToolDisplayContext): string;
    doneKey: ToolMessageKey;
    danger?: boolean | ((input: Data) => boolean);
  };
}

const countOr = (
  value: unknown,
  unit: ToolMessageKey,
  empty: ToolMessageKey,
  context: ToolDisplayContext
) => {
  const count = num(value);
  return count === undefined
    ? undefined
    : count > 0
      ? context.t(unit, { count, number: formatCount(count, context.locale) })
      : context.t(empty);
};
const imageCount = (output: Data, context: ToolDisplayContext) => {
  const count = list(output.images).length;
  return count
    ? context.t("count.images", { count, number: formatCount(count, context.locale) })
    : undefined;
};
const titleOf = (input: Data) => str(input.title)?.trim() || undefined;
const patchTitle = (input: Data) => str((input.patch as Data | undefined)?.title)?.trim();
const markdownHeading = (input: Data) => {
  const raw = str(input.markdown);
  if (!raw) return undefined;
  const line = raw
    .split(/\r?\n/)
    .map(v =>
      v
        .trim()
        .replace(/^#{1,6}\s+/, "")
        .replace(/^[-*+]\s+/, "")
        .replace(/[`*_~]/g, "")
        .trim()
    )
    .find(Boolean);
  return line ? (line.length > 28 ? `${line.slice(0, 28)}…` : line) : undefined;
};

const SPECS: Record<string, ToolSpec> = {
  get_current_date: {
    icon: Calendar,
    labelKey: "tool.get_current_date",
    meta: (output, _input, context) => {
      const parsed = parseLocalText(output.date);
      return parsed ? dayLabel(parsed.date, { ...context, relative: false }) : undefined;
    },
  },
  search_knowledge: {
    icon: Search,
    labelKey: "tool.search_knowledge",
    subject: input => str(input.query)?.trim(),
    meta: (output, _input, context) =>
      countOr(output.count, "count.notes", "count.noSearch", context),
  },
  search_pdf: {
    icon: Search,
    labelKey: "tool.search_pdf",
    subject: input => str(input.query)?.trim(),
  },
  read_pdf_pages: {
    icon: BookOpen,
    labelKey: "tool.read_pdf_pages",
    subject: input => {
      const start = num(input.startPage);
      const end = num(input.endPage);
      return start == null || end == null
        ? undefined
        : start === end
          ? String(start)
          : start + " – " + end;
    },
  },
  get_pdf_structure: { icon: BookOpen, labelKey: "tool.get_pdf_structure" },
  get_pdf_annotations: { icon: NotebookPen, labelKey: "tool.get_pdf_annotations" },
  search_ebook: {
    icon: Search,
    labelKey: "tool.search_ebook",
    subject: input => str(input.query)?.trim(),
  },
  read_ebook_chapters: {
    icon: BookOpen,
    labelKey: "tool.read_ebook_chapters",
    subject: input => {
      const start = num(input.startChapter);
      const end = num(input.endChapter);
      return start == null || end == null
        ? undefined
        : start === end
          ? String(start + 1)
          : start + 1 + " – " + (end + 1);
    },
  },
  get_ebook_structure: { icon: BookOpen, labelKey: "tool.get_ebook_structure" },
  get_ebook_annotations: { icon: NotebookPen, labelKey: "tool.get_ebook_annotations" },
  search_media_transcript: {
    icon: Search,
    labelKey: "tool.search_media_transcript",
    subject: input => str(input.query)?.trim(),
  },
  read_media_transcript_range: {
    icon: FileText,
    labelKey: "tool.read_media_transcript_range",
    subject: input => {
      const start = num(input.startTime);
      const end = num(input.endTime);
      return start === undefined || end === undefined
        ? undefined
        : formatTimestampSec(start / 1000) + " – " + formatTimestampSec(end / 1000);
    },
  },
  get_content_markdown: {
    icon: FileText,
    labelKey: "tool.get_content_markdown",
    subjectLabelKey: "tool.read",
    subject: (_input, output) => str((output?.entity as Data | undefined)?.title)?.trim(),
    meta: (output, _input, context) => {
      const length = num(output.length);
      return length === undefined
        ? undefined
        : context.t("count.chars", { count: length, number: formatCount(length, context.locale) });
    },
  },
  sql_query: {
    icon: Database,
    labelKey: "tool.sql_query",
    meta: (output, _input, context) =>
      countOr(output.rowCount ?? output.returnedRowCount, "count.rows", "count.noRows", context),
  },
  query_diary: {
    icon: NotebookPen,
    labelKey: "tool.query_diary",
    subject: (input, _output, context) =>
      str(input.tag)?.trim() ||
      str(input.keyword)?.trim() ||
      formatDayRange(input.startDate, input.endDate, context) ||
      undefined,
    meta: (output, _input, context) =>
      countOr(output.total, "count.moments", "count.none", context),
  },
  create_card: {
    icon: StickyNote,
    labelKey: "tool.create_card",
    subject: input => markdownHeading(input),
    write: {
      confirm: (_input, context) => context.t("confirm.createCard"),
      doneKey: "done.createCard",
    },
  },
  create_diary_moment: {
    icon: NotebookPen,
    labelKey: "tool.create_diary_moment",
    subject: (input, _output, context) => {
      const parsed = parseLocalText(input.date);
      return parsed ? dayLabel(parsed.date, context) : markdownHeading(input);
    },
    write: {
      confirm: (_input, context) => context.t("confirm.createDiary"),
      doneKey: "done.createDiary",
    },
  },
  query_todos: {
    icon: ListTodo,
    labelKey: "tool.query_todos",
    subject: (input, _output, context) =>
      str(input.keyword)?.trim() ||
      (input.overdue === true
        ? context.t("query.overdue")
        : input.completed === false
          ? context.t("query.incomplete")
          : input.completed === true
            ? context.t("query.completed")
            : undefined),
    meta: (output, _input, context) => countOr(output.total, "count.items", "count.none", context),
  },
  query_calendar_events: {
    icon: CalendarDays,
    labelKey: "tool.query_calendar_events",
    subject: (input, _output, context) =>
      formatDayRange(input.start, input.end, context) ?? undefined,
    meta: (output, _input, context) => countOr(output.total, "count.events", "count.none", context),
  },
  load_skill: {
    icon: BookOpen,
    labelKey: "tool.load_skill",
    subject: (input, output) => str(output?.name) ?? str(input.id),
  },
  read_skill_resource: {
    icon: BookOpen,
    labelKey: "tool.read_skill_resource",
    subject: input => str(input.path)?.split("/").at(-1),
  },
  generate_image: {
    icon: Image,
    labelKey: "tool.generate_image",
    meta: (output, _input, context) => imageCount(output, context),
  },
  edit_image: {
    icon: Image,
    labelKey: "tool.edit_image",
    meta: (output, _input, context) => imageCount(output, context),
  },
  "ask-question": { icon: MessageCircleQuestion, labelKey: "tool.ask-question" },
  create_todo: {
    icon: ListTodo,
    labelKey: "tool.create_todo",
    subject: titleOf,
    write: {
      confirm: (_input, context) => context.t("confirm.createTodo"),
      doneKey: "done.createTodo",
    },
  },
  update_todo: {
    icon: SquarePen,
    labelKey: "tool.update_todo",
    subject: patchTitle,
    write: {
      confirm: (_input, context) => context.t("confirm.updateTodo"),
      doneKey: "done.updateTodo",
    },
  },
  set_todo_completed: {
    icon: CircleCheck,
    labelKey: "tool.set_todo_completed",
    write: {
      confirm: (input, context) =>
        context.t(input.completed === false ? "confirm.reopenTodo" : "confirm.completeTodo"),
      doneKey: "done.completeTodo",
    },
  },
  delete_todo: {
    icon: Trash2,
    labelKey: "tool.delete_todo",
    write: {
      confirm: (_input, context) => context.t("confirm.deleteTodo"),
      doneKey: "done.deleteTodo",
      danger: true,
    },
  },
  create_calendar_event: {
    icon: CalendarPlus,
    labelKey: "tool.create_calendar_event",
    subject: titleOf,
    write: {
      confirm: (_input, context) => context.t("confirm.createEvent"),
      doneKey: "done.createEvent",
    },
  },
  update_calendar_event: {
    icon: CalendarCheck,
    labelKey: "tool.update_calendar_event",
    subject: patchTitle,
    write: {
      confirm: (_input, context) => context.t("confirm.updateEvent"),
      doneKey: "done.updateEvent",
    },
  },
  delete_calendar_event: {
    icon: CalendarX,
    labelKey: "tool.delete_calendar_event",
    write: {
      confirm: (_input, context) => context.t("confirm.deleteEvent"),
      doneKey: "done.deleteEvent",
      danger: true,
    },
  },
  flashcard_query: {
    icon: Layers,
    labelKey: "tool.flashcard_query",
    subject: (input, _output, context) => {
      const scope = str(input.scope);
      if (scope === "diagnosis") return context.t("flashcard.scopeDiagnosis");
      if (scope === "decks") return context.t("flashcard.scopeDecks");
      return str(input.search)?.trim() || str(input.tag)?.trim() || undefined;
    },
    meta: (output, _input, context) => {
      const diag = output.diagnosis as Data | undefined;
      if (diag && typeof diag === "object") {
        const ret = diag.retention as
          | {
              "30d"?: { total?: { rate?: number | null } };
              all?: { total?: { rate?: number | null } };
            }
          | undefined;
        const rawRate = ret?.["30d"]?.total?.rate ?? ret?.all?.total?.rate;
        const pct = typeof rawRate === "number" ? `${Math.round(rawRate)}%` : "—";
        const leeches = Array.isArray(diag.leeches) ? diag.leeches.length : 0;
        return context.t("flashcard.diagnosisMeta", { retention: pct, leeches });
      }
      if (Array.isArray(output.decks)) {
        return countOr(output.decks.length, "count.decks", "count.none", context);
      }
      if (Array.isArray(output.cards)) {
        return countOr(output.cards.length, "count.cards", "count.none", context);
      }
      return undefined;
    },
  },
  flashcard_prepare_practice: {
    icon: Sparkles,
    labelKey: "tool.flashcard_prepare_practice",
    subject: titleOf,
    meta: (output, _input, context) => countOr(output.count, "count.cards", "count.none", context),
  },
  flashcard_manage: {
    icon: Layers,
    labelKey: "tool.flashcard_manage",
    subject: (input, output) => str(output?.deckName) ?? str(input.name)?.trim() ?? undefined,
    write: {
      confirm: (input, context) => {
        const action = str(input.action);
        if (action === "create_cards") return context.t("confirm.flashcardCreateCards");
        if (action === "update_card") return context.t("confirm.flashcardUpdateCard");
        if (action === "set_suspended")
          return context.t(
            input.suspended === false
              ? "confirm.flashcardResumeCard"
              : "confirm.flashcardSuspendCard"
          );
        if (action === "delete_card") return context.t("confirm.flashcardDeleteCard");
        if (action === "create_deck") return context.t("confirm.flashcardCreateDeck");
        return context.t("confirm.flashcardManage");
      },
      doneKey: "done.flashcardManage",
      danger: input => str(input.action) === "delete_card",
    },
  },
  pomodoro_query: {
    icon: Timer,
    labelKey: "tool.pomodoro_query",
    subject: (input, _output, context) => {
      const scope = str(input.scope);
      if (scope === "status") return context.t("pomodoro.scopeStatus");
      if (scope === "presets") return context.t("pomodoro.scopePresets");
      if (scope === "summary") return context.t("pomodoro.scopeSummary");
      if (scope === "sessions") return context.t("pomodoro.scopeSessions");
      if (scope === "by_todo") return context.t("pomodoro.scopeByTodo");
      return undefined;
    },
    meta: (output, _input, context) => {
      const today = output.today as Data | undefined;
      const focusMs = num(today?.focusMs);
      if (focusMs !== undefined) {
        const mins = Math.round(focusMs / 60000);
        return context.t("count.minutes", {
          count: mins,
          number: formatCount(mins, context.locale),
        });
      }
      if (Array.isArray(output.presets)) {
        return countOr(output.presets.length, "count.presets", "count.none", context);
      }
      if (Array.isArray(output.sessions)) {
        return countOr(output.sessions.length, "count.sessions", "count.none", context);
      }
      const summary = output.summary as Data | undefined;
      const targetFocus = num(summary?.focusMs);
      if (targetFocus !== undefined) {
        const mins = Math.round(targetFocus / 60000);
        return context.t("count.minutes", {
          count: mins,
          number: formatCount(mins, context.locale),
        });
      }
      return undefined;
    },
  },
  pomodoro_control: {
    icon: Timer,
    labelKey: "tool.pomodoro_control",
    subject: (input, output) =>
      str(output?.presetName)?.trim() ||
      str((output?.preset as Data | undefined)?.name)?.trim() ||
      str(input.name)?.trim() ||
      undefined,
    write: {
      confirm: (input, context) => {
        const action = str(input.action);
        if (action === "start") return context.t("confirm.pomodoroStart");
        if (action === "pause") return context.t("confirm.pomodoroPause");
        if (action === "resume") return context.t("confirm.pomodoroResume");
        if (action === "stop") return context.t("confirm.pomodoroStop");
        if (action === "skip_break") return context.t("confirm.pomodoroSkipBreak");
        if (action === "advance") return context.t("confirm.pomodoroAdvance");
        if (action === "bind") return context.t("confirm.pomodoroBind");
        if (action === "create_preset") return context.t("confirm.pomodoroCreatePreset");
        if (action === "update_preset") return context.t("confirm.pomodoroUpdatePreset");
        if (action === "archive_preset")
          return context.t(
            input.archived === false
              ? "confirm.pomodoroRestorePreset"
              : "confirm.pomodoroArchivePreset"
          );
        if (action === "delete_preset") return context.t("confirm.pomodoroDeletePreset");
        return context.t("confirm.pomodoroControl");
      },
      doneKey: "done.pomodoroControl",
      danger: input => str(input.action) === "delete_preset",
    },
  },
  create_article: {
    icon: FilePlus2,
    labelKey: "tool.create_article",
    subject: input => titleOf(input) ?? markdownHeading(input),
    write: {
      confirm: (_input, context) => context.t("confirm.createArticle"),
      doneKey: "done.createArticle",
    },
  },
  delete_article: {
    icon: Trash2,
    labelKey: "tool.delete_article",
    subject: (_input, output) => str(output?.title)?.trim() || undefined,
    write: {
      confirm: (_input, context) => context.t("confirm.deleteArticle"),
      doneKey: "done.deleteArticle",
      danger: true,
    },
  },
  update_article_title: {
    icon: SquarePen,
    labelKey: "tool.update_article_title",
    subject: titleOf,
    write: {
      confirm: (_input, context) => context.t("confirm.updateArticleTitle"),
      doneKey: "done.updateArticleTitle",
    },
  },
  set_article_pinned: {
    icon: Pin,
    labelKey: "tool.set_article_pinned",
    subject: (_input, output) => str((output?.article as Data | undefined)?.title)?.trim(),
    write: {
      confirm: (input, context) =>
        context.t(input.pinned === false ? "confirm.unpinArticle" : "confirm.pinArticle"),
      doneKey: "done.pinArticle",
    },
  },
  update_article_tags: {
    icon: Tag,
    labelKey: "tool.update_article_tags",
    subject: (_input, output) => str((output?.article as Data | undefined)?.title)?.trim(),
    write: {
      confirm: (_input, context) => context.t("confirm.updateArticleTags"),
      doneKey: "done.updateArticleTags",
    },
  },
  delete_card: {
    icon: Trash2,
    labelKey: "tool.delete_card",
    subject: (_input, output) => str(output?.title)?.trim() || undefined,
    write: {
      confirm: (_input, context) => context.t("confirm.deleteCard"),
      doneKey: "done.deleteCard",
      danger: true,
    },
  },
  set_card_pinned: {
    icon: Pin,
    labelKey: "tool.set_card_pinned",
    subject: (_input, output) => str((output?.card as Data | undefined)?.title)?.trim(),
    write: {
      confirm: (input, context) =>
        context.t(input.pinned === false ? "confirm.unpinCard" : "confirm.pinCard"),
      doneKey: "done.pinCard",
    },
  },
  update_card_tags: {
    icon: Tag,
    labelKey: "tool.update_card_tags",
    subject: (_input, output) => str((output?.card as Data | undefined)?.title)?.trim(),
    write: {
      confirm: (_input, context) => context.t("confirm.updateCardTags"),
      doneKey: "done.updateCardTags",
    },
  },
  manage_diary_segment: {
    icon: NotebookPen,
    labelKey: "tool.manage_diary_segment",
    subject: (input, output) =>
      str(input.tagName)?.trim() || str(output?.date)?.trim() || undefined,
    write: {
      confirm: (input, context) => {
        const action = str(input.action);
        if (action === "set_tags") return context.t("confirm.diarySetTags");
        if (action === "delete") return context.t("confirm.diaryDeleteSegment");
        if (action === "delete_tag") return context.t("confirm.diaryDeleteTag");
        return context.t("confirm.diaryManage");
      },
      doneKey: "done.diaryManage",
      danger: input => {
        const action = str(input.action);
        return action === "delete" || action === "delete_tag";
      },
    },
  },
  add_content_link: {
    icon: Link2,
    labelKey: "tool.add_content_link",
    write: {
      confirm: (_input, context) => context.t("confirm.addContentLink"),
      doneKey: "done.addContentLink",
    },
  },
  remove_content_link: {
    icon: Unlink2,
    labelKey: "tool.remove_content_link",
    write: {
      confirm: (_input, context) => context.t("confirm.removeContentLink"),
      doneKey: "done.removeContentLink",
      danger: true,
    },
  },
  manage_project: {
    icon: FolderGit2,
    labelKey: "tool.manage_project",
    subject: (input, output) => str(output?.title)?.trim() || titleOf(input),
    write: {
      confirm: (input, context) => {
        const action = str(input.action);
        if (action === "create") return context.t("confirm.projectCreate");
        if (action === "update") return context.t("confirm.projectUpdate");
        if (action === "set_pinned")
          return context.t(input.pinned === false ? "confirm.projectUnpin" : "confirm.projectPin");
        if (action === "set_archived")
          return context.t(
            input.archived === false ? "confirm.projectUnarchive" : "confirm.projectArchive"
          );
        if (action === "delete") return context.t("confirm.projectDelete");
        return context.t("confirm.projectUpdate");
      },
      doneKey: "done.projectUpdate",
      danger: input => str(input.action) === "delete",
    },
  },
  create_project_document: {
    icon: FilePlus2,
    labelKey: "tool.create_project_document",
    subject: titleOf,
    write: {
      confirm: (_input, context) => context.t("confirm.createProjectDoc"),
      doneKey: "done.createProjectDoc",
    },
  },
  update_project_document_title: {
    icon: SquarePen,
    labelKey: "tool.update_project_document_title",
    subject: titleOf,
    write: {
      confirm: (_input, context) => context.t("confirm.updateProjectDocTitle"),
      doneKey: "done.updateProjectDocTitle",
    },
  },
  update_project_document_tags: {
    icon: Tag,
    labelKey: "tool.update_project_document_tags",
    subject: (_input, output) => str(output?.title)?.trim() || undefined,
    write: {
      confirm: (_input, context) => context.t("confirm.updateProjectDocTags"),
      doneKey: "done.updateProjectDocTags",
    },
  },
  delete_project_document: {
    icon: Trash2,
    labelKey: "tool.delete_project_document",
    subject: (_input, output) => str(output?.title)?.trim() || undefined,
    write: {
      confirm: (_input, context) => context.t("confirm.deleteProjectDoc"),
      doneKey: "done.deleteProjectDoc",
      danger: true,
    },
  },
  link_to_project: {
    icon: FolderPlus,
    labelKey: "tool.link_to_project",
    subject: (_input, output) => str(output?.sourceTitle)?.trim() || undefined,
    write: {
      confirm: (_input, context) => context.t("confirm.linkToProject"),
      doneKey: "done.linkToProject",
    },
  },
  move_project_document: {
    icon: ArrowRightLeft,
    labelKey: "tool.move_project_document",
    subject: input => str(input.documentTitle)?.trim() || undefined,
    write: {
      confirm: (_input, context) => context.t("confirm.moveProjectDoc"),
      doneKey: "done.moveProjectDoc",
    },
  },
  get_current_context: {
    icon: Compass,
    labelKey: "tool.get_current_context",
    meta: output => {
      const content = output.contentChat as Data | undefined;
      const prev = output.previousPage as Data | undefined;
      const page = output.page as Data | undefined;
      return str(content?.title)?.trim() || str(prev?.label) || str(page?.label) || undefined;
    },
  },
  open_app_target: {
    icon: ExternalLink,
    labelKey: "tool.open_app_target",
    subject: (_input, output) => str((output?.target as Data | undefined)?.title)?.trim(),
    meta: (_output, _input, context) => context.t("openTarget.ready"),
  },
  get_app_info: {
    icon: Info,
    labelKey: "tool.get_app_info",
    meta: output => {
      const ver = str(output.appVersion);
      return ver ? `v${ver}` : str(output.platform) || undefined;
    },
  },
  resolve_entity_content_id: {
    icon: FileSearch,
    labelKey: "tool.resolve_entity_content_id",
    subject: (_input, output) => str(output?.title)?.trim() || undefined,
    meta: output => {
      const cid = num(output.contentId);
      return cid !== undefined ? `ID ${cid}` : undefined;
    },
  },
  find_content_ranges: {
    icon: Search,
    labelKey: "tool.find_content_ranges",
    subject: input => str(input.queryText)?.trim()?.slice(0, 24),
    meta: (output, _input, context) =>
      countOr(output.count, "count.matches", "count.none", context),
  },
  apply_content_edit_operations: {
    icon: FileDiff,
    labelKey: "tool.apply_content_edit_operations",
    subject: (_input, output) => str((output?.entity as Data | undefined)?.title)?.trim(),
    meta: (output, _input, context) =>
      countOr(output.hunkCount ?? list(output.hunks).length, "count.hunks", "count.none", context),
    write: {
      confirm: (_input, context) => context.t("confirm.editContent"),
      doneKey: "done.editContent",
    },
  },
  query_task_directories: {
    icon: FolderPlus,
    labelKey: "tool.query_task_directories",
    meta: (output, _input, context) =>
      countOr(output.total, "count.directories", "count.none", context),
  },
  manage_task_directory: {
    icon: FolderPlus,
    labelKey: "tool.manage_task_directory",
    subject: (input, output) =>
      titleOf(input) || str((output?.directory as Data | undefined)?.title)?.trim(),
    write: {
      confirm: (input, context) => {
        const isCal = str(input.kind) === "calendar";
        const action = str(input.action);
        if (action === "create")
          return context.t(isCal ? "confirm.dirCreateCal" : "confirm.dirCreateList");
        if (action === "update")
          return context.t(isCal ? "confirm.dirUpdateCal" : "confirm.dirUpdateList");
        if (action === "archive") {
          const archiving = input.archived !== false;
          if (isCal)
            return context.t(archiving ? "confirm.dirArchiveCal" : "confirm.dirRestoreCal");
          return context.t(archiving ? "confirm.dirArchiveList" : "confirm.dirRestoreList");
        }
        return context.t(isCal ? "confirm.dirDeleteCal" : "confirm.dirDeleteList");
      },
      doneKey: "done.dirUpdateList",
      danger: input => str(input.action) === "delete",
    },
  },
  manage_task_relation: {
    icon: Link2,
    labelKey: "tool.manage_task_relation",
    write: {
      confirm: (input, context) => {
        const action = str(input.action);
        if (action === "attach_note") return context.t("confirm.attachNote");
        if (action === "detach_note") return context.t("confirm.detachNote");
        if (action === "convert_event_to_todo") return context.t("confirm.convertEventToTodo");
        return context.t("confirm.unlinkSchedule");
      },
      doneKey: "done.attachNote",
    },
  },
  get_task_object: {
    icon: ListTodo,
    labelKey: "tool.get_task_object",
    subject: (_input, output) => str((output?.object as Data | undefined)?.title)?.trim(),
  },
  query_todo_occurrence_states: {
    icon: Repeat,
    labelKey: "tool.query_todo_occurrence_states",
    subject: (_input, output) => str(output?.title)?.trim(),
    meta: (output, _input, context) =>
      countOr(output.total, "count.records", "count.none", context),
  },
  set_todo_recurrence: {
    icon: Repeat,
    labelKey: "tool.set_todo_recurrence",
    subject: (_input, output) => str(output?.title)?.trim(),
    write: {
      confirm: (input, context) =>
        context.t(input.rule === null ? "confirm.stopRecurrence" : "confirm.setRecurrence"),
      doneKey: "done.setRecurrence",
    },
  },
  update_todo_occurrence: {
    icon: Repeat,
    labelKey: "tool.update_todo_occurrence",
    subject: (_input, output) => str(output?.title)?.trim(),
    write: {
      confirm: (input, context) => {
        const action = str(input.action);
        if (action === "skip") return context.t("confirm.occurrenceSkip");
        if (action === "restore") return context.t("confirm.occurrenceRestore");
        if (action === "reschedule") return context.t("confirm.occurrenceReschedule");
        return context.t("confirm.occurrencePatch");
      },
      doneKey: "done.occurrenceUpdated",
    },
  },
  query_task_operations: {
    icon: History,
    labelKey: "tool.query_task_operations",
    meta: (output, _input, context) =>
      countOr(output.total, "count.records", "count.none", context),
  },
  undo_task_operation: {
    icon: RotateCcw,
    labelKey: "tool.undo_task_operation",
    subject: (_input, output) => str(output?.title)?.trim(),
    write: {
      confirm: (_input, context) => context.t("confirm.undoTaskOp"),
      doneKey: "done.undoTaskOp",
    },
  },
  http_fetch: {
    icon: Globe,
    labelKey: "tool.http_fetch",
    subject: (input, output) => {
      const method = (str(output?.method) || str(input.method) || "GET").toUpperCase();
      const host = str(output?.host);
      const path = str(output?.path);
      if (host) return `${method} ${host}${path && path !== "/" ? path.slice(0, 22) : ""}`;
      const rawUrl = str(input.url);
      if (!rawUrl) return undefined;
      try {
        const parsed = new URL(rawUrl);
        return `${method} ${parsed.host}${parsed.pathname !== "/" ? parsed.pathname.slice(0, 22) : ""}`;
      } catch {
        return rawUrl.slice(0, 32);
      }
    },
    meta: output => {
      const status = num(output.status);
      if (status === undefined) return undefined;
      const bytes = num(output.byteLength);
      const size =
        bytes === undefined
          ? ""
          : bytes >= 1024
            ? ` · ${(bytes / 1024).toFixed(bytes >= 10 * 1024 ? 0 : 1)} KB`
            : ` · ${bytes} B`;
      return `${status}${size}`;
    },
    write: {
      confirm: (input, context) => {
        const method = (str(input.method) || "GET").toUpperCase();
        return context.t(
          method === "GET" || method === "HEAD" ? "confirm.httpFetchGet" : "confirm.httpFetchWrite"
        );
      },
      doneKey: "tool.http_fetch",
    },
  },
  read_image: {
    icon: ScanEye,
    labelKey: "tool.read_image",
    subject: input => {
      const raw = str(input.path)?.trim();
      if (!raw || raw.startsWith("data:")) return undefined;
      try {
        const parsed = new URL(raw);
        const seg = parsed.pathname.split("/").filter(Boolean).pop();
        return seg ? seg.slice(0, 24) : parsed.host;
      } catch {
        return undefined;
      }
    },
    meta: output => {
      const mime = str(output.mimeType)
        ?.replace(/^image\//, "")
        .toUpperCase();
      const bytes = num(output.byteLength);
      if (!mime && bytes === undefined) return undefined;
      const size =
        bytes === undefined ? "" : bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${bytes} B`;
      return [mime, size].filter(Boolean).join(" · ");
    },
  },
};

export interface ToolPresentation {
  icon: LucideIcon;
  /** 类别图标的标签色（读取笔记按笔记类型着色），缺省淡墨 */
  tone?: string;
  label: string;
  subject?: string;
  /** 成功后右侧的结果 */
  meta?: string;
  write?: { confirm(input: Data): string; done: string; danger?: boolean };
  /** 宿主内置工具（有专门的详情展示） */
  builtin: boolean;
}

export function presentTool(
  execution: ToolCallExecutionState,
  context: ToolDisplayContext
): ToolPresentation {
  const spec = SPECS[execution.toolName];
  const input = parseObject(execution.input) ?? {};
  const output = execution.status === "success" ? parseObject(execution.output) : null;
  if (!spec) return { icon: Plug, label: humanizeToolName(execution.toolName), builtin: false };
  const entityType = str((output?.entity as Data | undefined)?.type);
  const kind = entityType ? referenceKindOf(entityType) : null;
  const subject = spec.subject?.(input, output, context);
  const write = spec.write;
  return {
    icon: kind?.icon ?? spec.icon,
    tone: kind?.text,
    label: context.t((subject && spec.subjectLabelKey) || spec.labelKey),
    subject,
    meta: output && output.success !== false ? spec.meta?.(output, input, context) : undefined,
    write: write
      ? {
          confirm: data => write.confirm(data, context),
          done: context.t(write.doneKey),
          danger: typeof write.danger === "function" ? write.danger(input) : write.danger,
        }
      : undefined,
    builtin: true,
  };
}

/** 写入类工具（成功后出结果卡，等待时出确认卡） */
export const isWriteTool = (toolName: string) => !!SPECS[toolName]?.write;
