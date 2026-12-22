import { ebooksT } from "../i18n";
import { Minus, Plus, RotateCcw } from "lucide-react";
import type {
  EbookColumnWidth,
  EbookFontFamily,
  EbookPageTheme,
  EbookTypographyPrefs,
} from "@tau/epub-engine";
import { cn } from "@tau/ui";
import BottomSheet from "../../../components/BottomSheet";
import { useWindowClass } from "../../../router/windowClass";
import { useEbooksI18n } from "../i18n";

interface TypographySheetProps {
  open: boolean;
  canSpread: boolean;
  prefs: EbookTypographyPrefs;
  onPatch: (patch: Partial<EbookTypographyPrefs>) => void;
  onReset: () => void;
  onClose: () => void;
}

const PAGE_THEMES: Array<{ key: EbookPageTheme; label: string; bg: string; fg: string }> = [
  {
    key: "paper",
    get label() {
      return ebooksT("reading.warm");
    },
    bg: "#fffdf9",
    fg: "#43392c",
  },
  {
    key: "white",
    get label() {
      return ebooksT("reading.white");
    },
    bg: "#ffffff",
    fg: "#242424",
  },
  {
    key: "green",
    get label() {
      return ebooksT("reading.green");
    },
    bg: "#e9f2e6",
    fg: "#243326",
  },
  {
    key: "night",
    get label() {
      return ebooksT("reading.night");
    },
    bg: "#1d1a16",
    fg: "#e4dac8",
  },
];

const FONTS: Array<{ key: EbookFontFamily; label: string }> = [
  {
    key: "default",
    get label() {
      return ebooksT("reading.tau");
    },
  },
  {
    key: "serif",
    get label() {
      return ebooksT("reading.serif");
    },
  },
  {
    key: "kai",
    get label() {
      return ebooksT("reading.kai");
    },
  },
  {
    key: "publisher",
    get label() {
      return ebooksT("reading.publisher");
    },
  },
];

const WIDTHS: Array<{ key: EbookColumnWidth; label: string }> = [
  {
    key: "narrow",
    get label() {
      return ebooksT("reading.narrow");
    },
  },
  {
    key: "medium",
    get label() {
      return ebooksT("reading.medium");
    },
  },
  {
    key: "wide",
    get label() {
      return ebooksT("reading.wide");
    },
  },
];

export function TypographySheet({
  open,
  canSpread,
  prefs,
  onPatch,
  onReset,
  onClose,
}: TypographySheetProps) {
  const { t } = useEbooksI18n();
  const windowClass = useWindowClass();
  const isPhone = windowClass === "compact";

  const flowMode =
    prefs.flow === "scrolled" ? "scrolled" : canSpread && prefs.spread ? "spread" : "single";

  return (
    <BottomSheet open={open} title={t("reader.typography")} onClose={onClose}>
      <div className="space-y-4 pb-2">
        {/* 阅读方式 */}
        <div className="space-y-2">
          <div className="flex items-center justify-between text-[12px]">
            <span className="text-ink-2 font-bold">{ebooksT("reading.mode")}</span>
            <span className="text-ink-3">
              {canSpread
                ? t("reader.reflow")
                : prefs.spread
                  ? t("reader.spreadPaused")
                  : t("reader.reflow")}
            </span>
          </div>
          <div
            className={cn(
              "border-line-1 bg-surface grid gap-1 rounded-xl border p-1",
              isPhone ? "grid-cols-2" : "grid-cols-3"
            )}
          >
            <button
              type="button"
              onClick={() => onPatch({ flow: "paginated", spread: false })}
              className={cn(
                "h-8 rounded-lg text-[12.5px] font-semibold transition-colors",
                flowMode === "single" ? "bg-accent-soft text-accent-text" : "text-ink-2"
              )}
            >
              {t("single")}
            </button>
            {!isPhone && (
              <button
                type="button"
                disabled={!canSpread}
                onClick={() => onPatch({ flow: "paginated", spread: true })}
                className={cn(
                  "h-8 rounded-lg text-[12.5px] font-semibold transition-colors",
                  flowMode === "spread" ? "bg-accent-soft text-accent-text" : "text-ink-2"
                )}
              >
                {t("spread")}
              </button>
            )}
            <button
              type="button"
              onClick={() => onPatch({ flow: "scrolled", spread: false })}
              className={cn(
                "h-8 rounded-lg text-[12.5px] font-semibold transition-colors",
                flowMode === "scrolled" ? "bg-accent-soft text-accent-text" : "text-ink-2"
              )}
            >
              {ebooksT("reading.scroll")}
            </button>
          </div>
        </div>

        {/* 书页纸色 */}
        <div className="space-y-2">
          <div className="flex items-center justify-between text-[12px]">
            <span className="text-ink-2 font-bold">{ebooksT("reading.paper")}</span>
            <span className="text-ink-3">{ebooksT("reading.theme")}</span>
          </div>
          <div className="grid grid-cols-4 gap-2">
            {PAGE_THEMES.map(item => (
              <button
                key={item.key}
                type="button"
                onClick={() => onPatch({ pageTheme: item.key })}
                style={{ background: item.bg, color: item.fg }}
                className={cn(
                  "h-11 rounded-xl border text-[12.5px] font-semibold transition-shadow",
                  prefs.pageTheme === item.key
                    ? "border-accent ring-2 ring-[rgba(217,119,87,0.28)]"
                    : "border-line-1"
                )}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        {/* 字体 */}
        <div className="space-y-2">
          <div className="text-ink-2 text-[12px] font-bold">{ebooksT("reading.font")}</div>
          <div className="border-line-1 bg-surface grid grid-cols-4 gap-1 rounded-xl border p-1">
            {FONTS.map(f => (
              <button
                key={f.key}
                type="button"
                onClick={() => onPatch({ fontFamily: f.key })}
                className={cn(
                  "h-8 rounded-lg text-[12px] font-semibold transition-colors",
                  prefs.fontFamily === f.key ? "bg-accent-soft text-accent-text" : "text-ink-2"
                )}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        {/* 字号与行距 */}
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <div className="text-ink-2 text-[12px] font-bold">{ebooksT("reading.size")}</div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => onPatch({ fontSize: Math.max(13, prefs.fontSize - 1) })}
                className="border-line-1 bg-surface text-ink-1 grid h-9 w-9 place-items-center rounded-xl border font-bold"
              >
                A-
              </button>
              <span className="text-ink-1 flex-1 text-center font-mono text-[13.5px] font-bold">
                {prefs.fontSize}px
              </span>
              <button
                type="button"
                onClick={() => onPatch({ fontSize: Math.min(26, prefs.fontSize + 1) })}
                className="border-line-1 bg-surface text-ink-1 grid h-9 w-9 place-items-center rounded-xl border font-bold"
              >
                A+
              </button>
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="text-ink-2 text-[12px] font-bold">{ebooksT("reading.spacing")}</div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  onPatch({
                    lineHeight: Math.max(1.4, Number((prefs.lineHeight - 0.1).toFixed(1))),
                  })
                }
                className="border-line-1 bg-surface text-ink-1 grid h-9 w-9 place-items-center rounded-xl border"
              >
                <Minus size={14} />
              </button>
              <span className="text-ink-1 flex-1 text-center font-mono text-[13.5px] font-bold">
                {prefs.lineHeight.toFixed(1)}
              </span>
              <button
                type="button"
                onClick={() =>
                  onPatch({
                    lineHeight: Math.min(2.2, Number((prefs.lineHeight + 0.1).toFixed(1))),
                  })
                }
                className="border-line-1 bg-surface text-ink-1 grid h-9 w-9 place-items-center rounded-xl border"
              >
                <Plus size={14} />
              </button>
            </div>
          </div>
        </div>

        {/* 栏宽 */}
        <div className="space-y-2">
          <div className="flex items-center justify-between text-[12px]">
            <span className="text-ink-2 font-bold">{ebooksT("reading.width")}</span>
            <button
              type="button"
              onClick={onReset}
              className="text-ink-3 hover:text-ink-1 inline-flex items-center gap-1 text-[11.5px]"
            >
              <RotateCcw size={12} />
              <span>{ebooksT("reading.reset")}</span>
            </button>
          </div>
          <div className="border-line-1 bg-surface grid grid-cols-3 gap-1 rounded-xl border p-1">
            {WIDTHS.map(w => (
              <button
                key={w.key}
                type="button"
                onClick={() => onPatch({ columnWidth: w.key })}
                className={cn(
                  "h-8 rounded-lg text-[12.5px] font-semibold transition-colors",
                  prefs.columnWidth === w.key ? "bg-accent-soft text-accent-text" : "text-ink-2"
                )}
              >
                {w.label}
              </button>
            ))}
          </div>
        </div>
      </div>
    </BottomSheet>
  );
}
