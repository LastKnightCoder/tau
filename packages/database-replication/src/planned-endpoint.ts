import type { ReplicaArchiveState } from "./archive-coordinator";
import { inspectReplicaArchiveSource } from "./archive-inspection";
import type { ReplicaProgressListener } from "./progress";
import {
  intakeLimit,
  intakeBytes,
  peerIntakeLimit,
  smallPeerIntakeLimit,
  smallPeerBytes,
} from "./receive-window";
import type {
  LogicalRow,
  ReplicaCheckpoint,
  ReplicaCheckpointSource,
  ReplicaCodecs,
  ReplicaPublicationGroup,
  ReplicationProfile,
  TablePolicy,
} from "@tau/db-schema/replication";
import {
  REPLICA_METADATA,
  canonicalJson,
  decodeReplicaCheckpoint,
  encodeReplicaCheckpoint,
  nativeValue,
  readLogicalRows,
  readSqlValue,
  referenceKey,
} from "@tau/db-schema/replication";
import type Database from "better-sqlite3";
import { allocatorSequences, applyAllocatorSequences } from "./allocator-sequences";
import {
  readReplicaBacklog,
  replicaBacklogSql,
  type ReplicaBacklog,
  type ReplicaInputRetryMode,
} from "./backlog";
import { Buffer, isReplicaBytes } from "./bytes";
import type { CapturedSourceCommit } from "./captured-source";
import { replicaCascadeTables } from "./cascade-install";
import { readReplicaDelta, type ReplicaChangesetSource, type ReplicaDeltaSpool } from "./changeset";
import type { ReplicaTransferReceipt } from "./transfer-receipt";
import type { ReplicaCheckpointPublicationReceipt } from "./checkpoint-transfer";
import {
  ReplicaDiagnostics,
  replicaDiagnosticId,
  historyReplayBlocked,
  replicaDiagnosticError,
} from "./diagnostics";
import type { CapturedRow, ReplicaDriver } from "./driver";
import type { ReplicaFieldOriginalRequest } from "./field-original";
import { ReplicaFrameReader, type ReplicaFramePage } from "./frame-pages";
import { bytesHash } from "./objects";
import { standaloneImage } from "./physical";
import { ReplicaProfileHistory } from "./profile-history";
import type { PublicationFlushResult } from "./publication-queue";
import { queryReplicaReferenceBasis } from "./reference-storage";
import type { ReplicaResourceGcScope } from "./resource-gc";
import {
  readReplicaResourceCollectionHeld,
  replicaLocalCollectionGcPlanPages,
  replicaResourceGcHeldSql,
} from "./resource-gc-fence";
import {
  canTransitionReplicaResourceGc,
  inspectReplicaResourceGc,
  inspectReplicaResourceGcProbe,
  type ReplicaResourceGcParticipation,
  type ReplicaResourceGcRequest,
  type ReplicaResourceGcTransition,
  type ReplicaResourceGcTransitionResult,
} from "./resource-gc-participant";
import type { ReplicaRootContributor } from "./retention-roots";
import type {
  ReplicaRollupWitness,
  RollupReceiptOptions,
  RollupAdoption,
} from "./rollup-installation";
import type { ReplicaRollupPart } from "./rollup-transfer";
import { decodeStoredRow, type StoredReplicaRow } from "./row-encoding";
import { readReplicaRowWitness } from "./row-witness";
import { replicaRowsPageSql } from "./rows";
import {
  ReplicaStore,
  type ReplicaAdmittedPublication,
  type ReplicaCommitVerification,
  type ReplicaCommitted,
  type ReplicaConfiguration,
  type ReplicaStoreOptions,
} from "./store";
import { decodeStoredReference } from "./stored-values";
import type { ReplicaSchemaAnnouncement } from "./unknown-state";

export interface PlannedReplicaRetention {
  readonly local: ReplicaRootContributor;
  valid(): Promise<boolean>;
  close(): Promise<void>;
  transition?(input: ReplicaResourceGcTransition): Promise<ReplicaResourceGcTransitionResult>;
}

export interface PlannedReplicaEffects {
  publish(): void;
  discard(): void;
}
export interface PlannedReplicaCommit {
  readonly expected: string;
  readonly token: string;
  readonly bytes: Uint8Array;
  readonly sequences: Readonly<Record<string, string>>;
  readonly verification?: ReplicaCommitVerification;
}
export interface PlannedReplicaAccess {
  openReplayFields?(driver: ReplicaDriver): Promise<{
    stage(row: LogicalRow): void;
    check(): void;
    close(): void;
  }>;
  historyFailure?(
    driver: ReplicaDriver,
    token: string,
    context: string,
    save?: string
  ): Promise<string | undefined>;
  stream?: {
    create(): Promise<ReplicaDeltaSpool>;
    commit(input: {
      expected: string;
      changes: ReplicaChangesetSource;
      sequences: Readonly<Record<string, string>>;
    }): Promise<string | null>;
  };
  request(input: Readonly<Record<string, unknown>>): Promise<unknown>;
  createDriver(image: Uint8Array): ReplicaDriver;
  rewindIsolated?(driver: ReplicaDriver): boolean;
  openSnapshot?(): Promise<{ token: string; driver: ReplicaDriver }>;
  check(): void;
  /** stamp/query 与原生队列空检查必须在同一只读事务中完成。 */
  readonly checksPendingOnRead?: boolean;
  prepare?(advance: (input: CapturedSourceCommit) => boolean, previous?: string): Promise<void>;
  committed?(input: PlannedReplicaCommit): Promise<void>;
  effects?(database: Database.Database): PlannedReplicaEffects;
  retention?(token: string): Promise<PlannedReplicaRetention>;
  readonly allocators?: readonly string[];
}
interface NativePlanningCache {
  readonly isolated: boolean;
  readonly driver: ReplicaDriver;
  readonly store: ReplicaStore;
  token: string;
}

const pendingCapture = (error: unknown) =>
  /^(?:Error: )?REPLICA_CAPTURE_PENDING:/.test(
    error instanceof Error ? error.message : String(error)
  );

class InterruptedPageRead extends Error {
  constructor(
    readonly stamp: string,
    cause: unknown
  ) {
    super("读取水位时有新捕获", { cause });
  }
}

/** 模拟 WebView 与原生存储的隔离：规划在副本进行，原生只持有短 CAS 写事务。 */
export class PlannedReplicaEndpoint {
  readonly #trace: ReplicaDiagnostics;
  setDiagnosticRound(round: string) {
    this.#trace.setRound(round);
  }
  #queue: Promise<unknown> = Promise.resolve();
  #listeners = new Set<(change: ReplicaCommitted) => void>();
  profile!: ReplicationProfile;
  #checkpoint!: ReplicaCheckpoint;
  #archive?: import("./archive-boundary").ArchiveBoundary;
  async resetArchivePlanning() {
    await this.exclusive(async () => {
      this.discardCache();
      this.#receiptAttempt = undefined;
      this.#blocked = undefined;
      this.#archive = undefined;
    });
    await this.initialize();
  }
  archiveStart() {
    return this.#archive;
  }
  #history!: ReplicaProfileHistory;
  #cache: NativePlanningCache | undefined;
  #snapshots = 0;
  #receiptAttempt?: string;
  #blocked?: { token: string; context: string; code: string };
  #deltaBytes = 0;
  #staleCommits = 0;
  #captures = 0;
  get protocolEpoch(): number {
    return this.storeOptions.protocolEpoch ?? 1;
  }
  get compatibleReadEpochs(): readonly number[] {
    return this.storeOptions.compatibleReadEpochs ?? [];
  }
  constructor(
    private readonly access: PlannedReplicaAccess,
    readonly configuration: ReplicaConfiguration,
    readonly policies: Readonly<Record<string, TablePolicy>>,
    readonly codecs: ReplicaCodecs = {},
    readonly storeOptions: ReplicaStoreOptions = {}
  ) {
    this.#trace = storeOptions.diagnostics ?? new ReplicaDiagnostics(configuration);
  }
  async initialize(checkpoint?: ReplicaCheckpoint): Promise<void> {
    await this.mutate(
      async store => {
        this.profile = store.profile;
        this.#checkpoint = store.publicationCheckpointHeader();
        this.#archive = store.archiveStart();
        this.#history = new ReplicaProfileHistory(
          store.driver,
          store.profile,
          store.previousProfiles,
          this.codecs
        );
      },
      { checkpoint }
    );
  }
  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(operation);
    this.#queue = next.catch(() => undefined);
    return next;
  }
  get diagnostics() {
    return {
      snapshots: this.#snapshots,
      deltaBytes: this.#deltaBytes,
      staleCommits: this.#staleCommits,
      captures: this.#captures,
    };
  }
  get replayDiagnostics() {
    return this.#cache?.store.replayDiagnostics;
  }
  registerPublication(group: ReplicaPublicationGroup): Promise<void> {
    const frozen = structuredClone(group);
    return this.mutate(store => store.registerPublication(frozen));
  }
  publications(): Promise<ReplicaPublicationGroup[]> {
    return this.mutate(store => store.publications());
  }
  flushPublications(limit = 16): Promise<PublicationFlushResult> {
    return this.mutate(store => store.flushPublications(limit));
  }
  refreshProjections(): Promise<void> {
    return this.mutate(async store => {
      await store.preparePageFacts();
      if (!this.#cache?.isolated) store.refreshProjections();
    });
  }
  admitMaintenancePublication(input: unknown): Promise<ReplicaAdmittedPublication> {
    const frozen = structuredClone(input);
    return this.mutate(store => store.admitMaintenancePublication(frozen));
  }
  private discardCache(): void {
    const cache = this.#cache;
    this.#cache = undefined;
    if (cache?.driver.db.open) cache.store.close();
  }
  private closeDiscarded(close: () => void) {
    try {
      close();
    } catch (error) {
      // 已失效的分支共用页文件，清理失败不能覆盖原始错误或阻止按新水位重试。
      this.#trace.changed("commit", "rollback", { role: "candidate" }, error);
    }
  }
  private discardInvalidCache(driver?: ReplicaDriver) {
    this.closeDiscarded(() => {
      if (this.#cache) this.discardCache();
      else if (driver?.db.open) driver.close();
    });
  }
  private advanceCaptured = (input: CapturedSourceCommit): boolean => {
    const cache = this.#cache;
    if (!cache || cache.isolated) return false;
    if (cache.token !== input.expected || (cache.driver.pages && !cache.driver.pages.valid())) {
      this.discardInvalidCache();
      return false;
    }
    try {
      const { driver, store } = cache;
      const tables = this.access.allocators ?? [
        ...store.profile.tables.map(table => table.name),
        ...store.projectionTables,
        ...store.cascadeTables,
      ];
      const metadata: readonly string[] = REPLICA_METADATA.filter(
        name => !name.startsWith("replica_capture_") && name !== "replica_install_context"
      );
      const changes: CapturedRow[] = [];
      const unexpected = (bytes: Uint8Array, allowed: readonly string[]) =>
        driver.inspect(bytes).some(row => {
          changes.push(row);
          return !allowed.includes(row.table);
        });
      if (
        input.batches.reduce((sum, bytes) => sum + bytes.length, input.bytes.length) >
          64 * 1024 * 1024 ||
        input.batches.some(bytes => unexpected(bytes, tables)) ||
        unexpected(input.bytes, metadata)
      )
        throw new Error("已确认来源增量超出接收观察范围");
      const previousStamp = driver.stamp();
      const verified = store.installVerifiedCommit(input, input.verification, [
        ...tables,
        ...metadata,
      ]);
      if (!verified) {
        driver.db.transaction(() => {
          driver.db.pragma("defer_foreign_keys=ON");
          for (const bytes of input.batches) driver.applyCaptured(bytes);
          if (input.bytes.length) driver.applyVerified(input.bytes, metadata);
          applyAllocatorSequences(driver, input.sequences, tables);
        })();
        if (driver.stamp() !== previousStamp) store.invalidatePlanning({ previousStamp, changes });
      }
      cache.token = input.token;
      // 纯本机捕获不会再触发收发轮次，接收副本须在这里保存已确认的协调状态。
      if (!input.bytes.length && verified) store.confirmPageFacts(input.token, "receive");
      this.#captures++;
      return true;
    } catch (error) {
      this.discardInvalidCache();
      this.#trace.changed("plan", "stale", { role: "candidate" }, error);
      return false;
    }
  };
  private async readPrepared(request: { command: "stamp" } | { command: "query"; sql: string }) {
    this.access.check();
    // 长驻工作线程跨日后，旧观察不能再签发回执。新租约仍可按完整映像只补日期投影。
    if (this.#cache?.store.pageContextChanged) {
      this.#trace.emit("plan", "summary", {
        step: "fact-receipt",
        reason: "receipt-context-changed",
      });
      this.discardInvalidCache();
      this.#receiptAttempt = undefined;
    }
    // 原生同一快照已核对身份、配置和待发队列，不另做一次跨线程观察。
    if (this.access.checksPendingOnRead) {
      try {
        return await this.access.request(request);
      } catch (error) {
        if (!pendingCapture(error)) throw error;
      }
    }
    this.access.check();
    await this.access.prepare?.(this.advanceCaptured, this.#cache?.token);
    this.access.check();
    return this.access.request(request);
  }
  private mutate<T>(
    operation: (store: ReplicaStore, retention?: PlannedReplicaRetention) => T | Promise<T>,
    options: {
      checkpoint?: ReplicaCheckpoint;
      crashBeforeCommit?: boolean;
      retain?: boolean;
      progress?: ReplicaProgressListener;
      preserveInput?: { force: boolean; context: string };
      verifyOnly?: boolean;
    } = {}
  ): Promise<T> {
    const {
      checkpoint,
      crashBeforeCommit = false,
      retain,
      progress,
      preserveInput,
      verifyOnly,
    } = options;
    return this.exclusive(async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const started = Date.now();
        const current = await this.readPrepared({ command: "stamp" });
        this.access.check();
        if (
          !current ||
          typeof current !== "object" ||
          typeof Reflect.get(current, "token") !== "string"
        )
          throw new Error("手机原生水位无效");
        if (
          this.#cache &&
          (this.#cache.token !== Reflect.get(current, "token") ||
            (this.#cache.driver.pages && !this.#cache.driver.pages.valid()))
        )
          this.discardInvalidCache();
        // 已在同一原生水位失败时，不再为一次空探测打开或分叉规划副本。
        const blocked = this.#blocked;
        if (
          preserveInput &&
          !preserveInput.force &&
          blocked &&
          blocked.context === preserveInput.context &&
          blocked.token === Reflect.get(current, "token")
        )
          this.rejectUnchanged(blocked.code);
        let driver: ReplicaDriver | undefined = this.#cache?.driver;
        let prior: ReturnType<ReplicaStore["forkReconciliation"]>;
        let stopNotices: (() => void) | undefined;
        let effects: PlannedReplicaEffects | undefined;
        let retention: PlannedReplicaRetention | undefined;
        let release: (() => Promise<void>) | undefined;
        let attempted = false,
          acknowledged = false;
        let discarding = false;
        const discard = () => {
          discarding = true;
          this.discardInvalidCache(driver);
        };
        try {
          let originalSequences: Record<string, string>;
          if (!this.#cache) {
            const openingAt = Date.now();
            let token: string;
            if (this.access.openSnapshot) {
              const opened = await this.access.openSnapshot();
              driver = opened.driver;
              token = opened.token;
            } else {
              const response = await this.access.request({ command: "snapshot" });
              if (!response || typeof response !== "object") throw new Error("手机快照无效");
              const encoded = Reflect.get(response, "image");
              token = Reflect.get(response, "token");
              if (typeof token !== "string" || typeof encoded !== "string")
                throw new Error("手机快照字段无效");
              driver = this.access.createDriver(standaloneImage(Buffer.from(encoded, "base64")));
            }
            this.access.check();
            if (typeof token !== "string" || !token || token.length > 1024)
              throw new Error("REPLICA_SNAPSHOT_INVALID: 原观察水位无效");
            const openedAt = Date.now();
            this.#snapshots++;
            const isolated = this.access.rewindIsolated?.(driver) ?? false;
            originalSequences = allocatorSequences(driver, this.access.allocators);
            const tables = (
              driver.db
                .prepare(
                  "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'"
                )
                .all() as { name: string }[]
            )
              .map(row => row.name)
              .filter(
                name =>
                  REPLICA_METADATA.some(table => table === name) ||
                  (this.policies[name]?.scope ?? "fact") === "fact" ||
                  this.policies[name]?.scope === "projection"
              );
            const facts = new Set(
              tables.filter(
                name =>
                  !REPLICA_METADATA.some(table => table === name) &&
                  (this.policies[name]?.scope ?? "fact") === "fact"
              )
            );
            const cascades = replicaCascadeTables(driver.db, facts, this.policies);
            driver.startDelta([...new Set([...tables, ...cascades])]);
            const store = await ReplicaStore.open(
              driver,
              this.configuration,
              this.policies,
              checkpoint,
              undefined,
              this.codecs,
              { ...this.storeOptions, diagnostics: this.#trace, diagnosticRole: "candidate" }
            );
            this.#cache = { driver, store, token, isolated };
            if (!isolated) store.restorePageFacts(token);
            if (!isolated && this.#receiptAttempt !== token) {
              await store.restorePageReceipt(token);
              this.#receiptAttempt = token;
            }
            const readyAt = Date.now();
            if (readyAt - started >= 500)
              this.#trace.emit("plan", "summary", {
                role: "candidate",
                step: "worker-open",
                setupMs: openingAt - started,
                readMs: openedAt - openingAt,
                verifyMs: readyAt - openedAt,
                durationMs: readyAt - started,
              });
          } else {
            driver = this.#cache.driver;
            originalSequences = allocatorSequences(driver, this.access.allocators);
            driver.startDelta([
              ...this.#cache.store.profile.tables.map(table => table.name),
              ...this.#cache.store.projectionTables,
              ...this.#cache.store.cascadeTables,
              ...REPLICA_METADATA,
            ]);
          }
          const { store, token } = this.#cache;
          // 原生 CAS 失败时，只有写入前的分页副本能接续已核验的本机捕获。
          if (!this.#cache.isolated && preserveInput && attempt < 2)
            prior = store.forkReconciliation(token);
          const notices: ReplicaCommitted[] = [];
          stopNotices = store.onCommitted(change => notices.push(change));
          effects = this.access.effects?.(driver.db);
          if (retain) retention = await this.access.retention?.(token);
          const operationAt = Date.now();
          const result = await operation(store, retention);
          const encodedAt = Date.now();
          this.access.check();
          const staged = await readReplicaDelta(driver, this.access.stream?.create);
          release = staged.release;
          const delta = staged.bytes;
          const length = delta?.length ?? staged.changes!.byteLength;
          const sequences = allocatorSequences(driver, this.access.allocators);
          if (!length && canonicalJson(sequences) === canonicalJson(originalSequences)) {
            if (!this.#cache.isolated) store.confirmPageFacts(token, "receive");
            effects?.publish();
            return result;
          }
          // 空闲核验不安装副本产生的修复或投影，留给正式协调。
          if (verifyOnly) {
            this.discardCache();
            return result;
          }
          if (driver.pages && !driver.pages.valid()) {
            discard();
            continue;
          }
          progress?.({ stage: "writing-changes" });
          attempted = true;
          const verification =
            delta &&
            store.verifyCommitMaterial({
              expected: token,
              bytes: delta,
              sequences,
            });
          let receipt: ReturnType<ReplicaStore["prepareCommitReceipt"]>;
          if (!this.#cache.isolated && verification && length <= 512 * 1024) {
            try {
              receipt = store.prepareCommitReceipt(token);
            } catch (error) {
              this.#trace.emit(
                "plan",
                "summary",
                { step: "fact-receipt", reason: "receipt-error" },
                error
              );
            }
          }
          let deferred = false;
          let saved:
            | { context: string; bytes?: number; fullScanBytes?: number; durationMs?: number }
            | undefined;
          const commitAt = Date.now();
          const submit = async (expected: string) => {
            try {
              if (staged.changes) {
                const installed = await this.access.stream!.commit({
                  expected,
                  changes: staged.changes,
                  sequences,
                });
                return installed;
              }
              const reply = await this.access.request({
                command: "commit",
                expected,
                bytes: staged.bytes!.toString("base64"),
                sequences,
                ...(receipt && { receipt }),
                crashBeforeCommit,
              });
              if (!reply || typeof reply !== "object") throw new Error("手机提交回执无效");
              if (Reflect.get(reply, "applied") === false) return null;
              if (Reflect.get(reply, "applied") !== true) throw new Error("手机提交回执无效");
              const installed = Reflect.get(reply, "token");
              if (typeof installed !== "string") throw new Error("手机提交缺少事务内核验水位");
              const stats = Reflect.get(reply, "receipt");
              deferred = stats?.status === "deferred";
              if (receipt && stats?.status === "saved") {
                const bytes = typeof stats.bytes === "number" ? stats.bytes : undefined;
                saved = {
                  context: receipt.context,
                  bytes,
                  fullScanBytes: stats.fullScan === true ? bytes : undefined,
                  durationMs: typeof stats.durationMs === "number" ? stats.durationMs : undefined,
                };
              }
              return installed;
            } catch (error) {
              if (preserveInput && String(error).includes("REPLICA_CAPTURE_PENDING:")) return null;
              throw error;
            }
          };
          let committedToken = await submit(token);
          this.access.check();
          if (committedToken === null) {
            this.#staleCommits++;
            this.#trace.emit("commit", "stale", { bytes: length, role: "source" });
            // 只有原生连续回滚证明可以复用候选。仍以新水位重新执行原子安装。
            if (preserveInput) {
              const stamp = await this.access
                .request({ command: "stamp", previous: token })
                .catch(error => {
                  if (String(error).includes("REPLICA_CAPTURE_PENDING:")) return;
                  throw error;
                });
              this.access.check();
              if (
                stamp &&
                typeof stamp === "object" &&
                Reflect.get(stamp, "rolledBackFrom") === token
              ) {
                const next = Reflect.get(stamp, "token");
                if (typeof next === "string" && next && next !== token)
                  committedToken = await submit(next);
                this.access.check();
              }
            }
          }
          if (committedToken === null) {
            discard();
            if (prior?.driver.pages?.valid()) {
              const original = await ReplicaStore.open(
                prior.driver,
                this.configuration,
                this.policies,
                undefined,
                undefined,
                this.codecs,
                { ...this.storeOptions, diagnostics: this.#trace, diagnosticRole: "candidate" }
              );
              this.#cache = { driver: prior.driver, store: original, token, isolated: false };
              prior.restore(original);
              prior = undefined;
            }
            continue;
          }
          if (typeof committedToken !== "string") throw new Error("手机提交缺少事务内核验水位");
          acknowledged = true;
          this.#trace.emit("commit", "installed", {
            bytes: length,
            role: "source",
            tables: [...new Set(notices.flatMap(change => change.tables))],
            commitHash: replicaDiagnosticId(committedToken),
            setupMs: operationAt - started,
            applyMs: encodedAt - operationAt,
            encodeMs: commitAt - encodedAt,
            commitMs: Date.now() - commitAt,
            durationMs: Date.now() - started,
          });
          this.#cache.token = committedToken;
          if (receipt)
            this.#trace.emit("plan", "summary", {
              step: "fact-receipt",
              reason: saved ? "receipt-saved" : deferred ? "receipt-skipped" : "receipt-error",
              role: "source",
              bytes: saved?.bytes,
              durationMs: saved?.durationMs,
            });
          if (!this.#cache.isolated) store.confirmPageFacts(committedToken, "receive", saved);
          this.#deltaBytes += length;
          if (delta)
            await this.access.committed?.({
              expected: token,
              token: committedToken,
              bytes: delta,
              sequences,
              verification,
            });
          effects?.publish();
          for (const change of notices)
            for (const listener of this.#listeners)
              try {
                listener(change);
              } catch (error) {
                this.#trace.changed("commit", "apply", { role: "source" }, error);
              }
          return result;
        } catch (cause) {
          // 仅在准备水位的纯读取被打断且副本未改变时接续，下一轮从原生重新核对空队列。
          if (
            cause instanceof InterruptedPageRead &&
            !attempted &&
            attempt === 0 &&
            driver?.pages &&
            driver === this.#cache?.driver &&
            !driver.db.inTransaction &&
            !driver.pages.failure?.() &&
            driver.stamp() === cause.stamp
          )
            continue;
          const original = cause instanceof InterruptedPageRead ? cause.cause : cause;
          const error = attempted ? original : (driver?.pages?.failure?.() ?? original);
          const stale =
            !attempted &&
            (error instanceof Error ? error.message : error) === "REPLICA_PAGES_STALE";
          if (stale) this.#trace.emit("commit", "stale", { role: "candidate" });
          else
            this.#trace.changed(
              "commit",
              attempted ? (acknowledged ? "apply" : "unconfirmed") : "rollback",
              {
                role: attempted ? "source" : "candidate",
                sqliteCode:
                  error instanceof Error && error.message.startsWith("REPLICA_PAGES_IO:")
                    ? Number(error.message.split(":")[1])
                    : undefined,
              },
              error
            );
          discard();
          if (stale) continue;
          throw error;
        } finally {
          try {
            const original = prior?.driver;
            if (original?.db.open) {
              if (discarding) this.closeDiscarded(() => original.close());
              else original.close();
            }
            effects?.discard();
            stopNotices?.();
            if (driver?.db.open) driver.stopDelta();
          } finally {
            try {
              await retention?.close();
            } finally {
              await release?.();
            }
          }
        }
      }
      throw new Error("手机原生状态持续变化，未覆盖较新的数据");
    });
  }
  close(): Promise<void> {
    return this.exclusive(async () => {
      this.#listeners.clear();
      this.discardCache();
    });
  }
  checkpointSource(): Promise<ReplicaCheckpointSource> {
    return this.readCheckpointSource(false);
  }
  transferReceipt() {
    return this.mutate(store => store.transferReceipt());
  }
  confirmTransfer(receipt: ReplicaTransferReceipt) {
    const frozen = { ...receipt };
    return this.mutate(store => store.confirmTransfer(frozen));
  }
  checkpointPublicationReceipt() {
    return this.mutate(store => store.checkpointPublicationReceipt());
  }
  confirmCheckpointPublication(receipt: ReplicaCheckpointPublicationReceipt) {
    const frozen = { ...receipt };
    return this.mutate(store => store.confirmCheckpointPublication(frozen));
  }
  publicationCheckpointSource(): Promise<ReplicaCheckpointSource> {
    return this.readCheckpointSource(true);
  }
  private async readCheckpointSource(publication: boolean): Promise<ReplicaCheckpointSource> {
    const basis = await queryReplicaReferenceBasis(sql => this.rows(sql));
    if (!basis) throw new Error("复制身份基准缺失");
    const count = (
      await this.rows("SELECT count(*) AS total FROM replica_rows WHERE baseline IS NOT NULL")
    )[0]?.total;
    const rowCount = Number(count);
    if (!Number.isSafeInteger(rowCount) || rowCount < 0) throw new Error("手机基线行数无效");
    const queryRows = this.rows.bind(this),
      readWitnesses = (records: readonly StoredReplicaRow[]) =>
        this.mutate(store =>
          store.readBaselineRecords(records, { profile: original.profile, id: original.id })
        ),
      history = this.#history,
      bytes = encodeReplicaCheckpoint(this.#checkpoint),
      profile = history.frameProfile(bytes),
      original = decodeReplicaCheckpoint(bytes, profile);
    return {
      header: publication ? original : history.checkpoint(bytes),
      rowCount,
      pages: (async function* () {
        let after: string | undefined;
        for (;;) {
          const values = await queryRows(replicaRowsPageSql("baseline", 500, after));
          if (!values.length) return;
          const last = values.at(-1)?.cursor;
          if (typeof last !== "string") throw new Error("手机基线分页游标无效");
          after = last;
          if (values.some(value => !isReplicaBytes(value.payload)))
            throw new Error("手机基线分页损坏");
          const records = values.map(value => {
            if (!isReplicaBytes(value.encoded)) throw new Error("手机基线引用损坏");
            const ref = decodeStoredReference(value.encoded, basis);
            if (ref.table !== value.table_name) throw new Error("手机基线引用身份不符");
            return {
              ...value,
              row_key: referenceKey(ref),
              global_key: ref.key,
              birth: ref.birth,
            } as unknown as StoredReplicaRow;
          });
          const input = records.some(value => readReplicaRowWitness(value.payload))
            ? await readWitnesses(records)
            : records.map(value => decodeStoredRow(value, () => Buffer.from(original.id, "utf8")));
          yield publication
            ? readLogicalRows(input, profile)
            : history.rows(input, profile.hash, original.id);
        }
      })(),
    };
  }
  onCommitted(listener: (change: ReplicaCommitted) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  write<T>(body: (database: Database.Database) => T, crashBeforeCommit = false): Promise<T> {
    return this.mutate(
      async store => {
        await store.preparePageFacts();
        return store.write(body);
      },
      { crashBeforeCommit }
    );
  }

  receive(
    bytes: Uint8Array,
    sourceProtocolEpoch?: number
  ): Promise<"known" | "incompatible" | "invalid"> {
    return this.mutate(store => store.receive(bytes, sourceProtocolEpoch));
  }
  receiveBatch(frames: readonly Uint8Array[], sourceProtocolEpoch: number) {
    if (
      !frames.length ||
      frames.length > intakeLimit ||
      frames.reduce((sum, frame) => sum + frame.byteLength, 0) > intakeBytes
    )
      throw new Error("REPLICA_CAPACITY: 收件批次超过预算");
    const frozen = frames.map(frame => new Uint8Array(frame));
    return this.mutate(async store => {
      const outcomes: Awaited<ReturnType<ReplicaStore["receive"]>>[] = [];
      for (const frame of frozen) {
        this.access.check();
        outcomes.push(await store.receive(frame, sourceProtocolEpoch));
      }
      return outcomes;
    });
  }
  retryRejectedInputs(mode: ReplicaInputRetryMode = "continue") {
    return this.mutate(store => store.retryRejectedInputs(mode));
  }
  schemaHistory(): Promise<Uint8Array | undefined> {
    return this.mutate(store => store.schemaHistory());
  }
  readFieldObject(
    kind: "chunks" | "pages" | "roots",
    hash: string
  ): Promise<Uint8Array | undefined> {
    return this.mutate(store => store.readFieldObject(kind, hash));
  }
  writeFieldObject(
    kind: "chunks" | "pages" | "roots",
    hash: string,
    bytes: Uint8Array
  ): Promise<void> {
    const frozen = Uint8Array.from(bytes);
    return this.mutate(store => store.writeFieldObject(kind, hash, frozen));
  }
  schemaMaterial(): Promise<Uint8Array> {
    return this.mutate(store => store.schemaMaterial());
  }
  acceptSchema(input: ReplicaSchemaAnnouncement): Promise<void> {
    const frozen = structuredClone(input);
    return this.mutate(store => store.acceptSchema(frozen));
  }
  localSequence() {
    return this.mutate(store => store.localSequence());
  }
  private async preparePageRead(store: ReplicaStore, kind: "peers" | "horizon") {
    const cache = this.#cache;
    if (!this.access.checksPendingOnRead || !cache || cache.store !== store) return;
    // mutate 已核对读前水位。原生查询和再次读水位均检查空队列，不在候选事务内推进捕获。
    const read = async (sql: string) => {
      const token = cache.token;
      const response = await this.access.request({ command: "query", sql }).catch(error => {
        if (String(error).includes("REPLICA_QUERY_CAPACITY")) return;
        throw error;
      });
      this.access.check();
      if (!response || typeof response !== "object") return;
      const current = await this.access.request({ command: "stamp" });
      this.access.check();
      if (!current || typeof current !== "object" || Reflect.get(current, "token") !== token)
        return;
      return this.queryRows(response);
    };
    const stamp = cache.driver.stamp();
    try {
      if (kind === "peers") await store.preparePagePeers(read);
      else await store.preparePageHorizon(read);
    } catch (error) {
      if (pendingCapture(error)) throw new InterruptedPageRead(stamp, error);
      throw error;
    }
  }
  peerPosition() {
    return this.mutate(async store => {
      await this.preparePageRead(store, "horizon");
      return store.peerPosition();
    });
  }
  prepareReferenceTarget(target: string) {
    return this.mutate(store => store.prepareReferenceTarget(target));
  }
  rebuildRollupPage(input: Parameters<ReplicaStore["rebuildRollupPage"]>[0]) {
    const frozen = structuredClone(input);
    return this.mutate(store => store.rebuildRollupPage(frozen));
  }
  rollupReceipt(options?: RollupReceiptOptions) {
    return this.mutate(store => store.rollupReceipt(options));
  }
  indexRollupPart(input: {
    witness: ReplicaRollupWitness;
    part: ReplicaRollupPart;
    bytes: Uint8Array;
  }) {
    const frozen = structuredClone(input);
    return this.mutate(store => store.indexRollupPart(frozen));
  }
  archivedEncodings(input: { id: string; hashes: readonly string[] }) {
    return this.mutate(store => store.archivedEncodings(input));
  }
  adoptRollup(input: RollupAdoption) {
    const frozen = structuredClone(input);
    return this.mutate(async store => {
      await store.preparePageFacts();
      store.adoptRollup(frozen);
    });
  }
  preparePeerWatermark(input: Parameters<ReplicaStore["preparePeerWatermark"]>[0]) {
    return this.mutate(async store => {
      await this.preparePageRead(store, "horizon");
      await this.preparePageRead(store, "peers");
      return store.preparePeerWatermark(input);
    });
  }
  inspectArchive(state: ReplicaArchiveState) {
    return this.mutate(
      async store => {
        await this.preparePageRead(store, "peers");
        await this.preparePageRead(store, "horizon");
        return inspectReplicaArchiveSource(store, state);
      },
      { verifyOnly: true }
    );
  }
  peerView(mode?: "maintenance") {
    return this.mutate(async store => {
      await this.preparePageRead(store, "peers");
      return store.peerView(mode);
    });
  }
  peerRecords() {
    return this.mutate(async store => {
      await this.preparePageRead(store, "peers");
      return store.peerRecords();
    });
  }
  knownPeerRecords(hashes: readonly string[]) {
    return this.mutate(store => store.knownPeerRecords(hashes));
  }
  receivePeerBatch(records: readonly Uint8Array[]) {
    const limit = records.length > peerIntakeLimit ? smallPeerBytes : 1024 * 1024;
    if (records.length > smallPeerIntakeLimit || records.some(bytes => bytes.byteLength > limit))
      throw new Error("REPLICA_PEER_CAPACITY");
    const frozen = records.map(bytes => new Uint8Array(bytes));
    return this.mutate(store => frozen.map(bytes => store.receivePeer(bytes)));
  }
  receivePeer(bytes: Uint8Array) {
    return this.mutate(store => store.receivePeer(bytes));
  }
  confirmPeer(digest: string) {
    return this.mutate(store => store.confirmPeer(digest));
  }
  retirePeer(actor: string) {
    return this.mutate(store => store.retirePeer(actor));
  }
  private rejectUnchanged(code: string): never {
    const error = new Error(`${code}: 正文历史尚未核验，原输入保留，等待材料变化或手动重试`);
    this.#trace.changed("plan", "skip", { reason: "replay-unchanged" }, error);
    throw error;
  }
  private async reconcileHistory(store: ReplicaStore) {
    const { driver } = store;
    if (!this.access.openReplayFields || !driver.pages) return store.reconcile();
    // 只有完整重放需要临时文件。先退出同步读事务，再异步打开文件并重验分页水位。
    const required = new Error("REPLICA_REPLAY_FIELDS_REQUIRED");
    try {
      return store.reconcileWithReplayFields(() => {
        throw required;
      });
    } catch (error) {
      if (error !== required) throw error;
    }
    const fields = await this.access.openReplayFields(driver);
    try {
      try {
        this.access.check();
        if (!driver.pages.valid()) throw new Error("REPLICA_PAGES_STALE");
        store.reconcileWithReplayFields(() => row => fields.stage(row));
      } finally {
        // 即使业务校验转换了异常，也不能把临时文件故障记作永久历史拒绝。
        fields.check();
      }
    } catch (error) {
      try {
        fields.close();
      } catch {
        // 清理失败不能覆盖原先的回放或水位错误。
      }
      throw error;
    }
    fields.close();
  }
  reconcile(
    progress?: ReplicaProgressListener,
    replay?: { force: boolean; target: string }
  ): Promise<void> {
    // 核验规则变化时失效旧失败记录，避免阻止升级后的首次复核。
    const context = canonicalJson([
      "history-1",
      this.protocolEpoch,
      this.profile.hash,
      replay?.target ?? "",
    ]);
    const force = replay?.force ?? false;
    return this.mutate(
      async store => {
        if (!this.#cache) throw new Error("REPLICA_PLAN_STALE");
        // 收件已经耐久保存。隔离解除前不物化远端变化，以免覆盖本机尚未编码的修改。
        if (this.#cache.isolated) return;
        const { driver, token } = this.#cache;
        const receipt = async (save?: string) => {
          try {
            return await this.access.historyFailure?.(driver, token, context, save);
          } catch (error) {
            this.#trace.changed("plan", "summary", { reason: "receipt-error" }, error);
          }
        };
        const cached = this.#blocked;
        const code =
          cached?.token === token && cached.context === context ? cached.code : await receipt();
        if (code && historyReplayBlocked(code) && !force) {
          this.#blocked = { token, context, code };
          this.rejectUnchanged(code);
        }
        if (code !== undefined || cached) {
          this.#blocked = undefined;
          await receipt("");
        }
        await store.preparePageFacts(progress);
        progress?.({ stage: "applying" });
        const started = Date.now();
        try {
          await this.reconcileHistory(store);
        } catch (error) {
          const failure = replicaDiagnosticError(error);
          if (historyReplayBlocked(failure)) {
            this.#blocked = { token, context, code: failure };
            await receipt(failure);
          }
          throw error;
        }
        const elapsed = Date.now() - started;
        if (elapsed >= 100)
          this.#trace.emit("plan", "summary", {
            step: "replay",
            mode: store.replayDiagnostics.mode,
            count: store.replayDiagnostics.events,
            durationMs: elapsed,
            role: "candidate",
          });
      },
      { progress, preserveInput: { force, context } }
    );
  }
  retentionRoots(target: string) {
    return this.mutate(async store => {
      const proof = await this.access.retention?.(this.#cache!.token);
      try {
        const result = store.retentionRoots(
          target,
          proof?.local ?? { read: () => ({ complete: false, roots: [] }) }
        );
        if (!proof || (await proof.valid())) return result;
        const { digest: _, ...changed } = result;
        changed.complete = false;
        changed.blockers = [...new Set([...changed.blockers, "source-changed" as const])].sort();
        return { ...changed, digest: bytesHash(Buffer.from(canonicalJson(changed))) };
      } finally {
        await proof?.close();
      }
    });
  }
  fieldOriginal(input: ReplicaFieldOriginalRequest) {
    const frozen = structuredClone(input);
    return this.mutate(store => store.fieldOriginal(frozen));
  }
  /** 存储处理器在同一规划及原生提交期间借用所属持有证明。 */
  collection<T>(
    operation: (store: ReplicaStore, retention?: PlannedReplicaRetention) => T | Promise<T>
  ): Promise<T> {
    return this.mutate(operation, { retain: true });
  }
  resourceGcParticipation(
    input: ReplicaResourceGcRequest,
    schemaRevision: number
  ): Promise<ReplicaResourceGcParticipation> {
    const frozen = structuredClone(input);
    return this.mutate(async store => {
      const proof = await this.access.retention?.(this.#cache!.token);
      try {
        const inspection = inspectReplicaResourceGc(
          store,
          frozen.plan,
          schemaRevision,
          proof?.local ?? { read: () => ({ complete: false, roots: [] }) }
        );
        if (frozen.action === "inspect")
          return {
            inspection,
            transition: { applied: false as const },
            valid: Boolean(proof && (await proof.valid())),
          };
        if (
          !proof?.transition ||
          !canTransitionReplicaResourceGc(frozen, inspection) ||
          (frozen.action !== "remember" && !(await proof.valid()))
        )
          return { inspection, transition: { applied: false as const }, valid: false };
        const transition = await proof.transition({
          action: frozen.action,
          plan: frozen.plan,
          roots: inspection.roots,
        });
        this.access.check();
        return { inspection, transition, valid: transition.applied };
      } finally {
        await proof?.close();
      }
    });
  }
  resourceGcProbe(bytes: Uint8Array, schemaRevision: number) {
    const frozen = Uint8Array.from(bytes);
    return this.mutate(async store => {
      const proof = await this.access.retention?.(this.#cache!.token);
      try {
        const result = inspectReplicaResourceGcProbe(
          store,
          frozen,
          schemaRevision,
          proof?.local ?? { read: () => ({ complete: false, roots: [] }) }
        );
        return { ...result, ready: result.ready && Boolean(proof && (await proof.valid())) };
      } finally {
        await proof?.close();
      }
    });
  }
  resourceGcScope(schemaRevision: number): Promise<ReplicaResourceGcScope> {
    return this.mutate(store => ({
      source: store.configuration.source,
      epoch: store.configuration.epoch,
      profile: store.profile.hash,
      checkpoint: store.publicationCheckpointHeader().id,
      protocolEpoch: store.protocolEpoch ?? 0,
      schemaRevision,
    }));
  }
  async resourceCollectionHeld(): Promise<boolean> {
    const rows = await this.query(replicaResourceGcHeldSql);
    if (readReplicaResourceCollectionHeld(rows)) return true;
    if (rows[0]?.plans === 0n || rows[0]?.plans === 0) return false;
    const retained = replicaLocalCollectionGcPlanPages(sql => this.query(sql), this.configuration);
    while (!(await retained.next()).done) {
      /* 所有本机退役见证通过后才解除普通发布阻断。 */
    }
    return readReplicaResourceCollectionHeld(await this.query(replicaResourceGcHeldSql));
  }
  async backlog(): Promise<ReplicaBacklog> {
    return readReplicaBacklog((await this.query(replicaBacklogSql))[0]);
  }
  /** 附件和水位读取也可能排空捕获。即使没有发件，仍须在原生 CAS 下完成剩余投影。 */
  async settleLocal() {
    const checked = await this.mutate(async store => {
      if (!this.#cache?.isolated && store.projectionsPending) {
        await store.preparePageFacts();
        await this.reconcileHistory(store);
      }
      return {
        store,
        stamp: store.driver.stamp(),
        pending: store.localPending(),
        sequence: store.localSequence(),
        backlog: store.backlog(),
      };
    });
    return this.exclusive(async () => {
      this.access.check();
      const current = await this.access.request({ command: "stamp" });
      this.access.check();
      const cache = this.#cache;
      if (
        !current ||
        typeof current !== "object" ||
        typeof Reflect.get(current, "token") !== "string"
      )
        throw new Error("手机原生水位无效");
      if (
        !cache ||
        cache.store !== checked.store ||
        cache.driver.stamp() !== checked.stamp ||
        cache.token !== Reflect.get(current, "token")
      )
        throw new Error("REPLICA_CAPTURE_PENDING: 核对期间本机水位变化，须重新确认");
      return { pending: checked.pending, sequence: checked.sequence, backlog: checked.backlog };
    });
  }
  prepareLocal(): Promise<void> {
    return this.exclusive(async () => {
      await this.access.prepare?.(this.advanceCaptured, this.#cache?.token);
      this.access.check();
    });
  }
  verifyLocal(): Promise<void> {
    return this.mutate(
      async store => {
        this.access.check();
        if (this.#cache?.isolated || !store.driver.pages) return;
        if (store.verifiedPublicationHistory) return;
        // 只核对已经应用的本机历史。新收件、待决事件和隔离输入由同步流程接管。
        if (
          store.driver.db
            .prepare(`SELECT 1 WHERE
          EXISTS(SELECT 1 FROM replica_inbox WHERE status IN ('received','incompatible'))
          OR EXISTS(SELECT 1 FROM replica_unknown_state)
          OR EXISTS(SELECT 1 FROM replica_events e LEFT JOIN replica_applications a ON a.event_id=e.id
            WHERE e.equivocated<>0 OR a.status IS NOT 'applied')`)
            .get()
        )
          return;
        await store.preparePageFacts();
        this.access.check();
        await this.reconcileHistory(store);
      },
      { verifyOnly: true }
    );
  }
  private query(sql: string): Promise<Record<string, unknown>[]> {
    return this.exclusive(async () => {
      const response = await this.readPrepared({ command: "query", sql });
      this.access.check();
      return this.queryRows(response);
    });
  }
  private queryRows(response: unknown): Record<string, unknown>[] {
    if (!response || typeof response !== "object" || !Array.isArray(Reflect.get(response, "rows")))
      throw new Error("手机查询回执无效");
    return (Reflect.get(response, "rows") as Record<string, unknown>[]).map(row =>
      Object.fromEntries(
        Object.entries(row).map(([name, value]) => [name, nativeValue(readSqlValue(value))])
      )
    );
  }
  async frames(): Promise<Uint8Array[]> {
    const frames = new Map<string, Uint8Array>();
    let cursor: string | undefined;
    for (;;) {
      const page = await this.framesPage(cursor);
      if (page.restarted) frames.clear();
      for (const frame of page.frames) frames.set(bytesHash(frame), frame);
      if (!page.hasMore) return [...frames.values()];
      cursor = page.cursor;
    }
  }
  readonly #frameReader = new ReplicaFrameReader();
  async framesPage(after?: string): Promise<ReplicaFramePage> {
    const stamp = () =>
      this.exclusive(async () => {
        const response = await this.readPrepared({ command: "stamp" });
        this.access.check();
        const stamp = response && typeof response === "object" && Reflect.get(response, "token");
        if (typeof stamp !== "string" || !stamp) throw new Error("手机原生水位无效");
        return stamp;
      });
    return this.#frameReader.read(
      this.query.bind(this),
      after,
      await stamp(),
      stamp,
      this.#archive?.root
    );
  }
  async knownEncodings(encodings: readonly string[]): Promise<readonly string[]> {
    const unique = [...new Set(encodings)];
    if (unique.some(value => !/^[a-f0-9]{64}$/.test(value))) throw new Error("手机收件身份无效");
    const known: string[] = [];
    for (let offset = 0; offset < unique.length; offset += 256) {
      const page = unique.slice(offset, offset + 256);
      const archived = this.#archive
        ? ` UNION SELECT lower(hex(encoding_hash)) AS encoding_id FROM replica_rollup_frames WHERE manifest_hash=x'${this.#archive.root}' AND encoding_hash IN(${page.map(hash => `x'${hash}'`).join(",")})`
        : "";
      const rows = await this.query(
        `SELECT encoding_id FROM replica_inbox WHERE encoding_id IN(${page.map(hash => `'${hash}'`).join(",")})` +
          archived
      );
      for (const row of rows) {
        if (typeof row.encoding_id !== "string") throw new Error("手机收件身份损坏");
        known.push(row.encoding_id);
      }
    }
    return known;
  }
  async rows(sql: string): Promise<Record<string, unknown>[]> {
    return this.query(sql);
  }
}
