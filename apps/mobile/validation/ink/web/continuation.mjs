import { makeStroke } from "../../../../../packages/ink/validation/fixtures.mjs";
import { strokeGeometry } from "../../../../../packages/ink/validation/paper.mjs";

const aligned = (x, y, u, v) => {
  const scale = Math.hypot(x, y) * Math.hypot(u, v);
  return scale > 0 && x * u + y * v >= 0.5 * scale;
};

function contactGap(previous, current) {
  if (
    !previous ||
    !current ||
    previous.channel !== current.channel ||
    previous.id + 1 !== current.id ||
    previous.epoch !== current.epoch ||
    previous.stroke.tool !== "pen" ||
    current.stroke.tool !== "pen" ||
    previous.stroke.source !== "笔" ||
    current.stroke.source !== "笔"
  )
    return;
  const gap = current.startMs - (previous.startMs + previous.stroke.rows.at(-1));
  if (gap > 0 && gap <= 16) return gap;
}

function contactDirections(a, b) {
  const start = Math.max(0, a.length - 20),
    end = Math.min(b.length - 4, 16);
  return [a.at(-4) - a[start], a.at(-3) - a[start + 1], b[end] - b[0], b[end + 1] - b[1]];
}

// 两笔各自的最大步长无法说明接点是否折返。只报告相对量，不记录位置和绝对方向。
export function contactTransition(previous, current) {
  if (contactGap(previous, current) === undefined) return;
  const a = previous.stroke.rows,
    b = current.stroke.rows;
  const gapDistance = Math.hypot(b[0] - a.at(-4), b[1] - a.at(-3));
  if (b.length < 8) return { gapDistance };
  const firstStep = Math.hypot(b[4] - b[0], b[5] - b[1]);
  const [x, y, u, v] = contactDirections(a, b);
  if ((!x && !y) || (!u && !v)) return { gapDistance, firstStep };
  const turnDegrees = (Math.atan2(Math.abs(x * v - y * u), x * u + y * v) * 180) / Math.PI;
  return { gapDistance, firstStep, turnDegrees };
}

// 只生成候选。即使压力和时间都吻合，也可能是用户有意断开的两笔。
export function interruptedPair(previous, current) {
  const gap = contactGap(previous, current);
  if (gap === undefined) return false;
  const a = previous.stroke,
    b = current.stroke;
  if (
    a.color !== b.color ||
    a.cuts.length ||
    b.cuts.length ||
    a.dx ||
    a.dy ||
    b.dx ||
    b.dy ||
    a.scale !== b.scale
  )
    return false;
  for (const key of ["mode", "width", "curve", "response", "beta"]) {
    if (a.brush[key] !== b.brush[key]) return false;
  }
  const r = a.rows,
    s = b.rows;
  if (r.length < 24 || s.length < 24 || r.at(-1) < 20 || s.at(-1) < 20) return false;
  if (r.at(-2) !== 0 || r.at(-6) < 0.35 || r.at(-10) < 0.25 || s[2] < 0 || s.at(-2) !== 0)
    return false;
  let peak = 0;
  for (let i = 2; i < s.length; i += 4) peak = Math.max(peak, s[i]);
  if (peak < 0.2) return false;
  const dx = s[0] - r.at(-4),
    dy = s[1] - r.at(-3);
  const distance = Math.hypot(dx, dy);
  if (distance > Math.min(8, 1.25 * a.brush.width) || distance / gap > 1.5) return false;
  const [x, y, u, v] = contactDirections(r, s);
  if (!aligned(x, y, dx, dy) || !aligned(x, y, u, v)) return false;
  const speed = distance / gap;
  const before = Math.hypot(x, y) / (r.at(-1) - r.at(-17));
  const after = Math.hypot(u, v) / (s[19] - s[3]);
  return Math.min(before, after, speed) * 3 >= Math.max(before, after, speed);
}

// 两个笔尖圆分离时，笔身较粗的相邻部分仍可能已经相接。
function reach(rows, x, y, dx, dy) {
  let far = 0;
  for (let i = 0; i < rows.length; i += 4) {
    far = Math.max(far, (rows[i] - x) * dx + (rows[i + 1] - y) * dy + rows[i + 2] / 2);
  }
  return far;
}

// 断触会把末点压力瞬间归零。只在笔尖附近取支撑圆，避免连接处突然变成细丝。
function shoulder(rows, from, step, width) {
  let best = from;
  for (let i = from + step; i >= 0 && i < rows.length; i += step) {
    if (Math.hypot(rows[i] - rows[from], rows[i + 1] - rows[from + 1]) > width) break;
    if (rows[i + 2] > rows[best + 2]) best = i;
  }
  return rows.subarray(best, best + 3);
}

export function proposeJoin(previous, current, filter) {
  if (!interruptedPair(previous, current)) return null;
  const { stroke: a } = previous,
    { stroke: b } = current;
  const left = strokeGeometry(a, filter, a.brush).rows;
  const right = strokeGeometry(b, filter, b.brush).rows;
  const x = left.at(-4),
    y = left.at(-3);
  const distance = Math.hypot(right[0] - x, right[1] - y);
  if (!distance || distance > Math.min(12, 2 * a.brush.width)) return null;
  const dx = (right[0] - x) / distance,
    dy = (right[1] - y) / distance;
  const blank = distance - reach(left, x, y, dx, dy) - reach(right, right[0], right[1], -dx, -dy);
  if (blank <= 0) return null;
  const width = a.brush.width;
  const start = shoulder(left, left.length - 4, -4, width);
  const end = shoulder(right, 0, 4, width);
  const pressure = diameter => Math.max(0, Math.min(1, (diameter / width - 0.25) / 1.5));
  const dt = current.startMs - previous.startMs - a.rows.at(-1);
  const link = makeStroke(
    [start[0], start[1], pressure(start[2]), 0, end[0], end[1], pressure(end[2]), dt],
    "pen",
    a.color
  );
  link.brush = { ...a.brush, mode: 0, curve: 1, response: 1 };
  return link;
}
