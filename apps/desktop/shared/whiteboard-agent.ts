import type {
  ContentNode,
  WhiteboardElementSnapshot,
  WhiteboardGeometry,
} from "@tau/collaboration";

import {
  FONT_SCALE_PRESETS,
  boardFonts,
  THEME_COLORS,
  findGeometryPreset,
  DEFAULT_ARROW_COLOR_ID,
  frameHues,
  FRAME_DEFAULT_STYLES,
  leafFormat,
  textRuns,
} from "@tau/whiteboard/contracts";

export const textLevels = ["caption", "body", "heading", "title"] as const;

export function textScale(level: unknown) {
  if (level === undefined) return undefined;
  const index = textLevels.findIndex(value => value === level);
  if (index < 0) throw new Error("文字层级无效");
  return FONT_SCALE_PRESETS[index].scale;
}

export const connectionSides = ["left", "right", "top", "bottom"] as const;
export const connectionLines = ["straight", "orthogonal", "curve"] as const;
export const cylinderCapRadius = 12;
export const agentElementPrefix = "agent-";
export interface AgentLabelSize {
  width: number;
  height: number;
  previousWidth?: number;
  previousText?: string;
  fontScale?: number;
  fontFamily?: string;
}

export interface AgentBoardRequest {
  owner: string;
  requestId: string;
  pageId: string;
  operations: Record<string, unknown>[];
  beforeRevision?: number;
  /** 画布实测值仅用于首次提交，不改变原始请求的重试身份。 */
  labelSizes?: Record<number, AgentLabelSize>;
  domain?: "mindmap";
  preconditions?: import("./whiteboard-mindmap").MindPrecondition[];
}

export function pageElements(
  children: readonly WhiteboardElementSnapshot[]
): WhiteboardElementSnapshot[] {
  return children.flatMap(node => [node, ...pageElements(node.children)]);
}

export function labelLeaves(node: WhiteboardElementSnapshot) {
  if (node.entity || !Array.isArray(node.body) || node.body.length !== 1) return;
  const paragraph: ContentNode = node.body[0];
  if (
    paragraph.type !== "paragraph" ||
    !paragraph.children?.every(leaf => typeof leaf.text === "string")
  )
    return;
  return paragraph.children;
}
export function measuredText(node: WhiteboardElementSnapshot) {
  return labelLeaves(node)
    ?.map(leaf => leaf.text)
    .join("");
}

export function simpleLabel(node: WhiteboardElementSnapshot) {
  if (node.type === "frame" || node.type === "column")
    return typeof node.data.title === "string" ? node.data.title : "";
  const leaves = labelLeaves(node);
  return leaves?.length === 1 ? leaves[0].text : undefined;
}

export function endpointId(value: unknown): string | undefined {
  return value && typeof value === "object" && "bindId" in value && typeof value.bindId === "string"
    ? value.bindId
    : undefined;
}

export const coordKeys = ["x", "y", "width", "height", "rotation"] as const;
export function readGeometry(value: unknown): WhiteboardGeometry {
  if (!value || typeof value !== "object") throw new Error("缺少元素几何信息");
  function coordinate(record: object, key: keyof WhiteboardGeometry): number {
    const n: unknown = Reflect.get(record, key);
    if (typeof n !== "number" || !Number.isFinite(n) || Math.abs(n) > 1e9)
      throw new Error("无效的元素几何信息");
    return n;
  }
  const x = coordinate(value, "x"),
    y = coordinate(value, "y"),
    width = coordinate(value, "width"),
    height = coordinate(value, "height"),
    rotation = "rotation" in value ? coordinate(value, "rotation") : 0;
  if (width < 0 || height < 0) throw new Error("元素尺寸无效");
  return { x, y, width, height, rotation };
}

type DrawingOperation = Record<string, unknown>;

export function updatedGeometry(node: WhiteboardElementSnapshot, patch: unknown) {
  if (patch === undefined) return node.geometry;
  if (!patch || typeof patch !== "object" || Array.isArray(patch))
    throw new Error("无效的位置或尺寸");
  return readGeometry({ ...node.geometry, ...patch });
}

function mergeFields(into: DrawingOperation, op: DrawingOperation) {
  for (const [field, value] of Object.entries(op)) {
    const previous = into[field];
    if (previous === undefined) {
      into[field] = value;
    } else if (previous !== value) {
      if (
        ["geometry", "format"].includes(field) &&
        previous &&
        value &&
        typeof previous === "object" &&
        typeof value === "object" &&
        !Array.isArray(previous) &&
        !Array.isArray(value)
      ) {
        const merged = { ...previous };
        mergeFields(merged, { ...value });
        into[field] = merged;
      } else if (JSON.stringify(previous) !== JSON.stringify(value))
        throw new Error("同一元素的 " + field + " 有不同取值，请只提交最终值");
    }
  }
}

// 测量和主进程提交必须使用同一组最终字段，校验仍针对批次开始时的快照。
export function drawingOperations(operations: DrawingOperation[], beforeRevision?: number) {
  const result: DrawingOperation[] = [];
  const changes = new Map<string, DrawingOperation>();
  for (const op of operations) {
    if (typeof op.id !== "string") throw new Error("缺少白板元素 ID");
    if (["shape", "frame", "text", "connect"].includes(String(op.kind))) {
      result.push(op);
      continue;
    }
    if (
      !["update", "move", "label", "style", "reconnect", "layer", "delete"].includes(
        String(op.kind)
      )
    )
      throw new Error("未知白板操作");
    if (
      beforeRevision !== undefined &&
      op.beforeRevision !== undefined &&
      beforeRevision !== op.beforeRevision
    )
      throw new Error("批次与元素的修订号不一致");
    const revision = op.beforeRevision ?? beforeRevision;
    if (revision === undefined) {
      const fields =
        op.kind === "move"
          ? ["before", "geometry"]
          : op.kind === "label"
            ? ["beforeText", "text"]
            : [];
      if (
        !fields.length ||
        fields.some(k => op[k] === undefined) ||
        Object.keys(op).some(k => k !== "id" && k !== "kind" && !fields.includes(k))
      )
        throw new Error(
          "修改或删除请在批次提供 beforeRevision，取最近一次读取或写入返回的 revision"
        );
    }
    const existing = changes.get(op.id);
    const next = { ...op, kind: op.kind === "delete" ? "delete" : "update" };
    if (!existing) {
      changes.set(op.id, next);
      result.push(next);
    } else {
      if (existing.kind === "delete" || next.kind === "delete")
        throw new Error("删除的元素不能在同一批次重复操作");
      mergeFields(existing, next);
    }
  }
  return result;
}

export interface BoardAgentActivity {
  owner: string;
  name: string;
  presence: import("@tau/collaboration").WhiteboardPresence;
}
export interface BoardAgentPeers {
  sequence: number;
  peers: readonly import("@tau/collaboration").WhiteboardPeer[];
}

export const arrowMarkers = [
  "none",
  "arrow",
  "open-arrow",
  "closed-arrow",
  "circle",
  "diamond",
] as const;
export const textAlignments = ["left", "center", "right"] as const;
export function bounded(value: unknown, min: number, max: number, field: string) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max)
    throw new Error(field + " 超出范围 " + min + "–" + max);
  return value;
}
export function choice<T extends string>(value: unknown, values: readonly T[], field: string) {
  const result = values.find(entry => entry === value);
  if (!result) throw new Error(field + " 必须为 " + values.join("、") + " 之一");
  return result;
}
export function boardFamily(value: unknown) {
  return value === undefined ? undefined : choice(value, boardFonts, "字体");
}
export function boardScale(op: Record<string, unknown>) {
  if (op.fontScale === undefined) return textScale(op.textLevel);
  if (op.textLevel !== undefined) throw new Error("fontScale 和 textLevel 二选一");
  return Math.round(bounded(op.fontScale, 0.6, 4, "字号缩放") * 100) / 100;
}
const arrowHues: Record<string, string> = {
  primary: "blue",
  warning: "yellow",
  error: "red",
  success: "green",
};
export const arrowColors = THEME_COLORS.map(item => arrowHues[item.id] ?? item.id);
export function arrowTheme(color: unknown) {
  const hue = choice(color, arrowColors, "连线色");
  return THEME_COLORS[arrowColors.indexOf(hue)].id;
}
export function readDrawingColor(node: WhiteboardElementSnapshot) {
  const { data } = node;
  if (node.type === "frame") {
    const index = FRAME_DEFAULT_STYLES.findIndex(
      s => s.borderColor === data.borderColor && s.backgroundColor === data.backgroundColor
    );
    return { color: frameHues[index] };
  }
  if (node.type === "arrow")
    return {
      color: data.stroke
        ? undefined
        : arrowColors[
            THEME_COLORS.findIndex(c => c.id === (data.themeColorId ?? DEFAULT_ARROW_COLOR_ID))
          ],
    };
  if (node.type === "geometry") {
    const preset = findGeometryPreset(data.fill, data.stroke);
    if (preset) return { color: preset.color, fillMode: preset.fillMode };
  }
  return {};
}
export function readLabelFormat(node: WhiteboardElementSnapshot) {
  if (
    !["geometry", "richtext", "arrow"].includes(node.type) ||
    node.entity ||
    !Array.isArray(node.body)
  )
    return {};
  const runs = textRuns(node.body);
  const first = runs[0];
  if (!first) return {};
  const format = leafFormat(first.leaf);
  return {
    text: runs
      .map(run => run.text)
      .join("")
      .slice(0, 1024),
    ...(runs.length === 1
      ? { format }
      : {
          runs: runs
            .slice(0, 16)
            .map(run => ({ text: run.text.slice(0, 128), format: leafFormat(run.leaf) })),
        }),
  };
}
