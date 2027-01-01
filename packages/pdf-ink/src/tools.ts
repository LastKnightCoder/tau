import type { InkTool } from "@tau/ink";
import type { PdfTools, Pen } from "./engine";

export const colors = {
  black: "#1f1f1f",
  blue: "#3b82f6",
  red: "#ef4444",
  green: "#10b981",
  amber: "#f59e0b",
  purple: "#9333ea",
  pink: "#db2777",
};
const nightColors = new Map([
  [colors.black, "#f5f5f5"],
  [colors.blue, "#60a5fa"],
  [colors.red, "#f87171"],
  [colors.green, "#34d399"],
  [colors.amber, "#fbbf24"],
  [colors.purple, "#a855f7"],
  [colors.pink, "#ec4899"],
]);

/** 夜间纸色只影响显示，落库和导出始终使用原色。 */
export function pageColor(color: string, night: boolean) {
  return night ? (nightColors.get(color.toLowerCase()) ?? color) : color;
}
export const pens: InkTool[] = ["pen", "mono", "high"];
export const measures = {
  pen: [1.8, 3.2, 5.2, 8.5],
  mono: [1.3, 2.2, 4, 7],
  high: [12, 20, 28, 36],
  erase: [8, 16, 20, 32, 48, 64],
  whole: [8, 16, 20, 32, 48, 64],
};

const defaults: PdfTools = {
  tool: "pen",
  pens: {
    pen: { color: colors.black, width: 3.2, opacity: 1 },
    mono: { color: colors.blue, width: 2.2, opacity: 0.95 },
    high: { color: colors.amber, width: 20, opacity: 0.34 },
  },
  extra: [
    { tool: "pen", color: colors.black, width: 1.8, opacity: 1 },
    { tool: "pen", color: colors.red, width: 3.2, opacity: 1 },
  ],
  holdToShape: true,
  diameter: 20,
  finger: false,
};
const key = "pdf-ink-tools";
export function activePen(tools: PdfTools, tool: InkTool): Pen {
  return tools.slot ? tools.extra[tools.slot - 4] : tools.pens[tool];
}

function validPen(pen: Pen, tool: InkTool) {
  return (
    pen &&
    Object.values(colors).includes(pen.color) &&
    measures[tool].includes(pen.width) &&
    pen.opacity === defaults.pens[tool].opacity
  );
}

export function readTools(): PdfTools {
  try {
    const value: PdfTools = JSON.parse(localStorage.getItem(key) ?? "null");
    if (value && typeof value.finger === "boolean" && measures.erase.includes(value.diameter)) {
      const base = { ...defaults.pens };
      for (const tool of pens) {
        const pen = value.pens?.[tool];
        if (validPen(pen, tool)) base[tool] = pen;
      }
      const custom = (i: 0 | 1) => {
        const pen = value.extra?.[i];
        return pen && pens.includes(pen.tool) && validPen(pen, pen.tool) ? pen : defaults.extra[i];
      };
      const extra: PdfTools["extra"] = [custom(0), custom(1)];
      const slot = value.slot === 4 || value.slot === 5 ? value.slot : undefined;
      return {
        ...value,
        pens: base,
        extra,
        slot,
        holdToShape: value.holdToShape !== false,
        tool: slot ? extra[slot - 4].tool : (pens.find(t => t === value.tool) ?? "pen"),
      };
    }
  } catch {
    // 本机偏好不可用时仍可书写。
  }
  return defaults;
}

export function rememberTools(value: PdfTools) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // 临时窗口只在本次阅读期间保留工具。
  }
}
