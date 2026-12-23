import { createInkEngine, createLasso } from "../../../../packages/ink/src/index.mjs";
import {
  selectedBy,
  eraser,
  touchesStroke,
  cutMask,
} from "../../../../packages/ink/src/canvas.mjs";
import { createExchangeCodec } from "../../../../packages/ink/validation/codec.mjs";
import { compareSignals } from "../../../../packages/ink/validation/shared.mjs";
import { makeStroke, palette, preset } from "../../../../packages/ink/validation/fixtures.mjs";
import { drawPage, view } from "../../../../packages/ink/validation/paper.mjs";
import {
  defaults,
  boundedOutline,
  smoothOutline,
  timeSpan,
  serialize,
  restore,
  pressurePlot,
} from "../../../../packages/ink/validation/session.mjs";
import { drawIcon } from "../../../../packages/ink/validation/icons.mjs";
import { StrokeIds } from "../../../../packages/ink/validation/document.mjs";
import {
  exchangeDialog,
  packSheet,
  unpackSheet,
} from "../../../../packages/ink/validation/transfer.mjs";

const get = id => document.getElementById(id);
const all = selector => document.querySelectorAll(selector);
const pressed = (node, value) => node.setAttribute("aria-pressed", String(value));
const ink = get("paper");
const layer = document.createElement("canvas");
const hit = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
const colors = palette.map(([, key]) =>
  getComputedStyle(document.documentElement)
    .getPropertyValue("--" + key)
    .trim()
);
const bytes = Uint8Array.from(atob(get("wasm").textContent), ch => ch.charCodeAt(0));
const module = new WebAssembly.Module(bytes);
const { filter } = createInkEngine(module);
const codec = createExchangeCodec(module);
const config = { ...defaults };
const display = {
  raw: false,
  points: false,
  selected: new Set(),
  compare: false,
  time: Infinity,
  colors,
};
let strokes = preset("script");
let drawTool = "pen",
  color = 0,
  box = [],
  pending = null,
  animation = 0;
const past = [],
  future = [];
const tools = ["pen", "mono", "high"];
const modeLabels = ["原始", "固定低通", "自适应"];
const activeButtons = () => all("#tools button,#colors button");
const formatSeconds = ms => (ms / 1000).toFixed(2) + " s";
const extent = () => Math.max(1, timeSpan(strokes));
const ids = new StrokeIds();
const standalone = { page: "board", base: null };
let origin = standalone;
const remember = () => ({ strokes, sample: sampleId, origin, config: { ...config } });
let sampleId = "script";

function say(text, error = false) {
  get("tips").textContent = text;
  get("tips").classList.toggle("error", error);
}
function hint() {
  if (display.compare) say("三种算法使用相同输入 · 可回放和调整参数");
  else if (drawTool === "rub") say("拖动擦除局部笔迹 · 一次拖动可一步撤销");
  else if (drawTool === "lasso")
    say(
      display.selected.size
        ? "已选 " + display.selected.size + " 笔 · 拖动选区移动"
        : "圈住笔迹，松开后拖动选区"
    );
  else if (sampleId === "imported" && strokes.some(s => s.brush))
    say("已导入逐笔参数 · 擦除和移动保留原笔型");
  else if (get("sample").value === "mark") say("上方是同一笔回折，下方是两笔相交");
  else say("直接在纸上试写 · 鼠标按等宽处理");
}
function tint(input) {
  input.style.setProperty(
    "--at",
    ((input.value - input.min) / (input.max - input.min)) * 100 + "%"
  );
}
function paint() {
  const paths = pending?.draft ? [...strokes, pending.draft] : (pending?.preview ?? strokes);
  box = drawPage(ink, layer, filter, config, paths, display);
  get("empty").hidden = paths.length > 0;
  get("legend").hidden = !display.compare || !paths.length;
  const span = timeSpan(strokes);
  const elapsed = Math.min(span, display.time);
  const timeline = get("timeline");
  timeline.disabled = !span;
  get("play").disabled = !span;
  timeline.value = span ? Math.round((1000 * elapsed) / span) : 0;
  get("clock").textContent = (elapsed / 1000).toFixed(2) + " / " + formatSeconds(span);
  tint(timeline);
}
function analysis() {
  get("count").textContent = strokes.length;
  get("samples").textContent = strokes
    .reduce((sum, s) => sum + s.rows.length / 4, 0)
    .toLocaleString("zh-CN");
  get("duration").textContent = formatSeconds(timeSpan(strokes));
  get("pRange").textContent = pressurePlot(get("chart"), strokes, colors);
  const sources = new Set(strokes.map(stroke => stroke.source));
  get("source").textContent = sources.size > 1 ? "混合输入" : (strokes[0]?.source ?? "空白");
}
function controls() {
  for (const button of activeButtons()) button.disabled = display.compare;
  for (const button of all("[data-tool]")) pressed(button, button.dataset.tool === drawTool);
  for (const button of all("[data-color]")) {
    pressed(button, Number(button.dataset.color) === color);
    button.disabled = display.compare || !tools.includes(drawTool);
  }
  get("undo").disabled = !past.length;
  get("redo").disabled = !future.length;
  get("clear").disabled = !strokes.length;
  pressed(get("write"), !display.compare);
  pressed(get("compare"), display.compare);
  pressed(get("raw"), display.raw);
  pressed(get("points"), display.points);
  ink.style.cursor = display.compare ? "default" : display.selected.size ? "move" : "crosshair";
  hint();
}
function refresh() {
  controls();
  analysis();
  paint();
}
function parameters() {
  for (const id of ["width", "response", "beta"]) {
    const input = get(id);
    input.value = config[id];
    tint(input);
    get(id + "Out").textContent =
      id === "width"
        ? config.width.toFixed(1)
        : id === "response"
          ? Math.round(config.response * 100) + "%"
          : config.beta.toFixed(3);
  }
  get("importedMode").textContent =
    config.mode === boundedOutline.mode
      ? " · 减速回弹实验"
      : config.mode === smoothOutline.mode
        ? " · 轮廓细化实验"
        : config.mode === 8
          ? " · 自然书写实验"
          : config.mode === 7
            ? " · 轻压收笔实验"
            : config.mode === 6
              ? " · 细线闭合实验"
              : config.mode === 5
                ? " · 慢写降噪实验"
                : config.mode === 4
                  ? " · 连续短笔实验"
                  : config.mode === 3
                    ? " · 起笔实验"
                    : "";
  get("beta").disabled = config.mode < 2 && !display.compare;
  for (const button of all("[data-mode]"))
    pressed(button, Number(button.dataset.mode) === config.mode);
  get("values").replaceChildren();
  modeLabels.forEach((name, mode) => {
    const values = compareSignals(filter, { ...config, mode });
    const row = get("values").insertRow();
    if (mode === config.mode) row.className = "current";
    for (const item of [name, values.lateralRms, values.lag, values.nearestCorner]) {
      row.insertCell().textContent = typeof item === "number" ? item.toFixed(2) : item;
    }
  });
  paint();
}
function stop(end = true) {
  if (animation) cancelAnimationFrame(animation);
  animation = 0;
  get("play").setAttribute("aria-label", "回放");
  get("play").title = "回放";
  drawIcon(get("play"), "play");
  if (end) display.time = Infinity;
}
function clearGesture() {
  pending = null;
  display.rubber = null;
  display.lasso = null;
}
function leave() {
  stop();
  clearGesture();
  display.selected.clear();
}
function push(next, newId = sampleId, source = origin, settings) {
  const total = next.reduce(
    (sum, s) => sum + s.rows.length / 4 + s.cuts.reduce((n, c) => n + c.points.length, 0),
    0
  );
  if (
    total > 200000 ||
    next.length > 1000 ||
    next.some(s => Math.abs(s.dx) > 10000 || Math.abs(s.dy) > 10000)
  ) {
    leave();
    refresh();
    say("本次操作超出实验页容量，原有内容已保留。请先导出样本。", true);
    return;
  }
  past.push(remember());
  if (past.length > 40) past.shift();
  future.length = 0;
  strokes = next;
  sampleId = newId;
  origin = source;
  if (settings) Object.assign(config, { curve: 1 }, settings);
  leave();
  get("sample").value = sampleId;
  refresh();
}
function undo(from, to) {
  if (!from.length) return;
  leave();
  to.push(remember());
  const snap = from.pop();
  strokes = snap.strokes;
  if (origin !== snap.origin) {
    origin = snap.origin;
    Object.assign(config, { curve: 1 }, snap.config);
    parameters();
  }
  sampleId = snap.sample;
  get("sample").value = sampleId;
  refresh();
}

function replay() {
  if (animation) {
    stop(false);
    return;
  }
  if (!strokes.length) return;
  clearGesture();
  display.selected.clear();
  controls();
  if (display.time >= extent()) display.time = 0;
  const button = get("play");
  drawIcon(button, "pause");
  button.setAttribute("aria-label", "暂停");
  button.title = "暂停";
  let previous = performance.now();
  function frame(now) {
    display.time += Math.max(0, now - previous) * Number(get("speed").value);
    previous = now;
    if (display.time >= extent()) stop();
    paint();
    if (animation) animation = requestAnimationFrame(frame);
  }
  animation = requestAnimationFrame(frame);
}
function screenPoint(e) {
  const rect = ink.getBoundingClientRect();
  const { scale, x, y } = view(ink);
  return [(e.clientX - rect.left - x) / scale, (e.clientY - rect.top - y) / scale];
}
function sample(e, final = false) {
  if (!pending || pending.id !== e.pointerId) return;
  const [x, y] = screenPoint(e);
  const points = pending.path;
  if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 10000 || Math.abs(y) > 10000)
    return;
  const previous = points.at(-1);
  if (previous && x === previous[0] && y === previous[1] && (final || pending.kind !== "draw"))
    return;
  if (points.length >= 20000) {
    clearGesture();
    paint();
    say("手势超过 20,000 点，本次未提交。请分段书写。", true);
    return;
  }
  points.push([x, y]);
  if (pending.kind === "draw") {
    const force = e.pointerType === "pen" ? (final ? (pending.rows.at(-2) ?? -1) : e.pressure) : -1;
    const t = Math.max(0, e.timeStamp - pending.start, pending.rows.at(-1) ?? 0);
    pending.rows.push(x, y, force, t);
  }
}
function updateGesture() {
  if (!pending) return;
  const { path, rows, kind } = pending;
  if (!path.length) return;
  if (kind === "draw") pending.draft = makeStroke(rows, drawTool, color, 1, pending.source);
  if (kind === "lasso") display.lasso = path;
  if (kind === "rub") display.rubber = eraser(path, pending.radius);
  if (kind === "move") {
    const dx = path.at(-1)[0] - path[0][0],
      dy = path.at(-1)[1] - path[0][1];
    pending.preview = strokes.map(s =>
      display.selected.has(s) ? { ...s, dx: s.dx + dx, dy: s.dy + dy } : s
    );
  }
}
function commitGesture() {
  if (!pending) return;
  const { path, kind, preview, draft, radius } = pending;
  clearGesture();
  if (path.length) {
    if (kind === "draw") {
      push([...strokes, draft]);
      return;
    }
    if (kind === "move" && path.length > 1) {
      push(preview);
      return;
    }
    if (kind === "lasso") {
      const shape = createLasso(path);
      display.selected = new Set(strokes.filter(s => selectedBy(s, shape, filter, config, hit)));
    }
    if (kind === "rub") {
      const mask = cutMask(path, radius);
      const modified = strokes.map(s => {
        if (!touchesStroke(s, mask, filter, config, ink, hit, undefined, view(ink))) return s;
        const local = path.map(([x, y]) => [x - s.dx, y - s.dy]);
        const cut = cutMask(local, radius);
        return { ...s, cuts: [...s.cuts, cut] };
      });
      if (modified.some((s, i) => s !== strokes[i])) {
        push(modified);
        return;
      }
    }
  }
  refresh();
}

let request = 0;
function deferredPaint() {
  if (!request)
    request = requestAnimationFrame(() => {
      request = 0;
      updateGesture();
      paint();
    });
}
ink.addEventListener("pointerdown", e => {
  if (display.compare || pending || e.button !== 0) return;
  stop();
  ink.setPointerCapture(e.pointerId);
  let kind = tools.includes(drawTool) ? "draw" : drawTool;
  const [x, y] = screenPoint(e);
  if (kind === "lasso" && x >= box[0] - 8 && x <= box[2] + 8 && y >= box[1] - 8 && y <= box[3] + 8)
    kind = "move";
  if (kind !== "move") display.selected.clear();
  const source = { mouse: "鼠标", touch: "触摸", pen: "笔" }[e.pointerType] ?? "鼠标";
  pending = {
    kind,
    id: e.pointerId,
    source,
    start: e.timeStamp,
    path: [],
    rows: [],
    radius: Math.min(190, 15 / view(ink).scale),
  };
  sample(e);
  deferredPaint();
});
ink.addEventListener("pointermove", e => {
  if (pending?.id !== e.pointerId) return;
  const grouped = e.getCoalescedEvents?.();
  for (const pt of grouped?.length ? grouped : [e]) sample(pt);
  deferredPaint();
});
ink.addEventListener("pointerup", e => {
  if (pending?.id !== e.pointerId) return;
  sample(e, true);
  updateGesture();
  commitGesture();
});
for (const event of ["pointercancel", "lostpointercapture"])
  ink.addEventListener(event, e => {
    if (pending?.id === e.pointerId) {
      clearGesture();
      paint();
    }
  });

for (const node of all("[data-icon]")) drawIcon(node, node.dataset.icon);
palette.forEach(([name], index) => {
  const swatch = document.createElement("button");
  swatch.dataset.color = index;
  swatch.setAttribute("aria-label", name);
  swatch.title = name;
  swatch.style.setProperty("--color", colors[index]);
  swatch.onclick = () => {
    color = index;
    controls();
  };
  get("colors").append(swatch);
});
for (const button of all("[data-tool]"))
  button.onclick = () => {
    leave();
    drawTool = button.dataset.tool;
    if (drawTool === "high") color = 5;
    else if (color === 5) color = 0;
    refresh();
  };
for (const button of all("[data-mode]"))
  button.onclick = () => {
    config.mode = Number(button.dataset.mode);
    parameters();
  };
for (const id of ["width", "response", "beta"])
  get(id).oninput = e => {
    config[id] = Number(e.target.value);
    parameters();
  };
for (const id of ["write", "compare"])
  get(id).onclick = () => {
    leave();
    display.compare = id === "compare";
    parameters();
    refresh();
  };
for (const flag of ["raw", "points"])
  get(flag).onclick = () => {
    display[flag] = !display[flag];
    controls();
    paint();
  };
get("sample").onchange = e => {
  const id = e.target.value;
  if (id === "imported") return;
  push(preset(id), id, standalone);
  if (id === "blank" && display.compare) get("write").click();
};
get("clear").onclick = () => push([], "blank");
get("reset").onclick = () => {
  Object.assign(config, { curve: 1 }, defaults);
  parameters();
};
get("undo").onclick = () => undo(past, future);
get("redo").onclick = () => undo(future, past);
get("play").onclick = replay;
get("timeline").oninput = e => {
  stop(false);
  display.time = (extent() * Number(e.target.value)) / 1000;
  paint();
};
get("about").onclick = () => get("details").showModal();
get("close").onclick = () => get("details").close();
get("save").onclick = () => {
  const json = serialize(strokes, config);
  const blob = new Blob([json], { type: "application/json" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = "tau-ink-sample.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
};
function loadSample(next, source) {
  if (!get("imported")) {
    const option = new Option("导入的样本", "imported");
    option.id = "imported";
    option.disabled = true;
    get("sample").add(option);
  }
  display.compare = false;
  push(next.strokes, "imported", source, next.config);
  parameters();
}
get("exchange").onclick = () => {
  leave();
  exchangeDialog({
    read: () => packSheet(codec, ids, strokes, config, origin.page, origin.base),
    prepare(text) {
      const { page, base, document } = unpackSheet(codec, text);
      const next = ids.restore(document);
      return {
        description: `导入 ${page} 的 ${next.strokes.length} 笔，替换当前画纸，可撤销。`,
        apply: () => loadSample(next, { page, base }),
      };
    },
    close: refresh,
  });
};
get("import").onclick = () => get("file").click();
get("file").onchange = async e => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    if (file.size > 32000000) throw Error("样本超出 32 MB");
    const next = restore(await file.text(), { mixed: true });
    loadSample(next, standalone);
  } catch {
    say("导入失败。请使用实验室导出的有效样本，原画纸已保留。", true);
  } finally {
    e.target.value = "";
  }
};
document.addEventListener("keydown", e => {
  if (
    (e.ctrlKey || e.metaKey) &&
    e.key.toLowerCase() === "z" &&
    !document.querySelector("dialog[open]")
  ) {
    e.preventDefault();
    get(e.shiftKey ? "redo" : "undo").click();
  }
  if (e.key === "Escape") {
    clearGesture();
    display.selected.clear();
    refresh();
  }
});
new ResizeObserver(() => {
  clearGesture();
  analysis();
  paint();
}).observe(get("surface"));
get("engine").textContent = "Rust / Wasm · 离线运行";
parameters();
refresh();
