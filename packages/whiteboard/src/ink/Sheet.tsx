import { memo, useMemo, useLayoutEffect, useRef, useState } from "react";
import { type StoreApi, useStore } from "zustand";
import { svgScale, type InkCut } from "@tau/ink";
import useTheme from "../hooks/useTheme";
import { useActiveTool } from "../hooks/useActiveTool";
import { HANDWRITE_TOOL_ID } from "../constants/tools";
import type { BoardElement, ViewPort } from "../types";
import { renderStroke, unavailableInk } from "./Painted";
import type { HandwriteElement } from "../plugins/HandwritePlugin";
import type { InlineBatch, InkModel, StrokeView } from "./model";
import { colorOf } from "./preferences";
import type { CutPreview } from "./input";
import type { Edit, Job, Result, Stamp } from "./sheet.worker";

interface SheetProps {
  batch?: InlineBatch;
  elements: HandwriteElement[];
  viewport: ViewPort;
  model: InkModel;
  preview: StoreApi<CutPreview>;
  erasing: StoreApi<boolean>;
}

type VectorCache = WeakMap<
  StrokeView,
  { element: HandwriteElement; dark: boolean; cuts?: InkCut[]; svg: React.ReactElement }
>;
const groupSize = 64;

// 整个可见层只订阅一次。按顺序分组让 React 跳过前面未改变的路径，不增加 SVG 层级。
function Vectors({
  elements,
  model,
  dark,
  preview,
}: Pick<SheetProps, "elements" | "model" | "preview"> & { dark: boolean }) {
  const current = useStore(preview);
  const paths = useMemo<VectorCache>(() => new WeakMap(), []);
  const groups = [];
  for (let start = 0; start < elements.length; start += groupSize) {
    groups.push(
      <VectorGroup
        key={start}
        elements={elements.slice(start, start + groupSize)}
        model={model}
        dark={dark}
        current={current}
        paths={paths}
      />
    );
  }
  return groups;
}

type GroupProps = Pick<SheetProps, "elements" | "model"> & {
  current: CutPreview;
  dark: boolean;
  paths: VectorCache;
};

const VectorGroup = memo(
  function VectorGroup({ elements, model, current, dark, paths }: GroupProps) {
    return elements.map(element => {
      const cuts = current?.get(element.id);
      if (cuts === "whole") return null;
      const view = model.placed(element);
      if (!view) return <g key={element.id}>{unavailableInk(element)}</g>;
      const last = paths.get(view);
      if (last?.element === element && last.dark === dark && last.cuts === cuts) return last.svg;
      const svg = strokePath(element, view, dark, cuts);
      paths.set(view, { element, dark, cuts, svg });
      return svg;
    });
  },
  (prev, next) =>
    prev.model === next.model &&
    prev.paths === next.paths &&
    prev.current === next.current &&
    prev.dark === next.dark &&
    prev.elements.length === next.elements.length &&
    prev.elements.every((element, index) => element === next.elements[index])
);

function strokePath(element: HandwriteElement, view: StrokeView, dark: boolean, cuts?: InkCut[]) {
  const { shape, sx, sy, color, opacity } = view;
  let transform = `translate(${element.x} ${element.y})`;
  if (!cuts && !shape.stroke.cuts.length) {
    // 无切口时把同一串变换直接交给矢量路径，避免为每一笔挂载额外的分组。
    if (sx !== 1 || sy !== 1 || shape.left || shape.top)
      transform += ` scale(${sx} ${sy}) translate(${-shape.left} ${-shape.top})`;
    if (shape.stroke.kind !== "fixed") transform += ` scale(${svgScale})`;
    return (
      <path
        key={element.id}
        data-whiteboard-element-id={element.id}
        data-wb-stroke={element.id}
        transform={transform}
        d={shape.pathAt(1)}
        fill={colorOf(color, dark)}
        fillOpacity={opacity}
      />
    );
  }
  return (
    <g
      key={element.id}
      data-whiteboard-element-id={element.id}
      data-wb-stroke={element.id}
      transform={transform}
    >
      {renderStroke(view, dark, cuts)}
    </g>
  );
}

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
  let ordered: readonly HandwriteElement[] = [];
  let confirmed = -1,
    deferred = false,
    version = 0,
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
      if (data.version === version) {
        confirmed = version;
        if (!deferred) ready(true);
      }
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

  function defer(elements: HandwriteElement[]) {
    if (closed || deferred) return;
    if (ordered.length === elements.length && ordered.every((el, i) => el === elements[i])) return;
    // 底图落后时立即撤销就绪状态，避免切换工具的同一帧卸载并重建整层矢量笔迹。
    deferred = true;
    ready(false);
  }
  function scene(elements: HandwriteElement[]) {
    if (closed) return;
    // 只在整个已绘前缀按身份和层序不变时发送新增笔。视口重置、删改和乱序合并都重核场景。
    const base = ordered.length;
    const tail =
      base > 0 && elements.length >= base && ordered.every((el, i) => el === elements[i]);
    const resume = deferred;
    deferred = false;
    if (tail && base === elements.length) {
      if (resume && confirmed === version) ready(true);
      return;
    }
    const changes: Stamp[] = [];
    const next = tail ? seen : new Map<string, HandwriteElement>();
    for (let i = tail ? base : 0; i < elements.length; i++) {
      const element = elements[i];
      const { id } = element;
      const prior = seen.get(id);
      if (tail && prior) return fail();
      next.set(id, element);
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
    // 保留下来的笔顺序不变时，只需传删去的 ID 与发生变化的笔迹。
    let removed: string[] | undefined;
    if (!tail && base >= elements.length) {
      const missing: string[] = [];
      let index = 0;
      for (const old of ordered) {
        if (old.id === elements[index]?.id) index++;
        else missing.push(old.id);
      }
      if (index === elements.length) removed = missing;
    }
    ordered = elements;
    cancelAnimationFrame(resetFrame);
    resetFrame = 0;
    seen = next;
    previous = queued = null;
    version++;
    if (tail) send({ type: "append", base, changes, version });
    else if (removed) send({ type: "patch", base, removed, changes, version });
    else send({ type: "scene", ids: [...seen.keys()], changes, version });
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
  return { close, defer, scene, update };
}

type Session = { key: string; live: ReturnType<typeof connect>; close(): void };

export function InkSheet({ elements, viewport, model, preview, erasing, batch }: SheetProps) {
  // 离开密集区域后，进度记录不能继续持有旧视口的元素和原始快照。
  const [progress, setProgress] = useState<WeakMap<InlineBatch, ReadonlySet<BoardElement>>>();
  const waiting = batch && (progress?.get(batch) ?? batch.pending);
  const building = !!waiting?.size;
  useLayoutEffect(() => {
    if (!building) return;
    model.building.setState(true);
    return () => model.building.setState(false);
  }, [building, model]);
  useLayoutEffect(() => {
    if (batch)
      return model.startInline(batch, remaining => setProgress(new WeakMap([[batch, remaining]])));
  }, [batch, model]);
  const { isDark } = useTheme();
  const active = useStore(erasing);
  const writing = useActiveTool() === HANDWRITE_TOOL_ID;
  const host = useRef<HTMLDivElement>(null);
  const session = useRef<Session | null>(null);
  const [ready, setReady] = useState("");
  const ratio = globalThis.devicePixelRatio || 1;
  const width = Math.round(viewport.width * viewport.zoom * ratio);
  const height = Math.round(viewport.height * viewport.zoom * ratio);
  // 读盘期间只为可用笔迹订阅预览，缺件区的外框合成一条路径。
  const pending =
    building ||
    (model.blocks.hasPacks && elements.some(element => model.blocks.waiting(element.id)));
  let bounds = "";
  const loaded = pending
    ? elements.filter(element => {
        // 内联数据就在本页，准备时只显示已完成的笔，避免同时描出成千个原件缺失框。
        if (waiting?.has(element)) return false;
        if (!model.blocks.waiting(element.id)) return true;
        const { x, y, width, height } = element;
        bounds += `M${x} ${y}h${width}v${height}h${-width}Z`;
        return false;
      })
    : elements;
  // 高分屏超出纹理预算时沿用 SVG，不能通过降低采样倍率换取帧率。
  const canUse =
    writing &&
    elements.length >= 256 &&
    !pending &&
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
    if (!active && model.binding.touchControls) {
      // 移动端书写已经有原生预览，等输入间歇再更新隐藏的橡皮擦画布。
      session.current?.live.defer(elements);
      const timer = setTimeout(prepare, 350);
      return () => clearTimeout(timer);
    }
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
      {!show && <Vectors elements={loaded} model={model} preview={preview} dark={isDark} />}
      {pending && (
        <path
          data-ink-unavailable=""
          d={bounds || undefined}
          pointerEvents="none"
          fill="none"
          stroke={model.blocks.packs.status === "failed" ? "var(--tau-danger)" : "var(--tau-ink-3)"}
          strokeDasharray="4 3"
        />
      )}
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
