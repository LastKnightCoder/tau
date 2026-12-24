import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setActiveDatabase } from "../../../services/database-runtime";
import { loadBookSource, type BookAnnotationRecord } from "../../../services/ebooks";
import { buildMobileAnnotationBundle, createPdfMarkup } from "../reader/pdfAnnotationAdapter";
import { nativePdf } from "../reader/nativePdf";
import { getMobilePdfEngine, pdfInput } from "../reader/pdfEngine";

const invoke = vi.hoisted(() =>
  vi.fn<(name: string, args: Record<string, unknown>) => Promise<unknown>>()
);
vi.mock("@tauri-apps/api/core", async original => ({ ...(await original<object>()), invoke }));

const book = {
  kind: "pdf" as const,
  id: 1,
  createTime: 12,
  updateTime: 13,
  sourceId: "library",
  filePath: "tau-resource:source",
  remoteUrl: "",
  contentHash: "original",
};
beforeEach(() => {
  vi.stubEnv("TAURI_ENV_PLATFORM", "android");
  setActiveDatabase("library");
  invoke.mockImplementation(async (name, args) => {
    if (name === "database_generation") return "current";
    if (name === "pdf_open")
      return { id: "session", pageCount: 2, permissions: 0xffffffff, revision: -1 };
    if (name === "pdf_call" && args.id === "session") {
      const task = args.task as { kind: string; index: number };
      if (task.kind === "pages")
        return [
          [300, 500, 0],
          [300, 500, 90],
        ];
      if (task.kind === "text") return { text: task.index === 1 ? "final" : "first", glyphs: [] };
      if (task.kind === "close") return null;
    }
    throw Error("Unexpected IPC " + name);
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  setActiveDatabase("");
  invoke.mockReset();
});

async function open() {
  const source = await loadBookSource(book);
  return getMobilePdfEngine(source).open(pdfInput(source));
}

// 整本原件经 IPC 返回时曾超出 Android Java 堆，连第一页都无法打开。
it("只通过文档会话读取指定页，切库后原会话不能继续读取", async () => {
  const doc = await open();
  try {
    const { pages } = await doc.pages.list();
    expect((await doc.page(pages[1].ref).text.get()).text).toBe("final");
    setActiveDatabase("other");
    await expect(doc.page(pages[0].ref).text.get()).rejects.toThrow(/DATABASE_REPLACED/);
  } finally {
    await doc.close();
  }
});

it("从书库恢复的划线可经阅读器批量改色和删除，其他页的划线保留", async () => {
  const doc = await open();
  try {
    const { pages } = await doc.pages.list();
    const rows = pages.map(({ index }) => {
      const stored = createPdfMarkup(
        index,
        [
          {
            upperLeft: { x: 10, y: 10 },
            upperRight: { x: 80, y: 10 },
            lowerLeft: { x: 10, y: 30 },
            lowerRight: { x: 80, y: 30 },
          },
        ],
        "quote",
        "yellow",
        "highlight"
      );
      return {
        kind: "pdf",
        rowType: "text",
        pageNum: index,
        annotationPayload: JSON.stringify(stored),
      } as BookAnnotationRecord;
    });
    const { annotations } = await doc.annotations.import(buildMobileAnnotationBundle(rows, pages));
    await doc.apply({
      ops: [
        {
          type: "annotations.update",
          ref: annotations[1].ref,
          patch: { subtype: "highlight", color: "#009900" },
        },
        { type: "annotations.delete", ref: annotations[0].ref },
      ],
    });
    expect((await doc.annotations.list()).annotations).toMatchObject([
      { page: pages[1].ref, color: "#009900" },
    ]);
  } finally {
    await doc.close();
  }
});

it("打开时发现本地回执对应的文件已丢失，通知阅读页恢复下载入口", async () => {
  const source = await loadBookSource(book);
  if (source instanceof Uint8Array) throw Error("Expected file session");
  let pending = false;
  const off = nativePdf(source).onUnavailable(() => {
    pending = true;
  });
  try {
    invoke.mockRejectedValueOnce("RESOURCE_PENDING");
    await expect(getMobilePdfEngine(source).open(pdfInput(source))).rejects.toThrow(
      /RESOURCE_PENDING/
    );
    expect(pending).toBe(true);
  } finally {
    off();
  }
});

it("原件自带旋转时，选区在书库中的位置保持旋转前的页面坐标", async () => {
  const doc = await open();
  try {
    const { pages } = await doc.pages.list();
    const page = pages[1];
    const stored = createPdfMarkup(
      1,
      [
        {
          upperLeft: { x: 20, y: 30 },
          upperRight: { x: 90, y: 30 },
          lowerLeft: { x: 20, y: 50 },
          lowerRight: { x: 90, y: 50 },
        },
      ],
      "note",
      "yellow",
      "highlight"
    );
    const row = {
      kind: "pdf",
      pageNum: 1,
      rowType: "highlight",
      annotationPayload: JSON.stringify(stored),
    } as BookAnnotationRecord;
    const { annotations } = await doc.annotations.import(buildMobileAnnotationBundle([row], pages));
    const { pageTransform } = await import("@embedpdf/engine/portable");
    const view = pageTransform(page, {
      rotation: page.rotation,
      viewport: { kind: "scale", scale: 1 },
    });
    expect(annotations[0].rect).toEqual({ x: 20, y: 30, width: 70, height: 20 });
    expect(view.pageToPixels(annotations[0].rect)).toEqual({
      x: 450,
      y: 20,
      width: 20,
      height: 70,
    });
  } finally {
    await doc.close();
  }
});
