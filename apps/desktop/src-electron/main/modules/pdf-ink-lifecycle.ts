import { randomUUID } from "node:crypto";
import type { BrowserWindow } from "electron";
import type { DatabaseConnection } from "@/types/database-connection";
import type { PdfInkActivity, PdfInkDrain } from "@/types";
import {
  registerDurableDocuments,
  type DocumentDrain,
  type DocumentDrainScope,
} from "./durable-document-lifecycle";

interface Reader {
  connectionId: string;
  pdfId: number;
  freeze(
    action: Exclude<PdfInkDrain["action"], "resume" | "reload">,
    signal?: AbortSignal,
    replace?: boolean
  ): Promise<DocumentDrain>;
  reply(request: string, saved: boolean): void;
  dispose(): void;
}

const active = new Map<string, Reader>();
const revisions = new Map<string, Map<number, string>>();

// 从确认开始记录进入和退出，即使新窗口在最终删除事务前已关闭。
export function pdfInkReaderRevision(connection: DatabaseConnection | undefined, pdfId: number) {
  return connection && revisions.get(connection.connectionId)?.get(pdfId);
}

export function retirePdfInkReaders(connectionId: string | undefined) {
  if (!connectionId) return;
  for (const reader of active.values()) {
    if (reader.connectionId === connectionId) reader.dispose();
  }
  revisions.delete(connectionId);
}

const idle: DocumentDrain = { commit: () => undefined, rollback: () => undefined };

export function pdfInkActivity(
  window: BrowserWindow,
  message: PdfInkActivity,
  { databaseName, connectionId }: DatabaseConnection
) {
  const windowId = window.id;
  const { reader } = message;
  const key = windowId + ":" + reader;
  const current = active.get(key);
  if (message.kind !== "start") {
    if (!current || current.connectionId !== connectionId) return;
    if (message.kind === "reply") current.reply(message.request, message.saved === true);
    else if (message.kind === "stop") current.dispose();
    return;
  }
  if (current || !Number.isSafeInteger(message.pdfId) || typeof reader !== "string" || !reader)
    throw new Error("PDF_INK_SOURCE_CHANGED");
  const { webContents } = window;
  const books = revisions.get(connectionId) ?? new Map<number, string>();
  books.set(message.pdfId, reader);
  revisions.set(connectionId, books);
  const replies = new Map<string, (saved: boolean) => void>();
  const applies = (scope: DocumentDrainScope) =>
    (scope.windowId === undefined || scope.windowId === windowId) &&
    (scope.databaseName === undefined ||
      scope.databaseName.replace(/\.db$/, "") === databaseName.replace(/\.db$/, ""));
  const send = (request: string, action: PdfInkDrain["action"]) => {
    if (!webContents.isDestroyed())
      webContents.send("pdf:ink-drain", { reader, request, action } satisfies PdfInkDrain);
  };
  const entry: Reader = {
    connectionId,
    pdfId: message.pdfId,
    async freeze(action, signal = AbortSignal.timeout(15_000), replace = false) {
      const request = randomUUID();
      const resume = () => send(request, "resume");
      signal.throwIfAborted();
      try {
        await new Promise<void>((resolve, reject) => {
          const abort = () => finish(false);
          const finish = (saved: boolean) => {
            if (!replies.delete(request)) return;
            signal.removeEventListener("abort", abort);
            if (saved) resolve();
            else reject(new Error("PDF_INK_PENDING"));
          };
          replies.set(request, finish);
          signal.addEventListener("abort", abort, { once: true });
          send(request, action);
        });
        // 删除完成时书目已失效，不能在下一次广播到达前短暂恢复输入。
        const commit = replace || action === "delete" ? () => send(request, "reload") : resume;
        return { commit: action === "exit" ? idle.commit : commit, rollback: resume };
      } catch (error) {
        replies.delete(request);
        resume();
        throw error;
      }
    },
    reply: (request, saved) => replies.get(request)?.(saved),
    dispose() {
      if (!active.delete(key)) return;
      books.set(message.pdfId, randomUUID());
      stop();
      webContents.off("destroyed", entry.dispose);
      webContents.off("render-process-gone", entry.dispose);
      webContents.off("did-start-navigation", navigate);
      for (const finish of replies.values()) finish(false);
    },
  };
  function navigate(_event: unknown, _url: string, inPlace: boolean, mainFrame: boolean) {
    if (mainFrame && !inPlace) entry.dispose();
  }
  const stop = registerDurableDocuments({
    has: applies,
    prepare: async scope => {
      if (!applies(scope) || !active.has(key)) return idle;
      const exiting = scope.reason === "quit" || scope.reason === "window-close";
      return entry.freeze(exiting ? "exit" : "save", scope.signal, scope.replace);
    },
  });
  active.set(key, entry);
  webContents.once("destroyed", entry.dispose);
  webContents.once("render-process-gone", entry.dispose);
  webContents.on("did-start-navigation", navigate);
}

// 删除准备可能等待聊天归档，期间新开的阅读器也必须在最终事务中被发现。
export async function holdPdfInkReaders(connection: DatabaseConnection | undefined, pdfId: number) {
  const revision = pdfInkReaderRevision(connection, pdfId);
  const observed = [...active.values()].filter(
    reader => reader.connectionId === connection?.connectionId && reader.pdfId === pdfId
  );
  const holds: DocumentDrain[] = [];
  const release = (removed = false) => {
    for (const hold of holds) {
      if (removed) hold.commit();
      else hold.rollback();
    }
  };
  try {
    for (const reader of observed) holds.push(await reader.freeze("delete"));
    return {
      check() {
        if (revision !== pdfInkReaderRevision(connection, pdfId))
          throw new Error("PDF_INK_PENDING");
      },
      release,
    };
  } catch (error) {
    release();
    throw error;
  }
}
