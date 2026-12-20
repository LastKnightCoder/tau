import { BookOpen, FileText } from "lucide-react";
import type { ElementRenderProps } from "@tau/editor";
import {
  dispatchBookReferenceJump,
  type MobileEbookRefElement,
  type MobilePdfRefElement,
} from "./bookReference";
import { ebooksT } from "../i18n";
export function EbookRefView({ attributes, children, element }: ElementRenderProps) {
  const el = element as unknown as MobileEbookRefElement;
  const label =
    el.label ||
    ebooksT("title") + " · " + ebooksT("chapter", { index: (el.chapterIndex ?? 0) + 1 });
  return (
    <span {...attributes} contentEditable={false} className="inline-flex align-middle">
      <button
        type="button"
        onClick={e => {
          e.preventDefault();
          e.stopPropagation();
          dispatchBookReferenceJump({
            kind: "ebook",
            id: el.bookId,
            chapterIndex: el.chapterIndex,
            cfi: el.cfi,
            databaseName: el.databaseName,
            librarySourceId: el.librarySourceId,
            bookCreatedAt: el.bookCreatedAt,
            bookHash: el.bookHash,
            annotationCreatedAt: el.annotationCreatedAt,
            annotationId: el.annotationId,
          });
        }}
        className="bg-accent-soft text-accent-text hover:bg-selected inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[12px] font-semibold transition-colors"
      >
        <BookOpen size={12} aria-hidden="true" />
        <span className="max-w-[220px] truncate">{label}</span>
      </button>
      {children}
    </span>
  );
}

export function PdfRefView({ attributes, children, element }: ElementRenderProps) {
  const el = element as unknown as MobilePdfRefElement;
  const label = el.label || "PDF · " + ebooksT("page", { page: el.pageNumber ?? 1 });
  return (
    <span {...attributes} contentEditable={false} className="inline-flex align-middle">
      <button
        type="button"
        onClick={e => {
          e.preventDefault();
          e.stopPropagation();
          dispatchBookReferenceJump({
            kind: "pdf",
            id: el.pdfId,
            page: el.pageNumber,
            databaseName: el.databaseName,
            librarySourceId: el.librarySourceId,
            bookCreatedAt: el.bookCreatedAt,
            bookHash: el.bookHash,
            annotationCreatedAt: el.annotationCreatedAt,
            annotationId: el.annotationId,
          });
        }}
        className="bg-info-soft text-info inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[12px] font-semibold transition-opacity hover:opacity-90"
      >
        <FileText size={12} aria-hidden="true" />
        <span className="max-w-[220px] truncate">{label}</span>
      </button>
      {children}
    </span>
  );
}
