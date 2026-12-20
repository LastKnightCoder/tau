export default async page =>
  page.evaluate(async () => {
    const { capInputs, releaseInputs, releaseWitnesses, zeroInputs } =
      await import("/docs/tasks/whiteboard-pdf-ink/lab/fidelity.mjs");
    const { inspectLoop } = await import("/packages/ink/validation/caps.mjs");
    const { createFilter } = await import("/packages/ink/validation/shared.mjs");
    const { steadyMotion, fineMotion, directionalMotion, naturalMotion, smoothOutline } =
      await import("/packages/ink/validation/session.mjs");
    const filter = createFilter(await (await fetch("./core.wasm")).arrayBuffer());
    const canvas = document.getElementById("paper");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });

    const rows = [];
    const scratch = document.createElement("canvas");
    for (const scale of [1, 2, 6]) {
      canvas.width = 40 * scale;
      canvas.height = 32 * scale;
      for (const [sample, inputs, curve] of [
        ["original", capInputs, 1],
        ["tilted", releaseInputs, 1],
        ["tilted", releaseInputs, 2],
        ["rounded", releaseWitnesses, 1],
        ["rounded", releaseWitnesses, 2],
        ["zero", zeroInputs, 1],
        ["zero", zeroInputs, 2],
      ]) {
        for (const brush of [
          { mode: 0 },
          steadyMotion,
          fineMotion,
          directionalMotion,
          naturalMotion,
          smoothOutline,
        ]) {
          for (const response of [0, 0.95]) {
            if (brush.mode === smoothOutline.mode && curve !== 1) continue;
            for (const mapping of brush.mode === smoothOutline.mode
              ? [3]
              : brush.mode === naturalMotion.mode && curve === 1 && response
                ? [1, 3]
                : [curve]) {
              const summary = {
                sample,
                curve: mapping,
                scale,
                mode: brush.mode,
                response,
                open: 0,
                closed: 0,
                leak: 0,
                filled: 0,
                examples: [],
              };
              for (const { samples, closed, hz, duration, phase, shape, direction } of inputs()) {
                const center = filter(samples, { ...brush, width: 2, response, curve: mapping });
                const points = brush.mode === smoothOutline.mode ? filter.envelope(center) : center;
                for (const offset of [0, 0.5]) {
                  summary[closed ? "closed" : "open"]++;
                  if (
                    inspectLoop(
                      ctx,
                      points,
                      200,
                      200,
                      scale,
                      offset,
                      brush.mode === smoothOutline.mode ? scratch : null
                    ) === closed
                  ) {
                    summary[closed ? "leak" : "filled"]++;

                    summary.examples.push({ hz, duration, phase, shape, direction, offset });
                  }
                }
              }
              rows.push(summary);
            }
          }
        }
      }
    }
    return rows;
  });
