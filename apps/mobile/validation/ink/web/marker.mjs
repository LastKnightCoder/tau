import { outline, strokeBounds, view } from "../../../../../packages/ink/validation/paper.mjs";

const tileSize = 128;

// 每个分块的左半保存落笔前画面，右半是不透明的本笔蒙版。每次只合成一次透明度。
export class MarkerTiles {
  constructor(canvas, color, alpha) {
    this.canvas = canvas;
    this.color = color;
    this.alpha = alpha;
    this.tiles = new Map();
    this.pixels = 0;
    this.outlinePoints = 0;
    this.offset = 0;
    this.tail = null;
    const { x, y, ratio, scale } = view(canvas);
    this.x = x * ratio;
    this.y = y * ratio;
    this.k = scale * ratio;
    this.width = canvas.width;
    this.height = canvas.height;
  }

  tile(x, y) {
    const key = y * this.width + x;
    let entry = this.tiles.get(key);
    if (entry) return entry;
    const w = Math.min(tileSize, this.width - x),
      h = Math.min(tileSize, this.height - y);
    const buffer = document.createElement("canvas");
    buffer.width = w * 2;
    buffer.height = h;
    const ctx = buffer.getContext("2d");
    ctx.drawImage(this.canvas, x, y, w, h, 0, 0, w, h);
    ctx.beginPath();
    ctx.rect(w, 0, w, h);
    ctx.clip();
    ctx.setTransform(this.k, 0, 0, this.k, this.x - x + w, this.y - y);
    ctx.fillStyle = this.color;
    entry = { ctx, x, y, w, h };
    this.tiles.set(key, entry);
    this.pixels += w * h;
    return entry;
  }

  append(offset, batch) {
    if (offset !== this.offset || !batch.length || batch.length % 4)
      throw Error("荧光增量缺段或重复");
    if (this.width !== this.canvas.width || this.height !== this.canvas.height)
      throw Error("暂画时画布尺寸已变");
    const rows = new Float32Array(batch.length + (this.tail ? 4 : 0));
    if (this.tail) rows.set(this.tail);
    rows.set(batch, rows.length - batch.length);
    this.tail = rows.slice(-4);
    this.offset += batch.length;
    const [x0, y0, x1, y1] = strokeBounds(rows);
    const left = Math.max(0, Math.floor(x0 * this.k + this.x) - 2);
    const top = Math.max(0, Math.floor(y0 * this.k + this.y) - 2);
    const right = Math.min(this.width, Math.ceil(x1 * this.k + this.x) + 2);
    const bottom = Math.min(this.height, Math.ceil(y1 * this.k + this.y) + 2);
    if (right <= left || bottom <= top) return 0;
    this.outlinePoints += rows.length / 4;
    const shape = outline(rows);
    const output = this.canvas.getContext("2d");
    output.save();
    output.resetTransform();
    try {
      for (let y = top - (top % tileSize); y < bottom; y += tileSize) {
        for (let x = left - (left % tileSize); x < right; x += tileSize) {
          const { ctx, w, h } = this.tile(x, y);
          ctx.fill(shape);
          const l = Math.max(left, x),
            t = Math.max(top, y);
          const width = Math.min(right, x + w) - l,
            height = Math.min(bottom, y + h) - t;
          output.clearRect(l, t, width, height);
          output.drawImage(ctx.canvas, l - x, t - y, width, height, l, t, width, height);
          output.save();
          output.globalAlpha = this.alpha;
          output.globalCompositeOperation = "multiply";
          output.drawImage(ctx.canvas, l - x + w, t - y, width, height, l, t, width, height);
          output.restore();
        }
      }
    } finally {
      output.restore();
    }
    return (right - left) * (bottom - top);
  }

  clear(restore = true) {
    const output = this.canvas.getContext("2d");
    output.save();
    output.resetTransform();
    for (const { ctx, x, y, w, h } of this.tiles.values()) {
      if (restore && this.width === this.canvas.width && this.height === this.canvas.height) {
        output.clearRect(x, y, w, h);
        output.drawImage(ctx.canvas, 0, 0, w, h, x, y, w, h);
      }
      ctx.canvas.width = 0;
    }
    output.restore();
    this.tiles.clear();
  }
}
