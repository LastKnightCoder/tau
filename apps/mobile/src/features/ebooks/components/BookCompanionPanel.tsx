import { useContentCollabBinding } from "../../collaboration/useContentCollabBinding";
import { getNavigator, usePageInstanceContext } from "../../../router";
import { bookErrorMessage, ebooksT } from "../i18n";
import { useMemoizedFn } from "ahooks";
import { buildBookExcerptNodes, type BookExcerptInput } from "../bookExcerpt";
import { bookCacheKey, AI_CHAT_STORAGE_PREFIX } from "../bookCache";
import type { ContentDetailResponse } from "../../../types";
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { Editor, type EditorRef } from "@tau/editor";
import {
  BookOpen,
  FileText,
  Highlighter,
  Loader2,
  Plus,
  Send,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { cn } from "@tau/ui";
import { Editor as SlateEditor, Transforms } from "slate";
import { useAppContext } from "../../../app/AppContext";
import { EditorKitPending } from "../../../components/EditorKitPending";
import { toast } from "../../../components/toast";
import { MOBILE_AI_ENABLED } from "../../../config/aiFeature";
import { useEditContent } from "../../../hooks/useEditContent";
import useLocalContentDocument, {
  type LocalContentDocument,
} from "../../../hooks/useLocalContentDocument";
import { useMobileContentKit } from "../../../services/editorKit";
import type {
  BookAnnotationRecord,
  BookRelatedDoc,
  UnifiedBookEntry,
} from "../../../services/ebooks";
import { runBookCompanionChat, type BookAiImageInput, type BookChatMessage } from "../ebookAi";
import { buildAnnotationsAiContext } from "../model";
import type { ReaderRightTab } from "../reader/readerPrefs";

export interface BookCompanionHandle {
  flush: () => Promise<boolean>;
}

interface BookCompanionPanelProps {
  book: UnifiedBookEntry;
  currentChapterTitle: string;
  currentCfi?: string;
  currentPage?: number;
  tab: ReaderRightTab;
  question?: { text: string; images?: BookAiImageInput[]; consume: () => void };
  onTabChange: (tab: ReaderRightTab) => void;
  annotations: BookAnnotationRecord[];
  relatedDocs: BookRelatedDoc[];
  activeDoc: BookRelatedDoc | null;
  excerpt?: {
    contentId: number;
    input: BookExcerptInput;
    claimed: boolean;
    finish: (ok: boolean) => void;
  };
  onSelectDoc: (doc: BookRelatedDoc) => void;
  onCreateDoc: (docKind: "article" | "card") => Promise<BookRelatedDoc | null>;
  onJumpToRef?: (target: { cfi?: string; page?: number }) => void;
  aiIncludeAnnotations: boolean;
  onToggleAiAnnotations: () => void;
  showCloseButton?: boolean;
  onClose?: () => void;
}

function loadSavedBookChat(bookKey: string): BookChatMessage[] {
  try {
    const raw = localStorage.getItem(`${AI_CHAT_STORAGE_PREFIX}${bookKey}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as BookChatMessage[]).slice(-40) : [];
  } catch {
    return [];
  }
}

function saveBookChat(bookKey: string, messages: readonly BookChatMessage[]): void {
  try {
    localStorage.setItem(
      `${AI_CHAT_STORAGE_PREFIX}${bookKey}`,
      JSON.stringify(messages.slice(-40))
    );
  } catch {
    // 忽略配额限制
  }
}

const aiPresets = () =>
  [
    ebooksT("reading.connectMarks"),
    ebooksT("reading.answerNotes"),
    ebooksT("reading.quiz"),
  ] as const;

export const BookCompanionPanel = forwardRef<BookCompanionHandle, BookCompanionPanelProps>(
  function BookCompanionPanel(
    {
      book,
      currentChapterTitle,
      currentCfi,
      currentPage,
      tab,
      question,
      onTabChange,
      annotations,
      relatedDocs,
      activeDoc,
      excerpt,
      onSelectDoc,
      onCreateDoc,
      onJumpToRef,
      aiIncludeAnnotations,
      onToggleAiAnnotations,
      showCloseButton = false,
      onClose,
    },
    ref
  ) {
    const app = useAppContext();
    const contentId = activeDoc?.contentId ?? 0;
    const editorRef = useRef<EditorRef | null>(null);
    const localDocRef = useRef<LocalContentDocument | undefined>(undefined);
    const [detail, setDetail] = useState<ContentDetailResponse>();
    const [failed, setFailed] = useState(false);
    const [refreshKey, setRefreshKey] = useState(0);
    const cacheKey = bookCacheKey(book);
    const kit = useMobileContentKit("edit");
    const { phase } = usePageInstanceContext();
    const binding = useContentCollabBinding(contentId, String(refreshKey) + phase);
    const localId = binding.status === "unbound" && contentId > 0 ? contentId : 0;
    const loadFailed =
      failed ||
      !contentId ||
      binding.status === "error" ||
      (detail?.contentId === contentId && !detail.contracts);
    useEffect(() => {
      setFailed(false);
      setDetail(undefined);
    }, [contentId]);

    const {
      content,
      syncVersion,
      saving,
      handleEditorContentChange,
      flushNow,
      handleStateChange,
      acceptInitialized,
    } = useEditContent(localId, {
      refreshKey,
      onLoaded: result => {
        setDetail(result);
        setFailed(false);
      },
      onSaved: setDetail,
      onLoadError: () => setFailed(true),
      beforeSave: async () => {
        await localDocRef.current?.flush();
      },
      checkpoint: () => localDocRef.current?.checkpoint,
      saveMode: localId > 0 ? "direct" : false,
      canWrite: () => localId > 0,
      onSaveError: error => {
        if (String(error).toLowerCase().includes("collab")) setRefreshKey(key => key + 1);
        toast.error(ebooksT("reading.linkedFailed"));
      },
    });

    const localDoc = useLocalContentDocument({
      contentId: localId || undefined,
      retryKey: refreshKey,
      onLoadError: () => setFailed(true),
      content,
      metadata: detail?.contentId === contentId ? detail : undefined,
      version: syncVersion,
      onInitialized: detail => {
        acceptInitialized(detail);
        setDetail(detail);
      },
      onStateChange: handleStateChange,
      canWrite: () => localId > 0,
      onChange: (value, contracts) => {
        handleEditorContentChange(value, contracts);
      },
    });
    localDocRef.current = localDoc;

    // AI 伴读会话状态（按书籍 key 持久化）
    const [messages, setMessages] = useState<BookChatMessage[]>(() =>
      MOBILE_AI_ENABLED ? loadSavedBookChat(cacheKey) : []
    );
    const [aiInput, setAiInput] = useState("");
    const [aiStreaming, setAiStreaming] = useState(false);
    const abortRef = useRef<AbortController | null>(null);

    useEffect(() => {
      if (MOBILE_AI_ENABLED && !aiStreaming) {
        saveBookChat(cacheKey, messages);
      }
    }, [aiStreaming, cacheKey, messages]);

    useEffect(() => {
      return () => abortRef.current?.abort();
    }, []);

    const annotationsContext = useMemo(
      () => (aiIncludeAnnotations ? buildAnnotationsAiContext(annotations) : ""),
      [aiIncludeAnnotations, annotations]
    );

    const sendAiMessage = useMemoizedFn(async (text: string, images?: BookAiImageInput[]) => {
      const prompt = text.trim();
      if (!prompt || aiStreaming) return;
      if (!MOBILE_AI_ENABLED) {
        toast.error(ebooksT("reading.aiUnavailable"));
        return;
      }

      onTabChange("ai");
      const userMsg: BookChatMessage = {
        id: `u-${Date.now()}`,
        role: "user",
        content: prompt,
      };
      const assistantId = `a-${Date.now() + 1}`;
      const thought = aiIncludeAnnotations
        ? ebooksT("reading.usedMarks", { count: annotations.length })
        : ebooksT("reading.usedBook");

      const nextHistory = [...messages, userMsg];
      setMessages([
        ...nextHistory,
        {
          id: assistantId,
          role: "assistant",
          thought,
          content: "",
          refLabel: currentChapterTitle || book.title,
          refCfi: book.kind === "ebook" ? currentCfi : undefined,
          refPage: book.kind === "pdf" ? currentPage : undefined,
        },
      ]);
      setAiInput("");
      setAiStreaming(true);

      const ctrl = new AbortController();
      abortRef.current = ctrl;
      try {
        await runBookCompanionChat({
          setting: app.syncSettings.safeSetting,
          bookTitle: book.title,
          chapterTitle: currentChapterTitle,
          annotationsContext,
          images,
          history: nextHistory.map(m => ({ role: m.role, content: m.content })),
          signal: ctrl.signal,
          onDelta: chunk => {
            setMessages(prev =>
              prev.map(m => (m.id === assistantId ? { ...m, content: chunk } : m))
            );
          },
        });
      } catch (err) {
        if (!ctrl.signal.aborted) {
          const msg = bookErrorMessage(err, ebooksT("reading.replyFailed"));
          setMessages(prev =>
            prev.map(m =>
              m.id === assistantId
                ? { ...m, content: ebooksT("reading.requestFailed", { error: msg }) }
                : m
            )
          );
        }
      } finally {
        if (abortRef.current === ctrl) {
          setAiStreaming(false);
          abortRef.current = null;
        }
      }
    });

    const flush = async () => {
      if (!localId) return true;
      await localDocRef.current?.flush();
      return flushNow();
    };
    useEffect(() => {
      if (
        !excerpt ||
        excerpt.claimed ||
        (MOBILE_AI_ENABLED && tab !== "note") ||
        excerpt.contentId !== contentId
      )
        return;
      if (loadFailed || binding.status === "bound" || (localDoc?.checkpoint && localDoc.readonly)) {
        excerpt.finish(false);
        return;
      }
      const slate = editorRef.current?.getEditor?.() as SlateEditor | undefined;
      if (!localId || !localDoc?.checkpoint || localDoc.readonly) return;
      if (!kit) {
        excerpt.finish(false);
        return;
      }
      if (!slate) {
        excerpt.finish(false);
        return;
      }
      excerpt.claimed = true;
      void (async () => {
        Transforms.insertNodes(slate, buildBookExcerptNodes(book, excerpt.input), {
          at: [slate.children.length],
        });
        await Promise.resolve();
        await localDoc.flush();
        if (localDocRef.current !== localDoc) return false;
        return flushNow();
      })().then(excerpt.finish, () => excerpt.finish(false));
    }, [
      book,
      contentId,
      excerpt,
      loadFailed,
      binding.status,
      localId,
      flushNow,
      kit,
      localDoc,
      tab,
    ]);

    const consumed = useRef<typeof question>(undefined);
    useEffect(() => {
      if (
        !MOBILE_AI_ENABLED ||
        !question ||
        consumed.current === question ||
        tab !== "ai" ||
        aiStreaming
      )
        return;
      consumed.current = question;
      question.consume();
      void sendAiMessage(question.text, question.images);
    }, [question, tab, aiStreaming, sendAiMessage]);

    useImperativeHandle(ref, () => ({ flush }));

    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="border-line-2 flex h-11 shrink-0 items-center gap-1 border-b px-2.5">
          <button
            type="button"
            onClick={() => onTabChange("note")}
            className={cn(
              "inline-flex h-8 shrink-0 items-center gap-1 rounded-[9px] px-2.5 text-[12.5px] font-semibold whitespace-nowrap transition-colors",
              tab === "note" ? "bg-accent-soft text-accent-text" : "text-ink-2 hover:bg-hover"
            )}
          >
            <FileText size={14} />
            <span>{ebooksT("reading.linkedNote")}</span>
          </button>
          {MOBILE_AI_ENABLED && (
            <button
              type="button"
              onClick={() => onTabChange("ai")}
              className={cn(
                "inline-flex h-8 shrink-0 items-center gap-1 rounded-[9px] px-2.5 text-[12.5px] font-semibold whitespace-nowrap transition-colors",
                tab === "ai" ? "bg-accent-soft text-accent-text" : "text-ink-2 hover:bg-hover"
              )}
            >
              <Sparkles size={14} />
              <span>{ebooksT("reading.assistant")}</span>
            </button>
          )}
          {showCloseButton && onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label={ebooksT("reading.collapseRight")}
              className="text-ink-2 hover:bg-hover ml-auto grid h-7 w-7 shrink-0 place-items-center rounded-lg"
            >
              <X size={15} />
            </button>
          )}
        </div>

        {!MOBILE_AI_ENABLED || tab === "note" ? (
          <div className="flex min-h-0 flex-1 flex-col px-3.5 py-3">
            {activeDoc ? (
              <>
                <div className="border-line-2 mb-2.5 flex items-center justify-between gap-2 border-b pb-2">
                  <div className="min-w-0 flex-1">
                    {relatedDocs.length > 1 ? (
                      <select
                        value={`${activeDoc.kind}:${activeDoc.id}`}
                        onChange={e => {
                          const found = relatedDocs.find(
                            d => `${d.kind}:${d.id}` === e.target.value
                          );
                          if (found) onSelectDoc(found);
                        }}
                        className="text-ink-1 w-full truncate bg-transparent text-[14.5px] font-bold outline-none"
                      >
                        {relatedDocs.map(doc => (
                          <option key={`${doc.kind}:${doc.id}`} value={`${doc.kind}:${doc.id}`}>
                            {doc.title}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <div className="text-ink-1 truncate text-[14.5px] font-bold">
                        {activeDoc.title}
                      </div>
                    )}
                    <div className="text-ink-3 text-[11px]">
                      {saving ? ebooksT("reading.saving") : ebooksT("reading.autoSave")}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void onCreateDoc("article")}
                    aria-label={ebooksT("reading.newNote")}
                    className="text-ink-2 hover:bg-hover grid h-7 w-7 shrink-0 place-items-center rounded-lg"
                  >
                    <Plus size={16} />
                  </button>
                </div>

                <div className="min-h-0 flex-1 overflow-y-auto">
                  {binding.status === "bound" ? (
                    <button
                      type="button"
                      onClick={() =>
                        activeDoc.kind === "card"
                          ? getNavigator().push("contentDetail", { cardId: activeDoc.id })
                          : getNavigator().push("articleEditor", { articleId: activeDoc.id })
                      }
                    >
                      {ebooksT("note.openShared")}
                    </button>
                  ) : loadFailed ? (
                    <button
                      onClick={() => {
                        setFailed(false);
                        setRefreshKey(v => v + 1);
                      }}
                    >
                      {ebooksT("reading.reload")}
                    </button>
                  ) : localId && kit && localDoc?.checkpoint ? (
                    <Editor
                      key={contentId}
                      kit={kit}
                      ref={editorRef}
                      document={localDoc}
                      className="mobile-card-editor-content min-h-[260px]"
                      readonly={Boolean(localDoc.readonly)}
                    />
                  ) : (
                    <EditorKitPending />
                  )}
                </div>
              </>
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 text-center">
                <div className="text-ink-2 text-[13.5px] font-semibold">
                  {ebooksT("reading.noLinked")}
                </div>
                <p className="text-ink-3 max-w-[240px] text-[12px] leading-relaxed">
                  {ebooksT("reading.createHint")}
                </p>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => void onCreateDoc("article")}
                    className="bg-accent text-ink-inverse h-9 rounded-xl px-4 text-[13px] font-bold"
                  >
                    {ebooksT("reading.newNote")}
                  </button>
                  <button
                    type="button"
                    onClick={() => void onCreateDoc("card")}
                    className="border-line-1 bg-surface text-ink-1 h-9 rounded-xl border px-3.5 text-[13px] font-semibold"
                  >
                    {ebooksT("reading.newCard")}
                  </button>
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col gap-2.5 px-3.5 py-3">
            <div className="border-line-1 bg-surface flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-[12px]">
              <span className="text-ink-2 inline-flex items-center gap-1.5">
                <Highlighter size={14} />
                <span>{ebooksT("reading.includeMine", { count: annotations.length })}</span>
              </span>
              <div className="flex items-center gap-1.5">
                {messages.length > 0 && !aiStreaming && (
                  <button
                    type="button"
                    onClick={() => {
                      setMessages([]);
                      saveBookChat(cacheKey, []);
                    }}
                    aria-label={ebooksT("reading.clearChat")}
                    className="text-ink-3 hover:text-danger grid h-6 w-6 place-items-center rounded-md"
                  >
                    <Trash2 size={13} />
                  </button>
                )}
                <button
                  type="button"
                  onClick={onToggleAiAnnotations}
                  className={cn(
                    "rounded-full px-2.5 py-0.5 text-[11.5px] font-semibold transition-colors",
                    aiIncludeAnnotations ? "bg-accent-soft text-accent-text" : "bg-hover text-ink-3"
                  )}
                >
                  {aiIncludeAnnotations ? ebooksT("reading.on") : ebooksT("reading.off")}
                </button>
              </div>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {aiPresets().map(q => (
                <button
                  key={q}
                  type="button"
                  disabled={aiStreaming}
                  onClick={() => void sendAiMessage(q)}
                  className="border-line-1 bg-surface text-ink-2 hover:bg-hover rounded-full border px-2.5 py-1 text-[11.5px] font-medium disabled:opacity-50"
                >
                  {q}
                </button>
              ))}
            </div>

            <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto py-1">
              {messages.length === 0 ? (
                <div className="text-ink-3 py-10 text-center text-[12.5px]">
                  {ebooksT("reading.bookPrompt", { title: book.title })}
                </div>
              ) : (
                messages.map(m => (
                  <div
                    key={m.id}
                    className={cn(
                      "rounded-2xl px-3 py-2.5 text-[13px] leading-relaxed",
                      m.role === "user"
                        ? "bg-accent-soft text-ink-1 ml-auto max-w-[88%]"
                        : "border-line-1 bg-surface text-ink-1 space-y-1.5 border"
                    )}
                  >
                    {m.thought && (
                      <div className="text-ink-3 flex items-center gap-1 text-[11px]">
                        <Sparkles size={11} />
                        <span>{m.thought}</span>
                      </div>
                    )}
                    <div className="whitespace-pre-wrap">
                      {m.content || ebooksT("reading.thinking")}
                    </div>
                    {m.role === "assistant" &&
                      m.refLabel &&
                      (m.refCfi || m.refPage) &&
                      onJumpToRef && (
                        <button
                          type="button"
                          onClick={() => onJumpToRef({ cfi: m.refCfi, page: m.refPage })}
                          className="bg-accent-soft text-accent-text inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-semibold"
                        >
                          <BookOpen size={11} />
                          <span className="truncate">
                            {ebooksT("reading.citation")}
                            {m.refLabel}
                          </span>
                        </button>
                      )}
                  </div>
                ))
              )}
            </div>

            <div className="border-line-2 flex items-center gap-2 border-t pt-2.5">
              <input
                type="text"
                value={aiInput}
                onChange={e => setAiInput(e.target.value)}
                onKeyDown={e => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void sendAiMessage(aiInput);
                  }
                }}
                placeholder={ebooksT("reading.question")}
                className="border-line-1 bg-surface text-ink-1 focus:border-accent h-9 min-w-0 flex-1 rounded-xl border px-3 text-[13px] outline-none"
              />
              <button
                type="button"
                disabled={aiStreaming || !aiInput.trim()}
                onClick={() => void sendAiMessage(aiInput)}
                className="bg-accent text-ink-inverse grid h-9 w-9 shrink-0 place-items-center rounded-xl disabled:opacity-40"
              >
                {aiStreaming ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />}
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }
);
