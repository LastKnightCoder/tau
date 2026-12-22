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
  read(): ViewportPosition | undefined;
  write(position: ViewportPosition): void;
}
