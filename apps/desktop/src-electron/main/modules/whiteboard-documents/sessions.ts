import { mergeBoardAliases, type WhiteboardResourceInput } from "./resource-references";
import { replicaDiagnosticId } from "@tau/database-replication/diagnostics";
import { sqlValue, canonicalJson } from "@tau/db-schema/replication";
import { readResourceAliases, type ResourceAlias } from "@tau/collaboration/replication";
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import * as Y from "yjs";
import {
  WhiteboardModel,
  readDocumentIdentity,
  DocumentWriteQueue,
  collectWhiteboardRelations,
  type DocumentProtocol,
  WHITEBOARD_LIMITS,
  assertWhiteboardBudget,
} from "@tau/collaboration";
import { alternateWhiteboardDatabaseName } from "@/types/whiteboard-document";
import type {
  WhiteboardDocumentOpen,
  WhiteboardDocumentReceipt,
  WhiteboardDocumentEvent,
} from "@/types/whiteboard-document";
import { drawingOperations, type AgentBoardRequest } from "../../../../shared/whiteboard-agent";
import { agentContracts, editAgentCandidate, identifyAgentBatch } from "./agent";
import { mindError, mindErrorDetails } from "../../../../shared/whiteboard-mindmap";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import {
  prepareReplicaWrite,
  replicaDatabaseBatch,
  replicaDatabaseProfile,
} from "../database-replication/managed";
import {
  WhiteboardJournal,
  journalKey,
  replacementLibraryNames,
  stateHash,
  type JournalDocument,
} from "./journal";
import {
  WhiteboardDocumentRepository,
  type WhiteboardRelationCounter,
} from "@tau/database-replication/main/whiteboard-repository";
import { activeRoom, seedRoom, type BoardBinding } from "./shared-origin";
import { IdleWhiteboardReclaims } from "./idle-reclaim";
import {
  loadWhiteboardCheckpoint,
  rememberValidatedCheckpoint,
  validatedCheckpoint,
  repairWhiteboardDocument,
  type CheckedCheckpoint,
} from "./repair";
import { dirname, join } from "node:path";
import { WhiteboardAppendWorker } from "./append-worker";
import {
  prepareAppend,
  prepareValidatedAppend,
  checkpointFacts,
  type PreparedAppend,
  type AppendInput,
} from "./prepare-append";
import type { PreparedProjection } from "@tau/database-replication/main/whiteboard-snapshot";
import { tmpdir } from "node:os";
import { setImmediate as yieldToMain } from "node:timers/promises";

/** 修复备份与日志同目录；内存日志（测试）落到系统临时目录 */
const journalDirectory = (journal: WhiteboardJournal) =>
  journal.db.memory ? join(tmpdir(), "tau-whiteboard-documents") : dirname(journal.db.name);

async function prepareDocumentAppend(
  input: AppendInput,
  session: Session
): Promise<PreparedAppend> {
  if (session.warmup) await session.warmup;
  if (
    input.state.byteLength < 128 * 1024 &&
    (session.db.memory || !replicaDatabaseProfile(session.db))
  ) {
    session.appendWorker?.dispose();
    session.appendWorker = undefined;
    return prepareAppend(input);
  }
  if (!session.appendWorker || session.appendWorker.isClosed)
    session.appendWorker = new WhiteboardAppendWorker();
  return session.appendWorker.prepare(input);
}

function resourceVersionReader(db: Database.Database) {
  const statements = [
    "SELECT total_changes()",
    "PRAGMA main.data_version",
    "PRAGMA main.schema_version",
    "PRAGMA temp.schema_version",
  ].map(sql => db.prepare(sql).safeIntegers().pluck());
  return () => statements.map(statement => statement.get()).join(":");
}

interface Session {
  personalKey?: string;
  draftGeneration?: string;
  value: JournalDocument;
  needsReclaim: boolean;
  db: Database.Database;
  shared: boolean;
  appendWorker?: WhiteboardAppendWorker;
  resourceVersion?: () => string;
  warmup?: Promise<void>;
  pendingProjection?: {
    value: JournalDocument;
    prepared: PreparedProjection;
    verified: JournalDocument;
  };
  uncleanRelease?: boolean;
  error?: string;
}
interface Lease {
  id: string;
  owner: number;
  viewId: string;
  key: string;
  pageId: string;
  seals: Set<string>;
}
function documentIdentity({
  databaseName,
  documentId,
  sourceId,
  baselineId,
  epoch,
}: JournalDocument) {
  return { databaseName, documentId, sourceId, baselineId, epoch };
}

function viewIdentity(session: Session) {
  const identity = documentIdentity(session.value);
  return session.draftGeneration === undefined
    ? identity
    : { ...identity, draftGeneration: session.draftGeneration };
}

function readDraftGeneration(db: Database.Database) {
  const value = db
    .prepare("SELECT value FROM schema_meta WHERE key='replica:rejoin'")
    .pluck()
    .get();
  if (value === undefined) return;
  if (typeof value !== "string" || !value) throw new Error("无法核对重配后的白板草稿归属");
  return value;
}

export class WhiteboardDocumentSessions {
  private sessions = new Map<string, Session>();
  private opening = new Map<string, Promise<Session>>();
  private readonly reclaims: IdleWhiteboardReclaims;
  private readonly resourceChecks = new WeakMap<JournalDocument, string>();
  private leases = new Map<string, Lease>();
  private queue = new DocumentWriteQueue(16 * 1024 * 1024);
  private pendingWrites = new Map<string, number>();
  private async run<T>(key: string, bytes: number, action: () => Promise<T>): Promise<T> {
    this.pendingWrites.set(key, (this.pendingWrites.get(key) ?? 0) + 1);
    try {
      return await this.queue.run(key, bytes, action);
    } finally {
      const count = (this.pendingWrites.get(key) ?? 1) - 1;
      if (count) this.pendingWrites.set(key, count);
      else this.pendingWrites.delete(key);
      this.evict(key);
    }
  }
  constructor(
    readonly journal: WhiteboardJournal,
    private readonly database: (name: string) => Database.Database | undefined,
    private readonly emit: (owner: number, event: WhiteboardDocumentEvent) => void = () => {},
    private readonly counts?: WhiteboardRelationCounter,
    private readonly projected: (
      databaseName: string,
      documentId: string,
      bodyOnly?: boolean
    ) => void = () => {},
    private readonly blocked: (
      databaseName: string,
      documentId: string,
      action?: "reclaim" | "shared-reclaim"
    ) => boolean = () => false,
    private readonly repairs = join(journalDirectory(journal), "repairs"),
    private readonly discarded = join(journalDirectory(journal), "discarded"),
    private readonly replicated: (name: string) => boolean = () => false,
    private readonly prepareResources: (
      db: Database.Database,
      documentId: string,
      state: WhiteboardResourceInput,
      pending?: Record<string, ResourceAlias>
    ) => Promise<Record<string, ResourceAlias>> = async () => ({}),
    private readonly external: (name: string, documentId: string) => boolean | BoardBinding = () =>
      false
  ) {
    this.reclaims = new IdleWhiteboardReclaims(
      journal,
      job =>
        job.db.open &&
        journal.db.open &&
        this.database(job.databaseName) === job.db &&
        !this.isActive(job.databaseName, job.documentId) &&
        !this.isActive(alternateWhiteboardDatabaseName(job.databaseName), job.documentId) &&
        !this.pendingWrites.has(job.key) &&
        !this.blocked(
          job.databaseName,
          job.documentId,
          job.confirmed ? "shared-reclaim" : "reclaim"
        ) &&
        !this.replicated(job.databaseName)
    );
  }
  private repository(name: string): WhiteboardDocumentRepository {
    const db = this.database(name);
    if (!db?.open) throw new Error("原数据库连接已关闭");
    return new WhiteboardDocumentRepository(db, name, this.counts);
  }
  private sessionRepository(session: Session): WhiteboardDocumentRepository {
    const repo = this.repository(session.value.databaseName);
    if (repo.db !== session.db) throw new Error("数据库连接代次已变化，旧会话禁止写入");
    return repo;
  }
  private connection(session: Session) {
    const repo = this.sessionRepository(session);
    const current = repo.read(session.value.documentId, session.value);
    if (session.personalKey) {
      const binding = this.external(session.value.databaseName, session.value.documentId);
      if (
        !current ||
        journalKey(current) !== session.personalKey ||
        typeof binding !== "object" ||
        binding.personalKey !== session.personalKey ||
        session.value.baselineId !== "room:" + binding.documentId
      )
        throw new Error("原白板共享身份已变化");
      return { repo, current };
    }
    if (
      !current ||
      current.sourceId !== session.value.sourceId ||
      current.baselineId !== session.value.baselineId ||
      current.epoch !== session.value.epoch
    )
      throw new Error("白板来源或代次已变化");
    return { repo, current };
  }
  private receipt(session: Session): WhiteboardDocumentReceipt {
    const { needsReclaim } = session;
    return {
      revision: session.value.revision,
      projectedRevision: session.value.projectedRevision,
      ...(needsReclaim ? { checkDraftsOnRelease: true } : {}),
      ...(session.error ? { error: session.error } : {}),
    };
  }
  private prepareSessionResources(session: Session, state: WhiteboardResourceInput) {
    if (session.personalKey) return Promise.resolve({});
    return this.prepareResources(
      session.db,
      session.value.documentId,
      state,
      this.journal.pendingResources(journalKey(session.value))
    );
  }
  private async project(
    session: Session,
    prepared?: PreparedProjection,
    bodyOnly = false,
    verified?: JournalDocument,
    preparedResources?: Record<string, ResourceAlias>
  ): Promise<void> {
    try {
      if (session.warmup) await session.warmup;
      const value = session.value;
      if (session.personalKey) {
        this.connection(session);
        if (value.projectedHash !== value.hash || value.projectedRevision !== value.revision) {
          this.journal.markProjected(value);
          session.value = {
            ...value,
            projectedHash: value.hash,
            projectedRevision: value.revision,
          };
        }
        session.error = undefined;
        return;
      }
      const pending = session.pendingProjection;
      if (pending && pending.value !== value) session.pendingProjection = undefined;
      if (!prepared && pending?.value === value) {
        prepared = pending.prepared;
        verified = pending.verified;
      }
      // 崩溃或投影失败后从日志重建同一候选需要的映射。
      const resources =
        preparedResources ??
        (value.hash !== value.projectedHash
          ? await this.prepareSessionResources(session, value.state)
          : {});
      const ready = prepareReplicaWrite(session.db);
      if (ready) await ready;
      if (!this.journal.db.open || session.value !== value)
        throw new Error("白板投影期间会话已变化，原日志保留");
      const previous = session.value.projectedRevision;
      const repo = this.sessionRepository(session);
      if (
        this.replicated(session.value.databaseName) &&
        !session.shared &&
        session.value.hash === session.value.projectedHash
      )
        repo.acknowledgeReplica(session.value);
      else {
        const additions = Object.keys(resources).length ? resources : undefined;
        if (prepared && verified && this.replicated(value.databaseName)) {
          await this.projectReplica(session, repo, prepared, verified, additions);
        } else if (additions) {
          repo.db.transaction(() => {
            mergeBoardAliases(repo.db, value.documentId, additions);
            repo.project(value, undefined, prepared, verified);
          })();
        } else repo.project(value, undefined, prepared, verified);
        if (additions)
          this.journal.clearPendingResources(journalKey(value), Object.keys(additions));
      }
      this.journal.markProjected(session.value);
      session.pendingProjection = undefined;
      session.value = {
        ...session.value,
        projectedRevision: session.value.revision,
        projectedHash: session.value.hash,
      };
      session.error = undefined;
      if (previous < session.value.revision) {
        try {
          this.projected(
            session.value.databaseName,
            session.value.documentId,
            bodyOnly && previous + 1 === session.value.revision
          );
        } catch {
          // 查询通知失败不能撤销已经提交的投影。
        }
      }
    } catch (error) {
      session.error = error instanceof Error ? error.message : String(error);
    }
  }
  private async projectReplica(
    session: Session,
    repo: WhiteboardDocumentRepository,
    prepared: PreparedProjection,
    verified: JournalDocument,
    resources?: Record<string, ResourceAlias>
  ) {
    const value = session.value;
    const now = Date.now();
    const stopPreview = new Error("白板关系或页面变动需要直接提交");
    const check = () => {
      if (session.value !== value || !this.journal.db.open)
        throw new Error("白板投影期间会话已变化");
      this.sessionRepository(session);
    };
    const commit = (preview?: boolean) => {
      check();
      if (resources) mergeBoardAliases(repo.db, value.documentId, resources);
      repo.project(value, undefined, prepared, verified, {
        now,
        stopPreview: preview ? stopPreview : undefined,
      });
    };
    try {
      let installed = false;
      if (session.appendWorker) {
        // 前两轮允许其他写入穿插。连续失效后在受管写入许可内重算，避免在主线程重放整板。
        for (let attempt = 0; attempt <= 2; attempt++) {
          try {
            installed = await session.appendWorker.project(
              repo.db,
              { document: value, projection: prepared, now, resources },
              check,
              attempt === 2
            );
            if (!installed && (attempt > 0 || session.pendingProjection?.value === value))
              throw new Error("REPLICA_PLAN_STALE");
            break;
          } catch (error) {
            if (!(error instanceof Error && error.message.startsWith("REPLICA_PLAN_STALE")))
              throw error;
            session.pendingProjection = { value, prepared, verified };
            if (attempt === 2) throw error;
            await prepareReplicaWrite(repo.db);
            check();
          }
        }
      }
      if (!installed) await replicaDatabaseBatch(repo.db, "whiteboard-checkpoint", commit);
    } catch (error) {
      if (error !== stopPreview) throw error;
      if (resources) repo.db.transaction(() => commit())();
      else commit();
    }
  }
  private notify(session: Session, update?: Uint8Array, origin?: Lease): void {
    for (const owner of new Set(
      [...this.leases.values()]
        .filter(lease => lease.key === journalKey(session.value))
        .map(lease => lease.owner)
    )) {
      try {
        this.emit(owner, {
          ...viewIdentity(session),
          ...this.receipt(session),
          ...(update ? { update } : {}),
          ...(origin?.owner === owner ? { originViewId: origin.viewId } : {}),
        });
      } catch {
        /* 通知失败不能撤销已经耐久接纳的更新。 */
      }
    }
  }
  private async mergeReplica(session: Session): Promise<boolean> {
    if (
      (session.shared && this.external(session.value.databaseName, session.value.documentId)) ||
      !this.replicated(session.value.databaseName)
    )
      return false;
    // 安装可能推进同一白板的修订，须从安装后的主库读取合并基线。
    const ready = prepareReplicaWrite(session.db);
    if (ready) await ready;
    const { current: observed } = this.connection(session),
      previous = session.value;
    if (
      (observed.revision === previous.projectedRevision &&
        observed.hash === previous.projectedHash) ||
      (observed.revision === previous.revision && observed.hash === previous.hash)
    )
      return false;
    const revision = Math.max(previous.revision, observed.revision) + 1;
    if (!Number.isSafeInteger(revision)) throw new Error("白板复制修订超出范围");
    const prepared = await prepareDocumentAppend(
      { identity: observed, state: previous.state, revision, update: observed.state },
      session
    );
    const { current } = this.connection(session);
    if (
      !this.journal.db.open ||
      session.value !== previous ||
      this.blocked(previous.databaseName, previous.documentId) ||
      current?.revision !== observed.revision ||
      current.hash !== observed.hash
    )
      throw new Error("复制白板在合入期间已变化，原日志保留");
    const baseline = new Y.Doc({ gc: false });
    const candidate = new Y.Doc({ gc: false });
    let update: Uint8Array;
    try {
      Y.applyUpdate(baseline, previous.state);
      Y.applyUpdate(candidate, prepared.projection.state);
      if (
        candidate.share.has("meta") !== baseline.share.has("meta") ||
        (candidate.share.has("meta") &&
          canonicalJson(readDocumentIdentity(candidate)) !==
            canonicalJson(readDocumentIdentity(baseline)))
      )
        throw new Error("白板共享基线已变化，原日志保留");
      update = Y.encodeStateAsUpdate(candidate, Y.encodeStateVector(baseline));
    } finally {
      baseline.destroy();
      candidate.destroy();
    }
    const next = this.journal.rebaseReplica(
      previous,
      observed,
      update,
      prepared.projection.state,
      prepared.retained
    );
    rememberValidatedCheckpoint(next.hash, {
      ...prepared.facts,
      emptyHolds: !prepared.retained.length,
    });
    session.needsReclaim = prepared.facts.needsReclaim;
    session.value = next;
    await this.project(session, prepared.projection);
    this.notify(session, update);
    return true;
  }
  async refreshReplica(databaseName: string, documents?: ReadonlySet<string>) {
    const results: {
      documentId: string;
      status: "merged" | "unchanged" | "failed";
      error?: string;
    }[] = [];
    for (const [key, session] of this.sessions) {
      if (
        session.value.databaseName.replace(/\.db$/, "") !== databaseName.replace(/\.db$/, "") ||
        (documents &&
          !session.error &&
          !documents.has(replicaDiagnosticId(session.value.documentId))) ||
        (session.shared && this.external(session.value.databaseName, session.value.documentId))
      )
        continue;
      try {
        const changed = await this.run(key, 0, async () => {
          const changed = await this.mergeReplica(session);
          if (!changed && session.error) await this.project(session);
          if (session.error) throw new Error(session.error);
          return changed;
        });
        results.push({
          documentId: session.value.documentId,
          status: changed ? "merged" : "unchanged",
        });
      } catch (error) {
        session.error = error instanceof Error ? error.message : String(error);
        this.notify(session);
        results.push({
          documentId: session.value.documentId,
          status: "failed",
          error: session.error,
        });
      }
    }
    return results;
  }
  installSharedCheckpoint(
    leaseId: string,
    owner: number,
    expected: WhiteboardDocumentOpen,
    confirmed: WhiteboardModel,
    recovery: WhiteboardModel | undefined,
    keepOriginal: boolean
  ) {
    const { lease, session } = this.require(leaseId, owner);
    const previous = session.value;
    if (
      !lease.seals.size ||
      !session.shared ||
      previous.revision !== expected.revision ||
      previous.hash !== previous.projectedHash ||
      previous.revision !== previous.projectedRevision ||
      journalKey(expected.identity) !== lease.key
    )
      throw new Error("原白板尚未完成保存确认");
    const { repo, current: stored } = this.connection(session);
    if (session.personalKey) {
      const identity = {
        ...documentIdentity(previous),
        epoch: this.journal.nextSharedEpoch(previous),
      };
      const copy = recovery && repo.create(randomUUID(), recovery, "board");
      seedRoom(this.journal, identity, Y.encodeStateAsUpdate(confirmed.doc));
      return copy?.documentId;
    }
    if (!stored || stored.hash !== previous.hash || stored.revision !== previous.revision)
      throw new Error("原白板保存修订已变化");
    const hash = stateHash(Y.encodeStateAsUpdate(confirmed.doc));
    const epoch = this.journal.nextSharedEpoch(previous);
    if (keepOriginal || !this.journal.prepareReclaim(previous, hash, epoch))
      this.journal.cancelReclaim(previous);
    return repo.db.transaction(() => {
      const resources = readResourceAliases([
        sqlValue(
          repo.db
            .prepare("SELECT resources FROM whiteboard_documents WHERE document_id=?")
            .pluck()
            .get(previous.documentId) as string
        ),
      ]);
      const copy = recovery && repo.create(randomUUID(), recovery, "board", resources);
      repo.installBaseline(
        confirmed,
        { documentId: previous.documentId, hash: previous.hash, epoch: previous.epoch },
        {
          documentId: previous.documentId,
          epoch,
          boardId: stored.boardId,
          pages: [],
        },
        previous.revision
      );
      return copy?.documentId;
    })();
  }

  async create(
    databaseName: string,
    documentId: string,
    state: Uint8Array,
    owner: "board" | "standalone"
  ): Promise<{ documentId: string; boardId: number | null; contentIds: number[] }> {
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(documentId) ||
      !["board", "standalone"].includes(owner)
    )
      throw new Error("白板创建参数无效");
    const repo = this.repository(databaseName);
    // 新建文档尚未发布，可直接在隔离实例上完成契约和容量检查。
    const model = await loadWhiteboardCheckpoint(state);
    try {
      if (this.repository(databaseName).db !== repo.db) throw new Error("创建期间切换了数据库连接");
      const resources = await this.prepareResources(repo.db, documentId, state);
      const ready = prepareReplicaWrite(repo.db);
      if (ready) await ready;
      if (this.repository(databaseName).db !== repo.db) throw new Error("创建期间切换了数据库连接");
      const created = repo.create(documentId, model, owner, resources);
      const emptyHolds = !collectWhiteboardRelations(model, true).length;
      const facts = checkpointFacts(model, state.byteLength);
      // 重试创建可能读回已继续编辑的文档，只有本次接纳的原始内容才能交接校验结果。
      if (created.creationHash === created.hash && created.state.length === state.byteLength)
        rememberValidatedCheckpoint(created.hash, { ...facts, emptyHolds });
      return {
        documentId,
        boardId: created.boardId,
        contentIds: (
          repo.db
            .prepare(
              "SELECT content_id FROM whiteboard_document_pages WHERE document_id=? AND visible=1 ORDER BY page_index"
            )
            .all(documentId) as { content_id: number }[]
        ).map(row => row.content_id),
      };
    } finally {
      model.dispose();
      model.doc.destroy();
    }
  }
  async open(
    databaseName: string,
    contentId: number,
    owner: number,
    viewId: string
  ): Promise<WhiteboardDocumentOpen> {
    if (
      !Number.isSafeInteger(contentId) ||
      contentId <= 0 ||
      typeof viewId !== "string" ||
      !viewId ||
      viewId.length > 128
    )
      throw new Error("白板会话目标无效");
    const repo = this.repository(databaseName);
    const checked = await this.heal(repo, contentId);
    let session: Session | undefined;
    let pageId: string;
    try {
      const mapping = repo.byPage(contentId);
      if (!mapping) throw new Error("白板页面尚未接入文档会话");
      pageId = mapping.pageId;
      const binding = this.external(databaseName, mapping.document.documentId);
      const room =
        typeof binding === "object" && binding.personalKey
          ? activeRoom(this.journal, mapping.document, binding)
          : undefined;
      const key = journalKey(room ?? mapping.document);
      session = this.sessions.get(key);
      if (!session) {
        let pending = this.opening.get(key);
        if (!pending) {
          pending = room
            ? this.restoreRoom(repo, room, journalKey(mapping.document))
            : this.restore(repo, mapping.document, checked);
          this.opening.set(key, pending);
        }
        try {
          session = await pending;
        } finally {
          if (this.opening.get(key) === pending) this.opening.delete(key);
        }
      }
    } finally {
      checked?.model.doc.destroy();
    }
    const key = journalKey(session.value);
    const existing = [...this.leases.values()].find(
      lease => lease.owner === owner && lease.viewId === viewId
    );
    try {
      this.connection(session);
      if (existing && existing.key !== key) throw new Error("视图身份不能跨文档复用");
    } catch (error) {
      // 让等待同一次恢复的其他视图先取得租约，再清理无人接管的文档及线程。
      queueMicrotask(() => this.evict(key));
      throw error;
    }
    const lease = existing ?? {
      id: randomUUID(),
      owner,
      viewId,
      key,
      pageId,
      seals: new Set<string>(),
    };
    if (lease.seals.size) throw new Error("视图正在关闭或切库");
    lease.pageId = pageId;
    this.leases.set(lease.id, lease);
    return {
      identity: viewIdentity(session),
      leaseId: lease.id,
      ...(this.replicated(databaseName) && !session.shared ? { coalesceUpdates: true } : {}),
      pageId: lease.pageId,
      state: new Uint8Array(session.value.state),
      ...this.receipt(session),
    };
  }
  private async restoreRoom(
    repo: WhiteboardDocumentRepository,
    value: JournalDocument,
    personalKey: string
  ): Promise<Session> {
    if (this.blocked(value.databaseName, value.documentId)) throw new Error("白板共享交接尚未完成");
    const model = await loadWhiteboardCheckpoint(value.state);
    try {
      const identity = readDocumentIdentity(model.doc);
      if (value.baselineId !== "room:" + identity.documentId) throw new Error("房间日志身份不一致");
      const session: Session = {
        value,
        personalKey,
        db: repo.db,
        shared: true,
        needsReclaim: false,
      };
      this.connection(session);
      await this.project(session);
      if (session.error) throw new Error(session.error);
      this.sessions.set(journalKey(value), session);
      return session;
    } finally {
      model.dispose();
      model.doc.destroy();
    }
  }
  private async restore(
    repo: WhiteboardDocumentRepository,
    source: NonNullable<ReturnType<WhiteboardDocumentRepository["read"]>>,
    checked?: CheckedCheckpoint
  ): Promise<Session> {
    if (this.blocked(source.databaseName, source.documentId))
      throw new Error("白板共享提交尚未完成，请重试");
    const key = journalKey(source);
    this.journal.finishReclaim(source, () => {
      const model = new WhiteboardModel(new Y.Doc({ gc: false }));
      try {
        Y.applyUpdate(model.doc, source.state);
        return {
          targets: collectWhiteboardRelations(model, true).map(ref => ref.target),
          replaceHolds: !model.doc.share.has("meta"),
        };
      } finally {
        model.doc.destroy();
      }
    });
    let cached: JournalDocument | null;
    try {
      cached = this.journal.load(key);
      if (cached && journalKey(cached) !== key) throw new Error("白板日志身份损坏");
    } catch (error) {
      // 读不出的本机日志：备份后丢弃，按主库重建（主库是权威，日志可重建）
      this.journal.quarantine(key, this.discarded, String(error));
      cached = null;
    }
    if (
      cached &&
      !this.replicated(source.databaseName) &&
      !(
        (source.revision === cached.projectedRevision && source.hash === cached.projectedHash) ||
        (source.revision === cached.revision && source.hash === cached.hash)
      )
    ) {
      // 与主库对不上的日志：主库已被别处改写（整库替换、同步下载），日志改动无法安全合入。
      // 备份后按主库打开；备份里保有日志全部字节，不静默丢失
      this.journal.quarantine(key, this.discarded, "主库快照与本机日志分叉");
      cached = null;
    }
    const value = cached ?? {
      ...source,
      projectedRevision: source.revision,
      projectedHash: source.hash,
    };
    // 只复用已完整校验且与实际选中检查点逐字节同摘要的事实。日志可能领先主库。
    assertWhiteboardBudget({ documentBytes: value.state.byteLength });
    const known = validatedCheckpoint(value.hash);
    const model =
      checked?.hash === value.hash
        ? checked.model
        : known && (cached || known.emptyHolds)
          ? undefined
          : await loadWhiteboardCheckpoint(value.state);
    try {
      if (this.repository(source.databaseName).db !== repo.db)
        throw new Error("恢复期间数据库连接已变化");
      const retained =
        model && !cached ? collectWhiteboardRelations(model, true).map(ref => ref.target) : [];
      const facts = model
        ? {
            ...checkpointFacts(model, value.state.length),
            emptyHolds: !cached && retained.length === 0,
          }
        : known;
      if (!facts) throw new Error("白板检查点尚未校验");
      if (!cached) this.journal.seed(value, retained);
      rememberValidatedCheckpoint(value.hash, facts);
      const session: Session = {
        value,
        db: repo.db,
        draftGeneration: readDraftGeneration(repo.db),
        shared: facts.shared,
        needsReclaim: facts.needsReclaim,
      };
      try {
        if (!(await this.mergeReplica(session))) await this.project(session);
        if (
          !session.shared &&
          !session.error &&
          !session.db.memory &&
          this.replicated(source.databaseName) &&
          replicaDatabaseProfile(session.db) &&
          !session.appendWorker
        ) {
          // 预热只读已校验的检查点。首屏可与之并行，首次写入仍与同一线程上的预热串行。
          const worker = new WhiteboardAppendWorker();
          session.appendWorker = worker;
          session.warmup = worker
            .project(session.db, { document: session.value, prime: true }, () =>
              this.sessionRepository(session)
            )
            .then(
              () => undefined,
              async () => {
                if (session.appendWorker === worker) {
                  session.appendWorker = undefined;
                  await worker.dispose();
                }
              }
            )
            .finally(() => {
              session.warmup = undefined;
            });
        }
      } catch (error) {
        session.appendWorker?.dispose();
        throw error;
      }
      this.sessions.set(key, session);
      return session;
    } finally {
      if (model && model !== checked?.model) model.doc.destroy();
    }
  }
  /** 页读取（white-board-content:get-by-id）前调用，与打开会话同一份检查点修复 */
  async healPage(databaseName: string, contentId: number): Promise<void> {
    if (!Number.isSafeInteger(contentId) || contentId <= 0) return;
    const checked = await this.heal(this.repository(databaseName), contentId);
    if (checked) {
      try {
        rememberValidatedCheckpoint(checked.hash, {
          ...checkpointFacts(checked.model, checked.bytes),
          emptyHolds: !collectWhiteboardRelations(checked.model, true).length,
        });
      } finally {
        checked.model.doc.destroy();
      }
    }
  }
  /** 打开前修复主库检查点（摘要不符、字节读不出）；有内存会话时以会话为准，不修复 */
  private async heal(
    repo: WhiteboardDocumentRepository,
    contentId: number
  ): Promise<CheckedCheckpoint | undefined> {
    const row = repo.db
      .prepare("SELECT document_id FROM whiteboard_document_pages WHERE content_id=?")
      .get(contentId) as { document_id: string } | undefined;
    if (!row) return;
    this.reclaims.cancel(repo.databaseName, row.document_id);
    const live = [...this.sessions.values()].some(
      session => session.value.documentId === row.document_id && session.db === repo.db
    );
    if (live || this.replicated(repo.databaseName)) return;
    return repairWhiteboardDocument(repo.db, row.document_id, this.repairs);
  }
  private heldLease(
    leaseId: string,
    owner: number,
    write = false
  ): { lease: Lease; session: Session } {
    const lease = this.leases.get(leaseId),
      session = lease && this.sessions.get(lease.key);
    if (!lease || lease.owner !== owner || !session) throw new Error("白板会话持有已失效");
    if (write && this.blocked(session.value.databaseName, session.value.documentId))
      throw new Error("白板共享提交尚未完成，旧代次禁止写入");
    if (write && lease.seals.size) throw new Error("白板视图已完成关闭屏障");
    return { lease, session };
  }
  private require(leaseId: string, owner: number, write = false) {
    const held = this.heldLease(leaseId, owner, write);
    this.connection(held.session);
    return held;
  }
  draftOwners(leaseId: string, owner: number) {
    const { lease } = this.require(leaseId, owner);
    return [...this.leases.values()]
      .filter(other => other.key === lease.key && other.id !== lease.id)
      .map(other => other.viewId);
  }
  async append(
    leaseId: string,
    owner: number,
    batchId: string,
    input: Uint8Array,
    source?: "renderer",
    originals?: ReturnType<typeof import("./resources").incomingInk>
  ): Promise<WhiteboardDocumentReceipt> {
    const { lease, session } = this.heldLease(leaseId, owner, true);
    if (
      typeof batchId !== "string" ||
      !batchId ||
      batchId.startsWith("agent:") ||
      batchId.length > 128 ||
      !(input instanceof Uint8Array) ||
      input.byteLength > WHITEBOARD_LIMITS.documentBytes
    )
      throw new Error("白板批次无效或超限");
    const update = new Uint8Array(input);
    return this.run(lease.key, update.byteLength + (originals?.bytes ?? 0), async () => {
      this.sessionRepository(session);
      await this.mergeReplica(session);
      if (this.blocked(session.value.databaseName, session.value.documentId))
        throw new Error("白板共享提交尚未完成");
      if (lease.seals.size) throw new Error("白板视图已经封存");
      if (this.journal.receipt(lease.key, batchId, update) !== null) {
        this.connection(session);
        originals?.confirm(session.db, session.value.documentId, this.journal, lease.key);
        await this.project(session);
        return this.receipt(session);
      }
      const { databaseName, documentId, sourceId, baselineId, epoch, revision, state } =
        session.value;
      const prepared = await prepareDocumentAppend(
        {
          identity: { databaseName, documentId, sourceId, baselineId, epoch },
          state,
          validatedHash: session.value.hash,
          revision: revision + 1,
          update,
        },
        session
      );
      const checkOriginals = () => {
        const current = this.heldLease(leaseId, owner, true);
        if (
          current.session !== session ||
          session.shared ||
          this.external(databaseName, documentId) ||
          session.value.revision !== revision ||
          session.value.epoch !== epoch
        )
          throw Error("白板手写原件所属会话已变化，已保留草稿");
      };
      if (originals) {
        checkOriginals();
        await originals.prepare(session.db, documentId, this.journal, lease.key, checkOriginals);
      }
      const resources = await this.prepareSessionResources(
        session,
        prepared.resources ?? prepared.projection.state
      );
      if (session.appendWorker) await yieldToMain();
      this.connection(session);
      if (
        session.value.revision !== revision ||
        session.value.epoch !== epoch ||
        lease.seals.size ||
        this.blocked(databaseName, documentId)
      )
        throw new Error("白板提交期间会话已变化");
      if (originals) checkOriginals();
      await this.commitCandidate(
        session,
        batchId,
        update,
        prepared,
        resources,
        source === "renderer" ? lease : undefined
      );
      return this.receipt(session);
    });
  }
  private async commitCandidate(
    session: Session,
    batchId: string,
    update: Uint8Array,
    prepared: PreparedAppend,
    resources: Record<string, ResourceAlias>,
    origin?: Lease
  ) {
    const { projection, retained, facts, bodyOnly } = prepared;
    const previous = session.value;
    const next = this.journal.append(previous, batchId, update, projection.state, retained);
    rememberValidatedCheckpoint(next.hash, { ...facts, emptyHolds: !retained.length });
    session.needsReclaim = facts.needsReclaim;
    session.value = next;
    // 日志事务已经完成，先让出主线程，再准备主库提交。
    if (session.appendWorker) await yieldToMain();
    await this.project(session, projection, bodyOnly, previous, resources);
    this.notify(session, update, origin);
  }
  async applyAgent(
    leaseId: string,
    owner: number,
    request: AgentBoardRequest,
    signal?: AbortSignal
  ) {
    let commitAttempted = false;
    let alreadySaved = false;
    try {
      const { lease } = this.require(leaseId, owner, true);
      if (request.domain === "mindmap" && request.pageId !== lease.pageId)
        mindError("PAGE_MISMATCH", "请求页面与当前写入租约不一致", {
          path: "target",
          expected: lease.pageId,
          actual: request.pageId,
          retry: "refresh_context",
          suggestion: "重新获取当前白板目标，不要复用其他页的句柄。",
        });
      const batch = identifyAgentBatch(request);
      const contracts = await agentContracts();
      return await this.run(lease.key, batch.bytes, async () => {
        const { session } = this.require(leaseId, owner, true);
        await this.mergeReplica(session);
        signal?.throwIfAborted();
        let revision = this.journal.agentReceipt(lease.key, batch.prefix, batch.batchId);
        alreadySaved = revision !== undefined;
        if (revision === undefined) {
          let operations = request.operations;
          if (request.domain === "mindmap") {
            for (const op of operations)
              if (op.kind === "delete" && op.beforeRevision !== session.value.revision)
                throw new Error("删除目标可能已变化，请重新读取");
          } else {
            const current = session.value.revision;
            if (
              (request.beforeRevision !== undefined && request.beforeRevision !== current) ||
              operations.some(
                op => op.beforeRevision !== undefined && op.beforeRevision !== current
              )
            )
              throw new Error(
                "白板修订不匹配，当前 revision=" + current + "，请重新读取目标后再修改"
              );
            operations = drawingOperations(operations, request.beforeRevision);
          }
          const doc = new Y.Doc({ gc: false });
          const candidate = new WhiteboardModel(doc);
          try {
            Y.applyUpdate(doc, session.value.state);
            const vector = Y.encodeStateVector(doc);
            let state: Uint8Array;
            try {
              await editAgentCandidate(
                candidate,
                { ...request, operations },
                batch.ids,
                contracts,
                {
                  reference: contentId =>
                    ContentIdentityTable.reference(session.db, "content", contentId),
                  resolve: entity => {
                    const id = ContentIdentityTable.resolve(session.db, entity);
                    if (id === null || entity.kind === "content") return id;
                    const tables: Partial<Record<typeof entity.kind, string>> = {
                      card: "cards",
                      article: "articles",
                      "project-item": "project_item",
                      "diary-moment": "diary_segments",
                    };
                    const table = tables[entity.kind];
                    if (!table) return null;
                    const row = session.db
                      .prepare(`SELECT content_id FROM ${table} WHERE id=?`)
                      .get(id) as { content_id: number | null } | undefined;
                    return row?.content_id ?? null;
                  },
                }
              );
              const previous = new WhiteboardModel(new Y.Doc({ gc: false }));
              try {
                Y.applyUpdate(previous.doc, session.value.state);
                state = await candidate.validateAndEncode(previous);
              } finally {
                previous.doc.destroy();
              }
            } catch (error) {
              if (request.domain !== "mindmap" || mindErrorDetails(error)) throw error;
              mindError(
                "CANDIDATE_VALIDATION_FAILED",
                error instanceof Error ? error.message : String(error),
                {
                  path: "operations",
                  suggestion:
                    "本批未提交。检查节点层级、契约、内容长度和文档容量；重新读取涉及的导图后修正。",
                  retry: "reread",
                }
              );
            }
            this.require(leaseId, owner, true);
            signal?.throwIfAborted();
            const resources = await this.prepareSessionResources(session, state);
            this.require(leaseId, owner, true);
            signal?.throwIfAborted();
            if (state.byteLength > WHITEBOARD_LIMITS.documentBytes) throw new Error("白板文档超限");
            const prepared = prepareValidatedAppend(
              session.value,
              session.value.revision + 1,
              candidate,
              state
            );
            commitAttempted = true;
            await this.commitCandidate(
              session,
              batch.batchId,
              Y.encodeStateAsUpdate(doc, vector),
              prepared,
              resources
            );
            revision = session.value.revision;
            alreadySaved = true;
          } finally {
            candidate.dispose();
            doc.destroy();
          }
        } else if (session.value.projectedRevision < revision) {
          await this.project(session);
          this.notify(session);
        }
        return {
          ...this.receipt(session),
          operationRevision: revision,
          ids: Object.fromEntries(batch.ids),
        };
      });
    } catch (error) {
      if (request?.domain !== "mindmap" || mindErrorDetails(error)) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (commitAttempted || alreadySaved)
        mindError(alreadySaved ? "PROJECTION_PENDING" : "WRITE_OUTCOME_UNKNOWN", message, {
          commitStatus: alreadySaved ? "saved" : "unknown",
          retry: "same_request",
          suggestion:
            "保留原 requestId、preconditions 和 operations 原样重试，恢复已有回执或投影；不要重新创建节点。",
        });
      const reused = message.includes("同一请求"),
        expired = /会话.*(失效|无效|关闭)|租约/.test(message),
        forbidden = /只读|权限/.test(message),
        limit = /超限|预算|容量/.test(message);
      mindError(
        reused
          ? "REQUEST_ID_REUSED"
          : expired
            ? "TARGET_EXPIRED"
            : forbidden
              ? "CANVAS_NOT_WRITABLE"
              : limit
                ? "BATCH_LIMIT_EXCEEDED"
                : "BATCH_REJECTED",
        message,
        {
          path: reused ? "requestId" : expired || forbidden ? "target" : "operations",
          retry:
            reused || limit
              ? "fix_arguments"
              : expired
                ? "refresh_context"
                : forbidden
                  ? "request_permission"
                  : "reread",
          ...(limit
            ? {
                expected: WHITEBOARD_LIMITS,
                actual: { operationCount: request.operations?.length },
              }
            : {}),
          suggestion: reused
            ? "相同 requestId 只能重试完全相同的原请求；修改操作或读前提后使用新的 requestId。"
            : expired
              ? "重新打开目标白板并获取目标句柄，再读取导图。"
              : forbidden
                ? "确认当前白板具有编辑权限后再操作。"
                : limit
                  ? "按分支缩小批次或内容大小，修正后使用新的 requestId；本批没有写入。"
                  : "本批未写入。根据原始原因检查参数或重新读取受影响导图，修正后使用新的 requestId。",
        }
      );
    }
  }
  async flush(leaseId: string, owner: number): Promise<WhiteboardDocumentReceipt> {
    const { lease, session } = this.require(leaseId, owner);
    return this.run(lease.key, 0, async () => {
      await this.mergeReplica(session);
      await this.project(session);
      this.notify(session);
      if (session.error) throw new Error(session.error);
      const receipt = this.receipt(session);
      if (this.journal.hasPendingResources(lease.key)) receipt.checkDraftsOnRelease = true;
      return receipt;
    });
  }
  resourceIdentity(leaseId: string, owner: number) {
    const { session } = this.heldLease(leaseId, owner);
    const { db } = this.sessionRepository(session);
    // 一次原件读取会反复校验租约。事务中的状态可能回滚，不能沿用或签发检查点核验结果。
    if (db.inTransaction) {
      this.connection(session);
      return documentIdentity(session.value);
    }
    // 同连接写入、其他连接提交、表结构变化和新日志版本均使整板核验失效。
    session.resourceVersion ??= resourceVersionReader(db);
    const version = session.resourceVersion();
    if (this.resourceChecks.get(session.value) !== version) {
      this.connection(session);
      this.resourceChecks.set(session.value, version);
    }
    return documentIdentity(session.value);
  }
  snapshot(leaseId: string, owner: number): WhiteboardDocumentOpen {
    const { lease, session } = this.require(leaseId, owner);
    return {
      identity: viewIdentity(session),
      leaseId,
      pageId: lease.pageId,
      state: new Uint8Array(session.value.state),
      ...this.receipt(session),
    };
  }
  async release(
    leaseId: string,
    owner: number,
    draftsDrained = false,
    confirmed?: DocumentProtocol
  ): Promise<void> {
    await this.flush(leaseId, owner);
    const { lease, session } = this.require(leaseId, owner);
    const { needsReclaim } = session;
    this.leases.delete(leaseId);
    const terminated = this.evict(lease.key);
    if (draftsDrained && !session.uncleanRelease && !this.sessions.has(lease.key))
      this.journal.clearPendingResources(lease.key);
    if (
      draftsDrained &&
      !lease.seals.size &&
      !session.uncleanRelease &&
      !this.sessions.has(lease.key) &&
      !session.personalKey &&
      (!session.shared || confirmed !== undefined) &&
      needsReclaim
    ) {
      this.reclaims.schedule(session.db, session.value, session.shared ? confirmed : undefined);
    }
    // 末个视图的释放回执应涵盖线程退出，避免下一轮重新打开时叠加旧堆。
    if (terminated) await terminated;
  }
  private evict(key: string) {
    const session = this.sessions.get(key);
    if (
      session &&
      !this.pendingWrites.has(key) &&
      !session.error &&
      ![...this.leases.values()].some(lease => lease.key === key)
    ) {
      const terminated = session.appendWorker?.dispose();
      this.sessions.delete(key);
      return terminated;
    }
  }
  holders(
    filter: { owner?: number; databaseName?: string } = {}
  ): { leaseId: string; owner: number; databaseName: string; scope: string }[] {
    return [...this.leases.values()].flatMap(lease => {
      const session = this.sessions.get(lease.key);
      if (!session) return [];
      if (filter.owner !== undefined && lease.owner !== filter.owner) return [];
      if (filter.databaseName && session.value.databaseName !== filter.databaseName) return [];
      return [
        {
          leaseId: lease.id,
          owner: lease.owner,
          databaseName: session.value.databaseName,
          scope: lease.key,
        },
      ];
    });
  }
  seal(leaseId: string, owner: number, requestId: string, sealed: boolean): void {
    const { lease } = this.require(leaseId, owner);
    if (sealed) lease.seals.add(requestId);
    else lease.seals.delete(requestId);
  }
  abandon(owner: number): void {
    for (const lease of [...this.leases.values()])
      if (lease.owner === owner) {
        const session = this.sessions.get(lease.key);
        if (session) session.uncleanRelease = true;
        this.leases.delete(lease.id);
        this.evict(lease.key);
      }
  }
  isActive(databaseName: string, documentId: string): boolean {
    return (
      [...this.sessions.values()].some(
        session =>
          session.value.databaseName === databaseName && session.value.documentId === documentId
      ) ||
      [...this.opening.keys()].some(key => {
        const identity = JSON.parse(key);
        return identity[0] === databaseName && identity[3] === documentId;
      })
    );
  }
  retire(databaseName: string, documentId: string): void {
    if (this.isActive(databaseName, documentId)) throw new Error("白板仍有活跃编辑，不能回收");
    const repo = this.repository(databaseName),
      stored = repo.read(documentId);
    if (!stored) return;
    const saved = this.journal.load(journalKey(stored));
    if (saved && (saved.hash !== stored.hash || saved.revision !== stored.revision))
      throw new Error("白板主库与日志不一致，不能回收");
    repo.db.transaction(() => {
      repo.retire(documentId);
      this.journal.retire(stored);
    })();
  }
  async flushDatabase(databaseName: string): Promise<void> {
    const repo = this.repository(databaseName);
    const rows = repo.db.prepare("SELECT document_id FROM whiteboard_documents").all() as {
      document_id: string;
    }[];
    for (const row of rows) {
      if (this.repository(databaseName).db !== repo.db) throw new Error("冲刷期间切换了数据库连接");
      await this.flushDocument(databaseName, row.document_id);
    }
  }
  async flushDocument(databaseName: string, documentId: string): Promise<void> {
    const repo = this.repository(databaseName),
      stored = repo.read(documentId);
    if (!stored) throw new Error("白板文档已不存在");
    const binding = this.external(databaseName, documentId);
    const room =
      typeof binding === "object" && binding.personalKey
        ? activeRoom(this.journal, stored, binding)
        : undefined;
    const key = journalKey(room ?? stored);
    await this.run(key, 0, async () => {
      let session = this.sessions.get(key);
      if (!session) {
        let pending = this.opening.get(key);
        if (!pending) {
          pending = room
            ? this.restoreRoom(repo, room, journalKey(stored))
            : this.restore(repo, stored);
          this.opening.set(key, pending);
        }
        try {
          session = await pending;
        } finally {
          if (this.opening.get(key) === pending) this.opening.delete(key);
        }
      }
      if (session.db !== repo.db) throw new Error("冲刷期间切换了数据库连接");
      await this.mergeReplica(session);
      await this.project(session);
      if (session.error) throw new Error(session.error);
      this.evict(key);
    });
  }
  async releaseDatabase(databaseName: string, owner?: number): Promise<void> {
    for (const view of this.holders({ databaseName, owner }))
      await this.release(view.leaseId, view.owner);
    for (const [key, session] of this.sessions)
      if (
        session.value.databaseName === databaseName &&
        ![...this.leases.values()].some(lease => lease.key === key)
      ) {
        await this.mergeReplica(session);
        await this.project(session);
        if (session.error) throw new Error(session.error);
        this.evict(key);
      }
  }
  /** 资料库文件被整体替换前调用：先排空关库流程已完成，这里只释放旧库的内存会话与本机日志。 */
  releaseLibrary(databaseName: string): number {
    const names = replacementLibraryNames(databaseName);
    const owned = [...this.sessions].filter(([, session]) =>
      names.includes(session.value.databaseName)
    );
    if (owned.some(([key]) => [...this.leases.values()].some(lease => lease.key === key)))
      throw new Error("白板仍在编辑，不能替换资料库");
    if (
      [...this.pendingWrites.keys(), ...this.opening.keys()].some(key =>
        names.includes(JSON.parse(key)[0])
      )
    )
      throw new Error("白板仍在保存，不能替换资料库");
    const released = this.journal.releaseLibrary(databaseName);
    for (const [key, session] of owned) {
      session.appendWorker?.dispose();
      this.sessions.delete(key);
    }
    return released;
  }
  detach(leaseId: string, owner: number): void {
    const lease = this.leases.get(leaseId);
    if (!lease || lease.owner !== owner) return;
    const session = this.sessions.get(lease.key);
    if (session) session.uncleanRelease = true;
    this.leases.delete(leaseId);
    this.evict(lease.key);
  }
  dispose(): void {
    this.reclaims.clear();
    for (const session of this.sessions.values()) {
      session.appendWorker?.dispose();
    }
    this.sessions.clear();
    this.leases.clear();
  }
}
