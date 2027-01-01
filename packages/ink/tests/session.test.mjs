import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import {
  createInkEngine,
  createInkEngineAsync,
  createFixedStroke,
  prepareFixedStroke,
  createStroke,
  createShapeHold,
  createSvgPreview,
  naturalBrush,
  motionBrush,
  svgPath,
} from "@tau/ink";

const bytes = readFileSync(
  resolve(
    process.env.CARGO_TARGET_DIR ?? "target",
    "wasm32-unknown-unknown/release/tau_ink_wasm.wasm"
  )
);

function samples(points) {
  return points.flatMap(([x, y], i) => [x, y, 0.5, i * 8]);
}

test("停笔后只规整能辨认的轮廓，保留方向和原坐标", async () => {
  const engine = await createInkEngineAsync(await WebAssembly.compile(bytes));
  function fit(points) {
    const raw = samples(points);
    const result = engine.fitShape(raw, 1);
    assert.ok(result && result.length >= 8);
    assert.deepEqual(raw, samples(points));
    const path = [];
    for (let i = 0; i < result.length; i += 4) {
      assert.ok(result[i + 3] >= (i ? result[i - 1] : 0));
      path.push([result[i], result[i + 1]]);
    }
    return path;
  }
  const line = fit([
    [120, 60],
    [90, 46],
    [60, 29],
    [30, 16],
    [0, 0],
  ]);
  assert.ok(line[0][0] > 116 && line.at(-1)[0] < 4);
  assert.ok(line.every(([x, y]) => Math.abs(y - x / 2) < 0.01));

  const circle = fit(
    Array.from({ length: 41 }, (_, i) => {
      const angle = (i * Math.PI) / 20;
      const radius = i % 2 ? 48 : 52;
      return [60 + radius * Math.cos(angle), 80 + radius * Math.sin(angle)];
    })
  );
  const radii = circle.map(([x, y]) => Math.hypot(x - 60, y - 80));
  assert.ok(Math.min(...radii) > 47 && Math.max(...radii) < 53);
  assert.ok(Math.max(...radii) - Math.min(...radii) < 1);
  assert.deepEqual(circle.at(-1), circle[0]);
  const box = fit([
    [0, 0],
    [55, 1],
    [120, 0],
    [119, 32],
    [120, 64],
    [60, 63],
    [0, 64],
    [1, 32],
    [0, 0],
  ]);
  assert.deepEqual(box.at(-1), box[0]);
  for (const x of [0, 120])
    for (const y of [0, 64]) assert.ok(box.some(([u, v]) => Math.hypot(x - u, y - v) < 3));
  assert.ok(
    box.every(
      ([x, y]) => Math.min(Math.abs(x), Math.abs(y), Math.abs(x - 120), Math.abs(y - 64)) < 2
    )
  );

  const arrow = fit([
    [0, 0],
    [40, 1],
    [80, -1],
    [120, 0],
    [99, 15],
    [119, 0],
    [100, -14],
  ]);
  assert.ok(arrow.some(([x, y]) => x > 116 && Math.abs(y) < 2));
  assert.ok(arrow.some(([x, y]) => x < 110 && y > 6));
  assert.ok(arrow.some(([x, y]) => x < 110 && y < -6));
  for (const points of [
    [[3, 4]],
    [
      [0, 0],
      [4, 0],
      [10, 0],
    ],
    [
      [0, 0],
      [36, 60],
      [70, 0],
      [110, 60],
    ],
  ])
    assert.equal(engine.fitShape(samples(points), 1), null);
});

test("轻微抖动仍可吸附，逐步移出后恢复原笔并重新计时，提笔不留下迟到预览", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const engine = createInkEngine(bytes);
  const raw = samples([
    [0, 0],
    [20, 1],
    [40, 0],
    [60, 0],
  ]);
  let visible = null;
  const start = () =>
    createShapeHold(raw, 2, engine.fitShape, value => {
      visible = value;
    });
  const early = start();
  early.update();
  t.mock.timers.tick(299);
  assert.equal(visible, null);
  assert.equal(early.close(), null);
  const hold = start();
  hold.update();
  t.mock.timers.tick(200);
  assert.equal(visible, null);
  raw.push(61, 0, 0.8, 225);
  hold.update();
  t.mock.timers.tick(100);
  assert.ok(visible && visible.at(-4) > 58);
  raw.push(62, 0, 0.5, 335);
  hold.update();
  assert.equal(visible, null);
  t.mock.timers.tick(299);
  assert.equal(visible, null);
  t.mock.timers.tick(1);
  assert.ok(visible && visible.at(-4) > 61);
  assert.deepEqual(hold.close(), visible);
  assert.equal(raw[5], 1);
});

test("跨线程准备的旧笔保留双精度外框和原有曲线", () => {
  const right = 100 + 2 ** -30;
  const points = [
    [-1, 2],
    [3, -4],
    [right, 7],
    [0, 1],
  ];
  const prepared = prepareFixedStroke(points);
  const copy = structuredClone(prepared, { transfer: [prepared.controls.buffer] });
  const { geometry } = createFixedStroke(copy);
  assert.deepEqual(geometry.bounds, [-1, -4, right, 7]);
  assert.equal(geometry.path, createFixedStroke(points).geometry.path);
});

test("交错预览、重放和取消后，续写的轮廓与一次落笔一致", () => {
  const engine = createInkEngine(bytes);
  const brush = naturalBrush(5);
  const ink = [
    0, 0, 0.2, 0, 9, 2, 0.6, 8, 14, 3, 0.35, 15, 15, 9, 0.2, 22, 17, 15, 0.9, 31, 23, 16, 0.3, 39,
  ];
  const pen = createSvgPreview(engine, "pen", brush, 2);
  pen.update(ink.slice(0, 12));
  const marker = engine.beginStroke("high", brush);
  marker.append([110, 40, -1, 0, 120, 45, -1, 16]);
  const expected = engine.geometry({ ...createStroke(ink, "pen", 0, 1, "test"), brush });
  marker.close();
  const actual = pen.update(ink);
  assert.deepEqual(actual.bounds, expected.bounds);
  assert.equal(actual.parts.join(""), svgPath(expected.rows, 2));
  pen.close();
  assert.throws(() => pen.update(ink));
});

test("禁止同步实例化时，跨画面交错续写、长笔重绘和重新落笔仍与原稿一致", async t => {
  const module = await WebAssembly.compile(bytes);
  const brush = motionBrush(4);
  const points = Array.from({ length: 4200 }, (_, i) => [
    i,
    Math.abs((i % 50) - 25),
    -1,
    i * 4,
  ]).flat();
  const short = [90, 43, -1, 0, 84, 40, -1, 12, 76, 36, -1, 20, 72, 32, -1, 32];
  const stroke = raw => ({ ...createStroke(raw, "pen", 0, 1, "test"), brush });
  const reference = createInkEngine(module);
  const expected = reference.geometry(stroke(points));
  const shortPath = svgPath(reference.geometry(stroke(short)).rows, 2);

  // Android WebView 114 即使已异步编译模块，也会拒绝主线程同步实例化。
  t.mock.method(WebAssembly, "Instance", function () {
    throw new RangeError("WebAssembly.Instance is disallowed on the main thread");
  });
  const first = await createInkEngineAsync(module);
  const second = await createInkEngineAsync(module);
  const pen = createSvgPreview(first, "pen", brush, 2);
  pen.update(points.slice(0, 120));
  const other = createSvgPreview(second, "pen", brush, 2);
  other.update(short.slice(0, 8));
  const cancelled = first.beginStroke("high", brush);
  cancelled.append(short);
  cancelled.close();
  assert.deepEqual(first.geometry(stroke(points)).rows, expected.rows);
  const actual = pen.update(points);
  assert.deepEqual(actual.bounds, expected.bounds);
  assert.equal(actual.parts.join(""), svgPath(expected.rows, 2));
  pen.close();
  assert.equal(other.update(short).parts.join(""), shortPath);
  other.close();
  const next = createSvgPreview(first, "pen", brush, 2);
  assert.equal(next.update(short).parts.join(""), shortPath);
  next.close();
});

test("跨过原点的长折线按短段预览与整笔重建在缓冲区交界处没有缺口", () => {
  const engine = createInkEngine(bytes);
  const brush = naturalBrush(5);
  const preview = createSvgPreview(engine, "pen", brush, 2);
  const raw = [];
  try {
    // 预览逐批送入短段，重开一次生成完整路径。丢失或重复写入中间片段会导致两者不同。
    for (let i = -128; i <= 128; i++) {
      raw.push(i * 96, (i % 3) * 8, 0.25 + (i & 1) / 2, raw.length * 2);
      if (i % 4 === 0) preview.update(raw);
    }
    const actual = preview.update(raw).parts.join("");
    const { rows } = engine.geometry({ ...createStroke(raw, "pen", 0, 1, "test"), brush });
    assert.equal(actual, svgPath(rows, 2));
  } finally {
    preview.close();
  }
});

test("错误续批终止本次预览，不能污染已交付样本或下一笔", () => {
  const engine = createInkEngine(bytes);
  const brush = naturalBrush(3);
  const a = engine.beginStroke("mono", brush);
  const batch = a.append([1, 2, -1, 0, 4, 2, -1, 10]);
  const original = batch.rows.slice();
  assert.throws(() => a.append([1, 2, -1, 0, 4, 2, -1, 10, 7, 2, 0.4, 5]));
  const b = engine.beginStroke("mono", brush);
  const next = b.append([70, 30, -1, 0]);
  assert.deepEqual(Array.from(next.rows), [70, 30, 3, 0]);
  assert.throws(() => a.append([1, 2, -1, 0, 4, 2, -1, 10, 8, 2, -1, 15]));
  assert.deepEqual(batch.rows, original);
  b.close();
});

test("无压自然笔的点、慢写笔腹和加速提笔在任意抬笔位置与分批预览一致", () => {
  const engine = createInkEngine(bytes),
    brush = motionBrush(3.2);
  const raw = Array.from({ length: 45 }, (_, i) => [
    i < 24 ? i * 1.5 : 36 + (i - 24) * 9,
    i < 29 ? 0 : 4 * (i - 29),
    -1,
    i * 8,
  ]).flat();
  const replay = rows => engine.geometry({ ...createStroke(rows, "pen", 0, 1, "mouse"), brush });
  const preview = createSvgPreview(engine, "pen", brush, 2);
  for (let end = 4; end <= raw.length; end += 4) {
    const points = raw.slice(0, end);
    const current = preview.update(points);
    const stored = replay(points);
    assert.deepEqual(current.bounds, stored.bounds);
    assert.equal(current.parts.join(""), svgPath(stored.rows, 2));
  }
  preview.close();
  const { rows } = replay(raw);
  const section = (left, right) =>
    Array.from(rows).filter((_, i) => i % 4 === 2 && rows[i - 2] >= left && rows[i - 2] <= right);
  const slow = section(15, 25),
    fast = section(100, 155);
  assert.ok(slow.length && fast.length);
  assert.ok(Math.min(...slow) > Math.max(...fast), "慢写段应比快写段厚");
  assert.ok(rows[2] < Math.min(...slow) && rows.at(-2) < Math.min(...fast), "笔头和提笔要收细");
  assert.ok(replay(raw.slice(0, 4)).rows[2] > rows[2], "独立单点应保留厚度");
});
test("真实压力、等宽笔和关闭响应时不附加模拟提按，旧的无压稿重放仍是等宽", () => {
  const engine = createInkEngine(bytes);
  const rows = [0, 0, 0, 0, 4, 0, 0.2, 8, 12, 3, 0.8, 16, 35, 6, 0.3, 27, 64, 10, 0, 40];
  const noPressure = rows.map((v, i) => (i % 4 === 2 ? -1 : v));
  const path = (tool, data, brush) =>
    engine.geometry({ ...createStroke(data, tool, 0, 1, "test"), brush }).rows;
  for (const [tool, data, amount] of [
    ["pen", rows, 0.95],
    ["mono", noPressure, 0.95],
    ["high", noPressure, 0.95],
    ["pen", noPressure, 0],
  ]) {
    assert.deepEqual(
      path(tool, data, motionBrush(4, amount)),
      path(tool, data, naturalBrush(4, amount))
    );
  }
  assert.ok(
    path("pen", noPressure, naturalBrush(4)).every((v, i) => i % 4 !== 2 || Math.abs(v - 4) < 1e-5)
  );
});
