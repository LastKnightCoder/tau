import { makeStroke, preset } from "../../../../../packages/ink/validation/fixtures.mjs";
import {
  drawPage,
  eraser,
  eraseBounds,
  view,
  line,
  selectedBy,
  touchesStroke,
} from "../../../../../packages/ink/validation/paper.mjs";
import {
  cutMask,
  defaults,
  restore,
  serialize,
} from "../../../../../packages/ink/validation/session.mjs";

export const eraseRadius = tool => (tool === "remove" ? 14 : 24);
const colors = ["#382f29", "#b44826", "#28745f", "#396595", "#a44363", "#f4b42c"];

const night = ["#f4ebd8", "#ff9270", "#7bcbb0", "#8ebfec", "#f093be", "#f6c84d"];

export class Editor {
  get colors() {
    return this.dark && !this.page ? night : colors;
  }

  constructor(canvas, filter) {
    this.canvas = canvas;
    this.presented = null;
    canvas.addEventListener("contextlost", () => {
      this.presented = null;
    });
    canvas.addEventListener("contextrestored", () => {
      this.presented = null;
      this.paint();
    });
    this.filter = filter;
    this.layer = document.createElement("canvas");
    this.hit = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    this.encoded = new WeakMap();
    this.selected = new Set();
    this.tool = "pen";
    this.color = 0;
    this.reset(null);
  }

  reset(json) {
    const data =
      json === null
        ? { strokes: preset("script"), config: { ...defaults } }
        : restore(json, { mixed: true });
    this.target = (this.target ?? 0) + 1;
    this.config = { ...data.config, curve: data.config.curve ?? 1 };
    this.strokes = data.strokes;
    for (const stroke of this.strokes) stroke.brush ??= { ...this.config };
    this.past = [];
    this.future = [];
    this.selected.clear();
  }

  save() {
    return serialize(this.strokes, this.config, this.encoded);
  }

  paint(time = Infinity, extra = {}) {
    const { strokes = this.strokes, ...display } = extra;
    // 只在已呈现的不可变前缀后追加。手势草稿、缩放、选择框与剪切都需完整重画。
    const stable = time === Infinity && !this.selected.size && !Object.keys(extra).length;
    const { clientWidth, clientHeight } = this.canvas;
    const size = [clientWidth, clientHeight, devicePixelRatio].join("/");
    const prior = this.presented;
    const append =
      stable &&
      prior &&
      prior.target === this.target &&
      prior.size === size &&
      prior.palette === this.colors &&
      strokes.length === prior.strokes.length + 1 &&
      prior.strokes.every((s, i) => s === strokes[i]);
    this.presented = null;
    this.bounds = drawPage(
      this.canvas,
      this.layer,
      this.filter,
      this.config,
      append ? strokes.slice(-1) : strokes,
      {
        append,
        colors: this.colors,
        selected: this.selected,
        time,
        ...display,
      }
    );
    if (stable) this.presented = { size, strokes, palette: this.colors, target: this.target };
  }

  replace(strokes) {
    if (
      strokes.length > 1000 ||
      strokes.reduce(
        (count, s) => count + s.rows.length / 4 + s.cuts.reduce((n, c) => n + c.points.length, 0),
        0
      ) > 200000
    )
      throw Error("超过实验容量，未修改原稿");
    if (strokes.some(s => Math.abs(s.dx) > 10000 || Math.abs(s.dy) > 10000))
      throw Error("移动超出范围");
    this.past.push(this.strokes);
    if (this.past.length > 30) this.past.shift();
    this.future = [];
    for (const stroke of strokes) stroke.brush ??= { ...this.config };
    this.strokes = strokes;
    this.selected.clear();
    return true;
  }

  history(redo) {
    const from = redo ? this.future : this.past;
    if (!from.length) return false;
    (redo ? this.past : this.future).push(this.strokes);
    this.strokes = from.pop();
    this.selected.clear();
    return true;
  }

  operation(x, y) {
    const [left, top, right, bottom] = this.bounds;
    return this.tool === "lasso" &&
      this.selected.size &&
      x >= left - 15 &&
      x <= right + 15 &&
      y >= top - 15 &&
      y <= bottom + 15
      ? "move"
      : this.tool;
  }

  move(dx, dy) {
    return this.strokes.map(s =>
      this.selected.has(s) ? { ...s, dx: s.dx + dx, dy: s.dy + dy } : s
    );
  }

  previewErase(points, tool) {
    this.presented = null;
    const radius = eraseRadius(tool);
    const shape = eraser(points, radius);
    if (tool === "erase") {
      const { ratio, scale, x, y } = view(this.canvas);
      const ctx = this.canvas.getContext("2d");
      ctx.save();
      ctx.setTransform(ratio * scale, 0, 0, ratio * scale, x * ratio, y * ratio);
      ctx.globalCompositeOperation = "destination-out";
      ctx.fill(shape);
      ctx.restore();
    } else {
      const region = eraseBounds(points, radius);
      if (!this.hidden) this.hidden = new Set();
      let changed = false;
      for (const stroke of this.strokes) {
        if (
          !this.hidden.has(stroke) &&
          touchesStroke(stroke, shape, this.filter, this.config, this.canvas, this.hit, region)
        ) {
          this.hidden.add(stroke);
          changed = true;
        }
      }
      if (changed) this.paint(Infinity, { strokes: this.strokes.filter(s => !this.hidden.has(s)) });
    }
  }

  gesture(rows, source, tool, preview = false, color = this.color, brush = this.config) {
    if (!rows.length || rows.length % 4) throw Error("空笔或采样批次不完整");
    if (tool === "move") {
      const dx = rows.at(-4) - rows[0],
        dy = rows.at(-3) - rows[1];
      if (!this.selected.size || (!dx && !dy)) return false;
      const moved = this.move(dx, dy);
      if (preview) return this.paint(Infinity, { strokes: moved });
      return this.replace(moved);
    }
    if (["pen", "high", "mono"].includes(tool)) {
      const stroke = makeStroke(rows, tool, color, 1, source);
      stroke.brush = { ...brush };
      const next = this.strokes.concat(stroke);
      if (preview) return this.paint(Infinity, { strokes: next });
      return this.replace(next);
    }
    const points = [];
    for (let i = 0; i < rows.length; i += 4) points.push([rows[i], rows[i + 1]]);
    if (tool === "lasso") {
      if (preview) return this.paint(Infinity, { lasso: points });
      const shape = line(points);
      this.hit.resetTransform();
      this.selected = new Set(
        this.strokes.filter(s => selectedBy(s, shape, this.filter, this.config, this.hit))
      );
      return false;
    }
    if (tool !== "erase" && tool !== "remove") throw Error("未知工具");
    if (preview) return this.previewErase(points, tool);
    this.hidden = null;
    const radius = eraseRadius(tool);
    const region = eraseBounds(points, radius);
    const mask = eraser(points, radius);

    const next = [];
    let changed = false;
    for (const stroke of this.strokes) {
      if (!touchesStroke(stroke, mask, this.filter, this.config, this.canvas, this.hit, region)) {
        next.push(stroke);
        continue;
      }
      changed = true;
      if (tool === "erase") {
        const local = points.map(([x, y]) => [x - stroke.dx, y - stroke.dy]);
        if (local.some(pt => pt.some(v => Math.abs(v) > 10000))) throw Error("擦除超出范围");
        const updated = { ...stroke, cuts: stroke.cuts.concat(cutMask(local, radius)) };
        if (touchesStroke(updated, null, this.filter, this.config, this.canvas, this.hit))
          next.push(updated);
      }
    }
    return changed && this.replace(next);
  }
}
