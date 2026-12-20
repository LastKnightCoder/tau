import {
  ensureEbookIndex,
  getEbookAnnotations,
  getEbookBookmarks,
  getEbookById,
  getEbookDocumentInfo,
  getEbookOutline,
  patchEbookMeta,
  readEbookChapters,
  searchEbookContent,
} from "@/commands";
import { bindDatabaseCommands } from "@/services/command-context";
import useSettingStore from "@/stores/useSettingStore";
import { createEbookReadTools } from "@tau/shared/src/book-tools/ebook";
import type {
  EbookMetaPatch,
  EbookReadingStatus,
  ToolDefinition,
  ToolExecutionContext,
} from "@/types";
import { parsePositiveInt } from "@tau/shared/src/book-tools/contracts";
import type { MCPProviderDefinition } from "./types";

const resolveDatabaseName = (context?: ToolExecutionContext): string =>
  context?.databaseName || useSettingStore.getState().setting.database.active;

const VALID_STATUSES = new Set<EbookReadingStatus>(["unread", "reading", "done", "archived"]);

const createTools = (): ToolDefinition[] => [
  ...createEbookReadTools<ToolExecutionContext | undefined>((context, bookId) => {
    const mainDbName = resolveDatabaseName(context);
    const commands = bindDatabaseCommands(
      {
        getEbookDocumentInfo,
        ensureEbookIndex,
        searchEbookContent,
        readEbookChapters,
        getEbookOutline,
        getEbookBookmarks,
        getEbookAnnotations,
      },
      context
    );
    return {
      info: () => commands.getEbookDocumentInfo({ bookId, mainDbName }),
      ensureIndex: () => commands.ensureEbookIndex({ bookId, mainDbName }),
      search: (query, limit) => commands.searchEbookContent({ bookId, mainDbName, query, limit }),
      chapters: (startChapter, endChapter, charOffset, maxChars) =>
        commands.readEbookChapters({
          bookId,
          mainDbName,
          startChapter,
          endChapter,
          charOffset,
          maxChars,
        }),
      outline: () => commands.getEbookOutline({ bookId, mainDbName }),
      bookmarks: () => commands.getEbookBookmarks(bookId),
      annotations: () => commands.getEbookAnnotations(bookId),
    };
  }),
  {
    name: "update_ebook_meta",
    risk: "write",
    description: "更新指定电子书的书目元信息、阅读状态或标签（不动原文件与阅读器重载键）。",
    parameters: {
      type: "object",
      properties: {
        bookId: {
          type: "integer",
          description: "目标电子书的数字 ID。",
        },
        title: { type: "string", description: "书名。" },
        author: { type: "string", description: "作者。" },
        publisher: { type: "string", description: "出版社。" },
        pubYear: { type: "integer", description: "出版年份。" },
        isbn: { type: "string", description: "ISBN 编号。" },
        language: { type: "string", description: "语言代码（如 zh-CN、en）。" },
        summary: { type: "string", description: "简介或备注。" },
        readingStatus: {
          type: "string",
          enum: ["unread", "reading", "done", "archived"],
          description: "阅读状态。",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "完整替换标签列表（支持层级标签，如 计算机/分布式）。",
        },
      },
      required: ["bookId"],
      additionalProperties: false,
    },
    executor: async (args, context) => {
      const bookId = parsePositiveInt(args.bookId);
      if (!bookId) {
        return {
          content: JSON.stringify({ success: false, error: "bookId 参数不合法" }),
          isParameterError: true,
        };
      }
      const commands = bindDatabaseCommands({ getEbookById, patchEbookMeta }, context);
      const existing = await commands.getEbookById(bookId);
      if (!existing) {
        return {
          content: JSON.stringify({ success: false, error: `电子书 ${bookId} 不存在` }),
        };
      }
      const patch: EbookMetaPatch = {};
      if (typeof args.title === "string") patch.title = args.title;
      if (typeof args.author === "string") patch.author = args.author;
      if (typeof args.publisher === "string") patch.publisher = args.publisher;
      if (typeof args.pubYear === "number" && Number.isSafeInteger(args.pubYear)) {
        patch.pubYear = args.pubYear;
      }
      if (typeof args.isbn === "string") patch.isbn = args.isbn;
      if (typeof args.language === "string") patch.language = args.language;
      if (typeof args.summary === "string") patch.summary = args.summary;
      if (
        typeof args.readingStatus === "string" &&
        VALID_STATUSES.has(args.readingStatus as EbookReadingStatus)
      ) {
        patch.readingStatus = args.readingStatus as EbookReadingStatus;
      }
      if (Array.isArray(args.tags)) {
        patch.tags = args.tags.filter((t): t is string => typeof t === "string");
      }
      if (Object.keys(patch).length === 0) {
        return {
          content: JSON.stringify({ success: false, error: "未提供需要更新的字段" }),
          isParameterError: true,
        };
      }
      const updated = await commands.patchEbookMeta(bookId, patch);
      return {
        content: JSON.stringify({
          success: true,
          bookId: updated.id,
          title: updated.title,
          author: updated.author,
          readingStatus: updated.readingStatus,
          tags: updated.tags,
        }),
      };
    },
  },
];

export const ebookToolsProvider: MCPProviderDefinition = {
  id: "ebook-tools",
  name: "电子书工具",
  description: "检索电子书全文、按章读取正文、查看目录书签与标注，并支持更新书目元数据与标签。",
  defaultEnabled: true,
  tools: createTools,
};
