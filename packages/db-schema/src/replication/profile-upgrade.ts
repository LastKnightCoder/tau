import type { LogicalRow, ReplicaCheckpoint, ReplicaEvent, Stamp, VersionedField } from "./model";
import type { ReplicationField, ReplicationProfile, ReplicationTable } from "./profile";
import { replicationTable } from "./profile";
import { canonicalSql } from "./schema-shape";
import type { FieldValue, RowReference } from "./value";
import { canonicalJson, readText } from "./value";
import {
  decodeReplicaCheckpoint,
  decodeReplicaEvent,
  encodeReplicaEvent,
  readLogicalRows,
  type ReplicaDecodeLimits,
} from "./codec";

export interface ReplicaUpgradeOrigin {
  readonly row: RowReference;
  readonly stamp: Stamp;
  readonly event: string;
}

export function compatibleReplicaField(
  previous: ReplicationField,
  current: ReplicationField | undefined,
  addedTables: ReadonlySet<string>,
  compatibleCodec: (previous: string, current: string) => boolean
): boolean {
  if (!current) return false;
  if (canonicalJson(previous) === canonicalJson(current)) return true;
  const {
    codec: beforeCodec,
    reference: beforeReference,
    jsonReferences: beforeJson,
    codecReferences: beforeCodecs,
    ...before
  } = previous;
  const {
    codec: afterCodec,
    reference: afterReference,
    jsonReferences: afterJson,
    codecReferences: afterCodecs,
    ...after
  } = current;
  if (
    beforeCodec !== afterCodec &&
    !(beforeCodec && afterCodec && compatibleCodec(beforeCodec, afterCodec))
  )
    return false;
  if (canonicalJson(before) !== canonicalJson(after)) return false;
  if (canonicalJson(beforeReference ?? null) !== canonicalJson(afterReference ?? null)) {
    if (!beforeReference || !afterReference) return false;
    const variants =
      afterReference.variants &&
      Object.fromEntries(
        Object.entries(afterReference.variants).filter(
          ([key, target]) =>
            Object.hasOwn(beforeReference.variants ?? {}, key) ||
            !target ||
            !addedTables.has(target)
        )
      );
    const comparable = { ...afterReference, ...(variants ? { variants } : {}) };
    if (canonicalJson(beforeReference) !== canonicalJson(comparable)) {
      if (
        beforeReference.required !== false ||
        comparable.required !== false ||
        beforeReference.unknownVariant !== undefined ||
        comparable.unknownVariant !== "literal"
      )
        return false;
      const { unknownVariant: _, ...unchanged } = comparable;
      if (canonicalJson(beforeReference) !== canonicalJson(unchanged)) return false;
    }
  }
  // 新表只扩展可引用目录，不能改绑旧目标或改变既有引用语义。
  const knownCodecs = new Set((beforeCodecs ?? []).map(reference => canonicalJson(reference)));
  const oldCodecs = (afterCodecs ?? []).filter(
    reference =>
      knownCodecs.has(canonicalJson(reference)) ||
      (!addedTables.has(reference.targetTable) && reference.required !== false)
  );
  if (canonicalJson(beforeCodecs ?? []) !== canonicalJson(oldCodecs)) return false;
  const appended = (afterJson ?? []).slice(beforeJson?.length ?? 0);
  if (
    (beforeJson?.length ?? 0) > (afterJson?.length ?? 0) ||
    appended.some(reference => reference.required !== false)
  )
    return false;
  // 新路径只能接纳原本为空的值；rows/event 的新规则解码会拒绝未证明归属的旧裸编号。
  if (
    appended.some((reference, index) =>
      (afterJson ?? [])
        .slice(0, (beforeJson?.length ?? 0) + index)
        .some(other =>
          reference.path
            .slice(0, Math.min(reference.path.length, other.path.length))
            .every((part, at) => part === "*" || other.path[at] === "*" || part === other.path[at])
        )
    )
  )
    return false;
  return (beforeJson ?? []).every((reference, index) => {
    const next = afterJson?.[index];
    if (!next) return false;
    if (canonicalJson(reference) === canonicalJson(next)) return true;
    if (!reference.variants || !next.variants) return false;
    const variants = Object.fromEntries(
      Object.entries(next.variants).filter(
        ([key, target]) =>
          Object.hasOwn(reference.variants ?? {}, key) || !target || !addedTables.has(target)
      )
    );
    return canonicalJson(reference) === canonicalJson({ ...next, variants });
  });
}

/** 只转换已证明的字段扩展；身份、既有类型或原子组变化必须由拥有者显式迁移。 */
export function replicaProfileUpgrade(
  previous: ReplicationProfile,
  next: ReplicationProfile,
  initialize: (
    table: ReplicationTable,
    field: ReplicationField,
    origin: ReplicaUpgradeOrigin
  ) => FieldValue,
  compatibleCodec: (previous: string, current: string) => boolean = () => false
) {
  const additions = new Map<string, readonly ReplicationField[]>();
  const oldTables = new Set(previous.tables.map(table => table.name));
  const addedTables = new Set(
    next.tables
      .filter(table => !oldTables.has(table.name) && table.primaryKey.length === 1)
      .map(table => table.name)
  );
  const requireMigration = (table: string): never => {
    throw new Error(`REPLICA_PROFILE_MIGRATION_REQUIRED: 既有存储契约变化需要显式迁移: ${table}`);
  };
  for (const old of previous.tables) {
    const current =
      next.tables.find(table => table.name === old.name) ?? requireMigration(old.name);
    for (const key of [
      "identity",
      "primaryKey",
      "keyFields",
      "slotKey",
      "allocator",
      "appendOnly",
      "unorderedReferences",
    ] as const)
      if (canonicalJson(old[key] ?? null) !== canonicalJson(current[key] ?? null))
        requireMigration(old.name);
    const oldIds = new Set(old.fields.map(field => field.id));
    for (const field of old.fields)
      if (
        !compatibleReplicaField(
          field,
          current.fields.find(item => item.id === field.id),
          addedTables,
          compatibleCodec
        )
      )
        requireMigration(old.name);
    for (const column of old.columns.filter(
      column =>
        old.primaryKey.includes(column.name) ||
        old.fields.some(field => field.columns.includes(column.name))
    )) {
      const target = current.columns.find(item => item.name === column.name);
      if (
        !target ||
        canonicalJson(canonicalSql(column.type)) !== canonicalJson(canonicalSql(target.type))
      )
        requireMigration(`${old.name}.${column.name}`);
    }
    const groups = current.groups.filter(group => group.some(id => oldIds.has(id)));
    if (
      groups.some(group => group.some(id => !oldIds.has(id))) ||
      canonicalJson(groups) !== canonicalJson(old.groups)
    )
      requireMigration(old.name);
    const added = current.fields.filter(field => !oldIds.has(field.id));
    if (
      added.some(field =>
        field.columns.some(name => old.columns.some(column => column.name === name))
      )
    )
      requireMigration(old.name);
    additions.set(old.name, added);
  }
  const fields = (origin: ReplicaUpgradeOrigin): Record<string, FieldValue> => {
    const table = replicationTable(next, origin.row.table);
    return Object.fromEntries(
      (additions.get(table.name) ?? []).map(field => [field.id, initialize(table, field, origin)])
    );
  };
  const creationBeforeDelete = (row: LogicalRow) => {
    if (row.ref.birth !== "keyed")
      return Object.values(row.fields).find(field => field.event === row.ref.birth);
    // 删除替换了生命期时钟。同一代自然键的各身份列必须仍指向同一笔完整创建。
    const { keyFields, groups } = replicationTable(previous, row.ref.table);
    if (
      groups.some(
        group =>
          group.some(id => keyFields.includes(id)) && group.some(id => !keyFields.includes(id))
      )
    )
      return;
    const keys = keyFields.map(id => row.fields[id]);
    const first = keys[0];
    return first &&
      keys.every(
        field =>
          field &&
          !field.sources &&
          field.event === first.event &&
          canonicalJson(field.stamp) === canonicalJson(first.stamp)
      )
      ? first
      : undefined;
  };
  const decodedRows = (input: readonly LogicalRow[], checkpoint: string): LogicalRow[] => {
    const seed = {
      stamp: { clock: "0", actor: "seed", sequence: "0" },
      event: readText(checkpoint),
    };
    return readLogicalRows(
      input.map(row => {
        // 归档中的行可以由事件创建。补列必须沿用创建时的来源，否则计数等合并类型会改变起点。
        const added = additions.get(row.ref.table);
        if (!added?.length) return row;
        const created = row.deleted
          ? creationBeforeDelete(row)
          : { stamp: row.lifecycle, event: row.lifecycleEvent };
        const origin =
          created &&
          created.stamp.clock !== "0" &&
          created.event === created.stamp.actor + "#" + created.stamp.sequence
            ? created
            : seed;
        const { stamp, event } = origin;
        const values = fields({ row: row.ref, stamp, event });
        return {
          ...row,
          fields: {
            ...row.fields,
            ...Object.fromEntries(
              added.map(({ id, codec }): [string, VersionedField] => [
                id,
                {
                  value: values[id],
                  stamp,
                  event,
                  ...(codec && origin !== seed ? { sources: [event] } : {}),
                },
              ])
            ),
          },
        };
      }),
      next
    );
  };
  const decodedCheckpoint = (checkpoint: ReplicaCheckpoint): ReplicaCheckpoint => {
    if (checkpoint.profile !== previous.hash) requireMigration(checkpoint.profile);
    return {
      ...checkpoint,
      profile: next.hash,
      rows: decodedRows(checkpoint.rows, checkpoint.id),
    };
  };
  const decodedEvent = (event: ReplicaEvent, limits: ReplicaDecodeLimits): ReplicaEvent => {
    if (event.profile !== previous.hash) requireMigration(event.profile);
    const stamp = { actor: event.actor, clock: event.clock, sequence: event.sequence };
    const converted = encodeReplicaEvent({
      ...event,
      profile: next.hash,
      mutations: event.mutations.map(mutation =>
        mutation.kind === "delete" || mutation.kind === "update"
          ? mutation
          : {
              ...mutation,
              fields: {
                ...mutation.fields,
                ...fields({ row: mutation.row, stamp, event: event.id }),
              },
            }
      ),
    });
    // 派生视图不发送；原包已按接纳预算核验，新增声明不能使合法旧包越界。
    return decodeReplicaEvent(converted, next, {
      ...limits,
      maxBytes: Math.max(limits.maxBytes, converted.byteLength),
    });
  };
  return {
    // 上一步已按前代规则核验的视图只需再验目标代，原始字节仍从下面的入口接纳。
    decodedRows,
    decodedCheckpoint,
    decodedEvent,
    rows(input: unknown, checkpoint: string) {
      return decodedRows(readLogicalRows(input, previous), checkpoint);
    },
    checkpoint(bytes: Uint8Array): ReplicaCheckpoint {
      return decodedCheckpoint(decodeReplicaCheckpoint(bytes, previous));
    },
    event(bytes: Uint8Array, limits: ReplicaDecodeLimits): ReplicaEvent {
      return decodedEvent(decodeReplicaEvent(bytes, previous, limits), limits);
    },
  };
}
