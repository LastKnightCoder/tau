import { memo, useLayoutEffect, useRef, useState } from "react";
import { type StoreApi, useStore } from "zustand";
import { svgScale, type InkCut } from "@tau/ink";
import useTheme from "../hooks/useTheme";
import { useActiveTool } from "../hooks/useActiveTool";
import { HANDWRITE_TOOL_ID } from "../constants/tools";
import type { ViewPort } from "../types";
import type { HandwriteElement, HandwriteSurface } from "../plugins/HandwritePlugin";
import type { InkModel } from "./model";
import { colorOf } from "./preferences";
import type { CutPreview } from "./input";
import type { Edit, Job, Result, Stamp } from "./sheet.worker";

interface SheetProps {
  elements: HandwriteElement[];
  viewport: ViewPort;
  model: InkModel;
  surface: HandwriteSurface;
  preview: StoreApi<CutPreview>;
  erasing: StoreApi<boolean>;
}

// 长白板平移时可见区首笔不断变化。以原笔身份复用交叠部分，不能按窗口下标重新分组。
const Stroke = memo(function Stroke({
  element,
  surface,
  dark,
}: {
  element: HandwriteElement;
  surface: HandwriteSurface;
  dark: boolean;
}) {
  return <g data-whiteboard-element-id={element.id}>{surface.render(element, dark)}</g>;
});

// Path2D 不能跨线程传输，也不应触发切口的惰性 shape getter。
function encode({ points, radius, transform }: InkCut) {
  return { points, radius, transform };
}

function connect(
  canvas: HTMLCanvasElement,
  viewport: ViewPort,
  model: InkModel,
  dark: boolean,
  ready: (on: boolean) => void
) {
  const offscreen = canvas.transferControlToOffscreen();
  const worker = new Worker(new URL("./sheet.worker.ts", import.meta.url), { type: "module" });
  const zx = canvas.width / viewport.width,
    zy = canvas.height / viewport.height;
  let seen = new Map<string, HandwriteElement>();
  let version = 0,
    closed = false,
    resetFrame = 0;
  let previous: CutPreview = null,
    queued: CutPreview = null;
  let busy = false,
    started = 0;

  function close() {
    closed = true;
    worker.terminate();
    cancelAnimationFrame(resetFrame);
  }
  function fail() {
    if (closed) return;
    close();
    ready(false);
  }
  function send(message: Job, transfer: Transferable[] = []) {
    if (closed) return;
    try {
      worker.postMessage(message, transfer);
    } catch {
      fail();
    }
  }
  worker.onerror = fail;
  worker.onmessageerror = fail;
  worker.onmessage = ({ data }: MessageEvent<Result>) => {
    if (closed) return;
    if ("lost" in data) fail();
    else if ("version" in data) {
      if (data.version === version) ready(true);
    } else {
      busy = false;
      pump();
    }
  };
  send({ type: "start", canvas: offscreen }, [offscreen]);

  // 一次只传一帧。后续输入保留累计切口，与上次真正发出的状态求差，不丢中间扫过的笔。
  function pump() {
    if (busy || !queued || closed) return;
    const cuts = queued;
    queued = null;
    const edits: Edit[] = [];
    for (const [id, next] of cuts) {
      const old = previous?.get(id);
      if (next === old) continue;
      const extending =
        next !== "whole" &&
        old &&
        old !== "whole" &&
        old.length === 1 &&
        next.length === 1 &&
        old[0].points[0] === next[0].points[0];
      if (extending) {
        const from = old[0].points.length;
        const delta = encode(next[0]);
        delta.points = delta.points.slice(from);
        edits.push({ id, extra: [delta], from });
      } else edits.push({ id, extra: next === "whole" ? next : next.map(encode), from: 0 });
    }
    previous = cuts;
    if (edits.length) {
      busy = true;
      send({ type: "paint", edits, started });
    }
  }

  function scene(elements: HandwriteElement[]) {
    if (closed) return;
    const changes: Stamp[] = [];
    const next = new Map<string, HandwriteElement>();
    for (const element of elements) {
      const { id } = element;
      next.set(id, element);
      const prior = seen.get(id);
      if (prior === element) continue;
      const view = model.placed(element);
      if (!view) return fail();
      const { shape, opacity, color } = view;
      const x = (element.x - viewport.minX) * zx,
        y = (element.y - viewport.minY) * zy;
      const sx = zx * view.sx,
        sy = zy * view.sy;
      const path = shape.pathAt(1);
      const old = prior && model.placed(prior)?.shape;
      changes.push({
        id,
        path: old && old.stroke.kind === shape.stroke.kind && old.pathAt(1) === path ? null : path,
        scale: shape.stroke.kind === "fixed" ? 1 : svgScale,
        opacity,
        color: colorOf(color, dark),
        cuts: shape.stroke.cuts.map(encode),
        x,
        y,
        sx,
        sy,
        w: element.width * zx,
        h: element.height * zy,
        tx: x - shape.left * sx,
        ty: y - shape.top * sy,
      });
    }
    if (
      !changes.length &&
      seen.size === next.size &&
      [...seen.keys()].every((id, index) => elements[index].id === id)
    )
      return;
    cancelAnimationFrame(resetFrame);
    resetFrame = 0;
    seen = next;
    previous = queued = null;
    send({ type: "scene", ids: [...seen.keys()], changes, version: ++version });
  }
  function reset() {
    resetFrame = 0;
    send({ type: "reset" });
  }
  function update(cuts: CutPreview) {
    if (closed) return;
    if (!cuts) {
      // 松手时即将到达的文档投影会直接替换预览。取消或提交失败则在下帧恢复原稿。
      queued = null;
      if (previous) resetFrame = requestAnimationFrame(reset);
      previous = null;
      return;
    }
    if (resetFrame) {
      cancelAnimationFrame(resetFrame);
      reset();
    }
    queued = cuts;
    started = performance.now();
    pump();
  }
  return { close, scene, update };
}

type Session = { key: string; live: ReturnType<typeof connect>; close(): void };

export function InkSheet({ elements, viewport, surface, model, preview, erasing }: SheetProps) {
  const { isDark } = useTheme();
  const active = useStore(erasing);
  const writing = useActiveTool() === HANDWRITE_TOOL_ID;
  const host = useRef<HTMLDivElement>(null);
  const session = useRef<Session | null>(null);
  const [ready, setReady] = useState("");
  const ratio = globalThis.devicePixelRatio || 1;
  const width = Math.round(viewport.width * viewport.zoom * ratio);
  const height = Math.round(viewport.height * viewport.zoom * ratio);
  // 高分屏超出纹理预算时沿用 SVG，不能通过降低采样倍率换取帧率。
  const canUse =
    writing &&
    elements.length >= 256 &&
    typeof OffscreenCanvas !== "undefined" &&
    typeof HTMLCanvasElement.prototype.transferControlToOffscreen === "function" &&
    width > 0 &&
    height > 0 &&
    width * height <= 8_388_608 &&
    Math.max(width, height) <= 4096;
  const view = [viewport.minX, viewport.minY, viewport.width, viewport.height].map(n =>
    n.toFixed(9)
  );
  const key = [width, height, ...view, isDark].join("/");
  useLayoutEffect(
    () => () => {
      session.current?.close();
      session.current = null;
    },
    [model, preview, canUse]
  );
  useLayoutEffect(() => {
    const parent = host.current;
    if (!canUse || !parent) {
      setReady("");
      return;
    }
    const prepare = () => {
      if (session.current?.key !== key) {
        session.current?.close();
        session.current = null;
        setReady("");
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        canvas.style.cssText = "display:block;width:100%;height:100%";
        parent.append(canvas);
        try {
          const live = connect(canvas, viewport, model, isDark, on => setReady(on ? key : ""));
          const off = preview.subscribe(live.update);
          session.current = {
            key,
            live,
            close: () => {
              live.close();
              off();
              canvas.remove();
            },
          };
        } catch {
          canvas.remove();
          return;
        }
      }
      const { live } = session.current;
      live.scene(elements);
      live.update(preview.getState());
    };
    if (session.current?.key === key || (active && !session.current)) prepare();
    else {
      // 连续缩放过程中仍使用矢量路径，只为静止的视口准备一张原分辨率画布。
      const timer = setTimeout(prepare, 100);
      return () => clearTimeout(timer);
    }
  }, [elements, active, preview, canUse, viewport, isDark, width, height, key, model]);
  const show = ready === key && active && canUse;
  return (
    <>
      {!show &&
        elements.map(element => (
          <Stroke key={element.id} element={element} surface={surface} dark={isDark} />
        ))}
      {canUse && (
        <foreignObject
          pointerEvents="none"
          visibility={show ? "visible" : "hidden"}
          x={viewport.minX}
          y={viewport.minY}
          width={viewport.width}
          height={viewport.height}
        >
          <div
            data-ink-raster={show ? elements.length : undefined}
            ref={host}
            style={{ width: "100%", height: "100%" }}
          />
        </foreignObject>
      )}
    </>
  );
}
