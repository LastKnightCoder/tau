import * as Y from "yjs";
import { fitsStandalonePage, reconcileWhiteboardProjection } from "@tau/editor-collab";
import {
  ASSET_PREFIX,
  readDocumentIdentity,
  sharedValueEquals,
  WhiteboardModel,
  createWhiteboardBaseline,
  exportWhiteboardTransfer,
  mapTransferResources,
} from "@tau/collaboration";
import type {
  CollaborationAssetService,
  ResolveLibraryAsset,
} from "../collaboration/asset-service";

/**
 * close：作者结束共享；leave：成员退出；detach：共享已结束或权限已撤销后只保全本机已有内容。
 * 三种方式都把白板留在本机，改为不带共享身份的本机文档。
 */
export type WhiteboardUnshareMode = "close" | "leave" | "detach";
export interface WhiteboardUnshareJob {
  operationId: string;
  mode: WhiteboardUnshareMode;
  serverUrl: string;
  roomId: string;
  /** 已确认的远端修订；结束共享以它为条件，避免丢掉此后到达的他人编辑。 */
  revision?: string;
  candidate?: string;
  /** 固定候选对应的本机修订，重试不得采用后来写入的内容作为安装前提。 */
  sourceHash?: string;
  personalKey?: string;
  candidateHash?: string;
  recoveryId?: string;
  missing: string[];
  /** 服务端已关闭房间或已退出，只能继续本机安装。 */
  remoteDone?: boolean;
}

/**
 * 从本机副本与远端确认合并出本机候选：托管资产在仍有权限时下载并转存为本机引用；
 * detach 只使用已缓存的文件，取不到的引用原样保留并记为缺失，不伪造完整副本。
 */
export async function prepareUnshareCandidate(
  input: {
    local: Uint8Array;
    confirmed?: Uint8Array;
    standaloneCopy?: string;
    original?: { pageIds: string[]; state: Uint8Array; mappings: Record<string, string> };
    documentId: string;
    roomId: string;
    serverUrl: string;
    mode: WhiteboardUnshareMode;
  },
  assets: CollaborationAssetService,
  resolveResource?: ResolveLibraryAsset
): Promise<{ candidate: Uint8Array; missing: string[]; recoveryId?: string }> {
  const doc = new Y.Doc({ gc: false });
  const model = new WhiteboardModel(doc);
  try {
    Y.applyUpdate(doc, input.local);
    const identity = readDocumentIdentity(doc);
    if (identity.documentId !== input.roomId) throw new Error("共享白板房间身份已变化");
    if (input.confirmed) {
      const remote = new Y.Doc();
      try {
        Y.applyUpdate(remote, input.confirmed);
        if (!sharedValueEquals(identity, readDocumentIdentity(remote)))
          throw new Error("共享白板已换代，请保留本机修改并重新打开");
      } finally {
        remote.destroy();
      }
      Y.applyUpdate(doc, input.confirmed);
    }
    await model.validate();
    const snapshot = model.read();
    if (snapshot.recovery.length || snapshot.pages.some(page => page.recovery.length))
      throw new Error("白板恢复区还有待确认归属的元素，请先处理后再结束共享");
    const bundle = exportWhiteboardTransfer(model, input.documentId);
    const recoveryId =
      input.original &&
      input.standaloneCopy &&
      !(await fitsStandalonePage(input.original.state, input.original.pageIds, bundle))
        ? input.standaloneCopy
        : undefined;
    const mappings: Record<string, string> = {},
      missing: string[] = [];
    const previous = new Map(
      Object.entries(input.original?.mappings ?? {}).map(([local, remote]) => [remote, local])
    );
    for (const reference of bundle.resources) {
      const local = previous.get(reference);
      if (local) {
        mappings[reference] = recoveryId
          ? await assets.copyReference("", input.documentId, "", recoveryId, local, resolveResource)
          : local;
        continue;
      }
      if (!/^tau-(?:collab-|resource:)/.test(reference)) continue;
      if (await resolveResource?.(input.documentId, reference)) {
        mappings[reference] = recoveryId
          ? await assets.copyReference(
              "",
              input.documentId,
              "",
              recoveryId,
              reference,
              resolveResource
            )
          : reference;
        continue;
      }
      const hosted = reference.startsWith(ASSET_PREFIX);
      try {
        mappings[reference] = await assets.copyReference(
          hosted && input.mode !== "detach" ? input.serverUrl : "",
          input.roomId,
          "",
          recoveryId ?? input.documentId,
          reference
        );
      } catch (error) {
        if (hosted && input.mode !== "detach")
          throw new Error(
            `图片下载失败，共享没有结束，白板内容保持不变：${error instanceof Error ? error.message : String(error)}`
          );
        missing.push(reference);
      }
    }
    const target = mapTransferResources(bundle, mappings);
    if (input.original && !recoveryId)
      return {
        candidate: await reconcileWhiteboardProjection(
          input.original.state,
          target,
          input.original.pageIds
        ),
        missing,
      };
    const candidate = await createWhiteboardBaseline(target);
    try {
      return { candidate: Y.encodeStateAsUpdate(candidate), missing, recoveryId };
    } finally {
      candidate.destroy();
    }
  } finally {
    model.dispose();
    doc.destroy();
  }
}
