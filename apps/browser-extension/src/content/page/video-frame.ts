/**
 * 视频截帧：
 * 1. 优先直接通过离屏 <canvas> 绘制当前 <video>（零额外权限、毫秒级出图）；
 * 2. 若视频开启跨域保护导致 Canvas 污染，降级为后台 captureVisibleTab + 按 <video> 视口坐标精准裁切。
 */
import { actionsTranslator } from "../actions.i18n";
import { findPrimaryVideo } from "./media";

export interface CapturedVideoFrame {
  dataUrl: string;
  mimeType: "image/jpeg";
  bytes: number;
  width: number;
  height: number;
  currentTime: number;
}

const MAX_EDGE = 1280;
const JPEG_QUALITY = 0.85;

const base64Bytes = (dataUrl: string): number => {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return 0;
  return Math.floor(((dataUrl.length - comma - 1) * 3) / 4);
};

function fitDimensions(
  srcW: number,
  srcH: number,
  maxEdge = MAX_EDGE
): { width: number; height: number } {
  const scale = Math.min(1, maxEdge / Math.max(srcW, srcH, 1));
  return {
    width: Math.max(1, Math.round(srcW * scale)),
    height: Math.max(1, Math.round(srcH * scale)),
  };
}

function drawVideoToCanvas(video: HTMLVideoElement, maxEdge = MAX_EDGE): CapturedVideoFrame | null {
  if (video.videoWidth <= 0 || video.videoHeight <= 0 || video.readyState < 2) return null;
  const { width, height } = fitDimensions(video.videoWidth, video.videoHeight, maxEdge);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  try {
    ctx.drawImage(video, 0, 0, width, height);
    const dataUrl = canvas.toDataURL("image/jpeg", JPEG_QUALITY);
    if (!dataUrl || dataUrl === "data:,") return null;
    return {
      dataUrl,
      mimeType: "image/jpeg",
      bytes: base64Bytes(dataUrl),
      width,
      height,
      currentTime: Number.isFinite(video.currentTime) ? Math.max(0, video.currentTime) : 0,
    };
  } catch {
    // 跨域视频触发 tainted canvas SecurityError，交给兜底截屏裁切
    return null;
  }
}

const captureFailure = () => new Error(actionsTranslator.t("toast.frameCaptureFailed"));
const captureCancelled = () => new Error(actionsTranslator.t("toast.frameCaptureCancelled"));

/** 浏览器的可见性检测也能识别不接收鼠标事件的遮挡层。无法判断时不截屏。 */
function checkVisibility(video: HTMLVideoElement, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const options = { threshold: 1, trackVisibility: true, delay: 100 };
    const observer = new IntersectionObserver(([entry]) => {
      observer.disconnect();
      if (entry && entry.intersectionRatio === 1 && "isVisible" in entry && entry.isVisible) {
        resolve();
      } else reject(captureCancelled());
    }, options);
    signal.addEventListener("abort", () => observer.disconnect(), { once: true });
    observer.observe(video);
  });
}

const capturing = new WeakSet<HTMLElement>();

async function cropVisibleTabForVideo(
  video: HTMLVideoElement,
  captureVisibleTab: () => Promise<string>,
  maxEdge: number,
  host: HTMLElement
): Promise<CapturedVideoFrame> {
  const doc = video.ownerDocument;
  const rect = video.getBoundingClientRect();
  const src = video.currentSrc;
  const srcObject = video.srcObject;
  const viewportWidth = innerWidth;
  const viewportHeight = innerHeight;
  const checkSource = () => {
    const current = video.getBoundingClientRect();
    if (
      doc.hidden ||
      !host.isConnected ||
      findPrimaryVideo(doc) !== video ||
      video.currentSrc !== src ||
      video.srcObject !== srcObject ||
      video.readyState < 2 ||
      innerWidth !== viewportWidth ||
      innerHeight !== viewportHeight ||
      (window.visualViewport && window.visualViewport.scale !== 1) ||
      rect.left < 0 ||
      rect.top < 0 ||
      rect.right > viewportWidth ||
      rect.bottom > viewportHeight ||
      current.left !== rect.left ||
      current.top !== rect.top ||
      current.width !== rect.width ||
      current.height !== rect.height
    )
      throw captureCancelled();
  };
  if (capturing.has(host)) throw captureCancelled();
  checkSource();
  const controller = new AbortController();
  const { signal } = controller;
  const cancel = () => controller.abort();
  const cancelled = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(captureCancelled()), { once: true });
  });
  const wait = <T>(task: Promise<T>) => Promise.race([task, cancelled]);
  const verify = async () => {
    await wait(checkVisibility(video, signal));
    checkSource();
    if (getComputedStyle(host).opacity !== "0") throw captureCancelled();
  };
  const timer = setTimeout(cancel, 4000);
  doc.addEventListener("visibilitychange", cancel, { signal });
  window.addEventListener("pagehide", cancel, { signal });
  window.addEventListener("resize", cancel, { signal });
  window.addEventListener("scroll", cancel, { signal, capture: true });
  video.addEventListener("emptied", cancel, { signal });
  video.addEventListener("loadstart", cancel, { signal });
  const opacity = host.style.opacity;
  const priority = host.style.getPropertyPriority("opacity");
  capturing.add(host);
  try {
    // 保持笔记 iframe 挂载与焦点，等浏览器完成隐藏后的绘制再请求截屏。
    host.style.setProperty("opacity", "0", "important");
    await wait(new Promise<number>(resolve => requestAnimationFrame(resolve)));
    await verify();
    const seconds = video.currentTime;
    const img = new Image();
    img.src = await wait(captureVisibleTab()).catch(() => {
      throw captureCancelled();
    });
    await wait(
      img.decode().catch(() => {
        throw captureFailure();
      })
    );
    await verify();
    return cropScreenshot(img, rect, seconds, maxEdge);
  } finally {
    clearTimeout(timer);
    cancel();
    host.style.setProperty("opacity", opacity, priority);
    capturing.delete(host);
  }
}

function cropScreenshot(
  img: HTMLImageElement,
  rect: DOMRect,
  seconds: number,
  maxEdge: number
): CapturedVideoFrame {
  const scaleX = img.naturalWidth / innerWidth;
  const scaleY = img.naturalHeight / innerHeight;
  const sx = Math.ceil(rect.left * scaleX);
  const sy = Math.ceil(rect.top * scaleY);
  const sw = Math.floor(rect.right * scaleX) - sx;
  const sh = Math.floor(rect.bottom * scaleY) - sy;
  if (sw <= 0 || sh <= 0) throw captureFailure();
  const { width, height } = fitDimensions(sw, sh, maxEdge);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw captureFailure();
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, width, height);
  const dataUrl = canvas.toDataURL("image/jpeg", JPEG_QUALITY);
  return {
    dataUrl,
    mimeType: "image/jpeg",
    bytes: base64Bytes(dataUrl),
    width,
    height,
    currentTime: Number.isFinite(seconds) ? Math.max(0, seconds) : 0,
  };
}

/** 截取当前主视频播放器的当前帧 */
export async function capturePrimaryVideoFrame(
  doc: Document,
  captureVisibleTab: () => Promise<string>,
  maxEdge = MAX_EDGE,
  host: HTMLElement
): Promise<CapturedVideoFrame> {
  const video = findPrimaryVideo(doc);
  if (!video || video.readyState < 2 || doc.hidden) throw captureFailure();
  const direct = drawVideoToCanvas(video, maxEdge);
  if (direct) return direct;
  return cropVisibleTabForVideo(video, captureVisibleTab, maxEdge, host);
}
