import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { trace } from "../../../../packages/ink/validation/shared.mjs";

// 只估算局部 xy + 压力 + 时间的成本，坐标量化到 1/64，时间用 0.1 ms。
const scales = [64, 64, 1024, 10];
const blockSize = 256;
export function encode(samples) {
  const count = samples.length / 4;
  if (!Number.isInteger(count) || count > 1_000_000) throw Error("样本数量不合法");
  const bytes = Buffer.allocUnsafe(4 + samples.length * 5);
  bytes.writeUInt32LE(count);
  const previous = [0, 0, 0, 0];
  let offset = 4;
  for (let i = 0; i < samples.length; i++) {
    const channel = i % 4;
    const value = Math.round(samples[i] * scales[channel]);
    if (!Number.isSafeInteger(value) || Math.abs(value) > 1e9) throw Error("越过实验范围");
    const delta = i % (blockSize * 4) < 4 ? value : value - previous[channel];
    previous[channel] = value;
    let n = ((delta << 1) ^ (delta >> 31)) >>> 0;
    while (n >= 128) {
      bytes[offset++] = (n & 127) | 128;
      n >>>= 7;
    }
    bytes[offset++] = n;
  }
  return bytes.subarray(0, offset);
}

export function decode(bytes) {
  const count = bytes.readUInt32LE();
  if (count > 1_000_000 || bytes.length < 4 + 4 * count) throw Error("不完整的样本");
  let offset = 4;
  const out = new Float32Array(count * 4),
    previous = [0, 0, 0, 0];
  for (let i = 0; i < out.length; i++) {
    let shift = 0,
      raw = 0;
    for (;;) {
      if (offset === bytes.length) throw Error("不完整的样本");
      const byte = bytes[offset++];
      if (shift === 28 && byte > 15) throw Error("变长整数溢出");
      raw |= (byte & 127) << shift;
      if (!(byte & 128)) break;
      shift += 7;
    }
    const channel = i % 4;
    const delta = (raw >>> 1) ^ -(raw & 1);
    const value = delta + (i % (blockSize * 4) < 4 ? 0 : previous[channel]);
    if (Math.abs(value) > 1e9) throw Error("越过实验范围");
    previous[channel] = value;
    out[i] = value / scales[channel];
  }
  if (offset !== bytes.length) throw Error("尾部多余字节");
  return out;
}

function timer(action) {
  const start = performance.now();
  const output = action();
  return { output, ms: performance.now() - start };
}

function grid(samples, groupSize, Y) {
  const doc = new Y.Doc();
  const strokes = doc.getMap("synthetic");
  const count = samples.length / 4 / groupSize;
  doc.transact(() => {
    for (let i = 0; i < count; i++) {
      const stroke = samples.subarray(i * groupSize * 4, (i + 1) * groupSize * 4);
      strokes.set("stroke-" + String(i).padStart(8, "0"), new Uint8Array(encode(stroke)));
    }
  });
  const checkpoint = Y.encodeStateAsUpdate(doc);
  const vector = Y.encodeStateVector(doc);
  const changed = samples.slice(0, groupSize * 4);
  changed[4] += 1;
  strokes.set("stroke-00000000", new Uint8Array(encode(changed)));
  const delta = Y.encodeStateAsUpdate(doc, vector);
  const peer = new Y.Doc();
  Y.applyUpdate(peer, checkpoint);
  Y.applyUpdate(peer, delta);
  Y.applyUpdate(peer, delta);
  assert.equal(peer.getMap("synthetic").size, count);
  assert.equal(
    decode(Buffer.from(peer.getMap("synthetic").get("stroke-00000000")))[4],
    Math.round(changed[4] * 64) / 64
  );
  doc.destroy();
  peer.destroy();
  return {
    groupSize,
    records: count,
    yjsBytes: checkpoint.byteLength,
    onePointChangeBytes: delta.byteLength,
  };
}

export function storageExperiment() {
  const Y = createRequire(new URL("../../../../packages/whiteboard/package.json", import.meta.url))(
    "yjs"
  );
  let seed = 37;
  const uniform = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const results = [];
  for (const kind of ["continuous", "scattered"]) {
    const samples = trace(1_000_000, i =>
      kind === "continuous"
        ? [
            512 + 360 * Math.sin(i / 200),
            360 + 200 * Math.cos(i / 48),
            0.5 + 0.45 * Math.sin(i / 67),
          ]
        : [uniform() * 1024, uniform() * 720, uniform()]
    );
    const packed = timer(() => encode(samples));
    const unpacked = timer(() => decode(packed.output));
    const maxError = [0, 0, 0, 0];
    for (let i = 0; i < samples.length; i++)
      maxError[i % 4] = Math.max(maxError[i % 4], Math.abs(samples[i] - unpacked.output[i]));
    assert.ok(maxError[0] <= 1 / 128 && maxError[1] <= 1 / 128 && maxError[2] <= 1 / 2048);
    assert.ok(maxError[3] <= 0.5); // 时间转回 f32 时，长序列尾部的精度低于 0.1 ms。
    assert.throws(() => decode(packed.output.subarray(0, -1)), /不完整/);
    let jsonBytes = 1;
    for (let i = 0; i < samples.length; i += 4) {
      jsonBytes +=
        Buffer.byteLength(
          JSON.stringify({
            x: samples[i],
            y: samples[i + 1],
            pressure: samples[i + 2],
            ms: samples[i + 3],
          })
        ) + 1;
    }
    const groups = [100, 1000].map(size => grid(samples, size, Y));
    results.push({
      kind,
      jsonBytes,
      f32Bytes: samples.byteLength,
      packedBytes: packed.output.byteLength,
      encodeMs: packed.ms,
      decodeMs: unpacked.ms,
      maxError,
      groups,
    });
  }
  return results;
}
