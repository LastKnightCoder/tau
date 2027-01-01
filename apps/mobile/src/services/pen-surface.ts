import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import type { PenSurface } from "@tau/whiteboard/collaboration";
import { base64ToBytes } from "@tau/collaboration";

export interface MobilePenSurface extends PenSurface {
  /** 视口内每页的 x、y、宽、高比例及该页缩放下的视口宽度。只有 PDF 设置。 */
  regions?: number[];
  pageIds?: string[];
  controls(): HTMLElement[];
  refreshPages?(): void;
  contact(active: boolean, region?: number): void;
  error?(): void;
}

type Contact =
  | (Parameters<PenSurface["finger"]>[0] & { kind: "finger"; epoch: number })
  | { kind: "begin" | "cancel" | "error"; epoch: number; id: number; region?: number }
  | { kind: "stroke"; epoch: number; id: number; rawBytes: string; fitted?: boolean };

function points(event: Extract<Contact, { kind: "stroke" }>) {
  // 两端统一传输原始 Float32 点列，避免在原生界面线程逐点序列化。
  const typed = Uint8Array as Uint8ArrayConstructor & { fromBase64?: (s: string) => Uint8Array };
  const bytes = typed.fromBase64?.(event.rawBytes) ?? base64ToBytes(event.rawBytes);
  if (!bytes.byteLength || bytes.byteLength % 16) throw new Error("笔迹长度无效");
  const rows = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  if (!rows.every(Number.isFinite)) throw new Error("笔迹采样无效");
  return rows;
}

function layout(surface: MobilePenSurface) {
  const { element, zoom, brush, rgb, alpha, refine, checkShortLine } = surface;
  const box = element.getBoundingClientRect();
  const { innerWidth: viewportWidth, innerHeight: viewportHeight } = window;
  if (
    !box.width ||
    !box.height ||
    !viewportWidth ||
    !viewportHeight ||
    !element.isConnected ||
    document.hidden
  )
    return;
  const occlusion = surface.controls().flatMap(control => {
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
    viewportWidth,
    viewportHeight,
    x: box.left / viewportWidth,
    y: box.top / viewportHeight,
    width: box.width / viewportWidth,
    height: box.height / viewportHeight,
    units: box.width / zoom,
    occlusion,
    regions: surface.regions,
    pageIds: surface.pageIds,
    rgb,
    alpha,
    refine,
    checkShortLine,
    holdToShape: surface.holdToShape,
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

// 单个 WebView 只有一个原生笔层。抬笔按落笔时的视图和页归属结算。
const surfaces = new Map<number, MobilePenSurface>();
let connected: Promise<void> | undefined;
let epoch = 0;
let latest: Frame | undefined;
let owner: MobilePenSurface | undefined;
let writing: { surface: MobilePenSurface; epoch: number; id: number } | undefined;
let previous = 0;

function releaseContact() {
  const active = writing;
  writing = undefined;
  active?.surface.contact(false);
}

function receive(event: Contact) {
  const surface = surfaces.get(event.epoch);
  let accepted = false;
  try {
    if (event.kind === "finger") {
      if (surface && (surface.element === owner?.element || event.phase === "cancel"))
        surface.finger(event);
    } else if (event.kind === "begin") {
      // 工具切换先于原生停用回执。退役表面只能结算已经接手的笔。
      if (!surface || owner?.element !== surface.element || event.id <= (writing?.id ?? previous))
        return;
      // 同一阅读器的旧帧仍能解释原页坐标，前提是该页没有随换页或换书退役。
      if (surface.pageIds || owner.pageIds) {
        const page = surface.pageIds?.[event.region ?? -1];
        if (!page || !owner.pageIds?.includes(page)) return;
      }
      releaseContact();
      writing = { surface, epoch: event.epoch, id: event.id };
      surface.contact(true, event.region);
    } else if (event.kind === "error") {
      surface?.error?.();
    } else if (surface && writing?.epoch === event.epoch && writing.id === event.id) {
      try {
        if (event.kind === "stroke" && event.id > previous) {
          previous = event.id;
          accepted = surface.commit(points(event), event.fitted === true);
        }
      } finally {
        releaseContact();
      }
    }
  } catch {
    releaseContact();
    surface?.error?.();
  } finally {
    if (event.kind === "stroke") {
      const done = () =>
        void update({ action: "ack", id: event.id, accepted }).catch(() => undefined);
      if (document.hidden || !accepted) done();
      else requestAnimationFrame(() => requestAnimationFrame(done));
    }
  }
}

async function show(surface?: MobilePenSurface) {
  if (!isTauri()) return;
  let layoutEpoch: number | undefined;
  try {
    if (!connected && !surface) return;
    connected ??= invoke<{ epoch: number }>("board_pen_connect", {
      onEvent: new Channel<Contact>(receive),
    }).then(reply => {
      epoch = reply.epoch;
      previous = 0;
    });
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
      if (key < id - 32 && key !== writing?.epoch) surfaces.delete(key);
    setTimeout(() => {
      for (const [key, target] of surfaces) {
        if (key <= id && target !== owner && key !== writing?.epoch) surfaces.delete(key);
      }
    }, 1000);
    if (!owner && id === epoch && !writing) latest = undefined;
  } catch {
    if (surface !== owner || (layoutEpoch !== undefined && layoutEpoch !== epoch)) return;
    connected = undefined;
    latest = undefined;
    releaseContact();
    // 未装载原生插件的宿主继续使用现有指针输入。
  }
}

export function presentPen(surface: MobilePenSurface) {
  owner = surface;
  void show(surface);
  return () => {
    if (owner === surface) {
      owner = undefined;
      void show();
    }
  };
}

// 栈转场只改变祖先的平移量，ResizeObserver 不会重新报告位置。
export function refreshPenAfterTransition() {
  const surface = owner;
  if (!surface) return;
  if (surface.refreshPages) surface.refreshPages();
  else
    requestAnimationFrame(() => {
      if (owner === surface) void show(surface);
    });
}

export function penBusy(element?: HTMLElement) {
  return !!writing && writing.surface.element === element;
}
