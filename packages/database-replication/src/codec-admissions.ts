import { isReplicaBytes, Buffer } from "./bytes";
import type Database from "better-sqlite3";
import { physicalStatement } from "./physical-statement";
import { replicaWork } from "./diagnostics";
import { createHash } from "./crypto";
import { LocalRows, type LocalRowsOptions } from "./local-rows";
import {
  canonicalJson,
  nativeValue,
  readSqlValue,
  sqlValue,
  type ReplicaCodecs,
  type ReplicaSqlRow,
  type ReplicationProfile,
  type SqlValue,
} from "@tau/db-schema/replication";
import type { CapturedRow, NativeScalar } from "./driver";
import { quoteIdentifier as q } from "./catalog";
import {
  CodecAdmissionMemo,
  admissionRowSignature,
  type AdmissionRead,
} from "./codec-admission-memo";

// 超出回执预算时只保留不命中的证明。命中必须回查，不能据此认可某一条引用。
const filterBytes = 8192;
const maxIndexBytes = 8 * 1024 * 1024;
function entryBytes(key: string, reads: ReadonlySet<string>) {
  let bytes = 256 + 4 * key.length;
  for (const read of reads) bytes += 192 + 2 * read.length;
  return bytes;
}
function readBits(key: string) {
  const hash = createHash("sha256").update(key).digest("hex");
  return [0, 4, 8].map(offset => Number.parseInt(hash.slice(offset, offset + 4), 16));
}
function rememberRead(bits: Uint8Array, key: string) {
  for (const i of readBits(key)) bits[i >>> 3] |= 1 << (i & 7);
}
interface AdmissionRange {
  start: readonly SqlValue[];
  end: readonly SqlValue[];
  bits: Uint8Array;
}
type AdmissionRanges = Map<string, AdmissionRange[] | null>;
type PriorReads = ReadonlySet<string> | Uint8Array;
function mayRead(prior: PriorReads, key: string) {
  return isReplicaBytes(prior)
    ? readBits(key).every(i => prior[i >>> 3] & (1 << (i & 7)))
    : prior.has(key);
}

const inserted = Symbol("replica-inserted");
export const updatedColumns = Symbol("replica-updated-columns");
export interface ReplicaRowAddress {
  readonly table: string;
  readonly key: readonly SqlValue[];
  readonly [inserted]?: true;
  readonly [updatedColumns]?: ReadonlySet<string>;
}
export type ReplicaAdmissionRead = (input: {
  readonly owner: ReplicaRowAddress;
  readonly target: ReplicaRowAddress;
  readonly row: ReplicaSqlRow | undefined;
}) => ReplicaSqlRow | undefined;
const addressKey = (address: ReplicaRowAddress) => canonicalJson([address.table, address.key]);
const bound = (value: SqlValue) => {
  const native = nativeValue(value);
  return isReplicaBytes(native) ? Buffer.from(native) : native;
};

export function codecAdmissionChanges(
  profile: ReplicationProfile,
  changes: readonly CapturedRow[]
): ReplicaRowAddress[] {
  return changes.flatMap(change => {
    const table = profile.tables.find(table => table.name === change.table);
    if (!table) return [];
    const updated =
      change.operation === "update" &&
      !change.retained &&
      change.newValues.length === table.columns.length &&
      change.oldValues.length === table.columns.length &&
      table.columns.every(
        (column, index) =>
          !column.primaryKey ||
          (change.oldValues[index] !== undefined && change.newValues[index] === undefined)
      )
        ? new Set(
            table.columns.flatMap((column, index) =>
              change.newValues[index] === undefined ? [] : [column.name]
            )
          )
        : undefined;
    return [change.oldValues, change.newValues].flatMap(values => {
      const key = table.primaryKey.map(
        column => values[table.columns.findIndex(item => item.name === column)]
      );
      return key.some(value => value === undefined)
        ? []
        : [
            {
              table: table.name,
              key: key.map(value => sqlValue(value as NativeScalar)),
              ...(change.operation === "insert" && !change.retained
                ? { [inserted]: true as const }
                : {}),
              ...(updated ? { [updatedColumns]: updated } : {}),
            },
          ];
    });
  });
}

/** 提交后登记读取依赖；纯校验只按输入与实际读取摘要复用，祖先改变仍重验引用者。 */
export class CodecRowAdmissions {
  readonly readOwners: ReadonlyMap<string, ReadonlySet<string>>;
  private readonly checks = new Map<string, { address: ReplicaRowAddress; reads: Set<string> }>();
  private readonly dependents = new Map<string, Set<string>>();
  private initialized = false;
  private retained = 0;
  private shared?: { current: ReturnType<CodecRowAdmissions["snapshot"]> };
  private readonly unindexed = new Set<string>();
  private readonly ranges: AdmissionRanges = new Map();
  private readonly priorReads = new Map<string, PriorReads>();
  private readonly validators: Map<string, NonNullable<ReplicaCodecs[string]["rowValidation"]>[]>;
  private readonly readStatements = new Map<string, Database.Statement>();
  constructor(
    private readonly db: Database.Database,
    private readonly profile: ReplicationProfile,
    private readonly codecs: ReplicaCodecs,
    private readonly localScope: LocalRowsOptions = {},
    private readonly readRow?: ReplicaAdmissionRead
  ) {
    this.validators = new Map(
      profile.tables.flatMap(table => {
        const rules = [
          ...new Set(
            table.fields.flatMap(field => {
              const rule = field.codec ? codecs[field.codec]?.rowValidation : undefined;
              return rule ? [rule] : [];
            })
          ),
        ];
        for (const rule of rules)
          if (
            !rule ||
            new Set(rule.reads).size !== rule.reads.length ||
            rule.reads.some(name => !profile.tables.some(table => table.name === name))
          )
            throw new Error("存储类型校验缺少已声明的事实表");
        return rules.length ? [[table.name, rules] as const] : [];
      })
    );
    this.readOwners = new Map(
      [...this.validators].map(([owner, rules]) => [
        owner,
        new Set(rules.flatMap(rule => rule.reads)),
      ])
    );
  }
  hasVariantLookup(owner: string, column: string) {
    const rules = this.validators.get(owner);
    return rules?.length === 1 && rules[0]?.readVariants?.lookup?.key === column;
  }
  ownerKeys(
    owner: string,
    targets?: ReadonlySet<string>,
    match?: { column: string; value: SqlValue }
  ) {
    const table = this.profile.tables.find(table => table.name === owner);
    if (!table) throw new Error("存储类型校验表缺失");
    const rules = this.validators.get(owner);
    const variants = rules?.length === 1 && rules[0]?.readVariants;
    if (!targets || !variants) return;
    if (table.identity !== "natural" || table.primaryKey[0] !== variants.column) return;
    const kinds = Object.entries(variants.targets)
      .filter(([, target]) => targets.has(target))
      .map(([kind]) => kind);
    if (!kinds.length) return;
    const columns = table.primaryKey.map(q);
    const select = `SELECT ${columns.join(",")} FROM ${q(owner)} WHERE ${columns[0]} IN (${kinds.map(() => "?").join(",")})${match ? ` AND ${q(match.column)} IS ?` : ""}`;
    const parameters = [...kinds, ...(match ? [bound(match.value)] : [])];
    // 逻辑回放须查齐已退役生命期，物理行准入则只读取仍在使用的身份。
    if (match && variants.lookup?.key === match.column) {
      const inactive = q(variants.lookup.inactive);
      return this.db
        .prepare(
          `${select} AND ${inactive} IS NULL UNION ALL ${select} AND ${inactive} IS NOT NULL`
        )
        .safeIntegers(true)
        .raw()
        .all(...parameters, ...parameters) as NativeScalar[][];
    }
    return this.db
      .prepare(select)
      .safeIntegers(true)
      .raw()
      .all(...parameters) as NativeScalar[][];
  }
  // 冷开没有内存反向索引。只在校验器能精确描述全部读取方时缩小扫描。
  private affectedOwners(owner: string, changes: readonly ReplicaRowAddress[]) {
    const rules = this.validators.get(owner);
    if (rules?.length !== 1 || !rules[0].cacheable) return;
    const { reads, readVariants, readChain } = rules[0];
    const changed = changes.filter(change => reads.includes(change.table));
    if (changed.some(row => row.key.length !== 1)) return;
    const table = this.profile.tables.find(t => t.name === owner)!;
    const columns = table.primaryKey.map(q).join(",");
    if (readVariants?.lookup) {
      const { key, inactive } = readVariants.lookup;
      const statement = physicalStatement(
        this.db,
        `SELECT ${columns} FROM ${q(owner)} WHERE ${q(readVariants.column)}=? AND ${q(key)} IS ? AND ${q(inactive)} IS NULL`,
        "array"
      );
      return changed.flatMap(change =>
        Object.entries(readVariants.targets).flatMap(([kind, target]) =>
          target === change.table
            ? (statement.all(kind, bound(change.key[0])) as NativeScalar[][])
            : []
        )
      );
    }
    if (!readChain || reads.length !== 1 || table.primaryKey.length !== 1) return;
    const target = this.profile.tables.find(t => t.name === reads[0]);
    if (!target || target.primaryKey.length !== 1) return;
    const name = q(target.name),
      key = q(target.primaryKey[0]);
    const previous = q(readChain.previous);
    const type = target.columns.find(c => c.name === target.primaryKey[0])?.type.toUpperCase();
    if (
      !target.columns.some(c => c.name === readChain.partition) ||
      !target.columns.some(c => c.name === readChain.previous) ||
      (type !== "TEXT" && type !== "INTEGER")
    )
      return;
    // 沿前驱键反查，不依赖写后的分区。原件删除或换分区时也要找到旧后继。
    const roots = new Set<string>();
    const partitions = new Set<string>();
    for (const address of changed) {
      const value = address.key[0];
      if (value.kind !== "integer" && value.kind !== "text") return;
      const partition = readChain.externalPartition?.(value);
      if (partition !== undefined) partitions.add(partition);
      if (value.kind.toUpperCase() !== type || value.value.includes("\0")) return;
      roots.add(value.value);
    }
    // 旁证键可独立删除，必须从键本身还原受影响的分区。
    const parameters = [JSON.stringify([...roots])];
    const extra = partitions.size
      ? `UNION SELECT ${key} FROM ${name} WHERE ${q(readChain.partition)} IN (SELECT value FROM json_each(?))`
      : "";
    if (partitions.size) parameters.push(JSON.stringify([...partitions]));
    return this.db
      .prepare(`
        WITH RECURSIVE affected(id) AS (
          SELECT CAST(value AS ${type}) FROM json_each(?)
          ${extra}
          UNION SELECT v.${key} FROM affected a CROSS JOIN ${name} v ON v.${previous}=a.id
        )
        SELECT ${columns} FROM ${q(owner)} WHERE ${columns} IN (SELECT id FROM affected)
      `)
      .safeIntegers(true)
      .raw()
      .iterate(...parameters) as Iterable<NativeScalar[]>;
  }
  private read(address: ReplicaRowAddress, projection?: readonly string[]) {
    const table = this.profile.tables.find(table => table.name === address.table);
    if (!table || address.key.length !== table.primaryKey.length)
      throw new Error("存储类型校验读取地址无效");
    const columns =
      projection &&
      table.columns
        .filter(column => !table.columnScopes[column.name] && projection.includes(column.name))
        .map(column => column.name);
    const shape = canonicalJson([table.name, columns ?? null]);
    let statement = this.readStatements.get(shape);
    if (!statement) {
      statement = this.db
        .prepare(
          `SELECT ${columns ? columns.map(q).join(",") || "1" : "*"} FROM ${q(table.name)} WHERE ${table.primaryKey.map(column => `${q(column)} IS ?`).join(" AND ")}`
        )
        .safeIntegers(true);
      this.readStatements.set(shape, statement);
    }
    const original = statement.get(...address.key.map(bound)) as
      | Record<string, NativeScalar>
      | undefined;
    return this.validationRow(table, original, columns);
  }
  private validationRow(
    table: ReplicationProfile["tables"][number],
    original?: Record<string, NativeScalar>,
    projection?: readonly string[]
  ) {
    const columns =
      projection ??
      table.columns.filter(column => !table.columnScopes[column.name]).map(column => column.name);
    const row =
      original &&
      Object.fromEntries(
        columns.map(column => {
          const value = original[column] ?? null;
          return [column, isReplicaBytes(value) ? new Uint8Array(value) : value];
        })
      );
    let sql: ReplicaSqlRow | undefined, signature: string | undefined;
    return {
      native: row,
      exists: row !== undefined,
      bytes: columns.reduce((size, column) => {
        const value = row?.[column];
        return (
          size +
          column.length * 2 +
          64 +
          (isReplicaBytes(value)
            ? value.byteLength * 5
            : typeof value === "string"
              ? value.length * 2
              : 16)
        );
      }, 64),
      sql() {
        if (!row) return;
        return (sql ??= Object.fromEntries(
          columns.map(column => [column, sqlValue(row[column] ?? null)])
        ));
      },
      signature() {
        return (signature ??= admissionRowSignature(row, columns));
      },
    };
  }
  get reusable() {
    return [...this.validators.values()].every(rules => rules.every(rule => rule.cacheable));
  }
  private exactKey(address: ReplicaRowAddress) {
    const table = this.profile.tables.find(t => t.name === address.table);
    if (!table || table.primaryKey.length !== address.key.length || /\bCOLLATE\b/i.test(table.sql))
      return false;
    return table.primaryKey.every((name, i) => {
      const type = table.columns.find(c => c.name === name)?.type.toUpperCase();
      return (
        (type === "INTEGER" && address.key[i].kind === "integer") ||
        (type === "TEXT" && address.key[i].kind === "text" && !address.key[i].value.includes("\0"))
      );
    });
  }
  // 本机写入只检查本次变化。缺少反查地址的读取方必须按变更范围回查。
  trackChanges(): void {
    this.invalidate();
    if (!this.reusable) return;
    for (const [owner, reads] of this.readOwners) if (reads.size) this.unindexed.add(owner);
    this.initialized = true;
  }
  // 仅从已核验的整库映像恢复读取关系。没有精确来源时，旧目标集合只证明未命中。
  restoreVerifiedImage(coverage?: unknown): void {
    this.trackChanges();
    if (!this.initialized) return;
    if (!Array.isArray(coverage)) return;
    try {
      for (const pair of coverage) {
        if (!Array.isArray(pair) || (pair.length !== 2 && pair.length !== 3)) throw new Error();
        const [owner, targets, sources] = pair;
        if (!this.unindexed.has(owner) || this.priorReads.has(owner)) throw new Error();
        if (typeof targets === "string" && pair.length === 2) {
          const bits = Buffer.from(targets, "base64");
          if (bits.length !== filterBytes || bits.toString("base64") !== targets) throw new Error();
          this.priorReads.set(owner, bits);
          continue;
        }
        if (!Array.isArray(targets)) throw new Error();
        const keys = new Set<string>();
        for (const target of targets) {
          if (typeof target !== "string") throw new Error();
          const [table, values] = JSON.parse(target);
          if (
            !this.readOwners.get(owner)?.has(table) ||
            !Array.isArray(values) ||
            !this.exactKey({ table, key: values.map(readSqlValue) }) ||
            addressKey({ table, key: values.map(readSqlValue) }) !== target
          )
            throw new Error();
          keys.add(target);
        }
        if (pair.length === 2) {
          this.priorReads.set(owner, keys);
          continue;
        }
        if (!Array.isArray(sources) || keys.size !== targets.length) throw new Error();
        for (const source of sources) {
          if (!Array.isArray(source) || source.length !== 2) throw new Error();
          const [raw, positions] = source;
          if (typeof raw !== "string" || !Array.isArray(positions) || !positions.length)
            throw new Error();
          const address = { table: owner, key: JSON.parse(raw).map(readSqlValue) };
          const id = addressKey(address);
          if (!this.exactKey(address) || canonicalJson(address.key) !== raw || this.checks.has(id))
            throw new Error();
          const reads = new Set<string>();
          for (const position of positions) {
            if (!Number.isSafeInteger(position) || position < 0 || position >= targets.length)
              throw new Error();
            const target = targets[position];
            keys.delete(target);
            reads.add(target);
            const owners = this.dependents.get(target) ?? new Set<string>();
            owners.add(id);
            this.dependents.set(target, owners);
          }
          this.retained += entryBytes(id, reads);
          if (this.retained > maxIndexBytes) throw new Error();
          this.checks.set(id, { address, reads });
        }
        if (keys.size) throw new Error();
        this.unindexed.delete(owner);
      }
    } catch {
      this.restoreVerifiedImage();
    }
  }
  missingCoverage() {
    return [...this.unindexed].filter(
      owner =>
        !this.sqlLookup(owner) &&
        !this.ranges.has(owner) &&
        this.validators.get(owner)?.every(rule => rule.cacheable) &&
        this.readOwners.get(owner)?.size
    );
  }

  // 只在同一只读快照上生成。每段只证明目标未被读取，命中仍走真实行校验。
  collectRanges(owners: readonly string[], check: () => void): AdmissionRanges {
    const result: AdmissionRanges = new Map();
    for (const owner of owners) {
      check();
      const table = this.profile.tables.find(item => item.name === owner);
      if (!table || !this.validators.has(owner)) throw new Error("REPLICA_PLAN_INVALID");
      const ranges: AdmissionRange[] = [];
      const count = Number(
        this.db
          .prepare(`SELECT count(*) FROM ${q(owner)}`)
          .pluck()
          .get()
      );
      const budget = Math.floor(maxIndexBytes / this.readOwners.size);
      let remaining = budget;
      let eligible = true;
      let index = 0,
        next = 0,
        lastBytes = 0;
      this.prepare(
        undefined,
        undefined,
        undefined,
        undefined,
        completed => {
          index = completed;
          if (completed % 128 === 0) check();
        },
        {
          owner,
          observe: (address, reads) => {
            if (!eligible || !reads.size) return;
            if (!this.exactKey(address)) {
              eligible = false;
              return;
            }
            let range = ranges.at(-1);
            const bytes = 128 + 2 * addressKey(address).length;
            const slots = Math.min(
              128 - ranges.length,
              Math.floor(remaining / (filterBytes + bytes * 2))
            );
            if (index >= next && slots > 0) {
              next = index + Math.max(16, Math.ceil((count - index) / slots));
              range = { start: address.key, end: address.key, bits: new Uint8Array(filterBytes) };
              ranges.push(range);
              remaining -= filterBytes + bytes * 2;
            } else {
              remaining += lastBytes - bytes;
              if (!range || remaining < 0) {
                eligible = false;
                return;
              }
              range.end = address.key;
            }
            lastBytes = bytes;
            for (const read of reads) {
              const [table, key] = JSON.parse(read);
              if (!this.exactKey({ table, key })) {
                eligible = false;
                return;
              }
              rememberRead(range.bits, read);
            }
          },
        }
      );
      result.set(owner, eligible ? ranges : null);
    }
    check();
    return result;
  }
  useRanges(ranges: AdmissionRanges) {
    for (const [owner, rows] of ranges) if (this.unindexed.has(owner)) this.ranges.set(owner, rows);
  }
  private rangeKeys(owner: string, changes: readonly ReplicaRowAddress[]) {
    const ranges = this.ranges.get(owner);
    if (!ranges || changes.some(change => !this.exactKey(change))) return;
    const table = this.profile.tables.find(item => item.name === owner);
    if (!table) throw new Error("存储类型校验表缺失");
    const columns = table.primaryKey.map(q).join(",");
    const row = `(${columns})`;
    const keys = `(${table.primaryKey.map(() => "?").join(",")})`;
    const matches = changes.map(change => readBits(addressKey(change)));
    const db = this.db;
    function* selected(parts: readonly AdmissionRange[]) {
      const select = db
        .prepare(`SELECT ${columns} FROM ${q(owner)} WHERE ${row} BETWEEN ${keys} AND ${keys}`)
        .safeIntegers(true)
        .raw();
      for (const range of parts) {
        if (!matches.some(bits => bits.every(bit => range.bits[bit >>> 3] & (1 << (bit & 7)))))
          continue;
        yield* select.iterate(...range.start.map(bound), ...range.end.map(bound)) as Iterable<
          NativeScalar[]
        >;
      }
    }
    return selected(ranges);
  }
  private sqlLookup(owner: string) {
    const rules = this.validators.get(owner);
    return (
      rules?.length === 1 &&
      rules[0].cacheable &&
      !!(rules[0].readVariants?.lookup || rules[0].readChain)
    );
  }
  coverage(index: ReturnType<CodecRowAdmissions["snapshot"]>) {
    if (!index) return;
    type Group = {
      targets: Map<string, number>;
      sources?: [string, number[]][];
      filter?: Uint8Array;
      targetBytes: number;
      sourceBytes: number;
    };
    const groups = new Map<string, Group>();
    const add = (group: Group, key: string) => {
      if (group.filter) {
        rememberRead(group.filter, key);
        return;
      }
      const position = group.targets.get(key);
      if (position !== undefined) return position;
      group.targetBytes += Buffer.byteLength(JSON.stringify(key)) + 1;
      if (group.targetBytes > 128 * 1024) {
        group.filter = new Uint8Array(filterBytes);
        for (const existing of group.targets.keys()) rememberRead(group.filter, existing);
        group.targets.clear();
        group.sources = undefined;
        rememberRead(group.filter, key);
        return;
      }
      group.targets.set(key, group.targets.size);
      return group.targets.size - 1;
    };
    for (const [owner, tables] of this.readOwners) {
      if (!tables.size || this.sqlLookup(owner)) continue;
      const prior = index.priorReads.get(owner);
      if (index.unindexed.has(owner) && !prior) continue;
      const group: Group = {
        targets: new Map(),
        sources: prior ? undefined : [],
        targetBytes: 0,
        sourceBytes: 0,
      };
      if (prior && isReplicaBytes(prior)) group.filter = Uint8Array.from(prior);
      else for (const key of prior ?? []) add(group, key);
      groups.set(owner, group);
    }
    if (!groups.size) return;
    for (const { address, reads } of index.checks.values()) {
      const group = groups.get(address.table);
      if (!group || !reads.size) continue;
      const positions: number[] = [];
      for (const key of reads) {
        const [table, values] = JSON.parse(key);
        if (!this.exactKey({ table, key: values })) {
          groups.delete(address.table);
          break;
        }
        const position = add(group, key);
        if (group.sources && position !== undefined) positions.push(position);
      }
      if (!group.sources || !groups.has(address.table)) continue;
      const raw = canonicalJson(address.key);
      group.sourceBytes += Buffer.byteLength(JSON.stringify(raw)) + positions.length * 8 + 8;
      if (group.sourceBytes > 128 * 1024 || !this.exactKey(address)) group.sources = undefined;
      else group.sources.push([raw, positions]);
    }
    // 先保留小表，避免大量历史或正文地址挤掉插件等可选读取的证明。
    const result: unknown[][] = [];
    let budget = 256 * 1024 - 2;
    for (const [owner, group] of [...groups].sort((a, b) => a[1].targetBytes - b[1].targetBytes)) {
      const targets = [...group.targets.keys()];
      let entry: unknown[] = group.sources ? [owner, targets, group.sources] : [owner, targets];
      const size = () => Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (size() > budget) entry = [owner, targets];
      if (group.filter || size() > budget) {
        const bits = group.filter ?? new Uint8Array(filterBytes);
        for (const key of targets) rememberRead(bits, key);
        entry = [owner, Buffer.from(bits).toString("base64")];
      }
      const bytes = size();
      if (bytes > budget) continue;
      result.push(entry);
      budget -= bytes;
    }
    return result;
  }
  snapshot() {
    return this.initialized && this.reusable
      ? {
          checks: this.checks,
          dependents: this.dependents,
          unindexed: this.unindexed,
          priorReads: this.priorReads,
        }
      : undefined;
  }
  // 同一资料库的另一观察只在接手续用时复制索引。当前观察修改索引前撤销借用。
  share() {
    return (this.shared ??= { current: this.snapshot() });
  }
  private revoke() {
    if (this.shared) this.shared.current = undefined;
    this.shared = undefined;
  }
  // 候选保存点可以回滚，不能让它修改原连接的已提交依赖。
  restore(snapshot: ReturnType<CodecRowAdmissions["snapshot"]>): void {
    if (snapshot?.checks === this.checks) return;
    this.invalidate();
    if (!snapshot) return;
    for (const owner of snapshot.unindexed) this.unindexed.add(owner);
    for (const [owner, targets] of snapshot.priorReads) this.priorReads.set(owner, targets);
    for (const [key, check] of snapshot.checks) {
      this.retained += entryBytes(key, check.reads);
      this.checks.set(key, check);
    }
    for (const [key, owners] of snapshot.dependents) this.dependents.set(key, new Set(owners));
    this.initialized = true;
  }
  invalidate(): void {
    this.revoke();
    this.initialized = false;
    this.retained = 0;
    this.unindexed.clear();
    this.ranges.clear();
    this.priorReads.clear();
    this.checks.clear();
    this.dependents.clear();
  }
  prepare(
    changes?: readonly ReplicaRowAddress[],
    snapshot?: LocalRows,
    preserved?: ReadonlyMap<string, ReadonlySet<string>>,
    verifiedExclusions?: ReadonlyMap<string, ReplicaRowAddress>,
    progress?: (completed: number) => void,
    supplement?: { owner: string; observe(address: ReplicaRowAddress, reads: Set<string>): void }
  ): () => void {
    if (!this.validators.size) return () => undefined;
    // 校验只读同一事务快照；下一次 prepare 重新读取，不能沿用旧祖先。
    const work = replicaWork(this.db);
    const memo = CodecAdmissionMemo.for(this.profile);
    let local = snapshot;
    const cache = new Map<string, { row: ReturnType<CodecRowAdmissions["read"]>; bytes: number }>();
    let cachedBytes = 0;
    const load = (address: ReplicaRowAddress, projection?: readonly string[]) => {
      const key = projection
          ? canonicalJson([address.table, address.key, projection])
          : addressKey(address),
        known = cache.get(key);
      if (known) {
        cache.delete(key);
        cache.set(key, known);
        return known.row;
      }
      work.admissionReads++;
      const row = this.read(address, projection),
        bytes = key.length * 2 + row.bytes;
      if (bytes <= 8 * 1024 * 1024) {
        cache.set(key, { row, bytes });
        cachedBytes += bytes;
        while (cachedBytes > 8 * 1024 * 1024) {
          const first = cache.entries().next().value;
          if (!first) break;
          cache.delete(first[0]);
          cachedBytes -= first[1].bytes;
        }
      }
      return row;
    };
    const affected = new Map<string, ReplicaRowAddress>(),
      full = !this.initialized || changes === undefined;
    const affectedReader = (owner: string, change: ReplicaRowAddress) => {
      if (!this.readOwners.get(owner)?.has(change.table)) return false;
      const updated = change[updatedColumns];
      const stable = preserved?.get(change.table);
      if (!updated && !stable && !change[inserted]) return true;
      const rules = this.validators.get(owner);
      if (!rules) throw new Error("存储类型校验规则缺失");
      return rules.some(
        rule =>
          rule.reads.includes(change.table) &&
          !(change[inserted] && rule.requiresExistingReads && rule.cacheable) &&
          ((!updated && !stable) ||
            !rule.cacheable ||
            !rule.readColumns ||
            rule.readColumns.some(name => (updated ? updated.has(name) : !stable?.has(name))))
      );
    };
    const scan = supplement
      ? [supplement.owner]
      : full
        ? [...this.validators.keys()]
        : [...this.unindexed].filter(owner =>
            changes.some(change => {
              if (!affectedReader(owner, change)) return false;
              const prior = this.priorReads.get(owner);
              return !prior || !this.exactKey(change) || mayRead(prior, addressKey(change));
            })
          );
    if (scan.length) memo.beginScan();
    const staged = new Map<
      string,
      { address: ReplicaRowAddress; reads: Set<string> } | undefined
    >();
    // 确认之前，候选只写自己的增量。超额时整份精确索引失效，不能留下部分覆盖。
    let remaining = maxIndexBytes - (full ? 0 : this.retained);
    const filters = new Map<string, Uint8Array | null>();
    const summarize = (owner: string, reads: Set<string>) => {
      if (!full || filters.get(owner) === null) return;
      const bits = filters.get(owner) ?? new Uint8Array(filterBytes);
      for (const read of reads) {
        const [table, key] = JSON.parse(read);
        if (!this.exactKey({ table, key })) {
          filters.set(owner, null);
          return;
        }
        rememberRead(bits, read);
      }
      filters.set(owner, bits);
    };
    const stage = (key: string, address: ReplicaRowAddress, reads: Set<string>) => {
      if (remaining >= 0) {
        remaining -= entryBytes(key, reads);
        if (remaining >= 0) {
          staged.set(key, { address, reads });
          return;
        }
        for (const prior of staged.values()) if (prior) summarize(prior.address.table, prior.reads);
        staged.clear();
      }
      summarize(address.table, reads);
    };
    let completed = 0;
    const check = (
      address: ReplicaRowAddress,
      original: ReturnType<CodecRowAdmissions["read"]>,
      unchangedOwner = false
    ) => {
      work.admissionRows++;
      const key = addressKey(address);
      const table = this.profile.tables.find(table => table.name === address.table)!;
      local ??= new LocalRows(this.db, this.profile, this.codecs, undefined, this.localScope);
      // 已核验分页镜像精确列出了未接管的本机行。仅在整张读取方表未改时复用其余行的归属，
      // 直接本机规则、原件值与实际依赖仍在当前事务逐项检查。
      const global = unchangedOwner && !!verifiedExclusions && !verifiedExclusions.has(key);
      if (
        !original.exists ||
        (original.native && local.isLocal(table, original.native, undefined, global))
      ) {
        if (!full && this.checks.has(key)) staged.set(key, undefined);
        return;
      }
      const reads = new Set<string>();
      for (const rule of this.validators.get(address.table) ?? []) {
        const key = rule.cacheable ? memo.key(rule, address, original.signature()) : undefined,
          known = key ? memo.get(key) : undefined;
        if (
          known &&
          known.reads.every(
            read => load(read.address, rule.readColumns).signature() === read.signature
          )
        ) {
          for (const read of known.reads) reads.add(addressKey(read.address));
          continue;
        }
        const recorded = new Map<string, AdmissionRead>();
        let missing = false;
        const result: unknown = rule.validate(original.sql() ?? {}, (table, key) => {
          if (!rule.reads.includes(table)) throw new Error("存储类型校验越出声明的读取范围");
          const target = { table, key };
          reads.add(addressKey(target));
          const value = load(target, rule.readColumns);
          if (!value.exists) missing = true;
          if (rule.cacheable)
            recorded.set(addressKey(target), {
              address: { table, key: key.map(value => ({ ...value })) },
              signature: value.signature(),
            });
          const originalRow = value.sql();
          const row =
            originalRow && rule.readColumns
              ? Object.fromEntries(rule.readColumns.map(name => [name, originalRow[name]]))
              : originalRow;
          return this.readRow ? this.readRow({ owner: address, target, row }) : row;
        });
        if (
          result &&
          (typeof result === "object" || typeof result === "function") &&
          "then" in result
        ) {
          // 当前调用已同步失败，消费异步尾部，避免进程出现未处理拒绝。
          void Promise.resolve(result).catch(() => undefined);
          throw new Error("存储类型校验必须同步完成");
        }
        if (missing && rule.requiresExistingReads)
          throw new Error("存储类型校验缺少必需的读取目标");
        if (key) memo.set(key, [...recorded.values()], scan.length > 0);
      }
      if (supplement) return supplement.observe(address, reads);
      if (reads.size && !this.sqlLookup(address.table)) stage(key, address, reads);
      else if (!full && this.checks.has(key)) staged.set(key, undefined);
    };
    const indexed: string[] = [];
    const targets = full ? undefined : new Set(changes.map(change => change.table));
    for (const name of scan) {
      const table = this.profile.tables.find(table => table.name === name);
      if (!table) throw new Error("存储类型校验表缺失");
      const subset =
        (full
          ? undefined
          : (this.affectedOwners(name, changes) ??
            this.rangeKeys(
              name,
              changes.filter(change => affectedReader(name, change))
            ))) ?? this.ownerKeys(name, targets);
      const order = supplement ? " ORDER BY " + table.primaryKey.map(q).join(",") : "";
      if (!subset) {
        work.fullOwnerScans++;
        indexed.push(name);
        // 重开后没有持久依赖证据时，顺序读出完整行，避免每个主键再随机回表。
        if (table.primaryKey.every(name => table.columns.find(c => c.name === name)?.notNull)) {
          const rows = this.db.prepare(`SELECT * FROM ${q(name)}${order}`).safeIntegers(true);
          for (const row of rows.iterate() as Iterable<Record<string, NativeScalar>>) {
            const key = table.primaryKey.map(column => sqlValue(row[column]));
            check(
              { table: name, key },
              this.validationRow(table, row),
              !!targets && !targets.has(name)
            );
            progress?.(++completed);
          }
          continue;
        }
      }
      const keys =
        subset ??
        (this.db
          .prepare(`SELECT ${table.primaryKey.map(q).join(",")} FROM ${q(name)}${order}`)
          .safeIntegers(true)
          .raw()
          .iterate() as Iterable<NativeScalar[]>);
      for (const row of keys) {
        const address = { table: name, key: row.map(value => sqlValue(value)) };
        if (full) {
          check(address, load(address));
          progress?.(++completed);
        } else affected.set(addressKey(address), address);
      }
    }
    if (!full)
      for (const address of changes) {
        const key = addressKey(address);
        if (this.validators.has(address.table)) affected.set(key, address);
        for (const dependent of this.dependents.get(key) ?? []) {
          const check = this.checks.get(dependent);
          if (check && affectedReader(check.address.table, address))
            affected.set(dependent, check.address);
        }
      }
    for (const [key, address] of affected) {
      if (staged.has(key)) continue;
      check(address, load(address));
      progress?.(++completed);
    }
    return () => {
      if (remaining < 0) {
        this.restoreVerifiedImage();
        for (const [owner, bits] of filters) if (bits) this.priorReads.set(owner, bits);
        return;
      }
      this.revoke();
      for (const owner of indexed) {
        if (this.sqlLookup(owner)) this.unindexed.add(owner);
        else this.unindexed.delete(owner);
        this.priorReads.delete(owner);
        this.ranges.delete(owner);
      }
      if (full) {
        this.retained = 0;
        this.checks.clear();
        this.dependents.clear();
      }
      for (const [key, next] of staged) {
        const prior = this.checks.get(key);
        if (prior) this.retained -= entryBytes(key, prior.reads);
        for (const dependency of prior?.reads ?? []) {
          const owners = this.dependents.get(dependency);
          owners?.delete(key);
          if (!owners?.size) this.dependents.delete(dependency);
        }
        this.checks.delete(key);
        if (!next) continue;
        this.retained += entryBytes(key, next.reads);
        this.checks.set(key, next);
        for (const dependency of next.reads) {
          const owners = this.dependents.get(dependency) ?? new Set<string>();
          owners.add(key);
          this.dependents.set(dependency, owners);
        }
      }
      this.initialized = true;
    };
  }
}
