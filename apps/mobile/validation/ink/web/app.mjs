import { invoke } from "@tauri-apps/api/core";
import { drawIcon } from "../../../../../packages/ink/validation/icons.mjs";
import { palette, preset } from "../../../../../packages/ink/validation/fixtures.mjs";
import { createFilter, signals } from "../../../../../packages/ink/validation/shared.mjs";
import { timeSpan } from "../../../../../packages/ink/validation/session.mjs";
import { Editor, colors } from "./editor.mjs";
import { attachPointer } from "./pointer.mjs";

const get = id => document.getElementById(id);
const record = (action, data = null) => invoke("record", { action, data });
const send = data => record("report", JSON.stringify({ id: "com.txiong.tau.inklab", ...data }));
const started = performance.now();
let trial = false,
  nonce,
  editor,
  cancelInput,
  current = "script",
  playing = 0,
  saves = Promise.resolve();
const examples = { script: "签名", formula: "公式", angle: "折线", mark: "叠色", cut: "切口" };
const tools = {
  pen: ["压感笔", "nib"],
  mono: ["等宽笔", "pen"],
  high: ["荧光笔", "marker"],
  erase: ["局部橡皮", "rub"],
  remove: ["整笔橡皮", "bin"],
  lasso: ["套索", "lasso"],
};
const input = document.querySelector("input");
const pressed = (node, flag) => node.setAttribute("aria-pressed", String(flag));
function button(container, label, action) {
  const node = document.createElement("button");
  node.setAttribute("aria-label", label);
  node.title = label;
  node.onclick = action;
  get(container).append(node);
  return node;
}

function stop() {
  cancelInput?.();
  if (playing) {
    cancelAnimationFrame(playing);
    playing = 0;
    drawIcon(get("play"), "play");
    get("play").querySelector("span").textContent = "回放";
    editor.paint();
  }
}

function failed(error) {
  get("hint").textContent = String(error).slice(0, 120);
  get("store").textContent = "未保存";
}

function refresh() {
  editor.paint();
  const { strokes, tool, selected } = editor;
  const count = strokes.reduce((n, s) => n + s.rows.length / 4, 0);
  get("counts").textContent = strokes.length + " 笔  ·  " + count.toLocaleString() + " 点";
  get("hint").textContent = selected.size
    ? "已选 " + selected.size + " 笔，拖动选框平移"
    : tools[tool][0] + "  ·  " + (tool === "lasso" ? "圈选后拖动" : "可直接在画布上书写");
  get("undo").disabled = !editor.past.length;
  get("redo").disabled = !editor.future.length;
  get("clear").disabled = !strokes.length;
  get("play").disabled = !strokes.length;
  for (const child of get("tools").children) pressed(child, child.dataset.tool === tool);
  for (const child of get("colors").children)
    pressed(child, Number(child.dataset.color) === editor.color);
  for (const child of get("samples").children) pressed(child, child.dataset.id === current);
  input.value = editor.config.width;
  document.querySelector("output").textContent = input.value;
}

function save() {
  const json = editor.save();
  get("store").textContent = "保存中";
  const write = saves.then(() => record(trial ? "trial" : "board", json));
  saves = write.then(() => {
    if (saves === snapshot) get("store").textContent = "已存于本机";
  }, failed);
  const snapshot = saves;
  return write;
}

function edit(action) {
  stop();
  try {
    const changed = action();
    refresh();
    if (changed) save();
  } catch (error) {
    failed(error);
  }
}

function controls() {
  document.querySelectorAll("[data-icon]").forEach(n => drawIcon(n, n.dataset.icon));
  for (const [id, name] of Object.entries(examples)) {
    const node = button("samples", name, () =>
      edit(() => {
        current = id;
        return editor.replace(preset(id));
      })
    );
    node.dataset.id = id;
    node.textContent = name;
  }
  for (const [tool, [name, icon]] of Object.entries(tools)) {
    const node = button("tools", name, () =>
      edit(() => {
        editor.tool = tool;
        editor.selected.clear();
        if (tool === "high") editor.color = 5;
        else if (editor.color === 5) editor.color = 0;
      })
    );
    node.dataset.tool = tool;
    drawIcon(node, icon);
  }
  palette.forEach(([name], index) => {
    const swatch = button("colors", name, () =>
      edit(() => {
        editor.color = index;
      })
    );
    swatch.dataset.color = index;
    swatch.style.setProperty("--swatch", colors[index]);
    swatch.append(document.createElement("i"));
  });
  input.oninput = () => {
    stop();
    editor.config.width = Number(input.value);
    refresh();
  };
  input.onchange = () => save();
  get("undo").onclick = () =>
    edit(() => {
      current = null;
      return editor.history(false);
    });
  get("redo").onclick = () =>
    edit(() => {
      current = null;
      return editor.history(true);
    });
  get("clear").onclick = () =>
    edit(() => {
      current = null;
      return editor.replace([]);
    });
  get("play").onclick = () => {
    if (playing) {
      stop();
      return;
    }
    const start = performance.now();
    const span = timeSpan(editor.strokes);
    drawIcon(get("play"), "pause");
    get("play").querySelector("span").textContent = "停止";
    const step = now => {
      const time = (now - start) * Math.max(1, span / 6000);
      if (time >= span) {
        stop();
        return;
      }
      editor.paint(time);
      playing = requestAnimationFrame(step);
    };
    playing = requestAnimationFrame(step);
  };
}

async function start() {
  const filter = createFilter(Uint8Array.from(atob(__INK_WASM__), c => c.charCodeAt(0)));
  const probe = await invoke("surface", { payload: { action: "probe" } });
  if (!probe.view) throw Error("未连接原生视图");
  for (const side of ["top", "left", "bottom", "right"]) {
    if (probe[side]) document.documentElement.style.setProperty("--" + side, probe[side] + "px");
  }
  const request = JSON.parse((await record("request")) ?? "{}");
  nonce = request.nonce;
  trial = Boolean(nonce);
  const existing = trial ? null : await record("board");
  editor = new Editor(get("paper"), filter);
  editor.reset(existing);
  if (existing !== null) current = null;
  controls();
  cancelInput = attachPointer(
    editor,
    (rows, source, tool) =>
      edit(() => {
        current = null;
        return editor.gesture(rows, source, tool);
      }),
    failed
  );
  const observer = new ResizeObserver(() => {
    stop();
    refresh();
  });
  observer.observe(editor.canvas);
  get("runtime").textContent =
    (probe.platform === "ios" ? "iOS" : "Android") + "  ·  WebView  /  Rust Wasm";
  get("store").textContent = trial ? "隔离回放" : existing === null ? "合成样本" : "已从本机恢复";
  refresh();
  const samples = signals();
  const points = Object.values(samples).reduce((sum, rows) => sum + filter(rows).length / 4, 0);
  const readyMs = performance.now() - started;
  if (trial && request.snapshot && probe.platform === "ios") {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await invoke("surface", { payload: { action: "snapshot" } });
  }
  await send({
    status: "ready",
    nonce,
    case: "boot",
    platform: probe.platform,
    wasmPoints: points,
    width: innerWidth,
    height: innerHeight,
    scale: devicePixelRatio,
    strokes: editor.strokes.length,
    restored: existing !== null,
    readyMs,
    scrollWidth: document.body.scrollWidth,
    scrollHeight: document.body.scrollHeight,
    bounds: editor.canvas.getBoundingClientRect().toJSON(),
    insets: probe,
  });
}
start().catch(error => {
  failed(error);
  void send({ status: "error", nonce, case: "boot", message: String(error).slice(0, 150) });
});
