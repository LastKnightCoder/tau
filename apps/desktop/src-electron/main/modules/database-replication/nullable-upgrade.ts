import { readReplicationCatalog } from "@tau/database-replication/catalog";
import {
  replicaImageScope,
  type ReplicaDriver,
  type ReplicaImageEvidence,
} from "@tau/database-replication/driver";
import {
  nullableUpgradeStep,
  planNullableUpgrade,
} from "@tau/database-replication/main/nullable-upgrade";
import {
  recoverMainReplicaProfile,
  recoverMainReplicaProfilePath,
  rememberMainReplicaProfileStep,
} from "@tau/database-replication/main/profile-material";
import { mainReplicaCaptureTables } from "@tau/database-replication/main/storage";
import { ROW_STORAGE_FORMAT } from "@tau/database-replication/rows";
import { localDate } from "@tau/database-replication/main/task-time";
import type { ReplicaUpgradeProof } from "@tau/database-replication/store";
import { requireMainReplicationPolicies } from "@tau/db-schema/main-replication";
import {
  canonicalJson,
  compileReplicationProfile,
  replicaMetadataPolicies,
} from "@tau/db-schema/replication";
import { bytesHash } from "@tau/database-replication/transport";
import Database from "better-sqlite3";
import { statSync } from "node:fs";
import { readReplicaImageDigest } from "./driver";
import type { UpgradeJob } from "./upgrade";
import { installEventSchema, matchesImageFile, prepareReplicaImage } from "./verified-image";

function eligible(db: Database.Database, step: NonNullable<typeof nullableUpgradeStep>) {
  return db
    .prepare(`SELECT 1 FROM replica_state WHERE id='main' AND profile_hash=?
    AND materialized=?
    AND NOT EXISTS(SELECT 1 FROM replica_schema_versions WHERE schema_revision>? OR protocol_epoch<>?)
    AND NOT EXISTS(SELECT 1 FROM schema_meta WHERE key IN ('replica:compiled:'||?, 'replica:definition:'||?, 'replica:profile:'||?))
    AND NOT EXISTS(SELECT 1 FROM replica_rollup_state)
    AND NOT EXISTS(SELECT 1 FROM replica_events WHERE equivocated=1)
    AND NOT EXISTS(SELECT 1 FROM replica_applications WHERE status IN ('waiting','conflict'))
    AND NOT EXISTS(SELECT 1 FROM replica_inbox WHERE status IN ('received','incompatible'))
    AND NOT EXISTS(SELECT 1 FROM replica_publication_disputes)
    AND NOT EXISTS(SELECT 1 FROM replica_publication_pending)
    AND NOT EXISTS(SELECT 1 FROM replica_reference_index_state WHERE forward_schema<>0)
    AND NOT EXISTS(SELECT 1 FROM schema_meta WHERE key GLOB 'migration:*')
    AND NOT EXISTS(SELECT 1 FROM main.sqlite_schema WHERE type='trigger'
      AND (tbl_name LIKE 'replica_%' OR tbl_name='schema_meta' COLLATE NOCASE))
    AND EXISTS(SELECT 1 FROM replica_install_context WHERE id='main' AND active=0)`)
    .get(
      step.from.profile,
      ROW_STORAGE_FORMAT,
      step.from.revision,
      step.protocolEpoch,
      step.to.profile,
      step.to.profile,
      step.to.profile
    );
}

// 原连接尚未装配业务触发器。在独立只读连接复现签发时的临时结构，不让旧触发器参与迁移。
function verifiedDay(
  job: UpgradeJob,
  scope: string,
  file: Parameters<typeof matchesImageFile>[1],
  check: () => void
) {
  const host = job.verification;
  if (!host) return;
  const db = new Database(job.file, { readonly: true, fileMustExist: true });
  try {
    if (!matchesImageFile(db, file)) return;
    installEventSchema(db, host.eventSchema);
    const evidence: ReplicaImageEvidence = {};
    const image = prepareReplicaImage(
      { getPath: () => host.directory },
      db,
      scope,
      localDate(Date.now()),
      "read",
      evidence
    );
    if (!image || !image.finish(readReplicaImageDigest(db, image, check))) return;
    return evidence.previousDay;
  } finally {
    db.close();
  }
}

export async function prepareDesktopColumns(
  source: ReplicaDriver,
  candidate: ReplicaDriver,
  job: UpgradeJob,
  check: () => void,
  updatedAt: number
) {
  const step = nullableUpgradeStep;
  const { registration, originalProfile } = job;
  if (
    !step ||
    step.from.revision !== 58 ||
    step.from.profile !== originalProfile ||
    !job.verification
  )
    return;
  const db = source.db;
  const copy = candidate.db;
  if (db.prepare("SELECT 1 FROM temp.sqlite_schema LIMIT 1").get()) return;
  const stamp = source.stamp();
  const zone = new Date().getTimezoneOffset();
  const info = statSync(job.file, { bigint: true });
  const file = { device: info.dev, inode: info.ino };
  if (!matchesImageFile(db, file) || !eligible(copy, step)) return;
  const { sourceId, epoch, actor, generation } = registration;
  const scope = replicaImageScope(
    { source: sourceId, epoch, actor },
    originalProfile,
    step.protocolEpoch,
    true
  );
  const day = verifiedDay(job, scope, file, check);
  if (!day) return;
  check();
  const previous = await recoverMainReplicaProfile(copy, originalProfile);
  const history = await recoverMainReplicaProfilePath(
    copy,
    registration,
    previous,
    step.from.revision
  );
  const policies = requireMainReplicationPolicies(readReplicationCatalog(copy));
  const tables = mainReplicaCaptureTables(policies);
  const capture = db
    .prepare("SELECT configuration FROM replica_capture_state WHERE id='main'")
    .pluck()
    .get();
  const binding = { sourceId, epoch, actor, generation, profileHash: originalProfile, tables };
  if (
    capture !== undefined &&
    (typeof capture !== "string" ||
      canonicalJson(JSON.parse(capture)) !== canonicalJson(binding) ||
      !db
        .prepare(
          "SELECT 1 FROM replica_capture_state WHERE id='main' AND schema_cookie=(SELECT schema_version FROM pragma_schema_version)"
        )
        .get())
  )
    return;
  const plan = await planNullableUpgrade(
    candidate,
    previous,
    registration,
    tables,
    history.previousProfiles
  );
  if (!plan || plan.zone !== zone) return;
  const catalog = readReplicationCatalog(copy);
  const profile = await compileReplicationProfile(
    catalog,
    { ...requireMainReplicationPolicies(catalog), ...replicaMetadataPolicies },
    async bytes => bytesHash(bytes)
  );
  if (profile.hash !== step.to.profile || copy.prepare("PRAGMA foreign_key_check").get()) return;
  rememberMainReplicaProfileStep(copy, registration, profile, step.to.revision, updatedAt);
  await recoverMainReplicaProfilePath(copy, registration, profile, step.to.revision);
  const assertCurrent = () => {
    check();
    if (!matchesImageFile(db, file) || zone !== new Date().getTimezoneOffset())
      throw new Error("REPLICA_UPGRADE_STALE: 加列期间资料库或时区变化");
  };
  return (assertSchema: () => void): ReplicaUpgradeProof =>
    db
      .transaction(() => {
        assertCurrent();
        if (
          source.stamp() !== stamp ||
          db.prepare("SELECT 1 FROM temp.sqlite_schema LIMIT 1").get()
        )
          throw new Error("REPLICA_UPGRADE_STALE: 加列前原库发生变化");
        db.exec(`ALTER TABLE ${step.table} ADD COLUMN ${step.column} ${step.type}`);
        if (JSON.stringify(readReplicationCatalog(db)) !== JSON.stringify(catalog))
          throw new Error("REPLICA_PROFILE_CHANGED: 加列结果与预检不同");
        const replace = db.prepare("UPDATE replica_rows SET materialized=? WHERE id=?");
        for (const row of plan.rows) {
          if (replace.run(Buffer.from(row.payload, "base64"), BigInt(row.id)).changes !== 1)
            throw new Error("REPLICA_UPGRADE_STALE: 待更新的行不存在");
        }
        for (const table of ["replica_reference_index_state", "replica_reference_targets"]) {
          const update = db.prepare(`UPDATE ${table} SET profile_hash=? WHERE profile_hash=?`);
          for (const suffix of ["", ":declared-resources"])
            update.run(profile.hash + suffix, originalProfile + suffix);
        }
        const revision = db
          .prepare(
            "UPDATE replica_state SET profile_hash=?,revision=revision+1 WHERE id='main' AND profile_hash=? RETURNING revision"
          )
          .pluck()
          .get(profile.hash, originalProfile);
        if (typeof revision !== "bigint") throw new Error("REPLICA_UPGRADE_STALE: 原规则发生变化");
        if (capture !== undefined)
          db.prepare(
            "UPDATE replica_capture_state SET configuration=?,schema_cookie=(SELECT schema_version FROM pragma_schema_version) WHERE id='main'"
          ).run(canonicalJson({ ...binding, profileHash: profile.hash }));
        rememberMainReplicaProfileStep(db, registration, profile, step.to.revision, updatedAt);
        const meta = db.prepare("UPDATE schema_meta SET value=?,updated_at=? WHERE key=?");
        meta.run(String(step.to.revision), updatedAt, "main_schema_version");
        meta.run(step.to.sql, updatedAt, "main_schema_hash");
        assertSchema();
        assertCurrent();
        return { profile: profile.hash, revision, scope: day, zone, reads: undefined };
      })
      .immediate();
}
