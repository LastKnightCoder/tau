import { cutMask } from "../../../../packages/ink/src/canvas.mjs";
import { createWhiteboardInk } from "@tau/whiteboard/extensions";
import { defaults, boundedOutline } from "../../../../packages/ink/validation/session.mjs";
import { createExchangeCodec } from "../../../../packages/ink/validation/codec.mjs";
import { packOriginal, openOriginal, joinOriginal } from "./original.mjs";
import { WHITEBOARD_LIMITS } from "@tau/collaboration";

const wasm = new WebAssembly.Module(Uint8Array.from(atob(__INK_WASM__), c => c.charCodeAt(0)));
export const board = createWhiteboardInk(wasm);
const codec = createExchangeCodec(wasm);
const hitContext = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
if (!hitContext) throw Error("无法创建笔迹命中画布");
export const ctx = hitContext;

export const palette = ["#332e2b", "#bb502d", "#247864", "#3564a2", "#b04162", "#f2b022"];
export const type = "lab.ink.stroke";
// 旧的未提交手势没有大小字段，按当时的直径恢复。
export function eraserRadius(mode, zoom, size = 24) {
  return mode === "cut" || mode === "remove" ? Math.min(200, size / (2 * zoom)) : 0;
}

function brushFor(tool, width, reader) {
  return tool === "pen" && reader === "current"
    ? board.naturalBrush(width)
    : { ...defaults, ...boundedOutline, width };
}

export function previewPath(tool, color, width, reader = "current", level = 1) {
  const preview = board.preview(tool, brushFor(tool, width, reader), level);
  const fill = palette[tool === "high" ? 5 : color];
  return {
    close: preview.close,
    update(rows) {
      return Object.assign(preview.update(rows), { fill });
    },
  };
}

function colored(geometry) {
  return Object.assign(geometry, { fill: palette[geometry.stroke.color] });
}

export function ink(rows, source, tool, color, width, reader = "current", live) {
  return colored(
    board.finish({
      rows,
      source,
      tool,
      color,
      pen: reader === "current" && source === "笔",
      brush: brushFor(tool, width, reader),
      preview: live,
    })
  );
}

export function packet(stroke, legacy = false, geometry) {
  const body = packOriginal(codec, stroke, legacy);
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
  const stroke = geometry?.stroke ?? openOriginal(codec, body);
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

// 新旧笔共用增量外观字段和按手势独立的切口。旧笔额外保存落刀时原框的局部变换。
export function readCuts(data, frame) {
  const cuts = [];
  for (const [key, raw] of Object.entries(data)) {
    if (frame && !["tint", "tipWidth", "inkOpacity"].includes(key) && !key.startsWith("cut-"))
      continue;
    if (key === "ink" || key.startsWith("part-")) continue;
    if (key === "tint" && Number.isInteger(raw) && raw >= 0 && raw < palette.length) continue;
    if (key === "tipWidth" && Number.isFinite(raw) && raw >= 1 && raw <= 22) continue;
    if (key === "inkOpacity" && Number.isFinite(raw) && raw > 0 && raw <= 1) continue;
    if (
      !/^cut-[0-9a-f-]{36}$/.test(key) ||
      typeof raw !== "string" ||
      raw.length > WHITEBOARD_LIMITS.patchBytes
    )
      throw Error("未知的笔迹字段");
    const { points, radius, frame: before } = JSON.parse(raw);
    if (
      !(Number.isFinite(radius) && radius > 0 && radius <= 200) ||
      !Array.isArray(points) ||
      !points.length ||
      !points.every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite))
    )
      throw Error("切口无效");
    let transform;
    if (frame) {
      if (
        !before ||
        ![before.x, before.y, before.width, before.height].every(Number.isFinite) ||
        before.width <= 0 ||
        before.height <= 0
      )
        throw Error("旧笔切口缺少坐标范围");
      const a = frame.width / before.width,
        d = frame.height / before.height;
      const e = frame.x - before.x * a,
        f = frame.y - before.y * d;
      if (![a, d, e, f].every(Number.isFinite)) throw Error("切口变换无效");
      if (a !== 1 || d !== 1 || e || f) transform = { a, d, e, f };
    } else if (before !== undefined) throw Error("切口不匹配");
    cuts.push(cutMask(points, radius, transform));
  }
  return cuts;
}

export function validateInk(data) {
  return { base: original(joinOriginal(data)), cuts: readCuts(data) };
}

export function appearance(data) {
  const source = original(joinOriginal(data)).stroke;
  return { color: data.tint ?? source.color, width: data.tipWidth ?? source.brush.width };
}

// 改色不必构造轮廓，改宽也不必解析全部切口。
export function geometryFor(data, base = original(joinOriginal(data))) {
  let geometry = (base.geometry ??= colored(board.shape(base.stroke)));
  if (data.tipWidth !== undefined && data.tipWidth !== base.stroke.brush.width) {
    if (base.resized?.stroke.brush.width !== data.tipWidth)
      base.resized = colored(
        board.shape({
          ...base.stroke,
          brush: { ...base.stroke.brush, width: data.tipWidth },
        })
      );
    geometry = base.resized;
  }
  return geometry;
}

export function readInk(data) {
  const { base, cuts } = validateInk(data);
  const geometry = geometryFor(data, base);
  if (!cuts.length && data.tint === undefined && data.inkOpacity === undefined) return geometry;
  const { left, top, width, height, opacity, stroke } = geometry;
  const color = data.tint ?? stroke.color;
  return {
    left,
    top,
    width,
    height,
    fill: palette[color],
    opacity: data.inkOpacity ?? opacity,
    pathAt: geometry.pathAt,
    get path() {
      return geometry.path;
    },
    stroke: { ...stroke, color, cuts },
  };
}

export function hit(data, x, y) {
  return board.hit(ctx, readInk(data), x, y);
}

export function inLasso(data, lasso, x, y, width, height) {
  const covered = lasso.covers(x, y, x + width, y + height);
  if (covered === false || (covered && !Object.keys(data).some(key => key.startsWith("cut-"))))
    return covered;
  return board.selected(ctx, readInk(data), lasso, x, y);
}

export function intersects(data, points, radius, zoom, cut) {
  const contact = board.eraserContact(ctx, readInk(data), points, radius, zoom);
  if (!contact) return null;
  return cut ? JSON.stringify(contact) : true;
}
