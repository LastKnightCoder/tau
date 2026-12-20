import { ebooksT } from "../i18n";
import { toast } from "../../../components/toast";
import { useEbooksI18n } from "../i18n";
import { useEffect, useMemo, useState } from "react";
import { Check, FileText, Layers, Loader2, Search } from "lucide-react";
import { cn } from "@tau/ui";
import BottomSheet from "../../../components/BottomSheet";
import { articleList, getCardsOverview } from "../../../services/tauri";
import type { BookRelatedDoc } from "../../../services/ebooks";

interface BookLinkDocSheetProps {
  open: boolean;
  existingDocs: readonly BookRelatedDoc[];
  onSelect: (doc: { docKind: "article" | "card"; docId: number; title: string }) => Promise<void>;
  onClose: () => void;
}

interface CandidateItem {
  docKind: "article" | "card";
  docId: number;
  title: string;
  subtitle: string;
}

export function BookLinkDocSheet({ open, existingDocs, onSelect, onClose }: BookLinkDocSheetProps) {
  const { t } = useEbooksI18n();
  const [error, setError] = useState(false);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [tab, setTab] = useState<"article" | "card">("article");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [articles, setArticles] = useState<CandidateItem[]>([]);
  const [cards, setCards] = useState<CandidateItem[]>([]);
  const [linkingKey, setLinkingKey] = useState<string | null>(null);

  const existingKeys = useMemo(
    () => new Set(existingDocs.map(d => `${d.kind}:${d.id}`)),
    [existingDocs]
  );

  useEffect(() => {
    if (!open) {
      setPage(1);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(false);
    const size = 60;
    const load = async () => {
      if (tab === "article") {
        const { items, total } = await articleList({ offset: (page - 1) * size, limit: size });
        if (cancelled) return;
        const next = items.map<CandidateItem>(item => ({
          docKind: "article",
          docId: item.id,
          title: item.title || t("untitled"),
          subtitle: item.tags?.slice(0, 3).join(" · ") || t("article"),
        }));
        setArticles(prev => (page === 1 ? next : [...prev, ...next]));
        setHasMore(page * size < total);
      } else {
        const { items, total } = await getCardsOverview({ page, pageSize: size });
        if (cancelled) return;
        const next = items.map<CandidateItem>(item => ({
          docKind: "card",
          docId: item.id,
          title: item.excerpt?.trim().slice(0, 48) || t("card") + " #" + item.id,
          subtitle: item.tags?.slice(0, 3).join(" · ") || t("card"),
        }));
        setCards(prev => (page === 1 ? next : [...prev, ...next]));
        setHasMore(page * size < total);
      }
    };
    void load()
      .catch(() => {
        if (!cancelled) setError(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, tab, page, t]);

  const items = useMemo(() => {
    const src = tab === "article" ? articles : cards;
    const q = query.trim().toLowerCase();
    if (!q) return src;
    return src.filter(
      item => item.title.toLowerCase().includes(q) || item.subtitle.toLowerCase().includes(q)
    );
  }, [articles, cards, query, tab]);

  return (
    <BottomSheet open={open} title={ebooksT("reading.linkTitle")} onClose={onClose}>
      <div className="space-y-3 pb-2">
        <div className="bg-surface-hover grid grid-cols-2 rounded-xl p-1">
          <button
            type="button"
            onClick={() => {
              setPage(1);
              setTab("article");
            }}
            className={cn(
              "inline-flex h-8 items-center justify-center gap-1.5 rounded-lg text-[13px] font-semibold",
              tab === "article" ? "bg-surface text-accent-text shadow-xs" : "text-ink-2"
            )}
          >
            <FileText size={14} />
            <span>{ebooksT("reading.article")}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setPage(1);
              setTab("card");
            }}
            className={cn(
              "inline-flex h-8 items-center justify-center gap-1.5 rounded-lg text-[13px] font-semibold",
              tab === "card" ? "bg-surface text-accent-text shadow-xs" : "text-ink-2"
            )}
          >
            <Layers size={14} />
            <span>{ebooksT("reading.card")}</span>
          </button>
        </div>

        <label className="border-line-1 bg-surface flex h-9 items-center gap-2 rounded-xl border px-3">
          <Search size={14} className="text-ink-3 shrink-0" />
          <input
            type="search"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder={
              tab === "article" ? ebooksT("reading.searchArticle") : ebooksT("reading.searchCard")
            }
            className="text-ink-1 placeholder:text-ink-3 min-w-0 flex-1 bg-transparent text-[13.5px] outline-none"
          />
        </label>

        <div className="max-h-[46vh] space-y-1.5 overflow-y-auto">
          {error ? (
            <div>{t("link.failed")}</div>
          ) : loading ? (
            <div className="text-ink-3 flex items-center justify-center gap-2 py-10 text-[13px]">
              <Loader2 size={16} className="animate-spin" />
              <span>{ebooksT("reading.loading")}</span>
            </div>
          ) : items.length === 0 ? (
            <div className="text-ink-3 py-10 text-center text-[13px]">
              {ebooksT("reading.nothing", {
                kind: tab === "article" ? ebooksT("reading.article") : ebooksT("reading.card"),
              })}
            </div>
          ) : (
            items.map(item => {
              const key = `${item.docKind}:${item.docId}`;
              const alreadyLinked = existingKeys.has(key);
              const busy = linkingKey === key;
              return (
                <button
                  key={key}
                  type="button"
                  disabled={alreadyLinked || busy}
                  onClick={() => {
                    setLinkingKey(key);
                    void onSelect({
                      docKind: item.docKind,
                      docId: item.docId,
                      title: item.title,
                    })
                      .catch(() => toast.error(t("link.failed")))
                      .finally(() => setLinkingKey(null));
                  }}
                  className={cn(
                    "border-line-1 bg-surface flex w-full items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-colors",
                    alreadyLinked ? "opacity-60" : "hover:bg-surface-hover"
                  )}
                >
                  {item.docKind === "article" ? (
                    <FileText size={16} className="text-accent-text shrink-0" />
                  ) : (
                    <Layers size={16} className="text-accent-text shrink-0" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="text-ink-1 truncate text-[13.5px] font-semibold">
                      {item.title}
                    </div>
                    <div className="text-ink-3 truncate text-[11.5px]">{item.subtitle}</div>
                  </div>
                  {alreadyLinked ? (
                    <span className="text-ink-3 inline-flex shrink-0 items-center gap-1 text-[11.5px] font-semibold">
                      <Check size={13} />
                      {ebooksT("reading.alreadyLinked")}
                    </span>
                  ) : busy ? (
                    <Loader2 size={14} className="text-accent shrink-0 animate-spin" />
                  ) : (
                    <span className="text-accent-text shrink-0 text-[12px] font-semibold">
                      {ebooksT("reading.link")}
                    </span>
                  )}
                </button>
              );
            })
          )}
          {hasMore && !loading && !error && (
            <button className="text-accent-text w-full p-2" onClick={() => setPage(p => p + 1)}>
              {t("more")}
            </button>
          )}
        </div>
      </div>
    </BottomSheet>
  );
}
