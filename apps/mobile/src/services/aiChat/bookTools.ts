import type { AiToolExecutionContext } from "@tau/ai/contracts";
import { Role, type BookChatSource, type ChatSessionMessage } from "@tau/shared/chat-core";
import type { EbookReadSource, PdfReadSource } from "@tau/shared/src/book-tools/contracts";
import { createPdfReadTools } from "@tau/shared/src/book-tools/pdf";
import { createEbookReadTools } from "@tau/shared/src/book-tools/ebook";
import { resolveBookReference } from "@tau/epub-engine/reference";
import { activeDatabase } from "../database-runtime";
import {
  captureContentWriteContext,
  assertContentWriteContext,
  type ContentWriteContext,
} from "../content-write-context";
import {
  getBook,
  listBookAnnotations,
  listBookBookmarks,
  loadBookSource,
  type BookSource,
  type BookKind,
  type UnifiedBookEntry,
} from "../ebooks";
import { failure, type HostTool } from "./tool";
import { openPdf, openEbook } from "./bookDocuments";

interface BookRequest {
  context: ContentWriteContext;
  reading?: BookChatSource;
  check(): void;
  close?: () => Promise<void>;
}

class BookReadError extends Error {}

function records(request: BookRequest, kind: BookKind, id: number) {
  const { reading, context, check } = request;
  const entry = async () => {
    check();
    const book = await getBook(kind, id, context);
    check();
    if (
      reading &&
      reading.kind === kind &&
      reading.id === id &&
      !resolveBookReference([book], reading)
    )
      throw new BookReadError("原书已经变化，请重新打开后再提问。");
    return book;
  };
  return {
    async open<T extends { close(): Promise<void> }>(
      load: (book: UnifiedBookEntry, source: BookSource, check: () => void) => Promise<T>
    ) {
      const book = await entry();
      if (book.filePending || book.fileUnavailable)
        throw new BookReadError("原书在本机不可用，请先在阅读器下载或恢复原件。");
      const source = await loadBookSource(book, { context });
      check();
      const doc = await load(book, source, check);
      request.close = doc.close;
      check();
      return doc;
    },
    async bookmarks() {
      await entry();
      return listBookBookmarks(kind, id, context);
    },
    async annotations() {
      await entry();
      const rows = await listBookAnnotations(kind, id, context);
      const { parseAnnotationNotes } = await import("../../features/ebooks/model");
      return rows.map(row => ({ ...row, notes: parseAnnotationNotes(row.notes) }));
    },
  };
}

// 每次调用只打开一个独立的只读句柄，读取标注与书签无需加载原件。
function pdfSource(request: BookRequest, pdfId: number): PdfReadSource {
  const data = records(request, "pdf", pdfId);
  let opened: ReturnType<typeof openPdf> | undefined;
  const document = () => (opened ??= data.open(openPdf));
  return {
    info: async () => (await document()).info(),
    search: async (...args) => (await document()).search(...args),
    pages: async (...args) => (await document()).pages(...args),
    outline: async () => (await document()).outline(),
    bookmarks: async () =>
      (await data.bookmarks()).map(row => ({
        id: row.id,
        pdfId,
        title: row.chapterTitle || "未命名书签",
        pageNumber: row.pageNum >= 0 ? row.pageNum + 1 : null,
      })),
    annotations: async () =>
      (await data.annotations()).map(row => ({
        id: row.id,
        pdfId,
        pageNumber: row.pageNum + 1,
        type: row.rowType || "text-markup",
        color: row.color,
        snippet: row.quoteText,
        notes: row.notes,
        areaData: row.areaData ? JSON.parse(row.areaData) : undefined,
      })),
  };
}

function ebookSource(request: BookRequest, bookId: number): EbookReadSource {
  const data = records(request, "ebook", bookId);
  let opened: ReturnType<typeof openEbook> | undefined;
  const document = () => (opened ??= data.open(openEbook));
  return {
    info: async () => (await document()).info(),
    search: async (...args) => (await document()).search(...args),
    chapters: async (...args) => (await document()).chapters(...args),
    outline: async () => (await document()).outline(),
    bookmarks: data.bookmarks,
    annotations: data.annotations,
  };
}

const tools = [...createPdfReadTools(pdfSource), ...createEbookReadTools(ebookSource)];

export function createBookTools(
  databaseName: string,
  readMessages?: (context: AiToolExecutionContext) => readonly ChatSessionMessage[]
): HostTool[] {
  return tools.map(tool => ({
    name: tool.name,
    risk: tool.risk,
    description:
      tool.name === "search_pdf"
        ? "在本机 PDF 中按关键词搜索原文，返回页码、片段和可复用的 :pdfref 引用。"
        : tool.name === "search_ebook"
          ? "在本机 EPUB 中按关键词搜索正文，返回片段、章节索引和可复用的 :ebookref 引用。"
          : tool.description,
    inputSchema: tool.parameters,
    async execute(input, context) {
      if (
        !databaseName ||
        context.session.databaseName !== databaseName ||
        activeDatabase() !== databaseName
      )
        return failure("LIBRARY_CHANGED", "资料库已切换");
      const messages = readMessages?.(context);
      const user = messages && [...messages].reverse().find(item => item.role === Role.User);
      if (messages && !user) return failure("BOOK_CONTEXT_CHANGED", "当前会话已结束或变化。");
      const reading = Array.isArray(user?.content)
        ? user.content.find(part => part.type === "text")?.reading
        : undefined;
      try {
        const library = await captureContentWriteContext(databaseName);
        const request: BookRequest = {
          context: library,
          reading,
          check() {
            context.signal.throwIfAborted();
            assertContentWriteContext(library);
          },
        };
        request.check();
        const result = await tool.executor(input, request).finally(() => request.close?.());
        request.check();
        return result;
      } catch (error) {
        if (context.signal.aborted) throw error;
        if ((error as { code?: string })?.code === "DocPasswordRequired")
          return failure("BOOK_PASSWORD_REQUIRED", "无法直接读取加密 PDF，可选取文字或截图提问。");
        return failure(
          "BOOK_READ_FAILED",
          error instanceof BookReadError
            ? error.message
            : "读取失败，请核对资料库、书籍编号和本机原件。"
        );
      }
    },
  }));
}
