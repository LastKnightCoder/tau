// 只接收核心已经算好的直径。一次填充一个笔画，避免同笔叠色。
function outline(rows, limit) {
  const path = new Path2D();
  for (let i = 0; i < limit; i += 4) {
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

function filtersFor(stroke, mode, settings) {
  return {
    ...settings,
    mode,
    width: settings.width * stroke.scale * (stroke.tool === "high" ? 3.5 : 1),
    response: stroke.tool === "pen" ? settings.response : 0,
  };
}

export function renderRows(filter, stroke, config) {
  const cacheKey = [
    config.mode,
    config.width,
    config.response,
    config.beta,
    stroke.rows.length,
  ].join("/");
  if (!stroke.cache) stroke.cache = new Map();
  if (!stroke.cache.has(cacheKey)) {
    if (stroke.cache.size >= 3) stroke.cache.clear();
    const rows = filter(stroke.rows, config);
    stroke.cache.set(cacheKey, { rows, outline: outline(rows, rows.length) });
  }
  return stroke.cache.get(cacheKey);
}

export function drawPage(canvas, layer, filter, config, strokes, display) {
  const { ratio, scale, x, y, w, h, height } = view(canvas, display.compare);
  const ctx = canvas.getContext("2d");
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, w, h);
  if (layer.width !== canvas.width || layer.height !== canvas.height) {
    layer.width = canvas.width;
    layer.height = canvas.height;
  }
  const overlay = layer.getContext("2d");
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
      const { rows, outline: full } = renderRows(filter, stroke, filtersFor(stroke, mode, config));
      let limit = rows.length;
      while (limit && rows[limit - 1] > time) limit -= 4;
      elapsed += rows.at(-1) + 100;
      if (!limit) break;
      ctx.save();
      ctx.translate(stroke.dx, stroke.dy);
      const shape = limit === rows.length ? full : outline(rows, limit);
      const target = stroke.cuts.length || stroke.tool === "high" ? overlay : ctx;
      target.save();
      if (target === overlay) {
        target.setTransform(1, 0, 0, 1, 0, 0);
        target.clearRect(0, 0, layer.width, layer.height);
        target.setTransform(ctx.getTransform());
      }
      target.fillStyle = display.colors[stroke.color];
      target.fill(shape);
      if (stroke.cuts.length) {
        target.globalCompositeOperation = "destination-out";
        for (const cut of stroke.cuts) target.fill(cut.shape);
      }
      target.restore();
      ctx.save();
      if (stroke.tool === "high") {
        ctx.globalAlpha = 0.43;
        ctx.globalCompositeOperation = "multiply";
      }
      if (target === overlay) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.drawImage(layer, 0, 0);
      }
      ctx.restore();
      if (display.raw) {
        const path = new Path2D();
        for (let i = 0; i < limit; i += 4) path.lineTo(stroke.rows[i], stroke.rows[i + 1]);
        ctx.strokeStyle = "#d25b32";
        ctx.lineWidth = 1.35 / scale;
        ctx.stroke(path);
      }
      if (display.points || display.selected.has(stroke)) {
        ctx.fillStyle = "#b44b21";
        ctx.strokeStyle = "#fff";
        ctx.lineWidth = 0.7 / scale;
        for (let i = 0; i < limit; i += 4) {
          if (display.points) {
            ctx.beginPath();
            ctx.arc(stroke.rows[i], stroke.rows[i + 1], 1.9 / scale, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
          }
          if (display.selected.has(stroke)) {
            const r = rows[i + 2] * 0.5;
            bounds[0] = Math.min(bounds[0], stroke.dx + rows[i] - r);
            bounds[1] = Math.min(bounds[1], stroke.dy + rows[i + 1] - r);
            bounds[2] = Math.max(bounds[2], stroke.dx + rows[i] + r);
            bounds[3] = Math.max(bounds[3], stroke.dy + rows[i + 1] + r);
          }
        }
      }
      ctx.restore();
    }
    ctx.lineWidth = 1.4 / scale;
    ctx.strokeStyle = "#a74926";
    ctx.setLineDash([5 / scale, 4 / scale]);
    if (display.lasso) ctx.stroke(line(display.lasso));
    if (bounds[0] < Infinity)
      ctx.strokeRect(
        bounds[0] - 8,
        bounds[1] - 8,
        bounds[2] - bounds[0] + 16,
        bounds[3] - bounds[1] + 16
      );
    ctx.setLineDash([]);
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

// 实验室的套索按可见中心线命中，每段按内容单位加密；细小外缘的相交留给正式轮廓算法。
export function selectedBy(stroke, path, filter, config, ctx) {
  const { rows } = renderRows(filter, stroke, filtersFor(stroke, config.mode, config));
  for (let i = 0; i < rows.length; i += 4) {
    const previous = Math.max(0, i - 4);
    const dx = rows[i] - rows[previous],
      dy = rows[i + 1] - rows[previous + 1];
    const steps = Math.min(1024, Math.max(1, Math.ceil(Math.hypot(dx, dy) / 2)));
    for (let j = 1; j <= steps; j++) {
      const x = rows[previous] + (dx * j) / steps,
        y = rows[previous + 1] + (dy * j) / steps;
      if (
        ctx.isPointInPath(path, x + stroke.dx, y + stroke.dy) &&
        !stroke.cuts.some(cut => ctx.isPointInPath(cut.shape, x, y))
      )
        return true;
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

// 仅为实验页决定哪些笔接收蒙版。避免把一次空擦写到纸上所有笔。
// 在当前分辨率核验可见像素，正式引擎的精确裁切仍需局部几何。
export function touchesStroke(stroke, mask, filter, config, canvas, ctx) {
  const { ratio, scale, x, y } = view(canvas);
  const { outline } = renderRows(filter, stroke, filtersFor(stroke, config.mode, config));
  if (ctx.canvas.width !== canvas.width || ctx.canvas.height !== canvas.height) {
    ctx.canvas.width = canvas.width;
    ctx.canvas.height = canvas.height;
  }
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.save();
  ctx.setTransform(scale * ratio, 0, 0, scale * ratio, x * ratio, y * ratio);
  ctx.clip(mask);
  ctx.translate(stroke.dx, stroke.dy);
  ctx.fill(outline);
  ctx.globalCompositeOperation = "destination-out";
  for (const cut of stroke.cuts) ctx.fill(cut.shape);
  ctx.restore();
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  for (let i = 3; i < data.length; i += 4) if (data[i]) return true;
  return false;
}
