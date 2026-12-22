import type { ContentNode, WhiteboardModel } from "@tau/collaboration";
import {
  INLINE_PALETTE,
  getInlinePaletteEntry,
  findInlineColorByInk,
  type InlinePaletteColor,
} from "@tau/shared/color-utils";

import { boardFonts } from "../types/element";
export { boardFonts };
export type BoardFont = (typeof boardFonts)[number];
export const textFlags = ["bold", "italic", "underline", "strikethrough"] as const;
export const textColors = ["default", ...INLINE_PALETTE.map(color => color.id)] as const;
export type BoardTextFormat = Partial<Record<(typeof textFlags)[number], boolean>> & {
  color?: InlinePaletteColor | "default";
  highlight?: InlinePaletteColor | "default";
  match?: string;
};
type Marks = Record<string, string | boolean | null>;

export function readBoardFormat(value: unknown): BoardTextFormat | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("文字格式无效");
  const format: BoardTextFormat = {};
  for (const [key, val] of Object.entries(value)) {
    if (key === "match" && typeof val === "string" && val.length > 0 && val.length <= 8192)
      format.match = val;
    else if (key === "color" || key === "highlight") {
      const id = textColors.find(c => c === val);
      if (!id) throw new Error("文字颜色需使用富文本色板");
      format[key] = id;
    } else {
      const flag = textFlags.find(k => k === key);
      if (!flag || typeof val !== "boolean") throw new Error("不支持的文字格式 " + key);
      format[flag] = val;
    }
  }
  if (!Object.keys(format).some(k => k !== "match")) throw new Error("请指定文字格式");
  return format;
}

export function textMarks(format: BoardTextFormat): Marks {
  const marks: Marks = {};
  for (const key of textFlags) if (format[key] !== undefined) marks[key] = format[key] || null;
  if (format.color !== undefined) {
    const entry = getInlinePaletteEntry(format.color);
    marks.color = entry?.light ?? null;
    marks.darkColor = entry?.dark ?? null;
    marks.textGradient = null;
  }
  if (format.highlight !== undefined)
    marks.highlight = format.highlight === "default" ? null : format.highlight;
  return marks;
}

export function leafFormat(leaf: ContentNode) {
  const color = findInlineColorByInk(leaf.color ?? leaf.darkColor)?.id;
  return {
    bold: !!leaf.bold,
    italic: !!leaf.italic,
    underline: !!leaf.underline,
    strikethrough: !!leaf.strikethrough,
    color: color ?? (leaf.textGradient || leaf.color || leaf.darkColor ? "custom" : "default"),
    highlight:
      leaf.highlight === true ? "yellow" : (getInlinePaletteEntry(leaf.highlight)?.id ?? "default"),
  };
}

// 内联元素在父段落占一个位置。分别访问其子树，不能跨过它对 Y.Text 整段写入。
export function textRuns(nodes: readonly ContentNode[]) {
  const runs: { parent: ContentNode; offset: number; leaf: ContentNode; text: string }[] = [];
  function visit(parent: ContentNode) {
    let offset = 0;
    for (const child of parent.children ?? []) {
      if (typeof child.text === "string") {
        if (child.text || parent.children?.length === 1)
          runs.push({ parent, offset, leaf: child, text: child.text });
        offset += child.text.length;
      } else {
        visit(child);
        offset += 1;
      }
    }
  }
  nodes.forEach(visit);
  return runs;
}

function matchRange(text: string, match: string) {
  const start = text.indexOf(match);
  if (start < 0) return;
  if (text.lastIndexOf(match) !== start) throw new Error("匹配文字不唯一");
  return { start, end: start + match.length };
}

/** 渲染前按原分段测量。替换单段文字时沿用该段的行内标记。 */
export function formattedLabel(
  text: string,
  format?: BoardTextFormat,
  previous?: readonly ContentNode[]
) {
  const range = format?.match ? matchRange(text, format.match) : { start: 0, end: text.length };
  if (!range) throw new Error("未找到匹配文字");
  const marks = format ? textMarks(format) : {};
  let offset = 0;
  const leaves = previous?.length ? previous : [{ text }];
  return leaves.flatMap(leaf => {
    const value = leaves.length === 1 ? text : String(leaf.text ?? "");
    const before = Object.fromEntries(
      Object.entries(leaf).filter(([key]) => key !== "type" && key !== "text")
    );
    const start = Math.max(0, range.start - offset),
      end = Math.min(value.length, range.end - offset);
    offset += value.length;
    if (value.length && start >= end) return [{ ...before, text: value }];
    const next = { ...before };
    for (const [key, mark] of Object.entries(marks)) {
      if (mark === null) delete next[key];
      else next[key] = mark;
    }
    return [
      ...(start ? [{ ...before, text: value.slice(0, start) }] : []),
      { ...next, text: value.slice(start, end) },
      ...(end < value.length ? [{ ...before, text: value.slice(end) }] : []),
    ];
  });
}

export function formatBoardText(
  tree: ReturnType<WhiteboardModel["richText"]>,
  format: BoardTextFormat,
  origin: unknown
) {
  const marks = textMarks(format);
  const runs = textRuns(tree.snapshot());
  const blocks: { parent: ContentNode; start: number; text: string }[] = [];
  for (const run of runs) {
    const last = blocks.at(-1);
    if (last && last.parent === run.parent && last.start + last.text.length === run.offset)
      last.text += run.text;
    else blocks.push({ parent: run.parent, start: run.offset, text: run.text });
  }
  const match = format.match;
  const ranges = blocks.flatMap(block => {
    const range = match ? matchRange(block.text, match) : { start: 0, end: block.text.length };
    if (!range) return [];
    return [
      {
        id: block.parent.collabId,
        offset: block.start + range.start,
        length: range.end - range.start,
      },
    ];
  });
  if (match && ranges.length !== 1) throw new Error("请指定同一段内唯一的匹配文字");
  for (const range of ranges) {
    if (typeof range.id !== "string") throw new Error("缺少文字块身份");
    tree.formatText(range.id, range.offset, range.length, marks, origin);
  }
}
