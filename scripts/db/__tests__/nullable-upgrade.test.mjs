import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join } from "node:path";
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
  return { check, prepare, revision, initial, write, replica };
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
