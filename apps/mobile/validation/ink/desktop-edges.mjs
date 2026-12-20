export default async page =>
  page.evaluate(async () => {
    const { naturalWriting, makeStroke } = await import("/packages/ink/validation/fixtures.mjs");
    const { createFilter } = await import("/packages/ink/validation/shared.mjs");
    const { naturalPen, smoothOutline, cutMask } =
      await import("/packages/ink/validation/session.mjs");
    const { outline, strokeBounds, paintStroke, renderRows, hitPoint, touchesStroke, eraseBounds } =
      await import("/packages/ink/validation/paper.mjs");
    const filter = createFilter(await (await fetch("./core.wasm")).arrayBuffer());
    const canvas = document.getElementById("paper");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const layer = document.createElement("canvas");

    // 单值波形的每一列是一段连续墨色，用覆盖长度与重心估计上下边界。
    function read(scale) {
      const { width, height } = canvas;
      const rgba = ctx.getImageData(0, 0, width, height).data;
      const top = [],
        bottom = [];
      let area = 0;
      for (let x = 12 * scale; x < width - 12 * scale; x++) {
        let sum = 0,
          moment = 0;
        for (let y = 0; y < height; y++) {
          const alpha = rgba[4 * (y * width + x) + 3] / 255;
          sum += alpha;
          moment += (y + 0.5) * alpha;
        }
        if (!sum) throw Error("笔身中断");
        area += sum;
        top.push((moment / sum - sum / 2) / scale);
        bottom.push((moment / sum + sum / 2) / scale);
      }
      let total = 0,
        n = 0;
      for (const side of [top, bottom])
        for (let j = scale; j < side.length - scale; j++) {
          total += (side[j - scale] + side[j + scale] - 2 * side[j]) ** 2;
          n++;
        }
      return { area: area / (scale * scale), rms: Math.sqrt(total / n) };
    }
    const result = [];
    const wave = naturalWriting(0).find(m => m.name === "wave").rows;
    const straight = wave.slice(),
      diagonal = wave.slice();
    for (let i = 0; i < wave.length; i += 4) {
      straight[i + 1] = 0;
      diagonal[i + 1] = 0.2 * (wave[i] - 765);
    }
    for (const [name, input, response] of [
      ["wave", wave, 0.95],
      ["arc", wave, 0],
      ["pressure", straight, 0.95],
      ["line", diagonal, 0],
    ]) {
      for (const scale of [1, 2, 4, 8]) {
        canvas.width = 300 * scale;
        canvas.height = 90 * scale;
        const samples = [];
        for (const profile of [naturalPen, smoothOutline]) {
          const center = filter(input, { ...profile, width: 9, response });
          const refine = profile.mode === smoothOutline.mode;
          const rows = refine ? filter.envelope(center) : center;
          ctx.resetTransform();
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          ctx.setTransform(scale, 0, 0, scale, -615 * scale, 45 * scale);
          paintStroke(ctx, layer, outline(rows), strokeBounds(rows), { color: "#000", refine });
          samples.push({ ...read(scale), points: rows.length / 4 });
        }
        const [before, after] = samples;
        result.push({ name, scale, before, after, reduction: 1 - after.rms / before.rms });
      }
    }
    // 同一笔切掉中段并平移，切口在重画和命中检查中都应为空。
    const mark = makeStroke(straight, "pen", 2);
    mark.brush = { ...smoothOutline, width: 9, response: 0.95 };
    mark.cuts = [
      cutMask(
        [
          [760, -10],
          [760, 10],
        ],
        6
      ),
    ];
    mark.dx = 4;
    const geometry = renderRows(filter, mark, mark.brush);
    canvas.width = 300;
    canvas.height = 90;
    ctx.translate(-615 + mark.dx, 45);
    paintStroke(ctx, layer, geometry.outline, geometry.bounds, {
      color: "#000",
      refine: true,
      cuts: mark.cuts,
    });
    for (const [x, expected] of [
      [735, true],
      [764, false],
      [790, true],
    ]) {
      const painted = ctx.getImageData(x - 615, 45, 1, 1).data[3] > 127;
      const hit = hitPoint(mark, x, 0, filter, mark.brush, ctx);
      if (painted !== expected || hit !== expected) throw Error("切口画面与命中不一致");
    }
    // 切口半径 24，整笔橡皮半径 14。移动不到 10 时不能删笔，越过边缘时必须命中。
    const hit = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    const config = { ...smoothOutline, mode: 0, width: 4, response: 0 };
    for (const width of [384, 720, 960, 1440, 1920, 2880]) {
      canvas.style.width = width + "px";
      canvas.style.height = (width * 500) / 960 + "px";
      for (let i = 0; i < 16; i++) {
        const x = 480 + i / 16;
        const bar = makeStroke([100, 250, -1, 0, 860, 250, -1, 40], "mono", 0);
        bar.cuts = [cutMask([[x, 250]], 24)];
        const touches = (dx, dy, radius) => {
          const points = [[x + dx, 250 + dy]];
          return touchesStroke(
            bar,
            cutMask(points, radius),
            filter,
            config,
            canvas,
            hit,
            eraseBounds(points, radius)
          );
        };
        if (touches(0, 0, 24) || touches(9.8, 0, 14) || !touches(10.2, 0, 14))
          throw Error("同一切口误删或漏擦 " + width + "/" + i);
        // 偏心时橡皮有一部分在旧切口外，但这部分与横线可能只覆盖同一像素的不同位置。
        if (touches(9.9, 3, 14) || !touches(10.3, 3, 14))
          throw Error("抗锯齿边界的偏心命中错误 " + width + "/" + i);
      }
    }
    return result;
  });
