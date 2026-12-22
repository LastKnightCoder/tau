import type { ReplicaLocalScope } from "@tau/db-schema/replication";
import type Database from "better-sqlite3";
import { randomUUID } from "./crypto";
import {
  naturalRowKey,
  referenceKey,
  replicationTable,
  rowDependencies,
  sqlValue,
  canonicalJson,
  valueReferences,
} from "@tau/db-schema/replication";
import type {
  FieldValue,
  LogicalRow,
  Mutation,
  ReplicaCodecs,
  ReplicaEvent,
  ReplicaSqlRow,
  ReplicationProfile,
  ReplicationTable,
  RowReference,
  SqlValue,
} from "@tau/db-schema/replication";
import type { ReplicaPublicationPolicy } from "./publication-queue";
import type { CapturedRow, NativeScalar, ReplicaDriver } from "./driver";
import { bindValue, localKey, needsRetiredAddress, type IdentityBinding } from "./physical";
import { quoteIdentifier } from "./catalog";
import type { ReplicaRowAddress } from "./codec-admissions";
import { scopeCapturedRows } from "./local-rows";
import { retainedRowKey } from "./retained-identity";
import { encodeReplicaSqlFields, replicaSqlReader } from "./sql-fields";

export interface CapturedEvent {
  readonly event: ReplicaEvent;
  readonly bindings: readonly IdentityBinding[];
  readonly observedRows: readonly LogicalRow[];
  readonly retainedBindings: readonly IdentityBinding[];
  readonly retainedRows: readonly CapturedRow[];
}
export interface CaptureLookup {
  binding(table: string, key: readonly SqlValue[]): IdentityBinding | undefined;
  current(ref: RowReference): LogicalRow | undefined;
  lifetimes?(ref: RowReference): readonly LogicalRow[];
  deletionOwners(targets: ReadonlyMap<string, RowReference>): Iterable<LogicalRow>;
}
type CapturedInput = {
  readonly change: CapturedRow;
  readonly row: ReplicaSqlRow;
  readonly key: readonly SqlValue[];
  readonly groups?: ReplicationTable["groups"];
  readonly selected?: ReadonlySet<string>;
};

function updateScope(
  table: ReplicationTable,
  change: CapturedRow,
  codecs: ReplicaCodecs,
  observed: LogicalRow | undefined,
  metadataOnly?: ReplicaPublicationPolicy["metadataOnly"]
) {
  const changed = new Set(
    table.columns.filter((_, i) => change.newValues[i] !== undefined).map(column => column.name)
  );
  const groups = table.groups.filter(group =>
    group.some(id =>
      table.fields.find(field => field.id === id)?.columns.some(column => changed.has(column))
    )
  );
  if (!observed || observed.deleted || change.retained || table.unorderedReferences?.length)
    return { groups };
  // 引用字段还提供事件依赖，只有已证明独立的元数据组可略过其他引用。
  const ids = groups.flat();
  const selected = new Set(ids);
  const metadata = metadataOnly?.(table.name, "update", ids);
  const names = new Set([...table.primaryKey, ...changed]);
  for (const field of table.fields) {
    const codec = field.codec ? codecs[field.codec] : undefined;
    if (
      !metadata &&
      (field.reference ||
        field.jsonReferences ||
        field.codecReferences ||
        (field.codec &&
          (!codec?.captureColumns ||
            codec.references ||
            codec.sqlReferences ||
            codec.localSql ||
            codec.captureColumns.some(name => changed.has(name)))))
    )
      selected.add(field.id);
    if (codec?.restoresSql || (field.codec && selected.has(field.id) && !codec?.captureColumns))
      return { groups, selected: metadata ? new Set(ids) : undefined };
    if (selected.has(field.id)) for (const column of codec?.captureColumns ?? []) names.add(column);
  }
  for (const field of table.fields) {
    if (!selected.has(field.id)) continue;
    for (const column of field.columns) names.add(column);
    if (field.reference?.discriminator) names.add(field.reference.discriminator);
  }
  const columns = table.columns.filter(column => names.has(column.name));
  return { groups, selected, columns };
}

type CaptureInput = [
  driver: ReplicaDriver,
  profile: ReplicationProfile,
  changes: readonly CapturedRow[],
  existing: readonly IdentityBinding[],
  materialized: readonly LogicalRow[],
  header: Omit<ReplicaEvent, "dependencies" | "mutations">,
  checkpointId: string,
  codecs?: ReplicaCodecs,
  lookupStored?: CaptureLookup,
  localScope?: ReplicaLocalScope,
  metadataOnly?: ReplicaPublicationPolicy["metadataOnly"],
  privateRows?: ReadonlyMap<string, ReplicaRowAddress>,
  pendingCreates?: ReadonlyMap<string, unknown>,
];

// 只有同一原件里尚未分配身份的新增行才允许调整事件顺序。
export class PendingCaptureTarget extends Error {
  constructor(
    readonly address: string,
    readonly restore = false
  ) {
    super("REPLICA_CAPTURE_PENDING: 当前事务中的引用目标尚未生成");
  }
}

export function normalizeCapture(...input: CaptureInput): CapturedEvent {
  return captureRows(input);
}

export function referenceReader(db: Database.Database) {
  const targets = new Map<string, Database.Statement>();
  return (target: ReplicationTable, columns: readonly string[], values: readonly SqlValue[]) => {
    const sql = `SELECT ${target.primaryKey.map(quoteIdentifier).join(",")} FROM ${quoteIdentifier(target.name)} WHERE ${columns.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`;
    let query = targets.get(sql);
    if (!query) {
      query = db.prepare(sql);
      targets.set(sql, query);
    }
    return query.get(...values.map(bindValue)) as Record<string, NativeScalar> | undefined;
  };
}

function captureRows(
  [
    driver,
    profile,
    changes,
    existing,
    materialized,
    header,
    checkpointId,
    codecs = {},
    lookupStored,
    localScope,
    metadataOnly,
    privateRows,
    pendingCreates,
  ]: CaptureInput,
  bootstrapReader?: ReturnType<typeof referenceReader>
): CapturedEvent {
  const bootstrap = !!bootstrapReader;
  const bindings = [...existing];
  const byLocal = new Map(
    existing.map(binding => [localKey(binding.ref.table, binding.local), binding])
  );
  const rows = new Map(materialized.map(row => [referenceKey(row.ref), row]));
  const knownBinding = (table: string, key: readonly SqlValue[]) => {
    const id = localKey(table, key);
    const binding = byLocal.get(id) ?? lookupStored?.binding(table, key);
    if (binding) byLocal.set(id, binding);
    return binding;
  };
  const knownRow = (ref: RowReference) => {
    const key = referenceKey(ref);
    const row = rows.get(key) ?? lookupStored?.current(ref);
    if (row) rows.set(key, row);
    return row;
  };
  const inputs = new Map<string, CapturedInput>();
  if (!bootstrap && !pendingCreates)
    changes = scopeCapturedRows(
      driver.db,
      profile,
      codecs,
      changes,
      (table, key) => {
        const binding = knownBinding(table, key.map(sqlValue));
        return Boolean(binding && knownRow(binding.ref));
      },
      localScope,
      privateRows
    );
  const readers = new Map<
    string,
    {
      reader: ReturnType<typeof replicaSqlReader>;
      statement: Database.Statement;
    }
  >();
  for (const change of changes) {
    const table = replicationTable(profile, change.table);
    if (change.operation === "delete" && table.appendOnly)
      throw new Error(`只追加记录不能删除: ${table.name}`);
    if (change.primaryKey.length !== table.columns.length)
      throw new Error("捕获时 schema 发生变化");
    const key = table.primaryKey.map(column => {
      const index = table.columns.findIndex(item => item.name === column);
      const value =
        change.operation === "insert" ? change.newValues[index] : change.oldValues[index];
      if (value === undefined) throw new Error("捕获主键缺失");
      return sqlValue(value);
    });
    if (change.operation === "delete") continue;
    const id = localKey(table.name, key),
      prior = knownBinding(table.name, key);
    if (
      inputs.has(id) ||
      (!bootstrap &&
        change.operation === "insert" &&
        prior &&
        knownRow(prior.ref)?.deleted === false)
    )
      throw new Error("本机实体编号被复用或文本主键不能无损识别");
    const update =
      change.operation === "update"
        ? updateScope(
            table,
            change,
            codecs,
            prior && knownRow(prior.ref),
            changes.length === 1 ? metadataOnly : undefined
          )
        : undefined;
    const columns = update?.columns ?? table.columns;
    const shape =
      columns === table.columns
        ? table.name
        : canonicalJson([table.name, columns.map(column => column.name)]);
    let reader = readers.get(shape);
    if (!reader) {
      const sql = replicaSqlReader(driver.db, { name: table.name, columns });
      reader = {
        reader: sql,
        statement: driver.db
          .prepare(
            `${sql.select} WHERE ${table.primaryKey.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`
          )
          .raw(),
      };
      readers.set(shape, reader);
    }
    const after = reader.statement.get(...key.map(bindValue)) as NativeScalar[] | undefined;
    if (!after) throw new Error("捕获结束后数据行缺失");
    const values = reader.reader.decode(after);
    const row: Record<string, SqlValue> = Object.create(null);
    for (const [index, column] of columns.entries()) {
      const value = values[index];
      if (value === undefined) throw new Error("捕获后像列缺失");
      row[column.name] = sqlValue(value);
    }
    inputs.set(id, { change, row, key, groups: update?.groups, selected: update?.selected });
  }
  const add = (binding: IdentityBinding) => {
    if (knownBinding(binding.ref.table, binding.local)) throw new Error("本机实体编号被复用");
    byLocal.set(localKey(binding.ref.table, binding.local), binding);
    bindings.push(binding);
    return binding;
  };
  const restoring = new Map<string, LogicalRow>();
  if (!bootstrap)
    for (const input of inputs.values()) {
      const table = replicationTable(profile, input.change.table);
      if (!table.fields.some(field => field.codec && codecs[field.codec]?.restoresSql)) continue;
      const after = input.row;
      const before = Object.fromEntries(
        table.columns.map((column, index) => {
          const previous = input.change.oldValues[index];
          return [
            column.name,
            input.change.operation === "insert"
              ? sqlValue(null)
              : previous === undefined
                ? after[column.name]
                : sqlValue(previous),
          ];
        })
      );
      for (const field of table.fields)
        for (const intent of (field.codec && codecs[field.codec]?.restoresSql?.(before, after)) ||
          []) {
          const local = localKey(intent.table, intent.key),
            target = inputs.get(local);
          if (!target && pendingCreates?.has(local)) throw new PendingCaptureTarget(local, true);
          if (target?.change.operation !== "insert") continue;
          const binding = knownBinding(intent.table, intent.previousKey ?? intent.key),
            previous = binding && knownRow(binding.ref);
          if (!previous) continue;
          if (!previous.deleted || restoring.has(local))
            throw new Error("手动恢复缺少唯一的已观察删除");
          const lifetimes = lookupStored?.lifetimes?.(previous.ref) ?? materialized;
          for (const row of lifetimes) {
            if (row.ref.table !== previous.ref.table || row.ref.key !== previous.ref.key) continue;
            rows.set(referenceKey(row.ref), row);
            if (!row.deleted && row.ref.birth !== previous.ref.birth)
              throw new Error("该对象已在另一操作中恢复，原日志保留");
          }
          restoring.set(local, previous);
        }
    }
  for (const input of inputs.values()) {
    const table = replicationTable(profile, input.change.table);
    if (
      input.change.operation === "insert" &&
      table.identity === "allocated" &&
      (!table.slotKey || input.row[table.slotKey]?.kind === "null")
    ) {
      if (bootstrap && knownBinding(table.name, input.key)) continue;
      const previous = restoring.get(localKey(table.name, input.key));
      add({
        ref: {
          table: table.name,
          key:
            previous?.ref.key ??
            (input.change.retained ? retainedRowKey(header, table, input.key) : undefined) ??
            randomUUID(),
          birth: header.id,
        },
        local: input.key,
      });
    }
  }
  const resolving = new Set<string>();
  const dependencies = new Set<string>();
  const lookup = (
    tableName: string,
    key: readonly SqlValue[],
    historical = false
  ): IdentityBinding => {
    const local = localKey(tableName, key);
    const existing = knownBinding(tableName, key);
    if (existing) return existing;
    const input = inputs.get(local);
    const table = replicationTable(profile, tableName);
    if (!input && historical) {
      if (needsRetiredAddress(table))
        return add({
          ref: {
            table: tableName,
            key: `retired:${canonicalJson([header.source, header.epoch, header.actor, key])}`,
            birth: "retired",
          },
          local: key,
        });
      const fields = Object.fromEntries(
        table.keyFields.map(id => {
          const field = table.fields.find(field => field.id === id);
          if (!field || field.reference) throw new Error("历史自然键引用需要已有身份映射");
          return [
            id,
            {
              kind: "values" as const,
              values: field.columns.map(column => {
                const value = key[table.primaryKey.indexOf(column)];
                if (!value) throw new Error(`历史自然键列缺失: ${table.name}.${column}`);
                return value;
              }),
            },
          ];
        })
      );
      return add({
        ref: { table: tableName, key: naturalRowKey(table, fields), birth: "keyed" },
        local: key,
      });
    }
    if (
      !input ||
      input.change.operation !== "insert" ||
      (table.identity === "allocated" && !table.slotKey)
    )
      throw new Error("数据行尚未加入复制基线");
    if (resolving.has(local)) throw new Error("自然主键互相引用，无法推断稳定身份");
    resolving.add(local);
    // 自然键只取身份字段。完整正文仍在生成变更时编码，避免为分配地址重复解码。
    const fields = fieldsFor(
      input,
      table.unorderedReferences?.length ? undefined : new Set(table.keyFields)
    );
    const ref: RowReference = {
      table: tableName,
      key: naturalRowKey(table, fields),
      birth: "keyed",
    };
    resolving.delete(local);
    return add({ ref, local: key });
  };
  const readTarget = bootstrapReader ?? referenceReader(driver.db);
  const resolveTarget = (
    targetName: string,
    columns: readonly string[],
    values: readonly SqlValue[],
    required: boolean
  ): RowReference | undefined => {
    const target = replicationTable(profile, targetName);
    const targetRow = readTarget(target, columns, values);
    if (!targetRow && required) return undefined;
    if (!targetRow && canonicalJson(columns) !== canonicalJson(target.primaryKey))
      throw new Error("缺失的历史目标只能按主键引用");
    let targetKey = !targetRow
      ? values
      : target.primaryKey.map(column => {
          const value = targetRow[column];
          if (value === undefined) throw new Error("复制引用主键缺失");
          return sqlValue(value);
        });
    if (!targetRow)
      targetKey = targetKey.map((value, index) => {
        const column = target.columns.find(column => column.name === target.primaryKey[index]);
        if (column?.type.toUpperCase() !== "INTEGER" || value.kind !== "text") return value;
        if (!/^-?(0|[1-9][0-9]*)$/.test(value.value))
          throw new Error("整数历史目标要求规范十进制地址");
        return sqlValue(BigInt(value.value));
      });
    if (pendingCreates && targetRow) {
      const address = localKey(target.name, targetKey);
      if (!inputs.has(address) && pendingCreates.has(address))
        throw new PendingCaptureTarget(address);
    }
    const binding = lookup(target.name, targetKey, !required);
    const observed = knownRow(binding.ref);
    if (observed)
      for (const event of rowDependencies(observed))
        if (event !== checkpointId) dependencies.add(event);
    return binding.ref;
  };
  const fieldsFor = (
    input: CapturedInput,
    selected?: ReadonlySet<string>
  ): Record<string, FieldValue> => {
    const table = replicationTable(profile, input.change.table);
    const fields = encodeReplicaSqlFields(
      profile,
      table,
      input.row,
      codecs,
      { actor: header.actor, event: header.id, clock: header.clock, sequence: header.sequence },
      resolveTarget,
      id => {
        const known = knownBinding(table.name, input.key);
        return known && knownRow(known.ref)?.fields[id]?.value;
      },
      selected
    );
    for (const field of table.fields) {
      const value = fields[field.id];
      if (field.codecReferences && value?.kind === "values")
        for (const reference of value.references ?? []) {
          const target = knownRow(reference.target);
          if (target)
            for (const event of rowDependencies(target))
              if (event !== checkpointId) dependencies.add(event);
        }
    }
    return fields;
  };
  for (const input of inputs.values()) lookup(input.change.table, input.key);
  const mutations: Mutation[] = [];
  for (const change of changes) {
    const table = replicationTable(profile, change.table);
    const key = table.primaryKey.map(column => {
      const index = table.columns.findIndex(item => item.name === column);
      const value =
        change.operation === "insert" ? change.newValues[index] : change.oldValues[index];
      if (value === undefined) throw new Error("复制主键缺失");
      return sqlValue(value);
    });
    const binding = lookup(table.name, key);
    const observed = knownRow(binding.ref);
    if (observed)
      for (const id of rowDependencies(observed)) if (id !== checkpointId) dependencies.add(id);
    if (change.operation === "delete") {
      mutations.push({ kind: "delete", row: binding.ref });
      continue;
    }
    const input = inputs.get(localKey(table.name, key));
    if (!input) throw new Error("复制捕获后像缺失");
    let fields: Record<string, FieldValue>;
    if (change.operation === "update") {
      const affected = input.groups;
      if (!affected) throw new Error("捕获修改缺少原子组");
      fields = fieldsFor(input, input.selected);
      const groups = affected
        .filter(
          group =>
            !observed ||
            group.some(id => {
              const before = observed.fields[id]?.value,
                value = fields[id],
                definition = table.fields.find(field => field.id === id);
              if (!before || !value) return true;
              const merged = definition?.codec
                ? codecs[definition.codec].merge(before, value)
                : value;
              // 大字段的规范十六进制已经唯一。任一二进制列不同即可确认原子组改变。
              if (
                before.kind === "values" &&
                merged.kind === "values" &&
                before.values.some((value, index) => {
                  const other = merged.values[index];
                  return (
                    (value.kind === "blob" || value.kind === "text") &&
                    other?.kind === value.kind &&
                    value.value !== other.value
                  );
                })
              )
                return true;
              return canonicalJson(before) !== canonicalJson(merged);
            })
        )
        .flat();
      fields = Object.fromEntries(Object.entries(fields).filter(([id]) => groups.includes(id)));
      if (!Object.keys(fields).length) continue;
      if (table.appendOnly) throw new Error(`只追加记录不能修改: ${table.name}`);
    } else fields = fieldsFor(input);
    const previous =
      table.identity === "allocated" && binding.ref.birth !== "keyed"
        ? restoring.get(localKey(table.name, key))
        : undefined;
    if (previous)
      for (const event of rowDependencies(previous))
        if (event !== checkpointId) dependencies.add(event);
    mutations.push({
      kind: previous ? "restore" : change.operation === "insert" ? "create" : "update",
      row: binding.ref,
      fields,
      ...(previous ? { previous: previous.ref, deletedBy: previous.lifecycleEvent } : {}),
    });
  }
  dependencies.delete(header.id);
  const introduced = new Set(
    mutations
      .filter(mutation => mutation.kind === "create" || mutation.kind === "restore")
      .map(mutation => referenceKey(mutation.row))
  );
  const removed = new Map<string, RowReference>();
  for (const mutation of mutations)
    if (mutation.kind === "delete") removed.set(referenceKey(mutation.row), mutation.row);
  if (removed.size && lookupStored)
    for (const owner of lookupStored.deletionOwners(removed))
      rows.set(referenceKey(owner.ref), owner);
  for (const mutation of mutations)
    if (mutation.kind !== "delete") {
      const table = replicationTable(profile, mutation.row.table);
      for (const field of table.fields)
        if (field.codecReferences) {
          const value = mutation.fields[field.id];
          for (const reference of value ? valueReferences(value) : [])
            if (
              reference.required &&
              (removed.has(referenceKey(reference.target)) ||
                (!introduced.has(referenceKey(reference.target)) &&
                  (!knownRow(reference.target) || knownRow(reference.target)?.deleted)))
            )
              throw new Error("存储类型引用缺少当前目标，原事务保留");
        }
    }
  return {
    event: { ...header, dependencies: [...dependencies].sort(), mutations },
    bindings,
    observedRows: [...rows.values()],
    retainedRows: changes.filter(change => change.retained),
    retainedBindings: [...inputs.values()]
      .filter(input => input.change.retained)
      .map(input => {
        const binding = knownBinding(input.change.table, input.key);
        if (!binding) throw new Error("本机原行接管缺少身份");
        return binding;
      }),
  };
}

export function bootstrapPage(
  driver: ReplicaDriver,
  profile: ReplicationProfile,
  changes: readonly CapturedRow[],
  checkpointId: string,
  codecs: ReplicaCodecs = {},
  lookup: CaptureLookup,
  readTarget: ReturnType<typeof referenceReader>
): { rows: LogicalRow[]; bindings: IdentityBinding[] } {
  const header = {
    protocol: 1 as const,
    source: "seed",
    epoch: "seed",
    profile: profile.hash,
    id: checkpointId,
    actor: "seed",
    sequence: "0",
    clock: "0",
  };
  const normalized = captureRows(
    [driver, profile, changes, [], [], header, checkpointId, codecs, lookup],
    readTarget
  );
  const stamp = { clock: "0", actor: "seed", sequence: "0" };
  const rows = normalized.event.mutations.flatMap(mutation =>
    mutation.kind === "delete"
      ? []
      : [
          {
            ref: mutation.row,
            deleted: false,
            lifecycle: stamp,
            lifecycleEvent: checkpointId,
            fields: Object.fromEntries(
              Object.entries(mutation.fields).map(([id, value]) => [
                id,
                { value, stamp, event: checkpointId },
              ])
            ),
          },
        ]
  );
  return { rows, bindings: [...normalized.bindings] };
}
