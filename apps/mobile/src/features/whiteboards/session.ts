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
import { mergeWhiteboardProjection, reconcileWhiteboardProjection } from "@tau/editor-collab";
import {
  activateBinding,
  bindingForBoard,
  bindingForRoom,
  finishBoardReturn,
  hash,
  type BoardBinding,
  type BoardReturn,
} from "./roomBinding";
import { whiteboardDraftScope } from "@tau/collaboration/whiteboard-session";
import type { BoardTarget } from "./target";

type BoardSource = {
  id: number;
  createdAt: number;
  documentId: string | null;
  contentId: number | null;
  projectItemType: string | null;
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
async function localizeRoom(
  context: ContentWriteContext,
  state: Uint8Array,
  source: string,
  resolve: (ref: string) => Promise<string>,
  existing?: Record<string, string>
) {
  const original = await WhiteboardModel.openCheckpoint(state);
  const bundle = (() => {
    try {
      const snapshot = original.read();
      if (
        existing &&
        (snapshot.recovery.length || snapshot.pages.some(page => page.recovery.length))
      )
        throw new Error("请先处理白板恢复区，已保留房间与草稿");
      return exportWhiteboardTransfer(original, source);
    } finally {
      original.dispose();
      original.doc.destroy();
    }
  })();
  const additions: Record<string, ResourceAlias> = {},
    mapping: Record<string, string> = {};
  const inverse = new Map(Object.entries(existing ?? {}).map(([local, remote]) => [remote, local]));
  for (const ref of bundle.resources) {
    const local = inverse.get(ref);
    if (local) {
      mapping[ref] = local;
      continue;
    }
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
  return { target: mapTransferResources(bundle, mapping), additions };
}

export async function keepBoardCopy(
  context: ContentWriteContext,
  state: Uint8Array,
  source: string,
  resolve: (ref: string) => Promise<string>
) {
  const { target, additions } = await localizeRoom(context, state, source, resolve);
  const doc = await createWhiteboardBaseline(target);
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

function personalIdentity(context: ContentWriteContext, row: StoredBoard) {
  const { sourceId, baselineId, epoch, documentId } = row.version;
  return { sourceId, baselineId, epoch, documentId, databaseName: context.database };
}

function unpack(context: ContentWriteContext, row: StoredBoard): WhiteboardDocumentOpen {
  const { revision } = row.version;
  return {
    identity: personalIdentity(context, row),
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

async function readPersonal(context: ContentWriteContext, target: BoardTarget) {
  return request<StoredBoard>(context, "whiteboard_open", { target });
}

async function returnPayload(
  context: ContentWriteContext,
  binding: BoardBinding,
  result: BoardReturn,
  current?: StoredBoard
) {
  const id = binding.identity.documentId;
  const row = current ?? (await readPersonal(context, { kind: "document", id }));
  if (
    whiteboardDraftScope(personalIdentity(context, row)) !==
      whiteboardDraftScope(binding.identity) ||
    binding.sourceHash !== (await hash(binding.original))
  )
    throw new Error("白板资料库或原稿已变化，共享结果已保留");
  if (result.recoveryId) {
    if (!row.standalone || result.recoveryId === id) throw new Error("独立白板页的恢复目标无效");
    const model = await WhiteboardModel.openCheckpoint(result.candidate);
    try {
      if (model.doc.share.has("meta")) throw new Error("恢复白板不能带有共享身份");
      return { ...projection(model, result.recoveryId), additions: result.additions };
    } finally {
      model.dispose();
      model.doc.destroy();
    }
  }
  const state = await mergeWhiteboardProjection(
    binding.original,
    base64ToBytes(row.state),
    result.candidate
  );
  return candidate(row, state, new Map(Object.entries(result.additions)));
}

function installReturn(context: ContentWriteContext, binding: BoardBinding) {
  return (result: BoardReturn) =>
    serializeContentWrite(context, "whiteboard:" + binding.identity.documentId, async () => {
      const payload = await returnPayload(context, binding, result);
      if (payload.previous?.hash !== (await hash(base64ToBytes(payload.state))))
        await request<Version>(context, "whiteboard_save", { payload });
    });
}

async function fitsStandalonePage(
  binding: BoardBinding,
  target: ReturnType<typeof exportWhiteboardTransfer>
) {
  const original = await WhiteboardModel.openCheckpoint(binding.original);
  try {
    const scope = new Set(binding.pageIds);
    const pages = original.readPageHeaders().filter(page => scope.has(page.id));
    return (
      original.title.toString() === target.title &&
      pages.length === target.pages.length &&
      pages.every(
        (page, i) => page.id === target.pages[i].id && page.title === target.pages[i].title
      )
    );
  } finally {
    original.dispose();
    original.doc.destroy();
  }
}

export async function closeBoundRoom(
  context: ContentWriteContext,
  binding: BoardBinding,
  state: Uint8Array,
  revision: string,
  resolve: (ref: string) => Promise<string>,
  check: () => void
) {
  const { target, additions } = await localizeRoom(
    context,
    state,
    binding.roomId,
    resolve,
    binding.mapping
  );
  const source = await readPersonal(context, { kind: "document", id: binding.identity.documentId });
  let recoveryId: string | undefined;
  let candidate: Uint8Array;
  if (source.standalone && !(await fitsStandalonePage(binding, target))) {
    // 其他成员可能已改动页结构。保留原引用，完整结果以同一编号重试落库。
    recoveryId = crypto.randomUUID();
    const local = aliases(source);
    for (const ref of target.resources) {
      if (!isLocalAssetReference(ref) || additions[ref]) continue;
      if (!local[ref]) throw new Error("独立白板页的原件映射已缺失");
      additions[ref] = local[ref];
    }
    const copy = await createWhiteboardBaseline(target);
    try {
      candidate = Y.encodeStateAsUpdate(copy);
    } finally {
      copy.destroy();
    }
  } else {
    candidate = await reconcileWhiteboardProjection(binding.original, target, binding.pageIds);
  }
  const result = { revision, candidate, hash: await hash(candidate), additions, recoveryId };
  await returnPayload(context, binding, result, source);
  assertContentWriteContext(context);
  check();
  await finishBoardReturn(binding, installReturn(context, binding), result);
  return recoveryId ?? binding.identity.documentId;
}

export async function openWhiteboard(target: BoardTarget): Promise<MobileBoardSession> {
  const context = await captureContentWriteContext();
  const row = target.kind === "room" ? undefined : await readPersonal(context, target);
  const link = row
    ? await bindingForBoard(personalIdentity(context, row))
    : target.kind === "room"
      ? await bindingForRoom(context.database, target.id)
      : undefined;
  const source =
    link && !row
      ? await readPersonal(context, { kind: "document", id: link.identity.documentId })
      : row;
  if (
    link &&
    (!source ||
      whiteboardDraftScope(personalIdentity(context, source)) !==
        whiteboardDraftScope(link.identity))
  )
    throw new Error("原白板来源或代次已变化，已保留共享材料");
  assertContentWriteContext(context);
  if (link?.closing) {
    if (!link.closing.closed) {
      await activateBinding(link);
      await returnPayload(context, link, link.closing);
      assertContentWriteContext(context);
    }
    await finishBoardReturn(link, installReturn(context, link));
    const restored = await readPersonal(context, {
      kind: "document",
      id: link.closing.recoveryId ?? link.identity.documentId,
    });
    return openPersonalWhiteboard(context, restored);
  }
  if (link || target.kind === "room") {
    const { openBoardRoom } = await import("./roomSession");
    const active = link ? await activateBinding(link) : undefined;
    const id = active?.roomId ?? (target.kind === "room" ? target.id : undefined);
    if (!id) throw new Error("共享白板不可用");
    return openBoardRoom(id, context, active, source);
  }
  if (!row) throw new Error("未找到原白板");
  return openPersonalWhiteboard(context, row);
}
async function openPersonalWhiteboard(context: ContentWriteContext, base: StoredBoard) {
  const read = (target: BoardTarget) => readPersonal(context, target);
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
