import type { InkBounds, InkPoint } from "@tau/ink";
import { decodeTransform, transformId, type PdfInkEdit } from "./contract";
import { newId } from "./edits";
import type { PageSize } from "./engine";
import { boundsOf, type Mark } from "./geometry";
import { around, encodeAfter, identity, mapBounds, similarity, type Similarity } from "./transform";

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

function scaleLimit(anchor: number, start: number, end: number, edge: number) {
  return Math.min(
    start < anchor ? anchor / (anchor - start) : Infinity,
    end > anchor ? (edge - anchor) / (end - anchor) : Infinity
  );
}

function turnInPage(center: InkPoint, box: InkBounds, size: PageSize, degrees: number) {
  function fits(delta: Similarity) {
    const [l, t, r, b] = mapBounds(delta, box);
    return l >= 0 && t >= 0 && r <= size.width && b <= size.height;
  }
  const requested = around(center, 1, degrees);
  if (fits(requested)) return requested;
  // 触边后只收回旋转角度，不平移中心或逐笔挪动。下一次拖动仍从原选区计算。
  let inside = identity,
    outside = degrees;
  for (let i = 0; i < 22; i++) {
    const angle = (inside.rotation + outside) / 2;
    const candidate = around(center, 1, angle);
    if (fits(candidate)) inside = candidate;
    else outside = angle;
  }
  return inside;
}

export function selectionFrame(bounds: InkBounds, size: PageSize, zoom: number) {
  const [l, t, r, b] = bounds;
  const pad = Math.min(5 / zoom, size.width / 10, size.height / 10),
    reach = Math.min(26 / zoom, size.height / 3);
  // 小数点和窄笔画也要留出可拖动的中心，靠纸边时把手柄收回到纸内。
  function span(start: number, end: number, edge: number) {
    const half = Math.min(edge / 2 - pad, Math.max(15 / zoom, (end - start) / 2 + pad));
    const center = clamp((start + end) / 2, pad + half, edge - pad - half);
    return [center - half, center + half];
  }
  const [left, right] = span(l, r, size.width);
  const [top, bottom] = span(t, b, size.height);
  const x = (left + right) / 2;
  const above = top >= reach + pad;
  const y = above
    ? top - reach
    : bottom + reach + pad <= size.height
      ? bottom + reach
      : top + reach;
  const rotate: InkPoint = [x, y];
  const corners: InkPoint[] = [
    [left, top],
    [right, top],
    [right, bottom],
    [left, bottom],
  ];
  return { left, top, right, bottom, corners, rotate, stem: y > bottom ? bottom : top };
}

export function selectionDrag(marks: Mark[], start: InkPoint, size: PageSize, zoom: number) {
  if (!marks.length) return;
  const [x, y] = start;
  const box = boundsOf(marks);
  const [l, t, r, b] = box;
  // 原先被当前页裁掉的部分可以移入，变换不得把原来可见的笔迹送出纸面。
  const visible: InkBounds = [
    Math.max(0, l),
    Math.max(0, t),
    Math.min(size.width, r),
    Math.min(size.height, b),
  ];
  const { rotate, corners, left, top, right, bottom } = selectionFrame(box, size, zoom);
  const near = ([u, v]: InkPoint) => Math.hypot(x - u, y - v) * zoom <= 10;
  const onStroke = x >= l && x <= r && y >= t && y <= b;
  // 纸边内缩手柄和极小笔迹重叠时，仍可按在笔迹中心平移。
  const corner =
    onStroke && Math.hypot(x - (l + r) / 2, y - (t + b) / 2) * zoom < 6
      ? -1
      : corners.findIndex(near);
  if (near(rotate)) {
    const center: InkPoint = [(l + r) / 2, (t + b) / 2];
    const u = x - center[0],
      v = y - center[1];
    return (px: number, py: number) => {
      const a = px - center[0],
        b = py - center[1];
      const angle = Math.atan2(u * b - v * a, u * a + v * b);
      return turnInPage(center, visible, size, (angle * 180) / Math.PI);
    };
  }
  if (corner !== -1) {
    const anchor = corners[(corner + 2) % 4];
    const u = x - anchor[0],
      v = y - anchor[1];
    let lower = 0,
      upper = Math.min(
        scaleLimit(anchor[0], visible[0], visible[2], size.width),
        scaleLimit(anchor[1], visible[1], visible[3], size.height)
      );
    for (const { matrix } of marks) {
      lower = Math.max(lower, 0.05 / matrix.scale);
      upper = Math.min(upper, 20 / matrix.scale);
    }
    return (px: number, py: number) => {
      const factor = ((px - anchor[0]) * u + (py - anchor[1]) * v) / (u * u + v * v || 1);
      return around(anchor, clamp(factor, lower, upper), 0);
    };
  }
  const margin = 3 / zoom;
  if (
    !onStroke &&
    (x < left - margin || x > right + margin || y < top - margin || y > bottom + margin)
  )
    return;
  return (px: number, py: number) =>
    similarity(
      clamp(px - x, Math.min(0, -l), Math.max(0, size.width - r)),
      clamp(py - y, Math.min(0, -t), Math.max(0, size.height - b))
    );
}

export function selectionEdit(
  marks: Mark[],
  delta: Similarity,
  zoom: number
): PdfInkEdit | undefined {
  if (delta === identity) return;
  if (delta.rotation === 0 && delta.scale === 1) {
    if (Math.hypot(delta.x, delta.y) * zoom < 1) return;
    return {
      kind: "move",
      moves: marks.map(({ original, matrix }) => {
        const prior = original.transform == null ? null : decodeTransform(original.transform);
        return {
          strokeId: original.id,
          expected: original.placement,
          expectedTransform: prior?.id ?? null,
          placement: newId(),
          dx: matrix.x - (prior?.tx ?? 0) + delta.x,
          dy: matrix.y - (prior?.ty ?? 0) + delta.y,
        };
      }),
    };
  }
  return {
    kind: "transform",
    transforms: marks.map(({ original, matrix }) => ({
      strokeId: original.id,
      expected: original.placement,
      expectedTransform: transformId(original.transform),
      transform: encodeAfter(original, matrix, delta),
    })),
  };
}
