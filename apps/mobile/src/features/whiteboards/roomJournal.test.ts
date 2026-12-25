// @vitest-environment node
import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  bytesToBase64,
  createWhiteboardDocument,
  DocumentSyncSession,
  WhiteboardModel,
  type DocumentSyncState,
} from "@tau/collaboration";
import {
  WhiteboardDocumentClient,
  type PendingWhiteboardUpdate,
} from "@tau/collaboration/whiteboard-session";
import {
  boardTransport,
  stageBoardUpdate,
  drainRecoveredBatches,
  recoveryBatches,
} from "./roomJournal";

const gateway = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: gateway }));

// 连写会合成一个批次。原来在本机显示已书写，房间却始终拒绝带冒号的操作号。
it("移动白板按房间协议读取，连续输入使用服务端期限并能按原身份重试", async () => {
  const serverTime = Date.now() + 6 * 60_000;
  const documentId = crypto.randomUUID(),
    page = crypto.randomUUID();
  const identity = { documentId, baselineId: "base", epoch: 0 };
  const source = new WhiteboardModel(new Y.Doc({ gc: false }));
  source.submit([{ type: "create_page", id: page, title: "笔记" }], null);
  const doc = await createWhiteboardDocument(identity, Y.encodeStateAsUpdate(source.doc));
  const state = Y.encodeStateAsUpdate(doc);
  source.dispose();
  source.doc.destroy();
  doc.destroy();
  const protocol = {
    id: documentId,
    version: 3,
    ownerId: "owner",
    baselineId: "base",
    epoch: 0,
    sequence: 0,
    revision: createHash("sha256").update(state).digest("hex"),
  };
  gateway.mockImplementation(async (_cmd, { payload }) => {
    if (payload.documentVersion !== protocol.version) throw new Error("CLIENT_UPGRADE_REQUIRED");
    return { serverTime, data: { state: bytesToBase64(state), protocol } };
  });
  let saved: DocumentSyncState | null = null;
  const sync = await DocumentSyncSession.open(
    documentId,
    {
      load: async () => saved,
      save: async value => {
        saved = value;
      },
      receipt: async () => null,
    },
    boardTransport("https://server.invalid", documentId)
  );
  const confirmed = sync.snapshot().confirmed;
  const docForRead = new Y.Doc({ gc: false });
  Y.applyUpdate(docForRead, state);
  const drafts = new Map<string, PendingWhiteboardUpdate>();
  const receipt = { revision: 0, projectedRevision: 0 };
  const client = new WhiteboardDocumentClient(
    { databaseName: "room", contentId: 0 },
    {
      open: async () => ({
        ...receipt,
        identity: { ...identity, databaseName: "room", sourceId: "test" },
        leaseId: "view",
        state: confirmed.state,
        pageId: page,
      }),
      events: () => () => undefined,
      flush: async () => receipt,
      snapshot: async () => {
        throw new Error("意外的检查点读取");
      },
      async append(_lease, batch, update) {
        const id = await stageBoardUpdate(sync, batch, update);
        expect(await stageBoardUpdate(sync, batch, update)).toBe(id);
        return receipt;
      },
    },
    {
      list: async () => [...drafts.values()],
      async put(item) {
        drafts.set(item.batchId, item);
      },
      async remove(ids) {
        for (const id of ids) drafts.delete(id);
      },
    }
  );
  try {
    await client.ready;
    for (const title of ["一", "二", "三"])
      client.model.submit([{ type: "create_page", title }], null);
    await client.flush();
    expect(drafts.size).toBe(0);
    const pending = sync.snapshot().pending;
    expect(pending.length).toBeGreaterThan(0);
    for (const item of pending) {
      expect(item.request.expiresAt).toBeGreaterThan(serverTime);
      Y.applyUpdate(docForRead, item.update);
    }
    const merged = new WhiteboardModel(docForRead);
    try {
      expect(merged.read().pages.map(p => p.title)).toEqual(["笔记", "一", "二", "三"]);
    } finally {
      merged.dispose();
    }
  } finally {
    client.dispose();
    docForRead.destroy();
  }
});

// 同房间曾按当前队列整批删除，恢复之后迟到的抬笔也会被清掉。
it("清理恢复稿拒绝同代迟到、换代或内容变化的输入，删除中断后可按原回执续做", async () => {
  const original: PendingWhiteboardUpdate = {
    batchId: "first",
    scope: "epoch-1",
    databaseName: "db",
    documentId: "board",
    clientId: "view",
    sequence: 1,
    update: new Uint8Array([1]),
  };
  const receipt = await recoveryBatches([original]);
  let queue = [original];
  const outbox = {
    async list() {
      return [...queue];
    },
    async removeUnchanged(records: readonly PendingWhiteboardUpdate[]) {
      queue = queue.filter(row => !records.includes(row));
    },
  };
  const clear = () => drainRecoveredBatches(outbox, "db", "board", receipt, () => undefined);
  for (const item of [
    { ...original, batchId: "late" },
    { ...original, scope: "epoch-2" },
    { ...original, update: new Uint8Array([2]) },
  ]) {
    queue = item.batchId === original.batchId ? [item] : [original, item];
    const before = [...queue];
    await expect(clear()).rejects.toThrow();
    expect(queue).toEqual(before);
  }
  queue = [original];
  const remove = outbox.removeUnchanged;
  outbox.removeUnchanged = async records => {
    await remove(records);
    throw new Error("回执丢失");
  };
  await expect(clear()).rejects.toThrow();
  expect(queue).toEqual([]);
  await clear();
});

it("清理期间另一视图补交的批次保留，不能继续清空恢复日志", async () => {
  const first: PendingWhiteboardUpdate = {
    batchId: "saved",
    scope: "epoch",
    databaseName: "db",
    documentId: "board",
    clientId: "one",
    sequence: 1,
    update: new Uint8Array([1]),
  };
  const late = { ...first, batchId: "late", clientId: "two" };
  let queue = [first];
  const outbox = {
    async list() {
      return [...queue];
    },
    async removeUnchanged(records: readonly PendingWhiteboardUpdate[]) {
      queue = [...queue, late].filter(row => !records.includes(row));
    },
  };
  const saved = await recoveryBatches([first]);
  await expect(
    drainRecoveredBatches(outbox, "db", "board", saved, () => undefined)
  ).rejects.toThrow();
  expect(queue).toEqual([late]);
});
