import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { createInkEngine, createStroke, createSvgPreview, naturalBrush, svgPath } from "@tau/ink";

const bytes = readFileSync(
  resolve(
    process.env.CARGO_TARGET_DIR ?? "target",
    "wasm32-unknown-unknown/release/tau_ink_wasm.wasm"
  )
);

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
