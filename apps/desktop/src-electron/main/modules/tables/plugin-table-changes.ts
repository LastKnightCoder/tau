import type { ColumnDef } from "@tau/shared/database-types";
import { randomUUID } from "node:crypto";
import type { PluginChangesPage, PluginChangesQuery, PluginDataChange } from "@tau/plugins";
import { publicTableId, revision, tableContentVersion, type Db } from "./plugin-tables/model";
import { tableAccess, type TableScope } from "./plugin-table-access";

type Baseline = [id: string, digest: string, localId: number][];
type PendingPage = {
  baseline: Baseline;
  caughtUp: boolean;
  items: PluginDataChange[];
  mode: PluginChangesPage["mode"];
};

// 表行以整体 JSON 保存。这里读取已提交状态，原生编辑、同步和恢复共用一条补读路径。
function snapshot(db: Db): Baseline {
  const entries = db.prepare(
    "SELECT id,create_time,title,desc,desc_contracts,archived,pinned FROM database_item WHERE data_table_id=? ORDER BY id"
  );
  const views = db.prepare(
    "SELECT id,create_time,name,type,config,sort_order FROM data_table_views WHERE table_id=? ORDER BY id"
  );
  const values = new Map<number, string>();
  const links = new Map<number, number[]>();
  for (const row of db
    .prepare(`SELECT id,columns,rows FROM data_tables t WHERE ref_count>0
    AND NOT EXISTS(SELECT 1 FROM data_table_queries WHERE table_id=t.id) ORDER BY id`)
    .iterate() as Iterable<{ id: number; columns: string; rows: string }>) {
    const columns = JSON.parse(row.columns) as ColumnDef<{ targetTableId?: number }>[];
    const version =
      row.rows.includes('"detailContentId"') || columns.some(c => c.type === "rich-text")
        ? tableContentVersion(db, { columns, rows: JSON.parse(row.rows) })
        : "";
    values.set(
      row.id,
      revision(row.columns, row.rows, version, entries.all(row.id), views.all(row.id))
    );
    links.set(
      row.id,
      columns.flatMap(c =>
        c.type === "relation" && c.config?.targetTableId ? [Number(c.config.targetTableId)] : []
      )
    );
  }
  const identities = new Map([...values.keys()].map(id => [id, publicTableId(db, id)]));
  return [...identities].map(([id, key]) => {
    const related = new Set([id]);
    for (const source of related) for (const target of links.get(source) ?? []) related.add(target);
    return [
      key,
      revision([...related].map(target => [identities.get(target), values.get(target)])),
      id,
    ];
  });
}

function changes(previous: Baseline, current: Baseline) {
  const before = new Map(previous.map(([id, digest]) => [id, digest]));
  const previousIds = new Map(previous.map(([id, , localId]) => [localId, id]));
  const items: PluginDataChange[] = [];
  for (const [id, value, localId] of current) {
    // 多端离线为同一张旧表补齐身份后，首选引用可能变化，不能将别名切换报告为删除。
    const priorId = previousIds.get(localId);
    if (priorId && priorId !== id) throw new Error("PLUGIN_TABLE_RESET:history-replaced");
    if (before.get(id) !== value) items.push({ domain: "table", id, operation: "upsert" });
    before.delete(id);
  }
  for (const id of before.keys()) items.push({ domain: "table", id, operation: "delete" });
  return items;
}

export function tableChanges(
  db: Db,
  s: TableScope & { request: PluginChangesQuery }
): PluginChangesPage {
  const { cursor, limit = 50, domains } = s.request;
  if (
    domains.length !== 1 ||
    domains[0] !== "table" ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    throw new Error("数据库变化参数无效");
  return db.transaction((): PluginChangesPage => {
    const access = tableAccess(db, s);
    if (!access.can("tables:read")) throw new Error("PLUGIN_TABLE_PERMISSION:tables:read");
    const { binding } = access;
    let prior: PendingPage | undefined;
    if (cursor !== undefined) {
      const stored = db
        .prepare(
          "SELECT binding,payload FROM plugin_table_changes WHERE plugin_id=? AND checkpoint=?"
        )
        .get(s.pluginId, cursor) as { binding: string; payload: string } | undefined;
      if (!stored) throw new Error("PLUGIN_TABLE_RESET:history-expired");
      if (stored.binding !== binding) throw new Error("PLUGIN_TABLE_RESET:scope-changed");
      prior = JSON.parse(stored.payload);
    }
    const mode = prior?.items.length ? prior.mode : prior ? "changes" : "snapshot";
    let baseline = prior?.items.length ? prior.baseline : snapshot(db);
    const pending = prior?.items.length ? prior.items : changes(prior?.baseline ?? [], baseline);
    const items = pending.splice(0, limit);
    // 首轮分页结束时补上分页期间发生的变更，增量轮固定上界。
    let caughtUp = prior?.caughtUp ?? false;
    if (!pending.length && mode === "snapshot" && prior && !caughtUp) {
      caughtUp = true;
      const latest = snapshot(db);
      pending.push(...changes(baseline, latest));
      baseline = latest;
    }
    if (!items.length && !pending.length && prior && cursor)
      return { mode, items, cursor, checkpoint: cursor, hasMore: false };
    const next = randomUUID();
    db.prepare(
      "INSERT INTO plugin_table_changes(plugin_id,binding,checkpoint,payload) VALUES(?,?,?,?)"
    ).run(s.pluginId, binding, next, JSON.stringify({ baseline, items: pending, mode, caughtUp }));
    db.prepare(`DELETE FROM plugin_table_changes WHERE plugin_id=? AND id <=
      (SELECT id FROM plugin_table_changes WHERE plugin_id=? ORDER BY id DESC LIMIT 1 OFFSET 64)`).run(
      s.pluginId,
      s.pluginId
    );
    return {
      mode,
      items,
      cursor: next,
      hasMore: pending.length > 0,
      ...(!pending.length ? { checkpoint: next } : {}),
    };
  })();
}
