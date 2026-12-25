import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  BookOpen,
  Check,
  CheckSquare,
  File,
  FileArchive,
  FileAudio,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Image as ImageIcon,
  Link2,
  Paperclip,
  PenTool,
  Plus,
  Presentation,
  Sparkles,
  StickyNote,
  X,
} from "lucide-react";
import {
  classifyAttachmentFile,
  formatAttachmentFileSize,
  type AttachmentFileCategory,
  type AttachmentTagSlot,
} from "@tau/shared/file-attachment";
import { Input, cn } from "@tau/ui";
import { useAppContext } from "../../app/AppContext";
import { BottomSheet } from "../../components/BottomSheet";
import { normalizeTagName, tagToneVars } from "../../components/tagTone";
import { toast } from "../../components/toast";
import { MOBILE_AI_ENABLED } from "../../config/aiFeature";
import { useCardTagsQuery } from "../../hooks/useCardsQuery";
import { useSingleFlight } from "../../hooks/useSingleFlight";
import { useNavigator } from "../../router";
import {
  assertContentWriteContext,
  captureContentWriteContext,
  type ContentWriteContext,
} from "../../services/content-write-context";
import * as tauri from "../../services/tauri";
import type { IncomingShareAttachment, IncomingShareBatch } from "../../types";
import { nativePdfEnabled, readSharedBook } from "../../services/ebooks";
import { useEbooksI18n } from "../ebooks/i18n";
import { refreshBookQueries, ebooksQueryKeys } from "../ebooks/queries";
import { useArticleTagsQuery } from "../articles/queries";
import { pickPresetColor } from "../diary/DiaryTagSheets";
import { useDiaryStore } from "../diary/store/useDiaryStore";
import { useTodoGroups, useTodoSystemGroups } from "../todo/queries";
import { useTodoStore } from "../todo/store/useTodoStore";
import { useShareIntakeI18n } from "./i18n";
import { setPendingAiShareImages } from "./shareAiHandoff";
import {
  availableDestinationsFor,
  buildDefaultArticleTitle,
  buildDefaultTodoTitle,
  buildShareAiPrompt,
  buildShareSlateContent,
  buildTodoDescription,
  buildTodoDueTimestamp,
  classifyShareBatch,
  extractUrlHost,
  formatLocalIsoDate,
  initialShareNote,
  type CommittedShareBlock,
  type ShareDestination,
  type ShareTodoDueChoice,
} from "./shareContentBuilder";

const TAG_SLOT_CLASSES: Record<Exclude<AttachmentTagSlot, null>, string> = {
  1: "bg-tag-1-soft text-tag-1",
  2: "bg-tag-2-soft text-tag-2",
  3: "bg-tag-3-soft text-tag-3",
  4: "bg-tag-4-soft text-tag-4",
  5: "bg-tag-5-soft text-tag-5",
};

const SURFACE_GROUP_CLASS =
  "rounded-[14px] bg-surface shadow-[inset_0_0_0_1px_var(--tau-line-1)] overflow-hidden";

const PAPER_INPUT_CLASS =
  "w-full rounded-[14px] border border-line-1 bg-surface px-3.5 py-2.5 text-[14px] text-ink-1 placeholder:text-ink-3 outline-none transition-colors focus:border-accent";

function FileCategoryIcon({ category }: { category: AttachmentFileCategory }) {
  const iconProps = { size: 17, strokeWidth: 1.8, "aria-hidden": true as const };
  switch (category) {
    case "pdf":
    case "doc":
      return <FileText {...iconProps} />;
    case "sheet":
      return <FileSpreadsheet {...iconProps} />;
    case "slide":
      return <Presentation {...iconProps} />;
    case "archive":
      return <FileArchive {...iconProps} />;
    case "design":
      return <PenTool {...iconProps} />;
    case "code":
      return <FileCode2 {...iconProps} />;
    case "image":
      return <FileImage {...iconProps} />;
    case "audio":
      return <FileAudio {...iconProps} />;
    case "video":
      return <FileVideo {...iconProps} />;
    default:
      return <File {...iconProps} />;
  }
}

function DestinationIcon({ destination }: { destination: ShareDestination }) {
  const iconProps = { size: 14, strokeWidth: 2, "aria-hidden": true as const };
  switch (destination) {
    case "card":
      return <StickyNote {...iconProps} />;
    case "diary":
      return <BookOpen {...iconProps} />;
    case "todo":
      return <CheckSquare {...iconProps} />;
    case "article":
      return <FileText {...iconProps} />;
  }
}

function makeSessionId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `share-ai-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export interface ShareIntakeSheetProps {
  batch: IncomingShareBatch;
  open: boolean;
  onDismiss: () => void;
  onComplete: () => void;
  onBusyChange: (busy: boolean) => void;
  onClosed: () => void;
}

export function ShareIntakeSheet({
  batch,
  open,
  onDismiss,
  onComplete,
  onBusyChange,
  onClosed,
}: ShareIntakeSheetProps) {
  const { t } = useShareIntakeI18n();
  const app = useAppContext();
  const navigator = useNavigator();
  const queryClient = useQueryClient();

  const kind = useMemo(() => classifyShareBatch(batch), [batch]);
  const destinations = useMemo(() => availableDestinationsFor(kind), [kind]);
  const database = app.bootstrap.databases?.activeDatabase ?? "";

  const [destination, setDestination] = useState<ShareDestination>("card");
  const [text, setText] = useState(() => (kind === "text" ? (batch.text ?? "") : ""));
  const [note, setNote] = useState(() => (kind === "text" ? "" : initialShareNote(batch)));
  const [attachments, setAttachments] = useState<IncomingShareAttachment[]>(
    () => batch.attachments
  );
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [customTags, setCustomTags] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState("");
  const [todoTitle, setTodoTitle] = useState(() =>
    buildDefaultTodoTitle(
      batch,
      title => t("default.readLater", { title }),
      t("default.todoFallback")
    )
  );
  const [todoGroupId, setTodoGroupId] = useState<number | null>(null);
  const [todoDue, setTodoDue] = useState<ShareTodoDueChoice>("none");
  const [articleTitle, setArticleTitle] = useState(() =>
    buildDefaultArticleTitle(batch, t("default.untitled"))
  );
  const [busy, setBusy] = useState(false);
  const operation = useRef(false);
  const closing = useRef(false);
  const beginOperation = () => {
    if (!open || closing.current || operation.current) return false;
    operation.current = true;
    setBusy(true);
    onBusyChange(true);
    return true;
  };
  const endOperation = () => {
    operation.current = false;
    setBusy(false);
    onBusyChange(false);
  };

  const cardTagsQuery = useCardTagsQuery(database);
  const articleTagsQuery = useArticleTagsQuery();
  const diaryTagSettingsQuery = useQuery({
    queryKey: ["diary", "tag-settings"],
    queryFn: () => tauri.diaryGetTagSettings(),
    enabled: open && destination === "diary",
    staleTime: 30_000,
  });
  const todoGroupsQuery = useTodoGroups();
  const todoSystemGroupsQuery = useTodoSystemGroups(open && destination === "todo");

  const selectableTodoGroups = useMemo(() => {
    const inboxGroups = (todoSystemGroupsQuery.data ?? []).filter(
      group => group.systemType === "inbox" && !group.isArchived
    );
    const userGroups = (todoGroupsQuery.data ?? []).filter(
      group => !group.isSystem && !group.isArchived
    );
    return [...new Map([...inboxGroups, ...userGroups].map(g => [g.id, g])).values()];
  }, [todoSystemGroupsQuery.data, todoGroupsQuery.data]);

  useEffect(() => {
    if (destination !== "todo") return;
    if (todoGroupId !== null && selectableTodoGroups.some(group => group.id === todoGroupId)) {
      return;
    }
    const first = selectableTodoGroups[0];
    if (first) setTodoGroupId(first.id);
  }, [destination, todoGroupId, selectableTodoGroups]);

  const suggestedTags = useMemo(() => {
    const sourceNames =
      destination === "diary"
        ? (diaryTagSettingsQuery.data ?? []).map(item => item.name)
        : destination === "article"
          ? (articleTagsQuery.data?.items ?? []).map(item => item.tag)
          : (cardTagsQuery.data?.items ?? []).map(item => item.tag);

    const seen = new Set<string>();
    const merged: string[] = [];
    for (const raw of [...selectedTags, ...customTags, ...sourceNames]) {
      const clean = normalizeTagName(raw);
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      merged.push(clean);
      if (merged.length >= 16) break;
    }
    return merged;
  }, [
    destination,
    selectedTags,
    customTags,
    cardTagsQuery.data,
    articleTagsQuery.data,
    diaryTagSettingsQuery.data,
  ]);

  const oversizedCount = useMemo(
    () => attachments.filter(item => item.oversized && !item.bookOnly).length,
    [attachments]
  );
  const validAttachments = useMemo(
    () => attachments.filter(item => !item.oversized),
    [attachments]
  );
  const validImages = useMemo(
    () => validAttachments.filter(item => item.kind === "image"),
    [validAttachments]
  );

  const canSave = useMemo(() => {
    if (busy) return false;
    if (destination === "todo" && todoTitle.trim().length === 0) return false;
    if (destination === "article" && articleTitle.trim().length === 0) return false;
    if (kind === "text") return text.trim().length > 0;
    if (kind === "url") return Boolean(batch.url?.trim());
    return validAttachments.length > 0 || Boolean(batch.url?.trim()) || note.trim().length > 0;
  }, [
    busy,
    destination,
    todoTitle,
    articleTitle,
    kind,
    text,
    batch.url,
    validAttachments.length,
    note,
  ]);

  const canHandoffAi = useMemo(() => {
    if (!MOBILE_AI_ENABLED || busy) return false;
    if (kind === "text") return text.trim().length > 0;
    if (kind === "url") return Boolean(batch.url?.trim());
    if (kind === "images") return validImages.length > 0;
    return false;
  }, [busy, kind, text, batch.url, validImages.length]);

  const toggleTag = (tag: string) => {
    setSelectedTags(prev =>
      prev.includes(tag) ? prev.filter(item => item !== tag) : [...prev, tag]
    );
  };

  const commitCustomTag = () => {
    const clean = normalizeTagName(tagDraft);
    if (!clean) return;
    setCustomTags(prev => (prev.includes(clean) ? prev : [clean, ...prev]));
    setSelectedTags(prev => (prev.includes(clean) ? prev : [...prev, clean]));
    setTagDraft("");
  };

  const removeAttachment = (attachmentId: string) => {
    setAttachments(prev => prev.filter(item => item.id !== attachmentId));
  };

  const dropOversizedAttachments = () => {
    setAttachments(prev => prev.filter(item => !item.oversized || item.bookOnly));
  };

  const commitValidAttachments = async (
    context: ContentWriteContext
  ): Promise<CommittedShareBlock[]> => {
    const blocks: CommittedShareBlock[] = [];
    for (const item of validAttachments) {
      const committed = await tauri.commitIncomingShareAttachment(batch.batchId, item.id);
      assertContentWriteContext(context);
      blocks.push({ kind: item.kind, attachment: committed });
    }
    return blocks;
  };

  const handleSave = useSingleFlight(async () => {
    if (!canSave || !beginOperation()) return;
    try {
      if (destination === "todo") {
        let targetGroupId: number | null = todoGroupId ?? selectableTodoGroups[0]?.id ?? null;
        if (targetGroupId == null) {
          const fallbackGroups = await tauri.todoGetSystemGroups();
          const inbox = fallbackGroups.find(group => group.systemType === "inbox");
          targetGroupId = inbox?.id ?? null;
        }
        if (targetGroupId == null) {
          toast({ type: "error", text: t("error.noTodoGroup") });
          return;
        }

        const dueAt = buildTodoDueTimestamp(todoDue);
        const created = await useTodoStore.getState().createItem({
          groupId: targetGroupId,
          title: todoTitle.trim(),
          type: dueAt != null ? "deadline" : "normal",
          dueAt,
          description: buildTodoDescription({
            url: batch.url,
            urlTitle: batch.subject,
            text: kind === "text" ? text : undefined,
            note,
            todoTitle,
          }),
        });
        void queryClient.invalidateQueries({ queryKey: ["home", "stats"] });
        toast({ type: "success", text: t("done.todo") });
        onComplete();
        navigator.push("todoDetail", { todoId: created.id, groupId: created.groupId });
        return;
      }

      const context = await captureContentWriteContext();
      const committedBlocks = await commitValidAttachments(context);
      const content = buildShareSlateContent({
        url: batch.url,
        urlTitle: batch.subject,
        text: kind === "text" ? text : undefined,
        note,
        committedBlocks,
      });

      if (destination === "card") {
        const created = await tauri.createQuickCard(
          {
            content,
            count: 0,
            tags: selectedTags,
          },
          context
        );
        void app.refreshCardsSafe({ page: 1 });
        void queryClient.invalidateQueries({ queryKey: ["card-tags"] });
        void queryClient.invalidateQueries({ queryKey: ["home", "stats"] });
        toast({ type: "success", text: t("done.card") });
        onComplete();
        navigator.push("contentDetail", { cardId: created.id });
        return;
      }

      if (destination === "diary") {
        const todayIso = formatLocalIsoDate();
        const saved = await tauri.diaryAppendSegment(
          {
            date: todayIso,
            content,
            tags: selectedTags.map(name => ({ name, color: pickPresetColor(name) })),
          },
          context
        );
        useDiaryStore.getState().syncEntry(saved.entry.id, saved.entry);
        void queryClient.invalidateQueries({ queryKey: ["diary"] });
        void queryClient.invalidateQueries({ queryKey: ["home", "stats"] });
        toast({ type: "success", text: t("done.diary") });
        onComplete();
        await useDiaryStore.getState().jumpToEntry(saved.entry, saved.segmentId);
        navigator.push("contentDetail", {
          contentId: saved.contentId,
          contentTitle: "",
          fromDiary: true,
          diaryDate: { mode: "daily", baseDate: todayIso },
        });
        return;
      }

      const article = await tauri.articleCreate(
        {
          title: articleTitle.trim() || t("default.untitled"),
          content,
          tags: selectedTags,
        },
        context
      );
      void queryClient.invalidateQueries({ queryKey: ["articles"] });
      void queryClient.invalidateQueries({ queryKey: ["home", "stats"] });
      toast({ type: "success", text: t("done.article") });
      onComplete();
      navigator.push("articleEditor", { articleId: article.id });
    } catch (error) {
      app.presentError(error, t("error.save"));
    } finally {
      endOperation();
    }
  });

  const { t: bookText } = useEbooksI18n();
  const bookAttachments = attachments.filter(
    item =>
      (!item.oversized || item.bookOnly) && /\.(?:epub|pdf|mobi|azw3|txt)$/i.test(item.fileName)
  );
  const handleImportAsEbook = useSingleFlight(async () => {
    if (!bookAttachments.length || !beginOperation()) return;
    const completed = new Set<string>();
    try {
      const context = await captureContentWriteContext(database);
      const { importBookFromBytes, importPdfFile } = await import("../ebooks/importBookFile");
      let last;
      for (const item of bookAttachments) {
        if (/\.pdf$/i.test(item.fileName) && (await nativePdfEnabled())) {
          last = await importPdfFile(
            { batchId: batch.batchId, attachmentId: item.id, name: item.fileName },
            context,
            selectedTags
          );
          completed.add(item.id);
          continue;
        }
        const bytes = await readSharedBook(batch.batchId, item.id, context);
        last = await importBookFromBytes({
          fileName: item.fileName,
          bytes,
          tags: selectedTags,
          context,
        });
        completed.add(item.id);
      }
      assertContentWriteContext(context);
      if (!last) return;
      toast.success(bookText("import.success", { title: last.book.title }));
      if (
        completed.size === attachments.length &&
        !batch.url &&
        !batch.text?.trim() &&
        !note.trim()
      ) {
        onComplete();
        navigator.push("ebookDetail", { kind: last.book.kind, id: last.book.id });
      }
    } catch (error) {
      app.presentError(
        error,
        bookText("import.failed", { count: completed.size, error: String(error) })
      );
    } finally {
      if (completed.size) {
        setAttachments(prev => prev.filter(item => !completed.has(item.id)));
        void refreshBookQueries(queryClient, { queryKey: ebooksQueryKeys.all() });
      }
      endOperation();
    }
  });

  const handleHandoffAi = useSingleFlight(async () => {
    if (!MOBILE_AI_ENABLED || !canHandoffAi || !beginOperation()) return;
    try {
      const sessionId = makeSessionId();
      if (kind === "images") {
        const targetImages = validImages;
        const dataUrls: string[] = [];
        for (const image of targetImages) {
          const dataUrl = await tauri.readIncomingShareImageDataUrl(batch.batchId, image.id);
          dataUrls.push(dataUrl);
        }
        setPendingAiShareImages(sessionId, dataUrls);
      }

      const prompt = buildShareAiPrompt(
        {
          kind,
          url: batch.url,
          urlTitle: batch.subject,
          text: kind === "text" ? text : undefined,
          note,
        },
        {
          text: content => t("ai.promptText", { content }),
          url: (url, extra) => t("ai.promptUrl", { url, extra }),
          images: extra => t("ai.promptImages", { extra }),
        }
      );

      onComplete();
      navigator.push("aiChat", { sessionId, isNew: "1", prompt });
    } catch (error) {
      app.presentError(error, kind === "images" ? t("error.aiImage") : t("error.save"));
    } finally {
      endOperation();
    }
  });

  const saveButtonLabel = busy
    ? t("action.saving")
    : destination === "diary"
      ? t("action.saveDiary")
      : destination === "todo"
        ? t("action.saveTodo")
        : destination === "article"
          ? t("action.saveArticle")
          : t("action.saveCard");

  const aiButtonLabel =
    kind === "url"
      ? t("action.aiUrl")
      : kind === "images"
        ? t("action.aiImages")
        : t("action.aiText");

  const todayIso = useMemo(() => formatLocalIsoDate(), []);

  return (
    <BottomSheet
      open={open}
      title={t("sheet.title")}
      onClose={onDismiss}
      dismissible={!busy}
      onClosing={() => {
        closing.current = true;
      }}
      onClosed={onClosed}
    >
      <div className="space-y-3.5">
        <p className="text-ink-3 -mt-2 text-center text-[11.5px]">
          {batch.sourceApp ? t("sheet.from", { source: batch.sourceApp }) : t("sheet.subtitle")}
        </p>

        {/* 去向选择条 */}
        <div className="flex items-center gap-2 overflow-x-auto pb-0.5">
          {destinations.map(item => {
            const active = destination === item;
            return (
              <button
                key={item}
                type="button"
                disabled={busy}
                onClick={() => setDestination(item)}
                className={cn(
                  "inline-flex shrink-0 items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[13px] font-semibold transition-colors",
                  active
                    ? "bg-accent-soft text-accent shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--tau-accent)_28%,transparent)]"
                    : "bg-surface text-ink-2 shadow-[inset_0_0_0_1px_var(--tau-line-1)]"
                )}
              >
                <DestinationIcon destination={item} />
                <span>{t(`dest.${item}`)}</span>
              </button>
            );
          })}
        </div>

        {batch.failedCount > 0 && (
          <p className="bg-warn-soft text-warn rounded-xl px-3 py-2 text-[12px]" role="alert">
            {t("warn.failed", { count: batch.failedCount })}
          </p>
        )}

        {/* 数量截断提示 */}
        {batch.truncatedCount > 0 && (
          <div className="bg-warn-soft text-warn border-warn/20 flex items-start gap-2 rounded-xl border px-3 py-2 text-[12px] leading-snug">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>{t("warn.truncated", { count: batch.truncatedCount })}</span>
          </div>
        )}

        {/* 超限文件警告条 */}
        {oversizedCount > 0 && (
          <div className="bg-danger-soft text-danger border-danger/20 flex items-center gap-2 rounded-xl border px-3 py-2 text-[12px] leading-snug">
            <AlertTriangle size={15} className="shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1">{t("warn.oversized", { count: oversizedCount })}</span>
            <button
              type="button"
              disabled={busy}
              onClick={dropOversizedAttachments}
              className="bg-surface text-danger border-danger/25 shrink-0 rounded-full border px-2.5 py-1 text-[11.5px] font-semibold"
            >
              {t("warn.dropOversized")}
            </button>
          </div>
        )}

        {/* 内容区：按分享类型渲染 */}
        {kind === "text" && (
          <textarea
            rows={4}
            value={text}
            disabled={busy}
            onChange={event => setText(event.target.value)}
            placeholder={t("placeholder.text")}
            className={cn(PAPER_INPUT_CLASS, "resize-none leading-relaxed")}
          />
        )}

        {kind === "url" && batch.url && (
          <div className="space-y-2.5">
            <div className={SURFACE_GROUP_CLASS}>
              <div className="border-line-1/60 text-ink-3 flex items-center justify-between border-b px-3.5 py-2 text-[11.5px]">
                <span className="text-ink-2 inline-flex items-center gap-1 font-medium">
                  <Link2 size={13} aria-hidden="true" />
                  {t("badge.link")}
                </span>
                <span>{t("badge.offlineReady")}</span>
              </div>
              <div className="flex items-center gap-3 px-3.5 py-3">
                <span className="bg-accent-soft text-accent grid size-9 shrink-0 place-items-center rounded-xl">
                  <Link2 size={17} aria-hidden="true" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-ink-1 line-clamp-2 text-[14px] leading-snug font-semibold">
                    {batch.subject?.trim() || extractUrlHost(batch.url)}
                  </div>
                  <div className="text-ink-3 mt-0.5 truncate text-[12px]">{batch.url}</div>
                </div>
              </div>
            </div>

            <textarea
              rows={2}
              value={note}
              disabled={busy}
              onChange={event => setNote(event.target.value)}
              placeholder={t("placeholder.note")}
              className={cn(PAPER_INPUT_CLASS, "resize-none leading-relaxed")}
            />
          </div>
        )}

        {kind === "images" && (
          <div className="space-y-2.5">
            <div className={SURFACE_GROUP_CLASS}>
              <div className="border-line-1/60 text-ink-3 flex items-center justify-between border-b px-3.5 py-2 text-[11.5px]">
                <span className="text-ink-2 inline-flex items-center gap-1 font-medium">
                  <ImageIcon size={13} aria-hidden="true" />
                  {t("badge.images", { count: attachments.length })}
                </span>
                <span>{t("badge.imagesHint")}</span>
              </div>

              {attachments.length > 0 ? (
                <div className="grid grid-cols-3 gap-2 p-2.5">
                  {attachments.map(item => (
                    <div
                      key={item.id}
                      className={cn(
                        "bg-hover relative aspect-square overflow-hidden rounded-[10px] border",
                        item.oversized && !item.bookOnly ? "border-danger" : "border-line-1"
                      )}
                    >
                      {item.previewDataUrl ? (
                        <img
                          src={item.previewDataUrl}
                          alt={item.fileName}
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <div className="text-ink-3 flex h-full w-full flex-col items-center justify-center gap-1 px-2 text-center">
                          <ImageIcon size={20} aria-hidden="true" />
                          <span className="w-full truncate text-[10px]">{item.fileName}</span>
                        </div>
                      )}
                      <button
                        type="button"
                        disabled={busy}
                        aria-label={t("remove.attachment")}
                        onClick={() => removeAttachment(item.id)}
                        className="bg-surface text-ink-1 shadow-card absolute top-1 right-1 grid size-5 place-items-center rounded-full"
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                      <span
                        className={cn(
                          "absolute bottom-1 left-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium text-ink-1",
                          item.oversized ? "bg-danger-soft text-danger" : "bg-surface"
                        )}
                      >
                        {item.oversized
                          ? t(item.bookOnly ? "file.bookOnly" : "file.oversized")
                          : formatAttachmentFileSize(item.size) || item.fileName}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="text-ink-3 px-4 py-5 text-center text-[12.5px]">
                  {t("warn.allRemoved")}
                </div>
              )}
            </div>

            <textarea
              rows={2}
              value={note}
              disabled={busy}
              onChange={event => setNote(event.target.value)}
              placeholder={t("placeholder.note")}
              className={cn(PAPER_INPUT_CLASS, "resize-none leading-relaxed")}
            />
          </div>
        )}

        {kind === "files" && (
          <div className="space-y-2.5">
            <div className={SURFACE_GROUP_CLASS}>
              <div className="border-line-1/60 text-ink-3 flex items-center justify-between border-b px-3.5 py-2 text-[11.5px]">
                <span className="text-ink-2 inline-flex items-center gap-1 font-medium">
                  <Paperclip size={13} aria-hidden="true" />
                  {t("badge.files", { count: attachments.length })}
                </span>
                <span>{t("badge.filesHint")}</span>
              </div>

              {attachments.length > 0 ? (
                <div className="divide-line-1/60 divide-y">
                  {attachments.map(item => {
                    const classification = classifyAttachmentFile(item.fileName);
                    const iconBoxClass =
                      item.oversized && !item.bookOnly
                        ? "bg-danger-soft text-danger"
                        : classification.tagSlot !== null
                          ? TAG_SLOT_CLASSES[classification.tagSlot]
                          : "bg-hover text-ink-2";
                    const sizeText = formatAttachmentFileSize(item.size);
                    return (
                      <div key={item.id} className="flex items-center gap-3 px-3.5 py-2.5">
                        <span
                          className={cn(
                            "grid size-9 shrink-0 place-items-center rounded-xl",
                            iconBoxClass
                          )}
                        >
                          <FileCategoryIcon category={classification.category} />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div
                            className={cn(
                              "truncate text-[13.5px] font-medium",
                              item.oversized && !item.bookOnly ? "text-danger" : "text-ink-1"
                            )}
                          >
                            {item.fileName}
                          </div>
                          <div
                            className={cn(
                              "truncate text-[11.5px]",
                              item.oversized && !item.bookOnly ? "text-danger" : "text-ink-3"
                            )}
                          >
                            {item.oversized
                              ? `${t(item.bookOnly ? "file.bookOnly" : "file.oversized")}${sizeText ? ` · ${sizeText}` : ""}`
                              : sizeText || item.mimeType}
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={busy}
                          aria-label={t("remove.attachment")}
                          onClick={() => removeAttachment(item.id)}
                          className="text-ink-3 active:text-ink-1 p-1.5"
                        >
                          <X size={15} aria-hidden="true" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="text-ink-3 px-4 py-5 text-center text-[12.5px]">
                  {t("warn.allRemoved")}
                </div>
              )}
            </div>

            <textarea
              rows={2}
              value={note}
              disabled={busy}
              onChange={event => setNote(event.target.value)}
              placeholder={t("placeholder.note")}
              className={cn(PAPER_INPUT_CLASS, "resize-none leading-relaxed")}
            />
          </div>
        )}

        {/* 去向专属字段 */}
        {destination === "todo" && (
          <div className="space-y-2.5">
            <input
              type="text"
              value={todoTitle}
              disabled={busy}
              onChange={event => setTodoTitle(event.target.value)}
              placeholder={t("placeholder.todoTitle")}
              className={PAPER_INPUT_CLASS}
            />
            <div className={cn(SURFACE_GROUP_CLASS, "divide-line-1/60 divide-y")}>
              <div className="flex items-center gap-3 px-3.5 py-2.5">
                <span className="text-ink-3 w-10 shrink-0 text-[12px] font-medium">
                  {t("field.group")}
                </span>
                <div className="flex min-w-0 flex-1 flex-wrap gap-1.5">
                  {selectableTodoGroups.map(group => {
                    const active = todoGroupId === group.id;
                    return (
                      <button
                        key={group.id}
                        type="button"
                        disabled={busy}
                        onClick={() => setTodoGroupId(group.id)}
                        className={cn(
                          "rounded-full px-2.5 py-1 text-[12px] font-medium transition-colors",
                          active
                            ? "bg-accent-soft text-accent shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--tau-accent)_28%,transparent)]"
                            : "bg-surface text-ink-2 shadow-[inset_0_0_0_1px_var(--tau-line-1)]"
                        )}
                      >
                        {group.title}
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="flex items-center gap-3 px-3.5 py-2.5">
                <span className="text-ink-3 w-10 shrink-0 text-[12px] font-medium">
                  {t("field.due")}
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {(["none", "today", "tomorrow"] as const).map(choice => {
                    const active = todoDue === choice;
                    return (
                      <button
                        key={choice}
                        type="button"
                        disabled={busy}
                        onClick={() => setTodoDue(choice)}
                        className={cn(
                          "rounded-full px-2.5 py-1 text-[12px] font-medium transition-colors",
                          active
                            ? "bg-accent-soft text-accent shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--tau-accent)_28%,transparent)]"
                            : "bg-surface text-ink-2 shadow-[inset_0_0_0_1px_var(--tau-line-1)]"
                        )}
                      >
                        {t(`due.${choice}`)}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        )}

        {destination === "article" && (
          <input
            type="text"
            value={articleTitle}
            disabled={busy}
            onChange={event => setArticleTitle(event.target.value)}
            placeholder={t("placeholder.articleTitle")}
            className={PAPER_INPUT_CLASS}
          />
        )}

        {destination === "diary" && (
          <div className={SURFACE_GROUP_CLASS}>
            <div className="flex items-center justify-between px-3.5 py-2.5">
              <span className="text-ink-3 text-[12px] font-medium">{t("field.date")}</span>
              <span className="bg-accent-soft text-accent rounded-full px-2.5 py-0.5 text-[12px] font-semibold">
                {t("field.today", { date: todayIso })}
              </span>
            </div>
          </div>
        )}

        {/* 标签选择（卡片 / 日记 / 文章） */}
        {destination !== "todo" && (
          <div className="space-y-2">
            <div className="text-ink-3 text-[12px] font-medium">
              {destination === "diary"
                ? t("tags.diary")
                : destination === "article"
                  ? t("tags.article")
                  : t("tags.card")}
            </div>

            {suggestedTags.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {suggestedTags.map(tag => {
                  const tone = tagToneVars(tag);
                  const active = selectedTags.includes(tag);
                  return (
                    <button
                      key={tag}
                      type="button"
                      disabled={busy}
                      aria-pressed={active}
                      onClick={() => toggleTag(tag)}
                      className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[12px] font-medium transition-colors"
                      style={
                        active
                          ? {
                              background: tone.soft,
                              color: tone.color,
                              boxShadow: `inset 0 0 0 1.25px color-mix(in srgb, ${tone.color} 38%, transparent)`,
                            }
                          : {
                              background: `color-mix(in srgb, ${tone.soft} 42%, var(--tau-bg-surface))`,
                              color: "var(--tau-ink-1)",
                              boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${tone.color} 18%, transparent)`,
                            }
                      }
                    >
                      <span
                        className="size-1.5 shrink-0 rounded-full"
                        style={{ backgroundColor: tone.color }}
                        aria-hidden="true"
                      />
                      <span>{tag}</span>
                    </button>
                  );
                })}
              </div>
            )}

            <div className="flex items-center gap-2">
              <Input
                data-unstyled
                type="text"
                value={tagDraft}
                disabled={busy}
                onChange={event => setTagDraft(event.target.value)}
                onKeyDown={event => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    commitCustomTag();
                  }
                }}
                placeholder={t("placeholder.tag")}
                className="border-line-1 bg-surface text-ink-1 placeholder:text-ink-3 focus:border-accent min-w-0 flex-1 rounded-full border px-3 py-1.5 text-[12.5px] outline-none"
              />
              <button
                type="button"
                disabled={busy || normalizeTagName(tagDraft).length === 0}
                onClick={commitCustomTag}
                className="border-line-1 bg-surface text-ink-2 inline-flex shrink-0 items-center gap-1 rounded-full border px-3 py-1.5 text-[12px] font-medium disabled:opacity-40"
              >
                <Plus size={13} aria-hidden="true" />
                <span>{t("tags.add")}</span>
              </button>
            </div>
          </div>
        )}

        {/* 底部操作区：可选收入电子书库 / AI 转交 + 取消/唯一主按钮 */}
        <div className="space-y-2 pt-1">
          {bookAttachments.length > 0 && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleImportAsEbook()}
              className="bg-accent-soft text-accent-text border-accent/25 flex w-full items-center justify-center gap-1.5 rounded-full border py-2.5 text-[13.5px] font-semibold transition-opacity active:opacity-80 disabled:opacity-50"
            >
              <BookOpen size={15} aria-hidden="true" />
              <span>{bookText("import.share", { count: bookAttachments.length })}</span>
            </button>
          )}
          {MOBILE_AI_ENABLED && canHandoffAi && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleHandoffAi()}
              className="bg-accent-soft text-accent border-accent/20 flex w-full items-center justify-center gap-1.5 rounded-full border py-2.5 text-[13.5px] font-semibold transition-opacity active:opacity-80 disabled:opacity-50"
            >
              <Sparkles size={15} aria-hidden="true" />
              <span>{aiButtonLabel}</span>
            </button>
          )}

          <div className="flex items-center gap-2.5">
            <button
              type="button"
              disabled={busy}
              onClick={onDismiss}
              className="border-line-1 bg-surface text-ink-2 flex-1 rounded-full border py-2.5 text-[14px] font-semibold transition-opacity active:opacity-80 disabled:opacity-50"
            >
              {t("action.cancel")}
            </button>
            <button
              type="button"
              disabled={!canSave}
              onClick={() => void handleSave()}
              className="bg-accent text-on-accent flex flex-[1.35] items-center justify-center gap-1.5 rounded-full py-2.5 text-[14px] font-semibold transition-opacity active:opacity-85 disabled:opacity-45"
            >
              <Check size={16} strokeWidth={2.25} aria-hidden="true" />
              <span>{saveButtonLabel}</span>
            </button>
          </div>
        </div>
      </div>
    </BottomSheet>
  );
}
