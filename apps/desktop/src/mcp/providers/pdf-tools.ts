import {
  getPdfAnnotations,
  getPdfBookmarks,
  getPdfDocumentInfo,
  getPdfOutline,
  getPdfPageRangeContent,
  searchPdfContent,
} from "@/commands";
import { bindDatabaseCommands } from "@/services/command-context";
import useSettingStore from "@/stores/useSettingStore";
import {
  PDF_ACTION_TYPE,
  type PdfAnnotation,
  type PdfAnnotationContext,
  type PdfBookmark,
  type ToolDefinition,
  type ToolExecutionContext,
} from "@/types";
import { createPdfReadTools } from "@tau/shared/src/book-tools/pdf";
import type { MCPProviderDefinition } from "./types";

const resolveDatabaseName = (context?: ToolExecutionContext): string =>
  context?.databaseName || useSettingStore.getState().setting.database.active;

const annotationToContext = (annotation: PdfAnnotation): PdfAnnotationContext => ({
  id: annotation.id,
  pdfId: annotation.pdfId,
  pageNumber: (annotation.annotation.pageIndex ?? annotation.areaData?.pageIndex ?? 0) + 1,
  type: annotation.type || "text-markup",
  color: annotation.color,
  snippet: annotation.annotation.contents || "",
  notes: annotation.notes || [],
  areaData: annotation.areaData,
});

const bookmarkPageNumber = (bookmark: PdfBookmark): number | null => {
  const target = bookmark.bookmark.target;
  if (!target) return null;
  if (target.type === "destination") return (target.destination?.pageIndex ?? 0) + 1;
  if (target.type === "action") {
    const action = target.action;
    if (
      (action.type === PDF_ACTION_TYPE.Goto || action.type === PDF_ACTION_TYPE.RemoteGoto) &&
      "destination" in action &&
      action.destination
    ) {
      return (action.destination.pageIndex ?? 0) + 1;
    }
  }
  return null;
};

const createTools = (): ToolDefinition[] =>
  createPdfReadTools<ToolExecutionContext | undefined>((context, pdfId) => {
    const mainDbName = resolveDatabaseName(context);
    const records = bindDatabaseCommands({ getPdfBookmarks, getPdfAnnotations }, context);
    return {
      info: () => getPdfDocumentInfo({ pdfId, mainDbName }),
      search: (query, limit) => searchPdfContent({ pdfId, mainDbName, query, limit }),
      pages: (startPage, endPage) =>
        getPdfPageRangeContent({ pdfId, mainDbName, startPage, endPage }),
      outline: () => getPdfOutline({ pdfId, mainDbName }),
      bookmarks: async () => {
        const bookmarks = await records.getPdfBookmarks(pdfId);
        return bookmarks.map(bookmark => ({
          id: bookmark.id,
          pdfId: bookmark.pdfId,
          title: bookmark.bookmark.title || "未命名书签",
          pageNumber: bookmarkPageNumber(bookmark),
        }));
      },
      annotations: async () => (await records.getPdfAnnotations(pdfId)).map(annotationToContext),
    };
  });

export const pdfToolsProvider: MCPProviderDefinition = {
  id: "pdf-tools",
  name: "PDF 文档工具",
  description: "检索 PDF 原文、按页读取内容，以及查看文档结构、目录、书签与用户标注。",
  defaultEnabled: true,
  tools: createTools,
};
