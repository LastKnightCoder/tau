import { app, BrowserWindow, ipcMain } from "electron";
import path from "node:path";
import { Module } from "../types/module";
import { getPluginRegistry, pluginDatabaseScope } from "../services/plugin-workspaces";
import { PluginPermissionStore } from "../services/plugin-permissions";
import type { PluginPermissionGrant, PluginUsageKind } from "@/types/plugin-permissions";

let store: PluginPermissionStore | undefined;

/** 授权按插件 × 工作区保存在应用数据目录，与插件代码目录分离。 */
export function getPluginPermissionStore() {
  return (store ??= new PluginPermissionStore(
    path.join(app.getPath("userData"), "plugin-permissions.json")
  ));
}

function broadcast(workspaceId: string, pluginId?: string, permission?: string, epoch?: string) {
  for (const window of BrowserWindow.getAllWindows())
    if (!window.isDestroyed())
      window.webContents.send(
        "plugin-permissions:changed",
        workspaceId,
        pluginId,
        permission,
        epoch
      );
}

class PluginPermissionsModule implements Module {
  name = "plugin-permissions";

  async init() {
    const permissions = getPluginPermissionStore();
    getPluginRegistry().onEpochChanged((id, epoch) => broadcast(id, undefined, undefined, epoch));
    ipcMain.handle(
      "plugin-permissions:scoped-snapshot",
      async (_event, workspaceId: string, databaseName: string) => {
        const { default: database } = await import("./database");
        const db = database.getDatabase(databaseName);
        if (!db?.open) throw new Error("资料库尚未连接");
        const { id, epoch } = await pluginDatabaseScope(databaseName, db.name);
        if (id !== workspaceId || !db.open || db !== database.getDatabase(databaseName))
          throw new Error("资料库已更换，请重新读取");
        const snapshot = await permissions.scopedSnapshot(id, epoch);
        getPluginRegistry().assertEpoch(id, epoch);
        return { ...snapshot, epoch };
      }
    );
    ipcMain.handle("plugin-permissions:snapshot", (_event, workspaceId: string) =>
      permissions.snapshot(workspaceId)
    );
    ipcMain.handle(
      "plugin-permissions:set",
      async (
        _event,
        workspaceId: string,
        pluginId: string,
        permission: string,
        grant: PluginPermissionGrant | null,
        tableEpoch?: string
      ) => {
        if (permission.startsWith("tables:")) {
          if (!tableEpoch) throw new Error("数据库代次无效");
          getPluginRegistry().assertEpoch(workspaceId, tableEpoch);
        }
        await permissions.set(workspaceId, pluginId, permission, grant, tableEpoch);
        broadcast(workspaceId, pluginId, permission);
      }
    );
    ipcMain.handle(
      "plugin-permissions:record",
      (
        _event,
        workspaceId: string,
        pluginId: string,
        counts: Partial<Record<PluginUsageKind, number>>
      ) => permissions.record(workspaceId, pluginId, counts)
    );
    ipcMain.handle("plugin-permissions:usage", (_event, workspaceId: string, pluginId: string) =>
      permissions.usage(workspaceId, pluginId)
    );
  }
}

export default new PluginPermissionsModule();
