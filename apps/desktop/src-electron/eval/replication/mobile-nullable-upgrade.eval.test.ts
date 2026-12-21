// @vitest-environment node
import { expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "vite";
import { chromium } from "@playwright/test";
import { nativeResourcePort, prepareNativeResourceExecutable } from "./native-resource-port";
import type * as Workers from "../../../../mobile/src/services/replica-worker/endpoint";
import type { ReplicaInvoke } from "../../../../mobile/src/services/replica-capture";
import schema from "@tau/db-schema/schema/main-replica.sql?raw";
import revision from "@tau/db-schema/schema/main-version.json";
import {
  compileReplicationProfile,
  encodeReplicaEvent,
  sqlValue,
} from "@tau/db-schema/replication";
import { requireMainReplicationPolicies } from "@tau/db-schema/main-replication";
import { bytesHash } from "@tau/database-replication/transport";
import {
  readReplicationCatalog,
  resolveReplicationCatalog,
  type ReplicationCatalogTable,
} from "@tau/database-replication/catalog";
import { replicaImageScope } from "@tau/database-replication/driver";
import { ReplicaStore } from "@tau/database-replication/store";
import {
  mainReplicaCaptureTables,
  mainReplicaStoreOptions,
} from "@tau/database-replication/main/storage";
import {
  nullableUpgradeStep,
  planNullableUpgrade,
} from "@tau/database-replication/main/nullable-upgrade";
import { rememberMainReplicaProfile } from "@tau/database-replication/main/profile-material";
import {
  runReplicaUpgrade,
  type UpgradeStep,
} from "../../main/modules/database-replication/upgrade";
import { installEventSchema } from "../../main/modules/database-replication/verified-image";
import { assertCurrentMainSchema, ensureMainSchema } from "../../main/modules/main-schema";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { contentReplicaProjection } from "../../main/modules/database-replication/content-projection";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";

// 58 → 59 是已验证的正式迁移。后续评测跟随构建产物，预设仍用于检查跨表数据和事件保全。
const upgradeTest = it.runIf(revision === 59 || !!nullableUpgradeStep);
function requireStep() {
  if (!nullableUpgradeStep) throw new Error("缺少兼容加列计划");
  return nullableUpgradeStep;
}
const identity = { source: "library", actor: "phone", epoch: "batch" };
type Scenario = "regular" | "pending" | "older-registration" | "small-pages" | "external";
async function original(file = ":memory:", scenario: Scenario = "regular") {
  const step = requireStep();
  const anchor = {
    sourceId: identity.source,
    actor: identity.actor,
    epoch: identity.epoch,
    generation: "generation",
    schemaRevision: scenario === "older-registration" ? step.from.revision - 1 : step.from.revision,
    profileHash: step.from.profile,
  };
  const fresh = new ReplicaDriver({}, ":memory:");
  let previousSchema;
  try {
    fresh.db.exec(schema);
    const target = fresh.db
      .prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?")
      .pluck()
      .get(step.table) as string;
    previousSchema = schema.replace(target.slice("CREATE TABLE ".length), () =>
      step.previousSql.slice("CREATE TABLE ".length)
    );
  } finally {
    fresh.close();
  }
  const driver = new ReplicaDriver({}, file);
  const db = driver.db;
  if (scenario === "small-pages") {
    db.exec("PRAGMA journal_mode=DELETE; PRAGMA page_size=512; VACUUM;");
    expect(Number(db.pragma("page_size", { simple: true }))).toBe(512);
  }
  db.exec(previousSchema);
  db.exec(`INSERT INTO library_identity VALUES(1,'library','base',NULL,1);
    INSERT INTO schema_meta VALUES('local_generation','generation',1), ('main_schema_version','${step.from.revision}',1),('main_schema_hash','${step.from.sql}',1),('calendar_records_storage','2',1);
    INSERT INTO pomodoro_presets(id,name,mode,create_time,update_time) VALUES(1,'baseline','countup',1,1);`);
  const policies = requireMainReplicationPolicies(readReplicationCatalog(db));
  const options = mainReplicaStoreOptions(policies, { content: contentReplicaProjection });
  const store = await ReplicaStore.open(
    driver,
    identity,
    policies,
    undefined,
    undefined,
    desktopReplicaCodecs,
    options
  );
  expect(store.profile.hash).toEqual(step.from.profile);
  rememberMainReplicaProfile(db, store.profile);
  store.write(tx =>
    tx.exec(`UPDATE pomodoro_presets SET name='changed' WHERE id=1;
    INSERT INTO pomodoro_presets(id,name,mode,create_time,update_time) VALUES(2,${scenario === "external" ? "printf('%.*c',1048578,'a')" : "'created'"},'countup',2,2),(3,'retired','countup',3,3)`)
  );
  store.write(tx =>
    tx.exec(
      "UPDATE pomodoro_presets SET name='changed' WHERE id=2; DELETE FROM pomodoro_presets WHERE id=3"
    )
  );
  const capture = {
    actor: identity.actor,
    epoch: identity.epoch,
    sourceId: identity.source,
    generation: anchor.generation,
    profileHash: store.profile.hash,
    tables: mainReplicaCaptureTables(policies),
  };
  db.prepare(
    "INSERT INTO replica_capture_state(id,configuration,schema_cookie) SELECT 'main',?,schema_version FROM pragma_schema_version"
  ).run(JSON.stringify(capture));
  const preset = store
    .logicalRows()
    .find(row => row.ref.table === "pomodoro_presets" && row.ref.birth === store.checkpoint().id);
  if (!preset) throw new Error("缺少基线预设");
  const remote = encodeReplicaEvent({
    protocol: 1,
    source: identity.source,
    epoch: identity.epoch,
    profile: step.to.profile,
    actor: "tablet",
    sequence: "1",
    clock: "30",
    id: "tablet#1",
    dependencies: [],
    mutations: [
      {
        kind: "update",
        row: preset.ref,
        fields: { deletion_key: { kind: "values", values: [sqlValue("deleted-remotely")] } },
      },
    ],
  });
  const previous = store.profile;
  store.close({ keepDatabase: true });
  return { driver, policies, options, previous, capture, remote, step, anchor };
}

upgradeTest("局部加列与按原事件完整重放得到相同字段版本，已删除预设仍保留创建来源", async () => {
  const { driver, policies, previous, capture, options, step, anchor } = await original();
  const image = driver.db.serialize();
  const full = new ReplicaDriver({}, image);
  try {
    full.db.exec(`ALTER TABLE ${step.table} ADD COLUMN ${step.column} ${step.type}`);
    const reopen = {
      ...options,
      initialization: "resume" as const,
      previousProfiles: [previous],
      upgradeOnly: true,
    };
    const control = await ReplicaStore.open(
      full,
      identity,
      policies,
      undefined,
      undefined,
      desktopReplicaCodecs,
      reopen
    );
    const plan = await planNullableUpgrade(driver, previous, anchor, capture.tables);
    if (!plan) throw new Error(`未选中 ${step.from.revision} → ${step.to.revision} 的加列路径`);
    for (const row of plan.rows)
      driver.db
        .prepare("UPDATE replica_rows SET materialized=? WHERE id=?")
        .run(Buffer.from(row.payload, "base64"), row.id);
    driver.db.prepare("UPDATE replica_state SET profile_hash=?").run(step.to.profile);
    const migrated = await ReplicaStore.open(
      driver,
      identity,
      policies,
      undefined,
      undefined,
      desktopReplicaCodecs,
      reopen
    );
    expect(migrated.logicalRows()).toEqual(control.logicalRows());
    expect(migrated.frames()).toEqual(control.frames());
  } finally {
    if (driver.db.open) driver.close();
    if (full.db.open) full.close();
  }
});

upgradeTest("旧版回执只接续原样的本机历史，不跨收件、改写或沿用旧尾段", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tau-receipt-"));
  const file = join(directory, "main.db");
  const { driver, previous, step } = await original(file);
  const reader = new ReplicaDriver({ verificationHost: { getPath: () => directory } }, file);
  const db = reader.db;
  try {
    const folder = join(directory, "replica-verification");
    mkdirSync(folder, { recursive: true });
    const day = "2026-01-01";
    const scope = replicaImageScope(identity, previous.hash, step.protocolEpoch, true);
    // v3 的日期、临时目录与尾段属于映像头，旧版没有独立的结算版本。
    const originalScope = JSON.stringify([
      identity.source,
      identity.epoch,
      identity.actor,
      previous.hash,
      step.protocolEpoch,
    ]);
    const saveOriginal = () => {
      const header = JSON.stringify([3, originalScope, day, new Date().getTimezoneOffset(), "[]"]);
      const digest = createHash("sha256")
        .update(header)
        .update(JSON.stringify(["publication-tail", "obsolete"]))
        .update(db.serialize())
        .digest("hex");
      writeFileSync(
        join(folder, createHash("sha256").update(originalScope).digest("hex")),
        JSON.stringify([day, digest, "obsolete"])
      );
    };
    db.exec("INSERT INTO replica_inbox(encoding_id,payload,status) VALUES('peer',X'00','known')");
    saveOriginal();
    expect(reader.verifiedImage?.(scope, day, "read")).toBe(false);
    db.exec("DELETE FROM replica_inbox WHERE encoding_id='peer'");
    expect(reader.verifiedImage?.(scope, day, "read")).toBe(false);
    saveOriginal();
    const evidence: { tail?: string; previousDay?: string } = {};
    expect(reader.verifiedImage?.(scope, "2026-01-02", "read", evidence)).toBe("day-changed");
    expect(evidence.previousDay).toBe(day);
    expect(evidence.tail).toBeUndefined();
    db.exec("UPDATE pomodoro_presets SET name='changed outside' WHERE id=1");
    expect(reader.verifiedImage?.(scope, day, "read")).toBe(false);
  } finally {
    reader.close();
    driver.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

upgradeTest("桌面加列从完整旧映像接续，保留删除行的创建来源及原事件", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tau-columns-"));
  const file = join(directory, "main.db");
  const { driver, policies, previous, options, step, anchor } = await original(file);
  const db = driver.db;
  const controlFile = join(directory, "control.db");
  await db.backup(controlFile);
  const control = new ReplicaDriver({}, controlFile);
  const eventSchema = "CREATE TEMP TABLE old_queue(id INTEGER PRIMARY KEY)";
  try {
    const reader = new ReplicaDriver({ verificationHost: { getPath: () => directory } }, file);
    try {
      installEventSchema(reader.db, eventSchema);
      expect(
        reader.verifiedImage?.(
          replicaImageScope(identity, previous.hash, step.protocolEpoch, true),
          "2026-01-01",
          "save"
        )
      ).toBe(true);
    } finally {
      reader.close();
    }
    const steps: UpgradeStep[] = [];
    let replayed = false;
    const install = (assertSchema: () => void) =>
      runReplicaUpgrade(
        db,
        {
          kind: "upgrade",
          file,
          snapshot: join(directory, "candidate.db"),
          originalProfile: previous.hash,
          registration: {
            ...anchor,
            format: "tau-replica-registration",
            version: 1,
            providerId: "local",
            initialization: "create",
            phase: "active",
            enabled: true,
            intentId: "test",
          },
          verification: { directory, eventSchema },
        },
        {
          check: () => undefined,
          async confirm(step) {
            steps.push(step);
          },
          migrate: ensureMainSchema,
          diagnostic(event) {
            if (event.step === "replay" && event.mode === "full") replayed = true;
          },
          assertSchema,
        }
      );
    if (step.desktop) {
      await expect(
        install(() => {
          throw new Error("中断提交");
        })
      ).rejects.toThrow("中断提交");
      expect(db.prepare("SELECT profile_hash FROM replica_state").pluck().get()).toBe(
        previous.hash
      );
      expect(
        db
          .prepare("SELECT name FROM pragma_table_info(?) WHERE name=?")
          .get(step.table, step.column)
      ).toBeUndefined();
    }
    await install(() => assertCurrentMainSchema(db));
    expect(replayed).toBe(!step.desktop);
    if (step.desktop)
      expect(steps).toContainEqual({
        verified: expect.objectContaining({ scope: "2026-01-01", profile: step.to.profile }),
      });
    control.db.exec(`ALTER TABLE ${step.table} ADD COLUMN ${step.column} ${step.type}`);
    const open = (source: ReplicaDriver) =>
      ReplicaStore.open(source, identity, policies, undefined, undefined, desktopReplicaCodecs, {
        ...options,
        initialization: "resume",
        previousProfiles: [previous],
        upgradeOnly: true,
      });
    const expected = await open(control);
    const actual = await open(driver);
    expect(actual.logicalRows()).toEqual(expected.logicalRows());
    expect(actual.outcomes()).toEqual(expected.outcomes());
    expect(actual.frames()).toEqual(expected.frames());
  } finally {
    if (db.open) driver.close();
    if (control.db.open) control.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

declare global {
  interface Window {
    columnWorkers: typeof Workers;
    columnTransport: ReplicaInvoke;
  }
}

const scenarios: Scenario[] = ["regular", "pending", "older-registration", "small-pages"];
if (nullableUpgradeStep?.table === "pomodoro_presets") scenarios.push("external");
upgradeTest.each(scenarios)(
  "移动端加列保留原事件和离线修改，首轮同步及冷重开与远端一致（%s）",
  async scenario => {
    const pending = scenario === "pending";
    const older = scenario === "older-registration";
    const full = older || scenario === "small-pages" || scenario === "external";
    const root = mkdtempSync(join(tmpdir(), "tau-columns-"));
    const file = join(root, "main.db");
    const log = join(root, "native.log");
    const executable = process.env.TAU_PAGE_FIXTURE ?? prepareNativeResourceExecutable(log);
    const { driver, capture, policies, remote, step, anchor } = await original(file, scenario);
    const originalEvents = driver.db
      .prepare("SELECT id,payload FROM replica_events ORDER BY id")
      .all();
    driver.close();
    const start = (old = false) =>
      nativeResourcePort(root, log, {
        executable,
        test: "database::capture::tests::native_capture_ports",
        environment: {
          TAU_NATIVE_CAPTURE_DB: file,
          TAU_FACT_PAGE_BENCH: "1",
          TAU_NATIVE_UPGRADE_SOURCE: old ? "1" : "0",
        },
        marker: "TAU_NATIVE_CAPTURE_REPLY:",
      });
    let port = start(true);
    const server = await createServer({
      root: resolve("../mobile"),
      configFile: false,
      cacheDir: join(root, "vite"),
      logLevel: "error",
      resolve: { alias: { "@": resolve("../mobile/src") } },
      server: {
        host: "127.0.0.1",
        port: 0,
        watch: null,
        hmr: false,
        fs: { allow: [resolve("../..")] },
      },
      optimizeDeps: {
        entries: [resolve("../mobile/src/services/replica-worker/endpoint.ts")],
        exclude: ["@sqlite.org/sqlite-wasm"],
      },
      plugins: [
        {
          name: "column-upgrade",
          configureServer(vite) {
            vite.middlewares.use("/probe.html", (_, res) => {
              res.setHeader("content-type", "text/html");
              res.end(
                '<script type="module">import * as workers from "/src/services/replica-worker/endpoint.ts";window.columnWorkers=workers</script>'
              );
            });
          },
        },
      ],
    });
    const browser = await chromium.launch({
      headless: true,
      channel: process.env.TAU_BROWSER_CHANNEL ?? "chrome",
    });
    try {
      await server.listen();
      const page = await browser.newPage();
      const trace: { step?: string; mode?: string; reason?: string; decodedEvents?: number }[] = [];
      page.on("console", message => {
        const event = message.text().match(/^\[replica:\w+\] (\{.*\})$/);
        if (event) trace.push(JSON.parse(event[1]));
      });
      let injectWrite = false;
      let omitPatch = false;
      let rejectCommit = false;
      let commits = 0;
      const receipts: string[] = [];
      const reads: number[] = [];
      let fallback = false;
      await page.exposeFunction(
        "columnTransport",
        async (command: string, { payload }: { payload: Record<string, unknown> }) => {
          const actions: Record<string, string> = {
            replica_upgrade: "upgrade",
            replica_snapshot_open: "snapshotOpen",
            replica_snapshot_read: "snapshotRead",
            replica_snapshot_check: "snapshotCheck",
            replica_snapshot_release: "snapshotRelease",
            replica_snapshot_receipt: "snapshotReceipt",
            replica_capture_observe: "observe",
            replica_capture_registration: "registration",
            replica_endpoint: "endpoint",
            replica_changeset_transfer: "bootstrapStream",
            replica_capture_tail: "tail",
            replica_capture_commit: "convert",
          };
          const action = actions[command];
          if (!action) throw new Error(command);
          if (action === "snapshotOpen" && payload.purpose === "upgrade") {
            fallback = true;
            if (!full) throw new Error("FULL_UPGRADE_SELECTED");
          }
          const committing = action === "upgrade" && payload.command === "addColumn";
          if (committing && injectWrite) {
            injectWrite = false;
            await port.request({
              action: "write",
              sql: "UPDATE pomodoro_presets SET name='newer-local' WHERE id=2",
            });
          }
          if (committing) commits++;
          if (committing && omitPatch) {
            const { rows } = payload.plan as { rows: unknown[] };
            if (rows.length) rows.pop();
            else rows.push({ id: "1", payload: "" });
          }
          const response = await port.request<{
            status?: string;
            applied?: boolean;
            bytes?: number;
          }>(
            action === "registration" || action === "observe"
              ? { action, scope: payload, profile: payload.profile }
              : action === "tail"
                ? { action, request: payload }
                : action === "convert"
                  ? { action, ...payload }
                  : { action, payload, rejectCommit: committing && rejectCommit }
          );
          if (action === "snapshotReceipt" && !payload.blocked && !payload.partial)
            receipts.push(String(response.status));
          if (action === "snapshotReceipt" && response.status === "hit")
            reads.push(Number(response.bytes));
          return response;
        }
      );
      const url = server.resolvedUrls?.local[0];
      if (!url) throw new Error("验证服务未启动");
      await page.goto(url + "probe.html");
      const inspect = async () =>
        port.request<{
          required: boolean;
          observation: { capture: typeof capture; catalog: ReplicationCatalogTable[] };
        }>({
          action: "upgrade",
          payload: { command: "observe" },
        });
      const open = async (profileHash: string, frame?: number[]) => {
        const catalog = resolveReplicationCatalog((await inspect()).observation.catalog);
        const profile = await compileReplicationProfile(catalog, policies, async bytes =>
          bytesHash(bytes)
        );
        expect(profile.hash).toEqual(profileHash);
        return page.evaluate(
          async ({ configuration, policies, anchor, frame, profile }) => {
            const worker = await window.columnWorkers.createMobileReplicaWorker(
              { database: "library", configuration },
              { policies, profileAnchor: anchor, profile },
              () => undefined,
              window.columnTransport
            );
            try {
              if (frame) await worker.endpoint.receive(new Uint8Array(frame));
              await worker.endpoint.reconcile();
              await worker.flushPageReceipt("suspend");
            } finally {
              await worker.close();
            }
          },
          { configuration: { ...capture, profileHash }, policies, anchor, frame, profile }
        );
      };
      const upgrade = () =>
        page.evaluate(
          ({ capture, anchor }) =>
            window.columnWorkers.upgradeMobileReplicaWorker(
              { database: "library", configuration: capture },
              anchor,
              () => undefined,
              window.columnTransport
            ),
          { capture, anchor }
        );
      if (scenario === "regular") {
        // 缺可信映像时必须让原路接管，不能给未核验的数据库续签。
        await expect(upgrade()).rejects.toThrow("FULL_UPGRADE_SELECTED");
        expect(fallback).toBe(true);
        expect((await inspect()).observation.capture).toEqual(capture);
        fallback = false;
        commits = 0;
      }
      await open(capture.profileHash);
      expect(receipts).toContain("saved");
      if (pending || older)
        await port.request({
          action: "write",
          sql: "UPDATE pomodoro_presets SET name='offline' WHERE id=2",
        });
      if (pending) {
        // 旧队列刚确认时，新规则的临时触发器还不能读取尚未添加的列。
        injectWrite = true;
        await expect(upgrade()).rejects.toThrow(/REPLICA_CAPTURE_PENDING|REPLICA_UPGRADE_STALE/);
        expect((await inspect()).observation.capture).toEqual(capture);
        commits = 0;
      }
      trace.length = 0;
      if (!full) {
        omitPatch = true;
        await expect(upgrade()).rejects.toThrow(/REPLICA_UPGRADE_INVALID/);
        omitPatch = false;
        rejectCommit = true;
        await expect(upgrade()).rejects.toThrow(/constraint|rollback|commit/i);
        expect(commits).toBe(2);
        expect((await inspect()).observation.capture).toEqual(capture);
        rejectCommit = false;
      }
      await upgrade();
      expect(fallback).toBe(full);
      if (older) expect(commits).toBe(0);
      if (!full) expect(trace.filter(item => item.mode === "full")).toEqual([]);
      const after = await inspect();
      expect(after.required).toBe(false);
      expect(after.observation.capture).toEqual({ ...capture, profileHash: step.to.profile });
      for (const incoming of [Array.from(remote), undefined]) {
        // 同一连接首次同步与提交后直接退出分别验证，后者不能借首轮同步重新签发的回执过关。
        if (!incoming || !pending) {
          await port.close();
          port = start();
        }
        trace.length = 0;
        receipts.length = 0;
        reads.length = 0;
        await open(step.to.profile, incoming);
        if (full) continue;
        expect(receipts).toContain("hit");
        expect(
          trace.some(item => item.reason === "receipt-hit" || item.reason === "receipt-facts")
        ).toBe(true);
        if (incoming && pending) expect(reads[0]).toBeLessThan(statSync(file).size);
        else expect(reads[0]).toBeGreaterThan(0);
        expect(
          trace.filter(
            item => item.mode === "full" || Number(item.decodedEvents) > (incoming ? 1 : 0)
          )
        ).toEqual([]);
      }
      const final = new ReplicaDriver({}, file);
      try {
        expect(final.db.pragma("integrity_check", { simple: true })).toBe("ok");
        expect(final.db.pragma("foreign_key_check")).toEqual([]);
        if (older) {
          // 两笔历史编辑和升级前的离线修改都应可发，不能只留下本地显示值。
          expect(
            final.db.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").pluck().all()
          ).toEqual(["phone#1", "phone#2", "phone#3"]);
          const path = final.db
            .prepare("SELECT value FROM schema_meta WHERE key='replica:profile-path'")
            .pluck()
            .get() as string;
          expect(JSON.parse(path).steps).toEqual([
            { schemaRevision: anchor.schemaRevision, profile: step.from.profile },
            { schemaRevision: step.to.revision, profile: step.to.profile },
          ]);
        }
        expect(
          final.db
            .prepare(
              "SELECT id FROM replica_events WHERE actor='phone' EXCEPT SELECT event_id FROM replica_outbox"
            )
            .all()
        ).toEqual([]);
        expect(
          final.db
            .prepare(
              "SELECT id,payload FROM replica_events WHERE actor='phone' ORDER BY id LIMIT ?"
            )
            .all(originalEvents.length)
        ).toEqual(originalEvents);
        expect(
          final.db.prepare("SELECT name,deletion_key FROM pomodoro_presets ORDER BY id").all()
        ).toEqual([
          { name: "changed", deletion_key: "deleted-remotely" },
          { name: pending ? "newer-local" : older ? "offline" : "changed", deletion_key: null },
        ]);
      } finally {
        final.close();
      }
    } finally {
      await port.close();
      await browser.close();
      await server.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
  180000
);
