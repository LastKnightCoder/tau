// 使用仓库已有 Electron 沙箱，在独立主库运行发行包中的主进程、预加载和渲染器。
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import assert from "node:assert/strict";
import { root } from "./native.mjs";

async function launchRelease(dir, archive) {
  const digest = createHash("sha256");
  for await (const bytes of createReadStream(archive)) digest.update(bytes);
  if (digest.digest("hex") !== "3ee850ed950be8227a42b4dedded5e171cb519f0c5f39cf72efc3112ff1110a5")
    throw Error("需要验证过的 Tau v0.77.12 macOS arm64 发行包");
  const path = "Tau.app/Contents/Resources/app.asar";
  execFileSync("unzip", ["-q", resolve(archive), path, path + ".unpacked/*", "-d", dir]);
  const driver = join(dir, "harness.cjs");
  await build({
    // 只取启动与隔离接口，避免整份正文夹具在同一进程再加载一份 Yjs。
    stdin: {
      contents:
        'export {launch,availablePort,close,createSandbox,disposeSandbox,invoke,prepareParagraphFixture} from "./harness";',
      resolveDir: resolve(root, "../../e2e/content-production"),
    },
    outfile: driver,
    bundle: true,
    format: "cjs",
    target: "node24",
    platform: "node",
    external: ["@playwright/test", "electron"],
    logLevel: "error",
  });
  process.env.TAU_CONTENT_PRODUCTION_APP_OVERRIDE = join(dir, path);
  return createRequire(import.meta.url)(driver);
}

export async function verifyRelease(
  dir,
  archive,
  inputs,
  { inspectBoard: inspect, missing, readReleaseBoard }
) {
  const {
    launch,
    availablePort,
    close,
    createSandbox,
    disposeSandbox,
    invoke,
    prepareParagraphFixture,
  } = await launchRelease(dir, archive);
  const sandbox = await createSandbox("tau-ink-release-");
  let running;
  async function start() {
    const { page } = await launch(sandbox, await availablePort(), app => {
      running = app;
    });
    await invoke(page, "create-or-connect-database", "default.db");
    return page;
  }
  try {
    const page = await start();
    await invoke(page, "create-card", (await prepareParagraphFixture())("白板兼容验证"));
    const board = await page.evaluate(
      bytes =>
        window.electron.invoke(
          "whiteboard-document:create",
          "default.db",
          "release-roundtrip",
          Uint8Array.from(bytes),
          "board"
        ),
      Array.from(inputs)
    );
    await page.reload();
    await page.getByText("白板", { exact: true }).first().click({ timeout: 12000 });
    await page.locator("article[data-whiteboard-id]").first().click({ timeout: 8000 });
    const canvas = page.locator("[data-whiteboard-root]:visible").first();
    await canvas.getByRole("button", { name: "手写", exact: true }).click({ timeout: 8000 });
    const box = await canvas.boundingBox();
    const pen = await page.context().newCDPSession(page);
    for (let i = 0; i <= 20; i++) {
      await pen.send("Input.dispatchMouseEvent", {
        type: i === 0 ? "mousePressed" : i === 20 ? "mouseReleased" : "mouseMoved",
        pointerType: "pen",
        x: box.x + box.width / 3 + i * 5,
        y: box.y + box.height * 0.64,
        button: i === 0 || i === 20 ? "left" : "none",
        buttons: i === 20 ? 0 : 1,
        force: i === 20 ? 0 : 0.6,
        clickCount: 1,
      });
    }
    await pen.detach();
    assert.equal(await canvas.locator("[data-unknown-element]").count(), 1, "旧版应保留新笔迹占位");
    await close(running);
    running = undefined;
    const reopened = await start();
    const saved = await reopened.evaluate(async id => {
      const view = await window.electron.invoke(
        "whiteboard-document:open",
        "default.db",
        id,
        "verify-legacy"
      );
      try {
        return Array.from(view.state);
      } finally {
        await window.electron.invoke("whiteboard-document:release", view.leaseId);
      }
    }, board.contentIds[0]);
    await close(running);
    running = undefined;
    const after = await readReleaseBoard(sandbox, "release-roundtrip");
    assert.deepEqual(
      inspect(after),
      inspect(Uint8Array.from(saved)),
      "当前版旧库读回与旧端退出前不符"
    );
    console.log("通过发行版主库备份升级中断回滚、重试及重复打开");
    const before = inspect(inputs),
      expected = inspect(after);
    const nodes = expected.pages[0].children;
    assert.ok(before.pages[0].children.some(node => node.type === "lab.ink.stroke"));
    const added = nodes.at(-1);
    assert.equal(added?.type, "handwrite");
    assert.deepEqual(
      { ...expected, pages: [{ ...expected.pages[0], children: nodes.slice(0, -1) }] },
      before,
      "旧端改动了原板，拒绝回传"
    );
    const delta = missing(inputs, after);
    assert.ok(delta);
    assert.deepEqual(inspect(inputs, delta), expected);
    console.log("通过 v0.77.12 发行版占位、独立写入、退出重开和原板保真");
    return { delta, expected };
  } finally {
    await disposeSandbox(sandbox, running);
  }
}
