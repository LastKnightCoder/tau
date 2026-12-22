import { readReplicationCatalog } from "@tau/database-replication/catalog";
import {
  ReplicaDiagnostics,
  type ReplicaDiagnosticEvent,
} from "@tau/database-replication/diagnostics";
import {
  recoverMainReplicaProfilePath,
  rememberMainReplicaProfileStep,
} from "@tau/database-replication/main/profile-material";
import { assertMainReplicaRegistration } from "@tau/database-replication/main/registration";
import { completeReplicaMetadataStorage } from "@tau/database-replication/metadata-maintenance";
import {
  throttleReplicaProgress,
  type ReplicaProgressListener,
} from "@tau/database-replication/progress";
import type { ReplicaRegistration } from "@tau/database-replication/registration";
import {
  ReplicaStore,
  type ReplicaStoreOptions,
  type ReplicaUpgradeProof,
} from "@tau/database-replication/store";
import { bytesHash } from "@tau/database-replication/transport";
import {
  mainReplicaStorageTypes,
  requireMainReplicationPolicies,
} from "@tau/db-schema/main-replication";
import {
  compileReplicationProfile,
  replicaMetadataPolicies,
  type ReplicationProfile,
} from "@tau/db-schema/replication";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import type Database from "better-sqlite3";
import { prepareDesktopColumns } from "./nullable-upgrade";
import { desktopReplicaCodecs } from "./codecs";
import { ReplicaDriver, upgradeImageDigest } from "./driver";
import { desktopMainReplicaStoreOptions } from "./main-storage";

export type UpgradeStep = "migrate" | "commit" | { verified: true | ReplicaUpgradeProof };

export function verifiedUpgradeOpening(
  driver: ReplicaStore["driver"],
  verified: true | ReplicaUpgradeProof
): NonNullable<Parameters<ReplicaStore["prepareOpening"]>[2]> {
  const stamp = driver.stamp();
  let proof: boolean | ReplicaUpgradeProof = verified;
  return source => {
    const result = proof;
    proof = false;
    return source.db === driver.db && source.stamp() === stamp && result;
  };
}

export interface UpgradeJob {
  kind: "upgrade";
  file: string;
  snapshot: string;
  registration: ReplicaRegistration;
  originalProfile: string;
  verification?: { directory: string; eventSchema: string };
}

export async function runReplicaUpgrade(
  database: Database.Database,
  job: UpgradeJob,
  input: {
    check: () => void;
    confirm: (step: UpgradeStep) => Promise<void>;
    migrate: typeof import("../main-schema").ensureMainSchema;
    assertSchema: () => void;
    progress?: ReplicaProgressListener;
    diagnostic?: (event: ReplicaDiagnosticEvent) => void;
    policies?: typeof requireMainReplicationPolicies;
  }
) {
  const { registration } = job;
  const configuration = {
    source: registration.sourceId,
    epoch: registration.epoch,
    actor: registration.actor,
  };
  const driver = new ReplicaDriver({}, database);
  const stamp = driver.stamp();
  const version = database.pragma("data_version", { simple: true });
  const check = () => {
    input.check();
    if (database.pragma("data_version", { simple: true }) !== version)
      throw new Error("REPLICA_UPGRADE_STALE: 升级期间原库变化，原资料保留，可重试");
  };
  // 两次迁移记录同一升级时间，避免仅因本机时间戳不同而无法核对映像。
  const upgradedAt = Date.now();
  let upgrade: "preflight" | "install" = "preflight";
  const send = throttleReplicaProgress(progress => input.progress?.(progress));
  const report: ReplicaProgressListener = progress => {
    input.check();
    send({ ...progress, upgrade });
  };
  let finalized = false;
  let settled: ReplicaUpgradeProof | undefined;
  const finalize = (db: Database.Database) => {
    report({ stage: "registering" });
    check();
    completeReplicaMetadataStorage(db);
    db.prepare(
      "UPDATE replica_capture_state SET schema_cookie=(SELECT schema_version FROM pragma_schema_version)WHERE id='main'"
    ).run();
    check();
    finalized = true;
  };
  const session: NonNullable<ReplicaStoreOptions["upgradeSession"]> = {
    get installing() {
      return upgrade === "install";
    },
    check,
    finalize,
    settled(proof) {
      settled = proof;
    },
    async beforeCommit() {
      if (upgrade === "install") await input.confirm("commit");
      check();
    },
    digest(db) {
      return upgradeImageDigest(db, (completed, total) =>
        report({ stage: "building", completed, total })
      );
    },
  };
  const migrate = async (target: ReplicaStore["driver"], expected?: ReplicationProfile) => {
    const db = target.db;
    report({ stage: "preparing" });
    check();
    let recorded = false;
    input.migrate(db, {
      check,
      upgradedAt,
      onBatch: completed => report({ stage: "preparing", completed }),
      beforeCommit: expected
        ? () => {
            // 中断重开时，已提交的结构版本必须能找到对应的新规则路径。
            if (
              JSON.stringify(readReplicationCatalog(db)) !==
              JSON.stringify(expected.definition?.catalog)
            )
              throw new Error("REPLICA_PROFILE_CHANGED: 实际升级结构与预检不同，原队列保留");
            rememberMainReplicaProfileStep(db, registration, expected, SCHEMA_REVISION, upgradedAt);
            check();
            recorded = true;
          }
        : undefined,
    });
    if (expected) input.assertSchema();
    const catalog = readReplicationCatalog(db);
    const policies = (input.policies ?? requireMainReplicationPolicies)(catalog);
    const profile = await compileReplicationProfile(
      catalog,
      { ...policies, ...replicaMetadataPolicies },
      async bytes => bytesHash(bytes)
    );
    if (expected && expected.hash !== profile.hash)
      throw new Error("REPLICA_PROFILE_CHANGED: 实际升级结构与预检不同，原队列保留");
    check();
    if (!recorded)
      rememberMainReplicaProfileStep(db, registration, profile, SCHEMA_REVISION, upgradedAt);
    const history = await recoverMainReplicaProfilePath(db, registration, profile, SCHEMA_REVISION);
    check();
    finalized = false;
    const store = await ReplicaStore.open(
      target,
      configuration,
      policies,
      undefined,
      undefined,
      desktopReplicaCodecs,
      {
        ...(mainReplicaStorageTypes(policies).length
          ? desktopMainReplicaStoreOptions(policies)
          : {}),
        initialization: "resume",
        upgradeOnly: true,
        previousProfiles: history.previousProfiles,
        diagnosticRole: expected ? undefined : "candidate",
        diagnostics: new ReplicaDiagnostics(configuration, input.diagnostic),
        eventWindow: false,
        upgradeSession: input.policies ? undefined : session,
        onUpgradeProgress: input.progress ? report : undefined,
      }
    );
    try {
      if (!finalized) db.transaction(() => finalize(db)).immediate();
      else if (expected) {
        // 迁移只保证不新增外键错误。省去开库镜像前仍须验证正式库的全部外键。
        if (settled && db.prepare("PRAGMA foreign_key_check").get()) settled = undefined;
        // 两次 data_version 核对夹住原连接取水位，不能把并发写入认作刚核验过的事实。
        check();
        await input.confirm({ verified: settled ?? true });
        check();
      }
      return profile;
    } finally {
      store.close({ keepDatabase: true });
    }
  };
  check();
  if (!assertMainReplicaRegistration(database, registration, job.originalProfile))
    throw new Error("REPLICA_UPGRADE_STALE: 原复制基线缺失");
  if (
    database
      .prepare(
        "SELECT 1 FROM replica_capture_batches UNION ALL SELECT 1 FROM replica_capture_parts LIMIT 1"
      )
      .get()
  )
    throw new Error("REPLICA_CAPTURE_MIGRATION_REQUIRED: 升级前捕获队列已变化");
  report({ stage: "backing-up", completed: 0 });
  const backup = () =>
    database.backup(job.snapshot, {
      progress: ({ totalPages, remainingPages }) => {
        report({ stage: "backing-up", completed: totalPages - remainingPages, total: totalPages });
        return 256;
      },
    });
  check();
  await backup();
  check();
  let candidate = driver.fork(job.snapshot);
  let profile: ReplicationProfile;
  try {
    if (job.verification && !input.policies) {
      const diagnostics = new ReplicaDiagnostics(configuration, input.diagnostic);
      const started = Date.now();
      const cookie = candidate.db.pragma("schema_version", { simple: true });
      let install: Awaited<ReturnType<typeof prepareDesktopColumns>>;
      let failure: unknown;
      try {
        install = await prepareDesktopColumns(driver, candidate, job, check, upgradedAt);
      } catch (error) {
        failure = error;
      }
      check();
      if (install) {
        await input.confirm("migrate");
        await input.confirm("commit");
        check();
        const verified = install(input.assertSchema);
        diagnostics.emit("plan", "in-place", {
          step: "nullable-upgrade",
          durationMs: Date.now() - started,
        });
        await input.confirm({ verified });
        check();
        return;
      }
      diagnostics.emit(
        "plan",
        "skip",
        { step: "nullable-upgrade", durationMs: Date.now() - started },
        failure
      );
      // 局部规划可能已经在副本加过列。完整升级只能从原始结构开始。
      if (candidate.db.pragma("schema_version", { simple: true }) !== cookie) {
        candidate.close();
        await backup();
        check();
        candidate = driver.fork(job.snapshot);
      }
    }
    profile = await migrate(candidate);
  } finally {
    if (candidate.db.open) candidate.close();
  }
  await input.confirm("migrate");
  check();
  if (driver.stamp() !== stamp) throw new Error("REPLICA_UPGRADE_STALE: 升级预检期间原库变化");
  upgrade = "install";
  await migrate(driver, profile);
  check();
}
