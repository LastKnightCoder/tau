import {
  createInkEngine,
  createFixedStroke,
  type InkCut,
  createStroke,
  createSvgPreview,
  highlighterOpacity,
  naturalBrush,
  svgPath,
  type InkBrush,
  type InkEngine,
  type InkPreview,
  type InkRows,
  type InkPoint,
  type PreparedFixedStroke,
  type InkLasso,
  type InkStroke,
  type InkTool,
} from "@tau/ink";
import {
  cutMask,
  hitPoint,
  selectedBy,
  touchesStroke,
  eraseBounds,
  type InkHitContext,
} from "@tau/ink/canvas";

export { detailLevel as inkDetailLevel, svgScale as inkSvgScale } from "@tau/ink";

// 只去掉不可能触笔的前缀和后缀。离开后再返回的中段不能直接连成一条弦。
function relevant(points: InkPoint[], radius: number, width: number, height: number) {
  const overlap = ([x, y]: InkPoint, [u, v]: InkPoint) =>
    Math.min(x, u) <= width + radius &&
    Math.max(x, u) >= -radius &&
    Math.min(y, v) <= height + radius &&
    Math.max(y, v) >= -radius;
  let start = 0,
    end = points.length - 1;
  while (start < end && !overlap(points[start], points[start + 1])) start++;
  while (end > start && !overlap(points[end], points[end - 1])) end--;
  return start === 0 && end === points.length - 1 ? points : points.slice(start, end + 1);
}

// 宿主决定新笔颜色、选择范围和提交方式。几何以落笔点为原点，画板的平移不改变原笔。
export function createWhiteboardInk(source: WebAssembly.Module | BufferSource | InkEngine) {
  const engine = "beginStroke" in source ? source : createInkEngine(source);
  const snapshots = new WeakMap<
    InkPreview,
    { rows: InkRows; length: number; tool: InkTool; brush: InkBrush }
  >();
  type Shape = ReturnType<typeof shape> | ReturnType<typeof fixedShape>;

  function fixedShape(
    outline: InkPoint[] | PreparedFixedStroke,
    width: number,
    height: number,
    opacity: number,
    cuts: InkCut[]
  ) {
    const stroke = createFixedStroke(outline, cuts);
    return {
      stroke,
      left: 0,
      top: 0,
      width,
      height,
      opacity,
      pathAt: () => stroke.geometry.path,
      svgScale: 1,
    };
  }

  function shape(stroke: InkStroke, live?: InkPreview) {
    const [left, top, right, bottom] = (live ?? engine.geometry(stroke)).bounds;
    let level = live?.level;
    let path = live?.parts.join("");
    // 每笔只缓存当前显示精度。跨档重建从完整几何开始，避免累积减点误差。
    function pathAt(next: number) {
      if (level !== next || path === undefined) {
        path = svgPath(engine.geometry(stroke).rows, next);
        level = next;
      }
      return path;
    }
    return {
      stroke,
      left,
      top,
      width: right - left,
      height: bottom - top,
      pathAt,
      get path() {
        return pathAt(1);
      },
      opacity: stroke.tool === "high" ? highlighterOpacity : 1,
    };
  }

  function preview(tool: InkTool, brush: InkBrush, level: number) {
    const style = { ...brush };
    const session = createSvgPreview(engine, tool, style, level);
    return {
      close: session.close,
      update(rows: InkRows) {
        const snapshot = {
          ...session.update(rows),
          opacity: tool === "high" ? highlighterOpacity : 1,
        };
        snapshots.set(snapshot, { rows, length: rows.length, tool, brush: style });
        return snapshot;
      },
    };
  }

  function finish(input: {
    rows: InkRows;
    tool: InkTool;
    source: string;
    color: number;
    pen: boolean;
    brush: InkBrush;
    preview?: InkPreview;
  }) {
    const { rows, tool, source, color, pen, brush } = input;
    const original = createStroke(rows, tool, color, 1, source);
    const resolved = engine.completedBrush(original.rows, tool, brush, pen);
    // 抬笔可能多带一批点。只有同一接触的完整预览且实际笔刷未变时才可复用。
    const cached = input.preview && snapshots.get(input.preview);
    const reuse =
      cached?.rows === rows &&
      cached.length === rows.length &&
      cached.tool === tool &&
      cached.brush.mode === resolved.mode &&
      cached.brush.width === resolved.width &&
      cached.brush.response === resolved.response &&
      cached.brush.curve === resolved.curve &&
      cached.brush.motionScale === resolved.motionScale &&
      cached.brush.beta === resolved.beta;
    return shape({ ...original, brush: { ...resolved } }, reuse ? input.preview : undefined);
  }

  function hit(ctx: InkHitContext, { stroke, left, top }: Shape, x: number, y: number) {
    return hitPoint(
      stroke,
      x + left,
      y + top,
      engine.filter,
      stroke.kind === "fixed" ? undefined : stroke.brush,
      ctx
    );
  }

  function selected(
    ctx: InkHitContext,
    { stroke, left, top }: Shape,
    lasso: InkLasso,
    x: number,
    y: number
  ) {
    ctx.resetTransform();
    return selectedBy(
      stroke,
      lasso,
      engine.filter,
      stroke.kind === "fixed" ? undefined : stroke.brush,
      ctx,
      x - left,
      y - top
    );
  }

  function eraserContact(
    ctx: InkHitContext,
    { stroke, left, top, width, height }: Shape,
    points: InkPoint[],
    radius: number,
    zoom: number
  ) {
    const local = relevant(points, radius, width, height).map(([x, y]): InkPoint => [
      x + left,
      y + top,
    ]);
    const mask = cutMask(local, radius);
    const viewport = { x: 1 - left * zoom, y: 1 - top * zoom, scale: zoom, ratio: 1 };
    const area = { width: Math.ceil(width * zoom) + 2, height: Math.ceil(height * zoom) + 2 };
    if (
      !touchesStroke(
        stroke,
        mask,
        engine.filter,
        stroke.kind === "fixed" ? undefined : stroke.brush,
        area,
        ctx,
        eraseBounds(local, radius),
        viewport
      )
    )
      return null;
    return { points: local, radius };
  }

  return {
    naturalBrush,
    fitShape: engine.fitShape,
    outline: ({ stroke }: Shape) =>
      stroke.kind === "fixed" ? stroke.geometry.outline : engine.geometry(stroke).outline,
    fixedShape,
    preview,
    finish,
    shape,
    hit,
    selected,
    eraserContact,
    releasePreview: engine.releasePreview,
  };
}
