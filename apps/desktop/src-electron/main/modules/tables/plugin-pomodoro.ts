import type Database from "better-sqlite3";
import type { Descendant } from "slate";
import type { PomodoroDataRequest } from "@/types/pomodoro";
import type { PomodoroHistoryQuery, PomodoroWrite } from "@tau/plugins/host";
import { getMarkdownText } from "../../services/content-conversion";
import ContentTable from "./content";
import Presets from "./pomodoro-preset";
import Sessions, { parsePomodoroSession, type PomodoroSessionRow } from "./pomodoro-session";
import { deletePomodoroWithSnapshot } from "./plugin-pomodoro-recovery";

type DB = Database.Database;
type Target = NonNullable<PomodoroHistoryQuery["target"]>;
export function checkPomodoroTarget(db: DB, target: Target) {
  const ok =
    target.kind === "todo"
      ? db
          .prepare("SELECT 1 FROM todo_item WHERE id=? AND create_time=?")
          .get(target.todoId, target.createdAt)
      : db
          .prepare(
            "SELECT 1 FROM calendar_event e WHERE id=? AND create_time=? AND NOT EXISTS(SELECT 1 FROM pomodoro_calendar_mapping WHERE calendar_event_id=e.id)"
          )
          .get(target.eventId, target.createdAt);
  if (!ok) throw new Error("专注目标不可用");
}

function history(db: DB, q: PomodoroHistoryQuery) {
  if (q.target) checkPomodoroTarget(db, q.target);
  const time = q.basis === "start" ? "start_time" : "end_time";
  return (
    db
      .prepare(`SELECT * FROM pomodoro_sessions WHERE end_time IS NOT NULL
 AND (@id IS NULL OR id=@id) AND (@preset IS NULL OR preset_id=@preset)
 AND (@cycle IS NULL OR cycle_id=@cycle) AND (@status IS NULL OR status=@status)
 AND (@todo IS NULL OR bound_todo_id=@todo) AND (@event IS NULL OR bound_event_id=@event
  OR (@linked=1 AND bound_todo_id=(SELECT coalesce(todo_item_id,(SELECT todo_item_id FROM todo_calendar_mapping WHERE calendar_event_id=@event LIMIT 1)) FROM calendar_event WHERE id=@event)))
 AND (@lower IS NULL OR ${time}>=@lower) AND (@upper IS NULL OR ${time}<@upper)
 AND (@at IS NULL OR (${time},id)<(@at,@key))
 ORDER BY ${time} DESC,id DESC LIMIT @size`)
      .all({
        id: q.id ?? null,
        preset: q.presetId ?? null,
        cycle: q.cycleId ?? null,
        status: q.status ?? null,
        todo: q.target?.kind === "todo" ? q.target.todoId : null,
        linked: q.includeLinkedTodo ? 1 : 0,
        event: q.target?.kind === "event" ? q.target.eventId : null,
        lower: q.from ?? null,
        upper: q.to ?? null,
        at: q.before ?? null,
        key: q.beforeId ?? null,
        size: q.limit,
      }) as PomodoroSessionRow[]
  ).map(parsePomodoroSession);
}

function conflict(): never {
  throw new Error("POMODORO_CONFLICT");
}
function write(db: DB, pluginId: string, active: number | undefined, input: PomodoroWrite) {
  if (input.action === "create") return Presets.create(db, input.input);
  if (input.action === "reorder") {
    const rows = Presets.list(db).filter(row => !row.archived);
    if (
      rows.map(row => `${row.id}:${row.createTime}:${row.updateTime}`).join(",") !==
        input.revision ||
      input.ids.length !== rows.length ||
      new Set(input.ids).size !== rows.length ||
      rows.some(r => !input.ids.includes(r.id))
    )
      conflict();
    Presets.reorder(db, { orderedIds: input.ids });
    return null;
  }
  const isSession = input.action === "duration" || input.action === "deleteSession";
  const row = isSession ? Sessions.getById(db, input.id) : Presets.getById(db, input.id);
  if (!row || input.revision !== `${row.createTime}:${row.updateTime}`) conflict();
  switch (input.action) {
    case "duration":
      return Sessions.updateSession(db, { sessionId: input.id, focusMs: input.focusMs });
    case "update":
      return Presets.update(db, { ...input.patch, id: input.id });
    case "archive":
      if (input.archived && active === input.id) conflict();
      Presets.archive(db, { id: input.id, archived: input.archived });
      return Presets.getById(db, input.id);
    case "deletePreset":
      if (
        active === input.id ||
        !("archived" in row && row.archived) ||
        db.prepare("SELECT 1 FROM pomodoro_sessions WHERE preset_id=?").get(input.id)
      )
        conflict();
      return deletePomodoroWithSnapshot(db, pluginId, input);
    case "deleteSession":
      return deletePomodoroWithSnapshot(db, pluginId, input);
  }
}

export function pluginPomodoroData(
  db: DB,
  pluginId: string,
  active: number | undefined,
  request: PomodoroDataRequest
) {
  switch (request.action) {
    case "presets":
      return Presets.list(db);
    case "history":
      return history(db, request.query);
    case "write":
      return db.transaction(() => write(db, pluginId, active, request.write)).immediate();
    case "notes":
      return Sessions.listNotes(db, request);
    case "note": {
      const row = db
        .prepare(`SELECT r.detail_content_id AS id FROM calendar_event_records r
   JOIN pomodoro_calendar_mapping m ON m.calendar_event_id=r.id JOIN pomodoro_sessions s ON s.id=m.pomodoro_session_id
   WHERE s.id=? AND r.id=? AND r.detail_content_id>0`)
        .get(request.sessionId, request.noteId) as { id: number } | undefined;
      const snapshot = row && ContentTable.getContentById(db, row.id);
      if (!snapshot) throw new Error("专注备注不可用");
      return getMarkdownText(snapshot.content as Descendant[], snapshot.contracts);
    }
    case "target": {
      const event = request.eventId !== undefined;
      const id = request.eventId ?? request.todoId;
      const row = db
        .prepare(
          event
            ? "SELECT create_time FROM calendar_event WHERE id=?"
            : "SELECT create_time FROM todo_item WHERE id=?"
        )
        .get(id) as { create_time: number } | undefined;
      if (!row) return null;
      return event
        ? { kind: "event", id: `${id}:${row.create_time}` }
        : { kind: "todo", id: `todo:${id}:${row.create_time}` };
    }
    case "totals": {
      const read = db.prepare(
        "SELECT COUNT(*) AS count, COALESCE(SUM(focus_ms),0) AS focusMs FROM pomodoro_sessions WHERE end_time>=? AND end_time<?"
      );
      return request.ranges.map(r =>
        read.get(r.from ?? Number.MIN_SAFE_INTEGER, r.to ?? Number.MAX_SAFE_INTEGER)
      );
    }
  }
}
