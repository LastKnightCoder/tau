import type { InkEngine } from "@tau/ink";
import { releaseLayer } from "@tau/ink/canvas";
import type { PdfInkPage } from "./contract";
import type { PageSize } from "./engine";
import { boundsOf, drawMark, overlaps, pageMarks } from "./geometry";

export interface PdfInkAppearance {
  box: PageSize & { x: number; y: number };
  png: Uint8Array;
}

async function pngBytes(canvas: HTMLCanvasElement) {
  const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("PDF_INK_PNG_FAILED");
  return new Uint8Array(await blob.arrayBuffer());
}

/** 只输出可见的透明外观。原始采样、撤销记录和被擦去的部分都不写入副本。 */
export async function* renderPdfInkPage(
  engine: InkEngine,
  page: PdfInkPage,
  size: PageSize,
  signal?: AbortSignal
): AsyncGenerator<PdfInkAppearance> {
  const marks = Array.from(pageMarks(engine, page, size).values());
  if (!marks.length) return;
  const { width, height } = size;
  // 通常按 288 dpi 输出。大幅面限制像素总量，沿整像素边界分片，避免重复叠色。
  const scale = Math.min(
    4,
    12288 / Math.max(width, height),
    Math.sqrt(64_000_000 / (width * height))
  );
  const edge = 3072 / scale;
  const [left, top, right, bottom] = boundsOf(marks);
  const endX = Math.min(width, Math.ceil(right + 1));
  const endY = Math.min(height, Math.ceil(bottom + 1));
  const canvas = document.createElement("canvas");
  const scratch = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("PDF_INK_CANVAS_UNAVAILABLE");
  try {
    for (let y = Math.max(0, Math.floor(top - 1)); y < endY; y += edge) {
      for (let x = Math.max(0, Math.floor(left - 1)); x < endX; x += edge) {
        signal?.throwIfAborted();
        const w = Math.min(edge, endX - x);
        const h = Math.min(edge, endY - y);
        const group = marks.filter(m => overlaps(m.bounds, [x, y, x + w, y + h]));
        if (!group.length) continue;
        canvas.width = Math.ceil(w * scale);
        canvas.height = Math.ceil(h * scale);
        const sx = canvas.width / w,
          sy = canvas.height / h;
        ctx.setTransform(sx, 0, 0, sy, -x * sx, -y * sy);
        for (const mark of group) drawMark(engine, ctx, scratch, mark);
        if (group.every(m => m.masks.length > 0)) {
          const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
          if (!new Uint32Array(data.buffer).some(pixel => pixel !== 0)) continue;
        }
        const png = await pngBytes(canvas);
        signal?.throwIfAborted();
        yield { box: { x, y, width: w, height: h }, png };
      }
    }
  } finally {
    releaseLayer(canvas);
    releaseLayer(scratch);
  }
}
