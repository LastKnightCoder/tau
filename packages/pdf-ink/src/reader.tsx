import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { PageDrawing } from "./drawing";
import type { PageSize } from "./engine";
import { bindInput, type Navigation } from "./input";
import type { AttachPdfPen, PageTransform } from "./surface";
import { noSubscription, type PdfInkView } from "./usePdfInk";

export function PdfInkInput({
  ink,
  stage,
  native,
  night = false,
}: {
  ink: PdfInkView;
  stage: Navigation;
  native?: AttachPdfPen;
  night?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const { surface, ready, tools, active, error, laser } = ink;
  useLayoutEffect(() => {
    if (!active || !ready || !ref.current || !surface) return;
    return bindInput(
      ref.current,
      surface,
      tools,
      stage,
      error,
      laser ? undefined : native,
      night,
      laser
    );
  }, [active, ready, surface, tools, stage, native, error, night, laser]);
  if (!active) return null;
  return (
    <div
      ref={ref}
      tabIndex={-1}
      className="pdf-ink-input"
      data-tool={laser ? "laser" : tools.tool}
      aria-busy={!ready}
    />
  );
}

export function PdfInkLayer(props: {
  ink: PdfInkView;
  index: number;
  size: PageSize;
  transform: PageTransform;
  readOnly?: boolean;
  night?: boolean;
}) {
  const {
    ink,
    index,
    size: { width, height },
    transform,
    readOnly,
    night = false,
  } = props;
  const { session, surface, engine, error } = ink;
  const canvas = useRef<HTMLCanvasElement>(null);
  const preview = useRef<SVGPathElement>(null);
  const lasso = useRef<SVGPolylineElement>(null);
  const selection = useRef<SVGRectElement>(null);
  const handles = useRef<SVGPathElement>(null);
  const eraser = useRef<SVGCircleElement>(null);
  const instance = useRef<PageDrawing | null>(null);
  const subscribe = useCallback(
    (notify: () => void) => session?.watchPage(index, notify) ?? noSubscription(),
    [session, index]
  );
  const page = useSyncExternalStore(subscribe, () => session?.page(index));
  const mount = !!(
    page &&
    engine &&
    session &&
    ink.issue !== "source" &&
    (ink.active || page.strokes.length)
  );
  useLayoutEffect(() => {
    if (
      !mount ||
      !session ||
      !engine ||
      !canvas.current ||
      !preview.current ||
      !lasso.current ||
      !selection.current ||
      !handles.current ||
      !eraser.current
    )
      return;
    try {
      const drawing = new PageDrawing(
        session,
        index,
        engine,
        { width, height },
        {
          canvas: canvas.current,
          preview: preview.current,
          lasso: lasso.current,
          selection: selection.current,
          handles: handles.current,
          eraser: eraser.current,
        },
        night,
        surface?.select
      );
      instance.current = drawing;
      return () => {
        drawing.dispose();
        instance.current = null;
      };
    } catch {
      error();
    }
  }, [mount, session, surface, engine, index, width, height, night, error]);
  useLayoutEffect(() => {
    if (!instance.current || !page) return;
    try {
      instance.current.update(page, transform.viewScale);
    } catch {
      error();
    }
  }, [mount, session, page, engine, index, width, height, night, transform.viewScale, error]);
  useLayoutEffect(() => {
    if (!surface || !instance.current || !canvas.current || readOnly || !ink.active) return;
    return surface.attach({ element: canvas.current, transform, drawing: instance.current });
  }, [
    mount,
    session,
    engine,
    surface,
    transform,
    index,
    width,
    height,
    night,
    readOnly,
    ink.active,
  ]);
  if (!mount) return null;
  return (
    <div aria-hidden="true" className="pdf-ink-layer">
      <canvas ref={canvas} />
      <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none">
        <path ref={preview} />
        <polyline ref={lasso} className="pdf-ink-outline" vectorEffect="non-scaling-stroke" />
        <rect ref={selection} className="pdf-ink-outline" vectorEffect="non-scaling-stroke" />
        <path
          ref={handles}
          fill="var(--tau-bg-surface)"
          stroke="var(--tau-accent)"
          strokeWidth={1.5}
          vectorEffect="non-scaling-stroke"
        />
        <circle ref={eraser} className="pdf-ink-eraser" vectorEffect="non-scaling-stroke" />
      </svg>
    </div>
  );
}
