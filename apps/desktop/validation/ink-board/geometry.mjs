import { createFilter, usesContour } from "../../../../packages/ink/validation/shared.mjs";
import { makeStroke } from "../../../../packages/ink/validation/fixtures.mjs";
import {
  defaults,
  boundedOutline,
  detailedOutline,
  cutMask,
} from "../../../../packages/ink/validation/session.mjs";
import {
  filtersFor,
  hitPoint,
  outline,
  strokeGeometry,
  strokeBounds,
  selectedBy,
  touchesStroke,
  eraseBounds,
} from "../../../../packages/ink/validation/paper.mjs";
import { packOriginal, openOriginal, joinOriginal } from "./original.mjs";
import { ContourReducer } from "./contour.mjs";
import { WHITEBOARD_LIMITS } from "@tau/collaboration";
const wasm = new WebAssembly.Module(Uint8Array.from(atob(__INK_WASM__), c => c.charCodeAt(0)));
const filter = createFilter(wasm);
// 远端绘制和命中不能重置手势中的滤波器。
const liveFilter = createFilter(wasm);
const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true });

const palette = ["#332e2b", "#bb502d", "#247864", "#3564a2", "#b04162", "#f2b022"];
export const type = "lab.ink.stroke";
// 旧的未提交手势没有大小字段，按当时的直径恢复。
export function eraserRadius(mode, zoom, size = 24) {
  return mode === "cut" || mode === "remove" ? Math.min(200, size / (2 * zoom)) : 0;
}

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

function brushFor(tool, width, reader) {
  const profile = tool === "pen" && reader === "current" ? detailedOutline : boundedOutline;
  return { ...defaults, ...profile, width };
}

export function previewPath(tool, color, width, reader = "current", level = 1) {
  const brush = brushFor(tool, width, reader);
  const config = filtersFor({ tool, scale: 1 }, brush.mode, brush);
  const contour = usesContour(config.mode, tool);
  let consumed = 0,
    scratch = new Float32Array(256),
    tail = "",
    building = "";
  const frozen = [];
  const fixedBounds = strokeBounds([]);
  let bounds = fixedBounds;
  const stablePath = new ContourReducer(level);
  const transient = new ContourReducer(level);
  return raw => {
    if (raw.length > consumed) {
      const { rows, stable } = liveFilter.preview(raw, consumed, config, contour);
      if (scratch.length < rows.length + 8) scratch = new Float32Array(rows.length + 8);
      const offset = consumed ? 4 : 0;
      strokeBounds(rows, fixedBounds, offset, stable);
      bounds = strokeBounds(rows, fixedBounds.slice(), stable);
      building += pathData(stablePath.append(rows, offset, stable, false, scratch), offset);
      if (building.length >= 4096) {
        frozen.push(building);
        building = "";
      }
      Object.assign(transient, stablePath);
      tail = pathData(transient.append(rows, stable, rows.length, true, scratch), 4);
      consumed = raw.length;
    }
    return {
      level,
      bounds,
      parts: [...frozen, building + tail],
      fill: palette[tool === "high" ? 5 : color],
      opacity: tool === "high" ? 0.43 : 1,
    };
  };
}

function shape(stroke, live) {
  const [left, top, right, bottom] = (live ?? strokeGeometry(stroke, filter, stroke.brush)).bounds;
  let level = live?.level;
  let path = live?.parts.join("");
  // 每笔只缓存当前显示精度。跨档重建从完整几何开始，不在上次简化结果上继续减点。
  function pathAt(next) {
    if (level !== next) {
      const { rows } = strokeGeometry(stroke, filter, stroke.brush);
      path = pathData(new ContourReducer(next).append(rows));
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
    fill: palette[stroke.color],
    opacity: stroke.tool === "high" ? 0.43 : 1,
  };
}

export function ink(rows, source, tool, color, width, reader = "current", live) {
  const stroke = makeStroke(rows, tool, color, 1, source);
  stroke.brush = brushFor(tool, width, reader);
  // 与移动端共用短划判定，保护轻压负号。判断只发生在首次写入时。
  if (
    reader === "current" &&
    tool !== "high" &&
    source === "笔" &&
    rows.at(-2) === 0 &&
    filter.shortenedLine(
      stroke.rows,
      undefined,
      filtersFor(stroke, stroke.brush.mode, stroke.brush)
    )
  )
    stroke.brush = { ...stroke.brush, mode: 0 };
  return shape(stroke, stroke.brush.mode === 0 ? undefined : live);
}

export function packet(stroke, legacy = false, geometry) {
  const body = packOriginal(filter, stroke, legacy);
  // 紧凑编码已由核心校验且无损。把刚落下的轮廓交给同一个有界缓存。
  if (!legacy && geometry) original(body, geometry);
  return body;
}

// 校验只解码采样，绘制或命中时才生成几何。按总样本数限制长期驻留的轮廓。
const originals = new Map();
let samples = 0;
const maxSamples = 80000;
function original(body, geometry) {
  const known = originals.get(body);
  if (known) {
    originals.delete(body);
    originals.set(body, known);
    return known;
  }
  const stroke = geometry?.stroke ?? openOriginal(filter, body);
  const value = { stroke, geometry, length: stroke.rows.length / 4 };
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
    if (key === "tint" && Number.isInteger(raw) && raw >= 0 && raw < palette.length) continue;
    if (key === "tipWidth" && Number.isFinite(raw) && raw >= 1 && raw <= 22) continue;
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

export function appearance(data) {
  const source = original(joinOriginal(data)).stroke;
  return { color: data.tint ?? source.color, width: data.tipWidth ?? source.brush.width };
}

// 改色不必构造轮廓，改宽也不必解析全部切口。
export function geometryFor(data, base = original(joinOriginal(data))) {
  let geometry = (base.geometry ??= shape(base.stroke));
  if (data.tipWidth !== undefined && data.tipWidth !== base.stroke.brush.width) {
    if (base.resized?.stroke.brush.width !== data.tipWidth)
      base.resized = shape({
        ...base.stroke,
        brush: { ...base.stroke.brush, width: data.tipWidth },
      });
    geometry = base.resized;
  }
  return geometry;
}

export function readInk(data) {
  const { base, cuts } = validateInk(data);
  const geometry = geometryFor(data, base);
  if (!cuts.length && data.tint === undefined) return geometry;
  const { left, top, width, height, opacity, stroke } = geometry;
  const color = data.tint ?? stroke.color;
  return {
    left,
    top,
    width,
    height,
    fill: palette[color],
    opacity,
    pathAt: geometry.pathAt,
    get path() {
      return geometry.path;
    },
    stroke: { ...stroke, color, cuts },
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

export function inLasso(data, lasso, x, y, width, height) {
  const covered = lasso.covers(x, y, x + width, y + height);
  if (covered === false || (covered && !Object.keys(data).some(key => key.startsWith("cut-"))))
    return covered;
  const { stroke, left, top } = readInk(data);
  ctx.resetTransform();
  return selectedBy(stroke, lasso, filter, stroke.brush, ctx, x - left, y - top);
}

export function intersects(data, points, radius, zoom, cut) {
  const { stroke, left, top, width, height } = readInk(data);
  const local = relevant(points, radius, width, height).map(([x, y]) => [x + left, y + top]);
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
