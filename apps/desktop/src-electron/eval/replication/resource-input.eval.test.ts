// @vitest-environment node
import {
  projectSessionLog,
  prepareSessionRecords,
  isToolImageProjection,
} from "@tau/database-replication/main/session-log";
import { readSessionLog, sessionLogRecord } from "@tau/collaboration/replication";
import { captureMediaSessionLogs } from "../../main/modules/database-replication/prepare-pdf-sources";
import { SessionReceipts } from "../../main/modules/database-replication/session-receipts";
import { createPatternCard } from "../../main/modules/pattern-card";
import { executeInsightAction } from "../../main/modules/insight-actions";
import Insights, { emptyResult } from "../../main/modules/tables/knowledge-ai-insights";
import { knowledgeMarkKey } from "@/types/insight-actions";
import { EProjectItemType, PDF_ZOOM_MODE as PdfZoomMode } from "@/types";
import { mediaSourceFingerprint } from "@/utils/mediaNoteSource";
import { NodeTree, readNodeDocument } from "@tau/collaboration";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import type { ReplicaObjectProvider } from "@tau/database-replication/transport";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import {
  canonicalJson,
  decodeReplicaEvent,
  readReplicaPublicationFrame,
  resourceReferenceId,
  sqlValue,
} from "@tau/db-schema/replication";
import {
  audioSourceReplicationPolicy,
  pdfAnnotationReplicationPolicy,
  pdfBookmarkReplicationPolicy,
  pdfReplicationPolicy,
  videoSourceReplicationPolicy,
} from "@tau/db-schema/schema/main/10_core.replication";
import importReplication from "@tau/db-schema/schema/main/15_content_import_origins.replication";
import { fallbackCommandContext } from "@tau/rpc";
import type DatabaseType from "better-sqlite3";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { fileFingerprint } from "../../main/modules/database-replication/session-projection";
import { runSessionJob } from "../../main/modules/database-replication/session-worker";
import type { SessionPrefix } from "../../main/modules/database-replication/session-job";
import { replicaDatabasePhysicalConnection } from "../../main/modules/database-replication/managed";
import { measureReplicaWork } from "@tau/database-replication/diagnostics";
import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import sharp from "sharp";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { sqliteDocumentHistory } from "../../main/modules/content-runtime/closed-content-history";
import {
  prepareLegacyFileSources,
  prepareReplicaFileForDatabase,
} from "../../main/modules/content-runtime/file-source-input";
import { HistoryResourceSets } from "../../main/modules/content-runtime/history-resources";
import { LibraryHistory } from "../../main/modules/content-runtime/library-history";
import { prepareReplicaContentInput } from "../../main/modules/content-runtime/resource-input";
import { executeDatabaseCommand } from "../../main/modules/database-command";
import { replicaDiagnosticId } from "@tau/database-replication/diagnostics";
import { contentPublicationPolicy } from "../../main/modules/database-replication/content-publication";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";
import { prepareReplicaFileSource } from "../../main/modules/database-replication/resource-source";
import { ReplicaResourceFiles } from "../../main/modules/database-replication/resource-files";
import { ensureMainSchema } from "../../main/modules/main-schema";
import ArticleTable from "../../main/modules/tables/article";
import CalendarTable from "../../main/modules/tables/calendar";
import CalendarEventTable from "../../main/modules/tables/calendar-event";
import CardTable from "../../main/modules/tables/card";
import ContentTable from "../../main/modules/tables/content";
import { ContentDocumentTable } from "../../main/modules/tables/content-document";
import { ContentDocumentStateTable } from "../../main/modules/tables/content-document-state";
import ContentImportTable from "../../main/modules/tables/content-import";
import DailyNoteTable from "../../main/modules/tables/daily-note";
import DiaryTable from "../../main/modules/tables/diary";
import PdfTable from "../../main/modules/tables/pdf";
import { resourceInputFixture } from "./resource-input-fixture";
import { dialog } from "electron";
import { prepareLegacyLearningResources } from "../../main/modules/content-runtime/learning-resource-input";
import { withLegacyResourcePreparation } from "../../main/modules/content-runtime/legacy-resources";
import { batchImportToNotebook } from "../../main/modules/browser-companion/notebook-batch";
import { prepareClipTask, saveClipTask } from "../../main/modules/browser-companion/clip-save";
import type { ClipTask } from "../../main/modules/browser-companion/clip";
import ResourceTable from "../../main/modules/tables/vibe-learning-resource";
import {
  readMarkdownContent,
  readResourceDocument,
} from "../../main/modules/vibe-learning-index-queue/reading";
vi.mock("../../main/modules/vibe-learning-index-queue", () => ({
  default: { addTask: () => ({ accepted: true }) },
}));
vi.mock("../../main/services/content-execution", () => ({
  contentExecutor: {
    execute: async (
      request:
        | { input: { nodes: import("slate").Descendant[] } }
        | { operation: "parse-with-positions"; markdown: string }
    ) => {
      if ("markdown" in request) {
        const { importFromMarkdownWithPositions } = await import("@/utils/markdown");
        const { content, positionMap } = importFromMarkdownWithPositions(request.markdown);
        return { content, mappings: positionMap.getMappings() };
      }
      const { ContentPluginRegistry } = await import("@tau/plugins/content");
      const { flashcardBlankElementDefinition } = await import("@tau/db-schema/flashcard-content");
      const catalog = await new ContentPluginRegistry().prepareElementContracts([
        { id: "tau.paragraph", elements: [{ type: "paragraph", kind: "block", dataVersion: 1 }] },
        {
          id: "tau.image",
          elements: [
            {
              type: "image",
              kind: "block",
              isVoid: true,
              dataVersion: 1,
              resources: [{ path: "url", kind: "image" }],
            },
          ],
        },
        { id: "host.flashcard-blank", elements: [flashcardBlankElementDefinition] },
      ]);
      return catalog.createDocument(request.input.nodes);
    },
  },
}));
import ProjectTable from "../../main/modules/tables/project";
import { createCompanionFlashcard } from "../../main/modules/browser-companion/flashcards";
import { recoverNotebookImages } from "../../main/modules/content-runtime/notebook-images";
import { importPdf, importVideo } from "../../main/modules/browser-companion/handoff";
import { fetchMediaStream } from "../../main/services/online-video-stream-request";
vi.mock("../../main/services/online-video-stream-request", () => ({ fetchMediaStream: vi.fn() }));
vi.mock("../../main/modules/browser-companion/handoff-navigation", () => ({
  enqueueHandoff: vi.fn(),
}));
vi.mock("../../main/modules/database-notifications", () => ({ broadcastDatabaseChange: vi.fn() }));
vi.mock("../../main/services/library-storage/host", () => ({
  libraryRegistry: { location: () => ({ root: host.directory, locationId: "left" }) },
  libraryExecution: { run: (_name: string, _id: string, run: () => unknown) => run() },
}));
const host = vi.hoisted(() => ({
  directory: "",
  databases: new Map<string, DatabaseType.Database>(),
  resources: new Map<string, ReplicaResourceFiles>(),
}));
vi.mock("electron", () => ({
  app: { getPath: () => host.directory },
  dialog: { showOpenDialog: vi.fn() },
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => ({ id: 1 }) },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
}));
vi.mock("../../main/modules/database", () => ({
  default: {
    databases: host.databases,
    getCurrentDatabase: () => host.databases.get("left"),
    commandConnection: () => ({ connectionId: "left" }),
    notifyExternalWrite: vi.fn(),
    getDatabase: (name: string) => host.databases.get(name),
    replicaResourceContext: (name: string) => {
      const db = host.databases.get(name);
      if (!db) throw new Error("resource database missing");
      return { directory: dirname(db.name), home: dirname(host.directory), locationId: name };
    },
    replicaIncludes: (name: string, table: string) =>
      host.databases.has(name) &&
      ["resource_blobs", "content_document_states", "content_history_resources"].includes(table),
    importReplicaResource: (name: string, path: string, check: () => void) => {
      const files = host.resources.get(name);
      if (!files) throw new Error("missing resource service");
      return files.importFile(path, check);
    },
    resolveReplicaResource: (
      name: string,
      reference: string,
      check: () => void,
      foreground = true
    ) => {
      const files = host.resources.get(name);
      if (!files) throw new Error("missing resource service");
      return files.resolve(reference, check, foreground);
    },
  },
}));
vi.mock("../../main/utils/PathUtil", () => ({ default: { getAppDir: () => host.directory } }));
vi.mock("../../main/modules/video-note-index-queue", () => ({
  default: { enqueueTask: vi.fn(), cleanupVideoNoteArtifacts: vi.fn() },
  audioNoteIndexQueue: { enqueueTask: vi.fn(), cleanupVideoNoteArtifacts: vi.fn() },
}));
vi.mock("../../main/modules/pdf-index-db", () => ({
  default: { deleteDatabase: () => undefined },
}));

import coreReplication from "@tau/db-schema/schema/main/10_core.replication";
import AudioNoteTable from "../../main/modules/tables/audio-note";
import AudioNoteItemTable from "../../main/modules/tables/audio-note-item";
import MediaNoteLibraryTable from "../../main/modules/tables/media-note-library";
import VideoNoteTable from "../../main/modules/tables/video-note";
import VideoNoteItemTable from "../../main/modules/tables/video-note-item";

import resourceReplication, {
  entityLineageReplicationPolicy,
} from "@tau/db-schema/schema/main/40_resource.replication";
import { recordClipArchive } from "../../main/modules/browser-companion/clip-archives";
import WebClipTable from "../../main/modules/tables/web-clip";
import WebLinkTable from "../../main/modules/tables/web-link";
import WebNoteTable from "../../main/modules/tables/web-note";
import WebViewPreferenceTable from "../../main/modules/tables/web-view-preference";

import projectReplication from "@tau/db-schema/schema/main/30_project.replication";
import { webPageReplicationPolicy } from "@tau/db-schema/schema/main/50_learning.replication";
import { prepareLegacyPdfSources } from "../../main/modules/database-replication/prepare-pdf-sources";
import PublishHistoryTable from "../../main/modules/tables/publish-history";
import PublishSelectionTable from "../../main/modules/tables/publish-selection";
import ResourceSyncBlacklistTable from "../../main/modules/tables/resource-sync-blacklist";
import TranscriptionTable from "../../main/modules/tables/transcription";
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  host.databases.clear();
  host.resources.clear();
  vi.restoreAllMocks();
});
const { peer, input, create, stored, write, prepareAndClose, localContent, hash, contracts } =
  resourceInputFixture(host, cleanup);
const fullLibrary = process.env.TAU_RESOURCE_INPUT_FULL_LIBRARY === "1";
const fullPeer = resourceInputFixture(host, cleanup, true).peer;
const resourcePressure = process.env.TAU_PDF_WEB_PRESSURE === "1";
if (resourcePressure && !fullLibrary)
  throw new Error("PDF/web pressure requires full library rules");
type Peer = Awaited<ReturnType<typeof peer>>;
const noNetwork: ReplicaObjectProvider = {
  get: async () => undefined,
  putImmutable: async () => undefined,
  list: async () => ({ names: [] }),
};
const pathFor = (name: string) => {
  const path = resolve(`../../output/replica-business/${name}`, randomUUID());
  mkdirSync(path, { recursive: true });
  return path;
};
const facts = (side: Peer) =>
  Object.fromEntries(
    [
      "contents",
      "cards",
      "content_documents",
      "document_history_entries",
      "document_history_payloads",
      "content_history_versions",
    ].map(table => [table, side.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()])
  );

it("缺目标的旧发布账目和缺原件的排除意图原样进入首次基线，新目标发布不改写旧账", async () => {
  const directory = pathFor("legacy-publishing-baseline");
  const selected = {
    publish_history: resourceReplication.publish_history.policy,
    resource_sync_blacklist: resourceReplication.resource_sync_blacklist.policy,
  };
  const left = await peer(
    directory,
    "legacy",
    noNetwork,
    undefined,
    false,
    database => {
      database
        .prepare(
          "INSERT INTO publish_history(file_path,content_hash,source_type,source_id,publish_time)VALUES('old.html','original-hash',NULL,NULL,?)"
        )
        .run(9007199254740993n);
      database.exec(
        "INSERT INTO publish_history(file_path,content_hash,source_type,source_id,publish_time)VALUES('retired.html','retained-hash','retired.source',73,5)"
      );
      database.exec(
        "INSERT INTO resource_sync_blacklist(file_name,create_time,update_time)VALUES('missing-original.bin',1,2)"
      );
    },
    selected
  );
  const right = await peer(
    directory,
    "receiver",
    noNetwork,
    left.store.checkpoint(),
    false,
    undefined,
    selected
  );
  const raw = (side: Peer) => ({
    history: side.db
      .prepare(
        "SELECT file_path,content_hash,source_type,source_id,publish_time FROM publish_history ORDER BY file_path"
      )
      .safeIntegers(true)
      .all(),
    exclusions: side.db
      .prepare("SELECT file_name,resource_id,create_time,update_time FROM resource_sync_blacklist")
      .safeIntegers(true)
      .all(),
  });
  const original = raw(left);
  expect(raw(right)).toEqual(original);
  expect(PublishHistoryTable.getByPath(right.db, "retired.html")).toMatchObject({
    sourceType: "retired.source",
    sourceId: 73,
    contentHash: "retained-hash",
  });
  const [legacy] = PublishHistoryTable.getAll(right.db);
  if (!legacy) throw new Error("旧发布账目未进入基线");
  expect({
    target: legacy.target,
    sourceType: legacy.sourceType,
    sourceId: legacy.sourceId,
  }).toEqual({ target: undefined, sourceType: null, sourceId: null });
  PublishHistoryTable.upsert(right.db, {
    filePath: "old.html",
    contentHash: "new-target-hash",
    destination: "current-target",
  });
  expect(PublishHistoryTable.getByPath(right.db, "old.html")?.contentHash).toBe("original-hash");
  expect(PublishHistoryTable.getByPath(right.db, "old.html", "current-target")?.contentHash).toBe(
    "new-target-hash"
  );
  expect(raw(left)).toEqual(original);
  expect(right.db.prepare("SELECT * FROM resource_blobs").all()).toEqual([]);
});

it.runIf(process.env.TAU_CHAT_SESSION_PRESSURE === "1")(
  "跨页盘点 129 份会话时跳过全部未改原件，替换一份只复核这一份",
  async () => {
    const side = await fullPeer(pathFor("idle-session"), "left", noNetwork);
    const db = side.db;
    host.directory = side.directory;
    const directory = join(side.directory, "sessions", "main");
    mkdirSync(directory, { recursive: true });
    side.store.driver.db.exec(
      "INSERT OR IGNORE INTO library_identity VALUES(1,'content-resources','base',NULL,1)"
    );
    const timestamp = "2026-12-12T00:00:00Z";
    const header = (id: string) =>
      JSON.stringify({ type: "session", id, version: 3, timestamp, cwd: "" }) + "\n";
    db.transaction(() => {
      const insert = db.prepare(
        "INSERT INTO chat_session(id,scope,session_file,create_time,update_time) VALUES(?,'main-chat',?,1,2)"
      );
      for (let i = 0; i < 129; i++) {
        const id = "session-" + i;
        writeFileSync(join(directory, id + ".jsonl"), header(id));
        insert.run(id, id + ".jsonl");
      }
    })();
    const cache = new Map<string, string>();
    const reopen = () => new SessionReceipts(side.directory, "idle-session");
    let receipts = reopen();
    const capture = () =>
      captureMediaSessionLogs(
        db,
        {
          receipts,
          source: db
            .prepare("SELECT source_id FROM library_identity WHERE id=1")
            .pluck()
            .get() as string,
          directory: join(side.directory, "resources"),
          files: side.files,
          check: () => undefined,
          localPath: () => null,
          download: async () => {
            throw new Error("unexpected download");
          },
        },
        cache
      );
    const physical = replicaDatabasePhysicalConnection(db);
    const cold = measureReplicaWork(physical);
    expect((await capture()).prepared).toBe(129);
    expect(cold().sessionCaptureBytes).toBeGreaterThan(0);
    const hot = measureReplicaWork(physical);
    expect((await capture()).prepared).toBe(0);
    expect(hot().sessionCaptureBytes).toBe(0);
    // 进程退出后仅有磁盘摘要。先核实已落库的记录，再清空所有内存见证模拟重开。
    cache.clear();
    expect((await capture()).prepared).toBe(0);
    receipts.flush();
    cache.clear();
    receipts = reopen();
    const reopened = measureReplicaWork(physical);
    expect((await capture()).prepared).toBe(0);
    expect(reopened().sessionCaptureBytes).toBe(0);
    cache.clear();
    receipts = reopen();
    const text =
      header("session-128") +
      JSON.stringify({
        type: "message",
        id: "last",
        parentId: null,
        timestamp,
        message: { role: "user", content: "恢复" },
      }) +
      "\n";
    writeFileSync(join(directory, "replacement"), text);
    renameSync(join(directory, "replacement"), join(directory, "session-128.jsonl"));
    expect((await capture()).prepared).toBe(1);
    expect(reopened().sessionCaptureBytes).toBe(Buffer.byteLength(text));
  },
  30000
);

it.runIf(process.env.TAU_CHAT_SESSION_PRESSURE === "1")(
  "会话末尾续写只接收新增材料，旧行改写、跨分支和重号重新核对原件",
  async () => {
    const path = join(pathFor("append"), "tail.jsonl");
    const timestamp = "2026-12-12T00:00:00Z";
    const line = (id: string, parentId: string | null) =>
      JSON.stringify({
        type: "message",
        id,
        parentId,
        timestamp,
        message: { role: "user", content: "你好" },
      }) + "\n";
    const start =
      JSON.stringify({ type: "session", id: "tail", version: 3, timestamp, cwd: "" }) + "\n";
    let text =
      start +
      Array.from({ length: 513 }, (_, i) => line(String(i), i ? String(i - 1) : null)).join("");
    writeFileSync(path, text);
    const history = new Map<string, string>();
    let prefix: SessionPrefix | undefined;
    let loaded = 0;
    const unexpected = async (): Promise<never> => {
      throw new Error("unexpected resource");
    };
    const capture = async () => {
      const result = await runSessionJob(
        {
          kind: "capture",
          id: "tail",
          path,
          witness: fileFingerprint(lstatSync(path, { bigint: true })),
          prefix,
        },
        {
          page: async after => {
            const ids = [...history.keys()]
              .sort()
              .filter(id => id > after)
              .slice(0, 32);
            loaded += ids.length;
            return ids.map(id => {
              const material = history.get(id);
              if (!material) throw new Error("missing material");
              return { id, material };
            });
          },
          commit: async records => {
            for (const row of records) history.set(row.id, row.material);
            return records.length;
          },
          read: unexpected,
          resource: unexpected,
          bytes: unexpected,
          toolImage: unexpected,
          verify: unexpected,
        }
      );
      if (!result || !("prepared" in result)) throw new Error("missing capture");
      prefix = result.prefix;
      return result.prepared;
    };
    await capture();
    text += line("next", "512");
    appendFileSync(path, line("next", "512"));
    expect(await capture()).toBe(1);
    expect(loaded).toBe(0);
    const log = () =>
      readSessionLog(
        Object.fromEntries([...history].map(([id, material]) => [id, JSON.parse(material)]))
      );
    const records = log();
    const next = Object.values(records).find(row => row.nativeId === "next");
    if (!next?.parent) throw new Error("missing parent");
    expect(records[next.parent].nativeId).toBe("512");
    text = text.replace("你好", "旧行") + line("later", "next");
    writeFileSync(path, text);
    expect(await capture()).toBeGreaterThan(1);
    expect(loaded).toBeGreaterThan(0);
    appendFileSync(path, line("branch", "0"));
    expect(await capture()).toBe(1);
    const prior = log();
    appendFileSync(path, line("next", "branch"));
    await expect(capture()).rejects.toThrow(/重复/);
    expect(log()).toEqual(prior);
  }
);

it("新旧端独立归档同一长期外链只展示一条父链，已安装前缀与不同原件保留", async () => {
  const timestamp = "2026-01-01T12:00:00Z";
  const url = "https://example.org/a.mp3";
  const raw = Buffer.from(
    [
      { type: "session", version: 3, id: "mixed", timestamp, cwd: "" },
      {
        type: "custom",
        customType: "desktop-display",
        id: "parent",
        parentId: null,
        timestamp,
        data: { content: [{ type: "file", file: url }] },
      },
      {
        type: "custom",
        customType: "note",
        id: "child",
        parentId: "parent",
        timestamp,
        data: { text: "tail" },
      },
    ]
      .map(row => JSON.stringify(row))
      .join("\n") + "\n"
  );
  const access = {
    check: () => undefined,
    async read() {
      throw new Error("unexpected read");
    },
    async resource() {
      throw new Error("unexpected download");
    },
    async bytes() {
      throw new Error("unexpected overflow");
    },
  };
  const modern = await prepareSessionRecords("mixed", raw, {}, access);
  const [header, parent, child] = Object.values(modern);
  const path = "data.content.0.file";
  const legacy = (resource: string) => {
    const old = sessionLogRecord({
      ...parent,
      assets: { [path]: resource },
      unverifiedAssets: [path],
    });
    return {
      ...sessionLogRecord(header),
      ...old,
      ...sessionLogRecord({ ...child, parent: Object.keys(old)[0] }),
    };
  };
  const old = legacy("tau-resource:" + "a".repeat(64));
  const combined = { ...old, ...modern };
  const project = async (log: typeof modern, current?: Uint8Array) => {
    let branches = 0;
    const bytes = await projectSessionLog("mixed", log, current, "", {
      ...access,
      onBranches: value => {
        branches = value;
      },
    });
    if (!bytes) throw new Error("missing session");
    return { bytes, branches };
  };
  for (const log of [combined, { ...modern, ...old }]) {
    const { bytes, branches } = await project(log);
    expect(branches).toBe(0);
    expect(Buffer.from(bytes).toString()).toContain(url);
    expect(await prepareSessionRecords("mixed", bytes, combined, access)).toEqual(combined);
  }
  for (const log of [old, modern]) {
    const { bytes } = await project(log);
    expect((await project(combined, bytes)).bytes).toEqual(bytes);
  }
  const prefix = Buffer.from(raw.toString().trim().split("\n").slice(0, 2).join("\n") + "\n");
  const thin = await prepareSessionRecords("mixed", prefix, {}, access);
  const fromNative = await project(old, prefix);
  const partial = { ...thin, ...old };
  expect((await project(partial, fromNative.bytes)).bytes).toEqual(fromNative.bytes);
  expect(await prepareSessionRecords("mixed", raw, partial, access)).toEqual(partial);
  const tail = {
    type: "custom",
    customType: "note",
    id: "tail",
    parentId: "child",
    timestamp,
    data: { text: "next" },
  };
  const longer = Buffer.concat([raw, Buffer.from(JSON.stringify(tail) + "\n")]);
  for (const side of [old, modern]) {
    const merged = { ...combined, ...(await prepareSessionRecords("mixed", longer, side, access)) };
    const prior = await project(side === old ? modern : old);
    const projected = await project(merged, prior.bytes);
    expect(projected.branches).toBe(0);
    const lines = Buffer.from(projected.bytes)
      .toString()
      .trim()
      .split("\n")
      .map(line => JSON.parse(line));
    expect(lines.at(-2).data.text).toBe("next");
    expect(lines.at(-1).parentId).toBe(lines.at(-2).id);
    expect(await prepareSessionRecords("mixed", projected.bytes, merged, access)).toEqual(merged);
    expect((await project(merged, projected.bytes)).bytes).toEqual(projected.bytes);
    const late = { ...merged, ...legacy("tau-resource:" + "b".repeat(64)) };
    const conflict = await project(late, projected.bytes);
    expect(conflict.branches).toBeGreaterThan(0);
    expect(await prepareSessionRecords("mixed", conflict.bytes, late, access)).toEqual(late);
    expect((await project(late, conflict.bytes)).bytes).toEqual(conflict.bytes);
  }
  const other = legacy("tau-resource:" + "b".repeat(64));
  expect((await project({ ...combined, ...other })).branches).toBeGreaterThan(0);
});

it("工具图片在原设备补回后跨端恢复，旧消息和后续分支保持原身份", async () => {
  const path = pathFor("tool-images");
  const relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
  cleanup.push(() => relay.close());
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  const left = await fullPeer(path, "left", provider);
  const right = await fullPeer(path, "right", provider, left.store.checkpoint());
  host.directory = left.directory;
  const db = left.db;
  const directory = join(left.directory, "resources");
  const sessions = join(left.directory, "sessions", "main");
  mkdirSync(sessions, { recursive: true });
  left.store.driver.db.exec(
    "INSERT OR IGNORE INTO library_identity VALUES(1,'content-resources','base',NULL,1)"
  );
  db.prepare(
    "INSERT INTO chat_session(id,scope,session_file,create_time,update_time) VALUES('tools','main-chat','tools.jsonl',1,2)"
  ).run();
  const timestamp = "2026-12-12T00:00:00Z";
  const header = { type: "session", id: "tools", version: 3, timestamp, cwd: "" };
  const local = "~/.editor/resources/";
  const tool = (id: string, parentId: string | null, url: string) => ({
    type: "message",
    id,
    parentId,
    timestamp,
    message: {
      role: "toolResult",
      toolName: id,
      toolCallId: id,
      isError: false,
      timestamp: 1,
      content: [{ type: "text", text: local + "text.png" }],
      details: {
        render: {
          rendererKey: id,
          payload: { images: [{ url }, { url: "file:///private/image.png" }] },
        },
      },
    },
  });
  const incoming = join(path, "late.png");
  writeFileSync(incoming, Buffer.from("late resource"));
  const late = await right.files.importFile(incoming);
  const lines = [
    header,
    tool("generate_image", null, local + "old.png"),
    tool("plugin", "generate_image", local + "new.png"),
    tool("late", "plugin", late),
    {
      type: "message",
      id: "last",
      parentId: "late",
      timestamp,
      message: { role: "user", content: "next" },
    },
  ];
  const file = join(sessions, "tools.jsonl");
  writeFileSync(file, lines.map(item => JSON.stringify(item)).join("\n") + "\n");
  const bytes = await sharp({ create: { width: 2, height: 3, channels: 3, background: "#345678" } })
    .png()
    .toBuffer();
  writeFileSync(join(directory, "new.png"), bytes);
  const cache = new Map<string, string>();
  let receipts = new SessionReceipts(left.directory, "tool-images");
  const capture = () =>
    captureMediaSessionLogs(
      db,
      {
        source: db
          .prepare("SELECT source_id FROM library_identity WHERE id=1")
          .pluck()
          .get() as string,
        directory,
        files: left.files,
        receipts,
        check: () => undefined,
        localPath: ref => join(directory, ref.slice(local.length)),
        download: async () => {
          throw new Error("unexpected download");
        },
      },
      cache
    );
  const read = (side: Peer) =>
    readSessionLog(
      Object.fromEntries(
        (
          side.db.prepare("SELECT id,material FROM chat_session_records").all() as {
            id: string;
            material: string;
          }[]
        ).map(row => [row.id, JSON.parse(row.material)])
      )
    );
  const access = {
    check: () => undefined,
    read: async () => undefined,
    onBranches: () => {
      throw new Error("extra branch");
    },
  };
  await capture();
  const original = read(left);
  const initial = await projectSessionLog("tools", original, undefined, "", access);
  if (!initial) throw new Error("missing projection");
  const first = Buffer.from(initial).toString();
  expect(first).toContain(local + "old.png");
  expect(first).not.toContain(local + "new.png");
  const oldBytes = await sharp(bytes).resize(3, 4).png().toBuffer();
  writeFileSync(join(directory, "old.png"), oldBytes);
  expect((await capture()).prepared).toBeGreaterThan(0);
  // 图片目录不再变化，只有资源清单迟到。重开和同一进程的内存缓存都不能遮住补件。
  cache.clear();
  expect((await capture()).prepared).toBe(0);
  receipts.flush();
  receipts = new SessionReceipts(left.directory, "tool-images");
  cache.clear();
  expect((await capture()).prepared).toBe(0);
  expect(await left.files.importFile(incoming)).toBe(late);
  expect((await capture()).prepared).toBe(1);
  expect((await capture()).prepared).toBe(0);
  for (const side of [left, right]) await side.sync.start();
  for (let pass = 0; pass < 3; pass++) for (const side of [left, right]) await side.sync.flush();
  const received = read(right);
  expect(received).toMatchObject(original);
  const restored = await projectSessionLog("tools", received, initial, "", access);
  if (!restored) throw new Error("missing restored projection");
  const messages = (data: Uint8Array) =>
    Buffer.from(data)
      .toString()
      .trim()
      .split("\n")
      .map(line => JSON.parse(line))
      .filter(row => row.type === "message");
  const projected = Buffer.from(restored).toString();
  expect(isToolImageProjection(first, projected)).toBe(true);
  expect(isToolImageProjection(first, projected.replace("text.png", "changed.png"))).toBe(false);
  const entries = messages(restored);
  expect(entries.map(row => [row.id, row.parentId])).toEqual(
    messages(initial).map(row => [row.id, row.parentId])
  );
  for (const row of entries.slice(0, 2)) {
    const images = row.message.details.render.payload.images;
    expect(images[1].url).toBe("file:///private/image.png");
    expect(row.message.content[0].text).toBe(local + "text.png");
    const saved = await right.files.resolve(images[0].url);
    if (!saved) throw new Error("missing tool image");
    expect(readFileSync(saved)).toEqual(row.message.toolName === "plugin" ? bytes : oldBytes);
  }
  const native = await projectSessionLog("tools", received, readFileSync(file), "", access);
  if (!native) throw new Error("missing native projection");
  for (const data of [native, restored]) {
    writeFileSync(file, data);
    expect((await capture()).prepared).toBe(0);
  }
}, 30000);

it("项目文档和洞见在同步库中保全图片，缺件时不留下空文档", async () => {
  const path = pathFor("project-insight");
  const relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
  cleanup.push(() => relay.close());
  const left = await fullPeer(path, "left", new LoopbackReplicaProvider(relay.url, relay.token));
  host.directory = left.directory;
  const db = left.db;
  const projectId = ProjectTable.createProject(db, {
    title: "项目",
    desc: [],
    children: [],
    archived: false,
    pinned: false,
  }).id;
  const file = randomUUID() + ".png";
  const doc = await input("~/.editor/resources/" + file);
  const handlers = ProjectTable.getListenEvents();
  const create = () =>
    executeDatabaseCommand(db, handlers["project:mutate-document"], db, {
      action: "create",
      position: { projectId, parentId: 0 },
      item: { ...doc, title: "文档" },
    });
  await expect(create()).rejects.toThrow();
  expect(ProjectTable.getProject(db, projectId).children).toEqual([]);
  const bytes = await sharp({ create: { width: 3, height: 2, channels: 3, background: "#123456" } })
    .png()
    .toBuffer();
  writeFileSync(join(left.directory, "resources", file), bytes);
  const parent = await create();
  const item = {
    ...doc,
    title: "文档",
    projectItemType: EProjectItemType.Document,
    children: [],
    refType: "" as const,
    refId: 0,
    whiteboardContentId: 0,
  };
  await executeDatabaseCommand(db, handlers["add-root-project-item"], db, projectId, item);
  await executeDatabaseCommand(db, handlers["add-child-project-item"], db, parent.documentId, item);
  const mark = {
    id: "m",
    kind: "asked",
    why: "原因",
    text: "问题",
    ends: [],
    status: "open",
  } as const;
  const node = Insights.save(db, {
    scope: "topic",
    parentId: null,
    projectId: null,
    label: "主题",
    members: [],
    overview: { overview: "", shift: "" },
    result: { ...emptyResult(), marks: [{ ...mark, ends: [] }] },
    increments: 0,
    model: "m",
  });
  const draft = await createPatternCard(db, node.id, mark.id);
  await executeInsightAction(
    db,
    {
      kind: "compose",
      input: {
        nodeId: node.id,
        key: knowledgeMarkKey({ ...mark, ends: [] }),
        article: { ...doc, title: "文章", author: "", links: [], isDelete: false, bannerBg: "" },
        intent: "写作",
        groupName: "素材",
        fromCardId: draft.card.id,
      },
    },
    () => undefined
  );
  const ids = db
    .prepare("SELECT content_id FROM project_item UNION ALL SELECT content_id FROM articles")
    .pluck()
    .all() as number[];
  expect(ids).toHaveLength(4);
  for (const id of ids) {
    const ref = stored(left, id).content[0].url;
    if (typeof ref !== "string") throw new Error("missing image");
    const saved = await left.files.resolve(ref);
    if (!saved) throw new Error("missing file");
    expect(readFileSync(saved)).toEqual(bytes);
  }
}, 30000);

it("伴侣新建带离线图片的项目、文章、卡片与视频笔记时保全附件，项目失败不留下空条目", async () => {
  const path = pathFor("companion-images");
  const relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
  cleanup.push(() => relay.close());
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  const left = await fullPeer(path, "left", provider);
  const right = await fullPeer(path, "right", provider, left.store.checkpoint());
  host.directory = left.directory;
  const db = left.db;
  const projectId = ProjectTable.createProject(db, {
    title: "来源",
    desc: [],
    children: [],
    archived: false,
    pinned: false,
  }).id;
  const url = "https://example.test/web";
  const file = randomUUID() + ".png";
  const local = "~/.editor/resources/" + file;
  const bytes = await sharp({ create: { width: 2, height: 3, channels: 3, background: "#234567" } })
    .png()
    .toBuffer();
  writeFileSync(join(left.directory, "resources", file), bytes);
  const nodes = [{ type: "image", url: local, children: [{ type: "formatted", text: "" }] }];
  const clip = async (target: "project" | "article" | "card") => {
    const task: ClipTask = {
      owner: "owner",
      senderId: 1,
      time: 1,
      notify: () => undefined,
      context: {
        databaseName: "left",
        connectionId: "left",
        locationId: "left",
        directory: left.directory,
        home: path,
      },
      params: {
        taskId: randomUUID(),
        contextId: "ctx",
        url,
        title: "page",
        html: "<p>test</p>",
        target,
        engine: "smart",
        projectId,
        imageMap: { "https://example.test/image.png": local },
      },
    };
    await prepareClipTask(task, nodes);
    await saveClipTask(task, nodes, "");
  };
  left.store.driver.db.exec(
    "CREATE TEMP TRIGGER reject_web_clip BEFORE INSERT ON web_clip BEGIN SELECT RAISE(ABORT,'clip failure'); END"
  );
  await expect(clip("project")).rejects.toThrow("clip failure");
  for (const table of ["web_link", "project_item", "web_note"])
    expect(db.prepare(`SELECT id FROM ${table}`).all()).toEqual([]);
  left.store.driver.db.exec("DROP TRIGGER reject_web_clip");
  for (const target of ["project", "article", "card"] as const) await clip(target);
  await importVideo({ url: url + ".mp4", projectId, connectionId: "left", noteNodes: nodes });
  for (const id of db.prepare("SELECT id FROM contents").pluck().all() as number[])
    await prepareAndClose(left, id);
  for (const side of [left, right]) await side.sync.start();
  for (let pass = 0; pass < 2; pass++) for (const side of [left, right]) await side.sync.flush();
  for (const table of ["web_clip", "web_note", "articles", "cards", "video_note_item"]) {
    const id = right.db.prepare(`SELECT content_id FROM ${table}`).pluck().get();
    if (typeof id !== "number") throw new Error("未收到正文 " + table);
    const image = ContentTable.getContentById(right.db, id)?.content[0];
    if (!image || !("url" in image) || typeof image.url !== "string")
      throw new Error("未收到图片 " + table);
    const received = await right.files.resolve(image.url);
    if (!received) throw new Error("缺少图片 " + table);
    expect(readFileSync(received)).toEqual(bytes);
  }
}, 30000);

it("划词闪卡在同步库中保留挖空题面和双向答案", async () => {
  const path = pathFor("companion-cards");
  const relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
  cleanup.push(() => relay.close());
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  const side = await fullPeer(path, "left", provider);
  const receiver = await fullPeer(path, "right", provider, side.store.checkpoint());
  host.directory = side.directory;
  const input = {
    url: "https://example.test/term",
    text: "term",
    answer: "meaning",
    connectionId: "left",
  };
  for (const mode of ["cloze", "qa", "reversible"]) {
    const result = await createCompanionFlashcard({ ...input, mode });
    const row = side.db
      .prepare("SELECT prompt,data FROM flashcards WHERE id=?")
      .get(result.cardId) as { prompt: string; data: string };
    expect(row.prompt).toContain("term");
    if (mode === "cloze") expect(row.prompt).toContain("flashcard-blank");
    else expect(JSON.parse(row.data).answer).toBe("meaning");
  }
  await side.sync.start();
  await side.sync.flush();
  await receiver.sync.start();
  await receiver.sync.flush();
  expect(
    receiver.db
      .prepare("SELECT prompt FROM flashcards WHERE json_extract(data,'$.answer')='term'")
      .pluck()
      .get()
  ).toContain("meaning");
});

it("Notebook 剪藏旧库登记复用现存正文，文件缺失时保留资料且重复登记不重写", async () => {
  const directory = pathFor("notebook-legacy");
  const db = new Database(join(directory, "main.db"));
  cleanup.push(() => {
    db.close();
  });
  ensureMainSchema(db);
  const source = ContentIdentityTable.establishBaseline(db).sourceId;
  host.databases.set("legacy", db);
  const files = new ReplicaResourceFiles(
    { driver: { db }, write: body => db.transaction(() => body(db))() },
    join(directory, "replica-resources")
  );
  host.resources.set("legacy", files);
  mkdirSync(join(directory, "resources"), { recursive: true });
  db.prepare(
    "INSERT INTO vibe_learning_project(id,title,create_time,update_time) VALUES(1,'N',1,1)"
  ).run();
  for (const id of [1, 2]) {
    const path = `resources/clip-${id}.md`;
    if (id === 1) writeFileSync(join(directory, path), "旧译文和摘录");
    db.prepare(
      "INSERT INTO vibe_learning_resources(id,project_id,create_time,update_time,name,resource_type,source_type,original_path,markdown_path) VALUES(?,1,1,2,'网页','md','remote',?,?)"
    ).run(id, "~/.editor/" + path, path);
  }
  const prepare = () =>
    withLegacyResourcePreparation(db, () =>
      prepareLegacyLearningResources(db, source, () => undefined)
    );
  await prepare();
  expect(
    await readMarkdownContent({ mainDbName: "legacy", projectId: 1, resourceId: 1 })
  ).toMatchObject({ content: "旧译文和摘录" });
  const missing = ResourceTable.getResourceById(db, 2);
  if (!missing?.markdownPath) throw new Error("缺件资料记录丢失");
  expect(missing).toMatchObject({ id: 2, projectId: 1, name: "网页" });
  await expect(files.resolve(missing.markdownPath)).rejects.toThrow(
    "RESOURCE_ORIGINAL_UNAVAILABLE"
  );
  const changes = db.prepare("SELECT total_changes()").pluck();
  const before = changes.get();
  await prepare();
  expect(changes.get()).toBe(before);
});

it("Notebook 剪藏在同步库批量保存后可单篇更新，接收端按需读取同一份正文", async () => {
  const path = pathFor("notebook-clip");
  const relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
  cleanup.push(() => relay.close());
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  const left = await fullPeer(path, "left", provider);
  const right = await fullPeer(path, "right", provider, left.store.checkpoint());
  host.directory = left.directory;
  const url = "https://example.test/article";
  const legacyFile = randomUUID() + ".png";
  const legacyUrl = "~/.editor/resources/" + legacyFile;
  const legacyBytes = await sharp({
    create: { width: 1, height: 4, channels: 3, background: "#403045" },
  })
    .png()
    .toBuffer();
  const { notebookId } = await batchImportToNotebook({
    connectionId: "left",
    newNotebookTitle: "调研",
    openInTau: false,
    pages: [
      { url, title: "A", markdown: "旧正文" },
      { url: url + "/b", title: "B", markdown: "另一篇\n\n![原图](" + legacyUrl + ")" },
    ],
  });
  // 模拟旧版已同步正文、图片仍留在原设备的资料。
  left.db
    .prepare(
      "UPDATE vibe_learning_resources SET markdown_images=NULL WHERE name IN ('A.md','B.md')"
    )
    .run();
  await recoverNotebookImages("left");
  const marked = left.db
    .prepare("SELECT markdown_images FROM vibe_learning_resources WHERE name='A.md'")
    .pluck()
    .get();
  expect(JSON.parse(String(marked))).toMatchObject({ images: [], pending: false });
  const stable = left.db.prepare("SELECT total_changes()").pluck();
  const before = stable.get();
  await recoverNotebookImages("left");
  expect(stable.get()).toBe(before);
  writeFileSync(join(left.directory, "resources", legacyFile), legacyBytes);
  await recoverNotebookImages("left");
  const original = ResourceTable.getAllResources(left.db).find(row => row.name === "A.md");
  if (!original) throw new Error("批量导入未保存首篇资料");
  const originalFile = await left.files.resolve(original.originalPath);
  if (!originalFile) throw new Error("剪藏原件未保存");
  expect(readFileSync(originalFile, "utf8")).toContain("旧正文");
  const task: ClipTask = {
    owner: "owner",
    senderId: 1,
    time: 1,
    notify: () => undefined,
    context: {
      databaseName: "left",
      connectionId: "left",
      locationId: "left",
      directory: left.directory,
      home: path,
    },
    params: {
      taskId: "update",
      contextId: "context",
      url,
      title: "A",
      html: "<p>正文</p>",
      target: "notebook",
      engine: "smart",
      notebookId,
      updateEntityId: original.id,
    },
  };
  await prepareClipTask(task, []);
  const saved = await saveClipTask(
    task,
    [{ type: "paragraph", children: [{ type: "formatted", text: "正文" }] }],
    "# 新正文"
  );
  expect(saved.entityId).toBe(original.id);
  const imageName = randomUUID() + ".png";
  const imageUrl = "~/.editor/resources/" + imageName;
  const bytes = await sharp({ create: { width: 3, height: 3, channels: 3, background: "#385621" } })
    .png()
    .toBuffer();
  writeFileSync(join(left.directory, "resources", imageName), bytes);
  const fresh: ClipTask = {
    ...task,
    prepared: false,
    params: {
      ...task.params,
      taskId: "fresh",
      imageMap: { "https://example.test/image.png": imageUrl },
      url: url + "/c",
      title: "C",
      updateEntityId: undefined,
    },
  };
  await prepareClipTask(fresh, []);
  await saveClipTask(
    fresh,
    [{ type: "paragraph", children: [{ type: "formatted", text: "单篇" }] }],
    "单篇剪藏\n\n![图](" + imageUrl + ")"
  );
  await left.sync.start();
  await left.sync.flush();
  await right.sync.start();
  await right.sync.flush();
  const received = ResourceTable.getAllResources(right.db);
  for (const [name, text] of [
    ["A.md", "新正文"],
    ["B.md", "另一篇"],
    ["C.md", "单篇剪藏"],
  ]) {
    const row = received.find(item => item.name === name);
    if (!row) throw new Error(`接收端缺少剪藏资料 ${name}`);
    const result = await readMarkdownContent({
      mainDbName: "right",
      projectId: row.projectId,
      resourceId: row.id,
    });
    if (name !== "A.md" && result.content) {
      const document = await readResourceDocument({
        mainDbName: "right",
        projectId: row.projectId,
        resourceId: row.id,
        requestId: randomUUID(),
      });
      if (!document.success) throw new Error(document.error);
      expect(document.source).toBe(result.content);
      const node = document.content.find(item => "type" in item && item.type === "image");
      if (!node || !("url" in node) || typeof node.url !== "string")
        throw new Error("没有图片引用");
      const image = await right.files.resolve(node.url);
      if (!image) throw new Error("缺少 Markdown 图片");
      expect(readFileSync(image)).toEqual(name === "C.md" ? bytes : legacyBytes);
    }
    expect(result.content).toContain(text);
    const file = await right.files.resolve(row.originalPath);
    if (!file) throw new Error(`接收端缺少剪藏原件 ${name}`);
    expect(readFileSync(file, "utf8")).toBe(result.content);
  }
}, 30000);

it("浏览器伴侣送入同步库时，登录页不建档，链接和上传副本都能读取已保存的原件", async () => {
  const left = await peer(pathFor("pdf-handoff"), "left", noNetwork, undefined, false, undefined, {
    pdfs: pdfReplicationPolicy,
  });
  host.directory = left.directory;
  const request = { url: "https://example.test/test.pdf", mode: "remote", connectionId: "left" };
  vi.mocked(fetchMediaStream).mockResolvedValueOnce(new Response("<html>login</html>"));
  await expect(importPdf(request)).rejects.toThrow();
  expect(PdfTable.getPdfList(left.db)).toEqual([]);
  const bytes = Buffer.from("%PDF-1.7\nsource\n%%EOF");
  vi.mocked(fetchMediaStream).mockResolvedValueOnce(new Response(bytes));
  for (const result of [
    await importPdf(request),
    await importPdf({ ...request, mode: "upload", dataBase64: bytes.toString("base64") }),
  ]) {
    const pdf = PdfTable.getPdfById(left.db, result.pdfId);
    expect(pdf.originalUnavailable).toBe(false);
    expect(readFileSync((await left.files.resolve(pdf.filePath))!)).toEqual(bytes);
  }
});

it("打开旧链接可原位补回 PDF，哈希不符时只接受匹配的本地原件，迟到下载不能覆盖新来源", async () => {
  const bytes = Buffer.from("%PDF-1.7\noriginal\n%%EOF");
  const left = await peer(
    pathFor("pdf-recover"),
    "left",
    noNetwork,
    undefined,
    false,
    db => {
      for (const id of [1, 2, 3])
        db.prepare(
          "INSERT INTO pdfs(id,file_path,remote_url,is_local,create_time,update_time,last_page,content_hash) VALUES(?,NULL,?,0,1,2,8,?)"
        ).run(id, "https://example.test/old.pdf", id === 2 ? hash(bytes) : null);
      db.prepare(
        "INSERT INTO pdf_bookmarks(pdf_id,bookmark_payload,create_time,update_time) VALUES(1,'{}',1,1)"
      ).run();
    },
    { pdfs: pdfReplicationPolicy, pdf_bookmarks: pdfBookmarkReplicationPolicy }
  );
  const { db } = left;
  const recover = (id: number, source: "remote" | "local" = "remote") =>
    executeDatabaseCommand(db, PdfTable.getListenEvents()["pdf:recover"], db, {
      id,
      createTime: 1,
      updateTime: 2,
      remoteUrl: "https://example.test/old.pdf",
      source,
    });
  vi.mocked(fetchMediaStream).mockResolvedValueOnce(new Response(bytes));
  const restored = await recover(1);
  expect(restored).toMatchObject({
    id: 1,
    lastPage: 8,
    originalUnavailable: false,
    sourceId: db.prepare("SELECT source_id FROM library_identity WHERE id=1").pluck().get(),
  });
  expect(await recover(1)).toEqual(restored);
  expect(db.prepare("SELECT pdf_id FROM pdf_bookmarks").pluck().all()).toEqual([1]);
  expect(readFileSync((await left.files.resolve(PdfTable.getPdfById(db, 1).filePath))!)).toEqual(
    bytes
  );

  vi.mocked(fetchMediaStream).mockResolvedValueOnce(new Response("%PDF-1.7\nchanged\n%%EOF"));
  expect(await recover(2)).toBe("mismatch");
  expect(PdfTable.getPdfById(db, 2).originalUnavailable).toBe(true);
  const local = join(left.directory, "copy.pdf");
  writeFileSync(local, bytes);
  vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [local] });
  expect(await recover(2, "local")).toMatchObject({
    id: 2,
    originalUnavailable: false,
    contentHash: hash(bytes),
  });

  vi.mocked(fetchMediaStream).mockImplementationOnce(async () => {
    db.prepare("UPDATE pdfs SET remote_url=? WHERE id=3").run("https://example.test/new.pdf");
    return new Response(bytes);
  });
  await expect(recover(3)).rejects.toThrow();
  expect(PdfTable.getPdfById(db, 3)).toMatchObject({
    originalUnavailable: true,
    remoteUrl: "https://example.test/new.pdf",
  });
});

it("普通文件下载和已取消的旧会话准备不能把 404 转为缺件", async () => {
  const input = {
    directory: pathFor("remote-not-found"),
    check: () => undefined,
    localPath: () => null,
    download: async () => new Response(null, { status: 404 }),
    files: { importFile: async (file: string) => readFileSync(file).toString("hex") },
  };
  const url = "https://example.org/file.pdf?expires=1";
  await expect(prepareReplicaFileSource(url, input)).rejects.toThrow(/404/);
  await expect(
    prepareReplicaFileSource(url, { ...input, unavailable: () => "missing" })
  ).rejects.toThrow(/404/);
  const controller = new AbortController();
  const cancelled = new Error("cancelled");
  await expect(
    prepareReplicaFileSource(url, {
      ...input,
      check: () => controller.signal.throwIfAborted(),
      download: () => {
        controller.abort(cancelled);
        return input.download();
      },
      unresolved: () => "missing",
    })
  ).rejects.toBe(cancelled);
});

it("整份文件请求拒绝分段与无内容响应，显式零长度原件仍可导入", async () => {
  const directory = pathFor("remote-whole-file");
  const prepare = (response: Response) =>
    prepareReplicaFileSource("https://example.org/source", {
      directory,
      check: () => undefined,
      localPath: () => null,
      download: async () => response,
      files: { importFile: async file => readFileSync(file).toString("hex") },
    });
  for (const status of [200, 206]) {
    await expect(
      prepare(
        new Response("ab", {
          status,
          headers: { "content-length": "2", "content-range": "bytes 0-1/8" },
        })
      )
    ).rejects.toThrow();
  }
  await expect(prepare(new Response(null, { status: 204 }))).rejects.toThrow();
  await expect(prepare(new Response(null, { headers: { "content-length": "0" } }))).resolves.toBe(
    ""
  );
});

it("旧远程PDF缺少历史原件时保留原行并跨端建立缺件基线，不下载今天的文件充当原件", async () => {
  const directory = pathFor("legacy-remote-original"),
    db = new Database(join(directory, "legacy.db"));
  ensureMainSchema(db);
  const source = ContentIdentityTable.establishBaseline(db).sourceId;
  const seed = (database: Database.Database) => {
    for (const [id, path] of [
      [1, ""],
      [2, null],
      [3, "https://example.test/old.pdf"],
    ] as const)
      database
        .prepare(
          "INSERT INTO pdfs(id,file_path,remote_url,is_local,create_time,update_time)VALUES(?,?,?,0,1,2)"
        )
        .run(id, path, "https://example.test/old.pdf");
  };
  seed(db);
  expect(PdfTable.getPdfById(db, 1).originalUnavailable).toBe(false);
  const original = db.prepare("SELECT * FROM pdfs ORDER BY id").all();
  const download = vi.fn(async () => {
    throw new Error("today's bytes are not historical originals");
  });
  try {
    const page = await prepareLegacyPdfSources(db, {
      source,
      directory,
      check: () => undefined,
      localPath: () => null,
      download,
      files: {
        importFile: async () => {
          throw new Error("no snapshot supplied");
        },
      },
    });
    expect(page.unavailable).toEqual(["1", "2", "3"]);
    expect(db.prepare("SELECT * FROM pdfs ORDER BY id").all()).toEqual(original);
    expect(download).not.toHaveBeenCalled();
    const writes = db.prepare("SELECT total_changes()").pluck().get();
    await prepareLegacyPdfSources(db, {
      source,
      directory,
      check: () => undefined,
      localPath: () => null,
      download,
      files: {
        importFile: async () => {
          throw new Error("no snapshot supplied");
        },
      },
    });
    expect(db.prepare("SELECT total_changes()").pluck().get()).toBe(writes);
  } finally {
    db.close();
  }
  const left = await peer(directory, "left", noNetwork, undefined, false, seed, {
    pdfs: pdfReplicationPolicy,
  });
  const right = await peer(
    directory,
    "right",
    noNetwork,
    left.store.checkpoint(),
    false,
    undefined,
    { pdfs: pdfReplicationPolicy }
  );
  const values = (side: Peer) =>
    side.db
      .prepare(
        "SELECT file_path,is_local,remote_url,create_time,update_time FROM pdfs ORDER BY file_path"
      )
      .all();
  expect(values(right)).toEqual(values(left));
  expect(right.db.prepare("SELECT * FROM resource_blobs").all()).toEqual([]);
  expect(PdfTable.getPdfList(right.db).every(pdf => pdf.originalUnavailable)).toBe(true);
});

it(
  "PDF 正式创建与批注入口保全文件和截图，并发新增笔记、书签删除和撤销批注跨端保留",
  async () => {
    const openPeer = fullLibrary ? fullPeer : peer;
    const path = pathFor("pdf-resource-input"),
      remote = await startLocalReplicaRelay({ database: join(path, "relay.db") });
    cleanup.push(() => remote.close());
    const actual = new LoopbackReplicaProvider(remote.url, remote.token),
      faults = { offline: false, lost: false },
      puts: string[] = [];
    const provider: ReplicaObjectProvider = {
      async get(name) {
        if (faults.offline) throw new Error("pdf provider 503");
        return actual.get(name);
      },
      async list(prefix, after) {
        if (faults.offline) throw new Error("pdf provider 503");
        return actual.list(prefix, after);
      },
      async putImmutable(name, bytes) {
        if (faults.offline) throw new Error("pdf provider 503");
        puts.push(name);
        await actual.putImmutable(name, bytes);
        if (faults.lost) {
          faults.lost = false;
          throw new Error("pdf upload acknowledgement lost");
        }
      },
    };
    const selected = {
        pdfs: pdfReplicationPolicy,
        pdf_annotations: pdfAnnotationReplicationPolicy,
        pdf_bookmarks: pdfBookmarkReplicationPolicy,
      },
      left = await openPeer(path, "left", provider, undefined, false, undefined, selected),
      right = await openPeer(
        path,
        "right",
        provider,
        left.store.checkpoint(),
        false,
        db => {
          for (const name of ["pdfs", "pdf_annotations", "pdf_bookmarks"])
            db.prepare("INSERT INTO sqlite_sequence(name,seq)VALUES(?,1000)").run(name);
        },
        selected
      );
    const original = join(left.directory, "resources", "original.pdf"),
      picture = join(left.directory, "resources", "capture.png"),
      originalBytes = Buffer.from("%PDF-1.7\nsource\0unchanged"),
      pictureBytes = Buffer.from([137, 80, 78, 71, 0, 255, 128]);
    writeFileSync(original, originalBytes);
    writeFileSync(picture, pictureBytes);
    const command = PdfTable.getListenEvents(),
      pdf = await executeDatabaseCommand(left.db, command["create-pdf"], left.db, {
        fileName: "original.pdf",
        filePath: original,
        isLocal: true,
        remoteUrl: "",
        tags: [],
        category: "default",
      }),
      { image, paragraph } = await contracts(),
      imageNote = {
        id: "image-note",
        note: [
          {
            type: "image" as const,
            collabId: "annotation-image",
            tauContract: image.id,
            url: picture,
            children: [{ type: "formatted" as const, text: "" }],
          },
        ],
        contracts: { [image.id]: image.contract },
      },
      annotation = await executeDatabaseCommand(left.db, command["add-pdf-annotation"], left.db, {
        pdfId: pdf.id,
        annotation: { id: "engine-object", pageIndex: 0 } as never,
        notes: [imageNote],
        type: "area",
        areaData: {
          captureUrl: picture,
          pageIndex: 0,
          rect: { x: 0, y: 0, width: 10, height: 10 },
        },
      }),
      bookmark = await executeDatabaseCommand(left.db, command["add-pdf-bookmark"], left.db, {
        pdfId: pdf.id,
        bookmark: {
          title: "original",
          target: {
            type: "destination",
            destination: { pageIndex: 0, zoom: { mode: PdfZoomMode.Unknown }, view: [] },
          },
          children: [],
        },
      });
    const sync = async () => {
      for (let pass = 0; pass < 2; pass++)
        for (const side of [left, right]) await side.sync.flush();
    };
    for (const side of [left, right]) await side.sync.start();
    await sync();
    const rightPdf = PdfTable.getPdfList(right.db)[0];
    if (!rightPdf) throw new Error("接收端 PDF 缺失");
    expect(rightPdf.id).not.toBe(pdf.id);
    const remoteAnnotation = PdfTable.getPdfAnnotations(right.db, rightPdf.id)[0],
      remoteBookmark = PdfTable.getPdfBookmarks(right.db, rightPdf.id)[0];
    if (!remoteAnnotation || !remoteBookmark) throw new Error("接收端批注／书签缺失");
    expect(remoteAnnotation.pdfId).toBe(rightPdf.id);
    expect(remoteBookmark.bookmark).toEqual(bookmark.bookmark);
    for (const [reference, bytes] of [
      [rightPdf.filePath, originalBytes],
      [remoteAnnotation.areaData?.captureUrl, pictureBytes],
    ] as const) {
      if (!reference) throw new Error("托管资源引用缺失");
      const resolved = await right.files.resolve(reference);
      if (!resolved) throw new Error("接收端原字节未就绪");
      expect(readFileSync(resolved)).toEqual(bytes);
    }
    const extraNote = (id: string) => ({
      id,
      note: [
        {
          type: "paragraph" as const,
          collabId: id,
          tauContract: paragraph.id,
          children: [{ type: "formatted" as const, text: id }],
        },
      ],
      contracts: { [paragraph.id]: paragraph.contract },
    });
    await executeDatabaseCommand(left.db, command["update-pdf-annotation"], left.db, {
      ...annotation,
      notes: [...annotation.notes, extraNote("left-note")],
    });
    await executeDatabaseCommand(right.db, command["update-pdf-annotation"], right.db, {
      ...remoteAnnotation,
      notes: [...remoteAnnotation.notes, extraNote("right-note")],
    });
    executeDatabaseCommand(right.db, command["delete-pdf-bookmark"], right.db, remoteBookmark.id);
    executeDatabaseCommand(left.db, command["update-pdf-bookmark"], left.db, {
      ...bookmark,
      bookmark: { ...bookmark.bookmark, title: "concurrent" },
    });
    await sync();
    const expectedNotes = ["image-note", "left-note", "right-note"];
    let commitFaults = 0,
      offlineFaults = 0,
      lostAcknowledgements = 0;
    if (resourcePressure) {
      for (let round = 0; round < 16; round++) {
        for (const side of [left, right]) await side.sync.stop();
        for (const target of [
          { side: left, annotationId: annotation.id, pdfId: pdf.id, actor: "left" },
          { side: right, annotationId: remoteAnnotation.id, pdfId: rightPdf.id, actor: "right" },
        ]) {
          const current = PdfTable.getPdfAnnotationById(target.side.db, target.annotationId);
          if (!current) throw new Error("pressure annotation missing");
          const id = `${target.actor}-${round}`,
            payload = { ...current, notes: [...current.notes, extraNote(id)] },
            write = () =>
              executeDatabaseCommand(
                target.side.db,
                command["update-pdf-annotation"],
                target.side.db,
                payload
              );
          if (round % 4 === 0) {
            const before = target.side.db
                .prepare("SELECT * FROM pdf_annotations ORDER BY id")
                .all(),
              events = target.side.store.frames();
            target.side.db.exec(
              "CREATE TEMP TABLE pdf_commit_parent(id INTEGER PRIMARY KEY);CREATE TEMP TABLE pdf_commit_child(parent INTEGER REFERENCES pdf_commit_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER fail_pdf_commit AFTER UPDATE ON main.pdf_annotations BEGIN INSERT INTO pdf_commit_child VALUES(-1);END"
            );
            await expect(write()).rejects.toThrow("FOREIGN KEY constraint failed");
            expect(
              target.side.db.prepare("SELECT * FROM pdf_annotations ORDER BY id").all()
            ).toEqual(before);
            expect(target.side.store.frames()).toEqual(events);
            target.side.db.exec(
              "DROP TRIGGER fail_pdf_commit;DROP TABLE pdf_commit_child;DROP TABLE pdf_commit_parent"
            );
            commitFaults++;
          }
          await write();
          await executeDatabaseCommand(target.side.db, command["pdf:patch-meta"], target.side.db, {
            id: target.pdfId,
            patch:
              target.actor === "left"
                ? { title: `library-${round}`, pubYear: 2000 + round }
                : { author: `device-${round}`, venue: `journal-${round}` },
          });
          expectedNotes.push(id);
        }
        if (round % 5 === 0) {
          faults.offline = true;
          await expect(left.sync.start()).rejects.toThrow("pdf provider 503");
          await left.sync.stop();
          faults.offline = false;
          offlineFaults++;
        }
        if (round % 4 === 0) {
          faults.lost = true;
          await expect(left.sync.start()).rejects.toThrow("pdf upload acknowledgement lost");
          lostAcknowledgements++;
        } else await left.sync.start();
        await left.sync.flush();
        await right.sync.start();
        await sync();
        for (const side of [left, right]) {
          const parent = PdfTable.getPdfList(side.db)[0];
          expect(
            PdfTable.getPdfAnnotations(side.db, parent.id)[0]
              .notes.map(note => note.id)
              .sort()
          ).toEqual([...expectedNotes].sort());
          expect(parent.title).toBe(`library-${round}`);
          expect(parent.author).toBe(`device-${round}`);
          expect(parent.pubYear).toBe(2000 + round);
          expect(parent.venue).toBe(`journal-${round}`);
          expect(parent.updateTime).toBe(pdf.updateTime);
          expect(side.sync.status.phase).toBe("idle");
        }
      }
    }
    for (const side of [left, right]) {
      const parent = PdfTable.getPdfList(side.db)[0];
      expect(
        PdfTable.getPdfAnnotations(side.db, parent.id)[0]
          .notes.map(note => note.id)
          .sort()
      ).toEqual([...expectedNotes].sort());
      expect(PdfTable.getPdfBookmarks(side.db, parent.id)).toEqual([]);
    }
    const restoredInput = PdfTable.getPdfAnnotationById(left.db, annotation.id);
    executeDatabaseCommand(left.db, command["delete-pdf-annotation"], left.db, annotation.id);
    const restored = await executeDatabaseCommand(
      left.db,
      command["add-pdf-annotation"],
      left.db,
      restoredInput
    );
    expect(restored.id).toBe(annotation.id);
    await sync();
    const final = PdfTable.getPdfAnnotations(right.db, rightPdf.id);
    expect(final.map(record => record.notes.map(note => note.id).sort())).toEqual([
      [...expectedNotes].sort(),
    ]);
    expect(final[0].areaData).toEqual(restored.areaData);
    if (resourcePressure)
      for (const side of [left, right])
        await side.store.driver.db.backup(join(path, `before-delete-${side.name}.db`));
    expect(canonicalJson(left.store.logicalRows())).toBe(canonicalJson(right.store.logicalRows()));
    const recorded = left.db
      .prepare("SELECT id,payload FROM replica_events ORDER BY actor,sequence")
      .all() as { id: string; payload: Buffer }[];
    const history = recorded.flatMap(frame => {
      const event = JSON.parse(frame.payload.toString("utf8")) as {
        mutations: {
          kind: string;
          row: { table: string };
          fields?: Record<string, { kind: string; values?: { kind: string; value: string }[] }>;
        }[];
      };
      return event.mutations.filter(mutation => mutation.row.table === "pdf_bookmarks");
    });
    expect(history.map(mutation => mutation.kind).sort()).toEqual(["create", "delete", "update"]);
    const payloads = history
      .filter(mutation => mutation.kind !== "delete")
      .map(mutation => {
        const value = mutation.fields?.bookmark_payload?.values?.[0];
        if (value?.kind !== "text") throw new Error("用户书签操作缺少原始载荷");
        return JSON.parse(value.value);
      });
    expect(payloads.sort((a, b) => a.title.localeCompare(b.title))).toEqual([
      { ...bookmark.bookmark, title: "concurrent" },
      bookmark.bookmark,
    ]);
    await executeDatabaseCommand(left.db, command["add-pdf-bookmark"], left.db, {
      pdfId: pdf.id,
      bookmark: bookmark.bookmark,
    });
    await sync();
    executeDatabaseCommand(left.db, command["delete-pdf"], left.db, pdf.id);
    await sync();
    expect(PdfTable.getPdfList(right.db)).toEqual([]);
    expect(right.db.prepare("SELECT * FROM pdf_bookmarks").all()).toEqual([]);
    expect(right.db.prepare("SELECT * FROM pdf_annotations").all()).toEqual([]);
    const retained = await right.files.resolve(rightPdf.filePath);
    if (!retained) throw new Error("已删除 PDF 的历史原件被提前丢弃");
    expect(readFileSync(retained)).toEqual(originalBytes);
    for (const record of recorded)
      expect(
        left.db.prepare("SELECT payload FROM replica_events WHERE id=?").pluck().get(record.id)
      ).toEqual(record.payload);
    if (resourcePressure) {
      await left.close();
      await right.sync.stop();
      const before = puts.length,
        reopened = await openPeer(path, "left", provider);
      await reopened.sync.start();
      await reopened.sync.flush();
      expect(puts.slice(before)).toEqual([]);
      expect(PdfTable.getPdfList(reopened.db)).toEqual([]);
      expect(reopened.store.logicalRows()).toEqual(right.store.logicalRows());
      writeFileSync(
        join(path, "summary.json"),
        JSON.stringify(
          {
            passed: true,
            fullDeclarations: fullLibrary,
            rounds: 16,
            expectedNotes,
            commitFaults,
            offlineFaults,
            lostAcknowledgements,
            coldPuts: 0,
            originalFiles: [
              { file: original, bytes: originalBytes.toString("hex") },
              { file: picture, bytes: pictureBytes.toString("hex") },
            ],
            fullObjectiveComplete: false,
          },
          null,
          2
        )
      );
      console.info("[pdf-resource-pressure]", path);
    }
  },
  resourcePressure ? 180000 : undefined
);

it("关闭会话后的纯正文连写在后台归档前即可逐版回放，再次准备不改变历史或清单", async () => {
  const side = await peer(pathFor("closed-body-history"), "left", noNetwork);
  host.directory = side.directory;
  const { paragraph } = await contracts();
  const content = (text: string) => [
    {
      type: "paragraph" as const,
      collabId: "paragraph",
      tauContract: paragraph.id,
      children: [{ type: "formatted" as const, text }],
    },
  ];
  const { contentId } = await executeDatabaseCommand(
    side.db,
    CardTable.getListenEvents()["create-card"],
    side.db,
    {
      content: content("开始"),
      contracts: { [paragraph.id]: paragraph.contract },
      count: 2,
      tags: [],
      isTop: false,
    }
  );
  await prepareAndClose(side, contentId);
  const { documentId } = stored(side, contentId);
  const entries = () =>
    side.db
      .prepare(`SELECT v.sequence,v.id,r.data FROM content_history_versions v
      JOIN content_history_resources r ON v.id=r.version_id
      WHERE v.document_id=? AND json_extract(v.metadata,'$.kind')='edit' ORDER BY v.sequence`)
      .all(documentId) as { sequence: number; id: string; data: string }[];
  const edits = ["第一次", "第二次", "第三次"];
  for (const text of edits) {
    const current = stored(side, contentId);
    await ContentTable.writeContent(side.db, contentId, {
      content: content(text),
      contracts: current.contracts,
      expectedRevision: current.revision,
    });
  }
  const saved = entries();
  const versions = saved.map(({ id, sequence }) => {
    new HistoryResourceSets(side.db).verify(id);
    const doc = new LibraryHistory(side.db).replay(documentId, sequence);
    try {
      return readNodeDocument(doc).content[0]?.children?.[0]?.text;
    } finally {
      doc.destroy();
    }
  });
  expect(versions).toEqual(edits);
  await prepareAndClose(side, contentId);
  expect(entries()).toEqual(saved);
});

it("正式新建和关闭正文后的替换在提交前保全附件，覆盖同路径并重开后三端历史仍读到各版原件", async () => {
  const path = pathFor("resource-input-runtime"),
    relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
  cleanup.push(() => relay.close());
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  let left = await peer(path, "left", provider);
  const checkpoint = left.store.checkpoint(),
    right = await peer(path, "right", provider, checkpoint),
    oracle = await peer(path, "oracle", provider, checkpoint, true);
  const file = join(left.directory, "resources", "同路径.bin"),
    versions = [
      Buffer.from("创建时原件".repeat(8000)),
      Buffer.from("第一次关闭写入原件".repeat(9000)),
      Buffer.from("第二次关闭写入原件".repeat(10000)),
    ];
  writeFileSync(file, versions[0] ?? Buffer.alloc(0));
  const importFile = left.files.importFile.bind(left.files),
    lockObservations: boolean[] = [];
  const observed = vi.spyOn(left.files, "importFile").mockImplementation(async (...args) => {
    lockObservations.push(left.db.inTransaction);
    return importFile(...args);
  });
  const owner = await create(left, file),
    references = [String(stored(left, owner.contentId).content[0]?.url)];
  resourceReferenceId(references[0] ?? "");
  await prepareAndClose(left, owner.contentId);
  for (let at = 1; at < versions.length; at++) {
    writeFileSync(file, versions[at] ?? Buffer.alloc(0));
    await write(left, owner.contentId, file, `[冷写${at}]`);
    references.push(String(stored(left, owner.contentId).content[0]?.url));
    await prepareAndClose(left, owner.contentId);
  }
  expect(new Set(references).size).toBe(versions.length);
  expect(lockObservations).toEqual([false, false, false]);
  observed.mockRestore();
  const archive = left.db
    .prepare("SELECT id,metadata,state FROM content_history_versions ORDER BY id")
    .all();
  await left.close();
  left = await peer(path, "left", provider);
  for (const side of [left, right, oracle]) await side.sync.start();
  for (let pass = 0; pass < 2; pass++)
    for (const side of [left, right, oracle]) await side.sync.flush();
  for (const side of [left, right, oracle]) {
    expect(
      side.db.prepare("SELECT id,metadata,state FROM content_history_versions ORDER BY id").all()
    ).toEqual(archive);
    const found = new Set<string>();
    for (const row of side.db.prepare("SELECT id,sequence FROM content_history_versions").all() as {
      id: string;
      sequence: number;
    }[]) {
      const inventory = new HistoryResourceSets(side.db).verify(row.id);
      expect(inventory.unresolved).toEqual([]);
      const doc = new LibraryHistory(side.db).replay(owner.document, row.sequence);
      try {
        const reference = String(readNodeDocument(doc).content[0]?.url),
          index = references.indexOf(reference);
        expect(index).toBeGreaterThanOrEqual(0);
        found.add(reference);
        const local = await side.files.resolve(reference);
        if (!local) throw new Error("cold historical file missing");
        expect(readFileSync(local)).toEqual(versions[index]);
      } finally {
        doc.destroy();
      }
    }
    expect([...found].sort()).toEqual([...references].sort());
    expect(canonicalJson(side.store.logicalRows())).toBe(canonicalJson(left.store.logicalRows()));
    expect(side.db.pragma("integrity_check", { simple: true })).toBe("ok");
    expect(side.db.pragma("foreign_key_check")).toEqual([]);
    const contentId = localContent(side, owner.document);
    expect(JSON.stringify(stored(side, contentId).content)).toContain("[冷写1][冷写2]");
  }
  const report = {
    path,
    references,
    bytes: versions.map(bytes => ({ hash: hash(bytes), size: bytes.length })),
    peers: 3,
    historicalVersions: archive.length,
    events: left.store.frames().length,
    createdBeforeHistory: true,
    coldWrites: 2,
    reopenedBeforeUpload: true,
    noFileReadUnderWriteLock: true,
    fullReplay: true,
    fullObjectiveComplete: false,
  };
  writeFileSync(join(path, "summary.json"), JSON.stringify(report, null, 2));
  writeFileSync(
    "../../output/replica-business/resource-input-runtime-latest.json",
    JSON.stringify(report, null, 2)
  );
}, 90000);

it("导入、连接或业务事务失败时不创建半份正文，未准备的同步直写被拒绝且原处可重试", async () => {
  const path = pathFor("resource-input-recovery"),
    side = await peer(path, "recovery", noNetwork);
  host.directory = side.directory;
  const file = join(side.directory, "resources", "原件.bin");
  writeFileSync(file, "创建原件");
  const raw = await input(file),
    before = facts(side),
    handler = CardTable.getListenEvents()["create-card"];
  expect(() => side.db.transaction(() => CardTable.createCard(side.db, raw))()).toThrow(
    "附件尚未保全"
  );
  expect(() => CardTable.createCard(side.db, { ...raw, contracts: undefined })).toThrow(
    "契约尚未准备"
  );
  expect(facts(side)).toEqual(before);
  const imports = vi
    .spyOn(side.files, "importFile")
    .mockRejectedValueOnce(new Error("cold import fault"));
  try {
    await expect(executeDatabaseCommand(side.db, handler, side.db, raw)).rejects.toThrow(
      "cold import fault"
    );
  } finally {
    imports.mockRestore();
  }
  expect(facts(side)).toEqual(before);
  const replacement = new Database(":memory:"),
    original = side.files.importFile.bind(side.files),
    changed = vi.spyOn(side.files, "importFile").mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      host.databases.set(side.name, replacement);
      return result;
    });
  try {
    await expect(executeDatabaseCommand(side.db, handler, side.db, raw)).rejects.toThrow(
      "来源已变化"
    );
  } finally {
    changed.mockRestore();
    host.databases.set(side.name, side.db);
    replacement.close();
  }
  expect(facts(side)).toEqual(before);
  side.db.exec(
    "CREATE TEMP TRIGGER fail_resource_owner BEFORE INSERT ON cards BEGIN SELECT RAISE(ABORT,'cold owner fault');END"
  );
  try {
    await expect(executeDatabaseCommand(side.db, handler, side.db, raw)).rejects.toThrow(
      "cold owner fault"
    );
  } finally {
    side.db.exec("DROP TRIGGER fail_resource_owner");
  }
  expect(facts(side)).toEqual(before);
  const card = await executeDatabaseCommand(side.db, handler, side.db, raw);
  await prepareAndClose(side, card.contentId);
  const snapshot = facts(side),
    current = stored(side, card.contentId),
    next = structuredClone(current.content);
  if (!next[0]) throw new Error("image missing");
  next[0].url = file;
  expect(() =>
    ContentTable.updateContent(side.db, card.contentId, {
      content: next as import("slate").Descendant[],
      contracts: current.contracts,
      expectedRevision: current.revision,
    })
  ).toThrow("附件尚未保全");
  expect(facts(side)).toEqual(snapshot);
  const prepared = prepareReplicaContentInput(side.db, raw);
  const inputLeaf = raw.content[1]?.children[0];
  if (!inputLeaf) throw new Error("mutable input leaf missing");
  inputLeaf.text = "调用方后来修改";
  const fixed = await prepared;
  expect(JSON.stringify(fixed.content)).not.toContain("调用方后来修改");
});

function seedMissingImage(db: DatabaseType.Database, contentId: number, reference: string) {
  const original = ContentDocumentTable.read(db, contentId);
  if (!original?.content[0]) throw new Error("原正文图片缺失");
  // 旧版本能把孤立托管引用写进投影，直到首次启用同步才报错。
  original.content[0].url = reference;
  return ContentDocumentTable.commit(db, contentId, original, {
    projection: true,
    expectedRevision: original.revision,
    count: 0,
  });
}

function localContentDatabase() {
  const db = new Database(":memory:");
  cleanup.push(() => {
    db.close();
  });
  ensureMainSchema(db);
  return db;
}

it("未登记的正文可继续编辑原有缺件，但不能把缺清单的附件写入另一篇正文", async () => {
  const db = localContentDatabase();
  const missing = "tau-resource:" + "a".repeat(64);
  const body = await input("https://example.org/old.png");
  const first = ContentTable.createContent(db, body);
  const second = ContentTable.createContent(db, body);
  const old = seedMissingImage(db, first, missing);
  const edit = structuredClone(body);
  edit.content[0].url = missing;
  edit.content[1].children[0].text = "只修改文字";
  await ContentTable.writeContent(db, first, { ...edit, expectedRevision: old.revision });
  const saved = ContentDocumentTable.read(db, first);
  expect(saved?.content[0]?.url).toBe(missing);
  expect(saved?.content[1]?.children?.[0].text).toBe("只修改文字");

  const other = ContentDocumentTable.read(db, second);
  if (!other) throw new Error("另一篇正文缺失");
  await expect(
    ContentTable.writeContent(db, second, { ...edit, expectedRevision: other.revision })
  ).rejects.toThrow();
  expect(ContentDocumentTable.read(db, second)).toEqual(other);
  const before = db.prepare("SELECT id FROM contents ORDER BY id").all();
  expect(() => ContentTable.createContent(db, edit)).toThrow();
  expect(db.prepare("SELECT id FROM contents ORDER BY id").all()).toEqual(before);
});

it("已登记库即使只改文字也不能接纳缺失清单的托管引用", async () => {
  const side = await peer(pathFor("managed-missing-scope"), "left", noNetwork);
  const owner = await create(side, "https://example.org/original.png");
  const missing = "tau-resource:" + "a".repeat(64);
  seedMissingImage(side.db, owner.contentId, missing);
  const before = facts(side);
  await expect(write(side, owner.contentId, missing, "只修改文字")).rejects.toThrow();
  expect(facts(side)).toEqual(before);
});

it("无契约的旧正文修改文字时可保留原图，但不能替换为另一张缺清单的图片", async () => {
  const db = localContentDatabase();
  const missing = "tau-resource:" + "a".repeat(64);
  const { content } = await input(missing);
  db.prepare("INSERT INTO contents(id,create_time,update_time,content) VALUES(1,1,1,?)").run(
    JSON.stringify(content)
  );
  content[1].children[0].text = "保留旧图片";
  await ContentTable.writeContent(db, 1, { content });
  const saved = ContentTable.getContentById(db, 1);
  expect(saved?.content).toEqual(content);
  content[0].url = "tau-resource:" + "b".repeat(64);
  await expect(ContentTable.writeContent(db, 1, { content })).rejects.toThrow();
  expect(ContentTable.getContentById(db, 1)).toEqual(saved);
});

it("本机文章保留原有缺件封面时可修改标签，不能新建或改用缺清单的封面", async () => {
  const db = localContentDatabase();
  const commands = ArticleTable.getListenEvents();
  const body = {
    ...(await input("https://example.org/old.png")),
    title: "文章",
    author: "",
    links: [],
    isDelete: false,
    bannerBg: "",
  };
  const article = await executeDatabaseCommand(db, commands["create-article"], db, body);
  const missing = "tau-resource:" + "a".repeat(64);
  db.prepare("UPDATE articles SET banner_bg=? WHERE id=?").run(missing, article.id);
  const old = ArticleTable.getArticleById(db, article.id);
  const edit = await executeDatabaseCommand(db, commands["update-article"], db, {
    ...old,
    tags: ["保留旧封面"],
  });
  expect(edit).toMatchObject({ tags: ["保留旧封面"], bannerBg: missing });
  await expect(
    executeDatabaseCommand(
      db,
      commands["update-article-banner-bg"],
      db,
      article.id,
      "tau-resource:" + "b".repeat(64)
    )
  ).rejects.toThrow();
  expect(ArticleTable.getArticleById(db, article.id).bannerBg).toBe(missing);
  await expect(
    executeDatabaseCommand(db, commands["create-article"], db, { ...body, bannerBg: missing })
  ).rejects.toThrow();
  expect(ArticleTable.getAllArticles(db).map(row => row.id)).toEqual([article.id]);
});

it("正文拒绝新增临时地址和无法归属的本机预览，原文和既有历史不变", async () => {
  const side = await peer(pathFor("content-link-scope"), "left", noNetwork);
  const owner = await create(side, "https://cdn.example.org/image.png?v=3");
  const before = facts(side);
  for (const url of [
    "https://cdn.example.org/image.png?Expires=1&Signature=temporary",
    "http://127.0.0.1:8200/resources/local.png",
    "https://user:pass@cdn.example.org/image.png",
  ]) {
    await expect(write(side, owner.contentId, url, "错误写入")).rejects.toThrow("本地附件");
    expect(facts(side)).toEqual(before);
  }
  const body = await input("https://cdn.example.org/image.png");
  await expect(
    prepareReplicaContentInput(side.db, {
      ...body,
      bannerBg: "url('http://localhost:8200/resources/local.png')",
    })
  ).rejects.toThrow("本地附件");
  const result = await prepareReplicaContentInput(side.db, {
    ...body,
    bannerBg: "linear-gradient(red, blue)",
  });
  expect(result.bannerBg).toBe("linear-gradient(red, blue)");
  expect(side.db.prepare("SELECT id FROM resource_blobs").all()).toEqual([]);
  // 旧端曾把签名图片原样写入投影，修复后仍须允许修改旁边的文字。
  const old = stored(side, owner.contentId);
  const previous = "https://cdn.example.org/image.png?Signature=legacy";
  old.content[0]!.url = previous;
  ContentDocumentTable.commit(side.db, owner.contentId, old, {
    projection: true,
    expectedRevision: old.revision,
    count: 5,
  });
  await write(side, owner.contentId, previous, "只改文字");
  const edited = stored(side, owner.contentId);
  expect(edited.content[0]?.url).toBe(previous);
  expect(edited.content[1]?.children?.[0]?.text).toContain("只改文字");
});

it("整篇更新可保留本篇旧封面，不能把另一篇文章的旧签名图带回来", async () => {
  const side = await peer(pathFor("article-cover-scope"), "left", noNetwork);
  const first = await create(side, "https://cdn.example.org/image.png", "article");
  const second = await create(side, "https://cdn.example.org/image.png", "article");
  const old = "https://cdn.example.org/cover.png?Signature=old";
  side.db.prepare("UPDATE articles SET banner_bg=? WHERE id=?").run(old, first.id);
  const update = ArticleTable.getListenEvents()["update-article"];
  const article = ArticleTable.getArticleById(side.db, first.id);
  const saved = await executeDatabaseCommand(side.db, update, side.db, {
    ...article,
    tags: ["标签"],
  });
  expect(saved.tags).toEqual(["标签"]);
  expect(saved.bannerBg).toBe(old);
  const other = ArticleTable.getArticleById(side.db, second.id);
  await expect(
    executeDatabaseCommand(side.db, update, side.db, { ...other, bannerBg: old })
  ).rejects.toThrow("本地附件");
  expect(ArticleTable.getArticleById(side.db, second.id).bannerBg).toBe(other.bannerBg);
});

it("日记保留既有天气图片，不能把同一旧签名地址新增到心情", async () => {
  const side = await peer(pathFor("diary-weather-scope"), "left", noNetwork);
  host.directory = side.directory;
  const command = DiaryTable.getListenEvents();
  const entry = await executeDatabaseCommand(side.db, command["create-diary-entry"], side.db, {
    ...(await input("https://cdn.example.org/daily.png")),
    type: "daily" as const,
    date: "2026-12-04",
    weather: null,
    mood: null,
    tags: "[]",
  });
  const weather = JSON.stringify({
    type: "image",
    value: "https://cdn.example.org/weather?Signature=old",
  });
  side.db.prepare("UPDATE diary_entries SET weather=? WHERE id=?").run(weather, entry.id);
  const saved = await executeDatabaseCommand(side.db, command["update-diary-entry"], side.db, {
    id: entry.id,
    weather,
    tags: '["日记"]',
  });
  expect(saved.weather).toBe(weather);
  expect(saved.tags).toBe('["日记"]');
  await expect(
    executeDatabaseCommand(side.db, command["update-diary-entry"], side.db, {
      id: entry.id,
      mood: weather,
    })
  ).rejects.toThrow("本地附件");
});

it("两个库的同名托管附件按发起连接解析，活动库改变不串库，旧位置预览拒绝导入", async () => {
  const path = pathFor("resource-library-isolation"),
    left = await peer(path, "left", noNetwork),
    right = await peer(path, "right", noNetwork);
  const filename = "same.png",
    leftBytes = Buffer.from("left original"),
    rightBytes = Buffer.from("right original");
  writeFileSync(join(left.directory, "resources", filename), leftBytes);
  writeFileSync(join(right.directory, "resources", filename), rightBytes);
  host.directory = right.directory;
  const leftInput = await prepareReplicaContentInput(
    left.db,
    await input("~/.editor/resources/" + filename)
  );
  host.directory = left.directory;
  const rightInput = await prepareReplicaContentInput(
    right.db,
    await input("http://localhost:24678/libraries/right/resources/" + filename)
  );
  const leftRef = String(leftInput.content[0]?.url),
    rightRef = String(rightInput.content[0]?.url);
  expect(leftRef).not.toBe(rightRef);
  const leftFile = await left.files.resolve(leftRef),
    rightFile = await right.files.resolve(rightRef);
  if (!leftFile || !rightFile) throw new Error("isolated resource missing");
  expect(readFileSync(leftFile)).toEqual(leftBytes);
  expect(readFileSync(rightFile)).toEqual(rightBytes);
  await expect(
    prepareReplicaContentInput(
      left.db,
      await input("http://localhost:24678/libraries/right/resources/" + filename)
    )
  ).rejects.toThrow("所属数据库或位置已更改");
});

it("冷写准备期间另一笔提交或打开编辑器会拒绝旧候选，嵌套资源按准确契约导入", async () => {
  const path = pathFor("resource-input-conflicts"),
    side = await peer(path, "conflicts", noNetwork);
  host.directory = side.directory;
  const file = join(side.directory, "resources", "候选.bin");
  writeFileSync(file, "原件");
  const owner = await create(side, file);
  await prepareAndClose(side, owner.contentId);
  const original = side.files.importFile.bind(side.files),
    changed = vi.spyOn(side.files, "importFile").mockImplementationOnce(async (...args) => {
      const ref = await original(...args),
        current = stored(side, owner.contentId),
        content = structuredClone(current.content);
      const leaf = content[1]?.children?.[0];
      if (!leaf) throw new Error("concurrent text leaf missing");
      leaf.text = "并发提交保留";
      ContentTable.updateContent(side.db, owner.contentId, {
        content: content as import("slate").Descendant[],
        contracts: current.contracts,
        expectedRevision: current.revision,
      });
      return ref;
    });
  try {
    await expect(write(side, owner.contentId, file, "旧候选")).rejects.toThrow("修订冲突");
  } finally {
    changed.mockRestore();
  }
  expect(JSON.stringify(stored(side, owner.contentId).content)).toContain("并发提交保留");
  expect(JSON.stringify(stored(side, owner.contentId).content)).not.toContain("旧候选");
  const open = vi.spyOn(side.files, "importFile").mockImplementationOnce(async (...args) => {
    const ref = await original(...args);
    await side.runtime.open({ db: side.db, name: side.name }, { contentId: owner.contentId });
    return ref;
  });
  try {
    await expect(write(side, owner.contentId, file, "迟到覆盖")).rejects.toThrow("会话已变化");
  } finally {
    open.mockRestore();
  }
  const custom = await prepareContentContract("host.gallery", {
      type: "gallery",
      dataVersion: 1,
      kind: "block",
      isVoid: true,
      resources: [{ path: "files[].source", kind: "image", preview: "small" }],
    }),
    preview = join(side.directory, "resources", "预览.bin");
  writeFileSync(preview, "预览原件");
  const value = {
    content: [
      {
        type: "gallery",
        collabId: "gallery",
        tauContract: custom.id,
        url: file,
        files: [{ source: file, small: preview }],
        children: [{ type: "formatted", text: "" }],
      },
    ],
    contracts: { [custom.id]: custom.contract },
  };
  const mapped = await prepareReplicaContentInput(
    side.db,
    value as unknown as { content: import("slate").Descendant[]; contracts: typeof value.contracts }
  );
  const node = mapped.content[0] as unknown as (typeof value.content)[0];
  expect(node.url).toBe(file);
  expect(node.files[0]?.source).toMatch(/^tau-resource:/);
  expect(node.files[0]?.small).toMatch(/^tau-resource:/);
  for (const reference of [node.files[0]?.source, node.files[0]?.small]) {
    if (!reference) throw new Error("nested reference missing");
    const local = await side.files.resolve(reference);
    if (!local) throw new Error("nested file missing");
    expect(["原件", "预览原件"]).toContain(readFileSync(local, "utf8"));
  }
});

it("日记图片与内建图标跨端保留，元数据独立更新且旧随记同日记录不合并", async () => {
  const path = pathFor("diary-source-input");
  const relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
  cleanup.push(() => relay.close());
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  const selected = Object.fromEntries(
    (["daily_notes", "diary_entries", "diary_segments"] as const).map(name => [
      name,
      coreReplication[name].policy,
    ])
  );
  const left = await peer(path, "left", provider, undefined, false, undefined, selected);
  const right = await peer(
    path,
    "right",
    provider,
    left.store.checkpoint(),
    false,
    undefined,
    selected
  );
  const file = join(left.directory, "resources", "weather.bin"),
    bytes = Buffer.from([9, 0, 255, 71]);
  writeFileSync(file, bytes);
  const body = await input(file),
    command = DiaryTable.getListenEvents();
  const entry = await executeDatabaseCommand(left.db, command["create-diary-entry"], left.db, {
    ...body,
    tags: "[]",
    type: "daily" as const,
    date: "2026-12-04",
    weather: JSON.stringify({ type: "image", value: file }),
    mood: JSON.stringify({ type: "image", value: "smiling-face" }),
  });
  const weather = JSON.parse(entry.weather ?? "null");
  expect(weather.value).toMatch(/^tau-resource:/);
  for (const segment of entry.segments) await prepareAndClose(left, segment.contentId);
  const daily = DailyNoteTable.getListenEvents();
  const notes = [];
  for (let index = 0; index < 2; index++) {
    const note = await executeDatabaseCommand(left.db, daily["create-daily-note"], left.db, {
      ...body,
      contentId: 0,
      date: "2026-12-04",
    });
    notes.push(note);
    await prepareAndClose(left, note.contentId);
  }
  for (const side of [left, right]) await side.sync.start();
  const sync = async () => {
    for (let pass = 0; pass < 2; pass++) for (const side of [left, right]) await side.sync.flush();
  };
  await sync();
  const received = DiaryTable.getDiaryEntryByDate(right.db, "2026-12-04");
  if (!received) throw new Error("日记未到达");
  expect(JSON.parse(received.weather ?? "null")).toEqual(weather);
  expect(JSON.parse(received.mood ?? "null")).toEqual({ type: "image", value: "smiling-face" });
  const resolved = await right.files.resolve(weather.value);
  if (!resolved) throw new Error("天气原件未到齐");
  expect(readFileSync(resolved)).toEqual(bytes);
  const documents = (side: Peer) =>
    DailyNoteTable.getAllDailyNotes(side.db)
      .map(note => stored(side, note.contentId).documentId)
      .sort();
  expect(documents(right)).toEqual(
    notes.map(note => stored(left, note.contentId).documentId).sort()
  );
  await executeDatabaseCommand(right.db, command["update-diary-entry"], right.db, {
    id: received.id,
    weather: null,
    mood: JSON.stringify({ type: "image", value: weather.value }),
  });
  await sync();
  const updated = DiaryTable.getDiaryEntryByDate(left.db, "2026-12-04");
  expect(updated?.weather).toBeNull();
  expect(JSON.parse(updated?.mood ?? "null")).toEqual(weather);
  await executeDatabaseCommand(left.db, daily["delete-daily-note"], left.db, notes[0].id);
  await sync();
  expect(documents(right)).toEqual([stored(left, notes[1].contentId).documentId]);
  expect(readFileSync(resolved)).toEqual(bytes);
});

it("正式导入与文章封面复用资源管道，来源属性跨端保留且撤销不丢原文件", async () => {
  const path = pathFor("article-owner-input");
  const relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
  cleanup.push(() => relay.close());
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  const selected = { content_import_origins: importReplication.content_import_origins.policy };
  const left = await peer(path, "left", provider, undefined, false, undefined, selected);
  const right = await peer(
    path,
    "right",
    provider,
    left.store.checkpoint(),
    false,
    db => {
      db.prepare("INSERT INTO sqlite_sequence(name,seq)VALUES('articles',1000)").run();
    },
    selected
  );
  const file = join(left.directory, "resources", "original-cover.bin"),
    bytes = Buffer.from([255, 0, 7, 91]);
  writeFileSync(file, bytes);
  const command = ContentImportTable.getListenEvents(),
    runId = "owner-import";
  executeDatabaseCommand(left.db, command["content-import:history-begin"], left.db, runId);
  const origin = {
    importerId: "tau:keep",
    sourceId: "original.json",
    createdAt: 123,
    properties: { color: "BLUE", attachments: [{ path: "original.png" }] },
  };
  const receipt = await executeDatabaseCommand(left.db, command["content-import:create"], left.db, {
    ...(await input(file)),
    target: "article",
    title: "导入文章",
    runId,
    origin,
  });
  const articleCommand = ArticleTable.getListenEvents();
  const article = await executeDatabaseCommand(
    left.db,
    articleCommand["update-article-banner-bg"],
    left.db,
    receipt.id,
    file
  );
  expect(article.bannerBg).toMatch(/^tau-resource:/);
  await prepareAndClose(left, receipt.contentId);
  for (const side of [left, right]) await side.sync.start();
  const sync = async () => {
    for (let pass = 0; pass < 2; pass++) for (const side of [left, right]) await side.sync.flush();
  };
  await sync();
  const received = ArticleTable.getAllArticles(right.db).find(item => item.title === "导入文章");
  if (!received) throw new Error("导入文章未到达");
  expect(received.id).not.toBe(receipt.id);
  expect(received.bannerBg).toBe(article.bannerBg);
  expect(ContentTable.getContentById(right.db, received.contentId)?.importOrigin).toEqual(origin);
  const resolved = await right.files.resolve(received.bannerBg);
  if (!resolved) throw new Error("文章封面原件未到齐");
  expect(readFileSync(resolved)).toEqual(bytes);
  expect(() =>
    left.db.prepare("UPDATE articles SET banner_bg=? WHERE id=?").run(file, receipt.id)
  ).toThrow("资源外观");
  expect(ArticleTable.getArticleById(left.db, receipt.id).bannerBg).toBe(article.bannerBg);
  const entries = executeDatabaseCommand(
    left.db,
    command["content-import:history-page"],
    left.db,
    runId,
    0
  );
  const entry = entries.find(item => item.receipt.id === receipt.id);
  if (!entry) throw new Error("导入撤销凭据缺失");
  await executeDatabaseCommand(
    left.db,
    command["content-import:history-undo"],
    left.db,
    runId,
    entry
  );
  await sync();
  expect(ArticleTable.getAllArticles(right.db).some(item => item.id === received.id)).toBe(false);
  expect(readFileSync(resolved)).toEqual(bytes);
});

it("已确认检查点之后迟到的主库与缓存历史仍归档，失败保全原分片且空轮次不重复发布", async () => {
  const path = pathFor("late-history-input");
  const relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
  cleanup.push(() => relay.close());
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  const left = await peer(path, "left", provider);
  const right = await peer(path, "right", provider, left.store.checkpoint());
  const file = join(left.directory, "resources", "history-original.bin"),
    bytes = Buffer.from([1, 255, 0, 7]);
  writeFileSync(file, bytes);
  const owner = await create(left, file);
  await prepareAndClose(left, owner.contentId);
  const originalContent = stored(left, owner.contentId).content;
  const checkpoint = ContentDocumentStateTable.read(left.db, owner.contentId);
  if (!checkpoint) throw new Error("正文检查点缺失");
  const { ReplicaIdentities } = await import("@tau/database-replication/reference-storage");
  const identity = new ReplicaIdentities(left.db)
    .all()
    .find(binding => binding.ref.table === "contents");
  if (!identity) throw new Error("内容身份缺失");
  const scope = canonicalJson(["contents", identity.ref.key, identity.ref.birth]);
  const policy = contentPublicationPolicy(left.db, left.store.profile);
  const ready = () => left.store.driver.db.transaction(() => policy.ready(scope))();
  expect(ready()).toBe(true);
  // 正文摘要不变时，原件缺失仍须阻止发布，回滚后可继续发布。
  const raw = left.store.driver.db;
  expect(() =>
    raw.transaction(() => {
      raw.pragma("defer_foreign_keys=ON");
      raw.exec("DELETE FROM resource_blobs");
      expect(ready()).toBe(false);
      throw new Error("rollback missing resource");
    })()
  ).toThrow("rollback missing resource");
  expect(ready()).toBe(true);
  const stage = (
    history: ReturnType<typeof sqliteDocumentHistory>,
    documentId: string,
    operationId: string
  ) => {
    const doc = ContentDocumentStateTable.restore(checkpoint),
      tree = new NodeTree(doc);
    try {
      const before = Y.encodeStateAsUpdate(doc),
        vector = Y.encodeStateVector(doc);
      const nodeId = String(readNodeDocument(doc).content[1]?.collabId);
      tree.insertText(nodeId, 0, operationId, "user");
      const after = Y.encodeStateAsUpdate(doc);
      history.append(documentId, {
        operationId,
        actor: { actorId: "original-author", actorName: "原作者" },
        previousRevision: hash(before),
        revision: hash(after),
        before: () => before,
        after: () => after,
        update: Y.encodeStateAsUpdate(doc, vector),
        mergeable: false,
      });
    } finally {
      tree.dispose();
      doc.destroy();
    }
  };
  const source = String(left.db.prepare("SELECT source_id FROM library_identity").pluck().get());
  left.db.transaction(() => stage(sqliteDocumentHistory(left.db), owner.document, "late-main"))();
  left.runtime.store.db.transaction(() =>
    stage(left.runtime.store.history, JSON.stringify([source, owner.document]), "late-cache")
  )();
  const original = facts(left);
  expect(ready()).toBe(false);
  left.db.exec(
    "CREATE TEMP TRIGGER reject_late_archive BEFORE INSERT ON main.content_history_versions WHEN json_extract(NEW.metadata,'$.operationId')='late-main' BEGIN SELECT RAISE(ABORT,'late-history-commit-failure'); END"
  );
  host.directory = left.directory;
  const failed = await left.runtime.prepareContentPage(
    { db: left.db, name: left.name },
    { pendingOnly: true, includeUnprepared: true }
  );
  expect(failed.results).toContainEqual(
    expect.objectContaining({
      status: "failed",
      contentId: owner.contentId,
      error: expect.stringContaining("late-history-commit-failure"),
    })
  );
  expect(facts(left)).toEqual(original);
  expect(ready()).toBe(false);
  expect(left.store.driver.db.transaction(() => policy.diagnosticScope?.(scope))()).toMatchObject({
    reason: "history",
    step: "history-entry-pending",
    documentHash: replicaDiagnosticId(owner.document),
  });
  left.db.exec("DROP TRIGGER reject_late_archive");
  const prepared = await left.runtime.prepareContentPage(
    { db: left.db, name: left.name },
    { pendingOnly: true, includeUnprepared: true }
  );
  expect(prepared.results).toContainEqual(
    expect.objectContaining({ status: "prepared", contentId: owner.contentId, pending: false })
  );
  expect(ready()).toBe(true);
  for (const side of [left, right]) await side.sync.start();
  const sync = async () => {
    for (let pass = 0; pass < 2; pass++) for (const side of [left, right]) await side.sync.flush();
  };
  await sync();
  for (const side of [left, right]) {
    const archive = new LibraryHistory(side.db);
    for (const operationId of ["late-main", "late-cache"]) {
      const entry = archive.list(owner.document).find(entry => entry.operationId === operationId);
      if (!entry) throw new Error("原历史操作未归档");
      expect(entry.actorId).toBe("original-author");
      const doc = archive.replay(owner.document, entry.sequence);
      try {
        expect(JSON.stringify(readNodeDocument(doc).content)).toContain(operationId);
        const reference = readNodeDocument(doc).content[0]?.url;
        if (typeof reference !== "string") throw new Error("历史附件引用缺失");
        const originalFile = await side.files.resolve(reference);
        if (!originalFile) throw new Error("历史原件未到齐");
        expect(readFileSync(originalFile)).toEqual(bytes);
      } finally {
        doc.destroy();
      }
    }
    expect(stored(side, localContent(side, owner.document)).content).toEqual(originalContent);
  }
  const published = left.store.frames().length + right.store.frames().length;
  await prepareAndClose(left, owner.contentId);
  await sync();
  expect(left.store.frames().length + right.store.frames().length).toBe(published);
  expect(left.db.prepare("SELECT * FROM document_history_payloads ORDER BY rowid").all()).toEqual(
    original.document_history_payloads
  );
});

it("音视频正式生产者跨端保全原字节、正文拥有者及并发说话人名称，删除条目保留共享正文", async () => {
  const path = pathFor("media-source-input");
  const relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
  cleanup.push(() => relay.close());
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  const selected = {
    project: {},
    publish_history: resourceReplication.publish_history.policy,
    publish_selections: resourceReplication.publish_selections.policy,
    resource_sync_blacklist: resourceReplication.resource_sync_blacklist.policy,
    transcriptions: resourceReplication.transcriptions.policy,
    audio_note_sources: audioSourceReplicationPolicy,
    video_notes: videoSourceReplicationPolicy,
    audio_note_entries: coreReplication.audio_note_entries.policy,
    video_note_item: coreReplication.video_note_item.policy,
  };
  const left = await peer(path, "left", provider, undefined, false, undefined, selected);
  const right = await peer(
    path,
    "right",
    provider,
    left.store.checkpoint(),
    false,
    db => {
      for (const name of [
        "audio_note_sources",
        "video_notes",
        "audio_note_entries",
        "video_note_item",
      ])
        db.prepare("INSERT INTO sqlite_sequence(name,seq)VALUES(?,1000)").run(name);
    },
    selected
  );
  const file = join(left.directory, "resources", "original.mp4");
  const bytes = Buffer.from([0, 1, 255, 128, 7, 0, 43]);
  writeFileSync(file, bytes);
  const audio = await executeDatabaseCommand(
    left.db,
    AudioNoteTable.getListenEvents()["create-audio-note"],
    left.db,
    { type: "recording", resourcePath: file }
  );
  const video = await executeDatabaseCommand(
    left.db,
    VideoNoteTable.getListenEvents()["create-empty-video-note"],
    left.db,
    { type: "local", filePath: file }
  );
  const body = await create(left, file);
  await prepareAndClose(left, body.contentId);
  const audioItem = await executeDatabaseCommand(
    left.db,
    AudioNoteItemTable.getListenEvents()["audio-note-item:create"],
    left.db,
    { audioNoteId: audio.id, contentId: body.contentId, title: "音频笔记" }
  );
  await executeDatabaseCommand(
    left.db,
    VideoNoteItemTable.getListenEvents()["video-note-item:create"],
    left.db,
    { videoNoteId: video.id, contentId: body.contentId, title: "视频笔记" }
  );
  await prepareAndClose(left, body.contentId);
  const transcript = await executeDatabaseCommand(
    left.db,
    TranscriptionTable.getListenEvents()["transcription:create"],
    left.db,
    {
      sourceType: "audio",
      sourceId: audio.id,
      sourcePath: file,
      text: "保存的转录",
      language: "zh",
      languageProbability: 1,
      duration: 2,
      processingTime: 1,
      modelSize: "small",
      segments: [{ text: "保存的转录", start: 0, end: 2000 }],
    }
  );
  PublishSelectionTable.upsert(left.db, {
    contentType: "card",
    contentId: body.id,
    parentPath: "notes",
  });
  PublishHistoryTable.upsert(left.db, {
    filePath: "same.html",
    contentHash: "target-a",
    sourceType: "card",
    sourceId: body.id,
    destination: "destination-a",
  });
  PublishHistoryTable.upsert(left.db, {
    filePath: "same.html",
    contentHash: "target-b",
    sourceType: "card",
    sourceId: body.id,
    destination: "destination-b",
  });
  const excludedFile = join(left.directory, "resources", "excluded.bin"),
    excludedBytes = Buffer.from([89, 0, 1, 255, 7]);
  writeFileSync(excludedFile, excludedBytes);
  const exclusion = await executeDatabaseCommand(
    left.db,
    ResourceSyncBlacklistTable.getListenEvents()["resource-sync-blacklist:add"],
    left.db,
    ["excluded.bin"]
  );
  const sync = async () => {
    for (let pass = 0; pass < 2; pass++) for (const side of [left, right]) await side.sync.flush();
  };
  for (const side of [left, right]) await side.sync.start();
  await sync();
  const historyA = PublishHistoryTable.getByPath(right.db, "same.html", "destination-a");
  const historyB = PublishHistoryTable.getByPath(right.db, "same.html", "destination-b");
  expect(historyA?.contentHash).toBe("target-a");
  expect(historyB?.contentHash).toBe("target-b");
  expect(historyA?.target).not.toBe(historyB?.target);
  PublishHistoryTable.delete(right.db, "same.html", "destination-a");
  expect(PublishHistoryTable.getByPath(right.db, "same.html", "destination-b")?.contentHash).toBe(
    "target-b"
  );
  const remoteTranscript = TranscriptionTable.getAllTranscriptions(right.db)[0];
  expect(remoteTranscript.text).toBe("保存的转录");
  expect(remoteTranscript.segments).toEqual([{ text: "保存的转录", start: 0, end: 2000 }]);
  expect(PublishSelectionTable.getAll(right.db)[0]?.contentId).toBe(historyB?.sourceId);
  const excludedId = left.db
    .prepare("SELECT resource_id FROM resource_sync_blacklist WHERE file_name='excluded.bin'")
    .pluck()
    .get() as string;
  expect(excludedId).toMatch(/^[a-f0-9]{64}$/);
  writeFileSync(excludedFile, Buffer.from([8, 8]));
  await prepareReplicaFileForDatabase(left.db, excludedFile, () => undefined);
  expect(
    left.db
      .prepare("SELECT resource_id FROM resource_sync_blacklist WHERE file_name='excluded.bin'")
      .pluck()
      .get()
  ).toBe(excludedId);
  expect(await right.files.resolve(`tau-resource:${excludedId}`)).toBeUndefined();
  await executeDatabaseCommand(
    left.db,
    ResourceSyncBlacklistTable.getListenEvents()["resource-sync-blacklist:remove"],
    left.db,
    { ids: exclusion.map(item => item.id) }
  );
  await sync();
  const restored = await right.files.resolve(`tau-resource:${excludedId}`);
  if (!restored) throw new Error("恢复资源同步后原件未到齐");
  expect(readFileSync(restored)).toEqual(excludedBytes);
  const received = right.db.prepare("SELECT id,meta_info FROM audio_note_sources").get() as {
    id: number;
    meta_info: string;
  };
  const receivedVideo = right.db.prepare("SELECT id,meta_info FROM video_notes").get() as {
    id: number;
    meta_info: string;
  };
  expect(received.id).not.toBe(audio.id);
  expect(remoteTranscript.sourceId).toBe(received.id);
  for (const reference of [
    JSON.parse(received.meta_info).resourcePath,
    JSON.parse(receivedVideo.meta_info).filePath,
  ]) {
    const resolved = await right.files.resolve(reference);
    if (!resolved) throw new Error("接收端媒体原件未到齐");
    expect(readFileSync(resolved)).toEqual(bytes);
  }
  const remoteAudioItem = AudioNoteItemTable.listByAudioNoteId(right.db, received.id)[0];
  const remoteVideoItem = VideoNoteItemTable.getByVideoNoteId(right.db, receivedVideo.id);
  expect(remoteAudioItem.contentId).toBe(remoteVideoItem?.contentId);
  expect(stored(right, remoteAudioItem.contentId).content).toEqual(
    stored(left, body.contentId).content
  );
  // 共享正文标题必须覆盖媒体入口；离线正文编辑不能把改名覆盖回旧值。
  expect(remoteAudioItem.title).toBe("音频笔记");
  expect(remoteVideoItem?.title).toBe("音频笔记");
  await executeDatabaseCommand(
    left.db,
    AudioNoteItemTable.getListenEvents()["audio-note-item:update"],
    left.db,
    { id: audioItem.id, title: "并发后的共同标题" }
  );
  const remoteResource = stored(right, remoteAudioItem.contentId).content[0]?.url;
  if (typeof remoteResource !== "string") throw new Error("接收正文缺少原附件引用");
  await write(right, remoteAudioItem.contentId, remoteResource, "-另一端输入");
  await prepareAndClose(left, body.contentId);
  await prepareAndClose(right, remoteAudioItem.contentId);
  await sync();
  for (const [side, contentId] of [
    [left, body.contentId],
    [right, remoteAudioItem.contentId],
  ] as const) {
    for (const table of ["audio_note_entries", "video_note_item"])
      expect(
        side.db.prepare(`SELECT title FROM ${table} WHERE content_id=?`).pluck().all(contentId)
      ).toEqual(["并发后的共同标题"]);
    expect(JSON.stringify(stored(side, contentId).content)).toContain("-另一端输入");
    const checkpoint = ContentDocumentStateTable.read(side.db, contentId);
    if (!checkpoint) throw new Error("正文检查点缺失");
    const document = ContentDocumentStateTable.restore(checkpoint);
    try {
      expect(readNodeDocument(document).title).toBe("并发后的共同标题");
    } finally {
      document.destroy();
    }
    expect(side.db.prepare("SELECT 1 FROM content_document_intents").get()).toBeUndefined();
  }
  const published = left.store.frames().length + right.store.frames().length;
  await sync();
  expect(left.store.frames().length + right.store.frames().length).toBe(published);
  for (const [side, id, speakers] of [
    [left, audio.id, { a: "甲" }],
    [right, received.id, { b: "乙" }],
  ] as const)
    await executeDatabaseCommand(
      side.db,
      AudioNoteTable.getListenEvents()["update-audio-note-speaker-assignments"],
      side.db,
      { id, expectedSegments: [], expectedSpeakers: {}, speakerIds: [], speakers }
    );
  const remoteTranscriptionId = remoteTranscript.id;
  const beforeBorrowEvents = left.store.frames().length;
  TranscriptionTable.incrementRefCount(left.db, transcript.id);
  expect(left.store.frames().length).toBe(beforeBorrowEvents);
  TranscriptionTable.incrementRefCount(right.db, remoteTranscriptionId);
  await sync();
  expect(TranscriptionTable.getTranscriptionById(right.db, remoteTranscriptionId)?.refCount).toBe(
    2
  );
  expect(AudioNoteTable.getById(right.db, received.id).speakers).toEqual({ a: "甲", b: "乙" });
  await executeDatabaseCommand(
    left.db,
    AudioNoteItemTable.getListenEvents()["audio-note-item:delete"],
    left.db,
    audioItem.id
  );
  await sync();
  expect(AudioNoteItemTable.listByAudioNoteId(right.db, received.id)).toEqual([]);
  expect(stored(right, remoteAudioItem.contentId).content).toEqual(
    stored(left, body.contentId).content
  );
}, 30000);

it.runIf(process.env.TAU_FIVE_LIBRARY_DELETE_STRESS === "1")(
  "五类内容库批量删除与离线更新冲突后不复活，原附件及三端全量事实保持一致",
  async () => {
    const directory = pathFor("five-library-delete");
    const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
    cleanup.push(() => relay.close());
    const provider = new LoopbackReplicaProvider(relay.url, relay.token);
    const left = await fullPeer(directory, "left", provider);
    const checkpoint = left.store.checkpoint();
    const right = await fullPeer(directory, "right", provider, checkpoint);
    const oracle = await fullPeer(directory, "oracle", provider, checkpoint, true);
    const imagePath = join(left.directory, "resources", "original.png");
    const image = await sharp({
      create: { width: 4, height: 4, channels: 3, background: "green" },
    })
      .png()
      .toBuffer();
    writeFileSync(imagePath, image);
    const cards: Awaited<ReturnType<typeof create>>[] = [],
      articles: Awaited<ReturnType<typeof create>>[] = [],
      pdfs = [],
      media = [];
    const commands = MediaNoteLibraryTable.getListenEvents();
    const originals = [{ file: imagePath, bytes: image }];
    for (let index = 0; index < 4; index++) {
      const card = await create(left, imagePath, "card");
      const article = await create(left, imagePath, "article");
      for (const owner of [card, article]) await prepareAndClose(left, owner.contentId);
      cards.push(card);
      articles.push(article);
      const pdfPath = join(left.directory, "resources", `original-${index}.pdf`);
      const pdfBytes = Buffer.from(`%PDF-1.4\n% stress original ${index}\n%%EOF\n`);
      writeFileSync(pdfPath, pdfBytes);
      originals.push({ file: pdfPath, bytes: pdfBytes });
      const pdf = await executeDatabaseCommand(
        left.db,
        PdfTable.getListenEvents()["create-pdf"],
        left.db,
        {
          filePath: pdfPath,
          fileName: `original-${index}.pdf`,
          remoteUrl: "",
          isLocal: true,
          category: "",
          tags: [],
          title: `batch-pdf-${index}`,
        }
      );
      pdfs.push(pdf);
      for (const kind of ["audio", "video"] as const) {
        const file = join(left.directory, "resources", `original-${kind}-${index}.bin`);
        const bytes = Buffer.from([0, 255, kind === "audio" ? 1 : 2, index, 128]);
        writeFileSync(file, bytes);
        originals.push({ file, bytes });
        const item = await executeDatabaseCommand(
          left.db,
          commands["media-note:create-item"],
          left.db,
          {
            kind,
            metaInfo: { type: "local", filePath: file },
            title: `batch-${kind}-${index}`,
            tags: [],
          }
        );
        media.push({ kind, id: item.id, title: `batch-${kind}-${index}` });
      }
    }
    const sync = async () => {
      for (let pass = 0; pass < 2; pass++)
        for (const side of [left, right, oracle]) await side.sync.flush();
    };
    for (const side of [left, right, oracle]) await side.sync.start();
    await sync();
    for (const owner of [...cards, ...articles]) {
      const contentId = localContent(right, owner.document);
      const reference = stored(right, contentId).content[0]?.url;
      if (typeof reference !== "string") throw new Error("remote content resource absent");
      await write(right, contentId, reference, "离线修改仍服从拥有者删除");
      await prepareAndClose(right, contentId);
    }
    for (const pdf of pdfs) {
      const id = right.db
        .prepare("SELECT id FROM pdfs WHERE title=?")
        .pluck()
        .get(pdf.title) as number;
      await executeDatabaseCommand(
        right.db,
        PdfTable.getListenEvents()["pdf:patch-meta"],
        right.db,
        { id, patch: { title: `${pdf.title}-offline` } }
      );
    }
    for (const item of media) {
      const table = item.kind === "audio" ? "audio_note_sources" : "video_notes";
      const id = right.db
        .prepare(`SELECT id FROM ${table} WHERE title=?`)
        .pluck()
        .get(item.title) as number;
      await executeDatabaseCommand(right.db, commands["media-note:patch-meta"], right.db, {
        ref: { kind: item.kind, id },
        patch: { title: `${item.title}-offline` },
      });
    }
    left.db.transaction(() => {
      for (const card of cards) CardTable.deleteCard(left.db, card.id);
      for (const article of articles) ArticleTable.deleteArticleById(left.db, article.id);
    })();
    for (const pdf of pdfs)
      await executeDatabaseCommand(
        left.db,
        PdfTable.getListenEvents()["delete-pdf"],
        left.db,
        pdf.id
      );
    await executeDatabaseCommand(
      left.db,
      commands["media-note:delete-batch"],
      left.db,
      media.map(({ kind, id }) => ({ kind, id })),
      fallbackCommandContext
    );
    await sync();
    const frames = [...left.store.frames(), ...right.store.frames()].reverse();
    for (const frame of frames)
      for (const side of [left, right, oracle]) {
        await side.store.receive(frame);
        await side.store.receive(frame);
      }
    await sync();
    for (const side of [left, right, oracle]) {
      for (const table of ["cards", "articles", "pdfs", "audio_note_sources", "video_notes"])
        expect(side.db.prepare(`SELECT count(*) FROM ${table}`).pluck().get()).toBe(0);
      expect(side.store.logicalRows()).toEqual(oracle.store.logicalRows());
      expect(side.db.pragma("foreign_key_check")).toEqual([]);
      expect(side.store.outcomes().every(outcome => outcome.status === "applied")).toBe(true);
    }
    for (const original of originals) expect(readFileSync(original.file)).toEqual(original.bytes);
    writeFileSync(
      join(directory, "report.json"),
      JSON.stringify({
        passed: true,
        actors: 3,
        ownersDeleted: {
          cards: cards.length,
          articles: articles.length,
          pdfs: pdfs.length,
          audio: media.filter(item => item.kind === "audio").length,
          video: media.filter(item => item.kind === "video").length,
        },
        originalFilesPreserved: originals.length,
      })
    );
  },
  120000
);

it("独立媒体库的真实创建、封面和重定位沿共同资源管道，标签并发与批量删除跨端收敛", async () => {
  const path = pathFor("media-library-input");
  const relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
  cleanup.push(() => relay.close());
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  const selected = {
    video_notes: videoSourceReplicationPolicy,
    audio_note_sources: audioSourceReplicationPolicy,
  };
  const left = await peer(path, "left", provider, undefined, false, undefined, selected);
  const right = await peer(
    path,
    "right",
    provider,
    left.store.checkpoint(),
    false,
    undefined,
    selected
  );
  const commands = MediaNoteLibraryTable.getListenEvents();
  const file = join(left.directory, "resources", "library.mp4");
  const bytes = Buffer.from([0, 255, 1, 128, 3]);
  writeFileSync(file, bytes);
  const source = await executeDatabaseCommand(
    left.db,
    commands["media-note:create-item"],
    left.db,
    {
      kind: "video",
      metaInfo: { type: "local", filePath: file },
      title: "独立来源",
      tags: ["基础"],
    }
  );
  await executeDatabaseCommand(left.db, commands["media-note:patch-meta"], left.db, {
    ref: { kind: "video", id: source.id },
    patch: { coverPath: file },
  });
  const local = MediaNoteLibraryTable.getOne(left.db, { kind: "video", id: source.id });
  if (!local) throw new Error("created library source missing");
  expect(local.sourceMissing).toBe(false);
  for (const side of [left, right]) await side.sync.start();
  const sync = async () => {
    for (let pass = 0; pass < 2; pass++) for (const side of [left, right]) await side.sync.flush();
  };
  await sync();
  const received = right.db
    .prepare("SELECT id,meta_info,cover_path FROM video_notes WHERE title=?")
    .get("独立来源") as { id: number; meta_info: string; cover_path: string };
  for (const reference of [JSON.parse(received.meta_info).filePath, received.cover_path]) {
    const resolved = await right.files.resolve(reference);
    if (!resolved) throw new Error("library resource bytes absent");
    expect(readFileSync(resolved)).toEqual(bytes);
  }
  const image = await sharp({
    create: { width: 4, height: 4, channels: 3, background: "blue" },
  })
    .webp()
    .toBuffer();
  await executeDatabaseCommand(left.db, commands["media-note:save-cover"], left.db, {
    id: source.id,
    image,
    expectedSourcePath: local.sourcePath,
    expectedContentHash: local.contentHash,
    durationMs: 1234,
  });
  await sync();
  const coverBytes = readFileSync(MediaNoteLibraryTable.getCoverFilePath(left.db, source.id));
  for (const [side, id] of [
    [left, source.id],
    [right, received.id],
  ] as const) {
    const entry = MediaNoteLibraryTable.getOne(side.db, { kind: "video", id });
    if (!entry) throw new Error("media source disappeared after cover extraction");
    expect(entry.coverPath).toMatch(/^tau-resource:/);
    expect(entry.durationMs).toBe(1234);
    expect(entry.updateTime).toBe(local.updateTime);
    const resolved = await side.files.resolve(entry.coverPath);
    if (!resolved) throw new Error("extracted cover bytes absent");
    expect(readFileSync(resolved)).toEqual(coverBytes);
  }
  const transcript = {
    kind: "video" as const,
    id: source.id,
    expectedUpdateTime: local.updateTime,
    expectedSource: mediaSourceFingerprint("video", local.metaInfo),
    expectedContentHash: local.contentHash,
    transcript: "跨端字幕",
    transcriptSegments: [{ start: 0, end: 1000, text: "跨端字幕" }],
    transcriptWordSegments: [{ start: 0, end: 1000, text: "跨端字幕" }],
  };
  await executeDatabaseCommand(
    left.db,
    commands["media-note:save-transcript-if-empty"],
    left.db,
    transcript
  );
  await sync();
  for (const [side, id] of [
    [left, source.id],
    [right, received.id],
  ] as const) {
    const row = side.db
      .prepare(
        "SELECT transcript,transcript_segments,transcript_word_segments FROM video_notes WHERE id=?"
      )
      .get(id) as {
      transcript: string;
      transcript_segments: string;
      transcript_word_segments: string;
    };
    expect(row.transcript).toBe(transcript.transcript);
    expect(JSON.parse(row.transcript_segments)).toEqual(transcript.transcriptSegments);
    expect(JSON.parse(row.transcript_word_segments)).toEqual(transcript.transcriptWordSegments);
  }
  for (const [side, id, tag] of [
    [left, source.id, "甲"],
    [right, received.id, "乙"],
  ] as const)
    await executeDatabaseCommand(side.db, commands["media-note:patch-meta"], side.db, {
      ref: { kind: "video", id },
      patch: { tags: ["基础", tag] },
    });
  await sync();
  for (const [side, id] of [
    [left, source.id],
    [right, received.id],
  ] as const)
    expect(
      MediaNoteLibraryTable.getOne(side.db, { kind: "video", id })?.tags.slice().sort()
    ).toEqual(["基础", "甲", "乙"].sort());
  const replacement = join(left.directory, "resources", "replacement.mp4"),
    changed = Buffer.from([7, 0, 255, 8]);
  writeFileSync(replacement, changed);
  await executeDatabaseCommand(left.db, commands["media-note:relink-local"], left.db, {
    ref: { kind: "video", id: source.id },
    filePath: replacement,
  });
  await sync();
  const relocated = JSON.parse(
    right.db
      .prepare("SELECT meta_info FROM video_notes WHERE id=?")
      .pluck()
      .get(received.id) as string
  ).filePath;
  const resolved = await right.files.resolve(relocated);
  if (!resolved) throw new Error("relocated bytes absent");
  expect(readFileSync(resolved)).toEqual(changed);
  await executeDatabaseCommand(
    left.db,
    commands["media-note:delete-batch"],
    left.db,
    [{ kind: "video", id: source.id }],
    fallbackCommandContext
  );
  await sync();
  expect(MediaNoteLibraryTable.getOne(right.db, { kind: "video", id: received.id })).toBeNull();
  expect(readFileSync(file)).toEqual(bytes);
  expect(readFileSync(replacement)).toEqual(changed);
});

it("旧音视频来源升级保全原行且业务提交失败可原处重试", async () => {
  const directory = pathFor("media-source-upgrade");
  const db = new Database(join(directory, "main.db"));
  cleanup.push(() => {
    db.close();
  });
  ensureMainSchema(db);
  const source = ContentIdentityTable.establishBaseline(db).sourceId;
  host.databases.set("legacy-media", db);
  const files = new ReplicaResourceFiles(
    { driver: { db }, write: body => db.transaction(() => body(db))() },
    join(directory, "replica-resources")
  );
  host.resources.set("legacy-media", files);
  const file = join(directory, "original.wav");
  const bytes = Buffer.from([0, 255, 128, 6]);
  writeFileSync(file, bytes);
  const poster = join(directory, "poster.jpg");
  const posterBytes = Buffer.from([255, 216, 255, 217]);
  writeFileSync(poster, posterBytes);
  const videoCover = db.prepare("SELECT cover_path FROM video_notes WHERE id=?").pluck();
  for (const table of ["audio_note_sources", "video_notes"] as const) {
    const metadata = JSON.stringify({ type: "local", filePath: file });
    db.prepare(
      `INSERT INTO ${table}(id,create_time,update_time,meta_info,speakers)VALUES(7,9007199254740993,2,?,'')`
    ).run(metadata);
    if (table === "video_notes")
      db.prepare("UPDATE video_notes SET cover_path=? WHERE id=7").run(poster);
    db.exec(
      `CREATE TEMP TRIGGER fail_media BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'media commit failure');END`
    );
    await expect(prepareLegacyFileSources(db, table, source, () => undefined)).rejects.toThrow(
      "media commit failure"
    );
    expect(db.prepare(`SELECT meta_info FROM ${table}`).pluck().get()).toBe(metadata);
    if (table === "video_notes") expect(videoCover.get(7)).toBe(poster);
    db.exec("DROP TRIGGER fail_media");
    await prepareLegacyFileSources(db, table, source, () => undefined);
    const row = db
      .prepare(`SELECT meta_info,speakers,create_time FROM ${table}`)
      .safeIntegers(true)
      .get() as { meta_info: string; speakers: string; create_time: bigint };
    const resolved = await files.resolve(JSON.parse(row.meta_info).filePath);
    if (!resolved) throw new Error("升级后原件缺失");
    expect(readFileSync(resolved)).toEqual(bytes);
    expect(row.speakers).toBe("{}");
    expect(row.create_time).toBe(9007199254740993n);
    if (table === "video_notes") {
      const archivedCover = await files.resolve(videoCover.get(7) as string);
      if (!archivedCover) throw new Error("视频封面未保全");
      expect(readFileSync(archivedCover)).toEqual(posterBytes);
    }
    const recovered = db.prepare("SELECT count(*) FROM recovery_records").pluck().get();
    await prepareLegacyFileSources(db, table, source, () => undefined);
    expect(db.prepare("SELECT count(*) FROM recovery_records").pluck().get()).toBe(recovered);
  }
  // 旧视频即使来源已就绪，遗留的本地封面也会阻止首次登记。
  const insertVideo = db.prepare(
    "INSERT INTO video_notes(id,create_time,update_time,meta_info,speakers,cover_path)VALUES(?,1,2,?,'{}',?)"
  );
  const remote = "https://example.org/video.mp4";
  insertVideo.run(8, JSON.stringify({ type: "remote", url: remote }), poster);
  insertVideo.run(
    9,
    JSON.stringify({ type: "remote", url: remote }),
    "https://example.org/cover.jpg"
  );
  await prepareLegacyFileSources(db, "video_notes", source, () => undefined);
  expect(videoCover.get(8)).toBe(videoCover.get(7));
  expect(videoCover.get(9)).toBe("https://example.org/cover.jpg");
  expect(readFileSync(poster)).toEqual(posterBytes);
  db.prepare(
    "INSERT INTO articles(id,title,create_time,update_time,tags,banner_bg)VALUES(7,'旧封面',9007199254740993,2,'[]',?)"
  ).run(file);
  db.exec(
    "CREATE TEMP TRIGGER fail_cover BEFORE UPDATE OF banner_bg ON articles BEGIN SELECT RAISE(ABORT,'cover commit failure');END"
  );
  await expect(prepareLegacyFileSources(db, "articles", source, () => undefined)).rejects.toThrow(
    "cover commit failure"
  );
  expect(db.prepare("SELECT banner_bg FROM articles WHERE id=7").pluck().get()).toBe(file);
  db.exec("DROP TRIGGER fail_cover");
  await prepareLegacyFileSources(db, "articles", source, () => undefined);
  const cover = db
    .prepare("SELECT banner_bg,create_time FROM articles WHERE id=7")
    .safeIntegers(true)
    .get() as { banner_bg: string; create_time: bigint };
  const coverFile = await files.resolve(cover.banner_bg);
  if (!coverFile) throw new Error("旧封面原件未保全");
  expect(readFileSync(coverFile)).toEqual(bytes);
  expect(cover.create_time).toBe(9007199254740993n);
  db.exec(
    "INSERT INTO contents(id,create_time,update_time,content,count,ref_count)VALUES(900,10,20,'[]',0,1)"
  );
  db.prepare(
    "INSERT INTO diary_entries(id,type,date,content_id,weather,mood,tags,word_count,create_time,update_time)VALUES(900,'daily','2020-01-01',900,?,?,'[]',0,10,20)"
  ).run(
    JSON.stringify({ type: "image", value: file }),
    JSON.stringify({ type: "image", value: "100-fill" })
  );
  await prepareLegacyFileSources(db, "diary_entries", source, () => undefined);
  const diary = db
    .prepare("SELECT weather,mood,content_id FROM diary_entries WHERE id=900")
    .get() as { weather: string; mood: string; content_id: number };
  expect(JSON.parse(diary.mood)).toEqual({ type: "image", value: "100-fill" });
  expect(diary.content_id).toBe(900);
  expect(
    db.prepare("SELECT content_id FROM diary_segments WHERE diary_id=900").pluck().all()
  ).toEqual([900]);
  const weatherFile = await files.resolve(JSON.parse(diary.weather).value);
  if (!weatherFile) throw new Error("旧天气原件未保全");
  expect(readFileSync(weatherFile)).toEqual(bytes);
  await prepareLegacyFileSources(db, "diary_entries", source, () => undefined);
  expect(
    db.prepare("SELECT content_id FROM diary_segments WHERE diary_id=900").pluck().all()
  ).toEqual([900]);
  db.prepare(
    "INSERT INTO web_link(id,create_time,update_time,title,url,source_type)VALUES(7,9007199254740993,2,'原网页',?,'local')"
  ).run(file);
  await prepareLegacyFileSources(db, "web_link", source, () => undefined);
  const web = db.prepare("SELECT url,create_time FROM web_link").safeIntegers(true).get() as {
    url: string;
    create_time: bigint;
  };
  const resolved = await files.resolve(web.url);
  if (!resolved) throw new Error("升级后网页原件缺失");
  expect(readFileSync(resolved)).toEqual(bytes);
  expect(web.create_time).toBe(9007199254740993n);
  mkdirSync(join(directory, "resources"), { recursive: true });
  writeFileSync(join(directory, "resources", "excluded-old.wav"), bytes);
  ResourceSyncBlacklistTable.add(db, ["excluded-old.wav", "missing-original.wav"]);
  await prepareLegacyFileSources(db, "resource_sync_blacklist", source, () => undefined);
  const excluded = db
    .prepare("SELECT resource_id FROM resource_sync_blacklist WHERE file_name='excluded-old.wav'")
    .pluck()
    .get() as string;
  const excludedPath = await files.resolve(`tau-resource:${excluded}`);
  if (!excludedPath) throw new Error("排除意图的原资源映射缺失");
  expect(readFileSync(excludedPath)).toEqual(bytes);
  expect(
    db
      .prepare(
        "SELECT resource_id FROM resource_sync_blacklist WHERE file_name='missing-original.wav'"
      )
      .pluck()
      .get()
  ).toBeNull();
});

it(
  "网页五表正式生产者传送本地原件、正文与URL谱系，偏好只接受所属笔记且删除后释放",
  async () => {
    const openPeer = fullLibrary ? fullPeer : peer;
    const path = pathFor("web-source-input"),
      relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
    cleanup.push(() => relay.close());
    const provider = new LoopbackReplicaProvider(relay.url, relay.token);
    const selected = {
      project_item: projectReplication.project_item.policy,
      white_board_contents: coreReplication.white_board_contents.policy,
      web_page: webPageReplicationPolicy,
      web_link: resourceReplication.web_link.policy,
      web_clip: resourceReplication.web_clip.policy,
      web_note: resourceReplication.web_note.policy,
      web_view_preference: resourceReplication.web_view_preference.policy,
      entity_lineage: {
        ...entityLineageReplicationPolicy,
        references: fullLibrary
          ? entityLineageReplicationPolicy.references
          : entityLineageReplicationPolicy.references.map(reference => ({
              ...reference,
              variants: Object.fromEntries(
                Object.entries(reference.variants).filter(
                  ([, table]) =>
                    table === null ||
                    ["cards", "articles", "web_clip", "project_item"].includes(table)
                )
              ),
            })),
      },
    };
    const left = await openPeer(path, "left", provider, undefined, false, undefined, selected);
    const right = await openPeer(
      path,
      "right",
      provider,
      left.store.checkpoint(),
      false,
      db => {
        for (const name of [
          "web_link",
          "web_clip",
          "web_note",
          "project_item",
          "cards",
          "contents",
          "entity_lineage",
        ])
          db.prepare("INSERT INTO sqlite_sequence(name,seq)VALUES(?,1000)").run(name);
      },
      selected
    );
    const file = join(left.directory, "resources", "original.html"),
      bytes = Buffer.from("<html>原件\0</html>");
    writeFileSync(file, bytes);
    const link = await executeDatabaseCommand(
      left.db,
      WebLinkTable.getListenEvents()["web-link:create"],
      left.db,
      { title: "本地网页", url: file, sourceType: "local" }
    );
    const body = await create(left, file);
    await prepareAndClose(left, body.contentId);
    const owner = Number(
      left.db
        .prepare(
          "INSERT INTO project_item(create_time,update_time,project_item_type,title)VALUES(1,1,'webview','网页')"
        )
        .run().lastInsertRowid
    );
    const note = await executeDatabaseCommand(
      left.db,
      WebNoteTable.getListenEvents()["web-note:create"],
      left.db,
      { projectItemId: owner, contentId: body.contentId, title: "伴读笔记" }
    );
    const clip = await executeDatabaseCommand(
      left.db,
      WebClipTable.getListenEvents()["web-clip:create"],
      left.db,
      { contentId: body.contentId, url: "https://example.test/source", title: "网页解析" }
    );
    recordClipArchive(left.db, {
      url: "https://example.test/source",
      pageTitle: "来源",
      target: "card",
      entityId: body.id,
      engine: "smart",
    });
    await executeDatabaseCommand(
      left.db,
      WebViewPreferenceTable.getListenEvents()["web-view-preference:set"],
      left.db,
      { projectItemId: owner, preferredContentId: body.contentId }
    );
    expect(() =>
      executeDatabaseCommand(
        left.db,
        WebViewPreferenceTable.getListenEvents()["web-view-preference:set"],
        left.db,
        { projectItemId: owner, preferredContentId: body.contentId + 1000 }
      )
    ).toThrow("不属于");
    const edgeFrame = left.store
      .frames()
      .map(bytes => {
        const frame = JSON.parse(new TextDecoder().decode(bytes));
        return frame.event ?? frame;
      })
      .find(event =>
        event.mutations.some(
          (mutation: { row: { table: string } }) => mutation.row.table === "entity_lineage"
        )
      );
    const edgeMutation = edgeFrame.mutations.find(
      (mutation: { row: { table: string } }) => mutation.row.table === "entity_lineage"
    );
    const kindField = left.store.profile.tables
      .find(table => table.name === "entity_lineage")
      ?.fields.find(field => field.columns[0] === "src_kind");
    if (!kindField) throw new Error("谱系判别字段缺失");
    edgeMutation.fields[kindField.id] = { kind: "values", values: [sqlValue("card")] };
    expect(() =>
      decodeReplicaEvent(new TextEncoder().encode(JSON.stringify(edgeFrame)), left.store.profile, {
        maxBytes: 16 * 1024 * 1024,
        maxMutations: 10000,
        maxDependencies: 10000,
      })
    ).toThrow("多态引用与判别列不一致");
    const sync = async () => {
      for (let pass = 0; pass < 2; pass++)
        for (const side of [left, right]) await side.sync.flush();
    };
    for (const side of [left, right]) await side.sync.start();
    await sync();
    const receivedLink = right.db.prepare("SELECT id,url FROM web_link").get() as {
      id: number;
      url: string;
    };
    expect(receivedLink.id).not.toBe(link.id);
    const resolved = await right.files.resolve(receivedLink.url);
    if (!resolved) throw new Error("接收端网页原件缺失");
    expect(readFileSync(resolved)).toEqual(bytes);
    const receivedNote = right.db
      .prepare("SELECT id,project_item_id,content_id FROM web_note")
      .get() as { id: number; project_item_id: number; content_id: number };
    expect(receivedNote.project_item_id).not.toBe(owner);
    expect(
      WebViewPreferenceTable.getByProjectItemId(right.db, receivedNote.project_item_id)
        ?.preferredContentId
    ).toBe(receivedNote.content_id);
    const edge = right.db
      .prepare("SELECT src_id,dst_id FROM entity_lineage WHERE src_kind='web-page'")
      .get() as { src_id: string; dst_id: string };
    expect(edge.src_id).toBe("https://example.test/source");
    const remoteCard = right.db.prepare("SELECT id FROM cards").get() as { id: number };
    expect(edge.dst_id).toBe(String(remoteCard.id));
    const clipInputs: { actor: string; round: number; title: string; url: string }[] = [];
    let commitFaults = 0;
    if (resourcePressure) {
      for (let round = 0; round < 16; round++) {
        for (const side of [left, right]) await side.sync.stop();
        for (const target of [
          { side: left, contentId: body.contentId, cardId: body.id, projectItemId: owner },
          {
            side: right,
            contentId: receivedNote.content_id,
            cardId: remoteCard.id,
            projectItemId: receivedNote.project_item_id,
          },
        ]) {
          const url = `https://example.test/parallel/${round}`,
            title = `${target.side.name}-${round}`,
            payload = { contentId: target.contentId, url, title },
            writeClip = async () =>
              executeDatabaseCommand(
                target.side.db,
                WebClipTable.getListenEvents()["web-clip:create"],
                target.side.db,
                payload
              );
          if (round % 4 === 0) {
            const original = target.side.db.prepare("SELECT * FROM web_clip ORDER BY id").all(),
              events = target.side.store.frames();
            target.side.db.exec(
              "CREATE TEMP TABLE web_commit_parent(id INTEGER PRIMARY KEY);CREATE TEMP TABLE web_commit_child(parent INTEGER REFERENCES web_commit_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER fail_web_commit AFTER INSERT ON main.web_clip BEGIN INSERT INTO web_commit_child VALUES(-1);END"
            );
            await expect(writeClip()).rejects.toThrow("FOREIGN KEY constraint failed");
            expect(target.side.db.prepare("SELECT * FROM web_clip ORDER BY id").all()).toEqual(
              original
            );
            expect(target.side.store.frames()).toEqual(events);
            target.side.db.exec(
              "DROP TRIGGER fail_web_commit;DROP TABLE web_commit_child;DROP TABLE web_commit_parent"
            );
            commitFaults++;
          }
          await writeClip();
          recordClipArchive(target.side.db, {
            url,
            pageTitle: title,
            target: "card",
            entityId: target.cardId,
            engine: "smart",
          });
          await executeDatabaseCommand(
            target.side.db,
            WebViewPreferenceTable.getListenEvents()["web-view-preference:set"],
            target.side.db,
            {
              projectItemId: target.projectItemId,
              preferredContentId:
                (round % 2 === 0) === (target.side.name === "left") ? target.contentId : null,
            }
          );
          clipInputs.push({ actor: target.side.name, round, title, url });
        }
        await left.sync.start();
        await right.sync.start();
        await sync();
        for (const [side, contentId] of [
          [left, body.contentId],
          [right, receivedNote.content_id],
        ] as const) {
          expect(
            side.db
              .prepare("SELECT title FROM web_clip WHERE content_id=?")
              .pluck()
              .all(contentId)
              .sort()
          ).toEqual(["网页解析", ...clipInputs.map(input => input.title)].sort());
          const edges = side.db
            .prepare(
              "SELECT src_id,dst_id FROM entity_lineage WHERE src_kind='web-page' ORDER BY src_id"
            )
            .all() as { src_id: string; dst_id: string }[];
          expect(edges.map(row => row.src_id)).toEqual(
            [
              ...new Set(["https://example.test/source", ...clipInputs.map(input => input.url)]),
            ].sort()
          );
          expect(
            edges.every(row => row.dst_id === String(side === left ? body.id : remoteCard.id))
          ).toBe(true);
          expect(side.sync.status.phase).toBe("idle");
        }
      }
      for (const side of [left, right])
        await side.store.driver.db.backup(join(path, `before-delete-${side.name}.db`));
    }
    await executeDatabaseCommand(
      left.db,
      WebNoteTable.getListenEvents()["web-note:delete"],
      left.db,
      note.id
    );
    await executeDatabaseCommand(
      left.db,
      WebClipTable.getListenEvents()["web-clip:delete"],
      left.db,
      clip.id
    );
    await sync();
    expect(WebNoteTable.listByProjectItemId(right.db, receivedNote.project_item_id)).toEqual([]);
    expect(
      WebViewPreferenceTable.getByProjectItemId(right.db, receivedNote.project_item_id)
        ?.preferredContentId
    ).toBeNull();
    expect(stored(right, receivedNote.content_id).content).toEqual(
      stored(left, body.contentId).content
    );
    if (resourcePressure) {
      for (const [side, contentId] of [
        [left, body.contentId],
        [right, receivedNote.content_id],
      ] as const) {
        expect(
          side.db
            .prepare("SELECT title FROM web_clip WHERE content_id=?")
            .pluck()
            .all(contentId)
            .sort()
        ).toEqual(clipInputs.map(input => input.title).sort());
        expect(
          side.db.prepare("SELECT ref_count FROM contents WHERE id=?").pluck().get(contentId)
        ).toBe(clipInputs.length + 1);
      }
      const remoteObjects = relay.objects();
      await left.close();
      await right.sync.stop();
      const reopened = await openPeer(path, "left", provider),
        coldPuts: string[] = [];
      const fault = vi.spyOn(provider, "putImmutable").mockImplementation(async name => {
        coldPuts.push(name);
        throw new Error("cold web material was republished");
      });
      try {
        await reopened.sync.start();
        await reopened.sync.flush();
        expect(coldPuts).toEqual([]);
        expect(relay.objects()).toEqual(remoteObjects);
        expect(reopened.store.logicalRows()).toEqual(right.store.logicalRows());
      } finally {
        fault.mockRestore();
      }
      writeFileSync(
        join(path, "summary.json"),
        JSON.stringify(
          {
            passed: true,
            fullDeclarations: fullLibrary,
            rounds: 16,
            clipInputs,
            commitFaults,
            coldPuts: 0,
            originalFile: { file, bytes: bytes.toString("hex") },
            fullObjectiveComplete: false,
          },
          null,
          2
        )
      );
      console.info("[web-source-pressure]", path);
    }
  },
  resourcePressure ? 180000 : undefined
);

it("正式创作板与内嵌表格跨端保持关系、持有及并发忽略资料，接收端可移除连接", async () => {
  const path = pathFor("relations-group"),
    relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
  cleanup.push(() => relay.close());
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  const { default: contentRules, dataTableReplicationPolicy } =
    await import("@tau/db-schema/schema/main/20_content.replication");
  const { default: whiteboardRules } =
    await import("@tau/db-schema/schema/main/12_whiteboard_documents.replication");
  const { entityIdentityReplicationPolicy } =
    await import("@tau/db-schema/schema/main/11_content_contracts.replication");
  const { default: ComposeBoardTable } = await import("../../main/modules/tables/compose-board");
  const { default: ContentLinkTable } = await import("../../main/modules/tables/content-link");
  const { default: DataTableTable } = await import("../../main/modules/tables/data-table");
  const selected = {
    ...Object.fromEntries(
      (
        [
          "compose_boards",
          "white_board_contents",
          "white_boards",
          "diary_entries",
          "diary_segments",
        ] as const
      ).map(name => [name, coreReplication[name].policy])
    ),
    ...Object.fromEntries(
      Object.entries(whiteboardRules).map(([name, value]) => [name, value.policy])
    ),
    content_links: contentRules.content_links.policy,
    data_tables: dataTableReplicationPolicy,
    project_item: projectReplication.project_item.policy,
    plugin_entities: {},
    entity_identities: {
      ...entityIdentityReplicationPolicy,
      references: [
        {
          ...entityIdentityReplicationPolicy.references[0],
          variants: {
            content: "contents",
            card: "cards",
            article: "articles",
            "data-table": "data_tables",
            "whiteboard-content": "white_board_contents",
            whiteboard: "white_boards",
            "project-item": "project_item",
            "todo-group": "todo_group",
            "diary-moment": "diary_segments",
          },
        },
      ],
    },
  };
  const left = await peer(path, "left", provider, undefined, false, undefined, selected);
  const right = await peer(
    path,
    "right",
    provider,
    left.store.checkpoint(),
    false,
    undefined,
    selected
  );
  const pending = DataTableTable.createPending(left.db);
  const contract = await prepareContentContract("host.database", {
    type: "database",
    dataVersion: 1,
    kind: "block",
    isVoid: true,
  });
  const node = {
    type: "database" as const,
    id: "embedded-table",
    height: 240,
    collabId: "table-node",
    entityRef: pending.reference,
    tauContract: contract.id,
    children: [{ type: "formatted" as const, text: "" }],
  };
  const owner = await executeDatabaseCommand(
    left.db,
    CardTable.getListenEvents()["create-card"],
    left.db,
    {
      tags: [],
      isTop: false,
      count: 0,
      contracts: { [contract.id]: contract.contract },
      content: [node],
    }
  );
  await prepareAndClose(left, owner.contentId);
  const file = join(left.directory, "resources", "neighbor.bin");
  writeFileSync(file, Buffer.from([1, 7, 0]));
  const neighbor = await create(left, file);
  await prepareAndClose(left, neighbor.contentId);
  left.db.transaction(() => ComposeBoardTable.ensure(left.db, owner.contentId))();
  left.db.transaction(() =>
    ContentLinkTable.addLinkByContentId(left.db, owner.contentId, neighbor.contentId)
  )();
  for (const side of [left, right]) await side.sync.start();
  const sync = async () => {
    for (let pass = 0; pass < 2; pass++) for (const side of [left, right]) await side.sync.flush();
  };
  await sync();
  const doc = stored(left, owner.contentId).documentId,
    remoteContent = localContent(right, doc);
  const remoteBoard = ComposeBoardTable.get(right.db, remoteContent);
  if (!remoteBoard) throw new Error("创作板未到达");
  for (const side of [left, right]) {
    expect(side.db.prepare("SELECT ref_count FROM data_tables").pluck().get()).toBe(1);
    expect(
      side.db
        .prepare("SELECT count(*) FROM content_entity_relations WHERE entity_kind='data-table'")
        .pluck()
        .get()
    ).toBe(1);
    const localBoard = ComposeBoardTable.get(side.db, localContent(side, doc));
    if (!localBoard) throw new Error("创作板缺失");
    expect(
      side.db
        .prepare("SELECT ref_count FROM white_board_contents WHERE id=?")
        .pluck()
        .get(localBoard.pageId)
    ).toBe(1);
    expect(side.db.prepare("SELECT count(*) FROM content_links").pluck().get()).toBe(1);
  }
  left.db.transaction(() =>
    ComposeBoardTable.dismiss(left.db, owner.contentId, [`card:${owner.id}`])
  )();
  const remoteNeighbor = right.db
    .prepare("SELECT id FROM cards WHERE content_id=?")
    .pluck()
    .get(localContent(right, neighbor.document));
  right.db.transaction(() =>
    ComposeBoardTable.dismiss(right.db, remoteContent, [`card:${remoteNeighbor}`])
  )();
  await sync();
  expect(ComposeBoardTable.get(left.db, owner.contentId)?.dismissed.sort()).toEqual(
    [`card:${owner.id}`, `card:${neighbor.id}`].sort()
  );
  right.db.transaction(() =>
    ContentLinkTable.removeLinkByContentId(
      right.db,
      remoteContent,
      localContent(right, neighbor.document)
    )
  )();
  await sync();
  for (const side of [left, right])
    expect(side.db.prepare("SELECT count(*) FROM content_links").pluck().get()).toBe(0);
  const current = stored(right, remoteContent);
  await ContentTable.writeContent(right.db, remoteContent, {
    content: [],
    contracts: current.contracts,
    expectedRevision: current.revision,
  });
  await prepareAndClose(right, remoteContent);
  await sync();
  for (const side of [left, right]) {
    expect(side.db.prepare("SELECT ref_count FROM data_tables").pluck().get()).toBe(0);
    expect(
      side.db
        .prepare("SELECT count(*) FROM content_entity_relations WHERE entity_kind='data-table'")
        .pluck()
        .get()
    ).toBe(0);
    expect(side.db.prepare("SELECT count(*) FROM data_tables").pluck().get()).toBe(1);
  }
});

it("正式洞见生产者跨端重映射目标与忽略身份，独立处理合并且失败不改原结果和队列", async () => {
  const path = pathFor("insights-group"),
    relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
  cleanup.push(() => relay.close());
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  const { contentInsightReplicationPolicy, knowledgeInsightReplicationPolicy } =
    await import("@tau/db-schema/schema/main/10_core.replication");
  const { dataTableReplicationPolicy, chatSessionReplicationPolicy } =
    await import("@tau/db-schema/schema/main/20_content.replication");
  const { default: ContentAiInsightsTable } =
    await import("../../main/modules/tables/content-ai-insights");
  const { default: KnowledgeAiInsightsTable, markKey } =
    await import("../../main/modules/tables/knowledge-ai-insights");
  const selected = {
    content_ai_insights: contentInsightReplicationPolicy,
    knowledge_ai_insights: knowledgeInsightReplicationPolicy,
    project: projectReplication.project.policy,
    project_item: projectReplication.project_item.policy,
    data_tables: dataTableReplicationPolicy,
    white_board_contents: coreReplication.white_board_contents.policy,
    diary_entries: coreReplication.diary_entries.policy,
    diary_segments: coreReplication.diary_segments.policy,
    plugin_entities: {},
    chat_session: { ...chatSessionReplicationPolicy, references: [] },
    chat_group: {},
  };
  const left = await peer(path, "left", provider, undefined, false, undefined, selected),
    right = await peer(
      path,
      "right",
      provider,
      left.store.checkpoint(),
      false,
      undefined,
      selected
    );
  const file = join(left.directory, "resources", "source.bin");
  writeFileSync(file, Buffer.from([42, 0, 5]));
  const other = join(right.directory, "resources", "other.bin");
  writeFileSync(other, Buffer.from([42, 0, 6]));
  const own = await create(right, other);
  await prepareAndClose(right, own.contentId);
  const a = await create(left, file),
    b = await create(left, file);
  for (const item of [a, b]) await prepareAndClose(left, item.contentId);
  const target = (item: typeof a) => ({
    ref: { kind: "card" as const, id: item.id },
    contentId: item.contentId,
    title: "资料",
    heading: "",
    block: 0,
    excerpt: "原文",
  });
  const bodyResult = (lead: string) => ({
    lead,
    marks: [1, 2].map(index => ({
      id: `${lead}-${index}`,
      kind: "link" as const,
      block: 0,
      anchor: `${lead}-${index}`,
      text: "关联",
      why: "共同上下文",
      target: target(b),
      status: "open" as const,
    })),
    asks: [],
    candidates: 2,
  });
  const endpoint = (item: typeof a) => ({ ...target(item), topic: "主题" });
  const knowledgeResult = (lead: string) => ({
    lead,
    marks: [1, 2].map(index => ({
      id: `${lead}-${index}`,
      kind: "bridge" as const,
      why: "共同上下文",
      ends: [endpoint(a), endpoint(b)],
      status: "open" as const,
    })),
    asks: [],
    growth: [],
    candidates: 2,
    dismissed: [] as string[],
  });
  ContentAiInsightsTable.save(
    left.db,
    {
      contentId: a.contentId,
      textDigest: "old-digest",
      model: "old-model",
      result: bodyResult("old"),
    },
    10
  );
  const knowledge = KnowledgeAiInsightsTable.save(
    left.db,
    {
      scope: "topic",
      parentId: null,
      projectId: null,
      label: "验收主题",
      members: [
        [a.contentId, "a"],
        [b.contentId, "b"],
      ],
      overview: { overview: "旧概述", shift: "" },
      result: knowledgeResult("old"),
      increments: 0,
      model: "old-model",
    },
    null,
    10
  );
  for (const side of [left, right]) await side.sync.start();
  const sync = async () => {
    for (let pass = 0; pass < 2; pass++) for (const side of [left, right]) await side.sync.flush();
  };
  await sync();
  const remoteA = localContent(right, a.document),
    remoteB = localContent(right, b.document);
  const remoteKnowledge = KnowledgeAiInsightsTable.list(right.db).find(
    row => row.label === "验收主题"
  );
  if (!remoteKnowledge) throw new Error("知识洞见未到达");
  expect(remoteA).not.toBe(a.contentId);
  expect(ContentAiInsightsTable.get(right.db, remoteA)?.result.marks[0]?.target?.contentId).toBe(
    remoteB
  );
  const remoteCard = right.db
    .prepare("SELECT id FROM cards WHERE content_id=?")
    .pluck()
    .get(remoteB);
  expect(ContentAiInsightsTable.get(right.db, remoteA)?.result.marks[0]?.target?.ref.id).toBe(
    remoteCard
  );
  expect(remoteKnowledge.members.map(([id]) => id)).toEqual([remoteA, remoteB]);
  expect(ContentAiInsightsTable.setStatus(left.db, a.contentId, "old-1", "linked")).toBe(true);
  expect(ContentAiInsightsTable.setStatus(right.db, remoteA, "old-2", "dismissed")).toBe(true);
  KnowledgeAiInsightsTable.setStatus(left.db, knowledge.id, "old-1", "linked");
  KnowledgeAiInsightsTable.setStatus(right.db, remoteKnowledge.id, "old-2", "dismissed");
  await sync();
  expect(
    ContentAiInsightsTable.get(left.db, a.contentId)?.result.marks.map(mark => mark.status)
  ).toEqual(["linked", "dismissed"]);
  const merged = KnowledgeAiInsightsTable.get(left.db, knowledge.id);
  if (!merged) throw new Error("知识洞见丢失");
  expect(merged.result.marks.map(mark => mark.status)).toEqual(["linked", "dismissed"]);
  expect(merged.result.dismissed).toContain(markKey(merged.result.marks[1]!));
  const before = ContentAiInsightsTable.get(left.db, a.contentId),
    frames = left.store.frames();
  left.db.exec(
    "CREATE TEMP TRIGGER fail_insight BEFORE UPDATE ON content_ai_insights BEGIN SELECT RAISE(ABORT,'insight-write-failed');END"
  );
  expect(() =>
    ContentAiInsightsTable.setStatus(left.db, a.contentId, "old-1", "dismissed")
  ).toThrow("insight-write-failed");
  expect(ContentAiInsightsTable.get(left.db, a.contentId)).toEqual(before);
  expect(left.store.frames()).toEqual(frames);
  left.db.exec("DROP TRIGGER fail_insight");
  ContentAiInsightsTable.save(
    left.db,
    {
      contentId: a.contentId,
      textDigest: "new-digest",
      model: "new-model",
      result: bodyResult("new"),
    },
    20
  );
  ContentAiInsightsTable.setStatus(right.db, remoteA, "old-1", "dismissed");
  await sync();
  for (const [side, id] of [
    [left, a.contentId],
    [right, remoteA],
  ] as const) {
    expect(ContentAiInsightsTable.get(side.db, id)).toMatchObject({
      textDigest: "new-digest",
      model: "new-model",
      result: { lead: "new" },
    });
    expect(side.store.backlog()).toEqual({
      waiting: false,
      conflict: false,
      invalid: false,
      incompatible: false,
    });
  }
});

it("助理本机撤销持有进入共同正文投影，其他设备不取得执行权且最后释放保全正文历史", async () => {
  const path = pathFor("assistant-pins"),
    relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
  cleanup.push(() => relay.close());
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  const { pinSnapshot, releasePins } = await import("../../main/modules/task-assistant/snapshots");
  const left = await peer(path, "left", provider);
  const file = join(left.directory, "resources", "pin.png");
  writeFileSync(file, Buffer.from([137, 80, 78, 71, 0, 1]));
  const body = await create(left, file);
  await prepareAndClose(left, body.contentId);
  const right = await peer(path, "right", provider, left.store.checkpoint());
  const source = stored(left, body.contentId);
  if (!source) throw new Error("撤销原正文缺失");
  left.db.transaction(() => {
    pinSnapshot(left.db, "local-undo", { todo_item: [{ description_content_id: body.contentId }] });
    left.db.prepare("DELETE FROM cards WHERE id=?").run(body.id);
  })();
  left.store.reconcile();
  expect(ContentTable.getContentById(left.db, body.contentId)?.refCount).toBe(1);
  for (const side of [left, right]) await side.sync.start();
  for (let pass = 0; pass < 2; pass++) for (const side of [left, right]) await side.sync.flush();
  const remoteId = localContent(right, source.documentId);
  expect(right.db.prepare("SELECT * FROM task_assistant_content_pin").all()).toEqual([]);
  expect(ContentTable.getContentById(right.db, remoteId)?.refCount).toBe(0);
  expect(stored(right, remoteId).content).toEqual(source.content);
  expect(left.store.logicalRows().some(row => row.ref.table === "task_assistant_content_pin")).toBe(
    false
  );
  left.db.transaction(() => releasePins(left.db, "local-undo"))();
  left.store.reconcile();
  expect(left.db.prepare("SELECT * FROM task_assistant_content_pin").all()).toEqual([]);
  expect(ContentTable.getContentById(left.db, body.contentId)?.refCount).toBe(0);
  expect(stored(left, body.contentId).content).toEqual(source.content);
});

it("助理历史跨端保留原快照与独立请求，另一设备不能恢复或撤销来源执行", async () => {
  const path = pathFor("assistant-operations"),
    relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
  cleanup.push(() => relay.close());
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  const { default: rules } =
    await import("@tau/db-schema/schema/main/51_task_assistant.replication");
  const { TaskAssistantEngine } = await import("../../main/modules/task-assistant/engine");
  const { queryOperations } = await import("../../main/modules/task-assistant/query");
  const { default: TodoGroupTable } = await import("../../main/modules/tables/todo-group");
  const policies = { task_assistant_operation: rules.task_assistant_operation.policy };
  const left = await peer(path, "left", provider, undefined, false, undefined, policies);
  TodoGroupTable.ensureSystemGroups(left.db);
  const right = await peer(
    path,
    "right",
    provider,
    left.store.checkpoint(),
    false,
    undefined,
    policies
  );
  for (const side of [left, right]) await side.sync.start();
  for (let pass = 0; pass < 2; pass++) for (const side of [left, right]) await side.sync.flush();
  const owner = new TaskAssistantEngine(left.db, "desktop-execution"),
    other = new TaskAssistantEngine(right.db, "mobile-execution");
  const l = owner.execute(
    "create_todo",
    { requestId: "shared-request", title: "桌面实际创建" },
    "batch"
  );
  const r = other.execute(
    "create_todo",
    { requestId: "shared-request", title: "另一端实际创建" },
    "batch"
  );
  expect([l.status, r.status]).toEqual(["succeeded", "succeeded"]);
  const raw = left.db
    .prepare("SELECT * FROM task_assistant_operation WHERE id=?")
    .get(l.operationId);
  for (let pass = 0; pass < 2; pass++) for (const side of [left, right]) await side.sync.flush();
  expect(
    right.db.prepare("SELECT * FROM task_assistant_operation WHERE id=?").get(l.operationId)
  ).toEqual(raw);
  const history = queryOperations(right.db, "right", {}, other.origin).items;
  expect(history.find(item => item.operationId === l.operationId)).toMatchObject({
    readOnly: true,
    undoable: false,
  });
  expect(history.find(item => item.operationId === r.operationId)).toMatchObject({
    readOnly: false,
    undoable: true,
  });
  const tasks = right.db.prepare("SELECT id,title,create_time FROM todo_item ORDER BY id").all();
  const denied = other.execute(
    "undo_task_operation",
    { requestId: "foreign-undo", operationId: l.operationId },
    "batch"
  );
  expect(denied).toMatchObject({ status: "failed", error: { code: "NOT_UNDOABLE" } });
  expect(right.db.prepare("SELECT id,title,create_time FROM todo_item ORDER BY id").all()).toEqual(
    tasks
  );
  left.db
    .prepare(
      "UPDATE task_assistant_operation SET status='pending',phase='prepared',before_json='{invalid-original' WHERE id=?"
    )
    .run(l.operationId);
  for (let pass = 0; pass < 2; pass++) for (const side of [left, right]) await side.sync.flush();
  const foreign = right.db
    .prepare("SELECT * FROM task_assistant_operation WHERE id=?")
    .get(l.operationId) as Parameters<InstanceType<typeof TaskAssistantEngine>["recover"]>[0];
  other.recoverPending();
  expect(
    right.db.prepare("SELECT * FROM task_assistant_operation WHERE id=?").get(l.operationId)
  ).toEqual(foreign);
  expect(() => other.recover(foreign)).toThrow("属于另一设备");
  expect(right.db.prepare("SELECT id,title,create_time FROM todo_item ORDER BY id").all()).toEqual(
    tasks
  );
});

it("活动日桶跨端累加，统计同日并发保留完整快照且失败不发布", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 5, 12));
  cleanup.push(() => {
    vi.useRealTimers();
  });
  const path = pathFor("operation-statistics"),
    relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
  cleanup.push(() => relay.close());
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  const { default: rules, statisticReplicationPolicy } =
    await import("@tau/db-schema/schema/main/10_core.replication");
  const { default: StatisticTable } = await import("../../main/modules/tables/statistic");
  const { default: OperationTable } = await import("../../main/modules/tables/operation");
  const selected = {
    operation: rules.operation.policy,
    operation_daily_actor_counts: rules.operation_daily_actor_counts.policy,
    statistic: statisticReplicationPolicy,
  };
  const left = await peer(path, "left", provider, undefined, false, undefined, selected);
  const right = await peer(
    path,
    "right",
    provider,
    left.store.checkpoint(),
    false,
    undefined,
    selected
  );
  for (const [side, mark] of [
    [left, "桌面"],
    [right, "移动分支"],
  ] as const) {
    const file = join(side.directory, "resources", "stat.png");
    writeFileSync(file, Buffer.from([137, 80, 78, 71, 0, 1]));
    const card = await create(side, file);
    await write(side, card.contentId, file, mark);
    await prepareAndClose(side, card.contentId);
    OperationTable.createOperation(side.db, {
      operation_time: new Date(2026, 11, 4, 12).getTime(),
      operation_id: card.id,
      operation_content_type: "card",
      operation_action: "update",
    });
    for (const kind of side === left
      ? ["card", "article", "project-item"]
      : ["project-item", "article", "card"])
      StatisticTable.doStatisticByType(side.db, kind);
  }
  expect(StatisticTable.getStatisticByDateAndType(left.db, "2026-12-04", "card")?.content).toEqual({
    count: 1,
    wordsCount: 8,
  });
  expect(StatisticTable.getStatisticByDateAndType(right.db, "2026-12-04", "card")?.content).toEqual(
    { count: 1, wordsCount: 10 }
  );
  expect(
    OperationTable.getOperationDailyCounts(right.db, 2026).find(day => day.time === "2026-12-04")
      ?.count
  ).toBe(1);
  expect(
    right.db
      .prepare("SELECT SUM(count) FROM operation_daily_actor_counts WHERE date='2026-12-04'")
      .pluck()
      .get()
  ).toBe(1);
  for (const side of [left, right]) {
    OperationTable.getOperationDailyCounts(side.db, 2026);
    await side.sync.start();
  }
  for (let pass = 0; pass < 3; pass++) for (const side of [left, right]) await side.sync.flush();
  const a = StatisticTable.getStatisticByDateAndType(left.db, "2026-12-04", "card")?.content;
  const b = StatisticTable.getStatisticByDateAndType(right.db, "2026-12-04", "card")?.content;
  expect(b).toEqual(a);
  expect(StatisticTable.getStatisticByDate(left.db, "2026-12-04")?.statisticType).toBe(
    StatisticTable.getStatisticByDate(right.db, "2026-12-04")?.statisticType
  );
  expect([
    { count: 1, wordsCount: 8 },
    { count: 1, wordsCount: 10 },
  ]).toContainEqual(a);
  expect(
    right.db
      .prepare("SELECT * FROM statistic WHERE date='2026-12-04' AND statistic_type='card'")
      .all()
  ).toHaveLength(1);
  expect(
    OperationTable.getOperationDailyCounts(right.db, 2026).find(day => day.time === "2026-12-04")
      ?.count
  ).toBe(2);
  const unchanged = left.store.frames();
  StatisticTable.doStatisticByType(left.db, "card");
  expect(left.store.frames()).toEqual(unchanged);
  vi.setSystemTime(new Date(2026, 11, 6, 12));
  left.db.exec(
    "CREATE TEMP TRIGGER reject_statistic BEFORE INSERT ON statistic BEGIN SELECT RAISE(ABORT,'statistic-commit-failure');END"
  );
  expect(() => StatisticTable.doStatisticByType(left.db, "card")).toThrow(
    "statistic-commit-failure"
  );
  expect(left.store.frames()).toEqual(unchanged);
  expect(left.db.prepare("SELECT * FROM statistic WHERE date='2026-12-05'").all()).toEqual([]);
  left.db.exec("DROP TRIGGER reject_statistic");
  StatisticTable.doStatisticByType(left.db, "card");
  expect(StatisticTable.getStatisticByDateAndType(left.db, "2026-12-05", "card")?.content).toEqual({
    count: 2,
    wordsCount: 18,
  });
});

it("白板原资产与历史拥有文件经共同资源管道跨端保全，接收可解析与导出原字节", async () => {
  const { WhiteboardModel } = await import("@tau/collaboration");
  const { prepareWhiteboardContract } = await import("@tau/db-schema/content-contracts");
  const { WhiteboardDocumentRepository } =
    await import("@tau/database-replication/main/whiteboard-repository");
  const { entityIdentityReplicationPolicy } =
    await import("@tau/db-schema/schema/main/11_content_contracts.replication");
  const boardDeclarations = (
    await import("@tau/db-schema/schema/main/12_whiteboard_documents.replication")
  ).default;
  const { CollaborationAssetService } =
    await import("../../main/modules/collaboration/asset-service");
  const { prepareWhiteboardResources, whiteboardResourceFile } =
    await import("../../main/modules/whiteboard-documents/resources");
  const root = pathFor("whiteboard-resource-input"),
    remote = await startLocalReplicaRelay({ database: join(root, "relay.db") });
  cleanup.push(() => remote.close());
  const selected = {
    white_boards: coreReplication.white_boards.policy,
    white_board_contents: coreReplication.white_board_contents.policy,
    whiteboard_documents: boardDeclarations.whiteboard_documents.policy,
    whiteboard_document_pages: boardDeclarations.whiteboard_document_pages.policy,
    whiteboard_entity_relations: boardDeclarations.whiteboard_entity_relations.policy,
    entity_identities: {
      ...entityIdentityReplicationPolicy,
      references: [
        {
          ...entityIdentityReplicationPolicy.references[0],
          variants: {
            content: "contents",
            card: "cards",
            article: "articles",
            whiteboard: "white_boards",
            "whiteboard-content": "white_board_contents",
          },
        },
      ],
    },
  };
  const provider = new LoopbackReplicaProvider(remote.url, remote.token),
    left = await peer(root, "left", provider, undefined, false, undefined, selected),
    right = await peer(
      root,
      "right",
      provider,
      left.store.checkpoint(),
      false,
      undefined,
      selected
    );
  const doc = new Y.Doc({ gc: false }),
    model = new WhiteboardModel(doc);
  cleanup.push(() => {
    model.dispose();
    doc.destroy();
  });
  const page = model.submit([{ type: "create_page", title: "图像页" }], "source").createdIds[0]!;
  const shape = await prepareWhiteboardContract("test.image", {
    type: "test.image",
    dataVersion: 1,
    structure: {},
    resources: [{ path: "image", kind: "image" }],
  });
  await model.installContracts({ [shape.id]: shape.contract });
  const repo = new WhiteboardDocumentRepository(left.db, left.name),
    created = repo.create("resource-board", model, "board");
  const assets = new CollaborationAssetService(left.cache, left.directory, async () => {
    throw new Error("no external authority");
  });
  const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 255, 128, 7]),
    older = Buffer.from([0, 1, 255, 3, 0]);
  const original = join(left.directory, "resources", "original.png"),
    oldFile = join(left.directory, "resources", "older.bin");
  writeFileSync(original, bytes);
  writeFileSync(oldFile, older);
  const reference = await assets.prepareReference("", "resource-board", original),
    oldReference = await assets.prepareReference("", "resource-board", oldFile);
  model.submit(
    [
      {
        type: "create",
        id: "image",
        contractId: shape.id,
        parent: { kind: "page", id: page },
        data: { image: reference },
        geometry: { x: 0, y: 0, width: 100, height: 80, rotation: 0 },
      },
    ],
    "source"
  );
  const candidate = () => ({
    ...created,
    revision: created.revision + 1,
    hash: hash(Y.encodeStateAsUpdate(doc)),
    projectedRevision: created.revision,
    projectedHash: created.hash,
  });
  const before = left.store.frames();
  expect(() => repo.project(candidate(), model)).toThrow("原资源尚未准备");
  expect(left.store.frames()).toEqual(before);
  await prepareWhiteboardResources(left.db, "resource-board", Y.encodeStateAsUpdate(doc), assets, {
    historical: true,
  });
  repo.project(candidate(), model);
  const aliases = JSON.parse(
    left.db
      .prepare("SELECT resources FROM whiteboard_documents WHERE document_id='resource-board'")
      .pluck()
      .get() as string
  );
  expect(Object.keys(aliases).sort()).toEqual([reference, oldReference].sort());
  for (const side of [left, right]) await side.sync.start();
  for (let pass = 0; pass < 4; pass++) for (const side of [left, right]) await side.sync.flush();
  const targetState = right.db
    .prepare("SELECT state,resources FROM whiteboard_documents WHERE document_id='resource-board'")
    .get() as { state: Uint8Array; resources: string };
  expect(JSON.parse(targetState.resources)).toEqual(aliases);
  expect(
    right.cache.db
      .prepare("SELECT count(*) FROM resources WHERE document_id='resource-board'")
      .pluck()
      .get()
  ).toBe(0);
  const targetAssets = new CollaborationAssetService(right.cache, right.directory, async () => {
    throw new Error("no external authority");
  });
  const resolve = (_id: string, ref: string) =>
    whiteboardResourceFile(right.db, "resource-board", ref, () => {});
  for (const [ref, expected] of [
    [reference, bytes],
    [oldReference, older],
  ] as const) {
    const file = await targetAssets.readTransferFile("", "resource-board", ref, 1024, resolve);
    expect(Buffer.from(file.bytes)).toEqual(expected);
  }
  expect(
    (await targetAssets.inspectTransferFile("", "resource-board", reference, resolve)).name
  ).toBe("original.png");
  const previousFrames = left.store.frames().length,
    laterPath = join(left.directory, "resources", "later.bin");
  writeFileSync(laterPath, Buffer.from([3, 2, 1]));
  const later = await assets.prepareReference("", "resource-board", laterPath);
  await prepareWhiteboardResources(left.db, "resource-board", Y.encodeStateAsUpdate(doc), assets, {
    historical: true,
  });
  const publishedAliases = left.store
    .frames()
    .slice(previousFrames)
    .flatMap(frame =>
      (
        readReplicaPublicationFrame(frame, left.store.profile, left.store.limits)?.event ??
        decodeReplicaEvent(frame, left.store.profile, left.store.limits)
      ).mutations.flatMap(mutation => {
        if (mutation.kind === "delete" || mutation.row.table !== "whiteboard_documents") return [];
        const field = mutation.fields.resources;
        return field?.kind === "values" && field.values[0]?.kind === "text"
          ? [Object.keys(JSON.parse(field.values[0].value))]
          : [];
      })
    );
  expect(publishedAliases).toEqual([[later]]);
  const persisted = left.store.frames();
  expect(() =>
    left.db
      .prepare("UPDATE whiteboard_documents SET resources='{}' WHERE document_id='resource-board'")
      .run()
  ).toThrow("不能覆盖或移除");
  expect(left.store.frames()).toEqual(persisted);
  await prepareWhiteboardResources(left.db, "resource-board", Y.encodeStateAsUpdate(doc), assets, {
    historical: true,
  });
  expect(left.store.frames()).toEqual(persisted);
  expect(readFileSync(original)).toEqual(bytes);
  expect(readFileSync(oldFile)).toEqual(older);
});

it("表格实际编辑入口保全附件原字节，字段换型保留历史资源且失败无半行", async () => {
  const { default: contentRules } =
    await import("@tau/db-schema/schema/main/20_content.replication");
  const { databaseItemReplicationPolicy } =
    await import("@tau/db-schema/schema/main/31_module_split.replication");
  const { default: Tables } = await import("../../main/modules/tables/data-table");
  const { default: Items } = await import("../../main/modules/tables/database-item");
  const { readFileSync } = await import("node:fs");
  const path = pathFor("table-group-resources"),
    relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
  cleanup.push(() => relay.close());
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  const selected = {
    data_tables: contentRules.data_tables.policy,
    data_table_views: contentRules.data_table_views.policy,
    data_table_queries: contentRules.data_table_queries.policy,
    database_item: databaseItemReplicationPolicy,
  };
  const left = await peer(path, "left", provider, undefined, false, undefined, selected),
    right = await peer(
      path,
      "right",
      provider,
      left.store.checkpoint(),
      false,
      undefined,
      selected
    );
  const original = Buffer.from([0, 255, 128, 3, 9]);
  const filename = join(left.directory, "picked-original.bin");
  writeFileSync(filename, original);
  const owner = Items.create(left.db, { title: "附件拥有者" });
  const columns = [
    { id: "file", title: "文件", type: "attachment" },
    { id: "image", title: "图", type: "image" },
  ];
  const values = [
    {
      id: "row",
      file: [
        { id: "asset", fileName: "original.bin", filePath: filename, isLocal: true },
        {
          id: "uploaded",
          fileName: "audio.mp3",
          filePath: "https://cdn.example.org/audio.mp3",
          isLocal: false,
        },
      ],
      image: [
        { id: "image", url: filename, alt: "原图" },
        { id: "linked", url: "https://cdn.example.org/image.jpg", alt: "外链" },
      ],
    },
  ];
  await executeDatabaseCommand(left.db, Tables.getListenEvents()["data-table:update"], left.db, {
    id: owner.dataTableId,
    columns,
    rows: values,
  });
  const before = Tables.getById(left.db, owner.dataTableId)!;
  expect(before.rows[0].file[0].filePath).toMatch(/^tau-resource:/);
  expect(values[0].file[0].filePath).toBe(filename);
  for (const side of [left, right]) await side.sync.start();
  const settle = async () => {
    for (let n = 0; n < 2; n++) for (const side of [left, right]) await side.sync.flush();
  };
  await settle();
  const received = right.db
    .prepare(
      "SELECT id FROM data_tables WHERE EXISTS(SELECT 1 FROM json_each(rows) WHERE json_extract(value,'$.id')='row')"
    )
    .pluck()
    .get() as number;
  const remote = Tables.getById(right.db, received)!;
  const reference = remote.rows[0].file[0].filePath;
  expect(remote.rows[0].file[1].filePath).toBe("https://cdn.example.org/audio.mp3");
  expect(remote.rows[0].image[1].url).toBe("https://cdn.example.org/image.jpg");
  expect(readFileSync((await right.files.resolve(reference))!)).toEqual(original);
  const frames = left.store.frames();
  left.db.exec(
    "CREATE TEMP TRIGGER fail_table BEFORE UPDATE ON data_tables BEGIN SELECT RAISE(ABORT,'table disk failure'); END"
  );
  await expect(
    executeDatabaseCommand(left.db, Tables.getListenEvents()["data-table:apply-changes"], left.db, {
      id: owner.dataTableId,
      rows: { upsert: [{ id: "row", file: [] }], remove: [] },
    })
  ).rejects.toThrow("table disk failure");
  expect(Tables.getById(left.db, owner.dataTableId)?.rows).toEqual(before.rows);
  expect(left.store.frames()).toEqual(frames);
  left.db.exec("DROP TRIGGER fail_table");
  await executeDatabaseCommand(
    left.db,
    Tables.getListenEvents()["data-table:apply-changes"],
    left.db,
    {
      id: owner.dataTableId,
      columns: [{ ...columns[0], type: "text" }, columns[1]],
      rows: { upsert: [{ id: "row", file: "换成文本" }], remove: [] },
    }
  );
  await settle();
  expect(Tables.getById(right.db, received)?.rows[0].file).toBe("换成文本");
  expect(readFileSync((await right.files.resolve(reference))!)).toEqual(original);
});

it("旧表格附件准备失败保留原SQL字节，重试保全原行且重复准备无新归档", async () => {
  const { prepareLegacyTableResources } =
    await import("../../main/modules/content-runtime/table-input");
  const { RecoveryRowStore } = await import("@tau/database-replication/recovery-rows");
  const directory = pathFor("table-group-upgrade"),
    db = new Database(join(directory, "main.db"));
  cleanup.push(() => {
    db.close();
  });
  ensureMainSchema(db);
  const source = ContentIdentityTable.establishBaseline(db).sourceId;
  mkdirSync(join(directory, "resources"));
  const filename = join(directory, "resources", "old.bin");
  const bytes = Buffer.from([255, 0, 128, 17]);
  writeFileSync(filename, bytes);
  const rows = ` [ { "id":"old-row", "file":[{"filePath":${JSON.stringify(filename)},"fileName":"原件","extension":17}] } ] `;
  db.prepare(
    "INSERT INTO data_tables(id,create_time,update_time,columns,rows)VALUES(9007199254740993,9007199254740993,2,?,?)"
  ).run('[{"id":"file","type":"attachment","title":"附件"}]', rows);
  host.databases.set("legacy-table", db);
  const files = new ReplicaResourceFiles(
    { driver: { db }, write: body => db.transaction(() => body(db))() },
    join(directory, "replica-resources")
  );
  host.resources.set("legacy-table", files);
  db.exec(
    "CREATE TEMP TRIGGER fail_table_upgrade BEFORE UPDATE ON data_tables BEGIN SELECT RAISE(ABORT,'legacy table failure');END"
  );
  await expect(prepareLegacyTableResources(db, source, () => undefined)).rejects.toThrow(
    "legacy table failure"
  );
  expect(db.prepare("SELECT rows FROM data_tables WHERE id=9007199254740993").pluck().get()).toBe(
    rows
  );
  expect(db.prepare("SELECT count(*) FROM recovery_records").pluck().get()).toBe(0);
  db.exec("DROP TRIGGER fail_table_upgrade");
  const unsafe = rows.replace('"extension":17', '"extension":16,"extension":17');
  const setRows = db.prepare("UPDATE data_tables SET rows=? WHERE id=9007199254740993");
  setRows.run(unsafe);
  await expect(prepareLegacyTableResources(db, source, () => undefined)).rejects.toThrow(
    "无法无损改写"
  );
  expect(db.prepare("SELECT rows FROM data_tables WHERE id=9007199254740993").pluck().get()).toBe(
    unsafe
  );
  expect(db.prepare("SELECT count(*) FROM recovery_records").pluck().get()).toBe(0);
  setRows.run(rows);
  await prepareLegacyTableResources(db, source, () => undefined);
  const recovered = db
    .prepare("SELECT id FROM recovery_records WHERE table_name='data_tables'")
    .pluck()
    .get() as string;
  const archive = new RecoveryRowStore(db, source, new Set(["data_tables"])).read(recovered);
  expect(
    archive.values[archive.header.columns.findIndex(column => column.name === "rows")]
  ).toEqual({ type: "text", bytes: new Uint8Array(Buffer.from(rows)) });
  expect(
    db
      .prepare("SELECT create_time FROM data_tables WHERE id=9007199254740993")
      .safeIntegers(true)
      .pluck()
      .get()
  ).toBe(9007199254740993n);
  const current = JSON.parse(
    db.prepare("SELECT rows FROM data_tables WHERE id=9007199254740993").pluck().get() as string
  );
  expect(readFileSync((await files.resolve(current[0].file[0].filePath))!)).toEqual(bytes);
  await prepareLegacyTableResources(db, source, () => undefined);
  expect(
    db.prepare("SELECT id FROM recovery_records WHERE table_name='data_tables'").pluck().all()
  ).toEqual([recovered]);
});

it("项目三模块共享编号隔离，描述原件和树关系在两端并发创建后保持完整", async () => {
  const { default: Projects } = await import("../../main/modules/tables/project");
  const { default: Databases } = await import("../../main/modules/tables/database-item");
  const { default: Learning } = await import("../../main/modules/tables/vibe-learning-project");
  const { default: modules } =
    await import("@tau/db-schema/schema/main/31_module_split.replication");
  const { entityIdentityReplicationPolicy } =
    await import("@tau/db-schema/schema/main/11_content_contracts.replication");
  const { readFileSync } = await import("node:fs");
  const path = pathFor("project-group-business"),
    relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
  cleanup.push(() => relay.close());
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  const selected = {
    project: projectReplication.project.policy,
    project_item: projectReplication.project_item.policy,
    database_item: modules.database_item.policy,
    vibe_learning_project: modules.vibe_learning_project.policy,
    entity_identities: {
      ...entityIdentityReplicationPolicy,
      references: [
        {
          ...entityIdentityReplicationPolicy.references[0],
          variants: {
            content: "contents",
            card: "cards",
            article: "articles",
            "project-item": "project_item",
            "todo-group": "todo_group",
          },
        },
      ],
    },
  };
  const left = await peer(path, "left", provider, undefined, false, undefined, selected),
    right = await peer(
      path,
      "right",
      provider,
      left.store.checkpoint(),
      false,
      undefined,
      selected
    );
  host.directory = right.directory;
  const collision = await executeDatabaseCommand(
    right.db,
    Databases.getListenEvents()["database-item:create"],
    right.db,
    { title: "另一设备列表" }
  );
  const filename = join(left.directory, "original.png"),
    original = Buffer.from([137, 80, 78, 71, 0, 255, 128]);
  writeFileSync(filename, original);
  const described = await input(filename);
  const description = [described.content[1], described.content[0]];
  const descContracts = described.contracts;
  host.directory = left.directory;
  const project = await executeDatabaseCommand(
    left.db,
    Projects.getListenEvents()["create-project"],
    left.db,
    {
      title: "并发项目",
      children: [],
      desc: description,
      descContracts,
      archived: false,
      pinned: false,
    }
  );
  const database = await executeDatabaseCommand(
    left.db,
    Databases.getListenEvents()["database-item:create"],
    left.db,
    { title: "项目数据库", desc: description, descContracts }
  );
  const learning = await executeDatabaseCommand(
    left.db,
    Learning.getListenEvents()["vibe-learning-project:create"],
    left.db,
    { title: "学习项目", desc: description, descContracts }
  );
  expect(project.id).toBe(collision.id);
  expect(new Set([project.id, database.id, learning.id]).size).toBe(3);
  for (const side of [left, right]) await side.sync.start();
  const settle = async () => {
    for (let i = 0; i < 2; i++) for (const side of [left, right]) await side.sync.flush();
  };
  await settle();
  const received = Projects.getAllProjects(right.db).find(item => item.title === project.title)!;
  expect(received.id).not.toBe(collision.id);
  for (const [table, title] of [
    ["project", project.title],
    ["database_item", database.title],
    ["vibe_learning_project", learning.title],
  ]) {
    const row = right.db
      .prepare(`SELECT desc,desc_contracts FROM ${table} WHERE title=?`)
      .get(title) as { desc: string; desc_contracts: string };
    const nodes = JSON.parse(row.desc),
      reference = nodes[1].url;
    expect(readFileSync((await right.files.resolve(reference))!)).toEqual(original);
    expect(Object.keys(JSON.parse(row.desc_contracts)).length).toBeGreaterThan(0);
  }
  const add = async (side: Peer, pid: number, text: string, parentId = 0) => {
    host.directory = side.directory;
    const paragraph = (await contracts()).paragraph;
    const prepared = await prepareReplicaContentInput(side.db, {
      content: [
        {
          type: "paragraph",
          collabId: "body",
          tauContract: paragraph.id,
          children: [{ text }],
        } as unknown as import("slate").Descendant,
      ] as import("slate").Descendant[],
      contracts: { [paragraph.id]: paragraph.contract },
    });
    const created = await executeDatabaseCommand(
      side.db,
      Projects.getListenEvents()["project:mutate-document"],
      side.db,
      {
        action: "create",
        position: { projectId: pid, parentId },
        item: { title: text, content: prepared.content, contracts: prepared.contracts, count: 1 },
      }
    );
    await prepareAndClose(side, created.contentId);
    return created;
  };
  const first = await add(left, project.id, "初始文档");
  await settle();
  const leftRoot = Projects.getProject(left.db, project.id),
    rightRoot = Projects.getProject(right.db, received.id);
  expect(rightRoot.children.length).toBe(leftRoot.children.length);
  await add(left, project.id, "左端追加");
  await add(right, received.id, "右端追加");
  await settle();
  const texts = (side: Peer, pid: number) =>
    new Set(
      Projects.getProject(side.db, pid).children.map(id => {
        const item = Projects.getProjectItem(side.db, id)!;
        expect(item.projects).toEqual([pid]);
        expect(item.title).toBe(
          (item.content[0] as { children: { text: string }[] }).children[0].text
        );
        return (item.content[0] as { children: { text: string }[] }).children[0].text;
      })
    );
  expect(texts(left, project.id)).toEqual(new Set(["初始文档", "左端追加", "右端追加"]));
  expect(texts(right, received.id)).toEqual(texts(left, project.id));
  const nested = await add(left, project.id, "子文档", first.documentId);
  await settle();
  const remoteFirst = Projects.getProjectItem(
    right.db,
    Projects.getProject(right.db, received.id).children[0]
  )!;
  const remoteNested = Projects.getProjectItem(right.db, remoteFirst.children[0])!;
  expect(remoteNested.parents).toEqual([remoteFirst.id]);
  expect(remoteNested.projects).toEqual([received.id]);
  const alias = Projects.addRootProjectItem(left.db, project.id, {
    title: "白板挂载自己的名称",
    count: 0,
    whiteboardContentId: 0,
    contentId: first.contentId,
    content: [],
    refType: "",
    refId: 0,
    projectItemType: (await import("../../../src/types/project")).EProjectItemType.Whiteboard,
    children: [],
  })[1]!;
  left.db.prepare("UPDATE project_item SET title=? WHERE id=?").run("正文已改名", first.documentId);
  await prepareAndClose(left, first.contentId);
  await settle();
  expect(Projects.getProjectItem(left.db, alias.id)?.title).toBe("白板挂载自己的名称");
  const remoteItems = Projects.getProject(right.db, received.id).children.map(id =>
    Projects.getProjectItem(right.db, id)!
  );
  expect(remoteItems.find(item => item.projectItemType === alias.projectItemType)?.title).toBe(
    "白板挂载自己的名称"
  );
  expect(Projects.getProjectItem(right.db, remoteFirst.id)?.title).toBe("正文已改名");
  expect(Projects.getProjectItem(left.db, nested.documentId)?.parents).toEqual([first.documentId]);
  expect(readFileSync(filename)).toEqual(original);
});

it("正文任务分组在同名同号同出生冲突后仍绑定原身份，排除设置同步且删除分组不误绑", async () => {
  const { default: Groups } = await import("../../main/modules/tables/todo-group");
  const { listTaskGroups } = await import("../../main/modules/doc-tasks/group-names");
  const { setContentExcluded } = await import("../../main/modules/doc-tasks/settings");
  const { extractDocTasks } = await import("../../../src/entity/doc-tasks");
  const { default: declaration } =
    await import("@tau/db-schema/schema/main/50_learning.replication");
  const { prepareContentContract } = await import("@tau/db-schema/content-contracts");
  const root = pathFor("document-task-group-business"),
    relay = await startLocalReplicaRelay({ database: join(root, "relay.db") });
  cleanup.push(() => relay.close());
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  const policies = {
    doc_task_settings: declaration.doc_task_settings.policy,
    doc_task_group_names: declaration.doc_task_group_names.policy,
  };
  const left = await peer(root, "left", provider, undefined, false, undefined, policies);
  const right = await peer(
    root,
    "right",
    provider,
    left.store.checkpoint(),
    false,
    undefined,
    policies
  );
  const now = vi.spyOn(Date, "now").mockReturnValue(100);
  const group = Groups.createGroup(left.db, { title: "工作" });
  const collision = Groups.createGroup(right.db, { title: "工作" });
  if (!group || !collision) throw new Error("actual group producer returned no group");
  expect(group.id).toBe(collision.id);
  const binding = listTaskGroups(left.db).find(item => item.id === group.id)!;
  listTaskGroups(right.db);
  now.mockRestore();
  const item = await prepareContentContract("tau.check-list-item", {
    type: "check-list-item",
    dataVersion: 1,
    kind: "block",
  });
  const list = await prepareContentContract("tau.check-list", {
    type: "check-list",
    dataVersion: 1,
    kind: "block",
  });
  const paragraph = (await contracts()).paragraph;
  host.directory = left.directory;
  const card = await executeDatabaseCommand(
    left.db,
    CardTable.getListenEvents()["create-card"],
    left.db,
    {
      content: [
        {
          type: "check-list",
          collabId: "list",
          tauContract: list.id,
          children: [
            {
              type: "check-list-item",
              collabId: "task",
              taskId: "todo",
              tauContract: item.id,
              taskGroup: { id: group.id, createdAt: group.createTime, token: "#工作" },
              children: [
                {
                  type: "paragraph",
                  collabId: "body",
                  tauContract: paragraph.id,
                  children: [{ text: "处理 #工作" }],
                },
              ],
            },
          ],
        },
      ] as unknown as import("slate").Descendant[],
      contracts: {
        [list.id]: list.contract,
        [item.id]: item.contract,
        [paragraph.id]: paragraph.contract,
      },
      tags: [],
      isTop: false,
      count: 2,
    }
  );
  await prepareAndClose(left, card.contentId);
  for (const side of [left, right]) await side.sync.start();
  const settle = async () => {
    for (let n = 0; n < 2; n++) for (const side of [left, right]) await side.sync.flush();
  };
  await settle();
  const id = Number(right.db.prepare("SELECT content_id FROM cards").pluck().get());
  const receivedGroup = listTaskGroups(right.db).find(
    item => item.reference?.entityId === binding.reference?.entityId
  )!;
  expect(receivedGroup.id).not.toBe(collision.id);
  const tasks = () =>
    extractDocTasks(ContentTable.getContentById(right.db, id)!.content, listTaskGroups(right.db))
      .tasks;
  expect(tasks()[0].groupId).toBe(receivedGroup.id);
  // 无法证明旧目标出生时拒绝新写入，不把现存同号分组当成原目标。
  expect(() =>
    left.db
      .prepare(
        "INSERT INTO doc_task_group_names(group_id,group_created_at,title)VALUES(?,1,'旧孤立别名')"
      )
      .run(group.id)
  ).toThrow("缺失的历史目标只能按主键引用");
  expect(
    left.db
      .prepare("SELECT count(*) FROM doc_task_group_names WHERE title='旧孤立别名'")
      .pluck()
      .get()
  ).toBe(0);
  setContentExcluded(left.db, card.contentId, true);
  await settle();
  expect(
    right.db.prepare("SELECT kind FROM doc_task_settings WHERE content_id=?").pluck().get(id)
  ).toBe("excluded");
  setContentExcluded(left.db, card.contentId, false);
  Groups.deleteGroup(left.db, { id: group.id });
  await settle();
  expect(
    right.db.prepare("SELECT count(*) FROM doc_task_settings WHERE content_id=?").pluck().get(id)
  ).toBe(0);
  expect(tasks()[0].groupId).toBeNull();
  expect(tasks()[0].text).toContain("#工作");
  expect(Groups.listGroups(right.db).some(group => group.id === collision.id)).toBe(true);
});

it("普通与重复日程的备注修改沿共同资源准备，缺原件失败不改已有正文", async () => {
  const side = await peer(pathFor("calendar-resource-input"), "left", noNetwork);
  const calendar = CalendarTable.createCalendar(side.db, {
    title: "日程资源",
    color: "blue",
    descriptionContentId: 0,
    archived: false,
    pinned: false,
    visible: true,
    orderIndex: 0,
  });
  const start = new Date(2026, 5, 1).getTime();
  const event = CalendarEventTable.createEvent(side.db, {
    calendarId: calendar.id,
    title: "重复备注",
    detailContentId: 0,
    startDate: start,
    endDate: null,
    startTime: null,
    endTime: null,
    color: null,
    allDay: true,
    recurrence: { type: "daily", interval: 1 },
  });
  const path = join(side.directory, "resources", "calendar-original.bin");
  const original = Buffer.from([0, 255, 128, 7]);
  writeFileSync(path, original);
  const raw = await input(path),
    commands = CalendarEventTable.getListenEvents();
  const plain = await executeDatabaseCommand(side.db, commands["calendar-event:update"], side.db, {
    ...event,
    detailContentPatch: raw.content,
    contracts: raw.contracts,
  });
  const first = stored(side, plain.detailContentId);
  expect(readFileSync((await side.files.resolve(String(first.content[0].url)))!)).toEqual(original);
  const edited = await executeDatabaseCommand(
    side.db,
    commands["calendar-event:update-recurring"],
    side.db,
    {
      masterId: event.id,
      occurrenceDate: start,
      scope: "all" as const,
      event: { ...plain, detailContent: raw.content, contracts: raw.contracts },
    }
  );
  expect(
    readFileSync(
      (await side.files.resolve(String(stored(side, edited.detailContentId).content[0].url)))!
    )
  ).toEqual(original);
  const missing = await input(join(side.directory, "resources", "missing.bin"));
  const before = CalendarEventTable.getEventById(side.db, event.id);
  await expect(
    executeDatabaseCommand(side.db, commands["calendar-event:update-recurring"], side.db, {
      masterId: event.id,
      occurrenceDate: start,
      scope: "all" as const,
      event: { ...before, detailContent: missing.content, contracts: missing.contracts },
    })
  ).rejects.toThrow();
  expect(CalendarEventTable.getEventById(side.db, event.id)).toEqual(before);
  expect(readFileSync(path)).toEqual(original);
});
