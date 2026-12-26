// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import type DatabaseType from "better-sqlite3";
import type { ReplicaResourceFiles } from "../../main/modules/database-replication/resource-files";
const host = vi.hoisted(() => ({
  directory: "",
  databases: new Map<string, DatabaseType.Database>(),
  resources: new Map<string, ReplicaResourceFiles>(),
}));
vi.mock("electron", () => ({
  app: { getPath: () => host.directory },
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => ({ id: 1 }) },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
}));
vi.mock("../../main/modules/database", () => ({
  default: {
    databases: host.databases,
    getDatabase: (name: string) => host.databases.get(name),
    replicaResourceContext: (name: string) => {
      const db = host.databases.get(name);
      if (!db) throw new Error("resource database missing");
      return { directory: dirname(db.name), home: dirname(host.directory), locationId: name };
    },
    replicaIncludes: (name: string, table: string) =>
      host.databases.has(name) &&
      (["resource_blobs", "content_document_states"].includes(table) ||
        (table === "content_history_resources" &&
          process.env.TAU_CONTENT_RESOURCE_HISTORY === "1")),
    importReplicaResource: (name: string, path: string, check: () => void) => {
      const files = host.resources.get(name);
      if (!files) throw new Error("missing resource service");
      return files.importFile(path, check);
    },
    resolveReplicaResource: (name: string, reference: string, check: () => void) => {
      const files = host.resources.get(name);
      if (!files) throw new Error("missing resource service");
      return files.resolve(reference, check);
    },
  },
}));
vi.mock("../../main/utils/PathUtil", () => ({ default: { getAppDir: () => host.directory } }));
vi.mock("../../main/modules/video-note-index-queue");
import FlashcardTable from "../../main/modules/tables/flashcard";
import { executeDatabaseCommand } from "../../main/modules/database-command";
import learningDeclarations from "@tau/db-schema/schema/main/50_learning.replication";
import { vibeLearningProjectReplicationPolicy } from "@tau/db-schema/schema/main/31_module_split.replication";
import { prepareFlashcardQuestion } from "./flashcard-fixture";
import VibeLearningResourceTable from "../../main/modules/tables/vibe-learning-resource";
import VibeLearningProjectTable from "../../main/modules/tables/vibe-learning-project";
import VLQuizTable from "../../main/modules/tables/vl-quiz";
import VLNoteTable from "../../main/modules/tables/vl-note";
import ContentTable from "../../main/modules/tables/content";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import Database from "better-sqlite3";
import * as Y from "yjs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  rmSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename } from "node:path";
import {
  NodeTree,
  collectNodeDocumentResources,
  readDocumentIdentity,
  readNodeDocument,
  type ContentNode,
} from "@tau/collaboration";
import { canonicalJson, resourceReferenceId } from "@tau/db-schema/replication";
import { exchange } from "./fixture";
import { setImmediate } from "node:timers/promises";
import {
  startLocalReplicaRelay,
  LoopbackReplicaProvider,
} from "../../main/modules/database-replication/local-relay";
import { type ReplicaObjectProvider } from "@tau/database-replication/transport";
import { importWhiteboardCovers } from "../../main/modules/whiteboard-documents/covers";
import WhiteboardTable from "../../main/modules/tables/whiteboard";
import CardTable from "../../main/modules/tables/card";
import { contentResourceFixture } from "./content-resource-fixture";
import { HistoryResourceSets } from "../../main/modules/content-runtime/history-resources";
import { LibraryHistory } from "../../main/modules/content-runtime/library-history";
import { prepareReplicaContentInput } from "../../main/modules/content-runtime/resource-input";
import { realColdResourceWorkload } from "./resource-input-business";
import { openContentExecutionFixture } from "./content-execution-fixture";
import { ContentDocumentTable } from "../../main/modules/tables/content-document";
import { validateStoredContent } from "@tau/database-replication/main/content-document";
import {
  BUILTIN_CONTENT_RESOURCES,
  collectContentResources,
  mapContentResources,
} from "@tau/db-schema/content-resources";
import { normalizeLocalResourcePath } from "@tau/shared/resource-path";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  host.databases.clear();
  host.resources.clear();
  vi.restoreAllMocks();
});
const includeHistory = process.env.TAU_CONTENT_RESOURCE_HISTORY === "1";
const fullLibrary = process.env.TAU_CONTENT_RESOURCE_FULL_LIBRARY === "1";
const { peer, create, documentId, localContent, hash } = contentResourceFixture(
  host,
  cleanup,
  includeHistory,
  fullLibrary
);

it.runIf(fullLibrary)(
  "旧白板库内封面补传原件，两端换图及删除不要求重写正文",
  async () => {
    const path = resolve("../../output/replica-business/content-resource-runtime", randomUUID());
    mkdirSync(path, { recursive: true });
    cleanup.push(() => rmSync(path, { recursive: true, force: true }));
    const relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
    cleanup.push(() => relay.close());
    const provider = new LoopbackReplicaProvider(relay.url, relay.token);
    const left = await peer(path, "left", provider);
    const right = await peer(path, "right", provider, left.store.checkpoint());
    const board = WhiteboardTable.createWhiteboard(left.db, { title: "白板", description: "" });
    const missing = WhiteboardTable.createWhiteboard(left.db, {
      title: "缺失原图",
      description: "",
    });
    const missingFile = "~/.editor/resources/missing.jpg";
    left.db.prepare("UPDATE white_boards SET snapshot=? WHERE id=?").run(missingFile, missing.id);
    const original = join(left.directory, "resources", "legacy.jpg");
    const bytes = Buffer.from("original image");
    writeFileSync(original, bytes);
    left.db
      .prepare("UPDATE white_boards SET snapshot=? WHERE id=?")
      .run("~/.editor/resources/legacy.jpg", board.id);
    await importWhiteboardCovers(left.db, left.name);
    expect(WhiteboardTable.getWhiteboard(left.db, missing.id).snapshot).toBe(missingFile);
    const source = WhiteboardTable.getWhiteboard(left.db, board.id).snapshot;
    resourceReferenceId(source);
    await left.sync.start();
    await right.sync.start();
    await left.sync.flush();
    await right.sync.flush();
    const mobile = WhiteboardTable.getAllWhiteboards(right.db).find(item => item.title === "白板");
    if (!mobile) throw new Error("接收端白板缺失");
    expect(mobile.snapshot).toBe(source);
    expect(
      WhiteboardTable.getAllWhiteboards(right.db).find(item => item.title === "缺失原图")?.snapshot
    ).toBe("");
    const received = await right.files.resolve(source);
    if (!received) throw new Error("接收端缺少封面原件");
    expect(readFileSync(received)).toEqual(bytes);
    const file = join(right.directory, "resources", "next.jpg");
    const changed = Buffer.from("updated image");
    writeFileSync(file, changed);
    const next = await right.files.importFile(file);
    WhiteboardTable.updateWhiteboardMeta(right.db, mobile.id, { snapshot: next });
    await right.sync.flush();
    await left.sync.flush();
    expect(WhiteboardTable.getWhiteboard(left.db, board.id).snapshot).toBe(next);
    const replacement = await left.files.resolve(next);
    if (!replacement) throw new Error("替换后的封面原件未到齐");
    expect(readFileSync(replacement)).toEqual(changed);
    WhiteboardTable.updateWhiteboardMeta(left.db, board.id, { snapshot: "" });
    await left.sync.flush();
    await right.sync.flush();
    expect(WhiteboardTable.getWhiteboard(right.db, mobile.id).snapshot).toBe("");
    expect(left.store.logicalRows()).toEqual(right.store.logicalRows());
  },
  30000
);

it("原正文队列保全资源后自动发布，附件迟到时保留原视图及引用，补齐后本机可读且继续合并", async () => {
  const path = resolve("../../output/replica-business/content-resource-runtime", randomUUID());
  mkdirSync(path, { recursive: true });
  const relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
  cleanup.push(() => relay.close());
  const provider = new LoopbackReplicaProvider(relay.url, relay.token),
    left = await peer(path, "left", provider);
  let delayed = true;
  const receiver: ReplicaObjectProvider = {
    get: name =>
      name.includes("/resources/chunks/") && delayed
        ? Promise.resolve(undefined)
        : provider.get(name),
    putImmutable: provider.putImmutable.bind(provider),
    list: provider.list.bind(provider),
  };
  const right = await peer(path, "right", receiver, left.store.checkpoint());
  const file = join(left.directory, "resources", "原图.bin"),
    bytes = Buffer.from("实际附件".repeat(8192));
  writeFileSync(file, bytes);
  const { card, session } = await create(left, file),
    identity = readDocumentIdentity(session.doc),
    originalSession = session.doc;
  const initial = collectNodeDocumentResources(session.doc);
  expect(initial).not.toContain(file);
  await left.runtime.project(session);
  const references = collectNodeDocumentResources(session.doc),
    reference = references[0];
  if (!reference) throw new Error("missing portable reference");
  resourceReferenceId(reference);
  expect(references).not.toContain(file);
  expect(session.doc).toBe(originalSession);
  expect(readDocumentIdentity(session.doc)).toEqual(identity);
  const node = readNodeDocument(session.doc).content[0];
  expect(node?.untyped).toBe(file);
  await left.sync.start();
  await right.sync.start();
  const document = documentId(left, card.contentId),
    content = localContent(right, document);
  expect(content).toBeGreaterThan(0);
  const opened = await right.runtime.open(
      { db: right.db, name: right.name },
      { contentId: content }
    ),
    original = right.runtime.requireSession(opened.documentId),
    rightDoc = original.doc;
  expect(collectNodeDocumentResources(rightDoc)).toEqual(references);
  expect(await right.files.resolve(reference)).toBeUndefined();
  const trees = [new NodeTree(session.doc), new NodeTree(original.doc)];
  try {
    const textId = String(readNodeDocument(session.doc).content[1]?.collabId);
    for (const [at, side] of [left, right].entries()) {
      const active = at === 0 ? session : original,
        clone = new Y.Doc({ gc: false });
      Y.applyUpdate(clone, Y.encodeStateAsUpdate(active.doc));
      const tree = new NodeTree(clone);
      tree.insertText(textId, 0, at === 0 ? "左" : "右", "user");
      try {
        await side.runtime.acceptUpdates(active, Y.encodeStateAsUpdate(clone), () => undefined);
      } finally {
        tree.dispose();
        clone.destroy();
      }
      host.directory = side.directory;
      await side.runtime.project(active);
    }
    await left.sync.flush();
    await right.sync.flush();
    await left.sync.flush();
    await left.runtime.refreshReplicaContent({ db: left.db, name: left.name });
    await right.runtime.refreshReplicaContent({ db: right.db, name: right.name });
    expect(original.doc).toBe(rightDoc);
    expect(collectNodeDocumentResources(rightDoc)).toEqual(references);
    delayed = false;
    await right.sync.flush();
    const resolved = await right.files.resolve(reference);
    if (!resolved) throw new Error("late attachment still missing");
    expect(hash(readFileSync(resolved))).toBe(hash(bytes));
    expect(canonicalJson(left.store.logicalRows())).toBe(canonicalJson(right.store.logicalRows()));
    const text =
      readNodeDocument(rightDoc)
        .content[1]?.children?.map(node => String(node.text ?? ""))
        .join("") ?? "";
    expect(text.replaceAll("左", "").replaceAll("右", "")).toBe("共同正文");
    expect(text.match(/左/g)).toHaveLength(1);
    expect(text.match(/右/g)).toHaveLength(1);
    for (const side of [left, right]) {
      expect(side.store.outcomes().every(outcome => outcome.status === "applied")).toBe(true);
      expect(side.db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(side.db.pragma("foreign_key_check")).toEqual([]);
    }
    const report = {
      path,
      reference,
      sha256: hash(bytes),
      bytes: bytes.length,
      originalSessionKept: true,
      baselineKept: true,
      lateAttachment: true,
      bidirectionalText: true,
      fullObjectiveComplete: false,
    };
    writeFileSync(join(path, "summary.json"), JSON.stringify(report, null, 2));
    writeFileSync(
      "../../output/replica-business/content-resource-runtime-latest.json",
      JSON.stringify(report, null, 2)
    );
  } finally {
    trees.forEach(tree => tree.dispose());
  }
}, 90000);

it("资源导入或日志失败时原正文不变，换连接取消后原材料保留且可原处重试", async () => {
  const path = resolve("../../output/replica-business/content-resource-recovery", randomUUID());
  mkdirSync(path, { recursive: true });
  const provider: ReplicaObjectProvider = {
      get: async () => undefined,
      putImmutable: async () => undefined,
      list: async () => ({ names: [] }),
    },
    left = await peer(path, "left", provider);
  const file = join(left.directory, "resources", "原件.bin");
  writeFileSync(file, Buffer.from("原件"));
  const { session } = await create(left, file),
    before = Y.encodeStateAsUpdate(session.doc),
    beforeReferences = collectNodeDocumentResources(session.doc);
  const replacement = join(left.directory, "resources", "待换原件.bin");
  writeFileSync(replacement, Buffer.from("待换原件"));
  const candidate = new Y.Doc({ gc: false });
  Y.applyUpdate(candidate, before);
  const tree = new NodeTree(candidate);
  tree.setProperties(
    String(readNodeDocument(candidate).content[0]?.collabId),
    { url: replacement },
    "user"
  );
  const update = Y.encodeStateAsUpdate(candidate);
  tree.dispose();
  candidate.destroy();
  const commit = vi.spyOn(left.cache, "append").mockImplementationOnce(() => {
    throw new Error("resource journal interrupted");
  });
  try {
    await expect(left.runtime.acceptUpdates(session, update, () => undefined)).rejects.toThrow(
      "resource journal interrupted"
    );
  } finally {
    commit.mockRestore();
  }
  expect(Y.encodeStateAsUpdate(session.doc)).toEqual(before);
  expect(collectNodeDocumentResources(session.doc)).toEqual(beforeReferences);
  const temporary = new Database(":memory:"),
    importFile = left.files.importFile.bind(left.files);
  const changed = vi.spyOn(left.files, "importFile").mockImplementationOnce(async (...args) => {
    const reference = await importFile(...args);
    host.databases.set(left.name, temporary);
    return reference;
  });
  try {
    await expect(left.runtime.acceptUpdates(session, update, () => undefined)).rejects.toThrow(
      "来源已变化"
    );
  } finally {
    changed.mockRestore();
    host.databases.set(left.name, left.db);
    temporary.close();
  }
  expect(Y.encodeStateAsUpdate(session.doc)).toEqual(before);
  await left.runtime.acceptUpdates(session, update, () => undefined);
  expect(collectNodeDocumentResources(session.doc)[0]).toMatch(/^tau-resource:/);
});

it.runIf(process.env.TAU_CONTENT_RESOURCE_STRESS === "1")(
  "原正文会话的多端离线输入和资源替换在日志失败、投影回滚与完整重放后保持同一基线",
  async () => {
    const path = resolve("../../output/replica-business/content-resource-pressure", randomUUID());
    mkdirSync(path, { recursive: true });
    const relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
    cleanup.push(() => relay.close());
    const provider = new LoopbackReplicaProvider(relay.url, relay.token),
      left = await peer(path, "left", provider),
      checkpoint = left.store.checkpoint(),
      right = await peer(path, "right", provider, checkpoint),
      third = await peer(path, "third", provider, checkpoint),
      oracle = await peer(path, "oracle", provider, checkpoint, true);
    const docs: {
      document: string;
      files: string[];
      textId: string;
      imageId: string;
      identity: ReturnType<typeof readDocumentIdentity>;
      sessions: ReturnType<typeof left.runtime.requireSession>[];
    }[] = [];
    for (let at = 0; at < 8; at++) {
      const files = [0, 1, 2].map(n => {
        const file = join(left.directory, "resources", `压力-${at}-${n}.bin`);
        writeFileSync(file, Buffer.alloc(16384 + at, at * 3 + n));
        return file;
      });
      const { card, session } = await create(left, files[0] ?? "");
      host.directory = left.directory;
      await left.runtime.project(session);
      const value = readNodeDocument(session.doc);
      docs.push({
        document: documentId(left, card.contentId),
        files,
        textId: String(value.content[1]?.collabId),
        imageId: String(value.content[0]?.collabId),
        identity: readDocumentIdentity(session.doc),
        sessions: [session],
      });
    }
    await left.sync.start();
    await right.sync.start();
    await third.sync.start();
    for (const side of [right, third])
      for (const doc of docs) {
        const opened = await side.runtime.open(
          { db: side.db, name: side.name },
          { contentId: localContent(side, doc.document) }
        );
        doc.sessions.push(side.runtime.requireSession(opened.documentId));
      }
    for (const side of [left, right, third]) await side.sync.stop();
    const originalDocs = docs.map(doc => doc.sessions.map(session => session.doc));
    let journalFailures = 0,
      projectionFailures = 0;
    for (let round = 0; round < 12; round++) {
      for (const [actor, side] of [left, right, third].entries())
        for (const [at, doc] of docs.entries()) {
          host.directory = side.directory;
          const session = doc.sessions[actor];
          if (!session) throw new Error("压力会话缺失");
          const clone = new Y.Doc({ gc: false });
          Y.applyUpdate(clone, Y.encodeStateAsUpdate(session.doc));
          const tree = new NodeTree(clone);
          try {
            tree.insertText(
              doc.textId,
              tree
                .snapshot()
                .find(node => node.collabId === doc.textId)
                ?.children?.map(node => String(node.text ?? ""))
                .join("").length ?? 0,
              `[${actor}:${round}]`,
              "user"
            );
            if (actor === 0) tree.setProperties(doc.imageId, { url: doc.files[round % 3] }, "user");
            const bytes = Y.encodeStateAsUpdate(clone);
            if (round % 5 === 0 && at === 0) {
              const before = Y.encodeStateAsUpdate(session.doc),
                fault = vi.spyOn(side.cache, "append").mockImplementationOnce(() => {
                  throw new Error("pressure journal failure");
                });
              try {
                await expect(
                  side.runtime.acceptUpdates(session, bytes, () => undefined)
                ).rejects.toThrow("pressure journal failure");
                journalFailures++;
              } finally {
                fault.mockRestore();
              }
              expect(Y.encodeStateAsUpdate(session.doc)).toEqual(before);
            }
            await side.runtime.acceptUpdates(session, bytes, () => undefined);
          } finally {
            tree.dispose();
            clone.destroy();
          }
          host.directory = side.directory;
          if (actor === 0 && at === 0 && round % 5 === 0) {
            side.db.exec(
              "CREATE TEMP TRIGGER fail_content_resource BEFORE UPDATE ON content_document_states BEGIN SELECT RAISE(ABORT,'pressure projection failure');END"
            );
            try {
              await expect(side.runtime.project(session)).rejects.toThrow(
                "pressure projection failure"
              );
              projectionFailures++;
            } finally {
              side.db.exec("DROP TRIGGER fail_content_resource");
            }
          }
          await side.runtime.project(session);
        }
      await setImmediate();
    }
    for (const side of [left, right, third]) await side.sync.start();
    for (let pass = 0; pass < 2; pass++)
      for (const side of [left, right, third]) await side.sync.flush();
    for (const side of [left, right, third])
      await side.runtime.refreshReplicaContent({ db: side.db, name: side.name });
    await exchange(left.store, oracle.store, true);
    for (const side of [left, right, third, oracle]) {
      expect(canonicalJson(side.store.logicalRows())).toBe(
        canonicalJson(oracle.store.logicalRows())
      );
      for (const [at, doc] of docs.entries()) {
        const content = localContent(side, doc.document),
          state = side.db
            .prepare("SELECT state FROM content_document_states WHERE content_id=?")
            .pluck()
            .get(content);
        if (!(state instanceof Uint8Array)) throw new Error("压力正文检查点缺失");
        const view = new Y.Doc({ gc: false });
        try {
          Y.applyUpdate(view, state);
          expect(readDocumentIdentity(view)).toEqual(doc.identity);
          const text =
            readNodeDocument(view)
              .content.find(node => node.collabId === doc.textId)
              ?.children?.map(node => String(node.text ?? ""))
              .join("") ?? "";
          for (let actor = 0; actor < 3; actor++)
            for (let round = 0; round < 12; round++)
              expect(text.split(`[${actor}:${round}]`).length - 1).toBe(1);
          expect(text.replace(/\[\d+:\d+\]/g, "")).toBe("共同正文");
          if (side !== oracle) {
            const reference = collectNodeDocumentResources(view)[0];
            if (!reference) throw new Error("压力资源引用缺失");
            const resolved = await side.files.resolve(reference);
            if (!resolved) throw new Error("压力资源未到达");
            expect(hash(readFileSync(resolved))).toBe(hash(readFileSync(doc.files[2] ?? "")));
          }
        } finally {
          view.destroy();
        }
        const actor = [left, right, third].indexOf(side);
        if (actor >= 0) expect(doc.sessions[actor]?.doc).toBe(originalDocs[at]?.[actor]);
      }
      expect(side.store.outcomes().every(outcome => outcome.status === "applied")).toBe(true);
      expect(side.db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(side.db.pragma("foreign_key_check")).toEqual([]);
    }
    const report = {
      path,
      documents: 8,
      actors: 3,
      rounds: 12,
      textInputs: 288,
      resourceChanges: 96,
      journalFailures,
      projectionFailures,
      originalSessionsAndBaselinesKept: true,
      completeReplayOracle: true,
      actualHttp: true,
      fullObjectiveComplete: false,
    };
    writeFileSync(join(path, "summary.json"), JSON.stringify(report, null, 2));
    writeFileSync(
      "../../output/replica-business/content-resource-pressure-latest.json",
      JSON.stringify(report, null, 2)
    );
  },
  240000
);

async function runRealContentResources(attachments?: string) {
  const filename = process.env.TAU_REPLICA_BUSINESS_SOURCE,
    resourceRoot = process.env.TAU_REPLICA_RESOURCE_SOURCE;
  if (!filename || !resourceRoot) throw new Error("缺少真实只读来源");
  const images = attachments
    ? (
        JSON.parse(readFileSync(attachments, "utf8")) as {
          originals: { file: string; hash: string }[];
        }
      ).originals
    : undefined;
  if (images) {
    expect(images.length).toBeGreaterThan(0);
    for (const image of images) {
      expect(/\.(png|jpe?g|webp)$/i.test(image.file)).toBe(true);
      expect(hash(readFileSync(image.file))).toBe(image.hash);
    }
  }
  const insertionContract = images
    ? await prepareContentContract("tau.image", {
        type: "image",
        dataVersion: 1,
        kind: "block",
        isVoid: true,
        resources: BUILTIN_CONTENT_RESOURCES.image,
      })
    : undefined;
  const path = resolve("../../output/replica-business/content-resource-business", randomUUID());
  mkdirSync(path, { recursive: true });
  const snapshotHash = hash(readFileSync(filename)),
    source = new Database(filename, { readonly: true, fileMustExist: true }),
    materials: {
      id: number;
      stored: NonNullable<ReturnType<typeof ContentDocumentTable.read>>;
      files: Map<string, { path: string; hash: string }>;
    }[] = [];
  const sampling = {
    scanned: 0,
    readable: 0,
    valid: 0,
    withResources: 0,
    pathOutsideRoot: 0,
    missingFile: 0,
    overBudget: 0,
  };
  const hasText = (nodes: readonly ContentNode[]): boolean =>
    nodes.some(
      node =>
        (typeof node.text === "string" && node.text.trim().length > 0) ||
        (Array.isArray(node.children) && hasText(node.children))
    );
  try {
    for (const id of source
      .prepare("SELECT content_id FROM content_documents ORDER BY content_id DESC")
      .pluck()
      .all() as number[]) {
      sampling.scanned++;
      let stored = ContentDocumentTable.read(source, id);
      if (!stored) continue;
      sampling.readable++;
      if (validateStoredContent(stored.content, stored.contracts).length) continue;
      sampling.valid++;
      if (images && insertionContract) {
        if (!hasText(stored.content)) continue;
        const existing = Object.fromEntries(
          Object.values(stored.contracts).map(contract => [contract.type, contract.resources])
        );
        if (
          collectContentResources(stored.content, existing).some(
            resource => !/^https?:\/\//.test(resource.url)
          )
        )
          continue;
        const image = images[materials.length % images.length];
        stored = {
          ...stored,
          content: [
            ...stored.content,
            {
              type: "image",
              tauContract: insertionContract.id,
              url: image.file,
              children: [{ type: "formatted", text: "" }],
            },
          ],
          contracts: { ...stored.contracts, [insertionContract.id]: insertionContract.contract },
        };
      }
      const declarations = Object.fromEntries(
          Object.values(stored.contracts).map(contract => [contract.type, contract.resources])
        ),
        refs = collectContentResources(stored.content, declarations);
      if (refs.length) sampling.withResources++;
      const files = new Map<string, { path: string; hash: string }>();
      let unsupported = false;
      for (const { url } of refs) {
        if (/^https?:\/\//.test(url)) continue;
        const normalized = normalizeLocalResourcePath(url),
          marker = ".editor/resources/",
          at = normalized.indexOf(marker);
        const file =
          at >= 0 ? resolve(resourceRoot, normalized.slice(at + marker.length)) : normalized;
        if (
          !file.startsWith(resolve(resourceRoot)) ||
          !existsSync(file) ||
          !statSync(file).isFile() ||
          statSync(file).size > 4 * 1024 * 1024
        ) {
          if (!file.startsWith(resolve(resourceRoot))) sampling.pathOutsideRoot++;
          else if (!existsSync(file) || !statSync(file).isFile()) sampling.missingFile++;
          else sampling.overBudget++;
          unsupported = true;
          break;
        }
        files.set(url, { path: file, hash: hash(readFileSync(file)) });
      }
      if (!unsupported && files.size) {
        materials.push({ id, stored, files });
        if (materials.length === 3) break;
      }
    }
  } finally {
    source.close();
  }
  console.info("[real-content-sampling]", sampling);
  expect(materials.length).toBeGreaterThan(0);
  cleanup.push(await openContentExecutionFixture(path));
  const relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
  cleanup.push(() => relay.close());
  const provider = new LoopbackReplicaProvider(relay.url, relay.token),
    left = await peer(path, "left", provider),
    checkpoint = left.store.checkpoint(),
    right = await peer(path, "right", provider, checkpoint),
    third = await peer(path, "third", provider, checkpoint);
  const cases: {
    originalId: number;
    document: string;
    expected: unknown;
    resourceHashes: Map<string, string>;
  }[] = [];
  const strip = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(strip)
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value)
              .filter(([key]) => key !== "collabId")
              .map(([key, value]) => [key, strip(value)])
          )
        : value;
  for (const material of materials) {
    host.directory = left.directory;
    const replacements = new Map<string, string>();
    for (const [reference, file] of material.files) {
      const copied = join(left.directory, "resources", `${randomUUID()}-${basename(file.path)}`);
      copyFileSync(file.path, copied);
      replacements.set(reference, copied);
    }
    const declarations = Object.fromEntries(
      Object.values(material.stored.contracts).map(contract => [contract.type, contract.resources])
    );
    const content = mapContentResources(material.stored.content, declarations, url =>
      replacements.get(url)
    );
    const card = CardTable.createCard(
      left.db,
      await prepareReplicaContentInput(left.db, {
        count: 0,
        tags: [],
        isTop: false,
        content: content as import("slate").Descendant[],
        contracts: material.stored.contracts,
      })
    );
    const opened = await left.runtime.open(
        { db: left.db, name: left.name },
        { contentId: card.contentId }
      ),
      session = left.runtime.requireSession(opened.documentId);
    await left.runtime.project(session);
    if (includeHistory) {
      const candidate = new Y.Doc({ gc: false });
      try {
        Y.applyUpdate(candidate, Y.encodeStateAsUpdate(session.doc));
        candidate.getText("title").insert(0, "历史资源采样");
        await left.runtime.acceptUpdates(
          session,
          Y.encodeStateAsUpdate(candidate),
          () => undefined
        );
      } finally {
        candidate.destroy();
      }
      expect(
        await left.runtime.prepareContent({ db: left.db, name: left.name }, card.contentId)
      ).toMatchObject({ status: "prepared", pending: false });
    }
    const hashes = new Map<string, string>();
    for (const reference of collectNodeDocumentResources(session.doc)) {
      if (!reference.startsWith("tau-resource:")) continue;
      const file = await left.files.resolve(reference);
      if (!file) throw new Error("实际正文附件未准备");
      hashes.set(reference, hash(readFileSync(file)));
    }
    const expected = strip(readNodeDocument(session.doc).content);
    const restored = mapContentResources(
      readNodeDocument(session.doc).content,
      declarations,
      url => {
        for (const [original, file] of material.files)
          if (hashes.get(url) === file.hash) return original;
        return undefined;
      }
    );
    expect(strip(restored)).toEqual(strip(material.stored.content));
    cases.push({
      originalId: material.id,
      document: documentId(left, card.contentId),
      expected,
      resourceHashes: hashes,
    });
  }
  for (const side of [left, right, third]) await side.sync.start();
  for (let round = 0; round < 3; round++)
    for (const side of [left, right, third]) await side.sync.flush();
  for (const side of [left, right, third]) {
    for (const sample of cases) {
      const content = localContent(side, sample.document),
        opened = await side.runtime.open({ db: side.db, name: side.name }, { contentId: content }),
        session = side.runtime.requireSession(opened.documentId);
      expect(strip(readNodeDocument(session.doc).content)).toEqual(sample.expected);
      for (const [reference, expectedHash] of sample.resourceHashes) {
        const file = await side.files.resolve(reference);
        if (!file) throw new Error("真实正文附件缺失");
        expect(hash(readFileSync(file))).toBe(expectedHash);
      }
      if (includeHistory) {
        const versions = side.db
          .prepare("SELECT id,sequence FROM content_history_versions WHERE document_id=?")
          .all(sample.document) as { id: string; sequence: number }[];
        expect(versions.length).toBeGreaterThan(1);
        for (const version of versions) {
          const set = new HistoryResourceSets(side.db).verify(version.id);
          expect(set.unresolved).toEqual([]);
          expect(set.resources).toEqual(
            [...sample.resourceHashes.keys()].map(resourceReferenceId).sort()
          );
          const archived = new LibraryHistory(side.db).replay(sample.document, version.sequence);
          try {
            expect(strip(readNodeDocument(archived).content)).toEqual(sample.expected);
          } finally {
            archived.destroy();
          }
        }
      }
    }
    expect(canonicalJson(side.store.logicalRows())).toBe(canonicalJson(left.store.logicalRows()));
    expect(side.db.pragma("integrity_check", { simple: true })).toBe("ok");
    expect(side.db.pragma("foreign_key_check")).toEqual([]);
  }
  const coldWorkload =
    process.env.TAU_CONTENT_RESOURCE_COLD_STRESS === "1"
      ? await realColdResourceWorkload(host, cleanup, [left, right, third], cases)
      : undefined;
  for (const material of materials)
    for (const file of material.files.values())
      expect(hash(readFileSync(file.path))).toBe(file.hash);
  for (const image of images ?? []) expect(hash(readFileSync(image.file))).toBe(image.hash);
  expect(hash(readFileSync(filename))).toBe(snapshotHash);
  const report = {
    path,
    snapshotHash,
    documents: cases.map(sample => ({
      originalId: sample.originalId,
      document: sample.document,
      resources: [...sample.resourceHashes].map(([reference, hash]) => ({ reference, hash })),
    })),
    sourceUnchanged: true,
    attachmentInsertion: Boolean(images),
    persistentPeers: 3,
    actualRuntime: true,
    actualHttp: true,
    coldWorkload,
    historyResources: includeHistory,
    historyVersions: Number(
      left.db.prepare("SELECT count(*) FROM content_history_versions").pluck().get()
    ),
    scope: images
      ? "real body samples with explicit insertion of read-only image originals through production producers"
      : "original body and managed file samples copied through production producers; full-library adoption and legacy-history resources remain pending",
    fullObjectiveComplete: false,
  };
  writeFileSync(join(path, "summary.json"), JSON.stringify(report, null, 2));
  writeFileSync(
    coldWorkload
      ? "../../output/replica-business/resource-input-business-latest.json"
      : includeHistory
        ? "../../output/replica-business/content-resource-history-business-latest.json"
        : "../../output/replica-business/content-resource-business-latest.json",
    JSON.stringify(report, null, 2)
  );
}

it.runIf(
  Boolean(process.env.TAU_REPLICA_BUSINESS_SOURCE && process.env.TAU_REPLICA_RESOURCE_SOURCE)
)(
  "真实正文和托管附件通过原运行时自动准备后在三端完整保留，原材料保持只读",
  () => runRealContentResources(),
  600000
);

it.runIf(Boolean(process.env.TAU_REPLICA_REAL_CONTENT_ATTACHMENTS))(
  "真实正文副本新增授权图片，经普通写入、冷写和历史回放后保留原件",
  () => runRealContentResources(process.env.TAU_REPLICA_REAL_CONTENT_ATTACHMENTS),
  600000
);

it("普通闪卡写入口保全题面附件和自定义参考正文，失败回滚拥有者且跨端删除只释放自身持有", async () => {
  const path = resolve("../../output/replica-business/flashcard-resources", randomUUID());
  mkdirSync(path, { recursive: true });
  host.directory = path;
  const relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
  cleanup.push(() => relay.close());
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  const policies = Object.fromEntries(
    (["flashcard_decks", "flashcards", "flashcard_reviews", "flashcard_references"] as const).map(
      name => [name, learningDeclarations[name].policy]
    )
  );
  const left = await peer(path, "left", provider, undefined, false, undefined, policies);
  const right = await peer(
    path,
    "right",
    provider,
    left.store.checkpoint(),
    false,
    undefined,
    policies
  );
  const file = join(left.directory, "resources", "question.png"),
    bytes = Buffer.from([0, 255, 128, 42, 7]);
  writeFileSync(file, bytes);
  const { card: parent, session } = await create(left, file);
  await left.runtime.project(session);
  const paragraph = await prepareContentContract("tau.paragraph", {
    type: "paragraph",
    dataVersion: 1,
    kind: "block",
  });
  const image = await prepareContentContract("tau.image", {
    type: "image",
    dataVersion: 1,
    kind: "block",
    isVoid: true,
    resources: [{ path: "url", kind: "image", preview: "previewUrl" }],
  });
  const prompt = [
    {
      type: "image",
      collabId: "question-image",
      tauContract: image.id,
      url: file,
      children: [{ type: "formatted", text: "" }],
    },
    {
      type: "paragraph",
      collabId: "question-text",
      tauContract: paragraph.id,
      children: [{ type: "formatted", text: "question" }],
    },
  ];
  const deck = executeDatabaseCommand(
    left.db,
    FlashcardTable.getListenEvents()["flashcard:create-deck"],
    left.db,
    { name: "source" }
  );
  const references: import("@/types").FlashcardReferenceInput[] = [
    {
      refType: "custom",
      title: "custom",
      customContent: [
        {
          type: "paragraph",
          collabId: "independent-notes",
          tauContract: paragraph.id,
          children: [{ type: "formatted", text: "independent notes" }],
        },
      ] as unknown as import("slate").Descendant[],
      contracts: { [paragraph.id]: paragraph.contract },
    },
    { refType: "content", contentId: parent.contentId, title: "parent" },
  ];
  const input = {
    deckId: deck.id,
    type: "qa" as const,
    prompt: prompt as import("slate").Descendant[],
    promptContracts: { [paragraph.id]: paragraph.contract, [image.id]: image.contract },
    detail: [],
    detailContracts: {},
    data: { answer: "answer" },
    references,
  };
  const handler = FlashcardTable.getListenEvents()["flashcard:create-card"];
  const before = left.db.prepare("SELECT id,ref_count FROM contents ORDER BY id").all(),
    frames = left.store.frames();
  left.store.driver.db.exec(
    "CREATE TEMP TRIGGER reject_flashcard_reference BEFORE INSERT ON main.flashcard_references WHEN NEW.ref_type='content' BEGIN SELECT RAISE(ABORT,'reference-write-failure');END"
  );
  await expect(handler(left.db, input)).rejects.toThrow("reference-write-failure");
  expect(left.db.prepare("SELECT id,ref_count FROM contents ORDER BY id").all()).toEqual(before);
  expect(left.db.prepare("SELECT * FROM flashcards").all()).toEqual([]);
  expect(left.store.frames()).toEqual(frames);
  left.store.driver.db.exec("DROP TRIGGER reject_flashcard_reference");
  const created = await handler(left.db, input);
  const reference = (created.prompt[0] as unknown as { url: string }).url;
  resourceReferenceId(reference);
  expect(reference).not.toBe(file);
  expect(created.references.map(row => row.content?.refCount)).toEqual([1, 2]);
  const prepared = await left.runtime.preparePendingContent();
  expect(prepared?.results.filter(row => row.status === "failed")).toEqual([]);
  expect(prepared?.results.map(row => row.contentId).toSorted()).toEqual(
    created.references.map(row => row.contentId).toSorted()
  );
  await left.sync.start();
  await right.sync.start();
  await left.sync.flush();
  await right.sync.flush();
  await left.sync.flush();
  const targetId = Number(right.db.prepare("SELECT id FROM flashcards").pluck().get());
  const received = FlashcardTable.getFlashcard(right.db, targetId);
  expect(received?.data).toEqual(FlashcardTable.getFlashcard(left.db, created.id)?.data);
  expect(received?.references.map(row => row.content?.refCount).toSorted()).toEqual([1, 2]);
  const resolved = await right.files.resolve(reference);
  if (!resolved) throw new Error("闪卡附件尚未到齐");
  expect(readFileSync(resolved)).toEqual(bytes);
  const custom = created.references.find(row => row.refType === "custom");
  if (!custom) throw new Error("独立参考正文缺失");
  executeDatabaseCommand(
    left.db,
    FlashcardTable.getListenEvents()["flashcard:delete-card"],
    left.db,
    created.id
  );
  expect(
    left.db.prepare("SELECT ref_count FROM contents WHERE id=?").pluck().get(custom.contentId)
  ).toBe(0);
  expect(
    left.db.prepare("SELECT ref_count FROM contents WHERE id=?").pluck().get(parent.contentId)
  ).toBe(1);
  await left.sync.flush();
  await right.sync.flush();
  await left.sync.flush();
  expect(right.db.prepare("SELECT * FROM flashcards").all()).toEqual([]);
  expect(canonicalJson(left.store.logicalRows())).toBe(canonicalJson(right.store.logicalRows()));
  expect(readFileSync(file)).toEqual(bytes);
});

it("Notebook 关联的 PDF 在两端同号创建后按稳定引用指向原件，普通改绑继续同步", async () => {
  const path = resolve("../../output/replica-business/notebook-pdf-reference", randomUUID());
  mkdirSync(path, { recursive: true });
  const relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
  cleanup.push(() => relay.close());
  const provider = new LoopbackReplicaProvider(relay.url, relay.token),
    extra = {
      vibe_learning_resources: learningDeclarations.vibe_learning_resources.policy,
      vibe_learning_project: vibeLearningProjectReplicationPolicy,
    },
    left = await peer(path, "left", provider, undefined, false, undefined, extra),
    right = await peer(path, "right", provider, left.store.checkpoint(), false, undefined, extra);
  for (const [endpoint, title] of [
    [left, "original"],
    [right, "independent"],
  ] as const)
    endpoint.db
      .prepare(
        "INSERT INTO pdfs(id,create_time,update_time,is_local,remote_url,title)VALUES(500,1,2,0,?,?)"
      )
      .run(`https://example.test/${title}.pdf`, title);
  const project = VibeLearningProjectTable.create(left.db, { title: "PDF notebook" });
  await VibeLearningResourceTable.getListenEvents()["vl-create-resource"](left.db, {
    projectId: project.id,
    name: "PDF source",
    originalPath: "https://example.test/original.pdf",
    resourceType: "pdf",
    sourceType: "remote",
    sourceMetaInfo: JSON.stringify({ pdfId: 500, linkedFrom: "library" }),
  });
  await left.sync.start();
  await right.sync.start();
  await left.sync.flush();
  await right.sync.flush();
  await left.sync.flush();
  const linked = (endpoint: typeof left) =>
    endpoint.db
      .prepare(
        "SELECT p.title FROM vibe_learning_resources r JOIN pdfs p ON p.id=json_extract(r.source_meta_info,'$.pdfId') WHERE r.name='PDF source'"
      )
      .pluck()
      .get();
  expect([linked(left), linked(right)]).toEqual(["original", "original"]);
  const received = VibeLearningResourceTable.getAllResources(right.db).find(
    row => row.name === "PDF source"
  );
  if (!received?.sourceMetaInfo) throw new Error("Notebook PDF 引用未收到");
  expect(JSON.parse(received.sourceMetaInfo).pdfId).not.toBe(500);
  const replacement = right.db
    .prepare("SELECT id FROM pdfs WHERE title='independent'")
    .pluck()
    .get();
  await VibeLearningResourceTable.getListenEvents()["vl-update-resource"](right.db, {
    id: received.id,
    sourceMetaInfo: JSON.stringify({ pdfId: replacement, linkedFrom: "library" }),
  });
  await right.sync.flush();
  await left.sync.flush();
  await right.sync.flush();
  expect([linked(left), linked(right)]).toEqual(["independent", "independent"]);
  expect(canonicalJson(left.store.logicalRows())).toBe(canonicalJson(right.store.logicalRows()));
});

it("学习普通写入口原子保全原件、转换文件和题面，来源重映射后释放持有且五种答案原样往返", async () => {
  const pressure = process.env.TAU_LEARNING_RESOURCE_PRESSURE === "1";
  if (pressure && !fullLibrary) throw new Error("learning pressure requires full declarations");
  const path = resolve("../../output/replica-business/learning-resources", randomUUID());
  mkdirSync(path, { recursive: true });
  const relay = await startLocalReplicaRelay({ database: join(path, "relay.db") });
  cleanup.push(() => relay.close());
  const provider = new LoopbackReplicaProvider(relay.url, relay.token);
  let offline = false,
    loseAcknowledgement = false;
  const checkNetwork = () => {
    if (offline) throw new Error("quiz network offline");
  };
  const rightProvider: ReplicaObjectProvider = {
    get(name) {
      checkNetwork();
      return provider.get(name);
    },
    list(...args) {
      checkNetwork();
      return provider.list(...args);
    },
    changes(...args) {
      checkNetwork();
      return provider.changes(...args);
    },
    async putImmutable(name, bytes) {
      checkNetwork();
      await provider.putImmutable(name, bytes);
      if (loseAcknowledgement && name.includes("/events/")) {
        loseAcknowledgement = false;
        throw new Error("quiz uploaded acknowledgement lost");
      }
    },
  };
  const policies = Object.fromEntries(
    ["vibe_learning_resources", "vl_note", "vl_quiz_set", "vl_quiz_item", "vl_quiz_record"].map(
      name => [name, learningDeclarations[name as keyof typeof learningDeclarations].policy]
    )
  );
  const extra = { ...policies, vibe_learning_project: vibeLearningProjectReplicationPolicy };
  const left = await peer(path, "left", provider, undefined, false, undefined, extra);
  const right = await peer(
    path,
    "right",
    rightProvider,
    left.store.checkpoint(),
    false,
    undefined,
    extra
  );
  const file = join(left.directory, "resources", "original.txt");
  const bytes = Buffer.from("original\0🙂\r\n");
  writeFileSync(file, bytes);
  const otherFile = join(right.directory, "resources", "independent.txt");
  writeFileSync(otherFile, "另一份独立正文");
  const other = await create(right, otherFile);
  await right.runtime.project(other.session);
  const { card: parent, session } = await create(left, file);
  await left.runtime.project(session);
  const question = await prepareFlashcardQuestion("学习题面");
  const project = VibeLearningProjectTable.create(left.db, { title: "学习原件" });
  const handler = VibeLearningResourceTable.getListenEvents()["vl-create-resource"];
  const before = left.store.frames();
  left.store.driver.db.exec(
    "CREATE TEMP TRIGGER fail_learning_write BEFORE INSERT ON main.vibe_learning_resources BEGIN SELECT RAISE(ABORT,'learning write fault');END"
  );
  await expect(
    handler(left.db, {
      projectId: project.id,
      name: "original.txt",
      originalPath: file,
      resourceType: "txt",
      sourceType: "local",
    })
  ).rejects.toThrow("learning write fault");
  expect(left.db.prepare("SELECT * FROM vibe_learning_resources").all()).toEqual([]);
  expect(left.store.frames()).toEqual(before);
  left.store.driver.db.exec("DROP TRIGGER fail_learning_write");
  const cover = join(left.directory, "resources", "private-video-cover.bin"),
    coverBytes = Buffer.from([0, 255, 1, 8, 0]);
  writeFileSync(cover, coverBytes);
  const videos = await executeDatabaseCommand(
    left.db,
    VibeLearningResourceTable.getListenEvents()["vl-ensure-online-video-resources"],
    left.db,
    [
      {
        projectId: project.id,
        name: "private-video",
        originalPath: "",
        resourceType: "video",
        sourceType: "example.provider",
        sourceMetaInfo: JSON.stringify({
          type: "example.provider",
          opaqueRef: { object: ["private", 7] },
          thumbnail: cover,
        }),
      },
    ]
  );
  expect(videos[0].originalPath).toBe("");
  expect(videos[0].thumbnailResource).toMatch(/^tau-resource:/);
  const resource = await handler(left.db, {
    projectId: project.id,
    name: "original.txt",
    originalPath: file,
    resourceType: "txt",
    sourceType: "local",
  });
  const markdown = join(left.directory, "resources", "converted.md"),
    markdownBytes = Buffer.from("# 原转换\r\n保留原字节🙂\r\n");
  writeFileSync(markdown, markdownBytes);
  await VibeLearningResourceTable.getListenEvents()["vl-update-markdown-path"](
    left.db,
    resource.id,
    "resources/converted.md"
  );
  const converted = left.store.localSequence();
  await VibeLearningResourceTable.getListenEvents()["vl-update-markdown-path"](
    left.db,
    resource.id,
    "resources/converted.md"
  );
  expect(left.store.localSequence()).toBe(converted);
  const note = left.db.transaction(() => {
    const id = ContentTable.createContent(left.db, {
      content: question.prompt,
      contracts: question.promptContracts,
      count: 1,
      refCount: 1,
    });
    return VLNoteTable.create(left.db, {
      projectId: project.id,
      contentId: id,
      title: "独立学习笔记",
    });
  })();
  const source = await handler(left.db, {
    projectId: project.id,
    name: "笔记来源",
    originalPath: `note://${note.contentId}`,
    resourceType: "md",
    sourceType: "note",
    sourceMetaInfo: JSON.stringify({
      contentId: note.contentId,
      type: "note",
      originalId: note.id,
      title: "来源",
    }),
  });
  expect(
    left.db.prepare("SELECT ref_count FROM contents WHERE id=?").pluck().get(note.contentId)
  ).toBe(2);
  const set = VLQuizTable.createQuizSet(left.db, {
    projectId: project.id,
    name: "五种答案",
    resourceIds: [resource.id, source.id],
  });
  const kinds = ["single-choice", "multiple-choice", "cloze", "qa", "boolean"];
  const inputs = kinds.map(type => ({
    quizSetId: set.id,
    type,
    ...question,
    data: { answer: "答案" },
  }));
  const items = await VLQuizTable.getListenEvents()["vl-quiz:create-items-batch"](left.db, inputs);
  const answers = [
    "option",
    ["one", "two"],
    { blank: "文字" },
    "tau-resource:这是用户填写的文本",
    true,
  ];
  const record = VLQuizTable.createQuizRecord(left.db, {
    quizSetId: set.id,
    projectId: project.id,
    score: 80,
    correctCount: 4,
    totalCount: 5,
    duration: 11,
    answers: items.map((item, index) => ({
      itemId: item.id,
      userAnswer: answers[index],
      isCorrect: index !== 3,
      score: index === 3 ? 0 : 1,
      duration: 2,
    })),
  });
  expect(record.answers.map(answer => answer.userAnswer)).toEqual(answers);
  for (const side of [left, right]) {
    const prepared = await side.runtime.prepareContentPage(
      { db: side.db, name: side.name },
      { pendingOnly: true, includeUnprepared: true, prepareResources: true }
    );
    expect(prepared.results.filter(result => result.status === "failed")).toEqual([]);
  }
  await left.sync.start();
  await right.sync.start();
  await left.sync.flush();
  await right.sync.flush();
  await left.sync.flush();
  const received = VibeLearningResourceTable.getAllResources(right.db);
  const receivedVideo = received.find(row => row.name === "private-video")!;
  expect(receivedVideo.originalPath).toBe("");
  expect(JSON.parse(receivedVideo.sourceMetaInfo!)).toEqual({
    type: "example.provider",
    opaqueRef: { object: ["private", 7] },
    thumbnail: receivedVideo.thumbnailResource,
  });
  expect(readFileSync((await right.files.resolve(receivedVideo.thumbnailResource!))!)).toEqual(
    coverBytes
  );
  const receivedFile = received.find(row => row.name === "original.txt")!;
  expect(readFileSync((await right.files.resolve(receivedFile.originalPath))!)).toEqual(bytes);
  expect(readFileSync((await right.files.resolve(receivedFile.markdownPath!))!)).toEqual(
    markdownBytes
  );
  const receivedSource = received.find(row => row.name === "笔记来源")!;
  const receivedNote = VLNoteTable.listByProjectId(right.db, receivedSource.projectId)[0];
  expect(JSON.parse(receivedSource.sourceMetaInfo!).contentId).toBe(receivedNote.contentId);
  expect(receivedNote.contentId).not.toBe(note.contentId);
  expect(JSON.parse(receivedSource.sourceMetaInfo!).originalId).toBe(receivedNote.id);
  expect(
    right.db
      .prepare("SELECT ref_count FROM contents WHERE id=?")
      .pluck()
      .get(receivedNote.contentId)
  ).toBe(2);
  expect(
    VLQuizTable.listQuizRecords(right.db, { projectId: receivedSource.projectId })[0].answers.map(
      answer => answer.userAnswer
    )
  ).toEqual(answers);
  const frames = left.store.frames();
  VibeLearningResourceTable.getAllResources(left.db);
  VLQuizTable.listQuizItems(left.db, set.id);
  expect(left.store.frames()).toEqual(frames);
  const expectedRecords = [{ score: 80, duration: 11, answers }];
  let commitFaults = 0,
    offlineFaults = 0,
    lostAcknowledgements = 0;
  if (pressure) {
    const mapped = VLQuizTable.listQuizSets(right.db, receivedSource.projectId).find(
      row => row.name === set.name
    )!;
    const targets = [
      { side: left, set, questions: items },
      { side: right, set: mapped, questions: VLQuizTable.listQuizItems(right.db, mapped.id) },
    ];
    for (let round = 0; round < 24; round++) {
      for (const [actor, target] of targets.entries()) {
        const score = round * 2 + actor,
          duration = 100 + score;
        const payload = {
          quizSetId: target.set.id,
          projectId: target.set.projectId,
          score,
          duration,
          correctCount: 4,
          totalCount: 5,
          answers: kinds.map((type, index) => ({
            itemId: target.questions.find(question => question.type === type)!.id,
            userAnswer: answers[index],
            isCorrect: index !== 3,
            score: index === 3 ? 0 : 1,
            duration: 2,
          })),
        };
        const submit = () =>
          executeDatabaseCommand(
            target.side.db,
            VLQuizTable.getListenEvents()["vl-quiz:create-record"],
            target.side.db,
            payload
          );
        if (actor === 1 && round % 6 === 0) {
          const before = target.side.store.frames();
          const count = target.side.db.prepare("SELECT count(*) FROM vl_quiz_record").pluck().get();
          target.side.store.driver.db.exec(
            "CREATE TEMP TRIGGER fail_quiz_commit BEFORE INSERT ON replica_events BEGIN SELECT RAISE(ABORT,'quiz commit fault');END"
          );
          expect(submit).toThrow("quiz commit fault");
          expect(target.side.db.prepare("SELECT count(*) FROM vl_quiz_record").pluck().get()).toBe(
            count
          );
          expect(target.side.store.frames()).toEqual(before);
          target.side.store.driver.db.exec("DROP TRIGGER fail_quiz_commit");
          commitFaults++;
        }
        submit();
        expectedRecords.push({ score, duration, answers });
      }
      if (round % 8 === 0) {
        offline = true;
        await expect(right.sync.flush()).rejects.toThrow("quiz network offline");
        offline = false;
        offlineFaults++;
      }
      if (round % 8 === 3) {
        loseAcknowledgement = true;
        await expect(right.sync.flush()).rejects.toThrow("quiz uploaded acknowledgement lost");
        lostAcknowledgements++;
      }
      await left.sync.flush();
      await right.sync.flush();
      await left.sync.flush();
      expect(canonicalJson(left.store.logicalRows())).toBe(
        canonicalJson(right.store.logicalRows())
      );
    }
    executeDatabaseCommand(
      left.db,
      VLQuizTable.getListenEvents()["vl-quiz:delete-item"],
      left.db,
      items[0].id
    );
    const score = 73,
      duration = 777;
    executeDatabaseCommand(
      right.db,
      VLQuizTable.getListenEvents()["vl-quiz:create-record"],
      right.db,
      {
        quizSetId: mapped.id,
        projectId: mapped.projectId,
        score,
        duration,
        correctCount: 4,
        totalCount: 5,
        answers: kinds.map((type, index) => ({
          itemId: targets[1].questions.find(question => question.type === type)!.id,
          userAnswer: answers[index],
          isCorrect: index !== 3,
          score: index === 3 ? 0 : 1,
          duration: 2,
        })),
      }
    );
    expectedRecords.push({ score, duration, answers });
  }
  executeDatabaseCommand(
    left.db,
    VLNoteTable.getListenEvents()["vl-note:delete"],
    left.db,
    note.id
  );
  expect(
    left.db.prepare("SELECT ref_count FROM contents WHERE id=?").pluck().get(note.contentId)
  ).toBe(1);
  executeDatabaseCommand(
    left.db,
    VibeLearningResourceTable.getListenEvents()["vl-delete-resource"],
    left.db,
    source.id
  );
  expect(
    left.db.prepare("SELECT ref_count FROM contents WHERE id=?").pluck().get(note.contentId)
  ).toBe(0);
  await left.sync.flush();
  await right.sync.flush();
  await left.sync.flush();
  expect(canonicalJson(left.store.logicalRows())).toBe(canonicalJson(right.store.logicalRows()));
  expect(readFileSync(file)).toEqual(bytes);
  expect(readFileSync(markdown)).toEqual(markdownBytes);
  expect(
    left.db.prepare("SELECT ref_count FROM contents WHERE id=?").pluck().get(parent.contentId)
  ).toBe(1);
  if (pressure) {
    for (const side of [left, right]) {
      expect(side.db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(side.db.pragma("foreign_key_check")).toEqual([]);
      const results = VLQuizTable.listQuizRecords(side.db, {
        projectId: side === left ? project.id : receivedSource.projectId,
      }).map(record => ({
        score: record.score,
        duration: record.duration,
        answers: record.answers.map(answer => answer.userAnswer),
      }));
      expect(results.sort((a, b) => a.duration - b.duration)).toEqual(
        [...expectedRecords].sort((a, b) => a.duration - b.duration)
      );
    }
    writeFileSync(
      join(path, "summary.json"),
      JSON.stringify(
        {
          fullDeclarations: true,
          rounds: 24,
          commitFaults,
          offlineFaults,
          lostAcknowledgements,
          expectedRecords,
          retiredItemType: kinds[0],
          originalFiles: [
            { file, hash: hash(bytes) },
            { file: markdown, hash: hash(markdownBytes) },
            { file: cover, hash: hash(coverBytes) },
          ],
          phoneProcess: false,
          fullUserLibrary: false,
        },
        null,
        2
      )
    );
    console.info("[learning-resource-pressure]", path);
  }
}, 120000);
