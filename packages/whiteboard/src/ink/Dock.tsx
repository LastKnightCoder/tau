import { useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  ChevronDown,
  Crosshair,
  ScanText,
  Type,
  MoveUpRight,
  Copy,
  Ellipsis,
  Eraser,
  Hand,
  Highlighter,
  Info,
  Lasso,
  MousePointer2,
  Network,
  Pencil,
  PenTool,
  Plus,
  Redo2,
  SlidersHorizontal,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import { svgScale, type InkTool } from "@tau/ink";
import { getThemeColorById, THEME_COLORS } from "../constants/theme-colors";
import { ShapeChoices, ShapeGlyph } from "../components/Toolbar/Geometry";
import {
  ARROW_TOOL_ID,
  RICHTEXT_TOOL_ID,
  GEOMETRY_TOOL_ID,
  HAND_TOOL_ID,
  HANDWRITE_TOOL_ID,
  MIND_TOOL_ID,
  SELECT_TOOL_ID,
} from "../constants/tools";
import { useWhiteboardI18n } from "../i18n";
import { useBoard } from "../hooks";
import useTheme from "../hooks/useTheme";
import Toolbar from "../components/Toolbar";
import ExtensionTools from "../components/Toolbar/ExtensionTools";
import { stopCanvasEvents } from "../chrome";
import {
  activePen,
  penTools,
  quickColors,
  colorOf,
  widths,
  type Preferences,
  type Pen,
  type Mode,
} from "./preferences";
import { brushFor, type InkModel, type InkTarget, type Appearance } from "./model";
import { boundsOf, rotationHandleOffset } from "./input";

export type Panel = "geometry" | "brush" | "eraser" | "more" | "color" | "width" | "why" | null;
export type Layout = "desktop" | "compact" | "tablet";
type Props = {
  model: InkModel;
  loading: boolean;
  layout: Layout;
  active: boolean;
  mode: Mode;
  prefs: Preferences;
  panel: Panel;
  laser: boolean;
  toggleLaser(): void;
  choose(m: Mode, slot?: 4 | 5): void;
  open(p: Panel): void;
  change(v: Partial<Preferences>): void;
  toolbarRightInset?: number;
};
const sizes = ["thin", "standard", "thick", "bold"] as const;
const penIcons = { pen: PenTool, mono: Pencil, high: Highlighter };
const penShortKeys = {
  pen: "ink.penShort",
  mono: "ink.monoShort",
  high: "ink.highShort",
} as const;
const iconProps = { strokeWidth: 1.75, "aria-hidden": true };
function IconButton({
  label,
  shortLabel,
  children,
  onClick,
  disabled,
  expanded,
  pressed,
}: {
  label: string;
  shortLabel?: string;
  children: ReactNode;
  onClick(): void;
  disabled?: boolean;
  expanded?: boolean;
  pressed?: boolean;
}) {
  return (
    <button
      className={shortLabel ? "chrome-btn touch-labeled" : "chrome-btn"}
      type="button"
      title={label}
      aria-label={label}
      aria-expanded={expanded}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
      {shortLabel && <span className="touch-btn-caption">{shortLabel}</span>}
    </button>
  );
}
function Toggle({ label, on, flip }: { label: string; on: boolean; flip(): void }) {
  return (
    <label className="pop-toggle-row">
      <span>{label}</span>
      <button
        className="tau-switch"
        type="button"
        role="switch"
        aria-label={label}
        aria-checked={on}
        onClick={flip}
      />
    </label>
  );
}
function Colors({ current, apply }: { current?: string; apply(id: string): void }) {
  const { isDark } = useTheme();
  return (
    <div className="swatch-grid">
      {THEME_COLORS.map(c => (
        <button
          type="button"
          key={c.id}
          className="swatch-item"
          title={c.label}
          aria-label={c.label}
          aria-pressed={c.id === current}
          style={{ background: colorOf(c.id, isDark) }}
          onClick={() => apply(c.id)}
        />
      ))}
    </div>
  );
}
function Widths({
  tool,
  current,
  apply,
}: {
  tool: InkTool;
  current?: number;
  apply(w: number): void;
}) {
  const { t } = useWhiteboardI18n();
  return (
    <div className="option-grid">
      {widths(tool).map((w, i) => (
        <button
          type="button"
          key={w}
          className="opt-tile"
          aria-label={t(`ink.${sizes[i]}`) + " " + w + " px"}
          title={w + " px"}
          aria-pressed={Math.abs((current ?? 0) - w) < 0.05}
          onClick={() => apply(w)}
        >
          <span className="line-weight-bar" style={{ height: tool === "high" ? w / 4 : w }} />
        </button>
      ))}
    </div>
  );
}
function Slider({
  label,
  value,
  min = 5,
  max = 100,
  unit = "%",
  change,
}: {
  label: string;
  value: number;
  min?: number;
  max?: number;
  unit?: string;
  change(v: number): void;
}) {
  return (
    <label className="pop-field">
      <span className="pop-field-head">
        {label}
        <span className="pop-field-val">
          {value}
          {unit}
        </span>
      </span>
      <span className="tau-slider-row">
        <input
          className="tau-slider"
          type="range"
          aria-label={label}
          min={min}
          max={max}
          value={value}
          onChange={e => change(e.currentTarget.valueAsNumber)}
        />
      </span>
    </label>
  );
}
function PenSample({
  model,
  tool,
  style,
  motion,
}: {
  model: InkModel;
  tool: InkTool;
  style: Pen;
  motion: boolean;
}) {
  const { isDark } = useTheme();
  const path = useMemo(() => {
    const rows: number[] = [];
    for (let i = 0; i <= 80; i++) {
      const u = i / 80;
      rows.push(
        18 + 220 * u,
        28 + (tool === "high" ? 4 : 14) * Math.sin(u * 9.5),
        motion ? -1 : 0.08 + 0.86 * Math.sin(u * Math.PI) ** 2,
        motion ? i * 5 - 34 * Math.sin(2 * Math.PI * u) : i * 5
      );
    }
    return model.engine.finish({
      rows,
      tool,
      pen: !motion,
      color: 0,
      source: motion ? "鼠标" : "笔",
      brush: brushFor(tool, style, motion ? 1 : undefined),
    }).path;
  }, [model, style, tool, motion]);
  return (
    <div className="stroke-preview-box">
      <svg viewBox="0 0 256 56">
        <path
          d={path}
          fill={colorOf(style.color, isDark)}
          opacity={style.opacity}
          transform={`scale(${svgScale})`}
        />
      </svg>
    </div>
  );
}

export function Dock({
  model,
  layout,
  active,
  mode,
  prefs,
  choose,
  laser,
  toggleLaser,
  open,
  panel,
  change,
  loading,
  toolbarRightInset,
}: Props) {
  const board = useBoard(),
    { isDark } = useTheme(),
    { t } = useWhiteboardI18n();
  const [stylus, setStylus] = useState(false);
  const tablet = layout === "tablet";
  const touch = model.binding.touchControls;
  const hostInsert = touch && model.binding.onOpenInsert;
  // 侧栏只会缩小画布，不能让平板的撤销重做误切到手机底栏。
  const narrow = useMemo(
    () =>
      hostInsert && typeof window.matchMedia === "function"
        ? window.matchMedia("(max-width: 599.98px)")
        : null,
    [hostInsert]
  );
  const hostCompact = useSyncExternalStore(
    useMemo(
      () => (cb: () => void) => {
        narrow?.addEventListener("change", cb);
        return () => narrow?.removeEventListener("change", cb);
      },
      [narrow]
    ),
    () => narrow?.matches ?? false,
    () => false
  );
  const compact = hostInsert
    ? hostCompact
    : layout === "compact" || (touch === true && board.viewPort.width * board.viewPort.zoom < 600);
  const image = touch
    ? board.extensions?.tools.find(tool => tool.id === "tau.image.create")
    : undefined;
  const { last, pens, whole, diameter } = prefs,
    pen = activePen(prefs);
  function setPen(next: Partial<Pen>, tool = last) {
    if (prefs.slot) {
      const extra: Preferences["extra"] = [...prefs.extra];
      extra[prefs.slot - 4] = { ...pen, ...next, tool };
      change({ extra, last: tool });
    } else {
      change({ pens: { ...pens, [last]: { ...pen, ...next } } });
    }
  }
  const toggle = (name: Panel) => open(name === panel ? null : name);
  const more = (
    <IconButton label={t("ink.more")} expanded={panel === "more"} onClick={() => toggle("more")}>
      <Ellipsis />
    </IconButton>
  );
  const labeledTouch = Boolean(tablet && hostInsert);
  const history = (
    <>
      <IconButton
        label={t("ink.undo")}
        shortLabel={labeledTouch ? t("ink.undo") : undefined}
        disabled={!model.binding.canUndo()}
        onClick={() => board.undo()}
      >
        <Undo2 />
      </IconButton>
      <IconButton
        label={t("ink.redo")}
        shortLabel={labeledTouch ? t("ink.redo") : undefined}
        disabled={!model.binding.canRedo()}
        onClick={() => board.redo()}
      >
        <Redo2 />
      </IconButton>
    </>
  );
  const fingerSettings = (tablet || navigator.maxTouchPoints > 0) && (
    <>
      <Toggle
        label={t("ink.finger")}
        on={prefs.finger}
        flip={() => change({ finger: !prefs.finger })}
      />
      <Toggle label={t("ink.left")} on={prefs.left} flip={() => change({ left: !prefs.left })} />
    </>
  );
  const drawing = !laser && mode !== "lasso" && mode !== "eraser";
  const partialEraser = !laser && mode === "eraser" && !whole;
  const measures =
    mode === "eraser" ? [10, 20, 36] : last === "high" ? [14, 20, 28] : [2, 3.2, 5.2];
  const slots = (
    <>
      {[...penTools, ...prefs.extra.map(p => p.tool)].map((key, i) => {
        const Icon = penIcons[key];
        const slot = i === 3 ? 4 : i === 4 ? 5 : undefined;
        const brush = slot ? prefs.extra[slot - 4] : pens[key];
        const selected = !laser && mode === key && prefs.slot === slot;
        return (
          <button
            type="button"
            key={slot ?? key}
            className={labeledTouch ? "pen-slot-btn touch-labeled" : "pen-slot-btn"}
            title={`${t(`ink.${key}`)} (${i + 1}) · ${brush.width} px · ${Math.round(brush.opacity * 100)}%`}
            aria-label={t(`ink.${key}`) + (slot ? " " + slot : "")}
            aria-pressed={selected}
            aria-expanded={selected && panel === "brush"}
            onClick={() => (selected ? toggle("brush") : choose(key, slot))}
          >
            <Icon {...iconProps} />
            {labeledTouch && <span className="touch-btn-caption">{t(penShortKeys[key])}</span>}
            <span
              className="pen-ink-indicator"
              style={{
                backgroundColor: colorOf(brush.color, isDark),
                height: Math.min(5, 1 + brush.width * (key === "high" ? 0.13 : 0.6)),
              }}
            />
            {selected && !labeledTouch && <span className="sub-tri" />}
          </button>
        );
      })}
      {[false, true].map(eraseWhole => {
        const selected = !laser && mode === "eraser" && whole === eraseWhole;
        const label = t("ink.eraser") + " · " + t(eraseWhole ? "ink.whole" : "ink.partial");
        return (
          <button
            type="button"
            key={String(eraseWhole)}
            className={labeledTouch ? "pen-slot-btn touch-labeled" : "pen-slot-btn"}
            aria-label={label}
            aria-pressed={selected}
            aria-expanded={selected && panel === "eraser"}
            title={whole === eraseWhole ? label + " (E)" : label}
            onClick={() => {
              if (selected) return toggle("eraser");
              if (whole !== eraseWhole) change({ whole: eraseWhole });
              choose("eraser");
            }}
          >
            <Eraser {...iconProps} fill="currentColor" fillOpacity={eraseWhole ? 0.45 : 0} />
            {labeledTouch ? (
              <span className="touch-btn-caption">
                {t(eraseWhole ? "ink.wholeEraser" : "ink.partialEraser")}
              </span>
            ) : (
              <span className={eraseWhole ? "eraser-stroke" : "eraser-stroke partial"} />
            )}
            {selected && !labeledTouch && <span className="sub-tri" />}
          </button>
        );
      })}
      <button
        type="button"
        className={labeledTouch ? "pen-slot-btn touch-labeled" : "pen-slot-btn"}
        aria-pressed={!laser && mode === "lasso"}
        title={t("ink.lasso") + " (L) · " + t(compact || tablet ? "ink.only" : "ink.hint")}
        aria-label={t("ink.lasso")}
        onClick={() => choose("lasso")}
      >
        <Lasso {...iconProps} />
        {labeledTouch && <span className="touch-btn-caption">{t("ink.lassoShort")}</span>}
      </button>
      <IconButton
        label={t("ink.laser") + " (K)"}
        shortLabel={labeledTouch ? t("ink.laser") : undefined}
        pressed={laser}
        onClick={toggleLaser}
      >
        <Crosshair {...iconProps} />
      </IconButton>
    </>
  );
  const swatches = drawing && (
    <div className="quick-swatches">
      {quickColors(last)
        .slice(0, compact && !hostInsert ? 3 : 4)
        .map(id => (
          <button
            key={id}
            type="button"
            className="quick-hit"
            aria-pressed={id === pen.color}
            title={getThemeColorById(id)?.label}
            aria-label={getThemeColorById(id)?.label}
            onClick={() => setPen({ color: id })}
          >
            <span
              className={"quick-swatch-btn" + (last === "high" ? " is-highlighter" : "")}
              aria-pressed={id === pen.color}
              style={{ background: colorOf(id, isDark) }}
            />
          </button>
        ))}
    </div>
  );
  const widthPickers = (drawing || partialEraser) && (
    <div className="quick-widths">
      {measures.map((n, i) => (
        <button
          type="button"
          key={n}
          className="quick-width-btn"
          aria-pressed={Math.abs(n - (drawing ? pen.width : diameter)) < 0.55}
          aria-label={(drawing ? t("ink.width") : t("ink.size")) + " " + n + " px"}
          title={n + " px"}
          onClick={() => (drawing ? setPen({ width: n }) : change({ diameter: n }))}
        >
          <span
            className="quick-width-dot"
            style={{
              width: 5 + i * 3,
              height: 5 + i * 3,
              background: drawing ? "currentColor" : "transparent",
              border: "1.5px solid currentColor",
            }}
          />
        </button>
      ))}
    </div>
  );
  const settingsBtn = !laser && mode !== "lasso" && (
    <IconButton
      label={t(drawing ? "ink.detail" : "ink.eraserSettings")}
      shortLabel={labeledTouch ? t("ink.settingsShort") : undefined}
      expanded={panel === "brush" || panel === "eraser"}
      onClick={() => toggle(drawing ? "brush" : "eraser")}
    >
      <SlidersHorizontal />
    </IconButton>
  );
  return (
    <>
      {!tablet && (
        <Toolbar
          loadingInk={loading}
          compact={compact && active}
          more={compact && active ? more : undefined}
          rightInset={toolbarRightInset}
        />
      )}
      {tablet && !hostCompact ? (
        <div
          className="chrome-bar toolbar-primary"
          onPointerDownCapture={e => setStylus(e.pointerType === "pen")}
          {...stopCanvasEvents}
        >
          {!compact && !prefs.left && (
            <>
              {history}
              <span className="chrome-sep" aria-hidden />
            </>
          )}
          <IconButton
            label={t("toolbar.select")}
            shortLabel={labeledTouch ? t("toolbar.select") : undefined}
            pressed={board.activeTool === SELECT_TOOL_ID}
            onClick={() => board.setActiveTool(SELECT_TOOL_ID)}
          >
            <MousePointer2 />
          </IconButton>
          {hostInsert ? (
            <>
              <button
                type="button"
                className="pen-slot-btn touch-labeled"
                aria-label={t("toolbar.handwrite")}
                title={t("toolbar.handwrite")}
                aria-pressed={active}
                onClick={() =>
                  active ? board.setActiveTool(SELECT_TOOL_ID) : choose(last, prefs.slot)
                }
              >
                <PenTool {...iconProps} />
                <span className="touch-btn-caption">{t("toolbar.handwrite")}</span>
                <span
                  className="pen-ink-indicator"
                  style={{ backgroundColor: colorOf(pen.color, isDark) }}
                />
              </button>
              <IconButton
                label={t("toolbar.text")}
                shortLabel={t("toolbar.noteShort")}
                pressed={board.activeTool === RICHTEXT_TOOL_ID}
                onClick={() => board.setActiveTool(RICHTEXT_TOOL_ID)}
              >
                <Type />
              </IconButton>
              <IconButton
                label={t("toolbar.geometry")}
                shortLabel={t("toolbar.geometry")}
                pressed={board.activeTool === GEOMETRY_TOOL_ID}
                expanded={panel === "geometry"}
                onClick={() => toggle("geometry")}
              >
                <ShapeGlyph
                  geometryType={String(board.activeToolOptions?.geometryType ?? "rectangle")}
                />
              </IconButton>
              <IconButton
                label={t("toolbar.arrow")}
                shortLabel={t("toolbar.arrowShort")}
                pressed={board.activeTool === ARROW_TOOL_ID}
                onClick={() => board.setActiveTool(ARROW_TOOL_ID)}
              >
                <MoveUpRight />
              </IconButton>
              {board.extensions?.isCommandEnabled("tau.tool.mind") && (
                <IconButton
                  label={t("toolbar.mind")}
                  shortLabel={t("toolbar.mindShort")}
                  pressed={board.activeTool === MIND_TOOL_ID}
                  onClick={() => void board.extensions?.execute("tau.tool.mind")}
                >
                  <Network />
                </IconButton>
              )}
              <button
                type="button"
                className="chrome-btn touch-labeled insert-accent"
                aria-label={t("toolbar.insert")}
                title={t("toolbar.insert")}
                onClick={() => {
                  open(null);
                  hostInsert();
                }}
              >
                <Plus />
                <span className="touch-btn-caption">{t("toolbar.insert")}</span>
              </button>
            </>
          ) : active ? (
            slots
          ) : (
            <>
              <IconButton
                label={t("toolbar.hand")}
                pressed={board.activeTool === HAND_TOOL_ID}
                onClick={() => board.setActiveTool(HAND_TOOL_ID)}
              >
                <Hand />
              </IconButton>
              <IconButton label={t("toolbar.handwrite")} onClick={() => choose(last, prefs.slot)}>
                <PenTool {...iconProps} />
              </IconButton>
              {touch && (
                <>
                  <IconButton
                    label={t("toolbar.text")}
                    pressed={board.activeTool === RICHTEXT_TOOL_ID}
                    onClick={() => board.setActiveTool(RICHTEXT_TOOL_ID)}
                  >
                    <Type />
                  </IconButton>
                  {image?.component && (
                    <image.component run={payload => board.extensions?.runTool(image, payload)} />
                  )}
                  <IconButton
                    label={t("toolbar.geometry")}
                    pressed={board.activeTool === GEOMETRY_TOOL_ID}
                    expanded={panel === "geometry"}
                    onClick={() => toggle("geometry")}
                  >
                    <ShapeGlyph
                      geometryType={String(board.activeToolOptions?.geometryType ?? "rectangle")}
                    />
                  </IconButton>
                  <IconButton
                    label={t("toolbar.arrow")}
                    pressed={board.activeTool === ARROW_TOOL_ID}
                    onClick={() => board.setActiveTool(ARROW_TOOL_ID)}
                  >
                    <MoveUpRight />
                  </IconButton>
                </>
              )}
              {touch && <ExtensionTools />}
              {more}
            </>
          )}
          {!compact && prefs.left && (
            <>
              <span className="chrome-sep" aria-hidden />
              {history}
            </>
          )}
        </div>
      ) : (
        !tablet &&
        active && (
          <div
            className="chrome-bar ink-dock-bar"
            onPointerDownCapture={e => setStylus(e.pointerType === "pen")}
            role="toolbar"
            {...stopCanvasEvents}
          >
            {slots}
          </div>
        )
      )}
      {tablet && hostInsert && active && !panel ? (
        <div
          className={"chrome-bar ink-tray-bar" + (hostCompact ? " is-compact" : "")}
          role="toolbar"
          aria-label={t(
            laser
              ? "ink.laser"
              : mode === "lasso"
                ? "ink.lasso"
                : drawing
                  ? "ink.detail"
                  : "ink.eraserSettings"
          )}
          onPointerDownCapture={e => setStylus(e.pointerType === "pen")}
          {...stopCanvasEvents}
        >
          {hostCompact ? (
            <>
              <div className="ink-tray-row">{slots}</div>
              <div className="ink-tray-row">
                {swatches}
                {drawing && <span className="chrome-sep" aria-hidden />}
                {widthPickers}
                {settingsBtn}
                <IconButton
                  label={t("ink.close")}
                  shortLabel={t("ink.closeShort")}
                  onClick={() => board.setActiveTool(SELECT_TOOL_ID)}
                >
                  <X />
                </IconButton>
              </div>
            </>
          ) : (
            <>
              {slots}
              {drawing && (
                <>
                  <span className="chrome-sep" aria-hidden />
                  {swatches}
                </>
              )}
              {(drawing || partialEraser) && (
                <>
                  <span className="chrome-sep" aria-hidden />
                  {widthPickers}
                </>
              )}
              {settingsBtn && <span className="chrome-sep" aria-hidden />}
              {settingsBtn}
            </>
          )}
        </div>
      ) : (
        active &&
        !panel &&
        (drawing || partialEraser) && (
          <div
            className="chrome-bar ink-options-bar"
            role="group"
            aria-label={t(drawing ? "ink.detail" : "ink.eraserSettings")}
            onPointerDownCapture={e => setStylus(e.pointerType === "pen")}
            {...stopCanvasEvents}
          >
            {swatches}
            {(layout === "desktop" || partialEraser) && widthPickers}
            {!tablet && settingsBtn}
          </div>
        )
      )}
      {panel === "geometry" && (
        <div className="tau-popover ink-detail touch-shapes" {...stopCanvasEvents}>
          <ShapeChoices
            current={board.activeToolOptions?.geometryType}
            onSelect={item => {
              open(null);
              board.setActiveTool(GEOMETRY_TOOL_ID, { ...item });
            }}
          />
        </div>
      )}
      {(panel === "brush" || panel === "eraser" || panel === "more") && (
        <div className="tau-popover ink-detail" {...stopCanvasEvents}>
          <div className="popover-head">
            <strong className="popover-title">
              {panel === "brush"
                ? t(`ink.${last}`)
                : t(panel === "eraser" ? "ink.eraserSettings" : "ink.more")}
            </strong>
            <IconButton label={t("ink.close")} onClick={() => open(null)}>
              <X />
            </IconButton>
          </div>
          {panel === "more" ? (
            <>
              {board.extensions?.tools
                .filter(
                  tool =>
                    (!touch || tool.id.startsWith("tau.")) &&
                    tool.id !== HANDWRITE_TOOL_ID &&
                    tool.id !== SELECT_TOOL_ID &&
                    (!touch ||
                      (tool.id !== "tau.image.create" &&
                        (active ||
                          ![
                            HAND_TOOL_ID,
                            ARROW_TOOL_ID,
                            RICHTEXT_TOOL_ID,
                            GEOMETRY_TOOL_ID,
                          ].includes(tool.id))))
                )
                .map(tool => (
                  <button
                    type="button"
                    key={tool.id}
                    className="ink-extra"
                    onClick={() => {
                      open(null);
                      board.extensions?.runTool(
                        tool,
                        touch && ["tau.video.create", "tau.audio.create"].includes(tool.id)
                          ? "url"
                          : undefined
                      );
                    }}
                  >
                    <tool.icon />
                    {tool.label}
                  </button>
                ))}
            </>
          ) : panel === "eraser" ? (
            <>
              {!whole && (
                <>
                  <div className="eraser-diameter-preview">
                    <span
                      style={{
                        width: diameter,
                        height: diameter,
                        borderRadius: "50%",
                        border: "1.5px solid currentColor",
                      }}
                    />
                  </div>
                  <Slider
                    label={t("ink.size")}
                    value={diameter}
                    min={4}
                    max={64}
                    unit=" px"
                    change={v => change({ diameter: v })}
                  />
                </>
              )}
              <Toggle
                label={t("ink.auto")}
                on={prefs.autoReturn}
                flip={() => change({ autoReturn: !prefs.autoReturn })}
              />
            </>
          ) : (
            <>
              {prefs.slot && (
                <div className="option-grid">
                  {penTools.map(tool => (
                    <button
                      type="button"
                      key={tool}
                      className="opt-tile"
                      aria-pressed={tool === last}
                      onClick={() => {
                        if (tool !== last) setPen({ ...prefs.pens[tool], color: pen.color }, tool);
                      }}
                    >
                      {t(penShortKeys[tool])}
                    </button>
                  ))}
                </div>
              )}
              <PenSample model={model} tool={last} style={pen} motion={last === "pen" && !stylus} />
              <div className="pop-field">
                <div className="pop-field-head">
                  {t("ink.color")}
                  <span className="pop-field-val">{getThemeColorById(pen.color)?.label}</span>
                </div>
                <Colors current={pen.color} apply={color => setPen({ color })} />
              </div>
              <div className="pop-field">
                <div className="pop-field-head">
                  {t("ink.width")}
                  <span className="pop-field-val">{pen.width} px</span>
                </div>
                <Widths tool={last} current={pen.width} apply={width => setPen({ width })} />
              </div>
              <Slider
                label={t("ink.opacity")}
                value={Math.round(100 * pen.opacity)}
                change={v => setPen({ opacity: v / 100 })}
              />
              {last !== "high" && (
                <Toggle
                  label={t("ink.holdToShape")}
                  on={prefs.holdToShape}
                  flip={() => change({ holdToShape: !prefs.holdToShape })}
                />
              )}
              {last === "pen" && (
                <Slider
                  label={t("ink.pressure")}
                  min={0}
                  value={Math.round(100 * pen.response)}
                  change={v => setPen({ response: v / 100 })}
                />
              )}
            </>
          )}
          {fingerSettings}
        </div>
      )}
    </>
  );
}

type EditProps = Pick<Props, "active" | "layout" | "panel" | "open"> & {
  selection: InkTarget[];
  recognize?(): void;
  edit(action: Appearance | "delete"): void;
  add: boolean;
  setAdd(v: boolean): void;
};
export function SelectionBar({
  selection,
  active,
  layout,
  panel,
  open,
  edit,
  recognize,
  add,
  setAdd,
}: EditProps) {
  const board = useBoard(),
    { t } = useWhiteboardI18n(),
    { isDark } = useTheme();
  const { minX, minY, width, height, zoom: z } = board.viewPort;
  const b = boundsOf(selection);
  const tablet = layout === "tablet",
    w = (tablet ? 355 : 246) + (recognize ? 36 : 0);
  const left = Math.max(
    8,
    Math.min(width * z - w - 8, (b.minX / 2 + b.maxX / 2 - minX) * z - w / 2)
  );
  const topSafe = tablet ? 76 : active ? 108 : 56;
  const above = (b.minY - minY) * z - (tablet ? 68 : 48) - (active ? rotationHandleOffset + 8 : 0);
  const below = above < topSafe;
  const top = Math.max(
    topSafe,
    Math.min(height * z - 88, below ? (b.maxY - minY) * z + 10 : above)
  );
  const color = selection[0].view.color,
    size = selection[0].view.width;
  const mixedColor = selection.some(t => t.view.color !== color);
  const mixedWidth = selection.some(t => t.view.width !== size);
  const locked = selection.some(t => !t.view.canWiden);
  const toggle = (p: Panel) => open(p === panel ? null : p);
  const label = t("ink.edit", { count: selection.length });
  const popStyle =
    top + 178 > height * z
      ? { bottom: "calc(100% + 6px)", top: "auto" }
      : { top: "calc(100% + 6px)" };
  const clampedTop = tablet
    ? `clamp(var(--wb-ink-selection-top, ${topSafe}px), ${Math.round(top)}px, calc(100% - var(--wb-ink-selection-bottom, 92px)))`
    : top;
  return (
    <div
      role="toolbar"
      aria-label={label}
      className="selection-attr-bar"
      style={{ left, top: clampedTop }}
      {...stopCanvasEvents}
    >
      <span className="sel-count-badge" title={label}>
        {selection.length}
      </span>
      <IconButton label={t("ink.color")} onClick={() => toggle("color")}>
        <span
          className={mixedColor ? "sel-mixed-swatch" : "ink-dot"}
          title={mixedColor ? t("ink.mixed") : undefined}
          style={mixedColor ? {} : { background: colorOf(color, isDark) }}
        />
      </IconButton>
      <button
        type="button"
        className={"sel-width-btn" + (locked ? " is-locked" : "")}
        aria-disabled={locked}
        onClick={() => toggle(locked ? "why" : "width")}
      >
        {locked ? (
          <>
            <Info />
            {t("ink.locked")}
          </>
        ) : mixedWidth ? (
          t("ink.mixed")
        ) : (
          size + " px"
        )}
        <ChevronDown />
      </button>
      <IconButton
        label={t("ink.opacity")}
        onClick={() => edit({ opacity: selection.every(t => t.view.opacity <= 0.5) ? 1 : 0.5 })}
      >
        <span className="ink-alpha" />
      </IconButton>
      {tablet && active && (
        <button
          type="button"
          className="sel-width-btn"
          aria-pressed={add}
          onClick={() => setAdd(!add)}
        >
          {t("ink.add")}
        </button>
      )}
      {recognize && (
        <IconButton label={t("ink.recognize")} onClick={recognize}>
          <ScanText />
        </IconButton>
      )}
      <IconButton
        label={t("ink.duplicate")}
        onClick={() => void board.extensions?.api.execute("tau.clipboard.duplicate")}
      >
        <Copy />
      </IconButton>
      <IconButton label={t("ink.delete")} onClick={() => edit("delete")}>
        <Trash2 color="var(--tau-danger)" />
      </IconButton>
      {panel === "why" && (
        <div className="sel-legacy-note" style={popStyle}>
          {t("ink.why")}
        </div>
      )}
      {(panel === "color" || panel === "width") && (
        <div className="tau-popover ink-selection-edit" style={popStyle}>
          {panel === "color" ? (
            <Colors
              current={mixedColor ? undefined : color}
              apply={value => edit({ color: value })}
            />
          ) : (
            <Widths
              tool={selection.every(t => t.view.tool === "high") ? "high" : "pen"}
              current={mixedWidth ? undefined : size}
              apply={value => edit({ width: value })}
            />
          )}
        </div>
      )}
    </div>
  );
}
