import type { ElementBounds } from "../types/board";

export const alignmentKinds = ["left", "hcenter", "right", "top", "vcenter", "bottom"] as const;
export type AlignKind = (typeof alignmentKinds)[number];

export function alignmentOffsets(boxes: readonly ElementBounds[], kind: AlignKind) {
  const minX = Math.min(...boxes.map(box => box.minX)),
    maxX = Math.max(...boxes.map(box => box.maxX)),
    minY = Math.min(...boxes.map(box => box.minY)),
    maxY = Math.max(...boxes.map(box => box.maxY));
  return boxes.map(box => {
    const dx =
      kind === "left"
        ? minX - box.minX
        : kind === "right"
          ? maxX - box.maxX
          : kind === "hcenter"
            ? (minX + maxX) / 2 - (box.minX + box.maxX) / 2
            : 0;
    const dy =
      kind === "top"
        ? minY - box.minY
        : kind === "bottom"
          ? maxY - box.maxY
          : kind === "vcenter"
            ? (minY + maxY) / 2 - (box.minY + box.maxY) / 2
            : 0;
    return { dx, dy };
  });
}

export function distributionOffsets(
  boxes: readonly ElementBounds[],
  axis: "horizontal" | "vertical"
) {
  const horizontal = axis === "horizontal";
  const offsets = boxes.map(() => ({ dx: 0, dy: 0 }));
  if (boxes.length < 3) return offsets;
  const sorted = boxes
    .map((box, index) => ({
      index,
      start: horizontal ? box.minX : box.minY,
      end: horizontal ? box.maxX : box.maxY,
    }))
    .sort((a, b) => a.start - b.start || a.index - b.index);
  const totalSize = sorted.reduce((sum, item) => sum + (item.end - item.start), 0);
  const gap = (sorted[sorted.length - 1].end - sorted[0].start - totalSize) / (sorted.length - 1);
  let cursor = sorted[0].end;
  for (const item of sorted.slice(1, -1)) {
    const delta = cursor + gap - item.start;
    cursor = item.end + delta;
    if (Math.abs(delta) > 1e-6)
      offsets[item.index] = { dx: horizontal ? delta : 0, dy: horizontal ? 0 : delta };
  }
  return offsets;
}
