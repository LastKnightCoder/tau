import { menuText } from "../../../../menu-i18n";
import { Circle, Palette } from "lucide-react";
import { Transforms } from "slate";
import { getCommandElementPath } from "@tau/editor/api";

import type { EditorCommand } from "@tau/editor/api";
import type { EditorMenuEntry } from "@tau/editor/api";
import { HIGHLIGHT_COLORS } from "../variants";
import type { Color, HighlightBlockElement } from "../types";

/** 高亮块特有的菜单条目（公共条目由内核默认菜单贡献，01 §5.4） */
export const highlightBlockCommands: EditorCommand[] = [
  {
    id: "tau.highlight-block.set-color",
    title: "修改高亮颜色",
    run: (editor, ctx) => {
      if (ctx.element?.type !== "highlight-block") return;
      const color = (ctx.payload as { color?: Color })?.color;
      if (!HIGHLIGHT_COLORS.some(item => item.value === color)) return;
      const path = getCommandElementPath(editor, ctx);
      if (!path) return;
      Transforms.setNodes(editor, { color }, { at: path });
    },
  },
];

export const highlightBlockMenuItems: EditorMenuEntry[] = [
  {
    id: "tau.highlight-block.set-color",
    title: menuText("menu.changeColor"),
    icon: <Palette size={16} />,
    children: HIGHLIGHT_COLORS.map(color => ({
      id: `tau.highlight-block.set-color-${color.value}`,
      title: menuText(`palette.${color.value}`),
      icon: <Circle size={16} style={{ fill: color.hex, color: color.hex }} />,
      command: "tau.highlight-block.set-color",
      payload: { color: color.value },
      disabled: ctx => (ctx.element as HighlightBlockElement).color === color.value,
    })),
  },
];
