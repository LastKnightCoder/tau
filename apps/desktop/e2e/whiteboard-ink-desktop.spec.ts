import { test, expect, type ElectronApplication } from "@playwright/test";
import { pathToFileURL } from "node:url";
import { writeFile } from "node:fs/promises";
import * as Y from "yjs";
import { WhiteboardModel } from "@tau/collaboration";
import { InkBlocks, prepareBuiltinWhiteboardTypes } from "@tau/whiteboard/contracts";
import {
  addIntegrityScene,
  verifyMixedDocument,
  type InkPoint,
} from "./whiteboard-ink/mixed-integrity";
import { seedInk } from "./whiteboard-ink/fixture";
import {
  availablePort,
  close,
  createSandbox,
  disposeSandbox,
  invoke,
  launch,
  prepareParagraphFixture,
} from "./content-production/harness";
import type { WhiteboardDocumentOpen } from "@/types/whiteboard-document";

test("密集手写的桌面帧间隔与持久化采样点", async () => {
  test.skip(!process.env.WHITEBOARD_INK_DESKTOP);
  const rate = Number(process.env.WHITEBOARD_INK_CPU ?? 1);
  test.setTimeout(rate > 1 ? 600_000 : 240_000);
  const directory = await createSandbox("tau-ink-desktop-");
  let running: ElectronApplication | undefined;
  const doc = new Y.Doc({ gc: false });
  const model = new WhiteboardModel(doc);
  try {
    // 大场景在启动前准备，避免测试驱动同步造数与后台索引启动重叠。
    const title = "手写压测";
    const mixed = process.env.WHITEBOARD_INK_MIXED === "1";
    const schema = await prepareBuiltinWhiteboardTypes();
    seedInk(model, schema, 800);
    if (mixed) await addIntegrityScene(model, schema);
    model.submit([{ type: "edit_title", edit: { offset: 0, remove: 0, text: title } }], null);
    const before = mixed ? model.read() : null;
    const state = Array.from(Y.encodeStateAsUpdate(doc));
    const { app } = await launch(directory, await availablePort(), value => {
      running = value;
    });
    const windows = await Promise.all(
      app
        .windows()
        .map(async page => ({ page, role: await page.evaluate(() => window.electron?.windowRole) }))
    );
    const page = windows.find(window => window.role === "main")?.page;
    if (!page) throw Error("未找到桌面主窗口");
    if (process.env.WHITEBOARD_RENDERER_HTML)
      await page.goto(pathToFileURL(process.env.WHITEBOARD_RENDERER_HTML).href);
    await invoke(page, "create-or-connect-database", "default.db");
    const paragraph = await prepareParagraphFixture();
    await invoke(page, "create-card", paragraph(title));
    const renderErrors: string[] = [];
    if (mixed) {
      page.on("pageerror", error => renderErrors.push(error.message));
      page.on("console", entry => {
        if (/白板扩展 .* 的元素 .* 失败/.test(entry.text())) renderErrors.push(entry.text());
      });
    }
    const contentId = await page.evaluate(
      async bytes =>
        (
          await window.electron.invoke<{ contentIds: number[] }>(
            "whiteboard-document:create",
            "default.db",
            "ink-bench",
            Uint8Array.from(bytes),
            "board"
          )
        ).contentIds[0],
      state
    );
    await page.reload();
    await page.getByText("白板", { exact: true }).first().click();
    await page.locator("article[data-whiteboard-id]").filter({ hasText: title }).first().click();
    const root = page.locator("[data-whiteboard-root]:visible").first();
    await (
      await app.browserWindow(page)
    ).evaluate(win => {
      win.show();
      win.focus();
    });
    await page.bringToFront();
    const penTool = root.getByRole("button", { name: "手写", exact: true });
    await penTool.click();
    if (mixed) {
      await expect(root.locator('[id^="rich-text-container-text-"]').first()).toBeVisible();
      await expect(root.locator("#frame-title-mixed-frame")).toBeVisible();
      await expect(root.locator("[data-unknown-element]")).toHaveCount(0);
    }
    const longStroke = process.env.WHITEBOARD_INK_LONG === "1";
    const steps = mixed
      ? [1, 62, 63, 64, 127, 128, 256]
      : longStroke
        ? [512]
        : [12, 12, 72, 12, 12];
    if (longStroke) await page.getByRole("button", { name: "展开元素树" }).click();
    const box = await root.boundingBox();
    if (!box) throw Error("白板还没有可用的书写区域");
    const captured = mixed
      ? await root.evaluateHandle(element => {
          const svg = element.querySelector<SVGSVGElement>("svg[data-whiteboard-canvas]");
          if (!svg) throw Error("未挂载白板画布");
          const strokes: InkPoint[][] = [];
          let down = 0;
          const observe = (e: PointerEvent) => {
            if (e.pointerType !== "pen" || e.buttons !== 1) return;
            if (e.type === "pointerdown") {
              down = e.timeStamp;
              strokes.push([]);
            }
            const matrix = svg.getScreenCTM();
            if (!matrix) throw Error("输入时无法取得画布坐标系");
            const point = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse());
            strokes.at(-1)?.push({
              x: point.x,
              y: point.y,
              pressure: e.pressure,
              time: e.timeStamp - down,
            });
          };
          window.addEventListener("pointerdown", observe, true);
          window.addEventListener("pointermove", observe, true);
          return () => {
            window.removeEventListener("pointerdown", observe, true);
            window.removeEventListener("pointermove", observe, true);
            return strokes;
          };
        })
      : null;
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate });
    const pen = (
      type: "mousePressed" | "mouseMoved" | "mouseReleased",
      x: number,
      y: number,
      force = 0.5
    ) =>
      cdp.send("Input.dispatchMouseEvent", {
        type,
        pointerType: "pen",
        x,
        y,
        button: type === "mouseMoved" ? "none" : "left",
        buttons: type === "mouseReleased" ? 0 : 1,
        force,
        clickCount: 1,
      });
    for (let round = 0; round < 4; round++) {
      // 工具点击未生效时笔事件会进入框选，不能将其计为手写。
      await expect(penTool).toHaveAttribute("aria-pressed", "true");
      const profile = round === 0 && process.env.WHITEBOARD_INK_PROFILE;
      if (profile) {
        await cdp.send("Profiler.enable");
        await cdp.send("Profiler.start");
      }
      const sample = await page.evaluateHandle(async () => {
        const frames: number[] = [];
        let last = await new Promise<number>(resolve => requestAnimationFrame(resolve)),
          handle = 0;
        function frame(now: number) {
          frames.push(now - last);
          last = now;
          handle = requestAnimationFrame(frame);
        }
        handle = requestAnimationFrame(frame);
        return async () => {
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const active = frames.length;
          await new Promise(resolve => setTimeout(resolve, 1000));
          await new Promise(resolve => requestAnimationFrame(resolve));
          cancelAnimationFrame(handle);
          return { frames: frames.slice(0, active), tail: frames.slice(active) };
        };
      });
      for (const [index, n] of steps.entries()) {
        const x = box.x + box.width * 0.27,
          y = box.y + box.height * 0.45 + index * 10;
        const penX = (i: number) =>
          x + 4 * (longStroke || mixed ? 60 - Math.abs(60 - (i % 120)) : i);
        await pen("mousePressed", x, y);
        for (let i = 1; i <= n; i++)
          await pen(
            "mouseMoved",
            penX(i),
            y + 16 * Math.sin(i / 4),
            mixed ? 0.25 + (i % 5) / 8 : 0.5
          );
        await pen("mouseReleased", penX(n), y + 16 * Math.sin(n / 4));
      }
      const { frames, tail } = await sample.evaluate(stop => stop());
      if (profile) {
        const result = await cdp.send("Profiler.stop");
        await cdp.send("Profiler.disable");
        await writeFile(profile, JSON.stringify(result.profile));
      }
      console.log(
        "INK_DESKTOP",
        JSON.stringify({
          round,
          warmup: round === 0,
          rate,
          frames: frames.length,
          ...(process.env.WHITEBOARD_RAW ? { intervals: frames, tail } : {}),
          maxMs: Math.max(...frames),
          tailMaxMs: Math.max(...tail),
          tailSlow: tail.filter(ms => ms >= 49.9).length,
          slow: frames.filter(ms => ms >= 49.9).length,
        })
      );
      await sample.dispose();
    }
    if (mixed) expect(renderErrors).toEqual([]);
    const expected = captured ? await captured.evaluate(read => read()) : [];
    await captured?.dispose();
    if (mixed)
      expect(expected.map(points => points.length)).toEqual(
        Array.from({ length: 4 }, () => steps.map(s => s + 1)).flat()
      );
    // 离页经过正式保存屏障，再从主进程打开该页以核对写入。
    await page.getByText("白板", { exact: true }).first().click();
    await expect(root).toBeHidden();
    let verifyPage = page;
    if (mixed) {
      await close(app);
      running = undefined;
      const reopened = await launch(directory, await availablePort(), value => {
        running = value;
      });
      verifyPage = reopened.page;
      await invoke(verifyPage, "create-or-connect-database", "default.db");
    }
    const points = await verifyPage.evaluate(async id => {
      const opened = await window.electron.invoke<WhiteboardDocumentOpen>(
        "whiteboard-document:open",
        "default.db",
        id,
        "ink-bench-verify"
      );
      try {
        return Array.from(opened.state);
      } finally {
        await window.electron.invoke("whiteboard-document:release", opened.leaseId);
      }
    }, contentId);
    const saved = new Y.Doc();
    try {
      Y.applyUpdate(saved, Uint8Array.from(points));
      const after = new WhiteboardModel(saved).read();
      const blocks = new InkBlocks(schema.types);
      const savedPage = after.pages.find(p => p.id === "p");
      if (!savedPage) throw Error("重开后缺少书写页");
      const logical = blocks.read(savedPage.children);
      expect(blocks.active).toBe(true);
      if (before) {
        await verifyPage.getByText("白板", { exact: true }).first().click();
        await verifyPage
          .locator("article[data-whiteboard-id]")
          .filter({ hasText: title })
          .first()
          .click();
        const canvas = verifyPage.locator("svg[data-whiteboard-canvas]:visible").first();
        const ids = logical.slice(-expected.length).map(n => n.id);
        await expect(canvas.locator(`[data-wb-stroke="${ids.at(-1)}"]`)).toBeVisible();
        // 采样点相对起笔位置保存。重开后从实际绘制坐标系还原画布坐标，避免漏掉整笔偏移。
        const origins = await canvas.evaluate((svg: SVGSVGElement, ids) => {
          const inverse = svg.getScreenCTM()?.inverse();
          if (!inverse) throw Error("重开后缺少画布坐标系");
          return ids.map(id => {
            const stroke = svg.querySelector<SVGGraphicsElement>(`[data-wb-stroke="${id}"]`);
            const local =
              stroke instanceof SVGPathElement
                ? stroke
                : stroke?.querySelector("path")?.parentElement;
            const matrix = local instanceof SVGGraphicsElement && local.getScreenCTM();
            if (!matrix) throw Error("重开后找不到已提交的笔迹 " + id);
            const { x, y } = new DOMPoint().matrixTransform(inverse.multiply(matrix));
            return { x, y };
          });
        }, ids);
        verifyMixedDocument(directory, before, after, expected, origins, logical);
        return;
      }
      const stored = logical;
      expect(stored).toHaveLength(800 + 4 * steps.length);
      expect(
        stored
          .slice(800)
          .map(stroke =>
            stroke.children.reduce((sum, s) => sum + (s.data.points as unknown[]).length, 0)
          )
      ).toEqual(Array.from({ length: 4 }, () => steps.map(n => n + 1)).flat());
    } finally {
      saved.destroy();
    }
  } finally {
    model.dispose();
    doc.destroy();
    await disposeSandbox(directory, running);
  }
});
