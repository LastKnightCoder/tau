import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  Check,
  Eraser,
  Highlighter,
  Lasso,
  PenTool,
  Pencil,
  Redo2,
  Undo2,
  Hand,
} from "lucide-react";
import { defineI18n, type I18nRuntime } from "@tau/i18n";
import { useI18n } from "@tau/i18n/react";
import { isDrawing, type PdfTool } from "./engine";
import { noSubscription, type PdfInkView } from "./usePdfInk";
import { colors, measures } from "./tools";
import zhCN from "./locales/zh-CN.json";
import zhTW from "./locales/zh-TW.json";
import enUS from "./locales/en-US.json";

const pdfInkMessages = defineI18n({
  fallbackLocale: "zh-CN",
  resources: { "zh-CN": zhCN, "zh-TW": zhTW, "en-US": enUS },
});
const icons = {
  pen: PenTool,
  mono: Pencil,
  high: Highlighter,
  erase: Eraser,
  whole: Eraser,
  lasso: Lasso,
};
const tools = Object.keys(icons) as PdfTool[];
const swatches = Object.keys(colors) as (keyof typeof colors)[];
type Props = { ink: PdfInkView; runtime: I18nRuntime };

export function PdfInkNotice({ ink, runtime }: Props) {
  const { t } = useI18n(pdfInkMessages, runtime);
  const state = useSyncExternalStore(ink.session?.subscribe ?? noSubscription, () =>
    ink.session?.getSnapshot()
  );
  if (ink.active && !ink.issue && !ink.ready)
    return (
      <div className="pdf-ink-notice" role="status">
        {t("loading")}
      </div>
    );
  if (!ink.issue && state?.rejected && ink.active)
    return (
      <div className="pdf-ink-notice" role="alert">
        {t("rejected")}
      </div>
    );
  if (
    !ink.issue ||
    (!ink.active && !state?.pending && ink.issue !== "save" && ink.issue !== "conflict")
  )
    return null;
  return (
    <div className="pdf-ink-notice" role="alert" data-pdf-ink-ui="">
      <span>{t(ink.issue)}</span>
      <button type="button" onClick={() => ink.retry()}>
        {t("retry")}
      </button>
    </div>
  );
}

export function PdfInkToolbar({
  ink,
  runtime,
  onDone,
  mobile,
}: Props & { onDone: () => void; mobile?: boolean }) {
  const { t } = useI18n(pdfInkMessages, runtime);
  const { session, tools: current, change, ready } = ink;
  const { tool, pens, finger, diameter } = current;
  const root = useRef<HTMLDivElement>(null);
  const [settings, open] = useState(false);
  const history = useSyncExternalStore(session?.subscribe ?? noSubscription, () =>
    session?.getSnapshot()
  );
  useEffect(() => {
    if (!settings) return;
    const outside = (e: PointerEvent) => {
      if (e.target instanceof Node && !root.current?.contains(e.target)) open(false);
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [settings]);
  const active = isDrawing(tool) ? pens[tool] : null;
  const penStyle = (patch: { color?: string; width?: number }) => {
    if (active) change({ ...current, pens: { ...pens, [tool]: { ...active, ...patch } } });
  };
  function select(next: PdfTool) {
    open(next === tool && !settings && next !== "lasso");
    if (next !== tool) change({ ...current, tool: next });
  }
  return (
    <div
      ref={root}
      data-pdf-ink-ui=""
      className={mobile ? "pdf-ink-toolbar mobile" : "pdf-ink-toolbar"}
      role="toolbar"
      aria-label={t("tools")}
      onPointerDown={e => e.stopPropagation()}
      onClick={e => e.stopPropagation()}
    >
      {settings && tool !== "lasso" && (
        <div data-pdf-ink-ui="" className="pdf-ink-options">
          {active && (
            <div>
              {swatches.map(name => (
                <button
                  type="button"
                  key={name}
                  aria-label={t(name)}
                  title={t(name)}
                  aria-pressed={colors[name] === active.color}
                  onClick={() => penStyle({ color: colors[name] })}
                >
                  <span className="pdf-ink-swatch" style={{ backgroundColor: colors[name] }} />
                </button>
              ))}
            </div>
          )}
          <div>
            {measures[tool].map(width => (
              <button
                key={width}
                type="button"
                aria-label={t(active ? "width" : "diameter") + " " + width}
                title={String(width)}
                aria-pressed={width === (active?.width ?? diameter)}
                onClick={() =>
                  active ? penStyle({ width }) : change({ ...current, diameter: width })
                }
              >
                <span
                  className="pdf-ink-width"
                  style={{
                    width: Math.min(22, 3 + width * (active ? (tool === "high" ? 0.5 : 2) : 0.3)),
                  }}
                />
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="pdf-ink-row">
        {tools.map(name => {
          const Icon = icons[name];
          return (
            <button
              key={name}
              type="button"
              aria-label={t(name)}
              title={t(name)}
              disabled={!ready}
              aria-pressed={name === tool}
              aria-expanded={name !== "lasso" ? name === tool && settings : undefined}
              onClick={() => select(name)}
            >
              <Icon size={19} strokeWidth={1.8} fill={name === "whole" ? "currentColor" : "none"} />
              {isDrawing(name) && (
                <span className="pdf-ink-tip" style={{ backgroundColor: pens[name].color }} />
              )}
            </button>
          );
        })}
        <span className="pdf-ink-divider" />
        <button
          type="button"
          aria-pressed={finger}
          disabled={!ready}
          title={t("finger")}
          aria-label={t("finger")}
          onClick={() => {
            open(false);
            change({ ...current, finger: !finger });
          }}
        >
          <Hand size={18} />
        </button>
        <button
          type="button"
          title={t("undo")}
          aria-label={t("undo")}
          disabled={!ready || !history?.canUndo}
          onClick={() => {
            open(false);
            void session?.undo();
          }}
        >
          <Undo2 size={18} />
        </button>
        <button
          type="button"
          title={t("redo")}
          aria-label={t("redo")}
          disabled={!ready || !history?.canRedo}
          onClick={() => {
            open(false);
            void session?.redo();
          }}
        >
          <Redo2 size={18} />
        </button>
      </div>
      <button
        className="pdf-ink-done"
        type="button"
        title={t("done")}
        aria-label={t("done")}
        onClick={onDone}
      >
        <Check size={18} strokeWidth={2.25} />
      </button>
    </div>
  );
}
