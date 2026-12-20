export interface ColorOption {
  fill: string;
  stroke: string;
  color: string;
  theme?: "light" | "dark";
}

export const geometryHues = [
  "red",
  "orange",
  "yellow",
  "green",
  "blue",
  "purple",
  "pink",
  "gray",
] as const;
export const geometryFillModes = ["soft", "solid", "outline"] as const;
export type StyleMode = (typeof geometryFillModes)[number];

const swatches: Record<(typeof geometryHues)[number], [string, string]> = {
  red: ["#FFD0CE", "#FF6A63"],
  orange: ["#FFCDAC", "#FB6C0C"],
  yellow: ["#FFE8BF", "#FFA02C"],
  green: ["#D6F2E9", "#24B079"],
  blue: ["#B8D9FF", "#3F71FB"],
  purple: ["#E8E4FF", "#A67FFF"],
  pink: ["#FFE6F2", "#F0569B"],
  gray: ["#F2F2F2", "#808080"],
};

export const geometryPalette: Record<StyleMode, ColorOption[]> = {
  soft: geometryHues.map(hue => ({
    fill: swatches[hue][0],
    stroke: swatches[hue][1],
    color: "#000",
    theme: "light",
  })),
  solid: geometryHues.map(hue => ({
    fill: swatches[hue][1],
    stroke: "transparent",
    color: "#fff",
    theme: "dark",
  })),
  outline: geometryHues.map(hue => ({
    fill: "transparent",
    stroke: swatches[hue][1],
    color: "currentColor",
  })),
};

// 文档以填充和描边的组合保存图形色板，使用同一规则识别旧文档和本地偏好。
const presets = geometryFillModes.flatMap(fillMode =>
  geometryPalette[fillMode].map((option, index) => ({
    fillMode,
    color: geometryHues[index],
    option,
  }))
);

export function findGeometryPreset(fill: unknown, stroke: unknown) {
  return presets.find(({ option }) => option.fill === fill && option.stroke === stroke);
}
