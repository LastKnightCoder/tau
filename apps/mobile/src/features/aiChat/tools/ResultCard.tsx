import type { ToolDisplayContext } from "../tools.messages";
import { useToolsI18n } from "../tools.i18n";
// 写入结果卡：新建 / 修改 / 完成 / 删除待办与日程成功后，卡片就是那条待办或日程本身。
// 修改只列变了的字段（旧值划掉）；删除整条划掉，没有「查看」。

import { useState, type ReactNode } from "react";
import {
  Bell,
  Calendar,
  CalendarClock,
  ChevronRight,
  CircleCheck,
  Eye,
  FileText,
  FolderGit2,
  Hash,
  Layers,
  NotebookPen,
  Play,
  Repeat,
  Sparkles,
  StickyNote,
  Tag,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import type { ToolCallExecutionState } from "@tau/shared/chat-renderers";
import { MarkdownRenderer } from "@tau/chat-ui/conversation";
import { Input, cn } from "@tau/ui";
import { BottomSheet } from "../../../components/BottomSheet";
import { MobileConfirmDialog } from "../../../components/MobileConfirmDialog";
import { normalizeTagName, tagToneVars } from "../../../components/tagTone";
import { toast } from "../../../components/toast";
import { registerCustomReviewSession } from "../../flashcard/customStudyStore";
import { getNavigator } from "../../../router";
import { taskNoteTarget, taskRecurrence, taskReminder } from "./taskPresentation";
import { useChatToolHost } from "./context";
import { formatDue, formatEventRange, num, parseObject, str } from "./format";
import { Chip, TodoMark } from "./parts";
import { presentTool } from "./presenters";
import { GROUP } from "./results";
import { useNoteWriteState } from "./useNoteWriteState";
import {
  ContentLinkCard,
  EntityMutationCard,
  OpenTargetCard,
  PomodoroResultCard,
} from "./ActionResultCards";
import { Batch2TaskResultCard, ContentEditResultCard } from "./Batch2ResultCards";

type Data = Record<string, unknown>;

/** 改动前后：before 缺失（老会话）或字段没变时只显示新值 */
function Changed(props: { before?: string | null; after: string | null; icon?: ReactNode }) {
  if (!props.after) return null;
  if (props.before === undefined || props.before === props.after)
    return <Chip icon={props.icon}>{props.after}</Chip>;
  return (
    <>
      {props.before && <Chip old>{props.before}</Chip>}
      <Chip icon={props.icon} changed>
        {props.after}
      </Chip>
    </>
  );
}

function Card(props: {
  done: string;
  danger?: boolean;
  onView?: () => void;
  mark: ReactNode;
  title: string;
  gone?: boolean;
  muted?: boolean;
  oldTitle?: string;
  chips: ReactNode;
}) {
  const { t } = useToolsI18n();
  return (
    <div className="bg-surface my-1.5 rounded-[18px] px-3.5 py-3">
      <div className="text-tau-sm text-ink-3 flex items-center gap-1.5">
        {props.danger ? (
          <Trash2 size={15} aria-hidden className="text-danger" />
        ) : (
          <CircleCheck size={15} aria-hidden className="text-ok" />
        )}
        <span className="flex-1">{props.done}</span>
        {props.onView && (
          <button
            type="button"
            onClick={props.onView}
            className="text-accent-text -my-2 -mr-1.5 flex h-9 items-center px-1.5 font-semibold"
          >
            {t("action.view")}
            <ChevronRight size={14} aria-hidden />
          </button>
        )}
      </div>
      <div className="mt-2 flex items-start gap-2.5">
        <span className="mt-[3px] flex">{props.mark}</span>
        <div className="min-w-0 flex-1">
          {props.oldTitle && (
            <div className="text-tau-sm text-ink-3 truncate line-through">{props.oldTitle}</div>
          )}
          <div
            className={cn(
              "text-tau-body leading-[1.45] break-words",
              props.gone
                ? "text-ink-3 font-medium line-through"
                : props.muted
                  ? "text-ink-3 font-semibold"
                  : "text-ink-1 font-semibold"
            )}
          >
            {props.title}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 empty:hidden">
            {props.chips}
          </div>
        </div>
      </div>
    </div>
  );
}

function TodoCard(props: {
  toolName: string;
  item: Data;
  before?: Data;
  done: string;
  occurrence?: string;
}) {
  const context = useToolsI18n();
  const { t } = context;
  const host = useChatToolHost();
  const { item, before, occurrence } = props;
  const isDoc = item.source === "document" || str(item.taskRef)?.startsWith("doc:");
  const id = Number(str(item.taskRef));
  const source = isDoc ? taskNoteTarget(item, host) : undefined;
  const sourceTitle = source?.title;
  const gone = props.toolName === "delete_todo";
  const completed = item.completed === true;
  const reopened = props.toolName === "set_todo_completed" && !completed;
  const title = str(item.title) || t("detail.untitledTodo");
  const beforeTitle = before ? str(before.title) : undefined;
  return (
    <Card
      done={reopened ? t("result.reopened") : props.done}
      danger={gone}
      onView={
        gone
          ? undefined
          : isDoc
            ? source?.open
            : Number.isSafeInteger(id)
              ? () => getNavigator().push("todoDetail", { todoId: id })
              : undefined
      }
      mark={<TodoMark completed={completed} gone={gone} />}
      title={title}
      gone={gone}
      muted={completed}
      oldTitle={beforeTitle && beforeTitle !== title ? beforeTitle : undefined}
      chips={
        gone ? null : (
          <>
            {occurrence ? <Chip icon={<Repeat aria-hidden />}>{occurrence}</Chip> : null}
            {isDoc && sourceTitle ? (
              <Chip icon={<FileText aria-hidden />}>{sourceTitle}</Chip>
            ) : null}
            <Changed
              icon={<CalendarClock aria-hidden />}
              before={before ? formatDue(before.dueAt, context) : undefined}
              after={formatDue(item.dueAt, context)}
            />
            {str(item.group) && <Chip icon={<Hash aria-hidden />}>{str(item.group)}</Chip>}
            <Changed
              icon={<Repeat aria-hidden />}
              before={before ? taskRecurrence(before, context) : undefined}
              after={taskRecurrence(item, context)}
            />
            <Changed
              icon={<Bell aria-hidden />}
              before={before ? taskReminder(before, context) : undefined}
              after={taskReminder(item, context)}
            />
          </>
        )
      }
    />
  );
}

const eventRange = (event: Data, context: ToolDisplayContext) =>
  formatEventRange(event.start, event.end, event.allDay === true, context);

function EventCard(props: { toolName: string; event: Data; before?: Data; done: string }) {
  const context = useToolsI18n();
  const { t } = context;
  const { event, before } = props;
  const id = Number(str(event.eventId));
  const gone = props.toolName === "delete_calendar_event";
  const title = str(event.title) || t("detail.untitledEvent");
  const beforeTitle = before ? str(before.title) : undefined;
  const range = eventRange(event, context);
  return (
    <Card
      done={props.done}
      danger={gone}
      onView={
        !gone && Number.isSafeInteger(id)
          ? () => getNavigator().push("calendarEventDetail", { eventId: id })
          : undefined
      }
      mark={
        <span
          aria-hidden
          className={cn("h-[22px] w-1 rounded-full", gone ? "bg-line-2" : "bg-tag-2")}
        />
      }
      title={title}
      gone={gone}
      oldTitle={beforeTitle && beforeTitle !== title ? beforeTitle : undefined}
      chips={
        gone ? (
          range && <Chip old>{range}</Chip>
        ) : (
          <>
            <Changed
              icon={<CalendarClock aria-hidden />}
              before={before ? eventRange(before, context) : undefined}
              after={range}
            />
            {str(event.calendar) && <Chip>{str(event.calendar)}</Chip>}
            <Changed
              icon={<Bell aria-hidden />}
              before={before ? taskReminder(before, context) : undefined}
              after={taskReminder(event, context)}
            />
          </>
        )
      }
    />
  );
}

function FlashcardPracticeCard(props: { output: Data }) {
  const { t } = useToolsI18n();
  const title = str(props.output.title)?.trim() || t("tool.flashcard_prepare_practice");
  const reason = str(props.output.reason)?.trim();
  const cardIds = Array.isArray(props.output.cardIds)
    ? props.output.cardIds.filter((id): id is number => typeof id === "number" && id > 0)
    : [];
  if (cardIds.length === 0) return null;

  const startPractice = () => {
    const sessionId = registerCustomReviewSession({
      cardIds,
      practiceOnly: true,
      title,
    });
    toast.info(t("flashcard.practiceLaunchedToast", { count: cardIds.length }));
    getNavigator().push("flashcardReview", { deckId: -2, sessionId });
  };

  return (
    <div className="bg-surface border-line-1 my-1.5 rounded-[18px] border px-3.5 py-3">
      <div className="flex items-start gap-2.5">
        <span className="bg-accent-soft text-accent-text mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-[10px]">
          <Sparkles size={14} strokeWidth={1.85} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-ink-1 text-tau-body leading-[1.4] font-semibold">{title}</div>
          {reason ? (
            <div className="text-ink-3 text-tau-sm mt-0.5 line-clamp-2">{reason}</div>
          ) : null}
          <div className="text-ink-3 text-tau-sm mt-1 tabular-nums">
            {t("flashcard.practiceCardMeta", { count: cardIds.length })}
          </div>
        </div>
      </div>
      <button
        type="button"
        onClick={startPractice}
        className="bg-accent text-ink-inverse mt-2.5 inline-flex w-full items-center justify-center gap-1.5 rounded-[12px] py-2 text-[13px] font-bold active:opacity-90"
      >
        <Play size={13} fill="currentColor" />
        <span>{t("flashcard.startPractice")}</span>
      </button>
    </div>
  );
}

function FlashcardManageCard(props: { output: Data }) {
  const { t } = useToolsI18n();
  const { output } = props;
  const action = str(output.action) ?? "";
  const deckId = typeof output.deckId === "number" && output.deckId > 0 ? output.deckId : undefined;
  const deckName = str(output.deckName);
  const items = Array.isArray(output.items)
    ? (output.items as Array<{ id?: number; promptText?: string }>)
    : [];
  const createdCount = typeof output.createdCount === "number" ? output.createdCount : items.length;
  const danger = action === "delete_card";

  const heading =
    action === "create_cards"
      ? t("flashcard.opCreateCards", { count: createdCount })
      : action === "update_card"
        ? t("flashcard.opUpdateCard")
        : action === "set_suspended"
          ? output.suspended === false
            ? t("flashcard.opResumeCard")
            : t("flashcard.opSuspendCard")
          : action === "delete_card"
            ? t("flashcard.opDeleteCard")
            : action === "create_deck"
              ? t("flashcard.opCreateDeck")
              : t("done.flashcardManage");

  return (
    <Card
      done={heading}
      danger={danger}
      onView={
        deckId && !danger ? () => getNavigator().push("flashcardDeck", { deckId }) : undefined
      }
      mark={<Layers size={16} className="text-accent-text" />}
      title={items[0]?.promptText || deckName || heading}
      gone={danger}
      chips={
        <>
          {deckName ? <Chip>{deckName}</Chip> : null}
          {items.slice(1, 4).map((item, idx) => (
            <Chip key={`${item.id ?? idx}`}>{item.promptText || `#${item.id ?? ""}`}</Chip>
          ))}
        </>
      }
    />
  );
}

function readTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map(normalizeTagName)
    .filter(Boolean);
}

type NoteWriteToolName =
  | "create_card"
  | "create_diary_moment"
  | "create_article"
  | "create_project_document";

function NoteWriteResultCard(props: {
  toolName: NoteWriteToolName;
  output: Data;
  input: Data;
  done: string;
  onOpenDetail?: () => void;
}) {
  const { t } = useToolsI18n();
  const toolHost = useChatToolHost();
  const isCard = props.toolName === "create_card";
  const isArticle = props.toolName === "create_article";
  const isProjectDoc = props.toolName === "create_project_document";
  const isDiary = props.toolName === "create_diary_moment";
  const record = (
    isCard
      ? props.output.card
      : isArticle
        ? props.output.article
        : isProjectDoc
          ? props.output.projectDocument
          : props.output.diaryMoment
  ) as Data | undefined;

  const cardId = num(record?.cardId) ?? num(props.output.cardId);
  const diaryId = num(record?.diaryId) ?? num(props.output.diaryId);
  const segmentId = num(record?.segmentId) ?? num(props.output.segmentId);
  const articleId = num(record?.articleId) ?? num(props.output.articleId);
  const projectItemId = num(record?.documentId) ?? num(props.output.documentId);
  const projectId = num(record?.projectId) ?? num(props.output.projectId);
  const parentId = num(record?.parentId) ?? num(props.output.parentId);
  const contentId = num(record?.contentId) ?? num(props.output.contentId);
  const date = str(record?.date) ?? str(props.output.date) ?? str(props.input.date);
  const path = str(record?.path);
  const projectTitle = str(record?.projectTitle) ?? "";
  const markdown = str(record?.markdown) ?? str(props.input.markdown) ?? "";
  const title = str(record?.title) ?? str(props.input.title) ?? str(record?.excerpt) ?? "";
  const initialTags = readTags(record?.tags ?? props.output.tags ?? props.input.tags);

  const note = useNoteWriteState({
    kind: isCard ? "card" : isArticle ? "article" : isProjectDoc ? "project-item" : "diary",
    cardId,
    diaryId,
    segmentId,
    articleId,
    projectItemId,
    projectId,
    parentId,
    contentId,
    date,
  });
  const tags = note.tags ?? initialTags;
  const undone = note.removed;
  const [undoConfirmOpen, setUndoConfirmOpen] = useState(false);
  const undoing = note.busy === "undo";
  const [tagsSheetOpen, setTagsSheetOpen] = useState(false);
  const [draftTags, setDraftTags] = useState<string[]>(initialTags);
  const [tagInput, setTagInput] = useState("");

  const canView =
    note.ready &&
    (isCard
      ? Boolean(cardId)
      : isArticle
        ? Boolean(articleId)
        : isProjectDoc
          ? Boolean(projectItemId)
          : Boolean(contentId));
  const canEditTags =
    note.ready &&
    (isCard
      ? Boolean(cardId)
      : isArticle
        ? Boolean(articleId)
        : isProjectDoc
          ? Boolean(projectItemId)
          : Boolean(segmentId));
  const canUndo =
    note.canUndo &&
    (isCard
      ? Boolean(cardId)
      : isArticle
        ? Boolean(articleId)
        : isProjectDoc
          ? Boolean(projectItemId)
          : Boolean(diaryId && segmentId));

  const openNote = async () => {
    if (!canView || note.busy) return;
    try {
      if (!(await note.refresh())) {
        toast.info(t("note.unavailable"));
        return;
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("note.loadFailed"));
      return;
    }
    if (isCard && cardId) {
      getNavigator().push("contentDetail", { cardId });
      return;
    }
    if (isArticle && articleId) {
      getNavigator().push("articleEditor", { articleId });
      return;
    }
    if (isProjectDoc && projectItemId) {
      getNavigator().push("projectDocEditor", { itemId: projectItemId, projectTitle });
      return;
    }
    if (isDiary && contentId) {
      getNavigator().push("contentDetail", {
        contentId,
        fromDiary: true,
        ...(date ? { diaryDate: { mode: "daily" as const, baseDate: date } } : {}),
      });
    }
  };

  const openTagsEditor = async () => {
    if (note.busy) return;
    try {
      const current = await note.refresh();
      if (!current) {
        toast.info(t("note.unavailable"));
        return;
      }
      setDraftTags(current.tags);
      setTagInput("");
      setTagsSheetOpen(true);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("note.loadFailed"));
    }
  };

  const addDraftTag = () => {
    const clean = normalizeTagName(tagInput);
    if (!clean) return;
    setDraftTags(prev => (prev.includes(clean) ? prev : [...prev, clean]));
    setTagInput("");
  };

  const saveTags = async () => {
    if (!canEditTags) return;
    const pending = normalizeTagName(tagInput);
    const nextTags = pending && !draftTags.includes(pending) ? [...draftTags, pending] : draftTags;
    try {
      const saved = await note.saveTags(nextTags);
      if (saved === null) return;
      setTagsSheetOpen(false);
      toast[saved ? "success" : "info"](t(saved ? "note.tagsSaved" : "note.unavailable"));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("note.tagsFailed"));
    }
  };

  const confirmUndo = async () => {
    if (!canUndo) return;
    try {
      const removed = await note.undo();
      if (removed === null) return;
      setUndoConfirmOpen(false);
      toast[removed ? "success" : "info"](t(removed ? "note.undoSuccess" : "note.unavailable"));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("note.undoFailed"));
    }
  };

  const Icon = isCard ? StickyNote : isArticle ? FileText : isProjectDoc ? FolderGit2 : NotebookPen;

  return (
    <>
      <div className="bg-surface my-1.5 rounded-[18px] px-3.5 py-3 shadow-[inset_0_0_0_1px_var(--tau-line-1)]">
        <div className="text-tau-sm text-ink-3 flex items-center gap-1.5">
          {undone ? (
            <Trash2 size={15} aria-hidden className="text-danger" />
          ) : (
            <CircleCheck size={15} aria-hidden className="text-ok" />
          )}
          <span className="flex-1 font-medium">
            {undone ? t("note.undoneHeading") : props.done}
          </span>
          {canView ? (
            <button
              type="button"
              onClick={() => void openNote()}
              disabled={!!note.busy}
              className="text-accent-text -my-2 -mr-1.5 flex h-9 items-center px-1.5 font-semibold"
            >
              {t("action.view")}
              <ChevronRight size={14} aria-hidden />
            </button>
          ) : null}
        </div>

        <div
          className={cn(
            "mt-2 flex items-start gap-2.5",
            !undone && props.onOpenDetail && "cursor-pointer"
          )}
          onClick={() => {
            if (!undone) props.onOpenDetail?.();
          }}
        >
          <span
            className={cn(
              "mt-0.5 grid size-6 shrink-0 place-items-center rounded-[8px]",
              undone ? "bg-surface text-ink-3" : "bg-accent-soft text-accent-text"
            )}
          >
            <Icon size={14} aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            {undone ? (
              <>
                <div className="text-tau-body text-ink-3 line-clamp-2 leading-[1.45] line-through">
                  {title ||
                    t(
                      isCard
                        ? "tool.create_card"
                        : isArticle
                          ? "tool.create_article"
                          : isProjectDoc
                            ? "tool.create_project_document"
                            : "tool.create_diary_moment"
                    )}
                </div>
                <div className="text-tau-sm text-ink-3 mt-1">{t("note.undoneHint")}</div>
              </>
            ) : (
              <>
                {(isArticle || isProjectDoc) && title ? (
                  <div className="text-tau-body text-ink-1 mb-1 leading-[1.35] font-semibold break-words">
                    {title}
                  </div>
                ) : null}
                {markdown.trim() ? (
                  <div className="text-ink-1 relative max-h-[104px] overflow-hidden">
                    <MarkdownRenderer content={markdown.slice(0, 500)} isDark={toolHost.isDark} />
                    {markdown.length > 100 ? (
                      <div
                        aria-hidden
                        className="pointer-events-none absolute inset-x-0 bottom-0 h-6 bg-gradient-to-t from-[var(--tau-bg-surface)] to-transparent"
                      />
                    ) : null}
                  </div>
                ) : !isArticle && !isProjectDoc ? (
                  <div className="text-tau-body text-ink-1 font-semibold">{title}</div>
                ) : null}
                {(path || date || tags.length > 0) && (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {path ? (
                      <span className="text-ink-2 text-tau-micro inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium shadow-[inset_0_0_0_1px_var(--tau-line-1)]">
                        <FolderGit2 size={11} aria-hidden />
                        {path}
                      </span>
                    ) : null}
                    {date ? (
                      <span className="text-ink-2 text-tau-micro inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium shadow-[inset_0_0_0_1px_var(--tau-line-1)]">
                        <Calendar size={11} aria-hidden />
                        {date}
                      </span>
                    ) : null}
                    {tags.map(tag => {
                      const tone = tagToneVars(tag);
                      return (
                        <span
                          key={tag}
                          className="text-tau-micro inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 font-semibold"
                          style={{ background: tone.soft, color: tone.color }}
                        >
                          <span
                            className="h-[5px] w-[5px] shrink-0 rounded-full"
                            style={{ background: tone.color }}
                            aria-hidden
                          />
                          {tag}
                        </span>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </div>
        </div>

        {note.failed ? (
          <button
            type="button"
            className="text-danger text-tau-sm mt-2"
            onClick={() =>
              void note.refresh().catch(error => {
                toast.error(error instanceof Error ? error.message : t("note.loadFailed"));
              })
            }
          >
            {t("note.retryLoad")}
          </button>
        ) : null}
        {!undone ? (
          <div className="border-line-1 mt-2.5 flex items-center gap-1.5 border-t pt-2">
            {props.onOpenDetail ? (
              <button
                type="button"
                onClick={props.onOpenDetail}
                className="text-ink-2 text-tau-sm inline-flex h-8 items-center gap-1 rounded-[10px] px-2.5 font-medium shadow-[inset_0_0_0_1px_var(--tau-line-1)] active:opacity-70"
              >
                <Eye size={13} aria-hidden />
                {t("note.actionDetail")}
              </button>
            ) : null}
            {canEditTags ? (
              <button
                type="button"
                onClick={() => void openTagsEditor()}
                disabled={!!note.busy}
                className="text-ink-2 text-tau-sm inline-flex h-8 items-center gap-1 rounded-[10px] px-2.5 font-medium shadow-[inset_0_0_0_1px_var(--tau-line-1)] active:opacity-70"
              >
                <Tag size={13} aria-hidden />
                {t("note.actionTags")}
              </button>
            ) : null}
            {canUndo ? (
              <button
                type="button"
                onClick={() => setUndoConfirmOpen(true)}
                disabled={!!note.busy}
                className="text-danger text-tau-sm ml-auto inline-flex h-8 items-center gap-1 rounded-[10px] px-2.5 font-medium active:opacity-70"
              >
                <Undo2 size={13} aria-hidden />
                {t("note.actionUndo")}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <BottomSheet
        open={tagsSheetOpen}
        title={t("note.tagsSheetTitle")}
        onClose={() => {
          if (!note.busy) setTagsSheetOpen(false);
        }}
      >
        <div className="mb-3 flex items-center gap-2">
          <Input
            data-unstyled
            disabled={!!note.busy}
            value={tagInput}
            onChange={event => setTagInput(event.target.value)}
            onKeyDown={event => {
              if (event.key === "Enter") {
                event.preventDefault();
                addDraftTag();
              }
            }}
            placeholder={t("note.tagsPlaceholder")}
            className="bg-surface border-line-1 focus:border-accent text-ink-1 placeholder:text-ink-3 text-tau-body h-11 min-w-0 flex-1 rounded-[12px] border px-3.5 outline-none"
          />
          <button
            type="button"
            onClick={addDraftTag}
            disabled={!!note.busy || !tagInput.trim()}
            className="bg-accent-soft text-accent-text text-tau-meta h-11 shrink-0 rounded-[12px] px-3.5 font-semibold active:opacity-80 disabled:opacity-45"
          >
            {t("note.tagsAdd")}
          </button>
        </div>
        <div className={cn(GROUP, "bg-surface mb-4 min-h-[56px] p-3")}>
          {draftTags.length === 0 ? (
            <div className="text-ink-3 text-tau-sm py-1 text-center">{t("note.tagsEmpty")}</div>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {draftTags.map(tag => {
                const tone = tagToneVars(tag);
                return (
                  <span
                    key={tag}
                    className="text-tau-sm inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 font-semibold"
                    style={{ background: tone.soft, color: tone.color }}
                  >
                    <span
                      className="h-[5.5px] w-[5.5px] shrink-0 rounded-full"
                      style={{ background: tone.color }}
                      aria-hidden
                    />
                    {tag}
                    <button
                      type="button"
                      onClick={() => setDraftTags(prev => prev.filter(item => item !== tag))}
                      disabled={!!note.busy}
                      className="-mr-0.5 inline-flex size-4 items-center justify-center rounded-full opacity-75"
                    >
                      <X size={11} strokeWidth={2.8} />
                    </button>
                  </span>
                );
              })}
            </div>
          )}
        </div>
        <button
          type="button"
          disabled={!!note.busy}
          onClick={() => void saveTags()}
          className="bg-accent text-ink-inverse text-tau-body h-[46px] w-full rounded-[14px] font-semibold active:opacity-80 disabled:opacity-50"
        >
          {t("note.tagsSave")}
        </button>
      </BottomSheet>

      <MobileConfirmDialog
        open={undoConfirmOpen}
        title={t("note.undoTitle")}
        description={t(
          isCard
            ? "note.undoCardDesc"
            : isArticle
              ? "note.undoArticleDesc"
              : isProjectDoc
                ? "note.undoProjectDocDesc"
                : "note.undoDiaryDesc"
        )}
        danger
        loading={undoing}
        onCancel={() => {
          if (!note.busy) setUndoConfirmOpen(false);
        }}
        onConfirm={() => void confirmUndo()}
      />
    </>
  );
}

/** 输出里没有可展示的结果卡数据时返回 null，由调用方回落为时间线行 */
export function ResultCard(props: {
  execution: ToolCallExecutionState;
  onOpenDetail?: () => void;
}) {
  const context = useToolsI18n();
  const { t } = context;
  const { execution } = props;
  const output = parseObject(execution.output);
  if (output && execution.toolName === "open_app_target") {
    return <OpenTargetCard output={output} />;
  }
  if (output && execution.toolName === "pomodoro_control") {
    return <PomodoroResultCard output={output} />;
  }
  if (
    output &&
    (execution.toolName === "add_content_link" || execution.toolName === "remove_content_link")
  ) {
    return (
      <ContentLinkCard
        toolName={execution.toolName}
        output={output}
        metadata={execution.metadata as Record<string, unknown> | undefined}
      />
    );
  }
  if (output && execution.toolName === "flashcard_prepare_practice") {
    return <FlashcardPracticeCard output={output} />;
  }
  if (output && execution.toolName === "flashcard_manage") {
    return <FlashcardManageCard output={output} />;
  }
  const done = presentTool(execution, context).write?.done ?? t("action.done");
  if (
    output &&
    (execution.toolName === "create_card" ||
      execution.toolName === "create_diary_moment" ||
      execution.toolName === "create_article" ||
      execution.toolName === "create_project_document")
  ) {
    return (
      <NoteWriteResultCard
        toolName={execution.toolName}
        output={output}
        input={parseObject(execution.input) ?? {}}
        done={done}
        onOpenDetail={props.onOpenDetail}
      />
    );
  }
  if (output && execution.toolName === "apply_content_edit_operations" && output.dryRun !== true) {
    return (
      <ContentEditResultCard
        output={output}
        metadata={execution.metadata as Record<string, unknown> | undefined}
      />
    );
  }
  const before = execution.metadata?.before as Data | undefined;
  if (
    output &&
    (execution.toolName === "manage_task_directory" ||
      execution.toolName === "manage_task_relation" ||
      execution.toolName === "set_todo_recurrence" ||
      execution.toolName === "update_todo_occurrence" ||
      execution.toolName === "undo_task_operation")
  ) {
    return <Batch2TaskResultCard toolName={execution.toolName} output={output} before={before} />;
  }
  const item = output?.item as Data | undefined;
  const event = output?.event as Data | undefined;
  if (item)
    return (
      <TodoCard
        toolName={execution.toolName}
        item={item}
        before={before}
        done={done}
        occurrence={str(output?.occurrence)}
      />
    );
  if (event)
    return <EventCard toolName={execution.toolName} event={event} before={before} done={done} />;
  if (output) {
    return (
      <EntityMutationCard
        toolName={execution.toolName}
        output={output}
        before={before}
        done={done}
      />
    );
  }
  return null;
}
