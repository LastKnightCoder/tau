// 长图导出全屏预览页（overlay）：真实只读 Editor 渲染 + 4 套纸张主题 + 留白/元素开关 + snapdom 2x 截图导出。

import { useEffect, useMemo, useRef, useState } from "react";
import { Download, Loader2, Share2 } from "lucide-react";
import { snapdom, type LocalFont } from "@zumer/snapdom";
import type { Descendant } from "slate";
import { Editor, createValueDocument } from "@tau/editor";
import { mobileContentMetrics } from "../../app/plugins/content";
import { PageHeader } from "../../components/PageHeader";
import { toast } from "../../components/toast";
import { useMobileContentKit } from "../../services/editorKit";
import * as tauri from "../../services/tauri";
import { Z_INDEX } from "../../router/zIndex";
import { readReadingFontFile } from "../settings/readingFont/api";
import { readingFontFamily, type ReadingFontId } from "../settings/readingFont/fonts";
import { useInstalledReadingFonts } from "../settings/readingFont/queries";
import {
  blobToBase64,
  blobToDataUrl,
  buildExportFileName,
  isUnsupportedPlatformError,
  triggerBrowserDownload,
} from "./exportContent";
import {
  EXPORT_PADDINGS,
  EXPORT_PAPER_THEMES,
  loadImageExportPreferences,
  saveImageExportPreferences,
  type ExportPaddingId,
  type ImageExportPreferences,
} from "./exportStyles";
import { useContentExportI18n } from "./i18n";

type ContentImageExportPageProps = {
  contentId: number;
  title?: string;
  updatedAt?: number;
  onBack: () => void;
};

async function waitForFontsReady(timeoutMs = 1500): Promise<void> {
  if (typeof document === "undefined") return;
  const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
  if (!fonts?.ready) return;
  await Promise.race([
    Promise.resolve(fonts.ready).catch(() => undefined),
    new Promise(resolve => window.setTimeout(resolve, timeoutMs)),
  ]);
}

export function ContentImageExportPage({
  contentId,
  title = "",
  updatedAt,
  onBack,
}: ContentImageExportPageProps) {
  const { t, locale } = useContentExportI18n();
  const contentKit = useMobileContentKit("read");
  const installedFonts = useInstalledReadingFonts(true).data;
  const captureRef = useRef<HTMLDivElement | null>(null);
  const fontCache = useRef<{ key: string; fonts: Promise<LocalFont[]> } | null>(null);
  useEffect(
    () => () => {
      fontCache.current = null;
    },
    []
  );
  const [prefs, setPrefs] = useState<ImageExportPreferences>(() => loadImageExportPreferences());
  const [content, setContent] = useState<Descendant[] | null>(null);
  const [wordCount, setWordCount] = useState<number>(0);
  const [resolvedTime, setResolvedTime] = useState<number>(updatedAt ?? Date.now());
  const [loadError, setLoadError] = useState(false);
  const [exporting, setExporting] = useState<"save" | "share" | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoadError(false);
    tauri
      .getContentDetail(contentId)
      .then(detail => {
        if (cancelled) return;
        setContent(detail.content);
        setWordCount(detail.count > 0 ? detail.count : mobileContentMetrics.count(detail.content));
        if (!updatedAt) setResolvedTime(detail.updateTime);
      })
      .catch(() => {
        if (!cancelled) setLoadError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [contentId, updatedAt]);

  const updatePrefs = (patch: Partial<ImageExportPreferences>) => {
    setPrefs(prev => {
      const next = { ...prev, ...patch };
      saveImageExportPreferences(next);
      return next;
    });
  };

  const theme = useMemo(
    () => EXPORT_PAPER_THEMES.find(item => item.id === prefs.theme) ?? EXPORT_PAPER_THEMES[0],
    [prefs.theme]
  );
  const padding = EXPORT_PADDINGS[prefs.padding];
  const doc = useMemo(() => createValueDocument(content ?? []), [content]);
  const cleanTitle = title.trim();
  const dateLabel = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        year: "numeric",
        month: "short",
        day: "numeric",
      }).format(new Date(resolvedTime)),
    [locale, resolvedTime]
  );

  const collectActiveLocalFonts = async (): Promise<LocalFont[] | undefined> => {
    if (typeof document === "undefined" || !installedFonts?.length) return undefined;
    const activeCss = document.documentElement.style.getPropertyValue("--mobile-reading-font");
    if (!activeCss) return undefined;
    const matched = installedFonts.find(font =>
      activeCss.includes(readingFontFamily(font.id as ReadingFontId))
    );
    if (!matched) return undefined;
    const family = readingFontFamily(matched.id as ReadingFontId);
    const key = `${matched.id}:${matched.version}:${matched.files.map(file => file.sha256).join(":")}`;
    if (fontCache.current?.key !== key) {
      const fonts = Promise.all(
        matched.files.map(async file => ({
          family,
          src: await blobToDataUrl(
            new Blob([await readReadingFontFile(matched.id, file.style)], { type: "font/woff2" })
          ),
          weight: file.weight,
        }))
      );
      fontCache.current = { key, fonts };
      void fonts.catch(() => {
        if (fontCache.current?.fonts === fonts) fontCache.current = null;
      });
    }
    try {
      return await fontCache.current.fonts;
    } catch (error) {
      console.warn("[content-export] 导出字体不可用，使用系统字体", error);
      return undefined;
    }
  };

  const capturePngBlob = async (): Promise<Blob> => {
    const node = captureRef.current;
    if (!node) throw new Error("CAPTURE_NODE_MISSING");
    await waitForFontsReady();
    const localFonts = await collectActiveLocalFonts();
    return snapdom.toBlob(node, {
      type: "png",
      scale: 2,
      backgroundColor: theme.outerBg,
      embedFonts: true,
      cache: "disabled",
      ...(localFonts ? { localFonts } : {}),
    });
  };

  const handleExport = async (mode: "save" | "share") => {
    if (exporting || !content) return;
    setExporting(mode);
    try {
      const blob = await capturePngBlob();
      const fileName = buildExportFileName(cleanTitle || "tau-note", "png");
      const base64Data = await blobToBase64(blob);
      try {
        if (mode === "save") {
          const result = await tauri.exportSaveImage({ fileName, base64Data });
          if (result.mode === "saved") {
            toast.success(t("image.saved"));
          }
        } else {
          await tauri.exportShareFile({
            fileName,
            mimeType: "image/png",
            title: cleanTitle || fileName,
            base64Data,
          });
        }
      } catch (error) {
        if (isUnsupportedPlatformError(error)) {
          triggerBrowserDownload(blob, fileName);
          toast.success(t("feedback.downloaded"));
          return;
        }
        toast.error(t(mode === "save" ? "image.saveFailed" : "feedback.shareFailed"));
      }
    } catch {
      toast.error(t("image.renderFailed"));
    } finally {
      setExporting(null);
    }
  };

  return (
    <div
      className="mobile-kb-screen bg-page fixed inset-0 flex flex-col"
      style={{ zIndex: Z_INDEX.OVERLAY_SHEET }}
    >
      <PageHeader title={t("image.title")} onBack={onBack} />

      {/* 预览画布区 */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4">
        {loadError ? (
          <div className="text-ink-3 flex h-48 items-center justify-center text-sm">
            {t("image.loadFailed")}
          </div>
        ) : !content ? (
          <div className="text-ink-3 flex h-48 items-center justify-center gap-2 text-sm">
            <Loader2 size={16} className="animate-spin" />
            <span>{t("image.loading")}</span>
          </div>
        ) : (
          <div className="mx-auto w-full max-w-[420px]">
            <div
              ref={captureRef}
              data-image-export
              style={{
                backgroundColor: theme.outerBg,
                padding: `${padding.outer}px`,
                borderRadius: "20px",
              }}
            >
              <div
                data-theme={theme.themeFamily}
                data-mode={theme.mode}
                style={{
                  ...theme.cardVars,
                  backgroundColor: theme.cardBg,
                  color: theme.ink1,
                  border: `1px solid ${theme.borderColor}`,
                  borderRadius: "16px",
                  padding: `${padding.innerY}px ${padding.innerX}px`,
                  boxShadow: "0 10px 28px rgba(0, 0, 0, 0.06)",
                }}
              >
                {/* 顶部装饰细线 */}
                <div
                  className="mb-3.5 h-[2.5px] w-8 rounded-full"
                  style={{ backgroundColor: theme.accent, opacity: 0.55 }}
                  aria-hidden
                />

                {prefs.showTitle && cleanTitle ? (
                  <h2
                    className="mobile-reading-font mb-2.5 text-[20px] leading-[1.35] font-extrabold tracking-tight break-words"
                    style={{ color: theme.ink1 }}
                  >
                    {cleanTitle}
                  </h2>
                ) : null}

                {prefs.showDate ? (
                  <p
                    className="mb-4 flex items-center gap-1.5 text-[11.5px] font-semibold tabular-nums"
                    style={{ color: theme.ink3 }}
                  >
                    <span>{dateLabel}</span>
                    {wordCount > 0 ? (
                      <>
                        <span aria-hidden>·</span>
                        <span>{t("image.words", { count: wordCount.toLocaleString(locale) })}</span>
                      </>
                    ) : null}
                  </p>
                ) : null}

                <div className="mobile-reading-font pointer-events-none min-w-0">
                  <Editor
                    kit={contentKit}
                    className="mobile-card-editor-content"
                    readonly
                    document={doc}
                  />
                </div>

                {prefs.showSignature ? (
                  <div
                    className="mt-6 flex items-center justify-between border-t pt-3 text-[11px] font-semibold"
                    style={{ borderColor: theme.borderColor, color: theme.ink3 }}
                  >
                    <span>{t("image.signature")}</span>
                    <span
                      className="h-1.5 w-1.5 rounded-full"
                      style={{ backgroundColor: theme.accent }}
                      aria-hidden
                    />
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 底部样式控制与导出操作栏 */}
      <div
        className="bg-surface border-line-2 shrink-0 border-t px-4 pt-3"
        style={{ paddingBottom: "calc(var(--mobile-safe-bottom) + 12px)" }}
      >
        {/* 纸张风格 */}
        <div className="flex items-center gap-2">
          {EXPORT_PAPER_THEMES.map(item => {
            const active = prefs.theme === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => updatePrefs({ theme: item.id })}
                className={`flex flex-1 items-center justify-center gap-1.5 rounded-[12px] py-2 text-[12px] font-bold transition-colors ${
                  active ? "bg-accent-soft text-accent-text" : "bg-page text-ink-2 active:bg-hover"
                }`}
              >
                <span
                  className="border-line-1 h-3.5 w-3.5 shrink-0 rounded-full border"
                  style={{ backgroundColor: item.swatch }}
                  aria-hidden
                />
                <span className="truncate">{t(item.labelKey)}</span>
              </button>
            );
          })}
        </div>

        {/* 留白 + 元素开关 */}
        <div className="mt-2.5 flex items-center gap-2 overflow-x-auto pb-0.5">
          <div className="bg-page flex shrink-0 items-center rounded-[10px] p-0.5">
            {(["sm", "md", "lg"] as ExportPaddingId[]).map(pad => {
              const active = prefs.padding === pad;
              return (
                <button
                  key={pad}
                  type="button"
                  onClick={() => updatePrefs({ padding: pad })}
                  className={`rounded-[8px] px-2.5 py-1 text-[11.5px] font-bold transition-colors ${
                    active ? "bg-surface text-ink-1 shadow-xs" : "text-ink-3"
                  }`}
                >
                  {t(EXPORT_PADDINGS[pad].labelKey)}
                </button>
              );
            })}
          </div>

          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {cleanTitle ? (
              <button
                type="button"
                aria-pressed={prefs.showTitle}
                onClick={() => updatePrefs({ showTitle: !prefs.showTitle })}
                className={`rounded-full px-2.5 py-1 text-[11.5px] font-bold transition-colors ${
                  prefs.showTitle ? "bg-accent-soft text-accent-text" : "bg-page text-ink-3"
                }`}
              >
                {t("image.showTitle")}
              </button>
            ) : null}
            <button
              type="button"
              aria-pressed={prefs.showDate}
              onClick={() => updatePrefs({ showDate: !prefs.showDate })}
              className={`rounded-full px-2.5 py-1 text-[11.5px] font-bold transition-colors ${
                prefs.showDate ? "bg-accent-soft text-accent-text" : "bg-page text-ink-3"
              }`}
            >
              {t("image.showDate")}
            </button>
            <button
              type="button"
              aria-pressed={prefs.showSignature}
              onClick={() => updatePrefs({ showSignature: !prefs.showSignature })}
              className={`rounded-full px-2.5 py-1 text-[11.5px] font-bold transition-colors ${
                prefs.showSignature ? "bg-accent-soft text-accent-text" : "bg-page text-ink-3"
              }`}
            >
              {t("image.showSignature")}
            </button>
          </div>
        </div>

        {/* 底部双按钮：次按钮「存相册」+ 唯一主按钮「系统分享」 */}
        <div className="mt-3 flex items-center gap-2.5">
          <button
            type="button"
            disabled={!content || exporting !== null}
            onClick={() => void handleExport("save")}
            className="border-line-1 bg-page text-ink-1 flex flex-1 items-center justify-center gap-1.5 rounded-[14px] border py-3 text-[14px] font-extrabold transition-transform active:scale-[0.98] disabled:opacity-50"
          >
            {exporting === "save" ? (
              <Loader2 size={16} className="animate-spin" />
            ) : (
              <Download size={16} strokeWidth={2.2} />
            )}
            <span>{exporting === "save" ? t("image.rendering") : t("image.save")}</span>
          </button>
          <button
            type="button"
            disabled={!content || exporting !== null}
            onClick={() => void handleExport("share")}
            className="bg-accent text-ink-inverse shadow-lift flex flex-1 items-center justify-center gap-1.5 rounded-[14px] py-3 text-[14px] font-extrabold transition-transform active:scale-[0.98] disabled:opacity-50"
          >
            {exporting === "share" ? (
              <Loader2 size={16} className="animate-spin" />
            ) : (
              <Share2 size={16} strokeWidth={2.2} />
            )}
            <span>{exporting === "share" ? t("image.rendering") : t("image.share")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
