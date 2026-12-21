import type { PluginInfo } from "@tau/plugins/host";
import type { PluginContributionKind } from "@tau/plugins/host";
import type { PluginSystemAccess } from "@tau/plugins/package";
import type { PluginSourceKind, StaticPackageKind, InstalledPlugin, VersionNote } from "./model";
import { pluginMessages, pluginTranslator, type PluginMessageKey } from "./i18n";
const t = pluginTranslator.t;

/** 详情页的显示顺序与文案，按实际注册的稳定类型统计。 */
export const CONTRIBUTION_LABELS: Record<PluginContributionKind, string> = {
  get importer() {
    return t("contribution.importer");
  },
  get page() {
    return t("contribution.page");
  },
  get sidebar() {
    return t("contribution.sidebar");
  },
  get navigation() {
    return t("contribution.navigation");
  },
  get command() {
    return t("contribution.command");
  },
  get settings() {
    return t("contribution.settings");
  },
  get sync() {
    return t("contribution.sync");
  },
  get upload() {
    return t("contribution.upload");
  },
  get ocr() {
    return t("contribution.ocr");
  },
  get asr() {
    return t("contribution.asr");
  },
  get tts() {
    return t("contribution.tts");
  },
  get images() {
    return t("contribution.images");
  },
  get embeddings() {
    return t("contribution.embeddings");
  },
  get video() {
    return t("contribution.video");
  },
  get audio() {
    return t("contribution.audio");
  },
  get publish() {
    return t("contribution.publish");
  },
  get mcp() {
    return t("contribution.mcp");
  },
  get chat() {
    return t("contribution.chat");
  },
  get skill() {
    return t("contribution.skill");
  },
  get ai() {
    return t("contribution.ai");
  },
  get editor() {
    return t("contribution.editor");
  },
  get whiteboard() {
    return t("contribution.whiteboard");
  },
  get excerpts() {
    return t("contribution.excerpts");
  },
  get home() {
    return t("contribution.home");
  },
  get action() {
    return t("contribution.action");
  },
  get "entity-panel"() {
    return t("contribution.entity-panel");
  },
  get "notebook-output"() {
    return t("contribution.notebook-output");
  },
  get "agent-extension-provider"() {
    return t("contribution.agent-extension-provider");
  },
};
/** 用户不熟悉的贡献类型附一句说明。 */
export const CONTRIBUTION_HINTS: Partial<Record<PluginContributionKind, string>> = {
  get "agent-extension-provider"() {
    return t("contribution.agent-extension-provider.hint");
  },
};
export const SYSTEM_ACCESS_LABELS: Record<PluginSystemAccess, string> = {
  get filesystem() {
    return t("access.filesystem");
  },
  get network() {
    return t("access.network");
  },
  get process() {
    return t("access.process");
  },
};
export const SOURCE_LABELS: Record<PluginSourceKind, string> = {
  get center() {
    return t("source.center");
  },
  get zip() {
    return t("source.zip");
  },
};
const STATE_LABELS: Record<PluginInfo["state"], string> = {
  get disabled() {
    return t("state.disabled");
  },
  get activating() {
    return t("state.activating");
  },
  get active() {
    return t("state.active");
  },
  get deactivating() {
    return t("state.deactivating");
  },
  get failed() {
    return t("state.failed");
  },
  get "restart-required"() {
    return t("state.restart-required");
  },
};
export const STATIC_PACKAGE_LABELS: Record<StaticPackageKind, { kind: string; state: string }> = {
  template: {
    get kind() {
      return t("static.template.kind");
    },
    get state() {
      return t("static.template.state");
    },
  },
  skills: {
    get kind() {
      return t("static.skills.kind");
    },
    get state() {
      return t("static.skills.state");
    },
  },
};

export function categoryLabel(id: string): string {
  const key = `category.${id}`;
  return Object.hasOwn(pluginMessages.resources[pluginMessages.fallbackLocale], key)
    ? t(key as PluginMessageKey)
    : id;
}
export function installedPluginState(info: PluginInfo): string {
  if (!info.migration) return STATE_LABELS[info.state];
  const { prepared, total, committed } = info.migration;
  return t("state.migrating", {
    prepared: prepared - committed,
    total: total - committed,
    committed,
  });
}

export function installedPluginError(
  plugin: InstalledPlugin,
  controlError: string
): string | undefined {
  if (plugin.info.migration) return;

  switch (plugin.info.failure) {
    case "activation-timeout":
      return t("error.activationTimeout");
    case "migration-unconfirmed":
      return t("error.migrationUnconfirmed");
    case "cleanup-unconfirmed":
      return t("error.cleanupUnconfirmed");
    case "migration-failed":
      return t("error.migrationFailed", { reason: plugin.info.error ?? t("common.actionFailed") });
    default:
      return controlError || plugin.error || plugin.update?.error;
  }
}
export function versionNote(note: VersionNote, locale: string): string {
  if (note.kind === "requires-app") return t("version.requiresApp", { version: note.version });
  if (note.kind === "published")
    return t("version.published", {
      date: new Intl.DateTimeFormat(locale, {
        year: "numeric",
        month: "short",
        day: "numeric",
        timeZone: "UTC",
      }).format(new Date(note.date + "T00:00:00Z")),
    });
  return t(`version.${note.kind}`);
}
