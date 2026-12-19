import { relay } from "./relay.mjs";
import { makeStroke } from "../../../../../packages/ink/validation/fixtures.mjs";
import { view } from "../../../../../packages/ink/validation/paper.mjs";
import { soak } from "./stress.mjs";
import { trace } from "../../../../../packages/ink/validation/shared.mjs";
import { restore } from "../../../../../packages/ink/validation/session.mjs";
import { surface, painted } from "./native.mjs";

export function requireResult(condition, reason) {
  if (!condition) throw Error(reason);
}

async function rejected(action, reason) {
  try {
    await action();
  } catch {
    return;
  }
  throw Error(reason);
}

function sameContent(editor, json) {
  const { strokes } = restore(json);
  requireResult(strokes.length === editor.strokes.length, "重读笔数不同");
  for (const [index, stroke] of strokes.entries()) {
    const actual = editor.strokes[index];
    requireResult(
      stroke.rows.length === actual.rows.length &&
        stroke.rows.every((n, i) => n === actual.rows[i]),
      "重读采样不同 " + index
    );
  }
}

export function wave(count, lane = 0) {
  return trace(
    count,
    i => {
      const t = i / Math.max(1, count - 1);
      return [110 + 720 * t, 75 + lane * 54 + Math.sin(t * 29) * 17, (i % 61) / 60];
    },
    240
  );
}

async function edge({ editor, native, flush, record }) {
  const sizes = [1, 2, 255, 256, 257, 2000, 2001];
  for (const [index, count] of sizes.entries()) {
    const input = wave(count, index);
    const result = await native.submit(input, { batch: 256 });
    requireResult(
      result.points === count && result.batches === Math.ceil(count / 256),
      "边界分段丢点 " + count
    );
    requireResult(
      input.every((n, i) => n === editor.strokes.at(-1).rows[i]),
      "原生重放改变采样 " + count
    );
  }
  await flush();
  sameContent(editor, await record("fixture"));
  return { sizes, measurements: native.trace };
}

async function burst({ editor, native, flush, record }) {
  const expected = [];
  const received = [];
  for (let i = 0; i < 80; i++) {
    const x = 76 + (i % 16) * 54,
      y = 56 + Math.floor(i / 16) * 90;
    const input =
      i % 2 === 0 ? [x, y, -1, 0] : [x, y, 0.3, 0, x + 5, y + 20, 0.8, 4, x + 16, y + 43, 0.1, 8];
    expected.push(new Float32Array(input));
    const { id } = await surface("simulate", { rows: input, batch: 1 });
    received.push(id);
  }
  await Promise.all(received.map(id => native.wait(id)));
  await flush();
  requireResult(
    editor.strokes.length === expected.length && new Set(received).size === expected.length,
    "连笔丢失或重复"
  );
  expected.forEach((points, index) => {
    const { rows } = editor.strokes[index];
    requireResult(
      rows.length === points.length && points.every((v, i) => rows[i] === v),
      "连笔乱序 " + index
    );
  });
  sameContent(editor, await record("fixture"));
  return { sent: expected.length };
}

async function arbitration({ editor, native, flush, record }) {
  const point = [80, 80, 0.4, 0];
  await native.submit(point, { phase: "begin", source: "touch" });
  await native.submit([200, 120, 0.6, 0], { phase: "begin", source: "pen" });
  await rejected(() => native.submit(point, { phase: "begin", source: "touch" }), "手掌抢占了笔");
  await native.submit([240, 310, 0.3, 16], { phase: "end" });
  native.penOnly = true;
  await native.update();
  await rejected(
    () => native.submit(point, { phase: "begin", source: "touch" }),
    "仅笔模式仍接收手指"
  );
  await native.submit([350, 120, 0.2, 0], { phase: "begin", source: "pen" });
  await native.submit([], { phase: "cancel" });
  await native.submit([430, 120, 0.5, 0], { phase: "begin", source: "pen" });
  native.penOnly = false;
  await native.update();
  await rejected(() => native.submit(point, { phase: "end" }), "失效视图仍提交");
  await native.submit([620, 120, 0.1, 0, 640, 310, 0.4, 8], { source: "pen" });
  await flush();
  sameContent(editor, await record("fixture"));
  const metrics = await native.report();
  requireResult(
    editor.strokes.length === 2 &&
      editor.strokes[0].rows[0] === 200 &&
      editor.strokes[1].rows[0] === 620,
    "掌触或取消留下笔迹"
  );
  requireResult(
    metrics.counters.cancelled === 1 &&
      metrics.counters.preempted === 1 &&
      metrics.counters.changed === 1 &&
      metrics.counters.ignored === 2 &&
      metrics.pending === 0,
    "中断计数不符"
  );
  return { simulatedOwnership: true };
}

async function fault({ editor, native, flush, record }) {
  await native.submit([180, 235, -1, 0, 720, 235, -1, 16]);
  await flush();
  const original = await record("fixture");
  const sample = JSON.parse(original);
  const corrupt = [
    original.slice(0, -1),
    JSON.stringify({ ...sample, format: "tau-ink-lab/2" }),
    JSON.stringify({ ...sample, strokes: [{ ...sample.strokes[0], rows: [3, 7, 1.1, 0] }] }),
  ];
  for (const json of corrupt) {
    await rejected(() => editor.reset(json), "损坏样本未被拒绝");
    requireResult(editor.save() === original, "拒绝后污染了当前画面");
  }
  await rejected(
    () => surface("simulate", { rows: [12, 15, 0.6, 18, 14, 15, 0.7, 8] }),
    "倒序样本未拒绝"
  );
  await painted();
  const metrics = await native.report();
  requireResult(
    metrics.counters.invalid === 1 && metrics.accepted === 1 && !metrics.active && !metrics.pending,
    "失败批次留在预览层"
  );
  requireResult((await record("fixture")) === original, "失败尝试覆盖已保存的记录");
  await native.submit([180, 335, -1, 0, 720, 335, -1, 10]);
  await flush();
  sameContent(editor, await record("fixture"));
  requireResult(editor.strokes.length === 2, "坏输入后不能恢复");
  return { invalidDocuments: corrupt.length, invalidNative: 1, recovered: true };
}

export function alphaAt(canvas, x, y) {
  const v = view(canvas);
  const px = Math.floor((v.x + x * v.scale) * v.ratio);
  const py = Math.floor((v.y + y * v.scale) * v.ratio);
  return canvas.getContext("2d").getImageData(px, py, 1, 1).data[3];
}

async function erase({ editor, native, refresh, flush, record, save }) {
  editor.config = { ...editor.config, mode: 0, width: 4 };
  const each = Array.from({ length: 63 }, (_, index) => {
    const y = 33 + index * 7;
    return makeStroke([115, y, -1, 0, 800, y, -1, 40], "mono", index % 3);
  });
  editor.replace(each);
  editor.tool = "erase";
  refresh();
  await native.update();
  const hits = x =>
    each.reduce(
      (total, stroke) => total + Number(alphaAt(editor.canvas, x, stroke.rows[1]) > 0),
      0
    );
  requireResult(hits(420) === 63, "基准横线未全部显示");
  const started = performance.now();
  await native.submit([420, 10, -1, 0, 420, 490, -1, 120]);
  const ms = performance.now() - started;
  await flush();
  requireResult(hits(420) === 0 && hits(215) === 63 && hits(645) === 63, "局部擦除有残留或越界");
  const json = await record("fixture");
  const partial = restore(json);
  requireResult(
    partial.strokes.length === 63 && partial.strokes.every(s => s.cuts.length === 1),
    "未保存切口"
  );
  editor.tool = "remove";
  refresh();
  await native.submit([420, 10, -1, 0, 420, 490, -1, 120]);
  requireResult(editor.strokes.length === 63, "从空白切口误删整笔");
  const blankMs = native.trace.at(-1).pageMs;
  await native.submit([245, 10, -1, 0, 245, 490, -1, 120]);
  await flush();
  requireResult(
    !editor.strokes.length && hits(215) === 0 && !restore(await record("fixture")).strokes.length,
    "整笔删除有残留"
  );
  editor.history(false);
  refresh();
  requireResult(hits(420) === 0 && hits(215) === 63, "撤销整笔删除后切口复活");
  editor.history(false);
  refresh();
  requireResult(hits(420) === 63, "撤销局部擦除未恢复");
  editor.history(true);
  refresh();
  requireResult(hits(420) === 0 && hits(645) === 63, "重做局部擦除不符");
  editor.tool = "erase";
  editor.replace([makeStroke([300, 200, -1, 0], "mono", 0)]);
  refresh();
  await native.submit([300, 200, -1, 0]);
  requireResult(!editor.strokes.length, "单点被完全擦掉后仍占一笔");
  editor.reset(json);
  refresh();
  await save();
  requireResult(hits(420) === 0 && hits(645) === 63, "重开后切口复活");
  return {
    lines: 63,
    partialMs: ms,
    blankMs,
    measurements: native.trace,
    wholeDeleted: 63,
    blankPreserved: 63,
    completeDotRemoved: true,
  };
}

export const probes = { relay, edge, burst, arbitration, fault, soak, erase };
