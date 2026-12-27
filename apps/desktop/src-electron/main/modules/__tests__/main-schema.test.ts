import DataChangesTable from "../tables/data-changes";
// @vitest-environment node
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { readContractDictionary } from "@tau/database-replication/main/content-contract-store";
import {
  packReplicaMetadata,
  replicaSchemaCookieMatches,
} from "@tau/database-replication/metadata-maintenance";
import { canonicalContractJson, prepareContentContract } from "@tau/db-schema/content-contracts";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import version from "@tau/db-schema/schema/main-version.json";
import currentSchema from "@tau/db-schema/schema/main.sql?raw";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ReplicaDriver } from "../database-replication/driver";
import { prepareReplicaMetadata } from "../main-replica-metadata";
import { upgradeReplicationKeys } from "../main-replication-keys";
import {
  assertCurrentMainSchema,
  ensureMainSchema,
  finishMainSchemaDataMigrations,
  initializeReplicaMainSchema,
} from "../main-schema";
import { getNextModuleEntityId, getNextTaskEntityId } from "../tables/module-entity-id";
import OperationTable from "../tables/operation";

it("旧库补充预设删除标记后保留原身份和归档状态，重开不复活已删除项", () => {
  const db = new Database(":memory:");
  try {
    ensureMainSchema(db);
    db.exec(`ALTER TABLE pomodoro_presets DROP COLUMN deletion_key;
      INSERT INTO pomodoro_presets(id,name,mode,archived,create_time,update_time)
      VALUES(42,'阅读','countup',1,123,456);
      UPDATE schema_meta SET value='58' WHERE key='main_schema_version';
      DELETE FROM schema_meta WHERE key='main_schema_hash'`);
    ensureMainSchema(db);
    const read = () =>
      db
        .prepare("SELECT id,archived,create_time,deletion_key FROM pomodoro_presets WHERE id=42")
        .get();
    expect(read()).toEqual({ id: 42, archived: 1, create_time: 123, deletion_key: null });
    db.exec("UPDATE pomodoro_presets SET deletion_key='deleted' WHERE id=42");
    ensureMainSchema(db);
    expect(read()).toMatchObject({ deletion_key: "deleted" });
  } finally {
    db.close();
  }
});

it("旧 Windows 库保留 CRLF 建表语句时可升级并保留预设删除标记", () => {
  const db = new Database(":memory:");
  try {
    db.exec(currentSchema.replaceAll("\n", "\r\n"));
    db.exec(`INSERT INTO pomodoro_presets(id,name,mode,create_time,update_time,deletion_key)
      VALUES(42,'阅读','countup',1,1,'deleted')`);
    ensureMainSchema(db);
    assertCurrentMainSchema(db);
    expect(db.prepare("SELECT deletion_key FROM pomodoro_presets WHERE id=42").pluck().get()).toBe(
      "deleted"
    );
  } finally {
    db.close();
  }
});

it("同名列带有额外约束时拒绝升级并保留旧库和版本标记", () => {
  const db = new Database(":memory:");
  try {
    ensureMainSchema(db);
    db.exec(`ALTER TABLE pomodoro_presets DROP COLUMN deletion_key;
      ALTER TABLE pomodoro_presets ADD COLUMN deletion_key TEXT CHECK(deletion_key IS NOT NULL);
      INSERT INTO pomodoro_presets(id,name,mode,create_time,update_time,deletion_key) VALUES(42,'old','countup',1,1,'original');
      UPDATE schema_meta SET value='58' WHERE key='main_schema_version'`);
    expect(() => ensureMainSchema(db)).toThrow(/pomodoro_presets/);
    expect(
      db.prepare("SELECT value FROM schema_meta WHERE key='main_schema_version'").pluck().get()
    ).toBe("58");
    expect(db.prepare("SELECT deletion_key FROM pomodoro_presets WHERE id=42").pluck().get()).toBe(
      "original"
    );
  } finally {
    db.close();
  }
});

it("新建与配对空库直接允许增量回收，既有库开库不强制重建", () => {
  for (const create of [
    ensureMainSchema,
    (db: Database.Database) => initializeReplicaMainSchema(db, "fresh"),
  ]) {
    const db = new Database(":memory:");
    try {
      create(db);
      expect(db.pragma("auto_vacuum", { simple: true })).toBe(2);
    } finally {
      db.close();
    }
  }
  const old = new Database(":memory:");
  try {
    old.exec("PRAGMA auto_vacuum=NONE;" + currentSchema);
    ensureMainSchema(old);
    expect(old.pragma("auto_vacuum", { simple: true })).toBe(0);
  } finally {
    old.close();
  }
});

it("本机事件来源升级保留历史，失败可回滚并安全重试", () => {
  const db = new Database(":memory:");
  try {
    ensureMainSchema(db);
    db.exec(
      "INSERT INTO calendar(id,title,color,create_time,update_time)VALUES(9,'kept','blue',1,1);DROP TRIGGER dc_log_origin;ALTER TABLE data_change_log DROP COLUMN origin;DELETE FROM schema_meta WHERE key='main_schema_hash';CREATE TRIGGER reject_event_origin_upgrade BEFORE INSERT ON schema_meta WHEN NEW.key='main_schema_hash' BEGIN SELECT RAISE(ABORT,'origin-upgrade-failure');END"
    );
    const original = db
      .prepare("SELECT seq,domain,entity_id,action FROM data_change_log ORDER BY seq")
      .all();
    expect(() => ensureMainSchema(db)).toThrow("origin-upgrade-failure");
    expect(
      db.prepare("SELECT name FROM pragma_table_info('data_change_log') WHERE name='origin'").all()
    ).toEqual([]);
    db.exec("DROP TRIGGER reject_event_origin_upgrade");
    ensureMainSchema(db);
    ensureMainSchema(db);
    expect(
      db.prepare("SELECT seq,domain,entity_id,action FROM data_change_log ORDER BY seq").all()
    ).toEqual(original);
    expect(db.prepare("SELECT origin FROM data_change_log").pluck().all()).toEqual(["app"]);
    db.exec(
      "BEGIN;UPDATE replica_install_context SET active=1;UPDATE calendar SET title='remote' WHERE id=9;UPDATE replica_install_context SET active=0;COMMIT"
    );
    expect(
      db.prepare("SELECT origin FROM data_change_log ORDER BY seq DESC LIMIT 1").pluck().get()
    ).toBe("sync");
  } finally {
    db.close();
  }
});

it("首次开库仅升级空的旧复制表，未确认材料阻止改写且原件可重读", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`CREATE TABLE replica_rows(row_key TEXT PRIMARY KEY NOT NULL,baseline BLOB);
      CREATE TABLE replica_identity(table_name TEXT, global_key TEXT, birth TEXT, local_key TEXT, PRIMARY KEY(table_name,global_key,birth));
      CREATE TABLE replica_inbox(encoding_id TEXT PRIMARY KEY,payload BLOB,event_id TEXT,status TEXT,detail TEXT);
      INSERT INTO replica_inbox VALUES('held',x'00FF80',NULL,'received',NULL);
      CREATE TABLE preserved(id INTEGER PRIMARY KEY,payload BLOB);
      INSERT INTO preserved VALUES(9,x'FF80');`);
    const schema = () => db.prepare("SELECT sql FROM sqlite_schema ORDER BY name").all();
    const original = schema();
    expect(() => ensureMainSchema(db)).toThrow("REPLICA_STORAGE_DAMAGED");
    expect(schema()).toEqual(original);
    expect(db.prepare("SELECT hex(payload) FROM replica_inbox").pluck().get()).toBe("00FF80");
    db.exec(`DELETE FROM replica_inbox;
      CREATE TABLE schema_meta(key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO schema_meta VALUES('replica:profile-path','preserved',1)`);
    expect(() => ensureMainSchema(db)).toThrow("REPLICA_STORAGE_DAMAGED");
    expect(
      db.prepare("SELECT value FROM schema_meta WHERE key='replica:profile-path'").pluck().get()
    ).toBe("preserved");
    db.exec("DELETE FROM schema_meta WHERE key='replica:profile-path'");
    ensureMainSchema(db);
    ensureMainSchema(db);
    assertCurrentMainSchema(db);
    expect(db.prepare("SELECT id FROM replica_rows").all()).toEqual([]);
    expect(db.prepare("SELECT hex(payload) FROM preserved WHERE id=9").pluck().get()).toBe("FF80");
  } finally {
    db.close();
  }
});

it("业务主键升级保留已紧凑复制元数据的主键、原字节和身份映射", () => {
  const db = new Database(":memory:");
  const schema = `CREATE TABLE facts(id TEXT PRIMARY KEY NOT NULL,value TEXT);
    CREATE TABLE replica_rows(row_key TEXT PRIMARY KEY NOT NULL,payload BLOB);
    CREATE TABLE replica_identity(table_name TEXT,global_key TEXT,birth TEXT,PRIMARY KEY(table_name,global_key,birth));`;
  db.exec(`CREATE TABLE facts(id TEXT,value TEXT);INSERT INTO facts VALUES('kept','original');
    CREATE TABLE replica_rows(id INTEGER PRIMARY KEY,row_key BLOB UNIQUE NOT NULL,payload BLOB);
    CREATE TABLE replica_identity(row_key BLOB PRIMARY KEY NOT NULL,local_key BLOB NOT NULL);
    INSERT INTO replica_rows VALUES(17,x'00FF',x'80FF00');INSERT INTO replica_identity VALUES(x'00FF',x'00FF80');`);
  const metadata = () => [
    db.prepare("SELECT * FROM replica_rows").all(),
    db.prepare("SELECT * FROM replica_identity").all(),
    db
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE name IN ('replica_rows','replica_identity') ORDER BY name"
      )
      .all(),
  ];
  try {
    const before = metadata();
    db.transaction(() => upgradeReplicationKeys(db, schema))();
    expect(metadata()).toEqual(before);
    expect(db.prepare("SELECT id,value FROM facts").all()).toEqual([
      { id: "kept", value: "original" },
    ]);
    expect(() => db.exec("INSERT INTO facts VALUES('kept','duplicate')")).toThrow("UNIQUE");
  } finally {
    db.close();
  }
});

it("整理完成后捕获状态提交失败可冷重开恢复，隐藏rowid和未确认原字节不变", () => {
  const directory = mkdtempSync(join(tmpdir(), "tau-metadata-pack-")),
    file = join(directory, "source.db");
  let database = new Database(file);
  try {
    database.exec(`CREATE TABLE schema_meta(key TEXT PRIMARY KEY,value TEXT,updated_at INTEGER);
      CREATE TABLE facts(id TEXT PRIMARY KEY,bytes BLOB);INSERT INTO facts(rowid,id,bytes)VALUES(17,'kept',x'00FF80'),(31,'other',x'0080');
      CREATE TABLE replica_capture_state(id TEXT PRIMARY KEY,configuration TEXT,schema_cookie INTEGER);
      CREATE TABLE queue(id TEXT PRIMARY KEY,payload BLOB);INSERT INTO queue VALUES('unconfirmed',x'00FF80')`);
    const cookie = Number(database.pragma("schema_version", { simple: true }));
    database.pragma("journal_mode=WAL");
    database.prepare("INSERT INTO replica_capture_state VALUES('main','original',?)").run(cookie);
    const raw = () => [
      database.prepare("SELECT rowid,id,hex(bytes) FROM facts ORDER BY rowid").all(),
      database.prepare("SELECT id,hex(payload) FROM queue").all(),
    ];
    const before = raw();
    database.exec(
      "CREATE TEMP TRIGGER fail_pack BEFORE UPDATE ON replica_capture_state BEGIN SELECT RAISE(ABORT,'pack-commit-failure');END"
    );
    expect(() => packReplicaMetadata(database, true)).toThrow("pack-commit-failure");
    expect(raw()).toEqual(before);
    database.close();
    database = new Database(file);
    const other = new Database(file);
    try {
      database.function("compete_for_receipt", () => {
        expect(() => packReplicaMetadata(other)).toThrow("REPLICA_UPGRADE_STALE");
        return 1;
      });
      database.exec(
        "CREATE TEMP TRIGGER compete BEFORE UPDATE ON replica_capture_state BEGIN SELECT compete_for_receipt(); END"
      );
      expect(packReplicaMetadata(database)).toBe(true);
      expect(packReplicaMetadata(other)).toBe(false);
      database.exec("DROP TRIGGER compete");
    } finally {
      other.close();
    }
    expect(replicaSchemaCookieMatches(database, String(cookie))).toBe(true);
    expect(raw()).toEqual(before);
    expect(database.prepare("SELECT schema_cookie FROM replica_capture_state").pluck().get()).toBe(
      database.pragma("schema_version", { simple: true })
    );
    const recovered = database.serialize();
    expect(packReplicaMetadata(database)).toBe(false);
    expect(database.serialize()).toEqual(recovered);
    database.pragma("busy_timeout=0");
    const reader = new Database(file, { readonly: true });
    try {
      reader.exec("BEGIN");
      reader.prepare("SELECT * FROM facts").all();
      expect(() => packReplicaMetadata(database, true)).toThrow("REPLICA_UPGRADE_STALE:");
      expect(reader.prepare("SELECT rowid,id FROM facts ORDER BY rowid").all()).toEqual([
        { rowid: 17, id: "kept" },
        { rowid: 31, id: "other" },
      ]);
    } finally {
      reader.close();
    }
    expect(packReplicaMetadata(database)).toBe(true);
    expect(raw()).toEqual(before);
    database.exec(
      "CREATE TABLE opaque(bytes BLOB);INSERT INTO opaque(rowid,bytes)VALUES(19,x'00FF')"
    );
    expect(replicaSchemaCookieMatches(database, String(cookie))).toBe(false);
    // 未知无索引表的隐藏编号没有保全证明时，不进行整理。
    expect(packReplicaMetadata(database, true)).toBe(false);
    expect(database.prepare("SELECT rowid,hex(bytes) FROM opaque").all()).toEqual([
      { rowid: 19, "hex(bytes)": "00FF" },
    ]);
  } finally {
    if (database.open) database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("未发布复制布局被拒绝时保全原字节、额外列和未确认输入", () => {
  db.exec(`CREATE TABLE replica_identity(table_name TEXT NOT NULL,global_key TEXT NOT NULL,birth TEXT NOT NULL,local_key TEXT NOT NULL,extra BLOB,PRIMARY KEY(table_name,global_key,birth),UNIQUE(table_name,local_key));
    CREATE TABLE replica_rows(row_key TEXT PRIMARY KEY NOT NULL,table_name TEXT NOT NULL,global_key TEXT NOT NULL,birth TEXT NOT NULL,baseline BLOB,materialized BLOB,CHECK(baseline IS NOT NULL OR materialized IS NOT NULL));
    CREATE INDEX idx_replica_rows_entity ON replica_rows(table_name,global_key,birth);
    CREATE INDEX retained_metadata_index ON replica_rows(birth);
    CREATE VIEW metadata_keys AS SELECT local_key FROM replica_identity;
    CREATE TABLE replica_events(id TEXT PRIMARY KEY,payload BLOB);
    CREATE TABLE replica_outbox(event_id TEXT PRIMARY KEY REFERENCES replica_events(id));
    INSERT INTO replica_events VALUES('unconfirmed',x'00FF80');INSERT INTO replica_outbox VALUES('unconfirmed');
    INSERT INTO replica_rows VALUES('original','facts','global','birth',x'00FF',NULL);
    INSERT INTO replica_identity VALUES('facts','global','birth','[{"kind":"integer","value":"1"}]',x'00FF')`);
  const source = new ReplicaDriver({}, db),
    target = new ReplicaDriver({}, Buffer.from(db.serialize()));
  const original = (driver: ReplicaDriver) => [
    driver.db
      .prepare(
        "SELECT row_key,table_name,global_key,birth,hex(baseline),hex(materialized) FROM replica_rows ORDER BY row_key"
      )
      .all(),
    driver.db
      .prepare(
        "SELECT table_name,global_key,birth,typeof(local_key),hex(CAST(local_key AS BLOB)),hex(extra) FROM replica_identity ORDER BY table_name,global_key,birth"
      )
      .all(),
    driver.db.prepare("SELECT id,hex(payload) FROM replica_events ORDER BY id").all(),
    driver.db.prepare("SELECT * FROM replica_outbox ORDER BY event_id").all(),
  ];
  try {
    target.db.pragma("foreign_keys=OFF");
    target.db.exec(
      "CREATE TEMP TRIGGER keep_metadata BEFORE UPDATE ON main.replica_identity BEGIN SELECT RAISE(ABORT,'retained-metadata-trigger');END"
    );
    const before = original(target),
      oldSchema = target.db
        .prepare(
          "SELECT sql FROM sqlite_schema WHERE name IN ('replica_rows','replica_identity') ORDER BY name"
        )
        .all();
    expect(() => target.db.transaction(() => prepareReplicaMetadata(target.db))()).toThrow(
      "REPLICA_STORAGE_DAMAGED"
    );
    expect(original(target)).toEqual(before);
    expect(
      target.db
        .prepare(
          "SELECT sql FROM sqlite_schema WHERE name IN ('replica_rows','replica_identity') ORDER BY name"
        )
        .all()
    ).toEqual(oldSchema);
  } finally {
    source.stop();
    target.close();
  }
});

it("插件声明的加列升级失败保留旧原字节和未确认输入，重试只增加空版本列", () => {
  db.exec(currentSchema);
  db.exec(`DROP INDEX idx_plugin_entities_undeclared; DROP INDEX idx_plugin_records_undeclared;
    ALTER TABLE plugin_entities DROP COLUMN storage_contract;
    ALTER TABLE plugin_records DROP COLUMN storage_contract;
    INSERT INTO plugin_entities(id,plugin_id,kind,key,content_id,meta,create_time,update_time) VALUES(7,'legacy','note','old',0,CAST(x'00FF80' AS TEXT),9007199254740993,2);
    INSERT INTO plugin_records(id,plugin_id,collection,data,create_time,update_time) VALUES('old','legacy','notes',CAST(x'7B0020' AS TEXT),9007199254740993,2);
    INSERT INTO replica_inbox VALUES('plugin-queued',x'00FF80',NULL,'received',NULL);
    INSERT INTO schema_meta VALUES('main_schema_version','44',1)`);
  const rows = () => [
    db
      .prepare(
        "SELECT id,plugin_id,kind,key,content_id,CAST(meta AS BLOB) AS bytes,create_time,update_time FROM plugin_entities"
      )
      .safeIntegers(true)
      .all(),
    db
      .prepare(
        "SELECT id,plugin_id,collection,CAST(data AS BLOB) AS bytes,create_time,update_time FROM plugin_records"
      )
      .safeIntegers(true)
      .all(),
    db.prepare("SELECT * FROM replica_inbox").all(),
  ];
  const original = rows();
  db.exec(
    "CREATE TRIGGER reject_plugin_upgrade BEFORE INSERT ON schema_meta WHEN NEW.key='main_schema_hash' BEGIN SELECT RAISE(ABORT,'plugin-upgrade-failure');END"
  );
  expect(() => ensureMainSchema(db)).toThrow("plugin-upgrade-failure");
  expect(rows()).toEqual(original);
  for (const table of ["plugin_entities", "plugin_records"])
    expect(
      (db.pragma(`table_info(${table})`) as { name: string }[]).some(
        column => column.name === "storage_contract"
      )
    ).toBe(false);
  db.exec("DROP TRIGGER reject_plugin_upgrade");
  ensureMainSchema(db);
  expect(rows()).toEqual(original);
  for (const table of ["plugin_entities", "plugin_records"])
    expect(db.prepare(`SELECT storage_contract FROM ${table}`).pluck().get()).toBeNull();
  const changes = db.prepare("SELECT total_changes()").pluck().get();
  ensureMainSchema(db);
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
});

it("旧 PDF 批注升级保留原 SQL 字节与未确认队列，失败回滚，成功不伪造旧批注身份", () => {
  db.exec(currentSchema);
  db.exec(
    "DROP INDEX idx_pdf_annotation_key;ALTER TABLE pdf_annotations DROP COLUMN annotation_key;INSERT INTO pdf_annotations(id,create_time,update_time,pdf_id,page_num,annotation_payload,notes)VALUES(9,9007199254740993,2,77,0,CAST(x'00FF80' AS TEXT),'[]');INSERT INTO replica_inbox VALUES('pdf-queued',x'00FF80',NULL,'received',NULL);INSERT INTO schema_meta VALUES('main_schema_version','37',1)"
  );
  const original = db
      .prepare(
        "SELECT id,create_time,CAST(annotation_payload AS BLOB) AS payload,notes FROM pdf_annotations"
      )
      .safeIntegers(true)
      .get(),
    queue = db.prepare("SELECT * FROM replica_inbox").all();
  db.exec(
    "CREATE TRIGGER reject_pdf_upgrade BEFORE INSERT ON schema_meta WHEN NEW.key='main_schema_hash' BEGIN SELECT RAISE(ABORT,'pdf-upgrade-failure');END"
  );
  expect(() => ensureMainSchema(db)).toThrow("pdf-upgrade-failure");
  expect(
    (db.pragma("table_info(pdf_annotations)") as { name: string }[]).some(
      column => column.name === "annotation_key"
    )
  ).toBe(false);
  expect(
    db
      .prepare(
        "SELECT id,create_time,CAST(annotation_payload AS BLOB) AS payload,notes FROM pdf_annotations"
      )
      .safeIntegers(true)
      .get()
  ).toEqual(original);
  expect(db.prepare("SELECT * FROM replica_inbox").all()).toEqual(queue);
  db.exec("DROP TRIGGER reject_pdf_upgrade");
  ensureMainSchema(db);
  expect(
    db
      .prepare(
        "SELECT id,create_time,CAST(annotation_payload AS BLOB) AS payload,notes FROM pdf_annotations"
      )
      .safeIntegers(true)
      .get()
  ).toEqual(original);
  expect(db.prepare("SELECT annotation_key FROM pdf_annotations").pluck().get()).toBeNull();
  expect(db.prepare("SELECT * FROM replica_inbox").all()).toEqual(queue);
  const changes = db.prepare("SELECT total_changes()").pluck().get();
  ensureMainSchema(db);
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
});

it("配对空库取得完整当前结构和固定代次，不在远端基线前生成用户事实", () => {
  initializeReplicaMainSchema(db, "pairing-generation");
  assertCurrentMainSchema(db);
  const catalog = readReplicationCatalog(db),
    audit = auditMainReplicationCatalog(catalog);
  expect(audit.issues.filter(issue => issue.code !== "pending")).toEqual([]);
  const facts = catalog.filter(table => (audit.policies[table.name].scope ?? "fact") === "fact");
  expect(facts.length).toBeGreaterThan(0);
  for (const table of facts)
    expect(
      db.prepare(`SELECT * FROM "${table.name.replaceAll('"', '""')}"`).all(),
      table.name
    ).toEqual([]);
  expect(
    db.prepare("SELECT value FROM schema_meta WHERE key='local_generation'").pluck().get()
  ).toBe("pairing-generation");
  const changes = db.prepare("SELECT total_changes()").pluck().get();
  ensureMainSchema(db);
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
});

it("配对初始化拒绝旧队列和仅有视图的库，拒绝前不变更原结构或输入", () => {
  db.exec("CREATE VIEW retained AS SELECT 'original' AS value");
  const before = db.prepare("SELECT * FROM sqlite_schema").all();
  expect(() => initializeReplicaMainSchema(db, "join")).toThrow("REPLICA_TARGET_NOT_EMPTY");
  expect(db.prepare("SELECT * FROM sqlite_schema").all()).toEqual(before);
  db.exec("DROP VIEW retained");
  ensureMainSchema(db);
  db.exec(
    "INSERT INTO replica_inbox(encoding_id,payload,status)VALUES('unconfirmed',x'00FF','received')"
  );
  const rows = db.prepare("SELECT * FROM replica_inbox").all(),
    changes = db.prepare("SELECT total_changes()").pluck().get();
  expect(() => initializeReplicaMainSchema(db, "join")).toThrow("REPLICA_TARGET_NOT_EMPTY");
  expect(db.prepare("SELECT * FROM replica_inbox").all()).toEqual(rows);
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
});

it("旧音频删除规则升级失败保全身份与队列，成功后接收不重造退役而来源删除仍退役", () => {
  db.exec(
    currentSchema
      .replaceAll("\r\n", "\n")
      .replace(
        "AFTER DELETE ON audio_note_sources\nWHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0\nBEGIN",
        "AFTER DELETE ON audio_note_sources\nBEGIN"
      )
  );
  db.exec(
    "INSERT INTO audio_note_sources(id,create_time,update_time,meta_info)VALUES(991,10,10,'original'),(992,20,20,'local');INSERT INTO entity_identities VALUES('audio-note','received',991,10,NULL),('audio-note','source',992,20,NULL);INSERT INTO replica_inbox VALUES('queued',x'00FF',NULL,'received',NULL);INSERT INTO schema_meta VALUES('main_schema_version','36',1);CREATE TRIGGER reject_audio_upgrade BEFORE INSERT ON schema_meta WHEN NEW.key='main_schema_hash' BEGIN SELECT RAISE(ABORT,'audio-upgrade-failure');END"
  );
  const original = db.prepare("SELECT * FROM audio_note_sources ORDER BY id").all();
  expect(() => ensureMainSchema(db)).toThrow("audio-upgrade-failure");
  expect(db.prepare("SELECT * FROM audio_note_sources ORDER BY id").all()).toEqual(original);
  expect(db.prepare("SELECT retired_at FROM entity_identities").pluck().all()).toEqual([
    null,
    null,
  ]);
  db.exec("DROP TRIGGER reject_audio_upgrade");
  ensureMainSchema(db);
  db.exec(
    "BEGIN;UPDATE replica_install_context SET active=1;DELETE FROM audio_note_sources WHERE id=991;UPDATE replica_install_context SET active=0;COMMIT"
  );
  expect(
    db.prepare("SELECT retired_at FROM entity_identities WHERE entity_id='received'").pluck().get()
  ).toBeNull();
  db.exec("DELETE FROM audio_note_sources WHERE id=992");
  expect(
    Number(
      db.prepare("SELECT retired_at FROM entity_identities WHERE entity_id='source'").pluck().get()
    )
  ).toBeGreaterThan(0);
  expect(
    db.prepare("SELECT hex(payload) FROM replica_inbox WHERE encoding_id='queued'").pluck().get()
  ).toBe("00FF");
  const changes = db.prepare("SELECT total_changes()").pluck().get();
  ensureMainSchema(db);
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
});

it("闪卡排期升级保留原进度与旧评分，失败回滚且不会从旧历史猜测新共同起点", () => {
  db.exec(
    currentSchema
      .replace(/\s*schedule_seed TEXT,/, "")
      .replace(/\s*(prompt_contracts|detail_contracts) TEXT NOT NULL DEFAULT '\{\}',/g, "")
      .replace(/\s*suspended INTEGER NOT NULL DEFAULT 0 CHECK\(suspended IN \(0,1\)\),/, "")
      .replace(/\s*schedule_version INTEGER,/, "")
  );
  db.exec(
    "INSERT INTO flashcard_decks(id,name,create_time,update_time)VALUES(3,'old deck',1,2);INSERT INTO flashcards(id,deck_id,type,prompt,data,due_time,last_review_time,review_count,memory_stability,memory_difficulty,status,create_time,update_time)VALUES(7,3,'qa','[]','{}',1700100000000,1700000000000,9,5.25,4.5,'suspended',3,4);INSERT INTO flashcard_reviews(id,card_id,deck_id,rating,review_time,interval)VALUES(8,7,3,'easy',1600000000000,123);INSERT INTO schema_meta VALUES('main_schema_version','34',1);INSERT INTO replica_inbox VALUES('flashcard-queued',x'00FF80',NULL,'received',NULL)"
  );
  db.exec(
    "DROP INDEX idx_vlr_pending_clip;DROP INDEX idx_vlr_blob_markdown_resource;ALTER TABLE vibe_learning_resources DROP COLUMN markdown_images;ALTER TABLE vibe_learning_resources DROP COLUMN markdown_resource;ALTER TABLE vibe_learning_resources DROP COLUMN source_content_id;ALTER TABLE vibe_learning_resources DROP COLUMN thumbnail_resource;INSERT INTO vibe_learning_project(id,title,create_time,update_time)VALUES(9,'retained',1,2);INSERT INTO vibe_learning_resources(id,project_id,create_time,update_time,name,original_path,resource_type,markdown_path)VALUES(71,9,9007199254740993,2,'raw','original.bin','txt','original.md');INSERT INTO vl_quiz_set(id,project_id,name,create_time,update_time)VALUES(81,9,'retained',1,2);INSERT INTO vl_quiz_item(id,quiz_set_id,type,prompt,detail,data,create_time,update_time)VALUES(91,81,'qa',CAST(x'FF0080' AS TEXT),'retained question detail','{}',9007199254740993,2)"
  );
  const learning = () => ({
    quiz: db
      .prepare("SELECT CAST(prompt AS BLOB) prompt,detail,data,create_time FROM vl_quiz_item")
      .safeIntegers(true)
      .all(),
    resource: db
      .prepare("SELECT original_path,markdown_path,create_time FROM vibe_learning_resources")
      .safeIntegers(true)
      .all(),
  });
  const learningBefore = learning();
  const before = db.prepare("SELECT * FROM flashcards").get();
  const history = db.prepare("SELECT * FROM flashcard_reviews").get();
  db.exec(
    "CREATE TRIGGER reject_flashcard_upgrade BEFORE INSERT ON schema_meta WHEN NEW.key='main_schema_hash' BEGIN SELECT RAISE(ABORT,'flashcard-upgrade-failure');END"
  );
  expect(() => ensureMainSchema(db)).toThrow("flashcard-upgrade-failure");
  expect(db.prepare("SELECT * FROM flashcards").get()).toEqual(before);
  expect(db.prepare("SELECT * FROM flashcard_reviews").get()).toEqual(history);
  expect(learning()).toEqual(learningBefore);
  db.exec("DROP TRIGGER reject_flashcard_upgrade");
  ensureMainSchema(db);
  expect(learning()).toEqual(learningBefore);
  expect(db.prepare("SELECT prompt_contracts,detail_contracts FROM vl_quiz_item").get()).toEqual({
    prompt_contracts: "{}",
    detail_contracts: "{}",
  });
  expect(
    db
      .prepare(
        "SELECT markdown_resource,source_content_id,thumbnail_resource,markdown_images FROM vibe_learning_resources"
      )
      .get()
  ).toEqual({
    markdown_resource: null,
    source_content_id: null,
    thumbnail_resource: null,
    markdown_images: null,
  });
  const card = db.prepare("SELECT * FROM flashcards").get() as Record<string, unknown>,
    review = db.prepare("SELECT * FROM flashcard_reviews").get() as Record<string, unknown>;
  expect(card.schedule_seed).toBeNull();
  expect(card.suspended).toBe(0);
  expect(review.schedule_version).toBeNull();
  expect(card.prompt_contracts).toBe("{}");
  expect(card.detail_contracts).toBe("{}");
  delete card.prompt_contracts;
  delete card.detail_contracts;
  delete card.schedule_seed;
  delete card.suspended;
  delete review.schedule_version;
  expect(card).toEqual(before);
  expect(review).toEqual(history);
  expect(
    db
      .prepare("SELECT hex(payload) FROM replica_inbox WHERE encoding_id='flashcard-queued'")
      .pluck()
      .get()
  ).toBe("00FF80");
});

it("正文任务转出槽位升级保留旧待办和关联，失败不留下半个字段且重开不重写", () => {
  db.exec(currentSchema);
  db.exec(`DROP INDEX idx_todo_item_origin; DROP INDEX idx_todo_note_origin;
      ALTER TABLE todo_item DROP COLUMN document_task_origin;
      ALTER TABLE todo_note_link DROP COLUMN document_task_origin;`);
  db.exec(
    "INSERT INTO schema_meta VALUES('main_schema_version','33',1);INSERT INTO todo_group(id,title,create_time,update_time)VALUES(7,'original',1,2);INSERT INTO todo_item(id,group_id,title,create_time,update_time,tags)VALUES(41,7,'retained',3,4,'[\"original\"]');INSERT INTO todo_note_link(id,todo_id,content_id,title,create_time,update_time)VALUES(42,41,999,'retained note',5,6);INSERT INTO replica_inbox VALUES('queued',x'00FF',NULL,'received',NULL)"
  );
  const before = [
    db.prepare("SELECT * FROM todo_item").all(),
    db.prepare("SELECT * FROM todo_note_link").all(),
    db.prepare("SELECT * FROM replica_inbox").all(),
  ];
  const missing = () =>
    ["todo_item", "todo_note_link"].map(table =>
      (db.pragma(`table_info(${table})`) as { name: string }[]).some(
        column => column.name === "document_task_origin"
      )
    );
  expect(missing()).toEqual([false, false]);
  db.exec(
    "CREATE TRIGGER reject_task_origin BEFORE INSERT ON schema_meta WHEN NEW.key='main_schema_hash' BEGIN SELECT RAISE(ABORT,'task-origin-upgrade-failure');END"
  );
  expect(() => ensureMainSchema(db)).toThrow("task-origin-upgrade-failure");
  expect(missing()).toEqual([false, false]);
  expect(
    db.prepare("SELECT value FROM schema_meta WHERE key='main_schema_version'").pluck().get()
  ).toBe("33");
  db.exec("DROP TRIGGER reject_task_origin");
  ensureMainSchema(db);
  for (const [index, table] of ["todo_item", "todo_note_link"].entries()) {
    const row = db.prepare(`SELECT * FROM ${table}`).get() as Record<string, unknown>;
    expect(row.document_task_origin).toBeNull();
    delete row.document_task_origin;
    expect([row]).toEqual(before[index]);
  }
  expect(db.prepare("SELECT * FROM replica_inbox").all()).toEqual(before[2]);
  const changes = db.prepare("SELECT total_changes()").pluck().get();
  ensureMainSchema(db);
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
});

it("正文块清理边界升级回滚保留旧块，接收安装不重复删除而来源整篇替换仍清理", () => {
  db.exec(
    currentSchema
      .replaceAll("\r\n", "\n")
      .replace(
        "AND (SELECT active FROM replica_install_context WHERE id='main')=0\nBEGIN\n  DELETE FROM content_document_blocks",
        "BEGIN\n  DELETE FROM content_document_blocks"
      )
  );
  db.exec(
    "INSERT INTO contents VALUES(991,1,1,NULL,0,1);INSERT INTO content_document_blocks VALUES(991,'block',0,'{}',0);INSERT INTO content_document_block_counts VALUES(991,'old-rules');CREATE TRIGGER reject_block_upgrade BEFORE INSERT ON schema_meta WHEN NEW.key='main_schema_hash' BEGIN SELECT RAISE(ABORT,'block-upgrade-failure');END"
  );
  const trigger = () =>
    db
      .prepare("SELECT sql FROM sqlite_schema WHERE name='content_document_blocks_reset'")
      .pluck()
      .get();
  const old = trigger();
  expect(String(old)).not.toContain("replica_install_context");
  expect(() => ensureMainSchema(db)).toThrow("block-upgrade-failure");
  expect(trigger()).toBe(old);
  expect(
    db.prepare("SELECT content FROM content_document_blocks WHERE content_id=991").pluck().get()
  ).toBe("{}");
  db.exec("DROP TRIGGER reject_block_upgrade");
  ensureMainSchema(db);
  db.transaction(() => {
    db.exec(
      "UPDATE replica_install_context SET active=1;UPDATE contents SET content='[]' WHERE id=991;UPDATE replica_install_context SET active=0"
    );
  })();
  expect(
    db.prepare("SELECT count(*) FROM content_document_blocks WHERE content_id=991").pluck().get()
  ).toBe(1);
  db.prepare("UPDATE contents SET content='[]' WHERE id=991").run();
  expect(
    db.prepare("SELECT count(*) FROM content_document_blocks WHERE content_id=991").pluck().get()
  ).toBe(0);
  expect(
    db
      .prepare("SELECT count(*) FROM content_document_block_counts WHERE content_id=991")
      .pluck()
      .get()
  ).toBe(0);
});

it("标题安装作用域升级失败时恢复旧触发器，重试后接收不反造意图而来源改名仍耐久记录", () => {
  const old = currentSchema.replaceAll(
    " AND COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0",
    ""
  );
  db.exec(old);
  db.exec(`INSERT INTO library_identity VALUES(1,'library','baseline',NULL,1);
    INSERT INTO contents(id,create_time,update_time,content,count,ref_count)VALUES(1,1,1,'[]',0,1);
    INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision)VALUES(1,'document',4,'[]','original');
    INSERT INTO articles(id,title,create_time,update_time,content_id)VALUES(1,'旧标题',1,1,1);
    CREATE TRIGGER fail_title_install_upgrade BEFORE INSERT ON schema_meta WHEN NEW.key='main_schema_hash' BEGIN SELECT RAISE(ABORT,'title-install-upgrade-failure');END`);
  const trigger = () =>
    db
      .prepare("SELECT sql FROM sqlite_schema WHERE name='content_article_title_intent'")
      .pluck()
      .get();
  const before = trigger(),
    rows = db.prepare("SELECT * FROM articles").all();
  expect(() => ensureMainSchema(db)).toThrow("title-install-upgrade-failure");
  expect(trigger()).toBe(before);
  expect(db.prepare("SELECT * FROM articles").all()).toEqual(rows);
  db.exec("DROP TRIGGER fail_title_install_upgrade");
  ensureMainSchema(db);
  db.transaction(() =>
    db.exec(
      "UPDATE replica_install_context SET active=1;UPDATE articles SET title='接收标题';UPDATE replica_install_context SET active=0"
    )
  )();
  expect(db.prepare("SELECT * FROM content_document_intents").all()).toEqual([]);
  db.exec("UPDATE articles SET title='来源标题'");
  expect(
    db
      .prepare(
        "SELECT json_extract(payload,'$.after') FROM content_document_intents WHERE kind='title'"
      )
      .pluck()
      .get()
  ).toBe("来源标题");
});

it("实体别名升级保留旧映射，失败还原唯一约束，成功后同对象的多个名称均保留", () => {
  db.exec(currentSchema);
  db.exec(`DROP INDEX idx_entity_identities_active;
    CREATE UNIQUE INDEX idx_entity_identities_active ON entity_identities(entity_kind,local_id) WHERE retired_at IS NULL;
    INSERT INTO entity_identities VALUES('card','original',7,123,NULL);
    CREATE TRIGGER reject_entity_alias_upgrade BEFORE INSERT ON schema_meta
      WHEN NEW.key='main_schema_hash' BEGIN SELECT RAISE(ABORT,'entity-alias-upgrade-failure'); END;`);
  const before = db.prepare("SELECT * FROM entity_identities").all();
  expect(() => ensureMainSchema(db)).toThrow("entity-alias-upgrade-failure");
  expect(db.prepare("SELECT * FROM entity_identities").all()).toEqual(before);
  expect(() =>
    db.exec("INSERT INTO entity_identities VALUES('card','alias',7,123,NULL)")
  ).toThrow();
  db.exec("DROP TRIGGER reject_entity_alias_upgrade");
  ensureMainSchema(db);
  expect(db.prepare("SELECT * FROM entity_identities").all()).toEqual(before);
  db.exec("INSERT INTO entity_identities VALUES('card','alias',7,123,NULL)");
  const aliases = db
    .prepare("SELECT entity_id FROM entity_identities ORDER BY entity_id")
    .pluck()
    .all();
  expect(aliases).toEqual(["alias", "original"]);
  const changes = db.prepare("SELECT total_changes()").pluck().get();
  ensureMainSchema(db);
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
});

it("摘录展示视图升级失败可重试，原始摘录字节保留且再次开库不重写", () => {
  db.exec(currentSchema);
  db.exec(`DROP VIEW excerpt_display;
    INSERT INTO excerpt(source_type,source_key,source_title,external_id,quote,note,create_time,update_time)
      VALUES('web','https://example.com','来源快照','entry',CAST(x'61FF' AS TEXT),'原想法',1,2);
    INSERT INTO web_page(url,host,page_title,custom_title,create_time,update_time)
      VALUES('https://example.com','example.com','网站标题','用户名称',1,3);
    CREATE TRIGGER reject_excerpt_view_upgrade BEFORE INSERT ON schema_meta
      WHEN NEW.key='main_schema_hash' BEGIN SELECT RAISE(ABORT,'excerpt-view-upgrade-failure'); END;`);
  const original = () =>
    db
      .prepare(
        "SELECT id,source_title,hex(quote) AS quote,note,create_time,update_time FROM excerpt"
      )
      .all();
  const before = original();
  expect(() => ensureMainSchema(db)).toThrow("excerpt-view-upgrade-failure");
  expect(() => db.prepare("SELECT * FROM excerpt_display")).toThrow();
  expect(original()).toEqual(before);
  db.exec("DROP TRIGGER reject_excerpt_view_upgrade");
  ensureMainSchema(db);
  expect(original()).toEqual(before);
  expect(db.prepare("SELECT source_title,update_time FROM excerpt_display").get()).toEqual({
    source_title: "用户名称",
    update_time: 3,
  });
  const changes = db.prepare("SELECT total_changes()").pluck().get();
  ensureMainSchema(db);
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
  expect(original()).toEqual(before);
});

it("活动目标升级只补空列并保留原始字节，失败时列、索引、触发器和版本一起回滚", () => {
  db.exec(currentSchema);
  db.exec(
    "ALTER TABLE operation DROP COLUMN subject;INSERT INTO operation(id,operation_time,operation_id,operation_content_type,operation_action)VALUES(9,100,9223372036854775800,CAST(x'61FF0062' AS TEXT),CAST(x'00FF' AS TEXT));CREATE TRIGGER reject_subject_upgrade BEFORE INSERT ON schema_meta WHEN NEW.key='main_schema_hash' BEGIN SELECT RAISE(ABORT,'subject-upgrade-failure'); END"
  );
  const raw = () =>
    db
      .prepare(
        "SELECT id,operation_time,typeof(operation_id) AS storage,hex(CAST(operation_id AS BLOB)) AS address,hex(CAST(operation_content_type AS BLOB)) AS type,hex(CAST(operation_action AS BLOB)) AS action FROM operation"
      )
      .all();
  const before = raw();
  expect(() => ensureMainSchema(db)).toThrow("subject-upgrade-failure");
  expect(() => db.prepare("SELECT subject FROM operation")).toThrow();
  expect(
    db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE name IN ('trg_operation_subject','idx_operation_subject_pending')"
      )
      .all()
  ).toEqual([]);
  expect(raw()).toEqual(before);
  db.exec("DROP TRIGGER reject_subject_upgrade");
  ensureMainSchema(db);
  expect(raw()).toEqual(before);
  expect(db.prepare("SELECT subject FROM operation").pluck().all()).toEqual([null]);
  db.exec(
    "INSERT INTO operation(operation_time,operation_id,operation_content_type)VALUES(200,42,'todo')"
  );
  expect(
    db.prepare("SELECT subject FROM operation WHERE operation_time=200").pluck().get()
  ).toBeNull();
  const changes = db.prepare("SELECT total_changes()").pluck().get();
  ensureMainSchema(db);
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
});

it("活动日桶升级保留原始明细，失败时新增列和本机队列一起回滚", () => {
  db.exec(currentSchema);
  db.exec(`DROP TRIGGER trg_operation_daily_pending;
    DROP INDEX idx_operation_daily_bucket;
    ALTER TABLE operation DROP COLUMN daily_bucket_id;
    DROP TABLE operation_daily_actor_counts;
    DROP TABLE operation_daily_local_buckets;
    CREATE TABLE operation_daily_counts(date TEXT PRIMARY KEY NOT NULL,count INTEGER NOT NULL);
    INSERT INTO operation_daily_counts VALUES('2020-02-01',777);`);
  const at = new Date(2020, 1, 1).getTime();
  db.prepare(
    "INSERT INTO operation(operation_time,operation_id,operation_content_type)VALUES(?,1,'card'),(?,1,'article')"
  ).run(at, at);
  const before = db
    .prepare("SELECT operation_time,operation_id,operation_content_type FROM operation ORDER BY id")
    .all();
  db.exec(
    "CREATE TRIGGER reject_daily_upgrade BEFORE INSERT ON schema_meta WHEN NEW.key='main_schema_hash' BEGIN SELECT RAISE(ABORT,'counts-upgrade-failure');END"
  );
  expect(() => ensureMainSchema(db)).toThrow("counts-upgrade-failure");
  expect(db.prepare("SELECT * FROM operation_daily_counts").all()).toEqual([
    { date: "2020-02-01", count: 777 },
  ]);
  expect(() => db.prepare("SELECT daily_bucket_id FROM operation")).toThrow();
  db.exec("DROP TRIGGER reject_daily_upgrade");
  ensureMainSchema(db);
  expect(OperationTable.getOperationDailyCounts(db, 2020)).toEqual([
    { time: "2020-02-01", count: 2 },
  ]);
  expect(
    db
      .prepare(
        "SELECT operation_time,operation_id,operation_content_type FROM operation ORDER BY id"
      )
      .all()
  ).toEqual(before);
  const counts = db.prepare("SELECT * FROM operation_daily_actor_counts").all();
  ensureMainSchema(db);
  expect(db.prepare("SELECT * FROM operation_daily_actor_counts").all()).toEqual(counts);
});

it("规则来源时间升级保留旧行，未知时间保持空值，失败后列和版本一起回滚", () => {
  db.exec(currentSchema);
  db.exec(`ALTER TABLE todo_recurrence_history DROP COLUMN rule_create_time;
    ALTER TABLE todo_recurrence_history DROP COLUMN rule_update_time;
    INSERT INTO todo_recurrence_history VALUES('legacy',220,7,'2026-01-01',NULL,13);
    CREATE TRIGGER reject_rule_time_upgrade BEFORE INSERT ON schema_meta WHEN NEW.key='main_schema_hash' BEGIN SELECT RAISE(ABORT,'rule-time-upgrade-failure'); END;`);
  const before = db.prepare("SELECT * FROM todo_recurrence_history").all();
  expect(() => ensureMainSchema(db)).toThrow("rule-time-upgrade-failure");
  expect(db.prepare("SELECT * FROM todo_recurrence_history").all()).toEqual(before);
  expect(
    (db.pragma("table_info(todo_recurrence_history)") as { name: string }[]).some(
      column => column.name === "rule_create_time"
    )
  ).toBe(false);
  db.exec("DROP TRIGGER reject_rule_time_upgrade");
  ensureMainSchema(db);
  expect(db.prepare("SELECT * FROM todo_recurrence_history").get()).toEqual({
    ...(before[0] as Record<string, unknown>),
    rule_create_time: null,
    rule_update_time: null,
  });
  const changes = db.prepare("SELECT total_changes()").pluck().get();
  ensureMainSchema(db);
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
});

it("系统槽位升级保留原编号、偏好和同名用户数据，新增字段失败时整笔回滚", () => {
  db.exec(currentSchema);
  db.exec(`DROP INDEX idx_calendar_group_system_key; DROP INDEX idx_calendar_system_key;
    ALTER TABLE calendar_group DROP COLUMN system_key; ALTER TABLE calendar DROP COLUMN system_key;
    INSERT INTO calendar_group(id,name,is_system,parent_group_id,create_time,update_time) VALUES(100,'系统日历',1,NULL,1,2),(102,'用户',0,NULL,1,2),(110,'待办清单',0,100,1,2),(111,'待办清单',0,100,1,2);
    INSERT INTO calendar(id,title,color,group_id,visible,pinned,order_index,create_time,update_time) VALUES(120,'截止任务','purple',110,0,1,42,3,4),(121,'截止任务','red',110,1,0,0,3,4),(122,'周期任务','green',110,1,0,0,3,4),(123,'番茄钟','red',100,1,0,0,3,4),(124,'截止任务','blue',102,1,0,0,3,4);
    CREATE VIEW retained_system_view AS SELECT id,title FROM calendar;
    CREATE TRIGGER reject_system_upgrade BEFORE INSERT ON schema_meta WHEN NEW.key='main_schema_hash' BEGIN SELECT RAISE(ABORT,'system-upgrade-failure'); END;`);
  const before = db.prepare("SELECT * FROM calendar ORDER BY id").all();
  expect(() => ensureMainSchema(db)).toThrow("system-upgrade-failure");
  expect(
    (db.pragma("table_info(calendar)") as { name: string }[]).some(
      column => column.name === "system_key"
    )
  ).toBe(false);
  expect(db.prepare("SELECT * FROM calendar ORDER BY id").all()).toEqual(before);
  db.exec("DROP TRIGGER reject_system_upgrade");
  ensureMainSchema(db);
  const after = db.prepare("SELECT * FROM calendar ORDER BY id").all() as Record<string, unknown>[];
  expect(after.map(({ system_key, ...row }) => row)).toEqual(before);
  expect(after.map(row => [row.id, row.system_key])).toEqual([
    [120, "todo:deadline"],
    [121, null],
    [122, "todo:recurring"],
    [123, "pomodoro:calendar"],
    [124, null],
  ]);
  expect(db.prepare("SELECT id,system_key FROM calendar_group ORDER BY id").all()).toEqual([
    { id: 100, system_key: "calendar:system" },
    { id: 102, system_key: null },
    { id: 110, system_key: "calendar:todos" },
    { id: 111, system_key: null },
  ]);
  expect(db.prepare("SELECT * FROM retained_system_view ORDER BY id").all()).toEqual(
    before.map(row => ({ id: (row as { id: number }).id, title: (row as { title: string }).title }))
  );
  const changes = db.prepare("SELECT total_changes()").pluck().get();
  ensureMainSchema(db);
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
});

it("安装作用域升级原子替换旧提醒触发器并保留用户提醒，失败后原样可重试", () => {
  db.exec(currentSchema);
  db.exec(`DROP TRIGGER trg_item_reminder_todo_reset;DROP TRIGGER trg_item_reminder_todo_delete;DROP TRIGGER trg_item_reminder_event_delete;DROP TRIGGER dc_log_origin;DROP TABLE replica_install_context;
    CREATE TRIGGER trg_item_reminder_todo_reset AFTER UPDATE OF remind_before ON todo_item WHEN OLD.remind_before IS NOT NEW.remind_before BEGIN DELETE FROM item_reminder WHERE owner_type='todo' AND owner_id=NEW.id;END;
    INSERT INTO todo_group(id,title,create_time,update_time)VALUES(1,'group',1,1);
    INSERT INTO todo_item(id,group_id,title,create_time,update_time)VALUES(7,1,'task',2,2);
    INSERT INTO item_reminder VALUES('todo',7,60000);
    CREATE TRIGGER reject_install_upgrade BEFORE INSERT ON schema_meta WHEN NEW.key='main_schema_hash' BEGIN SELECT RAISE(ABORT,'install-upgrade-failure');END;`);
  expect(() => ensureMainSchema(db)).toThrow("install-upgrade-failure");
  expect(
    db.prepare("SELECT name FROM sqlite_schema WHERE name='replica_install_context'").all()
  ).toEqual([]);
  db.exec("DROP TRIGGER reject_install_upgrade");
  ensureMainSchema(db);
  expect(db.prepare("SELECT offset_ms FROM item_reminder").pluck().get()).toBe(60000);
  const changes = db.prepare("SELECT total_changes()").pluck().get();
  ensureMainSchema(db);
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
  db.transaction(() => {
    db.exec(
      "UPDATE replica_install_context SET active=1; UPDATE todo_item SET remind_before=120000 WHERE id=7;UPDATE replica_install_context SET active=0;"
    );
  })();
  expect(db.prepare("SELECT offset_ms FROM item_reminder").pluck().get()).toBe(60000);
  db.exec("UPDATE todo_item SET remind_before=300000 WHERE id=7");
  expect(db.prepare("SELECT * FROM item_reminder").all()).toEqual([]);
});

it("可复制主键升级保留正文连接顺序、额外列和自定义依赖，重复开库不重写", () => {
  const old = currentSchema
    .replaceAll("TEXT PRIMARY KEY NOT NULL", "TEXT PRIMARY KEY")
    .replace(/,\s*PRIMARY KEY\(content_id, target_content_id\)/, "");
  db.exec(old);
  db.exec(`ALTER TABLE content_links ADD COLUMN extra TEXT;
    INSERT INTO content_links(rowid,content_id,target_content_id,create_time,extra) VALUES(19,10,20,3,'保留列');
    INSERT INTO chat_session(id,scope,session_file,create_time,update_time) VALUES('session','chat','session.jsonl',1,2);
    CREATE VIEW key_upgrade_view AS SELECT rowid,extra FROM content_links;
    CREATE INDEX key_upgrade_index ON content_links(extra);
    CREATE TRIGGER key_upgrade_trigger AFTER UPDATE OF create_time ON content_links BEGIN UPDATE content_links SET extra='已触发' WHERE rowid=NEW.rowid; END;`);
  const rows = db.prepare("SELECT rowid,* FROM content_links").all();
  const session = db.prepare("SELECT rowid,* FROM chat_session").all();
  ensureMainSchema(db);
  expect(db.prepare("SELECT rowid,* FROM content_links").all()).toEqual(rows);
  expect(db.prepare("SELECT rowid,* FROM chat_session").all()).toEqual(session);
  expect(db.prepare("SELECT * FROM key_upgrade_view").all()).toEqual([
    { rowid: 19, extra: "保留列" },
  ]);
  expect(() => db.exec("INSERT INTO content_links VALUES(10,20,4,'重复')")).toThrow();
  expect(() =>
    db.exec(
      "INSERT INTO chat_session(id,scope,session_file,create_time,update_time) VALUES(NULL,'chat','x',1,1)"
    )
  ).toThrow();
  db.exec("UPDATE content_links SET create_time=4 WHERE rowid=19");
  expect(db.prepare("SELECT extra FROM content_links").pluck().get()).toBe("已触发");
  const changes = db.prepare("SELECT total_changes()").pluck().get();
  ensureMainSchema(db);
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
});

it("旧库存在 NULL 主键时升级整体回滚并保留原始行和版本", () => {
  db.exec(currentSchema.replaceAll("TEXT PRIMARY KEY NOT NULL", "TEXT PRIMARY KEY"));
  db.exec(
    "INSERT INTO chat_session(id,scope,session_file,create_time,update_time) VALUES(NULL,'chat','旧记录',1,2); INSERT INTO schema_meta VALUES('main_schema_version','20',1)"
  );
  const before = schema();
  expect(() => ensureMainSchema(db)).toThrow();
  expect(schema()).toEqual(before);
  expect(db.prepare("SELECT id,session_file FROM chat_session").all()).toEqual([
    { id: null, session_file: "旧记录" },
  ]);
  expect(
    db.prepare("SELECT value FROM schema_meta WHERE key='main_schema_version'").pluck().get()
  ).toBe("20");
  expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
});

it("旧库升级按摘要共享契约，保留正文身份、修订、时间与漫步进度", async () => {
  const contract = await prepareContentContract("tau.paragraph", {
    type: "paragraph",
    dataVersion: 1,
    kind: "block",
  });
  db.exec(
    currentSchema
      .replace(/CREATE TABLE IF NOT EXISTS content_contract_definitions[\s\S]*?;/, "")
      .replaceAll("contract_ids", "contracts")
  );
  const dictionary = { [contract.id]: contract.contract };
  for (const id of [1, 2]) {
    db.prepare(
      "INSERT INTO contents(id,create_time,update_time,content,count,ref_count) VALUES(?,10,20,'[]',0,1)"
    ).run(id);
    db.prepare(
      "INSERT INTO content_documents(content_id,document_id,format_version,contracts,revision) VALUES(?,?,2,?,'original-revision')"
    ).run(id, `document-${id}`, JSON.stringify(dictionary));
  }
  const entry = {
    ref: { kind: "card", id: 1 },
    reason: { type: "random" },
    content: [{ text: "正文副本" }],
    title: "旧标题",
  };
  db.prepare("INSERT INTO walk_daily_decks VALUES('2026-11-28',?,1,10,20)").run(
    JSON.stringify([entry])
  );
  const body = db.prepare("SELECT * FROM contents ORDER BY id").all();
  ensureMainSchema(db);
  const rows = db
    .prepare(
      "SELECT content_id,document_id,contract_ids,revision FROM content_documents ORDER BY content_id"
    )
    .all() as { content_id: number; document_id: string; contract_ids: string; revision: string }[];
  expect(rows.map(row => row.document_id)).toEqual(["document-1", "document-2"]);
  for (const row of rows) {
    expect(row.revision).toBe("original-revision");
    expect(readContractDictionary(db, row.contract_ids)).toEqual(dictionary);
  }
  expect(db.prepare("SELECT * FROM contents ORDER BY id").all()).toEqual(body);
  expect(db.prepare("SELECT hash FROM content_contract_definitions").all()).toEqual([
    { hash: contract.id },
  ]);
  const deck = db.prepare("SELECT * FROM walk_daily_decks").get() as {
    items: string;
    cursor: number;
    create_time: number;
    update_time: number;
  };
  expect(JSON.parse(deck.items)).toEqual([{ ref: entry.ref, reason: entry.reason }]);
  expect([deck.cursor, deck.create_time, deck.update_time]).toEqual([1, 10, 20]);
  const repeat = schema();
  ensureMainSchema(db);
  expect(schema()).toEqual(repeat);
});

it("结构升级保留跨端写入的合规漫步牌堆原字节", () => {
  db.exec(currentSchema);
  // 重排 JSON 键也会被复制升级识别为改写旧业务值，阻断开库。
  const items = '[ { "reason": {"days":3,"type":"stale"}, "ref": {"id":7,"kind":"card"} } ]';
  db.prepare("INSERT INTO walk_daily_decks VALUES('2026-12-01',?,1,10,20)").run(items);
  ensureMainSchema(db);
  expect(db.prepare("SELECT items FROM walk_daily_decks").pluck().get()).toBe(items);
});

it("旧库契约摘要冲突时整个结构升级回滚", async () => {
  const contract = await prepareContentContract("tau.paragraph", {
    type: "paragraph",
    dataVersion: 1,
    kind: "block",
  });
  db.exec(currentSchema.replaceAll("contract_ids", "contracts"));
  db.exec(
    "INSERT INTO contents(id,create_time,update_time,content,count,ref_count) VALUES(1,10,20,'[]',0,1)"
  );
  db.prepare(
    "INSERT INTO content_documents(content_id,document_id,format_version,contracts,revision) VALUES(1,'document',2,?,'revision')"
  ).run(JSON.stringify({ [contract.id]: contract.contract }));
  db.prepare("INSERT INTO content_contract_definitions VALUES(?,?)").run(
    contract.id,
    canonicalContractJson({ ...contract.contract, type: "conflicting" })
  );
  const originalSchema = schema(),
    originalRows = db.prepare("SELECT * FROM content_documents").all();
  expect(() => ensureMainSchema(db)).toThrow("契约定义冲突");
  expect(schema()).toEqual(originalSchema);
  expect(db.prepare("SELECT * FROM content_documents").all()).toEqual(originalRows);
});

let db: Database.Database;
const directories: string[] = [];
beforeEach(() => {
  db = new Database(":memory:");
});
afterEach(() => {
  db.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
const schema = () => db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY name").all();

it("同版本补充媒体笔记索引时保留已有条目和正文，重复开库不再改变结构", () => {
  db.exec(
    currentSchema.replace(
      /CREATE INDEX IF NOT EXISTS idx_(?:video_note_item|audio_note_entries)_content[^;]+;/g,
      ""
    )
  );
  db.exec(`
    INSERT INTO contents(id,create_time,update_time,content) VALUES(100,10,20,'[]'),(101,30,40,'[]');
    INSERT INTO video_notes(id,create_time,update_time,meta_info) VALUES(9,10,20,'{}');
    INSERT INTO audio_note_sources(id,create_time,update_time,meta_info) VALUES(12,30,40,'{}');
    INSERT INTO video_note_item(id,create_time,update_time,video_note_id,content_id,title)
      VALUES(42,10,20,9,100,'视频小结');
    INSERT INTO audio_note_entries(id,create_time,update_time,source_id,content_id,title)
      VALUES(55,30,40,12,101,'音频小结');
  `);
  const before = ["contents", "video_note_item", "audio_note_entries"].map(table =>
    db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()
  );
  db.prepare(
    "INSERT INTO schema_meta(key,value,updated_at) VALUES('main_schema_version',?,1),('main_schema_hash','old',1)"
  ).run(String(version));
  ensureMainSchema(db);
  expect(
    ["contents", "video_note_item", "audio_note_entries"].map(table =>
      db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()
    )
  ).toEqual(before);
  const upgraded = schema();
  ensureMainSchema(db);
  expect(schema()).toEqual(upgraded);
});

it("历史载荷升级在版本标记写入失败时整体回滚，不留下半个新布局", () => {
  ensureMainSchema(db);
  db.exec(
    "INSERT INTO contents(id,create_time,update_time,content,count,ref_count) VALUES(1,0,0,'[]',0,1);INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision) VALUES(1,'old',4,'[]','original');"
  );
  db.exec(
    "DROP TABLE content_history_resources;DROP INDEX idx_content_history_cold;DROP TABLE content_history_versions;CREATE TABLE content_history_versions(document_id TEXT,sequence INTEGER,version_key TEXT,previous_key TEXT,target_key TEXT,checkpoint INTEGER,metadata TEXT,state BLOB,PRIMARY KEY(document_id,sequence));INSERT INTO content_history_versions VALUES('old',0,'base',NULL,NULL,1,'{\"kind\":\"baseline\",\"time\":0}',x'0000');CREATE TRIGGER fail_history_upgrade BEFORE UPDATE ON schema_meta WHEN NEW.key='main_schema_version' BEGIN SELECT RAISE(ABORT,'version write failed'); END;"
  );
  const original = db.prepare("SELECT * FROM content_history_versions").all();
  expect(() => ensureMainSchema(db)).toThrow("version write failed");
  expect(db.prepare("SELECT * FROM content_history_versions").all()).toEqual(original);
  expect(
    (db.pragma("table_info(content_history_versions)") as { name: string }[]).some(
      column => column.name === "state"
    )
  ).toBe(true);
  db.exec("DROP TRIGGER fail_history_upgrade");
  ensureMainSchema(db);
  expect(db.prepare("SELECT state,payload_codec FROM content_history_versions").get()).toEqual({
    state: Buffer.from([0, 0]),
    payload_codec: "raw",
  });
});

describe("主库当前基线", () => {
  it("首次状态标记升级保留检查点与未初始化正文，失败整体回滚且重复打开不重写", () => {
    db.exec(currentSchema);
    db.exec(`DROP TRIGGER content_document_state_established;
      DROP TRIGGER content_initial_intent;
      DROP TRIGGER content_article_title_intent; DROP TRIGGER content_project_title_intent;
      DROP TRIGGER content_video_title_intent; DROP TRIGGER content_audio_title_intent;
      ALTER TABLE content_documents DROP COLUMN state_established;
      INSERT INTO contents(id,create_time,update_time,content,count,ref_count) VALUES(1,1,2,'[]',0,1),(2,1,2,'[]',0,1);
      INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision)
        VALUES(1,'established',4,'[]','original'),(2,'not-established',4,'[]','original');
      INSERT INTO content_document_states VALUES(1,'original','retained',X'00FF');
      CREATE TRIGGER reject_witness_migration BEFORE INSERT ON schema_meta
        WHEN NEW.key='main_schema_hash' BEGIN SELECT RAISE(ABORT,'witness-migration-failure'); END;`);
    const before = db.prepare("SELECT * FROM content_documents ORDER BY content_id").all();
    expect(() => ensureMainSchema(db)).toThrow("witness-migration-failure");
    expect(db.prepare("SELECT * FROM content_documents ORDER BY content_id").all()).toEqual(before);
    db.exec("DROP TRIGGER reject_witness_migration");
    ensureMainSchema(db);
    expect(
      db
        .prepare("SELECT state_established FROM content_documents ORDER BY content_id")
        .pluck()
        .all()
    ).toEqual([1, 0]);
    expect(
      db.prepare("SELECT state FROM content_document_states WHERE content_id=1").pluck().get()
    ).toEqual(Buffer.from([0, 255]));
    expect(
      db.prepare("SELECT revision FROM content_documents ORDER BY content_id").pluck().all()
    ).toEqual(["original", "original"]);
    const changes = db.prepare("SELECT total_changes()").pluck().get();
    ensureMainSchema(db);
    expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
  });
  it("升级改名意图触发器保留旧队列，并为后续历史保存原写入时间", () => {
    db.exec(currentSchema.replaceAll(",\u0027time\u0027,NEW.update_time", ""));
    db.exec(`INSERT INTO library_identity VALUES(1,'source','base',NULL,1);
      INSERT INTO contents(id,create_time,update_time,content,count,ref_count) VALUES(1,1,2,'[]',0,1);
      INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision) VALUES(1,'stable',4,'[]','original');
      INSERT INTO content_document_states VALUES(1,'original','retained',X'00');
      INSERT INTO articles(id,title,create_time,update_time,content_id) VALUES(1,'旧标题',1,1,1);
      UPDATE articles SET title='升级前修改',update_time=10;`);
    const pending = db.prepare("SELECT * FROM content_document_intents").all();
    ensureMainSchema(db);
    expect(db.prepare("SELECT * FROM content_document_intents").all()).toEqual(pending);
    db.exec("UPDATE articles SET title='升级后修改',update_time=20");
    const payload = db
      .prepare("SELECT payload FROM content_document_intents ORDER BY sequence DESC LIMIT 1")
      .pluck()
      .get() as string;
    expect(JSON.parse(payload)).toEqual({ before: "升级前修改", after: "升级后修改", time: 20 });
    const changes = db.prepare("SELECT total_changes()").pluck().get();
    ensureMainSchema(db);
    expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
  });
  it("已有资料库补建协同检查点表不重写正文，重复打开保留已保存的二进制", () => {
    ensureMainSchema(db);
    db.exec(`DROP TABLE content_document_states;
      UPDATE schema_meta SET value='before-content-states' WHERE key='main_schema_hash';
      INSERT INTO contents(id,create_time,update_time,content,count,ref_count) VALUES(1,1,2,'[]',0,1);
      INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision) VALUES(1,'stable',4,'[]','original');`);
    const content = db.prepare("SELECT rowid,* FROM contents").all(),
      documents = db.prepare("SELECT * FROM content_documents").all();
    ensureMainSchema(db);
    expect(db.prepare("SELECT rowid,* FROM contents").all()).toEqual(content);
    expect(db.prepare("SELECT * FROM content_documents").all()).toEqual(documents);
    db.prepare("INSERT INTO content_document_states VALUES(1,'original','retained',?)").run(
      Buffer.from([0, 255])
    );
    ensureMainSchema(db);
    expect(
      db.prepare("SELECT state FROM content_document_states WHERE content_id=1").pluck().get()
    ).toEqual(Buffer.from([0, 255]));
    db.exec("DELETE FROM contents WHERE id=1");
    expect(db.prepare("SELECT content_id FROM content_document_states").all()).toEqual([]);
  });
  it("PDF 元数据升级补列并按阅读记录回填一次状态，保留旧行与 update_time", () => {
    db.exec(`
      CREATE TABLE pdfs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,create_time INTEGER NOT NULL,update_time INTEGER NOT NULL,
        tags TEXT,content TEXT,is_local INTEGER NOT NULL,category TEXT DEFAULT 'default',
        file_name TEXT,file_path TEXT,remote_url TEXT,page_count INTEGER,last_open_time INTEGER,last_page INTEGER
      );
      INSERT INTO pdfs(id,create_time,update_time,tags,is_local,file_name,page_count,last_open_time,last_page) VALUES
        (1,1,7,'[]',1,'never.pdf',10,NULL,NULL),
        (2,1,7,'[]',1,'midway.pdf',10,5,4),
        (3,1,7,'["课程"]',1,'finished.pdf',10,5,10),
        (4,1,7,'[]',1,'single.pdf',1,5,1);
      CREATE TABLE schema_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at INTEGER NOT NULL);
      INSERT INTO schema_meta VALUES('main_schema_version','24',1),('main_schema_hash','old',1);
    `);
    ensureMainSchema(db);
    const rows = () =>
      db.prepare("SELECT id,update_time,tags,reading_status,title FROM pdfs ORDER BY id").all();
    expect(rows()).toEqual([
      { id: 1, update_time: 7, tags: "[]", reading_status: "unread", title: null },
      { id: 2, update_time: 7, tags: "[]", reading_status: "reading", title: null },
      { id: 3, update_time: 7, tags: '["课程"]', reading_status: "done", title: null },
      { id: 4, update_time: 7, tags: "[]", reading_status: "reading", title: null },
    ]);
    // 回填只在补列时执行一次：用户之后手动改的状态不会被再次推断覆盖
    db.exec("UPDATE pdfs SET reading_status='archived' WHERE id=1");
    db.exec("UPDATE schema_meta SET value='old' WHERE key='main_schema_hash'");
    ensureMainSchema(db);
    expect(db.prepare("SELECT reading_status FROM pdfs WHERE id=1").get()).toEqual({
      reading_status: "archived",
    });
  });

  it("地点升级在同一事务内补列并保留旧日程，失败可重试且只记录一次地点变更", () => {
    db.exec(`
      CREATE TABLE calendar_event (
        id INTEGER PRIMARY KEY AUTOINCREMENT,create_time INTEGER NOT NULL,update_time INTEGER NOT NULL,
        calendar_id INTEGER NOT NULL,title TEXT NOT NULL,detail_content_id INTEGER DEFAULT 0,
        start_date INTEGER NOT NULL,end_date INTEGER,start_time INTEGER,end_time INTEGER,color TEXT,
        all_day INTEGER DEFAULT 0,todo_item_id INTEGER,start_utc_ms INTEGER,end_utc_ms INTEGER,
        start_time_zone TEXT,end_time_zone TEXT
      );
      INSERT INTO calendar_event(id,create_time,update_time,calendar_id,title,start_date,start_time,end_time)
        VALUES(41,1,2,1,'旧日程',0,540,600);
      CREATE TABLE schema_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at INTEGER NOT NULL);
      INSERT INTO schema_meta VALUES('main_schema_version','23',1),('main_schema_hash','old',1);
      CREATE TRIGGER fail_location_upgrade BEFORE UPDATE ON schema_meta
        WHEN NEW.key='main_schema_version' BEGIN SELECT RAISE(ABORT,'upgrade interrupted'); END;
    `);
    const original = db.prepare("SELECT * FROM calendar_event").get() as Record<
      string,
      string | number | null
    >;
    expect(() => ensureMainSchema(db)).toThrow("upgrade interrupted");
    expect(db.prepare("SELECT * FROM calendar_event").get()).toEqual(original);
    expect(
      db.prepare("SELECT value FROM schema_meta WHERE key='main_schema_version'").get()
    ).toEqual({
      value: "23",
    });
    db.exec("DROP TRIGGER fail_location_upgrade");
    ensureMainSchema(db);
    expect(db.prepare("SELECT * FROM calendar_event").get()).toEqual({
      ...original,
      location: null,
    });
    db.exec(
      "DELETE FROM data_change_log;UPDATE calendar_event SET location='市图书馆' WHERE id=41"
    );
    expect(db.prepare("SELECT domain,operation,action FROM data_change_log").all()).toEqual([
      { domain: "event", operation: "upsert", action: "updated" },
    ]);
    db.exec(`
      DELETE FROM data_change_log;
      UPDATE calendar_event SET location='线上',start_utc_ms=32400000,end_utc_ms=36000000,
        start_time_zone='UTC',end_time_zone='UTC' WHERE id=41;
    `);
    expect(db.prepare("SELECT domain,operation,action FROM data_change_log").all()).toEqual([
      { domain: "event", operation: "upsert", action: "updated" },
    ]);
    db.exec("UPDATE calendar_event SET title='旧端改名' WHERE id=41");
    const saved = db.prepare("SELECT * FROM calendar_event").get();
    ensureMainSchema(db);
    expect(db.prepare("SELECT * FROM calendar_event").get()).toEqual(saved);
    expect(saved).toMatchObject({ title: "旧端改名", location: "线上" });
  });

  it("带时区的日程允许旧端打开和改名，拒绝只改旧时间字段", () => {
    ensureMainSchema(db);
    db.exec(`
      INSERT INTO calendar_event(id,calendar_id,title,create_time,update_time,start_date,start_time,all_day,start_utc_ms,start_time_zone)
        VALUES(1,1,'定时事项',1,1,0,30,0,1800000,'UTC');
      INSERT INTO schema_meta(key,value,updated_at) VALUES('main_schema_version','17',1)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value;
      UPDATE calendar_event SET title='新标题',start_date=0,end_date=0,start_time=30,all_day=0 WHERE id=1;
    `);
    expect(() => db.exec("UPDATE calendar_event SET start_time=50 WHERE id=1")).toThrow(
      "请升级 Tau"
    );
    ensureMainSchema(db);
    expect(
      db
        .prepare(
          "SELECT title,start_time,start_utc_ms,start_time_zone FROM calendar_event WHERE id=1"
        )
        .get()
    ).toEqual({ title: "新标题", start_time: 30, start_utc_ms: 1800000, start_time_zone: "UTC" });
  });
  it("正文任务可靠身份目录丢失后重新准备并切换代次，正文和原始身份保留", () => {
    ensureMainSchema(db);
    const content = JSON.stringify([
      {
        type: "check-list-item",
        taskId: "task",
        children: [{ type: "paragraph", children: [{ text: "正文" }] }],
      },
    ]);
    db.prepare(
      "INSERT INTO contents(id,create_time,update_time,content,ref_count) VALUES(1,10,10,?,1)"
    ).run(content);
    db.prepare(
      "INSERT INTO articles(title,content_id,create_time,update_time) VALUES('原文',1,10,10)"
    ).run();
    const request = {
      phase: "snapshot" as const,
      domains: ["todo" as const],
      todoSource: "document" as const,
      afterDomain: "",
      afterKey: 0,
      afterSeq: 0,
      limit: 10,
    };
    const before = DataChangesTable.read(db, request, "local");
    db.exec("DROP TABLE document_task_identities");
    ensureMainSchema(db);
    const after = DataChangesTable.read(db, request, "local");
    expect(after.scope).not.toBe(before.scope);
    expect(after.items.map(item => item.id)).toEqual(["document:1:10:task"]);
    expect(db.prepare("SELECT content FROM contents WHERE id=1").get()).toEqual({ content });
  });

  it.each([false, true])(
    "旧库升级在整数读取模式%s下保留正文、额外列、外键和历史编号上限",
    safeIntegers => {
      db.defaultSafeIntegers(safeIntegers);
      db.exec(currentSchema.replaceAll(" AUTOINCREMENT", ""));
      db.exec(`
      ALTER TABLE cards ADD COLUMN extra TEXT;
      INSERT INTO contents(id,create_time,update_time,content) VALUES(10,1,1,'原正文');
      INSERT INTO cards(id,create_time,update_time,content_id,extra) VALUES(7,1,1,10,'额外字段');
      INSERT INTO entity_identities(entity_kind,entity_id,local_id,created_at) VALUES('card','original',7,1);
      CREATE TABLE migration_child(id INTEGER PRIMARY KEY,content_id INTEGER REFERENCES contents(id) ON DELETE CASCADE);
      INSERT INTO migration_child VALUES(1,10);
      CREATE INDEX idx_cards_extra ON cards(extra);
      CREATE VIEW migration_view AS SELECT content FROM contents;
      CREATE TRIGGER migration_update AFTER UPDATE ON contents BEGIN UPDATE cards SET extra='已触发' WHERE id=7; END;
      INSERT INTO operation(operation_time,operation_id,operation_content_type,operation_action) VALUES(1,800,'card','delete');
      INSERT INTO entity_lineage(src_kind,src_id,dst_kind,dst_id,relation,create_time) VALUES('card','810','article','7','derived',1);
      INSERT INTO migration_meta VALUES('task:id-seq:contents','900');
      INSERT INTO schema_meta VALUES('main_schema_version','13',1);
    `);
      ensureMainSchema(db);
      db.defaultSafeIntegers(false);
      expect(db.prepare("SELECT content FROM migration_view").get()).toEqual({ content: "原正文" });
      expect(db.prepare("SELECT extra,content_id FROM cards WHERE id=7").get()).toEqual({
        extra: "额外字段",
        content_id: 10,
      });
      expect(db.prepare("SELECT * FROM migration_child").all()).toEqual([
        { id: 1, content_id: 10 },
      ]);
      expect(
        db.prepare("SELECT retired_at FROM entity_identities WHERE entity_id='original'").get()
      ).toEqual({ retired_at: null });
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE name='idx_cards_extra'").get()
      ).toBeTruthy();
      expect(
        db.prepare("INSERT INTO cards(create_time,update_time) VALUES(2,2)").run().lastInsertRowid
      ).toBe(811);
      expect(
        db.prepare("INSERT INTO contents(create_time,update_time) VALUES(2,2)").run()
          .lastInsertRowid
      ).toBe(901);
      db.exec("UPDATE contents SET count=1 WHERE id=10");
      expect(db.prepare("SELECT extra FROM cards WHERE id=7").get()).toEqual({ extra: "已触发" });
      expect(db.pragma("foreign_key_check")).toEqual([]);
      const changes = db.prepare("SELECT total_changes() AS count").get();
      ensureMainSchema(db);
      expect(db.prepare("SELECT total_changes() AS count").get()).toEqual(changes);
    }
  );

  it.each([
    ["cards", "create_time,update_time", "1,1"],
    ["articles", "title,create_time,update_time", "'文章',1,1"],
    ["project_item", "title,create_time,update_time", "'文档',1,1"],
    ["contents", "create_time,update_time", "1,1"],
  ])("%s 删除最大编号并重开后不复用，回滚不消耗编号", (table, columns, values) => {
    const directory = mkdtempSync(join(tmpdir(), "tau-row-id-"));
    directories.push(directory);
    const filename = join(directory, "test.db");
    db.close();
    db = new Database(filename);
    ensureMainSchema(db);
    const insert = db.prepare(`INSERT INTO ${table}(${columns}) VALUES(${values})`);
    const first = Number(insert.run().lastInsertRowid);
    db.prepare(`DELETE FROM ${table} WHERE id=?`).run(first);
    db.exec("BEGIN");
    const rolledBack = Number(insert.run().lastInsertRowid);
    db.exec("ROLLBACK");
    db.close();
    db = new Database(filename);
    ensureMainSchema(db);
    const next = Number(
      db.prepare(`INSERT INTO ${table}(${columns}) VALUES(${values})`).run().lastInsertRowid
    );
    expect(next).toBeGreaterThan(first);
    expect(next).toBe(rolledBack);
  });

  it("手工分配入口遵守数据库序列，保留跨模块共享编号规则", () => {
    ensureMainSchema(db);
    db.exec(`
      INSERT INTO contents(id,create_time,update_time) VALUES(30,1,1); DELETE FROM contents WHERE id=30;
      INSERT INTO database_item(id,create_time,update_time,title) VALUES(50,1,1,'数据库'); DELETE FROM database_item WHERE id=50;
    `);
    expect(getNextTaskEntityId(db, "contents")).toBe(31);
    expect(getNextModuleEntityId(db)).toBe(51);
  });

  it("编号升级失败时旧表、数据及版本回滚，并恢复外键开关", () => {
    db.exec(currentSchema.replaceAll(" AUTOINCREMENT", ""));
    db.exec(`
      INSERT INTO contents(id,create_time,update_time,content) VALUES(10,1,1,'保留正文');
      INSERT INTO schema_meta VALUES('main_schema_version','13',1);
      CREATE TRIGGER migration_reject BEFORE INSERT ON schema_meta BEGIN SELECT RAISE(ABORT,'拒绝提交'); END;
    `);
    const before = schema();
    expect(() => ensureMainSchema(db)).toThrow("拒绝提交");
    expect(schema()).toEqual(before);
    expect(db.prepare("SELECT content FROM contents WHERE id=10").get()).toEqual({
      content: "保留正文",
    });
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(
      db.prepare("SELECT value FROM schema_meta WHERE key='main_schema_version'").get()
    ).toEqual({ value: "13" });
  });

  it("文件数据库启用 WAL 与外键，重开继续使用同一基线", () => {
    const directory = mkdtempSync(join(tmpdir(), "tau-schema-"));
    directories.push(directory);
    const filename = join(directory, "test.db");
    db.close();
    db = new Database(filename);
    ensureMainSchema(db);
    expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    db.close();
    db = new Database(filename);
    ensureMainSchema(db);
    expect(
      db.prepare("SELECT value FROM schema_meta WHERE key = 'main_schema_version'").get()
    ).toEqual({ value: String(version) });
  });
  it("新库一次建成当前结构、提供方与版本，重复打开不写入", () => {
    ensureMainSchema(db);
    expect(
      db.prepare("SELECT value FROM schema_meta WHERE key = 'main_schema_version'").get()
    ).toEqual({ value: String(version) });
    expect(
      db.prepare("SELECT label FROM excerpt_provider WHERE source_type = 'web'").get()
    ).toEqual({ label: "网页" });
    expect(
      db.prepare("SELECT name FROM pragma_table_info('cards') WHERE name = 'links'").all()
    ).toEqual([]);
    expect(
      db
        .prepare("SELECT name FROM pragma_table_info('flashcards') WHERE name = 'memory_stability'")
        .get()
    ).toEqual({ name: "memory_stability" });
    const changes = db.prepare("SELECT total_changes() AS count").get();
    ensureMainSchema(db);
    expect(db.prepare("SELECT total_changes() AS count").get()).toEqual(changes);
  });

  it.each([undefined, "4", "5", "6", "7", "8", "9", "999"])(
    "版本标记 %s 不阻止开库，业务记录与额外字段保持原样",
    oldVersion => {
      ensureMainSchema(db);
      db.exec(
        "ALTER TABLE cards ADD COLUMN links TEXT; CREATE TABLE questions(id INTEGER PRIMARY KEY, content TEXT); INSERT INTO questions VALUES (1, '保留原数据')"
      );
      if (oldVersion === undefined) db.exec("DROP TABLE schema_meta");
      else
        db.prepare("UPDATE schema_meta SET value = ? WHERE key = 'main_schema_version'").run(
          oldVersion
        );
      ensureMainSchema(db);
      expect(db.prepare("SELECT content FROM questions").get()).toEqual({ content: "保留原数据" });
      expect(
        db.prepare("SELECT name FROM pragma_table_info('cards') WHERE name = 'links'").get()
      ).toEqual({ name: "links" });
      expect(
        db.prepare("SELECT value FROM schema_meta WHERE key = 'main_schema_version'").get()
      ).toEqual({ value: String(version) });
      const changes = db.prepare("SELECT total_changes() AS count").get();
      ensureMainSchema(db);
      expect(db.prepare("SELECT total_changes() AS count").get()).toEqual(changes);
    }
  );

  // 已有工作区升级不能弹出首次启动选用途，否则老用户会被要求重新挑功能
  it("只有空库标记等待选用途，已有库升级补表后不标记", () => {
    ensureMainSchema(db);
    const onboarding = () =>
      db.prepare("SELECT value FROM workspace_preferences WHERE key = 'features.onboarding'").get();
    expect(onboarding()).toEqual({ value: "pending" });

    db.exec("DROP TABLE workspace_preferences");
    db.prepare("UPDATE schema_meta SET value = 'stale' WHERE key = 'main_schema_hash'").run();
    ensureMainSchema(db);
    expect(onboarding()).toBeUndefined();
  });

  it("同版本补齐缺失索引，不改写已有数据和提供方名称", () => {
    ensureMainSchema(db);
    db.exec(
      "INSERT INTO migration_meta VALUES ('project:id-seq', '77'); UPDATE excerpt_provider SET label = '我的网页' WHERE source_type = 'web'; DROP INDEX idx_contents_update_time; UPDATE schema_meta SET value = 'stale' WHERE key = 'main_schema_hash'"
    );
    ensureMainSchema(db);
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE name = 'idx_contents_update_time'").get()
    ).toBeTruthy();
    expect(
      db.prepare("SELECT value FROM migration_meta WHERE key = 'project:id-seq'").get()
    ).toEqual({ value: "77" });
    expect(
      db.prepare("SELECT label FROM excerpt_provider WHERE source_type = 'web'").get()
    ).toEqual({ label: "我的网页" });
  });

  it("初始化失败时结构与版本标记一并回滚", () => {
    db.exec("CREATE VIEW contents AS SELECT 1 AS id");
    const before = schema();
    expect(() => ensureMainSchema(db)).toThrow();
    expect(schema()).toEqual(before);
  });
});

const oldReceiptsSql = `CREATE TABLE plugin_create_receipts (
 plugin_id TEXT NOT NULL,request_id TEXT NOT NULL,input_hash TEXT NOT NULL,
 entity TEXT NOT NULL CHECK(entity IN ('todo','event')),entity_id INTEGER NOT NULL,created_at INTEGER NOT NULL,
 operation_id TEXT NOT NULL,retired INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(plugin_id,request_id)
) WITHOUT ROWID;
INSERT INTO plugin_create_receipts VALUES('p','a','h','todo',7,1,'op-a',0),('p','b','h','event',8,2,'op-b',1);`;
it("旧创建回执约束升级保留全部回执及退役状态，目录删除可永久退役请求", () => {
  db.exec(oldReceiptsSql);
  const before = db.prepare("SELECT * FROM plugin_create_receipts ORDER BY request_id").all();
  const upgraded = before.map(row => ({
    ...(row as object),
    input_value: null,
    input_contract: null,
  }));
  ensureMainSchema(db);
  expect(db.prepare("SELECT * FROM plugin_create_receipts ORDER BY request_id").all()).toEqual(
    upgraded
  );
  db.exec(
    "INSERT INTO todo_group(id,title,create_time,update_time) VALUES(7,'目录',1,1);INSERT INTO plugin_create_receipts(plugin_id,request_id,input_hash,entity,entity_id,created_at,operation_id,retired) VALUES('p','c','h','todo-list',7,1,'op-c',0);DELETE FROM todo_group WHERE id=7"
  );
  expect(
    db.prepare("SELECT retired FROM plugin_create_receipts WHERE request_id='c'").get()
  ).toEqual({ retired: 1 });
  ensureMainSchema(db);
  expect(
    db
      .prepare(
        "SELECT * FROM plugin_create_receipts WHERE request_id IN ('a','b') ORDER BY request_id"
      )
      .all()
  ).toEqual(upgraded);
});
it("回执升级后续初始化失败会恢复原约束与原数据", () => {
  db.exec(oldReceiptsSql);
  db.exec(
    "CREATE TABLE data_change_log(seq INTEGER PRIMARY KEY AUTOINCREMENT,domain TEXT NOT NULL,entity_id TEXT NOT NULL,operation TEXT NOT NULL);INSERT INTO data_change_log VALUES(900,'calendar','9','upsert')"
  );
  const before = db.prepare("SELECT * FROM plugin_create_receipts ORDER BY request_id").all();
  db.exec(
    "CREATE TABLE schema_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL CHECK(key<>'main_schema_version' OR value='14'),updated_at INTEGER)"
  );
  expect(() => ensureMainSchema(db)).toThrow();
  expect(db.prepare("SELECT * FROM plugin_create_receipts ORDER BY request_id").all()).toEqual(
    before
  );
  expect(() =>
    db.exec("INSERT INTO plugin_create_receipts VALUES('p','c','h','calendar',1,1,'op',0)")
  ).toThrow(/CHECK/);
  expect(
    db.prepare("SELECT name FROM sqlite_master WHERE name='plugin_create_receipts_upgrade'").all()
  ).toEqual([]);
  expect(db.prepare("SELECT * FROM data_change_log").get()).toEqual({
    seq: 900,
    domain: "calendar",
    entity_id: "9",
    operation: "upsert",
  });
  expect(
    (db.pragma("table_info(data_change_log)") as { name: string }[]).some(
      column => column.name === "action"
    )
  ).toBe(false);
});

it("对象事件升级保留旧日志和自增序号，历史动作保持未知且新写入正确分类", () => {
  db.exec(
    "CREATE TABLE data_change_log(seq INTEGER PRIMARY KEY AUTOINCREMENT,domain TEXT NOT NULL,entity_id TEXT NOT NULL,operation TEXT NOT NULL CHECK(operation IN ('upsert','delete')));INSERT INTO data_change_log(seq,domain,entity_id,operation) VALUES(900,'calendar','9','upsert');"
  );
  ensureMainSchema(db);
  expect(db.prepare("SELECT * FROM data_change_log").get()).toEqual({
    seq: 900,
    domain: "calendar",
    entity_id: "9",
    operation: "upsert",
    action: null,
    origin: "app",
  });
  db.exec(
    "INSERT INTO calendar(id,title,color,create_time,update_time) VALUES(1,'新日历','blue',1,1)"
  );
  expect(db.prepare("SELECT seq,action FROM data_change_log WHERE entity_id='1'").get()).toEqual({
    seq: 901,
    action: "created",
  });
  ensureMainSchema(db);
  expect(db.prepare("SELECT COUNT(*) AS n FROM data_change_log").get()).toEqual({ n: 2 });
});

it("升级替换既有捕获触发器，不把新建误报成修改", () => {
  db.exec(currentSchema);
  db.exec(
    "DROP TRIGGER dc_calendar_insert;CREATE TRIGGER dc_calendar_insert AFTER INSERT ON calendar BEGIN INSERT INTO data_change_log(domain,entity_id,operation) VALUES('calendar',CAST(NEW.id AS TEXT),'upsert'); END;"
  );
  ensureMainSchema(db);
  db.exec(
    "INSERT INTO calendar(id,title,color,create_time,update_time) VALUES(1,'新日历','blue',1,1)"
  );
  expect(
    db.prepare("SELECT action FROM data_change_log WHERE domain='calendar' AND entity_id='1'").get()
  ).toEqual({ action: "created" });
});

it("updates the task validation view in place while preserving documents and task identities", () => {
  db.exec(currentSchema);
  db.exec(
    "DROP VIEW document_task_invalid_parts; CREATE VIEW document_task_invalid_parts AS SELECT id AS content_id,'' AS part_key,'outdated' AS reason FROM contents WHERE 0;"
  );
  const task = (id: string) => ({
    type: "check-list-item",
    taskId: id,
    children: [{ text: "待办" }],
  });
  db.prepare(
    "INSERT INTO contents(id,create_time,update_time,content,count,ref_count) VALUES(1,10,20,?,1,1)"
  ).run(JSON.stringify([task("a")]));
  const before = db.prepare("SELECT * FROM contents").all();
  ensureMainSchema(db);
  expect(db.prepare("SELECT * FROM contents").all()).toEqual(before);
  expect(
    db.prepare("SELECT task_id FROM document_task_identities WHERE content_id=1").all()
  ).toEqual([{ task_id: "a" }]);
  db.prepare("UPDATE contents SET content=? WHERE id=1").run(
    JSON.stringify([task("a"), task("a")])
  );
  expect(
    db.prepare("SELECT reason FROM document_task_projection_errors WHERE content_id=1").all()
  ).toEqual([{ reason: "invalid task projection" }]);
  db.prepare("UPDATE contents SET content=? WHERE id=1").run(
    JSON.stringify([task("a"), task("b")])
  );
  expect(
    db.prepare("SELECT reason FROM document_task_projection_errors WHERE content_id=1").all()
  ).toEqual([]);
  expect(
    db
      .prepare("SELECT task_id FROM document_task_identities WHERE content_id=1 ORDER BY task_id")
      .all()
  ).toEqual([{ task_id: "a" }, { task_id: "b" }]);
});

it("opens a library predating import provenance without rewriting its bodies and retains provenance across reopen", () => {
  const directory = mkdtempSync(join(tmpdir(), "tau-import-origin-upgrade-"));
  directories.push(directory);
  const file = join(directory, "main.sqlite");
  db.close();
  db = new Database(file);
  db.exec(currentSchema.replace(/CREATE TABLE IF NOT EXISTS content_import_origins[\s\S]*?;/, ""));
  db.exec(
    "INSERT INTO contents(id,create_time,update_time,content,count,ref_count) VALUES(17,10,20,'[]',0,1); INSERT INTO articles(id,title,content_id,create_time,update_time) VALUES(21,'原文',17,10,20)"
  );
  const original = db.prepare("SELECT * FROM contents WHERE id=17").get();
  db.close();
  db = new Database(file);
  ensureMainSchema(db);
  expect(db.prepare("SELECT * FROM contents WHERE id=17").get()).toEqual(original);
  db.prepare("INSERT INTO content_import_origins VALUES(17,'tau:bear','source',-1000,2000,?)").run(
    JSON.stringify({ labels: ["来源标签"] })
  );
  db.close();
  db = new Database(file);
  ensureMainSchema(db);
  expect(
    db
      .prepare(
        "SELECT importer_id,created_at,properties FROM content_import_origins WHERE content_id=17"
      )
      .get()
  ).toEqual({ importer_id: "tau:bear", created_at: -1000, properties: '{"labels":["来源标签"]}' });
  expect(db.prepare("SELECT * FROM contents WHERE id=17").get()).toEqual(original);
  db.exec("DELETE FROM articles WHERE id=21; DELETE FROM contents WHERE id=17");
  expect(db.prepare("SELECT content_id FROM content_import_origins").all()).toEqual([]);
});

it("旧助理执行表升级保全原 SQL 字节与未确认队列，失败回滚后可原处重试", () => {
  db.exec(currentSchema);
  db.exec(`DROP TABLE task_assistant_operation;
    CREATE TABLE task_assistant_operation(
      id TEXT PRIMARY KEY NOT NULL,batch_id TEXT NOT NULL,request_id TEXT NOT NULL UNIQUE,
      tool_name TEXT NOT NULL,request_hash TEXT NOT NULL,request_json TEXT,conversation_key TEXT,
      status TEXT NOT NULL,phase TEXT NOT NULL,before_json TEXT,after_json TEXT,result_json TEXT,error_json TEXT,
      create_time INTEGER NOT NULL,update_time INTEGER NOT NULL,undo_until INTEGER NOT NULL);
    INSERT INTO task_assistant_operation VALUES('original','batch','request','create_todo','hash',CAST(x'00FF80' AS TEXT),NULL,'pending','prepared','original-before','original-after','original-result',NULL,9007199254740993,2,3);
    INSERT INTO replica_inbox VALUES('assistant-queued',x'00FF80',NULL,'received',NULL);
    CREATE TRIGGER reject_assistant_upgrade BEFORE INSERT ON schema_meta WHEN NEW.key='main_schema_hash' BEGIN SELECT RAISE(ABORT,'assistant-upgrade-failure');END;`);
  const sql =
    "SELECT id,batch_id,request_id,tool_name,request_hash,CAST(request_json AS BLOB) request_json,conversation_key,status,phase,before_json,after_json,result_json,error_json,create_time,update_time,undo_until FROM task_assistant_operation";
  const original = db.prepare(sql).safeIntegers(true).all(),
    queue = db.prepare("SELECT * FROM replica_inbox").all();
  expect(() => ensureMainSchema(db)).toThrow("assistant-upgrade-failure");
  expect(db.prepare(sql).safeIntegers(true).all()).toEqual(original);
  expect(
    (db.pragma("table_info(task_assistant_operation)") as { name: string }[]).some(
      column => column.name === "execution_origin"
    )
  ).toBe(false);
  expect(db.prepare("SELECT * FROM replica_inbox").all()).toEqual(queue);
  db.exec("DROP TRIGGER reject_assistant_upgrade");
  ensureMainSchema(db);
  expect(db.prepare(sql).safeIntegers(true).all()).toEqual(original);
  expect(db.prepare("SELECT execution_origin FROM task_assistant_operation").pluck().get()).toBe(
    ""
  );
  expect(db.prepare("SELECT * FROM replica_inbox").all()).toEqual(queue);
  expect(
    db.prepare("SELECT name FROM sqlite_schema WHERE name='task_assistant_operation_legacy'").get()
  ).toBeUndefined();
  ensureMainSchema(db);
  expect(db.prepare(sql).safeIntegers(true).all()).toEqual(original);
});

it("三类项目描述结构升级失败回滚，旧SQL原字节和未确认队列可在原处重试", () => {
  db.exec(currentSchema);
  const tables = ["project", "database_item", "vibe_learning_project"];
  for (const [index, table] of tables.entries()) {
    db.exec(`ALTER TABLE ${table} DROP COLUMN desc_contracts`);
    db.prepare(
      `INSERT INTO ${table}(id,title,desc,create_time,update_time)VALUES(?,'旧项目',CAST(x'FF0080' AS TEXT),9007199254740993,2)`
    ).run(index + 7);
  }
  db.exec(
    "INSERT INTO replica_inbox VALUES('description-queued',x'FF0080',NULL,'received',NULL);INSERT INTO schema_meta VALUES('main_schema_version','41',1);CREATE TRIGGER reject_description_upgrade BEFORE INSERT ON schema_meta WHEN NEW.key='main_schema_hash' BEGIN SELECT RAISE(ABORT,'description upgrade failure');END"
  );
  const original = () =>
    tables.map(table =>
      db
        .prepare(`SELECT id,CAST(desc AS BLOB) AS raw,create_time FROM ${table}`)
        .safeIntegers(true)
        .all()
    );
  const before = original(),
    queue = db.prepare("SELECT * FROM replica_inbox").all();
  expect(() => ensureMainSchema(db)).toThrow("description upgrade failure");
  for (const table of tables)
    expect(
      (db.pragma(`table_info(${table})`) as { name: string }[]).some(
        column => column.name === "desc_contracts"
      )
    ).toBe(false);
  expect(original()).toEqual(before);
  expect(db.prepare("SELECT * FROM replica_inbox").all()).toEqual(queue);
  db.exec("DROP TRIGGER reject_description_upgrade");
  ensureMainSchema(db);
  ensureMainSchema(db);
  expect(original()).toEqual(before);
  expect(db.prepare("SELECT * FROM replica_inbox").all()).toEqual(queue);
  for (const table of tables)
    expect(
      JSON.parse(db.prepare(`SELECT desc_contracts FROM ${table}`).pluck().get() as string)
    ).toEqual({});
});

it("结构标记仍有效但血缘表缺失时补齐表和索引，保留既有会话", () => {
  ensureMainSchema(db);
  db.prepare(
    "INSERT INTO chat_session(id,scope,domain_ref,session_file,create_time,update_time) VALUES('reading','pdf-chat','42','reading.jsonl',1,1)"
  ).run();
  db.exec("DROP TABLE entity_lineage");
  ensureMainSchema(db);
  expect(db.prepare("SELECT scope,domain_ref FROM chat_session WHERE id='reading'").get()).toEqual({
    scope: "pdf-chat",
    domain_ref: "42",
  });
  db.prepare(
    "INSERT INTO entity_lineage(src_kind,src_id,dst_kind,dst_id,relation,create_time) VALUES('pdf','42','chat-session','reading','discussed_in',1)"
  ).run();
  expect(() =>
    db
      .prepare(
        "INSERT INTO entity_lineage(src_kind,src_id,dst_kind,dst_id,relation,create_time) VALUES('pdf','42','chat-session','reading','discussed_in',1)"
      )
      .run()
  ).toThrow();
});

it("旧闪卡来源快照不被猜成新引用，升级回滚和重试保全原行与未确认队列", () => {
  const db = new Database(":memory:");
  try {
    db.exec(currentSchema);
    db.exec(`DROP INDEX idx_flashcards_quiz_source;ALTER TABLE flashcards DROP COLUMN source_quiz_item_id;
      INSERT INTO flashcard_decks(id,name,create_time,update_time)VALUES(3,'old',1,1);
      INSERT INTO flashcards(id,deck_id,type,prompt,data,due_time,create_time,update_time)
      VALUES(7,3,'qa','[]',' { "sourceQuizItemId" : 91, "legacy" : true } ',1,1,1);
      INSERT INTO vibe_learning_project(id,title,create_time,update_time)VALUES(1,'source',1,1);
      INSERT INTO vl_quiz_set(id,project_id,name,create_time,update_time)VALUES(1,1,'source',1,1);
      INSERT INTO vl_quiz_item(id,quiz_set_id,type,prompt,data,create_time,update_time)VALUES(91,1,'qa','[]','{}',99,99);
      INSERT INTO replica_inbox VALUES('origin-queued',x'00FF80',NULL,'received',NULL);
      CREATE TRIGGER reject_origin_upgrade BEFORE INSERT ON schema_meta WHEN NEW.key='main_schema_hash'
      BEGIN SELECT RAISE(ABORT,'origin upgrade failed');END;`);
    const before = db.prepare("SELECT * FROM flashcards").get();
    const queued = db.prepare("SELECT * FROM replica_inbox").get();
    expect(() => ensureMainSchema(db)).toThrow("origin upgrade failed");
    expect(db.prepare("SELECT * FROM flashcards").get()).toEqual(before);
    expect(db.prepare("SELECT * FROM replica_inbox").get()).toEqual(queued);
    db.exec("DROP TRIGGER reject_origin_upgrade");
    ensureMainSchema(db);
    ensureMainSchema(db);
    expect(db.prepare("SELECT * FROM flashcards").get()).toMatchObject({
      ...(before as object),
      source_quiz_item_id: null,
    });
    expect(db.prepare("SELECT * FROM replica_inbox").get()).toEqual(queued);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  } finally {
    db.close();
  }
});

it("已有复制会话的媒体标题与状态回填保留旧队列，整批失败后可原处重试且不重复", () => {
  db.exec(currentSchema);
  db.exec(`DROP INDEX idx_video_notes_status_open;DROP INDEX idx_audio_note_sources_status_open;
    ALTER TABLE video_notes DROP COLUMN title;ALTER TABLE video_notes DROP COLUMN watch_status;
    ALTER TABLE audio_note_sources DROP COLUMN title;ALTER TABLE audio_note_sources DROP COLUMN watch_status;
    INSERT INTO video_notes(id,create_time,update_time,meta_info)VALUES(1,1,7,'{"fileName":"video-original"}');
    INSERT INTO audio_note_sources(id,create_time,update_time,meta_info)VALUES(1,1,9,'{"title":"audio-original"}');
    INSERT INTO contents(id,create_time,update_time,content,count,ref_count)VALUES(10,1,1,'[]',0,1),(11,1,1,'[]',0,1);
    INSERT INTO video_note_item(create_time,update_time,video_note_id,content_id,title)VALUES(1,1,1,10,'');
    INSERT INTO audio_note_entries(create_time,update_time,source_id,content_id,title)VALUES(1,1,1,11,'');
    INSERT INTO replica_state VALUES('main','source','epoch','old','actor',1,1,0,x'00FF',x'FF80');
    INSERT INTO replica_inbox VALUES('old-event',x'00FF80',NULL,'received',NULL);`);
  ensureMainSchema(db);
  const values = () =>
    ["video_notes", "audio_note_sources"].map(table =>
      db.prepare(`SELECT title,watch_status,update_time FROM ${table}`).get()
    );
  const original = values();
  expect(original).toEqual([
    { title: "", watch_status: "unwatched", update_time: 7 },
    { title: "", watch_status: "unwatched", update_time: 9 },
  ]);
  const pending = () =>
    db
      .prepare("SELECT key,value FROM schema_meta WHERE key LIKE 'migration:media:%' ORDER BY key")
      .all();
  const markers = pending();
  expect(markers.length).toBeGreaterThan(0);
  db.exec(
    "CREATE TEMP TRIGGER reject_media_backfill BEFORE UPDATE OF title ON audio_note_sources BEGIN SELECT RAISE(ABORT,'media-backfill-failure');END"
  );
  expect(() => finishMainSchemaDataMigrations(db)).toThrow("media-backfill-failure");
  expect(values()).toEqual(original);
  expect(pending()).toEqual(markers);
  db.exec("DROP TRIGGER reject_media_backfill");
  finishMainSchemaDataMigrations(db);
  expect(values()).toEqual([
    { title: "video-original", watch_status: "watching", update_time: 7 },
    { title: "audio-original", watch_status: "watching", update_time: 9 },
  ]);
  expect(pending()).toEqual([]);
  const before = db.prepare("SELECT total_changes()").pluck().get();
  finishMainSchemaDataMigrations(db);
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(before);
  expect(db.prepare("SELECT hex(payload) FROM replica_inbox").pluck().get()).toBe("00FF80");
  expect(db.prepare("SELECT hex(checkpoint) FROM replica_state").pluck().get()).toBe("00FF");
});

it("已有复制会话的PDF回填等待新规则写连接，失败回滚后重开可继续且只回填一次", () => {
  db.exec(currentSchema);
  db.exec(`DROP INDEX idx_pdfs_content_hash;
    ALTER TABLE pdfs DROP COLUMN title;ALTER TABLE pdfs DROP COLUMN author;
    ALTER TABLE pdfs DROP COLUMN reading_status;ALTER TABLE pdfs DROP COLUMN pub_year;
    ALTER TABLE pdfs DROP COLUMN venue;ALTER TABLE pdfs DROP COLUMN summary;
    ALTER TABLE pdfs DROP COLUMN doi;ALTER TABLE pdfs DROP COLUMN content_hash;
    INSERT INTO pdfs(create_time,update_time,tags,is_local,file_name,page_count,last_page,last_open_time)VALUES(1,7,'[]',1,'read.pdf',10,10,5);
    INSERT INTO replica_state VALUES('main','source','epoch','old','actor',1,1,0,x'00FF',x'FF80');
    INSERT INTO replica_inbox VALUES('old-event',x'00FF80',NULL,'received',NULL);
  `);
  ensureMainSchema(db);
  expect(db.prepare("SELECT reading_status FROM pdfs").pluck().get()).toBe("unread");
  db.exec(
    "CREATE TEMP TRIGGER fail_pdf_backfill BEFORE UPDATE OF reading_status ON pdfs BEGIN SELECT RAISE(ABORT,'backfill-failure');END"
  );
  expect(() => finishMainSchemaDataMigrations(db)).toThrow("backfill-failure");
  expect(db.prepare("SELECT reading_status FROM pdfs").pluck().get()).toBe("unread");
  db.exec(`DROP TRIGGER fail_pdf_backfill;PRAGMA foreign_keys=ON;
    CREATE TEMP TABLE pdf_commit_parent(id INTEGER PRIMARY KEY);
    CREATE TEMP TABLE pdf_commit_child(id INTEGER REFERENCES pdf_commit_parent(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TEMP TRIGGER fail_pdf_commit AFTER UPDATE OF reading_status ON main.pdfs BEGIN INSERT INTO pdf_commit_child VALUES(99); END;`);
  expect(() => finishMainSchemaDataMigrations(db)).toThrow("FOREIGN KEY");
  expect(db.prepare("SELECT reading_status FROM pdfs").pluck().get()).toBe("unread");
  db.exec("DROP TRIGGER fail_pdf_commit");
  ensureMainSchema(db);
  finishMainSchemaDataMigrations(db);
  expect(db.prepare("SELECT reading_status,update_time FROM pdfs").get()).toEqual({
    reading_status: "done",
    update_time: 7,
  });
  db.exec("UPDATE pdfs SET reading_status='archived'");
  const before = db.prepare("SELECT total_changes()").pluck().get();
  finishMainSchemaDataMigrations(db);
  expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(before);
  expect(db.prepare("SELECT hex(payload) FROM replica_inbox").pluck().get()).toBe("00FF80");
});
