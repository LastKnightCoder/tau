import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { rememberMainReplicaProfile } from "@tau/database-replication/main/profile-material";
import { ReplicaStore } from "@tau/database-replication/store";
import { requireMainReplicationPolicies } from "@tau/db-schema/main-replication";
import initCounts from "@tau/db-schema/src/operation-counts/initialize.sql?raw";
import { bootstrapCalendarRecords } from "../../main/modules/main-calendar-records";
import main from "@tau/db-schema/schema/main.sql?raw";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { desktopMainReplicaStoreOptions } from "../../main/modules/database-replication/main-storage";
import { expect } from "vitest";

export async function seedOldUpgrade(
  file: string,
  rows: number,
  events: number,
  pending = false,
  shape:
    | "before-deletion-key"
    | "local-only"
    | "before-markdown-images"
    | "before-pdf-ink"
    | "before-tables" = "before-markdown-images"
) {
  const schemaRevision = shape === "before-pdf-ink" ? 60 : 56;
  const driver = new ReplicaDriver({}, file);
  const db = driver.db;
  db.exec(main);
  if (shape === "before-deletion-key")
    db.exec("ALTER TABLE pomodoro_presets DROP COLUMN deletion_key");
  db.exec(
    `INSERT INTO library_identity VALUES(1,'upgrade-source','base',NULL,1);INSERT INTO schema_meta VALUES('main_schema_version','${schemaRevision}',1)`
  );
  db.exec(initCounts);
  db.transaction(() => bootstrapCalendarRecords(db, true))();
  const insert = db.prepare("INSERT INTO home_panel_layout VALUES(?,?,0,1)");
  db.transaction(() => {
    for (let i = 0; i < rows; i++) insert.run(String(i), i);
  })();
  const policies = { ...requireMainReplicationPolicies(readReplicationCatalog(db)) };
  if (shape === "local-only") {
    db.exec("DROP TABLE migration_meta");
    delete policies.migration_meta;
  } else if (shape === "before-pdf-ink") {
    db.exec(
      "DROP TABLE pdf_ink_operations; DROP TABLE pdf_ink_erasures; DROP TABLE pdf_ink_strokes"
    );
    delete policies.pdf_ink_operations;
    delete policies.pdf_ink_erasures;
    delete policies.pdf_ink_strokes;
  } else if (shape === "before-tables") {
    db.exec("DROP TABLE workspace_preferences; DROP TABLE todo_recurrence_projection_state");
    delete policies.workspace_preferences;
    delete policies.todo_recurrence_projection_state;
  } else {
    db.exec(
      "DROP INDEX idx_vlr_pending_clip; ALTER TABLE vibe_learning_resources DROP COLUMN markdown_images"
    );
    const learning = policies.vibe_learning_resources;
    const refs = { ...learning.jsonReferences };
    delete refs.markdown_images;
    policies.vibe_learning_resources = { ...learning, jsonReferences: refs };
  }
  const configuration = { source: "upgrade-source", epoch: "old-epoch", actor: "original-actor" };
  const options = desktopMainReplicaStoreOptions(policies);
  const store = await ReplicaStore.open(
    driver,
    configuration,
    policies,
    undefined,
    undefined,
    desktopReplicaCodecs,
    shape === "before-tables" ? { ...options, projector: undefined } : options
  );
  rememberMainReplicaProfile(db, store.profile);
  for (let i = 0; i < events; i++)
    store.write(db =>
      db.prepare("UPDATE home_panel_layout SET sort=sort+1 WHERE panel_id=?").run(String(i % rows))
    );
  if (shape === "before-pdf-ink")
    store.write(db =>
      db.exec(
        "INSERT INTO pdfs(id,create_time,update_time,is_local,remote_url,title) VALUES(1,1,1,0,'https://example.org/book.pdf','previous edition')"
      )
    );
  if (pending) {
    await db.backup(file + ".sender");
    const sender = await ReplicaStore.open(
      new ReplicaDriver({}, file + ".sender"),
      configuration,
      policies,
      undefined,
      undefined,
      desktopReplicaCodecs,
      desktopMainReplicaStoreOptions(policies)
    );
    try {
      sender.write(db => db.exec("INSERT INTO home_panel_layout VALUES('incoming',7,0,1)"));
      for (const frame of sender.frames()) expect(await store.receive(frame)).toBe("known");
    } finally {
      sender.close();
    }
  }
  db.exec(
    "INSERT OR REPLACE INTO replica_capture_state VALUES('main','{}',(SELECT schema_version FROM pragma_schema_version))"
  );
  const profileHash = store.profile.hash;
  store.close();
  return {
    format: "tau-replica-registration",
    version: 1,
    sourceId: configuration.source,
    epoch: configuration.epoch,
    actor: configuration.actor,
    generation: "upgrade-generation",
    profileHash,
    schemaRevision,
    providerId: "test",
    initialization: "create",
    phase: "active",
    enabled: true,
    intentId: "upgrade",
  } as const;
}
