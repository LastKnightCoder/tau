import { pendingReplicaPreparation } from "../database-replication/managed";
import { CollaborationError, readDocumentIdentity } from "@tau/collaboration";
import * as Y from "yjs";
import { isLegacyResourcePreparation } from "./legacy-resources";
import { activationDiagnostics } from "../database-replication/activation-diagnostics";
import type { ContentDatabase, ContentSessionRuntime } from ".";
import { scheduleIdleClose } from "./removal";
import { recoverContentDrafts } from "./recovery";
import { prepareContentHistory, prepareInstalledHistory } from "./prepare-history";
import databaseModule from "../database";
import { ClosedCacheRecoveryDiscovery } from "./cache-recovery-discovery";
import { pendingContentHistorySql } from "@tau/database-replication/main/content-publication";
import { prepareReplicaSessionResources } from "./resource-preparation";
import { replicaWriteTask } from "../database-replication/write-diagnostics";
import { setImmediate } from "node:timers/promises";
import { ContentDocumentIntents } from "../tables/content-document-intents";
import { ContentDocumentStateTable } from "../tables/content-document-state";
import { yieldContentTask } from "./preparation-worker";

interface OversizedContent {
  documentId: string;
  revision: string;
  watermark?: string;
  retryAt: number;
}

const oversized = new WeakMap<ContentDatabase["db"], Map<number, OversizedContent>>();

// 每秒轮询不能反复重建超限正文。仅推迟同一连接、同一版本且没有新输入的后台初始化。
async function openForBackgroundInitialization(
  runtime: ContentSessionRuntime,
  binding: ContentDatabase,
  contentId: number,
  documentId: string,
  revision: string
) {
  const { db } = binding;
  const watermark = ContentDocumentIntents.watermark(db, contentId);
  const entries = oversized.get(db);
  const previous = entries?.get(contentId);
  if (
    previous?.documentId === documentId &&
    previous.revision === revision &&
    previous.watermark === watermark &&
    Date.now() < previous.retryAt
  )
    return;
  entries?.delete(contentId);
  try {
    return await runtime.open(binding, { contentId });
  } catch (error) {
    if (error instanceof CollaborationError && error.code === "DOCUMENT_TOO_LARGE") {
      const failures = oversized.get(db) ?? new Map<number, OversizedContent>();
      failures.set(contentId, { documentId, revision, watermark, retryAt: Date.now() + 60_000 });
      oversized.set(db, failures);
    }
    throw error;
  }
}

export type ContentPreparationResult =
  | {
      status: "prepared";
      contentId: number;
      documentId: string;
      revision: string;
      stateHash: string;
      pending: boolean;
    }
  | { status: "deleted" | "shared" | "pending"; contentId: number };

export interface ContentPreparationOptions {
  after?: number;
  limit?: number;
  check?: () => void;
  pendingOnly?: boolean;
  includeUnprepared?: boolean;
  prepareResources?: boolean;
}

/** 返回本轮已保存的检查点；异步保存期间的新输入仍属于下一轮。 */
export async function prepareContent(
  runtime: ContentSessionRuntime,
  binding: ContentDatabase,
  contentId: number,
  checkScope?: () => void,
  prepareResources = false,
  background = false
): Promise<ContentPreparationResult> {
  if (!Number.isSafeInteger(contentId) || contentId <= 0) throw new Error("内容 ID 不合法");
  const trace = activationDiagnostics();
  const { db, name } = binding;
  if (db.inTransaction) throw new Error("正文准备不能在业务事务内执行");
  const active = runtime.lifecycle.guard({ databaseName: name });
  const check = () => {
    checkScope?.();
    runtime.databaseForEvent(binding);
    active();
  };
  check();
  const repository = runtime.storage.source(db, name, contentId);
  const original = repository.head();
  if (!original) return { status: "deleted", contentId };
  if (repository.shared()) return { status: "shared", contentId };
  let session = runtime.findContent(name.replace(/\.db$/, ""), contentId);
  const assertCurrent = () => {
    check();
    const latest = repository.head();
    const source = session?.info.source;
    if (
      !latest ||
      latest.createdAt !== original.createdAt ||
      (original.documentId && latest.documentId !== original.documentId) ||
      (original.librarySourceId && latest.librarySourceId !== original.librarySourceId)
    )
      throw new Error("正文准备期间来源已变化，原输入已保留");
    if (
      session &&
      (!source ||
        source.contentCreatedAt !== latest.createdAt ||
        (source.librarySourceId && source.librarySourceId !== latest.librarySourceId) ||
        (source.contentDocumentId && source.contentDocumentId !== latest.documentId))
    )
      throw new Error("正文缓存对应旧来源，原输入及待处理意图已保留");
    if (
      session &&
      (runtime.activeSession(session.info.id) !== session ||
        session.info.frozen ||
        session.info.leaving ||
        runtime.draining.has(session))
    )
      throw new Error("正文会话正在关闭或已更换，原输入已保留");
  };
  const busy = () =>
    background &&
    (pendingReplicaPreparation(db) ||
      (session && (session.agentEditCount || runtime.projecting.has(session))));
  if (busy()) return { status: "pending", contentId };
  if (session) repository.checkpoint();
  const borrowed = Boolean(session);
  try {
    if (!session) {
      const { documentId, revision } = original;
      const opened =
        background &&
        !prepareResources &&
        documentId &&
        revision &&
        !ContentDocumentStateTable.exists(db, contentId)
          ? await openForBackgroundInitialization(runtime, binding, contentId, documentId, revision)
          : await runtime.open(binding, { contentId });
      check();
      if (!opened) return { status: "pending", contentId };
      if (opened.mode !== "local" || repository.shared()) return { status: "shared", contentId };
      session = runtime.requireSession(opened.documentId);
      if (background) {
        await yieldContentTask();
        assertCurrent();
      }
    }
    trace?.at("session-ready", {
      borrowed,
      frozen: !!session.info.frozen,
      leaving: !!session.info.leaving,
      draining: runtime.draining.has(session),
    });
    if (
      session.info.mode !== "local" ||
      session.info.frozen ||
      session.info.leaving ||
      runtime.draining.has(session)
    )
      return { status: "pending", contentId };
    assertCurrent();
    if (repository.shared()) return { status: "shared", contentId };
    if (borrowed) {
      const recovered = session;
      trace?.at("draft-recovery");
      const checkpoint = repository.checkpoint();
      const restored = await recoverContentDrafts(
        runtime.store,
        recovered,
        runtime.contentUpdates(),
        () => {
          assertCurrent();
          return (
            runtime.canRecoverInput(recovered) &&
            recovered.info.source?.projectionRevision === repository.head()?.revision
          );
        },
        checkpoint?.state
      );
      if (!restored) {
        trace?.at("cache-recovery");
        await runtime.recoverCache(session, assertCurrent, checkpoint?.state);
      }
    }
    trace?.at("resource-update");
    if (prepareResources) {
      if (
        isLegacyResourcePreparation(db) &&
        !databaseModule.replicaIncludes(name, "resource_blobs") &&
        /^local:[a-f0-9]{64}$/.test(readDocumentIdentity(session.doc).documentId)
      ) {
        const prior = repository.checkpoint();
        // 冷打开的缓存即使字节相同，也要在资源迁移前完成首次对账。
        if (
          session.projectionDirty ||
          !prior ||
          !Buffer.from(Y.encodeStateAsUpdate(session.doc)).equals(prior.state)
        )
          await runtime.project(session, assertCurrent);
      }
      await prepareReplicaSessionResources(runtime, session, assertCurrent, true);
    }
    if (busy()) return { status: "pending", contentId };
    trace?.at("projection");
    await runtime.project(session, assertCurrent);
    assertCurrent();
    if (repository.shared()) return { status: "shared", contentId };
    trace?.at("checkpoint");
    const head = repository.head();
    const checkpoint = repository.checkpoint();
    if (
      !head?.documentId ||
      !head.revision ||
      !checkpoint ||
      checkpoint.projectionRevision !== head.revision ||
      repository.pendingIntents().length
    ) {
      trace?.at("checkpoint-pending", {
        hasIdentity: !!head?.documentId,
        hasRevision: !!head?.revision,
        hasCheckpoint: !!checkpoint,
        revisionMatches: !!checkpoint && checkpoint.projectionRevision === head?.revision,
      });
      return { status: "pending", contentId };
    }
    if (busy()) return { status: "pending", contentId };
    trace?.at("history-reconcile");
    const historyPrepared = await prepareContentHistory(
      runtime,
      db,
      session,
      head.documentId,
      contentId,
      checkpoint,
      prepareResources ? assertCurrent : undefined
    );
    if (historyPrepared)
      trace?.at("content-confirm", {
        projectionDirty: !!session.projectionDirty,
        cacheWriteFailed: !!session.cacheWriteFailed,
      });
    return {
      status: "prepared",
      contentId,
      documentId: head.documentId,
      revision: head.revision,
      stateHash: checkpoint.hash,
      pending: Boolean(
        !historyPrepared ||
        session.projectionDirty ||
        session.cacheWriteFailed ||
        runtime.contentState.hasPendingDrafts(session.info.id)
      ),
    };
  } finally {
    if (session && !borrowed) scheduleIdleClose(runtime, session, check);
  }
}

export async function prepareContentPage(
  runtime: ContentSessionRuntime,
  binding: ContentDatabase,
  options: ContentPreparationOptions = {}
) {
  const after = options.after ?? 0;
  const limit = options.limit ?? 16;
  if (!Number.isSafeInteger(after) || after < 0) throw new Error("正文准备游标不合法");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64)
    throw new Error("正文准备批次超过预算");
  const active = runtime.lifecycle.guard({ databaseName: binding.name });
  const check = () => {
    options.check?.();
    runtime.databaseForEvent(binding);
    active();
  };
  check();
  if (binding.db.inTransaction) throw new Error("正文准备不能在业务事务内执行");
  const rows = binding.db
    .prepare(
      options.pendingOnly && options.includeUnprepared
        ? `SELECT content_id AS id FROM (
            SELECT content_id FROM content_document_intents
            UNION SELECT d.content_id FROM content_documents d LEFT JOIN content_document_states s ON s.content_id=d.content_id
              WHERE d.state_established=0 AND s.content_id IS NULL
            UNION SELECT s.content_id FROM content_document_states s LEFT JOIN content_document_history_receipts h USING(content_id)
              WHERE h.state_hash IS NOT s.state_hash
            UNION SELECT d.content_id FROM content_documents d WHERE ${pendingContentHistorySql}
            UNION SELECT d.content_id FROM content_documents d JOIN content_history_versions v USING(document_id)
              WHERE json_extract(v.metadata,'$.kind')='edit' AND json_extract(v.metadata,'$.sealed') IS NOT 1
            ${databaseModule.replicaIncludes(binding.name, "content_history_resources") ? "UNION SELECT d.content_id FROM content_documents d JOIN content_history_versions v USING(document_id) LEFT JOIN content_history_resources r ON r.version_id=v.id WHERE r.version_id IS NULL" : ""}
          ) WHERE content_id>? ORDER BY content_id LIMIT ?`
        : options.pendingOnly
          ? "SELECT DISTINCT content_id AS id FROM content_document_intents WHERE content_id>? ORDER BY content_id LIMIT ?"
          : "SELECT id FROM contents WHERE id>? ORDER BY id LIMIT ?"
    )
    .all(after, limit + 1) as { id: number }[];
  const results: (
    | ContentPreparationResult
    | { status: "failed"; contentId: number; error: string }
  )[] = [];
  const background = options.pendingOnly && options.includeUnprepared && !options.prepareResources;
  for (const { id } of rows.slice(0, limit)) {
    if (background && results.length) await setImmediate();
    check();
    if (options.pendingOnly && pendingReplicaPreparation(binding.db))
      return { results, after: results.at(-1)?.contentId ?? after, hasMore: true };
    const trace = activationDiagnostics();
    trace?.content(id);
    try {
      if (options.pendingOnly) {
        const session = runtime.findContent(binding.name.replace(/\.db$/, ""), id);
        if (session && (session.agentEditCount || runtime.projecting.has(session))) {
          results.push({ status: "pending", contentId: id });
          continue;
        }
      }
      const installed = background
        ? await prepareInstalledHistory(runtime, binding, id, check)
        : undefined;
      const result =
        installed ??
        (await prepareContent(
          runtime,
          binding,
          id,
          check,
          options.prepareResources,
          options.pendingOnly
        ));
      if (result.status === "pending" || (result.status === "prepared" && result.pending))
        trace?.blockedContent();
      results.push(result);
    } catch (error) {
      trace?.blockedContent(error);
      check();
      results.push({
        status: "failed",
        contentId: id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return {
    results,
    after: results.at(-1)?.contentId ?? after,
    hasMore: rows.length > limit,
  };
}

/** 持久意图才是重启后的任务来源；内存只保留分页位置和当前在途任务。 */
export class PendingContentPreparation {
  private readonly cursors = new WeakMap<ContentDatabase["db"], number>();
  private nextLibrary = 0;
  private task?: Promise<Awaited<ReturnType<typeof prepareContentPage>> | undefined>;

  private recovery?: ClosedCacheRecoveryDiscovery;

  constructor(private readonly runtime: ContentSessionRuntime) {}

  flush(
    databases: ReadonlyMap<string, ContentDatabase["db"]>,
    includeUnprepared: (name: string) => boolean = () => false
  ) {
    if (this.task) return this.task;
    const libraries = [...databases].filter(
      ([, db]) => db.open && !db.inTransaction && !pendingReplicaPreparation(db)
    );
    if (!libraries.length) return Promise.resolve(undefined);
    const library = libraries[this.nextLibrary % libraries.length];
    this.nextLibrary = (this.nextLibrary + 1) % libraries.length;
    const [name, db] = library;
    const recovery = (this.recovery ??= new ClosedCacheRecoveryDiscovery(this.runtime.store));
    const active = this.runtime.lifecycle.guard({ databaseName: name });
    const check = () => {
      this.runtime.databaseForEvent({ db, name });
      active();
    };
    const task = replicaWriteTask
      .run("content-preparation", async () => {
        await recovery.index(check);
        check();
        if (pendingReplicaPreparation(db)) return;
        const page = await this.runtime.prepareContentPage(
          { db, name },
          {
            pendingOnly: true,
            includeUnprepared: includeUnprepared(name),
            after: this.cursors.get(db),
            limit: 8,
            check,
          }
        );
        check();
        const prepared = new Set(page.results.map(result => result.contentId));
        for (const item of recovery.page(db)) {
          const { contentId } = item;
          if (prepared.has(contentId)) continue;
          await setImmediate();
          check();
          if (pendingReplicaPreparation(db)) return;
          const session = this.runtime.findContent(name.replace(/\.db$/, ""), contentId);
          if (session && (session.agentEditCount || !this.runtime.canRecoverInput(session)))
            continue;
          try {
            const result = await prepareContent(
              this.runtime,
              { db, name },
              contentId,
              check,
              false,
              true
            );
            check();
            const current = this.runtime.findContent(name.replace(/\.db$/, ""), contentId);
            if (!current || this.runtime.canRecoverInput(current))
              recovery.finish(db, item, result);
            page.results.push(result);
          } catch (error) {
            check();
            recovery.finish(db, item);
            page.results.push({
              status: "failed",
              contentId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        this.cursors.set(db, page.hasMore ? page.after : 0);
        return page;
      })
      .finally(() => {
        this.task = undefined;
      });
    this.task = task;
    return task;
  }
}
