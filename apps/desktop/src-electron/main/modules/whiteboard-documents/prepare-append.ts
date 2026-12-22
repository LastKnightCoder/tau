import * as Y from "yjs";
import {
  assertWhiteboardBudget,
  collectWhiteboardRelations,
  WhiteboardModel,
} from "@tau/collaboration";
import {
  IsolatedWhiteboardCandidate,
  shouldReclaimWhiteboard,
} from "@tau/collaboration/whiteboard-checkpoint";
import type { collectBoardResources } from "./resource-references";
import type { WhiteboardDocumentIdentity } from "@/types/whiteboard-document";
import {
  prepareProjection,
  type PreparedProjection,
} from "@tau/database-replication/main/whiteboard-snapshot";

export interface AppendInput {
  identity: WhiteboardDocumentIdentity;
  revision: number;
  state: Uint8Array;
  /** 仅由主进程填写，指向已完整接纳的本机会话检查点。 */
  validatedHash?: string;
  update: Uint8Array;
}

export function checkpointFacts(model: WhiteboardModel, bytes: number) {
  return {
    shared: model.doc.share.has("meta"),
    needsReclaim: shouldReclaimWhiteboard(model, bytes),
  };
}

export function prepareValidatedAppend(
  identity: WhiteboardDocumentIdentity,
  revision: number,
  model: WhiteboardModel,
  state: Uint8Array,
  bodyOnly = false
) {
  return {
    projection: prepareProjection(identity, model, revision, state),
    retained: collectWhiteboardRelations(model, true).map(ref => ref.target),
    facts: checkpointFacts(model, state.length),
    bodyOnly,
  };
}

export async function prepareAppend(input: AppendInput) {
  const { result, model } = await prepareCandidate(input);
  model.doc.destroy();
  return result;
}

/** 只识别同一正文的结构变更，允许首次粘贴同时安装正文契约。 */
function changedBody(transaction: Y.Transaction, model: WhiteboardModel) {
  let rootId: string | undefined;
  for (const [type, keys] of transaction.changed) {
    if (Object.is(type, model.contracts)) {
      for (const key of keys)
        if (!key || model.contracts.get(key)?.domain !== "editor-node") return;
      continue;
    }
    let root = type;
    while (root.parent) root = root.parent;
    const match = /^node-tree:roots:([^:]+):(nodes|root|creations|segments)$/.exec(
      Y.findRootTypeKey(root)
    );
    if (!match || (rootId && rootId !== match[1])) return;
    rootId = match[1];
  }
  return rootId;
}

/** previous 仅由同一线程交接且必须与输入检查点摘要一致。候选始终使用独立文档。 */
export async function prepareCandidate(input: AppendInput, previous?: WhiteboardModel) {
  if (!(input.update instanceof Uint8Array)) throw new Error("白板增量必须是二进制");
  assertWhiteboardBudget({ documentBytes: input.update.byteLength });
  const baseline = previous ?? new WhiteboardModel(new Y.Doc({ gc: false }));
  const doc = new Y.Doc({ gc: false }),
    model = new IsolatedWhiteboardCandidate(doc);
  try {
    if (!previous) Y.applyUpdate(baseline.doc, input.state);
    Y.applyUpdate(doc, input.state);
    let bodyOnly = false;
    let bodyRoot: string | undefined;
    doc.once("afterTransaction", (transaction: Y.Transaction) => {
      if (previous) bodyRoot = changedBody(transaction, model);
      bodyOnly =
        transaction.changed.size > 0 &&
        [...transaction.changed.keys()].every(type => {
          let root = type;
          if (!(type instanceof Y.XmlText)) return false;
          while (root.parent) root = root.parent;
          return Y.findRootTypeKey(root).startsWith("node-tree:roots:");
        });
    });
    Y.applyUpdate(doc, input.update);
    if (doc.store.pendingStructs || doc.store.pendingDs)
      throw new Error("MISSING_DEPENDENCIES: 请保留更新并补齐白板基线");
    const state = await model.validateAndEncode(baseline);
    const result = prepareValidatedAppend(input.identity, input.revision, model, state, bodyOnly);
    return { result, model, bodyRoot };
  } catch (error) {
    doc.destroy();
    throw error;
  } finally {
    if (!previous) baseline.doc.destroy();
  }
}
export type PreparedAppend<T = string | Uint8Array> = Omit<
  Awaited<ReturnType<typeof prepareAppend>>,
  "projection"
> & {
  projection: PreparedProjection<T>;
  resources?: ReturnType<typeof collectBoardResources>;
};
