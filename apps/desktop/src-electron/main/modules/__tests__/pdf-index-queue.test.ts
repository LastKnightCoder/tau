import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import schema from "@tau/db-schema/schema/main.sql?raw";
import type { EnsurePdfIndexParams } from "../pdf-index-queue";
import { ReplicaResourceFiles } from "../database-replication/resource-files";
import { ipcMain } from "electron";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PdfIndexStatus } from "@/types";
import type { ExtractPdfResult } from "../pdf-extract-protocol";
import { shouldReusePdfIndex } from "../pdf-index-reuse";

vi.mock("electron", () => ({
  ipcMain: {
    handle: vi.fn(),
  },
  app: {
    getPath: vi.fn(() => "/tmp"),
  },
}));

const mockFns = vi.hoisted(() => ({
  onDatabaseChange: vi.fn(),
  getCurrentDatabaseName: vi.fn(() => "alpha.db"),
  closeAllForMainDB: vi.fn(),
  getDatabase: vi.fn(),
  replicaResourceContext: vi.fn(),
  resolveReplicaResource: vi.fn(),
  getIndexStatus: vi.fn(),
  setIndexState: vi.fn(),
  persistIndex: vi.fn(),
  extract: vi.fn(),
}));

vi.mock("../database", () => ({
  default: {
    onDatabaseChange: mockFns.onDatabaseChange,
    getCurrentDatabaseName: mockFns.getCurrentDatabaseName,
    getDatabase: mockFns.getDatabase,
    replicaResourceContext: mockFns.replicaResourceContext,
    resolveReplicaResource: mockFns.resolveReplicaResource,
  },
}));

vi.mock("../user-setting", () => ({
  default: {
    getSettingSnapshot: vi.fn(),
  },
}));

vi.mock("../local-inference", () => ({
  default: {
    embedTexts: vi.fn(),
    embeddingHealth: vi.fn(),
  },
}));

vi.mock("../pdf-index-db", () => ({
  default: {
    closeAllForMainDB: mockFns.closeAllForMainDB,
    getIndexStatus: mockFns.getIndexStatus,
    setIndexState: mockFns.setIndexState,
    persistIndex: mockFns.persistIndex,
    getEmbeddingFingerprint: () => null,
  },
}));

vi.mock("../pdf-extract-client", () => ({ extractPdfInWorker: mockFns.extract }));

vi.mock("./../search-core/pipeline", () => ({
  runSearchPipeline: vi.fn(),
}));

vi.mock("./../search-core/pdf-search-adapter", () => ({
  createPdfSearchAdapter: vi.fn(),
}));

import pdfIndexQueue from "../pdf-index-queue";
import pdfIndexOrchestrator from "../pdf-index-orchestrator";

describe("shouldReusePdfIndex", () => {
  it("解锁发生在无密码抽取完成前时，等待旧任务退出后恢复索引", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "tau-pdf-index-"));
    try {
      const file = path.join(dir, "encrypted.pdf");
      await writeFile(file, "fixture");
      let status: PdfIndexStatus = { pdfId: 17, state: "pending", pageCount: 0, updatedAt: null };
      let indexedPages: Array<{ content: string }> = [];
      mockFns.getIndexStatus.mockImplementation(() => status);
      mockFns.setIndexState.mockImplementation((_db, _id, state, values) => {
        status = { ...status, ...values, state };
        return status;
      });
      mockFns.persistIndex.mockImplementation((_db, _id, values) => {
        indexedPages = values.pages;
        status = { ...status, state: "ready", pageCount: values.pageCount };
        return status;
      });
      let rejectLocked: (error: Error) => void = () => {
        throw new Error("旧抽取尚未开始");
      };
      mockFns.extract.mockImplementation((_path, _progress, password) => {
        if (password !== " session password ")
          return new Promise<ExtractPdfResult>((_resolve, reject) => {
            rejectLocked = reject;
          });
        return Promise.resolve({
          pageCount: 1,
          pages: [{ pageNumber: 1, content: "restored index content", charCount: 22 }],
          outline: [],
        });
      });
      const params = {
        pdfId: 17,
        resolvedPath: file,
        fileName: "encrypted.pdf",
        mainDbName: "unlock.db",
      };
      const first = pdfIndexQueue.ensureIndex(params);
      await vi.waitFor(() => expect(status.state).toBe("building"));
      const unlocked = pdfIndexQueue.ensureIndex({ ...params, password: " session password " });
      rejectLocked(new Error("password required"));
      expect((await first).state).toBe("failed");
      expect((await unlocked).state).toBe("ready");
      expect(indexedPages.map(page => page.content)).toEqual(["restored index content"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("文件版本变化时，新请求等待旧任务结束后重新抽取当前文件", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "tau-pdf-version-"));
    try {
      const file = path.join(dir, "document.pdf");
      await writeFile(file, "first file");
      let status: PdfIndexStatus = { pdfId: 18, state: "pending", pageCount: 0, updatedAt: null };
      let indexedPages: Array<{ content: string }> = [];
      mockFns.getIndexStatus.mockImplementation(() => status);
      mockFns.setIndexState.mockImplementation((_db, _id, state, values) => {
        status = { ...status, ...values, state };
        return status;
      });
      mockFns.persistIndex.mockImplementation((_db, _id, values) => {
        indexedPages = values.pages;
        status = {
          ...status,
          state: "ready",
          pageCount: values.pageCount,
          fingerprint: values.fingerprint,
        };
        return status;
      });
      let finishFirst: (result: ExtractPdfResult) => void = () => {
        throw new Error("旧任务尚未开始");
      };
      const extracted = (content: string): ExtractPdfResult => ({
        pageCount: 1,
        pages: [{ pageNumber: 1, content, charCount: content.length }],
        outline: [],
      });
      mockFns.extract.mockReset();
      mockFns.extract.mockImplementationOnce(
        () =>
          new Promise<ExtractPdfResult>(resolve => {
            finishFirst = resolve;
          })
      );
      mockFns.extract.mockResolvedValue(extracted("replacement content"));
      const params = {
        pdfId: 18,
        resolvedPath: file,
        fileName: "document.pdf",
        mainDbName: "version.db",
        sourceVersion: 1,
      };
      const first = pdfIndexQueue.ensureIndex(params);
      await vi.waitFor(() => expect(status.state).toBe("building"));
      await writeFile(file, "replacement content");
      const replacement = pdfIndexQueue.ensureIndex({ ...params, sourceVersion: 2 });
      finishFirst(extracted("first file"));
      await Promise.all([first, replacement]);
      expect(indexedPages.map(page => page.content)).toEqual(["replacement content"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("数据库切换时关闭上一个主库的 PDF sidecar 连接", async () => {
    vi.mocked(ipcMain.handle).mockClear();
    mockFns.onDatabaseChange.mockClear();
    mockFns.closeAllForMainDB.mockClear();
    mockFns.getCurrentDatabaseName.mockReturnValue("alpha.db");

    await pdfIndexQueue.init();

    const registeredChannels = vi.mocked(ipcMain.handle).mock.calls.map(call => call[0]);
    expect(registeredChannels).not.toContain("pdf-index:section-summary");
    expect(registeredChannels).not.toContain("pdf-index:section-search");

    const changeHandler = mockFns.onDatabaseChange.mock.calls.at(-1)?.[0] as
      | ((dbName: string) => void)
      | undefined;
    expect(changeHandler).toBeTypeOf("function");

    changeHandler?.("beta.db");

    expect(mockFns.closeAllForMainDB).toHaveBeenCalledWith("alpha.db");
  });

  it("文件与 embedding 指纹都一致时复用索引", () => {
    expect(
      shouldReusePdfIndex({
        currentState: "ready",
        currentFingerprint: "pdf-fingerprint",
        nextFingerprint: "pdf-fingerprint",
        currentEmbeddingFingerprint: "embed-a",
        nextEmbeddingFingerprint: "embed-a",
      })
    ).toBe(true);
  });

  it("embedding 指纹变化时不复用索引", () => {
    expect(
      shouldReusePdfIndex({
        currentState: "ready",
        currentFingerprint: "pdf-fingerprint",
        nextFingerprint: "pdf-fingerprint",
        currentEmbeddingFingerprint: "embed-a",
        nextEmbeddingFingerprint: "embed-b",
      })
    ).toBe(false);
  });

  it("从向量索引切回纯 FTS 时不复用索引", () => {
    expect(
      shouldReusePdfIndex({
        currentState: "ready",
        currentFingerprint: "pdf-fingerprint",
        nextFingerprint: "pdf-fingerprint",
        currentEmbeddingFingerprint: "embed-a",
        nextEmbeddingFingerprint: null,
      })
    ).toBe(false);
  });
});

describe("PDF 索引的同步资源读取", () => {
  let db: Database.Database;
  let root: string;
  let files: ReplicaResourceFiles;
  let receiptChanged: (() => void) | undefined;
  const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0, 0xff, 0x0a]);
  let indexed: { id: number; bytes: Buffer }[];
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pdf-index-resource-"));
    db = new Database(join(root, "alpha.db"));
    db.exec(schema);
    receiptChanged = undefined;
    files = new ReplicaResourceFiles(
      { driver: { db }, write: body => db.transaction(() => body(db))() },
      join(root, "resources"),
      undefined,
      () => receiptChanged?.()
    );
    mockFns.getDatabase.mockReturnValue(db);
    mockFns.replicaResourceContext.mockReturnValue({
      directory: root,
      home: root,
      locationId: "alpha",
    });
    mockFns.resolveReplicaResource.mockImplementation((_name, reference, check, request) =>
      files.resolve(reference, check, request)
    );
    indexed = [];
    vi.spyOn(pdfIndexQueue, "ensureIndex").mockImplementation(
      async (params: EnsurePdfIndexParams) => {
        indexed.push({ id: params.pdfId, bytes: readFileSync(params.resolvedPath) });
        return { pdfId: params.pdfId, state: "ready", pageCount: 1, updatedAt: null };
      }
    );
  });
  afterEach(() => {
    vi.mocked(pdfIndexQueue.ensureIndex).mockRestore();
    db.close();
    rmSync(root, { recursive: true, force: true });
    mockFns.getDatabase.mockReset();
    mockFns.replicaResourceContext.mockReset();
    mockFns.resolveReplicaResource.mockReset();
  });
  const insert = (reference: string, id = 7) =>
    db
      .prepare(
        "INSERT INTO pdfs(id,create_time,update_time,is_local,file_path,tags)VALUES(?,1,2,1,?,'[]')"
      )
      .run(id, reference);
  const resource = async () => {
    const path = join(root, "original.pdf");
    writeFileSync(path, bytes);
    return files.importFile(path);
  };

  it("原件稍后到齐时由本机回执唤醒读取原字节，不改写PDF", async () => {
    const reference = await resource();
    insert(reference);
    const original = db.prepare("SELECT * FROM pdfs").all();
    const local = (await files.resolve(reference))!;
    rmSync(local);
    await pdfIndexOrchestrator.reconcileReplica("alpha.db");
    expect(indexed).toEqual([]);
    expect(files.retentionPins().complete).toBe(true);
    let received: Promise<void> | undefined;
    receiptChanged = () => {
      received = pdfIndexOrchestrator.reconcileReplica("alpha.db");
    };
    writeFileSync(local, bytes);
    await files.resolve(reference);
    if (!received) throw new Error("原件到齐未发送本机回执通知");
    await received;
    expect(indexed).toEqual([{ id: 7, bytes }]);
    expect(db.prepare("SELECT * FROM pdfs").all()).toEqual(original);
  });

  it("损坏引用不阻止后续PDF，旧本库路径仍按所属目录读取", async () => {
    insert("tau-resource:invalid", 8);
    writeFileSync(join(root, "legacy.pdf"), bytes);
    insert("~/.editor/legacy.pdf");
    await pdfIndexOrchestrator.reconcileReplica("alpha.db");
    expect(indexed).toEqual([{ id: 7, bytes }]);
  });

  it.each(["来源修改", "拥有者删除", "原连接替换", "原位置改变"])(
    "资源读取期间%s时不把旧字节交给索引",
    async change => {
      const reference = await resource();
      insert(reference);
      let arrived!: () => void;
      let release!: () => void;
      const started = new Promise<void>(resolve => (arrived = resolve));
      const waiting = new Promise<void>(resolve => (release = resolve));
      mockFns.resolveReplicaResource.mockImplementation(async (_name, value, check, request) => {
        const path = await files.resolve(value, check, request);
        arrived();
        await waiting;
        return path;
      });
      const task = pdfIndexOrchestrator.reconcileReplica("alpha.db");
      await started;
      if (change === "来源修改") db.prepare("UPDATE pdfs SET file_path='new.pdf'").run();
      else if (change === "拥有者删除") db.prepare("DELETE FROM pdfs").run();
      else if (change === "原连接替换") mockFns.getDatabase.mockReturnValue(undefined);
      else
        mockFns.replicaResourceContext.mockReturnValue({
          directory: join(root, "another-library"),
          home: root,
          locationId: "another",
        });
      release();
      await task;
      expect(indexed).toEqual([]);
    }
  );
});
