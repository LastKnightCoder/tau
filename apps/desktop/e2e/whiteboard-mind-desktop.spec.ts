// 先构建桌面端，再以 TAU_MIND_DESKTOP=1 运行本基准。MIND_FIXTURE 可在不同构建间复用同一份 Yjs 状态。
// MIND_NESTED=1 选择可见子节点。粘贴通过编辑器事件注入，避免覆盖系统剪贴板。
// MIND_PASTE_ROUNDS 单独控制后续粘贴次数。MIND_CONCURRENT=1 在首次粘贴后安排另一块白板写入。
import { test, expect, _electron, type Page, type ElectronApplication } from "@playwright/test";
import { randomUUID, createHash } from "node:crypto";
import { existsSync, realpathSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createRequire } from "node:module";
import { startLocalReplicaRelay } from "../src-electron/main/modules/database-replication/local-relay";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import { prepareBuiltinWhiteboardTypes } from "@tau/whiteboard/contracts";
import * as Y from "yjs";
import { WhiteboardModel, type WhiteboardModelCommand } from "@tau/collaboration";
import {
  availablePort,
  createSandbox,
  disposeSandbox,
  desktop,
  invoke,
} from "./content-production/harness";
import type {
  WhiteboardDocumentOpen,
  WhiteboardDocumentReceipt,
} from "@/types/whiteboard-document";

const localRequire = createRequire(join(desktop, "package.json"));

const count = Number(process.env.MIND_NODES ?? 1000);
const title = "大型导图";
const rounds = Number(process.env.MIND_ROUNDS ?? 3);
const pasteRounds = Number(process.env.MIND_PASTE_ROUNDS ?? rounds);

async function seed() {
  const fixture = process.env.MIND_FIXTURE;
  if (fixture && existsSync(fixture)) return Array.from(readFileSync(fixture));
  const doc = new Y.Doc({ gc: false });
  const model = new WhiteboardModel(doc);
  try {
    const types = await prepareBuiltinWhiteboardTypes();
    const paragraph = await prepareContentContract("tau.paragraph", {
      type: "paragraph",
      dataVersion: 1,
      kind: "block",
    });
    const contractId = types.types["mind-node"].contractId;
    const commands: WhiteboardModelCommand[] = [];
    model.submit(
      [
        { type: "create_page", id: "p", title: "导图" },
        { type: "edit_title", edit: { offset: 0, remove: 0, text: title } },
      ],
      null,
      [...types.prepared.filter(e => e.id === contractId), paragraph]
    );
    for (let i = 0; i < count; i++) {
      const parentId = i > 0 ? Math.floor((i - 1) / 8) : 0;
      commands.push({
        type: "create",
        id: "m" + i,
        parent: i ? { kind: "element", id: "m" + parentId } : { kind: "page", id: "p" },
        contractId,
        geometry: { x: 440, y: 340, width: 130, height: 56, rotation: 0 },
        data: { direction: "right" },
        body: [
          {
            type: "paragraph",
            tauContract: paragraph.id,
            children: [{ type: "formatted", text: i ? "知识分支" + i : "中心主题" }],
          },
        ],
      });
    }
    model.submitChunks(commands, null);
    const state = Y.encodeStateAsUpdate(doc);
    if (fixture) writeFileSync(fixture, state, { flag: "wx" });
    return Array.from(state);
  } finally {
    model.dispose();
    doc.destroy();
  }
}

async function boot(directory: string, sync: boolean, started: (app: ElectronApplication) => void) {
  const root = join(directory, "home/.editor");
  const dbName = "data.db";
  const source = randomUUID(),
    epoch = randomUUID();
  mkdirSync(join(root, "resources"), { recursive: true });
  writeFileSync(
    join(root, "setting.json"),
    JSON.stringify({
      language: "zh-CN",
      database: { active: dbName, databases: [{ name: dbName, version: 1 }] },
      sync: { autoSyncEnabled: false },
    })
  );
  const sqlDir = resolve(desktop, "../../packages/db-schema/schema");
  const sql = readFileSync(join(sqlDir, "main.sql"), "utf8");
  const db = new (localRequire("better-sqlite3"))(join(root, dbName));
  db.exec(sql);
  const meta = db.prepare("INSERT INTO schema_meta VALUES(?,?,1)");
  meta.run("main_schema_hash", createHash("sha1").update(sql).digest("hex"));
  meta.run(
    "main_schema_version",
    String(JSON.parse(readFileSync(join(sqlDir, "main-version.json"), "utf8")))
  );
  meta.run("local_generation", randomUUID());
  db.prepare("INSERT INTO library_identity VALUES(1,?,?,NULL,1)").run(source, epoch);
  const audit = auditMainReplicationCatalog(readReplicationCatalog(db));
  const tables = Object.entries(audit.policies)
    .filter(([, p]) => (p.scope ?? "fact") === "fact")
    .map(([key]) => key)
    .sort();
  db.close();
  const relay = sync
    ? await startLocalReplicaRelay({ database: join(directory, "relay.db") })
    : undefined;
  if (relay)
    writeFileSync(
      join(root, "replica-validation.json"),
      JSON.stringify({
        database: dbName,
        profile: "full-library",
        tables,
        source,
        epoch,
        actor: "mind-" + randomUUID(),
        join: false,
        url: relay.url,
        token: relay.token,
      })
    );
  try {
    const home = join(directory, "home");
    const app = await _electron.launch({
      executablePath: localRequire("electron"),
      cwd: desktop,
      args: [
        join(desktop, "e2e/content-production/bootstrap.cjs"),
        "--user-data-dir=" + join(directory, "user-data"),
      ],
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        USERPROFILE: home,
        TAU_HOME_DIR: home,
        TMPDIR: join(directory, "temporary"),
        TAU_TELEMETRY_DISABLED: "1",
        TAU_CONTENT_PRODUCTION_DIRECTORY: directory,
        TAU_CONTENT_PRODUCTION_APP: process.env.TAU_CONTENT_PRODUCTION_APP_OVERRIDE ?? desktop,
        TAU_CONTENT_PRODUCTION_PORT: String(await availablePort()),
        TAU_CONTENT_PRODUCTION_FOREGROUND_TIMING: "1",
        TAU_MIND_DESKTOP: "1",
        ...(relay ? { TAU_REPLICA_VALIDATION: "1", TAU_REPLICA_RELAY_URL: relay.url } : {}),
      },
      timeout: 45000,
    });
    started(app);
    let uploads = 0;
    for (const stream of [app.process().stderr, app.process().stdout])
      if (stream)
        createInterface({ input: stream }).on("line", line => {
          if (line.includes("[replica:transport]") && /"uploadBytes":[1-9]/.test(line)) uploads++;
          if (line.includes("[replica:capture]") && line.includes("businessMs")) {
            const o = JSON.parse(line.slice(line.indexOf("{")));
            console.log(
              "CAPTURE",
              JSON.stringify({
                duration: o.durationMs,
                normalize: o.normalizeMs,
                persist: o.persistMs,
                projection: o.projectionMs,
                business: o.businessMs,
              })
            );
          }
        });
    const page = await app.firstWindow();
    await page.waitForFunction(() => !!window.electron?.invoke);
    await expect
      .poll(
        () => app.evaluate(() => Reflect.get(globalThis, "__tauContentProductionAudit").listening),
        { timeout: 45000 }
      )
      .toBe(true);
    const status = () =>
      invoke<{ phase: string; validationTables?: string[]; error?: string }>(
        page,
        "database-replica:status",
        dbName
      );
    console.log("START", sync, (await status()).phase);
    await expect
      .poll(
        async () => {
          const s = await status();
          if (s.phase === "error") console.log("REPLICA_ERROR", s.error);
          return s.phase;
        },
        { timeout: 20000 }
      )
      .toBe(sync ? "idle" : "stopped");
    if (sync) expect((await status()).validationTables).toEqual(tables);
    const win = await app.browserWindow(page);
    await win.evaluate(w => {
      w.webContents.setBackgroundThrottling(false);
      w.setSize(1360, 880);
      w.show();
      w.focus();
      w.webContents.focus();
    });
    await page.bringToFront();
    console.log(
      "READY",
      sync,
      await page.evaluate(() => [
        window.electron.windowRole,
        document.visibilityState,
        innerWidth,
        innerHeight,
      ])
    );
    page.on("pageerror", e => console.log("PAGE_ERROR", e.message.slice(0, 220)));
    return { app, page, relay, status, uploads: () => uploads };
  } catch (e) {
    await relay?.close();
    throw e;
  }
}

for (const sync of [false, true])
  test("大型导图桌面交互 " + (sync ? "开启" : "关闭") + "增量同步", async () => {
    test.skip(process.env.TAU_MIND_DESKTOP !== "1");
    test.setTimeout(300000);
    const directory = realpathSync(await createSandbox("tau-mind-timing-"));
    let app: ElectronApplication | undefined,
      relay: Awaited<ReturnType<typeof startLocalReplicaRelay>> | undefined;
    try {
      const session = await boot(directory, sync, a => {
        app = a;
      });
      relay = session.relay;
      const { page } = session;
      const bytes = await seed();
      console.log("SEED", bytes.length);
      const contentId = await page.evaluate(
        async bytes =>
          (
            await window.electron.invoke<{ contentIds: number[] }>(
              "whiteboard-document:create",
              "data.db",
              "mind-timing",
              Uint8Array.from(bytes),
              "board"
            )
          ).contentIds[0],
        bytes
      );
      console.log("CREATED", contentId);
      await page.reload();
      await page.waitForLoadState("domcontentloaded");
      const onboard = page.getByRole("button", { name: "先全部打开", exact: true });
      if (await onboard.isVisible()) await onboard.click();
      await page.getByRole("button", { name: "白板", exact: true }).first().click();
      await page
        .locator("article[data-whiteboard-id]")
        .filter({ hasText: title })
        .first()
        .click({ timeout: 30000 });
      const root = page.locator("[data-whiteboard-root]:visible").first();
      await root.waitFor({ timeout: 30000 });
      await page.waitForTimeout(1800);
      const initial = session.uploads();
      await exercise(page, sync, contentId, session.app);
      await expect.poll(async () => (await session.status()).phase).toBe(sync ? "idle" : "stopped");
      console.log("UPLOADS", session.uploads() - initial);
      if (sync) expect(session.uploads()).toBeGreaterThan(initial);
      else expect(session.uploads()).toBe(0);
      console.log("DONE", sync, (await session.status()).phase);
    } finally {
      await disposeSandbox(directory, app, relay ? () => relay!.close() : undefined);
    }
  });

async function concurrentBoard(page: Page) {
  const doc = new Y.Doc({ gc: false });
  const model = new WhiteboardModel(doc);
  model.submit([{ type: "create_page", id: "p2", title: "并发" }], null);
  const lease = await page.evaluate(
    async bytes => {
      const created = await window.electron.invoke<{ contentIds: number[] }>(
        "whiteboard-document:create",
        "data.db",
        "parallel-board",
        Uint8Array.from(bytes),
        "board"
      );
      const opened = await window.electron.invoke<WhiteboardDocumentOpen>(
        "whiteboard-document:open",
        "data.db",
        created.contentIds[0],
        "parallel-view"
      );
      return opened.leaseId;
    },
    Array.from(Y.encodeStateAsUpdate(doc))
  );
  const write = async () => {
    const vector = Y.encodeStateVector(doc);
    model.title.insert(0, "X");
    const update = Array.from(Y.encodeStateAsUpdate(doc, vector));
    const receipt = await page.evaluate(
      ({ lease, update }) =>
        window.electron.invoke<WhiteboardDocumentReceipt>(
          "whiteboard-document:append",
          lease,
          crypto.randomUUID(),
          Uint8Array.from(update)
        ),
      { lease, update }
    );
    if (receipt.error) throw Error(receipt.error);
    expect(receipt.projectedRevision).toBe(receipt.revision);
  };
  await write();
  await page.waitForTimeout(800);
  return async () => {
    try {
      // 在旧版生成同步计划及重算期间各交错一次实际写入，两个构建使用相同时间表。
      const start = performance.now();
      for (const offset of [1450, 2320]) {
        await page.waitForTimeout(Math.max(0, offset - (performance.now() - start)));
        await write();
      }
    } finally {
      model.dispose();
      doc.destroy();
      await page.evaluate(id => window.electron.invoke("whiteboard-document:release", id), lease);
    }
  };
}

async function exercise(page: Page, sync: boolean, contentId: number, app: ElectronApplication) {
  const root = page.locator("[data-whiteboard-root]:visible").first();
  const active = root.locator('[data-slate-editor][contenteditable="true"]').first();
  const host = root.locator('[data-element-host="m0"]').first();
  await expect(host).toContainText("中心主题", { timeout: 60000 });
  const b = await root.boundingBox();
  if (!b) throw Error("画布缺失");
  const saves: number[] = [];
  page.on("console", m => {
    if (m.text().includes("[whiteboard-sync] 本机耐久保存完成"))
      void m
        .args()[1]
        ?.jsonValue()
        .then(v => saves.push(v.elapsedMs))
        .catch(() => {});
  });
  const next = () =>
    page.evaluate(
      () =>
        new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
    );
  const zoom = async (out: boolean) => {
    await root.evaluate((el, out) => {
      const r = el.getBoundingClientRect();
      for (let i = 0; i < 4; i++)
        el.dispatchEvent(
          new WheelEvent("wheel", {
            ctrlKey: true,
            deltaY: (out ? 1 : -1) * Math.log(5) * 25,
            clientX: r.x + r.width / 2,
            clientY: r.y + r.height / 2,
            bubbles: true,
            cancelable: true,
          })
        );
    }, out);
    await expect(root.getByText(out ? "20%" : "100%", { exact: true }).first()).toBeVisible({
      timeout: 30000,
    });
    await next();
  };
  const q = (a: number[], p = 0.95) => a.toSorted((x, y) => x - y)[Math.ceil(a.length * p) - 1];
  const watch = async () =>
    page.evaluateHandle(() => {
      const frames: number[] = [],
        keys: number[] = [],
        delays: number[] = [];
      let last = performance.now(),
        id = 0;
      const frame = () => {
        const t = performance.now();
        frames.push(t - last);
        last = t;
        id = requestAnimationFrame(frame);
      };
      id = requestAnimationFrame(frame);
      const key = (e: KeyboardEvent) => {
        if (e.key.length !== 1) return;
        const t = e.timeStamp;
        const before = document.activeElement?.textContent;
        requestAnimationFrame(() => {
          if (before !== document.activeElement?.textContent) keys.push(performance.now() - t);
        });
      };
      const move = (e: PointerEvent) => {
        if (e.buttons === 1) {
          const t = e.timeStamp;
          requestAnimationFrame(() => delays.push(performance.now() - t));
        }
      };
      document.addEventListener("keydown", key, true);
      document.addEventListener("pointermove", move, true);
      return () => {
        cancelAnimationFrame(id);
        document.removeEventListener("keydown", key, true);
        document.removeEventListener("pointermove", move, true);
        return { frames, keys, delays };
      };
    });
  const result = (kind: string, i: number, data: object) =>
    console.log("TIMING " + JSON.stringify({ sync, count, kind, i, ...data }));
  const x = b.x + b.width / 2 - 135,
    y = b.y + 100,
    endX = b.x + b.width / 2 + 255,
    endY = b.y + b.height - 105;
  await zoom(true);
  console.log("LOW", await host.locator("foreignObject").count());
  for (let i = -1; i < rounds; i++) {
    await page.mouse.click(x, y);
    await next();
    await page.mouse.move(x, y);
    const obs = await watch();
    const start = performance.now();
    await page.mouse.down();
    await page.mouse.move(endX, endY, { steps: 24 });
    await page.mouse.up();
    await next();
    const ms = performance.now() - start;
    const { delays, frames } = await obs.evaluate(stop => stop());
    await obs.dispose();
    const selected = await host.locator('rect[stroke="var(--tau-accent)"]').count();
    result("box", i, {
      ms,
      delays,
      move95: q(delays),
      moves: delays.length,
      max: Math.max(...frames),
      slow: frames.filter(n => n > 49.9).length,
      selected,
      editors: await host.locator("foreignObject").count(),
    });
    expect(selected).toBeGreaterThan(5);
    expect(delays.length).toBeGreaterThan(0);
  }
  await page.mouse.click(x, y);
  await next();
  await zoom(false);
  await page.waitForTimeout(800);
  const label =
    process.env.MIND_NESTED === "1"
      ? await host.locator("[data-slate-editor]").evaluateAll(
          (els, b) =>
            els
              .map(el => ({ text: el.textContent ?? "", r: el.getBoundingClientRect() }))
              .filter(
                ({ text, r }) =>
                  /^知识分支[0-9]+$/.test(text) &&
                  r.left > b.x + 40 &&
                  r.right < b.x + b.width - 40 &&
                  r.top > b.y + 90 &&
                  r.bottom < b.y + b.height - 90
              )
              .sort((a, c) => Math.abs(a.r.y - b.y - 300) - Math.abs(c.r.y - b.y - 300))[0]?.text,
          b
        )
      : "中心主题";
  if (!label) throw Error("没有可见子节点");
  const nodeId = label === "中心主题" ? "m0" : "m" + label.slice(4);
  console.log("TARGET", nodeId);
  const target = host.getByText(label, { exact: true }).first();
  await target.dblclick({ timeout: 10000 });
  await expect(active).toBeFocused({ timeout: 10000 });
  await page.keyboard.press("End");
  await next();
  const sample = "abcdefghijklmnop";
  for (let i = -1; i < rounds; i++) {
    const obs = await watch();
    const at = saves.length;
    await page.keyboard.type(sample, { delay: 65 });
    await next();
    const { keys, frames } = await obs.evaluate(stop => stop());
    await obs.dispose();
    await expect(active).toContainText(sample.repeat(i + 2));
    expect(keys.length).toBeGreaterThan(0);
    await page.waitForTimeout(1300);
    result("key", i, {
      latencies: keys,
      keys: keys.length,
      p95: q(keys),
      median: q(keys, 0.5),
      max: Math.max(...frames),
      slow: frames.filter(n => n >= 49.9).length,
      saves: saves.slice(at),
    });
  }
  let interleave;
  if (process.env.MIND_CONCURRENT === "1") {
    await page.waitForTimeout(2000);
    interleave = await concurrentBoard(page);
  }
  // 主进程计时器的最大超时量单独统计，保存回执还包括等待工作线程的时间。
  const monitor = await app.evaluateHandle(() => {
    let last = performance.now(),
      lag = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      lag = Math.max(lag, now - last - 10);
      last = now;
    }, 10);
    return {
      read() {
        const value = lag;
        lag = 0;
        return value;
      },
      stop() {
        clearInterval(timer);
      },
    };
  });
  for (let i = -1; i < pasteRounds; i++) {
    const at = saves.length;
    const marker = "end" + (i + 1);
    const info = await active.evaluate(async (el, marker) => {
      const data = new DataTransfer();
      const parts = Array.from(
        { length: 10 },
        (_, j) => "导图粘贴段落" + j + (j === 9 ? marker : "")
      );
      data.setData("text/plain", parts.join("\n"));
      data.setData(
        "text/html",
        parts
          .map((t, j) => (j % 2 ? "<p>" + t + "</p>" : "<p><strong>" + t + "</strong></p>"))
          .join("")
      );
      data.setData(
        "application/x-slate-fragment",
        btoa(
          encodeURIComponent(
            JSON.stringify(
              parts.map((text, i) => ({
                type: "paragraph",
                children: [{ type: "formatted", text, ...(i % 2 ? {} : { bold: true }) }],
              }))
            )
          )
        )
      );
      const ev = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: data,
      });
      const t = performance.now();
      if (el.dispatchEvent(ev))
        el.dispatchEvent(
          new InputEvent("beforeinput", {
            bubbles: true,
            cancelable: true,
            inputType: "insertFromPaste",
            dataTransfer: data,
          })
        );
      const dispatch = performance.now() - t;
      await new Promise<void>((done, reject) => {
        const frame = () => {
          if (el.textContent?.includes(marker)) done();
          else if (performance.now() - t > 8000)
            reject(Error("未粘贴 " + el.textContent?.slice(-60)));
          else requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
      });
      const visible = performance.now() - t;
      await new Promise<void>(done => requestAnimationFrame(() => done()));
      return { dispatch, visible, total: performance.now() - t };
    }, marker);
    if (i === -1) await interleave?.();
    await expect.poll(() => saves.length, { timeout: 15000, intervals: [100] }).toBeGreaterThan(at);
    await page.waitForTimeout(300);
    const mainLag = await monitor.evaluate(m => m.read());
    result("paste", i, { ...info, mainLag, saves: saves.slice(at) });
  }
  await monitor.evaluate(m => m.stop());
  await monitor.dispose();
  const saved = await page.evaluate(async id => {
    const opened = await window.electron.invoke<WhiteboardDocumentOpen>(
      "whiteboard-document:open",
      "data.db",
      id,
      "mind-verify"
    );
    try {
      return Array.from(opened.state);
    } finally {
      await window.electron.invoke("whiteboard-document:release", opened.leaseId);
    }
  }, contentId);
  const doc = new Y.Doc({ gc: false });
  const model = new WhiteboardModel(doc);
  try {
    Y.applyUpdate(doc, Uint8Array.from(saved));
    const body = model.richText(nodeId).read();
    console.log(
      "SAVED",
      sync,
      body.length,
      saves.length,
      JSON.stringify(body).includes('"bold":true')
    );
    expect(JSON.stringify(body)).toContain("end" + pasteRounds);
    expect(JSON.stringify(body)).toContain(sample.repeat(rounds + 1));
    expect(JSON.stringify(body)).toContain('"bold":true');
    expect(body.length).toBeGreaterThanOrEqual(10 * (pasteRounds + 1) - pasteRounds);
  } finally {
    model.dispose();
    doc.destroy();
  }
}
