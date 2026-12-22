import type { PomodoroAdapter, PomodoroPort } from "@tau/plugins/host";
import { bindDatabaseCommands, getWindowReadConnection } from "@/services/command-context";
import { useBackendWebsocketStore } from "@/stores/useBackendWebsocketStore";
import {
  pluginPomodoroCommand,
  getBackgroundSound,
  getPomodoroCue,
  setBackgroundSound,
  setPomodoroCue,
} from "@/commands/pomodoro";
import { openPomodoroImmersiveWindow, openPomodoroMiniWindow } from "@/commands/window";
import { queryClient } from "@/queryClient";
import { isElectron } from "@/electron";
import { createPomodoroPrompts } from "@tau/plugins/host";

export const pomodoroPrompts = createPomodoroPrompts();

export function createDesktopPomodoro(databaseName: string): PomodoroAdapter {
  return {
    capabilities: { backgroundAudio: true, mini: isElectron, immersive: isElectron },
    bind(context): PomodoroPort {
      const connection = getWindowReadConnection(databaseName);
      if (!connection) throw new Error("POMODORO_CONFLICT");
      const { connectionId } = connection;
      const bound = bindDatabaseCommands(
        { pluginPomodoroCommand },
        { databaseName, connectionId, signal: context.signal }
      );
      const check = () => {
        context.signal.throwIfAborted();
        if (getWindowReadConnection(databaseName) !== connection)
          throw new Error("POMODORO_CONFLICT");
      };
      async function call<T>(
        request: Parameters<typeof pluginPomodoroCommand>[0]["request"]
      ): Promise<T> {
        check();
        const result = await bound.pluginPomodoroCommand<T>({
          databaseName,
          connectionId,
          pluginId: context.pluginId,
          request,
        });
        check();
        return result;
      }
      const refresh = (history = false) => {
        if (history) {
          void queryClient.invalidateQueries({ queryKey: ["home"] });
          void queryClient.invalidateQueries({ queryKey: ["schedule"] });
        }
        void queryClient.invalidateQueries({ queryKey: ["pomodoro"] });
      };
      return {
        ...pomodoroPrompts.bind(context.signal),
        active: () => call({ action: "active" }),
        control: async request => {
          const row = await call<Awaited<ReturnType<PomodoroPort["control"]>>>(request);
          refresh(request.action === "stop");
          return row;
        },
        presets: () => call({ action: "presets" }),
        write: async write => {
          const row = await call<Awaited<ReturnType<PomodoroPort["write"]>>>({
            action: "write",
            write,
          });
          refresh(write.action === "duration" || write.action === "deleteSession");
          return row;
        },
        history: query => call({ action: "history", query }),
        totals: ranges => call({ action: "totals", ranges }),
        notes: (sessionId, after, limit) => call({ action: "notes", sessionId, after, limit }),
        readNote: (sessionId, noteId) => call({ action: "note", sessionId, noteId }),
        target: ref => call({ action: "target", ...ref }),
        async audio() {
          check();
          const [cue, { backgroundSound: sound, backgroundVolume: volume }] = await Promise.all([
            getPomodoroCue(),
            getBackgroundSound(),
          ]);
          check();
          return { cue, background: { sound, volume } };
        },
        async setAudio({ cue, background }, preview) {
          check();
          if (preview && cue?.sound !== undefined && cue.volume !== undefined)
            return call<void>({ action: "preview", cue: { sound: cue.sound, volume: cue.volume } });
          if (cue) await setPomodoroCue(cue);
          check();
          if (background)
            await setBackgroundSound({
              backgroundSound: background.sound,
              backgroundVolume: background.volume,
            });
        },
        subscribe(kind, refresh) {
          check();
          const methods =
            kind === "timer"
              ? ["pomodoro:active-session-changed"]
              : ["pomodoro:background-sound-changed", "pomodoro:cue-changed"];
          let client = useBackendWebsocketStore.getState().client;
          const remove = () =>
            methods.forEach(name => client?.unregisterNotificationHandler(name, refresh));
          const add = () =>
            methods.forEach(name => client?.registerNotificationHandler(name, refresh));
          add();
          const unsubscribe = useBackendWebsocketStore.subscribe((next, prev) => {
            if (next.client !== client) {
              remove();
              client = next.client;
              add();
            }
            if (next.isServerReady && !prev.isServerReady) refresh();
          });
          const foreground = context.environmentChanges.subscribe(refresh);
          return {
            dispose() {
              remove();
              unsubscribe();
              foreground.dispose();
            },
          };
        },
        async open(view) {
          check();
          if (view === "mini" || view === "immersive") {
            if (!isElectron) throw new Error("当前平台不支持独立窗口");
            if (view === "mini") await openPomodoroMiniWindow();
            else await openPomodoroImmersiveWindow();
            return;
          }
          const { openPage } = await import("@/services/page-navigation");
          check();
          openPage("pomodoro", {});
        },
      };
    },
  };
}
