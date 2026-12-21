import {
  readReference,
  referenceKey,
  type FieldValue,
  type LogicalRow,
  type RowReference,
  type SqlValue,
  type Stamp,
  type ValueReference,
  type VersionedField,
} from "@tau/db-schema/replication";
import * as encoding from "lib0/encoding";
import { Buffer } from "./bytes";
import { quotedTextParts } from "./large-field";
import { readReplicaRowWitness, type ReplicaRowWitness } from "./row-witness";
import { decodeStoredPayload, encodeStoredPayload } from "./stored-payload";
import { StoredValueReader, damagedReplicaStorage, writeStoredSqlValue } from "./stored-values";

export interface StoredReplicaRow {
  readonly row_key: string;
  readonly table_name: string;
  readonly global_key: string;
  readonly birth: string;
  readonly payload: Uint8Array;
}

function writeReference(encoder: encoding.Encoder, ref: RowReference): void {
  for (const value of [ref.table, ref.key, ref.birth]) encoding.writeVarString(encoder, value);
}

function writeField(encoder: encoding.Encoder, field: FieldValue): void {
  if (field.kind === "reference") {
    encoding.writeUint8(encoder, 1);
    writeReference(encoder, field.target);
    return;
  }
  encoding.writeUint8(encoder, 0);
  encoding.writeVarUint(encoder, field.values.length);
  for (const value of field.values) writeStoredSqlValue(encoder, value);
  encoding.writeUint8(encoder, field.references === undefined ? 0 : 1);
  if (field.references !== undefined) {
    encoding.writeVarUint(encoder, field.references.length);
    for (const reference of field.references) {
      writeReference(encoder, reference.target);
      encoding.writeUint8(encoder, reference.required ? 1 : 0);
    }
  }
}

function boolean(reader: StoredValueReader): boolean {
  const value = reader.byte();
  if (value > 1) throw damagedReplicaStorage();
  return value === 1;
}

function readReferenceValue(reader: StoredValueReader): RowReference {
  return readReference({ table: reader.string(), key: reader.string(), birth: reader.string() });
}

function readField(reader: StoredValueReader): FieldValue {
  const kind = reader.byte();
  if (kind === 1) return { kind: "reference", target: readReferenceValue(reader) };
  if (kind !== 0) throw damagedReplicaStorage();
  const count = reader.count(),
    values: SqlValue[] = [];
  for (let index = 0; index < count; index++) values.push(reader.sql());
  const references: ValueReference[] | undefined = boolean(reader) ? [] : undefined;
  if (references) {
    const count = reader.count();
    for (let index = 0; index < count; index++)
      references.push({ target: readReferenceValue(reader), required: boolean(reader) });
  }
  return { kind: "values", values, ...(references === undefined ? {} : { references }) };
}

/** 二进制列已经由存储编解码器核对，规范十六进制每个字符固定占一字节。 */
function logicalBytes(row: LogicalRow) {
  let bytes = 0;
  const json = JSON.stringify(row, (_key, value: unknown) => {
    if (typeof value === "string" && value.length > 65536) {
      for (const part of quotedTextParts(value)) bytes += Buffer.byteLength(part, "utf8");
      return "";
    }
    if (value && typeof value === "object" && Reflect.get(value, "kind") === "blob") {
      const hex: unknown = Reflect.get(value, "value");
      if (typeof hex === "string") {
        bytes += hex.length;
        return { ...value, value: "" };
      }
    }
    return value;
  });
  return Buffer.byteLength(json, "utf8") + bytes;
}

export function encodeStoredRow(
  row: LogicalRow,
  dictionary?: Uint8Array,
  temporary = false
): Buffer {
  const versions: { stamp: Stamp; event: string }[] = [],
    known = new Map<string, number>();
  const version = (stamp: Stamp, event: string) => {
    const key = JSON.stringify([stamp.clock, stamp.actor, stamp.sequence, event]);
    let index = known.get(key);
    if (index === undefined) {
      index = versions.length;
      known.set(key, index);
      versions.push({ stamp, event });
    }
    return index;
  };
  const lifecycle = version(row.lifecycle, row.lifecycleEvent);
  const fields = Object.entries(row.fields).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0
  );
  const indices = fields.map(([, field]) => version(field.stamp, field.event));
  const encoder = encoding.createEncoder();
  encoding.writeUint8(encoder, row.deleted ? 1 : 0);
  encoding.writeVarUint(encoder, versions.length);
  for (const { stamp, event } of versions)
    for (const value of [stamp.clock, stamp.actor, stamp.sequence, event])
      encoding.writeVarString(encoder, value);
  encoding.writeVarUint(encoder, lifecycle);
  encoding.writeVarUint(encoder, fields.length);
  for (const [index, [id, field]] of fields.entries()) {
    encoding.writeVarString(encoder, id);
    encoding.writeVarUint(encoder, indices[index]);
    writeField(encoder, field.value);
    encoding.writeUint8(encoder, field.sources === undefined ? 0 : 1);
    if (field.sources !== undefined) {
      encoding.writeVarUint(encoder, field.sources.length);
      for (const source of field.sources) encoding.writeVarString(encoder, source);
    }
  }
  return encodeStoredPayload(
    encoding.toUint8Array(encoder),
    logicalBytes(row),
    dictionary,
    temporary ? 0 : encoding.length(encoder) >= 256 * 1024 ? 1 : 6
  );
}

/** 身份由已有SQL主键及其分解列共同核对，载荷不再重复一份同样的引用。 */
export function decodeStoredRow(
  record: StoredReplicaRow,
  dictionary: () => Uint8Array | undefined,
  maxBytes = 0xffffffff,
  restore?: (ref: RowReference, witness: ReplicaRowWitness) => LogicalRow
): unknown {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 0xffffffff)
    throw damagedReplicaStorage();
  const ref = readReference({
    table: record.table_name,
    key: record.global_key,
    birth: record.birth,
  });
  if (referenceKey(ref) !== record.row_key) throw damagedReplicaStorage();
  const witness = readReplicaRowWitness(record.payload);
  if (witness) {
    if (!restore || witness.bytes > maxBytes) throw damagedReplicaStorage();
    return restore(ref, witness);
  }
  const bytes = decodeStoredPayload(record.payload, dictionary, maxBytes);
  if (!bytes) throw damagedReplicaStorage();
  const reader = new StoredValueReader(bytes.bytes),
    deleted = boolean(reader);
  const count = reader.count(),
    versions: { stamp: Stamp; event: string }[] = [];
  for (let index = 0; index < count; index++)
    versions.push({
      stamp: { clock: reader.string(), actor: reader.string(), sequence: reader.string() },
      event: reader.string(),
    });
  const version = () => {
    const value = versions[reader.uint()];
    if (!value) throw damagedReplicaStorage();
    return value;
  };
  const lifecycle = version(),
    fields: [string, VersionedField][] = [],
    ids = new Set<string>();
  const fieldCount = reader.count();
  for (let index = 0; index < fieldCount; index++) {
    const id = reader.string();
    if (ids.has(id)) throw damagedReplicaStorage();
    ids.add(id);
    const selected = version(),
      value = readField(reader);
    const sources: string[] | undefined = boolean(reader) ? [] : undefined;
    if (sources) {
      const count = reader.count();
      for (let index = 0; index < count; index++) sources.push(reader.string());
    }
    fields.push([id, { ...selected, value, ...(sources === undefined ? {} : { sources }) }]);
  }
  reader.end();
  const row = {
    ref,
    deleted,
    lifecycle: lifecycle.stamp,
    lifecycleEvent: lifecycle.event,
    fields: Object.fromEntries(fields),
  };
  // 解码结果只有明确的JSON值，键序不影响UTF-8长度，无需为长度核验再排序整行。
  if (logicalBytes(row) !== bytes.logicalByteLength) throw damagedReplicaStorage();
  return row;
}
