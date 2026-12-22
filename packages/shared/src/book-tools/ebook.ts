import { richTextPlainText } from "../../rich-text-text";
import { buildEbookCitationMarkdown } from "./ebookCitation";
import {
  parseLimit,
  parsePositiveInt,
  structureSections,
  type BookReadTool,
  type EbookReadSource,
} from "./contracts";

const parseNonNegativeInt = (value: unknown): number | null => {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
};

const noteText = (note: unknown) =>
  typeof note === "string" ? note.trim() : richTextPlainText(note).trim();

const annotationToPayload = (ann: Awaited<ReturnType<EbookReadSource["annotations"]>>[number]) => ({
  id: ann.id,
  bookId: ann.bookId,
  chapterIndex: ann.spineIndex,
  chapterTitle: ann.chapterTitle,
  cfi: ann.cfi,
  progress: ann.progress,
  color: ann.color,
  style: ann.style,
  quoteText: ann.quoteText,
  noteText: ann.notes
    .map(n => noteText(n.note))
    .filter(Boolean)
    .join("\n\n"),
  citation: buildEbookCitationMarkdown({
    bookId: ann.bookId,
    chapterIndex: ann.spineIndex,
    chapterTitle: ann.chapterTitle,
    cfi: ann.cfi,
    previewText: ann.quoteText,
  }),
});

export const createEbookReadTools = <C>(
  open: (context: C, bookId: number) => EbookReadSource
): BookReadTool<C>[] => [
  {
    name: "search_ebook",
    risk: "read",
    description:
      "全文检索指定电子书（EPUB 等）章节索引，返回相关片段、章节索引与可直接复用的 :ebookref 引用。回答涉及具体电子书正文的问题时优先调用。",
    parameters: {
      type: "object",
      properties: {
        bookId: {
          type: "integer",
          description: "目标电子书的数字 ID（来自当前页上下文或 sql_query 查 ebooks 表）。",
        },
        query: {
          type: "string",
          description: "检索问题或关键词。",
        },
        limit: {
          type: "integer",
          description: "返回条数，默认 5，最大 10。",
        },
      },
      required: ["bookId", "query"],
      additionalProperties: false,
    },
    executor: async (args, context) => {
      const bookId = parsePositiveInt(args.bookId);
      const query = String(args.query ?? "").trim();
      const limit = parseLimit(args.limit, 5, 10);
      if (!query) {
        return {
          content: JSON.stringify({ success: false, error: "query 不能为空", results: [] }),
        };
      }
      if (!bookId) {
        return {
          content: JSON.stringify({
            success: false,
            error: "请提供有效的 bookId（可先查看当前页上下文或用 sql_query 查 ebooks 表获取 id）",
            results: [],
          }),
        };
      }
      const source = open(context, bookId);
      let info = await source.info();
      if (info.indexStatus.state === "pending" || info.indexStatus.state === "failed") {
        await source.ensureIndex?.();
        info = await source.info();
      }
      if (info.indexStatus.state === "failed") {
        return {
          content: JSON.stringify({
            success: false,
            bookId,
            error: info.indexStatus.error || "电子书索引构建失败",
            indexStatus: info.indexStatus,
            results: [],
          }),
        };
      }
      const results = await source.search(query, limit);
      return {
        content: JSON.stringify({
          success: results.length > 0 || info.indexStatus.state === "ready",
          bookId,
          message: `找到 ${results.length} 条相关片段`,
          indexStatus: info.indexStatus,
          results: results.map(item => ({
            chapterIndex: item.chapterIndex,
            chapterTitle: item.chapterTitle,
            href: item.href,
            progress: item.progress,
            snippet: item.snippet,
            score: item.score,
            citation: buildEbookCitationMarkdown({
              bookId,
              chapterIndex: item.chapterIndex,
              chapterTitle: item.chapterTitle,
              previewText: item.snippet,
            }),
          })),
        }),
      };
    },
  },
  {
    name: "read_ebook_chapters",
    risk: "read",
    description:
      "按章节索引范围（从 0 开始）读取指定电子书的正文文本，支持 charOffset / maxChars 分段翻阅长章节。",
    parameters: {
      type: "object",
      properties: {
        bookId: {
          type: "integer",
          description: "目标电子书的数字 ID。",
        },
        startChapter: {
          type: "integer",
          description: "起始章节索引（从 0 开始）。",
        },
        endChapter: {
          type: "integer",
          description: "结束章节索引（从 0 开始，且不小于 startChapter）。",
        },
        charOffset: {
          type: "integer",
          description: "可选，单章读取时的字符偏移量（默认 0），用于续读被截断的长章节。",
        },
        maxChars: {
          type: "integer",
          description: "可选，每章最大返回字符数（默认 12000，上限 32000）。",
        },
      },
      required: ["bookId", "startChapter", "endChapter"],
      additionalProperties: false,
    },
    executor: async (args, context) => {
      const bookId = parsePositiveInt(args.bookId);
      const startChapter = parseNonNegativeInt(args.startChapter);
      const endChapter = parseNonNegativeInt(args.endChapter);
      if (!bookId) {
        return {
          content: JSON.stringify({ success: false, error: "bookId 参数不合法", chapters: [] }),
        };
      }
      if (startChapter === null || endChapter === null || endChapter < startChapter) {
        return {
          content: JSON.stringify({
            success: false,
            error: "startChapter/endChapter 参数不合法",
            chapters: [],
          }),
        };
      }
      const charOffset = parseNonNegativeInt(args.charOffset) ?? 0;
      const maxChars = parseLimit(args.maxChars, 12_000, 32_000);
      const source = open(context, bookId);
      let info = await source.info();
      if (info.indexStatus.state === "pending" || info.indexStatus.state === "failed") {
        await source.ensureIndex?.();
        info = await source.info();
      }
      if (info.indexStatus.state === "failed") {
        return {
          content: JSON.stringify({
            success: false,
            bookId,
            startChapter,
            endChapter,
            chapters: [],
            citations: [],
            error: info.indexStatus.error || "电子书索引构建失败，无法读取章节内容",
            indexStatus: info.indexStatus,
          }),
        };
      }
      const chapters = await source.chapters(startChapter, endChapter, charOffset, maxChars);
      return {
        content: JSON.stringify({
          success: chapters.length > 0,
          bookId,
          startChapter,
          endChapter,
          count: chapters.length,
          chapters,
          citations: chapters.map(ch =>
            buildEbookCitationMarkdown({
              bookId,
              chapterIndex: ch.chapterIndex,
              chapterTitle: ch.chapterTitle,
              previewText: ch.content,
            })
          ),
          indexStatus: info.indexStatus,
          error:
            chapters.length > 0
              ? undefined
              : `未找到第 ${startChapter} 到 ${endChapter} 章的索引内容`,
        }),
      };
    },
  },
  {
    name: "get_ebook_structure",
    risk: "read",
    description:
      "一次性读取指定电子书的书目元信息（书名、作者、出版社、章节数、阅读进度与索引状态）、章节目录与用户书签。默认返回 info 与 outline。",
    parameters: {
      type: "object",
      properties: {
        bookId: {
          type: "integer",
          description: "目标电子书的数字 ID。",
        },
        include: {
          type: "array",
          items: {
            type: "string",
            enum: ["info", "outline", "bookmarks"],
          },
          description: "需要返回的部分，默认 ['info', 'outline']。",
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
        };
      }
      const sections = structureSections(args.include);
      const source = open(context, bookId);

      const payload: Record<string, unknown> = { success: true, bookId };

      if (sections.includes("info") || sections.includes("outline")) {
        let info = await source.info();
        if (info.indexStatus.state === "pending") {
          await source.ensureIndex?.();
          info = await source.info();
        }
        if (sections.includes("info")) {
          payload.info = info;
        }
        if (sections.includes("outline")) {
          payload.outline = await source.outline();
        }
        if (info.indexStatus.state === "failed") {
          payload.success = false;
          payload.error = info.indexStatus.error || "电子书索引构建失败";
        }
      }

      if (sections.includes("bookmarks")) {
        const bookmarks = await source.bookmarks();
        payload.bookmarks = bookmarks.map(bm => ({
          id: bm.id,
          bookId: bm.bookId,
          chapterIndex: bm.spineIndex,
          chapterTitle: bm.chapterTitle,
          cfi: bm.cfi,
          excerpt: bm.excerpt,
          progress: bm.progress,
        }));
      }

      return { content: JSON.stringify(payload) };
    },
  },
  {
    name: "get_ebook_annotations",
    risk: "read",
    description:
      "获取指定电子书的用户标注（高亮、下划线、波浪线、删除线与批注），支持按颜色和是否含批注筛选。",
    parameters: {
      type: "object",
      properties: {
        bookId: {
          type: "integer",
          description: "目标电子书的数字 ID。",
        },
        color: {
          type: "string",
          description: "可选，按颜色筛选（yellow、blue、green、red、purple）。",
        },
        hasNote: {
          type: "boolean",
          description: "可选，true 仅返回含批注条目，false 仅返回无批注条目。",
        },
        limit: {
          type: "integer",
          description: "返回条数，默认 30，最大 100。",
        },
      },
      required: ["bookId"],
      additionalProperties: false,
    },
    executor: async (args, context) => {
      const bookId = parsePositiveInt(args.bookId);
      if (!bookId) {
        return {
          content: JSON.stringify({ success: false, error: "bookId 参数不合法", annotations: [] }),
        };
      }
      const limit = parseLimit(args.limit, 30, 100);
      const colorFilter = typeof args.color === "string" ? args.color.trim().toLowerCase() : "";
      const hasNoteFilter = typeof args.hasNote === "boolean" ? args.hasNote : null;
      const all = await open(context, bookId).annotations();
      const filtered = all.filter(item => {
        if (colorFilter && (item.color ?? "").toLowerCase() !== colorFilter) return false;
        const hasNote = item.notes.some(n => noteText(n.note).length > 0);
        if (hasNoteFilter === true && !hasNote) return false;
        if (hasNoteFilter === false && hasNote) return false;
        return true;
      });
      return {
        content: JSON.stringify({
          success: true,
          bookId,
          total: filtered.length,
          annotations: filtered.slice(0, limit).map(annotationToPayload),
        }),
      };
    },
  },
];
