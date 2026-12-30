// 白板元素还包含四周留白和画面下方的常驻控制栏，等比缩放只作用于画面。
const padding = 16;
const controlsHeight = 48;
export const videoInsets = { width: padding * 2, height: padding * 2 + controlsHeight };

export function videoHeightForWidth(width: number, naturalWidth?: number, naturalHeight?: number) {
  const ratio =
    naturalWidth && naturalHeight && naturalWidth > 0 && naturalHeight > 0
      ? naturalWidth / naturalHeight
      : 16 / 9;
  return Math.max(1, width - videoInsets.width) / ratio + videoInsets.height;
}

export function videoSize(info: { width: number; height: number } | null, maxWidth = 720) {
  const valid = info && info.width > 0 && info.height > 0;
  const naturalWidth = valid ? info.width : 640;
  const naturalHeight = valid ? info.height : 360;
  const width = Math.min(naturalWidth, maxWidth);
  return {
    naturalWidth,
    naturalHeight,
    width,
    height: videoHeightForWidth(width, naturalWidth, naturalHeight),
  };
}

// 旧白板的外框可能没有预留底栏，在线来源也可能在播放时才知道比例。
export function fitVideoPlayer(width: number, height: number, ratio: number) {
  const availableWidth = Math.max(1, width - videoInsets.width);
  const availableHeight = Math.max(1, height - videoInsets.height);
  const pictureWidth = Math.min(availableWidth, availableHeight * ratio);
  return { width: pictureWidth, height: pictureWidth / ratio + controlsHeight };
}
