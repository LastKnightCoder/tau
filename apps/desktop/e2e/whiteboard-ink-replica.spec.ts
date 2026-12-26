// 先构建桌面端。用 WHITEBOARD_INK_REPLICA=1 对同一密集稿测试增量复制开关。
import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import * as Y from "yjs";
import { WhiteboardModel } from "@tau/collaboration";
import { InkBlocks, prepareBuiltinWhiteboardTypes } from "@tau/whiteboard/contracts";
import {
  inkStorage,
  draftCount,
  interruptInkSave,
  inkReads,
  installPacks,
  verifyPacks,
  type SeedBlock,
} from "./whiteboard-ink/resources";
import { seedInk } from "./whiteboard-ink/fixture";
import { bootBoard } from "./whiteboard-replica";
import { createSandbox, disposeSandbox } from "./content-production/harness";
import type { WhiteboardDocumentOpen } from "@/types/whiteboard-document";

const title = "书写流畅度";
const size = Number(process.env.INK_SIZE || 800);
const samples = Number(process.env.INK_SAMPLES ?? 64);
const pressure = process.env.INK_PEN === "1";
const packed = process.env.INK_PACKS === "1";
const crossing = process.env.INK_AUTOPACK === "transition";
const automatic = crossing || process.env.INK_AUTOPACK === "1";
const blocked = automatic || packed || pressure || process.env.INK_BLOCKS === "1";
const screens = Number(process.env.INK_SCREENS ?? 1);
const cpu = Number(process.env.WHITEBOARD_INK_CPU ?? 1);
const strokes = Number(process.env.INK_STROKES ?? 36);
const eraseRounds = Number(process.env.INK_ERASE_ROUNDS ?? 1);
const eraseOriginal = process.env.INK_ERASE_ORIGINAL === "1";
const phases = process.env.INK_PHASES?.split(",").filter(Boolean);
const enabled = (name: string) => !phases?.length || phases.includes(name);
async function seed(sealed?: SeedBlock[]) {
  const path = sealed ? undefined : process.env.INK_FIXTURE;
  if (path && existsSync(path)) return readFileSync(path).toString("base64");
  const doc = new Y.Doc({ gc: false });
  const model = new WhiteboardModel(doc);
  try {
    seedInk(
      model,
      await prepareBuiltinWhiteboardTypes(),
      size,
      screens,
      blocked,
      pressure ? (await import("@tau/ink")).naturalBrush(8) : undefined,
      sealed,
      samples
    );
    model.submit([{ type: "edit_title", edit: { offset: 0, remove: 0, text: title } }], null);
    const bytes = Y.encodeStateAsUpdate(doc);
    if (path) writeFileSync(path, bytes, { flag: "wx" });
    return Buffer.from(bytes).toString("base64");
  } finally {
    model.dispose();
    doc.destroy();
  }
}

function observeOpening(waitForInput: boolean) {
  let previous = 0,
    longestGap = 0,
    lastCount = 0;
  const frame = () => {
    const now = performance.now();
    if (previous) longestGap = Math.max(longestGap, now - previous);
    previous = now;
    if (!performance.getEntriesByName("ink-input-ready").length) requestAnimationFrame(frame);
  };
  window.addEventListener(
    "click",
    () => {
      performance.mark("ink-board-click");
      if (waitForInput) frame();
      window.addEventListener("pointerdown", () => performance.mark("ink-tool-press"), {
        once: true,
        capture: true,
      });
    },
    {
      once: true,
      capture: true,
    }
  );
  const ready = new MutationObserver(() => {
    if (!performance.getEntriesByName("ink-visible-commit").length) {
      const count = document.querySelectorAll("[data-whiteboard-root] [data-wb-stroke]").length;
      if (count && count !== lastCount) {
        if (!lastCount) performance.mark("ink-first-commit");
        lastCount = count;
        performance.mark("ink-mounted", { detail: count });
      }
      if (count && !document.querySelector("[data-ink-unavailable]"))
        performance.mark("ink-visible-commit");
    }
    // 预留区仍在加载时，当前可写区可能已就绪。两次提交单独记录。
    if (waitForInput && !performance.getEntriesByName("ink-input-ready").length) {
      if (!document.querySelector("[data-whiteboard-root] [data-ink-input]")) return;
      performance.mark("ink-input-ready", {
        detail: Math.max(longestGap, performance.now() - previous),
      });
    }
    if (performance.getEntriesByName("ink-visible-commit").length) ready.disconnect();
  });
  ready.observe(document.body, { childList: true, subtree: true });
}

async function sample(page: Page, watchPan: boolean) {
  return page.evaluateHandle(async watchPan => {
    let lastWheel = 0,
      readyAfter = 0,
      missingFrames = 0,
      leg = 0;
    const waits: number[] = [];
    const gaps: { y: number; direction: number; frames: number }[] = [];
    function wheel(event: WheelEvent) {
      const direction = Math.sign(event.deltaY);
      if (leg && direction !== leg) waits.push(readyAfter);
      leg = direction;
      lastWheel = performance.now();
      readyAfter = 0;
    }
    if (watchPan) window.addEventListener("wheel", wheel, true);
    performance.clearMarks("ink-clock-skew");
    performance.clearMeasures("ink-compute");
    performance.clearMeasures("ink-queue");
    performance.clearMeasures("ink-redraw");
    performance.clearMeasures("ink-return");
    performance.clearMarks("ink-scene");
    performance.clearMeasures("ink-receipt");
    performance.clearMeasures("ink-overhead");
    const phaseStart = performance.now();
    const frames: number[] = [],
      releases: number[] = [],
      moves: number[] = [];
    let last = await new Promise<number>(resolve => requestAnimationFrame(resolve)),
      handle = 0;
    function tick(now: number) {
      if (lastWheel) {
        if (!document.querySelector("[data-ink-input]")) {
          missingFrames++;
          const viewport = document.querySelector<SVGSVGElement>("svg[data-whiteboard-canvas]");
          const y = viewport?.viewBox.baseVal.y ?? 0;
          const lastGap = gaps.at(-1);
          if (lastGap && lastGap.y === y && lastGap.direction === leg) lastGap.frames++;
          else gaps.push({ y, direction: leg, frames: 1 });
          readyAfter = 0;
        } else if (!readyAfter && now > lastWheel)
          readyAfter = +(performance.now() - lastWheel).toFixed(1);
      }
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
      if (watchPan) {
        window.removeEventListener("wheel", wheel, true);
        waits.push(readyAfter);
      }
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
      const sent = performance
        .getEntriesByName("ink-scene", "mark")
        .map(entry => Number((entry as PerformanceMark).detail));
      const phaseEntries = (name: string) =>
        performance.getEntriesByName(name).filter(m => m.startTime >= phaseStart);
      const timings = (name: string) => stats(phaseEntries(name).map(m => m.duration));
      // 用后台完成时间衡量连续预览的间隔，避免主线程集中收包掩盖停顿。
      const completions = phaseEntries("ink-compute")
        .map(entry => (entry as PerformanceMeasure).detail as number)
        .sort((a, b) => a - b);
      return {
        ...(watchPan ? { missingFrames, waits, gaps } : {}),
        transmitted: {
          batches: sent.length,
          strokes: sent.reduce((sum, n) => sum + n, 0),
          max: Math.max(0, ...sent),
        },
        clockSkew: phaseEntries("ink-clock-skew").length,
        compute: timings("ink-compute"),
        paintGap: stats(completions.slice(1).map((end, i) => end - completions[i])),
        overhead: timings("ink-overhead"),
        queue: timings("ink-queue"),
        redraw: timings("ink-redraw"),
        delivery: timings("ink-return"),
        receipt: timings("ink-receipt"),
        frames: stats(frames),
        release: stats(releases),
        moves: stats(moves),
      };
    };
  }, watchPan);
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
      !Number.isSafeInteger(samples) ||
      samples < 2 ||
      samples > 1024 ||
      ![size, strokes, screens, eraseRounds].every(n => Number.isSafeInteger(n) && n > 0) ||
      phases?.some(p => !["write", "pan", "zoom", "erase", "whole"].includes(p))
    )
      throw Error("请检查白板笔数、每笔采样点数、书写笔数和采样阶段");
    const crash = process.env.INK_CRASH;
    if (
      crash &&
      (!["before", "after"].includes(crash) ||
        (!packed && !automatic) ||
        !sync ||
        phases?.join(",") !== "write")
    )
      throw Error("中断验证需开启托管原笔、同步及单独书写阶段");
    let unblock: (() => void) | undefined;
    const steps = Array.from({ length: strokes }, (_, i) => (i % 4 === 0 ? 54 : 14));
    const directory = realpathSync(await createSandbox("tau-ink-replica-"));
    let app: ElectronApplication | undefined, relay: Awaited<ReturnType<typeof bootBoard>>["relay"];
    try {
      const sealed = packed ? ([] as SeedBlock[]) : undefined;
      const bytes = await seed(sealed);
      const session = await bootBoard(directory, sync, a => (app = a));
      relay = session.relay;
      let { page } = session;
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
      const original = sealed ? await installPacks(page, id, sealed) : undefined;
      // 只在隔离窗口订阅真实工作线程回执。时间包含主线程排队和跨线程通信，不代表屏幕扫描完成。
      await page.addInitScript(() => {
        window.Worker = class extends Worker {
          postMessage(data: unknown, transfer?: Transferable[] | StructuredSerializeOptions) {
            if (
              data &&
              typeof data === "object" &&
              "changes" in data &&
              Array.isArray(data.changes) &&
              "type" in data &&
              (data.type === "scene" || data.type === "append" || data.type === "patch")
            ) {
              const count =
                "ids" in data && Array.isArray(data.ids)
                  ? data.ids.length
                  : data.changes.length +
                    ("removed" in data && Array.isArray(data.removed) ? data.removed.length : 0);
              performance.mark("ink-scene", { detail: count });
            }
            if (Array.isArray(transfer)) super.postMessage(data, transfer);
            else super.postMessage(data, transfer);
          }
          constructor(url: string | URL, options?: WorkerOptions) {
            super(url, options);
            this.addEventListener("message", ({ data }) => {
              if (
                Array.isArray(data) &&
                ((data[0]?.preview?.parts && data[0]?.points instanceof Float64Array) ||
                  (data[0]?.controls instanceof Float64Array && typeof data[0]?.path === "string"))
              )
                performance.mark("ink-prepared", { detail: data.length });
              if (typeof data?.painted !== "number" || typeof data.completedAt !== "number") return;
              const start = data.painted;
              const received = performance.now();
              const begin = data.beganAt - performance.timeOrigin;
              const end = data.completedAt - performance.timeOrigin;
              if (start < 0 || start > received || !(end >= begin)) return;
              // 线程时钟可能有偏差。计算时长和收包时长分别用各自时钟，跨线程估算单列。
              performance.measure("ink-compute", { start, duration: end - begin, detail: end });
              performance.measure("ink-receipt", { start, end: received });
              const overhead = received - start - (end - begin);
              if (overhead >= 0) performance.measure("ink-overhead", { start, duration: overhead });
              if (begin < start || end > received) {
                performance.mark("ink-clock-skew", { startTime: start });
                return;
              }
              performance.measure("ink-queue", { start, end: begin });
              performance.measure("ink-redraw", { start, end });
              // 按发起时刻归入同一手势，避免晚到的回执落入下一轮。
              performance.measure("ink-return", { start, duration: received - end });
            });
          }
        };
      });
      await page.reload();
      const onboarding = page.getByRole("button", { name: "先全部打开", exact: true });
      if (await onboarding.isVisible()) await onboarding.click();
      let list = page.getByRole("button", { name: "白板", exact: true }).first();
      await list.click();
      let root = page.locator("[data-whiteboard-root]:visible").first();
      const cdp = await page.context().newCDPSession(page);
      if (cpu !== 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });
      const profile = process.env.INK_PROFILE;
      const startProfile = async () => {
        if (!profile) return;
        await cdp.send("Profiler.enable");
        await cdp.send("Profiler.start");
      };
      const finishProfile = async (phase: string) => {
        if (profile) {
          const data = await cdp.send("Profiler.stop");
          writeFileSync(
            profile + (sync ? "-on-" : "-off-") + phase + ".json",
            JSON.stringify(data.profile)
          );
          await cdp.send("Profiler.disable");
        }
      };
      await startProfile();
      await page.evaluate(observeOpening, true);
      const start = Date.now();
      await page.locator("article[data-whiteboard-id]").filter({ hasText: title }).first().click();
      const click = (name: string) => root.getByRole("button", { name, exact: true }).click();
      if (packed && process.env.INK_FAULT) {
        const retry = root.getByRole("status").getByRole("button");
        await expect(retry).toBeVisible({ timeout: 15000 });
        await expect(root.locator("[data-ink-input]")).toHaveCount(0);
        expect(await root.locator("[data-ink-unavailable]").count()).toBeGreaterThan(0);
        const failed = await inkReads(session.app, true);
        expect(failed.failed).toBeGreaterThan(0);
        console.log("INK_FAULT", process.env.INK_FAULT, failed.failed);
        await retry.click();
        await expect(retry).toHaveCount(0);
      }
      await click("手写");
      const stage = root.locator("[data-ink-input]");
      if (packed) await expect(stage).toBeVisible({ timeout: 15000 });
      const box = await stage.boundingBox();
      if (!box) throw Error("没有手写输入层");
      console.log("INK_OPEN", {
        size,
        screens,
        cpu,
        sync,
        ms: Date.now() - start,
        ...(await page.evaluate(() => {
          const start = performance.getEntriesByName("ink-board-click")[0];
          const end = performance.getEntriesByName("ink-first-commit")[0];
          const all = performance.getEntriesByName("ink-visible-commit")[0];
          const press = performance.getEntriesByName("ink-tool-press")[0];
          const input = performance.getEntriesByName("ink-input-ready")[0] as PerformanceMark;
          return {
            batches: start
              ? performance
                  .getEntriesByName("ink-mounted")
                  .map(entry =>
                    [
                      Math.round(entry.startTime - start.startTime),
                      (entry as PerformanceMark).detail,
                    ].join("/")
                  )
                  .join(" ")
              : null,
            prepared: performance
              .getEntriesByName("ink-prepared")
              .reduce((count, mark) => count + (mark as PerformanceMark).detail, 0),
            inputCommit: start && input ? Math.round(input.startTime - start.startTime) : null,
            openGap: input ? Math.round(input.detail) : null,
            visibleCommit: start && all ? Math.round(all.startTime - start.startTime) : null,
            firstCommit: start && end ? Math.round(end.startTime - start.startTime) : null,
            commitToPress: end && press ? Math.round(press.startTime - end.startTime) : null,
          };
        })),
        blocked,
        pressure,
        packed,
        visible: await root.locator("[data-wb-stroke]").count(),
      });
      await finishProfile("open");
      if (original) {
        const read = await inkReads(session.app);
        console.log("INK_FIRST_READ", JSON.stringify(read));
        expect(read.count).toBeGreaterThan(0);
        if (original && screens >= 8 && original.files > 3)
          expect(read.bytes).toBeLessThan(original.stored);
      }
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
      let initial = session.uploads();
      const run = async (phase: string, action: () => Promise<void>) => {
        if (!enabled(phase)) return;
        await startProfile();
        const uploads = session.uploads();
        const probe = await sample(page, packed && phase === "pan");
        await action();
        const result = await probe.evaluate(stop => stop());
        await probe.dispose();
        console.log(
          "INK_PHASE",
          JSON.stringify({
            size,
            samples,
            screens,
            cpu,
            sync,
            phase,
            ...result,
            uploads: session.uploads() - uploads,
          })
        );
        if (process.env.INK_REQUIRE_RASTER === "1" && (phase === "erase" || phase === "whole")) {
          // 每次真实绘制都要收到回执。只对两端时序自洽的回执估算单向时间。
          expect(result.compute.n).toBeGreaterThan(0);
          expect(result.receipt.n).toBe(result.compute.n);
          expect(result.redraw.n + result.clockSkew).toBe(result.compute.n);
          expect(result.delivery.n).toBe(result.redraw.n);
          await expect(root.locator("[data-ink-raster]")).toHaveCount(1);
        }
        await finishProfile(phase);
      };
      const duringErase = process.env.INK_HOLD === "erase";
      const hold = duringErase || process.env.INK_HOLD === "1";
      const releaseInk = () =>
        session.app.evaluate(() =>
          Reflect.get(globalThis, "__tauContentProductionAudit").resumeInk()
        );
      const traceWriting = process.env.INK_TRACE === "1";
      if (hold || traceWriting) {
        page.on("console", async message => {
          if (message.text().includes("本机保存未完成"))
            console.log(
              "INK_FAILURE",
              await message
                .args()[1]
                ?.evaluate(info => String(info?.error).slice(0, 180))
                .catch(() => undefined)
            );
        });
        await page.evaluate(() => {
          window.electron.on(
            "whiteboard-document:update",
            (_e: unknown, update: { error?: string }) => {
              if (update.error)
                performance.mark("ink-session-update-error-" + update.error.slice(0, 150));
            }
          );
          for (const event of ["drain", "resume", "detached"]) {
            window.electron.on("whiteboard-document:" + event, () =>
              performance.mark("ink-session-" + event)
            );
          }
        });
      }
      if (duringErase && !enabled("whole")) throw Error("交叠验证需要整笔擦除阶段");
      if (hold) {
        if (crash || (!packed && !automatic) || !enabled("write") || strokes < 3)
          throw Error("请单独验证后台保存与撤销");
        await session.app.evaluate(
          () => (Reflect.get(globalThis, "__tauContentProductionAudit").holdInk = true)
        );
      }
      if (crash) unblock = interruptInkSave(directory, crash);
      const inputs = traceWriting
        ? await root.evaluateHandle(node => {
            const trace = { down: 0, up: 0, captured: 0, cancelled: 0, missed: 0 };
            const watch = (event: PointerEvent) => {
              if (event.pointerType !== "pen") return;
              if (event.type === "pointerdown") trace.down++;
              if (event.type === "pointerup") trace.up++;
              if (event.type === "pointercancel") trace.cancelled++;
              if (event.type === "gotpointercapture") trace.captured++;
              if (
                (event.type === "pointerdown" || event.type === "pointerup") &&
                !(event.target instanceof Element && event.target.closest("[data-ink-input]"))
              )
                trace.missed++;
            };
            const names = [
              "pointerdown",
              "pointerup",
              "pointercancel",
              "gotpointercapture",
            ] as const;
            for (const name of names) window.addEventListener(name, watch, true);
            return () => {
              for (const name of names) window.removeEventListener(name, watch, true);
              return {
                ...trace,
                status: node.querySelector(".wb-ink [role=status]")?.textContent?.slice(0, 100),
                session: performance
                  .getEntriesByType("mark")
                  .filter(m => m.name.startsWith("ink-session-"))
                  .map(m => m.name),
              };
            };
          })
        : null;
      await draw(-1, 16);
      if (hold) {
        await expect
          .poll(() =>
            session.app.evaluate(
              () => !!Reflect.get(globalThis, "__tauContentProductionAudit").resumeInk
            )
          )
          .toBe(true);
        await page.keyboard.press("ControlOrMeta+z");
        await expect(visible).toHaveCount(firstScreen);
        await page.keyboard.press("ControlOrMeta+Shift+z");
        await expect(visible).toHaveCount(firstScreen + 1);
      }
      await run("write", async () => {
        for (const [row, n] of steps.entries()) await draw(row, n);
      });
      if (hold) {
        await expect(visible).toHaveCount(firstScreen + 1 + steps.length);
        await page.keyboard.press("ControlOrMeta+z");
        steps.pop();
        await expect(visible).toHaveCount(firstScreen + 1 + steps.length);
        await expect.poll(() => draftCount(page)).toBe(steps.length + 2);
        console.log("INK_IN_FLIGHT", steps.length + 2);
        if (!duringErase) await releaseInk();
      }
      const total = size + 1 + (enabled("write") ? steps.length : 0);
      if (inputs) {
        const report = await inputs.evaluate(stop => stop());
        await inputs.dispose();
        console.log("INK_INPUT", JSON.stringify(report));
        const expected = 1 + (enabled("write") ? strokes : 0);
        expect(report).toMatchObject({
          down: expected,
          up: expected,
          captured: expected,
          missed: 0,
          cancelled: 0,
        });
      }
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
          const position = () =>
            root
              .locator("svg[data-whiteboard-canvas]")
              .first()
              .evaluate(svg => ({
                y: (svg as SVGSVGElement).getScreenCTM()?.f,
                view: svg.getAttribute("viewBox"),
                first: svg
                  .querySelector("[data-wb-stroke]")
                  ?.getAttribute("data-wb-stroke")
                  ?.split(".")
                  .at(-1),
                missing: svg.querySelectorAll("[data-ink-unavailable]").length,
              }));
          const origin = await position();
          const pages = 8 * (screens - 1);
          for (let step = 0; step < pages; step++) await scroll(delta);
          const stroke = (index: number) =>
            root.locator(
              blocked ? `[data-wb-stroke$=".ink-${index}"]` : `[data-wb-stroke="ink-${index}"]`
            );
          await expect(stroke(size - 1)).toHaveCount(1);
          await expect(stroke(0)).toHaveCount(0);
          if (packed) await expect(stage).toBeVisible();
          const end = await position();
          await draw(0, 24);
          for (let step = 0; step < pages; step++) await scroll(-delta);
          if (packed) await expect(stage).toBeVisible({ timeout: 15000 });
          const returned = await position();
          console.log("INK_PAN", JSON.stringify({ origin, end, returned }));
          await expect(stroke(0)).toHaveCount(1);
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
      const sweep = async (startX: number, release = false) => {
        await pen("mousePressed", startX, y - 25);
        for (let i = 0; i < 40; i++) {
          await pen("mouseMoved", startX + i * 2, y - 25 + 4 * i);
          if (i === 10 && release) {
            const count = steps.length + 2 + (distant ? 1 : 0);
            await expect.poll(() => draftCount(page)).toBe(count);
            await releaseInk();
            await expect.poll(() => draftCount(page)).toBeLessThan(count);
            console.log("INK_RECEIPT_DURING_ERASE", count);
          }
        }
        await pen("mouseReleased", startX + 80, y + 135);
      };
      if (enabled("erase")) {
        const before = Date.now();
        await click("橡皮 · 局部");
        console.log("ERASER_SWITCH", Date.now() - before);
        await run("erase", () => sweep(x + (eraseOriginal ? 246 : 30)));
      }
      for (let round = 0; enabled("whole") && round < eraseRounds; round++) {
        if (!round) await click("橡皮 · 整笔");
        const shown = async () =>
          root.evaluate(node => {
            const raster = node.querySelector("[data-ink-raster]");
            return raster
              ? Number(raster.getAttribute("data-ink-raster"))
              : node.querySelectorAll("svg[data-whiteboard-canvas] [data-wb-stroke]").length;
          });
        const trace = hold
          ? await root.evaluateHandle(node => {
              const input = node.querySelector("[data-ink-input]");
              const events: string[] = [];
              let min = Infinity;
              const observer = new MutationObserver(() => {
                const count = node.querySelectorAll("[data-wb-stroke]").length;
                min = Math.min(min, count);
              });
              observer.observe(node, { childList: true, subtree: true });
              const inspect = (event: Event) =>
                events.push(event.type + ":" + String(event.target === input));
              const names = [
                "pointerdown",
                "gotpointercapture",
                "lostpointercapture",
                "pointercancel",
                "pointerup",
              ];
              for (const name of names) node.addEventListener(name, inspect, true);
              return () => {
                for (const name of names) node.removeEventListener(name, inspect, true);
                observer.disconnect();
                return {
                  events,
                  session: performance
                    .getEntriesByType("mark")
                    .filter(m => m.name.startsWith("ink-session-"))
                    .map(m => m.name),
                  retry: Array.from(document.querySelectorAll("button")).some(button =>
                    button.textContent?.includes("重试保存")
                  ),
                  min,
                  same: node.querySelector("[data-ink-input]") === input,
                  status: node.querySelector(".wb-ink [role=status]")?.textContent?.slice(0, 130),
                  missing: node.querySelectorAll("[data-ink-unavailable]").length,
                };
              };
            })
          : null;
        const mounted = await shown();
        await run("whole", () => sweep(x + 210, round === 0 && duringErase));
        const removed = mounted - (await shown());
        if (trace) {
          console.log(
            "INK_GESTURE",
            JSON.stringify({ mounted, removed, ...(await trace.evaluate(stop => stop())) })
          );
          await trace.dispose();
        }
        if (hold && !removed) {
          await page.evaluate(
            () =>
              new Promise(resolve =>
                requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))
              )
          );
          console.log(
            "INK_LATE",
            await shown(),
            await draftCount(page),
            await root.getByRole("status").allTextContents()
          );
        }
        expect(removed).toBeGreaterThan(0);
        console.log("INK_REMOVED", removed);
        await page.keyboard.press("ControlOrMeta+z");
        await expect.poll(shown).toBe(mounted);
      }
      if (original) console.log("INK_VIEW_READ", JSON.stringify(await inkReads(session.app)));
      if (crash && unblock) {
        await expect.poll(() => draftCount(page)).toBe(total - size);
        await expect(page.getByRole("button", { name: "重试保存", exact: true })).toBeVisible({
          timeout: 15000,
        });
        const before = inkStorage(directory, id);
        console.log("INK_INTERRUPTED", crash, JSON.stringify(before));
        if (crash === "before") expect(before.pending).toBe(0);
        else expect(before.pending).toBeGreaterThan(0);
        const child = session.app.process();
        const done = new Promise<void>(resolve => child.once("exit", () => resolve()));
        child.kill("SIGKILL");
        await done;
        app = undefined;
        unblock();
        unblock = undefined;
        Object.assign(session, await session.launch());
        page = session.page;
        initial = 0;
        list = page.getByRole("button", { name: "白板", exact: true }).first();
        await list.click();
        await page
          .locator("article[data-whiteboard-id]")
          .filter({ hasText: title })
          .first()
          .click();
        root = page.locator("[data-whiteboard-root]:visible").first();
        await expect(root.locator("[data-wb-stroke]")).toHaveCount(firstScreen + total - size, {
          timeout: 20000,
        });
        await expect.poll(() => draftCount(page), { timeout: 30000 }).toBe(0);
        console.log("INK_RECOVERED", total - size);
      }
      await list.click();
      await expect(root).toBeHidden();
      if (sync) await expect.poll(session.uploads, { timeout: 30000 }).toBeGreaterThan(initial);
      else expect(session.uploads()).toBe(0);
      await settle();
      const readStored = (page: Page, id: number) =>
        page.evaluate(async id => {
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
      const summary = await page.evaluate(async title => {
        const boards = await window.electron.invoke<
          {
            title: string;
            whiteboardContentList: {
              data: { children: { type: string; data?: Record<string, unknown> }[] };
            }[];
          }[]
        >("get-all-white-boards");
        const board = boards.find(b => b.title === title);
        if (!board) throw Error("找不到手写压测白板");
        const blocks = board.whiteboardContentList
          .flatMap(p => p.data.children)
          .filter(
            n => n.type === "host.whiteboard.ink-block" || n.type === "host.whiteboard.ink-pack"
          );
        const raw = blocks.reduce(
          (sum, n) =>
            sum +
            Object.keys(n.data ?? {}).filter(key => key.startsWith("s/") || key.startsWith("e/"))
              .length,
          0
        );
        return {
          bytes: new TextEncoder().encode(JSON.stringify(board)).length,
          blocks: blocks.length,
          packs: blocks.filter(b => b.type === "host.whiteboard.ink-pack").length,
          raw,
          strokes: blocks.reduce((sum, block) => sum + Number(block.data?.strokeCount), 0),
        };
      }, title);
      console.log("INK_LIST", JSON.stringify(summary));
      expect(summary.raw).toBe(0);
      expect(summary.strokes).toBe(total + (distant ? 1 : 0) - (blocked ? 0 : size));
      const saved = await readStored(page, id);
      const managed = !!original || automatic || summary.packs > 0;
      const storage = managed ? inkStorage(directory, id) : undefined;
      if (storage) {
        console.log("INK_STORAGE", JSON.stringify(storage));
        expect(storage.originals).toBeGreaterThan(original?.stored ?? 0);
        expect(storage.files).toBeGreaterThan(original?.files ?? 0);
        expect(storage.state).toBe(Buffer.byteLength(saved, "base64"));
      }
      let originals: Awaited<ReturnType<typeof verifyPacks>> | undefined;
      if (session.relay && process.env.INK_PEER === "1") {
        const other = realpathSync(await createSandbox("tau-ink-peer-"));
        let peer: ElectronApplication | undefined;
        try {
          const receiver = await bootBoard(other, true, app => (peer = app), {
            source: session.source,
            epoch: session.epoch,
            relay: session.relay,
          });
          const received = await receiver.page.evaluate(async title => {
            const boards =
              await window.electron.invoke<{ title: string; whiteboardContentIds: number[] }[]>(
                "get-all-white-boards"
              );
            return boards.find(item => item.title === title)?.whiteboardContentIds[0];
          }, title);
          if (!received) throw Error("接收端没有找到同步白板");
          const state = await readStored(receiver.page, received);
          const same = Buffer.from(state, "base64").equals(Buffer.from(saved, "base64"));
          expect(same, "接收库重开后的 Yjs 状态与发送库不一致").toBe(true);
          if (managed) {
            const remoteStorage = inkStorage(other, received);
            console.log("INK_REMOTE_STORAGE", JSON.stringify(remoteStorage));
            expect(remoteStorage.originals).toBe(storage?.originals);
            expect(remoteStorage.files).toBe(storage?.files);
            const welcome = receiver.page.getByRole("button", { name: "先全部打开", exact: true });
            if (await welcome.isVisible()) await welcome.click();
            const listB = receiver.page.getByRole("button", { name: "白板", exact: true }).first();
            await listB.click();
            await receiver.page.evaluate(observeOpening, false);
            await receiver.page
              .locator("article[data-whiteboard-id]")
              .filter({ hasText: title })
              .first()
              .click();
            const rootB = receiver.page.locator("[data-whiteboard-root]:visible").first();
            await expect(rootB.locator('[data-wb-stroke$=".ink-0"]')).toHaveCount(1, {
              timeout: 30000,
            });
            await expect(rootB.locator("[data-ink-unavailable]")).toHaveCount(0, {
              timeout: 30000,
            });
            const remote = await inkReads(receiver.app);
            const visibleCommit = await receiver.page.evaluate(() => {
              const start = performance.getEntriesByName("ink-board-click")[0];
              const end = performance.getEntriesByName("ink-visible-commit")[0];
              return start && end ? Math.round(end.startTime - start.startTime) : null;
            });
            console.log("INK_REMOTE_READ", JSON.stringify({ ...remote, visibleCommit }));
            if (original || automatic) expect(remote.count).toBeGreaterThan(0);
            if (original && screens >= 8 && original.files > 3)
              expect(remote.bytes).toBeLessThan(original.stored);
            await listB.click();
            await expect(rootB).toBeHidden();
            originals = await verifyPacks(receiver.page, received);
          }
          console.log("INK_PEER", Buffer.byteLength(state, "base64"));
        } finally {
          await disposeSandbox(other, peer);
        }
      }
      if (managed && !originals) originals = await verifyPacks(page, id);
      const doc = new Y.Doc({ gc: false });
      Y.applyUpdate(doc, Buffer.from(saved, "base64"));
      const model = new WhiteboardModel(doc);
      try {
        const snapshot = model.read();
        const roots = snapshot.pages[0].children;
        const blocks = new InkBlocks((await prepareBuiltinWhiteboardTypes()).types, originals);
        const nodes = blocks.read(roots);
        if (managed) {
          const added = roots.filter(
            r => r.type === "host.whiteboard.ink-pack" && r.data.byFile === true
          );
          const published = added.reduce(
            (count, root) => count + Object.keys(root.data).filter(k => k.startsWith("s/")).length,
            0
          );
          console.log("INK_PUBLISHED", JSON.stringify({ strokes: published, files: added.length }));
          const appended = total - size + (distant ? 1 : 0);
          if (crossing) {
            expect(published).toBeGreaterThan(0);
            expect(published).toBeLessThan(appended);
            const sourceIds = new Set(added.map(n => n.id));
            for (const [index, node] of nodes.slice(size).entries()) {
              expect(sourceIds.has(node.id.split(".")[0])).toBe(index >= appended - published);
            }
          } else if (original || automatic) expect(published).toBe(appended);
          expect(added.length + (original?.files ?? 0)).toBe(storage?.files);
        }
        expect(blocks.active).toBe(true);
        expect(nodes.slice(size).every(node => blocks.contains(node))).toBe(true);
        if (blocked) {
          for (let i = 0; i < size; i++) {
            const stroke = nodes[i];
            if (!stroke.id.endsWith(".ink-" + i)) throw Error("原笔身份或层序变化 " + i);
            const points = stroke.children[0].data.points as {
              x: number;
              y: number;
              pressure: number;
              time?: number;
            }[];
            if (
              points.length !== samples ||
              points.some((point, k) => {
                const x = stroke.geometry.x,
                  y = stroke.geometry.y;
                const px = x + k * 1.8,
                  py = y + 24 + 20 * Math.sin(k / 6 + i);
                if (!pressure) return point.x !== px || point.y !== py || point.pressure !== 0.5;
                return (
                  point.x !== px - x ||
                  point.y !== py - (y + 24 + 20 * Math.sin(i)) ||
                  point.pressure !==
                    Math.round(1024 * (0.1 + 0.8 * Math.sin((k * Math.PI) / (samples - 1)))) /
                      1024 ||
                  point.time !== (k * 1000) / 240
                );
              })
            )
              throw Error("原笔点值变化 " + i);
          }
        }
        expect(snapshot.pages[0].recovery).toHaveLength(0);
        let cut = 0,
          originalCuts = 0;
        for (const [i, n] of nodes.entries()) {
          if (!Object.keys(n.data).some(k => k.startsWith("cut-"))) continue;
          cut++;
          if (i < size) originalCuts++;
        }
        if (enabled("erase") && eraseOriginal) expect(originalCuts).toBeGreaterThan(0);
        if (enabled("erase")) expect(cut).toBeGreaterThan(0);
        console.log("INK_STORED", {
          size,
          screens,
          sync,
          uploads: session.uploads() - initial,
          count: nodes.length,
          physical: model.elements.size,
          cut,
          originalCuts,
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
      unblock?.();
      await disposeSandbox(directory, app, relay?.close.bind(relay));
    }
  });
