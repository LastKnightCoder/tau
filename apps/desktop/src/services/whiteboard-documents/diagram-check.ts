import type {
  WhiteboardElementSnapshot as Element,
  WhiteboardGeometry as Box,
} from "@tau/collaboration";
import { TEXT_BOX } from "@tau/whiteboard/contracts";
import { endpointId, pageElements, simpleLabel } from "../../../shared/whiteboard-agent";

type Point = { x: number; y: number };
function point(value: unknown): value is Point {
  return (
    !!value &&
    typeof value === "object" &&
    "x" in value &&
    "y" in value &&
    typeof value.x === "number" &&
    typeof value.y === "number"
  );
}

// 以线段参数裁剪到框内，贴边或只擦过角点不算穿过。
function intersects(a: Point, b: Point, box: Box) {
  let enter = 0,
    leave = 1;
  for (const axis of ["x", "y"] as const) {
    const delta = b[axis] - a[axis];
    const low = box[axis] + 1,
      high = box[axis] + (axis === "x" ? box.width : box.height) - 1;
    if (low >= high) return false;
    if (delta === 0) {
      if (a[axis] <= low || a[axis] >= high) return false;
    } else {
      const first = (low - a[axis]) / delta,
        second = (high - a[axis]) / delta;
      enter = Math.max(enter, Math.min(first, second));
      leave = Math.min(leave, Math.max(first, second));
    }
  }
  return enter < leave;
}

function contentBox(node: Element) {
  const box = node.geometry;
  if (
    node.type !== "richtext" ||
    node.entity ||
    (node.data.variant && node.data.variant !== "none")
  )
    return box;
  return {
    ...box,
    x: box.x + TEXT_BOX.paddingX,
    y: box.y + TEXT_BOX.paddingY,
    width: Math.max(0, box.width - 2 * TEXT_BOX.paddingX),
    height: Math.max(0, box.height - 2 * TEXT_BOX.paddingY),
  };
}

/** 只诊断本次写入涉及的对象，避免把同页其他图的历史问题交给模型。 */
export function diagramCheck(children: readonly Element[], affected: ReadonlySet<string>) {
  const selected = new Set(affected);
  const nodes = pageElements(children);
  const owners = nodes.filter(n => n.type === "frame");
  const roots = children.filter(
    node => node.type === "frame" && pageElements([node]).some(n => selected.has(n.id))
  );
  for (const member of pageElements(roots)) selected.add(member.id);
  const boxes = nodes
    .filter(n => n.type === "geometry" || n.type === "richtext")
    .map(n => ({
      id: n.id,
      geometry: contentBox(n),
      decoration: n.type === "geometry" && simpleLabel(n) === "",
      plainText: n.type === "richtext" && !n.entity,
    }));
  const warnings: { issue: string; ids: string[] }[] = [];
  const spacing: typeof warnings = [];
  const add = (issue: string, ...ids: string[]) => {
    if (warnings.length < 12) warnings.push({ issue, ids });
  };
  const seen = new Set<string>();
  for (const a of boxes) {
    if (!selected.has(a.id)) continue;
    seen.add(a.id);
    const aBox = a.geometry;
    for (const b of boxes) {
      if (seen.has(b.id)) continue;
      const box = b.geometry;
      const dx = Math.min(aBox.x + aBox.width, box.x + box.width) - Math.max(aBox.x, box.x);
      const dy = Math.min(aBox.y + aBox.height, box.y + box.height) - Math.max(aBox.y, box.y);
      // 完全包住子项的无字底框是分区，边缘压住文字时仍应提示。
      if (
        (a.decoration &&
          dx === box.width &&
          dy === box.height &&
          (aBox.width > dx || aBox.height > dy)) ||
        (b.decoration &&
          dx === aBox.width &&
          dy === aBox.height &&
          (box.width > dx || box.height > dy))
      )
        continue;
      if (dx > 1 && dy > 1) add("框或文字重叠", a.id, b.id);
      else if (spacing.length < 12 && ((dx > 1 && dy > -8) || (dy > 1 && dx > -8)))
        spacing.push({ issue: "间距不足", ids: [a.id, b.id] });
      if (warnings.length >= 12) break;
    }
  }
  for (const parent of owners) {
    if (!selected.has(parent.id)) continue;
    const { x, y, width, height } = parent.geometry;
    for (const child of parent.children) {
      const b = child.geometry;
      if (b.x < x || b.y < y || b.x + b.width > x + width || b.y + b.height > y + height)
        add("成员超出画框", parent.id, child.id);
    }
  }
  const pairs = new Map<string, string>();
  for (const edge of nodes) {
    if (edge.type !== "arrow") continue;
    const from = endpointId(edge.data.source),
      to = endpointId(edge.data.target);
    if (!selected.has(edge.id) && !(from && selected.has(from)) && !(to && selected.has(to)))
      continue;
    selected.add(edge.id);
    const key = JSON.stringify([
      edge.data.source,
      edge.data.target,
      edge.data.points,
      edge.data.waypoints,
    ]);
    const previous = pairs.get(key);
    if (previous) add("重复连线", previous, edge.id);
    pairs.set(key, edge.id);
    if (!Array.isArray(edge.data.points) || edge.data.lineType === "curve" || edge.data.midPoint)
      continue;
    const path = (
      Array.isArray(edge.data.waypoints) && edge.data.waypoints.length
        ? [edge.data.points[0], ...edge.data.waypoints, edge.data.points.at(-1)]
        : edge.data.points
    ).filter(point);
    for (const box of boxes) {
      const bound = box.id === from || box.id === to;
      // 无文字的节点常用作分支圆点或加号，线段与它们相交不代表遮挡文字。
      if (!bound && box.decoration) continue;
      if (box.plainText && !bound) {
        const { x, y, width, height } = box.geometry;
        const inside = (p: Point) => p.x >= x && p.y >= y && p.x <= x + width && p.y <= y + height;
        if (path.length && (inside(path[0]) || inside(path[path.length - 1]))) continue;
      }
      if (
        path.some((p, i) => {
          if (i === 0) return false;
          const prev = path[i - 1];
          // 自动正交线的折点由渲染器确定，不把端点间的斜向弦当成实际路径。
          if (edge.data.lineType === "orthogonal" && p.x !== prev.x && p.y !== prev.y) return false;
          if (bound && edge.data.lineType !== "straight") return false;
          return intersects(prev, p, box.geometry);
        })
      )
        add("连线穿过内容", edge.id, box.id);
      if (warnings.length >= 12) break;
    }
  }
  return {
    bounds: nodes.filter(n => selected.has(n.id)),
    warnings:
      warnings.length || spacing.length ? [...warnings, ...spacing].slice(0, 12) : undefined,
  };
}
