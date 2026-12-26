import { createFilter } from "../../../../packages/ink/src/wasm.mjs";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { createHash } from "node:crypto";
import { signals, trace, compareSignals } from "../../../../packages/ink/validation/shared.mjs";
import {
  defaults,
  continuousSpeed,
  steadyMotion,
  fineMotion,
  directionalMotion,
  naturalMotion,
  boundedOutline,
  preciseOutline,
  detailedOutline,
  fineWriting,
  turnFollow,
  smoothOutline,
  restore,
  serialize,
} from "../../../../packages/ink/validation/session.mjs";
import { makeStroke, naturalWriting } from "../../../../packages/ink/validation/fixtures.mjs";
import { encode, decode, storageExperiment } from "./storage.mjs";

const lab = fileURLToPath(new URL(".", import.meta.url));
const output = fileURLToPath(new URL("../../../../output/ink-exploration/", import.meta.url));
const target = join(output, "target");
mkdirSync(output, { recursive: true });
const options = { cwd: lab, env: { ...process.env, CARGO_TARGET_DIR: target } };
function cargo(...args) {
  const result = spawnSync("cargo", [...args, "--locked"], { ...options, stdio: "inherit" });
  if (result.status !== 0) throw result.error ?? Error("Cargo 失败 " + args.join(" "));
}

cargo("build", "--release", "--bin", "reference");
cargo(
  "build",
  "--manifest-path",
  "../../../../packages/ink/wasm/Cargo.toml",
  "--features",
  "lab-transfer",
  "--release",
  "--lib",
  "--target",
  "wasm32-unknown-unknown"
);
if (process.argv.includes("--candidates")) {
  cargo(
    "check",
    "--features",
    "candidates",
    "--target",
    "wasm32-unknown-unknown",
    "--target",
    "aarch64-apple-ios",
    "--target",
    "aarch64-linux-android"
  );
  cargo("run", "--features", "candidates", "--bin", "candidates");
}
const bytes = readFileSync(join(target, "wasm32-unknown-unknown/release/tau_ink_wasm.wasm"));
const filter = createFilter(bytes);
const exe = join(target, "release", process.platform === "win32" ? "reference.exe" : "reference");
function reference(rows, { mode, width, response, beta, curve = 1 }, batch, edges = false) {
  const args = [mode, width, response, beta, batch, curve].map(String);
  if (edges) args.push("--edges");
  const result = spawnSync(exe, args, {
    ...options,
    input: Buffer.from(rows.buffer, rows.byteOffset, rows.byteLength),
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.status !== 0) throw result.error ?? Error(result.stderr.toString());
  return { buffer: result.stdout, ms: Number(result.stderr.toString()) / 1000 };
}

const configs = [0, 1, 2].map(mode => ({ mode, width: 8, response: 1, beta: 0.075 }));
function compare(rows, config, batch) {
  const native = reference(rows, config, batch);
  const start = performance.now();
  const actual = filter(rows, config);
  const wasmMs = performance.now() - start;
  const size = rows.length;
  assert.equal(native.buffer.byteLength, size * 4);
  if (!native.buffer.equals(Buffer.from(actual.buffer))) {
    const expected = new Float32Array(Uint8Array.from(native.buffer).buffer);
    const index = actual.findIndex((v, i) => !Object.is(v, expected[i]));
    throw Error("原生与 Wasm 第 " + index + " 项不同 " + expected[index] + " / " + actual[index]);
  }
  return { nativeMs: native.ms, wasmMs };
}

if (process.argv.includes("--precision")) {
  const { checkStop, checkNatural, checkPrecision, checkFineWriting, checkTurn, motionStudy } =
    await import("./natural.mjs");
  const previous =
    process.env.INK_PREVIOUS_WASM && createFilter(readFileSync(process.env.INK_PREVIOUS_WASM));
  const check = (input, style, batch) => {
    compare(input, style, batch);
    const native = reference(input, style, batch, true);
    assert.ok(
      native.buffer.equals(Buffer.from(filter.envelope(filter(input, style), style.mode).buffer)),
      "轮廓分批结果不同"
    );
    if (previous) {
      for (const { mode } of [boundedOutline, preciseOutline, detailedOutline, fineWriting]) {
        const old = { ...style, mode };
        assert.deepEqual(
          filter.envelope(filter(input, old), mode),
          previous.envelope(previous(input, old), mode),
          "既有自然笔轮廓发生变化"
        );
      }
    }
  };
  console.table(checkTurn(filter, check, fineWriting, turnFollow));
  console.table(checkFineWriting(filter, check, detailedOutline, turnFollow));
  const writing = checkNatural(filter, check, turnFollow);
  console.table(
    writing.waves.map(({ hz, after }) => {
      const prior = motionStudy(filter, detailedOutline, hz).after;
      return {
        hz,
        previousNoise: prior.widthNoise,
        widthNoise: after.widthNoise,
        peak: after.peak,
        tip: after.tip,
      };
    })
  );
  console.table(
    checkPrecision(filter, check, turnFollow).map(({ hz, speed, before, after }) => ({
      hz,
      speed,
      roughnessReduction: 1 - after.roughness / before.roughness,
      oldTip: before.tip,
      tip: after.tip,
    }))
  );
  console.log("自然书写", writing.marks.length, "急停", checkStop(filter, check, turnFollow));
  process.exit(0);
}

const fixtures = signals();
const report = {
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  wasmBytes: bytes.byteLength,
  wasmDigest: createHash("sha256").update(bytes).digest("hex"),
  pointsCompared: 0,
  signals: {},
  filters: configs.map(o => ({ mode: o.mode, ...compareSignals(filter, o) })),
};
for (const [id, rows] of Object.entries(fixtures)) {
  report.signals[id] = rows.length / 4;
  for (const config of configs) {
    compare(rows, config, 37);
    const one = filter(rows, config);
    const parts = new Float32Array(rows.length);
    for (let i = 0; i < rows.length; i += 4 * 17) {
      parts.set(filter(rows.subarray(i, i + 4 * 17), config, i === 0), i);
    }
    assert.deepEqual(parts, one);
    report.pointsCompared += rows.length / 4;
  }
}

// 预期由夹具手算，避免两个构建复制同一错误。
assert.deepEqual([...filter(fixtures.dot, configs[2])], [7, 9, 2, 0]);
const pressure = filter(fixtures.pressure, configs[0]);
assert.deepEqual([pressure[2], pressure[242], pressure.at(-2)], [2, 8, 14]);
// 两条曲线只改变压力映射。按 1/4、3/4 和缺失压力手算宽度，避免两个后端同错。
const measured = trace(3, i => [i, 2, [0.25, 0.75, -1][i]]);
for (const [curve, expected] of [
  [1, [5, 11, 8]],
  [2, [3.875, 12.125, 8]],
]) {
  const brush = { ...configs[2], curve };
  compare(measured, brush, 2);
  const out = filter(measured, brush);
  assert.deepEqual([out[2], out[6], out[10]], expected);
}
assert.throws(() => filter(measured, { ...configs[2], curve: 99 }), /非法/);
report.curvesVerified = true;
const duplicate = filter(fixtures.duplicate, configs[0]);
assert.deepEqual([duplicate[2], duplicate[6], duplicate[10], duplicate[14]], [8, 14, 2, 8]);
assert.throws(() => filter(new Float32Array([0, 1, 1, 5, 0, 1, 1, 2])), /非法/);
assert.throws(() => filter(new Float32Array([NaN, 1, 1, 0])), /非法/);
assert.throws(() => filter(new Float32Array([1, 1, 1])), /四个/);
assert.deepEqual(decode(encode(fixtures.duplicate)), fixtures.duplicate);
assert.throws(() => decode(encode(fixtures.duplicate).subarray(0, -1)), /不完整/);

if (process.argv.includes("--bench")) {
  const rows = trace(1_000_000, i => [
    512 + 360 * Math.sin(i / 200),
    360 + 200 * Math.cos(i / 48),
    0.5 + 0.45 * Math.sin(i / 67),
  ]);
  compare(rows, configs[2], 256);
  report.million = Array.from({ length: 5 }, () => compare(rows, configs[2], 256));
  report.storage = storageExperiment();
}

if (process.argv.includes("--fidelity")) {
  const profile = { ...defaults, ...continuousSpeed, width: 3 };
  for (const input of Object.values(fixtures)) {
    compare(input, profile, 5);
    const split = new Float32Array(input.length);
    for (let i = 0; i < input.length; i += 68)
      split.set(filter(input.subarray(i, i + 68), profile, i === 0), i);
    assert.deepEqual(split, filter(input, profile));
  }
  // 旧解释器不能把新模式降级为现有低通。混排重开仍须保住每笔原先的选择。
  const oldStroke = makeStroke(fixtures.corner, "mono", 1);
  oldStroke.brush = { ...defaults };
  const trialStroke = makeStroke(fixtures.pressure, "pen", 0);
  trialStroke.brush = profile;
  const encodeStudy = strokes => serialize(strokes, profile);
  const old = serialize([oldStroke], defaults);
  const prior = restore(old);
  assert.equal(serialize(prior.strokes, prior.config), old);
  for (const group of [[trialStroke], [oldStroke, trialStroke]]) {
    const sample = encodeStudy(group);
    assert.throws(() => restore(sample), /格式/);
    const loaded = restore(sample, { mixed: true });
    assert.equal(serialize(loaded.strokes, loaded.config), sample);
    assert.deepEqual(
      loaded.strokes.map(s => s.brush.mode),
      group.map(s => s.brush.mode)
    );
    const invalid = JSON.parse(sample);
    invalid.strokes[0].brush.mode = 99;
    assert.throws(() => restore(JSON.stringify(invalid), { mixed: true }), /笔型/);
  }
  const { fidelity } = await import("./fidelity.mjs");
  const results = fidelity(filter);
  writeFileSync(join(output, "fidelity.json"), JSON.stringify(results, null, 2) + "\n");
  const { raw, continuousSpeed: trial } = results;
  const radius = profile.width / 2;
  assert.ok(Math.abs(trial.minusSpan - raw.minusSpan) <= radius, "短横未达到抬笔位置");
  assert.ok(trial.corner <= radius && trial.closure <= profile.width, "急转或闭环丢失");
  assert.ok(
    trial.lateralRms < raw.lateralRms / 2 && trial.roughRms < raw.roughRms / 2,
    "慢线抖动未充分抑制"
  );
  assert.ok(
    trial.terminalNoise < raw.terminalNoise && trial.lastStep < results.snapEnd.lastStep,
    "抬笔噪声或末段跳变"
  );
  assert.ok(
    trial.hz.every(({ error }) => error <= radius),
    "采样率变化导致斜线终点偏离"
  );
}
if (process.argv.includes("--holdout")) {
  const { checkUnseen } = await import("./fidelity.mjs");
  const checks = checkUnseen(filter, compare);
  writeFileSync(join(output, "holdout.json"), JSON.stringify(checks, null, 2) + "\n");
  assert.deepEqual(
    checks.filter(v => !v.pass),
    [],
    "新样本出现分批差异或超过半个笔宽"
  );
}
const bounded = process.argv.includes("--bounded");
const edges = bounded || process.argv.includes("--edges");
const natural = edges || process.argv.includes("--natural");
if (edges) {
  // 快速轻划曾缩成点。只用本次接触判断，不能把回钩、点按或笔身暂时报零当作短直线。
  const light = { ...defaults, width: 5.5, curve: 2 };
  for (const [name, expected, input] of [
    ["轻压短划", true, [0, 0, 0.08, 0, 7, 0, 0, 4]],
    ["弱压孤立跳变", false, [0, 0, 0.08, 0, 20, 0, 0, 4]],
    ["弱压分批跳变", false, [0, 0, 0.08, 0, 0, -7, 0.08, 4, 0, -16, 0.04, 8, 0, -19, 0, 12]],
    ["相同速度且有充分压力", true, [0, 0, 0.4, 0, 20, 0, 0, 4]],
    ["反向短划", true, [12, 7, 0.13, 0, 10, 7, 0.08, 4, 8, 7, 0, 9]],
    ["点按漂移", false, [0, 0, 0.2, 0, 0.6, 0, 0, 4]],
    ["同一时刻的重复采样", false, [0, 0, 0.2, 0, 10, 0, 0, 0]],
    ["缺压", false, [0, 0, -1, 0, 5, 0, -1, 4]],
    ["折返", false, [0, 0, 0.2, 0, 8, 0, 0.2, 4, 4, 0, 0, 8]],
    ["转折", false, [0, 0, 0.2, 0, 6, 0, 0.3, 4, 6, 6, 0, 8]],
    ["中途零压", false, [0, 0, 0.2, 0, 4, 0, 0, 4, 8, 0, 0, 8]],
    ["孤立跳点", false, [0, 0, 0.2, 0, 80, 0, 0, 4]],
    ["末点仍在书写", false, [0, 0, 0.2, 0, 8, 0, 0.3, 4]],
  ]) {
    const rows = new Float32Array(input);
    const filtered = filter(rows, light);
    assert.equal(filter.shortenedLine(rows, filtered), expected, name);
    if (!expected) continue;
    const direct = filter(rows, { ...light, mode: 0 });
    for (let i = 0; i < rows.length; i += 4) {
      assert.equal(direct[i], rows[i], name);
      assert.equal(direct[i + 1], rows[i + 1], name);
      assert.equal(direct[i + 2], filtered[i + 2], name);
      assert.equal(direct[i + 3], rows[i + 3], name);
    }
  }
  // 独立列出弱压急跳的夹具。这些样本沿用原有滤波，另用同轨迹的确压组核对终点。
  const jumps = new Set(["9/2/4", "16/2/4", "22/2/4", "22/2/8", "22/3/4"]);
  report.shortLines = [];
  for (const base of [light, { ...defaults, ...(bounded ? boundedOutline : smoothOutline) }]) {
    for (const width of [1, 3, 5.5, 9.5, 18]) {
      const style = { ...base, width };
      let total = 0,
        missed = 0,
        guarded = 0,
        remaining = 0,
        changed = 0;
      for (const span of [2, 3, 5, 9, 16, 22]) {
        for (const count of [2, 3, 6, 11]) {
          for (const dt of [4, 8]) {
            for (let i = 0; i < 8; i++) {
              const angle = (i * Math.PI) / 4;
              const dx = Math.cos(angle) * span;
              const dy = Math.sin(angle) * span;
              const rows = trace(
                count,
                j => [
                  400 + (dx * j) / (count - 1),
                  200 + (dy * j) / (count - 1),
                  j === count - 1 ? 0 : 0.1,
                ],
                1000 / dt
              );
              const out = filter(rows, style);
              const covers = values =>
                Math.hypot(rows.at(-4) - values.at(-4), rows.at(-3) - values.at(-3)) <=
                values.at(-2) / 2;
              if (!covers(out)) missed++;
              const direct = filter.shortenedLine(rows, out);
              if (direct) changed++;
              const covered = covers(direct ? filter(rows, { ...style, mode: 0 }) : out);
              if (!covered) remaining++;
              if (jumps.has([span, count, dt].join("/"))) {
                guarded++;
                assert.equal(direct, false, "低压跳点画出了额外线段");
                const firm = rows.slice();
                for (let k = 2; k < firm.length - 4; k += 4) firm[k] = 0.4;
                const normal = filter(firm, style);
                assert.ok(
                  covers(
                    filter.shortenedLine(firm, normal)
                      ? filter(firm, { ...style, mode: 0 })
                      : normal
                  ),
                  "实际有压力的快划没有到达末点"
                );
              } else {
                assert.ok(
                  covered,
                  "短直线末点未覆盖 " + JSON.stringify({ style, span, count, dt, i })
                );
              }
              total++;
            }
          }
        }
      }
      report.shortLines.push({
        mode: style.mode,
        width,
        total,
        missed,
        changed,
        guarded,
        remaining,
      });
    }
  }
  const brush = { ...defaults, ...(bounded ? boundedOutline : smoothOutline), width: 7 };
  let points = 0,
    rendered = 0;
  for (const { rows, width } of [
    ...naturalWriting(250),
    ...Object.values(fixtures).map(rows => ({ rows, width: 7 })),
  ]) {
    const style = { ...brush, width };
    const samples = filter(rows, style);
    const prior = filter(rows, { ...style, mode: smoothOutline.mode });
    assert.deepEqual(
      prior,
      filter(rows, { ...style, mode: naturalMotion.mode }),
      "轮廓改变了采样滤波结果"
    );
    for (let j = 2; j < prior.length; j += 4) {
      assert.equal(samples[j], prior[j], "抑制回弹改变了直径");
      assert.equal(samples[j + 1], prior[j + 1], "抑制回弹改变了时间");
    }
    const geometry = filter.envelope(samples);
    assert.deepEqual(geometry.slice(0, 4), samples.slice(0, 4), "起点改变");
    assert.deepEqual(geometry.slice(-4), samples.slice(-4), "末点改变");
    for (const batch of [1, 5, 64]) {
      const native = reference(rows, style, batch, true);
      assert.ok(
        native.buffer.equals(Buffer.from(geometry.buffer)),
        "原生分批轮廓与整笔不一致，批量 " + batch
      );
    }
    points += rows.length / 4;
    rendered += geometry.length / 4;
  }
  report.outline = { points, rendered };
}
const directional = natural || process.argv.includes("--directional");
const fine = directional || process.argv.includes("--fine");
if (fine || process.argv.includes("--steady")) {
  const {
    fidelity,
    checkSteady,
    checkSlowTurns,
    checkCurves,
    checkUnseen,
    fineLoops,
    capStudy,
    witnessChecks,
    checkRelease,
  } = await import("./fidelity.mjs");
  const results = fidelity(filter);
  const { raw, continuousSpeed: prior } = results;
  const key = natural
    ? "naturalMotion"
    : directional
      ? "directionalMotion"
      : fine
        ? "fineMotion"
        : "steadyMotion";
  const trial = results[key];
  const motion = bounded
    ? { mode: boundedOutline.mode, beta: boundedOutline.beta }
    : natural
      ? naturalMotion
      : directional
        ? directionalMotion
        : fine
          ? fineMotion
          : steadyMotion;
  const profile = { ...defaults, ...motion, width: 3 };
  const checks = {
    ...checkSteady(filter, compare, profile),
    ...checkSlowTurns(filter, compare, profile),
    ...checkCurves(filter, compare, profile),
  };
  const summary = { results };
  if (fine) {
    Object.assign(checks, witnessChecks(filter, compare, motion));
    if (natural) {
      const { checkNatural, checkStop } = await import("./natural.mjs");
      if (bounded) report.stop = checkStop(filter, compare);
      summary.writing = checkNatural(filter, compare, bounded ? boundedOutline : undefined);
      Object.assign(checks, checkRelease(filter, compare, motion, directionalMotion));
    } else if (directional) Object.assign(checks, checkRelease(filter, compare));
    const caps = capStudy(filter);
    writeFileSync(join(output, "caps.json"), JSON.stringify(caps) + "\n");
    const loops = fineLoops();
    const thin = { ...profile, width: 2, response: 0 };
    summary.baselineLoops = checkUnseen(filter, compare, { ...thin, ...steadyMotion }, loops);
    checks.thin = checkUnseen(filter, compare, thin, loops);
    const saved = (natural ? [0, 2, 6, 7, 8] : directional ? [0, 2, 5, 6, 7] : [0, 2, 5, 6]).map(
      (mode, i) => {
        const stroke = makeStroke(loops[i].samples, "mono", i);
        stroke.brush = { ...thin, mode };
        return stroke;
      }
    );
    const encoded = serialize(saved, thin);
    const reopened = restore(encoded, { mixed: true });
    assert.deepEqual(
      reopened.strokes.map(s => s.brush.mode),
      saved.map(s => s.brush.mode)
    );
    assert.equal(serialize(reopened.strokes, reopened.config), encoded);
    assert.throws(() => restore(encoded), /格式/);
  }
  Object.assign(summary, checks);
  const previous = process.env.INK_PREVIOUS_WASM;
  if (previous) {
    const oldBytes = readFileSync(previous);
    const old = createFilter(oldBytes);
    const newest = bounded ? boundedOutline.mode : edges ? smoothOutline.mode : profile.mode;
    assert.throws(() => old(fixtures.dot, { ...profile, mode: newest }), /非法/);
    let compared = 0;
    for (const input of Object.values(fixtures))
      for (let mode = 0; mode < newest; mode++)
        for (const curve of edges ? [1, 2, 3] : [1, 2]) {
          const style = { ...defaults, mode, curve, beta: mode >= 3 ? 0.2 : defaults.beta };
          assert.deepEqual(filter(input, style), old(input, style));
          compared += input.length / 4;
        }
    summary.previous = { digest: createHash("sha256").update(oldBytes).digest("hex"), compared };
  }
  if (process.argv.includes("--bench-steady")) {
    // 只比较核心批处理。原生计时位于进程内部，Wasm 包含 JS 边界的内存拷贝。
    const rows = trace(
      100_000,
      i => [
        480 + 420 * Math.cos(i * 0.015),
        230 + 190 * Math.sin(i * 0.032),
        0.5 + 0.48 * Math.sin(i * 0.008),
      ],
      240
    );
    const timed = mode => compare(rows, { ...profile, mode }, 64);
    const pair = [profile.mode - 1, profile.mode];
    for (const mode of pair) timed(mode);
    summary.bench = { points: rows.length / 4, batch: 64, runs: [] };
    for (let i = 0; i < 6; i++) {
      for (const mode of i % 2 ? pair.slice().reverse() : pair) {
        summary.bench.runs.push({ mode, ...timed(mode) });
      }
    }
  }
  writeFileSync(
    join(
      output,
      bounded
        ? "bounded.json"
        : natural
          ? "natural.json"
          : directional
            ? "directional.json"
            : fine
              ? "fine.json"
              : "steady.json"
    ),
    JSON.stringify(summary, null, 2) + "\n"
  );
  if (fine) {
    for (const key of ["lateralRms", "roughRms"])
      assert.ok(
        trial[key] <=
          (natural
            ? results.directionalMotion
            : directional
              ? results.fineMotion
              : results.steadyMotion)[key] *
            1.1,
        "细线降噪退化 " + key
      );
    assert.ok(trial.terminalNoise <= 2.2 && trial.lag <= 1, "异常末点或快线跟随不符");
    assert.ok(checks.known.find(s => s.name === "diamond").error <= 2, "不规则菱形未闭合");
  }
  const radius = profile.width / 2;
  for (const key of ["lateralRms", "roughRms", "terminalNoise"])
    assert.ok(trial[key] <= prior[key] * 0.75, "未达到预设降噪幅度 " + key);
  assert.ok(
    Math.abs(trial.minusSpan - raw.minusSpan) <= radius && trial.lag <= radius,
    "短划或快线落后"
  );
  assert.ok(
    trial.corner <= radius &&
      trial.closure <= profile.width &&
      trial.hz.every(v => v.error <= radius),
    "急转、闭环或变频终点有误"
  );
  assert.deepEqual(
    Object.values(checks)
      .flat()
      .filter(v => !v.pass),
    [],
    "独立样本核对失败"
  );
  // 拒收包含坏点的批次后，应能直接重送。中间的合法前缀不能提前改变速度状态。
  const input = fixtures.long;
  for (const curve of [1, 2]) {
    const brush = { ...profile, curve };
    compare(input, brush, 13);
    const complete = filter(input, brush);
    const widths = filter(input, { ...brush, mode: 0 });
    const output = new Float32Array(input.length);
    output.set(filter(input.subarray(0, 28), brush));
    const bad = input.slice(28, 68);
    bad[bad.length - 1] = -1;
    assert.throws(() => filter(bad, brush, false), /非法/);
    output.set(filter(input.subarray(28), brush, false), 28);
    assert.deepEqual(output, complete);
    for (let i = 0; i < input.length; i += 4) {
      assert.equal(complete[i + 2], widths[i + 2], "平滑改变压力直径");
      assert.equal(complete[i + 3], input[i + 3], "平滑改变时间");
    }
  }
}
if (process.argv.includes("--curves")) {
  const { curves } = await import("./curves.mjs");
  const results = curves(filter);
  writeFileSync(join(output, "curves.json"), JSON.stringify(results, null, 2) + "\n");
  console.log(results);
}
const name = report.storage ? "benchmark.json" : "parity.json";
writeFileSync(join(output, name), JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report, null, 2));
if (process.argv.includes("--lab")) {
  const { buildLab } = await import("./build.mjs");
  buildLab(output, bytes, natural);
}
