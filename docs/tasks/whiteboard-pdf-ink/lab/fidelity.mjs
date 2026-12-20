// 只比较空间保真。端点强制吸附和限距是离线对照，不改变默认算法或旧稿。
import {
  defaults,
  initialSpeed,
  continuousSpeed,
  steadyMotion,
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
    steadyMotion: rows => filter(rows, { ...settings, ...steadyMotion }),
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

export function checkUnseen(filter, compare, brush = continuousSpeed, examples = unseenExamples()) {
  const result = [];
  const profile = { ...defaults, ...brush, width: 3 };
  for (const { name, samples, end, vertex, closed } of examples) {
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

// 去掉起笔一秒，沿理想斜线的单位法向测偏差，不把前进速度算成横向抖动。
function noiseRatio(input, filtered, hz, nx, ny) {
  const length = Math.hypot(nx, ny);
  const rms = rows => {
    let sum = 0;
    for (let i = hz * 4; i < rows.length; i += 4)
      sum += ((nx * rows[i] + ny * rows[i + 1]) / length) ** 2;
    return Math.sqrt(sum / (rows.length / 4 - hz));
  };
  const raw = rms(input),
    value = rms(filtered);
  return { hz, raw, filtered: value, ratio: value / raw, pass: value < raw / 2 };
}
const sampleRates = [60, 90, 120, 144, 240];

export function checkSteady(filter, compare) {
  const profile = { ...defaults, ...steadyMotion, width: 3 };
  const examples = [
    {
      name: "mirrored-elbow",
      samples: new Float32Array([
        16, 4, -1, 0, 16, 4, 0.4, 0, 12, 4, 0.6, 9, 9, 4, 0.7, 17, 4, 4, 0.6, 29, 0, 4, 0.5, 40, 0,
        7, 0.4, 48, 0, 9, 0.3, 56, 0, 14, 0.2, 68,
      ]),
      vertex: [0, 4],
      end: [0, 14],
    },
    {
      name: "clockwise-oval",
      samples: trace(
        41,
        i => [13 * Math.cos((-i * Math.PI) / 20), 7 * Math.sin((-i * Math.PI) / 20), i / 40],
        90
      ),
      end: [13, 0],
      closed: true,
    },
    {
      name: "reverse-corner",
      samples: new Float32Array([
        22, 18, -1, 0, 20, 14, -1, 7, 17, 8, -1, 21, 15, 4, -1, 30, 13, 0, -1, 39, 9, 2, -1, 49, 4,
        4.5, -1, 60, 1, 6, -1, 74,
      ]),
      vertex: [13, 0],
      end: [1, 6],
    },
  ];
  const noise = [];
  for (const hz of sampleRates) {
    const steps = hz / 6;
    examples.push({
      name: "uphill-" + hz,
      samples: trace(
        steps + 1,
        i => [(-18 * i) / steps, (-24 * i) / steps, 0.05 + (0.9 * i) / steps],
        hz
      ),
      end: [-18, -24],
    });
    const samples = trace(
      3 * hz + 1,
      i => {
        const t = i / hz;
        const jitter = Math.sin(t * 26 * Math.PI + 0.7) + 0.25 * Math.sin(t * 54 * Math.PI);
        return [19.2 * t - 0.8 * jitter, 25.6 * t + 0.6 * jitter, 0.5];
      },
      hz
    );
    compare(samples, profile, 7);
    noise.push(noiseRatio(samples, filter(samples, profile), hz, -4, 3));
  }
  return {
    known: checkUnseen(filter, compare, steadyMotion),
    extra: checkUnseen(filter, compare, steadyMotion, examples),
    noise,
  };
}

export function checkSlowTurns(filter, compare) {
  const profile = { ...defaults, ...steadyMotion, width: 3 };
  const examples = [
    {
      name: "restart-hook",
      samples: new Float32Array([
        6, 0, 0.1, 0, 6, 5, 0.4, 14, 6, 11, 0.7, 33, 6, 16, 0.9, 46, 6, 16, 0.85, 72, 4, 17, 0.7,
        81, 2, 16, 0.45, 92, 0, 15, 0.2, 100,
      ]),
      vertex: [6, 16],
      end: [0, 15],
    },
    {
      name: "back-up",
      samples: new Float32Array([
        13, 11, -1, 0, 10, 11, -1, 12, 7, 11, -1, 24, 4, 11, -1, 35, 0, 11, -1, 50, 0, 9, -1, 60, 0,
        6, -1, 69, 0, 3, -1, 78, 0, 0, -1, 85,
      ]),
      vertex: [0, 11],
      end: [0, 0],
    },
  ];
  const noise = [];
  for (const hz of sampleRates) {
    // 新保留组的采样时刻有小幅偏移，仍严格按轨迹时间生成。
    const points = [];
    for (let i = 0; i <= 3 * hz; i++) {
      const t = (i + 0.18 * Math.sin(i * 2.05)) / hz;
      const offset = 0.72 * Math.sin(20 * Math.PI * t + 0.28) + 0.2 * Math.cos(32 * Math.PI * t);
      points.push((110 * t + 12 * offset) / 13, (-264 * t + 5 * offset) / 13, 0.5, t * 1000);
    }
    const input = new Float32Array(points);
    compare(input, profile, 3);
    noise.push(noiseRatio(input, filter(input, profile), hz, 12, 5));
    for (const speed of [20, 50, 80]) {
      examples.push({
        name: "slow-" + speed + "-" + hz,
        samples: trace(hz + 1, i => [0, (-speed * i) / hz, 0.1 + (0.8 * i) / hz], hz),
        end: [0, -speed],
      });
    }
  }
  return { turns: checkUnseen(filter, compare, steadyMotion, examples), irregular: noise };
}

export function checkCurves(filter, compare) {
  const profile = { ...defaults, ...steadyMotion, width: 3 };
  const outlines = [
    {
      name: "mirrored-hook",
      samples: new Float32Array([
        -9, 1, 0.2, 0, -9, 5, 0.5, 11, -9, 10, 0.7, 24, -9, 15, 0.9, 40, -9, 15, 0.8, 59, -6, 17,
        0.6, 69, -4, 16, 0.45, 79, -1, 14, 0.1, 91,
      ]),
      end: [-1, 14],
      vertex: [-9, 15],
    },
    {
      name: "round-return",
      samples: trace(
        81,
        i => [8 * Math.sin((Math.PI * i) / 40), 21 * Math.cos((Math.PI * i) / 40)],
        144
      ),
      end: [0, 21],
      closed: true,
    },
    {
      name: "double-hook",
      samples: new Float32Array([
        0, 5, -1, 0, 0, 11, -1, 18, 1, 16, -1, 32, 3, 19, -1, 44, 6, 21, -1, 54, 10, 21, -1, 65, 13,
        19, -1, 78, 15, 16, -1, 89, 15, 11, -1, 99, 16, 8, -1, 109, 18, 7, -1, 118, 21, 8, -1, 129,
      ]),
      vertex: [6, 21],
      end: [21, 8],
    },
  ];
  const varying = [];
  for (const hz of sampleRates) {
    const samples = trace(
      hz * 4 + 1,
      i => {
        const t = i / hz;
        const d = 24 * t + 1.5 * Math.sin(2 * Math.PI * t);
        const wobble =
          0.85 * Math.sin(24 * Math.PI * t + 0.3) + 0.15 * Math.sin(42 * Math.PI * t + 0.8);
        return [(-8 * d - 15 * wobble) / 17, (15 * d - 8 * wobble) / 17, 0.55];
      },
      hz
    );
    compare(samples, profile, 19);
    varying.push(noiseRatio(samples, filter(samples, profile), hz, -15, -8));
  }
  return { outlines: checkUnseen(filter, compare, steadyMotion, outlines), varying };
}
