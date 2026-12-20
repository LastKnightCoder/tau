import { chooseBookReference, type BookReferenceIdentity } from "@tau/epub-engine/reference";
import { activeDatabase } from "../../../services/database-runtime";
import {
  assertContentWriteContext,
  captureContentWriteContext,
} from "../../../services/content-write-context";
import { toast } from "../../../components/toast";
import { ebooksT } from "../i18n";
import type { BookKind } from "../../../services/ebooks";

export interface MobileEbookRefElement extends BookReferenceIdentity {
  type: "ebook-ref";
  bookId: number;
  chapterIndex: number;
  cfi?: string;
  annotationId?: number;
  label?: string;
  children: { type?: string; text: string }[];
}

export interface MobilePdfRefElement extends BookReferenceIdentity {
  type: "pdf-ref";
  pdfId: number;
  pageNumber: number;
  annotationId?: number;
  label?: string;
  children: { type?: string; text: string }[];
}

export interface BookJumpTarget extends BookReferenceIdentity {
  chapterIndex?: number;
  kind: BookKind;
  id: number;
  cfi?: string;
  page?: number;
  annotationId?: number;
}

type ActiveReaderJumpHandler = (target: BookJumpTarget) => boolean;
type FallbackNavigateHandler = (target: BookJumpTarget) => void;

const activeReaders = new Set<ActiveReaderJumpHandler>();
let fallbackNavigator: FallbackNavigateHandler | null = null;

export function registerActiveBookReader(handler: ActiveReaderJumpHandler): () => void {
  activeReaders.add(handler);
  return () => {
    activeReaders.delete(handler);
  };
}

export function setBookRefFallbackNavigator(handler: FallbackNavigateHandler | null): void {
  fallbackNavigator = handler;
}

export function dispatchBookReferenceJump(target: BookJumpTarget): void {
  void openReference(target).catch(() => toast.error(ebooksT("ref.invalid")));
}

async function openReference(target: BookJumpTarget) {
  const database = activeDatabase();
  const context = await captureContentWriteContext(database);
  const { listBooks, listBookAnnotations } = await import("../../../services/ebooks");
  assertContentWriteContext(context);
  {
    const books = (await listBooks()).items.filter(book => book.kind === target.kind);
    const book = await chooseBookReference(books, target, {
      choose: ebooksT("ref.choose"),
      cancel: ebooksT("ref.cancel"),
    });
    if (!book && target.bookCreatedAt === undefined) return;
    if (!book) throw new Error("BOOK_SOURCE_MISSING");
    target = { ...target, id: book.id, annotationId: undefined };
    assertContentWriteContext(context);
  }
  if (target.annotationCreatedAt !== undefined) {
    const rows = await listBookAnnotations(target.kind, target.id);
    const matching = rows.filter(
      row =>
        row.createTime === target.annotationCreatedAt &&
        (target.kind !== "pdf" || row.pageNum + 1 === target.page)
    );
    const ann = matching.length === 1 ? matching[0] : undefined;
    target = { ...target, annotationId: ann?.id, cfi: ann?.cfi || target.cfi };
  }
  assertContentWriteContext(context);
  for (const handler of Array.from(activeReaders).reverse()) {
    if (handler(target)) return;
  }
  fallbackNavigator?.(target);
}
