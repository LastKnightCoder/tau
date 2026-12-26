import type { InkPoint } from "@tau/ink";
import type { WhiteboardElementSnapshot } from "@tau/collaboration";
import type { HandwriteInputPoint } from "../utils/HandwriteUtil";
import type { StoredBrush } from "./pressure";
import { penTools } from "./preferences";

type Stroke = Pick<WhiteboardElementSnapshot, "data" | "style">;
type Segmented = Stroke & { children: readonly Pick<WhiteboardElementSnapshot, "type" | "data">[] };
export type Sample = HandwriteInputPoint & { time: number };
export type Frame = { x: number; y: number; width: number; height: number };
export const segment = "host.whiteboard.stroke-segment";
const invalid = () => new Error("这笔手写数据不完整，已保留原稿");

export function readAppearance(node: Stroke) {
  const { data, style } = node;
  const color = style.themeColorId ?? "neutral",
    opacity = style.opacity ?? 1,
    width = data.tipWidth ?? style.size ?? 8;
  if (
    typeof color !== "string" ||
    typeof opacity !== "number" ||
    opacity < 0 ||
    opacity > 1 ||
    typeof width !== "number" ||
    !(width > 0 && width <= 64)
  )
    throw invalid();
  return { color, opacity, width };
}

export function checkBrush(node: Stroke, meta: StoredBrush) {
  if (
    !meta ||
    meta.version !== 1 ||
    !penTools.includes(meta.tool) ||
    !node.data.segmented ||
    !Number.isSafeInteger(meta.count) ||
    meta.count < 1 ||
    typeof meta.pen !== "boolean" ||
    !meta.brush ||
    (meta.brush.motionScale !== undefined &&
      (meta.pen ||
        meta.tool !== "pen" ||
        !Number.isFinite(meta.brush.motionScale) ||
        meta.brush.motionScale <= 0)) ||
    ![meta.brush.width, meta.brush.mode, meta.brush.response, meta.brush.beta].every(
      Number.isFinite
    ) ||
    meta.brush.width <= 0 ||
    meta.brush.width > 64
  )
    throw invalid();
}

// 解码器已检查有限性，压力和时间仍以原始双精度检查。
export function checkSampleRows(packed: Float64Array, columns: 3 | 4) {
  let time = 0;
  for (let i = 0; i < packed.length; i += columns) {
    if (packed[i + 2] < 0 || packed[i + 2] > 1) throw invalid();
    if (columns === 4) {
      if (packed[i + 3] < time) throw invalid();
      time = packed[i + 3];
    }
  }
}

export function checkedSamples(node: Segmented, meta: StoredBrush, packed?: Float64Array) {
  checkBrush(node, meta);
  if (packed) {
    if (packed.length !== meta.count * 4) throw invalid();
    checkSampleRows(packed, 4);
    return packed;
  }
  const points: Sample[] = [];
  for (const child of node.children) {
    if (child.type !== segment || !Array.isArray(child.data.points) || !child.data.points.length)
      throw invalid();
    for (const item of child.data.points) {
      const p = item as Sample;
      if (
        !p ||
        ![p.x, p.y, p.pressure, p.time].every(Number.isFinite) ||
        p.time < (points.at(-1)?.time ?? 0) ||
        p.pressure < 0 ||
        p.pressure > 1
      )
        throw invalid();
      points.push(p);
    }
  }
  if (points.length !== meta.count) throw invalid();
  return points;
}

export function checkStrokeFields(
  node: Pick<WhiteboardElementSnapshot, "data" | "style" | "geometry">
) {
  readAppearance(node);
  const frame = node.data.inkStroke === undefined ? node.geometry : undefined;
  for (const [key, value] of Object.entries(node.data))
    if (key.startsWith("cut-")) readCut(value, frame);
}

export function readCut(value: unknown, frame?: Frame) {
  if (typeof value !== "string") throw invalid();
  const {
    points,
    radius,
    frame: prior,
  } = JSON.parse(value) as { points: InkPoint[]; radius: number; frame?: Frame };
  if (
    !Array.isArray(points) ||
    !points.length ||
    !points.every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite)) ||
    !Number.isFinite(radius) ||
    radius <= 0 ||
    !!frame !== !!prior
  )
    throw invalid();
  let matrix: DOMMatrix2DInit | undefined;
  if (frame && prior) {
    const a = frame.width / prior.width,
      d = frame.height / prior.height;
    const e = frame.x - prior.x * a,
      f = frame.y - prior.y * d;
    if (!(a > 0 && d > 0) || ![a, d, e, f].every(Number.isFinite)) throw invalid();
    if (a !== 1 || d !== 1 || e || f) matrix = { a, d, e, f };
  }
  return { points, radius, matrix };
}
