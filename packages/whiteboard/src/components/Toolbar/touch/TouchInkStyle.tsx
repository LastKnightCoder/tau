import { attributeColor } from "../../../attribute-labels";
import { useAttributeI18n } from "../../../attributes-i18n";
import { THEME_COLORS } from "../../../constants/theme-colors";
import { useBoard } from "../../../hooks";
import useTheme from "../../../hooks/useTheme";
import { useWhiteboardI18n } from "../../../i18n";
import { colorOf, widths } from "../../../ink/preferences";
import type { BoardElement } from "../../../types";

export function TouchInkStyle({ elements }: { elements: BoardElement[] }) {
  const board = useBoard();
  const { isDark } = useTheme();
  const { t } = useWhiteboardI18n();
  const { t: ta } = useAttributeI18n();
  // 手写笔迹（单选或多选笔迹统一经 ink.model 修改颜色、粗细与不透明度）
  const ink = board.document?.ink;
  if (ink) {
    const targets = ink.model.selected(new Set(elements.map(el => el.id)));
    if (targets.length === elements.length) {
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
                  onClick={() => ink.editSelection?.(targets, { color: c.id })}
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
                    onClick={() => ink.editSelection?.(targets, { width: w })}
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
                onClick={() => ink.editSelection?.(targets, { opacity: 1 })}
              >
                {t("touch.inkSolid")}
              </button>
              <button
                type="button"
                aria-pressed={allFaded}
                className="touch-seg-btn"
                onClick={() => ink.editSelection?.(targets, { opacity: 0.5 })}
              >
                {t("touch.inkFaded")}
              </button>
            </div>
          </div>
        </>
      );
    }
  }

  return null;
}
