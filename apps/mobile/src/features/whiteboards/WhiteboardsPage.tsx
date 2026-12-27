import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowUpDown,
  CheckSquare,
  CloudOff,
  Ellipsis,
  Hash,
  LayoutGrid,
  List,
  Plus,
  Presentation,
  Search,
  SearchX,
  Users,
  X,
} from "lucide-react";
import { cn } from "@tau/ui";
import BottomSheet from "../../components/BottomSheet";
import { PageHeader, PageHeaderButton, PageHeaderTextButton } from "../../components/PageHeader";
import { tagToneVars } from "../../components/tagTone";
import { toast } from "../../components/toast";
import { useNavigator, usePageLifecycle } from "../../router";
import { useWindowClass } from "../../router/windowClass";
import {
  assertContentWriteContext,
  captureContentWriteContext,
} from "../../services/content-write-context";
import { registerReplicaReader } from "../../services/contentWriteCoordinator";
import { useMobileI18n } from "../../services/i18n-react";
import { useCollaborationStore } from "../collaboration/core/store";
import BoardRecovery from "./BoardRecovery";
import { unavailableBoards } from "./roomRecovery";
import { WhiteboardGalleryCard, WhiteboardListRow } from "./WhiteboardCard";
import {
  WhiteboardActionSheet,
  WhiteboardBatchDock,
  WhiteboardBatchTagSheet,
  WhiteboardDeleteDialog,
  WhiteboardHeaderMenuSheet,
  WhiteboardInfoSheet,
  WhiteboardPagesSheet,
  WhiteboardSortSheet,
} from "./WhiteboardSheets";
import {
  filterAndSortBoards,
  normalizeBoardTags,
  rankBoardTags,
  scopeKey,
  type WhiteboardScope,
  type WhiteboardSort,
  type WhiteboardViewMode,
} from "./listModel";
import {
  createWhiteboard,
  deleteWhiteboard,
  exportWhiteboardArchive,
  listSharedBoardDocumentIds,
  listWhiteboards,
  updateWhiteboardCover,
  updateWhiteboardInfo,
  uploadAndSetWhiteboardCover,
  type BoardEntry,
} from "./session";

function selectionKey(board: BoardEntry) {
  return JSON.stringify([
    board.context.database,
    board.context.generation,
    board.context.version,
    board.documentId,
    board.boardId,
    board.created,
  ]);
}

export default function WhiteboardsPage() {
  const nav = useNavigator();
  const { t } = useMobileI18n();
  function errorMessage(error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("WHITEBOARD_CHANGED") || message.includes("DATABASE_REPLACED"))
      return t("whiteboard.list.changed");
    if (message.includes("WHITEBOARD_SHARED")) return t("whiteboard.list.sharedLocked");
    if (message.includes("WHITEBOARD_PENDING")) return t("whiteboard.list.unsaved");
    return error instanceof Error ? error.message : t("whiteboard.actionError");
  }
  const windowClass = useWindowClass();
  const isPhone = windowClass === "compact";
  const isWide = windowClass === "wide";
  const isTablet = !isPhone;

  const collabStatus = useCollaborationStore(state => state.status);
  const collabBoards = useCollaborationStore(state => state.boards);

  const [boards, setBoards] = useState<BoardEntry[]>();
  const [sharedIds, setSharedIds] = useState<Set<string>>(() => new Set());
  const [offlineDraftCount, setOfflineDraftCount] = useState(0);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  const [scope, setScope] = useState<WhiteboardScope>({ kind: "all" });
  const [sort, setSort] = useState<WhiteboardSort>("updated");
  const [viewMode, setViewMode] = useState<WhiteboardViewMode>("gallery");
  const [query, setQuery] = useState("");
  const [now, setNow] = useState(() => Date.now());

  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());

  const [infoSheet, setInfoSheet] = useState<
    { mode: "create" } | { mode: "edit"; board: BoardEntry } | null
  >(null);
  const [actionBoard, setActionBoard] = useState<BoardEntry | null>(null);
  const [pagesBoard, setPagesBoard] = useState<BoardEntry | null>(null);
  const [deleteTargets, setDeleteTargets] = useState<BoardEntry[]>([]);
  const [sortOpen, setSortOpen] = useState(false);
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
  const [batchTagOpen, setBatchTagOpen] = useState(false);
  const [recoveryOpen, setRecoveryOpen] = useState(false);

  const coverTargetRef = useRef<BoardEntry | null>(null);
  const coverInputRef = useRef<HTMLInputElement | null>(null);
  const sequence = useRef(0);
  const invalidate = useCallback(() => ++sequence.current, []);

  const refresh = useCallback(() => {
    const ticket = invalidate();
    void listWhiteboards()
      .then(async data => {
        const shared = data.length
          ? await listSharedBoardDocumentIds(data[0].context)
          : new Set<string>();
        if (ticket === sequence.current) {
          setBoards(data);
          setSharedIds(shared);
          setFailed(false);
        }
      })
      .catch(() => {
        if (ticket === sequence.current) setFailed(true);
      });
  }, [invalidate]);

  useEffect(() => {
    let disposed = false;
    let off: (() => void) | undefined;
    void captureContentWriteContext()
      .then(context => {
        if (!disposed) off = registerReplicaReader(context, refresh);
      })
      .catch(() => {
        if (!disposed) setFailed(true);
      });
    return () => {
      disposed = true;
      invalidate();
      off?.();
    };
  }, [refresh, invalidate]);

  // 仅在协作运行时已就绪时检查离线共享草稿，不主动拉起未启用的协作连接
  useEffect(() => {
    if (collabStatus === "idle") {
      setOfflineDraftCount(0);
      return;
    }
    let live = true;
    void unavailableBoards()
      .then(items => {
        if (live) setOfflineDraftCount(items.length);
      })
      .catch(() => {
        if (live) setOfflineDraftCount(0);
      });
    return () => {
      live = false;
    };
  }, [collabStatus, collabBoards, recoveryOpen]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  usePageLifecycle({ onResume: refresh });

  const allBoards = useMemo(() => boards ?? [], [boards]);
  const rankedTags = useMemo(() => rankBoardTags(allBoards), [allBoards]);
  const knownTagNames = useMemo(() => rankedTags.map(item => item.name), [rankedTags]);
  const sharedCount = useMemo(
    () => allBoards.filter(b => b.documentId && sharedIds.has(b.documentId)).length,
    [allBoards, sharedIds]
  );
  const untaggedCount = useMemo(
    () => allBoards.filter(b => b.tags.length === 0).length,
    [allBoards]
  );

  const visible = useMemo(
    () => filterAndSortBoards(allBoards, sharedIds, scope, query, sort, t("whiteboard.title")),
    [allBoards, sharedIds, scope, query, sort, t]
  );
  const visiblePageTotal = useMemo(
    () => visible.reduce((sum, b) => sum + b.pages.length, 0),
    [visible]
  );
  const selectableVisible = useMemo(() => visible.filter(b => b.documentId !== null), [visible]);
  const allSelected =
    selectableVisible.length > 0 && selectableVisible.every(b => selectedIds.has(selectionKey(b)));

  const exitBatch = useCallback(() => {
    setSelecting(false);
    setSelectedIds(new Set());
  }, []);

  const toggleSelect = useCallback(
    (board: BoardEntry) => {
      if (!board.documentId) {
        toast.info(t("whiteboard.list.legacyHint"));
        return;
      }
      setSelectedIds(prev => {
        const next = new Set(prev);
        if (next.has(selectionKey(board))) next.delete(selectionKey(board));
        else next.add(selectionKey(board));
        return next;
      });
    },
    [t]
  );

  const toggleSelectAll = useCallback(() => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (allSelected) {
        for (const b of selectableVisible) next.delete(selectionKey(b));
      } else {
        for (const b of selectableVisible) next.add(selectionKey(b));
      }
      return next;
    });
  }, [allSelected, selectableVisible]);

  const openBoard = useCallback(
    (board: BoardEntry, pageIndex?: number) => {
      if (!board.documentId) {
        toast.info(t("whiteboard.list.legacyHint"));
        return;
      }
      try {
        assertContentWriteContext(board.context);
      } catch {
        refresh();
        toast.error(t("whiteboard.list.changed"));
        return;
      }
      if (pageIndex !== undefined && board.pages[pageIndex]) {
        nav.push("whiteboard", { kind: "page", id: String(board.pages[pageIndex].contentId) });
        return;
      }
      nav.push("whiteboard", { kind: "document", id: board.documentId });
    },
    [nav, refresh, t]
  );

  const handleInfoSubmit = async (info: { title: string; description: string; tags: string[] }) => {
    if (busy || !infoSheet) return;
    setBusy(true);
    try {
      if (infoSheet.mode === "create") {
        const id = await createWhiteboard(
          {
            title: info.title.trim() || t("whiteboard.title"),
            description: info.description,
            tags: info.tags,
          },
          t("whiteboard.first")
        );
        setInfoSheet(null);
        refresh();
        nav.push("whiteboard", { kind: "document", id });
      } else {
        const title = info.title.trim() || infoSheet.board.title;
        await updateWhiteboardInfo(infoSheet.board, {
          title,
          description: info.description,
          tags: info.tags,
        });
        setInfoSheet(null);
        if (title === infoSheet.board.title.trim()) refresh();
        toast.success(t("whiteboard.list.saved"));
      }
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const handleCoverFile = async (file: File) => {
    const target = coverTargetRef.current;
    if (!target || busy) return;
    setBusy(true);
    try {
      await uploadAndSetWhiteboardCover(target, file);
      refresh();
      toast.success(t("whiteboard.list.coverUpdated"));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("whiteboard.list.coverFailed"));
    } finally {
      setBusy(false);
      coverTargetRef.current = null;
    }
  };

  const handleRemoveCover = async (board: BoardEntry) => {
    if (busy) return;
    setBusy(true);
    try {
      await updateWhiteboardCover(board, "");
      refresh();
      toast.success(t("whiteboard.list.coverRemoved"));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("whiteboard.list.coverFailed"));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmDelete = async (links: Map<BoardEntry, string[]>) => {
    if (busy || !deleteTargets.length) return;
    setBusy(true);
    const succeededIds = new Set<string>();
    const removedTitles: string[] = [];
    const remaining: BoardEntry[] = [];
    let firstError: string | null = null;
    try {
      for (const board of deleteTargets) {
        try {
          const confirmed = links.get(board);
          if (!confirmed) throw new Error("WHITEBOARD_CHANGED");
          await deleteWhiteboard(board, confirmed);
          succeededIds.add(selectionKey(board));
          removedTitles.push(board.title.trim() || t("whiteboard.title"));
        } catch (error) {
          remaining.push(board);
          firstError ??= errorMessage(error);
        }
      }
      if (succeededIds.size > 0) {
        if (!remaining.length) refresh();
        setSelectedIds(prev => {
          const next = new Set(prev);
          for (const id of succeededIds) next.delete(id);
          return next;
        });
      }
      if (remaining.length === 0) {
        setDeleteTargets([]);
        exitBatch();
        toast.success(
          removedTitles.length === 1
            ? t("whiteboard.list.deleted", { title: removedTitles[0] })
            : t("whiteboard.list.batchDeleted", { count: removedTitles.length })
        );
      } else {
        setDeleteTargets([]);
        refresh();
        toast.error(firstError ?? t("whiteboard.actionError"));
      }
    } finally {
      setBusy(false);
    }
  };

  const selectedBoards = useMemo(
    () => selectableVisible.filter(b => selectedIds.has(selectionKey(b))),
    [selectableVisible, selectedIds]
  );
  useEffect(() => {
    if (selectedBoards.length < selectedIds.size)
      setSelectedIds(new Set(selectedBoards.map(selectionKey)));
  }, [selectedBoards, selectedIds]);

  const handleBatchTag = async (tag: string) => {
    if (busy || !selectedBoards.length) return;
    setBusy(true);
    const succeededIds = new Set<string>();
    let firstError: string | null = null;
    try {
      for (const board of selectedBoards) {
        try {
          const nextTags = normalizeBoardTags([...board.tags, tag]);
          if (nextTags.length !== board.tags.length) {
            await updateWhiteboardInfo(board, {
              title: board.title,
              description: board.description,
              tags: nextTags,
            });
          }
          succeededIds.add(selectionKey(board));
        } catch (error) {
          firstError ??= errorMessage(error);
        }
      }
      if (succeededIds.size > 0) refresh();
      if (firstError === null) {
        setBatchTagOpen(false);
        exitBatch();
        toast.success(t("whiteboard.list.batchTagged", { count: succeededIds.size, tag }));
      } else {
        setSelectedIds(prev => {
          const next = new Set(prev);
          for (const id of succeededIds) next.delete(id);
          return next;
        });
        toast.error(firstError);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleBatchExport = async () => {
    if (busy || !selectedBoards.length) return;
    setBusy(true);
    const succeededIds = new Set<string>();
    let firstError: string | null = null;
    try {
      for (const board of selectedBoards) {
        try {
          await exportWhiteboardArchive(board);
          succeededIds.add(selectionKey(board));
        } catch (error) {
          firstError ??= errorMessage(error);
        }
      }
      if (firstError === null) {
        exitBatch();
        toast.success(t("whiteboard.list.batchExported", { count: succeededIds.size }));
      } else {
        setSelectedIds(prev => {
          const next = new Set(prev);
          for (const id of succeededIds) next.delete(id);
          return next;
        });
        toast.error(firstError);
      }
    } finally {
      setBusy(false);
    }
  };

  const scopeTitle =
    scope.kind === "shared"
      ? t("whiteboard.list.scopeShared")
      : scope.kind === "untagged"
        ? t("whiteboard.list.scopeUntagged")
        : scope.kind === "tag"
          ? scope.tag
          : t("feature.whiteboards");

  const sortLabel =
    sort === "created"
      ? t("whiteboard.list.sortCreated")
      : sort === "title"
        ? t("whiteboard.list.sortName")
        : t("whiteboard.list.sortUpdated");

  const chipItems: {
    id: string;
    scope: WhiteboardScope;
    label: string;
    count: number;
    dot?: string;
  }[] = [
    {
      id: "all",
      scope: { kind: "all" },
      label: t("whiteboard.list.scopeAllShort"),
      count: allBoards.length,
    },
    ...(sharedCount > 0
      ? [
          {
            id: "shared",
            scope: { kind: "shared" as const },
            label: t("whiteboard.list.scopeShared"),
            count: sharedCount,
          },
        ]
      : []),
    ...rankedTags.map(item => ({
      id: `tag:${item.name}`,
      scope: { kind: "tag" as const, tag: item.name },
      label: item.name,
      count: item.count,
      dot: tagToneVars(item.name).color,
    })),
    ...(untaggedCount > 0 && rankedTags.length > 0
      ? [
          {
            id: "untagged",
            scope: { kind: "untagged" as const },
            label: t("whiteboard.list.scopeUntagged"),
            count: untaggedCount,
          },
        ]
      : []),
  ];

  const activeScopeKey = scopeKey(scope);
  const showChipRow = !isWide && (rankedTags.length > 0 || sharedCount > 0);
  const activeSummary = query.trim()
    ? t("whiteboard.list.matched", { count: visible.length })
    : t("whiteboard.list.summary", { count: visible.length, pages: visiblePageTotal });

  return (
    <section className="mobile-kb-screen bg-page text-ink-1 flex overflow-hidden">
      {/* iPad 横屏左侧范围与标签栏 */}
      {isWide && (
        <aside className="mobile-page-scroll mt-[var(--mobile-safe-top)] w-[214px] shrink-0 overflow-y-auto px-2.5 pt-2.5">
          <div className="text-ink-3 px-2.5 pb-1.5 text-[12px] font-bold">
            {t("whiteboard.list.scope")}
          </div>
          <div className="space-y-0.5">
            <button
              type="button"
              onClick={() => setScope({ kind: "all" })}
              className={cn(
                "flex h-[34px] w-full items-center gap-2 rounded-[10px] px-2.5 text-[13px] transition-colors",
                scope.kind === "all"
                  ? "bg-surface text-accent-text shadow-card font-bold"
                  : "text-ink-2 hover:bg-hover font-medium"
              )}
            >
              <Presentation size={15} className="shrink-0" />
              <span className="min-w-0 flex-1 truncate text-left">
                {t("whiteboard.list.scopeAll")}
              </span>
              <span className="text-ink-3 text-[11.5px] tabular-nums">{allBoards.length}</span>
            </button>

            <button
              type="button"
              onClick={() => setScope({ kind: "shared" })}
              className={cn(
                "flex h-[34px] w-full items-center gap-2 rounded-[10px] px-2.5 text-[13px] transition-colors",
                scope.kind === "shared"
                  ? "bg-surface text-accent-text shadow-card font-bold"
                  : "text-ink-2 hover:bg-hover font-medium"
              )}
            >
              <Users size={15} className="shrink-0" />
              <span className="min-w-0 flex-1 truncate text-left">
                {t("whiteboard.list.scopeShared")}
              </span>
              <span className="text-ink-3 text-[11.5px] tabular-nums">{sharedCount}</span>
            </button>

            <button
              type="button"
              onClick={() => setScope({ kind: "untagged" })}
              className={cn(
                "flex h-[34px] w-full items-center gap-2 rounded-[10px] px-2.5 text-[13px] transition-colors",
                scope.kind === "untagged"
                  ? "bg-surface text-accent-text shadow-card font-bold"
                  : "text-ink-2 hover:bg-hover font-medium"
              )}
            >
              <Hash size={14} className="shrink-0" />
              <span className="min-w-0 flex-1 truncate text-left">
                {t("whiteboard.list.scopeUntagged")}
              </span>
              <span className="text-ink-3 text-[11.5px] tabular-nums">{untaggedCount}</span>
            </button>
          </div>

          {rankedTags.length > 0 && (
            <>
              <div className="text-ink-3 mt-3 px-2.5 pb-1.5 text-[12px] font-bold">
                {t("whiteboard.list.tags")}
              </div>
              <div className="space-y-0.5">
                {rankedTags.map(item => {
                  const active = scope.kind === "tag" && scope.tag === item.name;
                  return (
                    <button
                      key={item.name}
                      type="button"
                      onClick={() => setScope({ kind: "tag", tag: item.name })}
                      className={cn(
                        "flex h-[34px] w-full items-center gap-2 rounded-[10px] px-2.5 text-[13px] transition-colors",
                        active
                          ? "bg-surface text-accent-text shadow-card font-bold"
                          : "text-ink-2 hover:bg-hover font-medium"
                      )}
                    >
                      <span
                        className="h-[7px] w-[7px] shrink-0 rounded-full"
                        style={{ background: tagToneVars(item.name).color }}
                      />
                      <span className="min-w-0 flex-1 truncate text-left">{item.name}</span>
                      <span className="text-ink-3 text-[11.5px] tabular-nums">{item.count}</span>
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </aside>
      )}

      {/* 主内容暖纸 */}
      <div
        className={cn(
          "mobile-paper-page bg-surface shadow-card flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
          isPhone ? "rounded-t-[22px]" : "my-1.5 mr-3 rounded-[20px]"
        )}
      >
        {/* 顶栏：批量态原地切换为单行 BatchSelectionHeader，常规态区分手机/iPad */}
        {selecting ? (
          <div className={cn(isWide && "border-line-2 border-b")}>
            <PageHeader>
              <PageHeaderTextButton tone="muted" disabled={busy} onClick={exitBatch}>
                {t("whiteboard.done")}
              </PageHeaderTextButton>
              <span className="text-ink-1 flex-1 text-center text-[15.5px] font-extrabold tabular-nums">
                {t("whiteboard.list.batchSelected", { count: selectedBoards.length })}
              </span>
              <PageHeaderTextButton tone="primary" disabled={busy} onClick={toggleSelectAll}>
                {t(
                  allSelected ? "whiteboard.list.batchClearAll" : "whiteboard.list.batchSelectAll"
                )}
              </PageHeaderTextButton>
            </PageHeader>
          </div>
        ) : isPhone ? (
          <PageHeader
            title={
              <span className="inline-flex items-baseline gap-1.5">
                <span>{t("feature.whiteboards")}</span>
                {boards && (
                  <span className="text-ink-3 text-[12.5px] font-medium tabular-nums">
                    {visible.length}
                  </span>
                )}
              </span>
            }
            onBack={() => nav.goBack("ui")}
            actions={
              <>
                <PageHeaderButton
                  variant="paper"
                  aria-label={t(
                    viewMode === "gallery"
                      ? "whiteboard.list.viewList"
                      : "whiteboard.list.viewGallery"
                  )}
                  icon={viewMode === "gallery" ? <List size={19} /> : <LayoutGrid size={19} />}
                  onClick={() => setViewMode(prev => (prev === "gallery" ? "list" : "gallery"))}
                />
                <PageHeaderButton
                  variant="paper"
                  aria-label={t("whiteboard.more")}
                  icon={<Ellipsis size={19} />}
                  onClick={() => setHeaderMenuOpen(true)}
                />
                <PageHeaderButton
                  variant="brand"
                  aria-label={t("whiteboard.new")}
                  disabled={busy}
                  icon={<Plus size={19} strokeWidth={2.4} />}
                  onClick={() => setInfoSheet({ mode: "create" })}
                />
              </>
            }
          />
        ) : (
          <header className="mobile-topbar border-line-2 flex flex-none items-center gap-2 border-b px-4">
            <div className="flex min-w-0 flex-1 items-baseline gap-2">
              <h1 className="text-ink-1 truncate text-[18px] font-extrabold tracking-[-0.01em]">
                {scopeTitle}
              </h1>
              {scope.kind !== "all" && (
                <button
                  type="button"
                  onClick={() => setScope({ kind: "all" })}
                  className="bg-accent-soft text-accent-text inline-flex h-6 shrink-0 items-center gap-1 rounded-full px-2 text-[11px] font-semibold"
                >
                  <span>{t("whiteboard.list.clearScope")}</span>
                  <X size={11} strokeWidth={2.3} />
                </button>
              )}
              {boards && (
                <span className="text-ink-3 truncate text-[12.5px] font-medium tabular-nums">
                  {activeSummary}
                </span>
              )}
            </div>

            <label className="border-line-1 bg-surface text-ink-3 focus-within:border-accent flex h-[34px] w-[196px] shrink items-center gap-1.5 rounded-[10px] border px-2.5 transition-colors focus-within:shadow-[var(--tau-focus-ring)]">
              <Search size={15} className="shrink-0" />
              <input
                type="search"
                aria-label={t("whiteboard.search")}
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder={t("whiteboard.list.searchShort")}
                className="text-ink-1 placeholder:text-ink-3 h-full min-w-0 flex-1 bg-transparent text-[13.5px] outline-none"
              />
              {query && (
                <button
                  type="button"
                  aria-label={t("whiteboard.list.clearSearch")}
                  onClick={() => setQuery("")}
                  className="text-ink-3 hover:text-ink-1"
                >
                  <X size={14} />
                </button>
              )}
            </label>

            <div className="border-line-1 bg-surface inline-flex shrink-0 items-center gap-0.5 rounded-[10px] border p-0.5">
              {(["updated", "created", "title"] as const).map(id => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setSort(id)}
                  className={cn(
                    "h-[30px] rounded-[7px] px-2 text-[12px] transition-colors",
                    sort === id
                      ? "bg-hover text-ink-1 font-bold"
                      : "text-ink-2 hover:bg-hover font-medium"
                  )}
                >
                  {t(
                    id === "updated"
                      ? "whiteboard.list.sortUpdated"
                      : id === "created"
                        ? "whiteboard.list.sortCreated"
                        : "whiteboard.list.sortName"
                  )}
                </button>
              ))}
            </div>

            <div className="border-line-1 bg-surface inline-flex shrink-0 items-center gap-0.5 rounded-[10px] border p-0.5">
              <button
                type="button"
                aria-label={t("whiteboard.list.viewGallery")}
                onClick={() => setViewMode("gallery")}
                className={cn(
                  "grid h-[30px] w-[30px] place-items-center rounded-[7px] transition-colors",
                  viewMode === "gallery" ? "bg-hover text-ink-1" : "text-ink-3 hover:text-ink-1"
                )}
              >
                <LayoutGrid size={15} />
              </button>
              <button
                type="button"
                aria-label={t("whiteboard.list.viewList")}
                onClick={() => setViewMode("list")}
                className={cn(
                  "grid h-[30px] w-[30px] place-items-center rounded-[7px] transition-colors",
                  viewMode === "list" ? "bg-hover text-ink-1" : "text-ink-3 hover:text-ink-1"
                )}
              >
                <List size={15} />
              </button>
            </div>

            <button
              type="button"
              aria-label={t("whiteboard.list.batchManage")}
              onClick={() => setSelecting(true)}
              className="text-ink-2 hover:bg-hover hover:text-ink-1 grid h-[34px] w-[34px] shrink-0 place-items-center rounded-[10px] transition-colors"
            >
              <CheckSquare size={17} />
            </button>

            <button
              type="button"
              disabled={busy}
              onClick={() => setInfoSheet({ mode: "create" })}
              className="bg-accent-soft text-accent-text inline-flex h-[34px] shrink-0 items-center gap-1 rounded-[10px] px-3 text-[13px] font-bold transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              <Plus size={15} strokeWidth={2.4} />
              <span>{t("whiteboard.new")}</span>
            </button>
          </header>
        )}

        {/* 手机搜索排序栏（批量态自动收起，省出首屏空间） + 手机/竖屏平板标签芯片 */}
        {((isPhone && !selecting) || showChipRow) && (
          <div className="border-line-2 flex flex-none flex-col gap-2 border-b px-3.5 pt-1 pb-2.5">
            {isPhone && !selecting && (
              <div className="flex items-center gap-2">
                <label className="border-line-1 bg-surface text-ink-3 focus-within:border-accent flex h-[38px] min-w-0 flex-1 items-center gap-2 rounded-[12px] border px-3 transition-colors focus-within:shadow-[var(--tau-focus-ring)]">
                  <Search size={16} className="shrink-0" />
                  <input
                    type="search"
                    aria-label={t("whiteboard.search")}
                    value={query}
                    onChange={e => setQuery(e.target.value)}
                    placeholder={t("whiteboard.list.searchPlaceholder")}
                    className="text-ink-1 placeholder:text-ink-3 h-full min-w-0 flex-1 bg-transparent text-[14.5px] outline-none"
                  />
                  {query && (
                    <button
                      type="button"
                      aria-label={t("whiteboard.list.clearSearch")}
                      onClick={() => setQuery("")}
                      className="text-ink-3 active:text-ink-1"
                    >
                      <X size={15} />
                    </button>
                  )}
                </label>

                <button
                  type="button"
                  onClick={() => setSortOpen(true)}
                  className="border-line-1 bg-surface text-ink-2 active:bg-hover inline-flex h-[38px] shrink-0 items-center gap-1 rounded-[12px] border px-2.5 text-[12.5px] font-semibold"
                >
                  <ArrowUpDown size={14} />
                  <span>{sortLabel}</span>
                </button>
              </div>
            )}

            {showChipRow && (
              <div className="scrollbar-hide flex items-center gap-1.5 overflow-x-auto">
                {chipItems.map(chip => {
                  const active = activeScopeKey === chip.id;
                  return (
                    <button
                      key={chip.id}
                      type="button"
                      onClick={() => setScope(chip.scope)}
                      className={cn(
                        "inline-flex h-[29px] shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-[12px] whitespace-nowrap transition-colors",
                        active
                          ? "bg-accent-soft text-accent-text border-[color-mix(in_srgb,var(--tau-accent)_34%,transparent)] font-bold"
                          : "border-line-1 bg-surface text-ink-2 hover:bg-hover font-medium"
                      )}
                    >
                      {chip.dot && (
                        <span
                          className="h-[6px] w-[6px] shrink-0 rounded-full"
                          style={{ background: chip.dot }}
                        />
                      )}
                      <span>{chip.label}</span>
                      <span className="text-[11px] tabular-nums opacity-70">{chip.count}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* 离线共享白板草稿提醒条（仅存在待恢复草稿且非批量态时呈现） */}
        {!selecting && offlineDraftCount > 0 && (
          <div
            role="status"
            className="bg-surface mx-3.5 mt-2.5 flex flex-none items-center gap-2.5 rounded-[14px] border border-[color-mix(in_srgb,var(--tau-warn)_42%,var(--tau-line-1))] px-3 py-2.5"
          >
            <span className="bg-warn-soft text-warn grid h-8 w-8 shrink-0 place-items-center rounded-[10px]">
              <CloudOff size={16} />
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-ink-1 truncate text-[13px] font-bold">
                {t("whiteboard.list.recoveryBanner", { count: offlineDraftCount })}
              </div>
              <div className="text-ink-2 truncate text-[11.5px]">
                {t("whiteboard.list.recoveryBannerSub")}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setRecoveryOpen(true)}
              className="text-accent-text active:bg-accent-soft shrink-0 rounded-[9px] px-2.5 py-1.5 text-[12.5px] font-bold"
            >
              {t("whiteboard.list.recoveryOpen")}
            </button>
          </div>
        )}

        {/* 主滚动内容区 */}
        <div
          data-page-footer={selecting ? "" : undefined}
          className={cn(
            "mobile-page-scroll min-h-0 flex-1 overflow-y-auto px-3.5 pt-3",
            selecting && "pb-[84px]"
          )}
        >
          {failed ? (
            <div className="flex flex-col items-center gap-2 px-5 py-16 text-center" role="alert">
              <span className="bg-danger-soft text-danger mb-1 grid h-[52px] w-[52px] place-items-center rounded-[16px]">
                <AlertCircle size={24} />
              </span>
              <p className="text-ink-1 text-[15px] font-bold">{t("whiteboard.list.loadFailed")}</p>
              <p className="text-ink-2 max-w-[32ch] text-[13px]">
                {t("whiteboard.list.loadFailedHint")}
              </p>
              <button
                type="button"
                onClick={refresh}
                className="border-line-1 bg-surface text-ink-1 hover:bg-hover mt-2 h-9 rounded-[11px] border px-4 text-[13px] font-semibold"
              >
                {t("whiteboard.retry")}
              </button>
            </div>
          ) : boards === undefined ? (
            <div className="medium:grid-cols-2 wide:grid-cols-3 grid grid-cols-1 gap-3.5">
              {[0, 1, 2].map(idx => (
                <div
                  key={idx}
                  className="border-line-1 bg-surface rounded-[18px] border p-[7px] opacity-60"
                >
                  <div className="bg-surface-hover aspect-[16/10] animate-pulse rounded-[12px]" />
                  <div className="space-y-2 px-2 pt-3 pb-1.5">
                    <div className="bg-surface-hover h-4 w-3/5 animate-pulse rounded" />
                    <div className="bg-surface-hover h-3 w-2/5 animate-pulse rounded" />
                  </div>
                </div>
              ))}
            </div>
          ) : allBoards.length === 0 ? (
            <div className="flex flex-col items-center gap-2 px-5 py-16 text-center">
              <span className="bg-accent-soft text-accent-text mb-1 grid h-[54px] w-[54px] place-items-center rounded-[17px]">
                <Presentation size={24} strokeWidth={1.6} />
              </span>
              <p className="text-ink-1 text-[15.5px] font-bold">{t("whiteboard.empty")}</p>
              <p className="text-ink-2 max-w-[30ch] text-[13px]">
                {t("whiteboard.list.emptyHint")}
              </p>
              <button
                type="button"
                onClick={() => setInfoSheet({ mode: "create" })}
                className="bg-accent text-ink-inverse shadow-lift mt-2 inline-flex h-10 items-center gap-1.5 rounded-[12px] px-4 text-[13.5px] font-bold"
              >
                <Plus size={16} strokeWidth={2.4} />
                <span>{t("whiteboard.list.createFirst")}</span>
              </button>
            </div>
          ) : visible.length === 0 ? (
            <div className="flex flex-col items-center gap-2 px-5 py-16 text-center">
              <span className="bg-accent-soft text-accent-text mb-1 grid h-[52px] w-[52px] place-items-center rounded-[16px]">
                {query.trim() ? <SearchX size={23} /> : <Presentation size={23} />}
              </span>
              <p className="text-ink-1 text-[15px] font-bold">
                {t(query.trim() ? "whiteboard.noResults" : "whiteboard.list.scopeEmpty")}
              </p>
              <p className="text-ink-2 max-w-[32ch] text-[13px]">
                {query.trim()
                  ? t("whiteboard.list.noMatchHint", { query: query.trim() })
                  : t("whiteboard.list.scopeEmptyHint")}
              </p>
              <button
                type="button"
                onClick={() => (query.trim() ? setQuery("") : setScope({ kind: "all" }))}
                className="border-line-1 bg-surface text-ink-1 hover:bg-hover mt-2 h-9 rounded-[11px] border px-4 text-[13px] font-semibold"
              >
                {t(query.trim() ? "whiteboard.list.clearSearch" : "whiteboard.list.viewAll")}
              </button>
            </div>
          ) : viewMode === "gallery" ? (
            <div className="medium:grid-cols-2 wide:grid-cols-3 grid grid-cols-1 gap-3.5">
              {visible.map(board => (
                <WhiteboardGalleryCard
                  key={selectionKey(board)}
                  board={board}
                  now={now}
                  query={query}
                  shared={Boolean(board.documentId && sharedIds.has(board.documentId))}
                  selecting={selecting}
                  selected={selectedIds.has(selectionKey(board))}
                  isTablet={isTablet}
                  onOpen={openBoard}
                  onToggleSelect={toggleSelect}
                  onMore={setActionBoard}
                  onPickPages={setPagesBoard}
                />
              ))}
            </div>
          ) : (
            <div className={cn("flex flex-col", selecting ? "gap-2" : "gap-0.5")}>
              {visible.map(board => (
                <WhiteboardListRow
                  key={selectionKey(board)}
                  board={board}
                  now={now}
                  query={query}
                  shared={Boolean(board.documentId && sharedIds.has(board.documentId))}
                  selecting={selecting}
                  selected={selectedIds.has(selectionKey(board))}
                  onOpen={openBoard}
                  onToggleSelect={toggleSelect}
                  onMore={setActionBoard}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      {/* 隐藏文件选择器：设置自定义封面 */}
      <input
        ref={coverInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={e => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void handleCoverFile(file);
        }}
      />

      {/* 底部悬浮暖纸批量操作条（打开子弹窗时自动退让） */}
      <WhiteboardBatchDock
        open={selecting && !batchTagOpen && deleteTargets.length === 0 && infoSheet === null}
        selectedCount={selectedBoards.length}
        busy={busy}
        onTag={() => setBatchTagOpen(true)}
        onExport={() => void handleBatchExport()}
        onDelete={() => setDeleteTargets(selectedBoards)}
      />

      {/* 新建 / 编辑浮层 */}
      <WhiteboardInfoSheet
        open={infoSheet !== null}
        mode={infoSheet?.mode ?? "create"}
        initial={infoSheet?.mode === "edit" ? infoSheet.board : null}
        presetTag={scope.kind === "tag" ? scope.tag : undefined}
        knownTags={knownTagNames}
        busy={busy}
        onClose={() => {
          if (!busy) setInfoSheet(null);
        }}
        onSubmit={handleInfoSubmit}
      />

      {/* 单卡更多操作菜单 */}
      <WhiteboardActionSheet
        board={actionBoard}
        onClose={() => setActionBoard(null)}
        onOpen={board => openBoard(board)}
        onPickPages={setPagesBoard}
        onEdit={board => setInfoSheet({ mode: "edit", board })}
        onPickCover={board => {
          coverTargetRef.current = board;
          setActionBoard(null);
          coverInputRef.current?.click();
        }}
        onRemoveCover={board => void handleRemoveCover(board)}
        onStartBatch={board => {
          setSelecting(true);
          setSelectedIds(board.documentId ? new Set([selectionKey(board)]) : new Set());
        }}
        onDelete={board => setDeleteTargets([board])}
      />

      {/* 多页可视化直达面板 */}
      <WhiteboardPagesSheet
        board={pagesBoard}
        onClose={() => setPagesBoard(null)}
        onOpenPage={(board, idx) => openBoard(board, idx)}
      />

      {/* 删除确认（单卡核验关联项目 / 批量删除） */}
      <WhiteboardDeleteDialog
        targets={deleteTargets}
        busy={busy}
        onCancel={() => !busy && setDeleteTargets([])}
        onConfirm={links => void handleConfirmDelete(links)}
      />

      {/* 手机端排序与顶栏更多菜单 */}
      <WhiteboardSortSheet
        open={sortOpen}
        sort={sort}
        onClose={() => setSortOpen(false)}
        onSelect={setSort}
      />
      <WhiteboardHeaderMenuSheet
        open={headerMenuOpen}
        sort={sort}
        offlineDraftCount={offlineDraftCount}
        onClose={() => setHeaderMenuOpen(false)}
        onStartBatch={() => setSelecting(true)}
        onOpenSort={() => setSortOpen(true)}
        onOpenRecovery={() => setRecoveryOpen(true)}
      />

      {/* 批量加标签面板 */}
      <WhiteboardBatchTagSheet
        open={batchTagOpen}
        count={selectedBoards.length}
        knownTags={knownTagNames}
        busy={busy}
        onClose={() => setBatchTagOpen(false)}
        onApply={tag => void handleBatchTag(tag)}
      />

      {/* 离线共享白板草稿恢复面板 */}
      <BottomSheet
        open={recoveryOpen}
        title={t("whiteboard.offlineDrafts")}
        onClose={() => {
          setRecoveryOpen(false);
          refresh();
        }}
      >
        <BoardRecovery active={collabBoards} />
      </BottomSheet>
    </section>
  );
}
