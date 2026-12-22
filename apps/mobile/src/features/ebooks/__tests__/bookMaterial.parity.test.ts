import { ReaderRequest } from "../reader/request";
import { captureContentWriteContext } from "../../../services/content-write-context";
import { ebooksT } from "../i18n";
import { mobileLocaleSource } from "../../../services/i18n";
import { importBookFromBytes } from "../importBookFile";
import { pageSelectionRange } from "@tau/shared/pdf-selection";
import { DocumentIntent } from "../documentIntent";
import { quickBookAiNotePatch } from "../ebookAi";
import type { BookAnnotationRecord } from "../../../services/ebooks";
import {
  nativeOverlayKeys,
  reconcilePdfRows,
  buildMobileAnnotationBundle,
  createPdfMarkup,
  stylePdfMarkup,
} from "../reader/pdfAnnotationAdapter";
import { annotationExcerpt, buildBookExcerptNodes } from "../bookExcerpt";
import { expect, it, vi } from "vitest";
import "../../../services/editorKit";
import { standardReplicaCodecs } from "@tau/collaboration/replication";
import { sqlValue } from "@tau/db-schema/replication";
import { resolveBookReference } from "@tau/epub-engine/reference";
import { saveBookAnnotations, createBookRelatedDoc } from "../../../services/ebooks";
import {
  bookMetaPatch,
  textNotePatch,
  formatBookAnnotationsMarkdown,
  editableNoteText,
  parseAnnotationNotes,
  updateTextNote,
} from "../model";

const transport = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args: unknown) => Promise<unknown>>().mockResolvedValue([]),
}));
vi.mock("@tauri-apps/api/core", () => transport);
vi.mock("../../../utils/perf", () => ({ logPerf: vi.fn() }));

function payloadFor<T>(name: string): T {
  const call = [...transport.invoke.mock.calls].reverse().find(([command]) => command === name);
  if (!call) throw new Error("Missing IPC " + name);
  return (call[1] as { payload: T }).payload;
}

it("文字批注经实际写入口满足复制契约，追加和清空单条笔记保留其余富文本", async () => {
  const rich = {
    id: "rich",
    createTime: 42,
    updateTime: 51,
    note: [
      {
        type: "paragraph",
        children: [
          { type: "formatted", text: "one", bold: true },
          { type: "formatted", text: "two" },
        ],
      },
    ],
  };
  const persist = async (notes: string) => {
    await saveBookAnnotations([
      { kind: "pdf", bookId: 5, origin: { createdAt: 1, updatedAt: 1, parseOptions: null }, notes },
    ]);
    const [{ notes: raw }] = payloadFor<Array<{ notes: string }>>("ebook_annotation_upsert");
    const normalize = standardReplicaCodecs["inline-notes@1"].normalizeSql;
    if (!normalize) throw new Error("Missing inline notes codec");
    normalize([sqlValue(raw)]);
    return JSON.parse(raw);
  };
  const initial = await persist(updateTextNote(JSON.stringify([rich]), "user", "line 1\nline 2"));
  expect(editableNoteText(initial[0])).toBeNull();
  expect(editableNoteText(initial[1])).toBe("line 1\nline 2");
  const edited = await persist(updateTextNote(JSON.stringify(initial), "user", "updated"));
  const codec = standardReplicaCodecs["inline-notes@1"];
  const branch = (entry: unknown) =>
    codec.fromSql([sqlValue(JSON.stringify([entry]))], undefined, {
      actor: "local",
      event: "save",
      clock: "1",
      sequence: "1",
    });
  const merged = codec.merge(branch(edited[0]), branch(edited[1]));
  const material = codec.toSql(merged)[0];
  if (material.kind !== "text") throw new Error("Missing notes");
  expect(JSON.parse(material.value)).toEqual(expect.arrayContaining(edited));
  expect(edited[0]).toEqual(initial[0]);
  expect(edited[1].createTime).toEqual(initial[1].createTime);
  expect(editableNoteText(edited[1])).toBe("updated");
  const appended = await persist(updateTextNote(JSON.stringify(edited), "ai", "explanation"));
  expect(appended.slice(0, 2)).toEqual(edited);
  expect(await persist(updateTextNote(JSON.stringify(appended), "user", ""))).toEqual([
    initial[0],
    appended[2],
  ]);
});

it("问 AI 的回复存为独立批注后，标题、强调和公式经过复制仍是富文本", async () => {
  const answer = "## 证明\n\n**结论**\n\n$$\nx^2\n$$";
  const notePatch = quickBookAiNotePatch(17, "explain", answer);
  await saveBookAnnotations([
    {
      kind: "ebook",
      bookId: 1,
      id: 42,
      origin: { createdAt: 1, updatedAt: 1, parseOptions: null },
      notePatch,
    },
  ]);
  const [{ notePatch: saved }] =
    payloadFor<Array<{ notePatch: { replacement: unknown } }>>("ebook_annotation_upsert");
  const codec = standardReplicaCodecs["inline-notes@1"];
  const encoded = codec.fromSql([sqlValue(JSON.stringify([saved.replacement]))], undefined, {
    actor: "phone",
    event: "save",
    clock: "1",
    sequence: "1",
  });
  const material = codec.toSql(encoded)[0];
  if (material.kind !== "text") throw new Error("Missing notes");
  const [entry] = parseAnnotationNotes(material.value);
  expect(editableNoteText(entry)).toBeNull();
  expect(entry.note).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: "header", level: 2 }),
      expect.objectContaining({
        children: [expect.objectContaining({ text: "结论", bold: true })],
      }),
      expect.objectContaining({ type: "block-math", tex: "x^2" }),
    ])
  );
});

it("关联文章的摘录携带可解析的引用和正文契约", async () => {
  await createBookRelatedDoc({
    kind: "ebook",
    bookId: 4,
    docKind: "article",
    title: "Book",
    initialContent: buildBookExcerptNodes(
      { kind: "ebook", id: 4, createTime: 83, contentHash: "source" },
      { quote: "Excerpt", label: "Book", chapterIndex: 1 }
    ),
  });
  const { initialContent, contracts, wordCount } = payloadFor<{
    initialContent: Array<{
      tauContract: string;
      children: Array<{ type: string; tauContract: string }>;
    }>;
    contracts: Record<string, unknown>;
    wordCount: number;
  }>("ebook_create_related_doc");
  const chip = initialContent
    .flatMap(element => element.children)
    .find(node => node.type === "ebook-ref");
  if (!chip) throw new Error("Missing ebook citation");
  expect(contracts[initialContent[1].tauContract]).toMatchObject({ type: "paragraph" });
  expect(contracts[chip.tauContract]).toMatchObject({ type: "ebook-ref" });
  expect(chip).toMatchObject({ bookCreatedAt: 83, bookHash: "source" });
  expect(wordCount).toBeGreaterThan(0);
});

it("另一端重分配本地整数后只接受唯一匹配的原书", () => {
  const books = [
    { id: 11, createTime: 100, contentHash: "other" },
    { id: 27, sourceId: "library", createTime: 100, contentHash: "original" },
  ];
  const source = { bookCreatedAt: 100, bookHash: "original" };
  expect(resolveBookReference(books, source)?.id).toBe(27);
  expect(
    resolveBookReference(books, { ...source, databaseName: "renamed", librarySourceId: "library" })
      ?.id
  ).toBe(27);
  expect(resolveBookReference(books, { ...source, librarySourceId: "other" })).toBeUndefined();
  expect(resolveBookReference(books, { bookCreatedAt: 100 })).toBeUndefined();
  expect(resolveBookReference(books.slice(0, 1), source)).toBeUndefined();
});

it("桌面划线改样式并重建图层后保留原生对象、页码、斜向选区和透明度", () => {
  const quad = {
    upperLeft: { x: 12, y: 25 },
    upperRight: { x: 43, y: 24 },
    lowerLeft: { x: 12, y: 35 },
    lowerRight: { x: 43, y: 34 },
  };
  const stored = {
    id: "object",
    pageIndex: 2,
    type: 9,
    quadPoints: [quad],
    opacity: 0.42,
    blendMode: 3,
    nativeSourceKey: "native-v2:2:nm:original",
  };
  const record: BookAnnotationRecord = {
    kind: "pdf",
    bookId: 5,
    rowType: "text",
    id: 7,
    createTime: 12,
    updateTime: 13,
    cfi: "",
    spineIndex: 2,
    chapterTitle: "",
    pageNum: 2,
    progress: 0,
    quoteText: "quote",
    quoteContext: "{}",
    color: "yellow",
    style: "highlight",
    notes: "[]",
    annotationPayload: JSON.stringify(stored),
    annotationKey: "replicated",
    areaData: null,
  };
  const pages = [
    {
      ref: { kind: "objectNumber" as const, objectNumber: 65 },
      index: 2,
      size: { width: 300, height: 500 },
    },
  ];
  const restore = (row: BookAnnotationRecord) =>
    buildMobileAnnotationBundle([row], pages).items[0].data;
  expect(restore(record)).toMatchObject({ nm: "object", blendMode: "overlay", quadPoints: [quad] });
  const custom = { ...record, annotationPayload: JSON.stringify({ ...stored, color: "#102938" }) };
  const styled = stylePdfMarkup(custom, undefined, "strikeout");
  if (!styled) throw new Error("Missing style");
  expect(JSON.parse(styled)).toMatchObject({
    color: "#102938",
  });
  expect(
    nativeOverlayKeys({
      ...record,
      rowType: "area",
      areaData: JSON.stringify({ rect: { x: 0, y: 0, width: 20, height: 8 } }),
    })
  ).toEqual(expect.arrayContaining(["native-v2:2:nm:original", "native-v2:2:nm:object"]));
  const changed = stylePdfMarkup(record, "green", "underline");
  if (!changed) throw new Error("Missing markup");
  expect(JSON.parse(changed)).toMatchObject({ nativeSourceKey: stored.nativeSourceKey });
  expect(restore({ ...record, annotationPayload: changed })).toMatchObject({
    nm: "object",
    subtype: "underline",
    opacity: 0.42,
    blendMode: "normal",
    quadPoints: [quad],
    page: pages[0].ref,
  });
  expect(() => createPdfMarkup(2, [], "quote", "yellow", "highlight")).toThrow();
});

it("只改简介不会提交空年份和旧标签，主动清空年份才提交删除意图", () => {
  const initial = {
    createTime: 3,
    title: "T",
    author: null,
    summary: "before",
    publisher: null,
    doi: null,
    isbn: null,
    pubYear: null,
    tags: ["A"],
  };
  const draft = { ...initial, author: "", summary: "updated" };
  expect(bookMetaPatch(initial, draft)).toEqual({ expectedMeta: initial, summary: "updated" });
  expect(bookMetaPatch({ ...initial, pubYear: 2001 }, draft)).toMatchObject({ clearPubYear: true });
});
it("并发合并后只提交目标笔记的前值和新值，不用旧数组覆盖新条目", async () => {
  const row = { createTime: 1, notes: updateTextNote("[]", "A", "before") };
  const notePatch = textNotePatch(row, "A", "edited");
  await saveBookAnnotations([
    {
      kind: "ebook",
      bookId: 1,
      id: 42,
      origin: { createdAt: 1, updatedAt: 1, parseOptions: null },
      notePatch,
    },
  ]);
  const [payload] =
    payloadFor<
      Array<{ notePatch: { expected: unknown; replacement: { note: unknown[] } }; notes?: string }>
    >("ebook_annotation_upsert");
  expect(payload).not.toHaveProperty("notes");
  expect(payload.notePatch.expected).toEqual(JSON.parse(row.notes)[0]);
  expect(payload.notePatch.replacement.note[0]).toMatchObject({
    tauContract: expect.any(String),
    children: [{ text: "edited" }],
  });
});

it("迟到的创建和先开始的保存都不能抢走最后选择的文档", async () => {
  const intent = new DocumentIntent();
  const creation = intent.begin();
  let release!: (ok: boolean) => void;
  const wait = new Promise<boolean>(resolve => {
    release = resolve;
  });
  let active = "original";
  const old = intent.switch(
    intent.begin(),
    () => wait,
    () => {
      active = "old";
    }
  );
  const next = intent.switch(
    intent.begin(),
    async () => true,
    () => {
      active = "new";
    }
  );
  release(true);
  await Promise.all([old, next]);
  await intent.switch(
    creation,
    async () => true,
    () => {
      active = "late";
    }
  );
  expect(active).toBe("new");
});
it("摘录写入期间的切换等待持久化，失败时保留当前文档并允许重试", async () => {
  const intent = new DocumentIntent();
  const settle = intent.reserve();
  if (!settle) throw new Error("摘录未能开始");
  let active = "original";
  const next = intent.switch(
    intent.begin(),
    async () => true,
    () => {
      active = "new";
    }
  );
  expect(intent.reserve()).toBeUndefined();
  settle(false);
  expect(await next).toBe(false);
  expect(active).toBe("original");
  const retry = intent.reserve();
  if (!retry) throw new Error("摘录未能重试");
  expect(retry(true)).toBe(true);
});
it("区域摘录保留截图和笔记正文，拒绝空出处", () => {
  const ann = {
    createTime: 3,
    id: 42,
    quoteText: "",
    pageNum: 2,
    notes: updateTextNote("[]", "typed", "review"),
    areaData: JSON.stringify({ captureUrl: "tau-resource:image" }),
  } as BookAnnotationRecord;
  const book = { kind: "pdf" as const, id: 3, createTime: 1, contentHash: null };
  const nodes = buildBookExcerptNodes(book, { ...annotationExcerpt(ann), label: "book" });
  expect(nodes[0]).toMatchObject({ type: "image", url: "tau-resource:image" });
  expect(nodes[1]).toMatchObject({ type: "paragraph", children: [{ text: "review" }] });
  expect(() => buildBookExcerptNodes(book, { quote: "", label: "book" })).toThrow();
});

it("跨页选区覆盖首尾页的局部和中间整页，没有重叠", () => {
  const pages = [12, 9, 44].map(objectNumber => ({ ref: { objectNumber } }));
  const range = { start: { page: pages[0].ref, index: 2 }, end: { page: pages[2].ref, index: 4 } };
  const offsets = new Map([
    [12, 0],
    [9, 5],
    [44, 10],
  ]);
  const text = "xxABCdefgh1234xx";
  const quotes = pages.map(({ ref }) => {
    const { start, end } = pageSelectionRange(range, ref, pages);
    const from = offsets.get(start.page.objectNumber),
      to = offsets.get(end.page.objectNumber);
    if (from === undefined || to === undefined) throw new Error("page");
    return text.slice(from + start.index, to + end.index);
  });
  expect(quotes).toEqual(["ABC", "defgh", "1234"]);
});
it("坏标注与部分丢弃不阻塞后续记录，重试只补失败项", async () => {
  const applied: string[] = [];
  let dropped = true;
  const failed = await reconcilePdfRows(
    ["locked", "missing", "ok"],
    async key => {
      if (key === "locked") throw new Error("locked");
      if (key === "missing" && dropped) {
        dropped = false;
        return false;
      }
      applied.push(key);
      return true;
    },
    () => false
  );
  expect(applied).toEqual(["ok", "missing"]);
  expect(failed).toEqual(["locked"]);
});

it("导出使用当前语言，同时保留用户原文和实际页码", () => {
  const book = { title: "Research", author: "", publisher: "", pubYear: null };
  const ann = {
    kind: "pdf",
    pageNum: 6,
    chapterTitle: "",
    quoteText: "原文",
    notes: "[]",
  } as BookAnnotationRecord;
  try {
    for (const locale of ["zh-CN", "zh-TW", "en-US"] as const) {
      mobileLocaleSource.setLocale(locale);
      const md = formatBookAnnotationsMarkdown(book, [ann], {
        groupByChapter: false,
        includeNotes: true,
      });
      expect(md).toContain("Research");
      expect(md).toContain("原文");
      expect(md).toContain(
        locale === "en-US" ? "Page 7" : locale === "zh-TW" ? "第 7 頁" : "第 7 页"
      );
    }
  } finally {
    mobileLocaleSource.setLocale("zh-CN");
  }
});
it("仅有 PalmDoc 签名的文件不能作为 MOBI 落库", async () => {
  const bytes = new Uint8Array(128);
  bytes.set(new TextEncoder().encode("TEXtREAd"), 60);
  await expect(
    importBookFromBytes({
      fileName: "sample.mobi",
      bytes,
      context: await captureContentWriteContext(),
    })
  ).rejects.toThrow(ebooksT("import.invalid"));
});

it("框选 B 先完成再关闭，迟到的 A 和离页时未完成的图片均不能交付", async () => {
  const requests = new ReaderRequest();
  const delivered: string[] = [];
  const load = (name: string) => {
    let release!: () => void;
    const task = requests.start();
    const waiting = new Promise<void>(resolve => {
      release = resolve;
    });
    const done = waiting.then(() => {
      if (requests.current(task)) delivered.push(name);
    });
    return { release, done, signal: task.signal };
  };
  const a = load("A"),
    b = load("B");
  b.release();
  await b.done;
  a.release();
  await a.done;
  expect(a.signal.aborted).toBe(true);
  expect(b.signal.aborted).toBe(false);
  const pending = load("image");
  requests.cancel();
  pending.release();
  await pending.done;
  expect(delivered).toEqual(["B"]);
});

it("截断的 BOOKMOBI 即使有正确签名也不会创建书目", async () => {
  const bytes = new Uint8Array(128);
  bytes.set(new TextEncoder().encode("BOOKMOBI"), 60);
  const context = await captureContentWriteContext();
  await expect(importBookFromBytes({ fileName: "broken.azw3", bytes, context })).rejects.toThrow(
    ebooksT("import.invalid")
  );
});
