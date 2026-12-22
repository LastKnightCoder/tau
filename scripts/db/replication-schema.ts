import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import {
  compileReplicationProfile,
  assertReplicaProtocolEpoch,
  canonicalJson,
} from "../../packages/db-schema/replication";
import { auditMainReplicationCatalog } from "../../packages/db-schema/main-replication";
import { readReplicationCatalog } from "../../packages/database-replication/src/catalog";

export async function compile(db: Database.Database) {
  const catalog = readReplicationCatalog(db);
  const audit = auditMainReplicationCatalog(catalog);
  if (audit.issues.length) throw new Error("REPLICA_SCHEMA_DECLARATIONS_INCOMPLETE");
  return compileReplicationProfile(catalog, audit.policies, async bytes =>
    createHash("sha256").update(bytes).digest("hex")
  );
}

export { assertReplicaProtocolEpoch, canonicalJson };
export { canonicalSql } from "../../packages/db-schema/src/replication/schema-shape";
export { replicaReadProtocolEpochs } from "../../packages/database-replication/src/protocol-epochs";
