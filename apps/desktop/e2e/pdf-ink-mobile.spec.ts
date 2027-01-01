import { chromium, expect, test, type Page } from "@playwright/test";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createServer } from "vite";
import {
  decodeInk,
  type PdfInkSource,
  type PdfInkWrite,
  type PdfInkPage,
} from "@tau/pdf-ink/contract";
import {
  commitPdfInk,
  pendingPdfInk,
  readPdfInkPage,
  stagePdfInk,
} from "../src-electron/main/modules/tables/pdf-ink";
import {
  control,
  drag,
  drawWithPen,
  paper,
  selectTool,
  verifySamples,
  verifyTransformedInk,
  verifyConcurrentInk,
  worksheet,
  type Point,
} from "./pdf-ink-gestures";

const revision = createHash("sha256").update(readFileSync(worksheet)).digest("hex");

type SourceContext = { source: PdfInkSource; context: { database: string; generation: string } };
type Command =
  | ["snip", { pageIndex: number; dataUrl: string }]
  | ["pdf_ink_page", SourceContext & { pageIndex: number }]
  | ["pdf_ink_pending", SourceContext]
  | ["pdf_ink_stage" | "pdf_ink_commit", SourceContext & PdfInkWrite];

async function bridge(page: Page, db: Database.Database, loseAck: boolean) {
  let firstPage: PdfInkPage | undefined;
  const captures: { pageIndex: number; digest: string }[] = [];
  const source: PdfInkSource = {
    pdfId: 1,
    createdAt: 12,
    sourceId: "ink",
    revision,
    pageCount: 2,
    isLocal: true,
    filePath: "worksheet.pdf",
    remoteUrl: "",
  };
  // Web 验证只替换 Tauri 的传输，使用同一契约的桌面 SQLite 实现检查页面结果。
  await page.exposeFunction("pdfInkCommand", (...[command, args]: Command) => {
    if (command === "snip") {
      const { pageIndex, dataUrl } = args;
      captures.push({ pageIndex, digest: createHash("sha256").update(dataUrl).digest("hex") });
      return;
    }
    expect(args.source).toEqual(source);
    expect(args.context).toMatchObject({ database: "ink.db", generation: "current" });
    switch (command) {
      case "pdf_ink_page": {
        const result = readPdfInkPage(db, args.source, args.pageIndex);
        if (!args.pageIndex) firstPage = result;
        return result;
      }
      case "pdf_ink_pending":
        return pendingPdfInk(db, args.source);
      case "pdf_ink_stage":
        return stagePdfInk(db, args);
      case "pdf_ink_commit": {
        const result = commitPdfInk(db, args);
        if (loseAck) {
          loseAck = false;
          throw new Error("模拟落盘后连接中断");
        }
        return result;
      }
      default:
        throw Error("意外的移动命令 " + command);
    }
  });
  const notice = (table: string) =>
    page.evaluate(name => {
      window.dispatchEvent(new CustomEvent("replica", { detail: name }));
    }, table);
  return {
    page,
    async updateRevision(hash: string) {
      db.prepare("UPDATE pdfs SET content_hash=? WHERE id=1").run(hash);
      await notice("pdfs");
    },
    async receive(table: "pdf_ink_strokes" | "pdf_ink_erasures") {
      await notice(table);
      await expect.poll(() => firstPage).toEqual(readPdfInkPage(db, source, 0));
    },
    read: (index: number) => readPdfInkPage(db, source, index),
    async snip() {
      const before = captures.length;
      await page.locator("[data-action=snip]").click();
      const first = await paper(page, 1);
      await drag(page, first(0.2, 0.3), first(0.8, 0.7));
      await expect.poll(() => captures.length).toBe(before + 1);
      return captures[before];
    },
  };
}

async function interruptFinger(
  page: Page,
  first: (x: number, y: number) => Point,
  reason: "cancel" | "pinch"
) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const finger = (id: number, x: number) => ({
      ...first(x, 0.7),
      id,
      radiusX: 5,
      radiusY: 5,
      force: 0.7,
    });
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [finger(1, 0.35)],
    });
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [finger(1, 0.32)],
    });
    if (reason === "cancel") {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
      return;
    }
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [finger(1, 0.32), finger(2, 0.68)],
    });
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [finger(1, 0.24), finger(2, 0.76)],
    });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await cdp.detach();
  }
}

type OpenReader = (
  viewport?: { width: number; height: number },
  loseAck?: boolean
) => ReturnType<typeof bridge>;

async function withReaders(run: (open: OpenReader) => Promise<void>) {
  test.setTimeout(120_000);
  const root = resolve(__dirname, "../../mobile");
  const server = await createServer({
    root,
    mode: "test",
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false },
    optimizeDeps: { entries: ["validation/pdf-ink/index.html"] },
  });
  const db = new Database(":memory:");
  const browser = await chromium.launch({ channel: process.env.TAU_BROWSER_CHANNEL });
  try {
    db.exec(readFileSync(resolve(root, "../../packages/db-schema/schema/main.sql"), "utf8"));
    db.exec("INSERT INTO library_identity VALUES(1,'ink','baseline',NULL,1)");
    db.prepare(
      "INSERT INTO pdfs(id,create_time,update_time,file_path,is_local,content_hash) VALUES(1,12,12,'worksheet.pdf',1,?)"
    ).run(revision);
    await server.listen();
    const origin = server.resolvedUrls?.local[0];
    if (!origin) throw new Error("移动阅读器验证服务不可用");
    const errors: string[] = [];
    const open: OpenReader = async (viewport = { width: 390, height: 844 }, loseAck = false) => {
      const page = await browser.newPage({
        viewport,
        deviceScaleFactor: 2,
        isMobile: true,
        hasTouch: true,
        locale: "zh-CN",
      });
      page.on("pageerror", error => errors.push(error.message));
      const client = await bridge(page, db, loseAck);
      await page.goto(new URL("validation/pdf-ink/", origin).href);
      await expect(page.locator("main[data-current='1']")).toBeVisible();
      return client;
    };
    await run(open);
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
    db.close();
    await server.close();
  }
}
test("旋转后的点击、局部擦除和导出在同一位置保留切口及原纸裁切", async () => {
  await withReaders(async open => {
    const { page } = await open();
    await verifyTransformedInk(page);
  });
});

test("异地平移与旋转合并越界后，显示、选中、导出和再次移动使用相同的纸内位置", async () => {
  await withReaders(async open => {
    const { page } = await open();
    await verifyConcurrentInk(page);
  });
});

test("仅正常抬笔接受停顿规整，续写、失焦和荧光笔保留原轨迹", async () => {
  await withReaders(async open => {
    const { page, read } = await open({ width: 900, height: 1000 });
    await page.clock.install();
    await page.locator("[data-action=write]").click();
    await selectTool(page, "mono");
    const point = await paper(page, 1);
    for (const [index, end] of ["up", "resume", "blur", "highlight"].entries()) {
      if (end === "highlight") await selectTool(page, "high");
      const y = 0.3 + index * 0.13;
      const start = point(0.25, y);
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      for (const offset of [point(0.45, y + 0.01), point(0.65, y)]) {
        await page.mouse.move(offset.x, offset.y, { steps: 6 });
      }
      await page.clock.fastForward(350);
      expect(read(0).strokes.length).toBe(index);
      if (end === "resume") {
        const extra = point(0.7, y + 0.06);
        await page.mouse.move(extra.x, extra.y);
      }
      if (end === "blur")
        await page.evaluate(() => {
          window.dispatchEvent(new FocusEvent("blur"));
        });
      await page.mouse.up();
      await expect.poll(() => read(0).strokes.length).toBe(index + 1);
      const { rows } = decodeInk(read(0).strokes[index].ink);
      const ys = rows.filter((_, i) => i % 4 === 1);
      const range = Math.max(...ys) - Math.min(...ys);
      if (end === "up") expect(range).toBeLessThan(1);
      else expect(range).toBeGreaterThan(end === "resume" ? 25 : 3);
    }
  });
});

test("PDF 手写时暂用激光笔，分段消退并返回原工具，不修改笔迹和历史", async () => {
  await withReaders(async open => {
    const { page, read } = await open();
    await page.clock.install();
    await page.locator("[data-action=write]").click();
    await selectTool(page, "mono");
    const point = await paper(page, 1);
    await drag(page, point(0.2, 0.5), point(0.8, 0.5));
    await expect.poll(() => read(0).strokes.length).toBe(1);
    const before = read(0);
    await selectTool(page, "whole");
    await page.keyboard.press("k");
    const layer = page.locator('[data-tool="laser"]');
    await expect(layer).toBeVisible();
    const paths = layer.locator("svg path[d]");
    await drag(page, point(0.3, 0.4), point(0.3, 0.6));
    await drag(page, point(0.7, 0.4), point(0.7, 0.6));
    await page.clock.runFor(32);
    const widths = await paths.evaluateAll(items =>
      items.map(item => item.getBoundingClientRect().width)
    );
    expect(widths).toHaveLength(2);
    expect(Math.max(...widths)).toBeLessThan(point(0.7, 0.4).x - point(0.3, 0.4).x);
    await page.clock.fastForward(1000);
    await expect(paths).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(control(page, "whole")).toHaveAttribute("aria-pressed", "true");
    expect(read(0)).toEqual(before);
    await control(page, "undo").click();
    await expect
      .poll(() => read(0).erasures)
      .toMatchObject([{ strokeId: before.strokes[0].id, mask: null }]);
    await page.keyboard.press("Escape");
    await expect(control(page, "whole")).toBeHidden();
  });
});

test("套索绕中心旋转后再等比缩放，依次撤销保留原笔", async () => {
  await withReaders(async open => {
    const { page, read } = await open({ width: 900, height: 1000 });
    await page.locator("[data-action=write]").click();
    await selectTool(page, "mono");
    const point = await paper(page, 1);
    await drag(page, point(0.4, 0.5), point(0.6, 0.5));
    await expect.poll(() => read(0).strokes.length).toBe(1);
    const prior = read(0);
    await selectTool(page, "lasso");
    const select = async (at: Point) => {
      await page.mouse.click(at.x, at.y);
      const frame = page
        .locator('[data-page-number="1"] svg rect[vector-effect="non-scaling-stroke"]:visible')
        .first();
      await expect(frame).toBeVisible();
      const box = await frame.boundingBox();
      if (!box) throw Error("选区未就绪");
      return box;
    };
    const first = await select(point(0.5, 0.5));
    const center = { x: first.x + first.width / 2, y: first.y + first.height / 2 };
    const transform = () => JSON.parse(read(0).strokes[0].transform ?? "{}");
    await drag(page, { x: center.x, y: first.y - 26 }, { x: center.x + 80, y: center.y });
    await expect.poll(() => transform().rotation).toBeCloseTo(90, 0);
    const rotated = read(0);
    const second = await select(center);
    expect(second.height).toBeGreaterThan(second.width);
    await drag(
      page,
      { x: second.x + second.width, y: second.y + second.height },
      { x: second.x + 1.5 * second.width, y: second.y + 1.5 * second.height }
    );
    await expect.poll(() => transform().scale).toBeCloseTo(1.5, 1);
    expect(transform().rotation).toBeCloseTo(90, 0);
    expect(read(0).strokes[0].ink).toBe(prior.strokes[0].ink);
    await control(page, "undo").click();
    await expect.poll(() => read(0)).toEqual(rotated);
    await control(page, "undo").click();
    await expect.poll(() => read(0)).toEqual(prior);
  });
});

test("纸边两笔一起旋转不能把一笔送出纸面，重开还能单独圈回拖动", async () => {
  await withReaders(async open => {
    const { page, read } = await open({ width: 900, height: 1000 });
    await page.locator("[data-action=write]").click();
    await selectTool(page, "mono");
    const point = await paper(page, 1);
    for (const x of [0.25, 0.75]) await drag(page, point(x, 0.2), point(x, 0.24));
    await expect.poll(() => read(0).strokes.length).toBe(2);
    await selectTool(page, "lasso");
    await drag(
      page,
      point(0.15, 0.1),
      point(0.85, 0.1),
      point(0.85, 0.3),
      point(0.15, 0.3),
      point(0.15, 0.1)
    );
    const frame = page
      .locator('[data-page-number="1"] svg rect[vector-effect="non-scaling-stroke"]:visible')
      .first();
    const group = await frame.boundingBox({ timeout: 4000 });
    if (!group) throw Error("两笔未圈中");
    const center = point(0.5, 0.22);
    await drag(page, { x: center.x, y: group.y - 26 }, point(0.7, 0.22));
    await expect.poll(() => read(0).strokes.every(item => !!item.transform)).toBe(true);
    await page.reload();
    await expect(page.locator("main[data-current='1']")).toBeVisible();
    await page.locator("[data-action=write]").click();
    await selectTool(page, "lasso");
    const p = await paper(page, 1);
    await drag(page, p(0.15, 0.3), p(0.15, -0.01), p(0.4, -0.01), p(0.4, 0.3), p(0.15, 0.3));
    const single = await frame.boundingBox({ timeout: 4000 });
    if (!single) throw Error("靠上边的笔旋转后无法选回");
    await drag(
      page,
      { x: single.x + single.width / 2, y: single.y + single.height / 2 },
      p(0.25, 0.5)
    );
    await expect.poll(() => read(0).strokes[0].dy).toBeGreaterThan(100);
    expect(read(0).strokes[1].dy).toBe(0);
  });
});

test("旧笔盒升级后自定义笔与同型主笔独立，其他槽损坏仍能恢复其余设置", async () => {
  await withReaders(async open => {
    const { page, read } = await open();
    await page.locator("[data-action=write]").click();
    await selectTool(page, "mono");
    await control(page, "mono").click();
    await page.getByRole("button", { name: "绿色", exact: true }).click({ timeout: 4000 });
    const originalColor = await page.evaluate(() => {
      const key = "pdf-ink-tools";
      const { pens, tool, finger, diameter } = JSON.parse(localStorage.getItem(key) ?? "{}");
      localStorage.setItem(key, JSON.stringify({ pens, tool, finger, diameter }));
      return pens.mono.color;
    });
    const reopen = async () => {
      await page.reload();
      await expect(page.locator("main[data-current='1']")).toBeVisible();
      await page.locator("[data-action=write]").click();
      await expect(control(page, "undo")).toBeVisible();
    };
    await reopen();
    await expect(control(page, "mono")).toHaveAttribute("aria-pressed", "true");
    const fourth = page.getByRole("button", { name: /笔 4$/ });
    await fourth.click();
    await fourth.click();
    const settings = page.locator("[data-pdf-ink-ui] [data-pdf-ink-ui]");
    await settings.getByRole("button", { name: "等宽笔", exact: true }).click({ timeout: 4000 });
    await settings.getByRole("button", { name: "紫色", exact: true }).click({ timeout: 4000 });
    const chosenColor = await page.evaluate(() => {
      const key = "pdf-ink-tools";
      const value = JSON.parse(localStorage.getItem(key) ?? "{}");
      value.pens.high.width = -1;
      value.extra[1] = null;
      localStorage.setItem(key, JSON.stringify(value));
      return value.extra[0].color;
    });
    await reopen();
    await expect(fourth).toHaveAttribute("aria-pressed", "true");
    const first = await paper(page, 1);
    await drag(page, first(0.2, 0.3), first(0.6, 0.3));
    await selectTool(page, "mono");
    await drag(page, first(0.2, 0.5), first(0.6, 0.5));
    await expect.poll(() => read(0).strokes.length).toBe(2);
    const [custom, main] = read(0).strokes.map(item => decodeInk(item.ink).data);
    expect(custom.tool).toBe("mono");
    expect(main.tool).toBe("mono");
    expect(chosenColor).not.toBe(originalColor);
    expect(custom.color).toBe(chosenColor);
    expect(main.color).toBe(originalColor);
  });
});

test("移动阅读器页内压感、重开擦除、双指接管与框选来源隔离", async () => {
  await withReaders(async open => {
    const { page, read, snip } = await open(undefined, true);
    const original = await snip();
    expect(original.pageIndex).toBe(0);
    await page.locator("[data-action=write]").click();
    await selectTool(page, "pen");
    const first = await paper(page, 1);
    await drawWithPen(page, first(0.28, 0.5), first(0.72, 0.5));
    await expect.poll(() => read(0).strokes.length).toBe(1);

    const notice = page.getByRole("alert");
    await expect(notice).toBeVisible();
    await expect(control(page, "pen")).toBeDisabled();
    await expect(control(page, "undo")).toBeDisabled();
    await notice.getByRole("button").click();
    await expect(notice).toBeHidden();
    await expect(control(page, "undo")).toBeEnabled();
    expect(read(0).strokes).toHaveLength(1);
    const rows = verifySamples(read(0).strokes[0], { x: 269, y: 250 }, { x: 691, y: 250 });
    const pressure = rows.filter((_, i) => i % 4 === 2);
    expect(pressure[0]).toBeCloseTo(0.125, 1);
    expect(Math.max(...pressure)).toBeGreaterThan(0.7);
    expect(read(1).strokes).toEqual([]);
    // 移动端复制取图用 PDF 的渲染内容，私有笔迹不能进入发送的数据。
    await control(page, "done").click();
    await expect(control(page, "pen")).toBeHidden();
    expect(await snip()).toEqual(original);

    await page.reload();
    await expect(page.locator(`main[data-current="1"]`)).toBeVisible();
    await page.locator("[data-action=write]").click();
    await selectTool(page, "erase");
    const reopened = await paper(page, 1);
    await drag(page, reopened(0.5, 0.35), reopened(0.5, 0.65));
    await expect.poll(() => read(0).erasures.length).toBe(1);
    const [cut] = read(0).erasures;
    expect(cut.strokeId).toBe(read(0).strokes[0].id);
    expect(cut.mask).not.toBeNull();

    await selectTool(page, "lasso");
    await drag(
      page,
      reopened(0.2, 0.33),
      reopened(0.8, 0.33),
      reopened(0.8, 0.66),
      reopened(0.2, 0.66),
      reopened(0.2, 0.33)
    );
    await drag(page, reopened(0.4, 0.5), reopened(0.45, 0.62));
    await expect.poll(() => Math.abs(read(0).strokes[0].dx - 48)).toBeLessThan(5);
    expect(Math.abs(read(0).strokes[0].dy - 60)).toBeLessThan(5);
    expect(read(0).erasures).toEqual([cut]);
    await control(page, "undo").click();
    await expect.poll(() => read(0).strokes[0].dx).toBe(0);
    await control(page, "undo").click();
    await expect.poll(() => read(0).erasures).toEqual([]);
    await expect(control(page, "undo")).toBeDisabled();

    await selectTool(page, "mono");
    const second = await paper(page, 2);
    await drawWithPen(page, second(0.4, 0.3), reopened(0.4, 0.85));
    await expect.poll(() => read(1).strokes.length).toBe(1);
    expect(read(0).strokes.length).toBe(1);
    const { rows: fromSecond } = decodeInk(read(1).strokes[0].ink);
    expect(Math.abs(fromSecond[1] - 150)).toBeLessThan(5);

    // 页外段挪回纸面后仍不可被擦除。若误命中，这里的第一次撤销会撤销整擦而非移动。
    await selectTool(page, "lasso");
    const visible = second(0.4, 0.2);
    await page.mouse.click(visible.x, visible.y);
    await drag(page, visible, second(0.4, 0.5));
    await expect.poll(() => Math.abs(read(1).strokes[0].dy - 150)).toBeLessThan(5);
    await selectTool(page, "whole");
    await page.mouse.click(visible.x, visible.y);
    await control(page, "undo").click();
    await expect.poll(() => read(1).strokes[0].dy).toBe(0);
    await control(page, "redo").click();
    await expect.poll(() => Math.abs(read(1).strokes[0].dy - 150)).toBeLessThan(5);
    const moved = second(0.4, 0.5);
    await page.mouse.click(moved.x, moved.y);
    await expect
      .poll(() => read(1).erasures)
      .toMatchObject([{ strokeId: read(1).strokes[0].id, mask: null }]);
    await control(page, "undo").click();
    await expect.poll(() => read(1).erasures).toEqual([]);
    await selectTool(page, "mono");
    const finger = control(page, "finger");
    await expect(finger).toHaveAttribute("aria-pressed", "false");
    const tap = second(0.65, 0.4);
    await page.touchscreen.tap(tap.x, tap.y);
    await finger.click();
    await expect(finger).toHaveAttribute("aria-pressed", "true");
    await page.touchscreen.tap(tap.x, tap.y);
    await expect.poll(() => read(1).strokes.length).toBe(2);
    const { rows: dot } = decodeInk(read(1).strokes[1].ink);
    expect(Math.abs(dot[0] - 624)).toBeLessThan(5);
    expect(Math.abs(dot[1] - 200)).toBeLessThan(5);
    expect(dot[2]).toBe(-1);

    const zoom = async () => Number(await page.locator("main").getAttribute("data-zoom"));
    const initialZoom = await zoom();
    await interruptFinger(page, reopened, "cancel");
    await interruptFinger(page, reopened, "pinch");
    await expect.poll(zoom).toBeGreaterThan(initialZoom);
    await control(page, "done").click();
    await expect(control(page, "pen")).toBeHidden();
    expect(read(0).strokes.length).toBe(1);
    expect(read(1).strokes.length).toBe(2);
  });
});

test("平板旋转书写，手机收到变更后局擦，双方各自撤销仍保留对方的修改", async () => {
  await withReaders(async open => {
    const { page: phone, read, receive } = await open();
    await phone.locator("[data-action=write]").click();
    await selectTool(phone, "erase");
    const mobile = await paper(phone, 1);
    const { page: tablet, receive: onTablet } = await open({ width: 768, height: 1280 });
    await tablet.locator("[data-action=rotate]").click();
    const first = tablet.locator('[data-page-number="1"]').first();
    await expect
      .poll(async () => {
        const box = await first.boundingBox();
        return box ? box.height / box.width : 0;
      })
      .toBeGreaterThan(1.8);
    await tablet.locator("[data-action=write]").click();
    await selectTool(tablet, "high");
    const rotated = await paper(tablet, 1);
    await drawWithPen(tablet, rotated(0.7, 0.27), rotated(0.7, 0.52));
    await expect.poll(() => read(0).strokes.length).toBe(1);
    const [line] = read(0).strokes;
    verifySamples(line, { x: 259, y: 150 }, { x: 499, y: 150 });
    const { data } = decodeInk(line.ink);
    expect(data.tool).toBe("high");
    expect(data.opacity).toBeGreaterThan(0);
    expect(data.opacity).toBeLessThan(1);

    await receive("pdf_ink_strokes");
    await expect(control(phone, "undo")).toBeDisabled();
    await drag(phone, mobile(0.42, 0.2), mobile(0.42, 0.4));
    await expect.poll(() => read(0).erasures.length).toBe(1);
    const [cut] = read(0).erasures;
    expect(cut.strokeId).toBe(line.id);
    expect(cut.mask).not.toBeNull();

    await onTablet("pdf_ink_erasures");
    await selectTool(tablet, "lasso");
    const anchor = rotated(0.7, 0.31);
    await tablet.mouse.click(anchor.x, anchor.y);
    await drag(tablet, anchor, rotated(0.6, 0.41));
    await expect.poll(() => Math.abs(read(0).strokes[0].dx - 96)).toBeLessThan(5);
    const [moved] = read(0).strokes;
    expect(Math.abs(moved.dy - 50)).toBeLessThan(5);
    expect(read(0).erasures).toEqual([cut]);

    await receive("pdf_ink_strokes");
    await control(phone, "undo").click();
    await expect.poll(() => read(0).erasures).toEqual([]);
    expect(read(0).strokes).toEqual([moved]);
    await onTablet("pdf_ink_erasures");
    await control(tablet, "undo").click();
    await expect.poll(() => read(0).strokes[0].dx).toBe(0);
    expect(read(0).strokes[0]).toMatchObject({ id: line.id, ink: line.ink, dy: 0 });
    expect(read(0).erasures).toEqual([]);
  });
});

test("移动端失焦和外接键盘退出保全已收到的点，输入框内的按键只操作文字", async () => {
  await withReaders(async open => {
    const { page, read } = await open();
    await page.locator("[data-action=write]").click();
    await selectTool(page, "pen");
    const pageOne = await paper(page, 1);
    await drawWithPen(page, pageOne(0.2, 0.2), pageOne(0.7, 0.2), async () => {
      await page.evaluate(() => {
        window.dispatchEvent(new FocusEvent("blur"));
      });
      await expect.poll(() => read(0).strokes.length).toBe(1);
    });
    verifySamples(read(0).strokes[0], { x: 192, y: 100 }, { x: 672, y: 100 });
    const scratch = await page.evaluateHandle(() =>
      document.body.appendChild(document.createElement("input"))
    );
    await scratch.focus();
    await page.keyboard.type("42");
    await page.keyboard.press("ControlOrMeta+z");
    await page.keyboard.press("Escape");
    expect(await scratch.inputValue()).toBe("");
    await expect(control(page, "pen")).toBeVisible();
    await scratch.evaluate(input => input.remove());
    expect(read(0).erasures).toEqual([]);
    await page.keyboard.press("ControlOrMeta+z");
    await expect
      .poll(() => read(0).erasures)
      .toMatchObject([{ strokeId: read(0).strokes[0].id, mask: null }]);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect.poll(() => read(0).erasures).toEqual([]);
    await drawWithPen(page, pageOne(0.2, 0.7), pageOne(0.7, 0.7), async () => {
      await page.keyboard.press("Escape");
      await expect(control(page, "pen")).toBeHidden();
      await expect.poll(() => read(0).strokes.length).toBe(2);
    });
    verifySamples(read(0).strokes[1], { x: 192, y: 350 }, { x: 672, y: 350 });

    // 窗口失焦前，仍持有捕获的纸面可能先收到一次无按键的悬停。
    await page.locator("[data-action=write]").click();
    await selectTool(page, "mono");
    const start = pageOne(0.25, 0.4);
    const end = pageOne(0.7, 0.4);
    await page.mouse.move(start.x, start.y);
    const contact = await page.evaluateHandle(() => {
      let down: PointerEvent;
      window.addEventListener(
        "pointerdown",
        event => {
          down = event;
        },
        { capture: true, once: true }
      );
      return () => down;
    });
    await page.mouse.down();
    await page.mouse.move(end.x, end.y, { steps: 4 });
    await contact.evaluate(
      (pressed, hover) => {
        const { target, pointerId, pointerType } = pressed();
        if (!target) throw new Error("未捕获起笔事件");
        target.dispatchEvent(
          new PointerEvent("pointermove", {
            pointerId,
            pointerType,
            buttons: 0,
            clientX: hover.x,
            clientY: hover.y,
            bubbles: true,
          })
        );
        window.dispatchEvent(new FocusEvent("blur"));
      },
      pageOne(0.125, 0.62)
    );
    await expect.poll(() => read(0).strokes.length).toBe(3);
    await page.mouse.up();
    verifySamples(read(0).strokes[2], { x: 240, y: 200 }, { x: 672, y: 200 });
    expect(read(1).strokes).toEqual([]);
  });
});

test("前笔草稿中止后立即整擦，重开仍按原顺序恢复笔迹与擦除", async () => {
  await withReaders(async open => {
    const { page, read } = await open();
    const eraseSaved = await page.evaluateHandle(() => {
      // 主库暂存未送达就重载，恢复只能依靠已提交的设备草稿。
      const invoke = Reflect.get(window, "pdfInkCommand");
      Reflect.set(window, "pdfInkCommand", (name: string, args: unknown) =>
        name === "pdf_ink_stage" ? new Promise<never>(() => undefined) : invoke(name, args)
      );
      const add = IDBObjectStore.prototype.add;
      let interrupted = false;
      let erased = false;
      IDBObjectStore.prototype.add = function (...args) {
        const request = add.apply(this, args);
        if (this.transaction.db.name !== "tau-pdf-ink-outbox") return request;
        if (!interrupted) {
          interrupted = true;
          this.transaction.abort();
        } else if (JSON.parse(args[0].packet).edit.kind === "erase") {
          this.transaction.addEventListener("complete", () => {
            erased = true;
          });
        }
        return request;
      };
      return () => erased;
    });
    await page.locator("[data-action=write]").click();
    await selectTool(page, "mono");
    const at = await paper(page, 1);
    await drawWithPen(page, at(0.25, 0.35), at(0.7, 0.35));
    await selectTool(page, "whole");
    const hit = at(0.45, 0.35);
    await page.mouse.click(hit.x, hit.y);
    await expect.poll(() => eraseSaved.evaluate(saved => saved())).toBe(true);
    expect(read(0).strokes).toEqual([]);

    await page.reload();
    await page.locator("[data-action=write]").click();
    await expect.poll(() => read(0).erasures.length).toBe(1);
    const { strokes, erasures } = read(0);
    expect(strokes).toHaveLength(1);
    expect(erasures).toMatchObject([{ strokeId: strokes[0].id, mask: null }]);
    await selectTool(page, "mono");
    const resumed = await paper(page, 1);
    await drawWithPen(page, resumed(0.2, 0.65), resumed(0.8, 0.65));
    await expect.poll(() => read(0).strokes.length).toBe(2);
  });
});

test("手机同名换件后暂停，恢复原件可续写", async () => {
  await withReaders(async open => {
    const { page, read, updateRevision } = await open();
    await page.locator("[data-action=write]").click();
    await selectTool(page, "pen");
    const at = await paper(page, 1);
    await drawWithPen(page, at(0.25, 0.3), at(0.7, 0.3));
    await expect.poll(() => read(0).strokes.length).toBe(1);
    const [original] = read(0).strokes;
    await updateRevision("b".repeat(64));
    const notice = page.getByRole("alert");
    await expect(notice).toBeVisible();
    await expect(control(page, "pen")).toBeDisabled();
    await expect(page.locator('[data-page-number="1"] canvas')).toBeHidden();
    await drawWithPen(page, at(0.25, 0.5), at(0.7, 0.5));
    await updateRevision(revision);
    await expect(notice).toBeHidden();
    await expect(control(page, "pen")).toBeEnabled();
    await expect(page.locator('[data-page-number="1"] canvas').first()).toBeVisible();
    expect(read(0).strokes).toEqual([original]);
    await drawWithPen(page, at(0.25, 0.7), at(0.7, 0.7));
    await expect.poll(() => read(0).strokes.length).toBe(2);
    verifySamples(read(0).strokes[1], { x: 240, y: 350 }, { x: 672, y: 350 });
  });
});
