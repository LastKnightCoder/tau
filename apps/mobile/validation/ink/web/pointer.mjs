import { projection, toContent } from "./viewport.mjs";

// WebView 对照组。触点所有权由落笔决定，非所属触点的取消不能中断正在书写的笔。
export function attachPointer(editor, done, failed, { count = () => {}, onStart } = {}) {
  const canvas = editor.canvas;
  let draft, raf;
  let sequence = 0;
  let lastPen = -Infinity;
  function cancel(reason = "interrupted") {
    cancelAnimationFrame(raf);
    raf = 0;
    if (!draft) return;
    count(draft.pen ? "penInterrupted" : "otherInterrupted");
    if (draft.tool === "high") {
      editor.endMarkerPreview();
      editor.restoreMarker();
    }
    draft = null;
    editor.hidden = null;
    count(reason);
    editor.paint();
  }
  function add(event) {
    function push(e) {
      const rows = draft.rows;
      const elapsed = e.timeStamp - draft.start;
      // 合并批次可能重叠。把旧点的时间抬到当前帧会在笔迹里画出一次折返。
      if (elapsed < (rows.at(-1) ?? 0)) {
        count("priorSample");
        return;
      }
      if (draft.pen) lastPen = Math.max(lastPen, e.timeStamp);
      const pressure =
        e.pointerType === "pen" && Number.isFinite(e.pressure)
          ? Math.min(1, Math.max(0, e.pressure))
          : -1;
      const [px, py] = toContent(draft.view, e.clientX, e.clientY);
      if (
        rows.at(-1) === elapsed &&
        rows.at(-4) === px &&
        rows.at(-3) === py &&
        rows.at(-2) === pressure
      )
        return;
      rows.push(px, py, pressure, elapsed);
    }
    if (event.type === "pointermove") {
      for (const e of event.getCoalescedEvents?.() ?? []) push(e);
    }
    push(event);
  }
  canvas.onpointerdown = e => {
    if (editor.page?.pan || editor.suspended) return;
    const pen = e.pointerType === "pen";
    const palm = e.pointerType === "touch" && e.timeStamp - lastPen < 350;
    if (!pen && (!e.isPrimary || draft?.pen || editor.penOnly || palm)) {
      count("ignored");
      return;
    }
    if (draft) {
      if (
        (draft.pen === pen && e.timeStamp < draft.start) ||
        (draft.id !== e.pointerId && (!pen || draft.pen))
      ) {
        count("ignored");
        return;
      }
      cancel(pen && !draft.pen ? "preempted" : "interrupted");
    }
    if (e.cancelable) e.preventDefault();
    onStart?.();
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      count("captureMiss");
    }
    draft = {
      pen,
      sequence: ++sequence,
      type: e.pointerType,
      id: e.pointerId,
      rows: [],
      start: e.timeStamp,
      view: projection(editor),
      source: pen ? "笔" : e.pointerType === "touch" ? "触摸" : "鼠标",
    };
    count(pen ? "penDown" : "otherDown");
    count("down");
    add(e);
    draft.tool = editor.operation(draft.rows[0], draft.rows[1]);
    draft.radius = editor.radii?.[draft.tool];
    if (draft.tool !== "move" && draft.tool !== "lasso") editor.selected.clear();
    if (draft.tool === "high") preview();
    else queuePreview();
  };
  function queuePreview() {
    if (!raf) raf = requestAnimationFrame(preview);
  }
  function preview() {
    raf = 0;
    if (!draft) return;
    try {
      if (draft.tool === "high") {
        const offset = draft.previewOffset ?? 0;
        if (draft.rows.length > offset) editor.previewHighlighter(draft.rows, offset);
        draft.previewOffset = draft.rows.length;
        return;
      }
      const incremental =
        draft.tool === "erase" || draft.tool === "remove" || draft.tool === "lasso";
      const rows = incremental ? draft.rows.slice(draft.previewOffset ?? 0) : draft.rows;
      editor.gesture(rows, draft.source, draft.tool, {
        preview: true,
        continuous: draft.previewOffset !== undefined,
        frame: draft.view,
        radius: draft.radius,
      });
      if (incremental) draft.previewOffset = draft.rows.length - 4;
    } catch (error) {
      cancel("previewError");
      failed(error);
    }
  }
  // WebKit 在快速连写时可能将第二次接触交给双击或滚动手势。
  canvas.ontouchstart = e => {
    if (!editor.page?.pan && !editor.suspended && e.cancelable) e.preventDefault();
  };
  // 同一个系统编号可连续用于两笔，迟到的取消或尾包仍属于前一次接触。
  function owns(e) {
    if (!draft || draft.id !== e.pointerId || draft.type !== e.pointerType) return false;
    if (e.timeStamp >= draft.start) return true;
    count("priorEvent");
    return false;
  }
  // 捕获失败时，越界的移动事件仍会经过当前文档。
  canvas.ownerDocument.addEventListener(
    "pointermove",
    e => {
      if (!owns(e)) return;
      add(e);
      queuePreview();
    },
    true
  );
  function release(e) {
    if (!owns(e)) return;
    if (e.type === "pointercancel") {
      if (draft.pen) lastPen = Math.max(lastPen, e.timeStamp);
      cancel("cancelled");
      return;
    }
    add(e);
    const { rows, source, tool, start, sequence: id, view: frame, radius } = draft;
    cancelAnimationFrame(raf);
    raf = 0;
    draft = null;
    count(source === "笔" ? "penUp" : "otherUp");
    count("up");
    if (tool === "high") {
      editor.endMarkerPreview();
      editor.restoreMarker();
    }
    done(rows, source, tool, { channel: "web", id, startMs: start, frame, radius });
  }
  // WebKit 在捕获失败或被系统转移时可能把抬笔发到同一页面的其他元素。
  canvas.ownerDocument.addEventListener("pointerup", release, true);
  canvas.ownerDocument.addEventListener("pointercancel", release, true);
  canvas.ownerDocument.addEventListener("visibilitychange", () => {
    if (canvas.ownerDocument.hidden) {
      cancel("background");
      editor.releaseCaches?.();
    } else if (!editor.presented || editor.selected.size) editor.paint();
  });
  return {
    cancel,
    get active() {
      return !!draft;
    },
  };
}
