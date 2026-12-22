import { beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "fs";
import os from "os";
import path from "path";

// 难以用真实文件构造 encrypted/needsOcr 等失败场景，此处 mock anydoc
// 真实转换见 markitdown-node.test.ts
vi.mock("@firecrawl/anydoc", () => ({
  toMarkdown: vi.fn(),
}));

vi.mock("../pdf-extract-client", () => ({ extractPdfInWorker: vi.fn() }));
vi.mock("../../services/ocr", () => ({ ocrRelay: { connected: true } }));

import { extractPdfInWorker } from "../pdf-extract-client";
import { toMarkdown } from "@firecrawl/anydoc";
import { convertDocumentToMarkdown } from "../markitdown-node";
import { must } from "../../test-support";

const mockedToMarkdown = vi.mocked(toMarkdown);

let tempDir: string;

beforeEach(async () => {
  vi.clearAllMocks();
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "markitdown-node-errors-"));
});

describe("convertDocumentToMarkdown：anydoc 错误码映射", () => {
  it("补页码失败仍能保留正文，但识别失败不能把不完整的 PDF 当作成功", async () => {
    const filePath = path.join(tempDir, "text.pdf");
    await fs.writeFile(filePath, "%PDF-1.7\n");
    mockedToMarkdown.mockResolvedValue("可读正文");
    vi.mocked(extractPdfInWorker)
      .mockRejectedValueOnce(new Error("无法读取目录"))
      .mockImplementationOnce(async (_path, _progress, _password, conversion) => {
        must(conversion).onRecognitionStart();
        throw new Error("扫描页识别失败");
      });
    const readable = await convertDocumentToMarkdown(filePath);
    expect(readable.textContent).toBe("可读正文");
    const incomplete = await convertDocumentToMarkdown(filePath);
    expect(incomplete.success).toBe(false);
    expect(incomplete.textContent).toBeNull();
  });

  it.each([
    ["encrypted", "文档已加密，无法解析"],
    ["needsOcr", "PDF 为扫描版或纯图片页面，无法提取文本"],
    ["resourceLimit", "文档过大或嵌套超限，转换中止"],
    ["missingPart", "文档缺少必要内容，无法完整转换"],
    ["io", "读取文档失败"],
  ])("%s 映射为中文提示并保留原始细节", async (code, summary) => {
    // PDF 缺少必要内容时会先回退到 PDFium，用 RTF 验证通用错误映射。
    const useRtf = code === "missingPart";
    const filePath = path.join(tempDir, useRtf ? "test.rtf" : "test.pdf");
    await fs.writeFile(filePath, useRtf ? "{\\rtf1 test}" : "%PDF-1.7\n");
    mockedToMarkdown.mockRejectedValue(
      Object.assign(new Error(`${code} detail: some part`), { code })
    );

    const result = await convertDocumentToMarkdown(filePath);

    expect(result.success).toBe(false);
    expect(result.error).toContain(must(summary, "summary"));
    expect(result.error).toContain("some part");
  });

  it("无错误码的异常透传原始 message", async () => {
    const filePath = path.join(tempDir, "test.pdf");
    await fs.writeFile(filePath, Buffer.from("%PDF-1.7\n"));
    mockedToMarkdown.mockRejectedValue(new Error("unexpected failure"));

    const result = await convertDocumentToMarkdown(filePath);

    expect(result.success).toBe(false);
    expect(result.error).toBe("unexpected failure");
  });
});
