import { referenceKey, valueReferences, type LogicalRow } from "@tau/db-schema/replication";
import { coveredEvent } from "./archive-boundary";
import { readPacket } from "./packet-storage";
import type { ReplicaPeerView } from "./peers";
import { monotonicAddress } from "./retained-identity";
import { supplementalResourceRoots } from "./retention-roots";
import type { ReplicaStore } from "./store";

export const allocatedArchiveKey =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

// 删除者之后的操作已经看过删除。其他来源仍在共同边界外的修改可能还在路上。
export function archiveRetirements(
  store: ReplicaStore,
  covered: Readonly<Record<string, string>>,
  cut: { clock: bigint; changes: ReadonlyMap<string, LogicalRow | null> },
  publishing?: ReplicaPeerView
) {
  const { clock, changes } = cut;
  const applied = store.peerPosition().applied;
  const ahead = new Set<string>();
  for (const device of publishing?.devices ?? []) {
    if (device.state !== "active") continue;
    if (!device.watermark?.settled) return new Set<string>();
    for (const [actor, sequence] of Object.entries(device.watermark.applied)) {
      if (BigInt(sequence) > BigInt(applied[actor] ?? 0)) ahead.add(actor);
    }
  }
  if (ahead.size > 1) return new Set<string>();
  const tables = new Map(store.profile.tables.map(table => [table.name, table]));
  const eligible = new Set(
    store.profile.tables
      .filter(table => monotonicAddress(table) && !table.slotKey && table.allocator === table.name)
      .map(table => table.name)
  );
  for (const table of tables.values())
    for (const field of table.fields) {
      const codec = field.codec ? store.codecs[field.codec] : undefined;
      if (!codec?.restoresSql) continue;
      if (!codec.untrackedRestoreTables) return new Set<string>();
      for (const target of codec.untrackedRestoreTables) eligible.delete(target);
    }
  const targets = new Set<string>();
  const candidates = new Map<string, string[]>();
  const lifetimes = new Map<string, string>();
  for (const page of store.logicalRowPages())
    for (const current of page) {
      const key = referenceKey(current.ref);
      const prior = changes.get(key);
      if (prior === null && !publishing) continue;
      const row = prior ?? current;
      const { ref } = row;
      const references: string[] = [];
      const definitions = tables.get(ref.table)?.fields;
      if (!definitions) return new Set<string>();
      for (const field of definitions) {
        const value = row.fields[field.id]?.value;
        if (!value) continue;
        for (const { target } of valueReferences(value)) references.push(referenceKey(target));
        const extra = supplementalResourceRoots(store.codecs, field, value);
        if (!extra) return new Set<string>();
        for (const target of extra) references.push(referenceKey(target));
      }
      if (eligible.has(ref.table) && allocatedArchiveKey.test(ref.key)) {
        const other = lifetimes.get(ref.key);
        if (other) {
          targets.add(key);
          targets.add(other);
        } else lifetimes.set(ref.key, key);
        if (
          prior === undefined &&
          row.deleted &&
          coveredEvent(covered, ref.birth) &&
          coveredEvent(covered, row.lifecycleEvent) &&
          (!ahead.size || ahead.has(row.lifecycle.actor))
        ) {
          candidates.set(key, references);
          continue;
        }
      }
      for (const reference of references) targets.add(reference);
    }
  // 尾段可能先引用再解绑，当前行已看不到这次引用。缺少某来源的尾段时不推测它改过哪些行。
  if (publishing && candidates.size) retainTailTargets(store, clock, targets);
  // 弱引用、恢复快照和保留的旧生命期也可以间接指向已删除的行。
  for (const key of targets) {
    const refs = candidates.get(key);
    if (!refs) continue;
    candidates.delete(key);
    for (const ref of refs) targets.add(ref);
  }
  return new Set(candidates.keys());
}

export function retainTailTargets(store: ReplicaStore, clock: bigint, targets: Set<string>) {
  const db = store.driver.db;
  const tail = db.prepare("SELECT payload FROM replica_events WHERE lamport>?").pluck();
  for (const payload of tail.iterate(clock) as Iterable<Uint8Array>) {
    const bytes = readPacket(db, payload);
    const event = store.readStoredEvent(bytes, store.frameProfile(bytes));
    for (const mutation of event.mutations) {
      targets.add(referenceKey(mutation.row));
      if (mutation.kind === "delete") continue;
      if (mutation.previous) targets.add(referenceKey(mutation.previous));
      for (const value of Object.values(mutation.fields))
        for (const { target } of valueReferences(value)) targets.add(referenceKey(target));
    }
  }
}
