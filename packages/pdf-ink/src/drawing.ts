import {
  createShapeHold,
  createSvgPreview,
  detailLevel,
  shapeBrush,
  shapePath,
  svgScale,
  type InkBounds,
  type InkCut,
  type InkEngine,
  type InkPoint,
} from "@tau/ink";
import { selectionPng, type InkSelectionSource } from "@tau/ink/selection";
import { releaseLayer } from "@tau/ink/canvas";
import type { PdfInkEdit, PdfInkPage } from "./contract";
import { newId } from "./edits";
import { selectionDrag, selectionEdit, selectionFrame } from "./selection";
import { identity, mapBounds, type Similarity } from "./transform";
import { brushFor, isDrawing, originalStroke, type PageSize, type PdfTools } from "./engine";
import {
  boundsOf,
  drawMark,
  strokeErasures,
  hitEraser,
  localCut,
  overlaps,
  pageMarks,
  selectMarks,
  type Mark,
} from "./geometry";
import { activePen, pageColor } from "./tools";
import type { PdfInkSession } from "./session";

interface Nodes {
  canvas: HTMLCanvasElement;
  preview: SVGPathElement;
  lasso: SVGPolylineElement;
  selection: SVGRectElement;
  handles: SVGPathElement;
  eraser: SVGCircleElement;
}
export interface Contact {
  append(x: number, y: number, pressure: number, time: number): void;
  finish(commit: boolean, interrupted?: boolean): void;
}

export function context(canvas: HTMLCanvasElement, read = false) {
  const ctx = canvas.getContext("2d", read ? { willReadFrequently: true } : undefined);
  if (!ctx) throw new Error("PDF_INK_CANVAS_UNAVAILABLE");
  return ctx;
}

type Effect = { delta?: Similarity; extra?: InkCut | null };

export class PageDrawing {
  // 同页缩放沿用这次挂载身份，换书或重新挂载相同页码也不会认领旧输入。
  readonly nativeId = newId();
  private shapeHold?: ReturnType<typeof createShapeHold>;
  private marks = new Map<string, Mark>();
  private selected: Mark[] = [];
  private readonly scratch = document.createElement("canvas");
  private readonly hit = context(document.createElement("canvas"), true);
  private scale = 1;
  private zoom = 1;
  private effect = new Map<string, Effect>();
  private readonly ctx: CanvasRenderingContext2D;

  constructor(
    private readonly session: PdfInkSession,
    readonly index: number,
    private readonly engine: InkEngine,
    readonly size: PageSize,
    private readonly nodes: Nodes,
    private readonly night: boolean,
    private readonly reportSelection?: (drawing: PageDrawing, selected: boolean) => void
  ) {
    this.ctx = context(nodes.canvas);
  }

  dispose() {
    this.shapeHold?.close();
    this.shapeHold = undefined;
    releaseLayer(this.scratch);
    releaseLayer(this.hit.canvas);
    releaseLayer(this.nodes.canvas);
    this.marks.clear();
    this.clearSelection();
  }

  update(page: PdfInkPage, zoom: number) {
    this.zoom = zoom;
    const { canvas } = this.nodes;
    const { width, height } = this.size;
    const scale = Math.min(
      zoom * window.devicePixelRatio,
      4096 / Math.max(width, height),
      Math.sqrt(4_194_304 / (width * height))
    );
    const prior = this.marks;
    const next = pageMarks(this.engine, page, this.size, prior);
    // 空页只需命中层和矢量预览，不为每张预读页分配高分辨率位图。
    const w = next.size ? Math.max(1, Math.ceil(width * scale)) : 1;
    const h = next.size ? Math.max(1, Math.ceil(height * scale)) : 1;
    const resized = canvas.width !== w || canvas.height !== h || this.scale !== scale;
    if (resized) {
      canvas.width = w;
      canvas.height = h;
      this.scale = scale;
    }
    this.marks = next;
    let refreshPreview = false;
    for (const [index, mark] of this.selected.entries()) {
      const current = next.get(mark.original.id);
      if (current === mark) continue;
      refreshPreview = this.effect.size > 0;
      // 局擦可与位移合并。整擦或新位置使整组选区失效，连同已移到别处的预览一起清除。
      if (
        !current ||
        current.original.ink !== mark.original.ink ||
        current.original.placement !== mark.original.placement ||
        current.original.transform !== mark.original.transform ||
        current.original.dx !== mark.original.dx ||
        current.original.dy !== mark.original.dy
      ) {
        this.effect.clear();
        this.clearSelection();
        break;
      }
      this.selected[index] = current;
    }
    if (this.selected.length) this.outline(this.effect.get(this.selected[0].original.id)?.delta);
    if (resized || refreshPreview) {
      this.draw();
      return;
    }
    const dirty: Mark[] = [];
    for (const [id, m] of prior) if (next.get(id) !== m) dirty.push(m);
    for (const [id, m] of next) if (prior.get(id) !== m) dirty.push(m);
    if (dirty.length) this.draw(boundsOf(dirty));
  }

  private draw(box?: InkBounds) {
    const { ctx, scale } = this;
    const margin = 2 / scale;
    const region: InkBounds | null = box
      ? [
          Math.floor((box[0] - margin) * scale) / scale,
          Math.floor((box[1] - margin) * scale) / scale,
          Math.ceil((box[2] + margin) * scale) / scale,
          Math.ceil((box[3] + margin) * scale) / scale,
        ]
      : null;
    ctx.save();
    try {
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      if (region) {
        ctx.beginPath();
        ctx.rect(region[0], region[1], region[2] - region[0], region[3] - region[1]);
        ctx.clip();
      }
      ctx.clearRect(0, 0, ctx.canvas.width / scale, ctx.canvas.height / scale);
      for (const mark of this.marks.values()) {
        const edit = this.effect.get(mark.original.id);
        if (edit?.extra === null) continue;
        if (region && !edit?.delta && !overlaps(mark.bounds, region)) continue;
        const cuts = edit?.extra ? [...mark.stroke.cuts, edit.extra] : mark.stroke.cuts;
        drawMark(
          this.engine,
          ctx,
          this.scratch,
          mark,
          edit?.delta,
          cuts,
          pageColor(mark.color, this.night)
        );
      }
    } finally {
      ctx.restore();
    }
  }

  private outline(delta: Similarity = identity) {
    const { selection: rect, handles } = this.nodes;
    if (!this.selected.length) {
      rect.style.display = "none";
      handles.removeAttribute("d");
      return;
    }
    const { left, top, right, bottom, corners, rotate, stem } = selectionFrame(
      boundsOf(this.selected),
      this.size,
      this.zoom
    );
    const { a, b, x, y } = delta;
    const matrix = `matrix(${a} ${b} ${-b} ${a} ${x} ${y})`;
    rect.setAttribute("transform", matrix);
    rect.setAttribute("x", String(left));
    rect.setAttribute("y", String(top));
    rect.setAttribute("width", String(right - left));
    rect.setAttribute("height", String(bottom - top));
    rect.style.display = "";
    handles.setAttribute("transform", matrix);
    const circle = ([cx, cy]: InkPoint, radius: number) => {
      const r = radius / (this.zoom * delta.scale);
      return `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0Z`;
    };
    handles.setAttribute(
      "d",
      `M${rotate[0]} ${stem}V${rotate[1]}` +
        corners.map(p => circle(p, 4)).join("") +
        circle(rotate, 6)
    );
  }

  recognition(): InkSelectionSource {
    const selection = this.selected;
    const marks = [...selection];
    const current = () =>
      this.selected === selection &&
      !!marks.length &&
      !this.effect.size &&
      marks.every(
        (mark, i) => this.selected[i] === mark && this.marks.get(mark.original.id) === mark
      ) &&
      !!this.session.capture(this.index);
    return {
      current,
      png: () => {
        if (!current()) throw new Error("INK_SELECTION_CHANGED");
        const [l, t, r, b] = boundsOf(marks);
        return selectionPng(
          [
            Math.max(l, 0),
            Math.max(t, 0),
            Math.min(r, this.size.width),
            Math.min(b, this.size.height),
          ],
          (ctx, scratch) => {
            for (const mark of marks)
              drawMark(this.engine, ctx, scratch, mark, identity, mark.stroke.cuts, "#000");
          }
        );
      },
    };
  }

  clearSelection() {
    this.selected = [];
    this.reportSelection?.(this, false);
    this.outline();
  }

  cursor(x: number, y: number, diameter: number) {
    const circle = this.nodes.eraser;
    circle.setAttribute("cx", String(x));
    circle.setAttribute("cy", String(y));
    circle.setAttribute("r", String(diameter / (2 * this.zoom)));
  }

  hideCursor() {
    this.nodes.eraser.setAttribute("r", "0");
  }

  begin(tools: PdfTools, at: InkPoint, pen: boolean): Contact | undefined {
    const write = this.session.capture(this.index);
    if (!write) return;
    const tool = tools.tool;
    const zoom = this.zoom;
    if (isDrawing(tool)) {
      this.clearSelection();
      const style = activePen(tools, tool);
      const brush = brushFor(tool, style.width, zoom, pen);
      const raw: number[] = [];
      const preview = createSvgPreview(this.engine, tool, brush, detailLevel(zoom));
      const path = this.nodes.preview;
      path.setAttribute("transform", `scale(${svgScale})`);
      path.setAttribute("fill", pageColor(style.color, this.night));
      path.setAttribute("fill-opacity", String(style.opacity));
      let showingShape = false;
      const hold =
        tools.holdToShape && tool !== "high"
          ? createShapeHold(raw, zoom, this.engine.fitShape, candidate => {
              showingShape = candidate !== null;
              if (candidate)
                path.setAttribute("d", shapePath(candidate, style.width, detailLevel(zoom)));
            })
          : undefined;
      this.shapeHold = hold;
      let frame = 0;
      const paint = () => {
        frame = 0;
        if (showingShape) return;
        path.setAttribute("d", preview.update(raw).parts.join(""));
      };
      return {
        append(x, y, pressure, time) {
          raw.push(x, y, pen ? pressure : -1, Math.max(raw.at(-1) ?? 0, time));
          hold?.update();
          if (showingShape) return;
          if (raw.length === 4) paint();
          else if (!frame) frame = requestAnimationFrame(paint);
        },
        finish: (commit, interrupted) => {
          if (frame) cancelAnimationFrame(frame);
          const fitted = hold?.close();
          if (this.shapeHold === hold) this.shapeHold = undefined;
          const candidate = interrupted ? null : fitted;
          preview.close();
          path.removeAttribute("d");
          if (commit && raw.length)
            write({
              kind: "add",
              stroke: originalStroke(
                this.engine,
                this.size,
                candidate ?? new Float32Array(raw),
                tool,
                style,
                candidate ? shapeBrush(style.width) : brush
              ),
            });
        },
      };
    }
    return tool === "lasso"
      ? this.lasso(at, write)
      : this.erase(tools.diameter, tool === "whole", write);
  }

  private lasso(start: InkPoint, write: (edit: PdfInkEdit) => boolean): Contact {
    const zoom = this.zoom;
    const moving = this.selected;
    const drag = selectionDrag(moving, start, this.size, zoom);
    if (!drag) {
      const candidates = [...this.marks.values()];
      const points: InkPoint[] = [];
      this.clearSelection();
      let frame = 0;
      return {
        append: (x, y) => {
          points.push([x, y]);
          if (!frame)
            frame = requestAnimationFrame(() => {
              frame = 0;
              this.nodes.lasso.setAttribute("points", points.join(" "));
            });
        },
        finish: commit => {
          if (frame) cancelAnimationFrame(frame);
          this.nodes.lasso.removeAttribute("points");
          if (!commit || !points.length) return;
          this.selected = selectMarks(this.engine, this.hit, candidates, points, zoom).filter(
            m => this.marks.get(m.original.id) === m
          );
          this.outline();
          this.reportSelection?.(this, !!this.selected.length);
        },
      };
    }
    const box = boundsOf(moving);
    let delta = identity,
      painted = box,
      frame = 0;
    const redraw = (next: InkBounds) => {
      // 拖动只重绘相邻两帧覆盖的纸面。
      this.draw([
        Math.min(painted[0], next[0]),
        Math.min(painted[1], next[1]),
        Math.max(painted[2], next[2]),
        Math.max(painted[3], next[3]),
      ]);
      painted = next;
    };
    const draw = () => {
      frame = 0;
      if (this.selected !== moving) return;
      for (const mark of moving) this.effect.set(mark.original.id, { delta });
      redraw(mapBounds(delta, box));
      this.outline(delta);
    };
    return {
      append: (x, y) => {
        delta = drag(x, y);
        if (!frame) frame = requestAnimationFrame(draw);
      },
      finish: commit => {
        if (frame) cancelAnimationFrame(frame);
        if (this.selected !== moving) return;
        this.effect.clear();
        if (painted !== box) redraw(box);
        const edit = commit && selectionEdit(moving, delta, zoom);
        if (edit && write(edit)) this.clearSelection();
        else this.outline();
      },
    };
  }

  private erase(diameter: number, whole: boolean, write: (edit: PdfInkEdit) => boolean): Contact {
    this.clearSelection();
    const radius = diameter / (2 * this.zoom);
    const scale = this.scale;
    const targets = [...this.marks.values()];
    const points: InkPoint[] = [];
    const touched = new Map<string, Mark>();
    let frame = 0,
      offset = 0;
    const draw = () => {
      frame = 0;
      if (offset === points.length) return;
      const recent = points.slice(Math.max(0, offset - 1));
      offset = points.length;
      const hits = hitEraser(this.engine, this.hit, targets, recent, radius, scale, this.size);
      for (const m of hits) {
        touched.set(m.original.id, m);
        this.effect.set(m.original.id, { extra: whole ? null : localCut(m, points, radius) });
      }
      if (hits.length) this.draw(boundsOf(hits));
    };
    return {
      append: (x, y) => {
        this.cursor(x, y, diameter);
        points.push([x, y]);
        if (!frame) frame = requestAnimationFrame(draw);
      },
      finish: commit => {
        if (frame) cancelAnimationFrame(frame);
        if (commit) draw();
        const affected = [...touched.values()];
        this.hideCursor();
        this.effect.clear();
        if (affected.length) {
          this.draw(boundsOf(affected));
          if (commit) {
            const erasures = affected.flatMap(mark => strokeErasures(mark, points, radius, whole));
            if (erasures.length) write({ kind: "erase", erasures });
          }
        }
      },
    };
  }
}
