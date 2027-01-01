import type { InkBounds, InkPoint } from "@tau/ink";
import { decodeTransform, type PdfInkStroke, type PdfInkTransform } from "./contract";
import { newId } from "./edits";

// 等比缩放与旋转的线性部分为 [a, -b; b, a]，平移统一在页坐标中处理。
export function similarity(x: number, y: number, scale = 1, rotation = 0) {
  const angle = (rotation * Math.PI) / 180;
  const a = scale * Math.cos(angle),
    b = scale * Math.sin(angle);
  return { a, b, x, y, scale, rotation };
}

export type Similarity = ReturnType<typeof similarity>;
export const identity = similarity(0, 0);

export function placement(stroke: PdfInkStroke) {
  const { dx, dy, transform } = stroke;
  if (transform == null) return dx === 0 && dy === 0 ? identity : similarity(dx, dy);
  const { tx, ty, rotation, scale } = decodeTransform(transform);
  return similarity(dx + tx, dy + ty, scale, rotation);
}

export function apply(m: Similarity, [x, y]: InkPoint): InkPoint {
  return [m.a * x - m.b * y + m.x, m.b * x + m.a * y + m.y];
}

export function inverse(m: Similarity): Similarity {
  const result = similarity(0, 0, 1 / m.scale, -m.rotation);
  [result.x, result.y] = apply(result, [-m.x, -m.y]);
  return result;
}

export function around([x, y]: InkPoint, scale: number, rotation: number) {
  const m = similarity(0, 0, scale, rotation);
  const [u, v] = apply(m, [x, y]);
  m.x = x - u;
  m.y = y - v;
  return m;
}

export function mapBounds(m: Similarity, [l, t, r, b]: InkBounds): InkBounds {
  const x = (m.a * (l + r)) / 2 - (m.b * (t + b)) / 2 + m.x;
  const y = (m.b * (l + r)) / 2 + (m.a * (t + b)) / 2 + m.y;
  const w = (Math.abs(m.a) * (r - l) + Math.abs(m.b) * (b - t)) / 2;
  const h = (Math.abs(m.b) * (r - l) + Math.abs(m.a) * (b - t)) / 2;
  return [x - w, y - h, x + w, y + h];
}

// 斜线转平后，旋转原外框会留下大片空白。用实际采样圆收紧，仍服从原纸裁切。
export function strokeBounds(
  matrix: Similarity,
  clipped: InkBounds,
  rows: Float32Array
): InkBounds {
  if (matrix === identity) return clipped;
  const bounds = mapBounds(matrix, clipped);
  if (matrix.rotation % 90 === 0) return bounds;
  const { a, b, scale } = matrix;
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (let i = 0; i < rows.length; i += 4) {
    const x = a * rows[i] - b * rows[i + 1] + matrix.x;
    const y = b * rows[i] + a * rows[i + 1] + matrix.y;
    const radius = (rows[i + 2] * scale) / 2;
    left = Math.min(left, x - radius);
    top = Math.min(top, y - radius);
    right = Math.max(right, x + radius);
    bottom = Math.max(bottom, y + radius);
  }
  return [
    Math.max(bounds[0], left),
    Math.max(bounds[1], top),
    Math.min(bounds[2], right),
    Math.min(bounds[3], bottom),
  ];
}

// 两端同时平移和旋转可能各自合法，合并后却越过纸边。仅校正显示位置，保留两组原始版本。
export function fitPlacement(matrix: Similarity, bounds: InkBounds, width: number, height: number) {
  function correction(start: number, end: number, limit: number) {
    // 外框大于纸面时，取能覆盖整条边的最短位移。
    const low = Math.min(-start, limit - end);
    const high = Math.max(-start, limit - end);
    return Math.min(high, Math.max(low, 0));
  }
  const [l, t, r, b] = bounds;
  const dx = correction(l, r, width),
    dy = correction(t, b, height);
  if (!dx && !dy) return { matrix, bounds };
  const shifted: InkBounds = [l + dx, t + dy, r + dx, b + dy];
  return { matrix: { ...matrix, x: matrix.x + dx, y: matrix.y + dy }, bounds: shifted };
}

export function encodeAfter(stroke: PdfInkStroke, prior: Similarity, delta: Similarity) {
  const [x, y] = apply(delta, [prior.x, prior.y]);
  const value: PdfInkTransform = {
    version: 1,
    id: newId(),
    scale: Math.max(0.05, Math.min(20, delta.scale * prior.scale)),
    rotation: ((prior.rotation + delta.rotation + 540) % 360) - 180,
    tx: x - stroke.dx,
    ty: y - stroke.dy,
  };
  return JSON.stringify(value);
}
