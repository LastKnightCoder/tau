import { nativePdf } from "./nativePdf";
import type { BookSource } from "../../../services/ebooks";
import { localEngine, type LocalEngine, type OpenInput } from "@embedpdf/engine/portable";

let sharedPdfEngine: LocalEngine | null = null;

/** 原生会话按原件隔离，字节来源使用共享的便携引擎。 */
export function getMobilePdfEngine(source?: BookSource): LocalEngine {
  if (source && !(source instanceof Uint8Array)) return nativePdf(source).engine;
  if (!sharedPdfEngine) {
    sharedPdfEngine = localEngine();
  }
  return sharedPdfEngine;
}

export function pdfInput(source: BookSource): OpenInput {
  return source instanceof Uint8Array
    ? { kind: "bytes", bytes: source.slice() }
    : { kind: "layerFile", basePath: source.payload.filePath };
}
