export type InkTool = "pen" | "mono" | "high";
export type InkRows = ArrayLike<number> & { at(index: number): number | undefined };
export type InkPoint = [number, number];
export type InkBounds = [number, number, number, number];

export interface InkBrush {
  mode: number;
  width: number;
  response: number;
  beta: number;
  curve?: number;
  motionScale?: number;
}

export interface InkCut {
  points: InkPoint[];
  radius: number;
  transform?: DOMMatrix2DInit;
  readonly shape: Path2D;
}

export interface FixedInkStroke {
  readonly kind: "fixed";
  readonly geometry: { bounds: InkBounds; readonly path: string; readonly outline: Path2D };
  dx: number;
  dy: number;
  cuts: InkCut[];
}

export function fixedOutlinePath(points: readonly InkPoint[]): string;
export interface PreparedFixedStroke {
  bounds: InkBounds;
  controls: Float64Array;
  path: string;
}

export function prepareFixedStroke(points: readonly InkPoint[]): PreparedFixedStroke;
export function createFixedStroke(
  points: readonly InkPoint[] | PreparedFixedStroke,
  cuts?: InkCut[]
): FixedInkStroke;

export interface InkStroke {
  readonly kind?: "samples";
  rows: Float32Array;
  tool: InkTool;
  color: number;
  scale: number;
  source: string;
  dx: number;
  dy: number;
  cuts: InkCut[];
  brush: InkBrush;
}

export interface InkGeometry {
  samples: Float32Array;
  rows: Float32Array;
  bounds: InkBounds;
  detailed: boolean;
  readonly outline: Path2D;
}

export interface InkFilter {
  (samples: InkRows, brush: InkBrush): Float32Array;
  envelope(rows: InkRows, mode: number, motion?: InkBrush): Float32Array;
}

export interface InkStrokeSession {
  /** 输入是自落笔以来的原始点。start 跳过衔接点，stable 之后的笔尾下次会替换。下标按浮点数计。 */
  append(raw: InkRows): { rows: Float32Array; stable: number; start: number } | null;
  close(): void;
}

export interface InkEngine {
  readonly filter: InkFilter;
  fitShape(raw: InkRows, zoom: number): Float32Array | null;
  geometry(stroke: FixedInkStroke): FixedInkStroke["geometry"];
  geometry(stroke: InkStroke): InkGeometry;
  warmPreview(): void;
  releasePreview(): void;
  beginStroke(tool: InkTool, brush: InkBrush): InkStrokeSession;
  completedBrush(
    raw: InkRows,
    tool: InkTool,
    brush: InkBrush,
    pen: boolean,
    filtered?: Float32Array
  ): InkBrush;
}

export interface InkPreview {
  level: number;
  bounds: InkBounds;
  parts: string[];
}

export function createInkEngine(source: WebAssembly.Module | BufferSource): InkEngine;
export function createInkEngineAsync(module: WebAssembly.Module): Promise<InkEngine>;
export function createStroke(
  rows: InkRows,
  tool: InkTool,
  color: number,
  scale: number,
  source: string
): Omit<InkStroke, "brush">;
export function naturalBrush(width: number, response?: number): InkBrush;
export function shapeBrush(width: number): InkBrush;
export function shapePath(candidate: Float32Array, width: number, level: number): string;
export function createShapeHold(
  raw: number[],
  zoom: number,
  fit: InkEngine["fitShape"],
  preview: (candidate: Float32Array | null) => void
): { update(): void; close(): Float32Array | null };
export function motionBrush(width: number, response?: number, motionScale?: number): InkBrush;
export function brushForTool(brush: InkBrush, tool: InkTool, scale?: number): InkBrush;
export function usesContour(mode: number, tool: InkTool): boolean;
export function checkShortLine(mode: number, tool: InkTool): boolean;
export function strokeBounds(
  rows: InkRows,
  bounds?: InkBounds,
  start?: number,
  end?: number
): InkBounds;
export function strokeGeometry(stroke: FixedInkStroke): FixedInkStroke["geometry"];
export function strokeGeometry(stroke: InkStroke, filter: InkFilter, config: InkBrush): InkGeometry;
export const highlighterOpacity: number;
export const svgScale: number;
export function detailLevel(zoom: number, ratio?: number): number;
export function svgPath(rows: Float32Array, level: number): string;
export function createSvgPreview(
  engine: InkEngine,
  tool: InkTool,
  brush: InkBrush,
  level: number
): {
  update(raw: InkRows): InkPreview;
  close(): void;
};

export interface InkLasso {
  readonly points: readonly InkPoint[];
  readonly bounds: InkBounds;
  covers(left: number, top: number, right: number, bottom: number): boolean | null;
  contains(x: number, y: number): boolean;
  crosses(
    x: number,
    y: number,
    nextX: number,
    nextY: number,
    visible: (x: number, y: number) => boolean
  ): boolean;
}
export function createLasso(points: InkPoint[]): InkLasso;
export function adjustSelection<T>(
  current: Iterable<T>,
  hits: Iterable<T>,
  action: "replace" | "add" | "subtract"
): Set<T>;
export function adjustFixedWidth(
  outline: readonly InkPoint[],
  center: readonly InkPoint[],
  factor: number
): InkPoint[];
