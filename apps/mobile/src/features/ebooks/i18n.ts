import { defineI18n } from "@tau/i18n";
import { useI18n } from "@tau/i18n/react";
import { mobileI18n } from "../../services/i18n";
import zhCN from "./locales/zh-CN.json";
import zhTW from "./locales/zh-TW.json";
import enUS from "./locales/en-US.json";

export const ebooksMessages = defineI18n({
  fallbackLocale: "zh-CN",
  resources: { "zh-CN": zhCN, "zh-TW": zhTW, "en-US": enUS },
});

export function useEbooksI18n() {
  return useI18n(ebooksMessages, mobileI18n);
}

export const ebooksT = mobileI18n.get(ebooksMessages).t;

/** 只向读者呈现本地化的消息，保留原始错误供调用方判断。 */
export function bookErrorMessage(error: unknown, fallback: string) {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("PDF_INK_PENDING")) return ebooksT("delete.inkPending");
  if (message.includes("EBOOK_ORIGINAL_CHANGED") || message.includes("PDF_INK_SOURCE_CHANGED"))
    return ebooksT("reader.changed");
  if (message.includes("EBOOK_META_CONFLICT")) return ebooksT("meta.conflict");
  if (/EBOOK_\w*CONFLICT|EBOOK_RELATED_CHANGED/.test(message)) return ebooksT("reader.conflict");
  for (const key of [
    "import.drmBlocked",
    "import.invalid",
    "reading.drm",
    "reading.invalidRule",
    "reading.emptyRule",
    "reading.configure",
    "reading.aiOff",
    "reading.incomplete",
  ] as const) {
    if (message === ebooksT(key)) return message;
  }
  return fallback;
}
