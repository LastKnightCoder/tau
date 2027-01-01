import { expect, it, vi } from "vitest";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import ContentTable from "../content";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import { must } from "../../../test-support";
import { ContentDocumentTable } from "../content-document";
import DatabaseItemTable from "../database-item";
import PluginKvTable from "../plugin-kv";
import DataTableTable from "../data-table";
import type { PluginTableRow, PluginTableRowsPage } from "@tau/plugins";
import { runTableRequest, tableChanges } from "../plugin-table-api";
import { db, scope, write, read, books, currentRows, getTable } from "./plugin-table-fixture";

vi.mock("electron");
vi.mock("../../video-note-index-queue");

it("旧资料库中未绑定过正文的独立表，首次嵌入后仍能按此前读到的身份写入", () => {
  ContentIdentityTable.establishBaseline(db);
  const { dataTableId } = DatabaseItemTable.create(db, {
    title: "历史书单",
    initialData: {
      columns: [{ id: "name", title: "书名", type: "text", isPrimary: true }],
      rows: [],
    },
  });
  // 模拟旧版在资料库基线建立之后创建独立条目时尚未分配实体身份。
  db.prepare("DELETE FROM entity_identities WHERE entity_kind='data-table' AND local_id=?").run(
    dataTableId
  );
  const initial = tableChanges(db, { ...scope, request: { domains: ["table"] } });
  const tableId = must(initial.items[0]).id;
  const original = getTable(tableId);
  const reference = ContentIdentityTable.reference(db, "data-table", dataTableId);
  expect(ContentIdentityTable.resolve(db, reference)).toBe(dataTableId);
  expect(
    tableChanges(db, {
      ...scope,
      request: { domains: ["table"], cursor: must(initial.checkpoint) },
    }).items
  ).toEqual([]);
  write("append", {
    action: "rows.apply",
    tableId,
    input: {
      expectedSchemaRevision: original.schemaRevision,
      changes: [{ op: "create", cells: { name: "边城" } }],
    },
  });
  expect(currentRows(tableId).items.map(row => row.cells.name)).toEqual(["边城"]);
});

it("两端各自绑定旧表后，使用另一端仍有效的身份读到的行版本和条目均可提交", () => {
  ContentIdentityTable.establishBaseline(db);
  DatabaseItemTable.create(db, {
    title: "历史书单",
    initialData: {
      columns: [{ id: "name", title: "书名", type: "text", isPrimary: true }],
      rows: [{ id: "r1", name: "初版" }],
    },
  });
  db.prepare("UPDATE entity_identities SET entity_id=? WHERE entity_kind='data-table'").run(
    "ffffffff-ffff-4fff-bfff-ffffffffffff"
  );
  const list = () => read<{ items: { id: string }[] }>({ action: "query", query: {} }).items;
  const tableId = must(list()[0]).id;
  const changes = (cursor?: string) =>
    tableChanges(db, { ...scope, request: { domains: ["table"], cursor } });
  const checkpoint = must(changes().checkpoint);
  db.prepare(`INSERT INTO entity_identities(entity_kind,entity_id,local_id,created_at)
    SELECT 'data-table',?,id,create_time FROM data_tables`).run(
    "00000000-0000-4000-8000-000000000000"
  );
  expect(() => changes(checkpoint)).toThrow(/PLUGIN_TABLE_RESET:history-replaced/);
  expect(changes().items).toEqual([
    expect.objectContaining({ id: must(list()[0]).id, operation: "upsert" }),
  ]);
  const table = getTable(tableId);
  const row = read<PluginTableRow>({ action: "rows.get", tableId, rowId: "r1" });
  write("edit", {
    action: "rows.apply",
    tableId,
    input: {
      expectedSchemaRevision: table.schemaRevision,
      changes: [
        { op: "update", rowId: row.id, expectedRevision: row.revision, cells: { name: "再版" } },
      ],
    },
  });
  const entry = must(table.entry);
  write("rename", {
    action: "entries.update",
    entryId: entry.id,
    expectedRevision: entry.revision,
    patch: { title: "改名书单" },
  });
  const [merged] = list();
  expect(getTable(merged.id).title).toBe("改名书单");
  expect(currentRows(merged.id).items.map(row => row.cells.name)).toEqual(["再版"]);
});

it("读取授权覆盖当前资料库所有普通表，但排除查询表和切库前的调用", () => {
  const { tableId } = write("one", books());
  const other = write("two", books("另一个书单"));
  DatabaseItemTable.create(db, {
    title: "查询",
    query: { version: 1, language: "dsl", code: "FROM articles" },
  });
  const list = () =>
    read<{ items: { id: string }[] }>({ action: "query", query: {} }).items.map(item => item.id);
  expect(list().sort()).toEqual([tableId, other.tableId].sort());
  expect(() =>
    runTableRequest(db, { ...scope, databaseName: "other", request: { action: "get", tableId } })
  ).toThrow();
});

it("旧行游标和变化检查点不能跨插件续用，变化补读也覆盖原生编辑", () => {
  const { tableId, fieldIds, rows } = write("one", books());
  write("two", books("另一张表"));
  const changes = (cursor?: string) =>
    tableChanges(db, { ...scope, request: { domains: ["table"], cursor } });
  const query = (cursor?: string) =>
    read<PluginTableRowsPage>({ action: "rows.query", tableId, query: { limit: 1, cursor } });
  const old = must(changes().checkpoint);
  const table = must(DatabaseItemTable.list(db).find(item => item.title === "书单"));
  DataTableTable.patchRow(db, {
    tableId: table.dataTableId,
    rowId: rows[0].id,
    expected: { [fieldIds.name]: "边城" },
    patch: { [fieldIds.name]: "新的名字" },
  });
  const next = changes(old);
  expect(next.items).toContainEqual(expect.objectContaining({ id: tableId, operation: "upsert" }));
  const page = must(query().cursor);
  const checkpoint = must(next.checkpoint);
  const other = { ...scope, pluginId: "other" };
  expect(() =>
    runTableRequest(db, {
      ...other,
      request: { action: "rows.query", tableId, query: { limit: 1, cursor: page } },
    })
  ).toThrow();
  expect(() =>
    tableChanges(db, { ...other, request: { domains: ["table"], cursor: checkpoint } })
  ).toThrow();
  scope.permissions = ["calendar:read"];
  expect(() => changes(checkpoint)).toThrow();
});

it("快照分页期间新建的表会在检查点前补齐，清除本插件数据不能干扰另一插件的检查点", () => {
  const first = write("first", books("第一张"));
  const second = write("second", books("第二张"));
  const page = (cursor?: string, pluginId = scope.pluginId) =>
    tableChanges(db, { ...scope, pluginId, request: { domains: ["table"], limit: 1, cursor } });
  const started = page();
  expect(started.hasMore).toBe(true);
  expect(started.checkpoint).toBeUndefined();
  const extra = write("extra", books("第三张"));
  const next = page(started.cursor);
  expect(next.checkpoint).toBeUndefined();
  const late = write("late", books("第四张"));
  const end = page(next.cursor);
  expect([...started.items, ...next.items, ...end.items].map(item => item.id).sort()).toEqual(
    [first.tableId, second.tableId, extra.tableId].sort()
  );
  expect(end.hasMore).toBe(false);
  const cursor = must(end.checkpoint);
  const incremental = page(cursor);
  expect(incremental.items).toEqual([
    expect.objectContaining({ id: late.tableId, operation: "upsert" }),
  ]);
  expect(page(must(incremental.checkpoint)).items).toEqual([]);
  const other = page(undefined, "journal");
  PluginKvTable.clear(db, scope);
  expect(() => page(cursor)).toThrow();
  expect(() => write("first", books("第一张"))).toThrow(/PLUGIN_CONFLICT/);
  expect(page(other.cursor, "journal").items).toHaveLength(1);
  expect(
    DatabaseItemTable.list(db)
      .map(item => item.title)
      .sort()
  ).toEqual(["第一张", "第二张", "第三张", "第四张"].sort());
});

it("创建时的局部选项和看板分组绑定稳定字段，按回执追加的同选项记录在视图中一起命中", () => {
  const { tableId, schemaRevision, fieldIds, optionIds, viewIds } = write("init", {
    action: "create",
    input: {
      title: "书单",
      fields: [
        { key: "title", title: "书名", type: "text", primary: true },
        {
          key: "status",
          title: "进度",
          type: "select",
          options: [
            { key: "reading", name: "在读" },
            { key: "done", name: "读完" },
          ],
        },
      ],
      rows: [
        { cells: { title: "乡土中国", status: "reading" } },
        { cells: { title: "已读书目", status: "done" } },
      ],
      views: [{ key: "board", name: "阅读进度", type: "kanban", groupBy: "status" }],
    },
  });
  const { title, status } = fieldIds;
  write("append", {
    action: "rows.apply",
    tableId,
    input: {
      expectedSchemaRevision: schemaRevision,
      changes: [{ op: "create", cells: { [title]: "边城", [status]: optionIds.status.reading } }],
    },
  });
  const view = must(getTable(tableId).views.find(view => view.id === viewIds.board));
  expect(view.config).toMatchObject({ viewOptions: { kanban: { groupColumnId: status } } });
  const page = read<PluginTableRowsPage>({
    action: "rows.query",
    tableId,
    query: {
      viewId: viewIds.board,
      fields: [title],
      filter: { fieldId: status, op: "equals", value: optionIds.status.reading },
    },
  });
  expect(page.items.map(row => row.cells[title]).sort()).toEqual(["乡土中国", "边城"].sort());
});

it("仅行详情发生变化也会推进变化检查点、使旧行分页失效并拒绝按旧版本删行", async () => {
  ContentIdentityTable.establishBaseline(db);
  const {
    tableId,
    rows: [first],
    schemaRevision,
  } = write("init", books());
  const contract = await prepareContentContract("host.paragraph", {
    type: "paragraph",
    kind: "block",
    dataVersion: 1,
  });
  const body = (text: string) => ({
    content: [
      {
        type: "paragraph" as const,
        collabId: "body",
        tauContract: contract.id,
        children: [{ type: "formatted" as const, text }],
      },
    ],
    contracts: { [contract.id]: contract.contract },
  });
  const contentId = ContentTable.createPendingContent(db, body("原详情"));
  const id = must(DatabaseItemTable.list(db)[0]).dataTableId;
  DataTableTable.applyChanges(db, {
    id,
    rows: { upsert: [{ id: first.id, detailContentId: contentId }], remove: [] },
  });
  const before = must(currentRows(tableId).items.find(row => row.id === first.id));
  const page = (cursor?: string) =>
    read<PluginTableRowsPage>({ action: "rows.query", tableId, query: { limit: 1, cursor } });
  const oldCursor = must(page().cursor);
  const changes = (cursor?: string) =>
    tableChanges(db, { ...scope, request: { domains: ["table"], cursor } });
  const checkpoint = must(changes().checkpoint);
  ContentTable.updateContent(db, contentId, {
    ...body("用户更新的详情"),
    expectedRevision: must(ContentDocumentTable.read(db, contentId)).revision,
  });
  const updated = changes(checkpoint);
  expect(updated.items).toContainEqual(
    expect.objectContaining({ operation: "upsert", id: tableId })
  );
  expect(changes(must(updated.checkpoint)).items).toEqual([]);
  expect(() => page(oldCursor)).toThrow(/PLUGIN_CONFLICT/);
  const fresh = must(currentRows(tableId).items.find(row => row.id === first.id));
  expect(fresh.cells).toEqual(before.cells);
  expect(fresh.revision).not.toBe(before.revision);
  expect(() =>
    write("stale", {
      action: "rows.apply",
      tableId,
      input: {
        expectedSchemaRevision: schemaRevision,
        changes: [{ op: "delete", rowId: first.id, expectedRevision: before.revision }],
      },
    })
  ).toThrow(/PLUGIN_CONFLICT/);
});

it("保存的关联排序按目标标题排列，目标改名后旧分页不能与新版结果混读", () => {
  DatabaseItemTable.create(db, {
    title: "作者",
    initialData: {
      columns: [{ id: "name", title: "姓名", type: "text", isPrimary: true }],
      rows: [
        { id: "a", name: "Zoe" },
        { id: "z", name: "Alan" },
      ],
    },
  });
  const target = must(
    read<{ items: { id: string }[] }>({ action: "query", query: { text: "作者" } }).items[0]
  );
  const { tableId, rows, viewIds } = write("books", {
    action: "create",
    input: {
      title: "书单",
      fields: [
        { key: "name", title: "书名", type: "text", primary: true },
        { key: "author", title: "作者", type: "relation", config: { targetTableId: target.id } },
      ],
      rows: [{ cells: { name: "甲", author: ["a"] } }, { cells: { name: "乙", author: ["z"] } }],
      views: [
        {
          key: "sorted",
          name: "作者顺序",
          type: "table",
          config: { sorts: [{ id: "sort", fieldId: "author", direction: "asc", priority: 0 }] },
        },
      ],
    },
  });
  const page = (cursor?: string) =>
    read<PluginTableRowsPage>({
      action: "rows.query",
      tableId,
      query: { viewId: viewIds.sorted, limit: 1, cursor },
    });
  const before = page();
  expect(before.items[0].id).toBe(rows[1].id);
  const author = must(currentRows(target.id).items.find(row => row.id === "a"));
  write("rename", {
    action: "rows.apply",
    tableId: target.id,
    input: {
      expectedSchemaRevision: getTable(target.id).schemaRevision,
      changes: [
        {
          op: "update",
          rowId: author.id,
          expectedRevision: author.revision,
          cells: { name: "Aaron" },
        },
      ],
    },
  });
  const cursor = must(before.cursor);
  expect(() => page(cursor)).toThrow(/PLUGIN_CONFLICT/);
  expect(page().items[0].id).toBe(rows[0].id);
});

it("关联附件仅展示显式名称，间接公式和查找引用不会把没有名称的路径当成展示名", () => {
  const target = write("library", {
    action: "create",
    input: {
      title: "附件表",
      fields: [
        { key: "name", type: "text", title: "名称", primary: true },
        { key: "file", type: "attachment", title: "附件" },
      ],
      rows: [{ cells: { name: "文件" } }],
    },
  });
  DataTableTable.applyChanges(db, {
    id: must(DatabaseItemTable.list(db)[0]).dataTableId,
    rows: {
      remove: [],
      upsert: [
        {
          id: target.rows[0].id,
          [target.fieldIds.file]: [
            { id: "first", filePath: "/private/unnamed.dat" },
            { id: "second", filePath: "/private/other.dat", fileName: "公开名称" },
          ],
        },
      ],
    },
  });
  const source = write("source", {
    action: "create",
    input: {
      title: "关联",
      fields: [
        { key: "title", title: "标题", type: "text", primary: true },
        { key: "ref", title: "引用", type: "relation", config: { targetTableId: target.tableId } },
        {
          key: "label",
          title: "附件名",
          type: "lookup",
          config: { relationColumnId: "ref", targetColumnId: target.fieldIds.file, op: "show" },
        },
        { key: "copy", title: "公式", type: "formula", config: { source: "[附件名]" } },
      ],
      rows: [{ cells: { title: "间接读取", ref: [target.rows[0].id] } }],
    },
  });
  const cells = currentRows(source.tableId).items[0].cells;
  expect(cells[source.fieldIds.label]).toEqual(["公开名称"]);
  expect(cells[source.fieldIds.copy]).toBe("公开名称");
});

it("多条件视图优先按保存的优先级排序，同值时才采用次条件", () => {
  const { tableId, rows, viewIds } = write("init", {
    action: "create",
    input: {
      title: "分组",
      fields: [
        { key: "name", title: "名称", type: "text", primary: true },
        { key: "team", title: "组别", type: "text" },
      ],
      rows: [
        { cells: { name: "A", team: "2" } },
        { cells: { name: "C", team: "1" } },
        { cells: { name: "B", team: "1" } },
      ],
      views: [
        {
          key: "rank",
          name: "排名",
          type: "table",
          config: {
            sorts: [
              { id: "secondary", fieldId: "name", direction: "asc", priority: 1 },
              { id: "primary", fieldId: "team", direction: "asc", priority: 0 },
            ],
          },
        },
      ],
    },
  });
  const page = read<PluginTableRowsPage>({
    action: "rows.query",
    tableId,
    query: { viewId: viewIds.rank },
  });
  expect(page.items.map(row => row.id)).toEqual([rows[2].id, rows[1].id, rows[0].id]);
});

it("纯日期列按日历日筛选，区间包含目标日时命中，不混入相邻日期", () => {
  const { tableId, fieldIds, rows } = write("dates", {
    action: "create",
    input: {
      title: "日程",
      fields: [
        { key: "title", title: "名称", type: "text", primary: true },
        { key: "range", title: "日期", type: "date", config: { isRange: true } },
      ],
      rows: [
        { cells: { title: "跨月", range: { start: "2028-02-28", end: "2028-03-01" } } },
        { cells: { title: "三月", range: "2028-03-01" } },
      ],
    },
  });
  const page = read<PluginTableRowsPage>({
    action: "rows.query",
    tableId,
    query: { filter: { fieldId: fieldIds.range, op: "equals", value: "2028-02-29" } },
  });
  expect(page.items.map(row => row.id)).toEqual([rows[0].id]);
});
