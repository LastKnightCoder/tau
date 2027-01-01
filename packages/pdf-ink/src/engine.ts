import {
  brushForTool,
  checkShortLine,
  createInkEngineAsync,
  motionBrush,
  naturalBrush,
  usesContour,
  type InkBrush,
  type InkEngine,
  type InkTool,
} from "@tau/ink";
import { encodePoints, type PdfInkData, type PdfInkOriginal } from "./contract";
import { newId } from "./edits";

export type PdfTool = InkTool | "erase" | "whole" | "lasso";
export interface Pen {
  color: string;
  width: number;
  opacity: number;
}
export type CustomPen = Pen & { tool: InkTool };
export interface PdfTools {
  tool: PdfTool;
  pens: Record<InkTool, Pen>;
  extra: [CustomPen, CustomPen];
  slot?: 4 | 5;
  holdToShape: boolean;
  diameter: number;
  finger: boolean;
}
export interface PageSize {
  width: number;
  height: number;
}

let compiled: Promise<WebAssembly.Module> | undefined;

export async function preparePdfInk() {
  if (!compiled) {
    compiled = import("virtual:tau-ink-wasm")
      .then(({ default: encoded }) =>
        WebAssembly.compile(Uint8Array.from(atob(encoded), c => c.charCodeAt(0)))
      )
      .catch(error => {
        compiled = undefined;
        throw error;
      });
  }
  return createInkEngineAsync(await compiled);
}

export function isDrawing(tool: PdfTool): tool is InkTool {
  return tool === "pen" || tool === "mono" || tool === "high";
}

export function brushFor(tool: InkTool, width: number, zoom: number, hasPressure: boolean) {
  return tool === "pen" && !hasPressure
    ? motionBrush(width, 0.95, zoom)
    : naturalBrush(width / (tool === "high" ? 3.5 : 1), tool === "pen" ? 0.95 : 0);
}

export function nativeBrush(tool: InkTool, pen: Pen) {
  const brush = brushForTool(brushFor(tool, pen.width, 1, true), tool);
  return {
    brush,
    alpha: pen.opacity,
    rgb: parseInt(pen.color.slice(1), 16),
    refine: usesContour(brush.mode, tool),
    checkShortLine: checkShortLine(brush.mode, tool),
  };
}

let lastTime = 0;

export function originalStroke(
  engine: InkEngine,
  size: PageSize,
  raw: Float32Array,
  tool: InkTool,
  style: Pen,
  brush: InkBrush
): PdfInkOriginal {
  const ink: PdfInkData = {
    version: 1,
    tool,
    color: style.color,
    opacity: style.opacity,
    brush: engine.completedBrush(raw, tool, brush, raw[2] !== -1),
    width: size.width,
    height: size.height,
    samples: encodePoints(raw),
  };
  lastTime = Math.max(Date.now(), lastTime + 1);
  return { id: newId(), createdAt: lastTime, ink: JSON.stringify(ink) };
}
