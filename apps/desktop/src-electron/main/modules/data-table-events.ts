/**
 * 数据表引用持有关系变更事件：
 * 正文协作或文档块增删内嵌表节点时，applyContentEntityRelations 直接调用表引用增减，
 * 不经过 IPC 写事件白名单；通过本总线通知脉络索引与行级 FTS 调度对账。
 */

import { collectContentRefs, storedFieldModels } from "@tau/database/model";
import { basename } from "node:path";
import { afterDatabaseCommit, databaseConnectionName } from "./database-replication/driver";
import { currentPluginOrigin } from "./domain-event-origin";
import type Database from "better-sqlite3";

export const DATA_TABLE_REPLICA_CHANGED_EVENT = "data-table:replica-committed";

export interface DataTableRefChangedEvent {
  dbName: string;
  tableId: number;
}

type Listener = (event: DataTableRefChangedEvent) => void;
const listeners = new Set<Listener>();

export function emitDataTableRefChanged(
  db: Pick<Database.Database, "name" | "memory">,
  tableId: number
): void {
  if (listeners.size === 0) return;
  const event: DataTableRefChangedEvent = {
    dbName: db.memory ? db.name : basename(db.name),
    tableId,
  };
  for (const listener of listeners) {
    try {
      listener(event);
    } catch (error) {
      console.error("[data-table-events] 监听器出错", error);
    }
  }
}

export function onDataTableRefChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const tableListeners = new Set<(name: string) => void>();
const pending = new WeakSet<Database.Database>();

export function onLocalTableChanged(listener: (name: string) => void) {
  tableListeners.add(listener);
  return () => tableListeners.delete(listener);
}

/** 同一事务可能连带更新多张表和视图。SDK 写入由命令统一发布带插件来源的通知。 */
export function emitLocalTableChanged(db: Database.Database, tableId: number) {
  if (!tableListeners.size || currentPluginOrigin()) return;
  afterDatabaseCommit(db, () => {
    if (
      !db.open ||
      pending.has(db) ||
      db.prepare("SELECT 1 FROM data_table_queries WHERE table_id=?").get(tableId)
    )
      return;
    invalidateTableContents(db);
    pending.add(db);
    queueMicrotask(() => {
      pending.delete(db);
      if (!db.open) return;
      const name = databaseConnectionName(db);
      for (const listener of tableListeners) {
        try {
          listener(name);
        } catch (error) {
          console.error("[data-table-events] 发布数据表变更失败", error);
        }
      }
    });
  });
}

const tableContentIds = new WeakMap<Database.Database, Set<number>>();

export function invalidateTableContents(db: Database.Database) {
  tableContentIds.delete(db);
}

/** 正文更新不改表的 JSON。按连接缓存持有集合，表结构或行提交后重建。 */
export function hasTableContent(db: Database.Database, ids?: ReadonlySet<number>) {
  let owned = tableContentIds.get(db);
  if (!owned) {
    owned = new Set();
    const rows = db.prepare(`SELECT columns,rows FROM data_tables t WHERE ref_count>0
      AND NOT EXISTS (SELECT 1 FROM data_table_queries WHERE table_id=t.id)
      AND (instr(t.rows,'"detailContentId"') OR instr(t.columns,'"rich-text"'))`);
    for (const table of rows.iterate() as Iterable<{ columns: string; rows: string }>) {
      const data = JSON.parse(table.rows) as import("@tau/shared/database-types").RowData[];
      for (const row of data) if (row.detailContentId) owned.add(row.detailContentId);
      for (const id of collectContentRefs(
        JSON.parse(table.columns),
        data,
        storedFieldModels
      ).keys())
        owned.add(id);
    }
    tableContentIds.set(db, owned);
  }
  return ids ? [...ids].some(id => owned.has(id)) : owned.size > 0;
}
