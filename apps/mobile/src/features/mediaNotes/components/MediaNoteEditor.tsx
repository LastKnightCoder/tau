import { mediaT } from "../i18n";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Editor as SlateEditor } from "slate";
import { Editor, type EditorRef } from "@tau/editor";
import {
  Bold,
  Camera,
  Check,
  ChevronDown,
  Clock,
  Heading2,
  Keyboard,
  Plus,
  Quote,
  Trash2,
} from "lucide-react";
import type { ContentDetailResponse } from "../../../types";
import type { MediaNoteKind, MediaNoteTabItem } from "../../../services/mediaNotes";
import { useEditContent } from "../../../hooks/useEditContent";
import useLocalContentDocument, {
  type LocalContentDocument,
} from "../../../hooks/useLocalContentDocument";
import { useMobileContentKit } from "../../../services/editorKit";
import { EditorKitPending } from "../../../components/EditorKitPending";
import { useKeyboardViewport } from "../../../components/KeyboardViewportProvider";
import BottomSheet from "../../../components/BottomSheet";
import MobileConfirmDialog from "../../../components/MobileConfirmDialog";
import { toast } from "../../../components/toast";
import {
  extractNoteTimestampSeconds,
  formatTimestampSec,
  insertMobileHeading,
  insertMobileTranscriptQuote,
  insertMobileVideoScreenshot,
  insertMobileVideoTimestamp,
  insertMobileWikiLinkTrigger,
  toggleMobileBold,
} from "../editor/videoRefExtensions";

export interface MediaNoteEditorHandle {
  insertTimestamp: (timeSec: number) => void;
  insertQuote: (text: string, timeSec: number) => void;
  insertScreenshot: (url: string, timeSec: number) => void;
  openNoteManager: () => void;
  createNote: () => void;
  ready: () => boolean;
  flush: () => Promise<boolean>;
}

interface MediaNoteEditorProps {
  kind: MediaNoteKind;
  stamp?: {
    source: import("@tau/db-schema/content-identities").ContentEntityReference;
    origin: { title: string; url?: string };
  };
  onReady: (contentId: number) => void;
  noteItems: MediaNoteTabItem[];
  activeTabId: number;
  onSelectTab: (itemId: number) => void;
  onCreateTab: () => Promise<void>;
  onRenameTab: (itemId: number, title: string) => Promise<void>;
  onDeleteTab: (itemId: number) => Promise<void>;
  getCurrentTimeSec: () => number;
  currentTimeSec: number;
  canCaptureScreenshot?: boolean;
  onRequestScreenshot?: () => Promise<string | null>;
  hasTranscript?: boolean;
  onOpenTranscript?: () => void;
  isWideTwoCol?: boolean;
  hideHeader?: boolean;
  onSavingChange?: (saving: boolean) => void;
  onTitleDraftChange?: (draft: Pick<MediaNoteTabItem, "id" | "title"> | undefined) => void;
  onNoteMarkersChange?: (markerSeconds: number[]) => void;
}

export const MediaNoteEditor = forwardRef<MediaNoteEditorHandle, MediaNoteEditorProps>(
  function MediaNoteEditor(props, ref) {
    const {
      kind,
      stamp,
      noteItems,
      activeTabId,
      onSelectTab,
      onCreateTab,
      onRenameTab,
      onDeleteTab,
      getCurrentTimeSec,
      currentTimeSec,
      canCaptureScreenshot = false,
      onRequestScreenshot,
      hasTranscript = false,
      onOpenTranscript,
      isWideTwoCol = false,
      hideHeader = false,
      onSavingChange,
      onTitleDraftChange,
      onNoteMarkersChange,
    } = props;

    const activeTab = useMemo(
      () => noteItems.find(item => item.id === activeTabId) ?? noteItems[0],
      [noteItems, activeTabId]
    );
    const contentId = activeTab?.contentId ?? 0;

    const editorRef = useRef<EditorRef | null>(null);
    const localDocumentRef = useRef<LocalContentDocument | undefined>(undefined);
    const [detail, setDetail] = useState<ContentDetailResponse | null>(null);
    const [capturing, setCapturing] = useState(false);
    const [creating, setCreating] = useState(false);
    const [deleting, setDeleting] = useState(false);
    const [noteManagerOpen, setNoteManagerOpen] = useState(false);
    const [pendingDelete, setPendingDelete] = useState<{ id: number; label: string } | null>(null);
    const [titleDraft, setTitleDraft] = useState<Pick<MediaNoteTabItem, "id" | "title">>();
    const titleWrite = useRef<{ draft: typeof titleDraft; result: Promise<boolean> } | null>(null);

    const keyboard = useKeyboardViewport();
    const kit = useMobileContentKit("edit");

    const {
      content,
      syncVersion,
      saving,
      handleEditorContentChange,
      flushNow,
      handleStateChange,
      acceptInitialized,
    } = useEditContent(contentId, {
      beforeSave: async () => {
        await localDocumentRef.current?.flush();
      },
      checkpoint: () => localDocumentRef.current?.checkpoint,
      saveMode: contentId > 0 ? "direct" : false,
      canWrite: () => contentId > 0,
      onLoaded: result => {
        setDetail(result);
      },
      onLoadError: () => {
        toast({ type: "error", text: mediaT("note.loadFailed") });
      },
      onSaved: saved => {
        setDetail(prev => ({
          ...(prev ?? saved),
          updateTime: saved.updateTime,
          count: saved.count,
          content: saved.content,
          librarySourceId: saved.librarySourceId,
          contracts: saved.contracts,
          revision: saved.revision,
          documentId: saved.documentId,
          stateHash: saved.stateHash,
          stateIntent: saved.stateIntent,
          documentTitle: saved.documentTitle,
        }));
      },
      onSaveError: () => {
        toast({ type: "error", text: mediaT("note.saveFailed") });
      },
    });

    useEffect(() => {
      setDetail(prev => (prev && prev.contentId === contentId ? prev : null));
    }, [contentId]);

    const onSavingChangeRef = useRef(onSavingChange);
    onSavingChangeRef.current = onSavingChange;
    useEffect(() => {
      onSavingChangeRef.current?.(saving);
    }, [saving]);

    const onTitleDraftChangeRef = useRef(onTitleDraftChange);
    onTitleDraftChangeRef.current = onTitleDraftChange;
    useEffect(() => {
      onTitleDraftChangeRef.current?.(titleDraft);
    }, [titleDraft]);

    const onNoteMarkersChangeRef = useRef(onNoteMarkersChange);
    onNoteMarkersChangeRef.current = onNoteMarkersChange;

    useEffect(() => {
      onNoteMarkersChangeRef.current?.(extractNoteTimestampSeconds(content));
    }, [content]);

    // 切换或新建笔记时，等当前正文的元数据返回后再打开文档。
    const currentDetail = detail?.contentId === contentId ? detail : undefined;
    const localDocument = useLocalContentDocument({
      contentId: currentDetail?.contentId,
      content,
      metadata: currentDetail,
      version: syncVersion,
      onInitialized: acceptInitialized,
      onStateChange: handleStateChange,
      canWrite: () => contentId > 0,
      onChange: (value, contracts) => {
        handleEditorContentChange(value, contracts);
        onNoteMarkersChangeRef.current?.(extractNoteTimestampSeconds(value));
      },
    });
    localDocumentRef.current = localDocument;

    const saveTitle = useCallback(() => {
      const draft = titleDraft;
      const pending = titleWrite.current;
      if (!draft) return Promise.resolve(true);
      // 点击页签会先触发失焦，切换时等待同一笔写入，连续改名按输入顺序提交。
      if (pending?.draft === draft) return pending.result;
      const result = (async () => {
        if (pending) await pending.result;
        try {
          await onRenameTab(draft.id, draft.title.trim());
          setTitleDraft(current => (current === draft ? undefined : current));
          return true;
        } catch {
          toast({ type: "error", text: mediaT("note.retry") });
          return false;
        } finally {
          if (titleWrite.current?.draft === draft) titleWrite.current = null;
        }
      })();
      titleWrite.current = { draft, result };
      return result;
    }, [onRenameTab, titleDraft]);

    const switching = useRef(false);
    const flush = useCallback(async () => {
      if (switching.current) return false;
      switching.current = true;
      try {
        if (!(await saveTitle())) return false;
        await localDocumentRef.current?.flush();
        if (await flushNow()) return true;
      } catch {
        // 正文会话保留原稿，允许再次提交。
      } finally {
        switching.current = false;
      }
      toast({ type: "error", text: mediaT("note.retry") });
      return false;
    }, [flushNow, saveTitle]);

    const getSlate = useCallback(() => {
      if (localDocumentRef.current?.readonly) return;
      return editorRef.current?.getEditor() as SlateEditor | undefined;
    }, []);

    const createTab = useCallback(async () => {
      if (creating || switching.current) return;
      setCreating(true);
      try {
        if (!(await flush())) return;
        switching.current = true;
        await onCreateTab();
        setNoteManagerOpen(false);
      } catch {
        toast({ type: "error", text: mediaT("save.failed") });
      } finally {
        switching.current = false;
        setCreating(false);
      }
    }, [creating, flush, onCreateTab]);

    const deleteTab = async () => {
      const target = pendingDelete;
      if (!target || deleting || switching.current) return;
      setDeleting(true);
      try {
        if (!(await flush())) return;
        switching.current = true;
        await onDeleteTab(target.id);
      } catch {
        toast({ type: "error", text: mediaT("delete.failed") });
      } finally {
        switching.current = false;
        setPendingDelete(null);
        setDeleting(false);
      }
    };

    useImperativeHandle(
      ref,
      () => ({
        insertTimestamp: (timeSec: number) => {
          const slate = getSlate();
          if (!slate || !stamp) return;
          insertMobileVideoTimestamp(slate, timeSec, stamp);
        },
        insertQuote: (text: string, timeSec: number) => {
          const slate = getSlate();
          if (!slate || !stamp) return;
          insertMobileTranscriptQuote(slate, text, timeSec, stamp);
        },
        insertScreenshot: (url: string, timeSec: number) => {
          const slate = getSlate();
          if (!slate || !stamp) return;
          insertMobileVideoScreenshot(slate, url, timeSec, stamp);
        },
        openNoteManager: () => setNoteManagerOpen(true),
        createNote: () => {
          void createTab();
        },
        ready: () => Boolean(stamp && getSlate()),
        flush,
      }),
      [createTab, flush, getSlate, stamp]
    );

    useEffect(() => {
      if (kit && localDocument && stamp && getSlate()) props.onReady(contentId);
    }, [kit, localDocument, stamp, contentId, getSlate, props.onReady]);

    const handleSwitchTab = async (itemId: number) => {
      if (itemId === activeTab?.id) {
        setNoteManagerOpen(false);
        return;
      }
      if (await flush()) {
        onSelectTab(itemId);
        setNoteManagerOpen(false);
      }
    };

    const handleInsertCurrentTimestamp = () => {
      const slate = getSlate();
      if (!slate || !stamp) return;
      insertMobileVideoTimestamp(slate, getCurrentTimeSec(), stamp);
    };

    const handleCaptureScreenshot = async () => {
      if (!onRequestScreenshot || capturing) return;
      const slate = getSlate();
      if (!slate || !stamp) return;
      const time = getCurrentTimeSec();
      const session = localDocumentRef.current;
      setCapturing(true);
      try {
        const url = await onRequestScreenshot();
        if (url && session === localDocumentRef.current && slate === getSlate()) {
          insertMobileVideoScreenshot(slate, url, time, stamp);
        }
      } finally {
        setCapturing(false);
      }
    };

    const handleInsertHeading = () => {
      const slate = getSlate();
      if (!slate) return;
      insertMobileHeading(slate);
    };

    const dismissKeyboard = () => {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
    };

    if (!activeTab) {
      return (
        <div className="flex min-h-0 flex-1 items-center justify-center">
          <button
            type="button"
            disabled={creating}
            onClick={() => void createTab()}
            className="bg-accent text-ink-inverse text-tau-meta inline-flex items-center gap-1.5 rounded-full px-5 py-2.5 font-semibold"
          >
            <Plus size={16} />
            {mediaT("note.new")}
          </button>
        </div>
      );
    }

    const title = titleDraft?.id === activeTab.id ? titleDraft.title : activeTab.title;
    const activeIndex = Math.max(
      0,
      noteItems.findIndex(item => item.id === activeTab.id)
    );
    const tabLabel = (item: MediaNoteTabItem, index: number) =>
      (item.id === activeTab.id ? title.trim() : item.title) ||
      mediaT("note.number", { number: index + 1 });

    return (
      <div className="bg-surface flex min-h-0 flex-1 flex-col">
        {!hideHeader && (
          <div className="bg-surface flex h-[42px] shrink-0 items-center justify-between gap-2 px-3.5 pt-1.5 pb-0.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <button
                type="button"
                aria-label={mediaT("note.manage")}
                onClick={() => setNoteManagerOpen(true)}
                className="text-ink-1 hover:bg-hover active:bg-press inline-flex h-[30px] max-w-[240px] min-w-0 items-center gap-1 rounded-lg px-1.5 font-bold transition-colors"
              >
                <span className="truncate text-[14px]">{tabLabel(activeTab, activeIndex)}</span>
                {noteItems.length > 1 && (
                  <span className="bg-hover text-ink-3 inline-flex h-[18px] shrink-0 items-center rounded-full px-1.5 font-mono text-[11px] font-semibold tabular-nums">
                    {activeIndex + 1}/{noteItems.length}
                  </span>
                )}
                <ChevronDown size={14} className="shrink-0 opacity-70" />
              </button>
              {saving && (
                <span className="text-ink-3 shrink-0 text-[11px]">{mediaT("meta.saving")}</span>
              )}
            </div>
            <button
              type="button"
              disabled={creating}
              onClick={() => void createTab()}
              className="text-ink-2 hover:bg-hover active:bg-press inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2.5 text-[12px] font-medium transition-colors disabled:opacity-50"
            >
              <Plus size={13} />
              <span>{mediaT("note.new")}</span>
            </button>
          </div>
        )}

        <div
          key={activeTab.id}
          className={`min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-6 ${
            hideHeader ? "pt-2" : "pt-2.5"
          }`}
          data-allow-touchmove="true"
        >
          <input
            type="text"
            value={title}
            aria-label={mediaT("tab.name")}
            placeholder={mediaT("note.untitled")}
            onChange={event => {
              const next = event.target.value;
              setTitleDraft(
                next === activeTab.title && !titleWrite.current
                  ? undefined
                  : { id: activeTab.id, title: next }
              );
            }}
            onBlur={() => void saveTitle()}
            onKeyDown={event => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              editorRef.current?.focus();
            }}
            className="mobile-reading-font text-tau-title-lg text-ink-1 placeholder:text-ink-3 caret-accent mb-3 w-full border-none bg-transparent p-0 font-semibold outline-none"
          />
          {kit && localDocument ? (
            <Editor
              kit={kit}
              ref={editorRef}
              document={localDocument}
              className="mobile-card-editor-content min-h-[260px]"
              readonly={Boolean(localDocument.readonly)}
            />
          ) : (
            <EditorKitPending />
          )}
        </div>

        <div
          className="border-line-2 bg-surface flex shrink-0 items-center gap-1.5 overflow-x-auto border-t px-3 py-2"
          data-mobile-editor-toolbar="true"
          style={{
            paddingBottom: keyboard.isKeyboardVisible
              ? "8px"
              : "max(8px, var(--mobile-screen-safe-bottom))",
          }}
        >
          <button
            type="button"
            onMouseDown={e => e.preventDefault()}
            disabled={!stamp || !localDocument}
            onClick={handleInsertCurrentTimestamp}
            className="bg-accent-soft text-accent-text active:bg-press inline-flex h-8 shrink-0 items-center gap-1 rounded-full px-3 text-[12.5px] font-semibold tabular-nums"
          >
            <Clock size={13} strokeWidth={2.2} />
            <span>
              {mediaT("stamp")} {formatTimestampSec(currentTimeSec)}
            </span>
          </button>

          {kind === "video" && canCaptureScreenshot && onRequestScreenshot && (
            <button
              type="button"
              disabled={capturing || !stamp || !localDocument}
              onMouseDown={e => e.preventDefault()}
              onClick={() => void handleCaptureScreenshot()}
              className="bg-hover text-ink-1 active:bg-press inline-flex h-8 shrink-0 items-center gap-1 rounded-full px-3 text-[12.5px] font-medium disabled:opacity-50"
            >
              <Camera size={13} strokeWidth={2.1} />
              <span>{capturing ? mediaT("capture.busy") : mediaT("capture")}</span>
            </button>
          )}

          {hasTranscript && !isWideTwoCol && onOpenTranscript && (
            <button
              type="button"
              onMouseDown={e => e.preventDefault()}
              onClick={onOpenTranscript}
              className="bg-hover text-ink-1 active:bg-press inline-flex h-8 shrink-0 items-center gap-1 rounded-full px-2.5 text-[12.5px] font-medium"
            >
              <Quote size={12} strokeWidth={2.2} />
              <span>{mediaT("quote.action")}</span>
            </button>
          )}

          <button
            type="button"
            onMouseDown={e => e.preventDefault()}
            onClick={handleInsertHeading}
            className="bg-hover text-ink-2 active:bg-press grid h-8 w-8 shrink-0 place-items-center rounded-full"
            aria-label={mediaT("heading")}
          >
            <Heading2 size={15} />
          </button>

          <button
            type="button"
            onMouseDown={e => e.preventDefault()}
            onClick={() => {
              const slate = getSlate();
              if (slate) toggleMobileBold(slate);
            }}
            className="bg-hover text-ink-2 active:bg-press grid h-8 w-8 shrink-0 place-items-center rounded-full"
            aria-label={mediaT("bold")}
          >
            <Bold size={14} strokeWidth={2.4} />
          </button>

          <button
            type="button"
            onMouseDown={e => e.preventDefault()}
            onClick={() => {
              const slate = getSlate();
              if (slate) insertMobileWikiLinkTrigger(slate);
            }}
            className="bg-hover text-ink-2 active:bg-press grid h-8 min-w-8 shrink-0 place-items-center rounded-full px-2 font-mono text-[12px] font-bold"
            aria-label={mediaT("link")}
          >
            [[
          </button>

          {keyboard.isKeyboardVisible && (
            <button
              type="button"
              onMouseDown={e => e.preventDefault()}
              onClick={dismissKeyboard}
              className="text-ink-2 active:bg-press ml-auto grid h-8 w-8 shrink-0 place-items-center rounded-full"
              aria-label={mediaT("keyboard")}
            >
              <Keyboard size={16} />
            </button>
          )}
        </div>

        <BottomSheet
          open={noteManagerOpen}
          title={`${mediaT("notes")} (${noteItems.length})`}
          dismissible={!creating}
          onClose={() => setNoteManagerOpen(false)}
        >
          <div className="space-y-3">
            <div className="space-y-1">
              {noteItems.map((item, index) => {
                const active = item.id === activeTab.id;
                const label = tabLabel(item, index);
                return (
                  <div
                    key={item.id}
                    className={`flex items-center gap-1.5 rounded-xl px-2 py-1 transition-colors ${
                      active ? "bg-accent-soft" : "hover:bg-hover"
                    }`}
                  >
                    <button
                      type="button"
                      aria-pressed={active}
                      onClick={() => void handleSwitchTab(item.id)}
                      className="flex min-w-0 flex-1 items-center gap-2 py-2 pl-1.5 text-left"
                    >
                      <span
                        className={`min-w-0 flex-1 truncate text-[14px] ${
                          active ? "text-accent-text font-semibold" : "text-ink-1 font-medium"
                        }`}
                      >
                        {label}
                      </span>
                      {active && <Check size={15} className="text-accent-text shrink-0" />}
                    </button>
                    <button
                      type="button"
                      aria-label={mediaT("note.delete")}
                      disabled={creating}
                      onClick={() => {
                        setNoteManagerOpen(false);
                        setPendingDelete({ id: item.id, label });
                      }}
                      className="text-ink-3 hover:text-danger active:bg-press grid h-10 w-10 shrink-0 place-items-center rounded-lg transition-colors"
                    >
                      <Trash2 size={16} />
                    </button>
                  </div>
                );
              })}
            </div>

            <button
              type="button"
              disabled={creating}
              onClick={() => void createTab()}
              className="bg-accent-soft text-accent-text active:bg-press flex w-full items-center justify-center gap-1.5 rounded-xl py-2.5 text-[13.5px] font-semibold transition-colors disabled:opacity-50"
            >
              <Plus size={15} />
              <span>{mediaT("note.new")}</span>
            </button>
          </div>
        </BottomSheet>

        <MobileConfirmDialog
          open={pendingDelete !== null}
          title={mediaT("note.deleteConfirm", {
            title: pendingDelete?.label ?? "",
          })}
          danger
          loading={deleting}
          confirmText={deleting ? mediaT("deleting") : mediaT("delete")}
          onConfirm={() => void deleteTab()}
          onCancel={() => setPendingDelete(null)}
        />
      </div>
    );
  }
);
