import type {
  InkBounds,
  InkBrush,
  InkCut,
  InkFilter,
  InkLasso,
  InkPoint,
  InkStroke,
  InkGeometry,
} from "./index.mjs";

export interface InkViewport {
  x: number;
  y: number;
  scale: number;
  ratio: number;
}
type Layer = HTMLCanvasElement;
type Context = CanvasRenderingContext2D;
type Area = [left: number, top: number, width: number, height: number];

export function outline(rows: Float32Array, limit?: number, path?: Path2D, start?: number): Path2D;
export function sweptOutline(rows: Float32Array): Path2D;
export function renderRows(filter: InkFilter, stroke: InkStroke, config: InkBrush): InkGeometry;
export function cutMask(points: InkPoint[], radius: number): InkCut;
export function eraser(points: InkPoint[], radius: number): Path2D;
export function hitPoint(
  stroke: InkStroke,
  x: number,
  y: number,
  filter: InkFilter,
  config: InkBrush,
  ctx: Context
): boolean;
export function selectedBy(
  stroke: InkStroke,
  lasso: InkLasso,
  filter: InkFilter,
  config: InkBrush,
  ctx: Context,
  offsetX?: number,
  offsetY?: number
): boolean;
export function eraseBounds(points: InkPoint[], radius: number): InkBounds;
export function outsideInk(
  stroke: InkStroke,
  radius: number,
  bounds: InkBounds
): (a: InkPoint, b: InkPoint) => boolean;
export function touchesStroke(
  stroke: InkStroke,
  mask: InkCut | null,
  filter: InkFilter,
  config: InkBrush,
  canvas: Pick<Layer, "width" | "height">,
  ctx: Context,
  region: InkBounds | undefined,
  viewport: InkViewport
): boolean;
export function samplingFactor(
  scale: number,
  width: number,
  height: number,
  detailed: boolean
): number;
export function composite(ctx: Context, layer: Layer, area: Area, factor: number): void;
export function releaseLayer(layer: Layer): void;
export function sampleLayer(layer: Layer, width: number, height: number, factor: number): Layer;
export function fillInk(ctx: Context, shape: Path2D, color: string, cuts: InkCut[]): void;
export function paintStroke(
  ctx: Context,
  layer: Layer,
  shape: Path2D,
  inkBounds: InkBounds,
  style: {
    color: string;
    cuts?: InkCut[];
    high?: boolean;
    refine?: boolean;
    detailed?: boolean;
    beforeComposite?: (area: Area) => void;
  }
): boolean;
export class MarkerTiles {
  constructor(
    canvas: Layer,
    viewport: InkViewport,
    color: string,
    alpha: number,
    backdrop?: "grid" | "aligned" | "frozen",
    idle?: Layer[]
  );
  append(offset: number, batch: Float32Array | number[]): number;
  underlay(draw: () => void): void;
  clear(restore?: boolean): void;
}

export interface InkAtlasEntry {
  w: number;
  h: number;
  u: number;
  v: number;
  left: number;
  top: number;
  slot: InkPoint;
  sx?: number;
  sy?: number;
  geometry: InkGeometry;
  style: { color: string; cuts: InkCut[] };
}
export function rasterizeBatch(
  layer: Layer,
  dest: Context,
  entries: InkAtlasEntry[],
  scale: number,
  factor: 1 | 2 | 4
): void;
