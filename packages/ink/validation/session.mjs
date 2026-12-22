import {
  boundedMode,
  contourMode,
  preciseMode,
  detailedMode,
  fineWritingMode,
  turnFollowMode,
} from "./shared.mjs";
import { eraser } from "./paper.mjs";
import { makeStroke, palette } from "./fixtures.mjs";

export const defaults = { mode: 2, width: 9.5, response: 0.95, beta: 0.075 };
export const initialSpeed = { mode: 3, beta: 0.2 };
export const continuousSpeed = { mode: 4, beta: 0.2 };
export const steadyMotion = { mode: 5, beta: 0.2 };
export const fineMotion = { mode: 6, beta: 0.2 };
export const directionalMotion = { mode: 7, beta: 0.2 };
export const naturalMotion = { mode: 8, beta: 0.2 };
export const naturalPen = { ...naturalMotion, curve: 3 };
export const smoothOutline = { ...naturalPen, mode: contourMode };
export const boundedOutline = { ...naturalPen, mode: boundedMode };
export const preciseOutline = { ...naturalPen, mode: preciseMode };
export const detailedOutline = { ...naturalPen, mode: detailedMode };
export const fineWriting = { ...naturalPen, mode: fineWritingMode };
export const turnFollow = { ...naturalPen, mode: turnFollowMode };

export function cutMask(points, radius) {
  // 长擦可能被已有切口完全覆盖，只在需要进行像素合成时构建路径。
  let shape;
  return {
    points,
    radius,
    get shape() {
      return (shape ??= eraser(points, radius));
    },
  };
}

function style({ mode, width, response, beta, curve = 1 }) {
  return { mode, width, response, beta, curve };
}

export function serialize(strokes, config, cache) {
  const { header, entries } = encodePage(strokes, config, cache);
  return header + entries.join(",") + "]}";
}

export function encodePage(strokes, config, cache) {
  const { mode, width, response, beta, curve } = style(config);
  const mixed =
    mode >= 3 ||
    curve !== 1 ||
    strokes.some(
      ({ brush }) =>
        brush &&
        (brush.mode !== mode ||
          brush.width !== width ||
          brush.response !== response ||
          brush.beta !== beta ||
          (brush.curve ?? 1) !== 1)
    );
  const format = mixed ? "tau-ink-lab/2" : "tau-ink-lab/1";
  const settings = mixed ? style(config) : { mode, width, response, beta };
  const entries = strokes.map(stroke => {
    // 移动会话的已提交笔只以新对象替换。撤销重用旧对象时可跳过原始数组的编码。
    const previous = cache?.get(stroke);
    if (previous?.format === format) return previous.entry;
    const { rows, dx, dy, color, tool, scale, source, cuts, brush } = stroke;
    const entry = JSON.stringify({
      brush: mixed ? style(brush ?? config) : undefined,
      rows: Array.from(rows),
      dx,
      dy,
      color,
      tool,
      scale,
      source,
      cuts: cuts.map(({ points, radius }) => ({ points, radius })),
    });
    if (brush) cache?.set(stroke, { format, entry });
    return entry;
  });
  const header =
    '{"format":' +
    JSON.stringify(format) +
    ',"config":' +
    JSON.stringify(settings) +
    ',"strokes":[';
  return { header, entries };
}

const between = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;
const coord = value => between(value, -10000, 10000);

// 移动端提交与重开共用同一范围，避免接纳能显示却不能读回的采样。
export function validateSamples(rows) {
  if (!rows.length || rows.length % 4) throw Error("空笔或采样批次不完整");
  for (let i = 0; i < rows.length; i += 4) {
    if (
      !coord(rows[i]) ||
      !coord(rows[i + 1]) ||
      !(between(rows[i + 2], 0, 1) || rows[i + 2] === -1) ||
      !between(rows[i + 3], i ? rows[i - 1] : 0, 3600000)
    )
      throw Error("采样值不合法");
  }
}

function validateStyle(config, versioned) {
  if (
    !(
      versioned
        ? [
            0,
            1,
            2,
            3,
            4,
            5,
            6,
            7,
            8,
            contourMode,
            boundedMode,
            preciseMode,
            detailedMode,
            fineWritingMode,
            turnFollowMode,
          ]
        : [0, 1, 2]
    ).includes(config?.mode) ||
    !between(config.width, 1, 22) ||
    !between(config.beta, 0, 0.25) ||
    !between(config.response, 0, 1) ||
    (versioned && ![1, 2, 3].includes(config.curve))
  )
    throw Error("笔型参数不支持");
}

export function restore(json, { mixed = false } = {}) {
  const { format, config, strokes } = JSON.parse(json);
  const versioned = format === "tau-ink-lab/2" && mixed;
  if (
    (!versioned && format !== "tau-ink-lab/1") ||
    !Array.isArray(strokes) ||
    strokes.length > 1000
  )
    throw Error("样本格式不符");
  validateStyle(config, versioned);
  let budget = 200000;
  const result = strokes.map(entry => {
    const { rows, dx, dy, color, tool, scale, source, cuts } = entry;
    if (
      !Array.isArray(rows) ||
      !coord(dx) ||
      !coord(dy) ||
      !Number.isInteger(color) ||
      !palette[color] ||
      !["pen", "mono", "high"].includes(tool) ||
      !between(scale, 0.1, 1.6) ||
      !Array.isArray(cuts) ||
      !["合成", "鼠标", "触摸", "笔"].includes(source)
    )
      throw Error("笔迹格式不符");
    budget -= rows.length / 4;
    if (budget < 0) throw Error("采样数量超出范围");
    validateSamples(rows);
    const stroke = makeStroke(rows, tool, color, scale, source);
    if (versioned) {
      validateStyle(entry.brush, true);
      stroke.brush = style(entry.brush);
    }
    stroke.dx = dx;
    stroke.dy = dy;
    stroke.cuts = cuts.map(({ points, radius }) => {
      if (!Array.isArray(points) || !points.length || !between(radius, 1, 200))
        throw Error("擦除记录不合法");
      budget -= points.length;
      if (
        budget < 0 ||
        !points.every(pair => Array.isArray(pair) && pair.length === 2 && pair.every(coord))
      )
        throw Error("擦除轨迹不合法");
      return cutMask(points, radius);
    });
    return stroke;
  });
  return {
    strokes: result,
    config: {
      ...(versioned ? { curve: config.curve } : {}),
      mode: config.mode,
      width: config.width,
      response: config.response,
      beta: config.beta,
    },
  };
}

export function timeSpan(strokes) {
  return Math.max(0, strokes.reduce((sum, s) => sum + s.rows.at(-1) + 100, 0) - 100);
}

export function pressurePlot(canvas, strokes, paletteColors) {
  const ratio = Math.min(devicePixelRatio, 3);
  const w = canvas.clientWidth,
    h = canvas.clientHeight;
  canvas.width = Math.round(w * ratio);
  canvas.height = Math.round(h * ratio);
  const ctx = canvas.getContext("2d");
  ctx.scale(ratio, ratio);
  ctx.lineWidth = 1;
  ctx.strokeStyle = "#dcd3c4";
  ctx.setLineDash([3, 4]);
  for (let y = 4; y <= h - 4; y += (h - 8) / 2) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  let offset = 0,
    min = Infinity,
    max = -Infinity;
  const end = Math.max(timeSpan(strokes), 1);
  for (const s of strokes) {
    let active = false;
    ctx.strokeStyle = paletteColors[s.color];
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let i = 0; i < s.rows.length; i += 4) {
      const p = s.rows[i + 2];
      if (p < 0) {
        active = false;
        continue;
      }
      min = Math.min(min, p);
      max = Math.max(max, p);
      const x = ((offset + s.rows[i + 3]) * w) / end,
        y = h - 4 - (h - 8) * p;
      if (!active) ctx.moveTo(x, y);
      ctx.lineTo(x, y);
      active = true;
    }
    ctx.stroke();
    offset += s.rows.at(-1) + 100;
  }
  if (min === Infinity) return "无压力数据";
  return min.toFixed(2) + " – " + max.toFixed(2);
}
