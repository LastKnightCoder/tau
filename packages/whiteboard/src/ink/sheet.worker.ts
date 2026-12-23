import { cutMask } from "@tau/ink/canvas";
import type { InkCut } from "@tau/ink";

type Mask = Omit<InkCut, "shape">;
export type Stamp = {
  id: string;
  path: string | null;
  scale: number;
  color: string;
  opacity: number;
  x: number;
  y: number;
  w: number;
  h: number;
  sx: number;
  sy: number;
  tx: number;
  ty: number;
  cuts: Mask[];
};
export type Edit = { id: string; extra: Mask[] | "whole"; from: number };
export type Job =
  | { type: "start"; canvas: OffscreenCanvas }
  | { type: "scene"; ids: string[]; changes: Stamp[]; version: number }
  | { type: "append"; base: number; changes: Stamp[]; version: number }
  | { type: "patch"; base: number; removed: string[]; changes: Stamp[]; version: number }
  | { type: "paint"; edits: Edit[]; started: number }
  | { type: "reset" };
export type Result =
  | { version: number }
  | { painted: number; beganAt: number; completedAt: number }
  | { lost: true };

type Context = OffscreenCanvasRenderingContext2D;
type Stroke = Omit<Stamp, "path" | "cuts"> & {
  path: Path2D;
  cuts: InkCut[];
  extra?: InkCut[] | "whole";
  cache?: OffscreenCanvas;
};

function reply(message: Result) {
  self.postMessage(message);
}
function context(canvas: OffscreenCanvas, local = true) {
  const ctx = canvas.getContext("2d", { willReadFrequently: local });
  if (!ctx) throw Error("无法初始化笔迹预览");
  canvas.addEventListener("contextlost", () => reply({ lost: true }));
  return ctx;
}

let surface: Context;
const patch = new OffscreenCanvas(1, 1);
const brush = context(patch, false);
const scratch = new OffscreenCanvas(1, 1);
const isolate = context(scratch);
const lookup = new Map<string, Stroke>();
let order: Stroke[] = [];
const changed = new Set<Stroke>();

function mask({ points, radius, transform }: Mask) {
  return cutMask(points, radius, transform);
}
function prepare(stamp: Stamp, prior?: Stroke): Stroke {
  const { path, scale, cuts, ...item } = stamp;
  if (path === null) {
    if (!prior || prior.scale !== scale) throw Error("缺少笔迹轮廓");
    return { ...item, scale, path: prior.path, cuts: cuts.map(mask) };
  }
  const outline = new Path2D();
  outline.addPath(new Path2D(path), { a: scale, d: scale });
  return { ...item, scale, path: outline, cuts: cuts.map(mask) };
}

// 逐笔位图与临时蒙版合计最多 20 MiB RGBA。为小范围批量合成预留空间。
const extent = 1536;
const cachePixels = 5 * 1024 * 1024 - extent * extent;
let used = 0;
function discard(stroke: Stroke) {
  if (!stroke.cache) return;
  used -= stroke.cache.width * stroke.cache.height;
  stroke.cache.width = 0;
  stroke.cache = undefined;
}

function resize(canvas: OffscreenCanvas, w: number, h: number) {
  if (w > canvas.width || w * 3 < canvas.width) canvas.width = Math.ceil(w / 64) * 64;
  if (h > canvas.height || h * 3 < canvas.height) canvas.height = Math.ceil(h / 64) * 64;
}

function fill(target: Context, stroke: Stroke, left: number, top: number) {
  target.setTransform(stroke.sx, 0, 0, stroke.sy, stroke.tx - left, stroke.ty - top);
  target.fillStyle = stroke.color;
  target.fill(stroke.path);
}
function masked(target: Context, stroke: Stroke, left: number, top: number) {
  target.globalCompositeOperation = "source-over";
  fill(target, stroke, left, top);
  target.globalCompositeOperation = "destination-out";
  for (const cut of stroke.cuts) target.fill(cut.shape);
  if (stroke.extra && stroke.extra !== "whole")
    for (const cut of stroke.extra) target.fill(cut.shape);
}

// 小范围重绘先批量生成逐笔蒙版。避免在同一块纹理上交替绘制和采样而阻塞合成。
const atlas = new OffscreenCanvas(1, 1);
const masks = context(atlas, false);
const clips = new Map<
  Stroke,
  { u: number; v: number; width: number; height: number; sx: number; sy: number }
>();
function collectMasks(left: number, top: number, right: number, bottom: number) {
  clips.clear();
  if ((right - left) * (bottom - top) > 256 * 1024) return;
  let sx = 0,
    sy = 0,
    row = 0;
  // 提交时可能直接保留预览，下一帧遇到没有位图的旧切口也按需合成，避免一次创建大量缓存。
  for (const stroke of order) {
    if (stroke.extra === "whole" || (!stroke.extra && (!stroke.cuts.length || stroke.cache)))
      continue;
    const u = Math.max(left, Math.floor(stroke.x) - 2),
      v = Math.max(top, Math.floor(stroke.y) - 2);
    const width = Math.min(right, Math.ceil(stroke.x + stroke.w) + 2) - u;
    const height = Math.min(bottom, Math.ceil(stroke.y + stroke.h) + 2) - v;
    if (width <= 0 || height <= 0 || width > extent || height > extent) continue;
    if (sx + width > extent) {
      sx = 0;
      sy += row;
      row = 0;
    }
    if (sy + height > extent) continue;
    clips.set(stroke, { u, v, width, height, sx, sy });
    sx += width;
    row = Math.max(row, height);
  }
  if (!clips.size) return;
  if (atlas.width !== extent) atlas.width = extent;
  if (atlas.height < sy + row) atlas.height = Math.ceil((sy + row) / 512) * 512;
  masks.resetTransform();
  masks.clearRect(0, 0, extent, sy + row);
  for (const [stroke, { u, v, width, height, sx, sy }] of clips) {
    masks.save();
    masks.beginPath();
    masks.rect(sx, sy, width, height);
    masks.clip();
    masked(masks, stroke, u - sx, v - sy);
    masks.restore();
  }
}

// 所有裁切和合成都对齐物理像素。每笔先独立擦除再叠加，切口不能打穿下层。
function paint(stroke: Stroke, left: number, top: number, right: number, bottom: number) {
  const { x, y, w, h } = stroke;
  if (
    stroke.extra === "whole" ||
    x >= right + 1 ||
    y >= bottom + 1 ||
    x + w <= left - 1 ||
    y + h <= top - 1
  )
    return;
  brush.globalAlpha = stroke.opacity;
  if (!stroke.cuts.length && !stroke.extra) return fill(brush, stroke, left, top);
  const minX = Math.floor(x) - 2,
    minY = Math.floor(y) - 2;
  const maxX = Math.ceil(x + w) + 2,
    maxY = Math.ceil(y + h) + 2;
  brush.resetTransform();
  const clip = clips.get(stroke);
  if (clip) {
    const { u, v, width, height, sx, sy } = clip;
    brush.drawImage(atlas, sx, sy, width, height, u - left, v - top, width, height);
    return;
  }
  if (!stroke.extra) {
    const width = maxX - minX,
      height = maxY - minY;
    if (
      !stroke.cache &&
      width <= 1024 &&
      height <= 1024 &&
      width * height <= 65536 &&
      used + width * height <= cachePixels
    ) {
      const layer = new OffscreenCanvas(width, height);
      masked(context(layer), stroke, minX, minY);
      stroke.cache = layer;
      used += width * height;
    }
    if (stroke.cache) {
      brush.drawImage(stroke.cache, minX - left, minY - top);
      return;
    }
  }
  const u = Math.max(left, minX),
    v = Math.max(top, minY);
  const width = Math.min(right, maxX) - u,
    height = Math.min(bottom, maxY) - v;
  if (width <= 0 || height <= 0) return;
  resize(scratch, width, height);
  isolate.resetTransform();
  isolate.clearRect(0, 0, width, height);
  masked(isolate, stroke, u, v);
  brush.drawImage(scratch, 0, 0, width, height, u - left, v - top, width, height);
}

class DirtyRect {
  left = Infinity;
  top = Infinity;
  right = -Infinity;
  bottom = -Infinity;
  add(x: number, y: number, right: number, bottom: number) {
    this.left = Math.min(this.left, x);
    this.top = Math.min(this.top, y);
    this.right = Math.max(this.right, right);
    this.bottom = Math.max(this.bottom, bottom);
  }
  include(stroke: Stroke) {
    this.add(stroke.x, stroke.y, stroke.x + stroke.w, stroke.y + stroke.h);
  }
  draw() {
    const left = Math.max(0, Math.floor(this.left) - 2),
      top = Math.max(0, Math.floor(this.top) - 2);
    const right = Math.min(surface.canvas.width, Math.ceil(this.right) + 2),
      bottom = Math.min(surface.canvas.height, Math.ceil(this.bottom) + 2);
    if (left >= right || top >= bottom) return;
    const width = right - left,
      height = bottom - top;
    resize(patch, width, height);
    brush.resetTransform();
    brush.clearRect(0, 0, width, height);
    collectMasks(left, top, right, bottom);
    for (const stroke of order) paint(stroke, left, top, right, bottom);
    surface.clearRect(left, top, width, height);
    surface.drawImage(patch, 0, 0, width, height, left, top, width, height);
  }
}

function reset(area: DirtyRect) {
  for (const stroke of changed) {
    area.include(stroke);
    stroke.extra = undefined;
  }
  changed.clear();
}
// 松手可能补入最后一段，也可能恰逢远端修改。只保留与最终图层逐项相同的已绘切口。
function matchesPreview(old: Stroke, next: Stroke) {
  const extra = old.extra;
  if (
    !extra ||
    extra === "whole" ||
    old.path !== next.path ||
    old.x !== next.x ||
    old.y !== next.y ||
    old.w !== next.w ||
    old.h !== next.h ||
    old.tx !== next.tx ||
    old.ty !== next.ty ||
    old.sx !== next.sx ||
    old.sy !== next.sy ||
    old.color !== next.color ||
    old.opacity !== next.opacity ||
    old.cuts.length + extra.length !== next.cuts.length
  )
    return false;
  return next.cuts.every((cut, i) => {
    const prior = old.cuts[i] ?? extra[i - old.cuts.length];
    return (
      !cut.transform &&
      !prior.transform &&
      cut.radius === prior.radius &&
      cut.points.length === prior.points.length &&
      cut.points.every(([x, y], k) => x === prior.points[k][0] && y === prior.points[k][1])
    );
  });
}
function updateScene(area: DirtyRect, job: Extract<Job, { type: "scene" | "patch" }>) {
  const { changes } = job;
  let removed: string[];
  if (job.type === "patch") {
    if (order.length !== job.base) throw Error("笔迹预览基线已变化");
    removed = job.removed;
  } else {
    const retain = new Set(job.ids);
    const stable = order.filter(stroke => retain.has(stroke.id));
    const existing = job.ids.filter(id => lookup.has(id));
    if (stable.some((stroke, index) => existing[index] !== stroke.id))
      area.add(0, 0, surface.canvas.width, surface.canvas.height);
    removed = order.filter(stroke => !retain.has(stroke.id)).map(stroke => stroke.id);
  }
  for (const id of removed) {
    const stroke = lookup.get(id);
    if (!stroke) throw Error("预览缺少笔迹");
    if (stroke.extra !== "whole") area.include(stroke);
    changed.delete(stroke);
    discard(stroke);
    lookup.delete(id);
  }
  for (const stamp of changes) {
    const old = lookup.get(stamp.id);
    if (!old && job.type === "patch") throw Error("预览缺少笔迹");
    const item = prepare(stamp, old);
    if (!old || !matchesPreview(old, item)) {
      if (old) area.include(old);
      area.include(item);
    }
    if (old) {
      changed.delete(old);
      discard(old);
    }
    lookup.set(item.id, item);
  }
  // 预览命中而提交中未涉及的笔迹需要恢复。
  reset(area);
  if (job.type === "patch") {
    const next: Stroke[] = [];
    for (const old of order) {
      const item = lookup.get(old.id);
      if (item) next.push(item);
    }
    order = next;
    return;
  }
  order = job.ids.map(id => {
    const stroke = lookup.get(id);
    if (!stroke) throw Error("预览缺少笔迹");
    return stroke;
  });
}
// 无切口的新笔可直接按原层序覆盖到同分辨率画布。未完成的橡皮预览必须先恢复底图。
function appendScene(area: DirtyRect, base: number, changes: Stamp[]) {
  if (order.length !== base) throw Error("笔迹预览基线已变化");
  const direct = !changed.size && changes.every(item => !item.cuts.length);
  if (!direct) reset(area);
  surface.save();
  for (const stamp of changes) {
    if (lookup.has(stamp.id)) throw Error("追加笔迹身份重复");
    const item = prepare(stamp);
    lookup.set(stamp.id, item);
    order.push(item);
    if (direct) {
      surface.globalAlpha = item.opacity;
      fill(surface, item, 0, 0);
    } else area.include(item);
  }
  surface.restore();
  if (!direct) area.draw();
}
function preview(area: DirtyRect, { id, extra, from }: Edit) {
  const stroke = lookup.get(id);
  if (!stroke) return;
  changed.add(stroke);
  if (extra === "whole") {
    stroke.extra = "whole";
    area.include(stroke);
    return;
  }
  // 多个输入帧合并时仅补齐上一次已发送的轨迹之后的点，重绘范围仍包含共享端点。
  if (from) {
    const prior = stroke.extra;
    if (!prior || prior === "whole" || prior[0].points.length !== from)
      throw Error("橡皮轨迹不连续");
    extra[0].points = prior[0].points.concat(extra[0].points);
  }
  stroke.extra = extra.map(mask);
  for (const { points, radius } of extra) {
    for (let index = Math.max(0, from - 1); index < points.length; index++) {
      const [x, y] = points[index];
      area.add(
        stroke.tx + (x - radius) * stroke.sx,
        stroke.ty + (y - radius) * stroke.sy,
        stroke.tx + (x + radius) * stroke.sx,
        stroke.ty + (y + radius) * stroke.sy
      );
    }
  }
}
self.onmessage = ({ data: job }: MessageEvent<Job>) => {
  const area = new DirtyRect();
  switch (job.type) {
    case "start":
      surface = context(job.canvas, false);
      break;
    case "scene":
    case "patch":
      updateScene(area, job);
      area.draw();
      reply({ version: job.version });
      break;
    case "append":
      appendScene(area, job.base, job.changes);
      reply({ version: job.version });
      break;
    case "reset":
      reset(area);
      area.draw();
      break;
    case "paint": {
      const beganAt = performance.timeOrigin + performance.now();
      for (const edit of job.edits) preview(area, edit);
      area.draw();
      reply({
        painted: job.started,
        beganAt,
        completedAt: performance.timeOrigin + performance.now(),
      });
    }
  }
};
