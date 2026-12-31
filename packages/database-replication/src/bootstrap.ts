import { archiveInstallations } from "./archive-boundary";
import { isReplicaBytes } from "./bytes";
import type Database from "better-sqlite3";
import {
  canonicalJson,
  compileReplicationProfile,
  replicaMetadataPolicies,
  REPLICA_METADATA,
  type ReplicaCheckpointSource,
  type ReplicationProfile,
  type ReplicaCodecs,
} from "@tau/db-schema/replication";
import type { CapturedSourceOptions } from "./captured-source";
import type { ReplicaDiagnosticDetail } from "./diagnostics";
import type { CapturedRow, ReplicaDriver } from "./driver";
import { ReplicaStore } from "./store";
import { standaloneImage } from "./physical";
import { allocatorSequences } from "./allocator-sequences";
import { readReplicationCatalog } from "./catalog";
import { createHash } from "./crypto";
import { importReplicaRollup } from "./rollup-import";
import type { VerifiedReplicaRollup } from "./rollup-transfer";
import { REPLICA_ROLLUP_INSTALL_METADATA, type ReplicaRollupWitness } from "./rollup-installation";
import {
  readVerifiedChanges,
  type ReplicaChangesetSource,
  type ReplicaChangesetSpool,
} from "./changeset";

export const archiveJoins = new WeakMap<
  ReplicaRollupWitness,
  NonNullable<ReturnType<typeof archiveInstallations.get>>
>();
export type ReplicaBootstrapObservation =
  | { readonly status: "ready" }
  | { readonly status: "snapshot"; readonly stamp: string; readonly image: Uint8Array };
export interface ReplicaBootstrapCommit {
  metadataStorage?: 2;
  expected: string;
  preparation?: string;
  join?: {
    tables: readonly string[];
    sequences: Readonly<Record<string, string>>;
    profile: string;
    rollup?: ReplicaRollupWitness;
  };
}
export type ReplicaBootstrapJoinSource =
  | ReplicaCheckpointSource
  | {
      readonly rollup: VerifiedReplicaRollup;
      readonly schemaRevision: number;
      readonly profileHistory?: ReplicaCheckpointSource["profileHistory"];
    };
/** 只读初始见证与规划副本之间的 SQLite 差量。释放前可重复核验封口流。 */
export interface ReplicaJoinDelta {
  finish(): ReplicaChangesetSource;
  close(): void;
}

type BootstrapStep = Extract<ReplicaDiagnosticDetail["step"], `bootstrap-${string}`>;

function bootstrapSqliteCode(error: unknown): number | undefined {
  try {
    if (error instanceof Error && "resultCode" in error) {
      const code = error.resultCode;
      if (typeof code === "number") return code;
    }
  } catch {
    // 外部异常的属性可能不可读，不能覆盖原错误。
  }
}

export interface ReplicaBootstrapAccess {
  observe(): Promise<ReplicaBootstrapObservation>;
  createDriver(image: Uint8Array): Promise<ReplicaDriver>;
  openSnapshot?(): Promise<
    | { readonly status: "ready" }
    | { readonly status: "snapshot"; readonly stamp: string; readonly driver: ReplicaDriver }
  >;
  checkpoint?(profile: ReplicationProfile): Promise<ReplicaBootstrapJoinSource>;
  commit(input: ReplicaBootstrapCommit & { bytes: Uint8Array }): Promise<string | null>;
  readonly changes?: {
    beginJoin?(driver: ReplicaDriver, tables: readonly string[]): ReplicaJoinDelta | undefined;
    create(): ReplicaChangesetSpool | Promise<ReplicaChangesetSpool>;
    commit(
      input: ReplicaBootstrapCommit & { changes: ReplicaChangesetSource }
    ): Promise<string | null>;
  };
  readonly preparation?: {
    readonly kind: string;
    readonly tables: readonly string[];
    run(
      database: Database.Database,
      check: () => void,
      driver: ReplicaDriver,
      codecs?: ReplicaCodecs,
      onStep?: (step: BootstrapStep) => void
    ): void | Promise<void>;
  };
  check(): void;
}

const metadata = [
  "replica_state",
  "replica_identity",
  "replica_rows",
  "replica_row_origins",
  "replica_reference_basis",
  "replica_capture_state",
];

export function isBootstrapProfileMaterial(row: CapturedRow, profileHash: string): boolean {
  const key = row.newValues[0];
  return (
    row.table === "schema_meta" &&
    row.operation === "insert" &&
    typeof key === "string" &&
    (key === "replica:profile-path" ||
      key === `replica:definition:${profileHash}` ||
      /^replica:compiled:[0-9a-f]{64}$/.test(key))
  );
}

/** 首次基线与捕获一起规划；加入只接纳共同检查点，不合并独立资料库。 */
export async function prepareReplicaBootstrap(
  options: Omit<CapturedSourceOptions, "createDriver">,
  access: ReplicaBootstrapAccess
): Promise<void> {
  const configuration = structuredClone(options.configuration);
  const policies = structuredClone(options.policies);
  const diagnostics = options.storeOptions?.diagnostics;
  for (let attempt = 0; attempt < 3; attempt++) {
    let spool: ReplicaChangesetSpool | undefined;
    let joinDelta: ReplicaJoinDelta | undefined;
    let step: BootstrapStep = "bootstrap-snapshot";
    let started = performance.now();
    let table: string | undefined;
    const enter = (next: BootstrapStep, currentTable?: string) => {
      if (step !== next) started = performance.now();
      step = next;
      table = currentTable;
    };
    try {
      access.check();
      const observation = access.openSnapshot
        ? await access.openSnapshot()
        : await access.observe();
      let driver =
        observation?.status === "snapshot" && "driver" in observation
          ? observation.driver
          : undefined;
      let store: ReplicaStore | undefined;
      let bytes: Uint8Array | undefined;
      let changes: ReplicaChangesetSource | undefined;
      let join: ReplicaBootstrapCommit["join"];
      try {
        access.check();
        if (observation?.status === "ready") return;
        if (
          observation?.status !== "snapshot" ||
          typeof observation.stamp !== "string" ||
          !observation.stamp ||
          observation.stamp.length > 1024 ||
          (!driver &&
            (!("image" in observation) ||
              !isReplicaBytes(observation.image) ||
              !observation.image.length ||
              observation.image.length > 256 * 1024 * 1024))
        )
          throw new Error("REPLICA_REPLY_INVALID: 首次登记观察无效，原材料保留");
        if (!driver && "image" in observation)
          driver = await access.createDriver(standaloneImage(observation.image));
        if (!driver) throw new Error("REPLICA_REPLY_INVALID: 首次登记缺少隔离规划连接");
        access.check();
        enter("bootstrap-delta");
        const hasSchemaMeta = driver.db
          .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schema_meta'")
          .get();
        const preparedTables = !access.checkpoint ? (access.preparation?.tables ?? []) : [];
        if (
          preparedTables.some(
            table => !configuration.tables.includes(table) && policies[table]?.scope !== "local"
          )
        )
          throw new Error("REPLICA_PREPARATION_SCOPE: 首次准备缺少捕获范围，原件保留");
        const tables = [
          ...new Set([
            ...configuration.tables,
            ...preparedTables,
            ...REPLICA_METADATA,
            ...(hasSchemaMeta ? ["schema_meta"] : []),
          ]),
        ];
        if (access.checkpoint) joinDelta = access.changes?.beginJoin?.(driver, tables);
        if (!joinDelta) driver.startDelta(tables);
        if (access.preparation && !access.checkpoint) {
          enter("bootstrap-prepare");
          await access.preparation.run(driver.db, access.check, driver, options.codecs, enter);
          access.check();
        }
        let checkpoint: ReplicaBootstrapJoinSource | undefined;
        let profileMaterial: string | undefined;
        if (access.checkpoint) {
          enter("bootstrap-profile");
          const profile = await compileReplicationProfile(
            readReplicationCatalog(driver.db),
            { ...policies, ...replicaMetadataPolicies },
            async bytes => {
              profileMaterial = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
              return createHash("sha256").update(bytes).digest("hex");
            }
          );
          access.check();
          if (profile.hash !== configuration.profileHash)
            throw new Error("REPLICA_PROFILE_CHANGED: 首次加入结构不匹配，原材料保留");
          for (const table of profile.tables)
            if (
              driver.db.prepare(`SELECT 1 FROM "${table.name.replaceAll('"', '""')}" LIMIT 1`).get()
            )
              throw new Error("REPLICA_BOOTSTRAP_NOT_EMPTY: 加入不能覆盖现有资料");
          enter("bootstrap-checkpoint");
          checkpoint = await access.checkpoint(profile);
          access.check();
        }
        const identity = {
          source: configuration.sourceId,
          epoch: configuration.epoch,
          actor: configuration.actor,
        };
        enter("bootstrap-store");
        store =
          checkpoint && "rollup" in checkpoint
            ? await importReplicaRollup({
                driver,
                configuration: identity,
                policies,
                rollup: checkpoint.rollup,
                schemaRevision: checkpoint.schemaRevision,
                profileHistory: checkpoint.profileHistory,
                codecs: options.codecs,
                options: { ...options.storeOptions, initialization: "create" },
              })
            : await ReplicaStore.open(
                driver,
                identity,
                policies,
                checkpoint,
                undefined,
                options.codecs,
                {
                  ...options.storeOptions,
                  initialization: "create",
                  onBootstrapProgress(progress) {
                    if (progress.stage === "scanning") enter("bootstrap-scan", progress.table);
                    if (progress.stage === "building") enter("bootstrap-build", progress.table);
                    options.storeOptions?.onBootstrapProgress?.(progress);
                  },
                }
              );
        enter("bootstrap-capture");
        access.check();
        if (store.profile.hash !== configuration.profileHash)
          throw new Error("REPLICA_PROFILE_CHANGED: 首次登记结构不匹配，原材料保留");
        if (store.profile.tables.some(table => !configuration.tables.includes(table.name)))
          throw new Error("REPLICA_CAPTURE_MIGRATION_REQUIRED: 首次捕获范围未覆盖全部基线事实");
        // 加入时一并交付可读投影，离线打开也不能依赖后续网络轮次。
        if (checkpoint && store.projectionTables.length) store.reconcile();
        driver.db
          .prepare(
            "INSERT INTO replica_capture_state(id,configuration,schema_cookie) VALUES('main',?,?)"
          )
          .run(canonicalJson(configuration), driver.db.pragma("schema_version", { simple: true }));
        const archive =
          checkpoint && "rollup" in checkpoint
            ? archiveInstallations.get(checkpoint.rollup)
            : undefined;
        if (checkpoint) {
          if (profileMaterial === undefined)
            throw new Error("REPLICA_BOOTSTRAP_INVALID: 加入缺少结构见证");
          join = {
            tables: store.profile.tables.map(table => table.name).sort(),
            sequences: allocatorSequences(driver, configuration.tables),
            profile: profileMaterial,
            ...("rollup" in checkpoint
              ? {
                  rollup: {
                    id: checkpoint.rollup.id,
                    ...(archive?.payload ? { payload: archive.payload } : {}),
                    manifest: archive?.manifest ?? canonicalJson(checkpoint.rollup.manifest),
                  },
                }
              : {}),
          };
        }
        if (archive && join?.rollup) archiveJoins.set(join.rollup, archive);
        const validate = (row: CapturedRow) => {
          if (
            row.table === "schema_meta"
              ? !(join && isBootstrapProfileMaterial(row, configuration.profileHash))
              : (join && row.operation !== "insert") ||
                (!metadata.some(name => name === row.table) &&
                  !(join?.rollup && REPLICA_ROLLUP_INSTALL_METADATA.includes(row.table)) &&
                  !(archive && row.table === "replica_rollup_frames") &&
                  !(join && configuration.tables.includes(row.table)) &&
                  !(!join && access.preparation?.tables.includes(row.table)))
          )
            throw new Error("REPLICA_BOOTSTRAP_INVALID: 首次基线修改越出核验范围");
        };
        enter("bootstrap-export");
        if (access.changes) {
          if (joinDelta) changes = joinDelta.finish();
          else {
            const output = await access.changes.create();
            spool = output;
            driver.writeDelta(bytes => output.write(bytes));
            changes = output.seal();
          }
          const current = driver;
          enter("bootstrap-verify");
          readVerifiedChanges(changes, read => current.visitChanges(read, validate));
        } else {
          bytes = driver.takeDelta();
          if (!bytes.length || bytes.length > 64 * 1024 * 1024)
            throw new Error("REPLICA_BOOTSTRAP_INVALID: 首次基线超出平面字节预算");
          enter("bootstrap-verify");
          driver.inspect(bytes).forEach(validate);
        }
        enter("bootstrap-close");
      } finally {
        if (driver?.db.open) {
          try {
            if (!joinDelta) driver.stopDelta();
          } finally {
            if (store) store.close();
            else driver.close();
          }
        }
      }
      enter("bootstrap-commit");
      access.check();
      const input: ReplicaBootstrapCommit = {
        expected: observation.stamp,
        ...(options.storeOptions?.metadataStorage === 2 ? { metadataStorage: 2 } : {}),
        ...(!join && access.preparation ? { preparation: access.preparation.kind } : {}),
        ...(join ? { join } : {}),
      };
      if (!changes && !bytes) throw new Error("REPLICA_BOOTSTRAP_INVALID: 首次基线缺少变化材料");
      const committed =
        changes && access.changes
          ? await access.changes.commit({ ...input, changes })
          : await access.commit({ ...input, bytes: bytes as Uint8Array });
      access.check();
      if (committed !== null) {
        if (typeof committed !== "string" || !committed)
          throw new Error("REPLICA_REPLY_INVALID: 首次登记提交回执无效");
        return;
      }
    } catch (error) {
      // Worker 回传时只剩消息，在这里保留 SQLite 数字码和最后执行的步骤。
      diagnostics?.emit(
        "plan",
        "summary",
        {
          storageStage: "bootstrap",
          step,
          table,
          outcome: "error",
          durationMs: performance.now() - started,
          sqliteCode: bootstrapSqliteCode(error),
        },
        error
      );
      throw error;
    } finally {
      joinDelta?.close();
      spool?.close();
    }
  }
  throw new Error("REPLICA_BOOTSTRAP_CONFLICT: 首次登记期间资料持续变化，原资料保留，可重试");
}
