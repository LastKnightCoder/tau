import { Buffer } from "./bytes";
import { replicaDiagnosticId } from "./diagnostics";
import type Database from "better-sqlite3";
import {
  sqlValue,
  type ReplicationProfile,
  type RowReference,
  type TablePolicy,
  type ReplicaCodecs,
  type ReplicaLocalScope,
} from "@tau/db-schema/replication";
import { LocalRows } from "./local-rows";
import { capturedEffects, type CapturedRow, type ReplicaDriver, type NativeScalar } from "./driver";
import { quoteIdentifier } from "./catalog";
import { replicaDataChanges } from "./install-scope";

type CaptureSnapshot =
  | { verify(): void }
  | {
      readonly bytes: Uint8Array;
      take(): Buffer;
    };

export type ReplicaProjectionSource = "capture" | "materialization";
export interface ReplicaProjector {
  readonly tables: readonly string[];
  /** 每页只校验本笔 SQL 输入，排队期间尚无本笔的逻辑版本。 */
  validateQueued?(changes: readonly CapturedRow[]): void;
  /** 本机表读取依赖；未声明时保守重建。 */
  readonly localInputs?: readonly string[];
  /** 只有完整捕获行能确定影响范围时，才允许按行刷新本机依赖。 */
  canProjectLocalChange?(change: CapturedRow): boolean;
  /** 只有完全由这些投影列组成的更新，才可在未重算时接续已完成状态。 */
  readonly ignoredUpdateColumns?: Readonly<Record<string, readonly string[]>>;
  readonly refreshDay?: (previousDay?: string) => readonly string[];
  /** 捕获具有完整SQL改写集合；物化还可能只改变逻辑历史。 */
  apply(
    changedFacts: readonly CapturedRow[] | undefined,
    source?: ReplicaProjectionSource,
    logicalTables?: ReadonlySet<string>
  ): readonly string[];
}
export interface ProjectionInput {
  readonly version: object;
  readonly changed?: () => Iterable<RowReference>;
  /** 仅排队写入尚无本笔逻辑版本。缺少连续的队首记录时，确认后执行完整投影。 */
  readonly queued?: {
    readonly previous: readonly CapturedRow[] | undefined;
    defer(change: CapturedRow): void;
  };
}
export interface ReplicaProjectionScope {
  input?: () => ProjectionInput | undefined;
  /** 已由回执或隔离任务核验的来源仅在重新冷验时复查全局约束。 */
  onAudit?(check: () => void): void;
  onDocuments?(table: string, ids: ReadonlySet<string>): void;
  isLocal(table: string, key: readonly NativeScalar[]): boolean;
}
export type ReplicaProjectorFactory = (
  db: Database.Database,
  profile: ReplicationProfile,
  scope?: ReplicaProjectionScope
) => ReplicaProjector;

/** 派生表只在事实提交的原事务内重建，不成为另一份可竞争的用户事实。 */
export class ReplicaProjections {
  static readonly captureLimit = 16 * 1024 * 1024;
  readonly tables: readonly string[];
  readonly #projector: ReplicaProjector | undefined;
  #pending: boolean | { previousDay: string };
  #captured: CapturedRow[] = [];
  #capturedBytes = 0;
  #deferredTables?: ReadonlySet<string>;
  #local: LocalRows | undefined;
  #confirmed?: string;
  #input?: ProjectionInput;
  readonly #checks: (() => void)[] = [];
  changeset: Buffer | undefined;
  documentKeys: Readonly<Record<string, readonly string[]>> | undefined;
  constructor(
    private readonly driver: ReplicaDriver,
    private readonly profile: ReplicationProfile,
    policies: Readonly<Record<string, TablePolicy>>,
    create: ReplicaProjectorFactory | undefined,
    private readonly codecs: ReplicaCodecs = {},
    localScope: ReplicaLocalScope = {},
    deferChecks = false
  ) {
    this.#projector = create?.(driver.db, profile, {
      input: () => this.#input,
      onAudit: deferChecks ? check => this.#checks.push(check) : undefined,
      onDocuments: (table, ids) => {
        // 只用于缩小刷新候选。摘要碰撞至多多刷新一个会话，实际合并仍按文档身份核验。
        if (ids.size && ids.size <= 128)
          this.documentKeys = { ...this.documentKeys, [table]: [...ids].map(replicaDiagnosticId) };
      },
      isLocal: (name, key) => {
        const table = profile.tables.find(table => table.name === name);
        if (!table) return false;
        this.#local ??= new LocalRows(driver.db, profile, codecs, undefined, localScope);
        const row = this.#local.read(table, key);
        return row !== undefined && this.#local.isLocal(table, row);
      },
    });
    this.#pending = Boolean(this.#projector);
    const tables = this.#projector?.tables ?? [];
    if (
      !Array.isArray(tables) ||
      new Set(tables).size !== tables.length ||
      (this.#projector && !tables.length)
    )
      throw new Error("复制派生表集合无效");
    for (const table of tables) {
      if (
        typeof table !== "string" ||
        (policies[table]?.scope !== "projection" &&
          !Object.values(policies[table]?.columnScopes ?? {}).includes("projection") &&
          !profile.tables
            .find(item => item.name === table)
            ?.fields.some(field => field.codec && codecs[field.codec]?.projectedSql))
      )
        throw new Error(`复制派生端口只能更新已声明的投影表或投影列: ${table}`);
      const columns = driver.db.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as {
        pk: bigint;
      }[];
      if (!columns.some(column => column.pk > 0n)) throw new Error("复制派生表不存在或缺少主键");
    }
    this.tables = Object.freeze([...tables]);
  }
  auditSource() {
    for (const check of this.#checks) check();
  }
  validateQueued(changes: readonly CapturedRow[]) {
    this.#projector?.validateQueued?.(changes);
  }
  get pending() {
    return Boolean(this.#pending) || this.#captured.length > 0;
  }
  get fullRefreshPending() {
    return Boolean(this.#pending);
  }
  get ignoredUpdateColumns() {
    return this.#projector?.ignoredUpdateColumns;
  }
  queueDayRefresh(previousDay: string) {
    if (this.#pending && this.#projector?.refreshDay) this.#pending = { previousDay };
  }
  capturedScope() {
    if (this.#pending || !this.#captured.length) return;
    return { changes: this.#captured.slice(), bytes: this.#capturedBytes };
  }
  // 只有成功提交且下次起点仍一致时沿用派生计数。事务中断后不能沿用已修改过的集合。
  begin(stamp: string, changed?: ProjectionInput["changed"], queued?: ProjectionInput["queued"]) {
    const version = this.#confirmed === stamp && !this.pending ? this.#input?.version : undefined;
    this.#confirmed = undefined;
    this.#input = { version: version ?? {}, changed, queued };
  }
  complete(stamp?: string) {
    this.#confirmed = this.driver.db.inTransaction ? undefined : stamp;
    this.#input = this.#confirmed && this.#input ? { version: this.#input.version } : undefined;
    this.#pending = false;
    this.#captured = [];
    this.#capturedBytes = 0;
    this.#deferredTables = undefined;
  }
  observesLocalTables(changedTables: readonly string[]): boolean {
    const inputs = this.#projector?.localInputs;
    return Boolean(
      this.#projector &&
      (inputs === undefined || changedTables.some(table => inputs.includes(table)))
    );
  }
  invalidate(changedTables?: readonly string[]) {
    if (changedTables && !this.observesLocalTables(changedTables)) return;
    this.complete();
    this.#pending = Boolean(this.#projector);
  }
  queueCaptured(changes: readonly CapturedRow[], bytes: number) {
    this.#deferredTables = undefined;
    if (typeof this.#pending === "object" && changes.length) this.#pending = true;
    const projector = this.#projector;
    if (!projector || this.#pending) return;
    if (
      this.#capturedBytes + bytes > ReplicaProjections.captureLimit ||
      !projector.localInputs ||
      changes.some(
        change =>
          projector.localInputs?.includes(change.table) &&
          !projector.canProjectLocalChange?.(change)
      )
    )
      return this.invalidate();
    if (changes.every(change => this.ignoresUpdate(change))) return;
    this.#capturedBytes += bytes;
    for (const change of changes) this.#captured.push(change);
  }
  /** 连续队列已逐笔执行其他投影，单独补算时不必扫描无关的持有关系。 */
  queueDeferred(changes: readonly CapturedRow[], bytes: number) {
    this.queueCaptured(changes, bytes);
    if (!this.#pending && this.#captured.length === changes.length)
      this.#deferredTables = new Set(changes.map(change => change.table));
  }
  private ignoresUpdate(change: CapturedRow): boolean {
    if (change.operation !== "update" || change.retained) return false;
    const ignored = this.ignoredUpdateColumns?.[change.table];
    if (!ignored) return false;
    const table = this.profile.tables.find(item => item.name === change.table);
    if (!table || table.columns.length !== change.newValues.length) return false;
    return change.newValues.every((value, index) => {
      if (value === undefined) return true;
      const column = table.columns[index]?.name;
      return (
        !!column &&
        !change.primaryKey[index] &&
        table.columnScopes[column] === "projection" &&
        ignored.includes(column)
      );
    });
  }
  private facts(bytes: Uint8Array) {
    return this.factVersions(this.driver.inspect(bytes));
  }
  preservesFacts(changes: readonly CapturedRow[]): boolean {
    return changes.every(row => {
      const table = this.profile.tables.find(table => table.name === row.table);
      if (!table || row.operation !== "update") return false;
      const projected = row.newValues.every((value, index) => {
        if (value === undefined || row.primaryKey[index]) return true;
        const column = table.columns[index]?.name;
        if (!column) return false;
        if (table.columnScopes[column] === "projection") return true;
        const field = table.fields.find(field => field.columns.includes(column));
        return Boolean(field?.codec && this.codecs[field.codec]?.projectedSql);
      });
      return projected && this.factVersions([row]).length === 0;
    });
  }
  private factVersions(changes: readonly CapturedRow[]) {
    return changes.flatMap(row => {
      const table = this.profile.tables.find(table => table.name === row.table);
      const dynamic = new Set<string>();
      const fields =
        table?.fields.filter(field => field.codec && this.codecs[field.codec]?.projectedSql) ?? [];
      if (table && fields.length) {
        const key = table.primaryKey.map(column => {
          const index = table.columns.findIndex(item => item.name === column);
          return row.newValues[index] ?? row.oldValues[index];
        });
        const inputs = fields.map(field =>
          field.codec ? this.codecs[field.codec]?.captureColumns : undefined
        );
        const selected = inputs.every(names => names !== undefined)
          ? new Set(inputs.flat())
          : undefined;
        const columns = table.columns.flatMap((column, index) =>
          !selected || selected.has(column.name) ? [{ column, index }] : []
        );
        const missing = columns.filter(
          ({ index }) =>
            row.operation === "update" &&
            (row.oldValues[index] === undefined || row.newValues[index] === undefined)
        );
        const current = missing.length
          ? (this.driver.db
              .prepare(
                `SELECT ${missing.map(({ column }) => quoteIdentifier(column.name)).join(",")} FROM ${quoteIdentifier(table.name)} WHERE ${table.primaryKey.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`
              )
              .get(...key) as Record<string, NativeScalar> | undefined)
          : undefined;
        const complete = (items: CapturedRow["oldValues"]) =>
          Object.fromEntries(
            columns.map(({ column, index }) => {
              const value = items[index] === undefined ? current?.[column.name] : items[index];
              return [column.name, value === undefined ? sqlValue(null) : sqlValue(value)];
            })
          );
        const before = complete(row.oldValues),
          after = complete(row.newValues);
        for (const field of fields) {
          const projected = field.codec && this.codecs[field.codec]?.projectedSql;
          if (!projected) continue;
          if (
            (row.operation === "insert" || projected(before)) &&
            (row.operation === "delete" || projected(after))
          )
            for (const column of field.columns) dynamic.add(column);
        }
      }
      const ignored = (index: number) =>
        table?.columnScopes[table.columns[index]?.name ?? ""] === "projection" ||
        dynamic.has(table?.columns[index]?.name ?? "");
      if (
        row.operation === "update" &&
        !row.newValues.some(
          (value, index) => !row.primaryKey[index] && !ignored(index) && value !== undefined
        )
      )
        return [];
      return [{ ...row, projected: row.primaryKey.map((_, index) => ignored(index)) }];
    });
  }
  refreshDay(previousDay?: string): readonly string[] {
    const refresh = this.#projector?.refreshDay;
    if (!refresh) throw new Error("当前派生端口不支持跨日刷新");
    return this.applyChecked(() => refresh(previousDay));
  }
  apply(
    changedFacts: readonly CapturedRow[] | undefined,
    before?: CaptureSnapshot,
    logicalTables?: ReadonlySet<string>
  ): readonly string[] {
    this.documentKeys = undefined;
    const projector = this.#projector;
    const logicalRetention =
      changedFacts?.length === 0 &&
      logicalTables?.size &&
      this.profile.tables.some(
        table =>
          logicalTables.has(table.name) &&
          table.fields.some(field => field.codecReferences?.some(ref => ref.retains))
      );
    if (
      !logicalRetention &&
      typeof this.#pending === "object" &&
      changedFacts?.length === 0 &&
      before === undefined
    )
      return this.refreshDay(this.#pending.previousDay);
    if (!projector || (!this.pending && changedFacts?.length === 0 && !logicalRetention)) {
      this.changeset = undefined;
      return [];
    }
    // 直到原事务成功才清空，失败重试必须再次覆盖已接续的本机修改。
    const inputs =
      this.#pending || !changedFacts
        ? undefined
        : this.#captured.length
          ? [...this.#captured, ...changedFacts]
          : changedFacts;
    return this.applyChecked(
      () =>
        projector.apply(
          inputs,
          before === undefined ? "materialization" : "capture",
          this.pending
            ? changedFacts?.length === 0 && !logicalTables?.size
              ? this.#deferredTables
              : undefined
            : logicalTables
        ),
      before
    );
  }
  private applyChecked(
    project: () => readonly string[],
    before?: CaptureSnapshot
  ): readonly string[] {
    if (!this.driver.db.inTransaction) throw new Error("复制派生更新必须在原事务内执行");
    this.changeset = undefined;
    this.#local = undefined;
    let tables: readonly string[] = [];
    let missingReceipt = false;
    let changed = false;
    const schema = this.driver.db.pragma("schema_version", { simple: true });
    const changes = replicaDataChanges(this.driver.db);
    const apply = () => {
      const result = project();
      if (!Array.isArray(result) || result.some(table => !this.tables.includes(table)))
        throw new Error("复制派生更新未返回声明内的变更表");
      if (this.driver.db.pragma("schema_version", { simple: true }) !== schema)
        throw new Error("复制派生更新不能改变结构");
      changed = replicaDataChanges(this.driver.db) !== changes;
      missingReceipt = changed && !result.length;
      // 原业务可能已经写好投影，仍须保留其读取失效回执。
      tables = [...new Set(result)].sort();
    };
    if (before !== undefined) {
      apply();
      if ("verify" in before) before.verify();
      else {
        const after = before.take();
        if (!after.equals(before.bytes)) {
          const original = this.facts(before.bytes);
          const projected = this.facts(after);
          if (!capturedEffects(original)(projected))
            throw new Error("复制派生更新意外修改事实，原事务已拒绝");
        }
      }
    } else {
      this.driver.start(this.profile.tables.map(table => table.name));
      try {
        apply();
        const changeset = this.driver.take();
        if (this.facts(changeset).length) throw new Error("复制派生更新意外修改事实，原事务已拒绝");
        this.changeset = changeset;
      } finally {
        this.driver.stop();
      }
    }
    if (missingReceipt) throw new Error("复制派生更新遗漏变更表回执");
    return before === undefined && !changed ? [] : tables;
  }
}
