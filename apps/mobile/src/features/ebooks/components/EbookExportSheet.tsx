import { bookErrorMessage, ebooksT } from "../i18n";
import { useMemo, useState } from "react";
import { Copy, FileText } from "lucide-react";
import { cn } from "@tau/ui";
import BottomSheet from "../../../components/BottomSheet";
import { toast } from "../../../components/toast";
import type { BookAnnotationRecord, UnifiedBookEntry } from "../../../services/ebooks";
import { useEbooksI18n } from "../i18n";
import {
  filterBookAnnotations,
  formatBookAnnotationsMarkdown,
  PICKABLE_COLORS,
  type AnnotationFilter,
} from "../model";
import { useEbookMutations } from "../queries";

interface EbookExportSheetProps {
  open: boolean;
  book: UnifiedBookEntry;
  annotations: BookAnnotationRecord[];
  onClose: () => void;
}

export function EbookExportSheet({ open, book, annotations, onClose }: EbookExportSheetProps) {
  const { t } = useEbooksI18n();
  const { createRelatedDocMutation } = useEbookMutations();
  const [filter, setFilter] = useState<AnnotationFilter>("all");
  const [groupByChapter, setGroupByChapter] = useState(true);
  const [includeNotes, setIncludeNotes] = useState(true);

  const matched = useMemo(() => filterBookAnnotations(annotations, filter), [annotations, filter]);
  const markdown = useMemo(
    () => formatBookAnnotationsMarkdown(book, matched, { groupByChapter, includeNotes }, t),
    [book, matched, groupByChapter, includeNotes, t]
  );

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(markdown);
      toast.success(ebooksT("reading.copiedMd"));
      onClose();
    } catch {
      toast.error(ebooksT("reading.copyFailed"));
    }
  };

  const handleCreateArticle = async () => {
    try {
      const paragraphs = markdown.split(/\n\n+/).map(block => ({
        type: "paragraph" as const,
        children: [{ type: "formatted" as const, text: block }],
      }));
      await createRelatedDocMutation.mutateAsync({
        kind: book.kind,
        bookId: book.id,
        docKind: "article",
        title: ebooksT("reading.exportTitle", { title: book.title }),
        initialContent: paragraphs,
      });
      toast.success(ebooksT("reading.exportCreated", { title: book.title }));
      onClose();
    } catch (err) {
      toast.error(bookErrorMessage(err, ebooksT("reading.exportFailed")));
    }
  };

  return (
    <BottomSheet open={open} title={t("reader.exportTitle")} onClose={onClose}>
      <div className="space-y-3.5 pb-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setFilter("all")}
            className={cn(
              "rounded-full border px-2.5 py-1 text-[12px] font-semibold",
              filter === "all"
                ? "bg-accent-soft text-accent-text border-accent/35"
                : "border-line-1 bg-surface text-ink-2"
            )}
          >
            {ebooksT("reading.allCount", { count: annotations.length })}
          </button>
          <button
            type="button"
            onClick={() => setFilter("notes")}
            className={cn(
              "rounded-full border px-2.5 py-1 text-[12px] font-semibold",
              filter === "notes"
                ? "bg-accent-soft text-accent-text border-accent/35"
                : "border-line-1 bg-surface text-ink-2"
            )}
          >
            {ebooksT("reading.notesOnly")}
          </button>
          {PICKABLE_COLORS.map(c => (
            <button
              key={c.key}
              type="button"
              onClick={() => setFilter(c.key)}
              style={{ background: c.dotColor }}
              className={cn(
                "h-5 w-5 rounded-full border-2",
                filter === c.key ? "border-ink-1" : "border-transparent"
              )}
              aria-label={ebooksT("reading.exportColor", { color: c.label })}
            />
          ))}
        </div>

        <div className="flex items-center gap-4 text-[12.5px]">
          <label className="text-ink-2 inline-flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={groupByChapter}
              onChange={e => setGroupByChapter(e.target.checked)}
            />
            <span>{ebooksT("reading.group")}</span>
          </label>
          <label className="text-ink-2 inline-flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={includeNotes}
              onChange={e => setIncludeNotes(e.target.checked)}
            />
            <span>{ebooksT("reading.notes")}</span>
          </label>
        </div>

        <pre className="border-line-1 bg-surface text-ink-1 max-h-56 overflow-auto rounded-xl border p-3 font-mono text-[12px] leading-relaxed whitespace-pre-wrap">
          {markdown}
        </pre>

        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="border-line-1 bg-surface text-ink-1 inline-flex h-10 shrink-0 items-center gap-1.5 rounded-xl border px-3.5 text-[13px] font-semibold whitespace-nowrap"
          >
            <Copy size={14} />
            <span>{t("reader.copyMd")}</span>
          </button>
          <button
            type="button"
            disabled={matched.length === 0}
            onClick={() => void handleCreateArticle()}
            className="bg-accent text-ink-inverse inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl px-4 text-[13.5px] font-bold whitespace-nowrap disabled:opacity-40"
          >
            <FileText size={14} />
            <span>{t("reader.createArticle")}</span>
          </button>
        </div>
      </div>
    </BottomSheet>
  );
}
