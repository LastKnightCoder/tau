import { useEffect, useRef, useState } from "react";
import { Copy, Download, Plus, X } from "lucide-react";
import { Input, cn } from "@tau/ui";
import BottomSheet from "../../../components/BottomSheet";
import { toast } from "../../../components/toast";
import type { BookReadingStatus, UnifiedBookEntry } from "../../../services/ebooks";
import { bookErrorMessage, useEbooksI18n } from "../i18n";
import { bookMetaPatch, formatBytes, formatPdfBibTeX, readingStatusLabel } from "../model";
import { useEbookMutations } from "../queries";

interface EbookMetaSheetProps {
  open: boolean;
  book: UnifiedBookEntry;
  onClose: () => void;
  onOpenExport?: () => void;
}

const STATUSES: BookReadingStatus[] = ["unread", "reading", "done", "archived"];

export function EbookMetaSheet({ open, book, onClose, onOpenExport }: EbookMetaSheetProps) {
  const { t } = useEbooksI18n();
  const { updateMetaMutation } = useEbookMutations();

  const [title, setTitle] = useState(book.title);
  const [author, setAuthor] = useState(book.author ?? "");
  const [publisher, setPublisher] = useState(book.publisher ?? "");
  const [pubYear, setPubYear] = useState(book.pubYear ? String(book.pubYear) : "");
  const [identifier, setIdentifier] = useState(
    book.kind === "pdf" ? (book.doi ?? "") : (book.isbn ?? "")
  );
  const [summary, setSummary] = useState(book.summary ?? "");
  const [tags, setTags] = useState<string[]>(book.tags);
  const [tagDraft, setTagDraft] = useState("");

  const base = useRef(book);
  const editing = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!open) {
      editing.current = undefined;
      return;
    }
    const key = JSON.stringify([book.sourceId, book.key, book.createTime]);
    if (editing.current === key) return;
    editing.current = key;
    base.current = book;
    setTitle(book.title);
    setAuthor(book.author ?? "");
    setPublisher(book.publisher ?? "");
    setPubYear(book.pubYear ? String(book.pubYear) : "");
    setIdentifier(book.kind === "pdf" ? (book.doi ?? "") : (book.isbn ?? ""));
    setSummary(book.summary ?? "");
    setTags(book.tags);
    setTagDraft("");
  }, [book, open]);

  const handleStatusChange = async (readingStatus: BookReadingStatus) => {
    try {
      await updateMetaMutation.mutateAsync({
        kind: book.kind,
        id: book.id,
        readingStatus,
      });
      toast.success(t("meta.changed", { status: readingStatusLabel(readingStatus) }));
    } catch (err) {
      toast.error(bookErrorMessage(err, t("meta.statusFailed")));
    }
  };

  const handleSaveMeta = async () => {
    const year = pubYear.trim();
    if (year && !/^\d{1,4}$/.test(year)) {
      toast.error(t("meta.invalidYear"));
      return;
    }
    const initial = base.current;
    const patch = bookMetaPatch(initial, {
      title: title.trim() || initial.title,
      author,
      publisher,
      pubYear: year ? Number(year) : null,
      doi: book.kind === "pdf" ? identifier : initial.doi,
      isbn: book.kind === "ebook" ? identifier : initial.isbn,
      summary,
      tags,
    });
    try {
      if (Object.keys(patch).length > 1)
        await updateMetaMutation.mutateAsync({ kind: book.kind, id: book.id, ...patch });
      toast.success(t("meta.saved"));
      onClose();
    } catch (err) {
      toast.error(
        String(err).includes("EBOOK_META_CONFLICT") ? t("meta.conflict") : t("saveFailed")
      );
    }
  };

  const addTag = () => {
    const next = tagDraft.trim();
    if (!next) return;
    if (!tags.includes(next)) {
      setTags(prev => [...prev, next]);
    }
    setTagDraft("");
  };

  const copyBibtex = async () => {
    try {
      await navigator.clipboard.writeText(formatPdfBibTeX(book));
      toast.success(t("meta.copied"));
    } catch {
      toast.error(t("copyFailed"));
    }
  };

  return (
    <BottomSheet open={open} title={t("reader.metaTitle")} onClose={onClose}>
      <div className="space-y-4 pb-2">
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-[12px]">
            <span className="text-ink-2 font-bold">{t("meta.status")}</span>
            <span className="text-ink-3">
              {book.format.toUpperCase()}
              {book.fileSize ? ` · ${formatBytes(book.fileSize)}` : ""}
            </span>
          </div>
          <div className="border-line-1 bg-surface grid grid-cols-4 gap-1 rounded-xl border p-1">
            {STATUSES.map(st => (
              <button
                key={st}
                type="button"
                disabled={updateMetaMutation.isPending}
                aria-pressed={book.readingStatus === st}
                onClick={() => void handleStatusChange(st)}
                className={cn(
                  "h-8 rounded-lg text-[12.5px] font-semibold transition-colors",
                  book.readingStatus === st ? "bg-accent-soft text-accent-text" : "text-ink-2"
                )}
              >
                {readingStatusLabel(st)}
              </button>
            ))}
          </div>
        </div>

        <div className="space-y-2.5">
          <input
            type="text"
            value={title}
            onChange={e => setTitle(e.target.value)}
            placeholder={t("meta.title")}
            className="border-line-1 bg-surface text-ink-1 focus:border-accent h-10 w-full rounded-xl border px-3 text-[14px] font-semibold outline-none"
          />
          <div className="grid grid-cols-2 gap-2">
            <input
              type="text"
              value={author}
              onChange={e => setAuthor(e.target.value)}
              placeholder={t("meta.author")}
              className="border-line-1 bg-surface text-ink-1 focus:border-accent h-9 rounded-xl border px-3 text-[13px] outline-none"
            />
            <input
              type="text"
              value={pubYear}
              onChange={e => setPubYear(e.target.value)}
              placeholder={t("meta.year")}
              inputMode="numeric"
              className="border-line-1 bg-surface text-ink-1 focus:border-accent h-9 rounded-xl border px-3 text-[13px] outline-none"
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <input
              type="text"
              value={publisher}
              onChange={e => setPublisher(e.target.value)}
              placeholder={book.kind === "pdf" ? t("meta.journal") : t("meta.publisher")}
              className="border-line-1 bg-surface text-ink-1 focus:border-accent h-9 rounded-xl border px-3 text-[13px] outline-none"
            />
            <input
              type="text"
              value={identifier}
              onChange={e => setIdentifier(e.target.value)}
              placeholder={book.kind === "pdf" ? "DOI" : "ISBN"}
              className="border-line-1 bg-surface text-ink-1 focus:border-accent h-9 rounded-xl border px-3 text-[13px] outline-none"
            />
          </div>
          <textarea
            rows={2}
            value={summary}
            onChange={e => setSummary(e.target.value)}
            placeholder={t("meta.summary")}
            className="border-line-1 bg-surface text-ink-1 focus:border-accent w-full resize-none rounded-xl border px-3 py-2 text-[13px] outline-none"
          />
        </div>

        {/* 层级标签 */}
        <div className="space-y-2">
          <div className="text-ink-2 text-[12px] font-bold">{t("meta.tags")}</div>
          <div className="flex flex-wrap gap-1.5">
            {tags.map(tag => (
              <span
                key={tag}
                className="bg-hover text-ink-1 inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[12px]"
              >
                <span>{tag}</span>
                <button
                  type="button"
                  onClick={() => setTags(prev => prev.filter(item => item !== tag))}
                  className="text-ink-3"
                >
                  <X size={12} />
                </button>
              </span>
            ))}
          </div>
          <div className="flex gap-2">
            <Input
              data-unstyled
              type="text"
              value={tagDraft}
              onChange={e => setTagDraft(e.target.value)}
              onKeyDown={e => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addTag();
                }
              }}
              placeholder={t("meta.newTag")}
              className="border-line-1 bg-surface text-ink-1 focus:border-accent h-9 min-w-0 flex-1 rounded-xl border px-3 text-[13px] outline-none"
            />
            <button
              type="button"
              onClick={addTag}
              className="border-line-1 bg-surface text-ink-1 grid h-9 w-9 shrink-0 place-items-center rounded-xl border"
            >
              <Plus size={16} />
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          {book.kind === "pdf" && (
            <button
              type="button"
              onClick={() => void copyBibtex()}
              className="border-line-1 bg-surface text-ink-1 inline-flex h-10 shrink-0 items-center gap-1.5 rounded-xl border px-3.5 text-[13px] font-semibold whitespace-nowrap"
            >
              <Copy size={14} />
              <span>{t("reader.copyBibtex")}</span>
            </button>
          )}
          {onOpenExport && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenExport();
              }}
              className="border-line-1 bg-surface text-ink-1 inline-flex h-10 shrink-0 items-center gap-1.5 rounded-xl border px-3.5 text-[13px] font-semibold whitespace-nowrap"
            >
              <Download size={14} />
              <span>{t("meta.export")}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleSaveMeta()}
            className="bg-accent text-ink-inverse ml-auto h-10 flex-1 rounded-xl px-4 text-[13.5px] font-bold whitespace-nowrap"
          >
            {t("meta.save")}
          </button>
        </div>
      </div>
    </BottomSheet>
  );
}
