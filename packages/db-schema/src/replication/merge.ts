import type { MergeDecisions } from "./model";
import type {
  EventOutcome,
  LogicalRow,
  MergePlan,
  ReplicaCheckpoint,
  ReplicaEvent,
  ReplicaCodecs,
  ReplicaPublicationGroup,
  Stamp,
  ValidationIssue,
  VersionedField,
} from "./model";
import type { ReplicationProfile, ReplicationTable } from "./profile";
import { replicationTable } from "./profile";
import type { FieldValue, RowReference } from "./value";
import { canonicalJson, compareText, entityKey, referenceKey, valueReferences } from "./value";
import {
  withJsonValueReferences,
  withCodecValueReferences,
  orderedValueReferences,
} from "./structured";

export function compareStamp(left: Stamp, right: Stamp): number {
  const clock = BigInt(left.clock) - BigInt(right.clock);
  if (clock) return clock < 0n ? -1 : 1;
  return (
    compareText(left.actor, right.actor) ||
    (BigInt(left.sequence) < BigInt(right.sequence)
      ? -1
      : BigInt(left.sequence) > BigInt(right.sequence)
        ? 1
        : 0)
  );
}

export function normalizeUnorderedReferences(
  table: ReplicationTable,
  fields: Readonly<Record<string, FieldValue>>
): Record<string, FieldValue> {
  if (!table.unorderedReferences?.length) return fields;
  const result = { ...fields };
  for (const pair of table.unorderedReferences ?? []) {
    const ids = pair.map(column => table.fields.find(field => field.columns[0] === column)?.id);
    const values = ids.map(id => id && fields[id]);
    if (values.some(value => !value || value.kind !== "reference"))
      throw new Error("无向端点缺少稳定引用");
    const ordered = (values as FieldValue[]).sort((a, b) =>
      compareText(canonicalJson(a), canonicalJson(b))
    );
    if (canonicalJson(ordered[0]) === canonicalJson(ordered[1]))
      throw new Error("无向端点不能指向自身");
    ids.forEach((id, index) => {
      if (id) result[id] = ordered[index]!;
    });
  }
  return result;
}

export function naturalRowKey(
  table: ReplicationTable,
  fields: Readonly<Record<string, FieldValue>>
): string {
  if (table.identity === "allocated" && !table.slotKey) throw new Error("分配身份不能从数据推断");
  const normalized = normalizeUnorderedReferences(table, fields);
  for (const pair of table.unorderedReferences ?? [])
    for (const column of pair) {
      const id = table.fields.find(field => field.columns[0] === column)!.id;
      if (canonicalJson(normalized[id]) !== canonicalJson(fields[id]))
        throw new Error("无向端点顺序不规范");
    }
  return canonicalJson(
    table.keyFields.map(id => {
      const value = fields[id];
      if (!value || (value.kind === "values" && value.values.some(value => value.kind === "null")))
        throw new Error("自然键不完整");
      return [id, value];
    })
  );
}

export function rowValues(row: LogicalRow): Record<string, FieldValue> {
  return Object.fromEntries(Object.entries(row.fields).map(([id, field]) => [id, field.value]));
}

export function rowDependencies(row: LogicalRow): string[] {
  return [
    ...new Set([
      row.lifecycleEvent,
      ...Object.values(row.fields).flatMap(field => field.sources ?? [field.event]),
    ]),
  ].sort(compareText);
}

class MergeConflict extends Error {}

type AppliedObserver = (
  event: ReplicaEvent,
  before: ReadonlyMap<string, LogicalRow>,
  after: ReadonlyMap<string, LogicalRow>
) => void;
type AppliedUnitObserver = (
  events: readonly ReplicaEvent[],
  before: ReadonlyMap<string, LogicalRow>,
  after: ReadonlyMap<string, LogicalRow>
) => void;

// 同一轮规划只索引一次出生版本。候选可能被约束或整组回滚，命中后必须回到当前状态判断。
class BirthIndex {
  private keys?: Map<string, Set<string>>;
  add(ref: RowReference, key: string) {
    if (!this.keys) return;
    const entity = entityKey(ref);
    const versions = this.keys.get(entity);
    if (versions) versions.add(key);
    else this.keys.set(entity, new Set([key]));
  }
  versions(state: ReadonlyMap<string, LogicalRow>, ref: RowReference) {
    if (!this.keys) {
      this.keys = new Map();
      for (const [id, row] of state) this.add(row.ref, id);
    }
    return this.keys.get(entityKey(ref)) ?? [];
  }
}

function applyEvent(
  profile: ReplicationProfile,
  state: ReadonlyMap<string, LogicalRow>,
  event: ReplicaEvent,
  codecs: ReplicaCodecs,
  decisions?: MergeDecisions,
  births = new BirthIndex(),
  journal?: {
    state: Map<string, LogicalRow>;
    before: Map<string, LogicalRow>;
    touched: Set<string>;
    copyMerged: boolean;
  }
): Map<string, LogicalRow> {
  const next = journal?.state ?? new Map(state);
  const stamp: Stamp = { clock: event.clock, actor: event.actor, sequence: event.sequence };
  for (const mutation of event.mutations) {
    const key = referenceKey(mutation.row);
    const current = next.get(key);
    if (journal && !journal.touched.has(key)) {
      journal.touched.add(key);
      if (current) journal.before.set(key, current);
    }
    const table = replicationTable(profile, mutation.row.table);
    if (table.appendOnly) {
      if (mutation.kind !== "create") throw new MergeConflict("append-only-mutation");
      if (
        current &&
        (current.deleted || canonicalJson(rowValues(current)) !== canonicalJson(mutation.fields))
      )
        throw new MergeConflict("append-only-collision");
    }
    const keyed =
      table.identity !== "allocated" || Boolean(table.slotKey && mutation.row.birth === "keyed");
    if (mutation.kind === "delete") {
      if (!current) throw new MergeConflict("unknown-row");
      if (keyed && compareStamp(event, current.lifecycle) <= 0) continue;
      if (!current.deleted || compareStamp(event, current.lifecycle) > 0)
        next.set(key, { ...current, deleted: true, lifecycle: stamp, lifecycleEvent: event.id });
      continue;
    }
    if (mutation.kind === "update" && !current) throw new MergeConflict("unknown-row");
    if (mutation.kind === "restore") {
      if (!mutation.previous || !mutation.deletedBy) throw new MergeConflict("invalid-restore");
      const previous = next.get(referenceKey(mutation.previous));
      if (!previous?.deleted || previous.lifecycleEvent !== mutation.deletedBy)
        throw new MergeConflict("unobserved-delete");
    }
    if (!keyed && mutation.kind !== "update") {
      let previousBirth = false;
      for (const id of births.versions(next, mutation.row)) {
        const other = next.get(id);
        if (!other || other.ref.birth === mutation.row.birth) continue;
        if (!other.deleted) throw new MergeConflict("identity-collision");
        previousBirth = true;
      }
      if (mutation.kind === "create" && previousBirth) throw new MergeConflict("restore-required");
    }
    if (
      current?.deleted &&
      (!keyed || mutation.kind === "update" || compareStamp(event, current.lifecycle) <= 0)
    ) {
      if (decisions) decisions.deleteWins++;
      continue;
    }
    const fields: Record<string, VersionedField> = Object.assign(
      Object.create(null),
      current?.fields
    );
    for (const [id, value] of Object.entries(mutation.fields)) {
      const definition = table.fields.find(field => field.id === id),
        previous = fields[id];
      if (decisions && definition && definition.columns.length > 1) decisions.atomic++;
      if (definition?.codec) {
        if (decisions) decisions.codec++;
        const codec = codecs[definition.codec];
        if (codec?.diagnosticKind && decisions) decisions[codec.diagnosticKind]++;
        if (!codec) throw new MergeConflict(`unsupported-codec:${definition.codec}`);
        try {
          const merged = withCodecValueReferences(
            definition,
            withJsonValueReferences(
              definition,
              previous ? codec.merge(previous.value, value) : value,
              codecs
            ),
            codecs
          );
          if (definition.codecReferences) {
            const announced = new Set(
              orderedValueReferences([
                ...valueReferences(previous?.value ?? { kind: "values", values: [] }),
                ...valueReferences(value),
              ]).map(reference => canonicalJson(reference))
            );
            if (valueReferences(merged).some(reference => !announced.has(canonicalJson(reference))))
              throw new Error("存储类型引用清单遗漏完整状态依赖");
          }
          codec.toSql(merged);
          const sources = previous?.sources ?? (previous ? [previous.event] : []);
          const causal = sources.every(id => event.dependencies.includes(id));
          const newer = !previous || compareStamp(event, previous.stamp) > 0;
          fields[id] = {
            // 暂存会替换标量，不能改写编解码器冻结或跨次复用的结果。
            value:
              journal?.copyMerged && previous && merged.kind === "values"
                ? { ...merged, values: [...merged.values] }
                : merged,
            stamp: newer ? stamp : previous.stamp,
            event: newer ? event.id : previous.event,
            sources: causal ? [event.id] : [...new Set([...sources, event.id])].sort(compareText),
          };
        } catch {
          throw new MergeConflict(`invalid-codec:${definition.codec}`);
        }
      } else if (!previous || compareStamp(event, previous.stamp) > 0) {
        if (decisions) {
          decisions.lww++;
        }
        fields[id] = { value, stamp, event: event.id };
      }
    }
    const row: LogicalRow = {
      ref: mutation.row,
      deleted: false,
      lifecycle: current && mutation.kind === "update" ? current.lifecycle : stamp,
      lifecycleEvent: current && mutation.kind === "update" ? current.lifecycleEvent : event.id,
      fields,
    };
    if (table.fields.some(field => !Object.hasOwn(fields, field.id)))
      throw new MergeConflict("incomplete-row");
    if (table.slotKey) {
      const slot = fields[table.slotKey]?.value;
      if (
        slot?.kind !== "values" ||
        slot.values.length !== 1 ||
        !(slot.values[0]?.kind === "null" || slot.values[0]?.kind === "text")
      )
        throw new MergeConflict("invalid-slot-key");
      const present = slot.values[0]?.kind === "text";
      if (present !== keyed || (slot.values[0]?.kind === "text" && !slot.values[0].value))
        throw new MergeConflict("key-mutated");
    }
    if (keyed) {
      let natural: string;
      try {
        natural = naturalRowKey(table, rowValues(row));
      } catch {
        throw new MergeConflict("invalid-natural-key");
      }
      if (natural !== row.ref.key) throw new MergeConflict("key-mutated");
    }
    if (!current && table.identity === "allocated") births.add(row.ref, key);
    next.set(key, row);
  }
  const affected = new Set(
    event.mutations
      .filter(mutation => mutation.kind !== "delete")
      .map(mutation => referenceKey(mutation.row))
  );
  const removedTables = new Set(
    event.mutations
      .filter(mutation => mutation.kind === "delete")
      .map(mutation => mutation.row.table)
  );
  if (removedTables.size) {
    const referringTables = new Set(
      profile.tables
        .filter(table =>
          table.fields.some(field =>
            field.codecReferences?.some(
              reference => reference.required && removedTables.has(reference.targetTable)
            )
          )
        )
        .map(table => table.name)
    );
    if (referringTables.size)
      for (const row of next.values())
        if (referringTables.has(row.ref.table)) affected.add(referenceKey(row.ref));
  }
  for (const key of affected) {
    const row = next.get(key);
    if (!row) throw new MergeConflict("missing-codec-reference-owner");
    if (row.deleted) continue;
    const table = replicationTable(profile, row.ref.table);
    for (const field of table.fields)
      if (field.codecReferences) {
        for (const reference of valueReferences(
          row.fields[field.id]?.value ?? { kind: "values", values: [] }
        )) {
          const target = next.get(referenceKey(reference.target));
          if (reference.required && (!target || target.deleted))
            throw new MergeConflict("missing-codec-reference");
        }
      }
  }
  return next;
}

function sortedRows(state: ReadonlyMap<string, LogicalRow>): LogicalRow[] {
  return [...state.entries()]
    .sort(([left], [right]) => compareText(left, right))
    .map(([, row]) => row);
}

/** 本机 SQL 已验证约束；只更新同事务中的逻辑版本，接收规划仍在写锁外进行。 */
export function appendLocalReplicaEvent(
  profile: ReplicationProfile,
  rows: readonly LogicalRow[],
  event: ReplicaEvent,
  codecs: ReplicaCodecs = {}
): LogicalRow[] {
  return sortedRows(
    applyEvent(profile, new Map(rows.map(row => [referenceKey(row.ref), row])), event, codecs)
  );
}

/** 仅供定位行和依赖；合并及约束校验必须读取完整原件。 */
export type ReplicaReferenceInput = Pick<ReplicaEvent, "id" | "dependencies" | "mutations">;

function effectiveDependencies(
  event: ReplicaReferenceInput,
  baseline: ReadonlyMap<string, LogicalRow>,
  profile: ReplicationProfile
): string[] {
  const dependencies = new Set(event.dependencies);
  const reference = (ref: RowReference) => {
    if (ref.birth !== "keyed" && ref.birth !== event.id && !baseline.has(referenceKey(ref)))
      dependencies.add(ref.birth);
  };
  for (const mutation of event.mutations) {
    reference(mutation.row);
    if (mutation.kind !== "delete") {
      for (const [id, value] of Object.entries(mutation.fields))
        for (const item of valueReferences(value))
          if (
            item.required &&
            replicationTable(profile, mutation.row.table).fields.find(field => field.id === id)
              ?.reference?.required !== false
          )
            reference(item.target);
      if (mutation.kind === "restore" && mutation.previous && mutation.deletedBy) {
        reference(mutation.previous);
        dependencies.add(mutation.deletedBy);
      }
    }
  }
  return [...dependencies].sort(compareText);
}

type ValidateRows = (rows: readonly LogicalRow[]) => ValidationIssue | undefined;
interface UnitValidation {
  /** 只接续同一份冻结输入上完整校验过的连续发布单元。 */
  replay?: {
    resume?: { rows: readonly LogicalRow[]; units: readonly (readonly string[])[] };
    record(events: readonly ReplicaEvent[], rows: readonly LogicalRow[]): void;
  };
  baseline: ValidateRows;
  changes: ValidateRows;
  /** 仅在整组通过约束后暂存本轮的合并结果。 */
  stage?: (row: LogicalRow) => void;
  /** 只交付本组涉及行的前值，新建行在前值中不存在。 */
  accepted?(events: readonly ReplicaEvent[], before: ReadonlyMap<string, LogicalRow>): void;
}

// 全量校验器和逐事件观察者可持有快照，不能复用下一组的可变状态。
function snapshotUnits(
  profile: ReplicationProfile,
  baseline: ReadonlyMap<string, LogicalRow>,
  codecs: ReplicaCodecs,
  decisions: MergeDecisions,
  births: BirthIndex,
  validate: ValidateRows,
  onApplied?: AppliedObserver,
  onAppliedUnit?: AppliedUnitObserver
) {
  let state = baseline;
  return (events: readonly ReplicaEvent[]) => {
    let candidate = state;
    const steps: Parameters<AppliedObserver>[] = [];
    for (const event of events) {
      const after = applyEvent(profile, candidate, event, codecs, decisions, births);
      if (onApplied) steps.push([event, candidate, after]);
      candidate = after;
    }
    const issue = validate(sortedRows(candidate));
    if (issue) throw new MergeConflict(issue.code);
    for (const step of steps) onApplied?.(...step);
    onAppliedUnit?.(events, state, candidate);
    state = candidate;
    return state;
  };
}

// 依赖推导仍读取原检查点。候选只复制一次，冲突时撤销整个发布组，包括组内多次修改的同一行。
function incrementalUnits(
  profile: ReplicationProfile,
  baseline: ReadonlyMap<string, LogicalRow>,
  codecs: ReplicaCodecs,
  decisions: MergeDecisions,
  births: BirthIndex,
  validation: UnitValidation
) {
  const state = new Map(baseline);
  const journal = validation.replay;
  let recording = true;
  return (events: readonly ReplicaEvent[]) => {
    const before = new Map<string, LogicalRow>();
    const touched = new Set<string>();
    try {
      const unit = { state, before, touched, copyMerged: !!validation.stage };
      for (const event of events)
        applyEvent(profile, state, event, codecs, decisions, births, unit);
      const changes: LogicalRow[] = [];
      for (const key of [...touched].sort(compareText)) {
        const row = state.get(key);
        if (row && before.get(key) !== row) changes.push(row);
      }
      const issue = validation.changes(changes);
      if (issue) throw new MergeConflict(issue.code);
      if (validation.stage) for (const row of changes) validation.stage(row);
      if (recording) journal?.record(events, changes);
    } catch (error) {
      recording = false;
      for (const key of touched) {
        const row = before.get(key);
        if (row) state.set(key, row);
        else state.delete(key);
      }
      throw error;
    }
    validation.accepted?.(events, before);
    return state;
  };
}

/** 规范顺序基准规划；收到较早事件时重算，不能把到达顺序变成冲突裁判。 */
export function reconcileReplicaEvents(
  profile: ReplicationProfile,
  checkpoint: ReplicaCheckpoint,
  inputs: readonly ReplicaEvent[],
  validate: ValidateRows | UnitValidation,
  quarantined: readonly string[] = [],
  codecs: ReplicaCodecs = {},
  knownApplied: ReadonlySet<string> = new Set(),
  onApplied?: AppliedObserver,
  publicationGroups: readonly ReplicaPublicationGroup[] = [],
  deferredEvents: ReadonlyMap<string, readonly string[]> = new Map(),
  onAppliedUnit?: AppliedUnitObserver,
  references?: ReadonlyMap<ReplicaEvent, ReplicaReferenceInput>,
  hasPublications = publicationGroups.length > 0
): MergePlan {
  const decisions: MergeDecisions = { codec: 0, lww: 0, deleteWins: 0, atomic: 0, yjs: 0, chat: 0 };
  if (checkpoint.profile !== profile.hash) throw new Error("复制检查点 schema 不兼容");
  const baseline = new Map(checkpoint.rows.map(row => [referenceKey(row.ref), row]));
  if (baseline.size !== checkpoint.rows.length) throw new Error("复制检查点身份重复");
  if (typeof validate !== "function" && (onApplied || onAppliedUnit))
    throw new Error("增量校验不提供整组快照");
  const resumed = typeof validate !== "function" && validate.replay?.resume;
  const initial = resumed ? new Map(baseline) : baseline;
  if (resumed) for (const row of resumed.rows) initial.set(referenceKey(row.ref), row);
  const initialIssue =
    typeof validate === "function"
      ? validate(checkpoint.rows)
      : validate.baseline(resumed ? sortedRows(initial) : checkpoint.rows);
  if (initialIssue) throw new Error(`复制检查点约束无效: ${initialIssue.code}`);
  const events = new Map<string, ReplicaEvent>();
  const invalid = new Map(quarantined.map(id => [id, "equivocation"]));
  for (const event of inputs) {
    if (
      event.source !== checkpoint.source ||
      event.epoch !== checkpoint.epoch ||
      event.profile !== profile.hash
    )
      throw new Error("复制事件不属于当前检查点");
    const previous = events.get(event.id);
    if (previous && canonicalJson(previous) !== canonicalJson(event))
      invalid.set(event.id, "equivocation");
    events.set(event.id, event);
  }
  const actorEvents = [...events.values()]
    .filter(event => !invalid.has(event.id))
    .sort(
      (a, b) => compareText(a.actor, b.actor) || (BigInt(a.sequence) < BigInt(b.sequence) ? -1 : 1)
    );
  const actorClocks = new Map<string, bigint>();
  for (const event of actorEvents) {
    if ((actorClocks.get(event.actor) ?? -1n) >= BigInt(event.clock))
      invalid.set(event.id, "actor-clock-regressed");
    actorClocks.set(
      event.actor,
      BigInt(event.clock) > (actorClocks.get(event.actor) ?? -1n)
        ? BigInt(event.clock)
        : (actorClocks.get(event.actor) ?? 0n)
    );
  }
  const births = new BirthIndex();
  const apply =
    typeof validate === "function"
      ? snapshotUnits(
          profile,
          baseline,
          codecs,
          decisions,
          births,
          validate,
          onApplied,
          onAppliedUnit
        )
      : incrementalUnits(profile, initial, codecs, decisions, births, validate);
  let consumed = 0;
  const applyUnit = resumed
    ? (unit: readonly ReplicaEvent[]) => {
        const saved = resumed.units[consumed];
        if (!saved) return apply(unit);
        if (saved.length !== unit.length || unit.some((event, i) => saved[i] !== event.id))
          throw new Error("REPLICA_REPLAY_PREFIX_INVALID");
        consumed++;
        return initial;
      }
    : apply;
  const complete = (plan: MergePlan) => {
    if (resumed && consumed !== resumed.units.length)
      throw new Error("REPLICA_REPLAY_PREFIX_INVALID");
    return plan;
  };
  if (hasPublications || publicationGroups.length)
    return complete(
      reconcilePublications(
        profile,
        baseline,
        events,
        invalid,
        publicationGroups,
        applyUnit,
        knownApplied,
        deferredEvents,
        decisions,
        references
      )
    );
  const ordered = [...events.values()].filter(event => !invalid.has(event.id)).sort(compareStamp);
  const outcomes = new Map<string, EventOutcome>();
  for (const [event, reason] of invalid)
    outcomes.set(event, {
      event,
      status: "conflict",
      reason,
      conflictId: canonicalJson(["invalid", event, reason]),
    });
  let state: ReadonlyMap<string, LogicalRow> = baseline;
  for (const event of ordered) {
    const dependencies = effectiveDependencies(references?.get(event) ?? event, baseline, profile);
    if (
      dependencies.some(id => {
        const dependency = events.get(id);
        return !invalid.has(id) && dependency && BigInt(dependency.clock) >= BigInt(event.clock);
      })
    ) {
      outcomes.set(event.id, {
        event: event.id,
        status: "conflict",
        reason: "noncausal-dependency",
        conflictId: canonicalJson(["invalid", event.id, "noncausal-dependency"]),
      });
      continue;
    }
    const waiting = [
      ...new Set([
        ...dependencies.filter(
          id => outcomes.get(id)?.status !== "applied" && !knownApplied.has(id)
        ),
        ...(deferredEvents.get(event.id) ?? []),
      ]),
    ].sort(compareText);
    if (waiting.length) {
      outcomes.set(event.id, {
        event: event.id,
        status: "waiting",
        reason: "dependency",
        dependencies: waiting,
      });
      continue;
    }
    try {
      state = applyUnit([event]);
      outcomes.set(event.id, { event: event.id, status: "applied" });
    } catch (error) {
      if (!(error instanceof MergeConflict)) throw error;
      outcomes.set(event.id, {
        event: event.id,
        status: "conflict",
        reason: error.message,
        conflictId: canonicalJson(["constraint", event.id, error.message]),
      });
    }
  }
  return complete({
    decisions,
    rows: sortedRows(state),
    outcomes: [...outcomes.values()].sort((a, b) => compareText(a.event, b.event)),
  });
}

interface PublicationUnit {
  readonly group?: string;
  readonly disputed?: boolean;
  readonly events: readonly ReplicaEvent[];
  readonly members: ReadonlySet<string>;
  readonly missing: readonly string[];
}

function publicationUnits(
  events: ReadonlyMap<string, ReplicaEvent>,
  groups: readonly ReplicaPublicationGroup[],
  knownApplied: ReadonlySet<string>
): PublicationUnit[] {
  const grouped = new Set<string>();
  const units: PublicationUnit[] = [];
  const claims = new Map<string, ReplicaPublicationGroup>();
  for (const group of groups) {
    if (typeof group.id !== "string" || !group.id || !group.events.length)
      throw new Error("复制发布组身份无效");
    for (const member of group.events) {
      if (typeof member !== "string" || !member) throw new Error("复制发布成员身份无效");
    }
    if (new Set(group.events).size !== group.events.length) throw new Error("复制发布成员重复");
    const claim = { id: group.id, events: [...group.events].sort(compareText) };
    claims.set(canonicalJson(claim), claim);
  }
  const parents = new Map<string, string>(),
    owners = new Map<string, string>();
  const root = (key: string): string => {
    const path: string[] = [];
    let current = key;
    while (parents.has(current)) {
      path.push(current);
      const parent = parents.get(current);
      if (parent === undefined) throw new Error("复制发布关联缺失");
      current = parent;
    }
    for (const item of path) parents.set(item, current);
    return current;
  };
  for (const [key, claim] of claims) {
    for (const link of [`group:${claim.id}`, ...claim.events.map(id => `event:${id}`)]) {
      const owner = owners.get(link);
      if (owner === undefined) owners.set(link, key);
      else {
        const left = root(key),
          right = root(owner);
        if (left !== right) parents.set(left, right);
      }
    }
  }
  const components = new Map<string, ReplicaPublicationGroup[]>();
  for (const [key, claim] of claims) {
    const component = root(key);
    const values = components.get(component) ?? [];
    values.push(claim);
    components.set(component, values);
  }
  for (const component of components.values()) {
    const members = new Set(component.flatMap(group => group.events));
    for (const member of members) grouped.add(member);
    const present = [...members]
      .flatMap(id => {
        const event = events.get(id);
        return event ? [event] : [];
      })
      .sort(compareStamp);
    if (present.length)
      units.push({
        group:
          component.length === 1
            ? component[0]?.id
            : canonicalJson([...new Set(component.map(group => group.id))].sort(compareText)),
        disputed: component.length > 1,
        events: present,
        members,
        missing: [...members]
          .filter(id => !events.has(id) && !knownApplied.has(id))
          .sort(compareText),
      });
  }
  for (const event of events.values())
    if (!grouped.has(event.id))
      units.push({ events: [event], members: new Set([event.id]), missing: [] });
  return units.sort((left, right) => {
    const a = left.events.at(-1),
      b = right.events.at(-1);
    if (!a || !b) throw new Error("复制发布单元为空");
    return compareStamp(a, b);
  });
}

/** 发布清单先于成员可见；只有齐全的相关事务才共同通过最终约束。 */
function reconcilePublications(
  profile: ReplicationProfile,
  baseline: ReadonlyMap<string, LogicalRow>,
  events: ReadonlyMap<string, ReplicaEvent>,
  invalid: ReadonlyMap<string, string>,
  groups: readonly ReplicaPublicationGroup[],
  applyUnit: (events: readonly ReplicaEvent[]) => ReadonlyMap<string, LogicalRow>,
  knownApplied: ReadonlySet<string>,
  deferredEvents: ReadonlyMap<string, readonly string[]>,
  decisions: MergeDecisions,
  references?: ReadonlyMap<ReplicaEvent, ReplicaReferenceInput>
): MergePlan {
  let pending = publicationUnits(events, groups, knownApplied);
  const outcomes = new Map<string, EventOutcome>();
  let state: ReadonlyMap<string, LogicalRow> = baseline;
  const dependencies = new Map<string, readonly string[]>();
  for (const event of events.values())
    dependencies.set(
      event.id,
      effectiveDependencies(references?.get(event) ?? event, baseline, profile)
    );
  const conflict = (unit: PublicationUnit, reason: string) => {
    const conflictId = canonicalJson([
      unit.group ? "publication" : "constraint",
      unit.group ?? unit.events[0]?.id,
      reason,
    ]);
    for (const event of unit.events)
      outcomes.set(event.id, { event: event.id, status: "conflict", reason, conflictId });
  };
  const waitingFor = (unit: PublicationUnit) =>
    [
      ...new Set([
        ...unit.missing,
        ...unit.events.flatMap(event => deferredEvents.get(event.id) ?? []),
        ...unit.events
          .flatMap(event => dependencies.get(event.id) ?? [])
          .filter(
            id =>
              !unit.members.has(id) &&
              outcomes.get(id)?.status !== "applied" &&
              !knownApplied.has(id)
          ),
      ]),
    ].sort(compareText);
  let progressed = true,
    retrying = false,
    reordered = false;
  while (pending.length && progressed) {
    progressed = false;
    const deferred: PublicationUnit[] = [];
    for (const unit of pending) {
      if (unit.disputed) {
        conflict(unit, "publication-equivocation");
        progressed = true;
        continue;
      }
      const bad = unit.events.find(event => invalid.has(event.id));
      if (bad) {
        conflict(unit, invalid.get(bad.id) ?? "invalid-publication");
        progressed = true;
        continue;
      }
      const noncausal = unit.events.some(event =>
        (dependencies.get(event.id) ?? []).some(id => {
          const dependency = events.get(id);
          return !invalid.has(id) && dependency && BigInt(dependency.clock) >= BigInt(event.clock);
        })
      );
      if (noncausal) {
        conflict(unit, "noncausal-dependency");
        progressed = true;
        continue;
      }
      if (waitingFor(unit).length) {
        deferred.push(unit);
        continue;
      }
      try {
        state = applyUnit(unit.events);
        for (const event of unit.events)
          outcomes.set(event.id, { event: event.id, status: "applied" });
      } catch (error) {
        if (!(error instanceof MergeConflict)) throw error;
        conflict(unit, error.message);
      }
      progressed = true;
    }
    // 新增单元会排在首轮末尾，可能抢先占用此前在下一轮才通过的唯一键。
    if (retrying && progressed) reordered = true;
    retrying = true;
    pending = deferred;
  }
  for (const unit of pending) {
    // 裁决已稳定，同组回执共用一份只读缺口，避免成员数和缺片数相乘。
    const required = waitingFor(unit);
    for (const event of unit.events)
      outcomes.set(event.id, {
        event: event.id,
        status: "waiting",
        reason: "publication-dependency",
        dependencies: required,
      });
  }
  return {
    reordered,
    decisions,
    rows: sortedRows(state),
    outcomes: [...outcomes.values()].sort((a, b) => compareText(a.event, b.event)),
  };
}
