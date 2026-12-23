import { createInkEngine } from "../../../../../packages/ink/src/index.mjs";
import { defaults, encodePage, timeSpan } from "../../../../../packages/ink/validation/session.mjs";
import { WriteQueue } from "./writes.mjs";
import { Draft, legacyPage } from "./draft.mjs";
import { showExchange } from "./exchange.mjs";
import { showCard } from "./cover.mjs";
import { createBook, examples, originals, pagePacket } from "./book.mjs";
import { invoke } from "@tauri-apps/api/core";
import { drawIcon } from "../../../../../packages/ink/validation/icons.mjs";
import { palette } from "../../../../../packages/ink/validation/fixtures.mjs";
import { createExchangeCodec } from "../../../../../packages/ink/validation/codec.mjs";
import { signals } from "../../../../../packages/ink/validation/shared.mjs";
import { Editor } from "./editor.mjs";
import { probes, reconnectRequest } from "./probes.mjs";
import { NativeInk, painted } from "./native.mjs";
import { attachPointer } from "./pointer.mjs";

const get = id => document.getElementById(id);
const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
let writer;
let draft;
function rawText(result) {
  if (result instanceof ArrayBuffer) return decode.decode(result);
  if (Array.isArray(result)) return decode.decode(Uint8Array.from(result));
  throw Error("没有收到完整的文件字节");
}

function createDraft(key, available) {
  const session = new Draft(
    key,
    async (key, data, drain = false) => {
      const result = JSON.parse(rawText(await invoke("draft", { writer, key, data, drain })));
      if (data !== null) return result;
      const [page, copies, lowSpace] = result;
      session.lowSpace = lowSpace;
      for (const copy of copies) available?.add(copy);
      return page;
    },
    trial ? "fixture" : "manual"
  );
  return session;
}

async function record(action, data = null, base = null, fileBacked = false, preferClone = false) {
  const bytes = data === null && action !== "clock";
  const result = await invoke("record", {
    action,
    data,
    base,
    fileBacked,
    preferClone,
    bytes,
    writer,
  });
  if (!bytes || result === null) return result;
  // 直接读取原文件，避免先转义为外层 JSON 字符串再还原。
  return rawText(result);
}
const send = data => record("report", JSON.stringify({ id: "com.txiong.tau.inklab", ...data }));
const started = performance.now();
const webEvents = {};
let book,
  native,
  platform,
  queue,
  scenario = "boot";
let slot = "board";
let trial = false,
  returnToDraft = false,
  nonce,
  editor,
  pointer,
  playing = 0;
const tools = {
  pen: ["压感笔", "nib"],
  mono: ["等宽笔", "pen"],
  high: ["荧光笔", "marker"],
  erase: ["局部橡皮", "rub"],
  remove: ["整笔橡皮", "wipe"],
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
  pointer?.cancel();
  stopPlayback();
}

function stopPlayback() {
  if (playing) {
    cancelAnimationFrame(playing);
    playing = 0;
    drawIcon(get("play"), "play");
    get("play").querySelector("span").textContent = "回放";
    editor.paint();
  }
}

function failed(error) {
  get("join").hidden = true;
  get("hint").textContent = String(error).slice(0, 120);
  if (!queue?.failed) get("store").textContent = "操作未完成";
}

async function offerReturn(message) {
  if (!returnToDraft || get("return")) return;
  document.body.inert = true;
  if (native) {
    native.suspended = true;
    await native.update().catch(failed);
  }
  const done = button("sheet", "返回手写稿", () => location.reload());
  done.id = "return";
  done.textContent = message + " · 轻点返回手写稿";
  document.body.inert = false;
}

function refresh() {
  editor.paint();
  if (native) {
    native.update().catch(failed);
    get("runtime").textContent =
      (platform === "ios" ? "iOS" : "Android") +
      " · " +
      (native.backend === "native" ? "原生预览" : "WebView");
    pressed(get("pencil"), editor.penOnly);
  }
  const { strokes, tool, selected } = editor;
  const editing = tool === "lasso" && selected.size > 0;
  const erasing = tool === "erase" || tool === "remove";
  const active = editing ? selected.values().next().value : null;
  get("selection").hidden = !editing;
  get("counts").hidden = editing;
  for (const name of ["add", "subtract"]) pressed(get(name), editor.selectionAction === name);
  get("uncut").hidden = !editing || !Array.from(selected).some(stroke => stroke.cuts.length);
  const offer = editor.joinOffer;
  get("join").hidden = !offer || editor.suspended || tool !== "pen";
  if (offer)
    get("join").textContent = "试接第 " + (offer.index + 1) + "、" + (offer.index + 2) + " 笔";
  const count = strokes.reduce((n, s) => n + s.rows.length / 4, 0);
  get("counts").textContent = strokes.length + " 笔  ·  " + count.toLocaleString() + " 点";
  get("hint").textContent = selected.size
    ? "已选 " +
      selected.size +
      " 笔 · " +
      (editor.selectionAction === "replace" ? "可拖动、改色或调宽" : "点按或圈画")
    : tools[tool][0] +
      "  ·  " +
      ({ lasso: "圈选后拖动", erase: "擦去经过的部分", remove: "碰到即整笔删除" }[tool] ??
        "可直接在画布上书写");
  get("undo").disabled = !editor.past.length;
  get("redo").disabled = !editor.future.length;
  get("clear").disabled = !strokes.length;
  get("play").disabled = !strokes.length;
  for (const child of get("tools").children) pressed(child, child.dataset.tool === tool);
  for (const child of get("colors").children) {
    const index = Number(child.dataset.color);
    pressed(
      child,
      editing
        ? Array.from(selected).every(stroke => stroke.color === index)
        : index === editor.color
    );
    child.style.setProperty("--swatch", editor.colors[index]);
  }
  for (const child of get("samples").children) pressed(child, child.dataset.id === book?.example());
  get("curve").value = editor.natural ? "natural" : String(editor.config.curve ?? 1);
  get("curve").hidden = tool !== "pen";
  input.min = erasing ? 4 : 1;
  input.max = erasing ? 80 : 22;
  input.step = erasing ? 2 : 0.5;
  input.setAttribute("aria-label", erasing ? "橡皮直径" : editing ? "选中笔迹线宽" : "新笔迹线宽");
  input.value = erasing ? editor.radii[tool] * 2 : (active?.brush?.width ?? editor.config.width);
  document.querySelector("output").textContent = input.value;
  if (editor.page?.pan) get("hint").textContent = "拖动页面，轻点平移退出";
}

function save() {
  const begin = performance.now();
  if (draft) return queue.enqueue(draft.key, draft.save(editor.strokes, editor.config), begin);
  const number = book.number();
  if (trial && queue.measure && !number && !book.example()) {
    const page = encodePage(editor.strokes, editor.config, editor.encoded);
    return queue.enqueue("fixture", page, begin);
  }
  const json = number ? pagePacket(number, editor.save(), book.volume) : editor.save();
  return queue.enqueue(book.storage(number), json, begin);
}

function edit(action) {
  if (editor.suspended) return;
  stop();
  try {
    const changed = action();
    refresh();
    if (changed) save();
  } catch (error) {
    editor.hidden = null;
    editor.paint();
    failed(error);
  }
}

function controls() {
  // 保护仍在画板上的笔，防止另一只手触发清空、切页或改笔。抬笔后不延迟工具操作。
  function guardControls(event) {
    if (!pointer?.active && native?.eraseId === undefined) return;
    if (!event.target.closest?.("button, input, select, label")) return;
    event.preventDefault();
    event.stopPropagation();
  }
  document.addEventListener("touchstart", guardControls, { capture: true, passive: false });
  document.addEventListener("click", guardControls, true);
  document.querySelectorAll("[data-icon]").forEach(n => drawIcon(n, n.dataset.icon));
  for (const [id, name] of Object.entries(examples)) {
    const node = button("samples", name, () => book.openExample(id).catch(failed));
    node.dataset.id = id;
    node.textContent = name;
  }
  for (const [tool, [name, icon]] of Object.entries(tools)) {
    const node = button("tools", name, () =>
      edit(() => {
        editor.tool = tool;
        editor.selectionAction = "replace";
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
        if (editor.tool === "lasso" && editor.selected.size)
          return editor.editSelection({ color: index });
        editor.color = index;
      })
    );
    swatch.dataset.color = index;
    swatch.style.setProperty("--swatch", editor.colors[index]);
    swatch.append(document.createElement("i"));
  });
  for (const action of ["add", "subtract"])
    get(action).onclick = () =>
      edit(() => {
        editor.selectionAction = editor.selectionAction === action ? "replace" : action;
      });
  get("uncut").onclick = () => edit(() => editor.editSelection("restore"));
  input.oninput = () => {
    if (editor.suspended) return;
    stop();
    if (editor.tool === "lasso" && editor.selected.size) {
      document.querySelector("output").textContent = input.value;
      return;
    }
    if (editor.tool === "erase" || editor.tool === "remove")
      editor.radii[editor.tool] = Number(input.value) / 2;
    else editor.config.width = Number(input.value);
    refresh();
  };
  input.onchange = () => {
    if (editor.suspended || editor.tool === "erase" || editor.tool === "remove") return;
    if (editor.tool === "lasso" && editor.selected.size) {
      const width = Number(input.value);
      edit(() => editor.editSelection({ width }));
    } else save();
  };
  get("curve").onchange = () => {
    if (editor.suspended) return;
    stop();
    const choice = get("curve").value;
    editor.natural = choice === "natural";
    if (!editor.natural) editor.config.curve = Number(choice);
    refresh();
    if (!editor.natural) save();
  };
  get("pin").onclick = () => edit(() => showCard(editor, !editor.card));
  get("card").onclick = () => book.open(1).catch(failed);
  get("grid").onclick = () => pressed(get("grid"), get("sheet").classList.toggle("grid"));
  get("undo").onclick = () =>
    edit(() => {
      return editor.history(false);
    });
  get("join").onclick = () => edit(() => editor.join());
  get("redo").onclick = () =>
    edit(() => {
      return editor.history(true);
    });
  get("clear").onclick = () =>
    edit(() => {
      return editor.replace([]);
    });
  get("play").onclick = () => {
    if (editor.suspended) return;
    if (playing) {
      stopPlayback();
      return;
    }
    const start = performance.now();
    const span = timeSpan(editor.strokes);
    drawIcon(get("play"), "pause");
    get("play").querySelector("span").textContent = "停止";
    const step = now => {
      const time = (now - start) * Math.max(1, span / 6000);
      if (time >= span) {
        stopPlayback();
        return;
      }
      editor.paint(time);
      playing = requestAnimationFrame(step);
    };
    playing = requestAnimationFrame(step);
  };
}

async function start() {
  document.body.inert = true;
  const module = new WebAssembly.Module(Uint8Array.from(atob(__INK_WASM__), c => c.charCodeAt(0)));
  const engine = createInkEngine(module);
  const { filter } = engine;
  const probe = await invoke("surface", { payload: { action: "probe" } });
  if (!probe.view) throw Error("未连接原生视图");
  for (const side of ["top", "left", "bottom", "right"]) {
    if (probe[side]) document.documentElement.style.setProperty("--" + side, probe[side] + "px");
  }
  platform = probe.platform;
  const opened = await invoke("record", { action: "request" });
  writer = opened.writer;
  const request = JSON.parse(opened.request) ?? reconnectRequest();
  nonce = request.nonce;
  scenario = request.case ?? "boot";
  trial = Boolean(nonce);
  returnToDraft = trial && request.returnToDraft === true;
  queue = new WriteQueue(record, trial, (state, error) => {
    if (draft && state !== "writing" && Boolean(editor.blocked) !== (state === "error")) {
      editor.blocked = state === "error";
      if (editor.blocked) stop();
      native?.update().catch(failed);
    }
    get("retry").hidden = state !== "error";
    get("store").textContent =
      state === "error"
        ? "未保存"
        : state === "writing"
          ? "保存中"
          : trial
            ? "隔离回放"
            : "已存于本机";
    if (state === "error") failed(error);
    if (state === "saved" && draft?.lowSpace)
      get("store").textContent = "已保存，空间不足，请先清理";
  });
  get("retry").onclick = () => {
    if (editor.suspended && !editor.blocked) return;
    refresh();
    save();
  };
  if (
    trial &&
    !["system", "boot", "input", "resume"].includes(scenario) &&
    !Object.hasOwn(probes, scenario)
  )
    throw Error("未知自动化场景");
  const resuming = scenario === "resume" || (scenario === "reconnect" && request.priorEpoch);
  const available = new Set(opened.available);
  if (
    !trial ||
    [
      "journal",
      "journalReopen",
      "journalHold",
      "journalRecover",
      "journalDense",
      "exchange",
    ].includes(scenario)
  )
    draft = createDraft("board", available);
  const stored = await draft?.open();
  const existing =
    stored ?? (trial ? (resuming ? await record("fixture") : null) : await record("board"));
  editor = new Editor(get("paper"), engine, createExchangeCodec(module));
  if (stored) editor.load(stored);
  else if (draft)
    editor.load(existing === null ? { strokes: [], config: defaults } : legacyPage(existing));
  else editor.reset(existing);
  const appearance = matchMedia("(prefers-color-scheme: dark)");
  const theme = () => {
    editor.dark = trial && request.theme ? request.theme === "dark" : appearance.matches;
    document.documentElement.classList.toggle("dark", editor.dark);
  };
  theme();
  appearance.addEventListener("change", () => {
    theme();
    refresh();
  });
  if (trial && resuming && (existing === null || editor.save() !== existing))
    throw Error("无法完整重开试验稿");
  controls();
  pointer = attachPointer(
    editor,
    (rows, source, tool, contact) =>
      edit(() => {
        const base = editor.brushFor(tool);
        const brush = editor.completedBrush(rows, source, tool, base);
        const changed = editor.gesture(rows, source, tool, { brush, contact });
        if (changed && brush.mode !== base.mode)
          webEvents.shortLine = (webEvents.shortLine ?? 0) + 1;
        return changed;
      }),
    failed,
    {
      onStart: stopPlayback,
      count(key) {
        webEvents[key] = (webEvents[key] ?? 0) + 1;
        if (key === "up" || key === "cancelled")
          queueMicrotask(() => native?.onDiagnosticChange?.());
      },
    }
  );
  native = new NativeInk(
    editor,
    (rows, source, tool, color, brush, contact) => {
      stopPlayback();
      const changed = editor.gesture(rows, source, tool, { color, brush, contact });
      refresh();
      if (tool === "erase" || tool === "remove") {
        get("hint").textContent = changed
          ? tool === "erase"
            ? "已擦除局部 · 可撤销"
            : "已删除命中的整笔 · 可撤销"
          : "没有碰到可擦除的笔迹";
      } else if (!changed) throw Error("落笔未被接纳");
      if (changed && draft) return save().then(() => true);
      if (changed) save();
      return changed;
    },
    failed
  );
  native.onEraseStart = stopPlayback;
  if (request.backend === "web") native.backend = "web";
  get("runtime").onclick = () =>
    edit(() => {
      native.backend = native.backend === "native" ? "web" : "native";
    });
  get("pencil").onclick = () =>
    edit(() => {
      editor.penOnly = !editor.penOnly;
    });
  if (!trial) {
    const select = get("restore");
    for (const [key, source] of Object.entries(originals)) {
      if (available.has(key) || available.has(source)) {
        select.add(new Option(key === "copy1" ? "试写 A" : "试写 B", key));
      }
    }
    select.hidden = select.options.length === 1;
    select.onchange = async () => {
      const target = select.value;
      if (!["board", "copy1", "copy2"].includes(target)) return;
      stop();
      try {
        await book.open(0, false, target);
      } catch (error) {
        select.value = slot;
        failed(error);
      }
    };
  }
  const flush = () => queue.flush();
  book = createBook({
    editor,
    native,
    trial,
    createDraft: draft ? createDraft : null,
    setDraft: value => {
      draft = value;
    },
    volume: trial && scenario === "volume",
    slot: () => slot,
    selectSlot: key => {
      slot = key;
    },
    flush,
    record,
    stop,
    refresh,
    failed,
  });
  const stable = await native.settled();
  if (!trial) {
    get("exchange").hidden = false;
    get("exchange").onclick = () =>
      showExchange({ editor, native, draft, stop, refresh, save, flush, failed });
  }
  if (!stable && trial) throw Error("启动时可视区和布局高度不一致");
  await native.connect();
  document.body.inert =
    trial &&
    (scenario === "latency" ||
      (returnToDraft && (scenario === "soak" || scenario === "selection")));
  window.addEventListener("resize", () => native.update().catch(failed));
  // 诊断文件只含最后一次快照。连续抬笔只标脏，不给每一笔增加一次排队刷盘。
  let diagnosticTimer, collecting;
  let dirty = false,
    snapshots = 0;
  function summarize() {
    dirty = true;
    if (!collecting && diagnosticTimer === undefined) {
      diagnosticTimer = setTimeout(() => flushDiagnostics().catch(failed), 200);
    }
  }
  async function flushDiagnostics() {
    clearTimeout(diagnosticTimer);
    diagnosticTimer = undefined;
    if (collecting) return collecting;
    collecting = (async () => {
      while (dirty) {
        dirty = false;
        await queue.pending;
        const metrics = await native.report();
        if (dirty) continue;
        for (const contact of metrics.contacts ?? []) {
          const result = native.applied.get(contact.id);
          if (!result) continue;
          contact.accepted = result.accepted;
          contact.changed = result.changed;
          contact.shortLine = result.shortLine;
          if (result.transition) Object.assign(contact, result.transition);
        }
        await record(
          "diagnostics",
          JSON.stringify({
            nonce,
            sampledAt: Date.now(),
            backend: native.backend,
            metrics,
            webEvents,
            saved: queue.saved,
            writeFailures: queue.failures,
            strokes: editor.strokes.length,
            frame: editor.canvas.getBoundingClientRect().toJSON(),
          })
        );
        snapshots++;
      }
    })();
    try {
      await collecting;
    } finally {
      collecting = undefined;
      if (dirty) summarize();
    }
  }
  const measureSnapshots = scenario === "burst" && !request.returnToDraft;
  if (
    !trial ||
    measureSnapshots ||
    scenario === "system" ||
    (scenario === "pdf" && request.step === "show")
  ) {
    native.onDiagnosticChange = summarize;
    document.addEventListener("visibilitychange", () => {
      if (document.hidden && dirty) flushDiagnostics().catch(failed);
    });
  }
  const observer = new ResizeObserver(() => {
    stop();
    refresh();
  });
  observer.observe(editor.canvas);
  get("store").textContent = trial ? "隔离回放" : existing === null ? "空白画板" : "已从本机恢复";
  if (draft?.recovered) get("store").textContent = "已恢复待保存编辑";
  if (draft?.lowSpace) get("store").textContent = "空间不足，请先清理";
  if (!trial && native.retired) get("store").textContent = "重载前有笔迹未确认，请核对";
  refresh();
  const samples = signals();
  const points = Object.values(samples).reduce((sum, rows) => sum + filter(rows).length / 4, 0);
  await painted();
  await native.update();
  const readyMs = performance.now() - started;
  if (trial && scenario === "system") {
    if (request.step === "reentry" && !request.returnToDraft) {
      // 让系统旋转手势两次离开画板，起点和终点仍在板内。
      const sheet = get("sheet");
      sheet.style.height = "68px";
      sheet.style.alignSelf = "center";
      const box = sheet.getBoundingClientRect();
      sheet.style.top = (innerHeight - box.height) / 2 - box.top + "px";
    }
    editor.reset(null);
    editor.replace([]);
    refresh();
  }
  if (trial && scenario === "input") {
    editor.replace([]);
    for (let i = 0; i < 12; i++) {
      const x = 90 + i * 65;
      await native.submit([x, 135, 0.2, 0, x + 12, 204, 0.8, 8, x + 23, 265, 0.43, 16], {
        batch: 1,
      });
      await native.submit([x + 12, 330, -1, 0]);
    }
    await queue.pending;
  }
  let result;
  if (trial && Object.hasOwn(probes, scenario)) {
    if (
      !resuming &&
      !["journalReopen", "journalHold", "journalRecover", "exchange"].includes(scenario)
    )
      editor.replace([]);
    refresh();
    await native.update();
    result = await probes[scenario]({
      editor,
      native,
      refresh,
      record,
      save,
      request,
      writer,
      platform,
      book,
      writes: queue.measurements,
      queue,
      currentDraft: () => draft,
      flush,
    });
    if (measureSnapshots) {
      await flushDiagnostics();
      const last = JSON.parse(await record("diagnostics"));
      if (
        last.nonce !== nonce ||
        last.saved !== result.sent ||
        last.metrics.counters.ack !== result.sent ||
        last.writeFailures ||
        last.strokes !== result.sent
      )
        throw Error("诊断合并丢失最后一次确认");
      result.snapshots = snapshots;
    }
    refresh();
    await painted();
    get("store").textContent = "隔离回放";
  }
  if (trial && scenario === "system") {
    await native.settled();
    await native.update();
    await painted();
  }
  const metrics = await native.report();
  const { saved, failures: writeFailures } = queue;
  if (
    scenario === "input" &&
    (metrics.accepted !== 24 || saved !== 24 || metrics.pending || writeFailures)
  )
    throw Error("笔迹或回执丢失");
  if (trial && request.snapshot && (probe.platform === "ios" || request.appSnapshot)) {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await invoke("surface", { payload: { action: "snapshot" } });
  }
  await send({
    status: "ready",
    buildId: __INK_BUILD__,
    nonce,
    case: scenario,
    platform,
    metrics,
    result,
    webEvents,
    saved,
    writeFailures,
    backend: native.backend,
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
    controls: Object.fromEntries(
      Array.from(get("tools").children, n => {
        const r = n.getBoundingClientRect();
        return [
          n.dataset.tool,
          [(r.x + r.width / 2) / innerWidth, (r.y + r.height / 2) / innerHeight],
        ];
      })
    ),
  });
  if (returnToDraft) await offerReturn("回放已完成");
  else document.body.inert = false;
}
start().catch(async error => {
  document.body.inert = returnToDraft;
  failed(error);
  if (!trial && !editor) {
    get("store").textContent = "手写稿未打开";
    get("retry").hidden = false;
    get("retry").textContent = "重试恢复";
    get("retry").onclick = () => location.reload();
  }
  await send({
    status: "error",
    nonce,
    case: scenario,
    platform,
    message: String(error).slice(0, 150),
    stats: native?.stats,
  }).catch(failed);
  await offerReturn("回放已中断");
});
