import { invoke } from "@tauri-apps/api/core";
import { makeStroke } from "../../../../../packages/ink/validation/fixtures.mjs";
import { trace } from "../../../../../packages/ink/validation/shared.mjs";
import {
  fineWriting,
  restore,
  serialize,
} from "../../../../../packages/ink/validation/session.mjs";
import { surface, nextFrame, painted, encodeSamples } from "./native.mjs";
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

export function grid(count, startY = 31) {
  return Array.from({ length: count }, (_, i) => {
    const x = 28 + (i % 40) * 22.7,
      y = startY + Math.floor(i / 40) * 17;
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

// 在同一页分别记录手势调用与后续显示回调，计时区间不读回像素。
export async function selection({ editor, refresh, native }) {
  const strokes = grid(800);
  editor.config = { ...editor.config, ...fineWriting, width: 3 };
  editor.replace(strokes);
  const original = editor.save();
  const frame = async action => {
    const start = await nextFrame();
    const now = performance.now();
    action();
    const call = performance.now() - now;
    const first = await nextFrame();
    const last = await nextFrame();
    return { call, gap: Math.max(first - start, last - first) };
  };
  const start = await nextFrame();
  const before = performance.now();
  refresh();
  const open = { call: performance.now() - before, frames: 0, gap: 0 };
  let previous = start;
  do {
    const time = await nextFrame();
    open.frames++;
    open.first ??= time - start;
    open.gap = Math.max(open.gap, time - previous);
    previous = time;
  } while (editor.drag?.opening != null);
  const presented = await nextFrame();
  open.gap = Math.max(open.gap, presented - previous);
  open.total = presented - start;
  await native.update();
  await painted();
  const height = editor.canvas.height;
  const enter = await frame(() => {
    editor.tool = "lasso";
    refresh();
  });
  const path = [8, 8, -1, 0, 479, 8, -1, 40, 479, 380, -1, 80, 8, 380, -1, 120, 8, 8, -1, 160];
  editor.gesture(path, "合成", "lasso", { preview: true });
  const pick = await frame(() => {
    editor.gesture(path, "合成", "lasso");
    refresh();
  });
  check(editor.canvas.height === height, "圈选改变了画布高度");
  const selected = i => i % 40 < 20;
  check(
    strokes.every((s, i) => editor.selected.has(s) === selected(i)),
    "密集圈选范围不符"
  );
  const gaps = [];
  const move = (dx, dy, preview) =>
    editor.gesture([60, 60, -1, 0, 60 + dx, 60 + dy, -1, 20], "合成", "move", { preview });
  let last = await nextFrame();
  for (let i = 1; i <= 18; i++) {
    move(i * 3, i * 4, true);
    const next = await nextFrame();
    gaps.push(next - last);
    last = next;
  }
  const release = await frame(() => {
    move(54.375, 72.25, false);
    refresh();
  });
  const after = [];
  for (let i = 0, t = await nextFrame(); i < 16; i++) {
    const next = await nextFrame();
    after.push(next - t);
    t = next;
  }
  check(
    editor.strokes.every((s, i) =>
      selected(i)
        ? s.dx === 54.375 && s.dy === 72.25 && s.rows === strokes[i].rows && editor.selected.has(s)
        : s === strokes[i]
    ),
    "松手后选区位移或原笔有误"
  );
  editor.history(false);
  check(editor.save() === original, "一次撤销未还原整组");
  return { open, enter, pick, drag: distribution(gaps), release, after: distribution(after) };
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
  const restored = restore(full, { mixed: true }).strokes;
  check(restored[0].rows.length === 199999 * 4 && restored[1].rows[0] === 750, "长笔重读丢点");
  editor.reset(checkpoint);
  refresh();
  return {
    shortBytes: new TextEncoder().encode(checkpoint).length,
    longBytes: new TextEncoder().encode(full).length,
  };
}

// 校验格由 PDF 生成器直接写入文件，解出实际像素中的页码以发现缓存串页。
async function pageIdentity() {
  const image = document.getElementById("page");
  await image.decode();
  const patch = document.createElement("canvas");
  patch.width = 216;
  patch.height = 20;
  const context = patch.getContext("2d", { willReadFrequently: true });
  context.drawImage(image, 1370, 44, 216, 20, 0, 0, 216, 20);
  const rgba = context.getImageData(0, 10, 216, 1).data;
  let value = 0;
  for (let bit = 0; bit < 7; bit++) {
    if (rgba[(10 + 32 * bit) * 4] < 120) value |= 1 << bit;
  }
  return value;
}

export async function volume({
  editor,
  book,
  native,
  refresh,
  flush,
  record,
  save,
  request,
  platform,
}) {
  const cold = request.step === "reopen";
  const pages = cold ? [100, 1, 5, 10, 100] : Array.from({ length: 100 }, (_, i) => i + 1);
  const arrival = [],
    writes = [],
    memory = [];
  const stats = summarize(await surface("watch"));
  try {
    for (const n of pages) {
      const start = performance.now();
      await book.open(n, !cold);
      await painted();
      check((await pageIdentity()) === n, "实际 PDF 页码不符 " + n);
      arrival.push(performance.now() - start);
      const count = n === 100 ? 1000 : n <= 10 ? 100 : 0;
      if (!cold && count) {
        const rows = grid(count, 61);
        for (const stroke of rows) stroke.color = (stroke.color + n) % 4;
        editor.config.width = 4;
        editor.replace(rows);
        refresh();
        const write = performance.now();
        await save();
        await flush();
        const elapsed = performance.now() - write;
        const raw = await record(book.storage(n));
        writes.push({ n, elapsed, bytes: new TextEncoder().encode(raw).length });
        check(JSON.parse(raw).ink === editor.save(), "页面与本地文件不一致 " + n);
      }
      check(editor.strokes.length === count, "页间带入了不属于当前页的数据 " + n);
      if (count) check(editor.strokes[0].color === n % 4, "同笔数页面读取错误 " + n);
      if (n === 1 || n % 10 === 0) {
        const frame = summarize(await surface("frames"));
        memory.push([n, frame.memoryKiB, frame.thermal]);
        check(
          (platform === "ios" ? frame.thermal < 2 : frame.thermal < 3) && frame.enabled,
          "温控中止"
        );
      }
    }
    if (!cold) {
      const unaffected = await record(book.storage(10));
      await book.open(1);
      editor.tool = "erase";
      refresh();
      await native.submit([20, 61, -1, 0, 155, 61, -1, 55]);
      await flush();
      check(editor.strokes.length < 100 && editor.strokes.length > 0, "页内局部擦除无效");
      check((await record(book.storage(10))) === unaffected, "一页擦除改写别页");
      editor.history(false);
      refresh();
      await save();
      await book.open(100);
      check(
        editor.strokes.length === 1000 && (await pageIdentity()) === 100,
        "回到密集页后数据错位"
      );
    }
    await painted();
    verifyNewInk(
      editor,
      [editor.strokes[0], editor.strokes.at(-1)].map(s => [s.rows[0], s.rows[1]])
    );
    return {
      cold,
      pages: pages.length,
      firstMs: arrival[0],
      arrivalMs: distribution(arrival),
      writes,
      memory,
      measurement: stats.measurement,
      totalInkBytes: writes.reduce((sum, w) => sum + w.bytes, 0),
      frames: summarize(await surface("frames")).frames,
    };
  } finally {
    await surface("unwatch");
  }
}

export async function fileHeap({ editor, record, request }) {
  const page = serialize(grid(800, 80), editor.config);
  const methods = {
    write: () => record("fixture", page),
    read: () => invoke("record", { action: "fixture" }),
    bytes: () => record("fixture"),
  };
  const readings = [];
  async function mark(phase, times) {
    await painted();
    const { heapKiB, heapBlocks, memoryKiB, reservedKiB } = await surface("frames");
    readings.push({ phase, ms: distribution(times), heapKiB, heapBlocks, memoryKiB, reservedKiB });
  }
  async function run(name, count) {
    const times = [];
    for (let i = 0; i < count; i++) {
      const begin = performance.now();
      const result = await methods[name]();
      times.push(performance.now() - begin);
      if (name !== "write") check(result === page, "读取合成稿与写入内容不符");
    }
    return times;
  }
  for (const op of Object.keys(methods)) await run(op, 2);
  await mark("warm", []);
  const phases = request.reverse ? ["bytes", "read", "write"] : ["write", "read", "bytes"];
  for (const name of [...phases, ...phases.reverse()]) await mark(name, await run(name, 12));
  check((await record("fixture")) === page, "合成稿发生变化");
  return { pageBytes: new TextEncoder().encode(page).length, readings };
}

// 不提交笔画，取消回执到达后再取样。
export async function allocations({ editor, native, record, refresh, platform }) {
  const page = serialize(grid(800, 80), editor.config);
  await record("fixture", page);
  native.packedInput = platform === "ios" && native.viewPreview === true;
  native.pagePreview = native.tiledPreview = native.directPreview = true;
  editor.tool = "high";
  editor.config = { ...editor.config, width: 4, mode: 0 };
  refresh();
  await native.update();
  const points = trace(256, i => [200 + 2 * i, 180 + Math.sin(i / 3), -1], 240);
  const reference = editor.filter(points, { mode: 0, width: 14, response: 0 });
  let offset = 0,
    packets = 0,
    error = "",
    finish;
  native.feed = {
    reset() {
      error = "分配测量期间布局变化";
    },
    receive(event) {
      if (event.kind === "cancel") {
        if (offset !== points.length) error = "预览未覆盖全部样本";
        offset = 0;
        finish(event.id);
        return;
      }
      if (event.kind !== "preview" || event.offset !== offset || !event.cooked?.length) {
        error = "分配测量未连续收到原生预览";
        return;
      }
      for (const value of event.cooked) {
        if (Math.fround(value) !== reference[offset++]) error = "原生预览几何不同";
      }
      packets++;
    },
  };
  async function preview(batch) {
    const done = new Promise(resolve => {
      finish = resolve;
    });
    const id = await native.submit(points, { phase: "begin", batch });
    await native.submit([], { phase: "cancel" });
    check((await done) === id && !error, error || "取消编号不同");
  }
  const readings = [];
  async function mark(phase, count) {
    await painted();
    const { heapKiB, reservedKiB, memoryKiB, managedKiB, heapBlocks, liveRanges, liveKiB } =
      await surface("frames");
    readings.push({
      phase,
      count,
      packets,
      heapKiB,
      reservedKiB,
      memoryKiB,
      managedKiB,
      heapBlocks,
      liveRanges,
      liveKiB,
    });
  }
  const stages = [
    ["probe", 250, () => surface("probe")],
    ["write", 12, () => record("fixture", page)],
    ["read", 12, async () => check((await record("fixture")) === page, "读回合成稿不同")],
    ["batch64", 32, () => preview(64)],
    ["batch1", 32, () => preview(1)],
  ];
  try {
    if (platform === "ios") {
      // 同一条空命令携带合成采样，不绘制、不存盘，单独检查参数跨语言调用后是否滞留。
      const rows = Array.from(trace(4096, i => [i % 700, 180 + Math.sin(i / 3), -1], 240));
      const samples = encodeSamples(rows);
      const probe = async packed => {
        const { clockMs, received } = await surface("probe", packed ? { samples } : { rows });
        check(Number.isFinite(clockMs) && received === rows.length, "没有收到完整参数探测回执");
      };
      const transport = async () => {
        const { received } = await surface("transport", { rows });
        check(received === rows.length, "传输对照未收到完整数组");
      };
      for (let i = 0; i < 4; i++) {
        await probe(false);
        await probe(true);
        await transport();
      }
      await mark("payloadWarm", 12);
      const phases = [
        ["transport", transport],
        ["payload", () => probe(false)],
        ["packed", () => probe(true)],
      ];
      for (const [phase, action] of [...phases, ...phases.reverse()]) {
        for (let i = 0; i < 16; i++) await action();
        await mark(phase, 16);
      }
    }
    for (const [, , action] of stages) await action();
    await mark("warm", 0);
    for (const order of [stages, stages.slice().reverse()]) {
      for (const [phase, count, action] of order) {
        for (let i = 0; i < count; i++) await action();
        await mark(phase, count);
      }
    }
    const metrics = await surface("metrics");
    check(!metrics.pending && !metrics.active && !offset && !error, "测量后原生队列不为空");
    return {
      pageBytes: new TextEncoder().encode(page).length,
      readings,
    };
  } finally {
    native.feed = null;
  }
}

// 固定已提交前缀和追加字节。每组重新落一份底稿，计时只取后续独立增量。
export async function saveCosts({ editor, record, queue, save, flush, platform }) {
  queue.incremental = queue.measure = queue.fileBacked = true;
  const strokes = grid(816, 80);
  const runs = [];
  let expected;
  for (const preferClone of platform === "ios" ? [false, true, true, false] : [false, false]) {
    queue.preferClone = preferClone;
    editor.replace(strokes.slice(0, 800));
    await save();
    await flush();
    const writes = [];
    for (let i = 800; i < strokes.length; i++) {
      editor.replace(strokes.slice(0, i + 1));
      await save();
      await flush();
      const entry = queue.measurements.at(-1);
      check(
        entry.append && entry.fileBacked && !entry.cacheBytes && entry.fileCosts,
        "没有按已确认版本追加"
      );
      writes.push(entry);
    }
    const actual = await record("fixture");
    check(actual === editor.save() && (!expected || actual === expected), "文件替换后内容不一致");
    expected = actual;
    runs.push({ preferClone, writes });
  }
  return { runs };
}
