import { createLaserTrail } from "@tau/ink/laser";
import { activePen, pageColor } from "./tools";
import type { Contact } from "./drawing";
import { isDrawing, nativeBrush, type PdfTools } from "./engine";
import { freezePage, type AttachPdfPen, type InkSurface, type PdfFinger } from "./surface";

type Point = { x: number; y: number };
export interface Navigation {
  panBy(dx: number, dy: number): void;
  stopMotion?(): void;
  onCameraChanged?(refresh: () => void, options: { signal: AbortSignal }): () => void;
  onViewportChanged?(refresh: () => void, options: { signal: AbortSignal }): () => void;
  getZoomLevel(): number;
  zoomTo(zoom: number, options?: { around?: Point }): void;
}

interface Gesture {
  id: number;
  touch: boolean;
  drawing: boolean;
  start: number;
  page: ReturnType<typeof freezePage>;
  contact: Contact;
  release: () => void;
}

function pair(points: Map<number, Point>) {
  const [a, b] = points.values();
  if (!a || !b) return;
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, distance: Math.hypot(a.x - b.x, a.y - b.y) };
}

export function bindInput(
  element: HTMLElement,
  surface: InkSurface,
  tools: PdfTools,
  stage: Navigation,
  onError: () => void,
  native?: AttachPdfPen,
  night = false,
  pointing = false
) {
  const laser = pointing ? createLaserTrail(element) : undefined;
  const abort = new AbortController();
  const { signal } = abort;
  let active: Gesture | undefined;
  let nativeActive = false;
  let releaseNativeContact: (() => void) | undefined;
  const fingers = new Map<number, Point>();
  const { tool } = tools;
  const hit = (x: number, y: number) => {
    for (const frame of surface.pages.values()) {
      const page = freezePage(frame);
      if (page.contains(x, y)) return page;
    }
  };
  function finish(commit: boolean, interrupted = false) {
    const gesture = active;
    active = undefined;
    if (gesture) {
      try {
        gesture.contact.finish(commit, interrupted);
      } catch {
        onError();
      } finally {
        gesture.release();
      }
    }
  }
  function begin(
    id: number,
    x: number,
    y: number,
    time: number,
    kind: string,
    pressure: number,
    eraser = false
  ) {
    if (nativeActive) return;
    if (active) {
      if (!active.touch || kind !== "pen") return;
      finish(false);
    }
    stage.stopMotion?.();
    const page = hit(x, y);
    if (!page) return;
    if (laser) {
      element.focus({ preventScroll: true });
      laser.start(id, x, y);
      return;
    }
    for (const { drawing } of surface.pages.values()) {
      if (drawing !== page.drawing) drawing.clearSelection();
    }
    const at = page.point(x, y);
    const contact = page.drawing.begin(
      eraser ? { ...tools, tool: "erase" } : tools,
      at,
      kind === "pen"
    );
    if (!contact) return;
    element.focus({ preventScroll: true });
    active = {
      id,
      touch: kind === "touch",
      drawing: !eraser && isDrawing(tool),
      start: time,
      page,
      contact,
      release: surface.session.startContact(),
    };
    contact.append(...at, pressure, 0);
  }
  function sample(id: number, x: number, y: number, time: number, pressure: number) {
    if (active?.id !== id) return;
    const { page, start, contact } = active;
    contact.append(...page.point(x, y), pressure, Math.max(0, time - start));
  }

  function finger({ id, phase, x, y, diameter, time }: PdfFinger) {
    if (nativeActive || (active && !active.touch)) return;
    if (laser?.pointer !== undefined && !fingers.has(laser.pointer)) return;
    if (phase === "cancel" || diameter > 80) {
      laser?.end(id, true);
      if (id === active?.id) finish(false);
      fingers.delete(id);
      return;
    }
    if (phase === "down") {
      if (fingers.size >= 2) return;
      fingers.set(id, { x, y });
      if (fingers.size === 2) {
        laser?.clear();
        finish(false);
      } else if (tools.finger) begin(id, x, y, time, "touch", -1);
      return;
    }
    const previous = fingers.get(id);
    if (!previous) return;
    const before = pair(fingers);
    fingers.set(id, { x, y });
    const after = pair(fingers);
    if (laser?.pointer === id) {
      laser.append(id, x, y);
      if (phase === "up") laser.end(id);
    } else if (active?.id === id) sample(id, x, y, time, -1);
    else if (before && after) {
      const rect = element.getBoundingClientRect();
      if (before.distance > 4 && after.distance > 4 && before.distance !== after.distance)
        stage.zoomTo((stage.getZoomLevel() * after.distance) / before.distance, {
          around: { x: before.x - rect.left, y: before.y - rect.top },
        });
      if (before.x !== after.x || before.y !== after.y)
        stage.panBy(after.x - before.x, after.y - before.y);
    } else if (previous.x !== x || previous.y !== y) stage.panBy(x - previous.x, y - previous.y);
    if (phase === "up") {
      if (active?.id === id) finish(true);
      fingers.delete(id);
    }
  }

  function pointer(event: PointerEvent) {
    event.stopPropagation();
    const {
      pointerId: id,
      pointerType: kind,
      clientX: x,
      clientY: y,
      timeStamp: time,
      pressure,
    } = event;
    const down = event.type === "pointerdown";
    const up = event.type === "pointerup";
    const cancel = event.type === "pointercancel" || event.type === "lostpointercapture";
    if (down) {
      if (kind === "mouse" && event.button !== 0) return;
      if (event.cancelable) event.preventDefault();
      try {
        element.setPointerCapture(id);
      } catch {
        /* 已释放的短触点仍按收到的事件结算。 */
      }
    }
    if (kind === "touch") {
      finger({
        id,
        phase: down ? "down" : up ? "up" : cancel ? "cancel" : "move",
        x,
        y,
        time,
        diameter: Math.max(event.width, event.height),
      });
      return;
    }
    if (cancel) {
      laser?.end(id, true);
      if (active?.id === id) finish(event.type === "lostpointercapture" && active.drawing, true);
    } else if (down) {
      fingers.clear();
      begin(
        id,
        x,
        y,
        time,
        kind,
        pressure,
        kind === "pen" && (event.button === 5 || !!(event.buttons & 32))
      );
    } else if (laser) {
      laser.append(id, x, y);
      if (up) laser.end(id);
    } else if (active?.id === id) {
      // 窗口失焦前可能先收到无按键的悬停。抬键位置仍是短笔的有效末点。
      let last: PointerEvent | undefined;
      for (const item of event.getCoalescedEvents?.() ?? []) {
        if (kind === "mouse" && !(item.buttons & 1)) continue;
        sample(id, item.clientX, item.clientY, item.timeStamp, item.pressure);
        last = item;
      }
      if (kind === "mouse" && !up && !(event.buttons & 1)) return;
      if (!last || last.clientX !== x || last.clientY !== y || last.pressure !== pressure)
        sample(id, x, y, time, pressure);
      if (up) finish(true);
    } else if (!active && (tools.tool === "erase" || tools.tool === "whole")) {
      const page = hit(x, y);
      for (const { drawing } of surface.pages.values()) {
        if (page?.drawing === drawing) drawing.cursor(...page.point(x, y), tools.diameter);
        else drawing.hideCursor();
      }
    }
  }

  for (const name of [
    "pointerdown",
    "pointermove",
    "pointerup",
    "pointercancel",
    "lostpointercapture",
  ] as const)
    element.addEventListener(
      name,
      event => {
        try {
          pointer(event);
        } catch {
          finish(false);
          onError();
        }
      },
      { signal }
    );
  element.addEventListener(
    "pointerleave",
    () => {
      if (!active) surface.pages.forEach(({ drawing }) => drawing.hideCursor());
    },
    { signal }
  );
  for (const name of ["contextmenu", "click", "dblclick", "dragstart"] as const)
    element.addEventListener(
      name,
      event => {
        event.preventDefault();
        event.stopPropagation();
      },
      { signal }
    );
  element.addEventListener(
    "wheel",
    event => {
      if (!active && !nativeActive) return;
      event.stopPropagation();
      event.preventDefault();
    },
    { signal, passive: false }
  );
  // 用户切走或收起笔盒时保留已经采到的真实笔点；双指抢占和明确取消不落笔。
  const interrupt = () => {
    finish(active?.drawing === true, true);
    fingers.clear();
  };
  if (laser) {
    stage.onCameraChanged?.(laser.clear, { signal });
    stage.onViewportChanged?.(laser.clear, { signal });
    surface.layout.add(laser.clear);
  }
  const stopFlushing = surface.session.registerInputFlush(interrupt);
  window.addEventListener("blur", interrupt, { signal });
  window.addEventListener("pagehide", interrupt, { signal });
  const visibility = () => {
    if (document.hidden) interrupt();
    if (native && isDrawing(tool)) schedule();
  };
  document.addEventListener("visibilitychange", visibility, { signal });
  let release: (() => void) | undefined,
    frame = 0;
  const sync = () => {
    frame = 0;
    if (!native || !isDrawing(tool)) return;
    const previous = release;
    const pages = document.hidden ? [] : surface.nativePages(tools);
    release = pages.length
      ? native({
          element,
          pages,
          holdToShape: tools.holdToShape && tool !== "high",
          refreshPages: schedule,
          ...nativeBrush(tool, {
            ...activePen(tools, tool),
            color: pageColor(activePen(tools, tool).color, night),
          }),
          contact(active) {
            releaseNativeContact?.();
            releaseNativeContact = active ? surface.session.startContact() : undefined;
            if (active) {
              stage.stopMotion?.();
              finish(false);
              fingers.clear();
              if (element.isConnected) element.focus({ preventScroll: true });
            }
            nativeActive = active;
          },
          finger,
          error: onError,
        })
      : undefined;
    previous?.();
  };
  function schedule() {
    if (!frame) frame = requestAnimationFrame(sync);
  }
  if (native && isDrawing(tool)) {
    surface.layout.add(schedule);
    stage.onCameraChanged?.(schedule, { signal });
    stage.onViewportChanged?.(schedule, { signal });
    window.addEventListener("resize", schedule, { signal });
    schedule();
  }
  return () => {
    abort.abort();
    if (laser) {
      surface.layout.delete(laser.clear);
      laser.dispose();
    }
    interrupt();
    stopFlushing();
    release?.();
    surface.layout.delete(schedule);
    cancelAnimationFrame(frame);
    for (const { drawing } of surface.pages.values()) {
      drawing.hideCursor();
      drawing.clearSelection();
    }
  };
}
