import { jsonValueReplicaCodec, readReplicaJson } from "@tau/collaboration/replication";
import {
  canonicalJson,
  decodeCodecSqlReferences,
  decodeJsonReferences,
  encodeCodecSqlReferences,
  encodeJsonReferences,
  isEmptyReplicationReference,
  mapJsonPath,
  nativeValue,
  orderedValueReferences,
  readObject,
  readReference,
  readSqlValue,
  replicationTable,
  selectSqlReferenceTarget,
  sqlValue,
  type FieldValue,
  type ReplicaCodecs,
  type ReplicaSqlRow,
  type ReplicaValueCodec,
  type ReplicationProfile,
  type RowReference,
  type SqlValue,
  type ValueReference,
} from "@tau/db-schema/replication";

export interface SqlSnapshotSelection {
  readonly path: readonly string[];
  readonly table: string;
  readonly kind?: "row" | "reference" | "identity";
  readonly required?: boolean;
}
type Address = { table: string; id: unknown; required: boolean };
type SavedField = {
  id: string;
  values: readonly SqlValue[];
  address?: number;
  addressColumn?: number;
};
type SavedRow = {
  table: string;
  original: Record<string, unknown>;
  fields: SavedField[];
  self?: number;
  identity?: true;
};
type Snapshot = {
  version: 1;
  columns: SqlValue[];
  payload: unknown;
  rows: SavedRow[];
  addresses: Address[];
};

export interface SqlRowRestoration {
  readonly table: string;
  readonly id: number | string;
  readonly previousId: number | string;
  readonly identity: "allocated" | "keyed";
}
type SqlSnapshotRows = Readonly<Record<string, readonly Record<string, unknown>[]>>;

/** 恢复新生命期时复用快照的字段转换，避免另列外键或扫描业务JSON。 */
export function rekeySqlSnapshotRows(
  profile: ReplicationProfile,
  codecs: ReplicaCodecs,
  before: SqlSnapshotRows,
  after: SqlSnapshotRows,
  allocate: (table: string, sourceTable: string, previousId: number | string) => number | string,
  aliases: Readonly<Record<string, string>> = {},
  identities: readonly string[] = []
) {
  const facts = new Map(profile.tables.map(table => [table.name, table]));
  const included = (rows: SqlSnapshotRows) =>
    Object.fromEntries(Object.entries(rows).filter(([name]) => facts.has(aliases[name] ?? name)));
  const old = included(before),
    current = included(after),
    restored: SqlRowRestoration[] = [];
  for (const [source, rows] of Object.entries(old)) {
    const table = facts.get(aliases[source] ?? source)!;
    if (table.identity !== "allocated" || identities.includes(source)) continue;
    if (table.primaryKey.length !== 1) throw new Error("分配型恢复缺少唯一编号");
    const column = table.primaryKey[0]!;
    for (const row of rows) {
      if ((current[source] ?? []).some(next => next[column] === row[column])) continue;
      const previousId = row[column];
      if (typeof previousId !== "number" || !Number.isSafeInteger(previousId))
        throw new Error("恢复编号不能无损识别");
      const id = allocate(table.name, source, previousId);
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 || id === previousId)
        throw new Error("恢复必须分配新编号");
      restored.push({ table: table.name, id, previousId, identity: "allocated" });
    }
  }
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const [source, rows] of Object.entries(old)) {
      const table = facts.get(aliases[source] ?? source)!;
      if (
        table.identity !== "keyed" ||
        table.primaryKey.length !== 1 ||
        identities.includes(source)
      )
        continue;
      const column = table.primaryKey[0]!;
      for (const row of rows) {
        if (
          (current[source] ?? []).some(next => next[column] === row[column]) ||
          restored.some(item => item.table === table.name && item.previousId === row[column])
        )
          continue;
        const changed = table.keyFields.some(id => {
          const ref = table.fields.find(field => field.id === id)?.reference;
          if (!ref) return false;
          const target =
            ref.variants && ref.discriminator
              ? ref.variants[String(row[ref.discriminator])]
              : ref.table;
          if (!target) return false;
          const key = facts.get(target)!.primaryKey;
          const index = key.length === 1 ? ref.columns.indexOf(key[0]!) : -1;
          const value =
            index >= 0
              ? row[table.fields.find(field => field.id === id)!.columns[index]!]
              : undefined;
          return restored.some(
            item => item.table === target && String(item.previousId) === String(value)
          );
        });
        if (!changed) continue;
        const previousId = row[column];
        if (typeof previousId !== "string" && typeof previousId !== "number")
          throw new Error("恢复逻辑键缺少明确编号");
        const id = allocate(table.name, source, previousId);
        if (typeof id !== typeof previousId || id === previousId)
          throw new Error("恢复逻辑键必须分配新编号");
        restored.push({ table: table.name, id, previousId, identity: "keyed" });
        expanded = true;
      }
    }
  }
  const codec = sqlSnapshotReplicaCodec(["rows", "reserved"], 0, () =>
    Object.keys(old).map(name => ({
      path: [name, "*"],
      table: aliases[name] ?? name,
      ...(identities.includes(name) ? { kind: "identity" as const } : {}),
    }))
  ).forProfile!(profile, codecs);
  const prepared = codec.prepareSql!([sqlValue(canonicalJson(old)), sqlValue("restore")], {});
  if (prepared[0]?.kind !== "text") throw new Error("恢复快照编码无效");
  const saved = readObject(readReplicaJson(prepared[0].value));
  for (const raw of saved.addresses as unknown[]) {
    const address = readObject(raw),
      replacement = restored.find(
        row => row.table === address.table && String(row.previousId) === String(address.id)
      );
    if (replacement)
      address.id = typeof address.id === "string" ? String(replacement.id) : replacement.id;
  }
  const mapped = codec.projectSql!([sqlValue(canonicalJson(saved)), sqlValue(null)])[0];
  if (mapped?.kind !== "text") throw new Error("恢复快照物化无效");
  return {
    before: readObject(readReplicaJson(mapped.value)) as Record<string, Record<string, unknown>[]>,
    after: current,
    restored,
  };
}

/** 旧快照沿实际SQL字段声明转换；业务JSON继续由其原字段codec解释。 */
export function sqlSnapshotReplicaCodec(
  columns: readonly string[],
  payloadColumn: number,
  select: (row: ReplicaSqlRow, payload: unknown) => readonly SqlSnapshotSelection[]
): ReplicaValueCodec {
  const register = jsonValueReplicaCodec();
  return {
    ...register,
    forProfile(profile, codecs) {
      return configured(profile, codecs);
    },
  };
  function configured(profile: ReplicationProfile, codecs: ReplicaCodecs): ReplicaValueCodec {
    const width = columns.length;
    const encoded = (snapshot: Snapshot) => [
      sqlValue(canonicalJson(snapshot)),
      ...Array.from({ length: width - 1 }, () => sqlValue(null)),
    ];
    const snapshot = (values: readonly SqlValue[]): Snapshot => {
      if (
        values.length !== width ||
        values[0]?.kind !== "text" ||
        values.slice(1).some(value => value.kind !== "null")
      )
        throw new Error("SQL快照编码无效");
      const value = readObject(readReplicaJson(values[0].value));
      if (
        value.version !== 1 ||
        !Array.isArray(value.columns) ||
        value.columns.length !== width ||
        !Array.isArray(value.rows) ||
        !Array.isArray(value.addresses)
      )
        throw new Error("SQL快照结构无效");
      const addresses = value.addresses,
        storedRows = value.rows;
      const usedAddresses = new Set<number>();
      const address = (index: unknown) => {
        if (
          typeof index !== "number" ||
          !Number.isSafeInteger(index) ||
          index < 0 ||
          !addresses[index]
        )
          throw new Error("SQL快照引用槽无效");
        const result = readObject(addresses[index]);
        if (replicationTable(profile, String(result.table)).primaryKey.length !== 1)
          throw new Error("SQL快照目标不是单一编号");
        usedAddresses.add(index);
        if (typeof result.required !== "boolean") throw new Error("SQL快照引用约束无效");
        return result;
      };
      for (const raw of storedRows) {
        const saved = readObject(raw),
          table = replicationTable(profile, String(saved.table));
        const original = readObject(saved.original);
        const fields = table.fields.filter(field =>
          field.columns.every(column => Object.hasOwn(original, column))
        );
        if (
          table.fields.some(
            field =>
              field.columns.some(column => Object.hasOwn(original, column)) &&
              !field.columns.every(column => Object.hasOwn(original, column))
          )
        )
          throw new Error("SQL快照字段组不完整");
        if (saved.identity !== undefined && saved.identity !== true)
          throw new Error("SQL快照身份依据无效");
        if (
          !saved.identity &&
          table.columns.some(
            column =>
              column.notNull &&
              column.defaultValue === null &&
              !table.columnScopes[column.name] &&
              !Object.hasOwn(original, column.name)
          )
        )
          throw new Error("SQL快照缺少必需字段");
        if (
          !Array.isArray(saved.fields) ||
          saved.fields.length !== fields.length ||
          new Set(saved.fields.map(item => readObject(item).id)).size !== fields.length
        )
          throw new Error("SQL快照字段不完整");
        const self =
          table.primaryKey.length === 1 &&
          !table.fields.some(field => field.columns.includes(table.primaryKey[0]!));
        if (
          self !== Object.hasOwn(saved, "self") ||
          (self && (address(saved.self).table !== table.name || address(saved.self).required))
        )
          throw new Error("SQL快照自身身份无效");
        for (const raw of saved.fields) {
          const item = readObject(raw),
            field = fields.find(field => field.id === item.id);
          if (!field || !Array.isArray(item.values) || item.values.length !== field.columns.length)
            throw new Error("SQL快照字段声明不符");
          item.values.forEach(readSqlValue);
          let target = field.reference?.table;
          if (field.reference?.variants && field.reference.discriminator) {
            const selected = selectSqlReferenceTarget(
              field.reference,
              Object.hasOwn(original, field.reference.discriminator)
                ? rawRow(table.name, original)[field.reference.discriminator]
                : undefined
            );
            if (selected === undefined) throw new Error("SQL快照多态目标无效");
            target = selected ?? undefined;
          }
          if (
            field.reference &&
            target &&
            !isEmptyReplicationReference(field, item.values.map(readSqlValue))
          ) {
            if (item.address === undefined) throw new Error("SQL快照字段引用缺失");
            const destination = address(item.address),
              key = replicationTable(profile, target).primaryKey;
            const column = key.length === 1 ? field.reference.columns.indexOf(key[0]!) : -1;
            if (
              column < 0 ||
              (item.addressColumn ?? 0) !== column ||
              destination.table !== target ||
              destination.required !== Boolean(field.reference.retains)
            )
              throw new Error("SQL快照字段引用约束不符");
          } else if (item.address !== undefined || item.addressColumn !== undefined)
            throw new Error("SQL快照多余字段引用");
          if (item.address === undefined) {
            const resolve = (ref: RowReference) => {
              const index = Number(ref.key),
                destination = address(index);
              if (
                ref.birth !== "sql-snapshot" ||
                String(index) !== ref.key ||
                destination.table !== ref.table
              )
                throw new Error("SQL快照内部引用无效");
              return sqlValue(0n);
            };
            const values = item.values.map(readSqlValue);
            if (field.jsonReferences)
              decodeJsonReferences(values[0]!, field.jsonReferences, resolve);
            if (field.codec && codecs[field.codec]?.sqlReferences)
              decodeCodecSqlReferences(field, codecs[field.codec]!, values, resolve);
          }
        }
      }
      const usedRows = new Set<number>(),
        columnsValue = value.columns.map(readSqlValue);
      for (const selection of select(
        Object.fromEntries(columns.map((column, index) => [column, columnsValue[index]!])),
        value.payload
      ))
        mapJsonPath(value.payload, selection.path, item => {
          const slot = readObject(item);
          if (selection.kind === "reference") {
            const destination = address(slot.$tauSqlReference);
            if (
              destination.table !== selection.table ||
              destination.required !== Boolean(selection.required)
            )
              throw new Error("SQL快照独立引用与声明不符");
          } else {
            const index = slot.$tauSqlRow;
            if (typeof index !== "number" || !Number.isSafeInteger(index) || usedRows.has(index))
              throw new Error("SQL快照行槽无效");
            const row = readObject(storedRows[index]);
            if (
              row.table !== selection.table ||
              Boolean(row.identity) !== (selection.kind === "identity")
            )
              throw new Error("SQL快照行与声明不符");
            usedRows.add(index);
          }
          return item;
        });
      if (usedRows.size !== storedRows.length || usedAddresses.size !== addresses.length)
        throw new Error("SQL快照含有未声明材料或引用");
      return { ...value, columns: columnsValue } as unknown as Snapshot;
    };
    const integer = (value: unknown) => {
      if (typeof value === "number" && Number.isSafeInteger(value)) return sqlValue(BigInt(value));
      throw new Error("SQL快照整数不能无损识别，原材料保留");
    };
    const jsonValue = (value: SqlValue) => {
      const native = nativeValue(value);
      if (typeof native !== "bigint") return native;
      const result = Number(native);
      if (!Number.isSafeInteger(result)) throw new Error("SQL快照整数不能无损显示，原材料保留");
      return result;
    };
    const rawRow = (table: string, original: Record<string, unknown>): ReplicaSqlRow =>
      Object.fromEntries(
        replicationTable(profile, table).columns.map(column => {
          const value = original[column.name];
          if (value === undefined) return [column.name, sqlValue(null)];
          if (value === null) return [column.name, sqlValue(null)];
          if (column.type.toUpperCase() === "INTEGER") return [column.name, integer(value)];
          if (typeof value !== "string" && typeof value !== "number")
            throw new Error("SQL快照字段尚未有无损格式，原材料保留");
          return [column.name, sqlValue(value)];
        })
      );
    const pack = (values: readonly SqlValue[], row?: ReplicaSqlRow) => {
      if (values.length !== width || values[payloadColumn]?.kind !== "text")
        throw new Error("SQL快照要求原文本");
      const source =
        row ?? Object.fromEntries(columns.map((column, index) => [column, values[index]!]));
      const result: Snapshot = {
        version: 1,
        columns: [...values],
        payload: readReplicaJson((values[payloadColumn] as { kind: "text"; value: string }).value),
        rows: [],
        addresses: [],
      };
      const address = (table: string, id: unknown, required = false) => {
        const index = result.addresses.push({ table, id, required }) - 1;
        return { table, key: String(index), birth: "sql-snapshot" };
      };
      for (const selection of select(source, result.payload))
        result.payload = mapJsonPath(result.payload, selection.path, value => {
          if (selection.kind === "reference")
            return {
              $tauSqlReference: Number(
                address(selection.table, value, Boolean(selection.required)).key
              ),
            };
          const original = readObject(value),
            table = replicationTable(profile, selection.table),
            sql = rawRow(table.name, original);
          const saved: SavedRow = {
            table: table.name,
            original,
            fields: [],
            ...(selection.kind === "identity" ? { identity: true } : {}),
          };
          if (
            table.primaryKey.length === 1 &&
            !table.fields.some(field => field.columns.includes(table.primaryKey[0]!))
          ) {
            const key = sql[table.primaryKey[0]!]!;
            saved.self = Number(address(table.name, jsonValue(key)).key);
          }
          for (const field of table.fields) {
            if (!field.columns.some(column => Object.hasOwn(original, column))) continue;
            if (!field.columns.every(column => Object.hasOwn(original, column)))
              throw new Error("SQL快照字段组尚未准备，原材料保留");
            let values = field.columns.map(column => sql[column]!);
            const item: SavedField = { id: field.id, values };
            if (field.reference && !isEmptyReplicationReference(field, values)) {
              let target = field.reference.table;
              if (field.reference.variants && field.reference.discriminator) {
                const discriminator = sql[field.reference.discriminator];
                const selected = selectSqlReferenceTarget(field.reference, discriminator);
                if (selected === undefined) throw new Error("SQL快照多态目标无效");
                if (selected === null) {
                  saved.fields.push(item);
                  continue;
                }
                target = selected!;
              }
              const targetKey = replicationTable(profile, target).primaryKey;
              const column =
                targetKey.length === 1 ? field.reference.columns.indexOf(targetKey[0]!) : -1;
              if (column < 0) throw new Error("SQL快照复合目标尚未有明确地址，原材料保留");
              if (column) item.addressColumn = column;
              item.address = Number(
                address(target, jsonValue(values[column]!), Boolean(field.reference.retains)).key
              );
            } else {
              const resolve: Parameters<typeof encodeJsonReferences>[2] = (id, definition) =>
                address(
                  definition.targetTable,
                  id,
                  Boolean(
                    field.codecReferences?.some(
                      reference =>
                        reference.targetTable === definition.targetTable && reference.retains
                    )
                  )
                );
              if (field.jsonReferences)
                values = [encodeJsonReferences(values[0]!, field.jsonReferences, resolve).value];
              if (field.codec) {
                const codec = codecs[field.codec];
                if (!codec || codec.forProfile) throw new Error("SQL快照不能嵌套未装配的存储类型");
                values = [...(codec.prepareSql?.(values, sql) ?? values)];
                if (codec.sqlReferences)
                  values = [...encodeCodecSqlReferences(field, codec, values, resolve)];
              }
              item.values = values;
            }
            saved.fields.push(item);
          }
          const index = result.rows.push(saved) - 1;
          return { $tauSqlRow: index };
        });
      result.columns[payloadColumn] = sqlValue(null);
      return encoded(result);
    };
    const local = (value: unknown): SqlValue => {
      if (typeof value === "number") return integer(value);
      if (typeof value === "string") return sqlValue(value);
      throw new Error("SQL快照引用尚未映射");
    };
    const project = (values: readonly SqlValue[]) => {
      const value = snapshot(values),
        selections = select(
          Object.fromEntries(columns.map((column, index) => [column, value.columns[index]!])),
          value.payload
        );
      const projected = new Map<SavedRow, Record<string, unknown>>();
      const projectRow = (saved: SavedRow): Record<string, unknown> => {
        const cached = projected.get(saved);
        if (cached) return cached;
        const table = replicationTable(profile, saved.table),
          result = { ...saved.original };
        projected.set(saved, result);
        const resolve = (ref: RowReference) => {
          const address = value.addresses[Number(ref.key)];
          if (ref.birth !== "sql-snapshot" || !address || address.table !== ref.table)
            throw new Error("SQL快照内部引用无效");
          return local(address.id);
        };
        if (saved.self !== undefined)
          result[table.primaryKey[0]!] = jsonValue(local(value.addresses[saved.self]?.id));
        for (const item of saved.fields) {
          const field = table.fields.find(field => field.id === item.id);
          if (!field) throw new Error("SQL快照字段已改变，原材料保留");
          let values = item.values.map(readSqlValue);
          if (item.address !== undefined) {
            values[item.addressColumn ?? 0] = local(value.addresses[item.address]?.id);
            const reference = field.reference!;
            if (reference.columns.length > 1) {
              const target = value.addresses[item.address]!.table;
              const original = item.values.map(readSqlValue).map(jsonValue);
              const related = value.rows.find(
                candidate =>
                  candidate.table === target &&
                  reference.columns.every(
                    (column, index) =>
                      Object.hasOwn(candidate.original, column) &&
                      canonicalJson(candidate.original[column]) === canonicalJson(original[index])
                  )
              );
              if (related) {
                const targetRow = projectRow(related);
                reference.columns.forEach((column, index) => {
                  if (Object.hasOwn(targetRow, column))
                    values[index] = sqlValue(targetRow[column] as string | number | null);
                });
              }
            }
          } else {
            if (field.codec) {
              const codec = codecs[field.codec]!;
              if (codec.sqlReferences)
                values = [...decodeCodecSqlReferences(field, codec, values, resolve)];
              if (codec.projectSql) values = [...codec.projectSql(values)];
            }
            if (field.jsonReferences)
              values = [decodeJsonReferences(values[0]!, field.jsonReferences, resolve)];
          }
          field.columns.forEach((column, index) => {
            result[column] = jsonValue(values[index]!);
          });
        }
        return result;
      };
      let payload = value.payload;
      for (const selection of selections)
        payload = mapJsonPath(payload, selection.path, item => {
          if (selection.kind === "reference") {
            const index = readObject(item).$tauSqlReference,
              address = typeof index === "number" && value.addresses[index];
            if (
              !address ||
              address.table !== selection.table ||
              address.required !== Boolean(selection.required)
            )
              throw new Error("SQL快照独立引用与声明不符");
            return jsonValue(local(address.id));
          }
          const index = readObject(item).$tauSqlRow,
            saved = typeof index === "number" && value.rows[index];
          if (
            !saved ||
            saved.table !== selection.table ||
            Boolean(saved.identity) !== (selection.kind === "identity")
          )
            throw new Error("SQL快照行与声明不符");
          return projectRow(saved);
        });
      const result = [...value.columns];
      result[payloadColumn] = sqlValue(canonicalJson(payload));
      return result;
    };
    const unpad = (value: FieldValue): FieldValue => {
      if (value.kind !== "values" || value.values.length !== width)
        throw new Error("SQL快照寄存器无效");
      return { kind: "values", values: [value.values[0]!] };
    };
    const pad = (value: FieldValue): FieldValue => {
      if (value.kind !== "values" || value.values.length !== 1)
        throw new Error("SQL快照寄存器无效");
      return {
        ...value,
        values: [value.values[0]!, ...Array.from({ length: width - 1 }, () => sqlValue(null))],
      };
    };
    const storedSnapshot = (value: FieldValue) => {
      const [stored] = register.toSql(unpad(value));
      if (!stored) throw new Error("SQL快照寄存器无效");
      return snapshot([stored, ...Array.from({ length: width - 1 }, () => sqlValue(null))]);
    };
    function* nestedFields(saved: Snapshot, supplementalOnly: boolean) {
      for (const row of saved.rows) {
        const table = replicationTable(profile, row.table);
        for (const item of row.fields) {
          const field = table.fields.find(field => field.id === item.id);
          if (!field) throw new Error("SQL快照字段未声明");
          if (!field.codec) continue;
          const codec = codecs[field.codec];
          if (!codec) throw new Error("SQL快照存储类型未声明");
          if (supplementalOnly && !codec.supplementalResources) continue;
          const value = codec.fromSql(item.values, undefined, {
            actor: "sql-snapshot",
            event: "sql-snapshot",
            clock: "1",
            sequence: "1",
          });
          yield { codec, value };
        }
      }
    }
    return {
      prepareSql: pack,
      projectSql: project,
      normalizeSql(values) {
        return values.slice(1).every(value => value.kind === "null")
          ? encoded(snapshot(values))
          : values.map((value, index) =>
              index === payloadColumn && value.kind === "text"
                ? sqlValue(canonicalJson(readReplicaJson(value.value)))
                : value
            );
      },
      sqlReferences(values) {
        return [
          {
            column: 0,
            definitions: snapshot(values).addresses.map((address, index) => ({
              path: ["addresses", String(index), "id"],
              targetTable: address.table,
              required: address.required,
            })),
          },
        ];
      },
      fromSql(values, previous, context) {
        return pad(register.fromSql([values[0]!], previous && unpad(previous), context));
      },
      toSql(value) {
        const stored = register.toSql(unpad(value))[0]!;
        return [stored, ...Array.from({ length: width - 1 }, () => sqlValue(null))];
      },
      merge(left, right) {
        return pad(register.merge(unpad(left), unpad(right)));
      },
      supplementalResources(value) {
        const roots: RowReference[] = [];
        for (const entry of nestedFields(storedSnapshot(value), true)) {
          const refs = entry.codec.supplementalResources?.(entry.value);
          if (!refs) return null;
          for (const ref of refs) roots.push(ref);
        }
        return roots;
      },
      references(value) {
        const saved = storedSnapshot(value);
        const addresses: ValueReference[] = saved.addresses.map(address => ({
          target: readReference(readObject(address.id).$tauRef),
          required: address.required,
        }));
        for (const { codec, value: register } of nestedFields(saved, false)) {
          for (const reference of codec.references?.(register) ?? []) {
            if (reference.target.birth === "sql-snapshot") {
              const address = saved.addresses[Number(reference.target.key)];
              if (!address || address.table !== reference.target.table)
                throw new Error("SQL快照存储引用没有对应槽");
              continue;
            }
            addresses.push(reference);
          }
        }
        return orderedValueReferences(addresses);
      },
    };
  }
}
