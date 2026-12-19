import { hitPoint } from "../../../../../packages/ink/validation/paper.mjs";
import { trace } from "../../../../../packages/ink/validation/shared.mjs";
import { painted } from "./native.mjs";

function check(ok, reason) {
  if (!ok) throw Error(reason);
}

export async function relay({ request, editor, native, refresh, save, record, flush }) {
  const { step, pressure } = request;
  const before = [
    [180, 190],
    [420, 190],
    [660, 190],
  ];
  const after = [
    [300, 250],
    [540, 250],
    [780, 250],
    [180, 190],
  ];
  const stages = {};
  const verify = (label, points, expected) => {
    refresh();
    const actual = points.map(([x, y]) =>
      editor.strokes.some(s => hitPoint(s, x, y, editor.filter, editor.config, editor.hit))
    );
    check(
      actual.every((v, i) => v === Boolean(expected[i])),
      label + " 命中错误"
    );
    stages[label] = actual;
  };
  if (step === "start") {
    editor.tool = pressure ? "pen" : "mono";
    editor.config = { ...editor.config, mode: 0, width: 12 };
    refresh();
    const raw = trace(101, i => [120 + 6 * i, 190, pressure ? 0.5 + 0.42 * Math.sin(i / 12) : -1]);
    await native.submit(raw, { batch: 6 });
    await flush();
    verify("original", before, [1, 1, 1]);
  } else if (step === "move" || step === "return" || step === "reopen") {
    const source = step === "reopen" ? await record("fixture") : request.sample;
    check(typeof source === "string", "缺少上一步的样本");
    editor.reset(source);
    const line = editor.strokes[0];
    check(
      editor.strokes.length === 1 &&
        line.rows.length === 404 &&
        line.cuts.length === 1 &&
        line.tool === (pressure ? "pen" : "mono"),
      "交换笔迹与输入不符"
    );
    if (step === "move") {
      verify("cut", before, [1, 0, 1]);
      editor.tool = "lasso";
      editor.gesture(
        [80, 110, -1, 0, 760, 110, -1, 8, 760, 260, -1, 16, 80, 260, -1, 24, 80, 110, -1, 32],
        "合成",
        "lasso"
      );
      refresh();
      check(editor.selected.size === 1 && editor.operation(180, 190) === "move", "套索未命中");
      editor.gesture([180, 190, -1, 0, 300, 250, -1, 20], "合成", "move");
      verify("moved", after, [1, 0, 1, 0]);
      editor.history(false);
      verify("undo", before, [1, 0, 1]);
      editor.history(true);
      verify("redo", after, [1, 0, 1, 0]);
    } else verify(step, after, [1, 0, 1, 0]);
    if (step !== "reopen") await save();
  } else throw Error("不支持的交换步骤");
  await painted();
  check(editor.save() === (await record("fixture")), "交换笔迹写入与读回不符");
  return { step, pressure, stages };
}
