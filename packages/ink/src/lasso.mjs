// 一次圈选只建立一份画布坐标下的边界。长边单独保留，避免跨越过多条带时放大内存。
export function createLasso(points) {
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const [x, y] of points) {
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  // 来回划一条直线没有选区。不能用总有向面积判断，交叉环的面积可能抵消。
  const origin = points[0];
  const next = points.find(([x, y]) => x !== origin[0] || y !== origin[1]);
  if (
    !next ||
    !points.some(
      ([x, y]) =>
        Math.abs(
          (next[0] - origin[0]) * (y - origin[1]) - (next[1] - origin[1]) * (x - origin[0])
        ) > 1e-9
    )
  )
    return {
      points,
      bounds: [left, top, right, bottom],
      covers: () => false,
      contains: () => false,
      crosses: () => false,
    };
  const count = Math.min(64, Math.max(1, Math.ceil(Math.sqrt(points.length))));
  const bands = Array.from({ length: count }, () => []);
  const index = y =>
    Math.min(count - 1, Math.max(0, Math.floor(((y - top) * count) / (bottom - top || 1))));
  const long = [];
  for (let i = 0; i < points.length; i++) {
    const [x, y] = points[i],
      [u, v] = points[(i + 1) % points.length];
    if (x === u && y === v) continue;
    const edge = {
      x,
      y,
      dx: u - x,
      dy: v - y,
      minX: Math.min(x, u),
      maxX: Math.max(x, u),
      minY: Math.min(y, v),
      maxY: Math.max(y, v),
    };
    const start = index(edge.minY),
      end = index(edge.maxY);
    if (end - start > 6) long.push(edge);
    else for (let row = start; row <= end; row++) bands[row].push(edge);
  }

  function visit(y0, y1, accept) {
    if (y1 < top || y0 > bottom) return false;
    for (const edge of long) if (accept(edge)) return true;
    const end = index(y1);
    for (let row = index(y0); row <= end; row++) {
      for (const edge of bands[row]) if (accept(edge)) return true;
    }
    return false;
  }

  // 和 Canvas 默认的非零环绕规则一致，横边和公共顶点只计一次。
  function contains(x, y) {
    if (x < left || x > right || y < top || y > bottom) return false;
    let winding = 0;
    const onEdge = visit(y, y, e => {
      if (y < e.minY || y > e.maxY || x > e.maxX) return false;
      const side = e.dx * (y - e.y) - e.dy * (x - e.x);
      if (!side && x >= e.minX) return true;
      if (y < e.maxY && (e.dy > 0 ? side > 0 : side < 0)) winding += e.dy > 0 ? 1 : -1;
      return false;
    });
    return onEdge || winding !== 0;
  }

  // 只有边界附近的笔才需要沿中心线求交。凹多边形不能只看矩形四角。
  function covers(x0, y0, x1, y1) {
    if (x1 < left || x0 > right || y1 < top || y0 > bottom) return false;
    if (visit(y0, y1, e => e.minX <= x1 && e.maxX >= x0 && e.minY <= y1 && e.maxY >= y0))
      return null;
    return contains(x0, y0);
  }

  function crosses(x, y, u, v, visible) {
    const dx = u - x,
      dy = v - y;
    return visit(Math.min(y, v), Math.max(y, v), e => {
      if (e.maxX < Math.min(x, u) || e.minX > Math.max(x, u)) return false;
      const det = dx * e.dy - dy * e.dx;
      if (!det) return false;
      const along = ((e.x - x) * e.dy - (e.y - y) * e.dx) / det;
      if (along < 0 || along > 1) return false;
      const edge = ((e.x - x) * dy - (e.y - y) * dx) / det;
      return edge >= 0 && edge <= 1 && visible(x + dx * along, y + dy * along);
    });
  }
  return { points, bounds: [left, top, right, bottom], covers, contains, crosses };
}

export function adjustSelection(current, hits, action) {
  if (action !== "add" && action !== "subtract") return new Set(hits);
  const next = new Set(current);
  for (const item of hits) {
    if (action === "add") next.add(item);
    else next.delete(item);
  }
  return next;
}
