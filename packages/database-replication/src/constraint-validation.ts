import {
  nativeValue,
  sqlValue,
  type ReplicationProfile,
  type SqlValue,
} from "@tau/db-schema/replication";
import type { ReplicaDriver, CapturedRow, NativeScalar } from "./driver";
import { preparePageReferenceTargets } from "./page-foreign-keys";
import { physicalStatement } from "./physical-statement";
import { randomUUID } from "./crypto";
import { updatedColumns, type ReplicaRowAddress } from "./codec-admissions";
import { quoteIdentifier as quote } from "./catalog";

/** 仅在已核验的原库上复用未改变的约束；插入、删除和未知列仍走完整检查。 */
export function createConstraintChangeCheck(profile: ReplicationProfile) {
  const inputs = new Map(profile.tables.map(table => [table.name, new Set(table.primaryKey)]));
  for (const table of profile.tables) {
    const columns = inputs.get(table.name)!;
    if (table.hierarchy) {
      columns.add(table.hierarchy.parent);
      for (const partition of table.hierarchy.partition ?? []) columns.add(partition);
    }
    if (table.slotKey) columns.add(table.slotKey);
    for (const key of table.unique ?? []) for (const column of key) columns.add(column);
    for (const field of table.fields) {
      const ref = field.reference;
      if (ref || field.jsonReferences) for (const column of field.columns) columns.add(column);
      if (ref) {
        if (ref.discriminator) columns.add(ref.discriminator);
        for (const target of ref.variants ? Object.values(ref.variants) : [ref.table]) {
          if (target) for (const column of ref.columns) inputs.get(target)?.add(column);
        }
      }
      for (const json of field.jsonReferences ?? []) {
        if (json.relation) {
          const relation = inputs.get(json.relation.table);
          relation?.add(json.relation.owner);
          relation?.add(json.relation.target);
        }
      }
    }
  }
  const masks = new Map(
    profile.tables.map(table => [
      table.name,
      table.columns.map(column => inputs.get(table.name)?.has(column.name)),
    ])
  );
  return (change: CapturedRow) => {
    const mask = masks.get(change.table);
    return (
      change.operation !== "update" ||
      !mask ||
      mask.length !== change.newValues.length ||
      change.newValues.some((value, index) => value !== undefined && mask[index] !== false)
    );
  };
}

export function createReplicaConstraintScope(profile: ReplicationProfile) {
  const dependents = new Map<string, Map<string, string | undefined>>();
  const inputs = new Map<string, Set<string> | undefined>();
  const depends = (
    owner: string,
    target: string,
    columns?: readonly string[],
    relationOwner?: string
  ) => {
    if (!columns?.length) inputs.set(target, undefined);
    else {
      if (!inputs.has(target)) inputs.set(target, new Set());
      for (const column of columns) inputs.get(target)?.add(column);
    }
    const owners = dependents.get(target) ?? new Map<string, string | undefined>();
    owners.set(
      owner,
      owners.has(owner) && owners.get(owner) !== relationOwner ? undefined : relationOwner
    );
    dependents.set(target, owners);
  };
  for (const table of profile.tables) {
    for (const key of table.foreignKeys) depends(table.name, key.targetTable, key.targetColumns);
    for (const field of table.fields) {
      const reference = field.reference;
      if (reference && reference.required !== false)
        for (const target of reference.variants
          ? Object.values(reference.variants)
          : [reference.table])
          if (target !== null) depends(table.name, target, reference.columns);
      for (const reference of field.jsonReferences ?? []) {
        if (reference.required !== false)
          for (const target of reference.variants
            ? Object.values(reference.variants)
            : [reference.targetTable])
            if (target !== null)
              depends(
                table.name,
                target,
                profile.tables.find(item => item.name === target)?.primaryKey
              );
        if (reference.relation)
          depends(
            table.name,
            reference.relation.table,
            [reference.relation.owner, reference.relation.target],
            reference.relation.owner
          );
      }
    }
  }
  // 新增关系不会使已有归属失效。移除关系要用写前拥有者，不能从已删除的边回查。
  const previousOwners = (
    changes: readonly ReplicaRowAddress[],
    target: string,
    owner: string,
    column: string,
    driver?: ReplicaDriver,
    captured?: readonly CapturedRow[]
  ) => {
    const source = profile.tables.find(table => table.name === target);
    const reader = profile.tables.find(table => table.name === owner);
    const index = source?.columns.findIndex(item => item.name === column) ?? -1;
    if (!source || !reader || reader.primaryKey.length !== 1 || index < 0 || !driver) return;
    const type = source.columns[index].type.toLowerCase();
    if (
      (type !== "integer" && type !== "text") ||
      reader.columns.find(item => item.name === reader.primaryKey[0])?.type.toLowerCase() !==
        type ||
      /\bCOLLATE\b/i.test(source.sql + reader.sql)
    )
      return;
    const read = physicalStatement(
      driver.db,
      `SELECT ${quote(column)} FROM ${quote(target)} WHERE ${source.primaryKey.map(key => `${quote(key)} IS ?`).join(" AND ")}`,
      "value"
    );
    const keys: SqlValue[][] = [];
    for (const [i, change] of changes.entries()) {
      if (change.table !== target) continue;
      const row = captured?.[i];
      if (
        captured &&
        (!row || row.retained || row.table !== target || changes.length !== captured.length)
      )
        return;
      if (row?.operation === "insert") continue;
      let value = row?.oldValues[index];
      if (value === undefined) {
        if (row && (!change[updatedColumns] || change[updatedColumns]?.has(column))) return;
        value = read.get(...change.key.map(nativeValue)) as NativeScalar | undefined;
        if (value === undefined && !row) continue;
      }
      if (value === undefined || value === null) return;
      const address = sqlValue(value);
      if (address.kind !== type) return;
      keys.push([address]);
    }
    return keys;
  };
  const collect = (
    changes: readonly ReplicaRowAddress[],
    preserved?: ReadonlyMap<string, ReadonlySet<string>>,
    retainedTargets?: ReadonlySet<string>,
    relations?: ReadonlyMap<string, ReadonlyMap<string, SqlValue[][]>>
  ) => {
    const rows = new Map<string, (readonly SqlValue[])[]>();
    for (const change of changes) {
      const keys = rows.get(change.table) ?? [];
      keys.push(change.key);
      rows.set(change.table, keys);
    }
    // 反向引用会扩大读取范围，但不能让未改写的层级、槽位和唯一键重新全验。
    const direct = new Map(rows);
    const changed = new Set(rows.keys());
    // 约束只读取直接目标；实际改写的依赖行已经进入 changed。
    const affected = new Set(changed);
    for (const target of changed) {
      // 只复用已证明未消失的目标，改动行本身仍须核对。
      if (preserved?.has(target) || retainedTargets?.has(target)) continue;
      for (const owner of dependents.get(target)?.keys() ?? []) {
        if (affected.has(owner) && !rows.has(owner)) continue;
        affected.add(owner);
        const previous = relations?.get(target)?.get(owner);
        if (previous) rows.set(owner, [...(rows.get(owner) ?? []), ...previous]);
        else rows.delete(owner);
      }
    }
    return { tables: affected, rows, direct, preserved };
  };
  return (
    changes: readonly ReplicaRowAddress[],
    mirror?: ReplicaDriver,
    captured?: readonly CapturedRow[]
  ) => {
    const retained = new Set<string>();
    if (captured && captured.length === changes.length) {
      const uncertain = new Set<string>();
      for (const [index, row] of captured.entries()) {
        const change = changes[index];
        const columns = inputs.get(row.table);
        const updated = change?.[updatedColumns];
        if (
          !columns ||
          change?.table !== row.table ||
          row.retained ||
          (row.operation !== "insert" && (!updated || [...columns].some(name => updated.has(name))))
        )
          uncertain.add(row.table);
        else retained.add(row.table);
      }
      for (const table of uncertain) retained.delete(table);
    }
    const relations = new Map<string, Map<string, SqlValue[][]>>();
    for (const target of new Set(changes.map(change => change.table))) {
      if (retained.has(target)) continue;
      for (const [owner, column] of dependents.get(target) ?? []) {
        if (!column) continue;
        const keys = previousOwners(changes, target, owner, column, mirror, captured);
        if (!keys) continue;
        const byOwner = relations.get(target) ?? new Map();
        byOwner.set(owner, keys);
        relations.set(target, byOwner);
      }
    }
    const scope = collect(changes, undefined, retained, relations);
    const verify =
      mirror && !captured
        ? preparePageReferenceTargets(mirror.db, profile, changes, inputs)
        : undefined;
    return {
      ...scope,
      implicit: () => (verify ? collect(changes, verify(), undefined, relations) : scope),
    };
  };
}

/** 私有候选副本的已验证状态；事务回滚也必须撤销可复用证明。 */
export class ConstraintValidation {
  readonly #scope: ReturnType<typeof createReplicaConstraintScope>;
  #stamp: string | undefined;
  #token: string | undefined;
  readonly #scopable: boolean;
  readonly #schema: string;
  constructor(
    private readonly driver: ReplicaDriver,
    profile: ReplicationProfile
  ) {
    driver.db.exec(
      "CREATE TEMP TABLE IF NOT EXISTS tau_replica_constraint_validation(id INTEGER PRIMARY KEY CHECK(id=1),token TEXT NOT NULL)"
    );
    this.#schema = this.schema();
    const facts = new Set(profile.tables.map(table => table.name));
    const objects = driver.db
      .prepare(
        "SELECT type,name FROM main.sqlite_schema WHERE type IN ('table','trigger') AND name NOT LIKE 'sqlite_%' UNION ALL SELECT 'temp',name FROM temp.sqlite_schema WHERE type IN ('table','view','trigger') AND name<>'tau_replica_constraint_validation'"
      )
      .all() as { type: string; name: string }[];
    this.#scopable = objects.every(row => row.type === "table" && facts.has(row.name));
    this.#scope = createReplicaConstraintScope(profile);
  }
  private stamp() {
    return `${this.driver.stamp()}:${String(physicalStatement(this.driver.db, "PRAGMA temp.schema_version", "value").get())}`;
  }
  private schema(): string {
    return ["main", "temp"]
      .map(schema =>
        String(physicalStatement(this.driver.db, `PRAGMA ${schema}.schema_version`, "value").get())
      )
      .join(":");
  }
  current(): boolean {
    return (
      this.#stamp !== undefined &&
      this.#stamp === this.stamp() &&
      physicalStatement(
        this.driver.db,
        "SELECT token FROM temp.tau_replica_constraint_validation WHERE id=1",
        "value"
      ).get() === this.#token
    );
  }
  scope(changes: readonly ReplicaRowAddress[], verifyTargets = false) {
    if (!this.#scopable || !this.current() || this.#schema !== this.schema()) return;
    return this.#scope(changes, verifyTargets ? this.driver : undefined);
  }
  prepare(): () => void {
    const token = randomUUID(),
      db = this.driver.db;
    physicalStatement(
      db,
      "INSERT INTO temp.tau_replica_constraint_validation VALUES(1,?) ON CONFLICT(id) DO UPDATE SET token=excluded.token"
    ).run(token);
    return () => {
      this.#token = token;
      this.#stamp = this.stamp();
    };
  }
}
