import { BrowserWindow } from "electron";
import type Database from "better-sqlite3";
import {
  SOURCE_TYPES,
  readDocumentIdentity,
  validateNodeDocument,
  type CollaborationSession,
  type ContentSessionSnapshot,
  type ContentSessionTarget,
  type SourceBinding,
} from "@tau/collaboration";
import databaseModule from "../database";
import { prepareReplicaWrite } from "../database-replication/managed";
import ContentTable from "../tables/content";
import { ContentDocumentStateTable } from "../tables/content-document-state";
import { ContentDocumentIntents } from "../tables/content-document-intents";
import { rememberEditState } from "../collaboration/edit-state";
import { findContentTitle, registerContentSession } from "../collaboration/content-sessions";
import { localContentHistoryId } from "../collaboration/session-identity";
import { recoverContentDrafts } from "./recovery";
import { importClosedContentHistory } from "./closed-content-history";
import { reconcileContentState } from "./reconcile-content-state";
import { runContentJob, yieldContentTask } from "./preparation-worker";
import type { ContentOpenContext } from "./sharing";
import type { ContentDatabase, ContentSessionRuntime } from "./index";

export function open(
  runtime: ContentSessionRuntime,
  event: ContentOpenContext,
  target: ContentSessionTarget
) {
  return runtime.beginOpen(event, target);
}

export function openForDatabase(
  runtime: ContentSessionRuntime,
  db: Database.Database,
  contentId: number
) {
  const name = [...databaseModule.databases].find(([, connection]) => connection === db)?.[0];
  if (!name) throw new Error("资料库连接已变化，请重新打开正文");
  return runtime.open({ db, name }, { contentId });
}

export function resumeLocalOpen(
  runtime: ContentSessionRuntime,
  event: ContentOpenContext,
  target: ContentSessionTarget,
  check: () => void
) {
  return runtime.beginOpen(event, target, check);
}

export function beginOpen(
  runtime: ContentSessionRuntime,
  event: ContentOpenContext,
  target: ContentSessionTarget,
  parentCheck?: () => void
) {
  parentCheck?.();
  if (target.sourceType && !SOURCE_TYPES.includes(target.sourceType))
    throw new Error("不支持的内容来源，请升级客户端");
  if (!Number.isSafeInteger(target.contentId) || target.contentId <= 0)
    throw new Error("内容 ID 不合法");
  const binding = runtime.databaseForEvent(event);
  const { db, name } = binding;
  const windowId = "sender" in event ? BrowserWindow.fromWebContents(event.sender)?.id : undefined;
  return runtime.lifecycle.open(
    db,
    { databaseName: name, windowId },
    target.contentId,
    async active => {
      const check = () => {
        parentCheck?.();
        active();
        if (
          !db.open ||
          databaseModule.getDatabase(name) !== db ||
          runtime.databaseForEvent(event).db !== db
        )
          throw new Error("资料库已切换，请重新打开内容");
      };
      check();
      const snapshot = await runtime.openContent(event, target, binding, check);
      check();
      return snapshot;
    },
    parentCheck !== undefined
  );
}

export async function openContent(
  runtime: ContentSessionRuntime,
  event: ContentOpenContext,
  target: ContentSessionTarget,
  { db, name }: ContentDatabase,
  check: () => void
): Promise<ContentSessionSnapshot> {
  const verification = prepareReplicaWrite(db);
  if (verification) {
    await verification;
    check();
  }
  const { contentId } = target;
  const repository = runtime.storage.source(db, name, contentId);
  if (repository.shared()) return runtime.openSharedContent(event, target, check);
  const original = repository.head();
  if (!original) throw new Error("内容不存在");
  const checkSource = () => {
    check();
    const current = repository.head();
    if (
      !current ||
      current.createdAt !== original.createdAt ||
      (original.documentId && current.documentId !== original.documentId) ||
      (original.librarySourceId && current.librarySourceId !== original.librarySourceId)
    )
      throw new Error("正文在打开期间已变化，请重试");
    return current;
  };
  await repository.repair(checkSource);
  await yieldContentTask();
  checkSource();
  if (repository.shared()) return runtime.openSharedContent(event, target, check);

  const titles = await reconcileContentState(repository, checkSource, async state => {
    const observed = repository.head();
    if (!observed) throw new Error("正文已不存在");
    const cacheId = runtime.sessionId(db, contentId, observed.createdAt);
    const active = runtime.sessions.get(cacheId);
    const cached = active
      ? undefined
      : runtime.store.db.prepare("SELECT 1 FROM sessions WHERE id=?").get(cacheId)
        ? runtime.store.load(cacheId)
        : undefined;
    const saved = active ?? cached;
    if (!saved) return;
    const canonical = ContentDocumentStateTable.restore(state);
    try {
      const binding = saved.info.source,
        actual = readDocumentIdentity(saved.doc),
        expected = readDocumentIdentity(canonical);
      if (
        !binding ||
        saved.info.mode !== "local" ||
        binding.librarySourceId !== observed.librarySourceId ||
        binding.contentDocumentId !== observed.documentId ||
        binding.contentCreatedAt !== observed.createdAt ||
        actual.documentId !== expected.documentId ||
        actual.baselineId !== expected.baselineId ||
        actual.epoch !== expected.epoch
      )
        throw new Error("CONTENT_STATE_CONFLICT: 初始化锚与既有缓存基线不同，原缓存及输入已保留");
      await validateNodeDocument(saved.doc, expected, undefined, { allowLocalResources: true });
      check();
    } finally {
      canonical.destroy();
      cached?.doc.destroy();
    }
  });
  for (const entry of titles ?? [])
    runtime.broadcast(entry.channel, { databaseName: name, [entry.field]: entry.id });
  if (titles) await yieldContentTask();
  const head = checkSource();
  if (repository.shared()) return runtime.openSharedContent(event, target, check);

  const id = runtime.sessionId(db, contentId, head.createdAt);
  const historyId = localContentHistoryId({
    librarySourceId: head.librarySourceId,
    contentDocumentId: head.documentId ?? undefined,
  });
  if (head.documentId && historyId)
    importClosedContentHistory(
      db,
      runtime.store.db,
      runtime.store.history,
      head.documentId,
      historyId
    );
  const hasViews = () => [...runtime.views.values()].some(view => view.documentId === id);
  // 重新打开正文后的第一次编辑另开一条历史，不并入上次打开时的记录
  if (historyId && !hasViews()) runtime.store.history.seal(historyId);
  const matches = (source: SourceBinding, current: typeof head | undefined) =>
    current &&
    source.contentCreatedAt === current.createdAt &&
    (!source.librarySourceId || source.librarySourceId === current.librarySourceId) &&
    (!source.contentDocumentId || source.contentDocumentId === current.documentId);
  let session =
    runtime.sessions.get(id) ??
    runtime.restoreDemotion({ db, name }, id) ??
    runtime.loadCached(id, undefined, info => {
      if (info.mode === "local" && info.source && !matches(info.source, head))
        throw new Error("资料库或正文身份已变化");
    });
  const source = session?.info.source;
  let cacheRecovered = false;
  if (session) runtime.idleClosures.delete(session);
  if (session?.info.mode === "local" && source) {
    if (!matches(source, head)) {
      runtime.releaseReplacedSession(session);
      return runtime.openContent(event, target, { db, name }, check);
    }
    const recovered = session;
    const checkpoint = repository.checkpoint();
    if (checkpoint) {
      if (checkpoint.projectionRevision !== head.revision)
        throw new Error("正文检查点与主库投影尚未对齐，原日志已保留");
      const canonical = ContentDocumentStateTable.restore(checkpoint);
      try {
        await validateNodeDocument(canonical, undefined, undefined, { allowLocalResources: true });
        check();
        const current = readDocumentIdentity(session.doc),
          saved = readDocumentIdentity(canonical);
        if (
          current.documentId !== saved.documentId ||
          current.baselineId !== saved.baselineId ||
          current.epoch !== saved.epoch
        ) {
          runtime.releaseReplacedSession(session, "主库正文已有另一份协同基线，旧日志另行保全");
          return runtime.openContent(event, target, { db, name }, check);
        }
        const assertCurrent = () => {
          check();
          if (
            runtime.sessions.get(id) !== recovered ||
            recovered.info.source !== source ||
            repository.shared() ||
            repository.head()?.revision !== head.revision ||
            repository.checkpoint()?.hash !== checkpoint.hash
          )
            throw new Error("正文在恢复期间已变化，请重试");
        };
        assertCurrent();
        await runtime.contentUpdates().apply(
          session,
          {
            bytes: checkpoint.state.byteLength,
            build: async () => checkpoint.state,
            authoritative: true,
            history: false,
          },
          assertCurrent
        );
        assertCurrent();
        source.projectionRevision = head.revision ?? undefined;
        runtime.store.metadata(session.info);
      } finally {
        canonical.destroy();
      }
    }
    if (!hasViews() && !session.info.frozen) {
      if (
        runtime.contentState &&
        source.librarySourceId &&
        source.contentDocumentId &&
        source.projectionRevision === head.revision
      ) {
        cacheRecovered = await recoverContentDrafts(
          runtime.store,
          session,
          runtime.contentUpdates(),
          () => {
            try {
              check();
            } catch {
              return false;
            }
            if (
              runtime.sessions.get(id) !== recovered ||
              recovered.info.source !== source ||
              recovered.info.frozen ||
              !runtime.canRecoverInput(recovered) ||
              repository.shared()
            )
              return false;
            const latest = repository.head();
            return Boolean(
              matches(source, latest) &&
              latest?.revision === head.revision &&
              source.projectionRevision === head.revision
            );
          },
          checkpoint?.state
        );
      }
      check();
      if (repository.shared()) return runtime.openSharedContent(event, target, check);
      const latest = repository.head();
      if (
        runtime.sessions.get(id) !== session ||
        session.info.source !== source ||
        !matches(source, latest)
      )
        throw new Error("正文在打开期间已变化，请重试");
      if (
        latest?.revision &&
        source.projectionRevision !== latest.revision &&
        !hasViews() &&
        !session.info.frozen
      ) {
        // 先保全未投影输入，有修订冲突时再备份缓存并从主库重建。
        try {
          await runtime.project(session);
        } catch (error) {
          check();
          if (repository.shared()) return runtime.openSharedContent(event, target, check);
          if (runtime.sessions.get(id) !== session || session.info.source !== source)
            throw new Error("正文在打开期间已变化，请重试");
          if (repository.head()?.revision === source.projectionRevision) throw error;
          console.warn(`[collaboration] 正文 ${contentId} 的缓存落后于主库，已备份后按主库重建`);
          runtime.releaseReplacedSession(session, "主库在缓存之后被改写");
          return runtime.openContent(event, target, { db, name }, check);
        }
      }
    }
    check();
    if (repository.shared()) return runtime.openSharedContent(event, target, check);
    if (
      runtime.sessions.get(id) !== session ||
      session.info.source !== source ||
      !matches(source, repository.head())
    )
      throw new Error("正文在打开期间已变化，请重试");
  }
  if (!session) {
    const stored = repository.snapshot();
    if (!stored) throw new Error("CONTENT_FORMAT_UNSUPPORTED: 正文格式不受支持");
    if (!head.librarySourceId) throw new Error("正文缺少资料库来源身份");
    const source: SourceBinding = {
      ...target,
      databaseName: name,
      contentCreatedAt: head.createdAt,
      librarySourceId: head.librarySourceId,
      contentDocumentId: stored.documentId,
      projectionRevision: stored.revision,
    };
    const title = findContentTitle(db, contentId);
    const value = { title, content: stored.content, bannerBg: "", bannerPosition: "center" };
    const checkpoint = repository.checkpoint();
    if (checkpoint && checkpoint.projectionRevision !== stored.revision)
      throw new Error("正文检查点与主库投影尚未对齐，原数据已保留");
    const prepared =
      checkpoint ??
      (await runContentJob("initialize", {
        source: {
          sourceId: head.librarySourceId,
          documentId: stored.documentId,
          revision: stored.revision,
        },
        content: await runtime.assets.prepareLocalDocument(id, value, stored.contracts),
        contracts: stored.contracts,
      }));
    if (checkpoint) await runContentJob("inspect", checkpoint.state);
    checkSource();
    const doc = ContentDocumentStateTable.restore(prepared);
    try {
      if (prepared.state.byteLength >= 64 * 1024) {
        await yieldContentTask();
        check();
      }
      if (!checkpoint) {
        const ready = repository.prepareWrite();
        if (ready) await ready;
      }
      const latest = checkSource();
      if (repository.shared()) return runtime.openSharedContent(event, target, check);
      if (runtime.sessions.has(id)) return runtime.openContent(event, target, { db, name }, check);
      if (
        !matches(source, latest) ||
        latest.revision !== stored.revision ||
        repository.title() !== title ||
        ContentDocumentIntents.watermark(db, contentId) !== undefined ||
        repository.checkpoint()?.hash !== checkpoint?.hash
      )
        throw new Error("正文在打开期间已变化，请重试");
      const info: CollaborationSession = {
        id,
        mode: "local",
        source,
        title: doc.getText("title").toString(),
        ownerId: "local",
        role: "owner",
        status: "active",
        members: [],
        updatedAt: Date.now(),
        serverUrl: "",
        connection: "connected",
        pending: false,
        leaving: false,
      };
      if (!checkpoint)
        repository.commitCheckpoint({
          documentId: stored.documentId,
          expectedCreatedAt: head.createdAt,
          librarySourceId: head.librarySourceId,
          revision: stored.revision,
          checkpoint: prepared,
          expectedTitle: title,
        });
      runtime.store.create(info, doc, prepared.state);
      session = runtime.restore(info, doc);
      if (!checkpoint) rememberEditState(session, prepared.state);
    } finally {
      if (runtime.sessions.get(id)?.doc !== doc) doc.destroy();
    }
  }
  if (!cacheRecovered && !session.info.frozen && !session.info.leaving) {
    const opened = session,
      source = opened.info.source,
      checkpoint = repository.checkpoint();
    await runtime.recoverCache(
      opened,
      () => {
        check();
        if (
          runtime.sessions.get(id) !== opened ||
          opened.info.source !== source ||
          !source ||
          !matches(source, repository.head()) ||
          repository.shared()
        )
          throw new Error("正文在缓存恢复期间已变化，原材料保留");
      },
      checkpoint?.state
    );
  }
  if (session.info.source?.contentCreatedAt !== head.createdAt) throw new Error("原内容关联已变化");
  registerContentSession(db, contentId, session);
  ContentTable.ensureTaskIds(db, contentId);
  return {
    documentId: id,
    mode: session.info.mode || "shared",
    title: session.doc.getText("title").toString(),
    frozen: Boolean(session.info.frozen),
    source: session.info.source,
  };
}
