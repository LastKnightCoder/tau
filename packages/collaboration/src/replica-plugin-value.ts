import {
  PLUGIN_REFERENCE_TABLES,
  parsePluginStoredAddress,
  projectPluginStoredAddress,
  readPluginStorageDeclaration,
  validatePluginStorageValue,
  type PluginStoredAddress,
} from "@tau/db-schema/plugin-storage";
import {
  contentResourceSlots,
  contentResourceValues,
  declaredResourceSlots,
  isRemoteWebview,
} from "@tau/db-schema/content-resources";
import {
  canonicalJson,
  mapJsonPath,
  orderedValueReferences,
  readObject,
  readReference,
  readSqlValue,
  resourceValueReference,
  sqlValue,
  type FieldValue,
  type ReplicaValueCodec,
  type SqlValue,
  type ValueReference,
} from "@tau/db-schema/replication";
import { jsonValueReplicaCodec, readReplicaJson } from "./replica-json-value";
import { isSafeResource } from "./resource-policy";
import { hasLocalResourcePreview } from "./history-resources";

interface Snapshot {
  version: 1;
  columns: SqlValue[];
  payload: unknown;
  addresses: (Omit<PluginStoredAddress, "id"> & { id: unknown; declaration: number })[];
}

/** 声明与整个载荷共同竞争；JSON 槽复用引擎的稳定引用与规范资源管道。 */
export function pluginValueReplicaCodec(
  columns: readonly string[],
  payloadColumn: number,
  declarationColumn: number
): ReplicaValueCodec {
  const width = columns.length;
  if (
    width < 2 ||
    new Set(columns).size !== width ||
    payloadColumn === declarationColumn ||
    [payloadColumn, declarationColumn].some(
      column => !Number.isInteger(column) || column < 0 || column >= width
    )
  )
    throw new Error("插件载荷字段组无效");
  const text = (value: SqlValue | undefined) => {
    if (value?.kind !== "text") throw new Error("插件载荷要求原文本及存储声明");
    return value.value;
  };
  const declaration = (columns: readonly SqlValue[]) =>
    readPluginStorageDeclaration(readReplicaJson(text(columns[declarationColumn])));
  const encoded = (snapshot: Snapshot): readonly SqlValue[] => [
    sqlValue(canonicalJson(snapshot)),
    ...Array.from({ length: width - 1 }, () => sqlValue(null)),
  ];
  const prepared = (values: readonly SqlValue[]) =>
    values.length === width && values.slice(1).every(value => value.kind === "null");
  const snapshot = (values: readonly SqlValue[]): Snapshot => {
    if (!prepared(values)) throw new Error("插件载荷未进入声明准备");
    const value = readObject(readReplicaJson(text(values[0])));
    if (
      value.version !== 1 ||
      !Array.isArray(value.columns) ||
      value.columns.length !== width ||
      !Array.isArray(value.addresses)
    )
      throw new Error("插件载荷编码无效");
    const columns = value.columns.map(readSqlValue);
    declaration(columns);
    return {
      version: 1,
      columns,
      payload: value.payload,
      addresses: value.addresses as Snapshot["addresses"],
    };
  };
  const raw = (values: readonly SqlValue[]) => {
    if (values.length !== width) throw new Error("插件载荷列数无效");
    const result = [...values],
      rules = declaration(values);
    text(values[payloadColumn]);
    result[declarationColumn] = sqlValue(canonicalJson(rules));
    if (rules.references?.length || rules.resources?.length)
      result[payloadColumn] = sqlValue(canonicalJson(readReplicaJson(text(values[payloadColumn]))));
    return result;
  };
  const pack = (values: readonly SqlValue[]) => {
    const columns = raw(values),
      rules = declaration(columns),
      addresses: Snapshot["addresses"] = [];
    let payload: unknown = null;
    if (rules.references?.length || rules.resources?.length) {
      payload = readReplicaJson(text(columns[payloadColumn]));
      rules.references?.forEach((rule, index) => {
        payload = mapJsonPath(payload, rule.path, value => {
          const address = parsePluginStoredAddress(value, rule.kind);
          if (!address) return value;
          addresses.push({ ...address, declaration: index });
          return { $tauPluginSlot: addresses.length - 1 };
        });
      });
      columns[payloadColumn] = sqlValue(null);
    }
    return encoded({ version: 1, columns, payload, addresses });
  };
  const project = (values: readonly SqlValue[], stable: boolean) => {
    const value = snapshot(values),
      rules = declaration(value.columns),
      seen = new Set<number>();
    let payload = value.payload;
    rules.references?.forEach((rule, declaration) => {
      payload = mapJsonPath(payload, rule.path, item => {
        if (item === null || item === "") return item;
        const index = readObject(item).$tauPluginSlot;
        if (typeof index !== "number" || !Number.isSafeInteger(index) || seen.has(index))
          throw new Error("插件引用槽身份无效");
        const address = value.addresses[index];
        if (!address || address.declaration !== declaration)
          throw new Error("插件引用槽与声明不一致");
        seen.add(index);
        const probe = projectPluginStoredAddress(address as PluginStoredAddress, "1");
        const expected = parsePluginStoredAddress(probe, rule.kind);
        const format = Object.fromEntries(
          Object.entries(address).filter(([key]) => !["id", "declaration"].includes(key))
        );
        const expectedFormat = Object.fromEntries(
          Object.entries(expected ?? {}).filter(([key]) => key !== "id")
        );
        if (!expected || canonicalJson(expectedFormat) !== canonicalJson(format))
          throw new Error("插件引用格式与声明不一致");
        if (stable) {
          const marker = readObject(address.id),
            target = readReference(marker.$tauRef);
          if (
            Object.keys(marker).length !== 2 ||
            marker.$type !== "string" ||
            target.table !== address.table
          )
            throw new Error("插件引用目标与声明不一致");
          return probe;
        }
        return projectPluginStoredAddress(address as PluginStoredAddress, address.id);
      });
    });
    if (seen.size !== value.addresses.length) throw new Error("插件引用槽超出声明");
    const result = [...value.columns];
    if (rules.references?.length || rules.resources?.length)
      result[payloadColumn] = sqlValue(canonicalJson(payload));
    return { value, rules, payload, columns: result };
  };
  const register = jsonValueReplicaCodec();
  const inner = (value: FieldValue): FieldValue => {
    if (value.kind !== "values" || !prepared(value.values)) throw new Error("插件载荷寄存器无效");
    return { kind: "values", values: [value.values[0]!] };
  };
  const pad = (value: FieldValue): FieldValue => {
    if (value.kind !== "values" || value.values.length !== 1) throw new Error("插件载荷寄存器无效");
    return {
      kind: "values",
      values: [...value.values, ...Array.from({ length: width - 1 }, () => sqlValue(null))],
    };
  };
  const decode = (value: FieldValue) => {
    const result = [
      register.toSql(inner(value))[0]!,
      ...Array.from({ length: width - 1 }, () => sqlValue(null)),
    ];
    project(result, true);
    return result;
  };
  return {
    rowValidation: {
      reads: [...new Set(Object.values(PLUGIN_REFERENCE_TABLES))],
      readColumns: ["create_time"],
      cacheable: true,
      validate(row, read) {
        const values = columns.map(column => {
          const value = row[column];
          if (!value) throw new Error("插件载荷校验列缺失");
          return value;
        });
        for (const address of snapshot(pack(values)).addresses) {
          if (address.createdAt === undefined) continue;
          const target = read(address.table, [sqlValue(BigInt(String(address.id)))]);
          if (
            target &&
            (target.create_time?.kind !== "integer" ||
              BigInt(target.create_time.value) !== BigInt(address.createdAt))
          )
            throw new Error("插件引用出生证明与目标不符");
        }
      },
    },
    prepareSql: pack,
    projectSql: values => project(values, false).columns,
    normalizeSql: values => (prepared(values) ? encoded(snapshot(values)) : raw(values)),
    sqlReferences: () => [
      {
        column: 0,
        definitions: [
          {
            path: ["addresses", "*", "id"],
            targetTable: "contents",
            required: false,
            discriminator: "table",
            variants: Object.fromEntries(
              Object.values(PLUGIN_REFERENCE_TABLES).map(table => [table, table])
            ),
          },
        ],
      },
    ],
    fromSql(values, previous, context) {
      project(values, true);
      return pad(register.fromSql([values[0]!], previous && inner(previous), context));
    },
    toSql: decode,
    merge: (left, right) => pad(register.merge(inner(left), inner(right))),
    supplementalResources(value) {
      const { rules, payload } = project(decode(value), true);
      if (!rules.resources?.length) return [];
      const refs = [];
      try {
        validatePluginStorageValue(payload, rules);
        const omitted = payload && typeof payload === "object" && isRemoteWebview(payload);
        for (const slot of declaredResourceSlots(payload, rules.resources)) {
          for (const reference of contentResourceValues(slot)) {
            if (reference.startsWith("tau-resource:")) {
              if (omitted) refs.push(resourceValueReference(reference).target);
            } else if (
              !/^https?:\/\//i.test(reference) ||
              !isSafeResource(reference) ||
              hasLocalResourcePreview(reference)
            )
              return null;
          }
        }
      } catch {
        return null;
      }
      return refs;
    },
    references(value) {
      const { value: stored, rules, payload } = project(decode(value), true);
      const result: ValueReference[] = stored.addresses.map(address => ({
        target: readReference(readObject(address.id).$tauRef),
        required: false,
      }));
      // 已发布的 @1 事件逐项核对依赖，不可用新的插件声明语义重写历史清单。
      for (const slot of contentResourceSlots(payload, rules.resources ?? []))
        for (const resource of contentResourceValues(slot)) {
          if (resource.startsWith("tau-resource:")) result.push(resourceValueReference(resource));
          else if (resource && (!isSafeResource(resource) || !/^https?:\/\//i.test(resource)))
            throw new Error("插件资源尚未保全");
        }
      return orderedValueReferences(result);
    },
  };
}

/** SDK 固定的 {kind,id,出生} 目标与插件 JSON 槽复用同一引用转换。 */
export function pluginTargetReplicaCodec(
  columns: readonly [string, string, string]
): ReplicaValueCodec {
  const codec = pluginValueReplicaCodec(["target", "storage", "birth"], 0, 1);
  const rules = canonicalJson(
    readPluginStorageDeclaration({ references: [{ path: ["target"], kind: "entity" }] })
  );
  const wrap = (values: readonly SqlValue[]) => {
    if (values.length !== 3) throw new Error("插件目标列数无效");
    if (values[1]?.kind === "null" && values[2]?.kind === "null") return values;
    const [kind, id, birth] = values;
    if (kind?.kind !== "text" || id?.kind !== "text" || birth?.kind !== "integer")
      throw new Error("插件目标及出生必须完整");
    const target = { kind: kind.value, id: id.value },
      address = parsePluginStoredAddress(target, "entity");
    if (
      !address ||
      (address.createdAt !== undefined && BigInt(address.createdAt) !== BigInt(birth.value))
    )
      throw new Error("插件目标地址与出生不符");
    return [sqlValue(canonicalJson({ target })), sqlValue(rules), birth];
  };
  return {
    ...codec,
    prepareSql: values => codec.prepareSql!(wrap(values)),
    normalizeSql: values => codec.normalizeSql!(wrap(values)),
    projectSql(values) {
      const [payload, , birth] = codec.projectSql!(values);
      if (payload?.kind !== "text" || birth?.kind !== "integer")
        throw new Error("插件目标投影无效");
      const target = readObject(readObject(readReplicaJson(payload.value)).target);
      if (typeof target.kind !== "string" || typeof target.id !== "string")
        throw new Error("插件目标投影地址无效");
      return [sqlValue(target.kind), sqlValue(target.id), birth];
    },
    rowValidation: {
      reads: [...new Set(Object.values(PLUGIN_REFERENCE_TABLES))],
      readColumns: ["create_time"],
      cacheable: true,
      validate(row, read) {
        const values = columns.map(column => row[column]);
        wrap(values);
        const [kind, id, birth] = values;
        if (kind?.kind !== "text" || id?.kind !== "text") throw new Error("插件目标校验地址缺失");
        const address = parsePluginStoredAddress({ kind: kind.value, id: id.value }, "entity")!;
        const key = [
          sqlValue(
            ["chat_session", "plugin_records"].includes(address.table)
              ? address.id
              : BigInt(address.id)
          ),
        ];
        const target = read(address.table, key);
        if (target && canonicalJson(target.create_time) !== canonicalJson(birth))
          throw new Error("插件目标出生证明与目标不符");
      },
    },
  };
}
