import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { WebContents } from "electron";
import type { OCRImage, OCRResult } from "@tau/plugins";
import type { OCRPreferences, OCRReply } from "../../../shared/ocr";
import { watchPluginRelay } from "./plugin-relay-lifecycle";

export function ocrBudget(
  mode: OCRPreferences["performance"],
  cores = os.availableParallelism(),
  memory = os.totalmem()
) {
  const gib = memory / 2 ** 30;
  const level =
    mode === "auto"
      ? cores >= 12 && gib >= 24
        ? "fast"
        : cores >= 6 && gib >= 12
          ? "balanced"
          : "eco"
      : mode;
  if (level === "fast") return { pages: 4, threads: 2 };
  if (level === "balanced") return { pages: 2, threads: 3 };
  return { pages: 1, threads: Math.max(1, Math.min(2, cores - 1)) };
}

class NativeOCR {
  private child?: ChildProcessWithoutNullStreams;
  private pending?: { resolve: (value: OCRResult[]) => void; reject: (error: Error) => void };
  constructor(
    private readonly directory: string,
    private readonly prefs: Pick<OCRPreferences, "performance" | "quality">
  ) {}
  private start() {
    const { threads, pages } = ocrBudget(this.prefs.performance);
    const child = spawn(
      path.join(this.directory, process.platform === "win32" ? "tau-ocr.exe" : "tau-ocr"),
      [String(threads), String(pages), this.prefs.quality === "high" ? "1280" : "960"],
      { cwd: this.directory, windowsHide: true }
    );
    this.child = child;
    const fail = () => {
      if (this.child === child) this.stop(new Error("本地 OCR 进程不可用，请检查应用是否安装完整"));
    };
    child.once("error", fail);
    child.once("close", fail);
    child.stdin.on("error", fail);
    child.stderr.resume();
    createInterface({ input: child.stdout }).on("line", line => {
      if (this.child !== child) return;
      try {
        this.pending?.resolve(JSON.parse(line));
        this.pending = undefined;
      } catch {
        fail();
      }
    });
    return child;
  }
  recognize(images: OCRImage[]) {
    if (this.pending) throw new Error("识别任务尚未完成");
    const child = this.child ?? this.start();
    return new Promise<OCRResult[]>((resolve, reject) => {
      this.pending = { resolve, reject };
      child.stdin.write(Buffer.from([images.length]));
      for (const image of images) {
        const length = Buffer.alloc(4);
        length.writeUInt32LE(image.data.byteLength);
        child.stdin.write(length);
        child.stdin.write(image.data);
      }
    });
  }
  stop(error = new Error("文字识别已结束")) {
    const child = this.child;
    this.child = undefined;
    this.pending?.reject(error);
    this.pending = undefined;
    child?.kill();
  }
}

function recognizedText(results: OCRResult[], count: number) {
  if (!Array.isArray(results) || results.length !== count)
    throw new Error("文字识别返回的页数不正确");
  return results.map(page => {
    if (!Array.isArray(page?.blocks) || page.blocks.some(b => typeof b?.text !== "string"))
      throw new Error("文字识别返回格式错误");
    return page.blocks
      .map(block => block.text.trim())
      .filter(Boolean)
      .join("\n");
  });
}

const maxInkBytes = 8 * 1024 * 1024;
const maxInkEdge = 2048;
const pngHeader = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
async function inkImage(input: unknown): Promise<OCRImage> {
  if (!(input instanceof Uint8Array) || input.byteLength < 33 || input.byteLength > maxInkBytes)
    throw new Error("手写选区图片无效或过大");
  const bytes = Buffer.from(input);
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (
    !bytes.subarray(0, pngHeader.length).equals(pngHeader) ||
    !width ||
    !height ||
    width > maxInkEdge ||
    height > maxInkEdge
  )
    throw new Error("手写选区图片无效或过大");
  const sharp = (await import("sharp")).default;
  try {
    const data = await sharp(bytes, { limitInputPixels: maxInkEdge ** 2 })
      .timeout({ seconds: 10 })
      .flatten({ background: "#fff" })
      .png()
      .toBuffer();
    return { data, width, height, mimeType: "image/png" };
  } catch {
    throw new Error("无法解码手写选区图片");
  }
}

const inkOwners = new Map<NativeOCR, number>();
const inkLifecycle = {
  release(owner: number) {
    for (const [engine, id] of inkOwners) {
      if (id !== owner) continue;
      inkOwners.delete(engine);
      engine.stop();
    }
  },
};

/** 手写选区只交给内置进程，不经过默认识别提供方或渲染端插件。 */
export async function recognizeLocalInk(contents: WebContents, directory: string, png: unknown) {
  if (contents.isDestroyed()) throw new Error("手写识别窗口已关闭");
  const engine = new NativeOCR(directory, { performance: "auto", quality: "high" });
  watchPluginRelay(contents, inkLifecycle);
  inkOwners.set(engine, contents.id);
  try {
    const image = await inkImage(png);
    if (!inkOwners.has(engine)) throw new Error("手写识别窗口已关闭");
    const timeout = setTimeout(() => engine.stop(new Error("手写识别超时")), 120_000);
    try {
      const result = await engine.recognize([image]);
      if (!inkOwners.has(engine)) throw new Error("手写识别窗口已关闭");
      return recognizedText(result, 1)[0];
    } finally {
      clearTimeout(timeout);
    }
  } finally {
    inkOwners.delete(engine);
    engine.stop();
  }
}

interface Host {
  contents: WebContents;
  session: string;
  settings: OCRPreferences;
  directory: string;
}
interface Pending {
  host: Host;
  native: () => Promise<OCRResult[]>;
  complete: (reply: OCRReply) => void;
}
const pending = new Map<string, Pending>();
let host: Host | undefined;
export const ocrRelay = {
  connect(contents: WebContents, session: string, settings: OCRPreferences, directory: string) {
    if (host && (host.session !== session || host.contents !== contents))
      this.release(host.contents.id);
    host = { contents, session, settings, directory };
    watchPluginRelay(contents, this);
  },
  release(owner: number, session?: string) {
    if (host?.contents.id !== owner || (session && host.session !== session)) return;
    host = undefined;
    for (const [id, item] of pending)
      if (item.host.contents.id === owner) item.complete({ id, error: "文字识别宿主已断开" });
  },
  reply(sender: WebContents, reply: OCRReply) {
    const item = pending.get(reply.id);
    if (item?.host.contents === sender) item.complete(reply);
  },
  native(sender: WebContents, id: string) {
    const item = pending.get(id);
    if (item?.host.contents !== sender) throw new Error("文字识别请求已过期");
    return item.native();
  },
  get connected() {
    return !!host;
  },
};
export function openOCRJob(check?: () => void) {
  const current = host;
  const job = randomUUID();
  let engine: NativeOCR | undefined;
  let used = false;
  return {
    pages: ocrBudget(current?.settings.performance ?? "auto").pages,
    async recognize(images: OCRImage[]) {
      check?.();
      if (!current || host?.session !== current.session || host.contents !== current.contents)
        throw new Error("文字识别引擎未就绪，请稍后重试");
      const { contents, settings, session } = current;
      const id = randomUUID();
      const results = await new Promise<OCRResult[]>((resolve, reject) => {
        const timeout = setTimeout(() => complete({ id, error: "文字识别超时" }), 120_000);
        function complete(reply: OCRReply) {
          clearTimeout(timeout);
          pending.delete(id);
          if (reply.error || !reply.results) reject(new Error(reply.error || "文字识别未返回结果"));
          else resolve(reply.results);
        }
        pending.set(id, {
          host: current,
          complete,
          native: () => {
            engine ??= new NativeOCR(current.directory, settings);
            return engine.recognize(images);
          },
        });
        try {
          used = true;
          contents.send("plugin-ocr:request", {
            session,
            id,
            job,
            images,
            provider: settings.provider,
          });
        } catch {
          complete({ id, error: "无法连接文字识别插件" });
        }
      });
      check?.();
      return recognizedText(results, images.length);
    },
    close() {
      engine?.stop();
      if (engine || used) {
        try {
          if (current && !current.contents.isDestroyed())
            current.contents.send("plugin-ocr:finish", job);
        } catch {
          /* 窗口可能已随资料库关闭。 */
        }
      }
    },
  };
}
