import { localEngine, type LocalEngine } from "@embedpdf/engine/portable";

let sharedPdfEngine: LocalEngine | null = null;

/** 移动端共享的 EmbedPDF v3 本地便携引擎单例（内联 WASM + Worker，无本地代理依赖） */
export function getMobilePdfEngine(): LocalEngine {
  if (!sharedPdfEngine) {
    sharedPdfEngine = localEngine();
  }
  return sharedPdfEngine;
}
