// @vitest-environment node
import { afterEach, expect, it } from "vitest";
import {
  canonicalJson,
  referenceKey,
  sqlValue,
  type LogicalRow,
  type TablePolicy,
} from "@tau/db-schema/replication";
import { ReplicaConstraintPlanner } from "@tau/database-replication/constraint-planner";
import { createFactMirror, factMirrorDigest } from "@tau/database-replication/fact-mirror";
import { preparePageForeignKeys } from "@tau/database-replication/page-foreign-keys";
import { readBindings } from "@tau/database-replication/physical";
import { ReplicaStore } from "@tau/database-replication/store";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import type { ReplicaDriver as SharedDriver } from "@tau/database-replication/driver";

const owned: (() => void)[] = [];
afterEach(() => {
  for (const close of owned.splice(0).reverse()) close();
});
async function fixture(engine: "node" | "wasm" = "node") {
  const driver =
    engine === "wasm" ? (await WasmReplicaRuntime.create()).open() : new ReplicaDriver();
  driver.db.exec(`
    CREATE TABLE parents(id INTEGER PRIMARY KEY AUTOINCREMENT,code TEXT NOT NULL UNIQUE);
    CREATE TABLE children(id INTEGER PRIMARY KEY AUTOINCREMENT,parent_id INTEGER REFERENCES parents(id));
    CREATE TABLE aliases(id INTEGER PRIMARY KEY AUTOINCREMENT,code TEXT NOT NULL);
    CREATE TABLE documents(id INTEGER PRIMARY KEY AUTOINCREMENT,payload TEXT NOT NULL);
    CREATE TABLE holds(id INTEGER PRIMARY KEY AUTOINCREMENT,owner_id INTEGER NOT NULL,target_id INTEGER NOT NULL);
    CREATE TABLE independent(id INTEGER PRIMARY KEY AUTOINCREMENT,value TEXT NOT NULL);
    INSERT INTO parents VALUES(1,'a'),(2,'b');
    INSERT INTO children VALUES(1,1);
    INSERT INTO aliases VALUES(1,'a');
    INSERT INTO documents VALUES(1,'{"target":2}');
    INSERT INTO holds VALUES(1,1,2);
    INSERT INTO independent VALUES(1,'original');
  `);
  const policies: Record<string, TablePolicy> = {
    aliases: {
      references: [{ columns: ["code"], targetTable: "parents", targetColumns: ["code"] }],
    },
    holds: {
      references: [
        { columns: ["owner_id"], targetTable: "documents", targetColumns: ["id"] },
        { columns: ["target_id"], targetTable: "parents", targetColumns: ["id"] },
      ],
    },
    documents: {
      jsonReferences: {
        payload: [
          {
            path: ["target"],
            targetTable: "parents",
            relation: { table: "holds", owner: "owner_id", target: "target_id" },
          },
        ],
      },
    },
  };
  const store = await ReplicaStore.open(
    driver,
    { source: "constraint-planning", epoch: "epoch", actor: "source" },
    policies
  );
  owned.push(() => store.close());
  const mirror = createFactMirror(driver, store.profile);
  owned.push(() => mirror.close());
  mirror.db.pragma("foreign_keys=OFF");
  const bindings = readBindings(driver.db),
    rows = store.logicalRows();
  const planner = new ReplicaConstraintPlanner(mirror, store.profile, bindings, {});
  function edit(table: string, id: number, change: (row: LogicalRow) => LogicalRow, input = rows) {
    const binding = bindings.find(
      binding =>
        binding.ref.table === table &&
        canonicalJson(binding.local) === canonicalJson([sqlValue(BigInt(id))])
    );
    if (!binding) throw new Error("missing fixture binding");
    return input.map(row =>
      referenceKey(row.ref) === referenceKey(binding.ref) ? change(row) : row
    );
  }
  const field = (row: LogicalRow, name: string, value: string): LogicalRow => {
    const previous = row.fields[name];
    if (!previous) throw new Error("missing fixture field");
    return {
      ...row,
      fields: {
        ...row.fields,
        [name]: { ...previous, value: { kind: "values", values: [sqlValue(value)] } },
      },
    };
  };
  return { store, mirror, rows, planner, edit, field };
}
const physical = (mirror: SharedDriver) =>
  mirror.db
    .prepare(
      "SELECT 'parent' AS kind,id,code AS value FROM parents UNION ALL SELECT 'child',id,parent_id FROM children UNION ALL SELECT 'independent',id,value FROM independent ORDER BY kind,id"
    )
    .all();

it("回放首尾核对能区分相同字节的不同类型及解码后相同的损坏文本", async () => {
  const { store, mirror } = await fixture();
  const read = () => factMirrorDigest(mirror.db, store.profile);
  const before = read();
  mirror.db.exec("SAVEPOINT replay");
  mirror.db.exec("UPDATE independent SET value=CAST(value AS BLOB)");
  expect(read()).not.toBe(before);
  mirror.db.exec("UPDATE independent SET value=CAST(x'610080' AS TEXT)");
  const text = read();
  mirror.db.exec("UPDATE independent SET value=CAST(x'610081' AS TEXT)");
  expect(read()).not.toBe(text);
  mirror.db.exec("ROLLBACK TO replay; RELEASE replay");
  expect(read()).toBe(before);
});

it("镜像按同一事务保留宽整数、二进制和内嵌零字节，并排除本机行", async () => {
  const { store } = await fixture();
  const { db } = store.driver;
  const mirror = db.transaction(() => {
    db.exec(`INSERT INTO independent VALUES
      (2,'private'),(3,X''),(4,'a'||char(0)||'b'),(9007199254740993,X'00FF');
      INSERT INTO documents VALUES(2,'private');`);
    return createFactMirror(store.driver, store.profile, table =>
      table.name === "documents" ? values => values[0] === 2n : undefined
    );
  })();
  owned.push(() => mirror.close());
  const query = "SELECT id,typeof(value),hex(value) FROM independent ORDER BY id";
  expect(mirror.db.prepare(query).raw().all()).toEqual(db.prepare(query).raw().all());
  expect(mirror.db.prepare("SELECT id FROM documents").pluck().all()).toEqual([1n]);
  expect(
    mirror.db.prepare("INSERT INTO independent(value) VALUES('next')").run().lastInsertRowid
  ).toBe(9007199254740994n);
});

for (const engine of ["node", "wasm"] as const) {
  it.each([
    {
      reason: "未改写的JSON引用",
      sql: "DELETE FROM parents WHERE id=2",
      error: "JSON 复制引用目标不存在",
    },
    {
      reason: "未改写的JSON归属",
      sql: "DELETE FROM holds WHERE id=1",
      error: "JSON 复制引用不属于当前拥有者",
    },
    {
      reason: "未改写的非主键引用",
      sql: "UPDATE parents SET code='renamed' WHERE id=1",
      error: "复制引用目标不存在",
    },
    {
      reason: "临时同名表改变的引用读取",
      sql: "CREATE TEMP TABLE parents(id INTEGER PRIMARY KEY,code TEXT);UPDATE independent SET value='rejected' WHERE id=1",
      error: "JSON 复制引用目标不存在",
    },
  ])(`${engine}捕获仍核验$reason，失败事务及事件回滚后允许继续写入`, async ({ sql, error }) => {
    const { store } = await fixture(engine);
    store.reconcile();
    const current = () => ({
      rows: physical(store.driver),
      holds: store.driver.db.prepare("SELECT * FROM holds ORDER BY id").all(),
      frames: store.frames(),
    });
    const before = current();
    expect(() => store.write(db => db.exec(sql))).toThrow(error);
    expect(current()).toEqual(before);
    store.write(db => db.exec("UPDATE independent SET value='continued' WHERE id=1"));
    expect(store.driver.db.prepare("SELECT value FROM independent").pluck().get()).toBe(
      "continued"
    );
  });

  it(`${engine}间接触发器删除归属关系时回滚整个捕获事务`, async () => {
    const { store } = await fixture(engine);
    store.driver.db.exec(
      "CREATE TEMP TRIGGER remove_hold AFTER UPDATE ON main.independent BEGIN DELETE FROM holds WHERE id=1;END"
    );
    store.reconcile();
    const before = { rows: physical(store.driver), frames: store.frames() };
    expect(() =>
      store.write(db => db.exec("UPDATE independent SET value='rejected' WHERE id=1"))
    ).toThrow("JSON 复制引用不属于当前拥有者");
    expect({ rows: physical(store.driver), frames: store.frames() }).toEqual(before);
    expect(store.driver.db.prepare("SELECT owner_id,target_id FROM holds").get()).toEqual({
      owner_id: 1n,
      target_id: 2n,
    });
    store.driver.db.exec("DROP TRIGGER remove_hold");
    store.write(db => db.exec("UPDATE independent SET value='continued' WHERE id=1"));
    expect(store.driver.db.prepare("SELECT value FROM independent").pluck().get()).toBe(
      "continued"
    );
  });
}

it.each([1, 2])("只改父表删除%d时仍检查未改写的SQL或JSON引用，失败后可继续接纳", async id => {
  const { mirror, rows, planner, edit, field } = await fixture();
  expect(planner.validate(rows)).toBeUndefined();
  const before = physical(mirror);
  expect(planner.validate(edit("parents", id, row => ({ ...row, deleted: true })))).toEqual(
    expect.objectContaining({ code: expect.any(String) })
  );
  expect(physical(mirror)).toEqual(before);
  const next = edit("independent", 1, row => field(row, "value", "continued"));
  expect(planner.validate(next)).toBeUndefined();
  expect(mirror.db.prepare("SELECT value FROM independent").pluck().get()).toBe("continued");
  expect(mirror.db.pragma("foreign_key_check")).toEqual([]);
});

it("只删除JSON归属关系时仍检查未改写的正文，原候选原子保全", async () => {
  const { mirror, rows, planner, edit } = await fixture();
  expect(planner.validate(rows)).toBeUndefined();
  expect(planner.validate(edit("holds", 1, row => ({ ...row, deleted: true })))).toEqual(
    expect.objectContaining({ code: expect.any(String) })
  );
  expect(mirror.db.prepare("SELECT owner_id,target_id FROM holds").get()).toEqual({
    owner_id: 1n,
    target_id: 2n,
  });
  expect(planner.validate(rows)).toBeUndefined();
});

it.each(["node", "wasm"] as const)(
  "%s 增量改键失败后保留反向引用，下次成功时更新未改写的引用者",
  async engine => {
    const { mirror, rows, planner, edit, field } = await fixture(engine);
    expect(planner.validate(rows)).toBeUndefined();
    const rename = (value: string) =>
      edit("parents", 1, row => field(row, "code", value)).filter(
        (row, index) => row !== rows[index]
      );
    const alias = () => mirror.db.prepare("SELECT code FROM aliases").pluck().get();
    expect(planner.validate(rename("first"), true)).toBeUndefined();
    expect(alias()).toBe("first");
    expect(planner.validate(rename("b"), true)).toEqual(
      expect.objectContaining({ code: expect.stringMatching(/CONSTRAINT/) })
    );
    expect(alias()).toBe("first");
    expect(planner.validate(rename("last"), true)).toBeUndefined();
    expect(alias()).toBe("last");
  }
);

it("引用非主键的目标值改变时重建未改写的引用者", async () => {
  const { mirror, rows, planner, edit, field } = await fixture();
  expect(planner.validate(rows)).toBeUndefined();
  expect(
    planner.validate(edit("parents", 1, row => field(row, "code", "renamed")))
  ).toBeUndefined();
  expect(mirror.db.prepare("SELECT code FROM aliases").pluck().get()).toBe("renamed");
});

it.each(["node", "wasm"] as const)(
  "%s 分页候选改键、删父行或解除归属时不能遗漏窗口外的引用者",
  async engine => {
    const { store, mirror, edit, rows, field } = await fixture(engine);
    const selected = new Set(["parents", "holds", "documents"]);
    const bindings = readBindings(store.driver.db).filter(binding =>
      selected.has(binding.ref.table)
    );
    const planner = new ReplicaConstraintPlanner(
      mirror,
      store.profile,
      bindings,
      {},
      new Set(),
      store.driver.db,
      undefined,
      [],
      undefined,
      undefined,
      true
    );
    const base = rows.filter(row => selected.has(row.ref.table));
    expect(planner.validate(base)).toBeUndefined();
    const before = physical(mirror);
    // aliases 不在本次规划范围，不能用未改变的 id 证明它引用的 code 仍存在。
    for (const candidate of [
      edit("parents", 1, row => field(row, "code", "replaced"), base),
      edit("parents", 2, row => ({ ...row, deleted: true }), base),
      edit("holds", 1, row => ({ ...row, deleted: true }), base),
    ]) {
      expect(planner.validate(candidate)).toEqual(
        expect.objectContaining({ code: expect.any(String) })
      );
      expect(physical(mirror)).toEqual(before);
      expect(planner.validate(base)).toBeUndefined();
    }
  }
);

it.each(["node", "wasm"] as const)(
  "%s 分页候选更换文本父键或写入悬空子行时不能沿用前值证明",
  async engine => {
    const driver =
      engine === "wasm" ? (await WasmReplicaRuntime.create()).open() : new ReplicaDriver();
    const db = driver.db;
    db.exec(`
      CREATE TABLE documents(id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL UNIQUE);
      CREATE TABLE versions(id TEXT NOT NULL PRIMARY KEY, document TEXT REFERENCES documents(code),
        previous TEXT REFERENCES versions(id));
      CREATE TABLE blocks(doc TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(doc,seq));
      CREATE TABLE links(id INTEGER PRIMARY KEY AUTOINCREMENT, doc TEXT, seq INTEGER,
        FOREIGN KEY(doc,seq) REFERENCES blocks(doc,seq));
      CREATE INDEX links_by_block ON links(doc,seq);
      INSERT INTO blocks VALUES('a',1),('b',1);
      INSERT INTO links VALUES(1,'a',1),(2,NULL,1);
      INSERT INTO documents VALUES(1,'doc'),(2,'spare');
      INSERT INTO versions VALUES('first','doc',NULL);
      INSERT INTO versions VALUES('last','doc','first');
    `);
    const store = await ReplicaStore.open(
      driver,
      { source: "history", epoch: "epoch", actor: "source" },
      { versions: { identity: "natural" }, blocks: { identity: "natural" } }
    );
    owned.push(() => store.close());
    db.pragma("foreign_keys=OFF");
    const verify = (table: string, key: string | bigint, sql: string) => {
      db.exec("BEGIN");
      try {
        const check = preparePageForeignKeys(db, store.profile, [{ table, key: [sqlValue(key)] }]);
        db.exec(sql);
        const valid = (db.pragma("foreign_key_check") as unknown[]).length === 0;
        expect(check?.() === true).toBe(valid);
      } finally {
        db.exec("ROLLBACK");
      }
    };
    verify("versions", "last", "UPDATE versions SET previous=NULL WHERE id='last'");
    verify("versions", "last", "UPDATE versions SET document='missing' WHERE id='last'");
    verify("versions", "first", "DELETE FROM versions WHERE id='first'");
    verify("versions", "last", "DELETE FROM versions WHERE id='last'");
    verify("documents", 1n, "UPDATE documents SET code='other' WHERE id=1");
    verify("documents", 2n, "UPDATE documents SET code='other' WHERE id=2");
    verify("links", 2n, "UPDATE links SET doc='a',seq=2 WHERE id=2");
    verify("links", 1n, "UPDATE links SET doc=NULL,seq=2 WHERE id=1");
    for (const update of [
      "DELETE FROM blocks WHERE doc='a'",
      "DELETE FROM blocks WHERE doc='b'",
      "UPDATE links SET doc='b' WHERE id=1; DELETE FROM blocks WHERE doc='a'",
    ]) {
      db.exec("BEGIN");
      try {
        const proof = preparePageForeignKeys(db, store.profile, [
          { table: "blocks", key: [sqlValue("a"), sqlValue(1n)] },
          { table: "blocks", key: [sqlValue("b"), sqlValue(1n)] },
          { table: "links", key: [sqlValue(1n)] },
        ]);
        db.exec(update);
        expect(proof?.()).toBe((db.pragma("foreign_key_check") as unknown[]).length === 0);
      } finally {
        db.exec("ROLLBACK");
      }
    }
  }
);

it("外层保存点撤销后不能沿用已撤销的约束证明", async () => {
  const { mirror, rows, planner, edit, field } = await fixture();
  mirror.db.exec("SAVEPOINT previous");
  expect(planner.validate(rows)).toBeUndefined();
  const next = edit("independent", 1, row => field(row, "value", "restored"));
  expect(planner.validate(next)).toBeUndefined();
  mirror.db.exec("ROLLBACK TO previous; RELEASE previous");
  expect(mirror.db.prepare("SELECT value FROM independent").pluck().get()).toBe("original");
  expect(planner.validate(next)).toBeUndefined();
  expect(mirror.db.prepare("SELECT value FROM independent").pluck().get()).toBe("restored");
});

it("计划外写入使证明失效，不漏掉未触及表的外键损坏", async () => {
  const { mirror, rows, planner, edit, field } = await fixture();
  expect(planner.validate(rows)).toBeUndefined();
  mirror.db.exec("INSERT INTO children VALUES(99,999)");
  expect(planner.validate(edit("independent", 1, row => field(row, "value", "rejected")))).toEqual(
    expect.objectContaining({ code: expect.any(String) })
  );
  expect(mirror.db.prepare("SELECT value FROM independent").pluck().get()).toBe("original");
  expect(mirror.db.prepare("SELECT parent_id FROM children WHERE id=99").pluck().get()).toBe(999n);
});

it("带新增身份的候选失败后，废弃的预留身份不阻止下一候选", async () => {
  const { mirror, rows, planner, edit, field } = await fixture();
  expect(planner.validate(rows)).toBeUndefined();
  const template = rows.find(row => row.ref.table === "independent");
  if (!template) throw new Error("missing independent row");
  const created = {
    ...template,
    ref: { ...template.ref, key: "new-failed-identity", birth: "new-failed-birth" },
  };
  expect(
    planner.validate([...edit("parents", 1, row => ({ ...row, deleted: true })), created])
  ).toEqual(expect.objectContaining({ code: expect.any(String) }));
  const next = edit("independent", 1, row => field(row, "value", "continued"));
  expect(planner.validate(next)).toBeUndefined();
  expect(mirror.db.prepare("SELECT value FROM independent").pluck().all()).toEqual(["continued"]);
});

it("事实表新增外键后持续使用完整核验，不沿用旧结构的依赖图", async () => {
  const { mirror, rows, planner, edit } = await fixture();
  expect(planner.validate(rows)).toBeUndefined();
  mirror.db.exec(
    "ALTER TABLE independent ADD COLUMN owner INTEGER REFERENCES parents(id);INSERT INTO independent(id,value,owner)VALUES(99,'outside',2)"
  );
  expect(planner.validate(rows)).toBeUndefined();
  let next = rows;
  for (const [table, id] of [
    ["parents", 2],
    ["documents", 1],
    ["holds", 1],
  ] as const)
    next = edit(table, id, row => ({ ...row, deleted: true }), next);
  expect(planner.validate(next)).toEqual(expect.objectContaining({ code: expect.any(String) }));
  expect(mirror.db.prepare("SELECT owner FROM independent WHERE id=99").pluck().get()).toBe(2n);
  expect(mirror.db.prepare("SELECT code FROM parents WHERE id=2").pluck().get()).toBe("b");
});

it.each(["", "TEMP"])("%s触发器写到本轮之外的表时保留全量检查及失败回滚", async temporary => {
  const { mirror, rows, planner, edit, field } = await fixture();
  expect(planner.validate(rows)).toBeUndefined();
  mirror.db.exec(
    `CREATE ${temporary} TRIGGER corrupt AFTER INSERT ON independent BEGIN INSERT INTO children VALUES(99,999); END`
  );
  const next = edit("independent", 1, row => field(row, "value", "after-trigger"));
  expect(planner.validate(next)).toEqual(expect.objectContaining({ code: expect.any(String) }));
  expect(mirror.db.prepare("SELECT 1 FROM children WHERE id=99").get()).toBeUndefined();
  mirror.db.exec("DROP TRIGGER corrupt");
  expect(planner.validate(next)).toBeUndefined();
  expect(mirror.db.prepare("SELECT value FROM independent").pluck().get()).toBe("after-trigger");
});
