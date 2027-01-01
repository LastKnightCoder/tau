import type { CommandContext } from "@tau/rpc";
import { asynchronousDatabaseCommand } from "../database-command";
import { getPluginRegistry, pluginDatabaseScope } from "../../services/plugin-workspaces";
import { getPluginPermissionStore } from "../plugin-permissions";
import type { TableScope } from "./plugin-table-access";
import type { TableRequest } from "./plugin-table-api";
import type { tableChanges } from "./plugin-table-changes";
import type { Db } from "./plugin-tables/model";

export async function scopedTableRequest<T extends TableScope>(db: Db, s: T) {
  const workspace = await pluginDatabaseScope(s.databaseName, db.name);
  const grantRevision = await getPluginPermissionStore().revision(workspace.id, s.pluginId);
  getPluginRegistry().assertEpoch(workspace.id, workspace.epoch);
  if (
    workspace.id !== s.workspaceId ||
    workspace.epoch !== s.tableEpoch ||
    grantRevision !== s.grantRevision
  )
    throw new Error("资料库或授权已变化，请重新读取");
  return { ...s, workspaceScope: JSON.stringify([workspace.id, workspace.epoch]), grantRevision };
}

export const pluginTableCommands = {
  "plugin-data:tables": asynchronousDatabaseCommand(
    async (db: Db, s: TableRequest, ctx: CommandContext) => {
      const { runTableRequest } = await import("./plugin-table-api");
      return runTableRequest(db, await scopedTableRequest(db, s), ctx);
    }
  ),
  "plugin-data:table-changes": asynchronousDatabaseCommand(
    async (db: Db, s: Parameters<typeof tableChanges>[1]) => {
      const { tableChanges } = await import("./plugin-table-changes");
      return tableChanges(db, await scopedTableRequest(db, s));
    }
  ),
};
