import { app } from "electron";
import { stat } from "node:fs/promises";
import path from "node:path";
import { PluginWorkspaceRegistry } from "./plugin-registry";

let registry: PluginWorkspaceRegistry | undefined;

// 沿用已有本机工作区 UUID，固定目录接入不能改变插件私有数据的归属。
export function getPluginRegistry() {
  return (registry ??= new PluginWorkspaceRegistry(
    path.join(app.getPath("userData"), "plugin-development", "registry.json")
  ));
}

export async function pluginDatabaseScope(databaseName: string, filename: string) {
  const file = await stat(filename);
  return getPluginRegistry().changeScope(
    databaseName,
    `${file.dev}:${file.ino}:${file.birthtimeMs}`
  );
}
