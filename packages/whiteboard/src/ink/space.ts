import type { WhiteboardElementSnapshot } from "@tau/collaboration";
import { whiteboardEditingFields } from "@tau/collaboration";
import { tiltedBounds } from "../utils/tilt";
import type { ElementBounds } from "../types/element";
import type { InkTarget, StrokeView } from "./model";

type Node = WhiteboardElementSnapshot;
type Entry = { target: InkTarget; order: number; cells: string[] | null };

const cellSize = 256;
const maxCells = 256;

// 极长斜线和超大查询不能按面积展开。负坐标与格线上的端点也必须保留。
function coverage({ minX, minY, maxX, maxY }: ElementBounds) {
  const x0 = Math.floor(minX / cellSize),
    y0 = Math.floor(minY / cellSize);
  const x1 = Math.floor(maxX / cellSize),
    y1 = Math.floor(maxY / cellSize);
  if (![x0, y0, x1, y1].every(Number.isSafeInteger) || (x1 - x0 + 1) * (y1 - y0 + 1) > maxCells)
    return null;
  const keys: string[] = [];
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) keys.push(x + "," + y);
  return keys;
}

function overlaps(a: ElementBounds, b: ElementBounds) {
  return a.minX <= b.maxX && a.minY <= b.maxY && a.maxX >= b.minX && a.maxY >= b.minY;
}

// 共用惰性访问器，避免给屏外每一笔额外创建闭包。
class Target implements InkTarget {
  constructor(
    readonly node: Node,
    readonly bounds: ElementBounds,
    private readonly resolve: (node: Node) => StrokeView
  ) {}
  get view() {
    return this.resolve(this.node);
  }
}

export class InkSpace {
  private roots?: readonly Node[];
  private readonly cells = new Map<string, Set<Entry>>();
  private readonly large = new Set<Entry>();
  private readonly entries = new Map<string, Entry>();
  private list?: InkTarget[];
  private nextOrder = 0;

  constructor(private readonly resolve: (node: Node) => StrokeView) {}

  private remove(entry: Entry) {
    this.entries.delete(entry.target.node.id);
    if (!entry.cells) this.large.delete(entry);
    else
      for (const key of entry.cells) {
        const cell = this.cells.get(key);
        cell?.delete(entry);
        if (!cell?.size) this.cells.delete(key);
      }
  }

  private insert(node: Node, order: number) {
    if (node.type !== "handwrite") return;
    const flags = whiteboardEditingFields(node.style);
    if (node.data.locked || node.data.groupId || flags.locked || flags.groupId) return;
    const { geometry: g } = node;
    const bounds = g.rotation
      ? tiltedBounds(g, g.rotation)
      : { minX: g.x, minY: g.y, maxX: g.x + g.width, maxY: g.y + g.height };
    const target = new Target(node, bounds, this.resolve);
    const entry = { target, order, cells: coverage(bounds) };
    this.entries.set(node.id, entry);
    if (!entry.cells) this.large.add(entry);
    else
      for (const key of entry.cells) {
        let cell = this.cells.get(key);
        if (!cell) this.cells.set(key, (cell = new Set()));
        cell.add(entry);
      }
  }

  // 追加由已核对的单笔投影通知。重排、撤销和远端修改按不可变节点身份做差量更新。
  append(before: readonly Node[], after: readonly Node[], node: Node) {
    if (this.roots !== before || after.length !== before.length + 1 || after.at(-1) !== node)
      return;
    this.insert(node, this.nextOrder++);
    this.roots = after;
    this.list = undefined;
  }

  // 擦除只改变命中笔，保留原层序空位。后续新笔排在所有旧笔之后。
  erase(
    before: readonly Node[],
    after: readonly Node[],
    changes: ReadonlyMap<string, { node: Node; removed: boolean }>
  ) {
    if (this.roots !== before) return;
    for (const [id, { node, removed }] of changes) {
      const existing = this.entries.get(id);
      if (!existing) continue;
      if (removed) this.remove(existing);
      else existing.target = new Target(node, existing.target.bounds, this.resolve);
    }
    this.roots = after;
    this.list = undefined;
  }

  update(roots: readonly Node[]) {
    if (this.roots === roots) return this;
    roots.forEach((node, order) => {
      const existing = this.entries.get(node.id);
      if (existing?.target.node === node) existing.order = order;
      else {
        if (existing) this.remove(existing);
        this.insert(node, order);
      }
    });
    for (const entry of this.entries.values()) {
      if (roots[entry.order] !== entry.target.node) this.remove(entry);
    }
    this.roots = roots;
    this.nextOrder = roots.length;
    this.list = undefined;
    return this;
  }

  get all() {
    return (this.list ??= Array.from(this.entries.values())
      .sort((a, b) => a.order - b.order)
      .map(entry => entry.target));
  }

  get size() {
    return this.entries.size;
  }
  get(id: string) {
    return this.entries.get(id)?.target;
  }

  query(box: ElementBounds) {
    const keys = coverage(box);
    if (!keys) return this.all.filter(t => overlaps(t.bounds, box));
    const matches = new Set<Entry>();
    const collect = (entry: Entry) => {
      if (overlaps(entry.target.bounds, box)) matches.add(entry);
    };
    this.large.forEach(collect);
    for (const key of keys) this.cells.get(key)?.forEach(collect);
    return Array.from(matches)
      .sort((a, b) => a.order - b.order)
      .map(entry => entry.target);
  }
}
