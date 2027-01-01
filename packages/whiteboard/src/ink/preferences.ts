import type { InkTool } from "@tau/ink";
import { THEME_COLORS, getThemeColorById } from "../constants/theme-colors";

export type Mode = InkTool | "eraser" | "lasso";
export type Pen = { color: string; width: number; opacity: number; response: number };
export type CustomPen = Pen & { tool: InkTool };
export type Preferences = {
  pens: Record<InkTool, Pen>;
  extra: [CustomPen, CustomPen];
  slot?: 4 | 5;
  holdToShape: boolean;
  last: InkTool;
  whole: boolean;
  diameter: number;
  autoReturn: boolean;
  finger: boolean;
  left: boolean;
};
export const maxEraserDiameter = 80;
export const penTools: InkTool[] = ["pen", "mono", "high"];
export const widths = (tool: InkTool) =>
  tool === "high" ? [12, 20, 28, 36] : [1.8, 3.2, 5.2, 8.5];
export const quickColors = (tool: InkTool) =>
  tool === "high"
    ? ["warning", "success", "primary", "error"]
    : ["neutral", "primary", "error", "success"];
const defaults: Preferences = {
  pens: {
    pen: { color: "neutral", width: 3.2, opacity: 1, response: 0.95 },
    mono: { color: "primary", width: 2.2, opacity: 0.95, response: 0 },
    high: { color: "warning", width: 20, opacity: 0.34, response: 0 },
  },
  extra: [
    { tool: "pen", color: "neutral", width: 1.8, opacity: 1, response: 0.95 },
    { tool: "pen", color: "error", width: 3.2, opacity: 1, response: 0.95 },
  ],
  holdToShape: true,
  last: "pen",
  whole: false,
  diameter: 20,
  autoReturn: false,
  finger: false,
  left: false,
};
const key = "whiteboard-ink-tools";
export function activePen(prefs: Preferences): Pen {
  return prefs.slot ? prefs.extra[prefs.slot - 4] : prefs.pens[prefs.last];
}

function validPen(p: Pen) {
  return (
    p &&
    THEME_COLORS.some(c => c.id === p.color) &&
    [p.width, p.opacity, p.response].every(Number.isFinite) &&
    p.width > 0 &&
    p.width <= 64 &&
    p.opacity > 0 &&
    p.opacity <= 1 &&
    p.response >= 0 &&
    p.response <= 1
  );
}

export function readPreferences(finger = false): Preferences {
  try {
    const value: Preferences = JSON.parse(localStorage.getItem(key) ?? "null");
    if (
      value &&
      penTools.includes(value.last) &&
      typeof value.diameter === "number" &&
      value.diameter >= 4 &&
      value.diameter <= maxEraserDiameter &&
      [value.whole, value.autoReturn, value.finger, value.left].every(v => typeof v === "boolean")
    ) {
      const base = { ...defaults.pens };
      for (const tool of penTools) {
        const pen = value.pens?.[tool];
        if (validPen(pen)) base[tool] = pen;
      }
      const custom = (i: 0 | 1) => {
        const pen = value.extra?.[i];
        return pen && penTools.includes(pen.tool) && validPen(pen) ? pen : defaults.extra[i];
      };
      const extra: Preferences["extra"] = [custom(0), custom(1)];
      const slot = value.slot === 4 || value.slot === 5 ? value.slot : undefined;
      return {
        ...value,
        pens: base,
        extra,
        slot,
        last: slot ? extra[slot - 4].tool : value.last,
        holdToShape: value.holdToShape !== false,
      };
    }
  } catch {
    /* 本机偏好损坏不阻止打开白板 */
  }
  return finger ? { ...defaults, finger } : defaults;
}
export function remember(value: Preferences) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* 存储受限时仍保留当前视图的偏好 */
  }
}

export function colorOf(id: string, dark: boolean) {
  const color = getThemeColorById(id);
  return color ? (dark ? color.dark : color.light) : "currentColor";
}
