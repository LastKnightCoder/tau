import type Database from "better-sqlite3";
import { prepareBackgroundReplicaWrite } from "../database-replication/managed";
import DataChangeEventsTable from "../tables/data-change-events";
import { resolveDocTaskSources } from "../doc-tasks/sources";
import { syncDocumentSchedules } from "./calendar";
import { documentScheduleTitles } from "./documents";

interface Link {
  content_created_at: number;
  task_id: string;
  title: string | null;
}

// 只用已提交正文。恢复中的来源暂时不可见时，没有删除待办的证据。
function reconcileDocumentSchedules(db: Database.Database, contentId: number) {
  const version = db.pragma("data_version", { simple: true });
  const links = db
    .prepare(
      `SELECT l.content_created_at,l.task_id,e.title FROM doc_task_calendar_link l
     LEFT JOIN calendar_event e ON e.id=l.calendar_event_id WHERE l.content_id=?`
    )
    .all(contentId) as Link[];
  if (!links.length) return false;
  const source = db
    .prepare(`SELECT s.create_time,s.content,c.content IS NULL AS segmented
      FROM content_snapshots s JOIN contents c ON c.id=s.id WHERE s.id=?`)
    .get(contentId) as { create_time: number; content: string; segmented: number } | undefined;
  if (!source) return;
  const current = links.filter(link => link.content_created_at === source.create_time);
  if (!current.length) return false;
  if (!resolveDocTaskSources(db, [contentId]).has(contentId)) return;
  const tree: unknown = JSON.parse(source.content);
  if (!Array.isArray(tree) || (!tree.length && source.segmented)) return;
  const titles = documentScheduleTitles(db, tree, new Set(current.map(link => link.task_id)));
  const changes = new Map<string, string | null>();
  for (const link of current) {
    const title = titles.get(link.task_id) ?? null;
    if (title === null || title !== link.title) changes.set(link.task_id, title);
  }
  if (!changes.size) return false;
  return db
    .transaction(() => {
      if (db.pragma("data_version", { simple: true }) !== version)
        throw new Error("正文安排核对期间资料库已变化");
      for (const [taskId, title] of changes)
        syncDocumentSchedules(
          db,
          {
            kind: "document",
            contentId,
            createdAt: source.create_time,
            taskId,
          },
          title
        );
      return true;
    })
    .immediate();
}

export class DocumentScheduleRecovery {
  private readonly pending = new Set<number>();
  private readonly failed = new Set<number>();
  private cursor?: number;
  private head?: number;
  private scheduled = false;

  constructor(
    private readonly db: Database.Database,
    private readonly active: () => boolean,
    private readonly notify: () => void
  ) {}

  enqueue(ids?: ReadonlySet<number>) {
    if (ids) {
      for (const id of ids) this.pending.add(id);
    } else {
      this.cursor = 0;
    }
    this.schedule();
  }

  // 业务日志按域保留，截断、重置或分组改名时按正文键分页补查。
  poll() {
    if (this.db.inTransaction) return;
    const version = this.db.pragma("data_version", { simple: true });
    const previous = this.head;
    const head = DataChangeEventsTable.head(this.db);
    if (
      previous === undefined ||
      previous > head ||
      (previous < head && previous < DataChangeEventsTable.floor(this.db, head))
    ) {
      this.enqueue();
    } else if (previous < head) {
      const rows = this.db
        .prepare(
          `SELECT domain,entity_id FROM data_change_log WHERE domain IN ('event','todo-list')
         AND seq>? AND seq<=? LIMIT 129`
        )
        .all(previous, head) as { domain: string; entity_id: string }[];
      if (rows.length > 128 || rows.some(row => row.domain === "todo-list")) this.enqueue();
      else if (rows.length) {
        const ids = rows.map(row => Number(row.entity_id.split(":")[0]));
        const linked = this.db
          .prepare(
            "SELECT DISTINCT content_id FROM doc_task_calendar_link WHERE calendar_event_id IN (SELECT value FROM json_each(?))"
          )
          .pluck()
          .all(JSON.stringify(ids)) as number[];
        this.enqueue(new Set(linked));
      }
    }
    // 独立连接可能在水位查询后裁掉尚未读取的记录，下一轮需从旧水位重查。
    if (this.db.pragma("data_version", { simple: true }) === version) this.head = head;
    this.schedule();
    if (this.failed.size) {
      this.enqueue(this.failed);
      this.failed.clear();
    }
  }

  private schedule() {
    if (this.scheduled || (!this.pending.size && this.cursor === undefined)) return;
    this.scheduled = true;
    setTimeout(() => void this.run(), 0);
  }

  private async run() {
    if (!this.active()) return;
    let id: number | undefined;
    try {
      if (this.cursor !== undefined && !this.pending.size) {
        const page = this.db
          .prepare(
            "SELECT DISTINCT content_id FROM doc_task_calendar_link WHERE content_id>? ORDER BY content_id LIMIT 32"
          )
          .pluck()
          .all(this.cursor) as number[];
        for (const key of page) this.pending.add(key);
        this.cursor = page.length < 32 ? undefined : page.at(-1);
      }
      id = this.pending.values().next().value;
      if (id !== undefined) {
        this.pending.delete(id);
        this.failed.delete(id);
        if (
          this.db.prepare("SELECT 1 FROM doc_task_calendar_link WHERE content_id=? LIMIT 1").get(id)
        ) {
          const preparing = prepareBackgroundReplicaWrite(this.db);
          if (preparing) await preparing;
          if (!this.active()) return;
          const changed = reconcileDocumentSchedules(this.db, id);
          if (changed === undefined) this.failed.add(id);
          else if (changed) this.notify();
        }
      }
    } catch (error) {
      if (id !== undefined) this.failed.add(id);
      console.error("[task-assistant] 正文安排联动失败", { contentId: id, error });
      if (id === undefined) {
        this.scheduled = false;
        return;
      }
    }
    this.scheduled = false;
    this.schedule();
  }
}
