import { controlsOf } from "./fixed.mjs";
import { outline as pressureOutline, strokeBounds, strokeGeometry } from "./geometry.mjs";

export function cutMask(points, radius, transform) {
  // 长擦可能被已有切口完全覆盖，只在需要进行像素合成时构建路径。
  let shape;
  return {
    points,
    radius,
    transform,
    get shape() {
      if (shape) return shape;
      const path = eraser(points, radius);
      if (!transform) return (shape = path);
      shape = new Path2D();
      shape.addPath(path, transform);
      return shape;
    },
  };
}

export function hitPoint(stroke, x, y, filter, config, ctx) {
  const { outline } = strokeGeometry(stroke, filter, config);
  const px = x - stroke.dx;
  const py = y - stroke.dy;
  ctx.resetTransform();
  return (
    ctx.isPointInPath(outline, px, py) &&
    !stroke.cuts.some(cut => ctx.isPointInPath(cut.shape, px, py))
  );
}

export function selectedBy(
  stroke,
  lasso,
  filter,
  config,
  ctx,
  offsetX = stroke.dx,
  offsetY = stroke.dy
) {
  const { rows, bounds } = strokeGeometry(stroke, filter, config);
  const covered = lasso.covers(
    bounds[0] + offsetX,
    bounds[1] + offsetY,
    bounds[2] + offsetX,
    bounds[3] + offsetY
  );
  if (covered === false || (covered && !stroke.cuts.length)) return covered;
  if (stroke.kind === "fixed") {
    // 套索可能完全落在粗笔内部，也可能只圈到一个洞。按实际可见交集判断。
    const [left, top, right, bottom] = lasso.bounds;
    const { dx, dy } = stroke;
    const x = offsetX - dx,
      y = offsetY - dy;
    const shape = new Path2D();
    for (const [u, v] of lasso.points) shape.lineTo(u - x, v - y);
    shape.closePath();
    const region = [left - x, top - y, right - x, bottom - y];
    const scale = Math.min(2, 2048 / Math.max(1, bounds[2] - bounds[0], bounds[3] - bounds[1]));
    const viewport = {
      x: 1 - (bounds[0] + dx) * scale,
      y: 1 - (bounds[1] + dy) * scale,
      scale,
      ratio: 1,
    };
    const area = {
      width: Math.ceil((bounds[2] - bounds[0]) * scale) + 2,
      height: Math.ceil((bounds[3] - bounds[1]) * scale) + 2,
    };
    return touchesStroke(
      stroke,
      { shape, contains: (u, v) => lasso.contains(u + x, v + y) },
      filter,
      config,
      area,
      ctx,
      region,
      viewport
    );
  }
  const visible = (x, y) =>
    !stroke.cuts.some(cut => ctx.isPointInPath(cut.shape, x - offsetX, y - offsetY));
  for (let i = 0; i < rows.length; i += 4) {
    const x = rows[i] + offsetX,
      y = rows[i + 1] + offsetY;
    if ((covered || lasso.contains(x, y)) && visible(x, y)) return true;
    if (!i) continue;
    const u = rows[i - 4] + offsetX,
      v = rows[i - 3] + offsetY;
    if (!covered && lasso.crosses(u, v, x, y, visible)) return true;
    // 两个采样点都被切掉时，中间仍可能留有墨迹。
    if (!stroke.cuts.length) continue;
    const steps = Math.min(1024, Math.ceil(Math.hypot(x - u, y - v) / 2));
    for (let j = 1; j < steps; j++) {
      const px = u + ((x - u) * j) / steps,
        py = v + ((y - v) * j) / steps;
      if ((covered || lasso.contains(px, py)) && visible(px, py)) return true;
    }
  }
  return false;
}

export function eraser(points, radius) {
  const path = new Path2D();
  for (let i = 0; i < points.length; i++) {
    const [x, y] = points[i];
    path.moveTo(x + radius, y);
    path.arc(x, y, radius, 0, 2 * Math.PI);
    if (i === 0) continue;
    const [ox, oy] = points[i - 1],
      dx = x - ox,
      dy = y - oy,
      dist = Math.hypot(dx, dy);
    if (!dist) continue;
    const u = (radius * dy) / dist,
      v = (-radius * dx) / dist;
    path.moveTo(ox + u, oy + v);
    path.lineTo(x + u, y + v);
    path.lineTo(x - u, y - v);
    path.lineTo(ox - u, oy - v);
    path.closePath();
  }
  return path;
}

export function eraseBounds(points, radius) {
  const bounds = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of points) {
    bounds[0] = Math.min(bounds[0], x - radius);
    bounds[1] = Math.min(bounds[1], y - radius);
    bounds[2] = Math.max(bounds[2], x + radius);
    bounds[3] = Math.max(bounds[3], y + radius);
  }
  return bounds;
}

// 点到有限线段的距离不超过两圆半径差，内圆才完全在外圆扫过的区域内。
function insideSegment(x, y, from, to, margin) {
  if (margin < 0) return false;
  if ((x === from[0] && y === from[1]) || (x === to[0] && y === to[1])) return true;
  const dx = to[0] - from[0],
    dy = to[1] - from[1];
  const px = x - from[0],
    py = y - from[1];
  const length = dx * dx + dy * dy;
  const t = length ? Math.min(1, Math.max(0, (px * dx + py * dy) / length)) : 0;
  return (px - t * dx) ** 2 + (py - t * dy) ** 2 <= margin * margin;
}

function insideCut({ points, radius }, x, y, inset = 0) {
  radius -= inset;
  for (let i = points.length === 1 ? 0 : 1; i < points.length; i++) {
    if (insideSegment(x, y, points[Math.max(0, i - 1)], points[i], radius)) return true;
  }
  return false;
}

// 只排除两端都在扩张包围盒同一侧的线段，避免漏掉从外部穿越的轨迹。
export function outsideInk(stroke, radius, bounds) {
  const left = bounds[0] + stroke.dx - radius;
  const top = bounds[1] + stroke.dy - radius;
  const right = bounds[2] + stroke.dx + radius;
  const bottom = bounds[3] + stroke.dy + radius;
  return (a, b) =>
    (a[0] < left && b[0] < left) ||
    (a[0] > right && b[0] > right) ||
    (a[1] < top && b[1] < top) ||
    (a[1] > bottom && b[1] > bottom);
}

// 同一条旧线段扫出的区域是凸的，两个端圆都在其中才可跳过整段。
function alreadyCut(stroke, { points, radius }, bounds) {
  const outside = outsideInk(stroke, radius, bounds);
  let hint = 0;
  segments: for (let i = points.length === 1 ? 0 : 1; i < points.length; i++) {
    const a = points[Math.max(0, i - 1)],
      b = points[i];
    if (outside(a, b)) continue;
    const ax = a[0] - stroke.dx,
      ay = a[1] - stroke.dy;
    const bx = b[0] - stroke.dx,
      by = b[1] - stroke.dy;
    for (const cut of stroke.cuts) {
      const margin = cut.radius - radius;
      if (margin < 0) continue;
      const old = cut.points;
      const count = Math.max(1, old.length - 1);
      // 重复擦过长线时，优先检查上一处命中的两侧，兼顾原路返回。
      for (let j = 0; j < count; j++) {
        const offset = j % 2 ? (j + 1) / 2 : -j / 2;
        const k = (hint + count + offset) % count;
        const from = old[k],
          to = old[k + 1] ?? from;
        if (insideSegment(ax, ay, from, to, margin) && insideSegment(bx, by, from, to, margin)) {
          hint = k;
          continue segments;
        }
      }
    }
    return false;
  }
  return true;
}

// 只跳过确定分离的段，贴边和已有切口仍按原精度检测。
function missesGroup(groups, index, left, top, right, bottom) {
  return (
    groups[index] > right ||
    groups[index + 1] > bottom ||
    groups[index + 2] < left ||
    groups[index + 3] < top
  );
}

// 每组首尾的二次曲线与相邻组共享中点，外框需包含两侧的控制点和最后的闭合边。
const fixedGroups = new WeakMap();
const controlStride = 12 * 2;
function controlGroups(controls) {
  let groups = fixedGroups.get(controls);
  if (groups) return groups;
  const length = controls.length;
  groups = new Float64Array(Math.ceil(length / controlStride) * 4);
  for (let i = 0, k = 0; i < length; i += controlStride, k += 4) {
    const end = Math.min(length, i + controlStride);
    let left = Infinity,
      top = Infinity,
      right = -Infinity,
      bottom = -Infinity;
    for (let j = Math.max(0, i - 2); j <= end; j += 2) {
      const at = j === length ? 0 : j;
      const x = controls[at],
        y = controls[at + 1];
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x);
      bottom = Math.max(bottom, y);
    }
    groups[k] = left;
    groups[k + 1] = top;
    groups[k + 2] = right;
    groups[k + 3] = bottom;
  }
  fixedGroups.set(controls, groups);
  return groups;
}

// 二次曲线始终位于控制三角形内。逐段检查外接盒和橡皮扫过的胶囊，临界位置保留原来的像素复核。
function outsideFixed(stroke, mask) {
  const { geometry, dx, dy } = stroke;
  const controls = controlsOf(geometry);
  if (!controls || mask.points.length > 8) return false;
  const groups = controls.length > controlStride ? controlGroups(controls) : null;
  const [left, top, right, bottom] = geometry.bounds;
  const tolerance =
    0.01 + Math.max(Math.abs(left), Math.abs(top), Math.abs(right), Math.abs(bottom)) * 1e-6;
  const radius = mask.radius + tolerance;
  for (let k = mask.points.length > 1 ? 1 : 0; k < mask.points.length; k++) {
    const a = mask.points[Math.max(0, k - 1)],
      b = mask.points[k];
    const x = a[0] - dx,
      y = a[1] - dy,
      ux = b[0] - a[0],
      uy = b[1] - a[1];
    const minX = Math.min(x, x + ux) - radius,
      maxX = Math.max(x, x + ux) + radius;
    const minY = Math.min(y, y + uy) - radius,
      maxY = Math.max(y, y + uy) + radius;
    const len = ux * ux + uy * uy;
    const near = (x0, y0, cx, cy, x1, y1, depth) => {
      const l = Math.min(x0, cx, x1),
        r = Math.max(x0, cx, x1);
      if (l > maxX || r < minX) return false;
      const t = Math.min(y0, cy, y1),
        d = Math.max(y0, cy, y1);
      if (t > maxY || d < minY) return false;
      const vx = (l + r) / 2 - x,
        vy = (t + d) / 2 - y;
      const q = len ? Math.max(0, Math.min(1, (vx * ux + vy * uy) / len)) : 0;
      const gap = (vx - q * ux) ** 2 + (vy - q * uy) ** 2;
      if (gap <= radius * radius) return true;
      if (gap > (radius + 0.5 * Math.sqrt((r - l) ** 2 + (d - t) ** 2)) ** 2) return false;
      if (!depth) return true;
      const ax = (x0 + cx) / 2,
        ay = (y0 + cy) / 2,
        bx = (x1 + cx) / 2,
        by = (y1 + cy) / 2;
      const mx = (ax + bx) / 2,
        my = (ay + by) / 2;
      return near(x0, y0, ax, ay, mx, my, depth - 1) || near(mx, my, bx, by, x1, y1, depth - 1);
    };
    for (let start = 0, p = 0; start < controls.length; start += controlStride, p += 4) {
      if (groups && missesGroup(groups, p, minX, minY, maxX, maxY)) continue;
      const end = Math.min(start + controlStride, controls.length);
      let prevX = start ? (controls[start - 2] + controls[start]) / 2 : controls[0];
      let prevY = start ? (controls[start - 1] + controls[start + 1]) / 2 : controls[1];
      for (let i = start; i < end; i += 2) {
        const j = i + 2 === controls.length ? 0 : i + 2;
        const cx = controls[i],
          cy = controls[i + 1];
        const nextX = (cx + controls[j]) / 2,
          nextY = (cy + controls[j + 1]) / 2;
        if (near(prevX, prevY, cx, cy, nextX, nextY, 6)) return false;
        prevX = nextX;
        prevY = nextY;
      }
      if (end === controls.length && near(prevX, prevY, prevX, prevY, controls[0], controls[1], 6))
        return false;
    }
  }
  return true;
}

// 压感笔按采样圆外框分组，首段还要包含上一组的末圆。
const rowBounds = new WeakMap();
const rowStride = 16 * 4;
function sampleGroups(rows) {
  let bounds = rowBounds.get(rows);
  if (bounds) return bounds;
  bounds = new Float64Array(Math.ceil(rows.length / rowStride) * 4);
  for (let i = 0, p = 0; i < rows.length; i += rowStride, p += 4) {
    bounds.set(
      strokeBounds(rows, undefined, Math.max(i - 4, 0), Math.min(rows.length, i + rowStride)),
      p
    );
  }
  rowBounds.set(rows, bounds);
  return bounds;
}

// 压感笔的每段是相邻采样圆的凸包。分离轴能排除整段，落在两圆内部的可见点能确认命中。
function pressureContact(rows, stroke, mask, bounds, visible, pixel) {
  const [left, top, right, bottom] = bounds;
  const tolerance =
    0.01 + Math.max(Math.abs(left), Math.abs(top), Math.abs(right), Math.abs(bottom)) * 1e-6;
  const inset = tolerance + pixel / 8;
  const groups = rows.length > rowStride ? sampleGroups(rows) : null;
  let first = rows.length,
    end = 0;
  for (let k = mask.points.length > 1 ? 1 : 0; k < mask.points.length; k++) {
    const a = mask.points[Math.max(0, k - 1)],
      b = mask.points[k];
    const x = a[0] - stroke.dx,
      y = a[1] - stroke.dy,
      dx = b[0] - a[0],
      dy = b[1] - a[1];
    const length = dx * dx + dy * dy;
    const radius = mask.radius + tolerance;
    const minX = Math.min(x, x + dx) - radius,
      maxX = Math.max(x, x + dx) + radius;
    const minY = Math.min(y, y + dy) - radius,
      maxY = Math.max(y, y + dy) + radius;
    for (let start = 0, p = 0; start < rows.length; start += rowStride, p += 4) {
      if (groups && missesGroup(groups, p, minX, minY, maxX, maxY)) continue;
      const stop = Math.min(start + rowStride, rows.length);
      for (let i = start; i < stop; i += 4) {
        const prev = Math.max(0, i - 4),
          ax = rows[prev],
          ay = rows[prev + 1],
          ar = rows[prev + 2] / 2;
        const px = rows[i],
          py = rows[i + 1],
          r = rows[i + 2] / 2;
        if (
          (px + r < minX && ax + ar < minX) ||
          (px - r > maxX && ax - ar > maxX) ||
          (py + r < minY && ay + ar < minY) ||
          (py - r > maxY && ay - ar > maxY)
        )
          continue;
        const t = length ? Math.max(0, Math.min(1, ((px - x) * dx + (py - y) * dy) / length)) : 0;
        const u = x + t * dx,
          v = y + t * dy,
          nx = px - u,
          ny = py - v;
        const d = Math.sqrt(nx * nx + ny * ny);
        // 橡皮中心段在最近点法线的背面，两个采样圆都在外侧时切线之间也没有交集。
        if (d > r + radius && (ax - u) * nx + (ay - v) * ny > (ar + radius) * d) continue;
        // 用较大的采样半径包住整段。橡皮两端都在扩张后的带状区同侧之外才排除。
        const sx = px - ax,
          sy = py - ay,
          from = sx * (y - ay) - sy * (x - ax),
          to = from + sx * dy - sy * dx,
          limit = (Math.max(ar, r) + radius) * Math.sqrt(sx * sx + sy * sy);
        if ((from > limit && to > limit) || (from < -limit && to < -limit)) continue;
        first = Math.min(first, prev);
        end = Math.max(end, i + 4);
        if (d > 0 && Math.min(r, mask.radius) > inset && d + 2 * inset < r + mask.radius) {
          const offset = Math.max(0, Math.min(1, (d + r - mask.radius) / (2 * d)));
          if (visible(px - offset * nx, py - offset * ny)) return true;
        }
      }
    }
  }
  return end ? { first, end } : false;
}

// 只在笔和橡皮的交集取样。空白区擦过一笔不应把整张平板画布逐笔读回。
export function touchesStroke(stroke, mask, filter, config, canvas, ctx, region, viewport) {
  const { ratio, scale, x, y } = viewport;
  const geometry = strokeGeometry(stroke, filter, config);
  const { rows, bounds } = geometry;
  // 单个圆或直线切口可直接判定整笔是否被覆盖，抗锯齿既可能留下虚边，也可能吃掉细小余量。
  if (
    rows &&
    !mask &&
    stroke.cuts.length === 1 &&
    !stroke.cuts[0].transform &&
    stroke.cuts[0].points.length <= 2
  ) {
    const { points, radius } = stroke.cuts[0];
    for (let i = 0; i < rows.length; i += 4) {
      if (!insideSegment(rows[i], rows[i + 1], points[0], points.at(-1), radius - rows[i + 2] / 2))
        return true;
    }
    return false;
  }
  const [x1, y1, x2, y2] = bounds;
  const left = Math.max(x1 + stroke.dx, region?.[0] ?? -Infinity);
  const right = Math.min(x2 + stroke.dx, region?.[2] ?? Infinity);
  const top = Math.max(y1 + stroke.dy, region?.[1] ?? -Infinity);
  const bottom = Math.min(y2 + stroke.dy, region?.[3] ?? Infinity);
  if (left > right || top > bottom) return false;
  if (
    mask?.points &&
    !mask.transform &&
    !mask.contains &&
    stroke.cuts.length &&
    stroke.cuts.every(cut => !cut.transform) &&
    alreadyCut(stroke, mask, bounds)
  )
    return false;
  const x0 = Math.floor((x + left * scale) * ratio) - 1;
  const y0 = Math.floor((y + top * scale) * ratio) - 1;
  const endX = Math.ceil((x + right * scale) * ratio) + 1;
  const endY = Math.ceil((y + bottom * scale) * ratio) + 1;
  // 全笔可见性不确定时保留原笔，避免缩放或屏幕外区域导致误删。
  if (!mask && (x0 < 0 || y0 < 0 || endX > canvas.width || endY > canvas.height)) return true;
  // 可见中心线上任一点被覆盖即为命中。仅擦到笔边或已有切口时再检查像素。
  ctx.resetTransform();
  const centerX = (left + right) / 2 - stroke.dx,
    centerY = (top + bottom) / 2 - stroke.dy;
  const erased = (px, py) =>
    stroke.cuts.some(cut =>
      stroke.kind === "fixed"
        ? (!cut.transform && cut.points.length <= 8 && insideCut(cut, px, py, 0.01)) ||
          ctx.isPointInPath(cut.shape, px, py)
        : cut.transform
          ? ctx.isPointInPath(cut.shape, px, py)
          : insideCut(cut, px, py)
    );
  function visible(px, py) {
    const worldX = px + stroke.dx,
      worldY = py + stroke.dy;
    if (worldX < left || worldX > right || worldY < top || worldY > bottom) return false;
    if (viewport.visible && !viewport.visible(worldX, worldY)) return false;
    if (
      mask &&
      ((x + worldX * scale) * ratio < 0 ||
        (x + worldX * scale) * ratio >= canvas.width ||
        (y + worldY * scale) * ratio < 0 ||
        (y + worldY * scale) * ratio >= canvas.height ||
        !(mask.contains ? mask.contains(worldX, worldY) : insideCut(mask, worldX, worldY)))
    )
      return false;
    return !erased(px, py);
  }
  // 固定轮廓没有中心线。先验证橡皮中心和内圈，细边和旧切口仍走精确交集。
  if (stroke.kind === "fixed" && mask?.points) {
    const { outline } = geometry;
    const [mx, my] = mask.points.at(-1);
    const px = mx - stroke.dx,
      py = my - stroke.dy;
    const center = ctx.isPointInPath(outline, px, py);
    if (center && visible(px, py)) return true;
    if (!center && !mask.transform && !mask.contains && outsideFixed(stroke, mask)) return false;
    const hit = (u, v) => visible(u, v) && ctx.isPointInPath(outline, u, v);
    const r = mask.radius * 0.8;
    if (hit(px - r, py) || hit(px + r, py) || hit(px, py - r) || hit(px, py + r)) return true;
  }
  let firstRow = 0,
    endRow = rows?.length ?? 0;
  if (
    rows &&
    mask?.points?.length &&
    mask.points.length <= 8 &&
    !mask.contains &&
    !mask.transform
  ) {
    const result = pressureContact(rows, stroke, mask, bounds, visible, 1 / (ratio * scale));
    if (typeof result === "boolean") return result;
    // 可能相交的区间包含两端采样圆和中间的折返段。只有它们的中心线需要逐点核对。
    firstRow = result.first;
    endRow = result.end;
  }
  for (let i = firstRow; i < endRow; i += 4) {
    if (visible(rows[i], rows[i + 1])) return true;
    if (i === firstRow || !region) continue;
    const px = rows[i - 4],
      py = rows[i - 3],
      dx = rows[i] - px,
      dy = rows[i + 1] - py;
    const len = dx * dx + dy * dy;
    if (!len) continue;
    const fraction = ((centerX - px) * dx + (centerY - py) * dy) / len;
    if (fraction <= 0 || fraction >= 1) continue;
    const mx = px + dx * fraction,
      my = py + dy * fraction;
    if (visible(mx, my)) return true;
    if (!erased(mx, my)) continue;
    // 两次擦除稍有错位时，交集中心仍在旧切口内。先检查沿中心线离开切口的位置。
    for (const end of [0, 1]) {
      if (erased(px + dx * end, py + dy * end)) continue;
      let inside = fraction,
        outside = end;
      while ((outside - inside) ** 2 * len > (1 / 64) ** 2) {
        const mid = (inside + outside) / 2;
        if (erased(px + dx * mid, py + dy * mid)) inside = mid;
        else outside = mid;
      }
      if (visible(px + dx * outside, py + dy * outside)) return true;
    }
  }
  // 只缩小点查询范围。栅格化仍用整笔，裁短路径会改变相切像素的覆盖。
  const localOutline =
    geometry.detailed && (endRow - firstRow) * 2 < rows.length
      ? pressureOutline(rows, endRow, new Path2D(), firstRow)
      : undefined;
  const { outline } = geometry;
  const hitOutline = localOutline ?? outline;
  const tile = 256;
  if (ctx.canvas.width !== tile || ctx.canvas.height !== tile) {
    ctx.canvas.width = tile;
    ctx.canvas.height = tile;
  }
  ctx.resetTransform();
  for (let v = Math.max(0, y0); v < Math.min(endY, canvas.height); v += tile) {
    for (let u = Math.max(0, x0); u < Math.min(endX, canvas.width); u += tile) {
      const width = Math.min(tile, endX - u, canvas.width - u);
      const height = Math.min(tile, endY - v, canvas.height - v);
      ctx.clearRect(0, 0, width, height);
      ctx.save();
      // 只合成本次读取的整数像素矩形，切口仍按原路径独立抗锯齿。
      ctx.beginPath();
      ctx.rect(0, 0, width, height);
      ctx.clip();
      ctx.setTransform(scale * ratio, 0, 0, scale * ratio, x * ratio - u, y * ratio - v);
      ctx.save();
      ctx.translate(stroke.dx, stroke.dy);
      ctx.fill(outline);
      ctx.globalCompositeOperation = "destination-out";
      for (const cut of stroke.cuts) ctx.fill(cut.shape);
      ctx.restore();
      // 若先 clip，已有切口也会被同一抗锯齿边缘裁掉一部分，导致透明区域误命中。
      if (mask) {
        ctx.globalCompositeOperation = "destination-in";
        ctx.fill(mask.shape);
      }
      ctx.restore();
      const data = ctx.getImageData(0, 0, width, height).data;
      // 抗锯齿可能让同一像素的两侧分别含有墨迹和橡皮。删除前必须在同一位置验证两者。
      const unit = 1 / (ratio * scale);
      const steps = Math.min(32, Math.max(2, Math.ceil(unit * 16)));
      const intersectsPixel = (index, start, stride) => {
        const pixel = (index - 3) / 4;
        const px = (u + (pixel % width) - x * ratio) * unit - stroke.dx;
        const py = (v + Math.floor(pixel / width) - y * ratio) * unit - stroke.dy;
        for (let a = start; a < steps; a += stride) {
          for (let b = start; b < steps; b += stride) {
            const sx = px + ((a + 0.5) * unit) / steps,
              sy = py + ((b + 0.5) * unit) / steps;
            if (visible(sx, sy) && ctx.isPointInPath(hitOutline, sx, sy)) return true;
          }
        }
        return false;
      };
      // 先在覆盖较深的像素试探原网格的子集，找不到交点时仍检查全部候选。
      if (mask && steps >= 4) {
        let best = 3;
        for (let j = 7; j < data.length && data[best] < 240; j += 4)
          if (data[j] > data[best]) best = j;
        if (!data[best]) continue;
        if (intersectsPixel(best, 1, Math.max(2, steps >> 2))) return true;
      }
      for (let i = 3; i < data.length; i += 4) {
        if (data[i] && (!mask || intersectsPixel(i, 0, 1))) return true;
      }
    }
  }
  return false;
}
