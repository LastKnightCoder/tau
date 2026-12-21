import { deflateSync, inflateSync } from "node:zlib";
import { WHITEBOARD_LIMITS } from "@tau/collaboration";
import { prepareWhiteboardContract } from "@tau/db-schema/content-contracts";
import { bytes, decode } from "./facts.mjs";

const limit = WHITEBOARD_LIMITS.patchBytes;
const format = "lab/columns-1";
export const sealedContract = () =>
  prepareWhiteboardContract("lab.ink", { type: "lab.ink.sealed", dataVersion: 1 });

// 只重排原点的 16 个字节通道，不将压力、时间或坐标重新量化。
export function seal(paths) {
  if (!paths.length || bytes({ paths }) > limit) throw Error("原笔组超过预算");
  const chunks = [];
  const headers = paths.map(f => {
    decode(f);
    const { points, ...head } = f;
    const chunk = Buffer.from(points, "base64");
    chunks.push(chunk);
    return [head, chunk.length / 16];
  });
  const raw = Buffer.concat(chunks);
  const header = Buffer.from(JSON.stringify(headers));
  const data = Buffer.alloc(4 + header.length + raw.length);
  if (data.length > limit) throw Error("重排后超过预算");
  data.writeUInt32LE(header.length);
  header.copy(data, 4);
  const n = raw.length / 16;
  for (let i = 0; i < n; i++)
    for (let j = 0; j < 16; j++) data[4 + header.length + n * j + i] = raw[16 * i + j];
  return { format, block: deflateSync(data, { level: 3 }).toString("base64") };
}

export function unseal(data) {
  if (
    data.format !== format ||
    typeof data.block !== "string" ||
    bytes({ format, block: data.block }) > limit
  )
    throw Error("压缩笔迹格式不支持");
  const compressed = Buffer.from(data.block, "base64");
  const { buffer, engine } = inflateSync(compressed, { maxOutputLength: limit, info: true });
  if (engine.bytesWritten !== compressed.length || compressed.toString("base64") !== data.block)
    throw Error("无效压缩尾部");
  const start = 4 + buffer.readUInt32LE();
  const n = (buffer.length - start) / 16;
  if (!Number.isInteger(n) || n <= 0) throw Error("笔迹点列长度无效");
  const headers = JSON.parse(buffer.subarray(4, start).toString("utf8"));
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
    return { ...head, points: raw.toString("base64") };
  });
  if (offset !== n || bytes({ paths }) > limit) throw Error("展开后超过预算");
  return paths;
}
// 仍按展开后的原笔计量。实验只封存初始不可变组，新增和编辑仍以原有命令提交。
export function checkExpanded(board, state) {
  let upper = state.length;
  for (const { data } of board.read().pages[0].children) {
    if (!Object.hasOwn(data, "block")) continue;
    const paths = unseal(data);
    upper += Math.max(0, bytes({ paths }) - bytes({ format, block: data.block })) + 64;
    if (upper > WHITEBOARD_LIMITS.documentBytes) throw Error("展开后文档超过预算");
  }
}
