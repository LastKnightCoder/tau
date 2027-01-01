import {
  createSvgPreview,
  detailLevel,
  svgScale,
  type InkBounds,
  type InkCut,
  type InkEngine,
  type InkPoint,
} from "@tau/ink";
import { releaseLayer } from "@tau/ink/canvas";
import type { PdfInkEdit, PdfInkPage } from "./contract";
import { newId } from "./edits";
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
import { pageColor } from "./tools";
import type { PdfInkSession } from "./session";

interface Nodes {
  canvas: HTMLCanvasElement;
  preview: SVGPathElement;
  lasso: SVGPolylineElement;
  selection: SVGRectElement;
  eraser: SVGCircleElement;
}
export interface Contact {
  append(x: number, y: number, pressure: number, time: number): void;
  finish(commit: boolean): void;
}

export function context(canvas: HTMLCanvasElement, read = false) {
  const ctx = canvas.getContext("2d", read ? { willReadFrequently: true } : undefined);
  if (!ctx) throw new Error("PDF_INK_CANVAS_UNAVAILABLE");
  return ctx;
}

type Effect = { shift?: InkPoint; extra?: InkCut | null };

export class PageDrawing {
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
    private readonly night: boolean
  ) {
    this.ctx = context(nodes.canvas);
  }

  dispose() {
    releaseLayer(this.scratch);
    releaseLayer(this.hit.canvas);
    releaseLayer(this.nodes.canvas);
    this.marks.clear();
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
        current.stroke.dx !== mark.stroke.dx ||
        current.stroke.dy !== mark.stroke.dy
      ) {
        this.effect.clear();
        this.clearSelection();
        break;
      }
      this.selected[index] = current;
    }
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
        if (region && !edit?.shift && !overlaps(mark.bounds, region)) continue;
        const cuts = edit?.extra ? [...mark.stroke.cuts, edit.extra] : mark.stroke.cuts;
        drawMark(
          this.engine,
          ctx,
          this.scratch,
          mark,
          edit?.shift,
          cuts,
          pageColor(mark.color, this.night)
        );
      }
    } finally {
      ctx.restore();
    }
  }

  private outline(shift: InkPoint = [0, 0]) {
    const rect = this.nodes.selection;
    if (!this.selected.length) {
      rect.style.display = "none";
      return;
    }
    const [left, top, right, bottom] = boundsOf(this.selected);
    const pad = 5 / this.zoom;
    rect.setAttribute("x", String(left + shift[0] - pad));
    rect.setAttribute("y", String(top + shift[1] - pad));
    rect.setAttribute("width", String(right - left + pad * 2));
    rect.setAttribute("height", String(bottom - top + pad * 2));
    rect.style.display = "";
  }

  clearSelection() {
    this.selected = [];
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
      const style = tools.pens[tool];
      const brush = brushFor(tool, style.width, zoom, pen);
      const raw: number[] = [];
      const preview = createSvgPreview(this.engine, tool, brush, detailLevel(zoom));
      const path = this.nodes.preview;
      path.setAttribute("transform", `scale(${svgScale})`);
      path.setAttribute("fill", pageColor(style.color, this.night));
      path.setAttribute("fill-opacity", String(style.opacity));
      let frame = 0;
      const paint = () => {
        frame = 0;
        path.setAttribute("d", preview.update(raw).parts.join(""));
      };
      return {
        append(x, y, pressure, time) {
          raw.push(x, y, pen ? pressure : -1, Math.max(raw.at(-1) ?? 0, time));
          if (raw.length === 4) paint();
          else if (!frame) frame = requestAnimationFrame(paint);
        },
        finish: commit => {
          if (frame) cancelAnimationFrame(frame);
          preview.close();
          path.removeAttribute("d");
          if (commit && raw.length)
            write({
              kind: "add",
              stroke: originalStroke(
                this.engine,
                this.size,
                new Float32Array(raw),
                tool,
                style,
                brush
              ),
            });
        },
      };
    }
    return tool === "lasso"
      ? this.lasso(at, write)
      : this.erase(tools.diameter, tool === "whole", write);
  }

  private lasso([x, y]: InkPoint, write: (edit: PdfInkEdit) => boolean): Contact {
    const scale = this.zoom;
    const points: InkPoint[] = [];
    const [l, t, r, b] = boundsOf(this.selected);
    const pad = 8 / scale;
    const moving =
      this.selected.length && x >= l - pad && x <= r + pad && y >= t - pad && y <= b + pad
        ? this.selected
        : [];
    const candidates = [...this.marks.values()];
    if (!moving.length) this.clearSelection();
    let shift: InkPoint = [0, 0],
      painted: InkPoint = [0, 0],
      frame = 0;
    const redrawMove = (next: InkPoint) => {
      const [fromX, fromY] = painted;
      const [toX, toY] = next;
      // 拖动只重绘相邻两帧覆盖的纸面。
      if (fromX !== toX || fromY !== toY)
        this.draw([
          l + Math.min(fromX, toX),
          t + Math.min(fromY, toY),
          r + Math.max(fromX, toX),
          b + Math.max(fromY, toY),
        ]);
      painted = next;
    };
    const draw = () => {
      frame = 0;
      if (!moving.length) {
        this.nodes.lasso.setAttribute("points", points.join(" "));
        return;
      }
      if (this.selected !== moving) return;
      for (const mark of moving) this.effect.set(mark.original.id, { shift });
      redrawMove(shift);
      this.outline(shift);
    };
    return {
      append: (u, v) => {
        points.push([u, v]);
        if (moving.length)
          shift = [
            Math.min(this.size.width - r, Math.max(-l, u - x)),
            Math.min(this.size.height - b, Math.max(-t, v - y)),
          ];
        if (!frame) frame = requestAnimationFrame(draw);
      },
      finish: commit => {
        if (frame) cancelAnimationFrame(frame);
        this.nodes.lasso.removeAttribute("points");
        if (moving.length) {
          if (this.selected !== moving) return;
          this.effect.clear();
          redrawMove([0, 0]);
          if (commit && Math.hypot(...shift) * scale >= 1) {
            write({
              kind: "move",
              moves: moving.map(({ original }) => ({
                strokeId: original.id,
                expected: original.placement,
                placement: newId(),
                dx: original.dx + shift[0],
                dy: original.dy + shift[1],
              })),
            });
            this.clearSelection();
          }
        } else if (commit && points.length) {
          this.selected = selectMarks(this.engine, this.hit, candidates, points, scale).filter(
            m => this.marks.get(m.original.id) === m
          );
        }
        this.outline();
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
