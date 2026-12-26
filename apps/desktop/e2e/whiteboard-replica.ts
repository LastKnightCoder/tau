import { expect, _electron, type ElectronApplication } from "@playwright/test";
import { randomUUID, createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createRequire } from "node:module";
import { startLocalReplicaRelay } from "../src-electron/main/modules/database-replication/local-relay";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { availablePort, desktop, invoke, type Audit } from "./content-production/harness";

const localRequire = createRequire(join(desktop, "package.json"));

export async function bootBoard(
  directory: string,
  sync: boolean,
  started: (app: ElectronApplication) => void,
  peer?: {
    source: string;
    epoch: string;
    relay: Awaited<ReturnType<typeof startLocalReplicaRelay>>;
  }
) {
  const root = join(directory, "home/.editor");
  const dbName = "data.db";
  const source = peer?.source ?? randomUUID(),
    epoch = peer?.epoch ?? randomUUID();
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
  db.exec(peer ? readFileSync(join(sqlDir, "main-replica.sql"), "utf8") : sql);
  const meta = db.prepare("INSERT INTO schema_meta VALUES(?,?,1)");
  meta.run("main_schema_hash", createHash("sha1").update(sql).digest("hex"));
  meta.run(
    "main_schema_version",
    String(JSON.parse(readFileSync(join(sqlDir, "main-version.json"), "utf8")))
  );
  meta.run("local_generation", randomUUID());
  if (peer) meta.run("calendar_records_storage", "2");
  else db.prepare("INSERT INTO library_identity VALUES(1,?,?,NULL,1)").run(source, epoch);
  const audit = auditMainReplicationCatalog(readReplicationCatalog(db));
  const tables = Object.entries(audit.policies)
    .filter(([, p]) => (p.scope ?? "fact") === "fact")
    .map(([key]) => key)
    .sort();
  db.close();
  const relay = sync
    ? (peer?.relay ?? (await startLocalReplicaRelay({ database: join(directory, "relay.db") })))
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
        actor: "board-" + randomUUID(),
        join: !!peer,
        url: relay.url,
        token: relay.token,
      })
    );
  const launch = async () => {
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
          TAU_WHITEBOARD_DESKTOP: "1",
          ...(process.env.WHITEBOARD_INK_REPLICA === "1"
            ? {
                TAU_INK_PACK_AUDIT: "1",
                TAU_INK_PACK_FAULT: peer ? "" : (process.env.INK_FAULT ?? ""),
              }
            : {}),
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
      // IPC 监听早于资料库窗口绑定。只重试只读就绪检查，创建白板只执行一次。
      await expect(async () => {
        const ready = await app.evaluate(() => {
          const audit = Reflect.get(globalThis, "__tauContentProductionAudit") as Audit;
          return audit.listening && audit.stages.includes("startup:database-ready");
        });
        expect(ready).toBe(true);
      }).toPass({ timeout: 45000 });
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
      return { app, page, source, epoch, relay, status, uploads: () => uploads };
    } catch (e) {
      if (!peer) await relay?.close();
      throw e;
    }
  };
  return { ...(await launch()), launch };
}
