import { databaseSyncLabel, settingsShellTranslator, useSettingsShellI18n } from "./shell.i18n";
// 设置模块页：二级模块以独立路由页呈现（settingsModule，match: "params"）。
// 返回逐级退栈、滚动位置保持、转场与侧滑返回全部由 router 的 Activity 保活机制提供，
// 此组件只负责顶栏 chrome 与模块 → section 的映射。
// 数据域两个主页：「同步」是同步中心（数据库 + 资源文件，服务页见 syncProvider 页），
// 「图片与附件」管新插入图片的上传位置（服务页见 uploadProvider 页）。

import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeftRight, MoreHorizontal, Plus, Trash2 } from "lucide-react";
import { VideoCacheSection } from "./components/VideoCacheSection";
import { AboutSection } from "./about/AboutSection";
import { FeedbackSection } from "./feedback/FeedbackSection";
import { PublicShareManagePage } from "../publicShareManage/PublicShareManagePage";
import { NotificationsSection } from "../reminders/NotificationsSection";
import { AppearanceReadingSection } from "./components/AppearanceReadingSection";
import { CollaborationSection } from "./components/CollaborationSection";
import { AiVoiceSection } from "@/features/settings/components/overview.ai";
import { CreateDatabaseSheet } from "./components/CreateDatabaseSheet";
import { DeleteDatabaseSheet } from "./components/DeleteDatabaseSheet";
import { OverwriteSection } from "./sync/OverwriteSection";
import { ResourceFilesSection } from "./sync/ResourceFilesSection";
import { SyncCenterSection } from "./sync/SyncCenterSection";
import { UploadCenterSection } from "./upload/UploadCenterSection";
import { TtsSettingsSection } from "./tts/TtsSettingsSection";
import { SpeechInputSection } from "./speech/SpeechInputSection";
import { AiModelsSection } from "./ai/AiModelsSection";
import { ImageGenerationSection } from "./images/ImageGenerationSection";
import { MOBILE_AI_ENABLED } from "../../config/aiFeature";
import type { SettingModuleKey, SettingsPageProps } from "./components/types";
import { ActionSheet } from "../../components/ActionSheet";
import { CheckBubble } from "../../components/CheckBubble";
import { GroupLabel } from "../../components/GroupLabel";
import { GroupCard, GroupNote, GroupRow, IconDatabase } from "./components/ui";
import { PageHeader, PageHeaderButton } from "../../components/PageHeader";
import { toast } from "../../components/toast";
import { syncTranslator } from "./sync/i18n";
import { isOptimizationBusy, useSpaceOptimization } from "@tau/shared/space-optimization";
import { useEdgeFade } from "../../hooks/useScrollState";
import { useAppContext } from "../../app/AppContext";
import { useNavigator } from "../../router";
import { databaseDisplayName } from "../../services/database-name";
import { parseInvokeError } from "../../services/errors";
import * as tauri from "../../services/tauri";
import type { DatabaseDeleteInfo, DatabaseItem, DatabaseSyncState } from "../../types";
import {
  DatabaseMaintenanceSection,
  MobileOptimizationBanner,
} from "./space-optimization/DatabaseMaintenanceSection";
import { formatSpaceBytes } from "./space-optimization/i18n";

function getTitle(module: SettingModuleKey): string {
  switch (module) {
    case "about":
      return settingsShellTranslator.t("module.about");
    case "database":
      return settingsShellTranslator.t("module.database");
    case "databases":
      return settingsShellTranslator.t("module.databases");
    case "sync-overwrite":
      return settingsShellTranslator.t("module.sync-overwrite");
    case "collaboration":
      return settingsShellTranslator.t("module.collaboration");
    case "public-share":
      return settingsShellTranslator.t("module.public-share");
    case "sync-status-resource":
      return settingsShellTranslator.t("module.sync-status-resource");
    case "cache":
      return settingsShellTranslator.t("module.cache");
    case "resource":
      return settingsShellTranslator.t("module.resource");
    case "voice":
      return settingsShellTranslator.t("module.voice");
    case "speech-input":
      return settingsShellTranslator.t("module.speech-input");
    case "ai-voice":
      return settingsShellTranslator.t("module.ai-voice");
    case "appearance-reading":
      return settingsShellTranslator.t("module.appearance-reading");
    case "ai-models":
      return settingsShellTranslator.t("module.ai-models");
    case "image-generation":
      return settingsShellTranslator.t("module.image-generation");
    case "feedback":
      return settingsShellTranslator.t("module.feedback");
    case "notifications":
      return settingsShellTranslator.t("module.notifications");
    default:
      return settingsShellTranslator.t("settings");
  }
}

type ModuleSectionProps = SettingsPageProps & {
  module: SettingModuleKey;
  onOpenModule: (module: SettingModuleKey) => void;
  onRegisterSyncMore?: (open: (() => void) | null) => void;
  onOpenDatabaseActions?: (db: DatabaseItem) => void;
  databaseStates?: ReadonlyMap<string, DatabaseSyncState>;
};

/** 数据库列表：切换、新建与删除非当前数据库（从同步中心进入） */
function DatabasesView(props: ModuleSectionProps) {
  const language = useSettingsShellI18n();
  const { t } = language;
  const activeName = props.databases?.activeDatabase ?? "";
  const items = props.databases?.databases ?? [];
  const optimizing = isOptimizationBusy(useSpaceOptimization(activeName));
  const rowDisabled = props.isSyncing || props.isResourceSyncing || optimizing;
  return (
    <div className="page-enter space-y-1">
      <MobileOptimizationBanner database={activeName} />
      <GroupLabel>{t("database.listLabel")}</GroupLabel>
      <GroupCard>
        {items.map(db => {
          const isCurrent = activeName === db.name;
          const displayName = databaseDisplayName(db.name);
          return (
            <GroupRow
              key={db.name}
              disabled={rowDisabled}
              onClick={() => void props.onSwitchDatabase(db.name)}
            >
              <IconDatabase />
              <span className="min-w-0 flex-1">
                <span className="text-ink-1 flex items-center gap-1.5 text-[14.5px] font-medium">
                  <span className="truncate">{displayName}</span>
                  {isCurrent && (
                    <span className="bg-accent-soft text-accent-text shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-semibold">
                      {t("database.currentBadge")}
                    </span>
                  )}
                </span>
                <span className="text-ink-3 block text-[11.5px] tabular-nums">
                  {databaseSyncLabel(props.databaseStates?.get(db.name), language)}
                </span>
              </span>
              {isCurrent ? (
                <CheckBubble />
              ) : (
                <button
                  type="button"
                  disabled={rowDisabled}
                  aria-label={t("database.moreActions", { name: displayName })}
                  onClick={event => {
                    event.stopPropagation();
                    props.onOpenDatabaseActions?.(db);
                  }}
                  onKeyDown={event => {
                    event.stopPropagation();
                  }}
                  className="text-ink-2 active:bg-hover -m-1.5 grid size-11 shrink-0 place-items-center rounded-[10px] transition-colors disabled:opacity-40"
                >
                  <MoreHorizontal size={17} strokeWidth={2} aria-hidden="true" />
                </button>
              )}
            </GroupRow>
          );
        })}
      </GroupCard>
      <GroupNote>
        {items.length <= 1 ? t("database.singleKeepHint") : t("database.switchHint")}
      </GroupNote>
      <DatabaseMaintenanceSection
        database={activeName}
        disabled={props.isSyncing || props.isResourceSyncing}
      />
    </div>
  );
}

function ModuleSection(props: ModuleSectionProps) {
  switch (props.module) {
    case "database":
      return (
        <SyncCenterSection
          setting={props.safeSetting}
          versions={props.versions}
          isSyncing={props.isSyncing}
          syncProgress={props.syncProgress}
          activeDatabase={props.databases?.activeDatabase ?? null}
          onCheckVersions={props.onCheckVersions}
          onSyncUpload={props.onSyncUpload}
          onSyncDownload={props.onSyncDownload}
          resourceProgress={props.resourceSyncProgress}
          resourceStatusFile={props.resourceSyncStatusFile}
          onResourceSyncRefresh={props.onResourceSyncRefresh}
          onResourceSyncStart={props.onResourceSyncStart}
          onUpdateSetting={props.updateSetting}
          onOpenModule={props.onOpenModule}
          onRegisterMore={props.onRegisterSyncMore}
        />
      );
    case "databases":
      return <DatabasesView {...props} />;
    case "sync-overwrite":
      return (
        <OverwriteSection
          versions={props.versions}
          isSyncing={props.isSyncing}
          syncProgress={props.syncProgress}
          onSyncUpload={props.onSyncUpload}
          onSyncDownload={props.onSyncDownload}
        />
      );
    case "cache":
      return (
        <VideoCacheSection safeSetting={props.safeSetting} updateSetting={props.updateSetting} />
      );
    case "resource":
      return (
        <UploadCenterSection
          setting={props.safeSetting}
          updateSetting={props.updateSetting}
          onOpenModule={props.onOpenModule}
        />
      );
    case "voice":
      return MOBILE_AI_ENABLED ? <TtsSettingsSection /> : null;
    case "speech-input":
      return <SpeechInputSection />;
    case "ai-voice":
      return MOBILE_AI_ENABLED ? <AiVoiceSection onOpenModule={props.onOpenModule} /> : null;
    case "appearance-reading":
      return <AppearanceReadingSection imageAppearance={props.safeSetting?.appearance?.image} />;
    case "ai-models":
      return MOBILE_AI_ENABLED ? <AiModelsSection /> : null;
    case "image-generation":
      return MOBILE_AI_ENABLED ? <ImageGenerationSection /> : null;
    case "about":
      return <AboutSection />;
    case "notifications":
      return <NotificationsSection />;
    case "collaboration":
      return <CollaborationSection />;
    case "sync-status-resource":
      return (
        <ResourceFilesSection
          progress={props.resourceSyncProgress}
          statusFile={props.resourceSyncStatusFile}
          isSyncing={props.isResourceSyncing}
          thresholdMB={props.safeSetting?.sync.largeFileThresholdMB}
          onRefresh={props.onResourceSyncRefresh}
          onStart={props.onResourceSyncStart}
          onRetryFailed={props.onResourceSyncRetryFailed}
          onCancel={props.onResourceSyncCancel}
          onOpenModule={props.onOpenModule}
        />
      );
    default:
      return null;
  }
}

export function SettingsModulePage(props: { module: SettingModuleKey }) {
  if (props.module === "feedback") {
    return <FeedbackSection />;
  }
  if (props.module === "public-share") {
    return <PublicShareManagePage />;
  }
  return <SettingsModuleShell module={props.module} />;
}

function SettingsModuleShell(props: { module: SettingModuleKey }) {
  const language = useSettingsShellI18n();
  const { t, locale } = language;
  const navigator = useNavigator();
  const app = useAppContext();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [createDatabaseOpen, setCreateDatabaseOpen] = useState(false);
  const [actionDb, setActionDb] = useState<DatabaseItem | null>(null);
  const [deleteDb, setDeleteDb] = useState<DatabaseItem | null>(null);
  const [deleteInfo, setDeleteInfo] = useState<DatabaseDeleteInfo | null>(null);
  const [deleteInfoLoading, setDeleteInfoLoading] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [databaseStates, setDatabaseStates] = useState(() => new Map<string, DatabaseSyncState>());
  const inspectSeqRef = useRef(0);
  const [syncMoreAction, setSyncMoreAction] = useState<(() => void) | null>(null);
  const registerSyncMore = useCallback((open: (() => void) | null) => {
    setSyncMoreAction(() => open);
  }, []);
  useEdgeFade(scrollRef, { bottom: false });

  useEffect(() => {
    if (props.module !== "databases" || !app.bootstrap.databases) return;
    let current = true;
    setDatabaseStates(new Map());
    void tauri
      .listDatabaseSyncStates()
      .then(states => {
        if (!current) return;
        // 列表查询可能晚于单库预检返回，保留更近的预检结果。
        setDatabaseStates(inspected => {
          const next = new Map(states.map(state => [state.name, state]));
          for (const [name, state] of inspected) next.set(name, state);
          return next;
        });
      })
      .catch(() => {
        if (current) console.warn("[database] 无法读取数据库同步状态");
      });
    return () => {
      current = false;
    };
  }, [props.module, app.bootstrap.databases]);

  const openDatabaseActions = useCallback((db: DatabaseItem) => {
    setActionDb(db);
    setDeleteInfo(null);
    setInspectError(null);
    setDeleteInfoLoading(true);
    const seq = ++inspectSeqRef.current;
    void tauri
      .inspectDatabaseDelete(db.name)
      .then(result => {
        if (inspectSeqRef.current !== seq) return;
        if (result.name !== db.name || !result.targetId) throw new Error("DB_DELETE_CHANGED");
        setDeleteInfo(result);
        setDatabaseStates(states => new Map(states).set(db.name, result));
      })
      .catch(error => {
        if (inspectSeqRef.current !== seq) return;
        setInspectError(parseInvokeError(error).code || "DB_DELETE_UNAVAILABLE");
      })
      .finally(() => {
        if (inspectSeqRef.current === seq) {
          setDeleteInfoLoading(false);
        }
      });
  }, []);

  const openModule = (module: SettingModuleKey) => {
    navigator.push("settingsModule", { module });
  };

  const activeDatabase = app.bootstrap.databases?.activeDatabase ?? "";
  const optimizing = isOptimizationBusy(useSpaceOptimization(activeDatabase));

  const headerActions =
    props.module === "databases" ? (
      <button
        type="button"
        disabled={app.syncSettings.isSyncing || app.resourceSync.isResourceSyncing || optimizing}
        onClick={() => setCreateDatabaseOpen(true)}
        className="bg-accent text-ink-inverse active:bg-accent-hover inline-flex h-8 shrink-0 items-center gap-1 rounded-full px-3 text-[13px] font-semibold transition-opacity disabled:opacity-45"
      >
        <Plus size={14} strokeWidth={2.4} aria-hidden="true" />
        <span>{t("database.newAction")}</span>
      </button>
    ) : props.module === "database" && syncMoreAction ? (
      <PageHeaderButton
        icon={<MoreHorizontal size={22} strokeWidth={2.2} aria-hidden="true" />}
        aria-label={syncTranslator.t("automatic.moreActions")}
        onClick={syncMoreAction}
      />
    ) : undefined;

  return (
    <div className="mobile-kb-screen bg-page fixed inset-0 z-50 flex flex-col">
      <PageHeader
        title={getTitle(props.module)}
        actions={headerActions}
        onBack={() => navigator.goBack("ui")}
      />

      <div
        ref={scrollRef}
        className="edge-fade-scroll mobile-page-scroll flex-1 overflow-y-auto px-4"
      >
        <ModuleSection
          module={props.module}
          onOpenModule={openModule}
          onRegisterSyncMore={props.module === "database" ? registerSyncMore : undefined}
          onOpenDatabaseActions={props.module === "databases" ? openDatabaseActions : undefined}
          databaseStates={databaseStates}
          safeSetting={app.syncSettings.safeSetting}
          databases={app.bootstrap.databases}
          versions={app.bootstrap.versions}
          isSavingSetting={app.syncSettings.isSavingSetting}
          isSyncing={app.syncSettings.isSyncing}
          syncProgress={app.syncSettings.syncProgress}
          resourceSyncProgress={app.resourceSync.progress}
          resourceSyncStatusFile={app.resourceSync.statusFile}
          isResourceSyncing={app.resourceSync.isResourceSyncing}
          onSwitchDatabase={app.handleSwitchDatabase}
          onSaveSetting={app.handleSaveSetting}
          onCheckVersions={app.handleCheckVersions}
          onSyncUpload={app.handleSyncUpload}
          onSyncDownload={app.handleSyncDownload}
          onResourceSyncRefresh={app.handleResourceSyncRefresh}
          onResourceSyncStart={app.handleResourceSyncStart}
          onResourceSyncRetryFailed={app.handleResourceSyncRetryFailed}
          onResourceSyncCancel={app.handleResourceSyncCancel}
          updateSetting={app.syncSettings.updateSetting}
        />
      </div>

      {props.module === "databases" && (
        <>
          <CreateDatabaseSheet
            open={createDatabaseOpen}
            busy={app.syncSettings.isSyncing || app.resourceSync.isResourceSyncing}
            existingNames={(app.bootstrap.databases?.databases ?? []).map(db => db.name)}
            onClose={() => setCreateDatabaseOpen(false)}
            onCreate={app.handleCreateDatabase}
          />
          <ActionSheet
            open={actionDb !== null}
            kind={t("module.databases")}
            title={actionDb ? databaseDisplayName(actionDb.name) : undefined}
            subtitle={
              actionDb
                ? (() => {
                    const matched =
                      deleteInfo && deleteInfo.name === actionDb.name ? deleteInfo : null;
                    const syncLabel = databaseSyncLabel(
                      matched ?? databaseStates.get(actionDb.name),
                      language
                    );
                    if (matched && matched.estimatedBytes > 0) {
                      return `${syncLabel} · ${t("database.action.sizeApprox", {
                        size: formatSpaceBytes(matched.estimatedBytes, locale),
                      })}`;
                    }
                    return syncLabel;
                  })()
                : undefined
            }
            items={
              actionDb
                ? [
                    {
                      key: "switch",
                      label: t("database.action.switch"),
                      desc: t("database.action.switchDesc"),
                      icon: <ArrowLeftRight size={16} strokeWidth={2} aria-hidden="true" />,
                      tone: "apricot",
                      onClick: () => void app.handleSwitchDatabase(actionDb.name),
                    },
                    {
                      key: "delete",
                      label: t("database.action.delete"),
                      desc: t("database.action.deleteDesc"),
                      icon: <Trash2 size={16} strokeWidth={2} aria-hidden="true" />,
                      danger: true,
                      onClick: () => setDeleteDb(actionDb),
                    },
                  ]
                : []
            }
            onClose={() => setActionDb(null)}
          />
          <DeleteDatabaseSheet
            open={deleteDb !== null}
            database={deleteDb}
            info={deleteInfo && deleteDb && deleteInfo.name === deleteDb.name ? deleteInfo : null}
            infoLoading={deleteInfoLoading}
            inspectError={inspectError}
            busy={app.syncSettings.isSyncing || app.resourceSync.isResourceSyncing || optimizing}
            onClose={() => setDeleteDb(null)}
            onDelete={app.handleDeleteDatabase}
            onDeleted={res => {
              const display = databaseDisplayName(res.deletedDatabase);
              toast.success(
                res.freedBytes > 0
                  ? t("database.deletedWithSize", {
                      name: display,
                      size: formatSpaceBytes(res.freedBytes, locale),
                    })
                  : t("database.deleted", { name: display })
              );
            }}
          />
        </>
      )}
    </div>
  );
}
