export type SqlValue =
  | { readonly kind: "null" }
  | { readonly kind: "integer"; readonly value: string }
  | { readonly kind: "real"; readonly value: number }
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "blob"; readonly value: string };

export interface RowReference {
  readonly table: string;
  readonly key: string;
  readonly birth: string;
}

export type FieldValue =
  | {
      readonly kind: "values";
      readonly values: readonly SqlValue[];
      readonly references?: readonly ValueReference[];
    }
  | { readonly kind: "reference"; readonly target: RowReference };

export interface ValueReference {
  readonly target: RowReference;
  readonly required: boolean;
}

export function valueReferences(value: FieldValue): readonly ValueReference[] {
  return value.kind === "reference"
    ? [{ target: value.target, required: true }]
    : (value.references ?? []);
}

export const MAX_COUNTER = 9223372036854775807n;
const MIN_INTEGER = -9223372036854775808n;
const nativeBuffer = (
  globalThis as {
    Buffer?: {
      from(bytes: Uint8Array): { toString(encoding: "hex"): string };
      from(text: string, encoding: "hex"): Uint8Array;
    };
  }
).Buffer;
const invalidHex = /[^0-9a-f]/;
const isWellFormed = (String.prototype as { isWellFormed?: (this: string) => boolean })
  .isWellFormed;
const hexDigits = new Int16Array(128).fill(-1);
for (let index = 0; index < 10; index++) hexDigits[index + 48] = index;
for (let index = 0; index < 6; index++) hexDigits[index + 97] = index + 10;

const typedHex = (Uint8Array.prototype as { toHex?: (this: Uint8Array) => string }).toHex;
const bytesFromHex = (Uint8Array as { fromHex?: (text: string) => Uint8Array }).fromHex;
const hexPairs = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, "0"));
function hex(value: Uint8Array): string {
  if (typedHex && value.length >= 1024) return typedHex.call(value);
  if (nativeBuffer && value.byteLength >= 1024) return nativeBuffer.from(value).toString("hex");
  // 旧版 WebView 在长时间回放时可能保留 TextDecoder 的临时缓冲，分段查表限制额外空间。
  const parts: string[] = [];
  const pairs = new Array<string>(Math.min(8192, value.length));
  for (let offset = 0; offset < value.length; offset += pairs.length) {
    pairs.length = Math.min(pairs.length, value.length - offset);
    for (let index = 0; index < pairs.length; index++)
      pairs[index] = hexPairs[value[offset + index]];
    parts.push(pairs.join(""));
  }
  return parts.join("");
}

function unicodeText(value: string): string {
  if (isWellFormed) {
    if (!isWellFormed.call(value)) throw new Error("复制文本包含未配对的 Unicode 代理项");
    return value;
  }
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(++index);
      if (!(next >= 0xdc00 && next <= 0xdfff))
        throw new Error("复制文本包含未配对的 Unicode 代理项");
    } else if (unit >= 0xdc00 && unit <= 0xdfff)
      throw new Error("复制文本包含未配对的 Unicode 代理项");
  }
  return value;
}

export function assertCounter(value: unknown, zero = false): asserts value is string {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,18})$/.test(value))
    throw new Error("复制计数不是规范十进制整数");
  const counter = BigInt(value);
  if (counter > MAX_COUNTER || (!zero && counter === 0n)) throw new Error("复制计数超出范围");
}

export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort(compareText)
      .map(key => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
      .join(",")}}`;
  }
  throw new Error("复制值不可规范编码");
}

// 字符串按 UTF-16 边界分段转义，输出字节和 canonicalJson 相同，不能切开代理对。
export function* quotedTextParts(text: string): Generator<string> {
  for (let offset = 0; offset < text.length;) {
    let end = Math.min(text.length, offset + 65536);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
    yield JSON.stringify(text.slice(offset, end)).slice(1, -1);
    offset = end;
  }
}

export function* canonicalParts(value: unknown): Generator<string> {
  if (typeof value === "string" && value.length > 65536) {
    yield '"';
    yield* quotedTextParts(value);
    yield '"';
  } else if (Array.isArray(value)) {
    yield "[";
    for (let i = 0; i < value.length; i++) {
      if (i) yield ",";
      yield* canonicalParts(value[i]);
    }
    yield "]";
  } else if (value && typeof value === "object") {
    const fields = value as Record<string, unknown>;
    yield "{";
    let first = true;
    for (const key of Object.keys(value).sort(compareText)) {
      if (!first) yield ",";
      first = false;
      yield JSON.stringify(key) + ":";
      yield* canonicalParts(fields[key]);
    }
    yield "}";
  } else yield canonicalJson(value);
}

// 只记住本机编码器生成或已完整核对的大列。对象若被复用，仍逐字比对不可变字符串。
const knownBlobs = new WeakMap<object, string>();
function blob(value: string): SqlValue {
  const result = { kind: "blob" as const, value };
  if (value.length >= 65536) knownBlobs.set(result, value);
  return result;
}

export function sqlValue(value: null | bigint | number | string | Uint8Array): SqlValue {
  if (value === null) return { kind: "null" };
  if (typeof value === "bigint") {
    if (value < MIN_INTEGER || value > MAX_COUNTER) throw new Error("SQLite 整数超出范围");
    return { kind: "integer", value: String(value) };
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("SQLite 实数必须有限");
    return { kind: "real", value };
  }
  if (typeof value === "string") return { kind: "text", value: unicodeText(value) };
  return blob(hex(value));
}

export function nativeValue(value: SqlValue): null | bigint | number | string | Uint8Array {
  switch (value.kind) {
    case "null":
      return null;
    case "integer":
      return BigInt(value.value);
    case "real":
      return value.value;
    case "text":
      return unicodeText(value.value);
    case "blob": {
      // 大字段可能按需从文件读回，校验与解码必须使用同一次读取的内容。
      const text = value.value;
      if (text.length % 2) throw new Error("SQLite 二进制编码无效");
      if (bytesFromHex && text.length >= 2048) {
        if (invalidHex.test(text)) throw new Error("SQLite 二进制编码无效");
        return bytesFromHex(text);
      }
      if (nativeBuffer && text.length >= 2048) {
        // Buffer 接受大写并会静默截断非法输入，必须先验证协议的规范小写表示。
        if (invalidHex.test(text)) throw new Error("SQLite 二进制编码无效");
        return new Uint8Array(nativeBuffer.from(text, "hex"));
      }
      const bytes = new Uint8Array(text.length / 2);
      for (let index = 0; index < bytes.length; index++) {
        const high = hexDigits[text.charCodeAt(index * 2)] ?? -1,
          low = hexDigits[text.charCodeAt(index * 2 + 1)] ?? -1;
        if (high < 0 || low < 0) throw new Error("SQLite 二进制编码无效");
        bytes[index] = (high << 4) | low;
      }
      return bytes;
    }
  }
}

export function readObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("复制对象无效");
  return value as Record<string, unknown>;
}

export function readText(value: unknown): string {
  if (typeof value !== "string" || !value.length || value.length > 4096 || value.includes("\0"))
    throw new Error("复制标识无效");
  return unicodeText(value);
}

export function readSqlValue(input: unknown): SqlValue {
  const value = readObject(input);
  switch (value.kind) {
    case "null":
      return { kind: "null" };
    case "integer": {
      if (
        typeof value.value !== "string" ||
        !/^-?(0|[1-9][0-9]{0,18})$/.test(value.value) ||
        value.value === "-0"
      )
        throw new Error("SQLite 整数编码无效");
      const integer = BigInt(value.value);
      if (integer < MIN_INTEGER || integer > MAX_COUNTER) throw new Error("SQLite 整数超出范围");
      return { kind: "integer", value: value.value };
    }
    case "real":
      if (typeof value.value !== "number" || !Number.isFinite(value.value))
        throw new Error("SQLite 实数无效");
      return { kind: "real", value: value.value };
    case "text":
      if (typeof value.value !== "string") throw new Error("SQLite 文本无效");
      return { kind: "text", value: unicodeText(value.value) };
    case "blob": {
      const text = value.value;
      if (
        typeof text !== "string" ||
        text.length % 2 ||
        (knownBlobs.get(value) !== text && invalidHex.test(text))
      )
        throw new Error("SQLite 二进制编码无效");
      return blob(text);
    }
    default:
      throw new Error("未知 SQLite 值类型");
  }
}

export function readReference(input: unknown): RowReference {
  const value = readObject(input);
  return { table: readText(value.table), key: readText(value.key), birth: readText(value.birth) };
}

const referenceKeys = new WeakMap<
  RowReference,
  {
    table: string;
    key: string;
    birth: string;
    reference: string;
    entity?: string;
  }
>();

function indexedReference(ref: RowReference) {
  let known = referenceKeys.get(ref);
  if (!known || known.table !== ref.table || known.key !== ref.key || known.birth !== ref.birth) {
    known = {
      table: ref.table,
      key: ref.key,
      birth: ref.birth,
      reference: JSON.stringify([ref.table, ref.key, ref.birth]),
    };
    referenceKeys.set(ref, known);
  }
  return known;
}

export const referenceKey = (ref: RowReference) => indexedReference(ref).reference;
export const entityKey = (ref: RowReference) => {
  const known = indexedReference(ref);
  return (known.entity ??= JSON.stringify([ref.table, ref.key]));
};

export function readFieldValue(input: unknown): FieldValue {
  const value = readObject(input);
  if (value.kind === "reference") return { kind: "reference", target: readReference(value.target) };
  if (value.kind !== "values" || !Array.isArray(value.values)) throw new Error("复制字段值无效");
  if (value.references !== undefined && !Array.isArray(value.references))
    throw new Error("结构化字段引用无效");
  const references = Array.isArray(value.references)
    ? value.references.map(input => {
        const reference = readObject(input);
        if (typeof reference.required !== "boolean") throw new Error("结构化引用约束无效");
        return { target: readReference(reference.target), required: reference.required };
      })
    : undefined;
  return {
    kind: "values",
    values: value.values.map(readSqlValue),
    ...(references ? { references } : {}),
  };
}
