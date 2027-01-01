import { expect, type Locator, type Page } from "@playwright/test";
import { resolve } from "node:path";
import labels from "../../../packages/pdf-ink/src/locales/zh-CN.json";
import {
  decodeInk,
  encodePoints,
  type PdfInkOriginal,
  type PdfInkPage,
} from "@tau/pdf-ink/contract";

export const worksheet = resolve(__dirname, "../../mobile/validation/ink/fixtures/worksheet.pdf");
export function control(
  page: Page | Locator,
  key: "pen" | "mono" | "high" | "whole" | "erase" | "lasso" | "undo" | "redo" | "finger" | "done"
) {
  return page
    .getByRole("toolbar", { name: labels.tools, exact: true })
    .getByRole("button", { name: labels[key], exact: true });
}

export async function selectTool(
  page: Page | Locator,
  key: "pen" | "mono" | "high" | "whole" | "erase" | "lasso"
) {
  const tool = control(page, key);
  await expect(tool).toBeEnabled();
  if ((await tool.getAttribute("aria-pressed")) !== "true") await tool.click();
  await expect(tool).toHaveAttribute("aria-pressed", "true");
}

export interface Point {
  x: number;
  y: number;
}

export async function paper(page: Page | Locator, number: number) {
  const element = page.locator(`[data-page-number="${number}"]:visible`).first();
  await expect(element).toBeVisible();
  const rect = await element.boundingBox();
  if (!rect) throw new Error("纸页尚未装载");
  return (x: number, y: number) => ({ x: rect.x + x * rect.width, y: rect.y + y * rect.height });
}

export async function drag(page: Page, start: Point, ...path: Point[]) {
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (const end of path) await page.mouse.move(end.x, end.y, { steps: 8 });
  await page.mouse.up();
}

export async function drawWithPen(
  page: Page,
  start: Point,
  end: Point,
  beforeLift?: () => Promise<void>
) {
  const input = await page.context().newCDPSession(page);
  try {
    const pointer = { pointerType: "pen", button: "left", buttons: 1 } as const;
    await input.send("Input.dispatchMouseEvent", {
      ...pointer,
      ...start,
      type: "mousePressed",
      force: 0.125,
      clickCount: 1,
    });
    for (let i = 1; i <= 12; i++) {
      await input.send("Input.dispatchMouseEvent", {
        ...pointer,
        type: "mouseMoved",
        x: start.x + ((end.x - start.x) * i) / 12,
        y: start.y + ((end.y - start.y) * i) / 12,
        force: 0.125 + (0.75 * i) / 12,
      });
    }
    await beforeLift?.();
    await input.send("Input.dispatchMouseEvent", {
      ...pointer,
      ...end,
      buttons: 0,
      type: "mouseReleased",
      force: 0,
      clickCount: 1,
    });
  } finally {
    await input.detach();
  }
}

export function verifySamples(stroke: PdfInkOriginal, start: Point, end: Point) {
  const { rows } = decodeInk(stroke.ink);
  // 练习页纸面为 960 × 500，点数与设备像素比无关。允许触点本身取整到 CSS 像素。
  expect(Math.abs(rows[0] - start.x)).toBeLessThan(5);
  expect(Math.abs(rows[1] - start.y)).toBeLessThan(5);
  expect(Math.abs(rows[rows.length - 4] - end.x)).toBeLessThan(5);
  expect(Math.abs(rows[rows.length - 3] - end.y)).toBeLessThan(5);
  return rows;
}

export async function verifyTransformedInk(page: Page) {
  const size = { width: 300, height: 300 };
  const ink = JSON.stringify({
    ...size,
    version: 1,
    tool: "mono",
    color: "#336699",
    opacity: 1,
    brush: { mode: 0, width: 6, response: 0, beta: 0 },
    samples: encodePoints(
      new Float32Array([-20, 32, -1, 0, 20, 32, -1, 10, 32, 32, -1, 20, 85, 32, -1, 30])
    ),
  });
  const mask = JSON.stringify({
    version: 1,
    radius: 4,
    points: encodePoints(new Float32Array([32, 32])),
  });
  const record: PdfInkPage = {
    pageIndex: 0,
    strokes: [{ id: "line", createdAt: 1, ink, dx: 10, dy: 20, placement: "moved" }],
    erasures: [{ id: "gap", strokeId: "line", mask }],
  };
  // 原纸上 x = -10、20、32、65 的四点分别落在页外、实线、切口和实线。
  const cases = [
    {
      rotation: 90,
      scale: 2,
      points: [
        [126, 80],
        [126, 140],
        [126, 164],
        [126, 230],
      ],
    },
    {
      rotation: 180,
      scale: 2,
      points: [
        [210, 36],
        [150, 36],
        [126, 36],
        [60, 36],
      ],
    },
    {
      rotation: 45,
      scale: Math.SQRT2,
      points: [
        [148, 122],
        [178, 152],
        [190, 164],
        [223, 197],
      ],
    },
  ];
  const results = await page.evaluate(
    async ({ source, record, cases, size }) => {
      const { preparePdfInk }: typeof import("../../../packages/pdf-ink/src/engine") = await import(
        source + "/engine.ts"
      );
      const {
        pageMarks,
        selectMarks,
        localCut,
        hitEraser,
      }: typeof import("../../../packages/pdf-ink/src/geometry") = await import(
        source + "/geometry.ts"
      );
      const { renderPdfInkPage }: typeof import("@tau/pdf-ink/export") = await import(
        source + "/export.ts"
      );
      const engine = await preparePdfInk();
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) throw Error("Canvas 不可用");
      let marks = pageMarks(engine, record, size);
      const results = [];
      for (const { rotation, scale, points } of cases) {
        const transform = JSON.stringify({
          version: 1,
          id: "turn" + rotation,
          tx: 180,
          ty: 80,
          rotation,
          scale,
        });
        const next = { ...record, strokes: [{ ...record.strokes[0], transform }] };
        marks = pageMarks(engine, next, size, marks);
        const items = [...marks.values()];
        const cut = localCut(items[0], [[points[1][0], points[1][1]]], 4 * scale);
        const tap = points.map(([x, y]) => selectMarks(engine, context, items, [[x, y]], 1).length);
        const hits = points.map(
          ([x, y]) => hitEraser(engine, context, items, [[x, y]], 1, 2, size).length
        );
        canvas.width = size.width;
        canvas.height = size.height;
        for await (const { box, png } of renderPdfInkPage(engine, next, size)) {
          const tile = await createImageBitmap(
            new Blob([new Uint8Array(png)], { type: "image/png" })
          );
          context.drawImage(tile, box.x, box.y, box.width, box.height);
          tile.close();
        }
        const pixels = points.map(([x, y]) => context.getImageData(x, y, 1, 1).data[3] > 0);
        results.push({ rotation, tap, hits, pixels, local: cut.points[0], radius: cut.radius });
      }
      return results;
    },
    {
      source: "/@fs/" + resolve(__dirname, "../../../packages/pdf-ink/src").replaceAll("\\", "/"),
      record,
      cases,
      size,
    }
  );
  for (const result of results) {
    expect(result, String(result.rotation)).toMatchObject({
      tap: [0, 1, 0, 1],
      hits: [0, 1, 0, 1],
      pixels: [false, true, false, true],
    });
    expect(result.local[0]).toBeCloseTo(20);
    expect(result.local[1]).toBeCloseTo(32);
    expect(result.radius).toBeCloseTo(4);
  }
}

export async function verifyConcurrentInk(page: Page) {
  // 双端各自合法。一端绕 (250,100) 旋转两笔，另一端只把左笔右移 350。
  const size = { width: 500, height: 700 };
  const transform = JSON.stringify({
    version: 1,
    id: "rotate",
    scale: 1,
    rotation: 180,
    tx: 500,
    ty: 200,
  });
  const record: PdfInkPage = {
    pageIndex: 0,
    erasures: [],
    strokes: [100, 400].map((x, i) => ({
      id: i ? "right" : "left",
      createdAt: 1,
      placement: i ? "right" : "shift",
      dx: i ? 0 : 350,
      dy: 0,
      transform,
      ink: JSON.stringify({
        ...size,
        version: 1,
        tool: "mono",
        color: "#336699",
        opacity: 1,
        brush: { mode: 0, width: 8, response: 0, beta: 0 },
        samples: encodePoints(new Float32Array([x, 94, -1, 0, x, 106, -1, 10])),
      }),
    })),
  };
  const result = await page.evaluate(
    async ({ source, record, size }) => {
      const { preparePdfInk }: typeof import("../../../packages/pdf-ink/src/engine") = await import(
        source + "/engine.ts"
      );
      const {
        pageMarks,
        selectMarks,
        drawMark,
      }: typeof import("../../../packages/pdf-ink/src/geometry") = await import(
        source + "/geometry.ts"
      );
      const {
        selectionDrag,
        selectionEdit,
      }: typeof import("../../../packages/pdf-ink/src/selection") = await import(
        source + "/selection.ts"
      );
      const { project }: typeof import("../../../packages/pdf-ink/src/edits") = await import(
        source + "/edits.ts"
      );
      const { renderPdfInkPage }: typeof import("@tau/pdf-ink/export") = await import(
        source + "/export.ts"
      );
      const engine = await preparePdfInk();
      const ctx = Object.assign(document.createElement("canvas"), size).getContext("2d", {
        willReadFrequently: true,
      });
      if (!ctx) throw Error("Canvas 不可用");
      const scratch = document.createElement("canvas");
      const marks = [...pageMarks(engine, record, size).values()];
      const hit = (x: number) => ctx.getImageData(x, 100, 1, 1).data[3] > 0;
      for (const item of marks) drawMark(engine, ctx, scratch, item);
      const shown = [100, 496].map(hit);
      ctx.clearRect(0, 0, size.width, size.height);
      for await (const { box, png } of renderPdfInkPage(engine, record, size)) {
        const tile = await createImageBitmap(
          new Blob([new Uint8Array(png)], { type: "image/png" })
        );
        ctx.drawImage(tile, box.x, box.y, box.width, box.height);
        tile.close();
      }
      const exported = [100, 496].map(hit);
      const selected = selectMarks(engine, ctx, marks, [[496, 100]], 1);
      const drag = selectionDrag(selected, [496, 100], size, 1);
      const edit = drag && selectionEdit(selected, drag(456, 100), 1);
      if (!edit) throw Error("页边笔迹不可再次移动");
      const next = project(record, edit);
      const moved = [...pageMarks(engine, next, size).values()];
      const at = (x: number) =>
        selectMarks(engine, ctx, moved, [[x, 100]], 1).map(item => item.original.id);
      return { shown, exported, record, next, positions: [100, 456, 496].map(at) };
    },
    {
      source: "/@fs/" + resolve(__dirname, "../../../packages/pdf-ink/src").replaceAll("\\", "/"),
      record,
      size,
    }
  );
  expect(result.record).toEqual(record);
  expect(result.shown).toEqual([true, true]);
  expect(result.exported).toEqual(result.shown);
  expect(result.positions).toEqual([["right"], ["left"], []]);
  expect(result.next.strokes[0]).toMatchObject({
    ink: record.strokes[0].ink,
    transform,
    dx: 56,
    dy: 0,
  });
  expect(result.next.strokes[1]).toEqual(record.strokes[1]);
}
