import { makeStroke } from "../../../../../packages/ink/validation/fixtures.mjs";
import { trace } from "../../../../../packages/ink/validation/shared.mjs";
import { restore, serialize } from "../../../../../packages/ink/validation/session.mjs";
import { surface, painted } from "./native.mjs";
import { captureFrames, distribution, summarize } from "./stress.mjs";

function check(ok, reason) {
  if (!ok) throw Error(reason);
}

function verifyNewInk(editor, rows) {
  const { canvas } = editor;
  const scale = Math.min(canvas.width / 960, canvas.height / 500);
  const ctx = canvas.getContext("2d");
  for (const [x, y] of rows) {
    const px = Math.round(canvas.width / 2 + (x - 480) * scale);
    const py = Math.round(canvas.height / 2 + (y - 250) * scale);
    const rgba = ctx.getImageData(px - 2, py - 2, 5, 5).data;
    check(
      rgba.some((v, i) => i % 4 === 3 && v > 0),
      "模型有笔，显示层没有墨色"
    );
  }
}

function grid(count) {
  return Array.from({ length: count }, (_, i) => {
    const x = 28 + (i % 40) * 22.7,
      y = 31 + Math.floor(i / 40) * 17;
    const rows = trace(
      21,
      j => [x + j * 0.76, y + Math.cos(0.34 * j + i * 0.6) * 5, 0.3 + 0.02 * j],
      120
    );
    return makeStroke(rows, "pen", i % 4, 0.68);
  });
}

function sample(i) {
  return trace(
    61,
    j => [52 + i * 176 + j * 2.4, 425 + Math.sin(j / 6) * 22, 0.5 + 0.46 * Math.cos(j / 6)],
    120
  );
}

export async function dense({ editor, native, writes, flush, record, refresh }) {
  const groups = [];
  let expected = 0;
  editor.config = { mode: 2, beta: 0.075, response: 0.95, width: 4, curve: 1 };
  for (const size of [0, 240, 800]) {
    const base = grid(size);
    for (let round = 0; round <= 3; round++) {
      editor.replace(base);
      editor.past = [];
      refresh();
      await native.update();
      await painted();
      const begin = summarize(await surface("watch"));
      const stop = captureFrames();
      const values = [];
      const n = round === 0 ? 1 : 5;
      try {
        for (let i = 0; i < n; i++) {
          const rows = sample(i);
          const measured = await native.submit(rows, { phase: "paced" });
          expected++;
          const stroke = editor.strokes.at(-1);
          check(
            stroke.rows.length === rows.length && stroke.rows.every((v, j) => v === rows[j]),
            "新增笔迹的采样有误"
          );
          values.push(measured);
        }
        await flush();
        const frames = stop();
        const end = summarize(await surface("frames"));
        const metrics = await native.report();
        check(
          end.enabled &&
            !metrics.pending &&
            metrics.accepted === expected &&
            !metrics.rejected &&
            !metrics.duplicates &&
            metrics.counters.ack === expected &&
            !metrics.different,
          "密集书写交接失败"
        );
        const anchors = editor.strokes.map(s => [s.rows[0], s.rows[1]]);
        // 采集区间结束后查首笔和本轮所有落笔，重放与追加都必须能看见。
        const points = size ? [anchors[0], ...anchors.slice(-n)] : anchors;
        verifyNewInk(editor, points);
        editor.paint();
        verifyNewInk(editor, points);
        const json = await record("fixture");
        check(
          restore(json).strokes.length === size + n &&
            json === serialize(editor.strokes, editor.config),
          "密集样本未完整保存"
        );
        if (round !== 0)
          groups.push({
            size,
            round,
            frames,
            platform: end.frames,
            bytes: new TextEncoder().encode(json).length,
            beforeKiB: begin.memoryKiB,
            afterKiB: end.memoryKiB,
            thermal: end.thermal,
            measurements: values.map((v, index) => ({ ...v, ...writes.slice(-n)[index] })),
          });
      } finally {
        stop();
        await surface("unwatch");
      }
    }
  }
  const summary = [0, 240, 800].map(size => {
    const batch = groups.filter(g => g.size === size);
    const samples = batch.flatMap(g => g.measurements);
    const fields = ["pageMs", "ackMs", "encodeMs", "queueMs", "writeMs", "filterUs"];
    return {
      size,
      bytes: batch[0].bytes,
      longFrames: batch.reduce((n, g) => n + g.frames.over49, 0),
      ...Object.fromEntries(fields.map(field => [field, distribution(samples.map(m => m[field]))])),
    };
  });
  return { groups, summary, warmups: 3 };
}

export async function limits({ editor, record, save, refresh }) {
  editor.config = { ...editor.config, width: 4 };
  const original = grid(999);
  editor.replace(original);
  editor.replace(original.concat(makeStroke([60, 400, -1, 0], "mono", 0)));
  await save();
  const checkpoint = await record("fixture");
  check(restore(checkpoint).strokes.length === 1000, "到达笔数上限前停止");
  const attempt = fn => {
    try {
      fn();
    } catch {
      return;
    }
    throw Error("超过实验容量仍可写入");
  };
  attempt(() => editor.gesture([64, 410, -1, 0], "合成", "mono"));
  check(
    editor.save() === checkpoint && (await record("fixture")) === checkpoint,
    "笔数越界污染了可读前缀"
  );
  editor.history(false);
  check(editor.strokes.length === 999, "失败尝试消耗撤销历史");
  editor.history(true);
  const long = makeStroke(
    trace(199999, i => [i % 700, 150, 0.5], 240),
    "pen",
    0
  );
  editor.replace([long]);
  editor.gesture([750, 150, -1, 0], "合成", "mono");
  const full = editor.save();
  attempt(() => editor.gesture([760, 150, -1, 0], "合成", "mono"));
  check(editor.save() === full, "越界写入改变长笔前缀");
  check(restore(full).strokes[0].rows.length === 199999 * 4, "长笔重读丢点");
  editor.reset(checkpoint);
  refresh();
  return {
    shortBytes: new TextEncoder().encode(checkpoint).length,
    longBytes: new TextEncoder().encode(full).length,
  };
}
