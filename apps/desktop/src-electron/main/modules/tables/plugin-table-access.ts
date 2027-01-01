import { basename } from "node:path";
import type { PluginTablePermission, PluginPermission } from "@tau/plugins";
import { revision, type Db } from "./plugin-tables/model";
import { accessPluginRef } from "./plugin-refs";

export type TableScope = {
  databaseName: string;
  pluginId: string;
  permissions: readonly PluginPermission[];
  workspaceId?: string;
  tableEpoch?: string;
  workspaceScope?: string;
  grantRevision?: string;
};

export function tableAccess(db: Db, s: TableScope) {
  if (!s.pluginId || basename(db.name).replace(/\.db$/, "") !== s.databaseName.replace(/\.db$/, ""))
    throw new Error("资料库或插件实例已变更");
  const scope = s.workspaceScope ?? s.databaseName;
  const grants = new Set(s.permissions);
  const binding = revision(scope, s.pluginId, s.grantRevision, [...grants].sort());
  const can = (permission: PluginTablePermission) => grants.has(permission);
  const canDescribe = (kind: string, id: number) => {
    const target =
      kind === "project_item"
        ? "document"
        : kind === "white_board"
          ? "whiteboard"
          : kind === "diary-moment"
            ? "diary"
            : kind;
    if (
      target !== "card" &&
      target !== "article" &&
      target !== "document" &&
      target !== "whiteboard" &&
      target !== "diary"
    )
      return false;
    const readable = target !== "diary" && grants.has(`${target}s:read`);
    return (
      accessPluginRef(db, s.pluginId, { kind: target, id: String(id) }, readable).status === "ok"
    );
  };
  return { scope, binding, can, canCreate: grants.has("tables:write"), canDescribe };
}
