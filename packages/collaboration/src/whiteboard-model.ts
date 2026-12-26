import { canUpgradeColumnContract } from "./column-contract-upgrade";
import { WhiteboardStructure, WhiteboardStructureDraft } from "./whiteboard-structure";
import { capturePreparedUpdate } from "./whiteboard-prepared-update";
import { WhiteboardPresentations } from "./whiteboard-presentation";
import { isContentEntityReference } from "@tau/db-schema/content-identities";
import * as Y from "yjs";
import {
  CONTENT_CONTRACT_VERSION,
  assertPreparedContract,
  contentContractChecks,
  type PreparedWhiteboardContract,
  type PreparedContentContract,
  validateContentContracts,
  type ContentContractDictionary,
  type DataContract,
  type WhiteboardElementContract,
} from "@tau/db-schema/content-contracts";
import { NodeTree, type NodeTextEdit } from "./node-tree";
import { validateNodeTreeWithContracts } from "./node-document";
import {
  createNodeTreeHistory,
  preserveNodeInitialization,
  nodeInitializationRanges,
  NodeTreeHistory,
  type NodeTreeHistoryOptions,
} from "./node-tree-history";
import { WHITEBOARD_LIMITS, assertWhiteboardBudget } from "./model-limits";
import {
  assertWhiteboardDataPatch,
  assertWhiteboardJson,
  hasSmallScalarFields,
} from "./whiteboard-contract";
import { sharedValueEquals } from "./shared-values";
import { waitForDocumentInput } from "./remote-updates";
import {
  hasWhiteboardRecords,
  patchWhiteboardRecords,
  readWhiteboardData,
} from "./whiteboard-data-records";
import {
  canContainWhiteboardElement,
  projectWhiteboardRouting,
  sameWhiteboardParent,
  whiteboardParentKey,
  type WhiteboardRouteNode,
  type WhiteboardRouting,
} from "./whiteboard-projection";
import type {
  WhiteboardAnchor,
  WhiteboardData,
  WhiteboardElementSnapshot,
  WhiteboardFieldBindings,
  WhiteboardGeometry,
  WhiteboardModelCommand,
  WhiteboardParent,
  WhiteboardPlacement,
  WhiteboardReference,
  WhiteboardSnapshot,
  WhiteboardTextEdit,
} from "./whiteboard-types";

function installContracts(
  transaction: Y.Transaction,
  additions: ReadonlyMap<string, DataContract>,
  contracts: Y.Map<DataContract>
) {
  const doc = transaction.doc;
  const client = doc.clientID,
    clock = Y.getState(doc.store, client);
  for (const [id, contract] of additions) contracts.set(id, contract);
  preserveNodeInitialization(transaction, {
    client,
    clock,
    len: Y.getState(doc.store, client) - clock,
  });
}

function emptyTransaction(transaction: Y.Transaction) {
  return (
    !transaction.changed.size &&
    !transaction.deleteSet.clients.size &&
    transaction.afterState.size === transaction.beforeState.size &&
    [...transaction.afterState].every(
      ([client, clock]) => transaction.beforeState.get(client) === clock
    )
  );
}

const PROFILE = "whiteboard-w1-v1";
const remoteOrigin = Object.freeze({ kind: "whiteboard-remote" });
const identifier = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
const encoder = new TextEncoder();
const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length;
const uuid = () => crypto.randomUUID();
const nodePool = (name: string) =>
  name === "node-tree:nodes" || /^node-tree:roots:[A-Za-z0-9][A-Za-z0-9._-]*:nodes$/.test(name);
function keys(value: unknown, allowed: readonly string[]): void {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
    Reflect.ownKeys(value).some(key => typeof key !== "string" || !allowed.includes(key))
  )
    throw new Error("白板命令包含无效属性");
}
function id(value: unknown): asserts value is string {
  if (!identifier(value)) throw new Error("白板身份无效");
}
export function assertWhiteboardGeometry(value: WhiteboardGeometry): void {
  keys(value, ["x", "y", "width", "height", "rotation"]);
  if (
    [value.x, value.y, value.width, value.height, value.rotation].some(
      number => typeof number !== "number" || !Number.isFinite(number)
    ) ||
    value.width < 0 ||
    value.height < 0
  )
    throw new Error("白板几何无效");
}
function frozen<T>(value: T, reused?: ReadonlySet<object>): T {
  if (value && typeof value === "object" && !reused?.has(value)) {
    for (const child of Object.values(value)) frozen(child, reused);
    Object.freeze(value);
  }
  return value;
}
interface PlannedCommand {
  command: WhiteboardModelCommand;
  id: string;
  token: string;
  creation: string;
  roots: Record<string, string>;
  bodyRoot: string;
}

function isScalarPatch(patch: unknown): boolean {
  return (
    !!patch &&
    typeof patch === "object" &&
    !Array.isArray(patch) &&
    Object.values(patch).every(value => value === null || typeof value !== "object")
  );
}

function isLocalPatch(command: WhiteboardModelCommand) {
  switch (command.type) {
    case "move_node":
      return true;
    case "edit_text":
      return command.edit.remove === 0 && !!command.edit.text;
    case "set_data":
      return !Object.hasOwn(command, "unset") && isScalarPatch(command.patch);
    case "set_node":
      return (
        Object.keys(command.patch).length === 1 &&
        (!!command.patch.geometry || isScalarPatch(command.patch.style))
      );
    default:
      return false;
  }
}

/** 纯协作模型；宿主负责权限、耐久会话和插件版本保护，模型不连接画布。 */
export class WhiteboardModel {
  readonly presentations: WhiteboardPresentations;
  readonly pages: Y.Map<Y.Map<unknown>>;
  readonly pageOrder: Y.Array<WhiteboardReference>;
  readonly elements: Y.Map<Y.Map<unknown>>;
  readonly orders: Y.Map<Y.Array<WhiteboardReference>>;
  readonly strings: Y.Map<Y.Text>;
  readonly creations: Y.Map<boolean>;
  readonly contracts: Y.Map<DataContract>;
  readonly title: Y.Text;
  private readonly meta: Y.Map<unknown>;
  private readonly trees = new Map<string, NodeTree>();
  private readonly histories = new Set<NodeTreeHistory>();
  private disposed = false;
  private revision = 0;
  private snapshot?: WhiteboardSnapshot;
  private geometryValues = new WeakSet<WhiteboardGeometry>();
  private translationBudget?: { revision: number; rootCount: number; upperBytes: number };
  private structure?: WhiteboardStructure;
  private structureAttempt = -1;
  private preparedMoves?: Map<PlannedCommand, { at: number; page: string }>;
  private pending?: Uint8Array;
  /** 缺依赖期间复用已提交状态的编码，每份输入仍在独立候选上校验。 */
  private pendingBase?: Uint8Array;
  private queuedBytes = 0;
  private incoming: Promise<unknown> = Promise.resolve();
  private readonly changed = (transaction: Y.Transaction) => {
    if (emptyTransaction(transaction)) return;
    this.revision++;
    this.snapshot = undefined;
    this.pendingBase = undefined;
  };

  /** 首次打开时新文档本身就是隔离候选。校验通过前不向画布、历史或订阅者发布。 */
  static async openCheckpoint(state: Uint8Array) {
    if (!(state instanceof Uint8Array)) throw new Error("白板基线必须是二进制");
    assertWhiteboardBudget({ documentBytes: state.byteLength });
    const doc = new Y.Doc({ gc: false });
    const model = new WhiteboardModel(doc);
    try {
      Y.applyUpdate(doc, state, remoteOrigin);
      if (doc.store.pendingStructs || doc.store.pendingDs) throw new Error("白板基线不完整");
      const verified = await model.validateAndEncode();
      model.translationBudget = {
        revision: model.revision,
        rootCount: doc.share.size,
        upperBytes: verified.byteLength,
      };
      model.attachRoots();
      return model;
    } catch (error) {
      doc.destroy();
      throw error;
    }
  }

  constructor(readonly doc: Y.Doc) {
    if (doc.isDestroyed) throw new Error("白板文档已释放");
    this.meta = doc.getMap("whiteboard:meta");
    this.pages = doc.getMap("whiteboard:pages");
    this.pageOrder = doc.getArray("whiteboard:page-order");
    this.elements = doc.getMap("whiteboard:elements");
    this.orders = doc.getMap("whiteboard:orders");
    this.strings = doc.getMap("whiteboard:strings");
    this.creations = doc.getMap("whiteboard:creations");
    this.presentations = new WhiteboardPresentations(doc, this.creations);
    this.contracts = doc.getMap("node-tree:contracts");
    this.title = doc.getText("whiteboard:title");
    // 空文档只建立本机类型，协议标记随首次命令发布。
    if (this.meta.has("profile") && this.meta.get("profile") !== PROFILE)
      throw new Error("白板模型格式不支持");
    doc.on("afterTransaction", this.changed);
    doc.on("destroy", this.dispose);
  }
  private active(): void {
    if (this.disposed || this.doc.isDestroyed) throw new Error("白板文档已释放");
  }
  readonly dispose = (): void => {
    if (this.disposed) return;
    this.disposed = true;
    this.doc.off("afterTransaction", this.changed);
    this.doc.off("destroy", this.dispose);
    this.trees.forEach(tree => tree.dispose());
    this.trees.clear();
    this.histories.clear();
    this.snapshot = undefined;
    this.structure = undefined;
    this.pending = undefined;
    this.pendingBase = undefined;
  };
  private record(pool: Y.Map<Y.Map<unknown>>, target: string): Y.Map<unknown> {
    this.active();
    id(target);
    const record = pool.get(target);
    if (!(record instanceof Y.Map)) throw new Error("白板目标不存在");
    return record;
  }
  private visible(record: Y.Map<unknown>): boolean {
    const creation = record.get("creation"),
      deletions = record.get("deletions");
    if (typeof creation !== "string" || !(deletions instanceof Y.Map))
      throw new Error("白板可见性状态无效");
    id(creation);
    for (const [deletion, value] of deletions) {
      id(deletion);
      if (value !== true) throw new Error("白板删除标记无效");
    }
    return this.creations.get(creation) === true && deletions.size === 0;
  }
  private live(pool: Y.Map<Y.Map<unknown>>, target: string): Y.Map<unknown> {
    const record = this.record(pool, target);
    if (!this.visible(record)) throw new Error("白板目标已删除");
    return record;
  }
  private contract(record: Y.Map<unknown>): WhiteboardElementContract {
    const identity = record.get("identity") as { type: string; contractId: string } | undefined;
    const contract = identity && this.contracts.get(identity.contractId);
    if (
      !contract ||
      contract.format !== CONTENT_CONTRACT_VERSION ||
      contract.domain !== "whiteboard-element" ||
      contract.type !== identity?.type
    )
      throw new Error("白板元素契约无效");
    return contract;
  }
  private bindings(record: Y.Map<unknown>): WhiteboardFieldBindings {
    const bindings = record.get("fieldBindings") as WhiteboardFieldBindings;
    if (!bindings || !bindings.data) throw new Error("白板文字绑定无效");
    return bindings;
  }
  private hasRichTextRoot(rootId: string): boolean {
    const prefix = rootId === "content" ? "node-tree" : `node-tree:roots:${rootId}`;
    return this.doc.share.has(`${prefix}:nodes`);
  }
  private root(rootId: string): NodeTree {
    let tree = this.trees.get(rootId);
    if (!tree) {
      tree = new NodeTree(this.doc, { rootId });
      this.trees.set(rootId, tree);
      for (const history of this.histories) {
        if (history.isDisposed) this.histories.delete(history);
        else tree.attachUndoManager(history);
      }
    }
    return tree;
  }
  private attachRoots(): void {
    for (const record of this.elements.values()) {
      const body = this.bindings(record).body;
      if (body?.mode === "richtext" && this.hasRichTextRoot(body.rootId)) this.root(body.rootId);
    }
  }
  createUndoManager(options: NodeTreeHistoryOptions): NodeTreeHistory {
    this.active();
    const history = createNodeTreeHistory(
      [
        this.presentations.records,
        this.presentations.order,
        this.pages,
        this.pageOrder,
        this.elements,
        this.orders,
        this.strings,
        this.creations,
        this.title,
      ],
      options
    );
    this.attachUndoManager(history);
    return history;
  }
  attachUndoManager(history: NodeTreeHistory): void {
    this.active();
    if (!(history instanceof NodeTreeHistory)) throw new Error("白板必须使用公共历史入口");
    history.assertActive(this.doc);
    this.attachRoots();
    history.attach([
      this.presentations.records,
      this.presentations.order,
      this.pages,
      this.pageOrder,
      this.elements,
      this.orders,
      this.strings,
      this.creations,
      this.title,
      ...[...this.trees.values()].flatMap(tree => [
        tree.nodes,
        tree.root,
        tree.creations,
        tree.segments.records,
      ]),
    ]);
    this.histories.add(history);
  }
  /** 返回宿主内部共享根；插件只能经后续文本绑定接入，不能直接访问 Yjs。 */
  text(target: string, field: string | null = null): Y.Text {
    const bindings = this.bindings(this.live(this.elements, target));
    const rootId =
      field === null
        ? bindings.body?.mode === "plain"
          ? bindings.body.rootId
          : undefined
        : bindings.data[field];
    const text = rootId && this.strings.get(rootId);
    if (!(text instanceof Y.Text)) throw new Error("白板字符串字段未声明");
    return text;
  }
  richText(target: string): NodeTree {
    const body = this.bindings(this.live(this.elements, target)).body;
    if (body?.mode !== "richtext") throw new Error("白板富文本槽未声明");
    return this.root(body.rootId);
  }

  async installContracts(dictionary: ContentContractDictionary): Promise<void> {
    this.active();
    const input = structuredClone(dictionary);
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = this.contracts.toJSON();
      for (const [key, value] of Object.entries(input))
        if (this.contracts.has(key) && !sharedValueEquals(current[key], value))
          throw new Error("已有契约不能修改");
      const checked = await validateContentContracts({ ...current, ...input });
      this.active();
      if (!sharedValueEquals(current, this.contracts.toJSON())) continue;
      const trial = this.clone();
      try {
        trial.doc.transact(() => {
          for (const [key, value] of Object.entries(checked))
            if (!trial.contracts.has(key)) trial.contracts.set(key, value);
        });
        trial.assertBudget();
      } finally {
        trial.dispose();
        trial.doc.destroy();
      }
      this.doc.transact(() => {
        for (const [key, value] of Object.entries(checked))
          if (!this.contracts.has(key)) this.contracts.set(key, structuredClone(value));
      }, remoteOrigin);
      return;
    }
    throw new Error("契约目录已变化，请重试");
  }

  private clone(useLocalClient = true, state = Y.encodeStateAsUpdateV2(this.doc)): WhiteboardModel {
    const doc = new Y.Doc({ gc: false });
    // V2 只用于进程内复制；持久化、传输和容量核算继续使用 V1。
    Y.applyUpdateV2(doc, state);
    // 空共享根不进入 Yjs 编码，但已保留的根仍占用本机准入额度。
    for (const name of [...this.doc.share.keys()].filter(nodePool)) doc.getMap(name);
    if (useLocalClient) doc.clientID = this.doc.clientID;
    return new WhiteboardModel(doc);
  }
  /** 独立候选复用同一已验证状态，索引集合独立，正文快照保持不可变。 */
  forkPreparedBaseline(): WhiteboardModel {
    this.active();
    if (
      this.doc._transaction ||
      this.doc._transactionCleanups.length ||
      this.doc.store.pendingStructs ||
      this.doc.store.pendingDs
    )
      throw new Error("白板尚不能分叉准备候选");
    const fork = this.clone(false),
      proof = this.translationBudget,
      base = this.structure;
    if (
      proof &&
      proof.revision === this.revision &&
      proof.rootCount === this.doc.share.size &&
      !this.doc.gc
    ) {
      fork.translationBudget = {
        ...proof,
        revision: fork.revision,
        rootCount: fork.doc.share.size,
      };
      if (base?.revision === this.revision) {
        const structure = new WhiteboardStructure(base.snapshot, fork.revision);
        base.roots.forEach(root => structure.roots.add(root));
        base.references.forEach(reference => structure.references.add(reference));
        fork.structure = structure;
      }
    }
    return fork;
  }
  /** 可信绑定在隔离候选执行写操作；不能把闭包交给插件或在其中产生外部副作用。 */
  preflight(write: (candidate: WhiteboardModel) => void): void {
    this.active();
    const candidate = this.clone();
    try {
      write(candidate);
      candidate.validateState();
    } finally {
      candidate.dispose();
      candidate.doc.destroy();
    }
  }

  /** 历史时钟和 redone 链属于本机状态，不能只复制正文便声称验证了撤销。 */
  preflightHistory(history: NodeTreeHistory, direction: "undo" | "redo"): void {
    history.assertActive(this.doc);
    this.preflight(candidate => {
      candidate.doc.transact(transaction => {
        for (const structs of this.doc.store.clients.values()) {
          for (const item of structs) {
            if (!(item instanceof Y.Item) || !item.redone) continue;
            const copy = Y.getItemCleanStart(transaction, item.id);
            Y.getItemCleanEnd(
              transaction,
              candidate.doc.store,
              Y.createID(item.id.client, item.id.clock + item.length - 1)
            );
            copy.redone = Y.createID(item.redone.client, item.redone.clock);
          }
        }
      });
      const copy = candidate.createUndoManager({
        trackedOrigins: new Set(history.trackedOrigins),
        captureTimeout: 0,
      });
      const cloneStack = (stack: typeof history.undoStack) =>
        stack.map(item => ({
          insertions: structuredClone(item.insertions),
          deletions: structuredClone(item.deletions),
          meta: new Map(item.meta),
        }));
      copy.undoStack = cloneStack(history.undoStack);
      copy.redoStack = cloneStack(history.redoStack);
      try {
        copy[direction]();
      } finally {
        copy.destroy();
      }
    });
  }
  private preparedAdditions(
    prepared: readonly (PreparedWhiteboardContract | PreparedContentContract)[]
  ) {
    const additions = new Map<string, DataContract>();
    for (const entry of prepared) {
      assertPreparedContract(entry);
      const previous = this.contracts.get(entry.id);
      if (previous && !sharedValueEquals(previous, entry.contract))
        throw new Error("已有契约不能修改");
      if (!previous) additions.set(entry.id, entry.contract);
    }
    if (additions.size)
      contentContractChecks({ ...this.contracts.toJSON(), ...Object.fromEntries(additions) });
    return additions;
  }
  withPreparedContracts(
    prepared: readonly (PreparedWhiteboardContract | PreparedContentContract)[],
    write: (model: WhiteboardModel) => void,
    origin: unknown
  ): void {
    this.active();
    if (this.doc.store.pendingStructs || this.doc.store.pendingDs)
      throw new Error("白板缺少先行结构");
    const additions = this.preparedAdditions(prepared);
    this.preflight(candidate => {
      for (const [id, contract] of additions) candidate.contracts.set(id, contract);
      write(candidate);
    });
    this.doc.transact(transaction => {
      installContracts(transaction, additions, this.contracts);
      write(this);
    }, origin);
  }
  /** 同次粘贴的多个 Slate 操作共用正文候选；已有契约和未变的白板结构沿用基线校验。 */
  tryLocalBodyStructure(
    target: string,
    prepared: readonly (PreparedWhiteboardContract | PreparedContentContract)[],
    write: (tree: NodeTree) => void,
    origin: object
  ): { isolated: boolean } | undefined {
    this.active();
    const proof = this.translationBudget;
    if (
      !proof ||
      this.doc.gc ||
      this.doc._transaction ||
      this.doc._transactionCleanups.length ||
      this.doc.store.pendingStructs ||
      this.doc.store.pendingDs ||
      proof.revision !== this.revision ||
      proof.rootCount !== this.doc.share.size ||
      this.structure?.revision !== this.revision ||
      !this.structure.nodes.has(target)
    )
      return;

    const tree = this.richText(target);
    let upperBytes = 0;
    const additions = this.preparedAdditions(prepared);
    for (const contract of additions.values()) if (contract.domain !== "editor-node") return;
    const edit = (candidate: NodeTree) => {
      if (additions.size)
        candidate.doc.transact(tx => installContracts(tx, additions, candidate.contracts));
      write(candidate);
    };
    tree.commitCheckedStructure(edit, origin, (candidate, tx, update) => {
      const roots = new Set<unknown>([
        candidate.nodes,
        candidate.root,
        candidate.creations,
        candidate.segments.records,
      ]);
      for (const [changed, keys] of tx.changed) {
        if (Object.is(changed, candidate.contracts)) {
          for (const key of keys)
            if (
              !key ||
              !additions.has(key) ||
              !sharedValueEquals(candidate.contracts.get(key), additions.get(key))
            )
              throw new Error("正文编辑不能修改未授权的契约");
          continue;
        }
        let root = changed;
        while (root.parent) root = root.parent;
        if (!roots.has(root)) throw new Error("正文编辑超出当前节点范围");
      }
      candidate.snapshot();
      // 节点池数量不变，保留其他正文（包括墓碑）的节点用量。
      let richTextNodes = candidate.nodes.size - tree.nodes.size;
      for (const name of this.doc.share.keys())
        if (nodePool(name)) richTextNodes += this.doc.getMap(name).size;
      // V1 按客户端独立编码。保留原整板上界，再计入完整局部记录（含拆分）与本次增量的删除区间。
      upperBytes =
        Y.encodeStateAsUpdate(candidate.doc).byteLength + proof.upperBytes + update.byteLength;
      if (
        upperBytes > WHITEBOARD_LIMITS.documentBytes ||
        richTextNodes > WHITEBOARD_LIMITS.richTextNodes
      ) {
        // 接近额度时只回放本次已检查的增量，不能提交候选中的时钟占位。
        const trial = this.clone(false);
        try {
          Y.applyUpdate(trial.doc, update);
          if (trial.doc.store.pendingStructs || trial.doc.store.pendingDs)
            throw new Error("正文候选缺少先行结构");
          upperBytes = Y.encodeStateAsUpdate(trial.doc).byteLength;
          trial.assertBudget(upperBytes);
        } finally {
          trial.dispose();
          trial.doc.destroy();
        }
      }
      if (this.revision !== proof.revision || this.doc.share.size !== proof.rootCount)
        throw new Error("正文提交期间白板状态已变化，请重试");
    });
    const isolated =
      upperBytes > 0 &&
      this.revision === proof.revision + 1 &&
      this.doc.share.size === proof.rootCount;
    if (isolated) {
      this.translationBudget = { ...proof, revision: this.revision, upperBytes };
      this.publishBodyStructure(target, proof.revision);
    }
    return { isolated };
  }

  /** 普通文本只修改已有段落的字符；结构变更、复杂标记与容量临界由完整候选处理。 */
  tryLocalBodyEdit(
    target: string,
    edit: NodeTextEdit,
    origin: object
  ): { isolated: boolean } | undefined {
    this.active();
    if (
      !this.translationBudget ||
      this.doc.gc ||
      this.doc._transaction ||
      this.doc._transactionCleanups.length ||
      this.doc.store.pendingStructs ||
      this.doc.store.pendingDs ||
      !edit.text.length ||
      edit.text.length > 4096
    )
      return;
    // 字符准入只需要容量证明；结构投影留给下一次结构操作准备。
    if (
      this.translationBudget.revision !== this.revision ||
      this.translationBudget.rootCount !== this.doc.share.size
    )
      this.prepareLocalTranslations();
    const proof = this.translationBudget;
    if (!proof) return;
    const tree = this.richText(target);
    const pieces = tree.segments.list(edit.nodeId);
    if (pieces.length !== 1 || pieces[0].source !== edit.nodeId) return;
    const content = tree.content(edit.nodeId);
    if (pieces[0].start !== 0 || pieces[0].end !== content.length) return;
    const scalarMark = (value: unknown) =>
      value == null || ["string", "boolean", "number"].includes(typeof value);
    const marks = Object.entries(edit.marks);
    if (marks.some(([, value]) => !scalarMark(value))) return;
    let formatBytes = bytes(edit.marks) + 64 * marks.length;
    let items = 0;
    let tail: Y.Item | undefined;
    for (let item = content._start; item; item = item.right) {
      if (++items > 256) return;
      if (item.deleted) continue;
      if (item.content instanceof Y.ContentString) {
        if (!item.right && item.id.client === this.doc.clientID) tail = item;
        continue;
      }
      if (!(item.content instanceof Y.ContentFormat) || !scalarMark(item.content.value)) return;
      formatBytes += bytes([item.content.key, item.content.value]) + 64;
    }
    // 每个物理项预留分裂引用、格式边界和删除区间的编码空间。临界时回退精确编码。
    const upperBytes = proof.upperBytes + 4 * (edit.text.length + formatBytes) + 128 * (items + 8);
    if (upperBytes > WHITEBOARD_LIMITS.documentBytes) return;
    const oldLength = tail?.length ?? 0;
    const atEnd = edit.offset === content.length;
    const transaction = this.doc.transact(transaction => {
      if (
        transaction.changed.size ||
        transaction.deleteSet.clients.size ||
        this.revision !== proof.revision ||
        this.doc.share.size !== proof.rootCount
      )
        throw new Error("文本提交期间白板状态已变化，请重试");
      if (edit.action === "insert")
        tree.insertText(edit.nodeId, edit.offset, edit.text, origin, edit.marks);
      else tree.deleteText(edit.nodeId, edit.offset, edit.text.length, origin);
      return transaction;
    }, origin);
    const isolated =
      this.revision === proof.revision + 1 && this.doc.share.size === proof.rootCount;
    if (isolated) {
      // V1 合并到已有字符串末项时，只增长 UTF-8 数据和长度前缀。准入仍使用上面的完整保守上界。
      const merged =
        atEnd &&
        tail &&
        edit.action === "insert" &&
        !tail.right &&
        !tail.deleted &&
        tail.length === oldLength + edit.text.length &&
        transaction.beforeState.get(tail.id.client) === tail.id.clock + oldLength &&
        transaction.changed.size === 1 &&
        Object.is(transaction.changed.keys().next().value, content) &&
        !transaction.deleteSet.clients.size &&
        transaction.afterState.size === transaction.beforeState.size &&
        [...transaction.afterState].every(
          ([client, end]) =>
            end ===
            (transaction.beforeState.get(client) ?? 0) +
              (client === tail.id.client ? edit.text.length : 0)
        );
      this.translationBudget = {
        ...proof,
        upperBytes: merged ? proof.upperBytes + 4 * edit.text.length + 10 : upperBytes,
        revision: this.revision,
      };
      // 页根的独立文本框由画布直接替换，避免每次键入扫描同页其余元素。
      const base = this.structure;
      if (base?.parents.get(target)?.kind !== "page" || base.nodes.get(target)?.children.length)
        this.publishBodyStructure(target, proof.revision);
    }
    return { isolated };
  }

  private publishBodyStructure(target: string, previousRevision: number) {
    const base = this.structure;
    if (base?.revision !== previousRevision || !base.nodes.has(target)) return;
    const draft = new WhiteboardStructureDraft(base);
    draft.patch(target, { body: this.richText(target).snapshot() });
    draft.finish(this.revision).commit();
  }

  /** 大操作在隔离候选内按预算分批，最终以一个增量进入当前视图历史。 */
  submitChunks(
    commands: readonly WhiteboardModelCommand[],
    origin: unknown,
    prepared: readonly (PreparedWhiteboardContract | PreparedContentContract)[] = [],
    initialBodies: readonly {
      id: string;
      preserveIds?: boolean;
      body: readonly import("./protocol").ContentNode[];
    }[] = [],
    validate?: (candidate: WhiteboardModel, createdIds: readonly string[]) => void
  ): { readonly createdIds: readonly string[] } {
    this.active();
    if (this.doc.store.pendingStructs || this.doc.store.pendingDs)
      throw new Error("白板缺少先行结构");
    if (!commands.length) throw new Error("白板命令批次为空");
    const revision = this.revision,
      vector = Y.encodeStateVector(this.doc),
      candidate = this.clone();
    const initialClock = Y.getState(this.doc.store, this.doc.clientID);
    const ranges: { client: number; clock: number; len: number }[] = [];
    const createdIds: string[] = [];
    const remember = (transaction: Y.Transaction) =>
      ranges.push(...nodeInitializationRanges(transaction));
    candidate.doc.on("afterTransaction", remember);
    try {
      let batch: WhiteboardModelCommand[] = [];
      let batchBytes = 2;
      const flush = () => {
        const { additions, plans } = candidate.planCommands(batch, prepared);
        candidate.doc.transact(() => {
          for (const [id, contract] of additions) candidate.contracts.set(id, contract);
          candidate.execute(plans, origin);
        }, origin);
        createdIds.push(
          ...plans
            .filter(plan => plan.command.type === "create" || plan.command.type === "create_page")
            .map(plan => plan.id)
        );
        batch = [];
        batchBytes = 2;
      };
      for (const command of commands) {
        const commandBytes = bytes(command);
        if (
          batch.length &&
          (batch.length >= WHITEBOARD_LIMITS.commandsPerBatch ||
            batchBytes + commandBytes + 1 > WHITEBOARD_LIMITS.batchBytes)
        ) {
          flush();
        }
        batchBytes += commandBytes + (batch.length ? 1 : 0);
        batch.push(command);
      }
      if (batch.length) flush();
      const bodyIds = new Set<string>();
      for (const entry of initialBodies) {
        if (this.elements.has(entry.id) || bodyIds.has(entry.id))
          throw new Error("只能初始化本次导入的新正文");
        bodyIds.add(entry.id);
        const tree = candidate.richText(entry.id);
        entry.body.forEach((node, index) =>
          tree.insertNode(node, null, index, origin, entry.preserveIds)
        );
      }
      candidate.validateState();
      candidate.validateCandidate(validate, createdIds);
      const newRoots = new Set(
        [...candidate.doc.share]
          .filter(([name]) => !this.doc.share.has(name))
          .map(([, root]) => root)
      );
      for (const item of candidate.doc.store.clients.get(candidate.doc.clientID) ?? []) {
        if (!(item instanceof Y.Item) || item.id.clock < initialClock) continue;
        let parent: unknown = item.parent;
        while (parent instanceof Y.AbstractType) {
          if (
            newRoots.has(parent) ||
            (parent._item?.id.client === candidate.doc.clientID &&
              parent._item.id.clock >= initialClock)
          ) {
            ranges.push({ client: item.id.client, clock: item.id.clock, len: item.length });
            break;
          }
          parent = parent._item?.parent;
        }
      }
      const update = Y.encodeStateAsUpdate(candidate.doc, vector);
      if (this.revision !== revision) throw new Error("导入期间文档已变化");
      this.doc.transact(transaction => {
        ranges.forEach(range => preserveNodeInitialization(transaction, range));
        Y.applyUpdate(this.doc, update, origin);
        // 候选来自本机操作，须让保存监听器与历史继续把本次合入视为本地编辑。
        transaction.local = true;
      }, origin);
      return Object.freeze({ createdIds: Object.freeze(createdIds) });
    } finally {
      candidate.doc.off("afterTransaction", remember);
      candidate.dispose();
      candidate.doc.destroy();
    }
  }
  /** 为已打开的画布准备位置提交。无法证明基线有效时，调用方仍使用完整的隔离候选。 */
  prepareLocalTranslations(): void {
    if (
      this.translationBudget?.revision === this.revision &&
      this.translationBudget.rootCount === this.doc.share.size
    ) {
      this.prepareStructure();
      return;
    }
    this.translationBudget = undefined;
    if (
      this.disposed ||
      this.doc.gc ||
      this.doc._transaction ||
      this.doc.store.pendingStructs ||
      this.doc.store.pendingDs
    )
      return;
    const revision = this.revision;
    const upperBytes = Y.encodeStateAsUpdate(this.doc).byteLength;
    try {
      this.validateState(upperBytes);
    } catch {
      return;
    }
    if (revision === this.revision)
      this.translationBudget = { revision, rootCount: this.doc.share.size, upperBytes };
    if (this.translationBudget) this.prepareStructure();
  }

  private prepareStructure() {
    if (this.structure?.revision === this.revision || this.structureAttempt === this.revision)
      return;
    this.structureAttempt = this.revision;
    const snapshot = this.read();
    this.structure =
      snapshot.recovery.length || snapshot.pages.some(page => page.recovery.length)
        ? undefined
        : new WhiteboardStructure(snapshot, this.revision);
    if (this.structure)
      for (const record of this.elements.values()) {
        const bindings = this.bindings(record);
        Object.values(bindings.data).forEach(root => this.structure?.roots.add(root));
        if (bindings.body) this.structure.roots.add(bindings.body.rootId);
      }
    if (this.structure)
      for (const order of this.orders.values())
        for (const ref of order.toArray()) this.structure.references.add(`${ref.id}:${ref.token}`);
  }

  readIncrementalSnapshot(): WhiteboardSnapshot | undefined {
    return !this.doc._transaction &&
      !this.doc._transactionCleanups.length &&
      this.structure?.revision === this.revision
      ? this.structure.snapshot
      : undefined;
  }

  /** 仅可信准备器交接已验证的结构候选；生产写入入口不自动使用此能力。 */
  capturePreparedUpdate(commands: readonly WhiteboardModelCommand[]) {
    this.active();
    const proof = this.translationBudget,
      base = this.structure;
    if (
      !proof ||
      !base ||
      proof.revision !== this.revision ||
      base.revision !== this.revision ||
      proof.rootCount !== this.doc.share.size ||
      this.doc.gc ||
      this.doc._transaction ||
      this.doc._transactionCleanups.length ||
      this.doc.store.pendingStructs ||
      this.doc.store.pendingDs
    )
      return;
    return capturePreparedUpdate(
      {
        model: this,
        proof,
        base,
        revision: () => this.revision,
        active: () => this.active(),
        element: id => frozen(this.snapshotElement(id, [])),
        accept: upperBytes => {
          this.structure = base;
          this.translationBudget =
            upperBytes === undefined
              ? undefined
              : { revision: this.revision, rootCount: this.doc.share.size, upperBytes };
        },
        invalidate: () => {
          this.structure = undefined;
          this.translationBudget = undefined;
        },
      },
      commands
    );
  }

  private publishGeometryStructure(
    values: readonly { id: string; geometry: WhiteboardGeometry }[],
    previousRevision: number
  ) {
    if (this.structure?.revision !== previousRevision) return;
    this.structure.updateGeometries(values, this.revision);
  }

  /** 可信绑定的结构草稿；新容器载荷在小候选中校验，既有正文不复制或重验。 */
  tryLocalStructure(
    commands: readonly WhiteboardModelCommand[],
    origin: unknown,
    prepared: readonly (PreparedWhiteboardContract | PreparedContentContract)[] = [],
    validate?: (created: WhiteboardModel, ids: readonly string[]) => void
  ): { createdIds: readonly string[]; isolated: boolean } | undefined {
    this.active();
    const proof = this.translationBudget,
      base = this.structure;
    if (
      !proof ||
      !base ||
      proof.revision !== this.revision ||
      base.revision !== this.revision ||
      proof.rootCount !== this.doc.share.size ||
      this.doc.gc ||
      this.doc._transaction ||
      this.doc._transactionCleanups.length ||
      this.doc.store.pendingStructs ||
      this.doc.store.pendingDs ||
      !commands.length
    )
      return;
    const scalarBatch = !validate && commands.every(isLocalPatch);
    if (
      !scalarBatch &&
      commands.some(
        command =>
          !["create", "move_node", "remove_nodes", "upgrade_column", "set_node"].includes(
            command.type
          ) ||
          (command.type === "set_node" &&
            (Object.keys(command.patch).length !== 1 || !command.patch.geometry))
      )
    )
      return;
    const additions = this.preparedAdditions(prepared);
    if (
      commands.some(command => {
        if (command.type !== "create") return false;
        const contract =
          this.contracts.get(command.contractId) ?? additions.get(command.contractId);
        return (
          command.parent.kind !== "page" ||
          command.body !== undefined ||
          contract?.domain !== "whiteboard-element" ||
          contract.structure.text !== "none"
        );
      })
    )
      return;
    const plans: PlannedCommand[] = [];
    let batch: WhiteboardModelCommand[] = [],
      batchBytes = 2;
    const flush = () => {
      plans.push(...this.planCommands(batch, prepared).plans);
      batch = [];
      batchBytes = 2;
    };
    for (const command of commands) {
      const length = bytes(command);
      if (
        batch.length &&
        (batch.length === WHITEBOARD_LIMITS.commandsPerBatch ||
          batchBytes + length + 1 > WHITEBOARD_LIMITS.batchBytes)
      )
        flush();
      batchBytes += length + (batch.length ? 1 : 0);
      batch.push(command);
    }
    if (batch.length) flush();
    const draft = new WhiteboardStructureDraft(base),
      moves = new Map<PlannedCommand, { at: number; page: string }>();
    const physical = new Map<string, WhiteboardReference[]>(),
      tokens = new Map<string, string>(),
      created = new Set<string>();
    const usedRoots = new Set<string>();
    const usedCreations = new Set<string>();
    const newReferences = new Set<string>();
    const orderAt = (
      parent: WhiteboardParent,
      anchor: WhiteboardAnchor,
      value: WhiteboardReference
    ) => {
      const reference = `${value.id}:${value.token}`;
      if (base.references.has(reference) || newReferences.has(reference))
        throw new Error("白板顺序身份重复");
      newReferences.add(reference);
      const key = whiteboardParentKey(parent);
      let order = physical.get(key);
      if (!order) {
        order =
          parent.kind === "element" && created.has(parent.id) ? [] : this.order(parent).toArray();
        physical.set(key, order);
      }
      const target = anchor.beforeId ?? anchor.afterId;
      const token =
        target === undefined
          ? undefined
          : (tokens.get(target) ?? this.placement(this.live(this.elements, target)).token);
      let at =
        target === undefined
          ? order.length
          : order.findIndex(ref => ref.id === target && ref.token === token);
      if (at < 0) throw new Error("白板锚点失效");
      if (anchor.afterId !== undefined) at++;
      order.splice(at, 0, value);
      tokens.set(value.id, value.token);
      return at;
    };
    // 既有节点只需要结构草稿。第一次创建时才分配独立候选文档并安装新增契约。
    let trial: WhiteboardModel | undefined;
    let newBytes = 0;
    try {
      for (const plan of plans) {
        const command = plan.command;
        if (command.type === "create") {
          if (!trial) {
            trial = new WhiteboardModel(new Y.Doc({ gc: false }));
            for (const [key, contract] of additions)
              trial.contracts.set(key, structuredClone(contract));
          }
          if (this.elements.has(plan.id) || this.pages.has(plan.id) || created.has(plan.id))
            throw new Error("白板身份不能复用");
          this.live(this.pages, command.parent.id);
          draft.anchor(command.parent, command);
          for (const root of Object.values(plan.roots)) {
            if (usedRoots.has(root) || base.roots.has(root) || this.strings.has(root))
              throw new Error("白板文字身份重复");
            usedRoots.add(root);
          }
          if (!trial.pages.has(command.parent.id))
            trial.submit([{ type: "create_page", id: command.parent.id, title: "" }], null);
          if (!trial.contracts.has(command.contractId)) {
            const contract = this.contracts.get(command.contractId);
            if (!contract) throw new Error("白板元素契约无效");
            trial.contracts.set(command.contractId, structuredClone(contract));
          }
          // 原锚点只影响真实父级的顺序，载荷候选不复制既有兄弟。
          const trialCommand = structuredClone(command);
          delete trialCommand.beforeId;
          delete trialCommand.afterId;
          trial.execute([{ ...plan, command: trialCommand }], null);
          created.add(plan.id);
          if (this.creations.has(plan.creation) || usedCreations.has(plan.creation))
            throw new Error("白板创建身份重复");
          usedCreations.add(plan.creation);
          const node = frozen(trial.snapshotElement(plan.id, []));
          draft.create(node, command.parent, command);
          orderAt(command.parent, command, { id: plan.id, token: plan.token });
        } else if (command.type === "move_node") {
          keys(command, ["type", "id", "parent", "beforeId", "afterId"]);
          keys(command.parent, ["kind", "id"]);
          id(command.parent.id);
          if (!["page", "element"].includes(command.parent.kind)) throw new Error("白板父级无效");
          const node = draft.node(command.id),
            target = draft.destination(command.parent, command.id);
          const contract = this.contracts.get(node.contractId) ?? additions.get(node.contractId);
          const parentContract =
            command.parent.kind === "element"
              ? (this.contracts.get(draft.node(command.parent.id).contractId) ??
                additions.get(draft.node(command.parent.id).contractId))
              : undefined;
          if (
            !contract ||
            contract.domain !== "whiteboard-element" ||
            (command.parent.kind === "element" &&
              (!parentContract ||
                parentContract.domain !== "whiteboard-element" ||
                !canContainWhiteboardElement(parentContract, contract)))
          )
            throw new Error("白板收纳规则不允许");
          if (target.depth + draft.height(command.id) > WHITEBOARD_LIMITS.payloadDepth)
            throw new Error("白板逻辑层级超过预算");
          draft.anchor(command.parent, command, command.id);
          const at = orderAt(command.parent, command, { id: command.id, token: plan.token });
          draft.move(command.id, command.parent, command);
          moves.set(plan, { at, page: target.page });
        } else if (command.type === "remove_nodes") {
          keys(command, ["type", "ids"]);
          if (!command.ids.length || new Set(command.ids).size !== command.ids.length)
            throw new Error("删除观察集合无效");
          command.ids.forEach(id => draft.node(id));
          draft.remove(command.ids);
          if (draft.hasOrphans()) return;
          if (trial) {
            const newRemoved = command.ids.filter(id => created.has(id));
            if (newRemoved.length) trial.erase(newRemoved, plan.token);
          }
        } else if (command.type === "set_node" && command.patch.geometry) {
          keys(command, ["type", "id", "patch"]);
          assertWhiteboardGeometry(command.patch.geometry);
          draft.patch(command.id, { geometry: Object.freeze({ ...command.patch.geometry }) });
        } else if (command.type === "set_node" || command.type === "set_data") {
          if (!scalarBatch) return;
          const cost = this.draftScalarPatch(draft, command);
          if (cost === undefined) return;
          newBytes += cost;
        } else if (command.type === "edit_text") {
          // 只对单次普通字符串插入复用当前根，格式标记、嵌入和删除仍交给完整候选。
          if (!scalarBatch || plans.length !== 1) return;
          const cost = this.draftTextInsertion(draft, command);
          if (cost === undefined) return;
          newBytes += cost;
        } else if (command.type === "upgrade_column") {
          keys(command, ["type", "id", "contractId"]);
          const node = draft.node(command.id),
            next = this.contracts.get(command.contractId) ?? additions.get(command.contractId);
          const already =
            node.contractId === command.contractId &&
            next?.domain === "whiteboard-element" &&
            next.owner === "host.whiteboard" &&
            next.type === "column" &&
            next.dataVersion === 2;
          if (!already && !canUpgradeColumnContract(this.contracts.get(node.contractId), next))
            throw new Error("分栏契约升级无效");
          draft.patch(command.id, { contractId: command.contractId });
        }
      }
      if (trial) {
        trial.validateState();
        trial.validateCandidate(validate, [...created]);
        newBytes =
          Y.encodeStateAsUpdate(trial.doc).byteLength +
          64 * Y.getState(trial.doc.store, trial.doc.clientID);
      } else if (additions.size) return;
      // 纯标量数据只写既有 Y.Map。draftScalarPatch 已逐键计入载荷、引用和删除区间，
      // 整个事务只需预留一次编码头，避免密集切口重复计费后退回整板预演。
      const dataOnly = scalarBatch && plans.every(plan => plan.command.type === "set_data");
      const overhead = dataOnly
        ? 1024
        : plans.reduce(
            (sum, plan) =>
              sum + (plan.command.type === "remove_nodes" ? plan.command.ids.length * 256 : 1024),
            0
          );
      const upperBytes = proof.upperBytes + newBytes + overhead;
      if (
        upperBytes > WHITEBOARD_LIMITS.documentBytes ||
        this.elementUsage() + created.size > WHITEBOARD_LIMITS.elements
      )
        return;
      const next = draft.finish(this.revision + 1);
      let submitted: Y.Transaction | undefined,
        expected: Y.Transaction["changed"] | undefined,
        expectedClock = 0,
        expectedDeletes = "",
        isolated = false,
        deltaBytes = 0;
      const deletionKey = (tx: Y.Transaction) =>
        JSON.stringify(
          [...tx.deleteSet.clients].map(([client, ranges]) => [
            client,
            ranges.map(r => [r.clock, r.len]),
          ])
        );
      const verify = (tx: Y.Transaction) => {
        // 新编辑清空重做栈时会追加空事务。后续事务只能使本次校验失效，不能替换它。
        if (tx !== submitted) {
          if (!emptyTransaction(tx) || this.doc.store.pendingStructs || this.doc.store.pendingDs)
            isolated = false;
          return;
        }
        isolated =
          !!expected &&
          expected.size === tx.changed.size &&
          Y.getState(this.doc.store, this.doc.clientID) === expectedClock &&
          deletionKey(tx) === expectedDeletes &&
          [...expected].every(([type, fields]) => {
            const actual = tx.changed.get(type);
            return actual?.size === fields.size && [...fields].every(key => actual.has(key));
          });
      };
      const measure = (update: Uint8Array) => {
        deltaBytes += update.byteLength;
      };
      this.doc.on("afterTransaction", verify);
      this.doc.on("update", measure);
      this.preparedMoves = moves;
      try {
        this.doc.transact(tx => {
          submitted = tx;
          if (
            tx.changed.size ||
            tx.deleteSet.clients.size ||
            this.revision !== proof.revision ||
            this.doc.share.size !== proof.rootCount
          )
            throw new Error("结构提交期间白板状态已变化");
          const clock = Y.getState(this.doc.store, this.doc.clientID);
          for (const [id, contract] of additions) this.contracts.set(id, contract);
          preserveNodeInitialization(tx, {
            client: this.doc.clientID,
            clock,
            len: Y.getState(this.doc.store, this.doc.clientID) - clock,
          });
          this.execute(plans, origin);
          expected = new Map([...tx.changed].map(([type, fields]) => [type, new Set(fields)]));
          expectedClock = Y.getState(this.doc.store, this.doc.clientID);
          // Yjs 在观察者调用前规范化删除区间。
          const normalized = Y.mergeDeleteSets([tx.deleteSet]);
          expectedDeletes = JSON.stringify(
            [...normalized.clients].map(([client, ranges]) => [
              client,
              ranges.map(r => [r.clock, r.len]),
            ])
          );
        }, origin);
      } finally {
        this.preparedMoves = undefined;
        this.doc.off("afterTransaction", verify);
        this.doc.off("update", measure);
      }
      isolated &&= this.revision === proof.revision + 1 && this.doc.share.size === proof.rootCount;
      if (isolated) {
        next.commit();
        newReferences.forEach(reference => base.references.add(reference));
        this.translationBudget = {
          ...proof,
          revision: this.revision,
          upperBytes:
            newBytes && scalarBatch
              ? upperBytes
              : Math.min(upperBytes, proof.upperBytes + deltaBytes + 64),
        };
      } else {
        this.structure = undefined;
        this.translationBudget = undefined;
      }
      return { createdIds: Object.freeze([...created]), isolated };
    } finally {
      trial?.dispose();
      trial?.doc.destroy();
    }
  }

  private draftTextInsertion(
    draft: WhiteboardStructureDraft,
    command: Extract<WhiteboardModelCommand, { type: "edit_text" }>
  ): number | undefined {
    keys(command, ["type", "id", "field", "edit"]);
    const { edit, field } = command;
    keys(edit, ["offset", "remove", "text"]);
    if (field !== null && typeof field !== "string") return;
    const text = this.text(command.id, field);
    if (
      edit.remove !== 0 ||
      !Number.isSafeInteger(edit.offset) ||
      edit.offset < 0 ||
      edit.offset > text.length ||
      typeof edit.text !== "string" ||
      !edit.text.length
    )
      return;
    let items = 0;
    for (let item = text._start; item; item = item.right) {
      if (++items > 256 || !(item.content instanceof Y.ContentString)) return;
    }
    const before = text.toString();
    if (/[\uD800-\uDBFF]/.test(before.charAt(edit.offset - 1))) return;
    const next = before.slice(0, edit.offset) + edit.text + before.slice(edit.offset);
    const node = draft.node(command.id);
    draft.patch(
      command.id,
      field === null ? { body: next } : { data: Object.freeze({ ...node.data, [field]: next }) }
    );
    return 4 * edit.text.length;
  }

  private draftScalarPatch(
    draft: WhiteboardStructureDraft,
    command: Extract<WhiteboardModelCommand, { type: "set_node" | "set_data" }>
  ): number | undefined {
    keys(command, ["type", "id", "patch"]);
    const node = draft.node(command.id);
    const patch = command.type === "set_node" ? command.patch.style : command.patch;
    if (!patch) return;
    if (command.type === "set_data") {
      const record = this.live(this.elements, command.id);
      assertWhiteboardDataPatch(this.contract(record), patch);
      const data = record.get("data") as Y.Map<unknown>;
      if (Object.keys(patch).some(field => hasWhiteboardRecords(data, field))) return;
      draft.patch(command.id, { data: Object.freeze({ ...node.data, ...patch }) });
    } else {
      keys(command.patch, ["style"]);
      if (bytes(command.patch) > WHITEBOARD_LIMITS.patchBytes)
        throw new Error("白板外壳补丁超过预算");
      draft.patch(command.id, { style: Object.freeze({ ...node.style, ...patch }) });
    }
    // JSON 包含键和字符串的完整字节，每个标量另预留两端时钟、父引用、数字和删除区间。
    return bytes(patch) + 128 * Object.keys(patch).length;
  }

  /** 仅平移一个现有标量几何。返回 undefined 时没有写入，由调用方执行原有预检。 */
  tryLocalTranslation(
    target: string,
    value: WhiteboardGeometry,
    origin: unknown
  ): { isolated: boolean } | undefined {
    this.active();
    if (
      this.doc.gc ||
      this.doc._transaction ||
      this.doc.store.pendingStructs ||
      this.doc.store.pendingDs
    )
      return;
    if (!this.translationBudget || this.doc._transactionCleanups.length) return;
    if (
      this.translationBudget.revision !== this.revision ||
      this.translationBudget.rootCount !== this.doc.share.size
    )
      this.prepareLocalTranslations();
    const proof = this.translationBudget;
    if (!proof) return;
    const record = this.live(this.elements, target);
    const before = record.get("geometry") as WhiteboardGeometry;
    assertWhiteboardJson(value);
    assertWhiteboardGeometry(value);
    const next = structuredClone(value);
    if (
      before.width !== next.width ||
      before.height !== next.height ||
      before.rotation !== next.rotation
    )
      return;

    // V1 只增加一个 ContentAny（5 个固定键、最多 5×9 字节数字），旧标量增加一个删除区间。
    // 两端 ID、长度和计数均为安全整数；1 KiB 保守覆盖这次增长。临界点交给完整的精确编码。
    const upperBytes = proof.upperBytes + 1024;
    if (upperBytes > WHITEBOARD_LIMITS.documentBytes) return;
    const oldItem = record._map.get("geometry");
    if (!oldItem || oldItem.length !== 1 || oldItem.deleted) return;
    const client = this.doc.clientID,
      clock = Y.getState(this.doc.store, client);
    let isolated = false;
    const verify = (tx: Y.Transaction) => {
      const deletes = tx.deleteSet.clients.get(oldItem.id.client);
      const changed = tx.changed.entries().next().value;
      isolated =
        tx.local &&
        tx.changed.size === 1 &&
        changed !== undefined &&
        Object.is(changed[0], record) &&
        changed[1].size === 1 &&
        changed[1].has("geometry") &&
        tx.deleteSet.clients.size === 1 &&
        deletes?.length === 1 &&
        deletes[0].clock === oldItem.id.clock &&
        deletes[0].len === 1 &&
        Y.getState(this.doc.store, client) === clock + 1;
    };
    this.doc.on("afterTransaction", verify);
    try {
      this.doc.transact(tx => {
        if (
          tx.changed.size ||
          tx.deleteSet.clients.size ||
          this.live(this.elements, target) !== record ||
          record._map.get("geometry") !== oldItem ||
          this.doc.share.size !== proof.rootCount
        )
          throw new Error("平移期间白板状态已变化，请重试");
        record.set("geometry", next);
      }, origin);
    } finally {
      this.doc.off("afterTransaction", verify);
    }
    isolated &&= this.revision === proof.revision + 1 && this.doc.share.size === proof.rootCount;
    if (isolated) {
      this.translationBudget = { ...proof, revision: this.revision, upperBytes };
      this.publishGeometryStructure([{ id: target, geometry: next }], proof.revision);
    }
    return { isolated };
  }

  /** 标量入口生成自有不可变几何，批量提交无需再次遍历同一份 JSON。 */
  geometryValue(
    x: number,
    y: number,
    width: number,
    height: number,
    rotation: number
  ): WhiteboardGeometry {
    if (
      ![x, y, width, height, rotation].every(
        value => typeof value === "number" && Number.isFinite(value)
      ) ||
      width < 0 ||
      height < 0
    )
      throw new Error("白板几何无效");
    const value = Object.freeze({ x, y, width, height, rotation });
    this.geometryValues.add(value);
    return value;
  }

  /** 已验证基线上的纯几何批次：先检查全部目标，单事务提交，观察者额外写入时撤销证明。 */
  tryLocalGeometries(
    values: readonly { id: string; geometry: WhiteboardGeometry }[],
    origin: unknown
  ): { isolated: boolean } | undefined {
    this.active();
    if (
      !values.length ||
      this.doc.gc ||
      this.doc._transaction ||
      this.doc._transactionCleanups.length ||
      this.doc.store.pendingStructs ||
      this.doc.store.pendingDs ||
      !this.translationBudget
    )
      return;
    if (
      this.translationBudget.revision !== this.revision ||
      this.translationBudget.rootCount !== this.doc.share.size
    )
      this.prepareLocalTranslations();
    const proof = this.translationBudget;
    if (!proof) return;
    const upperBytes = proof.upperBytes + values.length * 1024;
    if (upperBytes > WHITEBOARD_LIMITS.documentBytes) return;
    const seen = new Set<string>();
    const deletions = new Map<number, number[]>();
    const plans = values.map(value => {
      if (seen.has(value.id)) throw new Error("几何批次目标重复");
      seen.add(value.id);
      // 证明对应完整已验证状态，只需确认目标仍可见，无需重验全部删除标记。
      const record = this.elements.get(value.id);
      if (
        !record ||
        this.creations.get(record.get("creation") as string) !== true ||
        (record.get("deletions") as Y.Map<unknown>).size !== 0
      )
        throw new Error("白板目标已删除");
      const prepared = this.geometryValues.has(value.geometry);
      if (!prepared) {
        assertWhiteboardJson(value.geometry);
        assertWhiteboardGeometry(value.geometry);
      }
      const item = record._map.get("geometry");
      if (!item || item.deleted || item.length !== 1) throw new Error("几何记录无效");
      const clocks = deletions.get(item.id.client) ?? [];
      clocks.push(item.id.clock);
      deletions.set(item.id.client, clocks);
      return { record, item, value: prepared ? value.geometry : { ...value.geometry } };
    });
    deletions.forEach(clocks => clocks.sort((a, b) => a - b));
    const client = this.doc.clientID,
      clock = Y.getState(this.doc.store, client);
    const expectedRecords = new Set<object>(plans.map(plan => plan.record));
    let isolated = false;
    const verify = (tx: Y.Transaction) => {
      isolated =
        tx.local &&
        tx.changed.size === plans.length &&
        tx.deleteSet.clients.size === deletions.size &&
        Y.getState(this.doc.store, client) === clock + plans.length &&
        [...tx.changed].every(
          ([record, fields]) =>
            expectedRecords.has(record) && fields.size === 1 && fields.has("geometry")
        );
      if (!isolated) return;
      for (const [client, clocks] of deletions) {
        const ranges = tx.deleteSet.clients.get(client);
        if (!ranges || ranges.reduce((sum, range) => sum + range.len, 0) !== clocks.length) {
          isolated = false;
          break;
        }
        let at = 0;
        for (const range of ranges)
          for (let index = 0; index < range.len; index++)
            if (clocks[at++] !== range.clock + index) {
              isolated = false;
              break;
            }
      }
    };
    let encodedBytes = 0;
    const measure = (update: Uint8Array) => {
      encodedBytes += update.byteLength;
    };
    this.doc.on("update", measure);
    this.doc.on("afterTransaction", verify);
    try {
      this.doc.transact(tx => {
        if (
          tx.changed.size ||
          tx.deleteSet.clients.size ||
          this.revision !== proof.revision ||
          this.doc.share.size !== proof.rootCount ||
          plans.some(plan => plan.record._map.get("geometry") !== plan.item)
        )
          throw new Error("几何提交期间白板状态已变化，请重试");
        for (const plan of plans) plan.record.set("geometry", plan.value);
      }, origin);
    } finally {
      this.doc.off("afterTransaction", verify);
      this.doc.off("update", measure);
    }
    isolated &&= this.revision === proof.revision + 1 && this.doc.share.size === proof.rootCount;
    // 标量更新的 V1 合入只合并结构及删除区间，64 B 覆盖顶层计数编码增长。
    if (isolated && encodedBytes) {
      this.translationBudget = {
        ...proof,
        upperBytes: Math.min(upperBytes, proof.upperBytes + encodedBytes + 64),
        revision: this.revision,
      };
      this.publishGeometryStructure(values, proof.revision);
    } else this.translationBudget = undefined;
    return { isolated };
  }

  /** 笔迹只在页根创建父笔与分段。用同契约、同父级的小候选预演原命令。 */
  private strokeTrial(plans: readonly PlannedCommand[]) {
    const first = plans[0]?.command;
    const last = plans.at(-1)?.command;
    if (
      !this.translationBudget ||
      this.doc.gc ||
      this.doc._transaction ||
      this.doc._transactionCleanups.length ||
      last?.type !== "create" ||
      last.parent.kind !== "element" ||
      last.beforeId !== undefined ||
      last.afterId !== undefined ||
      this.contracts.get(last.contractId)?.type !== "host.whiteboard.stroke-segment"
    )
      return;
    const strokeId = last.parent.id;
    const existing = this.elements.get(strokeId);
    const style = plans[1]?.command;
    let pageId: string, inkContract: string;
    if (
      first?.type === "create" &&
      plans.length >= 3 &&
      !existing &&
      first.id === strokeId &&
      first.parent.kind === "page" &&
      first.beforeId === undefined &&
      first.afterId === undefined &&
      style?.type === "set_node" &&
      style.id === strokeId &&
      plans
        .slice(2)
        .every(
          ({ command }) =>
            command.type === "create" &&
            command.contractId === last.contractId &&
            command.parent.kind === "element" &&
            command.parent.id === strokeId &&
            command.beforeId === undefined &&
            command.afterId === undefined
        )
    ) {
      pageId = first.parent.id;
      inkContract = first.contractId;
    } else if (
      first?.type === "set_node" &&
      plans.length === 2 &&
      first.id === strokeId &&
      existing &&
      this.visible(existing) &&
      Object.keys(first.patch).length === 1 &&
      first.patch.geometry
    ) {
      const parent = this.placement(existing).parent;
      if (parent.kind !== "page") return;
      pageId = parent.id;
      inkContract = (existing.get("identity") as { contractId: string }).contractId;
    } else return;
    const ink = this.contracts.get(inkContract),
      segment = this.contracts.get(last.contractId);
    if (
      ink?.domain !== "whiteboard-element" ||
      ink.type !== "handwrite" ||
      segment?.domain !== "whiteboard-element" ||
      ink.structure.text !== "none" ||
      segment.structure.text !== "none" ||
      ink.textFields.length ||
      segment.textFields.length
    )
      return;
    const page = this.pages.get(pageId);
    if (!page || !this.visible(page)) return;
    for (const plan of plans) {
      if (plan.command.type !== "create") continue;
      if (
        this.pages.has(plan.id) ||
        this.elements.has(plan.id) ||
        this.creations.has(plan.creation)
      )
        return;
    }
    // 上一段已经证明容量，下一段只依赖笔迹父节点，不依赖整板结构投影。
    if (
      this.translationBudget.revision !== this.revision ||
      this.translationBudget.rootCount !== this.doc.share.size
    )
      this.prepareLocalTranslations();
    const proof = this.translationBudget;
    if (!proof) return;

    const doc = new Y.Doc({ gc: false });
    const trial = new WhiteboardModel(doc);
    try {
      trial.contracts.set(inkContract, ink);
      trial.contracts.set(last.contractId, segment);
      const setup: WhiteboardModelCommand[] = [{ type: "create_page", id: pageId, title: "" }];
      if (existing)
        setup.push({
          type: "create",
          id: strokeId,
          parent: { kind: "page", id: pageId },
          contractId: inkContract,
          geometry: existing.get("geometry") as WhiteboardGeometry,
          data: {},
        });
      trial.submit(setup, null);
      trial.execute(plans, null);
      const encoded = Y.encodeStateAsUpdate(doc).byteLength;
      trial.validateState(encoded);
      // 候选包含完整的新结构；每个 struct 额外留足 V1 中两端引用、时钟和删除区间的 varint 增长。
      const upperBytes =
        proof.upperBytes + encoded + 64 * Y.getState(doc.store, doc.clientID) + 1024;
      const newElements = existing ? 1 : plans.length - 1;
      if (
        upperBytes > WHITEBOARD_LIMITS.documentBytes ||
        this.elementUsage() + newElements > WHITEBOARD_LIMITS.elements
      )
        return;
      const budget = { ...proof, upperBytes };
      const base = this.structure;
      if (base?.revision !== proof.revision || (existing && !base.nodes.has(strokeId)))
        return { budget };

      // 把小候选已验证的笔迹和分段写入同一份结构草稿，避免停笔后重读全部历史点。
      const draft = new WhiteboardStructureDraft(base);
      for (const plan of plans) {
        const command = plan.command;
        if (command.type === "create") {
          if (base.references.has(`${plan.id}:${plan.token}`)) return;
          draft.create(frozen(trial.snapshotElement(plan.id, [])), command.parent, command);
        } else if (command.type === "set_node" && existing && command.patch.geometry) {
          draft.patch(strokeId, { geometry: Object.freeze({ ...command.patch.geometry }) });
        }
      }
      const next = draft.finish(proof.revision + 1);
      return {
        budget,
        publish: () => {
          next.commit();
          for (const plan of plans)
            if (plan.command.type === "create") base.references.add(`${plan.id}:${plan.token}`);
        },
      };
    } finally {
      trial.dispose();
      doc.destroy();
    }
  }

  /** 在隔离副本中验证整批及编码大小，失败不改变真实文档或撤销栈。 */
  submit(
    commands: readonly WhiteboardModelCommand[],
    origin: unknown,
    prepared: readonly (PreparedWhiteboardContract | PreparedContentContract)[] = [],
    validate?: (candidate: WhiteboardModel, createdIds: readonly string[]) => void
  ): { readonly createdIds: readonly string[]; readonly isolatedStroke?: true } {
    this.active();
    if (this.doc.store.pendingStructs || this.doc.store.pendingDs)
      throw new Error("白板缺少先行结构");
    const { additions, plans } = this.planCommands(commands, prepared);
    if (
      !validate &&
      !additions.size &&
      !this.doc.gc &&
      plans.every(
        plan =>
          (plans.length === 1 || plan.command.type !== "edit_text") && isLocalPatch(plan.command)
      )
    ) {
      this.prepareLocalTranslations();
      const committed = this.tryLocalStructure(
        plans.map(plan => plan.command),
        origin
      );
      if (committed) return Object.freeze({ createdIds: committed.createdIds });
    }
    const createdIds = plans
      .filter(plan => plan.command.type === "create" || plan.command.type === "create_page")
      .map(plan => plan.id);
    const stroke = additions.size || validate ? undefined : this.strokeTrial(plans);
    const proof = stroke?.budget;
    if (!proof) {
      const trial = this.clone();
      try {
        for (const [id, contract] of additions) trial.contracts.set(id, contract);
        trial.execute(plans, origin);
        trial.validateState();
        trial.validateCandidate(validate, createdIds);
      } finally {
        trial.dispose();
        trial.doc.destroy();
      }
    }
    const before = proof && this.translationBudget;
    let deltaBytes = 0;
    const measure = (update: Uint8Array) => {
      deltaBytes += update.byteLength;
    };
    if (before) this.doc.on("update", measure);
    try {
      this.doc.transact(transaction => {
        if (
          proof &&
          (transaction.changed.size ||
            transaction.deleteSet.clients.size ||
            proof.revision !== this.revision ||
            proof.rootCount !== this.doc.share.size)
        )
          throw new Error("笔迹提交期间文档已变化，请重试");
        const client = this.doc.clientID,
          clock = Y.getState(this.doc.store, client);
        for (const [id, contract] of additions) this.contracts.set(id, contract);
        preserveNodeInitialization(transaction, {
          client,
          clock,
          len: Y.getState(this.doc.store, client) - clock,
        });
        this.execute(plans, origin);
      }, origin);
    } finally {
      if (before) this.doc.off("update", measure);
    }
    const isolated =
      proof && this.revision === proof.revision + 1 && proof.rootCount === this.doc.share.size;
    if (isolated) {
      stroke?.publish?.();
      // 小候选每次都含有独立的页面与契约。提交后只累计本笔实际的 V1 增量和顶层计数余量。
      const upperBytes =
        before && deltaBytes
          ? Math.min(proof.upperBytes, before.upperBytes + deltaBytes + 64)
          : proof.upperBytes;
      this.translationBudget = { ...proof, upperBytes, revision: this.revision };
    }
    return Object.freeze({
      ...(isolated ? { isolatedStroke: true as const } : {}),
      createdIds: Object.freeze(createdIds),
    });
  }
  private validateCandidate(
    validate: ((candidate: WhiteboardModel, createdIds: readonly string[]) => void) | undefined,
    createdIds: readonly string[]
  ) {
    if (!validate) return;
    const revision = this.revision,
      roots = this.doc.share.size;
    validate(this, Object.freeze([...createdIds]));
    if (revision !== this.revision || roots !== this.doc.share.size)
      throw new Error("候选校验不能写入文档");
  }
  private planCommands(
    commands: readonly WhiteboardModelCommand[],
    prepared: readonly (PreparedWhiteboardContract | PreparedContentContract)[]
  ) {
    assertWhiteboardJson(commands, -4);
    if (!Array.isArray(commands) || commands.length === 0) throw new Error("白板命令批次为空");
    assertWhiteboardBudget({ commandsPerBatch: commands.length, batchBytes: bytes(commands) });
    const additions = this.preparedAdditions(prepared);
    const plans = structuredClone(commands).map(command => ({
      command,
      id:
        (command.type === "create" || command.type === "create_page") && command.id !== undefined
          ? command.id
          : command.type === "create" || command.type === "create_page"
            ? uuid()
            : "",
      token: uuid(),
      creation: command.type === "create" || command.type === "create_page" ? uuid() : "",
      roots: {} as Record<string, string>,
      bodyRoot: "",
    }));
    for (const plan of plans) {
      if (plan.command.type === "create") {
        const contract =
          this.contracts.get(plan.command.contractId) ?? additions.get(plan.command.contractId);
        if (!contract || contract.domain !== "whiteboard-element")
          throw new Error("白板元素契约无效");
        if (contract.structure.text !== "none") plan.bodyRoot = uuid();
        for (const field of contract.textFields) plan.roots[field] = uuid();
      }
    }
    return { additions, plans };
  }
  private execute(plans: readonly PlannedCommand[], origin: unknown): void {
    this.doc.transact(transaction => {
      if (!this.meta.has("profile")) this.meta.set("profile", PROFILE);
      for (let index = 0; index < plans.length; index++) {
        const plan = plans[index],
          prepared = this.preparedMoves?.get(plan);
        if (plan.command.type !== "move_node" || !prepared) {
          this.executeOne(plan, transaction, origin);
          continue;
        }
        const moves = [plan];
        let prepend = false;
        while (index + moves.length < plans.length) {
          const next = plans[index + moves.length],
            position = this.preparedMoves?.get(next);
          if (
            next.command.type !== "move_node" ||
            !position ||
            !sameWhiteboardParent(plan.command.parent, next.command.parent)
          )
            break;
          if (moves.length === 1) prepend = position.at === prepared.at;
          if (position.at !== prepared.at + (prepend ? 0 : moves.length)) break;
          moves.push(next);
        }
        this.moveNodes(moves, transaction, prepend);
        index += moves.length - 1;
      }
    }, origin);
  }

  private moveNodes(plans: readonly PlannedCommand[], transaction: Y.Transaction, prepend = false) {
    const moves = plans.map(plan => {
      const command = plan.command;
      if (command.type !== "move_node") throw new Error("白板移动命令无效");
      keys(command, ["type", "id", "parent", "beforeId", "afterId"]);
      const record = this.live(this.elements, command.id),
        prepared = this.preparedMoves?.get(plan);
      const page =
        prepared?.page ?? this.destination(command.parent, this.contract(record), command.id);
      return { plan, command, record, prepared, page };
    });
    const first = moves[0],
      order = this.order(first.command.parent),
      at =
        first.prepared?.at ??
        this.position(order, first.command, first.command.parent, first.command.id);
    const client = this.doc.clientID,
      clock = Y.getState(this.doc.store, client);
    // 只合并草稿已证明在同一顺序表连续插入的移动，位置属性仍按命令顺序竞争。
    const references = moves.map(({ command, plan }) => ({ id: command.id, token: plan.token }));
    if (prepend) references.reverse();
    order.insert(at, references);
    preserveNodeInitialization(transaction, {
      client,
      clock,
      len: Y.getState(this.doc.store, client) - clock,
    });
    for (const { command, plan, record, page } of moves)
      record.set("placement", { parent: command.parent, token: plan.token, fallbackPageId: page });
  }
  private initialize(plan: PlannedCommand, transaction: Y.Transaction, build: () => void): void {
    const client = this.doc.clientID,
      clock = Y.getState(this.doc.store, client);
    build();
    preserveNodeInitialization(transaction, {
      client,
      clock,
      len: Y.getState(this.doc.store, client) - clock,
    });
    this.creations.set(plan.creation, true);
  }
  private baseRecord(creation: string): Y.Map<unknown> {
    const record = new Y.Map<unknown>();
    record.set("creation", creation);
    record.set("deletions", new Y.Map<boolean>());
    return record;
  }
  private order(parent: WhiteboardParent): Y.Array<WhiteboardReference> {
    const order = this.orders.get(whiteboardParentKey(parent));
    if (!(order instanceof Y.Array)) throw new Error("父级顺序根缺失");
    return order;
  }
  private placement(record: Y.Map<unknown>): WhiteboardPlacement {
    const value = record.get("placement") as WhiteboardPlacement;
    if (
      !value ||
      !identifier(value.token) ||
      !identifier(value.fallbackPageId) ||
      !value.parent ||
      !identifier(value.parent.id) ||
      !["page", "element"].includes(value.parent.kind)
    )
      throw new Error("白板位置无效");
    keys(value, ["parent", "token", "fallbackPageId"]);
    keys(value.parent, ["kind", "id"]);
    return value;
  }
  private routing(unchanged?: ReadonlyMap<string, WhiteboardElementSnapshot>): WhiteboardRouting {
    const livePages = new Set(
      [...this.pages].filter(([, record]) => this.visible(record)).map(([key]) => key)
    );
    const nodes = new Map<string, WhiteboardRouteNode>();
    for (const [key, record] of this.elements) {
      const known = unchanged?.has(key);
      if (!known && !this.visible(record)) continue;
      const placement = known
        ? (record.get("placement") as WhiteboardPlacement)
        : this.placement(record);
      nodes.set(key, { placement, contract: this.contract(record) });
    }
    return projectWhiteboardRouting(nodes, livePages);
  }
  private destination(
    parent: WhiteboardParent,
    contract: WhiteboardElementContract,
    moving?: string
  ): string {
    keys(parent, ["kind", "id"]);
    id(parent.id);
    if (parent.kind === "page") {
      this.live(this.pages, parent.id);
      return parent.id;
    }
    if (parent.kind !== "element") throw new Error("白板父级无效");
    const target = this.live(this.elements, parent.id);
    if (!canContainWhiteboardElement(this.contract(target), contract))
      throw new Error("白板收纳规则不允许");
    const placement = this.placement(target);
    if ((!moving || contract.structure.container === "none") && placement.parent.kind === "page") {
      const page = this.pages.get(placement.parent.id);
      if (page && this.visible(page)) return placement.parent.id;
    }
    const routing = this.routing();
    let current: WhiteboardParent | null = parent;
    while (current?.kind === "element") {
      if (current.id === moving) throw new Error("白板移动形成循环");
      current = routing.parents.get(current.id) ?? null;
    }
    let height = 1;
    if (moving) {
      for (const [child, depth] of routing.depths) {
        let ancestor: WhiteboardParent | null = { kind: "element", id: child };
        while (ancestor?.kind === "element" && ancestor.id !== moving)
          ancestor = routing.parents.get(ancestor.id) ?? null;
        if (ancestor?.id === moving)
          height = Math.max(height, depth - (routing.depths.get(moving) ?? 0) + 1);
      }
    }
    if ((routing.depths.get(parent.id) ?? 0) + height > WHITEBOARD_LIMITS.payloadDepth)
      throw new Error("白板逻辑层级超过预算");
    const page = routing.pages.get(parent.id);
    if (!page) throw new Error("先恢复目标容器到有效页面");
    return page;
  }
  private position(
    order: Y.Array<WhiteboardReference>,
    anchor: WhiteboardAnchor,
    parent?: WhiteboardParent,
    moving?: string
  ): number {
    if (anchor.beforeId !== undefined && anchor.afterId !== undefined)
      throw new Error("白板锚点互斥");
    const target = anchor.beforeId ?? anchor.afterId;
    if (target === undefined) return order.length;
    id(target);
    if (target === moving) throw new Error("白板锚点不能是自身");
    const record = this.live(parent ? this.elements : this.pages, target);
    const placement = parent ? this.placement(record) : { token: record.get("placement") };
    if (
      parent &&
      (!sameWhiteboardParent(this.placement(record).parent, parent) ||
        this.routing().recovered.has(target))
    )
      throw new Error("白板锚点不在目标父级");
    const index = order
      .toArray()
      .findIndex(reference => reference.id === target && reference.token === placement.token);
    if (index < 0) throw new Error("白板锚点失效");
    return index + (anchor.afterId !== undefined ? 1 : 0);
  }
  private erase(ids: readonly string[], deletion: string): void {
    if (!Array.isArray(ids) || new Set(ids).size !== ids.length || ids.length === 0)
      throw new Error("删除观察集合无效");
    const records = ids.map(target => this.live(this.elements, target));
    records.forEach(record => (record.get("deletions") as Y.Map<boolean>).set(deletion, true));
  }
  private edit(text: Y.Text, edit: WhiteboardTextEdit): void {
    keys(edit, ["offset", "remove", "text"]);
    if (
      !Number.isSafeInteger(edit.offset) ||
      !Number.isSafeInteger(edit.remove) ||
      edit.offset < 0 ||
      edit.remove < 0 ||
      edit.offset + edit.remove > text.length ||
      typeof edit.text !== "string"
    )
      throw new Error("白板文字编辑无效");
    if (edit.remove) text.delete(edit.offset, edit.remove);
    if (edit.text) text.insert(edit.offset, edit.text);
  }
  private executeOne(plan: PlannedCommand, transaction: Y.Transaction, origin: unknown): void {
    const command = plan.command;
    switch (command.type) {
      case "set_page_sketch": {
        keys(command, ["type", "id", "sketch"]);
        keys(command.sketch, ["mode", "level"]);
        if (
          !["normal", "sketch"].includes(command.sketch.mode) ||
          !["neat", "natural", "loose"].includes(command.sketch.level)
        )
          throw new Error("页面画风无效");
        this.live(this.pages, command.id).set("sketch", structuredClone(command.sketch));
        return;
      }
      case "set_presentation":
        keys(command, ["type", "before", "after"]);
        this.presentations.apply(command.before, command.after, plan.token, transaction);
        return;
      case "create_page": {
        keys(command, ["type", "id", "title", "beforeId", "afterId"]);
        id(plan.id);
        if (this.pages.has(plan.id) || this.elements.has(plan.id))
          throw new Error("白板身份不能复用");
        if (typeof command.title !== "string") throw new Error("白板页名无效");
        const at = this.position(this.pageOrder, command);
        this.initialize(plan, transaction, () => {
          const record = this.baseRecord(plan.creation);
          record.set("title", new Y.Text(command.title));
          record.set("placement", plan.token);
          this.pages.set(plan.id, record);
          this.orders.set(
            whiteboardParentKey({ kind: "page", id: plan.id }),
            new Y.Array<WhiteboardReference>()
          );
          this.pageOrder.insert(at, [{ id: plan.id, token: plan.token }]);
        });
        return;
      }
      case "move_page": {
        keys(command, ["type", "id", "beforeId", "afterId"]);
        const page = this.live(this.pages, command.id),
          at = this.position(this.pageOrder, command, undefined, command.id);
        const client = this.doc.clientID,
          clock = Y.getState(this.doc.store, client);
        this.pageOrder.insert(at, [{ id: command.id, token: plan.token }]);
        preserveNodeInitialization(transaction, {
          client,
          clock,
          len: Y.getState(this.doc.store, client) - clock,
        });
        page.set("placement", plan.token);
        return;
      }
      case "remove_page": {
        keys(command, ["type", "id", "observedElementIds"]);
        const page = this.live(this.pages, command.id);
        if (!Array.isArray(command.observedElementIds)) throw new Error("删除观察集合无效");
        if (command.observedElementIds.length) this.erase(command.observedElementIds, plan.token);
        (page.get("deletions") as Y.Map<boolean>).set(plan.token, true);
        return;
      }
      case "edit_page_title": {
        keys(command, ["type", "id", "edit"]);
        const title = this.live(this.pages, command.id).get("title");
        if (!(title instanceof Y.Text)) throw new Error("页名文字根无效");
        this.edit(title, command.edit);
        return;
      }
      case "edit_title":
        keys(command, ["type", "edit"]);
        this.edit(this.title, command.edit);
        return;
      case "create": {
        keys(command, [
          "type",
          "contractId",
          "id",
          "data",
          "geometry",
          "parent",
          "body",
          "entity",
          "beforeId",
          "afterId",
        ]);
        id(plan.id);
        if (this.elements.has(plan.id) || this.pages.has(plan.id))
          throw new Error("白板身份不能复用");
        const contract = this.contracts.get(command.contractId);
        if (!contract || contract.domain !== "whiteboard-element")
          throw new Error("白板元素契约无效");
        if (
          command.entity !== undefined &&
          (contract.structure.reference !== "entity" || !isContentEntityReference(command.entity))
        )
          throw new Error("白板实体槽无效");
        assertWhiteboardGeometry(command.geometry);
        keys(command.data, Object.keys(command.data));
        assertWhiteboardJson(command.data);
        const ordinary = { ...command.data };
        for (const field of contract.textFields) {
          if (ordinary[field] !== undefined && typeof ordinary[field] !== "string")
            throw new Error("白板文本字段必须是字符串");
          delete ordinary[field];
        }
        assertWhiteboardDataPatch(contract, ordinary);
        if (bytes(command.data) > WHITEBOARD_LIMITS.patchBytes)
          throw new Error("白板初始载荷超过预算");
        const fallbackPageId = this.destination(command.parent, contract);
        const order = this.order(command.parent),
          at = this.position(order, command, command.parent);
        const mode = contract.structure.text;
        if (mode === "none" && command.body !== undefined) throw new Error("白板正文槽未声明");
        if (mode === "plain" && command.body !== undefined && typeof command.body !== "string")
          throw new Error("白板正文类型无效");
        if (mode === "richtext" && command.body !== undefined && !Array.isArray(command.body))
          throw new Error("白板正文类型无效");
        this.initialize(plan, transaction, () => {
          const record = this.baseRecord(plan.creation),
            data = new Y.Map<unknown>();
          const bindings: WhiteboardFieldBindings = {
            data: plan.roots,
            ...(mode === "none" ? {} : { body: { mode, rootId: plan.bodyRoot } }),
          };
          if (command.entity !== undefined) record.set("entity", structuredClone(command.entity));
          record.set("identity", { type: contract.type, contractId: command.contractId });
          record.set("geometry", structuredClone(command.geometry));
          record.set("style", new Y.Map());
          record.set("data", data);
          record.set("fieldBindings", structuredClone(bindings));
          record.set("placement", { parent: command.parent, token: plan.token, fallbackPageId });
          this.elements.set(plan.id, record);
          this.orders.set(
            whiteboardParentKey({ kind: "element", id: plan.id }),
            new Y.Array<WhiteboardReference>()
          );
          for (const [key, value] of Object.entries(ordinary))
            data.set(key, structuredClone(value));
          for (const field of contract.textFields)
            this.strings.set(plan.roots[field], new Y.Text((command.data[field] as string) ?? ""));
          if (mode === "plain")
            this.strings.set(plan.bodyRoot, new Y.Text((command.body as string) ?? ""));
          if (mode === "richtext") {
            const bodyNodes =
              (command.body as readonly import("./protocol").ContentNode[] | undefined) ?? [];
            if (bodyNodes.length > 0) {
              const tree = this.root(plan.bodyRoot);
              bodyNodes.forEach((node, index) => tree.insertNode(node, null, index, origin));
            }
          }
          order.insert(at, [{ id: plan.id, token: plan.token }]);
        });
        return;
      }
      case "upgrade_column": {
        keys(command, ["type", "id", "contractId"]);
        const record = this.live(this.elements, command.id);
        const next = this.contracts.get(command.contractId);
        const identity = record.get("identity") as { contractId: string };
        if (
          identity.contractId === command.contractId &&
          next?.domain === "whiteboard-element" &&
          next.owner === "host.whiteboard" &&
          next.type === "column" &&
          next.dataVersion === 2
        )
          return;
        if (!canUpgradeColumnContract(this.contract(record), next))
          throw new Error("分栏契约升级无效");
        record.set("identity", { type: "column", contractId: command.contractId });
        return;
      }
      case "move_node": {
        this.moveNodes([plan], transaction);
        return;
      }
      case "set_entity": {
        keys(command, ["type", "id", "entity"]);
        const record = this.live(this.elements, command.id);
        if (
          this.contract(record).structure.reference !== "entity" ||
          (command.entity !== null && !isContentEntityReference(command.entity))
        )
          throw new Error("白板实体槽无效");
        if (command.entity === null) record.delete("entity");
        else record.set("entity", structuredClone(command.entity));
        return;
      }
      case "remove_nodes":
        keys(command, ["type", "ids"]);
        this.erase(command.ids, plan.token);
        return;
      case "set_node": {
        keys(command, ["type", "id", "patch"]);
        keys(command.patch, ["name", "geometry", "style"]);
        const record = this.live(this.elements, command.id);
        if (command.patch.name !== undefined) {
          if (typeof command.patch.name !== "string") throw new Error("白板名称无效");
          record.set("name", command.patch.name);
        }
        if (command.patch.geometry !== undefined) {
          assertWhiteboardGeometry(command.patch.geometry);
          record.set("geometry", structuredClone(command.patch.geometry));
        }
        if (command.patch.style !== undefined) {
          keys(command.patch.style, Object.keys(command.patch.style));
          assertWhiteboardJson(command.patch.style);
          const style = record.get("style") as Y.Map<unknown>;
          for (const [key, value] of Object.entries(command.patch.style))
            style.set(key, structuredClone(value));
        }
        if (bytes(command.patch) > WHITEBOARD_LIMITS.patchBytes)
          throw new Error("白板外壳补丁超过预算");
        return;
      }
      case "set_data": {
        keys(command, ["type", "id", "patch", "unset"]);
        const record = this.live(this.elements, command.id);
        assertWhiteboardDataPatch(this.contract(record), command.patch, command.unset);
        const data = record.get("data") as Y.Map<unknown>;
        const replace = (key: string, value: unknown) => {
          if (hasWhiteboardRecords(data, key)) {
            patchWhiteboardRecords(
              data,
              key,
              (readWhiteboardData(data)[key] ?? []) as WhiteboardData[],
              (value ?? []) as WhiteboardData[],
              plan.token
            );
          } else if (value === undefined) data.delete(key);
          else
            data.set(
              key,
              value !== null && typeof value === "object" ? structuredClone(value) : value
            );
        };
        for (const key of command.unset ?? []) replace(key, undefined);
        for (const [key, value] of Object.entries(command.patch)) replace(key, value);
        return;
      }
      case "patch_records": {
        keys(command, ["type", "id", "field", "before", "after"]);
        const record = this.live(this.elements, command.id);
        const contract = this.contract(record);
        assertWhiteboardDataPatch(contract, { [command.field]: command.before });
        assertWhiteboardDataPatch(contract, { [command.field]: command.after });
        const data = record.get("data") as Y.Map<unknown>;
        patchWhiteboardRecords(data, command.field, command.before, command.after, plan.token);
        assertWhiteboardDataPatch(contract, {
          [command.field]: readWhiteboardData(data)[command.field] ?? [],
        });
        return;
      }
      case "edit_text":
        keys(command, ["type", "id", "field", "edit"]);
        this.edit(this.text(command.id, command.field), command.edit);
        return;
      default:
        throw new Error("白板命令类型不支持");
    }
  }

  private elementUsage() {
    return (
      this.elements.size +
      this.presentations.records.size +
      [...this.presentations.records.values()].reduce(
        (sum, record) => sum + ((record.get("frames") as Y.Map<unknown>)?.size ?? 0),
        0
      )
    );
  }
  protected assertBudget(knownEncodedBytes?: number): void {
    const pools = [...this.doc.share.keys()].filter(nodePool);
    const materializedRoots = new Set<string>();
    for (const pool of pools)
      materializedRoots.add(
        pool === "node-tree:nodes"
          ? "content"
          : pool.slice("node-tree:roots:".length, -":nodes".length)
      );
    const encodedBytes = knownEncodedBytes ?? Y.encodeStateAsUpdate(this.doc).byteLength;
    const elements = this.elementUsage();
    const pages = this.pages.size;
    const richTextRoots = materializedRoots.size;
    const richTextNodes = pools.reduce((sum, key) => sum + this.doc.getMap(key).size, 0);
    const exceeds =
      pages > WHITEBOARD_LIMITS.pages ||
      elements > WHITEBOARD_LIMITS.elements ||
      encodedBytes > WHITEBOARD_LIMITS.documentBytes ||
      richTextRoots > WHITEBOARD_LIMITS.richTextRoots ||
      richTextNodes > WHITEBOARD_LIMITS.richTextNodes;
    let reclaimable:
      | Partial<Record<import("./model-limits").WhiteboardBudgetMetric, boolean>>
      | undefined;
    if (exceeds) {
      let deletedPages = false;
      for (const page of this.pages.values()) {
        if (!this.visible(page)) {
          deletedPages = true;
          break;
        }
      }
      let deletedElements = false;
      let deletedRoots = false;
      for (const record of this.elements.values()) {
        if (!this.visible(record)) {
          deletedElements = true;
          const body = this.bindings(record).body;
          if (body?.mode === "richtext" && materializedRoots.has(body.rootId)) deletedRoots = true;
        }
      }
      reclaimable = {
        pages: deletedPages,
        elements: deletedElements,
        richTextRoots: deletedRoots,
        richTextNodes: deletedRoots,
        documentBytes: deletedPages || deletedElements || deletedRoots,
      };
    }
    assertWhiteboardBudget(
      {
        pages,
        elements,
        documentBytes: encodedBytes,
        richTextRoots,
        richTextNodes,
      },
      reclaimable ? { reclaimable } : undefined
    );
  }
  protected validateState(
    encodedBytes?: number,
    unchanged?: ReadonlyMap<string, WhiteboardElementSnapshot>
  ): void {
    if (
      (this.pages.size || this.elements.size || this.meta.has("profile")) &&
      this.meta.get("profile") !== PROFILE
    )
      throw new Error("白板模型格式不支持");
    keys(this.meta.toJSON(), ["profile"]);
    this.assertBudget(encodedBytes);
    this.presentations.validate();
    const roots = new Set<string>();
    const stringRoots = new Set<string>();
    const orderKeys = new Set<string>();
    const placements = new Map<string, WhiteboardPlacement>();
    for (const [creation, value] of this.creations) {
      id(creation);
      if (value !== true) throw new Error("白板创建标记无效");
    }
    for (const [pageId, page] of this.pages) {
      id(pageId);
      keys(Object.fromEntries(page), ["title", "placement", "creation", "deletions", "sketch"]);
      if (page.has("sketch")) {
        const sketch = page.get("sketch") as { mode: string; level: string };
        keys(sketch, ["mode", "level"]);
        if (
          !["normal", "sketch"].includes(sketch.mode) ||
          !["neat", "natural", "loose"].includes(sketch.level)
        )
          throw new Error("页面画风无效");
      }
      this.visible(page);
      if (!(page.get("title") instanceof Y.Text) || !identifier(page.get("placement")))
        throw new Error("白板页面格式无效");
      this.order({ kind: "page", id: pageId });
      orderKeys.add(whiteboardParentKey({ kind: "page", id: pageId }));
    }
    for (const [elementId, record] of this.elements) {
      const previous = unchanged?.get(elementId);
      if (
        previous &&
        !previous.fieldBindings.body &&
        !Object.keys(previous.fieldBindings.data).length
      ) {
        // 已接纳的无文字记录没有需要重新登记的根，仍参加全局位置对账。
        placements.set(elementId, record.get("placement") as WhiteboardPlacement);
        orderKeys.add(whiteboardParentKey({ kind: "element", id: elementId }));
        continue;
      }
      id(elementId);
      keys(Object.fromEntries(record), [
        "identity",
        "placement",
        "geometry",
        "style",
        "data",
        "fieldBindings",
        "entity",
        "creation",
        "deletions",
        "name",
      ]);
      keys(record.get("identity"), ["type", "contractId"]);
      if (record.has("name") && typeof record.get("name") !== "string")
        throw new Error("白板名称无效");
      this.visible(record);
      placements.set(elementId, this.placement(record));
      assertWhiteboardGeometry(record.get("geometry") as WhiteboardGeometry);
      const contract = this.contract(record),
        bindings = this.bindings(record);
      if (
        record.has("entity") &&
        (contract.structure.reference !== "entity" ||
          !isContentEntityReference(record.get("entity")))
      )
        throw new Error("白板实体槽无效");
      keys(bindings, ["data", "body"]);
      keys(bindings.data, contract.textFields);
      if (!(record.get("data") instanceof Y.Map) || !(record.get("style") instanceof Y.Map))
        throw new Error("白板属性根无效");
      if (!unchanged?.has(elementId)) {
        const stored = record.get("data") as Y.Map<unknown>;
        if (!hasSmallScalarFields(contract, stored)) {
          const data = readWhiteboardData(stored, field =>
            assertWhiteboardDataPatch(contract, { [field]: [] })
          );
          for (const [key, value] of Object.entries(data))
            assertWhiteboardDataPatch(contract, { [key]: value });
        }
        assertWhiteboardJson(Object.fromEntries(record.get("style") as Y.Map<unknown>));
      }
      for (const field of contract.textFields) {
        const rootId = bindings.data[field];
        id(rootId);
        if (roots.has(rootId) || !(this.strings.get(rootId) instanceof Y.Text))
          throw new Error("白板文字身份重复或缺失");
        roots.add(rootId);
        stringRoots.add(rootId);
      }
      if (contract.structure.text === "none") {
        if (bindings.body) throw new Error("白板正文槽未声明");
      } else {
        const body = bindings.body;
        if (
          !body ||
          body.mode !== contract.structure.text ||
          !identifier(body.rootId) ||
          roots.has(body.rootId)
        )
          throw new Error("白板正文身份无效");
        roots.add(body.rootId);
        keys(body, ["mode", "rootId"]);
        if (body.mode === "plain") {
          if (!(this.strings.get(body.rootId) instanceof Y.Text)) throw new Error("白板正文根缺失");
          stringRoots.add(body.rootId);
        } else if (this.hasRichTextRoot(body.rootId)) {
          this.root(body.rootId).read();
        }
      }
      this.order({ kind: "element", id: elementId });
      orderKeys.add(whiteboardParentKey({ kind: "element", id: elementId }));
    }
    if ([...this.strings.keys()].some(root => !stringRoots.has(root)))
      throw new Error("白板存在未声明的文字根");
    const seen = new Set<string>();
    for (const [parentKey, order] of this.orders) {
      if (!(order instanceof Y.Array) || !orderKeys.has(parentKey))
        throw new Error("白板顺序根无效");
      for (const reference of order.toArray()) {
        keys(reference, ["id", "token"]);
        id(reference.id);
        id(reference.token);
        const unique = `${reference.id}:${reference.token}`;
        const placement = placements.get(reference.id);
        if (seen.has(unique) || !placement) throw new Error("白板位置引用重复或无目标");
        seen.add(unique);
        if (
          reference.token === placement.token &&
          parentKey !== whiteboardParentKey(placement.parent)
        )
          throw new Error("白板位置引用父级不符");
      }
    }
    for (const [elementId, placement] of placements)
      if (!seen.has(`${elementId}:${placement.token}`)) throw new Error("白板选定位置缺失");
    const pageSeen = new Set<string>();
    for (const reference of this.pageOrder.toArray()) {
      keys(reference, ["id", "token"]);
      id(reference.id);
      id(reference.token);
      const key = `${reference.id}:${reference.token}`;
      if (pageSeen.has(key) || !this.pages.has(reference.id)) throw new Error("白板页位置引用无效");
      pageSeen.add(key);
    }
    for (const [pageId, record] of this.pages)
      if (!pageSeen.has(`${pageId}:${record.get("placement")}`))
        throw new Error("白板页选定位置缺失");
  }

  private visiblePageReferences() {
    return this.pageOrder.toArray().filter(reference => {
      const page = this.pages.get(reference.id);
      return page && this.visible(page) && page.get("placement") === reference.token;
    });
  }

  readElementIdentity(
    target: string,
    options: { includeRemoved?: boolean } = {}
  ): { type: string; contractId: string } | undefined {
    this.active();
    const record = this.elements.get(target);
    if (!record || (!options.includeRemoved && !this.visible(record))) return;
    const contract = this.contract(record);
    const { contractId } = record.get("identity") as { contractId: string };
    return { type: contract.type, contractId };
  }

  readElementData(target: string): { contractId: string; data: WhiteboardData } | undefined {
    this.active();
    const record = this.elements.get(target);
    if (!record || !this.visible(record)) return;
    const { contractId } = record.get("identity") as { contractId: string };
    return frozen({
      contractId,
      data: this.elementData(record, this.contract(record), this.bindings(record)),
    });
  }

  private elementData(
    record: Y.Map<unknown>,
    contract: WhiteboardElementContract,
    bindings: WhiteboardFieldBindings
  ): WhiteboardData {
    const data = readWhiteboardData(record.get("data") as Y.Map<unknown>);
    for (const field of contract.textFields)
      data[field] = (this.strings.get(bindings.data[field]) ?? "").toString();
    return structuredClone(data);
  }

  // 页签订阅只读取标题和顺序，避免为切页解码所有笔迹和正文。
  readPageHeaders() {
    this.active();
    return this.visiblePageReferences().map(({ id }) => ({
      id,
      title: (this.record(this.pages, id).get("title") as Y.Text).toString(),
    }));
  }

  readSummary(): { title: string; pageCount: number } {
    this.active();
    return { title: this.title.toString(), pageCount: this.visiblePageReferences().length };
  }

  private snapshotElement(
    elementId: string,
    children: readonly WhiteboardElementSnapshot[],
    recoveryReason?: WhiteboardElementSnapshot["recoveryReason"]
  ): WhiteboardElementSnapshot {
    const record = this.record(this.elements, elementId),
      contract = this.contract(record),
      bindings = this.bindings(record);
    const data = this.elementData(record, contract, bindings);
    const body = bindings.body;
    return {
      id: elementId,
      type: contract.type,
      contractId: (record.get("identity") as { contractId: string }).contractId,
      ...(record.has("name") ? { name: record.get("name") as string } : {}),
      geometry: structuredClone(record.get("geometry") as WhiteboardGeometry),
      style: structuredClone((record.get("style") as Y.Map<unknown>).toJSON()),
      data,
      fieldBindings: structuredClone(bindings),
      ...(record.has("entity")
        ? {
            entity: structuredClone(
              record.get("entity")
            ) as import("@tau/db-schema/content-identities").ContentEntityReference,
          }
        : {}),
      ...(body
        ? {
            body:
              body.mode === "plain"
                ? (this.strings.get(body.rootId) ?? "").toString()
                : this.hasRichTextRoot(body.rootId)
                  ? structuredClone(this.root(body.rootId).read())
                  : [],
          }
        : {}),
      children,
      ...(recoveryReason ? { recoveryReason } : {}),
    };
  }

  /** 绑定在已隔离的追加事务后复用同一笔的前缀。 */
  readAppendedStroke(
    id: string,
    segmentId: string,
    prefix: readonly WhiteboardElementSnapshot[]
  ): WhiteboardElementSnapshot {
    const segment = this.snapshotElement(segmentId, []);
    return frozen(this.snapshotElement(id, [...prefix, segment]));
  }

  read(): WhiteboardSnapshot {
    this.active();
    // 观察者可能在修订推进前读取新值，事务内的临时视图不能读写稳定缓存。
    const stable = !this.doc._transaction && !this.doc._transactionCleanups.length;
    const cached = stable && (this.readIncrementalSnapshot() ?? this.snapshot);
    if (cached) return cached;
    return this.buildSnapshot(stable);
  }

  protected buildSnapshot(
    stable: boolean,
    unchanged?: ReadonlyMap<string, WhiteboardElementSnapshot>
  ) {
    const revision = this.revision;
    const routing = this.routing(unchanged);
    const reused = unchanged && new Set<object>();
    const element = (id: string): WhiteboardElementSnapshot => {
      const nested = children({ kind: "element", id });
      const reason = routing.recovered.get(id);
      const previous = unchanged?.get(id);
      if (
        previous &&
        previous.recoveryReason === reason &&
        previous.children.length === nested.length &&
        nested.every((child, index) => previous.children[index] === child)
      ) {
        reused?.add(previous);
        return previous;
      }
      return this.snapshotElement(id, nested, reason);
    };
    const children = (parent: WhiteboardParent): WhiteboardElementSnapshot[] =>
      this.order(parent)
        .toArray()
        .filter(reference => {
          const selected = routing.parents.get(reference.id),
            record = this.elements.get(reference.id);
          return (
            selected &&
            sameWhiteboardParent(selected, parent) &&
            record &&
            (record.get("placement") as WhiteboardPlacement).token === reference.token
          );
        })
        .map(reference => element(reference.id));
    const recovered = (pageId: string | null) =>
      [...routing.recovered.keys()]
        .sort()
        .filter(target => routing.pages.get(target) === pageId)
        .map(element);
    const pages = this.visiblePageReferences().map(reference => ({
      id: reference.id,
      title: (this.record(this.pages, reference.id).get("title") as Y.Text).toString(),
      ...(this.record(this.pages, reference.id).has("sketch")
        ? {
            sketch: structuredClone(
              this.record(this.pages, reference.id).get("sketch")
            ) as import("./whiteboard-types").WhiteboardPageSnapshot["sketch"],
          }
        : {}),
      children: children({ kind: "page", id: reference.id }),
      recovery: recovered(reference.id),
    }));
    const snapshot = frozen(
      {
        title: this.title.toString(),
        pages,
        recovery: recovered(null),
        ...(this.presentations.records.size ? { presentations: this.presentations.read() } : {}),
      },
      reused
    );
    if (stable && revision === this.revision) this.snapshot = snapshot;
    return snapshot;
  }

  /** 服务端校验完整候选，已有记录的物理身份不能被普通更新替换。 */
  async validate(previous?: WhiteboardModel): Promise<void> {
    await this.validateAndEncode(previous);
  }

  /** 隔离候选的容量检查和落盘使用同一份 V1 字节。 */
  async validateAndEncode(previous?: WhiteboardModel): Promise<Uint8Array> {
    const dictionary = await validateContentContracts(this.contracts.toJSON());
    return this.validateWithContracts(dictionary, previous);
  }

  validateWithContracts(
    dictionary: ContentContractDictionary,
    previous?: WhiteboardModel
  ): Uint8Array {
    this.active();
    if (this.doc.store.pendingStructs || this.doc.store.pendingDs)
      throw new Error("MISSING_DEPENDENCIES");
    if (!sharedValueEquals(dictionary, this.contracts.toJSON()))
      throw new Error("已核验契约与白板不一致");
    const state = Y.encodeStateAsUpdate(this.doc);
    this.validateState(state.byteLength);
    const roots: string[] = [];
    for (const record of this.elements.values()) {
      const body = this.bindings(record).body;
      if (body?.mode === "richtext") roots.push(body.rootId);
    }
    if (roots.length)
      validateNodeTreeWithContracts(this.doc, dictionary, roots, previous?.doc, {
        allowLocalResources: true,
      });
    if (previous) {
      for (const [key, value] of previous.contracts)
        if (!sharedValueEquals(value, this.contracts.get(key)))
          throw new Error("远端不能改写已有契约");
      previous.assertStableRecords(this);
    }
    return state;
  }

  /** 因果缺口保存在有界内存队列；不物化、不记历史，也不冒充耐久接纳。 */
  async receive(update: Uint8Array): Promise<{ status: "applied" | "pending" }> {
    this.active();
    if (!(update instanceof Uint8Array)) throw new Error("白板增量必须是二进制");
    assertWhiteboardBudget({
      documentBytes: this.queuedBytes + (this.pending?.byteLength ?? 0) + update.byteLength,
    });
    const input = new Uint8Array(update);
    this.queuedBytes += input.byteLength;
    const operation = this.incoming
      .then(() => this.receiveNow(input))
      .finally(() => {
        this.queuedBytes -= input.byteLength;
      });
    this.incoming = operation.catch(() => undefined);
    return operation;
  }
  /** 将未接纳的缺依赖材料交还宿主保全；不能在接收仍进行时清空。 */
  takePendingUpdate(): Uint8Array | undefined {
    this.active();
    if (this.queuedBytes) throw new Error("请等待白板接收完成");
    const update = this.pending?.slice();
    this.pending = undefined;
    this.pendingBase = undefined;
    return update;
  }
  /** 已有结构和删除均被覆盖时，增量不会改变文档。需要打开富文本根的校验仍使用隔离候选。 */
  private isReadOnlyReplay(update: Uint8Array): boolean {
    if (
      this.pending ||
      this.doc.store.pendingStructs ||
      this.doc.store.pendingDs ||
      !this.elements.size
    )
      return false;
    // 新增结构直接走正常接纳，避免给每个新包都构造整份删除快照。
    for (const [client, end] of Y.parseUpdateMeta(update).to) {
      if (Y.getState(this.doc.store, client) < end) return false;
    }
    if (!Y.snapshotContainsUpdate(Y.snapshot(this.doc), update)) return false;
    if ([...this.doc.share.keys()].some(nodePool)) return false;
    for (const record of this.elements.values()) {
      if (this.bindings(record).body?.mode === "richtext") return false;
    }
    return true;
  }

  private async receiveNow(update: Uint8Array): Promise<{ status: "applied" | "pending" }> {
    await waitForDocumentInput(this.doc);
    this.active();
    const merged = this.pending ? Y.mergeUpdates([this.pending, update]) : update;
    assertWhiteboardBudget({ documentBytes: merged.byteLength });
    for (let attempt = 0; attempt < 3; attempt++) {
      const revision = this.revision;
      if (this.isReadOnlyReplay(merged)) {
        await validateContentContracts(this.contracts.toJSON());
        this.active();
        if (revision !== this.revision) continue;
        this.validateState();
        Y.applyUpdate(this.doc, merged, remoteOrigin);
        return { status: "applied" };
      }
      const base = this.pendingBase ?? Y.encodeStateAsUpdateV2(this.doc);
      const trial = this.clone(false, base);
      try {
        Y.applyUpdate(trial.doc, merged, remoteOrigin);
        const state = Y.encodeStateAsUpdate(trial.doc);
        trial.assertBudget(state.byteLength);
        if (trial.doc.store.pendingStructs || trial.doc.store.pendingDs) {
          this.pending = merged;
          this.pendingBase = base;
          return { status: "pending" };
        }
        await validateContentContracts(trial.contracts.toJSON());
        await waitForDocumentInput(this.doc);
        this.active();
        if (revision !== this.revision) continue;
        // 候选在契约校验期间保持私有，复用刚核算的精确编码长度。
        trial.validateState(state.byteLength);
        for (const [key, value] of this.contracts)
          if (!sharedValueEquals(value, trial.contracts.get(key)))
            throw new Error("远端不能改写已有契约");
        this.assertStableRecords(trial);
        Y.applyUpdate(this.doc, merged, remoteOrigin);
        this.pending = undefined;
        this.pendingBase = undefined;
        this.attachRoots();
        return { status: "applied" };
      } finally {
        trial.dispose();
        trial.doc.destroy();
      }
    }
    throw new Error("白板状态已变化，请重试更新");
  }
  private assertStableRecords(candidate: WhiteboardModel): void {
    candidate.presentations.assertStable(this.presentations);
    const same = (left: unknown, right: unknown) =>
      left instanceof Y.AbstractType &&
      right instanceof Y.AbstractType &&
      left.constructor === right.constructor &&
      left._item?.id.client === right._item?.id.client &&
      left._item?.id.clock === right._item?.id.clock;
    for (const [pool, next, fields] of [
      [this.pages, candidate.pages, ["title", "deletions"]],
      [this.elements, candidate.elements, ["data", "style", "deletions"]],
    ] as const)
      for (const [key, record] of pool) {
        const other = next.get(key);
        if (
          !same(record, other) ||
          !other ||
          record.get("creation") !== other.get("creation") ||
          fields.some(field => !same(record.get(field), other.get(field)))
        )
          throw new Error("远端不能重建稳定记录");
        if (pool === this.elements) {
          const before = record.get("identity") as { type: string; contractId: string };
          const after = other.get("identity") as { type: string; contractId: string };
          const previousContract = this.contracts.get(before.contractId);
          const nextContract = candidate.contracts.get(after.contractId);
          const upgrade =
            before.type === after.type &&
            (canUpgradeColumnContract(previousContract, nextContract) ||
              canUpgradeColumnContract(nextContract, previousContract));
          if (
            (!sharedValueEquals(before, after) && !upgrade) ||
            !sharedValueEquals(record.get("fieldBindings"), other.get("fieldBindings"))
          )
            throw new Error("远端不能改写元素身份或文字绑定");
        }
      }
    for (const [key, text] of this.strings)
      if (!same(text, candidate.strings.get(key))) throw new Error("远端不能重建文字根");
    for (const [key, order] of this.orders)
      if (!same(order, candidate.orders.get(key))) throw new Error("远端不能重建顺序根");
    for (const name of [...this.doc.share.keys()].filter(nodePool)) {
      const pool = this.doc.getMap<Y.Map<unknown>>(name),
        next = candidate.doc.getMap<Y.Map<unknown>>(name);
      for (const [key, record] of pool) {
        const other = next.get(key);
        if (
          !same(record, other) ||
          !other ||
          ["content", "properties", "fields", "deletions"].some(
            field => !same(record.get(field), other.get(field))
          )
        )
          throw new Error("远端不能重建富文本节点或文字根");
        const fields = record.get("fields") as Y.Map<unknown>,
          nextFields = other.get("fields") as Y.Map<unknown>;
        for (const [field, value] of fields)
          if (value instanceof Y.AbstractType && !same(value, nextFields.get(field)))
            throw new Error("远端不能重建富文本字段根");
      }
    }
  }
}
