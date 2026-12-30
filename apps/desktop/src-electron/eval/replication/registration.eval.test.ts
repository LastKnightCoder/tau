// @vitest-environment node
import { readDocumentState } from "@tau/collaboration";
import { prepareDriverReplicaJoin } from "@tau/database-replication/bootstrap-driver";
import { quoteIdentifier, readReplicationCatalog } from "@tau/database-replication/catalog";
import { readReplicaJoinCheckpoint } from "@tau/database-replication/checkpoint-transfer";
import { mainReplicaBootstrapPreparation } from "@tau/database-replication/main/preparation";
import {
  describeMainReplicaSchemaHistory,
  initializeMainReplicaProfileHistory,
  recoverMainReplicaProfile,
  rememberMainReplicaProfile,
} from "@tau/database-replication/main/profile-material";
import { contentReplicaProjection } from "../../main/modules/database-replication/content-projection";
import {
  mainReplicaCaptureTables,
  mainReplicaStoreOptions,
} from "@tau/database-replication/main/storage";
import { ReplicaIdentities } from "@tau/database-replication/reference-storage";
import { ReplicaStore } from "@tau/database-replication/store";
import { ReplicaRollupMaintenance } from "@tau/database-replication/rollup-maintenance";
import { ReplicaProviderSession } from "@tau/database-replication/provider-session";
import {
  desktopRollupPageKey,
  desktopRollupProofs,
} from "../../main/modules/database-replication/registration-storage";
import { desktopRollupReader } from "../../main/modules/database-replication/rollup-reader";
import { buildIncrementalReader } from "./fixture";
import { openDesktopReplicaRollupSnapshot } from "../../main/modules/database-replication/rollup-snapshot";
import { AutomaticReplicaSync, bytesHash } from "@tau/database-replication/transport";
import {
  replicaRollupObjectRoot,
  type ReplicaRollupManifest,
} from "@tau/database-replication/rollup-transfer";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import {
  canonicalJson,
  canonicalReplicationTable,
  compileReplicationProfile,
  createUnavailableResource,
  decodeReplicaEvent,
  replicaMetadataPolicies,
  sqlValue,
  type TableDefinition,
  type TablePolicy,
} from "@tau/db-schema/replication";
import { assertFileName, CHUNK_BYTES, rootPayload } from "@tau/db-schema/sync-protocol";
import agentSchema from "@tau/db-schema/schema/content-agent.sql?raw";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import MAIN_SQL from "@tau/db-schema/schema/main.sql?raw";
import { libraryIdentityReplicationPolicy } from "@tau/db-schema/schema/main/11_content_contracts.replication.ts";
import { chatSessionOwnerTables } from "@tau/db-schema/schema/main/20_content.replication.ts";
import Database from "better-sqlite3";
import { spawn, spawnSync } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import {
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { CollaborationAssetService } from "../../main/modules/collaboration/asset-service";
import { CollaborationLocalStore } from "../../main/modules/collaboration/local-store";
import { createLocalContentRuntime } from "../../main/modules/content-runtime/composition";
import { createReplicaChangesetFile } from "../../main/modules/database-replication/changeset-file";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { desktopMainReplicaStoreOptions } from "../../main/modules/database-replication/main-storage";
import { ReplicaResourceFiles } from "../../main/modules/database-replication/resource-files";
import CardTable from "../../main/modules/tables/card";
vi.mock("electron", async () => ({
  ...(await import("../../../__mocks__/electron")),
  net: {
    fetch: (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (!sourceHost.download) throw new Error("此验收未开放外部资源读取");
      return sourceHost.download(input, init);
    },
  },
}));
vi.mock("../../main/modules/whiteboard-documents", () => ({
  default: {
    forLibrary: async (name: string) =>
      sourceHost.whiteboards.get(name) ?? {
        prepareResources: async () => {
          throw new Error("full registration fixture has no whiteboard documents");
        },
      },
  },
}));
vi.mock("../../main/modules/pi-session-host", async () => {
  const { installSessionProjection } =
    await import("../../main/modules/database-replication/session-projection");
  const { PiSessionAccess } = await import("../../main/modules/pi-session-access");
  const access = new PiSessionAccess();
  return {
    default: {
      receiveSessionFile: async (...args: Parameters<typeof installSessionProjection>) =>
        installSessionProjection(...args),
      prepareFileRemoval: async (files: string[]) => access.acquire(files),
    },
  };
});
const sourceHost = vi.hoisted(() => ({
  databases: new Map<string, import("better-sqlite3").Database>(),
  runtimes: new Map<string, import("../../main/modules/content-runtime").ContentSessionRuntime>(),
  contexts: new Map<string, import("@tau/shared/resource-path").LibraryResourceContext>(),
  download: undefined as typeof fetch | undefined,
  whiteboards: new Map<
    string,
    Pick<
      import("../../main/modules/whiteboard-documents").WhiteboardDocumentsModule,
      "prepareResources"
    >
  >(),
}));
vi.mock("../../main/modules/content-runtime/composition", async importOriginal => {
  const original =
    await importOriginal<typeof import("../../main/modules/content-runtime/composition")>();
  return {
    ...original,
    getLocalContentRuntime(name: string) {
      const runtime = sourceHost.runtimes.get(name);
      if (!runtime) throw new Error("fixture local content runtime missing");
      return runtime;
    },
  };
});
vi.mock("../../main/modules/database", () => ({
  default: {
    databases: sourceHost.databases,
    getDatabase: (name: string) => sourceHost.databases.get(name),
    replicaIncludes: (name: string, table: string) => {
      const database = sourceHost.databases.get(name);
      return database && replicaDatabaseProfile(database)?.tables.some(fact => fact.name === table);
    },
    replicaResourceContext: (name: string) => {
      const context = sourceHost.contexts.get(name);
      if (context) return context;
      const db = sourceHost.databases.get(name);
      if (!db) throw new Error("fixture source database missing");
      return { directory: dirname(db.name), home: dirname(dirname(db.name)), locationId: db.name };
    },
    importReplicaResource: (name: string, path: string, check: () => void) => {
      const db = sourceHost.databases.get(name);
      if (!db) throw new Error("fixture source database missing");
      const context = sourceHost.contexts.get(name);
      if (context) {
        const within = relative(context.directory, path);
        if (within === ".." || within.startsWith("../") || isAbsolute(within))
          throw new Error("资源未纳入一致性隔离副本，拒绝读取原件");
      }
      return new ReplicaResourceFiles(
        { driver: { db }, write: body => db.transaction(() => body(db))() },
        join(dirname(db.name), "resources")
      ).importFile(path, check);
    },
    resolveReplicaResource: (name: string, reference: string, check: () => void) => {
      const db = sourceHost.databases.get(name);
      if (!db) throw new Error("fixture source database missing");
      return new ReplicaResourceFiles(
        { driver: { db }, write: body => db.transaction(() => body(db))() },
        join(dirname(db.name), "resources")
      ).resolve(reference, check);
    },
  },
}));

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { chromium } from "@playwright/test";
import { readSessionLog, type SessionLogRecord } from "@tau/collaboration/replication";
import {
  resolveReplicationCatalog,
  type ReplicationCatalogTable,
} from "@tau/database-replication/catalog";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import { confirmPluginStorageReadOnly } from "@tau/database-replication/main/plugin-storage-values";
import {
  inspectMainReplicaRegistration,
  inspectMainReplicaRegistrationObservation,
  mainReplicaLibraryRequest,
  type MainReplicaRegistrationObservation,
} from "@tau/database-replication/main/registration";
import { projectSessionLog } from "@tau/database-replication/main/session-log";
import { RecoveryRowStore } from "@tau/database-replication/recovery-rows";
import {
  readReplicaPairing,
  replicaGenerationKey,
  replicaPairing,
  replicaRegistrationKey,
  ReplicaRegistrations,
} from "@tau/database-replication/registration";
import {
  auditMainReplicationCatalog,
  MainReplicationNotReady,
} from "@tau/db-schema/main-replication";
import { resourceReferenceId } from "@tau/db-schema/replication";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { createServer } from "vite";
import type { ContentExecutionEnvelope } from "../../../shared/content-execution";
import type { DatabaseReplicaNotice } from "../../../shared/database-reads";
import { replicaFilePreparation } from "../../main/modules/content-runtime/file-source-input";
import { HistoryResourceSets } from "../../main/modules/content-runtime/history-resources";
import { captureLibraryHistory } from "../../main/modules/content-runtime/library-history";
import { prepareLibraryResourceReference } from "../../main/modules/content-runtime/resource-reference";
import { noteValidationPolicies } from "../../main/modules/database-replication/content-validation";
import { DesktopReplicaHost } from "../../main/modules/database-replication/host";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";
import {
  replicaDatabaseConnection,
  replicaDatabaseProfile,
} from "../../main/modules/database-replication/managed";
import {
  captureMediaSessionLogs,
  prepareLegacyMediaSessionLogs,
  prepareLegacyPdfSources,
} from "../../main/modules/database-replication/prepare-pdf-sources";
import {
  requestDesktopReplicaRegistration,
  restoreDesktopReplicaRegistration,
} from "../../main/modules/database-replication/registration";
import {
  assertCurrentMainSchema,
  ensureMainSchema,
  initializeReplicaMainSchema,
} from "../../main/modules/main-schema";
import pdfIndexDBManager from "../../main/modules/pdf-index-db";
import { adoptPiSessionCatalog } from "../../main/modules/pi-session-adoption";
import { resolveSessionFile } from "../../main/modules/pi-session-paths";
import FlashcardTable from "../../main/modules/tables/flashcard";
import PdfTable from "../../main/modules/tables/pdf";
import PluginEntityTable from "../../main/modules/tables/plugin-entity";
import TodoGroupTable from "../../main/modules/tables/todo-group";
import TodoItemTable from "../../main/modules/tables/todo-item";
import { prepareWhiteboardResources } from "../../main/modules/whiteboard-documents/resources";
import { prepareLegacyEbookAnnotations } from "../../main/modules/content-runtime/annotation-input";
import { contentExecutor } from "../../main/services/content-execution";
import { LocalSecrets } from "../../main/services/local-secrets";
import { getContentPluginArtifacts } from "../../main/services/plugin-content-artifacts";
import { prepareFlashcardQuestion } from "./flashcard-fixture";
import { nativeResourcePort } from "./native-resource-port";
import { establishBodyCheckpoint, ordinary } from "./table-reference-fixture";

const stores: LocalSecrets[] = [],
  directories: string[] = [];
const hosts: { host: DesktopReplicaHost; name: string }[] = [];
const relays: Awaited<ReturnType<typeof startLocalReplicaRelay>>[] = [];
const recoveryCleanups: (() => void)[] = [];
afterEach(async () => {
  sourceHost.databases.clear();
  sourceHost.runtimes.clear();
  sourceHost.contexts.clear();
  sourceHost.download = undefined;
  sourceHost.whiteboards.clear();
  for (const { host, name } of hosts.splice(0)) await host.close(name);
  for (const close of recoveryCleanups.splice(0)) close();
  for (const relay of relays.splice(0)) await relay.close();
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
const workspace = "@tau/replica",
  owner = "host";
const library = {
  sourceId: "library",
  generation: "local-library",
  profileHash: "a".repeat(64),
  schemaRevision: SCHEMA_REVISION,
  hasReplicaMaterial: false,
};
const request = { providerId: "test.storage", initialization: "create" as const };
function fixture(persistent?: string) {
  const directory = persistent ?? mkdtempSync(join(tmpdir(), "tau-registration-")),
    file = join(directory, "local.sqlite"),
    keyFile = join(directory, "fixture-key.bin"),
    key = persistent && existsSync(keyFile) ? readFileSync(keyFile) : randomBytes(32);
  if (key.length !== 32) throw new Error("原验收密钥材料损坏，原登记保留");
  if (persistent) {
    mkdirSync(directory, { recursive: true });
    if (!existsSync(keyFile)) writeFileSync(keyFile, key, { mode: 0o600, flag: "wx" });
  } else directories.push(directory);
  let unavailable = false;
  const cipher = () => {
    if (unavailable) throw new Error("fixture system key unavailable");
    return {
      encrypt(value: string) {
        const iv = randomBytes(12),
          cipher = createCipheriv("aes-256-gcm", key, iv);
        const bytes = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
        return Buffer.concat([iv, cipher.getAuthTag(), bytes]);
      },
      decrypt(value: Buffer) {
        const cipher = createDecipheriv("aes-256-gcm", key, value.subarray(0, 12));
        cipher.setAuthTag(value.subarray(12, 28));
        return Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]).toString("utf8");
      },
    };
  };
  const open = () => {
    let db!: Database.Database;
    const store = new LocalSecrets(() => {
      db = new Database(file);
      db.pragma("foreign_keys=ON");
      return db;
    }, cipher);
    stores.push(store);
    const registrations = new ReplicaRegistrations({
      read: async key => store.get(workspace, owner, key),
      compare: async (key, expected, value) =>
        store.compare(workspace, owner, key, expected, value),
    });
    return { store, registrations, database: () => db };
  };
  return {
    directory,
    open,
    unavailable: (value: boolean) => {
      unavailable = value;
    },
  };
}

it("本机重启复用已核验历史，目标、构建或凭据变化后重新核验", async ({ onTestFinished }) => {
  const f = fixture();
  const reader = await buildIncrementalReader();
  onTestFinished(() => rmSync(reader.directory, { recursive: true, force: true }));
  const file = join(f.directory, "rollup.sqlite");
  const configuration = { source: "persistent-proof", epoch: "epoch", actor: "writer" };
  const objects = new Map<string, Uint8Array>();
  const downloads = new Set<string>();
  const verified = new Set<string>();
  const batches: (readonly { name: string; nonce: string }[])[] = [];
  const policies = { entries: {} };
  const options = { protocolEpoch: 1, compatibleReadEpochs: [] };
  const run = async (build: string, targetIdentity: string, checkPrune = false) => {
    const local = f.open();
    const driver = new ReplicaDriver({}, file);
    driver.db.exec(
      "CREATE TABLE IF NOT EXISTS entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT)"
    );
    const source = await ReplicaStore.open(
      driver,
      configuration,
      policies,
      undefined,
      undefined,
      {},
      options
    );
    const previousId = source.rollupReceipt()?.id;
    let blockedPrune = false;
    const deleted: string[] = [];
    async function proveObject(name: string, nonce: string) {
      const bytes = objects.get(name);
      if (!bytes) return null;
      verified.add(name);
      return createHash("sha256")
        .update(`tau-object-v1\n${nonce}\n${name}\n`)
        .update(bytes)
        .digest("hex");
    }
    const provider = new ReplicaProviderSession(async () => ({
      targetIdentity,
      ...(checkPrune && {
        async deleteObjects(names: readonly string[]) {
          deleted.push(...names);
          for (const name of names) objects.delete(name);
          return { deleted: names };
        },
      }),
      proveObject,
      async proveObjects(challenges: readonly { name: string; nonce: string }[]) {
        batches.push(challenges);
        return Promise.all(challenges.map(({ name, nonce }) => proveObject(name, nonce)));
      },
      async get(name: string) {
        // 同一轮接纳后立即裁剪，即使挑战仍能通过也必须确认云端能读回原件。
        if (
          checkPrune &&
          name.includes("/rollups/parts/") &&
          source.rollupReceipt()?.id !== previousId
        ) {
          blockedPrune = true;
          return objects.get(name)?.slice(1);
        }
        if (objects.has(name)) downloads.add(name);
        return objects.get(name)?.slice();
      },
      async putImmutable(name: string, bytes: Uint8Array) {
        objects.set(name, bytes.slice());
      },
      async list(prefix: string) {
        return { names: [...objects.keys()].filter(name => name.startsWith(prefix)).sort() };
      },
    }));
    const maintenance = new ReplicaRollupMaintenance(
      source,
      provider,
      1,
      policies,
      options,
      check => openDesktopReplicaRollupSnapshot(source, policies, options, check, reader.backup),
      { events: 1, bytes: 1024, intervalMs: 0 },
      desktopRollupProofs(library.generation, configuration, build, local.store),
      target => {
        const key = desktopRollupPageKey(library.generation, configuration, target, local.store);
        return key && desktopRollupReader(provider, target, join(f.directory, "pages"), key);
      }
    );
    const sync = new AutomaticReplicaSync(
      source,
      provider,
      1,
      600000,
      undefined,
      undefined,
      undefined,
      context => maintenance.run(context)
    );
    try {
      source.write(db => db.exec("INSERT INTO entries(title) VALUES('append')"));
      await sync.start();
      await sync.flush();
      expect(sync.status.phase).toBe("idle");
      const history = source.diagnostics
        .snapshot()
        .recent.find(event => event.step === "rollup-history");
      if (!history) throw new Error("本轮归档没有通过核验并接纳");
      if (checkPrune) {
        expect(blockedPrune).toBe(true);
        expect(deleted).toEqual([]);
      }
      return history;
    } finally {
      await sync.stop();
      await provider.close();
      source.close();
      local.store.close();
    }
  };
  expect(await run("first", "cloud")).toMatchObject({ mode: "full", count: 1 });
  const previous = new Set(objects.keys());
  downloads.clear();
  verified.clear();
  batches.length = 0;
  const restarted = await run("first", "cloud");
  expect(restarted).toMatchObject({ mode: "append", count: 1, reusedEvents: 1 });
  expect(restarted.reusedPages).toBeGreaterThan(0);
  expect(restarted.restoredPages).toBeGreaterThan(0);
  const reused = [...verified].filter(name => previous.has(name));
  expect(reused.length).toBeGreaterThan(0);
  expect(reused.filter(name => downloads.has(name))).toEqual([]);
  expect(restarted.verifiedLocalBytes).toBeGreaterThan(0);
  const challenged = batches.flat();
  // 隔离恢复和接纳分别核验同一页，不能共享响应。
  expect(new Set(challenged.map(item => item.name)).size).toBeLessThan(challenged.length);
  expect(new Set(challenged.map(item => item.nonce)).size).toBe(challenged.length);
  expect(await run("upgrade", "cloud")).toMatchObject({ mode: "full", count: 3, reusedPages: 0 });
  expect(await run("upgrade", "cloud")).toMatchObject({ mode: "append", reusedEvents: 3 });
  expect(await run("upgrade", "other")).toMatchObject({ mode: "full", count: 5 });
  f.unavailable(true);
  expect(await run("upgrade", "other")).toMatchObject({
    mode: "full",
    count: 6,
    verifiedLocalBytes: 0,
  });
  f.unavailable(false);
  expect(await run("upgrade", "other")).toMatchObject({ mode: "full", count: 7 });
  expect(await run("upgrade", "other")).toMatchObject({ mode: "append", reusedEvents: 7 });
  await run("upgrade", "other", true);
});

it.each([
  "并发提交",
  "重放旧响应",
  "丢失原件",
  "移走本机缓存",
  "anchor",
  "profiles",
  "frames",
  "origins",
  "metadata",
] as const)("清单发布后遇到%s时只在远端证明和主库仍匹配时复用结果", async fault => {
  const f = fixture();
  const driver = new ReplicaDriver();
  driver.db.exec(
    "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT);CREATE TABLE drafts(id INTEGER PRIMARY KEY,title TEXT)"
  );
  const policies = { entries: {}, drafts: { scope: "local" as const } };
  const options = { protocolEpoch: 1, compatibleReadEpochs: [] };
  const store = await ReplicaStore.open(
    driver,
    { source: "handoff", epoch: "epoch", actor: "writer" },
    policies,
    undefined,
    undefined,
    {},
    options
  );
  const objects = new Map<string, Uint8Array>(),
    before = new Map<string, string>(),
    deleted: string[] = [];
  let page = "",
    manifestId = "",
    interrupted = false,
    returnedToDownload = false;
  const provider = {
    targetIdentity: "cloud",
    async get(name: string) {
      if (interrupted && name === page) returnedToDownload = true;
      return objects.get(name)?.slice();
    },
    async putImmutable(name: string, bytes: Uint8Array) {
      objects.set(name, Uint8Array.from(bytes));
      if (name.includes("/rollups/manifests/")) {
        const manifest = JSON.parse(new TextDecoder().decode(bytes)) as ReplicaRollupManifest;
        manifestId = bytesHash(bytes);
        const kind = manifest.parts.some(part => part.kind === fault) ? fault : "current";
        const part = manifest.parts.find(p => p.kind === kind);
        if (!part) throw new Error("缺少已核验的状态页");
        page = replicaRollupObjectRoot(manifest) + "parts/" + part.hash + ".bin";
      }
    },
    async list(prefix: string) {
      return { names: [...objects.keys()].filter(name => name.startsWith(prefix)).sort() };
    },
    async deleteObjects(names: readonly string[]) {
      for (const name of names) objects.delete(name);
      deleted.push(...names);
      return { deleted: names };
    },
    async proveObjects(challenges: readonly { name: string; nonce: string }[]) {
      return challenges.map(({ name, nonce }) => {
        if (name === page && !interrupted) {
          interrupted = true;
          if (fault === "并发提交")
            store.write(db => db.exec("INSERT INTO drafts(title) VALUES('kept')"));
          else if (fault === "移走本机缓存")
            renameSync(join(f.directory, "pages"), join(f.directory, "detached"));
          else if (fault !== "重放旧响应") objects.delete(name);
          else {
            const original = objects.get(name);
            if (!original || !before.has(name)) throw new Error("缺少发布前的挑战结果");
            original[0] ^= 1;
            return before.get(name) ?? null;
          }
        }
        const data = objects.get(name);
        if (!data) return null;
        const proof = createHash("sha256")
          .update(`tau-object-v1\n${nonce}\n${name}\n`)
          .update(data)
          .digest("hex");
        if (!page) before.set(name, proof);
        return proof;
      });
    },
  };
  const maintenance = new ReplicaRollupMaintenance(
    store,
    provider,
    1,
    policies,
    options,
    check => openDesktopReplicaRollupSnapshot(store, policies, options, check),
    { events: 1, bytes: 1024, intervalMs: 0 },
    undefined,
    target => desktopRollupReader(provider, target, join(f.directory, "pages"), randomBytes(32))
  );
  const sync = new AutomaticReplicaSync(store, provider, 1, 600000);
  try {
    store.write(db => db.exec("INSERT INTO entries(title) VALUES('original')"));
    await sync.start();
    await sync.maintain(context => maintenance.run(context));
    expect(interrupted).toBe(true);
    const history = store.diagnostics
      .snapshot()
      .recent.find(event => event.step === "rollup-history");
    if (fault === "移走本机缓存") {
      expect(returnedToDownload).toBe(false);
      expect(history?.restoredPages).toBeGreaterThan(0);
      expect(store.rollupReceipt({ requireFrameIndex: true })?.id).toMatch(/^[a-f0-9]{64}$/);
    } else if (fault === "并发提交") {
      expect(driver.db.prepare("SELECT title FROM drafts").all()).toEqual([{ title: "kept" }]);
      expect(history).toMatchObject({ restoredPages: 0 });
      expect(store.rollupReceipt({ requireFrameIndex: true })?.id).toMatch(/^[a-f0-9]{64}$/);
    } else {
      expect(returnedToDownload).toBe(true);
      expect(store.rollupReceipt()).toBeUndefined();
      const coverage = () =>
        store.rollupReceipt({ requireFrameIndex: true, coverageTarget: provider.targetIdentity });
      if (fault !== "frames") {
        // 原包页仍可核对时，轻量确认只证明事件覆盖，不能代替独立恢复核验。
        await sync.flush();
        expect(coverage()?.id).toBe(manifestId);
        expect(store.rollupReceipt()).toBeUndefined();
        expect(deleted).toEqual([]);
        await sync.stop();
        const index = [...objects.keys()].find(name =>
          name.endsWith("/frame-index/" + manifestId + ".bin")
        );
        if (!index) throw new Error("缺少本次归档的原包索引");
        objects.delete(index);
        // 重绑目标不能借用旧目标的覆盖回执。
        provider.targetIdentity = "rebound";
        expect(coverage()).toBeUndefined();
        await sync.start({ foreground: false });
      }
      // 缺少索引或无法复用原包页时必须核验远端原件。
      await expect(sync.flush()).rejects.toThrow("REPLICA_ROLLUP_INVALID");
      expect(store.rollupReceipt()).toBeUndefined();
      expect(coverage()).toBeUndefined();
      expect(deleted).toEqual([]);
      const frames = store.frames();
      expect(frames.length).toBeGreaterThan(0);
      for (const frame of frames)
        expect(objects.get(sync.eventsRoot + bytesHash(frame) + ".bin")).toEqual(
          Uint8Array.from(frame)
        );
    }
  } finally {
    await sync.stop();
    store.close();
  }
});

it("可解密的滚动证明也必须认证内容、设备和资料库身份", () => {
  const f = fixture();
  const { store, database } = f.open();
  const configuration = { source: "library", epoch: "epoch", actor: "writer" };
  const pageDigest = randomBytes(32).toString("hex");
  const proof = {
    id: randomBytes(32).toString("hex"),
    inputs: randomBytes(32).toString("hex"),
    pages: JSON.stringify([{ digest: pageDigest }]),
  };
  const cache = (scope = configuration) =>
    desktopRollupProofs(library.generation, scope, "build", store);
  cache()?.save("cloud", proof);
  expect(cache()?.read("cloud", proof.id)).toEqual(proof);
  for (const change of [{ actor: "another" }, { source: "other" }, { epoch: "other" }])
    expect(cache({ ...configuration, ...change })?.read("cloud", proof.id)).toBeUndefined();

  // 用相同的系统加密器重新加密被改写的摘要，单靠解密成功不能接纳它。
  const keys = database()
    .prepare("SELECT key FROM secrets WHERE workspace=? AND plugin=?")
    .pluck()
    .all(workspace, owner) as string[];
  const slot = keys.find(key => store.get(workspace, owner, key)?.includes(proof.inputs));
  if (!slot) throw new Error("本机未保存归档证明");
  const saved = store.get(workspace, owner, slot);
  if (!saved) throw new Error("无法读回归档证明");
  for (const digest of [proof.inputs, pageDigest]) {
    store.set(workspace, owner, slot, saved.replace(digest, randomBytes(32).toString("hex")));
    expect(cache()?.read("cloud", proof.id)).toBeUndefined();
  }
});

it.each(["正常引用", "并发编辑", "并发恢复", "新增草稿"])(
  "旧表格正文只读检查允许另一连接写入并拒绝过期修复（%s）",
  async scenario => {
    const { directory } = fixture();
    const file = join(directory, "concurrent.db");
    const driver = new ReplicaDriver({ verificationHost: { getPath: () => directory } }, file);
    const db = driver.db;
    db.pragma("journal_mode=WAL");
    const writer = new Database(file, { timeout: 0 });
    try {
      initializeReplicaMainSchema(db, "concurrent");
      const source = ContentIdentityTable.establishBaseline(db).sourceId;
      const { policies } = auditMainReplicationCatalog(readReplicationCatalog(db));
      const preparation = mainReplicaBootstrapPreparation(source, policies);
      if (!preparation) throw new Error("缺少旧资料准备");
      const original = '[{"id":"entry","detailContentId":91}]';
      const edited = '[{"id":"entry","note":"new","detailContentId":91}]';
      db.prepare(
        "INSERT INTO data_tables(id,create_time,update_time,columns,rows) VALUES(1,1,1,'[]',?)"
      ).run(original);
      if (scenario === "正常引用")
        db.exec("INSERT INTO contents(id,create_time,update_time,content) VALUES(91,1,1,'[]')");
      else db.exec("INSERT INTO entity_identities VALUES('content','retired-detail',91,1,2)");
      const codec = desktopReplicaCodecs["data-table@2"];
      if (!codec?.sqlReferences) throw new Error("表格引用未声明");
      const references = codec.sqlReferences;
      let committed = false;
      const run = preparation.run(db, () => undefined, driver, {
        ...desktopReplicaCodecs,
        "data-table@2": {
          ...codec,
          sqlReferences(values) {
            const result = references(values);
            if (!committed && db.inTransaction) {
              if (scenario === "并发恢复")
                writer.exec(
                  "INSERT INTO contents(id,create_time,update_time,content) VALUES(91,1,1,'[]')"
                );
              else if (scenario === "新增草稿") {
                writer.pragma("foreign_keys=OFF");
                writer.exec(
                  "INSERT INTO content_document_intents(intent_id,content_id,base_hash,kind,payload) VALUES('draft',91,'','initial','{}')"
                );
              } else writer.prepare("UPDATE data_tables SET rows=? WHERE id=1").run(edited);
              committed = true;
            }
            return result;
          },
        },
      });
      if (scenario === "正常引用") await run;
      else await expect(run).rejects.toThrow("资料库已变化");
      expect(committed).toBe(true);
      expect(db.prepare("SELECT rows FROM data_tables").pluck().get()).toBe(
        ["正常引用", "并发编辑"].includes(scenario) ? edited : original
      );
      expect(
        db.prepare("SELECT 1 FROM recovery_records WHERE table_name='data_tables'").get()
      ).toBeUndefined();
    } finally {
      writer.close();
      driver.close();
    }
  }
);

it("旧表格正文存在残片或富文本断链时原样保留整表", async () => {
  const { directory } = fixture();
  const driver = new ReplicaDriver(
    { verificationHost: { getPath: () => directory } },
    join(directory, "mixed.db")
  );
  const db = driver.db;
  try {
    initializeReplicaMainSchema(db, "mixed");
    const source = ContentIdentityTable.establishBaseline(db).sourceId;
    const { policies } = auditMainReplicationCatalog(readReplicationCatalog(db));
    const preparation = mainReplicaBootstrapPreparation(source, policies);
    if (!preparation) throw new Error("缺少旧资料准备");
    const prepare = () => preparation.run(db, () => undefined, driver, desktopReplicaCodecs);
    db.exec("INSERT INTO contents(id,create_time,update_time,content) VALUES(73,1,1,'[]')");
    db.exec(
      "INSERT INTO entity_identities VALUES('content','retired-detail',91,1,2),('content','retired-rich',92,1,2)"
    );
    const raw =
      '[{"id":"one","detailContentId":91,"rich":[{"contentId":73},{"id":"old","contentId":92,"title":"保留","preview":"预览"}]}]';
    db.prepare(
      "INSERT INTO data_tables(id,create_time,update_time,columns,rows) VALUES(1,1,1,?,?)"
    ).run('[{"id":"rich","type":"rich-text","title":"文本"}]', raw);
    db.pragma("foreign_keys=OFF");
    db.exec(
      "INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision) VALUES(92,'unresolved',4,'[]','')"
    );
    db.pragma("foreign_keys=ON");
    await expect(prepare()).rejects.toThrow("REPLICA_LEGACY_CONTENT");
    const current = () => db.prepare("SELECT rows FROM data_tables").pluck().get() as string;
    expect(current()).toBe(raw);
    db.exec("DELETE FROM content_documents WHERE content_id=92");
    await expect(prepare()).rejects.toMatchObject({ code: "REPLICA_REFERENCE_MISSING" });
    expect(current()).toBe(raw);
    expect(
      db.prepare("SELECT 1 FROM recovery_records WHERE table_name='data_tables'").get()
    ).toBeUndefined();
  } finally {
    driver.close();
  }
});

it.each(["无退役证据", "未提交正文", "孤立历史", "重复键", "高精度数值", "列定义重复键"])(
  "旧表格正文无法确认无损时保留原始字节（%s）",
  async scenario => {
    const { directory } = fixture();
    const driver = new ReplicaDriver(
      { verificationHost: { getPath: () => directory } },
      join(directory, "uncertain.db")
    );
    const db = driver.db;
    try {
      initializeReplicaMainSchema(db, "uncertain");
      const source = ContentIdentityTable.establishBaseline(db).sourceId;
      const { policies } = auditMainReplicationCatalog(readReplicationCatalog(db));
      const preparation = mainReplicaBootstrapPreparation(source, policies);
      if (!preparation) throw new Error("缺少旧资料准备");
      if (scenario !== "无退役证据")
        db.exec("INSERT INTO entity_identities VALUES('content','retired-detail',91,1,2)");
      const extra =
        scenario === "重复键"
          ? ',"label":"first","label":"second"'
          : scenario === "高精度数值"
            ? ',"extra":0.1234567890123456789'
            : "";
      const rows = '[{"id":"row","detailContentId":91' + extra + "}]";
      const columns =
        scenario === "列定义重复键" ? '[{"id":"old","id":"new","type":"text"}]' : "[]";
      db.prepare(
        "INSERT INTO data_tables(id,create_time,update_time,columns,rows) VALUES(1,1,1,?,?)"
      ).run(columns, rows);
      db.pragma("foreign_keys=OFF");
      if (scenario === "未提交正文")
        db.prepare(
          "INSERT INTO content_document_intents(intent_id,content_id,base_hash,kind,payload) VALUES('draft',91,'','initial',?)"
        ).run('{"content":[{"text":"草稿"}]}');
      if (scenario === "孤立历史")
        db.exec(
          "INSERT INTO document_history_entries VALUES('lost-document',1,'edit','rev',1,1,'{}')"
        );
      db.pragma("foreign_keys=ON");
      const prepare = () => preparation.run(db, () => undefined, driver, desktopReplicaCodecs);
      await expect(prepare()).rejects.toThrow(/原行保留|复制外键目标不存在/);
      expect(db.prepare("SELECT columns,rows FROM data_tables").get()).toEqual({ columns, rows });
      expect(
        db.prepare("SELECT 1 FROM recovery_records WHERE table_name='data_tables'").get()
      ).toBeUndefined();
    } finally {
      driver.close();
    }
  }
);

it("旧表格正文断链在扫描时报告，保全失败回滚，重试可跨端恢复原字节", async () => {
  const { activationFailure } =
    await import("../../main/modules/database-replication/activation-failure");
  const { directory } = fixture();
  const open = (name: string) => {
    const driver = new ReplicaDriver(
      { verificationHost: { getPath: () => directory } },
      join(directory, name)
    );
    initializeReplicaMainSchema(driver.db, name);
    return driver;
  };
  const driver = open("orphan"),
    db = driver.db;
  const source = ContentIdentityTable.establishBaseline(db).sourceId;
  const { policies } = auditMainReplicationCatalog(readReplicationCatalog(db));
  const configuration = { source, epoch: randomUUID(), actor: randomUUID() };
  db.exec("INSERT INTO entity_identities VALUES('content','retired-detail',91,1,2)");
  const raw =
    '[{"id":"one","detailContentId":91,"rich":[],"other":{"contentId":91,"title":"private-title","extra":42}},{"id":"two","detailContentId":0}]';
  db.prepare(
    "INSERT INTO data_tables(id,create_time,update_time,columns,rows) VALUES(1,1,1,?,?)"
  ).run('[{"id":"rich","type":"rich-text","title":"文本"}]', raw);
  const progress: import("@tau/database-replication/progress").ReplicaSyncProgress[] = [];
  const start = () =>
    ReplicaStore.open(driver, configuration, policies, undefined, undefined, desktopReplicaCodecs, {
      ...desktopMainReplicaStoreOptions(policies),
      onBootstrapProgress: value => progress.push(value),
    });
  const failure = await start().then(store => {
    store.close();
    throw new Error("缺失引用未拦截");
  }, activationFailure);
  expect(failure[0]).toMatchObject({
    code: "REPLICA_REFERENCE_MISSING",
    reference: {
      sourceTable: "data_tables",
      sourceField: "rows",
      targetTable: "contents",
      sourceKeyHash: expect.stringMatching(/^[a-f0-9]{16}$/),
      targetKeyHash: expect.stringMatching(/^[a-f0-9]{16}$/),
    },
  });
  expect(JSON.stringify(failure)).not.toContain("private-title");
  expect(progress.at(-1)).toMatchObject({ stage: "scanning", table: "data_tables" });
  const preparation = mainReplicaBootstrapPreparation(source, policies);
  if (!preparation) throw new Error("缺少旧资料准备");
  const prepare = () => preparation.run(db, () => undefined, driver, desktopReplicaCodecs);
  db.exec(
    "CREATE TEMP TRIGGER refuse_archive BEFORE INSERT ON recovery_records BEGIN SELECT RAISE(ABORT,'archive failed');END"
  );
  await expect(prepare()).rejects.toThrow("archive failed");
  expect(db.prepare("SELECT rows FROM data_tables").pluck().get()).toBe(raw);
  db.exec("DROP TRIGGER refuse_archive");
  await prepare();
  await prepare();
  const left = await start();
  try {
    expect(progress).toContainEqual(
      expect.objectContaining({
        stage: "building",
        table: "data_tables",
        rowsCompleted: 1,
        rowsTotal: 1,
      })
    );
    const target = open("repaired");
    const right = await ReplicaStore.open(
      target,
      { ...configuration, actor: randomUUID() },
      policies,
      left.checkpoint(),
      undefined,
      desktopReplicaCodecs,
      desktopMainReplicaStoreOptions(policies)
    );
    try {
      for (const connection of [db, target.db]) {
        const data = connection.prepare("SELECT rows FROM data_tables").pluck().get() as string;
        expect(JSON.parse(data)).toEqual([
          {
            id: "one",
            detailContentId: null,
            rich: [],
            other: { contentId: 91, title: "private-title", extra: 42 },
          },
          { id: "two", detailContentId: 0 },
        ]);
        const ids = connection
          .prepare("SELECT id FROM recovery_records WHERE table_name='data_tables'")
          .pluck()
          .all() as string[];
        expect(ids).toHaveLength(1);
        const packet = new RecoveryRowStore(connection, source, new Set(["data_tables"])).read(
          ids[0]
        );
        expect(
          packet.values[packet.header.columns.findIndex(column => column.name === "rows")]
        ).toEqual({ type: "text", bytes: new Uint8Array(Buffer.from(raw)) });
      }
    } finally {
      right.close();
    }
  } finally {
    left.close();
  }
});

it("跨日冷开只切换已生效的周期规则，刷新失败回滚后仍能重试", async () => {
  const { directory } = fixture();
  const file = join(directory, "day.db");
  const configuration = { source: randomUUID(), actor: randomUUID(), epoch: randomUUID() };
  const db = new Database(file);
  initializeReplicaMainSchema(db, "day");
  db.exec(`
    INSERT INTO todo_group(id,title,create_time,update_time) VALUES(1,'tasks',1,1);
    INSERT INTO todo_item(id,group_id,title,type,create_time,update_time) VALUES(1,1,'task','recurring',1,1);
  `);
  const insert = db.prepare(
    "INSERT INTO todo_recurrence_history(series_id,todo_item_id,todo_created_at,effective_date,rule_json,create_time) VALUES(?,1,1,?,?,1)"
  );
  for (const [startDate, type] of [
    ["2026-01-01", "daily"],
    ["2026-01-02", "weekly"],
  ]) {
    insert.run(
      startDate,
      startDate,
      JSON.stringify({
        type,
        interval: 1,
        startDate,
        endDate: null,
        maxOccurrences: null,
        ...(type === "weekly" ? { weekdays: [5] } : {}),
      })
    );
  }
  db.close();
  let day = "2026-01-01";
  const open = async (mode: "initial" | "fail" | "refresh" | "same") => {
    const driver = new ReplicaDriver({ verificationHost: { getPath: () => directory } }, file);
    const { policies } = auditMainReplicationCatalog(readReplicationCatalog(driver.db));
    const options = mainReplicaStoreOptions(policies, {
      taskDay: () => day,
      content: contentReplicaProjection,
    });
    return ReplicaStore.open(
      driver,
      configuration,
      policies,
      undefined,
      undefined,
      desktopReplicaCodecs,
      {
        ...options,
        projector(...args) {
          const projector = options.projector?.(...args);
          if (!projector) throw new Error("缺少周期任务投影");
          return {
            ...projector,
            refreshDay(previous?: string) {
              if (!projector.refreshDay) throw new Error("缺少跨日刷新");
              const tables = projector.refreshDay(previous);
              if (mode === "fail" || mode === "same") throw new Error("day-refresh");
              return tables;
            },
            apply(changes, source) {
              if (mode !== "initial") throw new Error("unexpected full projection");
              return projector.apply(changes, source);
            },
          };
        },
        backgroundPlan:
          mode === "initial"
            ? undefined
            : async () => {
                throw new Error("full-audit");
              },
      }
    );
  };
  const rule = (store: ReplicaStore) =>
    store.driver.db.prepare("SELECT type FROM todo_recurrence WHERE todo_item_id=1").pluck().get();
  const initial = await open("initial");
  try {
    initial.reconcile();
    expect(rule(initial)).toBe("daily");
    // 午夜后尚未轮询就退出，回执仍应对应实际生效的旧规则。
    day = "2026-01-02";
  } finally {
    initial.close();
  }
  const failed = await open("fail");
  try {
    await expect(failed.prepareOpening(() => Promise.resolve())).rejects.toThrow("full-audit");
    expect(rule(failed)).toBe("daily");
  } finally {
    failed.close();
  }
  for (const [date, mode] of [
    ["2026-01-02", "refresh"],
    ["2026-02-02", "refresh"],
    ["2026-02-02", "same"],
  ] as const) {
    day = date;
    const current = await open(mode);
    try {
      await current.prepareOpening(() => Promise.resolve());
      expect(rule(current)).toBe("weekly");
    } finally {
      current.close();
    }
  }
});

it("冷开命中回执无需后台副本，同长度的事务外业务改写必须重新核验", async () => {
  const { directory } = fixture();
  const verificationHost = { getPath: () => directory, getVersion: () => "test" };
  const file = join(directory, "cold.db");
  const configuration = { source: randomUUID(), actor: randomUUID(), epoch: randomUUID() };
  const open = async (withoutScratchSpace = false) => {
    const driver = new ReplicaDriver({ verificationHost }, file);
    const { policies } = auditMainReplicationCatalog(readReplicationCatalog(driver.db));
    return ReplicaStore.open(
      driver,
      configuration,
      policies,
      undefined,
      undefined,
      desktopReplicaCodecs,
      {
        ...desktopMainReplicaStoreOptions(policies),
        backgroundPlan: withoutScratchSpace
          ? async () => {
              throw new Error("无法创建临时副本");
            }
          : undefined,
      }
    );
  };
  const db = new Database(file);
  initializeReplicaMainSchema(db, "cold");
  db.exec("INSERT INTO plugin_kv VALUES('cold','key','100',1)");
  db.close();
  const source = await open();
  source.reconcile();
  source.close();
  const reopened = await open(true);
  try {
    await reopened.prepareOpening(() => Promise.resolve());
    expect(
      reopened.driver.db.prepare("SELECT value FROM plugin_kv WHERE plugin_id='cold'").pluck().get()
    ).toBe("100");
    reopened.write(connection =>
      connection.exec("UPDATE plugin_kv SET value='102' WHERE plugin_id='cold'")
    );
    reopened.assertOriginalReplay();
    expect(
      reopened.driver.db.prepare("SELECT value FROM plugin_kv WHERE plugin_id='cold'").pluck().get()
    ).toBe("102");
  } finally {
    reopened.close();
  }
  const raw = new Database(file);
  raw.exec("UPDATE plugin_kv SET value='101' WHERE plugin_id='cold'");
  raw.close();
  const changed = await open();
  try {
    expect(() => changed.reconcile()).toThrow(/未进入复制事务/);
    expect(
      changed.driver.db.prepare("SELECT value FROM plugin_kv WHERE plugin_id='cold'").pluck().get()
    ).toBe("101");
  } finally {
    changed.close();
  }
});

it("普通登记逐条保全PDF对话原文件、分支和附件，失败重试与后继追加不改写旧材料", async () => {
  const f = fixture(),
    secrets = f.open(),
    db = new Database(join(f.directory, "pdf-log.db"));
  try {
    db.exec(MAIN_SQL);
    db.exec(
      "INSERT INTO library_identity VALUES(1,'pdf-log-source','base',NULL,1);INSERT INTO pdfs(id,create_time,update_time,is_local)VALUES(7,1,2,1);INSERT INTO chat_session(id,scope,domain_ref,session_file,cwd,create_time,update_time)VALUES('pdf-session','pdf-chat','7','session.jsonl','/original/workspace',1,2)"
    );
    sourceHost.databases.set("pdf-log.db", db);
    const directory = join(f.directory, "sessions", "pdf-log"),
      path = join(directory, "session.jsonl");
    mkdirSync(directory, { recursive: true });
    mkdirSync(join(f.directory, "resources"), { recursive: true });
    const pdf = join(f.directory, "resources", "original.pdf");
    writeFileSync(pdf, Buffer.from("%PDF-1.7\nowned conversation fixture\n"));
    db.prepare("UPDATE pdfs SET file_path=? WHERE id=7").run(pdf);
    const attachment = join(f.directory, "resources", "original.bin"),
      attachmentBytes = Buffer.from([0, 255, 128, 9]);
    writeFileSync(attachment, attachmentBytes);
    const header =
      '{"type":"session","version":3,"id":"pdf-session","timestamp":"2026-12-03T00:00:00Z","cwd":"/original/workspace"}';
    const user =
      '{"type":"message","id":"user-1","parentId":null,"timestamp":"2026-12-03T00:00:01Z","message":{"role":"user","content":"原始问题"}}';
    const expired = "https://example.org/preview.png?expires=1";
    const permanent = "https://example.org/guide.pdf";
    const display = JSON.stringify({
      type: "custom",
      customType: "desktop-display",
      id: "display-1",
      parentId: "user-1",
      timestamp: "2026-12-03T00:00:02Z",
      data: {
        inputId: "external-input-id",
        modelText: "原始问题",
        content: [
          { type: "file", file: attachment, fileName: "original.bin" },
          { type: "image", image: attachment },
          // 旧展示记录可能只剩临时预览或相对文件名，不能让它们阻断整库启用。
          { type: "image", image: "blob:expired-preview", path: attachment },
          { type: "file", file: "old-report.pdf", fileName: "old-report.pdf" },
          { type: "image", image: expired },
          { type: "file", file: permanent, fileName: "guide.pdf" },
        ],
      },
    });
    const omit =
      '{"type":"context_edit","id":"omit-1","parentId":"display-1","targetId":"user-1","replacement":null,"timestamp":"2026-12-03T00:00:03Z"}';
    const original = Buffer.from(`\r\n${[header, user, display, omit].join("\r\n")}\r\n\r\n`);
    writeFileSync(path, original);
    const catalog = readReplicationCatalog(db),
      audit = auditMainReplicationCatalog(catalog);
    const selected = new Set([
      "library_identity",
      "chat_session",
      "chat_session_records",
      "resource_blobs",
      "pdfs",
    ]);
    const policies = Object.fromEntries(
      catalog.map(table => [
        table.name,
        selected.has(table.name)
          ? audit.policies[table.name]
          : ["chat_group", ...Object.values(chatSessionOwnerTables)].includes(table.name)
            ? { triggerRoles: audit.policies[table.name].triggerRoles }
            : { scope: "local" as const },
      ])
    );
    const input = {
      database: db,
      generation: "pdf-log-generation",
      locationId: "pdf-log-location",
      enrollment: { initialization: "create" as const, providerId: "test" },
      registrations: secrets.registrations,
      policies: () => policies,
      check: () => undefined,
    };
    const rawRow = db.prepare("SELECT * FROM chat_session").get();
    renameSync(path, path + ".saved");
    let missing = 0;
    await prepareLegacyMediaSessionLogs(db, {
      ...replicaFilePreparation(db, input.check),
      source: "pdf-log-source",
      onMissingSession: () => {
        missing++;
      },
    });
    expect(missing).toBe(1);
    expect(existsSync(path)).toBe(false);
    expect(db.prepare("SELECT * FROM chat_session").get()).toEqual(rawRow);
    expect(db.prepare("SELECT * FROM chat_session_records").all()).toEqual([]);
    renameSync(path + ".saved", path);
    // 旧会话临时链接 404 曾阻断整库启用。服务端故障仍须留待重试。
    let status = 503;
    sourceHost.download = async url => {
      if (url !== expired) throw new Error("长期外链不应下载");
      return new Response(null, { status });
    };
    await expect(requestDesktopReplicaRegistration(input)).rejects.toThrow(/503/);
    expect(db.prepare("SELECT * FROM chat_session_records").all()).toEqual([]);
    expect(readFileSync(path)).toEqual(original);
    status = 404;
    db.exec(
      "CREATE TEMP TRIGGER fail_session_material BEFORE INSERT ON chat_session_records WHEN json_extract(NEW.material,'$.kind')='entry' BEGIN SELECT RAISE(ABORT,'session material fault');END"
    );
    await expect(requestDesktopReplicaRegistration(input)).rejects.toThrow(
      "session material fault"
    );
    expect(db.prepare("SELECT * FROM chat_session_records").all()).toEqual([]);
    expect(db.prepare("SELECT * FROM chat_session").get()).toEqual(rawRow);
    expect(readFileSync(path)).toEqual(original);
    db.exec("DROP TRIGGER fail_session_material");
    db.pragma("foreign_keys=ON");
    db.exec(
      "CREATE TEMP TABLE session_parent(id INTEGER PRIMARY KEY);CREATE TEMP TABLE session_commit_fault(parent INTEGER REFERENCES session_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER fail_session_commit AFTER INSERT ON main.chat_session_records BEGIN INSERT INTO session_commit_fault VALUES(-1);END"
    );
    await expect(requestDesktopReplicaRegistration(input)).rejects.toThrow(
      "FOREIGN KEY constraint failed"
    );
    expect(db.prepare("SELECT * FROM chat_session_records").all()).toEqual([]);
    expect(db.prepare("SELECT * FROM chat_session").get()).toEqual(rawRow);
    expect(readFileSync(path)).toEqual(original);
    db.exec(
      "DROP TRIGGER fail_session_commit;DROP TABLE session_commit_fault;DROP TABLE session_parent"
    );
    const registration = await requestDesktopReplicaRegistration(input);
    const materials = () =>
      db.prepare("SELECT id,material FROM chat_session_records ORDER BY id").all() as {
        id: string;
        material: string;
      }[];
    const before = materials(),
      log = readSessionLog(
        Object.fromEntries(before.map(row => [row.id, JSON.parse(row.material)]))
      );
    const read = (reference: string) =>
      readFileSync(
        db
          .prepare("SELECT file_path FROM resource_local_files WHERE blob_id=?")
          .pluck()
          .get(resourceReferenceId(reference)) as string
      );
    const find = (match: (record: SessionLogRecord) => boolean) => {
      const row = Object.entries(log).find(([, record]) => match(record));
      if (!row) throw new Error("预期会话记录缺失");
      return row;
    };
    const byId = (nativeId: string) =>
      find(record => record.kind === "entry" && record.nativeId === nativeId);
    expect(
      Object.values(log)
        .filter(record => record.kind === "entry")
        .map(record => record.nativeId)
        .sort()
    ).toEqual(["display-1", "omit-1", "user-1"]);
    expect(before).toHaveLength(
      original
        .toString()
        .split("\n")
        .filter(line => line.trim()).length
    );
    for (const [nativeId, text] of [
      ["user-1", user],
      ["display-1", display],
      ["omit-1", omit],
    ])
      expect(byId(nativeId)[1].line).toBe(text + "\r");
    expect(find(record => record.kind === "header")[1].line).toBe(header + "\r");
    const displayRecord = byId("display-1")[1];
    expect(displayRecord.parent).toBe(byId("user-1")[0]);
    expect(byId("omit-1")[1].links.targetId).toBe(byId("user-1")[0]);
    expect(displayRecord.unverifiedAssets).toEqual([
      "data.content.0.file",
      "data.content.1.image",
      "data.content.2.image",
      "data.content.2.path",
      "data.content.3.file",
      "data.content.4.image",
    ]);
    const preview = displayRecord.assets["data.content.2.image"];
    const missingFile = displayRecord.assets["data.content.3.file"];
    const missingImage = displayRecord.assets["data.content.4.image"];
    for (const [asset, source] of [
      [preview, "blob:expired-preview"],
      [missingFile, "old-report.pdf"],
      [missingImage, expired],
    ]) {
      const id = resourceReferenceId(asset);
      const manifest = db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck().get(id);
      expect(JSON.parse(manifest as string)).toMatchObject({
        format: "tau-resource-unavailable",
        reason: "legacy-source-unresolved",
        referenceHash: createHash("sha256").update(source).digest("hex"),
      });
      expect(
        db.prepare("SELECT 1 FROM resource_local_files WHERE blob_id=?").get(id)
      ).toBeUndefined();
    }
    expect(read(displayRecord.assets["data.content.0.file"])).toEqual(attachmentBytes);
    expect(readFileSync(attachment)).toEqual(attachmentBytes);
    sourceHost.download = undefined;
    expect((await requestDesktopReplicaRegistration(input)).actor).toBe(registration.actor);
    expect(materials()).toEqual(before);
    const next =
      '{"type":"message","id":"user-2","parentId":"user-1","timestamp":"2026-12-03T00:00:04Z","message":{"role":"user","content":"新分支"}}';
    writeFileSync(path, Buffer.concat([original, Buffer.from(next + "\n")]));
    await requestDesktopReplicaRegistration(input);
    const added = materials().filter(row => !before.some(old => old.id === row.id));
    expect(added.map(row => (JSON.parse(row.material) as SessionLogRecord).nativeId)).toEqual([
      "user-2",
    ]);
    for (const row of before) expect(materials().find(next => next.id === row.id)).toEqual(row);
    const valid = readFileSync(path),
      accepted = materials();
    writeFileSync(path, Buffer.concat([valid, Buffer.from('{"type":')]));
    await expect(requestDesktopReplicaRegistration(input)).rejects.toThrow("尾部未完成");
    expect(materials()).toEqual(accepted);
    expect(readFileSync(path)).toEqual(Buffer.concat([valid, Buffer.from('{"type":')]));
    writeFileSync(path, valid);
    const relay = await startLocalReplicaRelay({ database: ":memory:" });
    relays.push(relay);
    const host = new DesktopReplicaHost(() => undefined);
    hosts.push({ host, name: "pdf-log.db" });
    host.register("pdf-log.db", {
      configuration: {
        source: registration.sourceId,
        epoch: registration.epoch,
        actor: registration.actor,
      },
      schemaRevision: SCHEMA_REVISION,
      join: false,
      policies: () => policies,
      resourceDirectory: join(f.directory, "resources"),
      provider: async () => new LoopbackReplicaProvider(relay.url, relay.token),
    });
    const live = await host.open("pdf-log.db", db, {
      databaseName: "pdf-log.db",
      connectionId: "pdf-source",
    });
    sourceHost.databases.set("pdf-log.db", live);
    await host.start("pdf-log.db");
    const baseline = materials(),
      beforeSdk = db.prepare("SELECT * FROM chat_session").get();
    const sdk = SessionManager.open(path, directory);
    const nativeId = sdk.appendMessage({
      role: "user",
      content: "实际SDK追加",
      timestamp: Date.now(),
    });
    expect(db.prepare("SELECT * FROM chat_session").get()).toEqual(beforeSdk);
    await host.syncNow("pdf-log.db");
    await vi.waitFor(
      () =>
        expect(
          materials()
            .filter(row => !baseline.some(old => old.id === row.id))
            .map(row => (JSON.parse(row.material) as SessionLogRecord).nativeId)
        ).toEqual([nativeId]),
      { timeout: 8000 }
    );
    const indexed = materials(),
      captured = db.prepare("SELECT id,payload FROM replica_events ORDER BY id").all() as {
        id: string;
        payload: Buffer;
      }[];
    const profile = replicaDatabaseProfile(live);
    if (!profile) throw new Error("live PDF profile missing");
    const decodeLimits = {
      maxBytes: 64 * 1024 * 1024,
      maxMutations: 100000,
      maxDependencies: 100000,
    };
    const mutations = captured.flatMap(
      row => decodeReplicaEvent(row.payload, profile, decodeLimits).mutations
    );
    const records = mutations.filter(change => change.row.table === "chat_session_records");
    expect(records.length).toBeGreaterThan(0);
    for (const change of records)
      for (const old of baseline) expect(change.row.key.includes(old.id)).toBe(false);
    await host.start("pdf-log.db");
    expect(materials()).toEqual(indexed);
    expect(db.prepare("SELECT id,payload FROM replica_events ORDER BY id").all()).toEqual(captured);
    expect(db.open).toBe(true);
    const sourceBeforeReceive = readFileSync(path);
    const targetDirectory = join(f.directory, "receiver");
    mkdirSync(targetDirectory, { recursive: true });
    const target = new Database(join(targetDirectory, "target.db"));
    target.exec(MAIN_SQL);
    sourceHost.databases.set("target.db", target);
    const targetNotices: DatabaseReplicaNotice[] = [];
    const receiver = new DesktopReplicaHost(notice => targetNotices.push(notice));
    hosts.push({ host: receiver, name: "target.db" });
    receiver.register("target.db", {
      configuration: {
        source: registration.sourceId,
        epoch: registration.epoch,
        actor: "receiver",
      },
      schemaRevision: SCHEMA_REVISION,
      join: true,
      policies: () => policies,
      resourceDirectory: join(targetDirectory, "resources"),
      provider: async () => new LoopbackReplicaProvider(relay.url, relay.token),
    });
    await host.start("pdf-log.db");
    const receiving = await receiver.open("target.db", target, {
      databaseName: "target.db",
      connectionId: "receiver",
    });
    sourceHost.databases.set("target.db", receiving);
    await receiver.start("target.db");
    const targetFile = join(targetDirectory, "sessions", "target", "pdf-session.jsonl");
    const recordId = indexed.find(
      row => (JSON.parse(row.material) as SessionLogRecord).nativeId === nativeId
    )?.id;
    if (!recordId) throw new Error("SDK追加记录缺失");
    await vi.waitFor(
      () => {
        expect(existsSync(targetFile)).toBe(true);
        expect(
          SessionManager.open(targetFile, dirname(targetFile)).getEntry(recordId)
        ).toMatchObject({
          type: "message",
          message: { role: "user", content: "实际SDK追加" },
        });
      },
      { timeout: 8000 }
    );
    const displayId = indexed.find(
      row => (JSON.parse(row.material) as SessionLogRecord).nativeId === "display-1"
    )?.id;
    if (!displayId) throw new Error("附件展示记录缺失");
    const receivedDisplay = SessionManager.open(targetFile, dirname(targetFile)).getEntry(
      displayId
    );
    if (receivedDisplay?.type !== "custom") throw new Error("接收附件展示记录不可用");
    const reference = (receivedDisplay.data as { content: { file: string }[] }).content[0].file;
    expect(reference).toBe(displayRecord.assets["data.content.0.file"]);
    expect(receivedDisplay.data).toMatchObject({
      content: [
        { file: reference },
        { image: reference },
        { image: preview, path: reference },
        { file: missingFile },
        { image: missingImage },
        { file: permanent },
      ],
    });
    expect(
      target
        .prepare("SELECT blob_id FROM resource_local_files WHERE blob_id=?")
        .get(resourceReferenceId(reference))
    ).toBeUndefined();
    await vi.waitFor(
      async () => {
        const path = await receiver.resolveResource("target.db", reference);
        if (!path) throw new Error("接收附件原字节未就绪");
        expect(readFileSync(path)).toEqual(attachmentBytes);
      },
      { timeout: 8000 }
    );
    expect(targetNotices).toContainEqual(
      expect.objectContaining({
        databaseName: "target.db",
        connectionId: "receiver",
        tables: expect.arrayContaining(["resource_local_files"]),
      })
    );
    const received = readFileSync(targetFile);
    const oldActivity = target
      .prepare("SELECT update_time FROM chat_session WHERE id='pdf-session'")
      .pluck()
      .get();
    const opened = SessionManager.open(targetFile, dirname(targetFile));
    const adopted = adoptPiSessionCatalog(receiving, "target.db", {
      sessionId: opened.getSessionId(),
      sessionFile: targetFile,
      sessionManager: opened,
    });
    expect(adopted.row.messageCount).toBe(
      opened.getBranch().filter(entry => entry.type === "message" && entry.message.role === "user")
        .length
    );
    expect(
      target.prepare("SELECT update_time FROM chat_session WHERE id='pdf-session'").pluck().get()
    ).toBe(oldActivity);
    expect(opened.getBranch().some(entry => entry.id === recordId)).toBe(true);
    await receiver.start("target.db");
    expect(readFileSync(targetFile)).toEqual(received);
    expect(
      target.prepare("SELECT id,material FROM chat_session_records ORDER BY id").all()
    ).toEqual(indexed);
    const receiverProfile = replicaDatabaseProfile(receiving);
    if (!receiverProfile) throw new Error("接收捕获配置缺失");
    const receivedEvents = target
      .prepare("SELECT payload FROM replica_events")
      .pluck()
      .all() as Buffer[];
    for (const bytes of receivedEvents) {
      const event = decodeReplicaEvent(bytes, receiverProfile, {
        maxBytes: 64 * 1024 * 1024,
        maxMutations: 100000,
        maxDependencies: 100000,
      });
      expect(event.actor).not.toBe("receiver");
    }
    expect(readFileSync(path)).toEqual(sourceBeforeReceive);
    expect(target.open).toBe(true);
    await Promise.all([host.pause("pdf-log.db"), receiver.pause("target.db")]);
    const lastId = sdk.appendMessage({
      role: "user",
      content: "删除前尚未捕获的新问题",
      timestamp: Date.now(),
    });
    const finalBytes = readFileSync(path);
    expect(materials()).toEqual(indexed);
    const rowsBeforeDelete = db.prepare("SELECT * FROM chat_session").all();
    const indexCleanup = vi
      .spyOn(pdfIndexDBManager, "deleteDatabase")
      .mockImplementation(() => undefined);
    try {
      const broken = Buffer.concat([finalBytes, Buffer.from('{"type":')]);
      writeFileSync(path, broken);
      await expect(PdfTable.removePdf(live, 7)).rejects.toThrow("尾部未完成");
      expect(readFileSync(path)).toEqual(broken);
      expect(materials()).toEqual(indexed);
      expect(db.prepare("SELECT * FROM chat_session").all()).toEqual(rowsBeforeDelete);
      writeFileSync(path, finalBytes);
      db.exec(
        "CREATE TEMP TRIGGER reject_pdf_delete BEFORE DELETE ON pdfs BEGIN SELECT RAISE(ABORT,'pdf delete failure');END"
      );
      await expect(PdfTable.removePdf(live, 7)).rejects.toThrow("pdf delete failure");
      expect(db.prepare("SELECT * FROM chat_session").all()).toEqual(rowsBeforeDelete);
      expect(readFileSync(path)).toEqual(finalBytes);
      const retained = materials();
      expect(
        retained
          .filter(row => !indexed.some(old => old.id === row.id))
          .map(row => JSON.parse(row.material).nativeId)
      ).toEqual([lastId]);
      for (const old of indexed) expect(retained.find(row => row.id === old.id)).toEqual(old);
      db.exec("DROP TRIGGER reject_pdf_delete");
      expect(await PdfTable.removePdf(live, 7)).toBe(1);
      expect(existsSync(path)).toBe(false);
      expect(materials()).toEqual(retained);
      expect(db.prepare("SELECT id FROM chat_session").all()).toEqual([]);
      await host.start("pdf-log.db");
      await receiver.start("target.db");
      await vi.waitFor(
        async () => {
          expect(target.prepare("SELECT id FROM pdfs WHERE id=7").all()).toEqual([]);
          expect(
            target.prepare("SELECT id FROM chat_session WHERE id='pdf-session'").all()
          ).toEqual([]);
          const rows = target
            .prepare("SELECT id,material FROM chat_session_records ORDER BY id")
            .all() as { id: string; material: string }[];
          expect(rows).toEqual(retained);
          const log = readSessionLog(
            Object.fromEntries(rows.map(row => [row.id, JSON.parse(row.material)]))
          );
          const read = async (reference: string) => {
            const file = await receiver.resolveResource("target.db", reference);
            return file ? readFileSync(file) : undefined;
          };
          const record = Object.values(log).find(record => record.nativeId === lastId);
          if (!record) throw new Error("删除前最后输入未接收");
          expect(record.line).toBe(finalBytes.toString().split("\n").filter(Boolean).at(-1));
          const restored = await projectSessionLog("pdf-session", log, undefined, "", {
            read,
            check: () => undefined,
          });
          if (!restored) throw new Error("删除历史原字节尚未到齐");
          const replay = join(targetDirectory, "deleted-session-replay.jsonl");
          writeFileSync(replay, restored);
          const history = SessionManager.open(replay, targetDirectory).getBranch();
          expect(
            history
              .filter(entry => entry.type === "message" && entry.message.role === "user")
              .at(-1)
          ).toEqual(
            expect.objectContaining({
              message: expect.objectContaining({ content: "删除前尚未捕获的新问题" }),
            })
          );
        },
        { timeout: 8000 }
      );
      await Promise.all([host.pause("pdf-log.db"), receiver.pause("target.db")]);
      const retainedFile = join(dirname(targetFile), "old-retained-name.jsonl");
      renameSync(targetFile, retainedFile);
      const late = SessionManager.open(retainedFile, dirname(retainedFile));
      const lateId = late.appendMessage({
        role: "user",
        content: "远端删除后仍落盘的本机输入",
        timestamp: Date.now(),
      });
      const lateBytes = readFileSync(retainedFile);
      const duplicate = join(dirname(retainedFile), "injected-duplicate.jsonl");
      writeFileSync(duplicate, lateBytes);
      await expect(
        captureMediaSessionLogs(
          receiving,
          {
            ...replicaFilePreparation(receiving, () => undefined),
            source: registration.sourceId,
          },
          new Map()
        )
      ).rejects.toThrow("多份原文件");
      expect(readFileSync(retainedFile)).toEqual(lateBytes);
      expect(readFileSync(duplicate)).toEqual(lateBytes);
      expect(materials()).toEqual(retained);
      rmSync(duplicate);
      await receiver.start("target.db");
      await host.start("pdf-log.db");
      await vi.waitFor(
        () => {
          const added = materials().filter(row => !retained.some(old => old.id === row.id));
          expect(added.map(row => JSON.parse(row.material).nativeId)).toEqual([lateId]);
          expect(readFileSync(retainedFile)).toEqual(lateBytes);
          expect(db.prepare("SELECT id FROM chat_session").all()).toEqual([]);
          expect(target.prepare("SELECT id FROM chat_session").all()).toEqual([]);
        },
        { timeout: 6000 }
      );
      const lateMaterial = materials()
        .map(row => JSON.parse(row.material) as SessionLogRecord)
        .find(record => record.nativeId === lateId);
      if (!lateMaterial) throw new Error("删除后的本机材料缺失");
      const lateLine = lateBytes.toString().split("\n").filter(Boolean).at(-1);
      if (!lateLine) throw new Error("删除后的最后一行原件缺失");
      expect(lateMaterial.line).toBe(lateLine);
      for (const old of retained) expect(materials().find(row => row.id === old.id)).toEqual(old);
      const beforeCold = materials();
      const eventsBeforeCold = new Set(
        (target.prepare("SELECT id FROM replica_events").all() as { id: string }[]).map(
          row => row.id
        )
      );
      await receiver.close("target.db");
      const coldId = SessionManager.open(retainedFile, dirname(retainedFile)).appendMessage({
        role: "user",
        content: "重开前尚未捕获的原文件追加",
        timestamp: Date.now(),
      });
      const coldDatabase = new Database(join(targetDirectory, "target.db"));
      const cold = await receiver.open("target.db", coldDatabase, {
        databaseName: "target.db",
        connectionId: "reopened-receiver",
      });
      sourceHost.databases.set("target.db", cold);
      await receiver.start("target.db");
      await vi.waitFor(
        () => {
          expect(
            materials()
              .filter(row => !beforeCold.some(old => old.id === row.id))
              .map(row => JSON.parse(row.material).nativeId)
          ).toEqual([coldId]);
          expect(coldDatabase.prepare("SELECT id FROM chat_session").all()).toEqual([]);
        },
        { timeout: 6000 }
      );
      for (const old of beforeCold) expect(materials().find(row => row.id === old.id)).toEqual(old);
      const newEvents = (
        coldDatabase.prepare("SELECT id,payload FROM replica_events").all() as {
          id: string;
          payload: Buffer;
        }[]
      ).filter(row => !eventsBeforeCold.has(row.id));
      expect(newEvents.length).toBeGreaterThan(0);
      for (const row of newEvents)
        for (const mutation of decodeReplicaEvent(row.payload, profile, decodeLimits).mutations)
          if (mutation.row.table === "chat_session_records")
            for (const old of beforeCold) expect(mutation.row.key.includes(old.id)).toBe(false);
    } finally {
      indexCleanup.mockRestore();
    }
  } finally {
    for (const { host, name } of hosts.splice(0)) await host.close(name);
    if (db.open) db.close();
  }
}, 20000);

it.runIf(!!process.env.TAU_PDF_SESSION_LIBRARY)(
  "真实隔离旧库的会话逐条保全，PDF 会话可继续追加且原库与原文件不变",
  async () => {
    const sample = process.env.TAU_PDF_SESSION_LIBRARY;
    if (!sample) throw new Error("缺少带会话文件的一致性隔离副本");
    const directory = resolve("../../output/replica-business/pdf-session-library", randomUUID());
    mkdirSync(directory, { recursive: true });
    const sourceFile = join(sample, "source.db"),
      file = join(directory, "data.db");
    const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
    const beforeHash = digest(readFileSync(sourceFile));
    const source = new Database(sourceFile, { readonly: true, fileMustExist: true });
    const columns = source.prepare("PRAGMA table_info(chat_session)").all() as { name: string }[];
    const chatSql = `SELECT ${columns
      .flatMap(column => {
        const name = quoteIdentifier(column.name);
        return [
          `typeof(${name}) AS ${quoteIdentifier(column.name + "_type")}`,
          `hex(CAST(${name} AS BLOB)) AS ${quoteIdentifier(column.name + "_bytes")}`,
        ];
      })
      .join(",")} FROM chat_session ORDER BY id`;
    const before = source.prepare(chatSql).safeIntegers(true).all();
    const directoryHash = digest(Buffer.from(JSON.stringify(before)));
    const byteProof = (bytes: Uint8Array) => ({ bytes: bytes.byteLength, sha256: digest(bytes) });
    try {
      await source.backup(file);
    } finally {
      source.close();
    }
    const db = new Database(file);
    try {
      ensureMainSchema(db);
      const readiness = auditMainReplicationCatalog(readReplicationCatalog(db));
      expect(readiness.total).toBeGreaterThan(0);
      expect(readiness.classified).toBe(readiness.total);
      expect(
        readiness.issues.filter(
          issue => issue.code === "unclassified" || issue.code === "missing-table"
        )
      ).toEqual([]);
      const sourceId = ContentIdentityTable.establishBaseline(db).sourceId;
      const rows = db
        .prepare("SELECT id,scope,session_file FROM chat_session ORDER BY id")
        .all() as { id: string; scope: string; session_file: string }[];
      const pdfSessions = rows.filter(row => row.scope === "pdf-chat");
      expect(pdfSessions.length).toBeGreaterThan(0);
      const local = join(directory, "sessions", "data"),
        originalFiles = new Map<string, Buffer>();
      mkdirSync(local, { recursive: true });
      for (const row of rows) {
        const bytes = readFileSync(
          resolveSessionFile(join(sample, "sessions", "data"), row.session_file)
        );
        originalFiles.set(row.id, bytes);
        writeFileSync(resolveSessionFile(local, row.session_file), bytes);
      }
      const files = new ReplicaResourceFiles(
        { driver: { db }, write: body => db.transaction(() => body(db))() },
        join(directory, "resources")
      );
      const witness = JSON.parse(readFileSync(join(sample, "snapshot.json"), "utf8"));
      if (typeof witness.summary?.source !== "string")
        throw new Error("隔离副本缺少原资源路径见证");
      const input = {
        source: sourceId,
        files,
        directory: join(directory, "resources"),
        check: () => undefined,
        localPath: (reference: string) => {
          if (/^https?:\/\//i.test(reference))
            return join(sample, "resources", digest(Buffer.from(reference)));
          const path = reference.startsWith("file://") ? fileURLToPath(reference) : reference;
          const name = relative(join(dirname(witness.summary.source), "resources"), path);
          if (name.startsWith("..") || isAbsolute(name))
            throw new Error("资源来源不能映射到授权隔离副本");
          return join(sample, "resources", name);
        },
        download: async (): Promise<Response> => {
          throw new Error("远程历史原件缺少快照，原资料保留");
        },
      };
      const first = await prepareLegacyMediaSessionLogs(db, input);
      expect(first.prepared).toBeGreaterThan(0);
      const accepted = db.prepare("SELECT * FROM chat_session_records ORDER BY id").all();
      expect((await prepareLegacyMediaSessionLogs(db, input)).prepared).toBe(0);
      expect(db.prepare("SELECT * FROM chat_session_records ORDER BY id").all()).toEqual(accepted);
      let records = 0,
        bytes = 0,
        unverified = 0;
      for (const row of rows) {
        const original = originalFiles.get(row.id);
        if (!original) throw new Error("实际PDF会话原件缺失");
        const lines = original
          .toString("utf8")
          .split("\n")
          .filter(line => line.trim());
        const entries = new Map(lines.slice(1).map(line => [JSON.parse(line).id, line]));
        const material = db
          .prepare("SELECT material FROM chat_session_records WHERE session_id=?")
          .pluck()
          .all(row.id) as string[];
        for (const text of material) {
          const record = JSON.parse(text) as SessionLogRecord;
          const expected = Buffer.from(
            record.kind === "header" ? lines[0] : (entries.get(record.nativeId) ?? "")
          );
          expect(expected.byteLength).toBeGreaterThan(0);
          let raw: Buffer;
          if (typeof record.line === "string") raw = Buffer.from(record.line);
          else {
            const path = await files.resolve(record.line.blob);
            if (!path) throw new Error("会话溢出原行未就绪");
            raw = readFileSync(path);
          }
          expect(byteProof(raw)).toEqual(byteProof(expected));
          records++;
          bytes += expected.length;
          unverified += record.unverifiedAssets.length;
        }
        expect(material.length).toBe(entries.size + 1);
        expect(
          byteProof(
            readFileSync(resolveSessionFile(join(sample, "sessions", "data"), row.session_file))
          )
        ).toEqual(byteProof(original));
        expect(byteProof(readFileSync(resolveSessionFile(local, row.session_file)))).toEqual(
          byteProof(original)
        );
      }
      expect(digest(Buffer.from(JSON.stringify(db.prepare(chatSql).all())))).toBe(directoryHash);
      let after: string | undefined;
      try {
        while (true) {
          const page = await prepareLegacyPdfSources(db, { ...input, after });
          if (!page.hasMore) break;
          after = page.after;
        }
      } catch (error) {
        expect(digest(readFileSync(sourceFile))).toBe(beforeHash);
        writeFileSync(
          "../../output/replica-business/pdf-session-library-latest.json",
          JSON.stringify(
            {
              directory,
              status: "blocked",
              phase: "pdf-owner-originals",
              sessions: rows.length,
              records,
              verifiedBytes: bytes,
              sourceUnchanged: true,
              fullObjectiveComplete: false,
            },
            null,
            2
          )
        );
        throw error;
      }
      const baseline = db.prepare("SELECT * FROM chat_session_records ORDER BY id").all() as {
        id: string;
        session_id: string;
        material: string;
      }[];
      const selected = new Set([
        "library_identity",
        "chat_session",
        "chat_session_records",
        "resource_blobs",
        "pdfs",
      ]);
      const policies = Object.fromEntries(
        readReplicationCatalog(db).map(table => [
          table.name,
          selected.has(table.name)
            ? readiness.policies[table.name]
            : ["chat_group", ...Object.values(chatSessionOwnerTables)].includes(table.name)
              ? { triggerRoles: readiness.policies[table.name].triggerRoles }
              : { scope: "local" as const },
        ])
      );
      const relay = await startLocalReplicaRelay({ database: ":memory:" });
      relays.push(relay);
      const host = new DesktopReplicaHost(() => undefined);
      hosts.push({ host, name: "data.db" });
      sourceHost.databases.set("data.db", db);
      host.register("data.db", {
        configuration: { source: sourceId, epoch: "real-pdf-runtime", actor: "real-pdf-runtime" },
        schemaRevision: SCHEMA_REVISION,
        join: false,
        policies: () => policies,
        resourceDirectory: join(directory, "resources"),
        provider: async () => new LoopbackReplicaProvider(relay.url, relay.token),
      });
      const live = await host.open("data.db", db, {
        databaseName: "data.db",
        connectionId: "real-pdf-runtime",
      });
      sourceHost.databases.set("data.db", live);
      await host.start("data.db");
      const appended = pdfSessions.map(row => ({
        session: row.id,
        id: SessionManager.open(resolveSessionFile(local, row.session_file), local).appendMessage({
          role: "user",
          content: "隔离副本验收追加",
          timestamp: Date.now(),
        }),
      }));
      await host.syncNow("data.db");
      await vi.waitFor(
        () => {
          const entries = db
            .prepare("SELECT session_id,material FROM chat_session_records")
            .all() as { session_id: string; material: string }[];
          for (const added of appended)
            expect(
              entries.some(row => {
                const record = JSON.parse(row.material) as SessionLogRecord;
                return row.session_id === added.session && record.nativeId === added.id;
              })
            ).toBe(true);
        },
        { timeout: 8000 }
      );
      const profile = replicaDatabaseProfile(live);
      if (!profile) throw new Error("真实隔离PDF捕获配置缺失");
      const events = db.prepare("SELECT payload FROM replica_events").pluck().all() as Buffer[];
      const changes = events.flatMap(payload =>
        decodeReplicaEvent(payload, profile, {
          maxBytes: 64 * 1024 * 1024,
          maxMutations: 100000,
          maxDependencies: 100000,
        }).mutations.filter(change => change.row.table === "chat_session_records")
      );
      expect(changes.length).toBe(appended.length);
      for (const old of baseline) {
        expect(db.prepare("SELECT * FROM chat_session_records WHERE id=?").get(old.id)).toEqual(
          old
        );
        for (const change of changes) expect(change.row.key.includes(old.id)).toBe(false);
      }
      let runtimeBytes = 0;
      for (const row of pdfSessions) {
        const original = originalFiles.get(row.id);
        if (!original) throw new Error("实际PDF会话原件缺失");
        const current = readFileSync(resolveSessionFile(local, row.session_file));
        expect(byteProof(current.subarray(0, original.length))).toEqual(byteProof(original));
        const added = appended.find(item => item.session === row.id);
        const raw = current
          .toString("utf8")
          .split("\n")
          .find(line => line.trim() && JSON.parse(line).id === added?.id);
        if (!raw) throw new Error("实际SDK追加原行缺失");
        const material = db
          .prepare(
            "SELECT material FROM chat_session_records WHERE session_id=? AND json_extract(material,'$.nativeId')=?"
          )
          .pluck()
          .get(row.id, added?.id) as string;
        expect((JSON.parse(material) as SessionLogRecord).line).toEqual(raw);
        runtimeBytes += Buffer.byteLength(raw);
        expect(
          byteProof(
            readFileSync(resolveSessionFile(join(sample, "sessions", "data"), row.session_file))
          )
        ).toEqual(byteProof(original));
      }
      expect(digest(Buffer.from(JSON.stringify(db.prepare(chatSql).all())))).toBe(directoryHash);
      expect(digest(readFileSync(sourceFile))).toBe(beforeHash);
      const report = {
        directory,
        sessions: rows.length,
        records,
        verifiedBytes: bytes,
        runtimeOperations: appended.length,
        runtimeRecordMutations: changes.length,
        runtimeVerifiedBytes: runtimeBytes,
        unverifiedAttachments: unverified,
        sourceUnchanged: true,
        fullObjectiveComplete: false,
      };
      writeFileSync(
        "../../output/replica-business/main-policy-readiness.json",
        JSON.stringify(
          {
            total: readiness.total,
            classified: readiness.classified,
            pending: readiness.issues.filter(issue => issue.code === "pending").length,
            unclassified: readiness.issues.filter(issue => issue.code === "unclassified").length,
            missing: readiness.issues.filter(issue => issue.code === "missing-table").length,
            issues: readiness.issues,
          },
          null,
          2
        )
      );
      writeFileSync(join(directory, "summary.json"), JSON.stringify(report, null, 2));
      writeFileSync(
        "../../output/replica-business/pdf-session-library-latest.json",
        JSON.stringify(report, null, 2)
      );
    } finally {
      for (const { host, name } of hosts.splice(0)) await host.close(name);
      if (db.open) db.close();
    }
  },
  90000
);

it("普通登记先准备旧批注并保全孤立与损坏书签，门禁或事务拒绝不丢原行，未知队列不被接管", async () => {
  const f = fixture(),
    secrets = f.open(),
    db = new Database(join(f.directory, "pdf-source.db"));
  const paragraph = await prepareContentContract("fixture.paragraph", {
    type: "paragraph",
    dataVersion: 1,
    kind: "block",
    isVoid: false,
  });
  const content = vi
    .spyOn(contentExecutor, "execute")
    .mockImplementation(<T>(request: ContentExecutionEnvelope["request"]) => {
      if (request.operation !== "prepare-content" || !("nodes" in request.input))
        throw new Error("本例只准备内联节点声明");
      return Promise.resolve({
        content: request.input.nodes.map(node => ({ ...node, tauContract: paragraph.id })),
        contracts: { [paragraph.id]: paragraph.contract },
      }) as Promise<T>;
    });
  try {
    db.exec(MAIN_SQL);
    db.exec(
      "INSERT INTO library_identity VALUES(1,'pdf-source','base',NULL,1);INSERT INTO pdfs(id,create_time,update_time,is_local)VALUES(7,1,2,1);INSERT INTO pdf_bookmarks VALUES(1,1,2,7,'{\"title\":\"valid\"}'),(2,3,4,999,'{\"title\":\"orphan\"}'),(3,5,6,7,CAST(x'FF0080' AS TEXT))"
    );
    const originalPath = join(f.directory, "original.pdf"),
      originalBytes = Buffer.from("%PDF-1.7\noriginal registration bytes\0");
    writeFileSync(originalPath, originalBytes);
    db.prepare("UPDATE pdfs SET file_path=? WHERE id=7").run(originalPath);
    sourceHost.databases.set("pdf-source.db", db);
    const originalPdf = db.prepare("SELECT * FROM pdfs").get();
    db.exec(
      "INSERT INTO pdf_annotations(id,create_time,update_time,pdf_id,page_num,annotation_payload,notes)VALUES(8,9007199254740993,2,7,0,'{\"id\":\"old-engine\"}','[]')"
    );
    // 真实老库曾在范围扫描时先解码缺少节点声明的笔记，导致普通登记永久失败。
    db.prepare("UPDATE pdf_annotations SET notes=? WHERE id=8").run(
      JSON.stringify([
        { id: "legacy-note", note: [{ type: "paragraph", children: [{ text: "原始内联笔记" }] }] },
      ])
    );
    const originalAnnotation = db.prepare("SELECT * FROM pdf_annotations").safeIntegers(true).get();
    // 0.77.1 中仅有划线也会在首次登记时触发事务外指纹读取。
    db.exec(`
      INSERT INTO ebooks(id,create_time,update_time,is_local,file_name,remote_url)
        VALUES(9,1,2,0,'book.epub','https://example.org/book.epub');
      INSERT INTO ebook_annotations(id,create_time,update_time,book_id,cfi,notes)
        VALUES(10,1,2,9,'start','[]'),(11,1,2,9,'end',(SELECT notes FROM pdf_annotations WHERE id=8));
    `);
    const raw = () =>
        db
          .prepare(
            "SELECT id,pdf_id,CAST(bookmark_payload AS BLOB) AS payload FROM pdf_bookmarks ORDER BY id"
          )
          .all(),
      before = raw();
    const input = {
      database: db,
      generation: "pdf-generation",
      locationId: "pdf-location",
      enrollment: request,
      registrations: secrets.registrations,
      check: () => undefined,
    };
    db.exec("CREATE TABLE unclassified_input(value TEXT)");
    await expect(requestDesktopReplicaRegistration(input)).rejects.toBeInstanceOf(
      MainReplicationNotReady
    );
    db.exec("DROP TABLE unclassified_input");
    expect(raw()).toEqual(before);
    expect(db.prepare("SELECT * FROM pdfs").get()).toEqual(originalPdf);
    expect(db.prepare("SELECT * FROM pdf_annotations").safeIntegers(true).get()).toEqual(
      originalAnnotation
    );
    const selected = new Set([
        "library_identity",
        "entity_identities",
        "pdfs",
        "pdf_bookmarks",
        "pdf_annotations",
        "ebooks",
        "ebook_annotations",
        "resource_blobs",
        "plugin_entities",
        "recovery_records",
        "recovery_record_parts",
      ]),
      policies = (catalog: readonly TableDefinition[]) => {
        const audit = auditMainReplicationCatalog(catalog);
        return {
          ...noteValidationPolicies(catalog, false, true),
          ...Object.fromEntries(
            [...selected]
              .filter(name => name !== "entity_identities")
              .map(name => [name, audit.policies[name]])
          ),
          plugin_entities: {
            ...audit.policies.plugin_entities,
            codecGroups: [
              {
                columns: ["meta", "storage_contract"],
                codec: "plugin-entity-meta@1",
                references: [{ targetTable: "resource_blobs", required: true }],
              },
            ],
          },
        };
      };
    db.exec(
      "CREATE TEMP TRIGGER reject_bookmark_prepare BEFORE DELETE ON pdf_bookmarks BEGIN SELECT RAISE(ABORT,'bookmark archive rollback');END"
    );
    await expect(requestDesktopReplicaRegistration({ ...input, policies })).rejects.toThrow(
      "bookmark archive rollback"
    );
    expect(raw()).toEqual(before);
    const retainedPdf = db.prepare("SELECT file_path FROM pdfs WHERE id=7").pluck().get();
    if (retainedPdf !== originalPath)
      expect(
        db.prepare("SELECT id FROM recovery_records WHERE table_name='pdfs'").all().length
      ).toBeGreaterThan(0);
    expect(readFileSync(originalPath)).toEqual(originalBytes);
    expect(await secrets.registrations.readGeneration(input.generation)).toBeUndefined();
    db.exec("DROP TRIGGER reject_bookmark_prepare");
    const registered = await requestDesktopReplicaRegistration({ ...input, policies }),
      archive = new RecoveryRowStore(db, "pdf-source", new Set(["pdf_bookmarks"]));
    const pdfOriginalId = db
        .prepare("SELECT id FROM recovery_records WHERE table_name='pdfs'")
        .pluck()
        .get() as string,
      pdfOriginal = new RecoveryRowStore(db, "pdf-source", new Set(["pdfs"])).read(pdfOriginalId);
    expect(
      pdfOriginal.values[
        pdfOriginal.header.columns.findIndex(column => column.name === "file_path")
      ]
    ).toEqual({ type: "text", bytes: new Uint8Array(Buffer.from(originalPath)) });
    expect(readFileSync(originalPath)).toEqual(originalBytes);
    const originals = db
      .prepare(
        "SELECT id,component_id FROM recovery_records WHERE table_name='pdf_bookmarks' ORDER BY component_id"
      )
      .all() as { id: string; component_id: string }[];
    const preservedIds: number[] = [];
    for (const record of originals) {
      const decoded = archive.read(record.id),
        key = decoded.values[decoded.header.columns.findIndex(column => column.name === "id")],
        value =
          decoded.values[
            decoded.header.columns.findIndex(column => column.name === "bookmark_payload")
          ],
        original = before.find(
          row => key.type === "integer" && (row as { id: number }).id === Number(key.value)
        ) as { payload: Buffer };
      if (key.type !== "integer") throw new Error("旧书签原编号缺失");
      preservedIds.push(Number(key.value));
      expect(value).toEqual({ type: "text", bytes: new Uint8Array(original.payload) });
    }
    expect(preservedIds.sort((a, b) => a - b)).toEqual([2, 3]);
    expect(raw()).toEqual(before.slice(0, 1));
    const annotation = db.prepare("SELECT * FROM pdf_annotations").safeIntegers(true).get();
    expect(annotation).toEqual({
      ...(originalAnnotation as object),
      annotation_key: "legacy-pdf-annotation:pdf-source:8",
      notes: JSON.stringify([
        {
          id: "legacy-note",
          note: [
            { type: "paragraph", children: [{ text: "原始内联笔记" }], tauContract: paragraph.id },
          ],
          contracts: { [paragraph.id]: paragraph.contract },
        },
      ]),
    });
    const ebookNotes = db.prepare("SELECT notes FROM ebook_annotations WHERE id=?").pluck();
    expect(ebookNotes.get(10)).toBe("[]");
    expect(JSON.parse(ebookNotes.get(11) as string)).toMatchObject([
      {
        id: "legacy-note",
        note: [{ tauContract: paragraph.id, children: [{ text: "原始内联笔记" }] }],
      },
    ]);
    const annotationTables = new Set(["pdf_annotations", "ebook_annotations"]);
    const archived = new RecoveryRowStore(db, "pdf-source", annotationTables);
    for (const table of annotationTables) {
      const original = archived.read(
        db
          .prepare("SELECT id FROM recovery_records WHERE table_name=?")
          .pluck()
          .get(table) as string
      );
      expect(
        original.values[original.header.columns.findIndex(column => column.name === "notes")]
      ).toEqual({
        type: "text",
        bytes: new Uint8Array(Buffer.from((originalAnnotation as { notes: string }).notes)),
      });
    }
    const retainedCount = db.prepare("SELECT count(*) FROM recovery_records").pluck().get();
    expect((await requestDesktopReplicaRegistration({ ...input, policies })).actor).toBe(
      registered.actor
    );
    expect(db.prepare("SELECT count(*) FROM recovery_records").pluck().get()).toBe(retainedCount);
    expect(db.prepare("SELECT * FROM pdf_annotations").safeIntegers(true).get()).toEqual(
      annotation
    );
    db.exec(
      "INSERT INTO pdf_bookmarks VALUES(4,1,2,999,'{\"title\":\"queued\"}');CREATE TABLE replica_unknown_queue(payload BLOB);INSERT INTO replica_unknown_queue VALUES(x'00FF80')"
    );
    const queued = raw();
    await expect(requestDesktopReplicaRegistration({ ...input, policies })).rejects.toThrow(
      "REPLICA_REGISTRATION_MIGRATION_REQUIRED"
    );
    expect(raw()).toEqual(queued);
    expect(db.prepare("SELECT payload FROM replica_unknown_queue").pluck().get()).toEqual(
      Buffer.from([0, 255, 128])
    );
    expect(await secrets.registrations.readGeneration(input.generation)).toEqual(registered);
  } finally {
    content.mockRestore();
    db.close();
  }
});

it("电子书批注准备期间原行被编辑时，拒绝用旧结果覆盖新笔记", async () => {
  const db = new Database(":memory:");
  try {
    db.exec(MAIN_SQL);
    db.exec(
      "INSERT INTO ebook_annotations(id,create_time,update_time,book_id,cfi,notes) VALUES(1,1,2,9,'start','[ ]')"
    );
    const edited = JSON.stringify([{ id: "new", note: [{ text: "刚写的笔记" }] }]);
    const preparation = prepareLegacyEbookAnnotations(db, "ebook-source", () => undefined);
    db.prepare("UPDATE ebook_annotations SET notes=? WHERE id=1").run(edited);
    await expect(preparation).rejects.toThrow("电子书批注已变化");
    expect(db.prepare("SELECT notes FROM ebook_annotations WHERE id=1").pluck().get()).toBe(edited);
  } finally {
    db.close();
  }
});

it("大文件授权在暂停、恢复和重开后保留，换库或重建云端时重新确认", async () => {
  const f = fixture();
  const { registrations, store } = f.open();
  const initial = await registrations.request(library, request);
  const active = await registrations.update(initial, { phase: "active" });
  const id = bytesHash(Buffer.from("user-approved attachment"));
  await registrations.uploadPolicy(active).approve(id);
  const paused = await registrations.update(active, { enabled: false });
  const resumed = await registrations.update(paused, { enabled: true });
  store.close();
  const reopened = f.open().registrations;
  expect(await reopened.uploadPolicy(resumed).approved(id)).toBe(true);
  for (const changed of [
    { generation: "other" },
    { epoch: "new-epoch" },
    { providerId: "other-service" },
  ]) {
    expect(await reopened.uploadPolicy({ ...resumed, ...changed }).approved(id)).toBe(false);
  }
});

it("并发登记只保留一份actor，重开保留启停意图且迟到恢复不能覆盖新的暂停", async () => {
  const f = fixture(),
    left = f.open(),
    right = f.open();
  left.store.set("data.db", "existing.plugin", "token", "fixture-only-value");
  expect(left.store.summary("data.db")).toEqual([{ pluginId: "existing.plugin", count: 1 }]);
  const oldSecret = left
    .database()
    .prepare("SELECT value FROM secrets WHERE workspace='data.db'")
    .pluck()
    .get();
  const [a, b] = await Promise.all([
    left.registrations.request(library, request),
    right.registrations.request(library, request),
  ]);
  expect(a).toEqual(b);
  expect(a.phase).toBe("requested");
  const active = await left.registrations.update(a, { phase: "active" });
  const paused = await left.registrations.update(active, { enabled: false });
  const resumed = await right.registrations.update(paused, { enabled: true });
  const pausedAgain = await left.registrations.update(resumed, { enabled: false });
  await expect(right.registrations.update(paused, { enabled: true })).rejects.toThrow(
    "REPLICA_REGISTRATION_CONFLICT"
  );
  expect(await right.registrations.update(a, { phase: "active" })).toEqual(pausedAgain);
  expect(
    left.database().prepare("SELECT value FROM secrets WHERE workspace='data.db'").pluck().get()
  ).toEqual(oldSecret);
  const ciphertext = left
    .database()
    .prepare("SELECT value FROM secrets WHERE workspace=?")
    .pluck()
    .get(workspace) as Buffer;
  expect(ciphertext.includes(Buffer.from(a.actor))).toBe(false);
  left.store.close();
  right.store.close();
  const reopened = f.open();
  expect(await reopened.registrations.read(library)).toEqual(pausedAgain);
  expect(reopened.store.get("data.db", "existing.plugin", "token")).toBe("fixture-only-value");
  const retry = await reopened.registrations.request(
    { ...library, hasReplicaMaterial: true },
    request
  );
  expect(retry.actor).toBe(a.actor);
  expect(retry.epoch).toBe(a.epoch);
  expect(retry.enabled).toBe(false);
});

it("旧登记原密文不改写即可建立代次发现，未知或冲突索引不覆盖原意图", async () => {
  const f = fixture(),
    current = f.open();
  const legacy = {
    format: "tau-replica-registration",
    version: 1,
    sourceId: library.sourceId,
    generation: library.generation,
    profileHash: library.profileHash,
    schemaRevision: library.schemaRevision,
    actor: "legacy-actor",
    epoch: "legacy-epoch",
    providerId: request.providerId,
    initialization: "create",
    phase: "requested",
    enabled: false,
    intentId: "legacy-intent",
  };
  const record = legacy;
  current.store.set(workspace, owner, replicaRegistrationKey(library), canonicalJson(record));
  const cipher = () =>
    current.database().prepare("SELECT key,value FROM secrets ORDER BY key").all();
  const original = cipher();
  expect(await current.registrations.readGeneration(library.generation)).toBeUndefined();
  expect(await current.registrations.read(library)).toEqual(record);
  expect(await current.registrations.request(library, request)).toEqual(record);
  expect(await current.registrations.readGeneration(library.generation)).toEqual(record);
  expect(
    cipher().filter(row => (row as { key: string }).key === replicaRegistrationKey(library))
  ).toEqual(original);
  const indexed = cipher();
  await expect(
    current.registrations.request({ ...library, sourceId: "another-library" }, request)
  ).rejects.toThrow("REPLICA_REGISTRATION_MIGRATION_REQUIRED");
  expect(cipher()).toEqual(indexed);
  current.store.set(workspace, owner, replicaGenerationKey(library.generation), "{broken");
  const corrupt = cipher();
  await expect(current.registrations.readGeneration(library.generation)).rejects.toThrow(
    "REPLICA_REGISTRATION_CORRUPT"
  );
  await expect(current.registrations.read(library)).rejects.toThrow("REPLICA_REGISTRATION_CORRUPT");
  expect(cipher()).toEqual(corrupt);
});

it("代次意图中断及登记回执丢失都沿原配对重试，不改已保存actor或重绑其他来源", async () => {
  const f = fixture(),
    current = f.open();
  let fault: "before" | "after" | undefined = "before";
  const registrations = new ReplicaRegistrations({
    read: async key => current.store.get(workspace, owner, key),
    async compare(key, expected, value) {
      if (key === replicaRegistrationKey(library) && fault === "before")
        throw new Error("registration unavailable");
      const applied = current.store.compare(workspace, owner, key, expected, value);
      if (applied && key === replicaRegistrationKey(library) && fault === "after")
        throw new Error("registration acknowledgement lost");
      return applied;
    },
  });
  await expect(registrations.request(library, request)).rejects.toThrow("registration unavailable");
  await expect(registrations.readGeneration(library.generation)).rejects.toThrow(
    "REPLICA_REGISTRATION_INCOMPLETE"
  );
  await expect(registrations.request({ ...library, sourceId: "other" }, request)).rejects.toThrow(
    "REPLICA_REGISTRATION_MIGRATION_REQUIRED"
  );
  fault = "after";
  await expect(registrations.request(library, request)).rejects.toThrow(
    "registration acknowledgement lost"
  );
  const saved = await registrations.readGeneration(library.generation);
  if (!saved) throw new Error("lost acknowledgement removed registration");
  fault = undefined;
  current.store.close();
  const reopened = f.open();
  expect(await reopened.registrations.request(library, request)).toEqual(saved);
  expect(await reopened.registrations.readGeneration(library.generation)).toEqual(saved);
  const competing = await Promise.allSettled([
    reopened.registrations.request({ ...library, sourceId: "changed" }, request),
    reopened.registrations.update(saved, { enabled: false }),
  ]);
  expect(competing[0]).toMatchObject({
    status: "rejected",
    reason: { message: expect.stringContaining("REPLICA_REGISTRATION_MIGRATION_REQUIRED") },
  });
  expect(competing[1]).toMatchObject({ status: "fulfilled", value: { enabled: false } });
  const paused = await reopened.registrations.readGeneration(library.generation);
  expect(paused?.actor).toBe(saved.actor);
  expect(paused?.epoch).toBe(saved.epoch);
});

it("配对格式只携带已就绪来源，未知材料拒绝且重读往返保持同一身份", async () => {
  const current = fixture().open(),
    requested = await current.registrations.request(library, request);
  expect(() => replicaPairing(requested)).toThrow("REPLICA_PAIRING_NOT_READY");
  const active = await current.registrations.update(requested, { phase: "active" });
  const pairing = readReplicaPairing(replicaPairing(active));
  expect(pairing).toEqual({
    format: "tau-replica-pairing",
    version: 1,
    sourceId: active.sourceId,
    epoch: active.epoch,
    profileHash: library.profileHash,
    schemaRevision: library.schemaRevision,
  });
  expect(readReplicaPairing(canonicalJson(pairing))).toEqual(pairing);
  const binding = {
    dataScope: { schemaRevision: pairing.schemaRevision - 1, profile: "b".repeat(64) },
    schemaHistory: "c".repeat(64),
  };
  const guestLibrary = { ...library, generation: "upgraded-guest" };
  const guestInput = {
    ...request,
    initialization: "join" as const,
    epoch: pairing.epoch,
    ...binding,
  };
  const guest = await current.registrations.request(guestLibrary, guestInput);
  expect(
    await current.registrations.request(guestLibrary, {
      ...guestInput,
      dataScope: {
        profile: binding.dataScope.profile,
        schemaRevision: binding.dataScope.schemaRevision,
      },
    })
  ).toEqual(guest);
  await expect(
    current.registrations.update({ ...guest, schemaHistory: "d".repeat(64) }, { enabled: false })
  ).rejects.toThrow("REPLICA_REGISTRATION_MIGRATION_REQUIRED");
  await expect(
    current.registrations.request(guestLibrary, {
      ...guestInput,
      dataScope: { ...binding.dataScope, profile: "e".repeat(64) },
    })
  ).rejects.toThrow("REPLICA_REGISTRATION_CONFLICT");
  expect(await current.registrations.readGeneration(guestLibrary.generation)).toEqual(guest);
  const guestActive = await current.registrations.update(guest, { phase: "active" });
  expect(readReplicaPairing(replicaPairing(guestActive))).toMatchObject(binding);
  expect(
    readReplicaPairing(
      replicaPairing(active, {
        profileHash: active.profileHash,
        schemaRevision: active.schemaRevision,
        dataScope: { schemaRevision: active.schemaRevision - 1, profile: active.profileHash },
      })
    )
  ).toMatchObject({
    dataScope: { schemaRevision: active.schemaRevision - 1, profile: active.profileHash },
  });
  for (const invalid of [
    "not-json",
    canonicalJson({ ...pairing, credential: "unexpected" }),
    canonicalJson({ ...pairing, version: 2 }),
    canonicalJson({ ...pairing, sourceId: "" }),
    canonicalJson({ ...pairing, profileHash: [pairing.profileHash] }),
    canonicalJson({ ...pairing, schemaHistory: "a".repeat(64) }),
    canonicalJson({
      ...pairing,
      dataScope: { schemaRevision: pairing.schemaRevision + 1, profile: pairing.profileHash },
    }),
    canonicalJson({
      ...pairing,
      dataScope: {
        schemaRevision: pairing.schemaRevision,
        profile: pairing.profileHash === "a".repeat(64) ? "b".repeat(64) : "a".repeat(64),
      },
    }),
    canonicalJson({
      ...pairing,
      dataScope: { schemaRevision: pairing.schemaRevision - 1, profile: "b".repeat(64) },
      schemaHistory: ["a".repeat(64)],
    }),
    " ".repeat(4097),
  ])
    expect(() => readReplicaPairing(invalid)).toThrow("REPLICA_PAIRING_INVALID");
});

it("全部正式声明共同装配后实际业务增量双向合入，普通全库门禁仍独立生效", async () => {
  const f = fixture();
  const secrets = f.open();
  const sourceFile = join(f.directory, "complete-source", "main.db");
  const targetFile = join(f.directory, "complete-target", "main.db");
  mkdirSync(dirname(sourceFile), { recursive: true });
  mkdirSync(dirname(targetFile), { recursive: true });
  const source = new Database(sourceFile);
  const target = new Database(targetFile);
  const left = new DesktopReplicaHost(() => undefined);
  const right = new DesktopReplicaHost(() => undefined);
  hosts.push(
    { host: left, name: "complete-source.db" },
    { host: right, name: "complete-target.db" }
  );
  ensureMainSchema(source);
  initializeReplicaMainSchema(target, "complete-target");
  source.exec("INSERT INTO library_identity VALUES(1,'complete-source','complete-base',NULL,1)");
  source.exec("INSERT INTO schema_meta VALUES('local_generation','complete-source',1)");
  const paragraph = await prepareContentContract("tau.paragraph", {
    type: "paragraph",
    dataVersion: 1,
    kind: "block",
  });
  const coldText = "首次启用前未打开正文";
  const coldResource = join(dirname(sourceFile), "resources", "cold-source.bin");
  const coldBytes = Buffer.from("ordinary enrollment original resource bytes");
  const unresolvedResource = "blob:expired-preview";
  const missingResource = join(dirname(coldResource), "legacy-missing.png");
  // 旧正文里仍存在的库外绝对路径曾阻塞整库启用，不能为此导入库外字节。
  const externalResource = join(f.directory, "external.png");
  const absentExternalResource = join(f.directory, "absent-external.png");
  const externalBytes = Buffer.from("private external bytes");
  writeFileSync(externalResource, externalBytes);
  mkdirSync(dirname(coldResource), { recursive: true });
  writeFileSync(coldResource, coldBytes);
  const image = await prepareContentContract("tau.image", {
    type: "image",
    dataVersion: 1,
    kind: "block",
    isVoid: true,
    resources: [{ path: "url", kind: "image", preview: "previewUrl" }],
  });
  const content = [
    {
      type: "image" as const,
      tauContract: image.id,
      url: coldResource,
      children: [{ type: "formatted" as const, text: "" }],
    },
    {
      type: "paragraph" as const,
      tauContract: paragraph.id,
      children: [{ type: "formatted" as const, text: coldText }],
    },
    ...[unresolvedResource, externalResource, absentExternalResource].map(url => ({
      type: "image" as const,
      tauContract: image.id,
      url,
      children: [{ type: "formatted" as const, text: "" }],
    })),
    {
      type: "image" as const,
      tauContract: image.id,
      url: missingResource,
      children: [{ type: "formatted" as const, text: "" }],
    },
    {
      type: "image" as const,
      tauContract: image.id,
      url: "tau-collab-local:21e151dd-0916-4a31-bd7b-2d1b36da6e0f",
      children: [{ type: "formatted" as const, text: "" }],
    },
  ];
  CardTable.createCard(source, {
    content,
    contracts: { [paragraph.id]: paragraph.contract, [image.id]: image.contract },
    tags: [],
    isTop: false,
    count: content.length,
  });
  expect(source.prepare("SELECT 1 FROM content_document_states").get()).toBeUndefined();
  const originalBodyBytes = source
    .prepare(
      "SELECT content FROM contents WHERE content IS NOT NULL UNION ALL SELECT content FROM content_document_blocks"
    )
    .pluck()
    .all() as string[];
  const cache = new CollaborationLocalStore(join(f.directory, "cold-local-content"), "content.db");
  cache.db.exec(agentSchema);
  const assets = new CollaborationAssetService(cache, dirname(sourceFile), async () => {
    throw new Error("local body preparation requires no remote credentials");
  });
  const runtime = createLocalContentRuntime(cache, assets);
  sourceHost.runtimes.set("complete-source.db", runtime);
  const question = await prepareFlashcardQuestion("实际导入题干");
  source.exec(
    "INSERT INTO vibe_learning_project(id,create_time,update_time,title,desc) VALUES(81,1,1,'来源项目','[]');INSERT INTO vl_quiz_set(id,project_id,name,create_time,update_time) VALUES(82,81,'来源测验',1,1)"
  );
  source
    .prepare(
      "INSERT INTO vl_quiz_item(id,quiz_set_id,type,prompt,prompt_contracts,detail,detail_contracts,data,create_time,update_time) VALUES(7001,82,'qa',?,?,'[]','{}','{}',1,1)"
    )
    .run(JSON.stringify(question.prompt), JSON.stringify(question.promptContracts));
  const relay = await startLocalReplicaRelay({ database: join(f.directory, "complete-relay.db") });
  relays.push(relay);
  const bytes = new LoopbackReplicaProvider(relay.url, relay.token);
  const puts: string[] = [];
  const provider = {
    get: bytes.get.bind(bytes),
    list: bytes.list.bind(bytes),
    changes: bytes.changes.bind(bytes),
    async putImmutable(name: string, value: Uint8Array) {
      puts.push(name);
      await bytes.putImmutable(name, value);
    },
  };
  const registration = (actor: string, joinBaseline: boolean) => ({
    configuration: { source: "complete-source", epoch: "complete-epoch", actor },
    schemaRevision: SCHEMA_REVISION,
    join: joinBaseline,
    provider: async () => new LoopbackReplicaProvider(relay.url, relay.token),
    resourceDirectory: join(f.directory, actor, "resources"),
  });
  try {
    left.register("complete-source.db", registration("left", false));
    source.exec("CREATE TABLE unclassified_input(value TEXT)");
    const untouched = source.serialize();
    await expect(
      left.open("complete-source.db", source, {
        databaseName: "complete-source.db",
        connectionId: "left",
      })
    ).rejects.toBeInstanceOf(MainReplicationNotReady);
    expect(source.serialize().equals(untouched)).toBe(true);
    await expect(
      requestDesktopReplicaRegistration({
        database: source,
        generation: "complete-source",
        locationId: "complete-source-location",
        registrations: secrets.registrations,
        enrollment: { initialization: "create", providerId: request.providerId },
        check: () => undefined,
      })
    ).rejects.toBeInstanceOf(MainReplicationNotReady);
    expect(await secrets.registrations.readGeneration("complete-source")).toBeUndefined();
    expect(source.serialize().equals(untouched)).toBe(true);
    source.exec("DROP TABLE unclassified_input");
    // 普通连接最初使用number，首次准备接管后会使用bigint，不能误报结构变化。
    source.defaultSafeIntegers(false);
    sourceHost.databases.set("complete-source.db", source);
    await expect(
      prepareLibraryResourceReference(
        { db: source, name: "complete-source.db" },
        missingResource,
        value => value,
        () => undefined
      )
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      prepareLibraryResourceReference(
        { db: source, name: "complete-source.db" },
        externalResource,
        value => value,
        () => undefined
      )
    ).rejects.toThrow();
    expect(source.prepare("SELECT 1 FROM resource_blobs").get()).toBeUndefined();
    const enroll = (
      database: Database.Database,
      generation: string,
      enrollment: Parameters<typeof requestDesktopReplicaRegistration>[0]["enrollment"]
    ) =>
      requestDesktopReplicaRegistration({
        database,
        generation,
        locationId: `${generation}-location`,
        enrollment,
        registrations: secrets.registrations,
        check: () => undefined,
      });
    const restore = (
      name: string,
      database: Database.Database,
      generation: string,
      host: DesktopReplicaHost
    ) =>
      restoreDesktopReplicaRegistration({
        name,
        database,
        generation,
        host,
        registrations: secrets.registrations,
        resourceDirectory: join(dirname(database.name), "resources"),
        provider: async () => provider,
        assertCurrentSchema: () => assertCurrentMainSchema(database),
      });
    let schemaChecks = 0;
    await expect(
      requestDesktopReplicaRegistration({
        database: source,
        generation: "complete-source",
        locationId: "complete-source-location",
        registrations: secrets.registrations,
        enrollment: { initialization: "create", providerId: request.providerId },
        check: () => {
          if (++schemaChecks === 2)
            source.exec("CREATE TABLE unexpected_schema_change(value TEXT)");
        },
      })
    ).rejects.toThrow("REPLICA_PROFILE_CHANGED");
    source.exec("DROP TABLE unexpected_schema_change");
    const requested = await enroll(source, "complete-source", {
      initialization: "create",
      providerId: request.providerId,
    });
    expect(source.prepare("SELECT state_hash FROM content_document_states").get()).toMatchObject({
      state_hash: expect.any(String),
    });
    expect(readFileSync(coldResource).equals(coldBytes)).toBe(true);
    const chunk = source.prepare(
      "SELECT id FROM resource_blobs WHERE json_extract(manifest,'$.chunks[0].sha256')=?"
    );
    expect(chunk.get(bytesHash(coldBytes))).toMatchObject({ id: expect.any(String) });
    expect(chunk.get(bytesHash(externalBytes))).toBeUndefined();
    const missing = source
      .prepare(
        "SELECT id,manifest FROM resource_blobs WHERE json_extract(manifest,'$.reason')='legacy-original-missing'"
      )
      .get() as { id: string; manifest: string };
    expect(JSON.parse(missing.manifest)).toMatchObject({
      sourceId: "complete-source",
      referenceHash: bytesHash(new TextEncoder().encode(missingResource)),
      reason: "legacy-original-missing",
    });
    expect(readFileSync(externalResource)).toEqual(externalBytes);
    const findUnresolved = source
      .prepare(
        "SELECT id FROM resource_blobs WHERE json_extract(manifest,'$.reason')='legacy-source-unresolved' AND json_extract(manifest,'$.referenceHash')=?"
      )
      .pluck();
    const unresolved = [unresolvedResource, externalResource, absentExternalResource].map(url => {
      const id = findUnresolved.get(bytesHash(new TextEncoder().encode(url)));
      expect(id).toEqual(expect.any(String));
      return id;
    });
    const preservedBody = (
      source
        .prepare(
          "SELECT id FROM recovery_records WHERE reason_code='legacy-resource-original-missing' AND table_name IN('contents','content_document_blocks')"
        )
        .pluck()
        .all() as string[]
    )
      .map(id =>
        new RecoveryRowStore(
          source,
          "complete-source",
          new Set(["contents", "content_document_blocks"])
        ).read(id)
      )
      .map(record => record.values[record.header.columns.findIndex(c => c.name === "content")]);
    for (const raw of originalBodyBytes)
      expect(preservedBody).toContainEqual({
        type: "text",
        bytes: new Uint8Array(Buffer.from(raw)),
      });
    await restore("complete-source.db", source, "complete-source", left);
    const managed = await left.open("complete-source.db", source, {
      databaseName: "complete-source.db",
      connectionId: "left",
    });
    sourceHost.databases.set("complete-source.db", managed);
    await left.start("complete-source.db");
    const active = await secrets.registrations.read(requested);
    if (!active) throw new Error("complete source registration absent");
    await enroll(target, "complete-target", {
      initialization: "join",
      providerId: request.providerId,
      pairing: replicaPairing(active),
    });
    await restore("complete-target.db", target, "complete-target", right);
    const received = await right.open("complete-target.db", target, {
      databaseName: "complete-target.db",
      connectionId: "right",
    });
    sourceHost.databases.set("complete-target.db", received);
    await right.start("complete-target.db");
    const receivedState = received
      .prepare("SELECT state FROM content_document_states JOIN cards USING(content_id)")
      .pluck()
      .get() as Buffer;
    expect(Buffer.from(readDocumentState(receivedState)).includes(externalResource)).toBe(false);
    for (const connection of [managed, received]) {
      const bodies = connection
        .prepare("SELECT s.content FROM content_snapshots s JOIN cards c ON c.content_id=s.id")
        .pluck()
        .all()
        .join("\n");
      expect(bodies).toContain(coldText);
      for (const id of unresolved) expect(bodies).toContain(`tau-resource:${id}`);
      expect(bodies).not.toContain(externalResource);
      expect(bodies).toContain(`tau-resource:${missing.id}`);
      expect(
        connection.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck().get(missing.id)
      ).toBe(missing.manifest);
      expect(
        connection.prepare("SELECT 1 FROM resource_local_files WHERE blob_id=?").get(missing.id)
      ).toBeUndefined();
    }
    await expect(
      new ReplicaResourceFiles(
        { driver: { db: received }, write: body => received.transaction(() => body(received))() },
        join(dirname(targetFile), "resources")
      ).resolve(`tau-resource:${missing.id}`)
    ).rejects.toThrow("RESOURCE_ORIGINAL_UNAVAILABLE");
    const item = managed.transaction(() => {
      const group = TodoGroupTable.createGroup(managed, { title: "组合分组" });
      if (!group) throw new Error("group creation failed");
      return TodoItemTable.createItem(managed, { groupId: group.id, title: "组合任务" });
    })();
    const deck = managed.transaction(() =>
      FlashcardTable.createDeck(managed, { name: "组合测验" })
    )();
    await FlashcardTable.getListenEvents()["flashcard:import-quiz"](managed, {
      targetDeck: { kind: "existing", deckId: deck.id },
      cards: [
        {
          type: "qa",
          ...question,
          sourceQuizItemId: 7001,
          data: { answer: "实际答案" },
        },
      ],
    });
    await left.start("complete-source.db");
    await right.start("complete-target.db");
    const receivedDeck = FlashcardTable.listDecks(received).find(item => item.name === "组合测验");
    if (!receivedDeck) throw new Error("imported deck absent");
    const imported = FlashcardTable.listFlashcards(received, { deckId: receivedDeck.id });
    expect(imported.map(card => card.data.answer)).toEqual(["实际答案"]);
    expect(JSON.stringify(imported[0].prompt)).toContain("实际导入题干");
    const remoteQuestion = received.prepare("SELECT id FROM vl_quiz_item").pluck().get() as number;
    expect(remoteQuestion).not.toBe(7001);
    expect(imported[0].sourceQuizItemId).toBe(remoteQuestion);
    const repeated = await FlashcardTable.getListenEvents()["flashcard:import-quiz"](received, {
      targetDeck: { kind: "existing", deckId: receivedDeck.id },
      cards: [
        { ...question, type: "qa", sourceQuizItemId: remoteQuestion, data: { answer: "实际答案" } },
      ],
    });
    expect(repeated.importedIds).toEqual([]);
    expect(repeated.skippedCount).toBe(1);
    managed.transaction(() =>
      source
        .prepare(
          "INSERT INTO vl_quiz_item(id,quiz_set_id,type,prompt,prompt_contracts,detail,detail_contracts,data,create_time,update_time) VALUES(7002,82,'qa',?,?,'[]','{}','{}',2,2)"
        )
        .run(JSON.stringify(question.prompt), JSON.stringify(question.promptContracts))
    )();
    await left.start("complete-source.db");
    await right.start("complete-target.db");
    const concurrentQuestion = received
      .prepare("SELECT id FROM vl_quiz_item WHERE create_time=2")
      .pluck()
      .get() as number;
    await left.pause("complete-source.db");
    await right.pause("complete-target.db");
    const originalInputs: { id: string; payload: Buffer }[] = [];
    for (const [db, deckId, sourceQuizItemId, answer] of [
      [managed, deck.id, 7002, "并发答案A"],
      [received, receivedDeck.id, concurrentQuestion, "并发答案B"],
    ] as const) {
      const previous = new Set(db.prepare("SELECT id FROM replica_events").pluck().all());
      await FlashcardTable.getListenEvents()["flashcard:import-quiz"](db, {
        targetDeck: { kind: "existing", deckId },
        cards: [{ ...question, sourceQuizItemId, type: "qa", data: { answer } }],
      });
      const added = (
        db.prepare("SELECT id,payload FROM replica_events").all() as {
          id: string;
          payload: Buffer;
        }[]
      ).filter(row => !previous.has(row.id));
      expect(added.length).toBeGreaterThan(0);
      originalInputs.push(...added);
    }
    await left.start("complete-source.db");
    await right.start("complete-target.db");
    await left.start("complete-source.db");
    for (const [host, name] of [
      [left, "complete-source.db"],
      [right, "complete-target.db"],
    ] as const)
      expect(host.status(name)).toMatchObject({ phase: "idle", backlog: { conflict: true } });
    for (const db of [managed, received])
      for (const event of originalInputs) {
        const raw = db
          .prepare("SELECT payload FROM replica_events WHERE id=?")
          .pluck()
          .get(event.id) as Buffer;
        expect(raw.equals(event.payload)).toBe(true);
      }
    const answers = [managed, received].map(db =>
      FlashcardTable.listFlashcards(db, {
        deckId: db === managed ? deck.id : receivedDeck.id,
      })
        .filter(card => card.data.answer?.startsWith("并发答案"))
        .map(card => card.data.answer)
    );
    expect(answers[0]).toHaveLength(1);
    expect(answers[1]).toEqual(answers[0]);
    const remote = received
      .prepare("SELECT id FROM todo_item WHERE title=?")
      .pluck()
      .get("组合任务") as number;
    expect(typeof remote).toBe("number");
    received.transaction(() =>
      TodoItemTable.toggleCompleteCascade(received, { id: remote, isCompleted: true })
    )();
    received.transaction(() =>
      received.prepare("DELETE FROM vl_quiz_item WHERE id=?").run(remoteQuestion)
    )();
    await right.start("complete-target.db");
    await left.start("complete-source.db");
    for (const [host, name] of [
      [left, "complete-source.db"],
      [right, "complete-target.db"],
    ] as const)
      expect(host.status(name)).toMatchObject({ phase: "idle", backlog: { conflict: true } });
    expect(
      managed.prepare("SELECT is_completed FROM todo_item WHERE id=?").pluck().get(item.id)
    ).toBe(1);
    const retained = FlashcardTable.listFlashcards(managed, { deckId: deck.id });
    expect(retained.find(card => card.data.answer === "实际答案")?.sourceQuizItemId).toBeNull();
    for (const db of [managed, received]) {
      expect(
        db
          .prepare(
            "SELECT g.title FROM todo_item i JOIN todo_group g ON g.id=i.group_id WHERE i.title=?"
          )
          .pluck()
          .get("组合任务")
      ).toBe("组合分组");
      expect(db.pragma("foreign_key_check")).toEqual([]);
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
    }
    const confirmed = await secrets.registrations.readGeneration("complete-source");
    expect(confirmed).toMatchObject({
      sourceId: "complete-source",
      actor: active.actor,
      phase: "active",
    });
    expect(puts.length).toBeGreaterThan(0);
    const published = relay.objects();
    await left.close("complete-source.db");
    source.close();
    const reopened = new Database(sourceFile);
    const cold = puts.length;
    try {
      sourceHost.databases.set("complete-source.db", reopened);
      await restore("complete-source.db", reopened, "complete-source", left);
      const current = await left.open("complete-source.db", reopened, {
        databaseName: "complete-source.db",
        connectionId: "reopened-left",
      });
      sourceHost.databases.set("complete-source.db", current);
      await left.start("complete-source.db");
      expect(left.status("complete-source.db")).toMatchObject({
        phase: "idle",
        backlog: { conflict: true },
      });
      expect(await secrets.registrations.readGeneration("complete-source")).toEqual(confirmed);
      expect(puts.slice(cold)).toEqual([]);
      expect(relay.objects()).toEqual(published);
      for (const event of originalInputs) {
        const raw = current
          .prepare("SELECT payload FROM replica_events WHERE id=?")
          .pluck()
          .get(event.id) as Buffer;
        expect(raw.equals(event.payload)).toBe(true);
      }
    } finally {
      await left.close("complete-source.db");
      if (reopened.open) reopened.close();
    }
  } finally {
    await right.close("complete-target.db");
    await left.close("complete-source.db");
    runtime.shutdown();
    if (cache.db.open) cache.db.close();
    if (target.open) target.close();
    if (source.open) source.close();
  }
}, 20000);

it("空桌面目标沿普通配对登记原子取得来源身份，原基线与后续增量分别保留", async () => {
  const f = fixture(),
    secrets = f.open(),
    db = new Database(join(f.directory, "pair-source.db")),
    target = new Database(join(f.directory, "pair-target.db"));
  db.exec(MAIN_SQL);
  target.exec(MAIN_SQL);
  db.exec(
    "INSERT INTO library_identity VALUES(1,'paired-source','paired-base',NULL,11);INSERT INTO home_panel_layout VALUES('original',7,0,1),('edited',2,0,1)"
  );
  const policies: Record<string, TablePolicy> = Object.fromEntries(
    readReplicationCatalog(db).map(table => [table.name, { scope: "local" }])
  );
  policies.library_identity = libraryIdentityReplicationPolicy;
  policies.home_panel_layout = {};
  const enroll = (
    database: Database.Database,
    generation: string,
    enrollment: Parameters<typeof requestDesktopReplicaRegistration>[0]["enrollment"],
    select?: () => Record<string, TablePolicy>
  ) =>
    requestDesktopReplicaRegistration({
      database,
      generation,
      locationId: `${generation}-location`,
      enrollment,
      registrations: secrets.registrations,
      check: () => undefined,
      policies: select,
    });
  const sourceIntent = await enroll(
    db,
    "pair-left",
    { initialization: "create", providerId: request.providerId },
    () => policies
  );
  const relay = await startLocalReplicaRelay({ database: join(f.directory, "pair-relay.db") });
  relays.push(relay);
  const host = new DesktopReplicaHost(() => undefined),
    right = new DesktopReplicaHost(() => undefined);
  hosts.push({ host, name: "source.db" }, { host: right, name: "target.db" });
  const restore = (
    database: Database.Database,
    generation: string,
    name: string,
    instance: DesktopReplicaHost
  ) =>
    restoreDesktopReplicaRegistration({
      name,
      database,
      generation,
      registrations: secrets.registrations,
      host: instance,
      resourceDirectory: join(f.directory, "resources"),
      assertCurrentSchema: () => undefined,
      policies: () => policies,
      provider: async () => new LoopbackReplicaProvider(relay.url, relay.token),
    });
  try {
    await restore(db, "pair-left", "source.db", host);
    expect((await recoverMainReplicaProfile(db, sourceIntent.profileHash)).hash).toBe(
      sourceIntent.profileHash
    );
    await host.open("source.db", db, { databaseName: "source.db", connectionId: "pair-source" });
    await host.start("source.db");
    const active = await secrets.registrations.read(sourceIntent);
    if (!active) throw new Error("source intent disappeared");
    const enrollment = {
      initialization: "join" as const,
      providerId: request.providerId,
      pairing: replicaPairing(active),
    };
    const untouched = target.serialize();
    await expect(enroll(target, "pair-right", enrollment)).rejects.toThrow(
      "REPLICA_PROFILE_CHANGED"
    );
    expect(target.serialize().equals(untouched)).toBe(true);
    expect(await secrets.registrations.readGeneration("pair-right")).toBeUndefined();
    await expect(
      enroll(
        target,
        "pair-right",
        {
          ...enrollment,
          pairing: canonicalJson({
            ...readReplicaPairing(enrollment.pairing),
            profileHash: "0".repeat(64),
          }),
        },
        () => policies
      )
    ).rejects.toThrow("REPLICA_PROFILE_CHANGED");
    expect(await secrets.registrations.readGeneration("pair-right")).toBeUndefined();
    expect(target.serialize().equals(untouched)).toBe(true);
    const joining = await enroll(target, "pair-right", enrollment, () => policies);
    expect(target.prepare("SELECT * FROM library_identity").all()).toEqual([]);
    expect(await secrets.registrations.readGeneration("pair-right")).toEqual(joining);
    await restore(target, "pair-right", "target.db", right);
    const managed = await right.open("target.db", target, {
      databaseName: "target.db",
      connectionId: "pair-target",
    });
    await right.start("target.db");
    const beforeIdempotentRequest = target.serialize();
    const repeated = await enroll(managed, "pair-right", enrollment, () => policies);
    expect(repeated.actor).toBe(joining.actor);
    expect(target.serialize().equals(beforeIdempotentRequest)).toBe(true);
    expect(target.prepare("SELECT * FROM library_identity").all()).toEqual(
      db.prepare("SELECT * FROM library_identity").all()
    );
    managed.prepare("UPDATE home_panel_layout SET hidden=1 WHERE panel_id='edited'").run();
    await right.start("target.db");
    await host.start("source.db");
    await right.start("target.db");
    for (const database of [db, target]) {
      expect(
        database
          .prepare("SELECT panel_id,sort,hidden FROM home_panel_layout ORDER BY panel_id")
          .all()
      ).toEqual([
        { panel_id: "edited", sort: 2n, hidden: 1n },
        { panel_id: "original", sort: 7n, hidden: 0n },
      ]);
      expect(
        database.prepare("SELECT source_id,baseline_id,create_time FROM library_identity").get()
      ).toEqual({ source_id: "paired-source", baseline_id: "paired-base", create_time: 11n });
    }
    const confirmed = await secrets.registrations.readGeneration("pair-right");
    expect(confirmed).toMatchObject({ actor: joining.actor, epoch: active.epoch, phase: "active" });
  } finally {
    await right.close("target.db");
    await host.close("source.db");
    if (target.open) target.close();
    if (db.open) db.close();
  }
});

it("实际基线确认失败可沿原身份重开，暂停与冷重开只发送新增事实", async () => {
  const directory =
    process.env.TAU_REPLICA_REGISTRATION_STRESS === "1"
      ? resolve("../../output/replica-business/registered-host", randomUUID())
      : undefined;
  const f = fixture(directory),
    secrets = f.open(),
    published: string[] = [];
  const publications: { actor: string; name: string }[] = [];
  const freeze = (name: string, database: Database.Database) => {
    if (directory) database.prepare("VACUUM INTO ?").run(join(directory, name));
  };
  const db = (name: string) => {
    const value = new Database(join(f.directory, name));
    value.exec(MAIN_SQL);
    value
      .prepare(
        "INSERT OR IGNORE INTO library_identity VALUES(1,'registered-library','original-baseline',NULL,1)"
      )
      .run();
    return value;
  };
  const source = db("source.db");
  source.exec("INSERT INTO home_panel_layout VALUES('protected',0,0,1),('edited',1,0,1)");
  const policies = (catalog: readonly TableDefinition[]) =>
    Object.fromEntries(
      catalog.map(table => [
        table.name,
        table.name === "home_panel_layout" ? {} : { scope: "local" },
      ])
    ) as Record<string, TablePolicy>;
  const profile = await compileReplicationProfile(
    readReplicationCatalog(source),
    { ...policies(readReplicationCatalog(source)), ...replicaMetadataPolicies },
    async bytes => bytesHash(bytes)
  );
  let registered = await secrets.registrations.request(
    {
      sourceId: "registered-library",
      generation: "left-local",
      profileHash: profile.hash,
      schemaRevision: SCHEMA_REVISION,
      hasReplicaMaterial: false,
    },
    request
  );
  const scope = registered;
  let opens = 0;
  const relay = await startLocalReplicaRelay({ database: join(f.directory, "relay.db") });
  relays.push(relay);
  const host = new DesktopReplicaHost(() => undefined);
  hosts.push({ host, name: "data.db" });
  const restore = async (
    name: string,
    database: Database.Database,
    generation: string,
    targetHost = host
  ) =>
    restoreDesktopReplicaRegistration({
      name,
      database,
      generation,
      registrations: secrets.registrations,
      host: targetHost,
      resourceDirectory: f.directory,
      policies,
      assertCurrentSchema: () => {
        if (!database.prepare("SELECT 1 FROM sqlite_schema WHERE name='resource_blobs'").get())
          throw new Error("fixture schema incomplete");
      },
      provider: async registration => {
        opens++;
        const provider = new LoopbackReplicaProvider(relay.url, relay.token);
        return new Proxy(provider, {
          get(target, key) {
            const value = Reflect.get(target, key, target);
            if (key === "putImmutable")
              return async (name: string, bytes: Uint8Array) => {
                expect((await secrets.registrations.read(registration))?.phase).toBe("active");
                published.push(name);
                publications.push({ actor: registration.actor, name });
                return target.putImmutable(name, bytes);
              };
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    });
  // 基线已耐久而安全存储确认失败：下一次开库必须恢复原基线，不能再造actor。
  secrets
    .database()
    .exec(
      "CREATE TRIGGER fail_ack BEFORE INSERT ON secrets BEGIN SELECT RAISE(ABORT,'fixture ready ack');END"
    );
  await restore("data.db", source, "left-local");
  await expect(
    host.open("data.db", source, { databaseName: "data.db", connectionId: "left" })
  ).rejects.toThrow("fixture ready ack");
  expect(opens).toBe(0);
  if (directory) {
    const failed = new Database(join(directory, "source.db"), { readonly: true });
    try {
      freeze("ack-failed.db", failed);
    } finally {
      failed.close();
    }
  }
  // 确认失败后原连接仍负责离线捕获，关闭它才是一次真实的重开。
  const offline = replicaDatabaseConnection(source);
  offline.prepare("UPDATE home_panel_layout SET sort=9 WHERE panel_id='edited'").run();
  const pending = offline.prepare("SELECT event_id FROM replica_outbox").pluck().get();
  expect(typeof pending).toBe("string");
  const checkpoint = offline.prepare("SELECT checkpoint FROM replica_state").pluck().get();
  expect(opens).toBe(0);
  await host.close("data.db");
  secrets.database().exec("DROP TRIGGER fail_ack");
  registered = await secrets.registrations.update(registered, { enabled: false });
  const reopened = new Database(join(f.directory, "source.db"), { fileMustExist: true });
  await restore("data.db", reopened, "left-local");
  const managed = await host.open("data.db", reopened, {
    databaseName: "data.db",
    connectionId: "left",
  });
  await host.start("data.db");
  expect(opens).toBe(0);
  freeze("before-network.db", reopened);
  expect(managed.prepare("SELECT event_id FROM replica_outbox").pluck().all()).toEqual([pending]);
  expect(
    managed.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='edited'").pluck().get()
  ).toBe(9);
  expect(managed.prepare("SELECT checkpoint FROM replica_state").pluck().get()).toEqual(checkpoint);
  const active = await secrets.registrations.read(scope);
  if (!active) throw new Error("fixture registration missing after baseline confirmation");
  expect(active.phase).toBe("active");
  expect(active.actor).toBe(scope.actor);
  freeze("paused.db", reopened);
  registered = await secrets.registrations.update(active, { enabled: true });
  await host.start("data.db");
  const target = db("target.db"),
    right = new DesktopReplicaHost(() => undefined);
  hosts.push({ host: right, name: "target.db" });
  await secrets.registrations.request(
    {
      sourceId: scope.sourceId,
      generation: "right-local",
      profileHash: profile.hash,
      schemaRevision: SCHEMA_REVISION,
      hasReplicaMaterial: false,
    },
    { providerId: request.providerId, initialization: "join", epoch: scope.epoch }
  );
  await restore("target.db", target, "right-local", right);
  const receiving = await right.open("target.db", target, {
    databaseName: "target.db",
    connectionId: "right",
  });
  await right.start("target.db");
  expect(
    receiving.prepare("SELECT panel_id,sort FROM home_panel_layout ORDER BY panel_id").all()
  ).toEqual([
    { panel_id: "edited", sort: 9 },
    { panel_id: "protected", sort: 0 },
  ]);
  const beforePause = published.filter(name => name.includes("/events/")).length;
  registered = await secrets.registrations.update(registered, { enabled: false });
  await host.start("data.db");
  expect(managed.open).toBe(true);
  managed.prepare("UPDATE home_panel_layout SET sort=12 WHERE panel_id='edited'").run();
  registered = await secrets.registrations.update(registered, { enabled: true });
  await host.start("data.db");
  await right.start("target.db");
  expect(
    receiving.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='edited'").pluck().get()
  ).toBe(12);
  const newNames = published.filter(name => name.includes("/events/")).slice(beforePause);
  expect(newNames.length).toBeGreaterThan(0);
  expect(new Set(published.filter(name => name.includes("/events/"))).size).toBe(
    published.filter(name => name.includes("/events/")).length
  );
  expect(managed.prepare("SELECT count(*) FROM replica_events").pluck().get()).toBe(2);
  freeze("before-cold.db", reopened);
  await host.close("data.db");
  const coldHost = new DesktopReplicaHost(() => undefined);
  hosts.push({ host: coldHost, name: "data.db" });
  const coldRaw = new Database(join(f.directory, "source.db"), { fileMustExist: true });
  await restore("data.db", coldRaw, "left-local", coldHost);
  const cold = await coldHost.open("data.db", coldRaw, {
    databaseName: "data.db",
    connectionId: "left-reopened",
  });
  const beforeCold = publications.filter(
    item => item.name.includes("/events/") || item.name.includes("/checkpoint")
  ).length;
  await coldHost.start("data.db");
  expect(
    publications
      .filter(item => item.name.includes("/events/") || item.name.includes("/checkpoint"))
      .slice(beforeCold)
  ).toEqual([]);
  expect(cold.prepare("SELECT actor_id FROM replica_state").pluck().get()).toBe(scope.actor);
  const coldCheckpoint = JSON.parse(
    Buffer.from(
      cold.prepare("SELECT checkpoint FROM replica_state").pluck().get() as Uint8Array
    ).toString()
  );
  const { publicationReceipt, ...originalCheckpoint } = coldCheckpoint;
  expect(Buffer.from(canonicalJson(originalCheckpoint))).toEqual(checkpoint);
  expect(publicationReceipt).toMatchObject({ version: 1 });
  freeze("after-cold.db", coldRaw);
  cold.prepare("UPDATE home_panel_layout SET sort=15 WHERE panel_id='edited'").run();
  await coldHost.start("data.db");
  await right.start("target.db");
  expect(
    receiving.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='edited'").pluck().get()
  ).toBe(15);
  expect(
    publications.filter(item => item.name.includes("/events/")).slice(beforePause)
  ).toHaveLength(2);
  expect(new Set(published.filter(name => name.includes("/events/"))).size).toBe(
    published.filter(name => name.includes("/events/")).length
  );
  if (directory) {
    for (const [name, database] of [
      ["final-source.db", coldRaw],
      ["final-target.db", target],
    ] as const)
      database.prepare("VACUUM INTO ?").run(join(directory, name));
    writeFileSync(
      join(directory, "summary.json"),
      JSON.stringify({ directory, scope, registered, published, publications, opens }, null, 2)
    );
    console.info(`[registered-host] ${directory}`);
  }
});

it("普通主库门禁、旧队列缺登记和active基线缺失均在恢复前拒绝且不改写材料", async () => {
  for (const legacy of [
    "CREATE TABLE replica_legacy_outbox(payload BLOB);INSERT INTO replica_legacy_outbox VALUES(x'00FF80')",
    "DROP TABLE replica_install_context;CREATE TABLE replica_install_context(id TEXT PRIMARY KEY,active INTEGER);INSERT INTO replica_install_context VALUES('main',NULL)",
  ]) {
    const missingSource = new Database(":memory:");
    try {
      missingSource.exec(MAIN_SQL);
      missingSource.exec(legacy);
      const original = missingSource.serialize();
      expect(() => ContentIdentityTable.establishBaseline(missingSource)).toThrow(
        "REPLICA_SOURCE_RECOVERY_REQUIRED"
      );
      expect(missingSource.serialize().equals(original)).toBe(true);
    } finally {
      missingSource.close();
    }
  }
  const oldCapture = new Database(":memory:");
  try {
    oldCapture.exec(MAIN_SQL);
    oldCapture.exec(
      "INSERT INTO library_identity VALUES(1,'capture-only','original',NULL,1);INSERT INTO replica_capture_state VALUES('main','{}',0)"
    );
    const original = oldCapture.serialize();
    await expect(
      inspectMainReplicaRegistration(oldCapture, "capture-local", fixture().open().registrations)
    ).rejects.toThrow("REPLICA_REGISTRATION_MIGRATION_REQUIRED");
    expect(oldCapture.serialize().equals(original)).toBe(true);
  } finally {
    oldCapture.close();
  }

  const f = fixture(),
    secrets = f.open(),
    database = new Database(":memory:");
  try {
    database.exec(MAIN_SQL);
    database.exec("INSERT INTO library_identity VALUES(1,'library','baseline',NULL,1)");
    await secrets.registrations.request(library, request);
    const before = database.serialize();
    await expect(
      inspectMainReplicaRegistration(database, library.generation, secrets.registrations)
    ).rejects.toThrow("REPLICA_PROFILE_PATH_INVALID");
    expect(database.serialize().equals(before)).toBe(true);
    const selected = (catalog: readonly TableDefinition[]) =>
      Object.fromEntries(
        catalog.map(table => [
          table.name,
          table.name === "home_panel_layout" ? {} : { scope: "local" },
        ])
      ) as Record<string, TablePolicy>;
    const profile = await compileReplicationProfile(
      readReplicationCatalog(database),
      { ...selected(readReplicationCatalog(database)), ...replicaMetadataPolicies },
      async bytes => bytesHash(bytes)
    );
    const active = await secrets.registrations.request(
      { ...library, generation: "active-local", profileHash: profile.hash },
      request
    );
    await secrets.registrations.update(active, { phase: "active" });
    await expect(
      inspectMainReplicaRegistration(database, "active-local", secrets.registrations, selected)
    ).rejects.toThrow("REPLICA_REGISTRATION_MIGRATION_REQUIRED");
    expect(database.serialize().equals(before)).toBe(true);
    database
      .prepare(
        "INSERT INTO replica_capture_batches(id,transaction_id,configuration,byte_length,part_count,payload_hash) VALUES(1,'old','{}',1,1,?)"
      )
      .run("c".repeat(64));
    database
      .prepare("INSERT INTO replica_capture_parts(batch_id,part,bytes,sha256) VALUES(1,0,x'01',?)")
      .run("c".repeat(64));
    const queued = database.serialize();
    await expect(
      inspectMainReplicaRegistration(database, "copied-local", secrets.registrations)
    ).rejects.toThrow("REPLICA_REGISTRATION_MIGRATION_REQUIRED");
    expect(database.serialize().equals(queued)).toBe(true);
  } finally {
    database.close();
  }
});

it("登记确认语句或实际COMMIT失败时保留原密文和意图，重开沿同一身份完成确认", async () => {
  const f = fixture(),
    first = f.open(),
    registration = await first.registrations.request(library, request);
  const db = first.database(),
    key = replicaRegistrationKey(library);
  const bytes = () =>
    db.prepare("SELECT value FROM secrets WHERE workspace=? AND key=?").pluck().get(workspace, key);
  const original = bytes();
  db.exec(
    "CREATE TRIGGER fail_registration BEFORE INSERT ON secrets BEGIN SELECT RAISE(ABORT,'registration statement fault');END"
  );
  await expect(first.registrations.update(registration, { phase: "active" })).rejects.toThrow(
    "registration statement fault"
  );
  expect(bytes()).toEqual(original);
  expect(await first.registrations.read(library)).toEqual(registration);
  db.exec("DROP TRIGGER fail_registration");
  db.exec("CREATE TABLE original_secret(value BLOB)");
  db.prepare("INSERT INTO original_secret VALUES(?)").run(original);
  db.exec(
    "CREATE TRIGGER rewrite_registration AFTER INSERT ON secrets BEGIN UPDATE secrets SET value=(SELECT value FROM original_secret);END"
  );
  await expect(first.registrations.update(registration, { phase: "active" })).rejects.toThrow(
    "安全存储写入核验失败"
  );
  expect(bytes()).toEqual(original);
  db.exec(
    "DROP TRIGGER rewrite_registration;CREATE TABLE guard_parent(id INTEGER PRIMARY KEY);CREATE TABLE commit_guard(id INTEGER PRIMARY KEY,parent_id INTEGER REFERENCES guard_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TRIGGER fail_registration_commit AFTER INSERT ON secrets BEGIN INSERT INTO commit_guard VALUES(1,99);END"
  );
  await expect(first.registrations.update(registration, { phase: "active" })).rejects.toMatchObject(
    { code: "SQLITE_CONSTRAINT_FOREIGNKEY" }
  );
  expect(bytes()).toEqual(original);
  expect(db.prepare("SELECT * FROM commit_guard").all()).toEqual([]);
  db.exec("DROP TRIGGER fail_registration_commit");
  first.store.close();
  const restored = f.open();
  expect(await restored.registrations.read(library)).toEqual(registration);
  const active = await restored.registrations.update(registration, { phase: "active" });
  expect(active.actor).toBe(registration.actor);
  expect(active.epoch).toBe(registration.epoch);
  expect(active.phase).toBe("active");
  await expect(restored.registrations.request(library, request)).rejects.toThrow(
    "REPLICA_REGISTRATION_MIGRATION_REQUIRED"
  );
  expect(await restored.registrations.read(library)).toEqual(active);
});

it("不可解密、损坏或结构不匹配的登记与无登记旧日志都拒绝重新分配身份", async () => {
  const f = fixture(),
    current = f.open(),
    registration = await current.registrations.request(library, request);
  const db = current.database(),
    key = replicaRegistrationKey(library);
  const bytes = () => db.prepare("SELECT value FROM secrets ORDER BY workspace,plugin,key").all();
  const original = bytes();
  f.unavailable(true);
  await expect(current.registrations.request(library, request)).rejects.toThrow(
    "fixture system key unavailable"
  );
  expect(bytes()).toEqual(original);
  f.unavailable(false);
  await expect(
    current.registrations.request({ ...library, profileHash: "b".repeat(64) }, request)
  ).rejects.toThrow("REPLICA_REGISTRATION_MIGRATION_REQUIRED");
  await expect(
    current.registrations.request(
      { ...library, generation: "copied-library", hasReplicaMaterial: true },
      request
    )
  ).rejects.toThrow("REPLICA_REGISTRATION_MIGRATION_REQUIRED");
  expect(bytes()).toEqual(original);
  current.store.set(
    workspace,
    owner,
    key,
    canonicalJson({ ...registration, credential: "unexpected-field" })
  );
  const corrupt = bytes();
  await expect(current.registrations.read(library)).rejects.toThrow("REPLICA_REGISTRATION_CORRUPT");
  await expect(current.registrations.request(library, request)).rejects.toThrow(
    "REPLICA_REGISTRATION_CORRUPT"
  );
  expect(bytes()).toEqual(corrupt);
});

it.each(["普通事实", "独占正文"])(
  "%s：普通登记恢复旧快照并接收自身后续原包后，新写入越过远端序号且原队列不变",
  async kind => {
    const directory = resolve(
      "../../output/replica-business/registration-restore-watermark",
      randomUUID()
    );
    mkdirSync(directory, { recursive: true });
    const f = fixture(directory),
      secrets = f.open(),
      file = join(directory, "source.db"),
      backup = join(directory, "old-snapshot.db");
    const database = new Database(file);
    ensureMainSchema(database);
    database.exec(
      "INSERT INTO library_identity VALUES(1,'restore-watermark','restore-baseline',NULL,1);INSERT INTO schema_meta VALUES('local_generation','restore-generation',1);INSERT INTO home_panel_layout VALUES('original',0,0,1)"
    );
    let privateContentId: number | undefined,
      privateDocumentId: string | undefined,
      privateState: unknown;
    if (kind === "独占正文") {
      const connection = ordinary(database),
        pluginId = "read-only-owner",
        paragraph = await prepareContentContract("host.paragraph", {
          type: "paragraph",
          dataVersion: 1,
          kind: "block",
        }),
        id = PluginEntityTable.reserveId(connection, { databaseName: "source", pluginId });
      const node = {
        type: "paragraph" as const,
        tauContract: paragraph.id,
        children: [{ type: "formatted" as const, text: "旧快照原正文" }],
      };
      const entity = connection.transaction(() => {
        PluginEntityTable.consumeReservation(connection, pluginId, id);
        return PluginEntityTable.insertResolved(
          connection,
          pluginId,
          { kind: "note", key: "private", title: "旧私有正文", meta: {} },
          {
            content: [node],
            contracts: { [paragraph.id]: paragraph.contract },
          },
          id
        );
      })();
      privateContentId = entity.contentId;
      await establishBodyCheckpoint(connection, privateContentId);
      const state = connection
        .prepare(
          "SELECT document_id,state_hash,state FROM content_documents JOIN content_document_states USING(content_id) WHERE content_id=?"
        )
        .get(privateContentId) as { document_id: string; state_hash: string; state: Buffer };
      privateDocumentId = state.document_id;
      privateState = state.state;
      const cache = new CollaborationLocalStore(join(directory, "private-history"));
      captureLibraryHistory(connection, cache, state.document_id, false, undefined, {
        contentId: privateContentId,
        stateHash: state.state_hash,
      });
      expect(new HistoryResourceSets(connection).prepare(state.document_id)).toBe(true);
      cache.db.exec(agentSchema);
      const assets = new CollaborationAssetService(cache, directory, async () => {
          throw new Error("恢复夹具不需要远端凭据");
        }),
        runtime = createLocalContentRuntime(cache, assets);
      sourceHost.runtimes.set("source.db", runtime);
      recoveryCleanups.push(() => {
        runtime.shutdown();
        if (cache.db.open) cache.db.close();
      });
      connection.exec(
        "INSERT INTO operation(operation_time,operation_id,operation_content_type,operation_action,subject) SELECT operation_time,operation_id,operation_content_type,operation_action,subject FROM operation ORDER BY id LIMIT 1"
      );
      connection.exec("UPDATE plugin_entities SET meta=CAST(X'FFFE' AS TEXT)");
      confirmPluginStorageReadOnly(connection, [pluginId]);
    }
    const policies = (catalog: readonly TableDefinition[]) =>
      kind === "独占正文"
        ? auditMainReplicationCatalog(catalog).policies
        : (Object.fromEntries(
            catalog.map(table => [
              table.name,
              table.name === "home_panel_layout" ? {} : { scope: "local" },
            ])
          ) as Record<string, TablePolicy>);
    const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
    relays.push(relay);
    const actual = new LoopbackReplicaProvider(relay.url, relay.token),
      puts: string[] = [];
    const provider = {
      get: actual.get.bind(actual),
      list: actual.list.bind(actual),
      changes: actual.changes.bind(actual),
      async putImmutable(name: string, bytes: Uint8Array) {
        puts.push(name);
        await actual.putImmutable(name, bytes);
      },
    };
    sourceHost.databases.set("source.db", database);
    const requested = await requestDesktopReplicaRegistration({
      database,
      generation: "restore-generation",
      locationId: "restore-location",
      registrations: secrets.registrations,
      enrollment: { initialization: "create", providerId: request.providerId },
      policies,
      check: () => undefined,
    });
    const originalHost = new DesktopReplicaHost(() => undefined),
      restoredHost = new DesktopReplicaHost(() => undefined);
    hosts.push(
      { host: originalHost, name: "source.db" },
      { host: restoredHost, name: "restored.db" }
    );
    const restore = (name: string, database: Database.Database, host: DesktopReplicaHost) => {
      sourceHost.databases.set(name, database);
      const runtime = sourceHost.runtimes.get("source.db");
      if (runtime) sourceHost.runtimes.set(name, runtime);
      return restoreDesktopReplicaRegistration({
        name,
        database,
        generation: "restore-generation",
        registrations: secrets.registrations,
        host,
        policies,
        resourceDirectory: join(directory, "resources"),
        assertCurrentSchema: () => assertCurrentMainSchema(database),
        provider: async () => provider,
      });
    };
    let restored: Database.Database | undefined, reopenedSource: Database.Database | undefined;
    try {
      await restore("source.db", database, originalHost);
      const local = await originalHost.open("source.db", database, {
        databaseName: "source.db",
        connectionId: "original",
      });
      await originalHost.pause("source.db");
      local.prepare("UPDATE home_panel_layout SET hidden=1 WHERE panel_id='original'").run();
      const oldEvents = database.prepare("SELECT id,payload FROM replica_events ORDER BY id").all(),
        oldOutbox = database.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").all();
      expect(oldEvents.length).toBeGreaterThan(0);
      expect(oldOutbox.length).toBeGreaterThan(0);
      const snapshotOperations = database
        .prepare(
          "SELECT operation_time,operation_id,operation_content_type,operation_action,subject FROM operation ORDER BY operation_time,id"
        )
        .all();
      await database.backup(backup);
      local.prepare("UPDATE home_panel_layout SET hidden=0 WHERE panel_id='original'").run();
      if (privateContentId !== undefined)
        CardTable.buildCardFromContent(ordinary(local), privateContentId);
      await originalHost.start("source.db");
      const future = database
        .prepare("SELECT CAST(max(sequence) AS TEXT) FROM replica_events WHERE actor=?")
        .pluck()
        .get(requested.actor) as string;
      const published = database.prepare("SELECT id,payload FROM replica_events ORDER BY id").all();
      await originalHost.close("source.db");
      restored = new Database(backup);
      puts.length = 0;
      await restore("restored.db", restored, restoredHost);
      let resumed = await restoredHost.open("restored.db", restored, {
        databaseName: "restored.db",
        connectionId: "restored",
      });
      const beforeReceive = restored
        .prepare("SELECT id,payload FROM replica_events ORDER BY id")
        .all();
      const oldSequence = restored
        .prepare("SELECT CAST(next_sequence AS TEXT) FROM replica_state")
        .pluck()
        .get() as string;
      restored.exec(
        "CREATE TEMP TABLE restore_parent(id INTEGER PRIMARY KEY);CREATE TEMP TABLE restore_child(parent INTEGER REFERENCES restore_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER fail_own_counter AFTER UPDATE OF next_sequence ON main.replica_state WHEN NEW.next_sequence>OLD.next_sequence BEGIN INSERT INTO restore_child VALUES(-1);END"
      );
      await expect(restoredHost.syncNow("restored.db")).rejects.toThrow(
        "FOREIGN KEY constraint failed"
      );
      expect(restored.prepare("SELECT id,payload FROM replica_events ORDER BY id").all()).toEqual(
        beforeReceive
      );
      expect(
        restored.prepare("SELECT CAST(next_sequence AS TEXT) FROM replica_state").pluck().get()
      ).toBe(oldSequence);
      expect(
        restored.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").all()
      ).toEqual(oldOutbox);
      restored.exec(
        "DROP TRIGGER fail_own_counter;DROP TABLE restore_child;DROP TABLE restore_parent"
      );
      if (privateContentId !== undefined) {
        const identities = restored
          .prepare(
            `SELECT * FROM replica_identity ORDER BY ${restored.prepare("SELECT 1 FROM pragma_table_info(\'replica_rows\') WHERE name=\'id\'").get() ? "row_key" : "table_name,global_key,birth"}`
          )
          .all();
        restored.exec(
          "CREATE TEMP TABLE restore_parent(id INTEGER PRIMARY KEY);CREATE TEMP TABLE restore_child(parent INTEGER REFERENCES restore_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER fail_private_install AFTER INSERT ON main.replica_identity WHEN NEW.table_name='contents' BEGIN INSERT INTO restore_child VALUES(-1);END"
        );
        await expect(restoredHost.syncNow("restored.db")).rejects.toThrow(
          "FOREIGN KEY constraint failed"
        );
        expect(
          restored
            .prepare(
              `SELECT * FROM replica_identity ORDER BY ${restored.prepare("SELECT 1 FROM pragma_table_info(\'replica_rows\') WHERE name=\'id\'").get() ? "row_key" : "table_name,global_key,birth"}`
            )
            .all()
        ).toEqual(identities);
        expect(restored.prepare("SELECT count(*) FROM cards").pluck().get()).toBe(0n);
        expect(
          restored
            .prepare("SELECT state FROM content_document_states WHERE content_id=?")
            .pluck()
            .get(privateContentId)
        ).toEqual(privateState);
        restored.exec(
          "DROP TRIGGER fail_private_install;DROP TABLE restore_child;DROP TABLE restore_parent"
        );
      }
      await restoredHost.syncNow("restored.db");
      if (privateContentId !== undefined) {
        expect(
          ordinary(restored)
            .prepare("SELECT content_id FROM content_documents WHERE document_id=?")
            .pluck()
            .get(privateDocumentId)
        ).toBe(privateContentId);
        expect(
          restored
            .prepare("SELECT state FROM content_document_states WHERE content_id=?")
            .pluck()
            .get(privateContentId)
        ).toEqual(privateState);
        expect(ordinary(restored).prepare("SELECT content_id FROM cards").pluck().all()).toEqual([
          privateContentId,
        ]);
        expect(restored.prepare("SELECT count(*) FROM plugin_entities").pluck().get()).toBe(1n);
        expect(
          restored.prepare("SELECT hex(CAST(meta AS BLOB)) FROM plugin_entities").pluck().get()
        ).toBe("FFFE");
        const operations = restored
          .prepare(
            "SELECT operation_time,operation_id,operation_content_type,operation_action,subject FROM operation ORDER BY operation_time,id"
          )
          .all() as { subject: string }[];
        expect(operations).toEqual(snapshotOperations);
      }
      expect(
        Number(
          resumed
            .prepare("SELECT hidden FROM home_panel_layout WHERE panel_id='original'")
            .pluck()
            .get()
        )
      ).toBe(0);
      expect(restored.prepare("SELECT id,payload FROM replica_events ORDER BY id").all()).toEqual(
        published
      );
      expect(puts).toEqual([]);
      expect(
        restored.prepare("SELECT CAST(next_sequence AS TEXT) FROM replica_state").pluck().get()
      ).toBe(future);
      await restoredHost.close("restored.db");
      restored = new Database(backup);
      // 旧构建曾保留自身后续事件却没有推进计数；离线重开仍须避开已经存在的编号。
      restored
        .prepare("UPDATE replica_state SET next_sequence=? WHERE id='main'")
        .run(BigInt(oldSequence));
      await restore("restored.db", restored, restoredHost);
      resumed = await restoredHost.open("restored.db", restored, {
        databaseName: "restored.db",
        connectionId: "legacy-counter",
      });
      resumed.prepare("UPDATE home_panel_layout SET hidden=1 WHERE panel_id='original'").run();
      const next = restored
        .prepare("SELECT CAST(max(sequence) AS TEXT) FROM replica_events WHERE actor=?")
        .pluck()
        .get(requested.actor) as string;
      expect(BigInt(next)).toBe(BigInt(future) + 1n);
      const events = restored.prepare("SELECT id,payload FROM replica_events ORDER BY id").all(),
        outbox = restored.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").all();
      for (const value of oldEvents) expect(events).toContainEqual(value);
      for (const value of oldOutbox) expect(outbox).toContainEqual(value);
      expect(
        Number(
          restored.prepare("SELECT count(*) FROM replica_events WHERE equivocated<>0").pluck().get()
        )
      ).toBe(0);
      await restoredHost.syncNow("restored.db");
      expect((await secrets.registrations.read(requested))?.actor).toBe(requested.actor);
      await restoredHost.close("restored.db");
      restored = new Database(backup);
      reopenedSource = new Database(file);
      puts.length = 0;
      await restore("source.db", reopenedSource, originalHost);
      await originalHost.open("source.db", reopenedSource, {
        databaseName: "source.db",
        connectionId: "return-receive",
      });
      await originalHost.start("source.db");
      expect(
        reopenedSource.prepare("SELECT id,payload FROM replica_events ORDER BY id").all()
      ).toEqual(restored.prepare("SELECT id,payload FROM replica_events ORDER BY id").all());
      expect(puts).toEqual([]);
      writeFileSync(
        join(directory, "summary.json"),
        JSON.stringify(
          {
            passed: true,
            directory,
            actor: requested.actor,
            oldEvents: oldEvents.length,
            oldOutbox: oldOutbox.length,
            receivedMaximum: future,
            newMaximum: next,
            coldPuts: 0,
            sourceReopenPuts: 0,
            receiveCommitFailures: 1,
            legacyKnownCounterRecovery: true,
            formalRegistrationRestore: true,
            privateMaterialAdoptionCovered: privateContentId !== undefined,
            adoptionCommitFailures: privateContentId !== undefined ? 1 : 0,
            immutableDuplicateRowsPreserved: privateContentId !== undefined,
          },
          null,
          2
        )
      );
      console.info("TAU_REGISTRATION_RESTORE_WATERMARK", JSON.stringify({ directory }));
    } finally {
      await originalHost.close("source.db");
      await restoredHost.close("restored.db");
      if (restored?.open) restored.close();
      if (reopenedSource?.open) reopenedSource.close();
      if (database.open) database.close();
    }
  }
);

it.runIf(process.env.TAU_REPLICA_REGISTRATION_STRESS === "1")(
  "多进程登记竞争、提交后丢确认与事务中崩溃后保留同一身份和准确暂停意图",
  async () => {
    const directory = resolve("../../output/replica-business/registration", randomUUID());
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "fixture-key.bin"), randomBytes(32), { mode: 0o600 });
    const executable = join(directory, "process.cjs"),
      require = createRequire(import.meta.url),
      { build } = await import("esbuild");
    await build({
      entryPoints: [resolve(__dirname, "registration-process.ts")],
      outfile: executable,
      bundle: true,
      platform: "node",
      format: "cjs",
      plugins: [
        {
          name: "registration-boundaries",
          setup(builder) {
            builder.onResolve({ filter: /^better-sqlite3$/ }, () => ({
              path: require.resolve("better-sqlite3"),
              external: true,
            }));
            builder.onResolve({ filter: /^electron$/ }, () => ({
              path: "electron",
              namespace: "fixture",
            }));
            builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
              contents: "export const app = {}; export const safeStorage = {};",
            }));
          },
        },
      ],
    });
    const run = (operation: string, expectedExit = 0) =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(process.execPath, [executable, directory, operation], {
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 30_000,
          killSignal: "SIGKILL",
        });
        let stdout = "",
          stderr = "";
        child.stdout.on("data", bytes => {
          stdout += bytes;
        });
        child.stderr.on("data", bytes => {
          stderr += bytes;
        });
        child.on("error", reject);
        child.on("close", code => {
          if (code === expectedExit) resolve(stdout);
          else reject(new Error(`registration ${operation} exit ${code}: ${stderr}`));
        });
      });
    const snapshot = (name: string) => {
      const db = new Database(join(directory, "local.sqlite"), { readonly: true });
      try {
        db.exec(`VACUUM INTO '${join(directory, name).replaceAll("'", "''")}'`);
        expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
        return db
          .prepare<[], { workspace: string; plugin: string; key: string; value: Buffer }>(
            "SELECT workspace,plugin,key,value FROM secrets ORDER BY workspace,plugin,key"
          )
          .all();
      } finally {
        db.close();
      }
    };
    await run("prepare");
    const original = snapshot("original.sqlite");
    await run("create-lost-ack", 98);
    const createdBytes = snapshot("created.sqlite");
    const concurrent = await Promise.all(Array.from({ length: 8 }, () => run("request")));
    const records = concurrent.map(value => JSON.parse(value));
    for (const record of records) expect(record).toEqual(records[0]);
    expect(snapshot("concurrent.sqlite")).toEqual(createdBytes);
    expect(createdBytes.filter(row => row.workspace === "data.db")).toEqual(original);
    const active = JSON.parse(await run("activate"));
    expect(active.actor).toBe(records[0].actor);
    expect(active.phase).toBe("active");
    await run("pause-lost-ack", 98);
    const pausedBytes = snapshot("paused.sqlite"),
      paused = JSON.parse(await run("request"));
    expect(paused.actor).toBe(active.actor);
    expect(paused.enabled).toBe(false);
    await run("resume-crash", 99);
    expect(snapshot("recovered.sqlite")).toEqual(pausedBytes);
    const recovered = JSON.parse(await run("request"));
    expect(recovered).toEqual(paused);
    writeFileSync(
      join(directory, "summary.json"),
      JSON.stringify(
        {
          directory,
          created: records[0],
          concurrent: records,
          active,
          paused,
          recovered,
          crashes: { afterCreateCommit: 98, afterPauseCommit: 98, duringResumeTransaction: 99 },
          cipher: "fixture AES-256-GCM; system key boundary substituted",
        },
        null,
        2
      )
    );
    console.info(`[replica-registration] ${directory}`);
  },
  120_000
);

it.runIf(!!process.env.TAU_MOBILE_REGISTRATION_LIBRARY)(
  "真实全库的原生登记观察与桌面结构一致，错误登记指纹被拒绝且原字节保留",
  async () => {
    const directory = resolve(
      "../../output/replica-business/mobile-registration-library",
      randomUUID()
    );
    mkdirSync(directory, { recursive: true });
    const sample = process.env.TAU_MOBILE_REGISTRATION_LIBRARY;
    if (!sample) throw new Error("isolated library sample missing");
    const source = new Database(sample, {
      readonly: true,
      fileMustExist: true,
    });
    const file = join(directory, "main.db");
    try {
      await source.backup(file);
    } finally {
      source.close();
    }
    const db = new Database(file, { readonly: true, fileMustExist: true });
    const generation = db
      .prepare("SELECT value FROM schema_meta WHERE key='local_generation'")
      .pluck()
      .get() as string;
    const digest = async () => {
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(file)) hash.update(chunk);
      return hash.digest("hex");
    };
    const before = await digest();
    const port = nativeResourcePort(directory, join(directory, "native.log"), {
      test: "database::capture::tests::native_capture_ports",
      environment: { TAU_NATIVE_CAPTURE_DB: file },
      marker: "TAU_NATIVE_CAPTURE_REPLY:",
    });
    let report: unknown;
    try {
      const raw = await port.request<
        Omit<MainReplicaRegistrationObservation, "catalog"> & { catalog: ReplicationCatalogTable[] }
      >({ action: "registrationObserve", generation });
      const catalog = resolveReplicationCatalog(raw.catalog);
      expect(catalog.length).toBeGreaterThan(0);
      expect(catalog).toEqual(readReplicationCatalog(db));
      const audit = auditMainReplicationCatalog(catalog);
      expect(audit.issues).toEqual([]);
      const value = canonicalJson({
        format: "tau-replica-registration",
        version: 1,
        sourceId: raw.sourceId,
        generation,
        epoch: raw.state?.epoch ?? randomUUID(),
        actor: raw.state?.actor ?? randomUUID(),
        profileHash: bytesHash(new TextEncoder().encode("uninitialized-registration-fixture")),
        schemaRevision: SCHEMA_REVISION,
        providerId: "fixture.storage",
        initialization: "create",
        phase: "requested",
        enabled: true,
        intentId: randomUUID(),
      });
      if (!raw.sourceId) throw new Error("isolated source lacks its original identity");
      const savedKey = replicaRegistrationKey({ sourceId: raw.sourceId, generation });
      const registrations = new ReplicaRegistrations({
        read: async key => (key === savedKey ? value : undefined),
        compare: async () => {
          throw new Error("readonly observation attempted a registration write");
        },
      });
      await expect(
        inspectMainReplicaRegistrationObservation({ ...raw, catalog }, registrations)
      ).rejects.toThrow("REPLICA_REGISTRATION_MIGRATION_REQUIRED");
      await expect(
        inspectMainReplicaRegistrationObservation(
          { ...raw, catalog, schemaRevision: SCHEMA_REVISION + 1 },
          registrations
        )
      ).rejects.toThrow("REPLICA_REGISTRATION_MIGRATION_REQUIRED");
      await expect(
        port.request({ action: "registrationObserve", generation: generation + "-replaced" })
      ).rejects.toThrow("DATABASE_REPLACED");
      report = {
        directory,
        tables: catalog.length,
        classified: audit.classified,
        pending: audit.issues.filter(issue => issue.code === "pending").length,
        mismatchedProfileRejected: true,
        nativeCatalogEqualsDesktop: true,
      };
    } finally {
      await port.close();
      db.close();
    }
    const after = await digest();
    expect(after).toBe(before);
    writeFileSync(
      join(directory, "summary.json"),
      JSON.stringify(
        { ...(report as object), originalBytesPreserved: true, before, after },
        null,
        2
      )
    );
    console.info(`[mobile-registration-library] ${directory}`);
  },
  120000
);

it.runIf(process.env.TAU_REPLICA_CANDIDATE_STRESS === "1")(
  "配对候选在归属、文件分配和结构提交后实际退出，重开续用原文件并保全未确认材料",
  async () => {
    const directory = resolve("../../output/replica-business/candidate-creation", randomUUID());
    mkdirSync(directory, { recursive: true });
    const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
    const reports: object[] = [];
    for (const stage of ["owned", "allocated", "initialized"] as const) {
      const root = join(directory, stage);
      mkdirSync(root);
      const enrollment = {
        initialization: "join" as const,
        providerId: "candidate.storage",
        pairing: JSON.stringify({
          format: "tau-replica-pairing",
          version: 1,
          sourceId: "remote-library",
          epoch: "paired",
          profileHash: "a".repeat(64),
          schemaRevision: SCHEMA_REVISION,
        }),
      };
      const request = mainReplicaLibraryRequest(`candidate-${stage}`, "paired.db", enrollment);
      const file = join(root, "replica-candidates", request.id, "data.db");
      const marker = join(root, "replica-candidates", request.id, "candidate.json");
      const open = (crash?: string) =>
        nativeResourcePort(root, join(root, crash ? "crash.log" : "resume.log"), {
          test: "database::replica_library::tests::native_replica_library_ports",
          environment: { TAU_NATIVE_CANDIDATE_CRASH: crash ?? "" },
          marker: "TAU_NATIVE_CANDIDATE_REPLY:",
        });
      const crashed = open(stage);
      await expect(crashed.request({ action: "prepare", request })).rejects.toThrow("exited 95");
      await expect(crashed.close()).rejects.toThrow("exited 95");
      const originalMarker = digest(marker);
      const originalFile = existsSync(file)
        ? { inode: statSync(file).ino, digest: digest(file) }
        : undefined;
      expect(Boolean(originalFile)).toBe(stage !== "owned");
      if (stage === "initialized") {
        const crashedDb = new Database(file, { readonly: true, fileMustExist: true });
        try {
          await crashedDb.backup(join(root, "crashed.db"));
        } finally {
          crashedDb.close();
        }
      }
      let tables = 0;
      const resumed = open();
      try {
        const observation = await resumed.request<
          Omit<MainReplicaRegistrationObservation, "catalog"> & {
            catalog: ReplicationCatalogTable[];
          }
        >({ action: "prepare", request });
        expect(observation.generation).toBe(request.id);
        expect(observation.sourceId).toBeUndefined();
        expect(observation.hasReplicaMaterial).toBe(false);
        const catalog = resolveReplicationCatalog(observation.catalog);
        tables = catalog.length;
        const audit = auditMainReplicationCatalog(catalog);
        expect(audit.issues).toEqual([]);
        const db = new Database(file, { readonly: true, fileMustExist: true });
        try {
          const facts = catalog.filter(
            table => (audit.policies[table.name].scope ?? "fact") === "fact"
          );
          expect(facts.length).toBeGreaterThan(0);
          for (const table of facts)
            expect(
              db.prepare(`SELECT * FROM "${table.name.replaceAll('"', '""')}"`).all(),
              table.name
            ).toEqual([]);
          await db.backup(join(root, "empty.db"));
        } finally {
          db.close();
        }
        expect(digest(marker)).toBe(originalMarker);
        if (originalFile) expect(statSync(file).ino).toBe(originalFile.inode);
        await resumed.request({ action: "seed", request });
      } finally {
        await resumed.close();
      }
      const before = digest(file),
        inode = statSync(file).ino;
      const backup = async (name: string) => {
        const db = new Database(file, { readonly: true, fileMustExist: true });
        try {
          await db.backup(join(root, name));
        } finally {
          db.close();
        }
      };
      await backup("before.db");
      const reopened = open();
      try {
        const value = await reopened.request<MainReplicaRegistrationObservation>({
          action: "prepare",
          request,
        });
        expect(value.hasReplicaMaterial).toBe(true);
        await expect(
          reopened.request({
            action: "prepare",
            request: mainReplicaLibraryRequest(request.id, request.name, {
              ...enrollment,
              providerId: "changed.storage",
            }),
          })
        ).rejects.toThrow("REPLICA_CANDIDATE_CHANGED");
        const retained = file + ".retained";
        renameSync(file, retained);
        await expect(reopened.request({ action: "prepare", request })).rejects.toThrow(
          "REPLICA_CANDIDATE_MISSING"
        );
        expect(existsSync(file)).toBe(false);
        expect(digest(retained)).toBe(before);
        writeFileSync(file, new Uint8Array());
        await expect(reopened.request({ action: "prepare", request })).rejects.toThrow(
          "REPLICA_CANDIDATE_DAMAGED"
        );
        expect(statSync(file).size).toBe(0);
        rmSync(file);
        renameSync(retained, file);
      } finally {
        await reopened.close();
      }
      await backup("after.db");
      expect(digest(file)).toBe(before);
      expect(statSync(file).ino).toBe(inode);
      expect(digest(marker)).toBe(originalMarker);
      reports.push({
        stage,
        request,
        tables,
        before,
        after: digest(file),
        inodePreserved: true,
        ownershipPreserved: true,
      });
    }
    writeFileSync(join(directory, "summary.json"), JSON.stringify({ directory, reports }, null, 2));
    console.info(`[replica-candidate-creation] ${directory}`);
  },
  180000
);

it("结构变化后仍可核验并重建原profile，原事件和未确认队列不变，损坏材料不被覆盖", async () => {
  const db = new Database(":memory:");
  db.exec(MAIN_SQL);
  db.exec("INSERT INTO home_panel_layout VALUES('seed',1,0,1)");
  const policies = Object.fromEntries(
    readReplicationCatalog(db).map(table => [
      table.name,
      table.name === "home_panel_layout" ? {} : { scope: "local" },
    ])
  ) as Record<string, TablePolicy>;
  const store = await ReplicaStore.open(
    new ReplicaDriver({}, db),
    { source: "profile-material", epoch: "epoch", actor: "original" },
    policies
  );
  try {
    const original = store.profile;
    rememberMainReplicaProfile(db, original);
    store.write(() =>
      db.prepare("UPDATE home_panel_layout SET sort=2 WHERE panel_id='seed'").run()
    );
    const queue = () =>
      Object.fromEntries(
        [
          "replica_state",
          "replica_identity",
          "replica_events",
          "replica_inbox",
          "replica_outbox",
          "replica_rows",
          "replica_applications",
        ].map(table => [
          table,
          db
            .prepare(
              `SELECT * FROM ${table} ORDER BY ${table === "replica_rows" ? "id" : table === "replica_identity" ? "row_key" : "rowid"}`
            )
            .all(),
        ])
      );
    const raw = queue();
    expect((raw.replica_events as unknown[]).length).toBeGreaterThan(0);
    expect((raw.replica_outbox as unknown[]).length).toBeGreaterThan(0);
    store.close({ keepDatabase: true });
    db.exec("ALTER TABLE home_panel_layout ADD COLUMN upgrade_note TEXT NOT NULL DEFAULT ''");
    const next = await compileReplicationProfile(
      readReplicationCatalog(db),
      { ...policies, ...replicaMetadataPolicies },
      async bytes => bytesHash(bytes)
    );
    expect(next.hash).not.toBe(original.hash);
    rememberMainReplicaProfile(db, next);
    const recovered = await recoverMainReplicaProfile(db, original.hash);
    expect(recovered.tables).toEqual(original.tables);
    expect(recovered.definition).toEqual(original.definition);
    expect(queue()).toEqual(raw);
    const key = `replica:definition:${original.hash}`;
    const bytes = Number(
      db.prepare("SELECT length(CAST(value AS BLOB)) FROM schema_meta WHERE key=?").pluck().get(key)
    );
    expect((await recoverMainReplicaProfile(db, original.hash, bytes)).hash).toBe(original.hash);
    await expect(recoverMainReplicaProfile(db, original.hash, bytes - 1)).rejects.toThrow(
      "REPLICA_PROFILE_MATERIAL_CAPACITY"
    );
    db.prepare(
      "UPDATE schema_meta SET value=json_set(value,'$.policies.home_panel_layout.scope','local') WHERE key=?"
    ).run(key);
    const corrupt = db.prepare("SELECT value FROM schema_meta WHERE key=?").pluck().get(key);
    await expect(recoverMainReplicaProfile(db, original.hash)).rejects.toThrow(
      "REPLICA_PROFILE_MATERIAL_DAMAGED"
    );
    rememberMainReplicaProfile(db, original);
    expect(db.prepare("SELECT value FROM schema_meta WHERE key=?").pluck().get(key)).toEqual(
      corrupt
    );
    await expect(recoverMainReplicaProfile(db, "f".repeat(64))).rejects.toThrow(
      "REPLICA_PROFILE_MATERIAL_MISSING"
    );
    expect(queue()).toEqual(raw);
  } finally {
    if (db.open) {
      store.close({ keepDatabase: true });
      db.close();
    }
  }
});

it("普通桌面开库沿原登记升级并合并旧版离线队列，预检及COMMIT失败不改原包，冷重开不重传旧事实", async () => {
  const f = fixture(),
    secrets = f.open(),
    reopened: Database.Database[] = [];
  const relay = await startLocalReplicaRelay({ database: join(f.directory, "upgrade-relay.db") });
  relays.push(relay);
  const inventory = () => relay.objects() as { name: string; hash: string; bytes: number }[];
  const base = new LoopbackReplicaProvider(relay.url, relay.token),
    puts: string[] = [];
  const provider = {
    get: base.get.bind(base),
    list: base.list.bind(base),
    changes: base.changes.bind(base),
    async putImmutable(name: string, bytes: Uint8Array) {
      puts.push(name);
      await base.putImmutable(name, bytes);
    },
  };
  const policies = (catalog: readonly TableDefinition[]) =>
    Object.fromEntries(
      catalog.map(table => [
        table.name,
        table.name === "upgrade_facts"
          ? {}
          : table.name === "library_identity"
            ? libraryIdentityReplicationPolicy
            : { scope: "local" },
      ])
    ) as Record<string, TablePolicy>;
  const open = (name: string) => {
    const database = new Database(join(f.directory, name));
    database.exec(MAIN_SQL);
    database.exec(
      "CREATE TABLE upgrade_facts(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL,score INTEGER NOT NULL);CREATE TABLE upgrade_commit_guard(id INTEGER PRIMARY KEY,target INTEGER NOT NULL REFERENCES upgrade_facts(id) DEFERRABLE INITIALLY DEFERRED);INSERT INTO library_identity VALUES(1,'upgrade-library','base',NULL,1)"
    );
    database
      .prepare("INSERT INTO schema_meta(key,value,updated_at)VALUES('main_schema_version',?,1)")
      .run(String(SCHEMA_REVISION - 1));
    return database;
  };
  const left = open("upgrade-left.db"),
    right = open("upgrade-right.db");
  const host = new DesktopReplicaHost(() => undefined);
  const configuration = (saved: Awaited<ReturnType<typeof secrets.registrations.request>>) => ({
    source: saved.sourceId,
    epoch: saved.epoch,
    actor: saved.actor,
  });
  let oldLeft: ReplicaStore | undefined, oldRight: ReplicaStore | undefined;
  try {
    left.exec("INSERT INTO upgrade_facts VALUES(1,'baseline',0)");
    const profile = await compileReplicationProfile(
      readReplicationCatalog(left),
      { ...policies(readReplicationCatalog(left)), ...replicaMetadataPolicies },
      async bytes => bytesHash(bytes)
    );
    const savedLeft = await secrets.registrations.request(
      {
        sourceId: "upgrade-library",
        generation: "upgrade-left",
        profileHash: profile.hash,
        schemaRevision: SCHEMA_REVISION - 1,
        hasReplicaMaterial: false,
      },
      request
    );
    const savedRight = await secrets.registrations.request(
      { ...savedLeft, generation: "upgrade-right", hasReplicaMaterial: false },
      { ...request, initialization: "join", epoch: savedLeft.epoch }
    );
    oldLeft = await ReplicaStore.open(
      new ReplicaDriver({}, left),
      configuration(savedLeft),
      policies(readReplicationCatalog(left))
    );
    right.exec("DELETE FROM library_identity");
    oldRight = await ReplicaStore.open(
      new ReplicaDriver({}, right),
      configuration(savedRight),
      policies(readReplicationCatalog(right)),
      oldLeft.checkpoint()
    );
    rememberMainReplicaProfile(left, oldLeft.profile);
    rememberMainReplicaProfile(right, oldRight.profile);
    await secrets.registrations.update(savedLeft, { phase: "active" });
    await secrets.registrations.update(savedRight, { phase: "active" });
    const initial = new AutomaticReplicaSync(oldLeft, provider, SCHEMA_REVISION - 1, 60000);
    await initial.start();
    await initial.stop();
    const originalObjects = inventory(),
      originalNames = new Set(originalObjects.map(object => object.name));
    const before = puts.length;
    oldRight.write(db => db.exec("UPDATE upgrade_facts SET score=7"));
    // 旧端收件已耐久但还没应用时切换规则，普通业务写必须留给正式开库。
    for (const frame of oldRight.frames()) expect(await oldLeft.receive(frame)).toBe("known");
    const score = () => left.prepare("SELECT score FROM upgrade_facts").pluck().get();
    expect(score()).toBe(0n);
    const raw = (db: Database.Database) => {
      const identities = new ReplicaIdentities(db);
      const baseline = true
        ? (
            db
              .prepare(
                "SELECT i.row_key,i.table_name,r.baseline FROM replica_identity i JOIN replica_rows r ON r.id=i.id WHERE r.baseline IS NOT NULL"
              )
              .all() as { row_key: Uint8Array; table_name: string; baseline: Uint8Array }[]
          )
            .map(row => {
              const ref = identities.reference(row.row_key, row.table_name);
              return {
                row_key: JSON.stringify([ref.table, ref.key, ref.birth]),
                baseline: row.baseline,
              };
            })
            .sort((a, b) => (a.row_key < b.row_key ? -1 : a.row_key > b.row_key ? 1 : 0))
        : db
            .prepare(
              "SELECT row_key,baseline FROM replica_rows WHERE baseline IS NOT NULL ORDER BY row_key"
            )
            .all();
      return {
        checkpoint: db.prepare("SELECT checkpoint FROM replica_state").pluck().get(),
        events: db.prepare("SELECT id,payload FROM replica_events ORDER BY id").all(),
        outbox: db.prepare("SELECT * FROM replica_outbox ORDER BY rowid").all(),
        baseline,
      };
    };
    const frozenLeft = raw(left),
      frozenRight = raw(right);
    oldLeft.close({ keepDatabase: true });
    oldLeft = undefined;
    let migrations = 0;
    const migrate = (db: Database.Database) => {
      migrations++;
      if (
        !(db.pragma("table_info(upgrade_facts)") as { name: string }[]).some(
          column => column.name === "extra"
        )
      )
        db.exec("ALTER TABLE upgrade_facts ADD COLUMN extra TEXT NOT NULL DEFAULT 'legacy'");
      db.prepare("UPDATE schema_meta SET value=? WHERE key='main_schema_version'").run(
        String(SCHEMA_REVISION)
      );
    };
    const restore = async (
      database: Database.Database,
      saved: typeof savedLeft,
      name: string,
      migration = migrate
    ) => {
      hosts.push({ host, name });
      await restoreDesktopReplicaRegistration({
        name,
        database,
        generation: saved.generation,
        registrations: secrets.registrations,
        host,
        provider: async () => provider,
        policies,
        resourceDirectory: join(f.directory, "resources"),
        migrateSchema: migration,
        assertCurrentSchema() {
          if (
            database
              .prepare("SELECT value FROM schema_meta WHERE key='main_schema_version'")
              .pluck()
              .get() !== String(SCHEMA_REVISION)
          )
            throw new Error("REPLICA_REGISTRATION_MIGRATION_REQUIRED: old schema");
        },
      });
      if (database === left) {
        expect(score()).toBe(0n);
        expect(raw(left)).toEqual(frozenLeft);
      }
      return host.open(name, database, { databaseName: name, connectionId: saved.generation });
    };
    const beforeFailure = left.serialize();
    await expect(
      restore(left, savedLeft, "upgrade-left.db", db => {
        migrate(db);
        db.exec("UPDATE upgrade_facts SET score=999");
      })
    ).rejects.toThrow("检测到未进入复制事务的写入，保留本机数据并暂停覆盖: upgrade_facts");
    expect(left.serialize()).toEqual(beforeFailure);
    expect(raw(left)).toEqual(frozenLeft);
    left.exec(
      "CREATE TEMP TRIGGER fail_upgrade AFTER UPDATE OF profile_hash ON replica_state BEGIN INSERT INTO upgrade_commit_guard VALUES(1,999);END"
    );
    await expect(restore(left, savedLeft, "upgrade-left.db")).rejects.toThrow(
      "FOREIGN KEY constraint failed"
    );
    expect(raw(left)).toEqual(frozenLeft);
    expect(left.prepare("SELECT profile_hash FROM replica_state").pluck().get()).toBe(profile.hash);
    left.exec("DROP TRIGGER fail_upgrade");
    const entry = replicaDatabaseConnection(left);
    const managedLeft = await restore(left, savedLeft, "upgrade-left.db");
    expect(managedLeft).toBe(entry);
    expect(score()).toBe(7n);
    managedLeft.exec("UPDATE upgrade_facts SET title='upgraded',extra='remote extra'");
    await host.start("upgrade-left.db");
    expect(raw(right)).toEqual(frozenRight);
    oldRight.close({ keepDatabase: true });
    oldRight = undefined;
    await restore(right, savedRight, "upgrade-right.db");
    expect(raw(right)).toEqual(frozenRight);
    for (let pass = 0; pass < 3; pass++)
      for (const name of ["upgrade-right.db", "upgrade-left.db"]) await host.start(name);
    for (const database of [left, right])
      expect(database.prepare("SELECT title,score,extra FROM upgrade_facts").get()).toEqual({
        title: "upgraded",
        score: 7n,
        extra: "remote extra",
      });
    for (const saved of [savedLeft, savedRight])
      expect(await secrets.registrations.read(saved)).toEqual({ ...saved, phase: "active" });
    expect(puts.slice(before).filter(name => originalNames.has(name))).toEqual([]);
    for (const object of originalObjects)
      expect(inventory().find(current => current.name === object.name)).toEqual(object);
    // 新设备从公开规则与原基线加入；提交失败不能留下半条规则路径或半份资料。
    const inspected = await inspectMainReplicaRegistration(
      left,
      savedLeft.generation,
      secrets.registrations,
      policies
    );
    if (!inspected) throw new Error("source registration missing");
    const history = await describeMainReplicaSchemaHistory(
      left,
      savedLeft,
      inspected.profile,
      SCHEMA_REVISION
    );
    if (!history || !inspected.dataScope) throw new Error("upgraded source history missing");
    const pairing = replicaPairing(
      { ...savedLeft, phase: "active" },
      {
        profileHash: inspected.profile.hash,
        schemaRevision: SCHEMA_REVISION,
        dataScope: inspected.dataScope,
        schemaHistory: history.hash,
      }
    );
    const guest = open("upgrade-guest.db");
    reopened.push(guest);
    guest.exec("DELETE FROM library_identity");
    migrate(guest);
    const savedGuest = await requestDesktopReplicaRegistration({
      database: guest,
      generation: "upgrade-guest",
      locationId: "upgrade-guest-location",
      registrations: secrets.registrations,
      enrollment: { initialization: "join", providerId: savedLeft.providerId, pairing },
      policies,
      check: () => undefined,
    });
    expect(readReplicaPairing(pairing)).toMatchObject({
      profileHash: inspected.profile.hash,
      dataScope: inspected.dataScope,
      schemaHistory: history.hash,
    });
    const candidate = await inspectMainReplicaRegistration(
      guest,
      savedGuest.generation,
      secrets.registrations,
      policies
    );
    expect(candidate?.initialized).toBe(false);
    expect(candidate?.dataScope).toEqual(inspected.dataScope);
    const initialize = () =>
      prepareDriverReplicaJoin(
        new ReplicaDriver({}, guest),
        {
          configuration: {
            sourceId: savedGuest.sourceId,
            generation: savedGuest.generation,
            epoch: savedGuest.epoch,
            actor: savedGuest.actor,
            profileHash: inspected.profile.hash,
            tables: mainReplicaCaptureTables(inspected.policies),
          },
          policies: inspected.policies,
          storeOptions: {
            resolvePreviousProfiles: (db, profile, checkpoint) => {
              if (!checkpoint) throw new Error("join checkpoint missing");
              return initializeMainReplicaProfileHistory(
                db,
                savedGuest,
                profile,
                SCHEMA_REVISION,
                checkpoint
              );
            },
          },
        },
        {
          check: () => undefined,
          beforeCommit: async () => undefined,
          createDriver: async image => new ReplicaDriver({}, Buffer.from(image)),
          checkpoint: profile =>
            readReplicaJoinCheckpoint(provider, savedGuest, profile, SCHEMA_REVISION),
        }
      );
    guest.exec(
      "CREATE TEMP TRIGGER fail_join AFTER INSERT ON replica_state BEGIN INSERT INTO upgrade_commit_guard VALUES(1,999);END"
    );
    const guestOriginal = guest.serialize();
    await expect(initialize()).rejects.toThrow("同步原生回放失败: 19");
    expect(guest.serialize()).toEqual(guestOriginal);
    expect(guest.prepare("SELECT key FROM schema_meta WHERE key LIKE 'replica:%'").all()).toEqual(
      []
    );
    expect(guest.prepare("SELECT * FROM upgrade_facts").all()).toEqual([]);
    guest.exec("DROP TRIGGER fail_join");
    await initialize();
    expect(guest.prepare("SELECT title,score,extra FROM upgrade_facts").get()).toEqual({
      title: "baseline",
      score: 0n,
      extra: "legacy",
    });
    expect(await recoverMainReplicaProfile(guest, profile.hash)).toMatchObject({
      hash: profile.hash,
    });
    expect(
      guest
        .prepare("SELECT value FROM schema_meta WHERE key=?")
        .pluck()
        .get(`replica:definition:${profile.hash}`)
    ).toBeUndefined();
    const bound = JSON.parse(
      guest
        .prepare("SELECT value FROM schema_meta WHERE key='replica:profile-path'")
        .pluck()
        .get() as string
    );
    expect(bound).toMatchObject({
      actor: savedGuest.actor,
      generation: savedGuest.generation,
      sourceId: savedGuest.sourceId,
      epoch: savedGuest.epoch,
    });
    expect(bound.actor).not.toBe(savedLeft.actor);
    guest
      .prepare("INSERT INTO schema_meta(key,value,updated_at)VALUES(?,?,1)")
      .run(`replica:definition:${profile.hash}`, "{}");
    await expect(recoverMainReplicaProfile(guest, profile.hash)).rejects.toThrow(
      "REPLICA_PROFILE_MATERIAL_DAMAGED"
    );
    guest.prepare("DELETE FROM schema_meta WHERE key=?").run(`replica:definition:${profile.hash}`);
    await secrets.registrations.update(savedGuest, { phase: "active" });
    await restore(guest, savedGuest, "upgrade-guest.db");
    await host.start("upgrade-guest.db");
    expect(guest.prepare("SELECT title,score,extra FROM upgrade_facts").get()).toEqual({
      title: "upgraded",
      score: 7n,
      extra: "remote extra",
    });
    const guestCheckpoint = raw(guest).checkpoint;
    expect(guestCheckpoint).toEqual(frozenLeft.checkpoint);
    await host.close("upgrade-guest.db");
    const guestCold = puts.length;
    const coldGuest = new Database(join(f.directory, "upgrade-guest.db"), { fileMustExist: true });
    reopened.push(coldGuest);
    await restore(coldGuest, savedGuest, "upgrade-guest.db");
    await host.start("upgrade-guest.db");
    expect(puts.slice(guestCold)).toEqual([]);
    await host.close("upgrade-guest.db");
    for (const name of ["upgrade-left.db", "upgrade-right.db"]) await host.close(name);
    const cold = puts.length,
      beforeReopen = migrations;
    for (const [saved, name] of [
      [savedLeft, "upgrade-left.db"],
      [savedRight, "upgrade-right.db"],
    ] as const) {
      const database = new Database(join(f.directory, name), { fileMustExist: true });
      reopened.push(database);
      const material = database
        .prepare("SELECT value FROM schema_meta WHERE key='replica:profile-path'")
        .pluck()
        .get();
      database.exec(
        "UPDATE schema_meta SET value=json_set(value,'$.actor','foreign') WHERE key='replica:profile-path'"
      );
      const corrupt = database.serialize();
      await expect(restore(database, saved, name)).rejects.toThrow("REPLICA_PROFILE_PATH_INVALID");
      expect(database.serialize()).toEqual(corrupt);
      database
        .prepare("UPDATE schema_meta SET value=? WHERE key='replica:profile-path'")
        .run(material);
      await restore(database, saved, name);
      await host.start(name);
    }
    expect(migrations).toBe(beforeReopen);
    expect(puts.slice(cold)).toEqual([]);
  } finally {
    oldLeft?.close({ keepDatabase: true });
    oldRight?.close({ keepDatabase: true });
    for (const name of ["upgrade-left.db", "upgrade-right.db", "upgrade-guest.db"])
      await host.close(name);
    if (left.open) left.close();
    if (right.open) right.close();
    for (const database of reopened) if (database.open) database.close();
  }
}, 30000);

it.runIf(!!process.env.TAU_REPLICA_FULL_LIBRARY)(
  "真实完整旧库沿普通准备建立全部事实基线，保留源材料并独立核对旧账目与排除意图",
  async () => {
    const sample = process.env.TAU_REPLICA_FULL_LIBRARY;
    if (!sample) throw new Error("缺少授权一致性隔离副本");
    const prepared = process.env.TAU_REPLICA_PREPARED_LIBRARY
      ? (JSON.parse(readFileSync(process.env.TAU_REPLICA_PREPARED_LIBRARY, "utf8")) as {
          preparedRoot: string;
          frozenSourceSha256: string;
          preparedDatabaseSha256: string;
          phase?: string;
          sourceBaselineValidated?: boolean;
          ordinaryPreparationComplete?: boolean;
        })
      : undefined;
    const ordinaryPreparationComplete = Boolean(
      prepared &&
      (prepared.ordinaryPreparationComplete ||
        prepared.sourceBaselineValidated ||
        ["source-baseline", "receiver-baseline", "independent-sql-audit"].includes(
          prepared.phase ?? ""
        ))
    );
    const root = prepared
      ? resolve(prepared.preparedRoot)
      : resolve("../../output/replica-business/full-library-baseline", randomUUID());
    const within = relative(resolve("../../output/replica-business/full-library-baseline"), root);
    if (!within || within === ".." || within.startsWith("../") || isAbsolute(within))
      throw new Error("续接材料不在独立验收目录");
    mkdirSync(root, { recursive: true });
    const witness = JSON.parse(readFileSync(join(sample, "snapshot.json"), "utf8"));
    if (typeof witness.summary?.source !== "string") throw new Error("隔离副本缺少原资源目录见证");
    const originalFile = join(sample, "source.db"),
      file = join(root, "full-source.db");
    const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
    const fileDigest = async (file: string) => {
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(file)) hash.update(chunk);
      return hash.digest("hex");
    };
    const originalHash = await fileDigest(originalFile);
    if (
      prepared &&
      (prepared.frozenSourceSha256 !== originalHash ||
        prepared.preparedDatabaseSha256 !== (await fileDigest(file)))
    )
      throw new Error("准备材料或授权源已变化，拒绝续接旧验收");
    const original = new Database(originalFile, { readonly: true, fileMustExist: true });
    try {
      if (!prepared) await original.backup(file);
    } finally {
      original.close();
    }
    if (!prepared)
      cpSync(join(sample, "resources"), join(root, "resources"), {
        recursive: true,
        mode: constants.COPYFILE_FICLONE,
      });
    const sessionSource = join(
      sample,
      "sessions",
      basename(witness.summary.source, extname(witness.summary.source))
    );
    if (!prepared && existsSync(sessionSource))
      cpSync(sessionSource, join(root, "sessions", "full-source"), {
        recursive: true,
        mode: constants.COPYFILE_FICLONE,
      });
    const db = new Database(file),
      target = new Database(join(root, "full-target.db"));
    let store: ReplicaStore | undefined, received: ReplicaStore | undefined;
    const formalHost = new DesktopReplicaHost(() => undefined);
    let reopenedSource: Database.Database | undefined;
    let phase = "schema",
      runtime: ReturnType<typeof createLocalContentRuntime> | undefined;
    let cache: CollaborationLocalStore | undefined;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    let server: Awaited<ReturnType<typeof createServer>> | undefined;
    let restoreContentExecution: (() => void) | undefined;
    const report: Record<string, unknown> = {
      root,
      preparedRoot: root,
      fullLibrary: true,
      passed: false,
      preparationReused: Boolean(prepared),
      ordinaryPreparationComplete,
      sourceBaselineValidated:
        prepared?.sourceBaselineValidated === true ||
        prepared?.phase === "receiver-baseline" ||
        prepared?.phase === "independent-sql-audit",
      frozenSourceSha256: originalHash,
    };
    const started = performance.now();
    const save = () =>
      writeFileSync(
        join(root, prepared ? "baseline-verification.json" : "verification.json"),
        JSON.stringify(
          {
            ...report,
            phase,
            elapsedMs: performance.now() - started,
            peakRssKiB: process.resourceUsage().maxRSS,
          },
          null,
          2
        )
      );
    try {
      ensureMainSchema(db);
      const source = ContentIdentityTable.establishBaseline(db).sourceId;
      const { readPluginStorageReadiness, confirmPluginStorageReadOnly } =
        await import("@tau/database-replication/main/plugin-storage-values");
      const readiness = readPluginStorageReadiness(db);
      if (readiness.undeclared.some(item => !item.localReadOnly))
        confirmPluginStorageReadOnly(
          db,
          readiness.undeclared.map(item => item.pluginId)
        );
      report.undeclaredPrivateRows = readiness.undeclared.reduce(
        (sum, item) => sum + item.total,
        0
      );
      const policies = auditMainReplicationCatalog(readReplicationCatalog(db));
      expect(policies.issues).toEqual([]);
      const sourceBaselinePresent = Boolean(
        db.prepare("SELECT 1 FROM replica_state WHERE id='main'").get()
      );
      if (ordinaryPreparationComplete && !sourceBaselinePresent) {
        const driver = new ReplicaDriver({}, db);
        try {
          await mainReplicaBootstrapPreparation(source, policies.policies)?.run(
            db,
            () => undefined,
            driver
          );
        } finally {
          driver.stop();
          db.defaultSafeIntegers(false);
        }
      }
      const names = ["publish_history", "resource_sync_blacklist"];
      const rawRows = (
        connection: Database.Database,
        table: string,
        columns: readonly string[]
      ) => {
        return connection
          .prepare(
            `SELECT ${columns.flatMap(name => [`typeof(${quoteIdentifier(name)})`, `hex(CAST(${quoteIdentifier(name)} AS BLOB))`]).join(",")} FROM ${quoteIdentifier(table)}`
          )
          .raw()
          .all()
          .map(row => JSON.stringify(row))
          .sort();
      };
      const frozen = new Database(originalFile, { readonly: true, fileMustExist: true });
      const originalColumns = Object.fromEntries(
        names.map(table => [
          table,
          (
            frozen.prepare(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as {
              name: string;
            }[]
          ).map(column => column.name),
        ])
      );
      // 首次准备会给旧的空排除标识补值，按冻结文件单独核对，已绑定的标识必须原样保留。
      const exclusionColumns = originalColumns.resource_sync_blacklist;
      const priorId = exclusionColumns.includes("resource_id") ? "resource_id" : "NULL";
      originalColumns.resource_sync_blacklist = exclusionColumns.filter(
        name => name !== "resource_id"
      );
      const exclusions = frozen
        .prepare(
          `SELECT file_name, ${priorId} AS resource_id FROM resource_sync_blacklist ORDER BY file_name`
        )
        .all() as { file_name: string; resource_id: string | null }[];
      const portableColumns = Object.fromEntries(
        names.map(table => [
          table,
          originalColumns[table]!.filter(name => name !== "id" && name !== "source_id"),
        ])
      );
      let originalRows: Record<string, string[]>, originalPortableRows: Record<string, string[]>;
      try {
        originalRows = Object.fromEntries(
          names.map(table => [table, rawRows(frozen, table, originalColumns[table]!)])
        );
        originalPortableRows = Object.fromEntries(
          names.map(table => [table, rawRows(frozen, table, portableColumns[table]!)])
        );
      } finally {
        frozen.close();
      }
      sourceHost.databases.set("full-source.db", db);
      sourceHost.contexts.set("full-source.db", {
        directory: root,
        home: join(root, "home"),
        locationId: "isolated-full-source",
        historicalDirectories: [dirname(witness.summary.source)],
      });
      cache = new CollaborationLocalStore(join(root, "local-content"), "content.db");
      cache.db.exec(agentSchema);
      const assets = new CollaborationAssetService(cache, root, async () => {
        throw new Error("隔离验收不使用远端凭据");
      });
      runtime = createLocalContentRuntime(cache, assets);
      sourceHost.whiteboards.set("full-source.db", {
        prepareResources: (database, id, state, options) =>
          prepareWhiteboardResources(database, id, state, assets, options),
      });
      sourceHost.runtimes.set("full-source.db", runtime);
      const secrets = fixture(join(root, "credentials")).open();
      sourceHost.download = fetch;
      phase = "content-browser";
      save();
      const site = join(root, "content-browser");
      const buildOptions = {
        configFile: false,
        root: resolve("."),
        logLevel: "error",
        resolve: { alias: { "@": resolve("src") } },
        build: { outDir: site, rolldownOptions: { input: resolve("content-runtime.html") } },
      };
      const compiler = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          `
        import {build} from ${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve("vite")).href)};
        import {writeFileSync} from 'node:fs';
        const started=performance.now();
        await build(JSON.parse(process.argv[1]));
        writeFileSync(process.argv[2],JSON.stringify({elapsedMs:performance.now()-started,peakRssKiB:process.resourceUsage().maxRSS,scope:'validation content-browser compiler only'}));
      `,
          JSON.stringify(buildOptions),
          join(root, "content-browser-build.json"),
        ],
        {
          cwd: resolve("."),
          encoding: "utf8",
          timeout: 120000,
        }
      );
      writeFileSync(
        join(root, "content-browser-build.log"),
        (compiler.stdout ?? "") + (compiler.stderr ?? "")
      );
      if (compiler.error || compiler.status !== 0)
        throw compiler.error ?? new Error("内容验收编译失败，详见所属构建日志");
      server = await createServer({
        configFile: false,
        root: site,
        logLevel: "error",
        optimizeDeps: { noDiscovery: true },
        server: { host: "127.0.0.1", port: 0, hmr: false },
      });
      await server.listen();
      const address = server.httpServer?.address();
      if (!address || typeof address === "string") throw new Error("内容转换验收端口未就绪");
      browser = await chromium.launch({
        headless: true,
        channel: process.env.TAU_BROWSER_CHANNEL ?? "msedge",
      });
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${address.port}/content-runtime.html`);
      await page.waitForFunction(
        () => typeof Reflect.get(globalThis, "tauContentExecute") === "function"
      );
      const contentSpy = vi
        .spyOn(contentExecutor, "execute")
        .mockImplementation(<T>(request: ContentExecutionEnvelope["request"]) => {
          const artifacts = getContentPluginArtifacts();
          const envelope: ContentExecutionEnvelope = {
            request,
            artifacts,
            hash: digest(Buffer.from(JSON.stringify(artifacts.map(artifact => artifact.manifest)))),
          };
          return page.evaluate(envelope => {
            const execute = Reflect.get(globalThis, "tauContentExecute") as (
              input: ContentExecutionEnvelope
            ) => unknown;
            return execute(envelope);
          }, envelope) as Promise<T>;
        });
      restoreContentExecution = () => {
        contentSpy.mockRestore();
      };
      phase = "ordinary-preparation";
      save();
      const registration = ordinaryPreparationComplete
        ? await secrets.registrations.readGeneration("isolated-full-source")
        : await requestDesktopReplicaRegistration({
            database: db,
            generation: "isolated-full-source",
            locationId: "isolated-full-source",
            enrollment: { initialization: "create", providerId: "test.storage" },
            registrations: secrets.registrations,
            check: () => undefined,
            policies: () => policies.policies,
          });
      if (
        !registration ||
        registration.sourceId !== source ||
        registration.initialization !== "create"
      )
        throw new Error("原普通登记意图缺失或不匹配，未分配新身份");
      report.ordinaryPreparationComplete = true;
      phase = "source-baseline";
      save();
      store = await ReplicaStore.open(
        new ReplicaDriver({}, db),
        { source, epoch: registration.epoch, actor: registration.actor },
        policies.policies,
        undefined,
        undefined,
        desktopReplicaCodecs,
        desktopMainReplicaStoreOptions(policies.policies)
      );
      const sourceBaselineResumed =
        sourceBaselinePresent && report.sourceBaselineValidated === true;
      if (!sourceBaselineResumed) store.reconcile();
      report.sourceBaselineValidated = true;
      report.sourceBaselineResumed = sourceBaselineResumed;
      report.baselineRows = store.checkpointSource().rowCount;
      phase = "receiver-baseline";
      save();
      if (
        !target.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get()
      )
        initializeReplicaMainSchema(target, "isolated-full-target");
      else {
        expect(
          target.prepare("SELECT value FROM schema_meta WHERE key='local_generation'").pluck().get()
        ).toBe("isolated-full-target");
        expect(
          target.prepare("SELECT active FROM replica_install_context WHERE id='main'").pluck().get()
        ).toBe(0);
      }
      const targetCatalog = readReplicationCatalog(target);
      const targetProfile = await compileReplicationProfile(
        targetCatalog,
        { ...policies.policies, ...replicaMetadataPolicies },
        async bytes => digest(bytes)
      );
      report.sourceProfile = store.profile.hash;
      report.targetProfile = targetProfile.hash;
      const schemaNames = targetCatalog.map(table => table.name);
      report.profileDifferences = store.profile.tables.flatMap<{
        table: string;
        changed: string[];
        extraColumns: string[];
      }>(table => {
        const next = targetProfile.tables.find(item => item.name === table.name);
        if (!next) return [{ table: table.name, changed: ["missing-table"], extraColumns: [] }];
        const before = canonicalReplicationTable(table, schemaNames);
        const after = canonicalReplicationTable(next, schemaNames);
        const changed = (Object.keys(before) as (keyof typeof before)[]).filter(
          key => canonicalJson(before[key] ?? null) !== canonicalJson(after[key] ?? null)
        );
        return changed.length
          ? [
              {
                table: table.name,
                changed,
                extraColumns: table.columns
                  .filter(column => !next.columns.some(item => item.name === column.name))
                  .map(column => column.name),
              },
            ]
          : [];
      });
      save();
      const targetDriver = new ReplicaDriver({}, target),
        baselineSource = store,
        planningFiles: string[] = [];
      const joinStarted = performance.now();
      await prepareDriverReplicaJoin(
        targetDriver,
        {
          configuration: {
            sourceId: source,
            epoch: registration.epoch,
            actor: "isolated-full-target",
            generation: "isolated-full-target",
            profileHash: targetProfile.hash,
            tables: mainReplicaCaptureTables(policies.policies),
          },
          policies: policies.policies,
          codecs: desktopReplicaCodecs,
          storeOptions: desktopMainReplicaStoreOptions(policies.policies),
        },
        {
          check: () => undefined,
          beforeCommit: async () => undefined,
          checkpoint: async () => baselineSource.publicationCheckpointSource(),
          createDriver: async image => {
            const path = join(root, `join-planning-${planningFiles.length}.db`);
            writeFileSync(path, image, { flag: "wx" });
            planningFiles.push(path);
            return new ReplicaDriver({}, path);
          },
          createChanges() {
            const spool = createReplicaChangesetFile(root);
            return {
              ...spool,
              seal() {
                const changes = spool.seal();
                report.baselineChangesetBytes ??= changes.byteLength;
                return changes;
              },
            };
          },
        }
      );
      report.baselineJoin = {
        entry: "prepareDriverReplicaJoin; production file planning and changeset streams",
        elapsedMs: performance.now() - joinStarted,
        targetBytes: statSync(join(root, "full-target.db")).size,
        planningBytes: planningFiles.map(file => statSync(file).size),
        peakRssKiB: process.resourceUsage().maxRSS,
        memoryScope: "whole preparation and baseline validation process",
      };
      received = await ReplicaStore.open(
        targetDriver,
        { source, epoch: registration.epoch, actor: "isolated-full-target" },
        policies.policies,
        undefined,
        undefined,
        desktopReplicaCodecs,
        desktopMainReplicaStoreOptions(policies.policies)
      );
      const receivingStore = received;
      let cursor: string | undefined,
        resumedEvents = 0;
      for (;;) {
        const page = await store.framesPage(cursor);
        const known = new Set(receivingStore.knownEncodings(page.frames.map(digest)));
        for (const frame of page.frames) {
          if (known.has(digest(frame))) continue;
          expect(await receivingStore.receive(frame)).toBe("known");
          resumedEvents++;
        }
        if (!page.hasMore) break;
        cursor = page.cursor;
      }
      if (
        target
          .prepare(
            "SELECT 1 FROM replica_inbox WHERE status='received' AND event_id IS NOT NULL LIMIT 1"
          )
          .get()
      )
        receivingStore.reconcile();
      report.resumedEventFrames = resumedEvents;
      phase = "independent-sql-audit";
      for (const table of names) {
        expect(rawRows(db, table, originalColumns[table]!)).toEqual(originalRows[table]);
        expect(rawRows(target, table, portableColumns[table]!)).toEqual(
          originalPortableRows[table]
        );
      }
      for (const row of exclusions) {
        if (row.resource_id !== null) continue;
        assertFileName(row.file_name);
        const path = join(sample, "resources", row.file_name);
        if (!existsSync(path)) {
          row.resource_id = createUnavailableResource(
            source,
            `~/.editor/resources/${row.file_name}`,
            digest
          ).rootHash;
          continue;
        }
        const size = statSync(path).size;
        const chunks = [];
        for (let start = 0; start < size; start += CHUNK_BYTES) {
          const end = Math.min(start + CHUNK_BYTES, size) - 1;
          const hash = createHash("sha256");
          for await (const bytes of createReadStream(path, { start, end })) hash.update(bytes);
          chunks.push({ size: end - start + 1, sha256: hash.digest("hex") });
        }
        row.resource_id = digest(rootPayload({ name: "resource", size, chunks }));
      }
      for (const connection of [db, target]) {
        expect(
          connection
            .prepare("SELECT file_name,resource_id FROM resource_sync_blacklist ORDER BY file_name")
            .all()
        ).toEqual(exclusions);
      }
      const targets: Record<string, string> = {
        card: "cards",
        article: "articles",
        project: "project",
      };
      for (const row of db
        .prepare("SELECT file_path,source_type,source_id FROM publish_history")
        .safeIntegers(true)
        .all() as { file_path: string; source_type: string | null; source_id: bigint | null }[]) {
        const remote = target
          .prepare("SELECT source_id FROM publish_history WHERE file_path=?")
          .safeIntegers(true)
          .get(row.file_path) as { source_id: bigint | null };
        if (row.source_id === null) expect(remote.source_id).toBeNull();
        else {
          const table = targets[row.source_type ?? ""];
          if (!table) {
            expect(remote.source_id).toBe(row.source_id);
            continue;
          }
          const identity = new ReplicaIdentities(db).binding(table, [sqlValue(row.source_id)]);
          if (!identity) throw new Error("原发布来源缺少稳定绑定");
          const relocated = new ReplicaIdentities(target).byReference(identity.ref)?.local[0];
          if (relocated?.kind !== "integer") throw new Error("接收端发布来源缺少整数稳定绑定");
          expect(remote.source_id).toBe(BigInt(relocated.value));
        }
      }
      expect(target.pragma("foreign_key_check")).toEqual([]);
      report.factTables = store.profile.tables.length;
      report.factTableNames = store.profile.tables.map(table => table.name);
      report.oldRows = Object.fromEntries(names.map(table => [table, originalRows[table].length]));
      phase = "formal-host-capture";
      save();
      const timings: Record<string, number> = {};
      report.formalHostTimingsMs = timings;
      let stepStarted = performance.now();
      const step = (name: string) => {
        const now = performance.now();
        timings[name] = now - stepStarted;
        stepStarted = now;
        save();
      };
      // 完整基线不能代替普通宿主登记确认、实际生产者捕获和冷重开。
      store.close({ keepDatabase: true });
      store = undefined;
      const restore = async (database: Database.Database) => {
        expect(
          await restoreDesktopReplicaRegistration({
            name: "full-source.db",
            database,
            generation: "isolated-full-source",
            registrations: secrets.registrations,
            host: formalHost,
            policies: () => policies.policies,
            resourceDirectory: join(root, "resources"),
            assertCurrentSchema: () => assertCurrentMainSchema(database),
            provider: async () => {
              throw new Error("本项只验正式登记与捕获，不冒充全库传输");
            },
          })
        ).toBe(true);
        const managed = await formalHost.open("full-source.db", database, {
          databaseName: "full-source.db",
          connectionId: randomUUID(),
        });
        expect(formalHost.attached("full-source.db", database)).toBe(true);
        sourceHost.databases.set("full-source.db", managed);
        const active = await secrets.registrations.readGeneration("isolated-full-source");
        expect(active).toMatchObject({
          sourceId: registration.sourceId,
          epoch: registration.epoch,
          actor: registration.actor,
          phase: "active",
        });
        return managed;
      };
      const events = (database: Database.Database) =>
        database.prepare("SELECT id,hex(payload) AS payload FROM replica_events ORDER BY id").all();
      const existing = new Set(
        db.prepare("SELECT id FROM replica_events").pluck().all() as string[]
      );
      const initialCheckpoint = db.prepare("SELECT checkpoint FROM replica_state").pluck().get();
      const managed = await restore(db);
      step("attach");
      const profile = replicaDatabaseProfile(managed);
      if (!profile) throw new Error("正式全库捕获规则缺失");
      const group = managed.transaction(() =>
        TodoGroupTable.createGroup(managed, { title: "全库正式宿主增量验收" })
      )();
      if (!group) throw new Error("普通分组生产者未创建事实");
      step("create");
      const groupBinding = new ReplicaIdentities(managed).binding("todo_group", [
        sqlValue(BigInt(group.id)),
      ]);
      if (!groupBinding) throw new Error("普通分组生产者缺少稳定绑定");
      const identity = groupBinding.ref;
      const sent = new Set(existing);
      let transferredEvents = 0,
        transferredBytes = 0;
      const transfer = async () => {
        const pending = (
          managed.prepare("SELECT id,payload FROM replica_events ORDER BY sequence").all() as {
            id: string;
            payload: Buffer;
          }[]
        ).filter(event => !sent.has(event.id));
        expect(pending.length).toBeGreaterThan(0);
        for (const event of pending) {
          const decoded = decodeReplicaEvent(event.payload, profile, {
            maxBytes: 64 * 1024 * 1024,
            maxMutations: 100000,
            maxDependencies: 100000,
          });
          expect(decoded.mutations.length).toBeGreaterThan(0);
          for (const mutation of decoded.mutations)
            expect(mutation.row).toEqual({
              table: "todo_group",
              key: identity.key,
              birth: identity.birth,
            });
          expect(await receivingStore.receive(event.payload)).toBe("known");
          sent.add(event.id);
          transferredEvents++;
          transferredBytes += event.payload.length;
        }
        receivingStore.reconcile();
      };
      await transfer();
      step("receiveCreate");
      const remoteKey = new ReplicaIdentities(target).byReference(identity)?.local[0];
      if (remoteKey?.kind !== "integer") throw new Error("接收分组缺少整数稳定绑定");
      const remoteId = Number(remoteKey.value);
      expect(TodoGroupTable.getGroupById(target, remoteId)?.title).toBe(group.title);
      managed.transaction(() =>
        TodoGroupTable.updateGroup(managed, { id: group.id, color: "orange" })
      )();
      step("update");
      await transfer();
      step("receiveUpdate");
      expect(TodoGroupTable.getGroupById(target, remoteId)?.color).toBe("orange");
      managed.transaction(() => TodoGroupTable.deleteGroup(managed, { id: group.id }))();
      step("delete");
      await transfer();
      step("receiveDelete");
      expect(TodoGroupTable.getGroupById(target, remoteId)).toBeNull();
      expect(managed.prepare("SELECT checkpoint FROM replica_state").pluck().get()).toEqual(
        initialCheckpoint
      );
      const captured = events(managed);
      const queued = managed
        .prepare("SELECT event_id FROM replica_outbox ORDER BY event_id")
        .pluck()
        .all();
      expect(queued.length).toBeGreaterThan(0);
      phase = "formal-host-reopen";
      save();
      await formalHost.close("full-source.db");
      reopenedSource = new Database(file);
      const cold = await restore(reopenedSource);
      expect(events(cold)).toEqual(captured);
      expect(
        cold.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").pluck().all()
      ).toEqual(queued);
      expect(cold.prepare("SELECT checkpoint FROM replica_state").pluck().get()).toEqual(
        initialCheckpoint
      );
      expect(TodoGroupTable.getGroupById(cold, group.id)).toBeNull();
      step("coldReopen");
      report.formalHost = {
        registrationActivated: true,
        sameConnectionAttached: true,
        businessCreateUpdateDeleteReceived: true,
        actorAndEpochPreserved: true,
        originalFactsRepublished: 0,
        coldReopenNewEvents: 0,
        unacknowledgedQueuePreserved: true,
        transferredEvents,
        transferredBytes,
        automaticWholeLibraryTransportTested: false,
      };
      report.passed = true;
    } catch (error) {
      report.failure = String(error);
      throw error;
    } finally {
      restoreContentExecution?.();
      await browser?.close();
      await server?.close();
      runtime?.shutdown();
      if (cache?.db.open) cache.db.close();
      if (received) received.close();
      else if (target.open) target.close();
      await formalHost.close("full-source.db");
      if (reopenedSource?.open) reopenedSource.close();
      if (store) store.close();
      else if (db.open) db.close();
      report.targetDatabaseBytes = statSync(join(root, "full-target.db")).size;
      report.sourceUnchanged = (await fileDigest(originalFile)) === originalHash;
      report.preparedDatabaseSha256 = await fileDigest(file);
      save();
      expect(report.sourceUnchanged).toBe(true);
    }
  },
  1800000
);

it.runIf(!!process.env.TAU_REPLICA_PROTOCOL_ONE_FLOW)(
  "正式准备后的完整隔离旧库经 epoch 1 传输加入、增量、回滚和冷重开零上传",
  async () => {
    const { runProtocolOneFlow } = await import("./protocol-one-flow");
    const directory = process.env.TAU_REPLICA_PROTOCOL_ONE_FLOW;
    if (!directory) throw new Error("缺少正式准备的隔离目录");
    const secrets = fixture(join(directory, "credentials")).open();
    const registration = await secrets.registrations.readGeneration("isolated-full-source");
    if (!registration || registration.phase !== "active")
      throw new Error("正式准备的原登记尚未确认");
    await runProtocolOneFlow(directory, registration);
  },
  1800000
);
