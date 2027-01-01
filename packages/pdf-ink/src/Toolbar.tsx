import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  Check,
  Crosshair,
  ScanText,
  Eraser,
  Highlighter,
  Lasso,
  PenTool,
  Pencil,
  Redo2,
  Undo2,
  Hand,
} from "lucide-react";
import type { InkSelectionSource } from "@tau/ink/selection";
import { defineI18n, type I18nRuntime } from "@tau/i18n";
import { useI18n } from "@tau/i18n/react";
import { isDrawing, type PdfTool, type PdfTools } from "./engine";
import { noSubscription, type PdfInkView } from "./usePdfInk";
import { activePen, colors, measures, pens as penTypes } from "./tools";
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
const editingTools = ["erase", "whole", "lasso"] as const;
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
  onRecognize,
}: Props & {
  onDone: () => void;
  mobile?: boolean;
  onRecognize?(source: InkSelectionSource): void;
}) {
  const { t } = useI18n(pdfInkMessages, runtime);
  const { session, tools: current, change, ready, laser, toggleLaser } = ink;
  const { tool, pens, finger, diameter } = current;
  const selection = useSyncExternalStore(ink.surface?.watchSelection ?? noSubscription, () =>
    ink.surface?.selectedPage()
  );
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
  const active = isDrawing(tool) ? activePen(current, tool) : null;
  const slot = current.slot;
  const penStyle = (patch: { color?: string; width?: number }, next = tool) => {
    if (!active || !isDrawing(next)) return;
    if (slot) {
      const extra: PdfTools["extra"] = [...current.extra];
      const style = next === tool ? active : { ...pens[next], color: active.color };
      extra[slot - 4] = { ...style, ...patch, tool: next };
      change({ ...current, tool: next, extra });
    } else change({ ...current, pens: { ...pens, [tool]: { ...active, ...patch } } });
  };
  function select(next: PdfTool, target?: 4 | 5) {
    const same = !laser && next === tool && target === slot;
    open(same && !settings && next !== "lasso");
    if (!same) change({ ...current, tool: next, slot: target });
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
      {!laser && settings && tool !== "lasso" && (
        <div data-pdf-ink-ui="" className="pdf-ink-options">
          {active && slot && (
            <div>
              {penTypes.map(name => {
                const Icon = icons[name];
                return (
                  <button
                    type="button"
                    key={name}
                    aria-pressed={name === tool}
                    title={t(name)}
                    aria-label={t(name)}
                    onClick={() => penStyle({}, name)}
                  >
                    <Icon size={18} />
                  </button>
                );
              })}
            </div>
          )}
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
          {active && tool !== "high" && (
            <div>
              <button
                type="button"
                className="pdf-ink-switch"
                role="switch"
                aria-checked={current.holdToShape}
                onClick={() => change({ ...current, holdToShape: !current.holdToShape })}
              >
                {t("holdToShape")}
                <Check size={15} visibility={current.holdToShape ? "visible" : "hidden"} />
              </button>
            </div>
          )}
        </div>
      )}
      <div className="pdf-ink-row">
        {[...penTypes, ...current.extra.map(p => p.tool), ...editingTools].map((name, i) => {
          const Icon = icons[name];
          const target = i === 3 ? 4 : i === 4 ? 5 : undefined;
          const selected = !laser && name === tool && target === slot;
          const pen = target ? current.extra[target - 4] : isDrawing(name) ? pens[name] : undefined;
          const label = t(name) + (target ? " " + target : "");
          return (
            <button
              key={target ?? name}
              type="button"
              aria-label={label}
              title={pen ? label + " · " + pen.width + " px" : label}
              disabled={!ready}
              aria-pressed={selected}
              aria-expanded={name !== "lasso" ? selected && settings : undefined}
              onClick={() => select(name, target)}
            >
              <Icon size={19} strokeWidth={1.8} fill={name === "whole" ? "currentColor" : "none"} />
              {pen && (
                <span
                  className="pdf-ink-tip"
                  style={{
                    backgroundColor: pen.color,
                    height: Math.min(5, 1 + pen.width * (name === "high" ? 0.13 : 0.6)),
                  }}
                />
              )}
            </button>
          );
        })}
        <button
          type="button"
          aria-pressed={laser}
          aria-label={t("laser")}
          title={t("laser") + " (K)"}
          disabled={!ready}
          onClick={() => {
            open(false);
            toggleLaser();
          }}
        >
          <Crosshair size={19} />
        </button>
        {selection && !laser && onRecognize && tool === "lasso" && (
          <button
            type="button"
            aria-label={t("recognize")}
            title={t("recognize")}
            disabled={!ready}
            onClick={() => onRecognize(selection.recognition())}
          >
            <ScanText size={18} />
          </button>
        )}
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
