import type Database from "better-sqlite3";
import {
  canonicalJson,
  compareText,
  referenceKey,
  replicationTable,
  valueReferences,
  type LogicalRow,
  type ReplicaEvent,
  type ReplicationProfile,
  type ReplicationTable,
  type RowReference,
} from "@tau/db-schema/replication";
import { createHash } from "./crypto";
import { readPacket } from "./packet-storage";
import { physicalStatement } from "./physical-statement";
import { publicationKeys, type PublicationKeyRow } from "./publication-keys";
import { directedLinks } from "./publication-schedule";

const digest = (key: string) => createHash("sha256").update(key).digest("hex");
type ReadRow = (ref: RowReference) => LogicalRow | undefined;

function parentOf(table: ReplicationTable, row?: PublicationKeyRow) {
  const hierarchy = table.hierarchy;
  if (!hierarchy || !row || row.deleted) return;
  const parent = table.fields.find(field => field.columns.includes(hierarchy.parent));
  const value = parent && row.fields[parent.id]?.value;
  return value?.kind === "reference" ? value.target : undefined;
}

function requiredTargets(table: ReplicationTable, row?: PublicationKeyRow) {
  const targets = new Set<string>();
  if (!row || row.deleted) return targets;
  for (const field of table.fields) {
    const value = row.fields[field.id]?.value;
    if (!value || field.reference?.required === false) continue;
    for (const target of valueReferences(value))
      if (target.required) targets.add(referenceKey(target.target));
  }
  return targets;
}

function partition(table: ReplicationTable, row?: PublicationKeyRow) {
  if (!table.hierarchy?.partition || !row || row.deleted) return;
  return canonicalJson(
    table.hierarchy.partition.map(column => {
      const field = table.fields.find(field => field.columns.includes(column));
      return field ? (row.fields[field.id]?.value ?? null) : null;
    })
  );
}

// 父行改写被引用的候选键也需要之前的解绑；只改非目标字段仍可独立。
function targetColumns(profile: ReplicationProfile) {
  const columns = new Map<string, Set<string>>();
  for (const table of profile.tables)
    for (const field of table.fields) {
      const reference = field.reference;
      if (!reference || reference.required === false) continue;
      for (const name of reference.variants
        ? Object.values(reference.variants)
        : [reference.table]) {
        if (!name) continue;
        const target = replicationTable(profile, name);
        for (const field of target.fields)
          if (
            field.columns.some(
              column => !target.primaryKey.includes(column) && reference.columns.includes(column)
            )
          ) {
            const fields = columns.get(name) ?? new Set();
            fields.add(field.id);
            columns.set(name, fields);
          }
      }
    }
  return columns;
}

function ancestors(table: ReplicationTable, row: PublicationKeyRow | undefined, read: ReadRow) {
  const result = new Set<string>();
  let current = parentOf(table, row);
  while (current) {
    const key = digest(referenceKey(current));
    if (result.has(key)) break;
    result.add(key);
    current = parentOf(table, read(current));
  }
  return result;
}

// 旧版等待队列没有前值。只对可能释放约束的旧写入保守地按表等待，不改它们的原件。
function legacyReleases(
  db: Database.Database,
  profile: ReplicationProfile,
  decode: (bytes: Uint8Array) => ReplicaEvent
) {
  const rows = physicalStatement(
    db,
    `SELECT e.payload FROM replica_publication_pending p
    CROSS JOIN replica_events e ON e.id=p.event_id WHERE NOT EXISTS
    (SELECT 1 FROM replica_publication_links WHERE event_id=p.event_id AND kind='dependency' AND link_key=?)`,
    "value"
  );
  const result = new Map<string, Set<string>>();
  for (const bytes of rows.iterate(directedLinks) as Iterable<Uint8Array>) {
    const event = decode(readPacket(db, bytes));
    const add = (name: string) => {
      const ids = result.get(name) ?? new Set<string>();
      ids.add(event.id);
      result.set(name, ids);
    };
    for (const mutation of event.mutations) {
      if (mutation.kind === "create" || mutation.kind === "restore") continue;
      add(mutation.row.table);
      for (const field of replicationTable(profile, mutation.row.table).fields) {
        if (
          !field.reference ||
          (mutation.kind === "update" && !Object.hasOwn(mutation.fields, field.id))
        )
          continue;
        for (const target of field.reference.variants
          ? Object.values(field.reference.variants)
          : [field.reference.table])
          if (target) add(target);
      }
    }
  }
  return result;
}

/** 本机反向引用以约束为目标、释放事件为来源。封存后组尾仍可能推迟前置，不能随待封队列清除。 */
export function publicationConstraints(
  db: Database.Database,
  profile: ReplicationProfile,
  decode: (bytes: Uint8Array) => ReplicaEvent
) {
  const keys = publicationKeys(db, profile);
  const targets = targetColumns(profile);
  let legacy: ReturnType<typeof legacyReleases> | undefined;
  return (
    event: ReplicaEvent,
    observed: ReadonlyMap<string, LogicalRow>,
    rows: readonly LogicalRow[],
    read: ReadRow
  ) => {
    const afterRows = new Map(rows.map(row => [referenceKey(row.ref), row]));
    const markers = new Set<string>(),
      lookup = new Set<string>();
    const possible = new Set<string>();
    const acquired = new Set<string>(),
      released = new Set<string>();
    const matching = (prefix: string) =>
      physicalStatement(
        db,
        "SELECT target_key FROM replica_reference_index WHERE target_key>=? AND target_key<?",
        "value"
      ).iterate(prefix + ":", prefix + ";") as Iterable<string>;
    for (const mutation of event.mutations) {
      const address = referenceKey(mutation.row);
      const before = observed.get(address),
        after = afterRows.get(address);
      if (!after) throw new Error("发布约束缺少写入后像");
      const table = replicationTable(profile, mutation.row.table);
      if (
        mutation.kind !== "update" ||
        Object.keys(mutation.fields).some(id => keys.reads(table, id))
      ) {
        let unknown = false;
        const uncertain = () => {
          unknown = true;
        };
        const oldKeys = before ? keys(before, uncertain) : [];
        const newKeys = keys(after, uncertain);
        const bucket = "#release:key:" + table.name;
        for (const key of oldKeys)
          if (!newKeys.includes(key)) released.add(bucket + ":" + digest(key));
        for (const key of newKeys)
          if (!oldKeys.includes(key)) acquired.add(bucket + ":" + digest(key));
        if (unknown || newKeys.length) {
          possible.add(table.name);
          lookup.add(bucket);
        }
        // 无法精确解释的谓词不能漏掉同表中可精确识别的释放者。
        if (unknown) {
          if (before && !before.deleted) markers.add(bucket);
          if (!after.deleted) for (const key of matching(bucket)) lookup.add(key);
        }
      }
      if (before && !before.deleted) {
        const oldTargets = requiredTargets(table, before);
        if (oldTargets.size) {
          const newTargets = requiredTargets(table, after);
          for (const target of oldTargets)
            if (!newTargets.has(target)) markers.add("#release:ref:" + digest(target));
        }
        if (
          after.deleted ||
          partition(table, before) !== partition(table, after) ||
          (mutation.kind !== "delete" &&
            Object.keys(mutation.fields).some(id => targets.get(table.name)?.has(id)))
        ) {
          possible.add(table.name);
          lookup.add("#release:ref:" + digest(address));
        }
      }
      if (!table.hierarchy || !before || before.deleted || after.deleted) continue;
      const oldParent = parentOf(table, before),
        parent = parentOf(table, after);
      if ((oldParent && referenceKey(oldParent)) === (parent && referenceKey(parent))) continue;
      possible.add(table.name);
      const current = ancestors(table, after, ref => afterRows.get(referenceKey(ref)) ?? read(ref));
      const former = ancestors(table, before, ref => observed.get(referenceKey(ref)) ?? read(ref));
      const self = digest(address);
      // B 先离开 A，C 再离开 B。之后 A 挂到 C 的子树时也必须等 C 移出。
      for (const prior of [...former]) {
        const prefix = "#release:tree:" + prior;
        for (const key of matching(prefix)) former.add(key.slice(prefix.length + 1));
      }
      for (const prior of former)
        if (!current.has(prior)) markers.add("#release:tree:" + self + ":" + prior);
      for (const ancestor of current) lookup.add("#release:tree:" + ancestor + ":" + self);
    }
    // 一笔事务内部交换的键从未对外空闲。
    for (const key of released) if (!acquired.has(key)) markers.add(key);
    for (const key of acquired) if (!released.has(key)) lookup.add(key);
    const dependencies = new Set(event.dependencies);
    if (possible.size) {
      legacy ??= legacyReleases(db, profile, decode);
      for (const table of possible)
        for (const id of legacy.get(table) ?? []) {
          if (
            physicalStatement(db, "SELECT 1 FROM replica_publication_pending WHERE event_id=?").get(
              id
            )
          )
            dependencies.add(id);
        }
    }
    if (lookup.size) {
      // 复用者仍可能因另一键冲突而回滚。按当前裁决取最近的释放者，多个子行的解绑则分别保留。
      const owners = physicalStatement(
        db,
        `SELECT r.target_key,r.owner_key FROM json_each(?) j
         CROSS JOIN replica_reference_index r ON r.target_key=j.value
         CROSS JOIN replica_events e ON e.id=r.owner_key
         CROSS JOIN replica_applications a ON a.event_id=e.id
         WHERE e.actor=? AND e.equivocated=0 AND a.status='applied' ORDER BY e.sequence DESC`
      );
      for (const { target_key, owner_key } of owners.iterate(
        JSON.stringify([...lookup]),
        event.actor
      ) as Iterable<{ target_key: string; owner_key: string }>) {
        if (target_key.startsWith("#release:ref:") || lookup.delete(target_key))
          dependencies.add(owner_key);
      }
    }
    if (markers.size)
      physicalStatement(
        db,
        "INSERT INTO replica_reference_index(owner_key,target_key) SELECT ?,value FROM json_each(?)"
      ).run(event.id, JSON.stringify([...markers]));
    return dependencies.size === event.dependencies.length
      ? event
      : { ...event, dependencies: [...dependencies].sort(compareText) };
  };
}
