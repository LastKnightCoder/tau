// 批量标签选择浮层（对齐 ContentTagTreeSheet.tsx 暖纸分组列表规范）：
// 单搜索/新建框 + 单组暖纸圆角列表（每标签仅一行，支持全选 / 半选 / 将移除三态循环），零深底凹槽。

import { Input } from "@tau/ui";
import { useEffect, useMemo, useState } from "react";
import { Check, Loader2, Minus, Plus, Search, X } from "lucide-react";
import { BottomSheet } from "../BottomSheet";
import type { BatchTagChange } from "./batchOperations";
import { normalizeTagName, tagToneVars } from "../tagTone";
import { useMobileBatchI18n } from "./i18n";

type TagBaseState = "all" | "partial" | "none";
type TagOverride = "add" | "remove";

type BatchTagSheetProps = {
  open: boolean;
  kind: "card" | "article";
  selectedItems: ReadonlyArray<{ id: number; tags: readonly string[] }>;
  allKnownTags: readonly string[];
  busy?: boolean;
  onApply: (change: BatchTagChange) => Promise<void>;
  onClose: () => void;
};

export function BatchTagSheet({
  open,
  kind,
  selectedItems,
  allKnownTags,
  busy = false,
  onApply,
  onClose,
}: BatchTagSheetProps) {
  const { t, locale } = useMobileBatchI18n();
  const [keyword, setKeyword] = useState("");
  const [overrides, setOverrides] = useState(() => new Map<string, TagOverride>());
  const [createdTags, setCreatedTags] = useState<string[]>([]);

  useEffect(() => {
    if (!open) return;
    setKeyword("");
    setOverrides(new Map());
    setCreatedTags([]);
  }, [open]);

  const baseInfoMap = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of selectedItems) {
      for (const tag of new Set(item.tags)) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    const result = new Map<string, { state: TagBaseState; count: number }>();
    const total = selectedItems.length;
    for (const [tag, count] of counts) {
      const state: TagBaseState = count === 0 ? "none" : count === total ? "all" : "partial";
      result.set(tag, { state, count });
    }
    return result;
  }, [selectedItems]);

  const sortedTags = useMemo(() => {
    const merged = new Set<string>(createdTags);
    for (const tag of allKnownTags) merged.add(tag);
    for (const item of selectedItems) {
      for (const tag of item.tags) merged.add(tag);
    }
    const rank: Record<TagBaseState, number> = { all: 0, partial: 1, none: 2 };
    return [...merged].sort((a, b) => {
      const ra = rank[baseInfoMap.get(a)?.state ?? "none"];
      const rb = rank[baseInfoMap.get(b)?.state ?? "none"];
      return ra - rb || a.localeCompare(b, locale);
    });
  }, [allKnownTags, baseInfoMap, createdTags, locale, selectedItems]);

  const cleanKeyword = normalizeTagName(keyword);
  const keywordLower = cleanKeyword.toLowerCase();

  const visibleTags = useMemo(() => {
    if (!keywordLower) return sortedTags;
    return sortedTags.filter(tag => tag.toLowerCase().includes(keywordLower));
  }, [keywordLower, sortedTags]);

  const hasExactMatch =
    Boolean(cleanKeyword) && sortedTags.some(tag => tag.toLowerCase() === keywordLower);

  const { addTags, removeTags } = useMemo(() => {
    const adds: string[] = [];
    const removes: string[] = [];
    for (const [tag, action] of overrides) {
      if (action === "add") adds.push(tag);
      else if (action === "remove") removes.push(tag);
    }
    return { addTags: adds, removeTags: removes };
  }, [overrides]);

  const cycleTag = (tag: string) => {
    const baseState = baseInfoMap.get(tag)?.state ?? "none";
    setOverrides(prev => {
      const next = new Map(prev);
      const cur = next.get(tag);
      if (baseState === "all") {
        if (cur === "remove") next.delete(tag);
        else next.set(tag, "remove");
      } else if (baseState === "partial") {
        if (!cur) next.set(tag, "add");
        else if (cur === "add") next.set(tag, "remove");
        else next.delete(tag);
      } else {
        if (cur === "add") next.delete(tag);
        else next.set(tag, "add");
      }
      return next;
    });
  };

  const handleCreateTag = () => {
    if (!cleanKeyword) return;
    setCreatedTags(prev => (prev.includes(cleanKeyword) ? prev : [cleanKeyword, ...prev]));
    setOverrides(prev => new Map(prev).set(cleanKeyword, "add"));
    setKeyword("");
  };

  const summaryParts: string[] = [];
  if (addTags.length > 0) summaryParts.push(t("tag.ctaAddPart", { count: addTags.length }));
  if (removeTags.length > 0)
    summaryParts.push(t("tag.ctaRemovePart", { count: removeTags.length }));
  const hasChanges = addTags.length > 0 || removeTags.length > 0;

  return (
    <BottomSheet open={open} title={t("tag.title")} dismissible={!busy} onClose={onClose}>
      <div className="space-y-3 pb-1">
        <p className="text-ink-3 -mt-1 text-center text-[12px]">
          {t(kind === "card" ? "tag.subtitleCards" : "tag.subtitleArticles", {
            count: selectedItems.length.toLocaleString(locale),
          })}
        </p>

        {/* 单搜索/新建框：与纸同底 + 细描边，禁止深色凹槽 */}
        <div className="bg-surface border-line-1 focus-within:border-accent/50 flex h-10 items-center gap-2 rounded-[13px] border px-3 transition-colors">
          <Search size={15} className="text-ink-3 shrink-0" aria-hidden />
          <Input
            data-unstyled
            disabled={busy}
            type="text"
            value={keyword}
            onChange={e => setKeyword(e.target.value)}
            onKeyDown={e => {
              if (e.key === "Enter" && cleanKeyword && !hasExactMatch) {
                e.preventDefault();
                handleCreateTag();
              }
            }}
            placeholder={t("tag.searchPlaceholder")}
            className="text-ink-1 placeholder:text-ink-3 min-w-0 flex-1 bg-transparent text-[13.5px] outline-none"
          />
          {keyword ? (
            <button
              type="button"
              onClick={() => setKeyword("")}
              aria-label={t("tag.clearSearch")}
              className="text-ink-3 hover:bg-hover hover:text-ink-1 grid h-5 w-5 place-items-center rounded-full"
            >
              <X size={13} />
            </button>
          ) : null}
        </div>

        {/* 单组暖纸分组三态列表 */}
        <div className="bg-surface border-line-1 divide-line-2 max-h-[290px] divide-y overflow-y-auto overscroll-contain rounded-[15px] border">
          {cleanKeyword && !hasExactMatch ? (
            <button
              type="button"
              disabled={busy}
              onClick={handleCreateTag}
              className="bg-accent-soft/50 active:bg-accent-soft flex min-h-[46px] w-full items-center gap-2.5 px-3.5 py-2.5 text-left"
            >
              <span className="bg-accent-soft text-accent-text grid h-[22px] w-[22px] shrink-0 place-items-center rounded-full">
                <Plus size={13} strokeWidth={2.5} aria-hidden />
              </span>
              <span className="text-accent-text min-w-0 flex-1 truncate text-[14px] font-bold">
                {t("tag.createRow", { tag: cleanKeyword })}
              </span>
            </button>
          ) : null}

          {visibleTags.length === 0 && !cleanKeyword ? (
            <div className="text-ink-3 px-4 py-6 text-center text-[13px]">{t("tag.empty")}</div>
          ) : (
            visibleTags.map(tag => {
              const base = baseInfoMap.get(tag) ?? { state: "none" as TagBaseState, count: 0 };
              const ov = overrides.get(tag);
              const tone = tagToneVars(tag);

              let checkStyle = "border-ink-3/65 border-[1.5px] bg-transparent";
              let checkIcon: React.ReactNode = null;
              let nameClass = "text-ink-1 font-medium";
              let statusPill: React.ReactNode = null;

              if (ov === "add") {
                checkStyle = "bg-accent text-ink-inverse";
                checkIcon = <Check size={13} strokeWidth={2.6} />;
                nameClass = "text-ink-1 font-bold";
                statusPill = (
                  <span className="bg-accent-soft text-accent-text shrink-0 rounded-full px-2 py-0.5 text-[11px] font-bold">
                    {t("tag.willAdd")}
                  </span>
                );
              } else if (ov === "remove") {
                checkStyle = "bg-danger-soft text-danger border-[1.5px] border-danger/50";
                checkIcon = <X size={12} strokeWidth={2.5} />;
                nameClass = "text-ink-3 line-through";
                statusPill = (
                  <span className="bg-danger-soft text-danger shrink-0 rounded-full px-2 py-0.5 text-[11px] font-bold">
                    {t("tag.willRemove")}
                  </span>
                );
              } else if (base.state === "all") {
                checkStyle = "bg-accent text-ink-inverse";
                checkIcon = <Check size={13} strokeWidth={2.6} />;
                nameClass = "text-ink-1 font-bold";
              } else if (base.state === "partial") {
                checkStyle = "bg-accent-soft text-accent-text border-[1.5px] border-accent/45";
                checkIcon = <Minus size={13} strokeWidth={2.6} />;
                nameClass = "text-ink-1 font-semibold";
                statusPill = (
                  <span className="bg-hover text-ink-3 shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums">
                    {t("tag.partial", { have: base.count, total: selectedItems.length })}
                  </span>
                );
              }

              return (
                <button
                  key={tag}
                  type="button"
                  disabled={busy}
                  role="checkbox"
                  aria-checked={
                    ov ? ov === "add" : base.state === "partial" ? "mixed" : base.state === "all"
                  }
                  onClick={() => cycleTag(tag)}
                  className="hover:bg-hover active:bg-press flex min-h-[46px] w-full items-center gap-2.5 px-3.5 py-2.5 text-left transition-colors"
                >
                  <span
                    className="h-2 w-2 shrink-0 rounded-full"
                    style={{ background: tone.color }}
                    aria-hidden
                  />
                  <span className={`min-w-0 flex-1 truncate text-[14px] ${nameClass}`}>{tag}</span>
                  {statusPill}
                  <span
                    className={`grid h-[22px] w-[22px] shrink-0 place-items-center rounded-full transition-colors ${checkStyle}`}
                    aria-hidden
                  >
                    {checkIcon}
                  </span>
                </button>
              );
            })
          )}
        </div>

        <button
          type="button"
          disabled={!hasChanges || busy}
          onClick={() => void onApply({ addTags, removeTags })}
          className="bg-accent text-ink-inverse active:bg-accent-hover shadow-lift flex h-11 w-full items-center justify-center gap-2 rounded-[14px] text-[14px] font-bold transition-colors disabled:opacity-45"
        >
          {busy ? <Loader2 size={16} className="animate-spin" /> : null}
          <span>
            {hasChanges
              ? t("tag.ctaApply", {
                  count: selectedItems.length.toLocaleString(locale),
                  summary: summaryParts.join(" · "),
                })
              : t("tag.ctaIdle")}
          </span>
        </button>
      </div>
    </BottomSheet>
  );
}
