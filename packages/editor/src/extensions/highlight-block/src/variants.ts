export const HIGHLIGHT_COLORS = [
  { value: "red", hex: "#ef4444" },
  { value: "orange", hex: "#f97316" },
  { value: "yellow", hex: "#eab308" },
  { value: "green", hex: "#22c55e" },
  { value: "blue", hex: "#3b82f6" },
  { value: "purple", hex: "#a855f7" },
] as const;

export type Color = (typeof HIGHLIGHT_COLORS)[number]["value"];
