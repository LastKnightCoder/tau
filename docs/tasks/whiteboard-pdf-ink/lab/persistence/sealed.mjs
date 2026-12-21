import { deflateSync, inflateSync } from "node:zlib";
import { WHITEBOARD_LIMITS } from "@tau/collaboration";
import { prepareWhiteboardContract } from "@tau/db-schema/content-contracts";
import { bytes, validatedPayload } from "./facts.mjs";

const limit = WHITEBOARD_LIMITS.patchBytes;
const format = "lab/columns-1";
const residual = "lab/residual-1";
export const sealedContract = mode =>
  prepareWhiteboardContract("lab.ink", {
    type: "lab.ink.sealed",
    dataVersion: mode === "residual" ? 2 : 1,
  });

// 在每一笔内按 32 位原始字做二阶差分。模 2^32 运算不改变浮点位模式。
function transform(chunk, inverse) {
  for (let lane = 0; lane < 16; lane += 4) {
    let prior = 0,
      step = 0;
    for (let i = lane; i < chunk.length; i += 16) {
      const word = chunk.readUInt32LE(i);
      const value = inverse ? (word + prior + step) >>> 0 : word;
      chunk.writeUInt32LE(inverse ? value : (word - prior - step) >>> 0, i);
      step = (value - prior) >>> 0;
      prior = value;
    }
  }
}

// 只重排原点的 16 个字节通道，不将压力、时间或坐标重新量化。
export function seal(paths, mode = true) {
  if (!paths.length || bytes({ paths }) > limit) throw Error("原笔组超过预算");
  const chunks = [];
  const headers = paths.map(f => {
    const chunk = validatedPayload(f);
    const { format, id, style } = f;
    const head = { format, id, style };
    if (mode === "residual") transform(chunk, false);
    chunks.push(chunk);
    return [head, chunk.length / 16];
  });
  const raw = Buffer.concat(chunks);
  const header = Buffer.from(
    JSON.stringify(mode === "residual" ? { format: residual, headers } : headers)
  );
  const data = Buffer.alloc(4 + header.length + raw.length);
  if (data.length > limit) throw Error("重排后超过预算");
  data.writeUInt32LE(header.length);
  header.copy(data, 4);
  const n = raw.length / 16;
  for (let i = 0; i < n; i++)
    for (let j = 0; j < 16; j++) data[4 + header.length + n * j + i] = raw[16 * i + j];
  return {
    format: mode === "residual" ? residual : format,
    block: deflateSync(data, { level: 3 }).toString("base64"),
  };
}

export function unseal(data) {
  if (
    (data.format !== format && data.format !== residual) ||
    typeof data.block !== "string" ||
    bytes({ format: data.format, block: data.block }) > limit
  )
    throw Error("压缩笔迹格式不支持");
  const compressed = Buffer.from(data.block, "base64");
  const { buffer, engine } = inflateSync(compressed, { maxOutputLength: limit, info: true });
  if (engine.bytesWritten !== compressed.length || compressed.toString("base64") !== data.block)
    throw Error("无效压缩尾部");
  const start = 4 + buffer.readUInt32LE();
  const n = (buffer.length - start) / 16;
  if (!Number.isInteger(n) || n <= 0) throw Error("笔迹点列长度无效");
  const metadata = JSON.parse(buffer.subarray(4, start).toString("utf8"));
  if (data.format === residual && metadata?.format !== residual) throw Error("内外版本不匹配");
  const headers = data.format === residual ? metadata.headers : metadata;
  if (!Array.isArray(headers) || !headers.length || headers.length > n) throw Error("笔迹头损坏");
  let offset = 0;
  const paths = headers.map(entry => {
    if (!Array.isArray(entry) || entry.length !== 2) throw Error("笔迹头损坏");
    const [head, size] = entry;
    if (
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > n - offset ||
      Object.hasOwn(head, "points")
    )
      throw Error("笔迹边界无效");
    const raw = Buffer.alloc(size * 16);
    for (let i = 0; i < size; i++)
      for (let j = 0; j < 16; j++) raw[16 * i + j] = buffer[start + n * j + offset + i];
    offset += size;
    if (data.format === residual) transform(raw, true);
    return { ...head, points: raw.toString("base64") };
  });
  if (offset !== n || bytes({ paths }) > limit) throw Error("展开后超过预算");
  return paths;
}
const prefix = "ink-point-1:";
export function compactPen(fact) {
  if (fact.points.length < 512) return;
  const data = seal([fact], "residual");
  if (data.block.length < fact.points.length) return data;
}
export function compactSlot(fact, plain) {
  const data = compactPen(fact);
  return data ? prefix + data.block : plain;
}
export function readSlot(value) {
  if (!value.startsWith(prefix)) return JSON.parse(value);
  const rows = unseal({ format: residual, block: value.slice(prefix.length) });
  if (rows.length !== 1) throw Error("追加槽只能含一笔");
  return rows[0];
}

// 组与追加槽均按展开后的原笔计量。
export function checkExpanded(board, state) {
  let upper = state.length;
  for (const { data } of board.read().pages[0].children) {
    if (Object.hasOwn(data, "block")) {
      const paths = unseal(data);
      upper +=
        Math.max(0, bytes({ paths }) - bytes({ format: data.format, block: data.block })) + 64;
    }
    for (const [key, value] of Object.entries(data)) {
      if (key.startsWith("slot-") && typeof value === "string" && value.startsWith(prefix)) {
        upper += Math.max(0, bytes(JSON.stringify(readSlot(value))) - bytes(value)) + 16;
      }
    }
    if (upper > WHITEBOARD_LIMITS.documentBytes) throw Error("展开后文档超过预算");
  }
}
