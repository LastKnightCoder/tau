import { useSyncExternalStore } from "react";
import { SettingRow, Select, Segmented } from "@tau/ui";
import { rendererOCRRegistry } from "@/app/plugins/ocr";
import type { OCRPreferences } from "../../../../shared/ocr";
import { SettingsGroup, SettingsNote } from "../components/SettingsGroup";
import { useAppI18n } from "@/app/i18n/react";

export function OCRSection() {
  const { t } = useAppI18n();
  const { settings, providers } = useSyncExternalStore(
    rendererOCRRegistry.subscribe,
    rendererOCRRegistry.getSnapshot
  );
  const selected = providers.find(p => p.id === settings.provider);
  const update = (changes: Partial<OCRPreferences>) =>
    rendererOCRRegistry.update({ ...settings, ...changes });
  return (
    <SettingsGroup>
      <SettingRow title={t("settings.ocr.engine")}>
        <Select
          aria-label={t("settings.ocr.engine")}
          value={settings.provider}
          options={[
            ...(!selected
              ? [{ value: settings.provider, label: t("settings.ocr.unavailable") }]
              : []),
            ...providers.map(p => ({
              value: p.id,
              label:
                p.name +
                " · " +
                t(p.processing === "remote" ? "settings.ocr.remote" : "settings.ocr.local"),
            })),
          ]}
          onValueChange={provider => update({ provider })}
        />
      </SettingRow>
      {selected?.processing === "remote" && (
        <SettingsNote>{t("settings.ocr.privacy")}</SettingsNote>
      )}
      <SettingRow title={t("settings.ocr.performance")} description={t("settings.ocr.autoHint")}>
        <Segmented<OCRPreferences["performance"]>
          label={t("settings.ocr.performance")}
          value={settings.performance}
          onValueChange={performance => update({ performance })}
        >
          {(["auto", "eco", "balanced", "fast"] as const).map(value => (
            <Segmented.Item key={value} value={value} label={t(`settings.ocr.${value}`)} />
          ))}
        </Segmented>
      </SettingRow>
      <SettingRow title={t("settings.ocr.quality")}>
        <Segmented<OCRPreferences["quality"]>
          label={t("settings.ocr.quality")}
          value={settings.quality}
          onValueChange={quality => update({ quality })}
        >
          <Segmented.Item value="standard" label={t("settings.ocr.standard")} />
          <Segmented.Item value="high" label={t("settings.ocr.high")} />
        </Segmented>
      </SettingRow>
    </SettingsGroup>
  );
}
