import { useSyncExternalStore } from "react";
import { pomodoroPrompts } from "./pomodoro";
import { BottomSheet } from "../../components/BottomSheet";
import { MobileConfirmDialog } from "../../components/MobileConfirmDialog";
import { usePluginI18n } from "../../features/plugins/i18n";

export function PomodoroPromptHost() {
  const prompt = useSyncExternalStore(pomodoroPrompts.subscribe, pomodoroPrompts.get);
  const { t } = usePluginI18n();
  if (!prompt) return null;
  const close = () => prompt.finish(false);
  if (prompt.reason !== "choose")
    return (
      <MobileConfirmDialog
        open
        danger
        title={t(`pomodoro.${prompt.reason}`)}
        onCancel={close}
        onConfirm={() => prompt.finish(true)}
      />
    );
  const choices = (
    <div className="flex flex-col gap-2 p-4">
      {prompt.title && <p>{prompt.title}</p>}
      {!prompt.presets.length && <p>{t("pomodoro.empty")}</p>}
      {prompt.presets.map(p => (
        <button
          type="button"
          className="py-3 text-left"
          key={p.id}
          onClick={() => prompt.finish(p)}
        >
          {p.name}
          {p.mode === "countdown" ? " · " + p.durationMin + "′ × " + p.rounds : ""}
        </button>
      ))}
    </div>
  );
  return (
    <BottomSheet open title={t("pomodoro.choose")} onClose={close}>
      {choices}
    </BottomSheet>
  );
}
