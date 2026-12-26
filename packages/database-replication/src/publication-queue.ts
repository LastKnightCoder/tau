import {
  publicationSchedule,
  waitingForPublication,
  type PublicationComponent,
  atomicPart,
  directedLinks,
} from "./publication-schedule";
import {
  ReplicaDiagnostics,
  replicaDiagnosticId,
  type ReplicaDiagnosticDetail,
} from "./diagnostics";
import { createHash } from "./crypto";
import type Database from "better-sqlite3";
import {
  canonicalJson,
  referenceKey,
  valueReferences,
  readReplicaCheckpointIdentity,
  replicationTable,
  type LogicalRow,
  type Mutation,
  type ReplicaEvent,
  type ReplicaPublicationGroup,
  type RowReference,
  type ReplicationProfile,
  type SqlValue,
} from "@tau/db-schema/replication";
import type { LocalRows } from "./local-rows";
import { ReplicaRows } from "./rows";

const references = Symbol("publicationReferences");
type ReadRow = ((ref: RowReference) => LogicalRow | undefined) & {
  [references]?: PublicationReferences;
};

/** 同一写入水位只记直接引用，不保留历史正文。每次从原事件重新求完整闭包。 */
export class PublicationReferences {
  private readonly links = new Map<string, { targets: readonly RowReference[]; size: number }>();
  private remaining = 512 * 1024;

  targets(ref: RowReference, read: ReadRow) {
    const key = referenceKey(ref);
    const cached = this.links.get(key);
    if (cached) return cached.targets;
    const row = read(ref);
    if (!row) return [];
    const targets = Object.values(row.fields).flatMap(field =>
      valueReferences(field.value).map(value => value.target)
    );
    if (this.remaining > 0 && this.links.size < 2048) {
      const size =
        key.length + targets.reduce((sum, target) => sum + referenceKey(target).length, 0);
      if (this.remaining >= size) {
        this.remaining -= size;
        this.links.set(key, { targets, size });
      }
    }
    return targets;
  }
  changed(event: ReplicaEvent) {
    for (const mutation of event.mutations) {
      const key = referenceKey(mutation.row);
      const cached = this.links.get(key);
      if (cached) {
        this.remaining += cached.size;
        this.links.delete(key);
      }
    }
  }
}

export interface CapturedPublication {
  readonly eventId: string;
  readonly metadataOnly: boolean;
  readonly scopeCount: number;
}

export interface ReplicaPublicationPolicy {
  /** 仅限不改变正文、分块材料或其持有关系的字段组。仍记录因果依赖。 */
  metadataOnly?(table: string, kind: Mutation["kind"], fields: readonly string[]): boolean;
  /** 本机准备依赖；未声明时保守重放发布状态。 */
  readonly localInputs?: readonly string[];
  assertBaselineReady?(snapshot?: LocalRows): void;
  scopes(
    event: ReplicaEvent,
    current: (ref: RowReference) => LogicalRow | undefined
  ): readonly string[];
  /** 只有最外层事务开始前读取的写入计数才可证明未混入尚能回滚的值。 */
  ready(scope: string, committedChanges?: bigint): boolean;
  diagnosticScope?(
    scope: string
  ): Pick<ReplicaDiagnosticDetail, "table" | "rowHash" | "documentHash" | "reason" | "step">;
  /** 仅对当前读取事务有效。未提供整体证明时逐个范围核验。 */
  allReceivable?(): boolean;
  receivable?(scope: string): boolean;
}

export function publicationSnapshot(db: Database.Database, committedChanges?: bigint) {
  if (!db.inTransaction || (!db.readonly && committedChanges === undefined)) return;
  const count = db.prepare("SELECT total_changes()").safeIntegers(true).pluck().get();
  if (!db.readonly && count !== committedChanges) return;
  return [
    count,
    ...["main.data_version", "main.schema_version", "temp.schema_version"].map(pragma =>
      db.pragma(pragma, { simple: true })
    ),
  ].join(":");
}

export function metadataEvent(policy: ReplicaPublicationPolicy, event: ReplicaEvent): boolean {
  return (
    !!policy.metadataOnly &&
    event.mutations.length > 0 &&
    event.mutations.every(
      mutation =>
        mutation.kind !== "delete" &&
        policy.metadataOnly?.(mutation.row.table, mutation.kind, Object.keys(mutation.fields))
    )
  );
}

/** 引用由复制声明归一化，新业务只需沿用同一种存储引用。 */
export function referencedPublicationScopes(
  event: ReplicaEvent,
  current: ReadRow,
  table: string
): string[] {
  const queue = event.mutations.map(mutation => mutation.row),
    seen = new Set<string>(),
    scopes = new Set<string>();
  for (const mutation of event.mutations)
    if (mutation.kind !== "delete")
      for (const value of Object.values(mutation.fields))
        for (const reference of valueReferences(value)) queue.push(reference.target);
  for (let at = 0; at < queue.length; at++) {
    const ref = queue[at];
    if (!ref) continue;
    const key = referenceKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    if (ref.table === table) {
      scopes.add(key);
      continue;
    }
    const index = current[references];
    if (index) {
      for (const target of index.targets(ref, current)) queue.push(target);
    } else {
      const row = current(ref);
      if (row)
        for (const field of Object.values(row.fields))
          for (const reference of valueReferences(field.value)) queue.push(reference.target);
    }
  }
  return [...scopes].sort();
}

/** 在已核验物化事实的发布事务中，确认字段贡献均已接收或封存，不把初始基线当发布凭据。 */
export function isReplicaFieldPublished(
  db: Database.Database,
  profile: ReplicationProfile,
  table: string,
  key: readonly SqlValue[],
  column: string
): boolean {
  if (!db.inTransaction) throw new Error("字段发布依据必须在同一事务快照中读取");
  const field = replicationTable(profile, table).fields.find(field =>
    field.columns.includes(column)
  );
  if (!field) throw new Error("发布依据字段未纳入复制");
  const rows = new ReplicaRows(db, profile),
    binding = rows.binding(table, key),
    row = binding && rows.current(binding.ref),
    value = row && !row.deleted ? row.fields[field.id] : undefined;
  if (!value) return false;
  const state = db
    .prepare(
      "SELECT actor_id,source_id,epoch,profile_hash,checkpoint FROM replica_state WHERE id='main'"
    )
    .get() as
    | {
        actor_id: string;
        source_id: string;
        epoch: string;
        profile_hash: string;
        checkpoint: Uint8Array;
      }
    | undefined;
  if (!state) return false;
  const checkpoint = readReplicaCheckpointIdentity(state.checkpoint);
  if (
    state.profile_hash !== profile.hash ||
    checkpoint.source !== state.source_id ||
    checkpoint.epoch !== state.epoch
  )
    throw new Error("字段发布依据与当前复制身份不符");
  const events = [...new Set([value.event, ...(value.sources ?? [])])].filter(
    id => id !== checkpoint.id
  );
  if (!events.length) return false;
  // 已封组时仍核对原件和应用状态，只有未封组的来源需要读取原件所在页判定作者。
  const blocked = db.prepare(`
    SELECT 1 FROM json_each(?) d WHERE
      EXISTS(SELECT 1 FROM replica_publication_pending p WHERE p.event_id=d.value)
      OR NOT EXISTS(SELECT 1 FROM replica_applications a WHERE a.event_id=d.value AND a.status='applied')
      OR NOT EXISTS(SELECT 1 FROM replica_events e WHERE e.id=d.value)
      OR (NOT EXISTS(SELECT 1 FROM replica_publication_members m WHERE m.event_id=d.value)
        AND EXISTS(SELECT 1 FROM replica_events e WHERE e.id=d.value AND e.actor=?))
    LIMIT 1`);
  for (let offset = 0; offset < events.length; offset += 256)
    if (blocked.get(JSON.stringify(events.slice(offset, offset + 256)), state.actor_id))
      return false;
  return true;
}

export interface PublicationFlushResult {
  readonly pending: boolean;
  readonly sealed: readonly string[];
  readonly waiting: readonly string[];
  readonly failed: readonly { event: string; error: string }[];
  readonly hasMore: boolean;
}

export interface PublicationPlan {
  readonly after: string;
  readonly ready: readonly ReplicaPublicationGroup[];
  readonly waiting: string[];
  readonly failed: { event: string; error: string; members: string[] }[];
  readonly checkedScopes: number;
}

/** 等待、依赖和范围与原事件同事务保存；内存仅保留公平轮询位置。 */
export class ReplicaPublicationQueue {
  private after = "";
  constructor(
    private readonly db: Database.Database,
    private readonly policy: ReplicaPublicationPolicy,
    private readonly seal: (
      group: ReplicaPublicationGroup,
      freshEvent?: CapturedPublication
    ) => void,
    private readonly diagnostics?: ReplicaDiagnostics
  ) {}

  capture(
    event: ReplicaEvent,
    current: (ref: RowReference) => LogicalRow | undefined,
    index = new PublicationReferences(),
    previousPart?: string
  ) {
    if (!this.db.inTransaction) throw new Error("待发布事件必须与业务修改同事务保存");
    // 更新使用前值，新增使用本次写入值，下一笔读取不得继承本次事件的旧边。
    index.changed(event);
    const read = Object.assign((ref: RowReference) => current(ref), { [references]: index });
    const metadata = metadataEvent(this.policy, event);
    const scopes = metadata ? [] : [...new Set(this.policy.scopes(event, read))];
    index.changed(event);
    if (
      scopes.some(
        scope => typeof scope !== "string" || !scope || scope.length > 16384 || scope.includes("\0")
      )
    )
      throw new Error("复制准备范围无效");
    this.db.prepare("INSERT INTO replica_publication_pending(event_id) VALUES(?)").run(event.id);
    const insert = this.db.prepare(
      "INSERT INTO replica_publication_links(event_id,kind,link_key) VALUES(?,?,?)"
    );
    for (const scope of scopes) insert.run(event.id, "scope", scope);
    insert.run(event.id, "dependency", directedLinks);
    if (previousPart) insert.run(event.id, "dependency", atomicPart + previousPart);
    const links = event.dependencies;
    if (links.length) {
      const dependencies = this.db.prepare(
        "INSERT INTO replica_publication_links(event_id,kind,link_key) SELECT ?,'dependency',value FROM json_each(?)"
      );
      for (let offset = 0; offset < links.length; offset += 256)
        dependencies.run(event.id, JSON.stringify(links.slice(offset, offset + 256)));
    }
    return { eventId: event.id, metadataOnly: metadata, scopeCount: scopes.length };
  }

  get cursor() {
    return this.after;
  }

  prepare(
    limit: number,
    after: string,
    freshEvent?: CapturedPublication,
    foreground?: "bounded" | "metadata",
    committedChanges?: bigint
  ): PublicationPlan {
    if (!this.db.inTransaction) throw new Error("复制发布检查需要一致快照");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64)
      throw new Error("复制封存批次超过预算");
    const budget = foreground && { members: 64, links: 256, bytes: 256 * 1024 };
    const page = freshEvent
      ? [{ event_id: freshEvent.eventId }]
      : (this.db
          .prepare(
            "SELECT event_id FROM replica_publication_pending WHERE event_id>? ORDER BY event_id LIMIT ?"
          )
          .all(after, limit + 1) as { event_id: string }[]);
    const ready: ReplicaPublicationGroup[] = [],
      waiting: string[] = [],
      failed: PublicationPlan["failed"] = [],
      seen = new Set<string>(),
      preparing = new Set<string>();
    let checkedScopes = 0;
    let resume = !freshEvent && page.length > limit ? page[limit - 1].event_id : "";
    const check = (component: PublicationComponent, seed: string) => {
      for (const member of component.members) seen.add(member);
      if (!component.members.length) return;
      if (
        component.predecessors.some(id => !preparing.has(id)) ||
        (foreground === "metadata" && component.scopes.length)
      ) {
        for (const id of component.members) waiting.push(id);
        return;
      }
      try {
        const blocked = component.scopes.find(scope => {
          checkedScopes++;
          return !this.policy.ready(scope, committedChanges);
        });
        if (blocked !== undefined) {
          for (const id of component.members) waiting.push(id);
          let scopeDetail: ReplicaDiagnosticDetail = {};
          try {
            scopeDetail = this.policy.diagnosticScope?.(blocked) ?? {};
          } catch {
            /* 诊断不能改变封存结果。 */
          }
          this.diagnostics?.changed("capture", "publication", {
            eventHash: replicaDiagnosticId(seed),
            scopeHash: replicaDiagnosticId(blocked),
            reason: "scope",
            ...scopeDetail,
            pending: component.members.length,
          });
          return;
        }
        const group: ReplicaPublicationGroup = {
          id: `publication:${createHash("sha256").update(canonicalJson(component.members)).digest("hex")}`,
          events: component.members,
        };
        ready.push(group);
        for (const member of component.members) preparing.add(member);
      } catch (error) {
        failed.push({
          event: seed,
          error: error instanceof Error ? error.message : String(error),
          members: component.members,
        });
      }
    };
    for (const seed of page.slice(0, limit)) {
      if (seen.has(seed.event_id)) continue;
      const components =
        foreground === "metadata" && freshEvent?.scopeCount
          ? undefined
          : publicationSchedule(this.db, seed.event_id, seen, budget);
      if (!components) {
        waiting.push(seed.event_id);
        if (!freshEvent && seed !== page.at(-1)) resume = seed.event_id;
        break;
      }
      for (const component of components) check(component, component.members[0]);
    }
    return {
      after: resume,
      ready,
      waiting,
      failed,
      checkedScopes,
    };
  }

  flush(limit = 16, freshEvent?: CapturedPublication, foreground?: "bounded" | "metadata") {
    return this.install(this.prepare(limit, this.after, freshEvent, foreground), freshEvent);
  }

  install(plan: PublicationPlan, freshEvent?: CapturedPublication) {
    if (!this.db.inTransaction) throw new Error("复制发布封存必须在原事务中执行");
    const sealed: string[] = [],
      waiting = [...plan.waiting],
      failed: { event: string; error: string }[] = [];
    const recordFailure = (event: string, error: string, members: readonly string[]) => {
      this.db
        .prepare(
          "UPDATE replica_publication_pending SET detail=? WHERE event_id IN (SELECT value FROM json_each(?)) AND detail IS NOT ?"
        )
        .run(error, JSON.stringify(members), error);
      failed.push({ event, error });
    };
    for (const item of plan.failed) recordFailure(item.event, item.error, item.members);
    for (const group of plan.ready) {
      try {
        if (waitingForPublication(this.db, group.events)) {
          for (const id of group.events) waiting.push(id);
          continue;
        }
        this.db.transaction(() => {
          this.seal(group, freshEvent);
          this.db
            .prepare(
              "DELETE FROM replica_publication_pending WHERE event_id IN (SELECT event_id FROM replica_publication_members WHERE publication_id=?)"
            )
            .run(group.id);
        })();
        sealed.push(group.id);
      } catch (error) {
        recordFailure(
          group.events[0],
          error instanceof Error ? error.message : String(error),
          group.events
        );
      }
    }
    if (!freshEvent) this.after = plan.after;
    const pending = Boolean(
      this.db.prepare("SELECT 1 FROM replica_publication_pending LIMIT 1").get()
    );
    return {
      sealed,
      waiting,
      failed,
      hasMore: !!plan.after,
      pending,
      checkedScopes: plan.checkedScopes,
    };
  }
}
