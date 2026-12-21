import { toMarkdown } from "@firecrawl/anydoc";
import { extractPdfInWorker } from "./pdf-extract-client";
import {
  suspectPdfText,
  type PdfExtractProgress,
  type PdfPageExtraction,
} from "./pdf-extract-protocol";
import { ocrRelay } from "../services/ocr";

export interface PdfConversionOptions {
  check?: () => void;
  onPdfProgress?: (progress: PdfExtractProgress) => void;
}

function pageMap(text: string, starts: string[]) {
  return text + "\n\n<!--tau-pdf-pages:" + starts.join(",") + "-->";
}

// 只有每页开头都能依次对应到 Markdown 时才保留精确定位，否则继续用片段搜索。
function mapStructuredText(markdown: string, pages: PdfPageExtraction[]) {
  const lines = markdown.split("\n");
  const normalize = (value: string) => value.replace(/[^\p{L}\p{N}]/gu, "");
  const clean = lines.map(normalize);
  const starts: string[] = [];
  let cursor = 0;
  for (const page of pages) {
    if (!page.content) continue;
    const first = page.content.split("\n").map(normalize).find(Boolean)?.slice(0, 24);
    if (!first) return markdown;
    while (cursor < clean.length && !clean[cursor].startsWith(first)) cursor++;
    if (cursor === clean.length) return markdown;
    starts.push(cursor + 1 + "=" + page.pageNumber);
    cursor++;
  }
  return starts.length ? pageMap(markdown, starts) : markdown;
}

function joinPages(pages: PdfPageExtraction[]) {
  const parts: string[] = [];
  const map: string[] = [];
  let line = 1;
  for (const page of pages) {
    if (!page.content.trim()) continue;
    map.push(line + "=" + page.pageNumber);
    parts.push(page.content);
    line += page.content.split("\n").length + 1;
  }
  if (!parts.length) throw new Error("PDF 中未提取到文字，请检查文件或文字识别设置");
  // 映射与 Markdown 一起入库，避免跨设备同步或重新转换后引用另一份正文。
  return pageMap(parts.join("\n\n"), map);
}

export async function convertPdfToMarkdown(filePath: string, options: PdfConversionOptions) {
  let pages: number[] = [];
  let structured = "";
  try {
    const markdown = (await toMarkdown(filePath)).trim();
    if (markdown && !suspectPdfText(markdown)) {
      if (!ocrRelay.connected) return markdown;
      structured = markdown;
    }
  } catch (error) {
    const detail = error as { code?: string; pages?: number[] };
    if (detail.code === "needsOcr" && Array.isArray(detail.pages)) pages = detail.pages;
    else if (!["malformed", "unsupported", "missingPart"].includes(detail.code ?? "")) throw error;
  }
  let recognizing = false;
  let result;
  try {
    result = await extractPdfInWorker(filePath, options.onPdfProgress, undefined, {
      pages,
      check: options.check,
      structured: !!structured,
      onRecognitionStart: () => {
        recognizing = true;
      },
    });
  } catch (error) {
    // 页码定位失败不应丢掉已转换的正文，识别失败则不能交付缺页结果。
    if (!structured || recognizing) throw error;
    options.check?.();
    return structured;
  }
  if (structured && !result.pages.some(page => page.recognized))
    return mapStructuredText(structured, result.pages);
  return joinPages(result.pages);
}
