import {
  createLasso,
  detailLevel,
  naturalBrush,
  motionBrush,
  type InkLasso,
  type InkCut,
  type InkPoint,
  type InkTool,
} from "@tau/ink";
import { createStore } from "zustand/vanilla";
import { cutMask, type InkHitContext } from "@tau/ink/canvas";
import {
  type WhiteboardModelCommand,
  type WhiteboardElementSnapshot,
  type InkRow,
} from "@tau/collaboration";
import { InkBlockWriter, InkBlocks, timedPoints } from "./blocks";
import { InkPacks, type InkPack } from "./packs";
import { pressureStroke, type StoredBrush } from "./pressure";
import { InkPreparation, type Packed, type Prepared } from "./prepare";
import { getThemeColorById } from "../constants/theme-colors";
import { InkSpace } from "./space";
import type { BoardElement, ViewPort } from "../types";
import { observeRemovals } from "../collaboration/removals";
import { submitStroke } from "../collaboration/commands";
import type { CanvasBinding } from "../collaboration/binding";
import { createWhiteboardInk } from "../extensions/creators/ink";
import {
  createHandwriteReader,
  readHandwriteStyle,
  toHandwriteLocal,
} from "../extensions/creators/handwriteSource";
import type { WhiteboardGeometry } from "../extensions/authorTypes";
import { getDefaultHandwriteStyle, type HandwriteInputPoint } from "../utils/HandwriteUtil";
import type { HandwriteElement } from "../plugins/HandwritePlugin";
import { boxCenter, rotatePoint, tiltedBounds, unflipPoint } from "../utils/tilt";
import { maxEraserDiameter, penTools, type Pen } from "./preferences";
import ViewportUtil, { CULL_CELL_PX } from "../utils/ViewportUtil";

type Sample = HandwriteInputPoint & { time: number };
type Frame = { x: number; y: number; width: number; height: number };
type Engine = ReturnType<typeof createWhiteboardInk>;
type Shape = ReturnType<Engine["shape"]> | ReturnType<Engine["fixedShape"]>;
export type StrokeView = {
  shape: Shape;
  sx: number;
  sy: number;
  frame?: Frame;
  color: string;
  width: number;
  opacity: number;
  tool: InkTool;
  canWiden: boolean;
};
type Node = WhiteboardElementSnapshot;
type LocalCuts = { cuts: InkCut[]; fields: Record<string, string> };
export type InlineBatch = {
  elements: readonly BoardElement[];
  pending: ReadonlyMap<BoardElement, Node>;
  initial: number;
};
export type InkTarget = { node: Node; view: StrokeView; bounds: ReturnType<typeof tiltedBounds> };
export type InkInput = {
  id: string;
  page: string;
  tool: InkTool;
  pen: boolean;
  motionScale?: number;
  style: Pen;
  origin: InkPoint;
  rows: number[];
};
export type Appearance = { color: string } | { width: number } | { opacity: number };
const segment = "host.whiteboard.stroke-segment";
const invalid = () => new Error("这笔手写数据不完整，已保留原稿");
export function brushFor(tool: InkTool, pen: Pen, motionScale?: number) {
  if (tool === "pen" && motionScale !== undefined)
    return motionBrush(pen.width, pen.response, motionScale);
  return naturalBrush(pen.width / (tool === "high" ? 3.5 : 1), pen.response);
}
function checkBrush(node: Node, meta: StoredBrush) {
  if (
    !meta ||
    meta.version !== 1 ||
    !penTools.includes(meta.tool) ||
    !node.data.segmented ||
    !Number.isSafeInteger(meta.count) ||
    meta.count < 1 ||
    typeof meta.pen !== "boolean" ||
    !meta.brush ||
    (meta.brush.motionScale !== undefined &&
      (meta.pen ||
        meta.tool !== "pen" ||
        !Number.isFinite(meta.brush.motionScale) ||
        meta.brush.motionScale <= 0)) ||
    ![meta.brush.width, meta.brush.mode, meta.brush.response, meta.brush.beta].every(
      Number.isFinite
    ) ||
    meta.brush.width <= 0 ||
    meta.brush.width > 64
  )
    throw invalid();
}
function checkedSamples(node: Node, meta: StoredBrush, packed?: Float64Array) {
  checkBrush(node, meta);
  if (packed) {
    // 解码器已检查每一列的有限性，时间顺序和压力范围仍以双精度原值判定。
    if (packed.length !== meta.count * 4) throw invalid();
    let time = 0;
    for (let i = 0; i < packed.length; i += 4) {
      if (packed[i + 2] < 0 || packed[i + 2] > 1 || packed[i + 3] < time) throw invalid();
      time = packed[i + 3];
    }
    return packed;
  }
  const points: Sample[] = [];
  for (const child of node.children) {
    if (child.type !== segment || !Array.isArray(child.data.points) || !child.data.points.length)
      throw invalid();
    for (const item of child.data.points) {
      const p = item as Sample;
      if (
        !p ||
        ![p.x, p.y, p.pressure, p.time].every(Number.isFinite) ||
        p.time < (points.at(-1)?.time ?? 0) ||
        p.pressure < 0 ||
        p.pressure > 1
      )
        throw invalid();
      points.push(p);
    }
  }
  if (points.length !== meta.count) throw invalid();
  return points;
}

function readCuts(node: Node, frame?: Frame) {
  const cuts: InkCut[] = [];
  for (const [key, value] of Object.entries(node.data)) {
    if (!key.startsWith("cut-")) continue;
    if (typeof value !== "string") throw invalid();
    const {
      points,
      radius,
      frame: prior,
    } = JSON.parse(value) as { points: InkPoint[]; radius: number; frame?: Frame };
    if (
      !Array.isArray(points) ||
      !points.length ||
      !points.every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite)) ||
      !Number.isFinite(radius) ||
      radius <= 0 ||
      !!frame !== !!prior
    )
      throw invalid();
    let matrix: DOMMatrix2DInit | undefined;
    if (frame && prior) {
      const a = frame.width / prior.width,
        d = frame.height / prior.height;
      const e = frame.x - prior.x * a,
        f = frame.y - prior.y * d;
      if (!(a > 0 && d > 0) || ![a, d, e, f].every(Number.isFinite)) throw invalid();
      if (a !== 1 || d !== 1 || e || f) matrix = { a, d, e, f };
    }
    cuts.push(cutMask(points, radius, matrix));
  }
  return cuts;
}

function queryBounds(view: ViewPort, padding: number) {
  return {
    minX: view.minX - padding,
    minY: view.minY - padding,
    maxX: view.minX + view.width + padding,
    maxY: view.minY + view.height + padding,
  };
}

export class InkModel {
  readonly engine: Engine;
  readonly blocks: InkBlocks;
  private readonly writer: InkBlockWriter;
  private readonly preparation: InkPreparation;
  private firstBatch = true;
  private opening?: InlineBatch;
  readonly building = createStore<boolean>(() => false);
  private reader = createHandwriteReader();
  private readonly fixed = new WeakMap<
    InkPoint[],
    { factor: number; frame: Frame; shape: ReturnType<Engine["fixedShape"]> }
  >();
  private readonly views = new WeakMap<Node, StrokeView>();
  private readonly projected = new WeakMap<object, StrokeView>();
  private readonly ctx: InkHitContext;
  private readonly samples = new WeakMap<Node, Sample[] | Float64Array>();
  private readonly projections = new WeakMap<
    Node,
    { points: HandwriteInputPoint[]; outline: InkPoint[] }
  >();
  readonly space = new InkSpace(node => this.view(node));
  private readonly deferred = new WeakMap<BoardElement, Node>();
  private readonly accessors = this.createAccessors();
  private failed?: WeakSet<Node>;
  private readonly resident = new Map<Node, number>();
  private residentPoints = 0;

  // 当前可见的笔迹不驱逐。滚过长稿时只为近期的屏外笔迹保留有限的几何和解码点。
  trim(keep: ReadonlySet<string>) {
    if (this.resident.size <= 512 && this.residentPoints <= 65536) return;

    for (const [node, count] of this.resident) {
      if (this.resident.size <= 512 && this.residentPoints <= 65536) break;
      if (keep.has(node.id) && this.blocks.get(node.id) === node) continue;
      this.resident.delete(node);
      this.residentPoints -= count;
      this.reader.release(node);
      this.blocks.release(node);
      this.views.delete(node);
      this.samples.delete(node);
      this.projections.delete(node);
    }
  }
  constructor(
    readonly binding: CanvasBinding,
    module: WebAssembly.Module
  ) {
    this.engine = createWhiteboardInk(module);
    this.preparation = new InkPreparation(module);
    this.blocks = new InkBlocks(
      binding.options.types,
      new InkPacks(binding.options.readResource, binding.options.inkDrafts, (pack, rows) =>
        this.prepare(pack, rows)
      )
    );
    this.writer = new InkBlockWriter(binding.options.types);
    // 命中画布不参与页面绘制，避免首次擦除时同步初始化页面的 Canvas 后端。
    const ctx =
      (typeof OffscreenCanvas !== "undefined"
        ? new OffscreenCanvas(256, 256).getContext("2d", { willReadFrequently: true })
        : null) ?? document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    if (!ctx) throw Error("无法创建手写画布");
    this.ctx = ctx;
  }
  project = (node: Node) => {
    const known = this.projections.get(node);
    if (known) return known;
    try {
      const view = this.view(node);
      const raw = this.samples.get(node);
      // 只按本次投影查找。撤销或原笔损坏时不能误用同一 data 对象上一次的轮廓。
      const source = raw ? { points: raw, outline: [] } : this.reader.read(node);
      const projected = {
        points:
          source.points instanceof Float64Array
            ? timedPoints(source.points)
            : source.points.slice(),
        outline: source.outline,
      };
      this.projected.set(projected.points, view);
      this.projections.set(node, projected);
      return projected;
    } catch {
      return undefined;
    }
  };
  // 同一画布共享访问器，按元素身份查当前投影，避免为每个屏外节点分配三份闭包。
  private createAccessors() {
    const read = (element: BoardElement) => {
      const node = this.deferred.get(element);
      if (!node || this.blocks.waiting(node.id)) return;
      const projection = this.project(node);
      if (!projection && !this.blocks.waiting(node.id)) (this.failed ??= new WeakSet()).add(node);
      return projection;
    };
    return {
      points: {
        enumerable: true,
        get(this: BoardElement) {
          return read(this)?.points;
        },
      },
      outline: {
        enumerable: true,
        get(this: BoardElement) {
          return read(this)?.outline;
        },
      },
    };
  }
  // 同步核对原始分段和笔刷。空间查询、显示或复制首次读取笔迹时再计算轮廓。
  defer(node: Node, element: BoardElement) {
    if (
      node.data.segmented !== true ||
      !node.geometry.width ||
      !node.geometry.height ||
      (!this.blocks.contains(node) &&
        (node.data.tipWidth !== undefined ||
          Object.keys(node.data).some(key => key.startsWith("cut-"))))
    )
      return false;
    try {
      this.appearance(node);
      if (!this.blocks.contains(node)) {
        if (node.data.inkStroke !== undefined) {
          this.samples.set(
            node,
            checkedSamples(node, node.data.inkStroke as unknown as StoredBrush)
          );
        } else this.reader.validateSegments(node);
      }
    } catch {
      (this.failed ??= new WeakSet()).add(node);
      return true;
    }
    this.deferred.set(element, node);
    Object.defineProperties(element, this.accessors);
    return true;
  }
  hasUnavailable(elements: BoardElement[]) {
    if (elements === this.plainLayer && !this.failed) return false;
    return elements.some(element => {
      if (element.type !== "handwrite") return false;
      const node = this.deferred.get(element);
      return node ? !!this.failed?.has(node) : !this.placed(element as HandwriteElement);
    });
  }
  placed(element: HandwriteElement) {
    const node = this.deferred.get(element);
    if (!node) return this.projected.get(element.points);
    if (this.blocks.waiting(node.id)) return;
    // 已有来源的显示与命中直接读取几何。仅真正读取画布数据时再生成供外部使用的点列。
    try {
      return this.view(node);
    } catch {
      if (!this.blocks.waiting(node.id)) (this.failed ??= new WeakSet()).add(node);
      return undefined;
    }
  }
  private appearance(node: Node) {
    if (
      node.type !== "handwrite" ||
      node.contractId !== this.binding.options.types.handwrite.contractId ||
      (!this.blocks.contains(node) &&
        node.children.some(c => c.contractId !== this.binding.options.types[segment]?.contractId))
    )
      throw invalid();
    const { data, style } = node;
    const color = style.themeColorId ?? "neutral",
      opacity = style.opacity ?? 1,
      width = data.tipWidth ?? style.size ?? 8;
    if (
      typeof color !== "string" ||
      typeof opacity !== "number" ||
      opacity < 0 ||
      opacity > 1 ||
      typeof width !== "number" ||
      !(width > 0 && width <= 64)
    )
      throw invalid();
    return { color, opacity, width };
  }
  close() {
    this.publishLayer();
    this.preparation.close();
    this.blocks.packs.close();
  }
  private packedPen(node: Node, encoded: string) {
    const meta = node.data.inkStroke as unknown as StoredBrush;
    checkBrush(node, meta);
    return { encoded, meta, width: this.appearance(node).width };
  }
  private prepare(pack: InkPack, rows: readonly InkRow[]) {
    if (!this.preparation.available) return;
    const batch = this.blocks.pressureBatch(pack, rows);
    if (!batch) return;
    // 第一份就绪原件直接显示，后续批次与已有笔迹的挂载并行。
    if (this.firstBatch) {
      this.firstBatch = false;
      return;
    }
    const pens = [];
    try {
      for (const { node, encoded } of batch) pens.push(this.packedPen(node, encoded));
    } catch {
      return;
    }
    return this.preparation.build(pens)?.then(prepared => {
      if (!prepared || this.binding.closed) return;
      const current = this.blocks.preparing(pack);
      if (!current) return;
      batch.forEach(({ node }, i) => {
        if (current.has(node) && this.blocks.get(node.id) === node) {
          try {
            this.resolveView(node, prepared[i]);
          } catch {
            // 单笔异常由正常投影路径判定，不能让同一原件中的其他笔迹无法加载。
          }
        }
      });
    });
  }
  // 只拆分尚未构建的密集区域。外部原件到齐可能使同一批元素重新投影。
  inlineBatch(elements: BoardElement[], viewport: ViewPort): InlineBatch | undefined {
    const batch = this.opening;
    if (
      batch &&
      batch.elements.length === elements.length &&
      batch.elements.every((element, i) => element === elements[i])
    )
      return batch;
    if (
      elements.length < 512 ||
      !this.preparation.available ||
      !this.blocks.active ||
      (!batch && this.lastViewport === viewport)
    )
      return;
    const pending = new Map<BoardElement, Node>();
    // 首批直接显示，已有编辑补丁的笔迹继续按原视图处理。
    let initial = 0,
      points = 0;
    for (const element of elements) {
      const node = this.deferred.get(element);
      if (!node || this.views.has(node)) continue;
      const source = this.blocks.inline(node);
      if (!source) continue;
      if (initial < 40 && points < 2560) {
        initial++;
        points += source.count;
      }
      if (!getThemeColorById(this.appearance(node).color)) return;
      pending.set(element, node);
    }
    if (pending.size - initial >= 384) return { elements, pending, initial };
  }
  startInline(batch: InlineBatch, update: (remaining: ReadonlySet<BoardElement>) => void) {
    this.opening = batch;
    let cancelled = false;
    const active = () => !cancelled && this.opening === batch && !this.binding.closed;
    const remaining = new Set(batch.pending.keys());
    const styles = new Map<Node["style"], ReturnType<typeof readHandwriteStyle>>();
    const items = batch.pending.entries();
    // 首批留给当前帧，先发出后台任务，再让画布同步拟合这些笔。
    for (let i = 0; i < batch.initial; i++) {
      const first = items.next();
      if (first.done) break;
      remaining.delete(first.value[0]);
    }
    const take = () => {
      const work: { element: BoardElement; node: Node; input: Packed }[] = [];
      let points = 0;
      // 长笔和短笔的采样量相差很大，同时限制每个任务的笔数和采样量。
      while (work.length < 320 && points < 20480) {
        const item = items.next();
        if (item.done) break;
        const [element, node] = item.value;
        const source = this.blocks.inline(node);
        if (!source) throw invalid();
        points += source.count;
        if (node.data.inkStroke !== undefined) {
          work.push({ element, node, input: this.packedPen(node, source.encoded) });
        } else {
          const { width, height } = node.geometry;
          let style = styles.get(node.style);
          if (!style) {
            style = readHandwriteStyle(node.style);
            styles.set(node.style, style);
          }
          work.push({ element, node, input: { ...source, width, height, style } });
        }
      }
      return work;
    };
    let frame = 0;
    const publish = () => {
      frame = 0;
      if (active()) update(new Set(remaining));
    };
    const stop = this.preparation.schedule(async () => {
      if (!active()) return false;
      try {
        const part = take();
        if (!part.length) return false;
        const ready = await this.preparation.build(part.map(row => row.input));
        if (!active()) return false;
        part.forEach(({ element, node }, i) => {
          remaining.delete(element);
          if (this.blocks.get(node.id) !== node || this.deferred.get(element) !== node) return;
          try {
            this.resolveView(node, ready?.[i]);
          } catch {
            this.placed(element as HandwriteElement);
          }
        });
        if (!remaining.size) {
          cancelAnimationFrame(frame);
          this.opening = undefined;
          update(new Set());
        } else if (!frame) frame = requestAnimationFrame(publish);
        return remaining.size > 0;
      } catch {
        // 错误仍交给原本的逐笔校验，旧任务不应放行新视口。
        if (active()) {
          this.opening = undefined;
          update(new Set());
        }
        return false;
      }
    });
    if (active()) update(new Set(remaining));
    return () => {
      cancelAnimationFrame(frame);
      stop();
      cancelled = true;
      if (this.opening === batch) this.opening = undefined;
    };
  }
  view(node: Node): StrokeView {
    return this.resolveView(node);
  }
  private resolveView(node: Node, prepared?: Prepared): StrokeView {
    const known = this.views.get(node);
    if (known) return known;
    const { color, opacity, width } = this.appearance(node);
    const { data, geometry: box } = node;
    let shape: Shape,
      tool: InkTool = "pen",
      canWiden = true,
      frame: Frame | undefined;
    if (data.inkStroke !== undefined) {
      const pen = prepared && "preview" in prepared ? prepared : undefined;
      const meta = data.inkStroke as unknown as StoredBrush;
      const points =
        this.samples.get(node) ??
        checkedSamples(node, meta, pen?.points ?? this.blocks.pressureRows(node));
      this.samples.set(node, points);
      const rows = points instanceof Float64Array ? points : new Float32Array(points.length * 4);
      if (!(points instanceof Float64Array)) {
        points.forEach(({ x, y, pressure, time }, i) => {
          rows[i * 4] = x;
          rows[i * 4 + 1] = y;
          rows[i * 4 + 2] = pressure;
          rows[i * 4 + 3] = time;
        });
      }
      tool = meta.tool;
      const stroke = pressureStroke(rows, meta, width);
      shape = this.engine.shape({ ...stroke, cuts: readCuts(node) }, pen?.preview);
    } else if (prepared && "controls" in prepared) {
      frame = { x: 0, y: 0, width: box.width, height: box.height };
      shape = this.engine.fixedShape(prepared, box.width, box.height, opacity, []);
    } else {
      const original = this.reader.read(node);
      const factor = width / original.style.size;
      // 切口独立于原笔。只缓存同一轮廓当前尺寸的几何，撤销或远端更新时重新读取切口。
      let fixed = this.fixed.get(original.outline);
      if (
        !fixed ||
        fixed.factor !== factor ||
        fixed.shape.width !== box.width ||
        fixed.shape.height !== box.height
      ) {
        const fit = this.reader.fit(original, box, factor);
        fixed = {
          factor,
          frame: fit.frame,
          shape: this.engine.fixedShape(fit.outline, box.width, box.height, opacity, []),
        };
        this.fixed.set(original.outline, fixed);
      }
      frame = fixed.frame;
      canWiden = original.points.length >= 2;
      shape = {
        ...fixed.shape,
        opacity,
        stroke: { ...fixed.shape.stroke, cuts: readCuts(node, frame) },
      };
    }
    const sx = box.width / shape.width,
      sy = box.height / shape.height;
    if (![sx, sy].every(x => x > 0 && Number.isFinite(x))) throw invalid();
    const view = { shape, sx, sy, color, width, opacity, tool, canWiden, frame };
    if (this.blocks.contains(node)) {
      const count =
        data.inkStroke !== undefined
          ? (data.inkStroke as unknown as StoredBrush).count
          : prepared && "count" in prepared
            ? prepared.count
            : (node.children[0].data.points as unknown[]).length;
      this.resident.set(node, count);
      this.residentPoints += count;
    }
    this.views.set(node, view);
    return view;
  }
  get page() {
    return this.binding.page;
  }
  private index() {
    const roots = this.binding.readSnapshot().pages.find(p => p.id === this.page)?.children ?? [];
    return this.space.update(this.blocks.read(roots, id => this.binding.model.elements.has(id)));
  }
  private lastViewport?: ViewPort;
  private ahead?: () => Iterable<string>;
  private *upcoming(view: ViewPort, dx: number, dy: number) {
    // 按行进方向先近后远分配预读额度，只查外框，不提前构建几何。
    for (let step = 1; step <= 2; step++) {
      const next = { ...view, minX: view.minX + dx * step, minY: view.minY + dy * step };
      const targets = this.visibleTargets(next, CULL_CELL_PX / view.zoom, "browse");
      if (Math.abs(dy) / view.height >= Math.abs(dx) / view.width) {
        targets.sort(
          dy > 0 ? (a, b) => a.bounds.minY - b.bounds.minY : (a, b) => b.bounds.maxY - a.bounds.maxY
        );
      } else {
        targets.sort(
          dx > 0 ? (a, b) => a.bounds.minX - b.bounds.minX : (a, b) => b.bounds.maxX - a.bounds.maxX
        );
      }
      for (const target of targets) yield target.node.id;
    }
  }
  prepareViewport(ids: ReadonlySet<string>, view: ViewPort | null, sheet: boolean) {
    const before = this.lastViewport;
    if (view !== before) {
      this.lastViewport = view ?? undefined;
      this.ahead = undefined;
      if (view && before && before.zoom === view.zoom) {
        const dx = view.minX - before.minX,
          dy = view.minY - before.minY;
        const distance = Math.max(Math.abs(dx) / view.width, Math.abs(dy) / view.height);
        if (distance > 0 && distance <= 1)
          this.ahead = () => this.upcoming(view, dx / distance, dy / distance);
      }
    }
    // 批绘层已排除旋转和嵌套。覆盖整格平移及最大橡皮半径，混排或变换时仍等全部挂载笔迹。
    const inRange =
      sheet && view
        ? (node: Node) => ViewportUtil.isRectInViewport(node.geometry, view, maxEraserDiameter / 2)
        : undefined;
    this.blocks.visible(ids, this.ahead, inRange);
    this.trim(ids);
  }
  private layer?: BoardElement[];
  // 只有同一数组上已核对的原笔才允许绕过箭头分层和全页顺序核验。
  private published?: { elements: BoardElement[]; bounds: object };
  get plainLayer() {
    return this.published?.elements;
  }
  publishLayer(elements?: BoardElement[], erased = false) {
    this.layer = undefined;
    // 只追加切口或移除整笔时，幸存笔迹的外框与相对顺序不变。
    const bounds = erased && this.published ? this.published.bounds : {};
    this.published = elements && { elements, bounds };
  }
  layerBounds(elements: BoardElement[]) {
    return elements === this.published?.elements ? this.published.bounds : undefined;
  }
  matches(element: BoardElement, node: Node) {
    return this.deferred.get(element) === node;
  }
  // 只有整层顺序与索引完全一致时才能按格裁剪。锁定、分组、混排和协作预览沿用画布原流程。
  candidates(elements: BoardElement[], view: ViewPort, expand: number) {
    if (!this.blocks.active || elements.length < 512) return elements;
    const index = this.index();
    if (index.size !== elements.length) return elements;
    if (this.plainLayer !== elements && this.layer !== elements) {
      const roots = this.blocks.read(
        this.binding.readSnapshot().pages.find(p => p.id === this.page)?.children ?? []
      );
      if (
        roots.length !== elements.length ||
        !elements.every((el, i) => this.deferred.get(el) === roots[i])
      )
        return elements;
      this.layer = elements;
    }
    // 容器尚未测量时裁剪区只有平移余量，恢复视角前不要在原点取件、构建笔迹。
    if (view.width <= expand / view.zoom && view.height <= expand / view.zoom) return [];
    const margin = Math.max((3 * expand) / view.zoom, view.width / 2);
    const box = queryBounds(view, margin);
    if (index.canKeepLayer(box)) return elements;
    const targets = index.query(box, "browse");
    if (targets.length === elements.length) return elements;
    const candidates: BoardElement[] = [];
    for (const { node } of targets) {
      const element = this.binding.projections.get(node.id);
      if (!element || this.deferred.get(element) !== node) return elements;
      candidates.push(element);
    }
    return candidates;
  }
  get targets(): InkTarget[] {
    return this.index().all;
  }
  selected(ids: ReadonlySet<string>, order: "layer" | "input" = "layer") {
    return this.index().selected(ids, order);
  }
  visibleTargets(view: ViewPort, padding: number, use: "browse" | "edit" = "edit") {
    return this.index().query(queryBounds(view, padding), use);
  }
  nearby(x: number, y: number, r: number) {
    return this.index().query({ minX: x - r, minY: y - r, maxX: x + r, maxY: y + r });
  }
  hit(view: StrokeView, x: number, y: number) {
    return this.engine.hit(this.ctx, view.shape, x / view.sx, y / view.sy);
  }
  contact(
    { node, view }: InkTarget,
    points: InkPoint[],
    zoom: number,
    radius?: number,
    lasso?: InkLasso
  ) {
    const { sx, sy, shape } = view;
    // 普通笔迹共享一次圈选边界，只有独立变换后的笔迹需要在局部坐标重新建索引。
    if (
      lasso &&
      !node.geometry.rotation &&
      !node.data.flipX &&
      !node.data.flipY &&
      Math.abs(sx - 1) < 1e-6 &&
      Math.abs(sy - 1) < 1e-6
    ) {
      return this.engine.selected(this.ctx, shape, lasso, node.geometry.x, node.geometry.y);
    }
    const local = points.map(p => {
      const [x, y] = toHandwriteLocal(node, p);
      return [x / sx, y / sy] as InkPoint;
    });
    if (radius === undefined) {
      if (points.length === 1) return this.engine.hit(this.ctx, shape, ...local[0]);
      return this.engine.selected(this.ctx, shape, createLasso(local), 0, 0);
    }
    const scale = Math.max(sx, sy);
    return this.engine.eraserContact(this.ctx, shape, local, radius / scale, zoom * scale);
  }
  save(input: InkInput, live?: Parameters<Engine["finish"]>[0]["preview"]) {
    const { id, page, tool, style, origin, pen, rows } = input;
    if (
      page !== this.page ||
      this.blocks.hasKey(id) ||
      this.binding.model.readElementIdentity(id, { includeRemoved: true })
    )
      throw Error("当前页面已变化或这笔已提交");
    const shape = this.engine.finish({
      rows,
      tool,
      pen,
      source: pen ? "笔" : "鼠标",
      color: 0,
      brush: brushFor(tool, style, input.motionScale),
      preview: live,
    });
    const geometry = {
      x: origin[0] + shape.left,
      y: origin[1] + shape.top,
      width: shape.width,
      height: shape.height,
      rotation: 0,
    };
    const { types } = this.binding.options;
    const inkStroke = {
      version: 1,
      tool,
      pen,
      brush: { ...shape.stroke.brush },
      count: rows.length / 4,
    };
    const appearance = {
      ...getDefaultHandwriteStyle(),
      themeColorId: style.color,
      opacity: style.opacity,
      size: style.width,
    };
    if (this.binding.options.canWriteInkBlocks?.() && inkStroke.count <= 1024) {
      const last = this.binding
        .readSnapshot()
        .pages.find(p => p.id === page)
        ?.children.at(-1);
      const drafts = this.blocks.writePacks ? this.binding.options.inkDrafts : undefined;
      const { command, draft } = this.writer.append(
        page,
        last?.id,
        {
          key: id,
          geometry,
          style: appearance,
          brush: inkStroke,
          rows: pen ? rows : rows.map((v, i) => (i % 4 === 2 ? 0.5 : v)),
        },
        drafts
      );
      const prepared =
        command.type === "create"
          ? this.binding.options.preparedContracts?.filter(
              entry =>
                (entry.id === types.handwrite.contractId ||
                  entry.id === types[segment].contractId) &&
                !this.binding.model.contracts.has(entry.id)
            )
          : undefined;
      const write = () => this.binding.submit([command], id, prepared);
      if (draft && drafts) drafts.submit(draft, write);
      else write();
      return;
    }
    const commands: WhiteboardModelCommand[] = [
      {
        type: "create",
        id,
        contractId: types.handwrite.contractId,
        parent: { kind: "page", id: page },
        geometry,
        data: {
          segmented: true,
          points: [],
          outline: [],
          inkStroke,
        },
      },
      {
        type: "set_node",
        id,
        patch: {
          name: "手写",
          style: appearance,
        },
      },
    ];
    for (let start = 0; start < rows.length; start += 1024) {
      const points = [];
      for (let i = start; i < Math.min(start + 1024, rows.length); i += 4)
        points.push({
          x: rows[i],
          y: rows[i + 1],
          pressure: pen ? rows[i + 2] : 0.5,
          time: rows[i + 3],
        });
      commands.push({
        type: "create",
        contractId: types[segment].contractId,
        parent: { kind: "element", id },
        geometry,
        data: { points },
      });
    }
    submitStroke(this.binding, id, commands);
  }
  commit(targets: InkTarget[], commands: WhiteboardModelCommand[], id = crypto.randomUUID()) {
    if (!commands.length) return;
    const current = this.index();
    for (const { node } of targets) {
      const latest = current.get(node.id)?.node;
      if (!latest || (node !== latest && JSON.stringify(node) !== JSON.stringify(latest)))
        throw Error("目标笔迹已变化，请重新选择");
    }
    this.binding.submit(commands, id);
  }
  private localCuts?: Map<Node, LocalCuts>;
  // 仅复用白板模型确认的本地追加切口，保留旧快照供撤销和正在绘制的帧使用。
  reuseCuts(before: Node, next: Node) {
    const cuts = this.localCuts?.get(before)?.cuts;
    const prior = this.views.get(before);
    const count = this.resident.get(before);
    if (
      !prior ||
      !cuts ||
      count === undefined ||
      next.geometry !== before.geometry ||
      next.style !== before.style
    )
      return;
    const shape = { ...prior.shape };
    shape.stroke = { ...shape.stroke, cuts: shape.stroke.cuts.concat(cuts) };
    const samples = this.samples.get(before);
    if (samples) this.samples.set(next, samples);
    else this.reader.reuseCuts(before, next);
    // 源节点还可能由撤销或原笔持有，旧视图也须留在淘汰账内。
    this.resident.set(next, count);
    this.residentPoints += count;
    this.views.set(next, { ...prior, shape });
  }
  erase(hits: ReadonlyMap<InkTarget, InkCut[]>, whole: boolean) {
    if (!hits.size) return;
    const targets = [...hits.keys()];
    if (whole) return this.change(targets, "delete");
    const id = crypto.randomUUID();
    const commands: WhiteboardModelCommand[] = [];
    const local = new Map<Node, LocalCuts>();
    for (const [target, cuts] of hits) {
      const fields: Record<string, string> = {};
      local.set(target.node, { cuts, fields });
      // 每个独立切口仍是旧端可读的单条轨迹，整次手势共用一个撤销组。
      for (const [i, { points, radius }] of cuts.entries()) {
        const key = "cut-" + (i === 0 ? id : crypto.randomUUID());
        fields[key] = JSON.stringify({ points, radius, frame: target.view.frame });
        commands.push({ type: "set_data", id: target.node.id, patch: { [key]: fields[key] } });
      }
    }
    this.localCuts = local;
    try {
      this.commit(targets, commands, id);
      // 非隔离提交已按当前快照重新投影，此时再核对逐笔结果，不跳过协作校验。
      for (const [before, edit] of local) {
        const next = this.blocks.get(before.id);
        if (next && !this.views.has(next) && this.blocks.confirmsCuts(before, next, edit.fields))
          this.reuseCuts(before, next);
      }
    } finally {
      this.localCuts = undefined;
    }
  }
  change(targets: InkTarget[], change: Appearance | "delete") {
    const commands: WhiteboardModelCommand[] = [];
    if (change === "delete")
      commands.push({
        type: "remove_nodes",
        ids: observeRemovals(this.binding, [])(targets.map(t => t.node.id)),
      });
    else
      for (const { node, view } of targets) {
        const { id, style, data, geometry: box } = node;
        if (!("width" in change)) {
          const patch: Record<string, string | number> =
            "color" in change ? { themeColorId: change.color } : { opacity: change.opacity };
          commands.push({ type: "set_node", id, patch: { style: { ...style, ...patch } } });
          continue;
        }
        if (!view.canWiden) throw Error("所选笔迹缺少中心线，不能调整粗细");
        if (view.width === change.width) continue;
        let geometry: WhiteboardGeometry;
        if (view.frame) {
          const source = this.reader.read(node);
          geometry = this.reader.resize(
            source,
            node,
            view.width / source.style.size,
            change.width / source.style.size
          );
        } else {
          const next = this.view({ ...node, data: { ...data, tipWidth: change.width } }).shape;
          const width = next.width * view.sx,
            height = next.height * view.sy;
          const moved = {
            ...box,
            x: box.x + (next.left - view.shape.left) * view.sx,
            y: box.y + (next.top - view.shape.top) * view.sy,
            width,
            height,
          };
          const center = rotatePoint(
            unflipPoint({ type: node.type, ...data }, box, boxCenter(moved)),
            boxCenter(box),
            box.rotation
          );
          geometry = { ...moved, x: center.x - width / 2, y: center.y - height / 2 };
        }
        commands.push(
          { type: "set_data", id, patch: { tipWidth: change.width } },
          { type: "set_node", id, patch: { geometry } }
        );
      }
    this.commit(targets, commands);
  }
}
export { detailLevel };
