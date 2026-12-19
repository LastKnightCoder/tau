import { painted, nextFrame, surface } from "./native.mjs";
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

export async function handoff({ editor, native, request, refresh, flush, record }) {
  const frames = request.ackFrames ?? 2;
  if (frames === 1) native.beforeAck = nextFrame;
  else if (frames === 0) native.beforeAck = () => Promise.resolve();
  else if (frames !== 2) throw Error("不支持的撤帧对照");
  native.pagePreview = request.pagePreview === true;
  editor.tool = "high";
  editor.color = 5;
  editor.config = { ...editor.config, mode: 0, width: 12 };
  refresh();
  await native.update();
  await painted();
  if (document.visibilityState !== "visible") throw Error("应用不在前台");
  await record("progress", JSON.stringify({ nonce: request.nonce, case: "handoff" }));
  // 给模拟器录制器留出空纸基准帧，三组只改变接纳后等待的帧数。
  for (let i = 0; i < 75; i++) await nextFrame();
  const rows = [50, 130, 210, 290, 370, 450];
  await surface("watch");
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
    for (let i = 0; i < 30; i++) await nextFrame();
    if (editor.strokes.length !== 7 || editor.save() !== (await record("fixture")))
      throw Error("交接回放未保存指定的七笔");
    return { rows, repeated: rows.at(-1), ackFrames: frames, pagePreview: native.pagePreview };
  } finally {
    await surface("unwatch");
  }
}
