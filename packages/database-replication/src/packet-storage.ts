import type Database from "better-sqlite3";
import { unzlibSync, zlibSync } from "fflate";
import { Buffer, isReplicaBytes } from "./bytes";
import { bytesHash } from "./objects";
import { damagedReplicaStorage } from "./stored-values";

// 只有本机事件和已接纳的收件使用这个格式；发布、转发、滚动快照始终使用原字节。
const prefix = Buffer.from([0xff, 0x54, 0x50, 1]);
const header = 44,
  maximum = 16 * 1024 * 1024,
  block = 65536,
  minimum = 8192;
const gear = Array.from({ length: 256 }, (_, i) =>
  parseInt(bytesHash(new Uint8Array([i])).slice(0, 8), 16)
);
export function packetLengthSql(column: string) {
  const digits = Array.from(
    { length: 8 },
    (_, i) => `substr(hex(substr(${column},5,8)),${2 * i + 2},1)`
  ).join("||");
  return `CASE WHEN substr(${column},1,4)=x'ff545001' THEN CAST(${digits} AS INTEGER) ELSE length(${column}) END`;
}
export function packedPacket(input: Uint8Array) {
  return input[0] === 255 && prefix.every((b, i) => input[i] === b);
}
function digest(bytes: Uint8Array) {
  return Buffer.from(bytesHash(bytes), "hex");
}
function* parts(bytes: Uint8Array) {
  let rolling = 0,
    start = 0;
  for (let i = 0; i < bytes.length; i++) {
    rolling = (rolling << 1) + (gear[bytes[i] ?? 0] ?? 0);
    const size = i + 1 - start;
    // 按内容选择边界，前缀或单字段变化后，后续大段仍可命中同一分片。
    if (size >= block || (size >= minimum && (rolling & 16383) === 0)) {
      yield bytes.subarray(start, i + 1);
      start = i + 1;
    }
  }
  if (start < bytes.length) yield bytes.subarray(start);
}
function decodeChunk(stored: unknown, hash: string) {
  if (!isReplicaBytes(stored) || stored.length < 2 || stored.length > block + 1)
    throw damagedReplicaStorage();
  let bytes: Uint8Array;
  try {
    if (stored[0] === 0) bytes = stored.subarray(1);
    else if (stored[0] === 1)
      bytes = unzlibSync(stored.subarray(1), { out: new Uint8Array(block + 1) });
    else throw damagedReplicaStorage();
  } catch {
    throw damagedReplicaStorage();
  }
  if (!bytes.length || bytes.length > block || bytesHash(bytes) !== hash)
    throw damagedReplicaStorage();
  return bytes;
}
function manifest(input: Uint8Array) {
  const digits = Buffer.from(input.subarray(4, 12)).toString();
  if (!/^\d{8}$/.test(digits)) throw damagedReplicaStorage();
  const length = Number(digits);
  const count = (input.length - header) / 32;
  if (
    !Number.isInteger(count) ||
    count < 1 ||
    count > Math.ceil(length / minimum) ||
    !Number.isSafeInteger(length) ||
    length < 1 ||
    length > maximum ||
    length > block * count
  )
    throw damagedReplicaStorage();
  const hashes: string[] = [];
  for (let i = header; i < input.length; i += 32)
    hashes.push(Buffer.from(input.subarray(i, i + 32)).toString("hex"));
  return { length, hashes, hash: Buffer.from(input.subarray(12, 44)).toString("hex") };
}
function assemble(info: ReturnType<typeof manifest>, read: (hash: string) => unknown) {
  const bytes = Buffer.alloc(info.length);
  let offset = 0;
  for (const hash of info.hashes) {
    const chunk = decodeChunk(read(hash), hash);
    if (offset + chunk.length > info.length) throw damagedReplicaStorage();
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  if (offset !== info.length || bytesHash(bytes) !== info.hash) throw damagedReplicaStorage();
  return bytes;
}
export function packetChunks(input: Uint8Array): readonly string[] {
  return packedPacket(input) ? manifest(input).hashes : [];
}
export function readPacket(db: Database.Database, input: Uint8Array): Uint8Array {
  if (!packedPacket(input)) return input;
  const get = db.prepare("SELECT bytes FROM replica_payload_chunks WHERE hash=?").pluck();
  return assemble(manifest(input), hash => get.get(Buffer.from(hash, "hex")));
}
export async function queryPacket(
  query: (sql: string) => Promise<readonly Record<string, unknown>[]>,
  input: Uint8Array
) {
  if (!packedPacket(input)) return input;
  const info = manifest(input);
  const hashes = [...new Set(info.hashes)],
    chunks = new Map<string, unknown>();
  for (let i = 0; i < hashes.length; i += 32) {
    const keys = hashes
      .slice(i, i + 32)
      .map(key => "x'" + key + "'")
      .join(",");
    for (const row of await query(
      `SELECT lower(hex(hash)) AS hash,bytes FROM replica_payload_chunks WHERE hash IN(${keys})`
    ))
      chunks.set(String(row.hash), row.bytes);
  }
  return assemble(info, hash => chunks.get(hash));
}
export function preparePacket(
  db: Database.Database,
  input: Uint8Array,
  pending: Map<string, Buffer>
) {
  const find = db.prepare("SELECT bytes FROM replica_payload_chunks WHERE hash=?").pluck();
  const refs = [prefix, Buffer.from(String(input.length).padStart(8, "0")), digest(input)];
  for (const part of parts(input)) {
    const hash = digest(part);
    refs.push(hash);
    const key = hash.toString("hex");
    const existing = pending.get(key) ?? find.get(hash);
    if (existing !== undefined) {
      continue;
    }
    const compressed = zlibSync(part, { level: 3 });
    const stored =
      compressed.length < part.length
        ? Buffer.concat([Buffer.from([1]), compressed])
        : Buffer.concat([Buffer.from([0]), part]);
    pending.set(key, stored);
  }
  const stored = Buffer.concat(refs);
  const restored = assemble(
    manifest(stored),
    hash => pending.get(hash) ?? find.get(Buffer.from(hash, "hex"))
  );
  if (!restored.equals(input)) throw damagedReplicaStorage();
  return stored;
}
