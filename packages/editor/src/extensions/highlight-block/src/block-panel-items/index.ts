import { editorT, editorAliases } from "../../../../i18n-runtime";
import type { Editor as LocaleEditor } from "slate";
import { createElement } from "react";
import { Circle, Highlighter } from "lucide-react";
import { HIGHLIGHT_COLORS } from "../variants";
import type { IBlockPanelListItem } from "../types";
import { insertHighlightBlock } from "../operations";

const getItems = (editor: LocaleEditor): IBlockPanelListItem[] => {
  const keywords = ["highlight", "高亮块", "gaoliangkuai", ...editorAliases("block.highlight")];
  const items: IBlockPanelListItem[] = [
    {
      icon: Highlighter,
      get title() {
        return editorT(editor, "block.highlight");
      },
      keywords,
      get description() {
        return editorT(editor, "block.highlight");
      },
      children: HIGHLIGHT_COLORS.map(({ value, hex }): IBlockPanelListItem => ({
        icon: props => createElement(Circle, { ...props, style: { fill: hex, color: hex } }),
        get title() {
          return editorT(editor, `palette.${value}`);
        },
        keywords: [...keywords, value, ...editorAliases(`palette.${value}`)],
        get description() {
          return editorT(editor, "block.highlight");
        },
        onClick: targetEditor => {
          insertHighlightBlock(targetEditor, value);
        },
      })),
    },
  ];

  return items;
};
export default getItems;
