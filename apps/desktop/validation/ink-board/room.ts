import { seedHistory, missing } from "./generation";
import { checkHead } from "./checkpoint";
import { join } from "node:path";
import { CollaborationStore } from "../../../collaboration-server/src/store";
import { loadConfig } from "../../../collaboration-server/src/config";
import {
  CollaborationError,
  WhiteboardModel,
  createWhiteboardDocument,
  DocumentSyncSession,
  type DocumentSyncTransport,
} from "@tau/collaboration";
import { WhiteboardRemoteJournal } from "../../src-electron/main/modules/whiteboard-documents/remote";
import type { WhiteboardDocumentSessions } from "../../src-electron/main/modules/whiteboard-documents/sessions";
import type { WhiteboardRemoteStatus } from "../../src/types/whiteboard-document";
import type { WhiteboardJournal } from "../../src-electron/main/modules/whiteboard-documents/journal";
import * as Y from "yjs";

// Only the transport is local. Publication, membership, admission and receipts belong to the room.
export type RoomIdentity = { id: string; actors: string[] };
export type RoomBoundary = "advanced" | "staged" | "submitted" | "committed" | "installed";
export type OnBoundary = (phase: RoomBoundary, side: number, operationId?: string) => void;

export async function room(
  directory: string,
  initial: Uint8Array,
  count: number,
  saved?: RoomIdentity,
  boundary?: OnBoundary
) {
  const server = new CollaborationStore(loadConfig({ dataDir: join(directory, "room") }));
  const actors =
    saved?.actors ?? ["甲", "乙", "丙"].slice(0, count).map(name => server.register(name).id);
  if (actors.length !== count) throw Error("房间成员与临时副本不匹配");
  const owner = actors[0];
  const id = saved?.id ?? server.create(owner, "whiteboard").id;
  const doc = saved
    ? server.loadDocument(id)
    : await createWhiteboardDocument({ documentId: id, epoch: 0, baselineId: "lab" }, initial);
  const state = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  if (!saved) {
    await server.publish(id, owner, state);
    for (const guest of actors.slice(1)) {
      const request = server.requestJoin(server.rotateCode(id, owner).code, guest);
      if (request.status === "pending") server.decide(request.id, owner, true);
    }
  }
  function revoked(side: number) {
    try {
      server.authorize(id, actors[side]);
      return false;
    } catch (error) {
      if (error instanceof CollaborationError && error.code === "FORBIDDEN") return true;
      throw error;
    }
  }
  function remove(side: number, target: number) {
    if (side !== 0 || !actors[target] || !target) throw Error("只有房主可以移除其他成员");
    server.removeMember(id, actors[side], actors[target]);
  }
  function connect(journal: WhiteboardJournal, side: number) {
    const actor = actors[side];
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
        boundary?.("staged", side, operation.operationId);
        const pending = server.submitOperation(id, actor, operation, update);
        boundary?.("submitted", side);
        const result = await pending;
        if (result?.state === "COMMITTED") boundary?.("committed", side, operation.operationId);
        server.authorize(id, actor);
        if (!result) throw Error("房间未确认本次提交");
        return result;
      },
      async receipt(key) {
        server.authorize(id, actor);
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
  // 只在明确发起演练时添加可回收的位置历史，代次与基线由已有服务决定。
  async function rollover() {
    const doc = server.loadDocument(id);
    const base = server.loadDocument(id);
    const model = new WhiteboardModel(doc);
    try {
      const vector = Y.encodeStateVector(doc);
      seedHistory(model);
      await server.appendUpdate(
        id,
        owner,
        Y.encodeStateAsUpdate(doc, vector),
        base,
        server.protocols.state(id)
      );
    } finally {
      model.dispose();
      doc.destroy();
      base.destroy();
    }
    if (!(await server.reclaimWhiteboard(id, () => true))) throw Error("房间暂不能换代");
    return server.protocols.state(id).epoch;
  }
  return { id, actors, state, connect, rollover, revoked, remove, close: () => server.close() };
}

export async function reconcileRoom(
  remote: DocumentSyncSession,
  sessions: WhiteboardDocumentSessions,
  key: string,
  owner: number
): Promise<WhiteboardRemoteStatus> {
  const rebind = await checkHead(remote, sessions.snapshot(key, owner).state);
  if (rebind) return rebind;
  await remote.flush();
  const { confirmed, blocked, rejected } = remote.snapshot();
  if (blocked || rejected.length) return { requiresRebind: true, reason: "rejected", pending: 0 };
  const local = sessions.snapshot(key, owner);
  // Renderer batch ids (including merged:...) are local. The room assigns its own operation id.
  const update = missing(confirmed.state, local.state);
  if (update) {
    await remote.stage(update);
    await remote.flush();
  }
  const next = remote.snapshot();
  if (next.blocked || next.rejected.length)
    return { requiresRebind: true, reason: "rejected", pending: next.pending.length };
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
