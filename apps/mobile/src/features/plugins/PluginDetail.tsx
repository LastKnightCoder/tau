import { bundledPlugins } from "@/config/bundledPlugins";
import { pluginTranslator, usePluginI18n, pluginPermission, pluginError } from "./i18n";
import { pluginControlsTranslator, usePluginControlsI18n } from "./controls.i18n";
import { PluginOperations } from "./PluginOperations";
import {
  createSettingsDraftController,
  SettingsDraftProvider,
  type SettingsDraftController,
} from "@tau/plugins/settings-draft";
import { PluginPageComponentScope } from "../../app/plugins/component-page-scope";
import { filterVisiblePermissions } from "../../config/aiFeature";
import { PluginPermissionControls } from "./PluginPermissionControls";
import { MobileProviderSettings } from "./ProviderSettings";
import { useEffect, useId, useState, type ReactNode } from "react";
import {
  ChevronRight,
  ExternalLink,
  Github,
  MoreHorizontal,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { comparePluginVersions } from "@tau/plugins/package";
import {
  describeCenterPermissions,
  formatPluginLocales,
  formatSize,
  pluginPortalUrl,
  resolvePluginMetadata,
  resolvePluginReadme,
  type CenterRelease,
} from "@tau/plugins/center";
import { Button, ErrorBoundary, Loading, Switch, cn } from "@tau/ui";
import { useNavigator, usePage } from "../../router";
import { ActionSheet } from "../../components/ActionSheet";
import { PageHeaderButton } from "../../components/PageHeader";
import { useMobilePlugins, useMobilePluginStatus } from "../../app/plugins/context";
import type { MobilePluginRuntime } from "../../app/plugins/runtime";
import { PluginPageShell } from "./PluginPageView";
import { CenterInstallSheet } from "./CenterInstallSheet";
import { CompatibilityNote } from "./components/CompatibilityNote";
import { DetailTabs } from "./components/DetailTabs";
import { PluginChangesBanner } from "./components/PluginChangesBanner";
import { PluginIcon } from "./components/PluginIcon";
import { PluginManageSheet } from "./components/PluginManageSheet";
import { PluginSettingsCard } from "./components/PluginSettingsCard";
import {
  SettingsDraftBar,
  SettingsLeaveSheet,
  useSettingsDraftSnapshot,
} from "./components/SettingsDraftBar";
import { PluginMarkdown } from "./components/PluginMarkdown";
import { ReleaseHistoryList } from "./components/ReleaseHistoryList";
import { StoreActionButton } from "./components/StoreActionButton";
import { TargetSummary } from "./components/TargetSummary";
import { PLATFORM_LABELS, categoryLabel } from "./components/centerDisplay";
import {
  STATUS_DISPLAY,
  hasPendingChange,
  lifecycleOf,
  type StatusTone,
} from "./components/pluginStatus";
import { storePrimaryAction, storeActionReason, storeTaskPhase } from "./components/storeActions";
import {
  useMobileCenterConfig,
  useMobileCenterInstall,
  useMobileCenterRelease,
  useMobileCenterResolution,
  useMobileCenterVersions,
} from "./data/center-queries";
import { usePluginManager, type ManagedPluginItem } from "./data/usePluginManager";

const t = pluginTranslator.t;
const tc = pluginControlsTranslator.t;

type DetailTab = "intro" | "settings" | "permissions" | "versions";

const STATUS_DOT: Record<StatusTone, string> = {
  ok: "bg-ok",
  warn: "bg-warn",
  danger: "bg-danger",
  info: "bg-info",
  neutral: "bg-ink-3",
};

const STATUS_TEXT: Record<StatusTone, string> = {
  ok: "text-ok",
  warn: "text-warn",
  danger: "text-danger",
  info: "text-info",
  neutral: "text-ink-3",
};

const swallow = (action: Promise<unknown>) => void action.catch(() => undefined);
const open = (url: string) => swallow(openUrl(url));

/**
 * 插件详情：统一暖纸底 + 圆角分组卡片。顶部一张一体化主身份卡承载身份、摘要与操作，
 * 下方吸顶分段条切换介绍、设置、权限与版本。
 */
export function PluginDetail() {
  return bundledPlugins ? <BundledDetail /> : <OnlineDetail />;
}

function BundledDetail() {
  const { locale } = usePluginI18n();
  const {
    params: { pluginId },
  } = usePage<{ pluginId: string }>();
  const manager = usePluginManager();
  const runtime = useMobilePlugins();
  const [managing, setManaging] = useState(false);
  const [tab, setTab] = useState<"intro" | "settings" | "permissions">("intro");
  const [draft] = useState(() => createSettingsDraftController());
  const snapshot = useSettingsDraftSnapshot(draft);
  useEffect(() => () => draft.dispose(), [draft]);
  const idPrefix = useId();
  const item = manager.items.find(entry => entry.id === pluginId);
  if (!item)
    return (
      <PluginPageShell title={t("detail.title")}>
        {manager.loading ? (
          <Loading minHeight={240} label={t("center.loading")} />
        ) : (
          <p role="alert" className="text-ink-2 p-5">
            {manager.error ? String(manager.error) : t("bundled.missing")}
          </p>
        )}
      </PluginPageShell>
    );
  const { name, description } = resolvePluginMetadata(item, locale);
  const toggle = item.enabled ? "disable" : "enable";
  return (
    <PluginPageShell
      title={name}
      actions={
        manager.managementEnabled && (
          <PageHeaderButton
            icon={<MoreHorizontal size={22} />}
            aria-label={t("detail.manage")}
            onClick={() => setManaging(true)}
          />
        )
      }
    >
      <div className="space-y-3 pb-8">
        <section className="setting-group space-y-2 p-4">
          <div className="flex items-center gap-3">
            <PluginIcon id={pluginId} name={name} size="lg" />
            <div className="min-w-0 flex-1">
              <h1 className="text-ink-1 font-semibold">{name}</h1>
              <p className="text-ink-3 text-[12px]">
                v{item.version} · {STATUS_DISPLAY[lifecycleOf(item).kind].label}
              </p>
            </div>
            <Switch
              checked={item.enabled}
              disabled={!item.actions[toggle].allowed}
              aria-label={t(item.enabled ? "manage.disableName" : "manage.enableName", { name })}
              onCheckedChange={() => swallow(manager.actions.run(toggle, pluginId))}
            />
          </div>
          <p className="text-ink-2 text-[13px]">{description}</p>
        </section>
        {hasPendingChange(item) && <PluginChangesBanner changes={[name]} />}
        {(item.error || manager.actionError) && (
          <p role="alert" className="text-danger px-3 text-[13px]">
            {item.error ?? pluginError(manager.actionError)}
          </p>
        )}
        <DetailTabs
          idPrefix={idPrefix}
          items={[
            { key: "intro", label: t("detail.info") },
            { key: "settings", label: t("common.settings"), dot: snapshot.dirty },
            { key: "permissions", label: t("detail.permissions") },
          ]}
          value={tab}
          onChange={next => void draft.confirmLeave().then(leave => leave && setTab(next))}
        />
        <div
          role="tabpanel"
          id={idPrefix + "-panel-" + tab}
          aria-labelledby={idPrefix + "-tab-" + tab}
        >
          {tab === "intro" && (
            <section className="setting-group space-y-3 p-4 text-[13px]">
              <p>{t("bundled.update")}</p>
              <InfoRow label={t("detail.pluginId")}>{pluginId}</InfoRow>
              <details>
                <summary>{t("bundled.license")}</summary>
                <pre className="text-ink-2 mt-3 text-[12px] break-words whitespace-pre-wrap">
                  {bundledPlugins?.notices[pluginId]}
                </pre>
              </details>
            </section>
          )}
          {tab === "settings" && (
            <SettingsTab runtime={runtime} item={item} manager={manager} draft={draft} />
          )}
          {tab === "permissions" && (
            <PermissionsTab
              pluginId={pluginId}
              pluginName={name}
              permissions={item.permissions ?? []}
              installed
              runtime={runtime}
            />
          )}
        </div>
      </div>
      <PluginManageSheet
        open={managing}
        item={item}
        onClose={() => setManaging(false)}
        onAction={kind => swallow(manager.actions.run(kind, pluginId))}
      />
    </PluginPageShell>
  );
}

function OnlineDetail() {
  const { locale } = usePluginI18n();
  const { params } = usePage<{ pluginId: string }>();
  const pluginId = params.pluginId;
  const config = useMobileCenterConfig();
  const host = config.data?.host ?? null;
  const versions = useMobileCenterVersions(pluginId, "all");
  const { query: resolution } = useMobileCenterResolution(pluginId);
  const manager = usePluginManager();
  const install = useMobileCenterInstall();
  const runtime = useMobilePlugins();
  const idPrefix = useId();
  const [tab, setActiveTab] = useState<DetailTab>("intro");
  const [scrolledPastHero, setScrolledPastHero] = useState(false);
  // 设置分区的草稿跟随详情页实例：切 tab、切分组、返回都先问
  const [draft] = useState(() => createSettingsDraftController());
  const draftSnapshot = useSettingsDraftSnapshot(draft);
  useEffect(() => () => draft.dispose(), [draft]);
  const setTab = (next: DetailTab) =>
    void draft.confirmLeave().then(leave => leave && setActiveTab(next));
  const [installing, setInstalling] = useState(false);
  const [managing, setManaging] = useState(false);
  const [portalSheetOpen, setPortalSheetOpen] = useState(false);

  const history = [
    ...new Map(
      versions.data?.pages.flatMap(page => page.items).map(item => [item.releaseId, item])
    ).values(),
  ].sort((a, b) => comparePluginVersions(b.version, a.version));
  const latest = (host && history.find(item => item.targets[host.platform])) ?? history[0] ?? null;
  const release = useMobileCenterRelease(latest?.releaseId ?? null);
  const installed = manager.items.find(item => item.id === pluginId) ?? null;
  const compatible = resolution.data?.release ?? null;
  const installationEnabled = !!config.data?.installationEnabled;
  const center = release.data ?? null;

  const failure = config.error ?? versions.error ?? release.error;
  if (
    !installed &&
    (manager.loading || config.isPending || versions.isPending || (latest && release.isPending))
  )
    return (
      <PluginPageShell>
        <Loading minHeight={240} label={t("center.loading")} />
      </PluginPageShell>
    );
  if (!installed && (failure || !latest || !center))
    return (
      <PluginPageShell title={t("detail.title")}>
        <div role="alert" className="flex flex-col items-center gap-3 px-6 py-12 text-center">
          <p className="text-ink-1 text-[15px] font-semibold">
            {failure ? t("detail.failed") : t("detail.notFound")}
          </p>
          <p className="text-ink-2 text-[13px] break-words">
            {failure ? String(failure) : t("detail.notFoundHint")}
          </p>
          {failure && (
            <Button
              className="min-h-11"
              onClick={() => void (config.isError ? config.refetch() : versions.refetch())}
            >
              {t("common.retry")}
            </Button>
          )}
        </div>
      </PluginPageShell>
    );

  const manifest = center?.content.manifest;
  const resolvedMeta = resolvePluginMetadata(
    {
      name: manifest?.name ?? installed?.name ?? pluginId,
      description: manifest?.description,
      i18n: manifest?.i18n ?? installed?.i18n,
    },
    locale
  );
  const name = resolvedMeta.name;
  const description = resolvedMeta.description ?? "";
  const primary = storePrimaryAction({
    compatibleVersion: compatible?.version ?? null,
    installed,
    installationEnabled,
  });
  const task = install.task(pluginId);
  const phase = storeTaskPhase(task);
  const permissions = filterVisiblePermissions(
    installed?.permissions ??
      (manifest && "permissions" in manifest ? (manifest.permissions ?? []) : [])
  );
  const status = installed ? lifecycleOf(installed, phase, task?.error) : null;
  const hasStoreAction = !installed || primary.kind !== "installed" || !!phase;
  const hasUpdate = primary.kind === "update" && !phase;
  const hasPendingPermissions = Boolean(
    installed && runtime?.permissions && runtime.permissions.pendingFor(pluginId).length > 0
  );
  const fullyCompatible = Boolean(
    resolution.data && latest && compatible && compatible.version === latest.version
  );

  const tabs: { key: DetailTab; label: string; dot?: boolean }[] = [
    { key: "intro", label: t("detail.intro") },
    ...(installed
      ? [{ key: "settings" as const, label: t("common.settings"), dot: draftSnapshot.dirty }]
      : []),
    { key: "permissions", label: t("detail.permissions"), dot: hasPendingPermissions },
    { key: "versions", label: t("detail.versions"), dot: hasUpdate },
  ];
  const activeTab = tabs.some(item => item.key === tab) ? tab : "intro";

  const canManage = Boolean(installed && manager.managementEnabled);
  const openPortal = () => open(pluginPortalUrl(pluginId));

  return (
    <PluginPageShell
      title={scrolledPastHero ? name : undefined}
      onScroll={event => {
        const past = event.currentTarget.scrollTop > 56;
        if (past !== scrolledPastHero) setScrolledPastHero(past);
      }}
      actions={
        <PageHeaderButton
          icon={<MoreHorizontal size={22} strokeWidth={2.4} />}
          aria-label={canManage ? t("detail.manage") : t("detail.openPortal")}
          onClick={() => (canManage ? setManaging(true) : setPortalSheetOpen(true))}
        />
      }
    >
      <div className="pt-1 pb-[calc(2rem+var(--mobile-screen-safe-bottom))]">
        {/* 1. 一体化主身份卡 */}
        <HeroCard
          pluginId={pluginId}
          name={name}
          description={description}
          publisher={center?.publisher.login ?? null}
          category={manifest?.categories?.[0] ?? null}
          installed={installed}
          installedVersion={installed?.version ?? null}
          latestVersion={latest?.version ?? null}
          updateVersion={primary.kind === "update" ? primary.version : null}
          size={center ? formatSize(center.size) : null}
          status={status}
          hasStoreAction={hasStoreAction}
          primary={primary}
          phase={phase}
          manager={manager}
          onInstall={() => setInstalling(true)}
          onCancel={() => swallow(install.cancel(pluginId))}
          onRetry={() => swallow(install.retry(pluginId))}
        />

        {/* 状态/兼容性提示（按需呈现，不占常规空隙） */}
        <div className="mt-2.5 space-y-2 empty:hidden">
          {storeActionReason(primary) && (
            <p className="text-ink-3 px-3 text-[12px]">{storeActionReason(primary)}</p>
          )}
          {installed && task?.status !== "pending" && hasPendingChange(installed) && (
            <PluginChangesBanner changes={[name]} />
          )}
          {installed?.error && (
            <p
              role="alert"
              className="bg-danger-soft text-ink-1 rounded-[12px] px-3.5 py-2.5 text-[12.5px] leading-relaxed break-words"
            >
              {installed.errorCode ? t(installed.errorCode) : installed.error}
            </p>
          )}
          {host && resolution.isPending ? (
            <p className="text-ink-3 px-3 text-[12px]">{t("detail.checking")}</p>
          ) : resolution.data && latest ? (
            <CompatibilityNote
              latestVersion={latest.version}
              compatibleVersion={compatible?.version ?? null}
              compatibility={resolution.data.compatibility}
            />
          ) : resolution.isError ? (
            <p role="alert" className="text-danger px-3 text-[12px]">
              {t("detail.checkFailed", { error: pluginError(resolution.error) })}
            </p>
          ) : !host && config.data ? (
            <p className="text-ink-3 px-3 text-[12px]">{t("detail.mobileUnsupported")}</p>
          ) : null}
        </div>

        {/* 2. 吸顶暖纸分段 Tab */}
        <DetailTabs idPrefix={idPrefix} items={tabs} value={activeTab} onChange={setTab} />

        {/* 3. Tab 分组卡片内容区 */}
        <div
          role="tabpanel"
          id={`${idPrefix}-panel-${activeTab}`}
          aria-labelledby={`${idPrefix}-tab-${activeTab}`}
          className="min-w-0"
        >
          {activeTab === "intro" && (
            <IntroTab
              pluginId={pluginId}
              release={center}
              host={host?.platform ?? null}
              fullyCompatible={fullyCompatible}
              installedLocales={installed?.locales}
              loading={!!latest && release.isPending}
              editor={!!installed?.editor}
            />
          )}
          {activeTab === "settings" && installed && (
            <SettingsTab runtime={runtime} item={installed} manager={manager} draft={draft} />
          )}
          {activeTab === "permissions" && (
            <PermissionsTab
              pluginId={pluginId}
              pluginName={installed?.name ?? name}
              permissions={permissions}
              installed={!!installed}
              runtime={runtime}
            />
          )}
          {activeTab === "versions" && (
            <VersionsTab
              history={history}
              host={host}
              latest={latest}
              center={center}
              compatible={compatible}
              installed={installed}
              versions={versions}
            />
          )}
        </div>
      </div>

      {installing && (
        <CenterInstallSheet
          pluginId={pluginId}
          name={name}
          installedVersion={installed?.version ?? null}
          installedPermissions={installed?.permissions}
          onClose={() => setInstalling(false)}
        />
      )}
      {installed && (
        <PluginManageSheet
          open={managing}
          item={installed}
          onOpenPortal={openPortal}
          onClose={() => setManaging(false)}
          onAction={(kind, purgeData) => swallow(manager.actions.run(kind, pluginId, purgeData))}
        />
      )}
      {!canManage && (
        <ActionSheet
          open={portalSheetOpen}
          title={name}
          items={[
            {
              key: "portal",
              label: t("detail.openPortal"),
              icon: <ExternalLink size={16} aria-hidden="true" />,
              tone: "sky",
              onClick: openPortal,
            },
          ]}
          onClose={() => setPortalSheetOpen(false)}
        />
      )}
    </PluginPageShell>
  );
}

function HeroCard({
  pluginId,
  name,
  description,
  publisher,
  category,
  installed,
  installedVersion,
  latestVersion,
  updateVersion,
  size,
  status,
  hasStoreAction,
  primary,
  phase,
  manager,
  onInstall,
  onCancel,
  onRetry,
}: {
  pluginId: string;
  name: string;
  description: string;
  publisher: string | null;
  category: Parameters<typeof categoryLabel>[0] | null;
  installed: ManagedPluginItem | null;
  installedVersion: string | null;
  latestVersion: string | null;
  updateVersion: string | null;
  size: string | null;
  status: ReturnType<typeof lifecycleOf> | null;
  hasStoreAction: boolean;
  primary: ReturnType<typeof storePrimaryAction>;
  phase: ReturnType<typeof storeTaskPhase>;
  manager: ReturnType<typeof usePluginManager>;
  onInstall: () => void;
  onCancel: () => void;
  onRetry: () => void;
}) {
  const { locale } = usePluginI18n();
  const meta = [publisher && `@${publisher}`, category && categoryLabel(category)].filter(Boolean);
  const displayStatus = status ? STATUS_DISPLAY[status.kind] : null;
  const toggleKind = installed?.enabled ? "disable" : "enable";
  const versionText =
    updateVersion && installedVersion
      ? `v${installedVersion} → v${updateVersion}`
      : installedVersion
        ? `v${installedVersion}`
        : latestVersion
          ? `v${latestVersion}`
          : "—";

  return (
    <section className="setting-group p-4 text-left">
      <header className="flex items-start gap-3.5">
        <PluginIcon id={pluginId} name={name} size="lg" />
        <div className="min-w-0 flex-1">
          <h1 className="text-ink-1 truncate text-[17.5px] leading-snug font-bold tracking-tight">
            {name}
          </h1>
          {description && (
            <p className="text-ink-2 mt-0.5 line-clamp-2 text-[13px] leading-snug">{description}</p>
          )}
          {meta.length > 0 && (
            <p className="text-ink-3 mt-1 truncate text-[12px]">{meta.join(" · ")}</p>
          )}
        </div>
      </header>

      {/* 左对齐三列核心摘要带：纸面同色无灰底、无竖线 */}
      <dl
        className={cn(
          "border-line-2 mt-3.5 grid grid-cols-3 gap-3 border-t pt-2.5 text-left",
          hasStoreAction && "border-b pb-2.5"
        )}
      >
        <div className="min-w-0">
          <dt className="text-ink-3 text-[11.5px]">{t("detail.status")}</dt>
          <dd className="mt-0.5 truncate text-[13.5px] font-semibold">
            {displayStatus ? (
              <span
                className={cn("inline-flex items-center gap-1.5", STATUS_TEXT[displayStatus.tone])}
              >
                <span
                  aria-hidden
                  className={cn("size-1.5 shrink-0 rounded-full", STATUS_DOT[displayStatus.tone])}
                />
                <span className="truncate">{displayStatus.label}</span>
              </span>
            ) : (
              <span className="text-ink-2">{t("detail.notInstalled")}</span>
            )}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-ink-3 text-[11.5px]">{t("detail.version")}</dt>
          <dd
            className={cn(
              "mt-0.5 truncate text-[13.5px] font-semibold tabular-nums",
              updateVersion ? "text-accent-text" : "text-ink-1"
            )}
          >
            {versionText}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-ink-3 text-[11.5px]">{t("detail.size")}</dt>
          <dd className="text-ink-1 mt-0.5 truncate text-[13.5px] font-semibold tabular-nums">
            {size ?? "—"}
          </dd>
        </div>
      </dl>

      {hasStoreAction && (
        <div className="mt-3">
          <StoreActionButton
            size="lg"
            primary={primary}
            phase={phase}
            onPress={onInstall}
            onCancel={onCancel}
            onRetry={onRetry}
          />
        </div>
      )}

      {installed && manager.managementEnabled && (
        <label className="border-line-2 mt-3 flex items-center justify-between gap-3 border-t pt-3">
          <div className="min-w-0 flex-1">
            <div className="text-ink-1 text-[14.5px] font-medium">{t("detail.enablePlugin")}</div>
            <div className="text-ink-3 mt-0.5 text-[12px]">
              {installed.enabled ? t("detail.enableDescActive") : t("detail.enableDescDisabled")}
            </div>
          </div>
          <Switch
            aria-label={t(installed.enabled ? "manage.disableName" : "manage.enableName", {
              name: resolvePluginMetadata(installed, locale).name,
            })}
            checked={installed.enabled}
            disabled={!installed.actions[toggleKind].allowed}
            onCheckedChange={() => swallow(manager.actions.run(toggleKind, installed.id))}
          />
        </label>
      )}
    </section>
  );
}

function InfoRow({ label, children }: { label: string; children: ReactNode }) {
  usePluginI18n();
  return (
    <div className="border-line-2 flex items-center justify-between gap-4 py-2.5 text-[13.5px] [&+&]:border-t">
      <dt className="text-ink-3 shrink-0">{label}</dt>
      <dd className="text-ink-1 flex min-w-0 items-center justify-end gap-1 truncate text-right">
        {children}
      </dd>
    </div>
  );
}

function SectionHeading({
  title,
  meta,
  first = false,
}: {
  title: string;
  meta?: ReactNode;
  first?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex items-center justify-between gap-2 px-3",
        first ? "mt-0.5 mb-2" : "mt-4 mb-2"
      )}
    >
      <h2 className="text-ink-2 text-[12.5px] font-medium">{title}</h2>
      {meta !== undefined && <span className="text-ink-3 text-[12px] tabular-nums">{meta}</span>}
    </div>
  );
}

function IntroTab({
  pluginId,
  release,
  host,
  fullyCompatible,
  installedLocales,
  loading,
  editor,
}: {
  pluginId: string;
  release: CenterRelease | null;
  host: keyof CenterRelease["targets"] | null;
  fullyCompatible: boolean;
  installedLocales?: readonly string[];
  loading: boolean;
  editor: boolean;
}) {
  const { locale } = usePluginI18n();
  const [techOpen, setTechOpen] = useState(false);
  const manifest = release?.content.manifest;
  const readme = release ? resolvePluginReadme(release.content, locale) : "";
  const declaredLocales = manifest?.locales ?? installedLocales;
  const minApp = host ? release?.targets[host]?.minAppVersion : undefined;
  const published = release
    ? new Intl.DateTimeFormat(locale, {
        year: "numeric",
        month: "short",
        day: "numeric",
        timeZone: "UTC",
      }).format(new Date(release.publishedAt))
    : null;

  return (
    <>
      <section>
        <SectionHeading title={t("detail.readme")} first />
        <div className="setting-group space-y-2.5 p-4">
          {readme ? (
            <PluginMarkdown source={readme} />
          ) : (
            <p className="text-ink-3 text-[13.5px]">
              {loading
                ? t("detail.reading")
                : release
                  ? t("detail.noReadme")
                  : t("detail.offlineReadme")}
            </p>
          )}
          {editor && (
            <p className="border-line-2 text-ink-3 border-t pt-2.5 text-[12px] leading-relaxed">
              {t("detail.searchHint")}
            </p>
          )}
        </div>
      </section>

      <section>
        <SectionHeading title={t("detail.info")} />
        <div className="setting-group px-4">
          <dl>
            {published && <InfoRow label={t("detail.published")}>{published}</InfoRow>}
            {minApp && (
              <InfoRow label={t("detail.requireTau")}>
                <span className="truncate">
                  {fullyCompatible
                    ? `Tau ≥ ${minApp} · ${t("compatibility.full")}`
                    : `Tau ≥ ${minApp}`}
                </span>
              </InfoRow>
            )}
            {manifest?.categories?.length ? (
              <InfoRow label={t("category.label")}>
                {manifest.categories.map(categoryLabel).join("、")}
              </InfoRow>
            ) : null}
            {declaredLocales?.length ? (
              <InfoRow label={t("detail.languages")}>
                {formatPluginLocales(declaredLocales, locale).join(
                  locale.startsWith("zh") ? "、" : ", "
                )}
              </InfoRow>
            ) : null}
            {release?.repository && (
              <InfoRow label={t("detail.source")}>
                <button
                  type="button"
                  className="text-accent-text flex min-w-0 items-center gap-1 font-medium"
                  onClick={() => open(release.repository)}
                >
                  <Github size={13} className="shrink-0" aria-hidden />
                  <span className="truncate">
                    {release.repository.replace(/^https:\/\/github\.com\//, "")}
                  </span>
                </button>
              </InfoRow>
            )}
          </dl>
          <button
            type="button"
            onClick={() => setTechOpen(value => !value)}
            className="border-line-2 text-ink-3 flex w-full items-center justify-between border-t py-2.5 text-left text-[12.5px] first:border-t-0"
          >
            <span>{t("detail.techInfo")}</span>
            <span>{t(techOpen ? "detail.collapse" : "detail.expand")}</span>
          </button>
          {techOpen && (
            <dl className="border-line-2 text-ink-3 space-y-1.5 border-t py-2.5 font-mono text-[12px]">
              <div className="flex items-center justify-between gap-3">
                <dt className="shrink-0">{t("detail.pluginId")}</dt>
                <dd className="truncate text-right">{pluginId}</dd>
              </div>
              {release && (
                <div className="flex items-center justify-between gap-3">
                  <dt className="shrink-0">SHA-256</dt>
                  <dd className="truncate text-right">{release.sha256.slice(0, 12)}…</dd>
                </div>
              )}
            </dl>
          )}
        </div>
      </section>
    </>
  );
}

function SettingsTab({
  runtime,
  item,
  manager,
  draft,
}: {
  runtime: MobilePluginRuntime | null;
  item: ManagedPluginItem;
  manager: ReturnType<typeof usePluginManager>;
  draft: SettingsDraftController;
}) {
  usePluginI18n();
  const navigator = useNavigator();
  const { phase } = useMobilePluginStatus();
  const sections = [...(runtime?.settings.entries() ?? [])].filter(
    ([, entry]) => entry.context.pluginId === item.id && runtime?.active(entry.context)
  );
  const [selected, setSelected] = useState<string | null>(null);
  if (!item.active)
    return phase === "starting" ? (
      <Loading minHeight={160} label={t("center.pluginLoading")} />
    ) : (
      <div className="setting-group flex flex-col items-center gap-3 px-5 py-7 text-center">
        <p className="text-ink-2 text-[13px] leading-relaxed text-pretty">
          {t("detail.settingsUnavailable")}
        </p>
        {manager.managementEnabled && !item.enabled && item.actions.enable.allowed && (
          <Button
            size="sm"
            variant="soft"
            onClick={() => swallow(manager.actions.run("enable", item.id))}
          >
            {t("common.enable")}
          </Button>
        )}
      </div>
    );
  if (!sections.length)
    return (
      <div className="setting-group px-5 py-7 text-center">
        <p className="text-ink-3 text-[13px]">{t("detail.noSettings")}</p>
      </div>
    );
  const [id, active] = sections.find(([key]) => key === selected) ?? sections[0];
  const Component = active.definition.component;
  return (
    <div className="space-y-3">
      {sections.length > 1 && (
        <nav
          aria-label={t("detail.settingsGroups")}
          className="setting-group flex flex-wrap gap-1.5 p-2"
        >
          {sections.map(([key, entry]) => (
            <button
              key={key}
              type="button"
              aria-current={key === id ? "page" : undefined}
              onClick={() => void draft.confirmLeave().then(leave => leave && setSelected(key))}
              className={cn(
                "h-8 rounded-[9px] px-3 text-[13px] transition-colors",
                key === id
                  ? "bg-accent-soft text-accent-text font-semibold"
                  : "text-ink-2 font-medium"
              )}
            >
              {entry.definition.title}
            </button>
          ))}
        </nav>
      )}
      <section aria-label={active.definition.title} className="min-w-0">
        {active.definition.target === "tts" ||
        active.definition.target === "asr" ||
        active.definition.target === "video" ||
        active.definition.target === "audio" ||
        active.definition.target === "images" ? (
          <div className="setting-group p-4">
            <MobileProviderSettings key={id} entry={active} />
          </div>
        ) : active.definition.target === "sync" || active.definition.target === "upload" ? (
          <div className="setting-group space-y-3 p-4">
            <p className="text-ink-2 text-[13px] leading-relaxed text-pretty">
              {t("detail.externalConfigHint")}
            </p>
            <button
              type="button"
              onClick={() =>
                navigator.push(
                  active.definition.target === "sync" ? "syncProvider" : "uploadProvider",
                  {
                    providerId: active.context.pluginId,
                  }
                )
              }
              className="bg-accent-soft text-accent-text flex h-[38px] w-full items-center justify-center gap-1.5 rounded-[11px] px-4 text-[14px] font-semibold transition active:scale-[0.98]"
            >
              {active.definition.target === "sync"
                ? t("detail.syncConfig")
                : t("detail.uploadConfig")}
              <ChevronRight size={15} aria-hidden="true" />
            </button>
          </div>
        ) : Component ? (
          <SettingsDraftProvider controller={draft}>
            <ErrorBoundary key={id}>
              <div className="setting-group p-4">
                <PluginSettingsCard plain>
                  <PluginPageComponentScope context={active.context} guard={draft.confirmLeave}>
                    <Component context={active.context} />
                  </PluginPageComponentScope>
                </PluginSettingsCard>
              </div>
            </ErrorBoundary>
            <SettingsDraftBar controller={draft} />
            <SettingsLeaveSheet controller={draft} />
          </SettingsDraftProvider>
        ) : null}
      </section>
    </div>
  );
}

function PermissionsTab({
  pluginId,
  pluginName,
  permissions,
  installed,
  runtime,
}: {
  pluginId: string;
  pluginName: string;
  permissions: readonly string[];
  installed: boolean;
  runtime: MobilePluginRuntime | null;
}) {
  usePluginI18n();
  usePluginControlsI18n();
  const described = describeCenterPermissions([...permissions]);
  const liveControls = Boolean(installed && runtime?.permissions);

  return (
    <>
      {liveControls && runtime?.permissions ? (
        <PluginPermissionControls
          broker={runtime.permissions}
          database={runtime.workspaceId}
          pluginId={pluginId}
          pluginName={pluginName}
          permissions={permissions}
        />
      ) : (
        <section>
          <SectionHeading
            title={t("detail.permissionsDeclared")}
            meta={described.length > 0 ? described.length : undefined}
            first
          />
          {described.length === 0 ? (
            <div className="setting-group flex items-start gap-3 p-4">
              <span className="bg-ok-soft text-ok grid size-8 shrink-0 place-items-center rounded-[10px]">
                <ShieldCheck size={17} aria-hidden />
              </span>
              <div className="min-w-0 space-y-0.5">
                <div className="text-ink-1 text-[14.5px] font-semibold">
                  {t("install.noPermissions")}
                </div>
                <p className="text-ink-2 text-[12.5px] leading-relaxed text-pretty">
                  {t("detail.noPermissionsHint")}
                </p>
              </div>
            </div>
          ) : (
            <ul className="setting-group divide-line-2 flex flex-col divide-y px-4">
              {described.map(item => (
                <li key={item.permission} className="flex items-center justify-between gap-3 py-3">
                  <span className="text-ink-1 text-[14.5px] font-medium">
                    {pluginPermission(item.permission)}
                  </span>
                  <span className="bg-hover text-ink-3 shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold">
                    {tc("permission.ask")}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {installed && runtime?.data && (
        <PluginOperations data={runtime.data} pluginId={pluginId} database={runtime.workspaceId} />
      )}

      <footer className="text-ink-3 mt-4 flex items-start gap-2 px-3 text-[12px] leading-relaxed">
        <ShieldAlert size={14} className="mt-0.5 shrink-0" aria-hidden />
        <span>{t("detail.riskMobile")}</span>
      </footer>
    </>
  );
}

function VersionsTab({
  history,
  host,
  latest,
  center,
  compatible,
  installed,
  versions,
}: {
  history: readonly CenterRelease[];
  host: NonNullable<ReturnType<typeof useMobileCenterConfig>["data"]>["host"];
  latest: CenterRelease | null;
  center: CenterRelease | null;
  compatible: CenterRelease | null;
  installed: ManagedPluginItem | null;
  versions: ReturnType<typeof useMobileCenterVersions>;
}) {
  usePluginI18n();
  return (
    <>
      {center?.content.changelog && (
        <section>
          <SectionHeading title={t("detail.changelog")} first />
          <div className="setting-group p-4">
            <PluginMarkdown source={center.content.changelog} />
          </div>
        </section>
      )}

      <section>
        <SectionHeading
          title={t("version.history")}
          meta={history.length > 0 ? history.length : undefined}
          first={!center?.content.changelog}
        />
        <div className="setting-group space-y-3 p-4">
          {history.length > 0 ? (
            <ReleaseHistoryList
              platformLabel={host ? PLATFORM_LABELS[host.platform] : t("detail.thisPlatform")}
              items={history.map((item, index) => {
                const minAppVersion = host && item.targets[host.platform]?.minAppVersion;
                return {
                  releaseId: item.releaseId,
                  version: item.version,
                  publishedAt: item.publishedAt,
                  declared: !host || !!item.targets[host.platform],
                  requiredAppVersion:
                    host &&
                    minAppVersion &&
                    comparePluginVersions(host.appVersion, minAppVersion) < 0
                      ? minAppVersion
                      : undefined,
                  latest: index === 0,
                  compatible: item.releaseId === compatible?.releaseId,
                  installed: item.version === installed?.version,
                };
              })}
            />
          ) : (
            <p className="text-ink-3 text-[13px]">
              {versions.isPending ? t("detail.loadingVersions") : t("detail.versionsUnavailable")}
            </p>
          )}
          {versions.hasNextPage && (
            <div className="flex justify-center pt-1">
              <Button
                className="min-h-10"
                loading={versions.isFetchingNextPage}
                onClick={() => void versions.fetchNextPage()}
              >
                {t("detail.moreVersions")}
              </Button>
            </div>
          )}
        </div>
      </section>

      {latest && (
        <section>
          <SectionHeading title={t("detail.compatibilityDetails")} />
          <TargetSummary
            targets={latest.targets}
            platform={host?.platform ?? null}
            appVersion={host?.appVersion ?? null}
          />
          <p className="text-ink-3 mt-2.5 px-3 text-[12px] leading-relaxed">
            {t("detail.versionHint")}
          </p>
        </section>
      )}
    </>
  );
}
