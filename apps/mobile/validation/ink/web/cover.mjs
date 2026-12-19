import { painted } from "./native.mjs";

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
