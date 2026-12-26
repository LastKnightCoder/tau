import type {
  LogicalRow,
  ReplicaReferenceInput,
  ReplicationProfile,
  RowReference,
  SqlValue,
} from "@tau/db-schema/replication";
import {
  canonicalJson,
  compareText,
  entityKey,
  naturalRowKey,
  readLogicalRows,
  referenceKey,
  sqlValue,
  valueReferences,
} from "@tau/db-schema/replication";
import type Database from "better-sqlite3";
import { Buffer, decodeUtf8, encodeUtf8, isReplicaBytes } from "./bytes";
import type { CodecRowAdmissions } from "./codec-admissions";
import type { NativeScalar } from "./driver";
import type { IdentityBinding, PhysicalLookup } from "./physical";
import { decodeStoredRow, encodeStoredRow, type StoredReplicaRow } from "./row-encoding";
import type { ReplicaReferenceIndex } from "./reference-index";
import { replicaWork } from "./diagnostics";
import { sameLogicalRow } from "./installation-scope";
import { ReplicaRowRecords } from "./row-records";
import { readReplicaRowWitness, replicaRowWitnesses } from "./row-witness";
import { decodeStoredKey } from "./stored-values";
import { storedPayloadSizeSql } from "./stored-payload";

export const ROW_STORAGE_FORMAT = Buffer.from("replica-rows-v3");
// 旧版只理解完整历史，不能让它把截断的后续事件从原点再执行一遍。
export const ARCHIVE_ROW_STORAGE_FORMAT = Buffer.from("replica-rows-v3-archive-v1");
/** 先读取长度再取载荷，行数相同的大历史页不能突破原生传输预算。 */
export function replicaRowsPageSql(
  projection: "baseline" | "COALESCE(materialized,baseline)" | "materialized",
  size: number,
  after?: string,
  range?: readonly [string, string]
): string {
  if (
    !["baseline", "COALESCE(materialized,baseline)", "materialized"].includes(projection) ||
    !Number.isSafeInteger(size) ||
    size < 1 ||
    size > 1000 ||
    (after !== undefined && typeof after !== "string")
  )
    throw new Error("复制分页参数无效");

  if (projection !== "baseline" || range || (after !== undefined && !/^(0|[1-9]\d*)$/.test(after)))
    throw new Error("复制基线分页参数无效");
  if (after !== undefined && BigInt(after) > 9223372036854775807n)
    throw new Error("复制基线分页游标超出范围");
  const cursor = after === undefined ? "" : `AND baseline_order>CAST('${after}'AS INTEGER)`;
  return `WITH candidates AS MATERIALIZED (
      SELECT id,baseline_order,${storedPayloadSizeSql("baseline")} AS bytes FROM replica_rows
      WHERE baseline IS NOT NULL AND baseline_order IS NOT NULL ${cursor} ORDER BY baseline_order LIMIT ${size}
    ),bounded AS(SELECT id,SUM(bytes+1)OVER(ORDER BY baseline_order)AS bytes FROM candidates)
    SELECT i.row_key AS encoded,i.table_name,r.baseline AS payload,CAST(r.baseline_order AS TEXT)AS cursor
    FROM replica_rows r JOIN replica_identity i ON i.id=r.id WHERE r.id IN(
      SELECT id FROM bounded WHERE bytes<=${4 * 1024 * 1024 - 1} OR id=(SELECT id FROM candidates ORDER BY baseline_order LIMIT 1)
    )ORDER BY r.baseline_order`;
}

export interface AuditCursor {
  after?: bigint;
  readonly keys: Map<LogicalRow, Uint8Array>;
}
/** 逻辑版本按行耐久保存，普通写入不重写全库状态大对象。 */
export class ReplicaRows {
  private dictionaryId: string | undefined;
  private dictionaryBytes: Buffer | undefined;
  private readonly records: ReplicaRowRecords;
  constructor(
    readonly db: Database.Database,
    readonly profile: ReplicationProfile,
    private readonly readRows?: (input: unknown, kind: "baseline" | "current") => LogicalRow[],
    private readonly checkpointIdentity?: () => string,
    private readonly referenceIndex?: ReplicaReferenceIndex
  ) {
    this.records = new ReplicaRowRecords(db);
  }
  private dictionary = (): Buffer | undefined => {
    let id = this.checkpointIdentity?.();
    if (id === undefined) {
      if (this.dictionaryId !== undefined) return this.dictionaryBytes;
      let bytes = this.db
        .prepare("SELECT checkpoint FROM replica_state WHERE id='main'")
        .pluck()
        .get();
      if (bytes === undefined) {
        const staged = this.db
          .prepare(
            "SELECT encoding_id,payload FROM replica_inbox WHERE encoding_id GLOB 'bootstrap:*' AND status='received' LIMIT 2"
          )
          .all() as { encoding_id: string; payload: Uint8Array }[];
        if (staged.length > 1) throw new Error("复制检查点接纳头部不唯一，原材料保留");
        const pending = staged[0];
        if (pending) {
          const receipt: unknown = JSON.parse(decodeUtf8(pending.payload));
          const header: unknown =
            receipt && typeof receipt === "object" ? Reflect.get(receipt, "header") : undefined;
          if (
            !header ||
            typeof header !== "object" ||
            typeof Reflect.get(header, "id") !== "string" ||
            pending.encoding_id !== `bootstrap:${Reflect.get(header, "id")}`
          )
            throw new Error("复制检查点接纳头部无效，原材料保留");
          bytes = encodeUtf8(canonicalJson(header));
        }
      }
      if (bytes === undefined) return;
      if (!(isReplicaBytes(bytes) || Buffer.isBuffer(bytes))) throw new Error("复制检查点头部损坏");
      const value: unknown = JSON.parse(decodeUtf8(bytes));
      if (!value || typeof value !== "object" || typeof Reflect.get(value, "id") !== "string")
        throw new Error("复制检查点身份缺失");
      id = Reflect.get(value, "id") as string;
    }
    if (id !== this.dictionaryId) {
      this.dictionaryId = id;
      this.dictionaryBytes = encodeUtf8(id);
    }
    return this.dictionaryBytes;
  };
  private decode(record: StoredReplicaRow, kind: "baseline" | "current" = "current"): LogicalRow {
    const input = [this.decodeRaw(record)];
    const row = (
      this.readRows ? this.readRows(input, kind) : readLogicalRows(input, this.profile)
    )[0];
    if (!row) throw new Error("复制行状态丢失");
    return row;
  }
  private decodeRaw(record: StoredReplicaRow): unknown {
    const work = replicaWork(this.db);
    work.decodedRows++;
    work.decodedRowBytes += record.payload.byteLength;
    return decodeStoredRow(
      record,
      this.dictionary,
      0xffffffff,
      replicaRowWitnesses(this.db)?.restore
    );
  }
  private encode(row: LogicalRow, kind: "baseline" | "current"): Buffer {
    return (
      replicaRowWitnesses(this.db)?.encode(row, kind) ?? encodeStoredRow(row, this.dictionary())
    );
  }
  current(ref: RowReference): LogicalRow | undefined {
    const row = this.records.get(ref, "COALESCE(materialized,baseline)");
    return row && this.decode(row);
  }
  baseline(ref: RowReference): LogicalRow | undefined {
    const row = this.records.get(ref, "baseline");
    return row && this.decode(row, "baseline");
  }
  baselineRecord(ref: RowReference, maxBytes: number): StoredReplicaRow | undefined {
    const bytes = this.records.size(ref, "baseline");
    if (bytes === undefined) return;
    if (bytes < 1n || bytes > BigInt(maxBytes)) throw new Error("复制原基线载荷超过读取预算");
    return this.records.get(ref, "baseline");
  }
  retainFullSnapshot(ref: RowReference): void {
    if (!this.db.inTransaction) throw new Error("未知状态的逻辑原件保全需要外层事务");
    const record = this.records.pair(ref, true);
    if (!record) return;
    const expand = (payload: Buffer | null) =>
      payload && readReplicaRowWitness(payload)
        ? encodeStoredRow(this.decodeRaw({ ...record, payload }) as LogicalRow, this.dictionary())
        : payload;
    const baseline = expand(record.baseline),
      materialized = expand(record.materialized);
    if (baseline !== record.baseline || materialized !== record.materialized)
      this.records.update(ref, baseline, materialized);
  }
  currentCount(): number {
    return this.records.count("current");
  }
  byReference(ref: RowReference): IdentityBinding | undefined {
    return this.records.identities.byReference(ref);
  }
  byReferences(refs: readonly RowReference[]): IdentityBinding[] {
    return this.records.identities.byReferences(refs);
  }
  baselineCount(): number {
    return this.records.count("baseline");
  }
  *baselinePages(size = 500, table?: string): Generator<LogicalRow[]> {
    yield* this.pages("baseline", size, table);
  }
  /** 分配阶段无需展开自然键载荷，安装阶段仍逐行核验全量基线。 */
  *allocationPages(tables: ReadonlySet<string>): Generator<LogicalRow[]> {
    for (const records of this.records.pages("baseline", 500)) {
      const selected = records.filter(record => tables.has(record.table_name));
      if (selected.length) yield selected.map(record => this.decode(record, "baseline"));
    }
  }
  *currentPages(size = 500, table?: string): Generator<LogicalRow[]> {
    yield* this.pages("COALESCE(materialized,baseline)", size, table);
  }
  *rollupPages() {
    // 原行沿用首次接纳顺序，新增行附在末尾，恢复差异后仍能逐页核验原检查点。
    for (const kind of ["rollupBaseline", "rollupCreated"] as const)
      for (const page of this.records.pages(kind, 500))
        yield page.map(record => {
          // 轻量见证依赖物理行和来源表，复用分页前仍须逐行核对。
          const witness = readReplicaRowWitness(record.payload);
          const restored = witness && this.decode(record);
          return {
            record,
            size: witness?.bytes ?? record.payload.length,
            read: () => restored ?? this.decode(record),
          };
        });
  }
  /** 全范围只读核验不依赖引用排序，连续读取避免每页重新查询逻辑索引。 */
  *scanCurrentPages(
    size = 500,
    bindings?: IdentityBinding[],
    byteLimit = 4 * 1024 * 1024,
    cursor?: AuditCursor
  ): Generator<LogicalRow[]> {
    if (
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > 1000 ||
      !Number.isSafeInteger(byteLimit) ||
      byteLimit < 1 ||
      byteLimit > 4 * 1024 * 1024
    )
      throw new Error("复制分页大小无效");
    const projection = "COALESCE(materialized,baseline)",
      records = this.records.scan(
        projection,
        undefined,
        undefined,
        false,
        !!bindings,
        cursor
      ) as Iterable<
        StoredReplicaRow & { id: bigint; bytes: bigint; local_key?: Uint8Array | null }
      >;
    let page: LogicalRow[] = [],
      bytes = 0;
    for (const record of records) {
      const length = Number(record.bytes);
      if (!Number.isSafeInteger(length) || length < 1) throw new Error("复制行长度无效");
      if (page.length && (page.length === size || bytes + length + 1 > byteLimit - 1)) {
        yield page;
        if (bindings) bindings.length = 0;
        cursor?.keys.clear();
        page = [];
        bytes = 0;
      }
      const row = this.decode(record);
      // 沿同一身份连接读取本机键，避免核验每行时再随机查一次引用索引。
      if (cursor) {
        if (
          typeof record.id !== "bigint" ||
          (cursor.after !== undefined && record.id <= cursor.after)
        )
          throw new Error("复制核验游标无效");
        cursor.after = record.id;
      }
      if (bindings && record.local_key != null && record.row_key === referenceKey(row.ref)) {
        bindings.push({ ref: row.ref, local: decodeStoredKey(record.local_key) });
        if (isReplicaBytes(record.local_key)) cursor?.keys.set(row, record.local_key);
      }
      page.push(row);
      bytes += length + 1;
    }
    if (page.length) yield page;
  }
  *modifiedRows(): Generator<LogicalRow> {
    for (const page of this.pages("materialized", 64)) yield* page;
  }
  *inTable(table: string): Generator<LogicalRow> {
    for (const page of this.pages("COALESCE(materialized,baseline)", 500, table)) yield* page;
  }
  private *pages(
    projection: "baseline" | "COALESCE(materialized,baseline)" | "materialized",
    size: number,
    table?: string,
    key?: string
  ): Generator<LogicalRow[]> {
    for (const page of this.records.pages(projection, size, table, key))
      yield page.map(row => this.decode(row, projection === "baseline" ? "baseline" : "current"));
  }
  stage(rows: readonly LogicalRow[]): number {
    let count = 0,
      ordinal = this.records.nextBaseline();
    for (const row of rows) {
      const known = this.records.get(row.ref, "baseline");
      if (known) {
        if (canonicalJson(this.decodeRaw(known)) !== canonicalJson(row))
          throw new Error("重复的检查点行内容不同，保留已接纳数据");
      } else {
        // 不可变行装入后将转成物理见证，接纳期间仍保留可校验、可续传的完整原文。
        const temporary = replicaRowWitnesses(this.db)?.tables.includes(row.ref.table);
        const bytes = temporary
          ? encodeStoredRow(row, undefined, true)
          : this.encode(row, "baseline");
        this.records.write(row.ref, "baseline", bytes, ordinal++);
        count++;
      }
    }
    return count;
  }
  all(kind: "baseline" | "current"): LogicalRow[] {
    if (kind === "baseline") return [...this.baselinePages()].flat();
    return [...this.records.scan("COALESCE(materialized,baseline)")]
      .map(row => this.decode(row, kind))
      .sort((a, b) => compareText(referenceKey(a.ref), referenceKey(b.ref)));
  }
  lifetimes(ref: Pick<RowReference, "table" | "key">): LogicalRow[] {
    return [...this.records.scan("COALESCE(materialized,baseline)", ref.table, ref.key)].map(row =>
      this.decode(row)
    );
  }
  binding(table: string, key: readonly SqlValue[]): IdentityBinding | undefined {
    return this.records.identities.binding(table, key);
  }
  *deletionOwners(
    targets: ReadonlyMap<string, RowReference>,
    lookup = this.referenceIndex?.ownerLookup()
  ): Generator<LogicalRow> {
    if (!targets.size) return;
    const uncovered = new Set<string>();
    const indexed = new Map<string, RowReference>();
    for (const ref of targets.values()) {
      const owners = lookup?.(ref);
      if (!owners) uncovered.add(ref.table);
      else for (const owner of owners) indexed.set(referenceKey(owner), owner);
    }
    for (const table of this.profile.tables) {
      const reads = table.fields.flatMap(
        field =>
          field.codecReferences
            ?.filter(reference => reference.required)
            .map(reference => reference.targetTable) ?? []
      );
      if (!reads.length) continue;
      const relevant = (row: LogicalRow) =>
        !row.deleted &&
        table.fields.some(field => {
          const value = field.codecReferences && row.fields[field.id]?.value;
          return (
            value &&
            valueReferences(value).some(
              reference => reference.required && targets.has(referenceKey(reference.target))
            )
          );
        });
      if (reads.some(target => uncovered.has(target))) {
        // 没有目标索引时每张读取表只扫一次，覆盖同批全部删除。
        const work = replicaWork(this.db);
        work.referenceScans++;
        for (const row of this.inTable(table.name)) {
          work.referenceRows++;
          if (relevant(row)) yield row;
        }
      } else {
        for (const ref of indexed.values()) {
          if (ref.table !== table.name) continue;
          replicaWork(this.db).referenceRows++;
          const row = this.current(ref);
          if (!row) throw new Error("REPLICA_REFERENCE_INVALID");
          if (relevant(row)) yield row;
        }
      }
    }
  }
  // 只允许从已核验的只读祖先解析主键。不能把这些行加入本轮的删除、分配或写回范围。
  ancestorLookup(keys?: ReadonlySet<string>): PhysicalLookup | undefined {
    if (!keys?.size) return;
    return {
      row: ref => (keys.has(referenceKey(ref)) ? this.current(ref) : undefined),
      binding: ref => (keys.has(referenceKey(ref)) ? this.byReference(ref) : undefined),
    };
  }
  private *ownersByKey(table: string, keys: readonly NativeScalar[][]) {
    for (const key of keys) {
      const binding = this.binding(table, key.map(sqlValue));
      const row = binding && this.current(binding.ref);
      if (row) yield row;
    }
  }
  relevant(
    events: readonly ReplicaReferenceInput[],
    previousRows: Iterable<LogicalRow> = [],
    admissions?: CodecRowAdmissions,
    verifiedAppend = false,
    useReferenceIndex = false,
    stageReplayFields?: (row: LogicalRow) => void,
    deferredCurrent?: Set<string>
  ): {
    baseline: LogicalRow[];
    current: LogicalRow[];
    incoming: ReadonlySet<string>;
    bindings: IdentityBinding[];
    ancestors?: ReadonlySet<string>;
  } {
    let owners: ReturnType<ReplicaReferenceIndex["ownerLookup"]> | null;
    const lookup = (ref: RowReference) => {
      if (owners === undefined)
        owners = useReferenceIndex ? (this.referenceIndex?.ownerLookup() ?? null) : null;
      return owners?.(ref);
    };
    const validationReads = admissions?.readOwners ?? new Map<string, ReadonlySet<string>>();
    const validationBacklinks = new Map<string, RowReference[]>();
    const scanned = new Set<string>();
    const lookups = new Map<string, number>();
    const validationOwners = (ref: RowReference, binding: IdentityBinding | undefined) => {
      const direct: RowReference[] = [];
      let indexed: readonly RowReference[] | undefined;
      // 多态读取按目标分区，其他读取方只在首次命中时展开一次。
      for (const [owner, reads] of validationReads) {
        if (scanned.has(owner) || !reads.has(ref.table)) continue;
        const partition = canonicalJson([owner, ref.table]);
        if (scanned.has(partition)) continue;
        // 反向遍历只收必需引用。纯弱引用的读取方仍由提交时的行校验检查。
        const table = this.profile.tables.find(table => table.name === owner);
        const fields = table?.fields.filter(
          field =>
            field.reference?.table === ref.table ||
            Object.values(field.reference?.variants ?? {}).includes(ref.table) ||
            field.jsonReferences?.some(
              reference =>
                reference.required !== false &&
                (reference.targetTable === ref.table ||
                  Object.values(reference.variants ?? {}).includes(ref.table))
            ) ||
            field.codecReferences?.some(
              reference => reference.required && reference.targetTable === ref.table
            )
        );
        if (fields?.length === 0) {
          scanned.add(partition);
          continue;
        }
        // 单列主键引用可由本机绑定精确定位；多路径、无绑定及批量重放保留分区扫描。
        const field = fields?.length === 1 ? fields[0] : undefined;
        // 历史资源等读取方以完整引用作唯一自然键，未分配本机地址时也能查齐所有生命期。
        if (
          table?.identity === "natural" &&
          table.keyFields.length === 1 &&
          table.keyFields[0] === field?.id &&
          field?.reference?.table === ref.table &&
          field.reference.required !== false &&
          !field.reference.discriminator &&
          !field.reference.variants &&
          !field.codec &&
          !field.codecReferences &&
          !field.jsonReferences &&
          !table.unorderedReferences?.length
        ) {
          const key = naturalRowKey(table, { [field.id]: { kind: "reference", target: ref } });
          for (const row of this.lifetimes({ table: owner, key }))
            if (!row.deleted) direct.push(row.ref);
          continue;
        }
        indexed ??= lookup(ref);
        if (indexed) {
          for (const candidate of indexed) {
            if (candidate.table !== owner) continue;
            replicaWork(this.db).referenceRows++;
            const row = this.current(candidate);
            if (!row) throw new Error("REPLICA_REFERENCE_INVALID");
            if (
              !row.deleted &&
              Object.values(row.fields).some(field =>
                valueReferences(field.value).some(
                  reference =>
                    reference.required && referenceKey(reference.target) === referenceKey(ref)
                )
              )
            )
              direct.push(row.ref);
          }
          continue;
        }
        const value = binding?.local.length === 1 ? binding.local[0] : undefined;
        const column = field?.columns.length === 1 ? field.columns[0] : undefined;
        const match =
          value &&
          column &&
          field?.reference?.variants &&
          !field.codecReferences &&
          !field.jsonReferences &&
          field.reference.columns.length === 1 &&
          (admissions?.hasVariantLookup(owner, column) || (lookups.get(partition) ?? 0) < 32) &&
          this.profile.tables.some(
            target =>
              target.name === ref.table &&
              target.primaryKey.length === 1 &&
              target.primaryKey[0] === field.reference?.columns[0]
          )
            ? { column, value }
            : undefined;
        const keys = admissions?.ownerKeys(owner, new Set([ref.table]), match);
        if (!match || !keys) scanned.add(keys ? partition : owner);
        else lookups.set(partition, (lookups.get(partition) ?? 0) + 1);
        const rows = keys ? this.ownersByKey(owner, keys) : this.inTable(owner);
        const work = replicaWork(this.db);
        if (!match || !keys) work.referenceScans++;
        for (const row of rows) {
          work.referenceRows++;
          if (row.deleted) continue;
          const targets = new Set<string>();
          for (const field of Object.values(row.fields))
            for (const reference of valueReferences(field.value))
              if (
                reference.required &&
                (keys ? ref.table === reference.target.table : reads.has(reference.target.table))
              )
                targets.add(referenceKey(reference.target));
          for (const key of targets) {
            const list = validationBacklinks.get(key) ?? [];
            list.push(row.ref);
            validationBacklinks.set(key, list);
          }
        }
      }
      return direct.concat(validationBacklinks.get(referenceKey(ref)) ?? []);
    };
    const queue: RowReference[] = [];
    const seen = new Set<string>();
    const enqueue = (ref: RowReference) => {
      const key = referenceKey(ref);
      if (seen.has(key)) return;
      seen.add(key);
      queue.push(ref);
    };
    const deletions = new Map<string, RowReference>();
    const incoming = new Set<string>();
    const births = new Set<string>();
    for (const event of events)
      for (const mutation of event.mutations) {
        enqueue(mutation.row);
        if (useReferenceIndex && mutation.kind === "create" && mutation.row.birth === event.id)
          births.add(referenceKey(mutation.row));
        if (mutation.kind === "create" || mutation.kind === "restore")
          incoming.add(referenceKey(mutation.row));
        if (mutation.kind === "delete") deletions.set(referenceKey(mutation.row), mutation.row);
        if (mutation.kind === "restore" && mutation.previous) enqueue(mutation.previous);
        if (mutation.kind !== "delete")
          for (const value of Object.values(mutation.fields))
            for (const reference of valueReferences(value)) enqueue(reference.target);
      }
    // 优先复用事件里的行地址，以免完整升级还为每个绑定保留一份重复地址。
    for (const row of previousRows) {
      enqueue(row.ref);
      for (const field of Object.values(row.fields))
        for (const reference of valueReferences(field.value)) enqueue(reference.target);
    }
    for (const owner of this.deletionOwners(deletions, lookup)) enqueue(owner.ref);
    const ancestors = new Set<string>();
    const roots = verifiedAppend ? new Set(queue.map(entityKey)) : undefined;
    const links = new Map<string, Set<string>>();
    if (verifiedAppend) {
      // 已验证的物理外键只读取目标主键。新增、修改及显式引用的每一代仍按原路径展开。
      for (const table of this.profile.tables) {
        if (
          table.identity !== "natural" ||
          table.hierarchy ||
          table.primaryKey.length !== 1 ||
          table.keyFields.length !== 1 ||
          !table.fields.some(
            field =>
              field.id === table.keyFields[0] &&
              !field.reference &&
              !field.codec &&
              field.columns.length === 1 &&
              field.columns[0] === table.primaryKey[0]
          )
        )
          continue;
        for (const field of table.fields) {
          const ref = field.reference;
          if (
            !ref ||
            field.codec ||
            field.codecReferences ||
            field.jsonReferences ||
            ref.table !== table.name ||
            ref.discriminator ||
            ref.variants ||
            ref.required === false ||
            ref.columns.length !== 1 ||
            ref.columns[0] !== table.primaryKey[0] ||
            field.columns.length !== 1 ||
            !table.foreignKeys.some(
              fk =>
                fk.targetTable === table.name &&
                fk.columns.length === 1 &&
                fk.columns[0] === field.columns[0] &&
                fk.targetColumns.length === 1 &&
                fk.targetColumns[0] === table.primaryKey[0]
            )
          )
            continue;
          const fields = links.get(table.name) ?? new Set<string>();
          fields.add(field.id);
          links.set(table.name, fields);
        }
      }
    }
    const baseline = new Map<string, LogicalRow>(),
      current = new Map<string, LogicalRow>(),
      bindings = new Map<string, IdentityBinding>();
    for (let index = 0; index < queue.length; index++) {
      const ref = queue[index];
      if (!ref) continue;
      const local = this.byReference(ref);
      // 已核验的旧行不能强引用尚未出现的生命期。同批引用已入队，旧生命期仍分别核对。
      if (
        local ||
        !births.has(referenceKey(ref)) ||
        this.records.get(ref, "COALESCE(materialized,baseline)")
      )
        for (const owner of validationOwners(ref, local)) enqueue(owner);
      if (local) {
        const id = referenceKey(ref);
        bindings.set(id, local);
        incoming.delete(id);
      }
      for (const value of this.records.scan(
        "COALESCE(materialized,baseline)",
        ref.table,
        ref.key,
        true
      ) as Iterable<StoredReplicaRow & { baseline: Buffer | null }>) {
        for (const [kind, bytes] of [
          ["baseline", value.baseline],
          ["current", value.payload],
        ] as const) {
          if (!bytes) continue;
          const row = this.decode({ ...value, payload: bytes }, kind),
            key = referenceKey(row.ref);
          if (kind === "current" && deferredCurrent) {
            const address = referenceKey(ref);
            deferredCurrent.add(key === address ? address : key);
          } else {
            stageReplayFields?.(row);
            const initial = kind === "current" && baseline.get(key);
            if (initial && sameLogicalRow(initial, row)) {
              current.set(key, initial);
              continue;
            }
            (kind === "baseline" ? baseline : current).set(key, row);
          }
          enqueue(row.ref);
          for (const [id, field] of Object.entries(row.fields)) {
            if (field.value.kind === "reference" && links.get(row.ref.table)?.has(id)) {
              const ref = field.value.target;
              const key = referenceKey(ref);
              if (
                ref.table === row.ref.table &&
                !roots?.has(entityKey(ref)) &&
                (ancestors.has(key) ||
                  (this.byReference(ref) && this.current(ref)?.deleted === false))
              ) {
                ancestors.add(key);
                continue;
              }
            }
            for (const reference of valueReferences(field.value)) enqueue(reference.target);
          }
        }
      }
    }
    const sorted = (rows: Iterable<LogicalRow>) =>
      [...rows].sort((left, right) => compareText(referenceKey(left.ref), referenceKey(right.ref)));
    for (const key of seen) ancestors.delete(key);
    return {
      baseline: sorted(baseline.values()),
      current: sorted(current.values()),
      incoming,
      bindings: [...bindings.values()],
      ancestors: ancestors.size ? ancestors : undefined,
    };
  }
  seed(rows: readonly LogicalRow[]): void {
    let ordinal = this.records.nextBaseline();
    for (const row of rows)
      this.records.write(row.ref, "baseline", this.encode(row, "baseline"), ordinal++);
  }
  save(rows: readonly LogicalRow[], insertedEvent?: string): void {
    for (const row of rows) {
      // 当前事务才插入的事件不可能出现在旧物化行或基线。依赖行仍须逐行对照。
      if (insertedEvent && Object.values(row.fields).some(field => field.event === insertedEvent)) {
        this.records.write(row.ref, "materialized", this.encode(row, "current"));
        continue;
      }
      const known = this.records.pair(row.ref);
      const canonical = known && canonicalJson(row);
      if (known && canonicalJson(this.decodeRaw(known)) === canonical) continue;
      const baseline =
        known?.baseline != null &&
        canonicalJson(this.decodeRaw({ ...known, payload: known.baseline })) === canonical;
      this.records.write(row.ref, "materialized", baseline ? null : this.encode(row, "current"));
    }
  }
  replace(rows: readonly LogicalRow[], scope?: ReadonlySet<string>): ReadonlySet<string> {
    const keep = new Set(rows.map(row => referenceKey(row.ref)));
    const created = scope
      ? [...scope].map(key => {
          const [table, key_, birth] = JSON.parse(key) as [string, string, string];
          return { table, key: key_, birth };
        })
      : this.records.created();
    const touched = new Set(rows.map(row => row.ref.table));
    for (const ref of created)
      if (!keep.has(referenceKey(ref))) {
        this.records.removeDerived(ref);
        touched.add(ref.table);
      }
    this.save(rows);
    return touched;
  }
}
