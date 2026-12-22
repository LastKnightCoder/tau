import {
  Fragment,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { Search, X } from "lucide-react";
import { ChipCaret, ToolbarChip } from "@tau/shared";
import { Input, Popover, cn } from "@tau/ui";
import { useComposerI18n } from "./i18n";

/** 模型菜单：按服务商分组（组头 = 服务商，项 key = `${providerId}::${modelName}`） */
export interface ChatModelOption {
  key: string;
  label: string;
  description?: string;
}

export interface ChatModelGroup {
  key: string;
  label: string;
  children?: ChatModelOption[];
}

export interface ModelPickerPopoverProps {
  modelGroups: ChatModelGroup[];
  /** 当前选中模型的 key（`${providerId}::${modelName}`），用于列表勾选 */
  currentModelKey?: string;
  currentModelName?: string;
  onModelSelect: ({ key }: { key: string }) => void;
  disabled?: boolean;
  /** 紧凑档（停靠栏 400px）：限制触发按钮宽度 */
  compact?: boolean;
}

interface FilteredModelEntry {
  group: ChatModelGroup;
  model: ChatModelOption;
  flatIndex: number;
}

interface FilteredModelGroup {
  group: ChatModelGroup;
  items: ChatModelOption[];
  startIndex: number;
}

const FIXED_HEIGHT_THRESHOLD = 5;

function tokenizeQuery(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

function extractModelId(key: string): string {
  const separatorIndex = key.indexOf("::");
  return separatorIndex >= 0 ? key.slice(separatorIndex + 2) : key;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function renderHighlightedText(text: string, tokens: string[]): ReactNode {
  if (tokens.length === 0 || !text) return text;
  const uniqueTokens = Array.from(new Set(tokens)).sort((a, b) => b.length - a.length);
  const pattern = new RegExp(`(${uniqueTokens.map(escapeRegExp).join("|")})`, "ig");
  const parts = text.split(pattern);
  if (parts.length <= 1) return text;
  return parts.map((part, index) =>
    index % 2 === 1 ? (
      <mark key={index} className="text-accent-text bg-transparent font-semibold">
        {part}
      </mark>
    ) : (
      <Fragment key={index}>{part}</Fragment>
    )
  );
}

export function ModelPickerPopover({
  modelGroups,
  currentModelKey,
  currentModelName,
  onModelSelect,
  disabled = false,
  compact = false,
}: ModelPickerPopoverProps) {
  const { t, locale } = useComposerI18n();
  const number = (value: number) => new Intl.NumberFormat(locale).format(value);
  const listId = useId();

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const lastNavSourceRef = useRef<"keyboard" | "pointer">("keyboard");

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [hlIndex, setHlIndex] = useState(0);

  const tokens = useMemo(() => tokenizeQuery(query), [query]);

  const { filteredGroups, flatItems, totalModelCount } = useMemo(() => {
    const groups: FilteredModelGroup[] = [];
    const items: FilteredModelEntry[] = [];
    let total = 0;

    for (const group of modelGroups) {
      const children = group.children ?? [];
      total += children.length;

      const matched = children.filter(model => {
        if (tokens.length === 0) return true;
        const haystack =
          `${group.label} ${model.label} ${model.description ?? ""} ${extractModelId(model.key)}`.toLowerCase();
        return tokens.every(token => haystack.includes(token));
      });

      if (matched.length > 0) {
        const startIndex = items.length;
        matched.forEach((model, index) => {
          items.push({ group, model, flatIndex: startIndex + index });
        });
        groups.push({ group, items: matched, startIndex });
      }
    }

    return { filteredGroups: groups, flatItems: items, totalModelCount: total };
  }, [modelGroups, tokens]);

  const activeIndex = useMemo(() => {
    if (flatItems.length === 0) return -1;
    if (hlIndex >= 0 && hlIndex < flatItems.length) return hlIndex;
    return 0;
  }, [flatItems.length, hlIndex]);

  const activeOptionId = activeIndex >= 0 ? `${listId}-opt-${activeIndex}` : undefined;

  useEffect(() => {
    if (disabled && open) {
      setOpen(false);
      setQuery("");
    }
  }, [disabled, open]);

  useEffect(() => {
    if (!open || activeIndex < 0 || lastNavSourceRef.current !== "keyboard") return;
    document.getElementById(`${listId}-opt-${activeIndex}`)?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeIndex, listId]);

  const findDefaultIndex = (groups: ChatModelGroup[]) => {
    let index = 0;
    for (const group of groups) {
      for (const model of group.children ?? []) {
        if (model.key === currentModelKey) return index;
        index += 1;
      }
    }
    return 0;
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen && disabled) return;
    setOpen(nextOpen);
    setQuery("");
    if (nextOpen) {
      lastNavSourceRef.current = "keyboard";
      setHlIndex(findDefaultIndex(modelGroups));
    }
  };

  const selectOption = (key: string, refocusTrigger: boolean) => {
    onModelSelect({ key });
    setOpen(false);
    setQuery("");
    if (refocusTrigger) {
      triggerRef.current?.focus();
    }
  };

  const clearSearch = () => {
    setQuery("");
    lastNavSourceRef.current = "keyboard";
    setHlIndex(findDefaultIndex(modelGroups));
    searchInputRef.current?.focus({ preventScroll: true });
  };

  const handleQueryChange = (event: ChangeEvent<HTMLInputElement>) => {
    setQuery(event.target.value);
    lastNavSourceRef.current = "keyboard";
    setHlIndex(0);
  };

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (flatItems.length > 0) {
        lastNavSourceRef.current = "keyboard";
        setHlIndex(activeIndex < 0 ? 0 : (activeIndex + 1) % flatItems.length);
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (flatItems.length > 0) {
        lastNavSourceRef.current = "keyboard";
        setHlIndex(
          activeIndex < 0
            ? flatItems.length - 1
            : (activeIndex - 1 + flatItems.length) % flatItems.length
        );
      }
    } else if (event.key === "Enter") {
      event.preventDefault();
      const target = activeIndex >= 0 ? flatItems[activeIndex] : undefined;
      if (target) {
        selectOption(target.model.key, true);
      }
    } else if (event.key === "Escape" && query.length > 0) {
      // 有搜索词时首按 Esc 清空搜索，再次 Esc 冒泡给 Popover 关闭并还焦
      event.preventDefault();
      event.stopPropagation();
      clearSearch();
    }
  };

  const trimmedQuery = query.trim();

  return (
    <Popover
      open={open}
      onOpenChange={handleOpenChange}
      placement="top-end"
      arrow={false}
      className="flex w-[288px] max-w-[calc(100vw-16px)] flex-col overflow-hidden"
      trigger={
        <ToolbarChip
          ref={triggerRef}
          disabled={disabled}
          title={currentModelName ?? t("model.select")}
          className={compact ? "max-w-[120px] shrink" : "max-w-[200px] shrink"}
        >
          <span className="min-w-0 truncate font-medium">
            {currentModelName ?? t("model.select")}
          </span>
          <ChipCaret />
        </ToolbarChip>
      }
    >
      <div className="group/search border-line-2 bg-surface flex h-10 shrink-0 items-center gap-2 border-b pr-2.5 pl-3">
        <Search
          aria-hidden
          size={14}
          strokeWidth={1.9}
          className="text-ink-3 group-focus-within/search:text-accent-text shrink-0 transition-colors duration-[140ms]"
        />
        <Input
          data-unstyled
          ref={searchInputRef}
          data-autofocus
          type="text"
          role="combobox"
          aria-label={t("model.searchPlaceholder")}
          aria-expanded={open}
          aria-controls={listId}
          aria-activedescendant={activeOptionId}
          aria-autocomplete="list"
          value={query}
          onChange={handleQueryChange}
          onKeyDown={handleInputKeyDown}
          placeholder={t("model.searchPlaceholder")}
          autoComplete="off"
          spellCheck={false}
          className="text-tau-body text-ink-1 placeholder:text-ink-3 h-full min-w-0 flex-1 bg-transparent outline-none"
        />
        {query.length > 0 && (
          <>
            <span className="text-tau-tiny text-ink-3 shrink-0 tabular-nums">
              {number(flatItems.length)}
            </span>
            <button
              type="button"
              aria-label={t("model.clearSearch")}
              onMouseDown={event => event.preventDefault()}
              onClick={clearSearch}
              className="text-ink-3 hover:bg-hover hover:text-ink-1 grid size-5 shrink-0 place-items-center rounded-[6px] transition-colors duration-[120ms]"
            >
              <X size={13} strokeWidth={2} />
            </button>
          </>
        )}
      </div>

      <div
        id={listId}
        role="listbox"
        aria-label={t("model.select")}
        className={cn(
          "min-h-0 overflow-y-auto overscroll-contain p-[6px]",
          // 向上展开且模型较多时保持稳定高度，避免过滤结果变少导致顶部搜索栏下坠跳动
          totalModelCount >= FIXED_HEIGHT_THRESHOLD ? "h-[286px]" : "min-h-[120px] max-h-[286px]"
        )}
      >
        {flatItems.length === 0 ? (
          <div className="flex h-full min-h-[108px] flex-col items-center justify-center gap-2 px-4 py-5 text-center">
            {trimmedQuery ? (
              <>
                <div className="text-tau-meta text-ink-2">
                  {t("model.emptyTitle", { query: trimmedQuery })}
                </div>
                <div className="text-tau-micro text-ink-3">{t("model.emptyHint")}</div>
                <button
                  type="button"
                  onClick={clearSearch}
                  className="bg-accent-soft text-accent-text mt-0.5 h-[26px] rounded-[7px] px-2.5 text-[12px] font-medium transition-opacity duration-[140ms] hover:opacity-85"
                >
                  {t("model.clearSearch")}
                </button>
              </>
            ) : (
              <div className="text-tau-meta text-ink-3">{t("model.emptyList")}</div>
            )}
          </div>
        ) : (
          filteredGroups.map((entry, groupIndex) => (
            <div key={entry.group.key}>
              {groupIndex > 0 && <div role="separator" className="bg-line-1 mx-1.5 my-1.5 h-px" />}
              <div
                className={cn(
                  "text-ink-3 text-tau-tiny px-2.5 pb-1 font-semibold tracking-[0.03em]",
                  groupIndex === 0 ? "pt-1" : "pt-2"
                )}
              >
                {renderHighlightedText(entry.group.label, tokens)}
              </div>
              {entry.items.map((model, itemIndex) => {
                const flatIndex = entry.startIndex + itemIndex;
                const checked = model.key === currentModelKey;
                const isHl = flatIndex === activeIndex;
                return (
                  <div
                    key={model.key}
                    id={`${listId}-opt-${flatIndex}`}
                    role="option"
                    aria-selected={checked}
                    data-hl={isHl}
                    data-selected={checked}
                    onPointerEnter={() => {
                      lastNavSourceRef.current = "pointer";
                      setHlIndex(flatIndex);
                    }}
                    onMouseDown={event => event.preventDefault()}
                    onClick={() => selectOption(model.key, false)}
                    className={cn(
                      "text-ink-1 rounded-tau-sm text-tau-body mb-[2px] flex min-h-[34px] cursor-pointer items-center gap-[9px] px-2.5 py-1.5 text-left leading-snug last:mb-0",
                      "data-[hl=true]:bg-hover"
                    )}
                  >
                    <span
                      className={cn(
                        "flex size-[15px] shrink-0 items-center justify-center rounded-full border-[1.5px]",
                        checked ? "border-accent" : "border-ink-3"
                      )}
                    >
                      <span
                        className={cn(
                          "bg-accent ease-tau-out size-[7px] rounded-full transition-transform duration-[130ms]",
                          checked ? "scale-100" : "scale-0"
                        )}
                      />
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className={cn("truncate", checked && "font-[550]")}>
                        {renderHighlightedText(model.label, tokens)}
                      </span>
                      {model.description && (
                        <span className="text-tau-tiny text-ink-3 truncate">
                          {renderHighlightedText(model.description, tokens)}
                        </span>
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          ))
        )}
      </div>
    </Popover>
  );
}
