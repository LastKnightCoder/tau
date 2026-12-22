import { createFilter } from "../../../../packages/ink/validation/shared.mjs";
import { makeStroke } from "../../../../packages/ink/validation/fixtures.mjs";
import { defaults, boundedOutline, cutMask } from "../../../../packages/ink/validation/session.mjs";
import {
  hitPoint,
  outline,
  strokeGeometry,
  selectedBy,
  line,
  touchesStroke,
  eraseBounds,
} from "../../../../packages/ink/validation/paper.mjs";
import { StrokeIds } from "../../../../packages/ink/validation/document.mjs";
import { packSheet, unpackSheet } from "../../../../packages/ink/validation/transfer.mjs";

import { WHITEBOARD_LIMITS } from "@tau/collaboration";
const filter = createFilter(Uint8Array.from(atob(__INK_WASM__), c => c.charCodeAt(0)));
const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
const ids = new StrokeIds();
const palette = ["#332e2b", "#bb502d", "#247864", "#3564a2", "#b04162", "#f2b022"];
export const type = "lab.ink.stroke";

// The same disks and tangent edges as the Lab canvas, emitted as one SVG fill.
function pathData(rows) {
  let d = "";
  outline(rows, rows.length, {
    moveTo(x, y) {
      d += "M" + x + " " + y;
    },
    lineTo(x, y) {
      d += "L" + x + " " + y;
    },
    arc(x, y, r) {
      const a = "A" + r + " " + r + " 0 1 1 ";
      d += a + (x - r) + " " + y + a + (x + r) + " " + y;
    },
    closePath() {
      d += "Z";
    },
  });
  return d;
}

function shape(stroke) {
  const {
    rows,
    bounds: [left, top, right, bottom],
  } = strokeGeometry(stroke, filter, stroke.brush);
  return {
    stroke,
    left,
    top,
    width: right - left,
    height: bottom - top,
    path: pathData(rows),
    fill: palette[stroke.color],
    opacity: stroke.tool === "high" ? 0.43 : 1,
  };
}

export function ink(rows, source, tool, color, width) {
  const stroke = makeStroke(rows, tool, color, 1, source);
  stroke.brush = { ...defaults, ...boundedOutline, width };
  return shape(stroke);
}

export function packet(stroke) {
  const body = packSheet(filter, ids, [stroke], stroke.brush, "board", null);
  if (body.length > WHITEBOARD_LIMITS.patchBytes) throw Error("超出实验单笔容量，请分段书写");
  return body;
}

// Memoize immutable originals only. A cut, translation or undo cannot change a cached path.
const paths = new Map();
let characters = 0;
const pathBudget = 4 * 1024 * 1024;
function original(body) {
  if (typeof body !== "string" || body.length > WHITEBOARD_LIMITS.patchBytes)
    throw Error("原笔无效");
  if (!paths.has(body)) {
    const sheet = unpackSheet(filter, body);
    const [pen] = sheet.document.strokes;
    if (
      sheet.page !== "board" ||
      sheet.base !== null ||
      sheet.document.strokes.length !== 1 ||
      pen.dx ||
      pen.dy ||
      pen.cuts.length
    )
      throw Error("原笔必须独立于位移和切口");
    const result = shape(ids.restore(sheet.document).strokes[0]);
    if (result.path.length > pathBudget) return result;
    while (paths.size >= 96 || characters + result.path.length > pathBudget) {
      const oldest = paths.keys().next().value;
      characters -= paths.get(oldest).path.length;
      paths.delete(oldest);
    }
    paths.set(body, result);
    characters += result.path.length;
  }
  return paths.get(body);
}

export function readInk(data) {
  const base = original(data.ink);
  const cuts = [];
  for (const [key, raw] of Object.entries(data)) {
    if (key === "ink") continue;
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
  return { ...base, stroke: { ...base.stroke, cuts } };
}

export function hit(data, x, y) {
  const { stroke, left, top } = readInk(data);
  return hitPoint(stroke, x + left, y + top, filter, stroke.brush, ctx);
}

export function intersects(data, points, radius, zoom) {
  const { stroke, left, top, width, height } = readInk(data);
  const local = points.map(([x, y]) => [x + left, y + top]);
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
  return JSON.stringify({ points: local, radius });
}
