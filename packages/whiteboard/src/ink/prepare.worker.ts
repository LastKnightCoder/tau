import { createInkEngine, svgPath, type InkEngine } from "@tau/ink";
import { decodeWhiteboardSamples } from "@tau/collaboration";
import { pressureStroke } from "./pressure";
import type { PackedPen, PreparedPen } from "./prepare";

let engine: InkEngine;
self.onmessage = ({ data }: MessageEvent<WebAssembly.Module | PackedPen[]>) => {
  if (!Array.isArray(data)) {
    engine = createInkEngine(data);
    return;
  }
  try {
    const prepared: PreparedPen[] = data.map(({ encoded, meta, width }) => {
      const points = decodeWhiteboardSamples(encoded, meta.count, 4);
      const { bounds, rows } = engine.geometry(pressureStroke(points, meta, width));
      return { points, preview: { bounds, level: 1, parts: [svgPath(rows, 1)] } };
    });
    self.postMessage(prepared, { transfer: prepared.map(p => p.points.buffer) });
  } catch {
    // 保留主线程原有的逐笔错误判定和重试路径。
    self.postMessage(null);
  }
};
