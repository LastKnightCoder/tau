import { formatSpaceBytes } from "./format";
import type { SpaceOptimizationExceptionView } from "./machine";
import { createI18nRuntime, createLocaleStore, defineI18n, type I18nRuntime } from "@tau/i18n";
import { useI18n, useI18nRuntime } from "@tau/i18n/react";
import zhCN from "./locales/zh-CN.json";
import zhTW from "./locales/zh-TW.json";
import enUS from "./locales/en-US.json";

export const spaceOptimizationMessages = defineI18n({
  fallbackLocale: "zh-CN",
  resources: { "zh-CN": zhCN, "zh-TW": zhTW, "en-US": enUS },
});

const standaloneRuntime = createI18nRuntime({ localeSource: createLocaleStore("zh-CN") });

export function useSpaceOptimizationI18n(explicitRuntime?: I18nRuntime) {
  const contextRuntime = useI18nRuntime();
  return useI18n(spaceOptimizationMessages, explicitRuntime ?? contextRuntime ?? standaloneRuntime);
}

export type SpaceOptimizationTranslator = ReturnType<typeof useSpaceOptimizationI18n>["t"];

export function describeExceptionCopy(
  t: SpaceOptimizationTranslator,
  ex: SpaceOptimizationExceptionView,
  locale: string
) {
  const verified = ex.receipt.databaseSafetyConfirmed === true;
  const precheck = ["disk-full", "sync-busy", "no-need"].includes(ex.reason);
  const confirmed =
    verified &&
    ((ex.reason === "user-stopped" && ex.receipt.syncRecoveryConfirmed === true) ||
      (ex.reason === "sync-pending" && ex.receipt.optimizationSucceededConfirmed === true));
  if (!confirmed && !precheck && ex.reason !== "interrupted")
    return {
      badge: t("ex.unconfirmed.badge"),
      title: t("ex.unconfirmed.title"),
      desc: t("ex.unconfirmed.desc"),
      safety: t("triad.unconfirmedSafety"),
      usable: t("ex.unconfirmed.usable"),
      next: t("ex.unconfirmed.next"),
    };
  const required = ex.requiredTempBytes ?? 0;
  const available = ex.availableDiskBytes ?? 0;
  const bytes = (value: number) => formatSpaceBytes(value, locale);
  return {
    badge: t(`ex.${ex.reason}.badge`),
    title: t(`ex.${ex.reason}.title`),
    desc: t(`ex.${ex.reason}.desc`, {
      before: bytes(ex.beforeBytes),
      after: bytes(ex.afterBytes ?? 0),
      reclaimed: bytes(ex.reclaimedBytes ?? 0),
      required: bytes(required),
      available: bytes(available),
      deficit: bytes(Math.max(0, required - available)),
      reclaimable: bytes(ex.reclaimableBytes ?? 0),
    }),
    safety:
      ex.reason === "unconfirmed"
        ? t("triad.unconfirmedSafety")
        : precheck
          ? t("ex.precheck.unchanged")
          : t(`ex.${ex.reason}.safety`),
    usable: t(`ex.${ex.reason}.usable`),
    next: t(`ex.${ex.reason}.next`),
  };
}
