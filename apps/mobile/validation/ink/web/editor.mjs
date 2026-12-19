import { makeStroke, preset } from "../../../../../packages/ink/validation/fixtures.mjs";
import {
  drawPage,
  eraser,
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

export const colors = ["#382f29", "#b44826", "#28745f", "#396595", "#a44363", "#f4b42c"];

export class Editor {
  constructor(canvas, filter) {
    this.canvas = canvas;
    this.filter = filter;
    this.layer = document.createElement("canvas");
    this.hit = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    this.selected = new Set();
    this.tool = "pen";
    this.color = 0;
    this.reset(null);
  }

  reset(json) {
    const data =
      json === null ? { strokes: preset("script"), config: { ...defaults } } : restore(json);
    this.strokes = data.strokes;
    this.config = data.config;
    this.past = [];
    this.future = [];
    this.selected.clear();
  }

  save() {
    return serialize(this.strokes, this.config);
  }

  paint(time = Infinity, extra = {}) {
    const { strokes = this.strokes, ...display } = extra;
    this.bounds = drawPage(this.canvas, this.layer, this.filter, this.config, strokes, {
      colors,
      selected: this.selected,
      time,
      ...display,
    });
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

  gesture(rows, source, tool, preview = false) {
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
      const stroke = makeStroke(rows, tool, this.color, 1, source);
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
    const radius = tool === "remove" ? 9 : 24;
    const mask = eraser(points, radius);
    if (preview) return this.paint(Infinity, { rubber: mask });
    const next = [];
    let changed = false;
    for (const stroke of this.strokes) {
      if (!touchesStroke(stroke, mask, this.filter, this.config, this.canvas, this.hit)) {
        next.push(stroke);
        continue;
      }
      changed = true;
      if (tool === "erase") {
        const local = points.map(([x, y]) => [x - stroke.dx, y - stroke.dy]);
        if (local.some(pt => pt.some(v => Math.abs(v) > 10000))) throw Error("擦除超出范围");
        next.push({ ...stroke, cuts: stroke.cuts.concat(cutMask(local, radius)) });
      }
    }
    return changed && this.replace(next);
  }
}
