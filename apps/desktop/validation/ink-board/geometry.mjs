import { createFilter, usesContour } from "../../../../packages/ink/validation/shared.mjs";
import { makeStroke } from "../../../../packages/ink/validation/fixtures.mjs";
import { defaults, boundedOutline, cutMask } from "../../../../packages/ink/validation/session.mjs";
import {
  filtersFor,
  hitPoint,
  outline,
  strokeGeometry,
  selectedBy,
  line,
  touchesStroke,
  eraseBounds,
} from "../../../../packages/ink/validation/paper.mjs";
import { packOriginal, openOriginal, joinOriginal } from "./original.mjs";
import { WHITEBOARD_LIMITS } from "@tau/collaboration";
const wasm = new WebAssembly.Module(Uint8Array.from(atob(__INK_WASM__), c => c.charCodeAt(0)));
const filter = createFilter(wasm);
// 远端绘制和命中不能重置手势中的滤波器。
const liveFilter = createFilter(wasm);
const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true });

const palette = ["#332e2b", "#bb502d", "#247864", "#3564a2", "#b04162", "#f2b022"];
export const type = "lab.ink.stroke";

// 仅压缩 SVG 显示坐标，命中、文档与轮廓仍用原始浮点。
const units = 1024;
export const svgScale = 1 / units;
const unit = value => Math.round(value * units);
function pathData(rows, start = 0, end = rows.length) {
  let d = "";
  outline(
    rows,
    end,
    {
      moveTo(x, y) {
        d += "M" + unit(x) + " " + unit(y);
      },
      lineTo(x, y) {
        d += " " + unit(x) + " " + unit(y);
      },
      arc(x, y, r) {
        const radius = Math.max(1, unit(r));
        const a = "a" + radius + " " + radius + " 0 1 1 ";
        d += a + -2 * radius + " 0" + a + 2 * radius + " 0";
      },
      closePath() {
        d += "Z";
      },
    },
    start
  );
  return d;
}

export function previewPath(tool, color, width) {
  const config = filtersFor({ tool, scale: 1 }, boundedOutline.mode, {
    ...defaults,
    ...boundedOutline,
    width,
  });
  const contour = usesContour(config.mode, tool);
  let consumed = 0,
    previous = new Float32Array(),
    tail = "",
    building = "";
  const frozen = [];
  return raw => {
    if (raw.length > consumed) {
      const filtered = liveFilter(raw.slice(consumed), config, consumed === 0);
      const buffer = new Float32Array(previous.length + filtered.length);
      buffer.set(previous);
      buffer.set(filtered, previous.length);
      const { rows, stable } = contour
        ? liveFilter.envelopeTail(buffer, previous.length / 4)
        : { rows: buffer, stable: buffer.length };
      building += pathData(rows, consumed ? 4 : 0, stable);
      if (building.length >= 16384) {
        frozen.push(building);
        building = "";
      }
      tail = pathData(rows, stable);
      previous = buffer.slice(contour ? -16 : -4);
      consumed = raw.length;
    }
    return {
      parts: [...frozen, building + tail],
      fill: palette[tool === "high" ? 5 : color],
      opacity: tool === "high" ? 0.43 : 1,
    };
  };
}

function shape(stroke) {
  const {
    rows,
    bounds: [left, top, right, bottom],
  } = strokeGeometry(stroke, filter, stroke.brush);
  let path;
  return {
    stroke,
    left,
    top,
    width: right - left,
    height: bottom - top,
    get path() {
      return (path ??= pathData(rows));
    },
    fill: palette[stroke.color],
    opacity: stroke.tool === "high" ? 0.43 : 1,
  };
}

export function ink(rows, source, tool, color, width) {
  const stroke = makeStroke(rows, tool, color, 1, source);
  stroke.brush = { ...defaults, ...boundedOutline, width };
  return shape(stroke);
}

export function packet(stroke, legacy = false) {
  return packOriginal(filter, stroke, legacy);
}

// 校验只解码采样，绘制或命中时才生成几何。按总样本数限制长期驻留的轮廓。
const originals = new Map();
let samples = 0;
const maxSamples = 80000;
function original(body) {
  const known = originals.get(body);
  if (known) {
    originals.delete(body);
    originals.set(body, known);
    return known;
  }
  const stroke = openOriginal(filter, body);
  const value = { stroke, length: stroke.rows.length / 4 };
  if (value.length > maxSamples) return value;
  while (originals.size >= 1500 || samples + value.length > maxSamples) {
    const oldest = originals.keys().next().value;
    samples -= originals.get(oldest).length;
    originals.delete(oldest);
  }
  samples += value.length;
  originals.set(body, value);
  return value;
}

export function validateInk(data) {
  const base = original(joinOriginal(data));
  const cuts = [];
  for (const [key, raw] of Object.entries(data)) {
    if (key === "ink" || key.startsWith("part-")) continue;
    if (
      !/^cut-[0-9a-f-]{36}$/.test(key) ||
      typeof raw !== "string" ||
      raw.length > WHITEBOARD_LIMITS.patchBytes
    )
      throw Error("未知的笔迹字段");
    const { points, radius } = JSON.parse(raw);
    if (
      !(Number.isFinite(radius) && radius > 0 && radius <= 200) ||
      !Array.isArray(points) ||
      !points.length ||
      !points.every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite))
    )
      throw Error("切口无效");
    cuts.push(cutMask(points, radius));
  }
  return { base, cuts };
}

export function readInk(data) {
  const { base, cuts } = validateInk(data);
  const geometry = (base.geometry ??= shape(base.stroke));
  if (!cuts.length) return geometry;
  const { left, top, width, height, fill, opacity } = geometry;
  return {
    left,
    top,
    width,
    height,
    fill,
    opacity,
    get path() {
      return geometry.path;
    },
    stroke: { ...base.stroke, cuts },
  };
}

export function hit(data, x, y) {
  const { stroke, left, top } = readInk(data);
  return hitPoint(stroke, x + left, y + top, filter, stroke.brush, ctx);
}

// 只去掉不可能触笔的前缀和后缀。离开后再返回的中段不能直接连成一条弦。
function relevant(points, radius, width, height) {
  const overlap = ([x, y], [u, v]) =>
    Math.min(x, u) <= width + radius &&
    Math.max(x, u) >= -radius &&
    Math.min(y, v) <= height + radius &&
    Math.max(y, v) >= -radius;
  let start = 0,
    end = points.length - 1;
  while (start < end && !overlap(points[start], points[start + 1])) start++;
  while (end > start && !overlap(points[end], points[end - 1])) end--;
  return points.slice(start, end + 1);
}

export function intersects(data, points, radius, zoom, cut) {
  const { stroke, left, top, width, height } = readInk(data);
  const local = (radius ? relevant(points, radius, width, height) : points).map(([x, y]) => [
    x + left,
    y + top,
  ]);
  if (!radius) return selectedBy(stroke, line(local), filter, stroke.brush, ctx);
  const mask = cutMask(local, radius);
  const viewport = { x: 1 - left * zoom, y: 1 - top * zoom, scale: zoom, ratio: 1 };
  const area = { width: Math.ceil(width * zoom) + 2, height: Math.ceil(height * zoom) + 2 };
  if (
    !touchesStroke(
      stroke,
      mask,
      filter,
      stroke.brush,
      area,
      ctx,
      eraseBounds(local, radius),
      viewport
    )
  )
    return null;
  return cut ? JSON.stringify({ points: local, radius }) : true;
}
