import {
  CaptureDependencies,
  readIsolation,
  UnresolvedCapture,
  type CaptureIsolation,
} from "./capture-isolation";
import {
  canonicalJson,
  REPLICA_METADATA,
  replicaMetadataPolicies,
  type ReplicaCodecs,
  type TablePolicy,
} from "@tau/db-schema/replication";
import type Database from "better-sqlite3";
import { applyAllocatorSequences } from "./allocator-sequences";
import { Buffer, isReplicaBytes } from "./bytes";
import { databaseProfile } from "./catalog";
import {
  readReplicaDelta,
  readVerifiedChanges,
  visitCapturePages,
  type ReplicaChangesetSource,
  type ReplicaDeltaSpool,
  type ReplicaChangesetSpool,
} from "./changeset";
import { createHash } from "./crypto";
import { ReplicaDiagnostics } from "./diagnostics";
import { capturedEffects, type CapturedRow, type ReplicaDriver } from "./driver";
import { initializeReplicaMetadata } from "./metadata-maintenance";
import { standaloneImage } from "./physical";
import type { PlannedReplicaCommit } from "./planned-endpoint";
import { fitsLocalCaptureLimit, ReplicaStore, type ReplicaStoreOptions } from "./store";
export type { CaptureIsolation, CaptureIssue } from "./capture-isolation";
export interface CapturedSourceConfiguration {
  readonly sourceId: string;
  readonly generation: string;
  readonly epoch: string;
  readonly actor: string;
  readonly profileHash: string;
  readonly tables: readonly string[];
}
export interface CapturedSourceReceipt {
  readonly id: string;
  readonly transactionId: string;
  readonly payloadHash: string;
}
export interface CapturedSourceHeader extends CapturedSourceReceipt {
  readonly length: number;
  readonly parts: number;
}
interface Batch extends CapturedSourceHeader {
  readonly bytes?: Buffer;
}
export type CapturedSourceTail =
  | {
      readonly status: "snapshot-required";
    }
  | {
      readonly status: "ready";
      readonly stamp: string;
      readonly sequences: Readonly<Record<string, string>>;
      readonly batches: readonly {
        readonly receipt: CapturedSourceReceipt;
        readonly bytes: Uint8Array;
      }[];
    };
export interface CapturedSourceAccess {
  observe(): Promise<{
    stamp: string;
    pending: boolean;
    isolated?: boolean;
  }>;
  tail(input: { expected: string; after: string }): Promise<CapturedSourceTail>;
  snapshot(): Promise<{
    stamp: string;
    image: Uint8Array;
  }>;
  openSnapshot?(): Promise<{
    stamp: string;
    driver: ReplicaDriver;
  }>;
  readonly localInverse?: true;
  yieldToHost?(): Promise<void>;
  inverse(receipt: CapturedSourceReceipt): Promise<Uint8Array>;
  commit(input: {
    expected: string;
    bytes: Uint8Array;
    recovery?: string;
    isolation?: CaptureIsolation;
    receipt?: ReturnType<ReplicaStore["prepareCommitReceipt"]>;
    receipts: readonly CapturedSourceReceipt[];
    witness?: string;
  }): Promise<string | null>;
  stream?: {
    create(): Promise<ReplicaDeltaSpool>;
    commit(input: {
      expected: string;
      recovery?: string;
      isolation?: CaptureIsolation;
      changes: ReplicaChangesetSource;
      receipts: readonly CapturedSourceReceipt[];
      witness?: string;
    }): Promise<string | null>;
  };
  check(): void;
}
export interface CapturedSourceOptions {
  /** 归档的结构版本只能从本次打开的原件中读取。 */
  readonly resolveSnapshot?: (
    db: Database.Database,
    capture: CapturedSourceConfiguration
  ) => Pick<CapturedSourceOptions, "policies" | "storeOptions">;
  readonly stageCaptureRow?: (row: CapturedRow) => CapturedRow;
  readonly createCaptureSpool?: () => ReplicaChangesetSpool;
  /** 私有升级快照逆放完成后，先确认规则切换，再按回执水位转换这一段。 */
  readonly confirmUpgrade?: (stamp: string) => Promise<string>;
  readonly onRewind?: (completed: number, total: number) => void;
  readonly recovery?: {
    readonly tables: readonly string[];
    create(
      db: Database.Database,
      profile: ReplicaStore["profile"],
      scan?: CaptureDependencies
    ): (
      changes: readonly CapturedRow[],
      batch: string
    ) => Promise<Parameters<ReplicaStore["applyCaptured"]>[1]>;
  };
  readonly configuration: CapturedSourceConfiguration;
  readonly policies: Readonly<Record<string, TablePolicy>>;
  readonly codecs?: ReplicaCodecs;
  readonly storeOptions?: ReplicaStoreOptions;
  readonly createDriver: (image: Uint8Array) => ReplicaDriver;
  readonly maxBatches?: number;
  readonly maxBytes?: number;
}
export type CapturedSourceResult =
  | { readonly status: "isolated"; readonly converted: number }
  | {
      readonly status: "idle" | "stale";
      readonly converted: 0;
    }
  | {
      readonly status: "committed";
      readonly converted: number;
      readonly pending: boolean;
      readonly metadataBytes: number;
      readonly observedThrough: string;
      readonly confirmedThrough: string;
      readonly continuation?: CapturedSourceCommit;
    };
export interface CapturedSourceCommit extends PlannedReplicaCommit {
  readonly batches: readonly Uint8Array[];
}
const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const metadata = REPLICA_METADATA.filter(
  table => !table.startsWith("replica_capture_") && table !== "replica_install_context"
);
/** 本机批次须以实际SQL回放证明没有事实或元数据副作用，才可免于冷重放。 */
function replayLocalCapture(
  store: ReplicaStore,
  bytes: Uint8Array,
  policies: Readonly<Record<string, TablePolicy>>,
  touched: Set<string>,
  changes: readonly CapturedRow[]
): boolean {
  const driver = store.driver;
  for (const row of changes) touched.add(row.table);
  if (!changes.length) return false;
  // 会话消息数等投影与事实共表，只有整批都未改动事实列才可按本机变化接续。
  const projected = changes.filter(change => policies[change.table]?.scope !== "local");
  for (const change of projected) {
    const table = store.profile.tables.find(table => table.name === change.table);
    if (!table || change.operation !== "update" || change.newValues.length !== table.columns.length)
      return false;
    for (const [index, value] of change.newValues.entries()) {
      if (value === undefined) continue;
      const column = table.columns[index];
      if (!column || change.primaryKey[index] || table.columnScopes[column.name] !== "projection")
        return false;
    }
  }
  const matches = capturedEffects(projected);
  const previousStamp = driver.stamp(),
    previousMode = driver.mode;
  driver.start([
    ...new Set([...store.profile.tables.map(table => table.name), ...REPLICA_METADATA]),
  ]);
  try {
    driver.mode = 0;
    driver.db.transaction(() => {
      driver.db.exec("PRAGMA defer_foreign_keys=ON");
      driver.applyCaptured(bytes);
      if (!matches(driver.inspect(driver.take())))
        throw new Error("REPLICA_LOCAL_CAPTURE_SIDE_EFFECT: 本机回放产生同步副作用，原批次保留");
    })();
  } finally {
    driver.mode = previousMode;
    driver.stop();
  }
  store.invalidatePlanning({ previousStamp, changes });
  return true;
}
const capturePageSize = 128;
const maxCaptureBytes = 64 * 1024 * 1024;
function readBatchPage(
  driver: ReplicaDriver,
  configuration: CapturedSourceConfiguration,
  descending: boolean,
  after?: string,
  since?: bigint
): Batch[] {
  const rows = driver.db
    .prepare(`SELECT id,transaction_id,configuration,byte_length,part_count,payload_hash
       FROM replica_capture_batches ${since !== undefined ? "WHERE id>?" : ""} ${after === undefined ? "" : since !== undefined ? "AND id<?" : descending ? "WHERE id<?" : "WHERE id>?"}
       ORDER BY id ${descending ? "DESC" : "ASC"} LIMIT ${capturePageSize}`)
    .safeIntegers(true)
    .all(
      ...(since === undefined ? [] : [since]),
      ...(after === undefined ? [] : [BigInt(after)])
    ) as {
    id: bigint;
    transaction_id: string;
    configuration: string;
    byte_length: bigint;
    part_count: bigint;
    payload_hash: string;
  }[];
  const expected = canonicalJson(configuration);
  let verifiedConfiguration: string | undefined;
  return rows.map(row => {
    if (
      (row.configuration !== verifiedConfiguration &&
        canonicalJson(JSON.parse(row.configuration)) !== expected) ||
      row.id <= 0n ||
      row.byte_length <= 0n ||
      row.byte_length > BigInt(Number.MAX_SAFE_INTEGER) ||
      row.part_count !== (row.byte_length + 524287n) / 524288n ||
      !row.transaction_id ||
      !/^[a-f0-9]{64}$/.test(row.payload_hash)
    )
      throw new Error("原生捕获批次的来源、身份或容量无效");
    verifiedConfiguration = row.configuration;
    return {
      id: String(row.id),
      transactionId: row.transaction_id,
      payloadHash: row.payload_hash,
      length: Number(row.byte_length),
      parts: Number(row.part_count),
    };
  });
}
const partQueries = new WeakMap<ReplicaDriver, Database.Statement>();
function readBytes(driver: ReplicaDriver, batch: Batch): Buffer {
  if (batch.bytes) {
    if (batch.bytes.length !== batch.length || hash(batch.bytes) !== batch.payloadHash)
      throw new Error("新增捕获载荷损坏，原件保留");
    return batch.bytes;
  }
  if (batch.length > maxCaptureBytes) throw new Error("单份原生捕获超过内存读取预算，原批次保留");
  const result = Buffer.alloc(batch.length);
  readParts(driver, batch, (part, offset) => part.copy(result, offset));
  return result;
}

function readParts(
  driver: ReplicaDriver,
  batch: Batch,
  write: (bytes: Buffer, offset: number) => void
) {
  let query = partQueries.get(driver);
  if (!query) {
    query = driver.db
      .prepare("SELECT part,bytes,sha256 FROM replica_capture_parts WHERE batch_id=? ORDER BY part")
      .safeIntegers(true);
    partQueries.set(driver, query);
  }
  const rows = query.iterate(BigInt(batch.id)) as Iterable<{
    part: bigint;
    bytes: Buffer;
    sha256: string;
  }>;
  const digest = createHash("sha256");
  let part = 0,
    offset = 0;
  for (const row of rows) {
    if (
      row.part !== BigInt(part) ||
      !Buffer.isBuffer(row.bytes) ||
      !row.bytes.length ||
      row.bytes.length > 524288 ||
      offset + row.bytes.length > batch.length ||
      hash(row.bytes) !== row.sha256
    )
      throw new Error("原生捕获分片顺序、长度或摘要不一致");
    digest.update(row.bytes);
    write(row.bytes, offset);
    offset += row.bytes.length;
    part++;
  }
  if (offset !== batch.length || part !== batch.parts || digest.digest("hex") !== batch.payloadHash)
    throw new Error("原生捕获批次不完整，原件保留");
}

// 读取回调不能重入正在回放的连接。在私有副本旁暂存并核对输入，再流式访问。
function withCaptureFile(
  driver: ReplicaDriver,
  batch: Batch,
  create: () => ReplicaChangesetSpool,
  body: (source: ReplicaChangesetSource) => void
) {
  const file = create();
  try {
    readParts(driver, batch, part => file.write(part));
    const source = file.seal();
    if (source.byteLength !== batch.length || source.sha256 !== batch.payloadHash)
      throw new Error("REPLICA_CHANGESET_DAMAGED");
    body(source);
  } finally {
    file.close();
  }
}

function rewindFile(
  driver: ReplicaDriver,
  batch: Batch,
  configuration: CapturedSourceConfiguration,
  create: () => ReplicaChangesetSpool,
  check: () => void
) {
  withCaptureFile(driver, batch, create, source => {
    visitCapturePages(driver, source, rows => {
      check();
      if (rows.some(row => !configuration.tables.includes(row.table)))
        throw new Error("逆向捕获超出已配置物理表");
    });
    driver.db.transaction(() => {
      driver.db.exec("PRAGMA defer_foreign_keys=ON");
      readVerifiedChanges(source, read => driver.applyCaptured(read, true));
    })();
  });
}

/** 仅限升级私有副本。回到结构迁移结束时的业务状态，保留旧布局的捕获前缀供单独转换。 */
export function rewindUpgradeTail(
  driver: ReplicaDriver,
  configuration: CapturedSourceConfiguration,
  through: bigint,
  create: () => ReplicaChangesetSpool,
  check: () => void
) {
  let after: string | undefined;
  for (;;) {
    const page = readBatchPage(driver, configuration, true, after, through);
    if (!page.length) break;
    for (const batch of page) {
      check();
      rewindFile(driver, batch, configuration, create, check);
      after = batch.id;
    }
  }
  driver.db.prepare("DELETE FROM replica_capture_batches WHERE id>?").run(through);
}

const streamThreshold = 2 * 1024 * 1024;

/** 限于本连接从已结算状态开始的短队列。仍按原件逐片核对，超额交给文件规划。 */
export function smallCaptureBatches(
  driver: ReplicaDriver,
  configuration: CapturedSourceConfiguration
) {
  const batches = readBatchPage(driver, configuration, false);
  if (!fitsLocalCaptureLimit(batches)) return;
  return batches;
}

/** 仅在同一只读快照的工作线程内读取载荷，主连接只交接有界的批次头。 */
export function readSmallCaptureBatches(
  driver: ReplicaDriver,
  headers: readonly CapturedSourceHeader[]
) {
  if (!driver.db.inTransaction || !fitsLocalCaptureLimit(headers))
    throw new Error("REPLICA_PLAN_INVALID");
  return headers.map(header => readBytes(driver, header));
}

// UPDATE 的主键只出现在旧值中，逆向验收时也必须留在旧值一侧。
function reversedChange(row: CapturedRow): CapturedRow {
  const update = row.operation === "update";
  return {
    ...row,
    operation: update ? "update" : row.operation === "insert" ? "delete" : "insert",
    oldValues: row.newValues.map((value, i) =>
      update && row.primaryKey[i] ? row.oldValues[i] : value
    ),
    newValues: row.oldValues.map((value, i) => (update && row.primaryKey[i] ? undefined : value)),
  };
}

async function openObservation(
  access: CapturedSourceAccess,
  options: CapturedSourceOptions,
  prior?: { driver: ReplicaDriver; stamp: string },
  recoveryTables?: readonly string[]
): Promise<CapturedObservation | undefined> {
  if (!prior) access.check();
  const started = Date.now();
  let driver: ReplicaDriver;
  let stamp: string;
  if (prior) {
    driver = prior.driver;
    stamp = prior.stamp;
  } else if (access.openSnapshot) {
    const opened = await access.openSnapshot();
    driver = opened.driver;
    stamp = opened.stamp;
  } else {
    const snapshot = await access.snapshot();
    access.check();
    if (snapshot.image.byteLength > 256 * 1024 * 1024)
      throw new Error("首次捕获规划映像超过预算，原批次保留");
    driver = options.createDriver(standaloneImage(Buffer.from(snapshot.image)));
    stamp = snapshot.stamp;
  }
  const openedAt = Date.now();
  let store: ReplicaStore | undefined;
  try {
    access.check();
    if (typeof stamp !== "string" || !stamp || stamp.length > 1024)
      throw new Error("REPLICA_SNAPSHOT_INVALID: 原观察水位无效");
    const configuration = options.configuration,
      batches = readBatchPage(driver, configuration, false);
    if (prior ? batches.length !== 0 : !batches.length) {
      driver.close();
      return;
    }
    // 普通分页观察沿用已读的队首判断积压，不为进度扫描整条队列。
    const trace =
      driver.pages && access.localInverse && !options.onRewind && batches.length === capturePageSize
        ? options.storeOptions?.diagnostics
        : undefined;
    trace?.emit("capture", "start", {
      step: "worker-open",
      role: "candidate",
      durationMs: Date.now() - started,
    });
    const saved = driver.db
      .prepare("SELECT configuration FROM replica_capture_state WHERE id='main'")
      .pluck()
      .get();
    if (
      typeof saved !== "string" ||
      canonicalJson(JSON.parse(saved)) !== canonicalJson(configuration)
    )
      throw new Error("原生捕获配置已变化");
    if (options.resolveSnapshot) {
      const resolved = options.resolveSnapshot(driver.db, configuration);
      options = {
        ...options,
        policies: resolved.policies,
        storeOptions: { ...options.storeOptions, ...resolved.storeOptions },
      };
    }
    if (!prior) initializeReplicaMetadata(driver.db);
    const needWitness = !driver.db
      .prepare("SELECT 1 FROM replica_schema_versions WHERE profile_hash=?")
      .get(configuration.profileHash);
    let witness: string | undefined;
    const checkProfile = (profile: ReplicaStore["profile"]) => {
      if (
        profile.hash !== configuration.profileHash ||
        profile.tables.some(table => !configuration.tables.includes(table.name))
      )
        throw new Error("原生捕获没有覆盖准确复制profile，原件保留");
    };
    let dependencies: CaptureDependencies | undefined;
    let inspect: ReturnType<NonNullable<CapturedSourceOptions["recovery"]>["create"]> | undefined;
    // 已证明空队列的写前分支无需逆放，可直接核对下方开库读取的完整目录。
    if (!prior || needWitness) {
      const profile = await databaseProfile(
        driver.db,
        { ...options.policies, ...replicaMetadataPolicies },
        driver.pages ? options.storeOptions?.pageSession : undefined,
        needWitness
          ? bytes => {
              witness = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
            }
          : undefined
      );
      access.check();
      checkProfile(profile);
      if (recoveryTables && options.recovery) {
        dependencies = new CaptureDependencies(driver.db, profile);
        inspect = options.recovery.create(driver.db, profile, dependencies);
      }
    }
    // 从原生现状开始记录差量。逆放与正放互相抵消，最终只留下需要重绑的业务字段。
    if (recoveryTables) driver.startDelta([...metadata, ...recoveryTables]);
    const verifiedAt = Date.now();
    let rewound = 0;
    let lastSample = verifiedAt;
    const reportRewind = (action: "start" | "summary" | "prepared") => {
      if (!trace) return;
      const reads = options.storeOptions?.pageSession?.pageReads?.(driver);
      lastSample = Date.now();
      trace.emit("capture", action, {
        step: "capture-rewind",
        role: "candidate",
        batches: rewound,
        durationMs: lastSample - verifiedAt,
        verifyMs: verifiedAt - openedAt,
        fileReads: reads?.count,
        bytes: reads?.bytes,
        readMs: reads?.durationMs,
      });
    };
    reportRewind("start");
    let page = prior ? [] : readBatchPage(driver, configuration, true);
    const total =
      options.onRewind && page.length
        ? Number(driver.db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get())
        : 0;
    if (total) options.onRewind?.(0, total);
    const snapshotLast = prior ? "0" : page[0]!.id;
    let verifiedInverse = true;
    let slice = Date.now();
    while (page.length) {
      for (const batch of page) {
        if (access.yieldToHost && Date.now() - slice >= 12) {
          await access.yieldToHost();
          access.check();
          if (rewound) options.onRewind?.(rewound, total);
          slice = Date.now();
          if (trace && slice - lastSample >= 5000) reportRewind("summary");
        }
        if (
          batch.length > streamThreshold &&
          options.createCaptureSpool &&
          access.localInverse &&
          !driver.pages &&
          !inspect &&
          !batch.bytes
        ) {
          verifiedInverse = false;
          rewindFile(driver, batch, configuration, options.createCaptureSpool, () =>
            access.check()
          );
          rewound++;
          continue;
        }
        const original = readBytes(driver, batch);
        const inverse = access.localInverse
          ? original
          : await access.inverse({
              id: batch.id,
              transactionId: batch.transactionId,
              payloadHash: batch.payloadHash,
            });
        access.check();
        const rows = driver.inspect(inverse);
        if (rows.some(row => !configuration.tables.includes(row.table)))
          throw new Error("逆向捕获超出已配置物理表");
        if (dependencies && inspect) {
          dependencies.observe(batch.id, rows);
          try {
            await inspect(rows, batch.id);
          } catch (error) {
            if (!(error instanceof UnresolvedCapture)) throw error;
            dependencies.issue(error.issue);
          }
        }
        driver.db.transaction(() => {
          driver.db.exec("PRAGMA defer_foreign_keys=ON");
          const apply = () => driver.applyCaptured(inverse, access.localInverse);
          if (
            driver.pages &&
            access.localInverse &&
            options.storeOptions?.pageSession &&
            batch.length <= 16 * 1024 * 1024
          )
            driver.runVerified(rows.map(reversedChange), configuration.tables, apply);
          else {
            verifiedInverse = false;
            apply();
          }
        })();
        rewound++;
      }
      page =
        page.length === capturePageSize
          ? readBatchPage(driver, configuration, true, page.at(-1)!.id)
          : [];
    }
    if (total) options.onRewind?.(rewound, total);
    reportRewind("prepared");
    if (options.confirmUpgrade) {
      if (prior || recoveryTables || driver.pages || !access.localInverse || !rewound)
        throw new Error("REPLICA_UPGRADE_STALE");
      stamp = await options.confirmUpgrade(stamp);
      access.check();
      if (typeof stamp !== "string" || !stamp || stamp.length > 1024)
        throw new Error("REPLICA_UPGRADE_STALE");
    }
    const invertedAt = Date.now();
    if (!recoveryTables) driver.startDelta(metadata);
    store = await ReplicaStore.open(
      driver,
      { source: configuration.sourceId, epoch: configuration.epoch, actor: configuration.actor },
      options.policies,
      undefined,
      undefined,
      options.codecs,
      // 来源投影已经随原事务提交，重新派生会破坏下一批捕获的准确前值。
      { ...options.storeOptions, projector: undefined }
    );
    access.check();
    checkProfile(store.profile);
    const readyAt = Date.now();
    if (readyAt - started >= 500)
      options.storeOptions?.diagnostics?.emit("capture", "summary", {
        step: "worker-open",
        role: "candidate",
        readMs: openedAt - started,
        verifyMs: verifiedAt - openedAt,
        applyMs: invertedAt - verifiedAt,
        setupMs: readyAt - invertedAt,
        durationMs: readyAt - started,
      });
    const last = batches.at(-1);
    if (!last && !prior) throw new Error("原生捕获批次缺失");
    return {
      driver,
      store,
      policies: options.policies,
      batches,
      after: snapshotLast,
      partition: dependencies?.finish(),
      verifiedInverse,
      witness,
      nextPage: last && last.id !== snapshotLast ? { last: snapshotLast, tail: [] } : undefined,
      stamp,
      delta: true,
    };
  } catch (error) {
    const failure = driver.pages?.failure?.();
    if (driver.db.open) {
      driver.stopDelta();
      if (store) store.close();
      else driver.close();
    }
    throw failure ?? error;
  }
}
interface CapturedObservation {
  readonly policies: CapturedSourceOptions["policies"];
  partition?: ReturnType<CaptureDependencies["finish"]>;
  readonly driver: ReplicaDriver;
  readonly store: ReplicaStore;
  batches: Batch[];
  after: string;
  readonly verifiedInverse: boolean;
  nextPage?: { last: string; tail: Batch[] };
  witness?: string;
  stamp: string;
  delta: boolean;
  prepared?: {
    bytes: Buffer;
    receipts: readonly CapturedSourceReceipt[];
    touched: ReadonlySet<string>;
    observedThrough: string;
    localPrefix?: { expected: string; batches: readonly Uint8Array[] };
  };
  continuation?: {
    expected: string;
    sequences: Readonly<Record<string, string>>;
    confirmedLocal?: readonly Uint8Array[];
  };
  sequences?: Readonly<Record<string, string>>;
}
/** 当前业务可领先元数据；缓存只保留已证明的隔离观察，不是另一份权威库。 */
export class CapturedSourcePlanner {
  readonly #trace: ReplicaDiagnostics;
  #observation: CapturedObservation | undefined;
  #queue: Promise<unknown> = Promise.resolve();
  #closing = false;
  #warmTimer?: ReturnType<typeof setTimeout>;
  #warmed = false;
  #snapshots = 0;
  #reuses = 0;
  #tails = 0;
  #tailBatches = 0;
  #installs = 0;
  readonly #limit: number;
  readonly #budget: number;
  private readonly options: CapturedSourceOptions;
  constructor(
    private readonly access: CapturedSourceAccess,
    options: CapturedSourceOptions
  ) {
    this.#trace =
      options.storeOptions?.diagnostics ??
      new ReplicaDiagnostics({
        source: options.configuration.sourceId,
        epoch: options.configuration.epoch,
        actor: options.configuration.actor,
      });
    this.options = {
      ...options,
      storeOptions: {
        ...options.storeOptions,
        diagnostics: this.#trace,
        diagnosticRole: "candidate",
      },
      configuration: structuredClone(options.configuration),
      policies: structuredClone(options.policies),
    };
    this.#limit = options.maxBatches ?? 64;
    this.#budget = options.maxBytes ?? 16 * 1024 * 1024;
    if (
      !Number.isSafeInteger(this.#limit) ||
      this.#limit < 1 ||
      this.#limit > 256 ||
      !Number.isSafeInteger(this.#budget) ||
      this.#budget < 1 ||
      this.#budget > 64 * 1024 * 1024
    )
      throw new Error("捕获转换批次超过预算");
  }
  get diagnostics() {
    return {
      snapshots: this.#snapshots,
      reuses: this.#reuses,
      tails: this.#tails,
      tailBatches: this.#tailBatches,
      installs: this.#installs,
    };
  }
  private check() {
    if (this.#closing) throw new Error("捕获规划器已关闭");
    this.access.check();
  }
  private discard() {
    const observed = this.#observation;
    this.#observation = undefined;
    if (observed?.driver.db.open) {
      observed.driver.stopDelta();
      observed.store.close();
    }
  }
  async close(): Promise<void> {
    this.#closing = true;
    clearTimeout(this.#warmTimer);
    await this.#queue;
    this.discard();
  }
  /** 只从已协调的接收副本分支一次。不给启动加等待，也不访问原生队列或提交任何数据。 */
  prepareBranch(token: string): void {
    const session = this.options.storeOptions?.pageSession;
    if (
      this.#closing ||
      this.#warmed ||
      this.#observation ||
      !session ||
      !this.access.localInverse ||
      !this.access.openSnapshot
    )
      return;
    clearTimeout(this.#warmTimer);
    this.#warmTimer = setTimeout(() => {
      this.#queue = this.#queue
        .then(async () => {
          if (this.#closing || this.#observation || this.#warmed) return;
          this.check();
          const driver = ReplicaStore.forkCaptureSource(session, token);
          if (!driver) return;
          this.#warmed = true;
          const started = Date.now();
          const observed = await openObservation(this.access, this.options, {
            driver,
            stamp: token,
          });
          if (!observed) return;
          try {
            this.check();
            if (driver.takeDelta().length || observed.store.verifiedPageToken !== token) return;
            driver.stopDelta();
            observed.delta = false;
            observed.store.restorePageFacts(token);
            if (observed.store.verifiedPageToken === token) this.#observation = observed;
          } finally {
            if (this.#observation !== observed) observed.store.close();
          }
          this.#trace.emit("capture", "summary", {
            step: "worker-open",
            role: "candidate",
            durationMs: Date.now() - started,
          });
        })
        .catch(error => {
          if (!this.#closing) this.#trace.changed("capture", "stale", { role: "candidate" }, error);
        });
    }, 64);
  }
  convert(previous?: string): Promise<CapturedSourceResult> {
    const task = this.#queue.then(() => this.run(previous));
    this.#queue = task.catch(() => undefined);
    return task;
  }
  /** 只接纳准确前值上的原生成功回执；未知间隔仍必须重新观察耐久主库。 */
  advance(input: PlannedReplicaCommit): Promise<boolean> {
    const frozen = { ...input, bytes: Buffer.from(input.bytes), sequences: { ...input.sequences } };
    const task = this.#queue.then(() => {
      this.check();
      const observed = this.#observation;
      if (!observed) return false;
      if (
        observed.stamp !== frozen.expected ||
        observed.batches.length ||
        observed.delta ||
        (observed.driver.pages && !observed.driver.pages.valid())
      ) {
        this.discard();
        return false;
      }
      try {
        const { driver, store } = observed;
        const tables = [...this.options.configuration.tables, ...metadata];
        const changes =
          frozen.bytes.length > 64 * 1024 * 1024 ? undefined : driver.inspect(frozen.bytes);
        if (!changes || changes.some(row => !tables.includes(row.table)))
          throw new Error("已确认安装超出来源观察范围");
        const previousStamp = driver.stamp();
        if (!store.installVerifiedCommit(frozen, frozen.verification, tables)) {
          driver.db.transaction(() => {
            driver.db.pragma("defer_foreign_keys=ON");
            if (frozen.bytes.length) driver.applyVerified(frozen.bytes, tables);
            applyAllocatorSequences(driver, frozen.sequences, this.options.configuration.tables);
          })();
          if (driver.stamp() !== previousStamp)
            store.invalidatePlanning({ previousStamp, changes });
        }
        observed.stamp = frozen.token;
        this.#installs++;
        return true;
      } catch (error) {
        this.discard();
        this.#trace.changed("capture", "stale", { role: "candidate" }, error);
        return false;
      }
    });
    this.#queue = task.catch(() => undefined);
    return task;
  }
  /** 恢复必须覆盖整个观察，不能把修正后的前值和旧端未处理的尾段拼在一起。 */
  private async recover(): Promise<CapturedSourceResult> {
    this.discard();
    const { recovery, configuration } = this.options;
    if (!recovery) throw new Error("未配置捕获恢复");
    const tables = recovery.tables.filter(name => configuration.tables.includes(name));
    const observed = await openObservation(this.access, this.options, undefined, tables);
    if (!observed) return { status: "stale", converted: 0 };
    const { driver, store, stamp, witness } = observed;
    let release: (() => Promise<void>) | undefined;
    try {
      const prepare = recovery.create(driver.db, store.profile);
      const partition = observed.partition;
      if (!partition) throw new Error("捕获隔离缺少核验结果");
      const { first, held, issues } = partition;
      const previous = readIsolation(driver.db);
      const pending: Batch[] = [];
      const ordered: Batch[] = [];
      // 恢复跨越分页，回传整队有序回执的摘要，原生自行从库中读取并逐笔核对。
      const digest = createHash("sha256");
      let count = 0,
        slice = Date.now();
      let page = observed.batches,
        corrected = false;
      await store.preparePageFacts(this.options.storeOptions?.onBootstrapProgress);
      while (page.length) {
        for (const batch of page) {
          this.check();
          if (this.access.yieldToHost && Date.now() - slice >= 12) {
            await this.access.yieldToHost();
            this.check();
            slice = Date.now();
          }
          digest.update(JSON.stringify([batch.id, batch.transactionId, batch.payloadHash]));
          if (held.has(batch.id)) pending.push(batch);
          else ordered.push(batch);
        }
        page = readBatchPage(driver, configuration, false, page[page.length - 1].id);
      }
      // 只有经用户补件的独立不可变清单可以提前，保证历史事件引用生成时已存在清单。
      if (first.size) ordered.sort((a, b) => Number(first.has(b.id)) - Number(first.has(a.id)));
      for (const batch of ordered) {
        if (this.access.yieldToHost && Date.now() - slice >= 12) {
          await this.access.yieldToHost();
          slice = Date.now();
        }
        this.check();
        const bytes = readBytes(driver, batch);
        const correction = await prepare(driver.inspect(bytes), batch.id);
        store.applyCaptured(bytes, correction);
        corrected ||= !!correction;
        count++;
      }
      // 用原始前值复查重排。留置批次只还原本机物理行，不产生事件，也不接受任何对其正文的覆盖。
      for (const batch of pending) {
        if (this.access.yieldToHost && Date.now() - slice >= 12) {
          await this.access.yieldToHost();
          slice = Date.now();
        }
        this.check();
        const bytes = readBytes(driver, batch);
        driver.db.transaction(() => {
          driver.db.exec("PRAGMA defer_foreign_keys=ON");
          driver.applyCaptured(bytes);
        })();
      }
      this.check();
      if ((!corrected && !pending.length && !previous) || (driver.pages && !driver.pages.valid()))
        return { status: "stale", converted: 0 };
      const delta = await readReplicaDelta(driver, this.access.stream?.create);
      release = delta.release;
      const length = delta.bytes ? delta.bytes.length : delta.changes.byteLength;
      if (delta.bytes && length > maxCaptureBytes)
        throw new Error("恢复增量超过提交预算，原批次保留");
      this.check();
      const isolation = pending.length
        ? { held: pending.map(batch => batch.id), issues }
        : undefined;
      const proposal = {
        expected: stamp,
        receipts: [],
        witness,
        recovery: digest.digest("hex"),
        isolation,
      };

      let committed: string | null;
      if (delta.changes) {
        if (!this.access.stream) throw new Error("捕获流不可用，保留原批次");
        committed = await this.access.stream.commit({ ...proposal, changes: delta.changes });
      } else committed = await this.access.commit({ ...proposal, bytes: delta.bytes });
      if (committed === null) return { status: "stale", converted: 0 };
      if (pending.length) {
        this.#trace.emit("capture", "unconfirmed", {
          role: "source",
          count,
          pending: pending.length,
          bytes: length,
        });
        return { status: "isolated", converted: count };
      }
      this.#trace.emit("capture", "drained", { role: "source", count, bytes: length });
      return {
        status: "committed",
        converted: count,
        metadataBytes: length,
        confirmedThrough: observed.after,
        observedThrough: observed.after,
        pending: false,
      };
    } finally {
      driver.stopDelta();
      store.close();
      await release?.();
    }
  }

  private async run(previous?: string): Promise<CapturedSourceResult> {
    const started = Date.now();
    let committing = false;
    let confirmed: CapturedSourceResult | undefined;
    let release: (() => Promise<void>) | undefined;
    try {
      this.check();
      const current = await this.access.observe();
      this.check();
      if (typeof current.stamp !== "string" || typeof current.pending !== "boolean")
        throw new Error("原生捕获水位无效");
      if (
        this.#observation?.store.pageContextChanged ||
        (this.#observation?.driver.pages && !this.#observation.driver.pages.valid())
      )
        this.discard();
      if (this.#observation) {
        if (current.stamp !== this.#observation.stamp) {
          if (!current.pending || !(await this.extend())) this.discard();
        } else this.#reuses++;
      }
      if (!current.pending) return { status: current.isolated ? "isolated" : "idle", converted: 0 };
      if (current.isolated && this.options.recovery) return await this.recover();
      // 已确认的空队列接收页可以提供写前映像。只有原生完整连续尾段才能推进它。
      const session = this.options.storeOptions?.pageSession;
      if (
        !this.#observation &&
        previous &&
        session &&
        this.access.localInverse &&
        this.access.openSnapshot
      ) {
        const driver = ReplicaStore.forkCaptureSource(session, previous);
        if (driver) {
          this.#observation = await openObservation(this.access, this.options, {
            driver,
            stamp: previous,
          });
          if (this.#observation && !(await this.extend())) this.discard();
        }
      }
      if (!this.#observation) {
        this.#snapshots++;
        this.#observation = await openObservation(
          {
            observe: () => this.access.observe(),
            tail: input => this.access.tail(input),
            snapshot: () => this.access.snapshot(),
            ...(this.access.openSnapshot
              ? { openSnapshot: this.access.openSnapshot.bind(this.access) }
              : {}),
            localInverse: this.access.localInverse,
            yieldToHost: this.access.yieldToHost?.bind(this.access),
            inverse: receipt => this.access.inverse(receipt),
            commit: input => this.access.commit(input),
            check: () => this.check(),
          },
          this.options
        );
        const snapshotStamp = this.#observation?.stamp;
        if (this.#observation) {
          await this.connectPreviousObservation(previous);
          if (!this.#observation) return { status: "stale", converted: 0 };
          if (this.access.localInverse && this.#observation.continuation)
            this.#observation.store.restorePageFacts(this.#observation.continuation.expected);
        }
        // 原生先核对整份写前映像和各批页差，私有副本已逐批验原件并逆转。
        if (
          this.#observation?.verifiedInverse &&
          this.#observation.driver.pages &&
          !this.#observation.continuation &&
          this.#observation.stamp === snapshotStamp
        )
          await this.#observation.store.restorePageReceipt(this.#observation.stamp);
        // 冷核验前先排除已无法提交的快照，连续追加仍可沿原观察处理。
        if (this.access.openSnapshot && this.#observation && !this.#observation.continuation) {
          const latest = await this.access.observe();
          this.check();
          if (
            latest.stamp !== this.#observation.stamp &&
            (!latest.pending || !(await this.extend()))
          ) {
            this.discard();
            return { status: "stale", converted: 0 };
          }
        }
      }
      this.check();
      const observed = this.#observation;
      if (!observed || !observed.batches.length) return { status: "idle", converted: 0 };
      const preparedAt = Date.now();
      const { driver, store, batches, prepared } = observed;
      const observedThrough = prepared?.observedThrough ?? observed.after;
      if (!prepared && !observed.delta) {
        driver.startDelta(metadata);
        observed.delta = true;
      }
      const recovery = this.options.recovery;
      let inspect: ReturnType<NonNullable<CapturedSourceOptions["recovery"]>["create"]> | undefined;
      const receipts: CapturedSourceReceipt[] = prepared ? [...prepared.receipts] : [];
      const touched = new Set<string>(prepared?.touched);
      const raw: Uint8Array[] = [...(observed.continuation?.confirmedLocal ?? [])];
      // 无续接分支的冷观察只需为小投影保留原件。超过投影预算后仍逐笔确认，不再堆积整批二进制。
      const projectionOnly = !observed.continuation && !observed.sequences;
      let localOnly = !prepared;
      let total = 0;
      let slice = Date.now();
      // 只尝试合并完整的小队列。原件和回执保留各自的顺序，接收副本仍按原件接续。
      const groupEnds = this.options.storeOptions?.captureGroupEnds;
      const compact =
        !prepared &&
        groupEnds &&
        !observed.nextPage &&
        !raw.length &&
        batches.length > 1 &&
        batches.length <= Math.min(this.#limit, 64) &&
        batches.reduce((sum, batch) => sum + batch.length, 0) <= Math.min(this.#budget, 256 * 1024);
      const candidates = compact ? batches.map(batch => readBytes(driver, batch)) : undefined;
      let combined = false;
      if (candidates && groupEnds) {
        const changes = candidates.map(bytes => driver.inspect(bytes));
        const ends =
          recovery && changes.some(batch => batch.some(row => recovery.tables.includes(row.table)))
            ? undefined
            : groupEnds(driver.db, store.profile, changes);
        if (
          ends?.at(-1) === candidates.length &&
          ends.every((end, i) => Number.isSafeInteger(end) && end > (ends[i - 1] ?? 0))
        ) {
          await store.preparePageFacts(this.options.storeOptions?.onBootstrapProgress);
          this.check();
          let start = 0;
          for (const end of ends) {
            store.applyCaptured(candidates.slice(start, end));
            start = end;
          }
          for (const rows of changes) for (const change of rows) touched.add(change.table);
          combined = true;
          localOnly = false;
        }
      }
      for (let index = 0; !prepared && index < batches.length; index++) {
        const batch = batches[index];
        if (!batch) throw new Error("原生捕获批次缺失");
        if (
          receipts.length >= this.#limit ||
          (receipts.length > 0 && total + batch.length > this.#budget)
        )
          break;
        if (
          batch.length > streamThreshold &&
          this.options.createCaptureSpool &&
          this.access.localInverse &&
          !driver.pages &&
          !batch.bytes
        ) {
          if (receipts.length) break;
          await store.preparePageFacts(this.options.storeOptions?.onBootstrapProgress);
          this.check();
          let needsRecovery = false;
          withCaptureFile(driver, batch, this.options.createCaptureSpool, source => {
            if (recovery) {
              visitCapturePages(driver, source, rows => {
                this.check();
                if (rows.some(row => recovery.tables.includes(row.table))) needsRecovery = true;
              });
              if (needsRecovery) return;
            }
            localOnly = false;
            store.applyCapturedStream(
              source,
              table => touched.add(table),
              () => this.check(),
              this.options.stageCaptureRow
            );
          });
          if (!needsRecovery) {
            receipts.push({
              id: batch.id,
              transactionId: batch.transactionId,
              payloadHash: batch.payloadHash,
            });
            total += batch.length;
            break;
          }
        }
        if (batch.length > (this.options.maxBytes ?? maxCaptureBytes))
          throw new Error("单份原生捕获超过本轮转换预算，原批次保留");
        if (this.access.yieldToHost && Date.now() - slice >= 12) {
          await this.access.yieldToHost();
          this.check();
          slice = Date.now();
        }
        const bytes = candidates?.[index] ?? readBytes(driver, batch);
        const changes = combined ? [] : driver.inspect(bytes);
        if (recovery && changes.some(change => recovery.tables.includes(change.table))) {
          inspect ??= recovery.create(driver.db, store.profile);
          let repair;
          try {
            repair = await inspect(changes, batch.id);
          } catch (error) {
            if (!(error instanceof UnresolvedCapture)) throw error;
            repair = true;
          }
          if (repair) return await this.recover();
        }
        if (!combined && !replayLocalCapture(store, bytes, observed.policies, touched, changes)) {
          localOnly = false;
          await store.preparePageFacts(this.options.storeOptions?.onBootstrapProgress);
          this.check();
          store.applyCaptured(bytes);
        }
        if (projectionOnly && total + bytes.length > ReplicaStore.captureProjectionBudget)
          raw.length = 0;
        else raw.push(bytes);
        receipts.push({
          id: batch.id,
          transactionId: batch.transactionId,
          payloadHash: batch.payloadHash,
        });
        total += bytes.length;
      }
      const confirmedThrough = receipts.at(-1)?.id;
      if (!confirmedThrough) throw new Error("原生捕获队首缺失");
      const capturedAt = Date.now();
      const proof =
        !prepared &&
        !projectionOnly &&
        raw.length <= 256 &&
        raw.reduce((size, batch) => size + batch.length, 0) <= 16 * 1024 * 1024
          ? observed.continuation
          : undefined;
      if (!observed.nextPage && receipts.length === batches.length && observed.sequences) {
        const sequences = observed.sequences;
        const previousStamp = driver.stamp();
        driver.db.transaction(() =>
          applyAllocatorSequences(driver, sequences, this.options.configuration.tables)
        )();
        if (driver.stamp() !== previousStamp)
          store.invalidatePlanning({ previousStamp, changes: [] });
      }
      const delta: Awaited<ReturnType<typeof readReplicaDelta>> = prepared
        ? { bytes: prepared.bytes }
        : await readReplicaDelta(driver, this.access.stream?.create);
      release = delta.release;
      const bytes = delta.bytes;
      const length = bytes?.length ?? delta.changes!.byteLength;
      // 两次提交都遇到追加时，保留同一写前水位和已验证的纯本机原件，直到队首获确认。
      const localPrefix =
        prepared?.localPrefix ??
        (localOnly && !length && proof ? { expected: proof.expected, batches: raw } : undefined);
      if (observed.delta) {
        driver.stopDelta();
        observed.delta = false;
      }
      this.check();
      if (bytes && bytes.length > 64 * 1024 * 1024)
        throw new Error("捕获转换元数据超过提交预算，原批次保留");
      if (driver.pages && !driver.pages.valid()) {
        this.discard();
        return { status: "stale", converted: 0 };
      }
      committing = true;
      const continuationMaterial =
        bytes && !observed.nextPage && receipts.length === batches.length && proof
          ? { expected: proof.expected, bytes, batches: raw, sequences: proof.sequences }
          : undefined;
      // 绑定本轮已核验的队首，未转换尾段仍由原生保留，不能带着旧候选跨轮签发。
      let receipt: ReturnType<ReplicaStore["prepareCommitReceipt"]>;
      if (!prepared && driver.pages) {
        store.stageCaptureProjection(
          observed.continuation?.expected,
          bytes && !observed.nextPage && observed.sequences ? raw : []
        );
        const eligible = bytes && !observed.nextPage && observed.verifiedInverse;
        try {
          store.checkCaptureProjection(this.options.storeOptions?.projector, eligible ? raw : []);
          if (eligible) receipt = store.prepareCommitReceipt(observed.stamp, "capture");
        } catch (error) {
          this.#trace.changed(
            "capture",
            "unconfirmed",
            { step: "fact-receipt", reason: "receipt-error" },
            error
          );
        }
      }
      const verification = continuationMaterial && store.verifyCommitMaterial(continuationMaterial);
      const commitAt = Date.now();
      const commit = () =>
        delta.changes
          ? this.access.stream!.commit({
              expected: observed.stamp,
              changes: delta.changes,
              receipts,
              witness: observed.witness,
            })
          : this.access.commit({
              expected: observed.stamp,
              bytes: delta.bytes,
              ...(receipt && { receipt }),
              receipts,
              witness: observed.witness,
            });
      let committed = await commit();
      this.check();
      // 核验期间若只追加了可证明连续的捕获，按新水位重试一次，仍只确认原队首。
      const appended = async () => (await this.extend()) && (!driver.pages || driver.pages.valid());
      const retry = committed === null && (await appended());
      if (retry) {
        committed = await commit();
        this.check();
      }
      if (committed === null) {
        this.#trace.emit("capture", "stale", {
          count: receipts.length,
          tables: [...touched].slice(0, 16),
        });
        // 两次抢先都只在尾部追加时，下一轮仍只提交已转换的原队首。失证或流式材料不跨轮保存。
        committing = false;
        if (retry && bytes && bytes.length <= 512 * 1024 && (await appended()))
          observed.prepared = { bytes, receipts, touched, observedThrough, localPrefix };
        else this.discard();
        return { status: "stale", converted: 0 };
      }
      observed.prepared = undefined;
      const committedAt = Date.now();
      this.#trace.emit("capture", "converted", {
        tables: [...touched].slice(0, 16),
        count: receipts.length,
        bytes: length,
        role: "source",
        setupMs: preparedAt - started,
        captureMs: capturedAt - preparedAt,
        encodeMs: commitAt - capturedAt,
        commitMs: committedAt - commitAt,
        durationMs: committedAt - started,
      });
      // 提交确认后旧 WAL 页仍可能过期。丢弃观察后重读耐久队首，不重放已确认的批次。
      confirmed = {
        status: "committed",
        converted: receipts.length,
        pending: true,
        metadataBytes: length,
        observedThrough,
        confirmedThrough,
      };
      committing = false;
      observed.batches.splice(0, receipts.length);
      if (!observed.batches.length && observed.nextPage) {
        observed.batches = readBatchPage(
          driver,
          this.options.configuration,
          false,
          confirmedThrough
        );
        const last = observed.batches.at(-1);
        if (!last) throw new Error("原观察后续队列页缺失");
        if (last.id === observed.nextPage.last) {
          observed.batches.push(...observed.nextPage.tail);
          observed.nextPage = undefined;
        }
      }
      observed.stamp = committed;
      const pending = observed.batches.length > 0;
      if (!pending)
        this.#trace.emit("capture", "drained", {
          count: receipts.length,
          eventHash: receipts[0]?.payloadHash,
          role: "source",
        });
      if (!pending) {
        observed.sequences = undefined;
        store.confirmPageFacts(committed, "capture");
      }
      // 纯本机队首不产生复制元数据。新写入抢先时保留已确认的前缀，排空后一次接续接收副本。
      observed.continuation =
        pending && localPrefix && observed.sequences
          ? {
              expected: localPrefix.expected,
              sequences: observed.sequences,
              confirmedLocal: localPrefix.batches,
            }
          : undefined;
      const continuation =
        bytes && !pending && proof
          ? {
              expected: proof.expected,
              token: committed,
              bytes,
              batches: raw,
              sequences: proof.sequences,
              verification,
            }
          : undefined;
      // 内存映像超过预算后重新核验边界；文件观察继续沿既有尾段证明接纳。
      if (
        driver.db.memory &&
        Number(driver.db.pragma("page_count", { simple: true })) *
          Number(driver.db.pragma("page_size", { simple: true })) >
          256 * 1024 * 1024
      )
        this.discard();
      return {
        ...confirmed,
        pending,
        continuation,
      };
    } catch (cause) {
      const error = committing ? cause : (this.#observation?.driver.pages?.failure?.() ?? cause);
      const code = error instanceof Error ? error.message : error;
      if (!committing && code === "REPLICA_PAGES_STALE") {
        this.discard();
        this.#trace.emit("capture", "stale", { role: "candidate" });
        return confirmed ?? { status: "stale", converted: 0 };
      }
      this.#trace.changed(
        "capture",
        committing ? "unconfirmed" : "rollback",
        {
          role: committing ? "source" : "candidate",
          sqliteCode:
            typeof code === "string" && code.startsWith("REPLICA_PAGES_IO:")
              ? Number(code.split(":")[1])
              : undefined,
        },
        error
      );
      this.discard();
      throw error;
    } finally {
      await release?.();
    }
  }
  private async connectPreviousObservation(previous?: string): Promise<void> {
    const observed = this.#observation;
    if (!observed) return;
    const verified = observed.store.verifiedPageToken;
    let expected = previous ?? verified;
    if (!expected) return;
    let tail = await this.access.tail({ expected, after: "0" });
    this.check();
    // 分批确认后接收副本可能落后。旧水位断链时仍可从已核验的水位独立取证。
    if (tail.status === "snapshot-required" && verified && verified !== expected) {
      expected = verified;
      tail = await this.access.tail({ expected, after: "0" });
      this.check();
    }
    if (tail.status === "snapshot-required") {
      this.#trace.emit("capture", "summary", {
        step: "capture-queue",
        reason: "receipt-unavailable",
      });
      return;
    }
    // 快照之后可能又有编辑。只接纳从快照水位出发且与完整尾段到达同一水位的追加。
    if (
      tail.stamp !== observed.stamp &&
      (!this.access.openSnapshot || !(await this.extend()) || tail.stamp !== observed.stamp)
    ) {
      this.#trace.emit("capture", "stale", { step: "capture-queue", reason: "receipt-stale" });
      this.discard();
      return;
    }
    if (
      tail.status !== "ready" ||
      !Array.isArray(tail.batches) ||
      tail.batches.length > 256 ||
      !tail.sequences ||
      typeof tail.sequences !== "object" ||
      Array.isArray(tail.sequences) ||
      Object.values(tail.sequences).some(value => typeof value !== "string")
    )
      throw new Error("原生捕获尾段回执无效");
    let batches = observed.batches;
    if (observed.nextPage) {
      const last = batches.at(-1);
      if (!last) return;
      const next = readBatchPage(observed.driver, this.options.configuration, false, last.id);
      if (next.at(-1)?.id !== observed.nextPage.last) return;
      batches = [...batches, ...next, ...observed.nextPage.tail];
    }
    if (tail.batches.length !== batches.length) return;
    let bytes = 0;
    for (const [index, item] of tail.batches.entries()) {
      const batch = batches[index];
      if (
        !batch ||
        item.receipt.id !== batch.id ||
        item.receipt.transactionId !== batch.transactionId ||
        item.receipt.payloadHash !== batch.payloadHash ||
        !isReplicaBytes(item.bytes) ||
        item.bytes.length !== batch.length ||
        hash(item.bytes) !== batch.payloadHash
      )
        throw new Error("原生捕获尾段与隔离原件不符");
      bytes += item.bytes.length;
      if (bytes > 16 * 1024 * 1024) throw new Error("原生捕获尾段超过预算");
    }
    observed.sequences = { ...tail.sequences };
    observed.continuation = { expected, sequences: observed.sequences };
  }
  private async extend(): Promise<boolean> {
    const observed = this.#observation;
    if (!observed) return false;
    const tail = await this.access.tail({ expected: observed.stamp, after: observed.after });
    this.check();
    if (tail.status === "snapshot-required") return false;
    if (
      tail.status !== "ready" ||
      typeof tail.stamp !== "string" ||
      !Array.isArray(tail.batches) ||
      !tail.sequences ||
      typeof tail.sequences !== "object" ||
      Array.isArray(tail.sequences) ||
      Object.values(tail.sequences).some(value => typeof value !== "string") ||
      !tail.batches.length ||
      tail.batches.length > 256
    )
      throw new Error("原生捕获尾段回执无效");
    const batches: Batch[] = [];
    let after = BigInt(observed.after),
      total = 0;
    for (const item of tail.batches) {
      const { receipt } = item;
      if (
        !/^[1-9]\d*$/.test(receipt.id) ||
        BigInt(receipt.id) <= after ||
        !receipt.transactionId ||
        !/^[a-f0-9]{64}$/.test(receipt.payloadHash) ||
        !isReplicaBytes(item.bytes) ||
        !item.bytes.length ||
        hash(item.bytes) !== receipt.payloadHash
      )
        throw new Error("原生捕获尾段身份、顺序或摘要错误");
      after = BigInt(receipt.id);
      total += item.bytes.length;
      if (total > 16 * 1024 * 1024) throw new Error("原生捕获尾段超过预算");
      if (
        observed.driver
          .inspect(item.bytes)
          .some(row => !this.options.configuration.tables.includes(row.table))
      )
        throw new Error("新增捕获超出已配置物理表");
      batches.push({
        ...receipt,
        length: item.bytes.length,
        parts: Math.ceil(item.bytes.length / 524288),
        bytes: Buffer.from(item.bytes),
      });
    }
    // 快照内的原件仍按页读取，新增批次只能排在最后一页之后。
    const queue = observed.nextPage?.tail ?? observed.batches;
    if (
      queue.length + batches.length > 8192 ||
      queue.reduce((sum, batch) => sum + (batch.bytes?.length ?? 0), total) > 64 * 1024 * 1024
    )
      return false;
    if (!observed.batches.length && this.access.localInverse)
      observed.store.restorePageFacts(observed.stamp);
    observed.sequences = { ...tail.sequences };
    if (!observed.batches.length)
      observed.continuation = { expected: observed.stamp, sequences: observed.sequences };
    else if (observed.continuation?.confirmedLocal)
      observed.continuation.sequences = observed.sequences;
    else observed.continuation = undefined;
    queue.push(...batches);
    observed.after = String(after);
    observed.stamp = tail.stamp;
    this.#tails++;
    this.#tailBatches += batches.length;
    return true;
  }
}
export async function convertCapturedSource(
  access: CapturedSourceAccess,
  options: CapturedSourceOptions
): Promise<CapturedSourceResult> {
  const planner = new CapturedSourcePlanner(access, options);
  try {
    return await planner.convert();
  } finally {
    await planner.close();
  }
}

// 接收规划只读取已进入复制历史的事实。待补件原件在主库和规划副本中均保留，回收仍受阻。
export function rewindIsolatedCapture(
  driver: ReplicaDriver,
  configuration: CapturedSourceConfiguration
): boolean {
  const saved = readIsolation(driver.db);
  if (!saved) return false;
  const digest = createHash("sha256");
  let index = 0;
  let page = readBatchPage(driver, configuration, false);
  while (page.length) {
    for (const item of page) {
      if (item.id !== saved.held[index++])
        throw new Error("REPLICA_CAPTURE_PENDING: 待处理修改已经变化");
      digest.update(JSON.stringify([item.id, item.transactionId, item.payloadHash]));
    }
    page = readBatchPage(driver, configuration, false, page[page.length - 1].id);
  }
  if (saved.dirty || !index || index !== saved.held.length || digest.digest("hex") !== saved.digest)
    throw new Error("REPLICA_CAPTURE_PENDING: 需要重新核验待处理修改");
  page = readBatchPage(driver, configuration, true);
  while (page.length) {
    for (const item of page) {
      const bytes = readBytes(driver, item);
      driver.db.transaction(() => {
        driver.db.exec("PRAGMA defer_foreign_keys=ON");
        driver.applyCaptured(bytes, true);
      })();
    }
    page = readBatchPage(driver, configuration, true, page[page.length - 1].id);
  }
  return true;
}
