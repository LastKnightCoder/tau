import { view } from "../../../../../packages/ink/validation/paper.mjs";

// WebView 对照组。触点所有权由落笔决定，非所属触点的取消不能中断正在书写的笔。
export function attachPointer(editor, done, failed, count = () => {}) {
  const canvas = editor.canvas;
  let draft, raf;
  function cancel(reason = "interrupted") {
    cancelAnimationFrame(raf);
    raf = 0;
    if (!draft) return;
    draft = null;
    count(reason);
    editor.paint();
  }
  function add(event) {
    const { scale, x, y } = draft.view;
    const rect = draft.rect;
    function push(e) {
      const pressure =
        e.pointerType === "pen" && Number.isFinite(e.pressure)
          ? Math.min(1, Math.max(0, e.pressure))
          : -1;
      const elapsed = Math.max(draft.rows.at(-1) ?? 0, e.timeStamp - draft.start);
      const px = (e.clientX - rect.left - x) / scale,
        py = (e.clientY - rect.top - y) / scale;
      const rows = draft.rows;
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
    const pen = e.pointerType === "pen";
    if (!pen && (!e.isPrimary || draft?.pen)) {
      count("ignored");
      return;
    }
    if (draft) {
      if (!pen && draft.id !== e.pointerId) {
        count("ignored");
        return;
      }
      cancel(pen && !draft.pen ? "preempted" : "interrupted");
    }
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      count("captureMiss");
    }
    draft = {
      pen,
      id: e.pointerId,
      rows: [],
      start: e.timeStamp,
      rect: canvas.getBoundingClientRect(),
      view: view(canvas),
      source: pen ? "笔" : e.pointerType === "touch" ? "触摸" : "鼠标",
    };
    count("down");
    add(e);
    draft.tool = editor.operation(draft.rows[0], draft.rows[1]);
    if (draft.tool !== "move") editor.selected.clear();
    queuePreview();
  };
  function queuePreview() {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      if (!draft) return;
      try {
        editor.gesture(draft.rows, draft.source, draft.tool, true);
      } catch (error) {
        cancel("previewError");
        failed(error);
      }
    });
  }
  canvas.onpointermove = e => {
    if (draft?.id !== e.pointerId) return;
    add(e);
    queuePreview();
  };
  function release(e) {
    if (draft?.id !== e.pointerId) return;
    if (e.type === "pointercancel") {
      cancel("cancelled");
      return;
    }
    add(e);
    const { rows, source, tool } = draft;
    cancelAnimationFrame(raf);
    raf = 0;
    draft = null;
    count("up");
    done(rows, source, tool);
  }
  // WebKit 在捕获失败或被系统转移时可能把抬笔发到同一页面的其他元素。
  canvas.ownerDocument.addEventListener("pointerup", release, true);
  canvas.ownerDocument.addEventListener("pointercancel", release, true);
  canvas.ownerDocument.addEventListener("visibilitychange", () => {
    if (canvas.ownerDocument.hidden) cancel("background");
  });
  return cancel;
}
