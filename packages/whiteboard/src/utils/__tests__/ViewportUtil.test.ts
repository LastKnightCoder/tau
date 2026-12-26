import { describe, expect, it, vi } from "vitest";
import Board from "../../Board";
import { BOARD_TO_CONTAINER } from "../../constants/map";
import { ArrowPlugin } from "../../plugins/ArrowPlugin";
import { MindPlugin } from "../../plugins/MindPlugin";
import { ViewPortTransforms } from "../../transforms";
import { observeViewport } from "../observeViewport";
import type { BoardElement } from "../../types";
const visibleInViewport = (element: BoardElement, viewPort: Board["viewPort"]) => {
  const board = new Board([element], viewPort, { selectedElements: [], selectArea: null }, [
    new ArrowPlugin(),
  ]);
  try {
    return board.filterElementsInViewport([element], 0).length > 0;
  } finally {
    board.destroy();
  }
};

const viewPort = {
  minX: 100,
  minY: 100,
  width: 500,
  height: 400,
  zoom: 1,
};

describe("ViewportUtil", () => {
  it("容器首次有尺寸时，导图空隙和折叠节点不阻止全览，后续调整窗口不抢走视角", () => {
    let resize!: () => void;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          resize = callback;
        }
        observe = vi.fn();
        disconnect = vi.fn();
      }
    );
    const node = { type: "mind-node", width: 100, height: 40, children: [] };
    const root = {
      ...node,
      id: "root",
      x: -1200,
      y: -600,
      isLeftFold: true,
      children: [
        { ...node, id: "hidden", direction: "left", x: 100, y: 100 },
        { ...node, id: "right", direction: "right", x: 1800, y: 900 },
      ],
    };
    const board = new Board([root], viewPort, { selectedElements: [], selectArea: null }, [
      new MindPlugin(),
    ]);
    const container = document.createElement("div");
    BOARD_TO_CONTAINER.set(board, container);
    const stop = observeViewport(board, container, { read: () => undefined, write: vi.fn() });
    try {
      Object.defineProperties(container, {
        clientWidth: { value: 800, configurable: true },
        clientHeight: { value: 600 },
      });
      resize();
      expect(board.viewPort.minX).toBeLessThanOrEqual(-1200);
      expect(board.viewPort.minX + board.viewPort.width).toBeGreaterThanOrEqual(1900);
      ViewPortTransforms.moveViewPort(board, 5000, 5000);
      Object.defineProperty(container, "clientWidth", { value: 900, configurable: true });
      resize();
      expect(board.viewPort.minX).toBe(5000);
      // 平板收窄分屏后仍能看见原先居中的书写点。
      const center = board.viewPort.minX + board.viewPort.width / 2;
      Object.defineProperty(container, "clientWidth", { value: 343 });
      ViewPortTransforms.onContainerResize(board, "center");
      expect(board.viewPort.minX + board.viewPort.width / 2).toBeCloseTo(center);
    } finally {
      stop();
      BOARD_TO_CONTAINER.delete(board);
      board.destroy();
      vi.unstubAllGlobals();
    }
  });

  it("handwrite should use x/y/width/height instead of normalized points", () => {
    const handwrite = {
      id: "handwrite-1",
      type: "handwrite",
      x: 220,
      y: 180,
      width: 120,
      height: 80,
      points: [
        { x: 0.1, y: 0.2, pressure: 0.5 },
        { x: 0.8, y: 0.7, pressure: 0.6 },
      ],
      outline: [],
      style: {},
    };

    const visible = visibleInViewport(handwrite, viewPort);
    expect(visible).toBe(true);
  });

  it("handwrite outside viewport should not be visible", () => {
    const handwrite = {
      id: "handwrite-2",
      type: "handwrite",
      x: 2000,
      y: 2000,
      width: 120,
      height: 80,
      points: [
        { x: 0.2, y: 0.3, pressure: 0.4 },
        { x: 0.7, y: 0.9, pressure: 0.7 },
      ],
      outline: [],
      style: {},
    };

    const visible = visibleInViewport(handwrite, viewPort);
    expect(visible).toBe(false);
  });

  it("arrow should continue using points bounding box", () => {
    const arrow = {
      id: "arrow-1",
      type: "arrow",
      x: 3000,
      y: 3000,
      width: 10,
      height: 10,
      lineType: "straight",
      source: { marker: "none" },
      target: { marker: "arrow" },
      points: [
        { x: 150, y: 180 },
        { x: 260, y: 260 },
      ],
      lineWidth: 2,
    };

    const visible = visibleInViewport(arrow, viewPort);
    expect(visible).toBe(true);
  });

  it("arrow without points should be treated as invisible", () => {
    const arrow = {
      id: "arrow-2",
      type: "arrow",
      x: 120,
      y: 140,
      width: 10,
      height: 10,
      lineType: "straight",
      source: { marker: "none" },
      target: { marker: "arrow" },
      points: [],
      lineWidth: 2,
    };

    const visible = visibleInViewport(arrow, viewPort);
    expect(visible).toBe(false);
  });
});
