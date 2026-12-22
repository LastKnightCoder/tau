import { ebooksT } from "../i18n";
import { CloudDownload, Loader2 } from "lucide-react";
import { cn } from "@tau/ui";
import { useWindowClass } from "../../../router/windowClass";
import type { BookAnnotationRecord, UnifiedBookEntry } from "../../../services/ebooks";
import { useEbooksI18n } from "../i18n";
import { annotationNotePlainText, formatBytes, PICKABLE_COLORS } from "../model";
import { BookNotePreview } from "./BookNotePreview";

interface PendingBookViewProps {
  book: UnifiedBookEntry;
  annotations: BookAnnotationRecord[];
  downloading: boolean;
  error?: string | null;
  onDownload: () => void;
}

export function PendingBookView({
  book,
  annotations,
  downloading,
  error,
  onDownload,
}: PendingBookViewProps) {
  const { t } = useEbooksI18n();
  const windowClass = useWindowClass();
  const isPhone = windowClass === "compact";
  const unavailable = book.fileUnavailable || (!book.filePath && (book.isLocal || !book.remoteUrl));
  const sizeLabel = formatBytes(book.fileSize);

  return (
    <div className="mobile-page-scroll min-h-0 flex-1 overflow-y-auto px-4 pt-5">
      <div className="mx-auto max-w-[680px] space-y-5">
        <div className="border-line-1 bg-surface shadow-card space-y-3.5 rounded-[18px] border p-4">
          <div className="space-y-1">
            <h2 className="text-ink-1 text-[16px] font-bold">{book.title}</h2>
            <div className="text-ink-2 text-[12.5px]">
              {[book.author, book.format.toUpperCase(), sizeLabel].filter(Boolean).join(" · ")}
            </div>
            <div className="text-warn text-[12px] font-semibold">
              {t(unavailable ? "reader.unavailable" : "reader.pendingHint")}
            </div>
          </div>

          {error && (
            <div className="bg-danger-soft text-danger rounded-xl px-3 py-2 text-[12px]">
              {error}
            </div>
          )}

          <div className={cn("flex gap-2", isPhone ? "flex-col items-stretch" : "items-center")}>
            <button
              type="button"
              disabled={downloading || unavailable}
              onClick={onDownload}
              className="bg-accent text-ink-inverse inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-xl px-4 text-[13.5px] font-bold whitespace-nowrap disabled:opacity-60"
            >
              {downloading ? (
                <>
                  <Loader2 size={16} className="animate-spin" />
                  <span>{t("reader.pulling")}</span>
                </>
              ) : (
                <>
                  <CloudDownload size={16} />
                  <span>{t("reader.pullBook")}</span>
                </>
              )}
            </button>
          </div>
        </div>

        <section className="space-y-2.5">
          <div className="flex items-baseline justify-between">
            <h3 className="text-ink-2 text-[13px] font-bold">
              {t("reader.offlineAnnotations")}（{annotations.length}）
            </h3>
          </div>

          {annotations.length === 0 ? (
            <div className="border-line-1 bg-surface text-ink-3 rounded-2xl border p-6 text-center text-[13px]">
              {ebooksT("reading.pending")}
            </div>
          ) : (
            <div className="space-y-2">
              {annotations.map(ann => {
                const colorSpec =
                  PICKABLE_COLORS.find(c => c.key === ann.color) ?? PICKABLE_COLORS[0];
                const noteText = annotationNotePlainText(ann.notes);
                return (
                  <div
                    key={ann.id}
                    className="border-line-1 bg-surface space-y-1.5 rounded-2xl border p-3"
                  >
                    <div
                      className="text-ink-1 border-l-[3px] pl-2.5 text-[13px] leading-relaxed"
                      style={{ borderLeftColor: colorSpec.dotColor }}
                    >
                      {ann.quoteText}
                    </div>
                    {noteText && (
                      <div className="text-ink-2 space-y-2 text-[12.5px] leading-relaxed">
                        <BookNotePreview notes={ann.notes} />
                      </div>
                    )}
                    <div className="text-ink-3 flex items-center justify-between text-[11px]">
                      <span>{ann.chapterTitle}</span>
                      <span>
                        {ann.kind === "pdf"
                          ? ebooksT("reading.page", { page: ann.pageNum + 1 })
                          : `${Math.round(ann.progress * 100)}%`}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
