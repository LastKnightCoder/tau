/**
 * 主进程 PDF 文本与目录抽取工作线程（`worker_threads`）：
 * - 在独立线程运行 `@embedpdf/engine`（PDFium WASM），避免阻塞 Electron 主线程；
 * - 生产态直接解压复用渲染端构建出的单份 `dist/assets/embedpdf-wasm-inline.js`，避免应用内出现双份 WASM；
 * - 开发态 / 单测态回退读取 `node_modules/@embedpdf/engine-runtime-wasm32/embedpdf.wasm`。
 */

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { parentPort } from "node:worker_threads";
import { gunzipSync } from "node:zlib";
import { localEngine, type LocalEngine } from "@embedpdf/engine";
import {
  buildOutlineTreeFromEngine,
  extractInlineWasmBase64,
  normalizeExtractedPageText,
  suspectPdfText,
  type ExtractPdfResult,
  type PdfExtractWorkerMessage,
  type PdfExtractWorkerRequest,
  type PdfPageExtraction,
} from "../modules/pdf-extract-protocol";

let sharedEngine: LocalEngine | null = null;

function loadSharedWasmBinary(): Uint8Array {
  // 1. 生产态（dist-electron/main/pdf-extract-worker.js → dist/assets/embedpdf-wasm-inline.js）
  const sharedInlinePath = path.resolve(__dirname, "../../dist/assets/embedpdf-wasm-inline.js");
  if (fs.existsSync(sharedInlinePath)) {
    const source = fs.readFileSync(sharedInlinePath, "utf8");
    const base64 = extractInlineWasmBase64(source);
    if (!base64) throw new Error("共享 EmbedPDF WASM 产物缺少有效载荷");
    return new Uint8Array(gunzipSync(Buffer.from(base64, "base64")));
  }

  // 2. 开发态 / 测试态：直接从依赖目录读取原始 embedpdf.wasm（经 @embedpdf/engine 的模块作用域解析）
  const req = createRequire(__filename);
  const enginePkg = req.resolve("@embedpdf/engine/package.json");
  const engineReq = createRequire(enginePkg);
  const wasmPath = engineReq.resolve("@embedpdf/engine-runtime-wasm32/embedpdf.wasm");
  return new Uint8Array(fs.readFileSync(wasmPath));
}

function getWorkerEngine(): LocalEngine {
  if (!sharedEngine) {
    const wasmBinary = loadSharedWasmBinary();
    sharedEngine = localEngine({
      runtime: {
        prefer: "wasm",
        wasmBinary,
        // 程序名会按单字节写入 WASM 环境变量，不能沿用可能含中文的安装路径。
        wasm: { thisProgram: "tau-pdf-extract-worker" },
      },
    });
  }
  return sharedEngine;
}

function post(message: PdfExtractWorkerMessage) {
  if (!parentPort) throw new Error("PDF 抽取工作线程缺少 parentPort");
  parentPort.postMessage(message);
}

function inkRows(raster: { data: ArrayBuffer; stride: number; width: number; height: number }) {
  const pixels = new Uint8Array(raster.data);
  let count = 0;
  for (let y = 0; y < raster.height; y++) {
    let dark = 0;
    for (let x = 0; x < raster.width; x += 2) {
      const i = y * raster.stride + x * 4;
      if (
        pixels[i + 3] > 64 &&
        Math.min(pixels[i], pixels[i + 1], pixels[i + 2]) < 225 &&
        ++dark >= 3
      ) {
        count++;
        break;
      }
    }
  }
  return count;
}

async function handleRequest(request: PdfExtractWorkerRequest): Promise<ExtractPdfResult> {
  const buffer = await fs.promises.readFile(request.resolvedPath);
  const engine = getWorkerEngine();
  const doc = await engine.open(
    { kind: "bytes", bytes: new Uint8Array(buffer) },
    { password: request.password }
  );
  try {
    const { pages: pageList, pageCount } = await doc.pages.list();
    const pages: PdfPageExtraction[] = [];
    const pageIndexByObjNum = new Map<number, number>();

    post({
      id: request.id,
      kind: "progress",
      progress: {
        currentStage: "extracting",
        progressCurrent: 0,
        progressTotal: pageCount,
        progressLabel: `解析页面 0/${pageCount}`,
      },
    });

    const ocr = request.ocr;
    const required = new Set(ocr?.pages);
    const batch: { page: PdfPageExtraction; image: import("@tau/plugins").OCRImage }[] = [];
    const flush = async () => {
      if (!ocr || !batch.length) return;
      const reply = await new Promise<{ texts: string[]; error?: string }>(resolve => {
        ocr.port.once("message", resolve);
        ocr.port.postMessage(batch.map(item => item.image));
      });
      if (reply.error)
        throw new Error(
          "PDF 第 " + batch.map(item => item.page.pageNumber).join("、") + " 页：" + reply.error
        );
      batch.forEach(({ page }, i) => {
        const text = reply.texts[i].trim();
        if (!text && page.content) throw new Error("第 " + page.pageNumber + " 页未识别到文字");
        page.content = text;
        page.charCount = text.length;
        page.recognized = true;
      });
      batch.length = 0;
    };
    for (let index = 0; index < pageList.length; index += 1) {
      const pageInfo = pageList[index];
      const pageNumber = index + 1;
      pageIndexByObjNum.set(pageInfo.ref.objectNumber, index);

      const page = doc.page(pageInfo.ref);
      const content = normalizeExtractedPageText((await page.text.get()).text);
      pages.push({
        pageNumber,
        content,
        charCount: content.length,
      });

      const suspect = suspectPdfText(content);
      if (
        ocr &&
        ((required.has(pageNumber) && content.length < 128) ||
          (!content && !ocr.structured) ||
          suspect)
      ) {
        const { width, height } = pageInfo.size;
        const raster = await page.render.raw({
          viewport: { kind: "scale", scale: 2048 / Math.max(width, height) },
          rotation: pageInfo.rotation,
          includeAnnotations: false,
          includeFormFields: false,
        });
        // 共享同一图片资源的文字页也可能被 anydoc 标为扫描页，按实际绘制内容复核。
        const ink = inkRows(raster);
        if (ink > 0 && (!content || suspect || ink > raster.height * 0.1)) {
          const sharp = (await import("sharp")).default;
          const data = await sharp(Buffer.from(raster.data), {
            raw: { width: raster.width, height: raster.height, channels: 4 },
          })
            .flatten({ background: "#fff" })
            .png({ compressionLevel: 2 })
            .toBuffer();
          batch.push({
            page: pages[pages.length - 1],
            image: { width: raster.width, height: raster.height, mimeType: "image/png", data },
          });
          if (batch.length >= ocr.batchSize) await flush();
        }
      }
      if (pageNumber === pageCount) await flush();
      if (batch.length) continue;
      post({
        id: request.id,
        kind: "progress",
        progress: {
          currentStage: "extracting",
          progressCurrent: pageNumber,
          progressTotal: pageCount,
          progressLabel: `解析页面 ${pageNumber}/${pageCount}`,
        },
      });
    }

    let outlineItems: Awaited<ReturnType<typeof doc.outline.get>>["items"] = [];
    try {
      const rawOutline = await doc.outline.get();
      outlineItems = rawOutline.items;
    } catch {
      outlineItems = [];
    }

    return {
      pageCount,
      pages,
      outline: buildOutlineTreeFromEngine(outlineItems, pageIndexByObjNum),
    };
  } finally {
    request.ocr?.port.close();
    await doc.close().catch(() => undefined);
  }
}

let queue: Promise<void> = Promise.resolve();

if (!parentPort) {
  throw new Error("PDF 抽取工作线程必须在 worker_threads 内运行");
}

parentPort.on("message", (request: PdfExtractWorkerRequest) => {
  queue = queue.then(async () => {
    try {
      const result = await handleRequest(request);
      post({ id: request.id, kind: "result", result });
    } catch (error) {
      post({
        id: request.id,
        kind: "error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });
});
