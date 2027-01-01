import { WHITEBOARD_EDITING_STYLE_KEYS } from "@tau/collaboration";
import type { ElementBounds } from "../types";
import { tiltedBounds } from "../utils/tilt";

function extend(area: ElementBounds, bounds: ElementBounds) {
  area.minX = Math.min(area.minX, bounds.minX);
  area.minY = Math.min(area.minY, bounds.minY);
  area.maxX = Math.max(area.maxX, bounds.maxX);
  area.maxY = Math.max(area.maxY, bounds.maxY);
}

// 密集区域合并成至多 3 列 4 行的示意，保留最外沿。列表负载按块计，不按笔计。
function regions(boxes: ElementBounds[]) {
  if (boxes.length <= 12) return boxes;
  const area = { ...boxes[0] };
  for (const box of boxes) extend(area, box);
  const width = area.maxX - area.minX;
  const height = area.maxY - area.minY;
  const cells = new Map<number, ElementBounds>();
  for (const box of boxes) {
    const column = Math.floor((((box.minX + box.maxX) / 2 - area.minX) / width) * 3);
    const row = Math.floor((((box.minY + box.maxY) / 2 - area.minY) / height) * 4);
    const key = row * 3 + column;
    const cell = cells.get(key);
    if (cell) extend(cell, box);
    else cells.set(key, box);
  }
  return [...cells.values()];
}

// 列表按笔的当前外框画位置示意。块坐标只用于预热，既不随移动更新，也不包含越界长笔。
export function summarizeInkBlock(data: Readonly<Record<string, unknown>>) {
  const removed = new Set<string>();
  const strokes: string[] = [];
  for (const field of Object.keys(data)) {
    if (field.startsWith("s/")) strokes.push(field.slice(2));
    else if (field.startsWith("e/") && data[field] === "1") {
      const at = field.indexOf("/remove-", 2);
      if (at > 2) removed.add(field.slice(2, at));
    }
  }

  const boxes: ElementBounds[] = [];
  let strokeCount = 0;
  for (const key of strokes) {
    if (removed.has(key)) continue;
    strokeCount++;
    if (data["e/" + key + "/style-" + WHITEBOARD_EDITING_STYLE_KEYS.hidden] === "true") continue;
    const edit = data["e/" + key + "/geometry"];
    const raw = edit ?? data["s/" + key];
    if (typeof raw !== "string") continue;
    try {
      const value = JSON.parse(raw);
      if (edit === undefined && (!Array.isArray(value) || value.length !== 9)) continue;
      const { x, y, width, height, rotation } =
        edit === undefined
          ? { x: value[1], y: value[2], width: value[3], height: value[4], rotation: 0 }
          : value;
      if (![x, y, width, height, rotation].every(Number.isFinite) || width <= 0 || height <= 0)
        continue;
      const { minX, minY, maxX, maxY } = rotation
        ? tiltedBounds({ x, y, width, height }, rotation)
        : { minX: x, minY: y, maxX: x + width, maxY: y + height };
      if (Number.isFinite(minX + minY + maxX + maxY) && maxX > minX && maxY > minY)
        boxes.push({ minX, minY, maxX, maxY });
    } catch {
      // 损坏的索引不能阻止打开列表。完整性校验留给文档读取。
    }
  }
  const inkBounds = regions(boxes).flatMap(({ minX, minY, maxX, maxY }) => [
    Math.floor(minX),
    Math.floor(minY),
    Math.ceil(maxX),
    Math.ceil(maxY),
  ]);
  return inkBounds.length ? { strokeCount, inkBounds } : { strokeCount };
}
