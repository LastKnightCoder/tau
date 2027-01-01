import { svgPath } from "./svg.mjs";

// 拟合结果已经是最终中心线，不再用位置滤波和速度笔锋修饰尖角。
export function shapeBrush(width) {
  return { mode: 0, curve: 1, width, response: 0, beta: 0 };
}

export function shapePath(candidate, width, level) {
  const points = candidate.slice();
  for (let i = 2; i < points.length; i += 4) points[i] = width;
  return svgPath(points, level);
}

export function createShapeHold(raw, zoom, fit, preview) {
  let timer, anchorX, anchorY;
  let closed = false;
  let candidate = null;
  return {
    update() {
      if (closed || raw.length < 4) return;
      const x = raw.at(-4),
        y = raw.at(-3);
      // 从上次计时的锚点量距离，避免慢移时每一帧都被当作抖动。
      if (anchorX !== undefined && Math.hypot(x - anchorX, y - anchorY) * zoom <= 3) return;
      anchorX = x;
      anchorY = y;
      clearTimeout(timer);
      if (candidate) {
        candidate = null;
        preview(null);
      }
      if (raw.length < 8 || raw.length > 4096 * 4) return;
      const pending = setTimeout(() => {
        if (closed || timer !== pending) return;
        candidate = fit(raw, zoom);
        if (candidate) preview(candidate);
      }, 300);
      timer = pending;
    },
    close() {
      if (closed) return null;
      closed = true;
      clearTimeout(timer);
      return candidate;
    },
  };
}
