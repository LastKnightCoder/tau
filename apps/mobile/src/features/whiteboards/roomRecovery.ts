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
import { bindingForRoom, detachBoard, hash } from "./roomBinding";
import {
  boardTransport,
  openRoomJournal,
  openRoomStore,
  read,
  type RoomRecord,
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
  const databaseName = JSON.stringify(["room", context.database, serverUrl, deviceId]);
  const check = () => {
    assertContentWriteContext(context);
    if (manager.stopped || manager.serverUrl !== serverUrl || manager.deviceId !== deviceId)
      throw new Error("白板协作身份已变化");
  };
  return { context, serverUrl, deviceId, databaseName, check };
}

export async function unavailableBoards() {
  const { context, serverUrl, deviceId, databaseName, check } = await recoveryContext();
  const rooms = await manager.listRooms();
  const db = await openRoomStore();
  const ids = new Set<string>();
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
        key[1] === context.database &&
        key[2] === serverUrl &&
        key[3] === deviceId &&
        typeof key[4] === "string" &&
        !rooms.has(key[4])
      ) {
        const binding = await bindingForRoom(context.database, key[4]);
        if (binding && !binding.publishing && !binding.closing) ids.add(key[4]);
      }
    }
    for (const key of keys) {
      const pair = decodeKey(key);
      if (!pair || pair[0] !== databaseName || rooms.has(pair[1]) || ids.has(pair[1])) continue;
      const row: RoomRecord | undefined = await read(
        db.transaction("sessions").objectStore("sessions").get(key)
      );
      if (!row || (row.generation && row.generation !== context.generation)) continue;
      if (
        row.state.pending.length ||
        row.state.rejected.some(b => b.operations.length) ||
        (await boardOutbox.list(databaseName, pair[1])).length
      )
        ids.add(pair[1]);
    }
    check();
    // 串行解码，不让多个大白板同时驻留，也不因一份损坏的检查点遮住其他稿件。
    const items: { id: string; title: string }[] = [];
    for (const id of ids) {
      check();
      const record: RoomRecord | undefined = await read(
        db
          .transaction("sessions")
          .objectStore("sessions")
          .get(JSON.stringify([databaseName, id]))
      );
      if (record?.generation && record.generation !== context.generation) continue;
      const model = record
        ? await WhiteboardModel.openCheckpoint(record.state.confirmed.state).catch(() => undefined)
        : undefined;
      try {
        items.push({ id, title: model?.title.toString() ?? "" });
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

export async function recoverUnavailableBoard(roomId: string) {
  const { context, serverUrl, databaseName, check } = await recoveryContext();
  const link = await bindingForRoom(context.database, roomId);
  if (link?.publishing || link?.closing) throw new Error("请先完成原白板交接");
  if (link) await verifyPersonalBoard(context, link);
  const assertLost = async () => {
    check();
    if ((await manager.listRooms()).has(roomId)) throw new Error("房间仍可使用，请从协作入口打开");
    check();
    // 目录缺项、断网和身份过期均不能作为撤权凭证。
    try {
      await boardTransport(serverUrl, roomId).peek();
    } catch (error) {
      if (/^(?:Error: )?COLLAB_(?:FORBIDDEN|DOCUMENT_CLOSED):/.test(String(error))) {
        check();
        return;
      }
      throw error;
    }
    throw new Error("未确认共享已结束");
  };
  await assertLost();
  const key = JSON.stringify([databaseName, roomId]);
  const journal = await openRoomJournal(key, context.generation);
  const copies: Checkpoint[] = [];
  try {
    const state = await journal.load();
    const drafts = await boardOutbox.list(databaseName, roomId);
    const remaining = new Set(drafts.map(r => r.batchId));
    const branches: Pick<DocumentSyncState["rejected"][number], "baseline" | "operations">[] = state
      ? [...state.rejected, { baseline: state.confirmed, operations: state.pending }]
      : [];
    for (const { baseline, operations } of branches) {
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
      if (!operations.length && !matching.length && (!link || baseline !== state?.confirmed))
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
      const jobKey = ["detached", context.generation, scope, await hash(bytes)];
      const result = await saveBranch(
        jobKey,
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
      copies.push(result);
      for (const row of matching) remaining.delete(row.batchId);
    }
    if (remaining.size || (!link && !copies.length))
      throw new Error("离线稿缺少匹配的基线，保留草稿");
    await assertLost();
    if (link) {
      await verifyPersonalBoard(context, link);
      check();
      await detachBoard(link);
    }
    if (state) {
      check();
      if (copies.some(c => c.missing)) {
        // 缺件时保留离线分支。重新获得权限也不能把已经另存的修改自动发回房间。
        const rejected = [...state.rejected];
        if (state.pending.length || !state.blocked) {
          rejected.push({
            baseline: state.confirmed,
            operations: state.pending,
            state: Y.mergeUpdates([state.confirmed.state, ...state.pending.map(op => op.update)]),
            reason: "COLLAB_ASSETS_MISSING",
          });
        }
        await journal.save({ ...state, pending: [], rejected, blocked: true });
      } else {
        await journal.save({ ...state, blocked: false, pending: [], rejected: [] });
        if (drafts.length) await boardOutbox.remove(drafts.map(d => d.batchId));
      }
    }
    return {
      id: copies.at(-1)?.id ?? link?.identity.documentId,
      missing: copies.reduce((n, c) => n + c.missing, 0),
    };
  } finally {
    journal.close();
  }
}
