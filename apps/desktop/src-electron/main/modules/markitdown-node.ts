/**
 * Node 原生文档转 Markdown 转换器
 *
 * 基于 @firecrawl/anydoc（Rust 实现，NAPI 绑定，输出 GitHub Flavored Markdown）：
 * - Word（doc/docx）/PPT（ppt/pptx 等）/Excel（xls/xlsx 等）/ODF/RTF/EPUB/PDF/CSV
 * - HTML：turndown
 * - 纯文本/TSV/JSON/XML 等：直接读取（TSV 转 Markdown 表格）
 */

import { promises as fs } from "fs";
import path from "path";
import { markdownExtensions } from "../../../shared/attachment-format";
import { inspectAttachment } from "../services/library-storage/attachment-inspection";
import { convertPdfToMarkdown, type PdfConversionOptions } from "./pdf-conversion";
import TurndownService from "turndown";
import type { PiSingleShotRequest } from "@/types/pi-llm";
import type { LlmRef } from "./llm-usage-slot";
import { type Format, toMarkdown, toMarkdownBytes } from "@firecrawl/anydoc";
import { buildTranscriptionOutputLanguageRule } from "@/constants/prompts/transcription-optimization";

export interface ConvertFileResult {
  success: boolean;
  textContent: string | null;
  title: string | null;
  filePath: string;
  error: string | null;
}

export interface TranscriptionSegment {
  text: string;
  start: number; // 毫秒
  end: number; // 毫秒
}

export type { LlmRef } from "./llm-usage-slot";

/** 主进程单发（pi-ai-runtime.complete）：注入而非直接 import，保持本文件无 Electron 依赖 */
export type LlmComplete = (
  request: Omit<PiSingleShotRequest, "requestId">
) => Promise<{ ok: boolean; text: string; error?: string }>;

const turndownService = new TurndownService({
  headingStyle: "atx",
  codeBlockStyle: "fenced",
});

/** 纯文本类扩展名（直接读取，不做转换；CSV 交给 anydoc） */
const PLAIN_TEXT_EXTENSIONS = [
  ".txt",
  ...markdownExtensions.map(ext => `.${ext}`),
  ".tsv",
  ".json",
  ".xml",
  ".yml",
  ".yaml",
  ".log",
];

/** anydoc 支持的扩展名（含旧版二进制格式 .doc/.ppt/.xls） */
const ANYDOC_EXTENSIONS = [
  ".doc",
  ".docx",
  ".ppt",
  ".pps",
  ".pot",
  ".pptx",
  ".ppsx",
  ".xls",
  ".xlsx",
  ".xlsb",
  ".odt",
  ".ods",
  ".odp",
  ".rtf",
  ".epub",
  ".pdf",
  ".csv",
];

/** anydoc 错误码（error.code）对应的用户可读提示，保留原始细节便于排查 */
function describeAnydocError(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: string } | null)?.code;
  const summary =
    {
      unsupported: "不支持的文件类型",
      needsOcr: "PDF 为扫描版或纯图片页面，无法提取文本",
      malformed: "文档已损坏或格式无效",
      encrypted: "文档已加密，无法解析",
      resourceLimit: "文档过大或嵌套超限，转换中止",
      missingPart: "文档缺少必要内容，无法完整转换",
      io: "读取文档失败",
    }[code ?? ""] ?? detail;
  if (summary === detail || !detail) {
    return summary;
  }
  return `${summary}（${detail}）`;
}

function stripHtmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<\/(p|div|h[1-6]|li|tr|table)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractTitleFromMarkdown(markdown: string, fallback: string): string | null {
  const headingMatch = markdown.match(/^#\s+(.+)$/m);
  if (headingMatch) {
    return headingMatch[1].trim().slice(0, 100);
  }
  const firstLine = markdown
    .split("\n")
    .map(line => line.trim())
    .find(line => line.length > 0);
  if (firstLine) {
    return firstLine.slice(0, 100);
  }
  return fallback || null;
}

/**
 * 将普通文档转换为 Markdown
 */
export async function convertDocumentToMarkdown(
  filePath: string,
  fileName = filePath,
  options: PdfConversionOptions = {}
): Promise<ConvertFileResult> {
  const { name: baseName, ext: extension } = path.parse(fileName);
  let ext = extension.toLowerCase();
  const fail = (error: unknown): ConvertFileResult => ({
    success: false,
    textContent: null,
    title: null,
    filePath,
    error: error instanceof Error ? error.message : String(error),
  });

  try {
    const format = await inspectAttachment(filePath, fileName);
    if (format.extension) ext = "." + format.extension;
    if (format.status === "blocked") return fail("无法转换此类文件");
    if (
      !ANYDOC_EXTENSIONS.includes(ext) &&
      !PLAIN_TEXT_EXTENSIONS.includes(ext) &&
      ![".html", ".htm"].includes(ext)
    )
      return fail(`不支持的文件类型: ${ext}`);
    if (format.status !== "matched") {
      if ([".docx", ".xlsx", ".pptx"].includes(ext))
        return fail(`文档已损坏或格式无效（无法核对 ${ext} 的 zip 容器）`);
      return fail(`文件内容与格式不符或无法识别: ${ext}`);
    }

    let markdown = "";
    if (format.encoding) {
      // 头部检查只覆盖前 4 KiB，全文仍须严格解码，避免将二进制乱码写进索引。
      const content = new TextDecoder(format.encoding, { fatal: true }).decode(
        await fs.readFile(filePath)
      );
      if (content.includes("\0")) return fail("文件包含二进制数据，无法作为文本转换");
      if (ext === ".csv") {
        markdown = await toMarkdownBytes(Buffer.from(content), "csv" as Format.csv);
      } else if (ext === ".html" || ext === ".htm") {
        try {
          markdown = turndownService.turndown(content);
        } catch {
          markdown = stripHtmlToText(content);
        }
      } else if (ext === ".rtf") {
        markdown = await toMarkdown(filePath);
      } else if (ext === ".tsv") {
        // TSV 转为 Markdown 表格（首行视为表头）
        const lines = content.split(/\r?\n/).filter(line => line.trim());
        if (lines.length > 0) {
          const rows = lines.map(line => line.split("\t"));
          const [header, ...dataRows] = rows;
          const escapeCell = (cell: string) => cell.replace(/\|/g, "\\|");
          markdown = [
            `| ${header.map(escapeCell).join(" | ")} |`,
            `| ${header.map(() => "---").join(" | ")} |`,
            ...dataRows.map(row => `| ${row.map(escapeCell).join(" | ")} |`),
          ].join("\n");
        }
      } else {
        markdown = content;
      }
    } else if (ext === ".pdf") {
      markdown = await convertPdfToMarkdown(filePath, options);
    } else {
      markdown = await toMarkdown(filePath);
    }

    const trimmed = markdown.trim();
    if (!trimmed) {
      return fail("文档内容为空或无法提取文本");
    }
    // Markdown 首行的缩进可能是代码块的一部分。
    if (!markdownExtensions.includes(format.extension)) markdown = trimmed;

    return {
      success: true,
      textContent: markdown,
      title: extractTitleFromMarkdown(markdown, baseName),
      filePath,
      error: null,
    };
  } catch (error) {
    if (ANYDOC_EXTENSIONS.includes(ext)) {
      return fail(describeAnydocError(error));
    }
    return fail(error);
  }
}

// ==================== LLM 转录优化（原 Python transcription_optimizer） ====================

const OPTIMIZATION_SYSTEM_PROMPT = `## 角色设定
你是一位专业的音视频转录整理专家，擅长将语音识别的原始文本整理成结构清晰、可读性强的 Markdown 文档。

## 任务说明
你将收到一段语音识别的转录文本。你需要将其整理为格式规范的 Markdown 文档。

## 整理原则

1. **段落划分**：根据语义和话题将内容分成合适的段落
2. **标点添加**：添加合适的标点符号使文本自然流畅
3. **清理冗余**：删除无意义的语气词（嗯、啊、那个等）和重复词
4. **修复错误**：修复明显的语音识别错误
5. **格式优化**：可以使用 Markdown 标题、列表等格式增强可读性

## 输出要求

1. 直接输出整理后的 Markdown 文本
2. 不要添加任何解释或说明
3. 保持原文意思，除按输出语言要求忠实翻译外，不要改写、扩写或润色`;

export async function optimizeTranscriptionWithLLM(options: {
  segments: TranscriptionSegment[];
  language?: string;
  outputLocale: string | null;
  llm: LlmRef;
  feature: string;
  complete: LlmComplete;
}): Promise<string> {
  const joined = options.segments.map(segment => segment.text).join("\n");
  const outputLanguageRule = buildTranscriptionOutputLanguageRule(options.outputLocale);
  const result = await options.complete({
    providerId: options.llm.providerId,
    modelId: options.llm.modelId,
    system: `${OPTIMIZATION_SYSTEM_PROMPT}\n4. ${outputLanguageRule}`,
    messages: [
      {
        role: "user",
        content: `原始语言: ${options.language || "zh"}\n\n转录文本:\n${joined}\n\n输出语言要求：${outputLanguageRule}`,
      },
    ],
    source: { feature: options.feature },
  });
  if (!result.ok) throw new Error(result.error ?? "模型请求失败");
  if (!result.text) throw new Error("LLM 返回内容为空");
  return result.text;
}
