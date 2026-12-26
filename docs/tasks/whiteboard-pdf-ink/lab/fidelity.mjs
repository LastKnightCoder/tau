// 只比较空间保真。端点强制吸附和限距是离线对照，不改变默认算法或旧稿。
import {
  defaults,
  initialSpeed,
  continuousSpeed,
  steadyMotion,
  fineMotion,
  directionalMotion,
  naturalMotion,
} from "../../../../packages/ink/validation/session.mjs";
import { diamond, lightZero } from "../../../../packages/ink/validation/fixtures.mjs";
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
    fineMotion: rows => filter(rows, { ...settings, ...fineMotion }),
    directionalMotion: rows => filter(rows, { ...settings, ...directionalMotion }),
    naturalMotion: rows => filter(rows, { ...settings, ...naturalMotion }),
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
      samples: diamond(),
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
  const profile = { ...defaults, width: 3, ...brush };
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

export function checkSteady(filter, compare, brush = steadyMotion) {
  const profile = { ...defaults, ...brush, width: 3 };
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
    known: checkUnseen(filter, compare, brush),
    extra: checkUnseen(filter, compare, brush, examples),
    noise,
  };
}

export function checkSlowTurns(filter, compare, brush = steadyMotion) {
  const profile = { ...defaults, ...brush, width: 3 };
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
  return { turns: checkUnseen(filter, compare, brush, examples), irregular: noise };
}

export function checkCurves(filter, compare, brush = steadyMotion) {
  const profile = { ...defaults, ...brush, width: 3 };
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
  return { outlines: checkUnseen(filter, compare, brush, outlines), varying };
}

// 仅用于验证。闭合由首末中心距离判断，不能用放大笔宽掩盖断口。
export function fineLoops() {
  const shapes = [
    {
      name: "angled-box",
      samples: [
        [0, 0, 0],
        [6, -3, 13],
        [13, -6, 31],
        [19, -9, 44],
        [22, -2, 64],
        [26, 7, 84],
        [18, 11, 104],
        [10, 15, 122],
        [7, 11, 135],
        [3, 5, 149],
        [0, 0, 166],
      ],
    },
    {
      name: "skew-triangle",
      samples: [
        [0, 0, 0],
        [0, 7, 20],
        [0, 18, 37],
        [0, 25, 55],
        [7, 21, 69],
        [16, 16, 86],
        [20, 13, 98],
        [15, 9, 119],
        [8, 5, 141],
        [0, 0, 156],
      ],
    },
    {
      name: "changing-rhombus",
      samples: [
        [0, 0, 0],
        [2, -3, 10],
        [7, -10, 22],
        [11, -16, 39],
        [16, -8, 56],
        [20, -2, 71],
        [16, 4, 87],
        [10, 13, 106],
        [6, 8, 119],
        [0, 0, 140],
      ],
    },
    {
      name: "return-after-rest",
      samples: [
        [0, 0, 0],
        [4, 4, 12],
        [12, 10, 32],
        [18, 4, 50],
        [23, 0, 61],
        [20, -3, 71],
        [13, -13, 92],
        [13, -13, 149],
        [8, -8, 167],
        [4, -4, 181],
        [0, 0, 200],
      ],
    },
  ];
  const loops = [];
  for (const { name, samples } of shapes) {
    for (const turn of [1, -1]) {
      const points = samples.flatMap(([x, y, t]) => [
        400 + turn * (x * 0.8 - y * 0.6),
        240 + x * 0.6 + y * 0.8,
        -1,
        t,
      ]);
      loops.push({
        name: name + (turn < 0 ? "-mirror" : ""),
        samples: new Float32Array(points),
        end: [400, 240],
        closed: true,
      });
    }
  }
  for (const hz of sampleRates) {
    const samples = trace(
      hz / 2 + 1,
      i => {
        const t = (2 * i) / hz,
          angle = 2 * Math.PI * t + 0.73 * Math.sin(2 * Math.PI * t + 0.6) - 0.73 * Math.sin(0.6);
        return [16 * Math.cos(angle), 8 * Math.sin(angle)];
      },
      hz
    );
    loops.push({ name: "paced-oval-" + hz, samples, end: [16, 0], closed: true });
  }
  return loops;
}

export function* capInputs() {
  for (const hz of sampleRates) {
    for (const duration of [105, 190, 380, 660]) {
      for (const phase of [0.2, 0.55, 0.85]) {
        const times = [0];
        for (let step = phase; (step * 1000) / hz < duration; step++)
          times.push((step * 1000) / hz);
        times.push(duration);
        for (const direction of [-1, 1]) {
          for (const shape of ["rhombus", "oval"]) {
            for (const closed of [false, true]) {
              const points = times.flatMap(ms => {
                const t = ms / duration;
                const travel = t + (0.66 * Math.sin(2 * Math.PI * t)) / (2 * Math.PI);
                const u = travel * (closed ? 1 : 0.9);
                const x = shape === "oval" ? Math.cos(2 * Math.PI * u) : Math.abs(4 * u - 2) - 1;
                const y =
                  shape === "oval"
                    ? Math.sin(2 * Math.PI * u)
                    : 1 - Math.abs(((4 * u + 1) % 4) - 2);
                return [
                  200 + 14 * x,
                  200 + direction * 9 * y,
                  0.18 + 0.6 * Math.sin(Math.PI * t),
                  ms,
                ];
              });
              yield {
                hz,
                duration,
                phase,
                direction,
                shape,
                closed,
                samples: new Float32Array(points),
              };
            }
          }
        }
      }
    }
  }
}

// 只统计首尾圆头的几何交叠。即使圆头不相交，笔身仍可能交叉。
export function capStudy(filter) {
  const checks = [];
  for (const { samples, ...sample } of capInputs()) {
    for (const brush of [steadyMotion, fineMotion, directionalMotion]) {
      for (const response of [0, 0.95]) {
        const out = filter(samples, { ...brush, width: 2, response, curve: 1 });
        const gap = distanceAtEnd(out, out[0], out[1]);
        const reach = (out[2] + out.at(-2)) / 2;
        checks.push({ ...sample, mode: brush.mode, response, gap, reach, overlap: gap <= reach });
      }
    }
  }
  return checks;
}

// 参数固定后，再用不同频率的非对称闭环、带缺口的弧和孤立横向跳点复核。
export function witnessChecks(filter, compare, profile = fineMotion) {
  const loops = [],
    open = [],
    spikes = [];
  for (const hz of [75, 100, 165, 200]) {
    for (const duration of [0.136, 0.257, 0.512]) {
      const steps = Math.round(hz * duration);
      for (const closed of [false, true]) {
        const samples = trace(
          steps + 1,
          i => {
            const u = (i / steps) * (closed ? 1 : 0.89);
            const angle = 2 * Math.PI * u + 0.4 * Math.sin(4 * Math.PI * u);
            return [
              10 * Math.cos(angle) + 3 * Math.sin(angle) + 1.5 * Math.cos(2 * angle),
              11 * Math.sin(angle),
            ];
          },
          steps / duration
        );
        if (closed) {
          loops.push({ name: `skew-${hz}-${duration}`, samples, end: [11.5, 0], closed: true });
        } else {
          const style = { ...profile, width: 2, response: 0 };
          compare(samples, style, 3);
          const gap = distanceAtEnd(filter(samples, style), 11.5, 0);
          open.push({ hz, duration, gap, pass: gap > style.width });
        }
      }
    }
    for (const speed of [45, 95, 185, 340]) {
      const samples = trace(
        hz + 1,
        i => [(i * speed) / hz, i === hz ? 5 : 0, 1 - (0.94 * i) / hz],
        hz
      );
      const test = brush => {
        const style = { ...brush, width: 2, response: 0.95 };
        compare(samples, style, 9);
        return Math.abs(filter(samples, style).at(-3));
      };
      const baseline = test(steadyMotion);
      const residual = test(profile);
      spikes.push({ hz, speed, baseline, residual, pass: residual <= baseline });
    }
  }
  return {
    open,
    spikes,
    witness: checkUnseen(filter, compare, { ...profile, width: 2, response: 0 }, loops),
  };
}

// 与正放的菱形和椭圆分开。倾斜环在起落时减压，两端的采样相位不同。
export function* releaseInputs() {
  for (const hz of [72, 85, 110, 160, 225]) {
    for (const duration of [122, 211, 357, 564]) {
      for (const phase of [0.34, 0.74]) {
        const times = [0];
        for (let step = phase; step * 1000 < duration * hz; step++) times.push((step * 1000) / hz);
        times.push(duration);
        for (const direction of [-1, 1]) {
          for (const closed of [false, true]) {
            const points = times.flatMap(ms => {
              const t = ms / duration;
              const a = t * Math.PI * 2;
              const angle =
                (a + 0.38 * Math.sin(a) + 0.12 * Math.sin(2 * a)) * (closed ? 1 : 0.885);
              const x = 11 * Math.cos(angle) + 2 * Math.sin(angle);
              const y = direction * 8.5 * Math.sin(angle);
              return [
                200 + 0.8 * x - 0.6 * y,
                200 + 0.6 * x + 0.8 * y,
                0.13 + 0.57 * Math.sin(Math.PI * t),
                ms,
              ];
            });
            yield {
              hz,
              duration,
              phase,
              direction,
              shape: "tilted",
              closed,
              samples: new Float32Array(points),
            };
          }
        }
      }
    }
  }
}

export function checkRelease(filter, compare, motion = directionalMotion, previous = fineMotion) {
  const spikes = [],
    releases = [];
  for (const hz of [50, 60, 75, 85, 100, 115, 165, 235, 265]) {
    for (const speed of [45, 95, 180, 280, 340, 420, 520, 680, 940]) {
      for (const height of [1, 3, 5, 7]) {
        const samples = trace(
          hz + 1,
          i => [(i * speed) / hz, i === hz ? height : 0, 1 - (0.94 * i) / hz],
          hz
        );
        const noise = profile =>
          Math.abs(filter(samples, { ...defaults, ...profile, width: 2 }).at(-3));
        const before = noise(previous),
          after = noise(motion);
        spikes.push({ hz, speed, height, before, after, pass: after <= before });
      }
    }
  }
  for (const { samples, ...sample } of [
    ...releaseInputs(),
    ...releaseWitnesses(),
    ...zeroInputs(),
  ]) {
    for (const curve of [1, 2]) {
      const brush = { ...defaults, ...motion, width: 2, curve };
      compare(samples, brush, 5);
      const out = filter(samples, brush);
      const gap = distanceAtEnd(out, out[0], out[1]);
      const reach = (out[2] + out.at(-2)) / 2;
      releases.push({
        ...sample,
        curve,
        gap,
        reach,
        pass: sample.closed ? gap < brush.width : gap > reach,
      });
    }
  }
  return { transverse: spikes, releases };
}

// 固定参数后单独留出的不等间隔样本。非对称圆角轮廓，两种绕行方向各留一个开口对照。
export function* releaseWitnesses() {
  for (const hz of [67, 96, 132, 182, 232]) {
    for (const duration of [149, 265, 423, 587]) {
      for (const direction of [-1, 1]) {
        for (const closed of [false, true]) {
          const times = [0];
          for (let i = 1; ; i++) {
            const ms = ((i - 0.48 + 0.19 * Math.sin(i * 2.3)) * 1000) / hz;
            if (ms >= duration) break;
            times.push(ms);
          }
          times.push(duration);
          const values = times.flatMap(ms => {
            const t = ms / duration;
            const a = (t + t * (1 - t) * (1 - 2 * t) * 0.55) * (closed ? 2 : 1.78) * Math.PI;
            return [
              200 + 12 * Math.cos(a) - Math.cos(3 * a) + Math.sin(2 * a),
              200 + direction * (10 * Math.sin(a) + 0.9 * Math.sin(3 * a)),
              0.16 + 0.58 * Math.sin(Math.PI * t) ** 2,
              ms,
            ];
          });
          yield {
            hz,
            duration,
            direction,
            closed,
            shape: "rounded",
            samples: new Float32Array(values),
          };
        }
      }
    }
  }
}

export function* zeroInputs() {
  for (const hz of [64, 82, 129, 174, 218])
    for (const duration of [158, 234, 351, 505])
      for (const direction of [-1, 1])
        for (const closed of [false, true])
          yield {
            shape: "zero",
            direction,
            closed,
            hz,
            duration,
            samples: lightZero(200, 200, closed, hz, duration, direction),
          };
}
