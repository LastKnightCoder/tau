import { unzlibSync, zlibSync } from "fflate";
import { base64ToBytes, bytesToBase64 } from "./encoding";

// 每一列独立存放双精度的八个位面。差分只作用于字节，避免浮点加减或量化改变原笔。
const limit = 1024;
const invalid = () => new Error("白板采样数据无效，已保留原笔");

function checksum(bytes: Uint8Array) {
  let a = 1,
    b = 0;
  for (const byte of bytes) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

export function encodeWhiteboardSamples(rows: readonly number[], columns: 3 | 4) {
  const count = rows.length / columns;
  if (!Number.isSafeInteger(count) || count < 1 || count > limit) throw invalid();
  const raw = new Uint8Array(rows.length * 8);
  const cell = new DataView(new ArrayBuffer(8));
  for (let column = 0; column < columns; column++) {
    for (let i = 0; i < count; i++) {
      const value = rows[i * columns + column];
      if (!Number.isFinite(value)) throw invalid();
      cell.setFloat64(0, value);
      for (let j = 0; j < 8; j++) raw[(column * 8 + j) * count + i] = cell.getUint8(j);
    }
  }
  for (let offset = raw.length - 1; offset > 0; offset--) raw[offset] -= raw[offset - 1];
  return bytesToBase64(zlibSync(raw, { level: 3 }));
}

export function decodeWhiteboardSamples(value: string, count: number, columns: 3 | 4) {
  if (!Number.isSafeInteger(count) || count < 1 || count > limit || value.length > 48 * 1024)
    throw invalid();
  const input = base64ToBytes(value);
  const length = count * columns * 8;
  if (input.length < 6) throw invalid();
  const raw = unzlibSync(input, { out: new Uint8Array(length + 1) });
  // fflate 不核验 zlib 尾部。长度与校验和必须同时匹配后才能还原浮点数。
  if (
    raw.length !== length ||
    checksum(raw) !== new DataView(input.buffer).getUint32(input.length - 4)
  )
    throw invalid();
  for (let offset = 1; offset < raw.length; offset++) raw[offset] += raw[offset - 1];
  const rows = new Float64Array(count * columns);
  const cell = new DataView(new ArrayBuffer(8));
  for (let column = 0; column < columns; column++) {
    for (let i = 0; i < count; i++) {
      for (let j = 0; j < 8; j++) cell.setUint8(j, raw[(column * 8 + j) * count + i]);
      const value = cell.getFloat64(0);
      if (!Number.isFinite(value)) throw invalid();
      rows[i * columns + column] = value;
    }
  }
  return rows;
}
