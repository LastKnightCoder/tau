import type { ContentEntityKind, ContentEntityReference } from "@tau/db-schema/content-identities";
import { invoke } from "@tauri-apps/api/core";
import {
  base64ToBytes,
  isLocalAssetReference,
  LOCAL_ASSET_PREFIX,
  createWhiteboardBaseline,
  mapTransferResources,
  exportWhiteboardTransfer,
  isCollaborationResource,
  imageMimeFromBytes,
  WhiteboardModel,
} from "@tau/collaboration";
import { readResourceAliases, type ResourceAlias } from "@tau/collaboration/replication";
import { IndexedWhiteboardOutbox } from "@tau/collaboration/whiteboard-outbox";
import {
  WhiteboardDocumentClient,
  type WhiteboardLocalBackend,
  type PendingWhiteboardUpdate,
  type WhiteboardOutbox,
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
import {
  importMediaOriginal,
  readResourceBytes,
  resolveLibraryResource,
} from "../../services/tauri";
import type { BoardRoom } from "./roomSession";
import type { BoardTarget } from "./target";

type BoardSource = {
  id: number;
  createdAt: number;
  documentId: string | null;
  contentId: number | null;
};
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

// 完整候选与附件映射一起提交；失败时不留下只有部分页面的白板。
export async function keepBoardCopy(
  context: ContentWriteContext,
  state: Uint8Array,
  source: string,
  resolve: (ref: string) => Promise<string>
) {
  const original = await WhiteboardModel.openCheckpoint(state);
  const bundle = (() => {
    try {
      return exportWhiteboardTransfer(original, source);
    } finally {
      original.dispose();
      original.doc.destroy();
    }
  })();
  const additions: Record<string, ResourceAlias> = {},
    mapping: Record<string, string> = {};
  for (const ref of bundle.resources) {
    if (!isCollaborationResource(ref)) continue;
    const path = await resolve(ref);
    const name = path.split("/").pop() || "attachment";
    const bytes = base64ToBytes(await readResourceBytes(path));
    const mime = imageMimeFromBytes(bytes) ?? "application/octet-stream";
    assertContentWriteContext(context);
    const reference = await importMediaOriginal(new File([bytes], name, { type: mime }), context);
    const alias = LOCAL_ASSET_PREFIX + crypto.randomUUID();
    additions[alias] = { reference, name, mime };
    mapping[ref] = alias;
  }
  const doc = await createWhiteboardBaseline(mapTransferResources(bundle, mapping));
  const model = new WhiteboardModel(doc);
  const id = crypto.randomUUID();
  try {
    await request<Version>(context, "whiteboard_save", {
      payload: { ...projection(model, id), additions },
    });
    return id;
  } finally {
    model.dispose();
    doc.destroy();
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

export async function openWhiteboard(target: BoardTarget): Promise<MobileBoardSession> {
  if (target.kind === "room") {
    const { openBoardRoom } = await import("./roomSession");
    return openBoardRoom(target.id, await captureContentWriteContext());
  }
  return openPersonalWhiteboard(target);
}
async function openPersonalWhiteboard(target: BoardTarget) {
  const context = await captureContentWriteContext();
  const read = (target: BoardTarget) =>
    request<StoredBoard>(context, "whiteboard_open", { target });
  let base = await read(target);
  const { documentId, epoch, sourceId, baselineId } = base.version;
  const key = "whiteboard:" + documentId;
  const initial = unpack(context, base);
  let resources = aliases(base);
  type ResourceDraft = PendingWhiteboardUpdate & {
    image?: [string, ResourceAlias];
    assets?: [string, ResourceAlias][];
  };
  const staged = new Map<string, ResourceAlias>();

  // 原件已由资料库接管。把别名和引用它的增量一起写入现有草稿，崩溃后可原子重放。
  const drafts: WhiteboardOutbox = {
    async list(...args) {
      const records: ResourceDraft[] = await outbox.list(...args);
      for (const { image, assets } of records) {
        if (image) staged.set(...image);
        for (const asset of assets ?? []) staged.set(...asset);
      }
      return records;
    },
    put(record: ResourceDraft) {
      if (staged.size) record.assets = Array.from(staged);
      return outbox.put(record);
    },
    remove: ids => outbox.remove(ids),
  };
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
          const payload = await candidate(base, update, staged);
          let version: Version;
          try {
            version = await request<Version>(context, "whiteboard_save", { payload });
          } catch (error) {
            if (attempt !== 0 || !String(error).includes("WHITEBOARD_CHANGED")) throw error;
            // 复制刚安装了更新。接收新基线后只重放本次增量，二次冲突保留草稿。
            adopt(await latest());
            continue;
          }
          for (const [ref, value] of Object.entries(payload.additions)) {
            resources[ref] = value;
            staged.delete(ref);
          }
          base = {
            ...base,
            version,
            state: payload.state,
            resources: Object.keys(payload.additions).length
              ? JSON.stringify(resources)
              : base.resources,
          };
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
    drafts
  );
  try {
    await client.ready;
  } catch (error) {
    client.dispose();
    throw error;
  }
  let disposed = false;
  const missing = new Set<() => void>();
  const refresh = () =>
    serializeContentWrite(context, key, async () => {
      if (disposed) return;
      const row = await latest();
      if (!disposed) {
        adopt(row);
        for (const retry of missing) retry();
      }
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
    // 同库另一视图可能先收到文档增量，原件映射仍以受管事务中的版本为准。
    if (
      isLocalAssetReference(ref) &&
      !Object.hasOwn(resources, ref) &&
      !staged.has(ref) &&
      !disposed
    ) {
      const row = await latest();
      resources = aliases(row);
    }
    const alias = Object.hasOwn(resources, ref) ? resources[ref] : staged.get(ref);
    const reference = alias?.reference ?? ref;
    if (!reference.startsWith("tau-resource:")) throw new Error("白板原件未到齐");
    const path = await resolveLibraryResource(reference, { context, sourceId });
    assertContentWriteContext(context);
    return { path, alias };
  };
  const lookup = (query: object) =>
    request<BoardSource | null>(context, "whiteboard_source", { query });
  const source = (target: ContentEntityReference) => lookup({ by: "reference", target });
  async function referenceEntity(kind: ContentEntityKind, id: number) {
    const local = await lookup({ by: "local", kind, id });
    if (!local) throw new Error("原内容已不存在");
    const reference = await invoke<ContentEntityReference | null>(
      "prepare_content_entity_reference",
      {
        payload: {
          expectedDatabaseName: context.database,
          expectedGeneration: context.generation,
          expectedSourceId: sourceId,
          kind,
          id,
          createdAt: local.createdAt,
        },
      }
    );
    assertContentWriteContext(context);
    if (!reference) throw new Error("内容身份发生变化");
    return reference;
  }
  async function uploadResource({ name, mime, blob }: { name: string; mime: string; blob: Blob }) {
    if (disposed || client.isDisposed) throw new Error("白板已关闭");
    const type = mime || "application/octet-stream";
    const reference = await importMediaOriginal(new File([blob], name, { type }), context);
    if (disposed || client.isDisposed) throw new Error("白板已关闭");
    const ref = LOCAL_ASSET_PREFIX + crypto.randomUUID();
    staged.set(ref, { reference, name, mime: type });
    return ref;
  }
  return {
    client,
    identity: initial.identity,
    pageId: initial.pageId,
    standalone: base.standalone,
    referenceEntity,
    source,
    resolveEntity: async (ref: ContentEntityReference) => (await source(ref))?.id ?? null,
    uploadResource,
    async insertImage(file: File, mime: string, insert: (url: string) => void) {
      const ref = await uploadResource({ name: file.name, mime, blob: file });
      insert(ref);
    },
    refresh,
    retryOnRefresh(retry: () => void) {
      missing.add(retry);
      return () => {
        missing.delete(retry);
      };
    },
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
export type PersonalBoardSession = Awaited<ReturnType<typeof openPersonalWhiteboard>>;
export type MobileBoardSession = PersonalBoardSession & { room?: BoardRoom };
