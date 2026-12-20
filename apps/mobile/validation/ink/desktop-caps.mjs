export default async page =>
  page.evaluate(async () => {
    const { capInputs } = await import("/docs/tasks/whiteboard-pdf-ink/lab/fidelity.mjs");
    const { outline } = await import("/packages/ink/validation/paper.mjs");
    const { createFilter } = await import("/packages/ink/validation/shared.mjs");
    const { steadyMotion, fineMotion } = await import("/packages/ink/validation/session.mjs");
    const filter = createFilter(await (await fetch("./core.wasm")).arrayBuffer());
    const canvas = document.getElementById("paper");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });

    // 从几何中心沿空白像素向四周走。已知理想闭环应当把起点包在纸面内部。
    function escapes() {
      const { width: w, height: h } = canvas;
      const pixels = ctx.getImageData(0, 0, w, h).data;
      const todo = [(w * h) / 2 + w / 2];
      if (pixels[todo[0] * 4 + 3] >= 128) throw Error("中心被覆盖，样本不适合检查闭合");
      while (todo.length) {
        const p = todo.pop();
        if (p < w || p >= w * (h - 1) || p % w === 0 || p % w === w - 1) return true;
        for (const n of [p - 1, p + 1, p - w, p + w]) {
          if (pixels[n * 4 + 3] >= 128) continue;
          pixels[n * 4 + 3] = 255;
          todo.push(n);
        }
      }
      return false;
    }
    const rows = [];
    for (const scale of [1, 2, 6]) {
      canvas.width = 40 * scale;
      canvas.height = 32 * scale;
      for (const brush of [{ mode: 0 }, steadyMotion, fineMotion]) {
        for (const response of [0, 0.95]) {
          const summary = {
            scale,
            mode: brush.mode,
            response,
            open: 0,
            closed: 0,
            leak: 0,
            filled: 0,
            examples: [],
          };
          for (const { samples, closed, hz, duration, phase, shape, direction } of capInputs()) {
            const path = outline(filter(samples, { ...brush, width: 2, response }));
            for (const offset of [0, 0.5]) {
              ctx.resetTransform();
              ctx.clearRect(0, 0, canvas.width, canvas.height);
              ctx.setTransform(scale, 0, 0, scale, -180 * scale + offset, -184 * scale + offset);
              ctx.fill(path);
              summary[closed ? "closed" : "open"]++;
              if (escapes() === closed) {
                summary[closed ? "leak" : "filled"]++;
                if (summary.examples.length < 2)
                  summary.examples.push({ hz, duration, phase, shape, direction, offset });
              }
            }
          }
          rows.push(summary);
        }
      }
    }
    return rows;
  });
