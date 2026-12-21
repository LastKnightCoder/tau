import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { basename, join } from "node:path";
import { test } from "node:test";
import { checkReplication } from "../check-replication-compatibility.mjs";

const Database = createRequire(new URL("../../../apps/desktop/package.json", import.meta.url))(
  "better-sqlite3"
);
const schema = new URL("../../../packages/db-schema/schema/", import.meta.url);
const migrations = readFileSync(
  new URL("../../../apps/mobile/src-tauri/src/database/migrator.rs", import.meta.url),
  "utf8"
);

async function release(t) {
  const directory = mkdtempSync(join(tmpdir(), "tau-nullable-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const read = name => readFileSync(new URL(name, schema), "utf8");
  const write = (name, data) => writeFileSync(join(directory, name), data);
  const revision = Number(read("main-version.json"));
  const main = read("main.sql");
  const replica = read("main-replica.sql");
  const check = (options, source = migrations) => checkReplication(directory, source, options);
  write("replication-version.json", read("replication-version.json"));
  function prepare(version, change = sql => sql) {
    write("main-version.json", String(version));
    write("main.sql", change(main, "main"));
    write("main-replica.sql", change(replica, "replica"));
  }
  prepare(revision);
  const initial = await check({ freeze: true });
  return { directory, check, prepare, revision, initial, write, replica };
}

function append(sql, table, declaration) {
  const start = sql.indexOf(`CREATE TABLE IF NOT EXISTS ${table} (`);
  const end = sql.indexOf(");", start);
  assert.ok(start >= 0 && end > start);
  return sql.slice(0, end) + ",\n        " + declaration + sql.slice(end);
}

test("另一张表加列后自动生成计划，冻结、重新生成和下一次加列都从最近发布版出发", async t => {
  const { check, prepare, revision, initial, write, replica } = await release(t);
  const first = sql => append(sql, "web_clip", "display_order INTEGER");
  prepare(revision + 1, first);
  const { step } = await check({ generate: true });
  assert.equal(step?.table, "web_clip");
  assert.equal(step.column, "display_order");
  assert.equal(step.from.profile, initial.hash);
  assert.deepEqual((await check({ freeze: true })).step, step);
  write("nullable-upgrade.generated.json", JSON.stringify({ step: null }));
  await assert.rejects(check(), /REPLICA_NULLABLE_UPGRADE_STALE/);
  assert.deepEqual((await check({ generate: true })).step, step);
  assert.deepEqual((await check()).step, step);
  const second = sql => append(first(sql), "flashcard_decks", "label_note TEXT");
  prepare(revision + 2, second);
  const next = await check({ freeze: true });
  assert.equal(next.step?.from.profile, step.to.profile);
  assert.equal(next.step.table, "flashcard_decks");
  assert.equal(next.step.column, "label_note");
  assert.deepEqual((await check()).step, next.step);

  // 真实连续 ALTER 留下的换行与新建库不同，不能让下一版因旧表排版而丢失资格。
  const live = new Database(":memory:");
  const fresh = new Database(":memory:");
  t.after(() => {
    live.close();
    fresh.close();
  });
  live.exec(replica);
  live.exec("ALTER TABLE web_clip ADD COLUMN display_order INTEGER");
  live.exec("ALTER TABLE flashcard_decks ADD COLUMN label_note TEXT");
  fresh.exec(second(replica));
  const definitions = db =>
    db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' ORDER BY name").pluck().all();
  assert.deepEqual(
    definitions(live).map(sql => next.step.formats[sql] ?? sql),
    definitions(fresh)
  );
  // 历史日历迁移早于计划清单，两张表的地点列都由旧版 SQLite 追加。
  const legacy = new Database(":memory:");
  t.after(() => legacy.close());
  const tableSql = (db, name) =>
    db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").pluck().get(name);
  for (const name of ["calendar_event", "calendar_event_records"]) {
    const sql = tableSql(fresh, name);
    legacy.exec(sql.slice(0, sql.lastIndexOf(",")) + ")");
    legacy.exec(`ALTER TABLE ${name} ADD COLUMN location TEXT`);
    const actual = tableSql(legacy, name);
    assert.equal(next.step.formats[actual] ?? actual, sql);
    assert.equal(next.step.formats[actual.replace("location TEXT", "location BLOB")], undefined);
  }
});

test("有默认值、索引、单边初始化、原生回填或跳版时不沿用已有加列计划", async t => {
  const { check, prepare, revision } = await release(t);
  const add = sql => append(sql, "web_clip", "display_order INTEGER");
  prepare(revision + 1, add);
  assert.equal((await check({ generate: true })).step?.column, "display_order");
  for (const [reason, change] of [
    ["默认值", sql => append(sql, "web_clip", "display_order INTEGER DEFAULT 0")],
    ["额外索引", sql => add(sql) + "\nCREATE INDEX idx_order ON web_clip(display_order);"],
    [
      "主库回填",
      (sql, db) => add(sql) + (db === "main" ? "\nUPDATE web_clip SET display_order = 1;" : ""),
    ],
    [
      "副本初始化",
      (sql, db) => add(sql) + (db === "replica" ? "\nUPDATE web_clip SET display_order = 2;" : ""),
    ],
    ["混有其他表的加列", sql => append(add(sql), "flashcard_decks", "label_note TEXT")],
  ]) {
    prepare(revision + 1, change);
    assert.equal((await check({ generate: true })).step, null, reason);
  }
  prepare(revision + 1, add);
  assert.equal((await check({ generate: true }, migrations + "\nfn backfill() {}")).step, null);
  prepare(revision + 2, add);
  assert.equal((await check({ freeze: true })).step, null);
  assert.equal((await check()).step, null);
});

test("桌面迁移依据缺失或发生变化时仅关闭桌面快速路径", async t => {
  const { directory, check, prepare, revision, write } = await release(t);
  const baseline = JSON.parse(readFileSync(join(directory, "replication-baseline.json"), "utf8"));
  prepare(revision + 1, sql => append(sql, "web_clip", "display_order INTEGER"));
  const shared = (await check({ generate: true })).step;
  assert.equal(shared.desktop, true);
  for (const digest of [undefined, "0".repeat(64)]) {
    baseline.source.desktopMigrations = digest;
    write("replication-baseline.json", JSON.stringify(baseline));
    assert.deepEqual((await check({ generate: true })).step, { ...shared, desktop: false });
  }
});

// 给同一份桌面源码装配相邻两次发布的真实构建产物，不替换迁移和回放实现。
async function desktopRelease(t, directory) {
  const desktop = fileURLToPath(new URL("../../../apps/desktop/", import.meta.url));
  const bundle = mkdtempSync(join(desktop, ".nullable-"));
  t.after(() => rmSync(bundle, { recursive: true, force: true }));
  const file = join(bundle, "upgrade.cjs");
  const require = createRequire(new URL("../../../apps/desktop/package.json", import.meta.url));
  await require("esbuild").build({
    stdin: {
      resolveDir: join(desktop, "src-electron/main/modules"),
      contents: `
      export {createInitialNodeDocument,storeDocumentState} from "@tau/collaboration";
      export {ContentDocumentStateTable} from "./tables/content-document-state";
      export { ensureMainSchema, assertCurrentMainSchema, initializeReplicaMainSchema } from "./main-schema";
      export { runReplicaUpgrade } from "./database-replication/upgrade";
      export { ReplicaDriver } from "./database-replication/driver";
      export { desktopMainReplicaStoreOptions } from "./database-replication/main-storage";
      export { desktopReplicaCodecs } from "./database-replication/codecs";
      export { readReplicationCatalog } from "@tau/database-replication/catalog";
      export { requireMainReplicationPolicies } from "@tau/db-schema/main-replication";
      export { ReplicaStore } from "@tau/database-replication/store";
      export { recoverMainReplicaProfilePath, rememberMainReplicaProfile, readMainReplicaProfilePath } from "@tau/database-replication/main/profile-material";
      `,
    },
    plugins: [
      {
        name: "release",
        setup(build) {
          build.onLoad(
            {
              filter:
                /\/(main(-replica)?\.sql|main-version\.json|nullable-upgrade\.generated\.json)$/,
            },
            ({ path }) => ({
              contents: readFileSync(join(directory, basename(path))),
              loader: path.endsWith(".sql") ? "text" : "json",
            })
          );
        },
      },
    ],
    outfile: file,
    bundle: true,
    platform: "node",
    format: "cjs",
    external: ["better-sqlite3", "electron", "electron-log", "sqlite-vec", "yjs"],
    loader: { ".sql": "text" },
    logOverride: { "empty-import-meta": "silent" },
  });
  return require(file);
}

test("连续跨表加列的桌面安装与完整升级重开后具有相同的逻辑版本、裁决和原始队列", async t => {
  const { directory, check, prepare, revision, initial } = await release(t);
  const registration = {
    sourceId: "library",
    epoch: "epoch",
    actor: "desktop",
    generation: "generation",
    profileHash: initial.hash,
    schemaRevision: revision,
  };
  const identity = {
    source: registration.sourceId,
    epoch: registration.epoch,
    actor: registration.actor,
  };
  const file = join(directory, "desktop.db");
  let runtime = await desktopRelease(t, directory);
  async function open(path, create = false) {
    const driver = new runtime.ReplicaDriver(
      path === file ? { verificationHost: { getPath: () => directory } } : {},
      path
    );
    t.after(() => {
      if (driver.db.open) driver.close();
    });
    const db = driver.db;
    if (create) {
      runtime.initializeReplicaMainSchema(db, registration.generation);
      db.exec(`INSERT INTO library_identity VALUES(1,'library','base',NULL,1);
        INSERT INTO flashcard_decks(id,name,create_time,update_time) VALUES(1,'before',1,1);`);
    }
    const policies = runtime.requireMainReplicationPolicies(runtime.readReplicationCatalog(db));
    const profile = runtime.readMainReplicaProfilePath(db, registration).steps.at(-1);
    const store = await runtime.ReplicaStore.open(
      driver,
      identity,
      policies,
      undefined,
      undefined,
      runtime.desktopReplicaCodecs,
      {
        ...runtime.desktopMainReplicaStoreOptions(policies),
        resolvePreviousProfiles: async (db, current) =>
          (
            await runtime.recoverMainReplicaProfilePath(
              db,
              registration,
              current,
              profile.schemaRevision
            )
          ).previousProfiles,
      }
    );
    if (create) runtime.rememberMainReplicaProfile(db, store.profile);
    return store;
  }
  const first = sql => append(sql, "web_clip", "display_order INTEGER");
  const second = sql => append(first(sql), "flashcard_decks", "label_note TEXT");
  let store = await open(file, true);
  const doc = await runtime.createInitialNodeDocument(
    { sourceId: identity.source, documentId: "doc", revision: "initial" },
    { title: "", bannerBg: "", bannerPosition: "center", content: [] },
    {}
  );
  const { state, hash } = runtime.ContentDocumentStateTable.capture(doc);
  doc.destroy();
  store.write(db => {
    db.exec(`INSERT INTO contents(id,create_time,update_time,content,count,ref_count) VALUES(1,1,1,'[]',0,1);
      INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision) VALUES(1,'doc',4,'[]','');
      INSERT INTO web_clip(id,create_time,update_time,content_id,url,title) VALUES(1,1,1,1,'https://example.test','first');`);
    db.prepare("INSERT INTO content_document_states VALUES(1,'','',?)").run(
      Buffer.from(runtime.storeDocumentState(state))
    );
    db.prepare("INSERT INTO content_document_history_receipts VALUES(1,?)").run(hash);
  });
  for (const [index, change] of [first, second].entries()) {
    const db = store.driver.db;
    if (!index)
      store.write(tx =>
        tx.exec(
          "UPDATE web_clip SET title='saved' WHERE id=1; INSERT INTO flashcard_decks(id,name,create_time,update_time) VALUES(2,'new',2,2)"
        )
      );
    else
      store.write(tx =>
        tx.exec(
          "UPDATE web_clip SET display_order=17 WHERE id=1; DELETE FROM flashcard_decks WHERE id=2"
        )
      );
    assert.equal(store.flushPublications().pending, false);
    store.reconcile();
    const version = revision + index + 1;
    const control = join(directory, `full-${version}.db`);
    const originalProfile = store.profile.hash;
    const queue = db =>
      db
        .prepare(
          "SELECT o.event_id,e.payload FROM replica_outbox o JOIN replica_events e ON e.id=o.event_id ORDER BY o.event_id"
        )
        .all();
    const sent = queue(db);
    assert.ok(sent.length > 0);
    await db.backup(control);
    store.close();
    prepare(version, change);
    await check({ freeze: true });
    runtime = await desktopRelease(t, directory);
    for (const path of [file, control]) {
      const conn = new Database(path);
      const diagnostics = [];
      try {
        await runtime.runReplicaUpgrade(
          conn,
          {
            kind: "upgrade",
            file: path,
            snapshot: path + ".snapshot",
            registration,
            originalProfile,
            verification: path === file ? { directory, eventSchema: "" } : undefined,
          },
          {
            check: () => undefined,
            confirm: async () => undefined,
            migrate: runtime.ensureMainSchema,
            assertSchema: () => runtime.assertCurrentMainSchema(conn),
            diagnostic: event => diagnostics.push(event),
          }
        );
        runtime.assertCurrentMainSchema(conn);
        assert.equal(
          diagnostics.some(event => event.action === "in-place"),
          path === file
        );
        assert.equal(
          diagnostics.some(event => event.step === "replay" && event.mode === "full"),
          path === control
        );
        assert.deepEqual(queue(conn), sent);
        // 完整升级曾向已配对库重新插入默认来源，造成未捕获的业务写入。
        assert.deepEqual(conn.prepare("SELECT * FROM excerpt_provider").all(), []);
        assert.deepEqual(conn.pragma("foreign_key_check"), []);
      } finally {
        conn.close();
      }
    }
    store = await open(file);
    const full = await open(control);
    try {
      assert.deepEqual(store.logicalRows(), full.logicalRows());
      assert.deepEqual(store.outcomes(), full.outcomes());
      assert.deepEqual(
        runtime.readMainReplicaProfilePath(store.driver.db, registration),
        runtime.readMainReplicaProfilePath(full.driver.db, registration)
      );
      assert.deepEqual(store.driver.db.prepare("SELECT title,display_order FROM web_clip").get(), {
        title: "saved",
        display_order: index ? 17n : null,
      });
    } finally {
      full.close();
    }
  }
  store.close();
});
