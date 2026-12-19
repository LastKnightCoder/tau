import type Database from "better-sqlite3";
import {
  canonicalJson,
  readReference,
  referenceKey,
  valueReferences,
  type ReplicationField,
  type FieldValue,
  type ReplicaCodecs,
  type RowReference,
  type TablePolicy,
} from "@tau/db-schema/replication";
import type { ReplicaStore } from "./store";
import { quoteIdentifier } from "./catalog";
import { bytesHash } from "./objects";
import { readReplicaAppliedHorizon } from "./applied-horizon";
import { Buffer } from "./bytes";

export interface ReplicaLocalRoots {
  readonly complete: boolean;
  readonly roots: Iterable<RowReference>;
}
export interface ReplicaRootContributor {
  read(database: Database.Database): ReplicaLocalRoots;
  recoveryResources?(
    database: Database.Database,
    table: string,
    source: string
  ): Iterable<RowReference> | undefined;
  contains?(database: Database.Database, root: RowReference): boolean;
  facts?(
    database: Database.Database,
    handler: string
  ): { readonly complete: boolean; readonly identities: Iterable<string> };
}
export type ReplicaRootBlocker =
  | "pending-input"
  | "unknown-state"
  | "opaque-material"
  | "local-roots-unconfirmed"
  | "missing-target"
  | "inspection-failed"
  | "source-changed";
export interface ReplicaRetentionRoots {
  readonly source: string;
  readonly epoch: string;
  readonly actor: string;
  readonly profile: string;
  readonly revision: string;
  readonly target: string;
  readonly roots: readonly RowReference[];
  readonly digest: string;
  readonly complete: boolean;
  readonly blockers: readonly ReplicaRootBlocker[];
}

export function replicaFieldReferencesTarget(field: ReplicationField, target: string): boolean {
  return Boolean(
    field.reference?.table === target ||
    Object.values(field.reference?.variants ?? {}).includes(target) ||
    field.jsonReferences?.some(
      reference =>
        reference.targetTable === target || Object.values(reference.variants ?? {}).includes(target)
    ) ||
    field.codecReferences?.some(reference => reference.targetTable === target)
  );
}

export function supplementalResourceRoots(
  codecs: ReplicaCodecs,
  field: ReplicationField,
  value: FieldValue
): readonly RowReference[] | null {
  if (!field.codec || !field.codecReferences?.some(ref => ref.targetTable === "resource_blobs"))
    return [];
  const read = codecs[field.codec]?.supplementalResources;
  return read ? read(value) : [];
}

/** 只消费公开类型化引用；本机材料须显式证明完整，未知或不透明材料不授予删除资格。 */
export function readReplicaRetentionRoots(input: {
  readonly store: Pick<
    ReplicaStore,
    | "driver"
    | "profile"
    | "codecs"
    | "configuration"
    | "logicalRowPages"
    | "logicalRow"
    | "backlog"
    | "replayRetentionReferences"
  >;
  readonly target: string;
  readonly policies: Readonly<Record<string, TablePolicy>>;
  readonly local?: ReplicaRootContributor;
  readonly ignoreReferencesFrom?: readonly string[];
  readonly allowTransaction?: boolean;
}): ReplicaRetentionRoots {
  const { store, target } = input,
    { db } = store.driver;
  if (db.inTransaction && !input.allowTransaction) throw new Error("REPLICA_TRANSACTION_ACTIVE");
  if (!store.profile.tables.some(table => table.name === target))
    throw new Error("REPLICA_ROOTS_INVALID: 保留目标没有同步声明");
  const stamp = store.driver.stamp(),
    roots = new Map<string, RowReference>(),
    blockers = new Set<ReplicaRootBlocker>();
  const readOnly = Boolean(db.pragma("query_only", { simple: true }));
  let revision = "";
  const retain = (raw: RowReference) => {
    const ref = readReference(raw);
    if (ref.table !== target) throw new Error("REPLICA_ROOTS_INVALID: 本机持有目标越界");
    const key = referenceKey(ref);
    if (roots.has(key)) return;
    const row = store.logicalRow(ref);
    if ((!row || row.deleted) && !input.local?.contains?.(db, ref)) blockers.add("missing-target");
    roots.set(key, ref);
  };
  try {
    if (!readOnly) db.pragma("query_only=ON");
    db.transaction(() => {
      const state = db
        .prepare(
          "SELECT source_id,epoch,actor_id,profile_hash,revision FROM replica_state WHERE id='main'"
        )
        .safeIntegers(true)
        .get() as
        | {
            source_id: string;
            epoch: string;
            actor_id: string;
            profile_hash: string;
            revision: bigint;
          }
        | undefined;
      if (
        !state ||
        state.source_id !== store.configuration.source ||
        state.epoch !== store.configuration.epoch ||
        state.actor_id !== store.configuration.actor ||
        state.profile_hash !== store.profile.hash
      )
        throw new Error("REPLICA_ROOTS_INVALID: 实际资料库身份不符");
      revision = String(state.revision);
      const backlog = store.backlog();
      if (
        backlog.waiting ||
        backlog.invalid ||
        backlog.incompatible ||
        (backlog.conflict && !readReplicaAppliedHorizon(db).complete) ||
        [
          "replica_capture_batches",
          "replica_capture_parts",
          "replica_publication_pending",
          "replica_publication_disputes",
        ].some(table => db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get())
      )
        blockers.add("pending-input");
      if (db.prepare("SELECT 1 FROM replica_unknown_state LIMIT 1").get())
        blockers.add("unknown-state");
      const opaque = new Set([
        ...store.profile.tables
          .filter(table => table.chunkedBlob?.format?.type === "sqlite-row@1")
          .map(table => table.name),
        ...Object.entries(input.policies)
          .filter(([, policy]) => policy.chunkedBlob?.format?.type === "sqlite-row@1")
          .map(([table]) => table),
      ]);
      for (const table of opaque) {
        if (target === "resource_blobs" && input.local?.recoveryResources) {
          try {
            const recovered = input.local.recoveryResources(db, table, state.source_id);
            if (recovered) {
              for (const ref of recovered) retain(ref);
              continue;
            }
          } catch {
            blockers.add("opaque-material");
            continue;
          }
        }
        if (db.prepare(`SELECT 1 FROM ${quoteIdentifier(table)} LIMIT 1`).get())
          blockers.add("opaque-material");
      }
      for (const table of store.profile.tables) {
        if (input.ignoreReferencesFrom?.includes(table.name)) continue;
        const fields = table.fields.filter(field => replicaFieldReferencesTarget(field, target));
        if (!fields.length) continue;
        for (const page of store.logicalRowPages(table.name))
          for (const row of page) {
            if (row.deleted) continue;
            for (const field of fields) {
              const value = row.fields[field.id]?.value;
              if (!value) continue;
              if (target === "resource_blobs") {
                const extra = supplementalResourceRoots(store.codecs, field, value);
                if (!extra) blockers.add("opaque-material");
                else for (const ref of extra) retain(ref);
              }
              for (const reference of valueReferences(value))
                if (reference.target.table === target) retain(reference.target);
            }
          }
      }
      if (backlog.conflict && !blockers.size)
        for (const ref of store.replayRetentionReferences(target)) retain(ref);
      const local = input.local?.read(db);
      if (!local?.complete) blockers.add("local-roots-unconfirmed");
      if (local) for (const root of local.roots) retain(root);
    })();
  } catch {
    blockers.add("inspection-failed");
  } finally {
    if (!readOnly) db.pragma("query_only=OFF");
  }
  if (store.driver.stamp() !== stamp) blockers.add("source-changed");
  const result = {
    ...store.configuration,
    profile: store.profile.hash,
    revision,
    target,
    roots: [...roots]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([, ref]) => ref),
    blockers: [...blockers].sort(),
    complete: blockers.size === 0,
  };
  return { ...result, digest: bytesHash(Buffer.from(canonicalJson(result))) };
}
