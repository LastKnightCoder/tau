import * as Y from "yjs";
import {
  WhiteboardModel,
  WHITEBOARD_DOCUMENT_VERSION,
  readDocumentIdentity,
  type DocumentSyncState,
} from "@tau/collaboration";
import { whiteboardDraftScope } from "@tau/collaboration/whiteboard-session";
import {
  assertContentWriteContext,
  captureContentWriteContext,
} from "../../services/content-write-context";
import { collaborationManager as manager } from "../collaboration/core/manager";
import { roomReader } from "./roomAssets";
import { bindingForRoom, detachBoard } from "./roomBinding";
import {
  boardTransport,
  coveredBatches,
  drainRecoveredBatches,
  hash,
  recoveryBatches,
  openRoomJournal,
  openRoomStore,
  read,
  whiteboardLibraryKey,
  whiteboardRoomKey,
  type RoomRecord,
  type RecoveryReceipt,
} from "./roomJournal";
import {
  boardOutbox,
  installRecoveredCopy,
  prepareBoardCopy,
  verifyPersonalBoard,
  verifyRecoveredCopy,
} from "./session";

type Copy = { payload: Awaited<ReturnType<typeof prepareBoardCopy>>; missing: number };
type Checkpoint = { id: string; missing: number };
type Job = Copy | Checkpoint;

function decodeKey(key: IDBValidKey) {
  if (typeof key !== "string") return;
  try {
    const pair = JSON.parse(key);
    if (Array.isArray(pair) && pair.length === 2 && pair.every(s => typeof s === "string"))
      return pair as [string, string];
  } catch {
    /* 非白板记录 */
  }
}

async function recoveryContext() {
  const context = await captureContentWriteContext();
  await manager.whenReady();
  const { serverUrl, deviceId } = manager;
  if (!deviceId || manager.stopped) throw new Error("协作身份不可用");
  const databaseName = whiteboardRoomKey(context, serverUrl, deviceId);
  const check = () => {
    assertContentWriteContext(context);
    if (manager.stopped || manager.serverUrl !== serverUrl || manager.deviceId !== deviceId)
      throw new Error("白板协作身份已变化");
  };
  return {
    context,
    serverUrl,
    deviceId,
    databaseName,
    library: whiteboardLibraryKey(context),
    check,
  };
}

const LOST_ROOM = /^(?:Error: )?COLLAB_(?:FORBIDDEN|DOCUMENT_CLOSED|NOT_FOUND):/;

async function assertLost(serverUrl: string, roomId: string, check: () => void) {
  check();
  if ((await manager.listRooms()).has(roomId)) throw new Error("房间仍可使用，请从协作入口打开");
  check();
  // 目录缺项、断网和身份过期均不能作为撤权凭证。
  try {
    await boardTransport(serverUrl, roomId).peek();
  } catch (error) {
    if (LOST_ROOM.test(String(error))) {
      check();
      return;
    }
    throw error;
  }
  throw new Error("未确认共享已结束");
}

type Journal = Awaited<ReturnType<typeof openRoomJournal>>;
type RecoveryContext = Awaited<ReturnType<typeof recoveryContext>>;

function resultFor(receipt: RecoveryReceipt) {
  const missing = receipt.copies.reduce((n, copy) => n + copy.missing, 0);
  return { id: receipt.copies.at(-1)?.id, missing, receiptId: missing ? receipt.id : undefined };
}

async function verifyCopies({ context, check }: RecoveryContext, receipt: RecoveryReceipt) {
  if (!receipt.copies.length) throw new Error("白板恢复回执不完整");
  for (const copy of receipt.copies) {
    check();
    await verifyRecoveredCopy(context, copy.id);
  }
  check();
}

export async function unavailableBoards() {
  const { context, serverUrl, deviceId, databaseName, library, check } = await recoveryContext();
  const rooms = await manager.listRooms();
  const db = await openRoomStore();
  const ids = new Set<string>();
  const linked = new Set<string>();
  try {
    const [keys, links] = await Promise.all(
      ["sessions", "publications"].map(name =>
        read(db.transaction(name).objectStore(name).getAllKeys())
      )
    );
    for (const key of links) {
      if (
        Array.isArray(key) &&
        key[0] === "room" &&
        key[1] === library &&
        key[2] === serverUrl &&
        key[3] === deviceId &&
        typeof key[4] === "string" &&
        !rooms.has(key[4])
      ) {
        const binding = await bindingForRoom(library, key[4]);
        if (binding && !binding.publishing && !binding.closing) {
          ids.add(key[4]);
          linked.add(key[4]);
        }
      }
    }
    for (const key of keys) {
      const pair = decodeKey(key);
      if (pair?.[0] === databaseName && !rooms.has(pair[1])) ids.add(pair[1]);
    }
    // 串行解码，不让多个大白板同时驻留，也不因一份损坏的检查点遮住其他稿件。
    const items: { id: string; title: string; receiptId?: string }[] = [];
    for (const id of ids) {
      check();
      const record: RoomRecord | undefined = await read(
        db
          .transaction("sessions")
          .objectStore("sessions")
          .get(JSON.stringify([databaseName, id]))
      );
      if (record?.generation && record.generation !== context.generation) continue;
      const state = record?.state;
      const drafts = await boardOutbox.list(databaseName, id);
      if (
        !linked.has(id) &&
        !record?.recovery &&
        !drafts.length &&
        !state?.pending.length &&
        !state?.rejected.some(b => b.operations.length || b.reason === "COLLAB_ASSETS_MISSING")
      )
        continue;
      const receipt = record?.recovery;
      const receiptId =
        !linked.has(id) && receipt && (await coveredBatches(receipt.batches, drafts))
          ? resultFor(receipt).receiptId
          : undefined;
      const model = state
        ? await WhiteboardModel.openCheckpoint(state.confirmed.state).catch(() => undefined)
        : undefined;
      try {
        items.push({ id, title: model?.title.toString() ?? "", receiptId });
      } finally {
        model?.dispose();
        model?.doc.destroy();
      }
    }
    check();
    return items;
  } finally {
    db.close();
  }
}

// 先保留固定的文档身份和候选，再写资料库。回执丢失时复用同一份字节。
async function saveBranch(
  key: string[],
  context: Awaited<ReturnType<typeof captureContentWriteContext>>,
  create: () => Promise<Copy>,
  check: () => void
) {
  const db = await openRoomStore();
  try {
    const write = (job: Job, fresh: boolean) =>
      new Promise<void>((resolve, reject) => {
        const tx = db.transaction("publications", "readwrite", { durability: "strict" });
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error("恢复任务已变化"));
        const store = tx.objectStore("publications");
        if (fresh) store.add(job, key);
        else store.put(job, key);
      });
    let job: Job | undefined = await read(
      db.transaction("publications").objectStore("publications").get(key)
    );
    if (!job) {
      job = await create();
      check();
      await write(job, true);
    }
    if ("id" in job) {
      await verifyRecoveredCopy(context, job.id);
      return job;
    }
    check();
    await installRecoveredCopy(context, job.payload);
    check();
    const saved = { id: job.payload.documentId, missing: job.missing };
    await write(saved, false);
    return saved;
  } finally {
    db.close();
  }
}

// 两个 IndexedDB 库不能共用事务。先排空回执中的批次，最后原子清理日志与精确匹配的任务。
// 后一步失败时，原回执仍可重试。迟到的输入要求重新恢复，不能沿用上次的删除确认。
async function finishRecovery(
  owner: RecoveryContext,
  roomId: string,
  journal: Journal,
  state: DocumentSyncState,
  receipt: RecoveryReceipt
) {
  const { databaseName, context, check } = owner;
  await drainRecoveredBatches(boardOutbox, databaseName, roomId, receipt.batches, check);
  await journal.saveRecovery(
    { ...state, blocked: false, pending: [], rejected: [] },
    undefined,
    store => {
      for (const { id, scope, digest } of receipt.copies) {
        const key = ["detached", context.generation, scope, digest];
        const job = store.get(key);
        job.onsuccess = () => {
          if (job.result?.id !== id) store.transaction.abort();
          else store.delete(key);
        };
      }
    }
  );
}

export async function recoverUnavailableBoard(roomId: string) {
  const owner = await recoveryContext();
  const { context, serverUrl, databaseName, check } = owner;
  const link = await bindingForRoom(owner.library, roomId);
  if (link?.publishing || link?.closing) throw new Error("请先完成原白板交接");
  if (link) await verifyPersonalBoard(context, link);
  await assertLost(serverUrl, roomId, check);
  const key = JSON.stringify([databaseName, roomId]);
  const journal = await openRoomJournal(key, context.generation);
  try {
    const state = await journal.load();
    const drafts = await boardOutbox.list(databaseName, roomId);
    check();
    if (!state) {
      if (!link || drafts.length) throw new Error("离线稿缺少匹配的基线，保留草稿");
      await journal.saveRecovery(null, undefined, store => detachBoard(link, store, context));
      return { id: link.identity.documentId, missing: 0, receiptId: undefined };
    }
    const saved = journal.recovery;
    if (!link && saved && (await coveredBatches(saved.batches, drafts))) {
      await verifyCopies(owner, saved);
      const result = resultFor(saved);
      if (!result.missing) await finishRecovery(owner, roomId, journal, state, saved);
      return result;
    }
    const copies: RecoveryReceipt["copies"] = [];
    const remaining = new Set(drafts.map(r => r.batchId));
    const branches = [
      ...state.rejected,
      { baseline: state.confirmed, operations: state.pending, reason: "" },
    ];
    for (const { baseline, operations, reason } of branches) {
      const { id, version, epoch, baselineId } = baseline.protocol;
      if (id !== roomId || version !== WHITEBOARD_DOCUMENT_VERSION)
        throw new Error("房间日志与当前身份不符");
      const scope = whiteboardDraftScope({
        databaseName,
        documentId: roomId,
        sourceId: serverUrl,
        epoch,
        baselineId,
      });
      const matching = drafts.filter(row => row.scope === scope);
      // 旧版缺件记录可能只有基线，没有待确认操作。先重验副本，不能凭旧标记允许删除。
      if (
        !operations.length &&
        !matching.some(row => remaining.has(row.batchId)) &&
        !(link && baseline === state.confirmed) &&
        reason !== "COLLAB_ASSETS_MISSING"
      )
        continue;
      if (matching.some(row => row.ink)) throw new Error("原笔未登记，保留离线修改");
      const bytes = Y.mergeUpdates([
        baseline.state,
        ...operations.map(op => op.update),
        ...matching.map(row => row.update),
      ]);
      const model = await WhiteboardModel.openCheckpoint(bytes);
      try {
        const identity = readDocumentIdentity(model.doc);
        if (
          identity.documentId !== id ||
          identity.epoch !== epoch ||
          identity.baselineId !== baselineId
        )
          throw new Error("离线稿身份不一致");
      } finally {
        model.dispose();
        model.doc.destroy();
      }
      const digest = await hash(bytes);
      const result = await saveBranch(
        ["detached", context.generation, scope, digest],
        context,
        async () => {
          const missing = new Set<string>();
          const payload = await prepareBoardCopy(
            context,
            bytes,
            roomId,
            roomReader({ serverUrl, documentId: roomId }, check, true),
            missing
          );
          check();
          return { payload, missing: missing.size };
        },
        check
      );
      copies.push({ ...result, scope, digest });
      for (const row of matching) remaining.delete(row.batchId);
    }
    if (remaining.size || !copies.length) throw new Error("离线稿缺少匹配的基线，保留草稿");
    const receipt = { id: crypto.randomUUID(), batches: await recoveryBatches(drafts), copies };
    const result = resultFor(receipt);
    await assertLost(serverUrl, roomId, check);
    if (link) await verifyPersonalBoard(context, link);
    const rejected = [...state.rejected];
    if (state.pending.length || !state.blocked) {
      rejected.push({
        baseline: state.confirmed,
        operations: state.pending,
        state: Y.mergeUpdates([state.confirmed.state, ...state.pending.map(op => op.update)]),
        reason: result.missing ? "COLLAB_ASSETS_MISSING" : "COLLAB_RECOVERED",
      });
    }
    check();
    const retained = { ...state, pending: [], rejected, blocked: true };
    await journal.saveRecovery(retained, receipt, store => {
      if (link) detachBoard(link, store, context);
    });
    if (!result.missing) await finishRecovery(owner, roomId, journal, retained, receipt);
    return result;
  } finally {
    journal.close();
  }
}

export async function discardUnavailableBoard(roomId: string, receiptId: string) {
  const owner = await recoveryContext();
  const { context, databaseName, serverUrl, check } = owner;
  if (await bindingForRoom(owner.library, roomId)) throw new Error("原白板尚未解绑");
  await assertLost(serverUrl, roomId, check);
  const journal = await openRoomJournal(JSON.stringify([databaseName, roomId]), context.generation);
  try {
    const state = await journal.load();
    const receipt = journal.recovery;
    if (!state || !receipt || receipt.id !== receiptId || !resultFor(receipt).missing)
      throw new Error("恢复副本已变化，已保留离线草稿");
    await verifyCopies(owner, receipt);
    await finishRecovery(owner, roomId, journal, state, receipt);
  } finally {
    journal.close();
  }
}
