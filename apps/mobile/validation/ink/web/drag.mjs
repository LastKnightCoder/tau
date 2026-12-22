import {
  fillInk,
  paintStroke,
  sampleLayer,
  samplingFactor,
  strokeGeometry,
  sweptOutline,
  view,
} from "../../../../../packages/ink/validation/paper.mjs";

// 只在画板上方绘制辅助线，结束圈选不必擦掉底下的墨迹再重画。
export class SelectionGuide {
  constructor(canvas) {
    const svg = name => document.createElementNS("http://www.w3.org/2000/svg", name);
    this.root = svg("svg");
    this.root.style.cssText =
      "position:absolute;inset:0;width:100%;height:100%;pointer-events:none";
    this.root.setAttribute("aria-hidden", "true");
    this.root.setAttribute("viewBox", "0 0 960 500");
    this.root.setAttribute("fill", "none");
    this.root.setAttribute("stroke", "#a74926");
    this.path = svg("polyline");
    this.box = svg("rect");
    this.root.append(this.path, this.box);
    canvas.after(this.root);
    this.resize(canvas);
  }

  resize(canvas) {
    const { scale } = view(canvas);
    this.root.setAttribute("stroke-width", 1.4 / scale);
    this.root.setAttribute("stroke-dasharray", 5 / scale + " " + 4 / scale);
  }

  append(points, continuous) {
    if (!continuous) this.path.points.clear();
    for (let i = continuous && this.path.points.numberOfItems ? 1 : 0; i < points.length; i++) {
      const point = this.root.createSVGPoint();
      [point.x, point.y] = points[i];
      this.path.points.appendItem(point);
    }
  }

  show([x, y, right, bottom], dx = 0, dy = 0) {
    this.path.points.clear();
    if (!Number.isFinite(x)) {
      this.box.removeAttribute("width");
      return;
    }
    this.box.setAttribute("x", x - 8 + dx);
    this.box.setAttribute("y", y - 8 + dy);
    this.box.setAttribute("width", right - x + 16);
    this.box.setAttribute("height", bottom - y + 16);
  }
}

// 把同一倍率的小笔迹成批画入临时画布，再读回各自的区域。每次最多使用一百万个采样像素。
function rasterize(layer, dest, entries, k, factor) {
  const side = 1024 / factor;
  const ctx = layer.getContext("2d");
  if (layer.width !== 1024) layer.width = 1024;
  if (layer.height !== 1024) layer.height = 1024;
  let start = 0;
  while (start < entries.length) {
    let x = 0,
      y = 0,
      height = 0,
      end = start;
    ctx.resetTransform();
    ctx.clearRect(0, 0, layer.width, layer.height);
    for (; end < entries.length; end++) {
      const entry = entries[end];
      const { w, h, u, v, left, top, geometry, style } = entry;
      if (x + w > side) {
        x = 0;
        y += height;
        height = 0;
      }
      if (y + h > side) break;
      entry.sx = x;
      entry.sy = y;
      ctx.save();
      ctx.setTransform(
        k * factor,
        0,
        0,
        k * factor,
        (u - left + x) * factor,
        (v - top + y) * factor
      );
      if (style.cuts.length) {
        ctx.beginPath();
        ctx.rect((left - u) / k, (top - v) / k, w / k, h / k);
        ctx.clip();
      }
      fillInk(ctx, sweptOutline(geometry.rows), style.color, style.cuts);
      ctx.restore();
      x += w;
      height = Math.max(height, h);
    }
    const src = sampleLayer(layer, side, y + height, factor);
    const scale = Math.min(2, factor);
    for (let i = start; i < end; i++) {
      const {
        slot: [a, b],
        sx,
        sy,
        w,
        h,
      } = entries[i];
      // 只合并源、目标都在同一行且紧邻的格子。行高以内的空白不属于其他笔。
      let width = w,
        height = h;
      while (i + 1 < end) {
        const next = entries[i + 1];
        if (
          next.sy !== sy ||
          next.sx !== sx + width ||
          next.slot[1] !== b ||
          next.slot[0] !== a + width
        )
          break;
        width += next.w;
        height = Math.max(height, next.h);
        i++;
      }
      dest.clearRect(a, b, width, height);
      dest.drawImage(
        src,
        sx * scale,
        sy * scale,
        width * scale,
        height * scale,
        a,
        b,
        width,
        height
      );
    }
    start = end;
  }
}

// 打开密集页和进入套索时共用逐笔缓存。按原顺序合成，避免把下层的选区提到其他笔迹上方。
export class DragPreview {
  dx = 0;
  dy = 0;
  frame = 0;
  opening = null;
  batchSize = 96;

  constructor(editor, progressive = false) {
    const { canvas, strokes, selected, colors } = editor;
    const { x: offsetX, y: offsetY, scale, ratio } = view(canvas);
    this.strokes = strokes;
    this.colors = colors;
    this.layout = [canvas.clientWidth, canvas.clientHeight, devicePixelRatio];
    this.visible = [];
    this.x = offsetX * ratio;
    this.y = offsetY * ratio;
    this.k = scale * ratio;
    this.entries = [];
    this.packing = { x: 0, y: 0, row: 0 };
    this.prepare(editor, progressive ? this.batchEnd(0) : strokes.length);
    this.select(selected);
    this.atlas = document.createElement("canvas");
    this.atlas.width = Math.min(2048, Math.max(512, canvas.width));
    // 用首批面积估算，装不下的笔保留矢量回退，避免为了分配缓存先算完整页。
    const pixels = this.entries.reduce((sum, { w, h }) => sum + w * h, 0);
    this.atlas.height = Math.min(
      1024,
      Math.max(
        64,
        Math.ceil(
          (pixels * 1.5 * strokes.length) / Math.max(1, this.entries.length) / this.atlas.width
        )
      )
    );
    this.buffer = this.atlas.getContext("2d");
    this.atlas.addEventListener("contextlost", () => {
      this.buffer = null;
    });
    this.pack(0);
  }

  batchEnd(start) {
    let points = 0,
      end = start;
    while (
      end < this.strokes.length &&
      points < 32 * this.batchSize &&
      end - start < this.batchSize
    ) {
      points += this.strokes[end++].rows.length / 4;
    }
    return end;
  }

  prepare({ filter, config, colors }, end) {
    const start = this.entries.length;
    for (let i = start; i < end; i++) {
      const stroke = this.strokes[i];
      const geometry = strokeGeometry(stroke, filter, config);
      const [x0, y0, x1, y1] = geometry.bounds;
      const u = this.x + stroke.dx * this.k;
      const v = this.y + stroke.dy * this.k;
      const left = Math.floor(u + x0 * this.k) - 2;
      const top = Math.floor(v + y0 * this.k) - 2;
      const w = Math.ceil((x1 - x0) * this.k) + 5;
      const h = Math.ceil((y1 - y0) * this.k) + 5;
      const style = {
        color: colors[stroke.color],
        high: stroke.tool === "high",
        cuts: stroke.cuts,
        refine: geometry.rows !== geometry.samples,
        detailed: geometry.detailed,
      };
      const factor = style.refine ? samplingFactor(this.k, w, h, style.detailed) : 1;
      this.entries.push({ geometry, style, factor, u, v, left, top, w, h });
    }
    if (this.atlas) this.pack(start);
  }

  pack(start) {
    let { x, y, row } = this.packing;
    for (let i = start; i < this.entries.length; i++) {
      const entry = this.entries[i];
      const { w, h, style, factor } = entry;
      if (style.high || Math.max(w, h) * factor > 1024 || w > this.atlas.width) continue;
      if (x + w > this.atlas.width) {
        x = 0;
        y += row;
        row = 0;
      }
      if (y + h > this.atlas.height) continue;
      entry.slot = [x, y];
      entry.dirty = true;
      x += w;
      row = Math.max(row, h);
    }
    this.packing = { x, y, row };
  }

  // 首批直接出墨，后续只追加尚未画出的笔。编辑发生时必须先补齐底稿。
  open(editor) {
    let previous = performance.now();
    const next = () => {
      if (editor.drag !== this) return;
      if (!this.matches(editor)) {
        editor.endDrag();
        editor.paint();
        return;
      }
      const now = performance.now();
      const gap = now - previous;
      previous = now;
      if (gap < 20) this.batchSize = Math.min(192, this.batchSize + 32);
      else if (gap > 35) this.batchSize = Math.max(64, this.batchSize - 32);
      this.appendPage(editor, this.batchEnd(this.entries.length));
      this.opening = this.entries.length < this.strokes.length ? requestAnimationFrame(next) : null;
    };
    this.draw(editor, 0, 0, "page");
    if (this.entries.length < this.strokes.length) this.opening = requestAnimationFrame(next);
  }

  finishPage(editor) {
    if (this.opening === null) return;
    cancelAnimationFrame(this.opening);
    this.opening = null;
    this.appendPage(editor, this.strokes.length);
  }

  appendPage(editor, end) {
    const from = this.entries.length;
    this.prepare(editor, end);
    const draw = () => this.draw(editor, 0, 0, "page", from);
    if (editor.tiles) editor.tiles.underlay(draw);
    else draw();
  }

  select(selected) {
    if (this.selected === selected && this.count === selected.size) return;
    this.selected = selected;
    this.count = selected.size;
    const bounds = [Infinity, Infinity, -Infinity, -Infinity];
    this.entries.forEach((entry, i) => {
      const stroke = this.strokes[i];
      entry.moving = selected.has(stroke);
      if (!entry.moving) return;
      const [x, y, right, bottom] = entry.geometry.bounds;
      bounds[0] = Math.min(bounds[0], x + stroke.dx);
      bounds[1] = Math.min(bounds[1], y + stroke.dy);
      bounds[2] = Math.max(bounds[2], right + stroke.dx);
      bounds[3] = Math.max(bounds[3], bottom + stroke.dy);
    });
    this.bounds = bounds;
  }

  matches({ canvas, strokes, colors }) {
    const [w, h, ratio] = this.layout;
    return (
      this.strokes === strokes &&
      this.colors === colors &&
      canvas.clientWidth === w &&
      canvas.clientHeight === h &&
      ratio === devicePixelRatio
    );
  }

  dispose() {
    if (this.opening !== null) cancelAnimationFrame(this.opening);
    cancelAnimationFrame(this.frame);
    this.atlas.width = this.atlas.height = 0;
  }

  raster(layer, entries) {
    if (!this.buffer) return;
    const groups = new Map();
    for (const entry of entries) {
      if (!entry.dirty) continue;
      if (!groups.has(entry.factor)) groups.set(entry.factor, []);
      groups.get(entry.factor).push(entry);
    }
    for (const [factor, group] of groups) {
      rasterize(layer, this.buffer, group, this.k, factor);
      for (const entry of group) entry.dirty = false;
    }
  }

  schedule(editor) {
    cancelAnimationFrame(this.frame);
    const pending = this.entries.filter(e => e.dirty);
    if (!pending.length && !this.refining) return;
    const work = () => {
      if (!this.matches(editor)) return;
      // 高倍率和长笔限制本帧采样量，短笔优先在落笔圈选期间准备完。
      let pixels = 0,
        count = 0;
      for (const entry of pending) {
        pixels += entry.w * entry.h * entry.factor ** 2;
        if (count && (pixels > 1024 * 1024 || count === 112)) break;
        count++;
      }
      this.raster(editor.layer, pending.splice(0, count));
      if (pending.length && this.buffer) this.frame = requestAnimationFrame(work);
      else this.finish(editor);
    };
    this.frame = requestAnimationFrame(work);
  }

  finish(editor) {
    if (!this.refining) return;
    this.draw(editor, this.dx / this.k, this.dy / this.k, "refine");
    this.refining = false;
  }

  // 按原始浮点位移提交。整数设备像素可直接换位置，余下的亚像素差异只细化已移动的笔。
  commit(editor, dx, dy) {
    this.draw(editor, dx, dy);
    const { k } = this;
    this.strokes = editor.strokes;
    for (const e of this.entries) {
      if (!e.moving) continue;
      e.u += dx * k;
      e.v += dy * k;
      e.left += this.dx;
      e.top += this.dy;
      if (dx * k !== this.dx || dy * k !== this.dy) {
        const [x, y] = e.geometry.bounds;
        e.left = Math.floor(e.u + x * k) - 2;
        e.top = Math.floor(e.v + y * k) - 2;
        if (e.slot) e.dirty = true;
        this.refining = true;
      }
    }
    this.dx = this.dy = 0;
    this.select(editor.selected);
    this.schedule(editor);
  }

  draw({ canvas, layer }, dx, dy, stage = "move", from = 0) {
    // 暂画对齐设备像素，抬笔时按原始浮点位移重新绘制和提交。
    const { k, x, y, bounds } = this;
    const mx = Math.round(dx * k),
      my = Math.round(dy * k);
    if (stage === "move" && mx === this.dx && my === this.dy) return;
    // 选框已在独立图层，只需给抗锯齿边缘留白。
    const margin = 4;
    const full = stage === "page";
    const left = full
      ? 0
      : Math.max(0, Math.floor(x + bounds[0] * k + Math.min(mx, this.dx) - margin));
    const top = full
      ? 0
      : Math.max(0, Math.floor(y + bounds[1] * k + Math.min(my, this.dy) - margin));
    const right = full
      ? canvas.width
      : Math.min(canvas.width, Math.ceil(x + bounds[2] * k + Math.max(mx, this.dx) + margin));
    const bottom = full
      ? canvas.height
      : Math.min(canvas.height, Math.ceil(y + bounds[3] * k + Math.max(my, this.dy) + margin));
    this.dx = mx;
    this.dy = my;
    if (right <= left || bottom <= top) return;
    const ctx = canvas.getContext("2d");
    ctx.save();
    try {
      ctx.resetTransform();
      ctx.beginPath();
      ctx.rect(left, top, right - left, bottom - top);
      ctx.clip();
      if (!from) ctx.clearRect(left, top, right - left, bottom - top);
      // 先完成本批写入，再读取缓存，避免反复在同一张画布上切换读写。
      const visible = this.visible;
      visible.length = 0;
      for (let i = from; i < this.entries.length; i++) {
        const entry = this.entries[i];
        const { moving, w, h } = entry;
        const u = entry.left + (moving ? mx : 0);
        const v = entry.top + (moving ? my : 0);
        if (u >= right || v >= bottom || u + w <= left || v + h <= top) continue;
        visible.push(entry);
      }
      this.raster(layer, visible);
      for (const entry of visible) {
        const { moving, w, h, geometry, style } = entry;
        if (this.buffer && entry.slot) {
          const u = entry.left + (moving ? mx : 0);
          const v = entry.top + (moving ? my : 0);
          ctx.resetTransform();
          ctx.drawImage(this.atlas, entry.slot[0], entry.slot[1], w, h, u, v, w, h);
        } else {
          ctx.setTransform(k, 0, 0, k, entry.u + (moving ? mx : 0), entry.v + (moving ? my : 0));
          paintStroke(ctx, layer, geometry.outline, geometry.bounds, style);
        }
      }
    } finally {
      ctx.restore();
    }
  }
}
