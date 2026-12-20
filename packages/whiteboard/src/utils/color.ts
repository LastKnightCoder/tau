/**
 * 白板颜色工具函数
 */

import { ArrowElement } from "../types";
import { getThemeColorById, DEFAULT_ARROW_COLOR_ID } from "../constants/theme-colors";

/**
 * 根据箭头元素和当前主题获取实际显示颜色
 * @param element 箭头元素
 * @param isDark 是否为深色模式
 * @returns 实际显示的颜色值
 */
export function getArrowDisplayColor(element: ArrowElement, isDark: boolean): string {
  if (element.stroke) return element.stroke;
  const themeColorId = element.themeColorId || DEFAULT_ARROW_COLOR_ID;
  const colorPair = getThemeColorById(themeColorId);

  if (colorPair) {
    return isDark ? colorPair.dark : colorPair.light;
  }

  return "var(--tau-ink-1)";
}
