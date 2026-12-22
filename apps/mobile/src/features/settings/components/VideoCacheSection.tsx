import { useEffect, useState } from "react";
import { GroupCard, GroupRow, GroupNote, SwitchButton } from "./ui";
import { useSettingsShellI18n } from "../shell.i18n";
import type { SettingsPageProps } from "./types";
import MobileConfirmDialog from "../../../components/MobileConfirmDialog";
import { manageMediaCache } from "../../../services/mediaNotes";
import { mobileVideoDownloads } from "../../../services/videoDownloads";

export function VideoCacheSection({
  safeSetting,
  updateSetting,
}: Pick<SettingsPageProps, "safeSetting" | "updateSetting">) {
  const { t, locale } = useSettingsShellI18n();
  const [bytes, setBytes] = useState<number>();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const enabled = safeSetting?.misc?.video?.autoCacheOnPlay === true;
  useEffect(() => {
    let active = true;
    void manageMediaCache().then(
      size => {
        if (active) setBytes(size);
      },
      () => {
        if (active) setFailed(true);
      }
    );
    return () => {
      active = false;
    };
  }, []);
  const clear = async () => {
    setBusy(true);
    setFailed(false);
    try {
      mobileVideoDownloads.stop(false);
      setBytes(await manageMediaCache(true));
    } catch {
      setFailed(true);
    } finally {
      setConfirm(false);
      setBusy(false);
    }
  };
  return (
    <div className="page-enter space-y-3">
      <GroupCard>
        <GroupRow>
          <span className="text-ink-1 flex-1">{t("cache.autoVideo")}</span>
          <SwitchButton
            checked={enabled}
            onChange={() => {
              if (enabled) mobileVideoDownloads.stop(true);
              updateSetting(
                previous => ({
                  ...previous,
                  misc: { ...previous.misc, video: { autoCacheOnPlay: !enabled } },
                }),
                { persist: true }
              );
            }}
          />
        </GroupRow>
        <GroupRow onClick={() => setConfirm(true)} disabled={!bytes || busy}>
          <span className="text-ink-1 flex-1">{t("cache.clear")}</span>
          <span className="text-ink-3 text-xs">
            {bytes === undefined
              ? "…"
              : t("cache.size", {
                  size:
                    (bytes / 1048576).toLocaleString(locale, { maximumFractionDigits: 1 }) + " MB",
                })}
          </span>
        </GroupRow>
      </GroupCard>
      <GroupNote>{failed ? t("cache.failure") : t("cache.videoHint")}</GroupNote>
      <MobileConfirmDialog
        open={confirm}
        title={t("cache.clear")}
        description={t("cache.confirm")}
        confirmText={t("cache.clear")}
        danger
        loading={busy}
        onCancel={() => setConfirm(false)}
        onConfirm={() => void clear()}
      />
    </div>
  );
}
