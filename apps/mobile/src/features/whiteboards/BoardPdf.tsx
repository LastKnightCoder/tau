import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { DOCUMENT_TURN_PAGE_EVENT, useBoard } from "@tau/whiteboard";

import { toast } from "../../components/toast";
import { useMobileI18n } from "../../services/i18n-react";
import {
  assertContentWriteContext,
  type ContentWriteContext,
} from "../../services/content-write-context";
import { serializeContentWrite } from "../../services/contentWriteCoordinator";
import {
  getBook,
  loadBookSource,
  recordBookProgress,
  type UnifiedBookEntry,
} from "../../services/ebooks";
import { bookCacheKey } from "../ebooks/bookCache";
import { ebooksQueryKeys } from "../ebooks/queries";
import { pdfThumbnail } from "../ebooks/reader/pdfThumbnail";
import type { MobileBoardSession } from "./session";

async function readPage(book: UnifiedBookEntry, context: ContentWriteContext, requested: number) {
  const { getMobilePdfEngine, pdfInput } = await import("../ebooks/reader/pdfEngine");
  const source = await loadBookSource(book, { context });
  const doc = await getMobilePdfEngine(source).open(pdfInput(source));
  try {
    const { pages, pageCount } = await doc.pages.list();
    const page = Math.max(1, Math.min(requested, pageCount));
    const image = await pdfThumbnail(doc, pages[page - 1], 960);
    assertContentWriteContext(context);
    if (!image) throw new Error("PDF page unavailable");
    return { page, pageCount, image };
  } finally {
    await doc.close();
  }
}

function pageQuery(book: UnifiedBookEntry, context: ContentWriteContext, page: number) {
  return {
    queryKey: ["whiteboard-pdf", context.generation, bookCacheKey(book), page],
    queryFn: () => readPage(book, context, page),
    staleTime: Infinity,
    gcTime: 15_000,
    retry: false,
  };
}

export function BoardPdfFace({ id, context }: { id: number; context: ContentWriteContext }) {
  const { t } = useMobileI18n();
  const pdf = useQuery({
    queryKey: ebooksQueryKeys.detail("pdf", id),
    queryFn: () => getBook("pdf", id, context),
    retry: false,
  });
  if (!pdf.data) return <span>{pdf.isError ? t("whiteboard.pdfPageUnavailable") : "…"}</span>;
  return <PdfPage book={pdf.data} context={context} />;
}

function PdfPage({ book, context }: { book: UnifiedBookEntry; context: ContentWriteContext }) {
  const { t } = useMobileI18n();
  const { data, isError } = useQuery(pageQuery(book, context, book.lastPage || 1));
  return (
    <div className="bg-surface border-line-1 relative grid size-full place-items-center overflow-hidden rounded-xl border">
      {data ? (
        <>
          <img
            src={data.image}
            alt={book.title}
            draggable={false}
            className="absolute size-full object-contain"
          />
          <span className="bg-surface text-ink-2 absolute right-2 bottom-2 rounded-lg px-2 py-1 text-xs">
            {data.page} / {data.pageCount}
          </span>
        </>
      ) : isError ? (
        t("whiteboard.pdfPageUnavailable")
      ) : (
        "…"
      )}
    </div>
  );
}

export function BoardPdfTurns({ session }: { session: MobileBoardSession }) {
  const board = useBoard();
  const client = useQueryClient();
  const { t } = useMobileI18n();
  useEffect(() => {
    if (session.room) return;
    const { context } = session;
    function turn({ id, delta }: { id: string; delta: number }) {
      const element = board.getElement(id);
      const ref = element?.entityRef;
      if (!element || ref?.kind !== "pdf" || (delta !== -1 && delta !== 1)) return;
      const valid = board.captureSubmission(element);
      // 同一 PDF 在画布上可有多张卡片，连续翻页按原件串行，以成功写入的页码为准。
      void serializeContentWrite(context, "pdf:" + ref.id, async () => {
        if (!valid()) return;
        const book = await getBook("pdf", ref.id, context);
        const current = book.lastPage || 1;
        const total =
          book.pageCount || (await client.fetchQuery(pageQuery(book, context, current))).pageCount;
        const page = Math.max(1, Math.min(total, Math.min(current, total) + delta));
        if (current === page || !valid()) return;
        const { pageCount, page: lastPage } = await client.fetchQuery(
          pageQuery(book, context, page)
        );
        if (!valid()) return;
        const position = { lastPage, pageCount, progress: lastPage / pageCount };
        const result = await recordBookProgress(
          {
            kind: "pdf",
            id: ref.id,
            ...position,
            origin: {
              createdAt: book.createTime,
              updatedAt: book.updateTime,
              parseOptions: book.parseOptions,
            },
          },
          context
        );
        assertContentWriteContext(context);
        client.setQueryData<UnifiedBookEntry>(ebooksQueryKeys.detail("pdf", ref.id), old =>
          old && old.createTime === book.createTime && old.updateTime === book.updateTime
            ? { ...old, ...position, readingStatus: result.readingStatus }
            : old
        );
        void client.invalidateQueries({ queryKey: ebooksQueryKeys.list() });
      }).catch(() => toast.error(t("whiteboard.pdfPageUnavailable")));
    }
    board.on(DOCUMENT_TURN_PAGE_EVENT, turn);
    return () => {
      board.off(DOCUMENT_TURN_PAGE_EVENT, turn);
    };
  }, [board, client, session, t]);
  return null;
}
