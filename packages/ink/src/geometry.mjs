import { usesContour, detailedMode, brushForTool } from "./brush.mjs";

// 只接收核心已经算好的直径。一次填充一个笔画，避免同笔叠色。
export function outline(rows, limit = rows.length, path = new Path2D(), start = 0) {
  for (let i = start; i < limit; i += 4) {
    const x = rows[i],
      y = rows[i + 1],
      radius = rows[i + 2] * 0.5;
    path.moveTo(x + radius, y);
    path.arc(x, y, radius, 0, Math.PI * 2);
    if (i === 0) continue;
    const old = rows[i - 2] * 0.5,
      dx = x - rows[i - 4],
      dy = y - rows[i - 3];
    const length = Math.hypot(dx, dy);
    if (length <= Math.abs(old - radius)) continue;
    const sine = (old - radius) / length,
      cosine = Math.sqrt(1 - sine * sine);
    const ax = (dx * sine + dy * cosine) / length,
      ay = (dy * sine - dx * cosine) / length;
    const bx = (dx * sine - dy * cosine) / length,
      by = (dy * sine + dx * cosine) / length;
    path.moveTo(rows[i - 4] + ax * old, rows[i - 3] + ay * old);
    path.lineTo(x + ax * radius, y + ay * radius);
    path.lineTo(x + bx * radius, y + by * radius);
    path.lineTo(rows[i - 4] + bx * old, rows[i - 3] + by * old);
    path.closePath();
  }
  return path;
}

// 相邻圆外公切线的两个法向角。沿一侧前进、沿另一侧返回，内外弯按相反方向走弧。
// 中间圆本来由相邻两段同时覆盖，少绕一次仍保留非零填充，包括自交和折返。
export function sweptOutline(rows) {
  if (rows.length < 12) return outline(rows);
  const angles = new Float64Array(rows.length / 2);
  const last = rows.length - 4;
  let prior = 0;
  for (let i = 4; i <= last; i += 4) {
    const dx = rows[i] - rows[i - 4],
      dy = rows[i + 1] - rows[i - 3];
    const length = Math.hypot(dx, dy);
    const delta = (rows[i - 2] - rows[i + 2]) / 2;
    // 包含或同心的两圆没有外公切线。
    if (length <= Math.abs(delta)) return outline(rows);
    const half = Math.acos(delta / length);
    const angle = Math.atan2(dy, dx);
    const direction = angle + Math.round((prior - angle) / (2 * Math.PI)) * 2 * Math.PI;
    prior = direction;
    angles[i / 2] = direction - half;
    angles[i / 2 + 1] = direction + half;
  }
  const path = new Path2D();
  function arc(i, from, to) {
    if (from !== to) path.arc(rows[i], rows[i + 1], rows[i + 2] / 2, from, to, to < from);
  }
  arc(0, angles[3], angles[2] + 2 * Math.PI);
  for (let i = 4; i < last; i += 4) arc(i, angles[i / 2], angles[i / 2 + 2]);
  arc(last, angles[last / 2], angles[last / 2 + 1]);
  for (let i = last - 4; i > 0; i -= 4) arc(i, angles[i / 2 + 3], angles[i / 2 + 1]);
  path.closePath();
  return path;
}

export function line(points) {
  const path = new Path2D();
  for (const [x, y] of points) path.lineTo(x, y);
  return path;
}

export function strokeBounds(
  rows,
  bounds = [Infinity, Infinity, -Infinity, -Infinity],
  start = 0,
  end = rows.length
) {
  for (let i = start; i < end; i += 4) {
    const r = rows[i + 2] / 2;
    bounds[0] = Math.min(bounds[0], rows[i] - r);
    bounds[1] = Math.min(bounds[1], rows[i + 1] - r);
    bounds[2] = Math.max(bounds[2], rows[i] + r);
    bounds[3] = Math.max(bounds[3], rows[i + 1] + r);
  }

  return bounds;
}

// 长路径逐圆追加的构造开销高。用原下标保留跨段外切线，合为一条路径后再填充。
function completeOutline(rows) {
  const stride = 8 * 4;
  if (rows.length <= stride) return outline(rows);
  const path = new Path2D();
  for (let start = 0; start < rows.length; start += stride) {
    path.addPath(outline(rows, Math.min(start + stride, rows.length), new Path2D(), start));
  }
  return path;
}

export function strokeGeometry(stroke, filter, config) {
  if (stroke.kind === "fixed") return stroke.geometry;
  return renderRows(
    filter,
    stroke,
    brushForTool(stroke.brush ?? config, stroke.tool, stroke.scale)
  );
}

// 超采样优先给宽度变化的笔身。等宽斜线提高采样倍数反而会使边界发虚。
function fineCoverage(rows, mode) {
  if (mode < detailedMode) return false;
  for (let i = 6; i < rows.length; i += 4) if (rows[i] !== rows[2]) return true;
  return false;
}

// 同宽直线的中间圆会在大倍率下留下重复栅格化的小台阶。只合并按顺序共线的段。
function straightSweep(rows) {
  if (rows.length < 12) return rows;
  const last = rows.length - 4;
  const x = rows[0],
    y = rows[1],
    dx = rows[last] - x,
    dy = rows[last + 1] - y;
  const length = dx * dx + dy * dy;
  if (!length) return rows;
  const tolerance = Math.sqrt(length) / 4096;
  let prior = 0;
  for (let i = 4; i < last; i += 4) {
    const u = rows[i] - x,
      v = rows[i + 1] - y;
    const along = u * dx + v * dy;
    if (along < prior || along > length || Math.abs(u * dy - v * dx) > tolerance) return rows;
    prior = along;
  }
  const ends = new Float32Array(8);
  ends.set(rows.subarray(0, 4));
  ends.set(rows.subarray(last), 4);
  return ends;
}

export function renderRows(filter, stroke, config) {
  const cacheKey = [
    config.mode,
    config.width,
    config.response,
    config.beta,
    config.curve ?? 1,
    config.motionScale ?? 0,
    stroke.rows.length,
  ].join("/");
  if (!stroke.cache) stroke.cache = new Map();
  if (!stroke.cache.has(cacheKey)) {
    if (stroke.cache.size >= 3) stroke.cache.clear();
    // 整笔重建与预览一样，超长输入不占用常驻实例的线性内存。
    const compute = stroke.rows.length > 4096 * 4 && filter.fork ? filter.fork() : filter;
    const samples = compute(stroke.rows, config);
    const rows = usesContour(config.mode, stroke.tool)
      ? compute.envelope(samples, config.mode, stroke.rows[2] === -1 ? config : undefined)
      : samples;
    const bounds = strokeBounds(rows);
    const detailed = fineCoverage(rows, config.mode);
    let path;
    stroke.cache.set(cacheKey, {
      samples,
      rows,
      detailed,
      get outline() {
        return (path ??= completeOutline(
          config.mode >= detailedMode && !detailed ? straightSweep(rows) : rows
        ));
      },
      bounds,
    });
  }
  return stroke.cache.get(cacheKey);
}
