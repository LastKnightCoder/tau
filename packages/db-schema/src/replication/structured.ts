import type { ReplicaCodecs, ReplicaValueCodec } from "./model";
import type { JsonReferenceDefinition, ReplicationField } from "./profile";
import {
  canonicalJson,
  compareText,
  nativeValue,
  readObject,
  readReference,
  referenceKey,
  type FieldValue,
  type RowReference,
  type SqlValue,
  type ValueReference,
} from "./value";

type JsonId = string | number;
type SelectedReference = JsonReferenceDefinition & { readonly targetTable: string };

function visitJsonPath(
  input: unknown,
  path: readonly string[],
  transform: (value: unknown, parent: unknown) => unknown,
  parent?: unknown,
  strict = true
): unknown {
  if (!path.length) return transform(input, parent);
  if (input === null) return input;
  if (typeof input !== "object") {
    if (!strict) return input;
    throw new Error("JSON 引用路径穿过非容器值");
  }
  const [part, ...tail] = path;
  if (part === "*") {
    if (Array.isArray(input))
      return input.map(value => visitJsonPath(value, tail, transform, input, strict));
    return Object.fromEntries(
      Object.entries(input).map(([key, value]) => [
        key,
        visitJsonPath(value, tail, transform, input, strict),
      ])
    );
  }
  if (part === undefined || !Object.hasOwn(input, part)) return input;
  if (Array.isArray(input)) {
    if (!/^(0|[1-9][0-9]*)$/.test(part)) throw new Error("JSON 数组引用路径无效");
    return input.map((value, index) =>
      String(index) === part ? visitJsonPath(value, tail, transform, input, strict) : value
    );
  }
  return Object.fromEntries(
    Object.entries(input).map(([key, value]) => [
      key,
      key === part ? visitJsonPath(value, tail, transform, input, strict) : value,
    ])
  );
}

export function mapJsonPath(
  input: unknown,
  path: readonly string[],
  transform: (value: unknown, parent: unknown) => unknown,
  strict = true
): unknown {
  return visitJsonPath(input, path, transform, undefined, strict);
}

/** 只读遍历不构造替换树。路径的空值和通配符语义与 mapJsonPath 一致。 */
export function forEachJsonPath(
  input: unknown,
  path: readonly string[],
  visit: (value: unknown, parent: unknown) => void
) {
  function walk(value: unknown, depth: number, parent?: unknown): void {
    const part = path[depth];
    if (part === undefined) return visit(value, parent);
    if (value === null) return;
    if (typeof value !== "object") throw new Error("JSON 引用路径穿过非容器值");
    if (part === "*") {
      for (const child of Array.isArray(value) ? value : Object.values(value))
        walk(child, depth + 1, value);
    } else if (Object.hasOwn(value, part)) {
      if (Array.isArray(value) && !/^(0|[1-9][0-9]*)$/.test(part))
        throw new Error("JSON 数组引用路径无效");
      walk(Reflect.get(value, part), depth + 1, value);
    }
  }
  walk(input, 0);
}

function selected(
  definition: JsonReferenceDefinition,
  value: unknown,
  parent: unknown
): SelectedReference | undefined {
  if (value === null || definition.emptyValues?.some(empty => empty === value)) return;
  if (!definition.variants) return definition;
  const object = readObject(parent),
    kind = object[definition.discriminator ?? ""];
  if (typeof kind !== "string" || !Object.hasOwn(definition.variants, kind))
    throw new Error("JSON 多态引用类型未声明");
  const targetTable = definition.variants[kind];
  return targetTable ? { ...definition, targetTable } : undefined;
}

function transformSql(
  value: SqlValue,
  definitions: readonly JsonReferenceDefinition[],
  transform: (value: unknown, definition: SelectedReference) => unknown
): SqlValue {
  if (value.kind === "null") return value;
  if (value.kind !== "text") throw new Error("JSON 引用列要求文本或 NULL");
  let json: unknown = JSON.parse(value.value);
  for (const definition of definitions)
    json = mapJsonPath(json, definition.path, (value, parent) => {
      if (definition.keyPrefix) {
        let kind: string, address: unknown;
        if (typeof value === "string") {
          const split = value.lastIndexOf(":");
          kind = value.slice(0, split);
          address = value.slice(split + 1);
          if (split <= 0 || !/^[1-9][0-9]*$/.test(String(address)))
            throw new Error("实体键地址无效");
        } else {
          const key = readObject(value);
          if (Object.keys(key).length !== 2 || typeof key.$tauKey !== "string")
            throw new Error("实体键稳定引用无效");
          kind = key.$tauKey;
          address = key.value;
        }
        const targetTable =
          definition.variants && Object.hasOwn(definition.variants, kind)
            ? definition.variants[kind]
            : undefined;
        if (!targetTable) throw new Error("实体键类型未声明");
        const result = transform(address, { ...definition, targetTable });
        return typeof result === "object" ? { $tauKey: kind, value: result } : `${kind}:${result}`;
      }
      const reference = selected(definition, value, parent);
      return reference ? transform(value, reference) : value;
    });
  return { kind: "text", value: canonicalJson(json) };
}

function id(value: unknown): JsonId {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  throw new Error("JSON 引用必须是安全整数或字符串");
}

function marker(
  input: unknown,
  definition: SelectedReference
): {
  ref: RowReference;
  format: "string" | "number";
} {
  const value = readObject(input),
    ref = readReference(value.$tauRef);
  if (
    Object.keys(value).length !== 2 ||
    ref.table !== definition.targetTable ||
    (value.$type !== "string" && value.$type !== "number")
  )
    throw new Error("JSON 稳定引用与声明不匹配");
  return { ref, format: value.$type };
}

export function orderedValueReferences(references: readonly ValueReference[]): ValueReference[] {
  const unique = new Map<string, ValueReference>();
  for (const reference of references) {
    const key = referenceKey(reference.target),
      existing = unique.get(key);
    unique.set(key, {
      target: reference.target,
      required: reference.required || Boolean(existing?.required),
    });
  }
  return [...unique.entries()]
    .sort(([left], [right]) => compareText(left, right))
    .map(([, reference]) => reference);
}

export function encodeJsonReferences(
  value: SqlValue,
  definitions: readonly JsonReferenceDefinition[],
  resolve: (value: JsonId, reference: SelectedReference) => RowReference
): { value: SqlValue; references: readonly ValueReference[] } {
  const references: ValueReference[] = [];
  const encoded = transformSql(value, definitions, (input, definition) => {
    const raw = id(input),
      target = resolve(raw, definition);
    if (target.table !== definition.targetTable) throw new Error("JSON 引用解析返回错误类型");
    references.push({ target, required: definition.required !== false });
    return { $tauRef: target, $type: typeof raw };
  });
  return { value: encoded, references: orderedValueReferences(references) };
}

/** 遍历 SQL 中的原始 JSON 地址，复用编码时的多态与空引用规则。 */
export function visitJsonReferences(
  value: SqlValue,
  definitions: readonly JsonReferenceDefinition[],
  visit: (value: JsonId, reference: SelectedReference) => void
): void {
  if (value.kind === "null") return;
  if (value.kind !== "text") throw new Error("JSON 引用列要求文本或 NULL");
  if (definitions.some(definition => definition.keyPrefix)) {
    transformSql(value, definitions, (input, definition) => {
      visit(id(input), definition);
      return input;
    });
    return;
  }
  const json: unknown = JSON.parse(value.value);
  for (const definition of definitions)
    forEachJsonPath(json, definition.path, (input, parent) => {
      const target = selected(definition, input, parent);
      if (target) visit(id(input), target);
    });
}

export function decodeJsonReferences(
  value: SqlValue,
  definitions: readonly JsonReferenceDefinition[],
  resolve: (ref: RowReference, required: boolean) => SqlValue
): SqlValue {
  return transformSql(value, definitions, (input, definition) => {
    const { ref, format } = marker(input, definition),
      raw = nativeValue(resolve(ref, definition.required !== false));
    if (typeof raw !== "bigint" && typeof raw !== "number" && typeof raw !== "string")
      throw new Error("JSON 引用地址类型无效");
    if (format === "string") return String(raw);
    const number = Number(raw);
    if (!Number.isSafeInteger(number) || String(number) !== String(raw))
      throw new Error("JSON 数字引用超出安全范围");
    return number;
  });
}

export function withJsonValueReferences(
  field: ReplicationField,
  value: FieldValue,
  codecs: ReplicaCodecs
): FieldValue {
  if (!field.jsonReferences) return value;
  if (value.kind !== "values") throw new Error("JSON 字段不能是整列引用");
  const sql = field.codec ? codecs[field.codec]?.toSql(value) : value.values;
  if (!sql || sql.length !== 1 || !sql[0]) throw new Error("JSON 引用列数无效");
  return { ...value, references: readJsonValueReferences(sql[0], field.jsonReferences) };
}

export function readJsonValueReferences(
  sql: SqlValue,
  definitions: readonly JsonReferenceDefinition[]
): readonly ValueReference[] {
  const references: ValueReference[] = [];
  transformSql(sql, definitions, (input, definition) => {
    const { ref } = marker(input, definition);
    references.push({ target: ref, required: definition.required !== false });
    return input;
  });
  return orderedValueReferences(references);
}

export function normalizeJsonSql(value: SqlValue): SqlValue {
  if (value.kind === "null") return value;
  if (value.kind !== "text") throw new Error("JSON 列类型无效");
  return { kind: "text", value: canonicalJson(JSON.parse(value.value)) };
}

export function codecSqlDefinitions(
  field: ReplicationField,
  codec: ReplicaValueCodec,
  values: readonly SqlValue[]
) {
  const definitions = codec.sqlReferences?.(values) ?? [];
  const seen = new Set<number>();
  for (const group of definitions) {
    if (
      !field.codecReferences ||
      field.jsonReferences ||
      !Number.isSafeInteger(group.column) ||
      group.column < 0 ||
      group.column >= field.columns.length ||
      seen.has(group.column) ||
      !group.definitions.length
    )
      throw new Error("存储类型的 SQL 引用列无效");
    seen.add(group.column);
    for (const definition of group.definitions) {
      const targets = definition.variants
        ? Object.values(definition.variants).filter((name): name is string => name !== null)
        : [definition.targetTable];
      if (
        definition.path.some(part => typeof part !== "string") ||
        !targets.includes(definition.targetTable) ||
        Boolean(definition.variants) !==
          Boolean(definition.discriminator || definition.keyPrefix) ||
        (definition.keyPrefix !== undefined && definition.keyPrefix !== true) ||
        (definition.keyPrefix && Boolean(definition.discriminator)) ||
        definition.targetCatalog ||
        definition.relation ||
        targets.some(
          target =>
            !field.codecReferences!.some(
              reference =>
                reference.targetTable === target &&
                reference.required === (definition.required !== false)
            )
        )
      )
        throw new Error("存储类型的 SQL 引用超出字段声明");
    }
    for (let left = 0; left < group.definitions.length; left++)
      for (let right = left + 1; right < group.definitions.length; right++) {
        const a = group.definitions[left]?.path ?? [],
          b = group.definitions[right]?.path ?? [];
        if (
          a
            .slice(0, Math.min(a.length, b.length))
            .every((part, at) => part === "*" || b[at] === "*" || part === b[at])
        )
          throw new Error("存储类型的 SQL 引用路径重叠");
      }
  }
  return definitions;
}

export function encodeCodecSqlReferences(
  field: ReplicationField,
  codec: ReplicaValueCodec,
  values: readonly SqlValue[],
  resolve: (value: JsonId, definition: SelectedReference) => RowReference
): readonly SqlValue[] {
  const result = [...values];
  for (const group of codecSqlDefinitions(field, codec, values)) {
    const value = values[group.column];
    if (!value) throw new Error("存储类型的 SQL 引用列缺失");
    result[group.column] = encodeJsonReferences(value, group.definitions, resolve).value;
  }
  return result;
}

/** 捕获与本机范围读取沿同一条声明转换，保持完整合并状态的引用。 */
export function encodeSqlFieldValue(
  field: ReplicationField,
  input: readonly SqlValue[],
  codecs: ReplicaCodecs,
  context: Parameters<ReplicaValueCodec["fromSql"]>[2],
  resolve: Parameters<typeof encodeJsonReferences>[2],
  previous?: FieldValue
): FieldValue {
  let sql = [...input];
  let references: readonly ValueReference[] | undefined;
  if (field.jsonReferences) {
    if (sql.length !== 1 || !sql[0]) throw new Error("JSON 引用列数无效");
    const encoded = encodeJsonReferences(sql[0], field.jsonReferences, resolve);
    sql = [encoded.value];
    references = encoded.references;
  }
  if (!field.codec) return { kind: "values", values: sql, ...(references ? { references } : {}) };
  const codec = codecs[field.codec];
  if (!codec) throw new Error(`复制合并类型未装配: ${field.codec}`);
  if (codec.prepareSql) sql = [...codec.prepareSql(sql, context.row)];
  if (codec.sqlReferences) sql = [...encodeCodecSqlReferences(field, codec, sql, resolve)];
  const encoded = codec.fromSql(sql, previous, context);
  const merged = previous ? codec.merge(previous, encoded) : encoded;
  const decoded = field.codecReferences ? codec.toSqlWithReferences?.(merged) : undefined;
  if (decoded) {
    references = checkedCodecReferences(field, decoded.references);
  } else if (field.codecReferences) {
    const complete = withCodecValueReferences(field, merged, codecs);
    references = complete.kind === "values" ? complete.references : undefined;
  }
  const restored = decoded?.values ?? codec.toSql(merged);
  const normalized = codec.normalizeSql ? codec.normalizeSql(sql, context.row) : sql;
  // 大 BLOB 已经是规范十六进制，逐列核对可避免为相同内容再分配两份 JSON。
  if (
    restored.length !== normalized.length ||
    Array.from(restored).some((value, index) => {
      const expected = normalized[index];
      if (
        value?.kind === "blob" &&
        expected?.kind === "blob" &&
        typeof value.value === "string" &&
        Object.hasOwn(value, "value") &&
        Object.hasOwn(expected, "value") &&
        Object.keys(value).length === 2 &&
        Object.keys(expected).length === 2
      )
        return value.value !== expected.value;
      return canonicalJson(value) !== canonicalJson(expected);
    })
  )
    throw new Error(`合并类型不能还原本机写入，保留原状态: ${field.id}`);
  if (encoded.kind !== "values") throw new Error("合并类型不能返回整列引用");
  return { ...encoded, ...(references ? { references } : {}) };
}

export function decodeCodecSqlReferences(
  field: ReplicationField,
  codec: ReplicaValueCodec,
  values: readonly SqlValue[],
  resolve: (ref: RowReference, required: boolean) => SqlValue
): readonly SqlValue[] {
  const result = [...values];
  for (const group of codecSqlDefinitions(field, codec, values)) {
    const value = values[group.column];
    if (!value) throw new Error("存储类型的 SQL 引用列缺失");
    result[group.column] = decodeJsonReferences(value, group.definitions, resolve);
  }
  return result;
}

/** 引用从完整合并状态读取，传输清单不成为第二份可竞争权威。 */
export function withCodecValueReferences(
  field: ReplicationField,
  value: FieldValue,
  codecs: ReplicaCodecs
): FieldValue {
  if (!field.codecReferences) return value;
  const codec = field.codec && codecs[field.codec];
  if (!codec || !codec.references || value.kind !== "values")
    throw new Error("存储类型缺少完整状态引用读取器");
  return { ...value, references: checkedCodecReferences(field, codec.references(value)) };
}

export function checkedCodecReferences(
  field: ReplicationField,
  input: readonly ValueReference[]
): ValueReference[] {
  if (!field.codecReferences) throw new Error("存储类型缺少引用声明");
  const references = orderedValueReferences(input);
  for (const reference of references) {
    readReference(reference.target);
    if (
      !field.codecReferences.some(
        declaration =>
          declaration.targetTable === reference.target.table &&
          declaration.required === reference.required
      )
    )
      throw new Error("存储类型引用与声明不一致");
  }
  return references;
}
