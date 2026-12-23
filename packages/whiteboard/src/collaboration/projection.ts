import { projectArrowTree } from "../utils/ArrowProjection";
import { matchesCanvasContract } from "./types";
import { canvasFields } from "./builtins";
import { buildHandwriteElement } from "../extensions/creators/handwrite";
import {
  inactiveMindRelationIds,
  type WhiteboardElementSnapshot,
  type WhiteboardModelCommand,
} from "@tau/collaboration";
import { ColumnUtil } from "../utils/ColumnUtil";
import { MindUtil } from "../utils/MindUtil";
import type { BoardElement } from "../types/element";
import type { CanvasBinding } from "./binding";
import { whiteboardEditingFields } from "@tau/collaboration";

export const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export const authorSnapshot = (
  node: WhiteboardElementSnapshot
): import("../extensions/authorTypes").WhiteboardElement =>
  Object.freeze({
    id: node.id,
    type: node.type,
    name: node.name,
    style: node.style,
    data: node.data,
    geometry: node.geometry,
    children: Object.freeze(node.children.map(authorSnapshot)),
  });
export const flattenModel = (
  nodes: readonly WhiteboardElementSnapshot[]
): WhiteboardElementSnapshot[] => {
  const result: WhiteboardElementSnapshot[] = [];
  const visit = (items: readonly WhiteboardElementSnapshot[]) => {
    for (const node of items) {
      result.push(node);
      if (node.children.length) visit(node.children);
    }
  };
  visit(nodes);
  return result;
};
export const flatten = (nodes: readonly BoardElement[]): BoardElement[] => {
  const result: BoardElement[] = [];
  const visit = (items: readonly BoardElement[]) => {
    for (const node of items) {
      result.push(node);
      if (node.children?.length) visit(node.children);
    }
  };
  visit(nodes);
  return result;
};

// 正文增量只替换一个叶节点。连续键入直接读取这个节点，其余查询仍按当前树建索引。
const editedLeaves = new WeakMap<BoardElement[], number>();
export function indexBodyEdit(children: BoardElement[], at: number) {
  editedLeaves.set(children, at);
}

const canvasIndexes = new WeakMap<BoardElement[], Map<string, BoardElement>>();
export function canvasElement(children: BoardElement[], id: string) {
  const at = editedLeaves.get(children);
  if (at !== undefined && children[at]?.id === id) return children[at];
  let index = canvasIndexes.get(children);
  if (!index) {
    index = new Map(flatten(children).map(node => [node.id, node]));
    canvasIndexes.set(children, index);
  }
  return index.get(id);
}

const modelIndexes = new WeakMap<
  ReturnType<CanvasBinding["readSnapshot"]>,
  Map<string, WhiteboardElementSnapshot>
>();
export function authorElement(binding: CanvasBinding, id: string) {
  const stroke = binding.ink?.model.blocks.get(id);
  if (stroke) return stroke;
  const snapshot = binding.readSnapshot();
  let index = modelIndexes.get(snapshot);
  if (!index) {
    index = new Map(
      flattenModel([
        ...snapshot.pages.flatMap(page => [...page.children, ...page.recovery]),
        ...snapshot.recovery,
      ]).map(node => [node.id, node])
    );
    modelIndexes.set(snapshot, index);
  }
  return index.get(id);
}

/** 文档卡的稳定引用解析成本机身份后投影为 entityRef（只在本机，不写回文档），供去重、相关、翻页使用 */
const DOCUMENT_ENTITY_KINDS = new Set(["card", "article", "project-item", "diary-moment", "pdf"]);

// 笔迹分段是存储节点。比较投影输入即可复用已有轮廓，避免重新拟合和序列化整条曲线。
const strokeInputs = new WeakMap<BoardElement, string>();
function sameProjection(previous: BoardElement, next: BoardElement): boolean {
  const keys = Object.keys(next);
  if (Object.keys(previous).length !== keys.length) return false;
  let deep = false;
  for (const key of keys) {
    if (!Object.hasOwn(previous, key)) return false;
    const a = previous[key],
      b = next[key];
    if (a === b) continue;
    if (key === "children" && Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length || a.some((child, index) => child !== b[index])) return false;
    } else if (a && b && typeof a === "object" && typeof b === "object") deep = true;
    else return false;
  }
  return !deep || equal(previous, next);
}
const leafProjections = new WeakMap<
  CanvasBinding,
  WeakMap<WhiteboardElementSnapshot, { inputs: readonly unknown[]; value: BoardElement }>
>();
const layoutProjections = new WeakMap<CanvasBinding, WeakMap<BoardElement, BoardElement>>();

export function clearProjectionCache(binding: CanvasBinding): void {
  leafProjections.delete(binding);
  layoutProjections.delete(binding);
}

function isStrokeSegment(binding: CanvasBinding, node: WhiteboardElementSnapshot): boolean {
  return (
    node.type === "host.whiteboard.stroke-segment" &&
    matchesCanvasContract(binding.options.types[node.type], node.contractId)
  );
}

type StrokeFields = {
  last?: {
    data: WhiteboardElementSnapshot["data"];
    style: WhiteboardElementSnapshot["style"];
    fields: Record<string, unknown>;
  };
};

export function project(
  binding: CanvasBinding,
  node: WhiteboardElementSnapshot,
  strokes?: StrokeFields
): BoardElement {
  const mapped = binding.options.types[node.type];
  const type = matchesCanvasContract(mapped, node.contractId) ? mapped : undefined;
  const contract = binding.model.contracts.get(node.contractId);
  const localEntity = binding.localEntities.get(node.id);
  const measurement = binding.measurements.get(node.id);
  let leaves = leafProjections.get(binding);
  if (!leaves) {
    leaves = new WeakMap();
    leafProjections.set(binding, leaves);
  }
  const inputs = [type, localEntity, measurement, binding.feedback.get(node.id)];
  const handwrite = type && node.type === "handwrite";
  const packed = handwrite && binding.ink?.model.blocks.contains(node);
  const leaf =
    packed ||
    !node.children.length ||
    (handwrite && node.children.every(child => isStrokeSegment(binding, child)));
  const cached = leaf ? leaves.get(node) : undefined;
  if (cached && inputs.every((input, index) => input === cached.inputs[index])) {
    binding.projections.set(node.id, cached.value);
    return cached.value;
  }
  const container =
    type && contract?.domain === "whiteboard-element" ? contract.structure.container : "none";
  const children = leaf
    ? []
    : node.children
        .filter(child => !isStrokeSegment(binding, child))
        .map(child => project(binding, child));
  // 块内原笔只映射只读的样式和数据。切口、改色或换笔刷都会改变其中至少一个引用。
  const last = packed && strokes?.last;
  let fields;
  if (last && last.data === node.data && last.style === node.style) fields = last.fields;
  else {
    fields = { ...canvasFields(node, type), ...whiteboardEditingFields(node.style) };
    if (packed && strokes) strokes.last = { data: node.data, style: node.style, fields };
  }
  const next: BoardElement = {
    id: node.id,
    type: node.type,
    contractId: node.contractId,
    dataVersion: contract?.dataVersion,
    ...(node.body === undefined ? {} : { body: node.body }),
    ...(node.entity ? { entity: node.entity } : {}),
    ...(type && localEntity?.key === JSON.stringify(node.entity) && localEntity?.id != null
      ? node.entity?.kind === "content"
        ? { contentId: localEntity.id }
        : node.entity?.kind === "video-note"
          ? { videoNoteId: localEntity.id }
          : node.entity && node.type === "document" && DOCUMENT_ENTITY_KINDS.has(node.entity.kind)
            ? {
                entityRef: {
                  kind: node.entity.kind as
                    | "card"
                    | "article"
                    | "project-item"
                    | "diary-moment"
                    | "pdf",
                  id: localEntity.id,
                },
              }
            : {}
      : {}),
    ...node.geometry,
    ...(type &&
    measurement?.baseWidth === node.geometry.width &&
    measurement?.baseHeight === node.geometry.height
      ? {
          width: measurement.width,
          height: measurement.height,
        }
      : {}),
    data: node.data,
    style: node.style,
    ...(node.name === undefined ? {} : { name: node.name }),
    ...(type ? binding.feedback.get(node.id) : undefined),
    ...fields,
    ...(container === "free" || container === "layout" || children.length ? { children } : {}),
  };
  const previous = binding.projections.get(node.id);
  if (handwrite && binding.options.readHandwrite) {
    if (!binding.ink?.model.defer(node, next)) {
      const source = binding.options.readHandwrite(node);
      if (source) Object.assign(next, { points: source.points, outline: source.outline });
    }
    // 切口已变化时无须把原始采样点与整条轮廓都序列化一遍。
    if (
      previous &&
      !binding.ink?.model.blocks.contains(node) &&
      (previous.data === node.data || equal(previous.data, node.data)) &&
      sameProjection(previous, next)
    ) {
      if (leaf) leaves.set(node, { inputs, value: previous });
      return previous;
    }
  } else if (handwrite && node.data.segmented === true) {
    const stroke = JSON.stringify([next, node.children.map(segment => segment.data.points)]);
    if (previous && strokeInputs.get(previous) === stroke) {
      if (leaf) leaves.set(node, { inputs, value: previous });
      return previous;
    }
    strokeInputs.set(next, stroke);
    const points = node.children.flatMap(
      segment =>
        (segment.data.points ??
          []) as unknown as import("../utils/HandwriteUtil").HandwriteInputPoint[]
    );
    const value = buildHandwriteElement(
      points,
      node.style as unknown as import("../utils/HandwriteUtil").HandwriteStyle,
      node.id
    );
    if (value) Object.assign(next, { points: value.points, outline: value.outline });
  } else if (previous && sameProjection(previous, next)) {
    if (leaf) leaves.set(node, { inputs, value: previous });
    return previous;
  }
  binding.projections.set(node.id, next);
  if (leaf) leaves.set(node, { inputs, value: next });
  return next;
}

export function refresh(
  binding: CanvasBinding,
  edit?: {
    roots: readonly WhiteboardElementSnapshot[];
    commands: readonly WhiteboardModelCommand[];
  }
): void {
  if (!binding.board || binding.closed) return;
  const snapshot = binding.readSnapshot();
  const page = snapshot.pages.find(page => page.id === binding.page);
  const ink = binding.ink?.model;
  if (
    ink &&
    page &&
    !page.recovery.length &&
    binding.board.children === ink.plainLayer &&
    snapshot === binding.model.readIncrementalSnapshot()
  ) {
    if (edit) {
      const patch = ink.blocks.patchErase(edit.roots, page.children, edit.commands);
      if (patch && patch.before.length === binding.board.children.length) {
        let verified = true;
        const rendered = patch.apply(binding.board.children, (index, change) => {
          ink.reuseCuts(patch.before[index], change.node);
          const element = project(binding, change.node);
          if (!ink.matches(element, change.node)) verified = false;
          return element;
        });
        for (const [id, change] of patch.changes)
          if (change.removed) binding.projections.delete(id);
        ink.space.erase(patch.before, patch.roots, patch.changes);
        ink.publishLayer(verified ? rendered : undefined, true);
        binding.board.publishDocument(rendered);
        return;
      }
    }
    const append = ink.blocks.append(page.children, id => binding.model.elements.has(id));
    if (append && append.prior.length === binding.board.children.length) {
      const element = project(binding, append.node);
      const rendered = [...binding.board.children, element];
      ink.space.append(append.prior, append.roots, append.node);
      ink.publishLayer(ink.matches(element, append.node) ? rendered : undefined);
      binding.board.publishDocument(rendered);
      return;
    }
  }
  ink?.publishLayer();
  let layouts = layoutProjections.get(binding);
  if (!layouts) {
    layouts = new WeakMap();
    layoutProjections.set(binding, layouts);
  }
  const layout = (node: BoardElement): BoardElement => {
    const cached = layouts.get(node);
    if (cached) return cached;
    const value = computeLayout(node);
    layouts.set(node, value);
    return value;
  };
  const computeLayout = (node: BoardElement): BoardElement => {
    if (!matchesCanvasContract(binding.options.types[node.type], node.contractId)) return node;
    if (node.type === "mind-node") return MindUtil.layoutProjection(node);
    if (node.type === "handwrite" && !node.children?.length) return node;
    const children = (node.children ?? []).map(layout);
    const value = { ...node, ...(node.children ? { children } : {}) };
    if (node.type === "column")
      return ColumnUtil.layoutColumn({
        ...value,
        children,
      } as import("../types/column").ColumnElement);
    return node.children?.length ? value : node;
  };
  // 与整笔删除并发的新分段仍可恢复，但存储节点不能独立进入画布。
  const roots = page?.children ?? [];
  const visible =
    binding.ink?.model.blocks.read(roots, id => binding.model.elements.has(id)) ?? roots;
  const strokes: StrokeFields | undefined = ink?.blocks.active ? {} : undefined;
  let children: BoardElement[] = [];
  let plain = !!strokes && !page?.recovery.length;
  const append = (node: WhiteboardElementSnapshot) => {
    if (isStrokeSegment(binding, node)) return;
    const element = project(binding, node, strokes);
    if (ink?.blocks.contains(node) && ink.matches(element, node)) {
      children.push(element);
    } else {
      plain = false;
      children.push(layout(element));
    }
  };
  visible.forEach(append);
  page?.recovery.forEach(append);
  const pending = new Map<string, { entry: { key: string; id: null }; targets: string[] }>();
  const references = new Set<string>();
  for (const node of flattenModel([...(page?.children ?? []), ...(page?.recovery ?? [])])) {
    if (
      !node.entity ||
      !binding.options.resolveEntity ||
      !(
        ["content", "video-note"].includes(node.entity.kind) ||
        (node.type === "document" && DOCUMENT_ENTITY_KINDS.has(node.entity.kind))
      )
    )
      continue;
    const key = JSON.stringify(node.entity);
    references.add(node.id);
    if (binding.localEntities.get(node.id)?.key === key) continue;
    // 同一实体可有多张引用卡，共享这次解析；离页或改绑后的旧回包不能刷新新卡。
    const existing = pending.get(key);
    if (existing) {
      existing.targets.push(node.id);
      binding.localEntities.set(node.id, existing.entry);
      continue;
    }
    const entry = { key, id: null };
    const targets = [node.id];
    pending.set(key, { entry, targets });
    binding.localEntities.set(node.id, entry);
    void binding.options
      .resolveEntity(node.entity)
      .then(id => {
        if (binding.closed) return;
        let changed = false;
        for (const target of targets) {
          if (binding.localEntities.get(target) !== entry) continue;
          binding.localEntities.set(target, { key, id });
          changed = true;
        }
        if (changed) refresh(binding);
      })
      .catch(error => {
        // 解析失败时节点停在未解析形态，界面上只看得到空白或占位
        console.warn("白板实体投影解析失败", { kind: node.entity?.kind }, error);
      });
  }
  for (const id of binding.localEntities.keys())
    if (!references.has(id)) binding.localEntities.delete(id);
  if (ink && plain && children.length === visible.length) {
    // 块展开已校验 ID 唯一性，投影时每个保留项都进入索引。
    if (binding.projections.size !== children.length)
      for (const id of binding.projections.keys())
        if (!ink.blocks.get(id)) binding.projections.delete(id);
    ink.publishLayer(children);
  } else {
    children = resolveArrowBindings(binding, children, snapshot);
    const retained = new Set(flatten(children).map(node => node.id));
    for (const id of binding.projections.keys())
      if (!retained.has(id)) binding.projections.delete(id);
  }
  binding.board.publishDocument(
    children,
    page?.sketch ?? { mode: "normal", level: "natural" },
    structuredClone(
      snapshot.presentations ?? []
    ) as import("../types/presentation").PresentationSequence[]
  );
  binding.prepareGeometryWhenIdle();
}

export function resolveArrowBindings(
  binding: CanvasBinding,
  children: BoardElement[],
  snapshot?: ReturnType<CanvasBinding["readSnapshot"]>
): BoardElement[] {
  if (!binding.board) return children;
  const eligible = (node: BoardElement) =>
    node.type === "arrow" && binding.options.types.arrow?.contractId === node.contractId;
  if (!children.some(eligible)) return children;
  const inactive = inactiveMindRelationIds(binding.model, snapshot ?? binding.readSnapshot());
  return projectArrowTree(
    binding.board,
    children.filter(node => !inactive.has(node.id)),
    eligible
  );
}

export function measureElement(
  binding: CanvasBinding,
  id: string,
  size: { width: number; height: number }
): void {
  if (
    binding.closed ||
    !binding.supportsElement(id) ||
    !Number.isFinite(size.width) ||
    !Number.isFinite(size.height) ||
    size.width < 0 ||
    size.height < 0
  )
    return;
  const element = authorElement(binding, id);
  if (!element) return;
  const previous = binding.measurements.get(id);
  if (
    previous &&
    Math.abs(previous.width - size.width) < 0.01 &&
    Math.abs(previous.height - size.height) < 0.01 &&
    previous.baseWidth === element.geometry.width &&
    previous.baseHeight === element.geometry.height
  )
    return;
  const geometry = element.geometry;
  binding.measurements.set(id, { ...size, baseWidth: geometry.width, baseHeight: geometry.height });
  refresh(binding);
}

export function refreshLayout(binding: CanvasBinding): void {
  refresh(binding);
}
