import { produce } from "immer";
import { attributeColor, attributeOption } from "../../../attribute-labels";
import { useAttributeI18n, type AttributeTranslate } from "../../../attributes-i18n";
import {
  EShadowSize,
  SHADOW_SIZE_OPTIONS,
  TEXT_TONES,
  resolveTextStyle,
  type TextStyle,
  type TextTone,
  type TextVariant,
} from "../../../constants";
import { DEFAULT_ARROW_COLOR_ID, THEME_COLORS } from "../../../constants/theme-colors";
import {
  geometryPalette,
  type ColorOption,
  type StyleMode,
} from "../../../constants/geometry-palette";
import { useBoard } from "../../../hooks";
import useTheme from "../../../hooks/useTheme";
import { useWhiteboardI18n } from "../../../i18n";
import { colorOf, widths } from "../../../ink/preferences";
import type { GeometryElement, RichTextElement } from "../../../plugins";
import {
  COLUMN_COLOR_OPTIONS,
  EArrowLineType,
  EMarkerType,
  FRAME_DEFAULT_BORDER_STYLE,
  FRAME_DEFAULT_STYLES,
  type ArrowElement,
  type BoardElement,
  type ColumnColor,
  type ColumnElement,
  type FrameBorderStyle,
  type FrameElement,
  type FrameTitlePosition,
  type ImageElement,
} from "../../../types";
import {
  FrameUtil,
  GeometryUtil,
  ImageUtil,
  RichTextUtil,
  commitAttributeChange,
  saveArrowStylePresetFromElement,
} from "../../../utils";
import { framePaint, geometryPaint } from "../../../utils/drawingColor";
import {
  FONT_SCALE_PRESETS,
  buildFontScaleOps,
  fontScaleToPercent,
  getFontScaleTargets,
  percentToFontScale,
  resolveFontScale,
  type FontScalePresetKey,
} from "../../../utils/fontScale";
import { buildSketchOps, getSketchTargets, patchSketch } from "../../../utils/sketch";
import { inferMode } from "../../AttributeSetter/GeometrySetter/setters/StyleSetter";

const COLOR_NAMES = (ta: AttributeTranslate) => [
  ta("attributes.color.red"),
  ta("attributes.color.orange"),
  ta("attributes.color.yellow"),
  ta("attributes.color.green"),
  ta("attributes.color.blue"),
  ta("attributes.color.purple"),
  ta("attributes.color.pink"),
  ta("attributes.color.gray"),
];

const FONT_KEYS: Record<FontScalePresetKey, Parameters<AttributeTranslate>[0]> = {
  sm: "attributes.small",
  md: "attributes.standard",
  lg: "attributes.large",
  xl: "attributes.fontScale.xl",
};

const keyOfColor = (c: Pick<ColorOption, "fill" | "stroke">) => `${c.fill}|${c.stroke}`;

export function TouchStylePanel({
  elements,
  mode = "style",
}: {
  elements: BoardElement[];
  mode?: "style" | "endpoints";
}) {
  const board = useBoard();
  const { isDark } = useTheme();
  const { t } = useWhiteboardI18n();
  const { t: ta } = useAttributeI18n();
  const runtime = board.extensions;

  if (!elements.length) return null;

  const fontTargets = getFontScaleTargets(elements);
  const commonFontPercent =
    fontTargets.length > 0
      ? (() => {
          const firstPct = fontScaleToPercent(resolveFontScale(fontTargets[0]));
          return fontTargets.every(item => fontScaleToPercent(resolveFontScale(item)) === firstPct)
            ? firstPct
            : null;
        })()
      : null;

  const sketchTargets = getSketchTargets(board, elements);
  const sketchMode =
    sketchTargets.length > 0
      ? (() => {
          const firstMode = sketchTargets[0].sketch?.mode ?? "inherit";
          return sketchTargets.every(el => (el.sketch?.mode ?? "inherit") === firstMode)
            ? firstMode
            : null;
        })()
      : null;

  const renderSharedTail = () => (
    <>
      {fontTargets.length > 0 && (
        <div className="touch-panel-section">
          <div className="touch-section-head">
            <span>{ta("attributes.fontSize")}</span>
            {commonFontPercent !== null && <span>{commonFontPercent}%</span>}
          </div>
          <div className="touch-seg-bar">
            {FONT_SCALE_PRESETS.map(preset => (
              <button
                key={preset.key}
                type="button"
                aria-pressed={commonFontPercent === preset.percent}
                className="touch-seg-btn"
                onClick={() => {
                  const ops = buildFontScaleOps(
                    board,
                    fontTargets,
                    percentToFontScale(preset.percent)
                  );
                  if (ops.length) board.apply(ops);
                }}
              >
                {ta(FONT_KEYS[preset.key])}
              </button>
            ))}
          </div>
        </div>
      )}

      {sketchTargets.length > 0 && runtime && (
        <div className="touch-panel-section">
          <div className="touch-section-head">
            <span>{ta("attributes.sketch.mode")}</span>
          </div>
          <div className="touch-seg-bar">
            {(
              [
                ["inherit", ta("attributes.sketch.inherit")],
                ["normal", ta("attributes.sketch.mode.normal")],
                ["sketch", ta("attributes.sketch.mode.sketch")],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                aria-pressed={sketchMode === val}
                className="touch-seg-btn"
                onClick={() => {
                  const ops = buildSketchOps(board, sketchTargets, el => ({
                    sketch: patchSketch(el.sketch, { mode: val === "inherit" ? undefined : val }),
                  }));
                  if (ops.length) board.apply(ops);
                }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      )}
    </>
  );

  // 手写笔迹（单选或多选笔迹统一经 ink.model 修改颜色、粗细与不透明度）
  const ink = board.document?.ink;
  if (elements.every(el => el.type === "handwrite") && ink) {
    const targets = ink.model.selected(new Set(elements.map(el => el.id)));
    if (targets.length > 0) {
      const firstColor = targets[0].view.color;
      const mixedColor = targets.some(item => item.view.color !== firstColor);
      const firstWidth = targets[0].view.width;
      const mixedWidth = targets.some(item => Math.abs(item.view.width - firstWidth) > 0.05);
      const canWiden = targets.every(item => item.view.canWiden);
      const toolKind = targets.every(item => item.view.tool === "high") ? "high" : "pen";
      const allFaded = targets.every(item => item.view.opacity <= 0.55);

      return (
        <>
          <div className="touch-panel-section">
            <div className="touch-section-head">
              <span>{t("ink.color")}</span>
              <span>{mixedColor ? t("ink.mixed") : ""}</span>
            </div>
            <div className="touch-swatch-wrap">
              {THEME_COLORS.map(c => (
                <button
                  key={c.id}
                  type="button"
                  aria-label={attributeColor(c.id, c.label, ta)}
                  aria-pressed={!mixedColor && firstColor === c.id}
                  className="touch-color-dot"
                  style={{ background: colorOf(c.id, isDark) }}
                  onClick={() => ink.model.change(targets, { color: c.id })}
                />
              ))}
            </div>
          </div>

          {canWiden && (
            <div className="touch-panel-section">
              <div className="touch-section-head">
                <span>{t("ink.width")}</span>
                <span>{mixedWidth ? t("ink.mixed") : `${firstWidth}px`}</span>
              </div>
              <div className="touch-seg-bar">
                {widths(toolKind).map((w, idx) => (
                  <button
                    key={w}
                    type="button"
                    aria-pressed={!mixedWidth && Math.abs(firstWidth - w) < 0.05}
                    className="touch-seg-btn"
                    onClick={() => ink.model.change(targets, { width: w })}
                  >
                    {t((["ink.thin", "ink.standard", "ink.thick", "ink.bold"] as const)[idx])}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="touch-panel-section">
            <div className="touch-section-head">
              <span>{t("ink.opacity")}</span>
            </div>
            <div className="touch-seg-bar">
              <button
                type="button"
                aria-pressed={!allFaded}
                className="touch-seg-btn"
                onClick={() => ink.model.change(targets, { opacity: 1 })}
              >
                {t("touch.inkSolid")}
              </button>
              <button
                type="button"
                aria-pressed={allFaded}
                className="touch-seg-btn"
                onClick={() => ink.model.change(targets, { opacity: 0.5 })}
              >
                {t("touch.inkFaded")}
              </button>
            </div>
          </div>
        </>
      );
    }
  }

  if (elements.length > 1) {
    return renderSharedTail();
  }

  const el = elements[0];
  const update = <T extends BoardElement>(base: T, recipe: (draft: T) => void) => {
    commitAttributeChange(board, base, produce(base, recipe));
  };

  if (el.type === "geometry") {
    const geo = el as GeometryElement;
    const fillMode = inferMode(geo);
    const palette = geometryPalette[fillMode];
    const curKey = keyOfColor({ fill: geo.fill ?? "none", stroke: geo.stroke ?? "currentColor" });
    const hueIdx = palette.findIndex(c => keyOfColor(c) === curKey);
    const sw = geo.strokeWidth || 1;
    const radius = geo.extraInfo?.cornerRadius || 0;
    const applyColor = (c: ColorOption) => {
      GeometryUtil.setLocalStorage("fill", c.fill);
      GeometryUtil.setLocalStorage("stroke", c.stroke);
      update(geo, d => {
        d.stroke = c.stroke;
        d.strokeOpacity = 1;
        d.fill = c.fill;
        d.fillOpacity = 1;
        d.color = c.color;
        d.theme = c.theme;
      });
    };

    return (
      <>
        <div className="touch-panel-section">
          <div className="touch-section-head">
            <span>{ta("attributes.fillMode")}</span>
          </div>
          <div className="touch-seg-bar">
            {(
              [
                ["soft", ta("attributes.soft")],
                ["solid", ta("attributes.solid")],
                ["outline", ta("attributes.outline")],
              ] as Array<[StyleMode, string]>
            ).map(([m, label]) => (
              <button
                key={m}
                type="button"
                aria-pressed={fillMode === m}
                className="touch-seg-btn"
                onClick={() => applyColor(geometryPalette[m][hueIdx >= 0 ? hueIdx : 4])}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="touch-swatch-wrap">
            {palette.map((c, idx) => {
              const p = geometryPaint(c, isDark);
              const bg = p.fill === "transparent" ? "var(--tau-bg-surface)" : p.fill;
              const bd = p.stroke === "transparent" ? p.fill : p.stroke;
              return (
                <button
                  key={keyOfColor(c)}
                  type="button"
                  aria-label={COLOR_NAMES(ta)[idx] ?? ""}
                  aria-pressed={hueIdx === idx}
                  className="touch-color-dot"
                  style={{ background: bg, borderColor: bd, borderWidth: 2 }}
                  onClick={() => applyColor(c)}
                />
              );
            })}
          </div>
        </div>

        <div className="touch-panel-section">
          <div className="touch-section-head">
            <span>{ta("attributes.width")}</span>
            <span>{sw}px</span>
          </div>
          <div className="touch-seg-bar">
            {(
              [
                [1, ta("attributes.thin")],
                [2, ta("attributes.standard")],
                [4, ta("attributes.thick")],
                [8, ta("attributes.extraThick")],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                aria-pressed={sw === val}
                className="touch-seg-btn"
                onClick={() => {
                  GeometryUtil.setLocalStorage("strokeWidth", String(val));
                  update(geo, d => {
                    d.strokeWidth = val;
                  });
                }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {geo.geometryType === "rectangle" && (
          <div className="touch-panel-section">
            <div className="touch-section-head">
              <span>{ta("attributes.corner")}</span>
              <span>{radius}px</span>
            </div>
            <div className="touch-seg-bar">
              {(
                [
                  [0, ta("attributes.rightAngle")],
                  [8, ta("attributes.small")],
                  [20, ta("attributes.large")],
                ] as const
              ).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  aria-pressed={radius === val}
                  className="touch-seg-btn"
                  onClick={() => {
                    GeometryUtil.setLocalStorage("cornerRadius", String(val));
                    update(geo, d => {
                      if (!d.extraInfo) d.extraInfo = {};
                      d.extraInfo.cornerRadius = val;
                    });
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        )}
        {renderSharedTail()}
      </>
    );
  }

  if (el.type === "richtext") {
    const rt = el as RichTextElement;
    const cur: TextStyle = resolveTextStyle(rt);
    const applyTextStyle = (variant: TextVariant, tone?: TextTone) => {
      const next: TextStyle = tone ? { variant, tone } : { variant };
      RichTextUtil.save(next);
      update(rt, d => {
        d.variant = variant;
        if (tone) d.tone = tone;
        else delete d.tone;
      });
    };

    return (
      <>
        <div className="touch-panel-section">
          <div className="touch-section-head">
            <span>{ta("attributes.style")}</span>
          </div>
          <div className="touch-seg-bar">
            {(
              [
                ["none", ta("attributes.transparent")],
                ["plain", ta("attributes.text.plain")],
                ["tinted", ta("attributes.text.tinted")],
                ["band", ta("attributes.text.band")],
              ] as Array<[TextVariant, string]>
            ).map(([variant, label]) => (
              <button
                key={variant}
                type="button"
                aria-pressed={cur.variant === variant}
                className="touch-seg-btn"
                onClick={() =>
                  applyTextStyle(
                    variant,
                    variant === "tinted" || variant === "band"
                      ? (cur.tone ?? TEXT_TONES[0].value)
                      : undefined
                  )
                }
              >
                {label}
              </button>
            ))}
          </div>
          {(cur.variant === "tinted" || cur.variant === "band") && (
            <div className="touch-swatch-wrap">
              {TEXT_TONES.map(tone => (
                <button
                  key={tone.value}
                  type="button"
                  aria-label={attributeColor(tone.value, tone.label, ta)}
                  aria-pressed={cur.tone === tone.value}
                  className="touch-color-dot"
                  style={{
                    background: cur.variant === "band" ? tone.solid : tone.soft,
                    borderColor: tone.solid,
                    borderWidth: 2,
                  }}
                  onClick={() => applyTextStyle(cur.variant, tone.value)}
                />
              ))}
            </div>
          )}
        </div>
        {renderSharedTail()}
      </>
    );
  }

  if (el.type === "arrow") {
    const arrow = el as ArrowElement;
    const setArrow = (recipe: (draft: ArrowElement) => void) => {
      const next = produce(arrow, recipe);
      saveArrowStylePresetFromElement(next);
      commitAttributeChange(board, arrow, next);
    };

    if (mode === "endpoints") {
      const markers: Array<[EMarkerType, string]> = [
        [EMarkerType.None, ta("attributes.marker.none")],
        [EMarkerType.Arrow, ta("attributes.marker.standard")],
        [EMarkerType.OpenArrow, ta("attributes.marker.open")],
        [EMarkerType.ClosedArrow, ta("attributes.marker.closed")],
        [EMarkerType.Diamond, ta("attributes.marker.diamond")],
        [EMarkerType.Circle, ta("attributes.marker.circle")],
      ];
      return (
        <>
          <div className="touch-panel-section">
            <div className="touch-section-head">
              <span>{ta("attributes.lineType")}</span>
            </div>
            <div className="touch-seg-bar">
              {(
                [
                  [EArrowLineType.STRAIGHT, ta("attributes.line.straight")],
                  [EArrowLineType.CURVE, ta("attributes.line.curve")],
                  [EArrowLineType.ORTHOGONAL, ta("attributes.line.orthogonal")],
                ] as const
              ).map(([lt, label]) => (
                <button
                  key={lt}
                  type="button"
                  aria-pressed={arrow.lineType === lt}
                  className="touch-seg-btn"
                  onClick={() =>
                    setArrow(d => {
                      d.lineType = lt;
                      if (lt !== EArrowLineType.ORTHOGONAL) d.waypoints = undefined;
                    })
                  }
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="touch-panel-section">
            <div className="touch-section-head">
              <span>{ta("attributes.start")}</span>
            </div>
            <div className="touch-grid-3">
              {markers.map(([m, label]) => (
                <button
                  key={m}
                  type="button"
                  aria-pressed={arrow.source.marker === m}
                  className="touch-grid-tile"
                  onClick={() => setArrow(d => void (d.source.marker = m))}
                >
                  <span className="truncate">{label}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="touch-panel-section">
            <div className="touch-section-head">
              <span>{ta("attributes.end")}</span>
            </div>
            <div className="touch-grid-3">
              {markers.map(([m, label]) => (
                <button
                  key={m}
                  type="button"
                  aria-pressed={arrow.target.marker === m}
                  className="touch-grid-tile"
                  onClick={() => setArrow(d => void (d.target.marker = m))}
                >
                  <span className="truncate">{label}</span>
                </button>
              ))}
            </div>
          </div>
        </>
      );
    }

    const lw = arrow.lineWidth || 2;
    return (
      <>
        <div className="touch-panel-section">
          <div className="touch-section-head">
            <span>{ta("attributes.color")}</span>
          </div>
          <div className="touch-swatch-wrap">
            {THEME_COLORS.map(c => (
              <button
                key={c.id}
                type="button"
                aria-label={attributeColor(c.id, c.label, ta)}
                aria-pressed={(arrow.themeColorId || DEFAULT_ARROW_COLOR_ID) === c.id}
                className="touch-color-dot"
                style={{ background: isDark ? c.dark : c.light }}
                onClick={() =>
                  setArrow(d => {
                    d.themeColorId = c.id;
                    delete d.stroke;
                  })
                }
              />
            ))}
          </div>
        </div>

        <div className="touch-panel-section">
          <div className="touch-section-head">
            <span>{ta("attributes.width")}</span>
            <span>{lw}px</span>
          </div>
          <div className="touch-seg-bar">
            {(
              [
                [1, ta("attributes.thin")],
                [2, ta("attributes.standard")],
                [4, ta("attributes.thick")],
                [6, ta("attributes.extraThick")],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                aria-pressed={lw === val}
                className="touch-seg-btn"
                onClick={() => setArrow(d => void (d.lineWidth = val))}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="touch-panel-section">
          <div className="touch-section-head">
            <span>{ta("attributes.line")}</span>
          </div>
          <div className="touch-seg-bar">
            <button
              type="button"
              aria-pressed={!arrow.dashed}
              className="touch-seg-btn"
              onClick={() => setArrow(d => void (d.dashed = false))}
            >
              {ta("attributes.solidLine")}
            </button>
            <button
              type="button"
              aria-pressed={Boolean(arrow.dashed && (arrow.dashArray?.[0] ?? 5) >= 5)}
              className="touch-seg-btn"
              onClick={() =>
                setArrow(d => {
                  d.dashed = true;
                  d.dashArray = [5, 5];
                })
              }
            >
              {ta("attributes.dashedLine")}
            </button>
            <button
              type="button"
              aria-pressed={Boolean(arrow.dashed && (arrow.dashArray?.[0] ?? 5) < 5)}
              className="touch-seg-btn"
              onClick={() =>
                setArrow(d => {
                  d.dashed = true;
                  d.dashArray = [2, 2];
                })
              }
            >
              {ta("attributes.dottedLine")}
            </button>
          </div>
        </div>
        {renderSharedTail()}
      </>
    );
  }

  if (el.type === "frame") {
    const frame = el as FrameElement;
    const styleIdx = FRAME_DEFAULT_STYLES.findIndex(
      s => s.backgroundColor === frame.backgroundColor && s.borderColor === frame.borderColor
    );
    return (
      <>
        <div className="touch-panel-section">
          <div className="touch-section-head">
            <span>{ta("attributes.frame.style")}</span>
          </div>
          <div className="touch-swatch-wrap">
            {FRAME_DEFAULT_STYLES.map((style, idx) => {
              const p = framePaint(style, isDark);
              return (
                <button
                  key={idx}
                  type="button"
                  aria-pressed={styleIdx === idx}
                  className="touch-color-dot"
                  style={{
                    background: p.backgroundColor,
                    borderColor: p.borderColor,
                    borderWidth: 2,
                  }}
                  onClick={() => {
                    FrameUtil.setLocalStorage("backgroundColor", style.backgroundColor);
                    FrameUtil.setLocalStorage("borderColor", style.borderColor);
                    update(frame, d => {
                      d.backgroundColor = style.backgroundColor;
                      d.borderColor = style.borderColor;
                      d.borderWidth = style.borderWidth;
                      d.borderRadius = style.borderRadius;
                    });
                  }}
                />
              );
            })}
          </div>
        </div>

        <div className="touch-panel-section">
          <div className="touch-section-head">
            <span>{ta("attributes.border")}</span>
          </div>
          <div className="touch-seg-bar">
            {(
              [
                ["solid", ta("attributes.solidLine")],
                ["dashed", ta("attributes.dashedLine")],
                ["dotted", ta("attributes.dottedLine")],
              ] as Array<[FrameBorderStyle, string]>
            ).map(([bs, label]) => (
              <button
                key={bs}
                type="button"
                aria-pressed={(frame.borderStyle ?? FRAME_DEFAULT_BORDER_STYLE) === bs}
                className="touch-seg-btn"
                onClick={() => update(frame, d => void (d.borderStyle = bs))}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="touch-panel-section">
          <div className="touch-section-head">
            <span>{ta("attributes.titlePosition")}</span>
          </div>
          <div className="touch-seg-bar">
            {(
              [
                ["top", ta("attributes.top")],
                ["inline", ta("attributes.inline")],
              ] as Array<[FrameTitlePosition, string]>
            ).map(([pos, label]) => (
              <button
                key={pos}
                type="button"
                aria-pressed={(frame.titlePosition ?? "top") === pos}
                className="touch-seg-btn"
                onClick={() => {
                  FrameUtil.setLocalStorage("titlePosition", pos);
                  update(frame, d => void (d.titlePosition = pos));
                }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        {renderSharedTail()}
      </>
    );
  }

  if (el.type === "column") {
    const col = el as ColumnElement;
    return (
      <>
        <div className="touch-panel-section">
          <div className="touch-section-head">
            <span>{ta("attributes.column.color")}</span>
          </div>
          <div className="touch-swatch-wrap">
            <button
              type="button"
              aria-label={ta("attributes.none")}
              aria-pressed={!col.color}
              className="touch-color-dot"
              style={{ background: "var(--tau-bg-surface)", borderColor: "var(--tau-line-1)" }}
              onClick={() => update(col, d => void delete d.color)}
            />
            {COLUMN_COLOR_OPTIONS.map(opt => (
              <button
                key={opt.value}
                type="button"
                aria-label={attributeColor(opt.value, opt.label, ta)}
                aria-pressed={col.color === opt.value}
                className="touch-color-dot"
                style={{ background: opt.token }}
                onClick={() => update(col, d => void (d.color = opt.value as ColumnColor))}
              />
            ))}
          </div>
        </div>
        {renderSharedTail()}
      </>
    );
  }

  if (el.type === "image") {
    const img = el as ImageElement;
    return (
      <>
        <div className="touch-panel-section">
          <div className="touch-section-head">
            <span>{ta("attributes.shadow")}</span>
          </div>
          <div className="touch-seg-bar">
            {SHADOW_SIZE_OPTIONS.map(opt => (
              <button
                key={opt.value}
                type="button"
                aria-pressed={(img.shadowSize ?? EShadowSize.None) === opt.value}
                className="touch-seg-btn"
                onClick={() => {
                  ImageUtil.setLocalStorage("shadowSize", opt.value);
                  update(img, d => void (d.shadowSize = opt.value));
                }}
              >
                {attributeOption("shadow", opt.value, opt.label, ta)}
              </button>
            ))}
          </div>
        </div>
        {renderSharedTail()}
      </>
    );
  }

  return renderSharedTail();
}
