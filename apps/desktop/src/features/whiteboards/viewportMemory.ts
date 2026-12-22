import type { ViewportMemory, ViewportPosition } from "@tau/whiteboard";

function isPosition(value: unknown): value is ViewportPosition {
  if (!value || typeof value !== "object") return false;
  const { centerX, centerY, zoom } = value as Partial<ViewportPosition>;
  return (
    Number.isFinite(centerX) &&
    Number.isFinite(centerY) &&
    typeof zoom === "number" &&
    Number.isFinite(zoom) &&
    zoom > 0
  );
}

export function createViewportMemory(
  databaseName: string,
  documentId: string,
  pageId: string
): ViewportMemory {
  const key = "tau-whiteboard-viewport:" + JSON.stringify([databaseName, documentId, pageId]);
  return {
    read() {
      try {
        const raw = window.localStorage.getItem(key);
        if (raw === null) return;
        const value: unknown = JSON.parse(raw);
        if (isPosition(value)) return value;
        console.warn("白板视角数据无效，使用默认视角");
      } catch (error) {
        console.warn("读取白板视角失败", error);
      }
    },
    write(position) {
      if (!isPosition(position)) return;
      try {
        window.localStorage.setItem(key, JSON.stringify(position));
      } catch (error) {
        console.warn("保存白板视角失败", error);
      }
    },
  };
}
