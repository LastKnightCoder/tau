import { Unzlib, unzlibSync, zlibSync } from "fflate";
import * as encoding from "lib0/encoding";
import { Buffer, encodeUtf8, isReplicaBytes } from "./bytes";
import { StoredValueReader, damagedReplicaStorage } from "./stored-values";
import { REPLICA_ROW_WITNESS_PREFIX } from "./row-witness";

const prefix = Buffer.from([0x54, 0x52, 1, 0]);
const lengthBytes = 11;
const zlib = globalThis.process?.getBuiltinModule?.("node:zlib");
const nativeDeflate = zlib?.deflateSync;

export function storedPayloadSizeSql(projection: string): string {
  const header = `hex(substr(${projection},${prefix.length + 1},${lengthBytes}))`;
  let digits = `substr(${header},1,instr(${header},'7C')-1)`;
  // BLOB转TEXT会使用主库编码；经hex读取ASCII长度也兼容UTF-16旧库。
  for (let digit = 0; digit < 10; digit++) digits = `replace(${digits},'3${digit}','${digit}')`;
  return `CASE WHEN substr(${projection},1,${prefix.length}) IN(X'${prefix.toString("hex")}',X'${REPLICA_ROW_WITNESS_PREFIX.toString("hex")}') AND length(${projection})>=13 THEN CAST(${digits} AS INTEGER) ELSE length(${projection}) END`;
}

function adler32(bytes: Uint8Array, initial = 1): number {
  let first = initial & 0xffff,
    second = initial >>> 16;
  for (let offset = 0; offset < bytes.length; offset += 65536) {
    const end = Math.min(offset + 65536, bytes.length);
    for (let index = offset; index < end; index++) {
      first += bytes[index];
      second += first;
    }
    first %= 65521;
    second %= 65521;
  }
  return ((second << 16) | first) >>> 0;
}

function byteView(bytes: Uint8Array) {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function encodeStoredPayload(
  bytes: Uint8Array,
  logicalByteLength: number,
  dictionary?: Uint8Array,
  level: 0 | 1 | 6 = 6
): Buffer {
  if (
    !bytes.length ||
    bytes.length > 0xffffffff ||
    !Number.isSafeInteger(logicalByteLength) ||
    logicalByteLength <= 0 ||
    logicalByteLength > 0xffffffff
  )
    throw damagedReplicaStorage();
  // 大型物化行在主库事务内编码，复用宿主的 zlib，仍走同一套字典与原文核验。
  const compressed =
    typeof nativeDeflate === "function" && dictionary && bytes.length >= 65536 && level !== 0
      ? nativeDeflate(bytes, { level, dictionary })
      : zlibSync(bytes, { level, ...(dictionary ? { dictionary } : {}) });
  const header = encoding.createEncoder();
  encoding.writeUint8Array(header, prefix);
  encoding.writeUint8Array(header, encodeUtf8(String(logicalByteLength) + "|"));
  encoding.writeVarUint(header, bytes.length);
  const result = Buffer.concat([Buffer.from(encoding.toUint8Array(header)), byteView(compressed)]);
  if (dictionary) {
    // 当前压缩库的字典模式在不可压缩块可能带出历史前缀，写前核对并退回普通zlib。
    try {
      const restored = decodeStoredPayload(result, () => dictionary);
      if (restored && byteView(restored.bytes).equals(byteView(bytes))) return result;
    } catch {
      // 普通zlib仍保存同一完整原文，不接受损坏的字典结果。
    }
    return encodeStoredPayload(bytes, logicalByteLength);
  }
  return result;
}

/** 压缩字典与完整原文均核对zlib校验值，不按损坏头部预分配展开内存。 */
export function decodeStoredPayload(
  bytes: Uint8Array,
  dictionary: () => Uint8Array | undefined,
  maxBytes = 0xffffffff
): { bytes: Uint8Array; logicalByteLength: number } | undefined {
  if (bytes[0] !== prefix[0] || bytes[1] !== prefix[1]) return;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 0xffffffff)
    throw damagedReplicaStorage();
  if (bytes.length < 13 || !prefix.every((value, index) => bytes[index] === value))
    throw damagedReplicaStorage();
  const end = bytes.subarray(prefix.length, prefix.length + lengthBytes).indexOf(124);
  if (end < 1) throw damagedReplicaStorage();
  // 长度头只有十个以内的 ASCII 数字，避免为读头把整块压缩行交给解码器。
  const length = String.fromCharCode(...bytes.subarray(prefix.length, prefix.length + end));
  if (!/^[1-9]\d{0,9}$/.test(length)) throw damagedReplicaStorage();
  const logicalByteLength = Number(length);
  const reader = new StoredValueReader(bytes.subarray(prefix.length + end + 1));
  const expected = reader.uint();
  if (!expected || expected > maxBytes || !logicalByteLength || logicalByteLength > maxBytes)
    throw damagedReplicaStorage();
  const compressed = bytes.subarray(prefix.length + end + 1 + reader.position);
  if (compressed.length < 6) throw damagedReplicaStorage();
  const view = new DataView(compressed.buffer, compressed.byteOffset, compressed.byteLength);
  const shared = compressed[1] & 32 ? dictionary() : undefined;
  if (compressed[1] & 32) {
    if (!shared || compressed.length < 10 || view.getUint32(2) !== adler32(shared))
      throw damagedReplicaStorage();
  }
  // WebView 分段解压每次都会重建历史窗口，常规正文使用有上界的单次输出缓冲。
  if (expected <= (typeof zlib?.inflateSync === "function" ? 65536 : 1024 * 1024)) {
    // 多留一字节识别超额展开；小行不为每次解码创建流式历史缓冲。
    const restored = unzlibSync(compressed, {
      out: new Uint8Array(expected + 1),
      ...(shared ? { dictionary: shared } : {}),
    });
    if (restored.length !== expected || adler32(restored) !== view.getUint32(compressed.length - 4))
      throw damagedReplicaStorage();
    return { bytes: restored, logicalByteLength };
  }
  // 原生流按实际输出扩容，同时限制展开长度并要求消耗完整输入（包括 zlib 校验尾）。
  if (zlib?.inflateSync) {
    try {
      const inflated: unknown = zlib.inflateSync(compressed, {
        info: true,
        maxOutputLength: expected,
        ...(shared ? { dictionary: shared } : {}),
      });
      if (
        inflated &&
        typeof inflated === "object" &&
        "buffer" in inflated &&
        "engine" in inflated &&
        inflated.engine &&
        typeof inflated.engine === "object" &&
        Reflect.get(inflated.engine, "bytesWritten") === compressed.byteLength &&
        isReplicaBytes(inflated.buffer) &&
        inflated.buffer.byteLength === expected
      )
        return { bytes: inflated.buffer, logicalByteLength };
    } catch {
      throw damagedReplicaStorage();
    }
    throw damagedReplicaStorage();
  }
  const parts: Uint8Array[] = [];
  let count = 0,
    checksum = 1,
    complete = false;
  const stream = new Unzlib(shared ? { dictionary: shared } : {}, (part, final) => {
    count += part.length;
    if (count > expected) throw damagedReplicaStorage();
    checksum = adler32(part, checksum);
    if (part.length) parts.push(part);
    complete = final;
  });
  for (let offset = 0; offset < compressed.length; offset += 4096)
    stream.push(compressed.subarray(offset, offset + 4096), offset + 4096 >= compressed.length);
  if (!complete || count !== expected || checksum !== view.getUint32(compressed.length - 4))
    throw damagedReplicaStorage();
  return { bytes: Buffer.concat(parts, count), logicalByteLength };
}
