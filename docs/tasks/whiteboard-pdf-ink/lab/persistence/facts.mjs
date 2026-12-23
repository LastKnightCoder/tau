import { createFilter } from "../../../../../packages/ink/src/wasm.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { trace } from "../../../../../packages/ink/validation/shared.mjs";
import { makeStroke, lightZero } from "../../../../../packages/ink/validation/fixtures.mjs";
import {
  defaults,
  boundedOutline,
  restore,
  serialize,
  validateSamples,
} from "../../../../../packages/ink/validation/session.mjs";

export const bytes = value => Buffer.byteLength(JSON.stringify(value));
const format = "lab-stroke/1";
const brush = { ...defaults, ...boundedOutline, width: 5.5 };
export const cut = x => ({
  points: [
    [x, 80],
    [x, 120],
  ],
  radius: 4,
});

function payload(rows) {
  const data = Buffer.alloc(rows.length * 4);
  rows.forEach((x, i) => data.writeFloatLE(x, i * 4));
  return data;
}

export function stroke(
  id,
  samples = trace(25, i => [100 + i * 4, 100, i === 0 ? -1 : i / 24]),
  tool = "pen"
) {
  const item = makeStroke(samples, tool, 2);
  const page = JSON.parse(serialize([item], brush));
  return fromLab(id, page.strokes[0]);
}

export function fromLab(id, entry) {
  const { rows, brush, color, scale, source, tool } = entry;
  assert.equal(source, "合成");
  return {
    format,
    id,
    style: { brush, color, scale, source, tool },
    points: payload(rows).toString("base64"),
  };
}

// 仅识别本实验的紧凑记录。历史 Lab 样本由原读者验证，拒绝时保留原字节。
function payloadBytes(fact) {
  if (
    fact?.format !== format ||
    typeof fact.id !== "string" ||
    !/^[a-z0-9-]{1,80}$/.test(fact.id) ||
    Object.keys(fact).sort().join() !== "format,id,points,style" ||
    Object.keys(fact.style ?? {})
      .sort()
      .join() !== "brush,color,scale,source,tool" ||
    typeof fact.points !== "string" ||
    fact.points.length > Math.ceil((200000 * 16) / 3) * 4
  )
    throw Error("笔迹格式或身份不支持");
  const raw = Buffer.from(fact.points, "base64");
  if (
    !raw.length ||
    raw.length > 200000 * 16 ||
    raw.length % 16 ||
    raw.toString("base64") !== fact.points
  )
    throw Error("笔迹采样字节损坏");
  return raw;
}

// 编码只读取点字节，所有采样走 Lab 同一校验，笔型用首点核对可无损回写。
export function validatedPayload(fact) {
  const raw = payloadBytes(fact);
  const rows = new Float32Array(raw.length / 4);
  for (let i = 0; i < rows.length; i++) {
    rows[i] = raw.readFloatLE(i * 4);
    if (Object.is(rows[i], -0)) throw Error("重写会改变采样");
  }
  validateSamples(rows);
  decode({ ...fact, points: raw.subarray(0, 16).toString("base64") });
  return raw;
}

export function decode(fact, dx = 0, dy = 0, cuts = []) {
  const raw = payloadBytes(fact);
  const rows = Array.from({ length: raw.length / 4 }, (_, i) => raw.readFloatLE(i * 4));
  if (!rows.every(Number.isFinite)) throw Error("采样值非有限");
  const entry = { ...fact.style, rows, dx, dy, cuts };
  const page = { format: "tau-ink-lab/2", config: brush, strokes: [entry] };
  const decoded = restore(JSON.stringify(page), { mixed: true });
  const saved = JSON.parse(serialize(decoded.strokes, decoded.config));
  assert.deepEqual(saved, page, "重写会丢失未知字段或改变采样");
  return decoded.strokes[0];
}

export function engines(root, native = true) {
  const cwd = join(root, "docs/tasks/whiteboard-pdf-ink/lab");
  const target = join(root, "output/ink-exploration/target");
  const cargo = (...args) =>
    execFileSync("cargo", ["build", "--locked", "--release", "--target-dir", target, ...args], {
      cwd,
    });
  if (native) cargo("--bin", "reference");
  cargo(
    "--manifest-path",
    join(root, "packages/ink/wasm/Cargo.toml"),
    "--features",
    "lab-transfer",
    "--target",
    "wasm32-unknown-unknown"
  );
  const wasm = readFileSync(join(target, "wasm32-unknown-unknown/release/tau_ink_wasm.wasm"));
  const reference = join(
    target,
    "release",
    process.platform === "win32" ? "reference.exe" : "reference"
  );
  return { wasm, reference };
}

export function geometry(root) {
  const { wasm, reference } = engines(root);
  const filter = createFilter(wasm);
  const examples = [
    stroke("line"),
    stroke("zero", lightZero(40, 36, true, 240, 360)),
    stroke("dot", new Float32Array([0, 0, 0, 0])),
    stroke(
      "tip",
      trace(33, i => [i, i / 2, 1 - i / 32])
    ),
  ];
  const slots = examples.map(f => decode(f));
  const legacy = serialize([makeStroke(slots[0].rows, "pen", 0)], defaults);
  const mixed = serialize(slots, brush);
  for (const [text, options] of [
    [legacy, {}],
    [mixed, { mixed: true }],
  ]) {
    const result = restore(text, options);
    assert.equal(serialize(result.strokes, result.config), text);
  }
  assert.throws(() => restore(mixed), /格式/);
  for (const f of examples) {
    const original = decode(f);
    const reopened = decode(JSON.parse(JSON.stringify(f)), 15, -7, [cut(140)]);
    assert.deepEqual(reopened.rows, original.rows);
    const { mode, width, response, beta, curve } = original.brush;
    const cooked = filter(original.rows, original.brush);
    const rebuilt = createFilter(wasm);
    assert.deepEqual(rebuilt(reopened.rows, reopened.brush), cooked);
    for (const size of [1, 7, 64]) {
      const args = [mode, width, response, beta, size, curve].map(String);
      for (const edges of [true, false]) {
        const native = execFileSync(reference, edges ? [...args, "--edges"] : args, {
          input: payload(reopened.rows),
          stdio: ["pipe", "pipe", "pipe"],
        });
        assert.deepEqual(native, payload(edges ? filter.envelope(cooked) : cooked));
      }
    }
  }
  assert.equal(slots[0].rows[2], -1);
  assert.equal(slots[2].rows[2], 0);
  const line = examples[0];
  for (const corrupt of [
    { ...line, format: "future" },
    { ...line, id: null },
    { ...line, style: { ...line.style, cuts: [] } },
    { ...line, style: { ...line.style, tool: "future" } },
    { ...line, style: { ...line.style, brush: { ...brush, mode: 999 } } },
    { ...line, points: line.points.slice(0, -4) },
    { ...line, points: payload([Infinity, 1, 0, 0]).toString("base64") },
    { ...line, points: payload([1, 1, 0, 4, 2, 2, 0, 2]).toString("base64") },
    { ...line, extra: true },
  ])
    assert.throws(() => decode(corrupt));
  const rows = [1, 13, 25, 73, 241, 481, 2049].map(n => {
    const f = stroke(
      "sample",
      trace(n, i => [20 + i / 5, 40 + Math.sin(i / 9), (i % 101) / 100])
    );
    const { format, id, style } = f;
    return {
      n,
      binary: bytes(f),
      json: bytes({ format, id, style, rows: Array.from(decode(f).rows) }),
    };
  });
  return {
    samples: rows,
    oldBytes: Buffer.byteLength(legacy),
    mixedBytes: Buffer.byteLength(mixed),
  };
}
