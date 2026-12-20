import { outline, strokeBounds, view } from "../../../../../packages/ink/validation/paper.mjs";

const tileSize = 128;
const maxPathPoints = 192;

// 每个分块的左半保存落笔前画面，右半是不透明的本笔蒙版。每次只合成一次透明度。
export class MarkerTiles {
  constructor(canvas, color, alpha, backdrop = "grid") {
    this.canvas = canvas;
    this.color = color;
    this.alpha = alpha;
    this.tiles = new Map();
    this.pixels = 0;
    this.outlinePoints = 0;
    this.flattened = 0;
    this.fillPoints = 0;
    this.offset = 0;
    this.tail = null;
    const { x, y, ratio, scale } = view(canvas);
    this.x = x * ratio;
    this.y = y * ratio;
    this.k = scale * ratio;
    this.width = canvas.width;
    this.height = canvas.height;
    if (backdrop === "aligned") this.origins = new Map();
    if (backdrop === "frozen") {
      this.frozen = document.createElement("canvas");
      this.frozen.width = this.width;
      this.frozen.height = this.height;
      this.frozen.getContext("2d").drawImage(canvas, 0, 0);
    }
  }

  // 每列只在首次进入时按局部斜率确定一个行起点。折返时仍用原分区，底图不会互相覆盖。
  rowStart(x, top, rows) {
    if (!this.origins) return top - (top % tileSize);
    let origin = this.origins.get(x);
    if (origin === undefined) {
      const dx = rows.at(-4) - rows[0],
        dy = rows.at(-3) - rows[1];
      const slope = Math.abs(dy) < Math.abs(dx) ? dy / dx : 0;
      const mid = x + tileSize / 2;
      const center = this.y + rows[1] * this.k + slope * (mid - this.x - rows[0] * this.k);
      origin =
        Math.abs(dy) >= Math.abs(dx) || center < tileSize / 2 || center > this.height - tileSize / 2
          ? 0
          : Math.round(center) - tileSize / 2;
      this.origins.set(x, origin);
    }
    return origin + Math.floor((top - origin) / tileSize) * tileSize;
  }

  tile(x, y, h) {
    const key = y * this.width + x;
    let entry = this.tiles.get(key);
    if (entry) return entry;
    const w = Math.min(tileSize, this.width - x);
    const buffer = document.createElement("canvas");
    buffer.width = w * 2;
    buffer.height = h;
    const ctx = buffer.getContext("2d");
    ctx.drawImage(this.frozen ?? this.canvas, x, y, w, h, 0, 0, w, h);
    ctx.beginPath();
    ctx.rect(w, 0, w, h);
    ctx.clip();
    ctx.setTransform(this.k, 0, 0, this.k, this.x - x + w, this.y - y);
    ctx.fillStyle = this.color;
    entry = { ctx, x, y, w, h, shape: new Path2D(), points: 0 };
    this.tiles.set(key, entry);
    this.pixels += w * h;
    return entry;
  }

  fill(tile, shape, count) {
    const { ctx, w, h } = tile;
    // 同一轮廓一次填色，避免分批在抗锯齿边缘重复着色。密集绕圈时保留像素，释放矢量前缀。
    if (tile.shape && tile.points + count > maxPathPoints) {
      tile.shape = null;
      this.flattened++;
    }
    if (!tile.shape) {
      this.fillPoints += count;
      ctx.fill(shape);
      return;
    }
    if (tile.points) {
      ctx.save();
      ctx.resetTransform();
      ctx.clearRect(w, 0, w, h);
      ctx.restore();
    }
    tile.shape.addPath(shape);
    tile.points += count;
    this.fillPoints += tile.points;
    ctx.fill(tile.shape);
  }

  // 长斜线合批后，整批的外接矩形会跨过未着墨的行。用与本列相交的线段两端限定纵向范围。
  columnBounds(x, rows) {
    let top = this.height,
      bottom = 0;
    for (let i = 4; i < rows.length; i += 4) {
      const ax = this.x + rows[i - 4] * this.k,
        bx = this.x + rows[i] * this.k;
      const pad = (Math.max(rows[i - 2], rows[i + 2]) * this.k) / 2 + 2;
      if (Math.max(ax, bx) + pad <= x || Math.min(ax, bx) - pad >= x + tileSize) continue;
      const ay = this.y + rows[i - 3] * this.k,
        by = this.y + rows[i + 1] * this.k;
      top = Math.min(top, Math.floor(Math.min(ay, by) - pad));
      bottom = Math.max(bottom, Math.ceil(Math.max(ay, by) + pad));
    }
    return [top, bottom];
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
    let pixels = 0;
    output.save();
    output.resetTransform();
    try {
      for (let x = left - (left % tileSize); x < right; x += tileSize) {
        const [start, end] =
          this.origins && rows.length > 8 ? this.columnBounds(x, rows) : [top, bottom];
        const from = Math.max(top, start),
          to = Math.min(bottom, end);
        if (from >= to) continue;
        for (let row = this.rowStart(x, from, rows); row < to; row += tileSize) {
          const y = Math.max(0, row);
          const tile = this.tile(x, y, Math.min(row + tileSize, this.height) - y);
          this.fill(tile, shape, rows.length / 4);
          const { ctx, w, h } = tile;
          const l = Math.max(left, x),
            t = Math.max(from, y);
          const width = Math.min(right, x + w) - l,
            height = Math.min(to, y + h) - t;
          pixels += width * height;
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
    return pixels;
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
    this.origins?.clear();
    if (this.frozen) this.frozen.width = 0;
  }
}
