import { useEffect, useState, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, Ellipsis, Play, Presentation } from "lucide-react";
import {
  DocumentPageSchematic,
  prepareBuiltinWhiteboardTypes,
} from "@tau/whiteboard/collaboration";
import { cn } from "@tau/ui";
import { mobileContentPlugins } from "../../app/plugins/content";
import { resolveLocalMediaSource } from "../../components/editor/localMedia";
import { BatchSelectIndicator } from "../../components/batch/BatchSelectIndicator";
import { useLibraryItemPress } from "../../components/batch/useLibraryItemPress";
import { useMobileI18n } from "../../services/i18n-react";
import type { BoardEntry, BoardPageEntry } from "./session";
import {
  activePageIndex,
  boardElementCount,
  boardSequenceCount,
  formatBoardTime,
  titleHit,
} from "./listModel";

const CANVAS_DOT_BG =
  "bg-surface-hover bg-[radial-gradient(color-mix(in_srgb,var(--tau-ink-1)_13%,transparent)_1px,transparent_1.2px)] bg-[length:14px_14px]";
const COMPACT_DOT_BG =
  "bg-surface-hover bg-[radial-gradient(color-mix(in_srgb,var(--tau-ink-1)_12%,transparent)_1px,transparent_1.1px)] bg-[length:10px_10px]";

function useResolvedCover(snapshot: string) {
  const [resolved, setResolved] = useState<{ source: string; url: string }>();
  const source = snapshot.trim();
  useEffect(() => {
    let active = true;
    if (!source || /^https?:/i.test(source)) return;
    void resolveLocalMediaSource(source, { thumbnail: true })
      .then(url => {
        if (active) setResolved({ source, url });
      })
      .catch(() => {
        if (active) setResolved(undefined);
      });
    return () => {
      active = false;
    };
  }, [source]);
  return {
    url: resolved?.source === source ? resolved.url : "",
    onError: () => setResolved(undefined),
  };
}

function BoardPreview({ page }: { page: BoardPageEntry }) {
  const revision = useSyncExternalStore(
    mobileContentPlugins.subscribe,
    mobileContentPlugins.getRevision
  );
  const { data } = useQuery({
    queryKey: ["whiteboard-schematic-contracts", revision],
    queryFn: async () => {
      const [catalog, builtins] = await Promise.all([
        mobileContentPlugins.prepareWhiteboardContracts(),
        prepareBuiltinWhiteboardTypes(),
      ]);
      return { catalog, types: builtins.types };
    },
    staleTime: Infinity,
  });
  return (
    <DocumentPageSchematic
      elements={page.elements}
      aspect={16 / 10}
      definitions={mobileContentPlugins.whiteboardElements}
      types={data?.types}
      catalog={data?.catalog}
      className="absolute inset-0 h-full w-full"
    />
  );
}

function HighlightedTitle({ text, query }: { text: string; query: string }) {
  const hit = titleHit(text, query);
  if (!hit) return <>{text}</>;
  return (
    <>
      {text.slice(0, hit[0])}
      <mark className="rounded-[3px] bg-[color-mix(in_srgb,var(--tau-accent)_22%,transparent)] px-0.5 text-inherit">
        {text.slice(hit[0], hit[1])}
      </mark>
      {text.slice(hit[1])}
    </>
  );
}

export function PageThumbVisual({
  page,
  coverUrl,
  onCoverError,
  compact = false,
}: {
  page?: BoardPageEntry;
  coverUrl?: string;
  onCoverError?: () => void;
  compact?: boolean;
}) {
  const { t } = useMobileI18n();
  if (coverUrl) {
    return (
      <img
        key={coverUrl}
        src={coverUrl}
        alt=""
        loading="lazy"
        onError={onCoverError}
        className="absolute inset-0 h-full w-full object-cover"
      />
    );
  }

  if (page && page.elementCount > 0 && page.elements.length > 0) {
    return <BoardPreview page={page} />;
  }

  return (
    <div className="text-ink-3 absolute inset-0 flex flex-col items-center justify-center gap-1 text-[12px]">
      <Presentation size={compact ? 15 : 21} strokeWidth={1.5} />
      {!compact && <span>{t("whiteboard.list.blank")}</span>}
    </div>
  );
}

interface SharedCardProps {
  board: BoardEntry;
  now: number;
  query: string;
  shared: boolean;
  selecting: boolean;
  selected: boolean;
  onOpen: (board: BoardEntry, pageIndex?: number) => void;
  onToggleSelect: (board: BoardEntry) => void;
  onMore: (board: BoardEntry) => void;
  onPickPages: (board: BoardEntry) => void;
}

export function WhiteboardGalleryCard({
  board,
  now,
  query,
  shared,
  selecting,
  selected,
  isTablet,
  onOpen,
  onToggleSelect,
  onMore,
  onPickPages,
}: SharedCardProps & { isTablet: boolean }) {
  const { t, locale } = useMobileI18n();
  const [scrub, setScrub] = useState<number | null>(null);
  const isLegacy = board.documentId === null;
  const multi = board.pages.length > 1;
  const activeScrub = isTablet && multi && !selecting ? scrub : null;
  const baseIndex = activePageIndex(board);
  const shownIndex = activeScrub ?? baseIndex;
  const shownPage = board.pages[shownIndex] ?? board.pages[0];
  const cover = useResolvedCover(board.snapshot);
  const showCover = Boolean(cover.url) && activeScrub === null;
  const totalElements = boardElementCount(board);
  const sequences = boardSequenceCount(board);
  const displayTitle = board.title.trim() || t("whiteboard.title");

  const bindPress = useLibraryItemPress<BoardEntry>(
    item => {
      if (selecting) onToggleSelect(item);
      else onOpen(item, activeScrub ?? undefined);
    },
    selecting ? undefined : onMore
  );

  return (
    <article
      role="button"
      tabIndex={0}
      onKeyDown={e => {
        if (e.key === "Enter" && e.target === e.currentTarget) {
          if (selecting) onToggleSelect(board);
          else onOpen(board);
        }
      }}
      aria-pressed={selecting ? selected : undefined}
      onContextMenu={!selecting ? e => e.preventDefault() : undefined}
      {...bindPress(board)}
      className={cn(
        "bg-surface group relative flex cursor-pointer select-none [-webkit-touch-callout:none] flex-col rounded-[18px] border p-[7px] transition-[border-color,box-shadow,background-color] duration-150",
        selected
          ? "border-transparent bg-[color-mix(in_srgb,var(--tau-accent-soft)_34%,var(--tau-bg-surface))] shadow-[inset_0_0_0_1.5px_color-mix(in_srgb,var(--tau-accent)_55%,transparent)]"
          : "border-line-1 hover:shadow-lift hover:border-[color-mix(in_srgb,var(--tau-ink-1)_18%,var(--tau-line-1))]",
        isLegacy && "opacity-75"
      )}
    >
      <div
        className={cn(
          "relative aspect-[16/10] overflow-hidden rounded-[12px] shadow-[inset_0_0_0_1px_var(--tau-line-2)]",
          showCover ? "bg-surface-hover" : CANVAS_DOT_BG
        )}
        onPointerMove={
          isTablet && multi && !selecting
            ? e => {
                if (e.pointerType === "touch" || e.buttons) return;
                const rect = e.currentTarget.getBoundingClientRect();
                const ratio = Math.min(0.999, Math.max(0, (e.clientX - rect.left) / rect.width));
                setScrub(Math.floor(ratio * board.pages.length));
              }
            : undefined
        }
        onPointerLeave={isTablet && multi ? () => setScrub(null) : undefined}
      >
        <PageThumbVisual
          page={shownPage}
          coverUrl={showCover ? cover.url : ""}
          onCoverError={cover.onError}
        />

        {isTablet && multi && !selecting && (
          <>
            <span
              className={cn(
                "bg-surface border-line-2 shadow-lift text-ink-2 pointer-events-none absolute top-2 left-2 inline-flex h-[22px] max-w-[calc(100%-24px)] items-center gap-1.5 rounded-[7px] border px-2 text-[11px] transition-opacity duration-150",
                activeScrub !== null ? "opacity-100" : "opacity-0"
              )}
            >
              <b className="font-tau-mono text-ink-3 text-[10.5px] font-semibold">
                {shownIndex + 1}/{board.pages.length}
              </b>
              <span className="truncate">
                {shownPage?.name || t("whiteboard.pageIndex", { index: shownIndex + 1 })}
              </span>
            </span>
            <div
              className={cn(
                "pointer-events-none absolute right-2.5 bottom-2 left-2.5 flex gap-1 transition-opacity duration-150",
                activeScrub !== null ? "opacity-100" : "opacity-0"
              )}
            >
              {board.pages.map((page, i) => (
                <i
                  key={page.contentId}
                  className={cn(
                    "h-[3px] flex-1 rounded-full transition-colors duration-100",
                    i === shownIndex
                      ? "bg-accent"
                      : "bg-[color-mix(in_srgb,var(--tau-ink-1)_18%,transparent)]"
                  )}
                />
              ))}
            </div>
          </>
        )}
      </div>

      <div className="flex min-w-0 flex-col gap-0.5 px-[7px] pt-[9px] pb-[5px]">
        <div className="flex items-center gap-1.5">
          <h3 className="text-ink-1 min-w-0 flex-1 truncate text-[15px] leading-[1.38] font-bold">
            <HighlightedTitle text={displayTitle} query={query} />
          </h3>
          {selecting ? (
            isLegacy ? null : (
              <BatchSelectIndicator checked={selected} />
            )
          ) : (
            <button
              type="button"
              aria-label={t("whiteboard.more")}
              onPointerDown={e => e.stopPropagation()}
              onClick={e => {
                e.stopPropagation();
                onMore(board);
              }}
              className="text-ink-3 hover:bg-hover hover:text-ink-1 active:bg-press -mr-1 grid h-7 w-7 shrink-0 place-items-center rounded-[8px] transition-colors"
            >
              <Ellipsis size={16} />
            </button>
          )}
        </div>

        {board.description ? (
          <p className="text-ink-2 truncate text-[12.5px] leading-[1.45]">{board.description}</p>
        ) : null}

        <div className="text-ink-3 mt-1 flex items-center gap-1.5 overflow-hidden text-[11.5px] whitespace-nowrap tabular-nums">
          {multi && !selecting && !isLegacy ? (
            <button
              type="button"
              onPointerDown={e => e.stopPropagation()}
              onClick={e => {
                e.stopPropagation();
                onPickPages(board);
              }}
              className="text-ink-2 hover:bg-hover hover:text-ink-1 -ml-1 inline-flex items-center gap-0.5 rounded-[6px] px-1.5 py-0.5 font-semibold transition-colors"
            >
              <span>{t("whiteboard.list.pageCount", { count: board.pages.length })}</span>
              <ChevronDown size={12} strokeWidth={2.2} />
            </button>
          ) : (
            <span>{t("whiteboard.list.pageCount", { count: board.pages.length })}</span>
          )}
          <i className="h-[2.5px] w-[2.5px] shrink-0 rounded-full bg-current" />
          <span>{t("whiteboard.list.elementCount", { count: totalElements })}</span>
          <i className="h-[2.5px] w-[2.5px] shrink-0 rounded-full bg-current" />
          <span className="truncate">{formatBoardTime(board.updated, now, locale, t)}</span>

          {isLegacy ? (
            <span className="bg-warn-soft text-warn ml-auto inline-flex h-5 shrink-0 items-center rounded-full px-2 text-[11px] font-semibold">
              {t("whiteboard.list.legacyShort")}
            </span>
          ) : shared ? (
            <span className="bg-ok-soft text-ok ml-auto inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-2 text-[11px] font-semibold">
              <i className="h-1.5 w-1.5 rounded-full bg-current" />
              {t("whiteboard.list.shared")}
            </span>
          ) : sequences > 0 ? (
            <span className="bg-accent-soft text-accent-text ml-auto inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-2 text-[11px] font-semibold">
              <Play size={10} strokeWidth={2.2} />
              {t("whiteboard.list.presentable")}
            </span>
          ) : null}
        </div>
      </div>
    </article>
  );
}

export function WhiteboardListRow({
  board,
  now,
  query,
  shared,
  selecting,
  selected,
  onOpen,
  onToggleSelect,
  onMore,
}: Omit<SharedCardProps, "onPickPages">) {
  const { t, locale } = useMobileI18n();
  const isLegacy = board.documentId === null;
  const shownPage = board.pages[activePageIndex(board)] ?? board.pages[0];
  const cover = useResolvedCover(board.snapshot);
  const totalElements = boardElementCount(board);
  const sequences = boardSequenceCount(board);
  const displayTitle = board.title.trim() || t("whiteboard.title");

  const bindPress = useLibraryItemPress<BoardEntry>(
    item => {
      if (selecting) onToggleSelect(item);
      else onOpen(item);
    },
    selecting ? undefined : onMore
  );

  return (
    <div
      role="button"
      tabIndex={0}
      aria-pressed={selecting ? selected : undefined}
      onContextMenu={!selecting ? e => e.preventDefault() : undefined}
      onKeyDown={e => {
        if (e.key === "Enter" && e.target === e.currentTarget) {
          if (selecting) onToggleSelect(board);
          else onOpen(board);
        }
      }}
      {...bindPress(board)}
      className={cn(
        "bg-surface flex cursor-pointer select-none [-webkit-touch-callout:none] items-center gap-3 rounded-[14px] border p-2.5 transition-[background-color,border-color] duration-150",
        selecting
          ? selected
            ? "border-[color-mix(in_srgb,var(--tau-accent)_48%,transparent)] bg-[color-mix(in_srgb,var(--tau-accent-soft)_42%,var(--tau-bg-surface))]"
            : "border-line-2 hover:bg-hover"
          : "border-transparent hover:bg-hover [&:not(:last-child)]:shadow-[inset_0_-1px_0_var(--tau-line-2)]",
        isLegacy && "opacity-75"
      )}
    >
      {selecting && (
        <div className={cn("shrink-0", isLegacy && "opacity-25")}>
          <BatchSelectIndicator checked={selected} />
        </div>
      )}

      <div
        className={cn(
          "relative h-[52px] w-[82px] shrink-0 overflow-hidden rounded-[9px] shadow-[inset_0_0_0_1px_var(--tau-line-2)]",
          cover.url ? "bg-surface-hover" : COMPACT_DOT_BG
        )}
      >
        <PageThumbVisual
          page={shownPage}
          coverUrl={cover.url}
          onCoverError={cover.onError}
          compact
        />
      </div>

      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex items-center gap-1.5">
          <span className="text-ink-1 truncate text-[14.5px] font-bold">
            <HighlightedTitle text={displayTitle} query={query} />
          </span>
          {shared && (
            <span className="bg-ok-soft text-ok inline-flex h-[18px] shrink-0 items-center gap-1 rounded-full px-1.5 text-[10.5px] font-semibold">
              <i className="h-1.5 w-1.5 rounded-full bg-current" />
              {t("whiteboard.list.shared")}
            </span>
          )}
          {isLegacy && (
            <span className="bg-warn-soft text-warn inline-flex h-[18px] shrink-0 items-center rounded-full px-1.5 text-[10.5px] font-semibold">
              {t("whiteboard.list.legacyShort")}
            </span>
          )}
        </div>
        {board.description ? (
          <div className="text-ink-2 truncate text-[12px]">{board.description}</div>
        ) : null}
        <div className="text-ink-3 flex items-center gap-1.5 text-[11.5px] tabular-nums">
          <span>{t("whiteboard.list.pageCount", { count: board.pages.length })}</span>
          <i className="h-[2px] w-[2px] rounded-full bg-current" />
          <span>{t("whiteboard.list.elementCount", { count: totalElements })}</span>
          <i className="h-[2px] w-[2px] rounded-full bg-current" />
          <span>{formatBoardTime(board.updated, now, locale, t)}</span>
          {sequences > 0 && (
            <>
              <i className="h-[2px] w-[2px] rounded-full bg-current" />
              <span className="text-accent-text font-medium">
                {t("whiteboard.list.presentable")}
              </span>
            </>
          )}
        </div>
      </div>

      {board.tags.length > 0 && (
        <div className="wide:flex hidden shrink-0 items-center gap-1">
          {board.tags.slice(0, 2).map(tag => (
            <span
              key={tag}
              className="bg-hover text-ink-2 inline-flex h-[22px] max-w-[96px] items-center truncate rounded-full px-2 text-[11px] font-semibold"
            >
              {tag}
            </span>
          ))}
        </div>
      )}

      {!selecting && (
        <button
          type="button"
          aria-label={t("whiteboard.more")}
          onPointerDown={e => e.stopPropagation()}
          onClick={e => {
            e.stopPropagation();
            onMore(board);
          }}
          className="text-ink-3 hover:bg-hover hover:text-ink-1 active:bg-press grid h-8 w-8 shrink-0 place-items-center rounded-[8px] transition-colors"
        >
          <Ellipsis size={16} />
        </button>
      )}
    </div>
  );
}
