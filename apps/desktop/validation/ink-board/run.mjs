// A disposable Chromium host. Only transport between this isolated view and Node is substituted.
import { chromium } from "@playwright/test";
import { build, preview } from "vite";
import react from "@vitejs/plugin-react-swc";
import tailwind from "@tailwindcss/vite";
import { resolve, join } from "node:path";
import { mkdirSync, mkdtempSync, rmSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { root, loadHost } from "./native.mjs";

const dense = process.argv.find(arg => arg.startsWith("--dense="))?.slice(8);
if (dense !== undefined && !["0", "240", "800"].includes(dense))
  throw Error("--dense 支持 0、240、800");
const capacity = process.argv.includes("--capacity");
const offline = process.argv.includes("--offline");
const libraryHandoff = process.argv.includes("--library-handoff");
const handoff = process.argv.includes("--handoff");
const compatibility = process.argv.includes("--compat");
const recovery = process.argv.includes("--recovery");
const check =
  libraryHandoff ||
  offline ||
  handoff ||
  compatibility ||
  process.argv.includes("--check") ||
  capacity ||
  recovery ||
  dense !== undefined;
const shared = handoff || process.argv.includes("--room");
const output = resolve(root, "../../output");
mkdirSync(output, { recursive: true });
const dir = mkdtempSync(join(output, "ink-board-"));
const wasm = resolve(root, "../../../../output/ink-exploration/target");
let browser, server, host;
try {
  execFileSync(
    "cargo",
    [
      "build",
      "--locked",
      "--manifest-path",
      resolve(root, "../../../../packages/ink/wasm/Cargo.toml"),
      "--release",
      "--target",
      "wasm32-unknown-unknown",
      "--target-dir",
      wasm,
    ],
    { stdio: "inherit" }
  );
  const bytes = readFileSync(join(wasm, "wasm32-unknown-unknown/release/tau_ink_wasm.wasm"));
  const config = {
    root,
    configFile: false,
    logLevel: "error",
    plugins: [react(), tailwind({ optimize: false })],
    define: { __INK_WASM__: JSON.stringify(bytes.toString("base64")) },
    build: { outDir: join(dir, "web"), target: "esnext", minify: false },
    preview: { host: "127.0.0.1", port: 0 },
    resolve: {
      alias: { "@": resolve(root, "../../src") },
      dedupe: ["react", "react-dom", "react-dnd", "slate", "slate-react", "yjs"],
    },
  };
  const { createHost } = await loadHost(join(dir, "node"));
  let holdChunk = false;
  let withheld = 0;
  host = await createHost(
    dir,
    shared,
    dense && !shared
      ? name => {
          if (!holdChunk || !name.includes("/fields/chunks/")) return false;
          withheld++;
          return true;
        }
      : undefined
  );
  await build(config);
  server = await preview(config);
  const url = "http://127.0.0.1:" + server.httpServer.address().port;
  browser = await chromium.launch({
    channel: "chrome",
    headless: check,
    handleSIGINT: false,
    handleSIGTERM: false,
  });
  const stop = () => void browser.close();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const pages = [],
    errors = [];
  let syncing;
  let rejectAppend = false;
  const rotateLibrary = async () => {
    if (shared || syncing) throw Error("白板正在传输，稍后重试");
    const task = (async () => {
      try {
        for (const page of pages) await page.evaluate(() => window.lab.pauseLibrary());
      } catch (error) {
        await Promise.allSettled(
          pages.map(page => page.evaluate(() => window.lab.access.resume()))
        );
        throw error;
      }
      let failure;
      try {
        await host.rotateLibrary();
      } catch (error) {
        failure = error;
      }
      await Promise.all(
        pages.map(async page => {
          await page.reload();
          await page.locator("[data-ready]").waitFor({ timeout: 10000 });
          if (failure) await page.evaluate(message => window.lab.report(message), String(failure));
        })
      );
      if (failure) throw failure;
      return pages.map((_, i) => host.devices[i].snapshot().revision);
    })();
    syncing = task.finally(() => {
      syncing = null;
    });
    return syncing;
  };
  const synchronize = async () => {
    if (!syncing && host.differentEpochs) return rotateLibrary();
    if (!syncing)
      syncing = (async () => {
        for (const page of pages) await page.evaluate(() => window.lab.flush());
        const versions = await host.sync();
        if (check) for (const device of host.devices) device.verifyCheckpoint();
        for (const [i, page] of pages.entries())
          await page.evaluate(revision => window.lab.observe(revision), versions[i].revision);
        return versions.map(v => v.revision);
      })().finally(() => {
        syncing = null;
      });
    return syncing;
  };
  for (const [i, device] of host.devices.entries()) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
    pages.push(page);
    page.on("pageerror", e => {
      errors.push(e);
      console.error(e.message, e.stack?.slice(0, 600));
    });
    page.on("console", msg => {
      if (["error", "warning"].includes(msg.type())) console.error(msg.text().slice(0, 500));
    });
    await page.route("**/*", route =>
      new URL(route.request().url()).origin === url ? route.continue() : route.abort()
    );
    const encode = value => ({ ...value, state: Array.from(value.state) });
    await page.exposeBinding("hostInk", async ({ frame }, method, ...args) => {
      if (frame !== page.mainFrame() || new URL(frame.url()).origin !== url)
        throw Error("验证页已关闭");
      switch (method) {
        case "open":
          return encode(await device.open(args[0], args[1]));
        case "boards":
          return device.boards();
        case "checkpoint":
          return device.checkpoint(args[0]);
        case "advanceLibrary":
          if (i !== 0 || shared || !(libraryHandoff || process.argv.includes("--manual")))
            throw Error("换代演练未启用");
          await rotateLibrary();
          return;
        case "rollover":
          return device.rollover(args[0]);
        case "append":
          if (rejectAppend && !i) throw Error("M3B_APPEND_STOPPED");
          return device.append(args[0], args[1], Uint8Array.from(args[2]));
        case "flush":
          return device.flush(args[0]);
        case "snapshot":
          return encode(device.snapshot(args[0]));
        case "release":
          return device.release(args[0], args[1]);
        case "openRoom":
          return device.openRoom(args[0]);
        case "syncRoom":
          return device.syncRoom(args[0]);
        case "sync":
          return synchronize();
        default:
          throw Error("未知文档操作");
      }
    });
    device.subscribe(event => {
      if (page.isClosed()) return;
      void page
        .evaluate(e => window.lab?.receive(e), {
          ...event,
          update: event.update && Array.from(event.update),
        })
        .catch(error => {
          if (!page.isClosed() && !error.message.includes("destroyed")) errors.push(error);
        });
    });
    const params = new URLSearchParams({
      side: String(i),
      mode: shared ? "room" : "library",
    });
    if (process.argv.includes("--32k")) params.set("kib", "32");
    if (dense !== undefined || recovery || capacity || handoff) params.set("dense", dense ?? "0");
    if ((check && shared) || libraryHandoff || process.argv.includes("--manual"))
      params.set("manual", "1");
    await page.goto(url + "/?" + params);
    await page.locator("[data-ready]").waitFor({ timeout: 20000 });
  }
  await pages[0].bringToFront();
  console.log("已打开两份隔离白板", shared ? "共享房间" : "个人库");
  if (check) {
    const { verify, verifyDense, verifyRecovery } = await import("./verify.mjs");
    if (libraryHandoff) {
      const { verifyLibraryHandoff } = await import("./verify.mjs");
      await verifyLibraryHandoff(pages, synchronize, rotateLibrary, host.devices);
    } else if (offline) {
      const { verifyOffline } = await import("./verify.mjs");
      await verifyOffline(pages, synchronize);
    } else if (handoff) {
      const { verifyHandoff } = await import("./verify.mjs");
      await verifyHandoff(pages, synchronize, host.devices);
    } else if (compatibility) {
      const { verifyReaders } = await import("./verify.mjs");
      await verifyReaders(pages, synchronize);
    } else if (capacity)
      console.log(
        "容量对照",
        JSON.stringify(await pages[0].evaluate(() => window.lab.capacity(window.lab)))
      );
    else if (recovery)
      await verifyRecovery(pages, synchronize, bytes, stop => {
        rejectAppend = stop;
      });
    else if (dense !== undefined)
      await verifyDense(
        pages,
        synchronize,
        Number(dense),
        !shared && dense === "800"
          ? async () => {
              holdChunk = true;
              try {
                await synchronize();
              } catch (error) {
                if (!withheld) throw Error("没有触发大字段缺片场景", { cause: error });
                throw error;
              } finally {
                holdChunk = false;
              }
            }
          : undefined
      );
    else await verify(pages, synchronize, bytes);
    for (const device of host.devices) {
      await device.flush();
      device.verifyCheckpoint();
    }
    console.log("通过双端主库检查点对账");
    if (errors.length) throw errors[0];
  } else {
    console.log("关闭两个窗口后销毁本次试写数据。");
    await Promise.all(
      pages.map(page =>
        page.isClosed() ? undefined : new Promise(resolve => page.once("close", resolve))
      )
    );
  }
} finally {
  try {
    await browser?.close();
    await server?.close();
  } finally {
    try {
      await host?.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
