import { brushForTool } from "../src/brush.mjs";
import { line, outline, renderRows, strokeBounds } from "../src/geometry.mjs";
import { paintStroke } from "../src/canvas.mjs";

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
      const brush = stroke.brush ?? config;
      const style = brushForTool(
        display.compare ? { ...brush, mode } : brush,
        stroke.tool,
        stroke.scale
      );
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
