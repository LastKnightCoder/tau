import { mediaT, useMediaI18n } from "./i18n";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useRef, useLayoutEffect, useEffect, useMemo, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  AudioLines,
  Check,
  CheckCircle2,
  CheckSquare,
  ChevronLeft,
  FileText,
  Film,
  Hash,
  LayoutGrid,
  List,
  Mic,
  Play,
  Plus,
  Search,
  Tag,
  Trash2,
  X,
} from "lucide-react";
import type {
  MediaNoteDeleteImpact,
  MediaNoteDetailResponse,
  MediaNoteEntry,
  MediaNoteRef,
} from "../../services/mediaNotes";
import { getMediaNoteDeleteImpact } from "../../services/mediaNotes";
import {
  buildMediaTagTree,
  coverGradientForKey,
  DEFAULT_MEDIA_FILTER,
  filterMediaNotes,
  formatMediaDuration,
  mediaProgressRatio,
  watchStatusLabel,
  type MediaFilterState,
  type MediaKindFilter,
  type MediaStatusFilter,
  type MediaTagNode,
  type MediaViewMode,
} from "./model";
import { useMediaCover, useMediaNoteMutations, useMediaNotesQuery } from "./queries";
import { MediaAddSheet } from "./components/MediaAddSheet";
import { AdaptiveDrawerSheet } from "./components/AdaptiveDrawerSheet";
import { PageHeader, PageHeaderButton, PageHeaderTextButton } from "../../components/PageHeader";
import BottomSheet from "../../components/BottomSheet";
import MobileConfirmDialog from "../../components/MobileConfirmDialog";
import { toast } from "../../components/toast";
import { useWindowClass } from "../../router/windowClass";

interface MediaNotesPageProps {
  onBack: () => void;
  onOpenDetail: (
    kind: "video" | "audio",
    id: number,
    options?: { startRecording?: boolean }
  ) => void;
  onOpenPluginSettings: (pluginId: string) => void;
}

function sourceLabel(entry: MediaNoteEntry) {
  switch (entry.sourceKind) {
    case "remote":
      return mediaT("source.remote");
    case "local":
      return mediaT("source.local");
    case "recording":
      return mediaT("source.recording");
    default:
      return entry.sourceLabel;
  }
}

function AudioEmblem({
  sourceKind,
  size,
  raised = false,
}: {
  sourceKind: MediaNoteEntry["sourceKind"];
  size: "sm" | "md" | "lg";
  raised?: boolean;
}) {
  const isRecording = sourceKind === "recording";
  const Icon = isRecording ? Mic : AudioLines;
  const toneClass = isRecording ? "bg-tag-5-soft text-tag-5" : "bg-accent-soft text-accent-text";
  const boxClass =
    size === "lg"
      ? "h-12 w-12 rounded-2xl"
      : size === "md"
        ? "h-7 w-7 rounded-xl"
        : "h-7 w-7 rounded-lg";
  const iconSize = size === "lg" ? 22 : size === "md" ? 14 : 14;
  return (
    <div className={`grid h-full w-full place-items-center ${raised ? "pb-3" : ""}`}>
      <span className={`grid place-items-center ${boxClass} ${toneClass}`}>
        <Icon size={iconSize} strokeWidth={2.1} />
      </span>
    </div>
  );
}

function MediaBrowseCard(props: {
  entry: MediaNoteEntry;
  viewMode: MediaViewMode;
  selecting: boolean;
  selected: boolean;
  onPress: () => void;
}) {
  const { entry, viewMode, selecting, selected, onPress } = props;
  const coverUrl = useMediaCover(entry.coverPath);
  const ratio = mediaProgressRatio(entry);
  const statusText = watchStatusLabel(entry.watchStatus, entry.kind);
  const gradient = useMemo(() => coverGradientForKey(entry.key), [entry.key]);

  if (viewMode === "list") {
    return (
      <button
        type="button"
        onClick={onPress}
        className={`bg-surface border-line-1 active:bg-hover flex w-full items-center gap-3 rounded-2xl border p-2.5 text-left transition-colors ${
          selected ? "ring-accent ring-2" : ""
        }`}
      >
        {selecting && (
          <span
            className={`grid h-5 w-5 shrink-0 place-items-center rounded-full border ${
              selected ? "border-accent bg-accent text-ink-inverse" : "border-line-2 bg-surface"
            }`}
          >
            {selected && <Check size={12} strokeWidth={3} />}
          </span>
        )}

        <div className="relative h-[58px] w-[96px] shrink-0 overflow-hidden rounded-xl">
          {entry.kind === "video" || coverUrl ? (
            coverUrl ? (
              <img src={coverUrl} alt="" className="h-full w-full object-cover" />
            ) : (
              <div
                className={`grid h-full w-full place-items-center text-white/90 ${
                  entry.durationMs && entry.durationMs > 0 ? "pb-3" : ""
                }`}
                style={{ background: gradient }}
              >
                <span className="grid h-6 w-6 place-items-center rounded-full bg-black/25 backdrop-blur-xs">
                  <Play
                    size={11}
                    fill="currentColor"
                    strokeWidth={0}
                    className="translate-x-[0.5px]"
                  />
                </span>
              </div>
            )
          ) : (
            <div className="bg-hover h-full w-full">
              <AudioEmblem
                sourceKind={entry.sourceKind}
                size="md"
                raised={Boolean(entry.durationMs && entry.durationMs > 0)}
              />
            </div>
          )}

          {entry.durationMs && entry.durationMs > 0 ? (
            <span className="absolute right-1 bottom-1 rounded bg-black/65 px-1.5 py-0.5 font-mono text-[9.5px] leading-none font-semibold text-white tabular-nums">
              {formatMediaDuration(entry.durationMs)}
            </span>
          ) : null}

          {ratio > 0 && (
            <div className="absolute inset-x-0 bottom-0 h-[3px] bg-black/25">
              <div className="bg-accent h-full" style={{ width: `${Math.round(ratio * 100)}%` }} />
            </div>
          )}
        </div>

        <div className="min-w-0 flex-1 space-y-1">
          <div className="text-ink-1 line-clamp-2 text-[14px] leading-snug font-bold">
            {entry.title}
          </div>
          <div className="text-ink-3 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11.5px]">
            <span className="text-ink-2 font-medium">{statusText}</span>
            <span>·</span>
            <span>{sourceLabel(entry)}</span>
            {entry.author && (
              <>
                <span>·</span>
                <span className="max-w-[96px] truncate">{entry.author}</span>
              </>
            )}
            <span>·</span>
            <span className="inline-flex items-center gap-0.5">
              <FileText size={10} />
              {entry.noteCount}
            </span>
          </div>
          {entry.tags.length > 0 && (
            <div className="flex flex-wrap items-center gap-1 pt-0.5">
              {entry.tags.slice(0, 2).map(tag => (
                <span
                  key={tag}
                  className="bg-hover text-ink-2 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium"
                >
                  #{tag}
                </span>
              ))}
              {entry.tags.length > 2 && (
                <span className="bg-hover text-ink-3 rounded-md px-1.5 py-0.5 text-[10.5px]">
                  +{entry.tags.length - 2}
                </span>
              )}
            </div>
          )}
        </div>
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={onPress}
      className={`bg-surface border-line-1 active:bg-hover flex flex-col overflow-hidden rounded-2xl border text-left transition-colors ${
        selected ? "ring-accent ring-2" : ""
      }`}
    >
      <div className="relative aspect-video w-full overflow-hidden">
        {entry.kind === "video" || coverUrl ? (
          coverUrl ? (
            <img src={coverUrl} alt="" className="h-full w-full object-cover" />
          ) : (
            <div
              className="grid h-full w-full place-items-center text-white/90"
              style={{ background: gradient }}
            >
              <div className="grid h-11 w-11 place-items-center rounded-full bg-black/25 backdrop-blur-xs">
                <Play size={18} fill="currentColor" strokeWidth={0} />
              </div>
            </div>
          )
        ) : (
          <div className="bg-hover flex h-full w-full flex-col justify-between p-3.5">
            <div className="flex items-center justify-between">
              <span className="bg-surface text-ink-2 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold">
                {entry.sourceKind === "recording" ? <Mic size={11} /> : <AudioLines size={11} />}
                {sourceLabel(entry)}
              </span>
              {entry.durationMs && entry.durationMs > 0 ? (
                <span className="text-ink-3 font-mono text-[11px] font-semibold tabular-nums">
                  {formatMediaDuration(entry.durationMs)}
                </span>
              ) : null}
            </div>
            <div className="flex-1">
              <AudioEmblem sourceKind={entry.sourceKind} size="lg" />
            </div>
            <div className="h-1" />
          </div>
        )}

        {entry.kind === "video" && (
          <>
            <span className="absolute top-2 left-2 rounded-md bg-black/55 px-2 py-0.5 text-[10.5px] font-semibold text-white backdrop-blur-xs">
              {sourceLabel(entry)}
              {entry.transcriptStatus === "ready" ? mediaT("transcribed") : ""}
            </span>
            {entry.durationMs && entry.durationMs > 0 ? (
              <span className="absolute right-2 bottom-2 rounded-md bg-black/65 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-white tabular-nums">
                {formatMediaDuration(entry.durationMs)}
              </span>
            ) : null}
          </>
        )}

        {selecting && (
          <span
            className={`absolute top-2 right-2 grid h-6 w-6 place-items-center rounded-full border shadow-xs ${
              selected
                ? "border-accent bg-accent text-ink-inverse"
                : "border-white/80 bg-black/35 text-transparent"
            }`}
          >
            <Check size={13} strokeWidth={3} />
          </span>
        )}

        {ratio > 0 && (
          <div className="absolute inset-x-0 bottom-0 h-[3px] bg-black/20">
            <div className="bg-accent h-full" style={{ width: `${Math.round(ratio * 100)}%` }} />
          </div>
        )}
      </div>

      <div className="flex flex-1 flex-col justify-between gap-1.5 p-3">
        <div className="text-ink-1 line-clamp-2 text-[14.5px] leading-snug font-bold">
          {entry.title}
        </div>
        <div className="text-ink-3 flex flex-wrap items-center gap-x-1.5 text-[11.5px]">
          <span className="text-ink-2 font-medium">{statusText}</span>
          {entry.author && (
            <>
              <span>·</span>
              <span className="max-w-[120px] truncate">{entry.author}</span>
            </>
          )}
          <span>·</span>
          <span>
            {entry.noteCount} {mediaT("notes")}
          </span>
        </div>
      </div>
    </button>
  );
}

function ContinueCard(props: { entry: MediaNoteEntry; onPress: () => void }) {
  const { entry, onPress } = props;
  const coverUrl = useMediaCover(entry.coverPath);
  const ratio = mediaProgressRatio(entry);
  const gradient = useMemo(() => coverGradientForKey(entry.key), [entry.key]);

  return (
    <button
      type="button"
      onClick={onPress}
      className="bg-surface border-line-1 active:bg-hover flex w-[268px] shrink-0 items-center gap-2.5 rounded-2xl border p-2 text-left transition-colors"
    >
      <div className="relative h-[48px] w-[72px] shrink-0 overflow-hidden rounded-xl">
        {entry.kind === "video" || coverUrl ? (
          coverUrl ? (
            <img src={coverUrl} alt="" className="h-full w-full object-cover" />
          ) : (
            <div
              className="grid h-full w-full place-items-center text-white/90"
              style={{ background: gradient }}
            >
              <Play size={14} fill="currentColor" strokeWidth={0} />
            </div>
          )
        ) : (
          <div className="bg-hover h-full w-full">
            <AudioEmblem sourceKind={entry.sourceKind} size="sm" />
          </div>
        )}
        {ratio > 0 && (
          <div className="absolute inset-x-0 bottom-0 h-[3px] bg-black/25">
            <div className="bg-accent h-full" style={{ width: `${Math.round(ratio * 100)}%` }} />
          </div>
        )}
      </div>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="text-ink-1 line-clamp-1 text-[13px] font-bold">{entry.title}</div>
        <div className="text-ink-3 flex items-center gap-1 text-[11px] tabular-nums">
          <span className="truncate">{sourceLabel(entry)}</span>
          <span>·</span>
          <span className="shrink-0 font-mono">
            {formatMediaDuration(entry.lastPositionMs)}
            {entry.durationMs ? ` / ${formatMediaDuration(entry.durationMs)}` : ""}
          </span>
        </div>
      </div>
    </button>
  );
}

function TagTreeList(props: {
  nodes: MediaTagNode[];
  selectedTag: string;
  depth?: number;
  onSelect: (path: string) => void;
}) {
  const { nodes, selectedTag, depth = 0, onSelect } = props;
  return (
    <div className="space-y-1">
      {nodes.map(node => {
        const active = selectedTag === node.path;
        return (
          <div key={node.path}>
            <button
              type="button"
              onClick={() => onSelect(node.path)}
              style={{ paddingLeft: `${12 + depth * 18}px` }}
              className={`flex w-full items-center justify-between rounded-xl py-2.5 pr-3 text-left text-[14px] transition-colors ${
                active
                  ? "bg-accent-soft text-accent-text font-bold"
                  : "text-ink-1 active:bg-hover font-medium"
              }`}
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <Hash size={13} className="shrink-0 opacity-65" />
                <span className="truncate">{node.name}</span>
              </span>
              <span className="text-ink-3 shrink-0 font-mono text-[12px] tabular-nums">
                {node.count}
              </span>
            </button>
            {node.children.length > 0 && (
              <TagTreeList
                nodes={node.children}
                selectedTag={selectedTag}
                depth={depth + 1}
                onSelect={onSelect}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

export function MediaNotesPage(props: MediaNotesPageProps) {
  useMediaI18n();
  const { onBack, onOpenDetail, onOpenPluginSettings } = props;
  const windowClass = useWindowClass();
  const { data, isLoading, isError, refetch } = useMediaNotesQuery();
  const mutations = useMediaNoteMutations();

  const [filter, setFilter] = useState<MediaFilterState>(DEFAULT_MEDIA_FILTER);
  const [viewMode, setViewMode] = useState<MediaViewMode>("grid");
  const [addOpen, setAddOpen] = useState(false);
  const [tagSheetOpen, setTagSheetOpen] = useState(false);

  const [selecting, setSelecting] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [batchTagOpen, setBatchTagOpen] = useState(false);
  const [batchTagInput, setBatchTagInput] = useState("");
  const [batchDeleteImpact, setBatchDeleteImpact] = useState<MediaNoteDeleteImpact | null>(null);
  const [batchDeleting, setBatchDeleting] = useState(false);

  const allItems = data?.items ?? [];
  const counts = data?.counts ?? { all: 0, unwatched: 0, watching: 0, done: 0, archived: 0 };
  const continueItems = data?.continueItems ?? [];

  const filteredItems = useMemo(() => filterMediaNotes(allItems, filter), [allItems, filter]);
  const tagTree = useMemo(() => buildMediaTagTree(allItems), [allItems]);
  const existingTags = useMemo(() => {
    const set = new Set<string>();
    for (const item of allItems) {
      for (const t of item.tags) set.add(t);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, "zh-CN"));
  }, [allItems]);

  const selectedRefs = useMemo<MediaNoteRef[]>(() => {
    const map = new Map(allItems.map(item => [item.key, item]));
    const refs: MediaNoteRef[] = [];
    for (const key of selectedKeys) {
      const entry = map.get(key);
      if (entry) refs.push({ kind: entry.kind, id: entry.id });
    }
    return refs;
  }, [allItems, selectedKeys]);

  const toggleSelectKey = (key: string) => {
    setSelectedKeys(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const exitSelection = () => {
    setSelecting(false);
    setSelectedKeys(new Set());
  };

  const handleBatchStatus = async (status: "done" | "archived" | "unarchive") => {
    if (!selectedRefs.length) return;
    try {
      await mutations.batchUpdate.mutateAsync({ refs: selectedRefs, watchStatus: status });
      toast({ type: "success", text: mediaT("batch.updated", { value: selectedRefs.length }) });
      exitSelection();
    } catch {
      toast({ type: "error", text: mediaT("batch.failed") });
    }
  };

  const handleBatchAddTag = async (overrideTag?: string) => {
    const raw = overrideTag ?? batchTagInput;
    const cleaned = raw
      .trim()
      .split("/")
      .map(s => s.trim())
      .filter(Boolean)
      .join("/");
    if (!cleaned || !selectedRefs.length) return;
    try {
      await mutations.batchUpdate.mutateAsync({ refs: selectedRefs, addTags: [cleaned] });
      toast({
        type: "success",
        text: mediaT("batch.tagged", { value: selectedRefs.length, tag: cleaned }),
      });
      setBatchTagInput("");
      setBatchTagOpen(false);
      exitSelection();
    } catch {
      toast({ type: "error", text: mediaT("batch.tagFailed") });
    }
  };

  const handleRequestBatchDelete = async () => {
    if (!selectedRefs.length) return;
    try {
      const impact = await getMediaNoteDeleteImpact(selectedRefs);
      setBatchDeleteImpact(impact);
    } catch {
      toast({ type: "error", text: mediaT("delete.impactFailed") });
    }
  };

  const handleConfirmBatchDelete = async () => {
    if (!selectedRefs.length) return;
    setBatchDeleting(true);
    try {
      await mutations.deleteBatch.mutateAsync(selectedRefs);
      toast({ type: "success", text: mediaT("batch.deleted", { value: selectedRefs.length }) });
      setBatchDeleteImpact(null);
      exitSelection();
    } catch {
      toast({ type: "error", text: mediaT("delete.failed") });
    } finally {
      setBatchDeleting(false);
    }
  };

  const handleCreated = (
    detail: MediaNoteDetailResponse,
    options?: { startRecording?: boolean }
  ) => {
    onOpenDetail(detail.entry.kind, detail.entry.id, options);
  };

  const gridColsClass =
    windowClass === "wide"
      ? "grid-cols-3"
      : windowClass === "medium"
        ? "grid-cols-2"
        : "grid-cols-1";

  const scrollRef = useRef<HTMLDivElement>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  const cols =
    viewMode === "list" ? 1 : windowClass === "wide" ? 3 : windowClass === "medium" ? 2 : 1;
  const [limit, setLimit] = useState(48);
  useLayoutEffect(() => {
    setLimit(48);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [filter, cols, viewMode]);
  useLayoutEffect(() => {
    const rows = rowsRef.current,
      scroll = scrollRef.current;
    if (!rows || !scroll) return;
    const update = () =>
      setScrollMargin(
        rows.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop
      );
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(scroll);
    if (rows.parentElement) observer.observe(rows.parentElement);
    return () => observer.disconnect();
  }, [filteredItems.length, viewMode, cols, selecting, isError]);
  const virtualizer = useVirtualizer({
    count: Math.ceil(Math.min(limit, filteredItems.length) / cols),
    getScrollElement: () => scrollRef.current,
    getItemKey: index => viewMode + cols + filteredItems[index * cols].key,
    estimateSize: () => (viewMode === "list" ? 105 : 300),
    scrollMargin,
    overscan: 4,
  });
  const virtualRows = virtualizer.getVirtualItems();
  const last = virtualRows.at(-1)?.index ?? -1;
  useEffect(() => {
    if (limit < filteredItems.length && (last + 2) * cols >= limit) setLimit(value => value + 48);
  }, [last, cols, limit, filteredItems.length]);

  const showContinueStrip =
    !selecting &&
    continueItems.length > 0 &&
    filter.status === "all" &&
    filter.kind === "all" &&
    !filter.tag &&
    !filter.query.trim();

  const kindOptions: Array<{ value: MediaKindFilter; label: string }> = [
    { value: "all", label: mediaT("all") },
    { value: "video", label: mediaT("video") },
    { value: "audio", label: mediaT("audio") },
  ];

  const statusOptions: Array<{ value: MediaStatusFilter; label: string; count: number }> = [
    { value: "all", label: mediaT("all"), count: counts.all },
    { value: "watching", label: mediaT("playing"), count: counts.watching },
    { value: "unwatched", label: mediaT("unplayed"), count: counts.unwatched },
    { value: "done", label: mediaT("completed"), count: counts.done },
    { value: "archived", label: mediaT("archive"), count: counts.archived },
  ];

  return (
    <div className="bg-page flex h-full flex-col overflow-hidden">
      {selecting ? (
        <PageHeader
          title={mediaT("batch.selected", { value: selectedKeys.size })}
          leading={
            <PageHeaderTextButton tone="muted" onClick={exitSelection}>
              {mediaT("done")}
            </PageHeaderTextButton>
          }
          actions={
            <PageHeaderTextButton
              tone="primary"
              onClick={() => {
                if (selectedKeys.size === filteredItems.length) {
                  setSelectedKeys(new Set());
                } else {
                  setSelectedKeys(new Set(filteredItems.map(item => item.key)));
                }
              }}
            >
              {selectedKeys.size === filteredItems.length && filteredItems.length > 0
                ? mediaT("deselect")
                : mediaT("select")}
            </PageHeaderTextButton>
          }
        />
      ) : (
        <PageHeader>
          {windowClass === "compact" && (
            <PageHeaderButton
              icon={<ChevronLeft size={22} strokeWidth={2.4} />}
              aria-label={mediaT("back")}
              onClick={onBack}
            />
          )}
          <h1
            className={`text-ink-1 inline-flex min-w-0 flex-1 items-baseline gap-1.5 truncate font-extrabold ${
              windowClass === "compact" ? "text-[18px]" : "pl-1.5 text-[20px]"
            }`}
          >
            <span>{mediaT("media")}</span>
            <span className="text-ink-3 font-mono text-[13px] font-semibold tabular-nums">
              {filteredItems.length}
            </span>
          </h1>
          <div className="flex shrink-0 items-center gap-1.5">
            <PageHeaderButton
              icon={viewMode === "grid" ? <List /> : <LayoutGrid />}
              aria-label={viewMode === "grid" ? mediaT("list") : mediaT("grid")}
              onClick={() => setViewMode(prev => (prev === "grid" ? "list" : "grid"))}
            />
            <PageHeaderButton
              icon={<CheckSquare />}
              aria-label={mediaT("batch")}
              onClick={() => setSelecting(true)}
            />
            <PageHeaderButton
              variant="brand"
              icon={<Plus size={20} strokeWidth={2.5} />}
              aria-label={mediaT("add.media")}
              onClick={() => setAddOpen(true)}
            />
          </div>
        </PageHeader>
      )}

      <div
        ref={scrollRef}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-2"
        style={{
          paddingBottom: "calc(28px + var(--mobile-screen-safe-bottom))",
        }}
        data-allow-touchmove="true"
      >
        <div className="mx-auto max-w-[1160px] space-y-4">
          {/* 批量模式原位替换搜索与筛选区，不遮挡底部列表 */}
          {selecting ? (
            <div className="bg-surface border-line-1 space-y-2.5 rounded-2xl border p-3">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={selectedRefs.length === 0}
                  onClick={() => void handleBatchStatus("done")}
                  className="bg-hover text-ink-1 active:bg-press inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[12.5px] font-semibold disabled:opacity-40"
                >
                  <CheckCircle2 size={14} />
                  <span>{mediaT("mark.done")}</span>
                </button>
                <button
                  type="button"
                  disabled={selectedRefs.length === 0}
                  onClick={() =>
                    void handleBatchStatus(filter.status === "archived" ? "unarchive" : "archived")
                  }
                  className="bg-hover text-ink-1 active:bg-press inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[12.5px] font-semibold disabled:opacity-40"
                >
                  {filter.status === "archived" ? (
                    <ArchiveRestore size={14} />
                  ) : (
                    <Archive size={14} />
                  )}
                  <span>
                    {filter.status === "archived" ? mediaT("restore") : mediaT("archive")}
                  </span>
                </button>
                <button
                  type="button"
                  disabled={selectedRefs.length === 0}
                  onClick={() => setBatchTagOpen(true)}
                  className="bg-hover text-ink-1 active:bg-press inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[12.5px] font-semibold disabled:opacity-40"
                >
                  <Tag size={14} />
                  <span>{mediaT("tag")}</span>
                </button>
                <button
                  type="button"
                  disabled={selectedRefs.length === 0}
                  onClick={() => void handleRequestBatchDelete()}
                  className="bg-tag-5-soft text-tag-5 inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-[12.5px] font-semibold active:opacity-80 disabled:opacity-40"
                >
                  <Trash2 size={14} />
                  <span>{mediaT("delete")}</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-2.5">
              <div className="bg-surface border-line-1 flex items-center gap-2 rounded-2xl border px-3 py-2">
                <Search size={16} className="text-ink-3 shrink-0" />
                <input
                  type="search"
                  value={filter.query}
                  onChange={e => setFilter(prev => ({ ...prev, query: e.target.value }))}
                  placeholder={mediaT("search")}
                  className="text-ink-1 placeholder:text-ink-3 min-w-0 flex-1 bg-transparent text-[14px] outline-none"
                />
                {filter.query && (
                  <button
                    type="button"
                    onClick={() => setFilter(prev => ({ ...prev, query: "" }))}
                    className="text-ink-3 p-0.5"
                    aria-label={mediaT("clear")}
                  >
                    <X size={15} />
                  </button>
                )}
              </div>

              <div className="flex items-center gap-2 overflow-x-auto pb-0.5">
                {/* 类型分段 */}
                <div className="bg-surface border-line-1 flex shrink-0 items-center rounded-full border p-0.5">
                  {kindOptions.map(opt => {
                    const active = filter.kind === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setFilter(prev => ({ ...prev, kind: opt.value }))}
                        className={`rounded-full px-2.5 py-1 text-[12px] font-semibold transition-colors ${
                          active ? "bg-accent-soft text-accent-text" : "text-ink-2"
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>

                {/* 标签树入口 */}
                <button
                  type="button"
                  onClick={() => setTagSheetOpen(true)}
                  className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-3 py-1.5 text-[12px] font-semibold transition-colors ${
                    filter.tag
                      ? "border-accent/30 bg-accent-soft text-accent-text"
                      : "border-line-1 bg-surface text-ink-2"
                  }`}
                >
                  <Tag size={12} />
                  <span>{filter.tag ? `#${filter.tag}` : mediaT("tags")}</span>
                  {filter.tag && (
                    <span
                      role="button"
                      tabIndex={0}
                      onClick={e => {
                        e.stopPropagation();
                        setFilter(prev => ({ ...prev, tag: "" }));
                      }}
                      className="ml-0.5 opacity-75"
                    >
                      <X size={12} />
                    </span>
                  )}
                </button>

                {/* 状态 chips */}
                {statusOptions.map(opt => {
                  const active = filter.status === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => setFilter(prev => ({ ...prev, status: opt.value }))}
                      className={`shrink-0 rounded-full border px-3 py-1.5 text-[12px] font-semibold tabular-nums transition-colors ${
                        active
                          ? "border-accent/30 bg-accent-soft text-accent-text"
                          : "border-line-1 bg-surface text-ink-2"
                      }`}
                    >
                      {opt.label}
                      {opt.count > 0 ? ` ${opt.count}` : ""}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* 继续观看 / 收听 */}
          {showContinueStrip && (
            <section className="space-y-2">
              <div className="flex items-center justify-between px-0.5 text-[12.5px]">
                <span className="text-ink-2 font-bold">{mediaT("continue")}</span>
                <span className="text-ink-3 font-medium">
                  {continueItems.length} {mediaT("inProgress")}
                </span>
              </div>
              <div className="flex gap-2.5 overflow-x-auto pb-1">
                {continueItems.map(entry => (
                  <ContinueCard
                    key={entry.key}
                    entry={entry}
                    onPress={() => onOpenDetail(entry.kind, entry.id)}
                  />
                ))}
              </div>
            </section>
          )}

          {/* 主列表 */}
          {isError ? (
            <div className="bg-surface border-line-1 flex flex-col items-center gap-3 rounded-3xl border px-6 py-12 text-center">
              <p className="text-ink-2 text-[14px] font-medium">{mediaT("library.error")}</p>
              <button
                type="button"
                onClick={() => void refetch()}
                className="bg-accent-soft text-accent-text active:bg-press rounded-full px-5 py-2 text-[13px] font-semibold"
              >
                {mediaT("retry")}
              </button>
            </div>
          ) : isLoading ? (
            <div className="text-ink-3 py-16 text-center text-[13.5px]">{mediaT("loading")}</div>
          ) : filteredItems.length === 0 ? (
            <div className="bg-surface border-line-1 flex flex-col items-center gap-3 rounded-3xl border px-6 py-12 text-center">
              <div className="bg-hover text-ink-3 grid h-12 w-12 place-items-center rounded-2xl">
                <Film size={22} />
              </div>
              <div className="text-ink-1 text-[15px] font-bold">
                {allItems.length === 0 ? mediaT("library.empty") : mediaT("library.noResults")}
              </div>
              {allItems.length === 0 ? (
                <button
                  type="button"
                  onClick={() => setAddOpen(true)}
                  className="bg-accent text-ink-inverse mt-1 inline-flex items-center gap-1.5 rounded-full px-5 py-2.5 text-[13.5px] font-semibold"
                >
                  <Plus size={15} />
                  <span>{mediaT("add.record")}</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setFilter(DEFAULT_MEDIA_FILTER)}
                  className="bg-hover text-ink-1 rounded-full px-4 py-2 text-[13px] font-semibold"
                >
                  {mediaT("reset")}
                </button>
              )}
            </div>
          ) : (
            <div ref={rowsRef} className="relative" style={{ height: virtualizer.getTotalSize() }}>
              {virtualRows.map(row => (
                <div
                  key={row.key}
                  data-index={row.index}
                  ref={virtualizer.measureElement}
                  className={
                    "absolute top-0 left-0 grid w-full gap-3 pb-3 " +
                    (viewMode === "grid" ? gridColsClass : "grid-cols-1")
                  }
                  style={{ transform: "translateY(" + (row.start - scrollMargin) + "px)" }}
                >
                  {filteredItems.slice(row.index * cols, (row.index + 1) * cols).map(entry => (
                    <MediaBrowseCard
                      key={entry.key}
                      entry={entry}
                      viewMode={viewMode}
                      selecting={selecting}
                      selected={selectedKeys.has(entry.key)}
                      onPress={() =>
                        selecting ? toggleSelectKey(entry.key) : onOpenDetail(entry.kind, entry.id)
                      }
                    />
                  ))}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* 标签树 Sheet（平板右侧抽屉 / 手机 BottomSheet） */}
      <AdaptiveDrawerSheet
        open={tagSheetOpen}
        title={mediaT("tags.filter")}
        onClose={() => setTagSheetOpen(false)}
      >
        <div className="space-y-2">
          <button
            type="button"
            onClick={() => {
              setFilter(prev => ({ ...prev, tag: "" }));
              setTagSheetOpen(false);
            }}
            className={`flex w-full items-center justify-between rounded-xl px-3 py-2.5 text-[14px] ${
              !filter.tag
                ? "bg-accent-soft text-accent-text font-bold"
                : "text-ink-1 active:bg-hover font-medium"
            }`}
          >
            <span>{mediaT("tags.all")}</span>
            <span className="text-ink-3 font-mono text-[12px]">{counts.all}</span>
          </button>

          {tagTree.length === 0 ? (
            <div className="text-ink-3 py-6 text-center text-[13px]">{mediaT("tags.empty")}</div>
          ) : (
            <TagTreeList
              nodes={tagTree}
              selectedTag={filter.tag}
              onSelect={path => {
                setFilter(prev => ({ ...prev, tag: path }));
                setTagSheetOpen(false);
              }}
            />
          )}
        </div>
      </AdaptiveDrawerSheet>

      {/* 批量加标签 Sheet */}
      <BottomSheet
        open={batchTagOpen}
        title={mediaT("tags.batch")}
        onClose={() => setBatchTagOpen(false)}
      >
        <div className="space-y-4">
          {existingTags.length > 0 && (
            <div className="space-y-2">
              <div className="text-ink-3 text-[12px] font-semibold">{mediaT("tags.existing")}</div>
              <div className="flex flex-wrap gap-1.5">
                {existingTags.slice(0, 16).map(tag => (
                  <button
                    key={tag}
                    type="button"
                    onClick={() => void handleBatchAddTag(tag)}
                    className="bg-hover text-ink-1 active:bg-press rounded-full px-3 py-1.5 text-[12.5px] font-medium"
                  >
                    #{tag}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className="space-y-2">
            <div className="text-ink-3 text-[12px] font-semibold">{mediaT("tags.new")}</div>
            <input
              type="text"
              value={batchTagInput}
              onChange={e => setBatchTagInput(e.target.value)}
              placeholder={mediaT("tags.example")}
              className="border-line-1 bg-hover text-ink-1 w-full rounded-xl border px-3 py-2.5 text-[14px] outline-none"
            />
          </div>
          <button
            type="button"
            onClick={() => void handleBatchAddTag()}
            className="bg-accent text-ink-inverse w-full rounded-xl py-2.5 text-[14px] font-semibold"
          >
            {mediaT("tags.apply")}
            {selectedRefs.length} {mediaT("items")}
          </button>
        </div>
      </BottomSheet>

      {/* 批量删除确认 */}
      <MobileConfirmDialog
        open={batchDeleteImpact !== null}
        title={mediaT("batch.confirm", { value: batchDeleteImpact?.count ?? 0 })}
        description={
          batchDeleteImpact
            ? mediaT("delete.details", {
                value: batchDeleteImpact.noteCount,
                projects: batchDeleteImpact.linkedProjectCount,
              })
            : undefined
        }
        confirmText={batchDeleting ? mediaT("deleting") : mediaT("delete.confirm")}
        danger
        loading={batchDeleting}
        onCancel={() => setBatchDeleteImpact(null)}
        onConfirm={() => void handleConfirmBatchDelete()}
      />

      {/* 添加音视频 Sheet */}
      <MediaAddSheet
        open={addOpen}
        onClose={() => setAddOpen(false)}
        onCreated={handleCreated}
        onOpenPluginSettings={onOpenPluginSettings}
      />
    </div>
  );
}
