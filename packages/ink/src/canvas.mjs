import { sweptOutline } from "./geometry.mjs";
import { highlighterOpacity } from "./brush.mjs";
export { outline, sweptOutline, renderRows } from "./geometry.mjs";
export { MarkerTiles } from "./marker.mjs";
export {
  cutMask,
  eraser,
  hitPoint,
  selectedBy,
  eraseBounds,
  outsideInk,
  touchesStroke,
} from "./editing.mjs";

function fit(value, current, maximum) {
  const size = Math.min(maximum, Math.ceil(value / 64) * 64);
  return current < size || current > size * 3 ? size : current;
}

// 每笔只按可见包围盒采样。限制临时像素数和最长边，避免长斜线分配整页的倍数。
const maxCoverage = 1024 * 1024;
const halfLayers = new WeakMap();

export function samplingFactor(scale, w, h, detailed) {
  let factor = scale <= 1.5 ? 4 : scale <= 3 || detailed ? 2 : 1;
  while (factor > 1 && (w * h * factor * factor > maxCoverage || Math.max(w, h) * factor > 4096))
    factor /= 2;
  return factor;
}

export function composite(ctx, layer, area, factor) {
  const [, , w, h] = area;
  if (factor === 1) {
    ctx.drawImage(layer, 0, 0, w, h, ...area);
    return;
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "low";
  const src = sampleLayer(layer, w, h, factor);
  ctx.drawImage(src, 0, 0, 2 * w, 2 * h, ...area);
}

export function releaseLayer(layer) {
  const half = halfLayers.get(layer);
  if (half) {
    half.width = half.height = 0;
    halfLayers.delete(layer);
  }
  layer.width = layer.height = 0;
}

export function sampleLayer(layer, w, h, factor) {
  let src = layer;
  if (factor === 4) {
    let half = halfLayers.get(layer);
    if (!half) {
      half = document.createElement("canvas");
      halfLayers.set(layer, half);
    }
    if (half.width !== layer.width / 2) half.width = layer.width / 2;
    if (half.height !== layer.height / 2) half.height = layer.height / 2;
    const temp = half.getContext("2d");
    temp.clearRect(0, 0, 2 * w, 2 * h);
    temp.drawImage(layer, 0, 0, 4 * w, 4 * h, 0, 0, 2 * w, 2 * h);
    src = half;
  }
  return src;
}

export function fillInk(ctx, shape, color, cuts) {
  ctx.fillStyle = color;
  ctx.fill(shape);
  if (cuts.length) {
    ctx.globalCompositeOperation = "destination-out";
    for (const cut of cuts) ctx.fill(cut.shape);
  }
}

export function paintStroke(
  ctx,
  layer,
  shape,
  inkBounds,
  { color, cuts = [], high = false, refine = false, detailed = false, beforeComposite }
) {
  const canvas = ctx.canvas;
  let isolate = cuts.length > 0 || high || !!beforeComposite;
  let transform;
  let scale;
  let factor = 1;
  let area;
  if (isolate || refine) {
    transform = ctx.getTransform();
    const { a, b, c, d, e, f } = transform;
    scale = Math.hypot(a, b);
    const [x0, y0, x1, y1] = inkBounds;
    // 旋转后的四个角可能分别落在四条边，离屏蒙版必须覆盖整个投影。
    const left = Math.max(
      0,
      Math.floor(Math.min(a * x0, a * x1) + Math.min(c * y0, c * y1) + e) - 2
    );
    const top = Math.max(
      0,
      Math.floor(Math.min(b * x0, b * x1) + Math.min(d * y0, d * y1) + f) - 2
    );
    const right = Math.min(
      canvas.width,
      Math.ceil(Math.max(a * x0, a * x1) + Math.max(c * y0, c * y1) + e) + 2
    );
    const bottom = Math.min(
      canvas.height,
      Math.ceil(Math.max(b * x0, b * x1) + Math.max(d * y0, d * y1) + f) + 2
    );
    if (right <= left || bottom <= top) return false;
    area = [left, top, right - left, bottom - top];
    if (refine) {
      factor = samplingFactor(scale, area[2], area[3], detailed);
      if (factor > 1) isolate = true;
    }
  }
  // 预览复原需要整笔的底图，分片前只备份一次。
  beforeComposite?.(area);
  // 大倍率下沿长边最多分两片。以整像素为界，各片复用同一临时画布，避免叠色。
  if (detailed && refine && !high && factor === 1 && scale > 3) {
    const [left, top, w, h] = area;
    const across = w >= h;
    const half = Math.ceil(Math.max(w, h) / 2);
    if (samplingFactor(scale, half, Math.min(w, h), true) === 2) {
      isolate = true;
      factor = 2;
      paint(across ? [left, top, half, h] : [left, top, w, half]);
      paint(across ? [left + half, top, w - half, h] : [left, top + half, w, h - half]);
      return true;
    }
  }
  paint(area);
  return true;
  function paint(area) {
    const target = isolate ? layer.getContext("2d") : ctx;
    if (isolate) {
      const [left, top, w, h] = area;
      let width = fit(w * factor, layer.width, canvas.width * factor);
      let height = fit(h * factor, layer.height, canvas.height * factor);
      if (factor > 1 && (width * height > maxCoverage || Math.max(width, height) > 4096)) {
        width = w * factor;
        height = h * factor;
      }
      if (layer.width !== width) layer.width = width;
      if (layer.height !== height) layer.height = height;
      target.save();
      target.setTransform(1, 0, 0, 1, 0, 0);
      target.clearRect(0, 0, width, height);
      target.setTransform(
        transform.a * factor,
        transform.b * factor,
        transform.c * factor,
        transform.d * factor,
        (transform.e - left) * factor,
        (transform.f - top) * factor
      );
    } else target.save();
    fillInk(target, shape, color, cuts);
    target.restore();
    ctx.save();
    if (high) {
      ctx.globalAlpha = highlighterOpacity;
      ctx.globalCompositeOperation = "multiply";
    }
    if (isolate) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      composite(ctx, layer, area, factor);
    }
    ctx.restore();
  }
}

// 把同一倍率的小笔迹成批画入临时画布，再读回各自的区域。每次最多使用一百万个采样像素。
export function rasterizeBatch(layer, dest, entries, k, factor) {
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
      if (w > side || h > side) throw Error("单笔超出分批采样范围");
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
