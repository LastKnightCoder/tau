import type Database from "better-sqlite3";
import {
  compareStamp,
  referenceKey,
  valueReferences,
  type LogicalRow,
  type ReplicaEvent,
  type ReplicaReferenceInput,
} from "@tau/db-schema/replication";
import type { EventWindowSelection, PublicationTail, TailReader } from "./event-window";
import { boundedSize } from "./event-window";
import { packetLengthSql } from "./packet-storage";

interface Impact {
  writes: Set<string>;
  reads: Set<string>;
  dependencies: Set<string>;
  members: Set<string>;
}

function impact(): Impact {
  return { writes: new Set(), reads: new Set(), dependencies: new Set(), members: new Set() };
}

export interface EventAccess {
  readonly writes: readonly string[];
  readonly reads: readonly string[];
  readonly dependencies: readonly string[];
}

function accessOf(event: ReplicaReferenceInput): EventAccess {
  const writes: string[] = [],
    reads: string[] = [];
  for (const change of event.mutations) {
    writes.push(referenceKey(change.row));
    if (change.kind === "restore" && change.previous) reads.push(referenceKey(change.previous));
    if (change.kind === "delete") continue;
    for (const field of Object.values(change.fields))
      for (const { target } of valueReferences(field)) reads.push(referenceKey(target));
  }
  return { writes, reads, dependencies: event.dependencies };
}

// 只在当前已验证的事件链中复用地址，超预算的原件仍可按需读取。
export function rememberAccess(tail: PublicationTail, event: ReplicaReferenceInput) {
  const cache = tail.access;
  const known = cache.get(event.id);
  if (known) return known;
  const access = accessOf(event);
  const capacity = Math.min(1024, Math.floor(tail.limits.maxBytes / 4096));
  if (capacity && boundedSize(access, 4096) + event.id.length <= 4096) {
    cache.set(event.id, access);
    const oldest = cache.keys().next().value;
    if (cache.size > capacity && oldest !== undefined) cache.delete(oldest);
  }
  return access;
}

function include(unit: Impact, id: string, access: EventAccess) {
  unit.members.add(id);
  for (const key of access.writes) unit.writes.add(key);
  for (const key of access.reads) unit.reads.add(key);
  for (const item of access.dependencies) unit.dependencies.add(item);
}

function intersects(left: Set<string>, right: Set<string>): boolean {
  if (left.size > right.size) return intersects(right, left);
  for (const item of left) if (right.has(item)) return true;
  return false;
}

function overlaps(left: Impact, right: Impact) {
  return (
    intersects(left.writes, right.writes) ||
    intersects(left.reads, right.writes) ||
    intersects(left.writes, right.reads) ||
    intersects(left.members, right.dependencies) ||
    intersects(left.dependencies, right.members)
  );
}

// 组内保持原有因果关系。只有写入、引用和事件依赖均不跨组，封组才不会改变已应用的结果。
export function independentPublications(
  groups: readonly { readonly events: readonly string[] }[],
  read: (id: string) => ReplicaReferenceInput | undefined
) {
  const previous = impact();
  for (const group of groups) {
    const unit = impact();
    for (const id of group.events) {
      const event = read(id);
      if (!event || event.id !== id || previous.members.has(id) || unit.members.has(id))
        return false;
      include(unit, id, accessOf(event));
    }
    if (!unit.members.size || overlaps(unit, previous)) return false;
    for (const key of unit.writes) previous.writes.add(key);
    for (const key of unit.reads) previous.reads.add(key);
    for (const key of unit.dependencies) previous.dependencies.add(key);
    for (const key of unit.members) previous.members.add(key);
  }
  return true;
}

// 只有已结算的原件可用作独立性证明。按完整发布组扩展到读写、写写及显式依赖相交的所有单元。
export function affectedEvents(
  db: Database.Database,
  pending: readonly ReplicaEvent[],
  waitingForMembers: ReadonlySet<string>,
  reader: TailReader & { tail: PublicationTail }
): EventWindowSelection | undefined {
  const allowed = reader.byRow;
  if (!allowed || !pending.every(allowed)) return;
  const affected = impact();
  let cut: bigint | undefined;
  for (const event of pending) {
    if (!waitingForMembers.has(event.id)) include(affected, event.id, accessOf(event));
    const clock = BigInt(event.clock);
    if (cut === undefined || clock < cut) cut = clock;
  }
  if (!cut) return;
  // 跨过切点的发布组可能通过更早成员间接关联其他组。查全历史才能证明独立性。
  if (
    cut > 1n &&
    db
      .prepare(`SELECT 1 FROM replica_events e JOIN replica_publication_members m ON m.event_id=e.id
    JOIN replica_publication_members other ON other.publication_id=m.publication_id
    JOIN replica_events sibling ON sibling.id=other.event_id
    WHERE e.lamport>=? AND sibling.lamport<? LIMIT 1`)
      .get(cut, cut)
  )
    cut = 1n;
  return selectAffected(db, pending, waitingForMembers, reader, allowed, cut, affected);
}

function selectAffected(
  db: Database.Database,
  pending: readonly ReplicaEvent[],
  waitingForMembers: ReadonlySet<string>,
  reader: TailReader & { tail: PublicationTail },
  allowed: (event: ReplicaEvent) => boolean,
  cut: bigint,
  affected: Impact
): EventWindowSelection | undefined {
  const limits = reader.tail.limits;
  // 地址遍历和回读原件分别限额，不因无关事件挤出前值缓存就直接重放。
  const maxInspected = Math.min(8192, Math.floor(limits.maxBytes / 1024));
  const rows = db
    .prepare(`SELECT e.id, m.publication_id AS publication
    FROM replica_events e JOIN replica_applications a ON a.event_id=e.id
    LEFT JOIN replica_publication_members m ON m.event_id=e.id
    WHERE e.lamport>=? AND a.status='applied' ORDER BY e.lamport,e.actor,e.sequence LIMIT ?`)
    .all(cut, maxInspected + 1) as { id: string; publication: string | null }[];
  if (rows.length > maxInspected) return;
  // 逐条解码的累计流量不占用重算原件的常驻预算。单条原件、地址集合和重算内容仍各自受限。
  let scanBytes = Math.min(128 * 1024 * 1024, 16 * limits.maxBytes);
  let addressBytes = limits.maxBytes;
  let remaining = limits.maxBytes;
  const units = new Map<string, Impact>();
  const size = db
    .prepare(`SELECT ${packetLengthSql("payload")} FROM replica_events WHERE id=?`)
    .pluck();
  function load(id: string, inspect = false) {
    const bytes = Number(size.get(id));
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > limits.maxBytes) return;
    if (inspect) {
      scanBytes -= bytes;
      if (scanBytes < 0) return;
    } else {
      remaining -= bytes;
      if (remaining < 0) return;
    }
    return reader.event(id);
  }
  const retained = new Map(reader.tail.access);
  for (const row of rows) {
    let access = retained.get(row.id);
    if (!access) {
      const event = load(row.id, true);
      if (!event) return;
      access = rememberAccess(reader.tail, event);
    }
    const id = row.publication === null ? "e:" + row.id : "p:" + row.publication;
    addressBytes -= boundedSize(access, addressBytes) + id.length + row.id.length;
    if (addressBytes < 0) return;
    let unit = units.get(id);
    if (!unit) {
      unit = impact();
      units.set(id, unit);
    }
    include(unit, row.id, access);
  }
  const previousEvents: ReplicaEvent[] = [];
  let singletons = true;
  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, unit] of units) {
      if (!overlaps(unit, affected)) continue;
      if (previousEvents.length + unit.members.size > limits.maxTransactions) return;
      singletons &&= unit.members.size === 1;
      for (const member of unit.members) {
        const event = load(member);
        if (!event || !allowed(event)) return;
        previousEvents.push(event);
        include(affected, event.id, accessOf(event));
      }
      units.delete(id);
      changed = true;
    }
  }
  // 初始基线无法证明切点时仍是同一生命期。没有精确前值就从头查相交的写入及整组依赖。
  const before = new Map<string, LogicalRow | undefined>();
  if (cut > 1n && previousEvents.length) {
    // 每个键只取最早一次写入前的状态。跨事务的发布组不能拆成多个单笔证明。
    previousEvents.sort(compareStamp);
    for (const event of previousEvents) {
      if (event.mutations.every(change => before.has(referenceKey(change.row)))) continue;
      const prior =
        singletons && event.mutations.every(change => change.kind === "update")
          ? reader.tail.beforeUpdate(event.id, reader, remaining)
          : undefined;
      if (!prior)
        return selectAffected(db, pending, waitingForMembers, reader, allowed, 1n, affected);
      for (const change of event.mutations) {
        const key = referenceKey(change.row);
        if (before.has(key)) continue;
        const original = prior.get(key);
        if (!original || original.deleted) return;
        remaining -= boundedSize(original, remaining);
        if (remaining < 0) return;
        before.set(key, original);
      }
    }
  } else {
    for (const event of previousEvents) {
      for (const mutation of event.mutations) {
        const key = referenceKey(mutation.row);
        if (before.has(key)) continue;
        const original = reader.baseline(mutation.row);
        if (original?.deleted) return;
        remaining -= boundedSize(original ?? null, remaining);
        if (remaining < 0) return;
        before.set(key, original);
      }
    }
  }
  for (const event of previousEvents)
    for (const mutation of event.mutations) {
      const current = reader.current(mutation.row);
      if (!current || current.deleted) return;
    }
  return {
    events: [...previousEvents, ...pending],
    beforeClock: cut - 1n,
    sparse: true,
    previousEvents,
    waitingForMembers,
    previousRows: [...before.values()].filter(row => row !== undefined),
    rewind(rows) {
      const initial = new Map(rows.map(row => [referenceKey(row.ref), row]));
      for (const [key, row] of before) {
        if (row) initial.set(key, row);
        else initial.delete(key);
      }
      return [...initial.values()];
    },
  };
}
