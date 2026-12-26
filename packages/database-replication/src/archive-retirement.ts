import {
  referenceKey,
  valueReferences,
  type LogicalRow,
  type RowReference,
} from "@tau/db-schema/replication";
import { coveredEvent } from "./archive-boundary";
import { readPacket } from "./packet-storage";
import type { ReplicaPeerView } from "./peers";
import { monotonicAddress } from "./retained-identity";
import { replicaFieldReferencesTarget, supplementalResourceRoots } from "./retention-roots";
import type { ReplicaStore } from "./store";

const allocatedArchiveKey = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export function archiveIdentityFilter(
  store: ReplicaStore,
  covered: Readonly<Record<string, string>>,
  profile = store.profile
) {
  const allocated = new Set<string>();
  const keyed = new Set<string>();
  const restore = new Set<string>();
  for (const table of profile.tables) {
    for (const field of table.fields) {
      const codec = field.codec ? store.codecs[field.codec] : undefined;
      if (!codec?.restoresSql) continue;
      if (!codec.untrackedRestoreTables) return () => false;
      for (const target of codec.untrackedRestoreTables) restore.add(target);
    }
    if (table.allocator !== table.name || table.appendOnly) continue;
    if (monotonicAddress(table)) allocated.add(table.name);
    // 同键重建会完整覆盖普通字段，合并类型仍可能读取已删除的旧值。
    if (table.identity === "allocated" && !table.slotKey) continue;
    if (table.fields.some(field => field.codec)) continue;
    // 代理编号和包含外键的自然主键无法从旧地址推回业务键。接续后仍可能新增历史引用。
    const needsMapping =
      table.identity !== "natural" ||
      table.fields.some(field => field.reference && table.keyFields.includes(field.id));
    if (
      needsMapping &&
      profile.tables.some(source =>
        source.fields.some(
          field =>
            replicaFieldReferencesTarget(field, table.name) &&
            (field.reference?.required === false ||
              field.jsonReferences?.some(ref => ref.required !== true) ||
              field.codecReferences?.some(ref => !ref.required))
        )
      )
    )
      continue;
    keyed.add(table.name);
  }
  return (ref: RowReference) =>
    !restore.has(ref.table) &&
    (ref.birth === "keyed"
      ? keyed.has(ref.table) && ref.key.startsWith("[[")
      : allocated.has(ref.table) &&
        allocatedArchiveKey.test(ref.key) &&
        coveredEvent(covered, ref.birth));
}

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
  const eligible = archiveIdentityFilter(store, covered);
  // 接续时旧根可能已按当时的规则释放身份。核对原始删除事件，不能据此发布新的删除。
  const previous = new Map<string, ReturnType<typeof archiveIdentityFilter>>();
  const oldDeletion = store.driver.db
    .prepare("SELECT payload FROM replica_events WHERE id=? AND equivocated=0")
    .pluck();
  const releasedBeforeUpgrade = (row: LogicalRow) => {
    if (
      publishing ||
      !store.previousProfiles.length ||
      !row.deleted ||
      row.ref.birth !== "keyed" ||
      !coveredEvent(covered, row.lifecycleEvent)
    )
      return false;
    const raw = oldDeletion.get(row.lifecycleEvent);
    if (!(raw instanceof Uint8Array)) return false;
    const packet = readPacket(store.driver.db, raw);
    const profile = store.frameProfile(packet);
    if (!store.previousProfiles.some(prior => prior.hash === profile.hash)) return false;
    let accepts = previous.get(profile.hash);
    if (!accepts) {
      accepts = archiveIdentityFilter(store, covered, profile);
      previous.set(profile.hash, accepts);
    }
    if (!accepts(row.ref)) return false;
    const event = store.readStoredEvent(packet, profile);
    return (
      event.id === row.lifecycleEvent &&
      event.mutations.some(
        m => m.kind === "delete" && referenceKey(m.row) === referenceKey(row.ref)
      )
    );
  };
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
      if (eligible(ref) || releasedBeforeUpgrade(row)) {
        if (ref.birth !== "keyed") {
          const other = lifetimes.get(ref.key);
          if (other) {
            targets.add(key);
            targets.add(other);
          } else lifetimes.set(ref.key, key);
        }
        if (
          (prior === undefined || (!publishing && ref.birth === "keyed")) &&
          row.deleted &&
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
