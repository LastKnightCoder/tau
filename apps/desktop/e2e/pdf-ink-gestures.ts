import { expect, type Locator, type Page } from "@playwright/test";
import { resolve } from "node:path";
import labels from "../../../packages/pdf-ink/src/locales/zh-CN.json";
import { decodeInk, type PdfInkOriginal } from "@tau/pdf-ink/contract";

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
