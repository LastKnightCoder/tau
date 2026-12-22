import * as Y from "yjs";
import {
  WhiteboardModel,
  CollaborationError,
  readDocumentIdentity,
  type DocumentSyncSession,
  type DocumentProtocol,
} from "@tau/collaboration";
import {
  readPredecessor,
  recoverOfflineBoard,
} from "../../src-electron/main/modules/whiteboard-documents/shared-checkpoint";
import type { WhiteboardDocumentSessions } from "../../src-electron/main/modules/whiteboard-documents/sessions";
import type { WhiteboardRemoteStatus } from "../../src/types/whiteboard-document";

function identity(state: Uint8Array) {
  const doc = new Y.Doc({ gc: false });
  try {
    Y.applyUpdate(doc, state);
    return readDocumentIdentity(doc);
  } finally {
    doc.destroy();
  }
}

export async function checkHead(
  remote: DocumentSyncSession,
  state: Uint8Array
): Promise<WhiteboardRemoteStatus | undefined> {
  try {
    await remote.synchronize();
  } catch (error) {
    if (
      error instanceof CollaborationError &&
      ["BASELINE_CONFLICT", "CLIENT_UPGRADE_REQUIRED", "FORBIDDEN", "DOCUMENT_CLOSED"].includes(
        error.code
      )
    ) {
      return {
        requiresRebind: true,
        reason: "rejected",
        pending: remote.snapshot().pending.length,
      };
    }
    throw error;
  }
  const { confirmed, pending, blocked, rejected } = remote.snapshot();
  const head = confirmed.protocol,
    local = identity(state);
  if (
    head.id !== local.documentId ||
    head.version !== local.version ||
    local.epoch > head.epoch ||
    (local.epoch === head.epoch && head.baselineId !== local.baselineId)
  )
    return { requiresRebind: true, reason: "rejected", pending: pending.length };
  if (head.epoch > local.epoch) {
    readPredecessor(state, head);
    return { requiresRebind: true, reason: "epoch", pending: pending.length };
  }
  if (!blocked && !rejected.length) return;
  if (!rejected.length || rejected.some(r => r.baseline.protocol.epoch >= head.epoch))
    return { requiresRebind: true, reason: "rejected", pending: pending.length };
  // 安装事务已提交但回执中断。只有本机文档与新房间同代时才可清理旧分支。
  await remote.acknowledgeWhiteboardCheckpoint(head);
}

function sameHead(a: DocumentProtocol, b: DocumentProtocol) {
  return a.id === b.id && a.epoch === b.epoch && a.baselineId === b.baselineId;
}

export async function installCheckpoint(
  remote: DocumentSyncSession,
  sessions: WhiteboardDocumentSessions,
  key: string,
  owner: number
) {
  const request = crypto.randomUUID();
  sessions.seal(key, owner, request, true);
  let committed = false;
  try {
    await sessions.flush(key, owner);
    const saved = sessions.snapshot(key, owner);
    await remote.synchronize();
    const snapshot = remote.snapshot();
    const source = readPredecessor(saved.state, snapshot.confirmed.protocol);
    if (snapshot.pending.length) throw Error("仍有待确认操作，未切换白板");
    const { copy, keepOriginal } = await recoverOfflineBoard(saved.state, snapshot, source);
    if (keepOriginal) throw Error("离线输入未能完整重建，原白板已保留");
    const next = new WhiteboardModel(new Y.Doc({ gc: false }));
    try {
      await remote.synchronize();
      const latest = remote.snapshot().confirmed;
      if (!sameHead(latest.protocol, snapshot.confirmed.protocol))
        throw Error("恢复期间再次换代，请重试");
      Y.applyUpdate(next.doc, latest.state);
      const restored = sessions.installSharedCheckpoint(key, owner, saved, next, copy, false);
      committed = true;
      sessions.detach(key, owner);
      // 合并回执可在新租约重开后补齐，不能再恢复旧租约写入。
      await remote.acknowledgeWhiteboardCheckpoint(latest.protocol).catch(() => undefined);
      return restored;
    } finally {
      copy?.dispose();
      copy?.doc.destroy();
      next.dispose();
      next.doc.destroy();
    }
  } finally {
    if (!committed) sessions.seal(key, owner, request, false);
  }
}
