import { captureContentWriteContext } from "../../services/content-write-context";
import { pomodoroGetActiveSession } from "../../services/tauri";
import { invalidateCalendarQueries } from "../calendar/cache";
import { onPomodoroLiveSourceChanged, publishPomodoroChange } from "../reminders/changes";
import { invalidatePomodoroQueries } from "./queries";
import { ringCue } from "./cue";

// 插件可以在没有番茄页面时启动计时，到点结算不能依赖插件或页面保持挂载。
export function watchPomodoroDeadline() {
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    const current = ++generation;
    clearTimeout(timer);
    if (document.visibilityState === "hidden") return;
    void (async () => {
      const scope = await captureContentWriteContext();
      if (current !== generation) return;
      const snapshot = await pomodoroGetActiveSession(scope);
      if (
        current !== generation ||
        !snapshot?.expectedMs ||
        snapshot.status !== "running" ||
        snapshot.cycle?.waiting
      )
        return;
      const deadline = snapshot.startTime + snapshot.pauseTotalMs + snapshot.expectedMs;
      const settle = async () => {
        if (current !== generation || document.visibilityState === "hidden") return;
        if (Date.now() < deadline) {
          schedule();
          return;
        }
        const row = await pomodoroGetActiveSession(scope);
        if (current !== generation) return;
        // 原生读取已在会话锁内结算，不能再用旧的到点任务停止下一次专注。
        if (row && row.createTime !== snapshot.createTime) return;
        if (row?.id === snapshot.id && !row.cycle?.waiting) {
          schedule();
          return;
        }
        ringCue(!row ? 3 : snapshot.cycle?.phase === "focus" ? 2 : 1);
        invalidatePomodoroQueries();
        void invalidateCalendarQueries();
        publishPomodoroChange();
      };
      timer = setTimeout(
        () => void settle().catch(error => console.warn("专注阶段结算失败", error)),
        Math.min(2147483647, Math.max(0, deadline - Date.now()))
      );
    })().catch(error => {
      if (current === generation) console.warn("专注阶段读取失败", error);
    });
  };
  const unsubscribe = onPomodoroLiveSourceChanged(schedule);
  document.addEventListener("visibilitychange", schedule);
  schedule();
  return () => {
    generation++;
    clearTimeout(timer);
    unsubscribe();
    document.removeEventListener("visibilitychange", schedule);
  };
}
