// @vitest-environment node
import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import MAIN_SQL from "@tau/db-schema/schema/main.sql?raw";
import { settleOperationDailyCounts } from "@tau/database-replication/main/operation-counts";
import { OperationCountsService } from "../operation-counts-service";
import {
  prepareReplicaDatabaseConnection,
  replicaDatabaseConnection,
} from "../database-replication/managed";
import OperationTable from "../tables/operation";

const connections: Database.Database[] = [];
function database() {
  const db = new Database(":memory:");
  db.exec(MAIN_SQL);
  connections.push(db);
  return db;
}
afterEach(() => {
  for (const db of connections.splice(0)) db.close();
});
function activity(db: Database.Database, at: number, target: number | null, type = "card") {
  db.prepare(
    "INSERT INTO operation(operation_time,operation_id,operation_content_type) VALUES(?,?,?)"
  ).run(at, target, type);
}

it("本地日按目标去重，内容类型和空目标保持独立，年末最后一毫秒属于原年", () => {
  const db = database(),
    at = new Date(2026, 5, 1).getTime();
  activity(db, at, 1);
  activity(db, at + 1, 1);
  activity(db, at, 1, "article");
  activity(db, at, null);
  activity(db, at + 1, null);
  activity(db, new Date(2027, 0, 1).getTime() - 1, 2);
  activity(db, new Date(2027, 0, 1).getTime(), 3);
  expect(OperationTable.getOperationDailyCounts(db, 2026)).toEqual([
    { time: "2026-12-31", count: 1 },
    { time: "2026-06-01", count: 3 },
  ]);
});

it("历史结算失败不裁剪明细，成功后保留多年热力图和近三十天明细，重开维护幂等", () => {
  const db = database(),
    now = new Date(2026, 11, 11, 12).getTime();
  activity(db, new Date(2019, 1, 2).getTime(), 1);
  activity(db, new Date(2019, 1, 2, 13).getTime(), 1);
  activity(db, new Date(2026, 10, 20).getTime(), 2);
  activity(db, new Date(2026, 8, 12).getTime(), 3);
  db.exec(
    "CREATE TRIGGER reject_count BEFORE INSERT ON operation_daily_actor_counts BEGIN SELECT RAISE(ABORT,'count-failure');END"
  );
  expect(() => settleOperationDailyCounts(db, { now, prune: true })).toThrow("count-failure");
  expect(db.prepare("SELECT COUNT(*) FROM operation").pluck().get()).toBe(4);
  db.exec("DROP TRIGGER reject_count");
  settleOperationDailyCounts(db, { now, prune: true });
  expect(OperationTable.getOperationDailyCounts(db, 2019)).toEqual([
    { time: "2019-02-02", count: 1 },
  ]);
  expect(
    db.prepare("SELECT operation_id FROM operation ORDER BY operation_id").pluck().all()
  ).toEqual([2, 3]);
  expect(() => activity(db, new Date(2019, 1, 2).getTime(), 9)).toThrow("OPERATION_DATE_FINALIZED");
  const before = db
    .prepare("SELECT * FROM operation_daily_actor_counts ORDER BY date,actor_id")
    .all();
  settleOperationDailyCounts(db, { now, prune: true });
  expect(
    db.prepare("SELECT * FROM operation_daily_actor_counts ORDER BY date,actor_id").all()
  ).toEqual(before);
});

it("事务回滚不留下待结算日期，也不把未提交活动计入日桶", () => {
  const db = database();
  expect(() =>
    db.transaction(() => {
      activity(db, new Date(2026, 11, 11).getTime(), 1);
      throw new Error("business-failure");
    })()
  ).toThrow("business-failure");
  expect(OperationTable.getOperationDailyCounts(db, 2026)).toEqual([]);
  expect(db.prepare("SELECT * FROM operation_daily_local_buckets").all()).toEqual([]);
});

it("同机切换 actor 后，当天已计数的目标不进入第二个桶，新增目标仍能累计", () => {
  const db = database(),
    at = new Date(2026, 11, 11, 12).getTime();
  activity(db, at, 1);
  activity(db, at, 2);
  expect(OperationTable.getOperationDailyCounts(db, 2026)).toEqual([
    { time: "2026-12-11", count: 2 },
  ]);
  db.prepare("UPDATE schema_meta SET value='new-actor' WHERE key='operation_daily_actor'").run();
  activity(db, at + 1, 1);
  activity(db, at + 2, 3);
  expect(OperationTable.getOperationDailyCounts(db, 2026)).toEqual([
    { time: "2026-12-11", count: 3 },
  ]);
});

it("活动分析从空 subject 回退到本机目标，范围操作和未解析历史不冒充实体", () => {
  const db = database(),
    at = new Date(2026, 11, 11, 12).getTime();
  OperationTable.insertOperation(db, "card", "insert", 1, at);
  OperationTable.insertOperation(db, "card", "insert", 0, at);
  OperationTable.insertOperation(
    db,
    "card",
    "insert",
    2,
    at,
    JSON.stringify({
      v: 1,
      kind: "legacy",
      source: "old",
      key: ["text", "63617264", "integer", "32"],
    })
  );
  expect(
    OperationTable.analyzeOperations(db, { dates: ["2026-12-11"], contentType: "card" })[
      "2026-12-11"
    ]
  ).toMatchObject({ created: [1], edited: [], deleted: [] });
});

it("恢复旧本机明细后，重算不覆盖已同步的更大日桶计数", () => {
  const db = database(),
    at = new Date(2026, 11, 11, 12).getTime();
  activity(db, at, 1);
  OperationTable.getOperationDailyCounts(db, 2026);
  const later = Date.now() + 1000;
  db.prepare("UPDATE operation_daily_actor_counts SET count=3,update_time=?").run(later);
  activity(db, at + 1, 1);
  expect(OperationTable.getOperationDailyCounts(db, 2026)).toEqual([
    { time: "2026-12-11", count: 3 },
  ]);
  expect(db.prepare("SELECT update_time FROM operation_daily_actor_counts").pluck().get()).toBe(
    later
  );
});

it("基线交接期间只延后当前库的活动结算，交接结束后补齐", () => {
  vi.useFakeTimers();
  const first = replicaDatabaseConnection(database());
  const second = replicaDatabaseConnection(database());
  const preparation = prepareReplicaDatabaseConnection(first, true);
  const service = new OperationCountsService(
    () =>
      new Map([
        ["first", first],
        ["second", second],
      ])
  );
  const pending = (db: Database.Database) =>
    db.prepare("SELECT count(*) FROM operation_daily_local_buckets WHERE pending=1").pluck().get();
  try {
    activity(first, Date.now(), 1);
    activity(second, Date.now(), 2);
    service.start();
    expect(pending(first)).toBe(1);
    expect(pending(second)).toBe(0);
    preparation.finish(false);
    vi.advanceTimersByTime(1000);
    expect(pending(first)).toBe(0);
    expect(first.prepare("SELECT sum(count) FROM operation_daily_actor_counts").pluck().get()).toBe(
      1
    );
  } finally {
    vi.useRealTimers();
  }
});
