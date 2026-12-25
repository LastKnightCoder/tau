import { expect, it, vi } from "vitest";
import { failedInputs } from "./failed-inputs";
import Board from "../Board";
import { BOARD_TO_CONTAINER } from "../constants/map";
import { installInput } from "./input";
import { readPreferences } from "./preferences";
import type { InkInput, InkModel } from "./model";

function stroke(id: string): InkInput {
  return {
    id,
    tool: "pen",
    style: { color: "neutral", width: 3, opacity: 1, response: 1 },
    pen: true,
    origin: [0, 0],
    page: "page",
    rows: [1, 2, 0.5, 0],
  };
}

// 分屏同一帧失败的两笔曾相互覆盖。重试期间还能收到原生视图迟到的抬笔。
it("只移除已确认的笔，保留另一视图和切页后到达的失败笔", () => {
  const original = failedInputs("personal", "page");
  const other = failedInputs("personal", "page");
  const unsubscribe = original.subscribe(() => undefined);
  original.append(stroke("a"));
  other.append(stroke("b"));
  unsubscribe();
  original.append(stroke("c"));
  other.remove(new Set(["a"]));
  const reopened = failedInputs("personal", "page");
  expect(reopened.current().drafts).toEqual([stroke("b"), stroke("c")]);
  expect(failedInputs("room", "page").current().drafts).toEqual([]);
  expect(failedInputs("personal", "other-page").current().drafts).toEqual([]);
  reopened.remove(new Set(["b", "c"]));
});

it("临时存储写满时切回原页仍能取回笔迹，移除失败也不会重新认领旧稿", () => {
  const queue = failedInputs("full", "page");
  queue.append(stroke("a"));
  const storage = window.sessionStorage;
  vi.stubGlobal("sessionStorage", {
    getItem: storage.getItem.bind(storage),
    setItem() {
      throw new Error("full");
    },
    removeItem() {
      throw new Error("read-only");
    },
  });
  try {
    queue.append(stroke("b"));
    const reopened = failedInputs("full", "page");
    expect(reopened.current().volatile).toBe(true);
    expect(reopened.current().drafts).toEqual([stroke("a"), stroke("b")]);
    reopened.remove(new Set(["a", "b"]));
    expect(failedInputs("full", "page").current().drafts).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
    queue.remove(new Set(["a", "b"]));
  }
});

// iPad 把同一次 Pencil 落笔交给两条通道时，Web 的单点草稿曾阻塞后续全部书写。
it("原生接管不会重复造稿，网页收到独立笔输入时仍可保全中断的笔", () => {
  const board = new Board(
    [],
    { minX: 0, minY: 0, width: 800, height: 600, zoom: 1 },
    { selectedElements: [], selectArea: null }
  );
  const el = document.createElement("div");
  el.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
  el.setPointerCapture = () => {};
  el.hasPointerCapture = () => false;
  const emit = (type: string, pointerType = "pen", clientX = 20) => {
    el.dispatchEvent(
      Object.assign(new MouseEvent(type, { clientX, clientY: 30 }), {
        pointerType,
        pointerId: 1,
        pressure: 0.25,
        width: 1,
        height: 1,
      })
    );
  };
  const drafts: InkInput[] = [];
  // 只驱动输入交接和取消，预览不需要分配 WASM 画布。
  const engine: Pick<InkModel["engine"], "preview"> = { preview: vi.fn() };
  const model = { page: "page", binding: { touchControls: true }, engine };

  const input = installInput(el, board, model as InkModel, () => ({
    prefs: { ...readPreferences(), finger: false },
    mode: "pen",
    selection: [],
    append: false,
    blocked: false,
    dismiss() {},
    back() {},
    select() {},
    previewCuts() {},
    draw() {},
    failed(error, draft) {
      if (!draft) throw error;
      drafts.push(draft);
    },
  }));
  try {
    emit("pointerdown");
    input.contact(true);
    emit("pointercancel");
    input.contact(false);
    expect(drafts).toEqual([]);
    input.contact(true);
    emit("pointerdown");
    emit("pointercancel");
    expect(drafts).toEqual([]);
    input.contact(false);
    emit("pointerdown", "touch");
    emit("pointermove", "touch", 125);
    emit("pointerup", "touch", 125);
    expect(board.viewPort.minX).toBe(0);
    emit("pointerdown");
    emit("pointermove", "pen", 80);
    emit("pointercancel");
    expect(drafts.map(d => d.rows.filter((_, i) => i % 4 === 0))).toEqual([[0, 60]]);

    // 原生画布接笔后，支撑手不能推走画布，第二根手指仍可接管缩放。
    BOARD_TO_CONTAINER.set(board, el);
    const finger = (phase: "down" | "move" | "up" | "cancel", id: number, x: number) =>
      input.finger({ phase, id, x, y: 0.5, time: 1, diameter: 32 });
    finger("down", -1, 0.1);
    finger("move", -1, 0.2);
    expect(board.viewPort.minX).toBe(0);
    finger("down", -2, 0.4);
    finger("move", -2, 0.6);
    expect(board.viewPort.zoom).toBeCloseTo(2);
    finger("up", -2, 0.6);
    finger("cancel", -1, 0.2);
  } finally {
    BOARD_TO_CONTAINER.delete(board);
    input.dispose();
    board.destroy();
  }
});
