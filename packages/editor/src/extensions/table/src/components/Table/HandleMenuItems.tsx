import React from "react";
import { Menu, cn } from "@tau/ui";
import { INLINE_PALETTE, inlineInk } from "@tau/editor/extensions/text-formatting/palette";
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Ban,
  Eraser,
  PanelLeft,
  PanelTop,
  TableCellsSplit,
  Trash2,
} from "lucide-react";

import type { TableAlign, TableColor } from "../../types";
import { useEditorI18n } from "../../../../../i18n";

export type HandleKind = "row" | "col";

export interface HandleMenuActions {
  insertBefore: () => void;
  insertAfter: () => void;
  setAlign: (align: TableAlign) => void;
  clear: () => void;
  remove: () => void;
  split: () => void;
  /** 行颜色：null 清除 */
  setRowColor: (color: TableColor | null) => void;
  /** 列颜色：null 清除 */
  setColColor: (color: TableColor | null) => void;
  /** 悬停行 / 列色块时预览；undefined 结束预览 */
  previewColor: (axis: "row" | "col", color: TableColor | null | undefined) => void;
  /** 切换首行标题行 */
  toggleHeaderRow: () => void;
  /** 切换首列标题列 */
  toggleHeaderCol: () => void;
}

interface HandleMenuItemsProps {
  kind: HandleKind;
  from: number;
  to: number;
  headerRow: boolean;
  headerCol: boolean;
  /** 所选列的共同对齐；不一致时为 undefined（仅列菜单） */
  align?: TableAlign;
  /** 所选行的共同颜色（null 为无色）；不一致时为 undefined（仅行菜单） */
  rowColor?: TableColor | null;
  /** 所选列的共同颜色（null 为无色）；不一致时为 undefined（仅列菜单） */
  colColor?: TableColor | null;
  /** 所选行列涉及的合并格数量；为 0 时不显示拆分 */
  mergedCount: number;
  actions: HandleMenuActions;
}

const ICON = 15;

const title = (
  kind: HandleKind,
  from: number,
  to: number,
  headerRow: boolean,
  headerCol: boolean
) => {
  const count = to - from + 1;
  if (kind === "col") {
    if (count > 1) return `已选 ${count} 列`;
    return from === 0 && headerCol ? "标题列" : `第 ${from + 1} 列`;
  }
  if (count > 1) return `已选 ${count} 行`;
  return from === 0 && headerRow ? "表头行" : `第 ${from + (headerRow ? 0 : 1)} 行`;
};

interface ColorPaletteProps {
  label: string;
  value: TableColor | null | undefined;
  onPick: (color: TableColor | null) => void;
  onPreview: (color: TableColor | null | undefined) => void;
}

/** 行 / 列颜色色板：无 + 行内着色 7 色；悬停预览、点击生效并关闭菜单 */
function ColorPalette({ label, value, onPick, onPreview }: ColorPaletteProps) {
  const { t } = useEditorI18n();
  const options: Array<{ id: TableColor | null; label: string }> = [
    { id: null, label: t("editorCommon.rowColorNone") },
    ...INLINE_PALETTE.map(entry => ({ id: entry.id, label: t(`palette.${entry.id}`) })),
  ];
  const current =
    value === undefined
      ? t("editorCommon.rowColorMixed")
      : value === null
        ? t("editorCommon.rowColorNone")
        : t(`palette.${value}`);
  return (
    <div className="px-1 pt-0.5 pb-1.5" onPointerLeave={() => onPreview(undefined)}>
      <div className="text-tau-tiny flex items-center justify-between px-1.5 pb-1.5 text-[var(--ed-text-tertiary)]">
        <span className="font-semibold tracking-[0.03em]">{label}</span>
        <span className="text-[var(--ed-text-secondary)]">{current}</span>
      </div>
      <Menu.RadioGroup
        value={value === undefined ? undefined : (value ?? "none")}
        onValueChange={next => onPick(next === "none" ? null : (next as TableColor))}
      >
        <div role="group" aria-label={label} className="flex gap-0.5">
          {options.map(option => (
            <div key={option.id ?? "none"} onPointerEnter={() => onPreview(option.id)}>
              <Menu.RadioItem
                value={option.id ?? "none"}
                className={cn(
                  "mb-0 h-[28px] w-[28px] justify-center gap-0 rounded-[7px] border-none bg-transparent p-0 transition-colors [&>span:first-child]:hidden [&>span:last-child]:flex [&>span:last-child]:flex-none",
                  value === option.id &&
                    "bg-[var(--ed-accent-soft)] shadow-[inset_0_0_0_1.5px_var(--ed-accent)]"
                )}
              >
                <span className="sr-only">{option.label}</span>
                <span
                  title={option.label}
                  className="flex h-[28px] w-[28px] items-center justify-center"
                >
                  {option.id ? (
                    <span
                      className="h-[16px] w-[16px] rounded-[5px]"
                      // 色块比单元格底色浓，小面积下也能分辨色相
                      style={{
                        backgroundColor: `color-mix(in srgb, ${inlineInk(option.id)} 32%, var(--ed-bg-surface))`,
                      }}
                    />
                  ) : (
                    <Ban size={15} className="text-[var(--ed-text-tertiary)]" />
                  )}
                </span>
              </Menu.RadioItem>
            </div>
          ))}
        </div>
      </Menu.RadioGroup>
    </div>
  );
}

interface AlignSegmentRowProps {
  value: TableAlign | undefined;
  onChange: (align: TableAlign) => void;
}

/** 列对齐：单行三段式图标按钮；多列对齐不一致时不高亮任何一项 */
function AlignSegmentRow({ value, onChange }: AlignSegmentRowProps) {
  const { t } = useEditorI18n();
  const options: Array<{ id: Exclude<TableAlign, null>; label: string; icon: React.ReactNode }> = [
    { id: "left", label: t("editorCommon.alignLeft"), icon: <AlignLeft size={14} /> },
    { id: "center", label: t("editorCommon.alignCenter"), icon: <AlignCenter size={14} /> },
    { id: "right", label: t("editorCommon.alignRight"), icon: <AlignRight size={14} /> },
  ];
  return (
    <div className="flex h-[32px] items-center justify-between gap-2 pr-[6px] pl-[9px]">
      <span className="flex items-center gap-[9px] text-[13px] whitespace-nowrap text-[var(--ed-text)]">
        <AlignLeft size={ICON} className="text-[var(--ed-text-secondary)]" />
        {t("editorCommon.align")}
      </span>
      <Menu.RadioGroup
        value={value === undefined ? undefined : (value ?? "left")}
        onValueChange={next => onChange(next as TableAlign)}
      >
        <div
          role="group"
          aria-label={t("editorCommon.align")}
          className="flex gap-0.5 rounded-[8px] border border-solid border-[var(--ed-border)] bg-[var(--ed-bg-surface)] p-[2px]"
        >
          {options.map(option => (
            <Menu.RadioItem
              key={option.id}
              value={option.id}
              className="mb-0 h-[22px] min-h-0 w-[28px] justify-center gap-0 rounded-[6px] p-0 text-[var(--ed-text-secondary)] transition-colors aria-checked:bg-[var(--ed-accent-soft)] aria-checked:text-[var(--ed-accent-text,var(--ed-accent))] data-[hl=true]:ring-1 data-[hl=true]:ring-[var(--ed-accent)] [&>span:first-child]:hidden [&>span:last-child]:flex [&>span:last-child]:flex-none"
            >
              <span className="sr-only">{option.label}</span>
              <span
                title={option.label}
                className="flex h-[22px] w-[28px] items-center justify-center"
              >
                {option.icon}
              </span>
            </Menu.RadioItem>
          ))}
        </div>
      </Menu.RadioGroup>
    </div>
  );
}

interface HeaderToggleItemProps {
  icon: React.ReactNode;
  label: string;
  checked: boolean;
  onToggle: () => void;
}

/** 标题行 / 标题列开关项（仅首行 / 首列单选菜单出现） */
function HeaderToggleItem({ icon, label, checked, onToggle }: HeaderToggleItemProps) {
  return (
    <Menu.CheckboxItem
      checked={checked}
      onCheckedChange={onToggle}
      className="[&>span:first-child]:hidden [&>span:last-child]:flex [&>span:last-child]:w-full [&>span:last-child]:items-center [&>span:last-child]:justify-between"
    >
      <span className="flex items-center gap-[9px]">
        <span className="flex text-[var(--ed-text-secondary)]">{icon}</span>
        <span>{label}</span>
      </span>
      <span
        aria-hidden
        className={cn(
          "relative inline-flex h-[18px] w-[30px] shrink-0 items-center rounded-full transition-colors",
          checked ? "bg-[var(--ed-accent)]" : "bg-[var(--ed-bg-track,var(--ed-border))]"
        )}
      >
        <span
          className={cn(
            "h-[14px] w-[14px] rounded-full bg-[var(--ed-bg-surface)] shadow-[0_1px_2px_rgba(0,0,0,0.18)] transition-transform",
            checked ? "translate-x-[14px]" : "translate-x-[2px]"
          )}
        />
      </span>
    </Menu.CheckboxItem>
  );
}

/** 行 / 列手柄菜单：作用于手柄所选的整行 / 整列（可多选） */
export default function HandleMenuItems({
  kind,
  from,
  to,
  headerRow,
  headerCol,
  align,
  rowColor,
  colColor,
  mergedCount,
  actions,
}: HandleMenuItemsProps) {
  const { t } = useEditorI18n();
  const count = to - from + 1;
  const isCol = kind === "col";
  const isFirstSingle = from === 0 && to === 0;
  return (
    <React.Fragment>
      <Menu.Group>{title(kind, from, to, headerRow, headerCol)}</Menu.Group>
      <ColorPalette
        label={isCol ? t("editorCommon.colColor") : t("editorCommon.rowColor")}
        value={isCol ? colColor : rowColor}
        onPick={isCol ? actions.setColColor : actions.setRowColor}
        onPreview={color => actions.previewColor(kind, color)}
      />
      {isCol && (
        <React.Fragment>
          <Menu.Separator />
          <AlignSegmentRow value={align} onChange={actions.setAlign} />
        </React.Fragment>
      )}
      {isFirstSingle && (
        <React.Fragment>
          <Menu.Separator />
          {isCol ? (
            <HeaderToggleItem
              icon={<PanelLeft size={ICON} />}
              label={t("editorCommon.headerCol")}
              checked={headerCol}
              onToggle={actions.toggleHeaderCol}
            />
          ) : (
            <HeaderToggleItem
              icon={<PanelTop size={ICON} />}
              label={t("editorCommon.headerRow")}
              checked={headerRow}
              onToggle={actions.toggleHeaderRow}
            />
          )}
        </React.Fragment>
      )}
      <Menu.Separator />
      <Menu.Item
        icon={isCol ? <ArrowLeft size={ICON} /> : <ArrowUp size={ICON} />}
        onSelect={actions.insertBefore}
      >
        {isCol ? "在左侧插入列" : "在上方插入行"}
      </Menu.Item>
      <Menu.Item
        icon={isCol ? <ArrowRight size={ICON} /> : <ArrowDown size={ICON} />}
        onSelect={actions.insertAfter}
      >
        {isCol ? "在右侧插入列" : "在下方插入行"}
      </Menu.Item>
      <Menu.Separator />
      {mergedCount > 0 && (
        <Menu.Item icon={<TableCellsSplit size={ICON} />} onSelect={actions.split}>
          {mergedCount > 1 ? `拆分合并单元格（${mergedCount}）` : "拆分合并单元格"}
        </Menu.Item>
      )}
      <Menu.Item icon={<Eraser size={ICON} />} onSelect={actions.clear}>
        清空内容
      </Menu.Item>
      <Menu.Item icon={<Trash2 size={ICON} />} kbd="⌫" danger onSelect={actions.remove}>
        {count > 1 ? `删除 ${count} ${isCol ? "列" : "行"}` : isCol ? "删除列" : "删除行"}
      </Menu.Item>
    </React.Fragment>
  );
}
