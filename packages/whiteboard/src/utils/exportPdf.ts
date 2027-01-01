import Board from "../Board";
import { CaptureLayoutChanged, type BoardCaptureOptions } from "../hooks/useBoardCapture";
import { bindWhiteboardI18n, whiteboardRuntime } from "../i18n-runtime";
import { calculateExportBounds, createExportViewPort } from "./ExportImageUtil";
import { visibleExportElements } from "./visualExport";

type PageOptions = Pick<
  BoardCaptureOptions,
  "padding" | "requireImages" | "allowPlaceholders" | "backgroundColor" | "themeMode"
>;

export async function exportBoardPdf(
  source: Board,
  capture: (options: BoardCaptureOptions) => Promise<Blob | null>,
  options: PageOptions
): Promise<Blob> {
  const version = source.getElementVersion();
  const valid = source.captureSubmission();
  const session = source.document?.createPageExport?.();
  const board = session
    ? new Board(
        [],
        { ...source.viewPort },
        { selectedElements: [], selectArea: null },
        [],
        [],
        true
      )
    : source;
  const check = () => {
    session?.check();
    if (!valid() || version !== source.getElementVersion()) throw new Error("导出期间画布已变化");
  };
  try {
    if (session) {
      bindWhiteboardI18n(board, whiteboardRuntime(source));
      board.attachDocument(session.binding);
      source.extensions?.installForExport(board);
    }
    const { PDFDocument, PageSizes, rgb } = await import("pdf-lib");
    check();
    const pdf = await PDFDocument.create();
    for (const id of session?.pageIds ?? [""]) {
      await session?.showPage(id);
      check();
      const captured = await capturePage(board, capture, options, check, !!session);
      if (!captured) {
        const page = pdf.addPage(PageSizes.A4);
        if (options.backgroundColor) {
          const color = parseInt(options.backgroundColor.slice(1), 16);
          page.drawRectangle({
            ...page.getSize(),
            color: rgb((color >> 16) / 255, ((color >> 8) & 255) / 255, (color & 255) / 255),
          });
        }
        continue;
      }
      const { blob, width, height, longest } = captured;
      const image = await pdf.embedPng(await blob.arrayBuffer());
      await image.embed();
      const points = Math.min(72 / 96, 14400 / longest);
      const page = pdf.addPage([width * points, height * points]);
      page.drawImage(image, page.getSize());
    }
    const bytes = await pdf.save();
    check();
    return new Blob([new Uint8Array(bytes)], { type: "application/pdf" });
  } finally {
    if (session) board.destroy();
  }
}

// 未打开页的正文和导图首次挂载才有实测尺寸。只在独立投影变化时重新取景。
async function capturePage(
  board: Board,
  capture: (options: BoardCaptureOptions) => Promise<Blob | null>,
  options: PageOptions,
  check: () => void,
  isolated: boolean
) {
  for (let attempt = 0; ; attempt++) {
    try {
      const elements = visibleExportElements(board.children);
      if (!elements.length) return null;
      const bounds = calculateExportBounds(board, elements);
      if (!bounds) throw new Error("无法计算白板页范围");
      const viewPort = createExportViewPort(bounds, options.padding);
      const { width, height } = viewPort;
      // 限制单页位图与 PDF 物理尺寸，超长画布仍完整缩入同一页。
      const longest = Math.max(width, height);
      const scale = Math.min(2, 8192 / longest, Math.sqrt(12_000_000 / (width * height)));
      const blob = await capture({
        ...options,
        sourceBoard: board,
        elements,
        frame: {
          viewPort,
          pixelWidth: Math.max(1, Math.round(width * scale)),
          pixelHeight: Math.max(1, Math.round(height * scale)),
        },
        dpr: 1,
        isolateSelection: true,
        type: "png",
      });
      check();
      if (!blob?.size || blob.type !== "image/png") throw new Error("无法生成白板页图片");
      return { blob, width, height, longest };
    } catch (error) {
      check();
      if (!isolated || !(error instanceof CaptureLayoutChanged) || attempt >= 2) throw error;
    }
  }
}
