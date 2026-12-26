// @vitest-environment node
import { expect, it, vi } from "vitest";
import { readReplicaArchive } from "@tau/database-replication/archive-coordinator";
import { readReplicaJoinSource } from "@tau/database-replication/rollup-join";
import { importReplicaRollup } from "@tau/database-replication/rollup-import";
import Database from "better-sqlite3";
import {
  appendFileSync,
  createReadStream,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, join, relative, resolve } from "node:path";
import { createServer, build } from "vite";
import { chromium } from "@playwright/test";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import replicaSql from "@tau/db-schema/schema/main-replica.sql?raw";
import mainSql from "@tau/db-schema/schema/main.sql?raw";
import { ReplicaStore } from "@tau/database-replication/store";
import { mainReplicaProtocolOptions } from "@tau/database-replication/main/storage";
import { prepareReplicaBootstrap } from "@tau/database-replication/bootstrap";
import { rememberMainReplicaProfile } from "@tau/database-replication/main/profile-material";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { AutomaticReplicaSync } from "@tau/database-replication/transport";
import { decodeReplicaSchemaHistory } from "@tau/database-replication/schema-history";
import { LoopbackReplicaProvider } from "../../main/modules/database-replication/local-relay";
import type { ReplicaRegistration } from "@tau/database-replication/registration";
import {
  readReplicationCatalog,
  resolveReplicationCatalog,
  type ReplicationCatalogTable,
} from "@tau/database-replication/catalog";
import {
  compileReplicationProfile,
  replicaMetadataPolicies,
  type TablePolicy,
} from "@tau/db-schema/replication";
import { bytesHash, libraryObjectRoot } from "@tau/database-replication/transport";
import { replicaCheckpointPrefix } from "@tau/database-replication/checkpoint-transfer";
import { startLocalReplicaRelay } from "../../main/modules/database-replication/local-relay";
import {
  baselineWorker,
  mountStorage,
  restrictWorker,
  workerRestriction,
} from "./native-storage-validation";
import { nativeResourcePort } from "./native-resource-port";
import type { BrowserReplicaFixture } from "../../../../mobile/validation/replication/browser-entry";

it.runIf(process.env.TAU_WASM_FILE_PLANNING === "1")(
  "真实Worker按分片摘要导入私有文件，完整SQL事实与原生只读对账且失败或关闭不留规划文件",
  async () => {
    const directory = resolve("../../output/replica-business/wasm-file-planning", randomUUID());
    mkdirSync(directory, { recursive: true });
    const file = process.env.TAU_WASM_FILE_DB
      ? resolve(process.env.TAU_WASM_FILE_DB)
      : join(directory, "source.db");
    const within = relative(resolve("../../output/replica-business"), file);
    if (isAbsolute(within) || within.startsWith(".."))
      throw new Error("only isolated validation input is allowed");
    if (!process.env.TAU_WASM_FILE_DB) {
      const seed = new Database(file);
      seed.exec(
        "CREATE TABLE facts(id INTEGER PRIMARY KEY,value TEXT,bytes BLOB);INSERT INTO facts VALUES(1,'中文',x'00FF');CREATE TABLE refs(id INTEGER PRIMARY KEY,owner INTEGER REFERENCES facts(id));INSERT INTO refs VALUES(1,1)"
      );
      seed.close();
    }
    const digest = async () => {
      const hash = createHash("sha256");
      for await (const bytes of createReadStream(file)) hash.update(bytes);
      return hash.digest("hex");
    };
    const sha256 = await digest(),
      bytes = statSync(file).size;
    const source = new Database(file, { readonly: true, fileMustExist: true });
    const tables = (
      source
        .prepare(
          "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
        )
        .all() as { name: string }[]
    ).map(row => row.name);
    expect(tables.length).toBeGreaterThan(0);
    const counts = tables.map(table => ({
      table,
      rows: String(
        source
          .prepare(`SELECT count(*) FROM "${table.replaceAll('"', '""')}"`)
          .pluck()
          .get()
      ),
    }));
    const foreignKeys = source.pragma("foreign_key_check");
    const coldExpected =
      process.env.TAU_WASM_FILE_COLD_REPLAY === "1"
        ? {
            retainedEvents: Number(
              source.prepare("SELECT count(*) FROM replica_events").pluck().get()
            ),
            retainedOutbox: Number(
              source.prepare("SELECT count(*) FROM replica_outbox").pluck().get()
            ),
          }
        : undefined;
    source.close();
    const native = process.env.TAU_FILE_NATIVE
      ? nativeResourcePort(directory, join(directory, "native.log"), {
          test: "database::capture::tests::native_capture_ports",
          environment: { TAU_NATIVE_CAPTURE_DB: join(directory, "isolated.db") },
          marker: "TAU_NATIVE_CAPTURE_REPLY:",
        })
      : undefined;
    const scope = {
      database: "library",
      configuration: {
        generation: "generation",
        sourceId: "fixture",
        actor: "files",
        epoch: "fixture",
        profileHash: "0".repeat(64),
        tables: [],
      },
    };
    const task = randomUUID();
    const storagePort = await native?.request<number>({ action: "storageServer" });
    const session = await native?.request<{ token: string }>({
      action: "storage",
      payload: { command: "open", scope, task, protocol: 1 },
    });
    const site = join(directory, "site");
    await build({
      configFile: false,
      root: resolve("../mobile"),
      ...baselineWorker(),
      logLevel: "error",
      build: {
        outDir: site,
        rolldownOptions: {
          input: resolve("../mobile/validation/replication/index.html"),
          output: { strictExecutionOrder: true },
        },
      },
    });
    const server = await createServer({
      configFile: false,
      root: site,
      logLevel: "error",
      plugins: [
        {
          name: "readonly-planning-input",
          configureServer(current) {
            current.middlewares.use((request, response, next) => {
              if (request.url !== "/replica-planning-image") {
                next();
                return;
              }
              response.setHeader("cache-control", "no-store");
              response.setHeader("content-length", bytes);
              createReadStream(file).pipe(response);
            });
          },
        },
      ],
      server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
    });
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      await server.listen();
      const address = server.httpServer?.address();
      if (!address || typeof address === "string") throw new Error("validation server absent");
      browser = await chromium.launch({
        headless: true,
        channel: process.env.TAU_BROWSER_CHANNEL ?? "chrome",
      });
      const page = await browser.newPage();
      page.on("console", message => {
        const prefix = "[replica-file-planning:phase] ";
        if (message.text().startsWith(prefix))
          appendFileSync(
            join(directory, "phases.jsonl"),
            message.text().slice(prefix.length) + "\n"
          );
      });
      await page.goto(`http://127.0.0.1:${address.port}/validation/replication/index.html`);
      await page.waitForFunction(() => typeof window.runReplicaFilePlanning === "function");
      const result = (await page.evaluate(input => window.runReplicaFilePlanning(input), {
        bytes,
        sha256,
        tables,
        lease: session ? { ...session, url: `http://127.0.0.1:${storagePort}/io` } : undefined,
        auto: process.env.TAU_FILE_NATIVE === "auto",
        coldReplay: process.env.TAU_WASM_FILE_COLD_REPLAY === "1",
        ...(process.env.TAU_WASM_FILE_METADATA_BENCH
          ? {
              metadataUpgrade: JSON.parse(
                readFileSync(process.env.TAU_WASM_FILE_METADATA_BENCH, "utf8")
              ),
            }
          : {}),
      })) as {
        counts: typeof counts;
        integrity: string;
        foreignKeys: unknown;
        corruptRejected: boolean;
        filesAfterClose: number;
        wasmHeapAllocatedBytes: number;
        elapsedMs: number;
        coldReplay?: { elapsedMs: number; retainedEvents: number; retainedOutbox: number };
        metadataUpgrade?: { timings: Record<string, number>; image: string };
      };
      expect(result.counts).toEqual(counts);
      expect(result.integrity).toBe("ok");
      expect(result.foreignKeys).toEqual(foreignKeys);
      expect(result.corruptRejected).toBe(true);
      expect(result.filesAfterClose).toBe(0);
      if (coldExpected) expect(result.coldReplay).toMatchObject(coldExpected);
      if (process.env.TAU_WASM_FILE_METADATA_BENCH) {
        if (!result.metadataUpgrade) throw new Error("metadata upgrade result missing");
        writeFileSync(
          join(directory, "metadata-upgraded.db"),
          Buffer.from(result.metadataUpgrade.image, "base64")
        );
        result.metadataUpgrade.image = "saved in metadata-upgraded.db";
      }
      expect(await digest()).toBe(sha256);
      writeFileSync(
        join(directory, "summary.json"),
        JSON.stringify(
          {
            bytes,
            sha256,
            ...result,
            sourceUnchanged: true,
            backend: process.env.TAU_FILE_NATIVE || "opfs",
            scope:
              "Chrome Worker file contract including rejected import, valid import and integrity scan",
          },
          null,
          2
        )
      );
      console.info("[wasm-file-planning]", directory);
    } finally {
      await native?.request({ action: "storage", payload: { command: "close", scope, task } });
      await native?.close();
      await browser?.close();
      await server.close();
    }
  },
  480000
);

it.runIf(process.env.TAU_JOIN_CACHE_BROWSER === "1")(
  "实际 OPFS 页缓存跨 Worker 强杀复用完好页，重拉单字节损坏页并完整清理",
  async () => {
    const server = await createServer({
      configFile: false,
      root: resolve("../mobile"),
      logLevel: "error",
      server: { host: "127.0.0.1", port: 0 },
    });
    await server.listen();
    const address = server.httpServer!.address();
    if (!address || typeof address === "string") throw new Error("browser server unavailable");
    const browser = await chromium.launch({
      headless: true,
      channel: process.env.TAU_BROWSER_CHANNEL ?? "chrome",
    });
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${address.port}/validation/replication/index.html`);
      const result = await page.evaluate(async () => {
        const generation = crypto.randomUUID();
        const run = async (resume: boolean) => {
          const worker = new Worker("/validation/replication/join-cache.worker.ts", {
            type: "module",
          });
          try {
            return await new Promise<Record<string, unknown>>((resolve, reject) => {
              worker.onerror = event => reject(new Error(event.message));
              worker.onmessage = event =>
                event.data.error ? reject(new Error(event.data.error)) : resolve(event.data);
              worker.postMessage({ generation, resume });
            });
          } finally {
            worker.terminate();
          }
        };
        return { first: await run(false), resumed: await run(true) };
      });
      expect(result.first).toEqual({ seeded: true, reads: [0, 1] });
      expect(result.resumed).toEqual({
        actual: [
          [0, 128, 255],
          [1, 0, 2],
          [3, 0, 4],
        ],
        reads: [0, 2],
        removed: true,
      });
    } finally {
      await browser.close();
      await server.close();
    }
  },
  60000
);

it.runIf(process.env.TAU_WASM_BROWSER === "1")(
  process.env.TAU_WASM_ARCHIVE === "1"
    ? "手机自动发布正式基线，空库按受控配对加入并接续后写"
    : process.env.TAU_WASM_LOCAL_REPLAY === "1"
      ? "手机独立归档和重开仅重放共同进度后的尾部，副本损坏回退完整历史"
      : process.env.TAU_REPLICA_ACTOR_REJOIN === "1"
        ? "旧版手机重配断电后升级，原库可编辑且未完成身份不能发布"
        : process.env.TAU_STORAGE_ACTIVATION === "1"
          ? "独立新库启用后真实主库已登记且快照与变化流已释放"
          : "实际Chromium运行WASM规划器并确认Rust原生捕获，三端HTTP和完整重放保留并发输入",
  async () => {
    const directory = resolve("../../output/replica-business/wasm-browser", randomUUID());
    mkdirSync(directory, { recursive: true });
    const activation = process.env.TAU_STORAGE_ACTIVATION === "1";
    const productionBuild = process.env.TAU_WASM_BROWSER_PRODUCTION === "1";
    const site = productionBuild ? join(directory, "site") : resolve("../mobile");
    if (productionBuild)
      await build({
        configFile: false,
        root: resolve("../mobile"),
        logLevel: "error",
        build: {
          outDir: site,
          rolldownOptions: {
            input: resolve(
              "../mobile/validation/replication",
              activation ? "business.html" : "index.html"
            ),
            output: { strictExecutionOrder: true },
          },
        },
      });
    const schema = `${replicaSql};INSERT INTO library_identity VALUES(1,'library','browser-base',NULL,1);INSERT INTO schema_meta(key,value,updated_at) VALUES('local_generation','generation',0),('main_schema_version','${SCHEMA_REVISION}',0);CREATE TABLE browser_facts(id INTEGER PRIMARY KEY AUTOINCREMENT,label TEXT NOT NULL,score INTEGER NOT NULL,note TEXT NOT NULL,bytes BLOB,wide INTEGER);CREATE TABLE browser_refs(id INTEGER PRIMARY KEY AUTOINCREMENT,owner INTEGER NOT NULL REFERENCES browser_facts(id));`;
    const archiveSchema =
      process.env.TAU_WASM_ARCHIVE === "1"
        ? `CREATE TABLE browser_settings(name TEXT NOT NULL PRIMARY KEY,value TEXT NOT NULL);
         CREATE TABLE browser_items(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL UNIQUE);
         CREATE TABLE browser_slots(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT);`
        : "";
    const ownedSchema =
      schema +
      archiveSchema +
      "CREATE TABLE browser_owned(owner INTEGER PRIMARY KEY REFERENCES browser_facts(id) ON DELETE CASCADE,native_note TEXT NOT NULL DEFAULT '',remote_note TEXT NOT NULL DEFAULT '');CREATE TABLE capture_preparation_receipts(id INTEGER PRIMARY KEY,note TEXT NOT NULL);";
    const file = join(directory, "main.db"),
      db = new Database(file);
    db.defaultSafeIntegers();
    db.exec(ownedSchema);
    db.exec("INSERT INTO browser_facts(label,score,note)VALUES('initial',0,'initial')");
    db.exec("INSERT INTO browser_owned(owner)VALUES(1)");
    db.exec(
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1024) INSERT INTO browser_facts(label,score,note,bytes,wide) SELECT 'baseline-'||i,i,'paged checkpoint',x'BEEF',9007199254740993 FROM n"
    );
    const policies: Record<string, TablePolicy> = Object.fromEntries(
      readReplicationCatalog(db).map(table => [
        table.name,
        table.name.startsWith("browser_") ? {} : { scope: "local" },
      ])
    );
    if (archiveSchema) {
      policies.browser_settings = { identity: "natural" };
      policies.browser_items = { identity: "keyed", identityKey: ["name"] };
      policies.browser_slots = { slotKey: "name" };
    }
    const profile = await compileReplicationProfile(
      readReplicationCatalog(db),
      { ...policies, ...replicaMetadataPolicies },
      async bytes => bytesHash(bytes)
    );
    const configuration = {
      sourceId: "library",
      generation: "generation",
      epoch: "browser",
      actor: "native-browser",
      profileHash: profile.hash,
      tables: profile.tables.map(table => table.name),
    };
    const openNative = () =>
      nativeResourcePort(directory, join(directory, "native.log"), {
        test: "database::capture::tests::native_capture_ports",
        executable: process.env.TAU_NATIVE_RESOURCE_EXECUTABLE,
        environment: { TAU_NATIVE_CAPTURE_DB: file },
        marker: "TAU_NATIVE_CAPTURE_REPLY:",
      });
    const loseArchiveReply =
      process.env.TAU_WASM_ARCHIVE === "1" && process.env.TAU_STORAGE_FAULT === "missing";
    const retiredAddress = `SELECT table_name,id FROM replica_identity
      WHERE table_name IN ('browser_refs','browser_settings','browser_items','browser_slots') ORDER BY table_name`;
    let retired: { table_name: string; id: bigint }[] | undefined;
    const archiveUploads = new Map<string, string>();
    const lostReplies = new Set<string>();
    let openCurrentNative = openNative;
    let port = openCurrentNative();
    let relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
    const server = await createServer({
      configFile: false,
      root: site,
      logLevel: "error",
      resolve: { alias: { "@": resolve("../mobile/src") } },
      plugins: [
        {
          name: "native-replica-validation",
          transform(code, id) {
            if (!productionBuild && id.includes("/replica-worker/runtime.worker.ts"))
              return workerRestriction() + "\n" + code;
          },
          configureServer(current) {
            mountStorage(current, () => port);
            current.middlewares.use((request, response, next) => {
              if (request.url !== "/replica-native") {
                next();
                return;
              }
              void (async () => {
                try {
                  let body = "";
                  for await (const chunk of request) body += String(chunk);
                  const input = JSON.parse(body) as {
                    action?: string;
                    payload?: {
                      command?: string;
                      id?: string;
                      target?: { kind?: string; job?: string; proof?: { collect?: boolean } };
                    };
                  };
                  let result: unknown;
                  if (
                    !port.running &&
                    input.action === "storage" &&
                    input.payload?.command === "close"
                  )
                    result = null;
                  else if (input.action === "reopen") {
                    await port.close().catch(error => {
                      if (!(error instanceof Error) || !error.message.includes("exited 95"))
                        throw error;
                    });
                    port = openCurrentNative();
                    result = true;
                  } else if (
                    !port.running &&
                    (input.action === "snapshotRelease" ||
                      (input.action === "bootstrapStream" && input.payload?.command === "release"))
                  ) {
                    // 故障端口已死亡，只回收JS拥有者；原生孤儿文件由下一进程启动清理。
                    result = null;
                  } else result = await port.request(input);
                  if (
                    input.action === "bootstrapStream" &&
                    input.payload?.command === "open" &&
                    input.payload.target?.kind === "archive"
                  )
                    retired ??= db
                      .prepare<[], { table_name: string; id: bigint }>(retiredAddress)
                      .all();
                  if (loseArchiveReply && input.action === "bootstrapStream") {
                    const { command, id, target } = input.payload ?? {};
                    if (command === "open" && target?.kind === "archive" && target.job)
                      archiveUploads.set(target.job, target.proof?.collect ? "collect" : "resume");
                    const action = id && archiveUploads.get(id);
                    if (
                      command === "commit" &&
                      action &&
                      !lostReplies.has(action) &&
                      typeof result === "string"
                    ) {
                      lostReplies.add(action);
                      throw new Error("原生端提交成功后回执丢失");
                    }
                  }
                  response.setHeader("content-type", "application/json");
                  response.end(JSON.stringify({ result }));
                } catch (error) {
                  response.statusCode = 500;
                  response.end(
                    JSON.stringify({
                      error: error instanceof Error ? error.message : String(error),
                    })
                  );
                }
              })();
            });
          },
        },
      ],
      server: {
        watch: null,
        hmr: false,
        host: "127.0.0.1",
        port: 0,
        fs: { allow: [resolve("../..")] },
        proxy: { "/objects": relay.url, "/changes": relay.url, "/archive": relay.url },
      },
      optimizeDeps: {
        entries: [resolve("../mobile/validation/replication/index.html")],
        exclude: ["@sqlite.org/sqlite-wasm"],
        include: ["@tau/collaboration/replication"],
      },
    });
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      const beforeObservation = db.serialize();
      const observed = await port.request<{
        catalog: ReplicationCatalogTable[];
        sourceId: string;
        generation: string;
        hasReplicaMaterial: boolean;
      }>({ action: "registrationObserve", generation: configuration.generation });
      const catalog = resolveReplicationCatalog(observed.catalog);
      expect(catalog.length).toBeGreaterThan(0);
      expect(catalog).toEqual(readReplicationCatalog(db));
      expect(observed.sourceId).toBe(configuration.sourceId);
      expect(observed.generation).toBe(configuration.generation);
      expect(observed.hasReplicaMaterial).toBe(false);
      await expect(
        port.request({ action: "registrationObserve", generation: "replaced-generation" })
      ).rejects.toThrow("DATABASE_REPLACED");
      expect(db.serialize()).toEqual(beforeObservation);
      await server.listen();
      const address = server.httpServer?.address();
      if (!address || typeof address === "string")
        throw new Error("browser validation server absent");
      browser = await chromium.launch({
        headless: true,
        channel: process.env.TAU_BROWSER_CHANNEL ?? "msedge",
      });
      const page = await browser.newPage();
      await restrictWorker(page, productionBuild ? site : undefined);
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("console", message =>
        appendFileSync(join(directory, "browser.log"), `${message.type()} ${message.text()}\n`)
      );
      page.on("framenavigated", frame => {
        if (frame === page.mainFrame())
          appendFileSync(join(directory, "browser.log"), `navigation ${frame.url()}\n`);
      });
      if (activation) {
        await page.goto(`http://127.0.0.1:${address.port}/validation/replication/business.html`);
        const scope = { database: "library", configuration };
        const samples = join(directory, "activation.jsonl");
        console.info("activation-samples", samples);
        for (let i = 0; i < 5; i++) {
          await port.close();
          const sampleFile = join(directory, `activation-${i}.db`);
          await db.backup(sampleFile);
          port = nativeResourcePort(directory, join(directory, "native.log"), {
            test: "database::capture::tests::native_capture_ports",
            environment: { TAU_NATIVE_CAPTURE_DB: sampleFile },
            marker: "TAU_NATIVE_CAPTURE_REPLY:",
          });
          const observe = () =>
            port.request<{ status: string }>({ action: "bootstrapObserve", scope });
          expect((await observe()).status).toBe("snapshot");
          const timing = await page.evaluate(input => window.mobileBusiness.activate(input), {
            scope,
            options: { policies },
          });
          expect((await observe()).status).toBe("ready");
          expect(await port.request({ action: "snapshotInventory" })).toBe(0);
          expect(await port.request({ action: "bootstrapStreamInventory" })).toBe(0);
          const replica = new Database(sampleFile, { readonly: true, fileMustExist: true });
          try {
            expect(replica.pragma("integrity_check", { simple: true })).toBe("ok");
            expect(replica.pragma("foreign_key_check")).toEqual([]);
            expect(
              replica.prepare("SELECT * FROM browser_facts ORDER BY id").safeIntegers().all()
            ).toEqual(db.prepare("SELECT * FROM browser_facts ORDER BY id").all());
          } finally {
            replica.close();
          }
          appendFileSync(samples, JSON.stringify({ i, ...timing }) + "\n");
        }
        expect(errors).toEqual([]);
        return;
      }
      await page.goto(`http://127.0.0.1:${address.port}/validation/replication/index.html`);
      await page.waitForFunction(
        () => typeof window.runReplicationBrowser === "function",
        {},
        { timeout: 30000 }
      );
      const fixture: BrowserReplicaFixture = {
        configuration,
        policies,
        schema: ownedSchema,
        relayToken: relay.token,
      };
      if (process.env.TAU_WASM_ARCHIVE === "1") {
        const actor = configuration.actor;
        const token = randomUUID();
        const extra = randomUUID();
        const mobileToken = randomUUID();
        const head = () =>
          readReplicaArchive(
            new LoopbackReplicaProvider(relay.url, relay.token, { archive: { actor, token } }),
            {
              source: configuration.sourceId,
              epoch: configuration.epoch,
              profile: profile.hash,
              protocolEpoch: 1,
              schemaRevision: SCHEMA_REVISION,
              checkpoint: checkpointId(),
            }
          );
        const checkpointId = () =>
          db
            .prepare("SELECT json_extract(CAST(checkpoint AS TEXT),'$.id') FROM replica_state")
            .pluck()
            .get() as string;
        const startArchiveRelay = async (name: string) => {
          // 手机首次创建后才有原始基线身份，启用受控中继时仍为空库。
          const portNumber = Number(new URL(relay.url).port);
          await relay.close();
          relay = await startLocalReplicaRelay({
            database: join(directory, name),
            port: portNumber,
            token: relay.token,
            archive: {
              scope: {
                source: configuration.sourceId,
                epoch: configuration.epoch,
                profile: profile.hash,
                protocolEpoch: 1,
                schemaRevision: SCHEMA_REVISION,
                checkpoint: checkpointId(),
              },
              members: [actor],
              tokens: { [actor]: token, reader: extra, "phone-new": mobileToken },
              since: Date.now() - 31 * 86400000,
            },
          });
          return token;
        };
        await page.exposeFunction("openArchiveRelay", () => startArchiveRelay("relay.db"));
        const watermarks = () =>
          db
            .prepare(
              "SELECT sequence FROM replica_peer_records WHERE issuer_id=? AND kind='watermark' AND published=1 ORDER BY sequence"
            )
            .pluck()
            .all(actor);
        let firstSequence: unknown;
        await page.exposeFunction("waitForArchive", async () => {
          await vi.waitFor(
            async () => {
              const committed = (await head())?.committed;
              expect(committed?.task.candidate[actor]).toBe("2");
              expect(
                db
                  .prepare(
                    "SELECT json_extract(CAST(checkpoint AS TEXT),'$.archive.root') FROM replica_state"
                  )
                  .pluck()
                  .get()
              ).toBe(committed?.root);
              firstSequence = watermarks()[0];
              expect(typeof firstSequence).toBe("bigint");
            },
            { timeout: 30000 }
          );
        });
        const remote = new LoopbackReplicaProvider(relay.url, relay.token, {
          archive: { actor: "reader", token: extra },
        });
        const pages: { name: string; bytes: Uint8Array }[] = [];
        await page.exposeFunction("waitForLocalCollection", async () => {
          await vi.waitFor(
            () =>
              expect(
                db
                  .prepare(
                    "SELECT json_extract(CAST(checkpoint AS TEXT),'$.archive.cleaned') FROM replica_state"
                  )
                  .pluck()
                  .get()
              ).toBe(1n),
            { timeout: 30000 }
          );
          const latest = watermarks();
          expect(latest.length).toBeGreaterThan(0);
          expect(latest).not.toContain(firstSequence);
          // 只供第二个独立空白目标使用，正式目标回收后不得再读原基线。
          const prefix = replicaCheckpointPrefix(
            libraryObjectRoot(configuration.sourceId, configuration.epoch),
            { schemaRevision: SCHEMA_REVISION, profile: profile.hash }
          );
          const original = await remote.list(prefix);
          if (!original.names.length || original.next)
            throw new Error("测试原始基线缺失或超出单页");
          pages.push(
            ...(await Promise.all(
              original.names.map(async name => {
                const bytes = await remote.get(name);
                if (!bytes) throw new Error("测试原始基线缺件");
                return { name, bytes };
              })
            ))
          );
        });
        await page.exposeFunction("waitForRemoteCollection", async () => {
          await vi.waitFor(async () => expect((await head())?.reclaimed).toBe(true), {
            timeout: 30000,
          });
          for (const { name } of pages) expect(await remote.get(name)).toBeUndefined();
        });
        const through = await page.evaluate(value => window.runMobileArchive(value), fixture);
        expect(through).toBe("3");
        // 先证明手机已捕获这次删除，再核对原生事务同时移除了行和身份绑定。
        if (!retired) throw new Error("归档前没有读取原生身份");
        expect(retired.map(row => row.table_name)).toEqual([
          "browser_items",
          "browser_refs",
          "browser_settings",
          "browser_slots",
        ]);
        expect(db.prepare(retiredAddress).get()).toBeUndefined();
        for (const { id } of retired) {
          expect(typeof id).toBe("bigint");
          expect(db.prepare("SELECT 1 FROM replica_rows WHERE id=?").get(id)).toBeUndefined();
        }
        expect([...lostReplies]).toEqual(loseArchiveReply ? ["resume", "collect"] : []);
        expect(db.prepare("SELECT id FROM replica_events ORDER BY sequence").pluck().all()).toEqual(
          [actor + "#3"]
        );
        expect(db.prepare("SELECT score FROM browser_facts WHERE id=1").pluck().get()).toBe(3n);
        const state = await head();
        if (!state?.committed) throw new Error("手机未提交正式基线");
        expect(state.committed.task.owner).toBe(actor);
        const material = await readReplicaJoinSource(
          remote,
          {
            sourceId: configuration.sourceId,
            epoch: configuration.epoch,
            profileHash: profile.hash,
            schemaRevision: SCHEMA_REVISION,
            archive: {
              target: state.target,
              root: state.committed.root,
              checkpoint: checkpointId(),
            },
          },
          profile,
          SCHEMA_REVISION,
          1
        );
        if (!("rollup" in material)) throw new Error("未命中手机发布的正式根");
        const driver = new ReplicaDriver();
        driver.db.exec(ownedSchema);
        const joined = await importReplicaRollup({
          driver,
          configuration: {
            source: configuration.sourceId,
            epoch: configuration.epoch,
            actor: "reader",
          },
          schemaRevision: SCHEMA_REVISION,
          policies,
          options: { protocolEpoch: 1 },
          rollup: material.rollup,
        });
        const receiving = new AutomaticReplicaSync(joined, remote, SCHEMA_REVISION, 60000);
        try {
          const current = () =>
            driver.db.prepare("SELECT score FROM browser_facts WHERE id=1").pluck().get();
          expect(current()).toBe(2n);
          expect(joined.frames()).toEqual([]);
          await receiving.start();
          expect(current()).toBe(3n);
          joined.assertOriginalReplay();
          expect(joined.replayDiagnostics.events).toBe(1);
          // 新手机使用不同的原生进程、空库与凭据，依靠配对端给出的正式根加入。
          const preparePhone = async (generation: string) => {
            await port.close();
            const empty = join(directory, generation + ".db");
            const fresh = new Database(empty);
            fresh.exec(ownedSchema);
            fresh
              .prepare("UPDATE schema_meta SET value=? WHERE key='local_generation'")
              .run(generation);
            fresh.close();
            openCurrentNative = () =>
              nativeResourcePort(directory, join(directory, generation + ".log"), {
                test: "database::capture::tests::native_capture_ports",
                executable: process.env.TAU_NATIVE_RESOURCE_EXECUTABLE,
                environment: { TAU_NATIVE_CAPTURE_DB: empty },
                marker: "TAU_NATIVE_CAPTURE_REPLY:",
              });
            port = openCurrentNative();
            return {
              empty,
              input: {
                fixture: {
                  ...fixture,
                  configuration: { ...configuration, actor: "phone-new", generation },
                },
                token: mobileToken,
              },
            };
          };
          const { empty, input } = await preparePhone("new-generation");
          await expect(
            page.evaluate(value => window.joinMobileArchive(value), input)
          ).rejects.toThrow("检查点清单缺失");
          await expect(
            page.evaluate(value => window.joinMobileArchive(value), {
              ...input,
              archive: { target: state.target, root: "f".repeat(64), checkpoint: checkpointId() },
            })
          ).rejects.toThrow("REPLICA_ARCHIVE_INVALID");
          expect((await head())?.members).not.toContain("phone-new");
          const received = await page.evaluate(value => window.joinMobileArchive(value), {
            ...input,
            archive: {
              target: state.target,
              root: state.committed.root,
              checkpoint: checkpointId(),
            },
          });
          expect(received).toMatchObject({
            before: { [actor]: "2" },
            through: { [actor]: "3" },
            sequence: "1",
          });
          await receiving.flush();
          expect(current()).toBe(10n);
          joined.assertOriginalReplay();
          const audit = new Database(empty, { readonly: true, fileMustExist: true });
          try {
            expect(audit.prepare(retiredAddress).get()).toBeUndefined();
            expect(
              audit.prepare("SELECT id FROM replica_events ORDER BY id").pluck().all()
            ).toEqual([actor + "#3", "phone-new#1"]);
            expect(audit.prepare("SELECT score FROM browser_facts WHERE id=1").pluck().get()).toBe(
              10
            );
          } finally {
            audit.close();
          }
          await receiving.stop();
          // 首代发布前只有原始 checkpoint 的目标也必须先登记再允许新手机写入。
          await startArchiveRelay("first.db");
          const first = await preparePhone("first-generation");
          const source = new LoopbackReplicaProvider(relay.url, relay.token, {
            archive: { actor, token },
          });
          for (const { name, bytes } of pages) await source.putImmutable(name, bytes);
          const bootstrapped = await page.evaluate(
            value => window.joinMobileArchive(value),
            first.input
          );
          expect(bootstrapped.sequence).toBe("1");
          expect((await head())?.members).toContain("phone-new");
          expect((await head())?.committed).toBeUndefined();
        } finally {
          await receiving.stop();
          joined.close();
        }
        expect(await port.request<number>({ action: "snapshotInventory" })).toBe(0);
        expect(errors).toEqual([]);
        return;
      }
      if (process.env.TAU_WASM_LOCAL_REPLAY === "1") {
        const result = await page.evaluate(value => window.runMobileLocalReplay(value), fixture);
        expect(result).toEqual({ hit: 2, fallback: 4 });
        expect(db.prepare("SELECT score FROM browser_facts WHERE id=1").pluck().get()).toBe(4n);
        expect(db.prepare("SELECT count(*) FROM replica_events").pluck().get()).toBe(4n);
        expect(await port.request<number>({ action: "snapshotInventory" })).toBe(0);
        expect(errors).toEqual([]);
        return;
      }
      if (process.env.TAU_REPLICA_ACTOR_REJOIN === "1") {
        const result = await page.evaluate(
          value => window.runReplicationActorRejoin(value),
          fixture
        );
        expect(result.actor).not.toBe(result.previousActor);
        expect(db.prepare("SELECT label,note FROM browser_facts WHERE id=1").get()).toEqual({
          label: "offline-before-rejoin",
          note: "pending-local",
        });
        expect(result.coldPuts).toBe(0);
        expect(errors).toEqual([]);
        writeFileSync(join(directory, "receiver.db"), Buffer.from(result.receiver, "base64"));
        writeFileSync(
          join(directory, "actor-rejoin.json"),
          JSON.stringify({ ...result, receiver: undefined }, null, 2)
        );
        console.info("[actor-rejoin-worker]", directory);
        return;
      }
      const result = await page.evaluate(value => window.runReplicationBrowser(value), fixture);
      expect(errors).toEqual([]);
      expect(result.fileSnapshotCancellation).toEqual({
        lateOpen: true,
        interruptedRead: true,
        lostOpenReply: true,
        watermarksPreserved: true,
      });
      expect(result.writes).toBe(32);
      expect(result.faults).toBe(4);
      expect(result.nativeEvents).toBe("32");
      expect(result.planner.tailBatches).toBeGreaterThan(0);
      expect(db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()).toBe(0n);
      expect(db.prepare("SELECT score FROM browser_facts WHERE id=1").pluck().get()).toBe(74n);
      expect(result.receive.nativeHttpAndFullReplayEqual).toBe(true);
      expect(result.receive.crashes).toBe(2);
      expect(result.captureRegistration).toEqual({
        failurePreserved: true,
        extended: true,
        localDependencyCaptured: true,
        startupBacklogDrained: true,
      });
      expect(result.bootstrap).toEqual({
        streamCanceledOpen: true,
        streamCanceledWrite: true,
        streamLostOpenReply: true,
        legacyWorkerCalls: 0,
        resumePreservesUnregistered: true,
        failurePreserved: true,
        canceledStartupDrained: true,
        activated: true,
      });
      expect(result.registration).toEqual({
        completeGateRetained: true,
        missingIntentPreserved: true,
        wrongIdentityPreserved: true,
        lateLibraryRejected: true,
        pausedQueuePreserved: true,
        reopenUsesSameActor: true,
        activeRegistrationLossStopped: true,
        confirmationFailurePreserved: true,
        confirmationLostAcknowledgementPreserved: true,
      });
      expect(result.worker.runtime).toBe("dedicated-worker");
      expect(result.worker.heartbeatTicks).toBeGreaterThan(0);
      expect(result.worker.checkpointPages).toBeGreaterThan(1);
      expect(result.lifecycle.pauseResumeAndFullReplayEqual).toBe(true);
      expect(result.lifecycle.connectionFailures).toBe(1);
      for (const peer of result.peerImages)
        writeFileSync(join(directory, `${peer.actor}.db`), Buffer.from(peer.image, "base64"));
      const fileCalls = readFileSync(join(directory, "native.log"), "utf8")
        .split("\n")
        .flatMap(line => {
          try {
            const value = JSON.parse(line);
            return Array.isArray(value.action) ? [value.action] : [];
          } catch {
            return [];
          }
        }) as (string | null)[][];
      const actions = (name: string, purpose?: string) =>
        fileCalls.filter(
          action => action[0] === name && (purpose === undefined || action[1] === purpose)
        ).length;
      const fileSnapshots = {
        bootstrap: actions("snapshotOpen", "bootstrap"),
        capture: actions("snapshotOpen", "capture"),
        receive: actions("snapshotOpen", "receive"),
        reads: actions("snapshotRead"),
        pageRequests: actions("pagesRead"),
        releases: actions("snapshotRelease"),
        activeAfterClose: await port.request<number>({ action: "snapshotInventory" }),
      };
      expect(fileSnapshots.capture).toBeGreaterThan(0);
      expect(fileSnapshots.bootstrap).toBeGreaterThan(0);
      expect(fileSnapshots.receive).toBeGreaterThan(0);
      // 引导文件按片读，普通规划的首块和缺页都走二进制桥。
      expect(fileSnapshots.reads).toBeGreaterThanOrEqual(actions("bootstrapStream", "commit"));
      expect(fileSnapshots.pageRequests).toBeGreaterThan(0);
      expect(fileSnapshots.activeAfterClose).toBe(0);
      const bootstrapStream = {
        opened: actions("bootstrapStream", "open"),
        written: actions("bootstrapStream", "write"),
        committed: actions("bootstrapStream", "commit"),
        activeAfterClose: await port.request<number>({ action: "bootstrapStreamInventory" }),
      };
      expect(bootstrapStream.opened).toBeGreaterThan(0);
      expect(bootstrapStream.written).toBeGreaterThan(0);
      expect(bootstrapStream.committed).toBeGreaterThan(0);
      expect(bootstrapStream.activeAfterClose).toBe(0);
      expect(result.bootstrap).toMatchObject({
        streamCanceledOpen: true,
        streamCanceledWrite: true,
        streamLostOpenReply: true,
        legacyWorkerCalls: 0,
      });
      const report = {
        directory,
        productionBuild,
        fileSnapshots,
        bootstrapStream,
        ...Object.fromEntries(Object.entries(result).filter(([key]) => key !== "peerImages")),
      };
      writeFileSync(join(directory, "summary.json"), JSON.stringify(report, null, 2));
      writeFileSync(
        resolve("../../output/replica-business/wasm-browser-latest.json"),
        JSON.stringify(report, null, 2)
      );
      await port.close();
      const upgradeFile = join(directory, "upgrade.db");
      const upgradeDb = new Database(upgradeFile);
      upgradeDb.pragma("journal_mode=WAL");
      upgradeDb.exec(mainSql);
      upgradeDb.exec(
        "DROP INDEX idx_pdf_annotation_key;ALTER TABLE pdf_annotations DROP COLUMN annotation_key;INSERT INTO library_identity VALUES(1,'library','upgrade-base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','upgrade-generation',1),('main_schema_version','45',1);INSERT INTO home_panel_layout VALUES('original',10,0,1);INSERT INTO pdf_annotations(id,create_time,update_time,pdf_id,page_num,annotation_payload,notes)VALUES(9,1,1,7,1,'{}','[]')"
      );
      upgradeDb
        .prepare("UPDATE schema_meta SET value=? WHERE key='main_schema_version'")
        .run(String(SCHEMA_REVISION - 1));
      const upgradePolicies = Object.fromEntries(
        readReplicationCatalog(upgradeDb).map(table => [
          table.name,
          ["home_panel_layout", "pdf_annotations"].includes(table.name) ? {} : { scope: "local" },
        ])
      ) as Record<string, TablePolicy>;
      const upgradeProfile = await compileReplicationProfile(
        readReplicationCatalog(upgradeDb),
        { ...upgradePolicies, ...replicaMetadataPolicies },
        async bytes => bytesHash(bytes)
      );
      const upgradeConfiguration = {
        sourceId: "library",
        generation: "upgrade-generation",
        epoch: "browser-upgrade",
        actor: "upgrade-native",
        profileHash: upgradeProfile.hash,
        tables: ["home_panel_layout", "pdf_annotations"],
      };
      const openUpgrade = () =>
        nativeResourcePort(directory, join(directory, "upgrade-native.log"), {
          test: "database::capture::tests::native_capture_ports",
          environment: { TAU_NATIVE_CAPTURE_DB: upgradeFile },
          marker: "TAU_NATIVE_CAPTURE_REPLY:",
        });
      openCurrentNative = openUpgrade;
      port = openCurrentNative();
      await prepareReplicaBootstrap(
        { configuration: upgradeConfiguration, policies: upgradePolicies },
        {
          check: () => undefined,
          async observe() {
            const value = await port.request<
              { status: "ready" } | { status: "snapshot"; stamp: string; image: string }
            >({
              action: "bootstrapObserve",
              scope: { database: "library", configuration: upgradeConfiguration },
            });
            return value.status === "snapshot"
              ? { ...value, image: Buffer.from(value.image, "base64") }
              : value;
          },
          async createDriver(image) {
            return new ReplicaDriver({}, Buffer.from(image));
          },
          commit: input =>
            port.request({
              action: "bootstrapCommit",
              scope: { database: "library", configuration: upgradeConfiguration },
              ...input,
              bytes: Buffer.from(input.bytes).toString("base64"),
            }),
        }
      );
      const oldStore = await ReplicaStore.open(
        new ReplicaDriver({}, upgradeDb),
        { source: "library", epoch: "browser-upgrade", actor: "upgrade-native" },
        upgradePolicies,
        undefined,
        undefined,
        undefined,
        mainReplicaProtocolOptions()
      );
      rememberMainReplicaProfile(upgradeDb, oldStore.profile);
      const registered: ReplicaRegistration = {
        format: "tau-replica-registration",
        version: 1,
        sourceId: "library",
        generation: "upgrade-generation",
        epoch: "browser-upgrade",
        actor: "upgrade-native",
        profileHash: oldStore.profile.hash,
        schemaRevision: SCHEMA_REVISION - 1,
        providerId: "fixture.storage",
        initialization: "create",
        phase: "active",
        enabled: true,
        intentId: "upgrade-intent",
      };
      const sync = new AutomaticReplicaSync(
        oldStore,
        new LoopbackReplicaProvider(relay.url, relay.token),
        SCHEMA_REVISION - 1,
        60000
      );
      await sync.start();
      await sync.stop();
      const originalObjects = relay.objects() as { name: string; hash: string; bytes: number }[];
      const originalNames = new Set(originalObjects.map(object => object.name));
      oldStore.close();
      await port.request({ action: "write", sql: "UPDATE home_panel_layout SET sort=sort+7" });
      const upgraded = await page.evaluate(value => window.runReplicationUpgrade(value), {
        registration: registered,
        policies: upgradePolicies,
        relayToken: relay.token,
      });
      expect(errors).toEqual([]);
      expect(upgraded.puts.filter(name => originalNames.has(name))).toEqual([]);
      const histories = upgraded.puts.filter(name => name.includes("/schema-history/"));
      expect(histories).not.toEqual([]);
      expect(new Set(histories).size).toBe(histories.length);
      const historyProvider = new LoopbackReplicaProvider(relay.url, relay.token);
      for (const name of histories) {
        const bytes = await historyProvider.get(name);
        const hash = /\/schema-history\/([a-f0-9]{64})\.json$/.exec(name)?.[1];
        if (!bytes || !hash) throw new Error("published schema history missing");
        decodeReplicaSchemaHistory(bytes, hash, {
          source: registered.sourceId,
          epoch: registered.epoch,
          origin: { schemaRevision: registered.schemaRevision, profile: registered.profileHash },
          target: { schemaRevision: SCHEMA_REVISION, profile: upgraded.profile },
        });
      }
      for (const object of originalObjects)
        expect(
          (relay.objects() as typeof originalObjects).find(current => current.name === object.name)
        ).toEqual(object);
      const audit = new Database(upgradeFile, { readonly: true, fileMustExist: true });
      try {
        expect(audit.prepare("SELECT sort FROM home_panel_layout").pluck().get()).toBe(21);
        expect(
          audit.prepare("SELECT annotation_key FROM pdf_annotations WHERE id=9").pluck().get()
        ).toBe("mobile-upgraded");
        expect(audit.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()).toBe(0);
        expect(audit.prepare("SELECT profile_hash FROM replica_state").pluck().get()).toBe(
          upgraded.profile
        );
        expect(
          audit
            .prepare("SELECT payload FROM replica_events ORDER BY sequence")
            .pluck()
            .all()
            .map(bytes => JSON.parse((bytes as Buffer).toString()).profile)
        ).toEqual([registered.profileHash, upgraded.profile]);
        expect(audit.pragma("integrity_check", { simple: true })).toBe("ok");
        expect(audit.pragma("foreign_key_check")).toEqual([]);
      } finally {
        audit.close();
      }
      writeFileSync(join(directory, "upgrade-summary.json"), JSON.stringify(upgraded, null, 2));
    } finally {
      await browser?.close();
      await server.close();
      await relay.close();
      await port.close();
      if (db.open) db.close();
    }
  },
  480000
);
