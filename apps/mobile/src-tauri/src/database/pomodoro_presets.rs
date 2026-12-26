use rusqlite::params;
use tauri::AppHandle;

use super::pomodoro_common::{
    format_db_error, now_millis, open_pomodoro_database, parse_preset_row, query_preset_by_id,
    PRESET_COLUMNS,
};
use super::pomodoro_types::{
    ArchivePomodoroPresetPayload, CreatePomodoroPresetPayload, DeletePomodoroPresetPayload,
    PomodoroCommandContext, PomodoroCyclePatch, PomodoroPreset, ReorderPomodoroPresetsPayload,
    UpdatePomodoroPresetPayload,
};
use crate::database::{capture, schema, MainConnection};

const MAX_ROUNDS: i64 = 12;
const MAX_BREAK_MIN: i64 = 120;

/// 循环设置入库前校正（与桌面端同口径）：正计时没有到点，不能循环
fn normalize_cycle(
    mode: &str,
    patch: &PomodoroCyclePatch,
    fallback: (i64, i64, i64, bool),
) -> (i64, i64, i64, bool) {
    let rounds = if mode == "countdown" {
        patch.rounds.unwrap_or(fallback.0).clamp(1, MAX_ROUNDS)
    } else {
        1
    };
    (
        rounds,
        patch
            .break_min
            .unwrap_or(fallback.1)
            .clamp(1, MAX_BREAK_MIN),
        patch
            .long_break_min
            .unwrap_or(fallback.2)
            .clamp(0, MAX_BREAK_MIN),
        patch.auto_advance.unwrap_or(fallback.3),
    )
}
// ── 预设命令 ──

#[tauri::command]
pub fn pomodoro_list_presets(
    app: AppHandle,
    context: Option<PomodoroCommandContext>,
) -> Result<Vec<PomodoroPreset>, String> {
    let conn = open_pomodoro_database(&app, context.as_ref())?;
    list_in(&conn)
}

pub(super) fn list_in(conn: &rusqlite::Connection) -> Result<Vec<PomodoroPreset>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {PRESET_COLUMNS} FROM pomodoro_presets \
             WHERE deletion_key IS NULL ORDER BY archived ASC, sort_order ASC, create_time ASC"
        ))
        .map_err(|e| format_db_error("POMODORO_QUERY_FAILED", "prepare list presets", e))?;
    let rows = stmt
        .query_map([], parse_preset_row)
        .map_err(|e| format_db_error("POMODORO_QUERY_FAILED", "query presets", e))?;
    let mut presets = vec![];
    for row in rows {
        presets.push(
            row.map_err(|e| format_db_error("POMODORO_QUERY_FAILED", "parse preset row", e))?,
        );
    }
    Ok(presets)
}

fn write_preset<T>(
    conn: &MainConnection,
    code: &str,
    write: impl FnOnce(&capture::CapturedTransaction<'_>) -> Result<T, String>,
) -> Result<T, String> {
    let tx = capture::transaction(conn)
        .map_err(|e| format_db_error(code, "begin preset transaction", e))?;
    let result = write(&tx)?;
    tx.commit()
        .map_err(|e| format_db_error(code, "commit preset transaction", e))?;
    Ok(result)
}

#[tauri::command]
pub fn pomodoro_create_preset(
    app: AppHandle,
    payload: CreatePomodoroPresetPayload,
    context: Option<PomodoroCommandContext>,
) -> Result<PomodoroPreset, String> {
    let conn = open_pomodoro_database(&app, context.as_ref())?;
    write_preset(&conn, "POMODORO_CREATE_FAILED", |tx| create_in(tx, payload))
}

pub(super) fn create_in(
    tx: &capture::CapturedTransaction<'_>,
    payload: CreatePomodoroPresetPayload,
) -> Result<PomodoroPreset, String> {
    let name = payload.name.trim();
    if name.is_empty() {
        return Err("POMODORO_INVALID_NAME: 预设名称不能为空".to_string());
    }
    if payload.mode != "countdown" && payload.mode != "countup" {
        return Err("POMODORO_INVALID_MODE: 模式必须是 countdown 或 countup".to_string());
    }
    let duration_min = payload.duration_min.unwrap_or(25).max(1);
    let now = now_millis();
    let max_order: i64 = tx
        .query_row(
            "SELECT COALESCE(MAX(sort_order), 0) FROM pomodoro_presets WHERE deletion_key IS NULL",
            [],
            |row| row.get(0),
        )
        .map_err(|e| format_db_error("POMODORO_QUERY_FAILED", "max sort order", e))?;
    let (rounds, break_min, long_break_min, auto_advance) =
        normalize_cycle(&payload.mode, &payload.cycle, (1, 5, 15, true));
    tx.execute(
        "INSERT INTO pomodoro_presets (name, mode, duration_min, rounds, break_min, long_break_min, \
         auto_advance, sort_order, archived, create_time, update_time) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, ?9, ?9)",
        params![
            name,
            payload.mode,
            duration_min,
            rounds,
            break_min,
            long_break_min,
            auto_advance as i64,
            max_order + 1,
            now
        ],
    )
    .map_err(|e| format_db_error("POMODORO_CREATE_FAILED", "insert preset", e))?;
    let id = tx.last_insert_rowid();
    query_preset_by_id(tx, id)?.ok_or_else(|| "POMODORO_CREATE_FAILED: 建后读取失败".to_string())
}

#[tauri::command]
pub fn pomodoro_update_preset(
    app: AppHandle,
    payload: UpdatePomodoroPresetPayload,
    context: Option<PomodoroCommandContext>,
) -> Result<PomodoroPreset, String> {
    let conn = open_pomodoro_database(&app, context.as_ref())?;
    write_preset(&conn, "POMODORO_UPDATE_FAILED", |tx| update_in(tx, payload))
}

pub(super) fn update_in(
    tx: &capture::CapturedTransaction<'_>,
    payload: UpdatePomodoroPresetPayload,
) -> Result<PomodoroPreset, String> {
    let existing = query_preset_by_id(tx, payload.id)?
        .ok_or_else(|| "POMODORO_NOT_FOUND: 预设不存在".to_string())?;
    let name = match payload.name.as_deref() {
        Some(n) => {
            let trimmed = n.trim();
            if trimmed.is_empty() {
                return Err("POMODORO_INVALID_NAME: 预设名称不能为空".to_string());
            }
            trimmed.to_string()
        }
        None => existing.name,
    };
    let mode = match payload.mode.as_deref() {
        Some("countdown") | Some("countup") => payload.mode.clone().unwrap(),
        Some(_) => return Err("POMODORO_INVALID_MODE: 模式必须是 countdown 或 countup".to_string()),
        None => existing.mode,
    };
    let duration_min = payload
        .duration_min
        .map(|v| v.max(1))
        .unwrap_or(existing.duration_min);
    let (rounds, break_min, long_break_min, auto_advance) = normalize_cycle(
        &mode,
        &payload.cycle,
        (
            existing.rounds,
            existing.break_min,
            existing.long_break_min,
            existing.auto_advance,
        ),
    );
    let now = now_millis();
    tx.execute(
        "UPDATE pomodoro_presets SET name = ?1, mode = ?2, duration_min = ?3, rounds = ?4, \
         break_min = ?5, long_break_min = ?6, auto_advance = ?7, update_time = MAX(update_time+1,?8) WHERE id = ?9",
        params![
            name,
            mode,
            duration_min,
            rounds,
            break_min,
            long_break_min,
            auto_advance as i64,
            now,
            payload.id
        ],
    )
    .map_err(|e| format_db_error("POMODORO_UPDATE_FAILED", "update preset", e))?;
    query_preset_by_id(tx, payload.id)?
        .ok_or_else(|| "POMODORO_NOT_FOUND: 更新后读取失败".to_string())
}

#[tauri::command]
pub fn pomodoro_archive_preset(
    app: AppHandle,
    payload: ArchivePomodoroPresetPayload,
    context: Option<PomodoroCommandContext>,
) -> Result<i64, String> {
    let conn = open_pomodoro_database(&app, context.as_ref())?;
    conn.execute(
        "UPDATE pomodoro_presets SET archived = ?1, update_time = MAX(update_time+1,?2) WHERE id = ?3 AND deletion_key IS NULL",
        params![
            if payload.archived { 1 } else { 0 },
            now_millis(),
            payload.id
        ],
    )
    .map_err(|e| format_db_error("POMODORO_UPDATE_FAILED", "archive preset", e))?;
    Ok(payload.id)
}

#[tauri::command]
pub fn pomodoro_reorder_presets(
    app: AppHandle,
    payload: ReorderPomodoroPresetsPayload,
) -> Result<i64, String> {
    let mut conn = schema::open_active_database(&app)?;
    let tx = conn
        .transaction()
        .map_err(|e| format_db_error("POMODORO_UPDATE_FAILED", "begin transaction", e))?;
    let now = now_millis();
    for (index, id) in payload.ordered_ids.iter().enumerate() {
        tx.execute(
            "UPDATE pomodoro_presets SET sort_order = ?1, update_time = MAX(update_time+1,?2) WHERE id = ?3 AND archived = 0 AND deletion_key IS NULL",
            params![(index + 1) as i64, now, id],
        )
        .map_err(|e| format_db_error("POMODORO_UPDATE_FAILED", "reorder preset", e))?;
    }
    tx.commit()
        .map_err(|e| format_db_error("POMODORO_UPDATE_FAILED", "commit reorder", e))?;
    Ok(payload.ordered_ids.len() as i64)
}

#[tauri::command]
pub fn pomodoro_delete_preset(
    app: AppHandle,
    payload: DeletePomodoroPresetPayload,
    context: Option<PomodoroCommandContext>,
) -> Result<i64, String> {
    let conn = open_pomodoro_database(&app, context.as_ref())?;
    write_preset(&conn, "POMODORO_DELETE_FAILED", |tx| {
        mark_deleted(tx, payload.id)
    })?;
    Ok(payload.id)
}

pub(super) fn mark_deleted(
    tx: &capture::CapturedTransaction<'_>,
    id: i64,
) -> Result<String, String> {
    tx.query_row(
        "UPDATE pomodoro_presets SET deletion_key=lower(hex(randomblob(16))),
         update_time=MAX(update_time+1,?1) WHERE id=?2 AND deletion_key IS NULL RETURNING deletion_key",
        params![now_millis(), id],
        |row| row.get(0),
    )
    .map_err(|e| format_db_error("POMODORO_DELETE_FAILED", "delete preset", e))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preset_edits_are_captured_and_failed_deletion_can_be_retried() {
        let mut db = rusqlite::Connection::open_in_memory().unwrap();
        crate::database::migrator::ensure_main_schema(&db).unwrap();
        capture::enable_for_test(&mut db, &["pomodoro_presets"]);
        let db = MainConnection::new(db);
        let preset = write_preset(&db, "POMODORO_CREATE_FAILED", |tx| {
            create_in(
                tx,
                CreatePomodoroPresetPayload {
                    name: "阅读".into(),
                    mode: "countdown".into(),
                    duration_min: None,
                    cycle: Default::default(),
                },
            )
        })
        .unwrap();
        assert_eq!(capture::pending_for_test(&db), 1);
        let edited = write_preset(&db, "POMODORO_UPDATE_FAILED", |tx| {
            update_in(
                tx,
                UpdatePomodoroPresetPayload {
                    id: preset.id,
                    name: Some("精读".into()),
                    mode: None,
                    duration_min: None,
                    cycle: Default::default(),
                },
            )
        })
        .unwrap();
        assert_eq!(edited.name, "精读");
        assert_eq!(capture::pending_for_test(&db), 2);

        let delete = || {
            write_preset(&db, "POMODORO_DELETE_FAILED", |tx| {
                mark_deleted(tx, preset.id)
            })
        };
        db.execute_batch("CREATE TEMP TRIGGER fail_capture BEFORE INSERT ON main.replica_capture_parts BEGIN SELECT RAISE(ABORT,'capture fault'); END").unwrap();
        assert!(delete().unwrap_err().contains("capture fault"));
        assert_eq!(query_preset_by_id(&db, preset.id).unwrap(), Some(edited));
        assert_eq!(capture::pending_for_test(&db), 2);
        db.execute_batch("DROP TRIGGER fail_capture").unwrap();
        delete().unwrap();
        assert!(query_preset_by_id(&db, preset.id).unwrap().is_none());
        assert_eq!(capture::pending_for_test(&db), 3);
    }
}
