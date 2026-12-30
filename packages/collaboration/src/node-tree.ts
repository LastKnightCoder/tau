import * as Y from "yjs";
import type { ContentNode } from "./protocol";
import {
  NODE_CONTRACT_PROPERTY,
  CONTENT_CONTRACT_VERSION,
  validateContentContracts,
  type ContentContract,
  type DataContract,
  type ContentContractDictionary,
} from "@tau/db-schema/content-contracts";
import { setSharedValue, sharedValueEquals } from "./shared-values";
import {
  createNodeTreeHistory,
  nodeInitializationRanges,
  preserveNodeInitialization,
  NodeTreeHistory,
  type NodeTreeHistoryOptions,
} from "./node-tree-history";
import { NODE_TREE_LIMITS, WhiteboardBudgetError } from "./model-limits";
import { orderTreeSpans, type RawTreeSpan } from "./node-tree-order";
import { TextSegments } from "./text-segments";

export function observedNodeIds(blocks: readonly ContentNode[]): string[] {
  const ids: string[] = [];
  const visit = (node: ContentNode) => {
    if (typeof node.collabId === "string") ids.push(node.collabId);
    node.children?.forEach(visit);
  };
  blocks.forEach(visit);
  return ids;
}

export interface NodePlacement {
  parent: string | null;
  token: string;
  split?: { after: string; node: string; source: string; segment: string };
  order?: { after: string; before?: string; pinBefore?: true };
}

interface NodeReference {
  node: string;
  token: string;
}

export interface TreeSpan {
  value: string | { node: string };
  attributes?: Record<string, unknown>;
  offset: number;
  length: number;
  source: string | null;
  segment?: string;
}

interface Routing {
  parents: Map<string, string | null>;
  recovered: Set<string>;
}

const NODE_LIMIT = NODE_TREE_LIMITS.nodes;
const DEPTH_LIMIT = NODE_TREE_LIMITS.depth;
const ROOT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const isNodePool = (name: string) =>
  name === "node-tree:nodes" || /^node-tree:roots:[A-Za-z0-9][A-Za-z0-9._-]*:nodes$/.test(name);

export interface NodeTextEdit {
  nodeId: string;
  offset: number;
  text: string;
  action: "insert" | "remove";
  marks: Record<string, unknown>;
}

export interface NodeTreeOptions {
  rootId?: string;
  initializationId?: () => string;
}
const own = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);

/** 内容保留在节点池；移动只改位置引用，不能删除并复制共享文本。 */
export class NodeTree {
  readonly rootId: string;
  private readonly initializationId: () => string;
  private disposed = false;
  private cleanups: (() => void)[] = [];
  readonly nodes: Y.Map<Y.Map<unknown>>;
  readonly root: Y.XmlText;
  readonly contracts: Y.Map<DataContract>;
  readonly creations: Y.Map<boolean>;
  readonly segments: TextSegments;
  private cachedRouting?: Routing;
  private snapshots = new Map<string, ContentNode>();
  private rootSnapshot?: readonly ContentNode[];
  private draft?: NodeTree;
  private scopedDraft = false;
  private changes = new WeakMap<Y.Transaction, { structural: boolean; nodes: Set<string> }>();

  constructor(
    readonly doc: Y.Doc,
    options: NodeTreeOptions = {}
  ) {
    this.initializationId = options.initializationId ?? (() => crypto.randomUUID());
    this.rootId = options.rootId === undefined ? "content" : options.rootId;
    if (
      doc.isDestroyed ||
      typeof this.rootId !== "string" ||
      !ROOT_ID.test(this.rootId) ||
      this.rootId.length > NODE_TREE_LIMITS.rootIdLength
    )
      throw new Error("富文本根作用域无效");
    const prefix = this.rootId === "content" ? "node-tree" : `node-tree:roots:${this.rootId}`;
    if (!doc.share.has(`${prefix}:nodes`)) {
      const currentRoots = [...doc.share.keys()].filter(isNodePool).length;
      if (currentRoots >= NODE_TREE_LIMITS.roots)
        throw new WhiteboardBudgetError(
          "richTextRoots",
          currentRoots + 1,
          NODE_TREE_LIMITS.roots,
          false,
          "富文本根数量超过预算"
        );
    }
    this.nodes = doc.getMap(`${prefix}:nodes`);
    this.root = doc.get(`${prefix}:root`, Y.XmlText);
    this.contracts = doc.getMap("node-tree:contracts");
    this.creations = doc.getMap(`${prefix}:creations`);
    this.segments = new TextSegments(
      doc.getMap(`${prefix}:segments`),
      id => this.record(id),
      id => this.content(id),
      id => this.mergedOwner(id),
      id => this.mergeTarget(id)?.target,
      () => this.createId()
    );
    const onNodes: Parameters<typeof this.nodes.observeDeep>[0] = (events, transaction) => {
      const changes = this.changeSet(transaction);
      for (const event of events) {
        const [id, field] = event.path;
        if (typeof id !== "string") {
          changes.structural = true;
          continue;
        }
        changes.nodes.add(id);
        if (field === "content") {
          this.segments.clearRanges();
          const ranges: { start: number; end: number }[] = [];
          let offset = 0;
          if (event instanceof Y.YTextEvent)
            for (const part of event.delta) {
              if (part.retain) {
                if (part.attributes) ranges.push({ start: offset, end: offset + part.retain });
                offset += part.retain;
              }
              if (part.delete) ranges.push({ start: offset - 1, end: offset + 1 });
              if (part.insert !== undefined) {
                const length = typeof part.insert === "string" ? part.insert.length : 1;
                ranges.push({ start: offset, end: offset + length });
                offset += length;
              }
            }
          for (const owner of this.segments.owners(
            id,
            event instanceof Y.YTextEvent ? ranges : undefined
          ))
            changes.nodes.add(owner);
        }
        if (field !== "properties" && field !== "content" && field !== "fields")
          changes.structural = true;
        if (
          field === "content" &&
          event instanceof Y.YTextEvent &&
          event.delta.some(part => part.insert !== undefined && typeof part.insert !== "string")
        )
          changes.structural = true;
      }
      this.invalidate(changes);
    };
    this.nodes.observeDeep(onNodes);
    this.cleanups.push(() => this.nodes.unobserveDeep(onNodes));
    const onStructure = (_event: unknown, transaction: Y.Transaction) => {
      const changes = this.changeSet(transaction);
      changes.structural = true;
      this.invalidate(changes);
    };
    for (const type of [this.root, this.contracts, this.creations]) {
      type.observe(onStructure);
      this.cleanups.push(() => type.unobserve(onStructure));
    }
    this.segments.records.observeDeep(onStructure);
    this.cleanups.push(() => this.segments.records.unobserveDeep(onStructure));
    this.cleanups.push(() => this.segments.dispose());
    doc.on("destroy", this.dispose);
    this.cleanups.push(() => doc.off("destroy", this.dispose));
  }

  get isDisposed(): boolean {
    return this.disposed || this.doc.isDestroyed;
  }

  createId(): string {
    return this.initializationId();
  }

  private assertActive(): void {
    if (this.isDisposed) throw new Error("富文本文档根已释放");
  }

  readonly dispose = (): void => {
    if (this.disposed) return;
    this.disposed = true;
    this.cleanups.splice(0).forEach(cleanup => cleanup());
    this.cachedRouting = undefined;
    this.rootSnapshot = undefined;
    this.snapshots.clear();
    this.releaseDraft();
  };

  private readonly releaseDraft = () => {
    this.draft?.doc.destroy();
    this.draft = undefined;
  };

  /** 只读编码视图：保留正文及契约的物理身份，其他根用连续时钟占位。占位仅存在于候选，绝不能合回原文档。 */
  encodeBodyDraft(): Uint8Array {
    this.assertActive();
    const retained = new Set<unknown>([
      this.nodes,
      this.root,
      this.creations,
      this.segments.records,
      this.contracts,
    ]);
    const view = new Y.Doc({ gc: false });
    try {
      for (const [client, structs] of this.doc.store.clients) {
        const items: (Y.Item | Y.GC)[] = [];
        let clock = 0;
        for (const item of structs) {
          if (!(item instanceof Y.Item)) continue;
          let root = item.parent;
          if (!(root instanceof Y.AbstractType)) return Y.encodeStateAsUpdateV2(this.doc);
          while (root.parent) root = root.parent;
          if (!retained.has(root)) continue;
          if (item.id.clock > clock)
            items.push(new Y.GC(Y.createID(client, clock), item.id.clock - clock));
          items.push(item);
          clock = item.id.clock + item.length;
        }
        const end = Y.getState(this.doc.store, client);
        if (end > clock) items.push(new Y.GC(Y.createID(client, clock), end - clock));
        if (items.length) view.store.clients.set(client, items);
      }
      return Y.encodeStateAsUpdateV2(view);
    } finally {
      view.store.clients.clear();
      view.destroy();
    }
  }

  /** 传入 validateScoped 时仅复制当前正文，由宿主按原文档核对全局额度；只提交本次事务的增量。 */
  commitCheckedStructure(
    write: (candidate: NodeTree) => void,
    origin: unknown,
    validateScoped?: (candidate: NodeTree, transaction: Y.Transaction, update: Uint8Array) => void
  ): void {
    this.assertActive();
    if (this.doc.store.pendingStructs || this.doc.store.pendingDs)
      throw new Error("正文尚未收到完整的结构更新");
    // 一次粘贴可能连续提交多个块，只在同一轮同步调用内复用候选。
    if (this.draft && this.scopedDraft !== Boolean(validateScoped)) this.releaseDraft();
    if (!this.draft) {
      const doc = new Y.Doc({ gc: false });
      this.scopedDraft = Boolean(validateScoped);
      Y.applyUpdateV2(
        doc,
        this.scopedDraft ? this.encodeBodyDraft() : Y.encodeStateAsUpdateV2(this.doc)
      );
      if (doc.store.pendingStructs || doc.store.pendingDs) {
        doc.destroy();
        throw new Error("正文候选缺少先行结构");
      }
      doc.clientID = this.doc.clientID;
      this.draft = new NodeTree(doc, {
        rootId: this.rootId,
        initializationId: this.initializationId,
      });
      queueMicrotask(this.releaseDraft);
    } else {
      const doc = this.draft.doc;
      const delta = Y.encodeStateAsUpdate(this.doc, Y.encodeStateVector(doc));
      doc.transact(tx => {
        Y.applyUpdate(doc, delta);
        tx.local = true;
      });
      doc.clientID = this.doc.clientID;
    }
    const candidate = this.draft;
    try {
      let update: Uint8Array | undefined;
      const capture = (bytes: Uint8Array) => {
        update = bytes;
      };
      candidate.doc.on("update", capture);
      const checked = candidate.doc.transact(tx => {
        write(candidate);
        return tx;
      });
      candidate.doc.off("update", capture);
      const bytes = update;
      if (!bytes) return;
      validateScoped?.(candidate, checked, bytes);
      this.doc.transact(tx => {
        const local = tx.local;
        for (const range of nodeInitializationRanges(checked))
          preserveNodeInitialization(tx, range);
        Y.applyUpdate(this.doc, bytes, origin);
        tx.local = local;
        // 外层手势事务可能继续读写，此时深层观察器还没有运行。
        this.segments.invalidateIndex();
        this.invalidate({ structural: true, nodes: new Set() });
      }, origin);
    } catch (error) {
      this.releaseDraft();
      throw error;
    }
  }

  createUndoManager(options: NodeTreeHistoryOptions): NodeTreeHistory {
    this.assertActive();
    return createNodeTreeHistory(
      [this.nodes, this.root, this.creations, this.segments.records],
      options
    );
  }

  attachUndoManager(history: NodeTreeHistory): void {
    this.assertActive();
    if (!(history instanceof NodeTreeHistory)) throw new Error("节点池必须使用公共历史入口");
    history.assertActive(this.doc);
    history.attach([this.nodes, this.root, this.creations, this.segments.records]);
  }

  isDeleted(id: string): boolean {
    const record = this.record(id);
    const creation = record.get("creation");
    const deletions = record.get("deletions");
    if (typeof creation !== "string" || !(deletions instanceof Y.Map))
      throw new Error("节点可见性状态无效");
    const merge = this.mergeTarget(id);
    const retained = merge && this.mergedOwner(id) === id ? merge.deletion : undefined;
    return (
      this.creations.get(creation) !== true || [...deletions.keys()].some(key => key !== retained)
    );
  }

  private mergeTarget(id: string): { target: string; deletion: string } | undefined {
    const value = this.record(id).get("mergeTarget") as
      | { target: string; deletion: string }
      | undefined;
    if (
      value &&
      (typeof value.target !== "string" ||
        typeof value.deletion !== "string" ||
        !this.nodes.has(value.target))
    )
      throw new Error("合并归属无效");
    return value;
  }

  private mergedOwner(id: string): string {
    const path: string[] = [];
    let current = id;
    for (;;) {
      const cycle = path.indexOf(current);
      if (cycle >= 0) return path.slice(cycle).sort()[0];
      path.push(current);
      const target = this.mergeTarget(current)?.target;
      if (!target) return current;
      current = target;
    }
  }

  async installContracts(dictionary: ContentContractDictionary, origin: unknown): Promise<void> {
    this.assertActive();
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = structuredClone(this.contracts.toJSON());
      for (const [id, contract] of Object.entries(dictionary)) {
        if (Object.hasOwn(current, id) && !sharedValueEquals(current[id], contract))
          throw new Error("已有契约不能修改");
      }
      const verified = await validateContentContracts({ ...current, ...dictionary });
      this.assertActive();
      if (!sharedValueEquals(current, this.contracts.toJSON())) continue;
      this.doc.transact(() => {
        for (const [id, contract] of Object.entries(verified))
          if (!this.contracts.has(id)) this.contracts.set(id, structuredClone(contract));
      }, origin);
      return;
    }
    throw new Error("契约目录已变化，请重新加载");
  }

  contract(id: string): ContentContract | undefined {
    return this.nodeContract(this.properties(id).toJSON());
  }

  private nodeContract(node: Record<string, unknown>): ContentContract | undefined {
    const id = node[NODE_CONTRACT_PROPERTY];
    if (id === undefined) return undefined;
    const contract = typeof id === "string" ? this.contracts.get(id) : undefined;
    if (
      !contract ||
      contract.format !== CONTENT_CONTRACT_VERSION ||
      contract.domain !== "editor-node" ||
      contract.type !== node.type
    )
      throw new Error("节点契约缺失或类型不匹配");
    return contract;
  }

  fields(id: string): Y.Map<unknown> {
    const fields = this.record(id).get("fields");
    if (!(fields instanceof Y.Map)) throw new Error("节点共享字段无效");
    return fields;
  }

  textField(id: string, field: string): Y.Text {
    if (!this.contract(id)?.textFields.includes(field)) throw new Error("字段未声明文本协作语义");
    const text = this.fields(id).get(field);
    if (!(text instanceof Y.Text)) throw new Error("共享文本字段无效");
    return text;
  }

  private changeSet(transaction: Y.Transaction) {
    let changes = this.changes.get(transaction);
    if (!changes) {
      changes = { structural: false, nodes: new Set<string>() };
      this.changes.set(transaction, changes);
    }
    return changes;
  }

  transactionChanges(transaction: Y.Transaction) {
    return this.changes.get(transaction);
  }

  private invalidate(changes: { structural: boolean; nodes: Set<string> }) {
    this.segments.clearRanges();
    this.rootSnapshot = undefined;
    if (changes.structural) {
      this.cachedRouting = undefined;
      this.snapshots.clear();
      return;
    }
    const parents = this.routing().parents;
    for (const id of changes.nodes) {
      let current: string | null = id;
      while (current !== null) {
        this.snapshots.delete(current);
        current = parents.get(current) ?? null;
      }
    }
  }

  record(id: string): Y.Map<unknown> {
    this.assertActive();
    const record = this.nodes.get(id);
    if (!(record instanceof Y.Map)) throw new Error("节点身份不存在");
    return record;
  }

  content(parent: string | null): Y.XmlText {
    this.assertActive();
    if (parent === null) return this.root;
    const content = this.record(parent).get("content");
    if (!(content instanceof Y.XmlText)) throw new Error("节点正文无效");
    return content;
  }

  properties(id: string): Y.Map<unknown> {
    const properties = this.record(id).get("properties");
    if (!(properties instanceof Y.Map)) throw new Error("节点属性无效");
    return properties;
  }

  placement(id: string): NodePlacement {
    const value = this.record(id).get("placement") as NodePlacement | undefined;
    if (
      !value ||
      typeof value.token !== "string" ||
      (value.parent !== null && typeof value.parent !== "string")
    )
      throw new Error("节点位置无效");
    return value;
  }

  // 只为本次离开可见序列的位置保留排序关系。旧快照里的隐藏引用仍按原有顺序读取。
  private retainAnchor(id: string) {
    if (this.isDeleted(id)) return;
    const placement = this.placement(id);
    if (!placement.split && !placement.order) return;
    const record = this.record(id);
    const key = `anchor:${placement.token}`;
    if (!record.has(key)) record.set(key, placement);
  }

  private routing(): Routing {
    if (this.cachedRouting) return this.cachedRouting;
    const parents = new Map<string, string | null>();
    const recovered = new Set<string>();
    if (this.nodes.size > NODE_LIMIT) throw new Error("节点数量超过限制");
    for (const id of this.nodes.keys()) {
      if (this.isDeleted(id)) continue;
      const parent = this.placement(id).parent;
      parents.set(id, parent === null ? null : this.mergedOwner(parent));
    }
    for (const [id, parent] of parents) {
      if (parent !== null && !parents.has(parent)) {
        parents.set(id, null);
        recovered.add(id);
      }
    }
    const visited = new Set<string>();
    for (const id of parents.keys()) {
      const path: string[] = [];
      const positions = new Map<string, number>();
      let current: string | null = id;
      while (current !== null && parents.has(current) && !visited.has(current)) {
        const cycle = positions.get(current);
        if (cycle !== undefined) {
          // 并发把父子互相移入时，在投影中确定性断开一条边，不改写共享数据。
          const root = path.slice(cycle).sort()[0];
          parents.set(root, null);
          recovered.add(root);
          break;
        }
        positions.set(current, path.length);
        path.push(current);
        current = parents.get(current) ?? null;
      }
      for (const entry of path) visited.add(entry);
    }
    const depths = new Map<string, number>();
    for (const id of parents.keys()) {
      const path: string[] = [];
      let current: string | null = id;
      while (current !== null && !depths.has(current)) {
        path.push(current);
        current = parents.get(current) ?? null;
      }
      let depth = current === null ? 0 : (depths.get(current) ?? 0);
      for (const node of path.reverse()) {
        if (++depth > DEPTH_LIMIT) {
          parents.set(node, null);
          recovered.add(node);
          depth = 1;
        }
        depths.set(node, depth);
      }
    }
    return (this.cachedRouting = { parents, recovered });
  }

  private assertDepth(parent: string | null, height: number, routing?: Routing): void {
    if (height > DEPTH_LIMIT) throw new Error("正文层级超过限制");
    if (parent === null) return;
    let depth = height;
    const { parents } = routing ?? this.routing();
    while (parent !== null) {
      const next = parents.get(parent);
      if (next === undefined) throw new Error("目标父节点不可用");
      if (++depth > DEPTH_LIMIT) throw new Error("正文层级超过限制");
      parent = next;
    }
  }

  spans(parent: string | null): TreeSpan[] {
    return this.readSpans(parent, this.routing());
  }

  private readSpans(parent: string | null, routing: Routing): TreeSpan[] {
    const raw: RawTreeSpan[] = [];
    const pieces =
      parent === null
        ? [{ source: null, start: 0, end: this.root.length, id: undefined }]
        : this.segments.list(parent);
    for (const piece of pieces) {
      let offset = 0;
      for (const delta of this.content(piece.source).toDelta()) {
        const width = typeof delta.insert === "string" ? delta.insert.length : 1;
        const start = Math.max(offset, piece.start),
          end = Math.min(offset + width, piece.end);
        const physical = offset;
        offset += width;
        if (start >= end) continue;
        if (typeof delta.insert === "string") {
          raw.push({
            value: delta.insert.slice(start - physical, end - physical),
            attributes: delta.attributes,
            offset: start,
            length: end - start,
            source: piece.source,
            segment: piece.id,
          });
          continue;
        }
        const ref = delta.insert as NodeReference;
        if (ref && typeof ref.node === "string")
          raw.push({
            value: { node: ref.node },
            offset: start,
            length: 1,
            source: piece.source,
            segment: piece.id,
            reference: ref,
          });
      }
    }
    const positions = new Map<string, NodePlacement>();
    const active = new Set<string>();
    const tokens = new Set<string>();
    for (const span of raw) {
      const ref = span.reference;
      if (!ref) continue;
      tokens.add(ref.token);
      const current =
        routing.parents.get(ref.node) === parent && !routing.recovered.has(ref.node)
          ? this.placement(ref.node)
          : undefined;
      let placement: NodePlacement;
      if (current && current.token === ref.token) {
        placement = current;
        active.add(ref.token);
      } else {
        const retained = this.nodes.get(ref.node)?.get(`anchor:${ref.token}`) as
          | NodePlacement
          | undefined;
        if (!retained || retained.token !== ref.token) continue;
        placement = retained;
      }
      positions.set(ref.token, placement);
    }
    const spans = tokens.size
      ? orderTreeSpans(raw, positions, active, tokens, id =>
          this.segments.list(id, true).map(piece => piece.id)
        )
      : raw;
    if (parent === null) {
      for (const id of [...routing.recovered].sort()) {
        spans.push({ value: { node: id }, offset: this.root.length, length: 1, source: null });
      }
    }
    return spans;
  }

  snapshot(): readonly ContentNode[] {
    this.assertActive();
    if (this.rootSnapshot) return this.rootSnapshot;
    const routing = this.routing();
    const visit = (parent: string | null, depth: number): ContentNode[] => {
      if (depth > DEPTH_LIMIT) throw new Error("正文层级超过限制");
      const children: ContentNode[] = [];
      for (const span of this.readSpans(parent, routing)) {
        if (typeof span.value === "string") {
          const previous = children.at(-1);
          const marks = { ...structuredClone(span.attributes), type: "formatted" };
          const previousMarks =
            previous &&
            Object.fromEntries(Object.entries(previous).filter(([key]) => key !== "text"));
          if (
            previous &&
            typeof previous.text === "string" &&
            sharedValueEquals(previousMarks, marks)
          )
            previous.text += span.value;
          else children.push({ ...marks, text: span.value });
        } else {
          const id = span.value.node;
          let node = this.snapshots.get(id);
          if (!node) {
            node = {
              ...structuredClone(this.properties(id).toJSON()),
              ...(this.record(id).get("fields") instanceof Y.Map
                ? structuredClone(this.fields(id).toJSON())
                : {}),
              collabId: id,
              children: visit(id, depth + 1),
            };
            freezeJson(node);
            this.snapshots.set(id, node);
          }
          children.push(node);
        }
      }
      return children.length || parent === null
        ? children
        : [
            {
              ...structuredClone(
                this.record(parent).get("emptyMarks") as Record<string, unknown> | undefined
              ),
              type: "formatted",
              text: "",
            },
          ];
    };
    return (this.rootSnapshot = Object.freeze(visit(null, 0)));
  }

  nodeSnapshot(id: string): ContentNode {
    if (!this.snapshots.has(id)) this.snapshot();
    const node = this.snapshots.get(id);
    if (!node) throw new Error("节点不在可见正文中");
    return node;
  }

  rootBlockId(id: string): string | undefined {
    const parents = this.routing().parents;
    if (!parents.has(id)) return undefined;
    let current = id;
    for (let depth = 0; depth <= DEPTH_LIMIT; depth++) {
      const parent = parents.get(current);
      if (parent === null) return current;
      if (parent === undefined) return undefined;
      current = parent;
    }
    throw new Error("正文层级超过限制");
  }

  read(): ContentNode[] {
    return structuredClone(this.snapshot()) as ContentNode[];
  }

  physicalOffset(parent: string | null, index: number): number {
    return this.textLocation(parent, index).offset;
  }

  private nodeLocation(parent: string | null, index: number) {
    // 首个可见块可能挂在已删除的前置锚点上，开头插入必须位于整个锚点链之前。
    if (index === 0) {
      if (parent === null) return { source: null, offset: 0 };
      const first = this.segments.list(parent)[0];
      if (first) return { source: first.source, offset: first.start };
    }
    return this.textLocation(parent, index);
  }

  textLocation(
    parent: string | null,
    index: number
  ): { source: string | null; offset: number; segment?: string } {
    if (!Number.isSafeInteger(index) || index < 0) throw new Error("正文位置无效");
    let visible = 0;
    for (const span of this.spans(parent)) {
      if (index <= visible + span.length)
        return {
          source: span.source,
          offset: Math.min(this.content(span.source).length, span.offset + index - visible),
          segment: span.segment,
        };
      visible += span.length;
    }
    if (index !== visible) throw new Error("正文位置超出范围");
    const piece = parent === null ? undefined : this.segments.list(parent).at(-1);
    return {
      source: piece?.source ?? parent,
      offset: piece?.end ?? this.content(parent).length,
      segment: piece?.id,
    };
  }

  visibleOffset(parent: string | null, index: number): number {
    let visible = 0;
    for (const span of this.spans(parent)) {
      if (index <= span.offset) break;
      visible += Math.min(span.length, index - span.offset);
    }
    return visible;
  }

  capturePosition(parent: string, index: number, assoc = 0): Y.RelativePosition {
    const at = this.textLocation(parent, index);
    return Y.createRelativePositionFromTypeIndex(this.content(at.source), at.offset, assoc);
  }

  resolvePosition(position: Y.RelativePosition): { parent: string; offset: number } | null {
    const at = Y.createAbsolutePositionFromRelativePosition(position, this.doc);
    if (!at) return null;
    for (const parent of this.routing().parents.keys()) {
      let visible = 0;
      for (const span of this.spans(parent)) {
        if (
          this.content(span.source) === at.type &&
          at.index >= span.offset &&
          at.index <= span.offset + span.length
        )
          return { parent, offset: visible + at.index - span.offset };
        visible += span.length;
      }
      if (!visible) {
        for (const piece of this.segments.list(parent))
          if (
            this.content(piece.source) === at.type &&
            at.index >= piece.start &&
            at.index <= piece.end
          )
            return { parent, offset: 0 };
      }
    }
    return null;
  }

  private assertStructuralFields(id: string): void {
    const contract = this.contract(id);
    if (contract?.isVoid) throw new Error("原子节点不能默认拆分或合并");
    for (const value of Object.values(this.fields(id).toJSON())) {
      if (value !== "" && value !== null && !(Array.isArray(value) && value.length === 0))
        throw new Error("非空共享字段不能默认拆分或合并");
    }
  }

  splitNode(id: string, index: number, next: ContentNode, origin: unknown): void {
    this.assertStructuralFields(id);
    if (this.properties(id).get(NODE_CONTRACT_PROPERTY) !== next[NODE_CONTRACT_PROPERTY])
      throw new Error("拆分必须保留节点契约");
    const at = this.textLocation(id, index);
    const pieces = this.segments.list(id);
    const part = pieces.findIndex(piece => piece.id === at.segment);
    if (part < 0) throw new Error("拆分位置缺少正文片段");
    const placement = this.placement(id);
    const parent = this.routing().parents.get(id);
    if (parent === undefined) throw new Error("节点不可见");
    let sibling = 0;
    for (const span of this.spans(parent)) {
      sibling += span.length;
      if (typeof span.value !== "string" && span.value.node === id) break;
    }
    const children = this.spans(id).filter(span => typeof span.value !== "string");
    let visible = 0;
    const moved = new Set<string>();
    for (const span of this.spans(id)) {
      if (visible >= index && typeof span.value !== "string") moved.add(span.value.node);
      visible += span.length;
    }
    this.doc.transact(transaction => {
      const target = this.insertNode(next, parent, sibling, origin, true);
      const cut = this.segments.cut(pieces[part], at.offset, transaction);
      this.segments.move([cut, ...pieces.slice(part + 1).map(piece => piece.id)], target);
      const inserted = this.placement(target);
      // 在同源拆段之间补段时，沿用原文字分界排序，不依赖可能被图片替换的空段。
      const shared =
        placement.split &&
        inserted.order?.after === placement.split.after &&
        placement.split.source === pieces[part].source
          ? placement.split
          : undefined;
      this.record(target).set("placement", {
        ...inserted,
        split: {
          after: shared?.after ?? placement.token,
          node: shared?.node ?? id,
          source: pieces[part].source,
          segment: cut,
        },
      });
      for (const span of children) {
        if (typeof span.value !== "string" && moved.has(span.value.node)) {
          const child = span.value.node;
          this.record(child).set("placement", { ...this.placement(child), parent: target });
        }
      }
      this.invalidate({ structural: true, nodes: new Set() });
    }, origin);
  }

  mergeNodes(source: string, target: string, origin: unknown): void {
    if (source === target || this.isDeleted(source) || this.isDeleted(target))
      throw new Error("合并节点无效");
    this.assertStructuralFields(source);
    this.assertStructuralFields(target);
    if (
      this.properties(source).get(NODE_CONTRACT_PROPERTY) !==
      this.properties(target).get(NODE_CONTRACT_PROPERTY)
    )
      throw new Error("不同契约不能默认合并");
    const pieces = this.segments.list(source);
    const children = this.spans(source).flatMap(span =>
      typeof span.value === "string" ? [] : [span.value.node]
    );
    this.doc.transact(() => {
      this.segments.move(
        pieces.map(piece => piece.id),
        target
      );
      this.segments.merge(source, target);
      for (const child of children)
        this.record(child).set("placement", { ...this.placement(child), parent: target });
      const deletion = this.createId();
      this.retainAnchor(source);
      (this.record(source).get("deletions") as Y.Map<boolean>).set(deletion, true);
      this.record(source).set("mergeTarget", { target, deletion });
      this.invalidate({ structural: true, nodes: new Set() });
    }, origin);
  }

  initializeRoot(nodes: readonly ContentNode[]): void {
    this.assertActive();
    if (this.nodes.size || this.root.length) throw new Error("正文根节点已初始化");
    if (!Array.isArray(nodes)) throw new Error("正文根节点无效");
    // 新树没有隐藏锚点或拆分排序，逐块追加时物理末尾就是可见末尾。
    this.doc.transact(() => {
      for (const node of nodes) {
        const end = { source: null, offset: this.root.length };
        this.insertNodeAt(node, null, end, undefined, null, true);
      }
    }, null);
  }

  insertNode(
    node: ContentNode,
    parent: string | null,
    index: number,
    origin: unknown,
    preserveIds = false
  ): string {
    return this.insertNodeAt(
      node,
      parent,
      this.nodeLocation(parent, index),
      this.positionOrder(parent, index),
      origin,
      preserveIds
    );
  }

  private insertNodeAt(
    node: ContentNode,
    parent: string | null,
    location: { source: string | null; offset: number },
    order: NodePlacement["order"],
    origin: unknown,
    preserveIds: boolean
  ): string {
    const ids = new Map<object, string>();
    const allocated = new Set<string>();
    let height = 0;
    let count = [...this.doc.share.keys()]
      .filter(isNodePool)
      .reduce((total, key) => total + this.doc.getMap(key).size, 0);
    const validate = (value: ContentNode, depth: number): void => {
      height = Math.max(height, depth + 1);
      if (depth > DEPTH_LIMIT || ++count > NODE_LIMIT) throw new Error("正文结构超过限制");
      if (
        !value ||
        typeof value !== "object" ||
        Object.getPrototypeOf(value) !== Object.prototype ||
        !Array.isArray(value.children)
      )
        throw new Error("元素节点缺少子节点");
      if (ids.has(value)) throw new Error("节点对象不能出现在多个位置");
      const id =
        preserveIds && typeof value.collabId === "string"
          ? value.collabId
          : this.initializationId();
      if (!id || this.nodes.has(id) || allocated.has(id)) throw new Error("节点身份重复");
      allocated.add(id);
      ids.set(value, id);
      assertJson(Object.fromEntries(Object.entries(value).filter(([key]) => key !== "children")));
      const contract = this.nodeContract(value);
      for (const field of contract?.textFields ?? []) {
        if (value[field] !== undefined && typeof value[field] !== "string")
          throw new Error("声明的文本字段必须是字符串");
      }
      for (const child of value.children) {
        if (typeof child.text === "string" && !own(child, "children")) {
          assertJson(child);
          continue;
        }
        validate(child, depth + 1);
      }
    };
    validate(node, 0);
    this.assertDepth(parent, height);
    if (parent !== null && this.isDeleted(parent)) throw new Error("不能写入已删除节点");

    const creation = this.initializationId();
    const insert = (
      value: ContentNode,
      target: string | null,
      at: number,
      source = target
    ): string => {
      const id = ids.get(value);
      if (id === undefined) throw new Error("导入节点缺少预分配身份");
      const record = new Y.Map<unknown>();
      const properties = new Y.Map<unknown>();
      const content = new Y.XmlText();
      const fields = new Y.Map<unknown>();
      const contract = this.nodeContract(value);
      record.set("properties", properties);
      record.set("content", content);
      record.set("fields", fields);
      record.set("creation", creation);
      record.set("deletions", new Y.Map<boolean>());
      this.nodes.set(id, record);
      this.segments.initialize(id, this.initializationId());
      for (const [key, entry] of Object.entries(value)) {
        if (key !== "children" && key !== "collabId" && !contract?.textFields.includes(key))
          properties.set(key, structuredClone(entry));
      }
      for (const field of contract?.textFields ?? [])
        setSharedValue(fields, field, value[field] ?? "");
      const children = value.children ?? [];
      for (const child of children) {
        if (typeof child.text === "string" && !own(child, "children")) {
          const { text, ...marks } = child;
          if (text) content.insert(content.length, text, marks);
          else if (children.length === 1) record.set("emptyMarks", structuredClone(marks));
        } else insert(child, id, content.length);
      }
      const token = this.initializationId();
      record.set("placement", { parent: target, token });
      this.content(source).insertEmbed(at, { node: id, token });
      return id;
    };
    let result = "";
    this.doc.transact(transaction => {
      const client = this.doc.clientID;
      const clock = Y.getState(this.doc.store, client);
      result = insert(node, parent, location.offset, location.source);
      if (order) this.record(result).set("placement", { ...this.placement(result), order });
      preserveNodeInitialization(transaction, {
        client,
        clock,
        len: Y.getState(this.doc.store, client) - clock,
      });
      this.creations.set(creation, true);
      this.invalidate({ structural: true, nodes: new Set() });
    }, origin);
    return result;
  }

  private positionOrder(
    parent: string | null,
    index: number,
    exclude?: string
  ): NodePlacement["order"] {
    let offset = 0;
    let previous: string | undefined;
    for (const span of this.spans(parent)) {
      if (typeof span.value !== "string" && span.value.node === exclude) continue;
      const next = typeof span.value === "string" ? undefined : span.value.node;
      if (offset === index && previous) {
        const before = next ? this.placement(next) : undefined;
        const after = this.placement(previous);
        if (after.split && before?.split?.after === after.split.after)
          return { after: after.split.after, before: before.token, pinBefore: true };
        if (after.split || after.order || before?.split || before?.order)
          return {
            after: after.token,
            ...(before ? { before: before.token, pinBefore: true } : {}),
          };
        return undefined;
      }
      previous = next;
      offset += span.length;
    }
    if (offset === index && previous) {
      const after = this.placement(previous);
      if (after.split || after.order) return { after: after.token };
    }
    return undefined;
  }

  /** index 是移除原位置之后目标父节点中的可见偏移。 */
  moveNode(id: string, parent: string | null, index: number, origin: unknown): void {
    const record = this.record(id);
    if (this.isDeleted(id)) throw new Error("不能移动已删除节点");
    const routing = this.routing();
    const ancestors = new Set<string>();
    let ancestor = parent;
    while (ancestor !== null) {
      if (ancestor === id || ancestors.has(ancestor)) throw new Error("不能把节点移入自己的后代");
      ancestors.add(ancestor);
      const next = routing.parents.get(ancestor);
      if (next === undefined) throw new Error("目标父节点不可用");
      ancestor = next;
    }
    const spans = this.spans(parent);
    let previous = 0;
    let original: number | undefined;
    for (const span of spans) {
      if (typeof span.value !== "string" && span.value.node === id) original = previous;
      previous += span.length;
    }
    if (original === index && !routing.recovered.has(id)) return;
    const children = new Map<string, string[]>();
    for (const [child, owner] of routing.parents) {
      if (owner !== null) {
        const siblings = children.get(owner) ?? [];
        siblings.push(child);
        children.set(owner, siblings);
      }
    }
    let height = 1;
    const pending: { id: string; depth: number }[] = [{ id, depth: 1 }];
    while (pending.length) {
      const node = pending.pop();
      if (!node) break;
      height = Math.max(height, node.depth);
      for (const child of children.get(node.id) ?? [])
        pending.push({ id: child, depth: node.depth + 1 });
    }
    this.assertDepth(parent, height, routing);
    const adjusted = original !== undefined && index >= original ? index + 1 : index;
    const order = this.positionOrder(parent, index, id);
    this.physicalOffset(parent, adjusted);
    const recover = new Set<string>();
    for (const start of [id, parent]) {
      let current = start;
      while (current !== null) {
        if (current !== id && routing.recovered.has(current)) recover.add(current);
        current = routing.parents.get(current) ?? null;
      }
    }
    // 根部恢复项没有实体位置，放到它后面时只物化必要的前置锚点。
    if (parent === null) {
      let offset = 0;
      for (const span of spans) {
        if (typeof span.value !== "string" && span.value.node === id) continue;
        if (offset >= index) break;
        if (typeof span.value !== "string" && routing.recovered.has(span.value.node))
          recover.add(span.value.node);
        offset += span.length;
      }
    }
    const token = this.createId();
    this.doc.transact(transaction => {
      for (const recovered of [...recover].sort()) {
        const recoveryToken = this.createId();
        const client = this.doc.clientID,
          clock = Y.getState(this.doc.store, client);
        this.root.insertEmbed(this.root.length, { node: recovered, token: recoveryToken });
        preserveNodeInitialization(transaction, {
          client,
          clock,
          len: Y.getState(this.doc.store, client) - clock,
        });
        this.record(recovered).set("placement", { parent: null, token: recoveryToken });
      }
      this.cachedRouting = undefined;
      const at = this.nodeLocation(parent, adjusted);
      const client = this.doc.clientID,
        clock = Y.getState(this.doc.store, client);
      this.content(at.source).insertEmbed(at.offset, { node: id, token });
      preserveNodeInitialization(transaction, {
        client,
        clock,
        len: Y.getState(this.doc.store, client) - clock,
      });
      this.retainAnchor(id);
      record.set("placement", { parent, token, ...(order ? { order } : {}) });
      this.invalidate({ structural: true, nodes: new Set() });
    }, origin);
  }

  removeNode(id: string, origin: unknown): void {
    this.removeNodes([id], origin);
  }

  /** 只删除调用方观察到的集合，不在接收端重新扩展子树。 */
  removeNodes(ids: readonly string[], origin: unknown): string | undefined {
    const targets = [...new Set(ids)].map(id => {
      const deletions = this.record(id).get("deletions");
      if (!(deletions instanceof Y.Map)) throw new Error("节点删除状态无效");
      return deletions as Y.Map<boolean>;
    });
    if (!targets.length) return;
    const deletion = this.createId();
    this.doc.transact(() => {
      for (const id of ids) this.retainAnchor(id);
      for (const target of targets) target.set(deletion, true);
      this.invalidate({ structural: true, nodes: new Set() });
    }, origin);
    return deletion;
  }

  /** 只撤回该操作自己的删除标记，并保留其他协作者留下的标记。 */
  restoreRemoval(ids: readonly string[], deletion: string, origin: unknown): boolean {
    const marks = ids.map(id => this.nodes.get(id)?.get("deletions"));
    if (!marks.every((mark): mark is Y.Map<boolean> => mark instanceof Y.Map && mark.has(deletion)))
      return false;
    this.doc.transact(() => {
      for (const mark of marks) mark.delete(deletion);
      this.invalidate({ structural: true, nodes: new Set() });
    }, origin);
    return true;
  }

  setProperties(id: string, changes: Record<string, unknown>, origin: unknown): void {
    assertJson(
      Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined))
    );
    if (["children", "collabId", "text", NODE_CONTRACT_PROPERTY].some(key => own(changes, key)))
      throw new Error("不能通过属性补丁修改结构或身份");
    const contract = this.contract(id);
    if (contract?.textFields.some(field => own(changes, field)))
      throw new Error("文本字段必须通过文本绑定或有修订校验的替换修改");
    if (contract && own(changes, "type") && changes.type !== contract.type)
      throw new Error("节点类型必须通过块转换修改");
    const properties = this.properties(id);
    this.doc.transact(() => {
      for (const [key, value] of Object.entries(changes)) {
        if (value === undefined) properties.delete(key);
        else properties.set(key, structuredClone(value));
      }
      this.invalidate({ structural: false, nodes: new Set([id]) });
    }, origin);
  }

  convertNode(
    id: string,
    targetId: string,
    changes: Record<string, unknown>,
    origin: unknown
  ): void {
    const previous = this.contract(id);
    const target = this.contracts.get(targetId);
    if (!previous || !target || target.domain !== "editor-node") throw new Error("缺少块转换契约");
    if (
      previous.type === target.type &&
      targetId !== this.properties(id).get(NODE_CONTRACT_PROPERTY)
    )
      throw new Error("普通编辑不支持同类型数据版本变化");
    if (
      previous.kind !== target.kind ||
      previous.isVoid !== target.isVoid ||
      !sharedValueEquals(previous.textFields, target.textFields)
    )
      throw new Error("该块转换会改变共享内容结构，不能直接执行");
    const { type, ...attributes } = changes;
    if (type !== undefined && type !== target.type) throw new Error("目标类型与契约不匹配");
    assertJson(
      Object.fromEntries(Object.entries(attributes).filter(([, value]) => value !== undefined))
    );
    if (
      ["children", "collabId", "text", NODE_CONTRACT_PROPERTY, ...target.textFields].some(key =>
        own(attributes, key)
      )
    )
      throw new Error("块转换不能覆盖身份或共享文本");
    this.doc.transact(() => {
      this.properties(id).set("type", target.type);
      this.properties(id).set(NODE_CONTRACT_PROPERTY, targetId);
      this.setProperties(id, attributes, origin);
    }, origin);
  }

  insertText(
    id: string,
    index: number,
    text: string,
    origin: unknown,
    marks?: Record<string, unknown>
  ): void {
    if (typeof text !== "string") throw new Error("文本无效");
    if (marks) assertJson(marks);
    const at = this.textLocation(id, index);
    this.doc.transact(() => {
      const emptyMarks = this.record(id).get("emptyMarks") as Record<string, unknown> | undefined;
      const attributes = marks ?? (this.spans(id).length === 0 ? emptyMarks : undefined);
      this.content(at.source).insert(at.offset, text, attributes);
      this.invalidate({ structural: false, nodes: new Set([id]) });
    }, origin);
  }

  deleteText(id: string, index: number, length: number, origin: unknown): void {
    const ranges = this.textRanges(id, index, length);
    const spans = this.spans(id);
    const last = spans.at(-1);
    this.doc.transact(() => {
      ranges.sort(
        (a, b) => String(a.source).localeCompare(String(b.source)) || b.offset - a.offset
      );
      for (const range of ranges) this.content(range.source).delete(range.offset, range.length);
      if (length && spans.reduce((sum, span) => sum + span.length, 0) === length)
        this.record(id).set("emptyMarks", structuredClone(last?.attributes ?? {}));
      this.invalidate({ structural: false, nodes: new Set([id]) });
    }, origin);
  }

  /** 目标偏移以移除源文字后的内容为准。 */
  moveText(
    source: string,
    start: number,
    target: string,
    index: number,
    length: number,
    origin: unknown
  ): void {
    if (!length || (source === target && start === index)) return;
    this.textRanges(source, start, length);
    const destination = source === target && index > start ? index + length : index;
    this.physicalOffset(target, destination);
    const cut = (parent: string, offset: number, transaction: Y.Transaction) => {
      const at = this.textLocation(parent, offset);
      const segment = this.segments.list(parent).find(piece => piece.id === at.segment);
      if (!segment) throw new Error("移动位置缺少正文片段");
      return this.segments.cut(segment, at.offset, transaction);
    };
    this.doc.transact(transaction => {
      const end = cut(source, start + length, transaction);
      const first = cut(source, start, transaction);
      const after = cut(target, destination, transaction);
      const sourcePieces = this.segments.list(source).map(piece => piece.id);
      const firstIndex = sourcePieces.indexOf(first);
      const endIndex = sourcePieces.indexOf(end);
      const moved = sourcePieces.slice(firstIndex, endIndex);
      if (source === target) {
        const afterIndex = sourcePieces.indexOf(after);
        const reordered =
          index > start
            ? [
                ...sourcePieces.slice(endIndex, afterIndex),
                ...moved,
                ...sourcePieces.slice(afterIndex),
              ]
            : [
                ...moved,
                ...sourcePieces.slice(afterIndex, firstIndex),
                ...sourcePieces.slice(endIndex),
              ];
        this.segments.move(reordered, target);
      } else {
        const targetPieces = this.segments.list(target).map(piece => piece.id);
        // 末端分界继承被移走的片段，需要显式保留源节点的后缀。
        this.segments.move(sourcePieces.slice(endIndex), source);
        this.segments.move([...moved, ...targetPieces.slice(targetPieces.indexOf(after))], target);
      }
      this.invalidate({ structural: true, nodes: new Set() });
    }, origin);
  }

  formatText(
    id: string,
    index: number,
    length: number,
    marks: Record<string, unknown>,
    origin: unknown
  ): void {
    assertJson(marks);
    const ranges = this.textRanges(id, index, length);
    this.doc.transact(() => {
      if (!length && !this.spans(id).length) {
        const attributes = {
          ...(this.record(id).get("emptyMarks") as Record<string, unknown> | undefined),
        };
        for (const [key, value] of Object.entries(marks)) {
          if (value === null) delete attributes[key];
          else attributes[key] = value;
        }
        this.record(id).set("emptyMarks", attributes);
      }
      for (const range of ranges)
        this.content(range.source).format(range.offset, range.length, marks);
      this.invalidate({ structural: false, nodes: new Set([id]) });
    }, origin);
  }

  private textRanges(
    id: string,
    index: number,
    length: number
  ): { source: string | null; offset: number; length: number }[] {
    if (!Number.isSafeInteger(length) || length < 0) throw new Error("文本长度无效");
    this.physicalOffset(id, index);
    this.physicalOffset(id, index + length);
    const ranges: { source: string | null; offset: number; length: number }[] = [];
    let visible = 0;
    for (const span of this.spans(id)) {
      const start = Math.max(index, visible);
      const end = Math.min(index + length, visible + span.length);
      if (start < end) {
        if (typeof span.value !== "string") throw new Error("文本操作不能跨过元素节点");
        ranges.push({
          source: span.source,
          offset: span.offset + start - visible,
          length: end - start,
        });
      }
      visible += span.length;
    }
    return ranges;
  }
}

function freezeJson(value: unknown): void {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const entry of Object.values(value)) freezeJson(entry);
}

function assertJson(value: unknown, depth = 0): void {
  if (depth > DEPTH_LIMIT) throw new Error("数据层级超过限制");
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number" && Number.isFinite(value)) return;
  if (Array.isArray(value)) {
    for (const entry of value) assertJson(entry, depth + 1);
    return;
  }
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    for (const [key, entry] of Object.entries(value)) {
      if (["__proto__", "constructor", "prototype"].includes(key)) throw new Error("数据属性无效");
      assertJson(entry, depth + 1);
    }
    return;
  }
  throw new Error("节点数据必须是有限 JSON");
}
