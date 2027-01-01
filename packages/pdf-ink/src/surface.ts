import { activePen } from "./tools";
import { shapeBrush, type InkEngine, type InkPoint } from "@tau/ink";
import type { PageDrawing } from "./drawing";
import {
  brushFor,
  isDrawing,
  nativeBrush,
  originalStroke,
  preparePdfInk,
  type PageSize,
  type PdfTools,
} from "./engine";
import type { PdfInkSession } from "./session";

export interface PageTransform {
  viewScale: number;
  viewWidth: number;
  viewHeight: number;
  viewToPage(point: { x: number; y: number }): { x: number; y: number };
}

export interface PageFrame {
  drawing: PageDrawing;
  element: HTMLElement;
  transform: PageTransform;
}

export interface NativePage {
  id: string;
  left: number;
  top: number;
  width: number;
  height: number;
  zoom: number;
  begin(): ((raw: Float32Array, fitted?: boolean) => boolean) | undefined;
}

export interface PdfFinger {
  id: number;
  phase: "down" | "move" | "up" | "cancel";
  x: number;
  y: number;
  diameter: number;
  time: number;
}

export interface PdfPenLayout extends ReturnType<typeof nativeBrush> {
  holdToShape: boolean;
  element: HTMLElement;
  pages: NativePage[];
  refreshPages(): void;
  contact(active: boolean): void;
  finger(event: PdfFinger): void;
  error(): void;
}
export type AttachPdfPen = (layout: PdfPenLayout) => () => void;

/** 每次接触只取一次画面位置。Stage 滚动后不再用新的矩形换算这批点。 */
export function freezePage(frame: PageFrame) {
  const { drawing, transform } = frame;
  const { left, top, width, height } = frame.element.getBoundingClientRect();
  const zoom = transform.viewScale;
  return {
    drawing,
    left,
    top,
    width,
    height,
    zoom,
    contains: (x: number, y: number) =>
      x >= left && y >= top && x < left + width && y < top + height,
    point(clientX: number, clientY: number): InkPoint {
      const { x, y } = transform.viewToPage({
        x: ((clientX - left) * transform.viewWidth) / width,
        y: ((clientY - top) * transform.viewHeight) / height,
      });
      return [x, y];
    },
  };
}

export class InkSurface {
  readonly pages = new Map<number, PageFrame>();
  readonly layout = new Set<() => void>();
  private ready?: Promise<InkEngine>;
  private engine?: InkEngine;

  constructor(readonly session: PdfInkSession) {}

  private selection?: PageDrawing;
  private selectionListeners = new Set<() => void>();
  selectedPage = () => this.selection;
  watchSelection = (notify: () => void) => {
    this.selectionListeners.add(notify);
    return () => {
      this.selectionListeners.delete(notify);
    };
  };
  select = (drawing: PageDrawing, selected: boolean) => {
    if (!selected && this.selection !== drawing) return;
    this.selection = selected ? drawing : undefined;
    this.selectionListeners.forEach(notify => notify());
  };

  prepare() {
    this.ready ??= preparePdfInk()
      .then(engine => (this.engine = engine))
      .catch(error => {
        this.ready = undefined;
        throw error;
      });
    return this.ready;
  }

  attach(frame: PageFrame) {
    const { index } = frame.drawing;
    this.pages.set(index, frame);
    this.layout.forEach(refresh => refresh());
    return () => {
      if (this.pages.get(index) === frame) {
        this.pages.delete(index);
        this.layout.forEach(refresh => refresh());
      }
    };
  }

  nativePages(tools: PdfTools): NativePage[] {
    const tool = tools.tool;
    const engine = this.engine;
    if (!engine || !isDrawing(tool)) return [];
    const style = activePen(tools, tool);
    return Array.from(this.pages.values(), frame => {
      const page = freezePage(frame);
      const size: PageSize = page.drawing.size;
      return {
        id: page.drawing.nativeId,
        left: page.left,
        top: page.top,
        width: page.width,
        height: page.height,
        zoom: page.zoom,
        begin: () => {
          const save = this.session.capture(frame.drawing.index);
          if (!save) return;
          return (raw: Float32Array, fitted?: boolean) => {
            // 平台桥先恢复到客户端 CSS 坐标，这里只处理起笔页旋转和缩放。
            for (let i = 0; i < raw.length; i += 4) {
              const point = page.point(raw[i], raw[i + 1]);
              raw[i] = point[0];
              raw[i + 1] = point[1];
            }
            const brush = fitted
              ? shapeBrush(style.width)
              : brushFor(tool, style.width, page.zoom, raw[2] !== -1);
            const stroke = originalStroke(engine, size, raw, tool, style, brush);
            return save({ kind: "add", stroke });
          };
        },
      };
    }).filter(p => p.width > 0 && p.height > 0 && p.zoom > 0);
  }
}
