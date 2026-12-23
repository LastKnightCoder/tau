// A disposable Chromium host. Only transport between this isolated view and Node is substituted.
import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { build, preview } from "vite";
import { renderer } from "./renderer.mjs";
import { resolve, join } from "node:path";
import { mkdirSync, mkdtempSync, rmSync, readFileSync } from "node:fs";
import { root, loadHost } from "./native.mjs";

const dense = process.argv.find(arg => arg.startsWith("--dense="))?.slice(8);
if (dense !== undefined && !["0", "240", "800"].includes(dense))
  throw Error("--dense 支持 0、240、800");
const interrupt = process.argv.includes("--interrupt");
const multi = process.argv.includes("--multi");
const manual = process.argv.includes("--manual");
const history = process.argv.includes("--history");
const release = process.argv.find(arg => arg.startsWith("--release="))?.slice(10);
const workspace = process.argv.includes("--workspace");
const fixed = process.argv.includes("--fixed");
const capacity = process.argv.includes("--capacity");
const offline = process.argv.includes("--offline");
const libraryHandoff = process.argv.includes("--library-handoff");
const handoff = process.argv.includes("--handoff");
const compatibility = process.argv.includes("--compat");
const recovery = process.argv.includes("--recovery");
const shared = handoff || process.argv.includes("--room");
if (shared && (history || release || interrupt))
  throw Error("发行版、历史构建与强停检查需独立启动");
const tasks = [
  fixed,
  multi,
  history,
  !!release,
  interrupt,
  libraryHandoff,
  handoff,
  offline,
  compatibility,
  capacity,
  recovery,
  dense !== undefined,
].filter(Boolean);
if (tasks.length > 1) throw Error("请一次选择一个专项检查");
const check = process.argv.includes("--check") || (tasks.length > 0 && !(multi && manual));
const output = resolve(root, "../../output");
mkdirSync(output, { recursive: true });
const dir = mkdtempSync(join(output, "ink-board-"));
const wasm = resolve(root, "../../../../output/ink-exploration/target");
let server, host;
const contexts = [];
try {
  const config = renderer(root, wasm, join(dir, "web"));
  const bytes = readFileSync(join(wasm, "wasm32-unknown-unknown/release/tau_ink_wasm.wasm"));
  const native = await loadHost(join(dir, "node"));
  const { createHost, inspectBoard, missing } = native;
  let revokeDuringSubmit = false;
  let holdChunk = false;
  let withheld = 0;
  host = await createHost(dir, shared, {
    count: history || multi ? 3 : 2,
    boundary(phase, side) {
      if (revokeDuringSubmit && phase === "submitted" && side === 1) {
        revokeDuringSubmit = false;
        const owner = host.devices[0];
        owner.removeMember(owner.snapshot().leaseId, side);
      }
    },
    withhold:
      dense && !shared
        ? name => {
            if (!holdChunk || !name.includes("/fields/chunks/")) return false;
            withheld++;
            return true;
          }
        : undefined,
  });
  await build(config);
  if (workspace && (shared || tasks.length)) throw Error("笔盒验证使用独立个人库");
  if (history) await (await import("./history.mjs")).buildHistory(dir);
  server = await preview(config);
  const url = "http://127.0.0.1:" + server.httpServer.address().port;
  const options = {
    channel: "chrome",
    headless: check,
    handleSIGINT: false,
    handleSIGTERM: false,
    viewport: { width: 1280, height: 850 },
  };
  const stop = () => Promise.all(contexts.map(c => c.close()));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const pages = [],
    errors = [];
  let syncing;
  let rejectAppend = false;
  const everyone = host.devices.map((_, i) => i);
  let connected = everyone;
  const rotateLibrary = async (members = connected) => {
    const online = members.map(i => pages[i]);
    if (shared || syncing) throw Error("白板正在传输，稍后重试");
    const task = (async () => {
      try {
        for (const page of online) await page.evaluate(() => window.lab.pauseLibrary());
      } catch (error) {
        await Promise.allSettled(
          online.map(page => page.evaluate(() => window.lab.access.resume()))
        );
        throw error;
      }
      let failure;
      try {
        await host.rotateLibrary(members);
      } catch (error) {
        failure = error;
      }
      await Promise.all(
        online.map(async page => {
          await page.reload();
          await page.locator("[data-ready]").waitFor({ timeout: 10000 });
          if (failure) await page.evaluate(message => window.lab.report(message), String(failure));
        })
      );
      if (failure) throw failure;
      return members.map(i => host.devices[i].snapshot().revision);
    })();
    syncing = task.finally(() => {
      syncing = null;
    });
    return syncing;
  };
  const historical = new Map(
    history
      ? [
          [1, "a"],
          [2, "b"],
        ]
      : []
  );
  const suspended = new Set();
  const accepts = (reader, state) =>
    pages[0].evaluate(
      ([reader, state]) => window.lab.acceptsHistory(reader, state),
      [reader, Array.from(state)]
    );
  const synchronize = async (members = connected) => {
    if (!syncing && host.differentEpochs(members)) return rotateLibrary(members);
    if (!syncing)
      syncing = (async () => {
        for (const i of members) await pages[i].evaluate(() => window.lab.flush());
        for (const i of members) if (historical.has(i)) suspended.add(i);
        const versions = await host.sync(members);
        for (const [index, i] of members.entries()) {
          const device = host.devices[i],
            page = pages[i];
          if (check) device.verifyCheckpoint();
          const reader = historical.get(i);
          if (reader && !(await accepts(reader, device.snapshot().state))) {
            historical.delete(i);
            suspended.delete(i);
            await page.goto(url + "/?mode=library&side=" + i + "&reader=" + reader);
            await page.locator("[data-ready]").waitFor({ timeout: 10000 });
          } else {
            suspended.delete(i);
            await page.evaluate(revision => window.lab.observe(revision), versions[index].revision);
          }
        }
        return versions.map(v => v.revision);
      })().finally(() => {
        syncing = null;
      });
    return syncing;
  };
  for (const [i, device] of host.devices.entries()) {
    const context = await chromium.launchPersistentContext(
      join(dir, "profile-" + i),
      workspace && i === 1
        ? { ...options, hasTouch: true, viewport: { width: 1194, height: 834 } }
        : options
    );
    contexts.push(context);
    const page = context.pages()[0] ?? (await context.newPage());
    const reader = historical.get(i);
    const content = device.boards().find(board => board.primary).contentId;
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
      const archived = reader && new URL(frame.url()).pathname === "/" + reader + "/";
      if (archived && (!historical.has(i) || suspended.has(i))) throw Error("历史视图已暂停");
      switch (method) {
        case "open": {
          const result = await device.open(args[0], archived ? content : args[1]);
          if (archived && !(await accepts(reader, result.state))) throw Error("请升级白板读取器");
          return encode(result);
        }
        case "boards":
          return device.boards();
        case "removeMember":
          return device.removeMember(args[0], args[1]);
        case "sealRoom":
          return device.sealRoom(args[0]);
        case "detachRoom":
          return device.detachRoom(args[0]);
        case "checkpoint":
          return device.checkpoint(args[0]);
        case "advanceLibrary":
          if (i !== 0 || shared || !(libraryHandoff || manual || multi))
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
        case "online":
          if (!multi || shared || i !== 2) throw Error("仅个人库丙端可切换离线演练");
          if (typeof args[0] === "boolean") {
            if (syncing) throw Error("正在传输，稍后重试");
            connected = args[0] ? everyone : everyone.slice(0, 2);
          }
          return connected.includes(i);
        case "sync":
          if (!connected.includes(i)) throw Error("当前副本已离线");
          return synchronize();
        default:
          throw Error("未知文档操作");
      }
    });
    device.subscribe(event => {
      if (page.isClosed() || suspended.has(i)) return;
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
    if (workspace) params.set("workspace", "1");
    if (process.argv.includes("--32k")) params.set("kib", "32");
    if (dense !== undefined || recovery || capacity || handoff) params.set("dense", dense ?? "0");
    if (multi) params.set("multi", "1");
    if ((check && shared) || libraryHandoff || manual || multi) params.set("manual", "1");
    if (reader) params.set("content", String(content));
    await page.goto(url + (reader ? "/" + reader : "") + "/?" + params);
    await page.locator("[data-ready]").waitFor({ timeout: 20000 });
  }
  await pages[0].bringToFront();
  console.log("已打开隔离白板", shared ? "共享房间" : "个人库");
  if (check) {
    const { verify, verifyDense, verifyRecovery } = await import("./verify.mjs");
    if (workspace) {
      const { verifyWorkspace } = await import("./verify-workspace.mjs");
      await verifyWorkspace(pages, synchronize, host.devices);
    } else if (fixed) {
      const { verifyFixed } = await import("./verify-fixed.mjs");
      await verifyFixed(pages, synchronize, host.devices);
    } else if (interrupt) {
      const { interruptions } = await import("./interrupt.mjs");
      const { captureEdits } = await import("./verify.mjs");
      await interruptions(dir, await captureEdits(pages[0], host.devices[0]));
    } else if (multi) {
      const { verifyMultiple } = await import("./verify.mjs");
      await verifyMultiple(pages, synchronize, rotateLibrary, host.devices, shared);
      if (shared) {
        const { verifyRemoval } = await import("./verify.mjs");
        revokeDuringSubmit = true;
        await verifyRemoval(pages, synchronize, host.devices, missing);
        assert.equal(revokeDuringSubmit, false);
      }
    } else if (history) {
      const { verifyHistory } = await import("./verify.mjs");
      await verifyHistory(pages, synchronize);
    } else if (release) {
      const [a] = pages;
      const { verifyRelease } = await import("./release.mjs");
      await a.mouse.move(300, 340);
      await a.mouse.down();
      await a.mouse.move(630, 345, { steps: 20 });
      await a.mouse.up();
      await synchronize();
      const local = host.devices[0];
      const opened = local.snapshot();
      const { delta, expected } = await verifyRelease(dir, release, opened.state, native);
      assert.deepEqual(local.snapshot().state, opened.state, "原板已变化，停止旧端回传");
      await local.append(opened.leaseId, crypto.randomUUID(), delta);
      await synchronize();
      const peers = host.devices.map(d => inspectBoard(d.snapshot().state));
      for (const peer of peers) assert.deepEqual(peer, expected);
      console.log("通过历史发行版增量回传");
    } else if (libraryHandoff) {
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
        bytes,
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
    console.log("通过各端主库检查点对账");
    if (errors.length) throw errors[0];
  } else {
    console.log("关闭所有窗口后销毁本次试写数据。");
    await Promise.all(
      pages.map(page =>
        page.isClosed() ? undefined : new Promise(resolve => page.once("close", resolve))
      )
    );
  }
} finally {
  try {
    await Promise.all(contexts.map(c => c.close()));
    await server?.close();
  } finally {
    try {
      await host?.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
