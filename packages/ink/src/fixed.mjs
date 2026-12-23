// 保留首点和末段的闭合方式。画布命中直接使用同一条二次曲线路径。
export function fixedOutlinePath(points) {
  if (!Array.isArray(points) || points.length === 0) {
    return "";
  }

  if (points.length === 1) {
    const [x, y] = points[0];
    return `M ${x} ${y} Z`;
  }

  const [firstX, firstY] = points[0];
  let path = `M ${firstX} ${firstY} Q`;

  for (let i = 0; i < points.length; i++) {
    const [x0, y0] = points[i];
    const [x1, y1] = points[(i + 1) % points.length];
    const mx = (x0 + x1) / 2;
    const my = (y0 + y1) / 2;
    path += ` ${x0} ${y0} ${mx} ${my}`;
  }

  return `${path} Z`;
}

// 只有历史轮廓时不伪造时间、压力和中心线。原始点和编辑属性由宿主持有。
export function createFixedStroke(points, cuts = []) {
  if (!Array.isArray(points) || points.length < 3) throw Error("固定轮廓不完整");
  const bounds = [Infinity, Infinity, -Infinity, -Infinity];
  let controls = [];
  for (const point of points) {
    if (!Array.isArray(point) || point.length !== 2 || !point.every(Number.isFinite))
      throw Error("固定轮廓坐标无效");
    const [x, y] = point;
    controls.push([x, y]);
    bounds[0] = Math.min(bounds[0], x);
    bounds[1] = Math.min(bounds[1], y);
    bounds[2] = Math.max(bounds[2], x);
    bounds[3] = Math.max(bounds[3], y);
  }
  if (bounds[0] === bounds[2] || bounds[1] === bounds[3]) throw Error("固定轮廓没有面积");
  // 整板打开时只校验并记录边界。首次显示或命中后释放这份局部控制点。
  let path, outline;
  const geometry = {
    bounds,
    get path() {
      if (path === undefined) {
        path = fixedOutlinePath(controls);
        controls = undefined;
      }
      return path;
    },
    get outline() {
      return (outline ??= new Path2D(this.path));
    },
  };
  return { kind: "fixed", geometry, dx: 0, dy: 0, cuts };
}

// 沿轮廓点到最近原中心线段的向量改宽。始终以原轮廓为基准，反复调整不累计拟合误差。
export function adjustFixedWidth(outline, center, factor) {
  if (!Number.isFinite(factor) || factor <= 0 || center.length < 2)
    throw Error("缺少改宽所需的中心线或宽度");
  return outline.map(([x, y]) => {
    let best = Infinity,
      px = x,
      py = y;
    for (let i = 1; i < center.length; i++) {
      const a = center[i - 1],
        b = center[i];
      const dx = b[0] - a[0],
        dy = b[1] - a[1];
      const length = dx * dx + dy * dy;
      const t = length ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / length)) : 0;
      const u = a[0] + t * dx,
        v = a[1] + t * dy;
      const distance = (x - u) ** 2 + (y - v) ** 2;
      if (distance < best) {
        best = distance;
        px = u;
        py = v;
      }
    }
    return [px + (x - px) * factor, py + (y - py) * factor];
  });
}
