import { expect, it, vi } from "vitest";
import { failedInputs } from "./failed-inputs";
import Board from "../Board";
import { BOARD_TO_CONTAINER } from "../constants/map";
import { installInput, nativeStrokePoints } from "./input";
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
  const { board, input, touch, pen, drafts, dispose } = handwrite(false);
  try {
    pen("down");
    input.contact(true);
    pen("cancel");
    input.contact(false);
    expect(drafts).toEqual([]);
    input.contact(true);
    pen("down");
    pen("cancel");
    expect(drafts).toEqual([]);
    touch("down", 1, 20);
    input.contact(false);
    touch("move", 1, 125);
    touch("up", 1, 125);
    expect(board.viewPort.minX).toBe(0);
    pen("down");
    pen("move", 80);
    pen("cancel");
    expect(drafts.map(d => d.rows.filter((_, i) => i % 4 === 0))).toEqual([[0, 60]]);
  } finally {
    dispose();
  }
});

// 双指接管必须保留第一指的捕获，否则浏览器会先发 lostpointercapture，后续捏合只剩一个点。
function handwrite(finger: boolean) {
  const board = new Board(
    [],
    { minX: 0, minY: 0, width: 800, height: 600, zoom: 1 },
    { selectedElements: [], selectArea: null }
  );
  const el = document.createElement("div");
  Object.defineProperties(el, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
  el.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
  BOARD_TO_CONTAINER.set(board, el);
  const captures = new Set<number>();
  el.setPointerCapture = id => {
    captures.add(id);
  };
  el.hasPointerCapture = id => captures.has(id);
  el.releasePointerCapture = id => {
    if (captures.delete(id))
      el.dispatchEvent(Object.assign(new Event("lostpointercapture"), { pointerId: id }));
  };
  const saved: InkInput[] = [];
  const drafts: InkInput[] = [];
  const prefs = { ...readPreferences(), finger };
  const engine: Pick<InkModel["engine"], "preview"> = { preview: vi.fn() };
  const model = {
    page: "page",
    binding: { touchControls: true },
    engine,
    save(draft: InkInput) {
      saved.push(draft);
    },
  };
  const input = installInput(el, board, model as InkModel, () => ({
    prefs,
    mode: "pen",
    selection: [],
    append: false,
    blocked: false,
    dismiss: vi.fn(),
    back: vi.fn(),
    select: vi.fn(),
    previewCuts: vi.fn(),
    draw: vi.fn(),
    failed(reason, draft) {
      if (!draft || !draft.pen) throw reason;
      drafts.push(draft);
    },
  }));
  function pen(phase: "down" | "move" | "cancel", clientX = 20) {
    el.dispatchEvent(
      Object.assign(new MouseEvent("pointer" + phase, { clientX, clientY: 30 }), {
        pointerType: "pen",
        pointerId: 3,
        pressure: 0.25,
        width: 1,
        height: 1,
      })
    );
  }
  function touch(phase: "down" | "move" | "up" | "cancel", id: number, x: number, diameter = 32) {
    if (id < 0) return input.finger({ phase, id, x: x / 800, y: 0.5, diameter, time: 1 });
    el.dispatchEvent(
      Object.assign(new MouseEvent("pointer" + phase, { clientX: x, clientY: 300 }), {
        pointerId: id,
        pointerType: "touch",
        width: diameter,
        height: diameter,
      })
    );
    if (phase === "cancel" || phase === "up") el.releasePointerCapture(id);
  }
  return {
    board,
    input,
    touch,
    pen,
    drafts,
    saved,
    dispose: () => {
      input.dispose();
      BOARD_TO_CONTAINER.delete(board);
      board.destroy();
    },
  };
}

it.each([-1, 1])("手写时单指轻触不挪纸，抬笔立即平移并收齐最后一段，触点通道 %i", id => {
  const { board, input, touch, saved, dispose } = handwrite(false);
  try {
    input.contact(true);
    touch("down", id, 90);
    input.contact(false);
    touch("up", id, 180);
    touch("down", id, 100);
    touch("move", id, 103);
    expect(board.viewPort.minX).toBe(0);
    touch("move", id, 160);
    expect(board.viewPort.minX).toBe(-60);
    touch("up", id, 180);
    expect(board.viewPort.minX).toBe(-80);
    touch("down", id, 200);
    touch("up", id, 170);
    expect(board.viewPort.minX).toBe(-50);
    expect(saved).toEqual([]);
  } finally {
    dispose();
  }
});

it.each([-1, 1])("双指以接管时的指间距缩放，剩下的手指不续写，触点通道 %i", id => {
  const { board, touch, saved, dispose } = handwrite(true);
  try {
    touch("down", id, 80);
    touch("move", id, 160);
    touch("down", 2 * id, 320);
    touch("move", 2 * id, 480);
    expect(board.viewPort.zoom).toBeCloseTo(2);
    expect(board.viewPort.minX).toBeCloseTo(80);
    expect(board.viewPort.minY).toBeCloseTo(150);
    touch("up", 2 * id, 480);
    touch("move", id, 210);
    touch("up", id, 240);
    expect(board.viewPort.minX).toBeCloseTo(80);
    expect(saved).toEqual([]);
    touch("down", id, 300);
    touch("up", id, 320);
    expect(saved.map(draft => draft.origin)).toEqual([[230, 300]]);
  } finally {
    dispose();
  }
});

it.each([false, true])("掌触不占导航名额，接触面变大后不留下笔迹或位移，手指书写 %s", finger => {
  const { board, touch, saved, dispose } = handwrite(finger);
  try {
    touch("down", -1, 300, 105);
    touch("down", -2, 130);
    touch("move", -2, 230, 100);
    touch("up", -2, 250);
    expect(saved).toEqual([]);
    expect(board.viewPort).toMatchObject({ minX: 0, zoom: 1 });
    touch("down", -3, 100);
    touch("down", -4, 300);
    touch("move", -3, 150);
    touch("move", -4, 350);
    expect(board.viewPort.minX).toBeCloseTo(-50);
    expect(board.viewPort.zoom).toBeCloseTo(1);
    touch("cancel", -3, 150);
    touch("cancel", -4, 350);
    expect(saved).toEqual([]);
  } finally {
    dispose();
  }
});

// 同一帧双指平移会拆成两个移动事件。先到的手指让间距触及缩放上限时，后到的手指不能把画布缩小。
it("达到缩放上限后双指平移保持倍率和两指下的原坐标", () => {
  const { board, touch, dispose } = handwrite(false);
  try {
    touch("down", -1, 100);
    touch("down", -2, 200);
    touch("move", -2, 500);
    const zoom = board.viewPort.zoom;
    const x = board.viewPort.minX + 300 / zoom;
    touch("move", -2, 560);
    touch("move", -1, 160);
    expect(board.viewPort.zoom).toBeCloseTo(zoom);
    expect(board.viewPort.minX + 360 / zoom).toBeCloseTo(x);
  } finally {
    dispose();
  }
});

// 捏合后在原生布局回执到达前落笔，曾导致首笔的起点和长度都翻倍。
it("旧布局采样按落笔视口还原，压力和时间不参与缩放", () => {
  const camera = { minX: 100, minY: 175, width: 400, height: 300, zoom: 2 };
  const early = nativeStrokePoints(
    new Float32Array([320, 350, 0.25, 0, 410, 310, 0.75, 12]),
    1,
    camera
  );
  const settled = nativeStrokePoints(
    new Float32Array([160, 175, 0.25, 0, 205, 155, 0.75, 12]),
    2,
    camera
  );
  expect(early).toEqual(settled);
  expect(early.origin).toEqual([260, 350]);
  expect(early.rows.slice(4)).toEqual([45, -20, 0.75, 12]);
});
