import {
  createStroke,
  createLasso,
  adjustSelection,
  naturalBrush,
  highlighterOpacity,
  usesContour,
  strokeGeometry,
} from "../../../../../packages/ink/src/index.mjs";
import {
  MarkerTiles,
  releaseLayer,
  eraseBounds,
  outsideInk,
  selectedBy,
  hitPoint,
  touchesStroke,
  cutMask,
} from "../../../../../packages/ink/src/canvas.mjs";
import { eraseSegments, projection } from "./viewport.mjs";
import { proposeJoin } from "./continuation.mjs";
import { DragPreview, SelectionGuide } from "./drag.mjs";
import { preset } from "../../../../../packages/ink/validation/fixtures.mjs";
import { drawPage, view } from "../../../../../packages/ink/validation/paper.mjs";
import {
  defaults,
  directionalMotion,
  restore,
  serialize,
  validateSamples,
} from "../../../../../packages/ink/validation/session.mjs";

export const eraseRadius = tool => (tool === "remove" ? 14 : 24);
const colors = ["#382f29", "#b44826", "#28745f", "#396595", "#a44363", "#f4b42c"];

const night = ["#f4ebd8", "#ff9270", "#7bcbb0", "#8ebfec", "#f093be", "#f6c84d"];

// 跨过笔迹的长线保留两个端点，离开再进入不连线。
function localCuts(stroke, points, radius, bounds) {
  const outside = outsideInk(stroke, radius, bounds);
  const local = ([x, y]) => {
    const point = [x - stroke.dx, y - stroke.dy];
    if (point.some(v => Math.abs(v) > 10000)) throw Error("擦除超出范围");
    return point;
  };
  if (points.length === 1) return [cutMask([local(points[0])], radius)];
  const runs = [];
  let run;
  for (let i = 1; i < points.length; i++) {
    const [x, y] = points[i];
    const [px, py] = points[i - 1];
    if (outside(points[i - 1], points[i])) {
      run = null;
      continue;
    }
    if (!run) {
      run = [local(points[i - 1])];
      runs.push(run);
    }
    if (x !== px || y !== py) run.push(local(points[i]));
  }
  return runs.map(run => cutMask(run, radius));
}

export class Editor {
  get suspended() {
    return this.busy || this.blocked;
  }
  set suspended(value) {
    this.busy = value;
  }

  get colors() {
    return this.dark && !this.page ? night : colors;
  }

  constructor(canvas, engine, codec) {
    this.canvas = canvas;
    this.presented = null;
    canvas.addEventListener("contextlost", () => {
      this.releaseCaches(false);
      this.presented = null;
    });
    canvas.addEventListener("contextrestored", () => {
      this.presented = null;
      this.paint();
    });
    this.engine = engine;
    this.filter = engine.filter;
    this.codec = codec;
    this.layer = document.createElement("canvas");
    this.idleTiles = [];
    this.hit = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    this.encoded = new WeakMap();
    this.selected = new Set();
    this.tool = "pen";
    this.radii = { erase: eraseRadius("erase"), remove: eraseRadius("remove") };
    this.natural = false;
    this.penOnly = false;
    this.color = 0;
    this.reset(null);
  }

  brushFor(tool) {
    // 等宽短横和折钩在旧滤波下明显缩短。只为新笔选取参数，旧笔按原参数重放。
    if (tool === "mono" && this.config.mode === defaults.mode)
      return { ...this.config, ...directionalMotion };
    return this.natural && tool === "pen"
      ? naturalBrush(this.config.width, this.config.response)
      : this.config;
  }

  // 抬笔后按本笔数据决定是否沿用原始位置。重开时直接使用已记下的逐笔参数。
  completedBrush(rows, source, tool, brush = this.brushFor(tool), filtered) {
    const result = this.engine.completedBrush(rows, tool, brush, source === "笔", filtered);
    return result !== brush && tool === "mono" ? { ...result, response: 0 } : result;
  }

  reset(json) {
    const data =
      json === null
        ? { strokes: preset("script"), config: { ...defaults } }
        : restore(json, { mixed: true });
    this.load(data);
  }

  load(data) {
    if (this.strokes) this.releaseCaches(false);
    this.presented = null;
    this.target = (this.target ?? 0) + 1;
    this.config = { ...data.config, curve: data.config.curve ?? 1 };
    this.strokes = data.strokes;
    for (const stroke of this.strokes) stroke.brush ??= { ...this.config };
    this.past = [];
    this.future = [];
    this.hidden = null;
    this.clearJoin();
    this.selected.clear();
    this.selectionAction = "replace";
  }

  clearJoin() {
    this.previousContact = null;
    this.joinOffer = null;
  }

  join() {
    if (this.suspended || !this.joinOffer) return false;
    const { index, first, second, link } = this.joinOffer;
    if (this.strokes[index] !== first || this.strokes[index + 1] !== second) return false;
    return this.replace(this.strokes.concat(link));
  }

  save() {
    return serialize(this.strokes, this.config, this.encoded);
  }

  releaseMarker() {
    for (const tile of this.idleTiles) tile.width = 0;
    this.idleTiles.length = 0;
    this.endMarkerPreview();
    this.engine.releasePreview();
    this.markerWarm = false;
    if (this.markerBase) {
      this.markerBase.width = 0;
      this.markerBase = null;
    }
  }

  releaseCaches(restore = true) {
    this.endDrag();
    if (restore) this.restoreMarker();
    else {
      this.tiles?.clear(false);
      this.tiles = null;
      this.markerArea = null;
    }
    this.releaseMarker();
    releaseLayer(this.layer);
    for (const stroke of this.strokes) stroke.cache?.clear();
  }

  endMarkerPreview() {
    this.markerSession?.close();
    this.markerSession = null;
  }

  previewHighlighter(rows, offset) {
    if (!offset) {
      this.endMarkerPreview();
      this.markerSession = this.engine.beginStroke("high", this.config);
    }
    const delta = this.markerSession.append(rows);
    if (!delta) return;
    this.extendMarker(
      offset,
      delta.rows.subarray(delta.start),
      this.colors[this.color],
      highlighterOpacity
    );
  }

  extendMarker(offset, rows, color, alpha) {
    if (this.backdrop === "frozen") this.finishPage();
    if (offset === 0) {
      this.restoreMarker();
      this.tiles = new MarkerTiles(
        this.canvas,
        view(this.canvas),
        color,
        alpha,
        this.backdrop ?? "aligned",
        this.idleTiles
      );
    }
    if (!this.tiles) throw Error("没有对应的暂画批次");
    return this.tiles.append(offset, rows);
  }

  restoreMarker() {
    if (this.tiles) {
      this.tiles.clear();
      this.tiles = null;
    }
    if (!this.markerArea) return;
    const [x, y, w, h] = this.markerArea;
    const ctx = this.canvas.getContext("2d");
    ctx.save();
    ctx.resetTransform();
    ctx.clearRect(x, y, w, h);
    ctx.drawImage(this.markerBase, 0, 0, w, h, x, y, w, h);
    ctx.restore();
    this.markerArea = null;
  }

  // 荧光笔的暂画和落定在同一画布合成。每帧先恢复上一段覆盖的原图。
  previewMarker(rows) {
    this.previewStroke(createStroke(rows, "high", this.color, 1, "合成"));
  }

  // 只复原前一帧的活动笔区域。底稿与既有笔迹不随新采样整页重画。
  previewStroke(stroke) {
    this.finishPage();
    this.restoreMarker();
    drawPage(this.canvas, this.layer, this.filter, this.config, [stroke], {
      append: true,
      colors: this.colors,
      selected: this.selected,
      time: Infinity,
      beforeComposite: area => {
        const [x, y, w, h] = area;
        const base = (this.markerBase ??= document.createElement("canvas"));
        if (w > base.width) base.width = Math.ceil(w / 128) * 128;
        if (h > base.height) base.height = Math.ceil(h / 128) * 128;
        const ctx = base.getContext("2d");
        ctx.clearRect(0, 0, w, h);
        ctx.drawImage(this.canvas, x, y, w, h, 0, 0, w, h);
        this.markerArea = area;
      },
    });
  }

  finishPage() {
    if (this.drag && this.drag.opening !== null && this.drag.matches(this))
      this.drag.finishPage(this);
  }

  endDrag() {
    if (
      this.drag &&
      (this.drag.opening !== null || this.drag.dx || this.drag.dy || this.drag.refining)
    )
      this.presented = null;
    this.drag?.dispose();
    this.drag = null;
    this.guide?.root.remove();
    this.guide = null;
  }

  paint(time = Infinity, extra = {}) {
    const { strokes = this.strokes, ...display } = extra;
    const resting = time === Infinity && !Object.keys(extra).length;
    const lasso = this.tool === "lasso" && resting;
    const stable = resting && (lasso || !this.selected.size);
    const { clientWidth, clientHeight } = this.canvas;
    const size = [clientWidth, clientHeight, devicePixelRatio].join("/");
    const prior = this.presented;
    const compatible =
      stable &&
      prior &&
      prior.target === this.target &&
      prior.size === size &&
      prior.palette === this.colors;
    if (this.tiles && this.tool === "high" && compatible && strokes === prior.strokes) return;
    this.restoreMarker();
    if (this.tool !== "high" && (this.markerSession || this.idleTiles.length || this.markerWarm))
      this.releaseMarker();
    if (this.drag && (!stable || !this.drag.matches(this))) this.endDrag();
    if (!lasso && this.guide) {
      this.drag?.draw(this, 0, 0);
      this.drag?.finish(this);
      this.endDrag();
    }
    const ready = compatible && this.presented && prior.strokes === strokes;
    const append =
      compatible &&
      this.presented &&
      strokes.length === prior.strokes.length + 1 &&
      prior.strokes.every((s, i) => s === strokes[i]);
    // 需要整页绘制的密集自然笔可直接复用同一张缓存。追加新笔仍只处理最后一笔。
    if (!ready) {
      this.presented = null;
      const dense =
        stable &&
        !append &&
        strokes.length >= 128 &&
        strokes.some(s => usesContour(s.brush?.mode, s.tool));
      if (dense) {
        const opening = !lasso && (!prior?.strokes.length || prior.target !== this.target);
        this.drag ??= new DragPreview(this, opening);
        this.drag.open(this);
        this.bounds = this.drag.bounds;
      } else {
        this.bounds = drawPage(
          this.canvas,
          this.layer,
          this.filter,
          this.config,
          append ? strokes.slice(-1) : strokes,
          {
            append,
            colors: this.colors,
            selected: lasso ? new Set() : this.selected,
            time,
            ...display,
          }
        );
      }
      if (stable) this.presented = { size, strokes, palette: this.colors, target: this.target };
    }
    if (lasso) {
      this.finishPage();
      this.guide ??= new SelectionGuide(this.canvas);
      this.guide.resize(this.canvas);
      if (!this.drag) {
        this.drag = new DragPreview(this);
        this.drag.schedule(this);
      }
      this.drag.draw(this, 0, 0);
      if (this.drag.selected !== this.selected) this.drag.finish(this);
      this.drag.select(this.selected);
      this.bounds = this.drag.bounds;
      this.guide.show(this.bounds);
    }
  }

  // 历史只需要原样本。移动和切口编辑会与当前笔共享几何，不能误清仍在用的缓存。
  retireGeometry(next) {
    if (next.length === this.strokes.length + 1 && this.strokes.every((s, i) => s === next[i]))
      return;
    const active = new Set(next.map(stroke => stroke.cache));
    for (const stroke of this.strokes) {
      if (stroke.cache && !active.has(stroke.cache)) stroke.cache.clear();
    }
  }

  replace(strokes, movement) {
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
    const reuse =
      movement &&
      this.drag?.matches(this) &&
      this.drag.selected === this.selected &&
      this.presented?.strokes === this.strokes;
    if (!reuse) {
      this.endDrag();
      this.retireGeometry(strokes);
    }
    this.past.push(this.strokes);
    this.clearJoin();
    if (this.past.length > 30) this.past.shift();
    this.future = [];
    for (const stroke of strokes) stroke.brush ??= { ...this.config };
    this.strokes = strokes;
    this.selected = movement?.selected ?? new Set();
    this.selectionAction = "replace";
    if (reuse) {
      // 原笔已进入历史。缓存失败只使下一次绘制回到完整路径，不能拦住保存。
      try {
        this.drag.commit(this, movement.dx, movement.dy);
        this.presented.strokes = strokes;
      } catch {
        this.presented = null;
        this.endDrag();
      }
    }
    return true;
  }

  history(redo) {
    const from = redo ? this.future : this.past;
    if (!from.length) return false;
    this.endDrag();
    this.clearJoin();
    (redo ? this.past : this.future).push(this.strokes);
    this.retireGeometry(from.at(-1));
    this.strokes = from.pop();
    this.selected.clear();
    this.selectionAction = "replace";
    return true;
  }

  operation(x, y) {
    const [left, top, right, bottom] = this.bounds;
    return this.tool === "lasso" &&
      this.selectionAction === "replace" &&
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

  editSelection(change) {
    const selected = new Set();
    let changed = false;
    const strokes = this.strokes.map(stroke => {
      if (!this.selected.has(stroke)) return stroke;
      let next = stroke;
      if (change === "restore") {
        if (stroke.cuts.length) next = { ...stroke, cuts: [] };
      } else if (change.color !== undefined && change.color !== stroke.color) {
        next = { ...stroke, color: change.color };
      } else if (change.width !== undefined && change.width !== stroke.brush.width) {
        next = { ...stroke, brush: { ...stroke.brush, width: change.width } };
      }
      selected.add(next);
      changed ||= next !== stroke;
      return next;
    });
    if (!changed) return false;
    this.replace(strokes);
    this.selected = selected;
    return true;
  }

  previewErase(points, tool, radius = this.radii[tool]) {
    const mask = cutMask(points, radius);
    const region = eraseBounds(points, radius);
    const viewport = view(this.canvas);
    const hit = stroke =>
      touchesStroke(
        stroke,
        mask,
        this.filter,
        this.config,
        this.canvas,
        this.hit,
        region,
        viewport
      );
    if (tool === "erase") {
      // 重复抠除同一片透明边缘会使预览变白，抬笔重绘时又恢复。
      if (!this.strokes.some(hit)) return;
      this.presented = null;
      const { ratio, scale, x, y } = view(this.canvas);
      const ctx = this.canvas.getContext("2d");
      ctx.save();
      ctx.setTransform(ratio * scale, 0, 0, ratio * scale, x * ratio, y * ratio);
      ctx.globalCompositeOperation = "destination-out";
      ctx.fill(mask.shape);
      ctx.restore();
    } else {
      if (!this.hidden) this.hidden = new Set();
      let changed = false;
      for (const stroke of this.strokes) {
        if (!this.hidden.has(stroke) && hit(stroke)) {
          this.hidden.add(stroke);
          changed = true;
        }
      }
      if (changed) this.paint(Infinity, { strokes: this.strokes.filter(s => !this.hidden.has(s)) });
    }
  }

  gesture(
    rows,
    source,
    tool,
    {
      preview = false,
      color = this.color,
      brush = this.brushFor(tool),
      contact,
      frame = contact?.frame,
      radius = contact?.radius ?? this.radii[tool],
      continuous = false,
    } = {}
  ) {
    this.finishPage();
    if (!preview) validateSamples(rows);
    else if (!rows.length || rows.length % 4) throw Error("空笔或采样批次不完整");
    if (tool === "move") {
      const dx = rows.at(-4) - rows[0],
        dy = rows.at(-3) - rows[1];
      if (!this.selected.size) return false;
      if (preview) {
        if (!this.drag?.matches(this) || this.drag.selected !== this.selected) this.paint();
        this.drag ??= new DragPreview(this);
        this.drag.draw(this, dx, dy);
        this.guide?.show(this.drag.bounds, dx, dy);
        return;
      }
      if (!dx && !dy) return false;
      const moved = this.move(dx, dy);
      const selected = new Set(moved.filter((_, i) => this.selected.has(this.strokes[i])));
      return this.replace(moved, { dx, dy, selected });
    }
    if (["pen", "high", "mono"].includes(tool)) {
      const stroke = createStroke(rows, tool, color, 1, source);
      stroke.brush = { ...brush };
      if (preview) return this.previewStroke(stroke);
      const next = this.strokes.concat(stroke);
      if (!contact || source !== "笔" || tool !== "pen") return this.replace(next);
      const previous = this.previousContact;
      const current = { ...contact, stroke };
      const link = proposeJoin(previous, current, this.filter);
      const offer = link
        ? { link, index: this.strokes.length - 1, first: previous.stroke, second: stroke }
        : this.joinOffer;
      this.replace(next);
      this.previousContact = current;
      this.joinOffer = offer;
      return true;
    }
    const points = [];
    for (let i = 0; i < rows.length; i += 4) points.push([rows[i], rows[i + 1]]);
    if (tool === "lasso") {
      if (preview) {
        this.guide ??= new SelectionGuide(this.canvas);
        this.guide.append(points, continuous);
        return;
      }
      const [x, y] = points[0];
      const slack = 3 * (frame?.unit ?? 1);
      let hits;
      if (points.every(([u, v]) => Math.hypot(u - x, v - y) <= slack)) {
        const top = this.strokes.findLast(stroke =>
          hitPoint(stroke, x, y, this.filter, this.config, this.hit)
        );
        hits = top ? [top] : [];
      } else {
        const shape = createLasso(points);
        this.hit.resetTransform();
        hits = this.strokes.filter(s => selectedBy(s, shape, this.filter, this.config, this.hit));
      }
      this.selected = adjustSelection(this.selected, hits, this.selectionAction);
      this.selectionAction = "replace";
      return false;
    }
    if (tool !== "erase" && tool !== "remove") throw Error("未知工具");
    // 采样与裁切使用同一视口，抬笔后发生的缩放不能把板外两段重新接起来。
    const segments = eraseSegments(frame ?? projection(this), points);
    if (preview) {
      for (const segment of segments) this.previewErase(segment, tool, radius);
      return;
    }
    this.hidden = null;
    let next = this.strokes;
    for (const segment of segments) next = this.erase(next, segment, tool, radius);
    return next !== this.strokes && this.replace(next);
  }

  erase(strokes, points, tool, radius = this.radii[tool]) {
    const region = eraseBounds(points, radius);
    const mask = cutMask(points, radius);
    let changed = false;
    const next = [];
    const viewport = view(this.canvas);
    for (const stroke of strokes) {
      if (
        !touchesStroke(
          stroke,
          mask,
          this.filter,
          this.config,
          this.canvas,
          this.hit,
          region,
          viewport
        )
      ) {
        next.push(stroke);
        continue;
      }
      changed = true;
      if (tool === "erase") {
        const { bounds } = strokeGeometry(stroke, this.filter, this.config);
        const cuts = localCuts(stroke, points, radius, bounds);
        const updated = { ...stroke, cuts: stroke.cuts.concat(cuts) };
        if (
          touchesStroke(
            updated,
            null,
            this.filter,
            this.config,
            this.canvas,
            this.hit,
            undefined,
            viewport
          )
        )
          next.push(updated);
      }
    }
    return changed ? next : strokes;
  }
}
