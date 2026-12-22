import { usesContour, detailedMode } from "./shared.mjs";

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

export function view(canvas, comparison = false) {
  const w = canvas.clientWidth,
    h = canvas.clientHeight;
  const ratio = Math.min(devicePixelRatio, 3);
  if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
    canvas.width = Math.round(w * ratio);
    canvas.height = Math.round(h * ratio);
  }
  const height = comparison ? h / 3 : h;
  const scale = Math.min(w / 960, height / 500);
  return { ratio, scale, x: (w - 960 * scale) / 2, y: (height - 500 * scale) / 2, w, h, height };
}

export function filtersFor(stroke, mode, settings, compare = false) {
  settings = stroke.brush ?? settings;
  return {
    ...settings,
    mode: compare ? mode : (stroke.brush?.mode ?? mode),
    width: settings.width * stroke.scale * (stroke.tool === "high" ? 3.5 : 1),
    response: stroke.tool === "pen" ? settings.response : 0,
  };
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

export function strokeGeometry(stroke, filter, config) {
  return renderRows(filter, stroke, filtersFor(stroke, config.mode, config));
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
    stroke.rows.length,
  ].join("/");
  if (!stroke.cache) stroke.cache = new Map();
  if (!stroke.cache.has(cacheKey)) {
    if (stroke.cache.size >= 3) stroke.cache.clear();
    const samples = filter(stroke.rows, config);
    const rows = usesContour(config.mode, stroke.tool)
      ? filter.envelope(samples, config.mode)
      : samples;
    const bounds = strokeBounds(rows);
    const detailed = fineCoverage(rows, config.mode);
    let path;
    stroke.cache.set(cacheKey, {
      samples,
      rows,
      detailed,
      get outline() {
        return (path ??= outline(
          config.mode >= detailedMode && !detailed ? straightSweep(rows) : rows
        ));
      },
      bounds,
    });
  }
  return stroke.cache.get(cacheKey);
}

function fit(value, current, maximum) {
  const size = Math.min(maximum, Math.ceil(value / 64) * 64);
  return current < size || current > size * 3 ? size : current;
}

// 每笔只按可见包围盒采样。限制临时像素数和最长边，避免长斜线分配整页的倍数。
const maxCoverage = 1024 * 1024;
const halfLayers = new WeakMap();

export function samplingFactor(scale, w, h, detailed) {
  let factor = scale <= 1.5 ? 4 : scale <= 3 || detailed ? 2 : 1;
  while (factor > 1 && (w * h * factor * factor > maxCoverage || Math.max(w, h) * factor > 4096))
    factor /= 2;
  return factor;
}

export function composite(ctx, layer, area, factor) {
  const [, , w, h] = area;
  if (factor === 1) {
    ctx.drawImage(layer, 0, 0, w, h, ...area);
    return;
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "low";
  const src = sampleLayer(layer, w, h, factor);
  ctx.drawImage(src, 0, 0, 2 * w, 2 * h, ...area);
}

export function releaseLayer(layer) {
  const half = halfLayers.get(layer);
  if (half) {
    half.width = half.height = 0;
    halfLayers.delete(layer);
  }
  layer.width = layer.height = 0;
}

export function sampleLayer(layer, w, h, factor) {
  let src = layer;
  if (factor === 4) {
    let half = halfLayers.get(layer);
    if (!half) {
      half = document.createElement("canvas");
      halfLayers.set(layer, half);
    }
    if (half.width !== layer.width / 2) half.width = layer.width / 2;
    if (half.height !== layer.height / 2) half.height = layer.height / 2;
    const temp = half.getContext("2d");
    temp.clearRect(0, 0, 2 * w, 2 * h);
    temp.drawImage(layer, 0, 0, 4 * w, 4 * h, 0, 0, 2 * w, 2 * h);
    src = half;
  }
  return src;
}

export function fillInk(ctx, shape, color, cuts) {
  ctx.fillStyle = color;
  ctx.fill(shape);
  if (cuts.length) {
    ctx.globalCompositeOperation = "destination-out";
    for (const cut of cuts) ctx.fill(cut.shape);
  }
}

export function paintStroke(
  ctx,
  layer,
  shape,
  inkBounds,
  { color, cuts = [], high = false, refine = false, detailed = false, beforeComposite }
) {
  const canvas = ctx.canvas;
  let isolate = cuts.length > 0 || high || !!beforeComposite;
  let transform;
  let factor = 1;
  let area;
  if (isolate || refine) {
    // 这里只存在平移和正缩放。蒙版与荧光笔每笔只清理并合成轮廓覆盖的像素。
    transform = ctx.getTransform();
    const [x0, y0, x1, y1] = inkBounds;
    const left = Math.max(0, Math.floor(x0 * transform.a + transform.e) - 2);
    const top = Math.max(0, Math.floor(y0 * transform.d + transform.f) - 2);
    const right = Math.min(canvas.width, Math.ceil(x1 * transform.a + transform.e) + 2);
    const bottom = Math.min(canvas.height, Math.ceil(y1 * transform.d + transform.f) + 2);
    if (right <= left || bottom <= top) return false;
    area = [left, top, right - left, bottom - top];
    if (refine) {
      factor = samplingFactor(transform.a, area[2], area[3], detailed);
      if (factor > 1) isolate = true;
    }
  }
  // 预览复原需要整笔的底图，分片前只备份一次。
  beforeComposite?.(area);
  // 大倍率下沿长边最多分两片。以整像素为界，各片复用同一临时画布，避免叠色。
  if (detailed && refine && !high && factor === 1 && transform.a > 3) {
    const [left, top, w, h] = area;
    const across = w >= h;
    const half = Math.ceil(Math.max(w, h) / 2);
    if (samplingFactor(transform.a, half, Math.min(w, h), true) === 2) {
      isolate = true;
      factor = 2;
      paint(across ? [left, top, half, h] : [left, top, w, half]);
      paint(across ? [left + half, top, w - half, h] : [left, top + half, w, h - half]);
      return true;
    }
  }
  paint(area);
  return true;
  function paint(area) {
    const target = isolate ? layer.getContext("2d") : ctx;
    if (isolate) {
      const [left, top, w, h] = area;
      let width = fit(w * factor, layer.width, canvas.width * factor);
      let height = fit(h * factor, layer.height, canvas.height * factor);
      if (factor > 1 && (width * height > maxCoverage || Math.max(width, height) > 4096)) {
        width = w * factor;
        height = h * factor;
      }
      if (layer.width !== width) layer.width = width;
      if (layer.height !== height) layer.height = height;
      target.save();
      target.setTransform(1, 0, 0, 1, 0, 0);
      target.clearRect(0, 0, width, height);
      target.setTransform(
        transform.a * factor,
        0,
        0,
        transform.d * factor,
        (transform.e - left) * factor,
        (transform.f - top) * factor
      );
    } else target.save();
    fillInk(target, shape, color, cuts);
    target.restore();
    ctx.save();
    if (high) {
      ctx.globalAlpha = 0.43;
      ctx.globalCompositeOperation = "multiply";
    }
    if (isolate) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      composite(ctx, layer, area, factor);
    }
    ctx.restore();
  }
}

export function drawSelection(ctx, scale, bounds, lasso, offset) {
  ctx.lineWidth = 1.4 / scale;
  ctx.strokeStyle = "#a74926";
  ctx.setLineDash([5 / scale, 4 / scale]);
  if (lasso) {
    ctx.lineDashOffset = offset ?? 0;
    ctx.stroke(line(lasso));
  }
  if (bounds[0] < Infinity)
    ctx.strokeRect(
      bounds[0] - 8,
      bounds[1] - 8,
      bounds[2] - bounds[0] + 16,
      bounds[3] - bounds[1] + 16
    );
  ctx.setLineDash([]);
}

export function drawPage(canvas, layer, filter, config, strokes, display) {
  const { ratio, scale, x, y, w, h, height } = view(canvas, display.compare);
  const ctx = canvas.getContext("2d");
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  if (!display.append) ctx.clearRect(0, 0, w, h);
  const bounds = [Infinity, Infinity, -Infinity, -Infinity];
  const modes = display.compare ? [0, 1, 2] : [config.mode];
  modes.forEach((mode, lane) => {
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, height * lane, w, height);
    ctx.clip();
    ctx.translate(x, y + height * lane);
    ctx.scale(scale, scale);
    let elapsed = 0;
    for (const stroke of strokes) {
      const time = display.time - elapsed;
      if (time < 0) break;
      const style = filtersFor(stroke, mode, config, display.compare);
      const {
        samples,
        rows: fullRows,
        detailed,
        outline: full,
        bounds: inkBounds,
      } = renderRows(filter, stroke, style);
      let limit = samples.length;
      while (limit && samples[limit - 1] > time) limit -= 4;
      elapsed += samples.at(-1) + 100;
      if (!limit) break;
      ctx.save();
      ctx.translate(stroke.dx, stroke.dy);
      // 回放当前前缀时，尚未到达的点不能提前改变尾段。
      let rows = fullRows;
      if (limit < samples.length) {
        rows = samples.subarray(0, limit);
        if (fullRows !== samples) rows = filter.envelope(rows, style.mode);
      }
      // 选框跟随整组笔迹。部分越界时不能只按留在画布内的笔重新收缩。
      if (display.selected.has(stroke)) {
        const [left, top, right, bottom] = rows === fullRows ? inkBounds : strokeBounds(rows);
        bounds[0] = Math.min(bounds[0], stroke.dx + left);
        bounds[1] = Math.min(bounds[1], stroke.dy + top);
        bounds[2] = Math.max(bounds[2], stroke.dx + right);
        bounds[3] = Math.max(bounds[3], stroke.dy + bottom);
      }
      const shape = rows === fullRows ? full : outline(rows);
      if (
        !paintStroke(ctx, layer, shape, inkBounds, {
          color: display.colors[stroke.color],
          cuts: stroke.cuts,
          high: stroke.tool === "high",
          refine: fullRows !== samples,
          detailed,
          beforeComposite: display.beforeComposite,
        })
      ) {
        ctx.restore();
        continue;
      }
      if (display.raw) {
        const path = new Path2D();
        for (let i = 0; i < limit; i += 4) path.lineTo(stroke.rows[i], stroke.rows[i + 1]);
        ctx.strokeStyle = "#d25b32";
        ctx.lineWidth = 1.35 / scale;
        ctx.stroke(path);
      }
      if (display.points) {
        ctx.fillStyle = "#b44b21";
        ctx.strokeStyle = "#fff";
        ctx.lineWidth = 0.7 / scale;
        for (let i = 0; i < limit; i += 4) {
          ctx.beginPath();
          ctx.arc(stroke.rows[i], stroke.rows[i + 1], 1.9 / scale, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      }
      ctx.restore();
    }
    drawSelection(ctx, scale, bounds, display.lasso, display.lassoOffset);
    if (display.rubber) {
      ctx.strokeStyle = "#7c6050";
      ctx.lineWidth = 1 / scale;
      ctx.fillStyle = "rgba(255,255,255,0.75)";
      ctx.fill(display.rubber);
      ctx.stroke(display.rubber);
    }
    ctx.restore();
  });
  return bounds;
}

// 点选按真实轮廓命中。套索圈选按未擦除的中心线命中。
export function hitPoint(stroke, x, y, filter, config, ctx) {
  const { outline } = strokeGeometry(stroke, filter, config);
  const px = x - stroke.dx;
  const py = y - stroke.dy;
  ctx.resetTransform();
  return (
    ctx.isPointInPath(outline, px, py) &&
    !stroke.cuts.some(cut => ctx.isPointInPath(cut.shape, px, py))
  );
}

export function selectedBy(
  stroke,
  lasso,
  filter,
  config,
  ctx,
  offsetX = stroke.dx,
  offsetY = stroke.dy
) {
  const { rows, bounds } = strokeGeometry(stroke, filter, config);
  const covered = lasso.covers(
    bounds[0] + offsetX,
    bounds[1] + offsetY,
    bounds[2] + offsetX,
    bounds[3] + offsetY
  );
  if (covered === false || (covered && !stroke.cuts.length)) return covered;
  const visible = (x, y) =>
    !stroke.cuts.some(cut => ctx.isPointInPath(cut.shape, x - offsetX, y - offsetY));
  for (let i = 0; i < rows.length; i += 4) {
    const x = rows[i] + offsetX,
      y = rows[i + 1] + offsetY;
    if ((covered || lasso.contains(x, y)) && visible(x, y)) return true;
    if (!i) continue;
    const u = rows[i - 4] + offsetX,
      v = rows[i - 3] + offsetY;
    if (!covered && lasso.crosses(u, v, x, y, visible)) return true;
    // 两个采样点都被切掉时，中间仍可能留有墨迹。
    if (!stroke.cuts.length) continue;
    const steps = Math.min(1024, Math.ceil(Math.hypot(x - u, y - v) / 2));
    for (let j = 1; j < steps; j++) {
      const px = u + ((x - u) * j) / steps,
        py = v + ((y - v) * j) / steps;
      if ((covered || lasso.contains(px, py)) && visible(px, py)) return true;
    }
  }
  return false;
}

export function eraser(points, radius) {
  const path = new Path2D();
  for (let i = 0; i < points.length; i++) {
    const [x, y] = points[i];
    path.moveTo(x + radius, y);
    path.arc(x, y, radius, 0, 2 * Math.PI);
    if (i === 0) continue;
    const [ox, oy] = points[i - 1],
      dx = x - ox,
      dy = y - oy,
      dist = Math.hypot(dx, dy);
    if (!dist) continue;
    const u = (radius * dy) / dist,
      v = (-radius * dx) / dist;
    path.moveTo(ox + u, oy + v);
    path.lineTo(x + u, y + v);
    path.lineTo(x - u, y - v);
    path.lineTo(ox - u, oy - v);
    path.closePath();
  }
  return path;
}

export function eraseBounds(points, radius) {
  const bounds = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of points) {
    bounds[0] = Math.min(bounds[0], x - radius);
    bounds[1] = Math.min(bounds[1], y - radius);
    bounds[2] = Math.max(bounds[2], x + radius);
    bounds[3] = Math.max(bounds[3], y + radius);
  }
  return bounds;
}

// 点到有限线段的距离不超过两圆半径差，内圆才完全在外圆扫过的区域内。
function insideSegment(x, y, from, to, margin) {
  if (margin < 0) return false;
  if ((x === from[0] && y === from[1]) || (x === to[0] && y === to[1])) return true;
  const dx = to[0] - from[0],
    dy = to[1] - from[1];
  const px = x - from[0],
    py = y - from[1];
  const length = dx * dx + dy * dy;
  const t = length ? Math.min(1, Math.max(0, (px * dx + py * dy) / length)) : 0;
  return (px - t * dx) ** 2 + (py - t * dy) ** 2 <= margin * margin;
}

function insideCut({ points, radius }, x, y) {
  for (let i = points.length === 1 ? 0 : 1; i < points.length; i++) {
    if (insideSegment(x, y, points[Math.max(0, i - 1)], points[i], radius)) return true;
  }
  return false;
}

// 只排除两端都在扩张包围盒同一侧的线段，避免漏掉从外部穿越的轨迹。
export function outsideInk(stroke, radius, bounds) {
  const left = bounds[0] + stroke.dx - radius;
  const top = bounds[1] + stroke.dy - radius;
  const right = bounds[2] + stroke.dx + radius;
  const bottom = bounds[3] + stroke.dy + radius;
  return (a, b) =>
    (a[0] < left && b[0] < left) ||
    (a[0] > right && b[0] > right) ||
    (a[1] < top && b[1] < top) ||
    (a[1] > bottom && b[1] > bottom);
}

// 同一条旧线段扫出的区域是凸的，两个端圆都在其中才可跳过整段。
function alreadyCut(stroke, { points, radius }, bounds) {
  const outside = outsideInk(stroke, radius, bounds);
  let hint = 0;
  segments: for (let i = points.length === 1 ? 0 : 1; i < points.length; i++) {
    const a = points[Math.max(0, i - 1)],
      b = points[i];
    if (outside(a, b)) continue;
    const ax = a[0] - stroke.dx,
      ay = a[1] - stroke.dy;
    const bx = b[0] - stroke.dx,
      by = b[1] - stroke.dy;
    for (const cut of stroke.cuts) {
      const margin = cut.radius - radius;
      if (margin < 0) continue;
      const old = cut.points;
      const count = Math.max(1, old.length - 1);
      // 重复擦过长线时，优先检查上一处命中的两侧，兼顾原路返回。
      for (let j = 0; j < count; j++) {
        const offset = j % 2 ? (j + 1) / 2 : -j / 2;
        const k = (hint + count + offset) % count;
        const from = old[k],
          to = old[k + 1] ?? from;
        if (insideSegment(ax, ay, from, to, margin) && insideSegment(bx, by, from, to, margin)) {
          hint = k;
          continue segments;
        }
      }
    }
    return false;
  }
  return true;
}

// 只在笔和橡皮的交集取样。空白区擦过一笔不应把整张平板画布逐笔读回。
export function touchesStroke(
  stroke,
  mask,
  filter,
  config,
  canvas,
  ctx,
  region,
  viewport = view(canvas)
) {
  const { ratio, scale, x, y } = viewport;
  const { rows, outline, bounds } = strokeGeometry(stroke, filter, config);
  // 单个圆或直线切口可直接判定整笔是否被覆盖，抗锯齿既可能留下虚边，也可能吃掉细小余量。
  if (!mask && stroke.cuts.length === 1 && stroke.cuts[0].points.length <= 2) {
    const { points, radius } = stroke.cuts[0];
    for (let i = 0; i < rows.length; i += 4) {
      if (!insideSegment(rows[i], rows[i + 1], points[0], points.at(-1), radius - rows[i + 2] / 2))
        return true;
    }
    return false;
  }
  const [x1, y1, x2, y2] = bounds;
  const left = Math.max(x1 + stroke.dx, region?.[0] ?? -Infinity);
  const right = Math.min(x2 + stroke.dx, region?.[2] ?? Infinity);
  const top = Math.max(y1 + stroke.dy, region?.[1] ?? -Infinity);
  const bottom = Math.min(y2 + stroke.dy, region?.[3] ?? Infinity);
  if (left > right || top > bottom) return false;
  if (mask && stroke.cuts.length && alreadyCut(stroke, mask, bounds)) return false;
  const x0 = Math.floor((x + left * scale) * ratio) - 1;
  const y0 = Math.floor((y + top * scale) * ratio) - 1;
  const endX = Math.ceil((x + right * scale) * ratio) + 1;
  const endY = Math.ceil((y + bottom * scale) * ratio) + 1;
  // 全笔可见性不确定时保留原笔，避免缩放或屏幕外区域导致误删。
  if (!mask && (x0 < 0 || y0 < 0 || endX > canvas.width || endY > canvas.height)) return true;
  // 可见中心线上任一点被覆盖即为命中。仅擦到笔边或已有切口时再检查像素。
  ctx.resetTransform();
  const centerX = (left + right) / 2 - stroke.dx,
    centerY = (top + bottom) / 2 - stroke.dy;
  const erased = (px, py) => stroke.cuts.some(cut => insideCut(cut, px, py));
  function visible(px, py) {
    const worldX = px + stroke.dx,
      worldY = py + stroke.dy;
    if (worldX < left || worldX > right || worldY < top || worldY > bottom) return false;
    if (
      mask &&
      ((x + worldX * scale) * ratio < 0 ||
        (x + worldX * scale) * ratio >= canvas.width ||
        (y + worldY * scale) * ratio < 0 ||
        (y + worldY * scale) * ratio >= canvas.height ||
        !insideCut(mask, worldX, worldY))
    )
      return false;
    return !erased(px, py);
  }
  for (let i = 0; i < rows.length; i += 4) {
    if (visible(rows[i], rows[i + 1])) return true;
    if (!i || !region) continue;
    const px = rows[i - 4],
      py = rows[i - 3],
      dx = rows[i] - px,
      dy = rows[i + 1] - py;
    const len = dx * dx + dy * dy;
    if (!len) continue;
    const fraction = ((centerX - px) * dx + (centerY - py) * dy) / len;
    if (fraction <= 0 || fraction >= 1) continue;
    const mx = px + dx * fraction,
      my = py + dy * fraction;
    if (visible(mx, my)) return true;
    if (!erased(mx, my)) continue;
    // 两次擦除稍有错位时，交集中心仍在旧切口内。先检查沿中心线离开切口的位置。
    for (const end of [0, 1]) {
      if (erased(px + dx * end, py + dy * end)) continue;
      let inside = fraction,
        outside = end;
      while ((outside - inside) ** 2 * len > (1 / 64) ** 2) {
        const mid = (inside + outside) / 2;
        if (erased(px + dx * mid, py + dy * mid)) inside = mid;
        else outside = mid;
      }
      if (visible(px + dx * outside, py + dy * outside)) return true;
    }
  }
  const tile = 256;
  if (ctx.canvas.width !== tile || ctx.canvas.height !== tile) {
    ctx.canvas.width = tile;
    ctx.canvas.height = tile;
  }
  ctx.resetTransform();
  for (let v = Math.max(0, y0); v < Math.min(endY, canvas.height); v += tile) {
    for (let u = Math.max(0, x0); u < Math.min(endX, canvas.width); u += tile) {
      const width = Math.min(tile, endX - u, canvas.width - u);
      const height = Math.min(tile, endY - v, canvas.height - v);
      ctx.clearRect(0, 0, tile, tile);
      ctx.save();
      ctx.setTransform(scale * ratio, 0, 0, scale * ratio, x * ratio - u, y * ratio - v);
      ctx.save();
      ctx.translate(stroke.dx, stroke.dy);
      ctx.fill(outline);
      ctx.globalCompositeOperation = "destination-out";
      for (const cut of stroke.cuts) ctx.fill(cut.shape);
      ctx.restore();
      // 若先 clip，已有切口也会被同一抗锯齿边缘裁掉一部分，导致透明区域误命中。
      if (mask) {
        ctx.globalCompositeOperation = "destination-in";
        ctx.fill(mask.shape);
      }
      ctx.restore();
      const data = ctx.getImageData(0, 0, width, height).data;
      // 抗锯齿可能让同一像素的两侧分别含有墨迹和橡皮。删除前必须在同一位置验证两者。
      const unit = 1 / (ratio * scale);
      const steps = Math.min(32, Math.max(2, Math.ceil(unit * 16)));
      for (let i = 3; i < data.length; i += 4) {
        if (!data[i]) continue;
        if (!mask) return true;
        const pixel = (i - 3) / 4;
        const px = (u + (pixel % width) - x * ratio) * unit - stroke.dx;
        const py = (v + Math.floor(pixel / width) - y * ratio) * unit - stroke.dy;
        for (let a = 0; a < steps; a++) {
          for (let b = 0; b < steps; b++) {
            const sx = px + ((a + 0.5) * unit) / steps;
            const sy = py + ((b + 0.5) * unit) / steps;
            if (visible(sx, sy) && ctx.isPointInPath(outline, sx, sy)) return true;
          }
        }
      }
    }
  }
  return false;
}
