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
import {
  apply,
  fitPlacement,
  identity,
  inverse,
  mapBounds,
  placement,
  strokeBounds,
  type Similarity,
} from "./transform";
import type { PageSize } from "./engine";

export interface Mark {
  original: PdfInkStroke;
  matrix: Similarity;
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
      prior.original.transform === original.transform &&
      prior.original.dx === dx &&
      prior.original.dy === dy
    ) {
      marks.set(id, prior);
      continue;
    }
    const stroke = {
      ...restored.stroke,
      cuts: sameCuts ? prior.stroke.cuts : masks.map(restoreMask),
    };
    const {
      bounds: [l, t, r, b],
      rows,
    } = engine.geometry(stroke);
    // 越过纸边的那段原笔始终裁掉，即使套索把整笔移回纸中央。
    if (l > width || t > height || r < 0 || b < 0) continue;
    const matrix = placement(original);
    const bounds = strokeBounds(
      matrix,
      [Math.max(l, 0), Math.max(t, 0), Math.min(width, r), Math.min(height, b)],
      rows
    );
    if (!bounds.every(Number.isFinite)) throw new Error("PDF_INK_INVALID");
    if (bounds[0] > bounds[2] || bounds[1] > bounds[3]) continue;
    const placed =
      original.transform == null ? { matrix, bounds } : fitPlacement(matrix, bounds, width, height);
    marks.set(id, { ...restored, original, stroke, masks, ...placed });
  }
  if (byStroke.size) throw new Error("PDF_INK_INVALID");
  return marks;
}

export function drawMark(
  engine: InkEngine,
  ctx: CanvasRenderingContext2D,
  scratch: HTMLCanvasElement,
  mark: Mark,
  delta: Similarity = identity,
  cuts: InkCut[] = mark.stroke.cuts,
  color = mark.color
) {
  const { stroke, opacity, size, matrix } = mark;
  const geometry = engine.geometry(stroke);
  ctx.save();
  try {
    ctx.beginPath();
    ctx.rect(0, 0, size.width, size.height);
    ctx.clip();
    if (delta !== identity || matrix !== identity) {
      if (delta !== identity) ctx.transform(delta.a, delta.b, -delta.b, delta.a, delta.x, delta.y);
      ctx.transform(matrix.a, matrix.b, -matrix.b, matrix.a, matrix.x, matrix.y);
      ctx.beginPath();
      ctx.rect(0, 0, size.width, size.height);
      ctx.clip();
    }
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

// 先按当前页裁切，逆变换后再按原纸裁切，避免隐藏笔尾被选中。
function clipPolygon(points: InkPoint[], { width, height }: PageSize) {
  const bounds: InkBounds = [0, 0, width, height];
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
  return polygon;
}

export function selectMarks(
  engine: InkEngine,
  ctx: CanvasRenderingContext2D,
  marks: Mark[],
  points: InkPoint[],
  scale: number
) {
  if (!marks.length || !points.length) return [];
  const size = marks[0].size;
  const [x, y] = points[0];
  if (points.every(([u, v]) => Math.hypot(x - u, y - v) * scale < 4)) {
    if (x < 0 || x > size.width || y < 0 || y > size.height) return [];
    const hit = marks
      .slice()
      .reverse()
      .find(m => {
        if (!overlaps(m.bounds, [x, y, x, y])) return false;
        const [u, v] = apply(inverse(m.matrix), [x, y]);
        return (
          u >= 0 &&
          u <= size.width &&
          v >= 0 &&
          v <= size.height &&
          hitPoint(m.stroke, u, v, engine.filter, m.stroke.brush, ctx)
        );
      });
    return hit ? [hit] : [];
  }
  const lasso = createLasso(clipPolygon(points, size));
  const [left, top, right, bottom] = lasso.bounds;
  const clipped = new Map<string, typeof lasso>();
  return marks.filter(m => {
    if (!overlaps(m.bounds, lasso.bounds)) return false;
    const { x, y, scale, rotation } = m.matrix;
    if (
      rotation === 0 &&
      scale === 1 &&
      left >= x &&
      top >= y &&
      right <= size.width + x &&
      bottom <= size.height + y
    )
      return selectedBy(m.stroke, lasso, engine.filter, m.stroke.brush, ctx, x, y);
    const key = [x, y, scale, rotation].join(",");
    let shape = clipped.get(key);
    if (!shape) {
      const fromPage = inverse(m.matrix);
      shape = createLasso(
        clipPolygon(
          lasso.points.map(p => apply(fromPage, p)),
          size
        )
      );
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
  const hits: Mark[] = [];
  const { width, height } = size;
  const mask = cutMask(points, radius);
  for (const mark of marks) {
    if (!overlaps(mark.bounds, region)) continue;
    const [x, y, right, bottom] = mark.bounds;
    const clipped: InkBounds = [
      Math.max(0, x, region[0]),
      Math.max(0, y, region[1]),
      Math.min(width, right, region[2]),
      Math.min(height, bottom, region[3]),
    ];
    if (clipped[0] > clipped[2] || clipped[1] > clipped[3]) continue;
    const { matrix, stroke } = mark;
    const localScale = scale * matrix.scale;
    const area = { width: Math.ceil(width * localScale), height: Math.ceil(height * localScale) };
    const bounds = mapBounds(inverse(matrix), clipped);
    bounds[0] = Math.max(0, bounds[0]);
    bounds[1] = Math.max(0, bounds[1]);
    bounds[2] = Math.min(width, bounds[2]);
    bounds[3] = Math.min(height, bounds[3]);
    const local =
      matrix.x || matrix.y || matrix.rotation || matrix.scale !== 1
        ? localCut(mark, points, radius)
        : mask;
    if (
      touchesStroke(stroke, local, engine.filter, stroke.brush, area, ctx, bounds, {
        x: 0,
        y: 0,
        scale: localScale,
        ratio: 1,
        visible: matrix.rotation
          ? (u, v) => {
              const [px, py] = apply(matrix, [u, v]);
              return px >= 0 && px <= width && py >= 0 && py <= height;
            }
          : undefined,
      })
    )
      hits.push(mark);
  }
  return hits;
}

export function localCut(mark: Mark, points: InkPoint[], radius: number) {
  const fromPage = inverse(mark.matrix);
  return cutMask(
    points.map(point => apply(fromPage, point)),
    radius / mark.matrix.scale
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
