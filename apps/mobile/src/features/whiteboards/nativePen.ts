import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import type { PenSurface } from "@tau/whiteboard/collaboration";
import { base64ToBytes } from "@tau/collaboration";

type Contact =
  | (Parameters<PenSurface["finger"]>[0] & { kind: "finger"; epoch: number })
  | { kind: "begin" | "cancel"; epoch: number; id: number }
  | { kind: "stroke"; epoch: number; id: number; rawBytes: string };

function points(event: Extract<Contact, { kind: "stroke" }>) {
  // 两端统一传输原始 Float32 点列，避免在原生界面线程逐点序列化。
  const typed = Uint8Array as Uint8ArrayConstructor & { fromBase64?: (s: string) => Uint8Array };
  const bytes = typed.fromBase64?.(event.rawBytes) ?? base64ToBytes(event.rawBytes);
  if (!bytes.byteLength || bytes.byteLength % 16) throw new Error("笔迹长度无效");
  const rows = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  if (!rows.every(Number.isFinite)) throw new Error("笔迹采样无效");
  return rows;
}

const coverSelector = ".chrome-bar,.ink-notice,.selection-attr-bar";
function controls(element: HTMLElement) {
  const canvas = element.parentElement?.querySelectorAll<HTMLElement>(coverSelector);
  // 页签和导航在手写层之外，只取当前白板上可命中的胶囊，保留中间的书写空隙。
  const host = element
    .closest(".mobile-whiteboard")
    ?.querySelectorAll<HTMLElement>(".wb-float-pill");
  return [...(canvas ?? []), ...(host ?? [])];
}

function layout(surface: PenSurface) {
  const { element, zoom, brush, rgb, alpha, refine, checkShortLine } = surface;
  const box = element.getBoundingClientRect();
  if (!box.width || !box.height || !element.isConnected || document.hidden) return;
  const occlusion = controls(element).flatMap(control => {
    const r = control.getBoundingClientRect();
    if (!r.width || !r.height) return [];
    return [
      (r.left - box.left) / box.width,
      (r.top - box.top) / box.height,
      r.width / box.width,
      r.height / box.height,
    ];
  });
  return {
    x: box.left / innerWidth,
    y: box.top / innerHeight,
    width: box.width / innerWidth,
    height: box.height / innerHeight,
    units: box.width / zoom,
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
    enabled: true,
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
  if (event.kind === "finger") {
    if (
      surface &&
      (surface === owner || surface.element === owner?.element || event.phase === "cancel")
    )
      surface.finger(event);
    return;
  }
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
  let layoutEpoch: number | undefined;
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
    layoutEpoch = id;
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
    if (surface !== owner || (layoutEpoch !== undefined && layoutEpoch !== epoch)) return;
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
      const root = surface.element.parentElement;
      const watch = () => {
        observer.disconnect();
        observer.observe(surface.element);
        for (const item of controls(surface.element)) observer.observe(item);
      };
      watch();
      const overlays = new MutationObserver(records => {
        if (
          records.some(row =>
            [...row.addedNodes, ...row.removedNodes].some(
              node =>
                node instanceof HTMLElement &&
                (node.matches(coverSelector + ",.wb-float-pill") ||
                  node.querySelector(coverSelector + ",.wb-float-pill"))
            )
          )
        ) {
          watch();
          sync();
        }
      });
      if (root) overlays.observe(root, { childList: true, subtree: true });
      const screen = surface.element.closest(".mobile-whiteboard");
      const paper = surface.element.closest(".board-paper");
      // 不观察整棵画布树，平移和逐笔预览不应触发手写通道重配。
      if (screen) overlays.observe(screen, { childList: true });
      if (paper) overlays.observe(paper, { childList: true });
      root?.addEventListener("transitionend", sync);
      document.addEventListener("visibilitychange", sync);
      window.addEventListener("resize", sync);
      sync();
      return () => {
        overlays.disconnect();
        root?.removeEventListener("transitionend", sync);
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
      return !!writing && writing.element === mounted?.element;
    },
  };
}
