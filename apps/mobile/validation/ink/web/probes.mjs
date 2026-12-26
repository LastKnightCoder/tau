import { hitPoint } from "../../../../../packages/ink/src/canvas.mjs";
import { strokeGeometry } from "../../../../../packages/ink/src/index.mjs";
import { legibility, handwriting } from "./legibility.mjs";
import { cover, handoff, latency, viewport } from "./cover.mjs";
import { dense, selection, limits, volume, allocations, fileHeap, saveCosts } from "./load.mjs";
import { openPacket } from "./book.mjs";
import { eraseRadius } from "./editor.mjs";
import { relay } from "./relay.mjs";
import { makeStroke } from "../../../../../packages/ink/validation/fixtures.mjs";
import { view } from "../../../../../packages/ink/validation/paper.mjs";
import { soak } from "./stress.mjs";
import { trace } from "../../../../../packages/ink/validation/shared.mjs";
import { turnFollow, restore, serialize } from "../../../../../packages/ink/validation/session.mjs";
import { surface, painted } from "./native.mjs";
import { invoke } from "@tauri-apps/api/core";
import { exportSheet, prepareImport } from "./exchange.mjs";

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
  await rejected(() => native.submit(point, { phase: "begin", source: "pen" }), "另一触点抢占了笔");
  await native.submit([240, 310, 0.3, 16], { phase: "end" });
  await rejected(
    () => native.submit(point, { phase: "begin", source: "touch" }),
    "提笔间掌触留下点"
  );
  editor.penOnly = true;
  await native.update();
  await rejected(
    () => native.submit(point, { phase: "begin", source: "touch" }),
    "仅笔模式仍接收手指"
  );
  await native.submit([350, 120, 0.2, 0], { phase: "begin", source: "pen" });
  await native.submit([], { phase: "cancel" });
  await native.submit([430, 120, 0.5, 0], { phase: "begin", source: "pen" });
  editor.penOnly = false;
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
      metrics.counters.ignored === 4 &&
      metrics.pending === 0,
    "中断计数不符"
  );
  // 实笔故障旁有数毫秒的短点。保留每次真实提笔，不用时长裁掉标点或连接两笔。
  const short = [210, 380, 0.08, 0, 210, 380, 0, 4];
  await native.submit(short, { source: "pen" });
  await native.submit([230, 360, 0.08, 0, 245, 360, 0.4, 5], { source: "pen" });
  await flush();
  sameContent(editor, await record("fixture"));
  requireResult(
    editor.strokes.length === 4 &&
      editor.strokes[2].rows.length === short.length &&
      editor.strokes[2].rows.at(-1) === 4 &&
      editor.strokes[3].rows[0] === 230 &&
      editor.strokes[3].rows.at(-4) === 245,
    "连续短点和短横被丢弃、合并或截断"
  );
  return { simulatedOwnership: true };
}

// 低压快速接触曾在抬笔时缩成点。用单独的直线和折返核对末端，不使用手稿坐标。
async function shortLine({ editor, native, flush, record, refresh, save }) {
  editor.config = { ...editor.config, width: 5.5, curve: 2 };
  refresh();
  const ends = [];
  const verify = () => {
    for (const [index, x, y] of ends) {
      const stroke = editor.strokes[index];
      requireResult(
        alphaAt(editor.canvas, x, y) &&
          hitPoint(stroke, x, y, editor.filter, editor.config, editor.hit),
        "短笔末点不可见或无法命中 " + index
      );
    }
    requireResult(!alphaAt(editor.canvas, 250, 110), "独立点划被连线");
  };
  for (const [i, rows] of [
    [190, 110, 0.08, 0, 210, 110, 0, 12],
    [290, 110, 0.08, 0, 291, 110, 0.08, 4, 292, 110, 0.08, 8, 293, 110, 0.08, 12, 294, 110, 0, 16],
    [360, 110, 0.08, 0],
    [420, 110, 0.08, 0, 420, 110, 0, 4],
    [510, 160, 0.08, 0, 516, 168, 0, 5],
    [600, 190, 0.08, 0, 601, 190, 0.08, 4, 603, 190, 0, 8],
    [670, 160, 0.1, 0, 686, 160, 0, 8],
  ].entries()) {
    editor.natural = i >= 4;
    if (i === 6) editor.config.width = 1;
    const input = new Float32Array(rows);
    await native.submit(input, { batch: i % 2 ? 1 : 16, source: "pen" });
    const stroke = editor.strokes[i];
    requireResult(
      stroke.rows.length === input.length && input.every((v, j) => stroke.rows[j] === v),
      "原始点被修改或合并"
    );
    ends.push([i, rows.at(-4), rows.at(-3)]);
  }
  editor.config.width = 5.5;
  const pause = [0, 18, 21, 21, 21, 21, 22, 24];
  const rows = trace(
    pause.length,
    i => [720 + pause[i], 220, i === pause.length - 1 ? 0 : 0.08],
    250
  );
  await native.submit(rows, { source: "pen", batch: 1 });
  const stop = editor.strokes.at(-1);
  const path = strokeGeometry(stop, editor.filter, editor.config).rows;
  let reverse = 0;
  for (let i = 4; i < path.length; i += 4) reverse += Math.max(0, path[i - 4] - path[i]);
  requireResult(reverse < 0.1, "单向停顿出现回弹");
  ends.push([editor.strokes.length - 1, rows.at(-4), rows.at(-3)]);
  editor.natural = false;
  // 经过真实的页面指针处理和保存队列，时间戳由合成事件给定。
  native.backend = "web";
  await native.update();
  const v = view(editor.canvas);
  const rect = editor.canvas.getBoundingClientRect();
  for (const [type, x, pressure, timeStamp] of [
    ["pointerdown", 400, 0.08, 10],
    ["pointerup", 418, 0, 22],
  ]) {
    const event = new PointerEvent(type, {
      bubbles: true,
      pointerId: 77,
      pointerType: "pen",
      isPrimary: true,
      pressure,
      clientX: rect.left + v.x + x * v.scale,
      clientY: rect.top + v.y + 280 * v.scale,
    });
    Object.defineProperty(event, "timeStamp", { value: timeStamp });
    editor.canvas.dispatchEvent(event);
  }
  requireResult(editor.strokes.length === ends.length + 1, "页面短笔丢失或重复");
  const web = editor.strokes.at(-1);
  ends.push([editor.strokes.length - 1, web.rows.at(-4), web.rows.at(-3)]);
  await flush();
  verify();
  const saved = await record("fixture");
  requireResult(saved === editor.save(), "短笔写入与画面不符");
  editor.reset(saved);
  native.backend = "native";
  refresh();
  // 实笔低压时出现过非常快的孤立位移；不能画满跳变的整段，也不能删除这次接触。
  for (const rows of [
    [140, 310, 0.08, 0, 160, 310, 0, 4],
    [240, 310, 0.08, 0, 240, 303, 0.08, 4, 240, 294, 0.04, 8, 240, 291, 0, 12],
  ]) {
    const input = new Float32Array(rows);
    await native.submit(input, { batch: 1, source: "pen" });
    const stroke = editor.strokes.at(-1);
    requireResult(
      alphaAt(editor.canvas, rows[0], rows[1]) &&
        !alphaAt(editor.canvas, rows.at(-4), rows.at(-3)) &&
        stroke.rows.length === rows.length &&
        input.every((v, i) => stroke.rows[i] === v),
      "弱压跳变被放大或原始采样丢失"
    );
    editor.history(false);
    refresh();
  }
  editor.tool = "remove";
  refresh();
  verify();
  await native.submit([222, 110, -1, 0]);
  requireResult(
    editor.strokes.length === ends.length - 1 && !alphaAt(editor.canvas, 190, 110),
    "末端命中整笔擦除失败"
  );
  editor.history(false);
  refresh();
  verify();
  await save();
  requireResult((await record("fixture")) === saved, "撤销未恢复短笔原始数据");
  return { verifiedTips: ends.length, web: true, erasedAtTip: true, reverse };
}

async function continuation({ editor, native, refresh, record, flush, queue }) {
  editor.config = { ...editor.config, width: 5, curve: 2 };
  native.backend = "web";
  refresh();
  await native.update();
  const button = id => document.getElementById(id);
  const v = view(editor.canvas);
  const rect = editor.canvas.getBoundingClientRect();
  // 32 个间隔后意外抬笔，12 ms 后在向前 4 个单位处恢复。两次接触复用指针。
  for (const [x, start] of [
    [280, 100],
    [316, 240],
  ]) {
    for (let i = 0; i <= 32; i++) {
      const type = i === 0 ? "pointerdown" : i === 32 ? "pointerup" : "pointermove";
      const event = new PointerEvent(type, {
        bubbles: true,
        pointerId: 7,
        pointerType: "pen",
        isPrimary: true,
        clientX: rect.left + v.x + (x + i) * v.scale,
        clientY: rect.top + v.y + 250 * v.scale,
        pressure: i === 32 ? 0 : i === 0 ? 0.08 : i < 10 ? 0.22 : 0.65,
      });
      Object.defineProperty(event, "timeStamp", { value: start + 4 * i });
      editor.canvas.dispatchEvent(event);
    }
  }
  const offered = !button("join").hidden;
  await flush();
  await painted();
  const original = await record("fixture");
  const before = editor.strokes.slice();
  const visible = () => alphaAt(editor.canvas, 313, 250) > 0;
  requireResult(before.length === 2 && editor.save() === original, "试接前改变了两笔原稿");
  requireResult(!visible(), "测试定位的空隙已被轮廓覆盖");
  requireResult(offered, "没有提供试接机会");
  requireResult(
    editor.canvas.getBoundingClientRect().height === rect.height,
    "试接入口改变了画布高度"
  );
  requireResult(!button("join").hidden, "试接机会在保存后消失");
  // 连接也走原来的保存与重试，不得连带覆盖前两笔。
  queue.interrupt = true;
  button("join").click();
  await rejected(flush, "试接写失败没有上报");
  requireResult(
    (await record("fixture")) === original && visible(),
    "试接失败未保留原稿和待重试状态"
  );
  button("retry").click();
  await flush();
  const joined = await record("fixture");
  requireResult(
    editor.strokes.length === 3 &&
      before.every((stroke, i) => editor.strokes[i] === stroke) &&
      editor.strokes[2].source === "合成" &&
      hitPoint(editor.strokes[2], 313, 250, editor.filter, editor.config, editor.hit) &&
      joined === editor.save(),
    "试接改变了原笔或无法命中"
  );
  button("join").click();
  requireResult(editor.save() === joined, "重复提交了同一段连接");
  button("undo").click();
  await flush();
  requireResult(
    editor.save() === original && !visible() && (await record("fixture")) === original,
    "撤销未逐字节恢复两次独立接触"
  );
  button("redo").click();
  await flush();
  requireResult((await record("fixture")) === joined && visible(), "重做连接发生漂移");
  editor.reset(joined);
  refresh();
  requireResult(visible() && button("join").hidden, "重读未保留连接或仍有旧候选");
  return { originalContacts: before.length, preserved: true, separateUndo: true };
}

async function fault({ editor, native, flush, record }) {
  await native.submit([180, 235, -1, 0, 720, 235, -1, 16]);
  await flush();
  const original = await record("fixture");
  const sample = JSON.parse(original);
  const corrupt = [
    original.slice(0, -1),
    JSON.stringify({ ...sample, format: "tau-ink-lab/99" }),
    JSON.stringify({ ...sample, strokes: [{ ...sample.strokes[0], rows: [3, 7, 1.1, 0] }] }),
  ];
  for (const json of corrupt) {
    await rejected(() => editor.reset(json), "损坏样本未被拒绝");
    requireResult(editor.save() === original, "拒绝后污染了当前画面");
  }
  // 滤波允许更大的坐标范围，不能把无法重开的笔写进原稿。
  await rejected(() => editor.gesture([10001, 50, 0.5, 0], "笔", "pen"), "接纳了无法重开的坐标");
  requireResult(editor.save() === original, "非法笔迹改变了当前画面");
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

async function webReentry({ editor, native, refresh, flush, record }) {
  native.backend = "web";
  const canvas = editor.canvas;
  const visible = x => alphaAt(canvas, x, 250) > 0;
  const send = (type, x, pointerType = "pen") => {
    const v = view(canvas);
    const box = canvas.getBoundingClientRect();
    const clientX = box.left + v.x + x * v.scale;
    const target = clientX < box.left || clientX > box.right ? document : canvas;
    target.dispatchEvent(
      new PointerEvent("pointer" + type, {
        bubbles: true,
        pointerType,
        pointerId: pointerType === "pen" ? 9 : 10,
        isPrimary: true,
        clientX,
        clientY: box.top + v.y + 250 * v.scale,
      })
    );
  };
  // 单点稿的回放在下一帧结束。此时刚落下的笔仍要收到自己的抬笔。
  editor.replace([makeStroke([200, 250, -1, 0], "mono", 0)]);
  editor.tool = "erase";
  refresh();
  await native.update();
  document.getElementById("play").click();
  send("down", 200);
  await painted();
  send("up", 200);
  await flush();
  requireResult(!editor.strokes.length, "回放结束吞掉下一次擦除");

  for (const tool of ["erase", "remove"]) {
    editor.replace(
      [200, 340, 480, 620, 760].map(x => makeStroke([x, 110, -1, 0, x, 390, -1, 20], "mono", 0))
    );
    editor.tool = tool;
    refresh();
    await native.update();
    const before = editor.save();
    const correct = () =>
      !visible(200) && visible(340) && !visible(480) && visible(620) && !visible(760);
    for (const end of ["cancel", "up"]) {
      send("down", 200);
      await painted();
      document.getElementById("play").click();
      document.getElementById("clear").dispatchEvent(
        new PointerEvent("click", {
          bubbles: true,
          cancelable: true,
          pointerType: "touch",
          pointerId: 10,
        })
      );
      requireResult(editor.save() === before, "手指误触清空中断了笔的擦除");
      send("move", -2000);
      send("down", 340, "touch");
      send("cancel", 340, "touch");
      send("move", 480);
      await painted();
      send("move", 3000);
      await painted();
      send("move", 760);
      await painted();
      requireResult(correct() && editor.save() === before, "页面橡皮回入时漏擦、误连或提前提交");
      send(end, 760);
      if (end === "cancel")
        requireResult(
          visible(200) && visible(480) && visible(760) && editor.save() === before,
          "取消页面擦除后没有恢复原稿"
        );
    }
    await flush();
    const saved = await record("fixture");
    requireResult(correct() && editor.save() === saved, "页面橡皮预览与提交不一致");
    document.getElementById("undo").click();
    await flush();
    requireResult(
      editor.save() === before && (await record("fixture")) === before,
      "抬笔后未能立即撤销连续擦除"
    );
    document.getElementById("redo").click();
    await flush();
    requireResult(
      editor.save() === saved && (await record("fixture")) === saved,
      "连续擦除重做后切口漂移"
    );
    editor.reset(saved);
    refresh();
    requireResult(correct(), "页面橡皮重读后切口或整笔错误");
  }
  native.backend = "native";
}

async function eraseReentry({ editor, native, refresh, flush, record }) {
  const visible = x => alphaAt(editor.canvas, x, 250) > 0;
  for (const tool of ["erase", "remove"]) {
    editor.replace(
      [200, 480, 760].map(x => makeStroke([x, 110, -1, 0, x, 390, -1, 1500], "mono", 0))
    );
    editor.tool = tool;
    refresh();
    await native.update();
    const before = editor.save();
    const preview = async x => {
      const start = performance.now();
      while (native.eraseId === undefined || visible(x)) {
        if (performance.now() - start > 2000) throw Error("橡皮越界前后未更新预览 " + x);
        await painted();
      }
    };
    // 改布局取消进行中的橡皮，下一次预览不能带上已取消的隐藏集合。
    await native.submit([200, 250, -1, 0], { phase: "begin" });
    await preview(200);
    editor.penOnly = true;
    refresh();
    await native.update();
    await native.submit([760, 250, -1, 0], { phase: "begin" });
    await preview(760);
    requireResult(visible(200), "上次已取消的擦除污染了本次预览");
    await native.submit([], { phase: "cancel" });
    await painted();
    requireResult(visible(760) && editor.save() === before, "取消擦除后没有恢复原稿");
    editor.penOnly = false;
    refresh();
    // 抬笔前移出左边界再跳到另一处，两个板内段之间不能补一条切口。
    document.getElementById("play").click();
    await native.submit([200, 245, -1, 0, 200, 255, -1, 8], { phase: "begin" });
    await preview(200);
    document.getElementById("play").click();
    await painted();
    requireResult(visible(480) && visible(760) && !visible(200), "回放覆盖了原生橡皮预览");
    const v = view(editor.canvas);
    await native.submit([-v.x / v.scale - 100, 250, -1, 24], { phase: "more" });
    await painted();
    await native.submit([760, 245, -1, 60, 760, 255, -1, 68], { phase: "more" });
    await preview(760);
    requireResult(visible(480), "橡皮在画板外误连了两段");
    await native.submit([], { phase: "end" });
    await flush();
    const saved = await record("fixture");
    requireResult(
      saved === editor.save() && !visible(200) && visible(480) && !visible(760),
      "橡皮回入后的提交与预览不符"
    );
    editor.history(false);
    refresh();
    requireResult(before === editor.save(), "一次连续擦除未能一次撤销");
    editor.reset(saved);
    refresh();
    requireResult(!visible(200) && visible(480) && !visible(760), "重开后擦除分段丢失");
  }
}

async function longErase({ editor, native, refresh, flush, record }) {
  editor.replace([makeStroke([480, 130, -1, 0, 480, 370, -1, 40], "mono", 0)]);
  editor.tool = "erase";
  refresh();
  await native.submit([
    480, 180, -1, 0, 650, 180, -1, 10, 650, 425, -1, 20, 310, 425, -1, 30, 310, 320, -1, 40, 480,
    320, -1, 50,
  ]);
  await flush();
  editor.reset(await record("fixture"));
  refresh();
  requireResult(
    !alphaAt(editor.canvas, 480, 180) &&
      alphaAt(editor.canvas, 480, 250) &&
      !alphaAt(editor.canvas, 480, 320),
    "离开笔迹再擦回时误连了两段切口"
  );
  // 一次连续横擦经过密集短线，每一笔只应承担与自身相交的那一段。
  const lines = Array.from({ length: 90 }, (_, index) => {
    const x = 124 + index * 8;
    return makeStroke([x, 130, -1, 0, x, 370, -1, 40], "mono", 0);
  });
  editor.replace(lines);
  refresh();
  const original = editor.save();
  const path = trace(2401, i => [80 + i / 3, 250 + 3 * Math.sin(i / 60), -1], 240);
  await native.submit(path);
  await flush();
  const saved = await record("fixture");
  requireResult(saved === editor.save(), "连续擦除未落盘");
  editor.history(false);
  requireResult(editor.save() === original, "连续擦除没有一次撤销");
  editor.reset(saved);
  refresh();
  const start = performance.now();
  requireResult(!editor.gesture(path, "合成", "erase"), "重擦同一条长线增加了切口");
  const repeatMs = performance.now() - start;
  requireResult(editor.save() === saved && !editor.past.length, "空擦改变了历史或重开内容");
  for (const line of lines) {
    const x = line.rows[0];
    requireResult(
      !alphaAt(editor.canvas, x, 250) && alphaAt(editor.canvas, x, 160),
      "连续擦除重开后有遗漏或误删"
    );
  }
  const cutPoints = restore(saved).strokes.reduce(
    (n, s) => n + s.cuts.reduce((sum, cut) => sum + cut.points.length, 0),
    0
  );
  return { cutPoints, repeatMs };
}

// 擦空的切口边缘曾因抗锯齿被误命中，导致整条线被删。先平移，防止混用局部与画板坐标。
function cutBoundary(editor) {
  const radius = eraseRadius("erase");
  // 直径 4 的单点只剩很细的外缘时，不得按显示像素决定是否把整笔从记录删除。
  const dot = makeStroke([480, 250, -1, 0], "mono", 0);
  for (const gap of [-0.125, 0.125]) {
    editor.replace([dot]);
    editor.gesture([480 + radius - 2 + gap, 250, -1, 0], "合成", "erase");
    const stored = restore(editor.save()).strokes;
    requireResult(
      gap > 0 ? stored.length === 1 && stored[0].cuts.length === 1 : !stored.length,
      "轻擦单点与完全覆盖的保留结果不符"
    );
  }
  const stroke = makeStroke([120, 250, -1, 0, 840, 250, -1, 30], "mono", 0);
  editor.replace([stroke]);
  editor.gesture([480, 250, -1, 0], "合成", "erase");
  editor.selected.add(editor.strokes[0]);
  editor.replace(editor.move(16.375, 8.25));
  const saved = editor.save();
  editor.reset(saved);
  editor.paint();
  const x = 496.375,
    y = 258.25;
  const margin = radius - eraseRadius("remove");
  const canvas = editor.canvas;
  const v = view(canvas);
  const px = Math.floor((v.x + (x + radius) * v.scale) * v.ratio);
  const py = Math.floor((v.y + y * v.scale) * v.ratio);
  const pixels = () => canvas.getContext("2d").getImageData(px - 6, py - 5, 13, 11).data;
  const before = pixels();
  requireResult(before.some(n => n !== 0) && !alphaAt(canvas, x, y), "切口或边界对照区无效");
  for (const [tool, offset] of [
    ["erase", 0],
    ["remove", margin - 0.2],
  ]) {
    const contact = [x + offset, y, -1, 0];
    editor.gesture(contact, "合成", tool, { preview: true });
    requireResult(
      pixels().every((n, i) => n === before[i]),
      "空擦改变切口边缘的预览"
    );
    requireResult(!editor.gesture(contact, "合成", tool), "从旧切口里误删整笔或重复切除");
  }
  requireResult(!editor.past.length && saved === editor.save(), "空擦产生了撤销或修改原稿");
  editor.gesture([x + margin + 0.2, y, -1, 0], "合成", "remove");
  requireResult(!editor.strokes.length, "整笔橡皮越过切口却没有擦除");
  editor.history(false);
  requireResult(editor.save() === saved, "撤销没有恢复平移后的切口");

  // 两端在旧切口内，中间却穿过可见墨迹。
  editor.replace([stroke]);
  editor.gesture([444, 250, -1, 0, 480, 322, -1, 4, 516, 250, -1, 8], "合成", "erase");
  requireResult(
    editor.strokes.length &&
      hitPoint(editor.strokes[0], 480, 250, editor.filter, editor.config, editor.hit),
    "折线切口吞掉中段"
  );
  editor.gesture([444, 250, -1, 0, 516, 250, -1, 8], "合成", "remove");
  requireResult(!editor.strokes.length, "只检查了两端，遗漏穿越旧切口的线段");
}

async function erase(context) {
  const { editor, native, refresh, flush, record, save } = context;
  editor.config = { ...editor.config, mode: 0, width: 4 };
  const each = Array.from({ length: 63 }, (_, index) => {
    const y = 33 + index * 7;
    return makeStroke([115, y, -1, 0, 800, y, -1, 40], "mono", index % 3);
  });
  editor.replace(each);
  editor.tool = "erase";
  refresh();
  const width = document.querySelector("#width input");
  const prior = width.value;
  width.value = "36";
  width.dispatchEvent(new Event("input"));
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
  requireResult(
    partial.strokes.every(s => s.cuts[0].radius * 2 === Number(width.value)) &&
      Number(width.value) === native.layout.size,
    "实际切口和原生橡皮直径不一致"
  );
  width.value = prior;
  width.dispatchEvent(new Event("input"));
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
  await eraseReentry(context);
  await webReentry(context);
  const { cutPoints, repeatMs } = await longErase(context);
  cutBoundary(editor);
  editor.tool = "erase";
  editor.reset(json);
  refresh();
  await save();
  requireResult(hits(420) === 0 && hits(645) === 63, "重开后切口复活");
  return {
    lines: 63,
    cutPoints,
    repeatMs,
    partialMs: ms,
    blankMs,
    measurements: native.trace,
    wholeDeleted: 63,
    blankPreserved: 63,
    completeDotRemoved: true,
  };
}

async function eraseAcrossZoom({ editor, book, native, flush, record }) {
  const original = editor.save();
  editor.replace([380, 480, 580].map(x => makeStroke([x, 110, -1, 0, x, 390, -1, 100], "mono", 0)));
  const before = editor.save();
  editor.tool = "erase";
  await book.transform(0, 2);
  await painted();
  // 横屏可能只裁上下，竖屏可能只裁左右。左上角在放大时不可见，缩回整页后才可见。
  const page = editor.canvas.getBoundingClientRect();
  const sheet = document.getElementById("sheet").getBoundingClientRect();
  requireResult(
    page.left + (page.width * 5) / 960 < sheet.left ||
      page.top + (page.height * 5) / 500 < sheet.top,
    "放大时橡皮未经过视口外"
  );
  const packets = [];
  native.feed = { receive: event => packets.push(event), reset() {} };
  let id;
  try {
    ({ id } = await surface("simulate", {
      rows: [380, 250, -1, 0, 5, 5, -1, 10, 580, 250, -1, 20],
    }));
    await book.transform(0, 1);
  } finally {
    native.feed = null;
    for (const packet of packets) native.dispatch(packet);
  }
  await native.wait(id);
  await flush();
  const visible = x => alphaAt(editor.canvas, x, 250) > 0;
  requireResult(
    !visible(380) && visible(480) && !visible(580) && !editor.strokes[1].cuts.length,
    "缩放后重新连接了橡皮的板外段"
  );
  requireResult(openPacket(1, await record("fixture1")) === editor.save(), "缩放后切口未保存");
  document.getElementById("undo").click();
  requireResult(editor.save() === before, "缩放后擦除未能一次撤销");
  document.getElementById("undo").click();
  await flush();
  requireResult(openPacket(1, await record("fixture1")) === original, "缩放后未能恢复原来的批注");
}

async function pdf({ request, editor, book, native, flush, record, refresh }) {
  if (request.step === "show") {
    await book.open(request.number ?? 1, true);
    await book.transform(request.turn ?? 0, request.zoom ?? 1);
    await painted();
    return { box: editor.canvas.getBoundingClientRect().toJSON(), number: book.number() };
  }
  const start = performance.now();
  await book.open(1, true);
  await painted();
  const firstMs = performance.now() - start;
  const image = document.getElementById("page");
  const tmp = document.createElement("canvas");
  tmp.width = 960;
  tmp.height = 500;
  const ctx = tmp.getContext("2d", { willReadFrequently: true });
  function pixel(x, y) {
    return Array.from(ctx.getImageData(x, y, 1, 1).data);
  }
  function sample(number) {
    ctx.drawImage(image, 0, 0, 960, 500);
    const corner = pixel(2, 2);
    requireResult(
      corner[0] > 230 && corner[1] > 230 && corner[2] > 230,
      "PDF 露出裁切框 " + corner
    );
    const marks = [
      [24, 24],
      [936, 24],
      [24, 476],
      [936, 476],
    ].map(([x, y]) => pixel(x + 4, y));
    requireResult(
      marks.every(([r, g, b]) => (number === 1 ? g > r + 30 && b > r + 30 : r > g + 50)),
      "页角颜色或页号错 " + JSON.stringify(marks)
    );
    return marks;
  }
  const page1 = sample(1);
  editor.tool = "mono";
  editor.color = 1;
  editor.config.width = 5;
  refresh();
  await native.submit([660, 397, -1, 0, 862, 195, -1, 45]);
  await flush();
  const json = await record("fixture1");
  requireResult(alphaAt(editor.canvas, 768, 289) > 0, "第一页的切线不可见");
  await native.submit([100, 200, -1, 0], { phase: "begin" });
  await book.open(2, true);
  await painted();
  const page2 = sample(2);
  requireResult(!editor.strokes.length, "翻页带入上一页");
  await rejected(() => native.submit([130, 230, -1, 5], { phase: "end" }), "翻页后旧触点仍可结束");
  await rejected(() => openPacket(2, json), "错误页码未拒绝");
  editor.color = 3;
  refresh();
  await native.submit([720, 395, -1, 0, 840, 395, -1, 30]);
  await flush();
  const second = await record("fixture2");
  requireResult(alphaAt(editor.canvas, 775, 395) > 0, "第二页未写入");
  await book.open(1);
  await painted();
  requireResult(
    editor.strokes.length === 1 && editor.save() === openPacket(1, json),
    "回到第一页后丢笔或串页"
  );
  requireResult((await record("fixture2")) === second, "第二页被改写");
  const rotations = [];
  for (const turn of [0, 1, 2, 3]) {
    for (const zoom of [1, 1.5]) {
      await book.transform(turn, zoom);
      await painted();
      const rect = editor.canvas.getBoundingClientRect();
      rotations.push([turn, zoom, rect.width, rect.height]);
      requireResult(
        Math.abs(rect.width / rect.height - (turn % 2 ? 500 / 960 : 960 / 500)) < 0.005,
        "旋转比例错误"
      );
    }
  }
  await book.transform(0, 1);
  requireResult(
    (await record("fixture1")) === json && editor.save() === openPacket(1, json),
    "视图改变写入了笔迹"
  );
  await painted();
  await eraseAcrossZoom({ editor, book, native, flush, record });
  return { firstMs, page1, page2, rotations };
}

async function brushes({ editor, native, record, refresh, flush, request }) {
  const hit = (n, x, y) =>
    hitPoint(editor.strokes[n], x, y, editor.filter, editor.config, editor.hit);
  if (request.step === "reopen") {
    const json = await record("fixture");
    editor.reset(json);
    refresh();
    requireResult(
      editor.save() === json && hit(0, 300, 156) && !hit(1, 300, 305),
      "混合笔型冷启动后变形"
    );
    return { cold: true };
  }
  // 同一短横在旧稿中只覆盖约一半。新笔必须到达末端，不能顺带伸长旧笔。
  const minus = y => [290, y, -1, 0, 293, y, -1, 8, 296, y, -1, 16, 299, y, -1, 24, 302, y, -1, 32];
  const legacy = serialize([makeStroke(minus(100), "mono", 0)], {
    mode: 2,
    width: 3,
    beta: 0.075,
    response: 0.95,
  });
  editor.reset(legacy);
  editor.tool = "mono";
  refresh();
  await native.submit(minus(200), { batch: 1 });
  await flush();
  const withNewLine = await record("fixture");
  const hasBoth = () => hit(0, 295, 100) && !hit(0, 302, 100) && hit(1, 302, 200);
  requireResult(hasBoth(), "新等宽笔缩短或旧等宽笔变形");
  editor.history(false);
  requireResult(editor.save() === legacy, "撤销未恢复旧格式");
  editor.reset(withNewLine);
  requireResult(editor.save() === withNewLine && hasBoth(), "重开后两种等宽笔的命中范围漂移");
  editor.config.width = 1;
  refresh();
  await native.submit([290, 250, 0.25, 0, 296, 250, 0.8, 32, 302, 250, 0, 64], { source: "pen" });
  await flush();
  editor.reset(await record("fixture"));
  refresh();
  requireResult(
    hasBoth() && hit(2, 302, 250) && !hit(2, 296, 250.7),
    "细等宽笔收笔缺墨或随笔压变粗"
  );
  editor.replace([]);
  editor.tool = "pen";
  editor.config = { mode: 0, width: 22, response: 1, beta: 0.075, curve: 1 };
  const stroke = y => [120, y, 0.25, 0, 520, y, 0.25, 24, 660, y, 0.75, 48, 830, y, 0.75, 64];
  refresh();
  await native.submit(stroke(150));
  await flush();
  const old = await record("fixture");
  requireResult(restore(old).strokes.length === 1 && hit(0, 300, 156), "旧版基准异常");
  editor.color = 1;
  editor.config.curve = 2;
  editor.config.width = 18;
  refresh();
  requireResult(hit(0, 300, 156), "只换笔却改变旧笔");
  await native.submit(stroke(300));
  await flush();
  const mixed = await record("fixture");
  await rejected(() => restore(mixed), "旧版接受了不认识的曲线");
  requireResult(
    hit(0, 300, 156) && !hit(1, 300, 305) && hit(1, 300, 303) && hit(1, 780, 312),
    "新旧压力宽度不符"
  );
  editor.history(false);
  refresh();
  requireResult(editor.strokes.length === 1 && hit(0, 300, 156), "撤销污染旧笔");
  editor.history(true);
  refresh();
  editor.reset(mixed);
  const invalid = JSON.parse(mixed);
  invalid.strokes[1].brush.curve = 99;
  await rejected(() => editor.reset(JSON.stringify(invalid)), "未知笔型被静默降级");
  requireResult(
    editor.save() === mixed && (await record("fixture")) === mixed,
    "拒绝后改写混合笔稿"
  );
  editor.reset(old);
  requireResult(editor.save() === old && hit(0, 300, 156), "旧稿迁移前后不一致");
  editor.reset(mixed);
  requireResult(
    editor.save() === mixed && hit(0, 300, 156) && !hit(1, 300, 305),
    "混合笔型恢复失败"
  );
  return {
    originalBytes: old.length,
    mixedBytes: mixed.length,
    oldRejectedNew: true,
    unknownRejected: true,
  };
}

// 样例曾直接替换当前稿并自动保存，切页清空历史后无法恢复。
async function sampleSwitch({ editor, native, book, record, flush, queue }) {
  await native.submit([48, 180, 0.5, 0, 600, 200, 0.2, 70]);
  const board = editor.save();
  await native.submit([240, 320, -1, 0], { phase: "begin" });
  const switching = book.openExample("formula", true);
  // 正在切页时仍可从键盘触发已聚焦的操作。
  document.getElementById("undo").click();
  await switching;
  requireResult((await record("fixture")) === board, "打开公式覆盖了书写稿");
  await rejected(() => native.submit([300, 380, -1, 20], { phase: "end" }), "切换后旧触点写进新稿");
  await native.submit([75, 250, -1, 0, 410, 250, -1, 50]);
  const formula = editor.save();
  await book.openExample("angle", true);
  requireResult(editor.save() !== formula, "两个样例共用同一份稿");
  await book.openExample("formula");
  requireResult(editor.save() === formula && formula !== board, "重开样例丢失修改");
  // 原生已抬笔但还未撤帧时立即翻页，最后一笔必须留在样例且只出现一次。
  const { id } = await surface("simulate", { rows: [330, 200, -1, 0, 340, 220, -1, 5] });
  await book.open(0);
  await native.wait(id);
  const completed = restore(await record("fixture-sample-formula"));
  const prior = restore(formula);
  requireResult(
    completed.strokes.length === prior.strokes.length + 1 &&
      completed.strokes.at(-1).rows.at(-4) === 340,
    "抬笔后立即离开样例时漏写或重复保存"
  );
  requireResult(editor.save() === board, "回到白板未恢复书写稿");
  queue.interrupt = true;
  await native.submit([50, 350, -1, 0]);
  await rejected(flush, "故障注入未生效");
  const unsaved = editor.save();
  await rejected(() => book.openExample("script"), "未保存时切进了样例");
  requireResult(
    editor.save() === unsaved && !book.example() && (await record("fixture")) === board,
    "打开样例丢失未保存笔迹或破坏已确认稿"
  );
  document.getElementById("retry").click();
  await flush();
  await book.openExample("formula");
  await book.openExample("formula");
  requireResult(
    editor.save() === unsaved && (await record("fixture")) === unsaved,
    "重试后回稿不符"
  );
  return { samplesIsolated: true };
}

async function recovery({ editor, native, queue, flush, record, book, request, refresh, save }) {
  if (request.incremental) queue.incremental = queue.measure = true;
  queue.fileBacked = native.releaseGeometry = request.lean === true;
  queue.preferClone = request.preferClone === true;
  await native.submit([110, 160, -1, 0, 800, 160, -1, 45]);
  await flush();
  const prefix = await record("fixture");
  queue.interrupt = true;
  await native.submit([110, 300, -1, 0, 800, 300, -1, 45]);
  await rejected(flush, "中断的文件被当成保存完成");
  const unsaved = editor.save();
  requireResult(prefix !== unsaved && (await record("fixture")) === prefix, "替换前中断破坏了原件");
  requireResult(
    queue.failures === 1 && queue.failed && queue.saved === 1,
    "失败计数或写入状态不符"
  );
  await rejected(() => book.open(1, true), "未保存时离开原画布");
  requireResult(book.number() === 0 && editor.save() === unsaved, "翻页失败后丢失草稿");
  document.getElementById("retry").click();
  await flush();
  requireResult(
    queue.saved === 2 && !queue.failed && (await record("fixture")) === unsaved,
    "重试未保存当前内容"
  );
  await book.open(1, true);
  await book.open(0);
  requireResult(
    editor.save() === unsaved && editor.strokes.length === 2,
    "重试后重新进入丢笔或重复"
  );
  if (queue.measure) {
    await native.submit([40, 50, -1, 0]);
    await flush();
    const revision = queue.measurements.at(-1).revision;
    if (!queue.measurements.at(-1).append) throw Error("重开后未接续");
    const old = await record("fixture");
    await rejected(
      () => record("measure-fixture", ",{}]}", revision - 1, queue.fileBacked === true),
      "接受过期基线"
    );
    if (old !== (await record("fixture"))) throw Error("过期基线破坏了已提交稿");
    editor.history(false);
    refresh();
    await native.submit([70, 80, -1, 0]);
    await flush();
    if (queue.measurements.at(-1).append || editor.save() !== (await record("fixture")))
      throw Error("撤销后接错前缀");
  }
  // 连写时第一份快照失败，排在后面的快照仍包含两笔，不能把失败提示留给已经保存的稿件。
  const append = x => {
    editor.gesture([x, 390, -1, 0], "合成", "pen");
    return save();
  };
  const count = editor.strokes.length;
  queue.interrupt = true;
  const first = append(410);
  const second = append(420);
  await rejected(() => first, "队首写入未按预期中断");
  await second;
  await flush();
  requireResult(
    !queue.failed &&
      editor.strokes.length === count + 2 &&
      editor.save() === (await record("fixture")),
    "末次完整保存未恢复失败的前一笔"
  );

  // 反过来，队首的成功不能掩盖末笔失败。切换必须等待并保留原有目标。
  const third = append(430);
  const durable = editor.save();
  queue.interrupt = true;
  const fourth = append(440);
  const latest = editor.save();
  const blocked = rejected(() => book.openExample("formula", true), "末笔未保存时切换到了样例");
  await third;
  await rejected(() => fourth, "末笔故障注入未生效");
  await blocked;
  requireResult(
    queue.failed &&
      !book.example() &&
      editor.save() === latest &&
      (await record("fixture")) === durable,
    "队首成功掩盖了末笔失败"
  );
  document.getElementById("retry").click();
  await flush();
  requireResult(
    !queue.failed && queue.failures === 3 && (await record("fixture")) === latest,
    "队尾失败后未能恢复最后一笔"
  );
  await book.openExample("formula", true);
  await native.submit([720, 180, -1, 0]);
  await book.open(0);
  requireResult(
    editor.save() === latest &&
      (await record("fixture")) === latest &&
      editor.strokes.length === count + 4,
    "连续保存重试后错写到另一份稿件"
  );
  return {
    simulatedFailure: "before-rename",
    committedPrefixRetained: true,
    recovered: true,
    queuedRecovery: true,
  };
}

// 只让同一 WebView 的这一次重载接续本轮合成验证。
export function reconnectRequest() {
  if (location.hash !== "#ink-reconnect") return {};
  const packet = sessionStorage.getItem("ink-reconnect");
  sessionStorage.removeItem("ink-reconnect");
  history.replaceState(null, "", location.pathname);
  if (!packet) return {};
  const { nonce, priorEpoch, priorWriter, snapshot } = JSON.parse(packet);
  if (
    !/^[0-9a-f]{32}$/.test(nonce) ||
    !Number.isInteger(priorEpoch) ||
    !Number.isSafeInteger(priorWriter)
  )
    return {};
  return { case: "reconnect", nonce, priorEpoch, priorWriter, snapshot };
}

async function reconnect({ native, request, editor, flush, record, book, writer }) {
  if (!request.priorEpoch) {
    // 第一笔已保存，原生仍在等旧页面的撤帧回执。另一笔还没有抬起。
    let reached;
    const received = new Promise(resolve => {
      reached = resolve;
    });
    native.beforeAck = () => {
      reached();
      return new Promise(() => {});
    };
    await surface("simulate", { rows: [220, 165, -1, 0, 280, 192, -1, 35] });
    await received;
    await flush();
    requireResult((await record("fixture")) === editor.save(), "重载前第一笔未落盘");
    editor.tool = "erase";
    await native.update();
    native.backend = "web";
    await native.update();
    native.backend = "native";
    editor.tool = "pen";
    await native.submit([430, 250, -1, 0], { phase: "begin" });
    const { epoch, pending, active, heldBytes } = await surface("metrics");
    requireResult(pending === 1 && active && heldBytes > 0, "未实际进入重载时原生与页面交接的间隙");
    sessionStorage.setItem(
      "ink-reconnect",
      JSON.stringify({
        nonce: request.nonce,
        priorEpoch: epoch,
        priorWriter: writer,
        snapshot: request.snapshot,
      })
    );
    location.hash = "ink-reconnect";
    location.reload();
    return new Promise(() => {});
  }
  const metrics = await surface("metrics");
  requireResult(
    metrics.epoch === native.epoch,
    "页面重载后仍持有先前布局 " + metrics.epoch + " / " + native.epoch
  );
  requireResult(
    !metrics.active && !metrics.pending && !metrics.heldBytes,
    "重载后上个页面还有预览待撤 " + metrics.pending + "，占用 " + metrics.heldBytes
  );
  requireResult(native.retired === 1 && !metrics.counters.ack, "旧预览被当成新的保存确认");
  const saved = await record("fixture");
  requireResult(
    editor.strokes.length === 1 && editor.strokes[0].rows.at(-4) === 280 && editor.save() === saved,
    "重载丢失或重复了确认笔迹"
  );
  await native.submit([120, 210, -1, 0, 200, 210, -1, 120]);
  await flush();
  requireResult(writer > request.priorWriter, "重载未更新文件写入资格");
  await rejected(
    () => invoke("record", { action: "fixture", data: saved, writer: request.priorWriter }),
    "上个页面的迟到写入覆盖了新稿"
  );
  await book.openExample("formula", true);
  await book.open(0);
  requireResult(
    editor.strokes.length === 2 &&
      editor.strokes[0].rows.at(-4) === 280 &&
      editor.strokes[1].rows.at(-4) === 200 &&
      editor.strokes[1].tool === "pen" &&
      (await record("fixture")) === editor.save(),
    "返回后首笔未能写入"
  );
  return {
    priorEpoch: request.priorEpoch,
    epoch: metrics.epoch,
    firstAccepted: true,
    retired: native.retired,
    restored: editor.strokes.length,
    staleWriteRejected: true,
  };
}

function previewTrial(run) {
  return context =>
    context.request.viewPreview ? context.native.withViewPreview(() => run(context)) : run(context);
}

// Use the ordinary editor, save queue and native page store in a disposable database.
async function journal({ request, editor, native, book, save, flush, refresh, currentDraft }) {
  const writing = request.case === "journal";
  const receipts = {};
  const note = () => {
    const { key, token, revision } = currentDraft();
    requireResult(token && revision > 0, "手写页没有持久回执");
    receipts[key] = { token, revision };
  };
  if (writing) {
    editor.tool = "pen";
    editor.natural = true;
    refresh();
    await native.submit([110, 150, -1, 0, 310, 150, 0, 20, 510, 150, 0.8, 40]);
    await native.submit([100, 250, 0.5, 0]);
    await flush();
    requireResult(
      editor.gesture([300, 100, -1, 0, 300, 200, -1, 30], "合成", "erase"),
      "切口未命中"
    );
    const cut = save();
    const original = editor.strokes[0];
    editor.tool = "lasso";
    const select = (x, y) => editor.gesture([x, y, -1, 0], "合成", "lasso");
    select(160, 150);
    refresh();
    document.getElementById("add").click();
    select(300, 150);
    requireResult(
      editor.selected.size === 1 && editor.selected.has(original),
      "切口内点按不应加选"
    );
    document.getElementById("add").click();
    select(100, 250);
    requireResult(editor.selected.size === 2, "未能添加另一笔");
    document.getElementById("subtract").click();
    select(100, 250);
    requireResult(
      editor.selected.size === 1 && editor.selected.has(original),
      "减选移除了错误的笔"
    );
    refresh();
    const initial = editor.save();
    const delta = [160, 150, -1, 0, 177.625, 165.25, -1, 10];
    editor.gesture(delta, "合成", "move", { preview: true });
    requireResult(editor.save() === initial, "拖动预览改写了原稿");
    editor.paint();
    requireResult(
      editor.operation(160, 150) === "move" && editor.selected.has(original),
      "取消拖动丢失原选区"
    );
    editor.editSelection({ color: 2 });
    const recolor = save();
    editor.editSelection({ width: 7 });
    const resize = save();
    requireResult(
      editor.strokes[0].rows === original.rows && editor.strokes[0].cuts === original.cuts,
      "外观修改替换了样本或切口"
    );
    editor.editSelection("restore");
    requireResult(!editor.strokes[0].cuts.length, "恢复切口没有生效");
    editor.history(false);
    editor.selected.add(editor.strokes[0]);
    editor.gesture([0, 0, -1, 0, 12, 8, -1, 12], "合成", "move");
    const move = save();
    editor.history(false);
    const undo = save();
    editor.history(true);
    const redo = save();
    const edits = await Promise.all([cut, recolor, resize, move, undo, redo]);
    requireResult(
      edits.some(r => !r.checkpoint && r.bytes > 0),
      "未产生增量"
    );
  }
  await flush();
  const first = editor.strokes[0];
  requireResult(
    editor.strokes.length === 2 &&
      first.brush.mode === turnFollow.mode &&
      first.color === 2 &&
      first.brush.width === 7 &&
      first.dx === 12 &&
      first.dy === 8 &&
      first.cuts.length === 1 &&
      first.rows[2] === -1 &&
      first.rows[6] === 0,
    "白板编辑未完整恢复"
  );
  const board = editor.save();
  note();
  for (const page of [1, 2]) {
    await book.open(page);
    if (writing) {
      editor.replace([]);
      editor.tool = "mono";
      refresh();
      await native.submit([100 * page, 200, -1, 0, 500, 220, -1, 15]);
      await flush();
    }
    requireResult(
      editor.strokes.length === 1 &&
        editor.strokes[0].rows[0] === 100 * page &&
        editor.strokes[0].tool === "mono",
      "练习页串页或丢失"
    );
    note();
  }
  await book.openExample("formula");
  await book.open(0);
  requireResult(editor.save() === board, "从样例返回后手写稿发生变化");
  return receipts;
}

export const probes = {
  async journalDense({ editor, currentDraft, save, flush }) {
    const draft = currentDraft();
    editor.replace(
      Array.from({ length: 800 }, (_, i) =>
        makeStroke(
          trace(73, j => {
            const phase = (i * 73 + j) * 0.17;
            return [
              (i % 20) * 40 + j / 2,
              Math.floor(i / 20) * 10 + Math.sin(phase),
              0.5 + Math.cos(phase) * 0.4,
            ];
          }),
          "pen",
          0
        )
      )
    );
    const initial = await save();
    const times = [],
      commit = [];
    let bytes = 0;
    for (let i = 1; i <= 160; i++) {
      const [first, ...rest] = editor.strokes;
      editor.replace([{ ...first, dx: i, dy: 2 }, ...rest]);
      const start = performance.now();
      const result = await save();
      times.push(performance.now() - start);
      commit.push(result.commitUs);
      bytes += result.bytes;
    }
    await flush();
    const page = await draft.request(draft.key, null, true);
    requireResult(
      page.snapshot >= initial.revision &&
        page.token === draft.token &&
        page.document.strokes.length === 800 &&
        page.document.strokes[0].dx === 160,
      "整理后缺少新编辑"
    );
    const costs = values => {
      values.sort((a, b) => a - b);
      return { p95: values[Math.ceil(values.length * 0.95) - 1], max: values.at(-1) };
    };
    return {
      first: initial.revision,
      snapshot: page.snapshot,
      revision: page.revision,
      bytes,
      commitUs: costs(commit),
      saveMs: costs(times),
    };
  },
  async exchange({ request, editor, book, currentDraft, native, refresh, save, flush }) {
    if (request.pdf) await book.open(1);
    const draft = currentDraft();
    if (request.step === "send") {
      editor.replace([]);
      editor.tool = "mono";
      refresh();
      await native.submit([180, 190, -1, 0, 420, 190, -1, 10, 690, 190, -1, 20]);
    } else if (request.step === "receive") {
      const context = { editor, draft, save };
      const prior = editor.save();
      await prepareImport(context, request.packet).apply();
      requireResult(
        editor.strokes[0].cuts.length === 1 && editor.strokes.length === 2,
        "桌面编辑未安装"
      );
      editor.history(false);
      requireResult(editor.save() === prior, "撤销未保留原笔");
      await save();
      editor.history(true);
      await save();
      await rejected(() => prepareImport(context, request.packet), "旧交换稿覆盖了新修订");
      editor.selected.add(editor.strokes[1]);
      editor.gesture([0, 0, -1, 0, 18, 5, -1, 10], "合成", "move");
      await save();
    } else if (request.step !== "reopen") throw Error("未知互编步骤");
    await flush();
    if (request.step !== "send")
      requireResult(
        editor.strokes[1].dx === 18 && editor.strokes[0].cuts.length === 1,
        "返回稿未恢复"
      );
    return { packet: exportSheet(editor, draft), revision: draft.revision };
  },
  async journalHold({ editor, currentDraft }) {
    // Interrupt between SQL commit and receipt, with a second unsent change behind it.
    const draft = currentDraft();
    for (const x of [214, 317]) {
      editor.gesture([x, 310, -1, 0], "合成", "pen");
      draft.save(editor.strokes, editor.config);
    }
    await draft.staged;
    const { base, changes } = await draft.queued();
    await draft.request(draft.key, JSON.stringify({ base, change: changes[0] }));
    return { revision: draft.revision };
  },
  async journalRecover({ editor, currentDraft }) {
    const draft = currentDraft();
    requireResult(
      !(await draft.queued()) &&
        draft.recovered === 2 &&
        editor.strokes.at(-2).rows[0] === 214 &&
        editor.strokes.at(-1).rows[0] === 317,
      "未完整重放待确认编辑"
    );
    return { revision: draft.revision };
  },
  journal,
  journalReopen: journal,
  allocations: previewTrial(allocations),
  fileHeap,
  saveCosts,
  latency: previewTrial(latency),
  viewport,
  handoff: previewTrial(handoff),
  reconnect,
  legibility,
  handwriting,
  volume,
  recovery,
  sampleSwitch,
  cover,
  selection,
  dense,
  limits,
  brushes,
  pdf,
  relay,
  edge,
  burst,
  arbitration,
  shortLine,
  continuation,
  fault,
  soak,
  erase,
};
