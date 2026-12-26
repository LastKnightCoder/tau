export function trace(count, point, hz = 120) {
  const rows = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    const [x, y, pressure = -1] = point(i);
    rows.set([x, y, pressure, (i * 1000) / hz], i * 4);
  }
  return rows;
}

export function signals() {
  return {
    dot: trace(1, () => [7, 9, 0]),
    pressure: trace(121, i => [i * 3, 0, i / 120]),
    slow: trace(481, i => [i / 4, 0.8 * Math.sin(i * 1.7) + 0.3 * Math.sin(i * 2.4)]),
    fast: trace(241, i => [i * 4, 0]),
    corner: trace(121, i => [Math.min(i, 60) * 4, Math.max(0, i - 60) * 4]),
    long: trace(2049, i => [i / 3, Math.sin(i / 24) * 15, (i % 101) / 100]),
    duplicate: new Float32Array([0, 0, 0.5, 0, 0, 0, 1, 0, 1, 0, 0, 8, 2, 1, -1, 9]),
  };
}

export function compareSignals(filter, options) {
  const measure = signals();
  const slow = filter(measure.slow, options);
  const fast = filter(measure.fast, options);
  const corner = filter(measure.corner, options);
  let error = 0,
    lag = 0,
    nearest = Infinity;
  for (let i = 120; i < slow.length / 4; i++) error += slow[i * 4 + 1] ** 2;
  for (let i = 120; i < fast.length / 4; i++) lag += i * 4 - fast[i * 4];
  for (let i = 0; i < corner.length; i += 4)
    nearest = Math.min(nearest, Math.hypot(corner[i] - 240, corner[i + 1]));
  return {
    lateralRms: Math.sqrt(error / (slow.length / 4 - 120)),
    lag: lag / (fast.length / 4 - 120),
    nearestCorner: nearest,
    tailDistance: Math.hypot(corner.at(-4) - 240, corner.at(-3) - 240),
  };
}
