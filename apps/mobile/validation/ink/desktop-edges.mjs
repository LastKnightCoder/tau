export default async page =>
  page.evaluate(async () => {
    const { naturalWriting, makeStroke } = await import("/packages/ink/validation/fixtures.mjs");
    const { Editor } = await import("/apps/mobile/validation/ink/web/editor.mjs");
    const { usesContour, createInkEngine } = await import("/packages/ink/src/index.mjs");
    const {
      naturalPen,
      smoothOutline,
      boundedOutline,
      preciseOutline,
      detailedOutline,
      fineWriting,
      turnFollow,
    } = await import("/packages/ink/validation/session.mjs");
    const { cutMask, paintStroke, renderRows, hitPoint, touchesStroke, eraseBounds } =
      await import("/packages/ink/src/canvas.mjs");

    const { view } = await import("/packages/ink/validation/paper.mjs");
    const engine = createInkEngine(await (await fetch("./core.wasm")).arrayBuffer());
    const { filter } = engine;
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
      for (const scale of [1, 2, 4, 8, 16]) {
        canvas.width = 300 * scale;
        canvas.height = 90 * scale;
        let before;
        for (const profile of [
          naturalPen,
          smoothOutline,
          boundedOutline,
          preciseOutline,
          detailedOutline,
          fineWriting,
          turnFollow,
        ]) {
          const refine = usesContour(profile.mode, "pen");
          const geometry = renderRows(filter, makeStroke(input, "pen", 0), {
            ...profile,
            width: 9,
            response,
          });
          ctx.resetTransform();
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          ctx.setTransform(scale, 0, 0, scale, -615 * scale, 45 * scale);
          paintStroke(ctx, layer, geometry.outline, geometry.bounds, {
            color: "#000",
            refine,
            detailed: geometry.detailed,
          });
          const after = { ...read(scale), points: geometry.rows.length / 4 };
          if (profile === naturalPen) before = after;
          else
            result.push({
              name,
              scale,
              mode: profile.mode,
              candidate: profile === turnFollow,
              before,
              after,
              reduction: 1 - after.rms / before.rms,
            });
        }
      }
    }
    // 同一笔切掉中段并平移，切口在重画和命中检查中都应为空。
    for (const profile of [
      smoothOutline,
      boundedOutline,
      preciseOutline,
      detailedOutline,
      fineWriting,
      turnFollow,
    ]) {
      const mark = makeStroke(straight, "pen", 2);
      mark.brush = { ...profile, width: 9, response: 0.95 };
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
        detailed: geometry.detailed,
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
    }
    // 固定切口在笔的局部坐标。移动、撤销和重开不能把中间已擦掉的部分复活。
    const editor = new Editor(canvas, engine);
    editor.config = { ...editor.config, mode: 0, width: 2 };
    const bar = makeStroke([0, 0, -1, 0, 100, 0, -1, 100], "mono", 0);
    editor.replace([bar]);
    editor.replace([
      {
        ...bar,
        cuts: [
          cutMask(
            [
              [50, -2],
              [50, 2],
            ],
            10
          ),
        ],
      },
    ]);
    editor.gesture([-5, -5, -1, 0, 105, -5, -1, 1, 105, 5, -1, 2, -5, 5, -1, 3], "合成", "lasso");
    editor.gesture([10, 0, -1, 0, 30, 10, -1, 1], "合成", "move");
    const point = (x, y) => hitPoint(editor.strokes[0], x, y, filter, editor.config, ctx);
    const moved = () => point(30, 10) && point(110, 10) && !point(70, 10) && !point(30, 0);
    if (!moved()) throw Error("套索移动后切口或两侧命中错误");
    const saved = editor.save();
    editor.history(false);
    if (!point(10, 0) || point(50, 0)) throw Error("撤销移动时切口丢失");
    editor.history(false);
    if (!point(50, 0)) throw Error("撤销擦除未恢复中线");
    editor.reset(saved);
    if (!moved() || editor.save() !== saved) throw Error("切口平移重开后命中漂移");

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
            eraseBounds(points, radius),
            view(canvas)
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
