import type {
  WhiteboardGeometry,
  WhiteboardElementSnapshot,
  WhiteboardModelCommand,
} from "@tau/collaboration";
import {
  getRectConnectPoint,
  frameHues,
  FRAME_DEFAULT_STYLES,
  geometryPalette,
  geometryHues,
  geometryFillModes,
} from "@tau/whiteboard/contracts";
import {
  agentElementPrefix,
  cylinderCapRadius,
  arrowTheme,
  boardFamily,
  textAlignments,
  readDrawingColor,
  bounded,
  choice,
  boardScale,
  arrowMarkers,
  endpointId,
  connectionLines,
  connectionSides,
  measuredText,
  readGeometry,
  type AgentLabelSize,
} from "../../../../shared/whiteboard-agent";

type Patch = Record<string, WhiteboardElementSnapshot["data"][string]>;

export function drawingStyle(
  type: string,
  op: Record<string, unknown>,
  node?: WhiteboardElementSnapshot
) {
  const patch: Patch = {};
  const frame = type === "frame",
    line = type === "arrow",
    shape = type === "geometry";
  if (!frame && !line && !shape && type !== "richtext") throw new Error("元素类型不支持绘图样式");
  if (shape && (!node || op.color !== undefined || op.fillMode !== undefined)) {
    const existing = node ? readDrawingColor(node) : undefined;
    const hue = choice(op.color ?? existing?.color ?? "gray", geometryHues, "color");
    const mode = choice(op.fillMode ?? existing?.fillMode ?? "soft", geometryFillModes, "fillMode");
    Object.assign(patch, geometryPalette[mode][geometryHues.indexOf(hue)], {
      fillOpacity: 1,
      strokeOpacity: 1,
    });
  }
  if (frame && (!node || op.color !== undefined)) {
    const hue = choice(op.color ?? "gray", frameHues, "画框色");
    const { borderColor, backgroundColor } = FRAME_DEFAULT_STYLES[frameHues.indexOf(hue)];
    Object.assign(patch, { borderColor, backgroundColor });
  }
  if (line && op.color !== undefined) patch.themeColorId = arrowTheme(op.color);
  if (shape && op.align !== undefined) {
    const previous = node?.data.text;
    patch.text = {
      ...(previous && typeof previous === "object" && !Array.isArray(previous)
        ? (previous as Patch)
        : {}),
      align: choice(op.align, textAlignments, "文字对齐"),
    };
  }
  if (op.fill !== undefined || op.stroke !== undefined || op.textStyle !== undefined)
    throw new Error("请使用预设 color、fontFamily、fontScale 和 format");
  if (op.color !== undefined && type === "richtext") throw new Error("字色请使用 format.color");
  if (op.strokeWidth !== undefined && (frame || shape || line))
    patch[frame ? "borderWidth" : line ? "lineWidth" : "strokeWidth"] = bounded(
      op.strokeWidth,
      0,
      32,
      "线宽"
    );
  if (op.dashed !== undefined && (frame || line)) {
    if (typeof op.dashed !== "boolean") throw new Error("dashed 需为布尔值");
    if (frame) patch.borderStyle = op.dashed ? "dashed" : "solid";
    else patch.dashed = op.dashed;
  }
  if (frame && op.cornerRadius !== undefined)
    patch.borderRadius = bounded(op.cornerRadius, 0, 2048, "圆角");
  if (shape) {
    const info = node?.data.extraInfo;
    const extra: Patch =
      info && typeof info === "object" && !Array.isArray(info)
        ? ({ ...record(info) } as Patch)
        : {};
    if (op.shape === "cylinder" && !node) extra.capRadius = cylinderCapRadius;
    if (op.cornerRadius !== undefined)
      extra.cornerRadius = bounded(op.cornerRadius, 0, 2048, "圆角");
    if (Object.keys(extra).length && (!node || op.cornerRadius !== undefined))
      patch.extraInfo = extra;
  }
  const scale = boardScale(op);
  const family = boardFamily(op.fontFamily);
  if (frame && (family || scale || op.format !== undefined))
    throw new Error("画框标题不支持富文本格式");
  if (scale !== undefined) patch.fontScale = scale;
  if (family) patch.fontFamily = family;
  if (
    op.labelPosition !== undefined ||
    op.labelOffset !== undefined ||
    op.labelOrientation !== undefined
  ) {
    if (!line) throw new Error("线标只能设置在连线上");
    if (op.labelPosition !== undefined)
      patch.labelPosition = bounded(op.labelPosition, 0, 1, "沿线位置");
    if (op.labelOffset !== undefined) {
      const { x, y } = record(op.labelOffset);
      patch.labelOffset = {
        x: bounded(x, -512, 512, "线标水平偏移"),
        y: bounded(y, -512, 512, "线标垂直偏移"),
      };
    }
  }
  if (line && (!node || op.labelOrientation !== undefined))
    patch.labelOrientation = choice(
      op.labelOrientation ?? "horizontal",
      ["horizontal", "along"] as const,
      "线标方向"
    );
  return patch;
}

export function fitLabel(
  geometry: WhiteboardGeometry,
  size?: AgentLabelSize,
  node?: WhiteboardElementSnapshot
) {
  const info = node?.data.extraInfo;
  if (
    !size ||
    (node &&
      !node.id.startsWith(agentElementPrefix) &&
      !(info && typeof info === "object" && "diagramTheme" in info))
  )
    return geometry;
  if (
    node &&
    (node.geometry.width !== size.previousWidth ||
      measuredText(node) !== size.previousText ||
      node.data.fontScale !== size.fontScale ||
      node.data.fontFamily !== size.fontFamily)
  )
    throw new Error("文字或宽度已变化，请重读 " + node.id);
  const { width, height } = readGeometry({ ...geometry, width: size.width, height: size.height });
  return {
    ...geometry,
    width: Math.max(width, geometry.width),
    height: Math.max(height, geometry.height),
  };
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("端点或坐标无效");
  return value as Record<string, unknown>;
}
function point(value: unknown) {
  const { x, y } = record(value);
  return { x: bounded(x, -1e9, 1e9, "x"), y: bounded(y, -1e9, 1e9, "y") };
}
function offset(value: unknown) {
  const { u, v } = record(value);
  return { u: bounded(u, 0, 1, "u"), v: bounded(v, 0, 1, "v") };
}
function waypoints(value: unknown) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 64) throw new Error("请指定不超过 64 个折点");
  return value.map(point);
}
export function connection(
  op: Record<string, unknown>,
  lookup: (id: unknown) => string,
  pos: (id: unknown) => WhiteboardGeometry,
  previous?: WhiteboardElementSnapshot
) {
  // 新线未指定边时，优先连接相向的两边，已绑定的线保留原来的选择。
  const facing = (start: boolean, box: WhiteboardGeometry) => {
    const other = start ? "to" : "from";
    const peer = op[other] !== undefined ? pos(op[other]) : undefined;
    const target = peer
      ? { x: peer.x + peer.width / 2, y: peer.y + peer.height / 2 }
      : op[other + "Point"] !== undefined
        ? point(op[other + "Point"])
        : undefined;
    if (!target) return start ? "right" : "left";
    const dx = target.x - box.x - box.width / 2,
      dy = target.y - box.y - box.height / 2;
    if (Math.abs(dy) > Math.abs(dx)) return dy > 0 ? "bottom" : "top";
    return dx < 0 ? "left" : "right";
  };
  const endpoint = (end: "from" | "to") => {
    const start = end === "from";
    const prior = previous ? record(start ? previous.data.source : previous.data.target) : {};
    const marker = choice(
      op[end + "Marker"] ?? prior.marker ?? (start ? "none" : "arrow"),
      arrowMarkers,
      "端点标记"
    );
    const absolute = op[end + "Point"],
      side = op[end + "Side"],
      custom = op[end + "Offset"];
    const id = op[end] ?? (absolute === undefined ? prior.bindId : undefined);
    if (id === undefined) {
      if (custom !== undefined || side !== undefined)
        throw new Error("自由端点不能指定连接边或偏移");
      const points = previous?.data.points;
      return {
        point: point(absolute ?? (Array.isArray(points) ? points.at(start ? 0 : -1) : undefined)),
        binding: { marker },
      };
    }
    if (absolute !== undefined) throw new Error("端点 ID 和绝对坐标二选一");
    const bindId = lookup(id),
      box = pos(id);
    if (custom !== undefined && side !== undefined)
      throw new Error("同一端只能用连接边或相对坐标之一");
    const pin =
      custom ?? (side === undefined && bindId === prior.bindId ? prior.customOffset : undefined);
    const customOffset = pin !== undefined ? offset(pin) : undefined;
    const connectId = customOffset
      ? "custom"
      : choice(
          side ??
            (prior.connectId === "custom" ? undefined : prior.connectId) ??
            facing(start, box),
          connectionSides,
          "连接边"
        );
    const bound = getRectConnectPoint(box, connectId, customOffset, box.rotation);
    if (!bound) throw new Error("无法计算连线端点");
    return {
      point: { ...bound },
      binding: { marker, bindId, connectId, ...(customOffset ? { customOffset } : {}) },
    };
  };
  const source = endpoint("from"),
    target = endpoint("to");
  if (endpointId(source.binding) && endpointId(source.binding) === endpointId(target.binding))
    throw new Error("连线两端必须不同");
  const bends = waypoints(
    op.waypoints ??
      (op.lineType === undefined || op.lineType === "orthogonal"
        ? previous?.data.waypoints
        : undefined)
  );
  const lineType = choice(
    op.lineType ?? (bends.length ? "orthogonal" : (previous?.data.lineType ?? "straight")),
    connectionLines,
    "线型"
  );
  if (bends.length && lineType !== "orthogonal") throw new Error("手动折点需要 orthogonal 线型");
  return {
    lineType,
    source: source.binding,
    target: target.binding,
    points: [source.point, target.point],
    ...(bends.length ? { waypoints: bends } : {}),
  };
}

export type BoardPoint = { x: number; y: number };

export function arrowBounds(points: readonly BoardPoint[]) {
  const xs = points.map(p => p.x),
    ys = points.map(p => p.y);
  const x = Math.min(...xs),
    y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y, rotation: 0 };
}

function movedEndpoint(point: BoardPoint, from: WhiteboardGeometry, to: WhiteboardGeometry) {
  const u = from.width ? (point.x - from.x) / from.width : 0.5;
  const v = from.height ? (point.y - from.y) / from.height : 0.5;
  return { x: to.x + u * to.width, y: to.y + v * to.height };
}

export function updateConnectedArrows(
  nodes: Map<string, WhiteboardElementSnapshot>,
  geometry: Map<string, WhiteboardGeometry>,
  commands: WhiteboardModelCommand[],
  reconnected: Set<string>
) {
  for (const arrow of nodes.values()) {
    if (arrow.type !== "arrow" || reconnected.has(arrow.id)) continue;
    const source = endpointId(arrow.data.source),
      target = endpointId(arrow.data.target);
    if (!(source && geometry.has(source)) && !(target && geometry.has(target))) continue;
    const values = arrow.data.points;
    if (!Array.isArray(values) || values.length < 2)
      throw new Error("关联箭头缺少端点 " + arrow.id);
    const points = values.map(p => {
      if (
        !p ||
        typeof p !== "object" ||
        !("x" in p) ||
        !("y" in p) ||
        typeof p.x !== "number" ||
        typeof p.y !== "number"
      )
        throw new Error("关联箭头坐标无效 " + arrow.id);
      return { x: p.x, y: p.y };
    });
    const original = [points[0], points[points.length - 1]];
    for (const [id, index] of [
      [source, 0],
      [target, points.length - 1],
    ] as const) {
      const from = id && nodes.get(id)?.geometry,
        to = id && geometry.get(id);
      if (from && to) {
        const end = record(index === 0 ? arrow.data.source : arrow.data.target);
        const pin = end.customOffset ? offset(end.customOffset) : undefined;
        points[index] =
          (typeof end.connectId === "string"
            ? getRectConnectPoint(to, end.connectId, pin, to.rotation)
            : null) ?? movedEndpoint(points[index], from, to);
      }
    }
    // 两个端点随容器同步平移时，路径上的手工折点也要平移。
    const dx = points[0].x - original[0].x,
      dy = points[0].y - original[0].y;
    const end = points[points.length - 1];
    const translate =
      (dx !== 0 || dy !== 0) && end.x - original[1].x === dx && end.y - original[1].y === dy;
    const bends = waypoints(arrow.data.waypoints).map(p =>
      translate ? point({ x: p.x + dx, y: p.y + dy }) : p
    );
    commands.push(
      {
        type: "set_data",
        id: arrow.id,
        patch: { points, ...(translate && bends.length ? { waypoints: bends } : {}) },
      },
      {
        type: "set_node",
        id: arrow.id,
        patch: { geometry: arrowBounds([...points, ...bends]) },
      }
    );
  }
}
