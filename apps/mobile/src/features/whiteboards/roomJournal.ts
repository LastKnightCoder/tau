import {
  WHITEBOARD_DOCUMENT_VERSION,
  base64ToBytes,
  bytesToBase64,
  type DocumentOperation,
  type DocumentSyncJournal,
  type DocumentSyncSession,
  type DocumentStateResponse,
  type DocumentSyncState,
  type DocumentSyncTransport,
} from "@tau/collaboration";
import { request } from "../collaboration/core/rest";
import type { DocumentProtocol } from "@tau/collaboration";

// 合并批次使用冒号，房间操作只接受 URL 安全的身份。保留完整摘要以便重试。
export function stageBoardUpdate(sync: DocumentSyncSession, batchId: string, update: Uint8Array) {
  return sync.stage(update, undefined, batchId.replace(/^merged:/, "merged-"));
}

export function boardTransport(
  serverUrl: string,
  documentId: string
): DocumentSyncTransport & { peek(): Promise<DocumentProtocol & { sequence: number }> } {
  const root = "/v1/documents/" + encodeURIComponent(documentId);
  // 使用最近一次服务端响应的 Date，与桌面共享同一操作期限语义。
  let timestamp: number | undefined;
  async function send<T>(path: string, body?: unknown): Promise<T> {
    const result = await request<{ data: T; serverTime: number | null }>({
      serverUrl,
      path,
      method: body === undefined ? "GET" : "POST",
      body,
      documentVersion: WHITEBOARD_DOCUMENT_VERSION,
    });
    if (
      result.serverTime !== null &&
      Number.isSafeInteger(result.serverTime) &&
      result.serverTime > 0
    )
      timestamp = result.serverTime;
    return result.data;
  }
  const route = (id: string) => root + "/operations/" + encodeURIComponent(id);
  const post = async (path: string, body: unknown) =>
    (await send<{ operation: DocumentOperation }>(path, body)).operation;
  return {
    now: () => {
      if (timestamp === undefined) throw new Error("协作响应缺少服务器时间，草稿已保留");
      return timestamp;
    },
    peek: () => send(root + "/protocol"),
    async read() {
      const { state, protocol } = await send<DocumentStateResponse>(root + "/state");
      return { state: base64ToBytes(state), protocol };
    },
    submit: (operation, update) =>
      post(route(operation.operationId), { ...operation, update: bytesToBase64(update) }),
    receipt: async id => (await send<{ operation: DocumentOperation | null }>(route(id))).operation,
    cancel: operation => post(route(operation.operationId) + "/cancel", operation),
  };
}

export type RoomRecord = { revision: number; state: DocumentSyncState; generation?: string };

export function read<T>(result: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    result.onsuccess = () => resolve(result.result);
    result.onerror = () => reject(result.error);
  });
}

/** 共享提案与本机资料库分开。旧视图的迟到回执不能覆盖下一次打开后新写入的草稿。 */
export async function openRoomJournal(
  key: string,
  generation?: string
): Promise<DocumentSyncJournal & { close(): void }> {
  const db = await openRoomStore();
  let revision = 0;
  return {
    close: () => db.close(),
    async load() {
      const record: RoomRecord | undefined = await read(
        db.transaction("sessions").objectStore("sessions").get(key)
      );
      if (generation && record?.generation && record.generation !== generation)
        throw new Error("白板协作记录来自另一资料库，已保留原稿");
      revision = record?.revision ?? 0;
      return record?.state ?? null;
    },
    async receipt(operationId) {
      return (
        (await read(db.transaction("receipts").objectStore("receipts").get([key, operationId]))) ??
        null
      );
    },
    save(state, receipt) {
      return new Promise<void>((resolve, reject) => {
        const tx = db.transaction(["sessions", "receipts"], "readwrite", { durability: "strict" });
        const sessions = tx.objectStore("sessions");
        const row = sessions.get(key);
        tx.onabort = () => reject(tx.error ?? new Error("白板已在另一视图更新，请重新打开"));
        tx.oncomplete = () => {
          revision++;
          resolve();
        };
        row.onsuccess = () => {
          if ((row.result?.revision ?? 0) !== revision) {
            tx.abort();
            return;
          }
          sessions.put({ revision: revision + 1, state, generation }, key);
          if (receipt) tx.objectStore("receipts").put(receipt, [key, receipt.operationId]);
        };
      });
    },
  };
}

export async function openRoomStore() {
  const opening = indexedDB.open("tau.mobile.whiteboard.rooms", 2);
  opening.onupgradeneeded = () => {
    for (const name of ["sessions", "receipts", "publications"]) {
      if (!opening.result.objectStoreNames.contains(name)) opening.result.createObjectStore(name);
    }
  };
  const db = await read(opening);
  db.onversionchange = () => db.close();
  return db;
}
