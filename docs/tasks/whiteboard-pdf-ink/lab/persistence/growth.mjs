import { attachments } from "./attachments.mjs";
import { offline } from "./offline.mjs";
import { accumulate } from "./accumulate.mjs";
import { line } from "./lifetime.mjs";
import assert from "node:assert/strict";
import { seal, compactSlot, readSlot } from "./sealed.mjs";
export async function replay(dir) {
  const matrix = process.argv.includes("--matrix");
  const reverse = process.argv.includes("--reverse");
  const cases = [];
  const pen = line(37, 241);
  const encoded = compactSlot(pen, JSON.stringify(pen));
  assert.deepEqual(readSlot(encoded), pen);
  const corrupt = Buffer.from(pen.points, "base64");
  corrupt.writeFloatLE(NaN, corrupt.length - 8);
  assert.throws(() => seal([{ ...pen, points: corrupt.toString("base64") }], "residual"), /采样/);
  assert.throws(() => readSlot(encoded.slice(0, -4)));
  const net = process.argv.includes("--net");
  const files = net ? null : await attachments(dir);
  for (const kib of reverse ? [48, 32] : [32, 48]) {
    const reconnect = net ? null : await offline(dir, kib, matrix);
    if (reconnect) console.error("离线重连", kib, reconnect.visible);
    const growth = [];
    for (const compact of reverse ? [true, false] : [false, true]) {
      console.error("持续写入", kib, compact);
      growth.push(await accumulate(dir, kib, compact, matrix));
    }
    cases.push({ kib, reconnect, growth });
  }
  return { attachments: files, cases, matrix, reverse };
}
