import {
  type ReplicaEvent,
  type ReplicationTable,
  type RowReference,
  type SqlValue,
} from "@tau/db-schema/replication";

type Origin = Pick<ReplicaEvent, "actor">;
export function monotonicAddress(table: ReplicationTable): boolean {
  return (
    table.identity === "allocated" &&
    table.primaryKey.length === 1 &&
    table.columns.some(
      column => column.name === table.primaryKey[0] && column.type.toUpperCase() === "INTEGER"
    ) &&
    /\bAUTOINCREMENT\b/i.test(table.sql)
  );
}

/** 已存在的私有行保留来源地址见证；普通新建仍使用独立身份。 */
export function retainedRowKey(
  origin: Origin & Pick<ReplicaEvent, "sequence">,
  table: ReplicationTable,
  key: readonly SqlValue[]
): string | undefined {
  if (
    !monotonicAddress(table) ||
    key.length !== 1 ||
    key[0]?.kind !== "integer" ||
    !/^(0|[1-9][0-9]*)$/.test(key[0].value)
  )
    return;
  return `@origin1:${origin.actor}:${origin.sequence}:${key[0].value}`;
}

export function retainedRowAddress(
  origin: Origin,
  table: ReplicationTable,
  ref: RowReference
): readonly SqlValue[] | undefined {
  const prefix = `@origin1:${origin.actor}:`;
  if (!monotonicAddress(table) || !ref.key.startsWith(prefix)) return;
  const parts = ref.key.slice(prefix.length).split(":"),
    sequence = parts[0],
    value = parts[1];
  if (
    parts.length !== 2 ||
    !sequence ||
    !value ||
    sequence.length > 19 ||
    !/^[1-9][0-9]*$/.test(sequence) ||
    ref.birth !== `${origin.actor}#${sequence}` ||
    value.length > 19 ||
    !/^(0|[1-9][0-9]*)$/.test(value) ||
    BigInt(value) > 9223372036854775807n
  )
    return;
  const key = [{ kind: "integer" as const, value }];
  return retainedRowKey({ ...origin, sequence }, table, key) === ref.key ? key : undefined;
}
