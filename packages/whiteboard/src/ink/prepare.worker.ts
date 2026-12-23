import { createInkEngine, prepareFixedStroke, svgPath, type InkEngine } from "@tau/ink";
import { decodeWhiteboardSamples } from "@tau/collaboration";
import { pressureStroke } from "./pressure";
import type { Packed, PackedFixed, Prepared } from "./prepare";
import { normalizedStrokeOutline } from "../utils/HandwriteUtil";

function fixed({ encoded, count, style, width, height }: PackedFixed) {
  const values = decodeWhiteboardSamples(encoded, count, 3);
  const points = [];
  for (let i = 0; i < values.length; i += 3) {
    const pressure = values[i + 2];
    if (pressure < 0 || pressure > 1) throw Error("手写采样异常");
    points.push({ x: values[i], y: values[i + 1], pressure });
  }
  const fitted = normalizedStrokeOutline(points, style);
  if (!fitted) throw Error("固定轮廓不完整");
  for (const point of fitted.outline) {
    point[0] *= width;
    point[1] *= height;
  }
  return { ...prepareFixedStroke(fitted.outline), count };
}

let engine: InkEngine;
self.onmessage = ({ data }: MessageEvent<WebAssembly.Module | Packed[]>) => {
  if (!Array.isArray(data)) {
    engine = createInkEngine(data);
    return;
  }
  try {
    const prepared: Prepared[] = data.map(item => {
      if (!("meta" in item)) return fixed(item);
      const { encoded, meta, width } = item;
      const points = decodeWhiteboardSamples(encoded, meta.count, 4);
      const { bounds, rows } = engine.geometry(pressureStroke(points, meta, width));
      return { points, preview: { bounds, level: 1, parts: [svgPath(rows, 1)] } };
    });
    self.postMessage(prepared, {
      transfer: prepared.map(p => ("points" in p ? p.points.buffer : p.controls.buffer)),
    });
  } catch {
    // 保留主线程原有的逐笔错误判定和重试路径。
    self.postMessage(null);
  }
};
