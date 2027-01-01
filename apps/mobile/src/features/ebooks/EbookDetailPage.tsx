import { ReaderRequest } from "./reader/request";
import { copyReaderText, copyReaderImage } from "./bookClipboard";
import { bookErrorMessage, ebooksT } from "./i18n";
import { DocumentIntent } from "./documentIntent";
import { useLockFn, useMemoizedFn } from "ahooks";
import { useBackHandler, usePageGuard, usePageLifecycle } from "../../router";
import { prepareTxtResplit } from "@tau/epub-engine/resplit";
import {
  captureContentWriteContext,
  assertContentWriteContext,
} from "../../services/content-write-context";
import { refreshPenAfterTransition } from "../../services/pen-surface";
import { useLinkedChatState } from "../../hooks/useLinkedChatState";
import { bookChatSource, type ReadingPosition } from "./bookChatSource";
import type { PdfToolbarPosition } from "./reader/PdfTouchSelection";
import { bookCacheKey } from "./bookCache";
import {
  listBookAnnotations,
  listBookBookmarks,
  recordBookProgress,
  type BookProgressPayload,
} from "../../services/ebooks";
import { stylePdfMarkup } from "./reader/pdfAnnotationAdapter";
import { usePageInstanceContext } from "../../router/pageLifecycle";
import { useQueryClient } from "@tanstack/react-query";
import { refreshBookQueries, ebooksQueryKeys } from "./queries";
import { Activity, lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import {
  Bookmark,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Copy,
  Crop,
  PenTool,
  Download,
  FileText,
  Highlighter,
  Info,
  List,
  Loader2,
  MoreHorizontal,
  PanelLeft,
  Pin,
  RotateCw,
  Scissors,
  Search,
  Sparkles,
  Type,
  Undo2,
  X,
  ZoomIn,
} from "lucide-react";
import type { EbookFootnoteContent, EbookPageTheme } from "@tau/epub-engine";
import {
  parseEbookParseOptionsJson,
  serializeEbookParseOptions,
  type TxtParseOptions,
} from "@tau/epub-engine/txt";
import { cn } from "@tau/ui";
import { useAppContext } from "../../app/AppContext";
import BottomSheet from "../../components/BottomSheet";
import { useKeyboardViewport } from "../../components/KeyboardViewportProvider";
import { PageHeader, PageHeaderButton } from "../../components/PageHeader";
import { toast } from "../../components/toast";
import { MOBILE_AI_ENABLED } from "../../config/aiFeature";
import { useWindowClass } from "../../router/windowClass";
import {
  loadBookSource,
  type BookSource,
  uploadBookBinary,
  type BookAnnotationRecord,
  type BookHighlightColor,
  type BookKind,
  type BookMarkupStyle,
  type BookRelatedDoc,
} from "../../services/ebooks";
import { AdaptiveDrawerSheet } from "../mediaNotes/components/AdaptiveDrawerSheet";
import { BookCompanionPanel, type BookCompanionHandle } from "./components/BookCompanionPanel";
import { BookFloatToolbar } from "./components/BookFloatToolbar";
import { annotationExcerpt, buildBookExcerptNodes, type BookExcerptInput } from "./bookExcerpt";
import type { FlattenedTocItem } from "./reader/toc";
import { BookLeftPanelContent } from "./components/BookLeftPanelContent";
import { BookLinkDocSheet } from "./components/BookLinkDocSheet";
import { BookMarginNote } from "./components/BookNotePreview";
import { BookNoteSheet } from "./components/BookNoteSheet";
import { BookQuickAiPopover } from "./components/BookQuickAiPopover";
import { EbookExportSheet } from "./components/EbookExportSheet";
import { EbookMetaSheet } from "./components/EbookMetaSheet";
import { PendingBookView } from "./components/PendingBookView";
import { TxtSplitSheet } from "./components/TxtSplitSheet";
import { TypographySheet } from "./components/TypographySheet";
import {
  dataUrlToAiImage,
  imageSrcToAiImage,
  quickBookAiNotePatch,
  runQuickBookAi,
  type BookAiImageInput,
  type QuickBookAiAction,
} from "./ebookAi";
import { registerActiveBookReader } from "./editor/bookReference";
import { useEbooksI18n } from "./i18n";
import { annotationNotePlainText, PICKABLE_COLORS, readingStatusLabel } from "./model";
import {
  useBookAnnotationsQuery,
  useBookBookmarksQuery,
  useBookDetailQuery,
  useBookRelatedQuery,
  useEbookMutations,
} from "./queries";
import {
  EpubFlowReader,
  type EpubFlowReaderHandle,
  type EpubMarginPin,
  type EpubSearchMatch,
  type EpubSelectionInfo,
} from "./reader/EpubFlowReader";
import {
  PdfFlowReader,
  type PdfFlowReaderHandle,
  type PdfSelectionInfo,
} from "./reader/PdfFlowReader";
import { useMobileEbookPrefs } from "./reader/readerPrefs";

const BookChat = __TAU_MOBILE_AI_ENABLED__
  ? lazy(() => import("./components/BookChat").then(module => ({ default: module.BookChat })))
  : null;

const EMPTY_ANNOTATIONS: BookAnnotationRecord[] = [];

interface EbookDetailPageProps {
  kind: BookKind;
  id: number;
  initialCfi?: string;
  initialPage?: number;
  initialChapter?: number;
  initialAnnotationId?: number;
  onBack: () => void;
}

export function EbookDetailPage({
  kind,
  id,
  initialCfi,
  initialPage,
  initialChapter,
  initialAnnotationId,
  onBack,
}: EbookDetailPageProps) {
  const { t } = useEbooksI18n();
  const app = useAppContext();
  const { phase } = usePageInstanceContext();
  const client = useQueryClient();
  const [ready, setReady] = useState(false);
  const [excerpt, setExcerpt] = useState<{
    contentId: number;
    input: BookExcerptInput;
    claimed: boolean;
    finish: (ok: boolean) => void;
  }>();
  useEffect(() => {
    if (
      excerpt &&
      !excerpt.claimed &&
      (phase !== "active" ||
        !rightOpen ||
        (MOBILE_AI_ENABLED && prefs.rightTab !== "note") ||
        activeRelatedDoc?.contentId !== excerpt.contentId)
    )
      excerpt.finish(false);
  });

  const windowClass = useWindowClass();
  const keyboard = useKeyboardViewport();
  const isPhone = windowClass === "compact";
  const isWide = windowClass === "wide";

  const {
    data: book,
    isLoading: bookLoading,
    isError: bookFailed,
    error: bookError,
    refetch: refetchBook,
  } = useBookDetailQuery(kind, id);
  const { data: annotations = EMPTY_ANNOTATIONS } = useBookAnnotationsQuery(kind, id);
  const bookmarkQuery = useBookBookmarksQuery(kind, id);
  const { data: bookmarks = [] } = bookmarkQuery;
  const origin = book
    ? {
        createdAt: book.createTime,
        updatedAt: book.updateTime,
        parseOptions: book.parseOptions ?? null,
      }
    : undefined;
  const relatedQuery = useBookRelatedQuery(kind, id);
  const { data: relatedData } = relatedQuery;
  const {
    upsertAnnotationMutation,
    saveAnnotationsMutation,
    deleteAnnotationMutation,
    upsertBookmarkMutation,
    deleteBookmarkMutation,
    updateMetaMutation,
    createRelatedDocMutation,
    linkRelatedMutation,
  } = useEbookMutations();

  const prefs = useMobileEbookPrefs();
  const epubRef = useRef<EpubFlowReaderHandle | null>(null);
  const pdfRef = useRef<PdfFlowReaderHandle | null>(null);
  const companionRef = useRef<BookCompanionHandle | null>(null);

  // 原书来源与按需拉取状态
  const [source, setSource] = useState<BookSource | null>(null);
  const bytes = source instanceof Uint8Array ? source : null;
  const [bytesPending, setBytesPending] = useState(false);
  const [bytesLoading, setBytesLoading] = useState(true);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  // HUD 与面板状态
  const [hudVisible, setHudVisible] = useState(true);
  const [leftOpen, setLeftOpen] = useState(false);
  const [rightOpen, setRightOpen] = useState(false);
  const [typoOpen, setTypoOpen] = useState(false);
  const [metaOpen, setMetaOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [resplitting, setResplitting] = useState(false);
  const resplitAbort = useRef<AbortController | null>(null);
  const [resplitOpen, setResplitOpen] = useState(false);
  const [linkDocOpen, setLinkDocOpen] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [epubMatches, setEpubMatches] = useState<EpubSearchMatch[]>([]);
  const [pdfHitCount, setPdfHitCount] = useState(0);

  // 阅读位置与目录
  const [toc, setToc] = useState<FlattenedTocItem[]>([]);
  const [currentCfi, setCurrentCfi] = useState(initialCfi ?? "");
  const [currentHref, setCurrentHref] = useState<string | null>(null);
  const [currentChapterTitle, setCurrentChapterTitle] = useState("");
  const [currentSpineIndex, setCurrentSpineIndex] = useState(0);
  const [currentProgress, setCurrentProgress] = useState(0);
  const [pdfPageIndex, setPdfPageIndex] = useState(Math.max(0, (initialPage ?? 1) - 1));
  const [renderedPageCount, setPdfPageCount] = useState(0);
  const pdfPageCount = renderedPageCount || book?.pageCount || 1;
  const [pdfZoomPct, setPdfZoomPct] = useState(100);
  const [pdfSnipActive, setPdfSnipActive] = useState(false);
  const [inkActive, setInkActive] = useState(false);
  const [inkToolbar, setInkToolbar] = useState<HTMLDivElement | null>(null);
  const exitInk = useMemoizedFn(() => setInkActive(false));
  usePageGuard(() => pdfRef.current?.flushInk() ?? true);
  useBackHandler(() => {
    if (!inkActive) return false;
    exitInk();
    return true;
  });
  const [pdfToolbarPosition, setPdfToolbarPosition] = useState<PdfToolbarPosition>("top");
  const [pdfSpread, setPdfSpread] = useState(false);
  const [pendingPdfSnip, setPendingPdfSnip] = useState<{
    pageIndex: number;
    dataUrl: string;
  } | null>(null);
  const [marginPins, setMarginPins] = useState<EpubMarginPin[]>([]);

  // 选区 / 批注 / 脚注 / 灯箱 / 问 AI 状态
  const [pendingEpubSel, setPendingEpubSel] = useState<EpubSelectionInfo | null>(null);
  const [pendingPdfSel, setPendingPdfSel] = useState<PdfSelectionInfo | null>(null);
  const [selectedAnnId, setSelectedAnnId] = useState<number | null>(initialAnnotationId ?? null);
  const [editingNoteAnnId, setEditingNoteAnnId] = useState<number | null>(null);
  const loadedBytesKeyRef = useRef<string>("");
  const [footnote, setFootnote] = useState<EbookFootnoteContent | null>(null);
  const [footnotePinned, setFootnotePinned] = useState(false);
  const [jumpBack, setJumpBack] = useState<{ cfi: string; label: string } | null>(null);
  const [lightboxImg, setLightboxImg] = useState<{ src: string; alt: string } | null>(null);
  const intent = useRef(new DocumentIntent()).current;
  const [activeRelatedDoc, setActiveRelatedDoc] = useState<BookRelatedDoc | null>(null);

  // Quick AI 轻气泡
  const [quickAi, setQuickAi] = useState<{
    open: boolean;
    position?: ReadingPosition;
    quote: string;
    action: QuickBookAiAction;
    content: string;
    loading: boolean;
    error: string | null;
    annId?: number;
    images?: BookAiImageInput[];
  }>({
    open: false,
    quote: "",
    action: "explain",
    content: "",
    loading: false,
    error: null,
  });
  const quickRequest = useRef(new ReaderRequest()).current;
  const progressTimerRef = useRef<number | null>(null);

  const relatedDocs = useMemo(() => relatedData?.documents ?? [], [relatedData]);
  useEffect(() => {
    if (!relatedQuery.isSuccess || relatedQuery.isFetching || !relatedData || excerpt) return;
    setActiveRelatedDoc(
      current =>
        relatedDocs.find(doc => doc.id === current?.id && doc.kind === current.kind) ??
        relatedDocs[0] ??
        null
    );
  }, [relatedDocs, relatedData, relatedQuery.isSuccess, relatedQuery.isFetching, excerpt]);

  const fileKey = book ? bookCacheKey(book) : "";
  const bookChat = useLinkedChatState(JSON.stringify([fileKey, book?.parseOptions]));
  const currentBook = useRef(book);
  currentBook.current = book;
  const requestId = useRef(0);
  useEffect(
    () => () => {
      requestId.current++;
    },
    [fileKey]
  );
  // 打开本机原书；若未下载则进入 PendingBookView（离线可读同步批注）
  useEffect(() => {
    const book = currentBook.current;
    if (!book) return;
    const identityKey = fileKey;
    // 刚在当前页按需拉取成功后 refetchBook() 将 filePending 刷成 false 时，不重复读盘闪烁
    if (loadedBytesKeyRef.current === identityKey) {
      return;
    }
    let cancelled = false;
    setReady(false);
    setInkActive(false);
    setHudVisible(true);
    setBytesLoading(true);
    setDownloadError(null);
    if (book.filePending) {
      loadedBytesKeyRef.current = "";
      setSource(null);
      setBytesPending(true);
      setBytesLoading(false);
      return;
    }
    void loadBookSource(book, { allowDownload: false })
      .then(data => {
        if (!cancelled) {
          loadedBytesKeyRef.current = identityKey;
          setSource(data);
          setBytesPending(false);
          setBytesLoading(false);
        }
      })
      .catch(err => {
        if (cancelled) return;
        loadedBytesKeyRef.current = "";
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("RESOURCE_PENDING")) {
          setSource(null);
          setBytesPending(true);
        } else {
          setDownloadError(bookErrorMessage(err, ebooksT("reader.downloadFailed")));
          setBytesPending(true);
        }
        setBytesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [fileKey, book?.filePending]);

  // 注册引用回跳接收器（点击关联笔记中的 ebook-ref / pdf-ref 直接跳到此处并闪烁定位）
  useEffect(() => {
    if (phase !== "active" || !ready || bookFailed) return;
    return registerActiveBookReader(target => {
      if (target.kind !== kind || target.id !== id) return false;
      if (target.annotationId) setSelectedAnnId(target.annotationId);
      if (target.kind === "pdf" && pdfRef.current && typeof target.page === "number") {
        pdfRef.current?.goToPage(Math.max(0, target.page - 1), { flash: true });
        if (!isWide) setRightOpen(false);
        return true;
      }
      if (
        target.kind === "ebook" &&
        epubRef.current &&
        (target.cfi || target.chapterIndex !== undefined)
      ) {
        void epubRef.current.goTo(target.cfi || target.chapterIndex || 0, { flash: true });
        if (!isWide) setRightOpen(false);
        return true;
      }
      return false;
    });
  }, [id, isWide, kind, phase, ready, bookFailed]);

  const handlePullPendingBook = async () => {
    if (!book) return;
    const token = ++requestId.current;
    setDownloading(true);
    setDownloadError(null);
    try {
      const data = await loadBookSource(book, { allowDownload: true });
      if (token !== requestId.current) return;
      loadedBytesKeyRef.current = fileKey;
      setSource(data);
      setBytesPending(false);
      void refetchBook();
      void refreshBookQueries(client, { queryKey: ebooksQueryKeys.list() });
      toast.success(ebooksT("reading.downloadReady", { title: book.title }));
    } catch (err) {
      if (token === requestId.current)
        setDownloadError(bookErrorMessage(err, ebooksT("reader.downloadFailed")));
    } finally {
      setDownloading(false);
    }
  };

  const lastPosition = useRef("");
  const consumedInitialLocation = useRef(false);
  useEffect(() => {
    setReady(false);
    setHudVisible(true);
    setCurrentCfi("");
    setPendingEpubSel(null);
    setPendingPdfSel(null);
    lastPosition.current = "";
    progressGeneration.current++;
    pendingProgress.current = null;
  }, [fileKey, book?.parseOptions]);
  const progressGeneration = useRef(0);
  const pendingProgress = useRef<(() => Promise<void>) | null>(null);
  const progressTail = useRef(Promise.resolve());
  const flushProgress = useMemoizedFn(() => {
    if (progressTimerRef.current !== null) clearTimeout(progressTimerRef.current);
    const generation = progressGeneration.current;
    const job = pendingProgress.current;
    pendingProgress.current = null;
    if (job)
      progressTail.current = progressTail.current.then(job).catch(() => {
        if (generation === progressGeneration.current && !pendingProgress.current) {
          pendingProgress.current = job;
          lastPosition.current = "";
        }
        toast.error(t("progress.failed"));
      });
    return progressTail.current;
  });
  const scheduleProgressSave = (position: Omit<BookProgressPayload, "kind" | "id" | "origin">) => {
    if (
      !book ||
      bookFailed ||
      phase !== "active" ||
      currentBook.current?.updateTime !== book.updateTime ||
      currentBook.current?.createTime !== book.createTime ||
      currentBook.current?.parseOptions !== book.parseOptions
    )
      return;
    const stamp = JSON.stringify([
      fileKey,
      book.parseOptions,
      position.lastCfi || position.lastPage,
      position.pageCount,
      position.chapterCount,
    ]);
    if (stamp === lastPosition.current) return;
    lastPosition.current = stamp;
    progressGeneration.current++;
    const context = captureContentWriteContext();
    void context.catch(() => undefined);
    pendingProgress.current = async () => {
      const scope = await context;
      assertContentWriteContext(scope);
      const result = await recordBookProgress(
        {
          kind,
          id,
          ...position,
          origin: {
            createdAt: book.createTime,
            updatedAt: book.updateTime,
            parseOptions: book.parseOptions ?? null,
          },
        },
        scope
      );
      assertContentWriteContext(scope);
      client.setQueryData(ebooksQueryKeys.detail(kind, id), (old: typeof book | undefined) =>
        old && old.updateTime === book.updateTime && old.parseOptions === book.parseOptions
          ? { ...old, ...position, readingStatus: result.readingStatus, lastOpenTime: Date.now() }
          : old
      );
      void refreshBookQueries(client, { queryKey: ebooksQueryKeys.list(), refetchType: "none" });
      if (result.autoCompleted)
        toast({
          type: "success",
          text: t("reader.autoCompleted"),
          duration: 5000,
          action: {
            label: t("reader.undo"),
            onClick: () => {
              try {
                assertContentWriteContext(scope);
                updateMetaMutation.mutate({ kind, id, readingStatus: "reading" });
              } catch {
                toast.error(t("progress.failed"));
              }
            },
          },
        });
    };
    if (progressTimerRef.current !== null) clearTimeout(progressTimerRef.current);
    progressTimerRef.current = window.setTimeout(() => void flushProgress(), 900);
  };
  usePageLifecycle({
    onEntered: refreshPenAfterTransition,
    onPause: () => {
      setInkActive(false);
      intent.cancel();
      quickRequest.cancel();
      setQuickAi(prev =>
        prev.loading ? { ...prev, loading: false, error: ebooksT("reading.incomplete") } : prev
      );
      void flushProgress();
    },
    onLeave: () => {
      quickRequest.cancel();
      intent.cancel();
      const queryKey = ebooksQueryKeys.list();
      void flushProgress().then(() => refreshBookQueries(client, { queryKey }));
    },
  });
  useEffect(() => {
    const save = () => {
      void flushProgress();
    };
    const visibility = () => {
      if (document.hidden) save();
    };
    window.addEventListener("pagehide", save);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.removeEventListener("pagehide", save);
      document.removeEventListener("visibilitychange", visibility);
      save();
      intent.cancel();
      resplitAbort.current?.abort();
      quickRequest.cancel();
    };
  }, [flushProgress, intent, quickRequest]);

  const selectedAnn = useMemo(
    () => annotations.find(a => a.id === selectedAnnId) ?? null,
    [annotations, selectedAnnId]
  );

  const editingNoteAnn = useMemo(
    () => annotations.find(a => a.id === editingNoteAnnId) ?? null,
    [annotations, editingNoteAnnId]
  );

  const activeBookmark = useMemo(() => {
    if (kind === "pdf") {
      return bookmarks.find(b => b.pageNum === pdfPageIndex) ?? null;
    }
    return bookmarks.find(b => b.cfi && b.cfi === currentCfi) ?? null;
  }, [bookmarks, currentCfi, kind, pdfPageIndex]);

  const reportFailure = (error?: unknown) => toast.error(bookErrorMessage(error, t("saveFailed")));
  const bookmarkBusy =
    !ready ||
    !bookmarkQuery.isSuccess ||
    bookmarkQuery.isFetching ||
    upsertBookmarkMutation.isPending ||
    deleteBookmarkMutation.isPending;
  const handleToggleBookmark = async () => {
    if (!origin || bookmarkBusy) return;
    if (!ready || (kind === "ebook" && !currentCfi)) return;
    if (activeBookmark) {
      await deleteBookmarkMutation.mutateAsync({
        kind,
        id: activeBookmark.id,
        bookId: id,
        origin,
        expectedUpdateTime: activeBookmark.updateTime,
      });
      toast.success(ebooksT("reading.bookmarkRemoved"));
      return;
    }
    await upsertBookmarkMutation.mutateAsync({
      kind,
      bookId: id,
      origin,
      cfi: currentCfi,
      spineIndex: currentSpineIndex,
      pageNum: pdfPageIndex,
      chapterTitle:
        kind === "pdf"
          ? t("page", { page: pdfPageIndex + 1 })
          : currentChapterTitle || book?.title || "",
      excerpt: epubRef.current?.currentAnchor().text || currentChapterTitle || book?.title || "",
      progress: kind === "pdf" ? (pdfPageIndex + 1) / Math.max(1, pdfPageCount) : currentProgress,
    });
    toast.success(ebooksT("reading.bookmarkAdded"));
  };

  const bookmarkedPages = useMemo(
    () => new Set(bookmarks.filter(b => b.kind === "pdf").map(b => b.pageNum)),
    [bookmarks]
  );

  const handleTogglePdfPageBookmark = async (pageIdx: number) => {
    if (!origin || bookmarkBusy) return;
    const existing = bookmarks.find(b => b.kind === "pdf" && b.pageNum === pageIdx);
    if (existing) {
      await deleteBookmarkMutation.mutateAsync({
        kind: "pdf",
        id: existing.id,
        bookId: id,
        origin,
        expectedUpdateTime: existing.updateTime,
      });
      toast.success(ebooksT("reading.removedPage", { page: pageIdx + 1 }));
      return;
    }
    await upsertBookmarkMutation.mutateAsync({
      kind: "pdf",
      bookId: id,
      origin,
      pageNum: pageIdx,
      chapterTitle: t("page", { page: pageIdx + 1 }),
      excerpt: book?.title || "",
      progress: (pageIdx + 1) / Math.max(1, pdfPageCount),
    });
    toast.success(ebooksT("reading.addedPage", { page: pageIdx + 1 }));
  };

  const selectionRef = useRef<EpubSelectionInfo | PdfSelectionInfo | null>(null);
  selectionRef.current = pendingEpubSel ?? pendingPdfSel;
  const committingSelections = useRef(new WeakSet<object>());
  const commitSelectionAnnotation = async (
    color: BookHighlightColor,
    style: BookMarkupStyle,
    explicitEpubSel?: EpubSelectionInfo,
    styleOnly = false
  ): Promise<BookAnnotationRecord | null> => {
    if (!origin || !ready) return null;
    const selection = explicitEpubSel ?? selectedAnn ?? pendingEpubSel ?? pendingPdfSel;
    if (!selection || committingSelections.current.has(selection)) return null;
    committingSelections.current.add(selection);
    try {
      if (!styleOnly) prefs.setLastColor(color);
      prefs.setLastStyle(style);

      if (selectedAnn && !explicitEpubSel) {
        const pdfPayload =
          kind === "pdf"
            ? stylePdfMarkup(selectedAnn, styleOnly ? undefined : color, style)
            : undefined;
        return await upsertAnnotationMutation.mutateAsync({
          id: selectedAnn.id,
          kind,
          bookId: id,
          origin,
          expectedUpdateTime: selectedAnn.updateTime,
          color: styleOnly ? undefined : color,
          style,
          annotationPayload: pdfPayload,
        });
      }

      const epubSel = explicitEpubSel ?? pendingEpubSel;
      if (kind === "ebook" && epubSel) {
        const created = await upsertAnnotationMutation.mutateAsync({
          kind: "ebook",
          bookId: id,
          origin,
          cfi: epubSel.cfi,
          spineIndex: epubSel.spineIndex,
          chapterTitle: epubSel.chapterTitle || currentChapterTitle,
          progress: epubSel.progress,
          quoteText: epubSel.quoteText,
          quoteContext: JSON.stringify(epubSel.quoteContext),
          color,
          style,
          notes: "[]",
        });
        if (!explicitEpubSel && selectionRef.current === epubSel) {
          setPendingEpubSel(null);
          epubRef.current?.clearSelection();
          setSelectedAnnId(created.id);
        }
        return created;
      }

      if (kind === "pdf" && pendingPdfSel) {
        const items = await pdfRef.current?.createAnnotationFromSelection(color, style);
        if (!items?.length) {
          toast.error(t("selection.lost"));
          return null;
        }
        const [first] = await saveAnnotationsMutation.mutateAsync(
          items.map(item => ({
            kind: "pdf",
            bookId: id,
            origin,
            ...item,
            color,
            style,
          }))
        );
        if (selectionRef.current === pendingPdfSel) {
          pdfRef.current?.clearSelection();
          setPendingPdfSel(null);
          if (first) setSelectedAnnId(first.id);
        }
        return first ?? null;
      }
      return null;
    } catch {
      reportFailure();
      return null;
    } finally {
      committingSelections.current.delete(selection);
    }
  };

  const handleDeleteSelectedAnn = async () => {
    if (!origin || !selectedAnn) return;
    const backup = selectedAnn;
    const context = await captureContentWriteContext();
    await deleteAnnotationMutation.mutateAsync({
      kind,
      id: backup.id,
      bookId: id,
      origin,
      expectedUpdateTime: backup.updateTime,
    });
    setSelectedAnnId(null);
    toast({
      type: "info",
      text: ebooksT("reading.markRemoved"),
      duration: 5000,
      action: {
        get label() {
          return ebooksT("reading.undo");
        },
        onClick: () => {
          try {
            assertContentWriteContext(context);
          } catch {
            reportFailure();
            return;
          }
          void upsertAnnotationMutation
            .mutateAsync({
              id: backup.id,
              restoreCreatedAt: backup.createTime,
              rowType: backup.rowType,
              areaData: backup.areaData ?? undefined,
              kind,
              bookId: id,
              origin,
              cfi: backup.cfi,
              spineIndex: backup.spineIndex,
              chapterTitle: backup.chapterTitle,
              pageNum: backup.pageNum,
              progress: backup.progress,
              quoteText: backup.quoteText,
              quoteContext: backup.quoteContext,
              color: backup.color,
              style: backup.style,
              notes: backup.notes,
              annotationPayload: backup.annotationPayload ?? undefined,
              annotationKey: backup.annotationKey ?? undefined,
            })
            .then(() => toast.success(ebooksT("reading.markRestored")))
            .catch(reportFailure);
        },
      },
    });
  };

  const switchDocument = async (doc: BookRelatedDoc, current = intent.begin()) => {
    const changed = await intent.switch(
      current,
      () => companionRef.current?.flush() ?? Promise.resolve(true),
      () => {
        setActiveRelatedDoc(doc);
        prefs.setRightTab("note");
        setRightOpen(true);
      }
    );
    if (!changed && current()) toast.error(t("note.failed"));
    return changed;
  };
  const handleCreateRelatedDoc = async (
    docKind: "article" | "card"
  ): Promise<BookRelatedDoc | null> => {
    if (!book) return null;
    const current = intent.begin();
    try {
      const doc = await createRelatedDocMutation.mutateAsync({
        kind,
        bookId: id,
        docKind,
        title:
          docKind === "card"
            ? ebooksT("reading.cardTitle", { title: book.title })
            : ebooksT("reading.noteTitle", { title: book.title }),
      });
      if (!(await switchDocument(doc, current))) return null;
      toast.success(ebooksT("reading.createdLinked", { title: doc.title }));
      return doc;
    } catch (err) {
      toast.error(bookErrorMessage(err, ebooksT("reading.createFailed")));
      return null;
    }
  };

  const retryExcerpt = (input: BookExcerptInput, message: string) => {
    toast({
      type: "info",
      text: message,
      duration: 8000,
      action: { label: t("reader.retry"), onClick: () => void handleExcerptToDoc(input) },
    });
  };
  const handleExcerptToDoc = useMemoizedFn(async (override?: BookExcerptInput) => {
    if (!book || phase !== "active") return;
    const quote =
      override?.quote ??
      selectedAnn?.quoteText ??
      pendingEpubSel?.quoteText ??
      pendingPdfSel?.quoteText ??
      "";
    const label =
      override?.label ??
      (kind === "pdf"
        ? ebooksT("reading.bookPage", {
            title: book.title,
            page: (selectedAnn?.pageNum ?? pendingPdfSel?.pageNum ?? pdfPageIndex) + 1,
          })
        : `《${book.title}》· ${selectedAnn?.chapterTitle || currentChapterTitle || `${Math.round(currentProgress * 100)}%`}`);

    const excerptParams: BookExcerptInput = {
      quote,
      label,
      chapterIndex: override?.chapterIndex ?? selectedAnn?.spineIndex ?? currentSpineIndex,
      cfi: override?.cfi ?? selectedAnn?.cfi ?? pendingEpubSel?.cfi ?? currentCfi,
      pageNumber:
        override?.pageNumber ??
        (selectedAnn?.pageNum ?? pendingPdfSel?.pageNum ?? pdfPageIndex) + 1,
      ...(override ?? (selectedAnn ? annotationExcerpt(selectedAnn) : {})),
    };
    if (!excerptParams.quote.trim() && !excerptParams.imageUrl && !excerptParams.noteText?.trim()) {
      toast.error(t("excerpt.empty"));
      return;
    }
    if (!relatedQuery.isSuccess || relatedQuery.isFetching || !relatedData) {
      if (relatedQuery.isError) void relatedQuery.refetch();
      retryExcerpt(excerptParams, t("excerpt.wait"));
      return;
    }
    const finish = intent.reserve();
    if (!finish) {
      toast.error(t("excerpt.wait"));
      return;
    }
    const current = intent.begin();
    const targetDoc =
      relatedDocs.find(
        row => row.id === activeRelatedDoc?.id && row.kind === activeRelatedDoc.kind
      ) ?? relatedDocs[0];

    // 本书尚无关联笔记时，直接将摘录作为 initialContent 原子写入新文档，消除首摘竞态
    if (!targetDoc) {
      try {
        const doc = await createRelatedDocMutation.mutateAsync({
          kind,
          bookId: id,
          docKind: "article",
          title: ebooksT("reading.noteTitle", { title: book.title }),
          requireEmpty: true,
          initialContent: buildBookExcerptNodes(book, excerptParams),
        });
        finish(true);
        if (!current()) return;
        setActiveRelatedDoc(doc);
        prefs.setRightTab("note");
        setRightOpen(true);
        toast.success(ebooksT("reading.createdExcerpt", { title: doc.title }));
      } catch {
        finish(false);
        retryExcerpt(excerptParams, ebooksT("reading.createNoteFailed"));
      }
      return;
    }

    setActiveRelatedDoc(targetDoc);
    prefs.setRightTab("note");
    setRightOpen(true);

    if (!targetDoc.contentId || excerpt) {
      finish(false);
      toast.error(t("excerpt.failed"));
      return;
    }
    const submission = {
      contentId: targetDoc.contentId,
      input: excerptParams,
      claimed: false,
      finish: (ok: boolean) => {
        if (!finish(ok)) return;
        setExcerpt(undefined);
        if (ok) toast.success(t("excerpt.success", { title: targetDoc.title }));
        else if (!submission.claimed && current()) retryExcerpt(excerptParams, t("excerpt.failed"));
        else toast.error(t("excerpt.failed"));
      },
    };
    setExcerpt(submission);
  });

  const triggerQuickAi = async (
    quote: string,
    action: QuickBookAiAction,
    annId?: number,
    images?: BookAiImageInput[],
    controller?: AbortController,
    position?: ReadingPosition
  ) => {
    if (!MOBILE_AI_ENABLED || !book || (!quote.trim() && !(images && images.length > 0))) return;
    if (controller && !quickRequest.current(controller)) return;
    const ctrl = controller ?? quickRequest.start();
    setQuickAi({
      open: true,
      position: position ?? {
        ...readingPosition,
        cfi: selectedAnn?.cfi || pendingEpubSel?.cfi || currentCfi,
        chapter: selectedAnn?.chapterTitle || pendingEpubSel?.chapterTitle || currentChapterTitle,
        chapterIndex: selectedAnn?.spineIndex ?? pendingEpubSel?.spineIndex ?? currentSpineIndex,
        page: (selectedAnn?.pageNum ?? pendingPdfSel?.pageNum ?? pdfPageIndex) + 1,
      },
      quote,
      action,
      content: "",
      loading: true,
      error: null,
      annId,
      images,
    });
    try {
      const content = await runQuickBookAi({
        setting: app.syncSettings.safeSetting,
        bookTitle: book.title,
        chapterTitle: currentChapterTitle,
        quote,
        action,
        images,
        signal: ctrl.signal,
        onDelta: text => {
          if (quickRequest.current(ctrl)) setQuickAi(prev => ({ ...prev, content: text }));
        },
      });
      if (!quickRequest.current(ctrl)) return;
      setQuickAi(prev => ({
        ...prev,
        loading: false,
        content,
        error: content.trim() ? null : ebooksT("reading.incomplete"),
      }));
    } catch (err) {
      if (!ctrl.signal.aborted) {
        setQuickAi(prev => ({
          ...prev,
          loading: false,
          error: bookErrorMessage(err, ebooksT("reading.aiFailed")),
        }));
      }
    }
  };

  const saveQuickAiNote = useLockFn(async () => {
    const target = annotations.find(a => a.id === quickAi.annId);
    if (!target || !origin) throw new Error("EBOOK_ANNOTATION_CONFLICT");
    await upsertAnnotationMutation.mutateAsync({
      kind,
      bookId: id,
      origin,
      id: target.id,
      expectedUpdateTime: target.updateTime,
      notePatch: quickBookAiNotePatch(target.createTime, quickAi.action, quickAi.content),
    });
    toast.success(ebooksT("reading.savedMargin"));
    setQuickAi(prev => (prev === quickAi ? { ...prev, open: false } : prev));
  });

  const findSeq = useRef(0);
  const handleFindSubmit = async (query: string) => {
    const seq = ++findSeq.current;
    setFindQuery(query);
    if (!query.trim()) {
      setEpubMatches([]);
      setPdfHitCount(0);
      epubRef.current?.clearSearch();
      pdfRef.current?.clearSearch();
      return;
    }
    if (kind === "pdf") {
      const count = (await pdfRef.current?.search(query)) ?? 0;
      if (seq === findSeq.current) setPdfHitCount(count);
    } else {
      const matches = (await epubRef.current?.search(query)) ?? [];
      if (seq === findSeq.current) setEpubMatches(matches);
    }
  };

  const handleResplitTxt = async (options: TxtParseOptions) => {
    if (!book || !bytes || resplitting) return;
    const ctrl = new AbortController();
    resplitAbort.current = ctrl;
    setResplitting(true);
    try {
      const context = await captureContentWriteContext();
      await flushProgress();
      assertContentWriteContext(context);
      const [marks, points] = await Promise.all([
        listBookAnnotations(kind, id),
        listBookBookmarks(kind, id),
      ]);
      const plan = await prepareTxtResplit(
        bytes,
        book.fileName,
        options,
        marks.map(mark => ({ ...mark, quoteContext: JSON.parse(mark.quoteContext || "{}") })),
        points,
        { text: "", ...epubRef.current?.currentAnchor(), progress: currentProgress },
        ctrl.signal
      );
      ctrl.signal.throwIfAborted();
      assertContentWriteContext(context);
      await updateMetaMutation.mutateAsync({
        kind,
        id,
        parseOptions: serializeEbookParseOptions({ txt: options }) ?? undefined,
        resplit: {
          ...plan,
          expectedUpdateTime: book.updateTime,
          expectedParseOptions: book.parseOptions,
        },
      });
      setResplitOpen(false);
      const missing = [...plan.annotations, ...plan.bookmarks].filter(a => !a.cfi).length;
      if (missing) toast.info(t("split.missing", { count: missing }));
      else toast.success(t("split.saved"));
    } catch (error) {
      if (!ctrl.signal.aborted) toast.error(bookErrorMessage(error, t("split.failed")));
    } finally {
      setResplitting(false);
    }
  };

  const activeToolbarVisible =
    !inkActive &&
    ready &&
    Boolean(selectedAnn || pendingEpubSel || pendingPdfSel) &&
    (kind !== "pdf" || (!pdfSnipActive && pdfToolbarPosition !== "hidden"));
  // 横屏手机也会进入宽屏停靠布局，软键盘和上下工具栏同时出现时会挤掉对话区。
  const compactChat =
    MOBILE_AI_ENABLED &&
    isWide &&
    rightOpen &&
    prefs.rightTab === "ai" &&
    keyboard.isKeyboardVisible &&
    keyboard.viewportHeight < 360;
  const showHud = hudVisible && !compactChat;
  const canSpread = !isPhone && !(isWide && (leftOpen || rightOpen)) && !prefs.marginOpen;
  const showMarginColumn =
    !isPhone && kind === "ebook" && prefs.marginOpen && !canSpread && !rightOpen && !bytesPending;

  const progressPct =
    kind === "pdf"
      ? Math.round(((pdfPageIndex + 1) / Math.max(1, pdfPageCount)) * 100)
      : Math.round(currentProgress * 100);

  const missingBook =
    String(bookError).includes("EBOOK_NOT_FOUND") || (!bookFailed && !bookLoading && !book);
  if (bookFailed || missingBook || bookLoading || !book || !origin) {
    return (
      <div className="mobile-kb-screen mobile-paper-page bg-surface flex flex-col">
        <PageHeader title={t("title")} onBack={onBack} />
        <div className="mobile-page-scroll flex min-h-0 flex-1 flex-col items-center justify-center-safe gap-2 overflow-y-auto pt-4">
          {bookFailed || missingBook ? (
            <>
              <p>{t(missingBook ? "reader.missing" : "reader.failed")}</p>
              {!missingBook && (
                <button onClick={() => void refetchBook()}>{t("reader.retry")}</button>
              )}
            </>
          ) : (
            <>
              <Loader2 size={24} className="text-accent animate-spin" />
              <span className="text-ink-2 text-[13px]">{t("reader.loading")}</span>
            </>
          )}
        </div>
      </div>
    );
  }

  const readingPosition: ReadingPosition = {
    chapter: currentChapterTitle,
    chapterIndex: currentSpineIndex,
    cfi: currentCfi,
    page: pdfPageIndex + 1,
    progress: progressPct,
  };
  const companion = (
    <BookCompanionPanel
      key={fileKey}
      ref={companionRef}
      book={book}
      tab={MOBILE_AI_ENABLED ? prefs.rightTab : "note"}
      onTabChange={prefs.setRightTab}
      relatedDocs={relatedDocs}
      activeDoc={activeRelatedDoc}
      excerpt={excerpt}
      onSelectDoc={doc => void switchDocument(doc)}
      onCreateDoc={handleCreateRelatedDoc}
      showCloseButton
      onClose={() => setRightOpen(false)}
      chat={
        BookChat && (
          <Suspense fallback={<Loader2 className="m-auto animate-spin" size={18} />}>
            <BookChat
              book={book}
              position={readingPosition}
              annotations={annotations}
              includeAnnotations={prefs.aiIncludeAnnotations}
              toggleAnnotations={prefs.toggleAiIncludeAnnotations}
              chats={relatedData?.chats}
              failed={relatedQuery.isError}
              reload={() => void relatedQuery.refetch()}
              state={bookChat}
            />
          </Suspense>
        )
      }
    />
  );

  return (
    <div
      className={cn(
        "mobile-kb-screen mobile-paper-page bg-surface flex flex-col overflow-hidden",
        !showHud && "mobile-safe-top pb-[var(--mobile-screen-safe-bottom)]"
      )}
    >
      {showHud && (
        <PageHeader>
          <PageHeaderButton
            icon={<ChevronLeft />}
            onClick={inkActive ? exitInk : onBack}
            aria-label={t("back")}
          />

          {isWide && !bytesPending && (
            <PageHeaderButton
              icon={<PanelLeft />}
              onClick={() => setLeftOpen(v => !v)}
              aria-label={ebooksT("reading.contentsPanel")}
              aria-pressed={leftOpen}
              className="aria-pressed:bg-accent-soft aria-pressed:text-accent-text"
            />
          )}

          <button
            type="button"
            onClick={() => setMetaOpen(true)}
            className="hover:bg-hover flex min-w-0 flex-1 items-center gap-1.5 rounded-xl px-2 py-1.5 text-left transition-colors"
          >
            <span className="text-ink-1 min-w-0 truncate text-[14.5px] font-bold">
              {book.title}
            </span>
            <span className="bg-accent-soft text-accent-text inline-flex shrink-0 items-center gap-0.5 rounded-full px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap">
              <span>{readingStatusLabel(book.readingStatus)}</span>
              <ChevronDown size={11} />
            </span>
          </button>

          {!isPhone && kind === "ebook" && !bytesPending && (
            <PageHeaderButton
              icon={<Columns2 />}
              onClick={() => {
                prefs.toggleMarginOpen();
                if (!prefs.marginOpen) setRightOpen(false);
              }}
              aria-label={t("reader.margin")}
              aria-pressed={prefs.marginOpen}
              className="aria-pressed:bg-accent-soft aria-pressed:text-accent-text"
            />
          )}

          <PageHeaderButton
            icon={<Bookmark className={activeBookmark ? "fill-current" : ""} />}
            disabled={!ready || bookmarkBusy || (kind === "ebook" && !currentCfi)}
            onClick={() => void handleToggleBookmark().catch(reportFailure)}
            aria-label={ebooksT("reading.bookmark")}
            aria-pressed={Boolean(activeBookmark)}
            className="aria-pressed:bg-accent-soft aria-pressed:text-accent-text"
          />

          {!bytesPending && (
            <PageHeaderButton
              icon={<Search />}
              onClick={() => {
                if (findOpen) {
                  setFindOpen(false);
                  void handleFindSubmit("");
                } else {
                  setFindOpen(true);
                }
              }}
              aria-label={ebooksT("reading.find")}
              aria-pressed={findOpen}
              className="aria-pressed:bg-accent-soft aria-pressed:text-accent-text"
            />
          )}

          <PageHeaderButton
            icon={<MoreHorizontal />}
            onClick={() => setMoreOpen(true)}
            aria-label={ebooksT("reading.more")}
          />
        </PageHeader>
      )}

      {/* 全书查找条（不透明） */}
      {findOpen && !bytesPending && (
        <div className="border-line-1 bg-surface z-20 shrink-0 border-b px-3 py-2">
          <div className="flex items-center gap-2">
            <label className="border-line-1 bg-surface focus-within:border-accent flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg border px-2.5">
              <Search size={14} className="text-ink-3 shrink-0" />
              <input
                type="text"
                value={findQuery}
                onChange={e => void handleFindSubmit(e.target.value)}
                placeholder={t("reader.findPlaceholder")}
                className="text-ink-1 min-w-0 flex-1 bg-transparent text-[13px] outline-none"
              />
            </label>
            <span className="text-ink-3 shrink-0 text-[12px] whitespace-nowrap">
              {kind === "pdf"
                ? ebooksT("reading.matches", { count: pdfHitCount })
                : ebooksT("reading.matches", { count: epubMatches.length })}
            </span>
            {kind === "pdf" && pdfHitCount > 0 && (
              <>
                <button
                  type="button"
                  onClick={() => pdfRef.current?.prevHit()}
                  className="text-ink-2 hover:bg-hover grid h-7 w-7 place-items-center rounded-lg"
                >
                  <ChevronLeft size={15} />
                </button>
                <button
                  type="button"
                  onClick={() => pdfRef.current?.nextHit()}
                  className="text-ink-2 hover:bg-hover grid h-7 w-7 place-items-center rounded-lg"
                >
                  <ChevronRight size={15} />
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => {
                setFindOpen(false);
                void handleFindSubmit("");
              }}
              className="text-ink-2 hover:bg-hover grid h-7 w-7 place-items-center rounded-lg"
            >
              <X size={15} />
            </button>
          </div>
          {kind === "ebook" && epubMatches.length > 0 && (
            <div className="mt-2 max-h-40 space-y-1 overflow-y-auto">
              {epubMatches.map((m, idx) => (
                <button
                  key={`${m.cfi}-${idx}`}
                  type="button"
                  onClick={() => {
                    void epubRef.current?.goTo(m.cfi);
                    setFindOpen(false);
                  }}
                  className="hover:bg-hover flex w-full flex-col rounded-lg px-2 py-1.5 text-left"
                >
                  <span className="text-ink-1 line-clamp-1 text-[12.5px]">{m.excerpt}</span>
                  {m.chapterTitle && (
                    <span className="text-ink-3 text-[11px]">{m.chapterTitle}</span>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 连续划线暖色状态条 */}
      {prefs.continuousHighlight && kind === "ebook" && !bytesPending && (
        <div className="bg-accent-soft border-accent/25 z-20 flex shrink-0 items-center justify-between gap-2 border-b px-3.5 py-1.5 text-[12px]">
          <div className="flex min-w-0 items-center gap-2">
            <strong className="text-accent-text whitespace-nowrap">
              {ebooksT("reading.continuous")}
            </strong>
            {PICKABLE_COLORS.map(c => (
              <button
                key={c.key}
                type="button"
                onClick={() => prefs.setLastColor(c.key)}
                style={{ background: c.dotColor }}
                className={cn(
                  "h-[18px] w-[18px] shrink-0 rounded-full border-2",
                  prefs.lastColor === c.key ? "border-ink-1" : "border-transparent"
                )}
              />
            ))}
            {!isPhone && (
              <span className="text-ink-2 whitespace-nowrap">{ebooksT("reading.swipe")}</span>
            )}
          </div>
          <button
            type="button"
            onClick={() => prefs.setContinuousHighlight(false)}
            className="text-accent-text shrink-0 font-semibold whitespace-nowrap"
          >
            {ebooksT("reading.exit")}
          </button>
        </div>
      )}

      {/* 主工作区（iPad 左停靠 + 中间阅读井 + 页边批注 + iPad 右停靠） */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {/* iPad 横屏左停靠栏 */}
        {isWide && leftOpen && !bytesPending && (
          <aside className="border-line-1 bg-surface z-10 w-[286px] shrink-0 border-r">
            <BookLeftPanelContent
              tab={prefs.leftTab}
              onTabChange={prefs.setLeftTab}
              toc={toc}
              activeTocHref={currentHref}
              activeChapterTitle={currentChapterTitle}
              annotations={annotations}
              bookmarks={bookmarks}
              relatedDocs={relatedDocs}
              showCloseButton
              onClose={() => setLeftOpen(false)}
              onSelectToc={item => {
                if (kind === "pdf" && typeof item.pageIndex === "number") {
                  pdfRef.current?.goToPage(item.pageIndex);
                } else if (item.href) {
                  void epubRef.current?.goTo(item.href);
                }
              }}
              onSelectAnnotation={ann => {
                setSelectedAnnId(ann.id);
                if (kind === "pdf") pdfRef.current?.goToPage(ann.pageNum, { flash: true });
                else if (ann.cfi) void epubRef.current?.goTo(ann.cfi, { flash: true });
              }}
              onSelectBookmark={bm => {
                if (kind === "pdf" && bm.pageNum >= 0)
                  pdfRef.current?.goToPage(bm.pageNum, { flash: true });
                else if (bm.cfi) void epubRef.current?.goTo(bm.cfi, { flash: true });
              }}
              onDeleteBookmark={
                bookmarkBusy
                  ? undefined
                  : bm =>
                      deleteBookmarkMutation.mutate(
                        { kind, id: bm.id, bookId: id, origin, expectedUpdateTime: bm.updateTime },
                        { onError: reportFailure }
                      )
              }
              onOpenExport={() => setExportOpen(true)}
              onOpenRelatedDoc={doc => {
                void switchDocument(doc);
              }}
              onCreateRelatedDoc={docKind => void handleCreateRelatedDoc(docKind)}
              onLinkExistingDoc={() => setLinkDocOpen(true)}
              onOpenAiTab={() => {
                prefs.setRightTab("ai");
                setRightOpen(true);
              }}
            />
          </aside>
        )}

        {/* 中间阅读舞台 */}
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {bytesLoading ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2">
              <Loader2 size={24} className="text-accent animate-spin" />
              <span className="text-ink-2 text-[13px]">{ebooksT("reading.opening")}</span>
            </div>
          ) : bytesPending || !source || (kind !== "pdf" && !bytes) ? (
            <PendingBookView
              book={book}
              annotations={annotations}
              downloading={downloading}
              error={downloadError}
              onDownload={() => void handlePullPendingBook()}
            />
          ) : (
            <>
              {/* 选区 / 标注浮条 */}
              {activeToolbarVisible && (
                <BookFloatToolbar
                  position={
                    pendingPdfSel && pdfToolbarPosition !== "hidden" ? pdfToolbarPosition : "top"
                  }
                  activeColor={(selectedAnn?.color as BookHighlightColor) ?? prefs.lastColor}
                  activeStyle={(selectedAnn?.style as BookMarkupStyle) ?? prefs.lastStyle}
                  isExisting={Boolean(selectedAnn)}
                  excerptDocTitle={activeRelatedDoc?.title}
                  onSelectColor={color =>
                    void commitSelectionAnnotation(
                      color,
                      (selectedAnn?.style as BookMarkupStyle) ?? prefs.lastStyle
                    )
                  }
                  onSelectStyle={style =>
                    void commitSelectionAnnotation(
                      (selectedAnn?.color as BookHighlightColor) ?? prefs.lastColor,
                      style,
                      undefined,
                      Boolean(selectedAnn)
                    )
                  }
                  onWriteNote={() => {
                    void (async () => {
                      const target =
                        selectedAnn ??
                        (await commitSelectionAnnotation(prefs.lastColor, prefs.lastStyle));
                      if (target) setEditingNoteAnnId(target.id);
                    })();
                  }}
                  onExcerptToDoc={() => void handleExcerptToDoc()}
                  onToCard={() => {
                    void (async () => {
                      const quote =
                        selectedAnn?.quoteText ??
                        pendingEpubSel?.quoteText ??
                        pendingPdfSel?.quoteText ??
                        "";
                      if (!quote.trim() && !selectedAnn) return;
                      const pageNum1Based =
                        (selectedAnn?.pageNum ?? pendingPdfSel?.pageNum ?? pdfPageIndex) + 1;
                      const label =
                        kind === "pdf"
                          ? ebooksT("reading.bookPage", { title: book.title, page: pageNum1Based })
                          : `《${book.title}》· ${selectedAnn?.chapterTitle || currentChapterTitle || `${progressPct}%`}`;
                      await createRelatedDocMutation.mutateAsync({
                        kind,
                        bookId: id,
                        docKind: "card",
                        title: label,
                        initialContent: buildBookExcerptNodes(book, {
                          quote,
                          label,
                          pageNumber: pageNum1Based,
                          chapterIndex: selectedAnn?.spineIndex ?? currentSpineIndex,
                          cfi: selectedAnn?.cfi ?? pendingEpubSel?.cfi ?? currentCfi,
                          ...(selectedAnn ? annotationExcerpt(selectedAnn) : {}),
                        }),
                      });
                      setSelectedAnnId(null);
                      setPendingEpubSel(null);
                      setPendingPdfSel(null);
                      if (kind === "pdf") pdfRef.current?.clearSelection();
                      toast.success(ebooksT("reading.cardLinked"));
                    })().catch(reportFailure);
                  }}
                  onQuickAi={() => {
                    const quote =
                      selectedAnn?.quoteText ??
                      pendingEpubSel?.quoteText ??
                      pendingPdfSel?.quoteText ??
                      "";
                    setSelectedAnnId(null);
                    setPendingEpubSel(null);
                    setPendingPdfSel(null);
                    if (kind === "pdf") pdfRef.current?.clearSelection();
                    void triggerQuickAi(quote, "explain", selectedAnn?.id);
                  }}
                  onCopy={() => {
                    const quote =
                      selectedAnn?.quoteText ??
                      pendingEpubSel?.quoteText ??
                      pendingPdfSel?.quoteText ??
                      "";
                    if (quote) {
                      void copyReaderText(quote, ebooksT("reading.quoteCopied"));
                    }
                    setSelectedAnnId(null);
                    setPendingEpubSel(null);
                    setPendingPdfSel(null);
                    if (kind === "pdf") pdfRef.current?.clearSelection();
                  }}
                  onDelete={
                    selectedAnn
                      ? () => void handleDeleteSelectedAnn().catch(reportFailure)
                      : undefined
                  }
                />
              )}

              <div className="flex min-h-0 flex-1 overflow-hidden">
                {kind === "pdf" ? (
                  <PdfFlowReader
                    key={fileKey}
                    ref={pdfRef}
                    inkActive={inkActive && phase === "active"}
                    inkBlocked={
                      moreOpen ||
                      typoOpen ||
                      metaOpen ||
                      exportOpen ||
                      linkDocOpen ||
                      !!editingNoteAnn ||
                      quickAi.open ||
                      (!isWide && (leftOpen || rightOpen))
                    }
                    inkToolbar={inkToolbar}
                    onExitInk={exitInk}
                    book={book}
                    source={source}
                    annotations={annotations}
                    bookmarkedPages={bookmarkedPages}
                    pageTheme={prefs.typography.pageTheme}
                    initialPage={initialPage}
                    onUnavailable={error => {
                      if (loadedBytesKeyRef.current !== fileKey) return;
                      loadedBytesKeyRef.current = "";
                      setSource(null);
                      setReady(false);
                      setBytesPending(true);
                      setDownloadError(
                        String(error).includes("RESOURCE_PENDING")
                          ? null
                          : bookErrorMessage(error, ebooksT("reader.downloadFailed"))
                      );
                    }}
                    onOutlineLoaded={setToc}
                    onZoomChange={setPdfZoomPct}
                    onToolbarPosition={setPdfToolbarPosition}
                    onSnipEnd={() => setPdfSnipActive(false)}
                    onPageChange={(pageIdx, total) => {
                      setReady(true);
                      setPdfPageIndex(pageIdx);
                      setPdfPageCount(total);
                      setCurrentChapterTitle(t("page.of", { page: pageIdx + 1, total }));
                      scheduleProgressSave({
                        progress: (pageIdx + 1) / Math.max(1, total),
                        lastPage: pageIdx + 1,
                        pageCount: total,
                      });
                    }}
                    onSelectText={sel => {
                      setPendingPdfSel(sel);
                      if (sel) setSelectedAnnId(null);
                    }}
                    onClickAnnotation={annId => {
                      setPendingPdfSel(null);
                      setSelectedAnnId(prev => (prev === annId ? null : annId));
                    }}
                    onToggleBookmarkPage={
                      bookmarkBusy
                        ? undefined
                        : pageIdx => void handleTogglePdfPageBookmark(pageIdx).catch(reportFailure)
                    }
                    onAreaSnipped={({ pageIndex, dataUrl }) => {
                      setPdfSnipActive(false);
                      setPendingPdfSnip({ pageIndex, dataUrl });
                    }}
                    onTapCenter={() => {
                      if (selectedAnnId || pendingPdfSel || pendingPdfSnip) {
                        setSelectedAnnId(null);
                        setPendingPdfSel(null);
                        setPendingPdfSnip(null);
                        pdfRef.current?.clearSelection();
                      } else {
                        setHudVisible(v => !v);
                      }
                    }}
                  />
                ) : bytes ? (
                  <EpubFlowReader
                    key={JSON.stringify([fileKey, book.parseOptions])}
                    ref={epubRef}
                    book={book}
                    bytes={bytes}
                    typography={prefs.typography}
                    effectiveSpread={canSpread}
                    annotations={annotations}
                    continuousHighlight={prefs.continuousHighlight}
                    continuousColor={prefs.lastColor}
                    continuousStyle={prefs.lastStyle}
                    initialCfi={consumedInitialLocation.current ? undefined : initialCfi}
                    initialChapter={consumedInitialLocation.current ? undefined : initialChapter}
                    onTocLoaded={setToc}
                    onRelocate={loc => {
                      consumedInitialLocation.current = true;
                      setReady(true);
                      setCurrentCfi(loc.cfi);
                      setCurrentHref(loc.href);
                      setCurrentChapterTitle(loc.chapterTitle || book.title);
                      setCurrentSpineIndex(loc.spineIndex);
                      setCurrentProgress(loc.progress);
                      scheduleProgressSave({
                        progress: loc.progress,
                        lastCfi: loc.cfi,
                        lastChapterTitle: loc.chapterTitle,
                        chapterCount: loc.chapterCount,
                        linearChapterCount: loc.linearChapterCount,
                      });
                    }}
                    onTapCenter={() => {
                      if (selectedAnnId || pendingEpubSel) {
                        setSelectedAnnId(null);
                        setPendingEpubSel(null);
                      } else if (footnote && !footnotePinned) {
                        setFootnote(null);
                      } else {
                        setHudVisible(v => !v);
                      }
                    }}
                    onSelectRange={sel => {
                      setPendingEpubSel(sel);
                      setSelectedAnnId(null);
                    }}
                    onContinuousCreate={sel => {
                      void commitSelectionAnnotation(prefs.lastColor, prefs.lastStyle, sel).then(
                        created => {
                          if (created) toast.success(ebooksT("reading.highlighted"));
                        }
                      );
                    }}
                    onClickAnnotation={annId => {
                      setPendingEpubSel(null);
                      setSelectedAnnId(prev => (prev === annId ? null : annId));
                    }}
                    onFootnotePreview={fn => {
                      setFootnote(fn);
                      setFootnotePinned(false);
                    }}
                    onImageClick={img => setLightboxImg(img)}
                    onMarginPinsChange={setMarginPins}
                  />
                ) : null}

                {/* iPad 单栏页边批注栏（216px 虚线分隔，优先按正文行纵坐标对齐） */}
                {showMarginColumn && (
                  <aside className="border-line-1 relative w-[216px] shrink-0 overflow-y-auto border-l border-dashed px-3 py-3">
                    <div className="text-ink-3 mb-2 text-[11.5px] font-bold">
                      {ebooksT("reading.chapterNotes")}
                    </div>
                    {marginPins.length > 0 ? (
                      <div
                        className="relative"
                        style={{
                          minHeight: `${Math.max(360, (marginPins[marginPins.length - 1]?.top ?? 0) + 120)}px`,
                        }}
                      >
                        {marginPins.map(({ annotation, top }) => (
                          <BookMarginNote
                            key={annotation.id}
                            annotation={annotation}
                            top={top}
                            onEdit={setEditingNoteAnnId}
                          />
                        ))}
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {annotations
                          .filter(
                            a =>
                              a.spineIndex === currentSpineIndex &&
                              annotationNotePlainText(a.notes).length > 0
                          )
                          .map(ann => (
                            <BookMarginNote
                              key={ann.id}
                              annotation={ann}
                              onEdit={setEditingNoteAnnId}
                            />
                          ))}
                      </div>
                    )}
                  </aside>
                )}
              </div>

              {/* PDF 区域框选动作浮卡（摘图入笔记 / AI 解读公式） */}
              {pendingPdfSnip && (
                <div
                  role="dialog"
                  aria-label={ebooksT("reading.capture")}
                  className="bg-surface border-line-1 shadow-float absolute bottom-4 left-1/2 z-30 flex w-[min(360px,calc(100%-24px))] -translate-x-1/2 flex-col gap-2.5 rounded-[18px] border p-3.5"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-ink-1 text-[12.5px] font-bold">
                      {ebooksT("reading.captured", { page: pendingPdfSnip.pageIndex + 1 })}
                    </span>
                    <button
                      type="button"
                      onClick={() => setPendingPdfSnip(null)}
                      className="text-ink-2 grid h-6 w-6 place-items-center rounded-lg"
                    >
                      <X size={14} />
                    </button>
                  </div>
                  <div className="border-line-2 max-h-32 overflow-hidden rounded-xl border bg-white p-1.5">
                    <img
                      src={pendingPdfSnip.dataUrl}
                      alt={ebooksT("reading.snapshot")}
                      className="mx-auto max-h-28 object-contain"
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        const snip = pendingPdfSnip;
                        setPendingPdfSnip(null);
                        void (async () => {
                          try {
                            const context = await captureContentWriteContext();
                            const res = await fetch(snip.dataUrl);
                            const buf = new Uint8Array(await res.arrayBuffer());
                            const uploadedPath = await uploadBookBinary(
                              `pdf_snip_${book.id}_p${snip.pageIndex + 1}_${Date.now()}.png`,
                              buf,
                              "image/png",
                              context
                            );
                            assertContentWriteContext(context);
                            await handleExcerptToDoc({
                              quote: "",
                              get label() {
                                return ebooksT("reading.figureLabel", {
                                  title: book.title,
                                  page: snip.pageIndex + 1,
                                });
                              },
                              pageNumber: snip.pageIndex + 1,
                              imageUrl: uploadedPath,
                            });
                          } catch {
                            toast.error(ebooksT("reading.snapshotFailed"));
                          }
                        })();
                      }}
                      className="bg-accent text-ink-inverse inline-flex h-9 flex-1 items-center justify-center gap-1.5 rounded-xl px-3 text-[12.5px] font-bold whitespace-nowrap"
                    >
                      <FileText size={14} />
                      <span>{ebooksT("reading.addImage")}</span>
                    </button>
                    {MOBILE_AI_ENABLED && (
                      <button
                        type="button"
                        onClick={() => {
                          const snip = pendingPdfSnip;
                          setPendingPdfSnip(null);
                          const img = dataUrlToAiImage(snip.dataUrl);
                          if (!img) {
                            toast.error(t("snip.failed"));
                            return;
                          }
                          void triggerQuickAi(
                            ebooksT("reading.figureQuestion", {
                              title: book.title,
                              page: snip.pageIndex + 1,
                            }),
                            "explain",
                            undefined,
                            img ? [img] : undefined
                          );
                        }}
                        className="border-line-1 bg-accent-soft text-accent-text inline-flex h-9 flex-1 items-center justify-center gap-1.5 rounded-xl border px-3 text-[12.5px] font-bold whitespace-nowrap"
                      >
                        <Sparkles size={14} />
                        <span>{ebooksT("reading.explainFigure")}</span>
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* 脚注预读卡（不透明，支持钉住对照） */}
              {footnote && (
                <div
                  role="dialog"
                  aria-label={ebooksT("reading.footnote")}
                  className="bg-surface border-line-1 shadow-float absolute bottom-4 left-1/2 z-30 flex w-[min(350px,calc(100%-24px))] -translate-x-1/2 flex-col gap-2 rounded-[18px] border p-3.5"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-ink-1 text-[12.5px] font-bold">{footnote.title}</span>
                    <button
                      type="button"
                      onClick={() => {
                        setFootnote(null);
                        setFootnotePinned(false);
                      }}
                      className="text-ink-2 grid h-6 w-6 place-items-center rounded-lg"
                    >
                      <X size={14} />
                    </button>
                  </div>
                  <div className="text-ink-2 max-h-36 overflow-y-auto text-[13px] leading-relaxed">
                    {footnote.text}
                  </div>
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => {
                        if (currentCfi) {
                          setJumpBack({
                            cfi: currentCfi,
                            label: currentChapterTitle || `${progressPct}%`,
                          });
                        }
                        const href = footnote.href;
                        setFootnote(null);
                        setFootnotePinned(false);
                        void epubRef.current?.goTo(href);
                      }}
                      className="text-accent-text text-[12.5px] font-semibold"
                    >
                      {ebooksT("reading.visitNote")}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setFootnotePinned(v => {
                          const next = !v;
                          toast.info(
                            next ? ebooksT("reading.pinnedHint") : ebooksT("reading.unpinned")
                          );
                          return next;
                        });
                      }}
                      className={cn(
                        "inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[12px] font-semibold",
                        footnotePinned ? "bg-accent-soft text-accent-text" : "text-ink-3"
                      )}
                    >
                      <Pin size={12} />
                      <span>
                        {footnotePinned ? ebooksT("reading.pinned") : ebooksT("reading.pin")}
                      </span>
                    </button>
                  </div>
                </div>
              )}

              {/* 问 AI 轻气泡（不透明） */}
              <BookQuickAiPopover
                open={quickAi.open}
                action={quickAi.action}
                content={quickAi.content}
                loading={quickAi.loading}
                saving={
                  upsertAnnotationMutation.isPending &&
                  upsertAnnotationMutation.variables.id === quickAi.annId
                }
                error={quickAi.error}
                onChangeAction={act =>
                  void triggerQuickAi(
                    quickAi.quote,
                    act,
                    quickAi.annId,
                    quickAi.images,
                    undefined,
                    quickAi.position
                  )
                }
                onSaveAsNote={
                  quickAi.annId ? () => void saveQuickAiNote().catch(reportFailure) : undefined
                }
                onPromoteToChat={() => {
                  const q = ebooksT("reading.discuss", { quote: quickAi.quote });
                  setQuickAi(prev => ({ ...prev, open: false }));
                  prefs.setRightTab("ai");
                  setRightOpen(true);
                  quickRequest.cancel();
                  bookChat.promote({
                    text: [q, quickAi.content].filter(Boolean).join("\n\n"),
                    images: quickAi.images?.map(
                      image => `data:${image.mimeType};base64,${image.data}`
                    ),
                    reading: bookChatSource(
                      book,
                      quickAi.position ?? readingPosition,
                      prefs.aiIncludeAnnotations ? annotations : []
                    ),
                  });
                }}
                onCopy={() => {
                  void copyReaderText(quickAi.content, ebooksT("reading.replyCopied"));
                }}
                onClose={() => {
                  quickRequest.cancel();
                  setQuickAi(prev => ({ ...prev, open: false }));
                }}
              />

              {/* 跳转返回胶囊 */}
              {jumpBack && (
                <button
                  type="button"
                  onClick={() => {
                    const target = jumpBack.cfi;
                    setJumpBack(null);
                    void epubRef.current?.goTo(target);
                  }}
                  className="bg-surface border-line-1 shadow-lift text-ink-1 absolute bottom-3.5 left-3.5 z-20 inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-[12px] font-semibold"
                >
                  <Undo2 size={13} />
                  <span>
                    {ebooksT("reading.back")}
                    {jumpBack.label}
                  </span>
                </button>
              )}
            </>
          )}
        </div>

        {/* iPad 横屏右停靠栏（关联笔记 / AI 伴读） */}
        {isWide && rightOpen && !bytesPending && (
          <aside className="border-line-1 bg-surface z-10 w-[360px] shrink-0 border-l">
            {companion}
          </aside>
        )}
      </div>

      {/* 底部不透明阅读 HUD */}
      {showHud && !bytesPending && (
        <footer
          data-page-footer="true"
          className="border-line-1 bg-surface z-20 shrink-0 space-y-2 border-t px-3.5 pt-2.5"
          style={{ paddingBottom: "calc(12px + var(--mobile-screen-safe-bottom))" }}
        >
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() =>
                kind === "pdf" ? pdfRef.current?.prevPage() : epubRef.current?.prev()
              }
              aria-label={ebooksT("reading.previous")}
              className="text-ink-2 hover:bg-hover grid h-7 w-7 shrink-0 place-items-center rounded-lg"
            >
              <ChevronLeft size={16} />
            </button>
            <input
              type="range"
              min={0}
              max={kind === "pdf" ? Math.max(0, pdfPageCount - 1) : 100}
              value={kind === "pdf" ? pdfPageIndex : progressPct}
              onChange={e => {
                const v = Number(e.target.value);
                if (kind === "pdf") {
                  pdfRef.current?.goToPage(v);
                } else {
                  void epubRef.current?.goToFraction(v / 100);
                }
              }}
              className="accent-accent h-1 flex-1 cursor-pointer"
              aria-label={ebooksT("reading.progress")}
            />
            <span className="text-ink-2 min-w-[46px] text-center font-mono text-[12px] tabular-nums">
              {kind === "pdf" ? `${pdfPageIndex + 1}/${pdfPageCount}` : `${progressPct}%`}
            </span>
            <button
              type="button"
              onClick={() =>
                kind === "pdf" ? pdfRef.current?.nextPage() : epubRef.current?.next()
              }
              aria-label={ebooksT("reading.next")}
              className="text-ink-2 hover:bg-hover grid h-7 w-7 shrink-0 place-items-center rounded-lg"
            >
              <ChevronRight size={16} />
            </button>
          </div>

          {inkActive ? (
            <div ref={setInkToolbar} className="w-full min-w-0" />
          ) : (
            <div
              className={cn(
                "flex items-center",
                isPhone ? "justify-between gap-1" : "justify-center gap-4"
              )}
            >
              <button
                type="button"
                onClick={() => setLeftOpen(v => !v)}
                className={cn(
                  "flex flex-col items-center gap-0.5 rounded-[10px] py-1 text-[11px] font-semibold whitespace-nowrap transition-colors",
                  isPhone ? "min-w-0 flex-1 px-1" : "min-w-[60px] px-2",
                  leftOpen ? "bg-accent-soft text-accent-text" : "text-ink-2 hover:bg-hover"
                )}
              >
                <List size={18} />
                <span>{t("reader.toc")}</span>
              </button>

              {kind === "pdf" ? (
                <>
                  <button
                    type="button"
                    onClick={() => pdfRef.current?.cycleZoom()}
                    className={cn(
                      "text-ink-2 hover:bg-hover flex flex-col items-center gap-0.5 rounded-[10px] py-1 text-[11px] font-semibold whitespace-nowrap",
                      isPhone ? "min-w-0 flex-1 px-1" : "min-w-[60px] px-2"
                    )}
                  >
                    <ZoomIn size={18} />
                    <span>{pdfZoomPct}%</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setPdfSnipActive(pdfRef.current?.toggleSnapshotMode() ?? false)}
                    className={cn(
                      "flex flex-col items-center gap-0.5 rounded-[10px] py-1 text-[11px] font-semibold whitespace-nowrap",
                      isPhone ? "min-w-0 flex-1 px-1" : "min-w-[60px] px-2",
                      pdfSnipActive
                        ? "bg-accent-soft text-accent-text"
                        : "text-ink-2 hover:bg-hover"
                    )}
                  >
                    <Crop size={18} />
                    <span>{t("reader.boxSelect")}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={t("reader.handwriting")}
                    disabled={!ready}
                    onClick={() => {
                      if (pdfSnipActive) pdfRef.current?.toggleSnapshotMode();
                      pdfRef.current?.clearSelection();
                      setPdfSnipActive(false);
                      setPendingPdfSnip(null);
                      setPendingPdfSel(null);
                      setSelectedAnnId(null);
                      setInkActive(true);
                    }}
                    className={cn(
                      "text-ink-2 hover:bg-hover flex flex-col items-center gap-0.5 rounded-[10px] py-1 text-[11px] font-semibold whitespace-nowrap disabled:opacity-50",
                      isPhone ? "min-w-0 flex-1 px-1" : "min-w-[60px] px-2"
                    )}
                  >
                    <PenTool size={18} />
                    <span>{t("reader.handwriting")}</span>
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => setTypoOpen(true)}
                    className={cn(
                      "text-ink-2 hover:bg-hover flex flex-col items-center gap-0.5 rounded-[10px] py-1 text-[11px] font-semibold whitespace-nowrap",
                      isPhone ? "min-w-0 flex-1 px-1" : "min-w-[60px] px-2"
                    )}
                  >
                    <Type size={18} />
                    <span>{t("reader.typography")}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => prefs.toggleContinuousHighlight()}
                    className={cn(
                      "flex flex-col items-center gap-0.5 rounded-[10px] py-1 text-[11px] font-semibold whitespace-nowrap",
                      isPhone ? "min-w-0 flex-1 px-1" : "min-w-[60px] px-2",
                      prefs.continuousHighlight
                        ? "bg-accent-soft text-accent-text"
                        : "text-ink-2 hover:bg-hover"
                    )}
                  >
                    <Highlighter size={18} />
                    <span>{t("reader.continuous")}</span>
                  </button>
                </>
              )}

              <button
                type="button"
                onClick={() => {
                  if (rightOpen && prefs.rightTab === "note") {
                    setRightOpen(false);
                  } else {
                    prefs.setRightTab("note");
                    setRightOpen(true);
                  }
                }}
                className={cn(
                  "relative flex flex-col items-center gap-0.5 rounded-[10px] py-1 text-[11px] font-semibold whitespace-nowrap",
                  isPhone ? "min-w-0 flex-1 px-1" : "min-w-[60px] px-2",
                  rightOpen && prefs.rightTab === "note"
                    ? "bg-accent-soft text-accent-text"
                    : "text-ink-2 hover:bg-hover"
                )}
              >
                <FileText size={18} />
                <span>{t("reader.notes")}</span>
                {relatedDocs.length > 0 && (
                  <span className="bg-accent text-ink-inverse absolute top-0.5 right-[calc(50%-18px)] grid h-[15px] min-w-[15px] place-items-center rounded-full px-1 text-[9.5px] font-bold">
                    {relatedDocs.length}
                  </span>
                )}
              </button>

              {MOBILE_AI_ENABLED && (
                <button
                  type="button"
                  onClick={() => {
                    if (rightOpen && prefs.rightTab === "ai") {
                      setRightOpen(false);
                    } else {
                      prefs.setRightTab("ai");
                      setRightOpen(true);
                    }
                  }}
                  className={cn(
                    "flex flex-col items-center gap-0.5 rounded-[10px] py-1 text-[11px] font-semibold whitespace-nowrap",
                    isPhone ? "min-w-0 flex-1 px-1" : "min-w-[60px] px-2",
                    rightOpen && prefs.rightTab === "ai"
                      ? "bg-accent-soft text-accent-text"
                      : "text-ink-2 hover:bg-hover"
                  )}
                >
                  <Sparkles size={18} />
                  <span>{t("reader.ai")}</span>
                </button>
              )}
            </div>
          )}
        </footer>
      )}

      {/* 手机 & iPad 竖屏：目录与标注抽屉 */}
      {!isWide && (
        <AdaptiveDrawerSheet
          open={leftOpen}
          fillHeight
          title={ebooksT("reading.contentsMarks")}
          onClose={() => setLeftOpen(false)}
        >
          <BookLeftPanelContent
            tab={prefs.leftTab}
            onTabChange={prefs.setLeftTab}
            toc={toc}
            activeTocHref={currentHref}
            activeChapterTitle={currentChapterTitle}
            annotations={annotations}
            bookmarks={bookmarks}
            relatedDocs={relatedDocs}
            onSelectToc={item => {
              if (kind === "pdf" && typeof item.pageIndex === "number") {
                pdfRef.current?.goToPage(item.pageIndex);
              } else if (item.href) {
                void epubRef.current?.goTo(item.href);
              }
              setLeftOpen(false);
            }}
            onSelectAnnotation={ann => {
              setSelectedAnnId(ann.id);
              if (kind === "pdf") pdfRef.current?.goToPage(ann.pageNum, { flash: true });
              else if (ann.cfi) void epubRef.current?.goTo(ann.cfi, { flash: true });
              setLeftOpen(false);
            }}
            onSelectBookmark={bm => {
              if (kind === "pdf" && bm.pageNum >= 0)
                pdfRef.current?.goToPage(bm.pageNum, { flash: true });
              else if (bm.cfi) void epubRef.current?.goTo(bm.cfi, { flash: true });
              setLeftOpen(false);
            }}
            onDeleteBookmark={
              bookmarkBusy
                ? undefined
                : bm =>
                    deleteBookmarkMutation.mutate(
                      { kind, id: bm.id, bookId: id, origin, expectedUpdateTime: bm.updateTime },
                      { onError: reportFailure }
                    )
            }
            onOpenExport={() => {
              setLeftOpen(false);
              setExportOpen(true);
            }}
            onOpenRelatedDoc={doc => {
              setLeftOpen(false);
              void switchDocument(doc);
            }}
            onCreateRelatedDoc={docKind => {
              setLeftOpen(false);
              void handleCreateRelatedDoc(docKind);
            }}
            onLinkExistingDoc={() => {
              setLeftOpen(false);
              setLinkDocOpen(true);
            }}
            onOpenAiTab={() => {
              setLeftOpen(false);
              prefs.setRightTab("ai");
              setRightOpen(true);
            }}
          />
        </AdaptiveDrawerSheet>
      )}

      {/* 手机 & iPad 竖屏：关联笔记 & AI 伴读抽屉 */}
      {!isWide && (
        <Activity mode={phase === "active" ? "visible" : "hidden"}>
          <AdaptiveDrawerSheet open={rightOpen} fillHeight onClose={() => setRightOpen(false)}>
            {companion}
          </AdaptiveDrawerSheet>
        </Activity>
      )}

      {/* 排版 Aa Sheet */}
      <TypographySheet
        canSpread={canSpread}
        open={typoOpen}
        prefs={prefs.typography}
        onPatch={prefs.patchTypography}
        onReset={prefs.resetTypography}
        onClose={() => setTypoOpen(false)}
      />

      {/* 书目信息与状态 Sheet */}
      <EbookMetaSheet
        open={metaOpen}
        book={book}
        onClose={() => setMetaOpen(false)}
        onOpenExport={() => setExportOpen(true)}
      />

      {/* 导出标注 Sheet */}
      <EbookExportSheet
        open={exportOpen}
        book={book}
        annotations={annotations}
        onClose={() => setExportOpen(false)}
      />

      {/* 页边批注编辑 Sheet */}
      <BookNoteSheet
        open={Boolean(editingNoteAnn)}
        annotation={editingNoteAnn}
        scope={fileKey}
        key={JSON.stringify([fileKey, editingNoteAnn?.id, editingNoteAnn?.createTime])}
        onSaveNotes={(ann, notePatch) =>
          upsertAnnotationMutation.mutateAsync({
            id: ann.id,
            kind,
            bookId: id,
            origin,
            expectedUpdateTime: ann.updateTime,
            notePatch,
          })
        }
        onExcerptToDoc={ann =>
          void handleExcerptToDoc({
            ...annotationExcerpt(ann),
            label: `《${book.title}》· ${ann.chapterTitle}`,
          })
        }
        onClose={() => setEditingNoteAnnId(null)}
      />

      {/* TXT 事后重分章 Sheet */}
      {book.format === "txt" && (
        <TxtSplitSheet
          key={book.parseOptions ?? "default"}
          open={resplitOpen}
          submitting={resplitting}
          fileName={book.fileName}
          bytes={bytes}
          initialOptions={parseEbookParseOptionsJson(book.parseOptions)?.txt}
          isResplit
          existingAnnotationCount={annotations.length}
          onClose={() => {
            resplitAbort.current?.abort();
            setResplitOpen(false);
          }}
          onConfirm={handleResplitTxt}
        />
      )}

      {/* 更多菜单 */}
      <BottomSheet open={moreOpen} title={t("reader.moreTitle")} onClose={() => setMoreOpen(false)}>
        <div className="space-y-2 pb-2">
          {kind === "pdf" && !bytesPending && (
            <div className="border-line-2 space-y-2 border-b pb-2.5">
              <div className="text-ink-3 px-1 text-[11.5px] font-bold">
                {ebooksT("reading.pdfLayout")}
              </div>
              <div className="grid grid-cols-4 gap-1.5">
                {(
                  [
                    {
                      key: "paper",
                      get label() {
                        return ebooksT("reading.warm");
                      },
                      bg: "#fffdf9",
                      fg: "#43392c",
                    },
                    {
                      key: "white",
                      get label() {
                        return ebooksT("reading.white");
                      },
                      bg: "#ffffff",
                      fg: "#242424",
                    },
                    {
                      key: "green",
                      get label() {
                        return ebooksT("reading.green");
                      },
                      bg: "#e9f2e6",
                      fg: "#243326",
                    },
                    {
                      key: "night",
                      get label() {
                        return ebooksT("reading.night");
                      },
                      bg: "#1d1a16",
                      fg: "#e4dac8",
                    },
                  ] as Array<{ key: EbookPageTheme; label: string; bg: string; fg: string }>
                ).map(item => (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => prefs.patchTypography({ pageTheme: item.key })}
                    style={{ background: item.bg, color: item.fg }}
                    className={cn(
                      "h-9 rounded-xl border text-[12.5px] font-bold",
                      prefs.typography.pageTheme === item.key
                        ? "border-accent ring-accent/35 ring-1"
                        : "border-line-1"
                    )}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <div className="flex gap-2">
                {!isPhone && (
                  <button
                    type="button"
                    onClick={() => {
                      const next = pdfRef.current?.toggleSpread() ?? false;
                      setPdfSpread(next);
                      setMoreOpen(false);
                    }}
                    className="border-line-1 bg-surface text-ink-1 hover:bg-hover inline-flex h-9 flex-1 items-center justify-center gap-1.5 rounded-xl border text-[12.5px] font-semibold"
                  >
                    <Columns2 size={15} />
                    <span>{pdfSpread ? ebooksT("reading.single") : ebooksT("reading.spread")}</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    pdfRef.current?.rotateClockwise();
                    setMoreOpen(false);
                  }}
                  className="border-line-1 bg-surface text-ink-1 hover:bg-hover inline-flex h-9 flex-1 items-center justify-center gap-1.5 rounded-xl border text-[12.5px] font-semibold"
                >
                  <RotateCw size={15} />
                  <span>{ebooksT("reading.rotate")}</span>
                </button>
              </div>
            </div>
          )}

          <div className="space-y-1">
            <button
              type="button"
              onClick={() => {
                setMoreOpen(false);
                setMetaOpen(true);
              }}
              className="text-ink-1 hover:bg-hover flex w-full items-center gap-2.5 rounded-xl px-3 py-2.5 text-[14px] font-medium"
            >
              <Info size={16} className="text-ink-2 shrink-0" />
              <span>{ebooksT("reading.metadata")}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setMoreOpen(false);
                setExportOpen(true);
              }}
              className="text-ink-1 hover:bg-hover flex w-full items-center gap-2.5 rounded-xl px-3 py-2.5 text-[14px] font-medium"
            >
              <Download size={16} className="text-ink-2 shrink-0" />
              <span>{ebooksT("reading.export")}</span>
            </button>
            {book.format === "txt" && bytes && (
              <button
                type="button"
                onClick={() => {
                  setMoreOpen(false);
                  setResplitOpen(true);
                }}
                className="text-ink-1 hover:bg-hover flex w-full items-center gap-2.5 rounded-xl px-3 py-2.5 text-[14px] font-medium"
              >
                <Scissors size={16} className="text-ink-2 shrink-0" />
                <span>{ebooksT("reading.split")}</span>
              </button>
            )}
            {!isPhone && (
              <button
                type="button"
                onClick={() => {
                  prefs.toggleTabletRailInReader();
                  setMoreOpen(false);
                }}
                className="text-ink-1 hover:bg-hover flex w-full items-center gap-2.5 rounded-xl px-3 py-2.5 text-[14px] font-medium"
              >
                <PanelLeft size={16} className="text-ink-2 shrink-0" />
                <span>
                  {prefs.showTabletRailInReader
                    ? ebooksT("reading.hideRail")
                    : ebooksT("reading.showRail")}
                </span>
              </button>
            )}
            <button
              type="button"
              disabled={!ready}
              onClick={() => {
                setMoreOpen(false);
                setHudVisible(false);
              }}
              className="text-ink-1 hover:bg-hover flex w-full items-center gap-2.5 rounded-xl px-3 py-2.5 text-[14px] font-medium"
            >
              <MoreHorizontal size={16} className="text-ink-2 shrink-0" />
              <span>{ebooksT("reading.hideTools")}</span>
            </button>
          </div>
        </div>
      </BottomSheet>

      {/* 关联已有文章或卡片 */}
      <BookLinkDocSheet
        open={linkDocOpen}
        existingDocs={relatedDocs}
        onClose={() => setLinkDocOpen(false)}
        onSelect={async ({ docKind, docId, title }) => {
          await linkRelatedMutation.mutateAsync({
            kind,
            bookId: id,
            dstKind: docKind,
            dstId: String(docId),
          });
          setLinkDocOpen(false);
          toast.success(ebooksT("reading.linked", { title: title }));
        }}
      />

      {/* 插图全屏灯箱（真实图片拷贝 / 摘图入笔记 / 多模态 AI 解读） */}
      {lightboxImg && (
        <div className="pt-safe fixed inset-0 z-50 flex flex-col bg-[#1a1714] px-4 pb-[calc(1rem+var(--mobile-overlay-bottom))] text-[#ece2d0]">
          <div className="flex items-center justify-between">
            <span className="truncate text-[13.5px] font-semibold">
              {lightboxImg.alt || ebooksT("reading.image")}
            </span>
            <button
              type="button"
              onClick={() => setLightboxImg(null)}
              className="inline-flex h-9 items-center gap-1 rounded-xl bg-white/12 px-3 text-[13px] font-semibold"
            >
              <X size={16} />
              <span>{ebooksT("reading.close")}</span>
            </button>
          </div>
          <div className="flex min-h-0 flex-1 items-center justify-center p-4">
            <img
              src={lightboxImg.src}
              alt={lightboxImg.alt}
              className="max-h-full max-w-full rounded-xl object-contain"
            />
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2.5">
            <button
              type="button"
              onClick={() => {
                void copyReaderImage(lightboxImg);
              }}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-white/12 px-3.5 text-[12.5px] font-semibold"
            >
              <Copy size={14} />
              <span>{ebooksT("reading.copyImage")}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                const target = lightboxImg;
                setLightboxImg(null);
                void (async () => {
                  const context = await captureContentWriteContext();
                  const loaded = await imageSrcToAiImage(target.src);
                  if (!loaded) throw new Error("EBOOK_IMAGE_MISSING");
                  const ext = loaded.mimeType.includes("png")
                    ? "png"
                    : loaded.mimeType.includes("webp")
                      ? "webp"
                      : "jpg";
                  const imageUrl = await uploadBookBinary(
                    `ebook_fig_${book.id}_${Date.now()}.${ext}`,
                    loaded.bytes,
                    loaded.mimeType,
                    context
                  );
                  assertContentWriteContext(context);
                  await handleExcerptToDoc({
                    quote: "",
                    label: `《${book.title}》· ${currentChapterTitle || `${progressPct}%`}`,
                    imageUrl,
                  });
                })().catch(() => toast.error(t("excerpt.failed")));
              }}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-white/12 px-3.5 text-[12.5px] font-semibold"
            >
              <FileText size={14} />
              <span>{ebooksT("reading.addImage")}</span>
            </button>
            {MOBILE_AI_ENABLED && (
              <button
                type="button"
                onClick={() => {
                  const target = lightboxImg;
                  const alt = target.alt || ebooksT("reading.chapterImage");
                  setLightboxImg(null);
                  void (async () => {
                    const ctrl = quickRequest.start();
                    const loaded = await imageSrcToAiImage(target.src, ctrl.signal);
                    if (!quickRequest.current(ctrl)) return;
                    if (!loaded) {
                      toast.error(t("snip.failed"));
                      return;
                    }
                    await triggerQuickAi(
                      ebooksT("reading.imageQuestion", { title: book.title, alt: alt }),
                      "explain",
                      undefined,
                      [loaded.aiImage],
                      ctrl
                    );
                  })();
                }}
                className="bg-accent inline-flex h-9 items-center gap-1.5 rounded-xl px-3.5 text-[12.5px] font-semibold text-white"
              >
                <Sparkles size={14} />
                <span>{ebooksT("reading.explainImage")}</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
