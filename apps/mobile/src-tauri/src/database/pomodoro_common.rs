use rusqlite::{params, Connection, OptionalExtension};
use std::sync::Mutex;
use tauri::AppHandle;

use super::pomodoro_types::{
    ActivePomodoro, PomodoroBindTarget, PomodoroCommandContext, PomodoroPauseSpan, PomodoroPreset,
    PomodoroSession,
};

pub(super) fn open_pomodoro_database(
    app: &AppHandle,
    context: Option<&PomodoroCommandContext>,
) -> Result<crate::database::schema::ActiveConnection, String> {
    let conn = crate::database::schema::open_active_database(app)?;
    if let Some(context) = context {
        validate_pomodoro_context(&conn, conn.database_name(), context)?;
    }
    Ok(conn)
}

fn validate_pomodoro_context(
    conn: &Connection,
    database: &str,
    context: &PomodoroCommandContext,
) -> Result<(), String> {
    if context.database != database
        || context.generation != crate::database::schema::database_generation(conn)?
    {
        return Err("DATABASE_REPLACED: 专注操作所属资料库已变化".into());
    }
    Ok(())
}

#[cfg(test)]
mod context_tests {
    use super::*;

    #[test]
    fn rejects_other_database_or_replaced_generation() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE schema_meta(key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER);
          INSERT INTO schema_meta VALUES('local_generation','first',1);",
        )
        .unwrap();
        let context = PomodoroCommandContext {
            database: "first.db".into(),
            generation: "first".into(),
            session_id: None,
            check: None,
            plugin_id: None,
        };
        validate_pomodoro_context(&conn, "first.db", &context).unwrap();
        assert!(validate_pomodoro_context(&conn, "other.db", &context).is_err());
        conn.execute("UPDATE schema_meta SET value='replaced'", [])
            .unwrap();
        assert!(validate_pomodoro_context(&conn, "first.db", &context).is_err());
    }
}

pub(super) fn validate_active_context(
    app: &AppHandle,
    slot: &Option<ActivePomodoro>,
    context: Option<&PomodoroCommandContext>,
) -> Result<(), String> {
    let Some(context) = context else {
        return Ok(());
    };
    let _conn = open_pomodoro_database(app, Some(context))?;
    super::pomodoro_plugin::check_timer(slot, context.check.as_ref())?;
    if let Some(expected) = context.session_id {
        if slot.as_ref().map(|active| active.session.id) != Some(expected) {
            return Err("POMODORO_SESSION_CHANGED: 专注会话已变化，请重新读取状态".into());
        }
    }
    Ok(())
}

pub(crate) const MIN_FOCUS_MS: i64 = 5 * 60 * 1000;
pub(crate) static ACTIVE_POMODORO: Mutex<Option<ActivePomodoro>> = Mutex::new(None);

pub(crate) fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub(crate) fn format_db_error(code: &str, context: &str, error: impl std::fmt::Display) -> String {
    format!("{code}: {context}: {error}")
}

// ── 行解析 ──

pub(crate) fn parse_preset_row(row: &rusqlite::Row) -> Result<PomodoroPreset, rusqlite::Error> {
    Ok(PomodoroPreset {
        id: row.get(0)?,
        name: row.get(1)?,
        mode: row.get(2)?,
        duration_min: row.get(3)?,
        sort_order: row.get(4)?,
        archived: row.get::<_, i64>(5)? != 0,
        create_time: row.get(6)?,
        update_time: row.get(7)?,
        rounds: row.get(8)?,
        break_min: row.get(9)?,
        long_break_min: row.get(10)?,
        auto_advance: row.get::<_, i64>(11)? != 0,
    })
}

pub(crate) const PRESET_COLUMNS: &str = "id, name, mode, duration_min, sort_order, archived, \
     create_time, update_time, rounds, break_min, long_break_min, auto_advance";

pub(crate) fn parse_session_row(row: &rusqlite::Row) -> Result<PomodoroSession, rusqlite::Error> {
    let pauses_raw: Option<String> = row.get(8)?;
    let pauses = pauses_raw
        .and_then(|text| serde_json::from_str::<Vec<PomodoroPauseSpan>>(&text).ok())
        .unwrap_or_default();
    Ok(PomodoroSession {
        id: row.get(0)?,
        preset_id: row.get(1)?,
        start_time: row.get(2)?,
        end_time: row.get(3)?,
        expected_ms: row.get(4)?,
        focus_ms: row.get(5)?,
        pause_total_ms: row.get(6)?,
        pause_count: row.get(7)?,
        pauses,
        status: row.get(9)?,
        create_time: row.get(10)?,
        update_time: row.get(11)?,
        cycle_id: row.get(12)?,
        cycle_round: row.get(13)?,
        bound_event_id: row.get(14)?,
        bound_todo_id: row.get(15)?,
        bound_title: row.get(16)?,
        cycle: None,
    })
}

pub(crate) const SESSION_COLUMNS: &str =
    "id, preset_id, start_time, end_time, expected_ms, focus_ms, \
     pause_total_ms, pause_count, pauses, status, create_time, update_time, cycle_id, cycle_round, \
     bound_event_id, bound_todo_id, bound_title";

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ResolvedPomodoroBinding {
    pub(crate) bound_event_id: Option<i64>,
    pub(crate) bound_todo_id: Option<i64>,
    pub(crate) bound_title: Option<String>,
}

/// 解析待办或日程绑定：若日程由待办投影而来，同时记录 event_id 与 todo_id（口径对齐桌面端）。
pub(crate) fn resolve_binding(
    conn: &Connection,
    target: Option<&PomodoroBindTarget>,
) -> Result<ResolvedPomodoroBinding, String> {
    let Some(target) = target else {
        return Ok(ResolvedPomodoroBinding::default());
    };
    match target {
        PomodoroBindTarget::Todo { todo_id } => {
            let title: String = conn
                .query_row(
                    "SELECT title FROM todo_item WHERE id = ?1",
                    params![todo_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| format_db_error("POMODORO_QUERY_FAILED", "resolve bound todo", e))?
                .ok_or_else(|| "POMODORO_BIND_TARGET_NOT_FOUND: 关联的待办不存在".to_string())?;
            let clean = title.trim();
            Ok(ResolvedPomodoroBinding {
                bound_event_id: None,
                bound_todo_id: Some(*todo_id),
                bound_title: Some(if clean.is_empty() {
                    "未命名待办".to_string()
                } else {
                    clean.to_string()
                }),
            })
        }
        PomodoroBindTarget::Event { event_id } => {
            let row: (String, Option<i64>) = conn
                .query_row(
                    "SELECT title, todo_item_id FROM calendar_event WHERE id = ?1",
                    params![event_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(|e| format_db_error("POMODORO_QUERY_FAILED", "resolve bound event", e))?
                .ok_or_else(|| "POMODORO_BIND_TARGET_NOT_FOUND: 关联的日程不存在".to_string())?;
            let clean = row.0.trim();
            Ok(ResolvedPomodoroBinding {
                bound_event_id: Some(*event_id),
                bound_todo_id: row.1.filter(|id| *id > 0),
                bound_title: Some(if clean.is_empty() {
                    "未命名日程".to_string()
                } else {
                    clean.to_string()
                }),
            })
        }
    }
}

/// 落库前刷新绑定标题：目标改名时用最新标题，目标在专注期间被删除则保留开始时的快照标题。
pub(crate) fn refresh_binding(conn: &Connection, session: &mut PomodoroSession) {
    let latest = if let Some(event_id) = session.bound_event_id {
        conn.query_row(
            "SELECT title FROM calendar_event WHERE id = ?1",
            params![event_id],
            |row| row.get::<_, String>(0),
        )
        .ok()
    } else if let Some(todo_id) = session.bound_todo_id {
        conn.query_row(
            "SELECT title FROM todo_item WHERE id = ?1",
            params![todo_id],
            |row| row.get::<_, String>(0),
        )
        .ok()
    } else {
        None
    };
    if let Some(title) = latest {
        let clean = title.trim();
        if !clean.is_empty() {
            session.bound_title = Some(clean.to_string());
        }
    }
}

pub(crate) fn query_preset_by_id(
    conn: &Connection,
    id: i64,
) -> Result<Option<PomodoroPreset>, String> {
    conn.query_row(
        &format!(
            "SELECT {PRESET_COLUMNS} FROM pomodoro_presets WHERE id = ?1 AND deletion_key IS NULL"
        ),
        params![id],
        parse_preset_row,
    )
    .optional()
    .map_err(|e| format_db_error("POMODORO_QUERY_FAILED", "get preset by id", e))
}

/// 锁内操作活动会话槽位：检查与修改在同一临界区完成，消除 check-then-act 竞态。
/// 库已切换的失效会话就地丢弃（对齐桌面端切库清空会话）。
pub(crate) fn with_active<R>(
    app: &AppHandle,
    f: impl FnOnce(&mut Option<ActivePomodoro>, &str) -> Result<R, String>,
) -> Result<R, String> {
    let (db_name, generation) = {
        let conn = crate::database::schema::open_active_database(app)?;
        (
            conn.database_name().to_string(),
            crate::database::schema::database_generation(&conn)?,
        )
    };
    let mut guard = ACTIVE_POMODORO
        .lock()
        .map_err(|_| "POMODORO_LOCK_FAILED: 活动会话锁 poisoned".to_string())?;
    if guard.as_ref().map_or(false, |active| {
        active.db_name != db_name || active.generation != generation
    }) {
        *guard = None;
    }
    f(&mut guard, &db_name)
}
