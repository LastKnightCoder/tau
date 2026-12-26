import { attributeColor } from "../../../attribute-labels";
import { useAttributeI18n, type AttributeTranslate } from "../../../attributes-i18n";
import { RichTextElement } from "../../../plugins";
import { useMemoizedFn } from "ahooks";
import { FoldHorizontal, FoldVertical } from "lucide-react";

import { changeTextStyle, fitRichText } from "../elementActions";
import {
  TEXT_COLORS,
  TEXT_TONES,
  TextStyle,
  TextTone,
  TextVariant,
  resolveTextStyle,
} from "../../../constants";

import {
  AttrAction,
  AttrPopover,
  Field,
  SwatchRow,
  type SwatchLook,
  type SwatchOption,
} from "../../../chrome";
import { useBoard } from "../../../hooks";
import SketchPopover from "../SketchPopover";
import { FontScalePopover } from "../FontScalePopover";

interface RichTextSetterProps {
  element: RichTextElement;
  onChange: (element: RichTextElement) => void;
}

const keyOf = (style: TextStyle) => `${style.variant}|${style.tone ?? ""}`;
const parseKey = (key: string): TextStyle => {
  const [variant, tone] = key.split("|");
  return tone
    ? { variant: variant as TextVariant, tone: tone as TextTone }
    : { variant: variant as TextVariant };
};

/** 样式在色块上的缩略：色带 = 上 30% 标签色 + 下方白卡；柔色 = soft 底 */
function lookOf(style: TextStyle): SwatchLook {
  const tone = TEXT_TONES.find(t => t.value === style.tone);
  if (style.variant === "none") return { fill: "", kind: "none" };
  if (style.variant === "band" && tone)
    return {
      fill: `linear-gradient(${tone.solid} 0 30%, ${TEXT_COLORS.surface} 30%)`,
      stroke: "var(--tau-line-1)",
    };
  if (style.variant === "tinted" && tone)
    return { fill: tone.soft, stroke: `color-mix(in srgb, ${tone.solid} 45%, transparent)` };
  return { fill: TEXT_COLORS.surface, stroke: "var(--tau-line-1)" };
}

const option = (style: TextStyle, label: string): SwatchOption => ({
  key: keyOf(style),
  label,
  ...lookOf(style),
});

const STYLE_GROUPS = (t: AttributeTranslate) => [
  {
    key: "basic",
    label: t("attributes.text.basic"),
    options: [
      option({ variant: "none" }, t("attributes.transparent")),
      option({ variant: "plain" }, t("attributes.text.plain")),
    ],
  },
  {
    key: "band",
    label: t("attributes.text.band"),
    options: TEXT_TONES.map(tone =>
      option(
        { variant: "band", tone: tone.value },
        t("attributes.text.bandColor", { color: attributeColor(tone.value, tone.label, t) })
      )
    ),
  },
  {
    key: "tinted",
    label: t("attributes.text.tinted"),
    options: TEXT_TONES.map(tone =>
      option(
        { variant: "tinted", tone: tone.value },
        t("attributes.text.softColor", { color: attributeColor(tone.value, tone.label, t) })
      )
    ),
  },
];

const RichTextSetter = (props: RichTextSetterProps) => {
  const { t } = useAttributeI18n();
  const board = useBoard();
  const { element, onChange } = props;
  const current = resolveTextStyle(element);

  const handleStyleChange = useMemoizedFn((key: string) => {
    changeTextStyle(element, parseKey(key), onChange);
  });

  return (
    <>
      <AttrPopover label={t("attributes.style")} swatch={lookOf(current)} width={220}>
        {STYLE_GROUPS(t).map(g => (
          <Field key={g.key} label={g.label}>
            <SwatchRow options={g.options} value={keyOf(current)} onChange={handleStyleChange} />
          </Field>
        ))}
      </AttrPopover>
      <FontScalePopover element={element} onChange={onChange} />
      <AttrAction
        label={t("attributes.fitHeight")}
        icon={<FoldVertical strokeWidth={1.75} />}
        onClick={() => fitRichText(board, element, "height", onChange)}
      />
      <AttrAction
        label={t("attributes.fitWidth")}
        icon={<FoldHorizontal strokeWidth={1.75} />}
        onClick={() => fitRichText(board, element, "width", onChange)}
      />
      <SketchPopover target={element} onChange={onChange} />
    </>
  );
};

export default RichTextSetter;
