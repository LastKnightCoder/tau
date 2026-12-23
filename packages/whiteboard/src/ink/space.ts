import type { WhiteboardElementSnapshot } from "@tau/collaboration";
import { whiteboardEditingFields } from "@tau/collaboration";
import { tiltedBounds } from "../utils/tilt";
import type { ElementBounds } from "../types/element";
import type { InkTarget, StrokeView } from "./model";

type Node = WhiteboardElementSnapshot;
type Entry = { node: Node; order: number; target?: InkTarget; visited: number };

const cellSize = 256;
const maxCells = 256;

// 极长斜线和超大查询不能按面积展开。负坐标与格线上的端点也必须保留。
function visitCells(
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  visit: (x: number, y: number) => void
) {
  const x0 = Math.floor(minX / cellSize),
    y0 = Math.floor(minY / cellSize);
  const x1 = Math.floor(maxX / cellSize),
    y1 = Math.floor(maxY / cellSize);
  if (
    !Number.isSafeInteger(x0) ||
    !Number.isSafeInteger(x1) ||
    !Number.isSafeInteger(y0) ||
    !Number.isSafeInteger(y1) ||
    (x1 - x0 + 1) * (y1 - y0 + 1) > maxCells
  )
    return false;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) visit(x, y);
  return true;
}

function overlaps(a: ElementBounds, b: ElementBounds) {
  return a.minX <= b.maxX && a.minY <= b.maxY && a.maxX >= b.minX && a.maxY >= b.minY;
}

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
  private readonly rows = new Map<number, Map<number, Set<Entry>>>();
  private readonly large = new Set<Entry>();
  private readonly entries = new Map<string, Entry>();
  private list?: InkTarget[];
  private nextOrder = 0;
  private queryNumber = 0;
  constructor(private readonly resolve: (node: Node) => StrokeView) {}

  // 屏外只保留不可变节点和顺序，首次查到才建立外框和命中对象。
  private target(entry: Entry) {
    if (entry.target) return entry.target;
    const g = entry.node.geometry;
    const bounds = g.rotation
      ? tiltedBounds(g, g.rotation)
      : { minX: g.x, minY: g.y, maxX: g.x + g.width, maxY: g.y + g.height };
    return (entry.target = new Target(entry.node, bounds, this.resolve));
  }
  private cells(entry: Entry, visit: (x: number, y: number) => void) {
    const g = entry.node.geometry;
    if (!g.rotation) return visitCells(g.x, g.y, g.x + g.width, g.y + g.height, visit);
    const b = this.target(entry).bounds;
    return visitCells(b.minX, b.minY, b.maxX, b.maxY, visit);
  }
  private remove(entry: Entry) {
    this.entries.delete(entry.node.id);
    if (this.large.delete(entry)) return;
    this.cells(entry, (x, y) => {
      const row = this.rows.get(y);
      const cell = row?.get(x);
      if (!row || !cell) return;
      cell.delete(entry);
      if (!cell.size) row.delete(x);
      if (!row.size) this.rows.delete(y);
    });
  }
  private insert(node: Node, order: number) {
    if (node.type !== "handwrite") return;
    const flags = whiteboardEditingFields(node.style);
    if (node.data.locked || node.data.groupId || flags.locked || flags.groupId) return;
    const entry: Entry = { node, order, visited: 0, target: undefined };
    this.entries.set(node.id, entry);
    const indexed = this.cells(entry, (x, y) => {
      let row = this.rows.get(y);
      if (!row) this.rows.set(y, (row = new Map()));
      let cell = row.get(x);
      if (!cell) row.set(x, (cell = new Set()));
      cell.add(entry);
    });
    if (!indexed) this.large.add(entry);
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
      else {
        existing.node = node;
        existing.target = undefined;
      }
    }
    this.roots = after;
    this.list = undefined;
  }

  update(roots: readonly Node[]) {
    if (this.roots === roots) return this;
    roots.forEach((node, order) => {
      const existing = this.entries.get(node.id);
      if (existing?.node === node) existing.order = order;
      else {
        if (existing) this.remove(existing);
        this.insert(node, order);
      }
    });
    for (const entry of this.entries.values()) {
      if (roots[entry.order] !== entry.node) this.remove(entry);
    }
    this.roots = roots;
    this.nextOrder = roots.length;
    this.list = undefined;
    return this;
  }

  get all() {
    return (this.list ??= Array.from(this.entries.values())
      .sort((a, b) => a.order - b.order)
      .map(entry => this.target(entry)));
  }

  get size() {
    return this.entries.size;
  }
  get(id: string) {
    const entry = this.entries.get(id);
    return entry && this.target(entry);
  }

  query(box: ElementBounds) {
    const matches: Entry[] = [];
    // 跨格命中只保留一次。查询不驻留上次的候选集合。
    const query = ++this.queryNumber;
    const collect = (entry: Entry) => {
      if (entry.visited === query) return;
      entry.visited = query;
      if (overlaps(this.target(entry).bounds, box)) matches.push(entry);
    };
    const indexed = visitCells(box.minX, box.minY, box.maxX, box.maxY, (x, y) =>
      this.rows.get(y)?.get(x)?.forEach(collect)
    );
    if (!indexed) return this.all.filter(t => overlaps(t.bounds, box));
    this.large.forEach(collect);
    return matches.sort((a, b) => a.order - b.order).map(entry => this.target(entry));
  }
}
