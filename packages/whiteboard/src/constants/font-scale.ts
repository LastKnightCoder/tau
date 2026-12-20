export const FONT_SCALE_PRESETS = [
  { key: "sm", scale: 0.75, percent: 75 },
  { key: "md", scale: 1, percent: 100 },
  { key: "lg", scale: 1.35, percent: 135 },
  { key: "xl", scale: 2, percent: 200 },
] as const;

export type FontScalePresetKey = (typeof FONT_SCALE_PRESETS)[number]["key"];
