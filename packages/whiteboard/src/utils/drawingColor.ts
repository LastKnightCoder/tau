import {
  findGeometryPreset,
  geometryHues,
  type StyleMode,
  type ColorOption,
} from "../constants/geometry-palette";
import { FRAME_DEFAULT_STYLES, frameHues } from "../types/frame";
import { branchVisual, type MindNodeVisual } from "./MindThemeUtil";

const hueAngles = {
  red: 25,
  orange: 55,
  yellow: 95,
  green: 155,
  blue: 255,
  purple: 300,
  pink: 345,
  gray: 260,
};
type Hue = (typeof geometryHues)[number];
const visuals = new Map<string, MindNodeVisual>();
function visual(hue: Hue, style: StyleMode, dark: boolean) {
  const key = hue + style + dark;
  let result = visuals.get(key);
  if (!result) {
    result = branchVisual(
      { h: hueAngles[hue], c: hue === "gray" ? 0.012 : 0.14 },
      2,
      style,
      dark ? "dark" : "light"
    );
    visuals.set(key, result);
  }
  return result;
}
export function geometryPaint<T extends Partial<ColorOption>>(
  el: T,
  dark: boolean
): T | ColorOption {
  const preset = findGeometryPreset(el.fill, el.stroke);
  if (!preset) return el;
  const v = visual(preset.color, preset.fillMode, dark);
  return { fill: v.background, stroke: v.borderColor, color: v.textColor, theme: v.editorTheme };
}
export function framePaint(el: { backgroundColor: string; borderColor: string }, dark: boolean) {
  const index = FRAME_DEFAULT_STYLES.findIndex(
    c => c.backgroundColor === el.backgroundColor && c.borderColor === el.borderColor
  );
  if (index < 0) return { backgroundColor: el.backgroundColor, borderColor: el.borderColor };
  const v = visual(frameHues[index], "soft", dark);
  return { backgroundColor: v.lineColor + "1a", borderColor: v.accent, titleColor: v.accentText };
}
