import { memo, useId, useLayoutEffect, useMemo, useState } from "react";
import type { HandwriteSurface } from "@tau/whiteboard/extensions";
import { fixedInk } from "./fixed.mjs";
import { board, ctx } from "./geometry.mjs";
import { inkDetailLevel as detailLevel, inkSvgScale as svgScale } from "@tau/whiteboard/extensions";
import { PenLine } from "lucide-react";
import {
  defineElement,
  defineWhiteboardExtension,
  type WhiteboardAPI,
  type WhiteboardData,
} from "@tau/whiteboard/author";
import { hostWhiteboardExtensions, WhiteboardContractCatalog } from "@tau/whiteboard/collaboration";
import { eraserRadius, previewPath, hit, readInk, type as strokeType } from "./geometry.mjs";
import { inspectInk, type Reader } from "./compatibility";
import type { InkWriter } from "./writer";

export const toolId = "lab.ink.draw";
const owner = "lab.ink";
export type Mode = "pen" | "mono" | "high" | "cut" | "remove" | "lasso";
export interface Settings {
  mode: Mode;
  color: number;
  width: number;
  eraserSize: number;
  selection?: { action: "add" | "subtract"; ids: string[] };
}
type Point = [number, number];

export async function inkExtension(
  settings: Settings,
  reader: Reader,
  unavailable: (id: string) => boolean,
  attach: (api: WhiteboardAPI) => void,
  getWriter: () => InkWriter,
  report: (error: unknown) => void
) {
  const listeners = new Set<(level: number) => void>();
  let level = 1;

  // 拖动只变更外层位置。不可变的笔迹数据和切口可沿用同一棵 SVG 子树。
  function PlacedInk({
    id,
    x,
    y,
    data,
  }: {
    id: string;
    x: number;
    y: number;
    data: WhiteboardData;
  }) {
    const shape = useMemo(() => readInk(data), [data]);
    return (
      <g data-ink-id={id} transform={`translate(${x - shape.left} ${y - shape.top})`}>
        <InkBody shape={shape} />
      </g>
    );
  }

  const handwriteSurface: HandwriteSurface = {
    render(element, dark) {
      if (unavailable(element.id) || !element.outline?.length) {
        return (
          <rect
            data-ink-unavailable={element.id}
            x={element.x}
            y={element.y}
            width={element.width}
            height={element.height}
            fill="none"
            stroke="#a84424"
            strokeDasharray="4 3"
          />
        );
      }
      return (
        <g data-fixed-ink-id={element.id} transform={`translate(${element.x} ${element.y})`}>
          <InkBody shape={fixedInk(element, true, dark)} />
        </g>
      );
    },
    hit(element, x, y) {
      return (
        !unavailable(element.id) &&
        !!element.outline?.length &&
        board.hit(ctx, fixedInk(element, true), x, y)
      );
    },
  };

  type DisplayShape = ReturnType<typeof readInk> | ReturnType<typeof fixedInk>;
  const InkBody = memo(function InkBody({ shape }: { shape: DisplayShape }) {
    const [detail, setDetail] = useState(level);
    const mask = "ink-" + useId().replace(/:/g, "");
    const fixed = "svgScale" in shape;
    useLayoutEffect(() => {
      if (fixed) return;
      listeners.add(setDetail);
      setDetail(level);
      return () => {
        listeners.delete(setDetail);
      };
    }, [fixed]);
    const { stroke, left, top, width, height, pathAt, fill, opacity } = shape;
    return (
      <>
        {stroke.cuts.length > 0 && (
          <mask
            id={mask}
            maskUnits="userSpaceOnUse"
            x={left - 1}
            y={top - 1}
            width={width + 2}
            height={height + 2}
          >
            <rect x={left - 1} y={top - 1} width={width + 2} height={height + 2} fill="white" />
            {stroke.cuts.map(
              (
                {
                  points,
                  radius,
                  transform,
                }: { points: Point[]; radius: number; transform?: DOMMatrix2DInit },
                i: number
              ) => (
                <g
                  key={i}
                  transform={
                    transform
                      ? `matrix(${transform.a} 0 0 ${transform.d} ${transform.e} ${transform.f})`
                      : undefined
                  }
                >
                  {points.length === 1 ? (
                    <circle cx={points[0][0]} cy={points[0][1]} r={radius} fill="black" />
                  ) : (
                    <polyline
                      points={points.join(" ")}
                      stroke="black"
                      strokeWidth={radius * 2}
                      fill="none"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  )}
                </g>
              )
            )}
          </mask>
        )}
        <g mask={stroke.cuts.length ? `url(#${mask})` : undefined}>
          <path
            transform={fixed ? undefined : `scale(${svgScale})`}
            d={pathAt(detail)}
            fill={fill}
            fillOpacity={opacity}
          />
        </g>
      </>
    );
  });

  let preview:
    | {
        id: string;
        path?: ReturnType<ReturnType<typeof previewPath>["update"]>;
        points?: Point[];
        radius?: number;
      }
    | undefined;
  let input = "鼠标",
    times: number[] = [],
    timeIndex = 0;
  const sample = (event: PointerEvent) => {
    if (event.type === "pointerdown")
      input = event.pointerType === "pen" ? "笔" : event.pointerType === "touch" ? "触摸" : "鼠标";
    const events = event.getCoalescedEvents?.() ?? [];
    timeIndex = 0;
    times = events.map(e => e.timeStamp);
    times.push(event.timeStamp);
  };
  const schema = (version: number) =>
    ({
      "~standard": {
        vendor: owner,
        version: 1,
        validate(value: unknown) {
          try {
            const data = value as WhiteboardData;
            inspectInk(data, reader, version);
            return { value: data };
          } catch {
            return { issues: [{ message: "无效的白板笔迹" }] };
          }
        },
      },
    }) as const;
  const legacy = defineElement<WhiteboardData>({
    type: strokeType,
    dataVersion: 1,
    presentation: { label: "手写笔迹" },
    containment: { canBeContained: false },
    schema: schema(1),
    isHit: (element, x, y) =>
      !unavailable(element.id) && hit(element.data, x - element.x, y - element.y),
    getBounds: ({ x, y, width, height }) => ({
      minX: x,
      minY: y,
      maxX: x + width,
      maxY: y + height,
    }),
    move: (element, dx, dy) => ({ ...element, x: element.x + dx, y: element.y + dy }),
    render: function Ink({ element }) {
      if (unavailable(element.id))
        return (
          <rect
            data-ink-unavailable={element.id}
            x={element.x}
            y={element.y}
            width={Math.max(4, element.width)}
            height={Math.max(4, element.height)}
            fill="none"
            stroke="#a84424"
            strokeDasharray="4 3"
          />
        );
      const active = preview?.id === element.id ? preview : undefined;
      if (active?.points) {
        const points = active.points;
        const last = points[points.length - 1];
        return (
          <g pointerEvents="none">
            <polyline
              points={points.join(" ")}
              fill="none"
              stroke="#b65130"
              opacity={0.4}
              strokeWidth={active.radius ? active.radius * 2 : 1.5}
              strokeDasharray={active.radius ? undefined : "6 3"}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
            {active.radius && (
              <circle cx={last[0]} cy={last[1]} r={active.radius} stroke="#b65130" fill="none" />
            )}
          </g>
        );
      }
      if (active?.path)
        return (
          <g
            pointerEvents="none"
            transform={`translate(${element.x} ${element.y}) scale(${svgScale})`}
            fill={active.path.fill}
            opacity={active.path.opacity}
          >
            {active.path.parts.map((d, i) => d && <path key={i} d={d} />)}
          </g>
        );
      if (!element.data.ink) return null;
      return <PlacedInk id={element.id} x={element.x} y={element.y} data={element.data} />;
    },
    create: {
      stay: true,
      after: "none",
      cursor: "crosshair",
      hint: ["在白板上直接书写或编辑"],
      gesture: {
        begin(start) {
          const { api } = start;
          if (api.readonly || input === "触摸" || getWriter().getSnapshot()) return null;
          const { mode, color, width, eraserSize, selection } = settings;
          const source = input,
            id = crypto.randomUUID(),
            points: Point[] = [],
            rows: number[] = [];
          const radius = eraserRadius(mode, start.zoom, eraserSize);
          const drawing = mode === "pen" || mode === "mono" || mode === "high";
          const observed = drawing ? undefined : api.getSnapshot();
          const began = times[0] ?? performance.now();
          let lastX: number, lastY: number;
          const add = (
            { point, pressure }: Pick<typeof start, "point" | "pressure">,
            end = false
          ) => {
            const time = times[timeIndex++] ?? performance.now();
            const force = source === "笔" ? pressure : -1;
            // 原地加压是真实输入，抬笔附带的同坐标零压力不用再追加。
            if (
              point.x === lastX &&
              point.y === lastY &&
              (end || mode !== "pen" || force === rows.at(-2))
            )
              return;
            lastX = point.x;
            lastY = point.y;
            if (drawing)
              rows.push(
                point.x - start.point.x,
                point.y - start.point.y,
                force,
                Math.max(time - began, rows.at(-1) ?? 0)
              );
            else points.push([point.x, point.y]);
          };
          add(start);
          const previewStroke = drawing
            ? previewPath(mode, color, width, reader, detailLevel(start.zoom))
            : null;
          function show() {
            preview = previewStroke
              ? { id, path: previewStroke.update(rows) }
              : { id, points, radius };
            start.preview(
              {
                id,
                type: strokeType,
                x: start.point.x,
                y: start.point.y,
                width: 1,
                height: 1,
                data: {},
              },
              { bounds: false }
            );
          }
          let frame = 0;
          let failed = false;
          function refresh() {
            frame = 0;
            try {
              show();
            } catch (error) {
              failed = true;
              report(error);
            }
          }
          refresh();
          return {
            move(value) {
              add(value);
              if (failed) return;
              if (!frame) frame = requestAnimationFrame(refresh);
            },
            cancel() {
              cancelAnimationFrame(frame);
              previewStroke?.close();
              preview = undefined;
            },
            end(value) {
              cancelAnimationFrame(frame);
              try {
                add(value, true);
                // 只补最后一批。预览失败时仍按原始样本提交或保留未接纳的手势。
                let live;
                if (previewStroke && !failed) {
                  try {
                    live = previewStroke.update(rows);
                  } catch (error) {
                    report(error);
                  }
                }
                getWriter().commit(
                  {
                    id,
                    mode,
                    source,
                    color,
                    width,
                    zoom: start.zoom,
                    eraserSize,
                    selection,
                    origin: [start.point.x, start.point.y],
                    rows,
                    points,
                  },
                  observed,
                  live
                );
              } catch (error) {
                report(error);
              } finally {
                previewStroke?.close();
                preview = undefined;
              }
              return null;
            },
          };
        },
      },
    },
  });
  const definition =
    reader === "current"
      ? defineElement<WhiteboardData>({
          ...legacy,
          dataVersion: 2,
          schema: schema(2),
          previousVersions: [{ element: legacy, access: "edit" }],
        })
      : legacy;
  const extension = defineWhiteboardExtension({
    id: owner,
    elements: [definition],
    create(api) {
      attach(api);
      return {
        tools: [
          {
            id: toolId,
            label: "实验画笔",
            icon: PenLine,
            order: 1,
            element: strokeType,
            group: "drawing",
          },
        ],
        activate() {
          const controller = new AbortController();
          let scale = 0;
          let frame = 0;
          let settled = 0;
          // 白板本身已对 SVG 做实时缩放。连续缩放停下后才分帧替换精细轮廓。
          const refresh = () => {
            const next = api.viewPort.zoom * window.devicePixelRatio;
            if (next === scale) return;
            scale = next;
            cancelAnimationFrame(frame);
            const target = detailLevel(scale, 1);
            if (target === settled) return;
            frame = requestAnimationFrame(() => {
              let pending: Array<(detail: number) => void> | undefined;
              let index = 0;
              const refine = () => {
                // 切档与订阅快照在同一帧取得，避免漏掉等待期间刚落下的笔。
                level = target;
                pending ??= Array.from(listeners);
                const end = Math.min(index + 96, pending.length);
                for (; index < end; index++) {
                  const update = pending[index];
                  if (listeners.has(update)) update(level);
                }
                // 中途再次缩放时，已更新的部分也要跟随最终档位。
                settled = index === pending.length ? level : 0;
                if (!settled) frame = requestAnimationFrame(refine);
              };
              frame = requestAnimationFrame(refine);
            });
          };
          api.on("viewport:change", refresh);
          window.addEventListener("resize", refresh, { signal: controller.signal });
          refresh();
          for (const name of ["pointerdown", "pointermove", "pointerup"] as const)
            window.addEventListener(name, sample, { capture: true, signal: controller.signal });
          return () => {
            cancelAnimationFrame(frame);
            api.off("viewport:change", refresh);
            controller.abort();
          };
        },
      };
    },
  });
  const extensions = hostWhiteboardExtensions([extension], owner);
  const catalog = await WhiteboardContractCatalog.prepare(
    extensions.map(ext => ({ owner, elements: ext.elements ?? [] }))
  );
  return { extensions, catalog, handwriteSurface, active: () => !!preview };
}
