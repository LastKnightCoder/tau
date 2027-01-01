export type LaserPoint = {
  id: number;
  x: number;
  y: number;
  createdAt: number;
};

export const LASER_TRAIL_DURATION = 900;
export const LASER_TRAIL_LENGTH = 36;
const LASER_TRAIL_MIN_WIDTH = 1.6;
const LASER_TRAIL_MAX_WIDTH = 10.5;
const LASER_CAP_ROUNDNESS = 0.95;
const LASER_SAMPLE_SPACING = 8;
const LASER_SAMPLE_MAX_STEPS = 12;

type LaserPathPoint = {
  x: number;
  y: number;
};

type LaserSample = LaserPathPoint & {
  createdAt: number;
};

type LaserEdgePoint = LaserPathPoint & {
  sourceX: number;
  sourceY: number;
  tangentX: number;
  tangentY: number;
  radius: number;
};

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

const getLaserLife = (point: LaserSample, now: number) =>
  clamp(1 - (now - point.createdAt) / LASER_TRAIL_DURATION, 0, 1);

const getLaserWidth = (life: number) =>
  LASER_TRAIL_MIN_WIDTH + Math.pow(life, 1.8) * LASER_TRAIL_MAX_WIDTH;

const getDistance = (start: LaserPathPoint, end: LaserPathPoint) =>
  Math.hypot(end.x - start.x, end.y - start.y);

const getCatmullRomValue = (
  previous: number,
  current: number,
  next: number,
  afterNext: number,
  progress: number
) => {
  const squaredProgress = progress * progress;
  const cubedProgress = squaredProgress * progress;
  return (
    0.5 *
    (2 * current +
      (next - previous) * progress +
      (2 * previous - 5 * current + 4 * next - afterNext) * squaredProgress +
      (-previous + 3 * current - 3 * next + afterNext) * cubedProgress)
  );
};

const getSmoothLaserSamples = (points: LaserPoint[]): LaserSample[] => {
  if (points.length < 2) return points;

  const samples: LaserSample[] = [];
  for (let index = 0; index < points.length - 1; index += 1) {
    const previous = points[Math.max(index - 1, 0)];
    const current = points[index];
    const next = points[index + 1];
    const afterNext = points[Math.min(index + 2, points.length - 1)];
    const distance = getDistance(current, next);
    const steps = Math.round(clamp(distance / LASER_SAMPLE_SPACING, 2, LASER_SAMPLE_MAX_STEPS));

    for (let step = 0; step < steps; step += 1) {
      const progress = step / steps;
      samples.push({
        x: getCatmullRomValue(previous.x, current.x, next.x, afterNext.x, progress),
        y: getCatmullRomValue(previous.y, current.y, next.y, afterNext.y, progress),
        createdAt: current.createdAt + (next.createdAt - current.createdAt) * progress,
      });
    }
  }

  const lastPoint = points[points.length - 1];
  samples.push(lastPoint);
  return samples;
};

const buildSmoothLinePath = (points: LaserPathPoint[]) => {
  if (points.length === 0) return "";
  if (points.length === 1) return `M ${points[0].x} ${points[0].y}`;

  const commands = [`M ${points[0].x} ${points[0].y}`];
  for (let index = 1; index < points.length - 1; index += 1) {
    const current = points[index];
    const next = points[index + 1];
    const midX = (current.x + next.x) / 2;
    const midY = (current.y + next.y) / 2;
    commands.push(`Q ${current.x} ${current.y} ${midX} ${midY}`);
  }

  const last = points[points.length - 1];
  commands.push(`L ${last.x} ${last.y}`);
  return commands.join(" ");
};

export const buildLaserRibbonPath = (points: LaserPoint[], now: number) => {
  const alivePoints = points.filter(point => now - point.createdAt < LASER_TRAIL_DURATION);
  const smoothPoints = getSmoothLaserSamples(alivePoints);

  if (smoothPoints.length < 2) return "";

  const leftPoints: LaserEdgePoint[] = [];
  const rightPoints: LaserEdgePoint[] = [];

  smoothPoints.forEach((point, index) => {
    const previous = smoothPoints[Math.max(index - 1, 0)];
    const next = smoothPoints[Math.min(index + 1, smoothPoints.length - 1)];
    const dx = next.x - previous.x;
    const dy = next.y - previous.y;
    const length = Math.hypot(dx, dy) || 1;
    const normalX = -dy / length;
    const normalY = dx / length;
    const life = getLaserLife(point, now);
    const halfWidth = getLaserWidth(life) / 2;

    leftPoints.push({
      x: point.x + normalX * halfWidth,
      y: point.y + normalY * halfWidth,
      sourceX: point.x,
      sourceY: point.y,
      tangentX: dx / length,
      tangentY: dy / length,
      radius: halfWidth,
    });
    rightPoints.push({
      x: point.x - normalX * halfWidth,
      y: point.y - normalY * halfWidth,
      sourceX: point.x,
      sourceY: point.y,
      tangentX: dx / length,
      tangentY: dy / length,
      radius: halfWidth,
    });
  });

  const leftPath = buildSmoothLinePath(leftPoints);
  const rightPath = buildSmoothLinePath([...rightPoints].reverse());
  const headLeft = leftPoints[leftPoints.length - 1];
  const headRight = rightPoints[rightPoints.length - 1];
  const tailLeft = leftPoints[0];
  const headCapX = headLeft.sourceX + headLeft.tangentX * headLeft.radius * LASER_CAP_ROUNDNESS;
  const headCapY = headLeft.sourceY + headLeft.tangentY * headLeft.radius * LASER_CAP_ROUNDNESS;
  const tailCapX = tailLeft.sourceX - tailLeft.tangentX * tailLeft.radius * LASER_CAP_ROUNDNESS;
  const tailCapY = tailLeft.sourceY - tailLeft.tangentY * tailLeft.radius * LASER_CAP_ROUNDNESS;
  const headCurve = [`Q ${headCapX}`, `${headCapY}`, `${headRight.x}`, `${headRight.y}`].join(" ");
  const tailCurve = [`Q ${tailCapX}`, `${tailCapY}`, `${tailLeft.x}`, `${tailLeft.y}`].join(" ");

  return `${leftPath} ${headCurve} ${rightPath.replace(/^M/, "L")} ${tailCurve} Z`;
};

export const getLaserOpacity = (points: LaserPoint[], now: number) => {
  const newestPoint = points[points.length - 1];
  if (!newestPoint) return 0;
  const life = getLaserLife(newestPoint, now);
  return clamp(0.12 + Math.pow(life, 1.4) * 0.88, 0, 1);
};

/** 仅在输入表面暂画，手势结束后保留尾迹直至渐隐。 */
export function createLaserTrail(element: HTMLElement) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", "100%");
  svg.setAttribute("height", "100%");
  svg.setAttribute("aria-hidden", "true");
  svg.style.cssText = "position:absolute;inset:0;pointer-events:none;fill:var(--tau-accent)";
  element.appendChild(svg);
  const trails = new Map<SVGPathElement, LaserPoint[]>();
  let active: { id: number; path: SVGPathElement } | undefined;
  let frame = 0;
  let sequence = 0;

  function paint() {
    frame = 0;
    const now = performance.now();
    for (const [path, points] of trails) {
      while (points.length && now - points[0].createdAt >= LASER_TRAIL_DURATION) points.shift();
      const head = points.at(-1);
      if (!head) {
        path.remove();
        if (active?.path !== path) trails.delete(path);
        continue;
      }
      const dot = `M ${head.x - 4} ${head.y} a4 4 0 1 0 8 0 a4 4 0 1 0 -8 0`;
      path.setAttribute("d", buildLaserRibbonPath(points, now) || dot);
      path.setAttribute("opacity", String(getLaserOpacity(points, now)));
      if (!frame) frame = requestAnimationFrame(paint);
    }
  }
  function clear() {
    active = undefined;
    trails.clear();
    svg.replaceChildren();
    cancelAnimationFrame(frame);
    frame = 0;
  }
  function append(id: number, x: number, y: number) {
    if (active?.id !== id) return;
    const points = trails.get(active.path);
    if (!points) return;
    if (!active.path.parentNode) svg.appendChild(active.path);
    const rect = element.getBoundingClientRect();
    const last = points.at(-1);
    const point = {
      id: sequence++,
      x: x - rect.left,
      y: y - rect.top,
      createdAt: performance.now(),
    };
    if (last && last.x === point.x && last.y === point.y) last.createdAt = point.createdAt;
    else points.push(point);
    if (points.length > LASER_TRAIL_LENGTH) points.shift();
    if (!frame) frame = requestAnimationFrame(paint);
  }
  function end(id: number, cancel = false) {
    if (active?.id !== id) return;
    if (cancel || !active.path.parentNode) {
      trails.delete(active.path);
      active.path.remove();
    }
    active = undefined;
  }
  const abort = new AbortController();
  const { signal } = abort;
  window.addEventListener("blur", clear, { signal });
  document.addEventListener("visibilitychange", clear, { signal });
  return {
    get pointer() {
      return active?.id;
    },
    start(id: number, x: number, y: number) {
      if (active) end(active.id, true);
      const path = document.createElementNS(ns, "path");
      active = { id, path };
      trails.set(path, []);
      append(id, x, y);
    },
    append,
    end,
    clear,
    dispose() {
      abort.abort();
      clear();
      svg.remove();
    },
  };
}
