import { hitPoint } from "../../../../../packages/ink/validation/paper.mjs";
import { trace } from "../../../../../packages/ink/validation/shared.mjs";
import { painted } from "./native.mjs";
import {
  continuousSpeed,
  steadyMotion,
  fineMotion,
  directionalMotion,
} from "../../../../../packages/ink/validation/session.mjs";
import { formula } from "./legibility.mjs";
import { openPacket } from "./book.mjs";

function check(ok, reason) {
  if (!ok) throw Error(reason);
}

async function writeFormula(editor, native, refresh, profile) {
  for (const mark of formula()) {
    editor.config = { ...editor.config, ...profile, width: mark.width };
    editor.tool = mark.tool;
    editor.color = mark.color;
    refresh();
    await native.submit(mark.rows, { batch: 3 });
  }
  editor.color = 2;
  editor.config.width = 6;
  refresh();
  await native.submit([38, 365, -1, 0]);
}

export async function relay({ request, editor, native, refresh, save, record, flush, book }) {
  const {
    step,
    pressure,
    study = false,
    pdf = false,
    steady = false,
    fine = false,
    directional = false,
  } = request;
  let otherPage;
  if (pdf) {
    if (step === "start" || step === "move") {
      await book.open(2, true);
      await native.submit([510, 250, -1, 0]);
      await flush();
    }
    otherPage = await record("fixture2");
    check(otherPage !== null, "缺少第二页对照");
    await book.open(1, step !== "reopen");
  }
  const read = async () =>
    pdf ? openPacket(1, await record("fixture1")) : await record("fixture");
  const before = study
    ? [
        [96, 365],
        [200, 365],
        [304, 365],
      ]
    : [
        [180, 190],
        [420, 190],
        [660, 190],
      ];
  const after = study
    ? [
        [216, 425],
        [320, 425],
        [424, 425],
        [96, 365],
      ]
    : [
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
    if (study) {
      // 核对小数点、负号和上下标的独立位置，不能只看下划线是否完整。
      const marks =
        points === before
          ? [
              [229, 338],
              [168, 324],
              [135, 308],
              [124, 341],
            ]
          : [
              [349, 398],
              [288, 384],
              [255, 368],
              [244, 401],
            ];
      for (const [x, y] of [...marks, [38, 365]]) {
        check(
          editor.strokes.some(s => hitPoint(s, x, y, editor.filter, editor.config, editor.hit)),
          label + " 公式定位错误 " + x + "," + y
        );
      }
    }
    stages[label] = actual;
  };
  if (step === "start") {
    editor.tool = pressure ? "pen" : "mono";
    editor.config = { ...editor.config, mode: 0, width: study ? 6 : 12 };
    refresh();
    const raw = trace(101, i => [
      study ? 70 + 2.6 * i : 120 + 6 * i,
      study ? 365 : 190,
      pressure ? 0.5 + 0.42 * Math.sin(i / 12) : -1,
    ]);
    await native.submit(raw, { batch: 6 });
    if (study) {
      const profile = directional
        ? directionalMotion
        : fine
          ? fineMotion
          : steady
            ? steadyMotion
            : continuousSpeed;
      await writeFormula(editor, native, refresh, profile);
    }
    await flush();
    verify("original", before, [1, 1, 1]);
  } else if (step === "move" || step === "return" || step === "reopen") {
    const source = step === "reopen" ? await read() : request.sample;
    check(typeof source === "string", "缺少上一步的样本");
    editor.reset(source);
    const line = editor.strokes[0];
    check(
      editor.strokes.length === (study ? 10 : 1) &&
        line.rows.length === 404 &&
        line.cuts.length === 1 &&
        line.tool === (pressure ? "pen" : "mono"),
      "交换笔迹与输入不符"
    );
    if (step === "move") {
      verify("cut", before, [1, 0, 1]);
      editor.tool = "lasso";
      editor.gesture(
        study
          ? [60, 278, -1, 0, 350, 278, -1, 8, 350, 388, -1, 16, 60, 388, -1, 24, 60, 278, -1, 32]
          : [80, 110, -1, 0, 760, 110, -1, 8, 760, 260, -1, 16, 80, 260, -1, 24, 80, 110, -1, 32],
        "合成",
        "lasso"
      );
      refresh();
      const [x, y] = before[0];
      check(
        editor.selected.size === (study ? 9 : 1) && editor.operation(x, y) === "move",
        "套索未命中"
      );
      editor.gesture([x, y, -1, 0, x + 120, y + 60, -1, 20], "合成", "move");
      verify("moved", after, [1, 0, 1, 0]);
      editor.history(false);
      verify("undo", before, [1, 0, 1]);
      editor.history(true);
      verify("redo", after, [1, 0, 1, 0]);
    } else verify(step, after, [1, 0, 1, 0]);
    if (step !== "reopen") await save();
  } else throw Error("不支持的交换步骤");
  await painted();
  if (pdf) {
    check(book.number() === 1 && (await record("fixture2")) === otherPage, "交换错页或改变相邻页");
    if (step === "reopen") {
      await book.open(2);
      check(
        editor.strokes.length === 1 && editor.strokes[0].rows[0] === 510,
        "冷启动后第二页对照错误"
      );
      await book.open(1);
      verify("back", after, [1, 0, 1, 0]);
    }
  }
  check(editor.save() === (await read()), "交换笔迹写入与读回不符");
  return { step, pressure, study, pdf, steady, fine, directional, stages };
}
