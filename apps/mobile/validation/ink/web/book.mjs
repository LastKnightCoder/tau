import { preset } from "../../../../../packages/ink/validation/fixtures.mjs";
import { surface, painted } from "./native.mjs";
import { fitPage } from "./viewport.mjs";
import { defaults, serialize } from "../../../../../packages/ink/validation/session.mjs";
import { legacyPage } from "./draft.mjs";

export const examples = {
  script: "签名",
  formula: "公式",
  angle: "折线",
  mark: "叠色",
  cut: "切口",
};
const get = id => document.getElementById(id);
export const originals = { copy1: "trial", copy2: "replay" };
const mark = (id, yes) => get(id).setAttribute("aria-pressed", String(yes));
const workbook = volume => (volume ? "ink-lab-practice/1" : "ink-lab-mathematics/1");

export function pagePacket(number, json, volume = false) {
  return JSON.stringify({ workbook: workbook(volume), number, ink: json });
}

export function openPacket(number, raw, volume = false) {
  if (raw === null) return serialize([], { ...defaults, width: 5 });
  const packet = JSON.parse(raw);
  if (
    packet.workbook !== workbook(volume) ||
    packet.number !== number ||
    typeof packet.ink !== "string"
  )
    throw Error("练习纸与批注页不匹配");
  return packet.ink;
}

export function createBook({
  editor,
  native,
  trial,
  volume = false,
  slot,
  selectSlot,
  createDraft,
  setDraft,
  flush,
  record,
  stop,
  refresh,
  failed,
}) {
  const world = get("world");
  const rasters = new Map();
  let busy = false,
    drag,
    example = null,
    last = 1;
  const number = () => editor.page?.number ?? 0;
  const sampleFile = id => (trial ? "fixture-sample-" : "sample-") + id;
  function storage(n) {
    if (n) return (volume ? "volume-" : trial ? "fixture" : "page") + n;
    if (example) return sampleFile(example);
    return trial ? "fixture" : slot();
  }
  async function render(n) {
    if (!rasters.has(n)) {
      const result = await surface("pdf", {
        number: n,
        pdf: volume ? __PRACTICE__ : __WORKSHEET__,
      });
      if (result.number !== n || result.width !== 960 || result.height !== 500)
        throw Error("PDF 裁切范围不符 " + result.width + "×" + result.height);
      const img = new Image();
      img.src = "data:image/png;base64," + result.png;
      await img.decode();
      if (img.naturalWidth !== 1920 || img.naturalHeight !== 1000)
        throw Error("PDF 渲染分辨率不符");
      if (rasters.size >= 2) rasters.delete(rasters.keys().next().value);
      rasters.set(n, img.src);
    }
    return rasters.get(n);
  }

  function update() {
    const page = editor.page;
    fitPage(world, page);
    mark("first", number() === 1);
    mark("second", number() === 2);
    mark("pdf", !!page);
    mark("board", !page && !example);
    mark("pan", !!page?.pan);
    get("zoom").textContent = (page?.zoom ?? 1) + "×";
    get("pan").disabled = page?.zoom === 1;
  }

  async function open(n, fresh = false, destination = slot(), sample = null) {
    if (!Number.isInteger(n) || n < 0 || n > (volume ? 100 : 2) || busy)
      throw Error("无效翻页请求");
    if (sample !== null && (n || !Object.hasOwn(examples, sample))) throw Error("无效的样例");
    if (number() === n && !fresh && destination === slot() && sample === example) return;
    busy = true;
    stop();
    native.suspended = editor.suspended = true;
    document.body.classList.add("switching");
    try {
      await native.update();
      const start = performance.now();
      while ((await surface("metrics")).pending) {
        if (performance.now() - start > 4000) throw Error("仍有笔迹等待确认");
        await painted();
      }
      await flush();
      const original = originals[destination];
      // 切换前队列仍属于上一个目标，按将要打开的目标读取，成功后再切换写入位置。
      const key = sample ? "sample-" + sample : n ? "page" + n : destination;
      const draft = createDraft?.(key);
      const stored = await draft?.open();
      let data = null;
      if (!stored && !fresh && !(draft && trial)) {
        if (sample) data = await record(sampleFile(sample));
        else if (n) data = await record(storage(n));
        else if (trial) data = await record("fixture");
        else {
          data = (await record(destination)) ?? (original ? await record(original) : null);
          if (original && data === null) throw Error("试写稿已不可用");
        }
      }
      const json = stored
        ? null
        : n
          ? openPacket(n, data, volume)
          : (data ?? serialize(sample ? preset(sample) : [], defaults));
      const src = n ? await render(n) : null;
      if (stored) editor.load(stored);
      else if (draft && data !== null) editor.load(legacyPage(json));
      else editor.reset(json);
      if (draft) setDraft(draft);
      example = sample;
      selectSlot(destination);
      editor.page = n ? { number: n, turn: 0, zoom: 1, panX: 0, panY: 0, pan: false } : null;
      if (n) last = n;
      get("sheet").classList.toggle("pdf", !!n);
      get("page").hidden = !n;
      if (n) get("page").src = src;
      get("samples").hidden = !!n;
      get("pdfTools").hidden = !n;
      get("grid").hidden = !!n;
      get("pin").hidden = !!n;
      get("card").hidden = !!n || !editor.card;
      get("restore").hidden = !!n || !!sample || get("restore").options.length === 1;
      get("folio").textContent = n
        ? String(n).padStart(2, "0") + "   /   PDF"
        : "01   /   WHITEBOARD";
      get("title").textContent = sample
        ? "样例 · " + examples[sample]
        : volume && n
          ? "百页练习纸"
          : ["自由书写", "曲线的切线", "相似三角形"][n];
      update();
      refresh();
      get("store").textContent = trial
        ? "隔离回放"
        : draft?.lowSpace
          ? "空间不足，请先清理"
          : draft?.recovered
            ? "已恢复待保存编辑"
            : stored || data
              ? "已从本机恢复"
              : n
                ? "空白批注"
                : sample
                  ? "样例 · 点白板返回"
                  : "空白画板";
    } finally {
      native.suspended = editor.suspended = false;
      document.body.classList.remove("switching");
      busy = false;
      await native.update();
    }
  }

  async function transform(turn, zoom, panX = 0, panY = 0, pan = false) {
    if (!editor.page || busy) return;
    stop();
    Object.assign(editor.page, { turn, zoom, panX, panY, pan });
    update();
    refresh();
    await native.update();
  }

  for (const [id, n] of [
    ["board", 0],
    ["first", 1],
    ["second", 2],
    ["pdf", -1],
  ]) {
    get(id).onclick = () => open(n === -1 ? last : n).catch(failed);
  }
  get("zoom").onclick = () => {
    const { turn, zoom } = editor.page;
    transform(turn, zoom === 1 ? 1.5 : zoom === 1.5 ? 2 : 1).catch(failed);
  };
  get("rotate").onclick = () =>
    transform((editor.page.turn + 3) % 4, editor.page.zoom).catch(failed);
  get("pan").onclick = () => {
    const { turn, zoom, panX, panY, pan } = editor.page;
    transform(turn, zoom, panX, panY, !pan).catch(failed);
  };
  const sheet = get("sheet");
  sheet.addEventListener("pointerdown", event => {
    if (!editor.page?.pan) return;
    sheet.setPointerCapture(event.pointerId);
    drag = {
      id: event.pointerId,
      x: event.clientX - editor.page.panX,
      y: event.clientY - editor.page.panY,
    };
  });
  sheet.addEventListener("pointermove", event => {
    if (!editor.page?.pan || event.pointerId !== drag?.id) return;
    editor.page.panX = event.clientX - drag.x;
    editor.page.panY = event.clientY - drag.y;
    fitPage(world, editor.page);
  });
  sheet.addEventListener("lostpointercapture", () => {
    drag = null;
  });
  new ResizeObserver(() => {
    if (editor.page) fitPage(world, editor.page);
  }).observe(sheet);
  function openExample(id, fresh = false) {
    return open(0, fresh, slot(), id === example && !fresh ? null : id);
  }
  return { open, openExample, example: () => example, transform, storage, number, update, volume };
}
