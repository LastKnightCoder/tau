import type { BoardElement } from "../types";
import type { MindNodeElement } from "../types/mind";
import { getMindLayout } from "./mind-layout";
import { isHiddenChild, isSummary } from "./mind-layout/tree-shape";

type MindNodeInfo = {
  root: MindNodeElement | null;
  node: MindNodeElement;
  visible: MindNodeElement;
  hidden: boolean;
};
const indexes = new WeakMap<readonly BoardElement[], Map<string, MindNodeInfo>>();

/** 画布树不可变；一次快照共用索引，折叠、结构或坐标变更后的新树重新计算。 */
export function mindNodeIndex(
  children: readonly BoardElement[]
): ReadonlyMap<string, MindNodeInfo> {
  const index = indexes.get(children);
  if (index) return index;
  const created = new Map<string, MindNodeInfo>();
  const walk = (nodes: readonly BoardElement[], parent?: MindNodeInfo) => {
    for (const node of nodes) {
      if (node.type === "mind-node") {
        const mind = node as MindNodeElement;
        const root = parent?.root ?? (mind.level === 1 ? mind : null);
        const visible =
          parent && (parent.hidden || isHiddenChild(parent.node, mind)) ? parent.visible : mind;
        const info = { node: mind, root, visible, hidden: visible !== mind };
        created.set(mind.id, info);
        walk(mind.children ?? [], info);
      } else if (node.children) walk(node.children);
    }
  };
  walk(children);
  indexes.set(children, created);
  return created;
}

/** 概要与外框只接受同父、同侧、连续的普通兄弟。 */
export function adjacentMindSiblings(root: MindNodeElement, ids: readonly string[]) {
  if (!ids.length) return null;
  const findParent = (node: MindNodeElement): MindNodeElement | null => {
    if (node.children.some(child => child.id === ids[0])) return node;
    for (const child of node.children) {
      const found = findParent(child);
      if (found) return found;
    }
    return null;
  };
  const parent = findParent(root);
  if (!parent) return null;
  const bothSides = getMindLayout(root).sides.length > 1;
  const picked = parent.children.filter(child => ids.includes(child.id));
  if (picked.length !== new Set(ids).size || picked.some(isSummary)) return null;
  const group = parent.children.filter(
    child => !isSummary(child) && (!bothSides || child.direction === picked[0].direction)
  );
  const indexes = picked.map(child => group.indexOf(child)).sort((a, b) => a - b);
  if (indexes[0] < 0 || indexes.some((index, i) => index !== indexes[0] + i)) return null;
  return { parent, first: group[indexes[0]], last: group[indexes[indexes.length - 1]] };
}
