import { stateHash } from "../../src-electron/main/modules/whiteboard-documents/journal";
import * as Y from "yjs";
import { WhiteboardModel, WHITEBOARD_LIMITS } from "@tau/collaboration";
import { rebuildWhiteboardCheckpoint } from "@tau/collaboration/whiteboard-checkpoint";
import type {
  WhiteboardDocumentRepository,
  StoredWhiteboardDocument,
} from "@tau/database-replication/main/whiteboard-repository";

// 演练用的过期位置不会成为当前页的有效顺序。短页键下固定数量可能达不到闲置回收阈值。
export function seedHistory(model: WhiteboardModel, minimum = WHITEBOARD_LIMITS.documentBytes / 2) {
  const prefix = crypto.randomUUID();
  let seq = 0;
  let size = Y.encodeStateAsUpdate(model.doc).length;
  while (size < minimum) {
    const batch = Array.from({ length: Math.max(128, Math.ceil((minimum - size) / 118)) }, () => ({
      id: "p",
      token: prefix + "-" + seq++ + "-" + "p".repeat(62),
    }));
    model.pageOrder.push(batch);
    size = Y.encodeStateAsUpdate(model.doc).length;
  }
}

export async function advanceLibrary(
  repo: WhiteboardDocumentRepository,
  previous: StoredWhiteboardDocument
) {
  const source = new WhiteboardModel(new Y.Doc({ gc: false }));
  const next = new WhiteboardModel(new Y.Doc({ gc: false }));
  try {
    Y.applyUpdate(source.doc, previous.state);
    if (source.doc.share.has("meta")) throw Error("共享板须通过房间换代");
    seedHistory(source, Math.ceil(previous.state.length * 1.4));
    const bytes = await rebuildWhiteboardCheckpoint(Y.encodeStateAsUpdate(source.doc));
    if (!bytes) throw Error("未能保真重建白板，停止换代");
    Y.applyUpdate(next.doc, bytes);
    const { documentId, hash, epoch, boardId } = previous;
    repo.installBaseline(
      next,
      { documentId, hash, epoch },
      { documentId, boardId, epoch: epoch + 1, pages: [] },
      previous.revision
    );
  } finally {
    source.dispose();
    source.doc.destroy();
    next.dispose();
    next.doc.destroy();
  }
}
// A Yjs state vector alone misses deletion-only changes. Compare the merged state before appending.
export function missing(current: Uint8Array, incoming: Uint8Array) {
  const doc = new Y.Doc({ gc: false });
  try {
    Y.applyUpdate(doc, current);
    const before = stateHash(Y.encodeStateAsUpdate(doc));
    const delta = Y.diffUpdate(incoming, Y.encodeStateVector(doc));
    Y.applyUpdate(doc, delta);
    return before === stateHash(Y.encodeStateAsUpdate(doc)) ? null : delta;
  } finally {
    doc.destroy();
  }
}
