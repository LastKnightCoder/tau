import { usePageLifecycle } from "../../../router";
import { ReaderRequest } from "../reader/request";
import { bookErrorMessage, ebooksT } from "../i18n";
import { useQueryClient } from "@tanstack/react-query";
import { refreshBookQueries, ebooksQueryKeys } from "../queries";
import {
  captureContentWriteContext,
  assertContentWriteContext,
  type ContentWriteContext,
} from "../../../services/content-write-context";
import { useRef, useState, useEffect } from "react";
import { FolderOpen, Loader2, Share2 } from "lucide-react";
import type { TxtParseOptions } from "@tau/epub-engine/txt";
import BottomSheet from "../../../components/BottomSheet";
import { toast } from "../../../components/toast";
import { nativePdfEnabled, type UnifiedBookEntry } from "../../../services/ebooks";
import { useEbooksI18n } from "../i18n";
import { importBookFromBytes, importPdfFile } from "../importBookFile";
import { detectBookKindAndFormat, isSupportedBookFileName } from "../model";
import { TxtSplitSheet } from "./TxtSplitSheet";

interface EbookImportSheetProps {
  open: boolean;
  defaultTags?: string[];
  onClose: () => void;
  onImported: (book: UnifiedBookEntry, created: boolean) => void;
}

export function EbookImportSheet({
  open,
  defaultTags = [],
  onClose,
  onImported,
}: EbookImportSheetProps) {
  const { t } = useEbooksI18n();
  const client = useQueryClient();
  const operation = useRef(new ReaderRequest()).current;
  useEffect(() => () => operation.cancel(), [open, operation]);
  usePageLifecycle({ onPause: () => operation.cancel(), onLeave: () => operation.cancel() });
  const inputRef = useRef<HTMLInputElement>(null);
  const [percent, setPercent] = useState<number | null>(null);
  const [importing, setImporting] = useState(false);
  const [pendingTxt, setPendingTxt] = useState<{
    file: File;
    bytes: Uint8Array;
    context: ContentWriteContext;
  } | null>(null);

  const handleFilesSelected = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const fileList = Array.from(files).filter(f => isSupportedBookFileName(f.name));
    if (fileList.length === 0) {
      toast.error(ebooksT("reading.chooseFile"));
      return;
    }

    if (importing) return;
    const task = operation.start();
    setImporting(true);
    let completed = 0;
    try {
      const context = await captureContentWriteContext();
      let lastResult;
      for (const file of fileList) {
        assertContentWriteContext(context);
        if (!operation.current(task)) return;
        if (detectBookKindAndFormat(file.name).format === "pdf" && (await nativePdfEnabled())) {
          setPercent(0);
          lastResult = await importPdfFile(file, context, defaultTags, {
            signal: task.signal,
            progress: value => {
              if (operation.current(task)) setPercent(value);
            },
          });
          completed++;
          setPercent(null);
          continue;
        }
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (!operation.current(task)) return;
        assertContentWriteContext(context);
        if (fileList.length === 1 && detectBookKindAndFormat(file.name).format === "txt") {
          setPendingTxt({ file, bytes, context });
          return;
        }
        lastResult = await importBookFromBytes({
          fileName: file.name,
          bytes,
          original: file,
          context,
          tags: defaultTags,
        });
        completed++;
      }
      if (lastResult && operation.current(task)) {
        assertContentWriteContext(context);
        toast.success(
          lastResult.created
            ? t("import.success", { title: lastResult.book.title })
            : t("import.duplicateMerged")
        );
        onImported(lastResult.book, lastResult.created);
        onClose();
      }
    } catch (err) {
      if (!operation.current(task)) return;
      toast.error(
        t("import.failed", {
          count: completed,
          error: bookErrorMessage(err, t("reader.importFailed")),
        })
      );
    } finally {
      setImporting(false);
      setPercent(null);
      if (completed) void refreshBookQueries(client, { queryKey: ebooksQueryKeys.all() });
      if (inputRef.current) inputRef.current.value = "";
    }
  };

  const handleConfirmTxt = async (options: TxtParseOptions) => {
    if (!pendingTxt || importing) return;
    const task = operation.start();
    setImporting(true);
    try {
      const res = await importBookFromBytes({
        fileName: pendingTxt.file.name,
        original: pendingTxt.file,
        context: pendingTxt.context,
        bytes: pendingTxt.bytes,
        tags: defaultTags,
        txtOptions: options,
      });
      if (!operation.current(task)) {
        setPendingTxt(null);
        return;
      }
      assertContentWriteContext(pendingTxt.context);
      toast.success(
        res.created ? t("import.success", { title: res.book.title }) : t("import.duplicateMerged")
      );
      void refreshBookQueries(client, { queryKey: ebooksQueryKeys.all() });
      setPendingTxt(null);
      onImported(res.book, res.created);
      onClose();
    } catch (err) {
      toast.error(bookErrorMessage(err, ebooksT("reading.txtFailed")));
    } finally {
      setImporting(false);
    }
  };

  return (
    <>
      <BottomSheet
        dismissible={!importing}
        open={open && !pendingTxt}
        title={t("import.title")}
        onClose={() => {
          if (!importing) onClose();
        }}
      >
        <input
          ref={inputRef}
          type="file"
          multiple
          accept=".epub,.pdf,.mobi,.azw3,.txt,application/epub+zip,application/pdf,text/plain"
          className="hidden"
          onChange={e => void handleFilesSelected(e.target.files)}
        />

        <div className="space-y-3 pb-2">
          <button
            type="button"
            disabled={importing}
            onClick={() => inputRef.current?.click()}
            className="border-line-1 bg-surface active:bg-hover flex w-full items-center gap-3 rounded-2xl border p-3.5 text-left transition-colors disabled:opacity-60"
          >
            <span className="bg-accent-soft text-accent-text grid h-10 w-10 shrink-0 place-items-center rounded-xl">
              {importing ? (
                <Loader2 size={20} className="animate-spin" />
              ) : (
                <FolderOpen size={20} />
              )}
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-ink-1 text-[14.5px] font-bold">{t("import.pickLocal")}</div>
              <div className="text-ink-2 mt-0.5 text-[12px]">{t("import.pickLocalDesc")}</div>
            </div>
          </button>

          {percent !== null && (
            <div className="flex items-center gap-3 text-[13px]" role="status">
              {percent < 100 ? (
                <>
                  <progress className="min-w-0 flex-1" max={100} value={percent} />
                  {percent}%
                  <button
                    type="button"
                    className="text-accent-text"
                    onClick={() => operation.cancel()}
                  >
                    {t("reading.cancel")}
                  </button>
                </>
              ) : (
                t("import.saving")
              )}
            </div>
          )}
          <div className="border-line-1 bg-surface flex items-start gap-2.5 rounded-2xl border p-3.5 text-[12.5px] leading-relaxed">
            <Share2 size={16} className="text-ink-3 mt-0.5 shrink-0" />
            <div className="text-ink-2">{t("import.shareHint")}</div>
          </div>
        </div>
      </BottomSheet>

      {pendingTxt && (
        <TxtSplitSheet
          open={Boolean(pendingTxt)}
          fileName={pendingTxt.file.name}
          bytes={pendingTxt?.bytes ?? null}
          submitting={importing}
          onClose={() => {
            if (!importing) setPendingTxt(null);
          }}
          onConfirm={handleConfirmTxt}
        />
      )}
    </>
  );
}
