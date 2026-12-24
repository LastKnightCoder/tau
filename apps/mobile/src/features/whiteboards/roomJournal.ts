import {
  base64ToBytes,
  bytesToBase64,
  type DocumentOperation,
  type DocumentSyncJournal,
  type DocumentSyncState,
  type DocumentSyncTransport,
} from "@tau/collaboration";
import { getDocumentState, request } from "../collaboration/core/rest";

export function boardTransport(serverUrl: string, documentId: string): DocumentSyncTransport {
  const root = "/v1/documents/" + encodeURIComponent(documentId);
  const route = (id: string) => root + "/operations/" + encodeURIComponent(id);
  const post = async (path: string, body: unknown) =>
    (await request<{ operation: DocumentOperation }>({ serverUrl, path, method: "POST", body }))
      .operation;
  return {
    peek: () => request({ serverUrl, path: root + "/protocol" }),
    async read() {
      const { state, protocol } = await getDocumentState(serverUrl, documentId);
      return { state: base64ToBytes(state), protocol };
    },
    submit: (operation, update) =>
      post(route(operation.operationId), { ...operation, update: bytesToBase64(update) }),
    receipt: async id =>
      (await request<{ operation: DocumentOperation | null }>({ serverUrl, path: route(id) }))
        .operation,
    cancel: operation => post(route(operation.operationId) + "/cancel", operation),
  };
}

type RecordValue = { revision: number; state: DocumentSyncState };

export function read<T>(result: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    result.onsuccess = () => resolve(result.result);
    result.onerror = () => reject(result.error);
  });
}

/** 共享提案与本机资料库分开。旧视图的迟到回执不能覆盖下一次打开后新写入的草稿。 */
export async function openRoomJournal(
  key: string
): Promise<DocumentSyncJournal & { close(): void }> {
  const db = await openRoomStore();
  let revision = 0;
  return {
    close: () => db.close(),
    async load() {
      const record: RecordValue | undefined = await read(
        db.transaction("sessions").objectStore("sessions").get(key)
      );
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
        const tx = db.transaction(["sessions", "receipts"], "readwrite");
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
          sessions.put({ revision: revision + 1, state }, key);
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
