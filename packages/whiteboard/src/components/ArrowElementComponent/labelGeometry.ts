import type { ArrowElement, Point } from "../../types";

export interface LabelAnchor {
  x: number;
  y: number;
  angle: number;
}

const FULL_TURN = 360;
const HALF_TURN = 180;

const normalizeAngle = (angle: number) => {
  let normalized = angle % FULL_TURN;
  if (normalized > HALF_TURN) {
    normalized -= FULL_TURN;
  }
  if (normalized <= -HALF_TURN) {
    normalized += FULL_TURN;
  }
  return normalized;
};

export const normalizeReadableAngle = (angle: number) => {
  const normalized = normalizeAngle(angle);
  if (normalized > 90) {
    return normalized - HALF_TURN;
  }
  if (normalized < -90) {
    return normalized + HALF_TURN;
  }
  return normalized;
};

const toAngle = (dx: number, dy: number) => {
  return normalizeReadableAngle((Math.atan2(dy, dx) * HALF_TURN) / Math.PI);
};

export const getFallbackLabelAnchor = (points: Point[], position = 0.5): LabelAnchor | null => {
  if (points.length < 2) {
    return null;
  }

  let totalLength = 0;
  const segments = points
    .slice(1)
    .map((end, index) => {
      const start = points[index];
      const dx = end.x - start.x;
      const dy = end.y - start.y;
      const length = Math.hypot(dx, dy);
      totalLength += length;
      return { start, end, dx, dy, length };
    })
    .filter(segment => segment.length > 0);

  if (segments.length === 0) {
    return null;
  }

  const distance = totalLength * Math.max(0, Math.min(1, position));
  let consumedLength = 0;

  for (const segment of segments) {
    const nextLength = consumedLength + segment.length;
    if (distance <= nextLength) {
      const ratio = (distance - consumedLength) / segment.length;
      return {
        x: segment.start.x + segment.dx * ratio,
        y: segment.start.y + segment.dy * ratio,
        angle: toAngle(segment.dx, segment.dy),
      };
    }
    consumedLength = nextLength;
  }

  const lastSegment = segments[segments.length - 1];
  return {
    x: lastSegment.end.x,
    y: lastSegment.end.y,
    angle: toAngle(lastSegment.dx, lastSegment.dy),
  };
};

export const getLabelAnchorByPath = (
  pathString: string,
  fallbackPoints: Point[],
  position = 0.5
): LabelAnchor | null => {
  if (pathString && typeof document !== "undefined") {
    try {
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", pathString);
      const totalLength = path.getTotalLength();

      if (Number.isFinite(totalLength) && totalLength > 0) {
        const distance = totalLength * Math.max(0, Math.min(1, position));
        const epsilon = Math.min(1, totalLength / 200);
        const prev = path.getPointAtLength(Math.max(0, distance - epsilon));
        const next = path.getPointAtLength(Math.min(totalLength, distance + epsilon));

        const anchor = path.getPointAtLength(distance);
        return {
          x: anchor.x,
          y: anchor.y,
          angle: toAngle(next.x - prev.x, next.y - prev.y),
        };
      }
    } catch {
      return getFallbackLabelAnchor(fallbackPoints, position);
    }
  }

  return getFallbackLabelAnchor(fallbackPoints, position);
};

export const offsetAnchorAlongNormal = (anchor: LabelAnchor, offset: number): LabelAnchor => {
  if (offset === 0) {
    return anchor;
  }
  const angleRad = (anchor.angle * Math.PI) / HALF_TURN;
  const normalX = Math.sin(angleRad);
  const normalY = -Math.cos(angleRad);
  return {
    x: anchor.x + normalX * offset,
    y: anchor.y + normalY * offset,
    angle: anchor.angle,
  };
};

/** 横排时按文字框在法线上的投影留出间隙，竖线的标签固定放在右侧。 */
export function horizontalLabelAnchor(
  anchor: LabelAnchor,
  width: number,
  height: number
): LabelAnchor {
  const tangent = Math.abs(anchor.angle) === 90 ? { ...anchor, angle: 90 } : anchor;
  const radians = (tangent.angle * Math.PI) / HALF_TURN;
  const gap =
    2 + (Math.abs(Math.sin(radians)) * width) / 2 + (Math.abs(Math.cos(radians)) * height) / 2;
  return { ...offsetAnchorAlongNormal(tangent, gap), angle: 0 };
}

/** 折线优先选择能容纳文字的水平段。 */
export function diagramLabelAnchor(
  points: readonly Point[],
  width: number,
  height: number
): LabelAnchor | null {
  let best: LabelAnchor | null = null;
  let score = -Infinity;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1],
      b = points[i];
    const horizontal = Math.abs(a.y - b.y) < 0.5;
    const length = Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
    if (length < 0.5) continue;
    const extra = length - (horizontal ? width : height);
    const value = extra + (horizontal && extra >= 0 ? 1000 : 0);
    if (value <= score) continue;
    score = value;
    best = horizontalLabelAnchor(
      {
        x: (a.x + b.x) / 2,
        y: (a.y + b.y) / 2,
        angle: toAngle(b.x - a.x, b.y - a.y),
      },
      width,
      height
    );
  }
  return best;
}

export const ARROW_LABEL_MAX_WIDTH = 420;

export function positionLabel(
  element: Pick<
    ArrowElement,
    "labelOrientation" | "diagramRoute" | "labelOffset" | "labelPosition"
  >,
  anchor: LabelAnchor,
  orthogonal: readonly Point[] | null,
  width: number,
  height: number
) {
  const { labelOrientation, labelOffset, labelPosition, diagramRoute } = element;
  const horizontal = labelOrientation ? labelOrientation === "horizontal" : !!diagramRoute;
  const automatic =
    horizontal && labelPosition === undefined && orthogonal
      ? diagramLabelAnchor(orthogonal, width, height)
      : null;
  const base =
    automatic ??
    (horizontal
      ? horizontalLabelAnchor(anchor, width, height)
      : offsetAnchorAlongNormal(anchor, height / 2 - ARROW_LABEL_EDITOR_PADDING_Y + 1));
  return {
    x: base.x + (labelOffset?.x ?? 0),
    y: base.y + (labelOffset?.y ?? 0),
    angle: base.angle,
  };
}
export const ARROW_LABEL_EDITOR_PADDING_Y = 4;
