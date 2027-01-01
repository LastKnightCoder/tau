// @vitest-environment node
import { it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createServer } from "vite";
import { chromium } from "@playwright/test";
import { nativeResourcePort, prepareNativeResourceExecutable } from "./native-resource-port";

it.runIf(process.env.TAU_NATIVE_STORAGE_CONTRACT === "1")(
  "同一工作线程契约只在能力缺失时切换，重开按页重验，运行期失效不切换事务",
  async () => {
    const root = resolve("../../output/replica-business/storage-contract", randomUUID());
    mkdirSync(root, { recursive: true });
    const log = join(root, "native.log"),
      file = join(root, "isolated.db");
    const executable = prepareNativeResourceExecutable(log);
    const scope = {
      database: "library",
      configuration: {
        sourceId: "fixture",
        generation: randomUUID(),
        epoch: "epoch",
        actor: "worker",
        profileHash: "a".repeat(64),
        tables: ["todo_item"],
      },
    };
    const site = await createServer({
      configFile: false,
      root: resolve("../mobile"),
      logLevel: "error",
      server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
      optimizeDeps: {
        entries: ["validation/replication/storage-contract.worker.ts"],
        exclude: ["@sqlite.org/sqlite-wasm"],
      },
    });
    const browser = await chromium.launch({
      channel: process.env.TAU_BROWSER_CHANNEL ?? "chrome",
      headless: true,
    });
    try {
      await site.listen();
      const address = site.httpServer?.address();
      if (!address || typeof address === "string") throw new Error("missing browser server");
      const page = await browser.newPage();
      await page.goto("http://127.0.0.1:" + address.port + "/validation/replication/index.html");
      const run = async (fault: string, resume = false, selected = scope) => {
        const peer = nativeResourcePort(root, log, {
          executable,
          test: "database::capture::tests::native_capture_ports",
          environment: { TAU_NATIVE_CAPTURE_DB: file },
          marker: "TAU_NATIVE_CAPTURE_REPLY:",
        });
        try {
          const port = await peer.request<number>({ action: "storageServer" });
          const task = randomUUID();
          const session = await peer.request<{ token: string }>({
            action: "storage",
            payload: { scope: selected, command: "open", task, protocol: 1 },
          });
          const lease = { ...session, url: `http://127.0.0.1:${port}/io` };
          const result = await page.evaluate(
            input =>
              new Promise<{
                events: string[];
                opens: number;
                sequentialWrites?: number;
                error?: string;
                hash: string;
                downloads: number[];
              }>((resolve, reject) => {
                const w = new Worker("/validation/replication/storage-contract.worker.ts", {
                  type: "module",
                });
                w.onerror = e => {
                  w.terminate();
                  reject(new Error(e.message));
                };
                w.onmessage = e => {
                  w.terminate();
                  if (e.data.failure) reject(new Error(e.data.failure));
                  else resolve(e.data);
                };
                w.postMessage(input);
              }),
            { scope: selected, lease, fault, resume }
          );
          await peer.request({
            action: "storage",
            payload: { command: "close", scope: selected, task },
          });
          expect(readdirSync(join(root, "isolated.storage/work"))).toEqual([]);
          console.info(
            "storage-contract",
            fault,
            resume,
            result.opens,
            result.error,
            result.downloads
          );
          return result;
        } finally {
          await peer.close();
        }
      };
      // 在任何常规 OPFS 会话创建缓存目录之前验证空根目录的冷启动。
      expect(await run("webview-124-transient")).toMatchObject({ opens: 0, error: "quota" });
      expect(await run("webview-124")).toMatchObject({ opens: 1, downloads: [0, 1] });
      expect(await run("webview-124", true)).toMatchObject({ opens: 1, downloads: [2] });
      for (const [fault, reason] of Object.entries({
        quota: "quota",
        cleanup: "quota",
        permission: "denied",
        lock: "locked",
        cancel: "cancelled",
        io: "io",
        runtime: "security",
      })) {
        expect(await run(fault)).toMatchObject({ opens: 0, error: reason });
      }
      expect(await run("native-full")).toMatchObject({ opens: 1, error: "full" });
      for (const fault of ["opfs", "security", "missing", "handle"]) {
        const first = await run(fault);
        expect(first.opens).toBe(fault === "opfs" ? 0 : 1);
        expect(first.downloads).toEqual([0, 1]);
        if (fault === "security") {
          console.info("原生覆盖文件顺序写次数", first.sequentialWrites);
          expect(first.sequentialWrites).toBeGreaterThan(0);
          expect(first.sequentialWrites).toBeLessThanOrEqual(48);
        }
        if (fault !== "opfs") {
          const pages = join(root, "isolated.storage/pages");
          const [scopeDirectory] = readdirSync(pages);
          if (!scopeDirectory) throw new Error("cache missing");
          const path = join(pages, scopeDirectory, first.hash);
          const bytes = readFileSync(path);
          bytes.writeUInt8(bytes.readUInt8(1) ^ 1, 1);
          writeFileSync(path, bytes);
        }
        const resumed = await run(fault, true);
        expect(resumed.downloads).toEqual(fault === "opfs" ? [2] : [0, 2]);
      }
      if (process.env.TAU_STORAGE_SWITCH === "1") {
        const other = {
          database: "other",
          configuration: { ...scope.configuration, generation: randomUUID() },
        };
        for (let i = 0; i <= 100; i++) {
          const result = await run("security", true, i % 2 ? other : scope);
          expect(result.downloads).toEqual([0, 1, 2]);
          expect(result.opens).toBe(1);
        }
      }
    } finally {
      await browser.close();
      await site.close();
    }
  },
  process.env.TAU_STORAGE_SWITCH === "1" ? 900000 : 180000
);
