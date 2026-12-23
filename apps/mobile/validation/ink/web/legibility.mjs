import { strokeGeometry } from "../../../../../packages/ink/src/index.mjs";
import {
  diamond,
  lightZero,
  naturalWriting,
} from "../../../../../packages/ink/validation/fixtures.mjs";
import { inspectLoop } from "../../../../../packages/ink/validation/caps.mjs";
import { view } from "../../../../../packages/ink/validation/paper.mjs";
import {
  defaults,
  continuousSpeed,
  steadyMotion,
  fineMotion,
  directionalMotion,
  turnFollow,
  fineWriting,
} from "../../../../../packages/ink/validation/session.mjs";
import { painted } from "./native.mjs";

// 每一行使用相同的几何控制点。时间只用于计算，整笔提交不作为延迟样本。
function writing(y, tick) {
  const strokes = [];
  function add(name, path, tool = "mono", color = 0, width = 3) {
    const samples = [];
    for (let i = 0; i < path.length; i++) {
      const [x, v, p = -1] = path[i];
      const [lastX, lastY, lastP = -1] = path[Math.max(0, i - 1)];
      const count = Math.max(1, Math.ceil(Math.hypot(x - lastX, v - lastY) / 3));
      for (let j = 1; j <= count; j++) {
        const t = j / count;
        samples.push(
          lastX + (x - lastX) * t,
          y + lastY + (v - lastY) * t,
          lastP + (p - lastP) * t,
          (samples.length / 4) * tick
        );
      }
    }
    strokes.push({ name, rows: new Float32Array(samples), tool, color, width });
  }

  // 小、口。竖钩、左右点和闭合缺口比普通长线更容易看出滤波偏差。
  add("hook", [
    [76, -30],
    [76, 25],
    [74, 29],
    [64, 24],
  ]);
  add("left", [
    [59, -7],
    [55, 3],
    [47, 14],
  ]);
  add("right", [
    [91, -9],
    [99, 1],
    [104, 13],
  ]);
  add("side", [
    [132, -22],
    [132, 24],
  ]);
  add("corner", [
    [132, -22],
    [175, -22],
    [175, 24],
  ]);
  add("closure", [
    [132, 22],
    [175, 22],
  ]);
  // x² − 0.5
  add("cross-a", [
    [222, -12],
    [249, 19],
  ]);
  add("cross-b", [
    [248, -13],
    [223, 19],
  ]);
  add(
    "exponent",
    [
      [253, -26],
      [258, -32],
      [265, -32],
      [268, -27],
      [266, -22],
      [254, -12],
      [269, -12],
    ],
    "mono",
    1
  );
  add(
    "minus",
    [
      [290, 4],
      [302, 4],
    ],
    "mono",
    1
  );
  add("zero", [
    [338, -20],
    [330, -16],
    [326, -5],
    [326, 8],
    [330, 17],
    [338, 20],
    [346, 17],
    [350, 6],
    [350, -5],
    [346, -17],
    [338, -20],
  ]);
  add("dot", [[363, 18]], "mono", 1, 5);
  add("five", [
    [399, -20],
    [380, -20],
    [378, -1],
    [385, -5],
    [393, -4],
    [399, 3],
    [398, 13],
    [391, 20],
    [383, 20],
    [376, 16],
  ]);
  // 根号与被开方数。用折角原坐标检查尖端，不能只数笔数。
  add(
    "radical",
    [
      [431, 1],
      [441, -3],
      [454, 23],
      [469, -27],
      [563, -27],
    ],
    "mono",
    3
  );
  add("one", [
    [487, -4],
    [495, -11],
    [495, 16],
  ]);
  add("bar", [
    [510, 3],
    [524, 3],
  ]);
  add("plus", [
    [517, -4],
    [517, 10],
  ]);
  add("letter-a", [
    [535, -6],
    [552, 15],
  ]);
  add("letter-b", [
    [552, -6],
    [535, 15],
  ]);
  add(
    "pressure",
    [
      [596, 18, 0.1],
      [610, 6, 0.25],
      [623, -14, 0.85],
      [636, -19, 1],
      [646, -9, 0.65],
      [649, 4, 0.25],
      [657, 14, 0.1],
      [669, 12, 0.6],
      [688, -19, 1],
      [703, 10, 0.1],
    ],
    "pen",
    2,
    7
  );
  add(
    "backtrack",
    [
      [747, -13],
      [812, -13],
      [747, -13],
    ],
    "high",
    5,
    5
  );
  add(
    "overlap-a",
    [
      [747, 16],
      [816, 16],
    ],
    "high",
    5,
    5
  );
  add(
    "overlap-b",
    [
      [813, 16],
      [748, 16],
    ],
    "high",
    5,
    5
  );
  add(
    "loop",
    Array.from({ length: 41 }, (_, i) => [
      878 + 24 * Math.sin((i * Math.PI) / 20),
      27 * Math.sin((i * Math.PI) / 10),
      0.5 + 0.4 * Math.cos((i * Math.PI) / 20),
    ]),
    "pen",
    0,
    4
  );
  return strokes;
}

export function formula() {
  const names = new Set(["cross-a", "cross-b", "exponent", "minus", "zero", "dot", "five"]);
  const marks = writing(320, 8).filter(({ name }) => names.has(name));
  for (const { rows } of marks) {
    for (let i = 0; i < rows.length; i += 4) rows[i] -= 134;
  }
  marks.push({
    name: "subscript",
    rows: new Float32Array([
      120, 334, -1, 0, 124, 330, -1, 9, 124, 334, -1, 17, 124, 338, -1, 25, 124, 341, -1, 33,
    ]),
    tool: "mono",
    color: 1,
    width: 3,
  });
  return marks;
}

function inkAt(canvas, x, y) {
  const { x: left, y: top, ratio, scale } = view(canvas);
  return canvas
    .getContext("2d")
    .getImageData(
      Math.floor((left + x * scale) * ratio),
      Math.floor((top + y * scale) * ratio),
      1,
      1
    ).data[3];
}

const lanes = [
  { name: "raw", y: 100, mode: 0, tick: 8 },
  { name: "default", y: 250, mode: defaults.mode, tick: 8 },
  { name: "slower", y: 400, mode: defaults.mode, tick: 16 },
];

function terminals(y) {
  return [true, false].map(closed => {
    const center = y + (closed ? -40 : 40);
    return {
      name: closed ? "zero-light" : "arc-light",
      rows: lightZero(930, center, closed, 82, 158),
      center,
      closed,
      width: 2,
      tool: "pen",
      color: 3,
    };
  });
}

function inspectTerminals(editor, groups) {
  const canvas = document.createElement("canvas");
  canvas.width = 240;
  canvas.height = 192;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  return groups.map(({ y, mode, beta = defaults.beta }) => {
    const checks = terminals(y).map(({ rows, width, closed, center }) => {
      const points = editor.filter(rows, { ...defaults, mode, beta, width, curve: 1 });
      const escapes = inspectLoop(ctx, points, 930, center, 6);
      const gap = Math.hypot(points.at(-4) - points[0], points.at(-3) - points[1]);
      if (mode === directionalMotion.mode && escapes === closed)
        throw Error(closed ? "轻压零未闭合" : "轻压弧失去开口");
      return { closed, escapes, gap };
    });
    return { mode, checks };
  });
}

function inspect(editor, groups) {
  const read = (x, y) => inkAt(editor.canvas, x, y);
  return groups.map(({ name, y, mode, beta = defaults.beta, fine }) => {
    // 逐笔参数可能与页面默认值不同，量实际落定的负号。
    const minus = editor.strokes.find(s => s.rows[0] === 290 && s.rows[1] === y + 4);
    if (!minus) throw Error("负号未落定");
    const { rows: out } = strokeGeometry(minus, editor.filter, editor.config);
    const marks = {
      dot: read(363, y + 18),
      start: read(290, y + 4),
      end: read(302, y + 4),
      corner: read(175, y - 22),
      hook: read(64, y + 24),
      radical: read(454, y + 23),
      exponent: read(269, y - 12),
    };
    const missed = Object.keys(marks).filter(k => !marks[k]);
    const one = read(783, y - 13),
      two = read(783, y + 16);
    if (one === 0 || two <= one) throw Error("荧光往返与分笔叠画未区分");
    if (mode === 0 && missed.length) throw Error("未滤波对照未覆盖指定位置 " + missed.join(","));
    if (mode === defaults.mode && missed.length)
      throw Error("等宽笔缺少小字或公式关键笔画 " + missed.join(","));
    let gap;
    if (fine) {
      const line = editor.filter(diamond(918, y), { mode, beta, width: 2, response: 0 });
      gap = Math.hypot(line.at(-4) - 918, line.at(-3) - y);
      if (
        mode >= fineMotion.mode &&
        (gap > 2 || !read((918 + line.at(-4)) / 2, (y + line.at(-3)) / 2))
      )
        throw Error("菱形闭合位置无墨");
    }
    return { name, gap, marks, missed, minusSpan: out.at(-4) - out[0], highlighter: [one, two] };
  });
}

export async function legibility({ editor, native, refresh, record, flush, request }) {
  const profile = request.steady
    ? { name: "steadyMotion", ...steadyMotion }
    : { name: "continuousSpeed", ...continuousSpeed };
  const groups = request.directional
    ? [
        { ...lanes[0], fine: true },
        { ...lanes[1], name: "fineMotion", ...fineMotion, fine: true },
        { y: 400, tick: 8, name: "directionalMotion", ...directionalMotion, fine: true },
      ]
    : request.fine
      ? [
          { ...lanes[0], fine: true },
          { ...lanes[1], name: "steadyMotion", ...steadyMotion, fine: true },
          { y: 400, tick: 8, name: "fineMotion", ...fineMotion, fine: true },
        ]
      : request.candidate
        ? [...lanes.slice(0, 2), { ...profile, y: 400, tick: 8 }]
        : lanes;
  let strokeCount = 0,
    pointCount = 0;
  for (const { y, mode, tick, beta = defaults.beta } of groups) {
    const marks = writing(y, tick);
    if (request.directional) marks.push(...terminals(y));
    if (request.fine || request.directional)
      marks.push({ name: "diamond", rows: diamond(918, y), width: 2, color: 3, tool: "mono" });
    for (const { tool, color, width, rows, name } of marks) {
      editor.tool = tool;
      editor.color = color;
      editor.config = { ...defaults, mode, beta, width, curve: 1 };
      refresh();
      await native.submit(rows, { batch: 5 });
      const actual = editor.strokes.at(-1);
      if (actual.rows.length !== rows.length || !actual.rows.every((value, i) => value === rows[i]))
        throw Error("原始点序丢失 " + name);
      strokeCount++;
      pointCount += rows.length / 4;
    }
  }
  await flush();
  await painted();
  const measured = inspect(editor, groups);
  const stored = await record("fixture");
  if (editor.save() !== stored) throw Error("文件与画面中的笔迹数据不符");
  editor.reset(stored);
  refresh();
  await painted();
  const identity = await native.report();
  if (
    identity.accepted !== strokeCount ||
    identity.pending ||
    identity.different ||
    identity.points !== pointCount ||
    editor.strokes.length !== strokeCount ||
    editor.save() !== stored
  )
    throw Error("笔迹接纳和重读不符");
  const reopened = inspect(editor, groups);
  for (const [i, lane] of reopened.entries()) {
    if (lane.missed.join("/") !== measured[i].missed.join("/"))
      throw Error("重读后关键位置改变 " + lane.name);
  }
  return {
    strokeCount,
    pointCount,
    measured,
    reopened,
    candidate: request.candidate === true,
    steady: request.steady === true,
    fine: request.fine === true,
    directional: request.directional === true,
    terminals: request.directional ? inspectTerminals(editor, groups) : undefined,
    needsReview: measured.some(item => item.missed.length > 0),
    candidateMisses: request.candidate ? measured.at(-1).missed : null,
  };
}

export async function handwriting({ editor, native, refresh, record, flush }) {
  const lanes = [];
  let points = 0,
    strokes = 0;
  editor.tool = "pen";
  for (const [i, brush] of [{ mode: 0 }, fineWriting, turnFollow].entries()) {
    const marks = naturalWriting(100 + i * 150);
    for (const { name, rows, width, color } of marks) {
      editor.config = { ...defaults, curve: 1, ...brush, width };
      editor.color = color;
      refresh();
      await native.submit(rows, { batch: i === 2 ? 1 : 5 });
      const saved = editor.strokes.at(-1);
      if (rows.length !== saved.rows.length || !rows.every((v, k) => v === saved.rows[k]))
        throw Error("原始输入有变化 " + name);
      points += rows.length / 4;
      strokes++;
    }
    const wave = editor.filter(marks.at(-1).rows, editor.config);
    lanes.push({ mode: brush.mode, curve: editor.config.curve, start: wave[2], tip: wave.at(-2) });
  }
  await flush();
  const saved = await record("fixture");
  if (!saved || editor.save() !== saved) throw Error("自然书写样本保存不符");
  editor.reset(saved);
  refresh();
  await painted();
  const measured = await native.report();
  if (
    editor.save() !== saved ||
    measured.accepted !== strokes ||
    measured.points !== points ||
    measured.different ||
    measured.pending ||
    measured.errors.length
  )
    throw Error("原生、Wasm 或重开后的笔迹不一致");
  for (const y of [100, 250, 400]) {
    if (!inkAt(editor.canvas, 232, y - 26) || !inkAt(editor.canvas, 492, y + 5))
      throw Error("点或加号缺墨");
  }
  return { lanes, points, strokes };
}
