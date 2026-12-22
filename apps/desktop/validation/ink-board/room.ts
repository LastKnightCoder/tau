import { join } from "node:path";
import { CollaborationStore } from "../../../collaboration-server/src/store";
import { loadConfig } from "../../../collaboration-server/src/config";
import {
  createWhiteboardDocument,
  DocumentSyncSession,
  type DocumentSyncTransport,
} from "@tau/collaboration";
import { WhiteboardRemoteJournal } from "../../src-electron/main/modules/whiteboard-documents/remote";
import type { WhiteboardDocumentSessions } from "../../src-electron/main/modules/whiteboard-documents/sessions";
import type { WhiteboardRemoteStatus } from "../../src/types/whiteboard-document";
import {
  stateHash,
  type WhiteboardJournal,
} from "../../src-electron/main/modules/whiteboard-documents/journal";
import * as Y from "yjs";

// Only the transport is local. Publication, membership, admission and receipts belong to the room.
export async function room(directory: string, initial: Uint8Array) {
  const server = new CollaborationStore(loadConfig({ dataDir: join(directory, "room") }));
  const owner = server.register("甲"),
    guest = server.register("乙");
  const { id } = server.create(owner.id, "whiteboard");
  const doc = await createWhiteboardDocument(
    { documentId: id, epoch: 0, baselineId: "lab" },
    initial
  );
  const state = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  await server.publish(id, owner.id, state);
  const request = server.requestJoin(server.rotateCode(id, owner.id).code, guest.id);
  if (request.status === "pending") server.decide(request.id, owner.id, true);

  function connect(journal: WhiteboardJournal, side: number) {
    const actor = side === 0 ? owner.id : guest.id;
    const transport: DocumentSyncTransport = {
      async read() {
        server.authorize(id, actor);
        const latest = server.loadDocument(id);
        try {
          return {
            state: Y.encodeStateAsUpdate(latest),
            protocol: { ...server.protocols.state(id), sequence: server.operations.sequence(id) },
          };
        } finally {
          latest.destroy();
        }
      },
      async submit(operation, update) {
        const result = await server.submitOperation(id, actor, operation, update);
        if (!result) throw Error("房间未确认本次提交");
        return result;
      },
      async receipt(key) {
        return server.operations.get(id, key, actor);
      },
      async cancel(operation) {
        const result = await server.submitOperation(id, actor, operation, undefined, true);
        if (!result) throw Error("房间未确认撤销请求");
        return result;
      },
    };
    return DocumentSyncSession.open(id, new WhiteboardRemoteJournal(journal, id), transport);
  }
  return { id, state, connect, close: () => server.close() };
}

// A Yjs state vector alone misses deletion-only changes. Compare the merged state before appending.
function missing(current: Uint8Array, incoming: Uint8Array) {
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

export async function reconcileRoom(
  remote: DocumentSyncSession,
  sessions: WhiteboardDocumentSessions,
  key: string,
  owner: number
): Promise<WhiteboardRemoteStatus> {
  await remote.flush();
  await remote.synchronize();
  const { confirmed, blocked, rejected } = remote.snapshot();
  const local = sessions.snapshot(key, owner);
  if (blocked || rejected.length) throw Error("房间分支已保留，停止写入");
  const { id, epoch, baselineId } = confirmed.protocol;
  // The SQLite identity belongs to the library. The room baseline lives in the document.
  const doc = new Y.Doc({ gc: false });
  try {
    Y.applyUpdate(doc, local.state);
    const meta = doc.getMap("meta");
    if (
      meta.get("documentId") !== id ||
      meta.get("epoch") !== epoch ||
      meta.get("baselineId") !== baselineId
    )
      throw Error("房间基线已变化，停止写入");
  } finally {
    doc.destroy();
  }
  // Renderer batch ids (including merged:...) are local. The room assigns its own operation id.
  const update = missing(confirmed.state, local.state);
  if (update) {
    await remote.stage(update);
    await remote.flush();
  }
  const next = remote.snapshot();
  if (next.blocked || next.rejected.length) throw Error("房间未接受本次修改");
  const current = sessions.snapshot(key, owner);
  const delta = missing(current.state, next.confirmed.state);
  const { sequence, revision } = next.confirmed.protocol;
  if (delta) await sessions.append(key, owner, `remote:${sequence}:${revision}`, delta);
  const saved = await sessions.flush(key, owner);
  return {
    requiresRebind: false,
    pending: next.pending.length,
    localRevision: saved.revision,
    requiresSync: saved.revision !== local.revision,
  };
}
