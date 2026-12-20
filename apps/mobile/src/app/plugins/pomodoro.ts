import { invoke } from "@tauri-apps/api/core";
import type { Descendant } from "slate";
import type { PomodoroAdapter, PomodoroPort, PomodoroSessionRow } from "@tau/plugins/host";
import { getQueryClient } from "../../router";
import type { Navigator } from "../../router/navigatorTypes";
import {
  captureContentWriteContext,
  assertContentWriteContext,
} from "../../services/content-write-context";
import { localTimeZone } from "../../services/tauri";
import {
  publishPomodoroChange,
  onPomodoroLiveSourceChanged,
} from "../../features/reminders/changes";
import {
  cueSettings,
  ringCue,
  setCueSettings,
  subscribeCueSettings,
} from "../../features/pomodoro/cue";
import { invalidateCalendarQueries } from "../../features/calendar/cache";
import { invalidatePomodoroQueries } from "../../features/pomodoro/queries";
import { createPomodoroPrompts } from "@tau/plugins/host";

export const pomodoroPrompts = createPomodoroPrompts();

export function createMobilePomodoro(
  database: string,
  token: string,
  navigator: Pick<Navigator, "push">
): PomodoroAdapter {
  return {
    capabilities: { backgroundAudio: false, mini: false, immersive: false },
    bind(context): PomodoroPort {
      let scope: ReturnType<typeof captureContentWriteContext> | undefined;
      async function call<T>(request: unknown): Promise<T> {
        context.signal.throwIfAborted();
        const current = await (scope ??= captureContentWriteContext(database));
        assertContentWriteContext(current);
        context.signal.throwIfAborted();
        const result = await invoke<T>("plugin_pomodoro", {
          database,
          token,
          generation: current.generation,
          pluginId: context.pluginId,
          request,
          timeZone: localTimeZone(),
        });
        context.signal.throwIfAborted();
        assertContentWriteContext(current);
        return result;
      }
      return {
        ...pomodoroPrompts.bind(context.signal),
        active: () => call({ action: "active" }),
        async control(request) {
          const row = await call<PomodoroSessionRow | null>(request);
          publishPomodoroChange();
          invalidatePomodoroQueries();
          if (request.action === "stop") void invalidateCalendarQueries();
          return row;
        },
        presets: () => call({ action: "presets" }),
        async write(write) {
          const row = await call<Awaited<ReturnType<PomodoroPort["write"]>>>({
            action: "write",
            write,
          });
          if (write.action === "duration" || write.action === "deleteSession")
            void invalidateCalendarQueries();
          invalidatePomodoroQueries();
          return row;
        },
        history: query => call({ action: "history", query }),
        totals: ranges => call({ action: "totals", ranges }),
        notes: (sessionId, after, limit) => call({ action: "notes", sessionId, after, limit }),
        async readNote(sessionId, noteId) {
          const nodes = await call<Descendant[]>({ action: "note", sessionId, noteId });
          const { mobileMarkdown } = await import("../../services/editorMarkdown");
          return mobileMarkdown.getMarkdown(nodes);
        },
        target: ref => call({ action: "target", ...ref }),
        audio: async () => ({ cue: cueSettings() }),
        async setAudio({ cue }, preview) {
          if (!cue) throw new Error("当前平台仅支持阶段提示音");
          const next = { ...cueSettings() };
          if (cue.sound !== undefined) next.sound = cue.sound;
          if (cue.volume !== undefined) next.volume = cue.volume;
          if (preview) ringCue(1, next);
          else setCueSettings(next);
        },
        subscribe(kind, refresh) {
          if (kind === "audio") return { dispose: subscribeCueSettings(refresh) };
          const stop = onPomodoroLiveSourceChanged(refresh);
          const unsubscribe = getQueryClient()
            .getQueryCache()
            .subscribe(event => {
              if (
                event.type === "updated" &&
                event.query.queryKey[0] === "pomodoro" &&
                event.query.queryKey[1] === "active" &&
                (event.action.type === "success" || event.action.type === "invalidate")
              )
                refresh();
            });
          const foreground = context.environmentChanges.subscribe(refresh);
          return {
            dispose() {
              unsubscribe();
              stop();
              foreground.dispose();
            },
          };
        },
        async open(view) {
          if (view === "history") navigator.push("pomodoroHistory");
          else if (view === "focus") navigator.push("pomodoro");
          else throw new Error("当前平台不支持独立窗口");
        },
      };
    },
  };
}
