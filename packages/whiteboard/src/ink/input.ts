import {
  createLasso,
  adjustSelection,
  createShapeHold,
  shapePath,
  type InkCut,
  type InkPoint,
} from "@tau/ink";
import { createLaserTrail } from "@tau/ink/laser";
import { cutMask } from "@tau/ink/canvas";
import type Board from "../Board";
import { normalizeDegrees, rotateBoxAround, snapRotation } from "../utils/tilt";
import { isTouchWebKit } from "../utils/common";
import { createTouchNavigation } from "../interactions/touchNavigation";
import { brushFor, detailLevel, type InkInput, type InkModel, type InkTarget } from "./model";
import { activePen, type Mode, type Preferences } from "./preferences";

export type Box = { minX: number; minY: number; maxX: number; maxY: number };
export function boundsOf(targets: InkTarget[]): Box {
  const result = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const { bounds: b } of targets) {
    result.minX = Math.min(result.minX, b.minX);
    result.minY = Math.min(result.minY, b.minY);
    result.maxX = Math.max(result.maxX, b.maxX);
    result.maxY = Math.max(result.maxY, b.maxY);
  }
  return result;
}
type Transform = { scale: number; dx: number; dy: number; angle?: number };
export const rotationHandleOffset = 28;
function rotationPivot(p: InkPoint, box: Box, zoom: number) {
  const x = (box.minX + box.maxX) / 2;
  if (Math.hypot((p[0] - x) * zoom, (p[1] - box.minY) * zoom + rotationHandleOffset) <= 14)
    return { x, y: (box.minY + box.maxY) / 2 };
}
export type CutPreview = ReadonlyMap<string, InkCut[] | "whole"> | null;
export type Feedback = {
  point?: InkPoint;
  trace?: InkPoint[];
  diameter?: number;
  erase?: boolean;
  highlight?: InkTarget[];
  draft?: InkInput;
  path?: string[];
  move?: Transform;
};
export type FingerSample = {
  phase: "down" | "move" | "up" | "cancel";
  id: number;
  x: number;
  y: number;
  diameter: number;
  time: number;
};

/** 缩放后立即落笔时，原生采样可能还沿用上次布局的画布单位。 */
export function nativeStrokePoints(
  samples: Float32Array,
  sampleZoom: number,
  camera: Board["viewPort"]
): Pick<InkInput, "origin" | "rows" | "pen"> {
  const scale = sampleZoom / camera.zoom;
  const x = samples[0],
    y = samples[1];
  const rows = new Array<number>(samples.length);
  let pen = false;
  for (let i = 0; i < samples.length; i += 4) {
    const pressure = samples[i + 2];
    rows[i] = (samples[i] - x) * scale;
    rows[i + 1] = (samples[i + 1] - y) * scale;
    // 原生的 -1 表示此点没有压力，文档只接受归一化压力值。
    rows[i + 2] = pressure === -1 ? 0.5 : pressure;
    rows[i + 3] = samples[i + 3];
    if (pressure !== -1) pen = true;
  }
  return { origin: [camera.minX + x * scale, camera.minY + y * scale], rows, pen };
}

type InkPointer = Pick<
  PointerEvent,
  | "pointerId"
  | "pointerType"
  | "button"
  | "buttons"
  | "width"
  | "height"
  | "clientX"
  | "clientY"
  | "pressure"
  | "type"
  | "timeStamp"
  | "altKey"
  | "shiftKey"
> &
  Partial<Pick<PointerEvent, "getCoalescedEvents" | "stopPropagation">>;

type FinishReason = "commit" | "interrupt" | "cancel" | "takeover";
type State = {
  prefs: Preferences;
  mode: Mode;
  selection: InkTarget[];
  append: boolean;
  blocked: boolean;
  dismiss(): void;
  back(): void;
  select(ids: string[]): void;
  previewCuts(cuts: CutPreview): void;
  draw(next: Feedback): void;
  failed(error: unknown, draft?: InkInput): void;
};
function inside(p: InkPoint, b: Box, r = 0) {
  return p[0] >= b.minX - r && p[1] >= b.minY - r && p[0] <= b.maxX + r && p[1] <= b.maxY + r;
}
function corner(p: InkPoint, b: Box, r: number): InkPoint | undefined {
  for (const x of [b.minX, b.maxX])
    for (const y of [b.minY, b.maxY])
      if (Math.hypot(x - p[0], y - p[1]) <= r)
        return [x === b.minX ? b.maxX : b.minX, y === b.minY ? b.maxY : b.minY];
}
function transform(start: InkPoint, end: InkPoint, anchor?: InkPoint): Transform {
  if (!anchor) return { scale: 1, dx: end[0] - start[0], dy: end[1] - start[1] };
  const u = start[0] - anchor[0],
    v = start[1] - anchor[1];
  const scale = Math.max(
    0.05,
    Math.min(20, ((end[0] - anchor[0]) * u + (end[1] - anchor[1]) * v) / (u * u + v * v || 1))
  );
  return { scale, dx: anchor[0] * (1 - scale), dy: anchor[1] * (1 - scale) };
}
function near(target: InkTarget, points: InkPoint[], r: number) {
  const b = target.bounds;
  let last = points[0];
  for (const p of points) {
    if (
      Math.max(last[0], p[0]) >= b.minX - r &&
      Math.min(last[0], p[0]) <= b.maxX + r &&
      Math.max(last[1], p[1]) >= b.minY - r &&
      Math.min(last[1], p[1]) <= b.maxY + r
    )
      return true;
    last = p;
  }
  return false;
}

// 限制每帧重建的折线长度，也为白板单次字段补丁的字节上限留出空间。
const maxCutPoints = 512;
function appendCut(cuts: InkCut[], { points, radius }: Pick<InkCut, "points" | "radius">) {
  const previous = cuts.at(-1);
  const end = previous?.points.at(-1);
  const next = cuts.slice();
  // 只有共享端点的相邻片段才能拼接，离开笔迹后折返不能凭空多擦一条直线。
  if (previous && end && end[0] === points[0][0] && end[1] === points[0][1]) {
    if (points.length === 1) return cuts;
    if (previous.points.length < maxCutPoints) {
      next.pop();
      points = previous.points.concat(points.slice(1));
    }
  }
  for (let i = 0; i < points.length; i += maxCutPoints - 1) {
    next.push(cutMask(points.slice(i, i + maxCutPoints), radius));
    if (i + maxCutPoints >= points.length) break;
  }
  return next;
}

function begin(board: Board, model: InkModel, state: State, e: InkPointer, start: InkPoint) {
  const { mode, prefs, selection } = state;
  const erase =
    mode === "eraser" || (e.pointerType === "pen" && (e.button === 5 || !!(e.buttons & 32)));
  const whole = erase && prefs.whole;
  const lasso = !erase && mode === "lasso";
  const camera = board.viewPort,
    zoom = camera.zoom;
  const page = model.page;
  const action = e.altKey ? "subtract" : e.shiftKey || state.append ? "add" : "replace";
  const box = selection.length ? boundsOf(selection) : undefined;
  const anchor = lasso && box ? corner(start, box, 10 / zoom) : undefined;
  const pivot = lasso && box ? rotationPivot(start, box, zoom) : undefined;
  const moving =
    !!pivot || (lasso && action === "replace" && box && (!!anchor || inside(start, box)));
  let stepped = e.shiftKey;
  function placement(): Transform {
    if (!pivot) return transform(start, last, anchor);
    const angle = (point: InkPoint) => Math.atan2(point[1] - pivot.y, point[0] - pivot.x);
    const delta = normalizeDegrees(((angle(last) - angle(start)) * 180) / Math.PI);
    return { scale: 1, dx: pivot.x, dy: pivot.y, angle: snapRotation(delta, stepped) };
  }

  let points: InkPoint[] = [];
  const tool = prefs.last;
  const style = activePen(prefs);
  const draft: InkInput | undefined =
    erase || lasso
      ? undefined
      : {
          id: crypto.randomUUID(),
          page,
          style,
          origin: start,
          pen: e.pointerType === "pen",
          motionScale: tool === "pen" && e.pointerType !== "pen" ? zoom : undefined,
          tool,
          rows: [],
        };
  const canCommit = draft ? board.captureWriteSession() : board.captureSubmission();
  const preview = draft
    ? model.engine.preview(tool, brushFor(tool, style, draft.motionScale), detailLevel(zoom))
    : null;
  let showingShape = false;
  const hold =
    draft && tool !== "high" && prefs.holdToShape
      ? createShapeHold(draft.rows, zoom, model.engine.fitShape, candidate => {
          showingShape = candidate !== null;
          if (candidate)
            state.draw({ draft, path: [shapePath(candidate, style.width, detailLevel(zoom))] });
        })
      : undefined;
  const diameter = prefs.whole ? 18 : prefs.diameter;
  const radius = diameter / (2 * zoom);
  const observed = erase || lasso ? model.visibleTargets(camera, radius) : [];
  const eraseHits = erase ? new Map<InkTarget, InkCut[]>() : undefined;
  const clipped: InkPoint[][] = [];
  let cutsChanged = false;
  let outside = false;
  let last = start,
    frame = 0;
  let windowBox: Box | undefined;
  let nearby = observed;
  // 只在离开当前小区域时重筛落笔快照。协作者后来写入的笔不参与这次擦除。
  function candidates(path: InkPoint[]) {
    if (observed.length < 256) return observed;
    const prior = windowBox;
    if (prior && path.every(point => inside(point, prior))) return nearby;
    const pad = 32 / zoom;
    const [x, y] = path[path.length - 1];
    const box = { minX: x - pad, maxX: x + pad, minY: y - pad, maxY: y + pad };
    // 快速横跨多个区域时保留整段，不能只查终点。
    if (!path.every(point => inside(point, box))) return observed;
    windowBox = box;
    nearby = observed.filter(
      ({ bounds }) =>
        bounds.minX - radius <= box.maxX &&
        bounds.maxX + radius >= box.minX &&
        bounds.minY - radius <= box.maxY &&
        bounds.maxY + radius >= box.minY
    );
    return nearby;
  }
  function collectHits(path: InkPoint[]) {
    if (!eraseHits || !path.length) return;
    for (const t of candidates(path)) {
      if ((whole && eraseHits.has(t)) || !near(t, path, radius)) continue;
      const match = model.contact(t, path, zoom, radius);
      if (!match || typeof match !== "object") continue;
      if (whole) {
        eraseHits.set(t, []);
        cutsChanged = true;
      } else {
        const previous = eraseHits.get(t) ?? [];
        const cuts = appendCut(previous, match);
        if (cuts !== previous) {
          eraseHits.set(t, cuts);
          cutsChanged = true;
        }
      }
    }
  }
  function flushEraser() {
    for (const path of clipped) collectHits(path);
    clipped.length = 0;
    collectHits(points);
    points.length = 0;
  }
  const feedback = () => {
    frame = 0;
    if (showingShape) return;
    if (draft && preview) state.draw({ draft, path: preview.update(draft.rows).parts });
    else if (moving) state.draw({ move: placement() });
    else if (eraseHits) {
      flushEraser();
      if (cutsChanged) {
        // 画板会复用等价投影，不能依赖渲染视图和命中视图的对象身份相同。
        const preview = new Map<string, InkCut[] | "whole">();
        for (const [target, cuts] of eraseHits) preview.set(target.node.id, whole ? "whole" : cuts);
        state.previewCuts(preview);
        cutsChanged = false;
      }
      state.draw({ point: outside ? undefined : last, erase, diameter });
    } else state.draw({ trace: points.slice() });
  };
  function add(p: InkPoint, event: InkPointer, leaving = false) {
    // 橡皮只检测新增轨迹，接上上一帧的末点以免快速移动时漏擦。
    if (erase && !outside && !points.length) points.push(last);
    last = p;
    stepped = event.shiftKey;
    if (draft) {
      const { rows } = draft;
      const x = p[0] - start[0],
        y = p[1] - start[1];
      const force = draft.pen ? event.pressure : -1;
      if (
        rows.at(-4) === x &&
        rows.at(-3) === y &&
        (event.type === "pointerup" || rows.at(-2) === force)
      )
        return;
      rows.push(x, y, force, Math.max(0, event.timeStamp - e.timeStamp, rows.at(-1) ?? 0));
      hold?.update();
      if (showingShape) return;
    } else if (points.at(-1)?.[0] !== p[0] || points.at(-1)?.[1] !== p[1]) points.push(p);
    if (erase) {
      outside = leaving;
      if (leaving) {
        // 越界只断开轨迹，返回后继续同一次擦除，直到松手才提交。
        clipped.push(points);
        points = [];
      }
    }
    if (!frame)
      frame = requestAnimationFrame(() => {
        try {
          feedback();
        } catch (error) {
          state.failed(error);
        }
      });
  }
  add(start, e);
  function end() {
    if (!canCommit() || page !== model.page) throw Error("页面或写入权限已变化");
    if (draft) {
      model.save(draft, draft.fitted ? undefined : preview?.update(draft.rows));
      return;
    }
    if (moving) {
      const { scale, dx, dy, angle } = placement();
      if (pivot ? !angle : scale === 1 && !dx && !dy) return;
      model.commit(
        selection,
        selection.map(({ node }) => {
          const g = node.geometry;
          return {
            type: "set_node",
            id: node.id,
            patch: {
              geometry:
                pivot && angle !== undefined
                  ? rotateBoxAround(g, pivot, angle, g.rotation)
                  : {
                      ...g,
                      x: g.x * scale + dx,
                      y: g.y * scale + dy,
                      width: g.width * scale,
                      height: g.height * scale,
                    },
            },
          };
        })
      );
    } else if (lasso) {
      const tap = points.every(p => Math.hypot(p[0] - start[0], p[1] - start[1]) * zoom <= 3);
      const hits: string[] = [];
      const boundary = tap ? undefined : createLasso(points);
      const path = tap ? [start] : points;
      for (const t of observed.slice().reverse()) {
        if (model.contact(t, path, zoom, undefined, boundary)) {
          hits.push(t.node.id);
          if (tap) break;
        }
      }
      const ids = adjustSelection(
        selection.map(t => t.node.id),
        hits,
        action
      );
      state.select(model.selected(ids, "input").map(t => t.node.id));
    } else if (eraseHits) {
      flushEraser();
      model.erase(eraseHits, whole);
      if (prefs.autoReturn && mode === "eraser" && eraseHits.size) state.back();
    }
  }
  return {
    id: e.pointerId,
    pen: e.pointerType === "pen",
    erase,
    get outside() {
      return outside;
    },
    camera,
    get last() {
      return last;
    },
    add,
    finish(reason: FinishReason) {
      cancelAnimationFrame(frame);
      const candidate = hold?.close();
      if (reason === "commit" && candidate && draft) {
        draft.rows = Array.from(candidate);
        draft.fitted = true;
      }
      try {
        if (reason === "commit" || reason === "interrupt") end();
        else if (draft && reason === "cancel" && e.pointerType !== "touch")
          state.failed(new Error("书写中断，原始输入已保留"), draft);
      } catch (error) {
        state.failed(error, draft);
      } finally {
        if (erase) state.previewCuts(null);
        preview?.close();
        state.draw({});
      }
    },
  };
}

// 捕获限于当前画板。跨边界的后续点不会被送到另一张纸或接成飞线。
export function installInput(
  el: HTMLElement,
  board: Board,
  model: InkModel,
  current: () => State,
  pointing = false
) {
  const laser = pointing ? createLaserTrail(el) : undefined;
  let active: ReturnType<typeof begin> | undefined;
  const abort = new AbortController();
  const signal = abort.signal;
  // 书写已由 Pointer Events 接管。Android 把快速划笔当作滚动时会吞掉紧接着的工具点击。
  if (model.binding.touchControls) {
    el.addEventListener(
      "touchstart",
      event => {
        if (event.cancelable) event.preventDefault();
      },
      { passive: false, signal }
    );
  }
  // iPad 普通单指触点直径可超过 60 CSS px。触控笔优先及双指取消仍独立生效。
  const maxFingerDiameter = model.binding.touchControls && isTouchWebKit ? 80 : 54;
  const isPalm = (e: InkPointer) => Math.max(e.width, e.height) > maxFingerDiameter;
  let nativePen = false;
  const { touches, startTouch, moveTouch } = createTouchNavigation(board);
  // 仅单指挪纸需要区分支撑手的轻微晃动。双指和落笔都不等待。
  let panStart: InkPoint | undefined;
  function clearTouches() {
    touches.clear();
    panStart = undefined;
  }
  function releaseTouch(id: number) {
    if (!touches.delete(id)) return;
    panStart = touches.values().next().value;
  }
  function finish(reason: FinishReason) {
    const previous = active;
    active = undefined;
    previous?.finish(reason);
    // 双指接管只取消临时笔迹，释放第一指会触发 lostpointercapture 并中断捏合。
    if (
      previous &&
      previous.id >= 0 &&
      !touches.has(previous.id) &&
      el.hasPointerCapture(previous.id)
    )
      el.releasePointerCapture(previous.id);
  }
  function pos(e: InkPointer): InkPoint {
    const b = el.getBoundingClientRect();
    return [e.clientX - b.left, e.clientY - b.top];
  }
  function world(p: InkPoint): InkPoint {
    const v = active?.camera ?? board.viewPort;
    return [v.minX + p[0] / v.zoom, v.minY + p[1] / v.zoom];
  }
  function navigate(e: InkPointer) {
    const id = e.pointerId;
    if (!touches.has(id)) return;
    const point = pos(e);
    if (model.binding.touchControls && touches.size === 1) {
      // 双指缩放后剩余的手指不能续写，也不能带着画布滑走。
      if (current().prefs.finger) {
        touches.set(id, point);
        return;
      }
      if (panStart) {
        if (Math.hypot(point[0] - panStart[0], point[1] - panStart[1]) <= 6) {
          touches.set(id, point);
          return;
        }
        touches.set(id, panStart);
        panStart = undefined;
      }
    }
    moveTouch(id, point);
  }
  function down(e: InkPointer) {
    const s = current();
    if (nativePen || s.blocked || !board.captureSubmission()()) return;
    if (e.pointerType === "touch") {
      if (
        active?.pen ||
        (laser?.pointer !== undefined && !touches.has(laser.pointer)) ||
        touches.size >= 2 ||
        isPalm(e)
      )
        return;
      if (e.pointerId >= 0) el.setPointerCapture(e.pointerId);
      const point = pos(e);
      startTouch(e.pointerId, point);
      panStart = touches.size === 1 ? point : undefined;
      if (touches.size > 1) {
        laser?.clear();
        finish("cancel");
        return;
      }
      if (!s.prefs.finger) return;
    } else if (e.pointerType === "pen") {
      clearTouches();
      if (active && !active.pen) finish("cancel");
    }
    if (active) return;
    el.closest<HTMLElement>("[data-whiteboard-root]")?.focus({ preventScroll: true });
    s.dismiss();
    if (e.pointerType !== "touch") el.setPointerCapture(e.pointerId);
    if (laser) {
      laser.start(e.pointerId, e.clientX, e.clientY);
      return;
    }
    try {
      active = begin(board, model, s, e, world(pos(e)));
    } catch (error) {
      s.failed(error);
    }
  }
  el.addEventListener(
    "pointerdown",
    e => {
      if (e.button !== 0 && e.button !== 5) return;
      e.preventDefault();
      e.stopPropagation();
      down(e);
    },
    { signal }
  );
  function move(e: InkPointer) {
    if (e.pointerType === "touch" && isPalm(e)) {
      cancel(e.pointerId);
      return;
    }
    if (laser) {
      e.stopPropagation?.();
      if (laser.pointer === e.pointerId) {
        laser.append(e.pointerId, e.clientX, e.clientY);
        if (touches.has(e.pointerId)) touches.set(e.pointerId, pos(e));
      } else if (touches.has(e.pointerId)) navigate(e);
      return;
    }
    if (active?.id !== e.pointerId) {
      if (!active && touches.has(e.pointerId)) {
        navigate(e);
      } else if (!active && current().mode === "eraser" && e.pointerType !== "touch") {
        const s = current(),
          point = world(pos(e)),
          diameter = s.prefs.whole ? 18 : s.prefs.diameter;
        const r = diameter / (board.viewPort.zoom * 2);
        const highlight = s.prefs.whole
          ? model
              .nearby(point[0], point[1], r)
              .filter(t => near(t, [point], r) && model.contact(t, [point], board.viewPort.zoom, r))
          : [];
        s.draw({ point, erase: true, diameter, highlight });
      }
      return;
    }
    e.stopPropagation?.();
    if (
      active.camera.zoom !== board.viewPort.zoom ||
      active.camera.minX !== board.viewPort.minX ||
      active.camera.minY !== board.viewPort.minY
    ) {
      finish(active.erase ? "cancel" : "interrupt");
      return;
    }
    const rect = el.getBoundingClientRect();
    if (e.pointerType === "touch") {
      touches.set(e.pointerId, [e.clientX - rect.left, e.clientY - rect.top]);
    }
    for (const step of [...(e.getCoalescedEvents?.() ?? []), e]) {
      let x = step.clientX - rect.left,
        y = step.clientY - rect.top;
      const outside = x < 0 || y < 0 || x > rect.width || y > rect.height;
      if (outside) {
        if (active.outside) continue;
        // 取笔尖轨迹与画板边界的首个交点，斜向越界也不会被拖到角落。
        const { zoom, minX, minY } = active.camera;
        const u = (active.last[0] - minX) * zoom,
          v = (active.last[1] - minY) * zoom;
        const t = Math.max(
          0,
          Math.min(
            1,
            x < 0 ? -u / (x - u) : x > rect.width ? (rect.width - u) / (x - u) : 1,
            y < 0 ? -v / (y - v) : y > rect.height ? (rect.height - v) / (y - v) : 1
          )
        );
        x = u + t * (x - u);
        y = v + t * (y - v);
      }
      active.add(world([x, y]), step, outside);
      if (outside && !active.erase) {
        finish("interrupt");
        break;
      }
    }
  }
  el.addEventListener("pointermove", move, { signal });
  function up(e: InkPointer) {
    if (laser?.pointer === e.pointerId) {
      e.stopPropagation?.();
      laser.append(e.pointerId, e.clientX, e.clientY);
      laser.end(e.pointerId);
      releaseTouch(e.pointerId);
      return;
    }
    // 短划可能只有按下和抬起，先按抬起位置结算再减去这个触点。
    if (e.pointerType === "touch") {
      if (isPalm(e)) return cancel(e.pointerId);
      if (!active) navigate(e);
    }
    if (active?.id === e.pointerId) move(e);
    releaseTouch(e.pointerId);
    if (active?.id === e.pointerId) finish("commit");
  }
  function cancel(id: number) {
    laser?.end(id, true);
    releaseTouch(id);
    if (active?.id === id) finish("cancel");
  }
  el.addEventListener("pointerup", up, { signal });
  for (const name of ["pointercancel", "lostpointercapture"] as const)
    el.addEventListener(name, e => cancel(e.pointerId), { signal });
  el.addEventListener(
    "pointerleave",
    () => {
      if (!active) current().draw({});
    },
    { signal }
  );
  const guard = (event: PointerEvent) => {
    if (
      (nativePen || (active?.pen && event.pointerId !== active.id)) &&
      event.pointerType === "touch"
    ) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  el.closest("[data-whiteboard-root]")?.addEventListener("pointerdown", guard as EventListener, {
    capture: true,
    signal,
  });
  window.addEventListener(
    "blur",
    () => {
      clearTouches();
      finish("cancel");
    },
    { signal }
  );
  return {
    finger(sample: FingerSample) {
      if (sample.phase === "cancel") return cancel(sample.id);
      const rect = el.getBoundingClientRect();
      const point: InkPointer = {
        type: "pointer" + sample.phase,
        pointerId: sample.id,
        pointerType: "touch",
        width: sample.diameter,
        height: sample.diameter,
        pressure: 0,
        timeStamp: sample.time,
        clientX: rect.left + sample.x * rect.width,
        clientY: rect.top + sample.y * rect.height,
        button: 0,
        buttons: sample.phase === "up" ? 0 : 1,
        altKey: false,
        shiftKey: false,
      };
      if (sample.phase === "down") down(point);
      else if (sample.phase === "move") move(point);
      else up(point);
    },
    contact(down: boolean) {
      nativePen = down;
      if (down) {
        // Pencil 接管时，之前的手指预览不应成为另一笔。
        clearTouches();
        finish("takeover");
      }
    },
    get inContact() {
      return nativePen || !!active;
    },
    cancelErase() {
      if (active?.erase) finish("cancel");
    },
    dispose() {
      laser?.dispose();
      abort.abort();
      clearTouches();
      finish("cancel");
    },
  };
}
