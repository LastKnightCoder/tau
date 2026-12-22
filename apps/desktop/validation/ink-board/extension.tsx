import { useId, useSyncExternalStore } from "react";
import { detailLevel } from "./contour.mjs";
import { PenLine } from "lucide-react";
import {
  defineElement,
  defineWhiteboardExtension,
  type WhiteboardAPI,
  type WhiteboardData,
} from "@tau/whiteboard/author";
import { hostWhiteboardExtensions, WhiteboardContractCatalog } from "@tau/whiteboard/collaboration";
import {
  eraserRadius,
  svgScale,
  previewPath,
  hit,
  readInk,
  type as strokeType,
} from "./geometry.mjs";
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
  const listeners = new Set<() => void>();
  let level = 1;
  const getLevel = () => level;
  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }
  let preview:
    | {
        id: string;
        path?: ReturnType<ReturnType<typeof previewPath>>;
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
      const detail = useSyncExternalStore(subscribe, getLevel);
      const mask = "ink-" + useId().replace(/:/g, "");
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
      const { stroke, left, top, width, height, pathAt, fill, opacity } = readInk(element.data);
      return (
        <g data-ink-id={element.id} transform={`translate(${element.x - left} ${element.y - top})`}>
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
                ({ points, radius }: { points: Point[]; radius: number }, i: number) =>
                  points.length === 1 ? (
                    <circle key={i} cx={points[0][0]} cy={points[0][1]} r={radius} fill="black" />
                  ) : (
                    <polyline
                      key={i}
                      points={points.join(" ")}
                      stroke="black"
                      strokeWidth={radius * 2}
                      fill="none"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  )
              )}
            </mask>
          )}
          <g mask={stroke.cuts.length ? `url(#${mask})` : undefined}>
            <path
              transform={`scale(${svgScale})`}
              d={pathAt(detail)}
              fill={fill}
              fillOpacity={opacity}
            />
          </g>
        </g>
      );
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
            preview = previewStroke ? { id, path: previewStroke(rows) } : { id, points, radius };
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
                    live = previewStroke(rows);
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
          const refresh = () => {
            const next = detailLevel(api.viewPort.zoom);
            if (next === level) return;
            level = next;
            for (const listener of listeners) listener();
          };
          api.on("viewport:change", refresh);
          window.addEventListener("resize", refresh, { signal: controller.signal });
          refresh();
          for (const name of ["pointerdown", "pointermove", "pointerup"] as const)
            window.addEventListener(name, sample, { capture: true, signal: controller.signal });
          return () => {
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
  return { extensions, catalog, active: () => !!preview };
}
