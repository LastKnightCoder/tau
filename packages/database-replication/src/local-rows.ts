import type Database from "better-sqlite3";
import { isReplicaBytes, Buffer } from "./bytes";
import {
  canonicalJson,
  isEmptyReplicationReference,
  sqlValue,
  selectSqlReferenceTarget,
  encodeSqlFieldValue,
  naturalRowKey,
  valueReferences,
  referenceKey,
  type ReplicaCodecs,
  type ReplicaLocalScope,
  type ReplicationProfile,
  type ReplicationTable,
  type ReplicationField,
  type RowReference,
  type FieldValue,
  type ValueReference,
  type SqlValue,
} from "@tau/db-schema/replication";
import { quoteIdentifier } from "./catalog";
import type { CapturedRow, NativeScalar } from "./driver";
import { bindValue, localKey, PhysicalRows } from "./physical";
import { ReplicaRows } from "./rows";
import { RecoveryRowStore } from "./recovery-rows";
import type { ReplicaRowAddress } from "./codec-admissions";
import { ReplicaRowRecords } from "./row-records";
import type { ReplicaDriver } from "./driver";

type SqlRow = Readonly<Record<string, NativeScalar>>;
type ScopeAddress = { table: ReplicationTable; key: readonly NativeScalar[] };
type ScopeReference = ScopeAddress & { required: boolean; sql: boolean };
export interface LocalRowsOptions extends ReplicaLocalScope {
  /** 只在首次基线的只读业务快照内复用，不能跨越业务写入。 */
  readonly bootstrap?: boolean;
  readonly adoptedDatabase?: Database.Database;
  readonly observed?: ReadonlySet<string>;
  readonly global?: (table: string, key: readonly NativeScalar[]) => boolean;
}

// 复制声明只决定哪些表可能传递本机范围，具体归属始终按当前事务中的值判断。
const referringTables = new WeakMap<ReplicationProfile, Map<string, Set<string>>>();
function referrers(profile: ReplicationProfile) {
  const existing = referringTables.get(profile);
  if (existing) return existing;
  const index = new Map<string, Set<string>>();
  for (const table of profile.tables) {
    const add = (target: string | null) => {
      if (target === null) return;
      let owners = index.get(target);
      if (!owners) index.set(target, (owners = new Set()));
      owners.add(table.name);
    };
    for (const field of table.fields) {
      if (field.reference) {
        add(field.reference.table);
        for (const target of Object.values(field.reference.variants ?? {})) add(target);
      }
      for (const ref of field.codecReferences ?? []) add(ref.targetTable);
      for (const ref of field.jsonReferences ?? []) {
        add(ref.targetTable);
        for (const target of Object.values(ref.variants ?? {})) add(target);
      }
    }
  }
  referringTables.set(profile, index);
  return index;
}

/** 按声明反向扩展可达表，循环引用只访问一次。 */
export function includeReferrers(profile: ReplicationProfile, tables: Set<string>) {
  const index = referrers(profile);
  for (const target of tables) for (const owner of index.get(target) ?? []) tables.add(owner);
}

/** 存储类型决定本机原材料边界，引用者不能暴露尚未发布的目标身份。 */
export class LocalRows {
  readonly tables = new Set<string>();
  readonly #snapshotReferences = new Map<string, ScopeReference[]>();
  #blockedDepth = Infinity;
  readonly #local = new Set<string>();
  readonly #localTables = new Set<string>();
  readonly #directTables = new Set<string>();
  readonly #global = new Set<string>();
  readonly #reads = new Map<string, Database.Statement>();
  readonly #matches = new Map<string, Database.Statement>();
  readonly #references = new Map<string, Database.Statement>();
  readonly #relations = new WeakMap<Database.Database, Map<string, Database.Statement>>();
  #referenceBytes = 0;
  readonly #fieldReferences = new Map<
    string,
    {
      row: SqlRow;
      cost: number;
      references: readonly ValueReference[];
      local: ReadonlyMap<string, ScopeAddress>;
    }
  >();
  // 一次捕获的前、后像各自固定。仅在小批量中共享已读宽行，避免按引用、归属重复读 BLOB。
  private readonly capturedRows = new Map<string, SqlRow>();
  readonly #owned: ReadonlySet<string>;
  #addresses: PhysicalRows | undefined;
  readonly #rows: ReplicaRows | undefined;
  readonly #typedOwners = new Map<
    string,
    Map<string, Map<string, { table: ReplicationTable; key: readonly NativeScalar[] }>>
  >();
  readonly #adopted: ReplicaRowRecords | undefined;
  constructor(
    private readonly db: Database.Database,
    private readonly profile: ReplicationProfile,
    private readonly codecs: ReplicaCodecs,
    private readonly before?: ReadonlyMap<string, SqlRow | undefined>,
    private readonly options: LocalRowsOptions = {}
  ) {
    this.#owned = new Set(options.ownedTables ?? []);
    const adopted = options.adoptedDatabase ?? db;
    this.#adopted = adopted
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='replica_identity'")
      .get()
      ? new ReplicaRowRecords(adopted)
      : undefined;
    this.#rows = this.#adopted ? new ReplicaRows(adopted, profile) : undefined;
    for (const table of profile.tables)
      if (table.fields.some(field => field.codec && codecs[field.codec]?.localSql)) {
        this.tables.add(table.name);
        this.#directTables.add(table.name);
      }
    if (this.tables.size) {
      for (const name of this.#owned) this.tables.add(name);
      for (const name of Object.keys(options.aliases ?? {})) this.tables.add(name);
      includeReferrers(profile, this.tables);
    }
  }
  row(table: ReplicationTable, values: readonly NativeScalar[]): SqlRow {
    return Object.fromEntries(table.columns.map((column, index) => [column.name, values[index]!]));
  }
  read(table: ReplicationTable, key: readonly NativeScalar[]): SqlRow | undefined {
    const id = localKey(table.name, key.map(sqlValue));
    if (this.before?.has(id)) return this.before.get(id);
    const cached = this.capturedRows.get(id);
    if (cached) return cached;
    let query = this.#reads.get(table.name);
    if (!query) {
      query = this.db
        .prepare(
          `SELECT * FROM ${quoteIdentifier(table.name)} WHERE ${table.primaryKey.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`
        )
        .safeIntegers(true);
      this.#reads.set(table.name, query);
    }
    const row = query.get(...key) as SqlRow | undefined;
    if (
      row &&
      this.options.observed &&
      this.options.observed.size <= 8 &&
      this.options.observed.has(id)
    )
      this.capturedRows.set(id, row);
    return row;
  }
  hasKnownLocal(table: string): boolean {
    return this.#localTables.has(table);
  }
  hasLocalCodec(table: string): boolean {
    return this.#directTables.has(table);
  }
  isKnownLocal(table: ReplicationTable, values: readonly NativeScalar[]): boolean {
    return (
      this.#localTables.has(table.name) &&
      this.#local.has(
        localKey(
          table.name,
          table.primaryKey.map(column =>
            sqlValue(values[table.columns.findIndex(item => item.name === column)]!)
          )
        )
      )
    );
  }
  *knownAddresses(): Iterable<{ table: ReplicationTable; key: readonly NativeScalar[] }> {
    for (const id of this.#local) {
      const [name, key] = JSON.parse(id) as [string, SqlValue[]];
      const table = this.profile.tables.find(table => table.name === name);
      if (!table) throw new Error("本机范围地址缺少声明");
      yield { table, key: key.map(bindValue) };
    }
  }
  readonly #beforeByTable = new Map<string, SqlRow[]>();
  private beforeRows(table: string) {
    if (!this.before) return [];
    const known = this.#beforeByTable.get(table);
    if (known) return known;
    const rows: SqlRow[] = [];
    const prefix = `[${JSON.stringify(table)},`;
    for (const [key, row] of this.before) if (row && key.startsWith(prefix)) rows.push(row);
    this.#beforeByTable.set(table, rows);
    return rows;
  }
  private matching(
    table: ReplicationTable,
    columns: readonly string[],
    values: readonly NativeScalar[]
  ): SqlRow[] {
    const result = new Map<string, SqlRow>();
    const add = (row: SqlRow | undefined) => {
      if (
        !row ||
        canonicalJson(columns.map(column => sqlValue(row[column]!))) !==
          canonicalJson(values.map(sqlValue))
      )
        return;
      result.set(
        localKey(
          table.name,
          table.primaryKey.map(column => sqlValue(row[column]!))
        ),
        row
      );
    };
    const sql = `SELECT * FROM ${quoteIdentifier(table.name)} WHERE ${columns.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`;
    let query = this.#matches.get(sql);
    if (!query) {
      query = this.db.prepare(sql).safeIntegers(true);
      this.#matches.set(sql, query);
    }
    for (const row of query.iterate(...values) as Iterable<SqlRow>)
      add(
        this.read(
          table,
          table.primaryKey.map(column => row[column]!)
        )
      );
    for (const row of this.beforeRows(table.name)) add(row);
    return [...result.values()];
  }
  private adopted(table: ReplicationTable, row: SqlRow): boolean {
    const key = table.primaryKey.map(column => row[column]!);
    if (this.options.global?.(table.name, key)) return true;
    const adopted = this.#adopted;
    if (!adopted) return false;
    return adopted.hasMaterializedBinding(table.name, key.map(sqlValue));
  }
  private aliasHolds(name: string, target?: string): boolean {
    const table = this.profile.tables.find(table => table.name === name);
    return Boolean(
      table &&
      this.options.aliases?.[name]?.some(rule => {
        const ref = table.fields.find(field => field.columns.includes(rule.column))?.reference;
        return (
          ref &&
          [ref.table, ...Object.values(ref.variants ?? {})].some(
            name => name !== null && this.#owned.has(name) && (!target || target === name)
          )
        );
      })
    );
  }
  private hasAlias(field: ReplicationField, target?: string): boolean {
    return [
      ...(field.codecReferences ?? []).map(ref => ref.targetTable),
      ...(field.jsonReferences ?? []).flatMap(ref => [
        ref.targetTable,
        ...Object.values(ref.variants ?? {}),
      ]),
    ].some(name => name !== null && this.aliasHolds(name, target));
  }
  private hasHoldingField(field: ReplicationField, target?: string): boolean {
    const owned = (name: string | null) =>
      name !== null && this.#owned.has(name) && (!target || target === name);
    return Boolean(
      field.codecReferences?.some(ref => ref.required && owned(ref.targetTable)) ||
      field.jsonReferences?.some(
        ref =>
          ref.required !== false &&
          [ref.targetTable, ...Object.values(ref.variants ?? {})].some(owned)
      ) ||
      this.hasAlias(field, target)
    );
  }
  private fieldReferences(
    table: ReplicationTable,
    row: SqlRow,
    fields: readonly ReplicationField[]
  ) {
    if (!fields.length) return [];
    const key = canonicalJson([
      table.name,
      table.primaryKey.map(column => sqlValue(row[column]!)),
      fields.map(field => field.id),
    ]);
    if (this.options.bootstrap) {
      const known = this.#snapshotReferences.get(key);
      if (known) return known;
      const addresses = this.parseReferences(row, fields, key);
      if (this.#snapshotReferences.size < 65536 && addresses.length <= 64)
        this.#snapshotReferences.set(key, addresses);
      return addresses;
    }
    return this.parseReferences(row, fields, key);
  }
  private parseReferences(row: SqlRow, fields: readonly ReplicationField[], key: string) {
    const cached = this.#fieldReferences.get(key);
    if (
      cached &&
      Object.keys(row).length === Object.keys(cached.row).length &&
      Object.entries(row).every(([column, value]) => {
        const before = cached.row[column];
        return (
          Object.is(before, value) ||
          (isReplicaBytes(before) &&
            isReplicaBytes(value) &&
            Buffer.from(before.buffer, before.byteOffset, before.byteLength).equals(
              Buffer.from(value.buffer, value.byteOffset, value.byteLength)
            ))
        );
      })
    )
      return this.referenceAddresses(cached.references, cached.local);
    const sql = Object.fromEntries(
      Object.entries(row).map(([column, value]) => [column, sqlValue(value)])
    );
    const references: ValueReference[] = [];
    const local = new Map<string, { table: ReplicationTable; key: readonly NativeScalar[] }>();
    const resolve = (raw: string | number, definition: { targetTable: string }): RowReference => {
      const target = this.profile.tables.find(item => item.name === definition.targetTable);
      if (!target || target.primaryKey.length !== 1) throw new Error("类型化SQL引用要求单列地址");
      const column = target.columns.find(column => column.name === target.primaryKey[0]);
      const key = [
        sqlValue(
          column?.type.toUpperCase() === "INTEGER" &&
            typeof raw === "string" &&
            /^-?(0|[1-9][0-9]*)$/.test(raw)
            ? BigInt(raw)
            : raw
        ),
      ];
      const values: Record<string, FieldValue> = Object.create(null);
      for (const id of target.keyFields) {
        const field = target.fields.find(field => field.id === id)!;
        if (
          field.reference ||
          field.codec ||
          field.columns.some(column => !target.primaryKey.includes(column))
        )
          break;
        values[id] = {
          kind: "values",
          values: field.columns.map(column => key[target.primaryKey.indexOf(column)]!),
        };
      }
      const natural =
        target.identity !== "allocated" && Object.keys(values).length === target.keyFields.length;
      const ref = {
        table: target.name,
        key: natural ? naturalRowKey(target, values) : canonicalJson(key),
        birth: natural ? "keyed" : "local-scope",
      };
      local.set(referenceKey(ref), { table: target, key: key.map(bindValue) });
      return ref;
    };
    for (const field of fields) {
      if (!field.jsonReferences && !field.codecReferences) continue;
      const values = field.columns.map(column => sql[column]!);
      if (
        (field.reference && !isEmptyReplicationReference(field, values)) ||
        (field.codec && this.codecs[field.codec]?.localSql?.(values, sql))
      )
        continue;
      const value = encodeSqlFieldValue(
        field,
        values,
        this.codecs,
        {
          actor: "local-scope",
          event: "local-scope#0",
          clock: "0",
          sequence: "0",
          row: sql,
        },
        resolve
      );
      references.push(...valueReferences(value));
    }
    const bytes = Object.values(row).reduce<number>(
      (size, value) =>
        size +
        (typeof value === "string"
          ? value.length * 2
          : isReplicaBytes(value)
            ? value.byteLength
            : 8),
      0
    );
    const cost =
      bytes +
      key.length * 2 +
      references.reduce(
        (size, ref) =>
          size +
          256 +
          2 * (ref.target.table.length + ref.target.key.length + ref.target.birth.length),
        0
      ) +
      [...local.keys()].reduce((size, key) => size + key.length * 2 + 256, 0);
    // 只缓存纯解析；身份及别名仍在每次调用时重新读取当前SQL。
    // 大目录的引用列表在同一轮归属判断中会被多次访问，按总字节控制缓存。
    if (!this.options.bootstrap && cost <= 1024 * 1024) {
      const original = Object.fromEntries(
        Object.entries(row).map(([column, value]) => [
          column,
          isReplicaBytes(value) ? new Uint8Array(value) : value,
        ])
      );
      if (cached) {
        this.#fieldReferences.delete(key);
        this.#referenceBytes -= cached.cost;
      }
      while (this.#referenceBytes + cost > 8 * 1024 * 1024 || this.#fieldReferences.size >= 4096) {
        const oldest = this.#fieldReferences.entries().next().value;
        if (!oldest) break;
        this.#fieldReferences.delete(oldest[0]);
        this.#referenceBytes -= oldest[1].cost;
      }
      this.#fieldReferences.set(key, { row: original, references, local, cost });
      this.#referenceBytes += cost;
    }
    return this.referenceAddresses(references, local);
  }
  private referenceAddresses(
    references: readonly ValueReference[],
    local: ReadonlyMap<string, ScopeAddress> = new Map()
  ): ScopeReference[] {
    const result: ScopeReference[] = [];
    for (const ref of references) {
      const target = this.profile.tables.find(item => item.name === ref.target.table);
      if (!target || !this.tables.has(target.name)) continue;
      let address = local.get(referenceKey(ref.target));
      const sqlAddress = address !== undefined;
      if (!address) {
        this.#addresses ??= new PhysicalRows(this.profile, [], [], this.db, this.codecs, {
          existingOnly: true,
          row: () => undefined,
          binding: ref => {
            return this.#adopted?.identities.byReference(ref);
          },
        });
        address = {
          table: target,
          key: this.#addresses.binding(ref.target).local.map(bindValue),
        };
      }
      result.push({ ...address, required: ref.required, sql: sqlAddress });
      const aliases = this.options.aliases?.[target.name];
      const alias = aliases?.length ? this.read(target, address.key) : undefined;
      if (!alias) continue;
      for (const rule of aliases ?? []) {
        if (
          Object.entries(rule.when ?? {}).some(
            ([column, value]) => canonicalJson(sqlValue(alias[column]!)) !== canonicalJson(value)
          )
        )
          continue;
        const field = target.fields.find(field => field.columns.includes(rule.column)),
          reference = field?.reference;
        if (!field || !reference) throw new Error("本机范围别名必须指向声明的SQL引用");
        const columns = field.columns.map(column => sqlValue(alias[column]!));
        if (isEmptyReplicationReference(field, columns)) continue;
        const name = reference.discriminator
          ? selectSqlReferenceTarget(reference, sqlValue(alias[reference.discriminator]!))
          : reference.table;
        const owned = this.profile.tables.find(table => table.name === name);
        if (!owned || !this.#owned.has(owned.name)) continue;
        for (const row of this.matching(owned, reference.columns, columns.map(bindValue))) {
          if (
            Object.entries(rule.matches ?? {}).some(
              ([column, targetColumn]) =>
                canonicalJson(sqlValue(alias[column]!)) !==
                canonicalJson(sqlValue(row[targetColumn]!))
            )
          )
            continue;
          result.push({
            table: owned,
            key: owned.primaryKey.map(column => row[column]!),
            required: true,
            sql: false,
          });
        }
      }
    }
    return result;
  }
  private typedOwners(target: string) {
    const cached = this.#typedOwners.get(target);
    if (cached) return cached;
    const owners = new Map<string, Map<string, ScopeAddress>>();
    this.#typedOwners.set(target, owners);
    for (const table of this.profile.tables) {
      const fields = table.fields.filter(field => this.hasHoldingField(field, target));
      if (!fields.length) continue;
      // 物理见证中的纯JSON引用没有协同删除节点，直接读取SQL避免展开整行逻辑历史。
      const physical = Boolean(
        table.appendOnly &&
        fields.every(
          field =>
            field.jsonReferences &&
            field.columns.length === 1 &&
            !field.codecReferences &&
            (!field.codec || this.codecs[field.codec]?.physicalReconstruction === true)
        ) &&
        this.#adopted?.hasOnlyPhysicalWitnesses(table.name)
      );
      const adopted = physical
        ? undefined
        : new Set(
            (this.#adopted?.localKeys(table.name) ?? []).map(key => localKey(table.name, key))
          );
      const seen = new Set<string>();
      const retain = (key: readonly NativeScalar[], references: readonly ScopeReference[]) => {
        const id = localKey(table.name, key.map(sqlValue));
        if (!physical || this.before?.has(id)) seen.add(id);
        for (const ref of references) {
          if (!ref.required || ref.table.name !== target) continue;
          const address = localKey(ref.table.name, ref.key.map(sqlValue));
          const holding = owners.get(address) ?? new Map();
          holding.set(id, { table, key });
          owners.set(address, holding);
        }
      };
      // 既有事实已有完整引用清单；读取它而非再次解码原Yjs正文，仍保留删除节点的引用。
      if (!physical && fields.some(field => this.hasAlias(field, target)))
        for (const row of this.#rows?.inTable(table.name) ?? []) {
          if (row.deleted) continue;
          const key = this.#rows?.byReference(row.ref)?.local.map(bindValue);
          if (!key) throw new Error("既有持有者缺少本机地址");
          const id = localKey(table.name, key.map(sqlValue));
          if (this.options.observed?.has(id)) continue;
          retain(
            key,
            this.referenceAddresses(
              fields.flatMap(field =>
                valueReferences(row.fields[field.id]?.value ?? { kind: "values", values: [] })
              )
            )
          );
        }
      const add = (row: SqlRow | undefined) => {
        if (!row) return;
        const key = table.primaryKey.map(column => row[column]!);
        const id = localKey(table.name, key.map(sqlValue));
        if (!seen.has(id)) retain(key, this.fieldReferences(table, row, fields));
      };
      for (const raw of this.db
        .prepare(
          `SELECT ${physical ? "*" : table.primaryKey.map(quoteIdentifier).join(",")} FROM ${quoteIdentifier(table.name)}${physical ? ` WHERE ${fields.map(field => `${quoteIdentifier(field.columns[0]!)} IS NOT NULL`).join(" OR ")}` : ""}`
        )
        .safeIntegers(true)
        .iterate() as Iterable<SqlRow>) {
        const key = table.primaryKey.map(column => raw[column]!),
          id = localKey(table.name, key.map(sqlValue));
        if (adopted?.has(id) && !this.options.observed?.has(id)) continue;
        add(physical && !this.before?.has(id) ? raw : this.read(table, key));
      }
      for (const row of this.beforeRows(table.name)) add(row);
    }
    return owners;
  }
  private holdingSql(owner: ReplicationTable, field: ReplicationField, target: string): boolean {
    return Boolean(
      field.reference?.retains ||
      this.options.holders?.[target]?.some(
        rule => rule.table === owner.name && rule.column && field.columns.includes(rule.column)
      )
    );
  }
  private relationOwners(table: ReplicationTable, row: SqlRow) {
    return (this.options.holders?.[table.name] ?? []).flatMap(rule => {
      if (!rule.relation) return [];
      const owner = this.profile.tables.find(table => table.name === rule.table);
      if (!owner || owner.primaryKey.length !== 1 || table.primaryKey.length !== 1)
        throw new Error("本机范围拥有者关系要求单列主键");
      const relation = rule.relation;
      const database = this.profile.tables.some(table => table.name === relation.table)
        ? this.db
        : (this.options.adoptedDatabase ?? this.db);
      const sql = `SELECT ${quoteIdentifier(relation.owner)} FROM ${quoteIdentifier(relation.table)} WHERE ${quoteIdentifier(relation.target)} IS ?`;
      let queries = this.#relations.get(database);
      if (!queries) this.#relations.set(database, (queries = new Map()));
      let query = queries.get(sql);
      if (!query) {
        query = database.prepare(sql).safeIntegers(true).pluck();
        queries.set(sql, query);
      }
      return query.all(row[table.primaryKey[0]!]!).flatMap(key => {
        const candidate = this.read(owner, [key as NativeScalar]);
        return candidate ? [{ table: owner, row: candidate }] : [];
      });
    });
  }
  private exclusivelyLocal(
    table: ReplicationTable,
    row: SqlRow,
    path: Map<string, number>
  ): boolean {
    let local = false;
    for (const owner of this.profile.tables)
      for (const field of owner.fields) {
        const ref = field.reference;
        if (
          !ref ||
          !this.holdingSql(owner, field, table.name) ||
          ![ref.table, ...Object.values(ref.variants ?? {})].includes(table.name)
        )
          continue;
        for (const candidate of this.matching(
          owner,
          field.columns,
          ref.columns.map(column => row[column]!)
        )) {
          if (
            ref.discriminator &&
            selectSqlReferenceTarget(ref, sqlValue(candidate[ref.discriminator]!)) !== table.name
          )
            continue;
          if (!this.isLocal(owner, candidate, path)) return false;
          local = true;
        }
      }
    const id = localKey(
      table.name,
      table.primaryKey.map(column => sqlValue(row[column]!))
    );
    for (const owner of this.typedOwners(table.name).get(id)?.values() ?? []) {
      const candidate = this.read(owner.table, owner.key);
      if (!candidate) continue;
      if (!this.isLocal(owner.table, candidate, path)) return false;
      local = true;
    }
    for (const owner of this.relationOwners(table, row)) {
      if (!this.isLocal(owner.table, owner.row, path)) return false;
      local = true;
    }
    return local;
  }
  isLocal(
    table: ReplicationTable,
    row: SqlRow,
    visiting = new Map<string, number>(),
    global = false
  ): boolean {
    if (!this.tables.has(table.name) || (global && !this.#directTables.has(table.name)))
      return false;
    const key = localKey(
      table.name,
      table.primaryKey.map(column => sqlValue(row[column]!))
    );
    if (this.#local.has(key)) return true;
    if (this.#global.has(key)) return false;
    const depth = visiting.get(key);
    if (depth !== undefined) {
      this.#blockedDepth = Math.min(this.#blockedDepth, depth);
      return false;
    }
    const parent = this.#blockedDepth;
    this.#blockedDepth = Infinity;
    visiting.set(key, visiting.size);
    try {
      const result = this.resolveLocal(table, row, key, visiting, global);
      // 基线和捕获前后各自是固定快照。引用指向更早祖先时仍依赖入口，不能复用。
      if (
        !result &&
        (this.options.bootstrap || this.options.observed) &&
        this.#blockedDepth >= visiting.size - 1 &&
        this.#global.size < 65536
      )
        this.#global.add(key);
      return result;
    } finally {
      visiting.delete(key);
      this.#blockedDepth = Math.min(parent, this.#blockedDepth);
    }
  }
  private resolveLocal(
    table: ReplicationTable,
    row: SqlRow,
    key: string,
    path: Map<string, number>,
    global: boolean
  ): boolean {
    // 没有直接本机规则的已接管行无需先将整份正文与资源二进制转换为 SQL 值。
    const direct = this.#directTables.has(table.name);
    if (!direct && this.adopted(table, row)) {
      this.rememberGlobal(key);
      return false;
    }
    const values = Object.fromEntries(
      Object.entries(row).map(([column, value]) => [column, sqlValue(value)])
    );
    for (const field of table.fields) {
      if (
        field.codec &&
        this.codecs[field.codec]?.localSql?.(
          field.columns.map(column => values[column]!),
          values
        )
      ) {
        this.#localTables.add(table.name);
        this.#local.add(key);
        return true;
      }
    }
    if (global || (direct && this.adopted(table, row))) {
      this.rememberGlobal(key);
      return false;
    }
    if (this.#owned.has(table.name)) {
      if (!this.exclusivelyLocal(table, row, path)) return false;
      this.#localTables.add(table.name);
      this.#local.add(key);
      return true;
    }
    for (const field of table.fields) {
      const reference = field.reference;
      if (!reference) continue;
      const columns = field.columns.map(column => values[column]!);
      if (isEmptyReplicationReference(field, columns)) continue;
      let targetName: string | null = reference.table;
      if (reference.discriminator) {
        const discriminator = values[reference.discriminator];
        targetName = selectSqlReferenceTarget(reference, discriminator) ?? null;
      }
      if (targetName && this.#owned.has(targetName) && this.holdingSql(table, field, targetName))
        continue;
      const target = this.profile.tables.find(item => item.name === targetName);
      if (!target || !this.tables.has(target.name)) continue;
      const sql = `SELECT * FROM ${quoteIdentifier(target.name)} WHERE ${reference.columns.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`;
      let query = this.#references.get(sql);
      if (!query) {
        query = this.db.prepare(sql).safeIntegers(true);
        this.#references.set(sql, query);
      }
      const found = query.get(...columns.map(bindValue)) as SqlRow | undefined;
      const original = found
        ? this.read(
            target,
            target.primaryKey.map(column => found[column]!)
          )
        : canonicalJson(reference.columns) === canonicalJson(target.primaryKey)
          ? this.read(target, columns.map(bindValue))
          : undefined;
      if (original && this.isLocal(target, original, path)) {
        this.#localTables.add(table.name);
        this.#local.add(key);
        return true;
      }
    }
    const fields = table.fields.filter(
      field =>
        (field.jsonReferences || field.codecReferences) &&
        [
          ...(field.codecReferences ?? []).map(ref => ref.targetTable),
          ...(field.jsonReferences ?? []).flatMap(ref => [
            ref.targetTable,
            ...Object.values(ref.variants ?? {}),
          ]),
        ].some(name => name !== null && this.tables.has(name))
    );
    for (const ref of this.fieldReferences(table, row, fields)) {
      if ((!ref.required && !ref.sql) || (ref.required && this.#owned.has(ref.table.name)))
        continue;
      const original = this.read(ref.table, ref.key);
      if (original && this.isLocal(ref.table, original, path)) {
        this.#localTables.add(table.name);
        this.#local.add(key);
        return true;
      }
    }
    return false;
  }
  private rememberGlobal(key: string) {
    this.#global.add(key);
    if (this.#global.size > 4096) this.#global.delete(this.#global.values().next().value!);
  }
  changedHoldings(table: ReplicationTable, change: CapturedRow) {
    if (change.operation === "delete") return [];
    const touched = (name: string) => {
      const index = table.columns.findIndex(item => item.name === name);
      return change.newValues[index] !== undefined || change.oldValues[index] !== undefined;
    };
    return table.fields.filter(field => {
      const ref = field.reference;
      if (
        change.operation === "update" &&
        !field.columns.some(touched) &&
        !(ref?.discriminator && touched(ref.discriminator)) &&
        !(field.codec && this.codecs[field.codec]?.captureColumns?.some(touched))
      )
        return false;
      return (
        this.hasHoldingField(field) ||
        (ref &&
          (ref.variants ? Object.values(ref.variants) : [ref.table]).some(
            target =>
              target !== null && this.#owned.has(target) && this.holdingSql(table, field, target)
          ))
      );
    });
  }
  sharesLocalMaterial(before: LocalRows, changes: readonly CapturedRow[]): boolean {
    return changes.some(change => {
      if (change.operation === "delete") return false;
      const table = this.profile.tables.find(table => table.name === change.table);
      if (!table) return false;
      const affected = this.changedHoldings(table, change);
      if (!affected.length) return false;
      const key = table.primaryKey.map(column => {
        const index = table.columns.findIndex(item => item.name === column);
        return (change.operation === "insert" ? change.newValues[index] : change.oldValues[index])!;
      });
      const row = this.read(table, key);
      if (!row) return false;
      const sharesSql = affected.some(field => {
        const ref = field.reference;
        if (!ref) return false;
        const name = ref.discriminator
          ? selectSqlReferenceTarget(ref, sqlValue(row[ref.discriminator]!))
          : ref.table;
        const target = this.profile.tables.find(table => table.name === name);
        if (!target || !this.#owned.has(target.name) || !this.holdingSql(table, field, target.name))
          return false;
        return before
          .matching(
            target,
            ref.columns,
            field.columns.map(column => row[column]!)
          )
          .some(original => before.isLocal(target, original) && !this.isLocal(target, original));
      });
      if (sharesSql) return true;
      const fields = affected.filter(field => this.hasHoldingField(field));
      return this.fieldReferences(table, row, fields).some(ref => {
        if (!ref.required || !this.#owned.has(ref.table.name)) return false;
        const original = before.read(ref.table, ref.key);
        const current = this.read(ref.table, ref.key);
        return (
          original &&
          current &&
          before.isLocal(ref.table, original) &&
          !this.isLocal(ref.table, current)
        );
      });
    });
  }
}

export function preserveLocalRows(
  driver: ReplicaDriver,
  input: {
    readonly source: string;
    readonly profile: ReplicationProfile;
    readonly codecs: ReplicaCodecs;
    readonly check: () => void;
    readonly localScope?: ReplicaLocalScope;
  }
): Readonly<Record<string, number>> {
  const db = driver.db;
  // 只有归档真正写入时才升级写锁。若读快照已过期，SQLite 拒绝升级并回滚。
  return db
    .transaction(() => {
      if (
        db
          .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='replica_state'")
          .get() &&
        db.prepare("SELECT 1 FROM replica_state LIMIT 1").get()
      )
        throw new Error("REPLICA_LOCAL_SCOPE: 本机原材料须在首次基线前确认");
      const scope = new LocalRows(db, input.profile, input.codecs, undefined, {
        ...input.localScope,
        bootstrap: true,
      });
      const originals = new RecoveryRowStore(db, input.source, scope.tables, "local");
      const preserved: Record<string, number> = {};
      for (const table of input.profile.tables) {
        if (!scope.tables.has(table.name)) continue;
        let after: readonly NativeScalar[] | undefined;
        const keys = table.primaryKey.map(quoteIdentifier).join(",");
        while (true) {
          const page = db
            .prepare(
              `SELECT * FROM ${quoteIdentifier(table.name)} ${after ? `WHERE (${keys})>(${table.primaryKey.map(() => "?").join(",")})` : ""} ORDER BY ${keys} LIMIT 64`
            )
            .safeIntegers(true)
            .all(...(after ?? [])) as SqlRow[];
          for (const row of page) {
            input.check();
            if (!scope.isLocal(table, row)) continue;
            const packet = originals.capture(
              { table: table.name, key: table.primaryKey.map(column => row[column]!) },
              "local-storage-undeclared",
              table.name
            );
            if (packet.created) preserved[table.name] = (preserved[table.name] ?? 0) + 1;
          }
          if (page.length < 64) break;
          after = table.primaryKey.map(column => page[page.length - 1]![column]!);
        }
      }
      input.check();
      return preserved;
    })
    .deferred();
}

export function scopeCapturedRows(
  db: Database.Database,
  profile: ReplicationProfile,
  codecs: ReplicaCodecs,
  changes: readonly CapturedRow[],
  bound: (table: string, key: readonly NativeScalar[]) => boolean,
  localScope?: ReplicaLocalScope,
  privateRows?: ReadonlyMap<string, ReplicaRowAddress>
): readonly CapturedRow[] {
  const observed = new Set(
    changes.map(change => {
      const table = profile.tables.find(table => table.name === change.table)!;
      return localKey(
        table.name,
        table.primaryKey.map(column => {
          const at = table.columns.findIndex(item => item.name === column);
          return sqlValue(
            (change.operation === "insert" ? change.newValues[at] : change.oldValues[at])!
          );
        })
      );
    })
  );
  const after = new LocalRows(db, profile, codecs, undefined, {
    ...localScope,
    global: bound,
    observed,
  });
  if (!after.tables.size) return changes;
  // 单独改写已接管行、无直接本机判据且未触及持有边时，归属不可能变化。
  const single = changes.length === 1 ? changes[0] : undefined;
  if (single?.operation === "update" && !single.retained) {
    const table = profile.tables.find(table => table.name === single.table);
    if (table && !after.hasLocalCodec(table.name) && !after.changedHoldings(table, single).length) {
      if (!after.tables.has(table.name)) return changes;
      const key = table.primaryKey.map(
        column => single.oldValues[table.columns.findIndex(item => item.name === column)]
      );
      if (key.every(value => value !== undefined) && bound(table.name, key)) return changes;
    }
  }
  const originals = new Map<string, SqlRow | undefined>();
  for (const change of changes) {
    if (!after.tables.has(change.table)) continue;
    const table = profile.tables.find(table => table.name === change.table)!;
    const key = table.primaryKey.map(column => {
      const index = table.columns.findIndex(item => item.name === column);
      return (change.operation === "insert" ? change.newValues[index] : change.oldValues[index])!;
    });
    const current = after.read(table, key);
    originals.set(
      localKey(table.name, key.map(sqlValue)),
      change.operation === "insert"
        ? undefined
        : Object.fromEntries(
            table.columns.map((column, index) => [
              column.name,
              change.oldValues[index] === undefined
                ? (current?.[column.name] ?? null)
                : change.oldValues[index]!,
            ])
          )
    );
  }
  const before = new LocalRows(db, profile, codecs, originals, {
    ...localScope,
    global: bound,
    observed,
  });
  const included = new Set<string>();
  const result: CapturedRow[] = [];
  // 新的同步拥有者也能提升没有发生 SQL 改写的既有正文及其历史。
  let promoted = after.sharesLocalMaterial(before, changes);
  const insert = (table: ReplicationTable, row: SqlRow): CapturedRow => ({
    table: table.name,
    operation: "insert",
    indirect: false,
    primaryKey: table.columns.map(column => column.primaryKey > 0),
    oldValues: table.columns.map(() => undefined),
    newValues: table.columns.map(column => row[column.name]!),
  });
  for (const change of changes) {
    if (!after.tables.has(change.table)) {
      result.push(change);
      continue;
    }
    const table = profile.tables.find(table => table.name === change.table)!;
    const key = table.primaryKey.map(column => {
      const index = table.columns.findIndex(item => item.name === column);
      return (change.operation === "insert" ? change.newValues[index] : change.oldValues[index])!;
    });
    const id = localKey(table.name, key.map(sqlValue));
    const old = originals.get(id),
      current = after.read(table, key);
    const wasLocal = old !== undefined && before.isLocal(table, old);
    const local = current !== undefined && after.isLocal(table, current);
    if (local || (change.operation === "delete" && wasLocal)) {
      if (bound(table.name, key))
        throw new Error("REPLICA_LOCAL_SCOPE: 既有事实不能退回未声明的本机材料");
      continue;
    }
    included.add(id);
    if (wasLocal && current) {
      if (bound(table.name, key)) throw new Error("REPLICA_LOCAL_SCOPE: 本机材料已有事实映射");
      result.push({ ...insert(table, current), retained: true });
      promoted = true;
    } else result.push(change);
  }
  if (!promoted) return result;
  const adopt = (table: ReplicationTable, id: string, key: readonly NativeScalar[]) => {
    if (included.has(id) || bound(table.name, key)) return;
    const row = after.read(table, key);
    if (!row || after.isLocal(table, row)) return;
    const original = before.read(table, key);
    if (original && before.isLocal(table, original))
      result.push({ ...insert(table, row), retained: true });
  };
  if (privateRows) {
    // 已验证的前像完整列出未接管地址，新行和显式改写已由变化集覆盖。
    for (const [id, address] of privateRows) {
      if (!after.tables.has(address.table)) continue;
      const table = profile.tables.find(table => table.name === address.table);
      if (!table) throw new Error("REPLICA_LOCAL_SCOPE: 本机地址缺少表声明");
      adopt(table, id, address.key.map(bindValue));
    }
    return result;
  }
  const records = new ReplicaRowRecords(db);
  for (const table of profile.tables) {
    if (!after.tables.has(table.name)) continue;
    const columns = table.primaryKey.map(quoteIdentifier).join(",");
    for (const key of db
      .prepare(`SELECT ${columns} FROM ${quoteIdentifier(table.name)}`)
      .safeIntegers(true)
      .raw()
      .iterate() as Iterable<NativeScalar[]>) {
      const values = key.map(sqlValue);
      if (records.hasMaterializedBinding(table.name, values)) continue;
      adopt(table, localKey(table.name, values), key);
    }
  }
  return result;
}
