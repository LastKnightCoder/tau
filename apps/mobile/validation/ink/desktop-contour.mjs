export default async page =>
  page.evaluate(async () => {
    const { MarkerTiles } = await import("/packages/ink/src/canvas.mjs");
    const { makeStroke } = await import("/packages/ink/validation/fixtures.mjs");
    const { view, drawPage } = await import("/packages/ink/validation/paper.mjs");
    const { createFilter } = await import("/packages/ink/src/wasm.mjs");
    const { trace } = await import("/packages/ink/validation/shared.mjs");
    const { steadyMotion } = await import("/packages/ink/validation/session.mjs");
    const filter = createFilter(await (await fetch("./core.wasm")).arrayBuffer());
    const canvas = document.getElementById("paper");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const data = () => ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const result = [];
    for (const scale of [1, 1.6, 2]) {
      canvas.style.width = 960 * scale + "px";
      canvas.style.height = 500 * scale + "px";
      const v = view(canvas);
      const k = v.scale * v.ratio;
      for (const retrace of [false, true]) {
        const input = trace(
          retrace ? 481 : 241,
          i => {
            const x = 80 + (i > 240 ? 480 - i : i) * (800 / 240);
            return [x, 250 + (x - 480) * 0.3];
          },
          240
        );
        const rows = filter(input, { ...steadyMotion, width: 21, response: 0 });
        ctx.resetTransform();
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        drawPage(
          canvas,
          document.createElement("canvas"),
          filter,
          { ...steadyMotion, width: 6, response: 0 },
          [makeStroke(input, "high", 0)],
          { time: Infinity, colors: ["#f4b42c"], selected: new Set() }
        );
        ctx.resetTransform();
        const ref = data();
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        for (const size of [1, 4, 17, 481]) {
          const active = new MarkerTiles(canvas, view(canvas), "#f4b42c", 0.43);
          for (let i = 0; i < rows.length; i += size * 4)
            active.append(i, rows.slice(i, i + size * 4));
          const pixels = data();
          let maxDelta = 0,
            deltaPixels = 0,
            deltaMass = 0,
            area = 0,
            gaps = 0,
            extra = 0,
            maxAlpha = 0;
          for (let i = 3; i < ref.length; i += 4) {
            const a = ref[i],
              b = pixels[i],
              d = Math.abs(a - b);
            if (a || b) area++;
            if (d > 2) deltaPixels++;
            maxAlpha = Math.max(maxAlpha, b);
            maxDelta = Math.max(maxDelta, d);
            deltaMass += d;
            const p = (i - 3) / 4,
              x = ((p % canvas.width) + 0.5) / k,
              y = (Math.floor(p / canvas.width) + 0.5) / k;
            if (x > 100 && x < 860) {
              const dist = Math.abs(y - 250 - (x - 480) * 0.3) / Math.sqrt(1.09);
              if (dist < 10.5 - 2 / k && b < 107) gaps++;
              if (dist > 10.5 + 2 / k && b > 2) extra++;
            }
          }
          active.clear();
          if (data().some(x => x !== 0)) throw Error("取消后遗留像素");
          result.push({
            flattened: active.flattened,
            scale: k,
            retrace,
            size,
            maxDelta,
            maxAlpha,
            deltaPixels,
            area,
            deltaMass,
            gaps,
            extra,
          });
        }
      }
    }
    // 在狭窄范围内反复绕圈，超过单块路径容量后仍应只有一层。
    const circle = trace(721, i => [480 + 4 * Math.cos(i / 13), 250 + 4 * Math.sin(i / 13)], 240);
    const points = filter(circle, { ...steadyMotion, width: 21, response: 0 });
    const mark = new MarkerTiles(canvas, view(canvas), "#f4b42c", 0.43);
    for (let i = 0; i < points.length; i += 16) mark.append(i, points.slice(i, i + 16));
    const center = ctx.getImageData(
      Math.floor(canvas.width / 2),
      Math.floor(canvas.height / 2),
      1,
      1
    ).data[3];
    mark.clear();
    if (Math.abs(center - 110) > 2 || data().some(Boolean)) throw Error("密集绕圈叠色或取消残留");
    return { result, center, flattened: mark.flattened };
  });
