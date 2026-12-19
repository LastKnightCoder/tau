import * as tauri from "./tauri";
import { replicaDiagnosticId } from "@tau/database-replication/diagnostics";
import type {
  HistoryPreparationHead,
  PreparationTrace,
  SavedHistoryHead,
} from "./content-history-preparation";
import { indexCacheRecoveryPage, prepareNodeResourceUpdate } from "@tau/collaboration";
import { priorLibraryResources } from "./library-content-resources";
import * as Y from "yjs";
import { NativeCacheRecovery } from "./cache-recovery";
import { assertContentWriteContext, type ContentWriteContext } from "./content-write-context";
import { hasContentWriters, flushContentWriters } from "./contentWriteCoordinator";
import { flushRetiredLocalContent } from "./localContentRetirement";
import { loadLocalContent, localContentCacheId, projectLocalContent } from "./load-local-content";
import { LocalContentCheckpoint } from "./local-content-checkpoint";
import { publishContentUpdate } from "../features/cards/contentSyncBus";
import { HistoryReplay } from "./history-replay";
import { parseInvokeError } from "./errors";

export type ContentPreparationResult =
  | {
      contentId: number;
      cacheId: string;
      status: "prepared" | "pending" | "deleted" | "shared";
      stateHash?: string;
      pending?: boolean;
    }
  | {
      contentId: number;
      cacheId?: string;
      status: "failed";
      error: string;
      trace: PreparationTrace;
      retryMs: number | null;
    };

/** 后台只保存缓存前缀的候选并确认提示，原日志、草稿和会话保持原样。 */
export async function prepareLocalContent(
  contentId: number,
  context: ContentWriteContext,
  checkScope?: () => void,
  cacheHint?: tauri.LocalCachePreparationEntry,
  legacyOriginalMissing = false,
  trace: PreparationTrace = { step: "read" },
  onArchived?: (head: HistoryPreparationHead) => void
): Promise<ContentPreparationResult> {
  const historyMode = onArchived ? "archive" : "complete";
  const check = () => {
    assertContentWriteContext(context);
    checkScope?.();
  };
  check();
  if (!Number.isSafeInteger(contentId) || contentId <= 0) throw new Error("内容 ID 不合法");
  let cacheId = cacheHint?.cacheId ?? "";
  try {
    const started = performance.now();
    const source = await tauri.getContentDetail(contentId);
    trace.readMs = Math.round(performance.now() - started);
    check();
    trace.step = "identity";
    if (!source.librarySourceId || !source.documentId) throw new Error("正文来源身份尚未建立");
    const library = source.librarySourceId,
      document = source.documentId;
    trace.documentHash = replicaDiagnosticId(document);
    cacheId = localContentCacheId(source, context);
    if (
      cacheHint &&
      (cacheHint.contentId !== contentId ||
        cacheHint.cacheId !== cacheId ||
        cacheHint.librarySourceId !== library ||
        cacheHint.documentId !== document ||
        cacheHint.createdAt !== source.createTime)
    )
      throw new Error("CONTENT_SOURCE_CONFLICT: 缓存准备项与当前正文身份不一致");
    if (hasContentWriters(library, document)) {
      trace.step = "editor";
      await tauri.readContentState(source, context);
      check();
      const writers = await flushContentWriters(library, document, source);
      check();
      const current = await tauri.getContentDetail(contentId);
      check();
      if (
        current.librarySourceId !== library ||
        current.documentId !== document ||
        current.createTime !== source.createTime
      )
        throw new Error("CONTENT_SOURCE_CONFLICT: 正文来源已变化，原输入已保留");
      trace.step = "history";
      const history =
        current.stateHash && !current.stateIntent && writers && !writers.pending
          ? await tauri.prepareContentHistory(context, current, trace, historyMode, check)
          : undefined;
      check();
      if (history?.prepared) onArchived?.(current);
      return {
        contentId,
        cacheId,
        status: current.stateHash && !current.stateIntent ? "prepared" : "pending",
        stateHash: current.stateHash ?? undefined,
        pending:
          !writers ||
          writers.pending ||
          !current.stateHash ||
          Boolean(current.stateIntent) ||
          !history?.prepared,
      };
    }
    const checkClosed = () => {
      check();
      if (hasContentWriters(library, document))
        throw new Error("CONTENT_SESSION_CHANGED: 编辑视图已接管正文，后台候选停止提交");
    };
    trace.step = "cache";
    const cacheStarted = performance.now();
    await flushRetiredLocalContent(JSON.stringify([context.database, context.version, cacheId]));
    checkClosed();
    const loaded = await loadLocalContent({
      source,
      context,
      cacheId,
      cacheMode: "read-only",
      legacyOriginalMissing,
      check: checkClosed,
      load: () => tauri.getContentDetail(contentId),
      project: projectLocalContent,
    });
    const checkpointStarted = performance.now();
    trace.cacheMs = Math.round(checkpointStarted - cacheStarted);
    trace.step = "checkpoint";
    let checkpoint: LocalContentCheckpoint | undefined;
    try {
      let cacheReceipt =
        loaded.cached && Object.freeze({ cacheId, cacheRevision: loaded.cached.revision });
      checkpoint = new LocalContentCheckpoint(loaded.doc, loaded.source, loaded.base, context, {
        assertActive: checkClosed,
        load: () => tauri.getContentDetail(contentId),
        read: detail => tauri.readContentState(detail, context),
        flush: async () => {
          checkClosed();
        },
        observed: async () => {
          checkClosed();
        },
        initialMetadata: loaded.metadata,
        paths: loaded.paths,
        recover: async (head, base) => {
          const revision = await loaded.recover(head, base);
          if (revision) cacheReceipt = Object.freeze({ cacheId, cacheRevision: revision });
          if (legacyOriginalMissing) {
            const retained = priorLibraryResources(head, base);
            const resources = await prepareNodeResourceUpdate(
              Y.encodeStateAsUpdate(loaded.doc),
              (reference, field) =>
                tauri.prepareLibraryResource(context, library, reference, field, true, retained),
              checkClosed
            );
            checkClosed();
            if (resources) Y.applyUpdate(loaded.doc, resources, "resource-preparation");
          }
        },
        hasDrafts: () => Boolean(loaded.cached?.inputDrafts.length),
      });
      const saved = await checkpoint.save(
        payload => tauri.updateContent({ ...payload, ...(cacheReceipt ? { cacheReceipt } : {}) }),
        { force: Boolean(cacheReceipt) }
      );
      checkClosed();
      trace.checkpointMs = Math.round(performance.now() - checkpointStarted);
      trace.step = "history";
      const history = await tauri.prepareContentHistory(
        context,
        saved,
        trace,
        historyMode,
        checkClosed
      );
      checkClosed();
      trace.step = "confirm-cache";
      const confirmed = cacheReceipt
        ? await tauri.confirmPreparedContentCache(context, saved, cacheReceipt)
        : true;
      checkClosed();
      if (history.prepared) onArchived?.(saved);
      publishContentUpdate({
        contentId,
        sourceId: "local-content-preparation",
        content: saved.content,
        count: saved.count,
        updateTime: saved.updateTime,
        document: saved,
      });
      return {
        contentId,
        cacheId,
        status: "prepared",
        stateHash: saved.stateHash ?? undefined,
        pending: checkpoint.dirty || !confirmed || !history.prepared,
      };
    } finally {
      checkpoint?.dispose();
      loaded.doc.destroy();
    }
  } catch (error) {
    check();
    const code = parseInvokeError(error).code;
    if (code === "CONTENT_NOT_FOUND") return { contentId, cacheId, status: "deleted" };
    if (code === "COLLABORATION_WRITE_REQUIRED") return { contentId, cacheId, status: "shared" };
    throw error;
  }
}

function historyKey(head: HistoryPreparationHead) {
  return JSON.stringify([
    head.librarySourceId,
    head.documentId,
    head.createTime,
    head.revision,
    head.stateHash,
  ]);
}

const historyInputErrors = new Set([
  "HISTORY_IDENTITY_MISMATCH",
  "HISTORY_REPLAY_INVALID",
  "HISTORY_PAYLOAD_INVALID",
  "HISTORY_DEPENDENCY_MISSING",
  "CONTENT_HISTORY_CAPACITY",
]);

interface PreparationRequest {
  entry?: tauri.LocalCachePreparationEntry;
  head?: SavedHistoryHead;
  recent?: boolean;
  needsSave?: boolean;
}

interface PreparationBatch {
  context: ContentWriteContext;
  check(): void;
  resourcesAttempted: Set<number>;
  preparedCaches: Set<string>;
  results: ContentPreparationResult[];
}

export class LocalContentPreparation {
  private after = 0;
  private cacheAfter = "";
  private recoveryAfter = "";
  private discoveryAfter = "";
  private context = "";
  private stopped = false;
  private busy = false;
  private idleDelay = 1000;
  private readonly changedIds = new Set<number>();
  private readonly replay = new HistoryReplay();
  private readonly blocked = new Map<
    number,
    { key: string; target: string; missingResource?: string }
  >();
  private waitingIds: number[] = [];
  private readonly resourceRetries = new Map<
    number,
    {
      key: string;
      recent: boolean;
      retryAt: number;
      delay: number;
    }
  >();
  private historyRevision = 0;
  private noticesAvailable = true;
  private readonly failures = new Map<number, { retryAt: number; delay: number }>();

  changed(contentId: number) {
    this.changedIds.add(contentId);
    this.blocked.delete(contentId);
    this.resourceRetries.delete(contentId);
    this.failures.delete(contentId);
    this.idleDelay = 1000;
  }
  retryWithoutNotices() {
    this.noticesAvailable = false;
    this.historyChanged(["*"]);
  }

  historyChanged(tables: readonly string[]) {
    if (
      !tables.some(table =>
        [
          "*",
          "content_history_versions",
          "content_history_resources",
          "document_history_entries",
          "document_history_payloads",
        ].includes(table)
      )
    )
      return;
    this.historyRevision++;
    for (const [id, item] of this.blocked) {
      if (!item.missingResource) this.blocked.delete(id);
    }
    this.idleDelay = 1000;
  }

  get hasChanges() {
    return this.changedIds.size > 0 || [...this.resourceRetries.values()].some(item => item.recent);
  }

  get nextDelay() {
    if (this.busy) return 1000;
    let delay = this.idleDelay;
    for (const id of this.changedIds) {
      const retry = this.failures.get(id);
      if (retry) delay = Math.min(delay, Math.max(1000, retry.retryAt - Date.now()));
    }
    for (const retry of this.resourceRetries.values()) {
      if (retry.recent) delay = Math.min(delay, Math.max(1000, retry.retryAt - Date.now()));
    }
    return delay;
  }
  private task?: Promise<ContentPreparationResult[]>;

  stop() {
    this.stopped = true;
    this.replay.stop();
  }

  private waitingResources(ids: number[]) {
    const waiting: Record<number, string> = {};
    for (const id of ids) {
      const missing = this.blocked.get(id)?.missingResource;
      if (missing) waiting[id] = missing;
    }
    return waiting;
  }

  private async readPendingPage(context: ContentWriteContext) {
    // 每轮只保留主库仍有缺口的等待项。分页按正文 ID 递增，跨桥只带本页可能命中的资源。
    if (!this.after)
      this.waitingIds = [...new Set([...this.blocked.keys(), ...this.resourceRetries.keys()])].sort(
        (a, b) => b - a
      );
    const limit = 4;
    const page = await tauri.readContentPreparationPage(context, {
      after: this.after,
      pendingOnly: true,
      waitingResources: this.waitingResources(this.waitingIds.slice(-limit)),
      limit,
    });
    while (this.waitingIds.length) {
      const id = this.waitingIds[this.waitingIds.length - 1];
      if (page.hasMore && id > page.after) break;
      this.waitingIds.pop();
      if (!page.contentIds.includes(id)) {
        this.blocked.delete(id);
        this.resourceRetries.delete(id);
      }
    }
    return page;
  }

  private async prepareResources(
    context: ContentWriteContext,
    check: () => void,
    archived: HistoryPreparationHead,
    head: SavedHistoryHead | undefined,
    recent: boolean,
    trace: PreparationTrace
  ): Promise<ContentPreparationResult | undefined> {
    const id = archived.contentId;
    const key = historyKey(archived);
    const retry = this.resourceRetries.get(id);
    const previous = this.blocked.get(id);
    const sameTarget =
      previous && previous.key === key && (!head || head.resourceTarget === previous.target);
    if (sameTarget && !head?.resourceArrived) {
      if (retry?.recent && retry.retryAt <= Date.now()) {
        this.resourceRetries.delete(id);
        this.resourceRetries.set(id, { ...retry, retryAt: Date.now() + retry.delay });
      }
      return;
    }
    if (!previous && retry?.key === key && retry.retryAt > Date.now()) return;
    // 普通分页可能先于定向重试发现到件。中途切后台时，保留原任务给收尾继续处理。
    const settle = () => {
      check();
      this.blocked.delete(id);
      this.resourceRetries.delete(id);
    };
    const revision = this.historyRevision;
    const defer = (delay: number) => {
      if (!this.changedIds.has(id))
        this.resourceRetries.set(id, {
          key,
          recent: recent || Boolean(retry?.recent && retry.key === key),
          delay,
          retryAt: Date.now() + delay,
        });
    };
    const detail = {
      contentId: id,
      cacheId: localContentCacheId(archived, context),
      stateHash: archived.stateHash ?? undefined,
    };
    try {
      const prepare = () =>
        tauri.prepareContentHistory(
          context,
          archived,
          trace,
          "resources",
          check,
          this.replay.calculate
        );
      let result = await prepare();
      // 连续编辑的清单与正文一起交给同步，换头、缺件或达到本轮预算时让出。
      for (let page = 1; page < 4 && recent && !result.prepared; page++) {
        if (this.changedIds.has(id) || !trace.resources?.versions) break;
        check();
        result = await prepare();
      }
      settle();
      if (!result.prepared) defer(1000);
      return { ...detail, status: "prepared", pending: !result.prepared };
    } catch (error) {
      settle();
      const { code, message } = parseInvokeError(error);
      const missingResource =
        code === "CONTENT_HISTORY_PENDING" && trace.resources?.stage === "commit"
          ? /^([a-f0-9]{64}):/.exec(message)?.[1]
          : undefined;
      const target =
        /\[target=([a-f0-9]{64})\]$/.exec(message)?.[1] ??
        trace.resources?.resourceTarget ??
        head?.resourceTarget;
      let delay: number | null = null;
      if (
        target &&
        (missingResource || (this.noticesAvailable && historyInputErrors.has(code))) &&
        revision === this.historyRevision &&
        !this.changedIds.has(id)
      ) {
        this.blocked.set(id, { key, target, missingResource });
        if (missingResource && (recent || retry?.recent)) defer(2000);
      } else {
        delay = Math.min(60_000, (retry?.delay ?? 2500) * 2);
        defer(delay);
      }
      return {
        ...detail,
        status: "failed",
        trace,
        retryMs: delay,
        error: missingResource ? code : error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async prepareOne(batch: PreparationBatch, id: number, options: PreparationRequest) {
    const { context, check, resourcesAttempted, preparedCaches, results } = batch;
    check();
    const { entry, head, recent = false, needsSave = !head } = options;
    const last = this.failures.get(id);
    const started = performance.now();
    const trace: PreparationTrace = { step: "read" };
    let archived: HistoryPreparationHead | undefined;
    let body: ContentPreparationResult | undefined;
    if (head) trace.documentHash = replicaDiagnosticId(head.documentId);
    if ((!last || Date.now() >= last.retryAt) && (needsSave || !head?.resourceTarget)) {
      try {
        if (needsSave || !head) {
          body = await prepareLocalContent(id, context, check, entry, false, trace, saved => {
            archived = saved;
          });
          if (body.status !== "failed") preparedCaches.add(body.cacheId);
        } else {
          const result = await tauri.prepareContentHistory(context, head, trace, "archive", check);
          check();
          if (result.prepared) archived = head;
          body = {
            contentId: id,
            cacheId: localContentCacheId(head, context),
            stateHash: head.stateHash,
            status: "prepared",
            pending: !result.prepared,
          };
        }
        if (
          !this.changedIds.has(id) &&
          (body.status === "pending" || (body.status === "prepared" && body.pending))
        ) {
          const delay = Math.min(30_000, (last?.delay ?? 1000) * 2);
          this.failures.set(id, { delay, retryAt: Date.now() + delay });
        } else this.failures.delete(id);
      } catch (error) {
        check();
        const delay = Math.min(60_000, (last?.delay ?? 2500) * 2);
        if (!this.changedIds.has(id)) this.failures.set(id, { delay, retryAt: Date.now() + delay });
        body = {
          contentId: id,
          cacheId: entry?.cacheId,
          status: "failed",
          trace: { ...trace, durationMs: Math.round(performance.now() - started) },
          retryMs: delay,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    // 新输入可能尚不能归档。旧版本的清单仍可按自身的来源与祖先摘要独立提交。
    const target = archived ?? (head?.resourceTarget ? head : undefined);
    let resources: ContentPreparationResult | undefined;
    if (target && !resourcesAttempted.has(id)) {
      resourcesAttempted.add(id);
      resources = await this.prepareResources(context, check, target, head, recent, trace);
    }
    trace.durationMs = Math.round(performance.now() - started);
    if (body?.status === "failed") {
      results.push(body);
      if (resources?.status === "failed") results.push(resources);
    } else if (resources?.status === "failed") results.push(resources);
    else if (body || resources) {
      if (trace.durationMs >= 50) console.info("[local-content] 后台准备耗时", trace);
      if (body) {
        if (
          body.status === "prepared" &&
          (resources?.pending || this.blocked.has(id) || this.resourceRetries.has(id))
        )
          body.pending = true;
        results.push(body);
      } else if (resources) results.push(resources);
    }
  }

  flush(context: ContentWriteContext, checkScope?: () => void, changedOnly = () => false) {
    if (this.task) return this.task;
    let scanning = false;
    const check = () => {
      if (this.stopped || (scanning && changedOnly()))
        throw new Error("CONTENT_SESSION_CHANGED: 正文后台准备已停止");
      assertContentWriteContext(context);
      checkScope?.();
    };
    const task = (async () => {
      check();
      const key = JSON.stringify(context);
      if (this.context !== key) {
        if (this.context) this.changedIds.clear();
        this.context = key;
        this.failures.clear();
        this.resourceRetries.clear();
        this.blocked.clear();
        this.discoveryAfter = "";
        this.after = 0;
        this.cacheAfter = "";
        this.recoveryAfter = "";
      }
      const results: ContentPreparationResult[] = [];
      const resourcesAttempted = new Set<number>();
      const preparedCaches = new Set<string>();
      const batch = { context, check, resourcesAttempted, preparedCaches, results };
      const prepare = (id: number, options: PreparationRequest) =>
        this.prepareOne(batch, id, options);
      // 已保存的正文可能只缺历史前缀证明，不一定还在任一待处理分页里。
      const attempted = new Set<number>();
      for (const id of [...this.changedIds]) {
        if (attempted.size >= 4) break;
        if ((this.failures.get(id)?.retryAt ?? 0) > Date.now()) continue;
        attempted.add(id);
        this.changedIds.delete(id);
        try {
          await prepare(id, { recent: true });
        } catch (error) {
          this.changedIds.add(id);
          throw error;
        } finally {
          if (this.changedIds.has(id)) this.failures.delete(id);
          else if (this.failures.has(id)) this.changedIds.add(id);
        }
      }
      // 本轮编辑的清单可以跨批次续做。按 ID 复核当前头，不重开正文或扫描其他历史。
      const due: number[] = [];
      for (const [id, retry] of this.resourceRetries) {
        if (due.length >= 4) break;
        if (retry.recent && retry.retryAt <= Date.now() && !attempted.has(id)) due.push(id);
      }
      if (due.length) {
        const page = await tauri.readContentPreparationPage(context, {
          resourceContentIds: due,
          limit: due.length,
          pendingOnly: true,
          waitingResources: this.waitingResources(due),
        });
        check();
        for (const id of due) {
          const head = page.history?.find(item => item.contentId === id);
          if (head?.resourceTarget && historyKey(head) === this.resourceRetries.get(id)?.key) {
            await prepare(id, { head, recent: true });
          } else this.resourceRetries.delete(id);
        }
      }
      // 短时收尾不启动缓存发现、全库历史分页和草稿恢复。
      if (changedOnly()) return results;
      scanning = true;
      const indexed = await indexCacheRecoveryPage(
        new NativeCacheRecovery(),
        this.discoveryAfter,
        4,
        check
      );
      check();
      this.discoveryAfter = indexed.hasMore ? indexed.after : "";
      const page = await this.readPendingPage(context);
      check();
      const cachePage = await tauri.readLocalCachePreparationPage(context, {
        after: this.cacheAfter,
        limit: 4,
      });
      check();
      const recoveryPage = await tauri.readLocalRecoveryPreparationPage(context, {
        after: this.recoveryAfter,
        limit: 4,
      });
      check();
      const inputs = [...cachePage.entries, ...recoveryPage.entries];
      const saved = new Map(page.history?.map(head => [head.contentId, head]));
      for (const id of page.contentIds) {
        const head = saved.get(id);
        if (attempted.has(id)) {
          if (head?.resourceTarget && !resourcesAttempted.has(id)) await prepare(id, { head });
          continue;
        }
        const needsSave =
          inputs.some(entry => entry.contentId === id) ||
          this.changedIds.has(id) ||
          (head &&
            !head.resourceTarget &&
            hasContentWriters(head.librarySourceId, head.documentId));
        await prepare(id, { head, needsSave: !head || needsSave });
      }
      for (const entry of inputs) {
        check();
        if (!preparedCaches.has(entry.cacheId)) await prepare(entry.contentId, { entry });
      }
      this.after = page.hasMore ? page.after : 0;
      this.cacheAfter = cachePage.hasMore ? cachePage.after : "";
      this.recoveryAfter = recoveryPage.hasMore ? recoveryPage.after : "";
      this.busy = Boolean(
        [...this.changedIds].some(id => !this.failures.has(id)) ||
        this.after ||
        this.cacheAfter ||
        this.recoveryAfter ||
        this.discoveryAfter
      );
      if (results.some(result => result.status === "prepared" && !result.pending))
        this.idleDelay = 1000;
      else if (!this.busy) this.idleDelay = Math.min(15_000, this.idleDelay * 2);
      return results;
    })().finally(() => {
      this.task = undefined;
    });
    this.task = task;
    return task;
  }
}
