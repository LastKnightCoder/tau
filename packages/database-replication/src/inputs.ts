import { coveredEvent } from "./archive-boundary";
import { bytesHash } from "./objects";
import { affectedEvents, inspectionLimit } from "./affected-events";
import { replicaWork } from "./diagnostics";
import { boundedSize } from "./event-window";
import { replicaLogicalBytes } from "./large-field";
import { packetLengthSql, readPacket } from "./packet-storage";
import settledEvent from "@tau/db-schema/src/replication/replica-event-settled.sql?raw";
import { Buffer } from "./bytes";
import { createHash } from "./crypto";
import type Database from "better-sqlite3";
import { decodeReplicaEvent, valueReferences } from "@tau/db-schema/replication";
import type {
  ReplicaDecodeLimits,
  ReplicaEvent,
  ReplicaReferenceInput,
  EventOutcome,
  ReplicationProfile,
  RowReference,
} from "@tau/db-schema/replication";
import type { EventWindowSelection, PublicationTail, TailReader } from "./event-window";

// 重放仍需全部事件的顺序和身份。超额正文只保留原件见证，按需从同一资料库读回。
class ReplayBodies {
  private remaining = 8 * 1024 * 1024;
  // 给超额原件的依赖和行地址留出空间，避免扫描引用时反复解码大字段。
  private readonly reserved = 512 * 1024;
  private readonly bodies: { index: number; size: number; hash: string }[] = [];
  private last?: { id: string; hash: string; event: ReplicaEvent };
  private readonly payload: Database.Statement;
  constructor(
    private readonly db: Database.Database,
    private readonly decode: (bytes: Uint8Array) => ReplicaEvent,
    private readonly staged: boolean,
    private readonly stageEvent?: (event: ReplicaEvent) => (() => ReplicaEvent) | undefined
  ) {
    this.payload = db.prepare("SELECT payload FROM replica_events WHERE id=?").pluck();
  }
  retain(
    event: ReplicaEvent,
    bytes: Uint8Array,
    decoded: ReplicaEvent[],
    references: Map<ReplicaEvent, ReplicaReferenceInput>
  ): ReplicaEvent {
    const available = this.remaining - this.reserved;
    // 文件化回放只缓存依赖摘要。小包直接回读，不让大量小对象占满工作线程。
    const size = this.staged ? Infinity : boundedSize(event, available);
    // 避免历史开头的整篇快照耗尽后续小事务的驻留预算。
    if (size <= available && (size <= 64 * 1024 || this.remaining - size >= 4 * 1024 * 1024)) {
      this.remaining -= size;
      replicaWork(this.db).replayRetainedBytes += size;
      if (size >= 8 * 1024)
        this.bodies.push({ index: decoded.length, size, hash: bytesHash(bytes) });
      return event;
    }
    const deferred = this.deferred(event, bytesHash(bytes), this.stageEvent?.(event));
    if (this.staged && bytes.byteLength < 8192) return deferred;
    if (this.remaining > 0 || this.bodies.length) {
      const input = this.summary(event);
      const retained = boundedSize(input, Math.max(this.remaining, this.reserved));
      // 长历史的依赖可能耗尽预留空间。按需把前面的大正文换成摘要，避免后续每一遍扫描都回读原件。
      while (Number.isFinite(retained) && retained > this.remaining && this.bodies.length) {
        const body = this.bodies.pop();
        if (!body) break;
        const original = decoded[body.index];
        if (!original) throw new Error("REPLICA_PLAN_STALE");
        const summary = this.summary(original);
        const size = boundedSize(summary, body.size);
        if (size >= body.size) continue;
        const replacement = this.deferred(original, body.hash);
        references.set(replacement, summary);
        decoded[body.index] = replacement;
        this.remaining += body.size - size;
        replicaWork(this.db).replayRetainedBytes -= body.size - size;
      }
      if (retained <= this.remaining) {
        this.remaining -= retained;
        replicaWork(this.db).replayRetainedBytes += retained;
        references.set(deferred, input);
      }
    }
    return deferred;
  }
  private summary(event: ReplicaEvent): ReplicaReferenceInput {
    return {
      id: event.id,
      dependencies: event.dependencies,
      mutations: event.mutations.map(mutation => {
        if (mutation.kind === "delete") return mutation;
        const fields = Object.fromEntries(
          Object.entries(mutation.fields)
            .filter(([, value]) => valueReferences(value).length)
            .map(([key, value]) => [
              key,
              value.kind === "reference"
                ? value
                : { kind: "values" as const, values: [], references: value.references },
            ])
        );
        return { ...mutation, fields };
      }),
    };
  }
  private deferred(
    { protocol, actor, sequence, clock, source, epoch, profile, id }: ReplicaEvent,
    hash: string,
    restore?: () => ReplicaEvent
  ): ReplicaEvent {
    const header = { protocol, actor, sequence, clock, source, epoch, profile, id };
    const reload = () => {
      if (restore) return restore();
      const payload = this.payload.get(header.id) as Buffer | undefined;
      if (!payload) throw new Error("REPLICA_PLAN_STALE");
      const bytes = readPacket(this.db, payload);
      if (bytesHash(bytes) !== hash) throw new Error("REPLICA_PLAN_STALE");
      return this.decode(bytes);
    };
    const load = () => {
      if (this.last?.id === header.id && this.last.hash === hash) return this.last.event;
      replicaWork(this.db).replayReloads++;
      const event = reload();
      if (event.id !== header.id) throw new Error("REPLICA_PLAN_STALE");
      this.last = { id: header.id, hash, event };
      return event;
    };
    return {
      ...header,
      get dependencies() {
        return load().dependencies;
      },
      get mutations() {
        return load().mutations;
      },
    };
  }
}

interface StoredEvent {
  payload: Buffer;
  equivocated: bigint;
}

// 超过精确集合预算后使用布隆过滤器。命中只要求重算，碰撞不会放行等待事件。
class WaitingDependencies {
  private readonly ids = new Set<string>();
  private bytes = 0;
  private bits?: Uint8Array;
  private positions(id: string) {
    const hex = createHash("sha256").update(id).digest("hex");
    return [0, 6, 12].map(offset => Number.parseInt(hex.slice(offset, offset + 6), 16) >>> 1);
  }
  has(id: string) {
    const bits = this.bits;
    return bits ? this.positions(id).every(i => bits[i >>> 3] & (1 << (i & 7))) : this.ids.has(id);
  }
  add(id: string) {
    if (!this.bits) {
      if (this.ids.has(id)) return;
      this.bytes += 64 + 2 * id.length;
      if (this.bytes <= 1024 * 1024) {
        this.ids.add(id);
        return;
      }
      this.bits = new Uint8Array(1024 * 1024);
      for (const key of this.ids) this.add(key);
      this.ids.clear();
    }
    for (const i of this.positions(id)) this.bits[i >>> 3] |= 1 << (i & 7);
  }
}

export interface InputLedger {
  stamp: string;
  generation: number;
  waiting?: { dependencies: WaitingDependencies; publicationsOnly: boolean };
}

// 已生效的前缀不能因新原件改变排序。旧歧义只保留隔离结果，不能当作已应用依赖。
function stableConflicts(
  db: Database.Database,
  pending: readonly Pick<StoredEvent, "equivocated">[],
  retain: (id: string, recheckDeferred?: boolean) => boolean
) {
  if (
    pending.some(row => row.equivocated) ||
    db.prepare("SELECT 1 FROM replica_publication_disputes LIMIT 1").get()
  )
    return false;
  const conflicts = db
    .prepare(`SELECT a.event_id AS id, ${packetLengthSql("e.payload")} AS bytes,
      CASE WHEN e.equivocated=1 THEN json_extract(a.detail,'$.reason')='equivocation'
        ELSE (${settledEvent}) END AS settled
      FROM replica_applications a CROSS JOIN replica_events e ON e.id=a.event_id
      WHERE a.status='conflict' LIMIT 129`)
    .all() as { id: string; settled: bigint; bytes: bigint }[];
  return (
    conflicts.length > 0 &&
    conflicts.length <= 128 &&
    conflicts.reduce((bytes, row) => bytes + Number(row.bytes), 0) <= 8 * 1024 * 1024 &&
    conflicts.every(row => row.settled === 1n && retain(row.id, true))
  );
}

// 未物化的后继必须完整纳入重算，除非能证明新到前序本身仍被阻塞。
function waitingSuffix(
  db: Database.Database,
  pending: readonly ReplicaEvent[],
  decode: (bytes: Uint8Array) => ReplicaEvent | undefined,
  retain: (id: string, recheckDeferred?: boolean) => boolean,
  selected?: ReadonlyMap<string, ReplicaEvent>
) {
  if (
    pending.length > 128 ||
    db.prepare("SELECT 1 FROM replica_applications WHERE status='conflict' LIMIT 1").get() ||
    db.prepare("SELECT 1 FROM replica_publication_disputes LIMIT 1").get()
  )
    return;
  const waiting = db
    .prepare(`SELECT a.event_id AS id, a.detail, e.actor, e.sequence, e.lamport,
    ${packetLengthSql("e.payload")} AS bytes
    FROM replica_applications a CROSS JOIN replica_events e ON e.id=a.event_id
    WHERE a.status='waiting' LIMIT 129`)
    .all() as {
    id: string;
    detail: string;
    bytes: bigint;
    actor: string;
    sequence: bigint;
    lamport: bigint;
  }[];
  if (!waiting.length || waiting.length + pending.length > 128) return;
  let budget = 8 * 1024 * 1024;
  for (const row of waiting) {
    const receipt: EventOutcome = JSON.parse(row.detail);
    budget -= Number(row.bytes);
    if (
      budget < 0 ||
      row.bytes <= 0n ||
      receipt.event !== row.id ||
      (receipt.reason !== "dependency" && receipt.reason !== "publication-dependency") ||
      !receipt.dependencies?.length ||
      receipt.dependencies.some(id => !id.includes("#") || id.startsWith("local-preparation:")) ||
      !retain(row.id)
    )
      return;
  }
  // 新到的一段本身也缺前序时，旧后继的依赖仍未满足。跨组或反向依赖不能沿用该结论。
  if (!db.prepare("SELECT 1 FROM replica_publications LIMIT 1").get()) {
    const exists = db.prepare("SELECT 1 FROM replica_events WHERE id=?");
    const arriving = new Set(pending.map(event => event.id));
    if (
      pending.every(
        event =>
          waiting.every(
            row =>
              row.lamport > BigInt(event.clock) &&
              (row.actor !== event.actor || row.sequence > BigInt(event.sequence))
          ) && event.dependencies.some(id => arriving.has(id) || !exists.get(id))
      ) &&
      waiting.every(row => retain(row.id, true))
    )
      return { retry: [], blocked: new Set(waiting.map(row => row.id)) };
  }
  const payload = db.prepare("SELECT payload FROM replica_events WHERE id=?").pluck();
  const retry: ReplicaEvent[] = [];
  for (const row of waiting) {
    const event = selected?.get(row.id) ?? decode(readPacket(db, payload.get(row.id) as Buffer));
    if (!event) return;
    retry.push(event);
  }
  return { retry };
}

function waitingRemainsBlocked(
  db: Database.Database,
  pending: readonly ReplicaEvent[],
  retainWaiting: ((event: string) => boolean) | undefined,
  ledger?: InputLedger,
  conflictsVerified = false
): boolean {
  if (
    !retainWaiting ||
    (!conflictsVerified &&
      db.prepare("SELECT 1 FROM replica_applications WHERE status='conflict' LIMIT 1").get()) ||
    db.prepare("SELECT 1 FROM replica_publication_disputes LIMIT 1").get()
  )
    return false;
  const selected = new Set(pending.map(event => event.id));
  if (ledger?.waiting) {
    if (
      !ledger.waiting.publicationsOnly &&
      (!pending.length || db.prepare("SELECT 1 FROM replica_publications LIMIT 1").get())
    )
      return false;
    for (const id of selected) if (ledger.waiting.dependencies.has(id)) return false;
  } else {
    const waiting = db.prepare("SELECT detail FROM replica_applications WHERE status='waiting'");
    const applied = db.prepare(
      "SELECT 1 FROM replica_applications WHERE event_id=? AND status='applied'"
    );
    let found = false,
      publicationsOnly = true;
    const dependencies = ledger && new WaitingDependencies();
    for (const row of waiting.iterate() as Iterable<{ detail: string }>) {
      found = true;
      const outcome = JSON.parse(row.detail) as EventOutcome;
      if (publicationsOnly && outcome.reason !== "publication-dependency") {
        if (db.prepare("SELECT 1 FROM replica_publications LIMIT 1").get()) return false;
        publicationsOnly = false;
      }
      if (!pending.length && !publicationsOnly) return false;
      if (!retainWaiting(outcome.event)) return false;
      const required = outcome.dependencies;
      // 本机准备依赖必须实时重查，网络前提只在同一已证前缀内复用。
      if (
        !required?.length ||
        required.some(
          id => !id.includes("#") || id.startsWith("local-preparation:") || selected.has(id)
        ) ||
        required.every(id => applied.get(id))
      )
        return false;
      if (dependencies) for (const id of required) dependencies.add(id);
    }
    if (!found) return false;
    if (ledger && dependencies) ledger.waiting = { dependencies, publicationsOnly };
  }
  const ids = JSON.stringify([...selected]);
  // 新清单把既有等待成员纳入同一组时，旧回执与单元边界都需要重新规划。
  return !db
    .prepare(
      "SELECT 1 FROM replica_publication_members sibling CROSS JOIN replica_events e ON e.id=sibling.event_id WHERE sibling.publication_id IN (SELECT m.publication_id FROM json_each(?) j CROSS JOIN replica_publication_members m ON m.event_id=j.value) AND sibling.event_id NOT IN(SELECT value FROM json_each(?)) LIMIT 1"
    )
    .get(ids, ids);
}

function replayDependencies(
  decoded: readonly ReplicaEvent[],
  references?: ReadonlyMap<ReplicaEvent, ReplicaReferenceInput>
) {
  const dependencies = new Map<string, bigint>();
  let clock = 0n;
  const add = (id: string) => {
    if ((dependencies.get(id) ?? clock) >= clock) dependencies.set(id, clock);
  };
  const reference = (ref: RowReference) => {
    if (ref.birth !== "keyed") add(ref.birth);
  };
  for (const item of decoded) {
    clock = BigInt(item.clock);
    const event = references?.get(item) ?? item;
    for (const dependency of event.dependencies) add(dependency);
    for (const mutation of event.mutations) {
      reference(mutation.row);
      if (mutation.kind === "restore") {
        if (mutation.previous) reference(mutation.previous);
        if (mutation.deletedBy) add(mutation.deletedBy);
      }
      if (mutation.kind !== "delete")
        for (const field of Object.values(mutation.fields))
          for (const item of valueReferences(field)) reference(item.target);
    }
  }
  return dependencies;
}

/** 追加必须证明旧裁决不变，无法确定重算边界时读取全部原件。 */
export function readReplicaInputs(
  db: Database.Database,
  profile: ReplicationProfile,
  limits: ReplicaDecodeLimits,
  selectWindow?: (pending: readonly ReplicaEvent[]) => EventWindowSelection | undefined,
  forceFull = false,
  retainWaiting?: (event: string, recheckDeferred?: boolean) => boolean,
  decode: (bytes: Uint8Array, summaryOnly?: boolean) => ReplicaEvent = bytes =>
    decodeReplicaEvent(bytes, profile, limits),
  beforeFull?: (reason: string) => void,
  late?: TailReader & { tail: PublicationTail },
  ledger?: InputLedger,
  stableScopes = false,
  reload = decode,
  staged = false,
  afterClock?: bigint,
  archived?: Readonly<Record<string, string>>,
  stageEvent?: (event: ReplicaEvent) => (() => ReplicaEvent) | undefined
) {
  // 已决定完整重放时只读取一次全部原件，避免同时保有待接纳输入的第二份解码结果。
  const allEvents = (reason: string) => {
    beforeFull?.(reason);
    const bodies = new ReplayBodies(db, reload, staged, stageEvent);
    const references = new Map<ReplicaEvent, ReplicaReferenceInput>();
    const decoded: ReplicaEvent[] = [],
      quarantined: string[] = [];
    const records =
      afterClock === undefined
        ? db.prepare("SELECT payload,equivocated FROM replica_events").iterate()
        : db
            .prepare("SELECT payload,equivocated FROM replica_events WHERE lamport>?")
            .iterate(afterClock);
    for (const row of records as Iterable<StoredEvent>) {
      const bytes = readPacket(db, row.payload);
      const event = bodies.retain(decode(bytes, staged), bytes, decoded, references);
      decoded.push(event);
      if (row.equivocated) quarantined.push(event.id);
    }
    const knownApplied = new Set<string>();
    if (afterClock !== undefined || archived) {
      // 只携带尾段实际引用的已应用依赖，不在内存中展开整段旧历史。
      const prior = db.prepare("SELECT 1 FROM replica_events WHERE id=? AND lamport<=?");
      for (const id of replayDependencies(decoded, references).keys())
        if (
          (afterClock !== undefined && prior.get(id, afterClock)) ||
          (archived && coveredEvent(archived, id))
        )
          knownApplied.add(id);
    }
    return {
      decoded,
      references,
      quarantined,
      incremental: false,
      appendOnly: false,
      knownApplied,
      window: undefined,
    };
  };
  if (forceFull) return allEvents("forced-replay");
  // 迟到窗口先核对外置字段的实际大小，避免一次持有全部展开值才发现超额。
  let remaining = late?.tail.limits.maxBytes ?? Infinity;
  const readInput = (bytes: Uint8Array) => {
    if (Number.isFinite(remaining)) {
      remaining -= replicaLogicalBytes(db, bytes);
      if (remaining < 0) {
        // 严格追加无需撤回已应用历史，仍由宿主的交接预算决定安装方式。
        if (
          db
            .prepare(`SELECT 1 FROM replica_events WHERE id IN (
            SELECT event_id FROM replica_inbox WHERE status='received'
            UNION SELECT event_id FROM replica_applications WHERE status='waiting'
          ) AND lamport <= (SELECT e.lamport FROM replica_events e
            WHERE EXISTS (SELECT 1 FROM replica_applications a WHERE a.event_id=e.id AND a.status='applied')
            ORDER BY e.lamport DESC LIMIT 1) LIMIT 1`)
            .get()
        )
          return;
        remaining = Infinity;
      }
    }
    return decode(bytes);
  };
  const pending: Pick<StoredEvent, "equivocated">[] = [];
  let decoded: ReplicaEvent[] = [];
  const incoming = db.prepare(
    "SELECT payload,equivocated FROM replica_events WHERE id IN(SELECT event_id FROM replica_inbox WHERE status='received' AND event_id IS NOT NULL)"
  );
  for (const row of incoming.iterate() as Iterable<StoredEvent>) {
    const event = readInput(readPacket(db, row.payload));
    if (!event) return allEvents("late-budget");
    pending.push({ equivocated: row.equivocated });
    decoded.push(event);
  }
  let complete = true;
  if (!ledger) {
    const count = db.prepare("SELECT count(*) FROM replica_events").pluck().get() as bigint;
    const evaluated = db
      .prepare("SELECT count(*) FROM replica_applications")
      .pluck()
      .get() as bigint;
    complete = count === evaluated + BigInt(pending.length);
  }
  const uncontested = !db.prepare("SELECT 1 FROM replica_events WHERE equivocated=1 LIMIT 1").get();
  const settled =
    complete &&
    uncontested &&
    !db
      .prepare("SELECT 1 FROM replica_applications WHERE status IN('waiting','conflict') LIMIT 1")
      .get();
  const canRetain = complete && ledger && stableScopes && retainWaiting;
  const fixedConflicts =
    !settled &&
    canRetain &&
    (!uncontested || decoded.length > 0) &&
    stableConflicts(db, pending, canRetain) &&
    (!db.prepare("SELECT 1 FROM replica_applications WHERE status='waiting' LIMIT 1").get() ||
      waitingRemainsBlocked(db, decoded, id => canRetain(id, true), ledger, true));
  let incremental = complete && (uncontested || !!fixedConflicts);
  // 缺片等待尚未产生物化结果。补齐时若整段仍晚于已应用前缀，可连同等待者按原组重算。
  const retryTail =
    incremental &&
    !settled &&
    !fixedConflicts &&
    decoded.length > 0 &&
    retainWaiting &&
    !db.prepare("SELECT 1 FROM replica_applications WHERE status='conflict' LIMIT 1").get() &&
    !db.prepare("SELECT 1 FROM replica_publication_disputes LIMIT 1").get() &&
    db
      .prepare(`SELECT 1 FROM replica_publication_members sibling CROSS JOIN replica_applications a ON a.event_id=sibling.event_id
      WHERE sibling.publication_id IN (SELECT m.publication_id FROM replica_inbox i CROSS JOIN replica_publication_members m
      ON m.event_id=i.event_id WHERE i.status='received') AND a.status='waiting' LIMIT 1`)
      .get();
  if (retryTail) {
    const touched = new Set(decoded.map(event => event.id));
    const siblings = db
      .prepare(`SELECT event_id FROM replica_publication_members WHERE publication_id IN (
      SELECT m.publication_id FROM json_each(?) j CROSS JOIN replica_publication_members m ON m.event_id=j.value)`)
      .pluck();
    for (const id of siblings.iterate(JSON.stringify([...touched])) as Iterable<string>)
      touched.add(id);
    // 仅在未触及的组仍有独立缺口时，保留其等待回执。跨组依赖变化则合并重试。
    const waiting = db
      .prepare("SELECT detail FROM replica_applications WHERE status='waiting'")
      .pluck();
    const applied = db.prepare(
      "SELECT 1 FROM replica_applications WHERE event_id=? AND status='applied'"
    );
    const retry: string[] = [];
    let all = !ledger || !stableScopes;
    for (const detail of waiting.iterate() as Iterable<string>) {
      const outcome = JSON.parse(detail) as EventOutcome;
      if (outcome.reason !== "publication-dependency" || !retainWaiting(outcome.event))
        return allEvents("waiting-dependency");
      retry.push(outcome.event);
      const required = outcome.dependencies;
      // 新清单把原先独立等待的事件纳入一组时，旧回执没有证明该组边界。
      if (touched.has(outcome.event)) {
        if (!required?.some(id => touched.has(id))) return allEvents("waiting-dependency");
        continue;
      }
      if (all) continue;
      if (
        !required?.length ||
        required.some(
          id => !id.includes("#") || id.startsWith("local-preparation:") || touched.has(id)
        ) ||
        required.every(id => applied.get(id))
      )
        all = true;
    }
    const payload = db.prepare("SELECT payload FROM replica_events WHERE id=?").pluck();
    for (const id of retry)
      if (all || touched.has(id)) {
        const event = readInput(readPacket(db, payload.get(id) as Buffer));
        if (!event) return allEvents("late-budget");
        decoded.push(event);
      }
  }
  let highClock = 0n;
  function followsPrefix(appliedOnly: boolean) {
    const prefix = appliedOnly ? " AND a.status='applied'" : "";
    const clock =
      (db
        .prepare(
          `SELECT lamport FROM replica_events AS e WHERE EXISTS(SELECT 1 FROM replica_applications AS a WHERE a.event_id=e.id${prefix}) ORDER BY lamport DESC LIMIT 1`
        )
        .pluck()
        .get() as bigint | undefined) ?? 0n;
    highClock = clock;
    const sequence = db
      .prepare(
        `SELECT sequence FROM replica_events AS e WHERE actor=? AND EXISTS(SELECT 1 FROM replica_applications AS a WHERE a.event_id=e.id${prefix}) ORDER BY sequence DESC LIMIT 1`
      )
      .pluck();
    const high = new Map<string, bigint>();
    for (const event of decoded) {
      if (!high.has(event.actor))
        high.set(event.actor, (sequence.get(event.actor) as bigint | undefined) ?? 0n);
      if (BigInt(event.clock) <= clock || BigInt(event.sequence) <= (high.get(event.actor) ?? 0n))
        return false;
    }
    return true;
  }
  if (incremental && decoded.length) incremental = followsPrefix(!!retryTail);
  // 已裁决的冲突不产生新输入。仍有等待、改组或范围无法证明时，旧裁决不能直接复用。
  const unchangedConflicts =
    !settled &&
    !decoded.length &&
    ledger &&
    stableScopes &&
    retainWaiting &&
    !db
      .prepare(`SELECT 1 WHERE EXISTS(SELECT 1 FROM replica_applications WHERE status='waiting')
      OR EXISTS(SELECT 1 FROM replica_publication_disputes)`)
      .get();
  if (incremental && !settled && !retryTail && !unchangedConflicts && !fixedConflicts)
    incremental = waitingRemainsBlocked(
      db,
      decoded,
      retainWaiting,
      stableScopes ? ledger : undefined
    );
  let suffix: ReturnType<typeof waitingSuffix>;
  let window: EventWindowSelection | undefined;
  if (
    !incremental &&
    !settled &&
    !fixedConflicts &&
    uncontested &&
    canRetain &&
    decoded.length &&
    decoded.length <= 128
  ) {
    // 已应用的独立事务可能夹在等待链中。只有能同时覆盖全部等待者和已应用后缀才允许撤回。
    const incoming = retryTail ? decoded.slice(0, pending.length) : decoded;
    suffix = waitingSuffix(
      db,
      incoming,
      readInput,
      canRetain,
      retryTail ? new Map(decoded.map(event => [event.id, event])) : undefined
    );
    if (suffix && !retryTail) {
      decoded = [...incoming, ...suffix.retry];
      incremental = followsPrefix(true);
    }
    if (suffix && !incremental && !suffix.blocked) {
      const retry = retryTail ? [...incoming, ...suffix.retry] : decoded;
      window = selectWindow?.(retry);
    }
  }
  if (!incremental && settled) window = selectWindow?.(decoded);
  const selection =
    !incremental &&
    !window &&
    late &&
    retainWaiting &&
    (settled || retryTail || suffix?.retry.length)
      ? latePublication(db, decoded, highClock, late, settled && !!ledger)
      : undefined;
  if (selection === "waiting") incremental = true;
  else if (typeof selection === "string") return allEvents(selection);
  else if (selection) window = selection;
  if (!incremental && !window)
    return allEvents(
      !complete
        ? "incomplete-ledger"
        : !uncontested
          ? "equivocation"
          : !settled
            ? "waiting-dependency"
            : "outside-window"
    );
  if (window) decoded = [...window.events];
  const knownApplied = new Set<string>();
  if (incremental || window) {
    const selected = new Set(decoded.map(event => event.id));
    const dependencies = replayDependencies(decoded);
    // 普通追加只需确认原件存在并已应用。迟到窗口还须逐条核对时钟。
    const clocks = !!selection || (!!window && !window.sparse);
    const status = db.prepare(
      `SELECT a.event_id AS id${clocks ? ",e.lamport" : ""}
       FROM json_each(?) d CROSS JOIN replica_applications a ON a.event_id=d.value
       CROSS JOIN replica_events e ON e.id=a.event_id WHERE a.status='applied'`
    );
    const ids = [...dependencies.keys()].filter(id => !selected.has(id));
    if (archived) for (const id of ids) if (coveredEvent(archived, id)) knownApplied.add(id);
    if (suffix?.blocked && ids.some(id => suffix.blocked?.has(id)))
      return allEvents("dependency-clock");
    for (let offset = 0; offset < ids.length; offset += 256) {
      const rows = status.all(JSON.stringify(ids.slice(offset, offset + 256))) as {
        id: string;
        lamport: bigint;
      }[];
      for (const row of rows) {
        const dependentClock = dependencies.get(row.id);
        if (dependentClock === undefined || selected.has(row.id))
          throw new Error("复制依赖地址无效");
        if (selection && row.lamport >= dependentClock) return allEvents("dependency-clock");
        if (!window || window.sparse || row.lamport <= window.beforeClock) knownApplied.add(row.id);
      }
    }
  }
  const quarantined = pending.flatMap((row, index) =>
    row.equivocated && decoded[index] ? [decoded[index].id] : []
  );
  return {
    decoded,
    references: undefined,
    quarantined,
    incremental,
    appendOnly: incremental && !retryTail && !suffix,
    knownApplied,
    window,
  };
}

// 已结算前缀严格递增，整批逐条检查左右邻居即可发现插入造成的逆序。等待或失证时须检查更远的时钟。
export function actorClockConflict(db: Database.Database, verifiedPrefix: boolean) {
  if (verifiedPrefix) {
    const query = db.prepare(`SELECT 1 WHERE
      (SELECT lamport FROM replica_events WHERE actor=? AND sequence<? ORDER BY sequence DESC LIMIT 1)>=?
      OR (SELECT lamport FROM replica_events WHERE actor=? AND sequence>? ORDER BY sequence LIMIT 1)<=?`);
    return (actor: string, sequence: bigint, clock: bigint) =>
      !!query.get(actor, sequence, clock, actor, sequence, clock);
  }
  const query = db.prepare(`SELECT 1 FROM replica_events WHERE actor=? AND
    ((sequence<? AND lamport>=?) OR (sequence>? AND lamport<=?)) LIMIT 1`);
  return (actor: string, sequence: bigint, clock: bigint) =>
    !!query.get(actor, sequence, clock, sequence, clock);
}

// 迟到的成员仍须符合来源的前后时钟。发布组按最后一个成员参与排序。
function latePublication(
  db: Database.Database,
  pending: readonly ReplicaEvent[],
  high: bigint,
  reader: TailReader & { tail: PublicationTail },
  verifiedPrefix: boolean
) {
  let bytes = reader.tail.limits.maxBytes;
  let addresses = inspectionLimit(bytes);
  if (!pending.length || pending.length > addresses) return "late-budget";
  if (db.prepare("SELECT 1 FROM replica_publication_disputes LIMIT 1").get())
    return "publication-disputed";
  const invalid = actorClockConflict(db, verifiedPrefix);
  const byId = new Map<string, ReplicaEvent>();
  for (const event of pending) {
    bytes -= boundedSize(event, bytes);
    if (bytes < 0) return "late-budget";
    if (invalid(event.actor, BigInt(event.sequence), BigInt(event.clock))) return "actor-clock";
    byId.set(event.id, event);
  }
  const members =
    db.prepare(`SELECT sibling.event_id id,e.lamport FROM replica_publication_members m
    JOIN replica_publication_members sibling ON sibling.publication_id=m.publication_id
    LEFT JOIN replica_events e ON e.id=sibling.event_id WHERE m.event_id=? LIMIT ?`);
  let cut = high + 1n,
    firstIndependent = high + 1n;
  const missing = new Set<string>();
  let outsidePolicy = false;
  // 一个清单只读一次。缺片也占地址预算，不能从已收到的成员数推断整组大小。
  for (const event of pending) {
    if (!byId.has(event.id)) continue;
    const group = members.all(event.id, addresses + 1) as { id: string; lamport: bigint | null }[];
    addresses -= Math.max(1, group.length);
    if (addresses < 0) return "late-budget";
    const unit: ReplicaEvent[] = [];
    let rank = BigInt(event.clock);
    for (const member of group) {
      if (member.lamport === null) continue;
      const item = byId.get(member.id);
      if (!item) return "late-group";
      unit.push(item);
      byId.delete(member.id);
      if (member.lamport > rank) rank = member.lamport;
    }
    if (!group.length) unit.push(event);
    if (unit.length < group.length) {
      // 每份等待回执都含整组缺口，成员地址总数无法独自限制结果大小。
      const required = new Set(
        group.filter(member => member.lamport === null).map(member => member.id)
      );
      const memberIds = new Set(group.map(member => member.id));
      for (const dependency of replayDependencies(unit).keys())
        if (!memberIds.has(dependency)) required.add(dependency);
      bytes -= unit.length * boundedSize([...required], bytes);
      if (bytes < 0) return "late-budget";
      for (const item of unit) missing.add(item.id);
      continue;
    }
    if (rank > high) continue;
    for (const item of unit) {
      const kind = reader.policy(item);
      if (kind === "independent" && unit.length === 1) {
        if (rank < firstIndependent) firstIndependent = rank;
      } else if (kind !== "update" && kind !== "edit") outsidePolicy = true;
    }
    if (rank < cut) cut = rank;
  }
  if (missing.size === pending.length) return "waiting";
  const selection = missing.size
    ? "late-group"
    : outsidePolicy
      ? "late-policy"
      : reader.tail.select(db, pending, cut, firstIndependent, reader);
  if (typeof selection !== "string") return selection;
  return affectedEvents(db, pending, missing, reader) ?? selection;
}
