import { useContentCollabBinding } from "../../collaboration/useContentCollabBinding";
import { getNavigator, usePageInstanceContext } from "../../../router";
import { ebooksT } from "../i18n";
import { buildBookExcerptNodes, type BookExcerptInput } from "../bookExcerpt";
import type { ContentDetailResponse } from "../../../types";
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  type ReactNode,
  useRef,
  useState,
} from "react";
import { Editor, type EditorRef } from "@tau/editor";
import { FileText, Plus, Sparkles, X } from "lucide-react";
import { cn } from "@tau/ui";
import { Editor as SlateEditor, Transforms } from "slate";
import { EditorKitPending } from "../../../components/EditorKitPending";
import { useKeyboardViewport } from "../../../components/KeyboardViewportProvider";
import { toast } from "../../../components/toast";
import { MOBILE_AI_ENABLED } from "../../../config/aiFeature";
import { useEditContent } from "../../../hooks/useEditContent";
import useLocalContentDocument, {
  type LocalContentDocument,
} from "../../../hooks/useLocalContentDocument";
import { useMobileContentKit } from "../../../services/editorKit";
import type { BookRelatedDoc, UnifiedBookEntry } from "../../../services/ebooks";
import type { ReaderRightTab } from "../reader/readerPrefs";

export interface BookCompanionHandle {
  flush: () => Promise<boolean>;
}

interface BookCompanionPanelProps {
  book: UnifiedBookEntry;
  chat?: ReactNode;
  tab: ReaderRightTab;
  onTabChange: (tab: ReaderRightTab) => void;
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
  showCloseButton?: boolean;
  onClose?: () => void;
}

export const BookCompanionPanel = forwardRef<BookCompanionHandle, BookCompanionPanelProps>(
  function BookCompanionPanel(
    {
      book,
      chat,
      tab,
      onTabChange,
      relatedDocs,
      activeDoc,
      excerpt,
      onSelectDoc,
      onCreateDoc,
      showCloseButton = false,
      onClose,
    },
    ref
  ) {
    const keyboard = useKeyboardViewport();
    const chatOpen = MOBILE_AI_ENABLED && tab === "ai";
    const contentId = activeDoc?.contentId ?? 0;
    const editorRef = useRef<EditorRef | null>(null);
    const localDocRef = useRef<LocalContentDocument | undefined>(undefined);
    const [detail, setDetail] = useState<ContentDetailResponse>();
    const [failed, setFailed] = useState(false);
    const [refreshKey, setRefreshKey] = useState(0);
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

    useImperativeHandle(ref, () => ({ flush }));

    return (
      <div
        role="region"
        aria-label={chatOpen ? ebooksT("reading.chat") : ebooksT("reading.linkedNotes")}
        className="[container-type:size] flex h-full min-h-0 flex-col"
      >
        <div
          className={cn(
            "border-line-2 flex h-11 shrink-0 items-center gap-1 border-b px-2.5",
            chatOpen && keyboard.isKeyboardVisible && "[@container(max-height:9rem)]:hidden"
          )}
        >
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

        {chatOpen ? (
          chat
        ) : (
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
              <div className="flex min-h-0 flex-1 flex-col items-center justify-center-safe gap-3 overflow-y-auto text-center">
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
        )}
      </div>
    );
  }
);
