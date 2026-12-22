import { useAttributeI18n, type AttributeTranslate } from "../../../../attributes-i18n";
import React from "react";
import useTheme from "../../../../hooks/useTheme";
import { geometryPaint } from "../../../../utils/drawingColor";
import { Palette } from "lucide-react";
import { produce } from "immer";
import { useMemoizedFn } from "ahooks";

import { GeometrySetterComponentProps } from "../IGeometrySetter";
import { BaseGeometrySetter } from "../BaseGeometrySetter";
import { GeometryUtil } from "../../../../utils";
import {
  AttrPopover,
  CornerGlyph,
  Field,
  LineWeightGlyph,
  OptionGrid,
  Seg,
  Stepper,
  SwatchRow,
  type OptionItem,
  type SwatchLook,
  type SwatchOption,
} from "../../../../chrome";
import type { GeometryElement } from "../../../../plugins";

import {
  geometryPalette as MODE_COLORS,
  type ColorOption,
  type StyleMode,
} from "../../../../constants/geometry-palette";

const NAMES = (t: AttributeTranslate) => [
  t("attributes.color.red"),
  t("attributes.color.orange"),
  t("attributes.color.yellow"),
  t("attributes.color.green"),
  t("attributes.color.blue"),
  t("attributes.color.purple"),
  t("attributes.color.pink"),
  t("attributes.color.gray"),
];
/** 色相与基色都不可知时的兜底档位（蓝色） */
const DEFAULT_HUE_INDEX = 4;

const keyOf = (c: Pick<ColorOption, "fill" | "stroke">) => `${c.fill}|${c.stroke}`;
const toSwatches = (
  colors: ColorOption[],
  mode: StyleMode,
  dark: boolean,
  t: AttributeTranslate
): SwatchOption[] =>
  colors.map((c, i) => {
    const paint = geometryPaint(c, dark);
    return {
      key: keyOf(c),
      label: t(`attributes.swatch.${mode}`, { color: NAMES(t)[i] ?? "" }),
      fill: paint.fill === "transparent" ? "var(--tau-bg-surface)" : paint.fill,
      stroke: paint.stroke === "transparent" ? paint.fill : paint.stroke,
    };
  });
const ALL = Object.values(MODE_COLORS).flat();

/** 模式推导：fill 透明 → 线框；fill 实色且 stroke 透明 → 实心；其余 → 浅底 */
export function inferMode(el: Pick<GeometryElement, "fill" | "stroke">): StyleMode {
  const fill = el.fill ?? "";
  if (!fill || fill === "transparent" || fill === "none") return "outline";
  if ((el.stroke ?? "") === "transparent") return "solid";
  return "soft";
}

const strokeWidthOptions = (t: AttributeTranslate): OptionItem<string>[] => [
  { value: "1", label: t("attributes.thin"), glyph: <LineWeightGlyph width={1} /> },
  { value: "2", label: t("attributes.standard"), glyph: <LineWeightGlyph width={2} /> },
  { value: "4", label: t("attributes.thick"), glyph: <LineWeightGlyph width={4} /> },
  { value: "8", label: t("attributes.extraThick"), glyph: <LineWeightGlyph width={8} /> },
];

const cornerRadiusOptions = (t: AttributeTranslate): OptionItem<string>[] => [
  {
    value: "0",
    label: t("attributes.rightAngle"),
    glyph: <CornerGlyph radius={0} />,
    showLabel: true,
  },
  { value: "8", label: t("attributes.small"), glyph: <CornerGlyph radius={8} />, showLabel: true },
  {
    value: "20",
    label: t("attributes.large"),
    glyph: <CornerGlyph radius={20} />,
    showLabel: true,
  },
];

/** 样式：颜色（填充方式 + 色板）、边框粗细、圆角（矩形）合一弹层，数据写入与本地记忆沿用原三个设置器 */
const StyleSetterComponent: React.FC<GeometrySetterComponentProps> = ({ element, onChange }) => {
  const { t } = useAttributeI18n();
  const apply = useMemoizedFn((color: ColorOption) => {
    const newElement = produce(element, draft => {
      draft.stroke = color.stroke;
      draft.strokeOpacity = 1;
      draft.fill = color.fill;
      draft.fillOpacity = 1;
      draft.color = color.color;
      draft.theme = color.theme;
    });
    GeometryUtil.setLocalStorage("fill", color.fill);
    GeometryUtil.setLocalStorage("stroke", color.stroke);
    onChange(newElement);
  });

  const { isDark } = useTheme();
  const mode = inferMode(element);
  const swatches = React.useMemo(
    () => toSwatches(MODE_COLORS[mode], mode, isDark, t),
    [mode, isDark, t]
  );
  const swatchKey = keyOf({
    fill: element.fill ?? "none",
    stroke: element.stroke ?? "currentColor",
  });
  const hueIndex = MODE_COLORS[mode].findIndex(c => keyOf(c) === swatchKey);

  const switchMode = useMemoizedFn((next: StyleMode) => {
    apply(MODE_COLORS[next][hueIndex >= 0 ? hueIndex : DEFAULT_HUE_INDEX]);
  });

  const pick = (key: string) => {
    const c = ALL.find(o => keyOf(o) === key);
    if (c) apply(c);
  };

  // 触发按钮圆点：实色显 fill、线框显描边色、其余落墨色环
  const paint = geometryPaint(element, isDark);
  const fill = paint.fill ?? "none";
  const stroke = paint.stroke ?? "currentColor";
  const solidFill = fill !== "none" && fill !== "transparent";
  const swatch: SwatchLook = {
    fill: solidFill ? fill : "var(--tau-bg-surface)",
    stroke:
      stroke !== "transparent" && stroke !== "currentColor"
        ? stroke
        : solidFill
          ? fill
          : "var(--tau-ink-1)",
  };

  const strokeWidth = element.strokeWidth || 1;
  const handleStrokeWidth = useMemoizedFn((value: number) => {
    const newElement = produce(element, draft => {
      draft.strokeWidth = value;
    });
    GeometryUtil.setLocalStorage("strokeWidth", String(value));
    onChange(newElement);
  });

  const isRectangle = element.geometryType === "rectangle";
  const cornerRadius = element.extraInfo?.cornerRadius || 0;
  const handleCornerRadius = useMemoizedFn((value: number) => {
    const newElement = produce(element, draft => {
      if (!draft.extraInfo) draft.extraInfo = {};
      draft.extraInfo.cornerRadius = value;
    });
    GeometryUtil.setLocalStorage("cornerRadius", String(value));
    onChange(newElement);
  });

  const gridValue = (options: OptionItem<string>[], value: number): string | null =>
    options.some(o => o.value === String(value)) ? String(value) : null;

  return (
    <AttrPopover label={t("attributes.style")} swatch={swatch} width={288}>
      <Field label={t("attributes.color")}>
        <Seg<StyleMode>
          label={t("attributes.fillMode")}
          value={mode}
          onChange={switchMode}
          options={[
            { value: "soft", label: t("attributes.soft") },
            { value: "solid", label: t("attributes.solid") },
            { value: "outline", label: t("attributes.outline") },
          ]}
        />
        <div className="mt-2.5">
          <SwatchRow options={swatches} value={hueIndex >= 0 ? swatchKey : null} onChange={pick} />
        </div>
      </Field>
      <Field
        label={t("attributes.width")}
        value={
          <Stepper
            label={t("attributes.width")}
            min={1}
            max={20}
            step={1}
            value={strokeWidth}
            onChange={handleStrokeWidth}
          />
        }
      >
        <OptionGrid
          options={strokeWidthOptions(t)}
          value={gridValue(strokeWidthOptions(t), strokeWidth)}
          onChange={v => handleStrokeWidth(Number(v))}
        />
      </Field>
      {isRectangle && (
        <Field
          label={t("attributes.corner")}
          value={
            <Stepper
              label={t("attributes.corner")}
              min={0}
              max={50}
              step={2}
              value={cornerRadius}
              onChange={handleCornerRadius}
            />
          }
        >
          <OptionGrid
            options={cornerRadiusOptions(t)}
            value={gridValue(cornerRadiusOptions(t), cornerRadius)}
            onChange={v => handleCornerRadius(Number(v))}
          />
        </Field>
      )}
    </AttrPopover>
  );
};

// 样式设置器实现：合并原颜色 / 边框粗细 / 矩形圆角三个设置器
export class StyleSetter extends BaseGeometrySetter {
  constructor() {
    super("style-setter", "样式设置器", ["*"], 100);
  }

  getIcon(): React.ReactNode {
    return <Palette size={16} />;
  }

  getComponent(): React.ComponentType<GeometrySetterComponentProps> {
    return StyleSetterComponent;
  }
}
