import type { EventsAdapter } from "@tau/plugins/host";
import type { PluginDomainEvent, PluginEventOrigin } from "@tau/plugins";
import { off, on } from "@/electron";
import type { DomainEventMessage } from "@/types/domain-events";

const sameDatabase = (a: string, b: string) => a.replace(/\.db$/, "") === b.replace(/\.db$/, "");

/**
 * 把主进程本库的业务事件转交给插件宿主；ID 转成与 context.data 一致的字符串。
 * 插件实体与记录的事件只交给拥有它的插件。
 */
export function createDesktopEvents(databaseName: string): EventsAdapter {
  return {
    subscribe(context, listener) {
      const handle = (_event: unknown, message: DomainEventMessage) => {
        if (context.signal.aborted || !sameDatabase(message.databaseName, databaseName)) return;
        for (const record of message.events) {
          if (
            (record.type.startsWith("entity.") || record.type.startsWith("record.")) &&
            record.owner !== context.pluginId
          )
            continue;
          const fields = {
            at: record.at,
            origin:
              record.origin === "sync"
                ? { kind: "sync" as const }
                : record.pluginId
                  ? { kind: "plugin" as const, pluginId: record.pluginId }
                  : { kind: "app" as const },
            ...(record.kind === undefined ? {} : { kind: record.kind }),
            ...(record.collection === undefined ? {} : { collection: record.collection }),
          };
          const event =
            record.type === "workspace.reset"
              ? { ...fields, type: "workspace.reset" }
              : typeof record.id === "string" || typeof record.id === "number"
                ? { ...fields, type: record.type, id: String(record.id) }
                : (() => {
                    throw new Error("对象通知缺少身份");
                  })();
          listener(event as PluginDomainEvent);
        }
      };
      const tableChanged = (
        _event: unknown,
        message: { databaseName: string; origin: PluginEventOrigin }
      ) => {
        if (context.signal.aborted || !sameDatabase(message.databaseName, databaseName)) return;
        listener({ type: "table.changed", at: Date.now(), origin: message.origin });
      };
      on("domain-events", handle);
      on("plugin-tables:changed", tableChanged);
      return {
        dispose: () => {
          off("domain-events", handle);
          off("plugin-tables:changed", tableChanged);
        },
      };
    },
  };
}
