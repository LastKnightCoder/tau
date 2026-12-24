/**
 * 笔记元信息队列（KL-053 / KL-054 / KL-055）：为卡片、文章、项目文档的正文生成 AI 元信息，写进主库 content_ai_meta。
 *
 * - 功能槽 contentMetadata 配上即处理全部、清空即停止；没有其他开关，进度只在设置页显示。
 * - 连库对账：清孤儿行，找出没有元信息、结构版本过低、或正文在上次生成之后改过的正文，按更新时间倒序处理。
 * - 增量：正文写入总线触发，静置 IDLE_MS 后再判断；协作投影每秒都发事件，这里只记最后写入时间。
 * - 正文改过不等于重算：纯文本 MinHash 相似度低于阈值才调模型，否则在索引库记下核对依据。
 * - 串行、每次一份；切库或换槽作废进行中的一轮；单份失败重试 2 次后跳过并记入 index_meta，下次连库再试。
 */

import { createHash } from "node:crypto";
import { prepareBackgroundReplicaWrite } from "./database-replication/managed";
import { createScopedModelTaskIdentity } from "@tau/ai/model-request";
import type Database from "better-sqlite3";
import { ipcMain } from "electron";
import log from "electron-log";
import type { Descendant } from "slate";
import {
  DIGEST_RECOMPUTE_THRESHOLD,
  contentPlainText,
  digestSimilarity,
  textDigest,
} from "@/entity/text-digest";
import type { ContentAiStatus } from "@/types/content-ai";
import type { PiSingleShotRequest } from "@/types/pi-llm";
import type { Module } from "../types/module";
import { onContentWritten } from "./content-events";
import databaseModule from "./database";
import { broadcastDatabaseChange } from "./database-notifications";
import PiAiRuntimeModule from "./pi-ai-runtime";
import userSettingModule from "./user-setting";
import {
  CONTENT_AI_SYSTEM_PROMPT,
  buildContentAiUserPrompt,
  parseContentAiOutput,
  type ContentAiKind,
} from "./content-ai-prompt";
import { resolveUsageSlot, type LlmRef, type SettingForLlmSlots } from "./llm-usage-slot";
import ContentAiMetaTable, {
  CONTENT_AI_META_CHANGED_EVENT,
  CONTENT_AI_META_SCHEMA_VER,
  type ContentAiMeta,
  contentTitles,
} from "./tables/content-ai-meta";
import ContentTable from "./tables/content";

export const CONTENT_AI_SLOT = "contentMetadata";
const FAILURES_META_KEY = "content_ai_failures";
/** 编辑静置多久再判断是否重算 */
export const IDLE_MS = 10 * 60_000;
const SWEEP_MS = 60_000;
/** 每份正文最多调用几次（首次 + 重试 2 次） */
const MAX_ATTEMPTS = 3;
/** 连续这么多份失败视为全局问题（密钥失效、断网、额度用尽），停掉本轮 */
const ABORT_AFTER_CONSECUTIVE_FAILURES = 5;
const NOTIFY_THROTTLE_MS = 2_000;
const MAX_FAILURE_RECORDS = 200;

const KIND_BY_RANK: ContentAiKind[] = ["card", "article", "project-item"];
const EMPTY_META = { title: "", summary: "", concepts: [], claims: [] };

/** 范围：卡片、未删文章、项目文档的正文；共用正文按 卡片 > 文章 > 项目文档 取一种身份 */
const scopeSql = (subset: boolean) => {
  const filter = subset ? " AND content_id IN (SELECT value FROM json_each(@ids))" : "";
  return `
  SELECT content_id, MIN(rank) AS rank FROM (
    SELECT content_id, 0 AS rank FROM cards WHERE content_id IS NOT NULL${filter}
    UNION ALL SELECT content_id, 1 FROM articles WHERE is_delete = 0 AND content_id IS NOT NULL${filter}
    UNION ALL SELECT content_id, 2 FROM project_item
      WHERE project_item_type = 'document' AND content_id IS NOT NULL${filter}
  ) GROUP BY content_id`;
};

interface Candidate {
  id: number;
  updateTime: number;
  count: number;
  rank: number;
  schemaVer: number | null;
  metaTime: number | null;
}

export interface ContentAiDatabases {
  mainDb: Database.Database;
  indexDb: Database.Database | null;
}

export interface ContentAiDeps {
  /** 当前库名对应的库；库未连接返回 null */
  databases(dbName: string): Promise<ContentAiDatabases | null>;
  complete(
    request: Omit<PiSingleShotRequest, "requestId">,
    signal: AbortSignal
  ): Promise<{ ok: boolean; text: string; error?: string }>;
  /** 元信息有变化（节流后调用）；contentIds 为这段时间内新写入元信息的正文 */
  notifyChanged(dbName: string, contentIds: number[]): void;
  sleep(ms: number): Promise<void>;
  now(): number;
}

type Outcome = "generated" | "checked" | "skipped" | "failed";

interface FailureRecord {
  contentId: number;
  error: string;
  at: number;
}

const yieldToEventLoop = () => new Promise<void>(resolve => setImmediate(resolve));

function listCandidates(mainDb: Database.Database, ids: number[]): Candidate[] {
  if (!ids.length) return [];
  const select = mainDb.prepare(`SELECT ct.id, ct.update_time AS updateTime, ct.count, s.rank,
      m.schema_ver AS schemaVer, m.update_time AS metaTime
    FROM (${scopeSql(true)}) s JOIN contents ct ON ct.id = s.content_id
    LEFT JOIN content_ai_meta m ON m.content_id = ct.id
    WHERE ct.count > 0`);
  return select.all({ ids: JSON.stringify(ids) }) as Candidate[];
}

/** 没有元信息、结构版本过低或正文在生成后改过，才检查本机依据。 */
export const needsWork = (candidate: Candidate) =>
  candidate.metaTime === null ||
  (candidate.schemaVer ?? 0) < CONTENT_AI_META_SCHEMA_VER ||
  candidate.updateTime > candidate.metaTime;

export function computeContentAiStatus(
  mainDb: Database.Database,
  configured: boolean,
  running: boolean
): ContentAiStatus {
  const { total, processed } = mainDb
    .prepare(`SELECT count(*) AS total,count(m.update_time) AS processed
    FROM (${scopeSql(false)}) s JOIN contents ct ON ct.id = s.content_id
    LEFT JOIN content_ai_meta m ON m.content_id = ct.id WHERE ct.count>0`)
    .get() as { total: number; processed: number };
  return { configured, running, total, processed };
}

function documentTitle(mainDb: Database.Database, kind: ContentAiKind, contentId: number): string {
  if (kind === "card") return "";
  const sql =
    kind === "article"
      ? `SELECT title FROM articles WHERE content_id = ? AND is_delete = 0 LIMIT 1`
      : `SELECT title FROM project_item WHERE content_id = ? AND project_item_type = 'document' LIMIT 1`;
  return (mainDb.prepare(sql).get(contentId) as { title: string | null } | undefined)?.title ?? "";
}

export class ContentAiQueue {
  private slot: LlmRef | null = null;
  private dbName: string | null = null;
  /** 切库、换槽、清空槽时自增；进行中的一轮发现代次变化即停止 */
  private generation = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private abort: AbortController | null = null;
  private pending = new Map<number, number>();
  private sweepTimer: NodeJS.Timeout | null = null;
  private notifyTimer: NodeJS.Timeout | null = null;
  private notifyDirty = false;
  private changedIds = new Set<number>();
  private lastNotifyAt = 0;
  private running = false;

  constructor(private readonly deps: ContentAiDeps) {}

  getSlot(): LlmRef | null {
    return this.slot;
  }

  isRunning(): boolean {
    return this.running;
  }

  /** 设置变化：槽从无到有、换模型、清空都作废当前一轮；配上即对账 */
  applySetting(setting: SettingForLlmSlots) {
    const next = resolveUsageSlot(setting, CONTENT_AI_SLOT);
    const same = next?.providerId === this.slot?.providerId && next?.modelId === this.slot?.modelId;
    if (same) return;
    this.slot = next;
    this.invalidate();
    if (!next) {
      this.pending.clear();
      this.stopSweep();
      log.info("[ContentAiQueue] 功能槽已清空，停止处理");
      return;
    }
    log.info(`[ContentAiQueue] 功能槽 ${next.providerId}/${next.modelId}`);
    if (this.dbName) this.scheduleReconcile(this.dbName);
  }

  onDatabaseConnected(dbName: string) {
    this.dbName = dbName;
    this.invalidate();
    this.pending.clear();
    if (this.slot) this.scheduleReconcile(dbName);
  }

  onContentWritten(dbName: string, contentId: number, action: string) {
    if (!this.slot || action === "delete" || dbName !== this.dbName) return;
    this.pending.set(contentId, this.deps.now());
    this.ensureSweep();
  }

  /** 到期（静置满 IDLE_MS）的正文交给串行链判断；测试与定时器共用 */
  sweep() {
    const now = this.deps.now();
    const due: number[] = [];
    for (const [id, at] of this.pending) {
      if (now - at >= IDLE_MS) due.push(id);
    }
    for (const id of due) this.pending.delete(id);
    if (this.pending.size === 0) this.stopSweep();
    if (due.length && this.slot && this.dbName) {
      const dbName = this.dbName;
      const generation = this.generation;
      this.enqueue(() => this.runRound(dbName, generation, due));
    }
  }

  /** 等串行链空闲（测试用） */
  idle(): Promise<unknown> {
    return this.chain;
  }

  private invalidate() {
    this.generation++;
    this.abort?.abort();
    this.abort = null;
  }

  private scheduleReconcile(dbName: string) {
    const generation = this.generation;
    this.enqueue(() => this.runRound(dbName, generation));
  }

  private enqueue(task: () => Promise<void>) {
    this.chain = this.chain
      .then(task)
      .catch(error => log.error("[ContentAiQueue] 任务失败", error));
  }

  private ensureSweep() {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => this.sweep(), SWEEP_MS);
    this.sweepTimer.unref?.();
  }

  private stopSweep() {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }

  private isStale(generation: number, mainDb: Database.Database) {
    return generation !== this.generation || !mainDb.open;
  }

  private async *candidates(mainDb: Database.Database, generation: number, ids?: number[]) {
    const tasks = (keys: number[]) =>
      listCandidates(mainDb, keys)
        .filter(needsWork)
        .sort((a, b) => b.updateTime - a.updateTime || b.id - a.id);
    if (ids) {
      yield* tasks(ids);
      return;
    }
    // 同钟正文可能横跨多页。显式分两段走更新时间和 rowid，避免反复跳过同钟前缀。
    const first = mainDb.prepare(
      "SELECT id, update_time FROM contents ORDER BY update_time DESC,id DESC LIMIT 128"
    );
    const next =
      mainDb.prepare(`SELECT id,update_time FROM contents WHERE update_time=@update_time AND id<@id
      UNION ALL SELECT id,update_time FROM contents WHERE update_time<@update_time
      ORDER BY update_time DESC,id DESC LIMIT 128`);
    type Cursor = { id: number; update_time: number };
    let after: Cursor | undefined;
    while (!this.isStale(generation, mainDb)) {
      const page = (after ? next.all(after) : first.all()) as Cursor[];
      yield* tasks(page.map(row => row.id));
      if (page.length < 128) return;
      after = page.at(-1);
      await yieldToEventLoop();
    }
  }

  /** ids 缺省为整库对账；给定时只判断这些正文 */
  private async runRound(dbName: string, generation: number, ids?: number[]) {
    const slot = this.slot;
    if (!slot || generation !== this.generation) return;
    const dbs = await this.deps.databases(dbName);
    if (!dbs || this.isStale(generation, dbs.mainDb)) return;
    const { mainDb, indexDb } = dbs;
    const startedAt = this.deps.now();
    if (!ids) {
      let removed = 0;
      let after: number | undefined;
      do {
        if (this.isStale(generation, mainDb)) return;
        const page = ContentAiMetaTable.orphanPage(mainDb, after);
        if (page.ids.length) {
          const preparation = prepareBackgroundReplicaWrite(mainDb);
          if (preparation) await preparation;
          if (this.isStale(generation, mainDb)) return;
          removed += ContentAiMetaTable.removeOrphans(mainDb, page.ids);
        }
        after = page.after;
        if (after !== undefined) await yieldToEventLoop();
      } while (after !== undefined);
      if (removed) log.info(`[ContentAiQueue] 清理孤儿元信息 ${removed} 行`);
    }
    const handled: number[] = [];
    const abort = new AbortController();
    this.abort = abort;
    const counts: Record<Outcome, number> = { generated: 0, checked: 0, skipped: 0, failed: 0 };
    let consecutiveFailures = 0;
    let stopped = false;
    const failures = new Map<number, FailureRecord>();
    try {
      for await (const task of this.candidates(mainDb, generation, ids)) {
        if (this.isStale(generation, mainDb)) {
          stopped = true;
          break;
        }
        if (!this.running) {
          this.running = true;
          this.requestNotify(dbName);
        }
        const result = await this.processOne(mainDb, indexDb, task, slot, generation, abort.signal);
        handled.push(task.id);
        counts[result.outcome]++;
        if (result.outcome === "failed") {
          failures.set(task.id, { contentId: task.id, error: result.error, at: this.deps.now() });
          if (++consecutiveFailures >= ABORT_AFTER_CONSECUTIVE_FAILURES) {
            log.warn(
              `[ContentAiQueue] 连续 ${consecutiveFailures} 份失败，停止本轮：${result.error}`
            );
            stopped = true;
            break;
          }
        } else {
          consecutiveFailures = 0;
          if (result.outcome === "generated") this.requestNotify(dbName, task.id);
        }
        await yieldToEventLoop();
      }
    } finally {
      if (this.abort === abort) this.abort = null;
      if (this.running) {
        this.running = false;
        this.requestNotify(dbName);
      }
    }
    if (!handled.length) return;
    if (indexDb?.open && generation === this.generation) {
      this.recordFailures(indexDb, failures, handled);
    }
    log.info(
      `[ContentAiQueue] ${ids ? "增量" : "对账"} db=${dbName} tasks=${handled.length} generated=${counts.generated} checked=${counts.checked} skipped=${counts.skipped} failed=${counts.failed} stopped=${stopped} elapsedMs=${this.deps.now() - startedAt}`
    );
  }

  private async processOne(
    mainDb: Database.Database,
    indexDb: Database.Database | null,
    task: Candidate,
    slot: LlmRef,
    generation: number,
    signal: AbortSignal
  ): Promise<{ outcome: Exclude<Outcome, "failed"> } | { outcome: "failed"; error: string }> {
    const current = listCandidates(mainDb, [task.id])[0];
    if (!current || !needsWork(current)) return { outcome: "skipped" };
    const content = ContentTable.getContentById(mainDb, task.id);
    if (!content) return { outcome: "skipped" };
    const kind = KIND_BY_RANK[current.rank] ?? "card";
    const body = content.content as Descendant[];
    const title = documentTitle(mainDb, kind, task.id);
    const text = contentPlainText(body);
    const existing = ContentAiMetaTable.get(mainDb, task.id);
    const receiptKey = "content_ai_check:" + task.id;
    const signature =
      existing &&
      createHash("sha256")
        .update(
          JSON.stringify([
            CONTENT_AI_META_SCHEMA_VER,
            DIGEST_RECOMPUTE_THRESHOLD,
            content.createTime,
            kind,
            title,
            existing,
          ])
        )
        .update(text)
        .digest("hex");
    if (
      signature &&
      indexDb?.open &&
      indexDb.prepare("SELECT 1 FROM index_meta WHERE key=? AND value=?").get(receiptKey, signature)
    )
      return { outcome: "checked" };
    const userPrompt = buildContentAiUserPrompt({ kind, title, content: body });
    const digest = textDigest(text);
    const remember = () => {
      if (signature && indexDb?.open)
        indexDb
          .prepare(`INSERT INTO index_meta(key,value,updated_at) VALUES(?,?,?)
          ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at
          WHERE index_meta.value IS NOT excluded.value`)
          .run(receiptKey, signature, this.deps.now());
    };
    const stillCurrent = () => {
      if (this.isStale(generation, mainDb)) return false;
      const next = listCandidates(mainDb, [task.id])[0];
      if (
        !next ||
        next.rank !== current.rank ||
        !needsWork(next) ||
        JSON.stringify(ContentAiMetaTable.get(mainDb, task.id)) !== JSON.stringify(existing)
      )
        return false;
      const latest = ContentTable.getContentById(mainDb, task.id);
      return (
        latest &&
        latest.createTime === content.createTime &&
        latest.updateTime === content.updateTime &&
        latest.revision === content.revision &&
        documentTitle(mainDb, kind, task.id) === title &&
        contentPlainText(latest.content) === text &&
        (kind === "card" ||
          buildContentAiUserPrompt({ kind, title, content: latest.content }) === userPrompt)
      );
    };
    const install = async (meta: ContentAiMeta, model: string) => {
      const pending = prepareBackgroundReplicaWrite(mainDb);
      if (pending) await pending;
      if (this.isStale(generation, mainDb)) return false;
      const version = mainDb.pragma("data_version", { simple: true });
      if (!stillCurrent()) return false;
      // 大正文在锁外比较，取得写锁时仍须拒绝另一连接抢先提交的结果。
      return mainDb
        .transaction(() => {
          if (version !== mainDb.pragma("data_version", { simple: true })) return false;
          ContentAiMetaTable.upsert(
            mainDb,
            { contentId: task.id, textDigest: digest, meta, model },
            this.deps.now()
          );
          return true;
        })
        .immediate();
    };
    if (!userPrompt) {
      // 没有文字（只有图片等）：记一行空元信息，进度能走满；之后加了文字，指纹相似度为 0 会重算
      if (
        existing?.schemaVer === CONTENT_AI_META_SCHEMA_VER &&
        existing.textDigest === digest &&
        existing.model === "" &&
        JSON.stringify(existing.meta) === JSON.stringify(EMPTY_META)
      ) {
        remember();
        return { outcome: "checked" };
      }
      return { outcome: (await install(EMPTY_META, "")) ? "checked" : "skipped" };
    }
    if (
      existing &&
      existing.schemaVer >= CONTENT_AI_META_SCHEMA_VER &&
      digestSimilarity(existing.textDigest, digest) >= DIGEST_RECOMPUTE_THRESHOLD
    ) {
      remember();
      return { outcome: "checked" };
    }

    let lastError = "";
    const taskIdentity = await createScopedModelTaskIdentity([
      mainDb.name,
      CONTENT_AI_SLOT,
      String(task.id),
    ]);
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      if (!stillCurrent()) return { outcome: "skipped" };
      const result = await this.deps.complete(
        {
          providerId: slot.providerId,
          task: taskIdentity,
          modelId: slot.modelId,
          system: CONTENT_AI_SYSTEM_PROMPT,
          messages: [{ role: "user", content: userPrompt }],
          ...(slot.thinkingLevel ? { thinking: slot.thinkingLevel } : {}),
          source: { feature: CONTENT_AI_SLOT, entityId: String(task.id) },
        },
        signal
      );
      if (this.isStale(generation, mainDb)) return { outcome: "skipped" };
      const meta = result.ok && !result.error ? parseContentAiOutput(result.text) : null;
      if (meta) {
        const saved = await install(meta, `${slot.providerId}/${slot.modelId}`);
        return { outcome: saved ? "generated" : "skipped" };
      }
      lastError = result.error || (result.ok ? "输出无法解析" : "模型请求失败");
      log.warn(`[ContentAiQueue] content=${task.id} 第 ${attempt} 次失败：${lastError}`);
      if (attempt < MAX_ATTEMPTS) await this.deps.sleep(1000 * attempt);
    }
    return { outcome: "failed", error: lastError };
  }

  /** 失败记录：本轮处理过的先移除，再写入本轮失败的；只留最近的若干条 */
  private recordFailures(
    indexDb: Database.Database,
    failures: Map<number, FailureRecord>,
    handled: number[]
  ) {
    try {
      const row = indexDb
        .prepare(`SELECT value FROM index_meta WHERE key = ?`)
        .get(FAILURES_META_KEY) as { value: string } | undefined;
      let records: FailureRecord[] = [];
      try {
        records = row?.value ? (JSON.parse(row.value) as FailureRecord[]) : [];
      } catch {
        records = [];
      }
      const handledSet = new Set(handled);
      const next = [
        ...records.filter(record => !handledSet.has(record.contentId)),
        ...failures.values(),
      ].slice(-MAX_FAILURE_RECORDS);
      if (!next.length && !records.length) return;
      indexDb
        .prepare(
          `INSERT INTO index_meta (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
        )
        .run(FAILURES_META_KEY, JSON.stringify(next), this.deps.now());
    } catch (error) {
      log.warn("[ContentAiQueue] 记录失败列表出错", error);
    }
  }

  /** 首轮可能每秒写一份：渲染端的失效节流到 NOTIFY_THROTTLE_MS 一次 */
  private requestNotify(dbName: string, contentId?: number) {
    this.notifyDirty = true;
    if (contentId !== undefined) this.changedIds.add(contentId);
    if (this.notifyTimer) return;
    const wait = Math.max(0, this.lastNotifyAt + NOTIFY_THROTTLE_MS - this.deps.now());
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      if (!this.notifyDirty) return;
      this.notifyDirty = false;
      this.lastNotifyAt = this.deps.now();
      const contentIds = [...this.changedIds];
      this.changedIds.clear();
      this.deps.notifyChanged(dbName, contentIds);
    }, wait);
    this.notifyTimer.unref?.();
  }
}

class ContentAiQueueModule implements Module {
  name = "content-ai-queue";

  async init() {
    const queue = new ContentAiQueue({
      databases: async dbName => {
        const mainDb = databaseModule.getDatabase(dbName);
        if (!mainDb?.open) return null;
        await databaseModule.ensureIndexDatabaseReady(dbName, "content-ai");
        return { mainDb, indexDb: databaseModule.getIndexDatabase(dbName) ?? null };
      },
      complete: (request, signal) => PiAiRuntimeModule.complete(request, signal),
      notifyChanged: (dbName, contentIds) => {
        if (contentIds.length && databaseModule.getCurrentDatabaseName() === dbName) {
          databaseModule.notifyExternalWrite(CONTENT_AI_META_CHANGED_EVENT);
        }
        broadcastDatabaseChange(CONTENT_AI_META_CHANGED_EVENT, dbName, { contentIds });
      },
      sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
      now: () => Date.now(),
    });
    ipcMain.handle("content-ai:status", async (): Promise<ContentAiStatus | null> => {
      const mainDb = databaseModule.getCurrentDatabase();
      if (!mainDb?.open) return null;
      return computeContentAiStatus(mainDb, queue.getSlot() !== null, queue.isRunning());
    });
    // 渲染端收到变更通知后按正文批量取新标题，原地补进卡片缓存，不整表重拉
    ipcMain.handle("content-ai:titles", async (_event, contentIds: unknown) => {
      const mainDb = databaseModule.getCurrentDatabase();
      if (!mainDb?.open || !Array.isArray(contentIds)) return {};
      return Object.fromEntries(contentTitles(mainDb, contentIds.map(Number), 0));
    });
    userSettingModule.onSettingChanged(({ newSetting }) => queue.applySetting(newSetting));
    databaseModule.onDatabaseConnected(dbName => {
      if (databaseModule.getCurrentDatabaseName() === dbName) queue.onDatabaseConnected(dbName);
    });
    onContentWritten(({ dbName, contentId, action }) =>
      queue.onContentWritten(dbName, contentId, action)
    );
    queue.applySetting(await userSettingModule.getSettingSnapshot());
    // 模块晚于首次连库初始化时补一次
    const current = databaseModule.getCurrentDatabase();
    if (current?.open) queue.onDatabaseConnected(databaseModule.getCurrentDatabaseName());
    log.info("[ContentAiQueue] Module initialized");
  }
}

export default new ContentAiQueueModule();
