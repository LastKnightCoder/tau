export interface ViewPort {
  minX: number;
  minY: number;
  width: number;
  height: number;
  zoom: number;
  [key: string]: unknown;
}

export interface ViewportPosition {
  centerX: number;
  centerY: number;
  zoom: number;
}

/** 宿主按页提供稳定实例，切换实例时恢复该页视角。 */
export interface ViewportMemory {
  /** 转屏或分屏时保持原画布中心，默认沿用左上角。 */
  resizeAnchor?: "center" | "top-left";
  read(): ViewportPosition | undefined;
  write(position: ViewportPosition): void;
}
