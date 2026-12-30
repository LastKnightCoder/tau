import { createHash, randomUUID } from "node:crypto";
import { runContentJob, yieldContentTask } from "./preparation-worker";
import type { LocalContentSource } from "./local-content-source";

/** 旧快照入口留下的投影差异在发布前转为原结构上的编辑，不能重新 seed。 */
export async function reconcileContentState(
  repository: Pick<
    LocalContentSource,
    | "shared"
    | "head"
    | "baseline"
    | "snapshot"
    | "prepareWrite"
    | "commitCheckpoint"
    | "pendingIntents"
    | "title"
  >,
  check: () => void,
  checkInitial?: (state: { state: Uint8Array; hash: string }) => void | Promise<void>
) {
  const head = repository.head();
  if (!head || repository.shared()) return;
  const { checkpoint: storedCheckpoint, initial } = repository.baseline();
  const observedTitle = repository.title();
  if (initial && (!head.librarySourceId || !head.documentId))
    throw new Error("正文初始化缺少稳定来源");
  const baseline = initial
    ? { initial: { initial: initial.initial, intents: initial.intents } }
    : storedCheckpoint && { checkpoint: storedCheckpoint, intents: repository.pendingIntents() };
  if (!baseline) return;
  const intents = baseline.initial ? baseline.initial.intents : baseline.intents;
  if (storedCheckpoint && !intents.length && storedCheckpoint.projectionRevision === head.revision)
    return;
  if (!head.librarySourceId) throw new Error("正文缺少资料库来源身份");
  if (initial) {
    await yieldContentTask();
    check();
  }
  const stored = repository.snapshot();
  if (!stored || stored.documentId !== head.documentId || stored.revision !== head.revision)
    throw new Error("正文在恢复检查点期间已变化，请重试");
  const sourceId = head.librarySourceId;
  const result = await runContentJob("reconcile", { sourceId, stored, ...baseline });
  check();
  if (result.initial) {
    if (!checkInitial)
      throw new Error("CONTENT_STATE_CONFLICT: 初始化锚尚未核对本机旧缓存，原输入已保留");
    await checkInitial(result.initial);
    check();
  }
  const ready = repository.prepareWrite();
  if (ready) await ready;
  check();
  const { next, history } = result;
  return repository.commitCheckpoint({
    documentId: stored.documentId,
    expectedCreatedAt: head.createdAt,
    librarySourceId: sourceId,
    revision: stored.revision,
    checkpoint: next,
    expectedHash: storedCheckpoint?.hash,
    initial:
      initial && result.initial ? { id: initial.initial.id, base: result.initial } : undefined,
    intentWatermark: intents.at(-1)?.id ?? initial?.initial.id,
    intentHistory: result.intentHistory,
    title: result.title,
    expectedTitle: observedTitle,
    history: history && {
      operationId: intents.length
        ? `content-intents:${createHash("sha256")
            .update(
              JSON.stringify([
                storedCheckpoint?.hash ?? result.initial?.hash,
                intents.map(intent => intent.id),
              ])
            )
            .digest("hex")}`
        : randomUUID(),
      actor: { actorId: "local", actorName: "本机", source: "快照写入" },
      previousRevision: history.original.hash,
      revision: next.hash,
      update: history.update,
      before: () => history.original.state,
      after: () => next.state,
      sourceRevision: stored.revision,
      mergeable: false,
    },
  });
}
