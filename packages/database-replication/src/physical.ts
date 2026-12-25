import { isReplicaBytes, Buffer } from "./bytes";
import { ReplicaIdentities } from "./reference-storage";
import type Database from "better-sqlite3";
import { physicalStatement } from "./physical-statement";
import { randomUUID } from "./crypto";
import { validateReplicaHierarchies } from "./hierarchy";
import { validateReplicaSlotKeys } from "./slot-keys";
import { validateReplicaUniqueKeys, type ConstraintRows } from "./unique-keys";
import {
  canonicalJson,
  nativeValue,
  sqlValue,
  readFieldValue,
  naturalRowKey,
  referenceKey,
  replicationTable,
  valueReferences,
  decodeJsonReferences,
  decodeCodecSqlReferences,
  encodeJsonReferences,
  normalizeJsonSql,
  checkedCodecReferences,
  withCodecValueReferences,
} from "@tau/db-schema/replication";
import type {
  LogicalRow,
  ReplicaCodecs,
  ReplicationProfile,
  ReplicationTable,
  RowReference,
  SqlValue,
  ValidationIssue,
} from "@tau/db-schema/replication";
import type { ReplicaDriver, NativeScalar } from "./driver";
import { quoteIdentifier } from "./catalog";
import { ChunkedBlobVerifier } from "./chunked-blobs";

export interface IdentityBinding {
  readonly ref: RowReference;
  readonly local: readonly SqlValue[];
}
export interface PhysicalLookup {
  readonly existingOnly?: true;
  readonly live?: (ref: RowReference) => boolean;
  row(ref: RowReference): LogicalRow | undefined;
  binding(ref: RowReference): IdentityBinding | undefined;
}
export const localKey = (table: string, key: readonly SqlValue[]) => canonicalJson([table, key]);
export const bindValue = (value: SqlValue) => {
  const raw = nativeValue(value);
  return isReplicaBytes(raw) ? Buffer.from(raw) : raw;
};

// 代理编号无法还原已删除行的业务键，即使同键重建也必须保留独立的历史地址。
export function needsRetiredAddress(table: ReplicationTable): boolean {
  return table.identity === "allocated" || (table.identity === "keyed" && integerAddress(table));
}

function integerAddress(table: ReplicationTable): boolean {
  return (
    table.columns.find(column => column.name === table.primaryKey[0])?.type.toUpperCase() ===
    "INTEGER"
  );
}

function integerWatermark(value: unknown): bigint {
  // sqlite_sequence 无列亲和性，既有参数写入可能保留可精确表示的 REAL 整数。
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "bigint" && value >= -9223372036854775808n && value <= 9223372036854775807n)
    return value;
  throw new Error("复制编号水位不是可精确表示的整数，原数据保留");
}

export function standaloneImage(bytes: Uint8Array): Buffer {
  const image = Buffer.from(bytes);
  if (image.length < 100 || image.subarray(0, 16).toString() !== "SQLite format 3\0")
    throw new Error("SQLite 快照头无效");
  // 内存反序列化不能依赖原文件旁的 WAL，页内容已由 serialize 汇集。
  image[18] = 1;
  image[19] = 1;
  return image;
}

export function readBindings(db: Database.Database): IdentityBinding[] {
  return new ReplicaIdentities(db).all();
}

export function persistBindings(
  db: Database.Database,
  bindings: readonly IdentityBinding[],
  profile: ReplicationProfile
): void {
  new ReplicaIdentities(db).persist(bindings);
  const tables = new Map(profile.tables.map(table => [table.name, table]));
  const high = new Map<string, bigint>();
  for (const binding of bindings) {
    const table = tables.get(binding.ref.table),
      value = binding.local[0];
    if (
      !table ||
      table.identity === "natural" ||
      !/\bAUTOINCREMENT\b/i.test(table.sql) ||
      value?.kind !== "integer"
    )
      continue;
    const next = BigInt(value.value),
      previous = high.get(table.allocator) ?? 0n;
    if (next > previous) high.set(table.allocator, next);
  }
  if (!high.size) return;
  const update = db.prepare("UPDATE sqlite_sequence SET seq=? WHERE name=? AND seq<?");
  const seed = db.prepare(
    "INSERT INTO sqlite_sequence(name,seq) SELECT ?,? WHERE NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name=?)"
  );
  for (const table of profile.tables) {
    const value = high.get(table.allocator);
    if (
      value === undefined ||
      table.identity === "natural" ||
      !/\bAUTOINCREMENT\b/i.test(table.sql)
    )
      continue;
    for (const name of new Set([table.name, table.allocator])) {
      update.run(value, name, value);
      seed.run(name, value, name);
    }
  }
}

export class PhysicalRows {
  readonly bindings: IdentityBinding[];
  private readonly byReference: Map<string, IdentityBinding>;
  private readonly byRow: Map<string, LogicalRow>;
  private readonly sequences: Map<string, bigint>;
  private currentRows: readonly LogicalRow[] = [];
  private replayRows?: ReadonlyMap<string, LogicalRow>;
  private readonly preparedRows = new WeakSet<LogicalRow>();
  private decodedFields = new WeakMap<LogicalRow, Map<string, readonly SqlValue[]>>();
  get rows(): readonly LogicalRow[] {
    return this.replayRows ? [...this.replayRows.values()] : this.currentRows;
  }
  constructor(
    readonly profile: ReplicationProfile,
    rows: readonly LogicalRow[],
    existing: readonly IdentityBinding[],
    private readonly database: Database.Database,
    readonly codecs: ReplicaCodecs = {},
    private readonly lookup?: PhysicalLookup,
    reservations?: Map<string, bigint>,
    private readonly localDatabase: Database.Database = database
  ) {
    this.bindings = [...existing];
    this.byReference = new Map(existing.map(value => [referenceKey(value.ref), value]));
    this.byRow = new Map();
    const sequences = reservations ?? new Map<string, bigint>();
    this.sequences = sequences;
    let hasSequence: boolean | undefined;
    const watermarks = new Map<string, bigint>();
    const watermark = (name: string) => {
      const known = watermarks.get(name);
      if (known !== undefined) return known;
      hasSequence ??= !!physicalStatement(
        database,
        "SELECT 1 FROM sqlite_schema WHERE name='sqlite_sequence'"
      ).get();
      const value = hasSequence
        ? physicalStatement(database, "SELECT seq FROM sqlite_sequence WHERE name=?", "value").get(
            name
          )
        : undefined;
      const high = value === undefined ? 0n : integerWatermark(value);
      watermarks.set(name, high);
      return high;
    };
    for (const table of profile.tables)
      if (!lookup?.existingOnly && table.identity !== "natural" && integerAddress(table)) {
        const key = table.primaryKey[0];
        if (!key) throw new Error("复制整数主键缺失");
        const max = integerWatermark(
          physicalStatement(
            database,
            `SELECT COALESCE(MAX(${quoteIdentifier(key)}),0) FROM ${quoteIdentifier(table.name)}`,
            "value"
          ).get()
        );
        const mapped = existing
          .filter(item => item.ref.table === table.name)
          .flatMap(item =>
            item.local.filter(value => value.kind === "integer").map(value => BigInt(value.value))
          );
        const previous = sequences.get(table.allocator) ?? 0n;
        sequences.set(
          table.allocator,
          [max, watermark(table.name), watermark(table.allocator), previous, ...mapped].reduce(
            (a, b) => (a > b ? a : b)
          )
        );
      }
    this.updateRows(rows);
  }
  // 祖先可能由 lookup 惰性读入，回滚只撤销本组覆盖的地址。
  rollbackRows(rows: readonly LogicalRow[], accepted: ReadonlyMap<string, LogicalRow>) {
    this.decodedFields = new WeakMap();
    for (const row of rows) {
      const key = referenceKey(row.ref);
      const previous = accepted.get(key);
      if (previous) this.byRow.set(key, previous);
      else this.byRow.delete(key);
    }
  }
  updateRows(rows: readonly LogicalRow[], accepted?: ReadonlyMap<string, LogicalRow>): void {
    this.decodedFields = new WeakMap();
    const previous = accepted ? this.currentRows : this.rows,
      originalSize = this.bindings.length,
      sequencesBefore = new Map(this.sequences);
    const profile = this.profile,
      sequences = this.sequences;
    // 重放只替换改动行。行集变化或读过额外的祖先时，仍从本次候选重建地址索引。
    const rebuild =
      !accepted && (!!this.lookup || !!this.replayRows || rows.length !== previous.length);
    if (rebuild) this.byRow.clear();
    else if (!accepted) {
      for (let index = 0; index < previous.length; index++) {
        const row = previous[index];
        if (row && row !== rows[index]) this.byRow.delete(referenceKey(row.ref));
      }
    }
    const pending: LogicalRow[] = [];
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index];
      if (!row || (!accepted && !rebuild && row === previous[index])) continue;
      this.byRow.set(referenceKey(row.ref), row);
      if (!this.preparedRows.has(row)) pending.push(row);
    }
    try {
      const reserve = (ref: RowReference) => {
        const table = replicationTable(profile, ref.table);
        if (table.identity !== "natural" && !this.knownBinding(ref)) {
          if (this.lookup?.existingOnly) throw new Error("复制核验的本机身份缺失，原资料保留");
          if (!integerAddress(table)) {
            this.add({ ref, local: [{ kind: "text", value: randomUUID() }] });
            return;
          }
          const next = (sequences.get(table.allocator) ?? 0n) + 1n;
          if (next > 9223372036854775807n) throw new Error("复制本机编号耗尽");
          sequences.set(table.allocator, next);
          this.add({ ref, local: [{ kind: "integer", value: String(next) }] });
        }
      };
      for (const row of pending) reserve(row.ref);
      for (const row of pending) {
        const table = replicationTable(profile, row.ref.table);
        for (const [id, field] of Object.entries(row.fields))
          for (const reference of valueReferences(field.value))
            if (
              !reference.required ||
              table.fields.find(field => field.id === id)?.reference?.required === false
            )
              reserve(reference.target);
      }
      for (const row of pending) this.binding(row.ref);
      this.replayRows = accepted;
      if (!accepted) this.currentRows = rows;
      for (const row of pending) this.preparedRows.add(row);
    } catch (error) {
      this.decodedFields = new WeakMap();
      for (const binding of this.bindings.splice(originalSize))
        this.byReference.delete(referenceKey(binding.ref));
      sequences.clear();
      for (const [key, value] of sequencesBefore) sequences.set(key, value);
      if (!accepted) {
        this.byRow.clear();
        for (const row of previous) this.byRow.set(referenceKey(row.ref), row);
      }
      throw error;
    }
  }
  private add(binding: IdentityBinding): IdentityBinding {
    this.byReference.set(referenceKey(binding.ref), binding);
    this.bindings.push(binding);
    return binding;
  }
  private knownBinding(ref: RowReference): IdentityBinding | undefined {
    const key = referenceKey(ref),
      value = this.byReference.get(key) ?? this.lookup?.binding(ref);
    if (value) this.byReference.set(key, value);
    return value;
  }
  private available(ref: RowReference, allowDeleted = false): boolean {
    if (!allowDeleted && this.lookup?.live) {
      const current = this.byRow.get(referenceKey(ref));
      return current ? !current.deleted : this.lookup.live(ref);
    }
    const row = this.knownRow(ref);
    return !!row && (allowDeleted || !row.deleted);
  }
  private knownRow(ref: RowReference): LogicalRow | undefined {
    const key = referenceKey(ref),
      row = this.byRow.get(key) ?? this.lookup?.row(ref);
    if (row) this.byRow.set(key, row);
    return row;
  }
  binding(ref: RowReference, visiting = new Set<string>()): IdentityBinding {
    const found = this.knownBinding(ref);
    if (found) return found;
    const table = replicationTable(this.profile, ref.table);
    if (table.identity !== "natural") throw new Error("复制分配身份缺失");
    if (!this.knownRow(ref)) {
      const input: unknown = JSON.parse(ref.key);
      if (!Array.isArray(input)) throw new Error("历史自然键无效");
      const fields: Record<string, ReturnType<typeof readFieldValue>> = Object.create(null);
      for (const item of input) {
        if (
          !Array.isArray(item) ||
          item.length !== 2 ||
          typeof item[0] !== "string" ||
          Object.hasOwn(fields, item[0])
        )
          throw new Error("历史自然键字段无效");
        fields[item[0]] = readFieldValue(item[1]);
      }
      if (naturalRowKey(table, fields) !== ref.key) throw new Error("历史自然键不规范");
      const local = table.primaryKey.map(column => {
        const field = table.fields.find(field => field.columns.includes(column)),
          value = field && fields[field.id];
        if (!field || value?.kind !== "values" || field.reference)
          throw new Error("历史自然键缺少可恢复的地址");
        const result = value.values[field.columns.indexOf(column)];
        if (!result) throw new Error("历史自然键地址缺失");
        return result;
      });
      return this.add({ ref, local });
    }
    const key = referenceKey(ref);
    if (visiting.has(key)) throw new Error("复制自然键引用循环");
    const path = new Set(visiting).add(key);
    const local = table.primaryKey.map(column => this.column(ref, column, path));
    return this.add({ ref, local });
  }
  column(ref: RowReference, column: string, visiting = new Set<string>()): SqlValue {
    const table = replicationTable(this.profile, ref.table);
    const primary = table.primaryKey.indexOf(column);
    const existing =
      this.knownBinding(ref) ??
      (primary >= 0 && table.identity === "natural" && !this.knownRow(ref)
        ? this.binding(ref)
        : undefined);
    return this.resolveColumn(table, ref, column, primary, existing, visiting);
  }
  private resolveColumn(
    table: ReplicationTable,
    ref: RowReference,
    column: string,
    primary: number,
    existing: IdentityBinding | undefined,
    visiting: Set<string>,
    current?: LogicalRow,
    stored?: NativeScalar
  ): SqlValue {
    if (existing && primary >= 0) {
      const value = existing.local[primary];
      if (!value) throw new Error("复制本机主键列缺失");
      return value;
    }
    const row = current ?? this.knownRow(ref);
    if (!row) throw new Error("复制引用行缺失");
    if (table.columnScopes[column]) {
      const binding = this.binding(ref);
      const local = physicalStatement(
        this.localDatabase,
        `SELECT ${quoteIdentifier(column)} FROM ${quoteIdentifier(table.name)} WHERE ${table.primaryKey.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`
      ).get(...binding.local.map(bindValue)) as Record<string, NativeScalar> | undefined;
      const value = local?.[column];
      if (value !== undefined) return sqlValue(value);
      const declared = table.columnDefaults[column];
      if (declared) return declared;
      const definition = table.columns.find(item => item.name === column);
      if (!definition) throw new Error("本机列定义缺失");
      if (definition.defaultValue !== null)
        return sqlValue(
          physicalStatement(
            this.database,
            `SELECT ${definition.defaultValue}`,
            "value"
          ).get() as NativeScalar
        );
      if (!definition.notNull) return { kind: "null" };
      throw new Error(`本机非空列没有可用默认值: ${table.name}.${column}`);
    }
    const unordered = table.unorderedReferences?.find(pair => pair.includes(column));
    if (unordered) {
      const endpoints = unordered
        .map(name => {
          const field = table.fields.find(field => field.columns[0] === name);
          const value = field && row.fields[field.id]?.value;
          if (value?.kind !== "reference" || !field?.reference)
            throw new Error("无向端点缺少稳定引用");
          const targetColumn = field.reference.columns[0];
          if (!targetColumn) throw new Error("无向端点缺少目标列");
          const local = this.column(value.target, targetColumn, visiting);
          if (local.kind !== "integer") throw new Error("无向端点本机地址必须为整数");
          return local;
        })
        .sort((a, b) =>
          BigInt(a.value) < BigInt(b.value) ? -1 : BigInt(a.value) > BigInt(b.value) ? 1 : 0
        );
      return endpoints[unordered.indexOf(column)]!;
    }
    const field = table.fields.find(field => field.columns.includes(column));
    const value = field && row.fields[field.id]?.value;
    if (!field || !value) throw new Error("复制列值缺失");
    const index = field.columns.indexOf(column);
    if (value.kind === "values") {
      if (!field.codec && !field.codecReferences && !field.jsonReferences) {
        const scalar = value.values[index];
        if (!scalar) throw new Error("复制列值数量不匹配");
        return scalar;
      }
      const cached = this.decodedFields.get(row)?.get(field.id);
      if (cached) {
        const value = cached[index];
        if (!value) throw new Error("复制列值数量不匹配");
        return value;
      }
      const codec = field.codec ? this.codecs[field.codec] : undefined;
      if (field.codec && !codec) throw new Error("复制合并类型未装配");
      const decoded = field.codecReferences ? codec?.toSqlWithReferences?.(value) : undefined;
      if (field.codecReferences) {
        const checked = decoded
          ? checkedCodecReferences(field, decoded.references)
          : valueReferences(withCodecValueReferences(field, value, this.codecs));
        if (canonicalJson(checked) !== canonicalJson(valueReferences(value)))
          throw new Error("存储类型载荷与引用清单不一致");
        if (
          !row.deleted &&
          checked.some(reference => reference.required && !this.available(reference.target))
        )
          throw new Error("存储类型引用目标不可用");
      }
      const resolveJsonReference = (ref: RowReference, required: boolean): SqlValue => {
        if (!this.available(ref, row.deleted) && required)
          throw new Error("JSON 复制引用目标不可用");
        const column = replicationTable(this.profile, ref.table).primaryKey[0];
        if (!column) throw new Error("JSON 引用目标主键缺失");
        return this.column(ref, column, visiting);
      };
      let sql = decoded?.values ?? (codec ? codec.toSql(value) : value.values);
      if (codec?.sqlReferences)
        sql = decodeCodecSqlReferences(field, codec, sql, resolveJsonReference);
      if (field.jsonReferences)
        sql = sql.map(value =>
          decodeJsonReferences(value, field.jsonReferences ?? [], resolveJsonReference)
        );
      if (codec?.projectSql) sql = codec.projectSql(sql);
      // 原件解包后与重放字节完全相同才保留压缩编码，避免整库正文进入变更流。
      if (
        existing &&
        codec?.unpackStoredBlob &&
        field.columns.length === 1 &&
        sql.length === 1 &&
        sql[0]?.kind === "blob"
      ) {
        // 审计已读取同一行，复用原件以免大字段再次跨过 WASM 边界。
        const original =
          stored !== undefined
            ? stored
            : (physicalStatement(
                this.localDatabase,
                `SELECT ${quoteIdentifier(column)} FROM ${quoteIdentifier(table.name)} WHERE ${table.primaryKey.map(key => quoteIdentifier(key) + " IS ?").join(" AND ")}`,
                "value"
              ).get(...existing.local.map(bindValue)) as NativeScalar | undefined);
        if (isReplicaBytes(original)) {
          const unpacked = codec.unpackStoredBlob(original);
          if (unpacked !== original) {
            const raw = sqlValue(unpacked);
            if (raw.kind === "blob" && raw.value === sql[0].value) sql = [sqlValue(original)];
          }
        }
      }
      // 等价集合保留原 SQL 顺序，避免仅因排序触发联动写入，改掉同批后续行的旧值。
      const normalizeSet =
        field.codec === "set@1" && !codec?.sqlReferences ? codec?.normalizeSql : undefined;
      if ((field.jsonReferences || normalizeSet) && existing) {
        const original = physicalStatement(
          this.localDatabase,
          `SELECT ${field.columns.map(quoteIdentifier).join(",")} FROM ${quoteIdentifier(table.name)} WHERE ${table.primaryKey.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`,
          "array"
        ).get(...existing.local.map(bindValue)) as NativeScalar[] | undefined;
        if (original) {
          const before = original.map(sqlValue);
          const equivalent =
            normalizeSet && !field.jsonReferences
              ? canonicalJson(normalizeSet(before)) === canonicalJson(sql)
              : canonicalJson(before.map(normalizeJsonSql)) ===
                canonicalJson(sql.map(normalizeJsonSql));
          if (equivalent) sql = before;
        }
      }
      const result = sql[index];
      if (!result) throw new Error("复制列值数量不匹配");
      const fields = this.decodedFields.get(row) ?? new Map<string, readonly SqlValue[]>();
      fields.set(field.id, sql);
      this.decodedFields.set(row, fields);
      return result;
    }
    if (!this.available(value.target, row.deleted) && field.reference?.required !== false)
      throw new Error("复制引用目标不可用");
    const targetColumn = field.reference?.columns[index];
    if (!targetColumn) throw new Error("复制引用列缺失");
    const edge = canonicalJson([referenceKey(ref), column]);
    if (visiting.has(edge)) throw new Error("复制引用列循环");
    const resolved = this.column(value.target, targetColumn, new Set(visiting).add(edge));
    const type = table.columns.find(item => item.name === column)?.type.toUpperCase() ?? "";
    // 引用的逻辑地址使用目标类型，落地值仍须遵循拥有者列的SQLite亲和性。
    if (
      !type.includes("INT") &&
      /CHAR|CLOB|TEXT/.test(type) &&
      (resolved.kind === "integer" || resolved.kind === "real")
    ) {
      const text = physicalStatement(this.database, "SELECT CAST(? AS TEXT)", "value").get(
        bindValue(resolved)
      );
      if (typeof text !== "string") throw new Error("复制文本引用无法按SQLite类型还原");
      return sqlValue(text);
    }
    return resolved;
  }
  values(row: LogicalRow, stored?: Readonly<Record<string, NativeScalar>>): NativeScalar[] {
    const table = replicationTable(this.profile, row.ref.table);
    const binding = this.knownBinding(row.ref);
    const current = this.knownRow(row.ref);
    if (!binding || !current)
      return table.columns.map(column => nativeValue(this.column(row.ref, column.name)));
    const visiting = new Set<string>();
    const values = table.columns.map(({ name }) =>
      nativeValue(
        this.resolveColumn(
          table,
          row.ref,
          name,
          table.primaryKey.indexOf(name),
          binding,
          visiting,
          current,
          stored?.[name]
        )
      )
    );
    // 同组列读取完即可释放解码结果，整库核对时逻辑行会一直存活到提交。
    this.decodedFields.delete(current);
    return values;
  }
}

export function buildDesiredDatabase(
  driver: ReplicaDriver,
  profile: ReplicationProfile,
  rows: readonly LogicalRow[],
  physical: PhysicalRows
): ReplicaDriver {
  const desired = driver.fork();
  try {
    for (const table of profile.tables) desired.db.exec(table.sql);
    for (const table of profile.tables)
      for (const index of table.indexes) desired.db.exec(index.sql);
    desired.db.transaction(() => {
      desired.db.pragma("defer_foreign_keys=ON");
      for (const table of profile.tables) {
        const insert = desired.db.prepare(
          `INSERT INTO ${quoteIdentifier(table.name)}(${table.columns.map(column => quoteIdentifier(column.name)).join(",")}) VALUES(${table.columns.map(() => "?").join(",")})`
        );
        for (const row of rows)
          if (!row.deleted && row.ref.table === table.name)
            insert.run(
              ...physical
                .values(row)
                .map(value => (isReplicaBytes(value) ? Buffer.from(value) : value))
            );
      }
      new ChunkedBlobVerifier(desired.db, profile).validate();
    })();
    return desired;
  } catch (error) {
    desired.close();
    throw error;
  }
}

export function validationIssue(error: unknown): ValidationIssue {
  if (error && typeof error === "object" && typeof Reflect.get(error, "code") === "string")
    return { code: String(Reflect.get(error, "code")) };
  return {
    code: "invalid-reference-or-value",
    detail: error instanceof Error ? error.message : String(error),
  };
}

export function validateImplicitReferences(
  db: Database.Database,
  profile: ReplicationProfile,
  scope?: { tables: ReadonlySet<string>; rows: ConstraintRows; direct: ConstraintRows }
): void {
  if (!db.inTransaction)
    return db.transaction(() => validateImplicitReferences(db, profile, scope))();
  const tables = scope?.tables,
    changedRows = scope?.rows;
  const direct = scope && new Set(scope.direct.keys());
  validateReplicaHierarchies(db, profile, direct, scope?.direct);
  validateReplicaSlotKeys(db, profile, direct, scope?.direct);
  validateReplicaUniqueKeys(db, profile, direct, scope?.direct);
  const targets = new Map<string, Database.Statement>(),
    relations = new Map<string, Database.Statement>(),
    verified = new Map<string, number>();
  // 只在本次一致快照内复用存在性，下一笔核验必须重新读取目标。
  let retained = 0;
  const exists = (key: string, read: () => unknown): boolean => {
    const known = verified.get(key);
    if (known !== undefined) {
      verified.delete(key);
      verified.set(key, known);
      return true;
    }
    if (!read()) return false;
    const bytes = key.length * 2 + 64;
    if (bytes <= 2 * 1024 * 1024) {
      verified.set(key, bytes);
      retained += bytes;
      while (retained > 2 * 1024 * 1024) {
        const first = verified.entries().next().value;
        if (!first) break;
        verified.delete(first[0]);
        retained -= first[1];
      }
    }
    return true;
  };
  for (const table of profile.tables)
    for (const field of table.fields) {
      if (tables && !tables.has(table.name)) continue;
      if (!field.jsonReferences) continue;
      const column = field.columns[0];
      if (!column) throw new Error("JSON 引用列缺失");
      const selected = changedRows?.get(table.name);
      const read = physicalStatement(
        db,
        `SELECT ${quoteIdentifier(column)} AS payload,${quoteIdentifier(table.primaryKey[0] ?? "")} AS owner FROM ${quoteIdentifier(table.name)} WHERE ${quoteIdentifier(column)} IS NOT NULL${selected ? ` AND ${table.primaryKey.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}` : ""}`
      );
      for (const key of selected ?? [undefined])
        for (const row of read.iterate(...(key?.map(bindValue) ?? [])) as Iterable<{
          payload: NativeScalar;
          owner: NativeScalar;
        }>)
          encodeJsonReferences(sqlValue(row.payload), field.jsonReferences, (value, definition) => {
            const target = replicationTable(profile, definition.targetTable),
              key = target.primaryKey[0];
            if (!key) throw new Error("JSON 引用目标主键缺失");
            let targetExists = targets.get(target.name);
            if (definition.required !== false && !targetExists) {
              targetExists = db.prepare(
                `SELECT 1 FROM ${quoteIdentifier(target.name)} WHERE ${quoteIdentifier(key)} IS ?`
              );
              targets.set(target.name, targetExists);
            }
            if (
              definition.required !== false &&
              !exists(canonicalJson(["target", target.name, key, typeof value, value]), () =>
                targetExists?.get(typeof value === "number" ? BigInt(value) : value)
              )
            )
              throw new Error(`JSON 复制引用目标不存在: ${table.name}.${field.id}`);
            const relation = definition.relation;
            const relationKey =
              relation && canonicalJson([relation.table, relation.owner, relation.target]);
            let relationExists = relationKey ? relations.get(relationKey) : undefined;
            if (relation && relationKey && !relationExists) {
              relationExists = db.prepare(
                `SELECT 1 FROM ${quoteIdentifier(relation.table)} WHERE ${quoteIdentifier(relation.owner)} IS ? AND ${quoteIdentifier(relation.target)} IS ? LIMIT 1`
              );
              relations.set(relationKey, relationExists);
            }
            if (
              relation &&
              !exists(
                canonicalJson(["relation", relationKey, sqlValue(row.owner), typeof value, value]),
                () =>
                  relationExists?.get(row.owner, typeof value === "number" ? BigInt(value) : value)
              )
            )
              throw new Error(`JSON 复制引用不属于当前拥有者: ${table.name}.${field.id}`);
            return { table: target.name, key: "validation", birth: "validation" };
          });
    }
  for (const table of profile.tables)
    for (const field of table.fields) {
      if (tables && !tables.has(table.name)) continue;
      const reference = field.reference;
      if (
        !reference ||
        reference.required === false ||
        (!reference.variants &&
          table.foreignKeys.some(
            key =>
              key.targetTable === reference.table &&
              canonicalJson(key.columns) === canonicalJson(field.columns) &&
              canonicalJson(key.targetColumns) === canonicalJson(reference.columns)
          ))
      )
        continue;
      const variants: [string | undefined, string][] = reference.variants
        ? Object.entries(reference.variants).filter(
            (entry): entry is [string, string] => entry[1] !== null
          )
        : [[undefined, reference.table]];
      for (const [kind, target] of variants) {
        const selected = changedRows?.get(table.name);
        const arguments_: ReturnType<typeof bindValue>[] = [];
        const present = field.columns.map(column => `child.${quoteIdentifier(column)} IS NOT NULL`);
        if (kind !== undefined && reference.discriminator) {
          present.push(`child.${quoteIdentifier(reference.discriminator)} IS ?`);
          arguments_.push(kind);
        }
        for (const empty of reference.emptyValues ?? []) {
          present.push(
            `NOT(${field.columns
              .map((column, index) => {
                const value = empty[index];
                if (!value) throw new Error("空引用列数不匹配");
                arguments_.push(bindValue(value));
                return `child.${quoteIdentifier(column)} IS ?`;
              })
              .join(" AND ")})`
          );
        }
        const match = reference.columns
          .map(
            (column, index) =>
              `parent.${quoteIdentifier(column)} IS child.${quoteIdentifier(field.columns[index] ?? "")}`
          )
          .join(" AND ");
        const read = physicalStatement(
          db,
          `SELECT 1 FROM ${quoteIdentifier(table.name)} AS child WHERE ${present.join(" AND ")}${selected ? ` AND ${table.primaryKey.map(column => `child.${quoteIdentifier(column)} IS ?`).join(" AND ")}` : ""} AND NOT EXISTS(SELECT 1 FROM ${quoteIdentifier(target)} AS parent WHERE ${match}) LIMIT 1`
        );
        for (const key of selected ?? [undefined])
          if (read.get(...arguments_, ...(key?.map(bindValue) ?? [])))
            throw new Error(`复制引用目标不存在: ${table.name}.${field.id}`);
      }
    }
}
