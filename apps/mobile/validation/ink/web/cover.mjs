import { painted, nextFrame, surface } from "./native.mjs";
import { grid } from "./load.mjs";
import { captureFrames, distribution, summarize } from "./stress.mjs";
import { view } from "../../../../../packages/ink/validation/paper.mjs";
import { trace } from "../../../../../packages/ink/validation/shared.mjs";

export function showCard(editor, visible) {
  editor.card = visible;
  document.getElementById("card").hidden = !visible || !!editor.page;
  document.getElementById("pin").setAttribute("aria-pressed", String(visible));
}

export async function cover({ editor, native, request, refresh, record, flush }) {
  const phase = request.step ?? "commit";
  showCard(editor, phase !== "open");
  editor.tool = "mono";
  editor.config.width = 18;
  editor.config.mode = 0;
  editor.color = 1;
  refresh();
  await painted();
  await native.update();
  const raw = [46, 250, -1, 0, 914, 250, -1, 30];
  if (phase === "hold") {
    await native.submit(raw, { phase: "begin" });
  } else if (phase !== "blank") {
    await native.submit(raw);
    await flush();
    if (editor.strokes.length !== 1 || (await record("fixture")) !== editor.save())
      throw Error("卡片下的笔迹丢失");
    const before = editor.save(),
      history = editor.past.length;
    native.backend = "web";
    await native.update();
    await painted();
    native.backend = "native";
    await native.update();
    if (before !== editor.save() || editor.past.length !== history)
      throw Error("切换呈现方式写入了页面");
  }
  await painted();
  return { phase, cover: native.layout.occlusion, epoch: native.epoch };
}

function alphaAtCenter(canvas, y) {
  const v = view(canvas);
  return canvas
    .getContext("2d")
    .getImageData(Math.floor(canvas.width / 2), Math.floor(v.ratio * (v.y + y * v.scale)), 1, 1)
    .data[3];
}

async function checkCancellation(editor, native) {
  const wait = async hasInk => {
    const start = performance.now();
    while (Boolean(alphaAtCenter(editor.canvas, 250)) !== hasInk) {
      if (performance.now() - start > 3000)
        throw Error(hasInk ? "荧光预览未出现" : "取消后仍有荧光");
      await nextFrame();
    }
  };
  if (alphaAtCenter(editor.canvas, 250)) throw Error("取消对照区并非空白");
  await native.submit([410, 250, -1, 0, 555, 250, -1, 55], { phase: "begin" });
  await wait(true);
  await native.submit([], { phase: "cancel" });
  await wait(false);
}

export async function handoff({ editor, native, request, refresh, flush, record }) {
  const frames = request.ackFrames ?? 2;
  if (frames === 1) native.beforeAck = nextFrame;
  else if (frames === 0) native.beforeAck = () => Promise.resolve();
  else if (frames !== 2) throw Error("不支持的撤帧对照");
  native.pagePreview = request.pagePreview === true;
  native.patchPreview = request.patchPreview === true;
  native.previewTimes = [];
  const size = request.dense ? 800 : 0;
  if (size) {
    editor.config.width = 4;
    const strokes = grid(size, 80);
    // 中央留白给逐帧取色，背景笔迹仍在荧光线下。
    for (const stroke of strokes) stroke.dx = stroke.rows[0] < 470 ? -24 : 24;
    editor.replace(strokes);
  }
  editor.tool = "high";
  editor.color = 5;
  editor.config = { ...editor.config, mode: 0, width: 12 };
  refresh();
  await native.update();
  await painted();
  if (document.visibilityState !== "visible") throw Error("应用不在前台");
  await record("progress", JSON.stringify({ nonce: request.nonce, case: "handoff" }));
  // 给模拟器录制器留出空纸基准帧，三组只改变接纳后等待的帧数。
  if (!request.measureOnly) for (let i = 0; i < 75; i++) await nextFrame();
  const rows = [50, 130, 210, 290, 370, 450];
  await surface("watch");
  const stop = captureFrames();
  try {
    for (const y of [...rows, rows.at(-1)]) {
      const points = trace(61, i => [180 + i * 10, y]);
      const before = native.stats.previewBatches ?? 0;
      await native.submit(points, { phase: "paced" });
      if (native.pagePreview && (!(native.stats.previewBatches > before) || native.errors.length))
        throw Error("页面未收到本笔预览增量");
      await flush();
      for (let i = 0; i < 8; i++) await nextFrame();
    }
    const pageFrames = stop();
    const platform = summarize(await surface("frames"));
    const previewMs = distribution(native.previewTimes);
    const visible = rows.map(y => alphaAtCenter(editor.canvas, y));
    if (native.pagePreview) await checkCancellation(editor, native);
    await painted();
    if (
      visible
        .slice(0, -1)
        .some((v, i) => !v || v >= visible.at(-1) || alphaAtCenter(editor.canvas, rows[i]) !== v)
    )
      throw Error("荧光落定或取消后层次不符");
    if (editor.strokes.length !== size + 7 || editor.save() !== (await record("fixture")))
      throw Error("交接回放未保存指定的七笔");
    return {
      rows,
      repeated: rows.at(-1),
      ackFrames: frames,
      pagePreview: native.pagePreview,
      patchPreview: native.patchPreview,
      size,
      measureOnly: request.measureOnly === true,
      pageFrames,
      platform,
      previewMs,
      visible,
      ackMs: distribution(native.trace.map(v => v.ackMs)),
    };
  } finally {
    stop();
    await surface("unwatch");
  }
}
