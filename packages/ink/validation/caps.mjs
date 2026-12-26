import { outline, strokeBounds } from "../src/geometry.mjs";
import { paintStroke } from "../src/canvas.mjs";

// 从几何中心沿空白像素向四周走。已知理想闭环应当把起点包在纸面内部。
function escapes(ctx) {
  const { width: w, height: h } = ctx.canvas;
  const pixels = ctx.getImageData(0, 0, w, h).data;
  const todo = [(w * h) / 2 + w / 2];
  if (pixels[todo[0] * 4 + 3] >= 128) throw Error("中心被覆盖，样本不适合检查闭合");
  while (todo.length) {
    const p = todo.pop();
    if (p < w || p >= w * (h - 1) || p % w === 0 || p % w === w - 1) return true;
    for (const n of [p - 1, p + 1, p - w, p + w]) {
      if (pixels[n * 4 + 3] >= 128) continue;
      pixels[n * 4 + 3] = 255;
      todo.push(n);
    }
  }
  return false;
}

export function inspectLoop(ctx, points, x, y, scale, offset = 0, layer) {
  const { width, height } = ctx.canvas;
  ctx.resetTransform();
  ctx.clearRect(0, 0, width, height);
  ctx.setTransform(
    scale,
    0,
    0,
    scale,
    width / 2 - x * scale + offset,
    height / 2 - y * scale + offset
  );
  if (layer)
    paintStroke(ctx, layer, outline(points), strokeBounds(points), { color: "#000", refine: true });
  else ctx.fill(outline(points));
  return escapes(ctx);
}
