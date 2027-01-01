import Database from "better-sqlite3";
import { expect } from "vitest";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import type { ReplicaCodecs, TablePolicy } from "@tau/db-schema/replication";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { ReplicaStore } from "@tau/database-replication/store";
import { mainReplicaStoreOptions } from "@tau/database-replication/main/storage";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import { mobileReplicaCodecs } from "../../../../mobile/src/services/replica-codecs";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { releaseReplicaDatabase } from "../../main/modules/database-replication/managed";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { contentReplicaProjection } from "../../main/modules/database-replication/content-projection";
import { ensureMainSchema, initializeReplicaMainSchema } from "../../main/modules/main-schema";
import { namespace, ordinary } from "./table-reference-fixture";

type Previous = 60 | 61 | 62;
export const PREVIOUS_PROFILE_HASH =
  "9819034733a91b126862824c762ced4c1471786ca8e737b1470de2ffa52252f1";
const fingerprints = {
  60: {
    profile: "f45b982bc90b6238754631e354d3704c4eed8d87c25b81ecafd535775fbcb15d",
    sql: "0d9897081c0b70e48ce9d883655f2026522eb9ad",
  },
  61: {
    profile: "79bbc21975532cbe8f1df8ef35dea6599a4e11908183db3af03319fa2a048a23",
    sql: "978bcef41e528a5d6fd68a25cb5eb74cabdc2ca8",
  },
  62: { profile: PREVIOUS_PROFILE_HASH, sql: "ce99daf99ad3b9ba5b82a42d2387d19712264269" },
};
const absent = (version: Previous) => [
  "plugin_table_deletions",
  "plugin_table_receipts",
  "plugin_table_changes",
  ...(version === 60 ? ["pdf_ink_strokes", "pdf_ink_erasures", "pdf_ink_operations"] : []),
];

export const previousCodecs: ReplicaCodecs = Object.fromEntries(
  Object.entries(mobileReplicaCodecs).filter(([codec]) => codec !== "plugin-table-deletion@1")
);

export function previousSchemaDb(version: Previous = 62, joining = false) {
  const db = new Database(":memory:");
  if (joining) initializeReplicaMainSchema(db, "fixture-phone");
  else ensureMainSchema(db);
  for (const name of absent(version)) db.exec("DROP TABLE " + name);
  if (version === 61) db.exec("ALTER TABLE pdf_ink_strokes DROP COLUMN transform");
  const update = db.prepare("UPDATE schema_meta SET value=? WHERE key=?");
  update.run(String(version), "main_schema_version");
  update.run(fingerprints[version].sql, "main_schema_hash");
  return db;
}

// 先从完整声明中移除后来新增的表，开库时再用历史正式版本的指纹校验整套规则。
export function previousPolicies(version: Previous = 62): Record<string, TablePolicy> {
  const db = new Database(":memory:");
  try {
    ensureMainSchema(db);
    const rules = { ...auditMainReplicationCatalog(readReplicationCatalog(db)).policies };
    for (const name of absent(version)) delete rules[name];
    return rules;
  } finally {
    db.close();
  }
}

export async function previousDesktop(version: Previous = 62) {
  const db = previousSchemaDb(version);
  ContentIdentityTable.establishBaseline(db);
  db.prepare("UPDATE library_identity SET source_id=? WHERE id=1").run(namespace.source);
  const declarations = previousPolicies(version);
  const oldDesktop = await ReplicaStore.open(
    new ReplicaDriver({}, db),
    { ...namespace, actor: "desktop" },
    declarations,
    undefined,
    undefined,
    desktopReplicaCodecs,
    mainReplicaStoreOptions(declarations, { content: contentReplicaProjection })
  );
  expect(oldDesktop.profile.hash).toBe(fingerprints[version].profile);
  return oldDesktop;
}

export async function upgradeDesktop(store: ReplicaStore) {
  const { driver, configuration, profile } = store;
  releaseReplicaDatabase(driver.db);
  store.close({ keepDatabase: true });
  ensureMainSchema(ordinary(driver.db));
  const declarations = auditMainReplicationCatalog(readReplicationCatalog(driver.db)).policies;
  return ReplicaStore.open(
    driver,
    configuration,
    declarations,
    undefined,
    undefined,
    desktopReplicaCodecs,
    {
      ...mainReplicaStoreOptions(declarations, { content: contentReplicaProjection }),
      initialization: "resume",
      previousProfiles: [profile],
    }
  );
}
