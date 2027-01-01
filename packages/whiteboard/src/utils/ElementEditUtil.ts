import { v4 as getUuid } from "uuid";
import { Board, BoardElement, MindNodeElement, Operation, EArrowLineType } from "../types";
import { BoardUtil } from "./BoardUtil";
import { MindUtil } from "./MindUtil";
import { PathUtil } from "./PathUtil";
import { alignmentOffsets, distributionOffsets, type AlignKind } from "./arrange";
import { isValid } from "./common";
import {
  FLIPPABLE_TYPES,
  ROTATABLE_TYPES,
  boxCenter,
  builtinRotation,
  normalizeDegrees,
} from "./tilt";
import { getDefaultHandwriteStyle, rebuildHandwriteGeometry } from "./HandwriteUtil";
import type { HandwriteElement } from "../plugins/HandwritePlugin";

/** 不参与组合的类型：连线跟随端点，容器与导图有自己的结构 */
const NOT_GROUPABLE = new Set(["arrow", "frame", "column", "mind-node"]);
/** 匹配宽高只改纯几何尺寸的类型；文本与导图尺寸由排版决定 */
const SIZE_MATCHABLE = new Set([
  "geometry",
  "image",
  "video",
  "webview",
  "document",
  "whiteboard",
  "frame",
]);
/** 各类型的样式字段；跨类型粘贴仅同步语义完全一致的共享字段 */
const STYLE_KEYS: Readonly<Record<string, readonly string[]>> = {
  geometry: [
    "theme",
    "color",
    "fill",
    "fillOpacity",
    "stroke",
    "strokeWidth",
    "strokeOpacity",
    "fillStyle",
    "fontScale",
    "fontFamily",
  ],
  richtext: ["variant", "tone", "fontScale", "fontFamily"],
  arrow: [
    "lineType",
    "lineWidth",
    "dashed",
    "dashArray",
    "animated",
    "animationSpeed",
    "fontScale",
    "fontFamily",
    "themeColorId",
  ],
  frame: [
    "backgroundColor",
    "borderColor",
    "borderWidth",
    "borderRadius",
    "borderStyle",
    "titlePosition",
  ],
  handwrite: ["style"],
  image: ["shadowSize", "descriptionStyle"],
  whiteboard: ["fill", "fillOpacity", "theme"],
  column: ["color"],
  excerpt: ["color"],
};
const styleKeysOf = (type: string) => [...(STYLE_KEYS[type] ?? []), "sketch"];
const CROSS_TYPE_STYLE_KEYS = new Set(["sketch", "fontScale", "fontFamily"]);

export type { AlignKind } from "./arrange";
export type GroupUnavailableReason = "count" | "type" | "parent" | "locked";
interface StyleClip {
  type: string;
  values: Record<string, unknown>;
}
const styleClips = new WeakMap<Board, StyleClip>();

export const isElementLocked = (element: BoardElement) => element.locked === true;

/** 画布上是否锁定：导图节点跟随所在导图的中心主题 */
export const isLockedOnBoard = (board: Board, element: BoardElement) =>
  isElementLocked(element) ||
  (element.type === "mind-node" &&
    MindUtil.getRoot(board, element as MindNodeElement)?.locked === true);

export const getCommandTargets = (board: Board, payload?: unknown): BoardElement[] => {
  if (!payload || typeof payload !== "object" || !("elementIds" in payload))
    return [...board.selection.selectedElements];
  const ids = payload.elementIds;
  if (!Array.isArray(ids) || !ids.every(id => typeof id === "string")) return [];
  return [...new Set(ids)].map(id => BoardUtil.getElementById(board, id)).filter(isValid);
};

/** 去掉祖先也在选区里的元素（选中画框时只操作画框本身） */
export const dropSelectedDescendants = (board: Board, elements: BoardElement[]) => {
  if (elements.length < 2)
    return elements.filter(element => PathUtil.getPathByElement(board, element));
  const selected = new Set(elements.map(element => element.id));
  return elements.filter(element => {
    if (!BoardUtil.getElementById(board, element.id)) return false;
    let parent = BoardUtil.getParent(board, element);
    while (parent) {
      if (selected.has(parent.id)) return false;
      parent = BoardUtil.getParent(board, parent);
    }
    return true;
  });
};

/** 导图重排涉及整棵树，按当前根节点生成同一组可撤销操作。 */
export function commitMindTree(board: Board, root: MindNodeElement, next: MindNodeElement) {
  if (
    !board.captureSubmission(root)() ||
    root.locked ||
    MindUtil.getRoot(board, root) !== root ||
    next.id !== root.id
  )
    return false;
  const path = PathUtil.getPathByElement(board, root);
  if (!path) return false;
  const ops = BoardUtil.diffNode(root, next, path);
  BoardUtil.normalizeOperations(ops);
  if (!ops.length) return false;
  board.apply(ops);
  return true;
}

export function commitAttributeChange(board: Board, base: BoardElement, next: BoardElement) {
  if (base.id !== next.id || base.type !== next.type) return;
  const path = PathUtil.getPathByElement(board, base);
  if (!path) return;
  const current = PathUtil.getElementByPath(board, path);
  if (current.type !== base.type) return;
  const edited = BoardUtil.rebaseElementEdit(base, next, current);
  const ops = BoardUtil.diffNodePatchOnly(current, edited, path);
  if (!ops.length) return;
  board.apply([
    ...ops,
    {
      type: "set_selection",
      properties: board.selection,
      newProperties: { selectedElements: [edited] },
    },
  ]);
}

/**
 * 把改好的元素写回画布：容器整树平移、其余只 patch 变化字段，同一步撤销；
 * 选区里的旧引用换成新元素。
 */
export const commitElementChanges = (
  board: Board,
  nextElements: BoardElement[],
  bases?: BoardElement[]
): boolean => {
  if (nextElements.length === 0 || !board.captureSubmission()()) return false;
  const ops: Operation[] = [];
  const capService = board.capabilityService;
  const originals = bases && new Map(bases.map(element => [element.id, element]));
  nextElements.forEach(element => {
    const path = PathUtil.getPathByElement(board, element);
    if (!path) return;
    const current = PathUtil.getElementByPath(board, path);
    if (current.type !== element.type) return;
    const base = originals?.get(element.id);
    const next = base ? BoardUtil.rebaseElementEdit(base, element, current) : element;
    if (capService.shouldTranslateAsSubtree(current)) {
      ops.push(...capService.buildElementMoveOps(current, next, path));
      ops.push(...BoardUtil.diffNodePatchOnly({ ...current, x: next.x, y: next.y }, next, path));
    } else {
      ops.push(...BoardUtil.diffNodePatchOnly(current, next, path));
    }
  });
  if (ops.length === 0) return false;
  board.apply(ops);
  return true;
};

const withField = (element: BoardElement, key: string, value: unknown): BoardElement => {
  if (value !== undefined) return { ...element, [key]: value };
  const { [key]: _removed, ...rest } = element;
  return rest as BoardElement;
};

// ───────── 图层显隐与锁定 ─────────

export function toggleElementVisibility(board: Board, element: BoardElement) {
  const current = BoardUtil.getElementById(board, element.id);
  if (!current || current.type !== element.type || !board.captureSubmission(current)()) return;
  if (current.hidden !== true && !canLockElement(current)) return;
  if (BoardUtil.isLayerHidden(board, BoardUtil.getParent(board, current))) return;
  const path = PathUtil.getPathByElement(board, current);
  if (!path) return;
  // 每次切换独立撤销，避免和刚完成的绘制合并。
  board.apply(
    {
      type: "set_node",
      path,
      properties: { hidden: current.hidden },
      newProperties: { hidden: current.hidden === true ? undefined : true },
    },
    true,
    getUuid()
  );
}

/** 导图只在中心主题上锁定整张图 */
export const canLockElement = (element: BoardElement) =>
  element.type !== "mind-node" || MindUtil.isRoot(element as MindNodeElement);

export const getLockTargets = (board: Board, elements: BoardElement[]) =>
  dropSelectedDescendants(board, [
    ...new Map(
      elements.map(element => {
        const root =
          element.type === "mind-node" ? MindUtil.getRoot(board, element as MindNodeElement) : null;
        const target = root?.locked ? (root as BoardElement) : element;
        return [target.id, target] as const;
      })
    ).values(),
  ]).filter(canLockElement);

/** 有未锁定的就全部锁定，否则全部解锁；返回锁定后的状态，无目标时为 null */
export const toggleElementsLock = (board: Board, elements: BoardElement[]): boolean | null => {
  const targets = getLockTargets(board, elements);
  if (targets.length === 0) return null;
  const lock = !targets.every(isElementLocked);
  return commitElementChanges(
    board,
    targets.map(element => withField(element, "locked", lock ? true : undefined))
  )
    ? lock
    : null;
};

/** 可编辑的选中元素：锁定元素只能选中、复制和解锁 */
export const getUnlockedTargets = (board: Board, elements: BoardElement[]) =>
  dropSelectedDescendants(board, elements).filter(element => !isLockedOnBoard(board, element));

// ───────── 组合 ─────────

export const getGroupUnavailableReason = (
  board: Board,
  elements: BoardElement[]
): GroupUnavailableReason | null => {
  const targets = dropSelectedDescendants(board, elements);
  if (targets.length < 2) return "count";
  if (targets.some(isElementLocked)) return "locked";
  if (targets.some(element => NOT_GROUPABLE.has(element.type))) return "type";
  const parent = BoardUtil.getParent(board, targets[0]);
  return targets.every(element => BoardUtil.getParent(board, element) === parent) ? null : "parent";
};

/** 选区正好是一整个组时返回组 id */
export const getWholeGroupId = (board: Board, elements: BoardElement[]): string | null => {
  const groupId = elements[0]?.groupId;
  if (!groupId || !elements.every(element => element.groupId === groupId)) return null;
  let members = 0;
  BoardUtil.dfs(board, node => {
    if (node.groupId === groupId) members += 1;
  });
  return members === elements.length ? groupId : null;
};

/** 组合里含已有组时合并成一个新组，不做嵌套 */
export const groupElements = (board: Board, elements: BoardElement[]): boolean => {
  if (getGroupUnavailableReason(board, elements)) return false;
  const groupId = getUuid();
  return commitElementChanges(
    board,
    dropSelectedDescendants(board, elements).map(element => withField(element, "groupId", groupId))
  );
};

export const canUngroupElements = (elements: BoardElement[]) =>
  elements.some(element => !!element.groupId && !isElementLocked(element));

export const ungroupElements = (board: Board, elements: BoardElement[]): boolean =>
  commitElementChanges(
    board,
    elements
      .filter(element => !!element.groupId && !isElementLocked(element))
      .map(element => withField(element, "groupId", undefined))
  );

// ───────── 对齐与尺寸 ─────────

export type FlipAxis = "horizontal" | "vertical";

/** 有序容器管理成员位置，多选变换不能直接写回这些派生坐标。 */
export const hasLayoutManagedTransform = (board: Board, elements: readonly BoardElement[]) =>
  elements.length > 1 &&
  elements.some(element => {
    const parent = BoardUtil.getParent(board, element);
    return parent && board.capabilityService.hasOrderedChildren(parent);
  });

/** 翻转目标：未锁定的形状、图片与手写 */
export const getFlipTargets = (board: Board, elements: readonly BoardElement[]) => {
  const targets = getUnlockedTargets(board, [...elements]).filter(element =>
    FLIPPABLE_TYPES.has(element.type)
  );
  return hasLayoutManagedTransform(board, targets) ? [] : targets;
};

/**
 * 翻转：切换 flipX / flipY 并取反角度；多选时以选区中心为轴，同时镜像各元素的位置。
 * 返回改好的元素（不写回）。
 */
export const flipElements = (
  board: Board,
  elements: readonly BoardElement[],
  axis: FlipAxis
): BoardElement[] => {
  const targets = getFlipTargets(board, elements);
  const boxes = targets.map(element => board.getBounds(element)).filter(isValid);
  if (targets.length === 0 || boxes.length !== targets.length) return [];
  const pivot = {
    x: (Math.min(...boxes.map(box => box.minX)) + Math.max(...boxes.map(box => box.maxX))) / 2,
    y: (Math.min(...boxes.map(box => box.minY)) + Math.max(...boxes.map(box => box.maxY))) / 2,
  };
  const key = axis === "horizontal" ? "flipX" : "flipY";
  return targets.map(element => {
    const center = boxCenter(
      element as BoardElement & { x: number; y: number; width: number; height: number }
    );
    const dx = axis === "horizontal" ? 2 * (pivot.x - center.x) : 0;
    const dy = axis === "vertical" ? 2 * (pivot.y - center.y) : 0;
    const moved = dx || dy ? (board.moveElement(element, dx, dy) ?? element) : element;
    const next = withField(moved, key, element[key] === true ? undefined : true);
    const rotation = builtinRotation(element);
    return rotation ? { ...next, rotation: normalizeDegrees(-rotation) } : next;
  });
};

/** 旋转目标：选区里全是可旋转、未锁定的元素时才可旋转，否则为空 */
export const getRotateTargets = (board: Board, elements: readonly BoardElement[]) => {
  const targets = dropSelectedDescendants(board, [...elements]);
  const rotatable = targets.every(
    element =>
      ROTATABLE_TYPES.has(element.type) &&
      !isLockedOnBoard(board, element) &&
      typeof element.x === "number" &&
      typeof element.width === "number"
  );
  return rotatable && !hasLayoutManagedTransform(board, targets) ? targets : [];
};

/** 对齐与匹配尺寸的目标：去掉连线、容器内部元素与锁定元素 */
export const getArrangeTargets = (board: Board, elements: readonly BoardElement[]) => {
  const descendants = BoardUtil.getContainerDescendantIds(board);
  return getUnlockedTargets(board, [...elements]).filter(
    element => element.type !== "arrow" && !descendants.has(element.id)
  );
};

/** 按包围盒对齐，返回移动后的元素（不写回） */
export const alignElements = (
  board: Board,
  elements: BoardElement[],
  kind: AlignKind
): BoardElement[] => {
  const boxes = elements.map(element => board.getBounds(element));
  if (elements.length < 2 || boxes.some(box => !box)) return [];
  const valid = boxes.filter(isValid);
  return moveByOffsets(board, elements, alignmentOffsets(valid, kind));
};

function moveByOffsets(
  board: Board,
  elements: readonly BoardElement[],
  offsets: { dx: number; dy: number }[]
) {
  return offsets
    .map(({ dx, dy }, index) => (dx || dy ? board.moveElement(elements[index], dx, dy) : null))
    .filter(isValid);
}

export const distributeElements = (
  board: Board,
  elements: readonly BoardElement[],
  axis: "horizontal" | "vertical"
): BoardElement[] => {
  if (elements.length < 3) return [];
  const boxes = elements.map(element => board.getBounds(element));
  if (boxes.some(box => !box)) return [];
  return moveByOffsets(board, elements, distributionOffsets(boxes.filter(isValid), axis));
};

export const canMatchSize = (elements: BoardElement[]) =>
  elements.length > 1 && elements.slice(1).some(element => SIZE_MATCHABLE.has(element.type));

/** 以最先选中的元素为准，左上角不动 */
export const matchElementsSize = (elements: BoardElement[], dimension: "width" | "height") => {
  const [reference, ...rest] = elements;
  const size = reference?.[dimension];
  if (typeof size !== "number") return [];
  return rest
    .filter(element => SIZE_MATCHABLE.has(element.type) && element[dimension] !== size)
    .map(element => ({ ...element, [dimension]: size }));
};

// ───────── 样式 ─────────

export const copyElementStyle = (board: Board, element: BoardElement): boolean => {
  const values: Record<string, unknown> = {};
  styleKeysOf(element.type).forEach(key => {
    if (element[key] !== undefined) values[key] = structuredClone(element[key]);
  });
  styleClips.set(board, { type: element.type, values });
  return true;
};

export const hasStyleClip = (board: Board) => styleClips.has(board);

/** 返回实际改了样式的元素（不写回） */
export const pasteElementStyle = (board: Board, elements: BoardElement[]): BoardElement[] => {
  const clip = styleClips.get(board);
  if (!clip) return [];
  return elements.flatMap(element => {
    const keys =
      element.type === clip.type
        ? styleKeysOf(element.type)
        : styleKeysOf(element.type).filter(
            key => CROSS_TYPE_STYLE_KEYS.has(key) && styleKeysOf(clip.type).includes(key)
          );
    if (keys.length === 0) return [];
    let next = keys.reduce(
      (acc, key) => withField(acc, key, structuredClone(clip.values[key])),
      element
    );
    if (next.type === "arrow" && next.lineType !== EArrowLineType.ORTHOGONAL && next.waypoints) {
      next = withField(next, "waypoints", undefined);
    }
    if (next.type === "handwrite" && keys.includes("style")) {
      const ink = next as HandwriteElement;
      const style = { ...getDefaultHandwriteStyle(), ...ink.style };
      const geometry = rebuildHandwriteGeometry(ink.points, ink, style);
      if (geometry) return [{ ...next, ...geometry, style }];
    }
    return [next];
  });
};
