import {
  drawSelection,
  paintStroke,
  strokeGeometry,
  view,
} from "../../../../../packages/ink/validation/paper.mjs";

// 选中时绘制的墨迹直接用于拖动。逐笔按原顺序合成，避免把下层的选区提到其他笔迹上方。
export class DragPreview {
  dx = 0;
  dy = 0;
  column = 0;
  row = 0;
  rowHeight = 0;

  constructor(editor) {
    const { canvas, filter, config, strokes, selected, colors } = editor;
    const { x, y, scale, ratio } = view(canvas);
    this.strokes = strokes;
    this.selected = selected;
    this.colors = colors;
    this.layout = [canvas.clientWidth, canvas.clientHeight, devicePixelRatio];
    this.visible = [];
    this.x = x * ratio;
    this.y = y * ratio;
    this.scale = scale;
    this.k = scale * ratio;
    this.bounds = [Infinity, Infinity, -Infinity, -Infinity];
    this.entries = strokes.map(stroke => {
      const geometry = strokeGeometry(stroke, filter, config);
      const [x0, y0, x1, y1] = geometry.bounds;
      const moving = selected.has(stroke);
      if (moving) {
        const b = this.bounds;
        b[0] = Math.min(b[0], x0 + stroke.dx);
        b[1] = Math.min(b[1], y0 + stroke.dy);
        b[2] = Math.max(b[2], x1 + stroke.dx);
        b[3] = Math.max(b[3], y1 + stroke.dy);
      }
      const u = this.x + stroke.dx * this.k;
      const v = this.y + stroke.dy * this.k;
      const left = Math.floor(u + x0 * this.k) - 2;
      const top = Math.floor(v + y0 * this.k) - 2;
      const w = Math.ceil(u + x1 * this.k) + 2 - left;
      const h = Math.ceil(v + y1 * this.k) + 2 - top;
      const style = {
        color: colors[stroke.color],
        high: stroke.tool === "high",
        cuts: stroke.cuts,
        refine: geometry.rows !== geometry.samples,
        detailed: geometry.detailed,
      };
      return { geometry, style, moving, u, v, left, top, w, h };
    });
    this.atlas = document.createElement("canvas");
    this.atlas.width = Math.min(2048, Math.max(512, canvas.width));
    const pixels = this.entries.reduce((sum, { w, h }) => sum + w * h, 0);
    this.atlas.height = Math.min(1024, Math.max(64, Math.ceil((pixels * 1.5) / this.atlas.width)));
    this.buffer = this.atlas.getContext("2d");
    this.atlas.addEventListener("contextlost", () => {
      this.buffer = null;
    });
  }

  matches({ canvas, strokes, selected, colors }) {
    const [w, h, ratio] = this.layout;
    return (
      this.strokes === strokes &&
      this.selected === selected &&
      this.colors === colors &&
      canvas.clientWidth === w &&
      canvas.clientHeight === h &&
      ratio === devicePixelRatio
    );
  }

  dispose() {
    this.atlas.width = this.atlas.height = 0;
  }

  // 只在首次进入重绘区域时分配。荧光笔需要与当时的下层墨色正片叠底。
  cache(entry, layer) {
    const { atlas, k } = this;
    const { w, h, style, geometry, u, v, left, top } = entry;
    if (!this.buffer || style.high || w > atlas.width || h > atlas.height) return null;
    if (this.column + w > atlas.width) {
      this.column = 0;
      this.row += this.rowHeight;
      this.rowHeight = 0;
    }
    if (this.row + h > atlas.height) return null;
    const x = this.column,
      y = this.row;
    this.column += w;
    this.rowHeight = Math.max(this.rowHeight, h);
    const ctx = this.buffer;
    ctx.setTransform(k, 0, 0, k, u - left + x, v - top + y);
    paintStroke(ctx, layer, geometry.outline, geometry.bounds, style);
    return [x, y];
  }

  draw({ canvas, layer }, dx, dy, full = false) {
    // 暂画对齐设备像素，抬笔时按原始浮点位移重新绘制和提交。
    const { k, x, y, bounds } = this;
    const mx = Math.round(dx * k),
      my = Math.round(dy * k);
    if (!full && mx === this.dx && my === this.dy) return;
    const margin = 8 * k + 0.7 * (k / this.scale) + 3;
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
      ctx.clearRect(left, top, right - left, bottom - top);
      // 先完成本批写入，再读取缓存，避免反复在同一张画布上切换读写。
      const visible = this.visible;
      visible.length = 0;
      for (const entry of this.entries) {
        const { moving, w, h } = entry;
        const u = entry.left + (moving ? mx : 0);
        const v = entry.top + (moving ? my : 0);
        if (u >= right || v >= bottom || u + w <= left || v + h <= top) continue;
        if (entry.slot === undefined) entry.slot = this.cache(entry, layer);
        visible.push(entry);
      }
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
      ctx.setTransform(k, 0, 0, k, x + mx, y + my);
      drawSelection(ctx, this.scale, bounds);
    } finally {
      ctx.restore();
    }
  }
}
