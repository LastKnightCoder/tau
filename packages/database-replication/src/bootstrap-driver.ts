import { archiveBoundary } from "./archive-boundary";
import { readReplicaAppliedHorizon } from "./applied-horizon";
import {
  canonicalJson,
  compileReplicationProfile,
  REPLICA_METADATA,
  replicaMetadataPolicies,
} from "@tau/db-schema/replication";
import { applyAllocatorSequences } from "./allocator-sequences";
import {
  archiveJoins,
  isBootstrapProfileMaterial,
  prepareReplicaBootstrap,
  type ReplicaBootstrapAccess,
  type ReplicaBootstrapCommit,
} from "./bootstrap";
import type { CapturedSourceOptions } from "./captured-source";
import { quoteIdentifier, readReplicationCatalog } from "./catalog";
import {
  applyVerifiedChanges,
  type ReplicaChangesetSource,
  type ReplicaChangesetSpool,
} from "./changeset";
import { createHash } from "./crypto";
import type { CapturedRow, ReplicaDriver } from "./driver";
import { finalizeReplicaBootstrapStorage, packReplicaMetadata } from "./metadata-maintenance";
import { replicaMaterialExists } from "./replica-material";
import {
  assertReplicaRollupInstallation,
  readReplicaRollupWitness,
  REPLICA_ROLLUP_INSTALL_METADATA,
} from "./rollup-installation";

const baseline = [
  "replica_state",
  "replica_identity",
  "replica_rows",
  "replica_row_origins",
  "replica_reference_basis",
  "replica_capture_state",
];

/** 直连宿主的加入也在隔离副本规划；原连接只在最后的CAS事务接纳完整基线。 */
export async function prepareDriverReplicaJoin(
  driver: ReplicaDriver,
  options: Omit<CapturedSourceOptions, "createDriver">,
  access: Pick<ReplicaBootstrapAccess, "check" | "createDriver"> &
    Required<Pick<ReplicaBootstrapAccess, "checkpoint">> & {
      beforeCommit(): Promise<void>;
      createChanges?(): ReplicaChangesetSpool;
    }
): Promise<void> {
  const configuration = structuredClone(options.configuration);
  const policies = structuredClone(options.policies);
  access.check();
  packReplicaMetadata(driver.db);
  const profile = await compileReplicationProfile(
    readReplicationCatalog(driver.db),
    { ...policies, ...replicaMetadataPolicies },
    async bytes => createHash("sha256").update(bytes).digest("hex")
  );
  access.check();
  if (profile.hash !== configuration.profileHash)
    throw new Error("REPLICA_PROFILE_CHANGED: 原连接与基线登记结构不符");
  const facts = profile.tables.map(table => table.name).sort();
  const observed = [
    ...new Set([
      ...configuration.tables,
      ...REPLICA_METADATA,
      ...baseline,
      ...(driver.db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schema_meta'")
        .get()
        ? ["schema_meta"]
        : []),
    ]),
  ];
  const ready = () => {
    access.check();
    const state = driver.db
      .prepare("SELECT source_id,epoch,actor_id,profile_hash FROM replica_state WHERE id='main'")
      .get() as
      | { source_id: string; epoch: string; actor_id: string; profile_hash: string }
      | undefined;
    if (state) {
      const capture = driver.db
        .prepare("SELECT configuration,schema_cookie FROM replica_capture_state WHERE id='main'")
        .get() as { configuration: string; schema_cookie: bigint } | undefined;
      if (
        state.source_id !== configuration.sourceId ||
        state.epoch !== configuration.epoch ||
        state.actor_id !== configuration.actor ||
        state.profile_hash !== configuration.profileHash ||
        !capture ||
        canonicalJson(JSON.parse(capture.configuration)) !== canonicalJson(configuration) ||
        capture.schema_cookie !==
          BigInt(driver.db.pragma("schema_version", { simple: true }) as bigint)
      )
        throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 原基线或捕获与登记不符");
      return true;
    }
    if (replicaMaterialExists(driver.db, { allowEmptyReferenceLayout: true }))
      throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 旧复制或捕获材料须显式接管");
    return false;
  };
  const commit = async (
    input: ReplicaBootstrapCommit & ({ bytes: Uint8Array } | { changes: ReplicaChangesetSource })
  ) => {
    const archive = input.join?.rollup && archiveJoins.get(input.join.rollup);
    await access.beforeCommit();
    await archive?.check(configuration.actor);
    access.check();
    const committed = driver.db
      .transaction(() => {
        if (ready()) return true;
        if (driver.stamp() !== input.expected) return false;
        const join = input.join;
        if (
          !join ||
          ("bytes" in input && (!input.bytes.length || input.bytes.length > 64 * 1024 * 1024)) ||
          createHash("sha256").update(join.profile).digest("hex") !== profile.hash ||
          canonicalJson(join.tables) !== canonicalJson(facts)
        )
          throw new Error("REPLICA_BOOTSTRAP_INVALID: 加入范围或结构见证与原登记不符");
        for (const table of facts)
          if (driver.db.prepare(`SELECT 1 FROM ${quoteIdentifier(table)} LIMIT 1`).get())
            throw new Error("REPLICA_BOOTSTRAP_NOT_EMPTY: 加入不能覆盖现有资料");
        const rollup =
          join.rollup && !archive
            ? readReplicaRollupWitness(join.rollup, {
                source: configuration.sourceId,
                epoch: configuration.epoch,
                profile: configuration.profileHash,
                protocolEpoch: options.storeOptions?.protocolEpoch,
                compatibleReadEpochs: options.storeOptions?.compatibleReadEpochs,
              })
            : undefined;
        const validate = (row: CapturedRow) => {
          if (
            row.operation !== "insert" ||
            (row.table === "schema_meta"
              ? !isBootstrapProfileMaterial(row, configuration.profileHash)
              : !baseline.includes(row.table) &&
                !facts.includes(row.table) &&
                !(
                  policies[row.table]?.scope === "projection" &&
                  configuration.tables.includes(row.table)
                ) &&
                !((rollup || archive) && REPLICA_ROLLUP_INSTALL_METADATA.includes(row.table)) &&
                !(archive && row.table === "replica_rollup_frames"))
          )
            throw new Error("REPLICA_BOOTSTRAP_INVALID: 首次基线越出核验范围");
        };
        if ("changes" in input) {
          if (!access.createChanges)
            throw new Error("REPLICA_BOOTSTRAP_INVALID: 宿主未提供变化流存储");
          applyVerifiedChanges(driver, input.changes, observed, access.createChanges, validate);
        } else {
          const rows = driver.inspect(input.bytes);
          if (!rows.length) throw new Error("REPLICA_BOOTSTRAP_INVALID: 首次基线没有事实");
          rows.forEach(validate);
          driver.runVerified(rows, observed, () => driver.apply(input.bytes));
        }
        applyAllocatorSequences(driver, join.sequences, configuration.tables);
        finalizeReplicaBootstrapStorage(driver.db);
        if (!ready()) throw new Error("REPLICA_BOOTSTRAP_INVALID: 基线未完整安装");
        if (archive) {
          const saved = archiveBoundary(
            driver.db
              .prepare("SELECT checkpoint FROM replica_state WHERE id='main'")
              .pluck()
              .get() as Uint8Array
          );
          if (
            !saved ||
            canonicalJson(saved) !== canonicalJson(archive.boundary) ||
            !readReplicaAppliedHorizon(driver.db, saved.covered).complete
          )
            throw new Error("REPLICA_ARCHIVE_INVALID");
        }
        if (rollup && join.rollup)
          assertReplicaRollupInstallation(
            driver.db,
            join.rollup,
            rollup,
            options.storeOptions?.compatibleReadEpochs
          );
        if ((driver.db.pragma("foreign_key_check") as unknown[]).length)
          throw new Error("REPLICA_BOOTSTRAP_INVALID: 基线未通过外键核验");
        access.check();
        return true;
      })
      .immediate();
    if (!committed) return null;
    return driver.stamp();
  };
  await prepareReplicaBootstrap(
    { ...options, configuration, policies },
    {
      ...access,
      async observe() {
        return driver.db
          .transaction(() => {
            if (ready()) return { status: "ready" as const };
            const size = driver.db
              .prepare("SELECT page_count*page_size FROM pragma_page_count(),pragma_page_size()")
              .pluck()
              .get() as bigint;
            if (size <= 0n || size > 256n * 1024n * 1024n)
              throw new Error("REPLICA_BOOTSTRAP_CAPACITY: 首次登记映像超过预算");
            const stamp = driver.stamp(),
              image = driver.db.serialize();
            if (driver.stamp() !== stamp)
              throw new Error("REPLICA_BOOTSTRAP_CONFLICT: 原连接观察已变化");
            return { status: "snapshot" as const, stamp, image };
          })
          .deferred();
      },
      commit,
      ...(access.createChanges ? { changes: { create: access.createChanges, commit } } : {}),
    }
  );
}
