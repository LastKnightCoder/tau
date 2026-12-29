import {
  canonicalJson,
  nativeValue,
  readSqlValue,
  sqlValue,
  type RowReference,
  type SqlValue,
} from "@tau/db-schema/replication";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { Buffer, decodeUtf8, encodeUtf8, isReplicaBytes } from "./bytes";

const keyPrefix = Buffer.from([0xa1, 1]);
const referencePrefix = Buffer.from([0xb1, 2]);
const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const textScratch = new Uint8Array(64 * 1024);
const textViews = new Map<number, Uint8Array>();
export const damagedReplicaStorage = () =>
  new Error("REPLICA_STORAGE_DAMAGED: 复制私有存储格式损坏，原材料保留");

// 大字段末尾还有版本信息。把独立字节作为完整段交给 lib0，避免下一次写入按字段长度翻倍扩容。
function writeLargeValue(encoder: encoding.Encoder, bytes: Uint8Array) {
  encoding.writeVarUint(encoder, bytes.length);
  encoder.bufs.push(encoder.cbuf.subarray(0, encoder.cpos), bytes);
  encoder.cbuf = new Uint8Array(256);
  encoder.cpos = 0;
}

export function writeStoredSqlValue(encoder: encoding.Encoder, input: SqlValue): void {
  const value = readSqlValue(input);
  switch (value.kind) {
    case "null":
      encoding.writeUint8(encoder, 0);
      return;
    case "integer": {
      encoding.writeUint8(encoder, 1);
      const integer = BigInt(value.value),
        number = Number(integer);
      if (Number.isSafeInteger(number)) {
        encoding.writeUint8(encoder, 0);
        encoding.writeVarInt(encoder, number);
      } else {
        encoding.writeUint8(encoder, 1);
        encoding.writeBigInt64(encoder, integer);
      }
      return;
    }
    case "real":
      encoding.writeUint8(encoder, 2);
      encoding.writeFloat64(encoder, value.value);
      return;
    case "text":
      encoding.writeUint8(encoder, 3);
      if (value.value.length >= 1024 * 1024) writeLargeValue(encoder, encodeUtf8(value.value));
      else encoding.writeVarString(encoder, value.value);
      return;
    case "blob": {
      encoding.writeUint8(encoder, 4);
      const bytes = Buffer.from(value.value, "hex");
      if (bytes.length >= 1024 * 1024) writeLargeValue(encoder, bytes);
      else encoding.writeVarUint8Array(encoder, bytes);
    }
  }
}

/** 先核对声明长度再分配数组或读取字节，损坏的短材料不能申请任意内存。 */
export class StoredValueReader {
  private readonly decoder: decoding.Decoder;
  constructor(private readonly bytes: Uint8Array) {
    this.decoder = decoding.createDecoder(bytes);
  }
  get position(): number {
    return this.decoder.pos;
  }
  private need(length: number): void {
    if (
      !Number.isSafeInteger(length) ||
      length < 0 ||
      length > this.bytes.length - this.decoder.pos
    )
      throw damagedReplicaStorage();
  }
  byte(): number {
    this.need(1);
    return decoding.readUint8(this.decoder);
  }
  uint(): number {
    this.need(1);
    const value = decoding.readVarUint(this.decoder);
    this.need(0);
    if (!Number.isSafeInteger(value) || value < 0) throw damagedReplicaStorage();
    return value;
  }
  count(): number {
    const count = this.uint();
    this.need(count);
    return count;
  }
  integer(): number {
    this.need(1);
    const value = decoding.readVarInt(this.decoder);
    this.need(0);
    if (!Number.isSafeInteger(value)) throw damagedReplicaStorage();
    return value;
  }
  data(): Uint8Array {
    const length = this.uint();
    this.need(length);
    return decoding.readUint8Array(this.decoder, length);
  }
  string(): string {
    const bytes = this.data();
    if (bytes.length > textScratch.length) return text.decode(bytes);
    // 旧 WebView 会持有传给解码器的视图及其整块原件，短字段按长度复用视图。
    let view = textViews.get(bytes.length);
    if (!view) {
      view = textScratch.subarray(0, bytes.length);
      textViews.set(bytes.length, view);
    }
    view.set(bytes);
    return text.decode(view);
  }
  sql(): SqlValue {
    const value = this.readSql();
    return isReplicaBytes(value) ? sqlValue(value) : value;
  }
  native(): ReturnType<typeof nativeValue> {
    const value = this.readSql();
    return isReplicaBytes(value) ? value : nativeValue(value);
  }
  private readSql(): SqlValue | Uint8Array {
    switch (this.byte()) {
      case 0:
        return { kind: "null" };
      case 1: {
        const wide = this.byte();
        let value: string;
        if (wide === 0) value = String(this.integer());
        else if (wide === 1) {
          this.need(8);
          const integer: unknown = decoding.readBigInt64(this.decoder);
          if (typeof integer !== "bigint") throw damagedReplicaStorage();
          value = String(integer);
        } else throw damagedReplicaStorage();
        return readSqlValue({ kind: "integer", value });
      }
      case 2:
        this.need(8);
        return readSqlValue({ kind: "real", value: decoding.readFloat64(this.decoder) });
      case 3:
        return readSqlValue({ kind: "text", value: this.string() });
      case 4:
        return this.data();
      default:
        throw damagedReplicaStorage();
    }
  }
  end(): void {
    if (this.decoder.pos !== this.bytes.length) throw damagedReplicaStorage();
  }
}

export function encodeStoredKey(key: readonly SqlValue[]): Buffer {
  const encoder = encoding.createEncoder();
  encoding.writeUint8Array(encoder, keyPrefix);
  encoding.writeVarUint(encoder, key.length);
  for (const value of key) writeStoredSqlValue(encoder, value);
  return Buffer.from(encoding.toUint8Array(encoder));
}

export function storedTextKeySql(valueSql: string, byteLength: number): string {
  if (!Number.isSafeInteger(byteLength) || byteLength < 0 || byteLength > 0x3fffffff)
    throw damagedReplicaStorage();
  const encoder = encoding.createEncoder();
  encoding.writeUint8Array(encoder, keyPrefix);
  encoding.writeVarUint(encoder, 1);
  encoding.writeUint8(encoder, 3);
  encoding.writeVarUint(encoder, byteLength);
  const prefix = Buffer.from(encoding.toUint8Array(encoder)).toString("hex");
  return `CASE WHEN length(CAST(${valueSql} AS BLOB))=${byteLength} THEN CAST(X'${prefix}'||CAST(${valueSql} AS BLOB)AS BLOB)END`;
}

export function decodeStoredKey(value: unknown): readonly SqlValue[] {
  return readStoredKey(value, reader => reader.sql(), readSqlValue);
}

// 滚动元数据嵌套二进制记录，避免在 WebKit 上逐字节截取长十六进制字符串。
export function decodeStoredNativeValues(
  value: Uint8Array
): readonly ReturnType<typeof nativeValue>[] {
  return readStoredKey(
    value,
    reader => reader.native(),
    item => nativeValue(readSqlValue(item))
  );
}

function readStoredKey<T>(
  value: unknown,
  read: (reader: StoredValueReader) => T,
  legacy: (item: unknown) => T
): readonly T[] {
  const bytes = isReplicaBytes(value) || Buffer.isBuffer(value) ? value : undefined;
  if (bytes && bytes[0] === keyPrefix[0]) {
    const reader = new StoredValueReader(bytes);
    if (reader.byte() !== keyPrefix[0] || reader.byte() !== keyPrefix[1])
      throw damagedReplicaStorage();
    const count = reader.count(),
      values: T[] = [];
    for (let index = 0; index < count; index++) values.push(read(reader));
    reader.end();
    return values;
  }
  let parsed: unknown;
  if (typeof value === "string") parsed = JSON.parse(value);
  else if (bytes) parsed = JSON.parse(text.decode(bytes));
  else throw damagedReplicaStorage();
  if (!Array.isArray(parsed)) throw damagedReplicaStorage();
  return parsed.map(legacy);
}

export interface StoredReferenceBasis {
  readonly sharedBirth: string;
  readonly tables?: readonly string[];
}

const referenceTables = new WeakMap<StoredReferenceBasis, ReadonlyMap<string, number>>();
const referenceSeeds = new WeakMap<StoredReferenceBasis, number>();
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});
function crc32(bytes: Uint8Array, seed = 0): number {
  let crc = seed ^ 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255]!;
  return (crc ^ 0xffffffff) >>> 0;
}
function referenceSeed(basis: StoredReferenceBasis): number {
  let seed = referenceSeeds.get(basis);
  if (seed === undefined) {
    seed = crc32(encodeUtf8(canonicalJson(basis)));
    referenceSeeds.set(basis, seed);
  }
  return seed;
}
function tableIndex(basis: StoredReferenceBasis, table: string): number | undefined {
  let ids = referenceTables.get(basis);
  if (!ids) {
    ids = new Map((basis.tables ?? []).map((name, index) => [name, index]));
    referenceTables.set(basis, ids);
  }
  return ids.get(table);
}

const uuidText = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hexText = /^(?:[0-9a-f]{2}){16,}$/;

function writeReferenceText(encoder: encoding.Encoder, value: string): void {
  if (uuidText.test(value)) {
    encoding.writeUint8(encoder, 1);
    encoding.writeUint8Array(encoder, Buffer.from(value.replaceAll("-", ""), "hex"));
    return;
  }
  if (hexText.test(value)) {
    encoding.writeUint8(encoder, 2);
    encoding.writeVarUint8Array(encoder, Buffer.from(value, "hex"));
    return;
  }
  if (value.startsWith("[")) {
    let key: Buffer | undefined;
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed)) {
        const values = parsed.map(readSqlValue);
        if (canonicalJson(values) === value) {
          const encoded = encodeStoredKey(values);
          if (canonicalJson(decodeStoredKey(encoded)) === value) key = encoded;
        }
      }
    } catch {
      // 未知或非规范字符串不重解释，按原文字保留。
    }
    if (key) {
      encoding.writeUint8(encoder, 3);
      encoding.writeVarUint8Array(encoder, key);
      return;
    }
  }
  const bytes = encodeUtf8(value);
  if (decodeUtf8(bytes) === value) {
    encoding.writeUint8(encoder, 0);
    encoding.writeVarUint8Array(encoder, bytes);
  } else {
    encoding.writeUint8(encoder, 4);
    encoding.writeVarString(encoder, JSON.stringify(value));
  }
}

function readReferenceText(reader: StoredValueReader, tables?: readonly string[]): string {
  switch (reader.byte()) {
    case 0:
      return reader.string();
    case 1: {
      const bytes = Buffer.alloc(16);
      for (let at = 0; at < bytes.length; at++) bytes[at] = reader.byte();
      const hex = bytes.toString("hex");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
    case 2:
      return Buffer.from(reader.data()).toString("hex");
    case 3:
      return canonicalJson(decodeStoredKey(reader.data()));
    case 4: {
      const raw = reader.string(),
        value: unknown = JSON.parse(raw);
      if (typeof value !== "string" || JSON.stringify(value) !== raw) throw damagedReplicaStorage();
      return value;
    }
    case 5: {
      const name = tables?.[reader.uint()];
      if (name === undefined) throw damagedReplicaStorage();
      return name;
    }
    default:
      throw damagedReplicaStorage();
  }
}

/** 基准由所属资料库固定保存，不依赖可变表编号或当前网络profile。 */
export function encodeStoredReference(ref: RowReference, basis: StoredReferenceBasis): Buffer {
  const table = tableIndex(basis, ref.table);
  if (
    table !== undefined &&
    table < 128 &&
    ref.birth === basis.sharedBirth &&
    uuidText.test(ref.key)
  ) {
    const result = Buffer.allocUnsafe(26);
    result[0] = referencePrefix[0]!;
    result[1] = referencePrefix[1]!;
    result[2] = 5;
    result[3] = table;
    result[4] = 1;
    result.write(ref.key.replaceAll("-", ""), 5, 16, "hex");
    result[21] = 0;
    result.writeUInt32BE(crc32(result.subarray(0, 22), referenceSeed(basis)), 22);
    return result;
  }
  const encoder = encoding.createEncoder();
  encoding.writeUint8Array(encoder, referencePrefix);
  if (table === undefined) writeReferenceText(encoder, ref.table);
  else {
    encoding.writeUint8(encoder, 5);
    encoding.writeVarUint(encoder, table);
  }
  writeReferenceText(encoder, ref.key);
  encoding.writeUint8(encoder, ref.birth === basis.sharedBirth ? 0 : 1);
  if (ref.birth !== basis.sharedBirth) writeReferenceText(encoder, ref.birth);
  const body = encoding.toUint8Array(encoder),
    result = Buffer.allocUnsafe(body.length + 4);
  result.set(body);
  result.writeUInt32BE(crc32(body, referenceSeed(basis)), body.length);
  return result;
}

export function storedReferenceRange(
  table: string,
  key?: string,
  basis?: StoredReferenceBasis
): readonly [Buffer, Buffer] {
  const encoder = encoding.createEncoder();
  encoding.writeUint8Array(encoder, referencePrefix);
  const index = basis && tableIndex(basis, table);
  if (index === undefined) writeReferenceText(encoder, table);
  else {
    encoding.writeUint8(encoder, 5);
    encoding.writeVarUint(encoder, index);
  }
  if (key !== undefined) writeReferenceText(encoder, key);
  const lower = Buffer.from(encoding.toUint8Array(encoder)),
    upper = Buffer.from(lower);
  for (let at = upper.length - 1; at >= 0; at--) {
    if (upper[at] === 255) continue;
    upper[at] = (upper[at] ?? 0) + 1;
    return [lower, upper.subarray(0, at + 1)];
  }
  throw damagedReplicaStorage();
}

export function decodeStoredReference(
  bytes: Uint8Array,
  basis: StoredReferenceBasis
): RowReference {
  if (bytes.length < 4) throw damagedReplicaStorage();
  const body = bytes.subarray(0, -4),
    check = Buffer.from(bytes.subarray(-4)).readUInt32BE();
  if (crc32(body, referenceSeed(basis)) !== check) throw damagedReplicaStorage();
  const reader = new StoredValueReader(body);
  for (const expected of referencePrefix)
    if (reader.byte() !== expected) throw damagedReplicaStorage();
  const table = readReferenceText(reader, basis.tables),
    key = readReferenceText(reader),
    birthKind = reader.byte();
  if (birthKind !== 0 && birthKind !== 1) throw damagedReplicaStorage();
  const birth = birthKind === 0 ? basis.sharedBirth : readReferenceText(reader);
  reader.end();
  return { table, key, birth };
}
