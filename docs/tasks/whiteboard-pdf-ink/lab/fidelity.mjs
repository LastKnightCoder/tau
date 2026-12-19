// 只比较空间保真。端点强制吸附和限距是离线对照，不改变默认算法或旧稿。
import { defaults } from "../../../../packages/ink/validation/session.mjs";
import { compareSignals, trace } from "../../../../packages/ink/validation/shared.mjs";

function constrain(samples, smoothed, radius) {
  for (let i = 0; i < samples.length; i += 4) {
    const dx = smoothed[i] - samples[i],
      dy = smoothed[i + 1] - samples[i + 1];
    const length = Math.hypot(dx, dy);
    if (length <= radius) continue;
    smoothed[i] = samples[i] + (dx * radius) / length;
    smoothed[i + 1] = samples[i + 1] + (dy * radius) / length;
  }
  return smoothed;
}

function distanceAtEnd(rows, x, y) {
  return Math.hypot(rows.at(-4) - x, rows.at(-3) - y);
}

function gapAtApex(rows, x, y) {
  let min = Infinity;
  for (let i = 4; i < rows.length; i += 4) {
    const ax = rows[i - 4],
      ay = rows[i - 3],
      dx = rows[i] - ax,
      dy = rows[i + 1] - ay;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
    min = Math.min(min, Math.hypot(ax + dx * t - x, ay + dy * t - y));
  }
  return min;
}

export function fidelity(filter) {
  const settings = { ...defaults, width: 3 };
  const current = rows => filter(rows, settings);
  const methods = {
    raw: rows => filter(rows, { ...settings, mode: 0 }),
    current,
    responsive: rows => filter(rows, { ...settings, beta: 0.25 }),
    snapEnd: rows => {
      const out = current(rows);
      out[out.length - 4] = rows.at(-4);
      out[out.length - 3] = rows.at(-3);
      return out;
    },
    limit: rows => constrain(rows, current(rows), settings.width / 3),
  };

  // 保持总时长和位移不变，不把采样率翻倍当成书写速度减半。
  const rates = [60, 120, 240];
  const apex = trace(17, i => [Math.min(i, 8) * 3, Math.max(0, i - 8) * 3], 125);
  const minus = trace(5, i => [i * 3, 0], 125);
  const tail = trace(33, i => [i * 1.5, i === 32 ? 5 : 0], 125);
  const path = trace(
    65,
    i => [18 * Math.cos((i * Math.PI) / 32), 18 * Math.sin((i * Math.PI) / 32)],
    125
  );
  const noise = trace(
    401,
    i => [i * 0.25, Math.sin(i * 1.64) * 1.6 + 0.3 * Math.sin(i * 2.6)],
    125
  );
  const results = {};
  for (const [key, apply] of Object.entries(methods)) {
    const stroke = apply(minus);
    const last = apply(tail);
    const drift = apply(noise);
    let energy = 0;
    for (let i = 120; i < drift.length / 4; i++) energy += drift[i * 4 + 1] ** 2;
    const { lateralRms, lag } = compareSignals(apply, settings);
    const hz = rates.map(rate => {
      const steps = rate / 15;
      const diagonal = trace(steps + 1, i => [(12 * i) / steps, (9 * i) / steps], rate);
      return { rate, error: distanceAtEnd(apply(diagonal), 12, 9) };
    });
    results[key] = {
      minusSpan: stroke.at(-4) - stroke[0],
      lastStep: distanceAtEnd(stroke, stroke.at(-8), stroke.at(-7)),
      corner: gapAtApex(apply(apex), 24, 0),
      closure: distanceAtEnd(apply(path), 18, 0),
      terminalNoise: Math.abs(last.at(-3)),
      lateralRms,
      lag,
      roughRms: Math.sqrt(energy / (drift.length / 4 - 120)),
      hz,
    };
  }
  return results;
}
