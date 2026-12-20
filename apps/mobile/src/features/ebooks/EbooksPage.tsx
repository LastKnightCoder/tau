import { useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  ArrowUpDown,
  BookOpen,
  Check,
  CheckSquare,
  ChevronLeft,
  Cloud,
  Info,
  LayoutGrid,
  List,
  MoreHorizontal,
  Pencil,
  Plus,
  Search,
  SlidersHorizontal,
  Tag,
  Trash2,
  X,
} from "lucide-react";
import { cn } from "@tau/ui";
import BottomSheet from "../../components/BottomSheet";
import MobileConfirmDialog from "../../components/MobileConfirmDialog";
import { resolveLocalMediaSource } from "../../components/editor/localMedia";
import { toast } from "../../components/toast";
import { useWindowClass } from "../../router/windowClass";
import {
  getBookDeleteImpact,
  type BookDeleteImpact,
  type BookKind,
  type BookReadingStatus,
  type BookRef,
  type UnifiedBookEntry,
} from "../../services/ebooks";
import { EbookImportSheet } from "./components/EbookImportSheet";
import { EbookMetaSheet } from "./components/EbookMetaSheet";
import { bookErrorMessage, ebooksT, useEbooksI18n } from "./i18n";
import { readCachedPdfThumbnail } from "./importBookFile";
import {
  availableBookFormats,
  buildBookTagTree,
  coverGradientForBook,
  DEFAULT_BOOK_FILTER,
  filterBooks,
  readingStatusLabel,
  type BookFilterState,
  type BookSortKey,
  type BookStatusFilter,
  type BookViewMode,
} from "./model";
import { useBookDetailQuery, useBooksQuery, useEbookMutations } from "./queries";

interface EbooksPageProps {
  onBack: () => void;
  onOpenBook: (kind: BookKind, id: number) => void;
}

function useResolvedCoverUrl(coverPath: string | null): string {
  const [url, setUrl] = useState("");
  useEffect(() => {
    let active = true;
    if (!coverPath) {
      setUrl("");
      return;
    }
    if (/^(data:|blob:|https?:)/i.test(coverPath)) {
      setUrl(coverPath);
      return;
    }
    void resolveLocalMediaSource(coverPath, { thumbnail: true })
      .then(resolved => {
        if (active) setUrl(resolved || "");
      })
      .catch(() => {
        if (active) setUrl("");
      });
    return () => {
      active = false;
    };
  }, [coverPath]);
  return url;
}

function BookCoverArt({ book, compact = false }: { book: UnifiedBookEntry; compact?: boolean }) {
  const coverUrl = useResolvedCoverUrl(book.coverPath);
  const pdfThumb = useMemo(
    () => (book.kind === "pdf" && !coverUrl ? readCachedPdfThumbnail(book) : null),
    [book, coverUrl]
  );
  const resolvedImg = coverUrl || pdfThumb || "";
  const pct = Math.round(Math.max(0, Math.min(1, book.progress)) * 100);

  if (resolvedImg) {
    return (
      <div className="relative h-full w-full overflow-hidden bg-white">
        <img
          src={resolvedImg}
          alt={book.title}
          className="h-full w-full object-cover"
          loading="lazy"
        />
        {pct > 0 && pct < 100 && (
          <div className="absolute right-0 bottom-0 left-0 h-[3px] bg-black/15">
            <div className="bg-accent h-full" style={{ width: `${pct}%` }} />
          </div>
        )}
      </div>
    );
  }

  if (book.format === "pdf") {
    return (
      <div className="border-line-1 relative flex h-full w-full flex-col justify-between border bg-[#fffdf9] p-[11%] text-[#3a3228]">
        <div className="min-w-0">
          <div className="truncate text-[8.5px] tracking-wide opacity-70">
            {book.publisher || "PDF"}
          </div>
          <div
            className={cn(
              "mt-1 line-clamp-3 font-serif leading-snug font-bold",
              compact ? "line-clamp-2 text-[10px]" : "text-[11.5px]"
            )}
          >
            {book.title}
          </div>
          {!compact && (
            <div className="mt-2 space-y-1 opacity-35">
              <div className="h-[2px] w-[90%] rounded bg-[#6a5c49]" />
              <div className="h-[2px] w-[76%] rounded bg-[#6a5c49]" />
              <div className="h-[2px] w-[84%] rounded bg-[#6a5c49]" />
            </div>
          )}
        </div>
        <div className="truncate text-[9px] opacity-75">{book.author || ""}</div>
        {pct > 0 && pct < 100 && (
          <div className="absolute right-0 bottom-0 left-0 h-[3px] bg-black/10">
            <div className="bg-accent h-full" style={{ width: `${pct}%` }} />
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      className="relative flex h-full w-full flex-col justify-between p-[11%] text-[#fffdf9]"
      style={{ background: coverGradientForBook(book.key) }}
    >
      <div
        className="pointer-events-none absolute top-0 bottom-0 left-0 w-[7%]"
        style={{
          background:
            "linear-gradient(90deg, rgba(0,0,0,0.22), rgba(255,255,255,0.08), transparent)",
        }}
      />
      <div className="truncate text-[8.5px] tracking-wider uppercase opacity-75">
        {book.format.toUpperCase()}
      </div>
      <div
        className={cn(
          "line-clamp-3 font-serif leading-snug font-bold",
          compact ? "line-clamp-2 text-[10px]" : "text-[11.5px]"
        )}
      >
        {book.title}
      </div>
      <div className="truncate text-[9px] opacity-80">{book.author || ""}</div>
      {pct > 0 && pct < 100 && (
        <div className="absolute right-0 bottom-0 left-0 h-[3px] bg-black/15">
          <div className="bg-accent h-full" style={{ width: `${pct}%` }} />
        </div>
      )}
    </div>
  );
}

function bookMetaLine(book: UnifiedBookEntry): string {
  const pct = Math.round(book.progress * 100);
  const prog =
    book.format === "pdf" && book.pageCount
      ? ebooksT("page.of", { page: book.lastPage ?? 1, total: book.pageCount })
      : pct > 0
        ? `${pct}%`
        : ebooksT("book.unread");
  const parts = [
    book.author,
    book.format.toUpperCase(),
    prog,
    book.annotationCount > 0 ? ebooksT("book.marks", { count: book.annotationCount }) : null,
    book.filePending ? ebooksT("book.pending") : null,
  ].filter(Boolean);
  return parts.join(" · ");
}

export function EbooksPage({ onBack, onOpenBook }: EbooksPageProps) {
  const { t } = useEbooksI18n();
  const windowClass = useWindowClass();
  const isPhone = windowClass === "compact";
  const isWide = windowClass === "wide";

  const { data, isLoading } = useBooksQuery();
  const {
    batchUpdateMutation,
    deleteBatchMutation,
    renameTagMutation,
    deleteTagMutation,
    updateMetaMutation,
  } = useEbookMutations();

  const [viewMode, setViewMode] = useState<BookViewMode>("grid");
  const [filter, setFilter] = useState<BookFilterState>(DEFAULT_BOOK_FILTER);
  const [selecting, setSelecting] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [filterSheetOpen, setFilterSheetOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [batchTagOpen, setBatchTagOpen] = useState(false);
  const [batchTagInput, setBatchTagInput] = useState("");
  const [deleteImpact, setDeleteImpact] = useState<BookDeleteImpact | null>(null);
  const [pendingDeleteRefs, setPendingDeleteRefs] = useState<BookRef[]>([]);
  const [managingTag, setManagingTag] = useState<string | null>(null);
  const [renameTagDraft, setRenameTagDraft] = useState("");
  const [contextBook, setContextBook] = useState<UnifiedBookEntry | null>(null);
  const [metaTarget, setMetaBook] = useState<UnifiedBookEntry | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressedRef = useRef(false);
  const longPressOriginRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(
    () => () => {
      if (longPressTimerRef.current !== null) {
        window.clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = null;
      }
    },
    []
  );

  const items = useMemo(() => data?.items ?? [], [data?.items]);
  const detail = useBookDetailQuery(metaTarget?.kind ?? "ebook", metaTarget?.id ?? 0).data;
  const metaBook = (detail ? [detail, ...items] : items).find(
    book =>
      book.key === metaTarget?.key &&
      book.createTime === metaTarget.createTime &&
      book.sourceId === metaTarget.sourceId
  );
  const counts = data?.counts ?? { all: 0, reading: 0, unread: 0, done: 0, archived: 0 };
  const continueItems = data?.continueItems ?? [];

  const formats = useMemo(() => availableBookFormats(items), [items]);
  const tagTree = useMemo(() => buildBookTagTree(items), [items]);
  const filtered = useMemo(() => filterBooks(items, filter), [items, filter]);

  const visibleKeys = useMemo(() => new Set(filtered.map(book => book.key)), [filtered]);
  const deleteRequest = useRef(0);
  useEffect(() => {
    deleteRequest.current++;
    setSelectedKeys(current =>
      [...current].every(key => visibleKeys.has(key))
        ? current
        : new Set([...current].filter(key => visibleKeys.has(key)))
    );
    setPendingDeleteRefs(current => {
      if (current.every(ref => visibleKeys.has(ref.kind + ":" + ref.id))) return current;
      return [];
    });
  }, [visibleKeys]);

  const selectedRefs = useMemo<BookRef[]>(() => {
    const out: BookRef[] = [];
    for (const item of filtered) {
      if (selectedKeys.has(item.key)) {
        out.push({ kind: item.kind, id: item.id });
      }
    }
    return out;
  }, [filtered, selectedKeys]);

  const allSelected = filtered.length > 0 && filtered.every(book => selectedKeys.has(book.key));
  const hasSelection = selectedRefs.length > 0;
  const hasExtraFilter = filter.format !== "all" || (!isWide && Boolean(filter.tag));

  const exitSelection = () => {
    setSelecting(false);
    setSelectedKeys(new Set());
  };

  const toggleSelect = (key: string) => {
    setSelectedKeys(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (allSelected) setSelectedKeys(new Set());
    else setSelectedKeys(new Set(filtered.map(b => b.key)));
  };

  const handleBatchStatus = async (readingStatus: "done" | "archived") => {
    if (!hasSelection) return;
    try {
      await batchUpdateMutation.mutateAsync({ refs: selectedRefs, readingStatus });
      toast.success(
        readingStatus === "done"
          ? ebooksT("batch.marked", { count: selectedRefs.length })
          : ebooksT("batch.archived", { count: selectedRefs.length })
      );
      exitSelection();
    } catch (err) {
      toast.error(bookErrorMessage(err, ebooksT("actionFailed")));
    }
  };

  const handleApplyBatchTag = async () => {
    const tag = batchTagInput.trim();
    if (!tag || !hasSelection) return;
    try {
      await batchUpdateMutation.mutateAsync({ refs: selectedRefs, addTags: [tag] });
      toast.success(ebooksT("batch.tagged", { count: selectedRefs.length, tag }));
      setBatchTagOpen(false);
      setBatchTagInput("");
      exitSelection();
    } catch (err) {
      toast.error(bookErrorMessage(err, ebooksT("tag.failed")));
    }
  };

  const handleRequestDelete = async (overrideRefs?: BookRef[]) => {
    const refs = overrideRefs ?? selectedRefs;
    if (refs.length === 0) return;
    try {
      const request = ++deleteRequest.current;
      const impact = await getBookDeleteImpact(refs);
      if (request !== deleteRequest.current) return;
      setPendingDeleteRefs(refs);
      setDeleteImpact(impact);
    } catch (err) {
      toast.error(bookErrorMessage(err, ebooksT("delete.checkFailed")));
    }
  };

  const handleConfirmDelete = async () => {
    const refs = pendingDeleteRefs;
    if (!refs.length || refs.some(ref => !visibleKeys.has(ref.kind + ":" + ref.id))) return;
    try {
      await deleteBatchMutation.mutateAsync(refs);
      toast.success(ebooksT("batch.deleted", { count: refs.length }));
      setDeleteImpact(null);
      setPendingDeleteRefs([]);
      exitSelection();
    } catch (err) {
      toast.error(bookErrorMessage(err, ebooksT("delete.failed")));
    }
  };

  const handleRenameTag = async () => {
    const oldTag = managingTag;
    const nextTag = renameTagDraft.trim();
    if (!oldTag || !nextTag || oldTag === nextTag) return;
    try {
      await renameTagMutation.mutateAsync({ from: oldTag, to: nextTag });
      if (filter.tag === oldTag || filter.tag.startsWith(`${oldTag}/`)) {
        setFilter(prev => ({
          ...prev,
          tag: prev.tag === oldTag ? nextTag : `${nextTag}${prev.tag.slice(oldTag.length)}`,
        }));
      }
      toast.success(ebooksT("tag.renamed", { tag: nextTag }));
      setManagingTag(null);
    } catch (err) {
      toast.error(bookErrorMessage(err, ebooksT("tag.renameFailed")));
    }
  };

  const handleDeleteTag = async (tag: string) => {
    try {
      await deleteTagMutation.mutateAsync(tag);
      if (filter.tag === tag || filter.tag.startsWith(`${tag}/`)) {
        setFilter(prev => ({ ...prev, tag: "" }));
      }
      toast.success(ebooksT("tag.deleted", { tag }));
      setManagingTag(null);
    } catch (err) {
      toast.error(bookErrorMessage(err, ebooksT("tag.deleteFailed")));
    }
  };

  const SORT_OPTIONS: readonly { key: BookSortKey; label: string }[] = [
    { key: "recent", label: ebooksT("sort.recent") },
    { key: "added", label: ebooksT("sort.added") },
    { key: "title", label: ebooksT("sort.title") },
    { key: "progress", label: ebooksT("sort.progress") },
  ];

  const cycleSort = () => {
    const idx = SORT_OPTIONS.findIndex(o => o.key === filter.sort);
    const next = SORT_OPTIONS[(idx + 1) % SORT_OPTIONS.length] ?? SORT_OPTIONS[0];
    setFilter(prev => ({ ...prev, sort: next.key }));
  };

  const currentSortLabel = SORT_OPTIONS.find(o => o.key === filter.sort)?.label ?? t("recentOrder");

  const startLongPress = (book: UnifiedBookEntry, e: React.PointerEvent) => {
    if (selecting) return;
    longPressedRef.current = false;
    longPressOriginRef.current = { x: e.clientX, y: e.clientY };
    if (longPressTimerRef.current !== null) window.clearTimeout(longPressTimerRef.current);
    longPressTimerRef.current = window.setTimeout(() => {
      longPressedRef.current = true;
      longPressOriginRef.current = null;
      setContextBook(book);
    }, 480);
  };

  const moveLongPress = (e: React.PointerEvent) => {
    const origin = longPressOriginRef.current;
    if (!origin) return;
    if (Math.hypot(e.clientX - origin.x, e.clientY - origin.y) > 8) {
      cancelLongPress();
    }
  };

  const cancelLongPress = () => {
    longPressOriginRef.current = null;
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  const statusTabs: Array<{ key: BookStatusFilter; label: string; cnt: number }> = [
    { key: "all", label: t("status.all"), cnt: counts.all },
    { key: "reading", label: t("status.reading"), cnt: counts.reading },
    { key: "unread", label: t("status.unread"), cnt: counts.unread },
    { key: "done", label: t("status.done"), cnt: counts.done },
    { key: "archived", label: t("status.archived"), cnt: counts.archived },
  ];

  const batchButtons = (
    <>
      <button
        type="button"
        disabled={!hasSelection}
        onClick={() => setBatchTagOpen(true)}
        className="bg-hover text-ink-1 active:bg-press inline-flex h-[34px] items-center justify-center gap-1 rounded-[10px] px-2.5 text-[12px] font-semibold whitespace-nowrap disabled:opacity-40"
      >
        <Tag size={13} />
        <span>{t("batch.tag")}</span>
      </button>
      <button
        type="button"
        disabled={!hasSelection}
        onClick={() => void handleBatchStatus("done")}
        className="bg-hover text-ink-1 active:bg-press inline-flex h-[34px] items-center justify-center gap-1 rounded-[10px] px-2.5 text-[12px] font-semibold whitespace-nowrap disabled:opacity-40"
      >
        <Check size={13} />
        <span>{t("batch.markDone")}</span>
      </button>
      <button
        type="button"
        disabled={!hasSelection}
        onClick={() => void handleBatchStatus("archived")}
        className="bg-hover text-ink-1 active:bg-press inline-flex h-[34px] items-center justify-center gap-1 rounded-[10px] px-2.5 text-[12px] font-semibold whitespace-nowrap disabled:opacity-40"
      >
        <Archive size={13} />
        <span>{t("batch.archive")}</span>
      </button>
      <button
        type="button"
        disabled={!hasSelection}
        onClick={() => void handleRequestDelete()}
        className="bg-danger-soft text-danger inline-flex h-[34px] items-center justify-center gap-1 rounded-[10px] px-2.5 text-[12px] font-semibold whitespace-nowrap active:opacity-80 disabled:opacity-40"
      >
        <Trash2 size={13} />
        <span>{t("batch.delete")}</span>
      </button>
    </>
  );

  const showContinue =
    !selecting &&
    filter.status === "all" &&
    filter.format === "all" &&
    !filter.tag &&
    !filter.query.trim() &&
    continueItems.length > 0;

  return (
    <div
      className="mobile-kb-screen bg-page flex h-full overflow-hidden"
      style={{ paddingTop: "var(--mobile-screen-safe-top)" }}
    >
      {/* iPad 横屏左侧层级标签树 */}
      {isWide && (
        <aside className="w-[224px] shrink-0 overflow-y-auto px-2.5 pt-3 pb-6">
          <div className="text-ink-3 px-2.5 pb-1.5 text-[12px] font-bold">{t("tags")}</div>
          <button
            type="button"
            onClick={() => {
              setSelectedKeys(new Set());
              setFilter(prev => ({ ...prev, tag: "" }));
            }}
            className={cn(
              "flex h-9 w-full items-center gap-2 rounded-[10px] px-2.5 text-[13px] transition-colors",
              !filter.tag
                ? "bg-surface text-accent-text shadow-card font-bold"
                : "text-ink-2 hover:bg-hover font-medium"
            )}
          >
            <BookOpen size={15} />
            <span className="min-w-0 flex-1 truncate text-left">{t("allBooks")}</span>
            <span className="text-ink-3 text-[11.5px]">{counts.all}</span>
          </button>
          <div className="mt-1 space-y-0.5">
            {tagTree.map(node => {
              const active = filter.tag === node.path;
              return (
                <div
                  key={node.path}
                  className={cn(
                    "group flex h-9 w-full items-center gap-1 rounded-[10px] pr-1.5 text-[13px] transition-colors",
                    active
                      ? "bg-surface text-accent-text shadow-card font-bold"
                      : "text-ink-2 hover:bg-hover font-medium"
                  )}
                  style={{ paddingLeft: `${10 + node.level * 14}px` }}
                >
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedKeys(new Set());
                      setFilter(prev => ({ ...prev, tag: node.path }));
                    }}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    <Tag size={14} className="shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{node.label}</span>
                    <span className="text-ink-3 text-[11.5px]">{node.count}</span>
                  </button>
                  <button
                    type="button"
                    onClick={e => {
                      e.stopPropagation();
                      setManagingTag(node.path);
                      setRenameTagDraft(node.path);
                    }}
                    aria-label={ebooksT("tag.manageOne", { tag: node.path })}
                    className="text-ink-3 hover:bg-press hover:text-ink-1 grid h-6 w-6 shrink-0 place-items-center rounded-md opacity-70 group-hover:opacity-100"
                  >
                    <MoreHorizontal size={13} />
                  </button>
                </div>
              );
            })}
          </div>
        </aside>
      )}

      {/* 主内容纸 */}
      <div
        className={cn(
          "bg-surface shadow-card flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
          isPhone ? "rounded-t-[22px]" : "my-1.5 mr-3 rounded-[20px]"
        )}
      >
        {/* 顶栏（批量态手机/平板自适应，零空框零重排） */}
        {selecting ? (
          isPhone ? (
            <>
              <header className="flex h-[52px] shrink-0 items-center justify-between px-3.5">
                <button
                  type="button"
                  onClick={exitSelection}
                  className="text-ink-2 active:bg-hover rounded-lg px-2 py-1 text-[13.5px] font-semibold"
                >
                  {t("batch.done")}
                </button>
                <div className="text-ink-1 text-[16px] font-bold">
                  {t("batch.selected", { count: selectedRefs.length })}
                </div>
                <button
                  type="button"
                  onClick={toggleSelectAll}
                  className="text-accent-text active:bg-accent-soft rounded-lg px-2 py-1 text-[13.5px] font-semibold"
                >
                  {allSelected ? t("batch.deselectAll") : t("batch.selectAll")}
                </button>
              </header>
              <div className="border-line-2 shrink-0 border-b px-3.5 pb-2.5">
                <div className="grid grid-cols-4 gap-1.5">{batchButtons}</div>
              </div>
            </>
          ) : (
            <header className="border-line-2 flex h-[54px] shrink-0 items-center gap-3 border-b px-4">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={exitSelection}
                  className="text-ink-2 hover:bg-hover rounded-lg px-2.5 py-1 text-[13.5px] font-semibold"
                >
                  {t("batch.done")}
                </button>
                <span className="text-ink-1 inline-flex items-center gap-1.5 text-[15px] font-bold">
                  <span className="bg-accent h-2 w-2 rounded-full" />
                  {t("batch.selected", { count: selectedRefs.length })}
                </span>
                <button
                  type="button"
                  onClick={toggleSelectAll}
                  className="text-accent-text hover:bg-accent-soft rounded-lg px-2.5 py-1 text-[13.5px] font-semibold"
                >
                  {allSelected ? t("batch.deselectAll") : t("batch.selectAll")}
                </button>
              </div>
              <div className="ml-auto flex items-center gap-2">{batchButtons}</div>
            </header>
          )
        ) : (
          <header className="flex h-[52px] shrink-0 items-center gap-1.5 px-3">
            {isPhone && (
              <button
                type="button"
                onClick={onBack}
                aria-label={t("back")}
                className="text-ink-2 active:bg-hover grid h-9 w-9 shrink-0 place-items-center rounded-xl"
              >
                <ChevronLeft size={21} strokeWidth={2.2} />
              </button>
            )}
            <div className="flex min-w-0 flex-1 items-baseline gap-2 pl-1">
              <h1 className="text-ink-1 truncate text-[19px] font-extrabold">{t("title")}</h1>
              {!isPhone && (
                <span className="text-ink-3 text-[12.5px] font-medium">
                  {t("bookCount", { count: filtered.length })}
                  {filter.tag ? ` · ${filter.tag}` : ""}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setViewMode(prev => (prev === "grid" ? "list" : "grid"))}
              aria-label={ebooksT("view.toggle")}
              className="text-ink-2 hover:bg-hover grid h-9 w-9 shrink-0 place-items-center rounded-xl"
            >
              {viewMode === "grid" ? <List size={18} /> : <LayoutGrid size={18} />}
            </button>
            <button
              type="button"
              onClick={() => setSelecting(true)}
              aria-label={ebooksT("batch.select")}
              className="text-ink-2 hover:bg-hover grid h-9 w-9 shrink-0 place-items-center rounded-xl"
            >
              <CheckSquare size={18} />
            </button>
            <button
              type="button"
              onClick={() => setImportOpen(true)}
              aria-label={t("import.title")}
              className="bg-accent text-ink-inverse active:bg-accent-hover grid h-[34px] w-[34px] shrink-0 place-items-center rounded-[11px]"
            >
              <Plus size={18} strokeWidth={2.3} />
            </button>
          </header>
        )}

        {/* 搜索与轻量状态页签（常态展示） */}
        {!selecting && (
          <div className="border-line-2 shrink-0 space-y-2 border-b px-3.5 pt-1 pb-2">
            <div className="flex items-center gap-2">
              <label className="border-line-1 bg-surface focus-within:border-accent flex h-10 min-w-0 flex-1 items-center gap-2 rounded-xl border px-3 transition-colors">
                <Search size={16} className="text-ink-3 shrink-0" />
                <input
                  type="text"
                  value={filter.query}
                  onChange={e => setFilter(prev => ({ ...prev, query: e.target.value }))}
                  placeholder={t("searchPlaceholder")}
                  className="text-ink-1 placeholder:text-ink-3 h-full min-w-0 flex-1 bg-transparent text-[14px] outline-none"
                />
                {filter.query && (
                  <button
                    type="button"
                    onClick={() => setFilter(prev => ({ ...prev, query: "" }))}
                    className="text-ink-3"
                  >
                    <X size={14} />
                  </button>
                )}
              </label>

              {isPhone ? (
                <button
                  type="button"
                  onClick={() => setFilterSheetOpen(true)}
                  className={cn(
                    "inline-flex h-10 shrink-0 items-center gap-1.5 rounded-xl border px-3 text-[13px] font-semibold whitespace-nowrap transition-colors",
                    hasExtraFilter
                      ? "bg-accent-soft text-accent-text border-accent/35"
                      : "border-line-1 bg-surface text-ink-2"
                  )}
                >
                  <SlidersHorizontal size={15} />
                  <span>{t("filter")}</span>
                  {hasExtraFilter && <span className="bg-accent h-1.5 w-1.5 rounded-full" />}
                </button>
              ) : (
                formats.length > 0 && (
                  <div className="border-line-1 bg-surface inline-flex h-10 max-w-[60%] shrink-0 items-center gap-0.5 overflow-x-auto rounded-xl border p-1">
                    <button
                      type="button"
                      onClick={() => setFilter(prev => ({ ...prev, format: "all" }))}
                      className={cn(
                        "h-8 rounded-lg px-2.5 text-[12.5px] font-semibold whitespace-nowrap transition-colors",
                        filter.format === "all"
                          ? "bg-accent-soft text-accent-text"
                          : "text-ink-2 hover:bg-hover"
                      )}
                    >
                      {t("status.all")}
                    </button>
                    {formats.map(fmt => (
                      <button
                        key={fmt}
                        type="button"
                        onClick={() => setFilter(prev => ({ ...prev, format: fmt }))}
                        className={cn(
                          "h-8 rounded-lg px-2.5 text-[12.5px] font-semibold uppercase whitespace-nowrap transition-colors",
                          filter.format === fmt
                            ? "bg-accent-soft text-accent-text"
                            : "text-ink-2 hover:bg-hover"
                        )}
                      >
                        {fmt}
                      </button>
                    ))}
                  </div>
                )
              )}
            </div>

            {/* 手机已选格式/标签轻移除条 */}
            {isPhone && hasExtraFilter && (
              <div className="flex flex-wrap items-center gap-1.5">
                {filter.format !== "all" && (
                  <button
                    type="button"
                    onClick={() => setFilter(prev => ({ ...prev, format: "all" }))}
                    className="bg-accent-soft text-accent-text inline-flex h-6 items-center gap-1 rounded-full px-2.5 text-[11.5px] font-semibold"
                  >
                    <span>{t("book.formatFilter", { format: filter.format.toUpperCase() })}</span>
                    <X size={11} />
                  </button>
                )}
                {filter.tag && (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedKeys(new Set());
                      setFilter(prev => ({ ...prev, tag: "" }));
                    }}
                    className="bg-accent-soft text-accent-text inline-flex h-6 items-center gap-1 rounded-full px-2.5 text-[11.5px] font-semibold"
                  >
                    <span>{t("book.tagFilter", { tag: filter.tag })}</span>
                    <X size={11} />
                  </button>
                )}
              </div>
            )}

            {/* 无边框轻盈状态页签 */}
            <div className="flex items-center gap-1 overflow-x-auto">
              {statusTabs.map(tab => (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => setFilter(prev => ({ ...prev, status: tab.key }))}
                  className={cn(
                    "inline-flex h-[30px] shrink-0 items-center gap-1 rounded-[9px] px-2.5 text-[13px] whitespace-nowrap transition-colors",
                    filter.status === tab.key
                      ? "bg-accent-soft text-accent-text font-bold"
                      : "text-ink-2 hover:bg-hover font-medium"
                  )}
                >
                  <span>{tab.label}</span>
                  <span className="text-[11.5px] opacity-70">{tab.cnt}</span>
                </button>
              ))}
              {windowClass === "medium" && (
                <button
                  type="button"
                  onClick={() => setFilterSheetOpen(true)}
                  className={cn(
                    "ml-auto inline-flex h-[30px] shrink-0 items-center gap-1 rounded-[9px] px-2.5 text-[12.5px] whitespace-nowrap",
                    filter.tag
                      ? "bg-accent-soft text-accent-text font-bold"
                      : "text-ink-2 hover:bg-hover"
                  )}
                >
                  <Tag size={13} />
                  <span>{filter.tag || t("tags")}</span>
                </button>
              )}
            </div>
          </div>
        )}

        {/* 主体书架/列表滚动区 */}
        <div
          className="mobile-page-scroll min-h-0 flex-1 space-y-5 overflow-y-auto px-3.5 pt-3"
          style={{ paddingBottom: "calc(28px + var(--mobile-screen-safe-bottom))" }}
        >
          {showContinue && (
            <section>
              <div className="mb-2.5 flex items-baseline justify-between">
                <h2 className="text-ink-2 text-[13px] font-bold">{t("continueReading")}</h2>
                <span className="text-ink-3 text-[11.5px]">{t("recentOrder")}</span>
              </div>
              <div className="flex gap-2.5 overflow-x-auto pb-1">
                {continueItems.map(book => {
                  const pct = Math.round(book.progress * 100);
                  return (
                    <button
                      key={book.key}
                      type="button"
                      onClick={() => onOpenBook(book.kind, book.id)}
                      className="border-line-1 bg-surface hover:bg-surface-hover flex w-[252px] shrink-0 items-center gap-3 rounded-[15px] border p-2.5 text-left transition-colors"
                    >
                      <div className="h-[60px] w-[44px] shrink-0 overflow-hidden rounded-[6px] shadow-sm">
                        <BookCoverArt book={book} compact />
                      </div>
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="text-ink-1 truncate text-[13.5px] font-bold">
                          {book.title}
                        </div>
                        <div className="text-ink-2 truncate text-[11.5px]">
                          {book.lastChapterTitle || `${pct}%`}
                        </div>
                        <div className="bg-track mt-1 h-1 overflow-hidden rounded-full">
                          <div
                            className="bg-accent h-full rounded-full"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          <section>
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <h2 className="text-ink-2 min-w-0 truncate text-[13px] font-bold">
                {filter.tag || t("allBooks")}
              </h2>
              <button
                type="button"
                onClick={cycleSort}
                className="text-ink-3 hover:text-ink-1 inline-flex shrink-0 items-center gap-1 rounded-lg px-1.5 py-0.5 text-[11.5px] font-medium"
              >
                <ArrowUpDown size={12} />
                <span>
                  {currentSortLabel} · {t("bookCount", { count: filtered.length })}
                </span>
              </button>
            </div>

            {isLoading ? (
              <div className="text-ink-3 py-12 text-center text-[13px]">
                {ebooksT("book.loading")}
              </div>
            ) : filtered.length === 0 ? (
              <div className="text-ink-3 py-14 text-center text-[13px]">{t("empty")}</div>
            ) : viewMode === "grid" ? (
              <div
                className={cn(
                  "grid",
                  isPhone ? "grid-cols-3 gap-x-3 gap-y-4" : "grid-cols-5 gap-x-4 gap-y-5"
                )}
              >
                {filtered.map(book => {
                  const selected = selectedKeys.has(book.key);
                  return (
                    <button
                      key={book.key}
                      type="button"
                      onPointerDown={e => startLongPress(book, e)}
                      onPointerMove={moveLongPress}
                      onPointerUp={cancelLongPress}
                      onPointerLeave={cancelLongPress}
                      onPointerCancel={cancelLongPress}
                      onContextMenu={e => {
                        e.preventDefault();
                        if (!selecting) setContextBook(book);
                      }}
                      onClick={() => {
                        if (longPressedRef.current) {
                          longPressedRef.current = false;
                          return;
                        }
                        if (selecting) toggleSelect(book.key);
                        else onOpenBook(book.kind, book.id);
                      }}
                      className={cn(
                        "relative flex flex-col gap-1.5 rounded-xl p-1 -m-1 text-left transition-colors",
                        selected ? "bg-selected ring-accent/45 ring-1" : "hover:bg-hover"
                      )}
                    >
                      <div className="relative aspect-[3/4.15] w-full overflow-hidden rounded-lg shadow-sm">
                        <BookCoverArt book={book} />
                        {selecting && (
                          <span
                            className={cn(
                              "absolute top-1.5 right-1.5 grid h-[21px] w-[21px] place-items-center rounded-full border-[1.5px]",
                              selected
                                ? "bg-accent border-accent text-ink-inverse"
                                : "border-white/80 bg-black/25 text-transparent"
                            )}
                          >
                            <Check size={12} strokeWidth={2.6} />
                          </span>
                        )}
                      </div>
                      <div className="text-ink-1 line-clamp-2 text-[13px] leading-snug font-semibold">
                        {book.title}
                      </div>
                      <div className="text-ink-3 truncate text-[11px]">{bookMetaLine(book)}</div>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div
                className={cn(
                  windowClass === "medium" ? "grid grid-cols-2 gap-2" : "flex flex-col gap-1.5"
                )}
              >
                {filtered.map(book => {
                  const selected = selectedKeys.has(book.key);
                  return (
                    <div
                      key={book.key}
                      className={cn(
                        "flex items-center gap-2 rounded-[13px] border p-2.5 transition-colors",
                        selected
                          ? "bg-selected border-accent/45"
                          : "border-line-2 bg-surface hover:bg-hover"
                      )}
                    >
                      <button
                        type="button"
                        onClick={() =>
                          selecting ? toggleSelect(book.key) : onOpenBook(book.kind, book.id)
                        }
                        className="flex min-w-0 flex-1 items-center gap-3 text-left"
                      >
                        {selecting && (
                          <span
                            className={cn(
                              "grid h-[21px] w-[21px] shrink-0 place-items-center rounded-full border-[1.5px]",
                              selected
                                ? "bg-accent border-accent text-ink-inverse"
                                : "border-ink-3 bg-transparent text-transparent"
                            )}
                          >
                            <Check size={12} strokeWidth={2.6} />
                          </span>
                        )}
                        <div className="h-[52px] w-[38px] shrink-0 overflow-hidden rounded-[6px] shadow-sm">
                          <BookCoverArt book={book} compact />
                        </div>
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex items-center gap-1.5">
                            <span
                              className={cn(
                                "h-1.5 w-1.5 shrink-0 rounded-full",
                                book.readingStatus === "reading"
                                  ? "bg-accent"
                                  : book.readingStatus === "done"
                                    ? "bg-ok"
                                    : "bg-ink-3"
                              )}
                            />
                            <span className="text-ink-1 min-w-0 flex-1 truncate text-[14px] font-bold">
                              {book.title}
                            </span>
                            <span
                              className={cn(
                                "shrink-0 rounded px-1.5 py-0.5 text-[10px] font-bold uppercase",
                                book.format === "pdf"
                                  ? "bg-info-soft text-info"
                                  : book.format === "txt"
                                    ? "bg-tag-1-soft text-tag-1"
                                    : "bg-accent-soft text-accent-text"
                              )}
                            >
                              {book.format}
                            </span>
                            {book.filePending && (
                              <span className="bg-warn-soft text-warn inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-semibold">
                                <Cloud size={10} />
                                {ebooksT("book.pending")}
                              </span>
                            )}
                          </div>
                          <div className="text-ink-2 truncate text-[12px]">
                            {[book.author, book.lastChapterTitle].filter(Boolean).join(" · ") ||
                              bookMetaLine(book)}
                          </div>
                          {(book.tags.length > 0 || book.annotationCount > 0) && (
                            <div className="flex flex-wrap gap-1">
                              {book.tags.slice(0, 3).map(tag => (
                                <span
                                  key={tag}
                                  className="bg-hover text-ink-2 rounded px-1.5 py-0.5 text-[10.5px]"
                                >
                                  {tag}
                                </span>
                              ))}
                              {book.annotationCount > 0 && (
                                <span className="bg-hover text-ink-2 rounded px-1.5 py-0.5 text-[10.5px]">
                                  {t("book.marks", { count: book.annotationCount })}
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      </button>
                      {!selecting && (
                        <button
                          type="button"
                          onClick={() => setContextBook(book)}
                          aria-label={ebooksT("book.more")}
                          className="text-ink-3 hover:bg-press hover:text-ink-1 grid h-8 w-8 shrink-0 place-items-center rounded-lg"
                        >
                          <MoreHorizontal size={16} />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>

      {/* 格式 + 层级标签筛选面板（手机 & iPad 竖屏） */}
      <BottomSheet
        open={filterSheetOpen}
        title={isPhone ? t("filterTitle") : t("tags")}
        onClose={() => setFilterSheetOpen(false)}
      >
        <div className="space-y-4 pb-2">
          {isPhone && formats.length > 0 && (
            <div className="space-y-2">
              <div className="text-ink-2 text-[12px] font-bold">{t("format")}</div>
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => setFilter(prev => ({ ...prev, format: "all" }))}
                  className={cn(
                    "rounded-full border px-3 py-1 text-[12.5px] font-semibold",
                    filter.format === "all"
                      ? "bg-accent-soft text-accent-text border-accent/35"
                      : "border-line-1 bg-surface text-ink-2"
                  )}
                >
                  {t("allFormats")}
                </button>
                {formats.map(fmt => (
                  <button
                    key={fmt}
                    type="button"
                    onClick={() => setFilter(prev => ({ ...prev, format: fmt }))}
                    className={cn(
                      "rounded-full border px-3 py-1 text-[12.5px] font-semibold uppercase",
                      filter.format === fmt
                        ? "bg-accent-soft text-accent-text border-accent/35"
                        : "border-line-1 bg-surface text-ink-2"
                    )}
                  >
                    {fmt}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="space-y-1.5">
            <div className="text-ink-2 text-[12px] font-bold">{t("tags")}</div>
            <button
              type="button"
              onClick={() => {
                setFilter(prev => ({ ...prev, tag: "" }));
                setFilterSheetOpen(false);
              }}
              className={cn(
                "flex w-full items-center justify-between rounded-xl px-3 py-2 text-[13.5px]",
                !filter.tag ? "bg-accent-soft text-accent-text font-bold" : "text-ink-1"
              )}
            >
              <span className="inline-flex items-center gap-2">
                <BookOpen size={15} />
                <span>{t("allBooks")}</span>
              </span>
              {!filter.tag && <Check size={15} />}
            </button>
            {tagTree.map(node => (
              <div
                key={node.path}
                style={{ paddingLeft: `${12 + node.level * 16}px` }}
                className={cn(
                  "flex w-full items-center gap-1 rounded-xl py-1.5 pr-1.5 text-[13.5px]",
                  filter.tag === node.path
                    ? "bg-accent-soft text-accent-text font-bold"
                    : "text-ink-1"
                )}
              >
                <button
                  type="button"
                  onClick={() => {
                    setFilter(prev => ({ ...prev, tag: node.path }));
                    setFilterSheetOpen(false);
                  }}
                  className="flex min-w-0 flex-1 items-center justify-between py-0.5 text-left"
                >
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <Tag size={14} className="shrink-0" />
                    <span className="truncate">{node.label}</span>
                  </span>
                  <span className="text-ink-3 shrink-0 text-[12px]">{node.count}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setFilterSheetOpen(false);
                    setManagingTag(node.path);
                    setRenameTagDraft(node.path);
                  }}
                  aria-label={ebooksT("tag.manageOne", { tag: node.path })}
                  className="text-ink-3 hover:bg-hover grid h-7 w-7 shrink-0 place-items-center rounded-lg"
                >
                  <Pencil size={13} />
                </button>
              </div>
            ))}
          </div>
        </div>
      </BottomSheet>

      {/* 导入电子书 */}
      <EbookImportSheet
        open={importOpen}
        defaultTags={filter.tag ? [filter.tag] : []}
        onClose={() => setImportOpen(false)}
        onImported={book => onOpenBook(book.kind, book.id)}
      />

      {/* 批量打标签 */}
      <BottomSheet
        open={batchTagOpen}
        title={t("batch.tag")}
        onClose={() => setBatchTagOpen(false)}
      >
        <div className="space-y-3 pb-2">
          <input
            type="text"
            value={batchTagInput}
            onChange={e => setBatchTagInput(e.target.value)}
            placeholder={ebooksT("tag.input")}
            className="border-line-1 bg-surface text-ink-1 focus:border-accent h-10 w-full rounded-xl border px-3 text-[14px] outline-none"
          />
          {tagTree.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {tagTree.slice(0, 12).map(node => (
                <button
                  key={node.path}
                  type="button"
                  onClick={() => setBatchTagInput(node.path)}
                  className="border-line-1 bg-surface text-ink-2 rounded-full border px-2.5 py-1 text-[12px]"
                >
                  {node.path}
                </button>
              ))}
            </div>
          )}
          <button
            type="button"
            disabled={!batchTagInput.trim()}
            onClick={() => void handleApplyBatchTag()}
            className="bg-accent text-ink-inverse h-10 w-full rounded-xl text-[14px] font-bold disabled:opacity-40"
          >
            {t("tag.apply", { count: selectedRefs.length })}
          </button>
        </div>
      </BottomSheet>

      {/* 批量 / 单书删除确认 */}
      <MobileConfirmDialog
        open={deleteImpact !== null && pendingDeleteRefs.length > 0}
        title={t("batch.deleteTitle", { count: deleteImpact?.bookCount ?? 0 })}
        description={t("batch.deleteDesc", {
          annotations: deleteImpact?.annotationCount ?? 0,
          bookmarks: deleteImpact?.bookmarkCount ?? 0,
        })}
        confirmText={t("batch.delete")}
        danger
        onCancel={() => {
          setDeleteImpact(null);
          setPendingDeleteRefs([]);
        }}
        onConfirm={() => void handleConfirmDelete()}
      />

      {/* 标签重命名 / 删除 */}
      <BottomSheet
        open={managingTag !== null}
        title={ebooksT("tag.manage")}
        onClose={() => setManagingTag(null)}
      >
        {managingTag && (
          <div className="space-y-3 pb-2">
            <div className="text-ink-2 text-[12px]">{ebooksT("tag.renameHint")}</div>
            <input
              type="text"
              value={renameTagDraft}
              onChange={e => setRenameTagDraft(e.target.value)}
              className="border-line-1 bg-surface text-ink-1 focus:border-accent h-10 w-full rounded-xl border px-3 text-[14px] outline-none"
            />
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => void handleDeleteTag(managingTag)}
                className="bg-danger-soft text-danger inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl text-[13.5px] font-bold"
              >
                <Trash2 size={14} />
                <span>{ebooksT("tag.delete")}</span>
              </button>
              <button
                type="button"
                disabled={!renameTagDraft.trim() || renameTagDraft.trim() === managingTag}
                onClick={() => void handleRenameTag()}
                className="bg-accent text-ink-inverse h-10 flex-1 rounded-xl text-[13.5px] font-bold disabled:opacity-40"
              >
                {ebooksT("tag.save")}
              </button>
            </div>
          </div>
        )}
      </BottomSheet>

      {/* 单书快捷菜单（长按封面 / 列表更多） */}
      <BottomSheet
        open={contextBook !== null}
        title={contextBook?.title ?? ebooksT("book.actions")}
        onClose={() => setContextBook(null)}
      >
        {contextBook && (
          <div className="space-y-3 pb-2">
            <div className="bg-surface-hover grid grid-cols-4 gap-1 rounded-xl p-1">
              {(["unread", "reading", "done", "archived"] as BookReadingStatus[]).map(st => (
                <button
                  key={st}
                  type="button"
                  onClick={() => {
                    const target = contextBook;
                    setContextBook(null);
                    void updateMetaMutation
                      .mutateAsync({ kind: target.kind, id: target.id, readingStatus: st })
                      .then(() =>
                        toast.success(ebooksT("meta.changed", { status: readingStatusLabel(st) }))
                      )
                      .catch(() => toast.error(t("saveFailed")));
                  }}
                  className={cn(
                    "h-8 rounded-lg text-[12.5px] font-semibold",
                    contextBook.readingStatus === st
                      ? "bg-surface text-accent-text shadow-xs"
                      : "text-ink-2"
                  )}
                >
                  {readingStatusLabel(st)}
                </button>
              ))}
            </div>
            <div className="space-y-1">
              <button
                type="button"
                onClick={() => {
                  const target = contextBook;
                  setContextBook(null);
                  setMetaBook(target);
                }}
                className="text-ink-1 hover:bg-hover flex w-full items-center gap-2.5 rounded-xl px-3 py-2.5 text-[14px] font-medium"
              >
                <Info size={16} className="text-ink-2" />
                <span>{ebooksT("book.edit")}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const key = contextBook.key;
                  setContextBook(null);
                  setSelecting(true);
                  setSelectedKeys(new Set([key]));
                }}
                className="text-ink-1 hover:bg-hover flex w-full items-center gap-2.5 rounded-xl px-3 py-2.5 text-[14px] font-medium"
              >
                <CheckSquare size={16} className="text-ink-2" />
                <span>{ebooksT("book.organize")}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const ref: BookRef = { kind: contextBook.kind, id: contextBook.id };
                  setContextBook(null);
                  void handleRequestDelete([ref]);
                }}
                className="text-danger hover:bg-danger-soft flex w-full items-center gap-2.5 rounded-xl px-3 py-2.5 text-[14px] font-medium"
              >
                <Trash2 size={16} />
                <span>{ebooksT("book.remove")}</span>
              </button>
            </div>
          </div>
        )}
      </BottomSheet>

      {/* 单书书目信息编辑 */}
      {metaBook && (
        <EbookMetaSheet
          open={Boolean(metaBook)}
          book={metaBook}
          onClose={() => setMetaBook(null)}
        />
      )}
    </div>
  );
}
