import type { ReplicaLocalScope } from "@tau/db-schema/replication";
import { isReplicaBytes, Buffer } from "./bytes";
import {
  compareText,
  referenceKey,
  replicationTable,
  valueReferences,
  sqlValue,
} from "@tau/db-schema/replication";
import type {
  LogicalRow,
  ReplicaCodecs,
  ReplicationProfile,
  ValidationIssue,
  FieldValue,
  SqlValue,
} from "@tau/db-schema/replication";
import { ReplicaDriver, type NativeScalar } from "./driver";
import { ChunkedBlobVerifier } from "./chunked-blobs";
import { quoteIdentifier } from "./catalog";
import {
  CodecRowAdmissions,
  type ReplicaRowAddress,
  type ReplicaAdmissionRead,
} from "./codec-admissions";
import { physicalStatement } from "./physical-statement";
import { LocalRows } from "./local-rows";
import { ConstraintValidation } from "./constraint-validation";
import { boundedSize } from "./event-window";
import { preparePageForeignKeys } from "./page-foreign-keys";
import {
  bindValue,
  PhysicalRows,
  validateImplicitReferences,
  validationIssue,
  type IdentityBinding,
  type PhysicalLookup,
  localKey,
} from "./physical";

/** 规划只创建一次约束副本，每个候选事务失败时由 SQLite 保存点恢复。 */
export class ReplicaConstraintPlanner {
  readonly diagnosticIssues: { reason: string; table?: string; row?: LogicalRow["ref"] }[] = [];
  #initialized = false;
  #accepted = new Map<string, LogicalRow>();
  #bindings: readonly IdentityBinding[];
  readonly #original: Set<string>;
  readonly codecs: ReplicaCodecs;
  #physical: PhysicalRows | undefined;
  readonly #bindingIndex: ReadonlyMap<string, IdentityBinding>;
  readonly #owners = new Map<string, Set<string>>();
  readonly #dependencies = new Map<string, readonly string[]>();
  readonly #admissions: CodecRowAdmissions;
  readonly #validation: ConstraintValidation;
  readonly #globalAddresses = new Set<string>();
  readonly #localScopeTables: ReadonlySet<string>;
  constructor(
    readonly driver: ReplicaDriver,
    readonly profile: ReplicationProfile,
    bindings: readonly IdentityBinding[],
    codecs: ReplicaCodecs,
    readonly incompleteManifests: ReadonlySet<string> = new Set(),
    private readonly localDatabase = driver.db,
    localScope?: ReplicaLocalScope,
    localAdoptions: readonly IdentityBinding[] = [],
    readAdmission?: ReplicaAdmissionRead,
    verified?: CodecRowAdmissions,
    private readonly verifiedPageMirror = false,
    private readonly appendBaseline?: readonly LogicalRow[],
    private readonly ancestors?: PhysicalLookup
  ) {
    this.#validation = new ConstraintValidation(driver, profile);
    const local = new LocalRows(driver.db, profile, codecs, undefined, localScope);
    this.#localScopeTables = new Set(
      profile.tables
        .filter(
          table =>
            local.tables.has(table.name) &&
            table.fields.some(field => field.codec && codecs[field.codec]?.rowValidation)
        )
        .map(table => table.name)
    );
    this.#admissions = new CodecRowAdmissions(
      driver.db,
      profile,
      codecs,
      {
        ...localScope,
        adoptedDatabase: localDatabase,
        global: (table, key) => this.#globalAddresses.has(localKey(table, key.map(sqlValue))),
      },
      readAdmission
    );
    const snapshot = verified?.snapshot();
    if (snapshot) {
      this.#admissions.restore(snapshot);
      const confirm = this.#validation.prepare();
      confirm();
    }
    this.#bindings = [...bindings, ...localAdoptions];
    this.#bindingIndex = new Map(
      this.#bindings.map(binding => [referenceKey(binding.ref), binding])
    );
    this.#original = new Set(bindings.map(binding => referenceKey(binding.ref)));
    // 合并结果会持有字段到提交结束，弱键不足以限制解码后正文的总驻留量。
    let remaining = 1024 * 1024;
    this.codecs = Object.fromEntries(
      Object.entries(codecs).map(([id, codec]) => {
        const decoded = new WeakMap<FieldValue, readonly SqlValue[]>();
        return [
          id,
          {
            ...codec,
            toSql(value: FieldValue) {
              let sql = decoded.get(value);
              if (!sql) {
                sql = codec.toSql(value);
                const size = boundedSize(sql, Math.min(remaining, 32768));
                if (size <= remaining) {
                  decoded.set(value, sql);
                  remaining -= size;
                }
              }
              return sql;
            },
          },
        ];
      })
    );
  }
  private dependencies(row: LogicalRow) {
    const table = replicationTable(this.profile, row.ref.table);
    return Object.entries(row.fields).flatMap(([id, field]) => {
      if (table.fields.find(definition => definition.id === id)?.codecReferences)
        return valueReferences(field.value)
          .filter(reference => reference.required)
          .map(reference => referenceKey(reference.target));
      if (field.value.kind !== "reference") return [];
      const reference = table.fields.find(field => field.id === id)?.reference;
      const target = replicationTable(this.profile, field.value.target.table);
      return reference?.columns.some(column => !target.primaryKey.includes(column))
        ? [referenceKey(field.value.target)]
        : [];
    });
  }

  private indexRow(key: string, targets: readonly string[]) {
    for (const target of this.#dependencies.get(key) ?? []) {
      const owners = this.#owners.get(target);
      owners?.delete(key);
      if (!owners?.size) this.#owners.delete(target);
    }
    if (!targets.length) this.#dependencies.delete(key);
    else this.#dependencies.set(key, targets);
    for (const target of targets) {
      const owners = this.#owners.get(target) ?? new Set<string>();
      owners.add(key);
      this.#owners.set(target, owners);
    }
  }

  validate(rows: readonly LogicalRow[], delta = false): ValidationIssue | undefined {
    const addedAddresses: string[] = [];
    if (delta && !this.#initialized) throw new Error("约束规划必须先核验一次完整基线");
    let activeRow: LogicalRow["ref"] | undefined;
    let activeTable: string | undefined;
    let diagnosticReason: string | undefined;
    try {
      const physical =
        this.#physical ??
        new PhysicalRows(
          this.profile,
          rows,
          this.#bindings,
          this.driver.db,
          this.codecs,
          this.ancestors,
          undefined,
          this.localDatabase
        );
      if (this.#physical) physical.updateRows(rows, delta ? this.#accepted : undefined);
      else this.#physical = physical;
      this.#bindings = physical.bindings;
      const next = new Map<string, LogicalRow>();
      const dependencies = new Map<string, readonly string[]>();
      const dirty = new Set<string>();
      if (!delta) this.#globalAddresses.clear();
      for (const row of rows) {
        const key = referenceKey(row.ref);
        next.set(key, row);
        dependencies.set(key, this.dependencies(row));
        if (this.#accepted.get(key) !== row) dirty.add(key);
        if (this.#localScopeTables.has(row.ref.table)) {
          const address = localKey(row.ref.table, physical.binding(row.ref).local);
          if (!this.#globalAddresses.has(address)) {
            addedAddresses.push(address);
            this.#globalAddresses.add(address);
          }
        }
      }
      if (!delta) for (const key of this.#accepted.keys()) if (!next.has(key)) dirty.add(key);
      const current = this.#validation.current();
      if (!current || !this.#initialized)
        for (const binding of this.#bindings) {
          const key = referenceKey(binding.ref);
          if (this.#original.has(key) || this.#accepted.has(key) || next.has(key)) dirty.add(key);
        }
      // 新增或改写的引用方已在本组；其余引用方沿上次通过校验的反向边扩展。
      for (const key of dirty) for (const owner of this.#owners.get(key) ?? []) dirty.add(owner);
      const candidates = delta
        ? [...dirty].sort(compareText).flatMap(key => {
            const row = next.get(key) ?? this.#accepted.get(key);
            return row ? [row] : [];
          })
        : rows;
      // 增量起点包含只读的祖先。逐列核对当前私有镜像，避免把相同原件当成删除再插入。
      const compareBaseline =
        rows === this.appendBaseline && !this.#initialized && current && this.#validation.scope([]);
      const replacements = candidates
        .filter(row => !row.deleted && dirty.has(referenceKey(row.ref)))
        .flatMap(row => {
          activeRow = row.ref;
          activeTable = row.ref.table;
          // 隔离规划从稳定的来源连接读取原值，插入时再逐行解码。
          const values =
            compareBaseline || this.localDatabase === this.driver.db
              ? physical.values(row)
              : undefined;
          if (compareBaseline && values) {
            const key = referenceKey(row.ref);
            const binding = this.#bindingIndex.get(key);
            if (binding && this.#original.has(key) && this.matchesStoredRow(binding, values)) {
              dirty.delete(key);
              return [];
            }
          }
          return [{ row, values }];
        });
      const database = this.driver.db;
      const blobs = new ChunkedBlobVerifier(database, this.profile),
        changedBlobs: { table: string; key: NativeScalar }[] = [];
      const incomplete = new Set<string>();
      if (this.incompleteManifests.size)
        for (const binding of this.#bindings)
          if (this.incompleteManifests.has(referenceKey(binding.ref)))
            incomplete.add(localKey(binding.ref.table, binding.local));
      let confirmAdmission: (() => void) | undefined;
      let confirmValidation: (() => void) | undefined;
      const addresses: ReplicaRowAddress[] = [];
      for (const key of dirty) {
        const row = next.get(key) ?? this.#accepted.get(key),
          binding = row ? physical.binding(row.ref) : this.#bindingIndex.get(key);
        if (binding) addresses.push({ table: binding.ref.table, key: binding.local });
      }
      database.transaction(() => {
        const complete = addresses.length === dirty.size;
        const scope = complete ? this.#validation.scope(addresses, true) : undefined,
          tables = scope?.tables;
        const checkForeignKeys =
          scope || (this.verifiedPageMirror && !this.#initialized && complete)
            ? preparePageForeignKeys(database, this.profile, addresses)
            : undefined;
        for (const key of dirty) {
          const row = next.get(key) ?? this.#accepted.get(key);
          const original = row ? undefined : this.#bindingIndex.get(key);
          const binding = row ? physical.binding(row.ref) : original;
          if (!binding) throw new Error("约束规划行缺失");
          const table = replicationTable(this.profile, binding.ref.table);
          const ownerColumn = blobs.ownerColumn(table.name);
          if (ownerColumn) {
            const owner = physicalStatement(
              database,
              `SELECT ${quoteIdentifier(ownerColumn)} AS value FROM ${quoteIdentifier(table.name)} WHERE ${table.primaryKey.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`
            )
              .safeIntegers(true)
              .get(...binding.local.map(bindValue)) as { value: NativeScalar } | undefined;
            if (owner) changedBlobs.push({ table: table.name, key: owner.value });
          }
          physicalStatement(
            database,
            `DELETE FROM ${quoteIdentifier(table.name)} WHERE ${table.primaryKey.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`
          ).run(...binding.local.map(bindValue));
        }
        for (const replacement of replacements) {
          const { row } = replacement;
          const values = replacement.values ?? physical.values(row);
          activeRow = row.ref;
          activeTable = row.ref.table;
          const table = replicationTable(this.profile, row.ref.table);
          const ownerColumn = blobs.ownerColumn(table.name);
          if (ownerColumn) {
            const value = values[table.columns.findIndex(column => column.name === ownerColumn)];
            if (value !== undefined) changedBlobs.push({ table: table.name, key: value });
          }
          physicalStatement(
            database,
            `INSERT INTO ${quoteIdentifier(table.name)}(${table.columns.map(column => quoteIdentifier(column.name)).join(",")}) VALUES(${table.columns.map(() => "?").join(",")})`
          ).run(...values.map(value => (isReplicaBytes(value) ? Buffer.from(value) : value)));
        }
        const foreignKeys = (
          checkForeignKeys?.()
            ? []
            : tables
              ? [...tables].flatMap(
                  table =>
                    physicalStatement(
                      database,
                      `PRAGMA foreign_key_check(${quoteIdentifier(table)})`
                    ).all() as Record<string, unknown>[]
                )
              : physicalStatement(database, "PRAGMA foreign_key_check").all()
        ) as Record<string, unknown>[];
        if (foreignKeys.length) {
          diagnosticReason = "SQLITE_CONSTRAINT_FOREIGNKEY";
          activeTable =
            typeof foreignKeys[0]?.table === "string" ? foreignKeys[0].table : undefined;
          activeRow = undefined;
          throw Object.assign(new Error("FOREIGN KEY constraint failed"), {
            code: diagnosticReason,
          });
        }
        const implicit = scope?.implicit();
        validateImplicitReferences(database, this.profile, implicit);
        blobs.validateOwners(changedBlobs, (table, key) =>
          incomplete.has(localKey(table.name, [sqlValue(key)]))
        );
        confirmAdmission = this.#admissions.prepare(
          tables ? addresses : undefined,
          undefined,
          implicit?.preserved
        );
        confirmValidation = this.#validation.prepare();
      })();
      confirmAdmission?.();
      confirmValidation?.();
      if (!delta) {
        this.#accepted.clear();
        this.#dependencies.clear();
        this.#owners.clear();
      }
      for (const [key, row] of next) {
        this.#accepted.set(key, row);
        this.indexRow(key, dependencies.get(key) ?? []);
      }
      this.#initialized = true;
      return undefined;
    } catch (error) {
      for (const address of addedAddresses) this.#globalAddresses.delete(address);
      if (delta) this.#physical?.rollbackRows(rows, this.#accepted);
      const issue = validationIssue(error);
      const declaredTable =
        error && typeof error === "object" ? Reflect.get(error, "table") : undefined;
      if (
        typeof declaredTable === "string" &&
        this.profile.tables.some(table => table.name === declaredTable)
      ) {
        if (activeTable !== declaredTable) activeRow = undefined;
        activeTable = declaredTable;
      }
      if (this.diagnosticIssues.length < 8)
        this.diagnosticIssues.push({
          reason: diagnosticReason ?? issue.code,
          table: activeTable,
          row: activeRow,
        });
      return issue;
    }
  }
  admissionSnapshot() {
    return this.#admissions.snapshot();
  }
  private matchesStoredRow(binding: IdentityBinding, values: readonly NativeScalar[]) {
    const table = replicationTable(this.profile, binding.ref.table);
    const current = physicalStatement(
      this.driver.db,
      `SELECT ${table.columns.map(column => quoteIdentifier(column.name)).join(",")} FROM ${quoteIdentifier(table.name)}
       WHERE ${table.primaryKey.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`,
      "array"
    ).get(...binding.local.map(bindValue)) as NativeScalar[] | undefined;
    return (
      current?.length === values.length &&
      values.every((value, index) => {
        const stored = current[index];
        // 替换字符无法证明底层 UTF-8 字节相同。
        if (typeof value === "string" && value.includes("\uFFFD")) return false;
        return (
          Object.is(value, stored) ||
          (isReplicaBytes(value) &&
            isReplicaBytes(stored) &&
            Buffer.from(value.buffer, value.byteOffset, value.byteLength).equals(stored))
        );
      })
    );
  }
  result(rows: readonly LogicalRow[]): {
    driver: ReplicaDriver;
    bindings: readonly IdentityBinding[];
  } {
    if (!this.#initialized) throw new Error("约束规划尚未完成");
    const keys = new Set(rows.map(row => referenceKey(row.ref)));
    for (const row of rows)
      for (const field of Object.values(row.fields))
        for (const reference of valueReferences(field.value))
          keys.add(referenceKey(reference.target));
    return {
      driver: this.driver,
      bindings: this.#bindings.filter(
        binding =>
          this.#original.has(referenceKey(binding.ref)) || keys.has(referenceKey(binding.ref))
      ),
    };
  }
}
