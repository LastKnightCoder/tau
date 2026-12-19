// 只比较空间保真。端点强制吸附和限距是离线对照，不改变默认算法或旧稿。
import {
  defaults,
  initialSpeed,
  continuousSpeed,
} from "../../../../packages/ink/validation/session.mjs";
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
    initialSpeed: rows => filter(rows, { ...settings, ...initialSpeed }),
    continuousSpeed: rows => filter(rows, { ...settings, ...continuousSpeed }),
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

// 只在候选参数冻结后调用。按手写的角点和端点目标核对，不复刻滤波过程。
export function unseenExamples() {
  const examples = [
    {
      name: "reverse",
      samples: new Float32Array([
        15, 0, -1, 0, 15, 0, -1, 0, 12, 0, -1, 8, 9, 0, -1, 16, 6, 0, -1, 24, 3, 0, -1, 32, 0, 0,
        -1, 40,
      ]),
      end: [0, 0],
    },
    {
      name: "parenthesis",
      samples: trace(
        13,
        i => [16 - 10 * Math.sin((i * Math.PI) / 12), (i - 6) * 3, 0.35 + i / 40],
        125
      ),
      end: [16, 18],
      vertex: [6, 0],
    },
    {
      name: "subscript",
      samples: new Float32Array([
        0, 4, -1, 0, 2, 2.5, -1, 7, 5, 0, -1, 16, 5, 1.5, -1, 21, 5, 5, -1, 31, 5, 9, -1, 40, 5, 13,
        -1, 52, 5, 13, -1, 61,
      ]),
      end: [5, 13],
      vertex: [5, 0],
    },
  ];
  for (const rate of [60, 120, 240]) {
    const steps = rate / 15;
    examples.push({
      name: "rotated-" + rate,
      samples: trace(steps + 1, i => [(-9 * i) / steps, (12 * i) / steps], rate),
      end: [-9, 12],
    });
  }
  examples.push(
    {
      name: "return",
      samples: trace(21, i => [i < 16 ? i * 3 : 45 - (i - 15) * 2, 6], 125),
      end: [35, 6],
      vertex: [45, 6],
    },
    {
      name: "subscript-reverse",
      samples: new Float32Array([
        7, 15, -1, 0, 7, 11, -1, 8, 7, 7, -1, 16, 7, 3, -1, 25, 7, 1, -1, 32, 4, 3, -1, 38, 1, 5,
        -1, 49,
      ]),
      vertex: [7, 1],
      end: [1, 5],
    },
    {
      name: "diamond",
      samples: new Float32Array([
        0, 0, -1, 0, 2, 2, -1, 6, 6, 6, -1, 17, 9, 9, -1, 23, 12, 12, -1, 33, 16, 8, -1, 46, 20, 4,
        -1, 57, 24, 0, -1, 65, 17, -7, -1, 85, 12, -12, -1, 100, 5, -5, -1, 122, 0, 0, -1, 140,
      ]),
      end: [0, 0],
      vertex: [12, 12],
      closed: true,
    },
    {
      name: "pause",
      samples: new Float32Array([
        0, 0, -1, 0, 4, 0, -1, 10, 7, 0, -1, 20, 7, 0, -1, 96, 7, 3, -1, 105, 7, 6, -1, 114, 7, 9,
        -1, 123,
      ]),
      end: [7, 9],
      vertex: [7, 0],
    }
  );
  return examples;
}

export function checkUnseen(filter, compare) {
  const result = [];
  const profile = { ...defaults, ...continuousSpeed, width: 3 };
  for (const { name, samples, end, vertex, closed } of unseenExamples()) {
    compare(samples, profile, 1);
    const rows = filter(samples, profile);
    const single = new Float32Array(rows.length);
    for (let at = 0; at < rows.length; at += 4)
      single.set(filter(samples.subarray(at, at + 4), profile, at === 0), at);
    const error = distanceAtEnd(rows, ...end);
    const apex = vertex ? gapAtApex(rows, ...vertex) : 0;
    const stable = single.every((v, index) => v === rows[index]);
    result.push({
      name,
      error,
      apex,
      stable,
      pass: stable && error <= profile.width * (closed ? 1 : 0.5) && apex <= profile.width * 0.5,
    });
  }
  return result;
}
