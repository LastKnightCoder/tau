import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { localEngine } from "@embedpdf/engine/portable";
import { interactionPlugin, InteractionToken } from "@embedpdf/react/interaction";
import { createKernel, DocumentScope, KernelProvider } from "@embedpdf/react/runtime";
import { SelectionToken } from "@embedpdf/plugin-selection/contract/host";
import { SelectionLayer, selectionPlugin } from "@embedpdf/react/selection";
import { Stage, stagePlugin, StageToken } from "@embedpdf/react/stage";
import { PdfTouchSelection, type PdfToolbarPosition } from "../reader/PdfTouchSelection";

async function openTextPdf() {
  const engine = localEngine({ defaultFallbackFonts: false });
  const kernel = createKernel({
    engine,
    plugins: [
      interactionPlugin(),
      selectionPlugin(),
      stagePlugin({ zoom: { level: 1 }, zoomGestures: true, panFallback: true, responsive: [] }),
    ],
  });
  await kernel.start();
  const content = "BT /F1 14 Tf 40 390 Td (alpha beta gamma) Tj 0 -54 Td (delta epsilon) Tj ET";
  const bytes = new TextEncoder().encode(`%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Count 2/Kids[3 0 R 4 0 R]>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 480]/Resources<</Font<</F1 5 0 R>>>>/Contents 6 0 R>>endobj
4 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 480]/Resources<</Font<</F1 5 0 R>>>>/Contents 6 0 R>>endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
6 0 obj<</Length ${content.length}>>stream
${content}
endstream
endobj
trailer<</Root 1 0 R>>
%%EOF`);
  const { document } = await kernel.documents.open({ kind: "bytes", bytes });
  if (document.status !== "ready") throw new Error("PDF 未就绪");
  const selection = kernel.capability(SelectionToken);
  const pages = kernel.documents.listPages(document.id);
  await Promise.all(pages.map(page => selection.ensureLoaded(page.ref)));
  const stage = kernel.capability(StageToken);
  return { kernel, engine, selection, stage, id: document.id };
}

let pdf: Awaited<ReturnType<typeof openTextPdf>>;
let host: HTMLDivElement;
let root: Root;
let position: PdfToolbarPosition;
let surface: HTMLElement;
let handles: HTMLElement;

beforeEach(async () => {
  vi.stubGlobal("Worker", undefined);
  vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: false }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = () => undefined;
      disconnect = () => undefined;
    }
  );
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(420);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(460);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 420, 460)
  );
  pdf = await openTextPdf();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.useFakeTimers();
  act(() =>
    root.render(
      <KernelProvider kernel={pdf.kernel}>
        <DocumentScope id={pdf.id}>
          <Stage
            overlay={
              <div
                ref={node => {
                  if (node) handles = node;
                }}
              >
                <PdfTouchSelection
                  onToolbarPosition={value => {
                    position = value;
                  }}
                />
              </div>
            }
          >
            {() => <SelectionLayer />}
          </Stage>
        </DocumentScope>
      </KernelProvider>
    )
  );
  surface = host.firstElementChild as HTMLElement;
});

afterEach(async () => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  await pdf.kernel.destroy();
  await pdf.engine.destroy();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Point = { x: number; y: number };
function at(x: number, y = 85, page = 0) {
  const point = pdf.stage.pageToViewport(page, { x, y });
  if (!point) throw new Error("PDF 页未排版");
  return point;
}
function touch(
  phase: "down" | "move" | "up" | "cancel",
  point: Point,
  id = 1,
  target: Element = surface
) {
  const event = new MouseEvent(`pointer${phase}`, {
    bubbles: true,
    cancelable: true,
    clientX: point.x,
    clientY: point.y,
  });
  Object.defineProperties(event, { pointerId: { value: id }, pointerType: { value: "touch" } });
  act(() => {
    target.dispatchEvent(event);
  });
}
function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

it("长按后不松手可反向扩选、跨行，松手才恢复批注栏", async () => {
  const beta = at(87);
  touch("down", beta);
  advance(600);
  expect(await pdf.selection.readText()).toBe("beta");
  expect(position).toBe("hidden");
  touch("move", at(42));
  expect(await pdf.selection.readText()).toBe("alpha beta");
  touch("move", at(69, 139));
  expect(position).toBe("hidden");
  touch("up", at(69, 139));
  expect((await pdf.selection.readText()).replace(/\s+/g, " ")).toBe("beta gamma delta");
  expect(position).not.toBe("hidden");
});

it("松手后可分别拖动首尾手柄，不带动页面", async () => {
  const beta = at(87);
  const before = pdf.stage.getCamera();
  touch("down", beta);
  advance(600);
  touch("up", beta);
  const drag = (side: "start" | "end", from: Point, to: Point) => {
    const bar = handles.firstElementChild;
    const handle = side === "start" ? bar?.firstElementChild : bar?.lastElementChild;
    if (!handle) throw new Error("松手后缺少选区手柄");
    touch("down", from, 1, handle);
    touch("move", to, 1, handle);
    expect(position).toBe("hidden");
    touch("up", to, 1, handle);
    expect(position).not.toBe("hidden");
  };
  drag("start", at(77), at(42));
  expect(await pdf.selection.readText()).toBe("alpha beta");
  drag("end", at(104), at(149));
  expect(await pdf.selection.readText()).toBe("alpha beta gamma");
  expect(pdf.stage.getCamera()).toEqual(before);
});

it("触摸文字后先滑动只滚动阅读页，不会中途开始选词", () => {
  const point = at(87, 139);
  const before = pdf.stage.getCamera().y;
  touch("down", point);
  touch("move", { ...point, y: point.y - 35 });
  touch("move", { ...point, y: point.y - 90 });
  advance(600);
  touch("up", { ...point, y: point.y - 90 });
  expect(pdf.stage.getCamera().y).toBeGreaterThan(before);
  expect(pdf.selection.getRange()).toBeNull();
});

it("长按后加入第二指取消选区，继续双指缩放", () => {
  const point = at(87);
  const zoom = pdf.stage.getZoomLevel();
  touch("down", point);
  advance(600);
  expect(pdf.selection.isSelecting()).toBe(true);
  touch("down", at(145), 2);
  touch("move", at(215), 2);
  advance(50);
  expect(pdf.selection.getRange()).toBeNull();
  expect(pdf.selection.isSelecting()).toBe(false);
  expect(pdf.stage.getZoomLevel()).toBeGreaterThan(zoom);
});

it.each(["长按", "手柄"])("%s扩选到下边沿时可进入下页，抬手后停止滚动", mode => {
  const edge = { x: at(87).x, y: 458 };
  touch("down", at(87));
  advance(600);
  let target: Element = surface;
  if (mode === "手柄") {
    touch("up", at(87));
    const handle = handles.firstElementChild?.lastElementChild;
    if (!handle) throw new Error("松手后缺少末端手柄");
    target = handle;
    touch("down", at(104), 1, target);
  }
  touch("move", edge, 1, target);
  advance(800);
  touch("up", edge, 1, target);
  const camera = pdf.stage.getCamera();
  const pages = pdf.kernel.documents.listPages(pdf.id);
  expect(pdf.selection.getRange()).toMatchObject({
    start: { page: pages[0].ref },
    end: { page: pages[1].ref },
  });
  advance(500);
  expect(pdf.stage.getCamera()).toEqual(camera);
});

it("拖动手柄途中切换工具会释放选区，并停止边缘滚动", () => {
  touch("down", at(87));
  advance(600);
  touch("up", at(87));
  const handle = handles.firstElementChild?.lastElementChild;
  if (!handle) throw new Error("松手后缺少末端手柄");
  touch("down", at(104), 1, handle);
  touch("move", { x: at(87).x, y: 458 }, 1, handle);
  expect(pdf.selection.isSelecting()).toBe(true);
  act(() => pdf.kernel.capability(InteractionToken).activateTool("pan"));
  const camera = pdf.stage.getCamera();
  advance(500);
  expect(pdf.stage.getCamera()).toEqual(camera);
  expect(pdf.selection.isSelecting()).toBe(false);
  expect(pdf.selection.getRange()).toBeNull();
});
