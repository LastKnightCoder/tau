import type { ElectronApplication, Page } from "@playwright/test";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { desktop } from "../content-production/harness";
import * as Y from "yjs";
import { WhiteboardModel, type WhiteboardModelCommand } from "@tau/collaboration";
import {
  InkPacks,
  inkPack,
  packType,
  prepareBuiltinWhiteboardTypes,
  sealInkBlocks,
} from "@tau/whiteboard/contracts";
import type { WhiteboardDocumentOpen } from "@/types/whiteboard-document";

export type SeedBlock = Extract<WhiteboardModelCommand, { type: "create" }>;

async function lease(page: Page, id: number) {
  return page.evaluate(async id => {
    const opened = await window.electron.invoke<WhiteboardDocumentOpen>(
      "whiteboard-document:open",
      "data.db",
      id,
      "ink-pack"
    );
    return { lease: opened.leaseId, state: new Uint8Array(opened.state).toBase64() };
  }, id);
}

async function release(page: Page, lease: string) {
  return page.evaluate(id => window.electron.invoke("whiteboard-document:release", id), lease);
}

// 隔离资料库沿用窗口的暂存、原件清单和白板租约，不使用外部上传服务。
export async function installPacks(page: Page, id: number, blocks: SeedBlock[]) {
  await page.evaluate(async () => {
    for (const name of ["file", "setting"]) {
      const result = await window.electron.invoke<{ success: boolean }>(
        "module-init:init-module",
        name
      );
      if (!result.success) throw Error("未能准备资料库文件服务");
    }
  });
  const { lease: token, state } = await lease(page, id);
  const doc = new Y.Doc({ gc: false });
  const model = new WhiteboardModel(doc);
  try {
    Y.applyUpdate(doc, Buffer.from(state, "base64"));
    const vector = Y.encodeStateVector(doc);
    const schema = await prepareBuiltinWhiteboardTypes();
    let stored = 0,
      files = 0;
    const sealed = await sealInkBlocks(schema.types, blocks, async (bytes, hash) => {
      const ref = await page.evaluate(
        async ({ token, content, hash }) => {
          const bytes = Uint8Array.fromBase64(content);
          const context = await window.electron.invoke<{
            databaseName: string;
            connectionId: string;
            locationId: string;
          }>("library-storage:context");
          const stage = await window.electron.invoke<string>(
            "library-storage:start-resource",
            context
          );
          try {
            await window.electron.invoke("sync:file-write", stage, 0, bytes, {
              toolDatabaseName: context.databaseName,
              toolDatabaseConnection: context.connectionId,
              toolLibraryLocation: context.locationId,
            });
          } catch (e) {
            await window.electron.invoke("library-storage:finish-resource", stage, null);
            throw e;
          }
          const ref = await window.electron.invoke<string>(
            "library-storage:finish-resource",
            stage,
            bytes.length
          );
          return window.electron.invoke<string>(
            "whiteboard-document:resource-prepare",
            token,
            ref,
            { name: hash + ".ink", mime: "application/octet-stream" }
          );
        },
        { token, content: Buffer.from(bytes).toString("base64"), hash }
      );
      stored += bytes.length;
      files++;
      return ref;
    });
    model.submitChunks(
      sealed,
      null,
      schema.prepared.filter(p => p.id === schema.types[packType].contractId)
    );
    const update = Y.encodeStateAsUpdate(doc, vector);
    await page.evaluate(
      async ({ token, bytes }) => {
        await window.electron.invoke(
          "whiteboard-document:append",
          token,
          crypto.randomUUID(),
          Uint8Array.fromBase64(bytes)
        );
        await window.electron.invoke("whiteboard-document:flush", token);
      },
      { token, bytes: Buffer.from(update).toString("base64") }
    );
    console.log(
      "INK_SEALED",
      JSON.stringify({
        stored,
        files,
        index: Y.encodeStateAsUpdate(doc).byteLength,
        update: update.byteLength,
      })
    );
    return { stored, files };
  } finally {
    model.dispose();
    doc.destroy();
    await release(page, token);
  }
}

export async function verifyPacks(page: Page, id: number) {
  const { lease: token, state } = await lease(page, id);
  const doc = new Y.Doc({ gc: false });
  const model = new WhiteboardModel(doc);
  const packs = new InkPacks(async ref => {
    const encoded = await page.evaluate(
      async ({ ref, token }) => {
        const file = await window.electron.invoke<{ name: string; size: number; version: string }>(
          "whiteboard-document:resource-info",
          token,
          ref
        );
        const bytes = await window.electron.invoke<Uint8Array>(
          "whiteboard-document:resource-read",
          token,
          ref,
          { offset: 0, length: file.size, version: file.version }
        );
        return { content: new Uint8Array(bytes).toBase64(), name: file.name };
      },
      { ref, token }
    );
    const bytes = Buffer.from(encoded.content, "base64");
    return {
      name: encoded.name,
      mime: "application/octet-stream",
      size: bytes.length,
      read: async () => bytes,
    };
  });
  try {
    Y.applyUpdate(doc, Buffer.from(state, "base64"));
    const files = new Map<string, ReturnType<typeof inkPack>>();
    for (const node of model.read().pages[0].children) {
      if (node.type !== packType) continue;
      const source = inkPack(node.data);
      files.set(source.id, source);
    }
    if (!files.size) throw Error("重开后无托管原笔");
    for (const source of files.values()) await packs.load(source);
    console.log("INK_ORIGINALS", files.size);
    return packs;
  } finally {
    model.dispose();
    doc.destroy();
    await release(page, token);
  }
}

export function inkReads(app: ElectronApplication, reset = false) {
  return app.evaluate((_, reset) => {
    const { inkReads } = Reflect.get(globalThis, "__tauContentProductionAudit") as {
      inkReads: {
        count: number;
        bytes: number;
        failed: number;
        fault: string;
        infoRequests: number;
        spanMs: number;
        busyMs: number;
        longestMs: number;
      };
    };
    if (reset) inkReads.fault = "";
    const { count, bytes, failed, infoRequests, spanMs, busyMs, longestMs } = inkReads;
    return {
      count,
      bytes,
      failed,
      infoRequests,
      spanMs: +spanMs.toFixed(2),
      busyMs: +busyMs.toFixed(2),
      longestMs: +longestMs.toFixed(2),
    };
  }, reset);
}

// 只统计该隔离库的有效载荷，SQLite 页、WAL 和临时文件另计。
export function inkStorage(directory: string, id: number) {
  const root = join(directory, "home/.editor");
  const Database = createRequire(join(desktop, "package.json"))("better-sqlite3");
  const open = (name: string) =>
    new Database(join(root, name), { readonly: true, fileMustExist: true });
  const db = open(
    existsSync(join(root, "libraries/default/data.db")) ? "libraries/default/data.db" : "data.db"
  );
  try {
    const main = db
      .prepare(`SELECT length(state) AS state,
      length(CAST(snapshot AS BLOB)) AS snapshot,length(CAST(resources AS BLOB)) AS aliases
      FROM whiteboard_documents WHERE document_id=(SELECT document_id FROM whiteboard_document_pages WHERE content_id=?)`)
      .get(id);
    const files = db
      .prepare(`SELECT count(*) AS files,sum(json_extract(manifest,'$.size')) AS originals,
      sum(json_array_length(manifest,'$.chunks')) AS chunks,sum(length(CAST(manifest AS BLOB))) AS manifests
      FROM resource_blobs`)
      .get();
    const journal = open(journalName(root));
    try {
      const recovery = journal
        .prepare(`SELECT (SELECT coalesce(sum(length(state)),0) FROM documents) AS checkpoint,
        (SELECT coalesce(sum(length(state)),0) FROM updates) AS updates,
        (SELECT count(*) FROM pending_resources) AS pending`)
        .get();
      return { ...main, ...files, ...recovery };
    } finally {
      journal.close();
    }
  } finally {
    db.close();
  }
}

function journalName(root: string) {
  const current = "libraries/default/whiteboard-documents/journal.db";
  return existsSync(join(root, current)) ? current : "whiteboard-documents/journal.db";
}

export function interruptInkSave(directory: string, when: string) {
  const root = join(directory, "home/.editor");
  const Database = createRequire(join(desktop, "package.json"))("better-sqlite3");
  const journal = new Database(join(root, journalName(root)), { fileMustExist: true });
  const table = when === "before" ? "pending_resources" : "updates";
  journal.exec(
    `CREATE TRIGGER fail_ink BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'injected ink save failure'); END`
  );
  return () => {
    try {
      journal.exec("DROP TRIGGER fail_ink");
    } finally {
      journal.close();
    }
  };
}

export function draftCount(page: Page) {
  return page.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const request = indexedDB.open("tau-whiteboard-outbox", 1);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const tx = db.transaction("updates", "readonly");
          const rows = tx.objectStore("updates").getAll();
          tx.oncomplete = () => {
            db.close();
            resolve(rows.result.filter(r => r.ink?.row?.[1] && r.update?.byteLength).length);
          };
          tx.onerror = () => reject(tx.error);
        };
      })
  );
}
