import type { BookChatSource } from "@tau/shared/chat-core";
import type { BookAnnotationRecord, UnifiedBookEntry } from "../../services/ebooks";
import { ebooksT } from "./i18n";
import { buildAnnotationsAiContext } from "./model";

export interface ReadingPosition {
  chapter: string;
  chapterIndex: number;
  cfi?: string;
  page: number;
  progress: number;
}

export function readingLabel(book: UnifiedBookEntry, position: ReadingPosition) {
  const location =
    book.kind === "pdf"
      ? ebooksT("page", { page: position.page })
      : position.chapter || ebooksT("chapter", { index: position.chapterIndex + 1 });
  return `${book.title} · ${location}`;
}

export function bookChatSource(
  book: UnifiedBookEntry,
  position: ReadingPosition,
  annotations: readonly BookAnnotationRecord[]
): BookChatSource {
  const marks = buildAnnotationsAiContext(annotations).slice(0, 6000);
  const label = readingLabel(book, position);
  return {
    kind: book.kind,
    id: book.id,
    bookCreatedAt: book.createTime,
    librarySourceId: book.sourceId ?? undefined,
    bookHash: book.contentHash ?? undefined,
    label,
    ...(book.kind === "pdf"
      ? { page: position.page }
      : {
          chapterIndex: position.chapterIndex,
          cfi: position.cfi,
        }),
    context: ebooksT("reading.turnContext", {
      label,
      progress: position.progress,
      annotations: marks ? ebooksT("reading.context", { annotations: marks }) : "",
    }),
  };
}
