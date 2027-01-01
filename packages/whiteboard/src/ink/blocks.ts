import {
  assertWhiteboardGeometry,
  assertWhiteboardJson,
  WHITEBOARD_LIMITS,
  WHITEBOARD_EDITING_STYLE_KEYS,
  INK_PACK_BYTES,
  LOCAL_ASSET_PREFIX,
  decodeWhiteboardSamples,
  encodeWhiteboardSamples,
  type InkDraft,
  type InkRow,
  type InkDrafts,
  type WhiteboardData,
  type WhiteboardElementSnapshot,
  type WhiteboardGeometry,
  type WhiteboardJson,
  type WhiteboardModelCommand,
  type WhiteboardTransfer,
  type TransferElement,
} from "@tau/collaboration";
import { blockType, packType, InkPacks, inkPack, type InkPack, type InkSampleIndex } from "./packs";
import { matchesCanvasContract, type WhiteboardCanvasType } from "../collaboration/types";
import {
  checkBrush,
  checkedSamples,
  checkSampleRows,
  checkStrokeFields,
  segment,
} from "./stroke-data";
import type { StoredBrush } from "./pressure";
import {
  InkPackIndex,
  decodeStyle,
  encodeStyle,
  decodePackBrush,
  readInkProfile,
} from "./pack-index";

type Types = Readonly<Record<string, WhiteboardCanvasType>>;
type Node = WhiteboardElementSnapshot;
type Command = WhiteboardModelCommand;
type Input = {
  key: string;
  geometry: WhiteboardGeometry;
  style: WhiteboardData;
  rows: readonly number[];
  brush: WhiteboardJson | null;
};

const invalid = () => new Error("手写块数据异常，已保留原始记录");
const validField = (field: string) => /^[A-Za-z0-9._-]{1,100}$/.test(field);
const validKey = (key: string) => /^[A-Za-z0-9_-]{1,80}$/.test(key);
const tileSize = 1024;
// 块内用既有的独立样式字段存储宿主状态，展开时与普通内置手写一样从 data 读写。
const editingProperties = new Map(
  Object.entries(WHITEBOARD_EDITING_STYLE_KEYS).map(([property, key]) => ["style-" + key, property])
);
function editingField(name: string) {
  if (!Object.hasOwn(WHITEBOARD_EDITING_STYLE_KEYS, name)) throw invalid();
  return "style-" + WHITEBOARD_EDITING_STYLE_KEYS[name];
}
function checkEditingValue(name: string, value: unknown) {
  if (name === "groupId" ? typeof value !== "string" || !value : typeof value !== "boolean")
    throw invalid();
}

const bytes = new TextEncoder();
type Tail = {
  index?: InkPackIndex;
  id: string;
  page: string;
  x: number;
  y: number;
  count: number;
  size: number;
};

// 只追加到本次输入会话自己新建的末块，避免撤销建块时带走另一设备的新增笔迹。
export class InkBlockWriter {
  private tail?: Tail;
  constructor(private readonly types: Types) {}
  append(page: string, lastId: string | undefined, input: Input, drafts?: InkDrafts) {
    const { geometry, style, key, rows, brush } = input;
    const columns = brush === null ? 3 : 4;
    if (!validKey(key) || geometry.rotation !== 0) throw invalid();
    assertWhiteboardGeometry(geometry);
    assertWhiteboardJson(style);
    assertWhiteboardJson(brush);
    const { x, y, width, height } = geometry;
    const tx = Math.floor(x / tileSize) * tileSize,
      ty = Math.floor(y / tileSize) * tileSize;
    const packed = encodeWhiteboardSamples(rows, columns);
    const source = [x, y, width, height, rows.length / columns, encodeStyle(style), brush, packed];
    const size = bytes.encode(JSON.stringify(source)).length + key.length + 16;
    const tail = this.tail;
    // 格线两侧反复书写时给末块留半格余量。真正命中仍按笔迹的完整外框。
    const margin = tileSize / 2;
    const fresh =
      !tail ||
      tail.page !== page ||
      tail.id !== lastId ||
      !!tail.index !== !!drafts ||
      (drafts && !drafts.appending(LOCAL_ASSET_PREFIX + tail.id, tail.count)) ||
      x < tail.x - margin ||
      x >= tail.x + tileSize + margin ||
      y < tail.y - margin ||
      y >= tail.y + tileSize + margin ||
      tail.count >= 64 ||
      tail.size + size > 32 * 1024;
    const block = fresh
      ? {
          index: drafts ? new InkPackIndex() : undefined,
          id: crypto.randomUUID(),
          page,
          x: tx,
          y: ty,
          count: 0,
          size: 0,
        }
      : tail;
    const draft: InkDraft | undefined = drafts
      ? { source: LOCAL_ASSET_PREFIX + block.id, index: block.count, row: [key, packed] }
      : undefined;
    if (draft) source[source.length - 1] = draft.index;
    const tuple = [block.count, ...source];
    const patch = { ["s/" + key]: block.index ? block.index.encode(tuple) : JSON.stringify(tuple) };
    const command: Command = fresh
      ? {
          type: "create",
          id: block.id,
          contractId: this.types[draft ? packType : blockType].contractId,
          parent: { kind: "page", id: page },
          geometry: { x: tx, y: ty, width: tileSize, height: tileSize, rotation: 0 },
          data:
            draft && block.index
              ? { source: draft.source, byFile: true, profile: block.index.profile, ...patch }
              : patch,
        }
      : { type: "set_data", id: block.id, patch };
    this.tail = { ...block, count: block.count + 1, size: block.size + size };
    return { command, id: block.id, draft };
  }
}

type Entry = {
  key: string;
  block: string;
  raw: string;
  profile?: string;
  pack?: InkPack;
  edits: ReadonlyMap<string, string>;
  order: number;
  source: Node;
  node: Node;
  removed: boolean;
};
const emptyEdits: ReadonlyMap<string, string> = new Map();
const fields = Object.freeze({ data: Object.freeze({}) });
const buffers = new WeakMap<WhiteboardData, { rows(): Float64Array; release(): void }>();

export function timedPoints(rows: Float64Array) {
  const points: { x: number; y: number; pressure: number; time: number }[] = [];
  for (let i = 0; i < rows.length; i += 4)
    points.push({ x: rows[i], y: rows[i + 1], pressure: rows[i + 2], time: rows[i + 3] });
  return points;
}

// 输入仅来自 JSON.parse。对比已校验过的相邻笔，点数单独核对，其他字段必须完全一致。
function sameFields(previous: WhiteboardData, current: WhiteboardData, header = false) {
  const keys = Object.keys(previous);
  if (keys.length !== Object.keys(current).length) return false;
  for (const key of keys) {
    const a = previous[key],
      b = current[key];
    if (b === undefined) return false;
    if (Object.is(a, b) || (header && key === "count")) continue;
    if (
      header &&
      key === "brush" &&
      a &&
      b &&
      typeof a === "object" &&
      typeof b === "object" &&
      !Array.isArray(a) &&
      !Array.isArray(b) &&
      sameFields(a as WhiteboardData, b as WhiteboardData)
    )
      continue;
    return false;
  }
  return true;
}

function brushData(brush: WhiteboardData, previous?: WhiteboardJson) {
  const last = previous as WhiteboardData | undefined;
  if (last && sameFields(last, brush, true))
    return last.count === brush.count ? last : Object.freeze({ ...last, count: brush.count });
  assertWhiteboardJson(brush, 1);
  if (brush.brush && typeof brush.brush === "object") Object.freeze(brush.brush);
  return Object.freeze(brush);
}

type Source = {
  segmentId: string;
  key: string;
  pack?: InkPack;
  packs: InkPacks;
  count: number;
  packed: number | string;
  children?: readonly Node[];
};
const sources = new WeakMap<Node, Source>();
// 共用访问器。只有访问分段、编辑或导出时，才为这一笔生成子节点。
const childrenProperty = {
  enumerable: true,
  get(this: Node) {
    const source = sources.get(this);
    if (!source) throw invalid();
    if (source.children) return source.children;
    const { segmentId, key, pack, packs, count, packed } = source;
    let samples: WhiteboardJson[] | undefined;
    let buffer: Float64Array | undefined;
    const cols = this.data.inkStroke === undefined ? 3 : 4;
    const rows = () =>
      (buffer ??= pack
        ? packs.samples(pack, key, packed as number, count, cols)
        : decodeWhiteboardSamples(packed as string, count, cols));
    const part: Node = {
      id: this.id + ".points",
      contractId: segmentId,
      type: segment,
      geometry: this.geometry,
      style: {},
      fieldBindings: fields,
      children: [],
      data: {
        get points() {
          if (samples) return samples;
          const values = rows();
          if (cols === 4) return (samples = timedPoints(values));
          const points: WhiteboardJson[] = [];
          for (let i = 0; i < values.length; i += 3)
            points.push({ x: values[i], y: values[i + 1], pressure: values[i + 2] });
          buffer = undefined;
          return (samples = points);
        },
      },
    };
    buffers.set(part.data, {
      rows,
      release() {
        samples = undefined;
        buffer = undefined;
      },
    });

    return (source.children = [part]);
  },
};

function lazyStroke(
  id: string,
  contractId: string,
  geometry: WhiteboardGeometry,
  style: WhiteboardData,
  data: WhiteboardData,
  source: Source
) {
  const node = Object.defineProperty(
    {
      id,
      type: "handwrite",
      contractId,
      geometry,
      style,
      name: "手写",
      data,
      fieldBindings: fields,
    } satisfies Omit<Node, "children">,
    "children",
    childrenProperty
  ) as Node;
  sources.set(node, source);
  return node;
}

// 展开节点会触发分段 getter。几何不变时让新旧投影共享同一份惰性原笔。
function editStroke(
  node: Node,
  data: WhiteboardData,
  style = node.style,
  geometry = node.geometry
) {
  const source = sources.get(node);
  if (source && geometry === node.geometry)
    return lazyStroke(node.id, node.contractId, geometry, style, data, source);
  const children = geometry === node.geometry ? node.children : [{ ...node.children[0], geometry }];
  return { ...node, data, style, geometry, children };
}

// 点列只存于各笔的分段。块内笔刷相同时，未编辑的外层占位字段可以共享。
const segmented = Object.freeze({
  segmented: true,
  points: Object.freeze([]),
  outline: Object.freeze([]),
});

function decodeSource(
  types: Types,
  id: string,
  raw: string,
  key: string,
  packs: InkPacks,
  pack?: InkPack,
  profile?: ReturnType<typeof readInkProfile>,
  last?: Node
) {
  const tuple = JSON.parse(raw);
  if (!Array.isArray(tuple) || tuple.length !== 9) throw invalid();
  const [order, x, y, width, height, count, original, code, packed] = tuple;
  if (
    !Number.isSafeInteger(order) ||
    order < 0 ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > 1024 ||
    (pack
      ? !Number.isSafeInteger(packed) || packed < 0
      : typeof packed !== "string" || !packed.length || packed.length > 48 * 1024)
  )
    throw invalid();
  const geometry: WhiteboardGeometry = { x, y, width, height, rotation: 0 };
  assertWhiteboardGeometry(geometry);
  let inkStroke: WhiteboardData | undefined;
  let style: WhiteboardData;
  if (profile && original === 0) {
    style = profile.style;
    inkStroke = profile.brush(code, count) ?? undefined;
  } else {
    if (!original || typeof original !== "object") throw invalid();
    const brush = profile ? decodePackBrush(code, count) : code;
    if (brush !== null) {
      if (!brush || brush.count !== count) throw invalid();
      inkStroke = brushData(brush, last?.data.inkStroke);
    }
    style = decodeStyle(original);
    if (last && sameFields(last.style, style)) style = last.style;
    else {
      assertWhiteboardJson(style);
      Object.freeze(style);
    }
  }
  const data = !inkStroke
    ? segmented
    : last?.data.inkStroke === inkStroke
      ? last.data
      : Object.freeze({ ...segmented, inkStroke });
  const node = lazyStroke(id, types.handwrite.contractId, geometry, style, data, {
    segmentId: types[segment].contractId,
    key,
    pack,
    packs,
    count,
    packed,
  });
  return { order, source: node };
}

// 切口、删除、变换与原笔独立。撤销时从同一份未编辑原笔重放仍存在的字段。
function applyEdits(source: Node, edits: ReadonlyMap<string, string>) {
  if (!edits.size) return { node: source, removed: false };
  let { geometry, style } = source;
  const data: Record<string, WhiteboardJson> = { ...source.data };
  let removed = false;
  for (const [field, value] of edits) {
    if (field.startsWith("remove-") && value === "1") removed = true;
    else if (field.startsWith("cut-")) data[field] = value;
    else if (field === "geometry") geometry = JSON.parse(value);
    else if (field.startsWith("style-") && field.length > 6) {
      const property = editingProperties.get(field);
      const parsed = JSON.parse(value);
      if (!property) style = { ...style, [field.slice(6)]: parsed };
      else if (parsed !== null) {
        checkEditingValue(property, parsed);
        data[property] = parsed;
      }
    } else if (field === "tipWidth") data.tipWidth = JSON.parse(value);
    else throw invalid();
  }
  if (geometry !== source.geometry) assertWhiteboardGeometry(geometry);
  if (style !== source.style) assertWhiteboardJson(style);
  if (data.tipWidth !== undefined) assertWhiteboardJson(data.tipWidth);
  return { node: editStroke(source, data, style, geometry), removed };
}

function readBlock(
  types: Types,
  root: Pick<Node, "id" | "type" | "data" | "contractId">,
  previous: Map<string, Entry>,
  packs: InkPacks
) {
  const pack = root.type === packType ? inkPack(root.data) : undefined;
  const profile =
    pack && root.contractId === types[packType].contractId
      ? readInkProfile(root.data.profile)
      : undefined;
  const strokes = new Map<string, string>();
  const patches = new Map<string, Map<string, string>>();
  for (const [field, value] of Object.entries(root.data)) {
    if (profile && field === "profile") continue;
    if (pack && (field === "source" || field === "hash" || field === "size" || field === "byFile"))
      continue;
    if (typeof value !== "string") throw invalid();
    if (field.startsWith("s/")) {
      const key = field.slice(2);
      if (!validKey(key)) throw invalid();
      strokes.set(key, value);
    } else if (field.startsWith("e/")) {
      const split = field.indexOf("/", 2);
      if (split < 0) throw invalid();
      const key = field.slice(2, split);
      const edit = field.slice(split + 1);
      if (!validKey(key) || !validField(edit)) throw invalid();
      let patch = patches.get(key);
      if (!patch) patches.set(key, (patch = new Map()));
      patch.set(edit, value);
    } else throw invalid();
  }
  const entries: Entry[] = [];
  let template: Node | undefined;
  for (const [key, raw] of strokes) {
    const id = root.id + "." + key;
    const previousEntry = previous.get(id);
    const prior =
      previousEntry?.pack?.id === pack?.id && previousEntry?.profile === profile?.raw
        ? previousEntry
        : undefined;
    const edits = patches.get(key) ?? emptyEdits;
    if (
      prior &&
      prior.raw === raw &&
      prior.edits.size === edits.size &&
      (!edits.size || [...edits].every(([k, v]) => prior.edits.get(k) === v))
    ) {
      entries.push(prior);
      continue;
    }
    const { order, source } =
      prior?.raw === raw
        ? prior
        : decodeSource(types, id, raw, key, packs, pack, profile, template);
    if (source !== prior?.source) template = source;
    entries.push({
      key,
      block: root.id,
      raw,
      profile: profile?.raw,
      edits,
      order,
      source,
      pack,
      ...applyEdits(source, edits),
    });
  }
  return entries.sort((a, b) => a.order - b.order || (a.key < b.key ? -1 : 1));
}

// 只在当前页展开轻量外框。物理快照继续用于同步、导出和整页操作。
export class InkBlocks {
  private roots?: readonly Node[];
  private expanded: readonly Node[] = [];
  // 与物理根节点对齐，记录各块在已展开笔序中的起点。全被擦除的块仍有起点。
  private offsets: number[] = [];
  private entries = new Map<string, Entry>();
  private readonly cache = new WeakMap<Node, Entry[]>();
  private keys = new Set<string>();
  private readonly packed = new WeakSet<Node>();
  private hasBlocks = false;
  private external = false;
  private cold?: Map<string, Entry[]>;
  private inlineLength = 0;
  // 已编码字符串长度只作保守的分流依据，最终容量仍由白板模型核算。
  shouldPack(inlineLimit = WHITEBOARD_LIMITS.documentBytes / 4) {
    return this.external || this.inlineLength >= inlineLimit;
  }
  constructor(
    private readonly types: Types,
    readonly packs = new InkPacks()
  ) {}
  get hasPacks() {
    return this.external;
  }
  *exportSources(elements: readonly { id: string }[]) {
    if (!this.external) return;
    for (const element of elements) {
      const entry = this.entries.get(element.id);
      if (entry?.pack && !entry.removed) yield entry.pack;
    }
  }
  waiting(id: string) {
    if (!this.external) return false;
    const entry = this.entries.get(id);
    return !!entry?.pack && !this.packs.has(entry.pack);
  }
  visible(
    ids: ReadonlySet<string>,
    ahead?: () => Iterable<string>,
    inRange?: (node: Node) => boolean
  ) {
    this.cold = undefined;
    if (!this.external) {
      if (this.packs.active) this.packs.show(new Map());
      return;
    }
    const sources = new Map<string, InkPack>();
    // 只收集密集纯手写层中尚未读取的可见原笔。预读不提前做几何计算。
    if (inRange && ids.size >= 512) this.cold = new Map();
    const required = inRange ? new Map<string, InkPack>() : sources;
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (!entry?.pack) continue;
      const { pack, node } = entry;
      sources.set(pack.id, pack);
      if (this.cold && pack.hash && node.data.inkStroke !== undefined && !this.packs.has(pack)) {
        let batch = this.cold.get(pack.id);
        if (!batch) this.cold.set(pack.id, (batch = []));
        batch.push(entry);
      }
      if (inRange && !required.has(pack.id) && inRange(node)) required.set(pack.id, pack);
    }
    const extra = new Map<string, InkPack>();
    // 相邻笔记区的多份小原件可能同时越过屏幕边缘。按总字节限额预读，按最低计费限制文件数。
    let budget = 4 * INK_PACK_BYTES;
    if (ahead)
      for (const id of ahead()) {
        const pack = this.entries.get(id)?.pack;
        if (!pack || sources.has(pack.id) || extra.has(pack.id)) continue;
        const size = Math.max(64 * 1024, pack.size ?? INK_PACK_BYTES);
        if (size > budget) break;
        extra.set(pack.id, pack);
        budget -= size;
      }
    this.packs.show(sources, extra, required);
  }
  preparing(pack: InkPack) {
    const entries = this.cold?.get(pack.id);
    if (entries) return new Set(entries.map(entry => entry.node));
  }
  pressureBatch(pack: InkPack, rows: readonly InkRow[]) {
    const entries = this.cold?.get(pack.id);
    if (!entries || entries.length < 32) return;
    const batch: { node: Node; encoded: string }[] = [];
    for (const entry of entries) {
      const index = sources.get(entry.source)?.packed;
      const row = typeof index === "number" ? rows[index] : undefined;
      if (!row || row[0] !== entry.key) return;
      batch.push({ node: entry.node, encoded: row[1] });
    }
    return batch;
  }
  get active() {
    return this.hasBlocks;
  }
  get(id: string) {
    const entry = this.entries.get(id);
    return entry && !entry.removed ? entry.node : undefined;
  }
  // 完整投影可能同时收到其他编辑。仅同一原件且恰好追加了本批切口时允许复用。
  confirmsCuts(before: Node, next: Node, added: Readonly<Record<string, string>>) {
    const source = sources.get(before);
    if (
      !source ||
      source !== sources.get(next) ||
      before.geometry !== next.geometry ||
      before.style !== next.style
    )
      return false;
    const keys = Object.keys(before.data);
    const cuts = Object.keys(added);
    return (
      cuts.length > 0 &&
      keys.length + cuts.length === Object.keys(next.data).length &&
      keys.every(key => next.data[key] === before.data[key]) &&
      cuts.every(
        key =>
          key.startsWith("cut-") &&
          !Object.hasOwn(before.data, key) &&
          next.data[key] === added[key]
      )
    );
  }
  hasKey(key: string) {
    return this.keys.has(key);
  }
  contains(node: Node) {
    return this.packed.has(node);
  }
  // 只给已核对的块内压感笔读取原始列，复制和导出仍使用完整分段。
  pressureRows(node: Node) {
    if (this.packed.has(node) && node.data.inkStroke !== undefined)
      return buffers.get(node.children[0].data)?.rows();
  }
  inline(node: Node) {
    if (this.entries.get(node.id)?.source !== node) return;
    const source = sources.get(node);
    if (source && typeof source.packed === "string")
      return { encoded: source.packed, count: source.count };
  }
  release(node: Node) {
    // 后台生成的轮廓可能从未读取分段，淘汰时不为它创建子节点。
    const source = sources.get(node);
    if (source && !source.children) return;
    buffers.get(node.children[0].data)?.release();
  }
  // 只有本次隔离提交的切口和删除标记可以沿用旧笔序。其他更新仍从物理快照恢复。
  patchErase(before: readonly Node[], roots: readonly Node[], commands: readonly Command[]) {
    if (
      !this.hasBlocks ||
      before !== this.roots ||
      before.length !== roots.length ||
      before === roots
    )
      return;
    const changed = new Map<string, Node>();
    for (let i = 0; i < roots.length; i++) {
      const root = roots[i];
      if (before[i] === root) continue;
      if (
        before[i].id !== root.id ||
        before[i].contractId !== root.contractId ||
        !this.cache.has(before[i])
      )
        return;
      changed.set(root.id, root);
    }
    const changes = new Map<string, Entry & { edits: Map<string, string> }>();
    const touched = new Set<string>();
    for (const command of commands) {
      if (command.type !== "set_data" || command.unset) return;
      const root = changed.get(command.id);
      if (!root) return;
      touched.add(root.id);
      for (const [field, value] of Object.entries(command.patch)) {
        if (!field.startsWith("e/") || typeof value !== "string" || root.data[field] !== value)
          return;
        const split = field.indexOf("/", 2);
        if (split < 0) return;
        const name = field.slice(split + 1);
        if (
          !validField(name) ||
          (!name.startsWith("cut-") && !(name.startsWith("remove-") && value === "1"))
        )
          return;
        const key = field.slice(2, split);
        if (!validKey(key)) return;
        const entry = this.entries.get(root.id + "." + key);
        if (!entry || entry.block !== root.id || entry.removed) return;
        const id = entry.node.id;
        let next = changes.get(id);
        if (!next) {
          next = { ...entry, edits: new Map(entry.edits) };
          changes.set(id, next);
        }
        if (next.edits.has(name)) return;
        next.edits.set(name, value);
        if (name.startsWith("remove-")) next.removed = true;
        else next.node = editStroke(next.node, { ...next.node.data, [name]: value });
      }
    }
    if (!changes.size || changed.size !== touched.size) return;
    const prior = this.expanded;
    const replacements: { index: number; next: Entry }[] = [];
    const updates = new Map<Node, Entry[]>();
    const offsets = this.offsets.slice();
    let removed = 0;
    for (let i = 0; i < roots.length; i++) {
      offsets[i] -= removed;
      if (before[i] === roots[i]) continue;
      const previous = this.cache.get(before[i]);
      if (!previous) return;
      let index = this.offsets[i];
      const records = previous.map(item => {
        const next = changes.get(item.node.id);
        if (next) {
          replacements.push({ index, next });
          if (next.removed) removed++;
        }
        if (!item.removed) index++;
        return next ?? item;
      });
      updates.set(roots[i], records);
    }
    if (
      replacements.length !== changes.size ||
      replacements.some(({ index, next }) => prior[index]?.id !== next.node.id)
    )
      return;
    // 切口不移动其他笔。删除时整段搬移未触及的区间，两侧复用同一份位置变化。
    function apply<T>(source: readonly T[], replace: (index: number, next: Entry) => T) {
      const result = source.slice();
      let start = 0,
        skipped = 0;
      for (const { index, next } of replacements) {
        if (skipped && index > start) result.copyWithin(start - skipped, start, index);
        if (next.removed) skipped++;
        else result[index - skipped] = replace(index, next);
        start = index + 1;
      }
      if (skipped) {
        result.copyWithin(start - skipped, start);
        result.length -= skipped;
      }
      return result;
    }
    const visible = apply(prior, (_, next) => next.node);
    for (const [id, next] of changes) {
      this.entries.set(id, next);
      this.packed.add(next.node);
    }
    for (const [root, records] of updates) this.cache.set(root, records);
    this.roots = roots;
    this.offsets = offsets;
    this.expanded = visible;
    return { before: prior, roots: visible, changes, apply };
  }
  // 已核对的共享前缀不再展平或遍历。只接受末块追加，撤销、乱序合并和覆盖走完整差量核对。
  append(roots: readonly Node[], reserved: (id: string) => boolean) {
    const before = this.roots;
    if (!this.hasBlocks || !before || before === roots) return;
    const tail = roots.at(-1);
    if (
      !tail ||
      (tail.type !== blockType && tail.type !== packType) ||
      !matchesCanvasContract(this.types[tail.type], tail.contractId)
    )
      return;
    const fresh = roots.length === before.length + 1;
    if (!fresh && (roots.length !== before.length || before.at(-1)?.id !== tail.id)) return;
    for (let i = 0; i < roots.length - 1; i++) if (before[i] !== roots[i]) return;
    const old = fresh ? [] : this.cache.get(before[before.length - 1]);
    if (!old) return;
    const next = readBlock(this.types, tail, this.entries, this.packs);
    const entry = next.at(-1);
    if (
      !entry ||
      entry.removed ||
      next.length !== old.length + 1 ||
      !old.every((item, i) => item === next[i]) ||
      this.entries.has(entry.node.id) ||
      reserved(entry.node.id)
    )
      return;
    const prior = this.expanded;
    this.cache.set(tail, next);
    if (tail.type === packType) this.external = true;
    else this.inlineLength += entry.raw.length;
    this.entries.set(entry.node.id, entry);
    this.keys.add(entry.key);
    this.packed.add(entry.node);
    this.roots = roots;
    if (fresh) this.offsets.push(prior.length);
    this.expanded = [...prior, entry.node];
    return { prior, roots: this.expanded, node: entry.node };
  }
  read(roots: readonly Node[], reserved?: (id: string) => boolean) {
    if (roots === this.roots) return this.expanded;
    const isBlock = (root: Node) =>
      (root.type === blockType || root.type === packType) &&
      matchesCanvasContract(this.types[root.type], root.contractId);
    const active = roots.some(isBlock);
    let external = false,
      inlineLength = 0;
    const entries = new Map<string, Entry>(),
      keys = new Set<string>();
    const expanded: Node[] = [];
    const offsets: number[] = [];
    if (active)
      for (const root of roots) {
        offsets.push(expanded.length);
        if (!isBlock(root)) {
          expanded.push(root);
          continue;
        }
        if (root.type === packType) external = true;
        const records =
          this.cache.get(root) ?? readBlock(this.types, root, this.entries, this.packs);
        this.cache.set(root, records);
        for (const entry of records) {
          const { node } = entry;
          if (entries.has(node.id) || reserved?.(node.id)) throw invalid();
          entries.set(node.id, entry);
          if (!entry.pack) inlineLength += entry.raw.length;
          keys.add(entry.key);
          this.packed.add(node);
          if (!entry.removed) expanded.push(node);
        }
      }
    this.external = external;
    this.offsets = offsets;
    this.inlineLength = inlineLength;
    this.hasBlocks = active;
    this.roots = roots;
    this.keys = keys;
    this.entries = entries;
    return (this.expanded = active ? expanded : roots);
  }
  copyGroupFields = (node: TransferElement, copyGroup: (id: string) => string) => {
    if (
      (node.type !== blockType && node.type !== packType) ||
      !matchesCanvasContract(this.types[node.type], node.contractId)
    )
      return;
    const suffix = "/" + editingField("groupId");
    const patch: Record<string, string> = {};
    for (const [field, raw] of Object.entries(node.data)) {
      if (!field.startsWith("e/") || !field.endsWith(suffix) || typeof raw !== "string") continue;
      const group = JSON.parse(raw);
      if (typeof group === "string" && group) patch[field] = JSON.stringify(copyGroup(group));
    }
    return patch;
  };
  // 外部数据在提交前完整解码。正常开板仍按视口读取，未知版本保持不透明。
  prepareTransfer(bundle: WhiteboardTransfer) {
    if (
      !Object.keys(bundle.contracts).some(
        id =>
          matchesCanvasContract(this.types[blockType], id) ||
          matchesCanvasContract(this.types[packType], id) ||
          matchesCanvasContract(this.types.handwrite, id)
      )
    )
      return;
    const files = new Map<string, { pack: InkPack; samples: InkSampleIndex[] }>();
    const empty = new Map<string, Entry>();
    const visit = (nodes: readonly TransferElement[], nested: boolean) => {
      for (const node of nodes) {
        if (
          node.type === "handwrite" &&
          node.data.inkStroke !== undefined &&
          matchesCanvasContract(this.types.handwrite, node.contractId) &&
          node.children.every(child => matchesCanvasContract(this.types[segment], child.contractId))
        ) {
          checkStrokeFields(node);
          checkedSamples(node, node.data.inkStroke as unknown as StoredBrush);
          continue;
        }
        if (
          (node.type !== blockType && node.type !== packType) ||
          !matchesCanvasContract(this.types[node.type], node.contractId)
        ) {
          if (node.children.length) visit(node.children, true);
          continue;
        }
        if (nested || node.children.length) throw invalid();
        const entries = readBlock(this.types, node, empty, this.packs);
        if (!entries.length) throw invalid();
        for (const entry of entries) {
          const source = sources.get(entry.source);
          if (!source) throw invalid();
          const { packed, count, pack, key } = source;
          const { node } = entry;
          checkStrokeFields(node);
          const columns = node.data.inkStroke === undefined ? 3 : 4;
          if (columns === 4) checkBrush(node, node.data.inkStroke as unknown as StoredBrush);
          if (typeof packed === "string") {
            checkSampleRows(decodeWhiteboardSamples(packed, count, columns), columns);
            continue;
          }
          if (!pack) throw invalid();
          let file = files.get(pack.id);
          if (!file) files.set(pack.id, (file = { pack, samples: [] }));
          file.samples.push({ key, index: packed, count, columns });
        }
      }
    };
    for (const page of bundle.pages) visit(page.elements, false);
    if (!files.size) return;
    return async (mapped: ReadonlyMap<string, string>, check: () => void) => {
      for (const { pack, samples } of files.values()) {
        check();
        const reference = mapped.get(pack.reference) ?? pack.reference;
        await this.packs.verify({ ...pack, reference }, samples);
      }
    };
  }
  // 页面归属只存在于物理块上。拆块会让离线编辑和撤销指向旧笔。
  pageMoveTargets(selected: ReadonlySet<string>, ordered: readonly { id: string }[]) {
    if (!this.hasBlocks || !ordered.some(node => this.entries.has(node.id))) return;
    const targets = new Set(ordered.map(({ id }) => this.entries.get(id)?.block ?? id));
    for (const { block, node, removed } of this.entries.values()) {
      // 删除标记随物理块保留。仅可见笔参与圈选，不能把同块的未选笔带走。
      if (!targets.has(block) || removed) continue;
      if (!selected.has(node.id) || this.waiting(node.id))
        throw new Error("请选中同一手写块的所有可见笔迹，或复制所选笔迹到目标页");
    }
    return [...targets];
  }
  // 选区可跨多个块。复制时还原为已有的分段手写契约，不携带未选中的邻笔或删除记录。
  selectionParts(ids: readonly string[]) {
    if (!this.hasBlocks) return;
    if (ids.some(id => this.waiting(id))) throw invalid();
    const selected = new Set(ids);
    const parts = new Map<string, Node[]>();
    for (const node of this.expanded) {
      if (!selected.has(node.id)) continue;
      const entry = this.entries.get(node.id);
      if (!entry) continue;
      const source = node.children[0],
        points = source.data.points;
      if (!Array.isArray(points)) throw invalid();
      const children: Node[] = [];
      for (let i = 0; i < points.length; i += 256) {
        children.push({
          ...source,
          id: node.id + ".s" + children.length,
          data: { points: points.slice(i, i + 256) },
        });
      }
      let strokes = parts.get(entry.block);
      if (!strokes) parts.set(entry.block, (strokes = []));
      strokes.push({ ...node, children });
    }
    return parts;
  }
  commands(commands: readonly Command[]): readonly Command[] {
    if (!this.hasBlocks) return commands;
    const result: Command[] = [];
    // 同一次手势按块合并标量补丁，接近字段预算时拆开，始终共用原事务与撤销组。
    const pending = new Map<string, { patch: Record<string, string>; size: number }>();
    // 普通命令会截断块补丁合并，同一批的后续改色仍须以此前的样式为准。
    let styles: Map<Entry, WhiteboardData> | undefined;
    const edit = (entry: Entry, field: string, value: string) => {
      // 隐藏或屏外的笔迹不一定已加载原件，显隐与锁定只改独立标记。
      if (
        this.waiting(entry.node.id) &&
        field !== editingField("hidden") &&
        field !== editingField("locked")
      )
        throw invalid();
      const key = "e/" + entry.key + "/" + field;
      // 受限的 ASCII 字段名无需逐键构造临时对象，值仍按 JSON 转义后的字节计费。
      const text = value === "1" ? '"1"' : JSON.stringify(value);
      const size =
        key.length + 5 + (/\P{ASCII}/u.test(text) ? bytes.encode(text).length : text.length);
      let batch = pending.get(entry.block);
      if (!batch || batch.size + size > WHITEBOARD_LIMITS.patchBytes - 64) {
        batch = { patch: {}, size: 0 };
        pending.set(entry.block, batch);
        result.push({ type: "set_data", id: entry.block, patch: batch.patch });
      }
      batch.patch[key] = value;
      batch.size += size;
    };
    for (const command of commands) {
      if (command.type === "remove_nodes") {
        const ids: string[] = [];
        const deletion = "remove-" + crypto.randomUUID();
        for (const id of command.ids) {
          const entry = this.entries.get(id);
          if (entry) edit(entry, deletion, "1");
          else ids.push(id);
        }
        if (ids.length) {
          pending.clear();
          result.push({ ...command, ids });
        }
        continue;
      }
      const entry = "id" in command && command.id ? this.entries.get(command.id) : undefined;
      if (!entry) {
        pending.clear();
        result.push(command);
        continue;
      }
      if (command.type === "set_node") {
        for (const [field, value] of Object.entries(command.patch)) {
          if (field !== "geometry" && field !== "style") throw invalid();
          if (field === "geometry") {
            assertWhiteboardGeometry(value);
            edit(entry, field, JSON.stringify(value));
          } else {
            assertWhiteboardJson(value);
            const previous = styles?.get(entry) ?? entry.node.style;
            for (const [name, attribute] of Object.entries(value)) {
              if (!name || !validField("style-" + name)) throw invalid();
              if (attribute !== previous[name])
                edit(entry, "style-" + name, JSON.stringify(attribute));
            }
            (styles ??= new Map()).set(entry, { ...previous, ...value });
          }
        }
      } else if (command.type === "set_data") {
        for (const field of command.unset ?? []) {
          if (Object.hasOwn(command.patch, field)) throw invalid();
          edit(entry, editingField(field), "null");
        }
        for (const [field, value] of Object.entries(command.patch)) {
          if (field === "tipWidth" && typeof value === "number")
            edit(entry, field, JSON.stringify(value));
          else if (field.startsWith("cut-") && validKey(field) && typeof value === "string")
            edit(entry, field, value);
          else {
            const key = editingField(field);
            checkEditingValue(field, value);
            edit(entry, key, JSON.stringify(value));
          }
        }
      } else throw invalid();
    }
    return result;
  }
}
