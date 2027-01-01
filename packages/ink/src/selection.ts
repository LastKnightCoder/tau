import { releaseLayer } from "./canvas.mjs";
import type { InkBounds } from "./index.mjs";

export interface InkSelectionSource {
  current(): boolean;
  png(): Promise<Uint8Array>;
  insert?(text: string): Promise<void>;
}

/** 独立白底只接收选中的墨迹，避免截入页面底图和其他对象。 */
export async function selectionPng(
  [left, top, right, bottom]: InkBounds,
  draw: (ctx: CanvasRenderingContext2D, scratch: HTMLCanvasElement) => void
) {
  const width = right - left,
    height = bottom - top;
  if (!(width > 0 && height > 0 && Number.isFinite(width + height)))
    throw new Error("INK_SELECTION_EMPTY");
  const margin = 24;
  const maxEdge = 2048;
  const scale = Math.min(8, (maxEdge - 2 * margin) / Math.max(width, height));
  const canvas = document.createElement("canvas");
  const scratch = document.createElement("canvas");
  try {
    canvas.width = Math.min(maxEdge, Math.ceil(width * scale) + 2 * margin);
    canvas.height = Math.min(maxEdge, Math.ceil(height * scale) + 2 * margin);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("INK_CANVAS_UNAVAILABLE");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(scale, 0, 0, scale, margin - left * scale, margin - top * scale);
    draw(ctx, scratch);
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("INK_PNG_FAILED");
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    releaseLayer(canvas);
    releaseLayer(scratch);
  }
}
