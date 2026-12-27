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
import type { PendingWhiteboardUpdate } from "@tau/collaboration/whiteboard-session";
import type { IndexedWhiteboardOutbox } from "@tau/collaboration/whiteboard-outbox";
import type { ContentWriteContext } from "../../services/content-write-context";
import { request } from "../collaboration/core/rest";
import type { DocumentProtocol } from "@tau/collaboration";

type Library = Pick<ContentWriteContext, "database" | "generation">;

// 原库和普通升级沿用既有键。重配安装会切换本机代次，不能再按同名库取旧草稿和共享交接。
export function whiteboardLibraryKey({ database, generation }: Library) {
  return generation.startsWith("rejoin-")
    ? JSON.stringify(["library", database, generation])
    : database;
}

export function whiteboardRoomKey(context: Library, serverUrl: string, deviceId: string) {
  return JSON.stringify(["room", whiteboardLibraryKey(context), serverUrl, deviceId]);
}

// 合并批次使用冒号，房间操作只接受 URL 安全的身份。保留完整摘要以便重试。
export function stageBoardUpdate(sync: DocumentSyncSession, batchId: string, update: Uint8Array) {
  return sync.stage(update, undefined, batchId.replace(/^merged:/, "merged-"));
}

export function boardTransport(
  serverUrl: string,
  documentId: string,
  check?: () => void
): DocumentSyncTransport & { peek(): Promise<DocumentProtocol & { sequence: number }> } {
  const root = "/v1/documents/" + encodeURIComponent(documentId);
  // 使用最近一次服务端响应的 Date，与桌面共享同一操作期限语义。
  let timestamp: number | undefined;
  async function send<T>(path: string, body?: unknown): Promise<T> {
    check?.();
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

export type RecoveryReceipt = {
  id: string;
  copies: { id: string; missing: number; scope: string; digest: string }[];
  batches: { batchId: string; scope: string; digest: string }[];
};

export async function hash(value: Uint8Array) {
  const digest = await crypto.subtle.digest("SHA-256", Uint8Array.from(value));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function recoveryBatches(drafts: PendingWhiteboardUpdate[]) {
  const batches: RecoveryReceipt["batches"] = [];
  for (const { batchId, scope, update } of drafts)
    batches.push({ batchId, scope, digest: await hash(update) });
  return batches;
}

// 清理中断后允许批次已删除，不允许回执之外的新批次或被替换的内容。
export async function coveredBatches(
  saved: RecoveryReceipt["batches"],
  drafts: PendingWhiteboardUpdate[]
) {
  const batches = new Map(saved.map(item => [item.batchId, item]));
  for (const row of drafts) {
    const batch = batches.get(row.batchId);
    if (!batch || row.ink || batch.scope !== row.scope || batch.digest !== (await hash(row.update)))
      return false;
  }
  return true;
}

export async function drainRecoveredBatches(
  outbox: Pick<IndexedWhiteboardOutbox, "list" | "removeUnchanged">,
  databaseName: string,
  roomId: string,
  batches: RecoveryReceipt["batches"],
  check: () => void
) {
  const drafts = await outbox.list(databaseName, roomId);
  if (!(await coveredBatches(batches, drafts))) throw new Error("有新的离线修改，请重新恢复");
  check();
  if (drafts.length) await outbox.removeUnchanged(drafts);
  if ((await outbox.list(databaseName, roomId)).length)
    throw new Error("有新的离线修改，请重新恢复");
  check();
}

export type RoomRecord = {
  revision: number;
  state: DocumentSyncState;
  generation?: string;
  recovery?: RecoveryReceipt;
};

interface RoomJournal extends DocumentSyncJournal {
  readonly recovery?: RecoveryReceipt;
  saveRecovery(
    state: DocumentSyncState | null,
    recovery: RecoveryReceipt | undefined,
    update: (publications: IDBObjectStore) => void
  ): Promise<void>;
  close(): void;
}

export function read<T>(result: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    result.onsuccess = () => resolve(result.result);
    result.onerror = () => reject(result.error);
  });
}

/** 共享提案与本机资料库分开。旧视图的迟到回执不能覆盖下一次打开后新写入的草稿。 */
export async function openRoomJournal(key: string, generation?: string): Promise<RoomJournal> {
  const db = await openRoomStore();
  let revision = 0;
  let recovery: RecoveryReceipt | undefined;
  // 恢复回执只证明这一版日志。解绑、清理对应副本任务与日志换版在同一事务内完成。
  function commit(
    state: DocumentSyncState | null,
    table: "receipts" | "publications",
    update: (store: IDBObjectStore) => void,
    next?: RecoveryReceipt
  ) {
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction(["sessions", table], "readwrite", { durability: "strict" });
      const sessions = tx.objectStore("sessions");
      const row = sessions.get(key);
      tx.onabort = () => reject(tx.error ?? new Error("白板已在另一视图更新，请重新打开"));
      tx.oncomplete = () => {
        revision++;
        recovery = next;
        resolve();
      };
      row.onsuccess = () => {
        if ((row.result?.revision ?? 0) !== revision || (!state && row.result)) {
          tx.abort();
          return;
        }
        if (state) sessions.put({ revision: revision + 1, state, generation, recovery: next }, key);
        update(tx.objectStore(table));
      };
    });
  }
  return {
    get recovery() {
      return recovery;
    },
    close: () => db.close(),
    async load() {
      const record: RoomRecord | undefined = await read(
        db.transaction("sessions").objectStore("sessions").get(key)
      );
      if (generation && record?.generation && record.generation !== generation)
        throw new Error("白板协作记录来自另一资料库，已保留原稿");
      revision = record?.revision ?? 0;
      recovery = record?.recovery;
      return record?.state ?? null;
    },
    async receipt(operationId) {
      return (
        (await read(db.transaction("receipts").objectStore("receipts").get([key, operationId]))) ??
        null
      );
    },
    save(state, receipt) {
      return commit(state, "receipts", store => {
        if (receipt) store.put(receipt, [key, receipt.operationId]);
      });
    },
    saveRecovery(state, next, update) {
      return commit(state, "publications", update, next);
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
