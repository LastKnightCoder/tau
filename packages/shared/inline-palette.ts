/** 富文本字色、高亮与下划线共用的色相，持久化时字色成对保存。 */
export type InlinePaletteColor = "gray" | "red" | "orange" | "yellow" | "green" | "blue" | "purple";
export interface InlinePaletteEntry {
  id: InlinePaletteColor;
  label: string;
  light: string;
  dark: string;
}

export const INLINE_PALETTE: readonly InlinePaletteEntry[] = [
  { id: "gray", label: "灰色", light: "#8f959e", dark: "#9a9a9a" },
  { id: "red", label: "红色", light: "#e33a32", dark: "#fa7873" },
  { id: "orange", label: "橙色", light: "#e57d05", dark: "#f5a54a" },
  { id: "yellow", label: "黄色", light: "#dc9b04", dark: "#fcd456" },
  { id: "green", label: "绿色", light: "#2ea121", dark: "#6dd162" },
  { id: "blue", label: "蓝色", light: "#245bdb", dark: "#70a0ff" },
  { id: "purple", label: "紫色", light: "#6425d0", dark: "#a472fc" },
];

const PALETTE_BY_ID = new Map(INLINE_PALETTE.map(entry => [entry.id as string, entry]));

export const getInlinePaletteEntry = (id: unknown): InlinePaletteEntry | undefined =>
  typeof id === "string" ? PALETTE_BY_ID.get(id) : undefined;

/** 字色存的是具体色值：按任一明暗档反查色相，用于面板标出当前值 */
export const findInlineColorByInk = (ink: unknown): InlinePaletteEntry | undefined => {
  if (typeof ink !== "string") return undefined;
  const value = ink.toLowerCase();
  return INLINE_PALETTE.find(entry => entry.light === value || entry.dark === value);
};
