import { memo, useContext, useSyncExternalStore } from "react";
import { StaticSelectionContext } from "../context";
import { useStore, type StoreApi } from "zustand";
import { shapeBrush, svgScale, type InkCut } from "@tau/ink";
import type { HandwriteElement } from "../plugins/HandwritePlugin";
import type { StrokeView, InkTarget, InkInput, InkModel } from "./model";
import { brushFor } from "./model";
import { flipTransform } from "../utils/tilt";
import { InkPath, plainInk } from "./InkPath";
import { colorOf } from "./preferences";
import { boundsOf, rotationHandleOffset, type CutPreview, type Feedback } from "./input";
import useTheme from "../hooks/useTheme";

export function unavailableInk(element: HandwriteElement) {
  return (
    <rect
      data-ink-unavailable={element.id}
      x={element.x}
      y={element.y}
      width={element.width}
      height={element.height}
      fill="none"
      stroke="var(--tau-danger)"
      strokeDasharray="4 3"
    />
  );
}

// 混排页的元素宿主会复用同一对象，原件到齐时由占位自身订阅更新。
export function AwaitingStroke({
  model,
  element,
  dark,
  preview,
}: {
  model: InkModel;
  element: HandwriteElement;
  dark: boolean;
  preview: StoreApi<CutPreview>;
}) {
  const packs = model.blocks.packs;
  useSyncExternalStore(packs.subscribe, () => model.blocks.waiting(element.id));
  const view = model.placed(element);
  if (!view) return unavailableInk(element);
  return (
    <g data-wb-stroke={element.id} transform={`translate(${element.x} ${element.y})`}>
      <PlacedStroke id={element.id} view={view} dark={dark} preview={preview} />
    </g>
  );
}

export function PlacedStroke({
  id,
  view,
  dark,
  preview,
}: {
  id: string;
  view: StrokeView;
  dark: boolean;
  preview: StoreApi<CutPreview>;
}) {
  // 在原图层上追加临时切口，保留半透明笔迹和其他白板元素的叠放顺序。
  const snapshot = useContext(StaticSelectionContext);
  const cuts = useStore(preview, current => (snapshot ? undefined : current?.get(id)));
  if (cuts === "whole") return null;
  return renderStroke(view, dark, cuts);
}

export function renderStroke(
  view: StrokeView,
  dark: boolean,
  previewCuts?: InkCut[],
  highlight = false
) {
  const { shape, sx, sy, color, opacity } = view;
  const { stroke, left, top, width, height } = shape;
  const alpha = highlight ? 0.86 : opacity;
  const fill = highlight ? "var(--tau-danger, #b0564d)" : colorOf(color, dark);
  const path =
    !previewCuts && !stroke.cuts.length ? (
      plainInk(shape.pathAt(1), stroke.kind === "fixed", fill, alpha)
    ) : (
      <InkPath
        path={shape.pathAt(1)}
        fixed={stroke.kind === "fixed"}
        cuts={previewCuts ? stroke.cuts.concat(previewCuts) : stroke.cuts}
        left={left}
        top={top}
        width={width}
        height={height}
        opacity={alpha}
        fill={fill}
      />
    );
  if (sx === 1 && sy === 1 && left === 0 && top === 0) return path;
  return <g transform={`scale(${sx} ${sy}) translate(${-left} ${-top})`}>{path}</g>;
}

const OverlayStroke = memo(function OverlayStroke({
  target,
  highlight,
  dark,
}: {
  target: InkTarget;
  highlight: boolean;
  dark: boolean;
}) {
  const { node, view } = target;
  const g = node.geometry;
  return (
    <g transform={`rotate(${g.rotation} ${g.x + g.width / 2} ${g.y + g.height / 2})`}>
      <g transform={flipTransform({ type: node.type, ...node.data }, g)}>
        <g transform={`translate(${g.x} ${g.y})`}>
          {renderStroke(view, dark, undefined, highlight)}
        </g>
      </g>
    </g>
  );
});
function Live({ draft, path, dark }: { draft: InkInput; path: string[]; dark: boolean }) {
  return (
    <g
      opacity={draft.style.opacity}
      fill={colorOf(draft.style.color, dark)}
      transform={`translate(${draft.origin.join(" ")}) scale(${svgScale})`}
    >
      {path.map((d, i) => d && <path d={d} key={i} />)}
    </g>
  );
}
export const PendingPreview = memo(function PendingPreview({
  draft,
  model,
}: {
  draft: InkInput;
  model: InkModel;
}) {
  const { isDark } = useTheme();
  try {
    const path = model.engine.finish({
      ...draft,
      color: 0,
      source: draft.pen ? "笔" : "鼠标",
      brush: draft.fitted
        ? shapeBrush(draft.style.width)
        : brushFor(draft.tool, draft.style, draft.motionScale),
    }).path;
    return <Live draft={draft} path={[path]} dark={isDark} />;
  } catch {
    return null;
  }
});
export function InkPreview({
  feedback,
  selection,
  whole,
  zoom,
}: {
  feedback: StoreApi<Feedback>;
  selection: InkTarget[];
  whole: boolean;
  zoom: number;
}) {
  const { isDark } = useTheme();
  const { point, trace, draft, path, move, highlight, diameter, erase } = useStore(feedback);
  const box = selection.length ? boundsOf(selection) : null;
  // 独立约束填充透明度，避免未加载主题时 SVG 用不透明黑色覆盖原稿。
  const accent = "var(--tau-accent, #a05236)",
    eraser = whole ? "var(--tau-danger, #b0564d)" : accent;
  const unit = 1 / zoom;
  const handleX = box ? (box.minX + box.maxX) / 2 : 0;
  const handleY = box ? box.minY - rotationHandleOffset * unit : 0;
  return (
    <>
      {draft && path && <Live draft={draft} path={path} dark={isDark} />}
      {highlight?.map(target => (
        <OverlayStroke key={target.node.id} target={target} dark={isDark} highlight />
      ))}
      {trace && (
        <polyline
          points={trace.join(" ")}
          stroke={accent}
          fill={accent}
          fillOpacity={0.06}
          strokeWidth={1.5 * unit}
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeDasharray={`${5 * unit} ${4 * unit}`}
        />
      )}
      {point && erase && diameter && (
        <circle
          cx={point[0]}
          cy={point[1]}
          r={(diameter * unit) / 2}
          stroke={eraser}
          strokeWidth={1.5 * unit}
          strokeDasharray={whole ? `${4 * unit} ${2 * unit}` : undefined}
          fill="var(--tau-bg-hover, none)"
        />
      )}
      {box && (
        <g
          transform={
            move?.angle !== undefined
              ? `rotate(${move.angle} ${move.dx} ${move.dy})`
              : move
                ? `translate(${move.dx} ${move.dy}) scale(${move.scale})`
                : undefined
          }
        >
          {move &&
            selection.map(target => (
              <OverlayStroke key={target.node.id} target={target} dark={isDark} highlight={false} />
            ))}
          <rect
            x={box.minX}
            y={box.minY}
            width={box.maxX - box.minX}
            height={box.maxY - box.minY}
            fill={accent}
            fillOpacity={0.05}
            stroke={accent}
            vectorEffect="non-scaling-stroke"
            strokeDasharray="5 3"
          />
          {(!move || move.angle !== undefined) && (
            <g stroke={accent} strokeWidth={1.5 * unit}>
              <line x1={handleX} y1={box.minY} x2={handleX} y2={handleY} />
              <circle
                cx={handleX}
                cy={handleY}
                r={6 * unit}
                fill="var(--tau-bg-surface, #fffdf9)"
              />
            </g>
          )}
          {[box.minX, box.maxX].flatMap(x =>
            [box.minY, box.maxY].map(y => (
              <circle
                key={x + "," + y}
                cx={x}
                cy={y}
                r={(4 * unit) / (move?.scale ?? 1)}
                fill="var(--tau-bg-surface, #fffdf9)"
                stroke={accent}
                vectorEffect="non-scaling-stroke"
              />
            ))
          )}
        </g>
      )}
    </>
  );
}
