import type { Disposable } from "./contract";

export interface OCRImage {
  data: Uint8Array;
  mimeType: "image/png";
  width: number;
  height: number;
}
export interface OCRBlock {
  text: string;
  /** 原图左上角为原点，坐标归一化到 0–1。 */
  polygon?: { x: number; y: number }[];
  confidence?: number;
}
export interface OCRResult {
  blocks: OCRBlock[];
}
export interface OCRInstance {
  /** 按输入顺序逐页返回，页内按阅读顺序排列。 */
  recognize(images: readonly OCRImage[], options: { signal: AbortSignal }): Promise<OCRResult[]>;
  dispose?(): void | Promise<void>;
}
export interface OCRProviderDefinition {
  id: string;
  name: string;
  processing: "local" | "remote";
  create(): OCRInstance;
}
export interface PluginOCR {
  register(definition: OCRProviderDefinition): Disposable;
}
