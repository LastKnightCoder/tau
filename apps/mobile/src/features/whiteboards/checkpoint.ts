import {
  collectWhiteboardDocumentResources,
  base64ToBytes,
  bytesToBase64,
  WhiteboardModel,
} from "@tau/collaboration";
import { checkReplicaEnvelope, type ResourceAlias } from "@tau/collaboration/replication";
import * as Y from "yjs";
import type { WhiteboardDocumentOpen } from "@tau/collaboration/whiteboard-session";
import { prepareProjection } from "@tau/database-replication/main/whiteboard-snapshot";
export type Version = Omit<WhiteboardDocumentOpen["identity"], "databaseName"> & {
  revision: number;
  hash: string;
};
export interface StoredBoard {
  version: Version;
  pageId: string;
  contentId: number;
  state: string;
  resources: string;
  legacyDigests?: Record<string, string>;
  standalone: boolean;
}

export function projection(model: WhiteboardModel, documentId: string, previous?: Version) {
  // 共享投影器只需文档及代次，来源与基线由本机事务核对。
  const data = prepareProjection(
    { documentId, epoch: previous?.epoch ?? 0 },
    model,
    previous ? previous.revision + 1 : 0
  );
  const { state, relations, ...fields } = data;
  return { documentId, previous, ...fields, state: bytesToBase64(state), relations };
}

// 每次只接纳已进入草稿队列的批次，不能把活动画布中下一笔的半成品带进检查点。
export async function candidate(
  base: Pick<StoredBoard, "version" | "state" | "standalone">,
  update: Uint8Array,
  staged: ReadonlyMap<string, ResourceAlias> = new Map()
) {
  const state = base64ToBytes(base.state);
  const model = await WhiteboardModel.openCheckpoint(state);
  try {
    const hadEnvelope = model.doc.share.has("meta");
    if (hadEnvelope) checkReplicaEnvelope(model);
    const previous = base.version;
    const before = model.read();
    if ((await model.receive(update)).status !== "applied")
      throw new Error("MISSING_DEPENDENCIES: 草稿依赖尚未到齐");
    // 历史个人稿可能保留旧房间身份。普通编辑不能引入、删除或重写身份，含不可见的冲突写入。
    if (hadEnvelope || model.doc.share.has("meta")) {
      const original = new Y.Doc({ gc: false });
      try {
        Y.applyUpdate(original, state);
        checkReplicaEnvelope(model, original);
      } finally {
        original.destroy();
      }
    }
    const after = model.read();
    const payload = projection(model, previous.documentId, previous);
    if (
      base.standalone &&
      (before.title !== after.title ||
        before.pages.length !== after.pages.length ||
        before.pages.some(
          (p, i) => p.id !== after.pages[i]?.id || p.title !== after.pages[i]?.title
        ))
    ) {
      throw new Error("独立白板页不能修改文档结构");
    }
    const additions: Record<string, ResourceAlias> = {};
    if (staged.size) {
      for (const key of collectWhiteboardDocumentResources(model.doc)) {
        const alias = staged.get(key);
        if (alias) additions[key] = alias;
      }
    }
    return { ...payload, additions };
  } finally {
    model.dispose();
    model.doc.destroy();
  }
}
