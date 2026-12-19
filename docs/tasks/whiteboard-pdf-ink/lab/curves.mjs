import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { trace } from "../../../../packages/ink/validation/shared.mjs";

const { getStroke } = createRequire(
  new URL("../../../../packages/whiteboard/package.json", import.meta.url)
)("perfect-freehand");

// 非均匀节点时间直接递推求值，检查相邻两端点之间的局部曲线。
function catmull(points, u, exponent) {
  const at = [0];
  for (let i = 1; i < 4; i++) {
    const distance = Math.hypot(...points[i].map((x, k) => x - points[i - 1][k]));
    if (!distance) throw new Error("需要先合并同位置样本");
    at.push(at[i - 1] + distance ** exponent);
  }
  const t = at[1] + (at[2] - at[1]) * u;
  const mix = (a, b, i, j) => a.map((x, k) => x + ((b[k] - x) * (t - at[i])) / (at[j] - at[i]));
  const [a, b, c] = [0, 1, 2].map(i => mix(points[i], points[i + 1], i, i + 1));
  return mix(mix(a, b, 0, 2), mix(b, c, 1, 3), 1, 2);
}

function spline([a, b, c, d], u) {
  return a.map(
    (x, k) =>
      ((1 - u) ** 3 * x +
        (3 * u ** 3 - 6 * u * u + 4) * b[k] +
        (-3 * u ** 3 + 3 * u * u + 3 * u + 1) * c[k] +
        u ** 3 * d[k]) /
      6
  );
}

function envelope(method) {
  const controls = [
    [0, 0],
    [100, 0],
    [101, 2],
    [101, 102],
  ];
  let error = 0;
  for (let i = 0; i <= 1000; i++) {
    const [x, y] = method(controls, i / 1000);
    error = Math.max(error, 100 - x, x - 101, -y, y - 2);
  }
  return { start: method(controls, 0), end: method(controls, 1), outside: error };
}

function widthOfOutline(force, simulatePressure) {
  const rows = Array.from({ length: 101 }, (_, i) => [i * 4, 0, force]);
  const ys = getStroke(rows, {
    size: 8,
    thinning: 0.6,
    smoothing: 0.5,
    streamline: 0.5,
    last: true,
    simulatePressure,
  })
    .filter(([x]) => x >= 180 && x <= 220)
    .map(([, y]) => y);
  if (!ys.length) throw Error("未采到中段轮廓");
  return Math.max(...ys) - Math.min(...ys);
}

export function curves(filter) {
  const overshoot = {
    uniform: envelope((pts, t) => catmull(pts, t, 0)),
    centripetal: envelope((pts, t) => catmull(pts, t, 0.5)),
    bSpline: envelope(spline),
  };
  const pressure = [0.1, 0.5, 0.9].map(input => ({
    input,
    simulated: widthOfOutline(input, true),
    actual: widthOfOutline(input, false),
  }));
  const coordinates = [0.25, 1, 4].map(scale => {
    const samples = trace(241, i => [i * 4 * scale, 0]);
    const settings = { mode: 2, width: 8, response: 1, beta: 0.075 };
    const end = rows => 960 - rows.at(-4) / scale;
    const baseLag = end(filter(samples, settings));
    const adjustedLag = end(filter(samples, { ...settings, beta: settings.beta / scale }));
    return { scale, baseLag, adjustedLag };
  });
  for (const entry of coordinates)
    assert.ok(Math.abs(entry.adjustedLag - coordinates[1].adjustedLag) < 0.001);
  return { overshoot, pressure, coordinates };
}
