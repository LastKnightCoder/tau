import assert from "node:assert/strict";
import { strokeBounds } from "../../../../../packages/ink/validation/paper.mjs";
import { createFilter } from "../../../../../packages/ink/validation/shared.mjs";
import { decode } from "./facts.mjs";
import { visible } from "./board.mjs";

// 只验本轮水平直线的中心线和垂直切口。保守包围盒来自共用 Wasm 轮廓。
export function indexFor(wasm) {
  const filter = createFilter(wasm);
  const cache = new Map(),
    index = new Map(),
    groups = new Map();
  let recomputed = 0;
  function replace(id, data) {
    for (const key of groups.get(id) ?? []) index.delete(key);
    const rows = visible(data);
    groups.set(
      id,
      rows.map(r => r.id)
    );
    for (const { x, y, cuts, ...fact } of rows) {
      let shape = cache.get(fact.id);
      if (!shape) {
        const pen = decode(fact);
        const contour = filter.envelope(filter(pen.rows, pen.brush));
        shape = { bounds: strokeBounds(contour), left: contour[0], right: contour.at(-4) };
        cache.set(fact.id, shape);
        recomputed++;
      }
      const bounds = shape.bounds.map((v, i) => v + (i % 2 ? y : x));
      const holes = cuts.map(({ points, radius }) => {
        const cx = points[0][0] + x;
        assert.deepEqual(points, [
          [cx - x, 80],
          [cx - x, 120],
        ]);
        return [cx - radius, cx + radius];
      });
      index.set(fact.id, {
        bounds,
        holes,
        left: shape.left + x,
        right: shape.right + x,
        y: y + 100,
      });
    }
    return rows.length;
  }
  function build(board) {
    for (const node of board.read().pages[0].children) replace(node.id, node.data);
  }
  function hit(id, x, y) {
    const s = index.get(id);
    return Boolean(
      s && s.y === y && x >= s.left && x <= s.right && !s.holes.some(([l, r]) => l <= x && x <= r)
    );
  }
  return {
    build,
    replace,
    index,
    hit,
    get recomputed() {
      return recomputed;
    },
  };
}
