export const contourMode = 9;
export const boundedMode = 10;
export const preciseMode = 11;
export const detailedMode = 12;
export const fineWritingMode = 13;
export const turnFollowMode = 14;
export const usesContour = (mode, tool) =>
  tool === "pen" && mode >= contourMode && mode <= turnFollowMode;
export const checkShortLine = (mode, tool) =>
  tool === "mono" || (tool === "pen" && (mode === 2 || usesContour(mode, tool)));

// 仅供新笔选择。存量笔迹始终使用宿主保存的参数。
export function naturalBrush(width, response = 0.95) {
  return { mode: turnFollowMode, curve: 3, width, response, beta: 0.2 };
}

// 只用于明确无压的自然笔。记录采样时的视口倍率，缩放或重开时沿用落笔笔速。
export function motionBrush(width, response = 0.95, motionScale = 1) {
  if (!Number.isFinite(motionScale) || motionScale <= 0) throw Error("无效的书写倍率");
  return { ...naturalBrush(width, response), motionScale };
}

export const highlighterOpacity = 0.43;
export function brushForTool(brush, tool, scale = 1) {
  return {
    ...brush,
    width: brush.width * scale * (tool === "high" ? 3.5 : 1),
    response: tool === "pen" ? brush.response : 0,
    curve: brush.curve ?? 1,
  };
}
