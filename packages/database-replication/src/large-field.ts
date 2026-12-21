import type Database from "better-sqlite3";
import { canonicalJson, encodeReplicaEvent, type ReplicaEvent } from "@tau/db-schema/replication";
import { isReplicaBytes, Buffer, encodeUtf8 } from "./bytes";
import { createHash } from "./crypto";
import { bytesHash } from "./objects";

export type ReplicaFieldKind = "roots" | "pages" | "chunks";
export const replicaFieldChunkBytes = 1024 * 1024;
export const replicaFieldMaxBytes = 256 * replicaFieldChunkBytes;
const pageChunks = 1024;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const invalid = (): never => {
  throw new Error("REPLICA_FIELD_INVALID");
};
const pending = (): never => {
  throw new Error("REPLICA_FIELD_PENDING");
};
type ObjectGet = (kind: ReplicaFieldKind, hash: string) => Uint8Array | undefined;
type ObjectPut = (kind: ReplicaFieldKind, hash: string, bytes: Uint8Array) => void;
type JsonObject = Record<string, unknown>;
const object = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);
function digest(value: unknown): string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value) ? value : invalid();
}
function count(value: unknown, max: number) {
  const n = Number(value);
  return typeof value === "string" &&
    Number.isSafeInteger(n) &&
    n > 0 &&
    n <= max &&
    String(n) === value
    ? n
    : invalid();
}
function json(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(decoder.decode(bytes));
  } catch {
    return invalid();
  }
}
function manifest(bytes: Uint8Array, expected: string) {
  if (
    !bytes.length ||
    bytes.length > replicaFieldChunkBytes ||
    bytesHash(bytes) !== digest(expected)
  )
    return invalid();
  const value = json(bytes);
  if (!Array.isArray(value) || canonicalJson(value) !== decoder.decode(bytes)) return invalid();
  return value;
}
export function readReplicaFieldRoot(bytes: Uint8Array, expected: string) {
  const raw = manifest(bytes, expected);
  if (raw.length !== 5 || raw[0] !== "tau.field@1" || raw[1] !== "canonical-field-json@1")
    return invalid();
  const length = count(raw[2], replicaFieldMaxBytes);
  const chunks = Math.ceil(length / replicaFieldChunkBytes);
  if (
    length <= replicaFieldChunkBytes ||
    !Array.isArray(raw[4]) ||
    raw[4].length !== Math.ceil(chunks / pageChunks)
  )
    return invalid();
  const pages = raw[4].map((item: unknown, i: number) => {
    if (
      !Array.isArray(item) ||
      item.length !== 2 ||
      count(item[0], pageChunks) !== Math.min(pageChunks, chunks - i * pageChunks)
    )
      return invalid();
    return { count: Number(item[0]), hash: digest(item[1]) };
  });
  return { length, sha256: digest(raw[3]), pages };
}
export function readReplicaFieldPage(bytes: Uint8Array, expected: string) {
  const raw = manifest(bytes, expected);
  if (
    raw.length !== 2 ||
    raw[0] !== "tau.field-parts@1" ||
    !Array.isArray(raw[1]) ||
    !raw[1].length ||
    raw[1].length > pageChunks
  )
    return invalid();
  return raw[1].map((item: unknown) => {
    if (!Array.isArray(item) || item.length !== 2) return invalid();
    return { size: count(item[0], replicaFieldChunkBytes), hash: digest(item[1]) };
  });
}

function putValue(bytes: Uint8Array, put: ObjectPut) {
  if (bytes.length > replicaFieldMaxBytes) return invalid();
  const save = (kind: ReplicaFieldKind, b: Uint8Array) => {
    const hash = bytesHash(b);
    put(kind, hash, b);
    return hash;
  };
  const pages: string[][] = [];
  let parts: string[][] = [];
  for (let offset = 0; offset < bytes.length; offset += replicaFieldChunkBytes) {
    const chunk = bytes.subarray(offset, offset + replicaFieldChunkBytes);
    parts.push([String(chunk.length), save("chunks", chunk)]);
    if (parts.length === pageChunks || offset + chunk.length === bytes.length) {
      pages.push([
        String(parts.length),
        save("pages", encodeUtf8(canonicalJson(["tau.field-parts@1", parts]))),
      ]);
      parts = [];
    }
  }
  return save(
    "roots",
    encodeUtf8(
      canonicalJson([
        "tau.field@1",
        "canonical-field-json@1",
        String(bytes.length),
        bytesHash(bytes),
        pages,
      ])
    )
  );
}

type FieldRequest = readonly [ReplicaFieldKind, string];
function* getValue(
  root: ReturnType<typeof readReplicaFieldRoot>
): Generator<FieldRequest, JsonObject, Uint8Array> {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const whole = createHash("sha256");
  const strings: string[] = [];
  let offset = 0;
  for (const page of root.pages) {
    const parts = readReplicaFieldPage(yield ["pages", page.hash], page.hash);
    if (parts.length !== page.count) return invalid();
    for (const part of parts) {
      if (part.size !== Math.min(replicaFieldChunkBytes, root.length - offset)) return invalid();
      const bytes = yield ["chunks", part.hash];
      if (bytes.length !== part.size || bytesHash(bytes) !== part.hash) return invalid();
      whole.update(bytes);
      try {
        strings.push(text.decode(bytes, { stream: true }));
      } catch {
        return invalid();
      }
      offset += part.size;
    }
  }
  if (offset !== root.length || whole.digest("hex") !== root.sha256) return invalid();
  let raw: string, value: unknown;
  try {
    strings.push(text.decode());
    raw = strings.join("");
    value = JSON.parse(raw);
  } catch {
    return invalid();
  }
  if (!object(value) || typeof value.kind !== "string" || canonicalJson(value) !== raw)
    return invalid();
  return value;
}

function visitFieldSlots(value: unknown, visit: (fields: JsonObject, key: string) => void) {
  const row = (r: unknown) => {
    if (!object(r) || !object(r.ref) || !object(r.fields)) return;
    for (const field of Object.values(r.fields))
      if (object(field) && Object.hasOwn(field, "value")) visit(field, "value");
  };
  if (Array.isArray(value)) {
    for (const r of value) row(r);
    return;
  }
  if (!object(value)) return;
  if (Array.isArray(value.rows)) {
    for (const r of value.rows) row(r);
    return;
  }
  const event = value.kind === "publication" ? value.event : value;
  if (object(event) && Array.isArray(event.mutations)) {
    for (const mutation of event.mutations)
      if (object(mutation) && object(mutation.fields))
        for (const key of Object.keys(mutation.fields)) visit(mutation.fields, key);
  } else row(value);
}
function marker(value: unknown) {
  if (!object(value) || !Object.hasOwn(value, "$tauField")) return;
  if (Object.keys(value).length !== 1) return invalid();
  return digest(value.$tauField);
}
/** Only the declared FieldValue slots belong to the frame codec. */
export function containsReplicaFieldMarker(bytes: Uint8Array) {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).includes('"$tauField"');
}
function fieldReferences(frame: unknown) {
  const refs = new Map<string, number>();
  visitFieldSlots(frame, (fields, key) => {
    const hash = marker(fields[key]);
    if (hash) refs.set(hash, (refs.get(hash) ?? 0) + 1);
  });
  return refs;
}
export function replicaFieldReferences(bytes: Uint8Array): Map<string, number> {
  return containsReplicaFieldMarker(bytes) ? fieldReferences(json(bytes)) : new Map();
}
export function replicaFieldRoots(bytes: Uint8Array): string[] {
  return [...replicaFieldReferences(bytes).keys()];
}
export function assertReplicaFieldBudget(
  frameBytes: number,
  refs: ReadonlyMap<string, number>,
  sizes: ReadonlyMap<string, number>
): void {
  let total = frameBytes;
  for (const [hash, occurrences] of refs) {
    const size = sizes.get(hash) ?? pending();
    total += occurrences * (size - encodeUtf8(canonicalJson({ $tauField: hash })).length);
    if (!Number.isSafeInteger(total) || total > replicaFieldMaxBytes) return invalid();
  }
}
export function validateReplicaFieldWire(bytes: Uint8Array): void {
  if (bytes.length <= replicaFieldChunkBytes) return;
  visitFieldSlots(json(bytes), (fields, key) => {
    if (
      !marker(fields[key]) &&
      encodeUtf8(canonicalJson(fields[key])).length > replicaFieldChunkBytes
    )
      return invalid();
  });
}
export function deflateReplicaFields(bytes: Uint8Array, put: ObjectPut): Uint8Array {
  if (bytes.length <= replicaFieldChunkBytes) return bytes;
  if (bytes.length > replicaFieldMaxBytes) return invalid();
  return deflate(json(bytes), bytes, put);
}

export function encodeCapturedPacket(event: ReplicaEvent, put: ObjectPut): Uint8Array {
  const bytes = encodeReplicaEvent(event);
  if (bytes.length <= replicaFieldChunkBytes) return bytes;
  if (bytes.length > replicaFieldMaxBytes) return invalid();
  // 只复制会被大字段标记替换的字段容器，保留已校验的逻辑事件交给本机合并。
  const mutations = event.mutations.map(mutation =>
    mutation.kind === "delete" ? mutation : { ...mutation, fields: { ...mutation.fields } }
  );
  return deflate({ ...event, mutations }, bytes, put);
}

function deflate(frame: unknown, bytes: Uint8Array, put: ObjectPut): Uint8Array {
  let changed = false;
  const written = new Set<string>();
  const save: ObjectPut = (kind, hash, value) => {
    if (written.has(kind + hash)) return;
    put(kind, hash, value);
    written.add(kind + hash);
  };
  visitFieldSlots(frame, (fields, key) => {
    if (marker(fields[key])) return;
    const raw = encodeUtf8(canonicalJson(fields[key]));
    if (raw.length <= replicaFieldChunkBytes) return;
    fields[key] = { $tauField: putValue(raw, save) };
    changed = true;
  });
  return changed ? encodeUtf8(canonicalJson(frame)) : bytes;
}
// 同步存储与异步下载共用解码器。先按出现次数核对整帧预算，再逐块读取原件。
function* inflate(bytes: Uint8Array): Generator<FieldRequest, Uint8Array, Uint8Array> {
  if (!containsReplicaFieldMarker(bytes)) return bytes;
  const frame = json(bytes);
  const refs = fieldReferences(frame);
  if (!refs.size) return bytes;
  const sizes = new Map<string, number>();
  const roots = new Map<string, ReturnType<typeof readReplicaFieldRoot>>();
  for (const hash of refs.keys()) {
    const root = readReplicaFieldRoot(yield ["roots", hash], hash);
    sizes.set(hash, root.length);
    roots.set(hash, root);
  }
  assertReplicaFieldBudget(bytes.length, refs, sizes);
  if (canonicalJson(frame) !== decoder.decode(bytes)) return invalid();
  const values = new Map<string, JsonObject>();
  for (const [hash, root] of roots) values.set(hash, yield* getValue(root));
  visitFieldSlots(frame, (fields, key) => {
    const hash = marker(fields[key]);
    if (hash) fields[key] = values.get(hash) ?? invalid();
  });
  return encodeUtf8(canonicalJson(frame));
}

export function inflateReplicaFields(bytes: Uint8Array, get: ObjectGet): Uint8Array {
  const reader = inflate(bytes);
  let step = reader.next();
  while (!step.done) step = reader.next(get(...step.value) ?? pending());
  return step.value;
}

export async function inflateReplicaFieldsAsync(
  bytes: Uint8Array,
  get: (kind: ReplicaFieldKind, hash: string) => Promise<Uint8Array>
): Promise<Uint8Array> {
  const reader = inflate(bytes);
  let step = reader.next();
  let last: { hash: string; bytes: Uint8Array } | undefined;
  while (!step.done) {
    const [kind, hash] = step.value;
    const value: Uint8Array =
      kind === "chunks" && last?.hash === hash ? last.bytes : await get(kind, hash);
    last = kind === "chunks" ? { hash, bytes: value } : undefined;
    step = reader.next(value);
  }
  return step.value;
}

export function replicaFieldStorage(db: Database.Database): { get: ObjectGet; put: ObjectPut } {
  const get: ObjectGet = (kind, hash) => {
    const row = db
      .prepare("SELECT bytes FROM replica_field_objects WHERE kind=? AND hash=?")
      .pluck()
      .get(kind, Buffer.from(digest(hash), "hex"));
    if (row === undefined) return;
    if (!isReplicaBytes(row) || bytesHash(row) !== hash) return invalid();
    return row;
  };
  const put: ObjectPut = (kind, hash, bytes) => {
    if (
      !["roots", "pages", "chunks"].includes(kind) ||
      !bytes.length ||
      bytes.length > replicaFieldChunkBytes ||
      bytesHash(bytes) !== digest(hash)
    )
      return invalid();
    const inserted = db
      .prepare(
        "INSERT INTO replica_field_objects(kind,hash,bytes) VALUES(?,?,?) ON CONFLICT(kind,hash) DO NOTHING"
      )
      .run(kind, Buffer.from(hash, "hex"), bytes);
    if (!Number(inserted.changes) && !get(kind, hash)) return invalid();
  };
  return { get, put };
}
