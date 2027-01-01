import { expect, it, vi } from "vitest";
import { must } from "../../../test-support";
import DatabaseItemTable from "../database-item";
import PluginDataTable from "../plugin-data";
import PluginKvTable from "../plugin-kv";
import DataTableTable from "../data-table";
import type { PluginTableWrite } from "@tau/plugins";
import { restoreTableOperation } from "../plugin-table-api";
import {
  db,
  scope,
  write,
  books,
  currentRows,
  getTable,
  latestDeletion,
} from "./plugin-table-fixture";

vi.mock("electron");
vi.mock("../../video-note-index-queue");

it("只授权写入可建表并凭回执继续追加，不能读取、删行或凭重放恢复撤销的授权", () => {
  scope.permissions = ["tables:write"];
  const receipt = write("import", books());
  const { tableId, fieldIds, rows, schemaRevision } = receipt;
  const append: PluginTableWrite = {
    action: "rows.apply",
    tableId,
    input: {
      expectedSchemaRevision: schemaRevision,
      changes: [{ op: "create", cells: { [fieldIds.name]: "小城三月" } }],
    },
  };
  const added = write("batch-2", append);
  expect(write("batch-2", append).rows).toEqual(added.rows);
  expect(write("import", books()).tableId).toBe(tableId);
  expect(() => write("import", books("不同的导入"))).toThrow();
  expect(() => currentRows(tableId)).toThrow();
  expect(() =>
    write("remove", {
      action: "rows.apply",
      tableId,
      input: {
        expectedSchemaRevision: schemaRevision,
        changes: [{ op: "delete", rowId: rows[0].id, expectedRevision: rows[0].revision }],
      },
    })
  ).toThrow();
  expect(DatabaseItemTable.list(db).map(item => [item.title, item.rowCount])).toEqual([
    ["书单", 3],
  ]);

  scope.permissions = ["tables:read"];
  expect(() => write("import", books())).toThrow();
  expect(() => write("new", append)).toThrow();
  expect(currentRows(tableId).items).toHaveLength(3);
});

it("并发改行后过期删除使整个混合批次回滚，不产生部分修改、删除记录或成功回执", () => {
  const { tableId, fieldIds, rows, schemaRevision } = write("init", books());
  const [first, second] = rows;
  const update = (row: typeof first, title: string) => ({
    op: "update" as const,
    rowId: row.id,
    expectedRevision: row.revision,
    cells: { [fieldIds.name]: title },
  });
  const request = (
    changes: Extract<PluginTableWrite, { action: "rows.apply" }>["input"]["changes"]
  ): PluginTableWrite => ({
    action: "rows.apply",
    tableId,
    input: { expectedSchemaRevision: schemaRevision, changes },
  });
  write("concurrent", request([update(second, "保留新值")]));
  const before = currentRows(tableId);
  expect(() =>
    write(
      "mixed",
      request([
        update(first, "不应生效"),
        { op: "delete", rowId: second.id, expectedRevision: second.revision },
      ])
    )
  ).toThrow();
  expect(currentRows(tableId)).toEqual(before);
  expect(latestDeletion()).toBe(0);
  const fresh = must(before.items.find(row => row.id === second.id));
  write(
    "mixed",
    request([
      update(first, "保留修改"),
      { op: "delete", rowId: fresh.id, expectedRevision: fresh.revision },
    ])
  );
  const deletion = latestDeletion();
  restoreTableOperation(db, deletion);
  expect(
    currentRows(tableId)
      .items.map(row => row.cells[fieldIds.name])
      .sort()
  ).toEqual(["保留修改", "保留新值"].sort());
  expect(() => restoreTableOperation(db, deletion)).toThrow();
});

it("字段无损约束保留前导零，删列后新增行不继承已删除的旧值", () => {
  const { tableId, fieldIds, rows } = write("init", books());
  const table = getTable(tableId);
  const field = must(table.fields.find(value => value.id === fieldIds.code));
  const version = { fieldId: field.id, expectedDataRevision: field.dataRevision };
  expect(() =>
    write("lossy", {
      action: "fields.apply",
      tableId,
      input: {
        expectedSchemaRevision: table.schemaRevision,
        changes: [{ op: "convert", ...version, type: "number" }],
      },
    })
  ).toThrow();
  expect(currentRows(tableId).items.find(row => row.id === rows[0].id)?.cells[field.id]).toBe(
    "001"
  );
  const removed = write("remove", {
    action: "fields.apply",
    tableId,
    input: {
      expectedSchemaRevision: table.schemaRevision,
      changes: [{ op: "delete", ...version }],
    },
  });
  expect(getTable(tableId).fields.some(value => value.id === field.id)).toBe(false);
  const added = write("append", {
    action: "rows.apply",
    tableId,
    input: {
      expectedSchemaRevision: removed.schemaRevision,
      changes: [{ op: "create", cells: { [fieldIds.name]: "新增" } }],
    },
  });
  restoreTableOperation(db, latestDeletion());
  const after = currentRows(tableId).items;
  expect(after.find(row => row.id === rows[1].id)?.cells[field.id]).toBe("002");
  expect(must(after.find(row => row.id === added.rows[0].id)).cells[field.id]).toBeNull();
});

it("恢复视图时依赖的字段已删则不创建副本，恢复字段后仍可按原凭据重试", () => {
  const { tableId, fieldIds } = write("schedule", {
    action: "create",
    input: {
      title: "计划",
      fields: [
        { key: "title", title: "任务", type: "text", primary: true },
        { key: "deadline", type: "date", title: "截止日期" },
      ],
      views: [
        {
          key: "calendar",
          type: "calendar",
          name: "计划日历",
          config: { viewOptions: { calendar: { dateColumnId: "deadline" } } },
        },
      ],
    },
  });
  const table = getTable(tableId);
  const calendar = must(table.views.find(view => view.type === "calendar"));
  write("drop-calendar", {
    action: "views.apply",
    tableId,
    input: {
      expectedSchemaRevision: table.schemaRevision,
      changes: [{ op: "delete", viewId: calendar.id, expectedRevision: calendar.revision }],
    },
  });
  const viewDeletion = latestDeletion();
  const after = getTable(tableId);
  const deadline = must(after.fields.find(field => field.id === fieldIds.deadline));
  write("drop-deadline", {
    action: "fields.apply",
    tableId,
    input: {
      expectedSchemaRevision: after.schemaRevision,
      changes: [
        { op: "delete", fieldId: deadline.id, expectedDataRevision: deadline.dataRevision },
      ],
    },
  });
  const fieldDeletion = latestDeletion();
  expect(() => restoreTableOperation(db, viewDeletion)).toThrow();
  expect(DatabaseItemTable.list(db).map(item => item.title)).toEqual(["计划"]);
  expect(getTable(tableId).views.some(view => view.type === "calendar")).toBe(false);
  restoreTableOperation(db, fieldDeletion);
  restoreTableOperation(db, viewDeletion);
  expect(getTable(tableId).views.filter(view => view.type === "calendar")).toMatchObject([
    { name: "计划日历", config: { viewOptions: { calendar: { dateColumnId: deadline.id } } } },
  ]);
});

it("建立双向关联后任一端引用失效，整次修改不保留单向结果", () => {
  const target = write("private", books("目标表"));
  const source = write("public", books("来源表"));
  const { tableId } = source;
  const relation = write("link", {
    action: "fields.apply",
    tableId,
    input: {
      expectedSchemaRevision: source.schemaRevision,
      changes: [
        {
          op: "create",
          field: {
            key: "related",
            title: "关联",
            type: "relation",
            config: { targetTableId: target.tableId, reverseTitle: "反向" },
          },
        },
      ],
    },
  });
  const fieldId = relation.fieldIds.related;
  const link = (ids: string[]): PluginTableWrite => {
    const page = currentRows(tableId);
    const row = must(page.items.find(row => row.id === source.rows[0].id));
    return {
      action: "rows.apply",
      tableId,
      input: {
        expectedSchemaRevision: page.schemaRevision,
        changes: [
          {
            op: "update",
            rowId: row.id,
            expectedRevision: row.revision,
            cells: { [fieldId]: ids },
          },
        ],
      },
    };
  };
  write("set", link([target.rows[0].id]));
  const before = currentRows(target.tableId);
  expect(JSON.stringify(before)).toContain(source.rows[0].id);
  const original = currentRows(tableId);
  expect(() => write("invalid", link(["missing"]))).toThrow();
  expect(currentRows(target.tableId)).toEqual(before);
  expect(currentRows(tableId)).toEqual(original);
});

it("同一插件还有上百条较新的删除记录时，七天内最早删除的表仍可从列表恢复", () => {
  const item = write("oldest", books("第一张"));
  write("remove", {
    action: "entries.delete",
    entryId: must(item.entryId),
    expectedRevision: must(item.entryRevision),
  });
  const insert = db.prepare(
    "INSERT INTO plugin_operations(plugin_id,entity,entity_id,title,action,payload,create_time) VALUES(?, 'card', ?, '卡片', 'delete', '{}', ?)"
  );
  for (let i = 0; i < 100; i++) insert.run(scope.pluginId, String(i), Date.now());
  const record = must(PluginDataTable.operations(db, scope).find(row => row.title === "第一张"));
  PluginDataTable.restore(db, { databaseName: db.name, id: record.id });
  expect(
    currentRows(item.tableId)
      .items.map(row => row.id)
      .sort()
  ).toEqual(item.rows.map(row => row.id).sort());
});

it("最近删除按原插件列出，清除私有数据后仍能原位恢复，超过七天才回收最后一处持有", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const start = Date.UTC(2027, 0, 1);
  const day = 86400000;
  vi.setSystemTime(start);
  const kept = write("kept", books("要恢复"));
  const expired = write("expired", books("过期"));
  for (const item of [kept, expired]) {
    write("delete-" + item.tableId, {
      action: "entries.delete",
      entryId: must(item.entryId),
      expectedRevision: must(item.entryRevision),
    });
  }
  PluginKvTable.clear(db, scope);
  const commands = PluginDataTable.getListenEvents();
  const log = () => commands["plugin-data:operations"](db, scope);
  const keptId = must(log().find(item => item.title === "要恢复")).id;
  const expiredId = must(log().find(item => item.title === "过期")).id;
  expect(commands["plugin-data:operations"](db, { ...scope, pluginId: "other" })).toEqual([]);
  vi.setSystemTime(start + 6 * day);
  expect(DataTableTable.collectPendingTables(db, { now: Date.now(), graceMs: day })).toBe(0);
  expect(commands["plugin-data:restore"](db, { databaseName: db.name, id: keptId })).toMatchObject({
    entity: "table",
  });
  expect(
    currentRows(kept.tableId)
      .items.map(row => row.id)
      .sort()
  ).toEqual(kept.rows.map(row => row.id).sort());
  vi.setSystemTime(start + 7 * day + 1);
  expect(() =>
    commands["plugin-data:restore"](db, { databaseName: db.name, id: expiredId })
  ).toThrow();
  expect(DataTableTable.collectPendingTables(db, { now: Date.now(), graceMs: day })).toBe(1);
  expect(log()).toEqual([]);
  expect(db.prepare("SELECT count(*) FROM plugin_table_deletions").pluck().get()).toBe(0);
  expect(DatabaseItemTable.list(db).map(item => item.title)).toEqual(["要恢复"]);
});

it("删除最后一个独立入口后只允许重放删除回执，原建表请求不能认领已删除的表", () => {
  const input = books();
  const created = write("create", input);
  const remove: PluginTableWrite = {
    action: "entries.delete",
    entryId: must(created.entryId),
    expectedRevision: must(created.entryRevision),
  };
  const receipt = write("remove", remove);
  const history = latestDeletion();
  expect(write("remove", remove)).toEqual(receipt);
  expect(latestDeletion()).toBe(history);
  expect(() => write("create", input)).toThrow(/PLUGIN_CONFLICT/);
  expect(DatabaseItemTable.list(db)).toEqual([]);
});

it("新行删除后重放追加请求报冲突，重放删除不重复生成恢复记录", () => {
  const { tableId, fieldIds, schemaRevision } = write("init", books());
  const insert: PluginTableWrite = {
    action: "rows.apply",
    tableId,
    input: {
      expectedSchemaRevision: schemaRevision,
      changes: [{ op: "create", cells: { [fieldIds.name]: "追加书目" } }],
    },
  };
  const {
    rows: [row],
  } = write("append", insert);
  const remove: PluginTableWrite = {
    action: "rows.apply",
    tableId,
    input: {
      expectedSchemaRevision: schemaRevision,
      changes: [{ op: "delete", rowId: row.id, expectedRevision: row.revision }],
    },
  };
  const receipt = write("remove", remove);
  const history = latestDeletion();
  expect(write("remove", remove)).toEqual(receipt);
  expect(latestDeletion()).toBe(history);
  expect(() => write("append", insert)).toThrow(/PLUGIN_CONFLICT/);
  expect(
    currentRows(tableId)
      .items.map(item => item.cells[fieldIds.name])
      .sort()
  ).toEqual(["边城", "围城"].sort());
});

function selfRelation() {
  const initial = write("init", books());
  const {
    tableId,
    fieldIds,
    rows: [first, second],
  } = initial;
  const link = write("relation", {
    action: "fields.apply",
    tableId,
    input: {
      expectedSchemaRevision: initial.schemaRevision,
      changes: [
        {
          op: "create",
          field: {
            key: "next",
            type: "relation",
            title: "后续阅读",
            config: { targetTableId: tableId, limit: "one" },
          },
        },
      ],
    },
  });
  const nextId = link.fieldIds.next;
  const {
    rows: [third],
  } = write("third", {
    action: "rows.apply",
    tableId,
    input: {
      expectedSchemaRevision: link.schemaRevision,
      changes: [{ op: "create", cells: { [fieldIds.name]: "第三本" } }],
    },
  });
  const setNext = (target: string, deleteSecond: boolean): PluginTableWrite => {
    const page = currentRows(tableId);
    const row = (id: string) => must(page.items.find(item => item.id === id));
    const remove = {
      op: "delete" as const,
      rowId: second.id,
      expectedRevision: row(second.id).revision,
    };
    return {
      action: "rows.apply",
      tableId,
      input: {
        expectedSchemaRevision: page.schemaRevision,
        changes: [
          {
            op: "update",
            rowId: first.id,
            expectedRevision: row(first.id).revision,
            cells: { [nextId]: [target] },
          },
          ...(deleteSecond ? [remove] : []),
        ],
      },
    };
  };
  return { tableId, first, second, third, nextId, setNext };
}

it("同批改投另一条自关联并删除旧目标，恢复旧目标保留用户指定的新关联", () => {
  const { tableId, first, second, third, nextId, setNext } = selfRelation();
  write("initial-link", setNext(second.id, false));
  write("replace-and-delete", setNext(third.id, true));
  const links = () =>
    must(currentRows(tableId).items.find(row => row.id === first.id)).cells[nextId];
  expect(links()).toEqual([third.id]);
  expect(currentRows(tableId).items.some(row => row.id === second.id)).toBe(false);
  restoreTableOperation(db, latestDeletion());
  expect(currentRows(tableId).items.some(row => row.id === second.id)).toBe(true);
  expect(links()).toEqual([third.id]);
});

it("自关联显式指向同批删除目标时整批拒绝，不能静默清空该引用", () => {
  const { tableId, second, setNext } = selfRelation();
  const before = currentRows(tableId);
  expect(() => write("inconsistent", setNext(second.id, true))).toThrow();
  expect(currentRows(tableId)).toEqual(before);
  expect(latestDeletion()).toBe(0);
});

it("重排后同批修改视图名称不应撤销刚提交的排序", () => {
  const { tableId } = write("init", books());
  const initial = getTable(tableId);
  write("add", {
    action: "views.apply",
    tableId,
    input: {
      expectedSchemaRevision: initial.schemaRevision,
      changes: [
        { op: "create", view: { type: "gallery", name: "A" } },
        { op: "create", view: { type: "gallery", name: "B" } },
      ],
    },
  });
  const table = getTable(tableId);
  const first = must(table.views.at(-1));
  const order = table.views.map(view => view.id).reverse();
  write("move", {
    action: "views.apply",
    tableId,
    input: {
      expectedSchemaRevision: table.schemaRevision,
      changes: [
        { op: "reorder", ids: order, expectedOrderRevision: table.viewOrderRevision },
        {
          op: "update",
          viewId: first.id,
          expectedRevision: first.revision,
          patch: { name: "最前" },
        },
      ],
    },
  });
  const saved = getTable(tableId);
  expect(saved.views.map(view => view.id)).toEqual(order);
  expect(saved.views[0].name).toBe("最前");
});

it("恢复行列时回到保存视图原有位置，保留删除后修改的视图名称", () => {
  const { tableId, fieldIds, rows } = write("init", {
    action: "create",
    input: {
      title: "顺序",
      fields: [
        { key: "name", title: "名称", type: "text", primary: true },
        { key: "code", title: "编号", type: "text" },
        { key: "tag", title: "标记", type: "text" },
      ],
      rows: ["A", "B", "C"].map(name => ({ cells: { name } })),
    },
  });
  const rowOrder = rows.map(row => row.id).reverse();
  const columnOrder = [fieldIds.tag, fieldIds.code, fieldIds.name];
  const modify = (name: string, config?: Record<string, string[]>) => {
    const {
      schemaRevision,
      views: [view],
    } = getTable(tableId);
    write(name, {
      action: "views.apply",
      tableId,
      input: {
        expectedSchemaRevision: schemaRevision,
        changes: [
          {
            op: "update",
            viewId: view.id,
            expectedRevision: view.revision,
            patch: config ? { name, config } : { name },
          },
        ],
      },
    });
  };
  modify("逆序", { rowOrder, columnOrder });
  write("remove-row", {
    action: "rows.apply",
    tableId,
    input: {
      expectedSchemaRevision: getTable(tableId).schemaRevision,
      changes: [{ op: "delete", rowId: rows[1].id, expectedRevision: rows[1].revision }],
    },
  });
  const deletedRow = latestDeletion();
  const remaining = getTable(tableId);
  const field = must(remaining.fields.find(field => field.id === fieldIds.code));
  write("remove-column", {
    action: "fields.apply",
    tableId,
    input: {
      expectedSchemaRevision: remaining.schemaRevision,
      changes: [{ op: "delete", fieldId: field.id, expectedDataRevision: field.dataRevision }],
    },
  });
  expect(getTable(tableId).views[0].config).toMatchObject({
    rowOrder: [rows[2].id, rows[0].id],
    columnOrder: [fieldIds.tag, fieldIds.name],
  });
  modify("新的视图名");
  restoreTableOperation(db, latestDeletion());
  restoreTableOperation(db, deletedRow);
  expect(getTable(tableId).views[0]).toMatchObject({
    name: "新的视图名",
    config: { rowOrder, columnOrder },
  });
});
