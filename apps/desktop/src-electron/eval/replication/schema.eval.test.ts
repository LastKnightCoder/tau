// @vitest-environment node
import { jsonValueReplicaCodec, standardReplicaCodecs } from "@tau/collaboration/replication";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { retainedReferenceCount } from "@tau/database-replication/main/retained-references";
import { prepareReplicaProfileUpgrade } from "@tau/database-replication/profile-upgrade";
import { isReplicaFieldPublished } from "@tau/database-replication/publication-queue";
import {
  decodeReplicaSchemaHistory,
  encodeReplicaSchemaHistory,
} from "@tau/database-replication/schema-history";
import { ReplicaStore, type ReplicaStoreOptions } from "@tau/database-replication/store";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import {
  auditMainReplicationCatalog,
  MainReplicationNotReady,
  requireMainReplicationPolicies,
} from "@tau/db-schema/main-replication";
import {
  canonicalJson,
  compileReplicationProfile,
  decodeReplicaEvent,
  encodeReplicaCheckpoint,
  sqlValue,
  wrapReplicaPublicationFrame,
  type ReplicaCheckpoint,
  type TablePolicy,
} from "@tau/db-schema/replication";
import mainSchema from "@tau/db-schema/schema/main.sql?raw";
import {
  audioSourceReplicationPolicy,
  videoSourceReplicationPolicy,
} from "@tau/db-schema/schema/main/10_core.replication";
import {
  entityLineageReplicationPolicy,
  lineageTargetTables,
} from "@tau/db-schema/schema/main/40_resource.replication";
import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { ReplayFields } from "../../main/modules/database-replication/replay-fields";

const digest = async (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const fresh =
  "CREATE TABLE records(id INTEGER PRIMARY KEY AUTOINCREMENT,label TEXT NOT NULL DEFAULT 'VALUE',rating REAL DEFAULT 0.5,UNIQUE(label),CHECK(rating>=0))";
const migrated =
  'CREATE TABLE "records"("rating" REAL DEFAULT (0.5), "label" TEXT DEFAULT \'VALUE\' NOT NULL, "id" INTEGER PRIMARY KEY AUTOINCREMENT, CHECK("rating">=0), UNIQUE("label"))';

it("PDF 会话谱系在首次复制后仍指向对应 PDF 和会话", async () => {
  const targets = new Set([
    "pdfs",
    ...Object.values(lineageTargetTables).filter(table => table !== null),
  ]);
  const policies: Record<string, TablePolicy> = {
    entity_lineage: entityLineageReplicationPolicy,
  };
  const schema =
    [...targets]
      .map(table => {
        const natural = table === "chat_session" || table === "plugin_entities";
        if (natural) policies[table] = { identity: "natural" };
        return `CREATE TABLE ${table}(id ${natural ? "TEXT PRIMARY KEY NOT NULL" : "INTEGER PRIMARY KEY AUTOINCREMENT"},label TEXT)`;
      })
      .join(";") +
    ";CREATE TABLE entity_lineage(id INTEGER PRIMARY KEY AUTOINCREMENT,src_kind TEXT NOT NULL,src_id TEXT NOT NULL,src_anchor TEXT,dst_kind TEXT NOT NULL,dst_id TEXT NOT NULL,relation TEXT NOT NULL,create_time INTEGER NOT NULL)";
  const driver = new ReplicaDriver(),
    receiver = new ReplicaDriver();
  let source: ReplicaStore | undefined, target: ReplicaStore | undefined;
  try {
    driver.db.exec(schema);
    receiver.db.exec(schema);
    // 旧 PDF 会话准备也会产生这种谱系，不能因类型漏声明阻断整库基线。
    driver.db.exec(
      "INSERT INTO pdfs VALUES(7,'unrelated PDF'),(42,'prepared PDF');INSERT INTO chat_session VALUES('conversation','chat session');INSERT INTO entity_lineage VALUES(1,'pdf','42',NULL,'chat-session','conversation','discussed_in',1)"
    );
    source = await ReplicaStore.open(
      driver,
      { source: "pdf-lineage", epoch: "e", actor: "source" },
      policies
    );
    target = await ReplicaStore.open(
      receiver,
      { source: "pdf-lineage", epoch: "e", actor: "receiver" },
      policies,
      source.checkpoint()
    );
    expect(
      receiver.db
        .prepare(
          "SELECT p.label AS pdf,c.label AS session FROM entity_lineage l JOIN pdfs p ON p.id=l.src_id JOIN chat_session c ON c.id=l.dst_id WHERE l.src_kind='pdf' AND l.dst_kind='chat-session'"
        )
        .get()
    ).toEqual({ pdf: "prepared PDF", session: "chat session" });
  } finally {
    if (target) target.close();
    else receiver.close();
    if (source) source.close();
    else driver.close();
  }
});

it("旧媒体发件沿原规则升级新增集合、封面和状态组，保留原包并从新字段继续捕获", async () => {
  const driver = new ReplicaDriver();
  driver.db.exec("CREATE TABLE resource_blobs(id TEXT PRIMARY KEY NOT NULL,manifest TEXT)");
  const previousPolicy: TablePolicy = {
    codecs: { meta_info: "resource-source@1", speakers: "json-object@1" },
    codecReferences: { meta_info: [{ targetTable: "resource_blobs", required: true }] },
    atomicGroups: [["transcript", "transcript_segments", "transcript_word_segments"]],
  };
  const before = {
    video_notes: previousPolicy,
    audio_note_sources: { ...previousPolicy, columnScopes: { duration_ms: "local" as const } },
  };
  for (const table of ["video_notes", "audio_note_sources"])
    driver.db
      .exec(`CREATE TABLE ${table}(id INTEGER PRIMARY KEY AUTOINCREMENT,meta_info TEXT NOT NULL,speakers TEXT DEFAULT '',transcript TEXT DEFAULT '',transcript_segments TEXT DEFAULT '',transcript_word_segments TEXT DEFAULT '',duration_ms INTEGER);
      INSERT INTO ${table}(meta_info,speakers)VALUES('{"type":"remote","url":"https://example.com/original"}','{}')`);
  const configuration = { source: "media-field-upgrade", epoch: "epoch", actor: "original" };
  let store = await ReplicaStore.open(
    driver,
    configuration,
    before,
    undefined,
    undefined,
    standardReplicaCodecs
  );
  try {
    store.write(db => db.exec("UPDATE video_notes SET transcript='unconfirmed transcript'"));
    const previous = store.profile;
    const original = () => [
      driver.db.prepare("SELECT * FROM replica_events ORDER BY id").all(),
      driver.db.prepare("SELECT * FROM replica_outbox ORDER BY rowid").all(),
      driver.db.prepare("SELECT id AS row_key,baseline FROM replica_rows ORDER BY row_key").all(),
    ];
    const preserved = original();
    store.close({ keepDatabase: true });
    for (const table of ["video_notes", "audio_note_sources"])
      driver.db.exec(`ALTER TABLE ${table} ADD COLUMN tags TEXT NOT NULL DEFAULT '[]';
        ALTER TABLE ${table} ADD COLUMN watch_status TEXT NOT NULL DEFAULT 'unwatched';
        ALTER TABLE ${table} ADD COLUMN prev_watch_status TEXT NOT NULL DEFAULT 'watching';
        ALTER TABLE ${table} ADD COLUMN auto_complete_suppressed INTEGER NOT NULL DEFAULT 0`);
    driver.db.exec("ALTER TABLE video_notes ADD COLUMN cover_path TEXT NOT NULL DEFAULT ''");
    store = await ReplicaStore.open(
      driver,
      configuration,
      {
        video_notes: videoSourceReplicationPolicy,
        audio_note_sources: audioSourceReplicationPolicy,
      },
      undefined,
      undefined,
      standardReplicaCodecs,
      { initialization: "resume", previousProfiles: [previous] }
    );
    expect(original()).toEqual(preserved);
    expect(
      driver.db
        .prepare(
          "SELECT transcript,tags,watch_status,prev_watch_status,auto_complete_suppressed,cover_path FROM video_notes"
        )
        .get()
    ).toEqual({
      transcript: "unconfirmed transcript",
      tags: "[]",
      watch_status: "unwatched",
      prev_watch_status: "watching",
      auto_complete_suppressed: 0n,
      cover_path: "",
    });
    const frames = store.frames().length;
    store.write(db =>
      db.exec(
        "UPDATE video_notes SET tags='[\"new tag\"]',watch_status='archived',prev_watch_status='unwatched'"
      )
    );
    expect(store.frames().length).toBe(frames + 1);
    expect(
      driver.db.prepare("SELECT tags,watch_status,prev_watch_status FROM video_notes").get()
    ).toEqual({ tags: '["new tag"]', watch_status: "archived", prev_watch_status: "unwatched" });
    store.reconcile();
  } finally {
    store.close();
  }
});

it.each(["node", "wasm"] as const)(
  "%s旧规则升级保全未修改基线的新增字段与原发件，尾部未捕获写入仍拒绝覆盖",
  async backend => {
    const runtime = backend === "wasm" ? await WasmReplicaRuntime.create() : undefined;
    const driver = runtime?.open() ?? new ReplicaDriver();
    driver.db.exec(
      "CREATE TABLE records(id INTEGER PRIMARY KEY AUTOINCREMENT,label TEXT NOT NULL UNIQUE,payload BLOB,ratio REAL);WITH RECURSIVE n(i) AS(SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<200) INSERT INTO records SELECT i,'original-'||i,CAST(i AS BLOB),i/2.0 FROM n"
    );
    const configuration = { source: "paged-upgrade", epoch: "epoch", actor: "original" };
    let store: ReplicaStore | undefined;
    try {
      store = await ReplicaStore.open(driver, configuration);
      store.write(db => db.exec("UPDATE records SET label='unconfirmed-edit' WHERE id=1"));
      const previous = store.profile;
      const originalFrames = store.frames();
      const originalBaseline = driver.db
        .prepare("SELECT id AS row_key,baseline FROM replica_rows ORDER BY row_key")
        .all();
      const originalValues = driver.db
        .prepare("SELECT id,label,payload,ratio FROM records ORDER BY id")
        .all();
      store.close({ keepDatabase: true });
      driver.db.exec("ALTER TABLE records ADD COLUMN rank INTEGER NOT NULL DEFAULT 7");
      const cache = () =>
        driver.db
          .prepare("SELECT id AS row_key,materialized FROM replica_rows ORDER BY row_key")
          .all();
      const originalCache = cache();
      const isolated = runtime ? { upgradeOnly: true, yieldUpgrade: async () => undefined } : {};
      driver.db.exec(
        "CREATE TEMP TRIGGER reject_paged_upgrade BEFORE UPDATE OF profile_hash ON replica_state BEGIN SELECT RAISE(ABORT,'paged-upgrade-fault');END"
      );
      await expect(
        ReplicaStore.open(
          driver,
          configuration,
          {},
          undefined,
          undefined,
          {},
          {
            initialization: "resume",
            previousProfiles: [previous],
            ...isolated,
          }
        )
      ).rejects.toThrow("paged-upgrade-fault");
      expect(cache()).toEqual(originalCache);
      expect(driver.db.prepare("SELECT profile_hash FROM replica_state").pluck().get()).toBe(
        previous.hash
      );
      expect(
        driver.db.prepare("SELECT id AS row_key,baseline FROM replica_rows ORDER BY row_key").all()
      ).toEqual(originalBaseline);
      driver.db.exec("DROP TRIGGER reject_paged_upgrade");
      // 手机上曾在整个大库核验期间只显示同一个阶段，进度须能对账原始行数和事件数。
      const progress: import("@tau/database-replication/progress").ReplicaSyncProgress[] = [];
      let day = "2026-12-21";
      store = await ReplicaStore.open(
        driver,
        configuration,
        {},
        undefined,
        undefined,
        {},
        {
          initialization: "resume",
          previousProfiles: [previous],
          ...isolated,
          verificationScope: () => day,
          yieldUpgrade: runtime
            ? async () => {
                day = "2026-12-22";
              }
            : undefined,
          onUpgradeProgress: value => progress.push(value),
        }
      );
      expect(
        driver.db.prepare("SELECT id,label,payload,ratio FROM records ORDER BY id").all()
      ).toEqual(originalValues);
      expect(
        driver.db.prepare("SELECT id AS row_key,baseline FROM replica_rows ORDER BY row_key").all()
      ).toEqual(originalBaseline);
      for (const [stage, total] of [
        ["verifying-facts", originalValues.length],
        ["scanning", originalFrames.length],
        ["applying", originalFrames.length],
        ["writing-changes", originalValues.length],
      ] as const) {
        const samples = progress.filter(item => item.stage === stage);
        expect(samples[0]).toMatchObject({ completed: 0, total });
        expect(samples.at(-1)).toMatchObject({ completed: total, total });
        if (total > 1)
          expect(
            samples.some(
              ({ completed }) => completed !== undefined && completed > 0 && completed < total
            )
          ).toBe(true);
      }
      const rank = store.profile.tables
        .find(table => table.name === "records")
        ?.fields.find(field => field.columns.includes("rank"));
      if (!rank) throw new Error("upgraded rank field missing");
      for (const row of store.logicalRows())
        expect(row.fields[rank.id].value).toEqual({ kind: "values", values: [sqlValue(7n)] });
      expect(store.frames()).toEqual(originalFrames);
      if (runtime) {
        // 暂停跨日时旧核验结果不能直接写回，新范围要从头核对。
        const verified = progress.filter(item => item.stage === "verifying-facts");
        expect(verified.some((item, i) => i > 0 && item.completed === 0)).toBe(true);
      }
      const current = store.profile.hash;
      store.close({ keepDatabase: true });
      store = await ReplicaStore.open(
        driver,
        configuration,
        {},
        undefined,
        undefined,
        {},
        {
          initialization: "resume",
          previousProfiles: [previous],
        }
      );
      store.reconcile();
      expect(store.profile.hash).toBe(current);
      driver.db.exec("UPDATE records SET label='unmanaged-tail' WHERE id=200");
      expect(() => store?.reconcile()).toThrow("检测到未进入复制事务的写入");
      expect(driver.db.prepare("SELECT label FROM records WHERE id=200").pluck().get()).toBe(
        "unmanaged-tail"
      );
      expect(store.frames()).toEqual(originalFrames);
    } finally {
      store?.close();
      if (driver.db.open) driver.close();
    }
  }
);

it("升级让出线程时已核验数据发生变化，拒绝旧结果并保留原登记和待发事件", async () => {
  const driver = new ReplicaDriver();
  const configuration = { source: "resume-upgrade", epoch: "epoch", actor: "original" };
  try {
    driver.db.exec(
      "CREATE TABLE facts(id INTEGER PRIMARY KEY AUTOINCREMENT,label TEXT);INSERT INTO facts VALUES(1,'first')"
    );
    const store = await ReplicaStore.open(driver, configuration);
    store.write(db => db.exec("UPDATE facts SET label='pending' WHERE id=1"));
    const previous = store.profile;
    store.close({ keepDatabase: true });
    const saved = () => ({
      state: driver.db.prepare("SELECT profile_hash,checkpoint,revision FROM replica_state").get(),
      pending: driver.db
        .prepare("SELECT id,payload FROM replica_events JOIN replica_outbox ON id=event_id")
        .all(),
      rows: driver.db.prepare("SELECT baseline,materialized FROM replica_rows ORDER BY id").all(),
    });
    const original = saved();
    expect(original.pending.length).toBeGreaterThan(0);
    driver.db.exec("ALTER TABLE facts ADD COLUMN rank INTEGER");
    await expect(
      ReplicaStore.open(
        driver,
        configuration,
        {},
        undefined,
        undefined,
        {},
        {
          initialization: "resume",
          upgradeOnly: true,
          previousProfiles: [previous],
          async yieldUpgrade() {
            driver.db.exec("UPDATE facts SET label='newer' WHERE id=1");
          },
        }
      )
    ).rejects.toThrow("REPLICA_UPGRADE_STALE");
    expect(saved()).toEqual(original);
    expect(driver.db.prepare("SELECT label FROM facts WHERE id=1").pluck().get()).toBe("newer");
  } finally {
    if (driver.db.open) driver.close();
  }
});

it("只有类型明确声明网络值兼容时才升级旧编码，原检查点与未发事件值不变且原子组变化仍拒绝", async () => {
  const db = new Database(":memory:");
  db.exec(
    "CREATE TABLE records(id INTEGER PRIMARY KEY AUTOINCREMENT,payload TEXT,label TEXT);INSERT INTO records VALUES(1,'{\"n\":1}','kept')"
  );
  const register = jsonValueReplicaCodec(),
    codecs = {
      "retained@1": register,
      "retained@2": { ...register, wireCompatibleWith: ["retained@1"] },
    };
  const before = { records: { codecs: { payload: "retained@1" } } },
    after = { records: { codecs: { payload: "retained@2" } } };
  const store = await ReplicaStore.open(
    new ReplicaDriver({}, db),
    { source: "codec-upgrade", actor: "source", epoch: "epoch" },
    before,
    undefined,
    undefined,
    codecs
  );
  try {
    store.write(connection => connection.exec("UPDATE records SET payload='{\"n\":2}'"));
    const checkpoint = store.checkpoint(),
      catalog = readReplicationCatalog(db),
      profile = await compileReplicationProfile(catalog, after, digest);
    expect(() =>
      prepareReplicaProfileUpgrade(store.driver, store.profile, profile, {
        ...codecs,
        "retained@2": register,
      })
    ).toThrow("REPLICA_PROFILE_MIGRATION_REQUIRED");
    const upgrade = prepareReplicaProfileUpgrade(store.driver, store.profile, profile, codecs);
    expect(upgrade.checkpoint(encodeReplicaCheckpoint(checkpoint)).rows).toEqual(checkpoint.rows);
    const events = db
      .prepare("SELECT payload FROM replica_events ORDER BY rowid")
      .pluck()
      .all() as Uint8Array[];
    expect(events.length).toBeGreaterThan(0);
    for (const bytes of events) {
      const limits = { maxBytes: 1024 * 1024, maxMutations: 1000, maxDependencies: 1000 };
      expect(upgrade.event(bytes, limits).mutations).toEqual(
        decodeReplicaEvent(bytes, store.profile, limits).mutations
      );
    }
    const changed = await compileReplicationProfile(
      catalog,
      { records: { ...after.records, atomicGroups: [["payload", "label"]] } },
      digest
    );
    expect(() =>
      prepareReplicaProfileUpgrade(store.driver, store.profile, changed, codecs)
    ).toThrow("REPLICA_PROFILE_MIGRATION_REQUIRED");
  } finally {
    store.close();
  }
});

it("弱引用增加未知来源保留规则时原队列无损升级，改绑已知目标和退回严格规则仍拒绝", async () => {
  const driver = new ReplicaDriver({});
  driver.db.exec(
    "CREATE TABLE owners(id INTEGER PRIMARY KEY AUTOINCREMENT,label TEXT);CREATE TABLE records(id INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT,target_id INTEGER);INSERT INTO owners VALUES(42,'original');INSERT INTO records VALUES(1,'owner',42)"
  );
  const reference = {
    columns: ["target_id"],
    targetTable: "owners",
    targetColumns: ["id"],
    discriminator: "kind",
    variants: { owner: "owners" },
    required: false,
  };
  const before = { records: { references: [reference] } };
  const after = { records: { references: [{ ...reference, unknownVariant: "literal" as const }] } };
  const configuration = { source: "weak-source-upgrade", epoch: "epoch", actor: "a" };
  let store = await ReplicaStore.open(driver, configuration, before);
  try {
    store.write(db => db.exec("INSERT INTO records(kind,target_id)VALUES('owner',42)"));
    const previous = store.profile,
      checkpoint = store.checkpoint();
    const original = {
      events: driver.db.prepare("SELECT * FROM replica_events ORDER BY id").all(),
      outbox: driver.db.prepare("SELECT * FROM replica_outbox ORDER BY rowid").all(),
    };
    const next = await compileReplicationProfile(readReplicationCatalog(driver.db), after, digest);
    const upgrade = prepareReplicaProfileUpgrade(driver, previous, next);
    expect(upgrade.checkpoint(encodeReplicaCheckpoint(checkpoint)).rows).toEqual(checkpoint.rows);
    for (const bytes of store.frames())
      expect(upgrade.event(bytes, store.limits).mutations).toEqual(
        decodeReplicaEvent(bytes, previous, store.limits).mutations
      );
    const rebound = await compileReplicationProfile(
      readReplicationCatalog(driver.db),
      {
        records: {
          references: [
            {
              ...after.records.references[0],
              targetTable: "records",
              variants: { owner: "records" },
            },
          ],
        },
      },
      digest
    );
    expect(() => prepareReplicaProfileUpgrade(driver, previous, rebound)).toThrow(
      "REPLICA_PROFILE_MIGRATION_REQUIRED"
    );
    store.close({ keepDatabase: true });
    store = await ReplicaStore.open(driver, configuration, after, undefined, undefined, undefined, {
      initialization: "resume",
      previousProfiles: [previous],
    });
    expect(driver.db.prepare("SELECT * FROM replica_events ORDER BY id").all()).toEqual(
      original.events
    );
    expect(driver.db.prepare("SELECT * FROM replica_outbox ORDER BY rowid").all()).toEqual(
      original.outbox
    );
    store.write(db => db.exec("INSERT INTO records(kind,target_id)VALUES('retired.origin',42)"));
    expect(
      driver.db.prepare("SELECT target_id FROM records WHERE kind='retired.origin'").pluck().get()
    ).toBe(42n);
    expect(() => prepareReplicaProfileUpgrade(driver, store.profile, previous)).toThrow(
      "REPLICA_PROFILE_MIGRATION_REQUIRED"
    );
  } finally {
    store.close();
  }
});

it("JSON 增加可选引用路径时保全旧队列，旧裸编号不能被猜成本机目标", async () => {
  for (const unsafe of [false, true]) {
    const driver = new ReplicaDriver({});
    driver.db.exec(
      "CREATE TABLE owners(id INTEGER PRIMARY KEY AUTOINCREMENT,label TEXT);CREATE TABLE records(id INTEGER PRIMARY KEY AUTOINCREMENT,payload TEXT);INSERT INTO owners VALUES(42,'owner');INSERT INTO records VALUES(1,'{\"owner\":42}')"
    );
    if (unsafe) driver.db.exec('UPDATE records SET payload=\'{"owner":42,"attachment":42}\'');
    const reference = { path: ["owner"], targetTable: "owners", required: false };
    const before = { records: { jsonReferences: { payload: [reference] } } },
      after = {
        records: {
          jsonReferences: {
            payload: [reference, { ...reference, path: ["attachment"] }],
          },
        },
      },
      configuration = { source: "json-path-upgrade", epoch: "epoch", actor: "a" };
    let store = await ReplicaStore.open(driver, configuration, before);
    try {
      store.write(db =>
        db
          .prepare("UPDATE records SET payload=?")
          .run(JSON.stringify({ owner: 42, label: "kept", ...(unsafe ? { attachment: 42 } : {}) }))
      );
      const previous = store.profile,
        checkpoint = store.checkpoint(),
        original = {
          events: driver.db.prepare("SELECT * FROM replica_events ORDER BY id").all(),
          outbox: driver.db.prepare("SELECT * FROM replica_outbox ORDER BY rowid").all(),
          rows: driver.db.prepare("SELECT * FROM records").all(),
        },
        next = await compileReplicationProfile(readReplicationCatalog(driver.db), after, digest),
        upgrade = prepareReplicaProfileUpgrade(driver, previous, next);
      const convert = () => upgrade.checkpoint(encodeReplicaCheckpoint(checkpoint));
      if (unsafe) {
        expect(convert).toThrow("复制对象无效");
        for (const bytes of store.frames())
          expect(() => upgrade.event(bytes, store.limits)).toThrow("复制对象无效");
      } else {
        expect(convert().rows).toEqual(checkpoint.rows);
        for (const bytes of store.frames())
          expect(upgrade.event(bytes, store.limits).mutations).toEqual(
            decodeReplicaEvent(bytes, previous, store.limits).mutations
          );
        store.close({ keepDatabase: true });
        store = await ReplicaStore.open(
          driver,
          configuration,
          after,
          undefined,
          undefined,
          undefined,
          {
            initialization: "resume",
            previousProfiles: [previous],
          }
        );
      }
      expect(driver.db.prepare("SELECT * FROM records").all()).toEqual(original.rows);
      expect(driver.db.prepare("SELECT * FROM replica_events ORDER BY id").all()).toEqual(
        original.events
      );
      expect(driver.db.prepare("SELECT * FROM replica_outbox ORDER BY rowid").all()).toEqual(
        original.outbox
      );
    } finally {
      store.close();
    }
  }
});

it("普通新表通过持有引用声明参与计数，移动与回滚遵循实际行关系且声明进入结构指纹", async () => {
  const db = new Database(":memory:");
  db.exec(
    "CREATE TABLE bodies(id INTEGER PRIMARY KEY AUTOINCREMENT);CREATE TABLE future_feature(id INTEGER PRIMARY KEY AUTOINCREMENT,body INTEGER REFERENCES bodies(id));CREATE TABLE lookups(id INTEGER PRIMARY KEY AUTOINCREMENT,body INTEGER REFERENCES bodies(id));INSERT INTO bodies VALUES(1),(2);INSERT INTO future_feature(body)VALUES(1),(1),(2);INSERT INTO lookups(body)VALUES(1)"
  );
  try {
    const catalog = readReplicationCatalog(db);
    const plain = await compileReplicationProfile(catalog, {}, digest);
    const profile = await compileReplicationProfile(
      catalog,
      {
        future_feature: {
          references: [
            { columns: ["body"], targetTable: "bodies", targetColumns: ["id"], retains: true },
          ],
        },
      },
      digest
    );
    expect(profile.hash).not.toBe(plain.hash);
    const count = retainedReferenceCount(db, profile, "bodies");
    expect([count(1), count(2)]).toEqual([2, 1]);
    expect(() =>
      db.transaction(() => {
        db.exec("UPDATE future_feature SET body=2 WHERE id=1");
        expect([count(1), count(2)]).toEqual([1, 2]);
        throw new Error("rollback-owner-move");
      })()
    ).toThrow("rollback-owner-move");
    expect([count(1), count(2)]).toEqual([2, 1]);
    db.exec("UPDATE future_feature SET body=2 WHERE id=1;DELETE FROM future_feature WHERE id=2");
    expect([count(1), count(2)]).toEqual([0, 2]);
    await expect(
      compileReplicationProfile(
        catalog,
        {
          future_feature: {
            columnScopes: { body: "local" },
            references: [
              { columns: ["body"], targetTable: "bodies", targetColumns: ["id"], retains: true },
            ],
          },
        },
        digest
      )
    ).rejects.toThrow("持有引用不能只在本机");
  } finally {
    db.close();
  }
});

it("新增但未分类的主库表明确阻止启用，不把部分资料声明当作全部覆盖", () => {
  const database = new Database(":memory:");
  try {
    database.exec(mainSchema);
    const catalog = readReplicationCatalog(database),
      baseline = auditMainReplicationCatalog(catalog);
    expect(catalog.length).toBeGreaterThan(0);
    expect(baseline.classified).toBeGreaterThan(0);
    expect(baseline.total).toBe(catalog.length);
    expect(requireMainReplicationPolicies(catalog)).toEqual(baseline.policies);
    database.exec(
      "CREATE TABLE unreviewed_probe(id INTEGER PRIMARY KEY AUTOINCREMENT,payload TEXT)"
    );
    const current = readReplicationCatalog(database),
      audit = auditMainReplicationCatalog(current);
    expect(
      audit.issues.some(
        issue => issue.table === "unreviewed_probe" && issue.code === "unclassified"
      )
    ).toBe(true);
    let failure: unknown;
    try {
      requireMainReplicationPolicies(current);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(MainReplicationNotReady);
    if (!(failure instanceof MainReplicationNotReady)) throw new Error("readiness error missing");
    expect(failure.issues).toEqual(audit.issues);
  } finally {
    database.close();
  }
});

it("声明对应的实际表消失或扫描为空时不能默默通过", () => {
  const database = new Database(":memory:");
  try {
    database.exec(mainSchema);
    const catalog = readReplicationCatalog(database),
      audit = auditMainReplicationCatalog(catalog);
    const removed = Object.keys(audit.policies)[0];
    if (!removed) throw new Error("declaration scan empty");
    const without = auditMainReplicationCatalog(catalog.filter(table => table.name !== removed));
    expect(
      without.issues.some(issue => issue.table === removed && issue.code === "missing-table")
    ).toBe(true);
    expect(() => auditMainReplicationCatalog([])).toThrow();
  } finally {
    database.close();
  }
});
async function profile(sql: string) {
  const database = new Database(":memory:");
  try {
    database.exec(sql);
    return await compileReplicationProfile(readReplicationCatalog(database), {}, digest);
  } finally {
    database.close();
  }
}

it("唯一关系声明参与指纹，重复列、未知列和本机列拒绝准入", async () => {
  const database = new Database(":memory:");
  database.exec("CREATE TABLE records(id INTEGER PRIMARY KEY AUTOINCREMENT,a TEXT,b TEXT)");
  try {
    const catalog = readReplicationCatalog(database),
      base = await compileReplicationProfile(catalog, {}, digest);
    const unique = await compileReplicationProfile(
      catalog,
      { records: { unique: [["a", "b"]] } },
      digest
    );
    expect(unique.hash).not.toBe(base.hash);
    expect(
      (await compileReplicationProfile(catalog, { records: { unique: [["b", "a"]] } }, digest)).hash
    ).toBe(unique.hash);
    for (const columns of [[], ["a", "a"], ["missing"]])
      await expect(
        compileReplicationProfile(catalog, { records: { unique: [columns] } }, digest)
      ).rejects.toThrow("唯一约束");
    await expect(
      compileReplicationProfile(
        catalog,
        { records: { unique: [["a"]], columnScopes: { a: "local" } } },
        digest
      )
    ).rejects.toThrow("唯一约束");
  } finally {
    database.close();
  }
});

it("迁移产生的引号、列顺序和约束书写顺序不阻止同结构资料加入，物理列顺序仍正确", async () => {
  const leftDriver = new ReplicaDriver({}),
    rightDriver = new ReplicaDriver({});
  leftDriver.db.exec(migrated);
  rightDriver.db.exec(fresh);
  leftDriver.db.prepare("INSERT INTO records(label,rating)VALUES('已有数据',1.25)").run();
  const configuration = { source: "same-source", epoch: "same-epoch" };
  const left = await ReplicaStore.open(leftDriver, { ...configuration, actor: "left" });
  let right: ReplicaStore | undefined;
  try {
    right = await ReplicaStore.open(
      rightDriver,
      { ...configuration, actor: "right" },
      {},
      left.checkpointSource()
    );
    expect(right.profile.hash).toBe(left.profile.hash);
    expect(rightDriver.db.prepare("SELECT label,rating FROM records").all()).toEqual([
      { label: "已有数据", rating: 1.25 },
    ]);
    left.write(database => database.prepare("UPDATE records SET rating=2.5").run());
    for (const frame of left.frames()) await right.receive(frame);
    right.reconcile();
    expect(rightDriver.db.prepare("SELECT rating FROM records").pluck().get()).toBe(2.5);
  } finally {
    left.close();
    if (right) right.close();
    else rightDriver.close();
  }
});

it.each([
  ["CHECK 边界", fresh.replace("rating>=0", "rating>=1")],
  ["默认值", fresh.replace("DEFAULT 0.5", "DEFAULT 0.75")],
  ["字符串大小写", fresh.replace("'VALUE'", "'value'")],
  ["唯一约束", fresh.replace(",UNIQUE(label)", "")],
  ["CHECK 内的 NULL 条件", fresh.replace("CHECK(rating>=0)", "CHECK(label IS NOT NULL)")],
])("真实的%s变化必须改变复制指纹", async (_name, changed) => {
  expect((await profile(changed)).hash).not.toBe((await profile(fresh)).hash);
});

it("catalog 使用普通数字或大整数读取时得到相同约束，依附实体的整数主键按非空自然键准入", async () => {
  const database = new Database(":memory:");
  try {
    database.exec(
      "CREATE TABLE parent(id INTEGER PRIMARY KEY AUTOINCREMENT); CREATE TABLE child(parent_id INTEGER PRIMARY KEY REFERENCES parent(id),value TEXT)"
    );
    const regular = readReplicationCatalog(database);
    database.defaultSafeIntegers();
    const precise = readReplicationCatalog(database);
    const policy = { child: { identity: "natural" as const } };
    const explicit = await compileReplicationProfile(regular, policy, digest);
    expect((await compileReplicationProfile(regular, {}, digest)).hash).toBe(explicit.hash);
    expect((await compileReplicationProfile(precise, {}, digest)).hash).toBe(explicit.hash);
    database.exec("CREATE TABLE independent(id INTEGER PRIMARY KEY,label TEXT)");
    await expect(
      compileReplicationProfile(readReplicationCatalog(database), {}, digest)
    ).rejects.toThrow("复制分配器未声明: independent");
  } finally {
    database.close();
  }
});

it("异步摘要期间调用方修改声明不会改写已编译profile的原定义", async () => {
  const db = new Database(":memory:");
  db.exec(fresh);
  try {
    const policies: Record<string, TablePolicy> = { records: {} };
    const profile = await compileReplicationProfile(
      readReplicationCatalog(db),
      policies,
      async bytes => {
        policies.records = { scope: "local" };
        return digest(bytes);
      }
    );
    if (!profile.definition) throw new Error("编译缺少原定义");
    const recovered = await compileReplicationProfile(
      profile.definition.catalog,
      profile.definition.policies,
      digest
    );
    expect(recovered.hash).toBe(profile.hash);
  } finally {
    db.close();
  }
});

it("原库升级保留原事件与队列，语句或COMMIT失败回滚，旧端离线修改升级后与新端无损合并并重开", async () => {
  const sql =
    "CREATE TABLE records(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL,visits INTEGER NOT NULL DEFAULT 0,parent INTEGER REFERENCES records(id))";
  const nextSql = sql.replace(
    /\)$/,
    ",note TEXT NOT NULL DEFAULT 'fresh',score INTEGER NOT NULL DEFAULT '42')"
  );
  const policies = { records: { codecs: { visits: "counter@1" } } };
  const nextPolicies = { records: { codecs: { visits: "counter@1", score: "counter@1" } } };
  const configuration = { source: "upgrade-events", epoch: "epoch" };
  const directory = resolve("../../output/replica-business/profile-inplace", randomUUID());
  mkdirSync(directory, { recursive: true });
  const stores: ReplicaStore[] = [];
  const open = async (
    schema: string,
    actor: string,
    checkpoint?: ReplicaCheckpoint,
    rules: Record<string, TablePolicy> = policies
  ) => {
    const driver = new ReplicaDriver({}, join(directory, `${actor}.db`));
    driver.db.exec(schema);
    if (!checkpoint)
      driver.db.exec(
        "INSERT INTO records(title,visits,parent)VALUES('seed',10,NULL),('deleted',0,1)"
      );
    const store = await ReplicaStore.open(
      driver,
      { ...configuration, actor },
      rules,
      checkpoint,
      undefined,
      standardReplicaCodecs
    );
    stores.push(store);
    return store;
  };
  try {
    const oldA = await open(sql, "a");
    const checkpoint = oldA.checkpoint();
    const oldB = await open(sql, "b", checkpoint);
    oldA.write(db => db.exec("UPDATE records SET visits=visits+3 WHERE parent IS NULL"));
    const oldProfile = oldA.profile;
    const next = await profileWithPolicies(nextSql, nextPolicies);
    const upgrade = prepareReplicaProfileUpgrade(
      oldA.driver,
      oldProfile,
      next,
      standardReplicaCodecs
    );
    const baseline = Buffer.from(encodeReplicaCheckpoint(checkpoint));
    const originals = (store: ReplicaStore) => ({
      checkpoint: store.driver.db
        .prepare("SELECT checkpoint FROM replica_state WHERE id='main'")
        .pluck()
        .get(),
      baseline: store.driver.db
        .prepare(
          "SELECT id AS row_key,baseline FROM replica_rows WHERE baseline IS NOT NULL ORDER BY row_key"
        )
        .all(),
      events: store.driver.db.prepare("SELECT * FROM replica_events ORDER BY rowid").all(),
      outbox: store.driver.db.prepare("SELECT * FROM replica_outbox ORDER BY rowid").all(),
      identities: store.driver.db.prepare("SELECT * FROM replica_identity ORDER BY row_key").all(),
    });
    const rawA = originals(oldA);
    const migrateSql =
      "ALTER TABLE records ADD COLUMN note TEXT NOT NULL DEFAULT 'fresh';ALTER TABLE records ADD COLUMN score INTEGER NOT NULL DEFAULT '42'";
    const resume = (
      driver: ReplicaStore["driver"],
      actor: string,
      previousProfiles = [oldProfile]
    ) =>
      ReplicaStore.open(
        driver,
        { ...configuration, actor },
        nextPolicies,
        undefined,
        undefined,
        standardReplicaCodecs,
        { initialization: "resume", previousProfiles }
      );
    oldA.close({ keepDatabase: true });
    oldA.driver.db.exec(migrateSql);
    let a = await resume(oldA.driver, "a");
    stores.push(a);
    expect(originals(a)).toEqual(rawA);
    a.write(db =>
      db.exec("UPDATE records SET note='upgraded',visits=visits+5 WHERE parent IS NULL")
    );

    oldB.write(db =>
      db.exec(
        "UPDATE records SET title='offline',visits=visits+4 WHERE parent IS NULL;INSERT INTO records(title,visits,parent)SELECT 'offline-child',2,id FROM records WHERE parent IS NULL;DELETE FROM records WHERE title='deleted'"
      )
    );
    const raw = oldB.frames().map(frame => Buffer.from(frame));
    const created = raw
      .map(bytes => decodeReplicaEvent(bytes, oldProfile, oldB.limits))
      .find(event => event.mutations.some(mutation => mutation.kind === "create"));
    if (!created) throw new Error("旧队列没有实际创建事件");
    const queueBefore = oldB.driver.db.prepare("SELECT * FROM replica_outbox ORDER BY rowid").all();
    expect(queueBefore.length).toBeGreaterThan(0);
    const rawB = originals(oldB);
    oldB.close({ keepDatabase: true });
    oldB.driver.db.exec(migrateSql);
    const metadata = () =>
      Object.fromEntries(
        [
          "replica_state",
          "replica_rows",
          "replica_identity",
          "replica_events",
          "replica_outbox",
          "replica_inbox",
          "replica_applications",
        ].map(table => [
          table,
          oldB.driver.db
            .prepare(
              `SELECT * FROM ${table} ORDER BY ${
                table === "replica_identity" ? "row_key" : table === "replica_rows" ? "id" : "rowid"
              }`
            )
            .all(),
        ])
      );
    const beforeUpgrade = metadata();
    await expect(resume(oldB.driver, "b", [])).rejects.toThrow("复制身份或结构不匹配");
    expect(metadata()).toEqual(beforeUpgrade);
    oldB.driver.db.exec(
      "CREATE TEMP TRIGGER fail_upgrade BEFORE UPDATE OF profile_hash ON replica_state WHEN NEW.profile_hash IS NOT OLD.profile_hash BEGIN SELECT RAISE(ABORT,'profile upgrade fault');END"
    );
    await expect(resume(oldB.driver, "b")).rejects.toThrow("profile upgrade fault");
    expect(metadata()).toEqual(beforeUpgrade);
    oldB.driver.db.exec(
      "DROP TRIGGER fail_upgrade;CREATE TEMP TABLE upgrade_parent(id INTEGER PRIMARY KEY);CREATE TEMP TABLE upgrade_child(id INTEGER REFERENCES upgrade_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER fail_upgrade_commit AFTER UPDATE OF profile_hash ON replica_state WHEN NEW.profile_hash IS NOT OLD.profile_hash BEGIN INSERT INTO upgrade_child VALUES(99);END"
    );
    await expect(resume(oldB.driver, "b")).rejects.toThrow("FOREIGN KEY constraint failed");
    expect(metadata()).toEqual(beforeUpgrade);
    oldB.driver.db.exec(
      "DROP TRIGGER fail_upgrade_commit;DROP TABLE upgrade_child;DROP TABLE upgrade_parent"
    );
    let b = await resume(oldB.driver, "b");
    stores.push(b);
    expect(originals(b)).toEqual(rawB);
    for (const bytes of raw) {
      const event = decodeReplicaEvent(bytes, oldProfile, oldB.limits);
      const converted = upgrade.event(bytes, { ...oldB.limits, maxBytes: bytes.length });
      expect(() => upgrade.event(bytes, { ...oldB.limits, maxBytes: bytes.length - 1 })).toThrow(
        "复制包超出接纳预算"
      );
      expect({ ...converted, profile: event.profile, mutations: event.mutations }).toEqual(event);
      for (const [index, mutation] of event.mutations.entries()) {
        const result = converted.mutations[index];
        expect(result?.row).toEqual(mutation.row);
        if (mutation.kind === "delete") expect(result).toEqual(mutation);
        else if (result && result.kind !== "delete")
          for (const [id, value] of Object.entries(mutation.fields))
            expect(result.fields[id]).toEqual(value);
      }
      expect(await b.receive(bytes)).toBe("known");
      const publication = wrapReplicaPublicationFrame(
        bytes,
        canonicalJson({ id: `old:${event.id}`, events: [event.id] })
      );
      expect(await b.receive(publication)).toBe("known");
    }
    b.reconcile();
    for (const frame of a.frames()) expect(await b.receive(frame)).toBe("known");
    for (const frame of b.frames()) expect(await a.receive(frame)).toBe("known");
    a.reconcile();
    b.reconcile();
    a.close();
    b.close();
    a = await resume(new ReplicaDriver({}, join(directory, "a.db")), "a");
    b = await resume(new ReplicaDriver({}, join(directory, "b.db")), "b");
    stores.push(a, b);
    a.reconcile();
    b.reconcile();
    for (const store of [a, b]) {
      expect(
        store.driver.db
          .prepare("SELECT title,visits,note,score FROM records WHERE parent IS NULL")
          .get()
      ).toEqual({ title: "offline", visits: 22n, note: "upgraded", score: 42n });
      expect(
        store.driver.db
          .prepare("SELECT title,visits,note,score FROM records WHERE parent IS NOT NULL")
          .get()
      ).toEqual({ title: "offline-child", visits: 2n, note: "fresh", score: 42n });
      expect(
        store.driver.db
          .prepare("SELECT p.title FROM records c JOIN records p ON p.id=c.parent")
          .pluck()
          .all()
      ).toEqual(["offline"]);
      expect(
        store.driver.db.prepare("SELECT title FROM records WHERE title='deleted'").all()
      ).toEqual([]);
      expect(store.outcomes().every(outcome => outcome.status === "applied")).toBe(true);
      const logical = store.logicalRows();
      expect(logical.find(row => row.ref.birth === created.id)?.fields.score?.event).toBe(
        created.id
      );
      expect(logical.find(row => row.deleted)?.fields.score?.event).toBe(checkpoint.id);
    }
    const published = (column: string) =>
      a.driver.db.transaction(() => {
        const id = a.driver.db.prepare("SELECT id FROM records WHERE parent IS NULL").pluck().get();
        if (typeof id !== "bigint") throw new Error("升级后缺少本机地址");
        return isReplicaFieldPublished(a.driver.db, a.profile, "records", [sqlValue(id)], column);
      })();
    expect(published("title")).toBe(true);
    expect(published("score")).toBe(false);
    const intermediate = a.profile;
    for (const store of [a, b]) {
      store.close({ keepDatabase: true });
      store.driver.db.exec("ALTER TABLE records ADD COLUMN extra TEXT NOT NULL DEFAULT 'second'");
    }
    a = await resume(a.driver, "a", [oldProfile, intermediate]);
    b = await resume(b.driver, "b", [oldProfile, intermediate]);
    stores.push(a, b);
    a.write(db => db.exec("UPDATE records SET extra='continued' WHERE parent IS NULL"));
    for (const frame of a.frames()) expect(await b.receive(frame)).toBe("known");
    b.reconcile();
    b.close();
    b = await resume(new ReplicaDriver({}, join(directory, "b.db")), "b", [
      oldProfile,
      intermediate,
    ]);
    stores.push(b);
    b.reconcile();
    expect(
      b.driver.db.prepare("SELECT visits,note,score,extra FROM records WHERE parent IS NULL").get()
    ).toEqual({ visits: 22n, note: "upgraded", score: 42n, extra: "continued" });
    expect(
      b.driver.db.prepare("SELECT note,score,extra FROM records WHERE parent IS NOT NULL").get()
    ).toEqual({ note: "fresh", score: 42n, extra: "second" });
    expect(b.logicalRows().find(row => row.ref.birth === created.id)?.fields.extra?.event).toBe(
      created.id
    );
    expect(Buffer.from(encodeReplicaCheckpoint(checkpoint))).toEqual(baseline);
    for (const event of rawB.events)
      expect(
        b.driver.db
          .prepare("SELECT * FROM replica_events WHERE id=?")
          .get((event as { id: string }).id)
      ).toEqual(event);
    expect(b.driver.db.prepare("SELECT * FROM replica_outbox ORDER BY rowid").all()).toEqual(
      queueBefore
    );
    const changed = await profileWithPolicies(sql, {
      records: { codecs: { visits: "max-integer@1" } },
    });
    expect(() =>
      prepareReplicaProfileUpgrade(a.driver, oldProfile, changed, standardReplicaCodecs)
    ).toThrow("REPLICA_PROFILE_MIGRATION_REQUIRED");
    const volatile = await profileWithPolicies(
      sql.replace(/\)$/, ",introduced TEXT DEFAULT CURRENT_TIMESTAMP)")
    );
    expect(() =>
      prepareReplicaProfileUpgrade(a.driver, oldProfile, volatile, standardReplicaCodecs)
    ).toThrow("非常量默认值");
    const local = await profileWithPolicies(sql, {
      records: {
        ...policies.records,
        columnScopes: { title: "local" },
        columnDefaults: { title: { kind: "text", value: "" } },
      },
    });
    expect(() =>
      prepareReplicaProfileUpgrade(a.driver, local, oldProfile, standardReplicaCodecs)
    ).toThrow("REPLICA_PROFILE_MIGRATION_REQUIRED");
    expect(
      b.driver.db.prepare("SELECT checkpoint FROM replica_state WHERE id='main'").pluck().get()
    ).toEqual(rawB.checkpoint);
  } finally {
    for (const store of stores) if (store.driver.db.open) store.close();
  }
  async function profileWithPolicies(
    schema: string,
    rules: Record<string, TablePolicy> = policies
  ) {
    const db = new Database(":memory:");
    try {
      db.exec(schema);
      return await compileReplicationProfile(readReplicationCatalog(db), rules, digest);
    } finally {
      db.close();
    }
  }
});

it("历史规则见证可独立往返，私有本机声明不发布且损坏或换绑材料被拒绝", async () => {
  const db = new Database(":memory:");
  try {
    db.exec(
      "CREATE TABLE facts(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT);CREATE INDEX facts_title ON [facts](title);CREATE TABLE device_secrets(id INTEGER PRIMARY KEY,value BLOB);INSERT INTO device_secrets VALUES(1,x'00FF80')"
    );
    const policies = { device_secrets: { scope: "local" } } as const;
    const previous = await compileReplicationProfile(readReplicationCatalog(db), policies, digest);
    const retainedDefinition = canonicalJson(previous.definition);
    db.exec("ALTER TABLE facts ADD COLUMN extra TEXT NOT NULL DEFAULT 'legacy'");
    const current = await compileReplicationProfile(readReplicationCatalog(db), policies, digest);
    const input = {
      source: "history-library",
      epoch: "history-epoch",
      steps: [
        { schemaRevision: 1, profile: previous },
        { schemaRevision: 2, profile: current },
      ],
    };
    const scope = {
      source: input.source,
      epoch: input.epoch,
      origin: { schemaRevision: 1, profile: previous.hash },
      target: { schemaRevision: 2, profile: current.hash },
    };
    const encoded = await encodeReplicaSchemaHistory(input);
    const read = decodeReplicaSchemaHistory(encoded.bytes, encoded.hash, scope);
    expect(await encodeReplicaSchemaHistory(read)).toEqual(encoded);
    expect(new TextDecoder().decode(encoded.bytes)).not.toContain("device_secrets");
    expect(canonicalJson(previous.definition)).toBe(retainedDefinition);
    expect(db.prepare("SELECT hex(value) FROM device_secrets").pluck().get()).toBe("00FF80");
    const damaged = Uint8Array.from(encoded.bytes);
    damaged[0] = 0;
    expect(() => decodeReplicaSchemaHistory(damaged, encoded.hash, scope)).toThrow(
      "REPLICA_SCHEMA_HISTORY_INVALID"
    );
    const substituted = JSON.parse(new TextDecoder().decode(encoded.bytes)) as {
      steps: { material: { tables: { fields: { id: string }[] }[] } }[];
    };
    const field = substituted.steps[0]?.material.tables[0]?.fields[0];
    if (!field) throw new Error("fixture field missing");
    field.id = "unbound-field";
    const substitutedBytes = new TextEncoder().encode(canonicalJson(substituted));
    const substitutedHash = await digest(substitutedBytes);
    expect(() => decodeReplicaSchemaHistory(substitutedBytes, substitutedHash, scope)).toThrow(
      "REPLICA_SCHEMA_HISTORY_INVALID"
    );
    for (const changed of [
      { ...scope, source: "another-library" },
      { ...scope, epoch: "another-epoch" },
      { ...scope, origin: scope.target },
      { ...scope, target: scope.origin },
    ])
      expect(() => decodeReplicaSchemaHistory(encoded.bytes, encoded.hash, changed)).toThrow(
        "REPLICA_SCHEMA_HISTORY_INVALID"
      );
    await expect(
      encodeReplicaSchemaHistory({ ...input, steps: [...input.steps].reverse() })
    ).rejects.toThrow("REPLICA_SCHEMA_HISTORY_INVALID");
  } finally {
    db.close();
  }
});

it("已确认规则路径可扩展新表引用目录，旧目标改绑和引用要求变化仍拒绝迁移", async () => {
  const db = new Database(":memory:");
  db.exec(
    `CREATE TABLE owners(id INTEGER PRIMARY KEY AUTOINCREMENT);CREATE TABLE records(id INTEGER PRIMARY KEY AUTOINCREMENT,subject TEXT,payload TEXT);INSERT INTO owners VALUES(1);INSERT INTO records VALUES(1,'{"table":"owners","target":1}','{}')`
  );
  const policies: Record<string, TablePolicy> = {
    records: {
      codecs: { payload: "json-value@1" },
      codecReferences: {
        payload: [{ targetCatalog: "single-key-facts", targetTable: "owners", required: false }],
      },
      jsonReferences: {
        subject: [
          {
            path: ["target"],
            targetTable: "owners",
            required: false,
            discriminator: "table",
            targetCatalog: "single-key-facts",
          },
        ],
      },
    },
  };
  const codecs = {
    ...standardReplicaCodecs,
    "json-value@1": { ...jsonValueReplicaCodec(), references: () => [] },
  };
  const driver = new ReplicaDriver({}, db);
  const old = await ReplicaStore.open(
    driver,
    { source: "known-catalog-upgrade", epoch: "epoch", actor: "a" },
    policies,
    undefined,
    undefined,
    codecs
  );
  old.write(database =>
    database.exec(`UPDATE records SET subject='{"table":"owners","target":1,"label":"offline"}'`)
  );
  const profile = old.profile,
    events = db.prepare("SELECT * FROM replica_events ORDER BY id").all();
  const queue = db.prepare("SELECT * FROM replica_outbox ORDER BY rowid").all();
  old.close({ keepDatabase: true });
  db.exec("CREATE TABLE future_feature(id INTEGER PRIMARY KEY AUTOINCREMENT,payload TEXT)");
  let upgraded: ReplicaStore | undefined;
  try {
    upgraded = await ReplicaStore.open(
      driver,
      { source: "known-catalog-upgrade", epoch: "epoch", actor: "a" },
      policies,
      undefined,
      undefined,
      codecs,
      { previousProfiles: [profile], initialization: "resume" }
    );
    expect(db.prepare("SELECT subject,payload FROM records").get()).toEqual({
      subject: '{"table":"owners","target":1,"label":"offline"}',
      payload: "{}",
    });
    expect(db.prepare("SELECT * FROM replica_events ORDER BY id").all()).toEqual(events);
    expect(db.prepare("SELECT * FROM replica_outbox ORDER BY rowid").all()).toEqual(queue);
    const next = upgraded.profile;
    for (const change of [
      {
        jsonReferences: {
          subject: [
            {
              path: ["target"],
              targetTable: "future_feature",
              required: false,
              discriminator: "table",
              variants: { owners: "future_feature" },
            },
          ],
        },
      },
      {
        codecReferences: {
          payload: [
            { targetTable: "owners", required: true },
            { targetTable: "future_feature", required: false },
          ],
        },
      },
    ]) {
      const incompatible = await compileReplicationProfile(
        readReplicationCatalog(db),
        { records: { ...policies.records, ...change } },
        digest
      );
      expect(() => prepareReplicaProfileUpgrade(driver, profile, incompatible, codecs)).toThrow(
        "REPLICA_PROFILE_MIGRATION_REQUIRED"
      );
    }
    expect(next.hash).not.toBe(profile.hash);
  } finally {
    if (upgraded) upgraded.close();
    else if (db.open) db.close();
  }
});

it("增列升级保留已核验的 JSON 原文，真正脱离同步的修改仍然阻止升级", async () => {
  // 历史回放会规范化 JSON 格式，直接安装这份物理差异曾导致手机升级失败。
  for (const diverged of [false, true]) {
    const driver = new ReplicaDriver();
    const db = driver.db;
    const identity = { source: "upgrade-representation", epoch: "epoch", actor: "mobile" };
    const policies = { records: { codecs: { payload: "json-value@1" } } };
    const codecs = { "json-value@1": jsonValueReplicaCodec() };
    db.exec("CREATE TABLE records(id INTEGER PRIMARY KEY AUTOINCREMENT,payload TEXT NOT NULL)");
    const original = await ReplicaStore.open(
      driver,
      identity,
      policies,
      undefined,
      undefined,
      codecs
    );
    const raw = '{ "z": 2, "a": 1 }';
    original.write(db => db.prepare("INSERT INTO records(payload) VALUES(?)").run(raw));
    const previous = original.profile;
    original.close({ keepDatabase: true });
    db.exec("ALTER TABLE records ADD COLUMN note TEXT");
    if (diverged) db.exec("UPDATE records SET payload='{}'");
    const before = db.prepare("SELECT payload FROM records").pluck().get();
    const queue = db.prepare("SELECT * FROM replica_outbox").all();
    try {
      const upgrade = ReplicaStore.open(driver, identity, policies, undefined, undefined, codecs, {
        previousProfiles: [previous],
        initialization: "resume",
      });
      if (diverged) {
        await expect(upgrade).rejects.toThrow(/未进入复制事务.*records/);
        expect(db.prepare("SELECT profile_hash FROM replica_state").pluck().get()).toBe(
          previous.hash
        );
      } else {
        const store = await upgrade;
        expect(store.profile.hash).not.toBe(previous.hash);
        expect(before).toBe(raw);
        store.close({ keepDatabase: true });
      }
      expect(db.prepare("SELECT payload FROM records").pluck().get()).toBe(before);
      expect(db.prepare("SELECT * FROM replica_outbox").all()).toEqual(queue);
    } finally {
      driver.close();
    }
  }
});

async function upgradeWithPendingInbox(
  open: (options: ReplicaStoreOptions) => Promise<ReplicaStore>
) {
  const file = join(tmpdir(), `tau-upgrade-${randomUUID()}.fields`);
  const fields = new ReplayFields(file);
  let store: ReplicaStore | undefined;
  try {
    store = await open({
      upgradeOnly: true,
      eventWindow: false,
      stageReplayFields: input => fields.stage(input),
      stageInstall: driver => fields.install(driver, file),
      onUpgradeVerified() {
        throw new Error("待收件尚未合并，升级不能签发事实回执");
      },
    });
    fields.check();
  } finally {
    store?.close({ keepDatabase: true });
    fields.close();
  }
}

it.each(["node", "wasm"] as const)(
  "%s 移动升级保留已收到但尚未应用的事件，正式重开后才写入业务行",
  async backend => {
    // Android 在切换规则后又跑了普通接收，把尚未落库的创建和修改一起装入了升级包。
    const runtime = backend === "wasm" ? await WasmReplicaRuntime.create() : undefined;
    const sender = new ReplicaDriver();
    const target = runtime?.open() ?? new ReplicaDriver();
    const sql = "CREATE TABLE cards(id INTEGER PRIMARY KEY AUTOINCREMENT,label TEXT NOT NULL)";
    sender.db.exec(sql + ";INSERT INTO cards(label) VALUES('original')");
    target.db.exec(sql);
    const identity = { source: "upgrade-inbox", epoch: "epoch", actor: "phone" };
    const source = await ReplicaStore.open(sender, { ...identity, actor: "desktop" });
    const phone = await ReplicaStore.open(target, identity, {}, source.checkpoint());
    try {
      const previous = phone.profile;
      source.write(db =>
        db.exec(
          "UPDATE cards SET label='changed' WHERE id=1;INSERT INTO cards(label) VALUES('incoming')"
        )
      );
      for (const bytes of source.frames()) expect(await phone.receive(bytes)).toBe("known");
      const rows = () => target.db.prepare("SELECT label FROM cards ORDER BY id").pluck().all();
      const packets = () =>
        target.db
          .prepare("SELECT id,hex(payload) AS payload FROM replica_events ORDER BY id")
          .all();
      const original = packets();
      expect(original.length).toBeGreaterThan(0);
      expect(rows()).toEqual(["original"]);
      phone.close({ keepDatabase: true });
      target.db.exec("ALTER TABLE cards ADD COLUMN note TEXT");
      const options = { initialization: "resume" as const, previousProfiles: [previous] };
      const pending = () =>
        target.db
          .prepare("SELECT event_id FROM replica_inbox WHERE status='received' ORDER BY event_id")
          .pluck()
          .all();
      const queued = pending();
      expect(queued.length).toBeGreaterThan(0);
      target.startDelta(["cards", "replica_rows", "replica_state", "replica_applications"]);
      await upgradeWithPendingInbox(upgrade =>
        ReplicaStore.open(
          target,
          identity,
          {},
          undefined,
          undefined,
          {},
          { ...options, ...upgrade }
        )
      );
      const changes = target.inspect(target.takeDelta());
      target.stopDelta();
      expect(changes.map(change => change.table)).not.toContain("cards");
      expect(changes.map(change => change.table)).not.toContain("replica_applications");
      expect(pending()).toEqual(queued);
      expect(
        changes.some(change => change.table === "replica_rows" && change.operation === "insert")
      ).toBe(false);
      expect(rows()).toEqual(["original"]);
      expect(packets()).toEqual(original);
      const reopened = await ReplicaStore.open(
        target,
        identity,
        {},
        undefined,
        undefined,
        {},
        options
      );
      reopened.reconcile();
      expect(rows()).toEqual(["changed", "incoming"]);
      expect(packets()).toEqual(original);
      expect(pending()).toEqual([]);
      reopened.close({ keepDatabase: true });
    } finally {
      source.close();
      target.close();
    }
  }
);

it.each(["node", "wasm"] as const)(
  "%s 移动升级解包未知列时，独立待收事件及其回执留给正式接收",
  async backend => {
    const runtime = backend === "wasm" ? await WasmReplicaRuntime.create() : undefined;
    const sender = new ReplicaDriver();
    const target = runtime?.open() ?? new ReplicaDriver();
    const sql =
      "CREATE TABLE cards(id INTEGER PRIMARY KEY AUTOINCREMENT,label TEXT NOT NULL);CREATE TABLE notes(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL,payload TEXT NOT NULL)";
    const addition = "ALTER TABLE notes ADD COLUMN extra TEXT";
    const identity = { source: "mixed-upgrade", epoch: "epoch", actor: "desktop" };
    const phone = { ...identity, actor: "phone" };
    const options = { protocolEpoch: 1 };
    const policies = { notes: { codecs: { payload: "json-value@1" } }, cards: {} };
    const codecs = { "json-value@1": jsonValueReplicaCodec() };
    const raw = `{ "b": 2, "a": 1, "body": "${"本机正文".repeat(9000)}" }`;
    sender.db.exec(sql + ";INSERT INTO notes(title,payload)VALUES('before','{}')");
    target.db.exec(sql);
    try {
      const first = await ReplicaStore.open(
        sender,
        identity,
        policies,
        undefined,
        undefined,
        codecs,
        options
      );
      const previous = first.profile;
      const old = await ReplicaStore.open(
        target,
        phone,
        policies,
        first.checkpoint(),
        undefined,
        codecs,
        options
      );
      first.close({ keepDatabase: true });
      sender.db.exec(addition);
      const resume = {
        ...options,
        previousProfiles: [previous],
        initialization: "resume" as const,
      };
      const current = await ReplicaStore.open(
        sender,
        identity,
        policies,
        undefined,
        undefined,
        codecs,
        resume
      );
      old.acceptSchema({
        protocolEpoch: 1,
        schemaRevision: 2,
        profileHash: current.profile.hash,
        material: await current.schemaMaterial(),
      });
      current.write(db => db.exec("UPDATE notes SET extra='saved'"));
      for (const frame of current.frames()) expect(await old.receive(frame)).toBe("known");
      old.reconcile();
      expect(target.db.prepare("SELECT field_id FROM replica_unknown_state").pluck().all()).toEqual(
        ["extra"]
      );
      old.write(db => db.prepare("UPDATE notes SET payload=?").run(raw));
      current.write(db => db.exec("INSERT INTO cards(label) VALUES('pending')"));
      for (const frame of current.frames()) expect(await old.receive(frame)).toBe("known");
      const receipts = () =>
        target.db
          .prepare("SELECT event_id,status,detail FROM replica_applications ORDER BY event_id")
          .all();
      const inbox = () =>
        target.db.prepare("SELECT event_id,status FROM replica_inbox ORDER BY event_id").all();
      const originals = () => ({
        events: target.db
          .prepare("SELECT id,hex(payload) AS payload FROM replica_events ORDER BY id")
          .all(),
        outbox: target.db.prepare("SELECT * FROM replica_outbox ORDER BY rowid").all(),
      });
      const before = receipts(),
        queued = inbox(),
        packets = originals();
      old.close({ keepDatabase: true });
      target.db.exec(addition);
      target.startDelta(["notes", "cards"]);
      await upgradeWithPendingInbox(upgrade =>
        ReplicaStore.open(target, phone, policies, undefined, undefined, codecs, {
          ...resume,
          ...upgrade,
        })
      );
      const changes = target.inspect(target.takeDelta());
      target.stopDelta();
      expect(
        changes.map(({ table, operation, newValues }) => [table, operation, newValues])
      ).toEqual([["notes", "update", [undefined, undefined, undefined, "saved"]]]);
      expect(target.db.prepare("SELECT payload FROM notes").pluck().get()).toBe(raw);
      expect(target.db.prepare("SELECT extra FROM notes").pluck().get()).toBe("saved");
      expect(target.db.prepare("SELECT field_id FROM replica_unknown_state").all()).toEqual([]);
      expect(target.db.prepare("SELECT label FROM cards").all()).toEqual([]);
      expect(receipts()).toEqual(before);
      expect(inbox()).toEqual(queued);
      expect(originals()).toEqual(packets);
      const reopened = await ReplicaStore.open(
        target,
        phone,
        policies,
        undefined,
        undefined,
        codecs,
        resume
      );
      reopened.reconcile();
      expect(target.db.prepare("SELECT label FROM cards").pluck().all()).toEqual(["pending"]);
      expect(target.db.prepare("SELECT extra FROM notes").pluck().get()).toBe("saved");
      expect(originals()).toEqual(packets);
      reopened.close({ keepDatabase: true });
      current.close({ keepDatabase: true });
    } finally {
      sender.close();
      target.close();
    }
  }
);
