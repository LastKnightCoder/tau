// prepare 后再取视图，避免内存增长使旧地址失效。
export function createFilter(bytes) {
  const module = bytes instanceof WebAssembly.Module ? bytes : new WebAssembly.Module(bytes);
  const filter = bindFilter(new WebAssembly.Instance(module));
  filter.fork = () => createFilter(module);
  return filter;
}

export function bindFilter(instance) {
  const engine = instance.exports;
  const { memory, prepare, process, envelope, edge_ptr, shortened_line } = engine;
  const filter = (
    samples,
    { mode = 2, width = 6, response = 0.8, beta = 0.075, curve = 1 } = {},
    reset = true
  ) => {
    if (!samples.length || samples.length % 4) throw Error("每个样本需要四个分量");
    const addr = prepare(samples.length / 4, 0);
    if (!addr) throw Error("批量大小超出上限");
    new Float32Array(memory.buffer, addr, samples.length).set(samples);
    if (!process(mode, width, response, beta, reset, curve, 0)) throw Error("非法笔迹输入");
    return new Float32Array(memory.buffer, addr, samples.length).slice();
  };
  filter.shortenedLine = (samples, filtered, brush) => {
    if (samples.length < 8 || samples.length > 128 || samples.at(-2) !== 0) return false;
    filtered ??= filter(samples, brush);
    const addr = prepare(samples.length / 4, 0);
    if (!addr || samples.length % 4) throw Error("无效的短笔数据");
    new Float32Array(memory.buffer, addr, samples.length).set(samples);
    return Boolean(shortened_line(filtered.at(-4), filtered.at(-3), filtered.at(-2)));
  };
  filter.fitShape = (samples, zoom) => {
    if (samples.length < 8 || samples.length % 4 || samples.length > 4096 * 4) return null;
    loadEdge(samples);
    const length = engine.fit_shape(zoom);
    return length ? new Float32Array(memory.buffer, edge_ptr(), length).slice() : null;
  };
  function loadEdge(rows) {
    const addr = prepare(rows.length / 4, 0);
    if (!addr || rows.length % 4) throw Error("无效的轮廓数据");
    new Float32Array(memory.buffer, addr, rows.length).set(rows);
  }
  function applyMotion(stable, reset, brush) {
    if (!brush?.motionScale || !brush.response) return stable;
    const length = engine.motion_tip(stable, reset, brush.width, brush.response, brush.motionScale);
    if (length < 0) throw Error("无法生成模拟笔锋");
    return length;
  }
  filter.envelope = (rows, mode, motion) => {
    loadEdge(rows);
    const length = envelope(mode);
    if (!length) throw Error("无法生成笔迹轮廓");
    applyMotion(length, true, motion);
    return new Float32Array(memory.buffer, edge_ptr(), engine.edge_len()).slice();
  };
  // 预览独占一个实例。保留已滤波的衔接点，只写入本批新增采样。
  // 返回的视图只在下一次调用 Wasm 之前有效，持久几何仍走上面的独立拷贝。
  filter.preview = (raw, offset, brush, refine, end = raw.length) => {
    const { mode, width, response, beta, curve } = brush;
    const count = end - offset;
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
    const committed = applyMotion(stable, offset === 0, raw[2] === -1 ? brush : undefined);
    return {
      stable: committed,
      rows: new Float32Array(memory.buffer, edge_ptr(), engine.edge_len()),
    };
  };
  return filter;
}
