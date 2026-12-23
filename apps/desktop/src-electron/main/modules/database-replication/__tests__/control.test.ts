// @vitest-environment node
import { afterAll, afterEach, expect, it, vi } from "vitest";
vi.mock("electron");
import Database from "better-sqlite3";
import log from "electron-log";
import * as Y from "yjs";
import { gunzipSync } from "node:zlib";
import { collectAppLog } from "../../../services/app-feedback";
import { HistoryResourceSets } from "../../content-runtime/history-resources";
import { activationDiagnostics, traceActivation } from "../activation-diagnostics";
import { readdirSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import MAIN_SQL from "@tau/db-schema/schema/main.sql?raw";
import { libraryIdentityReplicationPolicy } from "@tau/db-schema/schema/main/11_content_contracts.replication.ts";
import { acquireDatabaseSyncLock, isDatabaseSyncLocked } from "@tau/db-schema/sync";
import type { TableDefinition, TablePolicy } from "@tau/db-schema/replication";
import {
  ReplicaRegistrations,
  type ReplicaRegistrationPort,
} from "@tau/database-replication/registration";
import { ReplicaActivations } from "@tau/database-replication/main/activation";
import {
  mainReplicaMaterial,
  type MainReplicaControlRequest,
} from "@tau/database-replication/main/registration";
import { ReplicaResourceFiles } from "../resource-files";
import { DesktopReplicaHost } from "../host";
import { ReplicaDriver } from "../driver";
import { requestDesktopReplicaRegistration } from "../registration";
import { TaskAssistantEngine } from "../../task-assistant/engine";
import { readAssistantOrigin } from "../../task-assistant/ownership";
import taskTables from "@tau/db-schema/schema/main/51_task_assistant.replication.ts";
import { createRecoveryCopy } from "../../../services/library-storage/recovery-copy";
import { backupLibrary, readDesktopReplicaControl, setDesktopReplicaControl } from "../control";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import { startLocalReplicaRelay, LoopbackReplicaProvider } from "../local-relay";
import { readReplicaValidation } from "../validation";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { readReplicationCatalog } from "@tau/database-replication/catalog";

const closers: (() => Promise<void>)[] = [];
const evidence =
  process.env.TAU_REPLICA_CONTROL_STRESS === "1"
    ? resolve("../../output/replica-business/desktop-control", randomUUID())
    : undefined;
afterAll(() => {
  if (!evidence) return;
  writeFileSync(
    join(evidence, "summary.json"),
    JSON.stringify({ directory: evidence, fullObjectiveComplete: false }, null, 2)
  );
  console.info(`[replica-control] ${evidence}`);
});
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});
const policies = (catalog: readonly TableDefinition[]): Record<string, TablePolicy> =>
  Object.fromEntries(
    catalog.map(table => [
      table.name,
      table.name === "home_panel_layout"
        ? {}
        : table.name === "library_identity"
          ? libraryIdentityReplicationPolicy
          : { scope: "local" },
    ])
  );

it("完整隔离验证保留全部事实及投影声明，缺项或新增未分类表时拒绝且普通入口不启用", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "tau-replica-full-validation-")));
  const database = new Database(":memory:");
  try {
    database.exec(MAIN_SQL);
    const catalog = readReplicationCatalog(database);
    const audit = auditMainReplicationCatalog(catalog);
    const tables = Object.entries(audit.policies)
      .filter(([, policy]) => (policy.scope ?? "fact") === "fact")
      .map(([name]) => name);
    expect(tables.length).toBeGreaterThan(0);
    const root = join(home, ".editor");
    mkdirSync(root);
    const configuration = {
      database: "data.db",
      profile: "full-library",
      tables,
      source: "source",
      epoch: "epoch",
      actor: "actor",
      join: false,
      url: "http://127.0.0.1:12345",
      token: "fixture",
    };
    const save = (
      value: typeof configuration & {
        resume?: boolean;
        dataScope?: { profile: string; schemaRevision: number };
      }
    ) => writeFileSync(join(root, "replica-validation.json"), JSON.stringify(value));
    save(configuration);
    vi.stubEnv("TAU_HOME_DIR", home);
    vi.stubEnv("TAU_REPLICA_VALIDATION", "");
    expect(readReplicaValidation()).toBeUndefined();
    vi.stubEnv("TAU_REPLICA_VALIDATION", "1");
    const registration = readReplicaValidation()?.registration;
    if (!registration?.policies) throw new Error("full validation registration missing");
    expect(registration.policies(catalog)).toEqual(audit.policies);
    save({ ...configuration, resume: true, join: true });
    expect(() => readReplicaValidation()).toThrow("已经初始化");
    save({ ...configuration, resume: true });
    expect(() => readReplicaValidation()).toThrow("原数据范围");
    save({
      ...configuration,
      resume: true,
      dataScope: { profile: "a".repeat(64), schemaRevision: 1 },
    });
    const verify = readReplicaValidation()?.registration.validateConnection;
    if (!verify) throw new Error("missing resume identity validation");
    expect(() => verify(database)).toThrow("原复制身份不一致");
    expect(() =>
      registration.policies?.([...catalog, { ...catalog[0], name: "undeclared_future_table" }])
    ).toThrow("全部声明与事实范围");
    for (const selected of [tables.slice(1), [...tables, "schema_meta"]]) {
      save({ ...configuration, tables: selected });
      expect(() => readReplicaValidation()?.registration.policies?.(catalog)).toThrow(
        "全部声明与事实范围"
      );
    }
    save({ ...configuration, url: "https://example.test" });
    expect(() => readReplicaValidation()).toThrow("本机服务");
  } finally {
    vi.unstubAllEnvs();
    database.close();
    rmSync(home, { recursive: true });
  }
});

async function fixture(name: string, intercept?: (value: string) => Promise<void>) {
  const location = evidence
    ? join(evidence, name)
    : mkdtempSync(join(tmpdir(), "tau-replica-control-"));
  if (evidence) mkdirSync(location, { recursive: true });
  const directory = realpathSync(location);
  const raw = new Database(join(directory, "data.db"));
  raw.exec(MAIN_SQL);
  ContentIdentityTable.establishBaseline(raw);
  raw.exec("INSERT INTO home_panel_layout VALUES('untouched',0,0,1)");
  if (evidence && name === "offline")
    raw.exec(
      "WITH RECURSIVE n(i) AS(SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1024) INSERT INTO home_panel_layout SELECT 'baseline-'||i,i,0,1 FROM n"
    );
  const host = new DesktopReplicaHost(() => undefined);
  const connection = { databaseName: "data.db", connectionId: "original-connection" };
  const database = await host.open("data.db", raw, connection);
  const values = new Map<string, string>();
  const port: ReplicaRegistrationPort = {
    read: async key => values.get(key),
    async compare(key, expected, value) {
      if (values.get(key) !== expected) return false;
      values.set(key, value);
      await intercept?.(value);
      return true;
    },
  };
  const registrations = new ReplicaRegistrations(port);
  const reports: unknown[] = [];
  const freeze = async (phase: string) => {
    if (!evidence) return;
    await raw.backup(join(directory, `${phase}.db`));
    writeFileSync(
      join(directory, `${phase}-registrations.json`),
      JSON.stringify([...values], null, 2)
    );
  };
  const input = {
    name: "data.db",
    database,
    generation: "original-generation",
    locationId: "current-location",
    connection,
    registrations,
    host,
    resourceDirectory: join(directory, "resources"),
    check: () => undefined,
    assertCurrentSchema: () => undefined,
    provider: async () => {
      throw new Error("provider offline");
    },
    report: (error: unknown) => {
      reports.push(error);
    },
  };
  closers.push(async () => {
    await host.pause("data.db");
    await freeze("final");
    await host.close("data.db");
    if (raw.open) raw.close();
    if (!evidence) rmSync(directory, { recursive: true });
  });
  await freeze("before");
  return { input, raw, values, reports, directory, freeze };
}

it("首次启用需要云端检查点确认，迟到退出不能暂停已成功的资料库", async () => {
  const { input } = await fixture("activation-publish");
  const relay = await startLocalReplicaRelay({ database: ":memory:" });
  closers.unshift(() => relay.close());
  let publish!: () => void, entered!: () => void;
  const waiting = new Promise<void>(resolve => {
    publish = resolve;
  });
  const publishing = new Promise<void>(resolve => {
    entered = resolve;
  });
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  const put = provider.putImmutable.bind(provider);
  provider.putImmutable = async (name, bytes) => {
    if (name.endsWith("checkpoint.json")) {
      entered();
      await waiting;
    }
    return put(name, bytes);
  };
  const jobs = new ReplicaActivations();
  const activationId = randomUUID();
  const run = (enabled: boolean) =>
    jobs.control(
      input.name,
      input.connection.connectionId,
      { enabled, activationId, providerId: "control.bytes" },
      {
        check: input.check,
        read: () => readDesktopReplicaControl(input),
        status: () => input.host.status(input.name),
        set: (request: MainReplicaControlRequest, signal) =>
          setDesktopReplicaControl({
            ...input,
            provider: async () => provider,
            request,
            policies,
            signal,
          }),
      }
    );
  const started = run(true);
  try {
    await publishing;
    expect((await readDesktopReplicaControl(input)).registration?.phase).toBe("active");
    expect(jobs.active(input.name)).toBe(true);
    expect(input.host.status(input.name).checkpointPublished).not.toBe(true);
  } finally {
    publish();
  }
  const completed = await started;
  expect(completed.runtime.checkpointPublished).toBe(true);
  await expect(run(false)).rejects.toThrow("REPLICA_ACTIVATION_CHANGED");
  expect((await readDesktopReplicaControl(input)).registration?.enabled).toBe(true);
});

it("首次准备时确认退出，只有原窗口和本次任务能中止，退出等待准备释放", async () => {
  const { input } = await fixture("activation-cancel");
  const jobs = new ReplicaActivations();
  let release!: () => void, enter!: () => void;
  const waiting = new Promise<void>(resolve => {
    release = resolve;
  });
  const entered = new Promise<void>(resolve => {
    enter = resolve;
  });
  const run = (owner: string, enabled: boolean, activationId = "one") =>
    jobs.control(
      input.name,
      owner,
      { enabled, activationId, providerId: "control.bytes" },
      {
        check: input.check,
        read: () => readDesktopReplicaControl(input),
        status: () => input.host.status(input.name),
        set: async (request, signal) => {
          enter();
          await waiting;
          return setDesktopReplicaControl({ ...input, request, policies, signal });
        },
      }
    );
  const started = run("original", true);
  await entered;
  await expect(run("other", false)).rejects.toThrow("REPLICA_ACTIVATION_CHANGED");
  await expect(run("original", false, "old")).rejects.toThrow("REPLICA_ACTIVATION_CHANGED");
  const stopped = run("original", false);
  expect(jobs.active(input.name)).toBe(true);
  release();
  expect((await stopped).registration).toBeUndefined();
  expect((await started).registration).toBeUndefined();
  expect(isDatabaseSyncLocked(input.database.name)).toBe(false);
  expect(jobs.active(input.name)).toBe(false);
});

it("反馈包保留最先阻塞的历史版本和失败原因，不带正文、原始身份或异常原文", async () => {
  const { raw, directory } = await fixture("activation-log");
  const secret = "private-" + randomUUID();
  const doc = new Y.Doc();
  const meta = doc.getMap("meta");
  meta.set("documentId", "local:" + "a".repeat(64));
  meta.set("baselineId", secret);
  meta.set("version", 2);
  meta.set("epoch", 0);
  const id = JSON.stringify([secret, "base:" + "0".repeat(64)]);
  raw.exec(
    "INSERT INTO contents(id,create_time,update_time,content,count,ref_count)VALUES(40,1,1,'[]',0,1)"
  );
  raw
    .prepare(
      "INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision)VALUES(40,?,4,'[]','revision')"
    )
    .run(secret);
  raw
    .prepare(
      "INSERT INTO content_history_versions(id,document_id,version_key,sequence,checkpoint,metadata,state)VALUES(?,?,?,17,1,?,?)"
    )
    .run(
      id,
      secret,
      "base:" + "0".repeat(64),
      JSON.stringify({ kind: "baseline" }),
      Y.encodeStateAsUpdate(doc)
    );
  doc.destroy();
  const file = join(directory, "session-test.log");
  const warn = vi.spyOn(log, "warn").mockImplementation((tag, message) => {
    if (tag === "[replica:activation]") writeFileSync(file, message);
  });
  try {
    const outer = new Error("REPLICA_BASELINE_NOT_READY: " + secret, {
      cause: new Error("https://example.org/" + secret),
    });
    await expect(
      traceActivation(secret, "enable", async () => {
        const trace = activationDiagnostics();
        trace?.phase("content");
        trace?.content(40);
        try {
          new HistoryResourceSets(raw).prepareVersion(id);
        } catch (error) {
          trace?.blockedContent(error);
        }
        trace?.content(41);
        throw outer;
      })
    ).rejects.toBe(outer);
    const feedback = gunzipSync(await collectAppLog(directory, file)).toString();
    expect(feedback).not.toContain(secret);
    expect(feedback).not.toContain(directory);
    const event = JSON.parse(feedback.slice(feedback.indexOf("{")));
    expect(event.blockers).toContainEqual(
      expect.objectContaining({
        contentId: 40,
        detail: expect.objectContaining({ sequence: 17, checkpoint: true }),
        causes: expect.arrayContaining([expect.objectContaining({ mismatch: "baseline-digest" })]),
      })
    );
  } finally {
    warn.mockRestore();
  }
});

it("首次登记不改变助理执行来源，后台恢复空队列不会使同步基线失效", async () => {
  const { input, raw } = await fixture("assistant-origin");
  const recover = () => {
    const engine = new TaskAssistantEngine(input.database, input.locationId);
    engine.recoverPending();
    engine.prune();
  };
  recover();
  await requestDesktopReplicaRegistration({
    ...input,
    enrollment: { initialization: "create", providerId: "control.bytes" },
    policies: catalog => ({
      ...policies(catalog),
      task_assistant_operation: taskTables.task_assistant_operation.policy,
    }),
  });
  const driver = new ReplicaDriver({}, raw);
  const snapshot = driver.stamp();
  expect(readAssistantOrigin(raw)).toBe(input.locationId);
  recover();
  expect(driver.stamp()).toBe(snapshot);
});

it("普通启用尊重安全备份及整库文件租约，拒绝时原数据与登记均不改写", async () => {
  const f = await fixture("gate");
  writeFileSync(join(f.directory, "backup"), "blocked");
  const original = f.raw.serialize();
  const request = { enabled: true, providerId: "control.bytes" };
  await expect(setDesktopReplicaControl({ ...f.input, request })).rejects.toThrow(
    "REPLICA_BACKUP_FAILED"
  );
  expect(f.raw.serialize().equals(original)).toBe(true);
  expect([...f.values]).toEqual([]);
  expect(isDatabaseSyncLocked(f.raw.name)).toBe(false);
  await f.freeze("refused");
  const release = acquireDatabaseSyncLock(f.raw.name);
  try {
    await expect(setDesktopReplicaControl({ ...f.input, request, policies })).rejects.toThrow(
      "正在同步"
    );
    expect(f.raw.serialize().equals(original)).toBe(true);
    expect([...f.values]).toEqual([]);
  } finally {
    release();
  }
  f.input.database.prepare("INSERT INTO home_panel_layout VALUES('after-refusal',0,0,1)").run();
  expect(
    f.input.database
      .prepare("SELECT panel_id FROM home_panel_layout ORDER BY panel_id")
      .pluck()
      .all()
  ).toEqual(["after-refusal", "untouched"]);
});

it("恢复本机副本只解除副本登记，原库及备份仍保留待发材料", async () => {
  const f = await fixture("recovery");
  await setDesktopReplicaControl({
    ...f.input,
    policies,
    request: { enabled: true, providerId: "control.bytes" },
  });
  await f.input.host.pause(f.input.name);
  f.input.database.exec("INSERT INTO home_panel_layout VALUES('pending',0,0,1)");
  f.raw.exec("UPDATE home_panel_layout SET panel_id='external' WHERE panel_id='untouched'");
  const backup = await backupLibrary(f.raw);
  const destination = realpathSync(mkdtempSync(join(tmpdir(), "tau-copy-")));
  try {
    const filename = join(destination, "copy.db");
    const sourceId = ContentIdentityTable.library(f.raw)?.sourceId;
    await createRecoveryCopy(
      {
        root: f.directory,
        id: "original-generation",
        locationId: "location",
        sourceId,
        layout: "directory",
        name: f.input.name,
        historicalRoots: [],
        modelDirectories: {},
      },
      backup,
      filename,
      f.input.check
    );
    for (const file of [filename, backup, f.raw.name]) {
      const db = new Database(file, { readonly: true });
      try {
        expect(
          db.prepare("SELECT panel_id FROM home_panel_layout ORDER BY panel_id").pluck().all()
        ).toEqual(["external", "pending"]);
        expect(mainReplicaMaterial(db)).toBe(file !== filename);
        if (file !== filename)
          expect(db.prepare("SELECT count(*) FROM replica_outbox").pluck().get()).toBeGreaterThan(
            0
          );
      } finally {
        db.close();
      }
    }
  } finally {
    rmSync(destination, { recursive: true, force: true });
  }
});
it("离线退出备份未发送事件，原连接保留修改，重新启用不沿用旧登记", async () => {
  const f = await fixture("overwrite");
  const input = { ...f.input, policies };
  const enable = () =>
    setDesktopReplicaControl({ ...input, request: { enabled: true, providerId: "control.bytes" } });
  const first = await enable();
  await vi.waitFor(() => expect(input.host.status(input.name).phase).toBe("error"));
  const write = input.database.prepare("INSERT INTO home_panel_layout VALUES(?,0,0,1)");
  write.run("pending");
  // 模拟另一端只传来清单，本机没有任何分片且同步服务离线。
  const original = join(f.directory, "attachment");
  writeFileSync(original, "remote only");
  const files = new ReplicaResourceFiles(
    {
      driver: { db: input.database },
      write: body => input.database.transaction(() => body(input.database))(),
    },
    join(f.directory, "remote")
  );
  const reference = await files.importFile(original);
  const manifest = f.raw
    .prepare("SELECT manifest FROM resource_blobs WHERE 'tau-resource:'||id=?")
    .pluck();
  const expected = manifest.get(reference);
  expect(typeof expected).toBe("string");
  const events = f.raw.prepare("SELECT id FROM replica_events ORDER BY id").all();
  expect(events.length).toBeGreaterThan(0);
  const result = await setDesktopReplicaControl({
    ...input,
    request: { enabled: false, exitToOverwrite: true, intentId: first.registration?.intentId },
  });
  expect(result.registration).toBeUndefined();
  expect(mainReplicaMaterial(f.raw)).toBe(false);
  expect(manifest.get(reference)).toEqual(expected);
  write.run("local");
  expect(
    f.raw.prepare("SELECT panel_id FROM home_panel_layout ORDER BY panel_id").pluck().all()
  ).toEqual(["local", "pending", "untouched"]);
  const directory = join(f.directory, "backup");
  const file = readdirSync(directory).find(name => name.startsWith("before-overwrite-"));
  if (!file) throw new Error("missing backup");
  const backup = new Database(join(directory, file), { readonly: true });
  try {
    expect(backup.prepare("SELECT id FROM replica_events ORDER BY id").all()).toEqual(events);
  } finally {
    backup.close();
  }
  const second = await enable();
  expect(second.registration?.enabled).toBe(true);
  expect(second.registration?.intentId).not.toBe(first.registration?.intentId);
});

it("普通启用在离线时交付原连接，暂停继续捕获，恢复沿原身份自动传输且拒绝旧页面意图", async () => {
  const f = await fixture("offline");
  const relay = await startLocalReplicaRelay({
    database: evidence ? join(f.directory, "relay.db") : ":memory:",
  });
  closers.unshift(() => relay.close());
  let online = false;
  const input = {
    ...f.input,
    policies,
    provider: async () => {
      if (!online) throw new Error("provider offline");
      return new LoopbackReplicaProvider(relay.url, relay.token);
    },
  };
  const statement = input.database.prepare("INSERT INTO home_panel_layout VALUES(?,0,0,1)");
  expect((await readDesktopReplicaControl(input)).registration).toBeUndefined();
  const enabled = await setDesktopReplicaControl({
    ...input,
    request: { enabled: true, providerId: "control.bytes" },
  });
  await vi.waitFor(() => expect(input.host.status(input.name).phase).toBe("error"));
  expect(input.host.attached(input.name, input.database)).toBe(true);
  await f.freeze("enabled");
  statement.run("offline");
  await f.freeze("offline");
  const originalEvents = f.raw.prepare("SELECT id,payload FROM replica_events ORDER BY id").all();
  const saved = await input.registrations.readGeneration(input.generation);
  if (!saved) throw new Error("original registration missing");
  const paused = await setDesktopReplicaControl({
    ...input,
    request: { enabled: false, intentId: enabled.registration?.intentId },
  });
  expect(paused.registration?.enabled).toBe(false);
  expect(paused.runtime.phase).toBe("stopped");
  expect(input.database.open).toBe(true);
  statement.run("while-paused");
  await f.freeze("paused");
  expect(f.raw.prepare("SELECT id,payload FROM replica_events WHERE sequence=1").all()).toEqual(
    originalEvents
  );
  expect(input.database.prepare("SELECT count(*) FROM replica_outbox").pluck().get()).toBe(2);
  await expect(
    setDesktopReplicaControl({
      ...input,
      request: {
        enabled: true,
        providerId: "control.bytes",
        intentId: enabled.registration?.intentId,
      },
    })
  ).rejects.toThrow("REPLICA_REGISTRATION_CONFLICT");
  online = true;
  await setDesktopReplicaControl({
    ...input,
    request: {
      enabled: true,
      providerId: "control.bytes",
      intentId: paused.registration?.intentId,
    },
  });
  await vi.waitFor(() => expect(input.host.status(input.name).phase).toBe("idle"));
  const snapshot = new Database(join(f.directory, "backup", "before-incremental-sync.db"), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    expect(snapshot.prepare("SELECT panel_id FROM home_panel_layout").pluck().all()).toEqual([
      "untouched",
    ]);
  } finally {
    snapshot.close();
  }
  const resumed = await input.registrations.readGeneration(input.generation);
  expect(resumed?.actor).toBe(saved.actor);
  expect(resumed?.epoch).toBe(saved.epoch);
  if (!resumed) throw new Error("resumed registration missing");
  const maintenance = {
    enabled: true,
    providerId: resumed.providerId,
    intentId: resumed.intentId,
    collection: { action: "dry-run" as const },
  };
  // 整理不能顺带启用、切换服务或复用旧页面意图。
  for (const request of [
    { ...maintenance, enabled: false },
    { ...maintenance, providerId: "another-provider" },
    { ...maintenance, intentId: enabled.registration?.intentId },
    { ...maintenance, retireActor: "another-actor" },
    { ...maintenance, localReadOnlyPlugins: [] },
    { ...maintenance, collection: { action: "execute" as const, id: "../foreign" } },
  ])
    await expect(setDesktopReplicaControl({ ...input, request })).rejects.toThrow(
      "REPLICA_REGISTRATION_CONFLICT"
    );
  await expect(
    setDesktopReplicaControl({
      ...input,
      request: {
        ...maintenance,
        collection: { action: "execute", id: "f".repeat(64) },
      },
    })
  ).rejects.toThrow("REPLICA_RESOURCE_GC");
  expect(await input.registrations.readGeneration(input.generation)).toEqual(resumed);
  expect(f.raw.prepare("SELECT id,payload FROM replica_events WHERE sequence=1").all()).toEqual(
    originalEvents
  );
  const target = new Database(":memory:");
  target.exec(MAIN_SQL);
  if (evidence) await target.backup(join(f.directory, "receiver-before.db"));
  const right = new DesktopReplicaHost(() => undefined);
  closers.push(async () => {
    await right.close("paired.db");
    if (target.open) target.close();
  });
  right.register("paired.db", {
    configuration: { source: saved.sourceId, epoch: saved.epoch, actor: "receiver" },
    schemaRevision: saved.schemaRevision,
    join: true,
    policies,
    provider: async () => new LoopbackReplicaProvider(relay.url, relay.token),
  });
  const received = await right.open("paired.db", target, {
    databaseName: "paired.db",
    connectionId: "receiver",
  });
  await right.start("paired.db");
  expect(
    received
      .prepare(
        "SELECT panel_id FROM home_panel_layout WHERE panel_id NOT GLOB 'baseline-*' ORDER BY panel_id"
      )
      .pluck()
      .all()
  ).toEqual(["offline", "untouched", "while-paused"]);
  expect(f.raw.prepare("SELECT id,payload FROM replica_events WHERE sequence=1").all()).toEqual(
    originalEvents
  );
  if (evidence) await target.backup(join(f.directory, "receiver.db"));
});

it("启用确认迟到时暂停先保存意图，已提交基线在同一连接恢复离线捕获而不重启网络", async () => {
  let reached!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => {
    reached = resolve;
  });
  const waiting = new Promise<void>(resolve => {
    release = resolve;
  });
  let held = false;
  const f = await fixture("confirmation", async value => {
    if (!held && JSON.parse(value).phase === "active") {
      held = true;
      reached();
      await waiting;
    }
  });
  closers.push(async () => release());
  const input = { ...f.input, policies };
  const opening = setDesktopReplicaControl({
    ...input,
    request: { enabled: true, providerId: "control.bytes" },
  });
  const rejected = expect(opening).rejects.toMatchObject({ name: "AbortError" });
  await entered;
  await f.freeze("during-enable");
  const baseline = f.raw.prepare("SELECT * FROM replica_state").all();
  const current = await readDesktopReplicaControl(input);
  const pause = setDesktopReplicaControl({
    ...input,
    request: { enabled: false, intentId: current.registration?.intentId },
  });
  await vi.waitFor(async () =>
    expect((await input.registrations.readGeneration(input.generation))?.enabled).toBe(false)
  );
  release();
  const [, stopped] = await Promise.all([rejected, pause]);
  expect(stopped.registration?.enabled).toBe(false);
  expect(stopped.runtime.phase).toBe("stopped");
  expect(f.raw.prepare("SELECT * FROM replica_state").all()).toEqual(baseline);
  expect(input.database.open).toBe(true);
  input.database.prepare("INSERT INTO home_panel_layout VALUES('paused-input',0,0,1)").run();
  await f.freeze("paused");
  expect(input.database.prepare("SELECT count(*) FROM replica_outbox").pluck().get()).toBe(1);
  expect(f.reports).toEqual([]);
});

it("暂停排空迟到提供方，旧启动不能在暂停之后重新打开网络", async () => {
  const f = await fixture("late-provider");
  const relay = await startLocalReplicaRelay({
    database: evidence ? join(f.directory, "relay.db") : ":memory:",
  });
  closers.unshift(() => relay.close());
  let entered!: () => void, release!: () => void;
  const reached = new Promise<void>(resolve => {
    entered = resolve;
  });
  const waiting = new Promise<void>(resolve => {
    release = resolve;
  });
  closers.push(async () => release());
  let opened = 0,
    closed = 0,
    calls = 0;
  const input = {
    ...f.input,
    policies,
    provider: async () => {
      opened++;
      const provider = new LoopbackReplicaProvider(relay.url, relay.token);
      if (opened === 1) {
        entered();
        await waiting;
      }
      return {
        get: async (name: string) => {
          calls++;
          return provider.get(name);
        },
        list: async (prefix: string, after?: string) => {
          calls++;
          return provider.list(prefix, after);
        },
        putImmutable: async (name: string, bytes: Uint8Array) => {
          calls++;
          return provider.putImmutable(name, bytes);
        },
        close: async () => {
          closed++;
        },
      };
    },
  };
  const enabled = await setDesktopReplicaControl({
    ...input,
    request: { enabled: true, providerId: "control.bytes" },
  });
  await reached;
  await f.freeze("before-pause");
  let paused = false;
  const pausing = setDesktopReplicaControl({
    ...input,
    request: { enabled: false, intentId: enabled.registration?.intentId },
  }).then(result => {
    paused = true;
    return result;
  });
  await vi.waitFor(async () =>
    expect((await input.registrations.readGeneration(input.generation))?.enabled).toBe(false)
  );
  expect(paused).toBe(false);
  release();
  const stopped = await pausing;
  expect(stopped.runtime.phase).toBe("stopped");
  expect(calls).toBe(0);
  expect(closed).toBe(1);
  input.database.prepare("INSERT INTO home_panel_layout VALUES('after-pause',0,0,1)").run();
  await f.freeze("paused");
  await setDesktopReplicaControl({
    ...input,
    request: {
      enabled: true,
      providerId: "control.bytes",
      intentId: stopped.registration?.intentId,
    },
  });
  await vi.waitFor(() => expect(input.host.status(input.name).phase).toBe("idle"));
  expect(calls).toBeGreaterThan(0);
});
