import { useId } from "react";
import { PenLine } from "lucide-react";
import {
  defineElement,
  defineWhiteboardExtension,
  type WhiteboardAPI,
  type WhiteboardData,
  type WhiteboardIdCommand,
} from "@tau/whiteboard/author";
import { hostWhiteboardExtensions, WhiteboardContractCatalog } from "@tau/whiteboard/collaboration";
import { whiteboardEditingFields } from "@tau/collaboration";
import { eraseBounds } from "../../../../packages/ink/validation/paper.mjs";
import { ink, hit, packet, readInk, intersects, type as strokeType } from "./geometry.mjs";

export const toolId = "lab.ink.draw";
const owner = "lab.ink";
export type Mode = "pen" | "mono" | "high" | "cut" | "remove" | "lasso";
export interface Settings {
  mode: Mode;
  color: number;
  width: number;
}
type Point = [number, number];

export async function inkExtension(
  settings: Settings,
  attach: (api: WhiteboardAPI) => void,
  report: (error: unknown) => void
) {
  let preview:
    | { id: string; shape?: ReturnType<typeof ink>; points?: Point[]; radius?: number }
    | undefined;
  let input = "鼠标",
    times: number[] = [];
  const sample = (event: PointerEvent) => {
    if (event.type === "pointerdown")
      input = event.pointerType === "pen" ? "笔" : event.pointerType === "touch" ? "触摸" : "鼠标";
    const events = event.getCoalescedEvents?.() ?? [];
    times = events.map(e => e.timeStamp);
    times.push(event.timeStamp);
  };
  const definition = defineElement<WhiteboardData>({
    type: strokeType,
    dataVersion: 1,
    presentation: { label: "手写笔迹" },
    containment: { canBeContained: false },
    schema: {
      "~standard": {
        vendor: owner,
        version: 1,
        validate(value) {
          try {
            const data = value as WhiteboardData;
            readInk(data);
            return { value: data };
          } catch {
            return { issues: [{ message: "无效的白板笔迹" }] };
          }
        },
      },
    },
    isHit: (element, x, y) => hit(element.data, x - element.x, y - element.y),
    getBounds: ({ x, y, width, height }) => ({
      minX: x,
      minY: y,
      maxX: x + width,
      maxY: y + height,
    }),
    move: (element, dx, dy) => ({ ...element, x: element.x + dx, y: element.y + dy }),
    render: function Ink({ element }) {
      const mask = "ink-" + useId().replace(/:/g, "");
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
      if (!active?.shape && !element.data.ink) return null;
      const { stroke, left, top, width, height, path, fill, opacity } =
        active?.shape ?? readInk(element.data);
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
          <path
            d={path}
            fill={fill}
            fillOpacity={opacity}
            mask={stroke.cuts.length ? `url(#${mask})` : undefined}
          />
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
          if (api.readonly || input === "触摸") return null;
          const { mode, color, width } = settings;
          const source = input,
            id = crypto.randomUUID(),
            points: Point[] = [],
            rows: number[] = [];
          const radius = mode === "lasso" ? 0 : 12 / start.zoom;
          const drawing = mode === "pen" || mode === "mono" || mode === "high";
          const began = times[0] ?? performance.now();
          const add = ({ point, pressure }: Pick<typeof start, "point" | "pressure">) => {
            const time = times.shift() ?? performance.now();
            if (point.x === points.at(-1)?.[0] && point.y === points.at(-1)?.[1]) return;
            points.push([point.x, point.y]);
            rows.push(
              point.x - start.point.x,
              point.y - start.point.y,
              source === "笔" ? pressure : -1,
              Math.max(time - began, rows.at(-1) ?? 0)
            );
          };
          add(start);
          function element(final: boolean) {
            const shape = ink(rows, source, mode, mode === "high" ? 5 : color, width);
            if (!final) preview = { id, shape };
            const data: WhiteboardData = final ? { ink: packet(shape.stroke) } : {};
            return {
              id,
              type: strokeType,
              x: start.point.x + shape.left,
              y: start.point.y + shape.top,
              width: shape.width,
              height: shape.height,
              data,
            };
          }
          function show() {
            if (drawing) start.preview(element(false), { bounds: false });
            else {
              preview = { id, points, radius };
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
              if (failed) return;
              add(value);
              if (!frame) frame = requestAnimationFrame(refresh);
            },
            cancel() {
              cancelAnimationFrame(frame);
              preview = undefined;
            },
            end(value) {
              cancelAnimationFrame(frame);
              try {
                if (failed) return null;
                add(value);
                if (drawing) return element(true);
                const commands: WhiteboardIdCommand[] = [],
                  selected: string[] = [];
                const [left, top, right, bottom] = eraseBounds(points, radius);
                for (const node of api.children) {
                  if (node.type !== strokeType || whiteboardEditingFields(node.style ?? {}).locked)
                    continue;
                  const { x, y, width, height } = node.geometry;
                  if (x > right || y > bottom || x + width < left || y + height < top) continue;
                  const local = points.map(([u, v]) => [u - x, v - y]);
                  const contact = intersects(node.data, local, radius, start.zoom);
                  if (!contact) continue;
                  if (mode === "cut")
                    commands.push({
                      type: "set_data",
                      id: node.id,
                      patch: { ["cut-" + id]: contact },
                    });
                  else selected.push(node.id);
                }
                if (mode === "remove" && selected.length)
                  commands.push({ type: "remove_nodes", ids: selected });
                if (commands.length) api.submit(commands, { historyGroup: id });
                if (mode === "lasso") {
                  const { pageId } = api.getSnapshot();
                  // 先让创建手势结束，再由白板接管选区移动。
                  queueMicrotask(() => {
                    if (
                      api.activeTool === toolId &&
                      !api.readonly &&
                      api.getSnapshot().pageId === pageId &&
                      api.setActiveTool("tau.select")
                    )
                      api.select(selected);
                  });
                }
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
          for (const name of ["pointerdown", "pointermove", "pointerup"] as const)
            window.addEventListener(name, sample, { capture: true, signal: controller.signal });
          return () => controller.abort();
        },
      };
    },
  });
  const extensions = hostWhiteboardExtensions([extension], owner);
  const catalog = await WhiteboardContractCatalog.prepare(
    extensions.map(ext => ({ owner, elements: ext.elements ?? [] }))
  );
  return { extensions, catalog };
}
