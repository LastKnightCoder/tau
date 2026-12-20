import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { InteractionToken, type PointerSample } from "@embedpdf/plugin-interaction/contract/host";
import { SelectionToken } from "@embedpdf/plugin-selection/contract/host";
import { useCapability, useKernelValue } from "@embedpdf/react/runtime";
import {
  SelectionHandles,
  type SelectionCapability,
  type TextRange,
} from "@embedpdf/react/selection";
import { useStage, type StageCapability } from "@embedpdf/react/stage";

type Point = PointerSample["viewport"];
export type PdfToolbarPosition = "top" | "bottom" | "center" | "hidden";

function toolbarPosition(
  stage: StageCapability,
  selection: SelectionCapability
): PdfToolbarPosition {
  if (selection.isSelecting()) return "hidden";
  const { start, end } = selection.getSnapshot();
  if (!start || !end) return "top";
  const { height } = stage.getViewportSize();
  const bounds = [start, end].flatMap(endpoint => {
    const rect = stage.pageRectToViewport(endpoint.page, endpoint.rect);
    return rect && rect.y + rect.height >= 0 && rect.y <= height ? [rect] : [];
  });
  // 两行批注工具栏还需避开手柄的圆头与触摸热区。
  const clearance = 120;
  if (!bounds.some(rect => rect.y < clearance)) return "top";
  return bounds.some(rect => rect.y + rect.height > height - clearance) ? "center" : "bottom";
}

// 反向拖动时固定原词的末字，越过原词再换回首字。
function extendWord(
  selection: SelectionCapability,
  word: TextRange,
  hit: NonNullable<PointerSample["page"]>
) {
  selection.extendTo(hit.ref, hit.point);
  const { range, direction } = selection.getSnapshot();
  if (!range || word.end.index - word.start.index === 1) return;
  const wordPage = word.start.page.objectNumber;
  if (
    range.start.page.objectNumber === wordPage &&
    range.end.page.objectNumber === wordPage &&
    range.start.index >= word.start.index &&
    range.end.index <= word.end.index
  ) {
    if (range.start.index !== word.start.index || range.end.index !== word.end.index)
      selection.select(word);
    return;
  }
  const backwards = direction === "backward";
  if (backwards ? range.end.index === word.end.index : range.start.index === word.start.index)
    return;
  selection.select({
    page: word.start.page,
    start: backwards ? word.end.index - 1 : word.start.index,
    count: 1,
  });
  selection.extendTo(hit.ref, hit.point);
}

// 仅选区拖动可以驱动边缘滚动。页面移动后要按新的视口重新命中文字。
function createEdgeScroll(stage: StageCapability, selection: SelectionCapability) {
  let frame: number | undefined;
  let previous = 0;
  let point: Point;
  let speed = 0;
  let word: TextRange | undefined;
  const stop = () => {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
  };
  const tick = (now: number) => {
    frame = undefined;
    if (!selection.isSelecting() || !selection.hasSelection()) return;
    const before = stage.getCamera().y;
    stage.scrollBy({ top: speed * Math.min(32, Math.max(1, now - previous)), behavior: "instant" });
    previous = now;
    if (stage.getCamera().y === before) return;
    const hit = stage.getPageAt(point);
    if (hit) {
      if (word) extendWord(selection, word, hit);
      else selection.extendTo(hit.ref, hit.point);
    }
    frame = requestAnimationFrame(tick);
  };
  return {
    stop,
    track(viewport: Point, originalWord?: TextRange) {
      const { width, height } = stage.getViewportSize();
      const edge = Math.min(44, height / 5);
      if (!edge || (viewport.y >= edge && viewport.y <= height - edge)) return stop();
      const y = Math.max(0, Math.min(height - 1, viewport.y));
      point = { x: Math.max(0, Math.min(width - 1, viewport.x)), y };
      word = originalWord;
      speed = 0.48 * (y < edge ? y / edge - 1 : (y - height + edge) / edge);
      if (frame === undefined) {
        previous = performance.now();
        frame = requestAnimationFrame(tick);
      }
    },
  };
}

export function PdfTouchSelection({
  onToolbarPosition,
}: {
  onToolbarPosition(position: PdfToolbarPosition): void;
}) {
  const stage = useStage();
  const selection = useCapability(SelectionToken);
  const interaction = useCapability(InteractionToken);
  const scroll = useMemo(() => createEdgeScroll(stage, selection), [stage, selection]);
  const handlePointer = useRef<number | null>(null);
  const position = useKernelValue(() => toolbarPosition(stage, selection));
  useLayoutEffect(() => {
    onToolbarPosition(position);
  }, [onToolbarPosition, position]);

  useEffect(() => {
    let press: { origin: Point; word: TextRange; dragging: boolean } | undefined;
    const finish = (cancelled: boolean) => {
      scroll.stop();
      if (!press) return;
      press = undefined;
      if (cancelled) selection.clear();
      selection.endGesture();
    };
    // 由 Stage 仲裁滑动和长按。只接已识别的触屏长按，优先于默认选词，低于批注交互。
    const unregister = interaction.registerHandler({
      id: "mobile-pdf-extend-word",
      priority: 61,
      enabledFor: tool => tool.id === "pointer" && tool.enables.has("text-select"),
      onPointerDown(sample) {
        if (
          sample.pointerType !== "touch" ||
          sample.gesture !== "long-press" ||
          !sample.page ||
          !selection.canSelect()
        )
          return false;
        const { ref, point } = sample.page;
        selection.beginGesture();
        const word = selection.selectWordAt(ref, point) && selection.getRange();
        if (!word) {
          selection.clear();
          selection.endGesture();
          return false;
        }
        press = { origin: sample.viewport, word, dragging: false };
        return true;
      },
      onPointerMove({ viewport, page }) {
        if (!press) return;
        if (!press.dragging) {
          const distance = Math.hypot(viewport.x - press.origin.x, viewport.y - press.origin.y);
          if (distance < selection.getSettings().dragThresholdPx) return;
          press.dragging = true;
        }
        if (page) extendWord(selection, press.word, page);
        scroll.track(viewport, press.word);
      },
      onPointerUp: () => finish(false),
      onPointerCancel: () => finish(true),
    });
    const interrupt = () => {
      finish(true);
      if (handlePointer.current !== null && selection.isSelecting()) {
        selection.clear();
        selection.endGesture();
      }
      handlePointer.current = null;
    };
    const off = interaction.onToolChanged(interrupt);
    return () => {
      unregister();
      off();
      interrupt();
    };
  }, [interaction, selection, scroll]);

  const stopHandleScroll = (event: React.PointerEvent) => {
    if (handlePointer.current !== event.pointerId) return;
    handlePointer.current = null;
    scroll.stop();
    if (selection.isSelecting()) selection.endGesture();
  };
  return (
    <div
      className="pointer-events-none absolute inset-0 z-20"
      onPointerDownCapture={event => {
        handlePointer.current = event.pointerId;
      }}
      onPointerMove={event => {
        if (handlePointer.current !== event.pointerId || !selection.isSelecting()) return;
        const rect = event.currentTarget.getBoundingClientRect();
        scroll.track({ x: event.clientX - rect.left, y: event.clientY - rect.top });
      }}
      onPointerUp={stopHandleScroll}
      onPointerCancel={stopHandleScroll}
      onLostPointerCapture={stopHandleScroll}
    >
      <SelectionHandles />
    </div>
  );
}
