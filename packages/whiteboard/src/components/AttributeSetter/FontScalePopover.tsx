import { useContext, useMemo, type ComponentProps } from "react";
import { produce } from "immer";
import { NumberInput, Popover, Tooltip, cn, type TooltipPlacement } from "@tau/ui";
import { useAttributeI18n, type AttributeTranslate } from "../../attributes-i18n";
import { AttrBarContext, panelEvents, Field, SwatchRow, Seg } from "../../chrome";
import { Bold, Italic, Strikethrough, Underline } from "lucide-react";
import { INLINE_PALETTE, getInlinePaletteEntry } from "@tau/shared/color-utils";
import useTheme from "../../hooks/useTheme";
import { attributeColor } from "../../attribute-labels";
import { changeBoardFont, elementText, formatSelectionText } from "../../utils/boardText";
import { boardFonts, leafFormat, textFlags, textRuns } from "../../utils/textFormat";
import { useBoard } from "../../hooks";
import type { BoardElement } from "../../types";
import {
  FONT_SCALE_DEFAULT,
  FONT_SCALE_MAX_PERCENT,
  FONT_SCALE_MIN_PERCENT,
  FONT_SCALE_PRESETS,
  FONT_SCALE_STEP_PERCENT,
  buildFontScaleOps,
  fontScaleToPercent,
  getFontScaleTargets,
  percentToFontScale,
  resolveFontScale,
  type FontScalePresetKey,
} from "../../utils/fontScale";

const PRESET_LABEL_KEYS: Record<FontScalePresetKey, Parameters<AttributeTranslate>[0]> = {
  sm: "attributes.small",
  md: "attributes.standard",
  lg: "attributes.large",
  xl: "attributes.fontScale.xl",
};

function clampPercent(value: number): number {
  return Math.max(FONT_SCALE_MIN_PERCENT, Math.min(FONT_SCALE_MAX_PERCENT, Math.round(value)));
}

function commonPercent(elements: readonly BoardElement[]): number | null {
  if (elements.length === 0) return null;
  const first = fontScaleToPercent(resolveFontScale(elements[0]));
  return elements.every(el => fontScaleToPercent(resolveFontScale(el)) === first) ? first : null;
}

interface FontScaleTriggerProps extends ComponentProps<"button"> {
  label: string;
  percent: number | null;
  customized: boolean;
  tooltipPlacement: TooltipPlacement;
}

/** 透传 Popover 注入的 ref 与触发事件到 button，展开时隐藏悬停提示 */
function FontScaleTrigger({
  label,
  percent,
  customized,
  tooltipPlacement,
  ref,
  className,
  ...rest
}: FontScaleTriggerProps) {
  const expanded = rest["aria-expanded"] === true;
  return (
    <Tooltip content={label} placement={tooltipPlacement} arrow={false} disabled={expanded}>
      <button
        type="button"
        aria-label={label}
        aria-pressed={customized}
        {...rest}
        ref={ref}
        className={cn(
          "text-ink-2 relative inline-flex h-[30px] flex-none cursor-pointer items-center gap-1 rounded-[8px] px-2 text-[12px] font-medium tabular-nums",
          "ease-tau-out transition-[background-color,color] duration-150",
          "hover:bg-hover hover:text-ink-1 aria-expanded:bg-press aria-expanded:text-ink-1",
          customized &&
            !expanded &&
            "bg-accent-soft text-accent-text hover:bg-accent-soft hover:text-accent-text",
          className
        )}
      >
        <span aria-hidden className="text-[11px] opacity-70">
          A
        </span>
        <span>{percent === null ? "—" : `${percent}%`}</span>
      </button>
    </Tooltip>
  );
}

const formatIcons = {
  bold: Bold,
  italic: Italic,
  underline: Underline,
  strikethrough: Strikethrough,
};

function FormatFields({ targets }: { targets: BoardElement[] }) {
  const board = useBoard();
  const { t } = useAttributeI18n();
  const fonts = targets.map(el => el.fontFamily ?? "default");
  const family = fonts.every(font => font === fonts[0]) ? fonts[0] : "mixed";
  const leaves = targets.flatMap(el =>
    textRuns(elementText(el)).map(({ leaf }) => leafFormat(leaf))
  );
  const { isDark } = useTheme();
  const colors = INLINE_PALETTE.map(entry => ({
    key: entry.id,
    label: attributeColor(entry.id, entry.label, t),
    fill: isDark ? entry.dark : entry.light,
  }));
  return (
    <>
      <Field
        label={t("attributes.font")}
        value={family === "mixed" ? t("attributes.mixed") : undefined}
      >
        <Seg
          label={t("attributes.font")}
          value={family}
          options={boardFonts.map(value => ({ value, label: t(`attributes.font.${value}`) }))}
          onChange={value => {
            if (value !== "mixed") changeBoardFont(board, targets, value);
          }}
        />
      </Field>
      {leaves.length > 0 && (
        <>
          <div className="flex items-center gap-1">
            {textFlags.map(flag => {
              const Icon = formatIcons[flag];
              const all = leaves.every(leaf => leaf[flag]);
              const mixed = !all && leaves.some(leaf => leaf[flag]);
              const label = t(`attributes.${flag}`);
              return (
                <Tooltip key={flag} content={label} arrow={false}>
                  <button
                    type="button"
                    className="text-ink-2 hover:bg-hover aria-pressed:bg-accent-soft aria-pressed:text-accent-text aria-[pressed=mixed]:bg-press flex h-8 flex-1 cursor-pointer items-center justify-center rounded-[7px]"
                    aria-label={label}
                    aria-pressed={mixed ? "mixed" : all}
                    onClick={() => formatSelectionText(board, targets, { [flag]: !all })}
                  >
                    <Icon size={16} />
                  </button>
                </Tooltip>
              );
            })}
          </div>
          {(["color", "highlight"] as const).map(key => {
            const mixed = !leaves.every(leaf => leaf[key] === leaves[0][key]);
            return (
              <Field
                key={key}
                label={t(key === "color" ? "attributes.ink" : "attributes.highlight")}
                value={mixed ? t("attributes.mixed") : undefined}
              >
                <SwatchRow
                  options={[
                    {
                      key: "default",
                      label: t(key === "color" ? "attributes.font.default" : "attributes.none"),
                      kind: key === "color" ? "default" : "none",
                      fill: "transparent",
                    },
                    ...colors,
                  ]}
                  value={mixed ? null : leaves[0][key]}
                  onChange={id =>
                    formatSelectionText(board, targets, {
                      [key]: getInlinePaletteEntry(id)?.id ?? "default",
                    })
                  }
                />
              </Field>
            );
          })}
        </>
      )}
    </>
  );
}

interface FontScaleStripPopoverProps {
  targets: BoardElement[];
  label: string;
  /** null 表示多选混排态 */
  percent: number | null;
  /** 是否有任意目标非默认字号（用于触发器高亮） */
  customized: boolean;
  onSelectPercent: (percent: number) => void;
}

function FontScaleStripPopover({
  targets,
  label,
  percent,
  customized,
  onSelectPercent,
}: FontScaleStripPopoverProps) {
  const { t } = useAttributeI18n();
  const { side, getAvoid } = useContext(AttrBarContext);
  const baseForStep = percent ?? fontScaleToPercent(FONT_SCALE_DEFAULT);

  return (
    <Popover
      placement={side}
      avoid={getAvoid}
      arrow={false}
      className="p-0"
      trigger={
        <FontScaleTrigger
          label={label}
          percent={percent}
          customized={customized}
          tooltipPlacement={side}
        />
      }
    >
      <div {...panelEvents} className="flex w-[300px] flex-col gap-3 p-3.5">
        <Field label={t("attributes.fontSize")}>
          <div className="flex items-center justify-between gap-0.5">
            {FONT_SCALE_PRESETS.map(preset => {
              const active = percent === preset.percent;
              return (
                <button
                  key={preset.key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onSelectPercent(preset.percent)}
                  className={cn(
                    "text-ink-2 ease-tau-out h-[30px] cursor-pointer rounded-[8px] px-2.5 text-[12px] whitespace-nowrap transition-[background-color,color] duration-150",
                    "hover:bg-hover hover:text-ink-1",
                    active &&
                      "bg-accent-soft text-accent-text hover:bg-accent-soft hover:text-accent-text font-medium"
                  )}
                >
                  {t(PRESET_LABEL_KEYS[preset.key])}
                </button>
              );
            })}
            <span aria-hidden className="size-1.5 flex-none" />
            <span className="bg-hover inline-flex h-[24px] items-center rounded-[7px]">
              <button
                type="button"
                aria-label={t("attributes.decrease", { label: t("attributes.fontSize") })}
                disabled={percent !== null && percent <= FONT_SCALE_MIN_PERCENT}
                onClick={() => onSelectPercent(clampPercent(baseForStep - FONT_SCALE_STEP_PERCENT))}
                className="text-ink-2 hover:text-ink-1 flex h-full w-5 cursor-pointer items-center justify-center text-[13px] disabled:pointer-events-none disabled:opacity-35"
              >
                −
              </button>
              <NumberInput
                variant="bare"
                size="sm"
                value={percent}
                placeholder={percent === null ? "—" : undefined}
                aria-label={t("attributes.fontSize")}
                onValueChange={value => {
                  if (value != null) onSelectPercent(clampPercent(value));
                }}
                wrapperClassName="w-[34px]"
                className="text-ink-1 text-center text-[12px] font-medium tabular-nums"
              />
              <span className="text-ink-3 pr-0.5 text-[11px]">%</span>
              <button
                type="button"
                aria-label={t("attributes.increase", { label: t("attributes.fontSize") })}
                disabled={percent !== null && percent >= FONT_SCALE_MAX_PERCENT}
                onClick={() => onSelectPercent(clampPercent(baseForStep + FONT_SCALE_STEP_PERCENT))}
                className="text-ink-2 hover:text-ink-1 flex h-full w-5 cursor-pointer items-center justify-center text-[13px] disabled:pointer-events-none disabled:opacity-35"
              >
                +
              </button>
            </span>
          </div>
        </Field>
        <FormatFields targets={targets} />
      </div>
    </Popover>
  );
}

export interface FontScalePopoverProps<T extends BoardElement & { fontScale?: number }> {
  element: T;
  onChange: (element: T) => void;
}

export function FontScalePopover<T extends BoardElement & { fontScale?: number }>({
  element,
  onChange,
}: FontScalePopoverProps<T>) {
  const { t } = useAttributeI18n();
  const scale = resolveFontScale(element);
  const percent = fontScaleToPercent(scale);

  return (
    <FontScaleStripPopover
      targets={[element]}
      label={t("attributes.format")}
      percent={percent}
      customized={scale !== FONT_SCALE_DEFAULT || (element.fontFamily ?? "default") !== "default"}
      onSelectPercent={nextPercent => {
        const nextScale = percentToFontScale(nextPercent);
        if (nextScale === element.fontScale) return;
        onChange(
          produce(element, draft => {
            if (nextScale === undefined) delete draft.fontScale;
            else draft.fontScale = nextScale;
          })
        );
      }}
    />
  );
}

/** 多选时共享文字格式面板，只处理未锁定的文字类元素。 */
export function MultiFontScalePopover({ elements }: { elements: BoardElement[] }) {
  const { t } = useAttributeI18n();
  const board = useBoard();
  const targets = useMemo(() => getFontScaleTargets(elements), [elements]);

  if (targets.length === 0) return null;

  const percent = commonPercent(targets);
  const customized =
    percent === null ||
    targets.some(
      el =>
        resolveFontScale(el) !== FONT_SCALE_DEFAULT || (el.fontFamily ?? "default") !== "default"
    );

  return (
    <FontScaleStripPopover
      targets={targets}
      label={t("attributes.format.multiple", { count: targets.length })}
      percent={percent}
      customized={customized}
      onSelectPercent={nextPercent => {
        const ops = buildFontScaleOps(board, targets, percentToFontScale(nextPercent));
        if (ops.length > 0) board.apply(ops);
      }}
    />
  );
}
