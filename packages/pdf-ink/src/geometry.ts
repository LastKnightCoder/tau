import {
  createLasso,
  createStroke,
  usesContour,
  type InkBounds,
  type InkCut,
  type InkEngine,
  type InkPoint,
  type InkStroke,
} from "@tau/ink";
import {
  cutMask,
  eraseBounds,
  hitPoint,
  paintStroke,
  selectedBy,
  touchesStroke,
} from "@tau/ink/canvas";
import {
  decodeInk,
  decodeMask,
  encodePoints,
  type PdfInkErasure,
  type PdfInkMask,
  type PdfInkPage,
  type PdfInkStroke,
} from "./contract";
import { newId } from "./edits";
import type { PageSize } from "./engine";

export interface Mark {
  original: PdfInkStroke;
  stroke: InkStroke;
  color: string;
  opacity: number;
  bounds: InkBounds;
  size: PageSize;
  masks: PdfInkErasure[];
}

export function overlaps(a: InkBounds, b: InkBounds) {
  return a[0] <= b[2] && a[1] <= b[3] && a[2] >= b[0] && a[3] >= b[1];
}

export function boundsOf(marks: Mark[]): InkBounds {
  const box: InkBounds = [Infinity, Infinity, -Infinity, -Infinity];
  for (const {
    bounds: [l, t, r, b],
  } of marks) {
    box[0] = Math.min(box[0], l);
    box[1] = Math.min(box[1], t);
    box[2] = Math.max(box[2], r);
    box[3] = Math.max(box[3], b);
  }
  return box;
}

function restoreMask(mask: PdfInkErasure): InkCut {
  if (mask.mask === null) throw new Error("PDF_INK_INVALID");
  const { rows, radius } = decodeMask(mask.mask);
  const points: InkPoint[] = [];
  for (let i = 0; i < rows.length; i += 2) points.push([rows[i], rows[i + 1]]);
  return cutMask(points, radius);
}

function restoreInk(original: PdfInkStroke) {
  const { data, rows } = decodeInk(original.ink);
  const { color, opacity, brush, width, height } = data;
  const stroke = { ...createStroke(rows, data.tool, 0, 1, "pdf"), brush };
  return { color, opacity, stroke, size: { width, height } };
}

export function pageMarks(
  engine: InkEngine,
  page: PdfInkPage,
  size: PageSize,
  previous?: Map<string, Mark>
) {
  const byStroke = new Map<string, PdfInkErasure[]>();
  for (const mask of page.erasures) {
    const list = byStroke.get(mask.strokeId);
    if (list) list.push(mask);
    else byStroke.set(mask.strokeId, [mask]);
  }
  const marks = new Map<string, Mark>();
  for (const original of page.strokes) {
    const { id, dx, dy } = original;
    const masks = byStroke.get(id) ?? [];
    byStroke.delete(id);
    if (masks.some(m => m.mask === null)) continue;
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) throw new Error("PDF_INK_INVALID");
    const candidate = previous?.get(id);
    const prior = candidate?.original.ink === original.ink ? candidate : undefined;
    const restored = prior ?? restoreInk(original);
    const { width, height } = restored.size;
    if (Math.abs(size.width - width) > 0.25 || Math.abs(size.height - height) > 0.25)
      throw new Error("PDF_INK_PAGE_INVALID");
    const sameCuts =
      prior &&
      prior.masks.length === masks.length &&
      masks.every((m, i) => m.id === prior.masks[i].id && m.mask === prior.masks[i].mask);
    if (
      sameCuts &&
      prior.original.placement === original.placement &&
      prior.original.dx === dx &&
      prior.original.dy === dy
    ) {
      marks.set(id, prior);
      continue;
    }
    const stroke = {
      ...restored.stroke,
      dx,
      dy,
      cuts: sameCuts ? prior.stroke.cuts : masks.map(restoreMask),
    };
    const [l, t, r, b] = engine.geometry(stroke).bounds;
    // 越过纸边的那段原笔始终裁掉，即使套索把整笔移回纸中央。
    const bounds: InkBounds = [
      Math.max(l, 0) + dx,
      Math.max(t, 0) + dy,
      Math.min(width, r) + dx,
      Math.min(height, b) + dy,
    ];
    if (!bounds.every(Number.isFinite)) throw new Error("PDF_INK_INVALID");
    marks.set(id, { ...restored, original, stroke, bounds, masks });
  }
  if (byStroke.size) throw new Error("PDF_INK_INVALID");
  return marks;
}

export function drawMark(
  engine: InkEngine,
  ctx: CanvasRenderingContext2D,
  scratch: HTMLCanvasElement,
  mark: Mark,
  shift: InkPoint = [0, 0],
  cuts: InkCut[] = mark.stroke.cuts,
  color = mark.color
) {
  const { stroke, opacity, size } = mark;
  const geometry = engine.geometry(stroke);
  ctx.save();
  try {
    ctx.translate(stroke.dx + shift[0], stroke.dy + shift[1]);
    ctx.beginPath();
    ctx.rect(0, 0, size.width, size.height);
    ctx.clip();
    ctx.globalAlpha = opacity;
    paintStroke(ctx, scratch, geometry.outline, geometry.bounds, {
      color,
      cuts,
      refine: usesContour(stroke.brush.mode, stroke.tool),
      detailed: geometry.detailed,
    });
  } finally {
    ctx.restore();
  }
}

// 位移后，原纸边沿外的采样仍可落在当前页内。套索只能触及两张纸交集中的线段。
function visibleLasso(points: InkPoint[], mark: Mark) {
  const { width, height } = mark.size;
  const { dx, dy } = mark.stroke;
  const bounds: InkBounds = [
    Math.max(0, dx),
    Math.max(0, dy),
    Math.min(width, width + dx),
    Math.min(height, height + dy),
  ];
  let polygon = points;
  for (let edge = 0; edge < 4 && polygon.length; edge++) {
    const axis = edge % 2,
      limit = bounds[edge];
    const inside = (point: InkPoint) => (edge < 2 ? point[axis] >= limit : point[axis] <= limit);
    if (polygon.every(inside)) continue;
    const next: InkPoint[] = [];
    let from = polygon[polygon.length - 1];
    for (const to of polygon) {
      if (inside(to) !== inside(from)) {
        const t = (limit - from[axis]) / (to[axis] - from[axis]);
        const cross: InkPoint = [from[0] + t * (to[0] - from[0]), from[1] + t * (to[1] - from[1])];
        cross[axis] = limit;
        next.push(cross);
      }
      if (inside(to)) next.push(to);
      from = to;
    }
    polygon = next;
  }
  return createLasso(polygon);
}

export function selectMarks(
  engine: InkEngine,
  ctx: CanvasRenderingContext2D,
  marks: Mark[],
  points: InkPoint[],
  scale: number
) {
  const [x, y] = points[0];
  if (points.every(([u, v]) => Math.hypot(x - u, y - v) * scale < 4)) {
    const hit = marks
      .slice()
      .reverse()
      .find(
        m =>
          overlaps(m.bounds, [x, y, x, y]) &&
          hitPoint(m.stroke, x, y, engine.filter, m.stroke.brush, ctx)
      );
    return hit ? [hit] : [];
  }
  const lasso = createLasso(points);
  const [left, top, right, bottom] = lasso.bounds;
  const clipped = new Map<string, typeof lasso>();
  return marks.filter(m => {
    if (!overlaps(m.bounds, lasso.bounds)) return false;
    const { dx, dy } = m.stroke;
    const { width, height } = m.size;
    let shape = lasso;
    if (
      left < Math.max(0, dx) ||
      top < Math.max(0, dy) ||
      right > Math.min(width, width + dx) ||
      bottom > Math.min(height, height + dy)
    ) {
      const key = dx + "," + dy;
      shape = clipped.get(key) ?? visibleLasso(points, m);
      clipped.set(key, shape);
    }
    return selectedBy(m.stroke, shape, engine.filter, m.stroke.brush, ctx);
  });
}

export function hitEraser(
  engine: InkEngine,
  ctx: CanvasRenderingContext2D,
  marks: Iterable<Mark>,
  points: InkPoint[],
  radius: number,
  scale: number,
  size: PageSize
) {
  const region = eraseBounds(points, radius);
  const mask = cutMask(points, radius);
  const hits: Mark[] = [];
  const area = { width: Math.ceil(size.width * scale), height: Math.ceil(size.height * scale) };
  for (const mark of marks) {
    if (!overlaps(mark.bounds, region)) continue;
    const [x, y, right, bottom] = mark.bounds;
    const clipped: InkBounds = [
      Math.max(0, x, region[0]),
      Math.max(0, y, region[1]),
      Math.min(size.width, right, region[2]),
      Math.min(size.height, bottom, region[3]),
    ];
    if (clipped[0] > clipped[2] || clipped[1] > clipped[3]) continue;
    if (
      touchesStroke(mark.stroke, mask, engine.filter, mark.stroke.brush, area, ctx, clipped, {
        x: 0,
        y: 0,
        scale,
        ratio: 1,
      })
    )
      hits.push(mark);
  }
  return hits;
}

export function localCut(mark: Mark, points: InkPoint[], radius: number) {
  const { dx, dy } = mark.stroke;
  return cutMask(
    points.map(([x, y]) => [x - dx, y - dy]),
    radius
  );
}

/** 整条橡皮轨迹不应随命中的每支笔重复传输，保留可能碰到原笔的连续线段及其端点。 */
export function strokeErasures(mark: Mark, points: InkPoint[], radius: number, whole: boolean) {
  if (whole) return [erasure(mark, null)];
  if (points.length < 3) return [erasure(mark, localCut(mark, points, radius))];
  const [l, t, r, b] = mark.bounds;
  const masks: PdfInkErasure[] = [];
  let start = -1,
    end = -1;
  const save = () =>
    masks.push(erasure(mark, localCut(mark, points.slice(start, end + 1), radius)));
  for (let i = 1; i < points.length; i++) {
    const [x, y] = points[i - 1],
      [u, v] = points[i];
    if (
      Math.max(x, u) < l - radius ||
      Math.max(y, v) < t - radius ||
      Math.min(x, u) > r + radius ||
      Math.min(y, v) > b + radius
    )
      continue;
    // 短的无关间隔比新切口和其复制记录便宜，保留原折返路径，不连接两次擦过的位置。
    if (start >= 0 && i - end > 128) {
      save();
      start = -1;
    }
    if (start < 0) start = i - 1;
    end = i;
  }
  if (start >= 0) save();
  return masks;
}

function erasure(mark: Mark, cut: InkCut | null): PdfInkErasure {
  const mask: PdfInkMask | null = cut && {
    version: 1,
    radius: cut.radius,
    points: encodePoints(new Float32Array(cut.points.flat())),
  };
  return { id: newId(), strokeId: mark.original.id, mask: mask ? JSON.stringify(mask) : null };
}
