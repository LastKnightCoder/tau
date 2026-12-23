// 先构建桌面端。用 WHITEBOARD_INK_REPLICA=1 对同一密集稿测试增量复制开关。
import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import * as Y from "yjs";
import { WhiteboardModel } from "@tau/collaboration";
import { prepareBuiltinWhiteboardTypes } from "@tau/whiteboard/contracts";
import { seedInk } from "./whiteboard-ink/fixture";
import { bootBoard } from "./whiteboard-replica";
import { createSandbox, disposeSandbox } from "./content-production/harness";
import type { WhiteboardDocumentOpen } from "@/types/whiteboard-document";

const title = "书写流畅度";
const size = Number(process.env.INK_SIZE || 800);
const screens = Number(process.env.INK_SCREENS ?? 1);
const cpu = Number(process.env.WHITEBOARD_INK_CPU ?? 1);
const strokes = Number(process.env.INK_STROKES ?? 36);
const phases = process.env.INK_PHASES?.split(",").filter(Boolean);
const enabled = (name: string) => !phases?.length || phases.includes(name);
async function seed() {
  const path = process.env.INK_FIXTURE;
  if (path && existsSync(path)) return readFileSync(path).toString("base64");
  const doc = new Y.Doc({ gc: false });
  const model = new WhiteboardModel(doc);
  try {
    seedInk(model, await prepareBuiltinWhiteboardTypes(), size, screens);
    model.submit([{ type: "edit_title", edit: { offset: 0, remove: 0, text: title } }], null);
    const bytes = Y.encodeStateAsUpdate(doc);
    if (path) writeFileSync(path, bytes, { flag: "wx" });
    return Buffer.from(bytes).toString("base64");
  } finally {
    model.dispose();
    doc.destroy();
  }
}

async function sample(page: Page) {
  return page.evaluateHandle(async () => {
    performance.clearMeasures("ink-redraw");
    performance.clearMeasures("ink-receipt");
    const phaseStart = performance.now();
    const frames: number[] = [],
      releases: number[] = [],
      moves: number[] = [];
    let last = await new Promise<number>(resolve => requestAnimationFrame(resolve)),
      handle = 0;
    function tick(now: number) {
      frames.push(now - last);
      last = now;
      handle = requestAnimationFrame(tick);
    }
    handle = requestAnimationFrame(tick);
    const record = (event: PointerEvent) => {
      const start = performance.now();
      requestAnimationFrame(() =>
        (event.type === "pointerup" ? releases : moves).push(performance.now() - start)
      );
    };
    window.addEventListener("pointerup", record, true);
    window.addEventListener("pointermove", record, true);
    return async () => {
      window.removeEventListener("pointerup", record, true);
      window.removeEventListener("pointermove", record, true);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      cancelAnimationFrame(handle);
      const stats = (values: number[]) => {
        const sorted = values.sort((a, b) => a - b);
        const pct = (q: number) => +(sorted[Math.ceil(sorted.length * q) - 1] ?? 0).toFixed(1);
        return {
          n: sorted.length,
          p50: pct(0.5),
          p95: pct(0.95),
          p99: pct(0.99),
          max: pct(1),
          slow: sorted.filter(t => t >= 49.9).length,
        };
      };
      return {
        redraw: stats(
          performance
            .getEntriesByName("ink-redraw", "measure")
            .filter(m => m.startTime >= phaseStart)
            .map(m => m.duration)
        ),
        receipt: stats(
          performance
            .getEntriesByName("ink-receipt", "measure")
            .filter(m => m.startTime >= phaseStart)
            .map(m => m.duration)
        ),
        frames: stats(frames),
        release: stats(releases),
        moves: stats(moves),
      };
    };
  });
}
for (const sync of [false, true])
  test("白板书写与增量同步 " + (sync ? "开启" : "关闭"), async () => {
    test.skip(
      process.env.WHITEBOARD_INK_REPLICA !== "1" ||
        (!!process.env.INK_SYNC && process.env.INK_SYNC !== (sync ? "on" : "off"))
    );
    test.setTimeout(240000);
    if (
      !Number.isFinite(cpu) ||
      cpu < 1 ||
      screens > size ||
      ![size, strokes, screens].every(n => Number.isSafeInteger(n) && n > 0) ||
      phases?.some(p => !["write", "pan", "zoom", "erase", "whole"].includes(p))
    )
      throw Error("请检查白板笔数、书写笔数和采样阶段");
    const steps = Array.from({ length: strokes }, (_, i) => (i % 4 === 0 ? 54 : 14));
    const directory = realpathSync(await createSandbox("tau-ink-replica-"));
    let app: ElectronApplication | undefined, relay: Awaited<ReturnType<typeof bootBoard>>["relay"];
    try {
      const bytes = await seed();
      const session = await bootBoard(directory, sync, a => (app = a));
      relay = session.relay;
      const { page } = session;
      const id = await page.evaluate(
        async bytes =>
          (
            await window.electron.invoke<{ contentIds: number[] }>(
              "whiteboard-document:create",
              "data.db",
              "ink-replica",
              Uint8Array.fromBase64(bytes),
              "board"
            )
          ).contentIds[0],
        bytes
      );
      // 只在隔离窗口订阅真实工作线程回执。时间包含主线程排队和跨线程通信，不代表屏幕扫描完成。
      await page.addInitScript(() => {
        window.Worker = class extends Worker {
          constructor(url: string | URL, options?: WorkerOptions) {
            super(url, options);
            this.addEventListener("message", ({ data }) => {
              if (typeof data?.painted !== "number" || typeof data.completedAt !== "number") return;
              const start = data.painted;
              const end = data.completedAt - performance.timeOrigin;
              if (start < 0 || end < start) return;
              performance.measure("ink-redraw", { start, end });
              performance.measure("ink-receipt", { start });
            });
          }
        };
      });
      await page.reload();
      const onboarding = page.getByRole("button", { name: "先全部打开", exact: true });
      if (await onboarding.isVisible()) await onboarding.click();
      const list = page.getByRole("button", { name: "白板", exact: true }).first();
      await list.click();
      const root = page.locator("[data-whiteboard-root]:visible").first();
      const cdp = await page.context().newCDPSession(page);
      if (cpu !== 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });
      const start = Date.now();
      await page.locator("article[data-whiteboard-id]").filter({ hasText: title }).first().click();
      const click = (name: string) => root.getByRole("button", { name, exact: true }).click();
      await click("手写");
      const stage = root.locator("[data-ink-input]");
      const box = await stage.boundingBox();
      if (!box) throw Error("没有手写输入层");
      console.log("INK_OPEN", {
        size,
        screens,
        cpu,
        sync,
        ms: Date.now() - start,
        visible: await root.locator("[data-wb-stroke]").count(),
      });
      expect(await page.evaluate(() => document.visibilityState)).toBe("visible");
      const visible = root.locator("svg[data-whiteboard-canvas] [data-wb-stroke]");
      const firstScreen = await visible.count();
      if (screens === 1) expect(firstScreen).toBe(size);
      else {
        expect(firstScreen).toBeGreaterThan(0);
        expect(firstScreen).toBeLessThan(size);
      }
      const x = box.x + box.width * 0.32,
        y = box.y + box.height * 0.48;
      const pen = (type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number, y: number) =>
        cdp.send("Input.dispatchMouseEvent", {
          type,
          pointerType: "pen",
          x,
          y,
          button: type === "mouseMoved" ? "none" : "left",
          buttons: type === "mouseReleased" ? 0 : 1,
          force: 0.5,
          clickCount: 1,
        });
      const draw = async (row: number, n: number) => {
        const base = y + (row % 24) * 9;
        await pen("mousePressed", x, base);
        for (let i = 1; i <= n; i++) await pen("mouseMoved", x + i * 3, base + 9 * Math.sin(i / 4));
        await pen("mouseReleased", x + 3 * n, base + 9 * Math.sin(n / 4));
      };

      const settle = async () =>
        expect
          .poll(async () => (await session.status()).phase, { timeout: 45000 })
          .toBe(sync ? "idle" : "stopped");
      if (sync) await expect.poll(session.uploads, { timeout: 45000 }).toBeGreaterThan(0);
      await settle();
      const initial = session.uploads();
      const run = async (phase: string, action: () => Promise<void>) => {
        if (!enabled(phase)) return;
        const profile = process.env.INK_PROFILE;
        if (profile) {
          await cdp.send("Profiler.enable");
          await cdp.send("Profiler.start");
        }
        const uploads = session.uploads();
        const probe = await sample(page);
        await action();
        const result = await probe.evaluate(stop => stop());
        await probe.dispose();
        if (process.env.INK_REQUIRE_RASTER === "1" && (phase === "erase" || phase === "whole")) {
          expect(result.redraw.n).toBeGreaterThan(0);
          await expect(root.locator("[data-ink-raster]")).toHaveCount(1);
        }
        console.log(
          "INK_PHASE",
          JSON.stringify({
            size,
            screens,
            cpu,
            sync,
            phase,
            ...result,
            uploads: session.uploads() - uploads,
          })
        );
        if (profile) {
          const data = await cdp.send("Profiler.stop");
          writeFileSync(
            profile + (sync ? "-on-" : "-off-") + phase + ".json",
            JSON.stringify(data.profile)
          );
          await cdp.send("Profiler.disable");
        }
      };
      await draw(-1, 16);
      await run("write", async () => {
        for (const [row, n] of steps.entries()) await draw(row, n);
      });
      const total = size + 1 + (enabled("write") ? steps.length : 0);
      await expect(visible).toHaveCount(firstScreen + total - size);
      const scale = () =>
        root
          .locator("svg[data-whiteboard-canvas]")
          .first()
          .evaluate(svg => {
            const matrix = (svg as SVGSVGElement).getScreenCTM();
            if (!matrix) throw Error("缺少白板坐标变换");
            return matrix.a;
          });
      const distant = screens > 1 && enabled("pan");
      if (distant)
        await run("pan", async () => {
          const delta = 100 * (await scale());
          const scroll = (dy: number) =>
            cdp.send("Input.dispatchMouseEvent", {
              type: "mouseWheel",
              x,
              y,
              deltaX: 0,
              deltaY: dy,
            });
          const pages = 8 * (screens - 1);
          for (let step = 0; step < pages; step++) await scroll(delta);
          await expect(root.locator(`[data-wb-stroke="ink-${size - 1}"]`)).toHaveCount(1);
          await expect(root.locator('[data-wb-stroke="ink-0"]')).toHaveCount(0);
          await draw(0, 24);
          for (let step = 0; step < pages; step++) await scroll(-delta);
          await expect(root.locator('[data-wb-stroke="ink-0"]')).toHaveCount(1);
        });
      await run("zoom", async () => {
        const startScale = await scale();
        await page.mouse.move(x, y);
        for (let i = 0; i < 36; i++) {
          await cdp.send("Input.dispatchMouseEvent", {
            type: "mouseWheel",
            x,
            y,
            deltaX: 0,
            deltaY: i < 18 ? -2 : 2,
            modifiers: 2,
          });
          if (i === 17) expect(await scale()).toBeGreaterThan(startScale);
        }
      });
      const sweep = async (startX: number) => {
        await pen("mousePressed", startX, y - 25);
        for (let i = 0; i < 40; i++) await pen("mouseMoved", startX + i * 2, y - 25 + 4 * i);
        await pen("mouseReleased", startX + 80, y + 135);
      };
      if (enabled("erase")) {
        const before = Date.now();
        await click("橡皮 · 局部");
        console.log("ERASER_SWITCH", Date.now() - before);
        await run("erase", () => sweep(x + 30));
      }
      if (enabled("whole")) {
        await click("橡皮 · 整笔");
        const shown = async () =>
          root.evaluate(node => {
            const raster = node.querySelector("[data-ink-raster]");
            return raster
              ? Number(raster.getAttribute("data-ink-raster"))
              : node.querySelectorAll("svg[data-whiteboard-canvas] [data-wb-stroke]").length;
          });
        const mounted = await shown();
        await run("whole", () => sweep(x + 210));
        const removed = mounted - (await shown());
        expect(removed).toBeGreaterThan(0);
        console.log("INK_REMOVED", removed);
        await page.keyboard.press("ControlOrMeta+z");
        await expect.poll(shown).toBe(mounted);
      }
      await list.click();
      await expect(root).toBeHidden();
      if (sync) await expect.poll(session.uploads, { timeout: 30000 }).toBeGreaterThan(initial);
      else expect(session.uploads()).toBe(0);
      await settle();
      const saved = await page.evaluate(async id => {
        const lease = await window.electron.invoke<WhiteboardDocumentOpen>(
          "whiteboard-document:open",
          "data.db",
          id,
          "verify-ink"
        );
        try {
          return new Uint8Array(lease.state).toBase64();
        } finally {
          await window.electron.invoke("whiteboard-document:release", lease.leaseId);
        }
      }, id);
      const doc = new Y.Doc({ gc: false });
      Y.applyUpdate(doc, Buffer.from(saved, "base64"));
      const model = new WhiteboardModel(doc);
      try {
        const snapshot = model.read();
        const nodes = snapshot.pages[0].children;
        expect(snapshot.pages[0].recovery).toHaveLength(0);
        const cut = nodes.filter(n => Object.keys(n.data).some(k => k.startsWith("cut-"))).length;
        if (enabled("erase")) expect(cut).toBeGreaterThan(0);
        console.log("INK_STORED", {
          size,
          screens,
          sync,
          uploads: session.uploads() - initial,
          count: nodes.length,
          cut,
          bytes: Buffer.byteLength(saved, "base64"),
        });
        expect(nodes).toHaveLength(total + (distant ? 1 : 0));
        if (distant)
          expect(nodes[nodes.length - 1].geometry.y).toBeGreaterThan((screens - 1) * 800);
        const points = nodes
          .slice(size)
          .map(n =>
            n.children.reduce((sum, part) => sum + (part.data.points as unknown[]).length, 0)
          );
        expect(points).toEqual([
          17,
          ...(enabled("write") ? steps.map(n => n + 1) : []),
          ...(distant ? [25] : []),
        ]);
      } finally {
        model.dispose();
        doc.destroy();
      }
    } finally {
      await disposeSandbox(directory, app, relay?.close.bind(relay));
    }
  });
