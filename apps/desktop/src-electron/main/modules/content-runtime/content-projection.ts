import * as Y from "yjs";
import { basename } from "node:path";
import isEqual from "lodash/isEqual";
import {
  NODE_DOCUMENT_VERSION,
  readNodeDocument,
  readDocumentIdentity,
  validateNodeDocument,
  type ContentNode,
} from "@tau/collaboration";
import type { ContentContractDictionary } from "@tau/db-schema/content-contracts";
import { INLINE_CONTENT_STORAGE_VERSION } from "@tau/db-schema";
import type { ContentBlockWrite } from "../tables/content-document-blocks";
import databaseModule from "../database";
import { prepareReplicaWrite } from "../database-replication/managed";
import { currentEditState, rememberEditState } from "../collaboration/edit-state";
import { findCollaborationBinding } from "../collaboration-guard";
import type { projectContentTitle } from "../collaboration/content-sessions";
import {
  ContentDocumentStateTable,
  type ContentDocumentState,
} from "../tables/content-document-state";
import {
  reportContentSaveComplete,
  reportContentSaveIssue,
} from "../collaboration/persistence-diagnostics";
import { emitContentWritten } from "../content-events";
import { desktopContentMetrics } from "../../../../shared/content-metrics";
import { getContentLength } from "@/utils/helper";
import type { RuntimeSession } from "../collaboration/types";
import type { ContentSessionRuntime } from "./index";
import { reconcileContentState } from "./reconcile-content-state";
import { refreshReplicaSession } from "./replication";
import { prepareReplicaSessionResources } from "./resource-preparation";
import { runContentJob, yieldContentTask } from "./preparation-worker";

export interface ContentProjectionHead {
  documentId: string;
  revision: string;
  formatVersion: number | null;
  stateHash?: string;
}

export type ContentProjectionWrite = {
  documentId: string;
  contracts: ContentContractDictionary;
  title: string;
  checkpoint?: ContentDocumentState;
  expectedStateHash?: string;
  expectedTitle?: string;
} & (
  | { kind: "state"; expectedRevision: string }
  | ({ kind: "blocks" } & ContentBlockWrite)
  | {
      kind: "snapshot";
      expectedRevision: string | undefined;
      comparedRevision?: string;
      content: ContentNode[];
      count: number;
      changes?: { content: boolean; contracts: boolean };
    }
);

export interface ContentProjectionStore {
  readHead(): ContentProjectionHead;
  readSnapshot(): {
    content: Buffer;
    encoding: string;
    count: number;
    contracts: ContentContractDictionary;
    revision: string;
  };
  commitCheckpoint(
    write: ContentProjectionWrite,
    check: () => void
  ): Promise<ReturnType<ContentProjectionStore["commit"]>>;
  commit(write: ContentProjectionWrite): {
    changed: boolean;
    writtenBlocks: number;
    titles: ReturnType<typeof projectContentTitle>;
  };
}

// 同一投影修订下也可能有其他窗口写入的标题或删除，须核对完整状态。
function assertCheckpointCovered(doc: Y.Doc, prior: ContentDocumentState) {
  const state = Buffer.from(Y.encodeStateAsUpdate(doc));
  if (state.equals(prior.state)) return;
  const merged = new Y.Doc({ gc: false });
  try {
    Y.applyUpdate(merged, state);
    Y.applyUpdate(merged, prior.state);
    if (
      merged.store.pendingDs ||
      merged.store.pendingStructs ||
      !state.equals(Y.encodeStateAsUpdate(merged))
    )
      throw new Error("CONTENT_STATE_CONFLICT: 本机会话未覆盖主库检查点，原输入已保留");
  } finally {
    merged.destroy();
  }
}

export function project(
  runtime: ContentSessionRuntime,
  session: RuntimeSession,
  checkScope?: () => void
): Promise<void> {
  if (session.doc.getMap("meta").get("version") !== NODE_DOCUMENT_VERSION) return Promise.resolve();
  const pending = runtime.projecting.get(session);
  if (pending) return pending;
  const task = runtime.projectSession(session, checkScope).finally(() => {
    runtime.projecting.delete(session);
  });
  runtime.projecting.set(session, task);
  return task;
}

export async function projectSession(
  runtime: ContentSessionRuntime,
  session: RuntimeSession,
  checkScope?: () => void
) {
  const started = performance.now();
  let stage = "checkpoint",
    path = "idle",
    selectedBlocks = 0,
    writtenBlocks = 0;
  let committed = false;
  let storageBefore: number | null | undefined;
  let expectedRevision: string | undefined, actualRevision: string | undefined;
  try {
    // 异步补存期间收到的新更新仍须触发下一轮投影。
    session.projectionDirty = false;
    if (session.cacheWriteFailed) {
      runtime.store.compact(session.info.id, session.doc);
      session.cacheWriteFailed = false;
      session.dirty = false;
    }
    const source = session.info.source;
    const database = source && databaseModule.getDatabase(source.databaseName);
    stage = "assets";
    await runtime.sharedEffects?.preserveOwnerImages(session);
    checkScope?.();
    if (
      !source ||
      !database?.open ||
      databaseModule.getDatabase(source.databaseName) !== database ||
      runtime.sessions.get(session.info.id) !== session ||
      session.info.source !== source
    ) {
      session.projectionDirty = true;
      return;
    }
    const local = session.info.mode === "local";
    if (local && findCollaborationBinding(database, source.contentId)) {
      session.projectionDirty = true;
      reportContentSaveIssue(session, "binding-changed");
      return;
    }
    stage = "identity";
    const repository = runtime.storage.source(database, source.databaseName, source.contentId);
    if (local && repository.pendingIntents().length) {
      const assertCurrent = () => {
        checkScope?.();
        if (
          databaseModule.getDatabase(source.databaseName) !== database ||
          runtime.sessions.get(session.info.id) !== session ||
          session.info.source !== source ||
          repository.shared()
        )
          throw new Error("正文在处理改名期间已变化，原输入已保留");
      };
      const titles = await reconcileContentState(repository, assertCurrent, async state => {
        const original = ContentDocumentStateTable.restore(state);
        try {
          const expected = readDocumentIdentity(original),
            actual = readDocumentIdentity(session.doc);
          if (
            actual.documentId !== expected.documentId ||
            actual.baselineId !== expected.baselineId ||
            actual.epoch !== expected.epoch
          )
            throw new Error("CONTENT_STATE_CONFLICT: 初始化锚与本机基线不同，原输入已保留");
          await validateNodeDocument(session.doc, expected, undefined, {
            allowLocalResources: true,
          });
          assertCurrent();
        } finally {
          original.destroy();
        }
      });
      assertCurrent();
      const checkpoint = repository.checkpoint();
      if (!checkpoint) throw new Error("正文改名缺少原始检查点");
      await runtime.contentUpdates().apply(session, checkpoint.state, assertCurrent);
      assertCurrent();
      source.projectionRevision = checkpoint.projectionRevision;
      for (const entry of titles ?? [])
        runtime.broadcast(entry.channel, {
          databaseName: basename(database.name),
          [entry.field]: entry.id,
        });
    }
    expectedRevision = source.projectionRevision;
    const projection = runtime.storage.projection(database, source, session.info);
    let head = projection.readHead();
    if (
      local &&
      expectedRevision &&
      expectedRevision !== head.revision &&
      databaseModule.replicaIncludes(source.databaseName, "content_document_states")
    ) {
      await refreshReplicaSession(runtime, { db: database, name: source.databaseName }, session);
      checkScope?.();
      expectedRevision = source.projectionRevision;
      head = projection.readHead();
    }
    if (
      local &&
      head.stateHash &&
      head.stateHash !== session.projectedStateHash &&
      /^local:[a-f0-9]{64}$/.test(readDocumentIdentity(session.doc).documentId)
    ) {
      const prior = repository.checkpoint();
      if (prior?.hash !== head.stateHash)
        throw new Error("CONTENT_STATE_CONFLICT: 主库检查点已变化，原输入已保留");
      assertCheckpointCovered(session.doc, prior);
    }
    actualRevision = head.revision;
    if (local)
      await prepareReplicaSessionResources(runtime, session, () => {
        checkScope?.();
        if (databaseModule.getDatabase(source.databaseName) !== database)
          throw new Error("资源准备期间资料库连接已变化");
      });
    storageBefore = head.formatVersion;
    if (!local && expectedRevision && expectedRevision !== head.revision)
      throw new Error("共享正文投影修订已变化，原共享会话仍保留");
    // 只确认本轮快照的代次，异步期间到达的新事务留给下一轮。
    const version = session.projectionVersion && { ...session.projectionVersion };
    const confirmed = session.projectedVersion;
    const changes =
      version && confirmed
        ? {
            content: version.content !== confirmed.content,
            contracts: version.contracts !== confirmed.contracts,
          }
        : undefined;
    const title = session.doc.getText("title").toString();
    const checkpoint =
      local && (!version || !confirmed || version.state !== confirmed.state)
        ? ContentDocumentStateTable.capture(session.doc, currentEditState(session))
        : undefined;
    if (checkpoint) rememberEditState(session, checkpoint.state);
    const contracts = session.doc
      .getMap("node-tree:contracts")
      .toJSON() as ContentContractDictionary;
    const common = {
      documentId: head.documentId,
      contracts,
      title,
      checkpoint,
      expectedStateHash: head.stateHash,
    };
    if (changes && head.revision !== expectedRevision)
      throw new Error("正文投影修订冲突，已保留原缓存并暂停写入");
    const targetCurrent = () => {
      checkScope?.();
      if (
        database.open &&
        databaseModule.getDatabase(source.databaseName) === database &&
        runtime.sessions.get(session.info.id) === session &&
        session.info.source === source
      )
        return true;
      session.projectionDirty = true;
      reportContentSaveIssue(session, "target-changed");
      return false;
    };
    let write: ContentProjectionWrite;
    if (!changes || changes.content || changes.contracts) {
      const tree = session.projectionTree;
      const incrementalScope =
        changes && confirmed && version && tree ? { changes, confirmed, version, tree } : undefined;
      const structural = Boolean(
        incrementalScope &&
        incrementalScope.changes.content &&
        (session.projectionStructure ?? 0) > incrementalScope.confirmed.content
      );
      const initialSplit =
        local &&
        incrementalScope?.changes.content &&
        head.formatVersion === INLINE_CONTENT_STORAGE_VERSION;
      const expectedTitle =
        local && (!incrementalScope || initialSplit) ? repository.title() : undefined;
      path = !incrementalScope
        ? "reconcile"
        : structural
          ? "structure"
          : incrementalScope.changes.content
            ? "blocks"
            : "contracts";
      let content: ContentNode[];
      if (changes && !changes.content) content = [];
      else if (incrementalScope && !structural) {
        const roots = new Set<string>();
        for (const [id, changedAt] of session.projectionNodes ?? []) {
          if (
            changedAt <= incrementalScope.confirmed.content ||
            changedAt > incrementalScope.version.content
          )
            continue;
          const root = incrementalScope.tree.rootBlockId(id);
          if (root) roots.add(root);
        }
        content = [...roots].map(id => incrementalScope.tree.nodeSnapshot(id));
      } else
        content = tree ? (tree.snapshot() as ContentNode[]) : readNodeDocument(session.doc).content;
      if (content.length) {
        stage = "localize";
        const meta = session.doc.getMap("meta");
        const value = await runtime.assets.localizeDocument(
          session.info.serverUrl,
          session.info.id,
          {
            title,
            bannerBg: String(meta.get("bannerBg")),
            bannerPosition: String(meta.get("bannerPosition")),
            content,
          },
          contracts
        );
        content = value.content;
      }
      selectedBlocks = content.length;
      const largePreparation =
        local &&
        (!incrementalScope || initialSplit) &&
        checkpoint &&
        checkpoint.state.byteLength >= 64 * 1024;
      if (largePreparation) await yieldContentTask();
      if (!targetCurrent()) return;
      if (incrementalScope) {
        if (!expectedRevision) throw new Error("增量投影缺少基准修订");
        write = {
          kind: "blocks",
          ...common,
          expectedRevision,
          expectedTitle,
          blocks: content,
          order: structural ? content.map(node => String(node.collabId)) : undefined,
          count: blocks => getContentLength(blocks as import("slate").Descendant[]),
          countRules: JSON.stringify(desktopContentMetrics.rules),
        };
        if (initialSplit && (content.length || structural)) {
          const previous = projection.readSnapshot();
          if (previous.revision !== expectedRevision) throw new Error("首次拆块期间正文修订已变化");
          const prepared = await runContentJob("blocks", {
            expectedRevision,
            previous: previous.content,
            encoding: previous.encoding,
            blocks: content,
            order: write.order,
            contracts,
            countRules: write.countRules,
          });
          write.prepared = { ...prepared, previous: previous.content };
        }
      } else {
        const previous = local ? projection.readSnapshot() : undefined;
        if (previous && previous.revision !== head.revision)
          throw new Error("首次对账期间正文修订已变化，原输入已保留");
        const contractsChanged = previous && !isEqual(previous.contracts, contracts);
        const prepared = previous
          ? await runContentJob("snapshot", {
              previous: previous.content,
              encoding: previous.encoding,
              content,
              unchangedCount: !changes && !contractsChanged ? previous.count : undefined,
              countRules: JSON.stringify(desktopContentMetrics.rules),
            })
          : undefined;
        write = {
          kind: "snapshot",
          ...common,
          expectedRevision,
          expectedTitle,
          content,
          count: prepared?.count ?? getContentLength(content as import("slate").Descendant[]),
          comparedRevision: previous?.revision,
          changes:
            changes ??
            (prepared && contractsChanged !== undefined
              ? {
                  content: prepared.contentChanged,
                  contracts: contractsChanged,
                }
              : undefined),
        };
      }
      if (largePreparation) await yieldContentTask();
    } else {
      path = "state";
      write = { ...common, kind: "state", expectedRevision: head.revision };
    }
    stage = "commit";
    // 资源本地化后仍可能遇到独占安装。等待期间不能推进本轮快照的修订。
    if (!targetCurrent()) return;
    const ready = prepareReplicaWrite(database);
    if (ready) {
      await ready;
      if (!targetCurrent()) return;
    }
    const result =
      local &&
      write.checkpoint &&
      write.kind !== "snapshot" &&
      databaseModule.replicaIncludes(source.databaseName, "content_document_states")
        ? await projection.commitCheckpoint(write, () => {
            if (!targetCurrent()) throw new Error("投影期间正文会话已切换，原输入已保留");
          })
        : projection.commit(write);
    const changed = result.changed;
    writtenBlocks = result.writtenBlocks;
    const titles = result.titles;
    committed = true;
    stage = "acknowledge";
    const saved = projection.readHead();
    source.projectionRevision = saved.revision;
    session.projectedVersion = version;
    session.projectedStateHash = write.checkpoint?.hash ?? head.stateHash;
    const pendingNodes = session.projectionNodes;
    if (pendingNodes)
      for (const [id, changedAt] of pendingNodes)
        if (version && changedAt <= version.content) pendingNodes.delete(id);
    runtime.store.metadata(session.info);
    stage = "notify";
    // 会话改名绕过文章写命令，提交后仍需唤醒检索和脉络订阅。
    if (titles.some(entry => entry.channel === "article:updated"))
      databaseModule.notifyExternalWrite("update-article", source.databaseName);
    for (const entry of titles)
      runtime.broadcast(entry.channel, {
        databaseName: basename(database.name),
        [entry.field]: entry.id,
      });
    if (changed) {
      runtime.broadcast("content:updated", {
        databaseName: basename(database.name),
        contentId: source.contentId,
      });
      emitContentWritten(database, source.contentId, "update");
    }
    session.info.title = session.doc.getText("title").toString();
    if ((local || session.info.error?.startsWith("正文缓存尚未保存：")) && session.info.error) {
      session.info.error = undefined;
      runtime.changed(session);
    }
    if (version && session.projectionVersion)
      session.projectionDirty =
        version.content !== session.projectionVersion.content ||
        version.contracts !== session.projectionVersion.contracts ||
        version.state !== session.projectionVersion.state;
    reportContentSaveComplete(session, {
      path,
      changed,
      selectedBlocks,
      writtenBlocks,
      elapsedMs: Math.round(performance.now() - started),
      storageBefore,
      storageAfter: saved.formatVersion,
    });
  } catch (error) {
    session.projectionDirty = true;
    reportContentSaveIssue(session, stage, error, {
      elapsedMs: Math.round(performance.now() - started),
      committed,
      expectedRevision,
      actualRevision,
    });
    throw error;
  }
}
