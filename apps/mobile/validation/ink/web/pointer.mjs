import { view } from "../../../../../packages/ink/validation/paper.mjs";

// WebView 对照组。原生组单独采集，同一动作只由一个入口接收。
export function attachPointer(editor, done, failed) {
  const canvas = editor.canvas;
  let draft, raf;
  function cancel() {
    cancelAnimationFrame(raf);
    raf = 0;
    if (draft) editor.paint();
    draft = null;
  }
  function add(event) {
    const { scale, x, y } = view(canvas);
    const rect = canvas.getBoundingClientRect();
    const batch = event.getCoalescedEvents?.();
    for (const e of batch?.length ? batch : [event]) {
      const pressure = e.pointerType === "pen" ? e.pressure : -1;
      const elapsed = Math.max(draft.rows.at(-1) ?? 0, e.timeStamp - draft.start);
      draft.rows.push(
        (e.clientX - rect.left - x) / scale,
        (e.clientY - rect.top - y) / scale,
        pressure,
        elapsed
      );
    }
  }
  canvas.onpointerdown = e => {
    if (draft || !e.isPrimary) {
      cancel();
      return;
    }
    canvas.setPointerCapture(e.pointerId);
    draft = {
      id: e.pointerId,
      rows: [],
      source: e.pointerType === "pen" ? "笔" : e.pointerType === "touch" ? "触摸" : "鼠标",
      start: e.timeStamp,
    };
    add(e);
    draft.tool = editor.operation(draft.rows[0], draft.rows[1]);
    if (draft.tool !== "move") editor.selected.clear();
  };
  canvas.onpointermove = e => {
    if (draft?.id !== e.pointerId) return;
    add(e);
    if (!raf)
      raf = requestAnimationFrame(() => {
        raf = 0;
        try {
          editor.gesture(draft.rows, draft.source, draft.tool, true);
        } catch (error) {
          cancel();
          failed(error);
        }
      });
  };
  canvas.onpointerup = e => {
    if (draft?.id !== e.pointerId) return;
    add(e);
    const { rows, source, tool } = draft;
    cancelAnimationFrame(raf);
    raf = 0;
    draft = null;
    done(rows, source, tool);
  };
  canvas.onpointercancel = cancel;
  canvas.onlostpointercapture = e => {
    if (draft?.id === e.pointerId) cancel();
  };
  return cancel;
}
