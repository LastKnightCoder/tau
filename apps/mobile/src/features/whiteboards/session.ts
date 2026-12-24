import { invoke } from "@tauri-apps/api/core";
import { base64ToBytes, WhiteboardModel } from "@tau/collaboration";
import { readResourceAliases } from "@tau/collaboration/replication";
import { IndexedWhiteboardOutbox } from "@tau/collaboration/whiteboard-outbox";
import {
  WhiteboardDocumentClient,
  type WhiteboardLocalBackend,
  type WhiteboardDocumentEvent,
  type WhiteboardDocumentOpen,
} from "@tau/collaboration/whiteboard-session";
import { type Version, type StoredBoard, projection, candidate } from "./checkpoint";

import * as Y from "yjs";
import {
  assertContentWriteContext,
  captureContentWriteContext,
  type ContentWriteContext,
} from "../../services/content-write-context";
import {
  registerContentWriter,
  registerReplicaReader,
  serializeContentWrite,
} from "../../services/contentWriteCoordinator";
import { readResourceBytes, resolveLibraryResource } from "../../services/tauri";
import type { BoardTarget } from "./target";

export interface BoardEntry {
  boardId: number;
  documentId: string | null;
  title: string;
  updated: number;
  pages: number;
}

const outbox = new IndexedWhiteboardOutbox();
const events = new Set<(event: WhiteboardDocumentEvent) => void>();

async function request<T>(
  context: ContentWriteContext,
  command: string,
  args: Record<string, unknown> = {}
) {
  assertContentWriteContext(context);
  const result = await invoke<T>(command, { ...args, context });
  assertContentWriteContext(context);
  return result;
}

export async function listWhiteboards() {
  return request<BoardEntry[]>(await captureContentWriteContext(), "whiteboard_list");
}

export async function createWhiteboard(title: string, page: string) {
  const context = await captureContentWriteContext();
  const model = new WhiteboardModel(new Y.Doc({ gc: false }));
  const id = crypto.randomUUID();
  try {
    model.submit(
      [
        { type: "edit_title", edit: { offset: 0, remove: 0, text: title } },
        { type: "create_page", title: page },
      ],
      null
    );
    await request<Version>(context, "whiteboard_save", { payload: projection(model, id) });
    return id;
  } finally {
    model.dispose();
    model.doc.destroy();
  }
}

function unpack(context: ContentWriteContext, row: StoredBoard): WhiteboardDocumentOpen {
  const { sourceId, baselineId, epoch, documentId, revision } = row.version;
  const identity = { sourceId, baselineId, epoch, documentId };
  return {
    identity: { ...identity, databaseName: context.database },
    pageId: row.pageId,
    state: base64ToBytes(row.state),
    revision,
    projectedRevision: revision,
    coalesceUpdates: true,
    leaseId: crypto.randomUUID(),
  };
}

function aliases(row: StoredBoard) {
  return readResourceAliases([{ kind: "text", value: row.resources }]);
}

export async function openWhiteboard(target: BoardTarget) {
  const context = await captureContentWriteContext();
  const read = (target: BoardTarget) =>
    request<StoredBoard>(context, "whiteboard_open", { target });
  let base = await read(target);
  const { documentId, epoch, sourceId, baselineId } = base.version;
  const key = "whiteboard:" + documentId;
  const initial = unpack(context, base);
  let resources = aliases(base);
  const latest = async () => {
    const row = await read({ kind: "document", id: documentId });
    const v = row.version;
    if (
      v.documentId !== documentId ||
      v.epoch !== epoch ||
      v.sourceId !== sourceId ||
      v.baselineId !== baselineId
    )
      throw new Error("白板来源或代次已变化，请重新打开");
    return row;
  };
  let receive: ((event: WhiteboardDocumentEvent) => void) | undefined;
  const adopt = (row: StoredBoard) => {
    if (
      row.version.hash === base.version.hash &&
      row.version.revision === base.version.revision &&
      row.resources === base.resources
    )
      return;
    resources = aliases(row);
    const { identity, state, revision } = unpack(context, row);
    base = row;
    receive?.({ ...identity, revision, projectedRevision: revision, update: state });
  };
  const receipt = () => ({
    revision: base.version.revision,
    projectedRevision: base.version.revision,
  });
  const backend: WhiteboardLocalBackend = {
    open: async () => initial,
    append: async (_lease, _batch, update, originals) =>
      serializeContentWrite(context, key, async () => {
        if (originals?.length) throw new Error("存在尚未登记的原件，草稿已保留");
        for (let attempt = 0; ; attempt++) {
          const payload = await candidate(base, update);
          let version: Version;
          try {
            version = await request<Version>(context, "whiteboard_save", { payload });
          } catch (error) {
            if (attempt !== 0 || !String(error).includes("WHITEBOARD_CHANGED")) throw error;
            // 复制刚安装了更新。接收新基线后只重放本次增量，二次冲突保留草稿。
            adopt(await latest());
            continue;
          }
          base = { ...base, version, state: payload.state };
          for (const listener of events)
            if (listener !== receive) listener({ ...initial.identity, ...receipt(), update });
          return receipt();
        }
      }),
    async snapshot() {
      return unpack(context, await latest());
    },
    async flush() {
      return receipt();
    },
    events(listener) {
      receive = listener;
      events.add(listener);
      return () => events.delete(listener);
    },
  };
  const client = new WhiteboardDocumentClient(
    { databaseName: context.database, contentId: base.contentId },
    backend,
    outbox
  );
  try {
    await client.ready;
  } catch (error) {
    client.dispose();
    throw error;
  }
  let disposed = false;
  const refresh = () =>
    serializeContentWrite(context, key, async () => {
      if (disposed) return;
      const row = await latest();
      if (!disposed) adopt(row);
    });
  const stopReading = registerReplicaReader(context, () => {
    void refresh().catch(() => {
      if (!disposed)
        receive?.({ ...initial.identity, ...receipt(), error: "白板已变化，请重新打开" });
    });
  });
  const stopWriting = registerContentWriter(context.database, key, {
    clean: () => client.getSnapshot().phase === "saved",
    flush: () =>
      client.flush().then(
        () => true,
        () => false
      ),
  });
  const resolve = async (ref: string) => {
    const alias = Object.hasOwn(resources, ref) ? resources[ref] : undefined;
    const reference = alias?.reference ?? ref;
    if (!reference.startsWith("tau-resource:")) throw new Error("白板原件未到齐");
    const path = await resolveLibraryResource(reference, { context, sourceId });
    assertContentWriteContext(context);
    return { path, alias };
  };
  return {
    client,
    identity: initial.identity,
    pageId: initial.pageId,
    refresh,
    resolve: async (ref: string) => (await resolve(ref)).path,
    async readResource(ref: string) {
      const { path, alias } = await resolve(ref);
      const bytes = base64ToBytes(await readResourceBytes(path));
      assertContentWriteContext(context);
      return {
        name: alias?.name ?? path.split("/").pop() ?? "",
        mime: alias?.mime ?? "application/octet-stream",
        size: bytes.byteLength,
        async read(offset: number, length: number) {
          return bytes.subarray(offset, offset + length);
        },
      };
    },
    async close() {
      if (disposed) return;
      disposed = true;
      stopReading();
      try {
        await client.release();
      } catch (error) {
        // 视图已卸载时只在所有待写增量都已持久化后释放内存。
        await client.preservePending();
        client.dispose();
        throw error;
      } finally {
        stopWriting();
      }
    },
  };
}
export type MobileBoardSession = Awaited<ReturnType<typeof openWhiteboard>>;
