export default async page =>
  page.evaluate(async () => {
    const { MarkerTiles } = await import("/packages/ink/src/canvas.mjs");
    const { createFilter } = await import("/packages/ink/src/wasm.mjs");
    const { trace } = await import("/packages/ink/validation/shared.mjs");
    const { makeStroke } = await import("/packages/ink/validation/fixtures.mjs");
    const { view, drawPage } = await import("/packages/ink/validation/paper.mjs");
    const filter = createFilter(await (await fetch("./core.wasm")).arrayBuffer());
    const canvas = document.getElementById("paper");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    canvas.style.width = "960px";
    canvas.style.height = "500px";
    const { ratio } = view(canvas);
    const reset = () => {
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.clearRect(0, 0, 960, 500);
      ctx.fillStyle = "#256035";
      ctx.fillRect(471, 0, 18, 500);
    };
    const out = [];
    const cases = [
      ["inverse", p => [80 + 800 * p, 370 - 240 * p]],
      ["border2", p => [958 + 82 * Math.cos(5 * p), 35 + 96 * Math.sin(5 * p)]],
      ["S", p => [92 + 738 * p, 248 + 84 * Math.sin(15 * p)]],
      ["S-angle", p => [305 + 240 * Math.cos(14 * p), 16 + 451 * p]],
      [
        "return",
        p => [100 + 770 * (1 - Math.abs(p * 2 - 1)), 250 + 130 * (1 - Math.abs(p * 2 - 1))],
      ],
      ["measured", p => [80 + 800 * p, 130 + 240 * p]],
      ["back", p => [880 - p * 800, 410 - p * 240]],
      ["near-border", p => [-35 + p * 1040, 4 + 30 * p]],
      ["reverse-slope", p => [12 + 930 * p, 468 - 438 * p]],
      ["horizontal", p => [45 + 870 * p, 255]],
      ["vertical", p => [249, 490 - 480 * p]],
      ["steep", p => [565 - 96 * p, 5 + p * 490]],
      ["open", p => [480 + 260 * Math.sin(7 * p), 240 + 200 * Math.cos(11 * p)]],
      ["self", p => [425 + 320 * Math.sin(2 * Math.PI * p), 250 + 210 * Math.sin(4 * Math.PI * p)]],
      ["loop", p => [480 + 405 * Math.sin(2 * Math.PI * p), 250 + 235 * Math.cos(2 * Math.PI * p)]],
      ["clipped", p => [4 + 76 * Math.cos(6.28 * p), 480 + 69 * Math.sin(6.28 * p)]],
    ];
    const pixels = () => ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    for (const [name, point] of cases) {
      for (const batch of [4, 24, 64]) {
        const row = {
          label: name + "-" + batch,
          area: [],
          fill: [],
          maxDiff: [],
          deepDiff: [],
          lost: 0,
        };
        const input = trace(241, i => point(i / 240), 240);
        const rows = filter(input, { mode: 5, beta: 0.2, width: 21, response: 0 });
        reset();
        drawPage(
          canvas,
          document.createElement("canvas"),
          filter,
          { mode: 5, beta: 0.2, width: 6, response: 0 },
          [makeStroke(input, "high", 0)],
          { append: true, time: Infinity, colors: ["#f4b42c"], selected: new Set() }
        );
        const expected = pixels();
        for (const strategy of ["grid", "aligned"]) {
          reset();
          const before = pixels();
          const act = new MarkerTiles(canvas, view(canvas), "#f4b42c", 0.43, strategy);
          for (let j = 0; j < rows.length; j += batch * 4)
            act.append(j, rows.slice(j, j + batch * 4));
          row.area.push(act.pixels);
          row.fill.push(act.fillPoints);
          if (act.pixels > canvas.width * canvas.height) throw Error("底图超过整页");
          const after = pixels();
          let max = 0,
            large = 0;
          for (let j = 3; j < after.length; j += 4)
            if (before[j] === 0) {
              const delta = Math.abs(after[j] - expected[j]);
              max = Math.max(max, delta);
              if ((expected[j] > 100 && after[j] < 65) || (expected[j] < 8 && after[j] > 45))
                large++;
            }
          row.maxDiff.push(max);
          row.deepDiff.push(large);
          act.clear();
          const cleared = pixels();
          if (!before.every((v, i) => v === cleared[i])) row.lost++;
        }
        out.push(row);
      }
    }
    return out;
  });
