import {
  type WhiteboardDocumentIdentity,
  whiteboardDraftScope,
} from "@tau/collaboration/whiteboard-session";
import { bytesToBase64, WHITEBOARD_DOCUMENT_VERSION } from "@tau/collaboration";
import type { ResourceAlias } from "@tau/collaboration/replication";
import { hash, openRoomStore, read, whiteboardLibraryKey } from "./roomJournal";
import {
  assertContentWriteContext,
  type ContentWriteContext,
} from "../../services/content-write-context";
import { closeDocument, publishDocument, request } from "../collaboration/core/rest";
import { collaborationManager as manager } from "../collaboration/core/manager";

export interface BoardReturn {
  revision: string;
  candidate: Uint8Array;
  hash: string;
  additions: Record<string, ResourceAlias>;
  closed?: boolean;
  recoveryId?: string;
}

export interface BoardBinding {
  identity: WhiteboardDocumentIdentity;
  pageIds: string[];
  serverUrl: string;
  deviceId: string;
  roomId: string;
  original: Uint8Array;
  sourceHash: string;
  mapping: Record<string, string>;
  publishing?: { key: string; state: Uint8Array };
  closing?: BoardReturn;
}

const byBoard = (identity: WhiteboardDocumentIdentity) => [
  "board",
  identity.databaseName,
  identity.documentId,
];
const byRoom = (database: string, url: string, device: string, room: string) => [
  "room",
  database,
  url,
  device,
  room,
];
async function load(key: string[]): Promise<BoardBinding | undefined> {
  const db = await openRoomStore();
  try {
    const store = db.transaction("publications").objectStore("publications");
    const value = await read(store.get(key));
    if (key[0] !== "room" || !value) return value;
    const row: BoardBinding | undefined = await read(store.get(value));
    if (
      !row ||
      row.identity.databaseName !== key[1] ||
      row.roomId !== key[4] ||
      row.serverUrl !== key[2] ||
      row.deviceId !== key[3]
    )
      throw new Error("共享白板绑定不匹配");
    return row;
  } finally {
    db.close();
  }
}
export async function bindingForBoard(identity: WhiteboardDocumentIdentity) {
  const binding = await load(byBoard(identity));
  if (binding && whiteboardDraftScope(binding.identity) !== whiteboardDraftScope(identity))
    throw new Error("原白板来源或代次已变化，已保留共享材料");
  return binding;
}
export async function bindingForRoom(database: string, id: string) {
  await manager.whenReady();
  if (manager.deviceId) return load(byRoom(database, manager.serverUrl, manager.deviceId, id));
}

function checkLibrary(binding: BoardBinding, context: ContentWriteContext) {
  assertContentWriteContext(context);
  if (binding.identity.databaseName !== whiteboardLibraryKey(context))
    throw new Error("白板资料库已变化，已保留共享材料");
}

function check(binding: BoardBinding, context: ContentWriteContext) {
  checkLibrary(binding, context);
  if (
    manager.stopped ||
    manager.deviceId !== binding.deviceId ||
    manager.serverUrl !== binding.serverUrl
  )
    throw new Error("白板仍绑定原协作身份，请恢复该连接");
}

function writeBinding(
  store: IDBObjectStore,
  previous: BoardBinding | undefined,
  next: BoardBinding | undefined
) {
  const row = previous ?? next;
  if (!row) throw new Error("白板绑定无效");
  const board = byBoard(row.identity),
    room = byRoom(row.identity.databaseName, row.serverUrl, row.deviceId, row.roomId);
  const current = store.get(board);
  current.onsuccess = () => {
    const saved: BoardBinding | undefined = current.result;
    if (
      saved?.serverUrl !== previous?.serverUrl ||
      saved?.deviceId !== previous?.deviceId ||
      saved?.roomId !== previous?.roomId ||
      saved?.publishing?.key !== previous?.publishing?.key ||
      saved?.closing?.hash !== previous?.closing?.hash ||
      saved?.closing?.recoveryId !== previous?.closing?.recoveryId ||
      saved?.closing?.closed !== previous?.closing?.closed ||
      saved?.closing?.revision !== previous?.closing?.revision ||
      saved?.sourceHash !== previous?.sourceHash
    ) {
      store.transaction.abort();
      return;
    }
    if (next) {
      store.put(next, board);
      if (!previous) store.add(board, room);
      if (previous?.publishing && !next.publishing) store.delete(previous.publishing.key);
    } else {
      store.delete(board);
      store.delete(room);
      if (previous?.publishing) store.delete(previous.publishing.key);
    }
  };
}

// 正向记录保存唯一原稿，房间索引与原稿在同一事务内更改。迟到的关房回执不能解绑下一次共享。
async function changeBinding(previous: BoardBinding | undefined, next: BoardBinding | undefined) {
  const db = await openRoomStore();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("publications", "readwrite", { durability: "strict" });
      const store = tx.objectStore("publications");
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error("共享状态已变化，请重新打开"));
      writeBinding(store, previous, next);
    });
  } finally {
    db.close();
  }
}

export async function activateBinding(
  binding: BoardBinding,
  context: ContentWriteContext,
  first = false
) {
  const pending = binding.publishing;
  await manager.whenReady();
  check(binding, context);
  if (!pending) return binding;
  if (first) await changeBinding(undefined, binding);
  const path = "/v1/documents/" + encodeURIComponent(binding.roomId) + "/publication";
  const status = () =>
    request<{ state: string; receipt?: { version: number; candidateHash: string } }>({
      serverUrl: binding.serverUrl,
      path,
    });
  let result = first ? undefined : await status();
  if (!result || result.state === "PENDING") {
    check(binding, context);
    try {
      await publishDocument(binding.serverUrl, binding.roomId, bytesToBase64(pending.state));
    } catch (error) {
      // 明确拒绝的候选不能在每次打开时锁死原稿。只有服务端原子取消成功才能解绑。
      const observed = await status().catch(() => undefined);
      if (observed?.state === "PENDING") {
        check(binding, context);
        const cancelled = await request<{ state: string }>({
          serverUrl: binding.serverUrl,
          path: path + "/cancel",
          method: "POST",
          body: {},
        }).catch(() => undefined);
        if (cancelled?.state === "ABORTED") await changeBinding(binding, undefined);
      } else if (observed?.state === "ABORTED") await changeBinding(binding, undefined);
      throw error;
    }
    result = await status();
  }
  if (result.state === "ABORTED") {
    await changeBinding(binding, undefined);
    throw new Error("共享已取消，请重新打开原白板");
  }
  if (
    result.state !== "COMMITTED" ||
    result.receipt?.version !== WHITEBOARD_DOCUMENT_VERSION ||
    result.receipt.candidateHash !== (await hash(pending.state))
  )
    throw new Error("共享发布结果尚未确认，已保留原稿");
  const active = { ...binding, publishing: undefined };
  await changeBinding(binding, active);
  check(binding, context);
  return active;
}

export async function finishBoardReturn(
  binding: BoardBinding,
  context: ContentWriteContext,
  save: (result: BoardReturn) => Promise<void>,
  prepared?: BoardReturn
) {
  let row = binding;
  const result = prepared ?? row.closing;
  if (!result || result.hash !== (await hash(result.candidate)))
    throw new Error("白板回写候选缺失或损坏");
  if (prepared) {
    check(row, context);
    row = { ...row, closing: prepared };
    await changeBinding(binding, row);
  }
  if (!result.closed) {
    check(row, context);
    try {
      const receipt = await closeDocument(row.serverUrl, row.roomId, result.revision);
      if (!receipt.ok || receipt.revision !== result.revision)
        throw new Error("未确认结束共享，原稿与候选已保留");
    } catch (error) {
      // 只有明确的服务端拒绝才解除关房等待，断网或回执未知必须沿原候选重试。
      if (
        /^(?:Error: )?COLLAB_(?:REVISION_CONFLICT|DOCUMENT_CLOSED|FORBIDDEN|NOT_FOUND):/.test(
          String(error)
        )
      )
        await changeBinding(row, { ...row, closing: undefined });
      throw error;
    }
    const closed = { ...row, closing: { ...result, closed: true } };
    await changeBinding(row, closed);
    row = closed;
  }
  // 已关房的结果可以离线续办，但不能交给重配后的同名资料库。
  checkLibrary(row, context);
  await save(result);
  await changeBinding(row, undefined);
}

export function detachBoard(
  binding: BoardBinding,
  store: IDBObjectStore,
  context: ContentWriteContext
) {
  check(binding, context);
  if (binding.closing || binding.publishing) throw new Error("原白板仍有交接任务");
  writeBinding(store, binding, undefined);
}

/** 读取本库当前已绑定共享房间的白板文档 ID 集合（纯本地 IndexedDB 读取，不启动协作运行时） */
export async function listBoardBindings(database: string): Promise<Set<string>> {
  const db = await openRoomStore();
  try {
    const keys = await read(
      db.transaction("publications").objectStore("publications").getAllKeys()
    );
    const bound = new Set<string>();
    for (const key of keys) {
      if (
        Array.isArray(key) &&
        key[0] === "board" &&
        key[1] === database &&
        typeof key[2] === "string"
      ) {
        bound.add(key[2]);
      }
    }
    return bound;
  } finally {
    db.close();
  }
}
