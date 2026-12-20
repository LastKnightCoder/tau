import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowUp, X, HardDrive } from "lucide-react";
import { getTheme } from "@tau/themes";
import { useThemeStore } from "@tau/themes/react";
import { useAppContext } from "../../../app/AppContext";
import { MOBILE_AI_ENABLED } from "../../../config/aiFeature";
import { databaseDisplayName } from "../../../services/database-name";
import * as tauri from "../../../services/tauri";
import { publicShareKeys, usePublicShareLibraryScope } from "../../contentExport/publicShare";
import { usePublicShareManageI18n } from "../../publicShareManage/i18n";
import { useAppUpdate, useAutoUpdateCheck } from "../about/appUpdate";
import { useAppVersion } from "../about/useAppVersion";
import { themeDisplayName } from "../appearance/i18n";
import { feedbackText } from "../feedback/i18n";
import { useFeedbackUnread } from "../feedback/inboxStore";
import { useSettingsShellI18n } from "../shell.i18n";
import { useSpeechInputProviders } from "../speech/providers";
import { LOCAL_UPLOAD_ID, useUploadProviders } from "../upload/providers";
import { ListItem, SettingsGroup } from "./OverviewItems";
import type { SettingModule } from "./types";
import {
  IconBell,
  IconCircleHelp,
  IconCloud,
  IconFolder,
  IconGlobe,
  IconMessageSquare,
  IconMic,
  IconMoon,
  IconUsers,
} from "./ui";
import { AiVoiceOverviewItem } from "@/features/settings/components/overview.ai";

export { EditorOpenModeItem, ReadingFontItem } from "./AppearanceReadingSection";

export const APPEARANCE_LABELS = { light: "浅色", dark: "深色", system: "跟随系统" } as const;

// 仅在本次应用会话内记住已暂缓的新版本号，检测到更高版本时自动重新提醒
let dismissedUpdateVersion: string | null = null;

function formatBytes(bytes: number, locale: string): string {
  const number = (value: number, digits: number) =>
    value.toLocaleString(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits });
  if (bytes <= 0) return "0 MB";
  const mb = bytes / 1024 / 1024;
  if (mb >= 1024) return `${number(mb / 1024, 2)} GB`;
  if (mb >= 1) return `${number(mb, 1)} MB`;
  return `${number(Math.max(1, Math.round(bytes / 1024)), 0)} KB`;
}

type OverviewSectionProps = {
  activeResource: string;
  activeDatabase?: string;
  onOpenModule: (module: Exclude<SettingModule, null>) => void;
};

/** 顶部动态更新横幅：仅在有可用更新且本会话未暂缓时渲染，日常零占位 */
export function UpdateBanner(props: { onOpen: () => void }) {
  const { t } = useSettingsShellI18n();
  const latestVersion = useAppUpdate(state =>
    state.check?.available ? state.check.latest.version : null
  );
  const [dismissed, setDismissed] = useState<string | null>(() => dismissedUpdateVersion);

  if (!latestVersion || dismissed === latestVersion) return null;

  const dismiss = () => {
    dismissedUpdateVersion = latestVersion;
    setDismissed(latestVersion);
  };

  return (
    <div className="setting-group mt-3 flex items-center gap-1 pr-2">
      <button
        type="button"
        onClick={props.onOpen}
        className="active:bg-hover flex min-w-0 flex-1 items-center gap-3 py-3 pr-1 pl-3.5 text-left transition-colors"
      >
        <span className="bg-danger-soft text-danger grid h-8 w-8 shrink-0 place-items-center rounded-[10px]">
          <ArrowUp size={16} strokeWidth={2.3} aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="text-ink-1 block truncate text-[14px] font-semibold">
            {t("update.bannerTitle", { version: latestVersion })}
          </span>
          <span className="text-ink-3 block truncate text-[12px]">
            {t("update.bannerSubtitle")}
          </span>
        </span>
      </button>
      <button
        type="button"
        onClick={dismiss}
        aria-label={t("update.dismiss")}
        className="text-ink-3 active:bg-hover grid h-7 w-7 shrink-0 place-items-center rounded-full transition-colors"
      >
        <X size={15} strokeWidth={2} aria-hidden="true" />
      </button>
    </div>
  );
}

export function OverviewSection(props: OverviewSectionProps) {
  const { t, locale } = useSettingsShellI18n();
  const themeKey = useThemeStore(state => state.theme);
  const themeName = themeDisplayName(themeKey, getTheme(themeKey)?.name ?? "");
  const appearance = useThemeStore(state => state.appearance);
  const providers = useUploadProviders();
  const { syncSettings } = useAppContext();
  const feedbackUnread = useFeedbackUnread();

  // 数据库文件大小（主库 + WAL/SHM）
  const dbSizeQuery = useQuery({
    queryKey: ["settings", "db-size", props.activeDatabase],
    queryFn: () => tauri.getActiveDatabaseSize(),
    staleTime: 30_000,
  });

  const uploadTargetName =
    props.activeResource === LOCAL_UPLOAD_ID
      ? t("localPhone")
      : (providers.find(item => item.id === syncSettings.safeSetting?.imageBed.plugin?.id)?.name ??
        props.activeResource);
  const speechProviders = useSpeechInputProviders();
  const speech = syncSettings.safeSetting?.speechInput;
  const speechInputName =
    speech?.active === "plugin"
      ? (speechProviders.find(item => item.id === speech.plugin.id)?.name ?? t("pluginDisabled"))
      : t("notSelected");

  return (
    <div className="space-y-[18px]">
      <SettingsGroup title={t("group.dataAndCollab")}>
        <ListItem
          icon={<IconCloud />}
          label={t("module.database")}
          value={
            dbSizeQuery.data != null
              ? `${databaseDisplayName(props.activeDatabase) || t("local")} · ${formatBytes(dbSizeQuery.data, locale)}`
              : databaseDisplayName(props.activeDatabase)
          }
          onClick={() => props.onOpenModule("database")}
        />
        <ListItem
          icon={<IconFolder />}
          label={t("module.resource")}
          value={uploadTargetName}
          onClick={() => props.onOpenModule("resource")}
        />
        <ListItem
          icon={<HardDrive size={18} />}
          label={t("module.cache")}
          onClick={() => props.onOpenModule("cache")}
        />
        <ListItem
          icon={<IconUsers />}
          label={t("module.collaboration")}
          onClick={() => props.onOpenModule("collaboration")}
        />
        <PublicShareOverviewItem onOpen={() => props.onOpenModule("public-share")} />
      </SettingsGroup>

      <SettingsGroup title={t("group.preferences")}>
        {MOBILE_AI_ENABLED ? (
          <AiVoiceOverviewItem onOpen={() => props.onOpenModule("ai-voice")} />
        ) : (
          <ListItem
            icon={<IconMic />}
            label={t("module.speech-input")}
            value={speechInputName}
            onClick={() => props.onOpenModule("speech-input")}
          />
        )}
        <ListItem
          icon={<IconMoon />}
          label={t("module.appearance-reading")}
          value={`${themeName} · ${t(`appearance.${appearance}`)}`}
          onClick={() => props.onOpenModule("appearance-reading")}
        />
        <ListItem
          icon={<IconBell />}
          label={t("module.notifications")}
          onClick={() => props.onOpenModule("notifications")}
        />
      </SettingsGroup>

      <SettingsGroup title={t("group.support")}>
        <ListItem
          icon={<IconMessageSquare />}
          label={t("module.feedback")}
          badge={
            feedbackUnread > 0 ? (
              <span
                className="bg-accent text-ink-inverse flex items-center rounded-full px-2 py-0.5 text-[11.5px] font-semibold tabular-nums"
                aria-label={feedbackText("inbox.unreadCount", { count: feedbackUnread })}
              >
                {feedbackUnread.toLocaleString(locale)}
              </span>
            ) : undefined
          }
          onClick={() => props.onOpenModule("feedback")}
        />
        <AboutUpdateItem onOpen={() => props.onOpenModule("about")} />
      </SettingsGroup>
    </div>
  );
}

function PublicShareOverviewItem(props: { onOpen: () => void }) {
  const { t } = useSettingsShellI18n();
  const { t: psT } = usePublicShareManageI18n();
  const scope = usePublicShareLibraryScope();
  const query = useQuery({
    queryKey: publicShareKeys.overview(scope.database, scope.version),
    enabled: Boolean(scope.database && !scope.active),
    staleTime: 0,
    retry: false,
    networkMode: "always",
    refetchInterval: query => (query.state.data?.spaceId ? 30_000 : false),
    queryFn: () => tauri.publicShareOverview({ refresh: false }),
  });
  const overview = !query.isError && query.data?.status === "ready" ? query.data : undefined;
  const pendingCount =
    overview?.pendingPairings.filter(item => item.expiresAt > Date.now()).length ?? 0;
  const liveCount =
    overview?.shares.filter(
      item => item.authorState === "active" && item.moderation.state === "allowed"
    ).length ?? 0;

  return (
    <ListItem
      icon={<IconGlobe />}
      label={t("module.public-share")}
      value={
        pendingCount > 0
          ? undefined
          : overview?.spaceId
            ? psT("entry.publicCount", { count: liveCount })
            : undefined
      }
      badge={
        pendingCount > 0 ? (
          <span className="bg-warn-soft text-warn rounded-full px-2 py-0.5 text-[11px] font-bold tabular-nums">
            {psT("entry.pendingPairing", { count: pendingCount })}
          </span>
        ) : undefined
      }
      onClick={props.onOpen}
    />
  );
}

/** 「关于与更新」：进入「我的」即按需检查更新（仅 Android），有新版本时行尾换成提示 */
export function AboutUpdateItem(props: { onOpen: () => void }) {
  const { t } = useSettingsShellI18n();
  const appVersion = useAppVersion();
  const latestVersion = useAppUpdate(state =>
    state.check?.available ? state.check.latest.version : null
  );
  useAutoUpdateCheck();
  return (
    <ListItem
      icon={<IconCircleHelp />}
      label={t("module.about")}
      value={latestVersion ? undefined : (appVersion ?? "")}
      badge={latestVersion ? <UpdateBadge version={latestVersion} /> : undefined}
      onClick={props.onOpen}
    />
  );
}

/** 「关于与更新」行尾的新版本提示：红点 + 版本号 */
function UpdateBadge({ version }: { version: string }) {
  const { t } = useSettingsShellI18n();
  return (
    <span
      className="bg-danger-soft text-danger flex items-center gap-1.5 rounded-full py-0.5 pr-2 pl-1.5 text-[11.5px] font-semibold tabular-nums"
      aria-label={t("update.available", { version })}
    >
      <span className="bg-danger h-1.5 w-1.5 rounded-full" aria-hidden="true" />
      {t("update.badge", { version })}
    </span>
  );
}
