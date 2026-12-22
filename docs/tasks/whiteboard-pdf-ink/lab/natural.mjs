import assert from "node:assert/strict";
import { naturalWriting, makeStroke } from "../../../../packages/ink/validation/fixtures.mjs";
import {
  defaults,
  directionalMotion,
  naturalPen,
  smoothOutline,
  boundedOutline,
  preciseOutline,
  restore,
  serialize,
} from "../../../../packages/ink/validation/session.mjs";
import { trace } from "../../../../packages/ink/validation/shared.mjs";

const baseline = { ...defaults, ...directionalMotion, width: 7, curve: 1 };

function rms(values) {
  return Math.sqrt(values.reduce((sum, v) => sum + v * v, 0) / values.length);
}

function positions(out, clean) {
  const errors = [],
    rough = [];
  for (let i = 4; i < clean.length - 4; i += 4) {
    for (let k = i; k < i + 2; k++) {
      const error = out[k] - clean[k];
      errors.push(error);
      rough.push(out[k + 4] - clean[k + 4] + (out[k - 4] - clean[k - 4]) - 2 * error);
    }
  }
  return { position: rms(errors), roughness: rms(rough) };
}

export function motionStudy(filter, profile, hz) {
  const count = hz + 1;
  const samples = (noisy, pressure) =>
    trace(
      count,
      i => {
        const t = i / hz;
        const dy = 0.29 * Math.sin(i * 2.44) + 0.14 * Math.cos(i * 1.85);
        return [
          120 + 330 * t,
          100 + 16 * Math.sin(t * Math.PI * 6) + (noisy ? dy : 0),
          pressure(i, t),
        ];
      },
      hz
    );
  const clean = samples(false, () => 0.5);
  const noisy = samples(true, i => 0.5 + 0.06 * Math.sin(i * 2.2) + 0.035 * Math.sin(i * 1.19));
  const taper = samples(false, (_, t) => 0.04 + 0.92 * Math.sin(Math.PI * t));
  const metrics = brush => {
    const line = filter(noisy, brush);
    const sweep = filter(taper, brush);
    const widths = sweep.filter((_, i) => i % 4 === 2);
    return {
      ...positions(line, clean),
      widthNoise: rms(line.filter((_, i) => i % 4 === 2).map(v => v - brush.width)),
      peak: Math.max(...widths),
      tip: widths.at(-1),
      monotone: widths.slice(-Math.round(hz / 4)).every((w, i, a) => i === 0 || w <= a[i - 1]),
    };
  };
  const before = metrics(baseline),
    after = metrics({ ...baseline, ...profile });
  return { hz, before, after };
}

// 未用于确定系数的斜向连笔，采样间隔有起伏，横纵坐标均有扰动。
function irregular(filter, hz, profile) {
  const clean = new Float32Array((hz + 1) * 4);
  const noisy = clean.slice();
  for (let i = 0; i <= hz; i++) {
    const t = (i + (i === hz ? 0 : 0.18 * Math.sin(i * 1.92))) / hz;
    const a = 2 * Math.PI * t;
    const x = 125 + 236 * t + 8 * Math.sin(1.5 * a);
    const y = 220 + 23 * Math.sin(2 * a) + 11 * Math.sin(a);
    clean.set([x, y, 0.5, 1000 * t], 4 * i);
    noisy.set([x + 0.27 * Math.sin(i * 2.59), y + 0.35 * Math.cos(i * 2.23), 0.5, 1000 * t], 4 * i);
  }
  const before = positions(filter(noisy, baseline), clean);
  const after = positions(filter(noisy, profile), clean);
  return { hz, before, after };
}

function pressureTransitions(filter, compare, profile) {
  const results = [];
  for (const pressure of [0.1, 0.2, 0.35, 0.52, 0.75]) {
    const samples = trace(
      240,
      i => [2 * i, 5, i < 40 ? 0.83 : pressure + 0.045 * Math.sin(2.33 * i)],
      120
    );
    compare(samples, profile, 11);
    const stats = brush => {
      const stable = filter(samples, brush).filter((_, i) => i > 400 && i % 4 === 2);
      const mean = stable.reduce((a, b) => a + b, 0) / stable.length;
      return { mean, noise: rms(stable.map(v => v - mean)) };
    };
    const before = stats(baseline),
      after = stats(profile);
    assert.ok(
      after.noise < before.noise && Math.abs(after.mean - before.mean) < 0.15,
      "重压后持续轻写变细或振荡 " + pressure
    );
    results.push({ pressure, before, after });
  }
  return results;
}

// 冻结后换用连续的双环，最后一段沿切线提笔，检查不同速率和加速抬笔。
function releaseStudy(filter, compare, profile) {
  const results = [];
  for (const hz of [74, 113, 192])
    for (const releaseMs of [45, 95, 180]) {
      const samples = trace(
        hz + 1,
        i => {
          const t = i / hz,
            a = 2 * Math.PI * t;
          const p = 0.04 + 0.76 * Math.min(1, ((1 - t) * 1000) / releaseMs);
          return [220 + 42 * Math.sin(a) + 90 * t, 130 + 23 * Math.sin(2 * a), p];
        },
        hz
      );
      compare(samples, profile, 7);
      const out = filter(samples, profile);
      const tail = out.filter(
        (_, k) => k % 4 === 2 && k >= (hz - Math.floor((hz * releaseMs) / 1000)) * 4
      );
      const tip = tail.at(-1);
      const prior = filter(samples, baseline).at(-2);
      assert.ok(tip > 0 && tail.every((d, i) => i === 0 || d <= tail[i - 1]), "双环收笔反弹或消失");
      results.push({ hz, releaseMs, prior, tip, thinner: tip < prior });
    }
  return results;
}

// 单向快划后停顿，不应因速度变化产生可见的反向笔段。
export function checkStop(filter, compare, candidate = boundedOutline) {
  let oldPeak = 0,
    peak = 0,
    count = 0;
  for (const [jump, ms] of [
    [16, 4],
    [18, 5],
    [20, 8],
  ]) {
    for (const angle of [0, Math.PI / 2, Math.PI, 1.3 * Math.PI, -0.7]) {
      const x = Math.cos(angle),
        y = Math.sin(angle);
      const positions = [0, jump, jump + 3, jump + 3, jump + 3, jump + 3, jump + 4, jump + 6];
      const raw = trace(
        positions.length,
        i => [
          240 + positions[i] * x,
          220 + positions[i] * y,
          i === positions.length - 1 ? 0 : 0.08,
        ],
        1000 / ms
      );
      const reverse = brush => {
        const profile = { ...defaults, ...brush, width: 5 };
        const rows = filter.envelope(filter(raw, profile), profile.mode);
        if (brush === candidate) compare(raw, profile, 1);
        let loss = 0;
        for (let i = 4; i < rows.length; i += 4) {
          const step = (rows[i] - rows[i - 4]) * x + (rows[i + 1] - rows[i - 3]) * y;
          loss += Math.max(0, -step);
        }
        assert.ok(
          Math.hypot(rows.at(-4) - raw.at(-4), rows.at(-3) - raw.at(-3)) <= rows.at(-2) / 2,
          "快划末点落在笔尖外"
        );
        return loss;
      };
      oldPeak = Math.max(oldPeak, reverse(smoothOutline));
      peak = Math.max(peak, reverse(candidate));
      count++;
    }
  }
  assert.ok(peak < 0.1 && peak < oldPeak, "停顿时回弹超过十分之一画板单位");
  return { count, oldPeak, peak };
}

export function checkNatural(filter, compare, pen = naturalPen) {
  const profile = { ...baseline, ...pen };
  const waves = [60, 120, 240].map(hz => motionStudy(filter, profile, hz));
  for (const { hz, before, after } of waves) {
    assert.ok(
      after.roughness < before.roughness && after.position <= 1.1 * before.position,
      "曲线振荡或位置偏差 " + hz
    );
    assert.ok(after.widthNoise <= 0.7 * before.widthNoise, "笔压波动没有降低 " + hz);
    assert.ok(
      after.peak >= 0.95 * before.peak && after.peak <= before.peak,
      "峰值压力被削平或放大 " + hz
    );
    assert.ok(
      after.tip > 0 && after.tip <= 0.75 * before.tip && after.monotone,
      "减压末段突变或未收束 " + hz
    );
  }
  const ratios = waves
    .map(({ before, after }) => after.roughness / before.roughness)
    .sort((a, b) => a - b);
  assert.ok(ratios[1] <= 0.8, "二阶差误差中位改善不足");
  const independent = [67, 97, 138, 172, 228].map(hz => irregular(filter, hz, profile));
  for (const { hz, before, after } of independent) {
    assert.ok(
      after.roughness < before.roughness && after.position <= before.position * 1.1,
      "变速连笔退化 " + hz
    );
  }

  const force = (values, tick = 8) =>
    new Float32Array(values.flatMap((p, i) => [2 * i, 10, p, tick * i]));
  const held = force([0.5, 0.5, 0.5, 0.5, 0.5, 0.5]);
  assert.deepEqual(
    filter(held, profile),
    filter(held, { ...profile, curve: 1 }),
    "恒压不应产生人为笔锋"
  );
  const missing = force([0.85, 0.55, 0.25, -1, 0.12]);
  const cooked = filter(missing, profile);
  assert.equal(cooked.at(-6), profile.width, "无压样本未等宽");
  assert.equal(cooked.at(-2), filter(force([0.12]), profile)[2], "恢复后带入缺压前的状态");
  assert.ok(
    filter(force([0.9, 0.9, 0.9, 0.9, 0], 65), profile).at(-2) > profile.width,
    "单次突降误判出锋"
  );
  const stationary = force([0.1, 0.1, 0.1, 0.1]);
  for (let j = 0; j < stationary.length; j += 4) stationary[j] = 0;
  assert.deepEqual(
    filter(stationary, profile),
    filter(stationary, { ...profile, curve: 1 }),
    "停笔或单点变化"
  );
  const strokes = [];
  const marks = [];
  for (const { name, width, color, rows } of naturalWriting(250)) {
    const brush = { ...profile, width };
    compare(rows, brush, 5);
    const all = filter(rows, brush);
    const mono = filter(rows, { ...brush, response: 0 });
    const pieces = new Float32Array(rows.length);
    for (let i = 0; i < rows.length; i += 4) {
      pieces.set(filter(rows.subarray(i, i + 4), brush, i === 0), i);
      assert.equal(mono[i + 2], width, "等宽配置出现笔锋");
      assert.equal(all[i + 3], rows[i + 3], "时间被修改");
      assert.ok(all[i + 2] > 0 && Number.isFinite(all[i + 2]), "笔宽异常");
      assert.equal(all[i], mono[i], "压力改变中心线横坐标");
      assert.equal(all[i + 1], mono[i + 1], "压力改变中心线纵坐标");
    }
    assert.deepEqual(pieces, all, "跨批位置、压力或笔锋不连续 " + name);
    const old = filter(rows, { ...baseline, width });
    marks.push({ name, points: rows.length / 4, oldTip: old.at(-2), tip: all.at(-2) });
    const stroke = makeStroke(rows, "pen", color);
    stroke.brush = brush;
    strokes.push(stroke);
  }
  const valid = naturalWriting(100).at(-1).rows;
  const expected = filter(valid, profile);
  const first = filter(valid.slice(0, 28), profile);
  const bad = valid.slice(28, 48);
  bad[bad.length - 2] = 1.5;
  assert.throws(() => filter(bad, profile, false), /非法/);
  assert.deepEqual(first, expected.slice(0, 28));
  assert.deepEqual(
    filter(valid.slice(28), profile, false),
    expected.slice(28),
    "坏批污染压力或位置状态"
  );
  const json = serialize(strokes, profile);
  const reopened = restore(json, { mixed: true });
  assert.equal(serialize(reopened.strokes, reopened.config), json);
  const ends = marks.filter(m => ["hook", "right", "ink"].includes(m.name));
  assert.ok(ends.length && ends.every(m => m.tip < m.oldTip), "短尾提笔拖粗");
  return {
    waves,
    independent,
    marks,
    transitions: pressureTransitions(filter, compare, profile),
    doubleLoops: releaseStudy(filter, compare, profile),
  };
}

// 方向补偿曾把孤立横跳当成转弯，同时要保住带噪弯钩的真实上挑。
export function checkTurn(filter, compare, previous, candidate) {
  return [74, 97, 113, 137, 218].map(hz => {
    const n = Math.round(hz * 0.2);
    const spike = trace(2 * n, i => [(45 * i) / hz, i === n ? 180 / hz : 0, 0.15], hz);
    const run = (rows, pen) => filter(rows, { ...defaults, ...pen, width: 2.5 });
    const sway = pen => Math.max(...run(spike, pen).filter((_, i) => i % 4 === 1));
    assert.ok(sway(candidate) <= sway(previous), "孤立横跳被当作折钩放大");
    const samples = Array.from({ length: 12 }, (_, j) =>
      trace(
        n + 1,
        i => {
          const t = i / n,
            u = Math.max(0, (t - 0.62) / 0.38);
          const x = 0.45 * t - 4.2 * u * u;
          const y = t <= 0.62 ? (13 * t) / 0.62 : 13 + 1.6 * u - 4.6 * u * u;
          return [
            x + 0.15 * Math.sin(i * 2.1 + j * 1.7),
            y + 0.15 * Math.sin(i * 1.8 - j),
            0.07 + 0.09 * Math.sin(Math.PI * t),
          ];
        },
        hz
      )
    );
    compare(samples[0], { ...defaults, ...candidate, width: 2.5 }, 3);
    const error = pen =>
      samples.reduce((sum, rows) => {
        const line = run(rows, pen);
        return sum + Math.hypot(line.at(-4) - rows.at(-4), line.at(-3) - rows.at(-3));
      }, 0) / samples.length;
    const before = error(previous),
      after = error(candidate);
    assert.ok(after < before, "强扰动下的弯钩末点偏差没有减小");
    return { hz, before, after };
  });
}

// 小竖钩的上挑只有 1.6 个单位，平滑过强会把整段吞成圆头。
export function checkFineWriting(filter, compare, prior, candidate) {
  return [60, 120, 240].map(hz => {
    const raw = [];
    const knots = [
      [0, 0, 0.14, 0],
      [0, 4.8, 0.18, 104],
      [0, 5.6, 0.12, 130],
      [-0.8, 4.8, 0.065, 155],
      [-1.64, 4, 0.012, 180],
    ];
    for (let i = 1; i < knots.length; i++) {
      const a = knots[i - 1],
        b = knots[i];
      const steps = Math.max(1, Math.round(((b[3] - a[3]) * hz) / 1000));
      for (let j = i === 1 ? 0 : 1; j <= steps; j++)
        raw.push(...a.map((v, k) => v + (b[k] - v) * (j / steps)));
    }
    const hook = Float32Array.from(raw);
    const sweep = trace(
      hz + 1,
      i => [(155 * i) / hz, 0, 0.5 + 0.32 * Math.sin((8 * Math.PI * i) / hz)],
      hz
    );
    function measure(profile) {
      const brush = { ...defaults, ...profile, width: 2.5 };
      compare(hook, brush, 1);
      const edge = filter.envelope(filter(hook, brush), profile.mode);
      const lift = Math.max(...edge.filter((_, i) => i % 4 === 1)) - edge.at(-3);
      const pen = { ...brush, width: 6 };
      compare(sweep, pen, 3);
      const target = filter(sweep, { ...pen, curve: 1 });
      const actual = filter(sweep, pen);
      const errors = [];
      for (let i = Math.round(0.16 * hz) * 4 + 2; i < actual.length; i += 4)
        errors.push(actual[i] - target[i]);
      return { lift, error: rms(errors) };
    }
    const before = measure(prior),
      after = measure(candidate);
    assert.ok(after.lift > 0.8 && after.lift <= 1.6, "小钩失去上挑或超出行程");
    assert.ok(after.error < before.error, "连续提按的笔宽跟随误差回退");
    return {
      hz,
      oldLift: before.lift,
      lift: after.lift,
      oldError: before.error,
      error: after.error,
    };
  });
}

// 区分沿笔方向的滞后和垂直方向的抖动。末尾 80 ms 从轻压连续减到零。
export function checkPrecision(filter, compare, candidate = preciseOutline) {
  const result = [];
  for (const hz of [60, 120, 240])
    for (const speed of [45, 100, 180]) {
      const samples = trace(
        hz + 1,
        i => [
          (speed * i) / hz,
          10 + 0.22 * Math.sin(i * 2.34) + 0.13 * Math.sin(i * 1.84),
          0.28 * Math.min(1, (hz - i) / (hz * 0.08)),
        ],
        hz
      );
      const measure = profile => {
        const brush = { ...defaults, ...profile, width: 6 };
        compare(samples, brush, 7);
        const rows = filter(samples, brush);
        const noise = [];
        for (let i = 12; i < rows.length; i += 4)
          noise.push(rows[i + 1] - 2 * rows[i - 3] + rows[i - 7]);
        return { roughness: rms(noise), tip: rows.at(-2) };
      };
      const before = measure(boundedOutline),
        after = measure(candidate);
      assert.ok(after.tip > 0 && after.tip < before.tip, "轻压收笔消失或拖粗");
      if (speed === 45) assert.ok(after.roughness < before.roughness, "低速横向抖动未减弱");
      result.push({ hz, speed, before, after });
    }
  return result;
}
