import { requireMainReplicationPolicies } from "@tau/db-schema/main-replication";
import {
  canonicalJson,
  classifyReplicaSchemaChange,
  compileReplicationProfile,
  decodeReplicaEvent,
  readObject,
  readLogicalRows,
  readReplicaCheckpointIdentity,
  replicaMetadataPolicies,
  replicaProfileUpgrade,
  type ReplicationProfile,
  type Stamp,
} from "@tau/db-schema/replication";
import manifest from "@tau/db-schema/schema/nullable-upgrade.generated.json";
import revision from "@tau/db-schema/schema/main-version.json";
import version from "@tau/db-schema/schema/replication-version.json";
import { decodeUtf8, encodeUtf8 } from "../bytes";
import { storedPayloadSizeSql } from "../stored-payload";
import { readReplicationCatalog } from "../catalog";
import type { ReplicaDriver } from "../driver";
import { replicaFieldRoots } from "../large-field";
import { replicaMetadataStorageReady } from "../metadata-maintenance";
import { bytesHash } from "../objects";
import { packetLengthSql, readPacket } from "../packet-storage";
import { decodeStoredRow, encodeStoredRow } from "../row-encoding";
import { ReplicaRowRecords } from "../row-records";
import { readMainReplicaProfilePath, type ProfileAnchor } from "./profile-material";
import { mainReplicaCaptureTables } from "./storage";

const budget = 1024 * 1024;
const rowLimit = 512;

interface Endpoint {
  revision: number;
  sql: string;
  profile: string;
}

interface NullableUpgrade {
  desktop?: boolean;
  protocolEpoch: number;
  from: Endpoint;
  to: Endpoint & { material: string };
  table: string;
  column: string;
  type: string;
  previousSql: string;
  formats: Record<string, string>;
}

function currentStep({ step }: { step: NullableUpgrade | null }) {
  if (
    step &&
    step.from.revision + 1 === revision &&
    step.to.revision === revision &&
    version.protocolEpoch === step.protocolEpoch
  )
    return step;
}

export const nullableUpgradeStep = currentStep(manifest);

export function supportsNullableUpgrade(hash: string) {
  return nullableUpgradeStep?.from.profile === hash;
}

/** 仅在可丢弃的分页副本中试算。旧行必须先按原规则完整解码，不能给损坏的当前行补空值。 */
export async function planNullableUpgrade(
  driver: ReplicaDriver,
  previous: ReplicationProfile,
  anchor: ProfileAnchor,
  tables: readonly string[],
  previousProfiles: readonly ReplicationProfile[] = []
) {
  const db = driver.db;
  const step = nullableUpgradeStep;
  if (!step || step.from.profile !== previous.hash || !replicaMetadataStorageReady(db)) return;
  const meta = db.prepare("SELECT value FROM schema_meta WHERE key=?").pluck();
  if (
    meta.get("main_schema_version") !== String(step.from.revision) ||
    meta.get("main_schema_hash") !== step.from.sql ||
    db.prepare("SELECT 1 FROM replica_unknown_state LIMIT 1").get()
  )
    return;
  const path = readMainReplicaProfilePath(db, anchor);
  // 主库升版但规则未变时，登记仍指向更早的版本，交给完整升级续接原路径。
  const last = path.steps.at(-1);
  if (last?.profile !== previous.hash || last.schemaRevision !== step.from.revision) return;
  // 只接受构建时用 SQLite 逐次加列验证过的建表文本。
  const catalogForUpgrade = () =>
    readReplicationCatalog(db).map(table => {
      const sql = step.formats[table.sql];
      return sql ? { ...table, sql } : table;
    });
  const catalog = catalogForUpgrade();
  if (catalog.find(item => item.name === step.table)?.sql !== step.previousSql) return;
  const policies = requireMainReplicationPolicies(catalog);
  if (mainReplicaCaptureTables(policies).some(name => !tables.includes(name))) return;
  const declared = { ...policies, ...replicaMetadataPolicies };
  const actual = await compileReplicationProfile(catalog, declared, async bytes =>
    bytesHash(bytes)
  );
  if (actual.hash !== previous.hash) return;
  db.exec(`ALTER TABLE ${step.table} ADD COLUMN ${step.column} ${step.type}`);
  const profile = await compileReplicationProfile(catalogForUpgrade(), declared, async bytes =>
    bytesHash(bytes)
  );
  if (
    profile.hash !== step.to.profile ||
    classifyReplicaSchemaChange(previous, profile).kind !== "additive"
  )
    return;
  const material = canonicalJson(profile);
  if (bytesHash(encodeUtf8(material)) !== step.to.material) return;

  const checkpoint = readReplicaCheckpointIdentity(
    db.prepare("SELECT checkpoint FROM replica_state WHERE id='main'").pluck().get() as Uint8Array
  );
  const dictionary = encodeUtf8(checkpoint.id);
  const upgrade = replicaProfileUpgrade(previous, profile, () => ({
    kind: "values",
    values: [{ kind: "null" }],
  }));
  const records = new ReplicaRowRecords(db);
  const range = records.identities.range(step.table);
  const size = db
    .prepare(`SELECT count(*) AS rows, coalesce(sum(bytes),0) AS bytes FROM (
    SELECT ${storedPayloadSizeSql("coalesce(r.materialized,r.baseline)")} AS bytes
    FROM replica_identity i JOIN replica_rows r ON r.id=i.id
    WHERE i.row_key>=? AND i.row_key<? AND coalesce(r.materialized,r.baseline) IS NOT NULL
    LIMIT ${rowLimit + 1})`)
    .get(...range) as { rows: bigint; bytes: bigint };
  if (size.rows > rowLimit || size.bytes > budget) return;
  const event = db
    .prepare(`SELECT e.payload FROM replica_events e
    JOIN replica_applications a ON a.event_id=e.id
    WHERE e.id=? AND e.equivocated=0 AND a.status='applied' AND ${packetLengthSql("e.payload")}<=?`)
    .pluck();
  const origins = new Map<string, { stamp: Stamp; rows: Set<string> }>();
  const rows: { id: string; payload: string }[] = [];
  let remaining = budget;
  for (const page of records.pages(
    "COALESCE(materialized,baseline)",
    64,
    step.table,
    undefined,
    true
  )) {
    for (const record of page) {
      if (record.payload.length > remaining) return;
      const old = decodeStoredRow(record, () => dictionary, budget);
      const [row] = upgrade.rows([old], checkpoint.id);
      if (!row || !("id" in record) || typeof record.id !== "bigint" || !("baseline" in record))
        return;
      remaining -= encodeUtf8(canonicalJson(row)).length;
      if (remaining < 0) return;
      let current = row;
      if (!record.baseline) {
        // 删除会替换 lifecycle，新字段的初始版本仍属于该代的创建或恢复事件。
        const birth = row.ref.birth;
        let origin = origins.get(birth);
        if (!origin) {
          const payload = event.get(birth, remaining) as Uint8Array | undefined;
          if (!payload) return;
          const raw = readPacket(db, payload);
          remaining -= raw.length;
          // 外置字段的逻辑值超过局部预算，交给完整回放按原规则读取和核验分片。
          if (remaining < 0 || replicaFieldRoots(raw).length) return;
          const hash = readObject(JSON.parse(decodeUtf8(raw))).profile;
          const original =
            hash === previous.hash
              ? previous
              : previousProfiles.find(profile => profile.hash === hash);
          if (!original) return;
          const source = decodeReplicaEvent(raw, original, {
            maxBytes: budget,
            maxDependencies: budget,
            maxMutations: budget,
          });
          if (
            source.id !== birth ||
            source.source !== anchor.sourceId ||
            source.epoch !== anchor.epoch
          )
            return;
          const refs = new Set<string>();
          for (const mutation of source.mutations)
            if (mutation.kind === "create" || mutation.kind === "restore")
              refs.add(canonicalJson(mutation.row));
          origin = {
            stamp: { actor: source.actor, clock: source.clock, sequence: source.sequence },
            rows: refs,
          };
          origins.set(birth, origin);
        }
        if (!origin.rows.has(canonicalJson(row.ref))) return;
        const field = row.fields[step.column];
        if (!field) return;
        const [converted] = readLogicalRows(
          [
            {
              ...row,
              fields: {
                ...row.fields,
                [step.column]: { ...field, stamp: origin.stamp, event: birth },
              },
            },
          ],
          profile
        );
        if (!converted) return;
        current = converted;
      }
      rows.push({
        id: String(record.id),
        payload: encodeStoredRow(current, dictionary).toString("base64"),
      });
    }
  }
  return { material, path, rows, zone: new Date().getTimezoneOffset() };
}
