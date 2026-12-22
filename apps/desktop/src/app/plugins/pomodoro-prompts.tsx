import { useSyncExternalStore } from "react";
import { pomodoroPrompts } from "./pomodoro";
import { Button, Dialog, DialogBody, ConfirmDialog } from "@tau/ui";
import { usePluginControlsI18n } from "../../features/plugins/controls.i18n";

export function PomodoroPromptHost() {
  const prompt = useSyncExternalStore(pomodoroPrompts.subscribe, pomodoroPrompts.get);
  const { t } = usePluginControlsI18n();
  if (!prompt) return null;
  const close = () => prompt.finish(false);
  if (prompt.reason !== "choose")
    return (
      <ConfirmDialog
        open
        danger
        title={t(`pomodoro.${prompt.reason}`)}
        onOpenChange={open => {
          if (!open) close();
        }}
        onConfirm={() => prompt.finish(true)}
      />
    );
  const choices = (
    <div className="flex flex-col gap-2 p-4">
      {prompt.title && <p>{prompt.title}</p>}
      {!prompt.presets.length && <p>{t("pomodoro.empty")}</p>}
      {prompt.presets.map(p => (
        <Button variant="secondary" key={p.id} onClick={() => prompt.finish(p)}>
          {p.name}
          {p.mode === "countdown" ? " · " + p.durationMin + "′ × " + p.rounds : ""}
        </Button>
      ))}
    </div>
  );
  return (
    <Dialog
      open
      title={t("pomodoro.choose")}
      onOpenChange={open => {
        if (!open) close();
      }}
    >
      <DialogBody>{choices}</DialogBody>
    </Dialog>
  );
}
