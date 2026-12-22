import { ebooksT } from "../i18n";
import { MOBILE_AI_ENABLED } from "../../../config/aiFeature";
import { useMemo, useState } from "react";
import { Bookmark, Download, FileText, Sparkles, Trash2, X } from "lucide-react";
import type { FlattenedTocItem } from "../reader/toc";
import { cn } from "@tau/ui";
import type {
  BookAnnotationRecord,
  BookBookmarkRecord,
  BookRelatedDoc,
} from "../../../services/ebooks";
import { useEbooksI18n } from "../i18n";
import {
  annotationNotePlainText,
  filterBookAnnotations,
  PICKABLE_COLORS,
  sortBookAnnotations,
  type AnnotationFilter,
} from "../model";
import type { ReaderLeftTab } from "../reader/readerPrefs";

interface BookLeftPanelContentProps {
  tab: ReaderLeftTab;
  onTabChange: (tab: ReaderLeftTab) => void;
  toc: FlattenedTocItem[];
  activeTocHref?: string | null;
  activeChapterTitle?: string | null;
  annotations: BookAnnotationRecord[];
  bookmarks: BookBookmarkRecord[];
  relatedDocs: BookRelatedDoc[];
  showCloseButton?: boolean;
  onClose?: () => void;
  onSelectToc: (item: FlattenedTocItem) => void;
  onSelectAnnotation: (ann: BookAnnotationRecord) => void;
  onSelectBookmark: (bm: BookBookmarkRecord) => void;
  onDeleteBookmark?: (bm: BookBookmarkRecord) => void;
  onOpenExport: () => void;
  onOpenRelatedDoc: (doc: BookRelatedDoc) => void;
  onCreateRelatedDoc: (docKind: "article" | "card") => void;
  onLinkExistingDoc?: () => void;
  onOpenAiTab: () => void;
}

export function BookLeftPanelContent({
  tab,
  onTabChange,
  toc,
  activeTocHref,
  activeChapterTitle,
  annotations,
  bookmarks,
  relatedDocs,
  showCloseButton = false,
  onClose,
  onSelectToc,
  onSelectAnnotation,
  onSelectBookmark,
  onDeleteBookmark,
  onOpenExport,
  onOpenRelatedDoc,
  onCreateRelatedDoc,
  onLinkExistingDoc,
  onOpenAiTab,
}: BookLeftPanelContentProps) {
  const { t } = useEbooksI18n();
  const [tocQuery, setTocQuery] = useState("");
  const [annFilter, setAnnFilter] = useState<AnnotationFilter>("all");

  const filteredToc = useMemo(() => {
    const q = tocQuery.trim().toLowerCase();
    if (!q) return toc;
    return toc.filter(item => item.label.toLowerCase().includes(q));
  }, [toc, tocQuery]);

  const filteredAnnotations = useMemo(
    () => sortBookAnnotations(filterBookAnnotations(annotations, annFilter)),
    [annotations, annFilter]
  );

  const tabs: Array<{ key: ReaderLeftTab; label: string }> = [
    { key: "toc", label: t("reader.toc") },
    { key: "annotations", label: `${t("reader.annotations")} ${annotations.length}` },
    { key: "bookmarks", label: `${t("reader.bookmarks")} ${bookmarks.length}` },
    { key: "related", label: t("reader.related") },
  ];

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="border-line-2 flex h-11 shrink-0 items-center gap-1 border-b px-2.5">
        {tabs.map(item => (
          <button
            key={item.key}
            type="button"
            onClick={() => onTabChange(item.key)}
            className={cn(
              "h-8 shrink-0 rounded-[9px] px-2 text-[12px] font-semibold whitespace-nowrap transition-colors",
              tab === item.key ? "bg-accent-soft text-accent-text" : "text-ink-2 hover:bg-hover"
            )}
          >
            {item.label}
          </button>
        ))}
        {showCloseButton && onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label={ebooksT("reading.collapseLeft")}
            className="text-ink-2 hover:bg-hover ml-auto grid h-7 w-7 shrink-0 place-items-center rounded-lg"
          >
            <X size={15} />
          </button>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5">
        {tab === "toc" && (
          <div className="space-y-2">
            {toc.length > 6 && (
              <input
                type="text"
                value={tocQuery}
                onChange={e => setTocQuery(e.target.value)}
                placeholder={ebooksT("reading.filterToc")}
                className="border-line-1 bg-surface text-ink-1 focus:border-accent h-8 w-full rounded-lg border px-2.5 text-[12.5px] outline-none"
              />
            )}
            {filteredToc.length === 0 ? (
              <div className="text-ink-3 py-8 text-center text-[12.5px]">
                {ebooksT("reading.noToc")}
              </div>
            ) : (
              <div className="space-y-0.5">
                {filteredToc.map(item => {
                  const isActive =
                    (activeTocHref && item.href && item.href === activeTocHref) ||
                    (activeChapterTitle && item.label.trim() === activeChapterTitle.trim());
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => onSelectToc(item)}
                      style={{ paddingLeft: `${10 + item.level * 14}px` }}
                      className={cn(
                        "flex w-full items-center justify-between gap-2 rounded-[10px] py-2 pr-2.5 text-left text-[13px] transition-colors",
                        isActive
                          ? "bg-accent-soft text-accent-text font-bold"
                          : "text-ink-2 hover:bg-hover"
                      )}
                    >
                      <span className="min-w-0 flex-1 truncate">{item.label}</span>
                      {typeof item.pageIndex === "number" && (
                        <span className="text-ink-3 shrink-0 text-[11px]">
                          P.{item.pageIndex + 1}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {tab === "annotations" && (
          <div className="space-y-2.5">
            <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
              <button
                type="button"
                onClick={() => setAnnFilter("all")}
                className={cn(
                  "shrink-0 rounded-full border px-2.5 py-0.5 text-[11.5px] font-semibold",
                  annFilter === "all"
                    ? "bg-accent-soft text-accent-text border-accent/35"
                    : "border-line-1 bg-surface text-ink-2"
                )}
              >
                {ebooksT("reading.all")}
              </button>
              <button
                type="button"
                onClick={() => setAnnFilter("notes")}
                className={cn(
                  "shrink-0 rounded-full border px-2.5 py-0.5 text-[11.5px] font-semibold",
                  annFilter === "notes"
                    ? "bg-accent-soft text-accent-text border-accent/35"
                    : "border-line-1 bg-surface text-ink-2"
                )}
              >
                {ebooksT("reading.withNote")}
              </button>
              {PICKABLE_COLORS.map(c => (
                <button
                  key={c.key}
                  type="button"
                  onClick={() => setAnnFilter(c.key)}
                  style={{ background: c.dotColor }}
                  className={cn(
                    "h-5 w-5 shrink-0 rounded-full border-2",
                    annFilter === c.key ? "border-ink-1" : "border-transparent"
                  )}
                  aria-label={ebooksT("reading.filterColor", { color: c.label })}
                />
              ))}
            </div>

            {filteredAnnotations.length === 0 ? (
              <div className="text-ink-3 py-8 text-center text-[12.5px]">
                {ebooksT("reading.noMatches")}
              </div>
            ) : (
              <div className="space-y-2">
                {filteredAnnotations.map(ann => {
                  const colorSpec =
                    PICKABLE_COLORS.find(c => c.key === ann.color) ?? PICKABLE_COLORS[0];
                  const noteText = annotationNotePlainText(ann.notes);
                  return (
                    <button
                      key={ann.id}
                      type="button"
                      onClick={() => onSelectAnnotation(ann)}
                      className="border-line-1 bg-surface hover:bg-surface-hover flex w-full flex-col gap-1.5 rounded-2xl border p-3 text-left transition-colors"
                    >
                      <div
                        className="text-ink-1 line-clamp-3 border-l-[3px] pl-2.5 text-[13px] leading-relaxed"
                        style={{ borderLeftColor: colorSpec.dotColor }}
                      >
                        {ann.quoteText || ebooksT("reading.area")}
                      </div>
                      {noteText && (
                        <div className="text-ink-2 line-clamp-2 text-[12px] leading-relaxed">
                          {noteText}
                        </div>
                      )}
                      <div className="text-ink-3 flex items-center justify-between text-[11px]">
                        <span className="truncate">{ann.chapterTitle}</span>
                        <span className="shrink-0">
                          {ann.kind === "pdf"
                            ? t("page", { page: ann.pageNum + 1 })
                            : `${Math.round(ann.progress * 100)}%`}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            {annotations.length > 0 && (
              <button
                type="button"
                onClick={onOpenExport}
                className="border-line-1 bg-surface text-ink-1 hover:bg-hover flex h-9 w-full items-center justify-center gap-1.5 rounded-xl border text-[12.5px] font-semibold"
              >
                <Download size={14} />
                <span>{ebooksT("reading.export")}</span>
              </button>
            )}
          </div>
        )}

        {tab === "bookmarks" && (
          <div className="space-y-2">
            {bookmarks.length === 0 ? (
              <div className="text-ink-3 py-8 text-center text-[12.5px]">
                {ebooksT("reading.noBookmarks")}
              </div>
            ) : (
              bookmarks.map(bm => (
                <div
                  key={bm.id}
                  className="border-line-1 bg-surface flex items-start gap-2 rounded-2xl border p-3"
                >
                  <button
                    type="button"
                    disabled={bm.kind === "pdf" ? bm.pageNum < 0 : !bm.cfi}
                    onClick={() => onSelectBookmark(bm)}
                    className="min-w-0 flex-1 space-y-1 text-left"
                  >
                    <div className="text-accent-text flex items-center gap-1.5 text-[12.5px] font-bold">
                      <Bookmark size={13} className="shrink-0 fill-current" />
                      <span className="truncate">
                        {bm.chapterTitle || ebooksT("reading.bookmark")}
                      </span>
                    </div>
                    {bm.excerpt && (
                      <div className="text-ink-2 line-clamp-2 text-[12px]">{bm.excerpt}</div>
                    )}
                    <div className="text-ink-3 text-[11px]">
                      {bm.kind === "pdf"
                        ? bm.pageNum < 0
                          ? t("ref.invalid")
                          : t("page", { page: bm.pageNum + 1 })
                        : `${Math.round(bm.progress * 100)}%`}
                    </div>
                  </button>
                  <button
                    type="button"
                    disabled={!onDeleteBookmark}
                    onClick={() => onDeleteBookmark?.(bm)}
                    aria-label={ebooksT("reading.deleteBookmark")}
                    className="text-ink-3 hover:text-danger grid h-7 w-7 shrink-0 place-items-center rounded-lg"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ))
            )}
          </div>
        )}

        {tab === "related" && (
          <div className="space-y-2.5">
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => onCreateRelatedDoc("article")}
                className="border-line-1 bg-surface text-ink-1 hover:bg-hover h-9 flex-1 rounded-xl border text-[12.5px] font-semibold"
              >
                {ebooksT("reading.addReadingNote")}
              </button>
              <button
                type="button"
                onClick={() => onCreateRelatedDoc("card")}
                className="border-line-1 bg-surface text-ink-1 hover:bg-hover h-9 flex-1 rounded-xl border text-[12.5px] font-semibold"
              >
                {ebooksT("reading.addLinkedCard")}
              </button>
            </div>
            {onLinkExistingDoc && (
              <button
                type="button"
                onClick={onLinkExistingDoc}
                className="border-line-1 bg-surface text-accent-text hover:bg-hover h-9 w-full rounded-xl border text-[12.5px] font-semibold"
              >
                {ebooksT("reading.linkExisting")}
              </button>
            )}

            {relatedDocs.map(doc => (
              <button
                key={`${doc.kind}:${doc.id}`}
                type="button"
                onClick={() => onOpenRelatedDoc(doc)}
                className="border-line-1 bg-surface hover:bg-surface-hover flex w-full items-center gap-2.5 rounded-2xl border p-3 text-left"
              >
                <FileText size={16} className="text-accent-text shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="text-ink-1 truncate text-[13px] font-bold">{doc.title}</div>
                  <div className="text-ink-3 text-[11px]">
                    {doc.kind === "card"
                      ? ebooksT("reading.linkedCard")
                      : ebooksT("reading.linkedArticle")}
                    {ebooksT("reading.twoWay")}
                  </div>
                </div>
              </button>
            ))}

            {MOBILE_AI_ENABLED && (
              <button
                type="button"
                onClick={onOpenAiTab}
                className="border-line-1 bg-surface hover:bg-surface-hover flex w-full items-center gap-2.5 rounded-2xl border p-3 text-left"
              >
                <Sparkles size={16} className="text-accent-text shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="text-ink-1 text-[13px] font-bold">{ebooksT("reading.chat")}</div>
                  <div className="text-ink-3 text-[11px]">
                    {ebooksT("reading.includeMarks", { count: annotations.length })}
                  </div>
                </div>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
