import Database from "better-sqlite3";
import { afterEach, beforeEach, vi } from "vitest";
import schema from "@tau/db-schema/schema/main.sql?raw";
import type {
  PluginPermission,
  PluginTable,
  PluginTableRead,
  PluginTableReceipt,
  PluginTableRowsPage,
  PluginTableWrite,
} from "@tau/plugins";
import { runTableRequest } from "../plugin-table-api";

export const scope = {
  databaseName: ":memory:",
  pluginId: "booklist",
  permissions: [] as PluginPermission[],
};
export let db: Database.Database;
beforeEach(() => {
  scope.permissions = ["tables:read", "tables:write", "tables:delete"];
  db = new Database(":memory:");
  db.exec(schema);
});
afterEach(() => {
  db.close();
  vi.useRealTimers();
});

export function write(requestId: string, request: PluginTableWrite) {
  return runTableRequest(db, { ...scope, request, requestId }) as PluginTableReceipt;
}

export function read<T>(request: PluginTableRead) {
  return runTableRequest(db, { ...scope, request }) as T;
}

export function books(title = "书单"): PluginTableWrite {
  return {
    action: "create",
    input: {
      title,
      fields: [
        { key: "name", title: "书名", type: "text", primary: true },
        { key: "code", title: "编号", type: "text" },
      ],
      rows: [{ cells: { name: "边城", code: "001" } }, { cells: { name: "围城", code: "002" } }],
    },
  };
}

export function currentRows(tableId: string) {
  return read<PluginTableRowsPage>({ action: "rows.query", tableId, query: {} });
}

export function getTable(tableId: string) {
  return read<PluginTable>({ action: "get", tableId });
}

export function latestDeletion() {
  return Number(db.prepare("SELECT max(id) FROM plugin_table_deletions").pluck().get());
}
