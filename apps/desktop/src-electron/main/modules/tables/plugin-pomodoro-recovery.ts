import type Database from "better-sqlite3";
import {
  localPomodoroCalendarPlan,
  materializePomodoroCalendarPlan,
} from "@tau/database-replication/main/pomodoro-calendar-plan";
import { readObject } from "@tau/db-schema/replication";
import ContentTable from "./content";
import Presets from "./pomodoro-preset";
import Sessions from "./pomodoro-session";
import Mapping from "./pomodoro-calendar-mapping";
import { insertPluginOperation } from "./plugin-operations";

type DB = Database.Database;
type Entity = "pomodoro-preset" | "pomodoro-session";
type Table = "pomodoro_presets" | "pomodoro_sessions" | "calendar_event";
function creation(db: DB, table: "contents" | "calendar" | "pomodoro_presets", id: unknown) {
  const found = db.prepare(`SELECT create_time FROM ${table} WHERE id=?`).get(id) as
    | { create_time: number }
    | undefined;
  if (!found) throw new Error("专注记录的关联资料不可用");
  return found.create_time;
}
function assertEvent(db: DB, id: unknown) {
  if (
    db
      .prepare(`SELECT 1 FROM calendar_event_note_link WHERE event_id=?
 UNION ALL SELECT 1 FROM calendar_event_exception WHERE event_id=? OR override_event_id=?`)
      .get(id, id, id)
  )
    throw new Error("此记录还有其他日历关联，请在番茄专注中处理");
}
export function deletePomodoroWithSnapshot(
  db: DB,
  pluginId: string,
  input: { action: "deleteSession" | "deletePreset"; id: number; confirmed?: boolean }
) {
  const session = input.action === "deleteSession";
  const table = session ? "pomodoro_sessions" : "pomodoro_presets";
  const row = readObject(db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(input.id));
  const segments = session
    ? Mapping.getEventsBySessionId(db, input.id).map(id => {
        assertEvent(db, id);
        const record = readObject(
          db.prepare("SELECT * FROM calendar_event_records WHERE id=?").get(id)
        );
        if (record.detail_content_id && !input.confirmed) throw new Error("POMODORO_CONFIRM_NOTES");
        return {
          record,
          calendarCreatedAt: creation(db, "calendar", record.calendar_id),
          contentCreatedAt: record.detail_content_id
            ? creation(db, "contents", record.detail_content_id)
            : null,
        };
      })
    : [];
  const deletionKey = session ? undefined : Presets.markDeleted(db, input.id);
  if (!session && !deletionKey) throw new Error("POMODORO_CONFLICT");
  insertPluginOperation(db, {
    pluginId,
    entity: session ? "pomodoro-session" : "pomodoro-preset",
    entityId: String(input.id),
    title: session ? new Date(Number(row.start_time)).toISOString() : String(row.name),
    payload: {
      row,
      deletionKey,
      segments,
      presetCreatedAt: session ? creation(db, "pomodoro_presets", row.preset_id) : null,
    },
  });
  if (session) Sessions.deleteSession(db, input.id);
  return null;
}

export function restorePomodoro(
  db: DB,
  entity: Entity,
  payload: string,
  operationId: number,
  insert: (db: DB, table: Table, row: Record<string, unknown>) => number
) {
  const snapshot = readObject(JSON.parse(payload));
  const row = readObject(snapshot.row);
  const table = entity === "pomodoro-preset" ? "pomodoro_presets" : "pomodoro_sessions";
  if (entity === "pomodoro-preset" && typeof snapshot.deletionKey === "string") {
    const { changes } = db
      .prepare(
        `UPDATE pomodoro_presets SET deletion_key=NULL,update_time=max(update_time+1,?)
       WHERE id=? AND create_time=? AND deletion_key=?`
      )
      .run(Date.now(), row.id, row.create_time, snapshot.deletionKey);
    if (!changes) throw new Error("原预设已变化");
    return Number(row.id);
  }
  if (db.prepare(`SELECT 1 FROM ${table} WHERE id=?`).get(row.id))
    throw new Error("原编号已被占用");
  if (entity === "pomodoro-preset") return insert(db, table, row);
  // 旧的物理删除快照可能已用新编号恢复，必须有同一预设的恢复凭据。
  const presets = db
    .prepare(
      `SELECT id FROM pomodoro_presets WHERE create_time=? AND (id=? OR id IN (
       SELECT json_extract(payload,'$.restoredRow.id') FROM plugin_operations
       WHERE entity='pomodoro-preset' AND entity_id=? AND restored_time IS NOT NULL
       AND json_extract(payload,'$.row.create_time')=?)) LIMIT 2`
    )
    .pluck()
    .all(snapshot.presetCreatedAt, row.preset_id, String(row.preset_id), snapshot.presetCreatedAt);
  if (presets.length !== 1 || !Array.isArray(snapshot.segments))
    throw new Error("原专注预设已变化");
  row.preset_id = presets[0];
  const ids = new Map<string, number>();
  const restoredRows = [];
  for (const value of snapshot.segments) {
    const segment = readObject(value);
    const event = readObject(segment.record);
    if (
      db
        .prepare(
          "SELECT 1 FROM calendar_event_records WHERE id=? UNION ALL SELECT 1 FROM pomodoro_calendar_mapping WHERE calendar_event_id=? UNION ALL SELECT 1 FROM calendar_event WHERE id=?"
        )
        .get(event.id, event.id, event.id) ||
      creation(db, "calendar", event.calendar_id) !== segment.calendarCreatedAt
    )
      throw new Error("原日历或专注时段已变化");
    if (event.detail_content_id) {
      if (creation(db, "contents", event.detail_content_id) !== segment.contentCreatedAt)
        throw new Error("原备注已变化");
      ContentTable.incrementRefCount(db, Number(event.detail_content_id));
    }
    const id = insert(db, "calendar_event", event);
    if (ids.has(String(event.id))) throw new Error("重复专注时段");
    ids.set(String(event.id), id);
    restoredRows.push({ table: "calendar_event_records", id, previousId: event.id });
  }
  const plan = localPomodoroCalendarPlan(row.calendar_plan as string | null);
  if (plan)
    row.calendar_plan = JSON.stringify(
      plan.map(span => {
        const eventId = ids.get(String(span.eventId));
        if (!eventId) throw new Error("专注时段已变化");
        return { ...span, eventId: String(eventId) };
      })
    );
  const id = insert(db, table, row);
  for (const eventId of ids.values()) Mapping.createMapping(db, id, eventId);
  materializePomodoroCalendarPlan(db, id);
  db.prepare(
    "UPDATE plugin_operations SET payload=json_set(payload,'$.segments',json('[]'),'$.restoredRows',json(?)) WHERE id=?"
  ).run(JSON.stringify(restoredRows), operationId);
  return id;
}
