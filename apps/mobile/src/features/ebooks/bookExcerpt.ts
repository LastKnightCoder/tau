import { annotationNotePlainText } from "./model";
import type { BookAnnotationRecord } from "../../services/ebooks";
import type { Descendant } from "slate";
import { activeDatabase } from "../../services/database-runtime";
import type { UnifiedBookEntry } from "../../services/ebooks";
import { ebooksT } from "./i18n";
export interface BookExcerptInput {
  quote: string;
  label: string;
  chapterIndex?: number;
  cfi?: string;
  pageNumber?: number;
  annotationId?: number;
  annotationCreatedAt?: number;
  imageUrl?: string;
  noteText?: string;
}

/** 构造带出处回跳芯片（ebook-ref / pdf-ref）的 Slate 摘录块 */
export function buildBookExcerptNodes(
  book: Pick<UnifiedBookEntry, "kind" | "id" | "createTime" | "contentHash"> & {
    sourceId?: string | null;
  },
  params: BookExcerptInput
): Descendant[] {
  const source = {
    databaseName: activeDatabase(),
    ...(book.sourceId ? { librarySourceId: book.sourceId } : {}),
    bookCreatedAt: book.createTime,
    ...(book.contentHash ? { bookHash: book.contentHash } : {}),
    ...(params.annotationCreatedAt ? { annotationCreatedAt: params.annotationCreatedAt } : {}),
  };
  const refNode =
    book.kind === "pdf"
      ? {
          ...source,
          type: "pdf-ref",
          pdfId: book.id,
          pageNumber: params.pageNumber ?? 1,
          annotationId: params.annotationId,
          label: params.label,
          children: [{ type: "formatted", text: "" }],
        }
      : {
          ...source,
          type: "ebook-ref",
          bookId: book.id,
          chapterIndex: params.chapterIndex ?? 0,
          cfi: params.cfi,
          annotationId: params.annotationId,
          label: params.label,
          children: [{ type: "formatted", text: "" }],
        };

  const nodes: Descendant[] = [];
  if (!params.quote.trim() && !params.noteText?.trim() && !params.imageUrl)
    throw new Error(ebooksT("excerpt.failed"));
  if (params.quote.trim()) {
    nodes.push({
      type: "blockquote",
      children: [
        {
          type: "paragraph",
          children: [{ type: "formatted", text: params.quote.trim() }],
        },
      ],
    } as unknown as Descendant);
  }
  if (params.imageUrl) {
    nodes.push({
      type: "image",
      url: params.imageUrl,
      children: [{ type: "formatted", text: "" }],
    } as unknown as Descendant);
  }
  for (const text of params.noteText?.trim().split(/\r?\n/) ?? []) {
    if (text)
      nodes.push({
        type: "paragraph",
        children: [{ type: "formatted", text }],
      } as unknown as Descendant);
  }
  nodes.push({
    type: "paragraph",
    children: [
      { type: "formatted", text: ebooksT("source") },
      refNode,
      { type: "formatted", text: " " },
    ],
  } as unknown as Descendant);
  return nodes;
}

export function annotationExcerpt(ann: BookAnnotationRecord) {
  let imageUrl: string | undefined;
  if (ann.areaData) {
    try {
      const area = JSON.parse(ann.areaData);
      if (typeof area?.captureUrl === "string" && area.captureUrl) imageUrl = area.captureUrl;
    } catch {
      /* 历史区域标注可能只有矩形 */
    }
  }
  return {
    quote: ann.quoteText,
    noteText: annotationNotePlainText(ann.notes),
    imageUrl,
    annotationId: ann.id,
    annotationCreatedAt: ann.createTime,
    chapterIndex: ann.spineIndex,
    cfi: ann.cfi,
    pageNumber: ann.pageNum + 1,
  };
}
