import type { BoardElement } from "@tau/whiteboard";
import { writeWhiteboardFile } from "@tau/whiteboard/collaboration";
import type { ContentEntityKind, ContentEntityReference } from "@tau/db-schema/content-identities";
import { invoke } from "@tauri-apps/api/core";
import {
  base64ToBytes,
  bytesToBase64,
  collectWhiteboardDocumentResources,
  isLocalAssetReference,
  LOCAL_ASSET_PREFIX,
  createWhiteboardBaseline,
  mapTransferResources,
  exportWhiteboardTransfer,
  isCollaborationResource,
  WhiteboardModel,
} from "@tau/collaboration";
import {
  checkReplicaEnvelope,
  readResourceAliases,
  type ResourceAlias,
} from "@tau/collaboration/replication";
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
import { CheckpointEncoder } from "./checkpointEncoder";

import * as Y from "yjs";
import {
  assertContentWriteContext,
  captureContentWriteContext,
  type ContentWriteContext,
} from "../../services/content-write-context";
import {
  hasContentWriters,
  prepareContentWrite,
  refreshReplicaReaders,
  registerContentWriter,
  registerReplicaReader,
  serializeContentWrite,
} from "../../services/contentWriteCoordinator";
import {
  exportShareFile,
  importMediaOriginal,
  readResourceBytes,
  resolveLibraryResource,
} from "../../services/tauri";
import { inkFiles, type RoomReader } from "./roomAssets";
import type { BoardRoom } from "./roomSession";
import {
  fitsStandalonePage,
  mergeWhiteboardProjection,
  reconcileWhiteboardProjection,
} from "@tau/editor-collab";
import {
  activateBinding,
  bindingForBoard,
  bindingForRoom,
  finishBoardReturn,
  listBoardBindings,
  type BoardBinding,
  type BoardReturn,
} from "./roomBinding";
import { hash, whiteboardLibraryKey } from "./roomJournal";
import { whiteboardDraftScope } from "@tau/collaboration/whiteboard-session";
import type { BoardTarget } from "./target";

type BoardSource = {
  id: number;
  createdAt: number;
  documentId: string | null;
  contentId: number | null;
  projectItemType: string | null;
};
export interface BoardPageEntry {
  contentId: number;
  pageId: string | null;
  name: string;
  elementCount: number;
  sequences: number;
  updated: number;
  elements: BoardElement[];
}

export interface BoardEntry {
  context: ContentWriteContext;
  modified: number;
  revisionHash: string | null;
  boardId: number;
  documentId: string | null;
  title: string;
  description: string;
  tags: string[];
  snapshot: string;
  created: number;
  updated: number;
  activePageId: number | null;
  pages: BoardPageEntry[];
}

export interface WhiteboardInfoInput {
  title: string;
  description?: string;
  tags?: string[];
}

export const boardOutbox = new IndexedWhiteboardOutbox();
const writers = new Map<string, Set<string>>();
const events = new Set<(event: WhiteboardDocumentEvent) => void>();

async function request<T>(
  context: ContentWriteContext,
  command: string,
  args: Record<string, unknown> | ArrayBuffer = {}
) {
  assertContentWriteContext(context);
  // Tauri 在原生请求通道不可用时会切到 JSON 消息。避免把每个字节展开为一个数字。
  const body =
    args instanceof ArrayBuffer
      ? Object.assign(args, { toJSON: () => JSON.parse(new TextDecoder().decode(args)) })
      : { ...args, context };
  const result = await invoke<T>(command, body);
  assertContentWriteContext(context);
  return result;
}

export async function listWhiteboards({ previews = true } = {}) {
  const context = await captureContentWriteContext();
  const rows = await request<Omit<BoardEntry, "context">[]>(context, "whiteboard_list", {
    previews,
  });
  return rows.map(row => ({ ...row, context }));
}

function directoryTarget(board: BoardEntry) {
  const { boardId, documentId, created, modified, revisionHash, context } = board;
  assertContentWriteContext(context);
  return { boardId, documentId, created, modified, revisionHash };
}

export async function listSharedBoardDocumentIds(context: ContentWriteContext) {
  assertContentWriteContext(context);
  const ids = await listBoardBindings(whiteboardLibraryKey(context));
  assertContentWriteContext(context);
  return ids;
}

export async function createWhiteboard(titleOrInfo: string | WhiteboardInfoInput, page: string) {
  const info: WhiteboardInfoInput =
    typeof titleOrInfo === "string" ? { title: titleOrInfo } : titleOrInfo;
  const context = await captureContentWriteContext();
  const model = new WhiteboardModel(new Y.Doc({ gc: false }));
  const id = crypto.randomUUID();
  try {
    model.submit(
      [
        { type: "edit_title", edit: { offset: 0, remove: 0, text: info.title } },
        { type: "create_page", title: page },
      ],
      null
    );
    await request<Version>(context, "whiteboard_save", {
      payload: {
        ...projection(model, id),
        description: info.description?.trim() ?? "",
        tags: info.tags ?? [],
      },
    });
    return id;
  } finally {
    model.dispose();
    model.doc.destroy();
  }
}

// 使用列表读取时的资料库和版本。在确认弹窗、文件选择器或草稿冲洗期间不重新认领当前库。
async function withDirectoryWrite(
  board: BoardEntry,
  action: (target: ReturnType<typeof directoryTarget>) => Promise<void>,
  removing = false
) {
  const { context, documentId } = board;
  const target = directoryTarget(board);
  if (!documentId) return action(target);
  const key = "whiteboard:" + documentId;
  const check = await prepareContentWrite(context.database, key);
  await serializeContentWrite(context, key, async () => {
    if ((await listSharedBoardDocumentIds(context)).has(documentId))
      throw new Error("WHITEBOARD_SHARED");
    if (
      (await boardOutbox.list(whiteboardLibraryKey(context), documentId)).length ||
      (removing && hasContentWriters(context.database, key))
    )
      throw new Error("WHITEBOARD_PENDING");
    check();
    assertContentWriteContext(context);
    await action(target);
  });
}

export async function updateWhiteboardInfo(
  board: BoardEntry,
  next: { title: string; description: string; tags: string[] }
) {
  const { context, documentId } = board;
  const title = next.title.trim();
  const description = next.description.trim();
  const tags = [...new Set(next.tags.map(t => t.trim()).filter(Boolean))];
  const meta = {
    description: description === board.description.trim() ? undefined : description,
    tags:
      tags.length === board.tags.length && tags.every((tag, i) => tag === board.tags[i])
        ? undefined
        : tags,
  };
  if (title === board.title.trim()) {
    if (meta.description !== undefined || meta.tags)
      await request<void>(context, "whiteboard_update_meta", {
        payload: { target: directoryTarget(board), ...meta },
      });
    return;
  }
  if (!documentId) throw new Error("WHITEBOARD_CHANGED");
  await withDirectoryWrite(board, async target => {
    const row = await readPersonal(context, { kind: "document", id: documentId });
    if (row.standalone || row.version.hash !== board.revisionHash)
      throw new Error("WHITEBOARD_CHANGED");
    const model = await WhiteboardModel.openCheckpoint(base64ToBytes(row.state));
    try {
      if (model.doc.share.has("meta")) checkReplicaEnvelope(model);
      const current = model.title.toString();
      if (board.title !== current) throw new Error("WHITEBOARD_CHANGED");
      model.submit(
        [{ type: "edit_title", edit: { offset: 0, remove: current.length, text: title } }],
        null
      );
      // 和画布共用版本化检查点。标题、标签与简介只能同时提交或同时回滚。
      await request<Version>(context, "whiteboard_save", {
        payload: {
          ...projection(model, documentId, row.version),
          directoryTarget: target,
          ...meta,
        },
      });
    } finally {
      model.dispose();
      model.doc.destroy();
    }
  });
  refreshReplicaReaders(context);
}

export async function uploadAndSetWhiteboardCover(board: BoardEntry, file: File) {
  assertContentWriteContext(board.context);
  const reference = await importMediaOriginal(file, board.context);
  return updateWhiteboardCover(board, reference);
}

export async function updateWhiteboardCover(board: BoardEntry, snapshot: string) {
  await request<void>(board.context, "whiteboard_update_meta", {
    payload: { target: directoryTarget(board), snapshot },
  });
}

export async function getWhiteboardReferences(board: BoardEntry) {
  return request<string[]>(board.context, "whiteboard_references", {
    target: directoryTarget(board),
  });
}

export async function deleteWhiteboard(board: BoardEntry, confirmed: string[]) {
  await withDirectoryWrite(
    board,
    async target => {
      await request<void>(board.context, "whiteboard_delete", { target, confirmed });
    },
    true
  );
}

export async function exportWhiteboardArchive(board: BoardEntry) {
  if (!board.documentId) throw new Error("旧版白板请先在桌面端升级后再导出");
  const context = board.context;
  const shared = await listSharedBoardDocumentIds(context);
  if (shared.has(board.documentId)) {
    throw new Error("共享中的白板请在进入画布后导出");
  }
  const row = await readPersonal(context, { kind: "document", id: board.documentId });
  const session = await openPersonalWhiteboard(context, row);
  try {
    await session.client.flush();
    const bundle = exportWhiteboardTransfer(session.client.model, board.documentId);
    const blob = await writeWhiteboardFile(bundle, session.readResource);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const safeName = (board.title.trim() || "whiteboard").replace(/[\\/:*?"<>|]/g, "_");
    assertContentWriteContext(context);
    await exportShareFile({
      fileName: `${safeName}.tau-whiteboard`,
      mimeType: "application/zip",
      base64Data: bytesToBase64(bytes),
    });
  } finally {
    await session.close();
  }
}

// 完整候选与附件映射一起提交；失败时不留下只有部分页面的白板。
async function localizeRoom(
  context: ContentWriteContext,
  state: Uint8Array,
  source: string,
  readFile: RoomReader,
  existing?: Record<string, string>,
  missing?: Set<string>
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
  const ink = inkFiles(bundle);
  const inverse = new Map(Object.entries(existing ?? {}).map(([local, remote]) => [remote, local]));
  for (const ref of bundle.resources) {
    const local = inverse.get(ref);
    if (local) {
      mapping[ref] = local;
      continue;
    }
    if (!isCollaborationResource(ref)) continue;
    const file = await readFile(ref, ink.has(ref)).catch(error => {
      if (!missing) throw error;
      missing.add(ref);
      return undefined;
    });
    if (!file) {
      mapping[ref] = LOCAL_ASSET_PREFIX + crypto.randomUUID();
      continue;
    }
    const { bytes, name, mime } = file;
    assertContentWriteContext(context);
    const reference = await importMediaOriginal(new File([bytes], name, { type: mime }), context);
    const alias = LOCAL_ASSET_PREFIX + crypto.randomUUID();
    additions[alias] = { reference, name, mime };
    mapping[ref] = alias;
  }
  return { target: mapTransferResources(bundle, mapping), additions };
}

export async function prepareBoardCopy(
  context: ContentWriteContext,
  state: Uint8Array,
  source: string,
  readFile: RoomReader,
  missing?: Set<string>
) {
  const { target, additions } = await localizeRoom(
    context,
    state,
    source,
    readFile,
    undefined,
    missing
  );
  const doc = await createWhiteboardBaseline(target);
  const model = new WhiteboardModel(doc);
  const id = crypto.randomUUID();
  try {
    return { ...projection(model, id), additions };
  } finally {
    model.dispose();
    doc.destroy();
  }
}

export async function keepBoardCopy(
  context: ContentWriteContext,
  state: Uint8Array,
  source: string,
  readFile: RoomReader
) {
  const payload = await prepareBoardCopy(context, state, source, readFile);
  await request<Version>(context, "whiteboard_save", { payload });
  return payload.documentId;
}

export async function installRecoveredCopy(
  context: ContentWriteContext,
  payload: Awaited<ReturnType<typeof prepareBoardCopy>>
) {
  const saved = await request<Version>(context, "whiteboard_save", { payload });
  const row = await readPersonal(context, { kind: "document", id: payload.documentId });
  if (
    saved.documentId !== payload.documentId ||
    row.version.hash !== saved.hash ||
    row.state !== payload.state
  )
    throw new Error("另存白板复核失败，草稿已保留");
}

export async function verifyRecoveredCopy(context: ContentWriteContext, id: string) {
  const row = await readPersonal(context, { kind: "document", id });
  if (row.version.documentId !== id || row.standalone)
    throw new Error("未找到本机恢复稿，保留草稿");
}
export async function verifyPersonalBoard(context: ContentWriteContext, binding: BoardBinding) {
  const source = await readPersonal(context, { kind: "document", id: binding.identity.documentId });
  if (
    whiteboardDraftScope(personalIdentity(context, source)) !==
      whiteboardDraftScope(binding.identity) ||
    binding.sourceHash !== (await hash(binding.original))
  )
    throw new Error("原白板来源或代次已变化，已保留共享材料");
}

function personalIdentity(context: ContentWriteContext, row: StoredBoard) {
  const { sourceId, baselineId, epoch, documentId } = row.version;
  return { sourceId, baselineId, epoch, documentId, databaseName: whiteboardLibraryKey(context) };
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

export async function closeBoundRoom(
  context: ContentWriteContext,
  binding: BoardBinding,
  state: Uint8Array,
  revision: string,
  readFile: RoomReader,
  check: () => void
) {
  const { target, additions } = await localizeRoom(
    context,
    state,
    binding.roomId,
    readFile,
    binding.mapping
  );
  const source = await readPersonal(context, { kind: "document", id: binding.identity.documentId });
  let recoveryId: string | undefined;
  let candidate: Uint8Array;
  if (source.standalone && !(await fitsStandalonePage(binding.original, binding.pageIds, target))) {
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
  await finishBoardReturn(binding, context, installReturn(context, binding), result);
  return recoveryId ?? binding.identity.documentId;
}

export async function openWhiteboard(target: BoardTarget): Promise<MobileBoardSession> {
  const context = await captureContentWriteContext();
  const row = target.kind === "room" ? undefined : await readPersonal(context, target);
  const link = row
    ? await bindingForBoard(personalIdentity(context, row))
    : target.kind === "room"
      ? await bindingForRoom(whiteboardLibraryKey(context), target.id)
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
      await activateBinding(link, context);
      await returnPayload(context, link, link.closing);
      assertContentWriteContext(context);
    }
    await finishBoardReturn(link, context, installReturn(context, link));
    const restored = await readPersonal(context, {
      kind: "document",
      id: link.closing.recoveryId ?? link.identity.documentId,
    });
    return openPersonalWhiteboard(context, restored);
  }
  if (link || target.kind === "room") {
    const { openBoardRoom } = await import("./roomSession");
    const active = link ? await activateBinding(link, context) : undefined;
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
  const encoder = new CheckpointEncoder(context);
  const scope = whiteboardDraftScope(initial.identity);
  let resources = aliases(base);
  type ResourceDraft = PendingWhiteboardUpdate & {
    image?: [string, ResourceAlias];
    assets?: [string, ResourceAlias][];
  };
  const staged = new Map<string, ResourceAlias>();

  // 原件已由资料库接管。把别名和引用它的增量一起写入现有草稿，崩溃后可原子重放。
  const drafts: WhiteboardOutbox = {
    async list(...args) {
      const records: ResourceDraft[] = await boardOutbox.list(...args);
      for (const { image, assets } of records) {
        if (image) staged.set(...image);
        for (const asset of assets ?? []) staged.set(...asset);
      }
      return records;
    },
    put(record: ResourceDraft) {
      // 只把已被文档引用的原件带入草稿。取消的上传不能跟着每一笔写入。
      if (staged.size && !record.ink && !record.assets) {
        const used = new Set(collectWhiteboardDocumentResources(client.doc));
        const assets = Array.from(staged).filter(([ref]) => used.has(ref));
        if (assets.length) record.assets = assets;
      }
      return boardOutbox.put(record);
    },
    remove: ids => boardOutbox.remove(ids),
  };
  const latest = async (conditional = false) => {
    const target = { kind: "document", id: documentId } as const;
    const { version, resources, standalone } = base;
    const row = conditional
      ? await request<StoredBoard | null>(context, "whiteboard_open", {
          target,
          known: { version, resources, standalone },
        })
      : await read(target);
    if (row === null && conditional) return base;
    if (!row) throw new Error("白板检查点不完整");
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
    // 每个整板检查点都要捕获原件并核对前后版本。给连续输入之间的本机整理留出时间。
    checkpointWindow: { idleMs: 500, maxMs: 8000 },
    open: async () => initial,
    draftOwners: async () => Array.from(writers.get(scope) ?? []),
    append: async (_lease, _batch, update, originals) =>
      serializeContentWrite(context, key, async () => {
        // 原笔行已与增量一起落在耐久草稿。封存成功后，别名和检查点在同一受管事务提交。
        const sealed = new Map<string, ResourceAlias>();
        for (const { source, bytes, hash: digest } of originals ?? []) {
          if (!isLocalAssetReference(source) || (await hash(bytes)) !== digest)
            throw new Error("手写原件无法核对，草稿已保留");
          const name = digest + ".ink",
            mime = "application/octet-stream";
          const reference = await importMediaOriginal(
            new File([bytes], name, { type: mime }),
            context
          );
          assertContentWriteContext(context);
          sealed.set(source, { name, mime, reference });
        }
        for (let attempt = 0; ; attempt++) {
          for (const [ref, file] of sealed) {
            const old = resources[ref] ?? staged.get(ref);
            if (
              old &&
              (old.reference !== file.reference || old.name !== file.name || old.mime !== file.mime)
            )
              throw new Error("手写原件与已有记录不一致，草稿已保留");
          }
          const payload = await encoder.encode(
            base,
            update,
            sealed.size ? new Map([...staged, ...sealed]) : staged
          );
          let version: Version;
          try {
            version = await request<Version>(context, "whiteboard_save", payload.request);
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
    { databaseName: initial.identity.databaseName, contentId: base.contentId },
    backend,
    drafts
  );
  const owners = writers.get(scope) ?? new Set<string>();
  owners.add(client.viewId);
  writers.set(scope, owners);
  const releaseOwner = () => {
    encoder.close();
    owners.delete(client.viewId);
    if (!owners.size) writers.delete(scope);
  };
  try {
    await client.ready;
  } catch (error) {
    releaseOwner();
    client.dispose();
    throw error;
  }
  let disposed = false;
  const missing = new Set<() => void>();
  const refresh = () =>
    serializeContentWrite(context, key, async () => {
      if (disposed) return;
      const row = await latest(true);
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
    context,
    identity: initial.identity,
    pageId: initial.pageId,
    standalone: base.standalone,
    referenceEntity,
    source,
    resolveEntity: async (ref: ContentEntityReference) => (await source(ref))?.id ?? null,
    uploadResource,
    async insertImage(file: File, mime: string, insert: (url: string) => void) {
      const ref = await uploadResource({ name: file.name, mime, blob: file });
      try {
        insert(ref);
      } finally {
        if (!collectWhiteboardDocumentResources(client.doc).includes(ref)) staged.delete(ref);
      }
    },
    refresh,
    retryOnRefresh(retry: () => void) {
      missing.add(retry);
      return () => {
        missing.delete(retry);
      };
    },
    resolve: async (ref: string) => (await resolve(ref)).path,
    async readResource(ref: string, expected?: { size: number; hash: string }, purpose?: "ink") {
      const { path, alias } = await resolve(ref);
      const bytes = base64ToBytes(await readResourceBytes(path));
      assertContentWriteContext(context);
      const digest = purpose === "ink" && !expected && base.legacyDigests?.[ref];
      return {
        name: digest ? digest + ".ink" : (alias?.name ?? path.split("/").pop() ?? ""),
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
        releaseOwner();
        stopWriting();
      }
    },
  };
}
export type PersonalBoardSession = Awaited<ReturnType<typeof openPersonalWhiteboard>>;
export type MobileBoardSession = PersonalBoardSession & { room?: BoardRoom };
