import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import type { PenSurface } from "@tau/whiteboard/collaboration";
import { base64ToBytes } from "@tau/collaboration";

type Contact = {
  kind: "begin" | "cancel" | "stroke";
  epoch: number;
  id: number;
  raw?: number[];
  samples?: string;
};

function points(event: Contact) {
  // Android 将原始点和滤波点按两组小端 Float32 打包。最终笔迹只取原始输入。
  const bytes = event.samples ? base64ToBytes(event.samples) : undefined;
  if (bytes && bytes.byteLength % 32) throw new Error("笔迹长度无效");
  const rows = bytes
    ? new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 8)
    : Float32Array.from(event.raw ?? []);
  if (!rows.length || rows.length % 4 || !rows.every(Number.isFinite))
    throw new Error("笔迹采样无效");
  return rows;
}

function layout(surface: PenSurface) {
  const { element, zoom, brush, rgb, alpha, refine, checkShortLine } = surface;
  const box = element.getBoundingClientRect();
  if (!box.width || !box.height || !element.isConnected || document.hidden) return;
  const controls = Array.from(
    element.parentElement?.querySelectorAll<HTMLElement>(".chrome-bar") ?? []
  )
    .map(el => el.getBoundingClientRect())
    .filter(r => r.width && r.height);
  const left = Math.min(...controls.map(r => r.left)),
    top = Math.min(...controls.map(r => r.top));
  const occlusion = controls.length
    ? [
        (left - box.left) / box.width,
        (top - box.top) / box.height,
        (Math.max(...controls.map(r => r.right)) - left) / box.width,
        (Math.max(...controls.map(r => r.bottom)) - top) / box.height,
      ]
    : undefined;
  return {
    x: box.left / innerWidth,
    y: box.top / innerHeight,
    width: box.width / innerWidth,
    height: box.height / innerHeight,
    units: box.width / zoom,
    originX: 0,
    originY: 0,
    cos: 1,
    sin: 0,
    turn: 0,
    occlusion,
    rgb,
    alpha,
    refine,
    checkShortLine,
    mode: brush.mode,
    curve: brush.curve ?? 1,
    size: brush.width,
    response: brush.response,
    beta: brush.beta,
    passFingers: true,
    penOnly: true,
    enabled: true,
    erasing: false,
    pdfPage: false,
    viewPreview: false,
    pagePreview: false,
    tiledPreview: false,
    directPreview: false,
    releaseGeometry: false,
  };
}

type Frame = NonNullable<ReturnType<typeof layout>>;
const update = (payload: object) => invoke<void>("board_pen_update", { payload });

// 每个 WebView 只有一条原生通道。换页或切换工具仍按落笔时的画布、笔型和比例结算。
const channel = new Channel<Contact>();
const surfaces = new Map<number, PenSurface>();
let connected: Promise<void> | undefined;
let epoch = 0;
let latest: Frame | undefined;
let owner: PenSurface | undefined;
let writing: PenSurface | undefined;
let previous = 0;
channel.onmessage = event => {
  const surface = surfaces.get(event.epoch);
  if (event.kind === "begin") {
    writing = surface;
    surface?.contact(true);
    return;
  }
  if (writing === surface) {
    surface?.contact(false);
    writing = undefined;
  }
  if (event.kind !== "stroke") return;
  let accepted = false;
  try {
    if (surface && event.id > previous) {
      previous = event.id;
      accepted = surface.commit(points(event));
    }
  } finally {
    const done = () =>
      void update({ action: "ack", id: event.id, accepted }).catch(() => undefined);
    if (document.hidden || !accepted) done();
    else requestAnimationFrame(() => requestAnimationFrame(done));
  }
};

async function show(surface?: PenSurface) {
  if (!isTauri()) return;
  try {
    if (!connected && !surface) return;
    connected ??= invoke<{ epoch: number }>("board_pen_connect", { onEvent: channel }).then(
      reply => {
        epoch = reply.epoch;
      }
    );
    await connected;
    if (owner !== surface) return;
    const frame = surface && layout(surface);
    if (!frame && !latest) return;
    if (
      frame &&
      latest &&
      surface === surfaces.get(epoch) &&
      JSON.stringify(frame) === JSON.stringify(latest)
    )
      return;
    const id = ++epoch;
    if (frame && surface) {
      latest = frame;
      surfaces.set(id, surface);
    }
    await update({
      action: "layout",
      layout: { ...(frame ?? latest), enabled: !!frame, epoch: id },
    });
    // 保留正在结算的旧帧，避免通道晚于布局回执时丢掉抬笔。
    for (const key of surfaces.keys())
      if (key < id - 8 && surfaces.get(key) !== writing) surfaces.delete(key);
    setTimeout(() => {
      for (const [key, target] of surfaces) {
        if (key <= id && target !== owner && target !== writing) surfaces.delete(key);
      }
    }, 1000);
    if (!owner && id === epoch && !writing) latest = undefined;
  } catch {
    connected = undefined;
    latest = undefined;
    writing?.contact(false);
    writing = undefined;
    // 未装载原生插件的宿主继续使用现有指针输入。
  }
}

export function createBoardPen() {
  let mounted: PenSurface | undefined;
  let enabled = true;
  const sync = () => {
    if (!mounted) return;
    if (enabled && !document.hidden) {
      owner = mounted;
      void show(owner);
    } else if (owner === mounted) {
      owner = undefined;
      void show();
    }
  };
  return {
    attach(surface: PenSurface) {
      mounted = surface;
      const observer = new ResizeObserver(sync);
      observer.observe(surface.element);
      document.addEventListener("visibilitychange", sync);
      window.addEventListener("resize", sync);
      sync();
      return () => {
        observer.disconnect();
        window.removeEventListener("resize", sync);
        document.removeEventListener("visibilitychange", sync);
        if (owner === surface) {
          owner = undefined;
          void show();
        }
        if (mounted === surface) mounted = undefined;
      };
    },
    enable(value: boolean) {
      if (enabled === value) return;
      enabled = value;
      sync();
    },
    get busy() {
      return !!writing && writing === mounted;
    },
  };
}
