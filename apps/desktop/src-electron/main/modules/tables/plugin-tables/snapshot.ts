import { isDeepStrictEqual } from "node:util";
import type { DataTable, ColumnDef, RowData } from "@tau/shared/database-types";
import { collectContentRefs, storedFieldModels } from "@tau/database/model";
import DataTables from "../data-table";
import Items from "../database-item";
import Operation from "../operation";
import { getNextModuleEntityId } from "../module-entity-id";
import Views from "../data-table-view";
import { restoreRowReferences } from "../data-table-relations";
import { assertStructure } from "./fields";
import { validateView } from "./views";
import { relation } from "./cells";
import { check, conflict, liveTable, object, viewKey, type Db } from "./model";
import type { TableAccess, TableDeletion, TableSnapshot } from "./types";

function tableRecord(table: DataTable, columns: ColumnDef[], rows: RowData[]) {
  return {
    id: table.id,
    create_time: table.createTime,
    update_time: table.updateTime,
    columns: JSON.stringify(columns),
    rows: JSON.stringify(rows),
  };
}

function compact(
  table: DataTable,
  owner: number,
  kind: TableDeletion["kind"],
  removed: Set<string>
) {
  const links = table.columns.filter(
    col => col.type === "relation" && relation(col).targetTableId === owner
  );
  const columns = table.id === owner ? table.columns : links;
  const keep = new Set(links.map(c => c.id));
  if (kind === "fields" && table.id === owner) for (const id of removed) keep.add(id);
  const rows = table.rows.map(row => {
    if (kind === "rows" && table.id === owner && removed.has(row.id)) return row;
    return Object.fromEntries(
      Object.entries(row).filter(([key]) => key === "id" || keep.has(key))
    ) as RowData;
  });
  return tableRecord(table, columns, rows);
}

/** 用存储层相同的行与列形状保留引用，让同步重映射嵌入值，避免保存未删除的普通单元格。 */
export function deletionSnapshot(
  db: Db,
  table: DataTable,
  kind: TableDeletion["kind"],
  ids: string[],
  others: number[] = []
) {
  const selected = new Set(ids);
  const before: TableSnapshot = {},
    after: TableSnapshot = {};
  const title = db
    .prepare("SELECT title FROM database_item WHERE data_table_id=? ORDER BY id LIMIT 1")
    .pluck()
    .get(table.id);
  const sources = [...new Set([table.id, ...others])];
  const capture = (original?: DataTable) =>
    sources.map(id =>
      compact(id === original?.id ? original : liveTable(db, id), table.id, kind, selected)
    );
  if (kind === "entry") {
    before.database_item = [
      object(db.prepare("SELECT * FROM database_item WHERE id=?").get(Number(ids[0]))),
    ];
  } else if (kind === "views") {
    const rows = db
      .prepare("SELECT * FROM data_table_views WHERE table_id=?")
      .all(table.id) as Record<string, unknown>[];
    before.data_table_views = rows.filter(row => selected.has(viewKey(db, Views.parse(row))));
  } else {
    before.data_tables = capture(table);
    const orderKey = kind === "rows" ? "rowOrder" : "columnOrder";
    const views = db
      .prepare("SELECT * FROM data_table_views WHERE table_id=?")
      .all(table.id) as Record<string, unknown>[];
    before.data_table_views = views.map(raw => {
      const view = Views.parse(raw);
      const config = Views.ensureViewConfigIncludesColumnsAndRows(
        view.config,
        table.columns,
        table.rows
      );
      return { ...raw, config: JSON.stringify({ [orderKey]: config[orderKey] }) };
    });
  }
  return (): TableDeletion => {
    if (kind === "rows" || kind === "fields") after.data_tables = capture();
    const result = {
      kind,
      birth: table.createTime,
      tableId: table.id,
      title: typeof title === "string" ? title : "数据表",
      before,
      after,
    };
    check(
      Buffer.byteLength(JSON.stringify(result)) <= 16 * 1024 * 1024,
      "恢复材料过大，请分批删除"
    );
    return result;
  };
}

function restoreEntry(db: Db, snapshot: TableDeletion) {
  const row = snapshot.before.database_item?.[0];
  check(row && row.data_table_id === snapshot.tableId, "独立条目与原表不匹配");
  const id = getNextModuleEntityId(db);
  const item = Items.parse(row);
  const now = Date.now();
  check(DataTables.incrementRefCount(db, item.dataTableId) === 1);
  db.prepare(`INSERT INTO database_item
    (id,create_time,update_time,title,desc,desc_contracts,archived,pinned,data_table_id)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(
    id,
    now,
    now,
    item.title,
    JSON.stringify(item.desc),
    JSON.stringify(item.descContracts ?? {}),
    Number(item.archived),
    Number(item.pinned),
    item.dataTableId
  );
  Operation.insertOperation(db, "database-item", "insert", id, now);
}

function restoreViews(db: Db, table: DataTable, snapshot: TableDeletion) {
  const removed = snapshot.before.data_table_views;
  check(removed?.length);
  for (const raw of removed) {
    const view = Views.parse(raw);
    check(view.tableId === table.id);
    validateView(view, table.columns);
    const config = Views.ensureViewConfigIncludesColumnsAndRows(
      view.config,
      table.columns,
      table.rows
    );
    Views.create(db, {
      tableId: table.id,
      type: view.type,
      name: view.name,
      order: view.order,
      config,
    });
  }
}

function insertMissing<T extends { id: string }>(
  current: T[],
  original: T[],
  deleted: Set<string>
): T[] {
  const present = new Set(current.map(item => item.id));
  const placements = new Map<string, T[]>();
  let prior = "";
  for (const old of original) {
    if (deleted.has(old.id)) {
      if (present.has(old.id)) conflict("原位置已被占用");
      if (!placements.has(prior)) placements.set(prior, []);
      placements.get(prior)?.push(old);
    } else if (present.has(old.id)) prior = old.id;
  }
  return [
    ...(placements.get("") ?? []),
    ...current.flatMap(item => [item, ...(placements.get(item.id) ?? [])]),
  ];
}

function requiredContents(db: Db, columns: ColumnDef[], rows: RowData[]) {
  const refs = collectContentRefs(columns, rows, storedFieldModels);
  for (const row of rows) if (row.detailContentId) refs.set(row.detailContentId, 1);
  const exists = db.prepare("SELECT 1 FROM contents WHERE id=?");
  for (const id of refs.keys()) if (!exists.get(id)) conflict("恢复所需的正文已丢失");
}

function restoreLinks(
  db: Db,
  table: DataTable,
  before: DataTable,
  after: DataTable,
  removed: Set<string>,
  next: DataTable,
  changed: TableAccess["changed"]
) {
  const current = before.id === table.id ? next : liveTable(db, before.id);
  if (current.createTime !== before.createTime) conflict("关联目标已被替换");
  const originals = new Map(before.rows.map(row => [row.id, row]));
  const present = new Map(current.rows.map(row => [row.id, row]));
  const changes = [];
  for (const column of before.columns) {
    if (column.type !== "relation" || relation(column).targetTableId !== table.id) continue;
    const pair = current.columns.find(c => c.id === column.id);
    for (const baseline of after.rows) {
      const old: unknown = originals.get(baseline.id)?.[column.id];
      if (!Array.isArray(old) || !old.some(id => removed.has(id))) continue;
      const row = present.get(baseline.id);
      const expected: unknown = baseline[column.id] ?? [];
      if (
        !row ||
        !pair ||
        !isDeepStrictEqual(column.config, pair.config) ||
        !isDeepStrictEqual(row[column.id] ?? [], expected)
      )
        conflict("关联记录已经发生变化");
      if (current.id === table.id) row[column.id] = old;
      else
        changes.push({
          sourceId: current.id,
          columnId: column.id,
          rowId: row.id,
          config: JSON.stringify(pair.config),
          before: old,
          after: expected,
        });
    }
  }
  if (changes.length) {
    const result = restoreRowReferences(
      db,
      table.id,
      [...removed],
      JSON.stringify({ owner: table.id, changes })
    );
    for (const id of result) changed(id);
  }
}

/** 仅将恢复项插回旧锚点；当前视图的排序、筛选和其他行列的相对位置不回退。 */
function restoreViewPositions(db: Db, snapshot: TableDeletion, deleted: Set<string>) {
  const key = snapshot.kind === "rows" ? "rowOrder" : "columnOrder";
  for (const raw of snapshot.before.data_table_views ?? []) {
    const old = Views.parse(raw);
    const current = Views.getById(db, old.id);
    if (!current || current.createTime !== old.createTime || current.tableId !== snapshot.tableId)
      continue;
    const order = insertMissing(
      current.config[key].filter(id => !deleted.has(id)).map(id => ({ id })),
      old.config[key].map(id => ({ id })),
      deleted
    ).map(item => item.id);
    if (isDeepStrictEqual(current.config[key], order)) continue;
    check(Views.update(db, { ...current, config: { ...current.config, [key]: order } }));
  }
}

function restoreData(
  db: Db,
  table: DataTable,
  snapshot: TableDeletion,
  changed: TableAccess["changed"]
) {
  const before = (snapshot.before.data_tables ?? []).map(row => DataTables.parse(row));
  const after = (snapshot.after.data_tables ?? []).map(row => DataTables.parse(row));
  const original = before.find(item => item.id === table.id);
  const baseline = after.find(item => item.id === table.id);
  check(original && baseline);
  const next = structuredClone(table);
  const key = snapshot.kind === "rows" ? "rows" : "columns";
  const kept = new Set(baseline[key].map(item => item.id));
  const deleted = new Set(original[key].filter(item => !kept.has(item.id)).map(item => item.id));
  if (snapshot.kind === "rows") {
    const existing = new Map(table.columns.map(c => [c.id, c]));
    for (const col of original.columns) {
      const active = existing.get(col.id);
      if (
        (active?.type !== col.type || !isDeepStrictEqual(col.config, active?.config)) &&
        original.rows.some(r => deleted.has(r.id) && r[col.id] != null)
      )
        conflict("原字段已删除或类型已变更");
    }
    next.rows = insertMissing(next.rows, original.rows, deleted);
    for (const source of before) {
      const target = after.find(t => t.id === source.id);
      check(target);
      restoreLinks(db, table, source, target, deleted, next, changed);
    }
    for (const col of next.columns.filter(c => c.type === "relation")) {
      const target = relation(col).targetTableId;
      const valid = new Set(
        (target === table.id ? next : liveTable(db, target)).rows.map(row => row.id)
      );
      for (const row of next.rows) {
        const refs: unknown = row[col.id];
        if (deleted.has(row.id) && Array.isArray(refs) && !refs.every(id => valid.has(id)))
          conflict("原关联目标记录不存在");
      }
    }
  } else {
    next.columns = insertMissing(next.columns, original.columns, deleted);
    const oldRows = new Map(original.rows.map(row => [row.id, row]));
    for (const row of next.rows) {
      const old = oldRows.get(row.id);
      for (const id of deleted)
        if (old && Object.hasOwn(old, id)) {
          if (Object.hasOwn(row, id)) conflict("原字段已有内容");
          row[id] = old[id];
        }
    }
    for (const col of original.columns.filter(c => deleted.has(c.id) && c.type === "relation")) {
      const { targetTableId, reverseColumnId } = relation(col);
      const target = targetTableId === table.id ? next : liveTable(db, targetTableId);
      const valid = new Set(target.rows.map(row => row.id));
      for (const row of next.rows) {
        const values: unknown = row[col.id];
        if (Array.isArray(values) && !values.every(id => valid.has(id)))
          conflict("原关联目标记录不存在");
      }
      if (!reverseColumnId || (targetTableId === table.id && deleted.has(reverseColumnId)))
        continue;
      const source = after.find(t => t.id === targetTableId);
      const reverse = source?.columns.find(c => c.id === reverseColumnId);
      const current = target.columns.find(c => c.id === reverseColumnId);
      if (!source || !reverse || !current || !isDeepStrictEqual(current.config, reverse.config))
        conflict("反向关联字段已更改");
      const values = new Map(source.rows.map(row => [row.id, row[reverseColumnId]]));
      if (target.rows.some(row => !isDeepStrictEqual(values.get(row.id), row[reverseColumnId])))
        conflict("反向关联值已更改");
    }
    assertStructure(db, next.columns, table.id, {});
  }
  requiredContents(db, next.columns, next.rows);
  const saved = DataTables.update(
    db,
    {
      id: table.id,
      columns: next.columns,
      rows: next.rows,
      activeViewId: table.activeViewId,
      expected: { columns: table.columns, rows: table.rows },
    },
    {
      broadcastAll(_channel, payload) {
        changed(Number(object(payload).tableId));
      },
      broadcastOthers() {
        throw new Error("数据表写入不支持未登记的通知");
      },
    }
  );
  if (!saved) conflict();
  restoreViewPositions(db, snapshot, deleted);
}

export function restoreTable(
  db: Db,
  snapshot: TableDeletion,
  changed: TableAccess["changed"]
): number {
  check(db.inTransaction, "恢复必须在资料库事务内执行");
  const table = DataTables.getById(db, snapshot.tableId);
  if (!table || table.query || table.createTime !== snapshot.birth)
    conflict("原表不存在或已被替换");
  if (snapshot.kind === "entry") restoreEntry(db, snapshot);
  else {
    if (!table.refCount) conflict("请先恢复原表");
    if (snapshot.kind === "views") restoreViews(db, table, snapshot);
    else restoreData(db, table, snapshot, changed);
  }
  changed(table.id);
  return table.id;
}
