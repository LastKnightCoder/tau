import { Buffer } from "./bytes";
import type Database from "better-sqlite3";
import { canonicalJson, compareStamp, referenceKey } from "@tau/db-schema/replication";
import type { LogicalRow, ReplicaEvent, RowReference } from "@tau/db-schema/replication";
import { createHash } from "./crypto";
import { packetLengthSql } from "./packet-storage";
import type { EventAccess } from "./affected-events";

export interface EventWindowLimits {
  readonly maxTransactions?: number;
  readonly maxBytes?: number;
}
interface Entry {
  readonly event: ReplicaEvent;
  readonly events: readonly ReplicaEvent[];
  readonly firstClock: bigint;
  readonly before: readonly (readonly [string, LogicalRow | null])[];
  readonly bytes: number;
}
export interface EventWindowSelection {
  readonly sparse?: boolean;
  readonly waitingForMembers?: ReadonlySet<string>;
  readonly previousEvents?: readonly ReplicaEvent[];
  readonly events: readonly ReplicaEvent[];
  readonly beforeClock: bigint;
  readonly previousRows: readonly LogicalRow[];
  rewind(rows: readonly LogicalRow[]): LogicalRow[];
}

export function boundedSize(value: unknown, budget: number): number {
  if (budget < 0) return Infinity;
  if (value === null) return 4;
  if (typeof value === "string")
    return value.length > budget ? Infinity : Buffer.byteLength(JSON.stringify(value));
  if (typeof value === "number" || typeof value === "boolean") return String(value).length;
  if (Array.isArray(value)) {
    let size = 2;
    for (const item of value) {
      size += 1 + boundedSize(item, budget - size);
      if (size > budget) return Infinity;
    }
    return size;
  }
  if (value && typeof value === "object") {
    let size = 2;
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      size += 2 + boundedSize(key, budget - size) + boundedSize(item, budget - size);
      if (size > budget) return Infinity;
    }
    return size;
  }
  return Infinity;
}

export class ReplicaEventWindow {
  readonly maxTransactions: number;
  readonly maxBytes: number;
  #entries: Entry[] = [];
  tail: PublicationTail;
  #bytes = 0;
  #beforeClock = 0n;
  #initialized = false;
  constructor(limits: EventWindowLimits = {}) {
    this.maxTransactions = limits.maxTransactions ?? 32;
    this.maxBytes = limits.maxBytes ?? 8 * 1024 * 1024;
    this.tail = new PublicationTail({
      maxTransactions: this.maxTransactions,
      maxBytes: this.maxBytes,
    });
    if (
      !Number.isSafeInteger(this.maxTransactions) ||
      this.maxTransactions < 1 ||
      !Number.isSafeInteger(this.maxBytes) ||
      this.maxBytes < 1
    )
      throw new Error("复制尾段缓存预算无效");
  }
  get retainedTransactions(): number {
    return this.#entries.reduce((count, entry) => count + entry.events.length, 0);
  }
  get estimatedBytes(): number {
    return this.#bytes;
  }
  clear(keepTail = false): void {
    if (!keepTail) this.tail = new PublicationTail(this.tail.limits);
    this.#entries = [];
    this.#bytes = 0;
    this.#beforeClock = 0n;
    this.#initialized = false;
  }
  snapshot() {
    return {
      maxBytes: this.maxBytes,
      maxTransactions: this.maxTransactions,
      entries: this.#entries,
      tail: this.tail.snapshot(),
      bytes: this.#bytes,
      beforeClock: this.#beforeClock,
      initialized: this.#initialized,
    };
  }
  static restore(snapshot: ReturnType<ReplicaEventWindow["snapshot"]>) {
    const window = new ReplicaEventWindow(snapshot);
    window.#entries = [...snapshot.entries];
    window.#bytes = snapshot.bytes;
    window.#beforeClock = snapshot.beforeClock;
    window.#initialized = snapshot.initialized;
    window.tail = PublicationTail.restore(window.tail.limits, snapshot.tail);
    return window;
  }
  fork(): ReplicaEventWindow {
    return ReplicaEventWindow.restore(this.snapshot());
  }
  empty(beforeClock?: bigint, keepAccess = true): ReplicaEventWindow {
    const next = new ReplicaEventWindow(this);
    if (beforeClock !== undefined) {
      if (keepAccess) next.tail.access = new Map(this.tail.access);
      next.#beforeClock = beforeClock;
      next.#initialized = true;
    }
    return next;
  }
  replayStart(db: Database.Database, count: number): bigint | undefined {
    if (count <= this.maxTransactions) return 0n;
    return db
      .prepare("SELECT lamport FROM replica_events ORDER BY lamport DESC LIMIT 1 OFFSET ?")
      .safeIntegers(true)
      .pluck()
      .get(this.maxTransactions) as bigint | undefined;
  }
  retainedPrefix(selection: EventWindowSelection): ReplicaEventWindow {
    if (selection.sparse) return this.empty(selection.beforeClock);
    const next = this.empty(this.#beforeClock);
    for (const entry of this.#entries) {
      if (BigInt(entry.event.clock) > selection.beforeClock) break;
      next.#entries.push(entry);
      next.#bytes += entry.bytes;
    }
    return next;
  }
  append(
    event: ReplicaEvent,
    before: ReadonlyMap<string, LogicalRow>,
    database: Database.Database
  ): void {
    this.appendUnit([event], before, database);
  }
  appendUnit(
    events: readonly ReplicaEvent[],
    before: ReadonlyMap<string, LogicalRow>,
    database: Database.Database
  ): void {
    const ordered = [...events].sort(compareStamp),
      event = ordered.at(-1),
      first = ordered[0];
    if (!event || !first) throw new Error("复制尾段单元不能为空");
    const last = this.#entries.at(-1);
    if (last && compareStamp(last.event, event) >= 0) {
      this.clear();
      return;
    }
    if (!this.#initialized) {
      this.#beforeClock = BigInt(
        (database
          .prepare(
            "SELECT e.lamport FROM replica_events e WHERE e.lamport<? AND EXISTS(SELECT 1 FROM replica_applications a WHERE a.event_id=e.id AND a.status='applied') ORDER BY e.lamport DESC LIMIT 1"
          )
          .pluck()
          .get(BigInt(first.clock)) as bigint | number) ?? 0n
      );
      this.#initialized = true;
    }
    const changed = new Set(
      events.flatMap(event => event.mutations.map(mutation => referenceKey(mutation.row)))
    );
    const rows = [...changed].map(key => [key, before.get(key) ?? null] as const);
    const bytes = boundedSize({ events, before: rows }, this.maxBytes);
    if (
      bytes > this.maxBytes ||
      events.length > this.maxTransactions ||
      BigInt(first.clock) <= this.#beforeClock
    ) {
      this.#entries = [];
      this.#bytes = 0;
      this.#beforeClock = BigInt(event.clock);
      return;
    }
    this.#entries.push({
      event,
      events: ordered,
      firstClock: BigInt(first.clock),
      before: rows,
      bytes,
    });
    this.#bytes += bytes;
    while (
      this.retainedTransactions > this.maxTransactions ||
      this.#bytes > this.maxBytes ||
      this.#entries.some(entry => entry.firstClock <= this.#beforeClock)
    ) {
      const removed = this.#entries.shift();
      if (!removed) break;
      this.#bytes -= removed.bytes;
      this.#beforeClock = BigInt(removed.event.clock);
    }
  }
  select(
    database: Database.Database,
    pending: readonly ReplicaEvent[]
  ): EventWindowSelection | undefined {
    const head = pending[0];
    if (
      !head ||
      !this.#entries.length ||
      pending.some(event => BigInt(event.clock) <= this.#beforeClock)
    )
      return;
    const retained = new Set(this.#entries.flatMap(entry => entry.events.map(event => event.id)));
    const tail = database
      .prepare(
        "SELECT e.id FROM replica_events e WHERE e.lamport>? AND EXISTS(SELECT 1 FROM replica_applications a WHERE a.event_id=e.id AND a.status='applied') ORDER BY e.lamport DESC,e.actor DESC,e.sequence DESC LIMIT ?"
      )
      .all(this.#beforeClock, retained.size + 1) as { id: string }[];
    if (tail.length !== retained.size || tail.some(value => !retained.has(value.id))) return;
    // 只撤回可能被插入的后缀。发布组的早期成员和同钟事务都不能跨切点。
    let first = this.#entries.length;
    let cut = pending.reduce((clock, event) => {
      const value = BigInt(event.clock);
      return value < clock ? value : clock;
    }, BigInt(head.clock));
    let beforeClock = this.#beforeClock;
    for (const entry of [...this.#entries].reverse()) {
      if (BigInt(entry.event.clock) < cut) {
        beforeClock = BigInt(entry.event.clock);
        break;
      }
      if (entry.firstClock < cut) cut = entry.firstClock;
      first--;
    }
    const previous = database
      .prepare(
        "SELECT e.sequence FROM replica_events e WHERE e.actor=? AND e.lamport<=? AND EXISTS(SELECT 1 FROM replica_applications a WHERE a.event_id=e.id AND a.status='applied') ORDER BY e.sequence DESC LIMIT 1"
      )
      .pluck();
    for (const event of pending)
      if (
        BigInt(event.sequence) <=
        BigInt((previous.get(event.actor, beforeClock) as bigint | number | undefined) ?? 0n)
      )
        return;
    return selectEntries(this.#entries.slice(first), pending, beforeClock, false);
  }
}

// 分区策略只允许跳过与迟到写入在事实、引用及约束上均独立的事务。
export type LateEventPolicy = (
  event: ReplicaEvent
) => "independent" | "update" | "edit" | undefined;

// 回执只保留定位旧字段的事件号与整行摘要，插件值等业务内容只从原件读取。
type RowOrigin = {
  digest: string;
  fields: Record<string, { event: string; sources?: readonly string[] }>;
};
type TailHint = { origins: RowOrigin[]; bytes: number };
type TailEntry = Entry | TailHint | null;
export interface TailReader {
  event(id: string, budget: { remaining: number }): ReplicaEvent | undefined;
  current(ref: RowReference): LogicalRow | undefined;
  baseline(ref: RowReference): LogicalRow | undefined;
  policy: LateEventPolicy;
  byRow?: (event: ReplicaEvent) => boolean;
  disjoint?: (
    events: readonly ReplicaEvent[],
    current: TailReader["current"],
    maxBytes: number
  ) => boolean;
}
const rowDigest = (row: LogicalRow) =>
  createHash("sha256").update(canonicalJson(row)).digest("hex");

function rowOrigin(row: LogicalRow): RowOrigin {
  return {
    digest: rowDigest(row),
    fields: Object.fromEntries(
      Object.entries(row.fields).map(([key, { event, sources }]) => [key, { event, sources }])
    ),
  };
}

function restoreUpdate(
  id: string,
  hint: TailHint,
  reader: TailReader,
  budget: number
): Entry | undefined {
  const reads = { remaining: budget };
  const event = reader.event(id, reads);
  const kind = event && reader.policy(event);
  if (
    !event ||
    event.id !== id ||
    (kind !== "update" && kind !== "edit") ||
    event.mutations.length !== hint.origins.length
  )
    return;
  const before: [string, LogicalRow][] = [];
  for (const [index, mutation] of event.mutations.entries()) {
    if (mutation.kind !== "update") return;
    const origin = hint.origins[index];
    const key = referenceKey(mutation.row);
    const current = reader.current(mutation.row);
    if (!origin || !current || current.deleted) return;
    const fields = { ...current.fields };
    let baseline: LogicalRow | undefined;
    for (const name of Object.keys(fields)) {
      const field = origin.fields?.[name];
      if (
        !field ||
        typeof field.event !== "string" ||
        (field.sources !== undefined && !Array.isArray(field.sources))
      )
        return;
      const { event: source, sources } = field;
      if (
        source === fields[name].event &&
        canonicalJson(sources ?? []) === canonicalJson(fields[name].sources ?? [])
      )
        continue;
      baseline ??= reader.baseline(mutation.row);
      if (baseline?.fields[name]?.event === source) {
        fields[name] = baseline.fields[name];
        continue;
      }
      const original = reader.event(source, reads);
      const write = original?.mutations.find(item => referenceKey(item.row) === key);
      if (!original || !write || write.kind === "delete" || !write.fields[name]) return;
      const { actor, sequence, clock } = original;
      fields[name] = {
        event: source,
        stamp: { actor, sequence, clock },
        value: write.fields[name],
        ...(sources ? { sources } : {}),
      };
    }
    const row = { ...current, fields };
    // 合并值、多来源字段、删除恢复或规则变化无法精确重建时不能猜测前值。
    if (rowDigest(row) !== origin.digest) return;
    before.push([key, row]);
  }
  const events = [event];
  const bytes = boundedSize({ events, before }, budget);
  if (bytes <= budget) return { event, events, before, firstClock: BigInt(event.clock), bytes };
}

export class PublicationTail {
  access = new Map<string, EventAccess>();
  readonly #entries = new Map<string, TailEntry>();
  #bytes = 0;
  #high = 0n;
  #fromReceipt = false;
  constructor(readonly limits: Required<EventWindowLimits>) {}
  snapshot() {
    return {
      entries: this.#entries,
      access: this.access,
      bytes: this.#bytes,
      high: this.#high,
      fromReceipt: this.#fromReceipt,
    };
  }
  static restore(
    limits: Required<EventWindowLimits>,
    snapshot: ReturnType<PublicationTail["snapshot"]>
  ) {
    const copy = new PublicationTail(limits);
    copy.access = new Map(snapshot.access);
    for (const [key, entry] of snapshot.entries) copy.#entries.set(key, entry);
    copy.#bytes = snapshot.bytes;
    copy.#high = snapshot.high;
    copy.#fromReceipt = snapshot.fromReceipt;
    return copy;
  }
  fork() {
    return PublicationTail.restore(this.limits, this.snapshot());
  }
  receipt(): string | undefined {
    if (!this.#entries.size) return;
    const hints: [string, RowOrigin[] | null][] = [];
    let budget = 128 * 1024;
    for (const [id, entry] of [...this.#entries].reverse()) {
      // 持久提示没有整组的边界，不能让它在重开后退化成单笔证明。
      if (entry && "before" in entry && entry.events.length !== 1) continue;
      if (entry && "before" in entry && entry.before.some(([, row]) => !row || row.deleted))
        continue;
      const origins = !entry
        ? null
        : "origins" in entry
          ? entry.origins
          : entry.before.flatMap(([, row]) => (row ? [rowOrigin(row)] : []));
      budget -= boundedSize([id, origins], budget) + 1;
      if (budget < 0) break;
      hints.push([id, origins]);
    }
    if (hints.length) return JSON.stringify([String(this.#high), hints.reverse()]);
  }
  // 只允许在宿主已核对完整映像及回执摘要后使用。实际撤回时再按需取原件。
  restoreReceipt(material: string) {
    try {
      const [high, hints]: [string, [string, RowOrigin[] | null][]] = JSON.parse(material);
      if (
        material.length > 128 * 1024 ||
        !Array.isArray(hints) ||
        hints.length > 1024 ||
        !/^\d+$/.test(high)
      )
        return;
      const entries = new Map<string, TailEntry>();
      let total = 0;
      for (const [id, origins] of hints) {
        if (typeof id !== "string" || entries.has(id)) return;
        const bytes =
          origins === null ? 0 : boundedSize([id, origins], this.limits.maxBytes - total);
        total += bytes;
        if (total > this.limits.maxBytes) return;
        if (origins !== null && (!Array.isArray(origins) || !origins.length)) return;
        entries.set(id, origins === null ? null : { origins, bytes });
      }
      this.#high = BigInt(high);
      this.#fromReceipt = true;
      this.#entries.clear();
      for (const [id, entry] of entries) this.#entries.set(id, entry);
      this.#bytes = total;
    } catch {
      // 可选的迟到依据损坏时仍走规范重放。
    }
  }
  remember(
    events: readonly ReplicaEvent[],
    before: ReadonlyMap<string, LogicalRow>,
    policy: LateEventPolicy
  ) {
    if (events.length > 1) events = [...events].sort(compareStamp);
    const event = events.at(-1);
    if (!event) return;
    const clock = BigInt(event.clock);
    if (clock < this.#high) {
      this.#entries.clear();
      this.#bytes = 0;
      return;
    }
    this.#high = clock;
    if (events.length > this.limits.maxTransactions) return;
    const kind = policy(event);
    const budget = this.limits.maxBytes;
    if (events.length === 1 && kind === "independent") this.#entries.set(event.id, null);
    else if (
      (events.length === 1 && kind === "update") ||
      (kind === "edit" && events.every(member => policy(member) === "edit"))
    ) {
      const keys = new Set<string>();
      for (const member of events)
        for (const mutation of member.mutations) {
          const key = referenceKey(mutation.row);
          if (mutation.kind !== "update" && mutation.kind !== "create") return;
          if (mutation.kind === "update" && !before.has(key) && !keys.has(key)) return;
          keys.add(key);
        }
      const rows = [...keys].map(key => [key, before.get(key) ?? null] as const);
      const bytes = boundedSize({ events, before: rows }, budget);
      if (bytes > budget) return;
      // 尾段可跨过本次规划，不能保留延迟读取原件的连接和缓存。
      const retained = events.map(member => ({ ...member }));
      this.#entries.set(event.id, {
        event: retained[retained.length - 1],
        events: retained,
        firstClock: BigInt(events[0]!.clock),
        before: rows,
        bytes,
      });
      this.#bytes += bytes;
    } else return;
    while (this.#entries.size > 1024 || this.#bytes > budget) {
      const oldest = this.#entries.keys().next().value;
      if (!oldest) break;
      this.#bytes -= this.#entries.get(oldest)?.bytes ?? 0;
      this.#entries.delete(oldest);
    }
  }
  // 单笔更新可以直接取回应用前值，持久提示仍须按原件重建并核对整行摘要。
  beforeUpdate(id: string, reader: TailReader, budget: number) {
    const entry = this.#entries.get(id);
    if (!entry) return;
    const update = "origins" in entry ? restoreUpdate(id, entry, reader, budget) : entry;
    if (update && update.events.length === 1 && update.bytes <= budget)
      return new Map(update.before);
  }
  select(
    db: Database.Database,
    pending: readonly ReplicaEvent[],
    cut: bigint,
    firstIndependent: bigint,
    reader: TailReader
  ):
    | EventWindowSelection
    | "late-proof-limit"
    | "late-proof-group"
    | "late-proof-origin"
    | "late-proof-order"
    | "late-proof-missing" {
    const tail = db
      .prepare(
        "SELECT e.id,e.lamport FROM replica_events e WHERE e.lamport>=? AND EXISTS(SELECT 1 FROM replica_applications a WHERE a.event_id=e.id AND a.status='applied') LIMIT 1025"
      )
      .all(cut) as { id: string; lamport: bigint }[];
    if (tail.length > 1024) return "late-proof-limit";
    const ids = new Set(tail.map(row => row.id));
    const grouped = db
      .prepare(`SELECT s.event_id FROM replica_publication_members m
      JOIN replica_publication_members s ON s.publication_id=m.publication_id
      WHERE m.event_id=? AND s.event_id<>m.event_id LIMIT 129`)
      .pluck();
    const covered = new Set<string>();
    const recoveryBudget = { remaining: this.limits.maxBytes };
    let length: Database.Statement | undefined;
    for (const row of tail) {
      const entry = this.#entries.get(row.id);
      if (entry && "events" in entry && entry.events.length > 1) {
        // 组前值只覆盖原清单。跨越切点、成员改变或前值重叠都必须重新裁决。
        const siblings = new Set(grouped.all(row.id) as string[]);
        if (siblings.size !== entry.events.length - 1) return "late-proof-group";
        for (const member of entry.events) {
          if (
            !ids.has(member.id) ||
            covered.has(member.id) ||
            (member.id !== row.id && (!siblings.has(member.id) || this.#entries.has(member.id)))
          )
            return "late-proof-group";
          covered.add(member.id);
        }
      }
    }
    for (const row of tail) {
      if (covered.has(row.id)) continue;
      const entry = this.#entries.get(row.id);
      if (grouped.get(row.id)) return "late-proof-group";
      if (entry == null && row.lamport >= firstIndependent) return "late-proof-order";
      // 丢失提示时只允许按原件重新证明独立性，普通更新没有前值仍完整重放。
      if (entry === undefined || (entry === null && this.#fromReceipt)) {
        length ??= db
          .prepare(`SELECT ${packetLengthSql("payload")} FROM replica_events WHERE id=?`)
          .pluck();
        const size = Number(length.get(row.id));
        if (!Number.isSafeInteger(size) || size <= 0 || size > recoveryBudget.remaining)
          return "late-proof-limit";
        const event = reader.event(row.id, recoveryBudget);
        if (
          !event ||
          event.id !== row.id ||
          BigInt(event.clock) !== row.lamport ||
          reader.policy(event) !== "independent"
        )
          return "late-proof-missing";
      }
    }
    const entries: Entry[] = [];
    let budget = this.limits.maxBytes;
    let remaining = this.limits.maxTransactions;
    for (const [id, entry] of this.#entries) {
      if (!entry || !ids.has(id)) continue;
      const update = "origins" in entry ? restoreUpdate(id, entry, reader, budget) : entry;
      if (!update) return "late-proof-origin";
      remaining -= update.events.length;
      if (remaining < 0 || update.bytes > budget) return "late-proof-limit";
      budget -= update.bytes;
      entries.push(update);
    }
    return selectEntries(entries, pending, cut - 1n, true);
  }
}

function selectEntries(
  entries: readonly Entry[],
  pending: readonly ReplicaEvent[],
  beforeClock: bigint,
  sparse: boolean
): EventWindowSelection {
  return {
    events: [...entries.flatMap(entry => entry.events), ...pending],
    beforeClock,
    sparse,
    previousRows: entries.flatMap(entry => entry.before.flatMap(([, row]) => (row ? [row] : []))),
    rewind(rows) {
      const state = new Map(rows.map(row => [referenceKey(row.ref), row]));
      for (const entry of [...entries].reverse())
        for (const [key, row] of entry.before) {
          if (row) state.set(key, row);
          else state.delete(key);
        }
      return [...state.values()];
    },
  };
}
