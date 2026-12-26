// 保留首点和末段的闭合方式。画布命中直接使用同一条二次曲线路径。
export function fixedOutlinePath(points) {
  if (!Array.isArray(points) || points.length === 0) {
    return "";
  }

  if (points.length === 1) {
    const [x, y] = points[0];
    return `M ${x} ${y} Z`;
  }

  const controls = new Float64Array(points.length * 2);
  for (let i = 0; i < points.length; i++) {
    controls[2 * i] = points[i][0];
    controls[2 * i + 1] = points[i][1];
  }
  return outlinePath(controls);
}

function outlinePath(controls) {
  const path = ["M", controls[0], controls[1], "Q"];
  for (let i = 0; i < controls.length; i += 2) {
    const next = i + 2 === controls.length ? 0 : i + 2;
    const x = controls[i],
      y = controls[i + 1];
    path.push(x, y, (x + controls[next]) / 2, (y + controls[next + 1]) / 2);
  }
  path.push("Z");
  return path.join(" ");
}

const fixedControls = new WeakMap();
export function controlsOf(geometry) {
  return fixedControls.get(geometry);
}

function fixedCoordinates(points) {
  if (!Array.isArray(points) || points.length < 3) throw Error("固定轮廓不完整");
  const bounds = [Infinity, Infinity, -Infinity, -Infinity];
  const controls = new Float64Array(points.length * 2);
  let index = 0;
  for (const point of points) {
    if (!Array.isArray(point) || point.length !== 2 || !point.every(Number.isFinite))
      throw Error("固定轮廓坐标无效");
    const [x, y] = point;
    controls[index++] = x;
    controls[index++] = y;
    bounds[0] = Math.min(bounds[0], x);
    bounds[1] = Math.min(bounds[1], y);
    bounds[2] = Math.max(bounds[2], x);
    bounds[3] = Math.max(bounds[3], y);
  }
  if (bounds[0] === bounds[2] || bounds[1] === bounds[3]) throw Error("固定轮廓没有面积");
  return { bounds, controls };
}

// Path2D 不能在线程之间传递。传递同一套双精度控制点和路径，命中时再创建本地路径对象。
export function prepareFixedStroke(points) {
  const { bounds, controls } = fixedCoordinates(points);
  return { bounds, controls, path: outlinePath(controls) };
}

// 只有历史轮廓时不伪造时间、压力和中心线。原始点和编辑属性由宿主持有。
export function createFixedStroke(points, cuts = []) {
  const prepared =
    points?.controls instanceof Float64Array && typeof points.path === "string"
      ? points
      : fixedCoordinates(points);
  const bounds = prepared.bounds;
  let controls = prepared.controls,
    path = prepared.path,
    outline;
  const geometry = {
    bounds,
    get path() {
      if (path === undefined) {
        path = outlinePath(controls);
        controls = undefined;
      }
      return path;
    },
    get outline() {
      return (outline ??= new Path2D(this.path));
    },
  };
  // 长笔只保留路径，走通用命中流程。
  if (controls.length <= 2048) fixedControls.set(geometry, controls);
  if (path !== undefined) controls = undefined;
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
