import { createStroke, type InkBrush, type InkTool } from "@tau/ink";

export type StoredBrush = {
  version: 1;
  tool: InkTool;
  pen: boolean;
  brush: InkBrush;
  count: number;
};

export function pressureStroke(
  rows: Float32Array | Float64Array,
  meta: StoredBrush,
  width: number
) {
  const brush = { ...meta.brush, width: width / (meta.tool === "high" ? 3.5 : 1) };
  const stroke = createStroke(rows, meta.tool, 0, 1, meta.pen ? "笔" : "鼠标");
  if (!meta.pen) for (let i = 2; i < stroke.rows.length; i += 4) stroke.rows[i] = -1;
  return { ...stroke, brush };
}
