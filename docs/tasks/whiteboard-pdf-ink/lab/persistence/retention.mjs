import assert from "node:assert/strict";
import { line, saves } from "./lifetime.mjs";
import { seal, unseal } from "./sealed.mjs";
import { runCycles } from "./cycles.mjs";
import { quota } from "./quota.mjs";

export async function replay(dir) {
  const matrix = process.argv.includes("--matrix");
  const reverse = process.argv.includes("--reverse");
  const count = matrix ? 800 : 160;
  const mixed = Array.from({ length: count }, (_, i) =>
    line(i, [25, 13, 25, 1, 73, 241, 33, 25][i % 8])
  );
  const cases = [];
  const edge = [line(0, 1), line(7, 241), line(111, 73), line(2, 13)];
  const encoded = seal(edge, "residual");
  assert.deepEqual(unseal(encoded), edge);
  assert.throws(() => unseal({ ...encoded, format: seal(edge).format }), /损坏/);
  assert.throws(() => unseal({ ...seal(edge), format: encoded.format }), /版本/);
  for (const kib of reverse ? [48, 32] : [32, 48]) {
    const saving = [];
    const disk = await quota(dir, mixed, kib);
    if (process.argv.includes("--quota")) {
      cases.push({ kib, disk });
      continue;
    }
    for (const mode of process.argv.includes("--cycles")
      ? []
      : reverse
        ? ["residual", true]
        : [true, "residual"]) {
      console.error("后台对照", kib, mode);
      saving.push(await saves(dir, mixed, kib, mode, matrix ? 7 : 3, true));
    }
    const cycles = await runCycles(dir, mixed, kib, matrix);
    cases.push({ kib, saving, cycles, disk });
  }
  return { count, reverse, cases };
}
