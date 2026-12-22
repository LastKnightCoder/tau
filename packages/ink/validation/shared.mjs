export const contourMode = 9;
export const boundedMode = 10;
export const preciseMode = 11;
export const detailedMode = 12;
export const fineWritingMode = 13;
export const turnFollowMode = 14;
export const usesContour = (mode, tool) =>
  tool === "pen" && mode >= contourMode && mode <= turnFollowMode;
export const checkShortLine = (mode, tool) =>
  tool === "mono" || (tool === "pen" && (mode === 2 || usesContour(mode, tool)));

// 实验室与批量验证使用同一批量接口。prepare 后再取视图，避免内存增长使旧地址失效。
export function createFilter(bytes) {
  const module = bytes instanceof WebAssembly.Module ? bytes : new WebAssembly.Module(bytes);
  const engine = new WebAssembly.Instance(module).exports;
  const { memory, prepare, process, envelope, edge_ptr, shortened_line } = engine;
  const filter = (
    samples,
    { mode = 2, width = 6, response = 0.8, beta = 0.075, curve = 1 } = {},
    reset = true
  ) => {
    if (!samples.length || samples.length % 4) throw Error("每个样本需要四个分量");
    const addr = prepare(samples.length / 4, 0);
    if (!addr) throw Error("批量大小超出实验范围");
    new Float32Array(memory.buffer, addr, samples.length).set(samples);
    if (!process(mode, width, response, beta, reset, curve, 0)) throw Error("非法笔迹输入");
    return new Float32Array(memory.buffer, addr, samples.length).slice();
  };
  filter.fork = () => createFilter(module);
  filter.shortenedLine = (samples, filtered, brush) => {
    if (samples.length < 8 || samples.length > 128 || samples.at(-2) !== 0) return false;
    filtered ??= filter(samples, brush);
    const addr = prepare(samples.length / 4, 0);
    if (!addr || samples.length % 4) throw Error("无效的短笔数据");
    new Float32Array(memory.buffer, addr, samples.length).set(samples);
    return Boolean(shortened_line(filtered.at(-4), filtered.at(-3), filtered.at(-2)));
  };
  function loadEdge(rows) {
    const addr = prepare(rows.length / 4, 0);
    if (!addr || rows.length % 4) throw Error("无效的轮廓数据");
    new Float32Array(memory.buffer, addr, rows.length).set(rows);
  }
  filter.envelope = (rows, mode) => {
    loadEdge(rows);
    const length = envelope(mode);
    if (!length) throw Error("无法生成笔迹轮廓");
    return new Float32Array(memory.buffer, edge_ptr(), length).slice();
  };
  // 预览独占一个实例。保留已滤波的衔接点，只写入本批新增采样。
  // 返回的视图只在下一次调用 Wasm 之前有效，持久几何仍走上面的独立拷贝。
  filter.preview = (raw, offset, { mode, width, response, beta, curve }, refine) => {
    const count = raw.length - offset;
    if (count <= 0 || count % 4 || offset < 0 || offset % 4) throw Error("预览采样不完整");
    const previous = Math.min(refine ? 4 : 1, offset / 4);
    const addr = prepare(count / 4, previous);
    if (!addr) throw Error("预览采样超限");
    const batch = new Float32Array(memory.buffer, addr + previous * 16, count);
    for (let i = 0; i < count; i++) batch[i] = raw[offset + i];
    if (!process(mode, width, response, beta, offset === 0, curve, previous))
      throw Error("非法笔迹输入");
    if (!refine) {
      const rows = new Float32Array(memory.buffer, addr, count + 4 * previous);
      return { rows, stable: rows.length };
    }
    const stable = engine.envelope_tail(previous, mode);
    if (!stable) throw Error("无法生成增量轮廓");
    return { stable, rows: new Float32Array(memory.buffer, edge_ptr(), engine.edge_len()) };
  };
  function convert(text, packing, instance, method) {
    const { memory, packet_input, packet_output } = instance;
    const data = new TextEncoder().encode(text);
    const address = packet_input(data.length);
    if (!address) throw Error("互编稿超出容量");
    new Uint8Array(memory.buffer, address, data.length).set(data);
    const size = instance[method](packing);
    if (!size) throw Error("互编稿损坏或版本不支持");
    return new TextDecoder("utf-8", { fatal: true }).decode(
      new Uint8Array(memory.buffer, packet_output(), size)
    );
  }
  // 单笔沿用热实例。整页交换独占实例，避免将偶发大稿的缓冲区长期留在笔尖路径。
  filter.board = (text, packing) => convert(text, packing, engine, "board_convert");
  filter.transfer = (text, packing) =>
    convert(text, packing, new WebAssembly.Instance(module).exports, "packet_convert");
  return filter;
}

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
