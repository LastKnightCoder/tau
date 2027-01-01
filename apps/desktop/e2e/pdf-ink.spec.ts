import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import * as Y from "yjs";
import { WhiteboardModel } from "@tau/collaboration";
import type { ContentEntityReference } from "@tau/db-schema/content-identities";
import { prepareBuiltinWhiteboardTypes } from "@tau/whiteboard/contracts";
import { localEngine } from "@embedpdf/engine/portable";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { copyFile, link, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PdfInkPage, PdfInkSource } from "@tau/pdf-ink/contract";
import type { Pdf } from "../src/types/pdf";
import nav from "../src/app/i18n/locales/zh-CN.json";
import labels from "../src/features/pdfs/locales/zh-CN.json";
import readerLabels from "../src/features/shared/whiteboard/locales/reader.zh-CN.json";
import {
  availablePort,
  createSandbox,
  disposeSandbox,
  invoke,
  launch,
} from "./content-production/harness";
import { control, drag, paper, selectTool, verifySamples, worksheet } from "./pdf-ink-gestures";

const title = "Handwriting Workbook";
const boardTitle = "Study Board";
const reader = (page: Page) => page.locator('[data-page-key="pdf-detail"]:visible');

async function openBook(page: Page) {
  await page.reload();
  await page
    .getByRole("navigation")
    .getByRole("button", { name: nav["nav.pdfs"], exact: true })
    .click();
  await page.getByText(title, { exact: true }).first().click();
  await expect(reader(page).locator('[data-page-number="1"] img').first()).toBeVisible();
}

async function createBoard(page: Page, pdfId: number) {
  const entity = await invoke<ContentEntityReference>(
    page,
    "whiteboard-document:reference-entity",
    "default.db",
    "pdf",
    pdfId
  );
  const schema = await prepareBuiltinWhiteboardTypes();
  const contract = schema.prepared.find(item => item.id === schema.types.document.contractId);
  if (!contract) throw new Error("白板文档契约不可用");
  const document = new Y.Doc();
  const model = new WhiteboardModel(document);
  try {
    await model.installContracts({ [contract.id]: contract.contract });
    model.submit(
      [
        { type: "edit_title", edit: { offset: 0, remove: 0, text: boardTitle } },
        { type: "create_page", id: "page", title: "Worksheet" },
        {
          type: "create",
          id: "sheet",
          contractId: contract.id,
          entity,
          parent: { kind: "page", id: "page" },
          data: { title },
          geometry: { x: 100, y: 100, width: 320, height: 180, rotation: 0 },
        },
      ],
      null
    );
    const board = await page.evaluate(
      bytes =>
        window.electron.invoke<{ boardId: number }>(
          "whiteboard-document:create",
          "default.db",
          "ink-board",
          Uint8Array.from(bytes),
          "board"
        ),
      [...Y.encodeStateAsUpdate(document)]
    );
    return board.boardId;
  } finally {
    model.dispose();
    document.destroy();
  }
}

async function expandCard(page: Page) {
  const card = page.locator('[data-document-card="sheet"] [data-pdf-face]').first();
  await expect(card.locator("img")).toBeVisible();
  await expect(card.getByRole("button", { name: labels["ink.enter"], exact: true })).toHaveCount(0);
  await card.dblclick({ position: { x: 48, y: 44 } });
}

async function openBoardReader(page: Page, pdfId: number) {
  await createBoard(page, pdfId);
  await page.reload();
  await page
    .getByRole("navigation")
    .getByRole("button", { name: nav["nav.whiteboard"], exact: true })
    .click();
  await page.locator("article[data-whiteboard-id]").filter({ hasText: boardTitle }).first().click();
  await expandCard(page);
  const expanded = page.locator('[data-page-key="whiteboard-detail"]:visible');
  await expect(expanded.locator('[data-page-number="1"] img').first()).toBeVisible();
  await expanded.getByTitle(labels["ink.enter"], { exact: true }).click();
  await selectTool(page, "lasso");
  return expanded;
}

async function start(page: Page) {
  await reader(page).getByRole("button", { name: labels["ink.enter"], exact: true }).click();
  await expect(control(page, "undo")).toBeVisible();
}

async function area(page: Page, operation: "copy" | "save" | "existing") {
  const frame = reader(page);
  const tool = frame.getByRole("button", { name: labels["areaTool.inactiveHint"], exact: true });
  if (operation === "existing") {
    await frame
      .getByRole("button", {
        name: labels["annotation.areaPage"].replace("{{page}}", "1"),
        exact: true,
      })
      .click();
  } else {
    await tool.click();
    const at = await paper(page, 1);
    const corner = at(0.2, 0.26);
    // 导出完成后的操作提示可能暂时盖住起点。
    await expect
      .poll(() =>
        page.evaluate(
          ({ x, y }) =>
            document
              .elementFromPoint(x, y)
              ?.closest("[data-page-number]")
              ?.getAttribute("data-page-number"),
          corner
        )
      )
      .toBe("1");
    await drag(page, corner, at(0.8, 0.58));
  }
  const toolbar = page.getByRole("toolbar", { name: labels["annotation.toolbar"] });
  let digest;
  if (operation === "save") {
    await toolbar.getByRole("button", { name: labels["annotation.saveArea"], exact: true }).click();
  } else {
    // 只在隔离渲染器内接收复制字节，不接触系统剪贴板。
    await page.evaluate(() => {
      const write = async (items: ClipboardItem[]) => {
        const image = await items[0].getType("image/png");
        const hash = await crypto.subtle.digest("SHA-256", await image.arrayBuffer());
        Reflect.set(write, "digest", Array.from(new Uint8Array(hash)));
      };
      Object.defineProperty(navigator.clipboard, "write", { value: write, configurable: true });
    });
    try {
      await toolbar.getByRole("button", { name: labels["copy.image"], exact: true }).click();
      const result = () =>
        page.evaluate(
          () => Reflect.get(navigator.clipboard.write, "digest") as number[] | undefined
        );
      await expect.poll(result).toHaveLength(32);
      digest = await result();
    } finally {
      await page.evaluate(() => Reflect.deleteProperty(navigator.clipboard, "write"));
    }
  }
  await page.keyboard.press("Escape");
  await expect(tool).toBeVisible();
  return digest;
}

async function exportPdf(
  app: ElectronApplication,
  page: Page,
  target: string,
  options: { reject?: (string | null)[]; includeInk?: boolean } = {}
) {
  await reader(page).getByRole("button", { name: labels["action.more"], exact: true }).click();
  await page.getByText(labels["export.menuItem"], { exact: true }).click();
  const dialog = page.getByRole("dialog");
  const include = dialog.getByRole("checkbox", { name: labels["ink.export"] });
  await expect(include).toBeChecked();
  if (options.includeInk === false) await include.uncheck();
  const save = dialog.getByRole("button", { name: labels["export.pdfAction"], exact: true });
  async function choose(destination: string | null) {
    await app.evaluate(({ dialog }, path) => {
      dialog.showSaveDialog = async () => {
        Reflect.set(dialog.showSaveDialog, "chosen", true);
        return { canceled: !path, filePath: path ?? "" };
      };
    }, destination);
    await save.click();
    await expect
      .poll(() => app.evaluate(({ dialog }) => Reflect.get(dialog.showSaveDialog, "chosen")))
      .toBe(true);
  }
  for (const path of options.reject ?? []) {
    await choose(path);
    await expect(save).toBeEnabled();
    expect(existsSync(target)).toBe(false);
  }
  await choose(target);
  await expect(dialog).toBeHidden();
  expect(existsSync(target)).toBe(true);
}

async function inspectPdf(file: string) {
  const engine = localEngine();
  try {
    const doc = await engine.open({ kind: "bytes", bytes: new Uint8Array(await readFile(file)) });
    try {
      const { pages } = await doc.pages.list();
      const text: string[] = [];
      for (const page of pages) {
        const content = doc.page(page.ref).text;
        const { charCount } = await content.layout();
        text.push(await content.slice({ start: 0, count: charCount }));
      }
      const { annotations } = await doc.annotations.list();
      const appearances = annotations
        .filter(item => item.hasAppearance && item.print && !item.hidden && !item.noView)
        .map(item => ({
          type: item.subtype,
          page: pages.findIndex(page => page.ref.objectNumber === item.page.objectNumber),
        }));
      // 两处切口之间必须仍有原笔，防止裁短橡皮路径时把折返段误连为直线。
      const image = await doc.page(pages[0].ref).render.raw({ includeAnnotations: true });
      const pixels = new Uint8Array(image.data);
      const sample = (x: number) => {
        const digest = createHash("sha256");
        for (let y = 197; y <= 203; y++) {
          const start = y * image.stride + (x - 2) * 4;
          digest.update(pixels.subarray(start, start + 16));
        }
        return digest.digest("hex");
      };
      return {
        text,
        appearances,
        left: sample(300),
        center: sample(480),
        right: sample(660),
        cuts: [sample(336), sample(624)],
      };
    } finally {
      await doc.close();
    }
  } finally {
    await engine.destroy();
  }
}

interface BookContext {
  page: Page;
  app: ElectronApplication;
  pdf: Pdf;
  directory: string;
  original: Buffer;
  filePath: string;
  read(index?: number): Promise<PdfInkPage>;
  restart(): Promise<void>;
}
async function withBook(run: (context: BookContext) => Promise<void>) {
  test.setTimeout(180_000);
  const directory = await createSandbox("tau-pdf-ink-");
  let running: ElectronApplication | undefined;
  try {
    const errors: string[] = [];
    const boot = async () => {
      const client = await launch(directory, await availablePort(), value => {
        running = value;
      });
      client.page.on("pageerror", error => errors.push(error.message));
      await invoke(client.page, "create-or-connect-database", "default.db");
      return client;
    };
    const { app, page } = await boot();
    const filePath = join(directory, "worksheet.pdf");
    await copyFile(worksheet, filePath);
    const original = await readFile(filePath);
    const revision = createHash("sha256").update(original).digest("hex");
    const pdf = await invoke<Pdf>(page, "create-pdf", {
      title,
      isLocal: true,
      fileName: "worksheet.pdf",
      filePath,
      remoteUrl: "",
      tags: [],
      category: "",
      contentHash: revision,
    });
    const source: PdfInkSource = {
      pdfId: pdf.id,
      createdAt: pdf.createTime,
      sourceId: pdf.sourceId ?? null,
      isLocal: pdf.isLocal,
      filePath: pdf.filePath,
      remoteUrl: pdf.remoteUrl,
      revision,
      pageCount: 2,
    };
    let current = page;
    const read = (index = 0) =>
      invoke<PdfInkPage>(current, "pdf:ink-page", source, index, undefined);
    const restart = async () => {
      current = (await boot()).page;
      await openBook(current);
    };
    await run({ page, app, pdf, directory, original, filePath, read, restart });
    expect(errors).toEqual([]);
  } finally {
    await disposeSandbox(directory, running);
  }
}

test("桌面阅读器保留页内坐标与独立历史，冷重开后可编辑并单独导出手写", async () => {
  await withBook(async ({ page, app, pdf, directory, original, filePath, read }) => {
    await openBook(page);
    const clean = await area(page, "copy");
    await start(page);
    await selectTool(page, "mono");
    const first = await paper(page, 1);
    await drag(page, first(0.25, 0.4), first(0.75, 0.4));
    await expect.poll(async () => (await read()).strokes.length).toBe(1);
    const [line] = (await read()).strokes;
    verifySamples(line, { x: 240, y: 200 }, { x: 720, y: 200 });
    await page.keyboard.press("ControlOrMeta+z");
    await expect
      .poll(async () => (await read()).erasures)
      .toMatchObject([{ strokeId: line.id, mask: null }]);
    await control(page, "redo").click();
    await expect.poll(async () => (await read()).erasures).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(control(page, "redo")).toBeHidden();
    expect(await area(page, "copy")).toEqual(clean);

    await openBook(page);
    await page.keyboard.press("s");
    const closeSplit = reader(page).getByRole("button", {
      name: labels["split.closeShortcut"],
      exact: true,
    });
    await expect(closeSplit).toBeVisible();
    const secondary = reader(page).locator("[data-pdf-reader-secondary] canvas").first();
    await expect(secondary).toBeVisible();
    await start(page);
    await selectTool(page, "mono");
    const box = await secondary.boundingBox();
    if (!box) throw Error("分屏页面未装载");
    await drag(
      page,
      { x: box.x + box.width * 0.35, y: box.y + box.height * 0.3 },
      { x: box.x + box.width * 0.65, y: box.y + box.height * 0.3 }
    );
    await closeSplit.click();
    await expect(closeSplit).toBeHidden();
    await expect(control(page, "undo")).toBeDisabled();
    await selectTool(page, "erase");
    const reopened = await paper(page, 1);
    // 橡皮每次跨过原笔后绕过端点，从另一侧重新靠近。
    const loop = [
      reopened(0.35, 0.6),
      reopened(0.12, 0.6),
      reopened(0.12, 0.2),
      reopened(0.65, 0.2),
      reopened(0.65, 0.6),
      reopened(0.88, 0.6),
      reopened(0.88, 0.2),
      reopened(0.35, 0.2),
    ];
    const detour = Array.from({ length: 10 }, () => [
      reopened(0.12, 0.6),
      reopened(0.12, 0.2),
    ]).flat();
    await drag(page, reopened(0.35, 0.2), loop[0], ...detour, ...loop.slice(1), ...loop, ...loop);
    await expect.poll(async () => (await read()).erasures.length).toBeGreaterThan(0);
    const firstCuts = (await read()).erasures;
    expect((await read()).strokes).toEqual([line]);
    for (const cut of firstCuts) {
      expect(cut.strokeId).toBe(line.id);
      expect(cut.mask).not.toBeNull();
    }
    await page.keyboard.press("s");
    await closeSplit.focus();
    await page.keyboard.press("ControlOrMeta+z");
    await closeSplit.click();
    await control(page, "done").click();
    expect((await read()).erasures).toEqual(firstCuts);
    expect(await invoke(page, "get-pdf-annotations", pdf.id)).toEqual([]);
    expect((await read(1)).strokes).toEqual([]);

    const target = join(directory, "copy.pdf");
    const hard = join(directory, "hard-link.pdf");
    const soft = join(directory, "symbolic-link.pdf");
    await link(filePath, hard);
    await symlink(filePath, soft);
    await exportPdf(app, page, target, { reject: [null, filePath, hard, soft] });
    const baseline = await inspectPdf(filePath);
    const copy = await inspectPdf(target);
    for (const text of baseline.text) expect(text.trim().length).toBeGreaterThan(0);
    expect(copy.text).toEqual(baseline.text);
    expect(copy.appearances).toContainEqual({ page: 0, type: "stamp" });
    expect(copy.appearances).not.toContainEqual({ page: 1, type: "stamp" });
    expect(copy.left).not.toBe(baseline.left);
    expect(copy.right).not.toBe(baseline.right);
    expect(copy.center).not.toBe(baseline.center);
    expect(copy.cuts).toEqual(baseline.cuts);
    expect(await readFile(hard)).toEqual(original);
    expect(await readFile(soft)).toEqual(original);
    expect(await readFile(filePath)).toEqual(original);
    expect((await read()).erasures).toEqual(firstCuts);

    const records = () => invoke(page, "get-pdf-annotations", pdf.id);
    const textPage = await paper(page, 1);
    await drag(page, textPage(60 / 960, 49 / 500), textPage(156 / 960, 49 / 500));
    await expect(page.getByRole("toolbar", { name: labels["annotation.toolbar"] })).toBeVisible();
    await page.keyboard.press("1");
    await expect.poll(records).toHaveLength(1);
    const highlight = await records();
    await start(page);
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(async () => (await read()).erasures).toEqual([]);
    expect(await records()).toEqual(highlight);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect.poll(async () => (await read()).erasures.length).toBeGreaterThan(0);
    const holes = (await read()).erasures;
    expect(holes.map(item => item.mask).sort()).toEqual(firstCuts.map(item => item.mask).sort());
    for (const cut of firstCuts) expect(holes.map(item => item.id)).not.toContain(cut.id);
    await control(page, "done").click();
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(records).toEqual([]);
    expect((await read()).erasures).toEqual(holes);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect.poll(records).toHaveLength(1);
    const capture = await area(page, "copy");
    await area(page, "save");
    await expect.poll(records).toHaveLength(2);
    expect(await area(page, "existing")).toEqual(capture);
    await exportPdf(app, page, target);
    const mixed = await inspectPdf(target);
    expect(mixed.appearances).toContainEqual({ page: 0, type: "stamp" });
    expect(mixed.appearances).toContainEqual({ page: 0, type: "square" });
    expect(mixed.appearances).toContainEqual({ page: 0, type: "highlight" });
    await exportPdf(app, page, target, { includeInk: false });
    const notes = await inspectPdf(target);
    expect(notes.appearances).toContainEqual({ page: 0, type: "square" });
    expect(notes.appearances).toContainEqual({ page: 0, type: "highlight" });
    expect(notes.appearances).not.toContainEqual({ page: 0, type: "stamp" });
    expect(notes.left).toBe(baseline.left);
    expect(notes.right).toBe(baseline.right);
    expect(await readFile(filePath)).toEqual(original);
    const expanded = await openBoardReader(page, pdf.id);
    await expect(control(page, "undo")).toBeDisabled();
    const sheet = await paper(page, 1);
    const anchor = sheet(0.5, 0.4);
    await page.mouse.click(anchor.x, anchor.y);
    await drag(page, anchor, sheet(0.5, 0.55));
    await expect.poll(async () => Math.abs((await read()).strokes[0].dy - 75)).toBeLessThan(5);
    expect((await read()).erasures).toEqual(holes);
    for (const offset of [0.35, 0.65]) {
      const gap = sheet(offset, 0.55);
      await page.mouse.click(gap.x, gap.y);
      await drag(page, gap, sheet(offset + 0.1, 0.55));
    }
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(async () => (await read()).strokes[0].dy).toBe(0);
    await selectTool(page, "mono");
    const from = sheet(0.2, 0.2);
    const to = sheet(0.7, 0.2);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 8 });
    await page.keyboard.press("Escape");
    await expect(control(page, "mono")).toBeHidden();
    await expect.poll(async () => (await read()).strokes.length).toBe(2);
    await page.mouse.up();
    verifySamples((await read()).strokes[1], { x: 192, y: 100 }, { x: 672, y: 100 });
    await expect(expanded.locator('[data-page-number="1"]').first()).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(expanded.locator('[data-page-number="1"]')).toBeHidden();
    expect((await read()).erasures).toEqual(holes);
  });
});

async function openTogether({ app, page, pdf, read }: BookContext) {
  await (await app.browserWindow(page)).evaluate(win => win.setContentSize(1820, 1100));
  const id = await createBoard(page, pdf.id);
  await invoke(page, "lineage:record", {
    src: { kind: "pdf", id: pdf.id },
    dst: { kind: "whiteboard", id },
    relation: "derived",
  });
  await openBook(page);
  const main = reader(page);
  await main.getByRole("button", { name: labels["links.whiteboards"], exact: true }).click();
  await page.getByRole("menuitem", { name: boardTitle, exact: true }).click();
  await expandCard(page);
  const board = page.locator("[data-whiteboard-root]:visible").first();
  const pageOne = board.locator('[data-page-number="1"]');
  await expect(pageOne.locator("img").first()).toBeVisible();

  await start(page);
  await selectTool(main, "mono");
  const left = await paper(main, 1);
  await drag(page, left(0.25, 0.35), left(0.75, 0.35));
  await expect.poll(async () => (await read()).strokes.length).toBe(1);
  await control(main, "done").click();
  await expect(pageOne.locator("canvas").first()).toBeVisible();

  return { main, board, left };
}

test("白板收起后仍需处理未能落地的笔迹，退出重试后原书只恢复一笔", async () => {
  await withBook(async ({ app, page, pdf, restart, read }) => {
    const board = await openBoardReader(page, pdf.id);
    await selectTool(board, "mono");
    const win = await app.browserWindow(page);
    await win.evaluate(window => {
      window.webContents.ipc.handle("pdf:ink-stage", () => {
        throw new Error("宿主暂不可写");
      });
    });
    const restore = await page.evaluateHandle(() => {
      const add = IDBObjectStore.prototype.add;
      IDBObjectStore.prototype.add = function (...args) {
        if (this.transaction.db.name === "tau-pdf-ink-outbox")
          throw new DOMException("设备空间不足", "QuotaExceededError");
        return add.apply(this, args);
      };
      return () => {
        IDBObjectStore.prototype.add = add;
      };
    });
    const at = await paper(board, 1);
    await drag(page, at(0.25, 0.36), at(0.7, 0.36));
    await expect(board.getByRole("alert")).toBeVisible();
    await board.getByRole("button", { name: readerLabels.collapse, exact: true }).click();
    await expect(board.locator('[data-page-number="1"]')).toHaveCount(0);
    expect((await read()).strokes).toEqual([]);

    const exited = once(app.process(), "exit");
    await app.evaluate(({ app }) => app.quit());
    const retry = page.getByRole("dialog").getByRole("button", { name: nav["exit.retry"] });
    await expect(retry).toBeEnabled();
    await restore.evaluate(reset => reset());
    await win.evaluate(window => window.webContents.ipc.removeHandler("pdf:ink-stage"));
    await retry.click();
    await exited;
    await restart();
    await expect.poll(async () => (await read()).strokes.length).toBe(1);
    verifySamples((await read()).strokes[0], { x: 240, y: 180 }, { x: 672, y: 180 });
  });
});

test("同一资料库的阅读器和白板展开页可直接互编，未开启增量复制也刷新对方笔迹", async () => {
  await withBook(async context => {
    const { page, read } = context;
    const { main, board, left } = await openTogether(context);
    await board.getByTitle(labels["ink.enter"], { exact: true }).click();
    await selectTool(board, "lasso");
    await expect(control(board, "undo")).toBeDisabled();
    const right = await paper(board, 1);
    const at = right(0.35, 0.35);
    await page.mouse.click(at.x, at.y);
    const original = await read();
    const box = await board
      .locator('[data-page-number="1"] svg rect[vector-effect="non-scaling-stroke"]:visible')
      .first()
      .boundingBox({ timeout: 5000 });
    if (!box) throw new Error("白板内 PDF 笔迹没有选中");
    await drag(
      page,
      { x: box.x + box.width, y: box.y + box.height },
      { x: box.x + 0.75 * box.width, y: box.y + 0.75 * box.height }
    );
    await expect
      .poll(async () => JSON.parse((await read()).strokes[0].transform ?? "{}").scale)
      .toBeCloseTo(0.75, 1);
    await control(board, "undo").click();
    await expect.poll(() => read()).toEqual(original);
    await page.mouse.click(at.x, at.y);
    await drag(page, at, right(0.35, 0.65));
    await expect.poll(async () => Math.abs((await read()).strokes[0].dy - 150)).toBeLessThan(8);
    await control(board, "done").click();
    await start(page);
    await selectTool(main, "whole");
    const moved = left(0.35, 0.65);
    await page.mouse.click(moved.x, moved.y);
    await expect
      .poll(async () => (await read()).erasures)
      .toMatchObject([{ strokeId: (await read()).strokes[0].id, mask: null }]);

    // 两个笔盒并存时，快捷键归属由最后一次落笔决定。
    await selectTool(main, "mono");
    await board.getByTitle(labels["ink.enter"], { exact: true }).click();
    await selectTool(board, "mono");
    await drag(page, right(0.2, 0.6), right(0.7, 0.6));
    await expect.poll(async () => (await read()).strokes.length).toBe(2);
    const prior = await read();
    await page.keyboard.press("k");
    await expect(board.locator('[data-tool="laser"]')).toHaveCount(1);
    await expect(page.locator('[data-ink-input="laser"]')).toHaveCount(0);
    await expect(control(main, "mono")).toHaveAttribute("aria-pressed", "true");
    await drag(page, right(0.25, 0.5), right(0.25, 0.7));
    await page.keyboard.press("Escape");
    await expect(control(board, "mono")).toHaveAttribute("aria-pressed", "true");
    await expect(control(main, "mono")).toHaveAttribute("aria-pressed", "true");
    expect(await read()).toEqual(prior);
    await drag(page, left(0.2, 0.8), left(0.7, 0.8));
    await expect.poll(async () => (await read()).strokes.length).toBe(3);
    const [first, , last] = (await read()).strokes;
    await page.keyboard.press("ControlOrMeta+z");
    await expect
      .poll(async () => (await read()).erasures.map(e => e.strokeId).sort())
      .toEqual([first.id, last.id].sort());
  });
});

test("跨纸边斜线移回后，套索只覆盖裁掉的尾段时不能再次移动", async () => {
  await withBook(async ({ page, read }) => {
    await openBook(page);
    await start(page);
    await selectTool(page, "mono");
    const at = await paper(page, 1);
    await drag(page, at(0.4, 0.18), at(1.2, 0.82));
    await expect.poll(async () => (await read()).strokes.length).toBe(1);
    await selectTool(page, "lasso");
    await drag(page, at(0.37, 0.1), at(0.75, 0.1), at(0.75, 0.52), at(0.37, 0.52), at(0.37, 0.1));
    await drag(page, at(0.5, 0.26), at(0.25, 0.26));
    await expect.poll(async () => Math.abs((await read()).strokes[0].dx + 240)).toBeLessThan(5);
    await drag(page, at(0.72, 0.7), at(0.97, 0.7), at(0.97, 0.92), at(0.72, 0.92), at(0.72, 0.7));
    await drag(page, at(0.5, 0.45), at(0.57, 0.52));
    await control(page, "undo").click();
    await expect.poll(async () => (await read()).strokes[0].dx).toBe(0);
    expect((await read()).strokes[0].dy).toBe(0);
  });
});

test("只替换原件时主阅读器和白板展开页都停写，恢复原件后可接续编辑", async () => {
  await withBook(async context => {
    const { page, pdf, directory, original, read } = context;
    const { main, board } = await openTogether(context);
    const views = [main, board];
    const [prior] = (await read()).strokes;
    for (const view of views) {
      await view.getByTitle(labels["ink.enter"], { exact: true }).click();
      await selectTool(view, "mono");
    }
    const other = join(directory, "replacement");
    await mkdir(other);
    const alternate = join(other, "worksheet.pdf");
    await writeFile(alternate, Buffer.concat([original, Buffer.from("\n% changed revision\n")]));
    const update = (filePath: string) => invoke(page, "update-pdf", { ...pdf, filePath });
    await update(alternate);
    for (const view of views) {
      await expect(view.locator('[data-page-number="1"] canvas')).toBeHidden();
      const toggle = view.getByTitle(labels["ink.enter"], { exact: true });
      await expect(toggle).toBeVisible();
      if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
      await expect(view.getByRole("alert")).toBeVisible();
      await expect(control(view, "mono")).toBeDisabled();
      const at = await paper(view, 1);
      await drag(page, at(0.2, 0.2), at(0.6, 0.2));
    }
    await update(pdf.filePath);
    for (const view of views) {
      // 还原原件会重建主阅读器，旧会话的重试按钮可能已经卸载。
      await expect(view.locator('[data-page-number="1"] canvas').first()).toBeVisible();
      await expect(view.getByRole("alert")).toBeHidden();
      const toggle = view.getByTitle(labels["ink.enter"], { exact: true });
      await expect(toggle).toBeVisible();
      if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
      // 命中原笔并复原，区分真正恢复与仅显示空白书写层。
      await selectTool(view, "whole");
      const originalPoint = (await paper(view, 1))(0.5, 0.35);
      await page.mouse.click(originalPoint.x, originalPoint.y);
      await expect
        .poll(async () => (await read()).erasures.map(item => item.strokeId))
        .toEqual([prior.id]);
      await control(view, "undo").click();
      await expect.poll(async () => (await read()).erasures).toEqual([]);
      await selectTool(view, "mono");
    }
    expect((await read()).strokes).toEqual([prior]);
    const resumed = await paper(board, 1);
    await drag(page, resumed(0.3, 0.7), resumed(0.7, 0.7));
    await expect.poll(async () => (await read()).strokes.length).toBe(2);
    expect((await read()).strokes[0]).toEqual(prior);
  });
});
