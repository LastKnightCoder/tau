// 同步服务列表：点已配置的行即切换（先探测云端），点 ⓘ 进服务页修改配置；未配置的行整行进服务页。

import { bundledPlugins } from "@/config/bundledPlugins";
import { pluginTranslator } from "../../plugins/i18n";
import { storageTranslator } from "../storage/i18n";
import { syncTranslator, useSyncI18n } from "./i18n";
import { useRef } from "react";
import { Check, ChevronRight, Info, LoaderCircle, Plus } from "lucide-react";
import { syncProviderSupportsRealtime } from "@tau/plugins/provider-host";
import { PortalScope } from "@tau/ui";
import { useMobilePlugins } from "../../../app/plugins/context";
import { GroupLabel } from "../../../components/GroupLabel";
import { PageHeader } from "../../../components/PageHeader";
import { useAppContext } from "../../../app/AppContext";
import { useEdgeFade } from "../../../hooks/useScrollState";
import { useNavigator } from "../../../router";
import { GroupCard, GroupRow, LetterTile } from "../components/ui";
import { useSyncProviders } from "./providers";
import { useSyncSwitch } from "./useSyncSwitch";

export function SyncProvidersPage() {
  useSyncI18n();
  const app = useAppContext();
  const navigator = useNavigator();
  const scrollRef = useRef<HTMLDivElement>(null);
  useEdgeFade(scrollRef);
  const providers = useSyncProviders();
  const plugins = useMobilePlugins();
  const switcher = useSyncSwitch();
  const setting = app.syncSettings.safeSetting;
  const current = setting?.sync.active === "plugin" ? setting.sync.plugin?.id : undefined;
  const open = (providerId: string) => navigator.push("syncProvider", { providerId });

  return (
    <PortalScope>
      <div className="mobile-kb-screen bg-page fixed inset-0 z-50 flex flex-col">
        <PageHeader
          title={syncTranslator.t("service.title")}
          onBack={() => navigator.goBack("ui")}
        />
        <div
          ref={scrollRef}
          className="edge-fade-scroll mobile-page-scroll flex-1 overflow-y-auto px-4"
        >
          <div className="page-enter space-y-1">
            <GroupLabel>{syncTranslator.t("service.installed")}</GroupLabel>
            <GroupCard>
              {setting &&
                providers.map(provider => {
                  const configured = provider.isConfigured(setting);
                  const isCurrent = provider.id === current;
                  const realtime = syncProviderSupportsRealtime(
                    plugins?.sync,
                    provider.id,
                    provider.stored(setting)
                  );
                  return (
                    <GroupRow
                      key={provider.id}
                      disabled={!!switcher.probing}
                      onClick={() =>
                        !configured
                          ? open(provider.id)
                          : isCurrent
                            ? undefined
                            : void switcher.request(provider.id, provider.name)
                      }
                    >
                      <LetterTile
                        letter={provider.tile.letter}
                        className={provider.tile.className}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="text-ink-1 text-tau-body inline-flex flex-wrap items-center gap-1.5 font-medium">
                          <span>{provider.name}</span>
                          {realtime && (
                            <span className="bg-accent-soft text-accent-text text-tau-micro rounded-full px-2 py-0.5 font-semibold">
                              {syncTranslator.t("provider.realtimeSupported")}
                            </span>
                          )}
                        </span>
                        <span className="text-ink-3 text-tau-sm block truncate">
                          {provider.summary(setting)}
                        </span>
                        {provider.foregroundOnly && (
                          <span className="text-ink-3 text-tau-sm block">
                            {storageTranslator.t("provider.foregroundOnly")}
                          </span>
                        )}
                      </span>
                      {switcher.probing === provider.id ? (
                        <LoaderCircle
                          size={18}
                          className="text-ink-3 animate-spin"
                          aria-hidden="true"
                        />
                      ) : isCurrent ? (
                        <Check
                          size={20}
                          className="text-accent shrink-0"
                          aria-label={syncTranslator.t("service.current")}
                        />
                      ) : null}
                      {configured ? (
                        <button
                          type="button"
                          aria-label={syncTranslator.t("provider.configAria", {
                            name: provider.name,
                          })}
                          className="text-accent-text -mr-1 grid h-9 w-9 shrink-0 place-items-center"
                          onClick={event => {
                            event.stopPropagation();
                            open(provider.id);
                          }}
                        >
                          <Info size={20} aria-hidden="true" />
                        </button>
                      ) : (
                        <ChevronRight
                          size={18}
                          className="text-ink-3 shrink-0"
                          aria-hidden="true"
                        />
                      )}
                    </GroupRow>
                  );
                })}
              {bundledPlugins && !bundledPlugins.categories.includes("sync") ? (
                <GroupRow>
                  <span className="text-ink-3 text-tau-sm">
                    {pluginTranslator.t("bundled.unavailable")}
                  </span>
                </GroupRow>
              ) : (
                <GroupRow
                  onClick={() =>
                    navigator.push("plugins", { tab: bundledPlugins ? "installed" : "store" })
                  }
                >
                  <span className="bg-page text-ink-2 grid h-[34px] w-[34px] shrink-0 place-items-center rounded-xl">
                    <Plus size={17} aria-hidden="true" />
                  </span>
                  <span className="text-accent-text text-tau-body min-w-0 flex-1">
                    {bundledPlugins
                      ? pluginTranslator.t("bundled.service")
                      : syncTranslator.t("service.add")}
                  </span>
                  <ChevronRight size={18} className="text-ink-3 shrink-0" aria-hidden="true" />
                </GroupRow>
              )}
            </GroupCard>
          </div>
        </div>
        {switcher.sheet}
      </div>
    </PortalScope>
  );
}
