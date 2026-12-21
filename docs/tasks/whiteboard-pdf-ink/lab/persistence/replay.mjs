import assert from "node:assert/strict";
import { geometry, fromLab } from "./facts.mjs";
import { boardCase, boardConflicts, limits, boardRelay, capacity } from "./board.mjs";
import { pdfCase, pdfRelay } from "./pdf.mjs";
import { compatibility } from "./compatibility.mjs";
import { recovery, interrupted } from "./recovery.mjs";
import { restore, serialize } from "../../../../../packages/ink/validation/session.mjs";

if (process.argv[2] === "--interrupt") await interrupted(process.argv[3]);

export async function exchange(dir, { pdf, original, erased, moved }) {
  const steps = [original, erased, ...(moved ? [moved] : [])].map(raw => {
    const decoded = restore(raw, { mixed: true });
    assert.equal(serialize(decoded.strokes, decoded.config), raw);
    return JSON.parse(raw);
  });
  const { config, strokes } = steps[0];
  // Lab 合成公式没有跨端笔号，只允许同一固定顺序的删减遮罩和位移。
  const records = strokes.map((s, i) => fromLab("demo-" + i, s));
  for (const step of steps) {
    assert.deepEqual(
      step.strokes.map((s, i) => fromLab("demo-" + i, s)),
      records
    );
    assert.deepEqual(step.config, config);
  }
  assert.ok(strokes.every(s => !s.dx && !s.dy && !s.cuts.length));
  const cut = steps[1].strokes[0].cuts[0];
  assert.ok(cut);
  const changes =
    steps[2]?.strokes.flatMap(({ dx, dy }, i) => (dx || dy ? [[records[i].id, dx, dy]] : [])) ?? [];
  const result = await (pdf ? pdfRelay : boardRelay)(dir, { records, config, cut, changes });
  const sample = serialize(result.strokes, result.config);
  assert.equal(sample, moved ?? erased, "隔离副本丢失原始点、笔型、切口、绘制顺序或位移");
  return { sample, frames: result.frames };
}
export async function replay(dir, root) {
  const report = { geometry: geometry(root), board: [] };
  if (process.argv.includes("--capacity")) report.capacity = await capacity();
  report.recovery = await recovery(dir);
  report.compatibility = await compatibility(dir);
  report.pdf = [await pdfCase(dir, 10), await pdfCase(dir, 800)];
  report.limits = await limits();
  report.conflicts = await boardConflicts(dir);
  for (const [n, unit] of [
    [10, 1],
    [800, 1],
    [800, 64],
  ]) {
    console.error("board", n, unit);
    report.board.push(await boardCase(dir, n, unit));
  }
  return report;
}
