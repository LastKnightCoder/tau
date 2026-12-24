import { distinctSnippet, stripSnippetDirectives } from "@tau/shared/search-snippet";
import { useSearchI18n, type MobileSearchKey } from "./i18n";
import { useState, useRef, useEffect, useMemo, type ReactNode } from "react";
import { Puzzle, Search, SearchX, Trash2 } from "lucide-react";
import { useSearchHistory } from "../../hooks/useSearchHistory";
import { useEdgeFade, useEdgeFadeX } from "../../hooks/useScrollState";
import type {
  UnifiedSearchResponse,
  UnifiedSearchResult,
  UnifiedSearchResultType,
} from "../../types";
import { SearchField } from "../../components/SearchField";
import { useMobileEntityHostRevision } from "../../services/pluginEntities";
import { EntityKindIcon } from "../context/EntityKindIcon";

type SearchFilterType = "all" | UnifiedSearchResultType;

type SearchPageProps = {
  onClose: () => void;
  onSearch: (query: string, page?: number, types?: string[]) => Promise<UnifiedSearchResponse>;
  onOpenResult: (result: UnifiedSearchResult) => void;
  isSearching: boolean;
};

const INSTANT_SEARCH_DEBOUNCE_MS = 180;

const CORE_FILTER_TYPES: readonly UnifiedSearchResultType[] = [
  "card",
  "article",
  "project-item",
  "diary-daily",
  "flashcard",
  "todo",
  "calendar-event",
];

function relativeTime(ts: number, locale: string, justNow: string): string {
  if (!ts) return "";
  const normalized = ts > 0 && ts < 1_000_000_000_000 ? ts * 1000 : ts;
  const minutes = Math.floor((Date.now() - normalized) / 60_000);
  if (minutes < 1) return justNow;
  const relative = new Intl.RelativeTimeFormat(locale, { numeric: "always" });
  if (minutes < 60) return relative.format(-minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return relative.format(-hours, "hour");
  const days = Math.floor(hours / 24);
  if (days < 30) return relative.format(-days, "day");
  return new Intl.DateTimeFormat(locale).format(normalized);
}

const RESULT_TYPE_KEYS: Record<string, MobileSearchKey> = {
  card: "type.card",
  article: "type.article",
  "project-item": "type.project-item",
  "diary-daily": "type.diary-daily",
  flashcard: "type.flashcard",
  "plugin-entity": "type.plugin-entity",
  todo: "type.todo",
  "calendar-event": "type.calendar-event",
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildHighlightRegex(query: string): RegExp | null {
  const tokens = Array.from(
    new Set(
      query
        .trim()
        .split(/\s+/)
        .map(token => token.trim())
        .filter(Boolean)
    )
  ).sort((a, b) => b.length - a.length);
  if (tokens.length === 0) return null;
  return new RegExp(`(${tokens.map(escapeRegExp).join("|")})`, "gi");
}

function highlightText(text: string, regex: RegExp | null): ReactNode {
  if (!text || !regex) return text;
  const parts = text.split(regex);
  if (parts.length <= 1) return text;
  return parts.map((part, index) =>
    index % 2 === 1 ? (
      <mark
        key={index}
        className="bg-accent-soft text-accent-text rounded-[4px] px-0.5 font-semibold"
      >
        {part}
      </mark>
    ) : (
      part
    )
  );
}

function SearchResultItem({
  item,
  highlightRegex,
  onClick,
}: {
  item: UnifiedSearchResult;
  highlightRegex: RegExp | null;
  onClick: () => void;
}) {
  const { t, locale } = useSearchI18n();
  const label =
    item.pluginEntity?.label ||
    (RESULT_TYPE_KEYS[item.type] ? t(RESULT_TYPE_KEYS[item.type]) : item.type);
  const excerpt = stripSnippetDirectives(item.excerpt);
  const titleText =
    stripSnippetDirectives(item.title) ||
    excerpt ||
    t("result.fallback", { type: label || t("type.content"), id: item.id });
  const snippet = distinctSnippet(excerpt, titleText);
  return (
    <button
      type="button"
      onClick={onClick}
      className="card w-full p-4 text-left transition-transform duration-200 active:scale-[0.97]"
    >
      <div className="flex items-center gap-2">
        <span className="bg-accent-soft text-accent inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-bold">
          {item.type === "plugin-entity" && (
            <EntityKindIcon svg={item.pluginEntity?.icon} fallback={Puzzle} size={13} />
          )}
          {label}
        </span>
        {item.containerTitle && item.type !== "diary-daily" ? (
          <span className="text-ink-3 max-w-[45%] truncate text-[11.5px]">
            {item.containerTitle}
          </span>
        ) : null}
        {item.updateTime && (
          <span className="text-ink-3 ml-auto text-[11.5px]">
            {relativeTime(item.updateTime, locale, t("time.justNow"))}
          </span>
        )}
      </div>
      <p
        className={`text-ink-1 mt-2 text-[14px] font-bold ${snippet ? "line-clamp-1" : "line-clamp-3"}`}
      >
        {highlightText(titleText, highlightRegex)}
      </p>
      {snippet && (
        <p className="text-ink-2 mt-1 line-clamp-2 text-[12.5px] leading-relaxed">
          {highlightText(snippet, highlightRegex)}
        </p>
      )}
    </button>
  );
}

export function SearchPage({ onClose, onSearch, onOpenResult, isSearching }: SearchPageProps) {
  const { t, locale } = useSearchI18n();
  const [query, setQuery] = useState("");
  const [selectedType, setSelectedType] = useState<SearchFilterType>("all");
  const [results, setResults] = useState<UnifiedSearchResponse | null>(null);
  const [hasSearched, setHasSearched] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState(false);
  const hostRevision = useMobileEntityHostRevision();
  const inputRef = useRef<HTMLInputElement>(null);
  const onSearchRef = useRef(onSearch);
  onSearchRef.current = onSearch;
  // 请求序号：快速连续搜索时只保留最后一次的结果，防止乱序覆盖
  const searchSeqRef = useRef(0);
  // 记录已立即发起的 (query, type) 键，避免回车/历史/切换类型后防抖重复请求
  const lastExecutedKeyRef = useRef("");
  const resultsKeyRef = useRef("");
  const firstPagePendingRef = useRef(false);
  const pagingRef = useRef(false);
  const queryRef = useRef(query);
  queryRef.current = query;
  const selectedTypeRef = useRef(selectedType);
  selectedTypeRef.current = selectedType;
  const { history, addHistory, clearHistory } = useSearchHistory();
  const scrollRef = useRef<HTMLDivElement>(null);
  const chipsRef = useRef<HTMLDivElement>(null);
  useEdgeFade(scrollRef);
  useEdgeFadeX(chipsRef);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    searchSeqRef.current++;
    lastExecutedKeyRef.current = `${queryRef.current.trim()}\0${selectedTypeRef.current}`;
    setResults(null);
    setHasSearched(false);
    setLoadingMore(false);
    setMoreError(false);
    resultsKeyRef.current = "";
    firstPagePendingRef.current = false;
    pagingRef.current = false;
  }, [hostRevision]);

  const executeSearch = async (
    rawQuery: string,
    typeFilter: SearchFilterType,
    options?: { recordHistory?: boolean }
  ) => {
    const trimmed = rawQuery.trim();
    if (!trimmed) return;

    const seq = ++searchSeqRef.current;
    const key = `${trimmed}\0${typeFilter}`;
    lastExecutedKeyRef.current = key;
    resultsKeyRef.current = "";
    firstPagePendingRef.current = true;
    pagingRef.current = false;
    setResults(null);
    setHasSearched(true);
    setLoadingMore(false);
    setMoreError(false);
    if (options?.recordHistory) {
      addHistory(trimmed);
    }
    try {
      const searchResults =
        typeFilter === "all"
          ? await onSearchRef.current(trimmed)
          : await onSearchRef.current(trimmed, 1, [typeFilter]);
      if (seq !== searchSeqRef.current) return;
      resultsKeyRef.current = key;
      setResults(searchResults);
    } finally {
      if (seq === searchSeqRef.current) firstPagePendingRef.current = false;
    }
  };

  // 即时检索：180ms 防抖；仅清空时还原历史列表
  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      if (lastExecutedKeyRef.current !== "" || hasSearched) {
        searchSeqRef.current++;
        lastExecutedKeyRef.current = "";
        resultsKeyRef.current = "";
        firstPagePendingRef.current = false;
        pagingRef.current = false;
        setResults(null);
        setHasSearched(false);
        setLoadingMore(false);
        setMoreError(false);
      }
      return;
    }

    const key = `${trimmed}\0${selectedType}`;
    if (lastExecutedKeyRef.current === key) return;

    const timer = window.setTimeout(() => {
      if (lastExecutedKeyRef.current === key) return;
      void executeSearch(trimmed, selectedType);
    }, INSTANT_SEARCH_DEBOUNCE_MS);

    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, selectedType]);

  const loadMore = async () => {
    const key = `${query.trim()}\0${selectedType}`;
    if (
      !results ||
      firstPagePendingRef.current ||
      pagingRef.current ||
      resultsKeyRef.current !== key
    )
      return;
    const previous = results;
    const seq = searchSeqRef.current;
    const activeType = selectedType;
    pagingRef.current = true;
    setLoadingMore(true);
    setMoreError(false);
    try {
      const next =
        activeType === "all"
          ? await onSearchRef.current(previous.query, previous.page + 1)
          : await onSearchRef.current(previous.query, previous.page + 1, [activeType]);
      if (seq !== searchSeqRef.current || resultsKeyRef.current !== key) return;
      if (next.page !== previous.page + 1 || next.query !== previous.query) {
        setMoreError(true);
        return;
      }
      const seen = new Set(previous.items.map(item => `${item.type}:${item.id}`));
      setResults({
        ...next,
        items: [
          ...previous.items,
          ...next.items.filter(item => !seen.has(`${item.type}:${item.id}`)),
        ],
      });
    } catch {
      if (seq === searchSeqRef.current) setMoreError(true);
    } finally {
      if (seq === searchSeqRef.current) {
        pagingRef.current = false;
        setLoadingMore(false);
      }
    }
  };

  const handleHistoryClick = (historyQuery: string) => {
    setQuery(historyQuery);
    void executeSearch(historyQuery, selectedType, { recordHistory: true });
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      void executeSearch(query, selectedType, { recordHistory: true });
    }
  };

  const handleSelectType = (nextType: SearchFilterType) => {
    if (nextType === selectedType) return;
    setSelectedType(nextType);
    const trimmed = query.trim();
    if (trimmed) {
      void executeSearch(trimmed, nextType);
    }
  };

  const handleOpenResult = (item: UnifiedSearchResult) => {
    const activeQuery = (results?.query || query).trim();
    if (activeQuery) {
      addHistory(activeQuery);
    }
    onOpenResult(item);
  };

  const typeCounts = results?.typeCounts;
  const totalAcrossAll = useMemo(() => {
    if (!typeCounts) return results?.total ?? 0;
    return Object.values(typeCounts).reduce((sum, count) => sum + count, 0);
  }, [typeCounts, results?.total]);

  const filterTypes = useMemo<SearchFilterType[]>(() => {
    const list: SearchFilterType[] = ["all", ...CORE_FILTER_TYPES];
    if ((typeCounts?.["plugin-entity"] ?? 0) > 0 || selectedType === "plugin-entity") {
      list.push("plugin-entity");
    }
    return list;
  }, [typeCounts, selectedType]);

  const highlightRegex = useMemo(
    () => buildHighlightRegex(results?.query || query),
    [results?.query, query]
  );

  const selectedTypeLabel =
    selectedType === "all"
      ? t("filter.all")
      : RESULT_TYPE_KEYS[selectedType]
        ? t(RESULT_TYPE_KEYS[selectedType])
        : selectedType;

  return (
    <div className="mobile-kb-screen bg-page fixed inset-0 z-50 flex flex-col">
      {/* 搜索栏 */}
      <div className="mobile-topbar topbar-immersive flex items-center gap-3 px-4 pb-2.5">
        <SearchField
          inputRef={inputRef}
          tone="surface"
          value={query}
          onValueChange={setQuery}
          onKeyDown={handleKeyDown}
          placeholder={t("placeholder")}
          className="flex-1"
        />
        <button
          type="button"
          onClick={onClose}
          className="text-ink-2 active:text-ink-1 shrink-0 text-[14px] font-semibold"
        >
          {t("cancel")}
        </button>
      </div>

      {/* 单行类型筛选条 */}
      <div className="px-4 pb-2">
        <div
          ref={chipsRef}
          className="edge-fade-x-scroll scrollbar-hide flex items-center gap-1.5 overflow-x-auto py-0.5"
        >
          {filterTypes.map(typeKey => {
            const active = selectedType === typeKey;
            const label =
              typeKey === "all"
                ? t("filter.all")
                : RESULT_TYPE_KEYS[typeKey]
                  ? t(RESULT_TYPE_KEYS[typeKey])
                  : typeKey;
            const count =
              hasSearched && typeCounts
                ? typeKey === "all"
                  ? totalAcrossAll
                  : (typeCounts[typeKey] ?? 0)
                : undefined;
            return (
              <button
                key={typeKey}
                type="button"
                aria-pressed={active}
                onClick={() => handleSelectType(typeKey)}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-[6px] text-[12.5px] transition-transform active:scale-95 ${
                  active
                    ? "bg-accent-soft text-accent-text font-bold shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--tau-accent)_26%,transparent)]"
                    : "bg-surface text-ink-2 font-semibold shadow-[inset_0_0_0_1px_var(--tau-line-1)]"
                }`}
              >
                <span>{label}</span>
                {typeof count === "number" && (count > 0 || active) ? (
                  <span className="text-[11px] font-medium tabular-nums opacity-70">
                    {count.toLocaleString(locale)}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col">
        <div
          ref={scrollRef}
          className="edge-fade-scroll mobile-page-scroll flex-1 overflow-y-auto overscroll-contain"
        >
          {!hasSearched && history.length > 0 ? (
            <div className="p-4 pt-2">
              <div className="mb-3 flex items-center justify-between px-1">
                <h3 className="text-ink-1 text-[14px] font-extrabold">{t("history")}</h3>
                <button
                  type="button"
                  onClick={clearHistory}
                  className="text-ink-3 active:text-ink-1 p-1 transition-colors"
                  aria-label={t("history.clear")}
                >
                  <Trash2 size={18} aria-hidden="true" />
                </button>
              </div>
              <div className="list-group">
                {history.map(item => (
                  <button
                    key={item}
                    type="button"
                    onClick={() => handleHistoryClick(item)}
                    className="list-item gap-3 px-4 text-left"
                  >
                    <span className="text-ink-3">
                      <Search size={17} aria-hidden="true" />
                    </span>
                    <span className="text-ink-1 flex-1 truncate text-[14px] font-medium">
                      {item}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {hasSearched && (
            <div className="p-4 pt-2">
              {isSearching && !loadingMore && !results ? (
                <div className="py-12 text-center">
                  <div className="border-accent mx-auto h-7 w-7 animate-spin rounded-full border-2 border-t-transparent" />
                  <p className="text-ink-3 mt-3 text-sm">{t("searching")}</p>
                </div>
              ) : results?.items.length ? (
                <div className="space-y-3">
                  <p className="text-ink-3 px-1 text-[12.5px] font-semibold">
                    {t("results", {
                      count: results.total,
                      amount: results.total.toLocaleString(locale),
                    })}
                  </p>
                  {results.items.map(item => (
                    <SearchResultItem
                      key={`${item.type}:${item.id}`}
                      item={item}
                      highlightRegex={highlightRegex}
                      onClick={() => handleOpenResult(item)}
                    />
                  ))}
                  {results.page * results.pageSize < results.total && (
                    <button
                      type="button"
                      disabled={loadingMore}
                      onClick={() => void loadMore()}
                      className="text-accent w-full rounded-xl py-3 text-sm disabled:opacity-50"
                    >
                      {t(loadingMore ? "loading" : moreError ? "more.error" : "more")}
                    </button>
                  )}
                </div>
              ) : isSearching && !loadingMore ? (
                <div className="py-12 text-center">
                  <div className="border-accent mx-auto h-7 w-7 animate-spin rounded-full border-2 border-t-transparent" />
                  <p className="text-ink-3 mt-3 text-sm">{t("searching")}</p>
                </div>
              ) : (
                <div className="py-12 text-center">
                  <SearchX size={34} className="text-ink-3 mx-auto" aria-hidden="true" />
                  <p className="text-ink-3 mt-3 text-sm">
                    {selectedType !== "all" && totalAcrossAll > 0
                      ? t("empty.inType", { type: selectedTypeLabel })
                      : t("empty")}
                  </p>
                  {selectedType !== "all" && totalAcrossAll > 0 ? (
                    <button
                      type="button"
                      onClick={() => handleSelectType("all")}
                      className="bg-accent-soft text-accent-text mt-3 rounded-full px-4 py-1.5 text-[13px] font-bold transition-transform active:scale-95"
                    >
                      {t("empty.switchAll", {
                        count: totalAcrossAll,
                        amount: totalAcrossAll.toLocaleString(locale),
                      })}
                    </button>
                  ) : null}
                </div>
              )}
            </div>
          )}

          {!hasSearched && history.length === 0 && (
            <div className="py-20 text-center">
              <Search size={34} className="text-ink-3 mx-auto" aria-hidden="true" />
              <p className="text-ink-3 mt-3 text-sm">{t("hint")}</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
