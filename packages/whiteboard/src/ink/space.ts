import type { WhiteboardElementSnapshot } from "@tau/collaboration";
import { whiteboardEditingFields } from "@tau/collaboration";
import { tiltedBounds } from "../utils/tilt";
import type { ElementBounds } from "../types/element";
import type { InkTarget, StrokeView } from "./model";

type Node = WhiteboardElementSnapshot;
type Entry = { node: Node; order: number; target?: InkTarget; visited: number };

type Region = { nodes: Node[]; order: number; bounds: ElementBounds };
const cellSize = 256;
const groupSize = 64;
const regionSpan = 4 * cellSize;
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

function contains(outer: ElementBounds, inner: ElementBounds) {
  return (
    outer.minX <= inner.minX &&
    outer.minY <= inner.minY &&
    outer.maxX >= inner.maxX &&
    outer.maxY >= inner.maxY
  );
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
  private readonly regions = new Set<Region>();
  private tail?: Region;
  private activeBox?: ElementBounds;
  private lastStyle?: Node["style"];
  private styleExcluded = false;
  private deferred = 0;
  private readonly entries = new Map<string, Entry>();
  private list?: InkTarget[];
  private nextOrder = 0;
  private queryNumber = 0;
  constructor(private readonly resolve: (node: Node) => StrokeView) {}

  // 屏外只保留不可变节点和顺序，首次查到才建立外框和命中对象。
  private target(entry: Entry): InkTarget {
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
    if (this.lastStyle !== node.style) {
      const flags = whiteboardEditingFields(node.style);
      this.styleExcluded = !!(flags.locked || flags.hidden || flags.groupId);
      this.lastStyle = node.style;
    }
    if (node.data.locked || node.data.hidden === true || node.data.groupId || this.styleExcluded)
      return;
    const g = node.geometry;
    // 这里只合并连续笔序，保留真实外框。长笔和旋转笔仍用逐笔空间索引。
    if (!g.rotation && g.width <= regionSpan && g.height <= regionSpan) {
      const last = this.tail;
      if (
        !last ||
        last.nodes.length >= groupSize ||
        last.order + last.nodes.length !== order ||
        g.x > last.bounds.maxX + regionSpan ||
        g.y > last.bounds.maxY + regionSpan ||
        g.x + g.width < last.bounds.minX - regionSpan ||
        g.y + g.height < last.bounds.minY - regionSpan
      ) {
        this.tail = {
          order,
          nodes: [node],
          bounds: { minX: g.x, minY: g.y, maxX: g.x + g.width, maxY: g.y + g.height },
        };
        this.regions.add(this.tail);
      } else {
        const b = last.bounds;
        b.minX = Math.min(g.x, b.minX);
        b.minY = Math.min(g.y, b.minY);
        b.maxX = Math.max(g.x + g.width, b.maxX);
        b.maxY = Math.max(g.y + g.height, b.maxY);
        last.nodes.push(node);
      }
      this.deferred++;
      return;
    }
    this.index(node, order);
  }
  private index(node: Node, order: number) {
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
  private activate(region: Region) {
    if (region === this.tail) this.tail = undefined;
    this.regions.delete(region);
    this.deferred -= region.nodes.length;
    for (let i = 0; i < region.nodes.length; i++) this.index(region.nodes[i], region.order + i);
  }

  // 追加由已核对的单笔投影通知。重排、撤销和远端修改按不可变节点身份做差量更新。
  append(before: readonly Node[], after: readonly Node[], node: Node) {
    if (this.roots !== before || after.length !== before.length + 1 || after.at(-1) !== node)
      return;
    this.activeBox = undefined;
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
    // 删除目标可能来自外部选区，尚未命中过细网格。
    if (this.deferred) {
      for (const id of changes.keys()) {
        if (this.entries.has(id)) continue;
        this.activateSelection(new Set(changes.keys()));
        break;
      }
    }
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
    this.regions.clear();
    this.tail = undefined;
    this.activeBox = undefined;
    this.deferred = 0;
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
    for (const region of this.regions) this.activate(region);
    return (this.list ??= Array.from(this.entries.values())
      .sort((a, b) => a.order - b.order)
      .map(entry => this.target(entry)));
  }

  get size() {
    return this.entries.size + this.deferred;
  }
  // 命中和圈选一般已在细网格里。远端改动或外部选区可能指向尚未访问的区域。
  private activateSelection(ids: ReadonlySet<string>) {
    if (!this.deferred) return;
    let missing = 0;
    for (const id of ids) if (!this.entries.has(id)) missing++;
    if (!missing) return;
    for (const region of this.regions) {
      let count = 0;
      for (const node of region.nodes) if (ids.has(node.id)) count++;
      if (!count) continue;
      this.activate(region);
      missing -= count;
      if (!missing) return;
    }
  }
  selected(wanted: ReadonlySet<string>, order: "layer" | "input" = "layer") {
    this.activateSelection(wanted);
    const entries: Entry[] = [];
    for (const id of wanted) {
      const entry = this.entries.get(id);
      if (entry) entries.push(entry);
    }
    if (order === "layer") entries.sort((a, b) => a.order - b.order);
    return entries.map(entry => this.target(entry));
  }
  get(id: string) {
    if (this.deferred && !this.entries.has(id)) this.activateSelection(new Set([id]));
    const entry = this.entries.get(id);
    return entry && this.target(entry);
  }

  // 全部组都在裁剪区内时可复用整层，避免缩放时临时创建每一笔的命中对象。
  canKeepLayer(box: ElementBounds) {
    if (this.entries.size) return false;
    for (const region of this.regions) if (!contains(box, region.bounds)) return false;
    return true;
  }
  private prepare(box: ElementBounds) {
    const { minX, minY, maxX, maxY } = box;
    if (this.activeBox && contains(this.activeBox, box)) return;
    const active = {
      minX: minX - cellSize,
      minY: minY - cellSize,
      maxX: maxX + cellSize,
      maxY: maxY + cellSize,
    };
    for (const region of this.regions) if (overlaps(region.bounds, active)) this.activate(region);
    this.activeBox = active;
  }
  query(box: ElementBounds, use: "browse" | "edit" = "edit") {
    const matches: Entry[] = [];
    // 跨格命中只保留一次。查询不驻留上次的候选集合。
    const query = ++this.queryNumber;
    const collect = (entry: Entry) => {
      if (entry.visited === query) return;
      entry.visited = query;
      if (overlaps(this.target(entry).bounds, box)) matches.push(entry);
    };
    // 平移和预读只临时取出相交笔。只有编辑才需要常驻细网格。
    if (use === "browse") {
      for (const { bounds, nodes, order } of this.regions) {
        if (!overlaps(bounds, box)) continue;
        for (let i = 0; i < nodes.length; i++) {
          const node = nodes[i],
            g = node.geometry;
          if (
            g.x <= box.maxX &&
            g.y <= box.maxY &&
            g.x + g.width >= box.minX &&
            g.y + g.height >= box.minY
          )
            matches.push({ node, order: order + i, visited: query, target: undefined });
        }
      }
    } else if (this.deferred) this.prepare(box);
    const indexed = visitCells(box.minX, box.minY, box.maxX, box.maxY, (x, y) =>
      this.rows.get(y)?.get(x)?.forEach(collect)
    );
    if (!indexed) this.entries.forEach(collect);
    else this.large.forEach(collect);
    return matches.sort((a, b) => a.order - b.order).map(entry => this.target(entry));
  }
}
