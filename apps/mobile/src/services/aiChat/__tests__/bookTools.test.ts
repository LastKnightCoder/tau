import { Blob as NodeBlob, File as NodeFile } from "node:buffer";
import { ZipWriter, Uint8ArrayReader, Uint8ArrayWriter } from "@zip.js/zip.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Role, type BookChatSource } from "@tau/shared/chat-core";
import { setActiveDatabase } from "../../database-runtime";
import { hostToolsFor } from "../hostTools";

const invoke = vi.hoisted(() =>
  vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>()
);
vi.mock("@tauri-apps/api/core", async original => ({ ...(await original<object>()), invoke }));

const encode = (value: string) => new TextEncoder().encode(value);
function pdf() {
  const stream = "BT /F1 14 Tf 32 380 Td (A searchable passage) Tj ET";
  return encode(`%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R/Outlines 7 0 R>>endobj
2 0 obj<</Type/Pages/Count 2/Kids[3 0 R 4 0 R]>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 480]>>endobj
4 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 480]/Resources<</Font<</F1 5 0 R>>>>/Contents 6 0 R>>endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
6 0 obj<</Length ${stream.length}>>stream
${stream}
endstream
endobj
7 0 obj<</Type/Outlines/First 8 0 R/Last 8 0 R/Count 1>>endobj
8 0 obj<</Title(Chapter)/Parent 7 0 R/Dest[4 0 R /Fit]>>endobj
trailer<</Root 1 0 R>>
%%EOF`);
}

async function epub() {
  const archive = new ZipWriter(new Uint8ArrayWriter(), { level: 0, useWebWorkers: false });
  const files = {
    mimetype: "application/epub+zip",
    "META-INF/container.xml":
      '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    "package.opf": `<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
      <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>教材</dc:title><dc:language>zh</dc:language></metadata>
      <manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
        <item id="c1" href="one.xhtml" media-type="application/xhtml+xml"/>
        <item id="c2" href="two.xhtml" media-type="application/xhtml+xml"/></manifest>
      <spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>`,
    "nav.xhtml":
      '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol><li><a href="one.xhtml">开篇</a></li><li><a href="two.xhtml">结语</a></li></ol></nav></body></html>',
    "one.xhtml":
      '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>开始阅读</p><script>不应进入正文</script><p>第一个例子</p></body></html>',
    "two.xhtml": '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>最后的例子</p></body></html>',
  };
  for (const [name, body] of Object.entries(files))
    await archive.add(name, new Uint8ArrayReader(encode(body)));
  return archive.close();
}

let reading: BookChatSource | undefined;
const tools = hostToolsFor("library", undefined, () => [
  { role: Role.User, content: [{ type: "text", text: "阅读", reading }] },
]);
async function run(name: string, input: Record<string, unknown>) {
  const tool = tools.find(item => item.name === name);
  if (!tool) throw new Error(name);
  const result = await tool.execute(input, {
    session: { databaseName: "library", sessionId: "s" },
    runId: "r",
    toolCallId: "call",
    operationId: "op",
    executionId: "e",
    signal: new AbortController().signal,
  });
  return JSON.parse(result.content);
}

let pending = false;
beforeEach(() => {
  reading = undefined;
  pending = false;
  vi.stubGlobal("Worker", undefined);
  vi.stubGlobal("File", NodeFile);
  vi.stubGlobal("Blob", NodeBlob);
  setActiveDatabase("library");
  invoke.mockImplementation(async (command, args) => {
    const payload = args?.payload as { kind: string; id: number } | undefined;
    const isPdf = payload?.kind === "pdf";
    if (command === "database_generation") return "gen";
    if (command === "ebook_get")
      return {
        ...payload,
        createTime: 42,
        updateTime: 99,
        filePending: pending,
        fileName: isPdf ? "a.pdf" : "a.epub",
        format: isPdf ? "pdf" : "epub",
      };
    if (command === "ebook_read_file_bytes") {
      if (pending) throw new Error("RESOURCE_PENDING");
      const bytes = isPdf ? pdf() : await epub();
      return bytes.buffer;
    }
    if (command === "ebook_bookmarks_list")
      return [{ id: 3, bookId: 7, chapterTitle: "书签", pageNum: 1, spineIndex: 0 }];
    if (command === "ebook_annotations_list")
      return [
        {
          id: 1,
          bookId: 7,
          spineIndex: 0,
          pageNum: 1,
          chapterTitle: "开篇",
          quoteText: "片段",
          color: "yellow",
          notes: JSON.stringify([{ note: [{ children: [{ text: "想法" }] }] }]),
        },
        {
          id: 2,
          bookId: 7,
          spineIndex: 1,
          pageNum: 0,
          quoteText: "旁注",
          color: "yellow",
          notes: "[]",
        },
      ];
    throw new Error(command);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  setActiveDatabase("");
  invoke.mockReset();
});

it("PDF 搜索、目录、书签与正文引用都指向同一张实际页面", async () => {
  const args = { pdfId: 7 };
  const hit = await run("search_pdf", { ...args, query: "passage" });
  expect(hit).toMatchObject({
    success: true,
    results: [{ pageNumber: 2, citation: expect.stringContaining("page=2") }],
  });
  const result = await run("read_pdf_pages", { ...args, startPage: 2, endPage: 2 });
  expect(result.pages).toMatchObject([
    { content: expect.stringContaining("searchable passage"), pageNumber: 2 },
  ]);
  expect(
    await run("get_pdf_structure", { ...args, include: ["info", "outline", "bookmarks"] })
  ).toMatchObject({
    info: { pageCount: 2 },
    outline: [{ title: "Chapter", pageNumber: 2 }],
    bookmarks: [{ pageNumber: 2 }],
  });
});
it("EPUB 以书脊序号定位，长章续读不丢字且跳过脚本", async () => {
  const args = { bookId: 7 };
  const range = { ...args, startChapter: 0, endChapter: 0 };
  const first = await run("read_ebook_chapters", { ...range, maxChars: 4 });
  expect(first).toMatchObject({
    chapters: [{ chapterIndex: 0, chapterTitle: "开篇", content: "开始阅读", truncated: true }],
  });
  const rest = await run("read_ebook_chapters", { ...range, charOffset: 4 });
  expect(rest.chapters[0].content.trim()).toBe("第一个例子");
  expect(await run("search_ebook", { ...args, query: "最后" })).toMatchObject({
    results: [
      {
        chapterIndex: 1,
        chapterTitle: "结语",
        citation: expect.stringContaining("chapterIndex=1"),
      },
    ],
  });
  expect(await run("get_ebook_structure", args)).toMatchObject({
    info: { chapterCount: 2 },
    outline: [
      { index: 0, title: "开篇" },
      { index: 1, title: "结语" },
    ],
  });
});
it("原件尚未下载时仍能读取书签与筛选批注，读取正文明确失败", async () => {
  pending = true;
  const filters = { color: "Yellow", hasNote: true };
  expect(await run("get_pdf_annotations", { pdfId: 7, ...filters })).toMatchObject({
    annotations: [{ pageNumber: 2, snippet: "片段" }],
  });
  expect(await run("get_ebook_annotations", { bookId: 7, ...filters })).toMatchObject({
    annotations: [{ chapterIndex: 0, noteText: "想法" }],
  });
  expect(await run("get_ebook_structure", { bookId: 7, include: ["bookmarks"] })).toMatchObject({
    bookmarks: [{ chapterIndex: 0 }],
  });
  expect(await run("read_pdf_pages", { pdfId: 7, startPage: 1, endPage: 3 })).toMatchObject({
    success: false,
  });
  expect(invoke.mock.calls.some(([name]) => name === "ebook_read_file_bytes")).toBe(false);
});
it("资料库切换或原书被同号文件替代时不返回新书批注", async () => {
  reading = { kind: "pdf", id: 7, bookCreatedAt: 1, label: "旧书", context: "" };
  expect(await run("get_pdf_annotations", { pdfId: 7 })).toMatchObject({ success: false });
  setActiveDatabase("other");
  expect(await run("get_ebook_annotations", { bookId: 7 })).toMatchObject({ success: false });
});
