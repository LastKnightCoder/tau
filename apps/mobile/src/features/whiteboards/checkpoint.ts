import {
  collectWhiteboardDocumentResources,
  collectWhiteboardRelations,
  base64ToBytes,
  bytesToBase64,
  WhiteboardModel,
} from "@tau/collaboration";
import type { ResourceAlias } from "@tau/collaboration/replication";
import type { WhiteboardDocumentOpen } from "@tau/collaboration/whiteboard-session";
import { prepareProjection } from "@tau/database-replication/main/whiteboard-snapshot";
import { canonicalJson } from "@tau/db-schema/replication";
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
  base: StoredBoard,
  update: Uint8Array,
  staged: ReadonlyMap<string, ResourceAlias> = new Map()
) {
  const model = await WhiteboardModel.openCheckpoint(base64ToBytes(base.state));
  try {
    if (model.doc.share.has("meta")) throw new Error("共享白板暂时仅支持查看");
    const previous = base.version;
    const before = model.read();
    const links = canonicalJson(collectWhiteboardRelations(model));
    if ((await model.receive(update)).status !== "applied")
      throw new Error("MISSING_DEPENDENCIES: 草稿依赖尚未到齐");
    const after = model.read();
    const payload = projection(model, previous.documentId, previous);
    if (
      before.title !== after.title ||
      (base.standalone &&
        (before.pages.length !== after.pages.length ||
          before.pages.some(
            (p, i) => p.id !== after.pages[i].id || p.title !== after.pages[i].title
          ))) ||
      links !== canonicalJson(payload.relations)
    )
      throw new Error("本次编辑涉及页面结构或关联变更，已保留原稿");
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
