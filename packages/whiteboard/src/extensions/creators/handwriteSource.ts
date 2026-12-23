import { isEqual } from "lodash";
import { adjustFixedWidth, type InkPoint } from "@tau/ink";
import type { WhiteboardElement, WhiteboardGeometry } from "../authorTypes";
import {
  getDefaultHandwriteStyle,
  getPointsBounds,
  normalizeOutline,
  normalizePoints,
  buildStrokeOutline,
  handwriteFill,
  type HandwriteInputPoint,
  type HandwriteStyle,
} from "../../utils/HandwriteUtil";
import { boxCenter, rotatePoint, unflipPoint } from "../../utils/tilt";

type Source = Pick<WhiteboardElement, "id" | "style" | "data" | "children">;
const invalid = () => new Error("旧手写数据不完整，已保留原笔");
function sample(value: unknown): value is HandwriteInputPoint {
  if (!value || typeof value !== "object") return false;
  return (
    "x" in value &&
    Number.isFinite(value.x) &&
    "y" in value &&
    Number.isFinite(value.y) &&
    "pressure" in value &&
    typeof value.pressure === "number" &&
    value.pressure >= 0 &&
    value.pressure <= 1
  );
}

function styleFor(value: Source["style"]): HandwriteStyle {
  const style = { ...getDefaultHandwriteStyle(), ...value };
  if (
    typeof style.themeColorId !== "string" ||
    !Number.isFinite(style.size) ||
    style.size <= 0 ||
    ![style.thinning, style.smoothing, style.streamline, style.opacity].every(
      v => typeof v === "number" && v >= 0 && v <= 1
    ) ||
    ![style.startCap, style.endCap, style.simulatePressure].every(v => typeof v === "boolean")
  )
    throw invalid();
  return style;
}

function segments(node: Source) {
  const points: HandwriteInputPoint[] = [];
  for (const part of node.children ?? []) {
    const batch = part.data.points;
    if (part.type !== "host.whiteboard.stroke-segment" || !Array.isArray(batch) || !batch.length)
      throw invalid();
    for (const item of batch) {
      if (!sample(item)) throw invalid();
      points.push(item);
    }
  }
  if (points.length < 2) throw invalid();
  return points;
}

function decode(node: Source, style: HandwriteStyle) {
  const { data } = node;
  if (data.segmented !== undefined && typeof data.segmented !== "boolean") throw invalid();
  if (data.segmented) {
    const points = segments(node);
    const outline = buildStrokeOutline(points, style);
    const bounds = getPointsBounds(outline);
    if (!bounds) throw invalid();
    return { points: normalizePoints(points, bounds), outline: normalizeOutline(outline, bounds) };
  }
  // 旧属性编辑可把本笔改为直接存储，原子段仍可能存在。
  const outline: InkPoint[] = [];
  const points: HandwriteInputPoint[] = [];
  if (!Array.isArray(data.outline) || data.outline.length < 3) throw invalid();
  for (const point of data.outline) {
    if (!Array.isArray(point) || point.length !== 2) throw invalid();
    const [x, y] = point;
    if (
      typeof x !== "number" ||
      typeof y !== "number" ||
      !Number.isFinite(x) ||
      !Number.isFinite(y)
    )
      throw invalid();
    outline.push([x, y]);
  }
  if (data.points !== undefined && !Array.isArray(data.points)) throw invalid();
  for (const item of data.points ?? []) {
    if (!sample(item)) throw invalid();
    points.push(item);
  }
  return { outline, points };
}

// 缓存属于一次文档装配。移动、主题、颜色或切口改变均不需要重新拟合原笔。
export function createHandwriteReader() {
  const cache = new Map<string, { key: unknown[]; value: ReturnType<typeof decode> }>();
  const inputs = new WeakMap<Source, ReturnType<typeof decode>>();
  function validateSegments(node: Source) {
    styleFor(node.style);
    segments(node);
  }
  function read(node: Source) {
    const style = styleFor(node.style);
    const known = inputs.get(node);
    if (known) return projected({ ...known, style });
    const key =
      node.data.segmented === true
        ? [
            node.children?.map(p => [p.type, p.data.points]),
            style.size,
            style.thinning,
            style.smoothing,
            style.streamline,
            style.simulatePressure,
            style.startCap,
            style.endCap,
          ]
        : [node.data.segmented, node.data.points, node.data.outline];
    let original = cache.get(node.id);
    if (!original || !isEqual(original.key, key)) {
      original = { key, value: decode(node, style) };
      cache.set(node.id, original);
    }
    inputs.set(node, original.value);
    return projected({ ...original.value, style });
  }
  // 改宽后元素框仍包住整条路径。记录原框到新框的变换，切口继续相对原笔定位。
  type SourceGeometry = ReturnType<typeof decode>;
  const resized = new WeakMap<
    InkPoint[],
    { factor: number; controls: InkPoint[]; bounds: number[] }
  >();
  function profile(source: SourceGeometry, factor: number) {
    if (factor === 1) return { controls: source.outline, bounds: [0, 0, 1, 1] };
    const prior = resized.get(source.outline);
    if (prior?.factor === factor) return prior;
    const controls = adjustFixedWidth(
      source.outline,
      source.points.map(({ x, y }) => [x, y]),
      factor
    );
    const bounds = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [x, y] of controls) {
      bounds[0] = Math.min(bounds[0], x);
      bounds[1] = Math.min(bounds[1], y);
      bounds[2] = Math.max(bounds[2], x);
      bounds[3] = Math.max(bounds[3], y);
    }
    const value = { factor, controls, bounds };
    resized.set(source.outline, value);
    return value;
  }
  function fit(source: SourceGeometry, box: WhiteboardGeometry, factor: number) {
    const {
      controls,
      bounds: [left, top, right, bottom],
    } = profile(source, factor);
    const width = box.width / (right - left),
      height = box.height / (bottom - top);
    if (![width, height].every(v => Number.isFinite(v) && v > 0)) throw invalid();
    const frame = { x: -left * width, y: -top * height, width, height };
    return {
      frame,
      outline: controls.map(([x, y]): InkPoint => [(x - left) * width, (y - top) * height]),
    };
  }
  function resize(
    source: SourceGeometry,
    node: Pick<WhiteboardElement, "geometry" | "data">,
    factor: number,
    next: number
  ) {
    const { geometry: box, data } = node;
    const { frame } = fit(source, box, factor);
    const {
      bounds: [left, top, right, bottom],
    } = profile(source, next);
    const resized = {
      ...box,
      x: box.x + frame.x + left * frame.width,
      y: box.y + frame.y + top * frame.height,
      width: (right - left) * frame.width,
      height: (bottom - top) * frame.height,
    };
    if (!box.rotation && !data.flipX && !data.flipY) return resized;
    // 改宽可能造成两侧不等量扩张，须把新中心绕原中心变回世界坐标。
    const shifted = unflipPoint(
      { type: "handwrite", flipX: data.flipX, flipY: data.flipY },
      box,
      boxCenter(resized)
    );
    const center = rotatePoint(shifted, boxCenter(box), box.rotation);
    return { ...resized, x: center.x - resized.width / 2, y: center.y - resized.height / 2 };
  }
  function projected(node: SourceGeometry & { style: HandwriteStyle }) {
    const style = { ...getDefaultHandwriteStyle(), ...node.style };
    return {
      points: node.points,
      outline: node.outline,
      style,
      fill: handwriteFill(style, false),
      darkFill: handwriteFill(style, true),
    };
  }
  return {
    read,
    validateSegments,
    projected,
    fit,
    resize,
    forget: (id: string) => cache.delete(id),
    reuseCuts(before: Source, next: Source) {
      const original = inputs.get(before);
      if (original) inputs.set(next, original);
    },
    release(node: Source) {
      if (cache.get(node.id)?.value === inputs.get(node)) cache.delete(node.id);
      inputs.delete(node);
    },
  };
}

export function toHandwriteLocal(
  node: Pick<WhiteboardElement, "data" | "geometry">,
  [x, y]: InkPoint
): InkPoint {
  const box = node.geometry;
  if (!box.rotation && node.data.flipX !== true && node.data.flipY !== true)
    return [x - box.x, y - box.y];
  const point = box.rotation ? rotatePoint({ x, y }, boxCenter(box), -box.rotation) : { x, y };
  const local = unflipPoint(
    { flipX: node.data.flipX, flipY: node.data.flipY, type: "handwrite" },
    box,
    point
  );
  return [local.x - box.x, local.y - box.y];
}
